import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { LessonState, Student } from '@school/shared';
import { api } from '../api';
import { confirmAction, notifyError, notifySuccess } from '../feedback';
import { Cell, EmptyState, ErrorBox, MonthPicker, PageHeader, Section, Segmented, SkeletonList, currentMonth } from '../ui';
import {
  LessonEditSheet, LessonPhotoTag, LessonStateIcon, PendingBanner, groupByDay, type LessonEditValues, type LessonView,
} from '../lessonUi';

type StateFilter = '' | 'pending_photo' | 'done' | 'cancelled';

export function AdminLessons() {
  const [params, setParams] = useSearchParams();
  const state = (params.get('state') ?? '') as StateFilter;
  const [lessons, setLessons] = useState<LessonView[] | null>(null);
  const [students, setStudents] = useState<Student[]>([]);
  // Pending lessons are shown across all months, others default to the current month.
  const [month, setMonth] = useState(state === 'pending_photo' ? '' : currentMonth());
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<LessonView | null>(null);
  const [busy, setBusy] = useState(false);

  function setState(next: StateFilter) {
    const p = new URLSearchParams(params);
    if (next) p.set('state', next); else p.delete('state');
    setParams(p, { replace: true });
  }

  function lessonsUrl(before?: string) {
    const qs = new URLSearchParams();
    if (state) qs.set('state', state);
    if (month) qs.set('month', month);
    if (before) qs.set('before', before);
    return `/api/admin/lessons?${qs}`;
  }

  async function load() {
    const [l, s] = await Promise.all([
      api.get<{ lessons: LessonView[]; next_cursor: string | null }>(lessonsUrl()),
      api.get<{ students: Student[] }>('/api/admin/students'),
    ]);
    setLessons(l.lessons);
    setCursor(l.next_cursor);
    setStudents(s.students);
  }

  async function loadMore() {
    if (!cursor) return;
    try {
      const l = await api.get<{ lessons: LessonView[]; next_cursor: string | null }>(lessonsUrl(cursor));
      setLessons((prev) => [...(prev ?? []), ...l.lessons]);
      setCursor(l.next_cursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  }

  useEffect(() => {
    setLessons(null);
    load().catch((e: Error) => setError(e.message));
  }, [state, month]);

  async function save(values: LessonEditValues) {
    if (!editing || busy) return;
    setBusy(true);
    try {
      await api.patch(`/api/admin/lessons/${editing.lesson_id}`, values);
      setEditing(null);
      await load();
      notifySuccess('Lesson saved');
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed';
      setError(message);
      notifyError(message);
    } finally {
      setBusy(false);
    }
  }

  async function setLessonState(lesson: LessonView, next: LessonState) {
    if (busy) return;
    const counted = lesson.state === 'done' && lesson.charged > 0;
    const question = {
      done: lesson.state === 'cancelled'
        ? 'Restore this lesson as done? It will be charged and posted to the channel.'
        : 'Mark this lesson as done without a photo? It will be charged and posted to the channel.',
      pending_photo: `Move this lesson back to Waiting for photo?${counted ? ' The charge goes back to the balance.' : ''} The teacher will be asked for a photo.`,
      cancelled: `Cancel this lesson?${counted ? ' The charge goes back to the balance.' : ''}`,
    }[next];
    if (!(await confirmAction(question))) return;
    setBusy(true);
    try {
      await api.post(`/api/admin/lessons/${lesson.lesson_id}/state`, { state: next });
      setEditing(null);
      await load();
      notifySuccess({ done: 'Lesson marked done', pending_photo: 'Lesson is waiting for a photo', cancelled: 'Lesson cancelled' }[next]);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed';
      setError(message);
      notifyError(message);
    } finally {
      setBusy(false);
    }
  }

  const pending = state === 'pending_photo' ? 0 : (lessons ?? []).filter((l) => l.state === 'pending_photo').length;

  return (
    <>
      <PageHeader title="Lessons" />
      <ErrorBox error={error} />
      <Segmented<StateFilter>
        value={state}
        options={[['', 'All'], ['pending_photo', 'Waiting'], ['done', 'Done'], ['cancelled', 'Cancelled']]}
        onChange={setState}
      />
      <MonthPicker month={month} onChange={setMonth} />
      <PendingBanner count={pending} />
      {!lessons && !error && <SkeletonList rows={5} />}
      {lessons && groupByDay(lessons).map(([day, items]) => (
        <Section key={day} title={day} after={`${items.length}`}>
          {items.map((l) => (
            <Cell
              key={l.lesson_id}
              before={<LessonStateIcon state={l.state} />}
              title={l.student_name}
              subtitle={[l.teacher_name, `${l.duration_min} min`, l.comment].filter(Boolean).join(' · ')}
              after={<LessonPhotoTag lesson={l} />}
              dimmed={l.state === 'cancelled'}
              chevron
              onClick={() => setEditing(l)}
            />
          ))}
        </Section>
      ))}
      {cursor && <button className="btn plain" onClick={() => void loadMore()}>Load more</button>}
      {lessons && !lessons.length && <EmptyState emoji="📅" title="No lessons" text="Nothing for this filter." />}

      <LessonEditSheet
        lesson={editing}
        students={students.filter((s) => s.active || s.student_id === editing?.student_id)}
        busy={busy}
        onClose={() => setEditing(null)}
        onSave={(v) => void save(v)}
        onCancelLesson={() => editing && void setLessonState(editing, 'cancelled')}
        onSetState={(next) => editing && void setLessonState(editing, next)}
      />
    </>
  );
}
