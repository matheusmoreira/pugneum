'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const applyFilters = require('../');
const walk = require('pugneum-walker');
const {createCompilationContext} = require('pugneum-error');

test('generated and serialized filter context work stays linear with depth', () => {
  const {parseSource} = require('./helpers');
  const render = require('pugneum-renderer');
  for (const source of [':generated', ':outer:generated']) {
    const measurements = [];
    for (const depth of [4, 16, 64]) {
      const compilationContext = createCompilationContext();
      const branch = 'div: '.repeat(depth - 1) + 'div';
      const generated = Array(256 / depth)
        .fill(branch)
        .join('\n');
      let shiftedSlots = 0;
      const unshift = Array.prototype.unshift;
      Array.prototype.unshift = function (...values) {
        if (values[0]?.filename?.startsWith('<filter generated output'))
          shiftedSlots += this.length;
        return Reflect.apply(unshift, this, values);
      };
      let output;
      try {
        output = applyFilters(
          parseSource(source),
          {
            generated: {type: 'pugneum', filter: () => generated},
            outer: {type: 'html', filter: (input) => input},
          },
          {compilationContext},
        );
      } finally {
        Array.prototype.unshift = unshift;
      }
      const {astNodes} = compilationContext.snapshot().used;
      assert.ok(astNodes >= 512);
      measurements.push(astNodes);
      assert.equal(shiftedSlots, 0);
      const html = '<div>'.repeat(depth) + '</div>'.repeat(depth);
      assert.equal(render(output), html.repeat(256 / depth));
    }
    assert.ok(
      Math.max(...measurements) <= Math.min(...measurements) * 1.1,
      source + ': ' + measurements.join(', '),
    );
  }
});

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

test('sibling generated filters use the active mixin context without copying its ancestry', () => {
  const {parseSource} = require('./helpers');
  for (const type of ['html', 'pugneum']) {
    for (const depth of [8, 32, 96]) {
      const count = type === 'html' ? 256 : 48;
      let calls = 0;
      let copied = 0;
      const layers = Array.from(
        {length: depth},
        (_, i) => ' '.repeat(i) + 'mixin layer' + i,
      );
      const siblings = Array(count).fill(' '.repeat(depth) + ':plain');
      const generated = [...layers, ...siblings].join('\n');
      const slice = Array.prototype.slice;
      Array.prototype.slice = function (...args) {
        if (this.length === depth && this.every((kind) => kind === 'def'))
          copied += this.length;
        return Reflect.apply(slice, this, args);
      };
      try {
        applyFilters(parseSource(':generate'), {
          generate: {type: 'pugneum', filter: () => generated},
          plain: {
            type,
            filter: () => {
              calls++;
              return 'p ok';
            },
          },
        });
      } finally {
        Array.prototype.slice = slice;
      }
      assert.equal(calls, count);
      assert.equal(copied, 0, type + ' at depth ' + depth);
    }
  }
});

test('plain filter input has one preflight and one postflight validation', () => {
  const root = {type: 'Block', nodes: [{type: 'Text', val: 'kept'}]};
  const compilationContext = createCompilationContext();
  const validate = walk.validate;
  let calls = 0;
  walk.validate = function (ast, options) {
    if (ast === root) calls++;
    return validate(ast, options);
  };
  try {
    assert.equal(applyFilters(root, {}, {compilationContext}), root);
  } finally {
    walk.validate = validate;
  }
  assert.equal(calls, 2);
  // Each schema pass charges the two nodes and their child array. The
  // preflight also records ownership; transformation visits each node once.
  assert.equal(compilationContext.snapshot().used.astNodes, 8);
  assert.equal(root.nodes[0].val, 'kept');
});
