const FUNCTIONS = new Set([
  'IF', 'AND', 'OR', 'NOT', 'SUM', 'ROUND', 'MIN', 'MAX', 'ABS', 'CONCAT',
  'TODAY', 'NOW', 'DAYS_BETWEEN', 'HOURS_BETWEEN',
]);

function tokenize(source) {
  const text = String(source || '');
  const pattern = /\s*(?:(\d+(?:\.\d+)?(?:e[+-]?\d+)?)|("(?:\\.|[^"\\])*")|([A-Za-z_][A-Za-z0-9_.]*)|(<=|>=|==|!=|[()+\-*/%,<>=]))/iy;
  const tokens = [];
  let offset = 0;
  while (offset < text.length) {
    pattern.lastIndex = offset;
    const match = pattern.exec(text);
    if (!match) throw new Error(`Unexpected formula character at position ${offset + 1}`);
    offset = pattern.lastIndex;
    if (match[1]) tokens.push({ type: 'number', value: Number(match[1]) });
    else if (match[2]) tokens.push({ type: 'string', value: JSON.parse(match[2]) });
    else if (match[3]) tokens.push({ type: 'identifier', value: match[3] });
    else tokens.push({ type: 'operator', value: match[4] });
  }
  tokens.push({ type: 'eof' });
  return tokens;
}

function parseFormula(source) {
  const tokens = tokenize(source);
  let position = 0;
  const peek = () => tokens[position];
  const take = () => tokens[position++];
  const matchOperator = (...values) => peek().type === 'operator' && values.includes(peek().value);
  const matchKeyword = (...values) => peek().type === 'identifier' && values.includes(peek().value.toUpperCase());
  const expectOperator = (value) => {
    if (!matchOperator(value)) throw new Error(`Expected "${value}" in formula`);
    take();
  };

  function parseOr() {
    let node = parseAnd();
    while (matchKeyword('OR') || matchOperator('||')) {
      const op = matchKeyword('OR') ? take().value.toUpperCase() : take().value;
      node = { type: 'binary', op, left: node, right: parseAnd() };
    }
    return node;
  }
  function parseAnd() {
    let node = parseCompare();
    while (matchKeyword('AND') || matchOperator('&&')) {
      const op = matchKeyword('AND') ? take().value.toUpperCase() : take().value;
      node = { type: 'binary', op, left: node, right: parseCompare() };
    }
    return node;
  }
  function parseCompare() {
    let node = parseAdd();
    while (matchOperator('=', '==', '!=', '>', '>=', '<', '<=')) {
      const op = take().value;
      node = { type: 'binary', op, left: node, right: parseAdd() };
    }
    return node;
  }
  function parseAdd() {
    let node = parseMultiply();
    while (matchOperator('+', '-')) {
      const op = take().value;
      node = { type: 'binary', op, left: node, right: parseMultiply() };
    }
    return node;
  }
  function parseMultiply() {
    let node = parseUnary();
    while (matchOperator('*', '/')) {
      const op = take().value;
      node = { type: 'binary', op, left: node, right: parseUnary() };
    }
    return node;
  }
  function parseUnary() {
    if (matchOperator('+', '-') || matchKeyword('NOT')) {
      const token = take();
      return { type: 'unary', op: token.type === 'identifier' ? token.value.toUpperCase() : token.value, value: parseUnary() };
    }
    return parsePrimary();
  }
  function parsePrimary() {
    const token = take();
    if (token.type === 'number' || token.type === 'string') return { type: token.type, value: token.value };
    if (token.type === 'operator' && token.value === '(') {
      const node = parseOr();
      expectOperator(')');
      return node;
    }
    if (token.type === 'identifier') {
      const upper = token.value.toUpperCase();
      if (upper === 'TRUE' || upper === 'FALSE') return { type: 'boolean', value: upper === 'TRUE' };
      if (peek().type === 'operator' && peek().value === '(') {
        if (!FUNCTIONS.has(upper)) throw new Error(`Unknown formula function: ${token.value}`);
        take();
        const args = [];
        if (!(peek().type === 'operator' && peek().value === ')')) {
          do {
            args.push(parseOr());
            if (!(peek().type === 'operator' && peek().value === ',')) break;
            take();
          } while (true);
        }
        expectOperator(')');
        return { type: 'call', name: upper, args };
      }
      return { type: 'reference', key: token.value };
    }
    throw new Error('Expected a number, string, field or function in formula');
  }

  const ast = parseOr();
  if (peek().type !== 'eof') throw new Error('Unexpected trailing content in formula');
  return ast;
}

function collectReferences(node, found = new Set()) {
  if (node.type === 'reference') found.add(node.key);
  if (node.left) collectReferences(node.left, found);
  if (node.right) collectReferences(node.right, found);
  if (node.value && typeof node.value === 'object') collectReferences(node.value, found);
  if (node.args) node.args.forEach((arg) => collectReferences(arg, found));
  return found;
}

function number(value) {
  const result = Number(value);
  if (!Number.isFinite(result)) throw new Error('Formula expected a finite number');
  return result;
}

function resolveReference(key, values, context) {
  const parts = key.split('.');
  let value = parts[0] in values ? values[parts[0]] : context[parts[0]];
  for (const part of parts.slice(1)) {
    if (!value || typeof value !== 'object' || !(part in value)) throw new Error(`Unknown formula reference: ${key}`);
    value = value[part];
  }
  if (value === undefined) throw new Error(`Unknown formula reference: ${key}`);
  return value;
}

function evaluate(node, values = {}, context = {}) {
  if (node.type === 'number' || node.type === 'string' || node.type === 'boolean') return node.value;
  if (node.type === 'reference') return resolveReference(node.key, values, context);
  if (node.type === 'unary') {
    const value = evaluate(node.value, values, context);
    if (node.op === '-') return -number(value);
    if (node.op === '+') return number(value);
    return !Boolean(value);
  }
  if (node.type === 'binary') {
    const left = evaluate(node.left, values, context);
    if (node.op === 'AND' || node.op === '&&') return Boolean(left) && Boolean(evaluate(node.right, values, context));
    if (node.op === 'OR' || node.op === '||') return Boolean(left) || Boolean(evaluate(node.right, values, context));
    const right = evaluate(node.right, values, context);
    switch (node.op) {
      case '+': return number(left) + number(right);
      case '-': return number(left) - number(right);
      case '*': return number(left) * number(right);
      case '/':
        if (number(right) === 0) throw new Error('Formula cannot divide by zero');
        return number(left) / number(right);
      case '=': case '==': return left === right || (left !== '' && right !== '' && Number(left) === Number(right));
      case '!=': return !(left === right || (left !== '' && right !== '' && Number(left) === Number(right)));
      case '>': return left > right;
      case '>=': return left >= right;
      case '<': return left < right;
      case '<=': return left <= right;
      default: throw new Error(`Unsupported formula operator: ${node.op}`);
    }
  }
  if (node.type === 'call') {
    const arg = (index) => node.args[index] === undefined ? undefined : evaluate(node.args[index], values, context);
    const args = () => node.args.map((item) => evaluate(item, values, context));
    switch (node.name) {
      case 'IF':
        if (node.args.length !== 3) throw new Error('IF needs 3 arguments');
        return Boolean(arg(0)) ? arg(1) : arg(2);
      case 'AND': return args().every(Boolean);
      case 'OR': return args().some(Boolean);
      case 'NOT':
        if (node.args.length !== 1) throw new Error('NOT needs 1 argument');
        return !Boolean(arg(0));
      case 'SUM': return args().reduce((total, value) => total + number(value), 0);
      case 'ROUND': {
        if (node.args.length < 1 || node.args.length > 2) throw new Error('ROUND needs 1 or 2 arguments');
        const decimals = node.args.length === 2 ? number(arg(1)) : 0;
        if (!Number.isInteger(decimals) || decimals < 0 || decimals > 8) throw new Error('ROUND decimals must be between 0 and 8');
        const factor = 10 ** decimals;
        return Math.round(number(arg(0)) * factor) / factor;
      }
      case 'MIN': return Math.min(...args().map(number));
      case 'MAX': return Math.max(...args().map(number));
      case 'ABS':
        if (node.args.length !== 1) throw new Error('ABS needs 1 argument');
        return Math.abs(number(arg(0)));
      case 'CONCAT': return args().map((value) => value === null || value === undefined ? '' : String(value)).join('');
      case 'TODAY':
        if (node.args.length) throw new Error('TODAY takes no arguments');
        return new Date().toISOString().slice(0, 10);
      case 'NOW':
        if (node.args.length) throw new Error('NOW takes no arguments');
        return new Date().toISOString();
      case 'DAYS_BETWEEN': case 'HOURS_BETWEEN': {
        if (node.args.length !== 2) throw new Error(`${node.name} needs 2 arguments`);
        const start = Date.parse(arg(0)); const end = Date.parse(arg(1));
        if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error(`${node.name} needs valid dates`);
        return (end - start) / (node.name === 'DAYS_BETWEEN' ? 86400000 : 3600000);
      }
      default: throw new Error(`Unsupported formula function: ${node.name}`);
    }
  }
  throw new Error('Invalid formula expression');
}

function validateFormulaDefinitions(defs) {
  const byKey = new Map(defs.map((definition) => [definition.key, definition]));
  const formulas = new Map();
  for (const definition of defs) {
    if (!definition.formula) continue;
    const ast = parseFormula(definition.formula);
    for (const reference of collectReferences(ast)) {
      const root = reference.split('.')[0];
      if (!byKey.has(root)) throw new Error(`Unknown formula field: ${reference}`);
      if (reference.includes('.') && !['lookup_record', 'lookup_user', 'lookup_trade'].includes(byKey.get(root).type)) {
        throw new Error(`Formula relation is not a lookup field: ${root}`);
      }
    }
    formulas.set(definition.key, ast);
  }

  const visiting = new Set(); const visited = new Set();
  function visit(key) {
    if (visiting.has(key)) throw new Error(`Formula cycle detected at ${key}`);
    if (visited.has(key) || !formulas.has(key)) return;
    visiting.add(key);
    for (const reference of collectReferences(formulas.get(key))) {
      if (!reference.includes('.') && formulas.has(reference)) visit(reference);
    }
    visiting.delete(key);
    visited.add(key);
  }
  formulas.forEach((_ast, key) => visit(key));
  return formulas;
}

function calculateFields(defs, values, context = {}) {
  const formulas = validateFormulaDefinitions(defs);
  const result = { ...values };
  const visiting = new Set();
  function calculate(key) {
    if (visiting.has(key)) throw new Error(`Formula cycle detected at ${key}`);
    const ast = formulas.get(key);
    if (!ast) return result[key];
    visiting.add(key);
    for (const reference of collectReferences(ast)) {
      const root = reference.split('.')[0];
      if (!reference.includes('.') && formulas.has(root)) calculate(root);
    }
    result[key] = evaluate(ast, result, context);
    visiting.delete(key);
    return result[key];
  }
  formulas.forEach((_ast, key) => calculate(key));
  return result;
}

module.exports = { parseFormula, collectReferences, evaluate, validateFormulaDefinitions, calculateFields };
