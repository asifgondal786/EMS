'use strict';

function createRouteGeneration() {
  let generation = 0;
  return {
    next() { generation += 1; return generation; },
    isCurrent(value) { return value === generation; },
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { createRouteGeneration };
if (typeof window !== 'undefined') window.createRouteGeneration = createRouteGeneration;
