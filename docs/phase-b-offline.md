# Offline task and chat updates

The service worker caches only the public app shell; it never caches authenticated API responses. The service worker requires HTTPS in production (localhost is allowed for development).

For each signed-in user, IndexedDB stores the channel list, up to 60 recent confirmed messages per channel, and an ordered outbox. Basic chat messages (discussion, query, status, suggestion), voice notes, notice acknowledgements, read-cursor updates, and supported task actions can be queued. Outbox rows show pending/sending/failed status with retry and discard controls. A message receives a client-generated UUID before it is queued; the server's message ID and timestamp remain authoritative.

On reconnect, queued operations replay in order within each channel. Chat history is then backfilled after the last known server message ID and reconciled by client ID, so a missed Socket.IO notification or a lost HTTP response does not create a duplicate. Socket.IO is a notification path only; the database is the source of truth. The existing 10-second polling fallback remains available.

Queued requests carry idempotency keys; chat messages also carry a stable client ID. The server records mutation receipts and enforces the unique client identity `(channel_id, user_id, client_id)`. Client timestamps are stored for diagnostics only and never control message ordering. The `channel_read_cursors` table tracks per-user/per-channel read state; notice acknowledgements remain separate.
The additive database change is `supabase/migrations/20261208162500_offline_chat_sync.sql`; the SQLite migration runner has the corresponding `010-offline-chat-sync` step.

Access and refresh tokens are never written to IndexedDB; the access token lives in sessionStorage. Reloading the same tab while offline can show cached chat read-only if its sessionStorage token and minimal session snapshot remain. A fresh offline start (new tab/browser session or lost sessionStorage) requires signing in online first. The snapshot is not authorization: pending writes are sent only after the server authenticates them. An expired session preserves that user's cache and outbox for sign-in and sync later. Explicit logout with queued updates shows their count and asks for confirmation; Cancel keeps the session and queue, while confirming discards only that user's outbox and cache. A durable, origin-wide IndexedDB logout marker remains until the server confirms logout; boot checks it before refresh, and the app retries on boot, the browser's `online` event, and before password or kiosk login submission. While pending, the enabled login form stays visible with a status message and no retry button. Login remains blocked until server logout succeeds; a successful retry before submission continues that same login attempt. Each server logout attempt is bounded by a 15-second client timeout; timeout or other failure keeps the marker and does not restore a session. If the server is unreachable, the marker remains until a retry succeeds. A stale refresh cookie still identifies its session for revocation, so a previously rotated cookie can revoke that active session on logout. The selected channel is retained per user across chat reroutes and same-tab reloads.

## Try it

1. Sign in while connected and open a chat board so its channel list and recent messages are cached.
2. Use the browser's network controls to go offline and send a basic text message; record a voice note; acknowledge a notice.
3. Confirm the top bar shows queued work and each local message/update shows its sync status and retry/discard controls.
4. Reload the same tab while offline. Cached history should appear without allowing cached data to authorize server operations; queued local work should still be visible.
5. Restore connectivity. Confirm the outbox replays once, history backfills, and no duplicate message appears.

Task photo proof remains online-only: JPEG, PNG, and WebP images up to 2 MB are stored privately under `uploads/private-media`, and an event records the uploader. Voice notes (WebM or MP4, up to 2 MB) can be queued and replay idempotently, but voice-note audio is not cached for offline playback; while offline the play control is disabled and explains why. Media files are excluded from the image build and persist through the Compose `uploads` bind mount. Supervisors can update task state or progress on an employee's behalf; history records the supervisor's own account as actor.

Kiosk login is optional per employee. From the signed-in menu choose **Set kiosk PIN**, confirm the current password, then set 6–8 digits. The PIN is stored as a bcrypt hash and can be removed from the same form. The login QR should contain `EMS:<employee-username>` only; the worker still enters their PIN. QR scanning uses the browser's native `BarcodeDetector` where available, with manual employee ID entry as a fallback. PIN sign-in is rate-limited with the normal login route and receives an 8-hour refresh session.

The separate offline device-PIN vault is not implemented by kiosk PIN login. Its first schema/policy phase stores an owner-controlled, default-off policy and device/session metadata only; it does not enable offline unlock, create PIN credentials, or change server authentication. PostgreSQL keeps these tables server-only with RLS enabled and no public Data API policies. See the [offline device PIN design](./design/offline-login-pin.md).

## Trying task photo proof

1. Sign in as an assigned worker or that department's supervisor.
2. Open one of the task cards and choose a photo from **Photo proof** (on mobile, the camera picker is offered).
3. Confirm a **Photo proof** entry appears in task history and use **View photo** to open it.
4. In Chat, use **Voice note**, record and stop. Play it back; offline, confirm the play control is disabled with an explanation, then confirm a newly recorded note queues and syncs after reconnecting.
5. A supervisor can open a worker's assigned task, save progress or change status. History names the supervisor who made the update.
6. Choose **Set kiosk PIN** from the signed-in menu and set a PIN. Sign out; switch to **Kiosk / ID card**, type the employee username or scan an `EMS:<username>` QR, then enter the PIN.
7. Sign in as an auditor or a user from another department and confirm private photo and voice retrieval is denied where the task/channel is outside their access.
