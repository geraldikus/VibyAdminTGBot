import { randomUUID } from 'node:crypto';
import type { Teacher } from '@school/shared';
import { monthBounds, nowIso, todayYmd } from '../time.js';
import { config } from '../config.js';
import { getApiOrNull } from './notify.js';
import { db, tx } from '../db/index.js';
import { findTeacherByTelegramRow, findTeacherRow, readSettings, toTeacher } from '../db/rows.js';
import { httpError } from '../errors.js';
import { writeAudit } from './audit.js';

const listStmt = db.prepare('SELECT * FROM teachers ORDER BY name');

export async function listTeachers(includeInactive = true): Promise<Teacher[]> {
  const rows = (listStmt.all() as Parameters<typeof toTeacher>[0][]).map(toTeacher);
  return includeInactive ? rows : rows.filter((t) => t.active);
}

export async function findTeacherByTelegramId(telegramId: string): Promise<Teacher | undefined> {
  return findTeacherByTelegramRow(String(telegramId));
}

export async function findTeacherById(teacherId: string): Promise<Teacher | undefined> {
  return findTeacherRow(teacherId);
}

const insertPendingStmt = db.prepare(
  `INSERT INTO teachers (teacher_id, telegram_id, name, username, active, created_at)
   VALUES (@teacher_id, @telegram_id, @name, @username, 0, @created_at)
   ON CONFLICT (telegram_id) WHERE telegram_id <> '' DO NOTHING`,
);

/** Atomic: two concurrent /start calls create exactly one row (unique telegram_id). */
export async function upsertPendingTeacher(input: {
  telegramId: string;
  name: string;
  username: string;
}): Promise<{ teacher: Teacher; created: boolean }> {
  const telegramId = String(input.telegramId);
  return tx(() => {
    const info = insertPendingStmt.run({
      teacher_id: randomUUID(),
      telegram_id: telegramId,
      name: input.name || `Teacher ${telegramId}`,
      username: input.username,
      created_at: nowIso(),
    });
    const teacher = findTeacherByTelegramRow(telegramId)!;
    return { teacher, created: info.changes === 1 };
  });
}

export async function approveTeacher(teacherId: string, by: string): Promise<Teacher> {
  return tx(() => {
    const teacher = findTeacherRow(teacherId);
    if (!teacher) throw httpError('Teacher not found', 404);
    if (teacher.active) return teacher;
    db.prepare('UPDATE teachers SET active = 1 WHERE teacher_id = ?').run(teacherId);
    writeAudit({ entity: 'teacher', entity_id: teacherId, field: 'active', old_value: 'FALSE', new_value: 'TRUE', by });
    return { ...teacher, active: true };
  });
}

export async function updateTeacher(
  teacherId: string,
  patch: { name?: string; active?: boolean; photo_required?: boolean },
  by: string,
): Promise<Teacher> {
  return tx(() => {
    const teacher = findTeacherRow(teacherId);
    if (!teacher) throw httpError('Teacher not found', 404);
    if (patch.name !== undefined && patch.name !== teacher.name) {
      db.prepare('UPDATE teachers SET name = ? WHERE teacher_id = ?').run(patch.name, teacherId);
      db.prepare('UPDATE students SET teacher_name = ? WHERE teacher_id = ?').run(patch.name, teacherId);
      writeAudit({ entity: 'teacher', entity_id: teacherId, field: 'name', old_value: teacher.name, new_value: patch.name, by });
    }
    if (patch.active !== undefined && patch.active !== teacher.active) {
      db.prepare('UPDATE teachers SET active = ? WHERE teacher_id = ?').run(patch.active ? 1 : 0, teacherId);
      writeAudit({
        entity: 'teacher',
        entity_id: teacherId,
        field: 'active',
        old_value: String(teacher.active),
        new_value: String(patch.active),
        by,
      });
    }
    if (patch.photo_required !== undefined && patch.photo_required !== teacher.photo_required) {
      db.prepare('UPDATE teachers SET photo_required = ? WHERE teacher_id = ?').run(patch.photo_required ? 1 : 0, teacherId);
      writeAudit({
        entity: 'teacher',
        entity_id: teacherId,
        field: 'photo_required',
        old_value: String(teacher.photo_required),
        new_value: String(patch.photo_required),
        by,
      });
    }
    return findTeacherRow(teacherId)!;
  });
}

export interface TelegramProfile {
  first_name: string;
  last_name: string;
  username: string;
  bio: string;
  /** Small profile photo as a data: URL (the file URL would expose the bot token). */
  avatar: string;
}

export interface TeacherStats {
  active_students: number;
  lessons_this_month: number;
  pending_photos: number;
  without_photo_this_month: number;
}

const statsStmt = db.prepare<{ id: string; start: string; end: string }, TeacherStats>(`
  SELECT
    (SELECT COUNT(*) FROM students WHERE teacher_id = @id AND active = 1) AS active_students,
    (SELECT COUNT(*) FROM lessons WHERE teacher_id = @id AND state = 'done' AND lesson_date BETWEEN @start AND @end) AS lessons_this_month,
    (SELECT COUNT(*) FROM lessons WHERE teacher_id = @id AND state = 'pending_photo') AS pending_photos,
    (SELECT COUNT(*) FROM lessons WHERE teacher_id = @id AND state = 'done' AND no_photo <> '' AND photo_link = ''
       AND lesson_date BETWEEN @start AND @end) AS without_photo_this_month
`);

/** Live data from Telegram. Null when the bot is not running (local demo) or Telegram fails. */
async function fetchTelegramProfile(telegramId: string): Promise<TelegramProfile | null> {
  const api = getApiOrNull();
  if (!api || !telegramId) return null;
  try {
    const chat = await api.getChat(Number(telegramId)) as {
      first_name?: string; last_name?: string; username?: string; bio?: string;
    };
    let avatar = '';
    try {
      const photos = await api.getUserProfilePhotos(Number(telegramId), { limit: 1 });
      const smallest = photos.photos[0]?.[0];
      if (smallest) {
        const file = await api.getFile(smallest.file_id);
        if (file.file_path) {
          const res = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`);
          if (res.ok) avatar = `data:image/jpeg;base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
        }
      }
    } catch (error) {
      console.warn('Could not load teacher avatar', telegramId, error instanceof Error ? error.message : error);
    }
    return {
      first_name: chat.first_name ?? '',
      last_name: chat.last_name ?? '',
      username: chat.username ?? '',
      bio: chat.bio ?? '',
      avatar,
    };
  } catch (error) {
    console.warn('Could not load Telegram profile', telegramId, error instanceof Error ? error.message : error);
    return null;
  }
}

const currentMonthYm = (tz: string) => todayYmd(tz).slice(0, 7);

export async function getTeacherProfile(teacherId: string): Promise<{
  teacher: Teacher;
  telegram: TelegramProfile | null;
  stats: TeacherStats;
}> {
  const teacher = findTeacherRow(teacherId);
  if (!teacher) throw httpError('Teacher not found', 404);
  const { start, end } = monthBounds(currentMonthYm(readSettings().timezone));
  const stats = statsStmt.get({ id: teacherId, start, end })!;
  return { teacher, telegram: await fetchTelegramProfile(teacher.telegram_id), stats };
}
