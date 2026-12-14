'use strict';

const isProduction = () => process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
const adapterName = () => !isProduction() && process.env.ECMS_BIOMETRIC_ADAPTER === 'mock' ? 'mock' : 'off';

const mockAdapter = Object.freeze({
  name: 'mock',
  normalizeEvent(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw Object.assign(new Error('Event must be an object'), { status: 400 });
    }
    const allowed = new Set(['synthetic', 'raw_id', 'employee_ref', 'action']);
    if (Object.keys(body).some((key) => !allowed.has(key))) {
      throw Object.assign(new Error('Mock events accept synthetic attendance fields only'), { status: 400 });
    }
    if (body.synthetic !== true) {
      throw Object.assign(new Error('Mock events must be marked synthetic'), { status: 400 });
    }
    const rawId = typeof body.raw_id === 'string' ? body.raw_id.trim() : '';
    const employeeRef = typeof body.employee_ref === 'string' ? body.employee_ref.trim() : '';
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
    if (!rawId || rawId.length > 120 || !employeeRef || employeeRef.length > 120) {
      throw Object.assign(new Error('raw_id and employee_ref must contain 1 to 120 characters'), { status: 400 });
    }
    if (!['in', 'out'].includes(action)) {
      throw Object.assign(new Error('action must be in or out'), { status: 400 });
    }
    return { raw_id: rawId, employee_ref: employeeRef, action };
  },
});

function getAdapter() {
  return adapterName() === 'mock' ? mockAdapter : null;
}

module.exports = { adapterName, getAdapter };
