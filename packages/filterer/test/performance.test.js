'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const applyFilters = require('../');
test('ordinary filter traversal work depends on node count, not ancestry', () => {
  const measurements = [];
  for (const depth of [4, 16, 64]) {
    let typeReads = 0;
    let shiftedSlots = 0;
    const owned = new WeakSet();
    function node(type, properties) {
      const result = {
        ...properties,
        get type() {
          typeReads++;
          return type;
        },
      };
      owned.add(result);
      return result;
    }
    const branches = [];
    for (let i = 0; i < 512 / depth; i++) {
      let branch = node('Block', {nodes: []});
      for (let j = 0; j < depth; j++) {
        branch = node('Block', {
          nodes: [node('Tag', {name: 'section', attrs: [], block: branch})],
        });
      }
      // Keep the count fixed: the outer branch Block replaces the empty leaf.
      branches.push(...branch.nodes);
    }
    const root = node('Block', {nodes: branches});
    const unshift = Array.prototype.unshift;
    Array.prototype.unshift = function (...values) {
      if (owned.has(values[0])) shiftedSlots += this.length;
      return Reflect.apply(unshift, this, values);
    };
    try {
      assert.equal(applyFilters(root), root);
    } finally {
      Array.prototype.unshift = unshift;
    }
    assert.equal(shiftedSlots, 0);
    measurements.push(typeReads);
  }
  assert.ok(
    Math.max(...measurements) <= Math.min(...measurements) * 1.1,
    measurements.join(', '),
  );
});
