'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const walk = require('../');

function block(...nodes) {
  return {type: 'Block', nodes};
}
function text(val) {
  return {type: 'Text', val};
}

test('alias paths validate descendant depth independently of edge order', () => {
  for (const reverse of [false, true]) {
    const shared = block(text('leaf'));
    const children = [shared, block(shared)];
    const ast = block(...(reverse ? children.reverse() : children));
    const depthFailure = (err) =>
      err.code === 'INVALID_AST' && err.kind === 'depth';
    assert.throws(() => walk.validate(ast, {maxDepth: 2}), depthFailure);
    let calls = 0;
    assert.throws(
      () =>
        walk(
          ast,
          () => {
            calls++;
          },
          {aliasMode: 'per-edge', maxDepth: 2},
        ),
      depthFailure,
    );
    assert.equal(calls, 0);
    assert.equal(walk.validate(ast, {maxDepth: 3}), ast);
    assert.equal(
      walk(
        ast,
        () => {
          calls++;
        },
        {aliasMode: 'per-edge', maxDepth: 3},
      ),
      ast,
    );
    assert.equal(calls, 6);
  }
});
