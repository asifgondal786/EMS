// Create the first EMS owner on a provisioned, empty Supabase database.
require('./config');
const bcrypt = require('bcryptjs');
const { db, now, dialect } = require('./db');

async function provision() {
  if (dialect !== 'postgres') throw new Error('Set the Supabase PostgreSQL connection before provisioning the EMS owner.');
  const username = String(process.env.EMS_OWNER_USERNAME || '').trim().toLowerCase();
  const fullName = String(process.env.EMS_OWNER_NAME || '').trim();
  const password = String(process.env.EMS_OWNER_PASSWORD || '');
  if (!username || username.length > 80) throw new Error('EMS_OWNER_USERNAME is required and must be 80 characters or fewer.');
  if (!fullName || fullName.length > 120) throw new Error('EMS_OWNER_NAME is required and must be 120 characters or fewer.');
  if (password.length < 12 || password.length > 128) throw new Error('EMS_OWNER_PASSWORD must be 12 to 128 characters.');
  const exists = await db.prepare('SELECT id FROM users WHERE role=? LIMIT 1').get('owner');
  if (exists) throw new Error('An owner already exists; refusing to create another bootstrap account.');
  const result = await db.prepare('INSERT INTO users (username,password_hash,full_name,role,active,must_change_password,created_at) VALUES (?,?,?,?,1,0,?)')
    .run(username, bcrypt.hashSync(password, 10), fullName, 'owner', now());
  console.log(`EMS owner provisioned (user id ${result.lastInsertRowid}).`);
}

provision().catch((error) => {
  console.error(`Owner provisioning failed: ${error.message}`);
  process.exitCode = 1;
}).finally(async () => {
  if (db.close) await db.close();
});

