# Department modules

The owner can turn modules on or off for active departments from **Setup** or **Departments**. Auditors can view the selected department's module state in Setup but cannot change it. A module flag controls feature availability only; every existing role, department-access, and auditor read-only check still applies.

The supported keys and legacy defaults are:

| Key | Legacy department | Custom department support |
|---|---|---|
| `camera_wall` | SSR enabled | Supported |
| `telephone_exchange` | SSR enabled | Not supported |
| `fleet_gps` | VEH enabled | Supported |
| `security` | SEC enabled | Supported |
| `supply` | SUP enabled | Supported |
| `technical` | TECH enabled | Supported |
| `clerical` | CLER enabled | Supported |
| `accounts` | ACC enabled | Supported |

Other departments start with modules disabled. `modules = NULL` is interpreted using these legacy defaults so deployments retain existing SSR and VEH behavior. Updating an owner-managed module writes a JSON object in this text column.

## Department-specific Setup

Custom departments can enable Camera Wall, Fleet, Security, Supply, Technical, Clerical, and Accounts. Telephone exchange stays SSR-only because its live PBX routes and configuration are SSR-specific.

Setup keeps Employee custom fields, Registers, and Employees available across departments. Trades and task custom fields are shown by default for Administration and departments with Security, Supply, Technical, or Fleet & GPS enabled. Camera-enabled departments get a Camera setup panel with register/required-field status and guided setup; Fleet-enabled departments get Traccar and vehicle status. Fleet records and manual GPS entry remain available without Traccar, but live positions require Traccar configuration and a running sync worker. Camera Wall needs configured camera streams; RTSP streams need a browser-compatible gateway. Register rules, industry templates, and configuration import/export/history are available through **Show all sections** or the owner's **Advanced** mode. These controls only change visibility; the existing role and department permissions continue to govern every action. Camera Wall and Fleet also link directly to their Setup panels.

## PostgreSQL rollout

For an existing PostgreSQL/Supabase database, apply `supabase/migrations/20261210120000_department_module_flags.sql` using the established manual migration process before deploying the matching app release. The migration adds the nullable column, backfills SSR and VEH only when their value is `NULL`, enables RLS on `public.departments`, and records an informational marker. It is additive and safe to apply more than once.

After applying it, confirm:

1. `public.departments.modules` exists and SSR contains `{"camera_wall":true,"telephone_exchange":true}` while VEH contains `{"fleet_gps":true}`.
2. `public.departments` still has RLS enabled.
3. `public.schema_migrations` contains one row named `20261210120000_department_module_flags.sql`.
4. The owner can change a supported module, while a non-owner receives HTTP 403; disabling a module removes its navigation and the module endpoint follows its existing unavailable response.
5. SSR Camera Wall, SSR telephone exchange, and VEH Fleet & GPS still work with their default flags.

Do not run `npm run db:migrate:supabase` against an existing database; that command is only for a new empty project.

## Rollback

If the application release must be rolled back, keep the additive column and migration marker. The previous application ignores `departments.modules`; dropping the column while a newer application is running would break its department queries. Restore module values from a database backup if needed, or disable an individual feature through the owner UI. Only consider removing the column after all application versions that read it are retired and a reviewed database rollback is approved.
