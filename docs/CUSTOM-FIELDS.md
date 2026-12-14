# Custom Fields and Registers v2

The v2 engine extends task, employee, and register fields while preserving existing records and the legacy F1/F2 workflows.

## Schema and deployment

- SQLite upgrades are numbered and run automatically by `server/migrate.js`. Before rebuilding the field-definition table, the runner creates a database backup under `data/backups/`.
- The PostgreSQL definition is maintained in `supabase/schema.sql` and the additive migration `supabase/migrations/20261207110000_custom_fields_v2.sql`.
- The PostgreSQL migration in this repository has **not** been applied to Supabase as part of this work. Apply it only through the approved deployment process before enabling these APIs on a PostgreSQL deployment.

## Fields

Fields can belong to tasks, employees, or a register. Supported types include text, numbers, dates/times, select and multiselect, checkboxes, email/phone/URL, currency, percent, rating, user/trade/register lookups, calculated values, sections, signatures, geo coordinates, and QR text.

Definitions support validation rules, conditional visibility/requiredness, role-based view/edit rules, defaults, English/Urdu labels, ordering, archive/restore, usage counts, safe formula evaluation, and preview-before-apply type conversion. Configurators can set or clear the Urdu label from either Add field or the Basic field ribbon; Urdu labels are used in Urdu-language forms, register tables, previews, and employee-expiry labels, with the English label as fallback. Field keys remain immutable when labels change. Formulas use the dedicated parser in `server/formula.js`; they do not execute JavaScript.

File and photo custom-field values are supported for task, employee, and register records. JPEG, PNG, WebP, and PDF uploads are validated by file signatures and limited to less than 3 MiB. Files use the private `ecms-field-files` bucket through server-side Supabase Storage when configured, or private local disk on persistent non-Vercel hosts. The API returns opaque file IDs, not storage keys, and downloads require current entity and field permissions. Uploaded files are **not malware-scanned**; treat them as internal-use-only until a scanner and quarantine workflow are approved. Replaced and removed objects are retained; cleanup/retention policy remains to be decided.

The additive PostgreSQL migration is `supabase/migrations/20261214120000_custom_field_files.sql`; SQLite upgrades run through `server/migrate.js`. Owner-reported production state says migration `20261214120000_custom_field_files.sql` and bucket `ecms-field-files` have been applied, but this repository run did not verify Supabase or production. Storage configuration names are documented in [environment-variables.md](./environment-variables.md).

The shared API routes are in `server/routes/custom-v2.js`. Field-definition writes and restores require a department configurator; data reads and writes also enforce department and field-level permissions. Task custom-field values are filtered on REST responses and Socket.IO task updates.

## Registers

Register records support filtered and sorted pagination (up to 100 rows per page), SQLite FTS5/PostgreSQL text search, soft archive/restore, event history, record lookups/relations, CSV export and preview-then-apply import. Bulk archive, restore, and update requests are capped at 100 records and run transactionally. CSV imports preflight validation and unique values and commit atomically, with a 1,000-row cap.

Ten register presets are listed in `server/presets/registers.json`. Applying a preset or cloning a register creates its field/rule configuration without copying records. Saved views may be private to their creator or shared within the department by a configurator.

Configuration can be exported as JSON and imported in merge mode by register code, trade name, and field key. Import does not delete omitted definitions or records; changing an existing field's type requires the separate conversion workflow. Configuration snapshots can be listed and restored; restore first creates a snapshot of the current state and retains records.

## Trades and rules

Employees can have multiple active trade assignments with one primary trade. Trade merges are restricted to one department and migrate task assignments plus custom trade lookups while retaining the source trade as archived history. Trade summaries and the end-of-day report include trade-level workload.

Register rules support record-created, record-updated, record-saved, and date-passed triggers. Actions are limited to creating a department-supervisor task, setting a field, or archiving a record. Date-passed runs are hourly and use a unique rule/record run key to avoid repeating actions; a configurator can run a date rule manually for testing.

## Local verification

Run `npm test`. The suite covers file-backed migration backups and legacy data preservation, formula and conditional validation, field-role filtering, conversion previews, register relations, CSV round-trips and atomicity, saved views, snapshot/rule restoration, preset rule idempotency, multi-trade assignments/merges, and 5,000-record page/search performance.
