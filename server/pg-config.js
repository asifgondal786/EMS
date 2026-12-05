const fs = require('node:fs');

function connectionString() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const dbPassword = process.env.SUPABASE_DATABASE_PW;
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
  const caFile = process.env.PGSSL_CA_FILE;
  return {
    connectionString: parsed.toString(),
    ssl: { rejectUnauthorized: true, ...(caFile ? { ca: fs.readFileSync(caFile, 'utf8') } : {}) },
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  };
}

module.exports = { connectionString, poolOptions };
