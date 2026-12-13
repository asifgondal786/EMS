# CHAT-3: Chat attachments and media storage design

## 1. Goal and scope

Add private, auditable file attachments to chat without turning the existing voice-note or task-proof routes into a general-purpose file server. Files must be validated, stored outside the database, authorized again on every download, and included in a tested backup/restore plan.

**CHAT-3 Phase 1 status:** implemented locally. Asif reports that staging migration `20261209120000_chat_attachments.sql` was applied on 2026-12-10; this was not independently verified because no remote database was accessed. Production migration is still pending.

## 2. Verified current implementation

- Both `server/routes/voice-notes.js` and `server/routes/task-proof.js` use `PRIVATE_MEDIA_DIR`; if it is unset, the root is `uploads/private-media`.
- Voice notes are written as `voice-<UUID>.webm` or `voice-<UUID>.m4a`. Task proof images use `<UUID>.jpg`, `.png`, or `.webp`. Both use exclusive file creation (`wx`) and request mode `0640`; directories are created recursively without an explicit mode.
- Each route accepts at most 2 MiB of decoded file bytes. `server/index.js` gives these JSON routes a 3 MiB body-parser limit to fit base64 overhead; the general JSON limit is 256 KiB. This is not a streaming upload path: the data URL and decoded bytes are held in memory.
- The voice client accepts `audio/webm` and `audio/mp4`, records at most 2 MiB, and queues the base64 data URL as an idempotent chat mutation when offline. IndexedDB stores the full request body in its `mutations` store. There is no aggregate outbox byte limit or quota-estimation/persistence call. A 2 MiB file is about 2.67 MiB after base64, before string/storage overhead.
- Task proof accepts JPEG, PNG, and WebP and is online-only. The browser attempts to resize/compress larger photos below 2 MiB.
- The server checks the declared MIME and data-URL MIME agree, then checks signatures: WebM EBML bytes, MP4 `ftyp`, JPEG/PNG signatures, and WebP `RIFF` plus `WEBP`. This is a useful format check, not full media parsing or malware scanning.
- Voice retrieval requires authentication, a real message reference, and access to that channel's department. Task proof retrieval requires task-department access and the task assignee or a department manager; auditors are denied. Both endpoints set `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.
- Message/task-event rows hold UUID references; the media bytes are not in PostgreSQL or SQLite. The current voice/task-proof routes do not persist a complete MIME/size/hash record. Failed database writes remove the newly written file, but there is no scheduled retention or orphan-file cleanup.
- Compose mounts host `./uploads` at `/app/uploads`. With the default root, media therefore persists at `<compose-project>/uploads/private-media`. `PRIVATE_MEDIA_DIR` can override the default; an override outside the bind mount would not persist across container replacement. `.dockerignore` and `.gitignore` exclude `uploads/` from the image build and Git.
- Voice notes use a private storage adapter: local disk on persistent hosts, or the private `ecms-chat-voice` Supabase Storage bucket when `VERCEL`, `SUPABASE_URL`, or `SUPABASE_SERVICE_ROLE_KEY` selects remote storage. The remote adapter requires HTTPS `SUPABASE_URL` and server-only `SUPABASE_SERVICE_ROLE_KEY`, checks the private bucket with a 60-second health cache, and never creates a public URL. Missing configuration or an unreachable/missing bucket keeps voice notes unavailable and returns `voice_notes_unavailable`; the authenticated channel playback route still checks channel access on every request. Existing rows with no storage key continue to resolve their legacy `voice-<UUID>.<ext>` files from local disk.
- Voice-note object keys are recorded in nullable `messages.voice_storage_key`; older messages remain `NULL`. SQLite upgrades use migration `013-voice-note-storage-key`; PostgreSQL upgrades use `20261213160000_voice_note_storage.sql`, which also creates/locks the dedicated bucket private. The migration does not change the existing `messages` RLS setting.
- Chat image/PDF attachments still fail closed on Vercel and remain unavailable until durable object storage and the separate scanner service are implemented. The UI now says they are not available yet rather than implying scanning is the only blocker. This does not change the ClamAV requirement for attachments.
- `server/backup.js` backs up SQLite database files only. The Compose backup profile uses `/app/data/backups`; it does not mount or copy `uploads`. PostgreSQL backups use database dumps and also do not contain filesystem media. The existing Clerical PDF adapter is a separate feature-specific private-storage path, not a general chat-attachment API.

## 3. Can existing storage be reused?

**Reuse the private filesystem root and deployment mount, not the current upload routes or message-pointer format.** Add a dedicated subdirectory such as `chat-attachments/` below the configured private media root. Keep task proof, legacy voice notes, and new chat attachments in distinct namespaces. Do not serve the directory through `express.static`.

General chat files need a metadata record linked to the message/channel, including server-generated object key, uploader, detected MIME, byte size, checksum, scan state, creation time, and expiry. The server, not the client filename, chooses the storage key. New records should become downloadable only after validation and any required scan succeeds. Existing voice-note references can remain readable through the current route during migration; do not assume an SQL-only migration can discover file extensions or bytes on disk.

## 4. Gaps to close before release

### Malware and quarantine

There is no antivirus or quarantine state today. Recommended approach: run an internal ClamAV daemon as a separate, resource-limited service/container on the same VPS network. Upload into a non-public quarantine directory, scan asynchronously, and mark the metadata row clean or rejected. Downloads and message previews must fail closed until clean; if the scanner is unavailable, keep the file quarantined and show a retryable status. ClamAV signature data consumes meaningful RAM and scans can spike CPU; measure actual resource use on the target Hetzner plan and cap worker concurrency. Do not send user files to a public third-party scanning service.

Scanner acceptance is not proof that a document is safe to open. Keep `nosniff`, never execute uploaded content, and serve PDFs/images as downloads or through a controlled viewer.

### Quotas, limits, and disk monitoring

The app has per-file limits for existing routes but no total-per-user, per-department, or global media quota; it does not alert on free bytes or inodes. Add limits before rollout. Monitor the mounted filesystem's used/free bytes, inodes, quarantine backlog, file count, scanner health, and failed uploads. Warn at a chosen threshold and stop accepting new uploads before the disk fills; preserve headroom for the database, logs, and OS.

### Retention and orphan cleanup

No retention job currently removes voice notes or task proof. New metadata should have `expires_at` and deletion state. A scheduled job should first mark expired objects, then delete files after a grace period, then remove metadata only after the delete is confirmed. A separate reconciliation pass should report database references with missing files and unreferenced files; it must not immediately delete an apparent orphan because a restore or in-flight write may be incomplete.

### Per-feature MIME and naming

Keep allowlists separate by feature. Initial recommendation:

- Chat images: JPEG, PNG, WebP.
- Chat documents: PDF only; verify `%PDF-`, scan, and force attachment download.
- Voice: WebM and MP4 audio, matching the current voice feature.
- Reject archives, HTML/SVG, executables, office macro formats, and unknown types in the first release.

MIME and extension supplied by the browser are hints only. Verify signature server-side and store using a random UUID plus server-selected extension. Preserve a normalized display filename only as metadata; never concatenate it into a filesystem path. Use separate feature directories and ensure resolved paths remain under the configured media root.

### Download authorization and browser caching

Recheck access on every request. Chat downloads must authorize the message and channel with the same department policy as chat reads; task proof must retain its assignee/manager restrictions. Do not expose public object URLs. Use authenticated streaming endpoints, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, and a server-generated `Content-Disposition` filename. A future short-lived signed URL is an alternative only if expiry, revocation, and leakage risks are accepted.

### Offline queue and browser quota

Today the voice recorder queues a base64 data URL in IndexedDB; general attachments are not implemented. IndexedDB capacity and eviction vary by browser, profile, and device, so there is no safe universal quota number. The app does not call `navigator.storage.estimate()` or request persistent storage. Do not add general file attachments to the offline outbox in the first release. Keep the existing 2 MiB voice-note queue only if its per-user pending-byte cap and clear warning are retained; measure quota behavior on supported browsers. A later offline phase should store `Blob` data rather than base64, cap aggregate queued bytes, show estimated usage, handle `QuotaExceededError`, and never delete another user's queue.

## 5. Recommended policy choices

| Decision | Options | Recommendation |
|---|---|---|
| Upload transport | Base64 JSON; multipart in memory; streamed multipart | Stream multipart to a temporary/quarantine file. Do not raise the global JSON limit or keep a large data URL in memory. |
| Per-file ceiling | Keep all files at 2 MiB; use one larger limit; separate by type | Keep voice at 2 MiB, allow images up to 5 MiB, and PDFs up to 10 MiB. Enforce limits while streaming and at the reverse proxy. |
| Initial types | Images only; images + PDF; images + PDF + voice | Images + PDF + existing voice formats. Keep SVG, archives, office files, and unknown types disallowed. |
| Antivirus | No scan; internal ClamAV; external scanning service | Internal ClamAV in quarantine, fail closed. No third-party file transfer. Confirm VPS RAM/CPU budget before enabling uploads. |
| Chat/voice retention | 30, 90, 365 days, or indefinite | 90 days from upload, with notice in the UI and an admin-configurable shorter value only. |
| Task-proof retention | 90, 365 days, or tied to task/audit retention | 365 days or the task's approved records-retention period, whichever Asif selects. Do not silently inherit the chat retention. |
| Quotas | No cap; per-user/per-department; global only | Enforce per-file plus per-user and global-volume caps. Initial proposal: 100 MiB per user and an admin-set department cap, subject to measuring available VPS disk. Reserve at least 15% free space; stop uploads at the configured hard threshold. |
| Offline files | Queue all; queue only voice; online-only | Keep current voice behavior with a pending-byte cap. General attachments remain online-only for the first release. |
| Storage layout | Flat directory; per-feature directories; object store | Reuse the persistent bind mount with `private-media/chat-attachments/` and `private-media/quarantine/`; move to private object storage only as a separate, reviewed change. |
| Backup | Database only; media only; coordinated database + media | Encrypted off-host media backup paired with PostgreSQL dump and a restore manifest/checksum. Database-only backups are insufficient for message attachments. |

The numeric quota and retention suggestions are starting policies, not facts about the current VPS. Confirm available disk/RAM and legal retention needs before implementation.

## 6. Proposed VPS layout and backup

Keep the Compose `./uploads:/app/uploads` bind mount on a persistent host filesystem. Default media remains under `/app/uploads/private-media`; set `PRIVATE_MEDIA_DIR` only to a path inside that mount. Store quarantine separately under the same persistent root but outside any static web root. Do not bake uploads into the Docker image or commit them.

Add a dedicated media backup job for the host `uploads/` tree. It should:

1. Copy only expected media and metadata, not temporary partial uploads.
2. Encrypt before off-host transfer and restrict access to the backup account.
3. Record a manifest with object key, size, and SHA-256; pair it with the database dump/snapshot taken for the same recovery point.
4. Apply separate backup retention, alert on missed runs, and run periodic restore drills into an isolated directory and database.

The current SQLite backup profile is not a media backup. The PostgreSQL `pg_dump` scripts also cannot back up these local files. Losing or independently restoring either side can produce missing references or orphaned media.

## 7. Delivery phases (one agent session per phase)

1. **Metadata schema and authorization model - migration required.** Add a new additive migration for chat attachment metadata and scan/retention states; keep SQLite and PostgreSQL definitions aligned, add RLS and indexes, and update the canonical schema. Do not modify applied migrations. Test migration verification, RLS, unique object keys, valid message/channel relationships, and migration rollback/re-run expectations.
2. **Private upload pipeline - no new migration if Phase 1 schema is complete.** Add streamed multipart upload, feature-specific allowlists, size/signature/hash checks, server-generated paths, quarantine state, cleanup of interrupted writes, and authenticated download endpoints. Test oversized/chunked uploads, spoofed MIME, invalid signatures, traversal filenames, disk-write failures, inaccessible departments, auditor/role restrictions, no-store headers, and idempotent retries.
3. **Scanner and safe publication - no new migration if scan state was included in Phase 1.** Add an internal scanner adapter with bounded workers and fail-closed behavior; publish only clean files. Test scanner unavailable/timeout, clean/infected/unsupported results, duplicate jobs, quarantine isolation, retries, and resource limits.
4. **Chat UI and voice integration - no SQL migration expected.** Add upload progress, scan status, safe download/play controls, and clear size/type errors. Preserve legacy voice-note reads while new files use metadata. Test two users and cross-department denial, RTL/mobile layout, online upload, voice playback, and no broken old messages.
5. **Retention, quota, monitoring, and backup - migration only if policy fields were omitted from Phase 1.** Add scheduled expiry/orphan reconciliation, disk and scanner alerts, per-user/department quotas, media backup, and restore procedure. Test boundary dates, missing/orphaned files, disk-full behavior, recoverability, checksum verification, and a database-plus-media restore drill.
6. **Optional offline attachment support - separate later session; no server migration expected if metadata is stable.** Only proceed after quota testing. Store binary `Blob`s in a versioned IndexedDB object store, impose aggregate byte/count limits, show usage and deletion warnings, and replay uploads idempotently after online password re-authentication. Test quota exhaustion, tab restart, storage eviction, ordered retry, duplicate replay, and user isolation.

## 8. Earlier recommendations (superseded by dated decisions below)

1. **Kya upload hoga?** Recommendation: chat images, PDF, and voice; no SVG, office files, archives, or executables.
2. **Per-file limits?** Recommendation: voice 2 MiB, image 5 MiB, PDF 10 MiB, enforced during streaming and at proxy level.
3. **Retention?** Recommendation: chat/voice 90 days; task proof 365 days or the approved task-record period. Confirm legal/customer requirements.
4. **Antivirus?** Recommendation: internal ClamAV quarantine scanner; block publishing if scanner is down. Confirm the VPS has enough RAM/CPU after measuring the actual scanner.
5. **Quota?** Recommendation: start at 100 MiB per user plus a global disk guard, then adjust after checking the VPS volume. Confirm department cap and low-disk thresholds.
6. **Offline attachments?** Recommendation: general files online-only first; keep current 2 MiB voice queue only with an aggregate per-user queue limit and explicit data-loss warning.
7. **Backup target/retention?** Recommendation: encrypted off-host backup of `uploads/`, paired with database snapshots and checksum-based restore drills. Choose destination, retention period, and recovery-point objective.
8. **Who may upload/download?** Recommendation: inherit chat channel visibility for chat files and keep task-proof assignee/department-manager policy. Confirm whether auditors may read voice/files; current voice reads allow channel readers while task proof denies auditors.
9. **Legacy media migration?** Recommendation: leave existing UUID-based voice notes and task-proof events readable; use new metadata for new attachments, then plan a separately tested backfill if a unified media table is needed.

## 9. Decisions (Asif, 2026-12-09)

These decisions supersede conflicting recommendations above for CHAT-3 Phase 1:

1. **Types:** The initial release accepts JPEG, PNG, and WebP images plus the existing voice-note formats. PDF is listed as a future type but disabled by `CHAT_ATTACHMENT_PDF_ENABLED=false` by default.
2. **Size:** Existing voice notes remain capped at 2 MiB; images are capped server-side at 5 MiB. The optional future PDF limit follows the earlier 10 MiB proposal and only applies if its explicit feature flag is enabled.
3. **Validation:** Do not trust the MIME header alone. Match file signatures, MIME, and an extension allowlist; generate storage names on the server. Keep only a sanitized original filename as metadata.
4. **Retention:** Do not automatically delete attachments. Retention policy is deferred.
5. **Antivirus:** Scanning fails closed. The Phase 1 client interface uses the internal ClamAV-compatible `INSTREAM` protocol; no daemon is installed in this phase. Missing, unreachable, or failing scanner means quarantine/rejection and no serving. The authenticated capability endpoint only enables the upload control when the attachment tables are present and a ClamAV-compatible `PING` responds; it reveals no scanner address or credentials. Tests use local scanner fixtures.
6. **Quota and disk floor:** Enforce a configurable 100 MiB per-user quota and a configurable free-space floor. The default floor is 15% of the media volume, following the earlier disk-headroom recommendation; it can be changed with `CHAT_ATTACHMENT_MIN_FREE_PERCENT`.
7. **Offline:** New image attachments are online-only and show a disabled control with an explanation offline. Existing voice-note offline queuing is unchanged.
8. **Backup:** Add the encrypted off-host media backup design hook only. Do not select or hardcode a destination or retention period.
9. **Access:** Upload permission matches chat-send permission; auditors remain read-only. Downloads recheck the user's channel visibility every time. No public/static media serving.
10. **Legacy media:** Existing voice-note and task-proof files stay in place and keep their current routes. New metadata applies only to new chat attachments.
11. **Scanner-off UX:** When scanner health or attachment-table readiness fails, the online image-attachment control is disabled with a clear reason. The server still rejects uploads when scanning is unavailable. Offline upload remains disabled, and the existing voice-note recorder/queue is unchanged.
12. **Delete permissions:** An uploader may delete their own attachment. A department manager may delete only a lower-ranked uploader's attachment in a department they manage. Rank order is owner (4), head (3), supervisor (2), and staff/field (1); equal- or higher-ranked uploaders cannot be deleted by that manager. Auditor and IT administrator are not allowed to delete attachments. Owners retain their existing cross-department management scope. There is no chat-message delete endpoint; this attachment rule does not alter message behavior.
13. **Auditor scope:** Auditors can read attachments in every channel they can read, matching `seesAllDepts` and existing voice-note read access, but cannot upload or delete.

## 10. Phase 1 implementation boundary

Phase 1 includes additive SQLite/Postgres metadata and quota tables, private streamed upload/download/delete endpoints, signature and size checks, ClamAV-compatible fail-closed scanning and quarantine state, channel authorization, and the online-only chat image control. It does not include scheduled retention, automatic cleanup, a running ClamAV daemon, off-host backup execution, or offline attachment queuing. The SQLite and Postgres schemas are additive; existing voice and task-proof rows/files are not backfilled or moved.

If application code is deployed before the attachment migration, chat listing/sending (including idempotent offline text replay), voice notes, task proof, dashboard, and logout remain usable. The capability response disables attachments, and attachment upload/download/delete endpoints return 503 until both metadata tables exist. The table-readiness check runs before the message idempotency transaction so a missing PostgreSQL table cannot abort a chat transaction. Production rollout should still apply the migration and verify it before deploying code.

## 11. Risks and weak points

- Current files are outside both database backup systems. A database restore alone can point at absent files; a media restore alone can leave orphans.
- The application has a fail-closed ClamAV-compatible scanner adapter, an authenticated point-in-time capability ping, and per-user quota/disk-floor enforcement, but no scanner daemon, continuous scanner health monitor, retention job, orphan reconciliation, free-disk alert, or media backup is installed.
- MIME/signature checks detect common format mismatch but do not prove a file is safe or structurally valid. PDF and media parsers remain attack surfaces.
- Base64 JSON raises memory and wire size; concurrent uploads can create memory/CPU pressure before the 2 MiB decoded limit is checked.
- IndexedDB can be evicted or cleared and its quota varies. Offline voice notes can be lost with browser storage; large general files should not be queued without bounded storage and explicit warnings.
- Quarantine can fill disk if scanning stalls. Fail-closed behavior must be paired with backlog alerts and an operator cleanup/retry policy.
- A compromised authorized account can upload harmful but valid files. Server-side authorization does not make file content trustworthy.
- File deletion and backups do not guarantee physical erasure on SSDs, snapshots, or off-host backup versions. Retention and backup expiry must be aligned.
- Raising file limits without reverse-proxy, streaming, scanner-concurrency, and disk-quota limits can turn uploads into a denial-of-service vector.
