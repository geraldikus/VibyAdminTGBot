# SchoolAdmin — контекст для Claude

Telegram-бот и Mini App для администрирования онлайн-школы английского Viby School: ученики, учителя, уроки, абонементы, оплаты и отчёты.
Владелец проекта — Антон, общается на русском. Интерфейс приложения на английском.

Подробнее: [README.md](README.md) (возможности, архитектура, решения) и [docs/operations.md](docs/operations.md) (настройки, команды бота, бэкапы, деплой).
Приватные детали (сервер, домен, бот) лежат в `CLAUDE.local.md`. Этот файл не коммитится.

## Правила работы с владельцем (важно)
- **«Код не пиши» / «НЕ ПИШИ КОД»** — только объяснение или план, никаких правок файлов.
- **«Пока не деплой»** — не деплоить, пока владелец прямо не попросит.
- **`git commit` и `git push` — только по чёткой просьбе владельца** («закоммить», «запушь»). Сам по себе Claude не коммитит и не пушит. Одна просьба покрывает одно действие: разрешение закоммитить не означает разрешения запушить. Ветка `main`, без force-push.
- **Деплой только по просьбе**, и только когда изменения закоммичены (рабочее дерево чистое).
- На сервере каждый шаг вне обычного деплоя сначала описать и дождаться подтверждения.
- **`atomic-english-bot` и `caddy` на сервере не трогать**: не останавливать, не переименовывать, не пересобирать. Порт бота наружу не публиковать. В Caddyfile только добавлять блоки и перезапускать только контейнер `caddy`.
- Никогда не выводить токены и секреты из `.env` и окружения контейнера. Пароли и passphrase владелец вводит сам.
- Перед изменением схемы БД на проде сделать бэкап, например `pre-vN-<дата>.db.gz`.

## Стек
- Монорепо npm workspaces: `shared/` (zod-схемы и типы `@school/shared`), `server/`, `web/`.
- **Server:** Node 22, TypeScript, Fastify 5, grammY (webhook в проде, long polling локально), better-sqlite3, node-cron, Vitest. Собирается в `server/dist` через esbuild (`server/build.mjs`).
- **Web:** React + Vite, Telegram Mini App. Своя библиотека UI в `web/src/ui.tsx`.
- **Docker:** multi-stage `Dockerfile`, `deploy/docker-compose.yml` (сервис `school-admin`, контейнер `school-admin-bot`), Caddy как reverse proxy.
- **CI:** `.github/workflows/ci.yml` (typecheck, тесты, сборка).
- Google Sheets — устаревший источник. Данные перенесены в SQLite, зеркалирование в Sheets выключено (`SHEETS_MIRROR=0`).

## Ключевые вещи в коде
- **БД:** `server/src/db/index.ts`. Миграции — массив `MIGRATIONS` + `PRAGMA user_version`, сейчас **v5** (v4: длина урока у ученика, `lessons.charged`; v5: `teachers.photo_required`, `lessons.no_photo`, `business_reports.no_photo_count`). Время хранится как московское (`datetime('now','+3 hours')`). Есть триггеры, которые ставят и сбрасывают `payment_wait_since`.
- **Логика:** `server/src/services/*`.
  - `students.ts`: тип ученика — единственный источник правды. `business` → статус всегда `blue` и баланс 0. `subscription` → статусы `green` (Paid), `yellow` (Waiting), `red` (Not paid).
  - `balance.ts`: каждое изменение баланса пишется в `balance_log`. Инвариант: баланс = сумма лога (`balanceMatchesLog` в тестах).
    Баланс дробный: урок списывает `длительность ÷ lesson_length_min` ученика (`lessonCharge` в shared), без округления; списанное хранится в `lessons.charged` и возвращается при отмене, переносе и правке. Учитель может закрыть абонемент (ученик → red, остаток остаётся), админ — обнулить остаток (`reset`) или исправить Lessons left (`correctBalance`, reason `manual`, пост в канал).
  - `lessons.ts`, фото необязательно: `countLessonSync` — единственное место, где урок засчитывается (с фото или без). `skipLessonPhoto` (учитель: «Send without photo»), `setLessonState` (админ: Waiting ↔ Done ↔ Cancelled, баланс и канал следуют), `attachLatePhoto` (фото позже, без повторного списания). Если у учителя `photo_required = 0`, урок засчитывается сразу. В канал уходит каждый урок и каждое изменение (канал — второй бэкап): фото или текстовый пост «NO PHOTO», «CANCELLED», «REOPENED», «RESTORED». Текстовый пост правится через `editMessageText`, фото — через `editMessageCaption` (`editChannelPost`).
  - `payments.ts`: напоминание «💰 Check payment» админу в 10:00 МСК, если ученик ждёт оплату ≥ N дней (`payment_reminder_days`, по умолчанию 2, 0 — выкл). Повторяется каждые N дней. Защита от дублей через conditional UPDATE.
  - `reports.ts`: отчёт по бизнес-ученикам 1-го числа (только уроки `done`).
  - `settings.ts`: `updateSettings`, лимиты в `EDITABLE_SETTING_LIMITS` (shared), каждое изменение пишется в `audit_log`.
- **Права:** статус Paid ставит только админ. Учитель отмечает уроки; когда уроки в абонементе кончаются, ученик автоматически уходит в Not paid. Учитель может создать ученика.
- **Планировщик:** `server/src/scheduler.ts`.
- **Бот:** `server/src/bot/index.ts`. При старте сам задаёт команды, кнопку меню и webhook.
- **API:** `server/src/api/routes/*`. Локально авторизация через заголовок `X-Dev-User` (`admin:1` по умолчанию, `teacher:<tgId>:<teacherId>`).

## Команды
```bash
npm install
npm run demo        # локально: демо-база data/demo.db, без токена, сервер + Vite
npm run seed:demo   # заполнить демо-базу
npm test            # Vitest (94 теста), временная БД
npm run build       # web + server
```
Перед сдачей изменений прогнать `npm test` и `npm run build`. Тесты лежат в `server/test/`, хелперы в `helpers.ts`.

## Деплой
- `deploy/deploy.sh`: образ собирается **локально** (`linux/amd64`), передаётся по SSH и перезапускает **только** `school-admin-bot`.
- Хост берётся из `deploy/local.env` (`DEPLOY_HOST=root@…`, не в git).
- Работа идёт на том же Mac: SSH-ключ в связке ключей macOS, OrbStack и `deploy/local.env` уже на месте.
- Перед деплоем:
  - запущен OrbStack/Docker (`open -a OrbStack`, проверить `docker info`);
  - SSH-ключ в агенте (`ssh-add --apple-load-keychain`).
- После деплоя проверить:
  - `docker ps`;
  - логи (`DB migrated to vN`, `Webhook set`);
  - `/health`;
  - `getWebhookInfo` без ошибок.
- На сервере:
  - `/opt/school-admin/.env`;
  - база `/opt/school-admin/data/school.db`;
  - бэкапы `/opt/school-admin/data/backups`.

## Текущее состояние (на 2026-12-17)
- В проде коммит `39ebe90` (задеплоен 2026-12-17): фото необязательно (карточка учителя с переключателем «Photo required», «Send without photo», перевод урока админом между Waiting/Done/Cancelled, кнопки в алерте, посты в канал на каждое изменение), исправление Lessons left админом. БД v5, перед миграцией сделан бэкап `data/backups/pre-v5-2026-12-17.db.gz` (на сервере и локально).
- До этого: `179eb70` (списание по длительности, «Subscription finished», обнуление остатка; бэкап `pre-v4-2026-12-16.db.gz`).
- До этого: `5121900` (бизнес-ученики, уроки по месяцам), `9af318d` (напоминания об оплате, экран Settings).
- 2026-12-02 бот был временно подключён к чужому проекту: `logOut` с облачного API, чужие команды и кнопка меню. Всё восстановлено (webhook, команды, кнопка «Open app»).
- В контейнере остался безвредный `/tmp/tgcheck.mjs`, он исчезнет при следующем деплое.

## Открытые задачи
- **AtomicEnglishBot:** приветственный текст + видео-кружок. Ждём текст и видео от владельца, работа не начата.
- Перед публикацией репозитория владельцу нужно проверить, что доступ к Google Sheet = «Restricted».
- По желанию: сопроводительное письмо к вакансии (проект используется как портфолио).
