const fs = require('node:fs');
const path = require('node:path');

function connectionString() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const dbPassword = process.env.SUPABASE_DATABASE_PW;
  const host = process.env.SUPABASE_URI_HOST;
  const port = process.env.SUPABASE_URI_PORT || '5432';
  const database = process.env.SUPABASE_URI_DATABASE || 'postgres';
  const user = process.env.SUPABASE_URI_USER;
  if (dbPassword && host && user) {
    if (!/^[A-Za-z0-9.-]+$/.test(host) || !/^\d+$/.test(port)) throw new Error('Supabase database host or port is malformed.');
    return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(dbPassword)}@${host}:${port}/${encodeURIComponent(database)}`;
  }
  if (!dbPassword || !process.env.SUPABASE_URL) return null;
  const projectRef = new URL(process.env.SUPABASE_URL).hostname.split('.')[0];
  return `postgresql://postgres:${encodeURIComponent(dbPassword)}@db.${projectRef}.supabase.co:5432/postgres`;
}

function poolOptions(max = Number(process.env.PG_POOL_MAX || 10)) {
  const url = connectionString();
  if (!url) return null;
  // Remove URI SSL flags because pg can let sslmode=require override the ssl object.
  // TLS stays required and certificate verification stays enabled.
  const parsed = new URL(url);
  for (const key of ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert']) parsed.searchParams.delete(key);
  const bundledCa = path.join(__dirname, '..', 'supabase', 'prod-ca-2021.crt');
  const caFile = process.env.PGSSL_CA_FILE || (fs.existsSync(bundledCa) ? bundledCa : '');
  return {
    connectionString: parsed.toString(),
    ssl: { rejectUnauthorized: true, ...(caFile ? { ca: fs.readFileSync(caFile, 'utf8') } : {}) },
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  };
}

module.exports = { connectionString, poolOptions };
