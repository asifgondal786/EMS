const fs = require('fs');
const path = require('path');

const envFile = path.resolve(__dirname, '..', '.env');

function loadEnv(file = envFile, target = process.env) {
  if (target.ECMS_SKIP_ENV_FILE === '1') return;
  let source;
  try { source = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }

  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || Object.prototype.hasOwnProperty.call(target, match[1])) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    target[match[1]] = value;
  }
}

loadEnv();

function assertConfig(env = process.env) {
  const secret = String(env.JWT_SECRET || '').trim();
  const placeholders = new Set(['change-me-in-production', 'put-a-long-random-string-here']);
  if (env.NODE_ENV === 'production' && (secret.length < 32 || placeholders.has(secret))) {
    throw new Error('JWT_SECRET must be set to a unique value of at least 32 characters before starting in production.');
  }
}

module.exports = { loadEnv, assertConfig };