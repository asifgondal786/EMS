# Phase D: Technical Fault Tickets & SSR Control Room

EMS Phase D adds live fault-ticket feedback for Technical and active camera/exchange workflows for SSR:

1. **Cross-Department Fault Tickets (`#/tickets`):**
   - Any non-auditor employee can submit a fault ticket (title, location, optional QR asset tag, priority) in 20 seconds.
   - Priority sets an automatic SLA deadline (`urgent` 1h, `high` 4h, `normal` 8h, `low` 24h) and creates a linked task in Technical.
   - Technicians/supervisors advance live status (`assigned` → `on_the_way` → `working` → `fixed` → `closed`).
   - Requesters rate completed fixes (`1–5` stars). Ratings of `1` or `2` automatically reopen the ticket and alert the Technical head.
   - Technical supervisors can run **Check SLA** to flag and escalate overdue tickets.
2. **Preventive Maintenance (PM):**
   - Technical supervisors/heads define `daily`, `weekly`, or `monthly` asset PM schedules and run due schedules to auto-create tasks and advance `next_run_date`.
3. **SSR Camera Health Checks:**
   - Operators run HTTP/HTTPS stream health probes from **Camera Wall** (set `ALLOW_LOCAL_CAMERA_PROBE=1` in `.env` if probing LAN NVR/go2rtc hosts; cloud metadata IPs remain blocked).
   - Offline cameras update status to `Offline`, record a check row in `ssr_camera_checks`, and auto-create an open fault task if none exists.
4. **SSR Telephone Exchange Directory & CDR Import:**
   - All staff can search the extension directory under **Fault Tickets → Extensions** (and SSR operators under **Camera Wall → Extensions**).
   - SSR operators import PBX CDR CSV logs (`call_at,from_ext,to_ext,direction,duration_seconds,note,external_ref`) with duplicate skipping and view daily call stats.

All new tables (`tech_tickets`, `tech_pm_schedules`, `ssr_camera_checks`, `ssr_call_logs`) have Supabase Row Level Security enabled and are in `supabase/schema.sql` and `supabase/migrations/20261206143500_phase_d_tech_ssr.sql`.
