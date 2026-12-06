# Phase C completion: Attendance QR/GPS and Security Operations

EMS completes Phase C with voluntary QR/GPS attendance capture and the remaining Security Operations workflows under **Security → Security Ops**:

1. **Attendance QR & GPS Capture:** Employees can clock in/out normally, scan a department QR payload (`EMS-ATTEND:<DEPT_CODE>`), or attach browser GPS coordinates (`lat`, `lng`). Capture methods and coordinates are audited and shown on attendance cards.
2. **Shift Handover:** Outgoing officers record shift summary, keys/equipment, and pending issues. The outgoing officer cannot self-acknowledge; the incoming officer or supervisor acknowledges receipt.
3. **Incident Reporting → Auto-Task:** Reporting a Security incident automatically creates a follow-up task in the Security department in the same database transaction, mapped by severity (`critical` → `urgent`, `high` → `high`, `medium` → `normal`, `low` → `low`). Supervisors/heads resolve incidents with a required note.
4. **Emergency Panic Broadcast:** Any non-auditor Security user can broadcast a panic alert, immediately pushing a real-time banner and toast (`panic:alert`) to Security staff and the organization owner until acknowledged and resolved.
5. **Vehicle/Material Gate Log & Key/Equipment Register:** Track vehicle and material in/out movements (with gate pass reference and exit timestamps) and issue/return keys, radios, and equipment.

All new tables (`shift_handovers`, `security_incidents`, `panic_alerts`, `gate_logs`, `security_equipment_logs`) have Supabase Row Level Security enabled and are included in `supabase/schema.sql` and `supabase/migrations/20261206134500_security_ops_and_attendance_qr_gps.sql`.

## Demo

1. Sign in as `tech.plumb`, open **Attendance**, and clock in using **QR** (`EMS-ATTEND:TECH`) or **GPS**.
2. Sign in as `sec.guard1`, open **Security Ops**:
   - Submit a **Shift handover** and sign in as `sec.head` to acknowledge it.
   - Report an **Incident** and confirm a linked task appears under **Tasks**.
   - Trigger a **Panic alert** and confirm the top emergency banner appears immediately for `sec.head` and `owner`.
   - Log a vehicle entry under **Vehicle & material**, mark its exit, and return an issued key under **Keys & equipment**.
