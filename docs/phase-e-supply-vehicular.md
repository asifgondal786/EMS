# Phase E: Supply & Vehicular

EMS Phase E implements end-to-end store inventory control and fleet/GPS operations:

**Status:** Application features and loopback fake-backed Traccar tests are implemented. The in-app vehicle position/geofence/trail view is SVG-based with OpenStreetMap links, not a Leaflet map. Live Traccar configuration and scheduled synchronization require operator credentials and a persistent worker host; no live service has been verified.

1. **Supply & Store (`#/supply`):**
   - **Item Master & Reorder Alerts:** Store items with codes, units, rack locations, minimum stock levels, and automatic low-stock alerts (`current_qty <= min_qty`).
   - **Indent → Approval → Issue:** Any department raises store indents; Supply supervisors approve or reject; Supply staff issue stock atomically (blocking issues if stock is insufficient) and write to the immutable `supply_ledger`.
   - **GRN & Stock-Take:** Record Goods Received Notes (`grn`) and submit physical stock counts with supervisor approval for variance adjustments.
2. **Vehicular & Fleet (`#/fleet`):**
   - **Live GPS & Optional Traccar Sync:** Drivers send GPS pings from the app; authorized Vehicular managers can manually sync environment-configured `TRACCAR_URL` / `TRACCAR_TOKEN` devices; view live markers, geofences, coordinate trails, and OpenStreetMap links. The Fleet map reports whether Traccar is configured without exposing its token.
   - **Scheduled Sync:** `node scripts/traccar-sync-worker.js` runs the separate worker. It is disabled unless `TRACCAR_SYNC_WORKER_ENABLED=1`; `TRACCAR_SYNC_WORKER_INTERVAL_MS` defaults to 300000 ms. It can also be ticked once from tests without waiting for its interval. The worker records positions with no interactive user attribution and writes a sync audit entry.
   - Traccar credentials are environment-only; configure a dedicated Traccar account/token with the minimum required read access. The worker is not started by Express or Vercel. Deploy it only on a persistent host with access to the configured Traccar endpoint and application database.
   - **Geofence Alerts:** Haversine distance checks flag vehicles outside active geofence zones.
   - **Trips, Fuel & Service by KM:** Logging trips updates vehicle odometer km and automatically creates a high-priority service task when `next_service_km` is reached. Recording maintenance resets `next_service_km`.
   - **Document Expiry Alerts:** Flags Fitness, Insurance, and Route Permit dates within 30 days or expired.

All new tables (`supply_items`, `supply_indents`, `supply_ledger`, `supply_stock_takes`, `vehicles`, `vehicle_positions`, `vehicle_geofences`, `vehicle_trips`, `vehicle_maintenance`) have Supabase Row Level Security enabled and are included in `supabase/schema.sql` and `supabase/migrations/20261206145000_phase_e_supply_vehicular.sql`.

The Traccar worker and API have been tested with a fake loopback-only Traccar server in SQLite and PostgreSQL. No schema or package dependency is needed. Production operation still requires the operator's Traccar URL/token and a persistent worker host; a scheduled run stores a position snapshot for each matched vehicle, so choose the polling interval with position-history growth in mind.
