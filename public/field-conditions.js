(function (root) {
  function compare(left, right) {
    if (left === undefined || left === null || right === undefined || right === null) return NaN;
    const a = Number(left); const b = Number(right);
    if (Number.isFinite(a) && Number.isFinite(b)) return a - b;
    const dateA = Date.parse(left); const dateB = Date.parse(right);
    if (Number.isFinite(dateA) && Number.isFinite(dateB)) return dateA - dateB;
    return String(left).localeCompare(String(right));
  }

  function matches(condition, values) {
    if (!condition || typeof condition !== 'object') return true;
    if (Array.isArray(condition.all)) return condition.all.every((item) => matches(item, values));
    if (Array.isArray(condition.any)) return condition.any.some((item) => matches(item, values));
    const actual = values[condition.field]; const expected = condition.value;
    const same = actual === expected || String(actual ?? '') === String(expected ?? '');
    switch (condition.op) {
      case 'eq': return same;
      case 'ne': return !same;
      case 'in': return Array.isArray(expected) && expected.some((value) => String(value) === String(actual));
      case 'not_in': return Array.isArray(expected) && !expected.some((value) => String(value) === String(actual));
      case 'gt': return compare(actual, expected) > 0;
      case 'gte': return compare(actual, expected) >= 0;
      case 'lt': return compare(actual, expected) < 0;
      case 'lte': return compare(actual, expected) <= 0;
      case 'empty': return actual === undefined || actual === null || actual === '' || (Array.isArray(actual) && !actual.length);
      case 'not_empty': return !(actual === undefined || actual === null || actual === '' || (Array.isArray(actual) && !actual.length));
      case 'contains':
        return Array.isArray(actual) ? actual.some((value) => String(value).includes(String(expected || '')))
          : String(actual ?? '').includes(String(expected || ''));
      default: return false;
    }
  }

  const api = { matches };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ECMSFieldConditions = api;
})(globalThis);
