# Offline device PIN unlock - design proposal

Status: VAULT-1 adds a standalone WebCrypto format/KDF prototype and tests. VAULT-2 adds an unused storage/state-machine layer and adapter tests. VAULT-3 adds a default-off plaintext migration and tests. VAULT-4 adds a default-off encrypted session-snapshot manager and app wiring. The vault feature remains disabled by default; no server, schema, session authorization, or PIN UI integration is included. The server-side device-management slice is implemented by PR #53; client vault enrollment and unlock UI remain approval-gated.

## 1. Goal and non-goals

### Goal

Let an enrolled device unlock its own encrypted local vault while offline, using a device PIN. The user can:

- Read a bounded cache of chat messages that was downloaded while online.
- See their pending text-chat outbox and add supported text messages, notice acknowledgements, and read-cursor updates to it.
- Keep pending operations locally until they complete a normal authenticated sync.

The PIN unlocks local data only. It is not a server login, does not mint or restore an access token, and does not authorize an API request.

### Non-goals

- Fetching new server data, checking current permissions, or synchronizing while offline.
- Offline voice recording, voice playback, general file attachments, or other media. Voice-note audio is not cached today.
- Admin/configuration work, employee management, or other non-chat modules.
- Password recovery or recovery of an encrypted vault after the PIN and wrapped key are lost.
- Protecting data from code already executing in the origin, a compromised browser/OS, or an attacker who has both the device and its PIN.

## 2. Current behavior this design builds on

- `public/app.js` keeps the access JWT in `sessionStorage`. `boot()` first attempts refresh if there is no in-memory token; when the current tab has a token but API access fails, `restoreOfflineSession()` can restore a minimal session snapshot from `sessionStorage` and show cached chat read-only. That snapshot contains user and department display/role information; it is not server authorization.
- `public/offline-store.js` stores the per-user chat cache and ordered mutation outbox in IndexedDB database `ecms-offline`. Confirmed chat history is capped at 60 messages per channel. Tokens are not stored there.
- `public/sw.js` caches only the public app shell, not authenticated API responses.
- Login uses `/api/auth/login`. A normal access JWT lasts 15 minutes; the rotating refresh session defaults to 7 days. Kiosk PIN login is a separate server login and uses an 8-hour session. The refresh cookie is `HttpOnly`, `SameSite=Strict`, scoped to `/api/auth`, and `Secure` in production.
- `/api/auth/logout` revokes the refresh session and expires the cookie. Confirmed logout persists a local marker and retries server revocation before refresh or a new login; each client request times out after 15 seconds, and a stale rotated cookie still revokes its active session. While offline, the cookie cannot be revoked until connectivity returns.

The proposed device PIN must remain distinct from the existing kiosk PIN: the kiosk PIN is checked by the server and creates a server session; the offline device PIN is checked locally and must never create one.

## 3. Threat model and security boundaries

| Threat | What the design helps with | What it does not solve |
|---|---|---|
| Lost or stolen device | Keep the vault locked by default after startup/backgrounding; encrypt cached chat and outbox with a random DEK; allow online device revocation and short retention. | A device that remains offline cannot receive revocation. A short PIN and copied vault permit offline guessing; local wipe is not a remote wipe. |
| Shared device/profile | Isolate records by user and device; require an explicit unlock; lock on user switch, idle, or background; do not inspect, sync, or delete another user's queue. | Another person using the same OS account can inspect an unlocked browser, install extensions, or copy browser storage. IndexedDB does not provide OS-user isolation. |
| Stolen IndexedDB/profile copy | Encrypt the full chat and outbox payload; keep the DEK wrapped by a key derived from a salted, deliberately slow PIN KDF; bind ciphertext to user/device/record metadata. | A copied vault can be attacked offline. Client-side backoff can be rolled back with the database copy; metadata still leaks approximate record count and timing. |
| PIN brute force | Use a random per-device salt, benchmarked slow KDF, a blocklist, uniform unlock errors, and local backoff/wipe policy. | A short numeric PIN has limited entropy. A determined attacker can clone/reset local state and parallelize guesses; this is not server-enforced account lockout. |
| XSS or malicious same-origin code | Encryption protects storage while locked; preserve output escaping, CSP, dependency review, and do not render decrypted content before successful unlock. | Script executing in the origin while unlocked can read plaintext, capture the PIN, or use the authenticated browser. Client-side encryption is not an XSS boundary. |
| Malware / compromised OS | A locked vault raises the bar for casual inspection of browser storage. | Keyloggers can capture the PIN; malware can inspect process memory, browser internals, screenshots, and content after unlock. |
| Shoulder surfing | Mask PIN input, never display it, avoid autocomplete, and provide a clear manual lock control. | Someone observing PIN entry or an unlocked screen can learn the PIN or cached messages. |

Use OS disk encryption and a private OS account as the primary device-level controls. Do not describe the browser PIN as equivalent to full-disk encryption.

## 4. Crypto and IndexedDB format

### Key setup

1. Generate a random 256-bit data-encryption key (DEK) using `crypto.getRandomValues`.
2. Generate a per-device random salt of at least 16 bytes. Never reuse a salt across devices or vault re-enrollments.
3. Derive the wrapping key from the PIN with WebCrypto PBKDF2-HMAC-SHA-256, using the salt and a versioned work factor. Start at 600,000 iterations, benchmark on the slowest supported device, and record the KDF/version/iteration count. The KDF output is the AES key; do not store a separate PIN hash/verifier, which would provide another offline guessing oracle. The authenticated unwrap operation is the local PIN check. Do not silently downgrade parameters. Accept only numeric PINs of 6–8 digits. Reject common/easy values such as `123456`, `000000`, all-identical digits, and simple ascending/descending sequences. WebCrypto has PBKDF2 but no built-in Argon2; adding a WASM Argon2 implementation needs a separate supply-chain, performance, and memory review.
4. Wrap the DEK with AES-GCM-256 under the derived key using a fresh 96-bit IV and 128-bit authentication tag. Store only the salt, KDF parameters, wrap IV, and wrapped DEK; never store the PIN or derived wrapping key.
5. Import the unlocked DEK as a non-extractable AES-GCM key for record operations. Keep it only in memory while unlocked; do not persist a plaintext DEK or a reusable derived key in IndexedDB.

The wrapping key is a salted, slow PIN-derived cryptographic key, not an authentication credential. Enrollment and unlock must be benchmarked on low-end supported Android hardware. Set a documented minimum KDF cost; if a future version changes that cost, version the format and require an explicit migration rather than silently weakening it. Failed unwraps must return the same user-visible error whether the PIN is wrong or vault metadata is damaged.

### Encrypt-at-rest records

Encrypt the full sensitive payload of every `chat_cache` and `mutations` record, including message bodies, channel names/IDs, user display data, queued request URL/method/body, client IDs, and acknowledgements. Use a fresh random 96-bit IV for each encryption under a DEK. Bind the ciphertext with AES-GCM additional authenticated data (AAD) containing the format version, device ID, user ID, record type, and opaque record key; tampered or cross-record ciphertext must fail closed.

Keep only what IndexedDB needs to find and order encrypted records outside the ciphertext: opaque record key, vault/device ID, record type, queue sequence, IV, ciphertext, and format version. These fields still leak activity volume and approximate timing. Prefer not to expose channel IDs, message text, endpoints, or names as indexes. AAD is authenticated, not secret.

The vault metadata itself is necessarily available before unlock and must contain only bootstrap data: format/KDF parameters, salt, wrapped DEK, device ID, and local attempt/backoff state. It contains no token, PIN, message, or recovery secret.

### Existing plaintext data

Enrollment must convert existing plaintext v2 cache/outbox records before it reports the vault enabled:

- Pause queue writes and take a consistent snapshot.
- Encrypt all records into the new format, verify they decrypt and match the snapshot, then commit the encrypted format and remove the plaintext records.
- Resume writes only after the encrypted state is committed. A crash or quota/crypto error must not leave the UI claiming protection while plaintext is still usable.
- If conversion fails, do not enable PIN unlock. Preserve the plaintext cache/outbox and offer an explicit-confirmation retry after the cause is resolved; never offer an automatic or implicit clear, and never silently discard pending messages.

IndexedDB cannot guarantee forensic erasure. Old browser/OS snapshots, backups, storage copies, or flash blocks may retain plaintext written before enrollment.

## 5. Enrollment flow and audit (online only)

1. User signs in online with the normal account password. Do not allow enrollment from a kiosk-PIN session or from a PIN-unlocked/offline state.
2. Require a fresh password confirmation for enrollment; rate-limit the server endpoint. Ask for a recognizable device name, such as "Front desk laptop". Never accept enrollment from a kiosk-PIN session or an offline-unlocked vault.
3. Client asks the server to enroll the device. The owner-controlled, default-off policy is exposed by `GET/PUT /api/auth/offline-policy`. PR #53 implemented password-confirmed owner management endpoints:
   - `POST /api/auth/offline-devices` - owner enrolls an eligible user and device name; returns a non-secret device ID and status.
   - `GET /api/auth/offline-devices` - owner sees device metadata; auditor sees redacted lifecycle timestamps only.
   - `POST /api/auth/offline-devices/:id/replace` - owner replacement revokes the old device and bound sessions first.
   - `POST /api/auth/offline-devices/:id/revoke` - owner password-confirmed revocation.
4. Server stores no PIN, PIN hash, salt, wrapped DEK, or plaintext chat data. The client generates the DEK, wraps it with the PIN-derived key, migrates local cache/outbox, and only then marks the local vault enrolled. If local crypto or migration fails, revoke the just-created server record.
5. Require a previously cached app shell and a successfully encrypted vault before advertising offline unlock.

### Audit and device lifecycle

- Audit successful enrollment, replacement/revocation, policy changes, and server-side device/session binding changes. Include actor, opaque device ID, user ID, timestamp, and the change reason; never include a PIN, PIN-derived value, DEK, wrapped DEK, salt, token, or cached message text.
- Device management is owner-only for mutation. The owner sees device names and lifecycle timestamps; auditor listing is redacted. Other roles receive 403. Future self-service enrollment must not allow one user to browse or mutate another user's vault metadata.
- Enrolling a replacement must be transactional: revoke the old device and all refresh sessions bound to it before the new device can become active. Return an explicit result if session revocation or local vault conversion fails; never report enrollment success while the old device remains active.
- Record only successful unlock/re-authentication as a server last-seen event after reconnect. Offline PIN failures stay local; do not send PIN attempts or cached content to the server. Rate-limit password-confirmed enrollment/revocation endpoints and audit denied or suspicious device-management requests without recording secrets.
- Revocation blocks future refresh/session use as soon as the server processes it. The next successful online contact must compare device status and policy before any outbox replay; an offline device cannot be remotely erased until it reconnects.

### Proposed server data

Names are proposals to validate against the schema during implementation:

- New `offline_login_devices`: UUID ID, `user_id` FK, display name, created/last-seen timestamps, and `revoked_at`. No PIN or cryptographic secret.
- Add nullable `device_id` FK to `auth_sessions` so a device can be associated with sessions and all of its refresh/access sessions can be revoked together.
- Store the current single-organization enable flag and maximum age in the existing Phase 1 `offline_login_policy` row (`id=1`); the owner-only `/api/auth/offline-policy` API exposes it. Role eligibility stays a fixed server-side allowlist, not a client-editable policy field.
- Add an index for active devices by user and sessions by device. Add audit events for enroll, rename, revoke, and policy changes.

The SQLite migration runner and a new additive Postgres migration/schema update must stay in parity. These tables are server-only: enable PostgreSQL RLS and add no public Data API policies. EMS connects with its server database role and authenticates users through its own sessions; there is no Supabase Auth user identity for `auth.uid()` policies to bind to. Routes must enforce ownership and role checks. Adding Supabase Auth identity mapping would require a separate architecture decision.

## 6. Offline unlock and reconnect

### Cold offline unlock

1. The browser loads the previously cached public shell. Without the shell, this page cannot run offline.
2. If the access token/session snapshot is absent, show a distinct "Unlock this device" screen only when a local enrolled vault exists. Do not treat an ordinary login form or a server refresh-cookie attempt as PIN unlock.
3. User enters the device PIN. Derive the wrapping key, authenticate/decrypt the wrapped DEK, then decrypt the user snapshot and cached chat. A wrong PIN or authentication-tag failure does not expose partial plaintext.
4. Set an in-memory `offlineVaultUnlocked` state. Allow cached chat reading and supported local text/ack/read-cursor queue operations. Mark everything as offline and pending; do not call protected APIs or present the PIN as an authenticated session.
5. Never create an access token, refresh token, JWT, or server session from the PIN. Do not write tokens to IndexedDB or persist the offline-unlocked state as authentication.

The offline UI must not display stale role/channel data as current authorization. It is only a local snapshot. Hide admin/configuration actions and clearly show when the data was last refreshed.

### Reconnect

- A PIN unlock alone never triggers replay. On connectivity, require normal online password authentication (not the device PIN and not silent refresh-cookie restoration) before syncing.
- Server re-checks account status, current role/department access, organization policy, and device revocation. Bind the new authenticated session to the registered device ID. If revoked or no longer permitted, wipe the local vault and do not replay.
- Only after successful full authentication may the client decrypt and replay the ordered outbox. Replay in the existing per-channel order and preserve idempotency keys/client IDs. Backfill history after replay and reconcile by client ID.
- On a transient network/5xx failure, keep the mutation and expose retry. On authorization failure (401/403), changed role/department, revoked device, disabled policy, or expired retention, stop replay and require the appropriate online sign-in/re-enrollment flow. Do not treat authorization failures as retryable connectivity errors.
- Preserve validation, conflict, and authorization failures for a clear user decision. Show the server's safe error and the pending operation; offer retry only where meaningful, or explicit discard. Never silently overwrite server data or discard an unsent message. For duplicate client IDs, use the existing idempotent replay/reconciliation behavior rather than creating a second message.
- A newly fetched channel/message snapshot must be authorized by the server before entering the cache. A PIN-unlocked role/channel snapshot remains stale display data and cannot authorize a fetch, mutation, or module route.
- A normal same-tab session with a valid access token continues using the existing authenticated flow. The new cold-offline PIN path must not bypass or weaken it.

## 7. Lockout, wipe, and idle lock

Apply the decided policy per local vault: the first two consecutive incorrect PINs do not add a timed delay; the third starts a 10-minute local lock. The account is not blocked. Further wrong attempts must not shorten or reset an active lock. On the fifth total incorrect PIN, clearly warn that one more incorrect attempt will erase the vault, cached chat, and unsent messages. On six total incorrect attempts, wipe the wrapped DEK, vault, cache, and outbox, then require online password login and enrollment again. Never silently lose queued messages before the sixth failure. A successful unlock resets the consecutive-failure count; changing the PIN requires online password re-authentication.

Persist the attempt count and lock deadline in a versioned, integrity-checked attempt journal outside the encrypted records so the local UI can enforce the policy. The journal is checked before every state transition and any invalid shape/signature fails closed. This remains a deterrent, not tamper-proof: copied IndexedDB state can be reset or modified, enabling offline brute-force against a copied vault. Persisted lock deadlines depend on the device clock and can be weakened by an attacker who changes local storage or time. Use bounded backoff state and a monotonic timer while the app remains open, while persisting a wall-clock deadline for restart recovery. Restart discards the in-memory monotonic timer, so a forward device-clock change after restart can make the persisted wall-clock lock expire earlier than intended. Do not make the user wait longer than the documented lockout due solely to clock anomalies; record uncertainty and require online revalidation if the clock moves backwards more than five minutes.

Provide a manual **Lock device** action. Lock after five minutes of inactivity or when the app has been backgrounded for five minutes. On lock, remove decrypted chat from the DOM, stop rendering, drop references to the key and plaintext data, and require the PIN again. Do not keep sensitive strings in logs, error reports, clipboard, browser notifications, or service-worker caches. JavaScript cannot promise immediate zeroization of garbage-collected memory.

The vault and cache have an absolute maximum age of seven days from the last successful online password re-authentication/validation. The owner may set a shorter maximum through the global policy, but cannot increase it beyond seven days. At expiry, lock the vault and require online password login plus server device/policy revalidation before any further access or replay. A successful revalidation may start a new age window; preserve the unsent outbox throughout. Expiry alone must not delete pending messages. Clearing IndexedDB alone is not proof of secure physical erasure.

Explicit **Sign out and erase this device** must, after confirmation, delete the local DEK wrapper, encrypted chat cache, and queued mutations for that user/device. Preserve only a minimal `pending_server_logout` marker until the server confirms revocation (see next section). Clearing IndexedDB alone is not proof of secure physical erasure.

## 8. Offline logout and server revocation

Offline logout cannot revoke a remote refresh session immediately: the current logout route needs a network request to revoke `auth_sessions` and expire the `HttpOnly` cookie. Client JavaScript cannot directly delete that cookie.

Current behavior after SEC-1 and UX-2, verified from `public/app.js`, `public/offline-store.js`, and `server/auth.js`:

1. After the user confirms logout, the client clears only that user's chat cache and outbox, writes a durable IndexedDB `pending-logout` marker containing the user ID, and clears the access state. The marker is origin-wide rather than keyed by account, so another account cannot sign in while the old server logout is unconfirmed.
2. `boot()` checks the marker before refresh or offline-session restoration. With a marker present, the login form remains visible and enabled with a status message; there is no manual retry button. Logout is retried at boot, on the browser's `online` event, and before password or kiosk login submission.
3. If the server logout request fails or exceeds the 15-second client timeout, the marker remains, refresh/session restoration and login are blocked, and the status explains that retry will occur automatically. If a login submission triggers a successful retry, the marker is cleared and that same submission continues to `/api/auth/login`. The prior session is never restored.
4. The marker is removed only after the logout endpoint returns success. The pending path also clears the marked user's local cache/outbox before retrying; it does not touch another user's records. Clearing local browser/site data can still remove the marker.
5. A normal password login sets a new `ecms_refresh` cookie using the same cookie name and path, so the browser replaces any same-scope cookie. The login route also attempts to revoke the session represented by the old cookie. Logout revokes an active session by its parsed session ID even if the cookie secret is stale after token rotation. This replacement is not a substitute for pending-logout processing: the app must first confirm server logout, because the old cookie otherwise remains valid.

If the browser closes or remains offline, the server-side refresh session may remain valid until expiry: seven days for normal login or eight hours for kiosk login. The UI must not imply that remote revocation happened while offline. After connectivity returns, an online event or the next boot/login attempt retries revocation before session restoration.

Server-side device revoke and revocation of sessions bound to a device are implemented for the owner after online password confirmation (PR #53). Offline PIN enrollment and unlock are still future client-vault work and are not part of SEC-1/UX-2. A device that never reconnects cannot be remotely wiped. The logout marker is best-effort local state: clearing all site data can remove it, leaving the server cookie valid until expiry or a separate server-side revoke.

The marker is best-effort local state: clearing all site data may also remove it. Server session expiry and device/session revocation are the backstop, not an instantaneous offline guarantee.

## 9. Roles, policy, and data minimization

- Default policy is **off**. The owner alone can view or change the global policy using the implemented `/api/auth/offline-policy` endpoints. The code-defined roles are `owner`, `head`, `supervisor`, `staff`, `field`, `auditor`, and `itadmin` (`server/routes/org.js`). Only `head`, `supervisor`, `staff`, and `field` may enroll, and only for their own account and department-scoped data. Department operators map to `staff` or `field`; there is no separate `operator` role. `owner`, `itadmin`, and `auditor` are explicitly ineligible. Owners/admins may manage the global policy online but must not use offline PIN unlock; no admin/configuration action is available offline.
- Policy changes are audited. Disabling the policy blocks future enrollments and requires an enrolled device to wipe its vault, cache, and outbox at its next authenticated online contact; it cannot receive this instruction while offline. PR #53 implements server-side policy/device management; the client vault, offline unlock and local wipe behavior are not implemented.
- Cache only the latest 60 confirmed messages per authorized channel and enforce the seven-day maximum age for the whole vault/outbox. The owner may lower this limit through the policy, never raise it. Cache the minimum channel list needed to open chat and prune expired records on sync and enrollment.
- Do not cache voice audio, task data, profile secrets, access/refresh tokens, credentials, or general attachments for PIN unlock. Keep the text outbox bounded; show queue size and age, and require explicit user choice before clearing pending work.
- Encrypt user IDs and channel IDs inside payloads where practical; the bootstrap device ID and minimal routing metadata remain visible. Review metadata leakage before implementation.
- Permit one active enrolled device per user. Enrolling another device revokes the existing device and its bound server sessions; the old device can only wipe its local vault when it next reconnects.
- Require online password re-authentication before syncing after a PIN unlock. If another user logs into the same browser, lock the previous user's vault but do not read, sync, or delete their queue/cache. Keep encrypted data isolated per user/device.

## 10. Implementation phases (one agent session per phase)

1. **Schema and policy:** the policy/device/session foundation is already implemented by PRs #43 and #53. Reuse it; do not add a schema field for the client-enforced PIN format or a migration for the existing seven-day maximum. If later implementation proves a new server-side field is essential, require a separately reviewed additive SQLite/PostgreSQL migration and tests.
2. **Device management and session binding:** implemented by PR #53. Client-vault work must continue to test refresh rotation, owner-only management, fixed role eligibility, replacement revocation, and audit behavior without weakening those server checks.
3. **Encrypted IndexedDB vault:** implement versioned KDF/wrap/encrypt/decrypt helpers and safe plaintext-to-ciphertext conversion. Enforce numeric PINs of 6–8 digits, the accepted blocklist, per-vault attempt state, seven-day expiry behavior, and preservation of other users' encrypted records. Unit-test tamper, wrong AAD, wrong PIN, interrupted migration, quota failure, expiry, ordering, and no-token-at-rest.
4. **Enrollment and offline unlock UI:** implement the one-device enrollment flow, PIN setup/unlock, five-minute idle lock, the third-attempt ten-minute lock, fifth-attempt unsent-message warning, and sixth-attempt wipe. Playwright-test cold offline unlock and verify no server session/token is created.
5. **Logout/revocation lifecycle:** integrate PIN-vault erasure with the existing SEC-1/UX-2 `pending-logout` marker, then add server-side device binding/revocation and wipe-on-reconnect behavior. Test offline logout, browser restart, retained refresh cookie, forced password prompt, failed logout retry, device revoke, and no automatic session restore.
6. **Chat sync and user switching:** require online password re-authentication before replay; test ordered replay, conflicts, backfill, role/department changes, policy disable -> next-online wipe, and switching users without touching the previous user's queue/cache.
7. **Security and release review:** run a headed Playwright offline matrix, two-user privacy checks, local lockout and copied-storage-reset demonstrations, device-clock rollback checks, XSS threat review, migration checks, KDF benchmarks, and documentation review. Do not release until accepted data-loss cases and limitations are explicit.

## 11. Decisions (Asif, 2026-12-09)

| Decision | Accepted behavior |
|---|---|
| PIN | Numeric only, 6–8 digits. Reject `123456`, `000000`, repeated-digit PINs, and simple ascending/descending sequences. |
| Failed attempts | Incorrect attempt 3 starts a 10-minute local lock. Before the sixth wrong attempt, show a clear English and Urdu warning that it will wipe the vault, cache, and unsent messages. Attempt 6 wipes all three; then require online password login and enrollment again. Never lock the account. |
| Allowed roles | Allow code roles `head`, `supervisor`, `staff`, `field` within their department. There is no `operator` role identifier; operators map to `staff`/`field`. Deny `owner`, `itadmin`, `auditor`, and any broad-access role. |
| Owner policy toggle | Off by default. Only the owner may disable it; enrolled devices wipe their vault/cache/outbox on their next authenticated online connection. |
| Retention | Vault/cache maximum seven days; owner may reduce, never increase. Expiry locks the vault and requires online password login; it does not delete the outbox. |
| Legacy plaintext conversion | Preserve plaintext cache/outbox if conversion fails or quota is exhausted. Keep the vault disabled and offer an explicit-confirmation retry; never silently delete or discard pending data. |
| Idle lock | Five minutes idle/background, plus a manual lock action. |
| Device count | One enrolled device per user. New enrollment revokes the prior device/session. |
| Eligible roles | Fixed allowlist: `head`, `supervisor`, `staff`, `field`. New roles are denied by default. |
| Replacement behavior | Replacing a device immediately revokes the old device and all bound sessions. Warn that unsent offline messages may remain stranded; the old device is not remotely wiped. |
| Clock rollback | Fail closed when the device clock moves backward by more than five minutes and require online password revalidation. |
| Re-authentication | Online account-password re-authentication is mandatory before sync after PIN unlock. A PIN never creates a server session. |
| User switching | Do not inspect, sync, or delete the previous user's queue/cache when another account logs in. Keep each user's encrypted vault isolated. |
| Offline logout | Persist `logout pending`; on next online boot process server logout/revocation before refresh or session restore. Require password login afterwards. |
| Offline actions | Cached chat read and supported text/ack/read-cursor queue only; no new server data, voice playback, or admin work. |
| PostgreSQL access | Keep offline PIN policy and device tables server-only with RLS enabled and no public Data API policies; EMS routes enforce authorization. |

## 12. Known weak points and release risks

- A PIN-derived key permits offline guessing from a copied vault. PBKDF2 cost and local lockout slow casual attempts but cannot impose a server-enforced limit.
- A short numeric PIN has a smaller search space than a long passphrase. Blocking common sequences/repeats reduces obvious guesses but cannot make it strong against copied-storage offline guessing.
- Attempt counters and the 10-minute deadline are client-side. Copying/resetting browser storage or changing the device clock can bypass or shorten the delay; this policy does not provide account-level lockout.
- The sixth wrong attempt, admin disable, or confirmed erase deliberately deletes unsent messages; expiry does not. The bilingual pre-wipe warning reduces surprise but cannot recover data already wiped.
- Device-clock changes affect seven-day expiry and persisted lockout deadlines. A clock moved backwards may prolong retention or undermine the timed lock unless implementation adds a trustworthy online time anchor; offline there is no reliable server clock.
- A new enrollment revokes the previous device server-side, but cannot erase that device while it remains offline. Its local vault may persist until it reconnects or its local expiry runs.
- If another user logs into the same browser, leaving the first user's encrypted outbox untouched preserves pending work but also means that data remains on the shared device; the first user's PIN is still required to unlock it.
- XSS or malware that runs while the vault is unlocked can read plaintext, capture the PIN, or misuse the current browser session.
- A pending logout marker can itself be lost if the user clears all site data. In that case the cookie can still restore a session until expiry or server-side revocation.
- Browser/OS backups, snapshots, swap, and flash wear-leveling mean deletion is not guaranteed secure erasure; legacy plaintext may survive in copies.
- AES-GCM nonce reuse under one key is catastrophic. Implementation must ensure fresh IVs, preserve format/version metadata, and fail closed on authentication errors.
- KDF settings that are too expensive can make unlock unusable on older phones; settings that are too cheap help brute-force attacks. Benchmark supported hardware and version the parameters.
- Browser storage can be evicted, cleared, or corrupted. There is no recovery for an unwrapped DEK if the PIN/key record is lost.
- Role, employment, department, or device policy can change while the device is offline. Cached access is necessarily stale until reconnection; short retention and a visible last-sync time reduce but do not remove this risk.
- The service worker only caches the app shell. A cold offline PIN screen still requires prior shell installation and a retained browser profile.
- Do not promise "secure logout", "remote wipe", or "offline authentication" without the above qualifications.

## 13. NEEDS DECISION before implementation

The approved behavior in Section 11 is the baseline. These decisions remain open:

No clock-tolerance decision remains open. VAULT-2 fixes the tolerance at five minutes; a larger backward move locks the vault and requires online password reauthentication before revalidation.

After clock rollback, `failedAttempts` remains intact. Attempts 4, 5, and 6 may therefore occur without a completed 10-minute wall-clock wait; the sixth attempt still wipes. Option (b) is a VAULT-7 NEEDS DECISION: whether recovery should leave `backoff_locked` or switch to `clock_rollback`, and how long a device with an incorrectly backward clock may remain locked.

**Clock-rollback revalidation range:** NEEDS DECISION. Option (a) keep the current upper-bound check and return a clear range error when the server-provided `lastAuthenticatedAt` is above the rolled-back local clock plus tolerance. Option (b) in `clock_rollback` recovery, skip the upper-bound check so an older local clock can accept the last valid online authentication timestamp. The original line-96 retention test was changed to a valid in-range timestamp while the characterisation test preserves the older-clock/future-authentication scenario.

**Store serialization scope:** enrolling, locking, replace/revoke, PIN checks, revalidation, and outbox operations are serialized within one `createVaultStore` instance. Separate store instances/tabs remain an unresolved cross-store/cross-tab issue for VAULT-OUTBOX Web Locks.

Retention/expiry, legacy plaintext conversion failure/quota behavior, and sixth-attempt wipe behavior are decided in Section 11 and are no longer open questions.

Outbox storage granularity remains a NEEDS DECISION: current implementation stores the ordered mutation outbox as one encrypted record, while a future per-record outbox could reduce lost-write exposure and conflict. VAULT-HARDEN-1 keeps whole-outbox serialization and does not imply a per-record format change.

## 14. Vault data model

### Stored records

Use separate object-store records rather than placing all ciphertext in one database row.

| Record | Outside ciphertext | Inside ciphertext / protected |
|---|---|---|
| Vault metadata | Format version, vault/device/user IDs, KDF name/version/iterations, salt, wrap IV, wrapped DEK, last online reauth time, policy age | No PIN, PIN hash, salt copy, plaintext DEK, token, or recovery secret |
| Chat cache | Opaque record key, vault/device/user IDs, record type, sequence/timestamp metadata, IV, format version | Channel ID/name, message ID/text, sender/display data, acknowledgements, read/cursor state |
| Mutation outbox | Opaque key, idempotency key, queue sequence/status, IV, format, timestamps | HTTP method, URL/body, channel/user context, voice or other payload if later approved |
| Pending logout marker | Minimal user ID and pending state | No vault key or plaintext chat |
| Attempt journal | Format version, consecutive failures, lock deadline, phase, nonce, integrity tag | No PIN attempts or PIN-derived values |

Keep the existing plaintext stores only during a migration transaction. After successful conversion, plaintext cache/outbox records must be deleted from the same IndexedDB origin. The service worker must not cache plaintext or ciphertext records; its cache remains public shell assets only.

### Existing `sessionStorage` snapshot — mandatory implementation gate

The current `OFFLINE_SESSION_KEY` snapshot in `public/app.js` was plain session-storage JSON containing the user, departments, department ID, and role/display state. VAULT-4 replaces that behavior only when `SESSION_SNAPSHOT_VAULT_ENABLED` is true: it never reads or writes `ecmsOfflineSession`, removes stale copies, and stores only the bounded display snapshot encrypted in the vault. The snapshot is restored only when the vault is already unlocked; missing/locked data falls back to the existing password login screen with bilingual guidance. It is not server authorization. The access token remains in the existing `sessionStorage` lifecycle and is never copied into the vault. The default-off path retains the previous sessionStorage behavior.

The seven-day maximum is already represented by PR #43's `offline_login_policy.max_age_days` constraint (`1..7`) in both the SQLite migration and PostgreSQL migration; the owner API accepts only values in that range. The fixed numeric 6–8 digit PIN rule is client validation, not a server-stored policy or credential. No schema change is required for either approved rule, and the server must continue storing no PIN, hash, salt, or key.

### VAULT-4 encrypted session snapshot

`public/session-snapshot.js` is a standalone, default-off manager. When disabled, it preserves the existing `ecmsOfflineSession` read/write behavior. When enabled, it removes the legacy key, writes only the bounded display snapshot through `vault-store`'s encrypted record API, and restores it only from an unlocked vault. It never stores or reads access/refresh tokens. Missing, locked, corrupt, or unavailable snapshots return a safe password-login fallback; no new screen or authorization path is introduced.

The app loads the vault crypto/store/snapshot scripts, so the service-worker shell cache advances from `ecms-shell-v40` to `ecms-shell-v41`. The feature remains off by default and does not change existing login/logout behavior until explicitly enabled.

### VAULT-2 storage and state

`public/vault-store.js` is a standalone adapter-based layer. It exposes a memory adapter for Node tests and an IndexedDB adapter for browser tests. The active generation pointer, encrypted vault metadata/state, encrypted outbox, and authenticated attempt journal are separate records. Enrollment writes a complete generation atomically; the active pointer is committed only with that generation. A crash or quota failure leaves the prior active generation unchanged and does not delete the outbox. State and outbox records are encrypted with the unlocked DEK. The attempt journal uses a deterministic integrity tag over its versioned fields and fails closed on shape/signature failure. It is client-side tamper evidence, not a server-enforced or reset-proof counter.

The state machine supports `vault_disabled`, `vault_locked`, `vault_unlocked`, `backoff_locked`, `retention_expired`, `clock_rollback`, and `wiped`. A sixth failed attempt or replace/revoke/wipe removes all records for that user/device. Expiry and clock rollback lock the vault and preserve the encrypted outbox; online revalidation starts a new age window. No storage module is loaded by `index.html`, `app.js`, or `sw.js`.

### VAULT-3 plaintext migration

`public/vault-migration.js` is a standalone, default-off migration layer. Its `VAULT_MIGRATION_ENABLED` constant is false and `migrateLegacyData` returns a disabled result unless the caller explicitly enables it. It reads only the target user's `ecms-offline` mutations and chat cache, preserves mutation sequence and idempotency keys, stages a complete encrypted vault generation, decrypts every staged record, and compares exact record count plus SHA-256 hashes before publishing the active pointer. Legacy plaintext is deleted only after verification and only while the migration is enabled.

The active pointer and legacy database are separate IndexedDB databases, so their commit/cleanup cannot be one transaction. The safe boundary is: stage and verify → publish active pointer → delete target-user plaintext. A crash after publication leaves plaintext in place and the next run verifies the active vault before cleanup. A crash before publication leaves plaintext and no active vault. Quota or crypto failure leaves the prior generation and plaintext untouched. Re-running is idempotent; once plaintext is gone, an existing active vault is accepted without re-enrollment.

The migration does not alter `OFFLINE_SESSION_KEY`. Resolving that plaintext session snapshot remains a mandatory VAULT-4 prerequisite before vault enablement. No migration module is loaded by `index.html`, `app.js`, or `sw.js`; therefore the service-worker cache version remains `ecms-shell-v40`.

## 15. WebCrypto format and parameter policy

### Candidate format

`AES-GCM` provides authenticated encryption available in WebCrypto. The current design proposes:

- Random 256-bit DEK: `crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt","decrypt"])`
- Per-device salt: at least 16 random bytes
- KDF: PBKDF2-HMAC-SHA-256
- Fixed work factor: exactly 600,000 iterations (no dynamic calibration)
- AES-GCM wrap: random 96-bit IV, default 128-bit authentication tag
- Record encryption: fresh random 96-bit IV per record
- AAD: format version, vault/device ID, user ID, record type, and opaque record key

VAULT-1 fixes the standalone prototype format to version 1: PBKDF2-HMAC-SHA-256 at exactly 600,000 iterations, a 16-byte random salt, AES-GCM-256, a 12-byte random IV, and a 128-bit tag. Metadata carries the version, algorithm parameters, device/user IDs, salt, wrap IV, and wrapped DEK. Encoded byte fields use unpadded base64url. Record helpers accept and return byte buffers; callers own any JSON serialization. Record AAD is UTF-8 JSON for the ordered tuple `[application, version, device ID, user ID, record type, opaque record key]`; wrapped-DEK AAD binds the application, version, operation, device ID, and user ID. Version 1 rejects parameter changes rather than silently accepting a weaker or unexpectedly costly format.

PBKDF2 is implementable with WebCrypto without a Wasm dependency. PBKDF2 is still deliberately slow but is vulnerable to offline GPU/ASIC parallel guessing when the plaintext vault is copied. Argon2 has better memory-hardness, but browser/Android support would require a bundled Wasm implementation, memory limits, source verification, supply-chain review, and separate performance benchmarking.

### Weak-phone and parameter rollback policy

Before approval, benchmark at least 8-second cold unlock and 4-second warm decrypt targets on a representative entry phone. Phone benchmark pending; do not infer phone performance from desktop measurements. If these targets cannot be met:

1. Keep exactly 600,000 iterations; do not calibrate or silently reduce it for the current device. Reduce unrelated encrypted snapshot work or reject unsupported hardware instead.
2. Record a compatibility floor and reject unsupported old browsers.
3. Consider a dependency/Wasm Argon2 prototype in a separate NEEDS DECISION.

VAULT-1 local measurement: Node v24.18.0 WebCrypto PBKDF2-SHA-256 at 600,000 iterations took 2,855.79 ms, 2,912.96 ms, and 2,918.40 ms across three runs (median 2,912.96 ms). This is a measurement on the current development machine, not a phone estimate; phone benchmark pending.

Never silently downgrade KDF parameters. The vault version record must include algorithm, salt size, iteration count, format version, and key sizes. A migration to lower/higher cost requires an online password, verification of the old unwrap, rewrap of the DEK, and rollback protection.

### Integrity and key lifetime

- The DEK remains only in memory as a non-extractable key after successful unwrap.
- The wrapping key is used only for unwrap/rewrap and is zeroized from JS variables when no longer referenced where practical.
- A wrong PIN or damaged ciphertext must produce one uniform "locked or vault damaged" result.
- Every encryption/decryption failure fails closed; no partial plaintext or partial outbox record is committed.
- The browser cannot guarantee garbage-collector or process-memory erasure; logs, DOM, screenshots, and OS backups remain out of crypto scope.

## 16. State machine

| State | Entry | Allowed actions | Exit |
|---|---|---|---|
| `vault_disabled` | Policy off, no completed enrollment | Normal password login, kiosk/PIN login unchanged, no offline unlock | Successful server enrollment plus encrypted local migration |
| `enrolling` | Online password confirmed and policy permits user role | Create vault, snapshot/convert existing data, verify ciphertext | Commit `vault_enrolled`; on local failure rollback server/client pending state |
| `vault_locked` | Browser restart, idle/background timeout, manual lock, failed login, or device revoke | Show PIN unlock; no server calls, no cache replay, no admin routes | Correct PIN -> `vault_unlocked`; expiry -> `retention_expired`; revoke/wipe -> terminal wipe state |
| `vault_unlocked` | Correct PIN unwrap of DEK | Read encrypted cache; add supported text/ack/read-cursor outbox; manual lock | Idle/background/manual lock; expiry; revoke; account/policy change; process close |
| `backoff_locked` | Third incorrect PIN | Reject unlock attempts until persisted deadline | Deadline expires -> `vault_locked`; successful online revalidation after rollback -> policy-dependent |
| `wipe_pending` | Sixth incorrect PIN or confirmed erase/policy wipe instruction | Capture warning/status, atomically clear vault/cache/outbox | Clear local stores -> `vault_disabled` and require online password re-enrollment |
| `retention_expired` | Local last-reauth/clock check exceeds policy | Lock vault; preserve cache/outbox; block access and replay | Successful online password login plus server device/policy revalidation starts a new age window; failure remains locked |
| `server_revoke_pending` | Connectivity returns for revoked/disabled device | Password reauthentication check, stop replay | Revoked/disabled -> wipe; valid -> rebind or re-enroll |

The state record and attempt counter are outside the ciphertext. They are not security boundaries by themselves because copied IndexedDB can be reset.

### State transitions

1. **Enroll:** normal password login -> owner policy/on role check -> password confirmation -> server device record -> local DEK/salt/wrap -> snapshot/verify plaintext conversion -> commit encrypted records -> active vault.
2. **Unlock:** locate vault -> check expiry/clock/revoke state -> derive key -> unwrap DEK -> verify snapshot/cache -> set in-memory unlocked state.
3. **Lockout:** first/second failure no delay; third starts 10-minute persisted lock; fifth displays the sixth-attempt warning; sixth wipes.
4. **Lock:** clear plaintext DOM, stop decrypted cache work, drop in-memory DEK/wrapping key references, require PIN again.
5. **Expiry:** no server reliance while offline; check both wall-clock deadline and a bounded monotonic timer; at expiry lock and preserve the outbox, then require online password login and server device/policy revalidation before access/replay. Only successful revalidation starts a new age window. A backward clock move of more than five minutes fails closed and requires online password revalidation.
6. **Replace:** owner replaces server device -> old device and sessions revoke -> new local vault must complete its own enrollment; old offline instance only sees revoke on reconnect and must wipe after the server checks status.
7. **Reconnect:** PIN unlock alone cannot replay -> normal password authentication -> server account/role/policy/device verification -> bind a new session to active device -> decrypt/replay supported mutations.
8. **Wipe:** display exact unsent operation/data-loss consequence, preserve no plaintext copy, delete encrypted vault/cache/outbox atomically where possible, and require online password re-enrollment. This is not remote wipe.

## 17. Threat matrix

| Threat | Stops it | Reduces it | Does not stop it |
|---|---|---|---|
| Short PIN copied vault brute force | No | Salt, PBKDF2 cost, PIN blocklist, uniform unwrap errors | Offline parallel guessing; copied local counter/lock state can be reset |
| Attempt counter reset/clock change | No | Persisted wall-clock deadline, server recheck on reconnect | Any copy reset or attacker-controlled browser clock/storage |
| XSS while vault locked | No | No plaintext cache accessible before unlock, CSP and escaping | XSS while unlocked can read plaintext and PIN entry |
| XSS during unlock/unlocked state | No | Reduced decrypted view, admin routes hidden | Same-origin script can capture key/PIN and current plaintext |
| Shared device/profile | No cross-user read | Per-user vault isolation, lock on switch, no previous-user sync/delete | Other OS-user/person can use browser profile or inspect unlocked state |
| Lost/stolen device stays online | Server session/device revoke and password reauth | | Revocation alone cannot purge an offline device |
| Lost/stolen device stays offline | No | Retention expiry and local lockout if state remains | Server revoke/PIN wipe cannot reach it; local data may remain until reconnect/expiry |
| Service-worker content tampering | No server plaintext cache | Public-shell-only cache, CSP, HTTPS | Malicious same-origin SW/host can alter app crypto code |
| IndexedDB record substitution | AES-GCM fails closed for a valid AAD mismatch | Random record IV and format/user/device AAD | Correctly re-encrypted malicious copy after acquiring PIN/decrypted key |
| Browser quota failure during migration | No silent partial enablement | Transactional snapshots and staged encrypted writes | Crash after plaintext deletion before durable verification if platform APIs cannot provide stronger atomicity |
| Disk/OS deletion or recovery | No | IndexedDB transaction plus explicit wipe | Flash recovery, backups, snapshots, browser data recovery |
| Stale role/department data offline | UI labels stale snapshot explicitly | Hide admin routes and pending UI state | Cannot verify authorization; reconnect must reauthenticate |
| Voice or general attachment offline | Not allowed | UI hides/blocks them | No offline media guarantee or storage |

## 18. Plaintext conversion and crash safety

### Migration algorithm

1. Require policy on, fixed eligible role, normal online password session, active device record, and a fresh shell.
2. Read all existing mutations and chat-cache records for the enrolling user.
3. Keep a generation/manifest of record IDs, queue sequences, and hashes of the plaintext snapshot.
4. Generate DEK/salt/KDF/wrap records; keep plaintext snapshot in memory only.
5. Write encrypted records to a new vault generation. Do not overwrite the legacy stores.
6. Verify every encrypted record decrypts and matches the snapshot/manifest, including mutation count, idempotency key, and sequence.
7. In one user-scoped IndexedDB transaction, mark the new generation active and delete only legacy plaintext chat/mutation records.
8. Resume normal offline writes only after transaction completion and UI verification.

Never disable the plaintext legacy store before verification. Never write a "vault enabled" flag while plaintext remains usable. `sessionStorage` plaintext is separately removed or quarantined after migration.

### Quota and interruption

- Preflight estimated ciphertext and wrapper size before migration.
- On `QuotaExceededError`, keep legacy plaintext records, keep vault inactive, show retry and no-deletion choices.
- On crypto failure, keep legacy records and show an explicit retry/error state.
- On crash during staged encryption, retain both generations until recovery.
- On recovery, select only a complete and verified generation; otherwise remain on legacy plaintext and keep vault disabled.
- If the legacy plaintext and encrypted generation both exist, never sync, delete, or overwrite blindly. A deterministic merge uses idempotency keys and queue sequence; no pending mutation may be silently dropped.
- Before deletion of plaintext, require all staged encrypted records to pass count/decrypt/hash verification.
- Browser eviction or corruption outside a transaction is detected by verification or tombstone failure and must fail closed, not silently reset to vault-disabled.

## 19. Threat-test plan

| Test name | Setup | Expected result |
|---|---|---|
| `PIN-001` blocklist | Attempt enrollment with numeric PINs such as 123456, 000000, repeated, ascending or descending values | Reject with field error; no vault, salt, server device or DEK changes |
| `PIN-002` wrong unwrap | Create a vault; enter a valid-format wrong PIN | Uniform locked error; no cache/decrypted response; failure count increments |
| `PIN-003` numeric 6–8 digits | Try fewer than six digits, more than eight digits, a nonnumeric value, and a valid six-digit value | Reject short/long/nonnumeric input; accept valid unblocked six-to-eight-digit values |
| `LOCK-001` first/second failures | Enter wrong PIN twice | No timed delay; third attempt starts locked deadline |
| `LOCK-002` third and persisted lock | Enter the third wrong PIN, close/reopen the app | Deadline remains fixed; no unlock attempt until expiry |
| `LOCK-003` bilingual wipe warning | Trigger failed-attempt prompts before each retry, then reach the fifth failure | English and Urdu clearly warn that the sixth wrong attempt wipes the vault, cache, and unsent messages; fifth failure emphasizes that the next wrong attempt wipes |
| `WIPE-001` sixth attempt | Enter the sixth wrong PIN | Vault metadata, ciphertext, cache and mutation outbox are cleared; online password re-enrollment required |
| `WIPE-002` copied reset counter | Copy IndexedDB after lock, reset count in another copy | Integrity failure blocks the copied state; the test documents that a fully controlled attacker can still rewrite a client-only journal |
| `CLOCK-001` rollback | Move wall clock backwards more than five minutes after enrollment | Vault locks and requires online password revalidation |
| `CLOCK-002` forward clock | Move wall clock forward beyond expiry | Vault locks, preserves the unsent outbox, blocks access/replay, and requires online password login plus server device/policy revalidation |
| `XSS-001` locked origin script | Inject same-origin script while locked | It cannot access DEK/plaintext vault payload or capture offline-only PIN data through app APIs |
| `XSS-002` unlocked origin script | Inject same-origin script after PIN unlock | Test demonstrates script can read plaintext; risk remains documented and UI/XSS mitigations are verified |
| `SW-001` shell cache | Inspect Cache Storage after vault use | No chat, mutation, token, salt, KDF, or ciphertext record is cached by service worker |
| `SHARED-001` user switch | Switch users in the same browser profile | Previous user's vault/cache/outbox remains untouched and locked; no sync/delete by second user |
| `REVOKE-001` active revoke | Revoke the device and rotate/refresh sessions online | Access/refresh use fails immediately at server checks |
| `REVOKE-002` offline old device | Replace/revoke while old browser is offline | Old UI keeps data locally until reconnect/expiry; no remote wipe claim; reconnect stops replay |
| `POLICY-001` policy off | Disable policy or use an uneligible role | New/replacement enrollment fails; existing device behavior is auditably blocked as specified |
| `CONV-001` successful migration | Migrate bounded plaintext chat/outbox | Verify ciphertext, decryptibility, idempotency keys, queue order and plaintext record removal |
| `CONV-002` quota failure | Force `QuotaExceededError` | Legacy and staged data remain, vault disabled, no pending mutation lost, retry is possible |
| `CONV-003` crash mid-migration | Abort between staged write and active generation commit | Recovery detects incomplete generation, never enables it, does not drop either store |
| `CONV-004` plaintext+ciphertext merge | Create same queued mutation in both generations | Merge preserves one idempotency key and sequence; no duplicate replay or silent loss |
| `STORE-001` atomic crash recovery | Fail a staged generation before active-pointer commit | Prior active generation and outbox remain; incomplete generation is not selected |
| `STORE-002` quota failure | Reject an atomic write with quota failure | Prior active generation and outbox remain; no partial state or outbox update |
| `STORE-003` other-user isolation | Enroll two users and wipe one | The second user's generation, journal, state and outbox remain untouched |
| `STORE-004` real IndexedDB persistence | Enroll/unlock/lock/reopen in headless Chromium | The same encrypted outbox survives reopen and unlock through the real IndexedDB adapter |
| `MIG-001` successful migration | Seed plaintext mutations/cache and enable migration | Exact count/order/IDs and hashes verify; plaintext is deleted only after active publication |
| `MIG-002` flag off | Run with migration disabled | No vault or legacy data changes |
| `MIG-003` staged-write crash | Fail the staged generation write | No active vault; plaintext remains; retry succeeds |
| `MIG-004` verification crash/tamper | Fail decrypt or alter staged ciphertext | Active pointer remains absent; plaintext remains; retry does not delete |
| `MIG-005` active-publish crash | Fail the active-pointer write | Staged generation is incomplete and ignored; plaintext remains; retry succeeds |
| `MIG-006` cleanup crash | Fail target-user legacy deletion after publication | Vault remains verified; plaintext remains; retry verifies then cleans |
| `MIG-007` idempotent retry | Re-run after cleanup | Existing active vault is accepted; no re-enrollment or duplicate records |
| `MIG-008` other-user isolation | Migrate one user with another user's records present | Only target-user cache/outbox is removed; other records remain |
| `MIG-009` 1001-record outbox | Migrate a 1001-item ordered outbox | Count, sequence, IDs and hashes remain exact; runtime is reported without a phone estimate |
| `MIG-010` real IndexedDB migration | Run in headless Chromium with actual legacy/vault databases | Migration, reopen, exact outbox order, and idempotent retry pass |
| `SESSION-001` flag off regression | Run existing session flow with the flag disabled | Legacy sessionStorage behavior remains unchanged |
| `SESSION-002` flag on encrypted snapshot | Enroll/unlock, save and restore the bounded snapshot | SessionStorage contains no user/role/department snapshot; vault record restores only after unlock |
| `SESSION-003` missing/locked snapshot | Disable/unlock or remove snapshot | Password login fallback appears with English/Urdu guidance; no authorization is inferred |
| `SESSION-004` stale legacy copy | Seed `ecmsOfflineSession` before flag-on restore | Legacy key is removed and never read |
| `SESSION-005` token exclusion | Inspect vault records after snapshot save | Access/refresh tokens are absent |
| `SESSION-006` logout cleanup | Save snapshot, then logout | Legacy key and encrypted snapshot are removed; vault outbox remains untouched |
| `SESSION-007` real IndexedDB snapshot | Run in headless Chromium | Encrypted snapshot survives reopen and is unavailable while locked |
| `REAUTH-001` reconnect sync | Unlock offline, go online, sync | Replay blocked until normal password login and server device/policy/role checks |
| `REPLAY-001` transient failure | Return 5xx during replay | Mutation remains queued with retry state and ordering |
| `REPLAY-002` authorization failure | Return 401/403 or changed role/department | Replay stops; no silent discard; appropriate reauthentication/re-enrollment UI |
| `DATA-001` ciphertext tamper | Flip one ciphertext/IV/AAD byte | AES-GCM decryption fails closed; record remains unavailable |
| `DATA-002` cross-record copy | Move valid ciphertext to another opaque record key | AAD mismatch fails decryption |
| `KEY-001` key-at-rest scan | Inspect IndexedDB, Cache Storage, sessionStorage and network after vault enrollment/unlock | No PIN, derived wrapping key, DEK, offline-created token, or plaintext `OFFLINE_SESSION_KEY` snapshot is stored; no access/refresh token is copied into vault records or the offline outbox. Existing same-tab authentication behavior is unchanged |
| `RETENTION-001` expiry | Advance/verify owner-selected retention boundary | Vault locks, cached data/outbox remain intact, access/replay is blocked, and only successful online password/device/policy revalidation starts a new age window |

## 20. Implementable PR sequence

Each PR must be independently gated, default OFF, reversible, and without a live provider or production dependency.

1. **Vault format prototype, default OFF**
   - Add pure WebCrypto format/KDF helpers and unit tests.
   - No vault UI, server session change, or IndexedDB plaintext deletion.
   - Rollback: feature flag OFF, delete only test fixture records.
2. **IndexedDB v3 migration harness**
   - Add staged stores, manifest, migration/verification and quota/crash fixtures.
   - Keep legacy plaintext data until verification succeeds.
   - Rollback: retain legacy stores and do not set vault active.
3. **Vault storage and state machine (VAULT-2)**
   - Add adapter-based storage, authenticated attempt journal, atomic generation commit, lockout/expiry/rollback/wipe transitions, and memory plus real IndexedDB tests.
   - No app integration or plaintext migration.
   - Rollback: leave module unused and delete only test fixture records.
4. **Plaintext migration, default OFF (VAULT-3)**
   - Add standalone migration, target-user source adapter, staged verification/hash manifest, active publication, retry cleanup, and memory/Chromium tests.
   - Keep `OFFLINE_SESSION_KEY` untouched; do not load modules by the app.
   - Rollback: flag OFF and delete only test fixture records.
5. **Encrypted session snapshot, default OFF (VAULT-4)**
   - Replace plaintext `OFFLINE_SESSION_KEY` behavior behind a default-off flag, add bounded encrypted snapshot methods, bilingual fallback, app wiring, and memory/Chromium tests.
   - Keep tokens and authorization outside the vault; do not add PIN UI or server enrollment.
   - Rollback: flag OFF, leave prior sessionStorage behavior, and delete only test fixture records.
6. **Server enrollment binding**
   - Integrate with existing owner policy and PR #53 device APIs.
   - Require eligible fixed roles, normal password, and recent session.
   - Rollback: disable policy and revoke test devices.
7. **PIN setup, unlock and lockout UI**
   - Add explicit Setup/Unlock/Lock screens and 380px/RTL coverage.
   - Default OFF; no PIN-created server session.
   - Rollback: hide UI and keep normal login unchanged.
8. **Wipe, expiry and reconnect reauthentication**
   - Implement approved expiry lock with preserved outbox, successful online password/device/policy revalidation, and the six-attempt vault/cache/outbox wipe with bilingual warnings.
   - Preserve the outbox on expiry; delete it only for the explicitly approved sixth failed attempt or confirmed erase/policy wipe.
   - Rollback: disable vault feature, preserve legacy cache until migration policy is reviewed.
9. **Threat/security verification**
   - Run the names in Section 19, copied-storage reset, KDF benchmark, XSS review, crash/quota, and headed offline matrix.
   - Release only after all approved NEEDS DECISION items are resolved.
