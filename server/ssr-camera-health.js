'use strict';

const net = require('node:net');
const { db, now, audit } = require('./db');
const { emitDept } = require('./realtime');
const { departmentHasModule } = require('./department-modules');

function isBlockedPrivateIp(host) {
  const h = String(host || '').toLowerCase();
  if (h === '169.254.169.254' || h.startsWith('169.254.')) return true;
  if (process.env.ALLOW_LOCAL_CAMERA_PROBE === '1') return false;
  if (h === 'localhost' || h.endsWith('.local') || h === '::1') return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  if (net.isIPv6(h) && (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80'))) return true;
  return false;
}

async function probeStreamUrl(urlStr) {
  let parsed;
  try { parsed = new URL(urlStr); } catch { return { online: false, httpStatus: null, latencyMs: null, error: 'Invalid URL' }; }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { online: false, httpStatus: null, latencyMs: null, error: `Unsupported probe protocol ${parsed.protocol}` };
  }
  if (isBlockedPrivateIp(parsed.hostname)) {
    return { online: false, httpStatus: null, latencyMs: null, error: 'Blocked private/local probe host' };
  }
  const started = Date.now();
  try {
    const response = await fetch(parsed.toString(), { method: 'GET', signal: AbortSignal.timeout(4000) });
    const latencyMs = Date.now() - started;
    if (response.body) response.body.cancel().catch(() => {});
    return { online: response.ok, httpStatus: response.status, latencyMs, error: response.ok ? null : `HTTP ${response.status}` };
  } catch {
    return { online: false, httpStatus: null, latencyMs: Date.now() - started, error: 'Unreachable' };
  }
}

async function runCameraHealthCheck({ actorId = null } = {}) {
  const ssr = await db.prepare("SELECT id FROM departments WHERE code='SSR' AND active=1 ORDER BY id LIMIT 1").get();
  if (!ssr) throw new Error('SSR department is not active');
  if (!await departmentHasModule(ssr.id, 'camera_wall')) {
    return { department_id: ssr.id, checked: 0, online: 0, offline: 0, results: [] };
  }

  const rt = await db.prepare("SELECT id FROM record_types WHERE department_id=? AND code='camera' AND active=1").get(ssr.id);
  if (!rt) return { department_id: ssr.id, checked: 0, online: 0, offline: 0, results: [] };

  const camRows = await db.prepare('SELECT * FROM records WHERE record_type_id=? ORDER BY id').all(rt.id);
  const ts = now();
  const results = [];
  let onlineCount = 0;
  let offlineCount = 0;

  for (const row of camRows) {
    const data = JSON.parse(row.data || '{}');
    const cameraName = String(data.camera_name || `Camera #${row.id}`);
    if (data.status === 'Maintenance') continue;
    const url = String(data.stream_url || '').trim();
    const probe = url ? await probeStreamUrl(url) : { online: false, httpStatus: null, latencyMs: null, error: 'No stream URL set' };
    const status = probe.online ? 'online' : 'offline';
    if (probe.online) onlineCount++;
    else offlineCount++;

    let faultTaskId = null;
    await db.transaction(async () => {
      data.status = probe.online ? 'Online' : 'Offline';
      data.last_checked = ts;
      await db.prepare('UPDATE records SET data=?, updated_at=? WHERE id=?').run(JSON.stringify(data), ts, row.id);

      if (!probe.online) {
        const faultTitle = `[SSR Camera Offline] ${cameraName}`.slice(0, 200);
        const existingTask = await db.prepare("SELECT id FROM tasks WHERE department_id=? AND title=? AND status!='done' LIMIT 1").get(ssr.id, faultTitle);
        if (existingTask) faultTaskId = existingTask.id;
        else {
          const task = await db.prepare(`INSERT INTO tasks
            (title,description,department_id,assigner_id,assignee_id,priority,custom,created_at,updated_at)
            VALUES (?,?,?,NULL,NULL,'high','{}',?,?)`)
            .run(faultTitle, `Camera ${cameraName} (${data.location || 'N/A'}) health check failed: ${probe.error || 'Offline'}`, ssr.id, ts, ts);
          faultTaskId = task.lastInsertRowid;
          await db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,NULL,?,NULL,?,?,?,?)')
            .run(faultTaskId, 'created', 'not_started', 0, 'Auto-created by SSR camera health check', ts);
        }
      }
      await db.prepare(`INSERT INTO ssr_camera_checks
        (department_id,camera_record_id,camera_name,stream_url,status,http_status,latency_ms,error_note,fault_task_id,checked_by,checked_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(ssr.id, row.id, cameraName, url || null, status, probe.httpStatus, probe.latencyMs, probe.error, faultTaskId, actorId, ts);
    })();
    results.push({ camera_record_id: row.id, camera_name: cameraName, status, http_status: probe.httpStatus, latency_ms: probe.latencyMs, error: probe.error, fault_task_id: faultTaskId });
  }

  await audit(actorId, 'ssr_camera_health_check', 'department', ssr.id, { checked: results.length, online: onlineCount, offline: offlineCount });
  emitDept(ssr.id, 'record:change', { record_type_id: rt.id });
  emitDept(ssr.id, 'ssr:health', { department_id: ssr.id });
  if (offlineCount > 0) emitDept(ssr.id, 'live:update', { department_id: ssr.id });
  return { department_id: ssr.id, checked: results.length, online: onlineCount, offline: offlineCount, results };
}

module.exports = { probeStreamUrl, runCameraHealthCheck };
