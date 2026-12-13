// SQLite database + schema. Swap for PostgreSQL later by replacing this module
// (all SQL is kept in the route files and uses plain, portable statements).
require('./config');
if (process.env.DB_BACKEND !== 'sqlite' && !(process.env.DB_FILE === ':memory:' && !process.env.DATABASE_URL)) {
  module.exports = require('./pg-db');
} else {
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const file = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'ecms.db');
if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });

const db = new Database(file);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// The SQLite branch remains available for local fallback, but exposes async transactions
// so the same route code can run against either database adapter.
db.transaction = (callback) => async (...args) => {
  if (db.inTransaction) return callback(...args);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = await callback(...args);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
};

db.exec(`
CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  name_ur TEXT,
  icon TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  modules TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','head','supervisor','staff','field','auditor','itadmin')),
  department_id INTEGER REFERENCES departments(id),
  trade_id INTEGER REFERENCES trades(id),
  supervisor_id INTEGER REFERENCES users(id),
  phone TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  kiosk_pin_hash TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id, revoked_at);

CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  department_id INTEGER NOT NULL REFERENCES departments(id),
  attendance_date TEXT NOT NULL,
  clock_in_at TEXT NOT NULL,
  clock_in_by INTEGER NOT NULL REFERENCES users(id),
  clock_in_note TEXT,
  clock_in_method TEXT NOT NULL DEFAULT 'manual' CHECK (clock_in_method IN ('manual','qr','gps','supervisor')),
  clock_in_qr TEXT,
  clock_in_lat REAL,
  clock_in_lng REAL,
  clock_out_at TEXT,
  clock_out_by INTEGER REFERENCES users(id),
  clock_out_note TEXT,
  clock_out_method TEXT CHECK (clock_out_method IN ('manual','qr','gps','supervisor')),
  clock_out_qr TEXT,
  clock_out_lat REAL,
  clock_out_lng REAL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, attendance_date),
  CHECK (clock_out_at IS NULL OR (clock_out_by IS NOT NULL AND clock_out_at >= clock_in_at))
);
CREATE INDEX IF NOT EXISTS idx_attendance_department_date ON attendance(department_id, attendance_date);

CREATE TABLE IF NOT EXISTS shifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  name TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE(department_id, name)
);

CREATE TABLE IF NOT EXISTS shift_roster (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  shift_id INTEGER NOT NULL REFERENCES shifts(id),
  shift_date TEXT NOT NULL,
  post TEXT NOT NULL,
  note TEXT,
  assigned_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE(user_id, shift_date)
);
CREATE INDEX IF NOT EXISTS idx_roster_department_date ON shift_roster(department_id, shift_date);

CREATE TABLE IF NOT EXISTS leave_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  leave_type TEXT NOT NULL CHECK (leave_type IN ('annual','sick','personal','unpaid','other')),
  starts_on TEXT NOT NULL,
  ends_on TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS idx_leave_dept_status_created ON leave_requests(department_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_leave_user_dates ON leave_requests(user_id, starts_on, ends_on);

CREATE TABLE IF NOT EXISTS visitors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  visitor_name TEXT NOT NULL,
  id_number TEXT,
  phone TEXT,
  purpose TEXT NOT NULL,
  vehicle_no TEXT,
  host_user_id INTEGER NOT NULL REFERENCES users(id),
  created_by INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','checked_in','checked_out')),
  gate_pass TEXT UNIQUE,
  decision_by INTEGER REFERENCES users(id),
  decision_at TEXT,
  decision_note TEXT,
  checked_in_by INTEGER REFERENCES users(id),
  checked_in_at TEXT,
  checked_out_by INTEGER REFERENCES users(id),
  checked_out_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_visitors_dept_status_created ON visitors(department_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_visitors_host_pending ON visitors(host_user_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_visitors_created_by ON visitors(created_by);
CREATE INDEX IF NOT EXISTS idx_visitors_decision_by ON visitors(decision_by);
CREATE INDEX IF NOT EXISTS idx_visitors_checked_in_by ON visitors(checked_in_by);
CREATE INDEX IF NOT EXISTS idx_visitors_checked_out_by ON visitors(checked_out_by);

CREATE TABLE IF NOT EXISTS patrol_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  name TEXT NOT NULL,
  code TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE(department_id, code),
  UNIQUE(department_id, sequence)
);
CREATE INDEX IF NOT EXISTS idx_patrol_checkpoints_department ON patrol_checkpoints(department_id, active, sequence);

CREATE TABLE IF NOT EXISTS patrol_rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','completed','cancelled')),
  started_at TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(id, department_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_patrol_one_active_round ON patrol_rounds(user_id) WHERE status='in_progress';
CREATE INDEX IF NOT EXISTS idx_patrol_rounds_department ON patrol_rounds(department_id, status, started_at);
CREATE INDEX IF NOT EXISTS idx_patrol_rounds_user ON patrol_rounds(user_id, status, started_at);

CREATE TABLE IF NOT EXISTS patrol_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  round_id INTEGER NOT NULL REFERENCES patrol_rounds(id),
  department_id INTEGER NOT NULL REFERENCES departments(id),
  checkpoint_id INTEGER NOT NULL REFERENCES patrol_checkpoints(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  sequence INTEGER NOT NULL,
  scanned_at TEXT NOT NULL,
  UNIQUE(round_id, checkpoint_id)
);
CREATE INDEX IF NOT EXISTS idx_patrol_scans_round ON patrol_scans(round_id, sequence);
CREATE INDEX IF NOT EXISTS idx_patrol_scans_department ON patrol_scans(department_id, scanned_at);
CREATE INDEX IF NOT EXISTS idx_patrol_scans_checkpoint ON patrol_scans(checkpoint_id);
CREATE INDEX IF NOT EXISTS idx_patrol_scans_user ON patrol_scans(user_id, scanned_at);

CREATE TABLE IF NOT EXISTS patrol_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  round_id INTEGER NOT NULL REFERENCES patrol_rounds(id),
  missed_checkpoint_id INTEGER NOT NULL REFERENCES patrol_checkpoints(id),
  observed_checkpoint_id INTEGER NOT NULL REFERENCES patrol_checkpoints(id),
  reported_by INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolution_note TEXT,
  resolved_by INTEGER REFERENCES users(id),
  resolved_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_patrol_alerts_department ON patrol_alerts(department_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_patrol_alerts_round ON patrol_alerts(round_id, created_at);
CREATE INDEX IF NOT EXISTS idx_patrol_alerts_missed_checkpoint ON patrol_alerts(missed_checkpoint_id);
CREATE INDEX IF NOT EXISTS idx_patrol_alerts_observed_checkpoint ON patrol_alerts(observed_checkpoint_id);
CREATE INDEX IF NOT EXISTS idx_patrol_alerts_reported_by ON patrol_alerts(reported_by);
CREATE INDEX IF NOT EXISTS idx_patrol_alerts_resolved_by ON patrol_alerts(resolved_by);

CREATE TABLE IF NOT EXISTS shift_handovers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  shift_id INTEGER REFERENCES shifts(id),
  outgoing_user_id INTEGER NOT NULL REFERENCES users(id),
  incoming_user_id INTEGER REFERENCES users(id),
  summary TEXT NOT NULL,
  keys_equipment TEXT,
  pending_issues TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','acknowledged')),
  acknowledged_by INTEGER REFERENCES users(id),
  acknowledged_at TEXT,
  ack_note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_handovers_dept_status ON shift_handovers(department_id, status, created_at);

CREATE TABLE IF NOT EXISTS security_incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  reported_by INTEGER NOT NULL REFERENCES users(id),
  incident_type TEXT NOT NULL CHECK (incident_type IN ('theft','trespass','fire','fight','suspicious','damage','other')),
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high','critical')),
  location TEXT NOT NULL,
  description TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolved_by INTEGER REFERENCES users(id),
  resolved_at TEXT,
  resolution_note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incidents_dept_status ON security_incidents(department_id, status, created_at);

CREATE TABLE IF NOT EXISTS panic_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  triggered_by INTEGER NOT NULL REFERENCES users(id),
  location TEXT,
  message TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','acknowledged','resolved')),
  acknowledged_by INTEGER REFERENCES users(id),
  acknowledged_at TEXT,
  resolved_by INTEGER REFERENCES users(id),
  resolved_at TEXT,
  resolution_note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_panic_dept_status ON panic_alerts(department_id, status, created_at);

CREATE TABLE IF NOT EXISTS gate_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  entry_kind TEXT NOT NULL CHECK (entry_kind IN ('vehicle','material')),
  direction TEXT NOT NULL DEFAULT 'in' CHECK (direction IN ('in','out')),
  vehicle_no TEXT,
  driver_name TEXT,
  material_desc TEXT,
  gate_pass_ref TEXT,
  purpose TEXT NOT NULL,
  logged_by INTEGER NOT NULL REFERENCES users(id),
  logged_at TEXT NOT NULL,
  exited_by INTEGER REFERENCES users(id),
  exited_at TEXT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_gate_logs_dept_time ON gate_logs(department_id, logged_at);

CREATE TABLE IF NOT EXISTS security_equipment_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  item_name TEXT NOT NULL,
  item_code TEXT,
  issued_to INTEGER NOT NULL REFERENCES users(id),
  issued_by INTEGER NOT NULL REFERENCES users(id),
  issued_at TEXT NOT NULL,
  issue_note TEXT,
  returned_by INTEGER REFERENCES users(id),
  returned_at TEXT,
  return_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_sec_equip_dept ON security_equipment_logs(department_id, returned_at, issued_at);

-- Custom trades / skills per department (tradesman types the department defines itself)
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (department_id, name)
);

-- Department-defined record types (a mini no-code module): e.g. "Visitor Entry", "Camera"
CREATE TABLE IF NOT EXISTS record_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  icon TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (department_id, code)
);

-- Custom field definitions. scope='task' -> extra fields on tasks of that department,
-- scope='record' -> fields of a record type, scope='employee' -> extra fields on employees.
CREATE TABLE IF NOT EXISTS field_defs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  scope TEXT NOT NULL CHECK (scope IN ('task','record','employee')),
  record_type_id INTEGER REFERENCES record_types(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('text','textarea','number','date','datetime','select','checkbox','phone','url')),
  options TEXT,                      -- JSON array for select
  required INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_type_id INTEGER NOT NULL REFERENCES record_types(id) ON DELETE CASCADE,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  data TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  assigner_id INTEGER REFERENCES users(id),
  assignee_id INTEGER REFERENCES users(id),
  trade_id INTEGER REFERENCES trades(id),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent','high','normal','low')),
  status TEXT NOT NULL DEFAULT 'not_started'
    CHECK (status IN ('not_started','in_progress','paused','blocked','review','done')),
  progress INTEGER NOT NULL DEFAULT 0,
  due_at TEXT,
  est_minutes INTEGER,
  spent_seconds INTEGER NOT NULL DEFAULT 0,
  timer_started_at TEXT,
  blocked_reason TEXT,
  custom TEXT NOT NULL DEFAULT '{}',
  carried_from TEXT,
  source_message_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_dept ON tasks(department_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_id, status);

-- Every status / progress change is an event. Dashboard, timeline, EOD report are views over it.
CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id),
  type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  progress INTEGER,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id);
CREATE INDEX IF NOT EXISTS idx_events_time ON task_events(created_at);

CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER REFERENCES departments(id),   -- NULL = organization wide
  name TEXT NOT NULL,
  UNIQUE (department_id, name)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL REFERENCES channels(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL DEFAULT 'discussion'
    CHECK (kind IN ('discussion','task','query','notice','status','suggestion')),
  body TEXT NOT NULL,
  voice_storage_key TEXT,
  task_id INTEGER REFERENCES tasks(id),
  reply_to INTEGER REFERENCES messages(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_msg_channel ON messages(channel_id, id);

CREATE TABLE IF NOT EXISTS notice_acks (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  acked_at TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id)
);

CREATE TABLE IF NOT EXISTS daily_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_date TEXT NOT NULL,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  data TEXT NOT NULL,
  closed_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (report_date, department_id)
);

CREATE TABLE IF NOT EXISTS mutation_receipts (
  id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  response TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (id, user_id)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id INTEGER,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tech_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  requester_id INTEGER NOT NULL REFERENCES users(id),
  asset_code TEXT,
  location TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent','high','normal','low')),
  sla_minutes INTEGER NOT NULL DEFAULT 480,
  sla_due_at TEXT NOT NULL,
  escalated_at TEXT,
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','assigned','on_the_way','working','fixed','closed','reopened')),
  assigned_to INTEGER REFERENCES users(id),
  task_id INTEGER REFERENCES tasks(id),
  rating INTEGER CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
  feedback_comment TEXT,
  rated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tech_tickets_dept_status ON tech_tickets(department_id, status, sla_due_at);
CREATE INDEX IF NOT EXISTS idx_tech_tickets_requester ON tech_tickets(requester_id, created_at);

CREATE TABLE IF NOT EXISTS tech_pm_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  asset_name TEXT NOT NULL,
  asset_code TEXT,
  location TEXT,
  checklist TEXT,
  frequency TEXT NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  next_run_date TEXT NOT NULL,
  assignee_id INTEGER REFERENCES users(id),
  active INTEGER NOT NULL DEFAULT 1,
  last_task_id INTEGER REFERENCES tasks(id),
  last_run_at TEXT,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tech_pm_dept_due ON tech_pm_schedules(department_id, active, next_run_date);

CREATE TABLE IF NOT EXISTS ssr_camera_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  camera_record_id INTEGER REFERENCES records(id) ON DELETE SET NULL,
  camera_name TEXT NOT NULL,
  stream_url TEXT,
  status TEXT NOT NULL CHECK (status IN ('online','offline')),
  http_status INTEGER,
  latency_ms INTEGER,
  error_note TEXT,
  fault_task_id INTEGER REFERENCES tasks(id),
  checked_by INTEGER REFERENCES users(id),
  checked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ssr_cam_checks_dept ON ssr_camera_checks(department_id, checked_at);

CREATE TABLE IF NOT EXISTS ssr_call_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  call_at TEXT NOT NULL,
  from_ext TEXT NOT NULL,
  to_ext TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('incoming','outgoing','internal')),
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  external_ref TEXT,
  imported_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (department_id, external_ref)
);
CREATE INDEX IF NOT EXISTS idx_ssr_calls_dept_at ON ssr_call_logs(department_id, call_at);

CREATE TABLE IF NOT EXISTS supply_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  item_code TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT,
  unit TEXT NOT NULL DEFAULT 'Piece',
  min_qty REAL NOT NULL DEFAULT 0,
  current_qty REAL NOT NULL DEFAULT 0,
  location TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (department_id, item_code)
);
CREATE INDEX IF NOT EXISTS idx_supply_items_dept ON supply_items(department_id, active, current_qty);

CREATE TABLE IF NOT EXISTS supply_indents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  requesting_dept_id INTEGER NOT NULL REFERENCES departments(id),
  requested_by INTEGER NOT NULL REFERENCES users(id),
  item_id INTEGER NOT NULL REFERENCES supply_items(id),
  qty_requested REAL NOT NULL CHECK (qty_requested > 0),
  qty_issued REAL NOT NULL DEFAULT 0,
  purpose TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','issued','rejected')),
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT,
  issued_by INTEGER REFERENCES users(id),
  issued_at TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_supply_indents_dept ON supply_indents(department_id, status, created_at);

CREATE TABLE IF NOT EXISTS supply_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  item_id INTEGER NOT NULL REFERENCES supply_items(id),
  movement_type TEXT NOT NULL CHECK (movement_type IN ('grn','issue','return','adjustment')),
  qty_delta REAL NOT NULL,
  balance_after REAL NOT NULL,
  ref_no TEXT,
  vendor_name TEXT,
  indent_id INTEGER REFERENCES supply_indents(id),
  note TEXT,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_supply_ledger_item ON supply_ledger(item_id, id);

CREATE TABLE IF NOT EXISTS supply_stock_takes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  item_id INTEGER NOT NULL REFERENCES supply_items(id),
  system_qty REAL NOT NULL,
  physical_qty REAL NOT NULL,
  variance REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  counted_by INTEGER NOT NULL REFERENCES users(id),
  counted_at TEXT NOT NULL,
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_supply_stock_takes_dept ON supply_stock_takes(department_id, status, counted_at);

CREATE TABLE IF NOT EXISTS vehicles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  reg_no TEXT NOT NULL,
  vehicle_type TEXT NOT NULL DEFAULT 'Bus',
  capacity INTEGER,
  driver_id INTEGER REFERENCES users(id),
  traccar_device_id TEXT,
  current_km REAL NOT NULL DEFAULT 0,
  service_interval_km REAL NOT NULL DEFAULT 5000,
  next_service_km REAL,
  fitness_expiry TEXT,
  insurance_expiry TEXT,
  permit_expiry TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE (department_id, reg_no)
);
CREATE INDEX IF NOT EXISTS idx_vehicles_dept ON vehicles(department_id, active);

CREATE TABLE IF NOT EXISTS vehicle_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  speed_kph REAL,
  source TEXT NOT NULL DEFAULT 'app' CHECK (source IN ('app','traccar')),
  recorded_at TEXT NOT NULL,
  recorded_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_vehicle_positions_veh_time ON vehicle_positions(vehicle_id, recorded_at);

CREATE TABLE IF NOT EXISTS vehicle_geofences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  name TEXT NOT NULL,
  center_lat REAL NOT NULL,
  center_lng REAL NOT NULL,
  radius_m REAL NOT NULL CHECK (radius_m > 0),
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vehicle_trips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  driver_id INTEGER REFERENCES users(id),
  route_name TEXT NOT NULL,
  start_km REAL NOT NULL,
  end_km REAL NOT NULL,
  fuel_litres REAL,
  fuel_cost REAL,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  note TEXT,
  logged_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK (end_km >= start_km)
);
CREATE INDEX IF NOT EXISTS idx_vehicle_trips_veh ON vehicle_trips(vehicle_id, ended_at);

CREATE TABLE IF NOT EXISTS vehicle_maintenance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  service_type TEXT NOT NULL,
  odometer_km REAL NOT NULL,
  cost REAL,
  description TEXT,
  task_id INTEGER REFERENCES tasks(id),
  serviced_at TEXT NOT NULL,
  logged_by INTEGER NOT NULL REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_vehicle_maint_veh ON vehicle_maintenance(vehicle_id, serviced_at);

CREATE TABLE IF NOT EXISTS clerical_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  body TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(department_id, code)
);
CREATE INDEX IF NOT EXISTS idx_clerical_templates_dept ON clerical_templates(department_id, active, id);

CREATE TABLE IF NOT EXISTS clerical_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  template_id INTEGER NOT NULL REFERENCES clerical_templates(id),
  reference_no TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','approved','returned','issued')),
  current_version INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER NOT NULL REFERENCES users(id),
  submitted_at TEXT,
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT,
  issued_by INTEGER REFERENCES users(id),
  issued_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(department_id, reference_no)
);
CREATE INDEX IF NOT EXISTS idx_clerical_documents_dept_status ON clerical_documents(department_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_clerical_documents_creator ON clerical_documents(created_by, updated_at);

CREATE TABLE IF NOT EXISTS clerical_document_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES clerical_documents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  template_version INTEGER NOT NULL,
  template_snapshot TEXT NOT NULL,
  fields_snapshot TEXT NOT NULL,
  data_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  pdf_object_key TEXT,
  pdf_sha256 TEXT,
  pdf_size INTEGER,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE(document_id, version)
);
CREATE INDEX IF NOT EXISTS idx_clerical_doc_versions_document ON clerical_document_versions(document_id, version);

CREATE TABLE IF NOT EXISTS clerical_document_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  document_id INTEGER NOT NULL REFERENCES clerical_documents(id) ON DELETE CASCADE,
  actor_id INTEGER NOT NULL REFERENCES users(id),
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clerical_doc_events_document ON clerical_document_events(document_id, id);

CREATE TABLE IF NOT EXISTS clerical_dispatch (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  direction TEXT NOT NULL CHECK (direction IN ('incoming','outgoing')),
  reference_no TEXT NOT NULL,
  subject TEXT NOT NULL,
  sender TEXT,
  recipient TEXT,
  assigned_to INTEGER REFERENCES users(id),
  document_id INTEGER REFERENCES clerical_documents(id),
  status TEXT NOT NULL DEFAULT 'registered' CHECK (status IN ('registered','in_progress','replied','closed','filed')),
  due_date TEXT,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(department_id, direction, reference_no)
);
CREATE INDEX IF NOT EXISTS idx_clerical_dispatch_dept_status ON clerical_dispatch(department_id, status, id);
CREATE INDEX IF NOT EXISTS idx_clerical_dispatch_assigned ON clerical_dispatch(assigned_to, status, id);

CREATE TABLE IF NOT EXISTS chart_of_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('asset','liability','equity','income','expense')),
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(department_id, code)
);
CREATE INDEX IF NOT EXISTS idx_chart_accounts_department ON chart_of_accounts(department_id, active, code);

CREATE TABLE IF NOT EXISTS accounting_periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  starts_on TEXT NOT NULL,
  ends_on TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  closed_by INTEGER REFERENCES users(id),
  closed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(department_id, starts_on, ends_on),
  CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS idx_accounting_periods_department ON accounting_periods(department_id, starts_on, ends_on);

CREATE TABLE IF NOT EXISTS accounting_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  period_id INTEGER NOT NULL REFERENCES accounting_periods(id),
  doc_type TEXT NOT NULL CHECK (doc_type IN ('voucher','invoice','receipt','journal','payroll')),
  reference_no TEXT NOT NULL,
  document_date TEXT NOT NULL,
  due_date TEXT,
  counterparty TEXT,
  memo TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','approved','returned','posted')),
  reversal_of INTEGER UNIQUE REFERENCES accounting_documents(id),
  created_by INTEGER NOT NULL REFERENCES users(id),
  submitted_at TEXT,
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT,
  posted_by INTEGER REFERENCES users(id),
  posted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(department_id, doc_type, reference_no)
);
CREATE INDEX IF NOT EXISTS idx_accounting_documents_period ON accounting_documents(department_id, period_id, status, document_date);
CREATE INDEX IF NOT EXISTS idx_accounting_documents_creator ON accounting_documents(created_by, updated_at);

CREATE TABLE IF NOT EXISTS accounting_document_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES accounting_documents(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  account_id INTEGER NOT NULL REFERENCES chart_of_accounts(id),
  description TEXT,
  debit_minor INTEGER NOT NULL DEFAULT 0 CHECK (debit_minor >= 0),
  credit_minor INTEGER NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
  created_at TEXT NOT NULL,
  UNIQUE(document_id, line_no),
  CHECK ((debit_minor > 0 AND credit_minor = 0) OR (credit_minor > 0 AND debit_minor = 0))
);
CREATE INDEX IF NOT EXISTS idx_accounting_lines_document ON accounting_document_lines(document_id, line_no);
CREATE INDEX IF NOT EXISTS idx_accounting_lines_account ON accounting_document_lines(account_id, document_id);

CREATE TABLE IF NOT EXISTS payroll_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  monthly_salary_minor INTEGER NOT NULL CHECK (monthly_salary_minor > 0),
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER NOT NULL REFERENCES users(id),
  updated_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payroll_profiles_active ON payroll_profiles(active, user_id);

CREATE TABLE IF NOT EXISTS payroll_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  period_id INTEGER NOT NULL UNIQUE REFERENCES accounting_periods(id),
  reference_no TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','approved','returned','posted')),
  expense_account_id INTEGER NOT NULL REFERENCES chart_of_accounts(id),
  payable_account_id INTEGER NOT NULL REFERENCES chart_of_accounts(id),
  deductions_account_id INTEGER REFERENCES chart_of_accounts(id),
  accounting_document_id INTEGER UNIQUE REFERENCES accounting_documents(id),
  created_by INTEGER NOT NULL REFERENCES users(id),
  submitted_at TEXT,
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT,
  posted_by INTEGER REFERENCES users(id),
  posted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(department_id, reference_no)
);
CREATE INDEX IF NOT EXISTS idx_payroll_runs_department ON payroll_runs(department_id, period_id, status);

CREATE TABLE IF NOT EXISTS payroll_run_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  employee_id INTEGER NOT NULL REFERENCES users(id),
  employee_department_id INTEGER NOT NULL REFERENCES departments(id),
  employee_name TEXT NOT NULL,
  monthly_salary_minor INTEGER NOT NULL CHECK (monthly_salary_minor >= 0),
  scheduled_days INTEGER NOT NULL DEFAULT 0 CHECK (scheduled_days >= 0),
  present_days INTEGER NOT NULL DEFAULT 0 CHECK (present_days >= 0),
  absence_days INTEGER NOT NULL DEFAULT 0 CHECK (absence_days >= 0),
  approved_leave_days INTEGER NOT NULL DEFAULT 0 CHECK (approved_leave_days >= 0),
  allowance_minor INTEGER NOT NULL DEFAULT 0 CHECK (allowance_minor >= 0),
  deduction_minor INTEGER NOT NULL DEFAULT 0 CHECK (deduction_minor >= 0),
  net_minor INTEGER NOT NULL CHECK (net_minor >= 0),
  adjustment_note TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, employee_id)
);
CREATE INDEX IF NOT EXISTS idx_payroll_run_items_run ON payroll_run_items(run_id, employee_department_id, employee_name);
CREATE INDEX IF NOT EXISTS idx_payroll_run_items_employee ON payroll_run_items(employee_id, run_id);
`);

// Additive migration for existing SQLite databases created before password reset support.
if (!db.pragma('table_info(users)').some((column) => column.name === 'must_change_password')) {
  db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0');
}
if (!db.pragma('table_info(users)').some((column) => column.name === 'kiosk_pin_hash')) {
  db.exec('ALTER TABLE users ADD COLUMN kiosk_pin_hash TEXT');
}
for (const [col, def] of [
  ['clock_in_method', "TEXT NOT NULL DEFAULT 'manual'"],
  ['clock_in_qr', 'TEXT'],
  ['clock_in_lat', 'REAL'],
  ['clock_in_lng', 'REAL'],
  ['clock_out_method', 'TEXT'],
  ['clock_out_qr', 'TEXT'],
  ['clock_out_lat', 'REAL'],
  ['clock_out_lng', 'REAL'],
]) {
  if (!db.pragma('table_info(attendance)').some((column) => column.name === col)) {
    db.exec(`ALTER TABLE attendance ADD COLUMN ${col} ${def}`);
  }
}

require('./migrate').run(db, file);

const now = () => new Date().toISOString();
const audit = (userId, action, entity, entityId, detail) =>
  db.prepare('INSERT INTO audit_log (user_id, action, entity, entity_id, detail, created_at) VALUES (?,?,?,?,?,?)')
    .run(userId || null, action, entity || null, entityId || null, detail ? JSON.stringify(detail) : null, now());

module.exports = { db, now, audit, file, dialect: 'sqlite' };
}
