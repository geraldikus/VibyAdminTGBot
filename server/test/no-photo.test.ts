import { beforeEach, describe, expect, it } from 'vitest';
import {
  attachLatePhoto, cancelLesson, confirmLessonWithPhoto, getLesson, lessonsMissingPhoto, setLessonState, skipLessonPhoto,
} from '../src/services/lessons.js';
import { getStudent } from '../src/services/students.js';
import { updateTeacher } from '../src/services/teachers.js';
import { generateBusinessReport } from '../src/services/reports.js';
import {
  admin, balanceLogCount, balanceMatchesLog, doneLesson, fakeTelegram, makeStudent, makeTeacher, pendingLesson,
  setupPhotoChannel,
} from './helpers.js';

const CHANNEL = '-1001234567890';
let tg: ReturnType<typeof fakeTelegram>;

beforeEach(async () => {
  tg = fakeTelegram();
  await setupPhotoChannel();
});

const channelPosts = () => tg.calls.filter((c) => c.method === 'sendMessage' && c.chatId === CHANNEL);

describe('teacher sends a lesson without a photo', () => {
  it('counts the lesson, posts it to the channel and tells the admin', async () => {
    const { teacher, user } = await makeTeacher('Anna');
    const student = await makeStudent(teacher.teacher_id, { balance: 9 });
    const lesson = await pendingLesson(user, student.student_id, 30);
    tg.clear();

    const saved = await skipLessonPhoto(lesson.lesson_id, user);

    expect(saved.state).toBe('done');
    expect(saved.no_photo).toBe('teacher');
    expect(saved.charged).toBe(0.5);
    expect((await getStudent(student.student_id)).balance).toBe(8.5);
    expect(balanceMatchesLog(student.student_id)).toBe(true);
    expect(channelPosts()).toHaveLength(1);
    expect(channelPosts()[0].text).toContain('NO PHOTO');
    expect(saved.photo_message_id).not.toBe('');
    expect(tg.calls.some((c) => c.chatId === '1' && c.text?.includes('without a photo'))).toBe(true);
  });

  it('is refused for a lesson that is not waiting or belongs to another teacher', async () => {
    const { teacher, user } = await makeTeacher();
    const other = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 5 });
    const lesson = await pendingLesson(user, student.student_id);
    await expect(skipLessonPhoto(lesson.lesson_id, other.user)).rejects.toMatchObject({ statusCode: 403 });
    await skipLessonPhoto(lesson.lesson_id, user);
    await expect(skipLessonPhoto(lesson.lesson_id, user)).rejects.toMatchObject({ statusCode: 400 });
    expect(balanceLogCount(student.student_id, 'lesson')).toBe(1);
  });
});

describe('photo not required for a teacher', () => {
  it('counts new lessons right away and does not ask for a photo', async () => {
    const { teacher, user } = await makeTeacher('No Photo');
    await updateTeacher(teacher.teacher_id, { photo_required: false }, 'Admin');
    const student = await makeStudent(teacher.teacher_id, { balance: 3 });
    tg.clear();

    const lesson = await pendingLesson(user, student.student_id);

    expect(lesson.state).toBe('done');
    expect(lesson.no_photo).toBe('not_required');
    expect((await getStudent(student.student_id)).balance).toBe(2);
    expect(tg.calls.some((c) => c.text?.startsWith('Send a photo'))).toBe(false);
    expect(tg.calls.some((c) => c.chatId === teacher.telegram_id && c.text?.startsWith('Lesson saved'))).toBe(true);
    expect(channelPosts()).toHaveLength(1);
  });

  it('is on by default', async () => {
    const { teacher } = await makeTeacher();
    expect(teacher.photo_required).toBe(true);
  });
});

describe('admin moves lessons between states', () => {
  it('waiting → done → waiting → cancelled → done keeps the balance equal to the log', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 4 });
    const lesson = await pendingLesson(user, student.student_id);
    const id = lesson.lesson_id;
    const balance = async () => (await getStudent(student.student_id)).balance;

    let l = await setLessonState(id, 'done', admin);
    expect(l.state).toBe('done');
    expect(l.no_photo).toBe('admin');
    expect(await balance()).toBe(3);

    tg.clear();
    l = await setLessonState(id, 'pending_photo', admin);
    expect(l.state).toBe('pending_photo');
    expect(l.charged).toBe(0);
    expect(l.no_photo).toBe('');
    expect(await balance()).toBe(4);
    expect(balanceLogCount(student.student_id, 'lesson_reopen')).toBe(1);
    expect(channelPosts().some((c) => c.text?.includes('REOPENED'))).toBe(true);
    expect(tg.calls.some((c) => c.chatId === teacher.telegram_id && c.text?.startsWith('Send a photo'))).toBe(true);

    l = await setLessonState(id, 'cancelled', admin);
    expect(l.state).toBe('cancelled');
    expect(await balance()).toBe(4);

    tg.clear();
    l = await setLessonState(id, 'done', admin);
    expect(l.state).toBe('done');
    expect(l.cancelled_at).toBe('');
    expect(await balance()).toBe(3);
    expect(channelPosts().some((c) => c.text?.includes('RESTORED'))).toBe(true);

    expect(balanceMatchesLog(student.student_id)).toBe(true);
  });

  it('cancelling a done lesson gives the charge back and posts to the channel', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 2 });
    const lesson = await doneLesson(user, student.student_id);
    tg.clear();
    await setLessonState(lesson.lesson_id, 'cancelled', admin);
    expect((await getStudent(student.student_id)).balance).toBe(2);
    expect(channelPosts().some((c) => c.text?.includes('CANCELLED'))).toBe(true);
    expect(tg.count('editMessageCaption')).toBe(1);
  });

  it('a restored lesson that had a photo keeps it', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 2 });
    const lesson = await doneLesson(user, student.student_id);
    await cancelLesson(lesson.lesson_id, admin);
    const restored = await setLessonState(lesson.lesson_id, 'done', admin);
    expect(restored.photo_link).toBe(lesson.photo_link);
    expect(restored.no_photo).toBe('');
  });

  it('a no-photo post is edited as text, not as a caption', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 2 });
    const lesson = await pendingLesson(user, student.student_id);
    await skipLessonPhoto(lesson.lesson_id, user);
    tg.clear();
    await cancelLesson(lesson.lesson_id, admin);
    expect(tg.count('editMessageText')).toBe(1);
    expect(tg.count('editMessageCaption')).toBe(0);
  });

  it('teachers cannot move lessons', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 2 });
    const lesson = await pendingLesson(user, student.student_id);
    await expect(setLessonState(lesson.lesson_id, 'done', user)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('photo sent later', () => {
  it('attaches to a lesson saved without photo and does not charge again', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 5 });
    const lesson = await pendingLesson(user, student.student_id);
    await skipLessonPhoto(lesson.lesson_id, user);
    expect(lessonsMissingPhoto(teacher.teacher_id).map((l) => l.lesson_id)).toContain(lesson.lesson_id);

    const withPhoto = await attachLatePhoto(lesson.lesson_id, 'late-file', user);

    expect(withPhoto.photo_link).not.toBe('');
    expect((await getStudent(student.student_id)).balance).toBe(4);
    expect(lessonsMissingPhoto(teacher.teacher_id)).toHaveLength(0);
    await expect(attachLatePhoto(lesson.lesson_id, 'again', user)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('a photo for a waiting lesson still counts it the usual way', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 5 });
    const lesson = await pendingLesson(user, student.student_id);
    const done = await confirmLessonWithPhoto({ lesson, fileId: 'photo' });
    expect(done.no_photo).toBe('');
    expect((await getLesson(lesson.lesson_id)).state).toBe('done');
  });
});

describe('business report', () => {
  it('counts lessons without photo', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { type: 'business', status: 'blue' });
    await doneLesson(user, student.student_id);
    const lesson = await pendingLesson(user, student.student_id);
    await skipLessonPhoto(lesson.lesson_id, user);
    const month = lesson.lesson_date.slice(0, 7);
    const rows = await generateBusinessReport(month, 'manual');
    const row = rows.find((r) => r.student_id === student.student_id)!;
    expect(row.lessons_count).toBe(2);
    expect(row.no_photo_count).toBe(1);
  });
});
