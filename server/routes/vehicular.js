const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept } = require('../auth');
const { emitDept } = require('../realtime');

const r = asyncRouter();
const conflict = (error) => error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT');
const activeVehDept = () => db.prepare("SELECT id, name FROM departments WHERE code='VEH' AND active=1 ORDER BY id LIMIT 1").get();
const validDate = (value) => {
  if (!value) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
};
const parseDateTime = (value) => {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
};

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function docStatus(dateStr) {
  if (!dateStr) return null;
  const days = (Date.parse(String(dateStr).slice(0, 10) + 'T00:00:00Z') - Date.now()) / 86400000;
  if (days < 0) return 'expired';
  if (days <= 30) return 'expiring_soon';
  return 'ok';
}

function buildVehicleAlerts(vehicles) {
  const alerts = [];
  for (const v of vehicles) {
    for (const [field, label] of [['fitness_expiry', 'Fitness'], ['insurance_expiry', 'Insurance'], ['permit_expiry', 'Route permit']]) {
      const st = docStatus(v[field]);
      if (st === 'expired' || st === 'expiring_soon') {
        alerts.push({ vehicle_id: v.id, reg_no: v.reg_no, kind: 'document', doc: label, date: v[field], severity: st });
      }
    }
    if (v.next_service_km !== null && v.next_service_km !== undefined && Number(v.current_km) >= Number(v.next_service_km)) {
      alerts.push({ vehicle_id: v.id, reg_no: v.reg_no, kind: 'service', current_km: v.current_km, next_service_km: v.next_service_km, severity: 'due' });
    }
  }
  return alerts;
}

r.get('/vehicles', auth, async (req, res) => {
  const veh = await activeVehDept();
  if (!veh) return res.json({ department_id: null, rows: [] });
  if (!canAccessDept(req.user, veh.id)) return res.status(403).json({ error: 'No access to Vehicular department' });
  const rows = await db.prepare(`SELECT v.*, u.full_name AS driver_name
    FROM vehicles v LEFT JOIN users u ON u.id=v.driver_id
    WHERE v.department_id=? AND v.active=1 ORDER BY v.reg_no`).all(veh.id);
  const enriched = await Promise.all(rows.map(async (v) => {
    const pos = await db.prepare('SELECT lat, lng, speed_kph, source, recorded_at FROM vehicle_positions WHERE vehicle_id=? ORDER BY id DESC LIMIT 1').get(v.id);
    return {
      ...v,
      latest_position: pos || null,
      service_due: v.next_service_km !== null && Number(v.current_km) >= Number(v.next_service_km),
    };
  }));
  res.json({ department_id: veh.id, traccar_configured: Boolean(process.env.TRACCAR_URL), rows: enriched });
});

r.get('/vehicles/alerts', auth, async (req, res) => {
  const veh = await activeVehDept();
  if (!veh) return res.json({ department_id: null, alerts: [] });
  if (!canAccessDept(req.user, veh.id)) return res.status(403).json({ error: 'No access to Vehicular department' });
  const rows = await db.prepare('SELECT * FROM vehicles WHERE department_id=? AND active=1').all(veh.id);
  res.json({ department_id: veh.id, alerts: buildVehicleAlerts(rows) });
});

r.post('/vehicles', auth, async (req, res) => {
  const veh = await activeVehDept();
  if (!veh) return res.status(404).json({ error: 'Vehicular department is not active' });
  if (!canManageDept(req.user, veh.id)) return res.status(403).json({ error: 'Only Vehicular supervisors, head or owner can add vehicles' });
  const b = req.body || {};
  const regNo = String(b.reg_no || '').trim().toUpperCase();
  const vehicleType = String(b.vehicle_type || 'Bus').trim();
  const capacity = b.capacity ? Number(b.capacity) : null;
  const driverId = b.driver_id ? Number(b.driver_id) : null;
  const traccarId = String(b.traccar_device_id || '').trim();
  const currentKm = Number(b.current_km || 0);
  const intervalKm = Number(b.service_interval_km || 5000);
  const fitness = String(b.fitness_expiry || '').trim() || null;
  const insurance = String(b.insurance_expiry || '').trim() || null;
  const permit = String(b.permit_expiry || '').trim() || null;
  if (!regNo || regNo.length > 40 || vehicleType.length > 40 || traccarId.length > 80 || !Number.isFinite(currentKm) || currentKm < 0 || !Number.isFinite(intervalKm) || intervalKm <= 0 || !validDate(fitness) || !validDate(insurance) || !validDate(permit)) {
    return res.status(400).json({ error: 'Enter valid registration number, odometer/service interval km, and YYYY-MM-DD expiry dates' });
  }
  if (driverId !== null) {
    const du = await db.prepare("SELECT id FROM users WHERE id=? AND department_id=? AND active=1 AND role<>'auditor'").get(driverId, veh.id);
    if (!du) return res.status(400).json({ error: 'Driver must be an active Vehicular employee' });
  }
  const nextServiceKm = currentKm + intervalKm;
  try {
    const info = await db.prepare(`INSERT INTO vehicles
      (department_id,reg_no,vehicle_type,capacity,driver_id,traccar_device_id,current_km,service_interval_km,next_service_km,fitness_expiry,insurance_expiry,permit_expiry,active,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,?)`)
      .run(veh.id, regNo, vehicleType, capacity, driverId, traccarId || null, currentKm, intervalKm, nextServiceKm, fitness, insurance, permit, now());
    await audit(req.user.id, 'vehicle_create', 'vehicle', info.lastInsertRowid, { reg_no: regNo });
    emitDept(veh.id, 'vehicle:update', { department_id: veh.id });
    const created = await db.prepare('SELECT v.*, u.full_name AS driver_name FROM vehicles v LEFT JOIN users u ON u.id=v.driver_id WHERE v.id=?').get(info.lastInsertRowid);
    res.status(201).json(created);
  } catch (error) {
    return res.status(conflict(error) ? 409 : 500).json({ error: conflict(error) ? 'A vehicle with this registration already exists' : 'Could not add vehicle' });
  }
});

// ---------------- GPS Positions, Trails & Geofences ----------------
async function recordPosition(vehId, vehicle, lat, lng, speedKph, source, actorId) {
  const ts = now();
  const info = await db.prepare(`INSERT INTO vehicle_positions
    (department_id,vehicle_id,lat,lng,speed_kph,source,recorded_at,recorded_by)
    VALUES (?,?,?,?,?,?,?,?)`).run(vehId, vehicle.id, lat, lng, speedKph, source, ts, actorId || null);
  const fences = await db.prepare('SELECT * FROM vehicle_geofences WHERE department_id=? AND active=1').all(vehId);
  const breaches = [];
  for (const f of fences) {
    const dist = haversineMeters(lat, lng, Number(f.center_lat), Number(f.center_lng));
    if (dist > Number(f.radius_m)) {
      breaches.push({ geofence_id: f.id, geofence_name: f.name, distance_m: dist, radius_m: f.radius_m });
    }
  }
  if (breaches.length) {
    await audit(actorId, 'vehicle_geofence_breach', 'vehicle', vehicle.id, { reg_no: vehicle.reg_no, breaches });
    emitDept(vehId, 'vehicle:geofence', { vehicle_id: vehicle.id, reg_no: vehicle.reg_no, breaches });
  }
  return { id: info.lastInsertRowid, vehicle_id: vehicle.id, lat, lng, speed_kph: speedKph, source, recorded_at: ts, geofence_breaches: breaches };
}

r.post('/vehicles/:id/position', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const veh = await activeVehDept();
  if (!veh) return res.status(404).json({ error: 'Vehicular department is not active' });
  if (!canAccessDept(req.user, veh.id) || (req.user.department_id !== veh.id && req.user.role !== 'owner')) {
    return res.status(403).json({ error: 'Only Vehicular staff or owner can record GPS positions' });
  }
  const vehicle = await db.prepare('SELECT * FROM vehicles WHERE id=? AND department_id=? AND active=1').get(req.params.id, veh.id);
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });
  const b = req.body || {};
  const lat = Number(b.lat); const lng = Number(b.lng);
  const speed = b.speed_kph !== undefined && b.speed_kph !== '' && b.speed_kph !== null ? Number(b.speed_kph) : null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (speed !== null && (!Number.isFinite(speed) || speed < 0))) {
    return res.status(400).json({ error: 'Valid GPS coordinates (lat/lng) and non-negative speed are required' });
  }
  const result = await recordPosition(veh.id, vehicle, Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6, speed, 'app', req.user.id);
  emitDept(veh.id, 'vehicle:update', { department_id: veh.id, vehicle_id: vehicle.id });
  res.status(201).json(result);
});

r.get('/vehicles/:id/trail', auth, async (req, res) => {
  const veh = await activeVehDept();
  if (!veh) return res.status(404).json({ error: 'Vehicular department is not active' });
  if (!canAccessDept(req.user, veh.id)) return res.status(403).json({ error: 'No access to Vehicular trails' });
  const vehicle = await db.prepare('SELECT id, reg_no FROM vehicles WHERE id=? AND department_id=?').get(req.params.id, veh.id);
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });
  const rows = (await db.prepare('SELECT id, lat, lng, speed_kph, source, recorded_at FROM vehicle_positions WHERE vehicle_id=? ORDER BY id DESC LIMIT 200').all(vehicle.id)).reverse();
  res.json({ vehicle, points: rows });
});

r.post('/vehicles/traccar-sync', auth, async (req, res) => {
  const veh = await activeVehDept();
  if (!veh) return res.status(404).json({ error: 'Vehicular department is not active' });
  if (!canManageDept(req.user, veh.id)) return res.status(403).json({ error: 'Only Vehicular supervisors, head or owner can sync Traccar' });
  const baseUrl = String(process.env.TRACCAR_URL || '').replace(/\/+$/, '');
  if (!baseUrl) return res.status(400).json({ error: 'TRACCAR_URL is not configured in environment' });
  const headers = process.env.TRACCAR_TOKEN ? { Authorization: `Bearer ${process.env.TRACCAR_TOKEN}` } : {};
  const [devRes, posRes] = await Promise.all([
    fetch(`${baseUrl}/api/devices`, { headers, signal: AbortSignal.timeout(5000) }),
    fetch(`${baseUrl}/api/positions`, { headers, signal: AbortSignal.timeout(5000) }),
  ]);
  if (!devRes.ok || !posRes.ok) return res.status(502).json({ error: 'Traccar API request failed' });
  const [devices, positions] = await Promise.all([devRes.json(), posRes.json()]);
  const devByUnique = new Map(devices.map((d) => [String(d.uniqueId || d.id), d.id]));
  const posByDev = new Map(positions.map((p) => [p.deviceId, p]));
  const tracked = await db.prepare('SELECT * FROM vehicles WHERE department_id=? AND active=1 AND traccar_device_id IS NOT NULL').all(veh.id);
  let synced = 0;
  for (const v of tracked) {
    const devId = devByUnique.get(String(v.traccar_device_id)) || Number(v.traccar_device_id);
    const pos = posByDev.get(devId);
    if (!pos || !Number.isFinite(Number(pos.latitude)) || !Number.isFinite(Number(pos.longitude))) continue;
    await recordPosition(veh.id, v, Number(pos.latitude), Number(pos.longitude), Number(pos.speed || 0) * 1.852, 'traccar', req.user.id);
    synced++;
  }
  emitDept(veh.id, 'vehicle:update', { department_id: veh.id });
  res.json({ synced });
});

r.get('/vehicles/geofences', auth, async (req, res) => {
  const veh = await activeVehDept();
  if (!veh) return res.json({ department_id: null, rows: [] });
  if (!canAccessDept(req.user, veh.id)) return res.status(403).json({ error: 'No access to Vehicular geofences' });
  res.json({ department_id: veh.id, rows: await db.prepare('SELECT * FROM vehicle_geofences WHERE department_id=? AND active=1 ORDER BY id DESC').all(veh.id) });
});

r.post('/vehicles/geofences', auth, async (req, res) => {
  const veh = await activeVehDept();
  if (!veh) return res.status(404).json({ error: 'Vehicular department is not active' });
  if (!canManageDept(req.user, veh.id)) return res.status(403).json({ error: 'Only Vehicular supervisors, head or owner can define geofences' });
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const lat = Number(b.center_lat); const lng = Number(b.center_lng); const radius = Number(b.radius_m);
  if (!name || name.length > 100 || !Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || !Number.isFinite(radius) || radius <= 0 || radius > 100000) {
    return res.status(400).json({ error: 'Enter geofence name, valid center coordinates, and radius (1–100,000 meters)' });
  }
  const info = await db.prepare(`INSERT INTO vehicle_geofences (department_id,name,center_lat,center_lng,radius_m,active,created_by,created_at)
    VALUES (?,?,?,?,?,1,?,?)`).run(veh.id, name, lat, lng, radius, req.user.id, now());
  await audit(req.user.id, 'vehicle_geofence_create', 'vehicle_geofence', info.lastInsertRowid, { name, radius_m: radius });
  emitDept(veh.id, 'vehicle:update', { department_id: veh.id });
  res.status(201).json(await db.prepare('SELECT * FROM vehicle_geofences WHERE id=?').get(info.lastInsertRowid));
});

// ---------------- Trips, Fuel & Maintenance ----------------
r.get('/vehicles/trips', auth, async (req, res) => {
  const veh = await activeVehDept();
  if (!veh) return res.json({ department_id: null, rows: [] });
  if (!canAccessDept(req.user, veh.id)) return res.status(403).json({ error: 'No access to vehicle trips' });
  const rows = await db.prepare(`SELECT t.*, v.reg_no, du.full_name AS driver_name, lu.full_name AS logged_by_name
    FROM vehicle_trips t JOIN vehicles v ON v.id=t.vehicle_id
    LEFT JOIN users du ON du.id=t.driver_id JOIN users lu ON lu.id=t.logged_by
    WHERE t.department_id=? ORDER BY t.id DESC LIMIT 150`).all(veh.id);
  res.json({ department_id: veh.id, rows });
});

r.post('/vehicles/trips', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const veh = await activeVehDept();
  if (!veh) return res.status(404).json({ error: 'Vehicular department is not active' });
  if (!canAccessDept(req.user, veh.id) || (req.user.department_id !== veh.id && req.user.role !== 'owner')) {
    return res.status(403).json({ error: 'Only Vehicular staff or owner can log trips' });
  }
  const b = req.body || {};
  const vehicleId = Number(b.vehicle_id);
  const routeName = String(b.route_name || '').trim();
  const startKm = Number(b.start_km); const endKm = Number(b.end_km);
  const fuelLitres = b.fuel_litres !== undefined && b.fuel_litres !== '' ? Number(b.fuel_litres) : null;
  const fuelCost = b.fuel_cost !== undefined && b.fuel_cost !== '' ? Number(b.fuel_cost) : null;
  const startedAt = b.started_at ? parseDateTime(b.started_at) : now();
  const endedAt = b.ended_at ? parseDateTime(b.ended_at) : now();
  const note = String(b.note || '').trim();
  if (!Number.isInteger(vehicleId) || vehicleId < 1 || !routeName || routeName.length > 120 || !Number.isFinite(startKm) || !Number.isFinite(endKm) || startKm < 0 || endKm < startKm || !startedAt || !endedAt || (fuelLitres !== null && (!Number.isFinite(fuelLitres) || fuelLitres < 0)) || (fuelCost !== null && (!Number.isFinite(fuelCost) || fuelCost < 0)) || note.length > 500) {
    return res.status(400).json({ error: 'Enter valid vehicle, route, timestamps, odometer readings, and non-negative fuel values' });
  }
  const vehicle = await db.prepare('SELECT * FROM vehicles WHERE id=? AND department_id=? AND active=1').get(vehicleId, veh.id);
  if (!vehicle) return res.status(404).json({ error: 'Active vehicle not found' });

  const ts = now(); let tripId; let autoTaskId = null;
  await db.transaction(async () => {
    const info = await db.prepare(`INSERT INTO vehicle_trips
      (department_id,vehicle_id,driver_id,route_name,start_km,end_km,fuel_litres,fuel_cost,started_at,ended_at,note,logged_by,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(veh.id, vehicle.id, b.driver_id ? Number(b.driver_id) : (vehicle.driver_id || req.user.id), routeName, startKm, endKm, fuelLitres, fuelCost, startedAt, endedAt, note || null, req.user.id, ts);
    tripId = info.lastInsertRowid;
    const nextKm = Math.max(Number(vehicle.current_km), endKm);
    await db.prepare('UPDATE vehicles SET current_km=? WHERE id=?').run(nextKm, vehicle.id);
    if (vehicle.next_service_km !== null && nextKm >= Number(vehicle.next_service_km)) {
      const svcTitle = `[Vehicle Service] ${vehicle.reg_no} due at ${vehicle.next_service_km} km`;
      const existing = await db.prepare("SELECT id FROM tasks WHERE department_id=? AND title=? AND status!='done' LIMIT 1").get(veh.id, svcTitle);
      if (!existing) {
        const sup = await db.prepare("SELECT id FROM users WHERE department_id=? AND active=1 AND role IN ('supervisor','head') ORDER BY CASE role WHEN 'supervisor' THEN 0 ELSE 1 END LIMIT 1").get(veh.id);
        const tInfo = await db.prepare(`INSERT INTO tasks (title,description,department_id,assigner_id,assignee_id,priority,custom,created_at,updated_at)
          VALUES (?,?,?,?,?,'high','{}',?,?)`).run(svcTitle, `Odometer reached ${nextKm} km`, veh.id, req.user.id, sup ? sup.id : req.user.id, ts, ts);
        autoTaskId = tInfo.lastInsertRowid;
        await db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
          .run(autoTaskId, req.user.id, 'created', null, 'not_started', 0, 'Auto-created by odometer service threshold', ts);
      }
    }
    await audit(req.user.id, 'vehicle_trip_log', 'vehicle_trip', tripId, { vehicle_id: vehicle.id, end_km: endKm, service_task_id: autoTaskId });
  })();

  emitDept(veh.id, 'vehicle:update', { department_id: veh.id });
  if (autoTaskId) emitDept(veh.id, 'live:update', { department_id: veh.id });
  const row = await db.prepare(`SELECT t.*, v.reg_no, du.full_name AS driver_name FROM vehicle_trips t JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN users du ON du.id=t.driver_id WHERE t.id=?`).get(tripId);
  res.status(201).json({ ...row, service_task_id: autoTaskId });
});

r.get('/vehicles/maintenance', auth, async (req, res) => {
  const veh = await activeVehDept();
  if (!veh) return res.json({ department_id: null, rows: [] });
  if (!canAccessDept(req.user, veh.id)) return res.status(403).json({ error: 'No access to vehicle maintenance' });
  const rows = await db.prepare(`SELECT m.*, v.reg_no, u.full_name AS logged_by_name
    FROM vehicle_maintenance m JOIN vehicles v ON v.id=m.vehicle_id JOIN users u ON u.id=m.logged_by
    WHERE m.department_id=? ORDER BY m.id DESC LIMIT 150`).all(veh.id);
  res.json({ department_id: veh.id, rows });
});

r.post('/vehicles/maintenance', auth, async (req, res) => {
  const veh = await activeVehDept();
  if (!veh) return res.status(404).json({ error: 'Vehicular department is not active' });
  if (!canManageDept(req.user, veh.id)) return res.status(403).json({ error: 'Only Vehicular supervisors, head or owner can record maintenance' });
  const b = req.body || {};
  const vehicleId = Number(b.vehicle_id);
  const serviceType = String(b.service_type || '').trim();
  const odometerKm = Number(b.odometer_km);
  const cost = b.cost !== undefined && b.cost !== '' ? Number(b.cost) : null;
  const description = String(b.description || '').trim();
  if (!Number.isInteger(vehicleId) || vehicleId < 1 || !serviceType || serviceType.length > 100 || !Number.isFinite(odometerKm) || odometerKm < 0 || (cost !== null && cost < 0) || description.length > 1000) {
    return res.status(400).json({ error: 'Select vehicle, service type, and non-negative odometer km' });
  }
  const vehicle = await db.prepare('SELECT * FROM vehicles WHERE id=? AND department_id=? AND active=1').get(vehicleId, veh.id);
  if (!vehicle) return res.status(404).json({ error: 'Active vehicle not found' });
  const ts = now(); let maintId;
  await db.transaction(async () => {
    const info = await db.prepare(`INSERT INTO vehicle_maintenance
      (department_id,vehicle_id,service_type,odometer_km,cost,description,serviced_at,logged_by)
      VALUES (?,?,?,?,?,?,?,?)`).run(veh.id, vehicle.id, serviceType, odometerKm, cost, description || null, ts, req.user.id);
    maintId = info.lastInsertRowid;
    const nextCurrentKm = Math.max(Number(vehicle.current_km), odometerKm);
    const nextServiceKm = odometerKm + Number(vehicle.service_interval_km || 5000);
    await db.prepare('UPDATE vehicles SET current_km=?, next_service_km=? WHERE id=?').run(nextCurrentKm, nextServiceKm, vehicle.id);
    await audit(req.user.id, 'vehicle_maintenance', 'vehicle', vehicle.id, { service_type: serviceType, odometer_km: odometerKm, next_service_km: nextServiceKm });
  })();
  emitDept(veh.id, 'vehicle:update', { department_id: veh.id });
  res.status(201).json(await db.prepare('SELECT m.*, v.reg_no FROM vehicle_maintenance m JOIN vehicles v ON v.id=m.vehicle_id WHERE m.id=?').get(maintId));
});

module.exports = r;
