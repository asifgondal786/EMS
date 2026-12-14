# Synthetic attendance adapter demo

This adapter is a mock-only attendance ingestion foundation. It is not a biometric authentication feature, does not use kiosk PIN or WebAuthn, and never accepts or stores face images, fingerprints, or biometric templates. Vendor protocols and real device integrations remain undecided.

The adapter is off by default. It can only be enabled on local or test hosts with `ECMS_BIOMETRIC_ADAPTER=mock`; production and Vercel force it off even if that variable is set. Do not use mock events for real attendance, payroll, or production data.

## Local demo

1. Start a disposable local SQLite instance with the normal development setup.
2. Set `ECMS_BIOMETRIC_ADAPTER=mock` in the local process environment and restart the server.
3. Sign in as the owner or IT administrator and open **Biometric devices**.
4. Create a mock device. Copy its bearer token immediately; the server stores only its SHA-256 hash and will not show the token again.
5. Add a mapping from a synthetic device employee ID to an active ECMS employee.
6. Submit a synthetic event to `POST /api/biometric/events` using the device token:

```json
{
  "synthetic": true,
  "raw_id": "demo-in-001",
  "employee_ref": "demo-employee-001",
  "action": "in"
}
```

Send `action: "out"` with a new `raw_id` to close the shift. A retry with the same device, raw ID, and payload returns the prior result; reusing that raw ID with a different payload is rejected. Device and employee mappings can be revoked by an owner or IT administrator. Attendance shows whether each clock event came from manual capture or the biometric mock.

The mock endpoint uses the server clock and existing one-in/one-out-per-employee-per-local-date rules. Do not point real devices at it; their protocol, event-signing requirements, timestamp handling, and production deployment model need a separate decision.
