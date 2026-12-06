# AGENTS.md — ECMS / EMS Hybrid Complexity & Quota-Saving Protocol

This file governs how AI coding agents work in **ECMS (Enterprise Command & Management System — General Workforce Edition)**. Follow the 3-tier protocol below on every request to minimize token/quota usage while keeping the codebase secure, portable, and test-verified.

---

## 1. Codebase Stack & Layout (Read Before Acting)

- **Runtime:** Node.js `22.x` (`package.json`), CommonJS, Express `4.21`, Socket.IO `4.8`. **No TypeScript, no bundler, no linter script.**
- **Entrypoints:**
  - Local / Docker: `server/index.js` (`npm start`)
  - Vercel serverless: `index.js` -> exports `server/index.js` (`app`)
- **Dual Database Layer (Must Stay in Sync):**
  - **PostgreSQL / Supabase (default):** `server/pg-db.js`, `server/pg-config.js`, `supabase/schema.sql`, `supabase/migrations/*.sql`. Production/Postgres refuses demo seeding; RLS is enabled on `public.*` tables.
  - **SQLite (local fallback & tests):** `server/db.js` (`better-sqlite3`, auto-used when `DB_BACKEND=sqlite` or `DB_FILE=:memory:` without `DATABASE_URL`). Demo seed: `server/seed.js`.
  - **Portable SQL rule:** Route SQL uses `?` placeholders (rewritten to `$1, $2...` by `pg-db.js`), `COALESCE`/`IFNULL`, and `db.transaction(async () => ...)`.
- **Auth & Security:** `server/auth.js` (15m JWT access token + 7d rotating `HttpOnly` refresh cookie in `auth_sessions`, 8h kiosk PIN sessions), `server/idempotency.js` (`mutation_receipts`), `server/async-router.js`, `helmet` CSP, `express-rate-limit` on `/api/auth/login`.
- **Backend Routes (`server/routes/`):**
  `org.js`, `custom.js`, `tasks.js`, `task-proof.js`, `chat.js`, `voice-notes.js`, `attendance.js`, `workforce.js`, `security.js`, `patrol.js`, `reports.js`.
- **Frontend (`public/`):**
  Plain vanilla JS PWA in `public/app.js` (~1,080 lines, views on `views.*`, `api()`, `guard()`, `modal()`, `esc()`, `I18N`), `public/style.css` (160 lines), `public/index.html`, `public/offline-store.js` (IndexedDB outbox), `public/sw.js` (app shell cache), `public/manifest.json`.
  Note: On Vercel (no Socket.IO), `public/app.js` falls back to 10s polling.
- **Verification Command:** `npm test` runs `node scripts/smoke-test.js` (47+ end-to-end assertions on SQLite `:memory:`). Syntax check: `node --check <file>`.

---

## 2. Non-Negotiable Project Guardrails

1. **Server-side authorization always:** Enforce `canAccessDept`, `canManageDept`, `canConfigureDept`, `seesAllDepts`, and `req.user.role` checks on every route — never rely on UI hiding alone. Auditors are strictly read-only.
2. **Event sourcing & audit trail:** Task mutations write `task_events`; sensitive mutations write `audit(userId, action, entity, entityId, detail)`.
3. **Transparent tracking only:** Never add screenshot capture, keystroke logging, or covert tracking.
4. **Configuration first:** Prefer department `trades`, `field_defs`, and `record_types` (`server/routes/custom.js`) before hard-coding department-specific tables.
5. **No secrets in client or git:** Keep DB credentials and `JWT_SECRET` server-only.

---

## 3. 3-Tier Hybrid Complexity & Quota-Saving Protocol

Classify every user request into **Tier 1**, **Tier 2**, or **Tier 3** before reading files or calling tools. When in doubt between Tier 2 and Tier 3, treat it as **Tier 3**.

### Tier 1 — Minor Edits & UI Tweaks (Fast / Low-Quota)
**Applies to:**
- CSS adjustments (`public/style.css`)
- Copy, Urdu/English `I18N` labels, HTML/layout tweaks (`public/index.html`, `public/app.js`)
- Small single-function UI fixes, button/badge tweaks, `README.md` or `docs/*.md` edits

**Execution Rules:**
1. Search with targeted `rg`/`Select-String` if line numbers aren't known; read only the exact ~30–80 line slice needed.
2. Make direct, minimal edits with `edit_file`.
3. **No** multi-step exploration loops, **no** subagents, **no** browser subagent launches unless explicitly requested by the user.
4. **Verification:** Run `node --check public/app.js` (or skip commands entirely for CSS/docs-only edits). Do not run full `npm test` for pure styling/copy changes unless asked.
5. **Response:** Brief 1–3 sentence confirmation with clickable file links.

---

### Tier 2 — Standard Features & API Connections (Scoped / Balanced)
**Applies to:**
- Adding or updating an endpoint inside an existing `server/routes/*.js` module (without schema changes)
- Wiring a frontend view/modal/form in `public/app.js` to existing or new endpoints
- Adding offline-queue support (`{ queueable: true }` + `idempotent(...)`), Socket.IO events (`emitDept`), or custom register logic
- Extending `scripts/smoke-test.js` for new/updated endpoints

**Execution Rules:**
1. Read **only** the relevant route file, the matching view/helper lines in `public/app.js` (using `StartLine`/`EndLine`), and the relevant section of `scripts/smoke-test.js`. Do not re-read unrelated modules.
2. Follow existing codebase conventions: `asyncRouter()`, `esc()` for all dynamic HTML, `guard()` around UI handlers, server-side permission checks, `audit()`, and `emitDept()`.
3. **Verification:** Run `node --check` on modified JS files and run `npm test` once after edits. Fix any failure cleanly and stop once green.
4. **Response:** Concise summary of changes, exact permissions enforced, and `npm test` result.

---

### Tier 3 — Architecture, Schema, Auth & Complex Debugging (Pause & Plan First)
**Applies to:**
- Any database schema change (`server/db.js`, `supabase/schema.sql`, `supabase/migrations/*.sql`, `server/pg-db.js` `idTables`)
- Authentication, session/refresh cookies, kiosk PIN, rate limiting, CSP/Helmet, or RLS changes (`server/auth.js`, `server/routes/org.js`, `server/index.js`)
- Offline idempotency / transaction locking (`server/idempotency.js`, `public/offline-store.js`, `public/sw.js`) or Socket.IO architecture (`server/realtime.js`)
- Multi-file Phase C–G modules (e.g., Security Shift Handover, Incidents -> Auto-Task, Panic Broadcast, Technical SLA/PM, SSR stream health/PBX, Supply/Vehicular/Traccar, OnlyOffice/Accounts)
- Cross-cutting or elusive bugs (race conditions, Postgres vs SQLite parity bugs, production/Vercel deployment failures)

**Execution Rules (MANDATORY PAUSE):**
1. **Do NOT edit any code or migration files yet.** Inspect only the minimal files needed to understand the design.
2. **Pause in Planning Mode** and present a short, structured plan covering:
   - Tables / migrations needed (both SQLite `server/db.js` and Postgres `supabase/schema.sql` + `supabase/migrations/` with RLS)
   - API endpoints, role/department permissions, and realtime/audit events
   - UI view/menu changes (`public/app.js`, English/Urdu labels, 380px mobile check)
   - Smoke test additions (`scripts/smoke-test.js`)
3. **Ask the user for confirmation** before writing code.
4. **Explicitly remind the user to switch the model dropdown to a Pro / Thinking model** before proceeding with execution (if they are currently on a fast/lightweight model).
5. Once confirmed, implement cleanly, run `npm test` + `node --check`, update `docs/` and `README.md`, and report verified results.
