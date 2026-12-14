const fs = require('fs');
const path = require('path');

function hasColumn(db, table, column) {
  return db.pragma(`table_info(${table})`).some((item) => item.name === column);
}

function addColumn(db, table, column, definition) {
  if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function backupBeforeRebuild(db, file, migrationName) {
  if (!file || file === ':memory:' || !fs.existsSync(file)) return;
  db.pragma('wal_checkpoint(FULL)');
  const backupDir = path.join(path.dirname(file), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const stem = path.basename(file, path.extname(file));
  fs.copyFileSync(file, path.join(backupDir, `${stem}-before-${migrationName}-${timestamp}.db`));
}

const migrations = [
  {
    name: '001-expand-field-definitions',
    backup: true,
    up(db) {
      db.exec(`
        CREATE TABLE field_defs_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          department_id INTEGER NOT NULL REFERENCES departments(id),
          scope TEXT NOT NULL,
          record_type_id INTEGER REFERENCES record_types(id) ON DELETE CASCADE,
          key TEXT NOT NULL,
          label TEXT NOT NULL,
          type TEXT NOT NULL,
          options TEXT,
          required INTEGER NOT NULL DEFAULT 0,
          sort INTEGER NOT NULL DEFAULT 0,
          config TEXT NOT NULL DEFAULT '{}',
          default_value TEXT,
          help_text TEXT,
          placeholder TEXT,
          section TEXT,
          visible_when TEXT,
          required_when TEXT,
          rules TEXT NOT NULL DEFAULT '{}',
          formula TEXT,
          lookup TEXT,
          view_roles TEXT NOT NULL DEFAULT '[]',
          edit_roles TEXT NOT NULL DEFAULT '[]',
          archived INTEGER NOT NULL DEFAULT 0,
          archived_at TEXT,
          created_by INTEGER REFERENCES users(id),
          updated_by INTEGER REFERENCES users(id),
          version INTEGER NOT NULL DEFAULT 1,
          label_ur TEXT,
          help_text_ur TEXT,
          clear_when_hidden INTEGER NOT NULL DEFAULT 1
        );
        INSERT INTO field_defs_v2
          (id,department_id,scope,record_type_id,key,label,type,options,required,sort)
          SELECT id,department_id,scope,record_type_id,key,label,type,options,required,sort FROM field_defs;
        DROP TABLE field_defs;
        ALTER TABLE field_defs_v2 RENAME TO field_defs;
        CREATE INDEX idx_field_defs_scope ON field_defs(department_id,scope,record_type_id,archived,sort);
        CREATE UNIQUE INDEX idx_field_defs_identity
          ON field_defs(department_id,scope,COALESCE(record_type_id,0),key);
      `);
    },
  },
  {
    name: '002-employee-values-and-trade-metadata',
    up(db) {
      addColumn(db, 'users', 'custom', "TEXT NOT NULL DEFAULT '{}'");
      addColumn(db, 'trades', 'description', 'TEXT');
      addColumn(db, 'trades', 'color', 'TEXT');
      addColumn(db, 'trades', 'merged_into', 'INTEGER REFERENCES trades(id)');
    },
  },
  {
    name: '003-employee-trades',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS employee_trades (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          trade_id INTEGER NOT NULL REFERENCES trades(id),
          level TEXT NOT NULL DEFAULT 'skilled' CHECK (level IN ('apprentice','skilled','master')),
          primary_flag INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          UNIQUE(user_id,trade_id)
        );
        CREATE INDEX IF NOT EXISTS idx_employee_trades_trade ON employee_trades(trade_id,user_id);
      `);
      db.prepare(`INSERT OR IGNORE INTO employee_trades (user_id,trade_id,level,primary_flag,created_at)
        SELECT id,trade_id,'skilled',1,created_at FROM users WHERE trade_id IS NOT NULL`).run();
    },
  },
  {
    name: '004-register-configuration',
    up(db) {
      addColumn(db, 'record_types', 'title_field_key', 'TEXT');
      addColumn(db, 'record_types', 'status_field_key', 'TEXT');
      addColumn(db, 'record_types', 'config', "TEXT NOT NULL DEFAULT '{}'");
      addColumn(db, 'record_types', 'approval_chain', 'TEXT');
      addColumn(db, 'record_types', 'archived', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    name: '005-record-history-relations-and-search',
    up(db) {
      addColumn(db, 'records', 'title', 'TEXT');
      addColumn(db, 'records', 'status', 'TEXT');
      addColumn(db, 'records', 'search_text', "TEXT NOT NULL DEFAULT ''");
      addColumn(db, 'records', 'version', 'INTEGER NOT NULL DEFAULT 1');
      addColumn(db, 'records', 'deleted_at', 'TEXT');
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_records_page ON records(record_type_id,deleted_at,id DESC);
        CREATE INDEX IF NOT EXISTS idx_records_department ON records(department_id,record_type_id,deleted_at);
        CREATE TABLE IF NOT EXISTS record_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          record_id INTEGER NOT NULL REFERENCES records(id),
          user_id INTEGER REFERENCES users(id),
          type TEXT NOT NULL,
          changes TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_record_events_record ON record_events(record_id,id);
        CREATE TABLE IF NOT EXISTS record_links (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          from_record_id INTEGER NOT NULL REFERENCES records(id),
          to_record_id INTEGER NOT NULL REFERENCES records(id),
          field_key TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(from_record_id,to_record_id,field_key)
        );
        CREATE INDEX IF NOT EXISTS idx_record_links_to ON record_links(to_record_id,from_record_id);
        CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(record_id UNINDEXED,title,search_text);
      `);
      const rows = db.prepare('SELECT id,data FROM records').all();
      const update = db.prepare('UPDATE records SET search_text=? WHERE id=?');
      const addSearch = db.prepare('INSERT INTO records_fts (record_id,title,search_text) VALUES (?,?,?)');
      for (const row of rows) {
        const values = JSON.parse(row.data);
        const searchText = Object.values(values).flatMap((value) => Array.isArray(value) ? value : [value])
          .filter((value) => value !== null && value !== undefined)
          .map((value) => typeof value === 'object' ? JSON.stringify(value) : String(value))
          .join(' ');
        update.run(searchText, row.id);
        addSearch.run(row.id, '', searchText);
      }
    },
  },
  {
    name: '006-configuration-snapshots',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS schema_versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope TEXT NOT NULL,
          department_id INTEGER NOT NULL REFERENCES departments(id),
          record_type_id INTEGER REFERENCES record_types(id),
          snapshot TEXT NOT NULL,
          changed_by INTEGER REFERENCES users(id),
          created_at TEXT NOT NULL,
          note TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_schema_versions_scope
          ON schema_versions(department_id,scope,record_type_id,id DESC);
      `);
    },
  },
  {
    name: '007-rules-and-rule-runs',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS rules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          department_id INTEGER NOT NULL REFERENCES departments(id),
          record_type_id INTEGER REFERENCES record_types(id),
          name TEXT NOT NULL,
          trigger TEXT NOT NULL,
          conditions TEXT NOT NULL DEFAULT '{}',
          actions TEXT NOT NULL DEFAULT '[]',
          active INTEGER NOT NULL DEFAULT 1,
          last_run_at TEXT,
          created_by INTEGER REFERENCES users(id),
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rules_schedule ON rules(active,trigger,department_id);
        CREATE TABLE IF NOT EXISTS rule_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rule_id INTEGER NOT NULL REFERENCES rules(id),
          record_id INTEGER REFERENCES records(id),
          run_key TEXT NOT NULL,
          status TEXT NOT NULL,
          detail TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(rule_id,run_key)
        );
        CREATE INDEX IF NOT EXISTS idx_rule_runs_rule ON rule_runs(rule_id,created_at DESC);
      `);
    },
  },
  {
    name: '008-saved-register-views',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS saved_views (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          department_id INTEGER NOT NULL REFERENCES departments(id),
          record_type_id INTEGER NOT NULL REFERENCES record_types(id),
          owner_id INTEGER REFERENCES users(id),
          name TEXT NOT NULL,
          config TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_saved_views_owner ON saved_views(department_id,record_type_id,owner_id);
      `);
    },
  },
  {
    name: '009-employee-expiry-alerts',
    up(db) {
      addColumn(db, 'users', 'supervisor_id', 'INTEGER REFERENCES users(id)');
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_users_supervisor ON users(supervisor_id);
        CREATE TABLE IF NOT EXISTS employee_expiry_alerts (
          employee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          field_id INTEGER NOT NULL REFERENCES field_defs(id) ON DELETE CASCADE,
          expiry_date TEXT NOT NULL,
          threshold_days INTEGER NOT NULL CHECK (threshold_days >= 0),
          notified_at TEXT NOT NULL,
          PRIMARY KEY (employee_id,field_id,expiry_date,threshold_days)
        );
        CREATE INDEX IF NOT EXISTS idx_employee_expiry_field ON employee_expiry_alerts(field_id,expiry_date);
      `);
    },
  },
  {
    name: '010-offline-chat-sync',
    up(db) {
      addColumn(db, 'messages', 'client_id', 'TEXT');
      addColumn(db, 'messages', 'client_created_at', 'TEXT');
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_identity
          ON messages(channel_id,user_id,client_id) WHERE client_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS channel_read_cursors (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          last_read_message_id INTEGER NOT NULL REFERENCES messages(id),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id,channel_id)
        );
      `);
    },
  },
  {
    name: '011-chat-attachments',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS chat_attachment_quotas (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          bytes_used INTEGER NOT NULL DEFAULT 0 CHECK (bytes_used >= 0)
        );
        CREATE TABLE IF NOT EXISTS chat_attachments (
          id TEXT PRIMARY KEY,
          message_id INTEGER REFERENCES messages(id),
          channel_id INTEGER NOT NULL REFERENCES channels(id),
          uploader_id INTEGER NOT NULL REFERENCES users(id),
          storage_key TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL CHECK (kind IN ('image','pdf')),
          mime TEXT NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp','application/pdf')),
          size INTEGER NOT NULL CHECK (size > 0),
          sha256 TEXT NOT NULL,
          scan_status TEXT NOT NULL CHECK (scan_status IN ('pending','clean','infected','error')),
          created_at TEXT NOT NULL,
          deleted_at TEXT,
          original_name TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_attachments_channel_message
          ON chat_attachments(channel_id,message_id,scan_status,deleted_at);
        CREATE INDEX IF NOT EXISTS idx_chat_attachments_uploader
          ON chat_attachments(uploader_id,deleted_at,scan_status);
      `);
    },
  },
  {
    name: '012-department-module-flags',
    up(db) {
      addColumn(db, 'departments', 'modules', 'TEXT');
      db.prepare('UPDATE departments SET modules=? WHERE code=? AND modules IS NULL')
        .run(JSON.stringify({ camera_wall: true, telephone_exchange: true }), 'SSR');
      db.prepare('UPDATE departments SET modules=? WHERE code=? AND modules IS NULL')
        .run(JSON.stringify({ fleet_gps: true }), 'VEH');
    },
  },
  {
    name: '013-voice-note-storage-key',
    up(db) {
      addColumn(db, 'messages', 'voice_storage_key', 'TEXT');
    },
  },
  {
    name: '014-custom-field-files',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS custom_field_files (
          id TEXT PRIMARY KEY,
          department_id INTEGER NOT NULL REFERENCES departments(id),
          field_id INTEGER NOT NULL REFERENCES field_defs(id),
          scope TEXT NOT NULL CHECK (scope IN ('task','record','employee')),
          entity_id INTEGER,
          storage_key TEXT NOT NULL UNIQUE,
          original_name TEXT NOT NULL,
          mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp','application/pdf')),
          byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size < 3145728),
          sha256 TEXT NOT NULL,
          created_by INTEGER NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_custom_field_files_entity
          ON custom_field_files(scope,department_id,entity_id,field_id);
        CREATE INDEX IF NOT EXISTS idx_custom_field_files_creator
          ON custom_field_files(created_by,created_at);
      `);
    },
  },
  {
    name: '015-offline-login-policy',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS offline_login_devices (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
          created_at TEXT NOT NULL,
          last_seen_at TEXT,
          revoked_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_offline_login_devices_one_active
          ON offline_login_devices(user_id) WHERE revoked_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_offline_login_devices_user_created
          ON offline_login_devices(user_id,created_at);
        CREATE TABLE IF NOT EXISTS offline_login_policy (
          id INTEGER PRIMARY KEY CHECK (id=1),
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
          max_age_days INTEGER NOT NULL DEFAULT 7 CHECK (max_age_days BETWEEN 1 AND 7),
          updated_by INTEGER REFERENCES users(id),
          updated_at TEXT
        );
        INSERT OR IGNORE INTO offline_login_policy (id,enabled,max_age_days)
          VALUES (1,0,7);
      `);
      addColumn(db, 'auth_sessions', 'device_id', 'TEXT REFERENCES offline_login_devices(id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_auth_sessions_device ON auth_sessions(device_id)');
    },
  },
  {
    name: '016-biometric-attendance',
    up(db) {
      if (db.pragma('table_info(attendance)').length) {
        addColumn(db, 'attendance', 'clock_in_source', "TEXT NOT NULL DEFAULT 'manual' CHECK (clock_in_source IN ('manual','biometric'))");
        addColumn(db, 'attendance', 'clock_out_source', "TEXT CHECK (clock_out_source IN ('manual','biometric'))");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS biometric_devices (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
          token_hash TEXT NOT NULL UNIQUE,
          created_by INTEGER NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL,
          revoked_at TEXT
        );
        CREATE TABLE IF NOT EXISTS biometric_employee_mappings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          device_id INTEGER NOT NULL REFERENCES biometric_devices(id),
          external_employee_id TEXT NOT NULL CHECK (length(trim(external_employee_id)) BETWEEN 1 AND 120),
          user_id INTEGER NOT NULL REFERENCES users(id),
          created_by INTEGER NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL,
          revoked_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_biometric_mapping_external_active
          ON biometric_employee_mappings(device_id,external_employee_id) WHERE revoked_at IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_biometric_mapping_user_active
          ON biometric_employee_mappings(device_id,user_id) WHERE revoked_at IS NULL;
        CREATE TABLE IF NOT EXISTS biometric_event_receipts (
          device_id INTEGER NOT NULL REFERENCES biometric_devices(id),
          raw_id TEXT NOT NULL CHECK (length(trim(raw_id)) BETWEEN 1 AND 120),
          payload_hash TEXT NOT NULL,
          attendance_id INTEGER REFERENCES attendance(id),
          response TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY(device_id,raw_id)
        );
        CREATE INDEX IF NOT EXISTS idx_biometric_devices_active ON biometric_devices(revoked_at,id);
      `);
    },
  },
  {
    name: '017-notification-adapter',
    up(db) {
      const seededAt = new Date().toISOString();
      db.exec(`
        CREATE TABLE IF NOT EXISTS notification_settings (
          id INTEGER PRIMARY KEY CHECK (id=1),
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
          updated_by INTEGER REFERENCES users(id),
          updated_at TEXT
        );
        INSERT OR IGNORE INTO notification_settings (id,enabled) VALUES (1,0);

        CREATE TABLE IF NOT EXISTS notification_templates (
          template_key TEXT NOT NULL,
          language TEXT NOT NULL CHECK (language IN ('en','ur')),
          version INTEGER NOT NULL CHECK (version > 0),
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0,1)),
          updated_by INTEGER REFERENCES users(id),
          updated_at TEXT NOT NULL,
          PRIMARY KEY(template_key,language,version)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_templates_current
          ON notification_templates(template_key,language) WHERE is_current=1;
        INSERT OR IGNORE INTO notification_templates
          (template_key,language,version,title,body,is_current,updated_at)
          VALUES
          ('test_notice','en',1,'Test notice','This is a synthetic test notice for {{first_name}}.',1,'${seededAt}'),
          ('test_notice','ur',1,'آزمائشی اطلاع','یہ {{first_name}} کے لیے ایک مصنوعی آزمائشی اطلاع ہے۔',1,'${seededAt}');

        CREATE TABLE IF NOT EXISTS notification_consents (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id),
          channel TEXT NOT NULL CHECK (channel IN ('sms','whatsapp')),
          contact TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('opted_in','opted_out')),
          recorded_by INTEGER NOT NULL REFERENCES users(id),
          consent_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(user_id,channel,contact)
        );
        CREATE INDEX IF NOT EXISTS idx_notification_consents_user
          ON notification_consents(user_id,channel,status,updated_at);

        CREATE TABLE IF NOT EXISTS notification_outbox (
          id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          recipient_id INTEGER NOT NULL REFERENCES users(id),
          channel TEXT NOT NULL CHECK (channel IN ('sms','whatsapp')),
          consent_id INTEGER NOT NULL REFERENCES notification_consents(id),
          template_key TEXT NOT NULL,
          language TEXT NOT NULL CHECK (language IN ('en','ur')),
          template_version INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued','processing','retry','delivered','dead')),
          attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
          next_attempt_at TEXT,
          last_error_code TEXT,
          created_by INTEGER NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          delivered_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_notification_outbox_due
          ON notification_outbox(status,next_attempt_at,created_at);
        CREATE INDEX IF NOT EXISTS idx_notification_outbox_recipient
          ON notification_outbox(recipient_id,created_at);

        CREATE TABLE IF NOT EXISTS notification_rate_limits (
          window_key TEXT PRIMARY KEY,
          count INTEGER NOT NULL CHECK (count >= 0),
          updated_at TEXT NOT NULL
        );
      `);
    },
  },
];

function run(db, file) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    applied_at TEXT NOT NULL
  )`);
  const applied = db.prepare('SELECT name FROM schema_migrations WHERE name=?');
  const mark = db.prepare('INSERT INTO schema_migrations (name,applied_at) VALUES (?,?)');
  for (const migration of migrations) {
    if (applied.get(migration.name)) continue;
    if (migration.backup) backupBeforeRebuild(db, file, migration.name);
    db.exec('BEGIN IMMEDIATE');
    try {
      migration.up(db);
      mark.run(migration.name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

module.exports = { run };
