# Mock notification adapter

The notification adapter is a local/test-only foundation for reviewing consent, bilingual templates, an outbox, and retry behavior. It never contacts an SMS or WhatsApp provider. `ECMS_NOTIFICATION_ADAPTER=mock` selects the in-memory mock; production mode and Vercel always reject it. The database setting also defaults to disabled and must be explicitly enabled by the owner.

The owner can record or withdraw a user's consent for the user's current phone number, edit the English and Urdu `test_notice` templates, and send a synthetic test notice. Sending requires an active employee, an exact opted-in contact, and the mock adapter. The test flow is limited to one notice per user/channel per hour and 20 total per day. Delivery attempts use delays of 1, 5, 15, 60, and 360 minutes, then move to the dead-letter state. An owner can manually retry a dead-letter or scheduled retry; that action resets the attempt counter and is audited.

Owners can see recipient names and consent details. Auditors can read aggregate status and redacted outbox metadata only; they cannot view recipient IDs, names, or contact numbers, or change settings, templates, or consent.

## Local mock setup

1. Use a local/test database and set `ECMS_NOTIFICATION_ADAPTER=mock`.
2. Sign in as the owner and open **Notifications**.
3. Explicitly enable mock notices, record consent for a test contact, and use **Send test notice**.
4. The mock records accepted delivery metadata in process memory; no external message is sent. Restarting the process clears mock-side delivery records, while the database outbox remains.

Keep the adapter off outside local/test environments. Do not treat owner-entered consent as a production consent-acquisition workflow. A real provider, consent-capture method, event triggers, and worker host remain product decisions. No real-provider credentials or delivery integration are implemented.
