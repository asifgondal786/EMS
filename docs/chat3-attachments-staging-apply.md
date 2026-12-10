# CHAT-3 Phase 1: staging migration apply

This note is an operator procedure. The migration has not been applied to staging by this change.

## Migration

- File: `supabase/migrations/20261209120000_chat_attachments.sql`
- Adds `chat_attachments` metadata, `chat_attachment_quotas` accounting, two lookup indexes, and enables RLS on both tables. It does not alter messages or move legacy voice/task-proof media.

## Apply sequence

1. Schedule a staging maintenance window and pause application writes/uploads.
2. Take a staging database snapshot and verify its completion and restore point. Back up the current private-media directory as a separate snapshot; the database snapshot does not contain media. Keep both backups outside the application host if that is the approved staging backup practice.
3. Record the current migration marker and confirm the exact migration filename below has not already been applied.
4. Apply only `20261209120000_chat_attachments.sql` with the established staging migration process; do not edit previously applied migrations.
5. Run the five checks below before resuming uploads or considering the migration ready.

## Rollback / restore

The migration has no automatic down migration. Prefer restoring the pre-migration database snapshot if rollback is required. Stop attachment uploads first and preserve both database and paired media snapshots; they represent one recovery point.

If staging confirms that no attachment metadata or quota data needs to be retained, a reviewed manual rollback may run `DROP TABLE public.chat_attachments;` followed by `DROP TABLE public.chat_attachment_quotas;` in a transaction. Then remove the migration marker for this exact filename. Do not remove the media directory as part of this database rollback; verify and preserve it separately. If either table contains data that must be retained, restore the pre-migration database snapshot instead of dropping the tables.

## Five post-apply checks

1. Confirm the migration marker is present once and reapplying the migration completes without error (all DDL is guarded for repeat application).
2. Confirm both tables, their foreign keys/check constraints, and both attachment indexes exist.
3. Confirm RLS is enabled on both tables and the public Data API has no newly granted access or policies.
4. With the scanner endpoint absent/unreachable, confirm an upload is rejected/quarantined and every download remains unavailable; do not enable uploads until the internal scanner is ready.
5. Confirm existing chat voice-note playback and task-proof retrieval still work, no legacy media path or file was changed, and newly created attachment files on the target host are mode `0640` under a non-public media directory. Do not use Windows file-mode reporting as proof of the target host's permissions.

## Configuration and backup decisions

The application defaults to a 100 MiB per-user quota and a 15% free-space floor. `CHAT_ATTACHMENT_SCANNER_HOST` and its port must point to an internal ClamAV-compatible scanner before uploads can be published. No off-host backup destination or backup retention period is configured here; Asif must decide both before media is considered recoverable.
