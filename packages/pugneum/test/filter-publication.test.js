'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const filter = require('pugneum-filterer');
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

function ownBlock(donor) {
  Object.freeze(donor.nodes[0]);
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
