# Phase B, first slice: offline task and chat updates

The public app shell is cached by the service worker. Authenticated API responses are never cached.

When an authenticated user loses connectivity, task actions and basic chat messages (discussion, query, status, suggestion) are saved in that user's browser IndexedDB outbox. The sync indicator shows connectivity and queued item count. The app retries the queue when connectivity returns or when the indicator is pressed.

Each queued request carries an idempotency key. The server records the response in mutation_receipts in the same database transaction as the task/message change, so replay after a lost response does not create a second event or message. The receipt table has RLS enabled and is only used by the server's database connection.

## Try it

1. Sign in while connected and open My Day or a chat board.
2. Use the browser's network controls to go offline.
3. Start/pause a task, save progress, or send a basic text message. The top bar should show a queued count; queued chat text is marked as waiting to sync.
4. Restore connectivity. The queue should replay and the active view should refresh.

The queue is scoped to the signed-in user and does not store access tokens. Offline use currently requires the authenticated app tab to remain open. Photo proof is available from a task's update panel: JPEG, PNG, and WebP images up to 2 MB are stored privately under `uploads/private-media`, and a task event records the uploader. Retrieval requires an authorized task user. Chat supports recorded voice notes (WebM or MP4, up to 2 MB) with department-scoped playback; a note queued while offline replays idempotently after reconnect. Media files are excluded from the image build and persist through the Compose `uploads` bind mount. Supervisors can update task state or progress on an employee's behalf; history records the supervisor's own account as actor.

Kiosk login is optional per employee. From the signed-in menu choose **Set kiosk PIN**, confirm the current password, then set 6–8 digits. The PIN is stored as a bcrypt hash and can be removed from the same form. The login QR should contain `EMS:<employee-username>` only; the worker still enters their PIN. QR scanning uses the browser's native `BarcodeDetector` where available, with manual employee ID entry as a fallback. PIN sign-in is rate-limited with the normal login route and receives an 8-hour refresh session.

## Trying task photo proof

1. Sign in as an assigned worker or that department's supervisor.
2. Open one of the task cards and choose a photo from **Photo proof** (on mobile, the camera picker is offered).
3. Confirm a **Photo proof** entry appears in task history and use **View photo** to open it.
4. In Chat, use **Voice note**, record and stop. Play it back; try again offline and confirm it queues and syncs after reconnecting.
5. A supervisor can open a worker's assigned task, save progress or change status. History names the supervisor who made the update.
6. Choose **Set kiosk PIN** from the signed-in menu and set a PIN. Sign out; switch to **Kiosk / ID card**, type the employee username or scan an `EMS:<username>` QR, then enter the PIN.
7. Sign in as an auditor or a user from another department and confirm private photo and voice retrieval is denied where the task/channel is outside their access.
