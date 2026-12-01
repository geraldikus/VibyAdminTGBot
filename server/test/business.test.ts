import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuthUser, Student } from '@school/shared';
import { buildApi } from '../src/app.js';
import { db } from '../src/db/index.js';
import { findStudentRow } from '../src/db/rows.js';
import { topUpBalance } from '../src/services/balance.js';
import { generateBusinessReport, listBusinessReports } from '../src/services/reports.js';
import { createStudent, getStudentHistory, updateStudent } from '../src/services/students.js';
import { balanceLogCount, balanceMatchesLog, doneLesson, fakeTelegram, makeStudent, makeTeacher, setupPhotoChannel } from './helpers.js';
import { todayYmd } from '../src/time.js';

let teacherId: string;
let user: AuthUser;

beforeAll(async () => {
  const t = await makeTeacher('Anna');
  teacherId = t.teacher.teacher_id;
  user = t.user;
});

beforeEach(async () => {
  fakeTelegram();
  await setupPhotoChannel();
});

const row = (id: string) => findStudentRow(id) as Student;

describe('business is decided by the type', () => {
  it('a new business student always gets the business status and no balance', async () => {
    const s = await createStudent({ name: 'Corp', contact: '', teacher_id: teacherId, type: 'business', status: 'green', balance: 5, notes: '' }, 'Admin');
    expect(row(s.student_id)).toMatchObject({ type: 'business', status: 'blue', balance: 0 });
  });

  it('a subscription student cannot get the business status', async () => {
    await expect(createStudent({ name: 'Mixed', contact: '', teacher_id: teacherId, type: 'subscription', status: 'blue', balance: 0, notes: '' }, 'Teacher'))
      .rejects.toMatchObject({ statusCode: 400 });
    const s = await makeStudent(teacherId, { balance: 3 });
    await expect(updateStudent(s.student_id, { status: 'blue' }, 'Admin')).rejects.toMatchObject({ statusCode: 400 });
    expect(row(s.student_id).status).toBe('green');
  });

  it('a business student keeps the business status', async () => {
    const s = await makeStudent(teacherId, { type: 'business', status: 'blue' });
    await expect(updateStudent(s.student_id, { status: 'green' }, 'Admin')).rejects.toMatchObject({ statusCode: 400 });
    await expect(topUpBalance(s.student_id, 8, 'Admin')).rejects.toMatchObject({ statusCode: 400 });
    expect(row(s.student_id)).toMatchObject({ status: 'blue', balance: 0 });
  });
});

describe('changing the type', () => {
  it('subscription → business: balance zeroed with a log entry, business status', async () => {
    // The real case: added as a subscription by mistake, one lesson charged to -1.
    const s = await makeStudent(teacherId, { balance: 0 });
    await doneLesson(user, s.student_id);
    expect(row(s.student_id).balance).toBe(-1);

    await updateStudent(s.student_id, { type: 'business' }, 'Admin');
    expect(row(s.student_id)).toMatchObject({ type: 'business', status: 'blue', balance: 0 });
    expect(balanceLogCount(s.student_id, 'type_change')).toBe(1);
    expect(balanceMatchesLog(s.student_id)).toBe(true);

    // The lesson marked while it was a subscription still counts in the business report.
    const month = todayYmd().slice(0, 7);
    await generateBusinessReport(month, 'manual');
    const report = (await listBusinessReports(month)).find((r) => r.student_id === s.student_id);
    expect(report?.lessons_count).toBe(1);
  });

  it('business → subscription: not paid until topped up', async () => {
    const s = await makeStudent(teacherId, { type: 'business', status: 'blue' });
    await updateStudent(s.student_id, { type: 'subscription' }, 'Admin');
    expect(row(s.student_id)).toMatchObject({ type: 'subscription', status: 'red', balance: 0 });
    await topUpBalance(s.student_id, 8, 'Admin');
    expect(row(s.student_id)).toMatchObject({ status: 'green', balance: 8 });
  });

  it('other edits of a business student leave the type and status alone', async () => {
    const s = await makeStudent(teacherId, { type: 'business', status: 'blue' });
    await updateStudent(s.student_id, { notes: 'Invoice to HR' }, 'Admin');
    expect(row(s.student_id)).toMatchObject({ type: 'business', status: 'blue', notes: 'Invoice to HR' });
  });
});

describe('lessons per month', () => {
  it('returns the chosen month and counts only done lessons', async () => {
    const s = await makeStudent(teacherId, { type: 'business', status: 'blue' });
    const today = todayYmd();
    await doneLesson(user, s.student_id, today);
    await doneLesson(user, s.student_id, today);
    db.prepare("UPDATE lessons SET state = 'cancelled' WHERE lesson_id = (SELECT lesson_id FROM lessons WHERE student_id = ? LIMIT 1)")
      .run(s.student_id);

    const month = today.slice(0, 7);
    const history = await getStudentHistory(s.student_id, month);
    expect(history.lessons).toHaveLength(2);
    expect(history.monthSummary).toEqual({ month, lessons: 1, minutes: 60 });

    const empty = await getStudentHistory(s.student_id, '2020-01');
    expect(empty.lessons).toHaveLength(0);
    expect(empty.monthSummary).toEqual({ month: '2020-01', lessons: 0, minutes: 0 });
  });

  describe('API', () => {
    let app: FastifyInstance;
    beforeAll(async () => { app = await buildApi(); });
    afterAll(async () => { await app.close(); });

    it('accepts YYYY-MM and rejects anything else', async () => {
      const s = await makeStudent(teacherId, { type: 'business', status: 'blue' });
      const headers = { 'x-dev-user': 'admin:1' };
      const ok = await app.inject({ url: `/api/admin/students/${s.student_id}?month=2026-11`, headers });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().monthSummary).toEqual({ month: '2026-11', lessons: 0, minutes: 0 });
      for (const bad of ['46296', '2026-13', '2026-1']) {
        const res = await app.inject({ url: `/api/admin/students/${s.student_id}?month=${bad}`, headers });
        expect(res.statusCode, bad).toBe(400);
      }
    });
  });
});
