import { randomUUID } from 'node:crypto';
import type { AuthUser, BalanceEntry, CreateStudentInput, Lesson, Student, UpdateStudentInput } from '@school/shared';
import { DEFAULT_LESSON_LENGTH_MIN, roundBalance } from '@school/shared';
import { monthBounds, nowIso } from '../time.js';
import { db, tx } from '../db/index.js';
import { findStudentRow, findTeacherRow, toStudent } from '../db/rows.js';
import { httpError } from '../errors.js';
import { writeAudit } from './audit.js';

export async function listStudents(filter?: {
  teacherId?: string;
  activeOnly?: boolean;
  status?: string;
  type?: string;
}): Promise<Student[]> {
  const where: string[] = [];
  const params: Record<string, string> = {};
  if (filter?.teacherId) {
    where.push('teacher_id = @teacherId');
    params.teacherId = filter.teacherId;
  }
  if (filter?.activeOnly !== false) where.push('active = 1');
  if (filter?.status) {
    where.push('status = @status');
    params.status = filter.status;
  }
  if (filter?.type) {
    where.push('type = @type');
    params.type = filter.type;
  }
  const sql = `SELECT * FROM students ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY name`;
  return (db.prepare(sql).all(params) as Parameters<typeof toStudent>[0][]).map(toStudent);
}

export async function getStudent(studentId: string): Promise<Student> {
  const student = findStudentRow(studentId);
  if (!student) throw httpError('Student not found', 404);
  return student;
}

/**
 * "Business" is decided by the type only. A business student always has the "Business client"
 * status; a subscription student can't have it (it used to be possible and caused mix-ups).
 */
export function statusForType(type: Student['type'], status: Student['status']): Student['status'] {
  if (type === 'business') return 'blue';
  if (status === 'blue') throw httpError('“Business client” status needs the Business type', 400);
  return status;
}

const typeChangeLogStmt = db.prepare(
  `INSERT INTO balance_log (entry_id, created_at, student_id, student_name, change, balance_after, reason, lesson_id, "by")
   VALUES (@entry_id, @created_at, @student_id, @student_name, @change, 0, 'type_change', '', @by)`,
);

const insertStudentStmt = db.prepare(
  `INSERT INTO students (student_id, name, contact, teacher_id, teacher_name, type, status, balance, lesson_length_min, notes,
     active, created_at, updated_at, payment_wait_since, payment_reminded_at)
   VALUES (@student_id, @name, @contact, @teacher_id, @teacher_name, @type, @status, @balance, @lesson_length_min, @notes,
     1, @created_at, @updated_at, @payment_wait_since, @payment_reminded_at)`,
);

export async function createStudent(input: CreateStudentInput, by: string): Promise<Student> {
  return tx(() => {
    const teacher = findTeacherRow(input.teacher_id);
    if (!teacher) throw httpError('Teacher not found', 400);
    const status = statusForType(input.type, input.status);
    const now = nowIso();
    const student: Student = {
      student_id: randomUUID(),
      name: input.name.trim(),
      contact: input.contact ?? '',
      teacher_id: teacher.teacher_id,
      teacher_name: teacher.name,
      type: input.type,
      status,
      balance: input.type === 'business' ? 0 : roundBalance(input.balance ?? 0),
      lesson_length_min: input.lesson_length_min ?? DEFAULT_LESSON_LENGTH_MIN,
      notes: input.notes ?? '',
      active: true,
      created_at: now,
      updated_at: now,
      payment_wait_since: status === 'yellow' ? now : '',
      payment_reminded_at: '',
    };
    const { active: _active, ...columns } = student;
    insertStudentStmt.run(columns);
    if (student.type === 'subscription' && student.balance !== 0) {
      db.prepare(
        `INSERT INTO balance_log (entry_id, created_at, student_id, student_name, change, balance_after, reason, lesson_id, "by")
         VALUES (?, ?, ?, ?, ?, ?, 'top_up', '', ?)`,
      ).run(randomUUID(), now, student.student_id, student.name, student.balance, student.balance, by);
    }
    writeAudit({ entity: 'student', entity_id: student.student_id, field: 'created', old_value: '', new_value: student.name, by });
    return student;
  });
}

const EDITABLE: Array<keyof UpdateStudentInput> = ['name', 'contact', 'type', 'status', 'lesson_length_min', 'notes', 'active'];

export async function updateStudent(
  studentId: string,
  patch: UpdateStudentInput,
  by: string,
): Promise<Student> {
  return tx(() => {
    const current = findStudentRow(studentId);
    if (!current) throw httpError('Student not found', 404);
    const next: Record<string, unknown> = {};
    if (patch.teacher_id && patch.teacher_id !== current.teacher_id) {
      const teacher = findTeacherRow(patch.teacher_id);
      if (!teacher) throw httpError('Teacher not found', 400);
      next.teacher_id = teacher.teacher_id;
      next.teacher_name = teacher.name;
    }
    for (const key of EDITABLE) {
      if (patch[key] === undefined) continue;
      next[key] = key === 'name' ? String(patch.name).trim() : patch[key];
    }
    // Keep type and status consistent (see statusForType).
    const type = (patch.type ?? current.type) as Student['type'];
    if (type === 'business') {
      if (patch.status && patch.status !== 'blue' && !patch.type) {
        throw httpError('Business students always have the “Business client” status. Change the type first.', 400);
      }
      next.status = 'blue';
    } else if (current.type === 'business' && patch.type === 'subscription') {
      // Back to a subscription: no lessons paid yet until the admin tops up.
      next.status = patch.status ? statusForType(type, patch.status) : 'red';
    } else if (patch.status) {
      next.status = statusForType(type, patch.status);
    }
    const changed = Object.entries(next).filter(
      ([field, value]) => String((current as unknown as Record<string, unknown>)[field]) !== String(value),
    );
    if (!changed.length) return current;
    const sets = changed.map(([field]) => `${field} = @${field}`).join(', ');
    const params: Record<string, unknown> = { student_id: studentId, updated_at: nowIso() };
    for (const [field, value] of changed) params[field] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    db.prepare(`UPDATE students SET ${sets}, updated_at = @updated_at WHERE student_id = @student_id`).run(params);
    // A business student has no balance: zero it with a log entry so the balance still equals the log.
    if (type === 'business' && current.type !== 'business' && current.balance !== 0) {
      typeChangeLogStmt.run({
        entry_id: randomUUID(),
        created_at: params.updated_at,
        student_id: studentId,
        student_name: current.name,
        change: -current.balance,
        by,
      });
      db.prepare('UPDATE students SET balance = 0 WHERE student_id = ?').run(studentId);
      changed.push(['balance', 0]);
    }
    for (const [field, value] of changed) {
      writeAudit({
        entity: 'student',
        entity_id: studentId,
        field,
        old_value: String((current as unknown as Record<string, unknown>)[field] ?? ''),
        new_value: String(value),
        by,
      });
    }
    return findStudentRow(studentId)!;
  });
}

/**
 * A teacher says the subscription is over: the student goes to "Not paid" even if a little is
 * left on the balance (e.g. 0.23 after short lessons). The balance is not touched; the admin
 * decides whether to reset it. Only the admin can set "Paid" again.
 * Returns `changed: false` when the student was already "Not paid".
 */
export function finishSubscription(studentId: string, user: AuthUser): { student: Student; changed: boolean } {
  return tx(() => {
    const current = findStudentRow(studentId);
    if (!current) throw httpError('Student not found', 404);
    if (user.role === 'teacher' && current.teacher_id !== user.teacherId) throw httpError('Forbidden', 403);
    if (!current.active) throw httpError('Student is archived', 400);
    if (current.type !== 'subscription') throw httpError('Only subscription students have a subscription to finish', 400);
    if (current.status === 'red') return { student: current, changed: false };
    db.prepare("UPDATE students SET status = 'red', updated_at = ? WHERE student_id = ?").run(nowIso(), studentId);
    writeAudit({
      entity: 'student',
      entity_id: studentId,
      field: 'status',
      old_value: current.status,
      new_value: 'red',
      by: user.name,
    });
    return { student: findStudentRow(studentId)!, changed: true };
  });
}

const HISTORY_LIMIT = 200;

/**
 * Student card data. With `month` (YYYY-MM) the lessons are that month's, plus a summary
 * of done lessons — used for business students, who are billed per month.
 */
export async function getStudentHistory(studentId: string, month?: string) {
  const student = await getStudent(studentId);
  let lessons: Lesson[];
  let monthSummary: { month: string; lessons: number; minutes: number } | undefined;
  if (month) {
    const { start, end } = monthBounds(month);
    lessons = db
      .prepare('SELECT * FROM lessons WHERE student_id = ? AND lesson_date BETWEEN ? AND ? ORDER BY lesson_date DESC, created_at DESC')
      .all(studentId, start, end) as Lesson[];
    const done = lessons.filter((l) => l.state === 'done');
    monthSummary = { month, lessons: done.length, minutes: done.reduce((sum, l) => sum + l.duration_min, 0) };
  } else {
    lessons = db
      .prepare('SELECT * FROM lessons WHERE student_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(studentId, HISTORY_LIMIT) as Lesson[];
  }
  const balance = db
    .prepare('SELECT * FROM balance_log WHERE student_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(studentId, HISTORY_LIMIT) as BalanceEntry[];
  return { student, lessons, balance, monthSummary };
}
