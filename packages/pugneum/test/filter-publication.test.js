'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const filter = require('pugneum-filterer');
const link = require('pugneum-linker');
const render = require('pugneum-renderer');

const more = {type: 'pugneum', filter: () => 'p More'};

function parseAt(source) {
  const options = {filename: 'host.pg'};
  return parse(lex(source, options), options);
}

function generate(source, sources) {
  return filter(
    parseAt(':make'),
    {
      make: {type: 'pugneum', filter: () => source},
    },
    {sources},
  );
}

test('generated sources stay private while root and invocation metadata stay intact', () => {
  for (const frozen of [false, true]) {
    const source = ':make\n:more';
    const sources = {'host.pg': source};
    if (frozen) Object.freeze(sources);
    const before = Object.getOwnPropertyDescriptors(sources);
    const root = parseAt(source);
    const [make, next] = root.nodes;
    const data = Object.freeze({sources, root});
    for (const receiver of [root, make, next]) {
      Object.defineProperties(receiver, {
        pinned: {value: sources},
        data: {value: data},
        lazy: {get: () => assert.fail('read application metadata')},
      });
      Error.captureStackTrace(receiver);
      receiver.stack = data;
    }
    assert.equal(
      filter(
        root,
        {
          make: {type: 'pugneum', filter: () => 'p Local'},
          more: {
            type: 'pugneum',
            filter() {
              assert.deepEqual(
                Object.getOwnPropertyDescriptors(sources),
                before,
              );
              return 'p More';
            },
          },
        },
        {sources},
      ),
      root,
    );
    assert.equal(root.nodes[0], make);
    assert.equal(root.nodes[1], next);
    for (const receiver of [root, make, next]) {
      assert.equal(receiver.pinned, sources);
      assert.equal(receiver.data, data);
      assert.equal(receiver.stack, data);
    }
    assert.deepEqual(Object.getOwnPropertyDescriptors(sources), before);
    const current = filter.sources(root);
    assert.notEqual(current, sources);
    assert.equal(current[make.filename], 'p Local');
    assert.equal(current[next.filename], 'p More');
    assert.equal(render(root), '<p>Local</p><p>More</p>');
  }
});

test('generated inputs keep image warnings and entry ownership across passes', () => {
  const source = 'img(src=x)';
  const declaration = 'mixin card\n  p More';
  for (const frozen of [false, true]) {
    const root = generate(source);
    const registry = filter.sources(root);
    if (frozen) Object.freeze(registry);
    const key = root.nodes[0].filename;
    const [next] = parseAt(':more').nodes;
    next.filename = key;
    root.nodes.push(next);
    filter(root, {
      more: {
        type: 'pugneum',
        filter(input, attrs, {invocation}) {
          assert.equal(invocation.filename, key);
          assert.equal(invocation.source, source);
          return declaration;
        },
      },
    });
    const published = filter.sources(root);
    assert.equal(published[key], source);
    assert.equal(published[next.filename], declaration);
    assert.deepEqual({...registry}, {[key]: source});
    for (const tree of [root, link.assemble(root)]) {
      const warnings = [];
      link.resolve(tree, {warnings, filename: 'host.pg'});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        [
          ['PUGNEUM:IMG_WITHOUT_ALT', key, source],
          ['PUGNEUM:UNUSED_MIXIN', next.filename, declaration],
        ],
      );
    }
  }
});

test('a generated mixin keeps its source through an invocation wrapper', () => {
  for (const wrapped of [true, false]) {
    const root = generate('p Local');
    Object.freeze(filter.sources(root));
    // A non-extensible invocation with writable output fields keeps its
    // input coordinates and receives a nested Block for the generated source.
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
    const source = 'mixin card\n  p More\n+card';
    filter(root, {more: {type: 'pugneum', filter: () => source}});
    assert.equal(root.nodes[1], next);
    const [card] = (wrapped ? next.nodes[0] : next).nodes;
    assert.equal(filter.sources(root)[card.filename], source);
    assert.equal(render(root), '<p>Local</p><p>More</p>');
  }
});

test('a moved declaration follows its root through a new publication', () => {
  const source = 'mixin local\n  img(src=x)';
  for (const frozen of [false, true]) {
    const root = generate(source);
    const registry = filter.sources(root);
    const declaration = root.nodes[0].nodes.pop();
    root.nodes.push(declaration, ...parseAt(':more\n+local').nodes);
    if (frozen) Object.freeze(registry);
    filter(root, {more});
    const current = filter.sources(root);
    assert.notEqual(current, registry);
    assert.equal(filter.sources(declaration), current);
    const warnings = [];
    link.resolve(root, {warnings});
    assert.deepEqual(
      warnings.map((w) => [w.code, w.filename, w.source]),
      [['PUGNEUM:IMG_WITHOUT_ALT', declaration.filename, source]],
    );
    assert.equal(render(root), '<p>More</p><img src="x">');
  }
});

test('a failed publication restores the invocation and retained sources before retry', () => {
  const root = generate('mixin locked\n  p Local');
  const registry = Object.freeze(filter.sources(root));
  const locked = Object.freeze(root.nodes[0].nodes.pop());
  const [next] = parseAt(':more').nodes;
  root.nodes.push(next, locked);
  const before = Object.getOwnPropertyDescriptors(next);
  assert.throws(() => filter(root, {more}), {
    code: 'PUGNEUM:INVALID_AST',
    filename: locked.filename,
  });
  assert.equal(filter.sources(root), registry);
  assert.deepEqual(Object.getOwnPropertyDescriptors(next), before);
  assert.equal(root.nodes[1], next);
  assert.equal(root.nodes[2], locked);
  root.nodes.pop();
  filter(root, {more});
  assert.equal(filter.sources(root)[next.filename], 'p More');
  assert.equal(registry[next.filename], undefined);
  assert.equal(render(root), '<p>More</p>');
});

test('moved declarations keep their sources across successive registry copies', () => {
  for (const retained of [false, true])
    for (const supplied of [true, false]) {
      const root = retained ? generate('p Start') : parseAt('');
      const sources = supplied ? filter.sources(root) || {} : undefined;
      const calls = [];
      const text = [];
      for (const name of ['a', 'b', 'c']) {
        const [call] = parseAt(':' + name).nodes;
        const source = 'mixin ' + name + '\n  img(src=' + name + ')';
        calls.push(call);
        text.push(source);
        root.nodes.push(call);
        const previous = filter.sources(root);
        filter(
          root,
          {[name]: {type: 'pugneum', filter: () => source}},
          {sources},
        );
        if (previous)
          assert.equal(Object.hasOwn(previous, call.filename), false);
        assert.equal(filter.sources(root)[call.filename], source);
      }
      const declarations = calls.map((call) => call.nodes.pop());
      root.nodes.push(...declarations, ...parseAt('+a\n+b\n+c').nodes);
      const warnings = [];
      const resolved = link.resolve(root, {warnings});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        calls.map((call, index) => [
          'PUGNEUM:IMG_WITHOUT_ALT',
          call.filename,
          text[index],
        ]),
      );
      assert.equal(
        render(resolved),
        (retained ? '<p>Start</p>' : '') +
          '<img src="a"><img src="b"><img src="c">',
      );
    }
});

test('a failed first pass leaves caller aliases intact and no generated sources', () => {
  const root = parseAt(':a\n:b');
  const [a, b] = root.nodes;
  const sources = (root.alias = {});
  Object.defineProperty(a, 'pinned', {value: sources});
  const before = Object.getOwnPropertyDescriptors(a);
  let fail = true;
  const filters = {
    a: {type: 'pugneum', filter: () => 'mixin card\n  p Card'},
    b: {
      type: 'pugneum',
      filter() {
        if (fail) throw Error('stop');
        return 'p More';
      },
    },
  };
  assert.throws(() => filter(root, filters, {sources}), {
    code: 'PUGNEUM:FILTER_ERROR',
    message: /stop/,
  });
  assert.equal(filter.sources(root), undefined);
  assert.equal(root.alias, sources);
  assert.deepEqual(Reflect.ownKeys(sources), []);
  assert.deepEqual(Object.getOwnPropertyDescriptors(a), before);
  assert.equal(b.type, 'Filter');
  fail = false;
  filter(root, filters, {sources});
  assert.equal(root.alias, sources);
  assert.equal(a.pinned, sources);
  assert.deepEqual(Reflect.ownKeys(sources), []);
  assert.equal(filter.sources(root)[a.filename], 'mixin card\n  p Card');
  assert.equal(filter.sources(root)[b.filename], 'p More');
  assert.equal(render(root), '<p>More</p>');
});

test('a generated declaration keeps its source after a sibling is removed', () => {
  for (const nested of [false, true])
    for (const called of [false, true]) {
      const donor = generate('p Prior');
      const sources = filter.sources(donor);
      const doc = parseAt(':b');
      const [a] = parseAt(':a').nodes;
      const container = nested ? donor : doc;
      doc.nodes.unshift(donor);
      container.nodes.unshift(a);
      const text = 'mixin card\n  img(src=x)';
      filter(
        doc,
        {
          a: {type: 'pugneum', filter: () => text},
          b: {type: 'pugneum', filter: () => 'p B'},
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
        warnings.map((w) => [w.code, w.filename, w.source]),
        [
          [
            called ? 'PUGNEUM:IMG_WITHOUT_ALT' : 'PUGNEUM:UNUSED_MIXIN',
            a.filename,
            text,
          ],
        ],
      );
      assert.equal(filter.sources(donor), sources);
      assert.equal(Object.hasOwn(sources, a.filename), false);
      assert.equal(filter.sources(doc)[a.filename], text);
    }
});
