import { InputFile } from 'grammy';
import type { AuthUser, CreateLessonInput, EditLessonInput, Lesson, LessonState, NoPhotoBy } from '@school/shared';
import { lessonCharge, roundBalance } from '@school/shared';
import { daysBetweenYmd, minutesAgo, monthBounds, nowIso, prettyDate, todayYmd } from '../time.js';
import { db, tx } from '../db/index.js';
import { findLessonRow, findStudentRow, findTeacherRow, readSettings } from '../db/rows.js';
import { httpError } from '../errors.js';
import { getStudent } from './students.js';
import { applyBalanceChangeSync, statusAfterBalance } from './balance.js';
import { writeAudit } from './audit.js';
import {
  alertAdminsNoPhoto,
  channelLink,
  editChannelPost,
  getApi,
  getPhotoChannelId,
  lessonCaption,
  lessonLine,
  notifyAdmins,
  notifyTeacher,
  postToChannel,
  requestLessonPhoto,
  sendLessonAlerts,
} from './notify.js';

export const PAGE_SIZE = 50;

const roundTo6 = (n: number) => Math.round(n * 1e6) / 1e6;

export interface LessonFilter {
  teacherId?: string;
  studentId?: string;
  state?: string;
  /** YYYY-MM, filters by lesson_date */
  month?: string;
  limit?: number;
  /** Cursor from a previous page: `${created_at}|${lesson_id}` */
  before?: string;
}

export function listLessonsPage(filter: LessonFilter = {}): { lessons: Lesson[]; next_cursor: string | null } {
  const where: string[] = [];
  const params: Record<string, string | number> = {};
  if (filter.teacherId) {
    where.push('teacher_id = @teacherId');
    params.teacherId = filter.teacherId;
  }
  if (filter.studentId) {
    where.push('student_id = @studentId');
    params.studentId = filter.studentId;
  }
  if (filter.state) {
    where.push('state = @state');
    params.state = filter.state;
  }
  if (filter.month && /^\d{4}-\d{2}$/.test(filter.month)) {
    const { start, end } = monthBounds(filter.month);
    where.push('lesson_date BETWEEN @start AND @end');
    params.start = start;
    params.end = end;
  }
  if (filter.before) {
    const [createdAt, lessonId = ''] = filter.before.split('|');
    where.push('(created_at < @bc OR (created_at = @bc AND lesson_id < @bl))');
    params.bc = createdAt;
    params.bl = lessonId;
  }
  const limit = Math.min(Math.max(filter.limit ?? PAGE_SIZE, 1), 200);
  params.limit = limit + 1;
  const sql = `SELECT * FROM lessons ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY created_at DESC, lesson_id DESC LIMIT @limit`;
  const rows = db.prepare(sql).all(params) as Lesson[];
  const hasMore = rows.length > limit;
  const lessons = hasMore ? rows.slice(0, limit) : rows;
  const last = lessons.at(-1);
  return { lessons, next_cursor: hasMore && last ? `${last.created_at}|${last.lesson_id}` : null };
}

export async function getLesson(lessonId: string): Promise<Lesson> {
  const lesson = findLessonRow(lessonId);
  if (!lesson) throw httpError('Lesson not found', 404);
  return lesson;
}

const insertLessonStmt = db.prepare(
  `INSERT INTO lessons (lesson_id, created_at, lesson_date, student_id, student_name, teacher_id, teacher_name,
     duration_min, student_type, status_at_lesson, state, comment)
   VALUES (@lesson_id, @created_at, @lesson_date, @student_id, @student_name, @teacher_id, @teacher_name,
     @duration_min, @student_type, @status_at_lesson, 'pending_photo', @comment)
   ON CONFLICT (lesson_id) DO NOTHING`,
);

const LESSON_COLUMNS = new Set<keyof Lesson>([
  'lesson_date', 'student_id', 'student_name', 'duration_min', 'student_type', 'status_at_lesson', 'state',
  'photo_link', 'photo_file_id', 'photo_message_id', 'balance_after', 'charged', 'comment', 'confirmed_at',
  'reminder_sent', 'admin_alerted', 'cancelled_at', 'cancelled_by', 'no_photo',
]);

/** Must run inside tx(). */
function updateLessonSync(lessonId: string, patch: Partial<Lesson>, onlyIfState?: Lesson['state']): boolean {
  const entries = Object.entries(patch).filter(([k, v]) => v !== undefined && LESSON_COLUMNS.has(k as keyof Lesson));
  if (!entries.length) return true;
  const sets = entries.map(([k]) => `${k} = @${k}`).join(', ');
  const params: Record<string, unknown> = Object.fromEntries(entries.map(([k, v]) => [k, v === null ? '' : v]));
  params.lesson_id = lessonId;
  let sql = `UPDATE lessons SET ${sets} WHERE lesson_id = @lesson_id`;
  if (onlyIfState) {
    sql += ' AND state = @only_state';
    params.only_state = onlyIfState;
  }
  return db.prepare(sql).run(params).changes === 1;
}

export async function createLesson(input: CreateLessonInput, user: AuthUser): Promise<Lesson> {
  const settings = readSettings();
  const today = todayYmd(settings.timezone);
  if (input.lesson_date > today) throw httpError('Lesson date cannot be in the future', 400);
  if (daysBetweenYmd(input.lesson_date, today) > settings.backdate_days) {
    throw httpError(`Lesson date cannot be older than ${settings.backdate_days} days`, 400);
  }

  const result = tx(() => {
    // Idempotent: a retried request with the same client_id returns the same lesson.
    const existing = findLessonRow(input.client_id);
    if (existing) return { lesson: existing, created: false };

    const student = findStudentRow(input.student_id);
    if (!student) throw httpError('Student not found', 404);
    if (!student.active) throw httpError('Student is archived', 400);
    if (user.role === 'teacher' && student.teacher_id !== user.teacherId) {
      throw httpError('You can only mark lessons for your students', 403);
    }
    const teacherId = user.role === 'teacher' ? user.teacherId! : student.teacher_id;
    const teacherName = user.role === 'teacher' ? user.name : student.teacher_name;
    insertLessonStmt.run({
      lesson_id: input.client_id,
      created_at: nowIso(settings.timezone),
      lesson_date: input.lesson_date,
      student_id: student.student_id,
      student_name: student.name,
      teacher_id: teacherId,
      teacher_name: teacherName,
      duration_min: input.duration_min,
      student_type: student.type,
      status_at_lesson: student.status,
      comment: input.comment ?? '',
    });
    return { lesson: findLessonRow(input.client_id)!, created: true };
  });

  if (!result.created) return result.lesson;
  const teacher = findTeacherRow(result.lesson.teacher_id);
  const teacherTelegramId = user.role === 'teacher' ? user.telegramId : teacher?.telegram_id;
  if (teacher && !teacher.photo_required) {
    // The admin turned photos off for this teacher: the lesson counts right away.
    const { lesson } = await countWithoutPhoto(result.lesson.lesson_id, 'not_required', teacher.name, ['pending_photo']);
    if (teacherTelegramId) await notifyTeacher(teacherTelegramId, `Lesson saved: ${lessonLine(lesson)}.`);
    return lesson;
  }
  if (teacherTelegramId) await requestLessonPhoto(teacherTelegramId, result.lesson);
  return result.lesson;
}

/**
 * Must run inside tx(). Counts the lesson: charges the student by duration (subscription),
 * stores what was taken, and moves the lesson to done. `patch` adds photo or no-photo fields.
 */
function countLessonSync(latest: Lesson, by: string, patch: Partial<Lesson>): Lesson {
  const student = findStudentRow(latest.student_id)!;
  let balanceAfter = '';
  let charged = 0;
  if (student.type === 'subscription') {
    const res = applyBalanceChangeSync({
      studentId: student.student_id,
      change: -lessonCharge(latest.duration_min, student.lesson_length_min),
      reason: 'lesson',
      lessonId: latest.lesson_id,
      by,
    });
    balanceAfter = String(res.balanceAfter);
    charged = -res.change;
  }
  updateLessonSync(latest.lesson_id, {
    state: 'done',
    charged,
    balance_after: balanceAfter,
    confirmed_at: nowIso(readSettings().timezone),
    ...patch,
  }, latest.state);
  return findLessonRow(latest.lesson_id)!;
}

const NO_PHOTO_HEADER: Record<NoPhotoBy, string> = {
  teacher: '📝 NO PHOTO · marked by the teacher',
  admin: '📝 NO PHOTO · marked by the admin',
  not_required: '📝 NO PHOTO · photo not required for this teacher',
};

/** Caption with the student's status and balance as they are now (after the change). */
async function currentCaption(lesson: Lesson, header: string): Promise<string> {
  const student = findStudentRow(lesson.student_id);
  return lessonCaption(lesson, header, {
    status: student?.status,
    balanceAfter: lesson.state === 'done' ? lesson.balance_after : undefined,
  });
}

/**
 * Counts a waiting (or cancelled) lesson without a photo and posts it to the channel as text.
 * No-op when the lesson is no longer in one of the `from` states.
 */
async function countWithoutPhoto(
  lessonId: string,
  noPhoto: NoPhotoBy,
  by: string,
  from: LessonState[],
): Promise<{ lesson: Lesson; changed: boolean }> {
  const outcome = tx(() => {
    const latest = findLessonRow(lessonId);
    if (!latest) throw httpError('Lesson not found', 404);
    if (!from.includes(latest.state)) return { lesson: latest, changed: false, before: latest.state };
    // A cancelled lesson that had a photo keeps it: only a lesson with no photo is marked.
    const lesson = countLessonSync(latest, by, {
      no_photo: latest.photo_link ? latest.no_photo : noPhoto,
      cancelled_at: '',
      cancelled_by: '',
    });
    writeAudit({ entity: 'lesson', entity_id: lessonId, field: 'state', old_value: latest.state, new_value: 'done', by });
    return { lesson, changed: true, before: latest.state };
  });
  if (!outcome.changed) return outcome;

  let lesson = outcome.lesson;
  const header = outcome.before === 'cancelled'
    ? `✅ RESTORED by ${by}${lesson.photo_link ? '' : ' · no photo'}`
    : NO_PHOTO_HEADER[noPhoto];
  const messageId = await postToChannel(await currentCaption(lesson, header));
  if (messageId && !lesson.photo_message_id) {
    lesson = tx(() => {
      updateLessonSync(lessonId, { photo_message_id: String(messageId) });
      return findLessonRow(lessonId)!;
    });
  }
  const student = await getStudent(lesson.student_id);
  await sendLessonAlerts(lesson, student, student.type === 'subscription' ? Number(lesson.balance_after) : undefined);
  return { lesson, changed: true };
}

/** Teacher (or admin) counts a waiting lesson without a photo. */
export async function skipLessonPhoto(lessonId: string, user: AuthUser): Promise<Lesson> {
  const lesson = await getLesson(lessonId);
  if (user.role === 'teacher' && lesson.teacher_id !== user.teacherId) throw httpError('Forbidden', 403);
  if (lesson.state !== 'pending_photo') throw httpError('This lesson is not waiting for a photo', 400);
  const by: NoPhotoBy = user.role === 'admin' ? 'admin' : 'teacher';
  const { lesson: counted, changed } = await countWithoutPhoto(lessonId, by, user.name, ['pending_photo']);
  if (changed && user.role === 'teacher') {
    await notifyAdmins(`Teacher ${user.name} counted a lesson without a photo\n${lessonCaption(counted)}`);
  }
  return counted;
}

/** Admin moves a lesson to any state. The balance and the channel follow the move. */
export async function setLessonState(lessonId: string, target: LessonState, user: AuthUser): Promise<Lesson> {
  if (user.role !== 'admin') throw httpError('Admins only', 403);
  const lesson = await getLesson(lessonId);
  if (lesson.state === target) return lesson;
  if (target === 'cancelled') return cancelLesson(lessonId, user);
  if (target === 'done') {
    return (await countWithoutPhoto(lessonId, 'admin', user.name, ['pending_photo', 'cancelled'])).lesson;
  }
  return reopenLesson(lessonId, user);
}

/**
 * Back to "waiting for photo": a done lesson gives back what it took and forgets its photo
 * (the old channel post stays as history). The teacher is asked for a photo once.
 */
async function reopenLesson(lessonId: string, user: AuthUser): Promise<Lesson> {
  const settings = readSettings();
  const outcome = tx(() => {
    const current = findLessonRow(lessonId)!;
    if (current.state === 'pending_photo') return { lesson: current, before: current.state, changed: false };
    if (current.state === 'done' && current.charged) {
      const student = findStudentRow(current.student_id);
      if (student?.type === 'subscription') {
        applyBalanceChangeSync({
          studentId: current.student_id,
          change: current.charged,
          reason: 'lesson_reopen',
          lessonId,
          by: user.name,
        });
      }
    }
    const now = nowIso(settings.timezone);
    updateLessonSync(lessonId, {
      state: 'pending_photo',
      charged: 0,
      balance_after: '',
      confirmed_at: '',
      photo_link: '',
      photo_file_id: '',
      photo_message_id: '',
      no_photo: '',
      cancelled_at: '',
      cancelled_by: '',
      // No automatic reminders for a reopened lesson: the teacher gets one request below.
      reminder_sent: now,
      admin_alerted: now,
    }, current.state);
    writeAudit({
      entity: 'lesson', entity_id: lessonId, field: 'state', old_value: current.state, new_value: 'pending_photo', by: user.name,
    });
    return { lesson: findLessonRow(lessonId)!, before: current.state, changed: true };
  });
  if (!outcome.changed) return outcome.lesson;
  if (outcome.before === 'done') {
    await postToChannel(await currentCaption(outcome.lesson, `↩️ REOPENED by ${user.name} · waiting for a photo again`));
  }
  const teacher = findTeacherRow(outcome.lesson.teacher_id);
  if (teacher?.telegram_id && teacher.active) await requestLessonPhoto(teacher.telegram_id, outcome.lesson);
  return outcome.lesson;
}

/** Done lessons of a teacher that were counted without a photo, newest first (for a late photo). */
export function lessonsMissingPhoto(teacherId: string, limit = 5): Lesson[] {
  if (!teacherId) return [];
  return db.prepare(
    `SELECT * FROM lessons WHERE teacher_id = ? AND state = 'done' AND no_photo <> '' AND photo_link = ''
     ORDER BY created_at DESC LIMIT ?`,
  ).all(teacherId, limit) as Lesson[];
}

/** A photo sent after the lesson was counted without one. The balance is not touched. */
export async function attachLatePhoto(lessonId: string, fileId: string, user: AuthUser): Promise<Lesson> {
  const lesson = await getLesson(lessonId);
  if (user.role === 'teacher' && lesson.teacher_id !== user.teacherId) throw httpError('Forbidden', 403);
  if (lesson.state !== 'done' || lesson.photo_link) throw httpError('This lesson does not need a photo', 400);
  const channelId = getPhotoChannelId();
  if (!channelId) throw httpError('Photo channel is not configured yet', 500);
  const sent = await getApi().sendPhoto(channelId, fileId, { caption: await currentCaption(lesson, '📷 PHOTO ADDED LATER') });
  const link = channelLink(sent.message_id);
  try {
    return tx(() => {
      const ok = updateLessonSync(lessonId, {
        photo_file_id: sent.photo?.at(-1)?.file_id ?? fileId,
        photo_message_id: String(sent.message_id),
        photo_link: link,
      }, 'done');
      if (!ok) throw httpError('Lesson changed, try again', 409);
      writeAudit({ entity: 'lesson', entity_id: lessonId, field: 'photo', old_value: '', new_value: link, by: user.name });
      return findLessonRow(lessonId)!;
    });
  } catch (error) {
    await deleteChannelPost(sent.message_id);
    throw error;
  }
}

export async function pendingPhotosForTeacher(teacherId: string): Promise<Lesson[]> {
  if (!teacherId) return [];
  return db
    .prepare("SELECT * FROM lessons WHERE teacher_id = ? AND state = 'pending_photo' ORDER BY created_at")
    .all(teacherId) as Lesson[];
}

async function deleteChannelPost(messageId: number) {
  const channelId = getPhotoChannelId();
  if (!channelId) return;
  try {
    await getApi().deleteMessage(channelId, messageId);
  } catch (error) {
    console.error('Failed to delete orphan channel post', messageId, error);
  }
}

export async function confirmLessonWithPhoto(input: {
  lesson: Lesson;
  fileId: string;
  buffer?: Buffer;
}): Promise<Lesson> {
  const channelId = getPhotoChannelId();
  if (!channelId) throw httpError('Photo channel is not configured yet', 500);

  const current = await getLesson(input.lesson.lesson_id);
  if (current.state !== 'pending_photo') return current;
  const studentBefore = await getStudent(current.student_id);
  const isSub = studentBefore.type === 'subscription';
  const predictedCharge = isSub ? lessonCharge(current.duration_min, studentBefore.lesson_length_min) : 0;
  const predictedBalance = isSub ? roundBalance(studentBefore.balance - predictedCharge) : studentBefore.balance;

  const caption = lessonCaption(current, '', {
    status: statusAfterBalance(studentBefore, predictedBalance, -predictedCharge, 'lesson'),
    balanceAfter: isSub ? predictedBalance : undefined,
  });
  const api = getApi();
  const sent = input.buffer
    ? await api.sendPhoto(channelId, new InputFile(input.buffer, 'lesson.jpg'), { caption })
    : await api.sendPhoto(channelId, input.fileId, { caption });

  const photoFileId = sent.photo?.at(-1)?.file_id ?? input.fileId;
  const messageId = String(sent.message_id);
  const link = channelLink(messageId);

  let outcome: { lesson: Lesson; applied: boolean };
  try {
    outcome = tx(() => {
      const latest = findLessonRow(current.lesson_id)!;
      if (latest.state !== 'pending_photo') return { lesson: latest, applied: false };
      const lesson = countLessonSync(latest, latest.teacher_name, {
        photo_link: link,
        photo_file_id: photoFileId,
        photo_message_id: messageId,
      });
      return { lesson, applied: true };
    });
  } catch (error) {
    await deleteChannelPost(sent.message_id);
    throw error;
  }

  if (!outcome.applied) {
    // Another request confirmed this lesson while we were uploading: drop our duplicate post.
    await deleteChannelPost(sent.message_id);
    return outcome.lesson;
  }

  const student = await getStudent(outcome.lesson.student_id);
  await sendLessonAlerts(
    outcome.lesson,
    student,
    student.type === 'subscription' ? Number(outcome.lesson.balance_after) : undefined,
  );
  return outcome.lesson;
}

function canEdit(lesson: Lesson, user: AuthUser, editWindowMin: number) {
  if (lesson.state !== 'done') return false;
  if (user.role === 'admin') return true;
  if (user.role === 'teacher' && lesson.teacher_id !== user.teacherId) return false;
  return minutesAgo(lesson.confirmed_at) <= editWindowMin;
}

export async function cancelLesson(lessonId: string, user: AuthUser): Promise<Lesson> {
  const settings = readSettings();
  const lesson = await getLesson(lessonId);
  if (lesson.state === 'cancelled') return lesson;
  if (lesson.state === 'pending_photo' && user.role === 'teacher' && lesson.teacher_id !== user.teacherId) {
    throw httpError('Forbidden', 403);
  }
  if (lesson.state === 'done' && !canEdit(lesson, user, settings.edit_window_min)) {
    throw httpError('Edit window has expired', 403);
  }

  const { lesson: cancelled, changed } = tx(() => {
    const current = findLessonRow(lessonId)!;
    // Idempotent: re-check inside the transaction, a retry after success is a no-op.
    if (current.state === 'cancelled') return { lesson: current, changed: false };
    if (current.state === 'done') {
      const student = findStudentRow(current.student_id);
      if (student?.type === 'subscription' && current.charged) {
        applyBalanceChangeSync({
          studentId: current.student_id,
          change: current.charged,
          reason: 'lesson_cancel',
          lessonId,
          by: user.name,
        });
      }
    }
    updateLessonSync(lessonId, {
      state: 'cancelled',
      cancelled_at: nowIso(settings.timezone),
      cancelled_by: user.name,
    }, current.state);
    writeAudit({
      entity: 'lesson',
      entity_id: lessonId,
      field: 'state',
      old_value: current.state,
      new_value: 'cancelled',
      by: user.name,
    });
    return { lesson: findLessonRow(lessonId)!, changed: true };
  });

  if (!changed) return cancelled;
  await markChannelCancelled(cancelled);
  if (lesson.state === 'done') {
    await postToChannel(await currentCaption(cancelled, `↩️ CANCELLED by ${user.name}`));
  }
  if (user.role === 'teacher') {
    const what = lesson.state === 'pending_photo' ? 'a pending lesson' : 'a lesson';
    await notifyAdmins(`Teacher cancelled ${what}\n${lessonCaption(cancelled)}`);
  }
  return cancelled;
}

export async function editLesson(lessonId: string, patch: EditLessonInput, user: AuthUser): Promise<Lesson> {
  const settings = readSettings();
  const lesson = await getLesson(lessonId);
  if (lesson.state === 'cancelled') throw httpError('Cancelled lessons cannot be edited', 400);
  if (user.role === 'teacher' && lesson.teacher_id !== user.teacherId) throw httpError('Forbidden', 403);
  if (user.role === 'teacher' && patch.student_id && patch.student_id !== lesson.student_id) {
    throw httpError('Teachers cannot change the student', 403);
  }
  if (lesson.state === 'done' && !canEdit(lesson, user, settings.edit_window_min)) {
    throw httpError('Edit window has expired', 403);
  }
  if (patch.lesson_date && user.role === 'teacher') {
    const today = todayYmd(settings.timezone);
    if (patch.lesson_date > today) throw httpError('Lesson date cannot be in the future', 400);
    if (daysBetweenYmd(patch.lesson_date, today) > settings.backdate_days) {
      throw httpError(`Lesson date cannot be older than ${settings.backdate_days} days`, 400);
    }
  }

  const updated = tx(() => {
    const current = findLessonRow(lessonId)!;
    if (current.state === 'cancelled') throw httpError('Cancelled lessons cannot be edited', 400);
    const next: Partial<Lesson> = {};
    if (patch.duration_min !== undefined) next.duration_min = patch.duration_min;
    if (patch.lesson_date !== undefined) next.lesson_date = patch.lesson_date;
    if (patch.comment !== undefined) next.comment = patch.comment;

    const duration = patch.duration_min ?? current.duration_min;

    // Compared against the row read inside the transaction, so a retried move is a no-op.
    if (patch.student_id && patch.student_id !== current.student_id) {
      const to = findStudentRow(patch.student_id);
      if (!to) throw httpError('Student not found', 404);
      next.student_id = to.student_id;
      next.student_name = to.name;
      next.student_type = to.type;
      next.status_at_lesson = to.status;
      if (current.state === 'done') {
        // Give the old student back exactly what was taken, charge the new one by their lesson length.
        const from = findStudentRow(current.student_id);
        if (from?.type === 'subscription' && current.charged) {
          applyBalanceChangeSync({
            studentId: from.student_id,
            change: current.charged,
            reason: 'lesson_moved',
            lessonId,
            by: user.name,
          });
        }
        if (to.type === 'subscription') {
          const res = applyBalanceChangeSync({
            studentId: to.student_id,
            change: -lessonCharge(duration, to.lesson_length_min),
            reason: 'lesson_moved',
            lessonId,
            by: user.name,
          });
          next.balance_after = String(res.balanceAfter);
          next.charged = -res.change;
        } else {
          next.balance_after = '';
          next.charged = 0;
        }
      }
    } else if (current.state === 'done' && duration !== current.duration_min) {
      // A counted lesson got longer or shorter: charge or give back the difference.
      const student = findStudentRow(current.student_id);
      if (student?.type === 'subscription') {
        const diff = roundTo6(current.charged - lessonCharge(duration, student.lesson_length_min));
        if (diff !== 0) {
          const res = applyBalanceChangeSync({
            studentId: student.student_id,
            change: diff,
            reason: 'lesson_edit',
            lessonId,
            by: user.name,
          });
          next.balance_after = String(res.balanceAfter);
          next.charged = roundTo6(current.charged - res.change);
        }
      }
    }

    const changed = Object.entries(next).filter(
      ([field, value]) => String((current as unknown as Record<string, unknown>)[field] ?? '') !== String(value),
    );
    updateLessonSync(lessonId, Object.fromEntries(changed) as Partial<Lesson>);
    for (const [field, value] of changed) {
      writeAudit({
        entity: 'lesson',
        entity_id: lessonId,
        field,
        old_value: String((current as unknown as Record<string, unknown>)[field] ?? ''),
        new_value: String(value),
        by: user.name,
      });
    }
    return findLessonRow(lessonId)!;
  });

  await refreshChannelCaption(updated);
  if (user.role === 'teacher') {
    await notifyAdmins(`Teacher edited a lesson\n${lessonCaption(updated)}`);
  }
  return updated;
}

export async function replaceLessonPhoto(lessonId: string, fileId: string, user: AuthUser): Promise<Lesson> {
  const settings = readSettings();
  const lesson = await getLesson(lessonId);
  if (lesson.state === 'pending_photo') {
    return confirmLessonWithPhoto({ lesson, fileId });
  }
  if (user.role === 'teacher' && lesson.teacher_id !== user.teacherId) throw httpError('Forbidden', 403);
  if (!canEdit(lesson, user, settings.edit_window_min)) {
    throw httpError('Edit window has expired', 403);
  }
  const channelId = getPhotoChannelId();
  if (!channelId) throw httpError('Photo channel is not configured yet', 500);
  const sent = await getApi().sendPhoto(channelId, fileId, {
    caption: lessonCaption(lesson, 'UPDATED PHOTO'),
  });
  const link = channelLink(sent.message_id);
  let updated: Lesson;
  try {
    updated = tx(() => {
      updateLessonSync(lessonId, {
        photo_file_id: sent.photo?.at(-1)?.file_id ?? fileId,
        photo_message_id: String(sent.message_id),
        photo_link: link,
      }, 'done');
      writeAudit({
        entity: 'lesson',
        entity_id: lessonId,
        field: 'photo',
        old_value: lesson.photo_link,
        new_value: link,
        by: user.name,
      });
      return findLessonRow(lessonId)!;
    });
  } catch (error) {
    await deleteChannelPost(sent.message_id);
    throw error;
  }
  if (user.role === 'teacher') {
    await notifyAdmins(`Teacher replaced a lesson photo\n${lessonCaption(updated)}`);
  }
  return updated;
}

async function markChannelCancelled(lesson: Lesson) {
  await editChannelPost(lesson, lessonCaption(lesson, 'CANCELLED'));
}

async function refreshChannelCaption(lesson: Lesson) {
  await editChannelPost(lesson, lessonCaption(lesson, lesson.state === 'cancelled' ? 'CANCELLED' : 'UPDATED'));
}

const claimReminderStmt = db.prepare(
  "UPDATE lessons SET reminder_sent = ? WHERE lesson_id = ? AND reminder_sent = '' AND state = 'pending_photo'",
);
const claimAdminAlertStmt = db.prepare(
  "UPDATE lessons SET admin_alerted = ? WHERE lesson_id = ? AND admin_alerted = '' AND state = 'pending_photo'",
);

let remindersRunning = false;

/**
 * Runs every minute. Overlapping runs are skipped, and each reminder is "claimed"
 * with a conditional UPDATE before it is sent, so a teacher never gets it twice.
 */
export async function processPhotoReminders() {
  if (remindersRunning) return;
  remindersRunning = true;
  try {
    const settings = readSettings();
    const pending = db
      .prepare("SELECT * FROM lessons WHERE state = 'pending_photo' AND (reminder_sent = '' OR admin_alerted = '')")
      .all() as Lesson[];
    for (const lesson of pending) {
      const age = minutesAgo(lesson.created_at, settings.timezone);
      const now = nowIso(settings.timezone);
      if (!lesson.reminder_sent && age >= settings.photo_reminder_min
        && claimReminderStmt.run(now, lesson.lesson_id).changes === 1) {
        const teacher = findTeacherRow(lesson.teacher_id);
        // Photos turned off for this teacher: no reminder, the admin settles what is left.
        if (teacher?.telegram_id && teacher.photo_required) await requestLessonPhoto(teacher.telegram_id, lesson);
      }
      if (!lesson.admin_alerted && age >= settings.photo_admin_alert_min
        && claimAdminAlertStmt.run(now, lesson.lesson_id).changes === 1) {
        await alertAdminsNoPhoto(lesson, settings.photo_admin_alert_min);
      }
    }
  } finally {
    remindersRunning = false;
  }
}

export function remainingEditSeconds(lesson: Lesson, editWindowMin: number): number {
  if (lesson.state !== 'done' || !lesson.confirmed_at) return 0;
  const used = minutesAgo(lesson.confirmed_at) * 60;
  return Math.max(0, Math.floor(editWindowMin * 60 - used));
}
