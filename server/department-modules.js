const { db } = require('./db');

const MODULES = [
  { key: 'camera_wall', codes: null, defaultCodes: ['SSR'] },
  { key: 'telephone_exchange', codes: ['SSR'] },
  { key: 'fleet_gps', codes: ['VEH'] },
  { key: 'security', codes: ['SEC'] },
  { key: 'supply', codes: ['SUP'] },
  { key: 'technical', codes: ['TECH'] },
  { key: 'clerical', codes: ['CLER'] },
  { key: 'accounts', codes: ['ACC'] },
];
const MODULE_KEYS = new Set(MODULES.map((module) => module.key));

function moduleSupportsDepartment(department, key) {
  const module = MODULES.find((item) => item.key === key);
  return Boolean(module && (!module.codes || module.codes.includes(department.code)));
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
    const compatible = !codes || codes.includes(department.code);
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

module.exports = {
  MODULES,
  MODULE_KEYS,
  moduleSupportsDepartment,
  moduleSettingsForDepartment,
  departmentHasModule,
};
