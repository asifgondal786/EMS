# Multi-tenant organizations and white-labeling — design proposal

**Status:** design only. This document proposes architecture and decisions; it adds no tenant code, schema, migration, production SQL, or deployment.

## 1. Goal and boundaries

The roadmap calls for multiple organizations, organization-scoped feature flags, and white-label presentation. Each organization must operate as an independent security boundary while preserving department-level roles and workflows within that organization.

The current deployment is a single organization. Do not treat this proposal as permission to expose the current service to multiple organizations. Tenant isolation must be designed and tested end to end before onboarding a second organization or enabling tenant selection in production.

Non-goals for an initial multi-tenant increment:

- Cross-tenant search, global staff directories, or shared chat.
- A support operator silently impersonating a tenant user.
- Arbitrary tenant-provided HTML, JavaScript, CSS, database queries, or model prompts.
- Replacing existing department permissions with a client-supplied tenant ID.
- Treating a UI feature flag as authorization or as a substitute for data isolation.

## 2. Current single-organization assumptions

- `departments` is a global table with globally unique `code`; each department owns much of the operational data.
- `users.username` is globally unique, and users reference one `department_id`. There is no organization/tenant table or tenant membership record. The current schema is in [`supabase/schema.sql`](../supabase/schema.sql) and [`server/db.js`](../server/db.js).
- Many domain tables reference a department or user but have no tenant key. Some uniqueness constraints are department-scoped; others, such as username and some object references, are global.
- `canAccessDept`, `canManageDept`, and `seesAllDepts` express current department access. “See all departments” must become “see all departments in this tenant”, never “see all tenants”.
- PostgreSQL RLS is enabled on public tables, but the server-owned application identity is not a Supabase Auth user and current tables intentionally have no public Data API policies. Application routes enforce access. This is not yet a multi-tenant database boundary.
- Socket.IO currently uses rooms such as `dept:<id>`, `user:<id>`, and a shared `org` room. All rooms, events, and user lookups need a tenant boundary.
- The app has local and Supabase Storage backends for private files. Object keys and authorization checks are not yet tenant-scoped by a formal tenant identifier.

## 3. Isolation invariants

Regardless of the selected hosting model:

1. Resolve the tenant from a verified host/login mapping and the authenticated account/session. Never trust `tenant_id`, organization name, or a feature flag supplied in request JSON, query parameters, or local storage.
2. Resolve and verify active membership on login and on each authorization boundary. A signed access token is not sufficient after membership, account, or tenant status changes.
3. Every query, mutation, join, export, search, report, notification, background job, cache entry, idempotency receipt, and stored object must be scoped to exactly one tenant. Validate both the requested object and its parent ownership.
4. Prevent cross-tenant references at the database boundary where practical. In a shared schema, use tenant-aware uniqueness and composite foreign keys, not only an application check on an unrelated numeric ID.
5. Prefix realtime room names and object keys with an opaque tenant identifier. A subscription, event, or signed download URL for one tenant must not be usable for another.
6. Make feature flags tenant-scoped, but enforce entitlement and role authorization on the server for every route and worker. Hiding a menu item is not access control.
7. Keep migrations and system-wide operator controls separate from tenant data. Platform support access must be narrow, explicitly authorized, audited, time-limited, and visible to the affected tenant.

## 4. Data-isolation architecture options

### A. Shared database and shared schema with `tenant_id`

Add a tenant root and a tenant identifier to every tenant-owned row. Use composite keys/foreign keys and indexes to bind children to tenant-owned parents. Add PostgreSQL RLS policies using a trusted server-set tenant context, with a non-owner runtime database role and a separate migration role.

**Advantages:** lowest operational overhead; one migration path; efficient cross-tenant operations for platform reporting when specifically authorized.

**Risks:** every query and table must be migrated correctly; missed filters can leak data. Current request handlers make many independent queries and some transactions are not request-wide, so tenant context must be integrated into the database adapter without leaking across pooled connections. RLS with a table-owning runtime role can be bypassed unless role ownership and `FORCE ROW LEVEL SECURITY` are deliberately designed.

### B. One schema per tenant in a shared PostgreSQL database

Use an explicit tenant-to-schema mapping and apply each migration to each schema. Shared control-plane tables remain separate.

**Advantages:** stronger namespace separation and easier tenant-specific data exports than a shared table.

**Risks:** dynamic schema selection must be safe and transaction/pool-local; every migration, backup, extension, and support query must fan out correctly. It does not provide full infrastructure isolation and does not directly fit SQLite tests or existing unqualified SQL without a large database-layer refactor.

### C. Database per tenant

Provision an independent PostgreSQL database/project and credentials for each tenant, with a separate control plane for tenant routing and billing/entitlements.

**Advantages:** strongest data, backup, and credential boundary; tenant-specific restore and residency options.

**Risks:** highest provisioning, migration, monitoring, connection-pooling, cost, and operational complexity. Cross-tenant reporting and fleet-wide upgrades require explicit fan-out services.

### Initial recommendation for evaluation

Do not select a model by convenience alone. Prototype the shared-schema option only if the database layer can guarantee transaction-local tenant context, composite constraints, RLS enforced by a non-owner runtime role, and exhaustive negative tests. Otherwise prefer database-per-tenant for a small high-isolation deployment or defer multi-tenancy; do not ship application-only filtering as the sole boundary.

## 5. Tenant identity, login, and roles

The current global `username` uniqueness and absence of an organization selector need an explicit login design:

- A tenant slug plus username, where the slug is resolved from an allowlisted tenant record before authentication.
- A verified tenant-specific domain with an unambiguous account mapping.
- Globally unique usernames retained across all tenants, with a migration and account-recovery plan.

Do not use an unverified `Host` or `X-Forwarded-Host` value as tenant authority. Custom domains must be verified, normalized, allowlisted, and mapped by the server. Login errors should not disclose whether a username exists in another tenant.

Within a tenant, preserve owner/head/supervisor/staff/field/auditor/itadmin behavior unless a separate role decision is approved. A tenant owner may administer only their own tenant. If a platform operator role is needed, keep it distinct from the existing tenant `owner` and require audited just-in-time access; no existing role should gain cross-tenant access implicitly. Auditors remain read-only and tenant-scoped.

Tenant suspension must block new sessions and sensitive actions without deleting data. Define treatment of existing access/refresh sessions, offline PIN devices and cached data, socket connections, workers, and export requests.

## 6. Tenant-owned data inventory and migration scope

The implementation inventory must be generated from schema foreign keys and route queries before migrations. At minimum, review:

- Departments, users, trades, employee-trade links, field definitions, record types, records, record events/links, saved views, rules, presets, and department module flags.
- Tasks, task events, daily reports, attendance, shifts, roster, leave, chat channels/messages/read cursors/attachments, mutation receipts, and audit records.
- Security, technical, SSR, supply, vehicular, clerical, accounts, payroll, notification, offline-login device/policy, and biometric tables.
- Private file metadata and every local/Supabase object key, quota, scanner result, signed URL, backup, export, and retention job.

Some data may be control-plane/global (schema migration state, static catalogs, deployment configuration). Classify each table explicitly rather than assuming it is global or tenant-owned.

Migration plan after approval:

1. Back up the current database and private objects, verify a restore, and inventory every table, unique index, foreign key, query, realtime event, worker, and storage adapter.
2. Create a tenant/control-plane record and explicitly map all existing departments, users, sessions, and rows to one initial tenant. Verify counts, uniqueness, parent links, files, and audit history before making tenant IDs mandatory.
3. Add tenant IDs and indexes additively, backfill, then add tenant-aware unique constraints and composite foreign keys. Keep SQLite and PostgreSQL migration behavior in parity; migrations must be idempotent and preserve existing data.
4. Introduce a verified request tenant context and a centralized data-access boundary; update every route, socket, scheduler, CLI, export, import, worker, and test fixture.
5. Add and verify PostgreSQL policies with the runtime role unable to bypass them. Ensure tenant context is set transaction-locally and cleared on every pooled connection; do not use a connection-persistent `SET`.
6. Scope storage keys, cookies/session binding, auth refresh, idempotency keys, rate limits, realtime rooms, caches, audit filters, and backups. Test tenant suspension, export, deletion, and restore.
7. Keep new-tenant onboarding disabled behind an owner/operator gate until security review and a staged migration/restore drill pass.

No exact SQL is specified here: the complete inventory, isolation model, and login/role choices must be approved first.

## 7. Feature flags and white-labeling

Organization feature flags should be explicit entitlements with a server-side default. Separate:

- **Entitlement:** whether the tenant has a feature, plan limit, or module enabled.
- **Authorization:** whether this authenticated tenant user may perform the requested action.
- **Rollout:** whether a feature is being tested for a tenant or cohort.

Do not make tenant-controlled JSON an unchecked authorization policy. Record who changed flags, old/new values, effective time, and reason. Define quota behavior and a safe unavailable response for storage, workers, and integrations.

White-label options:

1. Tenant name, logo, and approved color tokens inside one shared app origin; simplest initial scope.
2. Verified custom domains with per-domain TLS, cookie/origin/CSP rules, and explicit account mapping.
3. Separate branded deployments per tenant, with higher deployment and upgrade overhead.

Never accept arbitrary HTML or executable CSS from a tenant. Escape names and text; validate colors and logo MIME/size; store assets under a tenant-scoped key; use an allowlisted logo host; keep CSP and cookie isolation explicit. Do not place secrets, database URLs, or provider credentials in branding data.

## 8. Verification and operational gates

Before any pilot, require:

- A table-by-table tenant ownership inventory and review of every route, join, background worker, realtime event, export/import, file access path, and login/session flow.
- Two-tenant fixtures with identical department codes, usernames if allowed, filenames, record keys, and numeric IDs where the isolation model permits them.
- Positive and negative tests for every role: cross-tenant reads, writes, IDs, pagination/search, exports, audit history, file playback/download, signed URLs, idempotency replay, Socket.IO join/emit, notifications, and worker queues.
- PostgreSQL RLS tests using the actual non-owner runtime role; tests must prove a missing tenant predicate is still denied. SQLite tests must prove tenant context is mandatory at the application data-access boundary.
- Tenant-aware migration/rollback and backup/restore drills, tenant suspension/revocation, object-store deletion/retention, rate/cost isolation, and monitoring for cross-tenant denial events.
- Verification of custom-domain ownership, cookie/CORS/CSP behavior, logo handling, RTL/Urdu branding, and 380px mobile layout.
- A security/privacy review and an owner-approved onboarding pilot. No production migration or deployment is included in this design phase.

## 9. NEEDS DECISION

1. **Isolation and hosting:** (a) shared schema with tenant IDs, composite constraints, and enforced RLS; (b) schema per tenant; or (c) database/project per tenant. Decide based on threat model, budget, scale, and recovery requirements.
2. **Login identity:** (a) tenant slug plus username; (b) verified tenant-domain plus account; or (c) globally unique username across tenants. Decide account recovery, duplicate identities, and tenant switching rules.
3. **Platform support:** (a) no support impersonation, tenant admins self-serve; (b) time-limited, reason-coded operator access with tenant-visible audit; or (c) a separate support console with approval by a tenant owner. Define emergency access and review.
4. **Tenant roles:** (a) current roles stay tenant-local, plus a separate platform operator role; (b) add tenant admin/billing roles; or (c) design a granular permission model before onboarding. In every option, a tenant owner is never a global owner.
5. **Tenant lifecycle and data:** choose suspension behavior, export format, deletion/retention window, legal hold, backups, restore scope, region/residency, and whether suspended tenants keep read-only access.
6. **Feature entitlements:** (a) owner-configured module flags with server authorization; (b) subscription-plan entitlements controlled by a billing service; or (c) a fixed feature set with no tenant-level switches initially.
7. **White-label scope:** (a) in-app logo/name/color tokens only; (b) verified custom domains and branded login; or (c) separate branded deployments. Choose asset hosting, domain verification, and support ownership.
8. **Tenant boundaries for shared services:** decide whether any users, channels, templates, providers, or reports may be shared across tenants. Default recommendation: none.
9. **Data residency and service identities:** choose database/storage region, provider boundaries, per-tenant credentials versus shared service role, encryption/key ownership, and operator access review.

## References

- [Master roadmap](./PROMPT.md)
- [Database schema](../supabase/schema.sql)
- [Authorization helpers](../server/auth.js)
- [Realtime rooms](../server/realtime.js)
- [PostgreSQL adapter](../server/pg-db.js)
- [Environment variable names](./environment-variables.md)
