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
