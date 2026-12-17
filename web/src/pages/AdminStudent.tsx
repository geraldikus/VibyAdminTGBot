import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import type { BalanceEntry, Lesson, Status, Student, StudentType, Teacher } from '@school/shared';
import { LESSON_LENGTH_LIMITS, STATUS_LABEL, formatBalance } from '@school/shared';
import { api } from '../api';
import { confirmAction, notifyError, notifySuccess } from '../feedback';
import {
  Avatar, BalancePill, BottomSheet, Cell, Chip, ErrorBox, IconTile, MonthPicker, Section, Segmented, SkeletonList, StatusBadge,
  currentMonth, dayLabel, lessonsWord, parseAmount, todayYmd,
} from '../ui';
import { LessonPhotoTag, LessonStateIcon, lessonStateLabel } from '../lessonUi';

const REASON_LABEL: Record<string, string> = {
  top_up: 'Top-up',
  lesson: 'Lesson',
  lesson_cancel: 'Lesson cancelled',
  lesson_moved: 'Lesson moved',
  lesson_edit: 'Lesson duration changed',
  manual: 'Correction',
  reset: 'Reset to 0',
  type_change: 'Switched to business',
  lesson_reopen: 'Lesson back to waiting for photo',
};

type MonthSummary = { month: string; lessons: number; minutes: number };
type History = { student: Student; lessons: Lesson[]; balance: BalanceEntry[]; monthSummary?: MonthSummary };

export function AdminStudent() {
  const { id } = useParams();
  const [student, setStudent] = useState<Student | null>(null);
  const [lessons, setLessons] = useState<Lesson[]>([]);
  const [balance, setBalance] = useState<BalanceEntry[]>([]);
  const [teachers, setTeachers] = useState<Teacher[]>([]);
  // Business students are billed per month: their lessons are shown one month at a time.
  const [month, setMonth] = useState(currentMonth());
  const [summary, setSummary] = useState<MonthSummary | null>(null);
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [custom, setCustom] = useState('');
  const [correctOpen, setCorrectOpen] = useState(false);
  const [target, setTarget] = useState('');
  const [tab, setTab] = useState<'lessons' | 'balance'>('lessons');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function fetchHistory(forMonth?: string) {
    return api.get<History>(`/api/admin/students/${id}${forMonth ? `?month=${forMonth}` : ''}`);
  }

  function apply(history: History) {
    setStudent(history.student);
    setLessons(history.lessons);
    setBalance(history.balance);
    setSummary(history.monthSummary ?? null);
  }

  async function load(forMonth = month) {
    const [first, t] = await Promise.all([fetchHistory(), api.get<{ teachers: Teacher[] }>('/api/admin/teachers')]);
    setTeachers(t.teachers);
    apply(first.student.type === 'business' ? await fetchHistory(forMonth) : first);
  }

  useEffect(() => {
    load().catch((e: Error) => setError(e.message));
  }, [id]);

  function changeMonth(next: string) {
    const target = next || currentMonth(); // business view is always one month
    setMonth(target);
    fetchHistory(target).then(apply).catch((e: Error) => setError(e.message));
  }

  async function changeType(type: StudentType) {
    if (!student || type === student.type) return;
    const toBusiness = type === 'business';
    const ok = await confirmAction(toBusiness
      ? `Make ${student.name} a business client? Lessons will be counted per month${student.balance ? ` and the balance (${formatBalance(student.balance)}) will be set to 0` : ''}.`
      : `Make ${student.name} a subscription student? The status will be “Not paid” until you top up the balance.`);
    if (!ok) return;
    await patch({ type }, toBusiness ? 'Now a business client' : 'Now a subscription student');
    await load().catch((e: Error) => setError(e.message));
  }

  async function patch(body: Record<string, unknown>, success?: string) {
    if (!student || busy) return;
    setBusy(true);
    try {
      const res = await api.patch<{ student: Student }>(`/api/admin/students/${student.student_id}`, body);
      setStudent(res.student);
      if (success) notifySuccess(success);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed';
      setError(message);
      notifyError(message);
    } finally {
      setBusy(false);
    }
  }

  async function topUp(amount: number) {
    if (!student || busy || !amount) return;
    setBusy(true);
    try {
      const res = await api.post<{ student: Student }>(`/api/admin/students/${student.student_id}/balance`, { amount });
      setStudent(res.student);
      await load();
      setTopUpOpen(false);
      setCustom('');
      notifySuccess(`Balance: ${formatBalance(res.student.balance)}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed';
      setError(message);
      notifyError(message);
    } finally {
      setBusy(false);
    }
  }

  async function correct(amount: number) {
    if (!student || busy || !amount) return;
    const after = Math.round((student.balance + amount) * 1e6) / 1e6;
    const ok = await confirmAction(
      `Change ${student.name}’s lessons left from ${formatBalance(student.balance)} to ${formatBalance(after)}? The change is posted to the channel.`,
    );
    if (!ok) return;
    setBusy(true);
    try {
      const res = await api.post<{ student: Student }>(`/api/admin/students/${student.student_id}/balance/correct`, { amount });
      await load();
      setCorrectOpen(false);
      setTarget('');
      notifySuccess(`Lessons left: ${formatBalance(res.student.balance)}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed';
      setError(message);
      notifyError(message);
    } finally {
      setBusy(false);
    }
  }

  async function resetToZero() {
    if (!student || busy) return;
    const ok = await confirmAction(
      `Reset ${student.name}’s balance from ${formatBalance(student.balance)} to 0? The status will be “Not paid”.`,
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api.post(`/api/admin/students/${student.student_id}/balance/reset`, {});
      await load();
      notifySuccess('Balance reset to 0');
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed';
      setError(message);
      notifyError(message);
    } finally {
      setBusy(false);
    }
  }

  function saveLessonLength(text: string) {
    if (!student) return;
    const minutes = Number(text);
    if (minutes === student.lesson_length_min) return;
    if (!Number.isInteger(minutes) || minutes < LESSON_LENGTH_LIMITS.min || minutes > LESSON_LENGTH_LIMITS.max) {
      notifyError(`Lesson length: whole minutes from ${LESSON_LENGTH_LIMITS.min} to ${LESSON_LENGTH_LIMITS.max}`);
      return;
    }
    void patch({ lesson_length_min: minutes }, `Lesson length: ${minutes} min`);
  }

  async function toggleArchive() {
    if (!student || busy) return;
    const archiving = student.active;
    const ok = await confirmAction(
      archiving ? 'Archive this student? Teachers will no longer see them.' : 'Restore this student?',
    );
    if (!ok) return;
    await patch({ active: !student.active }, archiving ? 'Student archived' : 'Student restored');
  }

  if (!student) return error ? <ErrorBox error={error} /> : <SkeletonList rows={4} />;

  const isSub = student.type === 'subscription';
  const monthLabel = new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const monthCount = summary?.lessons ?? 0;
  const customAmount = parseAmount(custom);
  const customValid = Number.isFinite(customAmount) && customAmount > 0;
  const targetValue = parseAmount(target);
  const targetChange = Number.isFinite(targetValue) ? Math.round((targetValue - student.balance) * 1e6) / 1e6 : NaN;
  const targetValid = Number.isFinite(targetChange) && targetChange !== 0;

  return (
    <>
      <div className="profile">
        <Avatar name={student.name} seed={student.student_id} size="lg" />
        <h1>{student.name}</h1>
        <div className="meta">
          <StatusBadge status={student.status} />
          <BalancePill student={student} />
          {!student.active && <span className="badge">Archived</span>}
        </div>
      </div>
      <ErrorBox error={error} />

      {isSub && (
        <Section title="Balance">
          <Cell
            before={<IconTile name="wallet" color="#af52de" />}
            title="Lessons left"
            after={<b className="num" style={{ color: 'var(--text)', fontSize: 17 }}>{formatBalance(student.balance)}</b>}
          />
          <Cell tone="accent" title="Top up balance" onClick={() => setTopUpOpen(true)} chevron />
          <Cell tone="accent" title="Correct lessons left" onClick={() => setCorrectOpen(true)} chevron />
          {student.balance !== 0 && (
            <Cell tone="destructive" title="Reset balance to 0" onClick={() => void resetToZero()} />
          )}
        </Section>
      )}

      <Section title="Type" footer={isSub
        ? `Prepaid lessons. A lesson is charged by its duration: ${student.lesson_length_min} min = 1 lesson, ${student.lesson_length_min / 2} min = 0.5.`
        : 'No balance: lessons are counted per month for the monthly report.'}>
        <div style={{ padding: '10px 12px 0' }}>
          <Segmented<StudentType>
            value={student.type}
            options={[['subscription', 'Subscription'], ['business', 'Business']]}
            onChange={(t) => void changeType(t)}
          />
        </div>
      </Section>

      {isSub && (
      <Section
        title="Status"
        footer={student.status === 'yellow' && student.payment_wait_since
          ? `Waiting for payment since ${waitingSince(student.payment_wait_since)}.`
          : undefined}
      >
        <div style={{ padding: '10px 12px 0' }}>
          <Segmented<Status>
            value={student.status}
            options={[['green', 'Paid'], ['yellow', 'Waiting'], ['red', 'Not paid']]}
            onChange={(s) => void patch({ status: s }, `Status: ${STATUS_LABEL[s]}`)}
          />
        </div>
      </Section>
      )}

      <Section title="Details" padded>
        <div className="form-fields">
          <label>Name</label>
          <input defaultValue={student.name} onBlur={(e) => { if (e.target.value.trim() && e.target.value !== student.name) void patch({ name: e.target.value }, 'Name saved'); }} />
          <label>Contact</label>
          <input defaultValue={student.contact} placeholder="Phone, @username…" onBlur={(e) => { if (e.target.value !== student.contact) void patch({ contact: e.target.value }, 'Contact saved'); }} />
          {isSub && (
            <>
              <label>Lesson length, min</label>
              <input key={student.lesson_length_min} inputMode="numeric" defaultValue={student.lesson_length_min}
                onBlur={(e) => saveLessonLength(e.target.value)} />
            </>
          )}
          <label>Teacher</label>
          <select value={student.teacher_id} disabled={busy} onChange={(e) => void patch({ teacher_id: e.target.value }, 'Teacher updated')}>
            {teachers.map((t) => <option key={t.teacher_id} value={t.teacher_id}>{t.name}{t.active ? '' : ' (inactive)'}</option>)}
          </select>
          <label>Notes</label>
          <textarea defaultValue={student.notes} placeholder="Visible to admins only" onBlur={(e) => { if (e.target.value !== student.notes) void patch({ notes: e.target.value }, 'Notes saved'); }} />
        </div>
      </Section>

      {!isSub && (
        <>
          <MonthPicker month={month} onChange={changeMonth} />
          <Section footer="The monthly report for business clients is sent on the 1st and counts done lessons, with or without a photo.">
            <Cell
              before={<IconTile name="lessons" color="var(--c-blue)" />}
              title={`${monthCount} ${monthCount === 1 ? 'lesson' : 'lessons'} ${month === currentMonth() ? 'this month' : `in ${monthLabel}`}`}
              subtitle={summary ? `${summary.minutes} min` : undefined}
            />
            {lessons.map((l) => (
              <Cell
                key={l.lesson_id}
                before={<LessonStateIcon state={l.state} />}
                title={`${dayLabel(l.lesson_date)} · ${l.duration_min} min`}
                subtitle={[lessonStateLabel(l.state), l.teacher_name].join(' · ')}
                dimmed={l.state === 'cancelled'}
                after={<LessonPhotoTag lesson={l} />}
              />
            ))}
            {!lessons.length && <Cell title={<span className="muted">No lessons in {monthLabel}</span>} />}
          </Section>
        </>
      )}

      {isSub && (<>
      <Segmented<'lessons' | 'balance'>
        value={tab}
        options={[['lessons', `Lessons · ${lessons.length}`], ['balance', `Balance history · ${balance.length}`]]}
        onChange={setTab}
      />
      {tab === 'lessons' && (
        <Section>
          {lessons.map((l) => (
            <Cell
              key={l.lesson_id}
              before={<LessonStateIcon state={l.state} />}
              title={`${dayLabel(l.lesson_date)} · ${l.duration_min} min`}
              subtitle={[
                lessonStateLabel(l.state),
                l.teacher_name,
                l.state === 'done' && l.charged ? `−${lessonsWord(l.charged)}` : '',
              ].filter(Boolean).join(' · ')}
              dimmed={l.state === 'cancelled'}
              after={<LessonPhotoTag lesson={l} />}
            />
          ))}
          {!lessons.length && <Cell title={<span className="muted">No lessons yet</span>} />}
        </Section>
      )}
      {tab === 'balance' && (
        <Section>
          {balance.map((b) => (
            <Cell
              key={b.entry_id}
              title={REASON_LABEL[b.reason] ?? b.reason}
              subtitle={`${b.created_at.slice(0, 16)} · ${b.by}`}
              after={
                <span className="num" style={{ textAlign: 'right' }}>
                  <b style={{ color: b.change > 0 ? 'var(--c-green)' : 'var(--text)' }}>{b.change > 0 ? '+' : ''}{formatBalance(b.change)}</b>
                  <span className="small"> → {formatBalance(b.balance_after)}</span>
                </span>
              }
            />
          ))}
          {!balance.length && <Cell title={<span className="muted">No balance changes yet</span>} />}
        </Section>
      )}
      </>)}

      <Section>
        <Cell
          tone={student.active ? 'destructive' : 'accent'}
          title={student.active ? 'Archive student' : 'Restore student'}
          onClick={() => void toggleArchive()}
        />
      </Section>

      <BottomSheet open={topUpOpen} title="Top up balance" onClose={() => setTopUpOpen(false)}>
        <div className="chip-grid">
          {[4, 8, 12].map((n) => <Chip key={n} disabled={busy} onClick={() => void topUp(n)}>+{n}</Chip>)}
        </div>
        <label>Other amount (lessons, can be fractional, e.g. 0.5)</label>
        <div className="btn-row tight">
          <input inputMode="decimal" value={custom} placeholder="e.g. 6 or 0.5" onChange={(e) => setCustom(e.target.value)} />
          <button className="btn" style={{ width: 'auto' }} disabled={busy || !customValid} onClick={() => void topUp(customAmount)}>Add</button>
        </div>
        <p className="small" style={{ marginTop: 12 }}>
          Current balance: {formatBalance(student.balance)}. A top-up is a payment and clears the red status.
          To fix a wrong number, use “Correct lessons left”.
        </p>
      </BottomSheet>

      <BottomSheet open={correctOpen} title="Correct lessons left" onClose={() => setCorrectOpen(false)}>
        <p className="small" style={{ marginBottom: 12 }}>
          Now: <b>{formatBalance(student.balance)}</b>. Use this to fix a wrong number (e.g. the teacher entered one lesson too many).
          It is not a payment. The change is posted to the channel.
        </p>
        <div className="chip-grid">
          {[-1, -0.5, 0.5, 1].map((n) => (
            <Chip key={n} disabled={busy} onClick={() => void correct(n)}>{n > 0 ? '+' : '−'}{formatBalance(Math.abs(n))}</Chip>
          ))}
        </div>
        <label>Or set the exact number of lessons left</label>
        <div className="btn-row tight">
          <input inputMode="decimal" value={target} placeholder={formatBalance(student.balance)} onChange={(e) => setTarget(e.target.value)} />
          <button className="btn" style={{ width: 'auto' }} disabled={busy || !targetValid} onClick={() => void correct(targetChange)}>Set</button>
        </div>
        {targetValid && (
          <p className="small" style={{ marginTop: 12 }}>
            {formatBalance(student.balance)} → {formatBalance(targetValue)} ({targetChange > 0 ? '+' : '−'}{formatBalance(Math.abs(targetChange))})
          </p>
        )}
      </BottomSheet>
    </>
  );
}

function waitingSince(dateTime: string): string {
  const ymd = dateTime.slice(0, 10);
  const days = Math.round((Date.parse(todayYmd()) - Date.parse(ymd)) / 86_400_000);
  const date = new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  if (days <= 0) return `${date} (today)`;
  return `${date} (${days} ${days === 1 ? 'day' : 'days'})`;
}
