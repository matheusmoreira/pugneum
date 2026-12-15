'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const walk = require('../');
const cloneGraph = require('../clone-graph');

function block(...nodes) {
  return {type: 'Block', nodes};
}
function text(val) {
  return {type: 'Text', val};
}

test('deferred dependency clones preserve opaque parameter coordinates without reading them', () => {
  for (const includeDependencies of [false, true]) {
    const parameter = {name: 'value'};
    for (const field of ['filename', 'line', 'column']) {
      Object.defineProperty(parameter, field, {
        configurable: true,
        get() {
          assert.fail('opaque parameter ' + field + ' was read');
        },
      });
    }
    const file = {
      type: 'FileReference',
      path: 'child.pg',
      ast: block({
        type: 'Mixin',
        name: 'm',
        call: false,
        args: [parameter],
        block: block(),
      }),
    };
    const copy = walk(file, null, {clone: true, includeDependencies});
    const cloned = copy.ast.nodes[0].args[0];
    assert.notEqual(cloned, parameter);
    for (const field of ['filename', 'line', 'column']) {
      assert.deepEqual(
        Object.getOwnPropertyDescriptor(cloned, field),
        Object.getOwnPropertyDescriptor(parameter, field),
      );
    }
  }
});

test('phase-owned fields use snapshot values while other clone descriptors remain lazy', () => {
  const lazy = {
    get() {
      assert.fail('clone re-read an application accessor');
    },
  };
  const prototype = Object.defineProperty({}, 'inherited', lazy);
  const record = Object.create(prototype, {
    owned: {...lazy, enumerable: true},
    metadata: lazy,
  });
  const shared = {n: 1};
  const source = {record, shared};
  const ordinary = cloneGraph(source);
  assert.equal(Object.hasOwn(ordinary.record, 'inherited'), false);
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(ordinary.record, 'owned'),
    Object.getOwnPropertyDescriptor(record, 'owned'),
  );

  const values = new Map([
    ['inherited', shared],
    ['owned', shared],
    ['added', shared],
    ['reference', shared],
    ['discard', shared],
  ]);
  const copy = cloneGraph(source, {
    materialize: (value) => (value === record ? values : undefined),
    property: (value, key) => key !== 'discard',
    reference: (value, key) => key === 'reference',
  });
  for (const [key, enumerable] of [
    ['inherited', false],
    ['owned', true],
    ['added', true],
  ]) {
    assert.deepEqual(Object.getOwnPropertyDescriptor(copy.record, key), {
      value: copy.shared,
      writable: true,
      configurable: true,
      enumerable,
    });
    assert.equal(copy.record[key], copy.shared);
  }
  assert.notEqual(copy.shared, shared);
  assert.equal(copy.record.reference, shared);
  assert.equal(Object.hasOwn(copy.record, 'discard'), false);
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(copy.record, 'metadata'),
    Object.getOwnPropertyDescriptor(record, 'metadata'),
  );
});

test('the graph copier reports reuse of owned values across native and data edges', () => {
  const list = [text('original')];
  const root = {
    map: new Map([['list', list]]),
    aliases: new Set([list]),
    decorator: Object.create(list),
    list,
    get borrowed() {
      assert.fail('re-read a materialized property');
    },
  };
  for (const observe of [false, true]) {
    const seen = [];
    const copy = cloneGraph(root, {
      materialize: (value) =>
        value === root ? new Map([['borrowed', list]]) : undefined,
      reference(source, key, child) {
        if (key !== 'borrowed') return false;
        assert.equal(child, list);
        return true;
      },
      reused: observe
        ? (source, target) => seen.push([source, target])
        : undefined,
    });
    assert.notEqual(copy.list, list);
    assert.equal(copy.map.get('list'), copy.list);
    assert.ok(copy.aliases.has(copy.list));
    assert.equal(Object.getPrototypeOf(copy.decorator), copy.list);
    assert.equal(copy.borrowed, list);
    assert.equal(seen.length, observe ? 3 : 0);
    for (const [source, target] of seen) {
      assert.equal(source, list);
      assert.equal(target, copy.list);
    }
  }
});

test('transactional walks own inherited children, record bodies and accessor-backed list entries', () => {
  const child = text('original');
  const members = [];
  Object.defineProperty(members, 0, {get: () => child});
  const body = Object.assign(Object.create({nodes: members}), {type: 'Block'});
  const definition = {
    name: 'note',
    get block() {
      return body;
    },
  };
  const root = block({type: 'Footnotes', definitions: [definition]});
  root.annotations = {members, child, body};
  const mutate = (node) => {
    if (node.type === 'Text') node.val = 'changed';
  };
  const result = walk(root, mutate, {clone: true});
  const owned = result.nodes[0].definitions[0].block;
  assert.equal(owned, result.annotations.body);
  assert.equal(owned.nodes, result.annotations.members);
  assert.equal(owned.nodes[0], result.annotations.child);
  assert.equal(owned.nodes[0].val, 'changed');
  assert.throws(
    () =>
      walk(
        root,
        (node) => {
          mutate(node);
          if (node.type === 'Text') throw new Error('interrupt');
        },
        {clone: true},
      ),
    /interrupt/,
  );
  assert.equal(child.val, 'original');
  assert.ok(Object.getOwnPropertyDescriptor(members, '0').get);
});

test('unvisited dependencies own effective edges without validating or visiting them', () => {
  const leaf = text('original');
  const members = [null];
  Object.defineProperty(members, '1', {get: () => leaf});
  const body = Object.assign(Object.create({nodes: members}), {type: 'Block'});
  const definition = Object.create({block: body});
  definition.name = 'note';
  const dependency = block({type: 'Footnotes', definitions: [definition]});
  const root = {
    type: 'FileReference',
    path: 'dep.pg',
    ast: dependency,
    annotation: {leaf, members},
  };
  Object.defineProperty(body, 'annotation', {
    get: () => assert.fail('read metadata'),
  });
  const visited = [];
  const result = walk(
    root,
    (node) => {
      visited.push(node.type);
      node.ast.nodes[0].definitions[0].block.nodes[1].val = 'changed';
    },
    {clone: true, maxDepth: 0},
  );
  assert.deepEqual(visited, ['FileReference']);
  const owned = result.ast.nodes[0].definitions[0].block.nodes;
  assert.equal(owned, result.annotation.members);
  assert.equal(owned[1], result.annotation.leaf);
  assert.equal(owned[1].val, 'changed');
  assert.equal(leaf.val, 'original');
});

test('unvisited dependency nodes and records keep their effective scalar values', () => {
  function decorated(values) {
    const record = {};
    const stored = new WeakMap([[record, values]]);
    for (const key of Object.keys(values))
      Object.defineProperty(record, key, {
        get() {
          return stored.get(this)?.[key];
        },
      });
    return record;
  }
  const attr = decorated({name: 'title', val: 'value', filename: 'dep.pg'});
  const param = decorated({name: 'x', default: 'fallback'});
  const leaf = decorated({type: 'Text', val: 'visible', line: 2});
  const syntax = block(
    {type: 'Tag', name: 'p', attrs: [attr], block: block(leaf)},
    Object.assign(decorated({type: 'Mixin', call: false, name: 'm'}), {
      args: [param],
      block: block(),
    }),
    {
      type: 'References',
      definitions: [decorated({name: 'a', url: '/a', defaultText: 'A'})],
    },
    {
      type: 'Footnotes',
      definitions: [Object.assign(decorated({name: 'n'}), {block: block()})],
    },
  );
  Object.defineProperty(leaf, 'name', {
    get() {
      assert.fail('read non-Text field');
    },
  });
  const ref = {type: 'FileReference', path: 'dep.pg', ast: syntax};
  for (const includeDependencies of [false, true]) {
    const result = walk(ref, null, {clone: true, includeDependencies}).ast;
    walk.validate(result);
    assert.equal(result.nodes[0].block.nodes[0].val, 'visible');
    assert.equal(result.nodes[0].attrs[0].filename, 'dep.pg');
    assert.equal(result.nodes[1].args[0].default, 'fallback');
    assert.equal(result.nodes[2].definitions[0].defaultText, 'A');
  }
});

test('controller attachment edits update every active role of a shared object', () => {
  for (const reversed of [false, true]) {
    const shared = {
      type: 'Tag',
      name: 'slot',
      attrs: [],
      block: block(text('old')),
    };
    const original = shared.block;
    const children = [shared, {type: 'Footnotes', definitions: [shared]}];
    const ast = block(...(reversed ? children.reverse() : children));
    const replacement = block(text('new'));
    walk(
      ast,
      (node, replace) => {
        if (node === original) replace.final(replacement);
      },
      {aliasMode: 'per-edge'},
    );
    assert.equal(shared.block, replacement);
  }
});

test('clone replacement isolation is checked again after the requesting hook', () => {
  for (const mode of ['final', 'revisit']) {
    const original = text('source');
    original.metadata = {label: 'unchanged'};
    const replacement = text('fresh');
    assert.throws(
      () =>
        walk(
          original,
          (node, replace) => {
            assert.notEqual(
              node,
              replacement,
              'shared metadata must fail before the next hook',
            );
            replace[mode](replacement);
            replacement.metadata = original.metadata;
          },
          {clone: true},
        ),
      (err) => err.code === 'INVALID_AST' && err.kind === 'ownership',
    );
    assert.equal(original.metadata.label, 'unchanged');
  }
});

test('clone replacements reject original objects in their prototype chain', () => {
  for (const mode of ['revisit', 'final']) {
    for (const late of [false, true]) {
      const original = Object.assign(text('before'), {
        settings: {changed: false},
      });
      const fresh = text('after');
      const prototype = Object.create(original);
      let reached = false;
      assert.throws(
        () =>
          walk(
            original,
            (node, replace) => {
              if (node.val === 'after') {
                reached = true;
                node.settings.changed = true;
              } else {
                if (!late) Object.setPrototypeOf(fresh, prototype);
                replace[mode](fresh);
                if (late) Object.setPrototypeOf(fresh, prototype);
              }
            },
            {clone: true},
          ),
        {code: 'INVALID_AST', kind: 'ownership'},
      );
      assert.equal(reached, false);
      assert.equal(original.settings.changed, false);
    }
  }
  const external = {application: true};
  const fresh = Object.assign(Object.create(external), text('new'));
  assert.equal(
    walk(text('old'), (_, replace) => replace.final(fresh), {clone: true}),
    fresh,
  );
});

test('clone replacements reject source objects behind effective syntax edges', () => {
  const cases = {
    inheritedList: (source) =>
      Object.assign(Object.create({nodes: source.nodes}), {type: 'Block'}),
    accessorList: (source) => ({
      type: 'Block',
      get nodes() {
        return source.nodes;
      },
    }),
    accessorMember: (source) => {
      const nodes = [];
      Object.defineProperty(nodes, 0, {get: () => source});
      return {type: 'Block', nodes};
    },
    accessorSplice: (source) => {
      const nodes = [];
      Object.defineProperty(nodes, 0, {get: () => source});
      return nodes;
    },
    inheritedChild: (source) =>
      Object.assign(Object.create({block: source}), {
        type: 'Tag',
        name: 'p',
        attrs: [],
      }),
    accessorChild: (source) => ({
      type: 'Tag',
      name: 'p',
      attrs: [],
      get block() {
        return source;
      },
    }),
    emptyList: (_, metadata) =>
      Object.assign(Object.create({nodes: metadata.empty}), {type: 'Block'}),
    attributeList: (_, metadata) =>
      Object.assign(Object.create({attrs: metadata.attrs}), {
        type: 'Tag',
        name: 'p',
        block: block(),
      }),
    attributeRecord: (_, metadata) => {
      const attrs = [];
      Object.defineProperty(attrs, 0, {get: () => metadata.attrs[0]});
      return {type: 'Tag', name: 'p', attrs, block: block()};
    },
    definitionBody: (source) => ({
      type: 'Footnotes',
      definitions: [
        Object.assign(Object.create({block: source}), {name: 'note'}),
      ],
    }),
  };
  for (const phase of ['before', 'after']) {
    for (const mode of ['final', 'revisit']) {
      for (const aliasMode of ['reject', 'per-edge']) {
        for (const [name, create] of Object.entries(cases)) {
          const source = block(text('original'));
          const original = block(source);
          original.metadata = {
            empty: [],
            attrs: [{name: 'title', val: 'original'}],
          };
          const replacement = create(source, original.metadata);
          const hook = (node, replace) => {
            assert.notEqual(
              node,
              source,
              'source node reached a replacement hook',
            );
            if (node.type === 'Block' && node.nodes[0]?.val === 'original')
              replace[mode](replacement);
          };
          assert.throws(
            () =>
              walk(
                original,
                phase === 'before' ? hook : null,
                phase === 'after' ? hook : null,
                {clone: true, aliasMode},
              ),
            (error) =>
              error.code === 'INVALID_AST' && error.kind === 'ownership',
            [phase, mode, aliasMode, name].join(' '),
          );
          assert.equal(source.nodes[0].val, 'original');
          assert.equal(original.metadata.attrs[0].val, 'original');
        }
      }
    }
  }
});

test('replacement isolation rereads effective edges after the hook returns', () => {
  for (const mode of ['final', 'revisit'])
    for (const dependency of [false, true]) {
      const original = block(text('input'));
      let active = dependency ? block() : [];
      const fresh = dependency
        ? {
            type: 'FileReference',
            path: 'dep.pg',
            get ast() {
              return active;
            },
          }
        : {
            type: 'Tag',
            name: 'p',
            attrs: [],
            block: block(),
            get attributeBlocks() {
              return active;
            },
          };
      Object.defineProperty(fresh, 'annotation', {
        get() {
          assert.fail('read application accessor');
        },
      });
      assert.throws(
        () =>
          walk(
            original,
            (node, replace) => {
              assert.notEqual(node, fresh);
              replace[mode](fresh);
              active = dependency
                ? Object.assign(Object.create({nodes: original.nodes}), {
                    type: 'Block',
                  })
                : original.nodes;
            },
            {clone: true},
          ),
        {code: 'INVALID_AST', kind: 'ownership'},
      );
    }
});

test('replacement source carriers stay isolated when a hook retargets their getter', () => {
  const symbol = Symbol.for('pugneum.sourceRegistry');
  for (const mode of ['final', 'revisit']) {
    const input = block();
    input[symbol] = {'main.pg': 'source'};
    assert.throws(
      () =>
        walk(
          input,
          (node, replace) => {
            let registry = {};
            const fresh = Object.defineProperty(block(), symbol, {
              get: () => registry,
            });
            replace[mode](fresh);
            registry = input[symbol];
          },
          {clone: true},
        ),
      {code: 'INVALID_AST', kind: 'ownership'},
    );
  }
});

test('replacement isolation rechecks metadata behind inherited edges and root splices', () => {
  for (const mode of ['final', 'revisit']) {
    for (const splice of [false, true]) {
      const original = block(text('original'));
      original.metadata = {unchanged: true};
      const fresh = text('fresh');
      const nodes = [];
      Object.defineProperty(nodes, 0, {get: () => fresh});
      const replacement = splice
        ? nodes
        : Object.assign(Object.create({nodes}), {type: 'Block'});
      Object.defineProperty(fresh, 'lazy', {
        get() {
          assert.fail('unrelated getter was read');
        },
      });
      assert.throws(
        () =>
          walk(
            original,
            (node, replace) => {
              assert.notEqual(node, fresh, 'replacement callback ran');
              if (node.val !== 'original') return;
              replace[mode](replacement);
              fresh.metadata = original.metadata;
            },
            {clone: true},
          ),
        (error) => error.code === 'INVALID_AST' && error.kind === 'ownership',
      );
    }
  }
});

test('binary replacement isolation skips bytes but checks named and symbol metadata', () => {
  for (const size of [128, 2048, 8192]) {
    const image = Buffer.alloc(size, 42);
    const descriptor = Object.getOwnPropertyDescriptor;
    let byteDescriptors = 0;
    Object.getOwnPropertyDescriptor = function (value, key) {
      if (value === image && typeof key === 'string' && /^\d+$/.test(key))
        byteDescriptors++;
      return descriptor(value, key);
    };
    let result;
    try {
      result = walk(
        text('source'),
        (node, replace) => replace.final({...text('fresh'), image}),
        {clone: true},
      );
    } finally {
      Object.getOwnPropertyDescriptor = descriptor;
    }
    assert.equal(byteDescriptors, 0);
    assert.equal(result.image, image);
    assert.equal(result.image.at(-1), 42);
  }
  for (const key of ['metadata', Symbol('metadata')]) {
    const original = text('source');
    const image = Buffer.alloc(8);
    image[key] = original;
    assert.throws(
      () =>
        walk(
          original,
          (node, replace) => replace.final({...text('fresh'), image}),
          {clone: true},
        ),
      (err) => err.code === 'INVALID_AST' && err.kind === 'ownership',
    );
  }
});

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

test('clone transactions reject source-owned replacement ingress before visiting it', () => {
  for (const mode of ['final', 'revisit']) {
    for (const nested of ['root', 'child', 'metadata', 'map', 'view']) {
      const original = block(block(text('original')), text('later'));
      const bytes = new ArrayBuffer(4);
      original.bytes = bytes;
      const source = original.nodes[0];
      const replacement =
        nested === 'root'
          ? source
          : nested === 'child'
          ? block(source)
          : text('fresh');
      if (nested === 'metadata') replacement.metadata = {source};
      if (nested === 'map') replacement.metadata = new Map([[source, 'value']]);
      if (nested === 'view') replacement.metadata = new Uint8Array(bytes);
      let sawReplacement = false;
      assert.throws(
        () =>
          walk(
            original,
            (node, replace) => {
              if (node === replacement) sawReplacement = true;
              if (node.type === 'Block' && node.nodes[0]?.val === 'original')
                replace[mode](replacement);
              if (node.val === 'original') replace.final(text('changed'));
              if (node.val === 'later') throw new Error('later failure');
            },
            {clone: true},
          ),
        (err) => err.code === 'INVALID_AST' && err.kind === 'ownership',
      );
      assert.equal(sawReplacement, false);
      assert.equal(source.nodes[0].val, 'original');
      assert.equal(original.nodes[0], source);
    }
  }
  for (const clone of [false, true]) {
    const fresh = block(text('fresh'));
    const result = walk(
      block(text('old')),
      (node, replace) => {
        if (node.val === 'old') replace.revisit(fresh);
        if (node.val === 'fresh') replace.final(text('changed'));
      },
      {clone},
    );
    assert.equal(result.nodes[0], fresh);
    assert.equal(fresh.nodes[0].val, 'changed');
  }
});

test('native clone values retain state, own descriptors, cycles and shared backing stores', () => {
  const symbol = Symbol('metadata');
  let getterCalls = 0;
  const metadata = {label: 'shared'};
  const buffer = new ArrayBuffer(12);
  new Uint8Array(buffer).set([1, 2, 3, 4, 5, 6]);
  const values = [
    Buffer.from(buffer, 1, 3),
    new Date(12345),
    /abc/gi,
    buffer,
    new Uint16Array(buffer, 2, 3),
    new DataView(buffer, 1, 5),
    new Map(),
    new Set(),
    Object(12),
    Object('text'),
    Object(123n),
    Object(Symbol.for('test')),
    new SharedArrayBuffer(4),
  ];
  values[2].lastIndex = 2;
  values[6].set(metadata, values[7]);
  values[7].add(values[6]);
  for (const value of values) {
    Object.defineProperty(value, 'metadata', {
      value: metadata,
      enumerable: false,
      writable: false,
      configurable: true,
    });
    Object.defineProperty(value, symbol, {
      value,
      enumerable: true,
      writable: true,
    });
    Object.defineProperty(value, 'lazy', {
      get() {
        getterCalls++;
        return metadata;
      },
    });
    Object.preventExtensions(value);
  }
  const ast = Object.assign(text('root'), {values, metadata});
  const cloned = walk(ast, null, {clone: true});
  assert.equal(getterCalls, 0);
  for (let i = 0; i < values.length; i++) {
    const original = values[i],
      copy = cloned.values[i];
    assert.notEqual(copy, original);
    assert.equal(Object.getPrototypeOf(copy), Object.getPrototypeOf(original));
    assert.equal(copy.metadata, cloned.metadata);
    assert.equal(copy[symbol], copy);
    assert.deepEqual(
      {...Object.getOwnPropertyDescriptor(copy, 'metadata'), value: null},
      {...Object.getOwnPropertyDescriptor(original, 'metadata'), value: null},
    );
    assert.equal(
      Object.getOwnPropertyDescriptor(copy, 'lazy').get,
      Object.getOwnPropertyDescriptor(original, 'lazy').get,
    );
    assert.equal(Object.isExtensible(copy), false);
  }
  assert.equal(cloned.values[1].getTime(), 12345);
  assert.equal(cloned.values[2].source, 'abc');
  assert.equal(cloned.values[2].flags, 'gi');
  assert.equal(cloned.values[2].lastIndex, 2);
  assert.ok(Buffer.isBuffer(cloned.values[0]));
  for (const i of [0, 4, 5])
    assert.equal(cloned.values[i].buffer, cloned.values[3]);
  assert.equal(cloned.values[0].byteOffset, 1);
  assert.equal(cloned.values[4].length, 3);
  cloned.values[5].setUint8(1, 99);
  assert.equal(cloned.values[0][1], 99);
  assert.equal(values[0][1], 3);
  assert.equal(cloned.values[6].get(cloned.metadata), cloned.values[7]);
  assert.ok(cloned.values[7].has(cloned.values[6]));
  for (const i of [8, 9, 10, 11])
    assert.equal(cloned.values[i].valueOf(), values[i].valueOf());
  new Uint8Array(cloned.values[12])[0] = 9;
  assert.equal(new Uint8Array(values[12])[0], 0);
});

test('typed arrays stop numeric lookup through ordinary records', () => {
  const hidden = ['1', '-0', '-1', '1.5', 'NaN', 'Infinity', '4294967295'];
  const visible = ['01', '+1', '1.0', Symbol('metadata')];
  const item = Object.freeze({value: 4});
  const parent = Object.create(Uint8Array.prototype);
  for (const key of ['0', ...hidden, ...visible])
    Object.defineProperty(parent, key, {value: item});
  const bytes = Object.setPrototypeOf(new Uint8Array([7]), parent);
  const near = Object.create(bytes, {
    1: {value: item},
    lazy: {get: () => assert.fail('read application accessor')},
  });
  for (const view of [bytes, Object.create(bytes), Object.create(near)]) {
    const copy = walk({...block(), item, view}, null, {clone: true});
    assert.notEqual(copy.item, item);
    assert.equal(copy.view[0], 7);
    for (const key of [...hidden, ...visible]) {
      assert.equal(copy.view[key], view[key] === item ? copy.item : undefined);
      assert.equal(Object.hasOwn(copy.view, key), false);
    }
  }
});

test('typed arrays retain digit names that are not canonical indices', () => {
  const item = {};
  const bytes = new Uint8Array([7]);
  const names = ['01', '9007199254740993', '1000000000000000000000'];
  for (const key of names) bytes[key] = item;
  const view = Object.create(bytes);
  const copy = walk({...block(), bytes, item, view}, null, {clone: true});
  assert.equal(Object.getPrototypeOf(copy.view), copy.bytes);
  for (const key of names) {
    assert.equal(copy.bytes[key], copy.item);
    assert.equal(copy.view[key], copy.item);
  }
});

test('replacement ownership ignores aliases hidden behind a typed array', () => {
  const original = {...block(), item: {}};
  const parent = Object.create(Uint8Array.prototype, {
    1: {value: original.item},
  });
  const bytes = Object.setPrototypeOf(new Uint8Array([7]), parent);
  const near = Object.create(bytes);
  const replacement = {...block(), view: Object.create(near)};
  const replace = () =>
    walk(original, (_, r) => r.final(replacement), {clone: true});
  assert.equal(replace(), replacement);
  Object.defineProperty(near, '1', {value: original.item});
  assert.throws(replace, {code: 'INVALID_AST', kind: 'ownership'});
});

test('unsupported native clone values fail before hooks instead of publishing unusable objects', () => {
  for (const value of [
    new WeakMap(),
    new WeakSet(),
    Promise.resolve(),
    new URL('https://example.com'),
    new WeakRef({}),
    new FinalizationRegistry(() => {}),
    new ArrayBuffer(4, {maxByteLength: 8}),
  ]) {
    let hooks = 0;
    assert.throws(
      () =>
        walk(
          Object.assign(text('root'), {metadata: value}),
          () => {
            hooks++;
          },
          {clone: true},
        ),
      (err) => err.code === 'UNSUPPORTED_CLONE_VALUE',
    );
    assert.equal(hooks, 0);
  }
});

test('native errors retain captured stacks, assigned stacks, causes and custom accessors', () => {
  function parseTemplate() {
    return new TypeError('recorded failure', {
      cause: new Error('original cause'),
    });
  }
  const error = parseTemplate();
  const cloned = walk({...text('root'), metadata: error}, null, {
    clone: true,
  }).metadata;
  assert.ok(cloned instanceof TypeError);
  assert.notEqual(cloned, error);
  assert.notEqual(cloned.cause, error.cause);
  assert.equal(cloned.stack, error.stack);
  assert.equal(cloned.cause.stack, error.cause.stack);
  assert.match(cloned.stack, /parseTemplate/);
  error.stack = 'assigned application stack';
  assert.equal(
    walk({...text('root'), metadata: error}, null, {clone: true}).metadata
      .stack,
    error.stack,
  );
  let calls = 0;
  const custom = new Error('custom');
  const get = () => {
    calls++;
    return 'custom stack';
  };
  Object.defineProperty(custom, 'stack', {get, configurable: true});
  const copied = walk({...text('root'), metadata: custom}, null, {
    clone: true,
  }).metadata;
  assert.equal(calls, 0);
  assert.equal(Object.getOwnPropertyDescriptor(copied, 'stack').get, get);
});

test('cross-realm errors retain stack state, descriptors, and graph identities', () => {
  const error = runInNewContext(
    'Function.prototype.bind = function () { throw new Error("custom bind ran") }; ' +
      'function parsePlugin() { return new TypeError("foreign") } parsePlugin()',
  );
  const captured = walk({...text('root'), error}, null, {clone: true}).error;
  assert.equal(captured.stack, error.stack);
  assert.match(captured.stack, /parsePlugin/);
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(captured, 'stack'),
    Object.getOwnPropertyDescriptor(error, 'stack'),
  );

  const details = {error, frames: ['plugin']};
  for (const dataProperty of [false, true]) {
    if (dataProperty) {
      Object.defineProperty(error, 'stack', {value: details, writable: false});
    } else error.stack = details;
    const copy = walk({...text('root'), error, details}, null, {clone: true});
    assert.equal(copy.error.stack, copy.details);
    assert.equal(copy.details.error, copy.error);
    assert.notEqual(copy.details, details);
    copy.details.frames.push('clone');
    assert.deepEqual(details.frames, ['plugin']);
  }
});

test('ordinary records retain their captured stacks and own the assigned stack graph', () => {
  const local = Object.create(null);
  Error.captureStackTrace(local);
  const foreign = runInNewContext(
    'const record = {}; Error.captureStackTrace(record); record',
  );
  for (const record of [local, foreign]) {
    const captured = walk({...text('source'), record}, null, {
      clone: true,
    }).record;
    assert.equal(typeof record.stack, 'string');
    assert.equal(captured.stack, record.stack);
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(captured, 'stack'),
      Object.getOwnPropertyDescriptor(record, 'stack'),
    );

    const details = {record};
    record.stack = details;
    const result = walk({...text('source'), record, details}, null, {
      clone: true,
    });
    assert.equal(result.record.stack, result.details);
    assert.equal(result.details.record, result.record);
    assert.notEqual(result.details, details);
    result.record.stack = 'reformatted';
    assert.equal(record.stack, details);
  }
});

test('renamed native stack accessors retain their shared private state and isolation', () => {
  const symbol = Symbol('trace');
  for (const record of [{}, new Error('local')]) {
    Error.captureStackTrace(record);
    const descriptor = Object.getOwnPropertyDescriptor(record, 'stack');
    const frame = {record};
    record.stack = frame;
    delete record.stack;
    for (const key of ['trace', symbol])
      Object.defineProperty(record, key, descriptor);
    for (const keepStack of [false, true]) {
      if (keepStack) Object.defineProperty(record, 'stack', {value: 'custom'});
      const original = {...text('source'), record, frame};
      const copy = walk(original, null, {clone: true});
      assert.deepEqual(Reflect.ownKeys(copy.record), Reflect.ownKeys(record));
      assert.equal(copy.record.trace, copy.frame);
      assert.equal(copy.record[symbol], copy.frame);
      assert.equal(copy.frame.record, copy.record);
      assert.notEqual(copy.frame, frame);
      const fresh = {};
      Error.captureStackTrace(fresh);
      fresh.stack = frame;
      delete fresh.stack;
      Object.defineProperty(fresh, symbol, descriptor);
      assert.throws(
        () =>
          walk(
            original,
            (node, replace) => replace.final({...text('copy'), fresh}),
            {clone: true},
          ),
        (err) => err.code === 'INVALID_AST' && err.kind === 'ownership',
      );
    }
  }
});

test('captured ordinary stacks reject source-owned replacements at either hook boundary', () => {
  for (const phase of ['before', 'after']) {
    for (const mode of ['final', 'revisit']) {
      for (const late of [false, true]) {
        const original = {...text('source'), details: {frames: ['source']}};
        const record = {};
        Error.captureStackTrace(record);
        if (!late) record.stack = original.details;
        const fresh = {...text('fresh'), record};
        const hook = (node, replace) => {
          assert.notEqual(node, fresh, 'replacement callback ran');
          replace[mode](fresh);
          if (late) record.stack = original.details;
        };
        assert.throws(
          () =>
            walk(
              original,
              phase === 'before' ? hook : null,
              phase === 'after' ? hook : null,
              {clone: true},
            ),
          (err) => err.code === 'INVALID_AST' && err.kind === 'ownership',
        );
      }
    }
  }
});

test('prototype-visible native stacks keep receiver state and cloned frame aliases', () => {
  const symbol = Symbol('trace');
  for (const {record, capture} of [
    {record: {}, capture: Error.captureStackTrace},
    {record: new Error('local'), capture: Error.captureStackTrace},
    runInNewContext('({record: {}, capture: Error.captureStackTrace})'),
    runInNewContext(
      '({record: new Error("foreign"), capture: Error.captureStackTrace})',
    ),
  ]) {
    capture(record);
    const descriptor = Object.getOwnPropertyDescriptor(record, 'stack');
    const frames = {record};
    record.stack = frames;
    delete record.stack;
    const far = Object.create(Object.getPrototypeOf(record));
    Object.defineProperty(far, symbol, descriptor);
    const near = Object.create(far);
    Object.defineProperty(near, 'trace', descriptor);
    Object.defineProperty(near, 'stack', descriptor);
    Object.defineProperty(near, 'lazy', {
      get() {
        assert.fail('application getter was read');
      },
    });
    Object.setPrototypeOf(record, near);
    const source = {...text('source'), record, frames};
    for (const shadow of [false, true]) {
      if (shadow)
        Object.defineProperty(record, 'trace', {
          get() {
            assert.fail('shadowing getter was read');
          },
        });
      const copy = walk(source, null, {clone: true});
      assert.equal(Object.getPrototypeOf(copy.record), near);
      assert.deepEqual(Reflect.ownKeys(copy.record), Reflect.ownKeys(record));
      assert.equal(copy.record[symbol], copy.frames);
      if (!shadow) assert.equal(copy.record.trace, copy.frames);
      assert.equal(copy.record.stack, copy.frames);
      assert.equal(copy.frames.record, copy.record);
      assert.notEqual(copy.frames, frames);
      descriptor.set.call(copy.record, {independent: true});
      assert.equal(record[symbol], frames);
    }
  }
});

test('typed array ancestors hide only numeric native stack accessors', () => {
  for (const key of ['01', '1']) {
    const {record, formats} = runInNewContext(`
      let count = 0;
      Error.prepareStackTrace = () => ++count;
      const record = {};
      Error.captureStackTrace(record);
      ({record, formats: () => count})
    `);
    const stack = Object.getOwnPropertyDescriptor(record, 'stack');
    const frames = {record};
    if (key === '01') record.stack = frames;
    delete record.stack;
    const parent = Object.create(Uint8Array.prototype, {[key]: stack});
    const bytes = Object.setPrototypeOf(new Uint8Array([7]), parent);
    Object.setPrototypeOf(record, Object.create(bytes));
    const copy = walk({...block(), record, frames}, null, {clone: true});
    assert.equal(formats(), 0);
    assert.equal(copy.record[key], key === '01' ? copy.frames : undefined);
  }
});

test('a registry also used as an origin table captures its own origin once', () => {
  const binding = Symbol.for('pugneum.sourceRegistry');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const tableFirst of [false, true]) {
    for (const initial of ['missing', 'data', 'getter']) {
      const table = {'generated.pg': 'host.pg'};
      const registry = {'generated.pg': 'p text'};
      let reads = 0;
      if (initial === 'data') registry[origins] = table;
      if (initial === 'getter')
        Object.defineProperty(registry, origins, {
          configurable: true,
          get() {
            reads++;
            return table;
          },
        });
      const provider = {...block(), [binding]: registry};
      const other = {...block(), [binding]: {[origins]: registry}};
      const later = Object.defineProperty(text('later'), 'filename', {
        get() {
          if (initial === 'missing') registry[origins] = table;
          else delete registry[origins];
          return 'host.pg';
        },
      });
      const pair = tableFirst ? [other, provider] : [provider, other];
      const root = block(...pair, {...block(), [binding]: registry}, later);
      const copy = walk({...root, registry, table}, null, {clone: true});
      assert.equal(
        copy.nodes[tableFirst ? 0 : 1][binding][origins],
        copy.registry,
      );
      assert.equal(copy.nodes[2][binding], copy.registry);
      assert.equal(
        Object.hasOwn(copy.registry, origins),
        initial !== 'missing',
      );
      if (initial !== 'missing')
        assert.equal(copy.registry[origins], copy.table);
      assert.equal(reads, initial === 'getter' ? 1 : 0);
    }
  }
});

test('an absent comment flag stays unbuffered when its prototype is restored', () => {
  const metadata = Symbol('metadata');
  for (const indirect of [false, true]) {
    for (const frozen of [false, true]) {
      for (const mode of ['missing', 'undefined', 'restored']) {
        const first = {type: 'Comment', val: 'a', [metadata]: {}};
        if (mode !== 'missing')
          first.buffer = mode === 'restored' ? true : undefined;
        const layer = indirect ? Object.create(first) : first;
        Object.defineProperty(layer, 'lazy', {
          get: () => assert.fail('unrelated getter read'),
        });
        const last = Object.setPrototypeOf({type: 'Comment', val: 'b'}, layer);
        if (frozen) Object.freeze(last);
        const mid = Object.defineProperty(text('x'), 'filename', {
          get() {
            delete first.buffer;
            assert.equal('buffer' in last, false);
            return 'mid.pg';
          },
        });
        const copy = walk(block(first, mid, last), null, {clone: true});
        const [base, , receiver] = copy.nodes;
        assert.equal(Object.hasOwn(base, 'buffer'), mode !== 'missing');
        assert.equal(base.buffer, mode === 'restored' ? true : undefined);
        assert.equal(receiver.buffer, undefined);
        assert.equal(Object.hasOwn(receiver, 'buffer'), mode === 'restored');
        assert.equal(Object.isFrozen(receiver), frozen);
        assert.equal(receiver[metadata], base[metadata]);
        assert.notEqual(receiver[metadata], first[metadata]);
        assert.equal(Object.hasOwn(receiver, metadata), false);
        assert.equal(Object.hasOwn(receiver, 'line'), false);
      }
    }
  }
});

test('omitted fields follow the installed prototype and its selected keys', () => {
  const key = Symbol('field');
  for (const mode of ['omit', 'shadow', 'shared', 'edge']) {
    const prototype = {};
    const receiver = Object.create(prototype);
    const fields = new Map();
    assert.equal(cloneGraph.readField(receiver, key, fields), undefined);
    if (mode === 'omit' || mode === 'shadow') prototype[key] = 'late';
    const replacement = Object.defineProperty({}, key, {
      get: () => assert.fail('inherited provider read'),
    });
    const aliases = new Map([[prototype, replacement]]);
    const copy = cloneGraph(
      {receiver, prototype},
      {
        select: (owner, field) =>
          mode !== 'omit' || owner !== prototype || field !== key,
        materialize: (record) => cloneGraph.materializedFields(record, fields),
        sharedCopies: mode === 'shared' ? aliases : undefined,
        edgeCopies:
          mode === 'edge' ? new Map([[receiver, aliases]]) : undefined,
      },
    );
    assert.equal(Object.hasOwn(copy.receiver, key), mode !== 'omit', mode);
    assert.equal(copy.receiver[key], undefined);
    assert.equal(Object.hasOwn(receiver, key), false);
  }
});

test('native stacks follow accepted list bounds on a prototype', () => {
  const attrs = [{name: 'src', val: 'x'}];
  const first = {type: 'Tag', name: 'img', attrs, block: block()};
  const record = Object.create(Object.create(attrs));
  Error.captureStackTrace(record);
  const descriptor = Object.getOwnPropertyDescriptor(record, 'stack');
  const frames = {record};
  record.stack = frames;
  delete record.stack;
  Object.setPrototypeOf(attrs, Object.create(Array.prototype, {1: descriptor}));
  const later = Object.defineProperty(text('later'), 'filename', {
    get() {
      // The extra attribute masks the stack only on the source array.
      Object.defineProperty(attrs, '1', {value: {name: 'extra', val: 'x'}});
      return 'later.pg';
    },
  });
  const copy = walk({...block(first, later), record, frames}, null, {
    clone: true,
  });
  assert.equal(copy.nodes[0].attrs.length, 1);
  assert.equal(copy.record[1], copy.frames);
  assert.equal(copy.frames.record, copy.record);
  assert.notEqual(copy.frames, frames);
});

test('effective native stack ownership is checked at both replacement boundaries', () => {
  for (const phase of ['before', 'after'])
    for (const mode of ['final', 'revisit'])
      for (const late of [false, true]) {
        const original = {...text('source'), frames: {source: true}};
        const record = {};
        Error.captureStackTrace(record);
        const descriptor = Object.getOwnPropertyDescriptor(record, 'stack');
        const key = Symbol('trace');
        const prototype = Object.defineProperty({}, key, descriptor);
        Object.setPrototypeOf(record, prototype);
        record.stack = late ? 'fresh' : original.frames;
        delete record.stack;
        const replacement = {...text('replacement'), record};
        const hook = (node, replace) => {
          assert.notEqual(node, replacement, 'replacement callback ran');
          replace[mode](replacement);
          if (late) descriptor.set.call(record, original.frames);
        };
        assert.throws(
          () =>
            walk(
              original,
              phase === 'before' ? hook : null,
              phase === 'after' ? hook : null,
              {clone: true},
            ),
          (error) => error.code === 'INVALID_AST' && error.kind === 'ownership',
        );
      }
});

test('shadowed prototype stack accessors stay lazy and selected descriptors determine visibility', () => {
  const plugin = runInNewContext(`
    let formats = 0;
    Error.prepareStackTrace = () => { formats++; throw new Error('hidden native stack formatted'); };
    const record = {};
    Error.captureStackTrace(record);
    const descriptor = Object.getOwnPropertyDescriptor(record, 'stack');
    const prototype = Object.defineProperty({}, 'trace', descriptor);
    Object.setPrototypeOf(record, prototype);
    delete record.stack;
    Object.defineProperty(record, 'trace', {get() {throw new Error('custom getter read');}, configurable: true});
    ({record, descriptor, formats: () => formats})
  `);
  const copy = walk({...text('source'), record: plugin.record}, null, {
    clone: true,
  });
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(copy.record, 'trace'),
    Object.getOwnPropertyDescriptor(plugin.record, 'trace'),
  );
  assert.equal(plugin.formats(), 0);
  const frames = {original: true};
  plugin.descriptor.set.call(plugin.record, frames);
  const selected = cloneGraph(
    {record: plugin.record, frames},
    {property: (value, key) => value !== plugin.record || key !== 'trace'},
  );
  assert.equal(selected.record.trace, selected.frames);
  assert.notEqual(selected.frames, frames);
  assert.equal(plugin.formats(), 0);
});

test('stack discovery and copying agree when a prototype drops a shadow', () => {
  const record = {};
  const frames = {record};
  Error.captureStackTrace(record);
  const descriptor = Object.getOwnPropertyDescriptor(record, 'stack');
  record.stack = frames;
  delete record.stack;
  const parent = Object.defineProperty({}, 'trace', descriptor);
  const layer = Object.create(parent, {
    trace: {get: () => assert.fail('application getter read')},
  });
  Object.setPrototypeOf(record, layer);
  const select = (value, key) => value !== layer || key !== 'trace';
  const copy = cloneGraph({record, layer, frames}, {select});
  assert.equal(Object.getPrototypeOf(copy.record), copy.layer);
  assert.equal(Object.hasOwn(copy.layer, 'trace'), false);
  assert.equal(copy.record.trace, copy.frames);
  assert.equal(copy.frames.record, copy.record);
  const inherited = new WeakMap();
  const stack = cloneGraph.visibleStack(record, inherited, undefined, select);
  assert.equal(stack.get.call(record), frames);
  assert.deepEqual(
    [...cloneGraph.objectReferences(record, inherited, undefined, select)],
    [frames],
  );
});

test('V8 CallSites in structured stacks reject the clone before hooks run', () => {
  const {error, record, frame} = runInNewContext(`
    Error.prepareStackTrace = (_, frames) => frames;
    const error = new Error(), record = {};
    Error.captureStackTrace(record);
    ({error, record, frame: error.stack[0]})
  `);
  assert.equal(typeof frame.getFileName(), 'string');
  for (const metadata of [error, record, {nested: [frame]}]) {
    let hooks = 0;
    assert.throws(
      () => walk({...text('source'), metadata}, () => hooks++, {clone: true}),
      (err) => err.code === 'UNSUPPORTED_CLONE_VALUE',
    );
    assert.equal(hooks, 0);
  }
  const ordinary = Object.create(Object.getPrototypeOf(frame));
  ordinary.label = 'plain record';
  const copy = walk({...text('source'), ordinary}, null, {clone: true});
  assert.equal(copy.ordinary.label, 'plain record');
  assert.equal(
    Object.getPrototypeOf(copy.ordinary),
    Object.getPrototypeOf(ordinary),
  );
});

test('clone replacements inspect native stack objects without calling custom accessors', () => {
  for (const mode of ['final', 'revisit']) {
    for (const late of [false, true]) {
      const original = {...text('source'), details: {frames: ['source']}};
      const error = runInNewContext('new Error("replacement")');
      const replacement = {...text('fresh'), error};
      if (!late) error.stack = original.details;
      assert.throws(
        () =>
          walk(
            original,
            (node, replace) => {
              assert.notEqual(node, replacement, 'replacement callback ran');
              replace[mode](replacement);
              if (late) error.stack = original.details;
            },
            {clone: true},
          ),
        (err) => err.code === 'INVALID_AST' && err.kind === 'ownership',
      );
    }
  }

  const onlyInStack = {frame: 'source'};
  const sourceError = runInNewContext('new Error("source")');
  sourceError.stack = onlyInStack;
  assert.throws(
    () =>
      walk(
        {...text('source'), sourceError},
        (node, replace) => {
          replace.final({...text('fresh'), frame: onlyInStack});
        },
        {clone: true},
      ),
    (err) => err.code === 'INVALID_AST' && err.kind === 'ownership',
  );

  const custom = runInNewContext('new Error("custom")');
  const get = () => assert.fail('custom stack getter ran');
  const set = () => assert.fail('custom stack setter ran');
  Object.defineProperty(custom, 'stack', {get, set, configurable: true});
  const copy = walk({...text('source'), custom}, null, {clone: true});
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(copy.custom, 'stack'),
    Object.getOwnPropertyDescriptor(custom, 'stack'),
  );
  const replacement = {...text('fresh'), custom};
  assert.equal(
    walk(text('source'), (node, replace) => replace.final(replacement), {
      clone: true,
    }),
    replacement,
  );
});

test('custom stack descriptors do not format a hidden native stack', () => {
  const plugin = runInNewContext(`
    let formats = 0, reads = 0;
    Error.prepareStackTrace = error => { formats++; return error.stack };
    const get = () => { reads++; return 'custom' };
    const errors = [get, get.bind(null), new Proxy(get, {})].flatMap(accessor => {
      const error = new Error('custom');
      const record = {};
      Error.captureStackTrace(record);
      Object.defineProperty(error, 'stack', {get: accessor, configurable: true});
      Object.defineProperty(record, 'stack', {get: accessor, configurable: true});
      return [error, record];
    });
    ({errors, counts: () => [formats, reads]})
  `);
  const copied = walk({...text('source'), errors: plugin.errors}, null, {
    clone: true,
  });
  for (const [index, error] of plugin.errors.entries()) {
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(copied.errors[index], 'stack'),
      Object.getOwnPropertyDescriptor(error, 'stack'),
    );
  }
  const fresh = {...text('replacement'), errors: plugin.errors};
  assert.equal(
    walk(text('source'), (node, replace) => replace.final(fresh), {
      clone: true,
    }),
    fresh,
  );
  assert.deepEqual(Array.from(plugin.counts()), [0, 0]);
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

test('replacement ownership checks visible data metadata on decorator prototypes', () => {
  for (const mode of ['final', 'revisit'])
    for (const late of [false, true]) {
      const source = Object.assign(text('input'), {
        settings: {format: 'plain'},
      });
      const key = Symbol('settings');
      const prototype = Object.create({
        [key]: new Map([['settings', source.settings]]),
      });
      Object.defineProperty(prototype, 'lazy', {
        get() {
          assert.fail('read metadata accessor');
        },
      });
      const replacement = text('output');
      assert.throws(
        () =>
          walk(
            source,
            (node, replace) => {
              assert.equal(node.val, 'input');
              if (!late) Object.setPrototypeOf(replacement, prototype);
              replace[mode](replacement);
              if (late) Object.setPrototypeOf(replacement, prototype);
            },
            {clone: true},
          ),
        {code: 'INVALID_AST', kind: 'ownership'},
      );
      Object.defineProperty(replacement, key, {value: {}});
      assert.equal(
        walk(source, (_, r) => r.final(replacement), {clone: true}),
        replacement,
      );
    }
});

test('selective copies keep earlier owned prototypes and inherited aliases', () => {
  const external = {unrelated: {}};
  const template = {history: []};
  const layer = Object.create(template);
  const inherited = {part: template};
  const graph = {
    template,
    data: Object.create(layer),
    inherited: Object.create(inherited),
    external: Object.create(external),
    alias: Object.create(template),
  };
  const initial = cloneGraph(graph);
  for (const source of [initial, cloneGraph(initial)]) {
    const copy = cloneGraph(source, {
      reference: (_, key) => key === 'template',
    });
    const retained = Object.getPrototypeOf(copy.alias);
    assert.equal(copy.template, source.template);
    assert.notEqual(retained, source.template);
    assert.equal(
      Object.getPrototypeOf(Object.getPrototypeOf(copy.data)),
      retained,
    );
    assert.equal(copy.inherited.part, retained);
    assert.equal(
      Object.getPrototypeOf(Object.getPrototypeOf(copy.inherited)),
      inherited,
    );
    assert.equal(Object.getPrototypeOf(copy.external), external);
    retained.history.push('copy');
    assert.deepEqual(source.template.history, []);
    assert.deepEqual(template.history, []);
  }
});

test('ownership follows installed prototype edges without changing the donor', () => {
  const template = {history: []};
  const donor = Object.create(template);
  const external = {unrelated: {}};
  const graph = {template, donor};
  for (const substitute of [false, true]) {
    const published = {history: []};
    const sharedCopies = substitute
      ? new Map([[template, published]])
      : undefined;
    const {donor: owned, template: target} = cloneGraph(graph, {sharedCopies});
    assert.equal(Object.getPrototypeOf(owned), target);
    if (substitute) assert.equal(target, published);
    assert.equal(Object.getPrototypeOf(cloneGraph(donor)), template);
    const shared = cloneGraph(owned, {
      sharedCopies: new Map([[target, target]]),
    });
    assert.equal(Object.getPrototypeOf(shared), target);
    for (const value of [owned, shared]) {
      const next = cloneGraph(value);
      next.history.push('one');
      assert.deepEqual(target.history, []);
      Object.setPrototypeOf(value, external);
      assert.equal(Object.getPrototypeOf(cloneGraph(value)), external);
    }
  }
});

test('initial graph copies bind owned prototypes before hooks and preserve external classes', () => {
  class External {}
  for (const frozen of [false, true]) {
    const original = text('input');
    const base = {options: {enabled: false}};
    original.variant = Object.create(base);
    const decorator = Object.create(base);
    original.derived = Object.create(decorator);
    original.external = new External();
    original.base = base;
    if (frozen) Object.freeze(original.variant);
    const failure = Error('discard');
    assert.throws(
      () =>
        walk(
          original,
          (copy) => {
            assert.equal(
              Object.getPrototypeOf(copy.external),
              External.prototype,
            );
            copy.variant.options.enabled = true;
            assert.equal(copy.base.options.enabled, true);
            assert.equal(copy.derived.options, copy.base.options);
            assert.notEqual(Object.getPrototypeOf(copy.derived), decorator);
            assert.equal(Object.getPrototypeOf(copy.variant), copy.base);
            assert.equal(Object.isExtensible(copy.variant), !frozen);
            throw failure;
          },
          {clone: true},
        ),
      (error) => error === failure,
    );
    assert.equal(original.base.options.enabled, false);
  }
});

test('malformed roots fail before any option provider runs', () => {
  for (const root of [null, [], {}, {type: 1}])
    assert.throws(
      () =>
        walk(root, null, {
          get clone() {
            assert.fail('read option');
          },
        }),
      {
        name: 'TypeError',
        message: 'ast must be a single node object with a string type',
      },
    );
});

test('initial clone rebinds visible decorator data pointing into its graph', () => {
  const settings = {enabled: false};
  const key = Symbol('registry');
  const map = new Map([['settings', settings]]);
  const prototype = {[key]: map};
  const source = Object.assign(Object.create(prototype), text('input'), {
    settings,
  });
  const unrelated = {};
  Object.setPrototypeOf(source.settings, {unrelated});
  const copy = walk(
    source,
    (value, replace) => {
      assert.equal(value[key].get('settings'), value.settings);
      assert.notEqual(value[key], map);
      assert.equal(value.settings.unrelated, unrelated);
      value[key].get('settings').enabled = true;
      replace.final(value);
    },
    {clone: true},
  );
  assert.equal(copy.settings.enabled, true);
  assert.equal(settings.enabled, false);
  assert.equal(Object.hasOwn(copy, key), false);
});
