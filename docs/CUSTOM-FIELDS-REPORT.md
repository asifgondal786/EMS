# Custom Fields v2 Verification Report

## Acceptance checklist

| # | Acceptance item (verbatim) | Status | Evidence |
|---|---|---|---|
| 1 | npm test green with all new tests; clean start and start on an older seeded database both work. | **PASS** | `npm test` passed. Named checks: `custom-field formulas, conditions and validation including injection rejection`; `custom-field migrations upgrade a legacy seeded database idempotently without losing records`. The full suite also passed on a throwaway local PostgreSQL 17 instance. |
| 2 | A head creates a Tradesman Job Card register from a preset in under 5 minutes, adds a calculated amount = hours * rate, a conditional field "Reason for delay" shown only when status is Delayed, and a rule that creates a task when a job stays Open for 3 days. | **FAIL** | The named `register presets, conditional fields, scheduled rule idempotency, CSV round-trip, saved views and schema restore` smoke test verifies preset application, ten fields, conditional-required validation, and manual date-rule idempotency. The `amount = hours * rate` result is shown as 200 for 8 × 25 in the record screenshot. Manual inspection found “Reason for delay” visible while Status was Open. Setup time was not measured, the test does not assert a created follow-up task, and no real three-day schedule was observed. There is no rule-builder UI; only enable/archive controls. |
| 3 | Renaming a field label or an option never loses or hides existing data; archiving a field is reversible; type change shows a conversion report first. | **NOT COVERED** | `field type conversion preview rejects incompatible data and preserves values` verifies conversion preview/rejection and value preservation. Label/option rename preservation and reversible archive behavior were not verified. |
| 4 | Employee custom fields (for example licence expiry) are stored, editable and trigger an expiry alert. | **NOT COVERED** | `field type conversion preview rejects incompatible data and preserves values` exercises employee custom-data write/read while converting a field. No licence-expiry alert behavior or alert test was found. |
| 5 | A register with 5,000 records paginates, searches and filters quickly; saved views and Kanban by status work. | **FAIL** | `5,000-record pagination and full-text search under 3 seconds` verifies pagination and search under the threshold; the preset smoke test covers saved views. Filtering at this scale is not separately asserted. No Kanban-by-status UI was found. |
| 6 | Excel/CSV import validates, previews errors and imports only valid rows; export respects permissions. | **NOT COVERED** | The preset smoke test named above verifies CSV export and preview/apply round-trip; the suite includes atomic import assertions. The saved [import-wizard desktop screenshot](./screenshots/import-wizard-desktop-1360.png) and [mobile screenshot](./screenshots/import-wizard-mobile-390.png) show a selected CSV file before submission. Invalid-row preview details and export-permission enforcement were not established. Excel is an accepted deviation; CSV is the supported format. |
| 7 | Field-level permissions are enforced by the API for owner, head, supervisor, staff, field, auditor. | **NOT COVERED** | `task custom field role filtering across API and realtime payloads` checks field filtering and edits for a subset of roles. The full owner/head/supervisor/staff/field/auditor matrix was not verified. |
| 8 | Every configuration change is audited, snapshot-versioned and restorable. | **NOT COVERED** | The preset smoke test verifies rule/field snapshot restoration, and configuration writes include audit/snapshot code paths. Evidence does not cover every configuration mutation type, so the “every” requirement is unproven. |
| 9 | No external service, secret or deployment step was needed or performed. | **NOT COVERED** | No remote migration or deployment was performed, and application screenshots used only the local in-memory SQLite server and seeded demo login. Playwright was temporarily installed from npm to meet the headless-browser request. An earlier failed PostgreSQL smoke attempt, before the local-only document-storage guard, may have contacted Supabase Storage; this is unconfirmed, so absence of all external-service activity cannot be certified. |

Accepted deviations: CSV instead of `.xlsx`; file/photo fields remain unsupported until secure upload exists.

## Screenshot evidence

The following captures were made in a fresh headless Chrome process at desktop CSS viewport **1360×800, device scale factor 1**, and mobile CSS viewport **390×844, device scale factor 2**. The mobile PNG dimensions are **780×1688** as expected at 2× scale.

| View | Desktop | Mobile |
|---|---|---|
| Setup | [setup-desktop-1360.png](./screenshots/setup-desktop-1360.png) | [setup-mobile-390.png](./screenshots/setup-mobile-390.png) |
| Field editor | [field-editor-desktop-1360.png](./screenshots/field-editor-desktop-1360.png) | [field-editor-mobile-390.png](./screenshots/field-editor-mobile-390.png) |
| Tradesman Job Card preset | [tradesman-job-card-preset-desktop-1360.png](./screenshots/tradesman-job-card-preset-desktop-1360.png) | [tradesman-job-card-preset-mobile-390.png](./screenshots/tradesman-job-card-preset-mobile-390.png) |
| Rule UI | [rule-controls-no-builder-desktop-1360.png](./screenshots/rule-controls-no-builder-desktop-1360.png) | [rule-controls-no-builder-mobile-390.png](./screenshots/rule-controls-no-builder-mobile-390.png) |
| Register list with saved view | [register-list-saved-view-desktop-1360.png](./screenshots/register-list-saved-view-desktop-1360.png) | [register-list-saved-view-mobile-390.png](./screenshots/register-list-saved-view-mobile-390.png) |
| Record form | [record-page-desktop-1360.png](./screenshots/record-page-desktop-1360.png) | [record-page-mobile-390.png](./screenshots/record-page-mobile-390.png) |
| Import wizard | [import-wizard-desktop-1360.png](./screenshots/import-wizard-desktop-1360.png) | [import-wizard-mobile-390.png](./screenshots/import-wizard-mobile-390.png) |

The requested rule-builder screen does not exist. The rule screenshots show the available rule controls and are not represented as a builder.

## Verification details and limits

- SQLite: `npm test` passed after the implementation changes.
- Local PostgreSQL: the full smoke suite passed against a throwaway loopback-only PostgreSQL 17 instance; the instance was stopped and temporary data removed.
- JavaScript syntax checks passed for the modified JavaScript files.
- The record form label check found 10/10 labels associated with controls.
- The PostgreSQL fixture uses a local `storage` schema stub; it does not test Supabase Storage policies.
- The screenshot sample record and saved view were created only in the in-memory local demo database. The local demo server was stopped afterward.

The earlier failed PostgreSQL attempt's possible Supabase Storage request is unconfirmed. The final PostgreSQL run used the local-only storage guard. No remote migration, push, or deployment occurred.

The implementation has not been committed. Commit only after explicit confirmation.
