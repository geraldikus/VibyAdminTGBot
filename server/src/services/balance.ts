import { randomUUID } from 'node:crypto';
import type { BalanceReason, Status, Student } from '@school/shared';
import { STATUS_EMOJI, formatBalance, roundBalance } from '@school/shared';
import { nowIso } from '../time.js';
import { db, tx } from '../db/index.js';
import { findStudentRow } from '../db/rows.js';
import { httpError } from '../errors.js';
import { writeAudit } from './audit.js';
import { postToChannel } from './notify.js';

/**
 * Subscription students go red when the balance runs out. They go back to green when a top-up
 * brings the balance above zero, or when a refund (cancelled or shortened lesson) undoes a red
 * caused by running out. A red set by hand while lessons were left (a teacher closed the
 * subscription) is cleared only by a top-up or by the admin.
 */
export function statusAfterBalance(
  student: Student,
  balanceAfter: number,
  change = 0,
  reason?: BalanceReason,
): Status {
  if (student.type !== 'subscription') return student.status;
  if (balanceAfter <= 0) return 'red';
  if (student.status === 'red' && change > 0 && (reason === 'top_up' || student.balance <= 0)) return 'green';
  return student.status;
}

const updateBalanceStmt = db.prepare(
  'UPDATE students SET balance = @balance, status = @status, updated_at = @updated_at WHERE student_id = @student_id',
);
const insertLogStmt = db.prepare(
  `INSERT INTO balance_log (entry_id, created_at, student_id, student_name, change, balance_after, reason, lesson_id, "by")
   VALUES (@entry_id, @created_at, @student_id, @student_name, @change, @balance_after, @reason, @lesson_id, @by)`,
);

/**
 * Must be called inside `tx()`. Re-reads the student so the change is applied to
 * the current balance, writes the balance log entry and the status audit.
 */
export function applyBalanceChangeSync(input: {
  studentId: string;
  change: number;
  reason: BalanceReason;
  lessonId?: string;
  by: string;
}): { student: Student; balanceAfter: number; change: number } {
  const student = findStudentRow(input.studentId);
  if (!student) throw httpError('Student not found', 404);
  if (student.type === 'business' && input.reason !== 'top_up' && input.reason !== 'manual') {
    return { student, balanceAfter: student.balance, change: 0 };
  }
  // The change actually applied can differ from the requested one by rounding (see roundBalance);
  // it is what gets logged, so the balance always equals the sum of the log.
  const balanceAfter = roundBalance(student.balance + input.change);
  const change = Math.round((balanceAfter - student.balance) * 1e6) / 1e6;
  const now = nowIso();
  const nextStatus = statusAfterBalance(student, balanceAfter, change, input.reason);
  updateBalanceStmt.run({
    balance: balanceAfter,
    status: nextStatus,
    updated_at: now,
    student_id: student.student_id,
  });
  insertLogStmt.run({
    entry_id: randomUUID(),
    created_at: now,
    student_id: student.student_id,
    student_name: student.name,
    change,
    balance_after: balanceAfter,
    reason: input.reason,
    lesson_id: input.lessonId ?? '',
    by: input.by,
  });
  if (nextStatus !== student.status) {
    writeAudit({
      entity: 'student',
      entity_id: student.student_id,
      field: 'status',
      old_value: student.status,
      new_value: nextStatus,
      by: input.by,
    });
  }
  return {
    student: { ...student, balance: balanceAfter, status: nextStatus, updated_at: now },
    balanceAfter,
    change,
  };
}

export async function topUpBalance(studentId: string, amount: number, by: string): Promise<Student> {
  return tx(() => {
    const before = findStudentRow(studentId);
    if (!before) throw httpError('Student not found', 404);
    if (before.type === 'business') throw httpError('Business students have no balance: lessons are counted per month', 400);
    const { student } = applyBalanceChangeSync({ studentId, change: amount, reason: 'top_up', by });
    writeAudit({
      entity: 'student',
      entity_id: studentId,
      field: 'balance',
      old_value: String(before.balance),
      new_value: String(student.balance),
      by,
    });
    return student;
  });
}

/**
 * Admin fixes "lessons left" (e.g. the teacher entered 8 instead of 7). Logged as 'manual',
 * so it is told apart from a payment, and posted to the photo channel, the second copy of history.
 */
export async function correctBalance(studentId: string, amount: number, by: string): Promise<Student> {
  const { before, student } = tx(() => {
    const current = findStudentRow(studentId);
    if (!current) throw httpError('Student not found', 404);
    if (current.type === 'business') throw httpError('Business students have no balance', 400);
    const res = applyBalanceChangeSync({ studentId, change: amount, reason: 'manual', by });
    writeAudit({
      entity: 'student',
      entity_id: studentId,
      field: 'balance',
      old_value: String(current.balance),
      new_value: String(res.student.balance),
      by,
    });
    return { before: current, student: res.student };
  });
  const change = roundBalance(student.balance - before.balance);
  await postToChannel([
    '✏️ LESSONS LEFT CORRECTED',
    `Student: ${student.name}`,
    `Teacher: ${student.teacher_name}`,
    `Lessons left: ${formatBalance(before.balance)} → ${formatBalance(student.balance)} (${change > 0 ? '+' : '−'}${formatBalance(Math.abs(change))})`,
    `Status: ${STATUS_EMOJI[student.status]} ${student.status}`,
    `By: ${by}`,
  ].join('\n'));
  return student;
}

/** Admin clears what is left on the balance (e.g. 0.23 of a lesson after the subscription ended). */
export async function resetBalance(studentId: string, by: string): Promise<Student> {
  return tx(() => {
    const before = findStudentRow(studentId);
    if (!before) throw httpError('Student not found', 404);
    if (before.type === 'business') throw httpError('Business students have no balance', 400);
    if (before.balance === 0) return before;
    const { student } = applyBalanceChangeSync({ studentId, change: -before.balance, reason: 'reset', by });
    writeAudit({
      entity: 'student',
      entity_id: studentId,
      field: 'balance',
      old_value: String(before.balance),
      new_value: String(student.balance),
      by,
    });
    return student;
  });
}

