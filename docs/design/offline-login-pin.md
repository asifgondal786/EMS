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
- `/api/auth/logout` revokes the refresh session and expires the cookie, but `endSession()` currently makes that request best-effort. If offline, the browser cannot deliver the revocation request.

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
3. Derive a wrapping key from the PIN with WebCrypto PBKDF2-HMAC-SHA-256. Start at 600,000 iterations, benchmark on the slowest supported device, and record the KDF/version/iteration count. Do not silently downgrade parameters. WebCrypto has PBKDF2 but no built-in Argon2; adding a WASM Argon2 implementation would need a separate supply-chain, performance, and memory review.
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

The SQLite migration runner and a new additive Postgres migration/schema update must stay in parity. The Postgres table needs RLS and policies that limit user access to their own device rows; server routes must still enforce ownership and role checks. Exact constraints/policy wiring must be confirmed from the schemas before implementation.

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

Recommendation: after five consecutive failures, apply increasing local delays; after ten failures, erase the wrapped DEK and encrypted cache/outbox, then require online sign-in and re-enrollment. Keep the counter outside ciphertext so the UI can enforce it, but treat it only as a deterrent: an attacker with a copy of the database can reset it.

Provide a manual **Lock device** action. Lock after five minutes of inactivity or when the app has been backgrounded for five minutes. On lock, remove decrypted chat from the DOM, stop rendering, drop references to the key and plaintext data, and require the PIN again. JavaScript cannot promise immediate zeroization of garbage-collected memory.

Explicit **Sign out and erase this device** must, after confirmation, delete the local DEK wrapper, encrypted chat cache, and queued mutations for that user/device. Preserve only a minimal `pending_server_logout` marker until the server confirms revocation (see next section). Clearing IndexedDB alone is not proof of secure physical erasure.

## 8. Offline logout and server revocation

Offline logout cannot revoke a remote refresh session immediately: the current logout route needs a network request to revoke `auth_sessions` and expire the `HttpOnly` cookie. Client JavaScript cannot directly delete that cookie.

Proposed behavior:

1. On confirmed offline logout, immediately erase the local key and encrypted cache/outbox, clear in-memory/sessionStorage access state, and retain a minimal non-secret pending-revocation marker (device ID and state only).
2. Block automatic refresh, new-user login, and queue sync while that marker exists. On the first online opportunity, send the logout/revoke request with credentials before any refresh or login; clear the marker only after a successful server response.
3. If the browser closes or remains offline, the server-side cookie/session may remain valid until its normal expiry (7 days, or the remaining kiosk session lifetime). State this clearly in the UI. Do not claim immediate remote logout.
4. A server-side administrator/user device revoke marks the device revoked and revokes sessions bound to it. The next server request must reject that device/session; the device wipes its local vault when it reconnects. A device that never reconnects cannot be remotely wiped.

The marker is best-effort local state: clearing all site data may also remove it. Server session expiry and device/session revocation are the backstop, not an instantaneous offline guarantee.

## 9. Roles, policy, and data minimization

- Default policy is **off**. Recommend allowing `staff` and `field` first. Keep `owner`, `itadmin`, and `auditor` disabled; auditors remain read-only. Enable `head`/`supervisor` only after a policy decision and separate testing.
- An owner-level online setting may enable the feature for selected roles. Policy changes are audited. Admins can configure the policy online, but administrative work itself is never available in PIN-offline mode.
- Cache only the latest 60 confirmed messages per authorized channel and recommend an additional seven-day age limit. Cache the minimum channel list needed to open chat. Prune expired records on every successful sync and before vault enrollment.
- Do not cache voice audio, task data, profile secrets, access/refresh tokens, credentials, or general attachments for PIN unlock. Keep the text outbox bounded; show queue size and age, and require explicit user choice before clearing pending work.
- Encrypt user IDs and channel IDs inside payloads where practical; the bootstrap device ID and minimal routing metadata remain visible. Review metadata leakage before implementation.

## 10. Implementation phases (one agent session per phase)

1. **Backend and policy design:** confirm schema/RLS patterns; add the device table, policy, and nullable `auth_sessions.device_id` in one SQLite/Postgres-parity migration. Add route/RBAC/audit tests and migration verification.
2. **Device management and session binding:** implement password-confirmed enrollment/list/revoke endpoints, bind sessions to a device, reject revoked devices, and test refresh rotation, access-token rejection, ownership, cross-department denial, and audit records.
3. **Encrypted IndexedDB vault:** implement versioned KDF/wrap/encrypt/decrypt helpers and the safe plaintext-to-ciphertext migration. Unit-test tamper, wrong AAD, wrong PIN, interrupted migration, quota failure, ordering, and no-token-at-rest.
4. **Enrollment and offline unlock UI:** implement device naming, PIN set/unlock, lock screen, idle lock, attempt delays, and role/policy gates. Playwright-test online enrollment followed by cold offline tab unlock and verify there is no server session/token.
5. **Logout/revocation lifecycle:** implement offline pending-revocation state, online-first revocation before refresh/login, explicit erase, and remote device revoke. Test offline logout, browser restart, cookie/session revocation, expired session, and revoke while device is offline then reconnect.
6. **Chat sync integration:** allow only approved text/ack/read operations after full password authentication; test ordered replay, conflicts, backfill, user switching, department/role changes, and no duplicate messages.
7. **Security and release review:** run a headed Playwright offline matrix, two-user privacy checks, lockout/copy-and-reset demonstrations, XSS threat review, migration checks, mobile/low-end KDF benchmarks, and update user/admin help. Do not release until limitations and recovery behavior are accepted.

## 11. Decisions for Asif

| Decision | Recommendation |
|---|---|
| PIN format/length | Numeric PIN minimum 8 digits, encourage 10-12; optionally allow a longer passphrase. Do not reuse the existing 6-8 digit kiosk PIN policy. |
| Wrong attempts | Five failures start escalating delay; ten failures wipe the wrapped key and local encrypted data. Accept that local counters can be reset by a copied-storage attacker. |
| Allowed roles | Start with `staff` and `field`; keep `owner`, `itadmin`, and `auditor` off. Decide separately whether `head`/`supervisor` may opt in. |
| Organization toggle | Off by default; owner-controlled online policy, audited, with an explicit role allowlist. |
| Cache retention | Latest 60 messages/channel and no older than seven days; prune on sync and enrollment. |
| Idle lock | Five minutes hidden or inactive; provide a manual lock button. |
| Device count | Maximum three active devices per user; require revoking an old device before enrolling another. |
| Re-auth before sync | Require the account password online after PIN unlock; do not accept PIN or kiosk PIN as full re-auth. |
| Forgotten PIN | No server recovery key. Wipe the vault and re-download after online sign-in; unsynced queued messages are unrecoverable. |
| Offline logout | Erase local data immediately, then keep a pending-revocation marker and block auth until server revocation succeeds. Accept that remote revocation is impossible while disconnected. |
| Offline actions | Text, notice acknowledgement, and read cursor only; no voice capture/playback or other modules. |

## 12. Known weak points and release risks

- A PIN-derived key permits offline guessing from a copied vault. PBKDF2 cost and local lockout slow casual attempts but cannot impose a server-enforced limit.
- XSS or malware that runs while the vault is unlocked can read plaintext, capture the PIN, or misuse the current browser session.
- A device revoke cannot erase a device that remains offline. Pending logout cannot revoke an `HttpOnly` cookie until the server is reachable.
- Browser/OS backups, snapshots, swap, and flash wear-leveling mean deletion is not guaranteed secure erasure; legacy plaintext may survive in copies.
- AES-GCM nonce reuse under one key is catastrophic. Implementation must ensure fresh IVs, preserve format/version metadata, and fail closed on authentication errors.
- KDF settings that are too expensive can make unlock unusable on older phones; settings that are too cheap help brute-force attacks. Benchmark supported hardware and version the parameters.
- Browser storage can be evicted, cleared, or corrupted. There is no recovery for an unwrapped DEK if the PIN/key record is lost.
- Role, employment, department, or device policy can change while the device is offline. Cached access is necessarily stale until reconnection; short retention and a visible last-sync time reduce but do not remove this risk.
- The service worker only caches the app shell. A cold offline PIN screen still requires prior shell installation and a retained browser profile.
- Do not promise "secure logout", "remote wipe", or "offline authentication" without the above qualifications.
