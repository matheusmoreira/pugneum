'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const walk = require('../');

const text = (val) => ({type: 'Text', val});
const block = (...nodes) => ({type: 'Block', nodes});
const tag = () => ({
  type: 'Tag',
  name: 'p',
  attrs: [{name: 'id', val: 'original'}],
  block: block(text('content')),
});
test('a controller can reorder and retain children from the outgoing subtree', () => {
  const ast = block(text('A'), text('B'), text('C'));
  const [a, b, c] = ast.nodes;
  const result = walk(ast, (node, replace) => {
    if (node === ast) replace.final({...node, nodes: [c, b]});
  });
  assert.deepEqual(result.nodes, [c, b]);
  assert.equal(result.nodes[0], c);
  assert.equal(result.nodes[1], b);
  assert.deepEqual(ast.nodes, [a, b, c]);
});

test(`removed subtrees may be edited before a later controller reinserts them`, () => {
  const removed = block(text('old'));
  const ast = block(removed, text('trigger'));
  let removedOnce = false;
  const result = walk(ast, (node, replace) => {
    if (node === removed && !removedOnce) {
      removedOnce = true;
      replace.final([]);
    } else if (node.val === 'trigger') {
      removed.nodes = [text('new')];
      replace.revisit(removed);
    }
  });
  assert.equal(result, ast);
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0], removed);
  assert.equal(removed.nodes[0].val, 'new');
});

test('value and metadata edits preserve node and collection identities', () => {
  const ast = tag();
  const attrs = ast.attrs;
  const attr = attrs[0];
  const nodes = ast.block.nodes;
  const result = walk(ast, (node) => {
    node.metadata = {visited: true};
    if (node === ast) {
      node.name = 'section';
      attr.val = 'changed';
    }
    if (node.type === 'Text') node.val = 'updated';
  });
  assert.equal(result, ast);
  assert.equal(ast.attrs, attrs);
  assert.equal(ast.attrs[0], attr);
  assert.equal(ast.block.nodes, nodes);
  assert.equal(nodes[0].val, 'updated');
  assert.equal(attr.val, 'changed');
});

test('a loader can attach an untraversed dependency', () => {
  const ast = {type: 'FileReference', path: 'child.pg'};
  const visited = [];
  walk(ast, (node) => {
    visited.push(node.type);
    if (node === ast) node.ast = block(text('loaded'));
  });
  assert.deepEqual(visited, ['FileReference']);
  assert.equal(ast.ast.nodes[0].val, 'loaded');
});

test('a rejected replacement leaves ownership unchanged for the next request', () => {
  for (const mode of ['final', 'revisit']) {
    const first = text('first');
    const second = text('second');
    const ast = block(first, second);
    const result = walk(ast, (node, replace) => {
      if (node !== first) return;
      assert.throws(() => replace[mode](block(second)), {
        code: 'INVALID_AST',
        kind: 'ownership',
      });
      replace[mode](text('valid'));
    });
    assert.deepEqual(result.nodes, [text('valid'), second]);
  }
});

test('replacement-heavy walks do not repeatedly scan the surrounding sibling list', () => {
  for (const mode of ['final', 'revisit']) {
    const counts = [];
    for (const size of [128, 512]) {
      let reads = 0;
      const nodes = Array.from({length: size}, (_, index) =>
        text('old ' + index),
      );
      nodes.forEach((node, index) => {
        Object.defineProperty(nodes, index, {
          configurable: true,
          enumerable: true,
          get() {
            reads++;
            return node;
          },
        });
      });
      const result = walk({type: 'Block', nodes}, (node, replace) => {
        if (node.val?.startsWith('old '))
          replace[mode](text(node.val.replace('old ', 'new ')));
      });
      assert.equal(result.nodes.length, size);
      assert.equal(result.nodes[size - 1].val, 'new ' + (size - 1));
      assert.ok(reads >= size, 'counter observed actual sibling reads');
      counts.push(reads);
    }
    assert.ok(counts[1] <= counts[0] * 4.05, JSON.stringify(counts));
  }
});
