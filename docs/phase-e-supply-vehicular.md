# Phase E: Supply & Vehicular

EMS Phase E implements end-to-end store inventory control and fleet/GPS operations:

1. **Supply & Store (`#/supply`):**
   - **Item Master & Reorder Alerts:** Store items with codes, units, rack locations, minimum stock levels, and automatic low-stock alerts (`current_qty <= min_qty`).
   - **Indent → Approval → Issue:** Any department raises store indents; Supply supervisors approve or reject; Supply staff issue stock atomically (blocking issues if stock is insufficient) and write to the immutable `supply_ledger`.
   - **GRN & Stock-Take:** Record Goods Received Notes (`grn`) and submit physical stock counts with supervisor approval for variance adjustments.
2. **Vehicular & Fleet (`#/fleet`):**
   - **Live GPS & Optional Traccar Sync:** Drivers send GPS pings from the app; supervisors manually sync environment-configured `TRACCAR_URL` / `TRACCAR_TOKEN` devices (no admin setup or scheduled polling); view live markers, geofences, coordinate trails, and OpenStreetMap links.
   - **Geofence Alerts:** Haversine distance checks flag vehicles outside active geofence zones.
   - **Trips, Fuel & Service by KM:** Logging trips updates vehicle odometer km and automatically creates a high-priority service task when `next_service_km` is reached. Recording maintenance resets `next_service_km`.
   - **Document Expiry Alerts:** Flags Fitness, Insurance, and Route Permit dates within 30 days or expired.

All new tables (`supply_items`, `supply_indents`, `supply_ledger`, `supply_stock_takes`, `vehicles`, `vehicle_positions`, `vehicle_geofences`, `vehicle_trips`, `vehicle_maintenance`) have Supabase Row Level Security enabled and are included in `supabase/schema.sql` and `supabase/migrations/20261206145000_phase_e_supply_vehicular.sql`.
