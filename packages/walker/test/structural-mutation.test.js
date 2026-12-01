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
const structuralError = (err) =>
  err.code === 'INVALID_AST' &&
  err.kind === 'structural-mutation' &&
  /replace\.final\(\) or replace\.revisit\(\)/.test(err.message);

test('before and after hooks must use controllers for structural edits', () => {
  const cases = [
    [() => block(text('a')), (node) => (node.nodes = node.nodes.slice())],
    [() => block(text('a')), (node) => node.nodes.push(text('b'))],
    [() => block(text('a')), (node) => node.nodes.pop()],
    [() => block(text('a'), text('b')), (node) => node.nodes.reverse()],
    [() => text('a'), (node) => (node.type = 'Comment')],
    [tag, (node) => (node.block = block())],
    [tag, (node) => (node.attrs = [])],
    [tag, (node) => node.attrs.push({name: 'title', val: 'new'})],
    [
      () => ({type: 'Footnotes', definitions: [{name: 'n', block: block()}]}),
      (node) => node.definitions.splice(0, 1),
    ],
    [
      () => ({type: 'Footnotes', definitions: [{name: 'n', block: block()}]}),
      (node) => (node.definitions[0].block = block(text('new'))),
    ],
    [
      () => ({type: 'Mixin', name: 'm', call: false, args: [], block: block()}),
      (node) => node.args.push({name: 'parameter'}),
    ],
    [
      () => ({type: 'Mixin', name: 'm', call: true, args: []}),
      (node) => (node.call = false),
    ],
  ];
  for (const phase of ['before', 'after']) {
    for (const [make, mutate] of cases) {
      const ast = make();
      const hook = (node) => {
        if (node === ast) mutate(node);
      };
      assert.throws(
        () =>
          walk(
            ast,
            phase === 'before' ? hook : null,
            phase === 'after' ? hook : null,
          ),
        structuralError,
      );
    }
  }
});

test('direct ancestor detachment and attachment fail before replacement callbacks', () => {
  for (const operation of ['detach', 'attach']) {
    const ast = block(text('A'), text('B'), text('C'));
    const visits = [];
    assert.throws(
      () =>
        walk(ast, (node, replace) => {
          visits.push(node.val || node.type);
          if (node.val !== 'A') return;
          const replacement =
            operation === 'detach' ? ast.nodes.pop() : text('fresh');
          if (operation === 'attach') ast.nodes.push(replacement);
          replace.revisit(replacement);
        }),
      structuralError,
    );
    assert.deepEqual(visits, ['Block', 'A']);
  }
});

test('revisit checks ancestor edits made after the request before invoking new hooks', () => {
  for (const aliasMode of ['reject', 'per-edge']) {
    for (const phase of ['before', 'after']) {
      for (const field of [
        'list',
        'member',
        'definition list',
        'definition block',
      ]) {
        const old = text('old');
        const fresh = text('fresh');
        const definition = {name: 'n', block: block(old)};
        const ast = block({type: 'Footnotes', definitions: [definition]});
        let visited = false;
        const hook = (node, replace) => {
          if (node === fresh) visited = true;
          if (node !== old) return;
          replace.revisit(fresh);
          if (field === 'list') ast.nodes = ast.nodes.slice();
          else if (field === 'member') ast.nodes[0] = block();
          else if (field === 'definition list')
            ast.nodes[0].definitions[0] = {...definition};
          else definition.block = block();
        };
        assert.throws(
          () =>
            walk(
              ast,
              phase === 'before' ? hook : null,
              phase === 'after' ? hook : null,
              {aliasMode},
            ),
          structuralError,
        );
        assert.equal(visited, false, phase + ' ' + field + ' ' + aliasMode);
      }
    }
  }
});

test('an earlier swap of future siblings fails before a replacement hook can run', () => {
  for (const aliasMode of ['reject', 'per-edge']) {
    for (const phase of ['before', 'after']) {
      for (const field of ['nodes', 'filters', 'definitions', 'splice']) {
        const names = ['a', 'b', 'c'];
        let ast, siblings;
        if (field === 'definitions') {
          siblings = names.map((name) => ({name, block: block(text(name))}));
          ast = {type: 'Footnotes', definitions: siblings};
        } else if (field === 'filters') {
          siblings = names.map((name) => ({
            type: 'IncludeFilter',
            name,
            attrs: [],
          }));
          ast = {
            type: 'RawInclude',
            filters: siblings,
            file: {type: 'FileReference', path: 'input'},
          };
        } else {
          siblings = names.map(text);
          ast =
            field === 'splice'
              ? block(text('splice'))
              : {type: 'Block', nodes: siblings};
        }
        let visitedReplacement = false;
        const hook = (node, replace) => {
          const name = node.val || node.name;
          if (name === 'splice') replace.revisit(siblings);
          if (name === 'a')
            [siblings[1], siblings[2]] = [siblings[2], siblings[1]];
          if (name === 'c')
            replace.revisit(
              node.type === 'IncludeFilter'
                ? {...node, name: 'new'}
                : text('new'),
            );
          if (name === 'new') visitedReplacement = true;
        };
        assert.throws(
          () =>
            walk(
              ast,
              phase === 'before' ? hook : null,
              phase === 'after' ? hook : null,
              {aliasMode},
            ),
          structuralError,
        );
        assert.equal(
          visitedReplacement,
          false,
          [aliasMode, phase, field].join(' '),
        );
      }
    }
  }
});

test('a revisited splice checks previously visited positions on completion and stop', () => {
  for (const aliasMode of ['reject', 'per-edge']) {
    for (const stop of [false, true]) {
      for (const after of [false, true]) {
        const inserted = ['a', 'b', 'c', 'd'].map(text);
        const hook = (node, replace, control) => {
          if (node.val === 'splice') replace.revisit(inserted);
          if (node.val === 'c') {
            [inserted[0], inserted[1]] = [inserted[1], inserted[0]];
            if (stop) control.stop();
          }
        };
        assert.throws(
          () =>
            walk(
              block(text('splice')),
              after ? null : hook,
              after ? hook : null,
              {aliasMode},
            ),
          structuralError,
        );
      }
    }
  }
});

test('shrinking a revisited splice cannot silently skip a sibling', () => {
  for (const stop of [false, true]) {
    const inserted = ['a', 'b'].map(text);
    const visited = [];
    assert.throws(
      () =>
        walk(block(text('splice')), (node, replace, control) => {
          if (node.val === 'splice') replace.revisit(inserted);
          if (node.val === 'a') {
            inserted.shift();
            if (stop) control.stop();
          }
          if (node.val) visited.push(node.val);
        }),
      structuralError,
    );
    assert.ok(!visited.includes('b'));
  }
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

for (const aliasMode of ['reject', 'per-edge'])
  test(`removed subtrees may be edited before a later controller reinserts them (${aliasMode})`, () => {
    const removed = block(text('old'));
    const ast = block(removed, text('trigger'));
    let removedOnce = false;
    const result = walk(
      ast,
      (node, replace) => {
        if (node === removed && !removedOnce) {
          removedOnce = true;
          replace.final([]);
        } else if (node.val === 'trigger') {
          removed.nodes = [text('new')];
          replace.revisit(removed);
        }
      },
      {aliasMode},
    );
    assert.equal(result, ast);
    assert.equal(result.nodes.length, 1);
    assert.equal(result.nodes[0], removed);
    assert.equal(removed.nodes[0].val, 'new');
  });

test('per-edge replacements cannot adopt directly edited live structure', () => {
  for (const mode of ['final', 'revisit']) {
    for (const external of [false, true]) {
      const retained = block(text('old'));
      const trigger = text('trigger');
      const ast = external ? block(trigger, retained) : block(retained);
      assert.throws(
        () =>
          walk(
            ast,
            (node, replace) => {
              if (node !== (external ? trigger : ast)) return;
              retained.nodes.push(text('undetected'));
              replace[mode](block(retained));
            },
            {aliasMode: 'per-edge'},
          ),
        structuralError,
      );
    }
  }
});

test('removing one alias keeps the remaining role and descendants guarded', () => {
  for (const dualRole of [false, true]) {
    const shared = tag();
    shared.name = 'note';
    const ast = block(
      shared,
      text('trigger'),
      dualRole ? {type: 'Footnotes', definitions: [shared]} : shared,
    );
    let removed = false;
    assert.throws(
      () =>
        walk(
          ast,
          (node, replace) => {
            if (node === shared && !removed) {
              removed = true;
              replace.final([]);
            }
            if (node.val === 'trigger') {
              shared.block.nodes = [text('illegal')];
              replace.final(shared);
            }
          },
          {aliasMode: 'per-edge'},
        ),
      structuralError,
    );
  }
});

test('replacement requests transfer structure before the callback returns', () => {
  for (const mode of ['final', 'revisit']) {
    for (const change of ['subtree', 'splice']) {
      const ast = block(text('old'));
      const replacement = block(text('new'));
      const splice = [replacement];
      const visits = [];
      assert.throws(
        () =>
          walk(ast, (node, replace) => {
            visits.push(node.val || node.type);
            if (node.val !== 'old') return;
            replace[mode](change === 'splice' ? splice : replacement);
            if (change === 'splice') splice.push(text('late'));
            else replacement.nodes.push(text('late'));
          }),
        structuralError,
      );
      assert.deepEqual(visits, ['Block', 'old']);
    }
  }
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

test('per-edge graphs retain guards for shared node and definition roles', () => {
  for (const clone of [false, true]) {
    const shared = {
      ...text('shared'),
      name: 'note',
      block: block(text('body')),
    };
    const ast = block(shared, text('trigger'), {
      type: 'Footnotes',
      definitions: [shared],
    });
    let visitedShared;
    const result = walk(
      ast,
      (node, replace) => {
        if (node.val === 'shared') visitedShared = node;
        if (node.val === 'trigger') replace.final(visitedShared);
        if (node.type === 'Block' && node.nodes[0]?.val === 'body')
          replace.final(block(text('rewritten')));
      },
      {aliasMode: 'per-edge', clone},
    );
    assert.equal(result.nodes[0], result.nodes[1]);
    assert.equal(result.nodes[0], result.nodes[2].definitions[0]);
    assert.equal(result.nodes[0].block.nodes[0].val, 'rewritten');
    if (clone) assert.equal(shared.block.nodes[0].val, 'body');
    else assert.equal(result.nodes[0], shared);
  }
});

test('structural checks cover branches skipped by pruning or stopping', () => {
  for (const action of ['prune', 'stop']) {
    const skipped = tag();
    const ast = block(skipped);
    assert.throws(
      () =>
        walk(ast, (node, replace, control) => {
          if (node !== ast) return;
          skipped.block.nodes.push(text('unexpected'));
          if (action === 'stop') control.stop();
          return false;
        }),
      structuralError,
    );
  }
});

test('only traversed dependency attachments belong to the walk', () => {
  for (const includeDependencies of [false, true]) {
    const ast = {type: 'FileReference', path: 'child.pg'};
    const visit = (node) => {
      if (node === ast) node.ast = block(text('loaded'));
    };
    if (includeDependencies) {
      assert.throws(
        () => walk(ast, visit, {includeDependencies}),
        structuralError,
      );
    } else {
      assert.equal(walk(ast, visit, {includeDependencies}), ast);
      assert.equal(ast.ast.nodes[0].val, 'loaded');
    }
  }
});

test('clone mode diagnoses structural edits without changing input objects', () => {
  const ast = tag();
  const original = structuredClone(ast);
  assert.throws(
    () =>
      walk(
        ast,
        (node) => {
          if (node.type === 'Tag') node.block = block();
        },
        {clone: true},
      ),
    structuralError,
  );
  assert.deepEqual(ast, original);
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
