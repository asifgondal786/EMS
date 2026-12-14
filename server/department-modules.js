const { db } = require('./db');

const BUILTIN_DEPARTMENT_CODES = new Set(['CLER', 'ACC', 'VEH', 'SUP', 'SEC', 'ADM', 'TECH', 'SSR']);
const MODULES = [
  { key: 'camera_wall', codes: null, defaultCodes: ['SSR'], custom: true },
  { key: 'telephone_exchange', codes: ['SSR'] },
  { key: 'fleet_gps', codes: ['VEH'], custom: true },
  { key: 'security', codes: ['SEC'], custom: true },
  { key: 'supply', codes: ['SUP'], custom: true },
  { key: 'technical', codes: ['TECH'], custom: true },
  { key: 'clerical', codes: ['CLER'], custom: true },
  { key: 'accounts', codes: ['ACC'], custom: true },
];
const MODULE_KEYS = new Set(MODULES.map((module) => module.key));

function moduleSupportsDepartment(department, key) {
  const module = MODULES.find((item) => item.key === key);
  if (!module || !department) return false;
  const code = String(department.code || '').trim().toUpperCase();
  return (!module.codes || module.codes.includes(code))
    || (module.custom && !BUILTIN_DEPARTMENT_CODES.has(code));
}

function moduleSettingsForDepartment(department) {
  let stored = null;
  if (department.modules !== null && department.modules !== undefined && department.modules !== '') {
    stored = typeof department.modules === 'string' ? JSON.parse(department.modules) : department.modules;
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      throw new Error(`Invalid module settings for department ${department.id}`);
    }
    for (const [key, enabled] of Object.entries(stored)) {
      if (!MODULE_KEYS.has(key) || typeof enabled !== 'boolean') {
        throw new Error(`Invalid module setting "${key}" for department ${department.id}`);
      }
    }
  }
  return Object.fromEntries(MODULES.map(({ key, codes, defaultCodes }) => {
    const compatible = moduleSupportsDepartment(department, key);
    const defaults = defaultCodes || codes;
    const enabled = stored
      ? stored[key] === true
      : Boolean(defaults && defaults.includes(department.code));
    return [key, compatible && enabled];
  }));
}

async function departmentHasModule(departmentId, key) {
  if (!MODULE_KEYS.has(key)) return false;
  const department = await db.prepare(
    'SELECT id, code, active, modules FROM departments WHERE id=?',
  ).get(departmentId);
  return Boolean(department && Number(department.active) === 1
    && moduleSettingsForDepartment(department)[key]);
}

async function departmentForModule({ key, requestedDepartmentId, userDepartmentId, fallbackCode }) {
  const enabledDepartment = async (id) => {
    if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) return null;
    const department = await db.prepare('SELECT id, code, name, active, modules FROM departments WHERE id=?').get(Number(id));
    return department && Number(department.active) === 1 && await departmentHasModule(department.id, key)
      ? department : null;
  };
  if (requestedDepartmentId !== undefined && requestedDepartmentId !== null && requestedDepartmentId !== '') {
    return enabledDepartment(requestedDepartmentId);
  }
  const ownDepartment = await enabledDepartment(userDepartmentId);
  if (ownDepartment) return ownDepartment;
  if (!fallbackCode) return null;
  const fallback = await db.prepare('SELECT id, code, name, active, modules FROM departments WHERE code=? AND active=1 ORDER BY id LIMIT 1')
    .get(fallbackCode);
  return fallback && await departmentHasModule(fallback.id, key) ? fallback : null;
}

module.exports = {
  MODULES,
  MODULE_KEYS,
  moduleSupportsDepartment,
  moduleSettingsForDepartment,
  departmentHasModule,
  departmentForModule,
};
