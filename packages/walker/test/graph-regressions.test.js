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

test('read-only attachments fail explicitly on changes and permit no-op walks', () => {
  for (const clone of [false, true]) {
    for (const mode of ['final', 'revisit']) {
      for (const list of [false, true]) {
        for (const remove of list ? [false, true] : [false]) {
          const original = text('original');
          const root = list
            ? block(original)
            : {type: 'Tag', name: 'p', attrs: [], block: original};
          Object.freeze(root);
          let visitedReplacement = false;
          assert.throws(
            () =>
              walk(
                root,
                (node, replace) => {
                  if (node.val === 'original')
                    replace[mode](remove ? [] : text('new'));
                  if (node.val === 'new') visitedReplacement = true;
                },
                {clone},
              ),
            (err) => err.code === 'INVALID_AST' && err.kind === 'attachment',
          );
          assert.equal(visitedReplacement, mode === 'revisit' && !remove);
          assert.equal(list ? root.nodes[0] : root.block, original);
          const noOp = walk(root, null, {clone});
          assert.deepEqual(noOp, root);
          assert.ok(Object.isFrozen(noOp));
        }
      }
    }
  }
});

test('Filter bodies remain optional Blocks while Tag bodies may be scalar', () => {
  for (const mode of ['final', 'revisit']) {
    const body = block(text('content'));
    const filter = {type: 'Filter', name: 'text', attrs: [], block: body};
    assert.throws(
      () =>
        walk(filter, (node, replace) => {
          if (node === body) replace[mode](body.nodes[0]);
        }),
      /Block/,
    );
    assert.equal(filter.block, body);
    assert.throws(
      () => walk.validate({...filter, block: body.nodes[0]}),
      /Block/,
    );
  }
  const empty = {type: 'Filter', name: 'empty', attrs: []};
  assert.equal(walk(empty), empty);
  assert.equal(walk.validate(empty), empty);
  const scalar = text('scalar');
  const tag = {type: 'Tag', name: 'span', attrs: [], block: scalar};
  assert.equal(walk(tag), tag);
  assert.equal(tag.block, scalar);
});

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
