# VAULT-6 design — owner device lifecycle and PIN enrollment hand-off

**Status:** Design only. No code, test, migration, public UI, policy, or deployment change is included. Keep the client feature flag and offline policy off until approval.

**Related decisions:** [Offline PIN UI design](./offline-login-pin-ui.md), especially accepted owner-initiated enrollment and cold-start Option B.

## 1. Scope

VAULT-6 covers only server-approved device allow/register lifecycle and the owner Setup-page UI needed to let an eligible target complete local offline-PIN enrollment. It does not add a PIN UI, vault unlock, PIN or key endpoints, migrations, or public/vault code.

The following remain strictly local/client-side:

- Offline PIN and confirmation;
- PIN-derived wrapping key and DEK;
- salt, wrapped DEK, ciphertext, and local attempt journal;
- opaque local locator and local vault metadata.

The server stores only account/device lifecycle metadata and session binding, never PIN or cryptographic material.

## 2. Owner Setup page

Owner is the only role allowed to mutate allow, replace, and revoke. Auditors remain read-only/redacted. Other roles receive 403.

### English/Urdu copy

| Key | English | Urdu |
|---|---|---|
| `vaultOwnerAllowTitle` | Allow offline device enrollment | آف لائن ڈیوائس اندراج کی اجازت |
| `vaultOwnerAllow` | Allow device | ڈیوائس کی اجازت دیں |
| `vaultOwnerAllowHint` | Allow an eligible user to complete offline PIN setup on their device. | اہل صارف کو اپنی ڈیوائس پر آف لائن پن سیٹ اپ مکمل کرنے دیں۔ |
| `vaultOwnerReplaceTitle` | Replace offline device | آف لائن ڈیوائس بدلیں |
| `vaultOwnerReplaceWarning` | Replacement revokes the old device and its bound sessions immediately. The old offline device cannot be remotely wiped. Unsent messages may be stranded. | تبدیلی سے پرانی ڈیوائس اور اس کے منسلک سیشن فوراً منسوخ ہوں گے۔ آف لائن پرانی ڈیوائس کو دور سے نہیں مٹایا جا سکتا۔ نہ بھیجے گئے پیغامات شاید دستیاب نہ رہیں۔ |
| `vaultOwnerRevokeWarning` | Revoking ends this device's bound server sessions. An offline device cannot be remotely wiped. | منسوخ کرنے سے اس ڈیوائس کے منسلک سرور سیشن ختم ہوں گے۔ آف لائن ڈیوائس کو دور سے نہیں مٹایا جا سکتا۔ |
| `vaultPendingStatus` | Waiting for target to complete enrollment | ہدف صارف کے اندراج مکمل کرنے کا انتظار |
| `vaultClaimedStatus` | Target setup complete | ہدف صارف کا سیٹ اپ مکمل |
| `vaultExpiredStatus` | Allowance expired | اجازت کی مدت ختم |
| `vaultOwnerPasswordPrompt` | Enter your current password to confirm | تصدیق کے لیے اپنا موجودہ پاس ورڈ درج کریں |
| `vaultPendingExpiry` | Allowance expires {time} | اجازت {time} تک ختم ہوگی |
| `vaultTargetClaimPrompt` | Confirm your account password to continue device setup | ڈیوائس سیٹ اپ جاری رکھنے کے لیے اپنے اکاؤنٹ کا پاس ورڈ تصدیق کریں |

### 380px / RTL behavior

- Setup page panels remain full-width and wrap; no horizontal page overflow.
- Device table becomes stacked rows/cards or horizontally avoided with visible name/status/action labels.
- Urdu document/drawer direction is RTL and drawer placement/focus are mirrored. Numeric PIN fields remain `dir="ltr"`, even inside RTL.
- Do not put replace/revoke confirmation only in a tooltip or color. Provide explicit destructive-action text and focus.
- Pending/claimed/expired states have text and status icon, not color alone.

### Owner flows

1. Owner enables policy and selects an eligible `head`, `supervisor`, `staff`, or `field` user.
2. Owner enters a device name and current password.
3. Owner sees pending allowance, expiry, target, and cancel/revoke action.
4. Target signs in normally and must complete fresh password confirmation before local vault/PIN setup.
5. The target is shown a pending allowance specific to the target account/device name. Claim records the device UUID and target completion; actual local vault success is a separate client lifecycle update.
6. Replace/revoke uses the current password-confirmed #53 endpoints/contract. Replace warning precedes confirmation.

Owner cannot see or enter the target PIN, and owner controls must not prefill or proxy a target password.

## 3. #53 gap and proposed additive lifecycle contract

The #53 routes remain owner-only and password-confirmed:

- `GET /api/auth/offline-policy`;
- `PUT /api/auth/offline-policy`;
- `GET /api/auth/offline-devices`;
- `POST /api/auth/offline-devices`;
- `POST /api/auth/offline-devices/:id/replace`;
- `POST /api/auth/offline-devices/:id/revoke`.

Gap: `POST /api/auth/offline-devices` is immediate active-device creation. It has no allowance/pending/claim lifecycle and the normal login route does not prove a target password confirmation made for vault setup. An additive pending/claim flow is necessary for accepted owner-allow → target-confirm/password → target-local-PIN-set behavior.

### Proposed additive resources

No proposed field or endpoint receives a PIN, PIN hash, PIN-derived key, salt, wrapped DEK, DEK, or ciphertext.

Add `offline_device_enrollment_requests`:

| Field | Purpose |
|---|---|
| `id` | opaque request UUID |
| `user_id` | eligible target |
| `name` | device display name |
| `allowed_by` | owner user ID |
| `state` | `pending`, `claimed`, `completed`, `cancelled`, `expired`, `revoked` |
| `allow_nonce_hash` | HMAC/hash of a random, server-generated claim nonce (not bearer secret in logs) |
| `allowed_at`, `expires_at` | lifecycle timestamps |
| `claimed_at`, `completed_at` | target lifecycle timestamps |
| `active_device_id` | canonical #53 device UUID after successful claim/completion, nullable |
| `replaced_from_id` | optional prior device UUID for replacement |

Server and policy tables remain server-only with RLS enabled and no public Data API policy. SQLite and PostgreSQL parity requires additive migrations and `verify:migrations`/smoke coverage.

### Proposed endpoints

Names are contract proposals for implementation approval:

| Endpoint | Actor | Purpose |
|---|---|---|
| `POST /api/auth/offline-device-requests` | owner | Create pending allowance; verify owner password, policy enabled, target role/active state, and no conflicting active/pending device. |
| `GET /api/auth/offline-device-requests` | owner/auditor | Owner full lifecycle metadata; auditor redacted status/timestamps, no target identity/name unless that is already approved by the existing redaction policy. |
| `POST /api/auth/offline-device-requests/:id/cancel` | owner | Cancel pending/claimed request; owner password confirmation. |
| `POST /api/auth/offline-device-requests/:id/claim` | target | Prove fresh target password and bind this authenticated target to request; never accept PIN/key material. |
| `POST /api/auth/offline-device-requests/:id/complete` | target | Complete server lifecycle after target local vault generation/migration has succeeded. Send only canonical device/request IDs and completion proof; exact local-success proof is a NEEDS DECISION item below. |

Could the target claim/complete be split? Claim should prove account/target and return a short-lived claim capability. Completion should be an authenticated target call tied to that capability; retry must be idempotent.

### Owner allow and target claim

1. Owner calls allow with owner `current_password`, target user ID, name, and policy consent.
2. Server creates pending request and canonical reserved device UUID. A random claim nonce is generated; only an opaque hash/reference needed for correlation is stored.
3. Target must authenticate normally and call claim while request is pending and unexpired. Claim requires `current_password` and should verify:
   - authenticated target equals `user_id`;
   - target role is allowed;
   - policy remains enabled;
   - active device/pending conflicts are resolved;
   - password equals target's current password.
4. Server records `claimed_at`; no PIN or key is sent.
5. Target performs local vault creation/migration; only after local success calls complete. Server creates/activates canonical #53 device, binds new sessions as #53 already does, and marks request completed.
6. Local failure keeps target's pending/claimed request; plaintext remains and vault is not enabled. Server should not mark complete or active.

“Fresh password” can mean password re-entry immediately before claim/complete, not merely an existing access token. Exact freshness window needs approval. Recommended: claim requires password re-entry and remains valid for a short bounded setup window (15–30 minutes); complete may require same setup capability rather than password re-entry. This is a NEEDS DECISION.

### Pending expiry

Pending/claimed requests expire after an owner-configured or fixed short setup interval. Recommended 30 minutes for claimed, 24 hours for pending, but owner-configured expiry is an open implementation decision. Expiry must not delete target plaintext or active server devices. Expired pending/claimed requests require owner re-allow; active completed devices remain unaffected.

### Replace/revoke

Replacement should create a pending request or require owner allow for the replacement user/device, revoke old #53 sessions as the existing replace route does, then target completes against the new canonical UUID. Exact atomicity is:

- server replace revokes previous sessions/device and activates reserved replacement according to existing route semantics;
- incomplete local replacement must not silently claim success;
- old device must not be remotely wiped and may retain local ciphertext;
- target outbox stranded warning remains.

Revoke keeps existing owner password confirmation and bound-session revocation. Pending requests for a revoked user/device are cancelled/expired by server policy.

### Guards and redaction

- Only owner may allow/cancel/replace/revoke policy/device requests.
- Target may only claim/complete own pending request.
- Auditor sees redacted lifecycle/timestamps/status and no unnecessary target identity/device name.
- Non-owner/non-target gets 403 or indistinguishable 404 where enumeration is a concern.
- Role, active-account, policy, and active-device checks occur at allow, claim, complete, and reconnect.
- No audit/log/request body may contain PIN, PIN hash, salt, wrapping key, DEK, or ciphertext.

## 4. Options

### A — Existing POST plus owner Setup UI only

Retain `POST /api/auth/offline-devices` as the create-active operation. Add owner UI and target local setup without pending/claim state.

**Trade-off:** smallest server change and migration surface. It does not satisfy owner allow → target fresh-password-confirm → target device completion; owner UI could create active server state before target setup, and local failure may leave an active-looking device.

### B — Additive pending/claim contract (recommended)

Add request table/endpoints while keeping existing #53 POST routes for migration compatibility. Owner allow creates pending; target claim proves fresh password; target completion creates/activates canonical #53 device.

**Trade-off:** correct lifecycle and auditability; additional endpoints/table/migration and two sources of truth during transition. The existing POST should be disabled for UI use or clearly labeled legacy until migration is complete.

### C — Extend existing POST/replace routes with request fields

Add `state`, allowance, claim, expiry fields to `offline_login_devices` and overload existing endpoints.

**Trade-off:** fewer tables but risk to session/device foreign keys and the existing one-active-device invariant. Replacement/revoke semantics become coupled to setup state and could break #53 clients. Not recommended.

**Recommendation:** B. Keep existing endpoints for compatibility, but VAULT-6 UI should use the additive pending/claim contract. C is too risky. A should not be presented as satisfying the accepted hand-off.

## 5. Cold-start Option B impact on vault-store

No code changes occur in this design. The implementation should need the following contract changes:

- A cryptographically random opaque local locator key, stored in local discovery storage, maps to no user/account display data.
- Locators refer to the same canonical #53 server device UUID and local vault generation. Canonical UUID and user/device binding become authenticated metadata.
- `vault-store.getStatus({userId,deviceId})` must gain/retain a JWT-free locator resolution path. That API should resolve opaque locator → canonical local/user/device IDs only after shape/integrity checks.
- Encrypted metadata and authenticated manifest must bind: format version, canonical server device UUID, local user ID, opaque locator/generation, and KDF/wrap metadata.
- Wrong locator/generation/device AAD or manifest substitution must fail closed and never display partial snapshot/chat.
- No plaintext list of canonical user/device IDs/name is required in the locator. A future multi-user index can remain VAULT-7 work, but must not silently merge or select another user's vault.
- The opaque locator can be copied; a locator alone must not unlock or authorize replay.
- Clear origin storage removes locator and/or vault discovery. A missing locator must show safe online password login/“vault unavailable,” not create a vault or claim remote revoke.
- Reconnect must compare canonical active device/policy/session status server-side before replay.
- Local durable revoke tombstone may block future unlock/replay if already received, but offline UI must not claim a remote wipe.

## 6. PR sequence

### VAULT-6A — design/flag/test contract

Add a default-off client integration flag and server feature flag/pending contract behind migration, not enable in normal builds.

**Rollback:** disable flags; retain #53 legacy routes and no pending UI.

### VAULT-6B — additive schema and lifecycle

Add pending/claimed/completed tables and additive SQLite/PostgreSQL migrations, RLS/server-only policy, indexes, expiry and audit.

**Rollback:** feature remains off; additive tables stay inert. Never drop other schema or #53 device records.

### VAULT-6C — owner allow/cancel UI

Owner Setup allow/pending/cancel/revoke/replace panels, password-confirmed calls, English/Urdu/380px/RTL.

**Rollback:** hide the UI and disable pending endpoints/feature; legacy routes unchanged.

### VAULT-6D — target claim/complete UI

Target fresh-password claim, pending-expiry states, and local-complete hand-off. No PIN/key sent.

**Rollback:** pending requests expire/cancel without activating vault; no plaintext or active #53 device cleanup unless explicit.

### VAULT-6E — Option B locator contract

Opaque locator discovery and authenticated manifest/binding changes, default off.

**Rollback:** disable locator integration; existing session flow and #53 behavior remain.

Every PR: default OFF, no live provider/production dependency, owner guards preserved, reversible, and CI green.

## 7. Threat tests

- **VL6-001** Owner can allow eligible target; non-owner and auditor cannot mutate.
- **VL6-002** Owner password wrong; pending record and #53 state unchanged.
- **VL6-003** Target cannot claim another user's request; enumerating/cross-user access is denied/redacted.
- **VL6-004** Target claim requires fresh password; existing stale JWT/cookie alone cannot claim.
- **VL6-005** Policy disabled, target role changed/ineligible, account inactive, or active conflict: claim/complete fails closed.
- **VL6-006** Pending/claimed expiry; no plaintext deletion, no active #53 device, owner reallow required.
- **VL6-007** Target completes without successful local vault; server remains pending/unactive.
- **VL6-008** Retry complete/claim is idempotent; no duplicate #53 device/session binding.
- **VL6-009** Replace revokes old device/sessions before replacement activation; incomplete replacement is not reported success.
- **VL6-010** Revoke cancels pending/claimed requests and revokes bound sessions.
- **VL6-011** Auditor GET is redacted/read-only; no target-sensitive metadata beyond approved policy.
- **VL6-012** Request payload/log/audit/network scan: no PIN, hash, salt, wrapping key, DEK, or ciphertext.
- **VL6-013** Locator opaque; canonical UUID/user binding tamper, wrong AAD, wrong manifest, or substituted locator fails closed.
- **VL6-014** Clearing storage removes locator but leaves safe fallback; no false remote revoke/wipe claim.
- **VL6-015** Multi-user records remain isolated (selection behavior may remain VAULT-7 decision; no cross-user read/sync/delete).
- **VL6-016** SQLite/PostgreSQL migration parity and RLS/server-only verification.
- **VL6-017** 380px/desktop English/Urdu Setup RTL drawer/layout, keyboard/focus and destructive confirmation.

## 8. NEEDS DECISION

1. **Fresh-password window:** exact claim/complete freshness window and whether complete requires password re-entry.
2. **Pending/claimed expiry:** fixed 24h/30m defaults vs owner-configurable durations.
3. **Local-completion proof:** how the target proves local vault/migration success without sending cryptographic secrets (opaque local generation/commit ID, server challenge, or separate signed client attestation).

## 9. Biggest risks

1. A pending/claim lifecycle can drift from #53 active-device/session semantics and create two sources of truth.
2. “Fresh password” may be weak or duplicated unless implemented as bounded reauthentication tied to one request.
3. Option B cold discovery and canonical-ID binding can fail closed correctly only with a reviewed locator/manifest/AAD contract; compromise or substitution must not become authentication.

## 10. FOUND BUG / unknown

No source-code bug is established by this design pass. Exact #53 gap: its immediate active POST and lack of target pending/claim/fresh-confirmation lifecycle are design gaps, not a claim that existing routes are broken. Owner replacement UI and pending contract need implementation review.
