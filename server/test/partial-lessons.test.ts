import { beforeEach, describe, expect, it } from 'vitest';
import { formatBalance, lessonCharge, roundBalance } from '@school/shared';
import { cancelLesson, editLesson } from '../src/services/lessons.js';
import { finishSubscription, getStudent } from '../src/services/students.js';
import { resetBalance, topUpBalance } from '../src/services/balance.js';
import { db } from '../src/db/index.js';
import {
  admin, balanceLogCount, balanceMatchesLog, doneLesson, fakeTelegram, makeStudent, makeTeacher, setupPhotoChannel,
} from './helpers.js';

beforeEach(async () => {
  fakeTelegram();
  await setupPhotoChannel();
});

describe('lessonCharge / roundBalance / formatBalance', () => {
  it('charges minutes ÷ lesson length, not rounded', () => {
    expect(lessonCharge(30, 60)).toBe(0.5);
    expect(lessonCharge(15, 30)).toBe(0.5);
    expect(lessonCharge(15, 60)).toBe(0.25);
    expect(lessonCharge(90, 60)).toBe(1.5);
    expect(lessonCharge(20, 60)).toBeCloseTo(1 / 3, 6);
  });

  it('treats what would show as 0.00 as zero', () => {
    expect(roundBalance(1 - 3 * lessonCharge(20, 60))).toBe(0);
    expect(roundBalance(0.23)).toBe(0.23);
  });

  it('shows at most two decimals', () => {
    expect(formatBalance(9.666667)).toBe('9.67');
    expect(formatBalance(9.5)).toBe('9.5');
    expect(formatBalance(10)).toBe('10');
    expect(formatBalance(-0.001)).toBe('0');
  });
});

describe('charging by duration', () => {
  it('takes half a lesson for 30 minutes of a 60-minute subscription', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 10 });
    const lesson = await doneLesson(user, student.student_id, undefined, 30);

    expect(lesson.charged).toBe(0.5);
    expect(Number(lesson.balance_after)).toBe(9.5);
    expect((await getStudent(student.student_id)).balance).toBe(9.5);
    expect(balanceMatchesLog(student.student_id)).toBe(true);
  });

  it('uses each student’s own lesson length', async () => {
    const { teacher, user } = await makeTeacher();
    const short = await makeStudent(teacher.teacher_id, { balance: 4, lessonLength: 30 });
    const long = await makeStudent(teacher.teacher_id, { balance: 4, lessonLength: 60 });
    await doneLesson(user, short.student_id, undefined, 15);
    await doneLesson(user, long.student_id, undefined, 15);
    expect((await getStudent(short.student_id)).balance).toBe(3.5);
    expect((await getStudent(long.student_id)).balance).toBe(3.75);
  });

  it('takes 1.5 for a 90-minute lesson of 60', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 3 });
    await doneLesson(user, student.student_id, undefined, 90);
    expect((await getStudent(student.student_id)).balance).toBe(1.5);
  });

  it('uses up exactly one lesson with three 20-minute lessons and turns the student red', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 1 });
    for (let i = 0; i < 3; i++) await doneLesson(user, student.student_id, undefined, 20);
    const after = await getStudent(student.student_id);
    expect(after.balance).toBe(0);
    expect(after.status).toBe('red');
    expect(balanceMatchesLog(student.student_id)).toBe(true);
  });

  it('cancelling gives back exactly what the lesson took, even after the lesson length changed', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 5 });
    const lesson = await doneLesson(user, student.student_id, undefined, 45);
    db.prepare('UPDATE students SET lesson_length_min = 30 WHERE student_id = ?').run(student.student_id);

    await cancelLesson(lesson.lesson_id, admin);
    expect((await getStudent(student.student_id)).balance).toBe(5);
    expect(balanceMatchesLog(student.student_id)).toBe(true);
  });
});

describe('editing a counted lesson', () => {
  it('gives back the difference when the lesson gets shorter and charges it when longer', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 10 });
    const lesson = await doneLesson(user, student.student_id, undefined, 60);
    expect((await getStudent(student.student_id)).balance).toBe(9);

    const shorter = await editLesson(lesson.lesson_id, { duration_min: 30 }, admin);
    expect(shorter.charged).toBe(0.5);
    expect(Number(shorter.balance_after)).toBe(9.5);
    expect((await getStudent(student.student_id)).balance).toBe(9.5);

    const longer = await editLesson(lesson.lesson_id, { duration_min: 90 }, admin);
    expect(longer.charged).toBe(1.5);
    expect((await getStudent(student.student_id)).balance).toBe(8.5);

    // Same duration again: nothing changes.
    await editLesson(lesson.lesson_id, { duration_min: 90 }, admin);
    expect(balanceLogCount(student.student_id, 'lesson_edit')).toBe(2);

    await cancelLesson(lesson.lesson_id, admin);
    expect((await getStudent(student.student_id)).balance).toBe(10);
    expect(balanceMatchesLog(student.student_id)).toBe(true);
  });

  it('moving a lesson refunds the old student and charges the new one by their lesson length', async () => {
    const { teacher, user } = await makeTeacher();
    const from = await makeStudent(teacher.teacher_id, { balance: 5, lessonLength: 60 });
    const to = await makeStudent(teacher.teacher_id, { balance: 5, lessonLength: 30 });
    const lesson = await doneLesson(user, from.student_id, undefined, 30);
    expect((await getStudent(from.student_id)).balance).toBe(4.5);

    const moved = await editLesson(lesson.lesson_id, { student_id: to.student_id }, admin);
    expect(moved.charged).toBe(1);
    expect((await getStudent(from.student_id)).balance).toBe(5);
    expect((await getStudent(to.student_id)).balance).toBe(4);
    expect(balanceMatchesLog(from.student_id)).toBe(true);
    expect(balanceMatchesLog(to.student_id)).toBe(true);
  });
});

describe('finishSubscription', () => {
  it('turns the student red and keeps what is left on the balance', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 1 });
    await doneLesson(user, student.student_id, undefined, 46); // 1 - 46/60 ≈ 0.23

    const { student: finished, changed } = finishSubscription(student.student_id, user);
    expect(changed).toBe(true);
    expect(finished.status).toBe('red');
    expect(formatBalance(finished.balance)).toBe('0.23');

    // Second call is a no-op.
    expect(finishSubscription(student.student_id, user).changed).toBe(false);
  });

  it('only for the teacher’s own subscription students', async () => {
    const { teacher, user } = await makeTeacher();
    const other = await makeTeacher('Other');
    const student = await makeStudent(teacher.teacher_id, { balance: 3 });
    const business = await makeStudent(teacher.teacher_id, { type: 'business', status: 'blue' });
    expect(() => finishSubscription(student.student_id, other.user)).toThrow(expect.objectContaining({ statusCode: 403 }));
    expect(() => finishSubscription(business.student_id, user)).toThrow(expect.objectContaining({ statusCode: 400 }));
  });

  it('stays red after a refund; only a top-up (or the admin) makes it green again', async () => {
    const { teacher, user } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 2 });
    const lesson = await doneLesson(user, student.student_id, undefined, 60);
    finishSubscription(student.student_id, user);

    await cancelLesson(lesson.lesson_id, admin);
    expect((await getStudent(student.student_id)).status).toBe('red');

    const toppedUp = await topUpBalance(student.student_id, 8, 'Admin');
    expect(toppedUp.status).toBe('green');
  });
});

describe('resetBalance', () => {
  it('sets the balance to 0 with a "reset" log entry', async () => {
    const { teacher } = await makeTeacher();
    const student = await makeStudent(teacher.teacher_id, { balance: 0.23 });
    const reset = await resetBalance(student.student_id, 'Admin');
    expect(reset.balance).toBe(0);
    expect(reset.status).toBe('red');
    expect(balanceLogCount(student.student_id, 'reset')).toBe(1);
    expect(balanceMatchesLog(student.student_id)).toBe(true);

    await resetBalance(student.student_id, 'Admin');
    expect(balanceLogCount(student.student_id, 'reset')).toBe(1);
  });

  it('refuses business students', async () => {
    const { teacher } = await makeTeacher();
    const business = await makeStudent(teacher.teacher_id, { type: 'business', status: 'blue' });
    await expect(resetBalance(business.student_id, 'Admin')).rejects.toMatchObject({ statusCode: 400 });
  });
});
