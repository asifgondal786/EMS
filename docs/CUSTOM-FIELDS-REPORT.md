# Custom Fields v2 Verification Report

## Acceptance checklist

| # | Acceptance item (verbatim) | Status | Evidence |
|---|---|---|---|
| 1 | npm test green with all new tests; clean start and start on an older seeded database both work. | **PASS** | `npm test` passed with the rendered-DOM label audit, `Supabase isolation probe: SUPABASE_URL=https://guard.invalid; no network request attempted`, and the SQLite smoke suite. Named checks include `start` and `custom-field migrations upgrade a legacy seeded database idempotently without losing records`. `npm run test:pg` also passed against throwaway loopback PostgreSQL 17. |
| 2 | A head creates a Tradesman Job Card register from a preset in under 5 minutes, adds a calculated amount = hours * rate, a conditional field "Reason for delay" shown only when status is Delayed, and a rule that creates a task when a job stays Open for 3 days. | **PASS** | `node scripts/measure.js` timed applying the preset, verifying `amount = hours*rate` and the Delayed-only required field, changing the preset rule to `status_for` Open/3 days, and verifying it: **60.80 ms** (< 5 minutes). `status-duration rules use an injected clock and create one task on re-run` verifies exactly one follow-up task at three days and no duplicate on re-run. Earlier UI verification confirmed the conditional field behavior. |
| 3 | Renaming a field label or an option never loses or hides existing data; archiving a field is reversible; type change shows a conversion report first. | **NOT COVERED** | `field type conversion preview rejects incompatible data and preserves values` verifies conversion preview/rejection and value preservation. Label/option rename preservation and reversible archive behavior are **NOT COVERED**. |
| 4 | Employee custom fields (for example licence expiry) are stored, editable and trigger an expiry alert. | **PASS** | `field type conversion preview rejects incompatible data and preserves values` verifies employee custom-data write/read; `employee expiry badges honor field visibility and expose expiring/expired states; alerts fire once per threshold and expiry list is head-only` verifies `Expired`/`Expiring soon` badges, role-based field filtering, alert thresholds, and head-only API access. `employee expiry badges respect employee-field view permission` verifies the rendered employee row shows only badges for fields visible to the viewer. |
| 5 | A register with 5,000 records paginates, searches and filters quickly; saved views and Kanban by status work. | **PASS** | `node scripts/measure.js` seeded exactly 5,000 records in local in-memory SQLite, then measured one warm-up plus five requests per operation (median): list **9.99 ms**, search **8.66 ms**, filter **23.82 ms**. Filter is under the 500 ms threshold. `register presets, conditional fields, scheduled rule idempotency, CSV round-trip, saved views and schema restore` covers saved views; [register board screenshots](./screenshots/register-board-mobile-390.png) show Kanban status columns and an Open card. These timings are local-test measurements, not production benchmarks. |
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
- `node scripts/measure.js` ran with Node v24.18.0, SQLite `:memory:`, and loopback HTTP. It seeded 5,000 records in 78.94 ms; measured the setup flow at 60.80 ms and list/search/filter medians at 9.99/8.66/23.82 ms. Each request measurement used one warm-up and five samples.
- The PostgreSQL fixture uses a local `storage` schema stub; it does not test Supabase Storage policies.
- The screenshot sample record and saved view were created only in the in-memory local demo database. The older desktop import-wizard capture has a selected temporary CSV file that was not submitted; the retaken mobile screenshot has no file selected.

The earlier failed PostgreSQL attempt's possible Supabase Storage request is unconfirmed. The final PostgreSQL run used the local-only storage guard. No remote migration, push, or deployment occurred.

The prior follow-up items 1–5 and this final follow-up items 1–3 are separate local commits on `feature/custom-fields-v2`. None have been pushed; no deployment or remote migration was performed.

## Follow-up pass — item 3 read-only findings

These answers describe the harness and implementation before follow-up item 2 changed the smoke-test startup.

a. **Could a plain SQLite `npm test` with the repository `.env` reach Supabase Storage or REST?** No, in the exercised SQLite smoke-test paths. The storage adapter selects local filesystem storage whenever the database dialect is SQLite, before checking Supabase configuration ([`private-document-storage.js`](../server/private-document-storage.js#L10-L14), [`private-document-storage.js`](../server/private-document-storage.js#L44-L51)). The SQLite smoke suite exercises clerical PDF upload/download, which therefore uses the local temp directory ([`smoke-test.js`](../scripts/smoke-test.js#L826-L860)). Before follow-up item 2, the harness did retain `SUPABASE_*` environment values; the SQLite adapter did not use them for these paths.

b. **Are an “Expiring soon”/“Expired” badge on the employee record and the head-only department “Expiring soon” list implemented? Which test covers them?** The badge was not present during the prior read-only pass. It is now shown on employee rows in Setup as `Expired` or `Expiring soon`; the badge endpoint filters employee date fields through `fieldCanView` and returns status/label only, not the date ([`app.js`](../public/app.js#L2364-L2448), [`employee-expiry.js`](../server/employee-expiry.js#L83-L92), [`employee-expiry.js`](../server/routes/employee-expiry.js#L7-L16)). `employee expiry badges honor field visibility and expose expiring/expired states; alerts fire once per threshold and expiry list is head-only` covers API status and permission behavior; `employee expiry badges respect employee-field view permission` verifies the rendered employee row hides a head-only field from an owner. The department expiry list remains head-only and its API behavior is covered by the same smoke test.

c. **Which test proves the rule builder creates exactly one task for a job Open for 3 days, then none on re-run, using an injectable clock?** `status-duration rules use an injected clock and create one task on re-run`. It checks no match just before three days, one match at three days, one matching task, and the task count remains one after re-running the rule.
