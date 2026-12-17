# Offline device PIN UI — VAULT-5 design

**Status:** Design proposal only. No UI, API, policy, or vault behavior is enabled by this document. Do not start implementation until the owner approves the open decisions below. The feature flag and server policy must both remain off by default.

**Related design:** [offline-login-pin.md](./offline-login-pin.md)

## 1. Scope and invariants

Design the screens and interaction states for an eligible user to enroll and unlock an encrypted local chat vault. This is not a server login:

- The offline PIN only unwraps the local data-encryption key. It never creates or restores an access token, refresh token, JWT, or server session.
- A PIN, PIN hash, PIN-derived key, DEK, wrapped DEK, salt, chat payload, or PIN attempt must never be sent to or stored by the server.
- Keep the existing password login, kiosk login, confirmed logout, pending-logout processing, and their authorization checks intact when the client feature flag is off.
- Cached roles, departments, and channels are display snapshots, not current authorization. Offline UI exposes chat-only actions approved by [offline-login-pin.md](./offline-login-pin.md); it never exposes owner/configuration routes.
- The access token stays in its current session lifecycle. It is not a vault record or a PIN credential.
- Never silently delete plaintext or queued work during enrollment, rollback, expiry, or a failed attempt before the sixth. A successful migration must be verified before legacy data is removed.

### Current implementation facts

- `VAULT_MIGRATION_ENABLED` and `SESSION_SNAPSHOT_VAULT_ENABLED` are both `false`. The vault store, migration, and snapshot modules are not a PIN UI.
- `vault-store` accepts user and device IDs for status/unlock; its current persistent states are `vault_disabled`, `vault_locked`, `vault_unlocked`, `backoff_locked`, `retention_expired`, and `clock_rollback`. `wiped` is an operation result; after deletion, status reads as `vault_disabled`. `vault_enrolled` is an enrollment result, not a persisted status.
- `session-snapshot.js` currently generates a local `ecmsVaultDeviceId` when its vault feature is enabled. The server device-management API returns a separate UUID. No enabled app flow currently binds these identifiers together.
- `app.js` stores the access JWT in `sessionStorage`. `restoreOfflineSession()` first needs that token to derive a user ID; therefore it cannot discover a cold-start vault when a new tab has no token.
- The existing owner Setup view can read/update the global policy and list/revoke devices. The app does not currently provide owner enrollment/replacement forms, though the corresponding server routes exist.

These are constraints for the future UI, not permission to change or bypass server checks.

## 2. Enrollment and user journey

Enrollment is online only. It must not be offered from a kiosk-PIN session, a PIN-unlocked session, or while offline.

1. The owner enables the existing global offline policy only after the pilot is approved. The policy is off by default and its maximum age is 1–7 days; the owner may shorten but not extend the seven-day maximum.
2. The owner registers a device for one eligible user using the existing owner-controlled device-management contract. The acting owner's current password is confirmed by the server. The target user must be `head`, `supervisor`, `staff`, or `field`.
3. The target user signs in online with their normal account password after the owner has registered the device. Treat this as the fresh user-password confirmation before local vault creation. If that login is no longer recent when PIN setup begins, require another normal password login; do not create a PIN-specific server credential endpoint as a shortcut. This is separate from the owner's password required by the management endpoint.
4. The client snapshots that user's supported plaintext chat cache/outbox, encrypts into a staged vault, decrypts and verifies record counts, IDs, ordering, and hashes, then commits. Only after verification may it remove that user's plaintext cache/outbox and show “Offline access ready.”
5. On any failure, keep the old cache/outbox, keep the vault unavailable, show an explicit retry path, and do not claim that protection or enrollment succeeded. Any server device record created for a failed local enrollment needs an owner-visible cleanup path; do not silently leave a successful-looking device.

Changing the PIN requires online password re-authentication. It re-wraps the same local DEK only after the new PIN passes numeric and blocklist validation. A normal password sign-in is still required before reconnect sync.

### Login and cold-start routing

- If the feature flag is off, preserve the current login/refresh/offline-session path exactly.
- If online, use the existing normal login/refresh path; PIN unlock must not replace it.
- If offline and no local enrolled vault is discoverable, show the existing password login with a clear “online sign-in required” explanation. Do not show a PIN field for an unregistered device.
- If offline and an enrolled vault is discoverable, offer “Unlock this device” as a separate local action. Do not wait for or imply a server refresh, and do not create an authenticated session after PIN entry.
- Decrypted display data is available only after successful unlock. Until then, do not reveal cached user, role, department, channel names, or messages.
- A fresh tab with no session token must be supported by an explicit local-vault discovery design before implementation. See [cold-start vault discovery NEEDS DECISION](#55-cold-start-vault-discovery--needs-decision).

## 3. Screen and navigation behavior

“Close” never grants access or resets the persisted attempt journal. On small screens, use a full-width page/card rather than a narrow modal. A route change, tab close, or browser restart must not bypass lockout or expiry.

| Screen / state | Contents and actions | Back, close, or escape |
|---|---|---|
| Normal login / `vault_disabled` | Existing password and kiosk login unchanged. If online and eligible, an approved entry point may offer enrollment. | Existing behavior. No offline PIN form unless an enrolled vault is discoverable. |
| Owner device registration | Owner selects one eligible user, names the device, confirms the owner's current password, and reviews the replace warning if a device already exists. Uses the existing owner-only server API. | Cancel before submit has no effect. After a successful server registration, show that the target user still needs to finish local PIN enrollment. |
| Online password confirmation | Target user enters their normal account password again before local enrollment or PIN change. Do not send this password to a new PIN endpoint; normal authentication policy applies. | Cancel returns to the authenticated online app; do not create a local vault. |
| PIN setup / `enrolling` | Masked numeric input, 6–8 ASCII digits, blocklist validation, confirmation field, device name/status, and migration progress. Show only after policy, role, online session, and registered device checks. | Before migration starts, cancel safely. During conversion, disable duplicate actions and explain that plaintext is retained until verification. A failure returns to an explicit retry state, not “enabled.” |
| Enrollment complete / `vault_enrolled` result | Confirm that local encrypted data was verified and offline access is ready. Remind the user that PIN is not a sign-in. Store status subsequently reads locked until unlock. | Continue to normal authenticated app; closing does not undo a verified enrollment. |
| PIN unlock / `vault_locked` | “Unlock this device,” masked PIN, last successful online refresh time if available, and a distinct “Use password / online sign-in” fallback. Reveal no user/chat data before success. | Back/close returns to login without opening cached content or resetting failures. Offline password sign-in explains that a network is required. |
| Local chat / `vault_unlocked` | Cached chat only; prominent offline/stale status; approved text/ack/read-cursor queue actions only. Manual “Lock device” action. No admin/configuration controls. | Lock clears decrypted UI state and requires PIN again. Navigation cannot leave chat for a privileged route. |
| Lockout / `backoff_locked` | Show remaining time from the persisted deadline after the third wrong PIN; PIN submit disabled. Earlier wrong attempts have no timed delay. | Close/back does not shorten or reset the lock. After the deadline, return to PIN unlock. |
| Sixth-attempt wipe / transient `wiped` result | After the sixth wrong PIN, clearly state that this device's vault, cache, and unsent outbox were erased and online password sign-in plus enrollment is required. This is an outcome screen, not a confirmation prompt. | Continue to normal login. The persisted state is now `vault_disabled`. Never imply data recovery. |
| Expired / `retention_expired` | State that offline access expired and normal online password sign-in plus device/policy revalidation is required. Explicitly say the unsent outbox is preserved. | Close/back cannot reopen local data. Keep queued data encrypted and do not replay it. |
| Clock rollback / `clock_rollback` | Say the device clock moved backwards and local unlock is blocked pending online password revalidation. Do not offer “fix clock and continue.” | Close/back cannot bypass revalidation; pending outbox remains encrypted. |
| Device replacement warning | Owner sees which active device will be replaced, that its server sessions are revoked immediately, and that unsent messages on an offline old device may be stranded. Require owner password confirmation through the existing route. | Cancel leaves the old device active. Confirm performs server replacement; do not claim the old offline device was wiped. |
| Device revoke warning | Owner confirms device name and immediate bound-session revocation with their current password. State that an offline device cannot receive a remote wipe and queued messages may be inaccessible/stranded. | Cancel makes no request. On confirm, server revokes. At the old device's next online contact, stop replay and follow the approved wipe path. |
| Reconnect re-authentication | Require normal account password and online server/device/policy/role checks before any queue replay. The offline PIN is not accepted here. Show pending queue count without exposing message contents until authorized. | Cancel keeps replay stopped. Whether local read-only cache remains available while re-auth is pending is a separate choice; do not silently sync. |
| Migration failed / retry | Explain that legacy cache/outbox remains intact and vault is not enabled. Provide explicit-confirmation retry after the cause is resolved; never offer an implicit discard. | Cancel preserves all plaintext legacy data and leaves the vault inactive. |

### Vault-store status mapping

The UI must map actual `vault-store` results, not invent persistent states:

| Store status / result | UI mapping |
|---|---|
| `vault_disabled` | Normal login; enrollment entry only when online and the feature/policy/role gates permit it. |
| `vault_locked` | PIN unlock screen. |
| `vault_unlocked` | Local chat screen; manual/idle/background lock controls. |
| `backoff_locked` | Lockout screen with the persisted deadline and no PIN submissions. |
| `retention_expired` | Expiry screen; preserve outbox; require online password and device/policy revalidation. |
| `clock_rollback` | Clock warning; fail closed until online password revalidation. |
| `vault_enrolled` result | One-time enrollment-complete view; subsequent status is `vault_locked`. |
| `wiped` result | One-time wipe confirmation view; subsequent status is `vault_disabled`. |

`enrolling`, `wipe_pending`, and `server_revoke_pending` are workflow/UI states, not current `vault-store` statuses. Implementations must not persistently label them as store results without an approved state-model change.

## 4. English and Urdu UI copy

All strings must be in the app's English and Urdu dictionaries, escaped when inserted into HTML, and tested in both directions. Keep PIN digits left-to-right even when the page is Urdu/RTL. Copy below is proposed; it does not change kiosk-PIN strings.

| Key / screen | English | Urdu |
|---|---|---|
| `vaultSetupTitle` | Set up offline access | آف لائن رسائی سیٹ اپ کریں |
| `vaultSetupExplain` | This protects cached chat on this device. The offline PIN does not sign you in or authorize server access. | یہ اس ڈیوائس پر محفوظ چیٹ کی حفاظت کرتا ہے۔ آف لائن پن آپ کو سائن اِن نہیں کرتا اور نہ سرور تک رسائی دیتا ہے۔ |
| `vaultOwnerEnroll` | Register a device for an eligible user | اہل صارف کے لیے ڈیوائس درج کریں |
| `vaultDeviceName` | Device name | ڈیوائس کا نام |
| `vaultConfirmPassword` | Confirm your account password to continue | جاری رکھنے کے لیے اپنے اکاؤنٹ کے پاس ورڈ کی تصدیق کریں |
| `vaultPinTitle` | Create an offline PIN | آف لائن پن بنائیں |
| `vaultPinHint` | Use 6–8 digits (0–9). Common, repeated, and simple sequence PINs are not allowed. | ۶–۸ ہندسے (0–9) استعمال کریں۔ عام، دہرائے گئے، اور سادہ ترتیب والے پن قابلِ قبول نہیں۔ |
| `vaultPinRepeat` | Confirm offline PIN | آف لائن پن دوبارہ درج کریں |
| `vaultPinInvalid` | Choose an unblocked PIN with 6–8 digits. | ۶–۸ ہندسوں کا ایسا پن منتخب کریں جو ممنوعہ فہرست میں نہ ہو۔ |
| `vaultPinMismatch` | The PINs do not match. | دونوں پن ایک جیسے نہیں ہیں۔ |
| `vaultMigrating` | Protecting and verifying this device's offline data… | اس ڈیوائس کے آف لائن ڈیٹا کو محفوظ اور جانچا جا رہا ہے… |
| `vaultMigrationFailed` | Offline data is unchanged and the vault is not enabled. You can retry after the problem is resolved. | آف لائن ڈیٹا تبدیل نہیں ہوا اور والٹ فعال نہیں کیا گیا۔ مسئلہ حل ہونے کے بعد دوبارہ کوشش کریں۔ |
| `vaultReady` | Offline access is ready. Keep your PIN private; it is not your account password. | آف لائن رسائی تیار ہے۔ اپنا پن خفیہ رکھیں؛ یہ آپ کے اکاؤنٹ کا پاس ورڈ نہیں ہے۔ |
| `vaultUnlockTitle` | Unlock this device | اس ڈیوائس کو اَن لاک کریں |
| `vaultUnlockExplain` | This PIN opens encrypted data on this device only. It does not sign you in. | یہ پن صرف اسی ڈیوائس پر خفیہ شدہ ڈیٹا کھولتا ہے۔ یہ آپ کو سائن اِن نہیں کرتا۔ |
| `vaultNoLocalVault` | No offline vault is registered on this device. | اس ڈیوائس پر کوئی آف لائن والٹ درج نہیں۔ |
| `vaultPolicyUnavailable` | Offline access is unavailable. Connect and sign in with your account password. | آف لائن رسائی دستیاب نہیں۔ انٹرنیٹ سے جڑ کر اپنے اکاؤنٹ کے پاس ورڈ سے سائن اِن کریں۔ |
| `vaultPinPrompt` | Enter your offline PIN | اپنا آف لائن پن درج کریں |
| `vaultCheckingPin` | Checking PIN… | پن کی جانچ ہو رہی ہے… |
| `vaultWrongPin` | Could not unlock this vault. Check the PIN and try again. | یہ والٹ اَن لاک نہیں ہو سکا۔ پن دیکھ کر دوبارہ کوشش کریں۔ |
| `vaultLockout` | Too many incorrect attempts. Try again in {time}. | بہت سی غلط کوششیں ہوئیں۔ {time} بعد دوبارہ کوشش کریں۔ |
| `vaultOfflineStatus` | Offline — cached chat may be out of date. | آف لائن — محفوظ چیٹ پرانی ہو سکتی ہے۔ |
| `vaultLastUpdated` | Last updated {time} | آخری بار تازہ کیا گیا: {time} |
| `vaultSixthAttemptWarning` | One more incorrect PIN will erase this vault, cached chat, and unsent messages from this device. | ایک اور غلط پن سے اس ڈیوائس کا والٹ، محفوظ چیٹ، اور نہ بھیجے گئے پیغامات مٹ جائیں گے۔ |
| `vaultWiped` | The sixth incorrect attempt erased this device's vault, cache, and unsent messages. Sign in online with your password to enroll again. | چھٹی غلط کوشش پر اس ڈیوائس کا والٹ، کیش، اور نہ بھیجے گئے پیغامات مٹا دیے گئے۔ دوبارہ اندراج کے لیے آن لائن پاس ورڈ سے سائن اِن کریں۔ |
| `vaultExpired` | Offline access expired. Your unsent messages are still saved. Connect and sign in with your password to revalidate this device. | آف لائن رسائی کی مدت ختم ہو گئی۔ آپ کے نہ بھیجے گئے پیغامات محفوظ ہیں۔ اس ڈیوائس کی دوبارہ تصدیق کے لیے انٹرنیٹ سے جڑ کر پاس ورڈ سے سائن اِن کریں۔ |
| `vaultClockRollback` | The device clock moved backwards. Unlock is blocked until you sign in online with your password. | ڈیوائس کی گھڑی پیچھے کی گئی ہے۔ آن لائن پاس ورڈ سے سائن اِن ہونے تک اَن لاک بند رہے گا۔ |
| `vaultReplaceWarning` | Replacing this device immediately revokes the old device and its server sessions. An offline old device cannot be wiped remotely; unsent messages may be stranded. | اس ڈیوائس کو بدلنے سے پرانی ڈیوائس اور اس کے سرور سیشن فوراً منسوخ ہوں گے۔ آف لائن پرانی ڈیوائس کو دور سے نہیں مٹایا جا سکتا؛ نہ بھیجے گئے پیغامات وہیں رہ سکتے ہیں۔ |
| `vaultRevokeWarning` | Revoking this device ends its bound server sessions. If it is offline, its local data remains until it reconnects; queued messages may be stranded. | اس ڈیوائس کو منسوخ کرنے سے اس کے منسلک سرور سیشن ختم ہوں گے۔ اگر یہ آف لائن ہے تو مقامی ڈیٹا دوبارہ جڑنے تک اسی میں رہے گا؛ قطار کے پیغامات وہیں رہ سکتے ہیں۔ |
| `vaultReconnectPassword` | Sign in with your account password before any messages sync. The offline PIN cannot authorize sync. | کسی بھی پیغام کی ہم وقت سازی سے پہلے اپنے اکاؤنٹ کے پاس ورڈ سے سائن اِن کریں۔ آف لائن پن ہم وقت سازی کی اجازت نہیں دے سکتا۔ |
| `vaultOnlineRequired` | Connect to the internet and sign in with your account password. | انٹرنیٹ سے جڑیں اور اپنے اکاؤنٹ کے پاس ورڈ سے سائن اِن کریں۔ |
| `vaultUsePassword` | Use password / online sign-in | پاس ورڈ / آن لائن سائن اِن استعمال کریں |
| `vaultLockAction` | Lock device | ڈیوائس لاک کریں |
| `vaultContinue` | Continue | جاری رکھیں |
| `vaultRetry` | Retry | دوبارہ کوشش کریں |
| `vaultCancel` | Cancel | منسوخ کریں |
| `vaultBack` | Back | واپس |
| `vaultClose` | Close | بند کریں |
| `vaultKioskSeparation` | Kiosk PIN signs in with an employee ID. Offline device PIN only unlocks local encrypted chat. | کیوسک پن ملازم آئی ڈی کے ساتھ سائن اِن کرتا ہے۔ آف لائن ڈیوائس پن صرف مقامی خفیہ شدہ چیٹ اَن لاک کرتا ہے۔ |

Do not vary the wrong-PIN message to reveal whether a record, PIN, or authentication tag was invalid. The fifth-failure warning is intentionally specific about the consequence.

## 5. Recorded decisions

### 5.1 Owner-initiated enrollment

**Accepted:** the owner allows the target user, then the target user signs in online and enters their account password again on their own device before setting the offline PIN. The owner never sees or handles the PIN, and the PIN or PIN-derived material is never sent to or stored on the server.

**PR #53 support check:** PR #53 has the server pieces for owner authorization/lifecycle: owner-only policy/device endpoints, owner password confirmation for mutations, fixed eligible roles, replacement/revoke, and bound-session revocation. It does **not** implement the accepted hand-off exactly:

- `POST /api/auth/offline-devices` immediately creates an active server device record for a selected user. It has no owner “allowed/pending” state or target-user acknowledgement/claim step.
- The normal login route authenticates a target password, but there is no API/contract proving a recent target-user password confirmation specifically for vault/PIN setup or tying that confirmation to an owner allowance.
- The routes have no target-vault/PIN setup completion endpoint. This is correct: a server enrollment endpoint must not receive PIN/key material. The missing piece is a client/UI hand-off plus lifecycle status and owner-visible incomplete-device handling. An additive pending/claimed server contract is required if owner allowance must precede active server enrollment; it must not be inferred from the existing POST.
- Existing owner Setup UI does not provide owner enrollment/replacement forms.

Exact gap: VAULT-6 needs the owner allow/register UI and, if the accepted owner-allow-then-user-complete flow requires a pending state, an additive server lifecycle contract. Existing `POST` supports immediate owner-registered-device creation, not target consent/PIN setup. No proposed API may receive PIN, PIN hash, salt, wrapped key, DEK, or derived key.

### 5.2 Idle lock

**Accepted:** lock after five minutes of inactivity or five minutes in the background. Manual lock remains. Reset semantics for input/scroll/background time must be specified in implementation tests.

### 5.3 Biometrics / WebAuthn

**Accepted:** no biometric/WebAuthn option in this release. It requires separate design and review later.

### 5.4 Kiosk and offline PIN entry points

**Accepted:** separate entry points. “Kiosk / ID card” is server-checked login that creates a server session. “Unlock this device” is local-only offline vault unlock and never creates/restores a server session or sends the offline PIN to a login endpoint.

## 5.5 Cold-start vault discovery — NEEDS DECISION

**Constraint:** a cold offline tab has no access JWT in `sessionStorage`, while `vault-store.getStatus()` and `unlock()` require `userId` and `deviceId`. `session-snapshot.js` can create a local random `ecmsVaultDeviceId`; PR #53 returns a different server device UUID. The app cannot currently use `tokenUserId()` to locate the vault in a fresh tab. A locator is not authentication and cannot prove revocation while offline.

### Option A — Plaintext non-secret locator

Persist plaintext `userId`, `deviceId`, and display name as a non-secret local locator. Vault data remains encrypted and only the PIN/key flow may decrypt it.

- **Leaks:** origin storage/browser backups reveal account/user and server-device identifiers plus display name, account/device existence, and approximate usage metadata.
- **XSS/shared profile:** same-origin script can read, enumerate, mutate, or delete the locator and misroute the UI. It must not gain PIN, derived key, DEK, or plaintext through the locator. CSP/escaping are necessary; XSS remains a severe same-origin risk. Other people using the same browser profile can see/enumerate accounts/devices, but protected data still requires the PIN except where PIN or an unlocked key is already available.
- **Clear storage:** deleting the origin removes discovery and may make the vault appear unregistered; it must not claim remote revoke or recovery.
- **Multi-user phone:** require strict per-user/device isolation or explicit account selection; no switch may read/sync/delete another user's cache/outbox. OS/browser-profile separation is preferred.
- **Revoked device:** while offline, no remote status is reliable. Only a previously received durable tombstone may be honored; otherwise stop replay and require reconnect/server revalidation. Never claim remote wipe or revoke while offline.
- **Fail closed/PIN-key rules:** validate locator shape/binding; never authenticate a vault from plaintext locator metadata. Ciphertext AAD must bind canonical IDs and unwrap/decrypt must remain the only plaintext gate. PIN, hash, derived/wrapping key, DEK, wrapped key/salt copies, tokens, and chat payload must not enter the locator or server. Integrity/ID mismatch gives a uniform failure and no partial plaintext.

### Option B — Opaque local locator plus canonical server UUID

Store an opaque random local index/key pointing to an authenticated vault record. Bind canonical PR #53 server device UUID and user ID inside encrypted metadata and validate against an authenticated manifest.

- This leaks less account/display metadata, but origin storage/XSS can still learn opaque vault presence/count and can enumerate or substitute records.
- It supports JWT-free cold lookup while keeping canonical IDs and names out of the simple plaintext locator.
- Mutation/substitution needs shape, AAD, and binding checks plus reconnect server checks. Multi-user selection and list integrity need a separate design.

### Option C — Server-assisted mapping contract

Bind the PR #53 server device UUID to a random local vault locator during online enrollment, in an additive, reviewed server/client mapping contract.

- It offers the clearest lifecycle and owner-visible incomplete/pending state, but adds another source of truth/API and a mapping metadata surface.
- Offline discovery remains local after provisioning; revocation still needs durable tombstones plus reconnect/server revalidation.
- It has the largest implementation/review surface and cryptographic secrets/PIN must remain client-only.

**Recommendation:** Option B for further design, provided account/device selection and encrypted binding are specified. Prefer PR #53's UUID as the canonical server/session/revoke identity and an opaque local locator for JWT-free discovery. Option A is simpler for a single vault/profile but unnecessarily exposes account/device metadata. Option C is appropriate only if owner pending/claimed lifecycle cannot be represented safely with existing registration plus an incomplete-local-enrollment record.

**Owner decision required:** choose A, B, or C and define cold-start account/device selection, locator integrity, and multi-user behavior. This section remains NEEDS DECISION and must not be implemented as assumed behavior.

## 6. Rollout, pilot, and rollback

Use two independent gates:

1. A client UI/integration feature flag, hard-coded `false` by default until the approved pilot build.
2. The existing owner-controlled global `offline_login_policy.enabled`, which is currently off by default.

Neither gate may imply the other is enabled. A client flag alone must not bypass server policy, eligibility, or owner authorization. The current owner policy is global; there is no department-specific policy. A one-department pilot means the owner registers only one consenting eligible user in that department, not that the policy is scoped to the department.

### Pilot

1. Keep the client flag off in normal builds and the server policy off.
2. Choose one test department and one consenting eligible account. Verify that role and department are correct online; never pilot on owner, auditor, or IT administrator accounts.
3. Owner enables the existing policy and uses the approved owner enrollment flow for only that user. The target user signs in normally, confirms their own password, and completes migration and PIN setup.
4. Verify cached content/outbox, logout, unlock, lockout, expiry, device revoke/replacement, and reconnect behavior on disposable data before widening the pilot.
5. Record no PIN, hashes, keys, or message text in server audit/logs. Audit only allowed actor/device lifecycle metadata.

### Rollback

- Stop new enrollment first. Set the server policy off and turn the client feature flag off in the approved release path.
- **Flag OFF does not decrypt, delete, or restore plaintext.** Existing vault records remain encrypted and inaccessible through the disabled UI; legacy plaintext is not recreated. Do not copy decrypted data back into `ecms-offline` or `ecmsOfflineSession`.
- Policy-off devices must be handled according to the existing policy: an online device is blocked/wiped at its next authenticated contact; a device that remains offline cannot receive a remote wipe. Do not claim immediate remote erasure.
- Do not erase a user's encrypted vault or outbox as generic rollback cleanup. Use a separate, explicit, confirmed erase/revoke flow with its warning. Preserve any still-plaintext legacy data when migration never verified.
- Before re-enabling, inspect the device list and resolve incomplete migrations or pending server revocations. Do not switch a feature flag back on as a data-recovery mechanism.

## 7. Forgotten PIN, replacement, and revoke

- There is no PIN recovery. A forgotten PIN cannot be reset by the server because the server stores no PIN, hash, salt, wrapped key, or recovery secret.
- Tell the user that a new enrollment cannot recover the old vault. Wiping/replacing the old vault loses its cached messages and unsent outbox. Require a clear, affirmative acknowledgement before local erase.
- The user must sign in online with their normal account password. The current device-management mutation endpoints are owner-only; the owner must use the existing password-confirmed replace/revoke contract unless a separately approved self-service API is added.
- For a new PIN after forgetting the old one: owner revokes/replaces the server device record, the user signs in online, and a new local vault is enrolled from any still-authorized online source. Do not promise that old offline-only queued messages are recoverable or transferable.
- Replacing/revoking immediately disables the old device's bound server sessions. If that device is offline, its local ciphertext cannot be remotely erased. On reconnect, it must stop replay; only after online server status/policy checks may the approved wipe occur.
- Ordinary lockout attempts 1–5 do not silently erase anything. Attempt 6 follows the previously approved wipe decision without a second confirmation, because the bilingual warning is shown before that attempt.

## 8. Accessibility, input, and responsive layout

- At 380px and desktop widths, use a single-column card with wrapping labels/warnings, no horizontal page overflow, and buttons large enough for touch. Never place the sixth-attempt warning only in a tooltip or color.
- On Urdu screens set document and drawer direction to RTL, mirror drawer placement/open-close behavior, and preserve focus order. PIN fields remain `dir="ltr"` and use a numeric keyboard. Specifically regression-test the prior RTL drawer issue tracked by #52.
- Use visible labels (not placeholder-only), keyboard-accessible controls, visible focus, correct heading order, error text connected to its field, and `aria-live="polite"` for progress/countdown/status. Move focus to validation errors without exposing sensitive data.
- Mask the PIN, set a bounded maximum length of eight, accept only ASCII digits 0–9, and validate 6–8 digits plus the agreed blocklist. Do not silently strip non-digits or normalize pasted content.
- Permit deliberate paste into the PIN field; validate it identically to typed input. Never read or write the clipboard. Do not invite password managers to fill this local PIN; use `autocomplete="off"` and a distinct field label. Account password fields keep normal password-manager/autofill behavior.
- While PBKDF2/AES work is in progress, disable duplicate submits and announce “Checking PIN…” without displaying the PIN, derived key, or an optimistic unlocked screen. Do not add a different per-attempt timer: preserve the approved no-delay first/second, third-attempt ten-minute lock, fifth-attempt warning, and sixth-attempt wipe.
- Use a uniform wrong-PIN/integrity error. Do not reveal whether the PIN or encrypted metadata was wrong. Never log the input or include it in telemetry.
- Kiosk login remains a separate “Kiosk / ID card” route with employee ID and server-checked kiosk PIN. Offline unlock uses “Unlock this device”; it never submits to the kiosk or password-login API.

## 9. Test checklist

Run real Playwright/Chromium coverage with service workers enabled for offline cases. Run each applicable case on desktop and at 380px, in English and Urdu. Use disposable user/device/storage fixtures; no real provider or production account.

### Screen and navigation

- Feature flag off regression: existing login, kiosk, pending logout, session snapshot, and offline behavior remain unchanged.
- Flag on + policy off, ineligible role, owner/auditor account, kiosk session, offline enrollment attempt, or unregistered device: no enrollment/unlock bypass; safe normal login path.
- Owner registration/replacement/revoke: owner password required; non-owner mutation remains 403; auditor listing remains redacted/read-only; current server policy and role gates are unchanged.
- Enrollment and local password confirmation are distinct; target user cannot supply an offline PIN as server authentication.
- Each screen has the specified English and Urdu strings. RTL drawer opens from the correct side, closes correctly, preserves keyboard focus, and has no 380px overflow (#52 regression).
- PIN field rejects short, long, non-ASCII, repeated, ascending/descending, and blocklisted values; accepts a valid unblocked 6–8 digit PIN. Paste follows the same validation, does not silently alter input, and clipboard APIs are never called.
- Accessibility: labels, field/error association, focus visibility/order, keyboard-only navigation, screen-reader progress/countdown/warning, high contrast, and text zoom.
- Kiosk login and offline unlock labels, input fields, requests, and outcomes cannot be confused.

### State, data, and lifecycle

- `vault_locked` correct/wrong PIN; no partial plaintext before successful unlock; uniform wrong/integrity error.
- `backoff_locked`: first/second attempts have no timed delay; third starts ten minutes; restart preserves deadline; attempts during lock, cancel, and clock edits do not reset/bypass it.
- Fifth failure shows bilingual next-attempt wipe warning; sixth wrong PIN wipes only the target user's vault/cache/outbox and leads to online password login. Another user's records remain.
- Expiry and clock rollback lock access/replay but preserve the encrypted outbox; successful online password/device/policy revalidation is required.
- Manual, idle, and background lock clear decrypted DOM/UI and prevent subsequent chat actions; test the accepted five-minute idle/background duration.
- Replace/revoke shows bilingual loss/offline-device warning, server sessions are revoked, old offline device is not claimed to be remotely wiped, and reconnect stops replay before any wipe.
- Reconnect requires normal password authentication and server checks before queue replay; offline PIN does not mint a token or cause API mutation/replay.
- Migration success verifies IDs/order/count/hash before removing legacy data; failure, quota exhaustion, tab closure, and crash retain the plaintext source and keep the vault disabled. Explicit retry is idempotent.
- Flag-off rollback never reconstructs plaintext. Wipe/erase affects only the target user/device and must not silently clear another user's queue.
- Inspect IndexedDB, Cache Storage, sessionStorage, requests, and logs: no PIN, PIN hash, derived key, DEK, token in vault, or plaintext session snapshot after flag-on.
- Test browser restart and cold offline startup with no sessionStorage JWT after the vault-discovery decision is implemented.

Preserve the existing threat-test names in [offline-login-pin.md](./offline-login-pin.md), including `PIN-001..003`, `LOCK-001..003`, `WIPE-001..002`, `CLOCK-001..002`, `REVOKE-001..002`, `POLICY-001`, `CONV-001..004`, `STORE-001..004`, `SESSION-001..007`, `REAUTH-001`, `REPLAY-001..002`, `KEY-001`, and `RETENTION-001`. Add focused Playwright assertions for the new screens; do not replace the storage/security tests with UI-only checks.

## 10. Proposed Copilot PR sequence after VAULT-5

Every implementation PR remains small, default OFF, and reversible. Do not merge a PR with red CI or unresolved data-loss behavior. Never change server guards to make the UI easier.

| PR | Bounded scope | Gates and rollback |
|---|---|---|
| **VAULT-6 — owner registration and pilot gates** | Add only the missing owner enrollment/replacement UI using existing `/api/auth/offline-policy` and `/api/auth/offline-devices` contracts; bilingual confirmation, user/role selection, device name, and warning. No PIN UI or offline unlock. Resolve the owner-vs-user password contract and device-ID mapping first. | Default client integration off; owner-only API checks, auditor redaction, and one-user pilot tests. Roll back by hiding the new UI and disabling policy; do not delete local records. |
| **VAULT-7 — local PIN enrollment** | Online target-user password re-confirmation, numeric/blocklist PIN setup, staged migration, exact verification, and explicit retry/failure screens. Do not expose cold unlock yet. | Flag off; migration/quota/crash/two-user tests. Roll back without plaintext restoration; preserve verified encrypted vaults and pending outboxes. |
| **VAULT-8 — cold unlock and state screens** | Add discoverable-vault unlock, `vault_locked`, `backoff_locked`, sixth-attempt warning/result, expiry and clock screens. Keep PIN local-only; no queue replay. | Default off; headless IndexedDB and English/Urdu Playwright on desktop/380px. Rollback hides entry points; do not erase data. |
| **VAULT-9 — lock and device lifecycle UX** | Manual/idle/background lock, owner replacement/revoke warnings, wipe and policy-off states. Implement only after the idle-time and cold-start decisions are approved. | Default off; lockout, two-user, replacement, offline-revoke and no-remote-wipe tests. Rollback preserves encrypted data; explicit revoke/wipe remains separate. |
| **VAULT-10 — reconnect re-authentication** | Require normal online password and current server device/policy/role checks before replay; stop on revoke/policy disable and preserve pending operations on retryable failures. | Default off; auth/session/replay/idempotency and redaction tests. Rollback blocks replay and retains outbox; never re-enable legacy plaintext. |
| **VAULT-11 — pilot accessibility and release gate** | Close remaining copy/RTL/a11y issues, verify all screens and threat tests, record supported-device KDF performance, and document rollout/rollback. | Full headed Playwright matrix, existing npm/CI gates, owner approval. Do not enable for general users until signed off. |

Do not combine a production/default-on toggle with any implementation PR. A release must have a separate, explicit approval after all decisions and tests are complete.

## 11. Highest risks before implementation

1. **Cold offline discovery is not specified.** No JWT means no current user ID for `vault-store` lookup; current local `ecmsVaultDeviceId` differs from the server UUID. This blocks an honest “Unlock this device” flow until identifiers and minimal locator metadata are approved.
2. **Offline numeric-PIN guessing is inherently possible.** The PIN is short, local attempt state can be reset by a copied profile, and no server can enforce an offline delay. UI warnings and PBKDF2 reduce casual misuse but do not make a copied vault tamper-proof.
3. **Data loss and remote-revoke limits.** The sixth wrong attempt deliberately deletes unsent work; replace/revoke or policy disable cannot remotely wipe an offline device, and messages may be stranded. Clear bilingual warnings and preserve outbox on expiry/failure.

## 12. References and implementation gate

- [Vault format, threat model, accepted policy, and existing threat tests](./offline-login-pin.md)
- [Vault state and adapter API](../../public/vault-store.js)
- [Default-off plaintext migration](../../public/vault-migration.js)
- [Default-off encrypted session snapshot and local device ID](../../public/session-snapshot.js)
- [Current login, logout, and offline restore flow](../../public/app.js)
- [Owner policy/device routes and kiosk PIN route](../../server/routes/org.js)
- [Role allowlist and refresh-session/device binding](../../server/auth.js)

**Before implementation:** resolve the cold-start user/device locator in Section 5.5. Keep the client feature flag and owner policy off until the approved pilot and rollback have been verified.
