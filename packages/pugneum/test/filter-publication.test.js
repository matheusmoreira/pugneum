'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const filter = require('pugneum-filterer');
const link = require('pugneum-linker');
const render = require('pugneum-renderer');

const origins = Symbol.for('pugneum.generatedSourceOrigins');
const more = {type: 'pugneum', filter: () => 'p More'};

function parseAt(source) {
  const options = {filename: 'host.pg'};
  return parse(lex(source, options), options);
}

function generate(source) {
  return filter(parseAt(':make'), {
    make: {type: 'pugneum', filter: () => source},
  });
}

function capture(record, frames, key = 'stack') {
  Error.captureStackTrace(record);
  const descriptor = Object.getOwnPropertyDescriptor(record, 'stack');
  record.stack = frames;
  if (key !== 'stack') {
    delete record.stack;
    const parent = Object.create(Object.getPrototypeOf(record), {
      [key]: descriptor,
    });
    Object.setPrototypeOf(record, parent);
  }
  return descriptor;
}

function ownBlock(donor, transfer = 'copied') {
  if (transfer === 'direct') return donor;
  if (transfer === 'copied') Object.freeze(donor.nodes[0]);
  const parent = filter(parseAt(':bring'), {
    bring: {type: 'syntax', filter: () => [donor]},
  });
  return parent.nodes[0].nodes[0];
}

test('a retained syntax root publishes its visible native stack aliases', () => {
  for (const key of ['stack', 'trace']) {
    for (const replacement of ['registry', 'origins', 'neither']) {
      const donor = generate('p Local');
      const registry = filter.sources(donor);
      if (replacement === 'registry') Object.freeze(registry);
      if (replacement === 'origins') Object.freeze(registry[origins]);
      donor.data = Object.freeze({
        registry,
        origins: registry[origins],
        root: donor,
      });
      const descriptor = capture(donor, donor.data, key);
      Object.defineProperty(donor, 'lazy', {
        get() {
          assert.fail('unexpected application getter');
        },
      });
      donor.other = {};
      const root = ownBlock(donor);
      const {data, other} = root;
      assert.equal(root[key], data);
      assert.equal(data.registry, filter.sources(root));
      const [invocation] = parseAt(':more').nodes;
      root.nodes.push(invocation);
      assert.equal(filter(root, {more}), root);
      assert.equal(root.nodes.at(-1), invocation);
      assert.equal(root.data === data, replacement === 'neither');
      assert.equal(root.other, other);
      assert.equal(root[key], root.data);
      assert.equal(root[key].root, root);
      assert.ok(Object.isFrozen(root[key]));
      assert.deepEqual(
        Object.getOwnPropertyDescriptor(
          key === 'stack' ? root : Object.getPrototypeOf(root),
          key,
        ),
        descriptor,
      );
      assert.equal(root[key].registry, filter.sources(root));
      assert.equal(root[key].origins, filter.sources(root)[origins]);
      assert.equal(root[key].registry[invocation.filename], 'p More');
      assert.equal(root[key].origins[invocation.filename], 'host.pg');
      assert.equal(donor[key], donor.data);
      assert.equal(registry[invocation.filename], undefined);
      assert.equal(render(root), '<p>Local</p><p>More</p>');
    }
  }
});

test('generated inputs keep origin aliases and image warnings through publication', () => {
  for (const repeat of ['same', 'copy', 'empty']) {
    const source = 'img(src=x)';
    const donor = generate(source);
    const old = filter.sources(donor);
    donor.data = Object.freeze({
      registry: old,
      origins: old[origins],
      root: donor,
    });
    capture(donor, donor.data);
    const root = ownBlock(donor);
    const registry = filter.sources(root);
    const table = registry[origins];
    const key = root.nodes[0].filename;
    const [next] = parseAt(':more').nodes;
    next.filename = key;
    root.nodes.push(next);
    let after = false;
    let reads = 0;
    Object.defineProperty(registry, origins, {
      get() {
        assert.equal(this, registry);
        if (!after || ++reads === 1 || repeat === 'same') return table;
        return repeat === 'copy' ? {...table} : {};
      },
    });
    Object.freeze(registry);
    filter(root, {
      more: {
        type: 'pugneum',
        filter() {
          after = true;
          return 'p More';
        },
      },
    });
    after = false;
    const published = filter.sources(root);
    assert.equal(root.stack, root.data);
    assert.equal(root.stack.root, root);
    assert.equal(root.stack.registry, published);
    assert.equal(root.stack.origins, published[origins]);
    assert.equal(root.stack.origins[next.filename], 'host.pg');
    const warnings = [];
    link.resolve(root, {warnings});
    assert.deepEqual(
      warnings.map((w) => [w.code, w.filename, w.source]),
      [['PUGNEUM:IMG_WITHOUT_ALT', key, source]],
      repeat,
    );
  }
});

test('recording a generated mixin reuses its enclosing origin table', () => {
  for (const wrapped of [true, false]) {
    const root = generate('p Local');
    const registry = filter.sources(root);
    const table = registry[origins];
    let after = false;
    let reads = 0;
    Object.defineProperty(registry, origins, {
      get() {
        if (after) assert.equal(++reads, 1);
        return table;
      },
    });
    Object.freeze(registry);
    // A wrapped Filter keeps its input coordinates. Only the declaration
    // needs to record an input in that case.
    const next = wrapped
      ? Object.preventExtensions(
          Object.assign(Object.create({name: 'more', attrs: []}), {
            type: 'Filter',
            nodes: [],
            filename: 'host.pg',
            line: 1,
            column: 1,
          }),
        )
      : parseAt(':more').nodes[0];
    root.nodes.push(next);
    filter(root, {
      more: {
        type: 'pugneum',
        filter() {
          after = true;
          return 'mixin card\n  p More\n+card';
        },
      },
    });
    after = false;
    assert.equal(reads, 1);
    const [card] = (wrapped ? next.nodes[0] : next).nodes;
    assert.equal(filter.sources(card)[origins][card.filename], 'host.pg');
    assert.equal(render(root), '<p>Local</p><p>More</p>');
  }
});

test('generated source registration observes each table once per write', () => {
  for (const mode of [
    'retained',
    'options',
    'frozen overlay',
    'frozen table',
  ]) {
    const donor = generate('p Local');
    const registry = filter.sources(donor);
    const table = registry[origins];
    const [next] = parseAt(':more').nodes;
    next.filename = donor.nodes[0].filename;
    const overlay = mode === 'options' || mode === 'frozen overlay';
    const root = overlay ? parseAt('') : donor;
    if (mode === 'frozen overlay') root.nodes.push(donor);
    root.nodes.push(next);
    const reads = [];
    let after = false;
    Object.defineProperty(registry, origins, {
      get() {
        // Adding the new source permits a fresh observation on this map.
        if (after) reads.push(Object.getOwnPropertyNames(this).length);
        return table;
      },
    });
    if (mode === 'frozen overlay') Object.freeze(registry);
    if (mode === 'frozen table') Object.freeze(table);
    filter(
      root,
      {
        more: {
          type: 'pugneum',
          filter() {
            after = true;
            return 'mixin card\n  p More\n+card';
          },
        },
      },
      overlay ? {sources: registry} : {},
    );
    after = false;
    assert.equal(filter.sources(root)[origins][next.filename], 'host.pg');
    assert.deepEqual(reads, mode.startsWith('frozen') ? [1] : [1, 2], mode);
  }
});

test('returning syntax uses the table that identified its generated allocation', () => {
  for (const assembled of [false, true]) {
    const donor = generate('img(src=x)');
    const root = assembled ? link.assemble(donor) : donor;
    const block = root.nodes.pop();
    const [bring] = parseAt(':bring').nodes;
    bring.filename = block.filename;
    root.nodes.push(bring);
    const registry = filter.sources(root);
    const table = registry[origins];
    let reads = 0;
    filter(root, {
      bring: {
        type: 'syntax',
        filter() {
          Object.defineProperty(registry, origins, {
            get() {
              assert.equal(++reads, 1);
              return table;
            },
          });
          return [block];
        },
      },
    });
    assert.equal(reads, 1);
    Object.defineProperty(registry, origins, {value: table});
    const warnings = [];
    link.resolve(root, {warnings});
    assert.deepEqual(
      warnings.map((w) => [w.filename, w.source]),
      [[block.filename, 'img(src=x)']],
    );
  }
});

test('shadowed native stacks on retained syntax stay private', () => {
  const donor = generate('p Local');
  const registry = Object.freeze(filter.sources(donor));
  donor.data = {registry};
  const stack = capture(donor, donor.data, 'trace');
  const root = ownBlock(donor);
  const before = root.trace;
  const get = () => assert.fail('shadowing getter was read');
  Object.defineProperty(root, 'trace', {get});
  root.nodes.push(...parseAt(':more').nodes);
  filter(root, {more});
  assert.equal(Object.getOwnPropertyDescriptor(root, 'trace').get, get);
  assert.equal(stack.get.call(root), before);
  assert.notEqual(root.data, before);
  assert.equal(root.data.registry, filter.sources(root));
});

test('an in-place invocation publishes the stack visible after its input fields retire', () => {
  for (const key of ['name', 'trace']) {
    const root = generate('p Local');
    const registry = Object.freeze(filter.sources(root));
    const item = {type: 'Text', val: ''};
    capture(item, Object.freeze({registry}), key);
    // The same descriptor reads distinct state on a replaceable receiver.
    const derived = Object.create(item);
    Error.captureStackTrace(derived);
    derived.stack = {registry, derived};
    delete derived.stack;
    item.derived = derived;
    const [bring, invocation] = parseAt(':bring\n:more').nodes;
    root.nodes.push(bring);
    filter(root, {
      bring: {
        type: 'syntax',
        filter: () => [item, Object.freeze({type: 'Text', val: ''})],
      },
    });
    const [input] = bring.nodes;
    const before = input[key];
    assert.equal(input.derived[key].registry, registry);
    assert.equal(input.derived[key].derived, input.derived);
    assert.equal(before.registry, registry);
    // A rewritten Filter drops its own name, revealing the inherited getter.
    Object.defineProperties(
      input,
      Object.getOwnPropertyDescriptors(parseAt(':text\n  <x>').nodes[0]),
    );
    root.nodes.push(invocation);
    filter(root, {more});
    assert.equal(bring.nodes[0], input);
    assert.equal(input.val, '&lt;x&gt;');
    assert.equal(Object.hasOwn(input, key), false);
    assert.equal(Object.getPrototypeOf(input.derived), input);
    assert.equal(input.derived[key].registry, filter.sources(root));
    assert.equal(input.derived[key].derived, input.derived);
    assert.equal(input[key].registry, filter.sources(root));
    assert.equal(input[key].registry[invocation.filename], 'p More');
    assert.equal(before.registry, registry);
    assert.equal(item[key].registry, registry);
  }
});

function attachChild(input, frames) {
  const child = Object.create(input);
  const descriptor = capture(child, frames);
  delete child.stack;
  Object.setPrototypeOf(
    input,
    Object.create(Object.getPrototypeOf(input), {name: descriptor}),
  );
  input.child = child;
  return child;
}

test('a reused invocation exposes the same native stack in one or two passes', () => {
  for (const split of [true, false]) {
    const root = parseAt(':verbatim:text\n  hello');
    const input = root.nodes[0].block.nodes[0];
    const frames = {input};
    const child = attachChild(input, frames);
    frames.child = child;
    input.frames = frames;
    if (split) filter(root, {});
    const [reuse] = parseAt(':reuse').nodes;
    root.nodes.push(reuse);
    filter(root, {
      reuse: {
        type: 'syntax',
        filter: () => [Object.freeze({type: 'Text', val: '!'}), input],
      },
    });
    const copy = reuse.nodes[1];
    assert.notEqual(copy, input);
    assert.equal(Object.getPrototypeOf(copy.child), copy);
    assert.equal(copy.frames.child, copy.child);
    assert.equal(copy.frames.input, copy);
    assert.equal(copy.child.name, copy.frames);
    assert.notEqual(copy.frames, frames);
    assert.equal(child.name, frames);
    assert.equal(render(root), 'hello!hello');
  }
});

test('a stack exposed by syntax reuse keeps source aliases scoped to its declaration', () => {
  const donor = filter(parseAt(':make\n:other'), {
    make: {type: 'pugneum', filter: () => 'mixin a\n  p A'},
    other: {type: 'pugneum', filter: () => 'mixin b\n  p B'},
  });
  const items = donor.nodes.splice(0);
  const registry = filter.sources(donor);
  const root = link.assemble(donor);
  // Only the first declaration still matches the assembled publisher.
  registry[items[1].filename] = 'edited';
  const [outer, reuse, ...calls] = parseAt(
    ':verbatim:text\n  hello\n:reuse\n+a\n+b',
  ).nodes;
  const input = outer.block.nodes[0];
  // Only the child's stack leads to the frame holding both aliases.
  const frames = {registry, origins: registry[origins]};
  const child = attachChild(input, frames);
  items[0].nodes[0].block.nodes.push(input);
  root.nodes.push(outer, reuse, ...calls);
  filter(root, {reuse: {type: 'syntax', filter: () => items}});
  const [first, second] = reuse.nodes.map((item) => item.nodes[0]);
  const copy = first.block.nodes.at(-1);
  const published = filter.sources(root);
  assert.equal(filter.sources(first), published);
  assert.notEqual(filter.sources(second), published);
  assert.equal(copy.child.name?.registry, published);
  assert.equal(copy.child.name.origins, published[origins]);
  assert.equal(child.name, frames);
  assert.equal(render(root), 'hello<p>A</p>hello<p>B</p>');
});

test('publishing a retained invocation leaves external native stack storage untouched', () => {
  for (const key of ['stack', 'name', Symbol('trace')]) {
    for (const captured of [true, false]) {
      const root = generate('mixin locked\n  p Local');
      const registry = Object.freeze(filter.sources(root));
      const base = new Error();
      const stack = Object.getOwnPropertyDescriptor(base, 'stack');
      base.stack = registry;
      let parent = base;
      if (key !== 'stack') {
        delete base.stack;
        parent = Object.create(base, {[key]: stack});
      }
      const sibling = Object.create(parent);
      const item = {type: 'Text', val: ''};
      if (key === 'name') {
        // A shadow at syntax admission delays visibility until cleanup.
        item.name = 'hidden';
        Object.setPrototypeOf(item, parent);
      }
      const [bring, invocation] = parseAt(':bring\n:more').nodes;
      root.nodes.push(bring);
      filter(root, {
        bring: {
          type: 'syntax',
          filter: () => [item, Object.freeze({type: 'Text', val: ''})],
        },
      });
      const [input] = bring.nodes;
      if (captured) {
        capture(input, registry);
        delete input.stack;
      }
      if (key !== 'name') Object.setPrototypeOf(input, parent);
      if (typeof key === 'symbol') {
        // An own native accessor need not imply receiver-local storage.
        Object.defineProperty(input, key, stack);
        Object.defineProperty(input, 'stack', {
          get: () => assert.fail('application getter was read'),
        });
      }
      Object.defineProperties(
        input,
        Object.getOwnPropertyDescriptors(parseAt(':text\n  X').nodes[0]),
      );
      const before = Object.getOwnPropertyDescriptors(input);
      const locked = Object.freeze(root.nodes[0].nodes.pop());
      root.nodes.push(invocation, locked);
      assert.throws(() => filter(root, {more}), {
        code: 'PUGNEUM:INVALID_AST',
        filename: locked.filename,
      });
      assert.equal(filter.sources(root), registry);
      assert.equal(invocation.type, 'Filter');
      assert.deepEqual(Object.getOwnPropertyDescriptors(input), before);
      assert.equal(Object.getPrototypeOf(input), parent);
      assert.equal(sibling[key], registry);
      // Rolling back an uncaptured receiver must restore live inheritance.
      const other = {};
      stack.set.call(base, other);
      assert.equal(stack.get.call(input), captured ? registry : other);
      stack.set.call(base, registry);

      root.nodes.pop();
      filter(root, {more});
      assert.equal(bring.nodes[0], input);
      assert.equal(input.val, 'X');
      assert.equal(input[key], filter.sources(root));
      assert.equal(input[key][invocation.filename], 'p More');
      assert.equal(stack.get.call(base), registry);
      assert.equal(sibling[key], registry);
      assert.equal(registry[invocation.filename], undefined);
      assert.equal(Object.hasOwn(input, key), typeof key === 'symbol');
      assert.deepEqual(Object.getOwnPropertyDescriptor(parent, key), stack);
      if (captured) assert.equal(Object.getPrototypeOf(input), parent);
      stack.set.call(input, other);
      assert.equal(input[key], other);
      assert.equal(sibling[key], registry);
    }
  }
});

test('retained invocations sharing a stack keep their prototype in either order', () => {
  for (const reverse of [false, true]) {
    for (const captured of [false, true]) {
      const root = generate('p Local');
      const registry = Object.freeze(filter.sources(root));
      const [bring, invocation] = parseAt(':bring\n:more').nodes;
      root.nodes.push(bring);
      filter(root, {
        bring: {
          type: 'syntax',
          filter: () => [
            {type: 'Text', val: ''},
            {type: 'Text', val: ''},
            Object.freeze({type: 'Text', val: ''}),
          ],
        },
      });
      const [child, parent] = reverse
        ? bring.nodes.slice(0, 2).reverse()
        : bring.nodes;
      for (const input of [child, parent])
        Object.assign(input, parseAt(':text\n  X').nodes[0]);
      const base = new Error();
      base.stack = registry;
      if (captured) {
        capture(parent, registry);
        delete parent.stack;
      }
      Object.setPrototypeOf(parent, base);
      Object.setPrototypeOf(child, parent);
      child.alias = parent;
      root.nodes.push(invocation);
      filter(root, {more});
      assert.equal(child.alias, parent);
      assert.equal(Object.getPrototypeOf(child), parent);
      assert.equal(child.stack, filter.sources(root));
      assert.equal(parent.stack, filter.sources(root));
      assert.equal(base.stack, registry);
    }
  }
});

test('repeated publication preserves aliases to native stack storage', () => {
  const key = Symbol('trace');
  for (const local of [false, true]) {
    const root = ownBlock(generate('p Local'));
    const base = new Error();
    const stack = Object.getOwnPropertyDescriptor(base, 'stack');
    delete base.stack;
    Object.setPrototypeOf(root, base);
    if (local) {
      capture(root, filter.sources(root));
      delete root.stack;
    }
    // Only the retained root exposes the native accessor.
    Object.defineProperty(root, key, stack);
    for (let pass = 0; pass < 3; pass++) {
      const before = Object.freeze(filter.sources(root));
      stack.set.call(base, before);
      const [invocation] = parseAt(':more').nodes;
      root.nodes.push(invocation);
      filter(root, {more});
      assert.equal(root[key], filter.sources(root));
      assert.equal(root[key][invocation.filename], 'p More');
      assert.equal(stack.get.call(base), before);
      if (pass === 0) {
        root.alias = Object.getPrototypeOf(root);
        // Later passes can use the proof of local storage from this pass.
        if (local) Object.preventExtensions(root);
      }
      assert.equal(Object.getPrototypeOf(root), root.alias);
    }
  }
});

test('an immutable root remaps only provably local native stack storage', () => {
  for (const state of ['copied', 'captured', 'inherited']) {
    const donor = generate('p Local');
    const original = Object.freeze(filter.sources(donor));
    if (state === 'copied') capture(donor, original);
    const root = ownBlock(donor);
    const registry = filter.sources(root);
    if (state === 'captured') capture(root, registry);
    // With an inherited descriptor both storage locations look alike.
    if (state !== 'inherited') delete root.stack;
    const base = new Error();
    base.stack = registry;
    Object.setPrototypeOf(root, base);
    Object.preventExtensions(root);
    const [invocation] = parseAt(':more').nodes;
    root.nodes.push(invocation);
    const before = Object.getOwnPropertyDescriptors(invocation);
    const other = {};
    if (state !== 'copied') {
      assert.throws(() => filter(root, {more}), {
        code: 'PUGNEUM:INVALID_AST',
        message: /Cannot remap a retained source reference in place/,
      });
      assert.deepEqual(Object.getOwnPropertyDescriptors(invocation), before);
      assert.equal(filter.sources(root), registry);
      assert.equal(base.stack, registry);
      // Remove the reference to the old map before retrying.
      base.stack = other;
      if (state === 'captured') root.stack = other;
    }
    filter(root, {more});
    assert.equal(root.stack, state === 'copied' ? filter.sources(root) : other);
    assert.equal(base.stack, state === 'copied' ? registry : other);
    assert.equal(filter.sources(root)[invocation.filename], 'p More');
    assert.equal(registry[invocation.filename], undefined);
  }
});

test('a non-extensible root never formats an unrelated prototype stack', () => {
  for (const copied of [true, false]) {
    const donor = generate('p Local');
    const original = Object.freeze(filter.sources(donor));
    if (copied) capture(donor, original);
    const root = ownBlock(donor);
    const registry = filter.sources(root);
    if (!copied) capture(root, registry);
    const {base, formats} = runInNewContext(`
      let count = 0;
      Error.prepareStackTrace = () => ++count;
      ({base: new Error(), formats: () => count})
    `);
    Object.setPrototypeOf(root, base);
    Object.preventExtensions(root);
    const [invocation] = parseAt(':more').nodes;
    root.nodes.push(invocation);
    if (copied) {
      filter(root, {more});
      assert.equal(root.stack[invocation.filename], 'p More');
    } else {
      assert.throws(() => filter(root, {more}), {code: 'PUGNEUM:INVALID_AST'});
      assert.equal(invocation.type, 'Filter');
      assert.equal(filter.sources(root), registry);
    }
    assert.equal(root.stack, filter.sources(root));
    assert.equal(formats(), 0);
  }
});

test('failed publication restores native stack state before a retry', () => {
  const donor = generate('mixin locked\n  p Local');
  const registry = Object.freeze(filter.sources(donor));
  donor.data = {registry};
  capture(donor, donor.data, 'trace');
  const root = ownBlock(donor);
  const locked = Object.freeze(root.nodes[0].nodes.pop());
  const [invocation] = parseAt(':more').nodes;
  root.nodes.push(invocation, locked);
  const {nodes, data} = root;
  const descriptors = Object.getOwnPropertyDescriptors(invocation);
  assert.throws(() => filter(root, {more}), {
    code: 'PUGNEUM:INVALID_AST',
    filename: locked.filename,
    line: 1,
    column: 1,
  });
  assert.equal(filter.sources(root), data.registry);
  assert.equal(root.nodes, nodes);
  assert.equal(root.data, data);
  assert.equal(root.trace, data);
  assert.equal(root.nodes.at(-2), invocation);
  assert.deepEqual(Object.getOwnPropertyDescriptors(invocation), descriptors);
  root.nodes.pop();
  filter(root, {more});
  assert.equal(root.trace, root.data);
  assert.equal(root.trace.registry[invocation.filename], 'p More');
});

test('source publication uses accepted array bounds for inherited native stacks', () => {
  for (const change of ['none', 'accepted', 'truncate', 'append']) {
    const root = generate('p Base');
    const registry = Object.freeze(filter.sources(root));
    const [tag] = parseAt('img(src=x)').nodes;
    const {attrs} = tag;
    attrs.registry = registry;
    const record = Object.create(attrs);
    Error.captureStackTrace(record);
    const descriptor = Object.getOwnPropertyDescriptor(record, 'stack');
    record.stack = {registry, record};
    delete record.stack;
    Object.setPrototypeOf(
      attrs,
      Object.create(Array.prototype, {1: descriptor}),
    );
    tag.record = record;
    const [bring, invocation] = parseAt(':bring\n:more').nodes;
    root.nodes.push(bring);
    filter(root, {bring: {type: 'syntax', filter: () => [Object.freeze(tag)]}});
    const [before] = bring.nodes;
    const frames = before.record[1];
    assert.equal(frames.registry, registry);
    const append = () =>
      Object.defineProperty(before.attrs, '1', {
        configurable: true,
        value: {name: 'extra', val: 'v'},
      });
    const shadowed = change === 'accepted' || change === 'truncate';
    if (shadowed) append();
    const later = {
      type: 'Text',
      val: 'late',
      get filename() {
        // Only edit the source array after final validation accepts its bounds.
        if (invocation.type === 'Block') {
          if (change === 'append' && before.attrs.length === 1) append();
          if (change === 'truncate') before.attrs.length = 1;
        }
        return 'host.pg';
      },
    };
    root.nodes.push(later, invocation);
    filter(root, {more});
    const [owned] = bring.nodes;
    assert.equal(owned.attrs.length, shadowed ? 2 : 1);
    assert.equal(Object.getPrototypeOf(owned.record), owned.attrs);
    assert.equal(owned.attrs.registry, filter.sources(root));
    if (shadowed) {
      assert.equal(owned.record[1], owned.attrs[1]);
      assert.equal(owned.record[1].name, 'extra');
    } else {
      assert.equal(owned.record[1].registry, filter.sources(root));
      assert.equal(owned.record[1].registry[invocation.filename], 'p More');
      assert.equal(owned.record[1].record, owned.record);
    }
    assert.equal(frames.registry, registry);
    assert.equal(frames.record, before.record);
    assert.equal(registry[invocation.filename], undefined);
    const img = shadowed ? '<img src="x" extra="v">' : '<img src="x">';
    assert.equal(render(root), '<p>Base</p>' + img + 'late<p>More</p>');
  }
});

test('a moved declaration follows a registry frozen during generation', () => {
  const source = 'mixin local\n  img(src=x)';
  for (const timing of ['before', 'during']) {
    const root = generate(source);
    const registry = filter.sources(root);
    const declaration = root.nodes[0].nodes.pop();
    root.nodes.push(declaration, ...parseAt(':more\n+local').nodes);
    if (timing === 'before') Object.freeze(registry);
    filter(root, {
      more: {
        type: 'pugneum',
        filter() {
          if (timing === 'during') Object.freeze(registry);
          return 'p More';
        },
      },
    });
    const current = filter.sources(root);
    assert.notEqual(current, registry);
    assert.equal(filter.sources(declaration), current, timing);
    const warnings = [];
    link.resolve(root, {warnings});
    assert.deepEqual(
      warnings.map((w) => [w.code, w.filename, w.source]),
      [['PUGNEUM:IMG_WITHOUT_ALT', declaration.filename, source]],
    );
    assert.equal(render(root), '<p>More</p><img src="x">');
  }
});

test('owned aliases follow tables frozen during generation', () => {
  for (const replacement of ['neither', 'origins', 'registry']) {
    for (const timing of ['before', 'during']) {
      const donor = generate('mixin card\n  p Card\n+card');
      const original = filter.sources(donor);
      donor.data = Object.freeze({
        registry: original,
        table: original[origins],
      });
      capture(donor, donor.data);
      const root = ownBlock(donor);
      const {data} = root;
      const {registry, table} = data;
      const [next] = parseAt(':more').nodes;
      root.nodes.push(next);
      function freeze() {
        if (replacement === 'registry') Object.freeze(registry);
        if (replacement === 'origins') Object.freeze(table);
      }
      if (timing === 'before') freeze();
      filter(root, {
        more: {
          type: 'pugneum',
          filter() {
            if (timing === 'during') freeze();
            return 'p More';
          },
        },
      });
      const current = filter.sources(root);
      const [card] = root.nodes[0].nodes;
      assert.equal(current === registry, replacement !== 'registry');
      assert.equal(current[origins] === table, replacement === 'neither');
      assert.equal(filter.sources(card), current);
      assert.equal(root.stack, root.data);
      assert.equal(root.data === data, replacement === 'neither');
      assert.equal(root.data.registry, current);
      assert.equal(root.data.table, current[origins]);
      assert.equal(root.data.table[next.filename], 'host.pg');
      assert.equal(root.data.registry[next.filename], 'p More');
      assert.equal(render(root), '<p>Card</p><p>More</p>');
    }
  }
});

test('failed publication after a callback freezes the map can be retried', () => {
  const root = generate('mixin locked\n  p Local');
  const registry = filter.sources(root);
  const locked = Object.freeze(root.nodes[0].nodes.pop());
  const [next] = parseAt(':more').nodes;
  root.nodes.push(next, locked);
  const before = Object.getOwnPropertyDescriptors(next);
  assert.throws(
    () =>
      filter(root, {
        more: {
          type: 'pugneum',
          filter() {
            Object.freeze(registry);
            return 'p More';
          },
        },
      }),
    {code: 'PUGNEUM:INVALID_AST', filename: locked.filename},
  );
  assert.equal(filter.sources(root), registry);
  assert.deepEqual(Object.getOwnPropertyDescriptors(next), before);
  root.nodes.pop();
  filter(root, {more});
  assert.equal(filter.sources(root)[next.filename], 'p More');
  assert.equal(registry[next.filename], undefined);
});

test('syntax metadata shares the accepted origin table before publication', () => {
  for (const accessor of [false, true]) {
    for (const replacement of ['neither', 'registry', 'origins']) {
      const root = generate('p Local');
      const registry = filter.sources(root);
      const table = registry[origins];
      if (accessor)
        Object.defineProperty(registry, origins, {
          get() {
            assert.equal(this, registry);
            return table;
          },
        });
      if (replacement === 'registry') Object.freeze(registry);
      if (replacement === 'origins') Object.freeze(table);
      const data = Object.freeze({registry, table});
      const text = Object.freeze({type: 'Text', val: 'Bar', data});
      const [bring, next] = parseAt(':bring\n:more').nodes;
      root.nodes.push(bring, next);
      let accepted;
      filter(root, {
        bring: {type: 'syntax', filter: () => [text]},
        more: {
          type: 'pugneum',
          filter() {
            accepted = bring.nodes[0].data;
            return 'p More';
          },
        },
      });
      assert.notEqual(accepted, data);
      assert.equal(accepted.registry, registry);
      assert.equal(accepted.table, table);
      const published = bring.nodes[0].data;
      assert.equal(published.registry, filter.sources(root));
      assert.equal(published.table, published.registry[origins]);
      assert.equal(published.table[next.filename], 'host.pg');
      assert.equal(published.registry[next.filename], 'p More');
      assert.equal(text.data, data);
    }
  }
});

test('syntax metadata follows a new origin table observed after a callback', () => {
  const root = generate('p Local');
  const registry = filter.sources(root);
  let table = registry[origins];
  Object.defineProperty(registry, origins, {
    get() {
      return table;
    },
  });
  // This declaration has no publisher in the document. Sharing a table
  // already used by the root must leave the other provider lazy.
  const [card] = generate('mixin card\n  p Card').nodes[0].nodes;
  Object.defineProperty(filter.sources(card), origins, {
    get() {
      assert.fail('unrelated table was read');
    },
  });
  const [choose, bring] = parseAt(':choose\n:bring').nodes;
  root.nodes.push(choose, bring, card);
  filter(root, {
    choose: {
      type: 'text',
      filter() {
        table = {...table};
        return '';
      },
    },
    bring: {
      type: 'syntax',
      filter: () => [Object.freeze({type: 'Text', val: '', table})],
    },
  });
  assert.equal(bring.nodes[0].table, table);
});

test('retained roots publish direct aliases across syntax transfers', () => {
  for (const transfer of ['copied', 'mutable', 'direct']) {
    for (const target of ['registry', 'origins']) {
      const donor = generate('p Local');
      const registry = filter.sources(donor);
      const frames = target === 'registry' ? registry : registry[origins];
      donor.alias = Object.freeze(frames);
      capture(donor, frames);
      Object.defineProperty(donor, 'lazy', {
        get() {
          assert.fail('unrelated getter was read');
        },
      });
      const root = ownBlock(donor, transfer);
      assert.equal(root === donor, transfer !== 'copied');
      const external = (root.external = Object.freeze({frames}));
      for (let pass = 0; pass < 2; pass++) {
        const before = Object.freeze(root.stack);
        const [next] = parseAt(':more').nodes;
        root.nodes.push(next);
        assert.equal(filter(root, {more}), root);
        const current = filter.sources(root);
        const expected = target === 'registry' ? current : current[origins];
        assert.equal(root.stack, expected, transfer);
        assert.equal(root.alias, expected);
        assert.equal(
          root.stack[next.filename],
          target === 'registry' ? 'p More' : 'host.pg',
        );
        assert.equal(before[next.filename], undefined);
        assert.equal(root.external, external);
        assert.equal(root.external.frames, frames);
        if (transfer === 'copied') assert.equal(donor.stack, frames);
      }
    }
  }
});

test('retained invocations publish direct source aliases after rollback', () => {
  for (const transferred of [false, true]) {
    const root = generate('mixin locked\n  p Local');
    const registry = filter.sources(root);
    const locked = Object.freeze(root.nodes[0].nodes.pop());
    const [bring, input, next] = parseAt(':bring\n:text\n  X\n:more').nodes;
    const base = new Error();
    base.stack = registry;
    Object.setPrototypeOf(input, base);
    input.table = registry[origins];
    const external = (input.external = {registry});
    const before = Object.getOwnPropertyDescriptors(input);
    root.nodes.push(transferred ? bring : input, next, locked);
    const filters = {
      bring: {type: 'syntax', filter: () => [input]},
      more: {
        type: 'pugneum',
        filter() {
          Object.freeze(registry);
          return 'p More';
        },
      },
    };
    assert.throws(() => filter(root, filters), {code: 'PUGNEUM:INVALID_AST'});
    assert.deepEqual(Object.getOwnPropertyDescriptors(input), before);
    assert.equal(Object.getPrototypeOf(input), base);
    assert.equal(input.stack, registry);
    assert.equal(next.type, 'Filter');
    root.nodes.pop();
    filter(root, filters);
    assert.equal(transferred ? bring.nodes[0] : root.nodes[1], input);
    assert.equal(input.val, 'X');
    assert.equal(input.stack, filter.sources(root));
    assert.equal(input.table, input.stack[origins]);
    assert.equal(input.table[next.filename], 'host.pg');
    assert.equal(input.external, external);
    assert.equal(input.external.registry, registry);
    assert.equal(base.stack, registry);
  }
});

function publishPair(together, reverse, replacement, edit, field, wrapper) {
  const local = 'mixin a\n  img(src=a)';
  const remote = 'mixin b\n  img(src=b)';
  const root = filter(parseAt(':a\n:b'), {
    a: {type: 'pugneum', filter: () => local},
    b: {type: 'pugneum', filter: () => remote},
  });
  const registry = filter.sources(root);
  const common = Object.freeze({registry, table: registry[origins]});
  const [one, two] = root.nodes;
  const originals = root.nodes.map((part) => {
    const card = part.nodes.pop();
    card.common = common;
    card.data = Object.freeze({
      card,
      registry,
      table: registry[origins],
      providers: new Map([[registry, registry[origins]]]),
      get lazy() {
        assert.fail('unrelated getter was read');
      },
    });
    const [image] = card.block.nodes;
    image.alias = registry;
    image.attrs.table = registry[origins];
    capture(image.attrs[0], registry);
    return Object.freeze(card);
  });
  const own = (cards) =>
    filter(parseAt(':take'), {
      take: {type: 'syntax', filter: () => cards},
    }).nodes[0].nodes;
  const [first, second] = together
    ? own(originals)
    : originals.flatMap((card) => own([card]));
  const previous = filter.sources(second);
  assert.equal(filter.sources(first) === previous, together);
  if (wrapper) {
    // Only the Tag changes hands. Its accepted attributes still belong to
    // the private copy and the wrapper's metadata stays with the caller.
    for (const card of [first, second]) {
      const [image] = card.block.nodes;
      card.block.nodes[0] =
        wrapper === 'own' ? {...image} : Object.create(image);
    }
  }
  one.nodes.push(first);
  two.nodes.push(second);
  if (reverse) root.nodes.reverse();
  Object.freeze(replacement === 'registry' ? registry : registry[origins]);
  const key = second.filename;
  function write(value) {
    // Make exactly the same local registration diverge in both layouts.
    for (const card of [first, second]) {
      const copy = filter.sources(card);
      const entries = field === 'source' ? copy : copy[origins];
      entries[key] = value;
    }
  }
  if (edit === 'before' || edit === 'restore') write('changed');
  const [next, ...calls] = parseAt(':more\n+a\n+b').nodes;
  let pending = true;
  const trigger = {
    type: 'Text',
    val: '',
    get filename() {
      if (pending && next.type === 'Block') {
        pending = false;
        if (edit === 'final') write('changed');
        if (edit === 'restore') write(field === 'source' ? remote : 'host.pg');
      }
      return 'host.pg';
    },
  };
  root.nodes.push(trigger, next, ...calls);
  filter(root, {
    more: {
      type: 'pugneum',
      filter() {
        if (edit === 'callback') write('changed');
        return 'p More';
      },
    },
  });
  const current = filter.sources(root);
  const matches = edit === 'restore' || edit === 'unchanged';
  const [a] = one.nodes;
  const [b] = two.nodes;
  function check(card, expected, filename) {
    const [image] = card.block.nodes;
    assert.equal(filter.sources(card), expected);
    assert.equal(card.filename, filename);
    assert.equal(image.filename, filename);
    assert.equal(image.attrs[0].filename, filename);
    assert.equal(card.data.card, card);
    assert.equal(card.data.registry, expected);
    assert.equal(card.data.table, expected[origins]);
    assert.equal(card.data.providers.get(expected), expected[origins]);
    assert.equal(
      image.alias,
      wrapper ? filter.sources(card === a ? first : second) : expected,
    );
    assert.equal(image.attrs.table, expected[origins]);
    assert.equal(image.attrs[0].stack, expected);
  }
  check(a, current, first.filename);
  check(b, matches ? current : previous, key);
  // Metadata shared across conflicting scopes keeps the common binding.
  assert.equal(a.common === b.common, together);
  const shared = matches ? current : previous;
  assert.equal(b.common.registry, shared);
  assert.equal(b.common.table, shared[origins]);
  assert.equal(a.common.registry, together ? shared : current);
  assert.equal(first.data.registry, filter.sources(first));
  assert.equal(second.data.registry, previous);
  const warnings = [];
  link.resolve(root, {warnings});
  assert.deepEqual(
    warnings.map((w) => [w.filename, w.source]),
    [
      [first.filename, local],
      [key, matches ? remote : ''],
    ],
  );
}

test('publication keeps separate source decisions for joint declaration copies', () => {
  for (const replacement of ['registry', 'origins'])
    for (const together of [false, true])
      for (const reverse of [false, true])
        for (const edit of [
          'unchanged',
          'restore',
          'final',
          'callback',
          'before',
        ])
          publishPair(together, reverse, replacement, edit, 'source');
});

test('private origin aliases follow each declaration through final validation', () => {
  for (const together of [false, true])
    for (const reverse of [false, true])
      for (const edit of ['restore', 'final'])
        publishPair(together, reverse, 'registry', edit, 'origin');
});

test('a private child list retains its declaration through an ordinary wrapper', () => {
  for (const together of [false, true])
    for (const wrapper of ['own', 'inherited'])
      publishPair(together, false, 'registry', 'final', 'source', wrapper);
});

function generateSequence(transfer, freezeMap, freezeTable, rollback = false) {
  const donor = generate('mixin locked\n  p Local');
  const original = filter.sources(donor);
  donor.alias = original;
  capture(donor, original[origins]);
  donor.data = Object.freeze({registry: original, table: original[origins]});
  const root = ownBlock(donor, transfer);
  const registry = filter.sources(root);
  const table = registry[origins];
  const prior = root.data;
  const locked = Object.freeze(root.nodes[0].nodes.pop());
  const [a, b, c] = parseAt(':a\n:b\n:c').nodes;
  root.nodes.push(a, b, c);
  if (freezeTable === 'entry') Object.freeze(table);
  const sources = {
    a: 'mixin a\n  img(src=a)',
    b: 'mixin b\n  img(src=b)',
    c: 'p C',
  };
  function generator(name) {
    return {
      type: 'pugneum',
      filter() {
        if (name === freezeTable) {
          const destination =
            name === 'a' ? registry : filter.sources(a.nodes[0]);
          Object.freeze(destination[origins]);
        }
        if (name === freezeMap) {
          // A late copy can still roll back its earlier writable entries.
          if (rollback) Object.preventExtensions(registry);
          else Object.freeze(registry);
        }
        return sources[name];
      },
    };
  }
  const run = () =>
    filter(root, {a: generator('a'), b: generator('b'), c: generator('c')});
  if (rollback) {
    root.nodes.push(locked);
    assert.throws(run, {
      code: 'PUGNEUM:INVALID_AST',
      filename: locked.filename,
    });
    assert.equal(filter.sources(root), registry);
    assert.equal(registry[origins], table);
    assert.equal(root.alias, registry);
    assert.equal(root.stack, table);
    assert.equal(root.data, prior);
    assert.deepEqual(Object.keys(registry), [locked.filename]);
    assert.deepEqual(Object.keys(table), [locked.filename]);
    for (const invocation of [a, b, c]) assert.equal(invocation.type, 'Filter');
    root.nodes.pop();
  }
  run();
  return {root, a, b, c, sources};
}

test('a registry replacement preserves every earlier origin substitution', () => {
  for (const transfer of ['direct', 'mutable', 'copied'])
    for (const [map, table] of [
      ['a', 'c'],
      ['b', 'entry'],
      ['c', 'a'],
      ['c', 'b'],
    ]) {
      const {root, a, b, c} = generateSequence(transfer, map, table);
      const registry = filter.sources(root);
      assert.equal(root.alias, registry);
      assert.equal(root.stack, registry[origins]);
      if (transfer === 'copied') {
        assert.equal(root.data.registry, registry);
        assert.equal(root.data.table, root.stack);
      }
      for (const part of [a, b, c])
        assert.equal(root.stack[part.filename], 'host.pg');
    }
});

test('declarations generated before a later registry copy keep their sources when moved', () => {
  for (const at of ['a', 'b', 'c']) {
    const {root, a, b, sources} = generateSequence('direct', at);
    const cards = [a.nodes.pop(), b.nodes.pop()];
    root.nodes.push(...cards, ...parseAt('+a\n+b').nodes);
    const warnings = [];
    link.resolve(root, {warnings});
    assert.deepEqual(
      warnings.map((w) => [w.filename, w.source]),
      [
        [a.filename, sources.a],
        [b.filename, sources.b],
      ],
    );
    for (const [index, part] of [a, b].entries())
      assert.equal(
        filter.sources(cards[index]),
        filter.sources(part) || filter.sources(root),
      );
  }
});

test('a failed sequence of source replacements restores the prior aliases', () => {
  for (const [map, table] of [
    ['a', 'c'],
    ['c', 'a'],
  ]) {
    const {root, c} = generateSequence('copied', map, table, true);
    assert.equal(root.data.registry, filter.sources(root));
    assert.equal(root.data.table, root.stack);
    assert.equal(root.stack[c.filename], 'host.pg');
  }
});

function replaceSources(supplied, rotate, retained = false) {
  const doc = parseAt(':a\n:b\n:c\n+a\n+b\n+c');
  const root = retained ? generate('p Start') : doc;
  if (retained) root.nodes.unshift(...doc.nodes);
  const [a, b, c] = root.nodes;
  const sources = supplied ? filter.sources(root) || {} : undefined;
  const text = ['a', 'b', 'c'].map(
    (name) => 'mixin ' + name + '\n  img(src=' + name + ')',
  );
  const filters = {};
  for (const [index, name] of ['a', 'b', 'c'].entries()) {
    filters[name] = {
      type: 'pugneum',
      filter() {
        if (index) {
          const previous = root.nodes[index - 1];
          const current = filter.sources(previous.nodes[0]);
          if (index === 1) {
            if (supplied) assert.equal(current, sources);
            root.alias = current;
          }
          previous.table = current[origins];
          if (rotate === 'map') Object.preventExtensions(current);
          else Object.preventExtensions(current[origins]);
        }
        return text[index];
      },
    };
  }
  filter(root, filters, {sources});
  return {root, calls: [a, b, c], text};
}

test('moved declarations keep their sources across successive registry copies', () => {
  for (const retained of [false, true])
    for (const supplied of [true, false]) {
      const {root, calls, text} = replaceSources(supplied, 'map', retained);
      const declarations = calls.map((call) => call.nodes.pop());
      root.nodes.splice(calls.length, 0, ...declarations);
      const warnings = [];
      link.resolve(root, {warnings});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        calls.map((call, index) => [
          'PUGNEUM:IMG_WITHOUT_ALT',
          call.filename,
          text[index],
        ]),
      );
      // An intermediate destination can still be published by a nested Block.
      for (const [index, declaration] of declarations.entries()) {
        const publisher = filter.sources(calls[index]) || filter.sources(root);
        assert.equal(filter.sources(declaration), publisher);
      }
    }
});

test('a first pass publishes the final registry and origin aliases on every invocation', () => {
  for (const supplied of [true, false]) {
    for (const rotate of ['map', 'table']) {
      const {root, calls} = replaceSources(supplied, rotate);
      const published = filter.sources(root);
      assert.equal(root.alias, published);
      for (const call of calls.slice(0, -1)) {
        assert.equal(call.table, published[origins]);
        assert.equal(call.table[calls[2].filename], 'host.pg');
      }
    }
  }
});

test('a failed first publication undoes earlier aliases and source registrations', () => {
  const root = parseAt(':a\n:b');
  const [a, b] = root.nodes;
  const sources = (root.alias = {});
  Object.defineProperty(a, 'pinned', {value: sources});
  const before = Object.getOwnPropertyDescriptors(a);
  const filters = {
    a: {type: 'pugneum', filter: () => 'mixin card\n  p Card'},
    b: {
      type: 'pugneum',
      filter() {
        Object.preventExtensions(sources);
        return 'p More';
      },
    },
  };
  assert.throws(() => filter(root, filters, {sources}), {
    code: 'PUGNEUM:INVALID_AST',
    message: /Cannot remap a retained source reference in place/,
  });
  assert.equal(filter.sources(root), undefined);
  assert.equal(root.alias, sources);
  assert.deepEqual(Reflect.ownKeys(sources), []);
  assert.deepEqual(Object.getOwnPropertyDescriptors(a), before);
  assert.equal(b.type, 'Filter');
});

test('copied syntax retains the first output map across later registrations', () => {
  const source = 'mixin pic\n  img(src=x)';
  for (const replace of [false, true])
    for (const copied of [true, false]) {
      const doc = parseAt(':verbatim:make\n:reuse\n:more\n+pic');
      const inner = doc.nodes[0].block.nodes[0];
      const reuse = doc.nodes[1];
      const sibling = {type: 'Text', val: ' '};
      if (copied) Object.freeze(sibling);
      filter(
        doc,
        {
          make: {type: 'pugneum', filter: () => source},
          reuse: {type: 'syntax', filter: () => [inner, sibling]},
          more: {
            type: 'pugneum',
            filter() {
              if (replace)
                Object.preventExtensions(filter.sources(inner.nodes[0]));
              return 'p Extra';
            },
          },
        },
        {filename: 'host.pg', warnings: []},
      );
      const declaration = reuse.nodes[0].nodes.shift();
      doc.nodes.splice(1, 0, declaration);
      const warnings = [];
      assert.equal(
        render(link.resolve(doc, {filename: 'host.pg', warnings})),
        ' <p>Extra</p><img src="x">',
      );
      assert.deepEqual(
        warnings.map((w) => [w.code, w.source]),
        [['PUGNEUM:IMG_WITHOUT_ALT', source]],
      );
      assert.equal(filter.sources(declaration), filter.sources(doc));
    }
});

test('syntax metadata shares the output destination before and after its first write', () => {
  for (const before of [true, false])
    for (const replace of [false, true]) {
      const doc = parseAt(before ? ':bring\n:a\n:b' : ':a\n:bring\n:b');
      const [bring, a, b] = before
        ? doc.nodes
        : [doc.nodes[1], doc.nodes[0], doc.nodes[2]];
      const sources = {};
      const table = {};
      Object.defineProperty(sources, origins, {
        value: table,
        configurable: true,
      });
      const data = Object.freeze({sources, table, other: {}});
      const text = Object.freeze({type: 'Text', val: 'B', data});
      let accepted;
      filter(
        doc,
        {
          bring: {type: 'syntax', filter: () => [text]},
          a: more,
          b: {
            type: 'pugneum',
            filter() {
              accepted = bring.nodes[0].data;
              if (replace) Object.preventExtensions(sources);
              return 'p C';
            },
          },
        },
        {sources},
      );
      assert.notEqual(accepted, data);
      assert.equal(accepted.sources, sources);
      assert.equal(accepted.table, table);
      const stored = bring.nodes[0].data;
      assert.equal(stored.sources, filter.sources(doc));
      assert.equal(stored.sources[a.filename], 'p More');
      assert.equal(stored.sources[b.filename], 'p C');
      assert.equal(stored.table, stored.sources[origins]);
      assert.equal(stored.table[b.filename], 'host.pg');
      assert.equal(data.sources, sources);
      assert.equal(data.table, table);
      assert.notEqual(stored.other, data.other);
    }
});

test('a registry copied on the first write redirects root and invocation aliases', () => {
  for (const timing of ['entry', 'callback', 'unchanged']) {
    const root = parseAt(':a');
    const [a] = root.nodes;
    const sources = {},
      table = {};
    Object.defineProperty(sources, origins, {value: table, configurable: true});
    root.alias = a.alias = sources;
    root.table = a.table = table;
    if (timing === 'entry') Object.freeze(sources);
    filter(
      root,
      {
        a: {
          type: 'pugneum',
          filter() {
            if (timing === 'callback') Object.preventExtensions(sources);
            return 'p A';
          },
        },
      },
      {sources},
    );
    const current = filter.sources(root);
    assert.equal(current === sources, timing === 'unchanged');
    for (const receiver of [root, a]) {
      assert.equal(receiver.alias, current);
      assert.equal(receiver.table, current[origins]);
      assert.equal(receiver.alias[a.filename], 'p A');
      assert.equal(receiver.table[a.filename], 'host.pg');
    }
  }
});

test('a shared registry follows the generating block after a sibling is removed', () => {
  for (const nested of [false, true])
    for (const called of [false, true]) {
      const donor = generate('p Prior');
      const sources = filter.sources(donor);
      const doc = parseAt(':b');
      const [a, bring] = parseAt(':a\n:bring').nodes;
      const container = nested ? donor : doc;
      doc.nodes.unshift(donor);
      container.nodes.unshift(a, bring);
      const text = 'mixin card\n  img(src=x)';
      doc.alias = a.alias = sources;
      const data = Object.freeze({sources, table: sources[origins]});
      filter(
        doc,
        {
          a: {type: 'pugneum', filter: () => text},
          bring: {
            type: 'syntax',
            filter: () => [Object.freeze({type: 'Text', val: '', data})],
          },
          b: {
            type: 'pugneum',
            filter() {
              Object.preventExtensions(sources);
              return 'p B';
            },
          },
        },
        {sources},
      );
      const card = a.nodes.pop();
      if (!nested) doc.nodes.splice(doc.nodes.indexOf(donor), 1);
      doc.nodes.unshift(card);
      if (called) doc.nodes.push(...parseAt('+card').nodes);
      const warnings = [];
      link.resolve(doc, {filename: 'host.pg', warnings});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.source]),
        [[called ? 'PUGNEUM:IMG_WITHOUT_ALT' : 'PUGNEUM:UNUSED_MIXIN', text]],
      );
      const publisher = filter.sources(container);
      assert.equal(filter.sources(card), publisher);
      assert.equal(filter.sources(donor), sources);
      assert.equal(doc.alias, filter.sources(doc));
      assert.equal(a.alias, publisher);
      assert.equal(bring.nodes[0].data.sources, publisher);
      assert.equal(bring.nodes[0].data.table, publisher[origins]);
      assert.equal(data.sources, sources);
    }
});

test('an intermediate publisher keeps its own replacement origin table', () => {
  for (const finalCopy of [true, false])
    for (const overlay of [false, true]) {
      const doc = generate('p Start');
      if (!overlay) Object.freeze(filter.sources(doc));
      const [a, b, c] = parseAt(':a\n:b\n:c').nodes;
      doc.nodes.push(a, b);
      if (finalCopy) doc.nodes.push(c);
      filter(
        doc,
        {
          a: {type: 'pugneum', filter: () => 'mixin a\n  img(src=a)'},
          b: {
            type: 'pugneum',
            filter() {
              a.alias = filter.sources(a.nodes[0]);
              a.table = a.alias[origins];
              Object.preventExtensions(a.table);
              return 'p B';
            },
          },
          c: {
            type: 'pugneum',
            filter() {
              Object.preventExtensions(a.alias);
              return 'p C';
            },
          },
        },
        overlay ? {sources: {}} : {},
      );
      const retained = filter.sources(a);
      assert.equal(a.alias, retained);
      assert.equal(a.table, retained[origins]);
      assert.equal(a.table[b.filename], 'host.pg');
      if (finalCopy) assert.equal(a.table[c.filename], undefined);
    }
});
