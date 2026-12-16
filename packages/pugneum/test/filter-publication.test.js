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

test('new declarations stay with their document when the generated block is flattened', () => {
  const filename = 'host.pg';
  const text = 'mixin card\n  img(src=logo)';
  const filters = {
    make: {type: 'pugneum', filter: () => text},
    outer: {type: 'pugneum', filter: () => ':make'},
  };
  for (const prior of [false, true]) {
    for (const invocation of [':make', ':outer']) {
      const doc = prior ? generate('p Existing') : parseAt('');
      doc.nodes.push(...parseAt(invocation).nodes);
      filter(doc, filters);
      // Replace only transparent generated wrappers, retaining each child.
      while (doc.nodes.at(-1).type === 'Block') {
        const wrapper = doc.nodes.pop();
        doc.nodes.push(...wrapper.nodes);
      }
      const card = doc.nodes.at(-1);
      assert.equal(filter.sources(doc)[card.filename], text);
      const warnings = [];
      link.resolve(doc, {filename, warnings});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.source]),
        [['PUGNEUM:UNUSED_MIXIN', text]],
      );
      doc.nodes.push(...parseAt('+card').nodes);
      const called = [];
      const resolved = link.resolve(doc, {filename, warnings: called});
      assert.equal(
        render(resolved),
        (prior ? '<p>Existing</p>' : '') + '<img src="logo">',
      );
      assert.deepEqual(
        called.map((w) => [w.code, w.source, w.line, w.column]),
        [['PUGNEUM:IMG_WITHOUT_ALT', text, 2, 3]],
      );
    }
  }
});

test('linking keeps authored inputs and generated output distinct as metadata keys', () => {
  for (const sources of [{}, Object.freeze({'host.pg': ':make'})]) {
    const doc = generate('p Example', sources);
    const generated = filter.sources(doc);
    doc.input = sources;
    doc.output = generated;
    doc.info = new Map([
      [sources, 'input'],
      [generated, 'generated'],
    ]);
    for (const stage of [link.assemble, link.resolve]) {
      const copy = stage(doc, {sources});
      assert.equal(copy.info.size, 2);
      assert.equal(copy.info.get(copy.input), 'input');
      assert.equal(copy.info.get(copy.output), 'generated');
      assert.notEqual(copy.input, sources);
      assert.equal(copy.output, filter.sources(copy));
      assert.equal(Object.hasOwn(copy.input, doc.nodes[0].filename), false);
    }
    assert.deepEqual([...doc.info.keys()], [sources, generated]);
  }
});

test('a nested render can reuse its callback filename without replacing generated text', () => {
  const pg = require('../');
  const filename = 'host.pg';
  const output =
    ':piece\n  p Nested\n:probe\nimg(src=x)\nmixin idle\n  p Unused';
  for (const mode of ['facade', 'fresh', 'retained']) {
    const sources = {};
    const warnings = [];
    let physical, next;
    const filters = {
      make: {type: 'pugneum', filter: () => output},
      piece: {
        type: 'html',
        filter(body, attrs) {
          physical = attrs.filename;
          return pg.render(body, {filename: physical, sources, warnings: []});
        },
      },
      probe: {
        type: 'text',
        filter(_, attrs, {invocation}) {
          next = [attrs.filename, invocation.source];
          return '';
        },
      },
    };
    let html;
    if (mode === 'facade') {
      html = pg.render(':make', {filename, sources, warnings, filters});
    } else {
      const doc = mode === 'retained' ? generate('p Prior') : parseAt('');
      doc.nodes.push(...parseAt(':make').nodes);
      filter(doc, filters, {sources});
      const key = doc.nodes.at(-1).filename;
      assert.equal(filter.sources(doc)[key], output);
      assert.notEqual(key, physical);
      html = render(link.resolve(doc, {filename, warnings}));
    }
    assert.equal(
      html,
      (mode === 'retained' ? '<p>Prior</p>' : '') +
        '<p>Nested</p><img src="x">',
    );
    assert.equal(sources[physical], 'p Nested');
    assert.notEqual(next[0], physical);
    assert.equal(next[1], output);
    assert.deepEqual(
      warnings.map((w) => [w.code, w.filename, w.line, w.source]),
      [
        ['PUGNEUM:IMG_WITHOUT_ALT', next[0], 4, output],
        ['PUGNEUM:UNUSED_MIXIN', next[0], 5, output],
      ],
    );
  }
});

test('successive nested renders reserve every filename supplied to a callback', () => {
  const pg = require('../');
  for (const count of [1, 2, 4]) {
    const pieces = Array.from({length: count}, (_, i) => 'p Item' + i);
    const output =
      pieces.map((text) => ':piece\n  ' + text + '\n').join('') +
      ':probe\nimg(src=x)\nmixin idle\n  p Unused';
    const sources = {},
      warnings = [],
      names = [];
    let next;
    const filters = {
      make: {type: 'pugneum', filter: () => output},
      piece: {
        type: 'html',
        filter(body, {filename}) {
          names.push(filename);
          return pg.render(body, {filename, sources, warnings: []});
        },
      },
      probe: {
        type: 'text',
        filter(_, {filename}, {invocation}) {
          next = {filename, source: invocation.source};
          return '';
        },
      },
    };
    assert.equal(
      pg.render(':make', {filename: 'host.pg', sources, warnings, filters}),
      pieces.map((_, i) => '<p>Item' + i + '</p>').join('') + '<img src="x">',
    );
    assert.deepEqual(
      names.map((key) => sources[key]),
      pieces,
    );
    assert.equal(names.includes(next.filename), false);
    assert.equal(next.source, output);
    assert.deepEqual(
      warnings.map((w) => [w.code, w.filename, w.source, w.line]),
      [
        ['PUGNEUM:IMG_WITHOUT_ALT', next.filename, output, 2 * count + 2],
        ['PUGNEUM:UNUSED_MIXIN', next.filename, output, 2 * count + 3],
      ],
    );
  }
});

test('filtering a mixin commits the generated names selected inside its body', () => {
  const pg = require('../');
  const output = ':piece\n  p Inner\n:probe\nbr invalid';
  const source = 'mixin card\n  :make\n+card';
  for (const target of ['document', 'body', 'declaration']) {
    const opts = {source, filename: 'host.pg', sources: {}, warnings: []};
    const doc = parseAt(source);
    const [card] = doc.nodes;
    const root = {document: doc, body: card.block, declaration: card}[target];
    let physical, selected;
    filter(
      root,
      {
        make: {type: 'pugneum', filter: () => output},
        piece: {
          type: 'html',
          filter(body, {filename}) {
            physical = filename;
            return pg.render(body, {
              filename,
              sources: opts.sources,
              warnings: [],
            });
          },
        },
        probe: {
          type: 'text',
          filter(_, {filename}, {invocation}) {
            selected = filename;
            assert.equal(invocation.source, output);
            return '';
          },
        },
      },
      opts,
    );
    assert.equal(opts.sources[physical], 'p Inner');
    assert.notEqual(selected, physical);
    assert.equal(filter.sources(card), undefined);
    const [wrapper] = card.block.nodes;
    assert.equal(wrapper.filename, selected);
    for (const flatten of [false, true]) {
      if (flatten) card.block.nodes = wrapper.nodes;
      assert.throws(() => render(link.resolve(doc, opts), opts), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename: selected,
        source: output,
        line: 4,
      });
    }
  }
});

test('a nested render on a later pass reserves the existing generated frame', () => {
  const pg = require('../');
  const text = 'pre\n  | p Item\nimg(src=orig)\nmixin idle\n  p Unused';
  const filename = 'host.pg';
  const sources = {},
    warnings = [];
  const doc = generate(text, sources);
  const [wrapper] = doc.nodes;
  const [pre] = wrapper.nodes;
  const original = wrapper.filename;
  pre.type = 'Filter';
  pre.name = 'piece';
  filter(
    doc,
    {
      piece: {
        type: 'html',
        filter(body, attrs) {
          assert.equal(attrs.filename, original);
          return pg.render(body, {
            filename: attrs.filename,
            sources,
            warnings: [],
          });
        },
      },
    },
    {sources},
  );
  assert.equal(sources[original], 'p Item');
  assert.notEqual(wrapper.filename, original);
  assert.equal(filter.sources(doc)[wrapper.filename], text);
  assert.equal(
    render(link.resolve(doc, {filename, warnings, sources})),
    '<p>Item</p><img src="orig">',
  );
  assert.deepEqual(
    warnings.map((w) => [w.code, w.filename, w.line, w.source]),
    [
      ['PUGNEUM:IMG_WITHOUT_ALT', wrapper.filename, 3, text],
      ['PUGNEUM:UNUSED_MIXIN', wrapper.filename, 4, text],
    ],
  );
});

test('a reused filter root applies the new output allocation to its own coordinates', () => {
  const pg = require('../');
  const output = ':piece\n  p Inner\n:probe\nbr invalid';
  for (const reuse of [false, true]) {
    const [root] = parseAt(':old').nodes;
    if (reuse) {
      filter(root, {old: more});
      delete root.nodes;
    }
    Object.assign(root, parseAt(':make').nodes[0]);
    const sources = {};
    let selected;
    filter(
      root,
      {
        make: {type: 'pugneum', filter: () => output},
        piece: {
          type: 'html',
          filter(body, {filename}) {
            return pg.render(body, {filename, sources, warnings: []});
          },
        },
        probe: {
          type: 'text',
          filter(_, {filename}) {
            selected = filename;
            return '';
          },
        },
      },
      {sources},
    );
    assert.equal(filter.sources(root)[selected], output);
    assert.equal(root.filename, selected);
    assert.throws(() => render(root, {sources}), {
      code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
      filename: selected,
      line: 4,
      source: output,
    });
  }
});

test('a later pass moves flattened child coordinates with their generated source', () => {
  const pg = require('../');
  const doc = parseAt('');
  const child = generate('p Earlier');
  doc.nodes.push(child);
  const text = 'img(src=current)\npre\n  | p Item';
  child.nodes.push(...parseAt(':extra').nodes);
  filter(doc, {extra: {type: 'pugneum', filter: () => text}});
  const wrapper = child.nodes.pop();
  const [image, pre] = wrapper.nodes;
  child.nodes.push(image, pre);
  pre.type = 'Filter';
  pre.name = 'piece';
  const sources = {};
  filter(
    doc,
    {
      piece: {
        type: 'html',
        filter(body, {filename}) {
          return pg.render(body, {filename, sources, warnings: []});
        },
      },
    },
    {sources},
  );
  assert.equal(sources[wrapper.filename], 'p Item');
  assert.notEqual(image.filename, wrapper.filename);
  assert.equal(filter.sources(doc)[image.filename], text);
  const warnings = [];
  const result = link.resolve(doc, {filename: 'host.pg', warnings, sources});
  assert.equal(render(result), '<p>Earlier</p><img src="current"><p>Item</p>');
  assert.deepEqual(
    warnings.map((w) => [w.code, w.filename, w.source]),
    [['PUGNEUM:IMG_WITHOUT_ALT', image.filename, text]],
  );
});

test('a later nested render keeps generated children independent of the chosen filter root', () => {
  const pg = require('../');
  const text = 'pre\n  | p Item\nimg(src=orig)\nmixin idle\n  p Unused';
  for (const shape of ['document', 'child', 'tag']) {
    for (const extra of [false, true]) {
      const sources = {};
      const doc = parseAt(shape === 'tag' ? 'main\n  :make' : '');
      const child =
        shape === 'tag'
          ? filter(
              doc.nodes[0],
              {make: {type: 'pugneum', filter: () => text}},
              {sources},
            )
          : generate(text, sources);
      if (shape !== 'tag') doc.nodes.push(child);
      const [wrapper] = (shape === 'tag' ? child.block : child).nodes;
      const original = wrapper.filename;
      Object.assign(wrapper.nodes[0], {type: 'Filter', name: 'piece'});
      if (extra) wrapper.nodes.push(...parseAt(':more').nodes);
      filter(
        shape === 'child' ? child : doc,
        {
          piece: {
            type: 'html',
            filter(body, {filename}) {
              return pg.render(body, {filename, sources, warnings: []});
            },
          },
          more,
        },
        {sources},
      );
      assert.equal(sources[original], 'p Item');
      for (const stage of [link.resolve, link]) {
        const warnings = [];
        const linked = stage(doc, {filename: 'host.pg', sources, warnings});
        const html =
          '<p>Item</p><img src="orig">' + (extra ? '<p>More</p>' : '');
        assert.equal(
          render(linked),
          shape === 'tag' ? '<main>' + html + '</main>' : html,
        );
        assert.deepEqual(
          warnings.map((w) => [w.code, w.line, w.source]),
          [
            ['PUGNEUM:IMG_WITHOUT_ALT', 3, text],
            ['PUGNEUM:UNUSED_MIXIN', 4, text],
          ],
        );
        for (const warning of warnings)
          assert.notEqual(warning.filename, original);
      }
    }
  }
});

test('shared mixin bodies keep the generated source chosen at each call', () => {
  for (const shared of [false, true]) {
    for (const line of ['img(src=initial)', 'br bad']) {
      const source = 'mixin card\n  ' + line + '\n+card';
      const doc = generate(source);
      const [card] = doc.nodes[0].nodes;
      const [child] = card.block.nodes;
      card.block = generate('p Body');
      card.block.nodes.push(child);
      if (shared) {
        const [alias] = parseAt('mixin alias\n  p Unused').nodes;
        alias.block = card.block;
        doc.nodes.push(alias);
      }
      if (line === 'br bad') {
        for (const tree of [doc, link.resolve(doc)]) {
          assert.throws(() => render(tree), {
            code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
            line: 2,
            column: 3,
            source,
          });
        }
      } else {
        const warnings = [];
        assert.equal(
          render(link.resolve(doc, {warnings})),
          '<p>Body</p><img src="initial">',
        );
        assert.deepEqual(
          warnings
            .filter((w) => w.code === 'PUGNEUM:IMG_WITHOUT_ALT')
            .map((w) => [w.line, w.column, w.source]),
          [[2, 3, source]],
        );
      }
    }
  }
});

test('a shared body uses its own source for newly generated children', () => {
  const walk = require('pugneum-walker');
  for (const shared of [false, true]) {
    const doc = generate('mixin a\n  p Original\nmixin b\n  p Old\n+a\n+b');
    const [a, b] = doc.nodes[0].nodes;
    const source = 'img(src=x)';
    a.block.nodes = parseAt(':extra').nodes;
    filter(a.block, {extra: {type: 'pugneum', filter: () => source}});
    b.block = shared ? a.block : walk(a.block, null, {clone: true});
    const prior = filter(parseAt(':extra'), {
      extra: {type: 'pugneum', filter: () => 'p Prior'},
    });
    const root = parseAt('');
    root.nodes.push(prior, doc);
    const warnings = [];
    assert.equal(
      render(link.resolve(root, {warnings})),
      '<p>Prior</p><img src="x"><img src="x">',
    );
    assert.deepEqual(
      warnings.map((w) => [w.code, w.source]),
      [
        ['PUGNEUM:IMG_WITHOUT_ALT', source],
        ['PUGNEUM:IMG_WITHOUT_ALT', source],
      ],
    );
    assert.ok(warnings.every((w) => w.filename !== prior.nodes[0].filename));
  }
});

test('validation limits use a generated fragment coordinate before the child scope', () => {
  for (const stage of [
    render,
    link.resolve,
    link.assemble,
    (doc, opts) => filter(doc, {}, opts),
  ]) {
    const doc = generate('main');
    const [tag] = doc.nodes[0].nodes;
    tag.block.nodes.push(...parseAt(':extra').nodes);
    filter(tag, {extra: more});
    assert.throws(() => stage(doc, {compilationLimits: {astNodes: 4}}), {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      resource: 'astNodes',
      filename: tag.filename,
      line: 1,
      column: 1,
      source: 'main',
    });
    assert.equal(render(doc), '<main><p>More</p></main>');
  }
});

test('rewriting a generated invocation replaces its previous source selection', () => {
  const pg = require('../');
  const doc = generate('main\n  pre\n    | p Input');
  const [main] = doc.nodes[0].nodes;
  const [pre] = main.block.nodes;
  main.block.nodes.push(...parseAt(':more').nodes);
  filter(main, {more});
  Object.assign(pre, {type: 'Filter', name: 'redo'});
  const sources = {};
  const output = ':piece\n  p Inner\np Done';
  filter(
    doc,
    {
      redo: {type: 'pugneum', filter: () => output},
      piece: {
        type: 'html',
        filter(body, {filename}) {
          return pg.render(body, {filename, sources, warnings: []});
        },
      },
    },
    {sources},
  );
  assert.equal(pre.type, 'Block');
  assert.equal(pre.filename, pre.nodes[0].filename);
  assert.equal(filter.sources(doc)[pre.filename], output);
  assert.throws(() => render(doc, {compilationLimits: {astNodes: 8}}), {
    code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
    filename: pre.filename,
    source: output,
  });
  assert.equal(render(doc), '<main><p>Inner</p><p>Done</p><p>More</p></main>');
});

test('a preloaded physical filename and an explicit text override have distinct meanings', () => {
  const pg = require('../');
  const source = 'br invalid';
  const doc = generate(source);
  const key = doc.nodes[0].filename;
  const loaded = {};
  pg.render('p Authored', {filename: key, sources: loaded, warnings: []});
  assert.equal(loaded[key], 'p Authored');
  for (const sources of [loaded, {[key]: 'manual'}, {[key]: ''}]) {
    const tree = link.assemble(doc, {sources});
    const filename = tree.nodes[0].filename;
    assert.equal(filename === key, sources !== loaded);
    const text = sources === loaded ? source : sources[key];
    assert.equal(filter.sources(tree)[filename], text);
    if (sources === loaded)
      assert.equal(filter.sources(tree)[key], 'p Authored');
    assert.throws(() => render(tree), {
      code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
      filename,
      source: text,
    });
  }
});

test('reference image lowering preserves its source across later fragment filtering', () => {
  const walk = require('pugneum-walker');
  for (const reference of [false, true]) {
    const image = reference
      ? '| ![r #{label}]'
      : 'img(src=/logo alt="#{label}")';
    const text =
      'mixin logo(label)\n  main\n    ' +
      image +
      '\n+logo' +
      (reference ? '\nreferences\n  r /logo' : '');
    const doc = link.resolve(generate(text), {warnings: []});
    let main;
    walk(doc, (node) => {
      if (node.type === 'Tag' && node.name === 'main') main = node;
    });
    main.block.nodes.push(...parseAt(':more').nodes);
    filter(main, {more});
    const warnings = [];
    assert.equal(
      render(link.resolve(doc, {warnings})),
      '<main><img src="/logo"><p>More</p></main>',
    );
    assert.deepEqual(
      warnings.map((w) => [w.code, w.line, w.source]),
      [['PUGNEUM:IMG_WITHOUT_ALT', 3, text]],
    );
  }
});

test('a limit on a flattened generated child retains the enclosing document source', () => {
  const doc = parseAt('main\n  :seed');
  const [main] = doc.nodes;
  filter(main, {seed: more});
  main.block.nodes = parseAt(':make').nodes;
  const source = 'img(src=x)';
  filter(doc, {make: {type: 'pugneum', filter: () => source}});
  const [wrapper] = main.block.nodes;
  main.block.nodes = wrapper.nodes;
  for (const stage of [
    render,
    link.resolve,
    link.assemble,
    (tree, opts) => filter(tree, {}, opts),
  ]) {
    assert.throws(() => stage(doc, {compilationLimits: {astNodes: 5}}), {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      resource: 'astNodes',
      attempted: 6,
      filename: wrapper.filename,
      line: 1,
      column: 1,
      source,
    });
  }
});

test('a shared publisher can have a different enclosing source at each call', () => {
  for (const reverse of [false, true]) {
    const left = generate('mixin a\n  p Origin\n+a');
    const right = generate('mixin b\n  p Other\n+b');
    const [a] = left.nodes[0].nodes;
    const [b] = right.nodes[0].nodes;
    a.block.nodes = parseAt(':extra').nodes;
    const source = 'img(src=x)';
    filter(a.block, {extra: {type: 'pugneum', filter: () => source}});
    b.block = a.block;
    const root = parseAt('');
    root.nodes = reverse ? [right, left] : [left, right];
    const warnings = [];
    assert.equal(
      render(link.resolve(root, {warnings})),
      '<img src="x"><img src="x">',
    );
    assert.deepEqual(
      warnings.map((w) => [w.code, w.source]),
      [
        ['PUGNEUM:IMG_WITHOUT_ALT', source],
        ['PUGNEUM:IMG_WITHOUT_ALT', source],
      ],
    );
  }
});

test('variable substitutions keep the same generated frame as literal text', () => {
  const pg = require('../');
  for (const label of ['Value', '#{label}']) {
    for (const shared of [false, true]) {
      const source = 'mixin card(label)\n  main ' + label + '\n+card(Value)';
      const doc = generate(source);
      const [card] = doc.nodes[0].nodes;
      if (shared) {
        const [other] = parseAt('mixin other(label)\n  p Other').nodes;
        other.block = card.block;
        doc.nodes.push(other);
      }
      const sources = {};
      const name = card.filename;
      pg.render('p Side', {filename: name, sources, warnings: []});
      const result = link.resolve(doc, {sources, warnings: []});
      const [main] = result.nodes[0].nodes;
      assert.notEqual(main.filename, name);
      main.block.nodes.push(...parseAt(':more').nodes);
      filter(main, {more});
      const expected = {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        filename: main.filename,
        source,
        line: 2,
        column: label === 'Value' ? 8 : 10,
      };
      assert.throws(
        () => render(result, {compilationLimits: {outputBytes: 6}}),
        expected,
      );
      for (const stage of [
        link.assemble,
        link.resolve,
        render,
        (tree, opts) => filter(tree, {}, opts),
      ])
        assert.throws(
          () => stage(result, {compilationLimits: {astNodes: 8}}),
          expected,
        );
      assert.equal(render(result), '<main>Value<p>More</p></main>');
    }
  }
});

test('a caller block retained by slot selection keeps its generated location', () => {
  for (const stage of [link, link.resolve]) {
    const input =
      'mixin shell\n  main\n    block heading\n    block\n+shell\n  :child';
    const source = 'p Words';
    const doc = stage(
      filter(parseAt(input), {child: {type: 'pugneum', filter: () => source}}),
    );
    const [main] = doc.nodes;
    const [wrapper] = main.block.nodes;
    main.block.nodes.push(...parseAt(':more').nodes);
    filter(main, {more});
    for (const astNodes of [6, 8])
      assert.throws(() => render(doc, {compilationLimits: {astNodes}}), {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        source,
        filename: wrapper.filename,
        line: 1,
        column: 1,
      });
    assert.equal(render(doc), '<main><p>Words</p><p>More</p></main>');
  }
});

test('a shared body projects attribute locations independently of the tag', () => {
  const walk = require('pugneum-walker');
  for (const shared of [false, true]) {
    for (const parameter of ['value', 'missing']) {
      const source =
        'mixin card(value)\n  p(title="#{' + parameter + '}") A\n+card(OK)';
      const doc = generate(source);
      const [card] = doc.nodes[0].nodes;
      const [tag] = card.block.nodes;
      card.block = generate('a B');
      card.block.nodes[0].nodes[0].attrs.push(tag.attrs[0]);
      const [alias] = parseAt('mixin alias\n  p Unused').nodes;
      alias.block = shared ? card.block : walk(card.block, null, {clone: true});
      doc.nodes.push(alias);
      if (parameter === 'missing') {
        for (const stage of [link.resolve, render])
          assert.throws(() => stage(doc, {warnings: []}), {
            code: 'PUGNEUM:UNDEFINED_VARIABLE',
            source,
            line: 2,
            column: 5,
          });
      } else {
        const resolved = link.resolve(doc, {warnings: []});
        assert.equal(render(resolved), '<a title="OK">B</a>');
        const [a] = resolved.nodes[0].nodes[0].nodes;
        const map = filter.sources(resolved);
        assert.equal(map[a.filename], 'a B');
        assert.equal(map[a.attrs[0].filename], source);
      }
    }
  }
});

test('a shared generated body selects its enclosing file for old children', () => {
  const pg = require('../');
  for (const reverse of [false, true]) {
    const leftText = 'mixin badge\n  img(src=badge)\n+badge';
    for (const rightText of [leftText, leftText.replaceAll('badge', 'icon')]) {
      const left = generate(leftText);
      const right = generate(rightText);
      const [a] = left.nodes[0].nodes;
      const [b] = right.nodes[0].nodes;
      b.block = a.block;
      const sources = {};
      pg.render('p File', {filename: a.filename, sources, warnings: []});
      a.block.nodes.push(...parseAt(':more').nodes);
      filter(a.block, {more});
      const doc = parseAt('');
      doc.nodes = reverse ? [right, left] : [left, right];
      const warnings = [];
      const result = link.resolve(doc, {sources, warnings});
      assert.equal(render(result), '<img src="badge"><p>More</p>'.repeat(2));
      assert.deepEqual(
        warnings.map((w) => w.source),
        reverse ? [rightText, leftText] : [leftText, rightText],
      );
      assert.ok(warnings.every((w) => w.filename !== a.filename));
    }
  }
});

test('a loaded subtree keeps its physical coordinates inside a generated document', () => {
  const load = require('pugneum-loader');
  const walk = require('pugneum-walker');
  for (const stage of [link, link.resolve])
    for (const flatten of [false, true]) {
      const text = 'img(src=generated)';
      const doc = generate(text);
      const key = doc.nodes[0].filename;
      const source = ':where\nimg(src=physical)\nmixin lib\n  p library';
      const options = {
        filename: key,
        source,
        lex,
        parse,
        sources: {},
        canonicalize: (name) => name,
      };
      const file = load(parse(lex(source, options), options), options);
      const copied = walk(file, null, {clone: true});
      doc.nodes.push(...(flatten ? copied.nodes : [file]));
      const warnings = [];
      const opts = {filename: 'host.pg', warnings, sources: options.sources};
      let at;
      filter(
        doc,
        {
          where: {
            type: 'text',
            filter(_, attrs, {invocation}) {
              at = invocation;
              return attrs.filename === key ? 'physical' : 'generated';
            },
          },
        },
        opts,
      );
      assert.equal(at.source, source);
      assert.equal(at.filename, key);
      const linked = stage(doc, opts);
      assert.equal(
        render(linked),
        '<img src="generated">physical<img src="physical">',
      );
      assert.deepEqual(
        warnings.map((w) => [w.code, w.source]),
        [
          ['PUGNEUM:IMG_WITHOUT_ALT', text],
          ['PUGNEUM:IMG_WITHOUT_ALT', source],
        ],
      );
      assert.notEqual(warnings[0].filename, key);
      assert.equal(warnings[1].filename, key);
    }
});

test('a scalar pass retains earlier and later physical reservations alike', () => {
  const pg = require('../');
  for (const earlier of [true, false]) {
    const sources = {};
    const text = 'pre\nimg(src=x)';
    const doc = generate(text);
    const [wrapper] = doc.nodes;
    const key = wrapper.filename;
    const [pre] = wrapper.nodes;
    Object.assign(pre, {type: 'Filter', name: 'check'});
    const publish = () =>
      pg.render('p Loaded', {filename: key, sources, warnings: []});
    if (earlier) publish();
    filter(
      doc,
      {
        check: {
          type: 'text',
          filter() {
            if (!earlier) publish();
            return 'ok';
          },
        },
      },
      {sources},
    );
    const name = wrapper.filename;
    assert.notEqual(name, key);
    assert.equal(pre.filename, name);
    assert.equal(filter.sources(doc)[key], 'p Loaded');
    assert.equal(filter.sources(doc)[name], text);
    for (const value of [undefined, 'Chosen']) {
      const warnings = [];
      link.resolve(doc, {
        warnings,
        sources: value ? {[name]: value} : undefined,
      });
      assert.deepEqual(
        warnings.map((w) => [w.source, w.filename]),
        [[value ?? text, name]],
      );
    }
  }
});

test('early serialization keeps the child scope of a separately filtered body', () => {
  const pg = require('../');
  for (const separate of [true, false])
    for (const [source, code] of [
      ['br bad', 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT'],
      ['p @[ref]', 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT'],
    ]) {
      const doc = generate('pre\n  p Old');
      const [pre] = doc.nodes[0].nodes;
      pre.block.nodes.push(...parseAt(':inner').nodes);
      filter(separate ? pre.block : doc, {
        inner: {type: 'pugneum', filter: () => source},
      });
      const wrapper = pre.block.nodes[1];
      const sources = {};
      pg.render('p Physical', {
        filename: wrapper.filename,
        sources,
        warnings: [],
      });
      const [outer] = parseAt(':wrap').nodes;
      outer.block = pre.block;
      doc.nodes[0].nodes = [outer];
      let calls = 0;
      const run = () =>
        filter(
          doc,
          {
            wrap: {
              type: 'html',
              filter(value) {
                calls++;
                return value;
              },
            },
          },
          {sources},
        );
      assert.throws(run, (e) => {
        assert.equal(e.code, code);
        assert.equal(e.source, source);
        assert.notEqual(e.filename, wrapper.filename);
        return true;
      });
      assert.equal(calls, 0);
      assert.equal(outer.type, 'Filter');
      wrapper.nodes = parseAt('p Good').nodes;
      assert.equal(render(run()), '<p>Old</p><p>Good</p>');
      assert.equal(calls, 1);
    }
});

test('nested renders and generated warnings reach the collector under distinct names', () => {
  const pg = require('../');
  const child = 'p(title=“Inner”) Inner';
  const text =
    'p(title=“Outer”) Outer\n:piece\n  ' + child + '\nimg(src=outer)';
  for (const fail of [false, true])
    for (const warnings of [[], pg.createWarningCollector()]) {
      const sources = {};
      let key;
      const filters = {
        make: {type: 'pugneum', filter: () => text},
        piece: {
          type: 'html',
          filter(body, {filename}) {
            key = filename;
            return pg.render(body, {filename, sources, warnings});
          },
        },
        late: {type: 'pugneum', filter: () => 'p @[broken'},
      };
      const run = () =>
        pg.render(fail ? ':make\n:late' : ':make', {
          filename: 'host.pg',
          filters,
          sources,
          warnings,
          compilationLimits: {diagnostics: 2},
        });
      if (fail) assert.throws(run, {code: 'PUGNEUM:NO_END_BRACKET'});
      else
        assert.equal(
          run(),
          '<p title="“Outer”">Outer</p><p title="“Inner”">Inner</p><img src="outer">',
        );
      const quote = 'PUGNEUM:TYPOGRAPHIC_QUOTE_DELIMITER';
      const expected = [
        [quote, child],
        [quote, text],
      ];
      if (!fail) expected.push(['PUGNEUM:IMG_WITHOUT_ALT', text]);
      assert.deepEqual(
        warnings.map((w) => [w.code, w.source]),
        expected,
      );
      assert.equal(warnings[0].filename, key);
      const name = warnings[1].filename;
      assert.notEqual(name, key);
      assert.equal(warnings[1].toJSON().location.filename, name);
      assert.ok(warnings[1].message.startsWith(name + ':1:9'));
      if (!fail) assert.equal(warnings[2].filename, name);
      assert.equal(sources[key], child);
    }
});

test('warnings from early serialization follow later loader reservations', () => {
  const pg = require('../');
  const text = 'mixin idle\n  p Never\np(title=“Outer”) Contents';
  const input = ':wrap:make\n:reserve';
  const make = {type: 'pugneum', filter: () => text};
  const wrap = {type: 'html', filter: (s) => s};
  const first = [];
  filter(parseAt(':wrap:make'), {make, wrap}, {warnings: first});
  const key = first[0].filename;
  const sources = {};
  const warnings = pg.createWarningCollector();
  const reserve = {
    type: 'text',
    filter() {
      pg.render('p File', {filename: key, sources, warnings: []});
      return '';
    },
  };
  const doc = filter(
    parseAt(input),
    {make, wrap, reserve},
    {
      sources,
      warnings,
      filename: 'host.pg',
      compilationLimits: {diagnostics: 2},
    },
  );
  const name = warnings[0].filename;
  assert.equal(filter.sources(doc)[key], 'p File');
  assert.equal(filter.sources(doc)[name], text);
  assert.deepEqual(
    warnings.map((w) => [w.code, w.filename, w.source]),
    [
      ['PUGNEUM:TYPOGRAPHIC_QUOTE_DELIMITER', name, text],
      ['PUGNEUM:UNUSED_MIXIN', name, text],
    ],
  );
  assert.equal(render(doc), '<p title="“Outer”">Contents</p>');
});

test('pending filter warnings consume the budget immediately and publish once', () => {
  const pg = require('../');
  const warnings = pg.createWarningCollector();
  const input = ':make\n:after';
  const text = 'p(x=“A”) A\np(x=“B”) B';
  const doc = parseAt(input);
  let reached = false;
  const filters = {
    make: {type: 'pugneum', filter: () => text},
    after: {
      type: 'text',
      filter() {
        reached = true;
        return '';
      },
    },
  };
  const run = () =>
    filter(doc, filters, {warnings, compilationLimits: {diagnostics: 1}});
  assert.throws(run, {
    code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
    resource: 'diagnostics',
    attempted: 2,
    line: 2,
    source: text,
  });
  assert.equal(reached, false);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].line, 1);
  assert.equal(doc.nodes[0].type, 'Filter');
  filters.make.filter = () => 'p(x=“A”) A';
  run();
  assert.equal(reached, true);
  assert.equal(warnings.length, 1);
});

test('definition warnings select the record source inside a shared mixin', () => {
  for (const [kind, local, moved] of [
    ['references', 'here /here', 'old /old'],
    ['footnotes', 'here More', 'old Words'],
  ]) {
    const source = 'mixin c\n  ' + kind + '\n    ' + moved + '\n+c';
    const child = kind + '\n  ' + local;
    const doc = generate(source);
    const [card] = doc.nodes[0].nodes;
    const [old] = card.block.nodes[0].definitions;
    card.block = generate(child);
    card.block.nodes[0].nodes[0].definitions.push(old);
    const [alias] = parseAt('mixin alias\n  p Unused').nodes;
    alias.block = card.block;
    doc.nodes.push(alias);
    const warnings = [];
    assert.equal(render(link.resolve(doc, {warnings})), '');
    assert.deepEqual(
      warnings.map((w) => [w.line, w.source]),
      [
        [2, child],
        [3, source],
      ],
    );
  }
});

test('a throwing collector cannot leave a published filter rewrite on failure', () => {
  const text = 'p(title=“A”) Words';
  for (const failedParse of [false, true]) {
    const doc = parseAt(failedParse ? ':make\n:late' : ':make');
    const [invocation] = doc.nodes;
    const filters = {
      make: {type: 'pugneum', filter: () => text},
      late: {type: 'pugneum', filter: () => 'p @[broken'},
    };
    const failure = new Error('collector failed');
    const sink = [];
    let calls = 0;
    Object.defineProperty(sink, 'push', {
      value(warning) {
        assert.equal(this, sink);
        assert.equal(warning.source, text);
        calls++;
        throw failure;
      },
    });
    assert.throws(
      () => filter(doc, filters, {warnings: sink}),
      failedParse ? {code: 'PUGNEUM:NO_END_BRACKET'} : (e) => e === failure,
    );
    assert.equal(calls, 1);
    assert.equal(filter.sources(doc), undefined);
    assert.equal(doc.nodes[0], invocation);
    assert.equal(invocation.type, 'Filter');
    filters.late = more;
    const warnings = [];
    filter(doc, filters, {warnings});
    assert.equal(warnings.length, 1);
    assert.equal(filter.sources(doc)[warnings[0].filename], text);
  }
});

test('an omitted collector still enforces the generated warning budget', () => {
  const source = 'p(x=“A”) A';
  const doc = parseAt(':make');
  assert.throws(
    () =>
      filter(
        doc,
        {make: {type: 'pugneum', filter: () => source}},
        {compilationLimits: {diagnostics: 0}},
      ),
    {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      resource: 'diagnostics',
      source,
      attempted: 1,
    },
  );
  assert.equal(doc.nodes[0].type, 'Filter');
});

test('a serialized fragment keeps a diagnostic name after its publisher is consumed', () => {
  const pg = require('../');
  const source = 'mixin idle\n  p Never\np Test';
  for (const fail of [false, true])
    for (const earlier of [false, true]) {
      const child = generate(source);
      const key = child.nodes[0].filename;
      const sources = {};
      const warnings = pg.createWarningCollector();
      const claim = () =>
        pg.render('p Loaded', {filename: key, sources, warnings: []});
      if (earlier) claim();
      const doc = parseAt(':wrap\n:claim');
      doc.nodes[0].block = child;
      const filters = {
        wrap: {type: 'html', filter: (s) => s},
        claim: {
          type: 'text',
          filter() {
            if (!earlier) claim();
            if (fail) throw new Error('stop');
            return '';
          },
        },
      };
      const run = () =>
        filter(doc, filters, {filename: 'host.pg', sources, warnings});
      if (fail) assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR'});
      else assert.equal(render(run()), '<p>Test</p>');
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        [['PUGNEUM:UNUSED_MIXIN', key + ' [fragment 2]', source]],
      );
      assert.equal(sources[key], 'p Loaded');
    }
});

test('include callbacks and errors retain the physical invocation inside a generator', () => {
  const load = require('pugneum-loader');
  for (const fallback of [false, true]) {
    const doc = generate('p Generated');
    const filename = doc.nodes[0].filename;
    const source = 'include:outer:inner data.txt\n:where';
    const options = {
      filename,
      source,
      sources: {},
      lex,
      parse,
      canonicalize: (name) => name,
      resolve: (name) => name,
      read: () => 'Input',
      allowUncontainedPathsForTrustedInput: true,
    };
    const file = load(parse(lex(source, options), options), options);
    const [raw] = file.nodes;
    if (fallback) delete raw.filters[1].filename;
    doc.nodes.push(file);
    const seen = [];
    const where = {
      type: 'text',
      filter(text, attrs, {invocation}) {
        seen.push([attrs.filename, invocation]);
        return text + (invocation.source === source ? 'File' : 'Wrong');
      },
    };
    const run = (inner) =>
      filter(doc, {inner, outer: where, where}, {sources: options.sources});
    const location = {filename, source, line: 1, column: 14};
    assert.throws(() => run(null), {
      code: 'PUGNEUM:INVALID_FILTER_DESCRIPTOR',
      ...location,
    });
    assert.throws(
      () =>
        run({
          type: 'text',
          filter() {
            throw new Error('stop');
          },
        }),
      {code: 'PUGNEUM:FILTER_ERROR', ...location},
    );
    assert.equal(file.nodes[0], raw);
    assert.equal(raw.type, 'RawInclude');
    assert.equal(render(run(where)), '<p>Generated</p>InputFileFileFile');
    assert.deepEqual(seen, [
      ['data.txt', location],
      ['data.txt', {...location, column: 8}],
      [filename, {filename, source, line: 2, column: 1}],
    ]);
  }
});

test('a filter pass retains physical conflicts in independent child documents', () => {
  const pg = require('../');
  for (const type of ['text', 'html', 'pugneum'])
    for (const bound of [false, true])
      for (const earlier of [false, true]) {
        const source = 'img(src=generated)';
        const file = 'img(src=physical)';
        const doc = bound
          ? filter(parseAt(':host'), {
              host: {type: 'pugneum', filter: () => 'p Host'},
            })
          : parseAt('');
        const child = generate(source);
        const original = filter.sources(child);
        const key = child.nodes[0].filename;
        doc.nodes.push(child, ...parseAt(':check').nodes);
        const sources = {};
        const warnings = pg.createWarningCollector();
        const claim = () => pg.render(file, {filename: key, sources, warnings});
        if (earlier) claim();
        filter(
          doc,
          {
            check: {
              type,
              filter() {
                if (!earlier) claim();
                return type === 'pugneum' ? '| ok' : 'ok';
              },
            },
          },
          {sources, warnings},
        );
        const linked = link.resolve(doc, {warnings});
        assert.equal(
          render(linked),
          (bound ? '<p>Host</p>' : '') + '<img src="generated">ok',
        );
        assert.deepEqual(
          warnings.map((w) => w.source),
          [file, source],
        );
        assert.equal(warnings[0].filename, key);
        const name = warnings[1].filename;
        assert.notEqual(name, key);
        assert.equal(filter.sources(doc)[key], file);
        assert.equal(filter.sources(doc)[name], source);
        assert.equal(child.nodes[0].filename, key);
        assert.equal(filter.sources(child), original);
      }
});

test('cached dependency hooks capture settled warnings before deduplication', () => {
  const load = require('pugneum-loader');
  const pg = require('../');
  const {createCompilationContext} = require('pugneum-error');
  for (const cached of [false, true])
    for (const dedup of [false, true]) {
      const warnings = dedup ? pg.createWarningCollector() : [];
      const source = 'include side.pg\ninclude side.pg';
      const generated = 'p(title=“A”) Hello';
      const compilationContext = createCompilationContext({diagnostics: 2});
      let calls = 0;
      const options = {
        filename: 'host.pg',
        source,
        lex,
        warnings,
        compilationContext,
        dependencyCache: cached ? new Map() : undefined,
        resolve: (s) => s,
        canonicalize: (s) => s,
        read: () => ':make',
        allowUncontainedPathsForTrustedInput: true,
        parse(tokens, opts) {
          calls++;
          return filter(
            parse(tokens, opts),
            {make: {type: 'pugneum', filter: () => generated}},
            opts,
          );
        },
      };
      const doc = load(parseAt(source), options);
      assert.equal(render(link(doc)), '<p title="“A”">Hello</p>'.repeat(2));
      assert.equal(calls, cached ? 1 : 2);
      assert.equal(compilationContext.snapshot().used.diagnostics, 2);
      assert.equal(warnings.length, dedup ? 1 : 2);
      for (const warning of warnings) {
        assert.equal(warning.code, 'PUGNEUM:TYPOGRAPHIC_QUOTE_DELIMITER');
        assert.equal(warning.source, generated);
      }
      if (!dedup) assert.notEqual(warnings[0], warnings[1]);
      assert.throws(() => load(parseAt(source), options), {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        resource: 'diagnostics',
        attempted: 3,
      });
      assert.equal(warnings.length, dedup ? 1 : 2);
    }
});

test('explicit excerpts keep the same warning identity after serialization', () => {
  const pg = require('../');
  for (const physical of [false, true])
    for (const excerpt of ['Chosen', '']) {
      const child = generate('mixin idle\n  p Never\np A');
      const key = child.nodes[0].filename;
      const sources = {};
      if (physical) pg.render('p File', {filename: key, sources, warnings: []});
      const name = physical ? key + ' [fragment 2]' : key;
      Object.defineProperty(sources, name, {
        get() {
          assert.equal(this, sources);
          return excerpt;
        },
      });
      const warnings = pg.createWarningCollector();
      const opts = {filename: 'host.pg', sources, warnings};
      assert.equal(render(child, opts), '<p>A</p>');
      const doc = parseAt(':wrap');
      doc.nodes[0].block = child;
      filter(doc, {wrap: {type: 'html', filter: (s) => s}}, opts);
      assert.equal(render(doc), '<p>A</p>');
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        [['PUGNEUM:UNUSED_MIXIN', name, excerpt]],
      );
    }
});

test('selecting a loaded entry retains its own unused mixin across link stages', () => {
  const load = require('pugneum-loader');
  const library = 'mixin library\n  p Library';
  const local = 'mixin local\n  p Local';
  for (const generatedRoot of [false, true]) {
    const doc = generatedRoot
      ? filter(parseAt(':make').nodes[0], {
          make: {type: 'pugneum', filter: () => library},
        })
      : generate(library);
    const filename = generatedRoot ? doc.filename : doc.nodes[0].filename;
    const options = {
      filename,
      source: local,
      sources: {},
      lex,
      parse,
      canonicalize: (s) => s,
    };
    doc.nodes.push(load(parse(lex(local, options), options), options));
    for (const stage of [
      link,
      link.resolve,
      render,
      (tree, opts) => link.resolve(link.assemble(tree, opts), opts),
    ]) {
      const warnings = [];
      stage(doc, {...options, warnings});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        [
          [
            'PUGNEUM:UNUSED_MIXIN',
            generatedRoot ? filename + ' [fragment 2]' : filename,
            generatedRoot ? library : local,
          ],
        ],
      );
    }
  }
});

test('settling a warning selects the excerpt at the final filename', () => {
  const pg = require('../');
  for (const nested of [false, true])
    for (const excerpt of ['', 'Chosen']) {
      const text = nested
        ? 'mixin idle\n  p Never\np(title=“A”) Body'
        : 'img(src=“x”)';
      const input = nested ? ':wrap:make' : ':make';
      const make = {type: 'pugneum', filter: () => text};
      const wrap = {type: 'html', filter: (s) => s};
      const first = [];
      const filename = 'host.pg';
      const html = pg.render(input, {
        filename,
        filters: {make, wrap},
        warnings: first,
      });
      const key = first[0].filename;
      const name = key + ' [fragment 2]';
      const sources = {};
      Object.defineProperty(sources, name, {
        get() {
          assert.equal(this, sources);
          return excerpt;
        },
      });
      const warnings = [];
      const claim = {
        type: 'text',
        filter() {
          pg.render('p Physical', {filename: key, sources, warnings: []});
          return '';
        },
      };
      assert.equal(
        pg.render(input + '\n:claim', {
          filename,
          sources,
          warnings,
          filters: {make, wrap, claim},
        }),
        html,
      );
      assert.equal(warnings.length, 2);
      for (const warning of warnings) {
        assert.equal(warning.filename, name);
        assert.equal(warning.source, excerpt);
        assert.equal(warning.toJSON({includeSource: true}).source, excerpt);
        const expected = require('pugneum-error').warning(
          warning.code.slice('PUGNEUM:'.length),
          warning.msg,
          {
            filename: name,
            line: warning.line,
            column: warning.column,
            source: excerpt,
          },
        );
        assert.equal(warning.message, expected.message);
      }
    }
});

test('nested serialization uses the generated document entry when selecting unused mixins', () => {
  const load = require('pugneum-loader');
  for (const claimed of [true, false])
    for (const explicit of [true, false]) {
      const source = 'pre\n  mixin idle\n    p Never\n  p Live';
      const doc = filter(parseAt(':make').nodes[0], {
        make: {type: 'pugneum', filter: () => source},
      });
      const [pre] = doc.nodes;
      const key = doc.filename;
      const options = {
        filename: claimed ? key : 'lib.pg',
        source: 'mixin lib\n  p FromFile',
        sources: {},
        lex,
        parse,
        canonicalize: (s) => s,
      };
      pre.block.nodes.push(
        load(parse(lex(options.source, options), options), options),
      );
      Object.assign(pre, {type: 'Filter', name: 'wrap'});
      const warnings = [];
      filter(
        doc,
        {wrap: {type: 'html', filter: (s) => s}},
        {
          filename: explicit ? key : undefined,
          sources: options.sources,
          warnings,
        },
      );
      assert.equal(render(doc), '<p>Live</p>');
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        [['PUGNEUM:UNUSED_MIXIN', doc.filename, source]],
      );
      assert.equal(doc.filename === key, !claimed);
    }
});

test('a previously loaded file retains its identity without a second source string', () => {
  const pg = require('../');
  const load = require('pugneum-loader');
  const generated = 'img(src=generated)';
  const physical = 'img(src=physical)';
  for (const explicit of [false, true]) {
    const doc = generate(generated);
    const filename = doc.nodes[0].filename;
    const sources = {};
    pg.render(physical, {sources, filename, warnings: []});
    const file = parse(lex(physical, {filename}), {filename});
    doc.nodes.push(
      load(file, {
        lex,
        parse,
        sources,
        filename: explicit ? filename : undefined,
        canonicalize: (s) => s,
      }),
    );
    const warnings = [];
    link.resolve(doc, {sources, warnings});
    assert.deepEqual(
      warnings.map((w) => w.source),
      [generated, physical],
    );
    assert.equal(warnings[1].filename, filename);
    assert.notEqual(warnings[0].filename, filename);
  }
});

test('a copied registration follows a shared body across prior filename allocations', () => {
  const pg = require('../');
  const walk = require('pugneum-walker');
  for (const copied of [true, false])
    for (const earlier of [true, false])
      for (const reverse of [false, true]) {
        const source = 'mixin card\n  img(src=generated)\n+card';
        const left = generate(source);
        const filename = left.nodes[0].filename;
        const sources = {};
        pg.render('p File', {filename, sources, warnings: []});
        const right = link.assemble(left, earlier ? {sources} : {});
        const [a] = left.nodes[0].nodes;
        const [b] = right.nodes[0].nodes;
        a.block.nodes.push(...parseAt(':more').nodes);
        filter(a.block, {more});
        b.block = copied ? walk(a.block, null, {clone: true}) : a.block;
        const doc = parseAt('');
        doc.nodes = reverse ? [right, left] : [left, right];
        for (const stage of copied ? [link.resolve, link] : [link.resolve]) {
          const warnings = [];
          const output = stage(doc, {sources, warnings});
          const name = filename + ' [fragment 2]';
          assert.equal(
            render(output),
            '<img src="generated"><p>More</p>'.repeat(2),
          );
          assert.equal(filter.sources(output)[name], source);
          assert.deepEqual(
            warnings.map((w) => [w.filename, w.line, w.source]),
            Array(2).fill([name, 2, source]),
          );
          assert.equal(a.block.nodes[0].filename, filename);
        }
      }
});

test('a renamed child returning to its original publisher keeps its source across stages', () => {
  const pg = require('../');
  for (const line of ['br bad', 'img(src=copy)'])
    for (const edited of [false, true]) {
      const source = 'mixin card\n  ' + line + '\n+card';
      const doc = generate(source);
      const key = doc.nodes[0].filename;
      const sources = {};
      pg.render('p File', {filename: key, sources, warnings: []});
      const copy = link.assemble(doc, {sources});
      const [a] = doc.nodes[0].nodes;
      const [b] = copy.nodes[0].nodes;
      a.block = b.block;
      const [tag] = a.block.nodes;
      const file = edited ? 'manual.pg' : tag.filename;
      if (edited) tag.filename = file;
      pg.render('p Another', {filename: file, sources, warnings: []});
      const expected = edited ? 'p Another' : source;
      const filename = edited ? file : key + ' [fragment 3]';
      if (line === 'br bad') {
        for (const tree of [
          doc,
          link.assemble(doc, {sources}),
          link.resolve(doc, {sources}),
        ])
          assert.throws(() => render(tree, {sources}), {
            code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
            filename,
            source: expected,
          });
      } else {
        const warnings = [];
        assert.equal(
          render(link(doc, {warnings, sources})),
          '<img src="copy">',
        );
        assert.deepEqual(
          warnings.map((w) => [w.filename, w.source]),
          [[filename, expected]],
        );
      }
      assert.equal(tag.filename, file);
    }
});

test('a filter sees the same registered body before and after a copy receives a new name', () => {
  const pg = require('../');
  for (const reverse of [true, false])
    for (const move of ['body', 'filter']) {
      const source = 'pre\n  | hello';
      const left = generate(source);
      const key = left.nodes[0].filename;
      const sources = {};
      pg.render('p File', {filename: key, sources, warnings: []});
      const right = link.assemble(left, {sources});
      const [sender, recipient] = reverse ? [right, left] : [left, right];
      const [tag] = recipient.nodes[0].nodes;
      const [other] = sender.nodes[0].nodes;
      if (move === 'body') tag.block = other.block;
      else recipient.nodes[0].nodes = [other];
      Object.assign(move === 'body' ? tag : other, {
        type: 'Filter',
        name: 'read',
      });
      const calls = [];
      const read = {
        type: 'text',
        filter(s, attrs, {invocation, body}) {
          calls.push([
            attrs.filename,
            invocation.filename,
            invocation.source,
            body.filename,
            body.source,
            body.line,
          ]);
          return s;
        },
      };
      filter(recipient, {read}, {sources});
      const name = key + ' [fragment 2]';
      assert.deepEqual(calls, [[name, name, source, name, source, 2]]);
      assert.equal(render(recipient), 'hello');
    }
});
