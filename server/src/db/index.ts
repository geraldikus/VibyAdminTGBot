import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { DEFAULT_SETTINGS } from '@school/shared';
import { config } from '../config.js';

/**
 * Single SQLite database. The process is the only writer, and better-sqlite3 is
 * synchronous, so `tx()` is a real atomic transaction: no other request can run
 * between its statements. Never `await` inside a transaction callback.
 */
fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

const MIGRATIONS: string[] = [
  // v1: initial schema
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE teachers (
    teacher_id  TEXT PRIMARY KEY,
    telegram_id TEXT NOT NULL DEFAULT '',
    name        TEXT NOT NULL,
    username    TEXT NOT NULL DEFAULT '',
    active      INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
  );
  CREATE UNIQUE INDEX teachers_telegram_id ON teachers(telegram_id) WHERE telegram_id <> '';

  CREATE TABLE students (
    student_id   TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    contact      TEXT NOT NULL DEFAULT '',
    teacher_id   TEXT NOT NULL DEFAULT '',
    teacher_name TEXT NOT NULL DEFAULT '',
    type         TEXT NOT NULL CHECK (type IN ('subscription', 'business')),
    status       TEXT NOT NULL CHECK (status IN ('green', 'yellow', 'red', 'blue')),
    balance      REAL NOT NULL DEFAULT 0,
    notes        TEXT NOT NULL DEFAULT '',
    active       INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );
  CREATE INDEX students_teacher ON students(teacher_id);

  CREATE TABLE lessons (
    lesson_id        TEXT PRIMARY KEY,
    created_at       TEXT NOT NULL,
    lesson_date      TEXT NOT NULL,
    student_id       TEXT NOT NULL REFERENCES students(student_id),
    student_name     TEXT NOT NULL,
    teacher_id       TEXT NOT NULL,
    teacher_name     TEXT NOT NULL,
    duration_min     INTEGER NOT NULL,
    student_type     TEXT NOT NULL,
    status_at_lesson TEXT NOT NULL,
    state            TEXT NOT NULL CHECK (state IN ('pending_photo', 'done', 'cancelled')),
    photo_link       TEXT NOT NULL DEFAULT '',
    photo_file_id    TEXT NOT NULL DEFAULT '',
    photo_message_id TEXT NOT NULL DEFAULT '',
    balance_after    TEXT NOT NULL DEFAULT '',
    comment          TEXT NOT NULL DEFAULT '',
    confirmed_at     TEXT NOT NULL DEFAULT '',
    reminder_sent    TEXT NOT NULL DEFAULT '',
    admin_alerted    TEXT NOT NULL DEFAULT '',
    cancelled_at     TEXT NOT NULL DEFAULT '',
    cancelled_by     TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX lessons_teacher_date ON lessons(teacher_id, lesson_date);
  CREATE INDEX lessons_student ON lessons(student_id);
  CREATE INDEX lessons_state ON lessons(state);
  CREATE INDEX lessons_date ON lessons(lesson_date);

  CREATE TABLE balance_log (
    entry_id      TEXT PRIMARY KEY,
    created_at    TEXT NOT NULL,
    student_id    TEXT NOT NULL REFERENCES students(student_id),
    student_name  TEXT NOT NULL,
    change        REAL NOT NULL,
    balance_after REAL NOT NULL,
    reason        TEXT NOT NULL,
    lesson_id     TEXT NOT NULL DEFAULT '',
    "by"          TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX balance_log_student ON balance_log(student_id, created_at);

  CREATE TABLE audit_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    entity     TEXT NOT NULL,
    entity_id  TEXT NOT NULL,
    field      TEXT NOT NULL,
    old_value  TEXT NOT NULL DEFAULT '',
    new_value  TEXT NOT NULL DEFAULT '',
    "by"       TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX audit_log_entity ON audit_log(entity, entity_id);

  CREATE TABLE business_reports (
    month         TEXT NOT NULL,
    student_id    TEXT NOT NULL,
    student_name  TEXT NOT NULL,
    teacher_name  TEXT NOT NULL,
    lessons_count INTEGER NOT NULL,
    total_minutes INTEGER NOT NULL,
    generated_at  TEXT NOT NULL,
    "trigger"     TEXT NOT NULL,
    PRIMARY KEY (month, student_id)
  );

  -- Short-lived bot conversation state (photo choice, photo replace). Survives restarts.
  CREATE TABLE bot_state (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  // v2: "check the payment" reminders. The wait start is kept by triggers, so every way of
  // changing a status (Mini App, teacher-created student, import, manual SQL) is covered.
  // Times are Moscow local like the rest of the DB (UTC+3, no DST).
  `
  ALTER TABLE students ADD COLUMN payment_wait_since TEXT NOT NULL DEFAULT '';
  ALTER TABLE students ADD COLUMN payment_reminded_at TEXT NOT NULL DEFAULT '';

  UPDATE students SET payment_wait_since = datetime('now', '+3 hours') WHERE status = 'yellow';

  CREATE TRIGGER students_payment_wait_insert AFTER INSERT ON students
  WHEN NEW.status = 'yellow' AND NEW.payment_wait_since = ''
  BEGIN
    UPDATE students SET payment_wait_since = datetime('now', '+3 hours') WHERE student_id = NEW.student_id;
  END;

  CREATE TRIGGER students_payment_wait_update AFTER UPDATE OF status ON students
  WHEN NEW.status IS NOT OLD.status
  BEGIN
    UPDATE students
    SET payment_wait_since = CASE WHEN NEW.status = 'yellow' THEN datetime('now', '+3 hours') ELSE '' END,
        payment_reminded_at = ''
    WHERE student_id = NEW.student_id;
  END;
  `,
  // v3: "business" is decided by the type only (status follows it), and data cleanup.
  `
  -- Report rows from the Sheets import whose month was stored as a spreadsheet serial number.
  DELETE FROM business_reports WHERE month NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]';

  -- Business students have no balance: zero it with a log entry, so the balance still equals the log.
  INSERT INTO balance_log (entry_id, created_at, student_id, student_name, change, balance_after, reason, lesson_id, "by")
  SELECT lower(hex(randomblob(16))), datetime('now', '+3 hours'), student_id, name, -balance, 0, 'type_change', '', 'system'
  FROM students WHERE type = 'business' AND balance <> 0;
  UPDATE students SET balance = 0 WHERE type = 'business' AND balance <> 0;

  UPDATE students SET status = 'blue' WHERE type = 'business' AND status <> 'blue';
  UPDATE students SET status = CASE WHEN balance > 0 THEN 'green' ELSE 'red' END
  WHERE type = 'subscription' AND status = 'blue';
  `,
  // v4: lessons charge by duration. Each student has a lesson length; a lesson takes
  // duration ÷ length off the balance, and the amount is kept on the lesson so a cancel,
  // move or edit gives back exactly what was taken.
  `
  ALTER TABLE students ADD COLUMN lesson_length_min INTEGER NOT NULL DEFAULT 60;
  ALTER TABLE lessons ADD COLUMN charged REAL NOT NULL DEFAULT 0;

  -- Until v4 every counted subscription lesson took exactly 1 lesson.
  UPDATE lessons SET charged = 1
  WHERE state = 'done' AND (balance_after <> '' OR student_type = 'subscription');
  `,
  // v5: photos are optional. An admin can turn the photo off per teacher; a teacher or admin
  // can count a lesson without one. no_photo keeps who decided ('teacher', 'admin', 'not_required').
  `
  ALTER TABLE teachers ADD COLUMN photo_required INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE lessons ADD COLUMN no_photo TEXT NOT NULL DEFAULT '';
  ALTER TABLE business_reports ADD COLUMN no_photo_count INTEGER NOT NULL DEFAULT 0;
  `,
];

function migrate() {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
    console.log(`DB migrated to v${v + 1}`);
  }
  const insert = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    insert.run(key, String(value));
  }
}

migrate();

export function tx<T>(fn: () => T): T {
  return db.transaction(fn)();
}

export function optimize() {
  db.pragma('optimize');
}
