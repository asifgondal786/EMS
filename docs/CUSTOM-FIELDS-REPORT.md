# Custom Fields v2 Verification Report

## Acceptance checklist

| # | Acceptance item (verbatim) | Status | Evidence |
|---|---|---|---|
| 1 | npm test green with all new tests; clean start and start on an older seeded database both work. | **PASS** | `npm test` passed with the rendered-DOM label audit, `Supabase isolation probe: SUPABASE_URL=https://guard.invalid; no network request attempted`, and the SQLite smoke suite. Named checks include `start` and `custom-field migrations upgrade a legacy seeded database idempotently without losing records`. `npm run test:pg` also passed against throwaway loopback PostgreSQL 17. |
| 2 | A head creates a Tradesman Job Card register from a preset in under 5 minutes, adds a calculated amount = hours * rate, a conditional field "Reason for delay" shown only when status is Delayed, and a rule that creates a task when a job stays Open for 3 days. | **PASS** | `node scripts/measure.js` timed applying the preset, verifying `amount = hours*rate` and the Delayed-only required field, changing the preset rule to `status_for` Open/3 days, and verifying it: **80.62 ms** on the final run (< 5 minutes). `status-duration rules use an injected clock and create one task on re-run` verifies exactly one follow-up task at three days and no duplicate on re-run. Earlier UI verification confirmed the conditional field behavior. |
| 3 | Renaming a field label or an option never loses or hides existing data; archiving a field is reversible; type change shows a conversion report first. | **NOT COVERED** | `field type conversion preview rejects incompatible data and preserves values` verifies conversion preview/rejection and value preservation. Label/option rename preservation and reversible archive behavior are **NOT COVERED**. |
| 4 | Employee custom fields (for example licence expiry) are stored, editable and trigger an expiry alert. | **PASS** | `field type conversion preview rejects incompatible data and preserves values` verifies employee custom-data write/read; `employee expiry badges honor field visibility and expose expiring/expired states; alerts fire once per threshold and expiry list is head-only` verifies `Expired`/`Expiring soon` badges, role-based field filtering, alert thresholds, and head-only API access. `employee expiry badges respect employee-field view permission` verifies the rendered employee row shows only badges for fields visible to the viewer. |
| 5 | A register with 5,000 records paginates, searches and filters quickly; saved views and Kanban by status work. | **PASS** | `node scripts/measure.js` seeded exactly 5,000 records in local in-memory SQLite, then measured one warm-up plus five requests per operation (median): list **17.13 ms**, search **14.16 ms**, filter **17.65 ms** on the final run. Filter is under the 500 ms threshold. `register presets, conditional fields, scheduled rule idempotency, CSV round-trip, saved views and schema restore` covers saved views; [register board screenshots](./screenshots/register-board-mobile-390.png) show Kanban status columns and an Open card. These timings are local in-memory SQLite measurements, not staging or PostgreSQL benchmarks. |
| 6 | Excel/CSV import validates, previews errors and imports only valid rows; export respects permissions. | **NOT COVERED** | `register presets, conditional fields, scheduled rule idempotency, CSV round-trip, saved views and schema restore` verifies valid CSV preview/apply and export round-trip. Invalid-row preview/import behavior and export-permission enforcement are **NOT COVERED**. The [mobile import-wizard screenshot](./screenshots/import-wizard-mobile-390.png) is visual evidence only; no file was submitted. Excel is an accepted deviation; CSV is supported. |
| 7 | Field-level permissions are enforced by the API for owner, head, supervisor, staff, field, auditor. | **NOT COVERED** | `task custom field role filtering across API and realtime payloads` verifies field filtering/editing for a subset of roles. The full owner/head/supervisor/staff/field/auditor matrix is **NOT COVERED**. |
| 8 | Every configuration change is audited, snapshot-versioned and restorable. | **NOT COVERED** | `register presets, conditional fields, scheduled rule idempotency, CSV round-trip, saved views and schema restore` verifies selected rule/field snapshot restoration. Coverage of every configuration mutation is **NOT COVERED**. |
| 9 | No external service, secret or deployment step was needed or performed. | **NOT COVERED** | This follow-up made no Supabase, deployment, or push calls; the no-network guard test passed with `SUPABASE_URL=https://guard.invalid`. `scripts/measure.js` clears `SUPABASE_*`, removes `DATABASE_URL`, forces SQLite `:memory:`, and uses loopback HTTP. Playwright was installed from the npm registry for the requested dev-only audit. An earlier PostgreSQL attempt, before the guard, may have contacted Supabase Storage; that remains unconfirmed, so the original “no external service” item cannot be certified. |

Accepted deviations: CSV instead of `.xlsx`; file/photo fields remain unsupported until secure upload exists.

## Screenshot evidence

Desktop captures are from a fresh headless Chromium process at **1360×800**. The mobile captures were retaken with `isMobile: true`, viewport **390×844**, and device scale factor **2**; every mobile PNG was checked to be **780×1688** pixels.

| View | Desktop | Mobile |
|---|---|---|
| Setup | [setup-desktop-1360.png](./screenshots/setup-desktop-1360.png) | [setup-mobile-390.png](./screenshots/setup-mobile-390.png) |
| Field editor | [field-editor-desktop-1360.png](./screenshots/field-editor-desktop-1360.png) | [field-editor-mobile-390.png](./screenshots/field-editor-mobile-390.png) |
| Tradesman Job Card preset | [tradesman-job-card-preset-desktop-1360.png](./screenshots/tradesman-job-card-preset-desktop-1360.png) | [tradesman-job-card-preset-mobile-390.png](./screenshots/tradesman-job-card-preset-mobile-390.png) |
| Rule builder | [rule-builder-desktop-1360.png](./screenshots/rule-builder-desktop-1360.png) | [rule-builder-mobile-390.png](./screenshots/rule-builder-mobile-390.png) |
| Register list with saved view | [register-list-saved-view-desktop-1360.png](./screenshots/register-list-saved-view-desktop-1360.png) (board mode) | [register-list-saved-view-mobile-390.png](./screenshots/register-list-saved-view-mobile-390.png) |
| Register board | [register-list-saved-view-desktop-1360.png](./screenshots/register-list-saved-view-desktop-1360.png) | [register-board-mobile-390.png](./screenshots/register-board-mobile-390.png) |
| Record form | [record-page-desktop-1360.png](./screenshots/record-page-desktop-1360.png) | [record-page-mobile-390.png](./screenshots/record-page-mobile-390.png) |
| Import wizard | [import-wizard-desktop-1360.png](./screenshots/import-wizard-desktop-1360.png) | [import-wizard-mobile-390.png](./screenshots/import-wizard-mobile-390.png) |

The rule-builder screenshots show an Open-status, three-day follow-up task configuration. They do not prove a wall-clock three-day run; the injected-clock smoke test covers that scheduler behavior.

## Verification details and limits

- SQLite: `npm test` passed after the implementation changes.
- Local PostgreSQL: the full smoke suite passed against a throwaway loopback-only PostgreSQL 17 instance; the instance was stopped and temporary data removed.
- JavaScript syntax checks passed for the modified JavaScript files.
- The shared record form check found 10/10 labels associated with controls. The Clerical document form check found 8/8 labels linked to unique matching IDs; the Setup field forms found 5/5 labels linked to unique matching IDs.
- `npm test` runs `scripts/label-audit.js`, which passed the rendered-DOM label checks on login, Setup, field editor, rule builder, register list, record form, import wizard, saved-view modal, and Clerical document form. Mobile screenshot capture also passed the 780×1688 PNG dimension check.
- `node scripts/measure.js` ran clean with Node v24.18.0, SQLite `:memory:`, and loopback HTTP. The final run seeded 5,000 records in 144.31 ms, measured setup at 80.62 ms, and list/search/filter medians at 17.13/14.16/17.65 ms. Each request measurement used one warm-up and five samples. These are local in-memory SQLite values, not staging or PostgreSQL benchmarks.
- The PostgreSQL fixture uses a local `storage` schema stub; it does not test Supabase Storage policies.
- The screenshot sample record and saved view were created only in the in-memory local demo database. The older desktop import-wizard capture has a selected temporary CSV file that was not submitted; the retaken mobile screenshot has no file selected.

The earlier failed PostgreSQL attempt's possible Supabase Storage request is unconfirmed. The final PostgreSQL run used the local-only storage guard. No remote migration, push, or deployment occurred.

The prior follow-up items 1–5 and this final follow-up items 1–3 are separate local commits on `feature/custom-fields-v2`. None have been pushed; no deployment or remote migration was performed.

## Follow-up pass — item 3 read-only findings

These answers describe the harness and implementation before follow-up item 2 changed the smoke-test startup.

a. **Could a plain SQLite `npm test` with the repository `.env` reach Supabase Storage or REST?** No, in the exercised SQLite smoke-test paths. The storage adapter selects local filesystem storage whenever the database dialect is SQLite, before checking Supabase configuration ([`private-document-storage.js`](../server/private-document-storage.js#L10-L14), [`private-document-storage.js`](../server/private-document-storage.js#L44-L51)). The SQLite smoke suite exercises clerical PDF upload/download, which therefore uses the local temp directory ([`smoke-test.js`](../scripts/smoke-test.js#L826-L860)). Before follow-up item 2, the harness did retain `SUPABASE_*` environment values; the SQLite adapter did not use them for these paths.

b. **Are an “Expiring soon”/“Expired” badge on the employee record and the head-only department “Expiring soon” list implemented? Which test covers them?** The badge was not present during the prior read-only pass. It is now shown on employee rows in Setup as `Expired` or `Expiring soon`; the badge endpoint filters employee date fields through `fieldCanView` and returns status/label only, not the date ([`app.js`](../public/app.js#L2364-L2448), [`employee-expiry.js`](../server/employee-expiry.js#L83-L92), [`employee-expiry.js`](../server/routes/employee-expiry.js#L7-L16)). `employee expiry badges honor field visibility and expose expiring/expired states; alerts fire once per threshold and expiry list is head-only` covers API status and permission behavior; `employee expiry badges respect employee-field view permission` verifies the rendered employee row hides a head-only field from an owner. The department expiry list remains head-only and its API behavior is covered by the same smoke test.

c. **Which test proves the rule builder creates exactly one task for a job Open for 3 days, then none on re-run, using an injectable clock?** `status-duration rules use an injected clock and create one task on re-run`. It checks no match just before three days, one match at three days, one matching task, and the task count remains one after re-running the rule.

## Read-only findings

### A1. Employee-record expiry badges
- API test: `employee expiry badges honor field visibility and expose expiring/expired states; alerts fire once per threshold and expiry list is head-only` in [`scripts/smoke-test.js`](../scripts/smoke-test.js#L206-L242).
- Rendered-UI test: `employee expiry badges respect employee-field view permission` in [`scripts/label-audit.js`](../scripts/label-audit.js#L210-L256).
- Hidden-view test: covered for both API and rendered UI. The API test gives a supervisor a visible field and a head-only field, then asserts the head-only field is absent. The rendered test gives the owner a head-only field and asserts it is absent from the employee row.
- Badge/API date disclosure: [`getDepartmentExpiryBadges`](../server/employee-expiry.js#L83-L92) first applies `fieldCanView`, then maps only `employee_id`, `field_label`, and `status`; [`/employee-expiry/badges`](../server/routes/employee-expiry.js#L7-L13) never serializes `expiry_date`. An API response for a viewer lacking field permission cannot contain that field or its expiry date.

### A1b. Head-only department expiry list
- Implemented in [`GET /employee-expiry`](../server/routes/employee-expiry.js#L15-L22), which requires `role === 'head'`, same-department access, and [`getDepartmentExpiryRows`](../server/employee-expiry.js#L54-L81), which applies `fieldCanView` before returning fields.
- Covered by the test `employee expiry badges honor field visibility and expose expiring/expired states; alerts fire once per threshold and expiry list is head-only` in [`scripts/smoke-test.js`](../scripts/smoke-test.js#L199-L242): it asserts the head receives the list and supervisor/auditor calls return 403.

### A2. Rendered-DOM label audit screens
- Included before login: `login` in [`scripts/label-audit.js`](../scripts/label-audit.js#L130-L134).
- Included after login: `Setup`, `field editor`, `rule builder`, `register list`, `record form`, `saved-view modal`, `register board`, `import wizard`, and `clerical document form` in [`scripts/label-audit.js`](../scripts/label-audit.js#L140-L275).
- Missing: no separate `Tradesman Job Card preset` audit name is used; the preset is applied and captured but not passed to `auditPage`. Every explicitly requested mandatory screen is otherwise included.

### A3. Injected-clock rule test
- Exact test: `status-duration rules use an injected clock and create one task on re-run` in [`scripts/smoke-test.js`](../scripts/smoke-test.js#L313-L349).
- The injected clock is passed directly to `runDateRule` at [`scripts/smoke-test.js`](../scripts/smoke-test.js#L333-L341): two days returns `matched: 0`, three days returns `matched: 1`, and a second three-day run still leaves one task.

### A4. Commit cf8b8d7
- `public/app.js` changed one record-selection checkbox in [`public/app.js`](../public/app.js#L1303): it now has a dynamic `aria-label="Select <record title/id>"` instead of an unlabeled checkbox.
- `scripts/label-audit.js` added `--screenshots` mode, mobile 390x844/deviceScaleFactor 2 configuration, PNG 780x1688 validation, screenshot capture helpers, and the register-board and import-wizard/record-view capture flow.
- No CSS file and no other UI file was changed. The commit also added screenshot artifacts.

### A5. Mobile screenshot integrity
The real PNG dimensions are 780x1688 for every file below. The duplicate field-editor/preset pair was retaken and now has different hashes.

| File | Bytes | SHA-256 | Pixels |
|---|---:|---|---|
| `field-editor-mobile-390.png` | 100352 | `930f32b4484f57909258ab3862f5c1ebbba7f25e25830f6ffd6d15931b748b0e` | 780x1688 |
| `import-wizard-mobile-390.png` | 77214 | `12f26377388a2eef41eff772424ca26bff5bf86b61173430a045ad32b3f99b1f` | 780x1688 |
| `record-page-mobile-390.png` | 44536 | `15e68dd5c0488641ebf31492bc30f932af5292f116d64e3cd4c8b7ba1dc78b13` | 780x1688 |
| `register-board-mobile-390.png` | 86227 | `827d84418cf9c424ecd44bb18293b34d56bcfe6b8cfe116c902ef1db075a5d3c` | 780x1688 |
| `register-list-saved-view-mobile-390.png` | 74306 | `776d4033f1367f1dad2dda14369607ded3467bf9d521f3d438700f926a3876bc` | 780x1688 |
| `rule-builder-mobile-390.png` | 84178 | `e249ff87c80639827aca953de8595046d8e9b083783343d7e38d73549bd06bb3` | 780x1688 |
| `setup-mobile-390.png` | 134579 | `402d3835d8cf7a1eb0e384f928756f738965e2a23cf2f39000296ea2e17f19ff` | 780x1688 |
| `tradesman-job-card-preset-mobile-390.png` | 109842 | `c991fb84014f6c27a8f020ff7829d0097740366f7fe5b882ac80a967700c6fcf` | 780x1688 |

The setup hash is corrected below as the exact computed SHA-256 from the final pass. No two current mobile PNG hashes are identical. The retaken field-editor and preset screenshots show different scroll positions/content.

### A6. Supabase isolation
- Before commit 77ab40f, a plain SQLite `npm test` could not be proven to use Supabase REST/Storage. [`server/private-document-storage.js`](../server/private-document-storage.js#L28-L51) reads `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` and constructs remote Storage URLs/fetches, but [`server/private-document-storage.js`](../server/private-document-storage.js#L10-L17) selects local filesystem storage for SQLite and loopback-PG smoke storage instead. Before the guard, smoke test forced `DB_FILE=:memory:` and `DB_BACKEND=sqlite` in [`scripts/smoke-test.js`](../scripts/smoke-test.js#L12-L35), and its clerical PDF paths use the private document directory.
- This is code-evidenced for the exercised SQLite smoke paths; it is not historical network-trace evidence for every possible run. The strongest settling evidence is the post-77 guard and attempt log, but it does not reconstruct pre-77 traffic.
- After 77ab40f, the guard blanks every `SUPABASE_*` before server modules are used in [`scripts/smoke-test.js`](../scripts/smoke-test.js#L1-L11). The network wrapper is [`scripts/supabase-network-guard.js`](../scripts/supabase-network-guard.js), invoked by [`scripts/test-supabase-isolation.js`](../scripts/test-supabase-isolation.js#L18-L40). Nothing in `scripts/` or `server/` reads `SUPABASE_*` before that guard blanks the environment during the smoke harness.

### A7. Migration audit
- [`20261207110000_custom_fields_v2.sql`](../supabase/migrations/20261207110000_custom_fields_v2.sql) is not wrapped in `BEGIN`/`COMMIT`. It removes two existing constraints: `field_defs_scope_check` and `field_defs_type_check`. It also adds many NOT NULL columns with defaults; none of these NOT NULL additions omit a default. It creates or replaces no existing data. `idx_field_defs_identity` is a unique index and can fail on already-duplicated field-def identity data. The migration is largely rerunnable due `IF EXISTS`, `IF NOT EXISTS`, and `ON CONFLICT`, but constraint removal and index creation are DDL and need table-lock/backup staging review.
- [`20261207130000_employee_expiry_alerts.sql`](../supabase/migrations/20261207130000_employee_expiry_alerts.sql) is also not wrapped in a transaction. It is rerunnable with `IF NOT EXISTS`/`IF NOT EXISTS` index/column patterns. It adds a nullable `supervisor_id` foreign key column, creates `employee_expiry_alerts`, and RLS-enables it. It contains no destructive `DROP`, `TRUNCATE`, `DELETE`, type change, or NOT NULL-without-default statement.
- Dependency: migration 2 references `public.field_defs` and `public.users`, so migration 1 should run first if those custom-field/base columns and tables are not already present. In a database already containing both tables, migration 2 is additional-table/index/column DDL and should be safe, subject to normal lock/backup checks. Migration 1 is additive plus constraint-removing, but the unique field-def identity index can reject existing duplicates; therefore the pair is not guaranteed safe on arbitrary populated data without a staging duplicate check.

**Staging readiness**
- Do not apply these migrations anywhere from this workspace pass.
- In staging, back up and run migration 1, verify `idx_field_defs_identity` uniqueness, then migration 2.
- Verify RLS policies, existing data, and application authorization before production.
- No transaction wrappers are present; reduce partial-migration risk by taking a backup and executing during a controlled maintenance window.

### A8. Local measurements
- Final `node scripts/measure.js` run completed clean: no warm-up failure and no leftover failure flag.
- Backend: in-memory SQLite (`DB_BACKEND=sqlite`, `DB_FILE=:memory:`), loopback HTTP only.
- 5,000 records seeded; Node `v24.18.0`.
- Final medians: setup 80.62 ms, seed 144.31 ms, list 17.13 ms, search 14.16 ms, filter 17.65 ms.
- These numbers are local in-memory SQLite only. They are not staging, Supabase, or PostgreSQL/Postgres benchmark results.
