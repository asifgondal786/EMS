// End-of-Day review + planning engine.
const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept, seesAllDepts } = require('../auth');
const { dayRange, todayLocal, addDays } = require('../time');
const { emitDept } = require('../realtime');

const r = asyncRouter();
const PRIO = { urgent: 4, high: 3, normal: 2, low: 1 };
const OVERLOAD = 6;

// Seconds a task spent "in_progress" inside [startMs, endMs), rebuilt from its event log.
function workedSeconds(events, startMs, endMs) {
  let total = 0; let since = null;
  for (const e of events) {
    const at = Date.parse(e.created_at);
    if (e.to_status === 'in_progress' && since === null) since = at;
    else if (e.to_status !== 'in_progress' && since !== null) {
      total += Math.max(0, Math.min(at, endMs) - Math.max(since, startMs));
      since = null;
    }
  }
  if (since !== null) total += Math.max(0, Math.min(Date.now(), endMs) - Math.max(since, startMs));
  return Math.round(total / 1000);
}

async function buildReport(deptId, date) {
  const [from, to] = dayRange(date);
  const startMs = Date.parse(from); const endMs = Date.parse(to);
  const tasks = await db.prepare(`
    SELECT t.*, u.full_name AS assignee_name, tr.name AS trade_name FROM tasks t
    LEFT JOIN users u ON u.id=t.assignee_id LEFT JOIN trades tr ON tr.id=t.trade_id
    WHERE t.department_id=? AND t.created_at<? AND (
      t.status!='done' OR (t.completed_at>=? AND t.completed_at<?)
      OR EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.created_at>=? AND e.created_at<?))`)
    .all(deptId, to, from, to, from, to);

  const people = {}; const trades = {};
  const ensure = (id, name) => (people[id] = people[id] || { user_id: id, name, assigned: 0, done: 0, open: 0, blocked: 0, overdue: 0, worked_seconds: 0, avg_progress: 0, _p: 0 });
  const ensureTrade = (id, name) => {
    const key = id === null || id === undefined ? 'unassigned' : id;
    return trades[key] = trades[key] || { trade_id: id || null, name: name || 'Unassigned', assigned: 0, done: 0, open: 0, blocked: 0, overdue: 0, worked_seconds: 0 };
  };
  const counts = { not_started: 0, in_progress: 0, paused: 0, blocked: 0, review: 0, done: 0 };
  const blockers = []; const overdue = []; let worked = 0;

  for (const t of tasks) {
    const doneToday = t.completed_at && t.completed_at >= from && t.completed_at < to;
    const effective = t.status === 'done' && !doneToday ? 'done_earlier' : t.status;
    if (effective !== 'done_earlier') counts[t.status]++;
    const p = ensure(t.assignee_id, t.assignee_name || 'Unassigned');
    p.assigned++; p._p += t.progress;
    if (t.status === 'done') p.done++; else p.open++;
    const trade = ensureTrade(t.trade_id, t.trade_name);
    trade.assigned++;
    if (t.status === 'done') trade.done++; else trade.open++;
    if (t.status === 'blocked') { p.blocked++; blockers.push({ id: t.id, title: t.title, assignee: t.assignee_name, reason: t.blocked_reason }); }
    if (t.status === 'blocked') trade.blocked++;
    if (t.status !== 'done' && t.due_at && Date.parse(t.due_at) < endMs) { p.overdue++; overdue.push({ id: t.id, title: t.title, assignee: t.assignee_name, due_at: t.due_at }); }
    if (t.status !== 'done' && t.due_at && Date.parse(t.due_at) < endMs) trade.overdue++;
    const events = await db.prepare('SELECT to_status, created_at FROM task_events WHERE task_id=? ORDER BY id').all(t.id);
    const w = workedSeconds(events, startMs, endMs);
    p.worked_seconds += w; trade.worked_seconds += w; worked += w;
  }
  const planned = tasks.length;
  const doneCount = counts.done;
  const perEmployee = Object.values(people).map((p) => ({ ...p, avg_progress: p.assigned ? Math.round(p._p / p.assigned) : 0, _p: undefined }))
    .sort((a, b) => b.done - a.done);
  const perTrade = Object.values(trades).sort((a, b) => b.done - a.done || a.name.localeCompare(b.name));

  // ---- tomorrow's suggested plan ----
  const tomorrow = addDays(date, 1);
  const [, tomorrowEnd] = dayRange(tomorrow);
  const open = tasks.filter((t) => t.status !== 'done');
  const scored = open.map((t) => {
    const due = t.due_at ? Date.parse(t.due_at) : null;
    let score = PRIO[t.priority] * 10;
    const reasons = [`${t.priority} priority`];
    if (due && due < endMs) { score += 30; reasons.push('overdue'); }
    else if (due && due < Date.parse(tomorrowEnd)) { score += 20; reasons.push('due tomorrow'); }
    if (t.status === 'in_progress' || t.status === 'paused') { score += 8; reasons.push('already started'); }
    if (t.progress >= 70) { score += 6; reasons.push('nearly finished'); }
    if (t.status === 'blocked') { score -= 25; reasons.push('blocked: resolve blocker first'); }
    if (t.status === 'review') { score -= 5; reasons.push('waiting for review'); }
    return { id: t.id, title: t.title, assignee_id: t.assignee_id, assignee: t.assignee_name, status: t.status, progress: t.progress, score, reasons };
  }).sort((a, b) => b.score - a.score);

  const load = {};
  open.forEach((t) => { load[t.assignee_id] = (load[t.assignee_id] || 0) + 1; });
  const team = (await db.prepare("SELECT id, full_name FROM users WHERE department_id=? AND active=1 AND role IN ('supervisor','staff','field')").all(deptId))
    .map((u) => ({ ...u, open: load[u.id] || 0 })).sort((a, b) => a.open - b.open);
  const suggestions = [];
  for (const heavy of team.filter((u) => u.open > OVERLOAD)) {
    const movable = scored.filter((s) => s.assignee_id === heavy.id && s.status === 'not_started').slice(-2);
    const light = team[0];
    if (light && light.id !== heavy.id && light.open + 2 <= heavy.open) movable.forEach((m) =>
      suggestions.push({ type: 'reassign', task_id: m.id, title: m.title, from: heavy.full_name, to: light.full_name, why: `${heavy.full_name} has ${heavy.open} open tasks, ${light.full_name} has ${light.open}` }));
  }
  team.filter((u) => u.open === 0).forEach((u) => suggestions.push({ type: 'capacity', who: u.full_name, why: `${u.full_name} has no open work and can take new tasks` }));
  if (blockers.length) suggestions.push({ type: 'unblock', why: `${blockers.length} blocked task(s) need a decision before tomorrow` });

  return {
    date, department_id: deptId,
    totals: { planned, done: doneCount, completion_rate: planned ? Math.round((doneCount / planned) * 100) : 0, worked_seconds: worked, ...counts },
    per_employee: perEmployee, per_trade: perTrade, blockers, overdue,
    tomorrow: { date: tomorrow, plan: scored, suggestions, team_load: team },
  };
}

r.get('/eod', auth, async (req, res) => {
  const dept = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, dept)) return res.status(403).json({ error: 'No access' });
  const date = String(req.query.date || todayLocal());
  const closed = await db.prepare('SELECT * FROM daily_reports WHERE report_date=? AND department_id=?').get(date, dept);
  if (closed) return res.json({ ...JSON.parse(closed.data), closed: true, closed_at: closed.created_at });
  res.json({ ...await buildReport(dept, date), closed: false });
});

// Close the day: freeze the report, pause running timers, mark unfinished tasks as carried forward.
r.post('/eod/close', auth, async (req, res) => {
  const dept = Number(req.body.dept || req.user.department_id);
  if (!canManageDept(req.user, dept)) return res.status(403).json({ error: 'Only a supervisor, head or owner can close the day' });
  const date = String(req.body.date || todayLocal());
  if (await db.prepare('SELECT 1 FROM daily_reports WHERE report_date=? AND department_id=?').get(date, dept)) return res.status(400).json({ error: 'This day is already closed' });
  const report = await buildReport(dept, date);
  const ts = now();
  const open = await db.prepare("SELECT * FROM tasks WHERE department_id=? AND status!='done'").all(dept);
  const tx = db.transaction(async () => {
    for (const t of open) {
      let spent = t.spent_seconds;
      if (t.timer_started_at) spent += Math.round((Date.now() - Date.parse(t.timer_started_at)) / 1000);
      const status = t.status === 'in_progress' ? 'paused' : t.status;
      await db.prepare('UPDATE tasks SET status=?, spent_seconds=?, timer_started_at=NULL, carried_from=?, updated_at=? WHERE id=?').run(status, spent, date, ts, t.id);
      await db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(t.id, req.user.id, 'carry', t.status, status, t.progress, `Carried forward from ${date}`, ts);
    }
    await db.prepare('INSERT INTO daily_reports (report_date, department_id, data, closed_by, created_at) VALUES (?,?,?,?,?)')
      .run(date, dept, JSON.stringify({ ...report, carried: open.length }), req.user.id, ts);
  });
  await tx();
  await audit(req.user.id, 'close_day', 'department', dept, { date, carried: open.length });
  emitDept(dept, 'live:update', { department_id: dept });
  res.json({ ...report, closed: true, carried: open.length });
});

r.get('/eod/history', auth, async (req, res) => {
  const dept = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, dept)) return res.status(403).json({ error: 'No access' });
  res.json(await db.prepare('SELECT report_date, created_at FROM daily_reports WHERE department_id=? ORDER BY report_date DESC LIMIT 60').all(dept));
});

// Owner view: one line per department for a date.
r.get('/eod/summary', auth, async (req, res) => {
  if (!seesAllDepts(req.user)) return res.status(403).json({ error: 'Not allowed' });
  const date = String(req.query.date || todayLocal());
  const departments = await db.prepare('SELECT id, name FROM departments WHERE active=1 ORDER BY id').all();
  res.json(await Promise.all(departments.map(async (d) => {
    const rep = await buildReport(d.id, date);
    return { department_id: d.id, name: d.name, ...rep.totals, blockers: rep.blockers.length, overdue: rep.overdue.length };
  })));
});

module.exports = r;
