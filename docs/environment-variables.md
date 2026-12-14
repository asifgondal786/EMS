# Environment variable names

This file documents configuration **names only**. Never put secret values in documentation, source control, browser code, command arguments, or logs. Keep server secrets in a protected process environment or secret manager. Test-only variables are not production configuration.

## Application and operator configuration

| Names | Purpose |
|---|---|
| `PORT`, `NODE_ENV`, `VERCEL`, `TRUST_PROXY`, `ALLOWED_ORIGINS` | Server runtime, platform detection, proxy trust, and Socket.IO origin allowlist. |
| `JWT_SECRET`, `ALLOW_DEMO_SEED` | Session signing and explicit demo-seed opt-in. Production requires a strong non-placeholder `JWT_SECRET`; demo seeding must remain off for production data. |
| `DB_BACKEND`, `DB_FILE`, `DATABASE_URL`, `SUPABASE_URI_HOST`, `SUPABASE_URI_PORT`, `SUPABASE_URI_DATABASE`, `SUPABASE_URI_USER`, `SUPABASE_DATABASE_PW`, `PG_POOL_MAX`, `PGSSL_CA_FILE` | SQLite/PostgreSQL selection, connection, pool sizing, and TLS CA configuration. |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Server-side Supabase Storage access for private Clerical PDFs, durable voice notes, and private custom-field files. Never expose the service-role key to the client. |
| `PRIVATE_FIELD_FILE_DIR` | Optional local root for private custom-field uploads on persistent hosts. Local-disk storage is deliberately unavailable on Vercel. |
| `EMS_OWNER_USERNAME`, `EMS_OWNER_NAME`, `EMS_OWNER_PASSWORD` | One-time first-owner provisioning inputs. Remove them from the runtime environment after provisioning. |
| `TZ_OFFSET_MIN`, `IDLE_MINUTES` | Local workday offset and task idle-alert threshold. |
| `PRIVATE_MEDIA_DIR`, `PRIVATE_DOCUMENT_DIR` | Local media/document directories. Local-disk media is not durable on Vercel. |
| `BACKUP_DIR`, `BACKUP_KEEP_DAYS` | SQLite backup destination and age-based retention period. |
| `BACKUP_KEEP_COUNT` | Number of retained PostgreSQL custom-format dumps created by the `pg_dump` backup scripts. |
| `ECMS_BIOMETRIC_ADAPTER` | Optional local/test-only mock attendance adapter (`mock`); unset/other values disable ingestion, and production/Vercel always disable it. |
| `ECMS_NOTIFICATION_ADAPTER` | Optional local/test-only notification adapter (`mock`); unset/other values disable it, and production/Vercel always disable it. It never sends real messages. |
| `RESTORE_ADMIN_URL`, `RESTORE_DATABASE_URL`, `RESTORE_DB_NAME`, `DUMP_FILE` | Local PostgreSQL restore-drill inputs documented in the README. |
| `ASTERISK_AMI_HOST`, `ASTERISK_AMI_PORT`, `ASTERISK_AMI_USERNAME`, `ASTERISK_AMI_SECRET`, `ASTERISK_AMI_TIMEOUT_MS` | Optional read-only Asterisk/FreePBX AMI connection. Keep the secret protected. |
| `ALLOW_LOCAL_CAMERA_PROBE`, `SSR_CAMERA_HEALTH_WORKER_ENABLED`, `SSR_CAMERA_HEALTH_WORKER_INTERVAL_MS` | Private-network camera-probe opt-in and separate persistent SSR worker controls. Do not enable private-network probing without an approved target network. |
| `TRACCAR_URL`, `TRACCAR_TOKEN`, `TRACCAR_SYNC_WORKER_ENABLED`, `TRACCAR_SYNC_WORKER_INTERVAL_MS` | Traccar endpoint and optional read token, plus separate persistent worker controls. |
| `CHAT_ATTACHMENT_SCANNER_HOST`, `CHAT_ATTACHMENT_SCANNER_PORT`, `CHAT_ATTACHMENT_SCANNER_TIMEOUT_MS`, `CHAT_ATTACHMENT_PDF_ENABLED`, `CHAT_ATTACHMENT_USER_QUOTA_BYTES`, `CHAT_ATTACHMENT_MIN_FREE_PERCENT` | Fail-closed chat attachment scanner, PDF feature flag, and storage quotas. Attachments remain unavailable until durable storage and the internal scanner are ready. |
| `EMS_IMAGE` | Docker Compose release image tag used for deployments and rollback. |

## Test and local tooling only

| Names | Purpose |
|---|---|
| `CI`, `ECMS_BROWSER_EXECUTABLE_PATH`, `ECMS_HEADED`, `ECMS_UI_TEST_DB_FILE` | Browser-test mode, Chromium location, headed label audit, and disposable UI-test database. |
| `ECMS_PG_BIN_DIR`, `ECMS_PG_SMOKE_LOCAL` | Local throwaway PostgreSQL binary location and loopback-only PostgreSQL smoke-test storage. |
| `ECMS_SUPABASE_GUARD_FILE` | Test safety marker used by the Supabase network guard. |
| `ECMS_TEST_OWNER_PASSWORD`, `ECMS_TEST_VERCEL`, `ECMS_TEST_VOICE_HEALTH_FAIL`, `ECMS_TEST_VOICE_STORAGE`, `ECMS_TEST_FIELD_FILE_STORAGE` | Isolated test-fixture controls, including the in-memory custom-field storage backend; do not set as production application configuration. |

The `PATH`, `TEMP`, `TMP`, `HOME`, `PROGRAMFILES`, and `LOCALAPPDATA` names referenced by scripts are operating-system environment variables, not EMS application settings.
