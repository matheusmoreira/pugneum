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

test('ancestor membership work does not grow with depth at a fixed node count', () => {
  const counts = [];
  for (const depth of [8, 32, 128]) {
    const ast = block();
    for (let i = 0; i < 4096 / depth; i++) {
      let node = text('leaf');
      for (let d = 1; d < depth; d++) node = block(node);
      ast.nodes.push(node);
    }
    const add = WeakSet.prototype.add;
    let additions = 0,
      visits = 0;
    WeakSet.prototype.add = function (value) {
      additions++;
      return add.call(this, value);
    };
    try {
      assert.equal(
        walk(ast, () => {
          visits++;
        }),
        ast,
      );
    } finally {
      WeakSet.prototype.add = add;
    }
    assert.equal(visits, 4097);
    counts.push(additions);
  }
  assert.ok(counts[2] <= counts[0] * 1.05, JSON.stringify(counts));
});

test('final leaf replacements do not rescan every active ancestor', () => {
  const counts = [];
  for (const depth of [16, 32, 64]) {
    let reads = 0;
    let ast = block();
    for (let i = 0; i < depth; i++) {
      ast = block(text('old'), ast);
      Object.defineProperty(ast, 'type', {
        enumerable: true,
        get() {
          reads++;
          return 'Block';
        },
      });
    }
    let replaced = 0;
    const result = walk(ast, (node, replace) => {
      if (node.type === 'Text') {
        replaced++;
        replace.final(text('new'));
      }
    });
    counts.push(reads);
    assert.equal(replaced, depth);
    for (let node = result; node.nodes.length; node = node.nodes[1])
      assert.equal(node.nodes[0].val, 'new');
  }
  assert.ok(counts[2] <= counts[1] * 2.1, counts.join(', '));
});

test('final replacements still diagnose captured distant ancestor edits', () => {
  const ast = block(block(block(text('old'))));
  assert.throws(
    () =>
      walk(ast, (node, replace) => {
        if (node.type === 'Text') {
          ast.nodes.push(text('illegal'));
          replace.final(text('new'));
        }
      }),
    (err) => err.code === 'INVALID_AST' && err.kind === 'structural-mutation',
  );
});

test('private active ancestry preserves duplicate seeds and rejects ancestors after reentry', () => {
  const seed = block();
  const parents = [seed, seed];
  const ast = block(text('leaf'));
  assert.throws(
    () =>
      walk(
        ast,
        (node, replace) => {
          if (node.type !== 'Text') return;
          walk(block(text('inner')), null, {parents});
          assert.deepEqual(parents, [ast, seed, seed]);
          replace.final(seed);
        },
        {parents},
      ),
    (err) => err.code === 'INVALID_AST' && err.kind === 'ownership',
  );
  assert.deepEqual(parents, [seed, seed]);
});

test('reentrant callbacks see active ancestry and restore suspended outer frames', () => {
  for (const throws of [false, true]) {
    const seed = {type: 'Comment', val: 'seed', buffer: false};
    const parents = [seed];
    const outer = block(text('outer'));
    const inner = block(block(text('inner')));
    const events = [];
    const failure = new Error('inner failure');
    walk(
      outer,
      (node) => {
        if (node.type !== 'Text') return;
        assert.deepEqual(parents, [outer, seed]);
        const run = () =>
          walk(
            inner,
            (child) => {
              events.push(['before', child]);
              assert.deepEqual(
                parents,
                child === inner
                  ? [seed]
                  : child === inner.nodes[0]
                  ? [inner, seed]
                  : [inner.nodes[0], inner, seed],
              );
              if (child.type === 'Text') {
                const suspended = parents.slice();
                walk(
                  text('third'),
                  () => {
                    assert.deepEqual(parents, [seed]);
                  },
                  {parents},
                );
                assert.deepEqual(parents, suspended);
                if (throws) throw failure;
              }
            },
            (child) => {
              events.push(['after', child]);
              assert.deepEqual(
                parents,
                child === inner
                  ? [seed]
                  : child === inner.nodes[0]
                  ? [inner, seed]
                  : [inner.nodes[0], inner, seed],
              );
            },
            {parents},
          );
        if (throws) assert.throws(run, (err) => err === failure);
        else run();
        assert.deepEqual(parents, [outer, seed]);
      },
      (node) => {
        assert.deepEqual(parents, node === outer ? [seed] : [outer, seed]);
      },
      {parents},
    );
    assert.equal(events.length, throws ? 3 : 6);
    assert.deepEqual(parents, [seed]);
  }
});

test('read-only attachments fail explicitly on changes and permit no-op walks', () => {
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
            walk(root, (node, replace) => {
              if (node.val === 'original')
                replace[mode](remove ? [] : text('new'));
              if (node.val === 'new') visitedReplacement = true;
            }),
          (err) => err.code === 'INVALID_AST' && err.kind === 'attachment',
        );
        assert.equal(visitedReplacement, mode === 'revisit' && !remove);
        assert.equal(list ? root.nodes[0] : root.block, original);
        const noOp = walk(root, null);
        assert.deepEqual(noOp, root);
        assert.ok(Object.isFrozen(noOp));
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
