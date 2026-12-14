'use strict';

const { db, now, audit } = require('./db');
const { emitDept } = require('./realtime');
const { departmentHasModule } = require('./department-modules');

class TraccarSyncError extends Error {
  constructor(code) {
    const messages = {
      not_configured: 'Traccar is not configured',
      invalid_config: 'Traccar configuration is invalid',
      department_inactive: 'Fleet module is not enabled for this department',
      unavailable: 'Traccar service is unavailable',
      request_failed: 'Traccar API request failed',
      invalid_response: 'Traccar returned an invalid response',
    };
    super(messages[code] || 'Traccar sync failed');
    this.name = 'TraccarSyncError';
    this.code = code;
  }
}

function readTraccarConfig(env = process.env) {
  const rawUrl = String(env.TRACCAR_URL || '').trim();
  if (!rawUrl) throw new TraccarSyncError('not_configured');

  let url;
  try { url = new URL(rawUrl); } catch { throw new TraccarSyncError('invalid_config'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new TraccarSyncError('invalid_config');
  }
  const token = String(env.TRACCAR_TOKEN || '');
  if (/[\x00-\x1f\x7f]/.test(token)) throw new TraccarSyncError('invalid_config');
  return {
    baseUrl: url.toString().replace(/\/+$/, ''),
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  };
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

async function recordPosition(vehId, vehicle, lat, lng, speedKph, source, actorId) {
  const ts = now();
  const info = await db.prepare(`INSERT INTO vehicle_positions
    (department_id,vehicle_id,lat,lng,speed_kph,source,recorded_at,recorded_by)
    VALUES (?,?,?,?,?,?,?,?)`).run(vehId, vehicle.id, lat, lng, speedKph, source, ts, actorId || null);
  const fences = await db.prepare('SELECT * FROM vehicle_geofences WHERE department_id=? AND active=1').all(vehId);
  const breaches = [];
  for (const fence of fences) {
    const distance = haversineMeters(lat, lng, Number(fence.center_lat), Number(fence.center_lng));
    if (distance > Number(fence.radius_m)) {
      breaches.push({ geofence_id: fence.id, geofence_name: fence.name, distance_m: distance, radius_m: fence.radius_m });
    }
  }
  if (breaches.length) {
    await audit(actorId, 'vehicle_geofence_breach', 'vehicle', vehicle.id, { reg_no: vehicle.reg_no, breaches });
    emitDept(vehId, 'vehicle:geofence', { vehicle_id: vehicle.id, reg_no: vehicle.reg_no, breaches });
  }
  return { id: info.lastInsertRowid, vehicle_id: vehicle.id, lat, lng, speed_kph: speedKph, source, recorded_at: ts, geofence_breaches: breaches };
}

async function responseJson(response) {
  if (!response.ok) throw new TraccarSyncError('request_failed');
  try { return await response.json(); } catch { throw new TraccarSyncError('invalid_response'); }
}

async function syncTraccarVehicles({ departmentId, actorId = null, env = process.env } = {}) {
  const candidates = departmentId
    ? await db.prepare('SELECT id FROM departments WHERE id=? AND active=1').all(departmentId)
    : await db.prepare('SELECT id FROM departments WHERE active=1 ORDER BY id').all();
  const departments = [];
  for (const candidate of candidates) {
    if (await departmentHasModule(candidate.id, 'fleet_gps')) departments.push(candidate);
  }
  if (!departments.length || (departmentId && departments.length !== 1)) throw new TraccarSyncError('department_inactive');
  const config = readTraccarConfig(env);

  let responses;
  try {
    responses = await Promise.all([
      fetch(`${config.baseUrl}/api/devices`, { headers: config.headers, signal: AbortSignal.timeout(5000) }),
      fetch(`${config.baseUrl}/api/positions`, { headers: config.headers, signal: AbortSignal.timeout(5000) }),
    ]);
  } catch {
    throw new TraccarSyncError('unavailable');
  }
  const [devices, positions] = await Promise.all(responses.map(responseJson));
  if (!Array.isArray(devices) || !Array.isArray(positions)) throw new TraccarSyncError('invalid_response');

  const deviceByUniqueId = new Map();
  for (const device of devices) {
    if (!device || device.id === null || device.id === undefined || device.uniqueId === null || device.uniqueId === undefined) continue;
    deviceByUniqueId.set(String(device.uniqueId), String(device.id));
  }
  const positionByDeviceId = new Map();
  for (const position of positions) {
    if (position && position.deviceId !== null && position.deviceId !== undefined) {
      positionByDeviceId.set(String(position.deviceId), position);
    }
  }

  let synced = 0;
  for (const department of departments) {
    const vehicles = await db.prepare('SELECT * FROM vehicles WHERE department_id=? AND active=1 AND traccar_device_id IS NOT NULL').all(department.id);
    let departmentSynced = 0;
    for (const vehicle of vehicles) {
      const configuredId = String(vehicle.traccar_device_id);
      const deviceId = deviceByUniqueId.get(configuredId) || configuredId;
      const position = positionByDeviceId.get(deviceId);
      if (!position || position.latitude === null || position.latitude === undefined
        || position.longitude === null || position.longitude === undefined) continue;
      const lat = Number(position.latitude);
      const lng = Number(position.longitude);
      const speed = position.speed === null || position.speed === undefined || position.speed === ''
        ? 0
        : Number(position.speed);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180
        || !Number.isFinite(speed) || speed < 0) continue;
      await recordPosition(department.id, vehicle, lat, lng, speed * 1.852, 'traccar', actorId);
      synced++;
      departmentSynced++;
    }

    await audit(actorId, 'traccar_sync', 'department', department.id, { synced: departmentSynced });
    emitDept(department.id, 'vehicle:update', { department_id: department.id });
  }
  return { department_id: departmentId || null, synced };
}

module.exports = { TraccarSyncError, readTraccarConfig, recordPosition, syncTraccarVehicles };
