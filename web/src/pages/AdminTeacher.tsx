import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import type { Teacher } from '@school/shared';
import { api } from '../api';
import { confirmAction, notifyError, notifySuccess } from '../feedback';
import { openTelegramLink } from '../telegram';
import { Avatar, Cell, ErrorBox, Section, SkeletonList, Switch } from '../ui';

type TelegramProfile = { first_name: string; last_name: string; username: string; bio: string; avatar: string };
type TeacherStats = {
  active_students: number;
  lessons_this_month: number;
  pending_photos: number;
  without_photo_this_month: number;
};
type Profile = { teacher: Teacher; telegram: TelegramProfile | null; stats: TeacherStats };

export function AdminTeacher() {
  const { id } = useParams();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    setProfile(await api.get<Profile>(`/api/admin/teachers/${id}`));
  }

  useEffect(() => {
    load().catch((e: Error) => setError(e.message));
  }, [id]);

  async function change(patch: Partial<Pick<Teacher, 'active' | 'photo_required'>>, question: string, done: string) {
    if (!profile || busy) return;
    if (!(await confirmAction(question))) return;
    setBusy(true);
    try {
      if (patch.active && !profile.teacher.active) {
        await api.post(`/api/admin/teachers/${profile.teacher.teacher_id}/approve`);
      } else {
        await api.patch(`/api/admin/teachers/${profile.teacher.teacher_id}`, patch);
      }
      await load();
      notifySuccess(done);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed';
      setError(message);
      notifyError(message);
    } finally {
      setBusy(false);
    }
  }

  if (!profile) return error ? <ErrorBox error={error} /> : <SkeletonList rows={4} />;

  const { teacher, telegram, stats } = profile;
  const username = telegram?.username || teacher.username;
  const tgName = telegram ? [telegram.first_name, telegram.last_name].filter(Boolean).join(' ') : '';

  return (
    <>
      <div className="profile">
        <Avatar name={teacher.name} seed={teacher.teacher_id} size="lg" src={telegram?.avatar || undefined} />
        <h1>{teacher.name}</h1>
        <div className="meta">
          <span className={`badge ${teacher.active ? 'green' : ''}`}>{teacher.active ? 'Active' : 'Pending or inactive'}</span>
          {!teacher.photo_required && <span className="badge warn">No photo needed</span>}
        </div>
        {telegram?.bio && <div className="bio">{telegram.bio}</div>}
      </div>
      <ErrorBox error={error} />

      <Section title="Telegram" footer={telegram ? undefined : 'Live profile is not available right now (the bot is offline or Telegram did not answer).'}>
        {tgName && tgName !== teacher.name && <Cell title="Name in Telegram" after={tgName} />}
        <Cell title="Username" after={username ? `@${username}` : '—'} />
        <Cell title="Telegram ID" after={teacher.telegram_id || '—'} />
        {username && <Cell tone="accent" title="Open chat" onClick={() => openTelegramLink(`https://t.me/${username}`)} />}
      </Section>

      <Section
        title="Settings"
        footer={teacher.photo_required
          ? 'The bot asks for a photo after each lesson. The teacher can still tap “Send without photo”.'
          : 'Lessons are counted right away, the bot does not ask for a photo. Every lesson is still posted to the channel.'}
      >
        <Cell
          title="Photo required"
          after={(
            <Switch
              label="Photo required"
              checked={teacher.photo_required}
              disabled={busy}
              onChange={(next) => void change(
                { photo_required: next },
                next
                  ? `Require a photo from ${teacher.name} again? New lessons will wait for a photo.`
                  : `Stop asking ${teacher.name} for photos? New lessons will be counted right away. Lessons already waiting stay as they are.`,
                next ? 'Photo is required' : 'Photo is no longer required',
              )}
            />
          )}
        />
        <Cell
          title="Active"
          after={(
            <Switch
              label="Active"
              checked={teacher.active}
              disabled={busy}
              onChange={(next) => void change(
                { active: next },
                next ? `Approve ${teacher.name} as a teacher?` : `Deactivate ${teacher.name}?`,
                next ? `${teacher.name} approved` : `${teacher.name} deactivated`,
              )}
            />
          )}
        />
      </Section>

      <Section title="This month">
        <Cell title="Active students" after={String(stats.active_students)} />
        <Cell title="Lessons done" after={String(stats.lessons_this_month)} />
        <Cell title="Of them without photo" after={String(stats.without_photo_this_month)} />
        <Cell title="Waiting for photo" after={String(stats.pending_photos)} />
      </Section>
    </>
  );
}
