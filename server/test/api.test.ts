import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApi } from '../src/app.js';
import { config } from '../src/config.js';
import { db } from '../src/db/index.js';
import { setPhotoChannelId } from '../src/services/notify.js';
import { balanceLogCount, balanceMatchesLog, fakeTelegram, makeTeacher } from './helpers.js';

let app: FastifyInstance;
let tg: ReturnType<typeof fakeTelegram>;

beforeAll(async () => { app = await buildApi(); });
afterAll(async () => { await app.close(); });
beforeEach(() => { tg = fakeTelegram(); });

/** Signs initData the way Telegram does for Mini Apps. */
function initData(user: { id: number; first_name: string }, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({ auth_date: String(authDate), user: JSON.stringify(user), query_id: 'q1' });
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(config.botToken).digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}

const asTeacher = (telegramId: string, teacherId: string) => ({ 'x-dev-user': `teacher:${telegramId}:${teacherId}` });
const asAdmin = { 'x-dev-user': 'admin:1' };

describe('Telegram initData auth', () => {
  it('accepts a correctly signed admin', async () => {
    const res = await app.inject({ url: '/api/me', headers: { 'x-telegram-init-data': initData({ id: 1, first_name: 'Boss' }) } });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ role: 'admin', telegramId: '1' });
  });

  it('rejects a tampered payload', async () => {
    const tampered = initData({ id: 1, first_name: 'Boss' }).replace('Boss', 'Hacker');
    const res = await app.inject({ url: '/api/me', headers: { 'x-telegram-init-data': tampered } });
    expect(res.statusCode).toBe(401);
  });

  it('rejects initData older than 24 hours', async () => {
    const old = initData({ id: 1, first_name: 'Boss' }, Math.floor(Date.now() / 1000) - 2 * 86_400);
    const res = await app.inject({ url: '/api/me', headers: { 'x-telegram-init-data': old } });
    expect(res.statusCode).toBe(401);
  });

  it('denies unknown users and requests without initData', async () => {
    const stranger = await app.inject({ url: '/api/me', headers: { 'x-telegram-init-data': initData({ id: 999, first_name: 'X' }) } });
    expect(stranger.statusCode).toBe(403);
    const none = await app.inject({ url: '/api/me' });
    expect(none.statusCode).toBe(401);
  });

  it('serves /health without auth', async () => {
    expect((await app.inject({ url: '/health' })).json()).toEqual({ ok: true });
  });
});

describe('roles', () => {
  it('keeps teachers out of admin routes and admins out of teacher-only routes', async () => {
    const { teacher } = await makeTeacher();
    const t = asTeacher(teacher.telegram_id, teacher.teacher_id);
    expect((await app.inject({ url: '/api/admin/students', headers: t })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/admin/students/x/balance', headers: t, payload: { amount: 5 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/teacher/students', headers: asAdmin, payload: { name: 'X', type: 'subscription', status: 'green' } })).statusCode).toBe(403);
  });
});

describe('POST /api/teacher/students', () => {
  it('creates the student for the calling teacher, logs the balance and notifies admins', async () => {
    const { teacher } = await makeTeacher('Alexandra');
    const res = await app.inject({
      method: 'POST',
      url: '/api/teacher/students',
      headers: asTeacher(teacher.telegram_id, teacher.teacher_id),
      payload: { name: 'Anna K', contact: '@anna', type: 'subscription', status: 'green', balance: 8, teacher_id: 'someone-else' },
    });
    expect(res.statusCode).toBe(200);
    const student = res.json().student;
    expect(student).toMatchObject({ teacher_id: teacher.teacher_id, balance: 8, status: 'green' });

    const log = db.prepare('SELECT change, reason FROM balance_log WHERE student_id = ?').all(student.student_id);
    expect(log).toEqual([{ change: 8, reason: 'top_up' }]);
    expect(db.prepare("SELECT 1 FROM audit_log WHERE entity_id = ? AND field = 'created'").get(student.student_id)).toBeTruthy();

    const notice = tg.calls.find((c) => c.chatId === '1' && c.text?.includes('added a student'));
    expect(notice?.text).toContain('Check the payment');
  });

  it('forces balance 0 for business clients', async () => {
    const { teacher } = await makeTeacher();
    const res = await app.inject({
      method: 'POST',
      url: '/api/teacher/students',
      headers: asTeacher(teacher.telegram_id, teacher.teacher_id),
      payload: { name: 'Corp', type: 'business', status: 'blue', balance: 5 },
    });
    expect(res.json().student.balance).toBe(0);
  });

  it('accepts a fractional starting balance and a lesson length', async () => {
    const { teacher } = await makeTeacher();
    const res = await app.inject({
      method: 'POST',
      url: '/api/teacher/students',
      headers: asTeacher(teacher.telegram_id, teacher.teacher_id),
      payload: { name: 'Half', type: 'subscription', status: 'green', balance: 7.5, lesson_length_min: 45 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().student).toMatchObject({ balance: 7.5, lesson_length_min: 45 });
  });

  it.each([-1, 201])('rejects a starting balance of %s', async (balance) => {
    const { teacher } = await makeTeacher();
    const res = await app.inject({
      method: 'POST',
      url: '/api/teacher/students',
      headers: asTeacher(teacher.telegram_id, teacher.teacher_id),
      payload: { name: 'X', type: 'subscription', status: 'green', balance },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('subscription finished and balance reset', () => {
  it('teacher finishes the subscription, admin is notified, then the admin resets the leftover', async () => {
    const { teacher } = await makeTeacher('Kate');
    const t = asTeacher(teacher.telegram_id, teacher.teacher_id);
    const created = await app.inject({
      method: 'POST', url: '/api/teacher/students', headers: t,
      payload: { name: 'Leftover', type: 'subscription', status: 'green', balance: 0.25 },
    });
    const id = created.json().student.student_id;
    tg.clear();

    const finished = await app.inject({ method: 'POST', url: `/api/teacher/students/${id}/finish`, headers: t });
    expect(finished.statusCode).toBe(200);
    expect(finished.json().student).toMatchObject({ status: 'red', balance: 0.25 });
    const notice = tg.calls.find((c) => c.chatId === '1' && c.text?.includes('subscription as finished'));
    expect(notice?.text).toContain('Balance left: 0.25');

    // Teachers cannot reset; admins can.
    expect((await app.inject({ method: 'POST', url: `/api/admin/students/${id}/balance/reset`, headers: t })).statusCode).toBe(403);
    const reset = await app.inject({ method: 'POST', url: `/api/admin/students/${id}/balance/reset`, headers: asAdmin });
    expect(reset.statusCode).toBe(200);
    expect(reset.json().student.balance).toBe(0);
  });
});

describe('optional photo', () => {
  it('admin sees the teacher card and turns the photo off; /api/me tells the teacher', async () => {
    const { teacher } = await makeTeacher('Card');
    const t = asTeacher(teacher.telegram_id, teacher.teacher_id);

    const card = await app.inject({ url: `/api/admin/teachers/${teacher.teacher_id}`, headers: asAdmin });
    expect(card.statusCode).toBe(200);
    expect(card.json().teacher.photo_required).toBe(true);
    expect(card.json().stats).toMatchObject({ active_students: 0, pending_photos: 0 });
    expect((await app.inject({ url: `/api/admin/teachers/${teacher.teacher_id}`, headers: t })).statusCode).toBe(403);

    const off = await app.inject({
      method: 'PATCH', url: `/api/admin/teachers/${teacher.teacher_id}`, headers: asAdmin, payload: { photo_required: false },
    });
    expect(off.json().teacher.photo_required).toBe(false);
    expect((await app.inject({ url: '/api/me', headers: t })).json().photo_required).toBe(false);
  });

  it('teacher sends without photo; only an admin moves lesson states', async () => {
    const { teacher } = await makeTeacher('Skip');
    const t = asTeacher(teacher.telegram_id, teacher.teacher_id);
    const student = await app.inject({
      method: 'POST', url: '/api/teacher/students', headers: t,
      payload: { name: 'Skipper', type: 'subscription', status: 'green', balance: 2 },
    });
    const studentId = student.json().student.student_id;
    const mark = (clientId: string) => app.inject({
      method: 'POST', url: '/api/teacher/lessons', headers: t,
      payload: { client_id: clientId, student_id: studentId, duration_min: 60, lesson_date: new Date().toISOString().slice(0, 10) },
    });
    const first = (await mark('skip-api-1')).json().lesson;
    const skipped = await app.inject({ method: 'POST', url: `/api/teacher/lessons/${first.lesson_id}/skip-photo`, headers: t });
    expect(skipped.statusCode).toBe(200);
    expect(skipped.json().lesson).toMatchObject({ state: 'done', no_photo: 'teacher' });

    const second = (await mark('skip-api-2')).json().lesson;
    const byTeacher = await app.inject({
      method: 'POST', url: `/api/admin/lessons/${second.lesson_id}/state`, headers: t, payload: { state: 'done' },
    });
    expect(byTeacher.statusCode).toBe(403);
    const bad = await app.inject({
      method: 'POST', url: `/api/admin/lessons/${second.lesson_id}/state`, headers: asAdmin, payload: { state: 'lost' },
    });
    expect(bad.statusCode).toBe(400);
    const done = await app.inject({
      method: 'POST', url: `/api/admin/lessons/${second.lesson_id}/state`, headers: asAdmin, payload: { state: 'done' },
    });
    expect(done.json().lesson).toMatchObject({ state: 'done', no_photo: 'admin' });
  });
});

describe('admin corrects lessons left', () => {
  it('subtracts one lesson, logs it as a correction and posts it to the channel; teachers cannot', async () => {
    await setPhotoChannelId('-1001234567890');
    const { teacher } = await makeTeacher('Fix');
    const t = asTeacher(teacher.telegram_id, teacher.teacher_id);
    const created = await app.inject({
      method: 'POST', url: '/api/teacher/students', headers: t,
      payload: { name: 'Wrong Count', type: 'subscription', status: 'green', balance: 8 },
    });
    const id = created.json().student.student_id;
    tg.clear();

    expect((await app.inject({
      method: 'POST', url: `/api/admin/students/${id}/balance/correct`, headers: t, payload: { amount: -1 },
    })).statusCode).toBe(403);

    const res = await app.inject({
      method: 'POST', url: `/api/admin/students/${id}/balance/correct`, headers: asAdmin, payload: { amount: -1 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().student).toMatchObject({ balance: 7, status: 'green' });
    expect(balanceLogCount(id, 'manual')).toBe(1);
    expect(balanceMatchesLog(id)).toBe(true);
    const post = tg.calls.find((c) => c.chatId === '-1001234567890' && c.text?.includes('LESSONS LEFT CORRECTED'));
    expect(post?.text).toContain('8 → 7 (−1)');
  });
});
