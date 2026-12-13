# Offline device PIN unlock - design proposal

Status: design only. No code, schema, or migration changes are part of this document.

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

## 3. Threat model

| Threat | What the design helps with | What it does not solve |
|---|---|---|
| Lost or stolen locked device | Encrypted chat/outbox content; PIN-derived wrapping key; idle lock; server-side device revocation when the device next connects. | A short PIN can be guessed against a copied IndexedDB database. Remote revocation cannot reach a device that stays offline. |
| Shared PC | Per-user vaults, explicit device enrollment, logout wipe, an idle lock, and no token in IndexedDB reduce casual cross-user exposure. | A shared OS account/browser profile, browser extensions, or another user with access to an unlocked session can inspect data. |
| XSS | Encryption protects stored ciphertext while locked. Existing escaping/CSP remain important defense-in-depth. | Same-origin script executing while unlocked can read rendered/decrypted data and can capture the PIN at entry. Client encryption is not an XSS boundary. |
| Malware / compromised OS | A locked vault raises the bar for copying raw browser storage. | Keyloggers can capture the PIN; malware can inspect memory, browser internals, screen content, or data after unlock. |
| PIN brute force | A high-cost KDF, a longer PIN, and local delays deter casual guesses. | An attacker can copy the vault, reset the local attempt counter, and try guesses offline. Browser-side lockout cannot be made tamper-proof. |
| Shoulder surfing | Mask PIN input, avoid displaying it, and provide an explicit lock action. | Someone observing PIN entry or the screen can learn the PIN or cached messages. |

Use OS disk encryption and a private OS account as the primary device-level controls. Do not describe the browser PIN as equivalent to full-disk encryption.

## 4. Crypto and IndexedDB format

### Key setup

1. Generate a random 256-bit data-encryption key (DEK) using `crypto.getRandomValues`.
2. Generate a per-device random salt of at least 16 bytes.
3. Derive a wrapping key from the PIN with WebCrypto PBKDF2-HMAC-SHA-256. Start at 600,000 iterations, benchmark on the slowest supported device, and record the KDF/version/iteration count. Do not silently downgrade parameters. Accept only 6-8 numeric digits, and reject common/easy values such as `123456`, `000000`, all-identical digits, and simple ascending/descending sequences. WebCrypto has PBKDF2 but no built-in Argon2; adding a WASM Argon2 implementation would need a separate supply-chain, performance, and memory review.
4. Wrap the DEK with AES-GCM-256 under the derived key using a fresh 96-bit IV and the 128-bit authentication tag. Store only the salt, KDF parameters, wrap IV, and wrapped DEK; never store the PIN or derived wrapping key.
5. Import the unlocked DEK as a non-extractable AES-GCM key for record operations. Keep it only in memory while unlocked; do not persist a plaintext DEK or a reusable derived key in IndexedDB.

### Encrypt-at-rest records

Encrypt the full sensitive payload of every `chat_cache` and `mutations` record, including message bodies, channel names/IDs, user display data, queued request URL/method/body, client IDs, and acknowledgements. Use a fresh random 96-bit IV for each encryption under a DEK. Bind the ciphertext with AES-GCM additional authenticated data (AAD) containing the format version, device ID, user ID, record type, and opaque record key; tampered or cross-record ciphertext must fail closed.

Keep only what IndexedDB needs to find and order encrypted records outside the ciphertext: opaque record key, vault/device ID, record type, queue sequence, IV, ciphertext, and format version. These fields still leak activity volume and approximate timing. Prefer not to expose channel IDs, message text, endpoints, or names as indexes. AAD is authenticated, not secret.

The vault metadata itself is necessarily available before unlock and must contain only bootstrap data: format/KDF parameters, salt, wrapped DEK, device ID, and local attempt/backoff state. It contains no token, PIN, message, or recovery secret.

### Existing plaintext data

Enrollment must convert existing plaintext v2 cache/outbox records before it reports the vault enabled:

- Pause queue writes and take a consistent snapshot.
- Encrypt all records into the new format, verify they decrypt and match the snapshot, then commit the encrypted format and remove the plaintext records.
- Resume writes only after the encrypted state is committed. A crash or quota/crypto error must not leave the UI claiming protection while plaintext is still usable.
- If conversion fails, do not enable PIN unlock. Tell the user and offer retry or an explicit choice to clear local data; never silently discard pending messages.

IndexedDB cannot guarantee forensic erasure. Old browser/OS snapshots, backups, storage copies, or flash blocks may retain plaintext written before enrollment.

## 5. Enrollment flow (online only)

1. User signs in online with the normal account password. Do not allow enrollment from a kiosk-PIN session or from a PIN-unlocked/offline state.
2. Require a fresh password confirmation for enrollment; rate-limit and audit it. Ask for a recognizable device name, such as "Front desk laptop".
3. Client asks the server to enroll the device. Proposed endpoints:
   - `POST /api/auth/offline-devices` - authenticated and password-confirmed; body contains the device name. Returns a non-secret device ID and enrollment status.
   - `GET /api/auth/offline-devices` - list the current user's active/revoked device names and timestamps.
   - `DELETE /api/auth/offline-devices/:id` - revoke one of the current user's devices; require recent password confirmation and audit the action.
4. Server stores no PIN, PIN hash, salt, wrapped DEK, or plaintext chat data. The client generates the DEK, wraps it with the PIN-derived key, migrates local cache/outbox, and only then marks the local vault enrolled. If local crypto or migration fails, revoke the just-created server record.
5. Require a previously cached app shell and a successfully encrypted vault before advertising offline unlock.

### Proposed server data

Names are proposals to validate against the schema during implementation:

- New `offline_login_devices`: UUID ID, `user_id` FK, display name, created/last-seen timestamps, and `revoked_at`. No PIN or cryptographic secret.
- Add nullable `device_id` FK to `auth_sessions` so a device can be associated with sessions and all of its refresh/access sessions can be revoked together.
- Store the organization enable/role policy in an existing settings mechanism if one is suitable; otherwise add a small policy record.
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
- Only after successful full authentication may the client decrypt and replay the ordered outbox. Preserve blocked/unauthorized entries for an explicit user decision; do not silently drop them. Backfill history after replay and reconcile by client ID.
- A normal same-tab session with a valid access token continues using the existing authenticated flow. The new cold-offline PIN path must not bypass or weaken it.

## 7. Lockout, wipe, and idle lock

Apply the decided policy per local vault: the third incorrect PIN starts a 10-minute lock; the account is not blocked. On the fifth incorrect PIN, clearly warn that one more incorrect attempt will erase the vault, cached chat, and unsent messages. On six total incorrect attempts, wipe the wrapped DEK, vault, cache, and outbox, then require online password login and enrollment again. Never silently lose queued messages before the sixth failure.

Persist the attempt count and lock deadline outside the encrypted records so the local UI can enforce the policy. This is a deterrent, not a tamper-proof control: a copied IndexedDB can be cloned/reset and brute-forced offline. Persisted lock deadlines also depend on the device clock; clock rollback or changing the clock can weaken the 10-minute wait.

Provide a manual **Lock device** action. Lock after five minutes of inactivity or when the app has been backgrounded for five minutes. On lock, remove decrypted chat from the DOM, stop rendering, drop references to the key and plaintext data, and require the PIN again. JavaScript cannot promise immediate zeroization of garbage-collected memory.

The vault, cache, and queued outbox have an absolute maximum age of seven days from the last successful online password re-authentication/validation. An administrator may set a shorter maximum, but cannot increase it beyond seven days. On expiry, delete the local key, cache, and outbox; communicate clearly that unsent messages will be lost. Clearing IndexedDB alone is not proof of secure physical erasure.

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

Device enrollment, server-side device revoke, and revocation of sessions bound to a device are future PIN-design work; they are not part of SEC-1/UX-2. A device that never reconnects cannot be remotely wiped. The logout marker is best-effort local state: clearing all site data can remove it, leaving the server cookie valid until expiry or a separate server-side revoke.

The marker is best-effort local state: clearing all site data may also remove it. Server session expiry and device/session revocation are the backstop, not an instantaneous offline guarantee.

## 9. Roles, policy, and data minimization

- Default policy is **off**. The code-defined role values are `owner`, `head`, `supervisor`, `staff`, `field`, `auditor`, and `itadmin` (`server/routes/org.js`). Allow `head`, `supervisor`, `staff`, and `field` only within their department scope. There is no literal `operator` role in the current role list; department operators must use the existing `staff` or `field` role. Deny `owner`, `itadmin`, and `auditor`; these are also the broad-access values in `ALL_DEPT_ROLES` (`server/auth.js`).
- An administrator-controlled online policy toggle is **off by default**. Policy changes are audited. If the policy is turned off, an enrolled device must wipe its vault, cache, and outbox the next time it comes online; it cannot receive this instruction while it stays offline. Administrative work itself is never available in PIN-offline mode.
- Cache only the latest 60 confirmed messages per authorized channel and enforce the seven-day maximum age for the whole vault/outbox. An administrator may lower this limit, never raise it. Cache the minimum channel list needed to open chat and prune expired records on sync and enrollment.
- Do not cache voice audio, task data, profile secrets, access/refresh tokens, credentials, or general attachments for PIN unlock. Keep the text outbox bounded; show queue size and age, and require explicit user choice before clearing pending work.
- Encrypt user IDs and channel IDs inside payloads where practical; the bootstrap device ID and minimal routing metadata remain visible. Review metadata leakage before implementation.
- Permit one active enrolled device per user. Enrolling another device revokes the existing device and its bound server sessions; the old device can only wipe its local vault when it next reconnects.
- Require online password re-authentication before syncing after a PIN unlock. If another user logs into the same browser, lock the previous user's vault but do not read, sync, or delete their queue/cache. Keep encrypted data isolated per user/device.

## 10. Implementation phases (one agent session per phase)

1. **Schema and policy:** confirm schema/RLS patterns; add the device table, admin toggle, and nullable `auth_sessions.device_id` in one SQLite/Postgres-parity migration. Encode the role allowlist, seven-day maximum (admin may lower), and one-active-device rule. Add route/RBAC/audit and migration tests.
2. **Device management and session binding:** implement password-confirmed enrollment/list/revoke endpoints; enrolling replaces/revokes the prior device. Bind sessions to a device and reject revoked/disabled devices. Test refresh rotation, ownership, department scope, broad-role denial, and audit records.
3. **Encrypted IndexedDB vault:** implement versioned KDF/wrap/encrypt/decrypt helpers and safe plaintext-to-ciphertext conversion. Enforce PIN blocklist, six-to-eight digits, per-vault attempt state, seven-day expiry, and preserving other users' encrypted records. Unit-test tamper, wrong AAD, wrong PIN, interrupted migration, quota failure, expiry, ordering, and no-token-at-rest.
4. **Enrollment and offline unlock UI:** implement the one-device enrollment flow, PIN setup/unlock, five-minute idle lock, the third-attempt ten-minute lock, fifth-attempt unsent-message warning, and sixth-attempt wipe. Playwright-test cold offline unlock and verify no server session/token is created.
5. **Logout/revocation lifecycle:** integrate PIN-vault erasure with the existing SEC-1/UX-2 `pending-logout` marker, then add server-side device binding/revocation and wipe-on-reconnect behavior. Test offline logout, browser restart, retained refresh cookie, forced password prompt, failed logout retry, device revoke, and no automatic session restore.
6. **Chat sync and user switching:** require online password re-authentication before replay; test ordered replay, conflicts, backfill, role/department changes, policy disable -> next-online wipe, and switching users without touching the previous user's queue/cache.
7. **Security and release review:** run a headed Playwright offline matrix, two-user privacy checks, local lockout and copied-storage-reset demonstrations, device-clock rollback checks, XSS threat review, migration checks, KDF benchmarks, and documentation review. Do not release until accepted data-loss cases and limitations are explicit.

## 11. Decisions (Asif, 2026-12-09)

| Decision | Accepted behavior |
|---|---|
| PIN | Numeric 6-8 digits. Reject `123456`, `000000`, repeated-digit PINs, and simple ascending/descending sequences. |
| Failed attempts | Incorrect attempt 3 starts a 10-minute local lock. Attempt 5 shows a clear warning that the next wrong attempt wipes unsent messages too. Attempt 6 wipes the vault/cache/outbox; then require online password login. Never lock the account. |
| Allowed roles | Allow code roles `head`, `supervisor`, `staff`, `field` within their department. There is no `operator` role identifier; operators map to `staff`/`field`. Deny `owner`, `itadmin`, `auditor`, and any broad-access role. |
| Admin policy toggle | Off by default. An admin may disable it; enrolled devices wipe their vault/cache/outbox on their next online connection. |
| Retention | Vault, cache, and outbox maximum seven days. Admin may reduce, never increase. |
| Idle lock | Five minutes idle/background, plus a manual lock action. |
| Device count | One enrolled device per user. New enrollment revokes the prior device/session. |
| Re-authentication | Online account-password re-authentication is mandatory before sync after PIN unlock. A PIN never creates a server session. |
| User switching | Do not inspect, sync, or delete the previous user's queue/cache when another account logs in. Keep each user's encrypted vault isolated. |
| Offline logout | Persist `logout pending`; on next online boot process server logout/revocation before refresh or session restore. Require password login afterwards. |
| Offline actions | Cached chat read and supported text/ack/read-cursor queue only; no new server data, voice playback, or admin work. |
| PostgreSQL access | Keep offline PIN policy and device tables server-only with RLS enabled and no public Data API policies; EMS routes enforce authorization. |

## 12. Known weak points and release risks

- A PIN-derived key permits offline guessing from a copied vault. PBKDF2 cost and local lockout slow casual attempts but cannot impose a server-enforced limit.
- Six-to-eight numeric digits have a smaller search space than a long passphrase. Blocking common sequences/repeats reduces obvious guesses but cannot make a short PIN strong against copied-storage offline guessing.
- Attempt counters and the 10-minute deadline are client-side. Copying/resetting browser storage or changing the device clock can bypass or shorten the delay; this policy does not provide account-level lockout.
- The sixth wrong attempt, vault expiry, admin disable, or confirmed erase deliberately deletes unsent messages. The fifth-attempt warning reduces surprise but cannot recover data already wiped.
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
