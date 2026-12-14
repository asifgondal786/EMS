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

## Current roadmap status (2026-12-14)

- Phases A–C are implemented. Phase D camera-health and Phase E Traccar code and local fake-backed tests are complete; persistent workers need a VPS, and live AMI/Traccar configuration remains an operator task.
- Phase F core Clerical and Accounts workflows are complete. PR #45 completed the OnlyOffice/editor design only; an editor integration and its persistent Document Server remain unimplemented.
- PRs #43–#54 are merged: offline PIN policy foundation (#43), offline PIN design (#44), OnlyOffice design (#45), mock-only biometric adapter (#46), mock-only notification adapter (#47), scoring/AI design (#48), multi-tenant design (#49), DEPT-MODULES-1 custom-department module assignment (#50), roadmap synchronization (#51), Urdu/380px layout fixes (#52), offline PIN server device management (#53), and the field-file orphan DRY-RUN report (#54).
- The PR #43 policy/schema foundation is default-off and server-only. PR #53 adds server-side enrollment/replacement/revoke/session binding but not the client vault or offline unlock.
- The mock biometric and notification adapters are implemented and default-off; real hardware/provider integrations, production consent capture, notification triggers, and worker policy are not approved.
- Scoring/AI and multi-tenant design documents are complete; scoring rules, model/data policy, tenant isolation, roles, and white-label choices remain decisions, not implementation authorization.
- Chat voice-note storage, department module flags/lifecycle, Urdu custom-field labels, private custom-field file storage, and the mock adapter foundations are merged. Chat image/PDF publication remains fail-closed.

## ROADMAP-2 status and remaining work

ROADMAP-2 delivered documentation synchronization, the English/Urdu 380px layout audit, server-side offline-PIN device/session management, and a read-only custom-field-file orphan report. The orphan report never deletes files or reveals storage keys. Client vault/offline unlock and orphan cleanup are still unimplemented.

The offline PIN client-vault design, state machine, threat matrix and threat-test plan are complete in [offline-login-pin.md](./design/offline-login-pin.md). Implementation is not approved and no vault code or migration is included.

**Owner-reported deployment status:** free Vercel and Supabase tiers are in use; the app is also deployed on Docker Engine; no VPS is currently available. This is not independently verified. The live Vercel role remains a decision.

### Pending / Blocked — wait for a VPS

Do not implement these until a VPS is available; then begin the corresponding hosting/worker work:

- Chat image/PDF attachments: durable private storage, controlled upload/publication, and the scanner workflow.
- ClamAV-compatible scan worker, quarantine, and clean-file release lifecycle.
- Persistent SSR camera-health and Traccar sync workers.
- OnlyOffice Document Server hosting (after the editor/protocol decision).

### NEEDS DECISION — not approved for implementation

- Offline PIN maximum length and clock-drift tolerance/recovery details (see section 13 of the [offline PIN design](./design/offline-login-pin.md)); seven-day expiry, legacy conversion failure/quota handling, and sixth-attempt wipe behavior are decided.
- Orphan cleanup policy: retention age, grace/quarantine period, audit/history protection, and manual versus scheduled cleanup.
- Fault Tickets visibility: retain broad access or apply department/reporting restrictions.
- OnlyOffice/Collabora protocol and license, canonical format, and spreadsheet integration.
- Real biometric hardware/provider protocol; notification provider, production consent capture, event triggers, and worker model.
- Employee scoring rules, AI provider/data policy, and multi-tenant isolation, role, and white-label architecture.
- Live Vercel role: public showcase/deployment preview, staging, or separately provisioned production target.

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
