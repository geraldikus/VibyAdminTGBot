import type { Api } from 'grammy';
import { InlineKeyboard } from 'grammy';
import type { Lesson, Status, Student } from '@school/shared';
import { STATUS_EMOJI, formatBalance } from '@school/shared';
import { config, isAdmin } from '../config.js';
import { prettyDate } from '../time.js';
import { getRawSetting, writeSetting } from './settings.js';

let api: Api | null = null;
let photoChannelId = config.photoChannelId;

/** PHOTO_CHANNEL_ID from env wins; otherwise the value an admin set with /setchannel. */
export async function loadPhotoChannelId() {
  if (photoChannelId) return photoChannelId;
  const stored = getRawSetting('photo_channel_id');
  if (stored) photoChannelId = stored;
  return photoChannelId;
}

export function setBotApi(next: Api) {
  api = next;
}

/** Only called from the admin-only /setchannel command. */
export async function setPhotoChannelId(id: string) {
  photoChannelId = id;
  await writeSetting('photo_channel_id', id);
}

export function photoChannelFromEnv(): boolean {
  return Boolean(config.photoChannelId);
}

export function getPhotoChannelId(): string {
  return photoChannelId;
}

export function getApiOrNull(): Api | null {
  return api;
}

export function getApi(): Api {
  if (!api) throw new Error('Bot API is not initialized');
  return api;
}

function webAppKeyboard() {
  return new InlineKeyboard().webApp('Open Mini App', config.webappUrl);
}

export async function notifyAdmins(text: string, extra?: {
  studentId?: string;
  path?: string;
  button?: string;
  keyboard?: InlineKeyboard;
}) {
  if (!api) return;
  const path = extra?.studentId ? `/admin/students/${extra.studentId}` : extra?.path;
  const keyboard = extra?.keyboard ?? (path
    ? new InlineKeyboard().webApp(extra?.button ?? 'Open Mini App', `${config.webappUrl}${path}`)
    : webAppKeyboard());
  for (const adminId of config.adminIds) {
    try {
      await api.sendMessage(adminId, text, { reply_markup: keyboard });
    } catch (error) {
      console.error('Failed to notify admin', adminId, error);
    }
  }
}

export async function notifyTeacher(telegramId: string, text: string, keyboard?: InlineKeyboard) {
  if (!api) return;
  try {
    await api.sendMessage(telegramId, text, { reply_markup: keyboard ?? webAppKeyboard() });
  } catch (error) {
    console.error('Failed to notify teacher', telegramId, error);
  }
}

export function lessonCaption(
  lesson: Lesson,
  extra = '',
  opts?: { status?: Status; balanceAfter?: number | string },
): string {
  const status = opts?.status ?? lesson.status_at_lesson;
  return [
    extra,
    `Student: ${lesson.student_name}`,
    `Teacher: ${lesson.teacher_name}`,
    `Duration: ${lesson.duration_min} min`,
    lesson.charged && lesson.charged !== 1 ? `Charged: ${formatBalance(lesson.charged)} lesson` : '',
    `Date: ${prettyDate(lesson.lesson_date)}`,
    `Status: ${STATUS_EMOJI[status]} ${status}`,
    `Type: ${lesson.student_type}`,
    opts?.balanceAfter !== undefined && opts.balanceAfter !== '' ? `Balance after: ${formatBalance(opts.balanceAfter)}` : '',
    lesson.comment ? `Comment: ${lesson.comment}` : '',
    `Lesson ID: ${lesson.lesson_id}`,
  ].filter(Boolean).join('\n');
}

export function lessonLine(lesson: Lesson): string {
  return `${lesson.student_name}, ${lesson.duration_min} min, ${prettyDate(lesson.lesson_date)}`;
}

/** Asks the teacher for a photo. The lesson can also be counted without one (button). */
export async function requestLessonPhoto(telegramId: string, lesson: Lesson) {
  const keyboard = new InlineKeyboard()
    .text('Send without photo', `nophoto:${lesson.lesson_id}`)
    .row()
    .webApp('Open Mini App', config.webappUrl);
  await notifyTeacher(
    telegramId,
    `Send a photo for:\n${lessonLine(lesson)}\n\nThis is the last step: the lesson is counted when the photo arrives.`
      + '\nNo photo this time? Tap “Send without photo”.',
    keyboard,
  );
}

/** "No photo for N min" alert, with buttons to settle the lesson right in the chat. */
export async function alertAdminsNoPhoto(lesson: Lesson, minutes: number) {
  const keyboard = new InlineKeyboard()
    .text('✅ Done without photo', `adm:done:${lesson.lesson_id}`)
    .text('❌ Cancel', `adm:cancel:${lesson.lesson_id}`);
  await notifyAdmins(
    `⚠️ No photo for ${minutes} min\n${lesson.teacher_name} · ${lesson.student_name} · ${prettyDate(lesson.lesson_date)}, ${lesson.duration_min} min`,
    { keyboard },
  );
}

/** Text post in the photo channel (the channel is a second copy of the lesson history). */
export async function postToChannel(text: string): Promise<number | null> {
  if (!api || !photoChannelId) return null;
  try {
    const sent = await api.sendMessage(photoChannelId, text);
    return sent.message_id;
  } catch (error) {
    console.error('Failed to post to the photo channel', error);
    return null;
  }
}

/** Rewrites the lesson's channel post: a photo caption, or the text of a "no photo" post. */
export async function editChannelPost(lesson: Lesson, text: string) {
  if (!api || !photoChannelId || !lesson.photo_message_id) return;
  try {
    if (lesson.photo_file_id) {
      await api.editMessageCaption(photoChannelId, Number(lesson.photo_message_id), { caption: text });
    } else {
      await api.editMessageText(photoChannelId, Number(lesson.photo_message_id), text);
    }
  } catch (error) {
    console.error('Failed to edit the channel post', error);
  }
}

export async function sendLessonAlerts(lesson: Lesson, student: Student, balanceAfter?: number) {
  if (student.status === 'red') {
    await notifyAdmins(
      `RED student lesson marked\n${lessonCaption(lesson)}\nBalance after: ${formatBalance(balanceAfter ?? student.balance)}`,
      { studentId: student.student_id },
    );
  }
  if (student.status === 'yellow') {
    await notifyAdmins(
      `YELLOW student lesson marked\n${lessonCaption(lesson)}\nBalance after: ${formatBalance(balanceAfter ?? student.balance)}`,
      { studentId: student.student_id },
    );
  }
  if (student.type === 'subscription' && balanceAfter !== undefined && balanceAfter <= 0) {
    await notifyAdmins(
      `Balance reached ${formatBalance(balanceAfter)} for ${student.name}\nTeacher: ${lesson.teacher_name}\nDate: ${prettyDate(lesson.lesson_date)}`,
      { studentId: student.student_id },
    );
  }
}

export function channelLink(messageId: string | number): string {
  const raw = String(photoChannelId);
  const numeric = raw.replace(/^-100/, '');
  return `https://t.me/c/${numeric}/${messageId}`;
}

export { isAdmin };
