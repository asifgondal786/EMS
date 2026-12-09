# CHAT-3 Phase 1: staging migration apply

This note is an operator procedure. The migration has not been applied to staging by this change.

## Migration

- File: `supabase/migrations/20261209120000_chat_attachments.sql`
- Adds `chat_attachments` metadata, `chat_attachment_quotas` accounting, two lookup indexes, and enables RLS on both tables. It does not alter messages or move legacy voice/task-proof media.
- Apply once using the existing Supabase migration process after reviewing the deployment backup and change window.

## Rollback / restore

The migration has no automatic down migration. Prefer restoring the pre-migration database snapshot and its paired media snapshot if rollback is required. Stop attachment uploads first and preserve both snapshots.

If staging confirms that no attachment metadata or quota data needs to be retained, a reviewed manual rollback may drop `public.chat_attachments` first and then `public.chat_attachment_quotas`. Do not remove the media directory as part of this database rollback; verify and preserve it separately.

## Five post-apply checks

1. Confirm the migration marker is present once and reapplying the migration completes without error.
2. Confirm both tables, their foreign keys/check constraints, and both attachment indexes exist.
3. Confirm RLS is enabled on both tables and the public Data API has no newly granted access or policies.
4. With the scanner endpoint absent/unreachable, confirm an upload is rejected/quarantined and every download remains unavailable; do not enable uploads until the internal scanner is ready.
5. Confirm existing chat voice-note playback and task-proof retrieval still work, and that no legacy media path or file was changed.

## Configuration and backup decisions

The application defaults to a 100 MiB per-user quota and a 15% free-space floor. `CHAT_ATTACHMENT_SCANNER_HOST` and its port must point to an internal ClamAV-compatible scanner before uploads can be published. No off-host backup destination or backup retention period is configured here; Asif must decide both before media is considered recoverable.
