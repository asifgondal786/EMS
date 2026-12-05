const fs = require('fs');
const path = require('path');
const { db, file } = require('./db');

async function run() {
  if (db.dialect === 'postgres') throw new Error('This backup command is SQLite-only. Use Supabase database backups for Postgres.');
  if (file === ':memory:') throw new Error('Cannot back up an in-memory database');
  const source = path.resolve(file);
  const directory = path.resolve(process.env.BACKUP_DIR || path.join(path.dirname(source), 'backups'));
  const keepDays = Number(process.env.BACKUP_KEEP_DAYS || 14);
  if (!Number.isInteger(keepDays) || keepDays < 1 || keepDays > 3650) throw new Error('BACKUP_KEEP_DAYS must be between 1 and 3650');

  fs.mkdirSync(directory, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const prefix = `${path.basename(source, path.extname(source))}-`;
  const destination = path.join(directory, `${prefix}${stamp}.db`);
  await db.backup(destination);

  const cutoff = Date.now() - keepDays * 86400000;
  for (const name of fs.readdirSync(directory)) {
    if (!name.startsWith(prefix) || !name.endsWith('.db')) continue;
    const candidate = path.join(directory, name);
    if (candidate === destination) continue;
    const stat = fs.statSync(candidate);
    if (stat.isFile() && stat.mtimeMs < cutoff) fs.unlinkSync(candidate);
  }
  console.log(`Database backup created: ${path.basename(destination)}`);
}

run().catch((error) => {
  console.error(`Database backup failed: ${error.message}`);
  process.exitCode = 1;
}).finally(() => {
  if (db.open) db.close();
});
