# ECMS - Enterprise Command & Management System (General Workforce Edition) - MVP

A working foundation of ECMS v3.1: live task tracking, department chat boards, end-of-day review,
department registers with **custom fields / custom trades / custom registers**, and the **SSR (Camera + Telephone Exchange)** department.

## Quick start

```bash
npm install
npm start            # http://localhost:3000  (Supabase/Postgres is the default backend)
npm test             # end-to-end smoke tests (in-memory SQLite database)
```

## CI

GitHub Actions runs on every pull request targeting `main` and every push to `main`. It uses Node.js 22, installs dependencies and a headless Chromium browser, then runs `npm test`, `npm run test:ui`, `npm run verify:migrations`, `npm run test:pg`, and `git diff --check`. The database checks create disposable local PostgreSQL instances; CI does not connect to Supabase or use deployment credentials.

Run the same checks locally with:

```bash
npm ci
npm test
npm run test:ui
npm run verify:migrations
npm run test:pg
git diff --check
```

### UI tests

Run `npm run test:ui` locally after installing Playwright Chromium with `npx playwright install chromium`. It opens Chromium headed by default; set `ECMS_BROWSER_EXECUTABLE_PATH` to an explicit Chromium executable when needed. The test starts its own loopback server and disposable SQLite database, reads demo login details from `server/seed.js`, blocks `.env` reads, and removes its database and private test files when finished. CI runs the same suite headlessly using the Chromium it already installs.

For local-only SQLite demo mode, set `DB_BACKEND=sqlite` before `npm start`; this seeds demo data. Supabase mode never creates demo accounts.

Requires Node.js 22.x. Windows, Linux and macOS work (`better-sqlite3` ships prebuilt binaries).

### Synthetic attendance adapter

The biometric-adapter phase provides an opt-in mock attendance event endpoint for local/test hosts only. It accepts synthetic employee references and in/out events; it does not collect or store face/fingerprint data and does not participate in login, kiosk PIN, or WebAuthn. Production and Vercel always keep the adapter disabled. See [the adapter demo guide](./docs/biometric-adapter.md) for setup and the synthetic request shape.

The notification-adapter phase adds owner-managed consent and bilingual test templates, plus an auditor-redacted outbox view. It is local/test-only and mock-only; it does not send SMS or WhatsApp messages. Production and Vercel always keep the mock adapter disabled. See [the notification adapter guide](./docs/notification-adapter.md).

### Local demo logins (sirf local seed ke liye)

The local SQLite demo seed creates `owner`, `auditor`, `itadmin`, `<dept>.head`
(`cler.head acc.head veh.head sup.head sec.head adm.head tech.head ssr.head`), `tech.sup`, `tech.elec`,
`acct1` (Accounts staff), `adm.sup`, `adm.garden`, `ssr.op1`, `ssr.op2`, and other demo users.
Demo accounts are for local development and tests only; login credentials are intentionally not documented.

By default, demo data is created automatically only outside production. For an empty production SQLite database, startup skips demo seeding; an empty PostgreSQL database requires the first owner to be provisioned explicitly. `ALLOW_DEMO_SEED=1` is an explicit opt-in for isolated environments only and must not be set for production data.

Copy `.env.example` to `.env`; the server loads it on startup. `.env` is ignored by Git. Environment variables: `PORT` (3000), `JWT_SECRET` (**required in production**), `DB_FILE` (data/ecms.db),
`TZ_OFFSET_MIN` (300 = Pakistan time; defines what a "day" is for reports), `IDLE_MINUTES` (30). The server refuses to start in production when `JWT_SECRET` is missing, shorter than 32 characters, or still set to an example placeholder.

## Supabase PostgreSQL

`supabase/schema.sql` is the full schema for a brand-new, empty Supabase project. `npm run db:migrate:supabase` applies that initial schema only and refuses to run when `public` already has tables; it is not an incremental migration runner. Apply subsequent files in `supabase/migrations/` manually in the Supabase SQL Editor, in filename order.

For Supabase, `public.schema_migrations` is informational; only the local SQLite runner in `server/migrate.js` uses it to decide which migrations to run. The expiry-alert migration's marker was added manually to the existing databases; the offline-chat migration inserts its own marker. Never put staging credentials in `.env`; use a separate untracked file or a shell-session variable instead.

For every database change, add a new migration file and update `supabase/schema.sql` to match. Apply migrations by hand to staging first, verify, then production. Never edit a migration after it has been applied.

Department module availability is stored in the nullable `departments.modules` text column. Apply [`20261210120000_department_module_flags.sql`](./supabase/migrations/20261210120000_department_module_flags.sql) manually before deploying the matching application version; see [Department modules](./docs/department-modules.md) for supported flags, verification, and rollback guidance. This additive migration does not replace existing role or department authorization.

Set the transaction-pooler URI in server-only `DATABASE_URL`, or enter its host, port, database, and user in the `SUPABASE_URI_*` fields with `SUPABASE_DATABASE_PW`. Download the Supabase root certificate from Database Settings → SSL Configuration and save it as `supabase/prod-ca-2021.crt` (or set `PGSSL_CA_FILE`); EMS verifies TLS certificates and hostnames. Never expose connection credentials to browser code or commit them. Then set `EMS_OWNER_USERNAME`, `EMS_OWNER_NAME`, and a 12+ character `EMS_OWNER_PASSWORD` for `npm run provision:owner`. EMS refuses to create demo users on Supabase.

## Security hardening

- Access tokens expire after 15 minutes. A rotating refresh token is held in an HttpOnly, SameSite cookie for up to 7 days; access tokens stay in tab-scoped session storage.
- Use the user menu to change a password. New passwords must be 12 to 128 characters; changing a password revokes the user's other sessions. New employee accounts and admin resets require a password change at first sign-in.
- Login allows up to 10 failed attempts per IP in a 15-minute window. The default limiter uses in-memory storage, so it is per process and should be moved to a shared store before running multiple instances.
- Production never seeds demo accounts. An empty production database stops at startup so known demo passwords cannot be created accidentally.

## Docker Compose

Compose defaults to production mode and uses Supabase PostgreSQL. Set `DATABASE_URL` (or the `SUPABASE_URI_*` fields) and a unique `JWT_SECRET` in a server-side `.env`; apply the schema and provision the first owner before starting:

```bash
docker compose up -d --build
```

The app port is bound to loopback for a reverse proxy. To use SQLite instead, set `DB_BACKEND=sqlite`; its daily backup service is opt-in with `docker compose --profile sqlite-backup up`. Run `npm run backup` for a manual SQLite backup. The backup service does not back up PostgreSQL: schedule `pg_dump` to encrypted off-host storage and test restoring it; do not assume the Supabase plan includes backups.

## Postgres backups

The scripts use `DATABASE_URL` from the process environment and never print or save it. Install PostgreSQL client tools (`pg_dump`, `pg_restore`, and `psql`) on the backup host. `BACKUP_DIR` is optional and defaults outside the repository to `$HOME/.local/share/ems/postgres-backups`; `BACKUP_KEEP_COUNT` defaults to 14 timestamped custom-format dumps.

Run by hand on Linux/macOS:

```bash
export BACKUP_DIR="$HOME/.local/share/ems/postgres-backups"
export BACKUP_KEEP_COUNT=14
bash scripts/backup-pg.sh
```

On Windows PowerShell, with `DATABASE_URL` already supplied securely to the process:

```powershell
$env:BACKUP_DIR = Join-Path $HOME '.local\share\ems\postgres-backups'
$env:BACKUP_KEEP_COUNT = '14'
.\scripts\backup-pg.ps1
```

Schedule the Linux script with cron or a systemd timer on the VPS, and the PowerShell script with Windows Task Scheduler under a dedicated service account. Inject `DATABASE_URL` from a secret manager or protected service environment; do not put it inline in a crontab, task arguments, repository file, or logs. Copy completed dumps off-host with tools such as `rclone` or `scp`, and store them on encrypted storage (or encrypt them before transfer). Dumps contain user password hashes: never keep them in the repository or an unencrypted public location.

Perform a restore drill regularly against a newly created, empty **scratch database on an isolated local PostgreSQL instance**, never over production. For Linux/macOS, first set `RESTORE_ADMIN_URL` to that local instance's maintenance database, choose the dump, and replace the example database URL with the corresponding local connection details:

```bash
export DUMP_FILE="$BACKUP_DIR/ems-postgres-<timestamp>.dump"
createdb --maintenance-db "$RESTORE_ADMIN_URL" "ems_restore_check_$(date -u +%Y%m%d%H%M%S)"
export RESTORE_DATABASE_URL='postgresql://<local-user>@127.0.0.1:<port>/<new-scratch-database>'
pg_restore --exit-on-error --no-owner --no-privileges --dbname="$RESTORE_DATABASE_URL" "$DUMP_FILE"
psql "$RESTORE_DATABASE_URL" -Atc "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE';"
psql "$RESTORE_DATABASE_URL" -Atc "SELECT 'users',COUNT(*) FROM public.users UNION ALL SELECT 'messages',COUNT(*) FROM public.messages UNION ALL SELECT 'records',COUNT(*) FROM public.records;"
psql "$RESTORE_DATABASE_URL" -c "SELECT name,applied_at FROM public.schema_migrations ORDER BY name;"
```

For Windows PowerShell, set `$env:RESTORE_ADMIN_URL` to the local maintenance database, `$env:DUMP_FILE` to the chosen dump, and `$env:RESTORE_DB_NAME` to a new unique name. Run `createdb --maintenance-db $env:RESTORE_ADMIN_URL $env:RESTORE_DB_NAME`, set `$env:RESTORE_DATABASE_URL` to that new local database, run `pg_restore --exit-on-error --no-owner --no-privileges "--dbname=$env:RESTORE_DATABASE_URL" $env:DUMP_FILE`, and execute the same three `psql` queries above. Confirm the restore, table counts, representative row counts, and migration markers before deleting the scratch database.

### Restore (verified 2026-12-08)

A Supabase custom-format dump may include Supabase-specific extensions (for example `supabase_vault`) that are not installed on ordinary PostgreSQL. Restoring the full dump directly to plain PostgreSQL can stop at an unavailable extension. For this drill, restore only the `public` schema to a plain SQL file:

```text
pg_restore --no-owner --no-privileges -n public -f raw.sql <dump>
```

The generated SQL may contain Supabase's internal `SET (pg_attver=...)` setting, which plain PostgreSQL does not recognize. Remove every line containing that text before loading. In Windows PowerShell 5, do **not** use `>` to write the filtered file: its default redirection encoding can produce UTF-16 with a BOM, which can make `psql` fail. Read and write explicitly as UTF-8 without a BOM:

```powershell
$lines = [System.IO.File]::ReadAllLines('raw.sql', [System.Text.Encoding]::UTF8)
$cleanLines = @($lines | Where-Object { $_ -notmatch 'SET \(pg_attver=' })
$utf8NoBom = New-Object System.Text.UTF8Encoding -ArgumentList $false
[System.IO.File]::WriteAllLines('clean.sql', [string[]]$cleanLines, $utf8NoBom)
```

Create a new empty UTF-8 scratch database, then restore and stop on the first SQL error. Replace the placeholder with the name/connection for that local scratch database; do not point this drill at production:

```text
createdb -E UTF8 -T template0 <scratch_db_name>
psql -v ON_ERROR_STOP=1 --dbname=<scratch_database> -f clean.sql
```

Verify the expected public table count, migration markers, and representative row counts:

```sql
SELECT COUNT(*) FROM information_schema.tables
WHERE table_schema='public' AND table_type='BASE TABLE';

SELECT name, applied_at FROM public.schema_migrations ORDER BY name;

SELECT 'users' AS table_name, COUNT(*) FROM public.users
UNION ALL
SELECT 'departments', COUNT(*) FROM public.departments;
```

The 2026-12-08 production-dump drill restored **64 public tables** and verified `schema_migrations`, `users`, and `departments` counts. This procedure restores only `public`; it does not restore Supabase's `auth` schema or Supabase roles. EMS authentication uses its own `public.users` table. As the database grows or the schema changes, repeat the restore drill and update the expected checks.

Both `raw.sql` and `clean.sql` contain password hashes. Keep them outside the repository and delete them after verification (and remove the scratch database when the drill is complete).

## Moving to a VPS (for example Hetzner)

1. Create a Linux server, install Docker Engine and the Compose plugin, and allow inbound SSH, HTTP (80), and HTTPS (443) in the firewall.
2. Point the domain's DNS A/AAAA records to the server, then clone this repository.
3. Copy `.env.example` to `.env` on the server only. Set `NODE_ENV=production`, `TRUST_PROXY=1`, a unique `JWT_SECRET`, the production Supabase connection, and `EMS_IMAGE` to a release-specific image tag. Never commit `.env`.
4. Confirm the production database migrations have been applied and the first owner is provisioned. Do not run the SQLite backup profile for PostgreSQL.
5. Build and start one app replica with `docker compose up -d --build`. The Compose file keeps `/app/uploads` persistent and exposes the app only on loopback.
6. Configure Caddy with [Caddyfile.example](./Caddyfile.example), replacing the placeholder domain. Caddy obtains HTTPS certificates and proxies to `127.0.0.1:3000`.
7. Schedule `pg_dump` from the VPS to encrypted off-host storage; monitor Docker logs with rotation and periodically test a database restore.
8. Smoke-test login, creating a custom field, saving a record with it, employee expiry alerts, the supervisor field, and a clerical PDF download.
9. Keep exactly one app replica while the in-process hourly rules and six-hour expiry timers are enabled. Roll back by setting `EMS_IMAGE` to the previous release tag and running `docker compose up -d` without rebuilding.

For persistent camera-health and Traccar worker setup, see the [VPS worker runbook](./docs/vps-workers-runbook.md).

The repository's Vercel deployment guidance describes a public showcase using a separate staging Supabase project with demo data, not a production database. **Owner-reported deployment status:** free Vercel and Supabase tiers are in use, and the app is also deployed on Docker Engine; no VPS is currently available. This status is owner-reported, not independently verified. **NEEDS DECISION:** confirm the live Vercel role (showcase/deployment preview, staging, or a separately provisioned production target); the repository guidance does not establish which is currently in use.
- Do not rely on the hourly rules or six-hour expiry timers in serverless functions; they are not a durable scheduler.
- Socket.IO is initialized only by the standalone server, not by the Vercel Express export.
- Task-proof files still use local disk and are not durable across serverless instances. Voice notes use the private `ecms-chat-voice` Supabase Storage bucket when `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and the voice-note migration are configured; otherwise they remain unavailable on Vercel.
- Chat image/PDF attachments remain unavailable until a durable attachment backend and the internal scanner service are ready.
- Login rate limiting uses in-memory per-process storage, not a shared store across function instances.

## Vercel

The root `index.js` exports the Express app for Vercel. Use a separate staging Supabase project with demo data for this showcase; never point it at production. Import this repository with the project root set to the repository root; Vercel serves files under `public/` and sends dynamic requests to Express. Configure server-only `JWT_SECRET` (unique, at least 32 characters), `DB_BACKEND=postgres`, and either `DATABASE_URL` or the `SUPABASE_URI_HOST`, `SUPABASE_URI_PORT`, `SUPABASE_URI_DATABASE`, `SUPABASE_URI_USER`, and `SUPABASE_DATABASE_PW` fields. The bundled Supabase CA certificate is used for TLS verification. Private Clerical PDFs and durable voice notes also require server-only `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`; voice notes additionally require `20261213160000_voice_note_storage.sql` to be applied first. Do not set `DB_BACKEND=sqlite` on Vercel.

## What is implemented

| Area | Status |
|---|---|
| Offline field work | Service-worker app shell, IndexedDB queue for task actions and first-party text/voice chat with stable message IDs, read cursors and reconnect backfill; same-tab offline reload shows cached chat read-only, a fresh offline start requires online sign-in, and voice-note audio is not cached for offline playback; private task photo proof (JPEG/PNG/WebP, 2 MB); supervisor task updates are attributed to the acting supervisor |
| Kiosk / ID-card sign-in | Optional 6–8 digit bcrypt PIN, large keypad, Urdu/English UI and QR scan for `EMS:username` IDs; kiosk sessions expire after 8 hours |
| Workforce attendance | Daily clock-in/out (manual, department QR `EMS-ATTEND:<CODE>`, or GPS coordinates), supervisor entry with required note, department-scoped views, Pakistan-local work date, and audited actor attribution |
| Shifts and post roster | Department shifts, daily employee-to-post assignment, overlap-safe unique roster assignment, and roster audit events |
| Leave approvals | Employee requests, pending cancellation, manager approval/rejection with notes, overlap protection, department scope and audit trail |
| Security visitor log | Host approval, rejection reason, gate pass, security check-in/out, department isolation and audit history |
| Login, 7 roles, department-scoped access, audit log | Done |
| Tasks: assign, timer, start / pause / block (reason required) / progress / review / done, event timeline | Done |
| Live dashboard (per employee: current task, progress, running timer, idle alert), employee day timeline | Done |
| Department chat boards: typed messages (task, query, notice, status, suggestion, discussion), notice acknowledgement + "who has seen", message to task, realtime, unread counts and offline-first text/voice sync | Done |
| End-of-Day: planned vs done, per-employee, blockers, overdue, time worked, tomorrow's ranked plan, reassign suggestions, close day and carry forward | Done |
| Custom fields v2 | Task, employee, and register fields; conditional validation, role-filtered values, safe formulas, type-conversion preview, archive/history, English/Urdu metadata; private custom-file uploads and downloads are implemented, while malware scanning remains deferred |
| Custom trades | Multiple employee trade assignments with a primary trade, edit/merge, department-scoped trade summaries and EOD reporting |
| Custom registers | Paginated/searchable records, filters/sorting, saved views, record relations/history, CSV preview/import/export, bulk actions, ten presets, configuration export/import/clone and snapshot restore |
| Clerical Phase F1 | Template library, versioned drafts, browser print-to-PDF upload, review/return/approve/issue lock, private PDF integrity checks, diary/dispatch register; SQLite local storage and private Supabase Storage adapter |
| Accounts Phase F2 | Chart of accounts, balanced double-entry documents, monthly accounting periods, maker-checker approval, immutable posting and reversal journals, trial balance, PKR salary profiles and monthly payroll runs with roster-based absences and manual adjustments |
| 8 departments with starter registers: Clerical, Accounts, Vehicular, Supply, Security, Admin, Technical, **SSR** | Starter (generic registers) |
| SSR: camera wall (snapshot / MJPEG / HLS), manual and optional separate-worker HTTP health checks + offline fault tasks, camera register, searchable extension directory, call log, PBX CDR CSV import & daily call stats, read-only Asterisk/FreePBX AMI channel status, faults | Done locally; scheduled checks need a persistent worker host and AMI needs operator configuration |
| Technical: 20-second cross-department fault tickets (QR asset scan, SLA timers/escalation, live status, 1–5 requester rating with low-rating auto-reopen), preventive maintenance schedules | Done |
| Supply & Store: item master, cross-dept indent → approval → issue, GRN & running stock ledger, low-stock reorder alerts, physical stock-take variance approval | Done |
| Vehicular & Fleet: vehicle registry, document expiry & km service alerts, driver phone GPS; manual and optional separate-worker Traccar sync, trail replay, geofence alerts, trips & fuel, maintenance | Done in code; Traccar env setup and persistent worker hosting are operator tasks |
| Security: visitors with host approval, gate pass and gate check-in/out | Done |
| Security: ordered QR patrol checkpoints, missed-checkpoint alerts and supervisor resolution | Done |
| Security: shift handover (acknowledged), incidents (auto-task), panic broadcast, vehicle/material gate log, keys & equipment register | Done |
| Urdu / English toggle, RTL layout, installable PWA | Standalone manifest, original 192/512 and maskable icons, Apple touch icon, favicon, optional browser install prompt, cached offline app shell (prompt availability is browser-dependent) |

## Pending / Blocked

The current roadmap and deployment status are summarized in [docs/PROMPT.md](./docs/PROMPT.md); configuration names are listed in [docs/environment-variables.md](./docs/environment-variables.md).

**ROADMAP-1 delivered (PR #43–#50):**
- #43 adds the default-off offline PIN policy and server-side device/session metadata foundation; it does not provide offline unlock or enrollment.
- #44 completes the offline PIN threat-model/design document; design completion is not implementation approval.
- #45 completes the OnlyOffice/editor integration design; no editor service is hosted or integrated.
- #46 adds a default-off, mock-only biometric attendance adapter; real hardware and provider decisions remain open.
- #47 adds a default-off, mock-only notification adapter; real delivery and production consent decisions remain open.
- #48 and #49 complete scoring/AI and multi-tenant design proposals only; neither feature is implemented.
- DEPT-MODULES-1 (#50) adds owner-managed module assignment for custom departments with server-side enforcement.
- #51 synchronizes the ROADMAP-2 documentation baseline.
- #52 fixes English/Urdu 380px layout and the Urdu RTL mobile drawer.
- #53 implements offline PIN server-side device enrollment, replacement, listing and revocation; it is not the client vault or offline unlock.
- #54 implements an owner-only custom-field-file orphan DRY-RUN report. It has no delete API or delete UI and redacts auditor access.

**Pending / Blocked (VPS ka intezar; VPS milne par kaam shuru hoga):**
- Chat image/PDF attachments: publication stays fail-closed until durable private storage and the scanner workflow are ready.
- ClamAV-compatible asynchronous scan worker, quarantine, and clean-file release lifecycle.
- Persistent SSR camera-health and Traccar sync workers. Their code and local fake-backed tests are complete; the processes need a persistent host, not Vercel.
- OnlyOffice Document Server hosting. Editor/protocol and license decisions must be settled separately before integration.

**Implemented without VPS:** private custom-field file/photo storage and downloads use the `ecms-field-files` Supabase Storage bucket when configured. Migration `20261214120000_custom_field_files.sql` and bucket `ecms-field-files` are owner-reported as applied in production. The repository does not verify remote Supabase or production state. Files are not malware-scanned and remain internal-use-only until scanning and quarantine are approved. See [Custom Fields](./docs/CUSTOM-FIELDS.md).

**NEEDS DECISION (implementation remains gated):**
- Offline PIN maximum length and clock-drift tolerance/recovery details remain open ([design](./docs/design/offline-login-pin.md), section 13). Seven-day expiry, legacy conversion failure/quota handling, eligible roles, replacement revocation, and fail-closed clock rollback are decided. The client vault/offline unlock is not implemented.
- Custom-field-file orphan cleanup policy: retention age, grace/quarantine period, audit/history protection and manual versus scheduled cleanup.
- Fault Tickets visibility: keep the broad current visibility or restrict it to department roles/reporting relationships.
- OnlyOffice/Collabora editor protocol and license, canonical editable format, and spreadsheet integration ([design](./docs/onlyoffice-design.md)).
- Real biometric hardware/provider protocol; SMS/WhatsApp provider, production consent capture, notification triggers and worker model ([mock adapter guides](./docs/biometric-adapter.md), [notifications](./docs/notification-adapter.md)).
- Employee scoring rules and AI provider/data policy ([design](./docs/scoring-ai-design.md)); multi-tenant isolation, roles and white-label approach ([design](./docs/multitenant-design.md)).
- Live Vercel role: choose whether it remains a public showcase/deployment preview, a staging environment, or a separately provisioned production target.

**ROADMAP-2 delivered status:** English/Urdu and 380px layout reconciliation (#52), server-side offline PIN device/session management (#53), and the field-file orphan DRY-RUN report (#54) are merged. The offline PIN client vault/offline unlock, orphan deletion and all provider/tenant features remain unimplemented. No decision-pending feature is implicitly approved.

The offline PIN client-vault design and threat-test plan are documented in [the offline device PIN design](./docs/design/offline-login-pin.md). They require separate implementation approval; no vault code or migration is included.

**ROADMAP-2 manual post-deploy checks — pending:**
- Urdu mobile drawer open/close and 380px layout.
- Offline PIN policy remains OFF before enrollment is rolled out.
- Field-file orphan report is owner-only and auditor-redacted.
- Voice-note private playback and custom-field file upload/download.

## Structure

```
server/
  index.js        Express app + static hosting + auto seed
  db.js           SQLite schema (portable SQL)
  auth.js         JWT, roles, department permission helpers
  realtime.js     Socket.IO rooms per department
  custom.js       custom-field validation and role rules
  formula.js      safe calculated-field parser/evaluator
  migrate.js      numbered SQLite schema upgrades and pre-rebuild backups
  config-history.js configuration snapshots and restore
  time.js         local-day helpers (reports)
  seed.js         demo data (departments, SSR, registers, tasks)
  routes/         org, custom, custom-v2, tasks, chat, clerical, accounts, reports
public/           index.html, app.js (all views), style.css, manifest.json, icons/
scripts/smoke-test.js
docs/PROMPT.md    master prompt for an AI coding agent
docs/             roadmap, feature guides, and [custom-fields reference](docs/CUSTOM-FIELDS.md)
```

## Design rules to keep

1. Every task status or progress change is an **event row**; dashboard, timeline, EOD and audit are views over events.
2. Department behaviour is **configuration first** (fields, trades, registers) and code second.
3. Tracking is **task-based and transparent**. No screenshots, no keystroke logging.
4. Always check department scope on the server (`canAccessDept`, `canManageDept`), never only in the UI.
