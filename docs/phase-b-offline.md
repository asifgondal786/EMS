# Phase B, first slice: offline task and chat updates

The public app shell is cached by the service worker. Authenticated API responses are never cached.

When an authenticated user loses connectivity, task actions and basic chat messages (discussion, query, status, suggestion) are saved in that user's browser IndexedDB outbox. The sync indicator shows connectivity and queued item count. The app retries the queue when connectivity returns or when the indicator is pressed.

Each queued request carries an idempotency key. The server records the response in mutation_receipts in the same database transaction as the task/message change, so replay after a lost response does not create a second event or message. The receipt table has RLS enabled and is only used by the server's database connection.

## Try it

1. Sign in while connected and open My Day or a chat board.
2. Use the browser's network controls to go offline.
3. Start/pause a task, save progress, or send a basic text message. The top bar should show a queued count; queued chat text is marked as waiting to sync.
4. Restore connectivity. The queue should replay and the active view should refresh.

The queue is scoped to the signed-in user and does not store access tokens. Offline use currently requires the authenticated app tab to remain open. Kiosk login, photo proof, voice notes, and supervisor updates on behalf of workers are later Phase B slices.
