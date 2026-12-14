// Asynchronous PostgreSQL adapter used by the Supabase runtime.
const { Pool, types } = require('pg');
const { AsyncLocalStorage } = require('node:async_hooks');
const { poolOptions } = require('./pg-config');

// Keep PostgreSQL values compatible with the app's existing JSON API.
types.setTypeParser(20, (value) => Number(value)); // int8 / BIGINT IDs
types.setTypeParser(1114, (value) => value); // timestamp without time zone
types.setTypeParser(1184, (value) => value); // timestamp with time zone
types.setTypeParser(1082, (value) => value); // date

const options = poolOptions();
if (!options) throw new Error('Set DATABASE_URL or the Supabase PostgreSQL connection fields in .env.');
const pool = new Pool(options);
pool.on('error', (error) => console.error('Unexpected idle PostgreSQL client error', { message: error.message }));
const transactionContext = new AsyncLocalStorage();
const idTables = new Set([
  'departments', 'trades', 'record_types', 'users', 'field_defs', 'records', 'tasks',
  'task_events', 'channels', 'messages', 'daily_reports', 'attendance', 'shifts', 'shift_roster', 'leave_requests', 'visitors', 'patrol_checkpoints', 'patrol_rounds', 'patrol_scans', 'patrol_alerts',
  'shift_handovers', 'security_incidents', 'panic_alerts', 'gate_logs', 'security_equipment_logs',
  'tech_tickets', 'tech_pm_schedules', 'ssr_camera_checks', 'ssr_call_logs',
  'supply_items', 'supply_indents', 'supply_ledger', 'supply_stock_takes',
  'vehicles', 'vehicle_positions', 'vehicle_geofences', 'vehicle_trips', 'vehicle_maintenance', 'audit_log',
  'clerical_templates', 'clerical_documents', 'clerical_document_versions', 'clerical_document_events', 'clerical_dispatch',
  'employee_trades', 'record_events', 'record_links', 'schema_versions', 'rules', 'rule_runs', 'saved_views',
  'chart_of_accounts', 'accounting_periods', 'accounting_documents', 'accounting_document_lines',
  'payroll_profiles', 'payroll_runs', 'payroll_run_items',
  'biometric_devices', 'biometric_employee_mappings',
  'notification_consents',
]);

function prepareSql(sql) {
  let position = 0;
  return String(sql)
    .replace(/\bIFNULL\s*\(/gi, 'COALESCE(')
    .replace(/\?/g, () => `$${++position}`);
}

async function query(sql, params = []) {
  const client = transactionContext.getStore() || pool;
  return client.query(prepareSql(sql), params);
}

const db = {
  prepare(sql) {
    return {
      async get(...params) {
        const result = await query(sql, params);
        return result.rows[0];
      },
      async all(...params) {
        const result = await query(sql, params);
        return result.rows;
      },
      async run(...params) {
        let statement = String(sql).trim().replace(/;$/, '');
        const ignoreConflict = /^INSERT\s+OR\s+IGNORE\s+INTO\s+/i.test(statement);
        if (ignoreConflict) statement = statement.replace(/^INSERT\s+OR\s+IGNORE\s+INTO\s+/i, 'INSERT INTO ');
        if (ignoreConflict && !/\bON\s+CONFLICT\b/i.test(statement)) statement += ' ON CONFLICT DO NOTHING';
        const insert = statement.match(/^INSERT\s+INTO\s+([a-z_]+)/i);
        const wantsId = insert && idTables.has(insert[1].toLowerCase()) && !/\bRETURNING\b/i.test(statement);
        if (wantsId) statement += ' RETURNING id';
        const result = await query(statement, params);
        return { lastInsertRowid: result.rows[0] && result.rows[0].id, changes: result.rowCount };
      },
    };
  },
  transaction(callback) {
    return async (...args) => {
      const parent = transactionContext.getStore();
      if (parent) return callback(...args);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await transactionContext.run(client, () => callback(...args));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    };
  },
  async close() { await pool.end(); },
  async health() { await pool.query('SELECT 1'); return true; },
};

const now = () => new Date().toISOString();
const audit = async (userId, action, entity, entityId, detail) =>
  db.prepare('INSERT INTO audit_log (user_id, action, entity, entity_id, detail, created_at) VALUES (?,?,?,?,?,?)')
    .run(userId || null, action, entity || null, entityId || null, detail ? JSON.stringify(detail) : null, now());

module.exports = { db, now, audit, pool, dialect: 'postgres' };
