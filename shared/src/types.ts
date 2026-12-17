import { z } from 'zod';

export const STATUSES = ['green', 'yellow', 'red', 'blue'] as const;
export type Status = (typeof STATUSES)[number];

export const STUDENT_TYPES = ['subscription', 'business'] as const;
export type StudentType = (typeof STUDENT_TYPES)[number];

export const LESSON_STATES = ['pending_photo', 'done', 'cancelled'] as const;
export type LessonState = (typeof LESSON_STATES)[number];

export const ROLES = ['admin', 'teacher'] as const;
export type Role = (typeof ROLES)[number];

export const BALANCE_REASONS = [
  'top_up',
  'lesson',
  'lesson_cancel',
  'lesson_moved',
  'lesson_edit',
  'manual',
  'reset',
  'type_change',
  'lesson_reopen',
] as const;
export type BalanceReason = (typeof BALANCE_REASONS)[number];

export interface Teacher {
  teacher_id: string;
  telegram_id: string;
  name: string;
  username: string;
  active: boolean;
  /** When false the teacher's lessons are counted right away, without waiting for a photo. */
  photo_required: boolean;
  created_at: string;
}

/** Who decided a lesson goes without a photo. Empty: a photo was sent (or the lesson predates v5). */
export const NO_PHOTO_BY = ['teacher', 'admin', 'not_required'] as const;
export type NoPhotoBy = (typeof NO_PHOTO_BY)[number];

export interface Student {
  student_id: string;
  name: string;
  contact: string;
  teacher_id: string;
  teacher_name: string;
  type: StudentType;
  status: Status;
  balance: number;
  /** Length of one paid lesson. A lesson charges duration ÷ this (30 min of 60 = 0.5). */
  lesson_length_min: number;
  notes: string;
  active: boolean;
  created_at: string;
  updated_at: string;
  /** When the status became "Waiting for payment" (set by a DB trigger), '' otherwise. */
  payment_wait_since: string;
  /** Last "check the payment" reminder sent to admins, '' if none since the status changed. */
  payment_reminded_at: string;
}

export interface Lesson {
  lesson_id: string;
  created_at: string;
  lesson_date: string;
  student_id: string;
  student_name: string;
  teacher_id: string;
  teacher_name: string;
  duration_min: number;
  student_type: StudentType;
  status_at_lesson: Status;
  state: LessonState;
  photo_link: string;
  photo_file_id: string;
  photo_message_id: string;
  balance_after: string;
  /** Lessons taken off the balance for this lesson (0 for business or not yet done). */
  charged: number;
  comment: string;
  confirmed_at: string;
  reminder_sent: string;
  admin_alerted: string;
  cancelled_at: string;
  cancelled_by: string;
  no_photo: NoPhotoBy | '';
}

/** Done without a photo, and no photo was added later. */
export function lessonWithoutPhoto(lesson: Pick<Lesson, 'state' | 'no_photo' | 'photo_link'>): boolean {
  return lesson.state === 'done' && !!lesson.no_photo && !lesson.photo_link;
}

export interface BalanceEntry {
  entry_id: string;
  created_at: string;
  student_id: string;
  student_name: string;
  change: number;
  balance_after: number;
  reason: BalanceReason;
  lesson_id: string;
  by: string;
}

export interface AuditEntry {
  created_at: string;
  entity: string;
  entity_id: string;
  field: string;
  old_value: string;
  new_value: string;
  by: string;
}

export interface BusinessReportRow {
  month: string;
  student_id: string;
  student_name: string;
  teacher_name: string;
  lessons_count: number;
  total_minutes: number;
  /** Of lessons_count, how many were counted without a photo. */
  no_photo_count: number;
  generated_at: string;
  trigger: 'auto' | 'manual';
}

export interface AppSettings {
  backdate_days: number;
  edit_window_min: number;
  photo_reminder_min: number;
  photo_admin_alert_min: number;
  payment_reminder_days: number;
  timezone: string;
  last_business_report: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  backdate_days: 7,
  edit_window_min: 5,
  photo_reminder_min: 10,
  photo_admin_alert_min: 60,
  payment_reminder_days: 2,
  timezone: 'Europe/Moscow',
  last_business_report: '',
};

export const DEFAULT_LESSON_LENGTH_MIN = 60;
export const LESSON_LENGTH_LIMITS = { min: 5, max: 300 } as const;

/**
 * Balances are fractional (a 30 min lesson of 60 charges 0.5). Values are kept to 6 decimals so
 * float noise never piles up, and anything that would show as 0.00 is treated as exactly 0:
 * three 20-minute lessons of 60 use up exactly one lesson.
 */
export function roundBalance(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Math.abs(rounded) < 0.005 ? 0 : rounded;
}

/** Lessons one lesson takes off the balance: its minutes ÷ the student's lesson length, not rounded. */
export function lessonCharge(durationMin: number, lessonLengthMin: number): number {
  const length = lessonLengthMin > 0 ? lessonLengthMin : DEFAULT_LESSON_LENGTH_MIN;
  return Math.round((durationMin / length) * 1e6) / 1e6;
}

/** For people: at most 2 decimals, no trailing zeros (9.666667 → "9.67", 9.5 → "9.5", 10 → "10"). */
export function formatBalance(value: number | string): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  const rounded = Math.round(n * 100) / 100;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

export interface AuthUser {
  telegramId: string;
  name: string;
  username: string;
  role: Role;
  teacherId?: string;
}

export const createLessonSchema = z.object({
  client_id: z.string().min(8),
  student_id: z.string().min(1),
  duration_min: z.number().int().min(1).max(300),
  lesson_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  comment: z.string().max(500).optional().default(''),
});

export const editLessonSchema = z.object({
  duration_min: z.number().int().min(1).max(300).optional(),
  lesson_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  student_id: z.string().min(1).optional(),
  comment: z.string().max(500).optional(),
});

const lessonLength = z.number().int().min(LESSON_LENGTH_LIMITS.min).max(LESSON_LENGTH_LIMITS.max);

export const createStudentSchema = z.object({
  name: z.string().min(1).max(120),
  contact: z.string().max(200).optional().default(''),
  teacher_id: z.string().min(1),
  type: z.enum(STUDENT_TYPES),
  status: z.enum(STATUSES),
  balance: z.number().optional().default(0),
  lesson_length_min: lessonLength.optional().default(DEFAULT_LESSON_LENGTH_MIN),
  notes: z.string().max(1000).optional().default(''),
});

/** Teacher adds a student for themself: teacher_id comes from the session, balance is capped. */
export const teacherCreateStudentSchema = createStudentSchema.omit({ teacher_id: true }).extend({
  balance: z.number().min(0).max(200).optional().default(0),
});

export const updateStudentSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  contact: z.string().max(200).optional(),
  teacher_id: z.string().min(1).optional(),
  type: z.enum(STUDENT_TYPES).optional(),
  status: z.enum(STATUSES).optional(),
  lesson_length_min: lessonLength.optional(),
  notes: z.string().max(1000).optional(),
  active: z.boolean().optional(),
});

export const topUpSchema = z.object({
  amount: z.number().refine((n) => n !== 0, 'Amount cannot be 0'),
});

export const updateTeacherSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  active: z.boolean().optional(),
  photo_required: z.boolean().optional(),
});

/** Admin moves a lesson between states (Waiting for photo, Done, Cancelled). */
export const setLessonStateSchema = z.object({
  state: z.enum(LESSON_STATES),
});

export const businessReportSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
});

/** Settings an admin can change (Mini App and /set), with their allowed ranges. */
export const EDITABLE_SETTING_LIMITS = {
  backdate_days: { min: 0, max: 365 },
  edit_window_min: { min: 0, max: 1440 },
  photo_reminder_min: { min: 1, max: 1440 },
  photo_admin_alert_min: { min: 1, max: 10080 },
  payment_reminder_days: { min: 0, max: 365 },
} as const;

export type EditableSettingKey = keyof typeof EDITABLE_SETTING_LIMITS;

const settingInt = (key: EditableSettingKey) =>
  z.coerce.number().int().min(EDITABLE_SETTING_LIMITS[key].min).max(EDITABLE_SETTING_LIMITS[key].max);

export const updateSettingsSchema = z.object({
  backdate_days: settingInt('backdate_days').optional(),
  edit_window_min: settingInt('edit_window_min').optional(),
  photo_reminder_min: settingInt('photo_reminder_min').optional(),
  photo_admin_alert_min: settingInt('photo_admin_alert_min').optional(),
  payment_reminder_days: settingInt('payment_reminder_days').optional(),
}).strict();

export type UpdateSettingsInput = z.infer<typeof updateSettingsSchema>;

export type CreateLessonInput = z.infer<typeof createLessonSchema>;
export type EditLessonInput = z.infer<typeof editLessonSchema>;
export type CreateStudentInput = z.input<typeof createStudentSchema>;
export type UpdateStudentInput = z.infer<typeof updateStudentSchema>;
export type TeacherCreateStudentInput = z.infer<typeof teacherCreateStudentSchema>;

export const STATUS_LABEL: Record<Status, string> = {
  green: 'Paid',
  yellow: 'Waiting for payment',
  red: 'Not paid',
  blue: 'Business client',
};

export const STATUS_EMOJI: Record<Status, string> = {
  green: '🟢',
  yellow: '🟡',
  red: '🔴',
  blue: '🔵',
};
