'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const link = require('pugneum-linker');
const render = require('pugneum-renderer');
const apply = require('../');
const {parseSource} = require('./helpers');

const filename = 'host.pg';
const parse = (text) => parseSource(text, {filename});
const generate = (text) => ({type: 'pugneum', filter: () => text});

function images(doc, expected) {
  const warnings = [];
  const output = render(link.resolve(doc, {filename, warnings}));
  assert.deepEqual(
    warnings.map((w) => [w.code, w.source]),
    expected.map((text) => ['PUGNEUM:IMG_WITHOUT_ALT', text]),
  );
  return output;
}

test('the retired syntax type is rejected before its callback runs', () => {
  let calls = 0;
  const retired = {
    type: 'syntax',
    filter() {
      calls++;
      return [];
    },
  };
  const root = parse('p Intro\n:old');
  const before = structuredClone(root);
  assert.throws(
    () => apply(root, {old: retired}),
    (e) => {
      assert.equal(e.code, 'PUGNEUM:INVALID_FILTER_TYPE');
      assert.equal(e.line, 2);
      assert.equal(e.filename, filename);
      assert.match(e.message, /text, html, or pugneum/);
      return true;
    },
  );
  assert.equal(calls, 0);
  assert.deepEqual(root, before);
});

test('block filters require a string for every supported result type', () => {
  for (const type of ['text', 'html', 'pugneum']) {
    const root = parse(':output');
    const result = parse('p Not a string').nodes;
    assert.throws(() => apply(root, {output: {type, filter: () => result}}), {
      code: 'PUGNEUM:INVALID_FILTER_OUTPUT',
      filename,
      line: 1,
    });
    assert.equal(root.nodes[0].type, 'Filter');
  }
});

test('two documents can use the same source input and own their generated diagnostics', () => {
  const sources = {[filename]: ':make'};
  const before = Object.getOwnPropertyDescriptors(sources);
  const first = 'img(src=one)',
    second = 'img(src=two)';
  const left = apply(parse(':make'), {make: generate(first)}, {sources});
  const right = apply(parse(':make'), {make: generate(second)}, {sources});
  assert.deepEqual(Object.getOwnPropertyDescriptors(sources), before);
  const key = left.nodes[0].filename;
  assert.equal(right.nodes[0].filename, key);
  assert.notEqual(apply.sources(left), apply.sources(right));
  assert.equal(apply.sources(left)[key], first);
  assert.equal(apply.sources(right)[key], second);
  assert.equal(images(left, [first]), '<img src="one">');
  assert.equal(images(right, [second]), '<img src="two">');
});

test('a nested compilation keeps its output when the surrounding parse fails and retries', () => {
  const sources = {};
  const root = parse(':make\n:later');
  const invocation = root.nodes[0];
  const outer = 'img(src=outer)',
    inner = 'img(src=inner)';
  let nested, seen;
  const filters = {
    make: generate(outer),
    later: {
      type: 'pugneum',
      filter() {
        seen = Reflect.ownKeys(sources);
        nested = apply(parse(':make'), {make: generate(inner)}, {sources});
        return 'p *(unclosed';
      },
    },
  };
  assert.throws(() => apply(root, filters, {sources}), {
    code: 'PUGNEUM:NO_END_BRACKET',
  });
  assert.equal(root.nodes[0], invocation);
  assert.equal(invocation.type, 'Filter');
  assert.equal(apply.sources(root), undefined);
  assert.deepEqual(seen, []);
  assert.deepEqual(Reflect.ownKeys(sources), []);
  filters.later = generate('p Done');
  apply(root, filters, {sources});
  assert.equal(invocation.filename, nested.nodes[0].filename);
  assert.equal(images(root, [outer]), '<img src="outer"><p>Done</p>');
  assert.equal(images(nested, [inner]), '<img src="inner">');
});

test('a later pass preserves the previous source map and both warning excerpts', () => {
  const first = 'img(src=one)',
    second = 'img(src=two)';
  const root = apply(parse(':a'), {a: generate(first)});
  const previous = apply.sources(root);
  const keys = Reflect.ownKeys(previous);
  root.nodes.push(...parse(':b').nodes);
  assert.equal(apply(root, {b: generate(second)}), root);
  assert.notEqual(apply.sources(root), previous);
  assert.deepEqual(Reflect.ownKeys(previous), keys);
  assert.equal(images(root, [first, second]), '<img src="one"><img src="two">');
});

test('private sources include lazy files read before or after generated output', () => {
  const load = require('pugneum-loader');
  const file = '/virtual/data.txt';
  const contents = 'img(src=late)\r\n';
  const generated = 'img(src=generated)';
  for (const first of [true, false]) {
    const source = first
      ? ':make\ninclude:text data.txt'
      : 'include:text data.txt\n:make';
    const options = {
      lex: require('pugneum-lexer'),
      parse: require('pugneum-parser'),
      source,
      filename: '/virtual/main.pg',
      sources: {},
      resolve: () => file,
      read: () => contents,
    };
    const root = link.assemble(
      load(parseSource(source, options), options),
      options,
    );
    assert.equal(Object.hasOwn(options.sources, file), false);
    apply(root, {make: generate(generated)}, options);
    const key = root.nodes[first ? 0 : 1].filename;
    assert.equal(options.sources[file], contents);
    assert.equal(Object.hasOwn(options.sources, key), false);
    assert.equal(apply.sources(root)[key], generated);
    assert.equal(apply.sources(root)[file], contents);
    // A later stage can also use the loaded file as template source.
    root.nodes.push(...parseSource(contents, {filename: file}).nodes);
    const literal = 'img(src=late)\n';
    const image = '<img src="generated">';
    assert.equal(
      images(root, [generated, contents]),
      (first ? image + literal : literal + image) + '<img src="late">',
    );
  }
});

test('a generated declaration keeps its document binding through a late file read', () => {
  const load = require('pugneum-loader');
  const source = ':make\ninclude:text data.txt\n+logo';
  const generated = 'mixin logo\n  img(src=logo)';
  const options = {
    lex: require('pugneum-lexer'),
    parse: require('pugneum-parser'),
    source,
    filename: '/virtual/main.pg',
    sources: {},
    resolve: () => '/virtual/data.txt',
    read: () => 'intro',
  };
  const root = link.assemble(
    load(parseSource(source, options), options),
    options,
  );
  apply(root, {make: generate(generated)}, options);
  const [wrapper] = root.nodes;
  root.nodes.splice(0, 1, ...wrapper.nodes);
  assert.equal(images(root, [generated]), 'intro<img src="logo">');
});

test('a retained child keeps its declaration when its parent adds another source', () => {
  const text = 'mixin card\n  img(src=x)';
  for (const prior of [true, false]) {
    const sources = {};
    const parent = apply(
      parse(':first'),
      {first: generate('p Parent')},
      {sources},
    );
    const child = apply(
      parse(':first'),
      {first: generate('p Child')},
      {sources},
    );
    const [card, more] = parse(':card\n:more').nodes;
    child.nodes.push(card);
    const filters = {card: generate(text), more: generate('p More')};
    if (prior) {
      apply(child, filters, {sources});
      child.nodes.push(card.nodes.pop());
    }
    parent.nodes.push(child, more);
    Object.freeze(sources);
    apply(parent, filters);
    if (!prior) child.nodes.push(card.nodes.pop());
    parent.nodes.splice(parent.nodes.indexOf(child), 1);
    const warnings = [];
    link.resolve(child, {filename, warnings});
    assert.deepEqual(
      warnings.map((w) => [w.code, w.source]),
      [['PUGNEUM:UNUSED_MIXIN', text]],
    );
    child.nodes.push(...parse('+card').nodes);
    assert.equal(images(child, [text]), '<p>Child</p><img src="x">');
    assert.equal(images(parent, []), '<p>Parent</p><p>More</p>');
  }
});

test('a plugin with its own filterer keeps its document after an outer failure', () => {
  const modules = [
    require.resolve('../'),
    require.resolve('pugneum-error/source-registry'),
  ];
  const cached = modules.map((key) => require.cache[key]);
  let plugin;
  try {
    for (const key of modules) delete require.cache[key];
    plugin = require('../');
  } finally {
    modules.forEach((key, i) => {
      require.cache[key] = cached[i];
    });
  }
  assert.notEqual(plugin, apply);
  const sources = {};
  const child = parse(':generate');
  const parent = parse(':generate\n:fail');
  const text = 'img(src=plugin)';
  const filters = {
    generate: generate('p Outer'),
    fail: {
      type: 'text',
      filter() {
        plugin(child, {generate: generate(text)}, {sources});
        throw Error('outer failure');
      },
    },
  };
  assert.throws(() => apply(parent, filters, {sources}), {
    code: 'PUGNEUM:FILTER_ERROR',
  });
  assert.equal(images(child, [text]), '<img src="plugin">');
  assert.equal(apply.sources(parent), undefined);
  assert.deepEqual(Reflect.ownKeys(sources), []);
});

test('filtering a tag fragment retains the generated frame in its containing tree', () => {
  const source = 'main\n  :make';
  for (const text of ['img(src=logo)', 'br invalid']) {
    const root = parse(source);
    const [tag] = root.nodes;
    const sources = {[filename]: source};
    assert.equal(apply(tag, {make: generate(text)}, {sources}), tag);
    const key = tag.block.nodes[0].filename;
    assert.equal(apply.sources(tag)[key], text);
    assert.equal(Object.hasOwn(sources, key), false);
    if (text === 'br invalid') {
      assert.throws(() => render(tag), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename: key,
        source: text,
      });
    } else {
      assert.equal(images(root, [text]), '<main><img src="logo"></main>');
      for (const overlay of [sources, {[key]: 'explicit frame'}]) {
        const warnings = [];
        link.resolve(link.assemble(root), {
          filename,
          warnings,
          sources: overlay,
        });
        assert.deepEqual(
          warnings.map((w) => [w.filename, w.source]),
          [[key, overlay[key] ?? text]],
        );
      }
    }
  }
});

test('a filtered tag keeps its source after its generated block is flattened', () => {
  const walk = require('pugneum-walker');
  const root = parse('main\n  :make');
  const [tag] = root.nodes;
  const source = 'br invalid';
  apply(tag, {make: generate(source)});
  const [wrapper] = tag.block.nodes;
  tag.block.nodes = wrapper.nodes;
  assert.equal(apply.sources(tag)[wrapper.filename], source);
  for (const output of [
    tag,
    root,
    walk(root, null, {clone: true}),
    link.resolve(link.assemble(root)),
  ]) {
    assert.throws(() => render(output), {
      code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
      filename: wrapper.filename,
      source,
    });
  }
});

test('new declarations survive flattening under an independently filtered child', () => {
  const walk = require('pugneum-walker');
  const source = 'mixin card\n  img(src=logo)';
  for (const outer of ['document', 'tag']) {
    const doc = parse(outer === 'tag' ? 'main' : '');
    const target = outer === 'tag' ? doc.nodes[0] : doc;
    const body = outer === 'tag' ? target.block : doc;
    body.nodes.push(...parse(':first').nodes);
    apply(target, {first: generate('p Parent')});
    const child = apply(parse(':seed'), {seed: generate('p Child')});
    const previous = apply.sources(child);
    body.nodes.push(child);
    child.nodes.push(...parse(':extra').nodes);
    apply(target, {extra: generate(source)});
    const wrapper = child.nodes.pop();
    child.nodes.push(...wrapper.nodes);
    assert.equal(apply.sources(child), previous);
    assert.equal(apply.sources(target)[wrapper.filename], source);
    for (const tree of [
      doc,
      walk(doc, null, {clone: true}),
      link.assemble(doc),
    ]) {
      const warnings = [];
      link.resolve(tree, {filename, warnings});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.source]),
        [['PUGNEUM:UNUSED_MIXIN', source]],
      );
    }
    child.nodes.push(...parse('+card').nodes);
    const html = '<p>Parent</p><p>Child</p><img src="logo">';
    assert.equal(
      images(doc, [source]),
      outer === 'tag' ? '<main>' + html + '</main>' : html,
    );
  }
});

test('ordinary generated children keep their registration under another publisher', () => {
  const walk = require('pugneum-walker');
  for (const outer of ['document', 'tag']) {
    const doc = parse(outer === 'tag' ? 'main' : '');
    const child = outer === 'tag' ? doc.nodes[0] : parse('');
    if (outer === 'document') doc.nodes.push(child);
    const body = outer === 'tag' ? child.block : child;
    body.nodes.push(...parse(':seed').nodes);
    apply(child, {seed: generate('p Prior')});
    const original = apply.sources(child);
    const source = 'br invalid';
    body.nodes.push(...parse(':extra').nodes);
    apply(doc, {extra: generate(source)});
    const wrapper = body.nodes.pop();
    body.nodes.push(...wrapper.nodes);
    assert.equal(apply.sources(child), original);
    assert.equal(apply.sources(doc)[wrapper.filename], source);
    for (const tree of [
      doc,
      walk(doc, null, {clone: true}),
      link.resolve(doc),
      link.assemble(doc),
    ]) {
      assert.throws(() => render(tree), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename: wrapper.filename,
        source,
      });
    }
  }
});

test('filtering a generated fragment preserves the sources of its earlier children', () => {
  for (const kind of ['tag', 'mixin', 'body']) {
    const start = kind === 'tag' ? 'main' : 'mixin card';
    const source = start + '\n  img(src=initial)';
    const extra = 'img(src=new)';
    const root = apply(parse(':make' + (kind === 'tag' ? '' : '\n+card')), {
      make: generate(source),
    });
    const first = root.nodes[0].nodes[0];
    first.block.nodes.push(...parse(':extra').nodes);
    apply(kind === 'body' ? first.block : first, {extra: generate(extra)});
    const pair = '<img src="initial"><img src="new">';
    for (const result of [root, link.assemble(root)]) {
      assert.equal(
        images(result, [source, extra]),
        kind === 'tag' ? '<main>' + pair + '</main>' : pair,
      );
    }
  }
});

test('a standalone mixin can retain generated sources on a single-node body', () => {
  const doc = parse('mixin card\n  main\n    :make\n+card');
  const [card] = doc.nodes;
  const [tag] = card.block.nodes;
  card.block = tag;
  const source = 'br invalid';
  apply(card, {make: generate(source)});
  const [wrapper] = tag.block.nodes;
  tag.block.nodes = wrapper.nodes;
  assert.equal(apply.sources(card), undefined);
  assert.throws(() => render(link.resolve(doc)), {
    code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    filename: wrapper.filename,
    source,
  });
});

test('filtering a shared mixin body leaves its surrounding declaration with the document', () => {
  const source = 'mixin card\n  p old';
  for (const direct of [false, true]) {
    const input = apply(parse(':make'), {make: generate(source)});
    input.nodes = input.nodes[0].nodes;
    input.nodes[0].block = apply(parse(':one'), {one: generate('p one')});
    const root = link.assemble(input);
    const [card] = root.nodes;
    const original = apply.sources(card);
    card.block.nodes.push(...parse(':two').nodes);
    apply(direct ? card : card.block, {two: generate('p two')});
    assert.equal(apply.sources(card), original);
    card.block = parse('p replacement');
    const warnings = [];
    link.resolve(root, {filename, warnings});
    assert.deepEqual(
      warnings.map((w) => [w.code, w.source]),
      [['PUGNEUM:UNUSED_MIXIN', source]],
    );
  }
});
