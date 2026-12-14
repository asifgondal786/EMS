# MASTER PROMPT - ECMS (give this whole file to an AI coding agent, e.g. Claude Code)

## 0. Role and goal
You are a senior full-stack engineer. Continue building **ECMS - Enterprise Command & Management System (General Workforce Edition)**.
A working MVP already exists in this repository (Node.js + Express + SQLite + Socket.IO + vanilla JS client). Read `README.md`,
then `server/` and `public/app.js`, run `npm install && npm test` and confirm all tests pass **before changing anything**.
Work in small phases, keep tests green, and commit after each phase. Do not rewrite what works.

## 1. Product vision (never lose this)
An organization must see **who is doing what right now**, what was assigned, how far it is completed, and at the end of the day use
completed + pending work to plan tomorrow. Every department also has its own WhatsApp-style chat board and its own workflow tools.
This is a **general** employee management system (no military sector). Tracking is **task-based and transparent**: employees update
task status; the system records timestamped events and light presence. Never add screenshot capture or keystroke logging.

## 2. Users and roles
owner, head (department head), supervisor, staff (office), field (labour, gardener, sentry, driver, technician), auditor (read-only), itadmin.
Rules: owner sees all departments; others only their own; field workers see only their own tasks; only supervisor/head/owner assign work
to others, post notices, close the day, delete records; only head/owner/itadmin configure fields, trades, registers.
Always enforce on the server.

## 3. Departments (8)
Clerical & Office, Accounts & Billing, Vehicular & Transport, Supply/Store/Logistics, Security, Administration & Support Workforce
(sentries, labourers, gardeners, housekeeping), Technical (fault tickets with live status and requester feedback), **SSR (Camera + Telephone Exchange)**.
Each has: chat board, task engine, registers (record types) and custom fields/trades.

## 4. Existing architecture (keep these conventions)
- `server/db.js` schema; all timestamps stored as UTC ISO strings; "a day" uses `server/time.js` (TZ_OFFSET_MIN, default Pakistan UTC+5).
- Event sourcing for work: `task_events` row for every change; reports derive from events.
- Custom layer: `field_defs` (scope task|record|employee), `record_types`, `records(data JSON)`, `trades`. Validation in `server/custom.js`.
- Custom Fields/Register Engine v2: numbered SQLite upgrades in `server/migrate.js`; additive PostgreSQL schema/migration; safe formulas, conditional/role-based fields, paginated searchable records, saved views, snapshots, rules, presets, CSV and multi-trade assignment. See `docs/CUSTOM-FIELDS.md`. The PostgreSQL migration is repository-only until separately applied.
- Realtime: Socket.IO rooms `dept:<id>`; emit `task:update`, `live:update`, `message:new`, `notice:ack`, `record:change`.
- Client: one `public/app.js`, views in the `views` object, `api()` helper, `modal()`, `fieldInput()/readFields()` for dynamic forms.
- Add features as modules under `server/routes/`; add tests to `scripts/smoke-test.js` for every endpoint.

## 5. Build order (each phase must end with working UI + tests)
**Phase A - Hardening (first):** rate limit and helmet; password change; refresh of expired sessions; input length limits; central error handler;
per-route permission tests; backups script for `data/ecms.db`; `.env` support; Dockerfile + docker-compose.
**Phase B - Mobile/field UX:** service worker + offline queue for status updates and messages (IndexedDB, replay on reconnect); kiosk mode
(QR / ID-card login with PIN, big icon UI, Urdu labels); photo proof upload (multer, store in `uploads/`, limit size, serve with auth);
voice notes in chat (MediaRecorder); supervisor "update on behalf of worker".
**Phase C - Workforce & Security:** attendance (QR/GPS/supervisor entry), shifts, leave with approval chain, roster by post; Security module:
visitor entry/exit with host approval and gate pass; ordered patrol checkpoints with QR scan sequence and missed-checkpoint alerts; shift handover (must be acknowledged), incident -> auto task, panic broadcast.
**Phase D - Technical + SSR (core workflows implemented):** ticket SLA timers and escalation; requester live status and rating; preventive-maintenance schedules (auto-create tasks);
SSR: Camera Wall snapshots/MJPEG and browser-native HLS, manual health checks and optional scheduled checks, offline fault tasks, extension directory, CDR import and AMI status. HLS.js-based cross-browser playback, PTZ/preset links, and historical snapshot browsing are not implemented.
Scheduled SSR health checks still need a persistent worker host; AMI live status needs operator configuration and a reachable PBX. See [Phase D guide](./phase-d-tech-ssr.md) and [worker runbook](./vps-workers-runbook.md).
**Phase E - Supply & Vehicular (code complete):** item master, indent -> approval -> issue, GRN, stock ledger with running balance, reorder alerts, stock-take;
vehicles: Traccar integration (device positions -> in-app SVG position/geofence/trail view with OpenStreetMap links, trail replay, geofence alerts), trips, fuel, maintenance by km, document expiry alerts. The current view does not use Leaflet.
The Traccar integration and worker are implemented and tested with a fake loopback service; real configuration and persistent hosting remain operator tasks. See [Phase E guide](./phase-e-supply-vehicular.md).
**Phase F - Clerical & Accounts (core complete):** F1 provides a template library with placeholders, versioned draft -> review -> approve -> issue documents with locked PDFs, and a diary/dispatch register. F2 provides the Accounts chart, balanced double-entry documents, monthly periods, maker-checker approval, immutable posting and reversals, trial balance, and monthly salary payroll with roster-based absences and manual adjustments. Remaining work: OnlyOffice/Collabora editing and richer document/spreadsheet integration.
**Phase G - Intelligence & scale:** performance score from task data (timeliness, rework) visible to the employee; AI daily summary (LLM API) in Urdu/English;
WhatsApp Business / SMS notices; multi-tenant organizations; feature flags per organization; white-label. SQLite and PostgreSQL backends and migration tests already exist; the old SQLite-to-PostgreSQL migration item is complete and should not be treated as unimplemented.
The scoring/AI portion has a design-only proposal in [docs/scoring-ai-design.md](./scoring-ai-design.md); it does not authorize scoring code or external model calls.
The multi-tenant/white-label portion has a design-only proposal in [docs/multitenant-design.md](./multitenant-design.md); it does not authorize tenant onboarding, schema changes, or deployment.

## Current roadmap status (2026-12-13)

- Phases A–C: implemented.
- Phase D: application code and local tests complete; persistent worker hosting and live AMI configuration remain operator tasks.
- Phase E: application code and local tests complete; live Traccar configuration and persistent worker hosting remain operator tasks.
- Phase F: core Clerical and Accounts workflows complete; richer document/spreadsheet editor integration remains.
- Phase G: scoring, AI summaries, external notifications, multi-tenant organizations and white-label remain planned.
- Chat voice-note storage, department module flags/lifecycle, and Urdu custom-field labels are merged. Chat image/PDF publication and its asynchronous scanner remain blocked on durable storage and a VPS scanner.
- Custom-field file/photo uploads, offline PIN implementation, biometric adapter, and the Phase G design decisions are tracked separately in the Pending / Blocked roadmap.

For operator configuration, production rollout status, and environment-variable names, see [README.md](../README.md), [environment variables](./environment-variables.md), and the [VPS worker runbook](./vps-workers-runbook.md).

## 6. Non-functional requirements
Security: bcrypt, JWT in header, server-side authorization on every route, audit log for mutations, no secrets in repo, `JWT_SECRET` required in production.
Reliability: transactions for multi-row changes, daily backup, idempotent seed. Performance: indexes on tasks/events; paginate lists over 500 rows.
Usability: works on a low-end Android phone, Urdu + English with RTL, large touch targets for field workers, loads in under 3 s on 3G for the My Day screen.
Privacy: show employees exactly what is recorded about them; keep tracking policy text editable by the owner.

## 7. Definition of done (every phase)
1. `npm test` green with new tests. 2. UI reachable from the menu and usable on a 380 px wide screen. 3. Permissions verified for owner, head, supervisor, staff, field, auditor.
4. README updated. 5. A short demo script in `docs/` describing how to try the feature with the seeded users.

## 8. Behaviour rules for you (the agent)
Ask before destructive migrations. Prefer configuration (custom fields/registers) to hard-coded department logic. Prefer embedding proven open-source tools (OnlyOffice, Traccar,
Univer, hls.js, Leaflet) over building clones. Deliver **complete files**, not partial patches. State assumptions in the PR/commit message. If a requirement is ambiguous, choose the simplest option, document it, continue.
