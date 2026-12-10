// Demo data: 8 departments (incl. SSR), users, trades, record types with custom fields, sample tasks and chat.
// Run manually with `npm run seed` (it wipes nothing: it only seeds an EMPTY database).
const bcrypt = require('bcryptjs');
const { db, now } = require('./db');

const DEPARTMENTS = [
  ['CLER', 'Clerical & Office', 'کلیریکل و دفتر', '📄'],
  ['ACC', 'Accounts & Billing', 'اکاؤنٹس و بلنگ', '💰'],
  ['VEH', 'Vehicular & Transport', 'ٹرانسپورٹ', '🚌'],
  ['SUP', 'Supply, Store & Logistics', 'سپلائی و اسٹور', '📦'],
  ['SEC', 'Security', 'سیکیورٹی', '🛡️'],
  ['ADM', 'Administration & Support Workforce', 'انتظامیہ و سپورٹ اسٹاف', '🏢'],
  ['TECH', 'Technical', 'ٹیکنیکل', '🔧'],
  ['SSR', 'SSR (Camera & Telephone Exchange)', 'کیمرہ و ٹیلیفون ایکسچینج', '📹'],
];

const TRADES = {
  TECH: ['Electrician', 'Plumber', 'AC Technician', 'Carpenter', 'Mason', 'IT Technician'],
  ADM: ['Sentry', 'Labourer', 'Gardener', 'Housekeeping', 'Peon'],
  VEH: ['Driver', 'Conductor', 'Mechanic'],
  SUP: ['Store Keeper', 'Loader'],
  SEC: ['Guard', 'Gate Operator'],
  SSR: ['Camera Operator', 'Exchange Operator', 'CCTV Technician'],
};

// code, name, icon, fields: [label, type, options, required]
const RECORD_TYPES = {
  CLER: [
    ['letter_diary', 'Letter Diary', '✉️', [['Direction', 'select', 'Incoming,Outgoing', 1], ['Reference No', 'text', null, 1], ['Date', 'date', null, 1], ['Subject', 'text', null, 1], ['From / To', 'text'], ['Marked To', 'text'], ['Status', 'select', 'Pending,In process,Replied,Filed']]],
    ['file_register', 'File Movement', '🗂️', [['File No', 'text', null, 1], ['Subject', 'text'], ['Currently With', 'text'], ['Since', 'date'], ['Next Officer', 'text']]],
  ],
  ACC: [
    ['voucher', 'Vouchers', '🧾', [['Voucher No', 'text', null, 1], ['Type', 'select', 'Cash,Bank,Journal', 1], ['Date', 'date', null, 1], ['Account Head', 'text'], ['Amount', 'number', null, 1], ['Narration', 'textarea'], ['Status', 'select', 'Draft,Approved,Posted']]],
    ['bill', 'Bills / Invoices', '💳', [['Bill No', 'text', null, 1], ['Party', 'text', null, 1], ['Bill Date', 'date'], ['Due Date', 'date'], ['Amount', 'number', null, 1], ['Paid', 'checkbox']]],
  ],
  VEH: [
    ['vehicle', 'Vehicles', '🚌', [['Registration No', 'text', null, 1], ['Type', 'select', 'Bus,Coaster,Car,Truck,Tractor'], ['Capacity', 'number'], ['Driver', 'text'], ['Fitness Expiry', 'date'], ['Insurance Expiry', 'date'], ['Route Permit Expiry', 'date'], ['GPS Device ID', 'text']]],
    ['trip_log', 'Trip Log', '🛣️', [['Vehicle', 'text', null, 1], ['Date', 'date', null, 1], ['Route', 'text'], ['Driver', 'text'], ['Start KM', 'number'], ['End KM', 'number'], ['Fuel (litres)', 'number'], ['Remarks', 'textarea']]],
  ],
  SUP: [
    ['store_item', 'Store Items', '📦', [['Item Code', 'text', null, 1], ['Item Name', 'text', null, 1], ['Unit', 'select', 'Piece,Kg,Litre,Box,Meter'], ['Qty In Stock', 'number', null, 1], ['Min Qty', 'number'], ['Location', 'text']]],
    ['indent', 'Indents (Requests)', '📝', [['Indent No', 'text', null, 1], ['Requesting Dept', 'text'], ['Item', 'text', null, 1], ['Qty', 'number', null, 1], ['Status', 'select', 'Requested,Approved,Issued,Rejected']]],
  ],
  SEC: [
    ['visitor', 'Visitor Entry', '🚪', [['Visitor Name', 'text', null, 1], ['ID / CNIC', 'text'], ['Purpose', 'text'], ['Host', 'text'], ['Time In', 'datetime'], ['Time Out', 'datetime'], ['Vehicle No', 'text']]],
    ['incident', 'Incidents', '🚨', [['Type', 'select', 'Theft,Trespass,Fire,Fight,Suspicious,Other', 1], ['Location', 'text'], ['Date & Time', 'datetime'], ['Severity', 'select', 'Low,Medium,High'], ['Description', 'textarea', null, 1]]],
  ],
  ADM: [
    ['support_worker', 'Support Workers', '👷', [['Worker Name', 'text', null, 1], ['Group', 'select', 'Sentry,Labour,Gardener,Housekeeping,Other', 1], ['Post / Area', 'text'], ['Shift', 'select', 'Morning,Evening,Night'], ['Phone', 'phone']]],
    ['garden_schedule', 'Garden Schedule', '🌿', [['Zone', 'text', null, 1], ['Activity', 'select', 'Watering,Mowing,Pruning,Fertilizing,Pest control'], ['Frequency', 'select', 'Daily,Weekly,Monthly'], ['Last Done', 'date'], ['Assigned To', 'text']]],
  ],
  TECH: [
    ['ticket', 'Fault Tickets', '🎫', [['Location', 'text', null, 1], ['Asset / Equipment', 'text'], ['Problem', 'textarea', null, 1], ['Trade Needed', 'text'], ['Priority', 'select', 'Low,Normal,High,Urgent'], ['Status', 'select', 'Received,Assigned,Working,Fixed,Closed'], ['Requester Rating (1-5)', 'number'], ['Requester Feedback', 'textarea']]],
    ['asset', 'Technical Assets', '⚙️', [['Asset Tag', 'text', null, 1], ['Name', 'text', null, 1], ['Location', 'text'], ['Next Service Date', 'date']]],
  ],
  SSR: [
    ['camera', 'Cameras', '📹', [['Camera Name', 'text', null, 1], ['Location', 'text'], ['Stream Type', 'select', 'snapshot,mjpeg,hls,rtsp', 1], ['Stream URL', 'url'], ['Status', 'select', 'Online,Offline,Maintenance'], ['Recording', 'checkbox'], ['Last Checked', 'datetime']]],
    ['extension', 'Telephone Extensions', '☎️', [['Extension No', 'text', null, 1], ['Name / Office', 'text', null, 1], ['Department', 'text'], ['Line Type', 'select', 'Internal,External,Intercom,Hotline'], ['Location', 'text']]],
    ['call_log', 'Call Log', '📞', [['Date & Time', 'datetime', null, 1], ['From', 'text'], ['To', 'text'], ['Direction', 'select', 'Incoming,Outgoing,Internal'], ['Duration (min)', 'number'], ['Note', 'textarea']]],
    ['ssr_issue', 'Camera / Exchange Faults', '🛠️', [['Item', 'text', null, 1], ['Fault', 'textarea', null, 1], ['Reported On', 'datetime'], ['Status', 'select', 'Open,In repair,Resolved']]],
  ],
};

// Per-department custom fields on tasks, to show the feature working.
const TASK_FIELDS = {
  TECH: [['Location', 'text'], ['Material Needed', 'text'], ['Customer Rated', 'checkbox']],
  ADM: [['Area / Zone', 'text'], ['Workers Required', 'number']],
  SEC: [['Post', 'text']],
  VEH: [['Vehicle No', 'text'], ['Route', 'text']],
};

const slug = (s) => String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

function run() {
  const hash = (p) => bcrypt.hashSync(p, 10);
  const t = now();
  const tx = db.transaction(() => {
    const dept = {};
    for (const [code, name, ur, icon] of DEPARTMENTS) {
      dept[code] = db.prepare('INSERT INTO departments (code,name,name_ur,icon) VALUES (?,?,?,?)').run(code, name, ur, icon).lastInsertRowid;
      db.prepare('INSERT INTO channels (department_id, name) VALUES (?,?)').run(dept[code], code.toLowerCase() + '-board');
    }
    db.prepare('INSERT INTO channels (department_id, name) VALUES (NULL, ?)').run('all-staff-notices');

    const trade = {};
    for (const [code, names] of Object.entries(TRADES)) for (const n of names) {
      trade[code + ':' + n] = db.prepare('INSERT INTO trades (department_id, name) VALUES (?,?)').run(dept[code], n).lastInsertRowid;
    }

    for (const [code, types] of Object.entries(RECORD_TYPES)) for (const [rtCode, rtName, icon, fields] of types) {
      const rtId = db.prepare('INSERT INTO record_types (department_id, code, name, icon) VALUES (?,?,?,?)').run(dept[code], rtCode, rtName, icon).lastInsertRowid;
      fields.forEach(([label, type, options, required], i) => db.prepare(
        'INSERT INTO field_defs (department_id, scope, record_type_id, key, label, type, options, required, sort) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(dept[code], 'record', rtId, slug(label), label, type, options ? JSON.stringify(options.split(',')) : null, required ? 1 : 0, i));
    }
    for (const [code, fields] of Object.entries(TASK_FIELDS)) fields.forEach(([label, type], i) => db.prepare(
      'INSERT INTO field_defs (department_id, scope, key, label, type, sort) VALUES (?,?,?,?,?,?)').run(dept[code], 'task', slug(label), label, type, i));

    const user = {};
    const addUser = (username, name, role, code, tradeName, pw = 'ecms123') => {
      user[username] = db.prepare('INSERT INTO users (username,password_hash,full_name,role,department_id,trade_id,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(username, hash(pw), name, role, code ? dept[code] : null, tradeName ? trade[code + ':' + tradeName] : null, t).lastInsertRowid;
    };
    addUser('owner', 'Director (Owner)', 'owner', null, null, 'owner123');
    addUser('auditor', 'Internal Auditor', 'auditor', null, null);
    addUser('itadmin', 'IT Administrator', 'itadmin', null, null);
    for (const [code] of DEPARTMENTS) addUser(code.toLowerCase() + '.head', `Head of ${code}`, 'head', code);
    addUser('tech.sup', 'Imran (Technical Supervisor)', 'supervisor', 'TECH');
    addUser('tech.elec', 'Bilal Electrician', 'field', 'TECH', 'Electrician');
    addUser('tech.plumb', 'Rashid Plumber', 'field', 'TECH', 'Plumber');
    addUser('tech.ac', 'Kamran AC Technician', 'field', 'TECH', 'AC Technician');
    addUser('adm.sup', 'Yousaf (Admin Supervisor)', 'supervisor', 'ADM');
    addUser('adm.garden', 'Ghulam Gardener', 'field', 'ADM', 'Gardener');
    addUser('adm.labour', 'Sajid Labourer', 'field', 'ADM', 'Labourer');
    addUser('sec.guard1', 'Guard Akram', 'field', 'SEC', 'Guard');
    addUser('ssr.op1', 'Naveed (Camera Operator)', 'staff', 'SSR', 'Camera Operator');
    addUser('ssr.op2', 'Shazia (Exchange Operator)', 'staff', 'SSR', 'Exchange Operator');
    addUser('clerk1', 'Farhan Clerk', 'staff', 'CLER');
    addUser('acct1', 'Hina Accountant', 'staff', 'ACC');
    addUser('store1', 'Tariq Store Keeper', 'staff', 'SUP', 'Store Keeper');
    addUser('driver1', 'Munir Driver', 'field', 'VEH', 'Driver');

    const task = (title, deptCode, assignee, assigner, o = {}) => db.prepare(
      'INSERT INTO tasks (title,description,department_id,assigner_id,assignee_id,trade_id,priority,status,progress,due_at,est_minutes,custom,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(title, o.desc || null, dept[deptCode], user[assigner], user[assignee], o.trade ? trade[deptCode + ':' + o.trade] : null, o.priority || 'normal', 'not_started', 0, o.due || null, o.est || null, JSON.stringify(o.custom || {}), t, t).lastInsertRowid;
    const ev = (id, u, type, from, to, p) => db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,created_at) VALUES (?,?,?,?,?,?,?)').run(id, user[u], type, from, to, p, t);
    const hours = (h) => new Date(Date.now() + h * 3600000).toISOString();

    const t1 = task('Fix flickering lights in Block A corridor', 'TECH', 'tech.elec', 'tech.sup', { priority: 'high', due: hours(4), est: 90, trade: 'Electrician', custom: { location: 'Block A', material_needed: '2 tube lights, 1 ballast' } });
    ev(t1, 'tech.sup', 'created', null, 'not_started', 0);
    const t2 = task('Repair leaking tap in Admin washroom', 'TECH', 'tech.plumb', 'tech.sup', { priority: 'normal', due: hours(8), est: 45, trade: 'Plumber', custom: { location: 'Admin block' } });
    ev(t2, 'tech.sup', 'created', null, 'not_started', 0);
    const t3 = task('Service split AC in conference room', 'TECH', 'tech.ac', 'tech.sup', { priority: 'normal', due: hours(24), est: 120, trade: 'AC Technician' });
    ev(t3, 'tech.sup', 'created', null, 'not_started', 0);
    const t4 = task('Water and trim lawn - Zone 2', 'ADM', 'adm.garden', 'adm.sup', { priority: 'normal', due: hours(6), est: 120, trade: 'Gardener', custom: { area_zone: 'Zone 2' } });
    ev(t4, 'adm.sup', 'created', null, 'not_started', 0);
    const t5 = task('Shift 20 chairs to seminar hall', 'ADM', 'adm.labour', 'adm.sup', { priority: 'high', due: hours(2), est: 60, trade: 'Labourer', custom: { workers_required: 2 } });
    ev(t5, 'adm.sup', 'created', null, 'not_started', 0);
    const t6 = task('Check all camera feeds and log offline cameras', 'SSR', 'ssr.op1', 'ssr.head', { priority: 'high', due: hours(3), est: 30 });
    ev(t6, 'ssr.head', 'created', null, 'not_started', 0);
    const t7 = task('Update telephone extension directory', 'SSR', 'ssr.op2', 'ssr.head', { priority: 'low', due: hours(48) });
    ev(t7, 'ssr.head', 'created', null, 'not_started', 0);
    task('Prepare monthly salary sheet', 'ACC', 'acct1', 'acc.head', { priority: 'high', due: hours(30) });
    task('Issue reply to incoming letter 114/2026', 'CLER', 'clerk1', 'cler.head', { due: hours(10) });
    task('Stock-take of electrical items', 'SUP', 'store1', 'sup.head', { due: hours(48) });
    task('Complete morning trip log for route 3', 'VEH', 'driver1', 'veh.head', { custom: { route: 'Route 3' } });

    // Make the live dashboard interesting from the first minute.
    const st = (id, u, status, prog, mins) => {
      const started = new Date(Date.now() - mins * 60000).toISOString();
      db.prepare('UPDATE tasks SET status=?, progress=?, timer_started_at=?, updated_at=? WHERE id=?').run(status, prog, status === 'in_progress' ? started : null, started, id);
      db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,created_at) VALUES (?,?,?,?,?,?,?)').run(id, user[u], status === 'in_progress' ? 'start' : 'block', 'not_started', status, prog, started);
    };
    st(t1, 'tech.elec', 'in_progress', 40, 25);
    st(t4, 'adm.garden', 'in_progress', 20, 12);
    st(t5, 'adm.labour', 'in_progress', 60, 42);
    db.prepare("UPDATE tasks SET status='blocked', blocked_reason='Waiting for ballast from store', updated_at=? WHERE id=?").run(t, t3);
    db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,?,?,?,?,?,?,?)').run(t3, user['tech.ac'], 'block', 'not_started', 'blocked', 0, 'Waiting for ballast from store', t);

    // Starter records (so register screens are not empty).
    const rt = (deptCode, code) => db.prepare('SELECT id FROM record_types WHERE department_id=? AND code=?').get(dept[deptCode], code).id;
    const rec = (deptCode, code, data, by = 'owner') => db.prepare('INSERT INTO records (record_type_id, department_id, data, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(rt(deptCode, code), dept[deptCode], JSON.stringify(data), user[by], t, t);
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    rec('SSR', 'camera', { camera_name: 'Main Gate', location: 'Gate 1', stream_type: 'snapshot', stream_url: 'https://picsum.photos/seed/gate1/640/360', status: 'Online', recording: true });
    rec('SSR', 'camera', { camera_name: 'Parking Lot', location: 'North Parking', stream_type: 'snapshot', stream_url: 'https://picsum.photos/seed/parking/640/360', status: 'Online', recording: true });
    rec('SSR', 'camera', { camera_name: 'Admin Corridor', location: 'Admin Block', stream_type: 'rtsp', stream_url: 'rtsp://192.168.1.50:554/stream1', status: 'Maintenance', recording: false });
    rec('SSR', 'camera', { camera_name: 'Store Room', location: 'Supply Store', stream_type: 'mjpeg', stream_url: '', status: 'Offline', recording: false });
    rec('SSR', 'extension', { extension_no: '101', name_office: 'Director Office', department: 'Admin', line_type: 'Internal', location: 'Admin Block' });
    rec('SSR', 'extension', { extension_no: '110', name_office: 'Main Gate', department: 'Security', line_type: 'Intercom', location: 'Gate 1' });
    rec('SSR', 'extension', { extension_no: '200', name_office: 'Accounts Office', department: 'Accounts', line_type: 'Internal', location: 'Finance Block' });
    rec('SSR', 'extension', { extension_no: '0300-0000000', name_office: 'Emergency Hotline', department: 'Security', line_type: 'Hotline', location: 'SSR Room' });
    rec('VEH', 'vehicle', { registration_no: 'LEA-1234', type: 'Bus', capacity: 45, driver: 'Munir', fitness_expiry: day(12), insurance_expiry: day(200), route_permit_expiry: day(90) });
    rec('VEH', 'vehicle', { registration_no: 'LEB-5678', type: 'Coaster', capacity: 28, driver: 'Aslam', fitness_expiry: day(-3), insurance_expiry: day(20), route_permit_expiry: day(300) });
    rec('SUP', 'store_item', { item_code: 'EL-001', item_name: 'LED Tube Light 18W', unit: 'Piece', qty_in_stock: 4, min_qty: 10, location: 'Rack A1' });
    rec('SUP', 'store_item', { item_code: 'PL-014', item_name: 'Tap Washer Set', unit: 'Box', qty_in_stock: 30, min_qty: 5, location: 'Rack B2' });
    rec('ADM', 'support_worker', { worker_name: 'Ghulam', group: 'Gardener', post_area: 'Zone 1-3', shift: 'Morning' });
    rec('SEC', 'visitor', { visitor_name: 'Ahmed Raza', id_cnic: '35202-0000000-1', purpose: 'Meeting', host: 'Accounts Office', time_in: new Date().toISOString() });

    // Starter chat.
    const ch = (deptCode) => db.prepare('SELECT id FROM channels WHERE department_id=?').get(dept[deptCode]).id;
    const msg = (channelId, u, kind, body) => db.prepare('INSERT INTO messages (channel_id,user_id,kind,body,created_at) VALUES (?,?,?,?,?)').run(channelId, user[u], kind, body, t);
    msg(ch('TECH'), 'tech.sup', 'notice', 'Please update your task status before leaving the site. Photos are mandatory for electrical jobs.');
    msg(ch('TECH'), 'tech.elec', 'query', 'Need 2 tube lights from store for Block A. Who can issue?');
    msg(ch('ADM'), 'adm.sup', 'notice', 'Seminar hall setup must be finished by 2 PM today.');
    msg(ch('SSR'), 'ssr.head', 'notice', 'Camera wall must be checked at the start of every shift. Log any offline camera.');
    msg(db.prepare('SELECT id FROM channels WHERE department_id IS NULL').get().id, 'owner', 'notice', 'Welcome to ECMS. Use your department board for tasks, queries and notices.');
  });
  tx();
  console.log('Seed complete. Demo users include owner, auditor, IT administrator, and department-scoped staff.');
}

module.exports = { run };
if (require.main === module) {
  if (db.dialect === 'postgres') {
    throw new Error('The demo seed script is SQLite-only. Provision a real EMS owner for Supabase.');
  }
  const production = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  if (production && process.env.ALLOW_DEMO_SEED !== '1') {
    throw new Error('Demo seeding is disabled in production.');
  }
  if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) console.log('Database already has data. Delete data/ecms.db to re-seed.');
  else run();
}
