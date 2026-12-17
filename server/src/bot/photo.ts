import { randomBytes } from 'node:crypto';
import type { Context } from 'grammy';
import { InlineKeyboard } from 'grammy';
import type { AuthUser, Lesson } from '@school/shared';
import {
  attachLatePhoto,
  confirmLessonWithPhoto,
  getLesson,
  lessonsMissingPhoto,
  pendingPhotosForTeacher,
  replaceLessonPhoto,
  setLessonState,
  skipLessonPhoto,
} from '../services/lessons.js';
import { findTeacherByTelegramId } from '../services/teachers.js';
import { isAdmin } from '../config.js';
import { prettyDate } from '../time.js';
import { putState, takeState } from '../services/botState.js';

/** Photo waiting for "which lesson?" choice. Stored in DB, expires in 10 minutes. */
function rememberFile(fileId: string): string {
  const token = randomBytes(6).toString('base64url');
  putState(`photo:${token}`, fileId);
  return token;
}

/** "Replace photo" mode: only the next photo within 10 minutes goes to the lesson. */
export function setAwaitingPhotoReplace(telegramId: string, lessonId: string) {
  putState(`replace:${telegramId}`, lessonId);
}

/** Who pressed a button or sent a photo: an admin, an approved teacher, or nobody we know. */
async function botUser(from: NonNullable<Context['from']>): Promise<AuthUser | null> {
  if (isAdmin(from.id)) {
    return {
      telegramId: String(from.id),
      name: [from.first_name, from.last_name].filter(Boolean).join(' '),
      username: from.username ?? '',
      role: 'admin',
    };
  }
  const teacher = await findTeacherByTelegramId(String(from.id));
  if (!teacher?.active) return null;
  return {
    telegramId: String(from.id),
    name: teacher.name,
    username: teacher.username,
    role: 'teacher',
    teacherId: teacher.teacher_id,
  };
}

const lessonButton = (lesson: Lesson) => `${lesson.student_name} · ${lesson.duration_min}m · ${prettyDate(lesson.lesson_date)}`;

export async function handleIncomingPhoto(ctx: Context) {
  const from = ctx.from;
  if (!from) return;
  const fileId = ctx.message?.photo?.at(-1)?.file_id ?? ctx.message?.document?.file_id;
  const isImageDoc = ctx.message?.document?.mime_type?.startsWith('image/');
  if (!fileId || (ctx.message?.document && !isImageDoc && !ctx.message.photo)) {
    return;
  }
  if (ctx.message?.document && !isImageDoc) return;

  const replaceId = takeState(`replace:${from.id}`);
  if (replaceId) {
    const user = await botUser(from);
    if (!user) {
      await ctx.reply('Access denied.');
      return;
    }
    try {
      const lesson = await replaceLessonPhoto(replaceId, fileId, user);
      await ctx.reply(`Photo updated for ${lesson.student_name}.`);
    } catch (error) {
      await ctx.reply(`Could not replace the photo: ${error instanceof Error ? error.message : 'error'}`);
    }
    return;
  }

  const teacher = await findTeacherByTelegramId(String(from.id));
  if (!teacher?.active && !isAdmin(from.id)) {
    await ctx.reply('You are not an approved teacher yet.');
    return;
  }

  const teacherId = teacher?.teacher_id;
  const pending = teacherId ? await pendingPhotosForTeacher(teacherId) : [];
  if (!pending.length) {
    // Maybe a photo for a lesson that was counted without one.
    const missing = teacherId ? lessonsMissingPhoto(teacherId) : [];
    if (!missing.length) {
      await ctx.reply('There is no lesson waiting for a photo. Open the Mini App to mark a lesson first.');
      return;
    }
    const token = rememberFile(fileId);
    const keyboard = new InlineKeyboard();
    for (const lesson of missing) keyboard.text(lessonButton(lesson), `late:${lesson.lesson_id}:${token}`).row();
    await ctx.reply('No lesson is waiting for a photo. Add it to a lesson that was saved without one?', {
      reply_markup: keyboard,
    });
    return;
  }

  if (pending.length === 1) {
    try {
      const lesson = await confirmLessonWithPhoto({ lesson: pending[0], fileId });
      await ctx.reply(`Lesson saved: ${lesson.student_name}, ${lesson.duration_min} min, ${prettyDate(lesson.lesson_date)}.`);
    } catch (error) {
      console.error('Photo confirm failed', error);
      await ctx.reply('Could not save the lesson, please send the photo again.');
    }
    return;
  }

  const keyboard = new InlineKeyboard();
  const token = rememberFile(fileId);
  for (const lesson of pending.slice(0, 10)) {
    keyboard.text(lessonButton(lesson), `photo:${lesson.lesson_id}:${token}`).row();
  }
  await ctx.reply('Which lesson is this photo for?', { reply_markup: keyboard });
}

export async function handlePhotoChoice(ctx: Context, lessonId: string, token: string) {
  const fileId = takeState(`photo:${token}`);
  if (!fileId) {
    await ctx.answerCallbackQuery({ text: 'Photo expired, send it again' });
    return;
  }
  const pending = await pendingPhotosForTeacher(
    (await findTeacherByTelegramId(String(ctx.from?.id)))?.teacher_id ?? '',
  );
  const lesson = pending.find((l) => l.lesson_id === lessonId);
  if (!lesson) {
    await ctx.answerCallbackQuery({ text: 'Lesson is no longer waiting for a photo' });
    return;
  }
  let confirmed;
  try {
    confirmed = await confirmLessonWithPhoto({ lesson, fileId });
  } catch (error) {
    console.error('Photo confirm failed', error);
    await ctx.answerCallbackQuery({ text: 'Could not save, send the photo again', show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery({ text: 'Saved' });
  await ctx.editMessageText(`Lesson saved: ${confirmed.student_name}, ${confirmed.duration_min} min.`);
}

/** A photo sent after the lesson was counted without one (see handleIncomingPhoto). */
export async function handleLatePhotoChoice(ctx: Context, lessonId: string, token: string) {
  const user = ctx.from ? await botUser(ctx.from) : null;
  if (!user) {
    await ctx.answerCallbackQuery({ text: 'Access denied', show_alert: true });
    return;
  }
  const fileId = takeState(`photo:${token}`);
  if (!fileId) {
    await ctx.answerCallbackQuery({ text: 'Photo expired, send it again' });
    return;
  }
  try {
    const lesson = await attachLatePhoto(lessonId, fileId, user);
    await ctx.answerCallbackQuery({ text: 'Photo added' });
    await ctx.editMessageText(`Photo added: ${lesson.student_name}, ${lesson.duration_min} min, ${prettyDate(lesson.lesson_date)}.`);
  } catch (error) {
    await ctx.answerCallbackQuery({
      text: `Could not add the photo: ${error instanceof Error ? error.message : 'error'}`,
      show_alert: true,
    });
  }
}

/** "Send without photo" under the bot's photo request. */
export async function handleNoPhoto(ctx: Context, lessonId: string) {
  const user = ctx.from ? await botUser(ctx.from) : null;
  if (!user) {
    await ctx.answerCallbackQuery({ text: 'Access denied', show_alert: true });
    return;
  }
  let lesson: Lesson;
  try {
    lesson = await getLesson(lessonId);
  } catch {
    await ctx.answerCallbackQuery({ text: 'Lesson not found', show_alert: true });
    return;
  }
  if (lesson.state !== 'pending_photo') {
    await ctx.answerCallbackQuery({ text: lesson.state === 'done' ? 'This lesson is already saved' : 'This lesson was cancelled' });
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    return;
  }
  try {
    const saved = await skipLessonPhoto(lessonId, user);
    await ctx.answerCallbackQuery({ text: 'Saved without photo' });
    await ctx.editMessageText(`Lesson saved without photo: ${saved.student_name}, ${saved.duration_min} min, ${prettyDate(saved.lesson_date)}.`);
  } catch (error) {
    await ctx.answerCallbackQuery({
      text: `Could not save: ${error instanceof Error ? error.message : 'error'}`,
      show_alert: true,
    });
  }
}

const ADMIN_ACTION_RESULT = {
  done: '✅ Marked done without photo',
  cancel: '❌ Cancelled',
} as const;

/** Buttons under the admin's "No photo for N min" alert. */
export async function handleAdminLessonAction(ctx: Context, action: 'done' | 'cancel', lessonId: string) {
  const user = ctx.from ? await botUser(ctx.from) : null;
  if (!user || user.role !== 'admin') {
    await ctx.answerCallbackQuery({ text: 'Admins only', show_alert: true });
    return;
  }
  const original = ctx.callbackQuery?.message && 'text' in ctx.callbackQuery.message ? ctx.callbackQuery.message.text ?? '' : '';
  let lesson: Lesson;
  try {
    lesson = await getLesson(lessonId);
  } catch {
    await ctx.answerCallbackQuery({ text: 'Lesson not found', show_alert: true });
    return;
  }
  if (lesson.state !== 'pending_photo') {
    // Settled elsewhere (photo arrived, teacher or another admin acted): show how it ended.
    const now = lesson.state === 'done' ? (lesson.photo_link ? '✅ Done, photo received' : '✅ Done') : '❌ Cancelled';
    await ctx.answerCallbackQuery({ text: 'Already settled' });
    await ctx.editMessageText(`${original}\n\n${now}`).catch(() => {});
    return;
  }
  try {
    await setLessonState(lessonId, action === 'done' ? 'done' : 'cancelled', user);
    await ctx.answerCallbackQuery({ text: action === 'done' ? 'Marked done' : 'Cancelled' });
    await ctx.editMessageText(`${original}\n\n${ADMIN_ACTION_RESULT[action]} by ${user.name}`);
  } catch (error) {
    await ctx.answerCallbackQuery({
      text: `Failed: ${error instanceof Error ? error.message : 'error'}`,
      show_alert: true,
    });
  }
}
