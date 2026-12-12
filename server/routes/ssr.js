const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept } = require('../auth');
const { emitDept } = require('../realtime');
const { departmentHasModule } = require('../department-modules');
const { todayLocal, dayRange } = require('../time');
const { runCameraHealthCheck } = require('../ssr-camera-health');
const { AmiError, getAsteriskLiveStatus } = require('../asterisk-ami');

const r = asyncRouter();
async function activeSsrDept(moduleKey) {
  const department = await db.prepare("SELECT id, name FROM departments WHERE code='SSR' AND active=1 ORDER BY id LIMIT 1").get();
  return department && await departmentHasModule(department.id, moduleKey) ? department : null;
}

// ---------------- SSR Camera Health Check ----------------
r.get('/ssr/cameras/health', auth, async (req, res) => {
  const ssr = await activeSsrDept('camera_wall');
  if (!ssr) return res.status(404).json({ error: 'SSR department is not active' });
  if (!canAccessDept(req.user, ssr.id)) return res.status(403).json({ error: 'No access to SSR' });
  const rows = await db.prepare(`SELECT h.*, u.full_name AS checked_by_name
    FROM ssr_camera_checks h LEFT JOIN users u ON u.id=h.checked_by
    WHERE h.department_id=? ORDER BY h.id DESC LIMIT 100`).all(ssr.id);
  res.json({ department_id: ssr.id, rows });
});

r.post('/ssr/cameras/health-check', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const ssr = await activeSsrDept('camera_wall');
  if (!ssr) return res.status(404).json({ error: 'SSR department is not active' });
  if (!canAccessDept(req.user, ssr.id)) return res.status(403).json({ error: 'No access to SSR' });

  res.json(await runCameraHealthCheck({ actorId: req.user.id }));
});

// ---------------- SSR Telephone Exchange Directory & CDR Import ----------------
r.get('/ssr/exchange/live-status', auth, async (req, res) => {
  const ssr = await activeSsrDept('telephone_exchange');
  if (!ssr) return res.status(404).json({ error: 'SSR department is not active' });
  if (!canAccessDept(req.user, ssr.id)) return res.status(403).json({ error: 'No access to SSR live status' });
  try {
    const status = await getAsteriskLiveStatus();
    if (status.status === 'not_configured') {
      return res.status(503).json({ status: status.status, available: false, channels: [], error: 'Asterisk AMI is not configured' });
    }
    return res.json(status);
  } catch (error) {
    if (!(error instanceof AmiError)) throw error;
    const message = error.code === 'invalid_config' ? 'Asterisk AMI configuration is invalid' : 'Asterisk AMI is unavailable';
    return res.status(503).json({ status: 'unavailable', available: false, channels: [], error: message });
  }
});

r.get('/ssr/exchange/extensions', auth, async (req, res) => {
  const ssr = await activeSsrDept('telephone_exchange');
  if (!ssr) return res.json({ department_id: null, rows: [] });
  const rt = await db.prepare("SELECT id FROM record_types WHERE department_id=? AND code='extension' AND active=1").get(ssr.id);
  if (!rt) return res.json({ department_id: ssr.id, rows: [] });
  const q = String(req.query.q || '').trim().toLowerCase();
  let rows = (await db.prepare('SELECT id, data FROM records WHERE record_type_id=? ORDER BY id').all(rt.id))
    .map((x) => ({ id: x.id, ...JSON.parse(x.data || '{}') }));
  if (q) rows = rows.filter((x) => JSON.stringify(x).toLowerCase().includes(q));
  res.json({ department_id: ssr.id, rows });
});

r.get('/ssr/exchange/call-logs', auth, async (req, res) => {
  const ssr = await activeSsrDept('telephone_exchange');
  if (!ssr) return res.status(404).json({ error: 'SSR department is not active' });
  if (!canAccessDept(req.user, ssr.id)) return res.status(403).json({ error: 'No access to SSR call logs' });
  const q = String(req.query.q || '').trim().toLowerCase();
  let rows = await db.prepare('SELECT * FROM ssr_call_logs WHERE department_id=? ORDER BY call_at DESC, id DESC LIMIT 200').all(ssr.id);
  if (q) rows = rows.filter((x) => `${x.from_ext} ${x.to_ext} ${x.note || ''}`.toLowerCase().includes(q));
  res.json({ department_id: ssr.id, rows });
});

function parseCsvLine(line) {
  const out = []; let cur = ''; let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (quoted && line[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted; }
    else if (ch === ',' && !quoted) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

r.post('/ssr/exchange/cdr-import', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const ssr = await activeSsrDept('telephone_exchange');
  if (!ssr) return res.status(404).json({ error: 'SSR department is not active' });
  if (!canAccessDept(req.user, ssr.id)) return res.status(403).json({ error: 'No access to SSR' });

  const body = req.body || {};
  let parsedRows = Array.isArray(body.rows) ? body.rows : null;
  if (!parsedRows) {
    const csv = String(body.csv || '');
    if (!csv.trim() || csv.length > 200000) return res.status(400).json({ error: 'Provide CSV text up to 200 KB' });
    const lines = csv.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    parsedRows = [];
    for (let i = 0; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      if (i === 0 && /^(call_at|date|time|timestamp)/i.test(cols[0] || '')) continue;
      parsedRows.push({
        call_at: cols[0], from_ext: cols[1], to_ext: cols[2],
        direction: cols[3], duration_seconds: cols[4], note: cols[5], external_ref: cols[6],
      });
    }
  }
  if (!parsedRows.length || parsedRows.length > 500) {
    return res.status(400).json({ error: 'Provide between 1 and 500 CDR rows' });
  }

  const ts = now();
  let imported = 0; let skipped = 0;
  await db.transaction(async () => {
    for (const item of parsedRows) {
      const callMs = Date.parse(String(item.call_at || ''));
      const fromExt = String(item.from_ext || '').trim().slice(0, 60);
      const toExt = String(item.to_ext || '').trim().slice(0, 60);
      const dir = String(item.direction || 'internal').trim().toLowerCase();
      const duration = Math.max(0, Math.round(Number(item.duration_seconds || 0)));
      const note = String(item.note || '').trim().slice(0, 500);
      const extRef = String(item.external_ref || '').trim().slice(0, 120) || null;
      if (!Number.isFinite(callMs) || !fromExt || !toExt || !['incoming', 'outgoing', 'internal'].includes(dir) || Number.isNaN(duration)) {
        skipped++; continue;
      }
      const resInsert = await db.prepare(`INSERT INTO ssr_call_logs
        (department_id,call_at,from_ext,to_ext,direction,duration_seconds,note,external_ref,imported_by,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (department_id, external_ref) DO NOTHING`)
        .run(ssr.id, new Date(callMs).toISOString(), fromExt, toExt, dir, duration, note || null, extRef, req.user.id, ts);
      if (resInsert.changes) imported++; else skipped++;
    }
    await audit(req.user.id, 'ssr_cdr_import', 'department', ssr.id, { imported, skipped });
  })();

  emitDept(ssr.id, 'ssr:calls', { department_id: ssr.id });
  res.status(201).json({ imported, skipped, total: parsedRows.length });
});

r.get('/ssr/exchange/stats', auth, async (req, res) => {
  const ssr = await activeSsrDept('telephone_exchange');
  if (!ssr) return res.status(404).json({ error: 'SSR department is not active' });
  if (!canAccessDept(req.user, ssr.id)) return res.status(403).json({ error: 'No access to SSR' });
  const date = String(req.query.date || todayLocal());
  const [from, to] = dayRange(date);
  const rows = await db.prepare('SELECT * FROM ssr_call_logs WHERE department_id=? AND call_at>=? AND call_at<?').all(ssr.id, from, to);
  const byDirection = { incoming: 0, outgoing: 0, internal: 0 };
  const byExtMap = {};
  let totalDuration = 0;
  for (const c of rows) {
    byDirection[c.direction] = (byDirection[c.direction] || 0) + 1;
    totalDuration += Number(c.duration_seconds || 0);
    for (const ext of [c.from_ext, c.to_ext]) {
      byExtMap[ext] = byExtMap[ext] || { extension: ext, calls: 0, duration_seconds: 0 };
      byExtMap[ext].calls += 1;
      byExtMap[ext].duration_seconds += Number(c.duration_seconds || 0);
    }
  }
  const byExtension = Object.values(byExtMap).sort((a, b) => b.calls - a.calls).slice(0, 50);
  res.json({ date, total_calls: rows.length, total_duration_seconds: totalDuration, by_direction: byDirection, by_extension: byExtension });
});

module.exports = r;
