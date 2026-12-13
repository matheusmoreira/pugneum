'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const link = require('pugneum-linker');
const filter = require('pugneum-filterer');
const pg = require('../');

const block = (...nodes) => ({type: 'Block', nodes});
const text = (val) => ({type: 'Text', val});

test('a cleared root frame blocks obsolete sources from nested fragments', () => {
  const render = require('pugneum-renderer');
  const filename = 'part.pg';
  const at = (s, filename) => parse(lex(s, {filename}), {filename});
  const make = {type: 'pugneum', filter: () => 'p Item'};
  for (const frame of [undefined, '', 'current source']) {
    const previous = filter(
      at(':make', filename),
      {make},
      {
        sources: {[filename]: ':make'},
      },
    );
    const sources = {};
    const bytes = Buffer.from('img(src=x)\nbr bad');
    bytes[0] = 0xff;
    const file = load(parse(lex('include:text bytes.bin')), {
      lex,
      parse,
      sources,
      resolve: () => filename,
      read: () => bytes,
    }).nodes[0].file;
    file.raw[0] = 0x69;
    const current = at(file.str, filename);
    if (frame !== undefined) sources[filename] = frame;
    const root = filter(at(':make', 'parent.pg'), {make});
    root.nodes.push(current, previous, ...at(':make', 'extra.pg').nodes);
    filter(root, {make}, {sources});
    const retained = filter.sources(root);
    assert.equal(retained[filename], frame);
    for (const input of [root, link.assemble(root)]) {
      const warnings = [];
      const resolved = link.resolve(input, {warnings});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.source]),
        [['PUGNEUM:IMG_WITHOUT_ALT', frame ?? '']],
      );
      assert.equal(
        Object.hasOwn(filter.sources(resolved), filename),
        frame !== undefined,
      );
      assert.throws(() => render(input), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename,
        source: frame ?? '',
      });
      assert.throws(() => render(input, {sources: {[filename]: 'override'}}), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename,
        source: 'override',
      });
    }
    assert.equal(filter.sources(previous)[filename], ':make');
  }
});

test('resolved syntax fragments keep literal attribute values across later stages', () => {
  const render = require('pugneum-renderer');
  for (const name of ['title', 'class', 'id']) {
    const part = link.resolve(parse(lex(`p(${name}="\\#{literal}")`)));
    const expected = `<p ${name}="#{literal}"></p>`;
    assert.equal(render(part), expected);
    assert.equal(render(link.resolve(part)), expected);
    const filters = {
      reuse: {type: 'syntax', filter: () => [part]},
      outer: {type: 'html', filter: (input) => input},
    };
    for (const source of [
      ':reuse',
      ':outer:reuse',
      'mixin wrapper(literal)\n  :reuse\n+wrapper(BOUND)',
      'mixin wrapper(literal)\n  :outer:reuse\n+wrapper(BOUND)',
    ])
      assert.equal(pg.render(source, {filters}), expected, source);
    assert.equal(render(part), expected);
  }

  const filters = {
    reuse: {
      type: 'syntax',
      filter: () => [parse(lex('p(title="#{literal}")'))],
    },
    outer: {type: 'html', filter: (input) => input},
  };
  assert.equal(
    pg.render('mixin wrapper(literal)\n  :reuse\n+wrapper(BOUND)', {filters}),
    '<p title="BOUND"></p>',
  );
  assert.throws(() => pg.render(':reuse', {filters}), {
    code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
  });
  assert.throws(() => pg.render(':outer:reuse', {filters}), {
    code: 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT',
  });
});

test('image alternatives keep resolved annotation encoding literal', () => {
  const part = link.resolve(
    parse(
      lex(
        'math\n  annotation-xml(encoding="\\#{literal}")\n    img(alt=WRONG) Body',
      ),
    ),
  );
  const filters = {
    reuse: {
      type: 'syntax',
      filter: () => [
        {type: 'ReferenceImage', name: 'pic', attrs: [], block: part},
      ],
    },
  };
  for (const source of [
    ':reuse',
    'mixin wrapper(literal)\n  :reuse\n+wrapper(text/html)',
  ])
    assert.equal(
      pg.render('references\n  pic /p\n' + source, {filters}),
      '<img src="/p" alt="Body">',
    );
});

test('early filter serialization retains enclosing fragment names and source overrides', () => {
  const filename = 'part.pg';
  const options = {filename};
  const fragment = (source) =>
    filter(parse(lex(':make', options), options), {
      make: {type: 'pugneum', filter: () => source},
      probe: {type: 'text', filter: (input) => input},
    });
  for (const [tail, code] of [
    ['br bad', 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT'],
    ['p @[missing]', 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT'],
    ['p(title="#{missing}")', 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT'],
  ]) {
    for (const inside of [false, true]) {
      const first = fragment('p First');
      const second = fragment(':probe\n' + tail);
      const key = second.nodes[0].filename;
      const expected = key + ' [fragment 2]';
      second.nodes[0].nodes[0] = parse(lex(':probe', {filename: key}), {
        filename: key,
      }).nodes[0];
      const outer = {
        type: 'Filter',
        name: 'outer',
        attrs: [],
        block: block(...(inside ? [first, second] : [second])),
      };
      const seen = [];
      assert.throws(
        () =>
          pg.render(':host', {
            sources: {[expected]: 'Second override'},
            filters: {
              host: {
                type: 'syntax',
                filter: () => (inside ? [outer] : [first, outer]),
              },
              outer: {type: 'html', filter: (input) => input},
              probe: {
                type: 'text',
                filter: (input, attrs, context) => {
                  seen.push([
                    attrs.filename,
                    context.invocation.filename,
                    context.invocation.source,
                  ]);
                  return input;
                },
              },
            },
          }),
        {code, filename: expected, source: 'Second override'},
      );
      assert.deepEqual(seen, [[expected, expected, 'Second override']]);
      assert.equal(second.nodes[0].filename, key);
      assert.equal(second.nodes[0].nodes[0].type, 'Filter');
    }
  }
});

test('source overlays do not duplicate a retained receiver-backed filter source', () => {
  for (const kind of ['none', 'empty', 'unrelated', 'override', 'retained']) {
    const filename = 'part.pg';
    const part = filter(parse(lex(':make', {filename}), {filename}), {
      make: {type: 'pugneum', filter: () => ':probe'},
      probe: {type: 'text', filter: (input) => input},
    });
    const key = part.nodes[0].filename;
    const registry = filter.sources(part);
    const overlay = {
      none: undefined,
      empty: {},
      unrelated: {'unrelated.pg': 'Other'},
      override: {[key]: 'Override'},
      retained: registry,
    }[kind];
    let reads = 0;
    Object.defineProperty(registry, key, {
      configurable: true,
      get() {
        assert.equal(this, registry);
        reads++;
        return ':probe';
      },
    });
    part.nodes[0].nodes = parse(lex(':probe', {filename: key}), {
      filename: key,
    }).nodes;
    const seen = [];
    filter(
      part,
      {
        probe: {
          type: 'text',
          filter: (input, attrs, context) => {
            seen.push([
              attrs.filename,
              context.invocation.filename,
              context.invocation.source,
            ]);
            return input;
          },
        },
      },
      {sources: overlay},
    );
    assert.deepEqual(seen, [
      [key, key, kind === 'override' ? 'Override' : ':probe'],
    ]);
    assert.ok(Object.hasOwn(filter.sources(part), key));
    assert.equal(reads > 0, kind !== 'override');
  }
});

test('graph copies preserve physical source and origin readers across stages', () => {
  const walk = require('pugneum-walker');
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  const filename = 'host.pg';
  const parsed = (source) => parse(lex(source, {filename}), {filename});
  for (const copy of [
    (part) => walk(part, null, {clone: true}),
    (part) => load(part, {lex, parse}),
    (part) =>
      filter(parsed(':reuse'), {
        reuse: {type: 'syntax', filter: () => [Object.freeze(part)]},
      }),
  ]) {
    const source = 'img(src=two)';
    const part = filter(parsed(':make'), {
      make: {type: 'pugneum', filter: () => source},
    });
    const registry = filter.sources(part);
    const key = part.nodes[0].filename;
    let reads = 0;
    for (const [receiver, value] of [
      [registry, source],
      [registry[originKey], filename],
    ])
      Object.defineProperty(receiver, key, {
        configurable: true,
        get() {
          assert.equal(this, receiver);
          reads++;
          return value;
        },
      });
    const owned = copy(part);
    assert.equal(reads, 0);
    const warnings = pg.createWarningCollector();
    const document = link.resolve(block(part, owned), {warnings});
    assert.deepEqual(
      warnings.map((warning) => [warning.filename, warning.source]),
      [[key, source]],
    );
    const combined = filter.sources(document);
    assert.deepEqual(Object.getOwnPropertyNames(combined), [key]);
    assert.equal(combined[originKey][key], filename);
  }
});

test('source copies leave provider function metadata unread', () => {
  const walk = require('pugneum-walker');
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  const filename = 'host.pg';
  const source = 'p regular';
  for (const metadata of ['name', 'length']) {
    for (const copy of [
      (part) => link.assemble(part),
      (part) => walk(part, null, {clone: true}),
      (part) => load(part, {lex, parse}),
    ]) {
      const part = filter(parse(lex(':make', {filename}), {filename}), {
        make: {type: 'pugneum', filter: () => source},
      });
      const registry = filter.sources(part);
      const key = part.nodes[0].filename;
      let reads = 0;
      let metadataReads = 0;
      for (const [receiver, value] of [
        [registry, source],
        [registry[originKey], filename],
      ]) {
        const provider = function () {
          assert.equal(this, receiver);
          reads++;
          return value;
        };
        Object.defineProperty(provider, metadata, {
          get() {
            metadataReads++;
            throw new Error('unused provider metadata');
          },
        });
        Object.defineProperty(receiver, key, {
          configurable: true,
          get: provider,
        });
      }
      const owned = copy(part);
      assert.equal(reads, 0);
      assert.equal(metadataReads, 0);
      const retained = filter.sources(owned);
      assert.equal(retained[key], source);
      assert.equal(retained[originKey][key], filename);
      assert.equal(reads, 2);
      assert.equal(metadataReads, 0);
    }
  }
});

test('independent assemblies retain equivalent lazy generated origins', () => {
  const filename = 'host.pg';
  const make = (source) =>
    filter(parse(lex(':make', {filename}), {filename}), {
      make: {type: 'pugneum', filter: () => source},
    });
  const first = make('p first');
  const second = make('img(src=two)');
  const key = second.nodes[0].filename;
  const name = key + ' [fragment 2]';
  const origins =
    filter.sources(second)[Symbol.for('pugneum.generatedSourceOrigins')];
  let reads = 0;
  Object.defineProperty(origins, key, {
    get() {
      assert.equal(this, origins);
      reads++;
      return filename;
    },
  });
  const one = link.assemble(block(first, second));
  const two = link.assemble(block(first, second));
  const warnings = pg.createWarningCollector();
  const result = link.resolve(block(one, two), {warnings});
  assert.deepEqual(Object.getOwnPropertyNames(filter.sources(result)), [
    key,
    name,
  ]);
  assert.deepEqual(
    warnings.map((w) => [w.filename, w.source]),
    [[name, 'img(src=two)']],
  );
  assert.equal(reads, 0);
});

test('an allocated source and its original keep one diagnostic filename', () => {
  const walk = require('pugneum-walker');
  const filename = 'host.pg';
  const originsKey = Symbol.for('pugneum.generatedSourceOrigins');
  const image = 'img(src=two)';
  const make = (source) =>
    filter(parse(lex(':make', {filename}), {filename}), {
      make: {type: 'pugneum', filter: () => source},
    });
  for (const lazy of [false, true]) {
    for (const selfOrigin of [false, true]) {
      const first = make('p first');
      const second = make(image);
      const key = second.nodes[0].filename;
      const name = key + ' [fragment 2]';
      const origins = filter.sources(second)[originsKey];
      const origin = selfOrigin ? key : filename;
      let reads = 0;
      if (lazy)
        Object.defineProperty(origins, key, {
          get() {
            assert.equal(this, origins);
            reads++;
            return origin;
          },
        });
      else origins[key] = origin;
      const allocated = link.assemble(block(first, second));
      const cloned = walk(allocated, null, {clone: true});
      for (const part of [allocated, cloned]) {
        for (const order of [
          [part, second],
          [second, part],
        ]) {
          for (const override of [undefined, '', 'override']) {
            const warnings = pg.createWarningCollector();
            const before = reads;
            const result = link.resolve(block(...order), {
              warnings,
              sources: override === undefined ? undefined : {[name]: override},
            });
            const retained = filter.sources(result);
            assert.deepEqual(Object.getOwnPropertyNames(retained).sort(), [
              key,
              name,
            ]);
            assert.deepEqual(
              warnings.map((w) => [w.filename, w.source]),
              [[name, override ?? image]],
            );
            assert.equal(reads, before);
            assert.equal(
              retained[originsKey][name],
              selfOrigin ? name : filename,
            );
          }
        }
      }
      assert.equal(second.nodes[0].filename, key);
    }
  }
});

function independentWalker(t) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-nested-walker-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const walker = path.join(root, 'node_modules', 'pugneum-walker');
  const error = path.join(walker, 'node_modules', 'pugneum-error');
  for (const [name, target] of [
    ['walker', walker],
    ['error', error],
  ]) {
    const manifest = require.resolve('pugneum-' + name + '/package.json');
    fs.mkdirSync(target, {recursive: true});
    for (const file of ['package.json', ...require(manifest).files])
      fs.copyFileSync(
        path.join(path.dirname(manifest), file),
        path.join(target, file),
      );
  }
  return require(walker);
}

test('independent walkers retain ownership of an installed template prototype', (t) => {
  const other = independentWalker(t);
  const doc = parse(lex('mixin box\n  given slot\n    p Keep\n  i Live\n+box'));
  const [template, visible] = doc.nodes[0].block.nodes;
  template.history = [];
  visible.data = Object.create(template);
  const external = {};
  visible.external = Object.create(external);
  const result = link.resolve(doc);
  const copy = other(result, null, {clone: true});
  const next = link.resolve(copy);
  copy.nodes[0].data.history.push('copy');
  for (const node of [visible, result.nodes[0], next.nodes[0]]) {
    assert.deepEqual(node.data.history, []);
    assert.deepEqual(Reflect.ownKeys(node.data), []);
    assert.equal(Object.getPrototypeOf(node.external), external);
  }
});

test('a projected private prototype stays owned after its data alias leaves', (t) => {
  const walk = require('pugneum-walker');
  const other = independentWalker(t);
  for (const mode of ['unchanged', 'projected', 'rollback']) {
    const donor = filter(parse(lex(':make')), {
      make: {type: 'pugneum', filter: () => 'p Local'},
    });
    const registry = Object.freeze(filter.sources(donor));
    donor.anchor = {registry, history: []};
    Object.setPrototypeOf(donor, donor.anchor);
    Object.freeze(donor.nodes[0]);
    const parent = filter(parse(lex(':bring')), {
      bring: {type: 'syntax', filter: () => [donor]},
    });
    const [root] = parent.nodes[0].nodes;
    const prior = root.anchor;
    assert.equal(Object.getPrototypeOf(root), prior);
    delete root.anchor;
    if (mode !== 'unchanged') {
      const [more] = parse(lex(':more')).nodes;
      root.nodes.push(more);
      const publish = () =>
        filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
      if (mode === 'rollback') {
        Object.defineProperty(root, 'locked', {value: root.registry});
        assert.throws(publish, {code: 'PUGNEUM:INVALID_AST'});
        assert.equal(Object.getPrototypeOf(root), prior);
        assert.equal(more.type, 'Filter');
        root.nodes.pop();
      } else {
        publish();
        assert.notEqual(Object.getPrototypeOf(root), prior);
        assert.equal(root.registry[more.filename], 'p More');
      }
    }
    assert.equal(root.registry, filter.sources(root));
    assert.throws(
      () =>
        walk(
          root,
          (node) => {
            node.history.push('failed');
            throw Error('stop');
          },
          {clone: true},
        ),
      /stop/,
    );
    assert.deepEqual(root.history, []);
    const copy = other(root, null, {clone: true});
    const linked = link.resolve(root);
    copy.history.push('copy');
    assert.deepEqual(linked.history, []);
    linked.history.push('linked');
    assert.deepEqual(root.history, []);
    assert.deepEqual(donor.history, []);
  }
});

test('an independently installed walker preserves physical reader identity', (t) => {
  const walk = independentWalker(t);
  const filename = 'host.pg';
  const source = 'img(src=two)';
  const part = filter(parse(lex(':make', {filename}), {filename}), {
    make: {type: 'pugneum', filter: () => source},
  });
  const registry = filter.sources(part);
  const key = part.nodes[0].filename;
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  let reads = 0;
  for (const [receiver, value] of [
    [registry, source],
    [registry[origins], filename],
  ])
    Object.defineProperty(receiver, key, {
      get() {
        assert.equal(this, receiver);
        reads++;
        return value;
      },
    });
  const owned = walk(part, null, {clone: true});
  assert.equal(reads, 0);
  const warnings = pg.createWarningCollector();
  const combined = filter.sources(link.resolve(block(part, owned), {warnings}));
  assert.deepEqual(Object.getOwnPropertyNames(combined), [key]);
  assert.deepEqual(
    warnings.map((warning) => [warning.filename, warning.source]),
    [[key, source]],
  );
  assert.equal(combined[origins][key], filename);
});

test('retained source copies share their filename after unrelated fragments', () => {
  const filename = 'host.pg';
  const fragment = (value) =>
    filter(parse(lex(':make', {filename}), {filename}), {
      make: {type: 'pugneum', filter: () => value},
    });
  for (const order of [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
  ]) {
    for (const override of [undefined, 'Override', '']) {
      const first = fragment('p First');
      const second = fragment('img(src=two)');
      const key = second.nodes[0].filename;
      const registry = filter.sources(second);
      let reads = 0;
      Object.defineProperty(registry, key, {
        configurable: true,
        get() {
          assert.equal(this, registry);
          reads++;
          return 'img(src=two)';
        },
      });
      Object.freeze(registry);
      const copy = link.assemble(second);
      assert.equal(reads, 0);
      const expected = key + (order[0] === 0 ? ' [fragment 2]' : '');
      const parts = [first, second, copy];
      const warnings = [];
      link.resolve(block(...order.map((index) => parts[index])), {
        warnings,
        sources: override === undefined ? undefined : {[expected]: override},
      });
      assert.equal(warnings.length, 2);
      for (const warning of warnings) {
        assert.equal(warning.code, 'PUGNEUM:IMG_WITHOUT_ALT');
        assert.equal(warning.filename, expected);
        assert.equal(warning.source, override ?? 'img(src=two)');
      }
      assert.equal(reads, override === undefined ? 2 : 0);
      assert.equal(second.nodes[0].filename, key);
      assert.equal(copy.nodes[0].filename, key);
    }
  }
});

test('shared dependencies reserve every inherited physical source context', () => {
  const parsed = (source, filename) =>
    parse(lex(source, {filename}), {filename});
  for (const shared of [false, true])
    for (const reversed of [false, true])
      for (const unlocated of [false, true])
        for (const failing of [false, true]) {
          const generated =
            (failing ? 'p @[missing]' : 'p Valid') + '\n//- generated';
          const physical = generated.replace('generated', 'physical');
          const root = filter(parsed(':make', 'host.pg'), {
            make: {type: 'pugneum', filter: () => generated},
          });
          const child = root.nodes[0];
          const key = child.filename;
          const first = parsed('include dep.pg', 'host.pg').nodes[0];
          first.file.ast = child;
          const second = parsed('include dep.pg', 'outer.pg').nodes[0];
          second.file.ast = shared ? child : parsed(generated, key);
          if (unlocated) {
            delete child.filename;
            delete second.file.ast.filename;
          }
          root.nodes = [first];
          const ast = block(...(reversed ? [second, root] : [root, second]));
          const options = {sources: {[key]: physical}};
          if (failing) {
            assert.throws(() => link(ast, options), {
              code: 'PUGNEUM:UNDEFINED_REFERENCE',
              filename: reversed ? key : key + ' [fragment 2]',
              source: reversed ? physical : generated,
            });
          } else {
            const names = [];
            require('pugneum-walker')(link.assemble(ast, options), (node) => {
              if (node.type === 'Tag') names.push(node.filename);
            });
            const expected = [key + ' [fragment 2]', key];
            assert.deepEqual(names, reversed ? expected.reverse() : expected);
          }
          assert.equal(first.file.ast, child);
          assert.equal(second.file.ast === child, shared);
        }
});

test('assembly reserves owned and per-attachment filenames of shared dependencies', () => {
  for (const owned of [false, true]) {
    const options = {filename: 'host.pg'};
    const part = filter(parse(lex(':gen', options), options), {
      gen: {type: 'pugneum', filter: () => 'p generated'},
    });
    const key = part.nodes[0].filename;
    const renamed = key + ' [fragment 2]';
    const filenames = owned ? [key, 'other.pg'] : [undefined, key];
    const shared = text('shared');
    let reads = 0;
    Object.defineProperty(shared, 'filename', {
      get() {
        assert.ok(reads < filenames.length);
        return filenames[reads++];
      },
    });
    function dependency() {
      const include = parse(lex('include dep.pg')).nodes[0];
      include.file.ast = block(shared);
      return include;
    }
    part.nodes.push(dependency());
    const assembled = link.assemble(block(part, dependency()), {
      sources: {[key]: 'physical'},
    });
    const texts = [];
    require('pugneum-walker')(assembled, (node) => {
      if (node.type === 'Text') texts.push([node.val, node.filename]);
    });
    assert.deepEqual(texts, [
      ['generated', renamed],
      ['shared', owned ? renamed : undefined],
      ['shared', owned ? key : undefined],
    ]);
    assert.equal(reads, filenames.length);
  }
});

test('collecting physical source contexts remains within the AST work budget', () => {
  const filename = 'entry.pg';
  const part = filter(parse(lex(':make', {filename}), {filename}), {
    make: {type: 'pugneum', filter: () => '| Generated'},
  });
  const context = require('pugneum-error').createCompilationContext();
  require('pugneum-walker').validate(part, {compilationContext: context});
  const astNodes = context.snapshot().used.astNodes + 1;
  assert.throws(() => link.resolve(part, {compilationLimits: {astNodes}}), {
    code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
    resource: 'astNodes',
    filename: part.nodes[0].filename,
    line: 1,
    column: 1,
    source: '| Generated',
    message: /collecting AST source contexts/,
  });
});

test('shared source-context work stays linear in the accepted edges per carrier', () => {
  const walk = require('pugneum-walker');
  const {createCompilationContext} = require('pugneum-error');
  const depth = 16;
  const options = {filename: 'entry.pg'};
  for (const carriers of [1, 2]) {
    const parts = Array.from({length: carriers}, (_, index) =>
      filter(parse(lex(':make', options), options), {
        make: {type: 'pugneum', filter: () => '| Source ' + index},
      }),
    );
    let subtree = parts[0].nodes[0].nodes[0];
    for (let i = 0; i < depth; i++) subtree = block(subtree, subtree);
    for (const part of parts) part.nodes[0].nodes = [subtree];
    const ast = block(...parts);
    const validation = createCompilationContext();
    walk.validate(ast, {
      compilationContext: validation,
      maxDepth: walk.MAX_AST_DEPTH,
    });
    const astNodes =
      validation.snapshot().used.astNodes + 1 + carriers * (2 * depth + 3);
    // The collection must finish within this bound before cloning is stopped.
    assert.throws(
      () =>
        link.resolve(ast, {
          compilationLimits: {astNodes, materializedNodes: 0},
        }),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        resource: 'materializedNodes',
      },
    );
  }
});

test('linker distinguishes an empty default from a missing or undefined default', () => {
  const source = 'mixin label(x)\n  p(title="#{x}") #{x}\n+label';
  for (const [parameter, expected] of [
    [{name: 'x'}, '<p></p>'],
    [{name: 'x', default: undefined}, '<p></p>'],
    [{name: 'x', default: ''}, '<p title=""></p>'],
  ]) {
    const ast = parse(lex(source));
    ast.nodes[0].args = [parameter];
    assert.equal(require('pugneum-renderer')(link.resolve(ast)), expected);
  }
});

test('nested linker calls use retained argument spelling only for an unchanged cooked value', () => {
  const source =
    'mixin inner(x)\n  p #{x}\nmixin outer(x)\n  +inner(placeholder)\n+outer(Value)';
  const symbol = Symbol.for('pugneum.mixinArgumentInterpolation');
  for (const [argument, expected] of [
    ['#{x}', '#{x}'],
    ['changed #{x}', 'changed Value'],
  ]) {
    const ast = parse(lex(source));
    const call = ast.nodes[1].block.nodes[0];
    call.args[0] = argument;
    Object.defineProperty(call.args, symbol, {
      value: [{value: '#{x}', source: '\\#{x}'}],
    });
    Object.defineProperty(
      call,
      Symbol.for('pugneum.attributeInterpolationSource'),
      {
        get() {
          assert.fail('read attribute provenance on a mixin call');
        },
      },
    );
    for (const result of [
      link(ast),
      link.resolve(link.assemble(load(ast, {lex, parse}))),
    ])
      assert.equal(
        require('pugneum-renderer')(result),
        '<p>' + expected + '</p>',
      );
  }
});

test('assembly owns decorated binary attachments and their metadata aliases', () => {
  const options = {lex, parse, read: () => 'ABC', resolve: (name) => name};
  const loaded = load(parse(lex('include:mutate data.bin')), options);
  const original = loaded.nodes[0].file;
  const file = Object.create(original);
  file.annotation = original.raw;
  loaded.nodes[0].file = file;
  for (let pass = 0; pass < 2; pass++) {
    const assembled = link.assemble(loaded, options);
    const owned = assembled.nodes[0].file;
    assert.notEqual(owned.raw, original.raw);
    assert.equal(owned.raw, owned.annotation);
    filter(
      assembled,
      {
        mutate: {
          type: 'text',
          binary: true,
          filter: (input) => input.reverse().toString(),
        },
      },
      options,
    );
    assert.equal(assembled.nodes[0].val, 'CBA');
    assert.equal(original.raw.toString(), 'ABC');
    assert.equal(Object.hasOwn(options.sources, 'data.bin'), false);
  }
});

test('assembled custom file text reads use the original receiver lazily', () => {
  for (const inherited of [false, true])
    for (const mode of ['', ':text', ':bytes']) {
      const ast = parse(lex('include' + mode + ' f.txt\n:later'));
      const file = ast.nodes[0].file;
      const source = new WeakMap([[file, 'a\rb']]);
      let reads = 0;
      const owner = inherited
        ? Object.create(Object.getPrototypeOf(file))
        : file;
      if (inherited) Object.setPrototypeOf(file, owner);
      Object.defineProperty(owner, 'str', {
        get() {
          reads++;
          return source.get(this);
        },
      });
      file.raw = Buffer.from('binary');
      const assembled = link.assemble(ast);
      assert.equal(reads, mode ? 0 : 1);
      const bytes = {type: 'text', binary: true, filter: (b) => b.toString()};
      const fail = {
        type: 'text',
        filter() {
          throw Error('retry');
        },
      };
      assert.throws(() => filter(assembled, {bytes, later: fail}), {
        code: 'PUGNEUM:FILTER_ERROR',
      });
      assert.equal(reads, mode === ':bytes' ? 0 : 1);
      filter(assembled, {bytes, later: {type: 'text', filter: () => ''}});
      assert.equal(
        require('pugneum-renderer')(assembled),
        mode === ':bytes' ? 'binary' : 'a\nb',
      );
      assert.equal(reads, mode === ':bytes' ? 0 : mode ? 2 : 1);
      assert.ok(Object.getOwnPropertyDescriptor(owner, 'str').get);
    }
});

test('successful AST stages leave foreign diagnostic sources lazy', () => {
  let reads = 0;
  const sources = {
    get ['foreign.pg']() {
      reads++;
      return 'p foreign';
    },
  };
  const foreign = () => ({...text('OK'), filename: 'foreign.pg'});
  const options = {lex, parse, sources, warnings: []};
  const ast = block(foreign());
  load(ast, options);
  link.resolve(ast, options);
  filter(ast, {}, options);
  assert.equal(
    pg.render(':emit', {
      ...options,
      filters: {emit: {type: 'syntax', filter: () => [foreign()]}},
    }),
    'OK',
  );
  assert.equal(reads, 0);
  const missing = {
    type: 'ReferenceLink',
    name: 'missing',
    attrs: [],
    block: block(),
    filename: 'foreign.pg',
  };
  assert.throws(() => link.resolve(block(missing), options), {
    code: 'PUGNEUM:UNDEFINED_REFERENCE',
    source: 'p foreign',
  });
  assert.ok(reads > 0);
});

test('ownership stages retain the scalar value accepted from read-once providers', () => {
  const walk = require('pugneum-walker');
  for (const stage of [
    (ast) => walk(ast, null, {clone: true}),
    (ast) => load(ast, {lex, parse}),
    link.assemble,
    link.resolve,
    (ast) =>
      filter(parse(lex(':emit')), {
        emit: {type: 'syntax', filter: () => ast.nodes},
      }).nodes[0],
  ]) {
    const ast = parse(lex('p Text'));
    const reads = new Set();
    const once = (key, value) => ({
      get() {
        assert.ok(!reads.has(key), 'second read of ' + key);
        reads.add(key);
        return value;
      },
    });
    const attribute = {name: 'title'};
    Object.defineProperty(attribute, 'val', once('val', 'one'));
    ast.nodes[0].attrs = [attribute];
    Object.defineProperty(ast.nodes[0], 'name', once('name', 'p'));
    const tag = stage(ast).nodes[0];
    assert.equal(tag.name, 'p');
    assert.equal(tag.attrs[0].val, 'one');
    assert.equal(reads.size, 2);
  }
});

test('assembly and immutable syntax outputs retain inherited attribute blocks and scalar receivers', () => {
  const names = new WeakMap();
  const entries = [{value: 'application'}];
  const prototype = {
    get name() {
      return names.get(this);
    },
    get attributeBlocks() {
      return entries;
    },
  };
  const tag = Object.assign(Object.create(prototype), {
    type: 'Tag',
    attrs: [],
    block: block(text('visible')),
    annotation: entries,
  });
  names.set(tag, 'p');
  Object.freeze(tag);
  for (const output of [
    () => link.assemble(block(tag)).nodes[0],
    () =>
      filter(parse(lex(':emit')), {emit: {type: 'syntax', filter: () => [tag]}})
        .nodes[0].nodes[0],
  ]) {
    const copy = output();
    assert.equal(copy.name, 'p');
    assert.equal(copy.attributeBlocks, copy.annotation);
    assert.notEqual(copy.attributeBlocks, entries);
    assert.notEqual(copy.attributeBlocks[0], entries[0]);
  }
  const ast = parse(lex('include:bytes data.bin'));
  const invocation = ast.nodes[0].filters[0];
  const filterNames = new WeakMap([[invocation, 'bytes']]);
  Object.defineProperty(invocation, 'name', {
    get() {
      return filterNames.get(this);
    },
  });
  const file = ast.nodes[0].file;
  file.raw = Buffer.from('input');
  const paths = new WeakMap([[file, '/virtual/data.bin']]);
  Object.defineProperty(file, 'fullPath', {
    get() {
      return paths.get(this);
    },
  });
  const assembled = link.assemble(ast);
  filter(assembled, {
    bytes: {
      type: 'text',
      binary: true,
      filter(input, attrs) {
        assert.equal(attrs.filename, '/virtual/data.bin');
        return input.toString();
      },
    },
  });
  assert.equal(assembled.nodes[0].val, 'input');
});

test('malformed dependency records retain their containing source frame', () => {
  const filename = '/virtual/entry.pg',
    child = '/virtual/child.pg';
  const source = 'include child.pg',
    childSource = 'p child text';
  const entry = parse(lex(source, {filename}), {filename});
  const dependency = parse(lex(childSource, {filename: child}), {
    filename: child,
  });
  dependency.nodes[0].attrs = [17];
  const options = {
    filename,
    source,
    lex,
    parse: () => dependency,
    sources: {[filename]: source, [child]: childSource},
    resolve: () => child,
    read: () => childSource,
  };
  const expected = {
    code: 'PUGNEUM:INVALID_AST',
    filename: child,
    line: 1,
    column: 1,
    source: childSource,
  };
  assert.throws(() => load(entry, options), expected);
  entry.nodes[0].file.ast = dependency;
  assert.throws(() => link.assemble(entry, options), expected);
  // The record's own coordinates are optional. Its containing tag supplies
  // them even for an invalid scalar inside an otherwise valid record.
  dependency.nodes[0].attrs = [{name: 'title', val: false}];
  assert.throws(() => load(entry, options), expected);
  assert.throws(() => link.assemble(entry, options), expected);
  const freshEntry = parse(lex(source, {filename}), {filename});
  delete dependency.nodes[0].filename;
  delete dependency.filename;
  assert.throws(() => load(freshEntry, options), expected);
  freshEntry.nodes[0].file.ast = dependency;
  freshEntry.nodes[0].file.fullPath = child;
  assert.throws(() => link.assemble(freshEntry, options), expected);
});

test('linked stages retain source accessor receivers for subsequent render diagnostics', () => {
  const render = require('pugneum-renderer');
  let reads = 0;
  const sources = {
    get ['foreign.pg']() {
      reads++;
      return frames.get(this);
    },
  };
  const frames = new WeakMap([[sources, 'br child']]);
  const entry = {filename: 'entry.pg'},
    foreign = {filename: 'foreign.pg'};
  const generated = {type: 'pugneum', filter: () => 'p generated'};
  const ast = parse(lex(':generated', entry), entry);
  ast.nodes.push(...parse(lex('br child', foreign), foreign).nodes);
  filter(ast, {generated}, {...entry, sources});
  ast.registryAlias = sources;
  for (const stage of [link, link.assemble, link.resolve]) {
    for (const overlay of [undefined, sources, {'foreign.pg': ''}]) {
      const previous = reads;
      const linked = stage(ast, {sources: overlay, warnings: []});
      assert.equal(reads, previous);
      const registry = filter.sources(linked);
      assert.notEqual(registry, sources);
      assert.equal(registry, linked.registryAlias);
      assert.throws(() => render(linked), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename: 'foreign.pg',
        source: overlay && overlay !== sources ? '' : 'br child',
      });
      assert.equal(reads === previous, !!overlay && overlay !== sources);
    }
  }
  const extending = parse(
    lex('extends layout.pg\nblock body\n  :generated', entry),
    entry,
  );
  extending.nodes[0].file.ast = parse(
    lex('block body\nbr child', foreign),
    foreign,
  );
  filter(extending, {generated}, {...entry, sources});
  assert.throws(() => render(link.assemble(extending)), {
    code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    filename: 'foreign.pg',
    source: 'br child',
  });
  const localSources = {'layout.pg': 'layout source'};
  const layout = filter(
    parse(lex('block body\n:generated', foreign), foreign),
    {generated},
    {...foreign, sources: localSources},
  );
  layout.registryAlias = localSources;
  extending.nodes[0].file.ast = layout;
  const combined = link.assemble(extending);
  const registry = filter.sources(combined);
  assert.equal(registry, combined.registryAlias);
  assert.equal(registry['layout.pg'], 'layout source');
  assert.equal(registry['foreign.pg'], 'br child');
});

test('AST ownership stages preserve lazy source and origin providers across graph aliases', () => {
  const walk = require('pugneum-walker'),
    render = require('pugneum-renderer'),
    originsKey = Symbol.for('pugneum.generatedSourceOrigins');
  const entry = {filename: 'main.pg'},
    foreign = {filename: 'foreign.pg'};
  let reads = 0;
  const sources = {
    get ['foreign.pg']() {
      reads++;
      return frames.get(this);
    },
  };
  const frames = new WeakMap([[sources, 'br child']]);
  const ast = parse(lex(':gen', entry), entry);
  ast.nodes.push(...parse(lex('br child', foreign), foreign).nodes);
  filter(
    ast,
    {gen: {type: 'pugneum', filter: () => 'p generated'}},
    {...entry, sources},
  );
  ast.sourceAlias = sources;
  ast.originAlias = sources[originsKey];
  const origins = new WeakMap([[ast.originAlias, 'main.pg']]);
  Object.defineProperty(ast.originAlias, 'extra.pg', {
    get() {
      reads++;
      return origins.get(this);
    },
  });
  ast.metadata = {
    get value() {
      return this;
    },
  };
  for (const stage of [
    (root) => walk(root, null, {clone: true}),
    (root) =>
      walk({type: 'FileReference', path: 'main.pg', ast: root}, null, {
        clone: true,
      }).ast,
    (root) => load(root, {lex, parse}),
    (root) => load(walk(root, null, {clone: true}), {lex, parse}),
    link,
    link.assemble,
    link.resolve,
  ]) {
    const previous = reads;
    const copy = stage(ast);
    const registry = filter.sources(copy);
    assert.equal(reads, previous);
    assert.notEqual(registry, sources);
    assert.equal(registry, copy.sourceAlias);
    assert.equal(registry[originsKey], copy.originAlias);
    assert.notEqual(copy.originAlias, ast.originAlias);
    assert.equal(copy.originAlias['extra.pg'], 'main.pg');
    assert.equal(copy.metadata.value, copy.metadata);
    assert.throws(() => render(copy), {
      code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
      filename: 'foreign.pg',
      source: 'br child',
    });
    assert.equal(reads, previous + 2);
  }
});

test('prefiltered includes and layouts publish their sources to the whole document', () => {
  const child = 'child.pg',
    input = ':gen',
    source = 'p @[missing]';
  const nested = filter(
    parse(lex(input, {filename: child}), {filename: child}),
    {gen: {type: 'pugneum', filter: () => source}},
  );
  const identity = nested.nodes[0].filename;
  for (const kind of ['include', 'extends']) {
    const entry = parse(lex(kind + ' child.pg'));
    entry.nodes[0].file.ast = nested;
    for (const sources of [undefined, {[identity]: ''}]) {
      const options = {sources, warnings: []};
      const assembled = link.assemble(entry, options);
      const expected = sources ? '' : source;
      assert.equal(filter.sources(assembled)[identity], expected);
      assert.equal(
        filter.sources(assembled)[Symbol.for('pugneum.generatedSourceOrigins')][
          identity
        ],
        child,
      );
      for (const resolve of [
        () => link(entry, options),
        () => link.resolve(assembled),
      ])
        assert.throws(resolve, {
          code: 'PUGNEUM:UNDEFINED_REFERENCE',
          filename: identity,
          source: expected,
        });
    }
  }
});

test('heading labels and image alternatives read only rendered syntax edges', () => {
  for (const image of [false, true]) {
    const span = {
      type: 'Tag',
      name: 'span',
      attrs: [],
      block: block(text('Visible')),
    };
    Object.defineProperty(span, 'nodes', {
      get() {
        assert.fail('read Tag application metadata');
      },
    });
    const result = image
      ? {type: 'ReferenceImage', name: 'pic', attrs: [], block: block(span)}
      : span;
    const source = image
      ? 'references\n  pic /p\n:emit'
      : 'toc\nh2#id\n  :emit';
    const html = pg.render(source, {
      warnings: [],
      filters: {
        emit: {type: 'syntax', filter: () => [result]},
      },
    });
    assert.match(html, image ? /alt="Visible"/ : /href="#id">Visible<\/a>/);
  }
});

test('an empty transparent reference label uses its default without dropping authored markup', () => {
  function render(type, ...children) {
    const node = {type, name: 'ref', attrs: [], block: block(...children)};
    return pg.render('references\n  ref /target Readable\n:emit', {
      warnings: [],
      filters: {emit: {type: 'syntax', filter: () => [node]}},
    });
  }
  for (const type of ['ReferenceLink', 'ReferenceImage']) {
    assert.equal(render(type, block(block())), render(type));
    assert.match(render(type, block(block())), /Readable/);
    assert.doesNotMatch(render(type, block(text(''))), /Readable/);
  }
  assert.equal(
    render(
      'ReferenceLink',
      block({
        type: 'Tag',
        name: 'span',
        attrs: [],
        block: block(),
      }),
    ),
    '<a href="/target"><span></span></a>',
  );
});

test('a missing binding omits an image alternative through transparent blocks', () => {
  for (const grouped of [false, true]) {
    const variable = {type: 'Variable', name: 'x?'};
    const warnings = [];
    const source =
      'references\n  pic /p Default\nmixin image(x?)\n  :emit\n+image';
    const image = {
      type: 'ReferenceImage',
      name: 'pic',
      attrs: [],
      block: block(text('prefix'), grouped ? block(block(variable)) : variable),
    };
    const html = pg.render(source, {
      warnings,
      filters: {emit: {type: 'syntax', filter: () => [image]}},
    });
    assert.equal(html, '<img src="/p">');
    assert.deepEqual(
      warnings.map((w) => w.code),
      ['PUGNEUM:IMG_WITHOUT_ALT'],
    );
  }
});

test('reference label fallback follows substitutions and skips source-only comments', () => {
  for (const body of [
    'block',
    '//- source note\n  block',
    '//- source note\n    p hidden',
  ]) {
    const base = 'mixin silent\n  ' + body + '\nreferences\n  r /r Default\n';
    assert.equal(
      pg.render(base + 'p @[r #(+silent)]', {warnings: []}),
      '<p><a href="/r">Default</a></p>',
    );
    assert.equal(
      pg.render(base + '// note\n  p @[r #(+silent)]', {warnings: []}),
      pg.render(base + '// note\n  p @[r]', {warnings: []}),
    );
  }
  const visible = 'mixin label\n  | Kept\n// note\n  p @[r #(+label)]';
  assert.match(pg.render(visible, {warnings: []}), /p Kept/);
});

test('discarded image-label comments cannot consume mixin slots', () => {
  for (const named of [false, true]) {
    const slot = named
      ? {type: 'NamedBlock', name: 'absent', mode: 'replace', nodes: []}
      : {type: 'MixinBlock'};
    const body = {
      type: 'BlockComment',
      buffer: true,
      val: 'annotation',
      block: block(slot),
    };
    const image = {
      type: 'ReferenceImage',
      name: 'pic',
      attrs: [],
      block: block(body),
    };
    const source =
      'references\n  pic /p\nmixin card\n  block title\n  :emit\n+card\n' +
      (named ? '  block absent\n    p supplied' : '  p supplied');
    assert.throws(
      () =>
        pg.render(source, {
          warnings: [],
          filters: {emit: {type: 'syntax', filter: () => [image]}},
        }),
      {
        code: named
          ? 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'
          : 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
      },
    );
  }
});

test('named-only image-label calls ignore discarded caller siblings', () => {
  const source = 'mixin label\n  block title\nreferences\n  pic /img\n:emit';
  function compile(sibling) {
    const body = parse(
      lex('+label\n  ' + sibling + '\n  block title\n    | Visible'),
    );
    return pg.render(source, {
      warnings: [],
      filters: {
        emit: {
          type: 'syntax',
          filter: () => [
            {
              type: 'ReferenceImage',
              name: 'pic',
              attrs: [],
              block: body,
            },
          ],
        },
      },
    });
  }
  for (const hidden of [
    '// note',
    '// note\n    +missing',
    'toc',
    '| ^[unused]',
  ]) {
    assert.equal(compile(hidden), '<img src="/img" alt="Visible">');
  }
  assert.throws(() => compile('p ordinary'), {
    code: 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
  });
});

test('mixin declarations and calls in discarded image-label comments do not execute', () => {
  const source =
    'mixin helper\n  p LIVE\nreferences\n  icon /img\n:emit\n+helper';
  for (const hidden of ['mixin helper\n  p HIDDEN', '+missing']) {
    const comment = {
      type: 'BlockComment',
      buffer: true,
      val: 'hidden',
      block: parse(lex(hidden)),
    };
    const label = {
      type: 'ReferenceImage',
      name: 'icon',
      attrs: [],
      block: block(text('Label'), comment),
    };
    assert.equal(
      pg.render(source, {
        warnings: [],
        filters: {emit: {type: 'syntax', filter: () => [label]}},
      }),
      '<img src="/img" alt="Label"><p>LIVE</p>',
    );
  }
});

test('image alternatives and mixin slots follow the nested image namespace', () => {
  const tag = (name, child, attrs = []) => ({
    type: 'Tag',
    name,
    attrs,
    block: block(child),
  });
  const image = (child) => ({
    type: 'ReferenceImage',
    name: 'pic',
    attrs: [],
    block: block(child),
  });
  const root = 'references\n  pic /pic\n';
  for (const mode of ['html', 'svg', 'foreignObject']) {
    const nested = (body) => {
      const img = tag('img', body, [{name: 'alt', val: 'Nested label'}]);
      return mode === 'html'
        ? img
        : tag('svg', mode === 'svg' ? img : tag('foreignObject', img));
    };
    for (const supplied of [false, true]) {
      const source =
        root +
        'mixin outer(x?)\n  :emit\n+outer' +
        (supplied ? '(Visible)' : '');
      const warnings = [];
      const html = pg.render(source, {
        warnings,
        filters: {
          emit: {
            type: 'syntax',
            filter: () => [image(nested({type: 'Variable', name: 'x?'}))],
          },
        },
      });
      assert.equal(
        html,
        mode === 'svg'
          ? supplied
            ? '<img src="/pic" alt="Visible">'
            : '<img src="/pic">'
          : '<img src="/pic" alt="Nested label">',
      );
      assert.equal(warnings.length, mode === 'svg' && !supplied ? 1 : 0);
    }
    const declaration = parse(lex('mixin label\n  block stable')).nodes[0];
    declaration.block.nodes.push(
      nested({type: 'NamedBlock', mode: 'replace', name: 'hidden', nodes: []}),
    );
    const call = parse(lex('+label\n  block hidden\n    | Visible')).nodes[0];
    const compile = () =>
      pg.render(root + ':emit', {
        warnings: [],
        filters: {
          emit: {type: 'syntax', filter: () => [declaration, image(call)]},
        },
      });
    if (mode === 'svg')
      assert.equal(compile(), '<img src="/pic" alt="Visible">');
    else assert.throws(compile, {code: 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'});
  }
});

test('parameterized MathML annotation encoding selects image-label slots for each call', () => {
  const declaration = parse(lex('mixin label(encoding)\n  block stable'))
    .nodes[0];
  const tag = (name, child, attrs = []) => ({
    type: 'Tag',
    name,
    attrs,
    block: block(child),
  });
  declaration.block.nodes.push(
    tag(
      'math',
      tag(
        'annotation-xml',
        tag(
          'img',
          {type: 'NamedBlock', name: 'inside', mode: 'replace', nodes: []},
          [{name: 'alt', val: 'Nested label'}],
        ),
        [{name: 'encoding', val: '#{encoding}'}],
      ),
    ),
  );
  const call = (encoding, supply) => ({
    type: 'ReferenceImage',
    name: 'pic',
    attrs: [],
    block: block(
      parse(
        lex(
          '+label(' +
            encoding +
            ')' +
            (supply ? '\n  block inside\n    | Visible' : ''),
        ),
      ).nodes[0],
    ),
  });
  const render = (...calls) =>
    pg.render('references\n  pic /pic\n:emit', {
      warnings: [],
      filters: {emit: {type: 'syntax', filter: () => [declaration, ...calls]}},
    });
  assert.equal(
    render(call('text/html', false), call('application/xml', true)),
    '<img src="/pic" alt="Nested label"><img src="/pic" alt="Visible">',
  );
  assert.equal(
    render(call('application/xml', true), call('text/html', false)),
    '<img src="/pic" alt="Visible"><img src="/pic" alt="Nested label">',
  );
  assert.throws(
    () => render(call('application/xml', true), call('text/html', true)),
    {
      code: 'PUGNEUM:UNEXPECTED_NAMED_BLOCK',
    },
  );
});

test('invalid descendants use the nearest definition record and effective physical file', () => {
  const filename = 'entry.pg',
    child = 'child.pg',
    source = 'include child.pg';
  const sources = {[child]: '\n\n\n\n\n\n\n  broken'};
  for (const mode of ['own', 'inherited', 'getter', 'throwing']) {
    const ast = parse(lex(source, {filename}), {filename});
    const file = ast.nodes[0].file;
    const note = {
      name: 'n',
      line: 8,
      column: 3,
      block: block({type: 'Text', val: 17}),
    };
    file.ast = block({
      type: 'Footnotes',
      line: 2,
      column: 1,
      definitions: [note],
    });
    if (mode === 'own') file.fullPath = child;
    if (mode === 'inherited') Object.setPrototypeOf(file, {fullPath: child});
    if (mode === 'getter')
      Object.defineProperty(file, 'fullPath', {get: () => child});
    if (mode === 'throwing')
      Object.defineProperty(file, 'fullPath', {
        get() {
          throw Error('no path');
        },
      });
    assert.throws(() => link.assemble(ast, {filename, source, sources}), {
      code: 'PUGNEUM:INVALID_AST',
      line: 8,
      column: 3,
      filename: mode === 'throwing' ? filename : child,
    });
  }
});

test('reference defaults preserve discarded document declarations and unfilled yields', () => {
  const source = 'references\n  r /r Default\nmixin content\n  ';
  for (const [body, suffix, expectedWarnings] of [
    ['references\n    local /local', '\np @[local]', []],
    ['footnotes\n    unused Unused', '', ['PUGNEUM:UNUSED_FOOTNOTE']],
    ['toc', '', ['PUGNEUM:EMPTY_TOC']],
    ['include empty.pg', '', []],
  ]) {
    const warnings = [];
    const result = pg.render(source + body + '\np @[r #(+content)]' + suffix, {
      filename: '/virtual/entry.pg',
      warnings,
      resolve: () => '/virtual/empty.pg',
      read: () => 'yield',
    });
    assert.equal(
      result,
      '<p><a href="/r">Default</a></p>' +
        (suffix ? '<p><a href="/local">local</a></p>' : ''),
    );
    assert.deepEqual(
      warnings.map((w) => w.code),
      expectedWarnings,
    );
  }
  const heading = pg.render(
    source + 'footnotes\n    unused Unused\ntoc\nh2#topic @[r #(+content)]',
    {warnings: []},
  );
  assert.match(heading, /href="#topic">Default<\/a>/);
  for (const [body, document, rendered] of [
    ['toc', '\nh2#topic Heading', '<nav'],
    ['footnotes\n    note Reached', '\np ^[note]', '<section'],
  ]) {
    const result = pg.render(
      source + body + '\np @[r #(+content)]' + document,
      {warnings: []},
    );
    assert.ok(result.includes('<a href="/r">' + rendered));
    assert.ok(!result.includes('Default'));
  }
});

test('ownership copies keep each tag attached to its accepted body', () => {
  const render = require('pugneum-renderer');
  for (const stage of [
    link.assemble,
    link.resolve,
    (ast) =>
      filter(parse(lex(':emit')), {
        emit: {type: 'syntax', filter: () => ast.nodes},
      }),
  ]) {
    const ast = parse(lex('p First\nh2 Second'));
    const bodies = ast.nodes.map((node) => node.block);
    const reads = [0, 0];
    ast.nodes.forEach((tag, i) =>
      Object.defineProperty(tag, 'block', {
        get() {
          return bodies[reads[i]++ === 0 ? i : 1 - i];
        },
      }),
    );
    assert.equal(render(stage(ast)), '<p>First</p><h2>Second</h2>');
    assert.deepEqual(reads, [1, 1]);
  }
});

test('owned roots, typed bodies and locations share their first accepted reading', () => {
  const walk = require('pugneum-walker');
  const stages = [
    (ast) =>
      walk(ast, null, {
        clone: true,
        compilationContext: pg.createCompilationContext(),
      }),
    (ast) => walk(ast, null, {clone: true, includeDependencies: true}),
    (ast) => load(ast, {lex, parse, resolve: (n) => n, read: () => ''}),
    link.assemble,
    link.resolve,
  ];
  function supplied(record, key, value) {
    let read = false;
    Object.defineProperty(record, key, {
      get() {
        assert.equal(read, false, key);
        read = true;
        return value;
      },
    });
  }
  for (const stage of stages) {
    for (const placement of ['root', 'dependency', 'definition']) {
      const child = block();
      supplied(child, 'type', 'Block');
      supplied(child, 'nodes', []);
      const root =
        placement === 'root'
          ? child
          : placement === 'dependency'
          ? block({
              type: 'Include',
              file: {type: 'FileReference', path: 'child.pg', ast: child},
              block: block(),
            })
          : block({
              type: 'Footnotes',
              definitions: [{name: 'n', block: child}],
            });
      stage(root, {warnings: []});
    }
    const leaf = text('Value');
    supplied(leaf, 'line', 11);
    assert.equal(stage(block(leaf), {warnings: []}).nodes[0].line, 11);
  }
  const leaf = text('Value');
  supplied(leaf, 'line', 11);
  assert.equal(
    filter(parse(lex(':output')), {
      output: {type: 'syntax', filter: () => [leaf]},
    }).nodes[0].nodes[0].line,
    11,
  );
});

test('frozen syntax fragments retain receiver-backed source frames', () => {
  const content = ':seed\nbr child';
  for (const freeze of [false, true]) {
    const foreign = {filename: 'foreign.pg'};
    const sources = {
      get ['foreign.pg']() {
        return frames.get(this);
      },
    };
    const frames = new WeakMap([[sources, content]]);
    const fragment = filter(
      parse(lex(content, foreign), foreign),
      {
        seed: {type: 'pugneum', filter: () => 'p Seed'},
      },
      {...foreign, sources},
    );
    if (freeze) Object.freeze(fragment);
    assert.throws(
      () =>
        pg.render(':emit', {
          filename: 'main.pg',
          filters: {
            emit: {type: 'syntax', filter: () => [fragment]},
          },
        }),
      {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename: foreign.filename,
        line: 2,
        source: content,
      },
    );
  }
});

test('syntax output inherits coordinates only within its own source', () => {
  const source = 'p first\np second\n:emit';
  for (const filename of ['foreign.pg', 'main.pg', undefined]) {
    for (const coordinates of [{}, {line: 1}, {column: 4}]) {
      const br = {
        type: 'Tag',
        name: 'br',
        attrs: [],
        block: block(text('child')),
        filename,
        ...coordinates,
      };
      const options = {
        filename: 'main.pg',
        sources: {'foreign.pg': 'br child'},
        filters: {
          emit: {type: 'syntax', filter: () => [br]},
        },
      };
      const foreign = filename === 'foreign.pg';
      assert.throws(
        () => pg.render(source, options),
        (error) => {
          assert.equal(error.code, 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT');
          assert.equal(error.filename, filename || 'main.pg');
          assert.equal(
            br.column,
            coordinates.column ?? (foreign ? undefined : 1),
          );
          assert.equal(
            error.line,
            coordinates.line ?? (foreign ? undefined : 3),
          );
          assert.equal(
            error.column,
            error.line === undefined
              ? undefined
              : coordinates.column ?? (foreign ? undefined : 1),
          );
          return true;
        },
      );
    }
  }
});

test('image alternatives resolve only attributes used by text projection', () => {
  const render = (body) =>
    pg.render('references\n  pic /p\n:emit', {
      filters: {
        emit: {
          type: 'syntax',
          filter: () => [
            {
              type: 'ReferenceImage',
              name: 'pic',
              attrs: [],
              block: parse(lex(body)),
            },
          ],
        },
      },
    });
  for (const [body, alternative] of [
    ['span(title="#{ignored}") Visible', 'Visible'],
    ['img(alt=Available title="#{ignored}")', 'Available'],
    ['svg\n  img(alt="#{ignored}") Inside', 'Inside'],
    ['annotation-xml(encoding="#{ignored}") Inside', 'Inside'],
    ['math\n  annotation-xml(encoding="#{ignored}") Label', 'Label'],
    ['math\n  annotation-xml(encoding="#{ignored}")', ''],
    [
      'mixin relay\n  block\nmath\n  annotation-xml(encoding="#{ignored}")\n    +relay\n      | Through slot',
      'Through slot',
    ],
    [
      'math\n  annotation-xml(encoding="text/html" title="#{ignored}")\n    img(alt=Available)',
      'Available',
    ],
  ])
    assert.equal(render(body), '<img src="/p" alt="' + alternative + '">');
  for (const body of [
    'img(alt="#{required}")',
    'math\n  annotation-xml(encoding="#{required}")\n    img',
  ]) {
    assert.throws(() => render(body), {code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN'});
  }
});

test('independently generated dependency names retain the matching source in either include order', () => {
  for (const filename of [undefined, 'shared.pg']) {
    const generated = (value) =>
      filter(parse(lex(':emit', {filename}), {filename}), {
        emit: {type: 'pugneum', filter: () => value},
      });
    const one = generated('p First'),
      two = generated('p @[missing]');
    const original = two.nodes[0].filename;
    for (const order of [
      [one, two],
      [two, one],
    ]) {
      const entry = parse(lex('include one.pg\ninclude two.pg'));
      entry.nodes.forEach((node, index) => {
        node.file.ast = order[index];
      });
      const assembled = link.assemble(entry);
      const identities = assembled.nodes.map((node) => node.nodes[0].filename);
      assert.notEqual(identities[0], identities[1]);
      const missing = identities[order.indexOf(two)];
      const registry = filter.sources(assembled);
      assert.equal(registry[missing], 'p @[missing]');
      assert.equal(
        registry[Symbol.for('pugneum.generatedSourceOrigins')][missing],
        filename,
      );
      for (const resolve of [
        () => link(entry),
        () => link.resolve(assembled),
        () => link.resolve(block(...order)),
      ]) {
        assert.throws(resolve, {
          code: 'PUGNEUM:UNDEFINED_REFERENCE',
          filename: missing,
          source: 'p @[missing]',
        });
      }
      assert.throws(
        () => link(entry, {sources: {[original]: 'explicit source'}}),
        {code: 'PUGNEUM:UNDEFINED_REFERENCE', source: 'explicit source'},
      );
      assert.equal(two.nodes[0].filename, original);
    }
  }
});

test('forwarded image-label slots use the namespace where each helper yields', () => {
  const render = (declarations, call) =>
    pg.render(declarations + '\nreferences\n  pic /pic\n:emit', {
      warnings: [],
      filters: {
        emit: {
          type: 'syntax',
          filter: () => [
            {
              type: 'ReferenceImage',
              name: 'pic',
              attrs: [],
              block: parse(lex(call)),
            },
          ],
        },
      },
    });
  const call = '+outer\n  block inside\n    | Supplied';
  const visible =
    'mixin wrap\n  svg\n    block\nmixin outer\n  block stable\n  +wrap\n    img(alt=Nested)\n      block inside\n        | Default';
  const hidden =
    'mixin wrap\n  foreignObject\n    block\nmixin outer\n  block stable\n  svg\n    +wrap\n      img(alt=Nested)\n        block inside\n          | Default';
  assert.equal(render(visible, call), '<img src="/pic" alt="Supplied">');
  assert.equal(render(visible, '+outer'), '<img src="/pic" alt="Default">');
  assert.equal(render(hidden, '+outer'), '<img src="/pic" alt="Nested">');
  assert.throws(() => render(hidden, call), {
    code: 'PUGNEUM:UNEXPECTED_NAMED_BLOCK',
  });
  const chained = visible
    .replace('mixin outer', 'mixin middle\n  +wrap\n    block\nmixin outer')
    .replace('block stable\n  +wrap', 'block stable\n  +middle');
  assert.equal(render(chained, call), '<img src="/pic" alt="Supplied">');
  const callerEncoding =
    'mixin relay\n  block\nmixin outer(enc)\n  block stable\n  math\n    annotation-xml(encoding="#{enc}")\n      +relay\n        img(alt=Nested)\n          block inside';
  assert.equal(
    render(callerEncoding, call.replace('+outer', '+outer(application/xml)')),
    '<img src="/pic" alt="Supplied">',
  );
  assert.throws(
    () => render(callerEncoding, call.replace('+outer', '+outer(text/html)')),
    {code: 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'},
  );
  const parameterized =
    'mixin outer(enc)\n  mixin relay(mode)\n    math\n      annotation-xml(encoding="#{mode}")\n        block payload\n  block stable\n  +relay("#{enc}")\n    block payload\n      img(alt=Nested)\n        block inside';
  assert.equal(
    render(parameterized, call.replace('+outer', '+outer(application/xml)')),
    '<img src="/pic" alt="Supplied">',
  );
  assert.throws(
    () => render(parameterized, call.replace('+outer', '+outer(text/html)')),
    {code: 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'},
  );
});

test('image slot discovery uses declarations from selected branches in source order', () => {
  const image = (call) => ({
    type: 'syntax',
    filter: () => [
      {type: 'ReferenceImage', name: 'pic', attrs: [], block: parse(lex(call))},
    ],
  });
  const declared = 'mixin relay\n  svg\n    block\nmixin outer\n';
  const slots =
    '  block stable\n  +relay\n    img(alt=Nested)\n      block inside\n        | Default';
  for (const guard of ['given change', 'block hook']) {
    const source =
      declared +
      '  ' +
      guard +
      '\n    mixin relay\n      block\n' +
      slots +
      '\nreferences\n  pic /pic\n:emit';
    const call =
      '+outer' +
      (guard === 'block hook' ? '\n  block hook' : '') +
      '\n  block inside\n    | Supplied';
    assert.equal(
      pg.render(source, {warnings: [], filters: {emit: image(call)}}),
      '<img src="/pic" alt="Supplied">',
    );
  }
  const outer =
    'mixin outer\n  given work\n    +relay\n      img(alt=Nested)\n        block inside\n  block stable\nreferences\n  pic /pic\n';
  const late = 'mixin relay\n  svg\n    block\n:second';
  for (const first of ['', ':first\n']) {
    const html = pg.render(outer + first + late, {
      warnings: [],
      filters: {
        first: image('+outer'),
        second: image('+outer\n  block work\n  block inside\n    | Supplied'),
      },
    });
    assert.ok(html.endsWith('<img src="/pic" alt="Supplied">'), html);
  }
});

test('ownership preserves absent fields and the complete accepted node list', () => {
  const walk = require('pugneum-walker');
  const stages = [
    (root) => walk(root, null, {clone: true}),
    (root) => load(root, {lex, parse}),
    link.assemble,
    link.resolve,
    (root) =>
      filter(parse(lex(':emit')), {
        emit: {type: 'syntax', filter: () => [root]},
      }).nodes[0].nodes[0],
  ];
  for (const stage of stages) {
    const first = text('first');
    const children = [
      first,
      {
        type: 'Text',
        get val() {
          first.isFootnoteSeparator = true;
          children.push(text('late'));
          return 'second';
        },
      },
    ];
    const output = stage({type: 'Block', nodes: children});
    assert.deepEqual(
      output.nodes.map((child) => child.val),
      ['first', 'second'],
    );
    assert.equal(Object.hasOwn(output.nodes[0], 'isFootnoteSeparator'), false);
  }
});

test('ownership retains lost list members and ignores phase-specific replacement edges', () => {
  const list = [text('one'), text('two')];
  const root = block(block(...list), {
    type: 'Text',
    get val() {
      root.nodes[0].nodes.length = 0;
      return 'last';
    },
  });
  assert.deepEqual(link.assemble(root).nodes[0].nodes, list);
  const entry = parse(lex('include child.pg\np First'));
  const [include, paragraph] = entry.nodes;
  include.file.ast = block();
  Object.defineProperty(include.file, 'fullPath', {
    get() {
      paragraph.block = block(text('changed'));
      return 'child.pg';
    },
  });
  assert.equal(link(entry).nodes[1].block.nodes[0].val, 'First');
});

test('invalid dependency root types retain the rejected file and its coordinates', () => {
  const filename = '/virtual/main.pg',
    child = '/virtual/child.pg',
    source = 'include child.pg',
    contents = '\n\n\n x';
  for (const hasFilename of [true, false]) {
    const invalid = {
      type: 'Text',
      val: 'x',
      line: 4,
      column: 2,
      ...(hasFilename && {filename: child}),
    };
    const root = parse(lex(source, {filename}), {filename});
    const options = {
      lex,
      parse: () => invalid,
      filename,
      source,
      sources: {[child]: contents},
      resolve: () => child,
      read: () => contents,
    };
    const expected = {
      code: 'PUGNEUM:INVALID_AST',
      filename: child,
      line: 4,
      column: 2,
      source: contents,
    };
    assert.throws(() => load(root, options), expected);
    root.nodes[0].file.fullPath = child;
    root.nodes[0].file.ast = invalid;
    assert.throws(() => link.assemble(root, options), expected);
  }
});

test('preflight reads the generated source of the failing fragment before assembly', () => {
  const generated = (value) =>
    filter(parse(lex(':emit')), {
      emit: {type: 'pugneum', filter: () => value},
    });
  const first = generated('p First');
  const second = generated('p Second');
  second.nodes[0].nodes[0].attrs = [{name: 'title', val: false}];
  const original = second.nodes[0].filename;
  for (const order of [
    [first, second],
    [second, first],
  ]) {
    const entry = parse(lex('include one.pg\ninclude two.pg'));
    entry.nodes.forEach((node, index) => {
      node.file.ast = order[index];
    });
    for (const operation of [
      () => link.assemble(entry),
      () => link.resolve(block(...order)),
    ]) {
      assert.throws(operation, (failure) => {
        assert.equal(failure.code, 'PUGNEUM:INVALID_AST');
        assert.equal(failure.source, 'p Second');
        assert.ok(failure.filename.startsWith(original));
        assert.ok(failure.msg.includes(failure.filename));
        return true;
      });
    }
    assert.throws(
      () => link.assemble(entry, {sources: {[original]: 'overlay'}}),
      {code: 'PUGNEUM:INVALID_AST', filename: original, source: 'overlay'},
    );
  }
});

test('authored filenames reserve their spelling across generated source carriers', () => {
  const generated = filter(parse(lex(':emit')), {
    emit: {type: 'pugneum', filter: () => 'p Generated'},
  });
  const filename = generated.nodes[0].filename;
  const source = 'p @[missing]\n:emit';
  const authored = filter(
    parse(lex(source, {filename}), {filename}),
    {
      emit: {type: 'pugneum', filter: () => 'p Extra'},
    },
    {filename, sources: {[filename]: source}},
  );
  for (const order of [
    [generated, authored],
    [authored, generated],
  ]) {
    const entry = parse(lex('include one.pg\ninclude two.pg'));
    entry.nodes.forEach((node, index) => {
      node.file.ast = order[index];
    });
    const assembled = link.assemble(entry);
    const registry = filter.sources(assembled);
    const name = assembled.nodes[order.indexOf(generated)].nodes[0].filename;
    assert.notEqual(name, filename);
    assert.equal(registry[name], 'p Generated');
    assert.equal(registry[filename], source);
    assert.equal(
      Object.hasOwn(
        registry[Symbol.for('pugneum.generatedSourceOrigins')],
        filename,
      ),
      false,
    );
    for (const operation of [
      () => link(entry),
      () => link.resolve(block(...order)),
      () => link.resolve(assembled),
    ]) {
      assert.throws(operation, {
        code: 'PUGNEUM:UNDEFINED_REFERENCE',
        filename,
        source,
      });
    }
    assert.throws(
      () => link(entry, {sources: {[filename]: 'authored overlay'}}),
      {
        code: 'PUGNEUM:UNDEFINED_REFERENCE',
        filename,
        source: 'authored overlay',
      },
    );
  }
});

test('early structured filter serialization keeps independently retained source identities', () => {
  const filename = 'foreign.pg';
  const fragment = (result) =>
    filter(parse(lex(':seed', {filename}), {filename}), {
      seed: {type: 'pugneum', filter: () => result},
    });
  for (const [value, code] of [
    ['br child', 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT'],
    ['p @[missing]', 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT'],
  ]) {
    const second = fragment(value);
    Object.freeze(filter.sources(second));
    const original = second.nodes[0].filename;
    for (const siblings of [
      [second],
      [fragment('p First'), second],
      [second, fragment('p Last')],
    ]) {
      for (const overlay of [undefined, {[original]: 'source overlay'}]) {
        assert.throws(
          () =>
            pg.render(':outer:inner', {
              filename: 'main.pg',
              sources: overlay,
              filters: {
                outer: {type: 'html', filter: (input) => input},
                inner: {type: 'syntax', filter: () => siblings},
              },
            }),
          (failure) => {
            assert.equal(failure.code, code);
            assert.equal(failure.source, overlay ? 'source overlay' : value);
            assert.ok(failure.filename.startsWith(original));
            assert.equal(failure.line, 1);
            return true;
          },
        );
        assert.equal(second.nodes[0].filename, original);
      }
    }
  }
});

test('generated source mappings follow deferred include and extends edges without a local carrier', () => {
  for (const directive of ['include', 'extends']) {
    function fragment(result) {
      const options = {
        filename: '/virtual/host.pg',
        lex,
        parse,
        read: () => ':seed',
        resolve: () => '/virtual/nested.pg',
        warnings: [],
      };
      const source = directive + ' nested.pg';
      const ast = load(parse(lex(source, options), options), options);
      return filter(
        ast,
        {seed: {type: 'pugneum', filter: () => result}},
        options,
      );
    }
    const valid = fragment('p FIRST'),
      invalid = fragment('p @[missing]');
    // Undefined is also the public result for a Block without a registry.
    Object.defineProperty(
      invalid.nodes[0].file.ast,
      Symbol.for('pugneum.sourceRegistry'),
      {value: undefined},
    );
    for (const [first, second] of [
      [valid, invalid],
      [invalid, valid],
    ]) {
      const document = parse(lex('include a.pg\ninclude b.pg'));
      document.nodes[0].file.ast = first;
      document.nodes[1].file.ast = second;
      const assembled = link.assemble(document);
      const names = [];
      require('pugneum-walker')(assembled, (node) => {
        if (node.type === 'Tag') names.push(node.filename);
      });
      const registry = filter.sources(assembled);
      assert.notEqual(names[0], names[1]);
      assert.deepEqual(
        names.map((name) => registry[name]),
        first === valid
          ? ['p FIRST', 'p @[missing]']
          : ['p @[missing]', 'p FIRST'],
      );
      for (const run of [() => link(document), () => link.resolve(assembled)]) {
        assert.throws(run, {
          code: 'PUGNEUM:UNDEFINED_REFERENCE',
          source: 'p @[missing]',
        });
      }
    }
  }
});

test('a structured filter body retains its own source at the serialization boundary', () => {
  const filename = 'foreign.pg';
  for (const [source, code] of [
    ['br child', 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT'],
    ['p @[missing]', 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT'],
  ]) {
    for (const wrapped of [false, true]) {
      const foreign = filter(parse(lex(':seed', {filename}), {filename}), {
        seed: {type: 'pugneum', filter: () => source},
      });
      const original = foreign.nodes[0].filename;
      assert.throws(
        () =>
          pg.render(':emit', {
            filename: 'main.pg',
            filters: {
              emit: {
                type: 'syntax',
                filter: () => [
                  {
                    type: 'Filter',
                    name: 'outer',
                    attrs: [],
                    block: wrapped ? block(foreign) : foreign,
                  },
                ],
              },
              outer: {type: 'html', filter: (input) => input},
            },
          }),
        {code, filename: original, source},
      );
    }
  }
});

test('direct renderer diagnostics select the physical fragment during preflight and rendering', () => {
  const render = require('pugneum-renderer');
  const filename = 'same.pg';
  const fragment = (source) =>
    filter(parse(lex(':emit', {filename}), {filename}), {
      emit: {type: 'pugneum', filter: () => source},
    });
  for (const malformed of [false, true]) {
    for (const outer of ['plain', 'retained']) {
      const first = fragment('p Other'),
        second = fragment('br Wrong');
      const original = second.nodes[0].filename;
      if (malformed) second.nodes[0].nodes[0].name = '';
      const joined = outer === 'plain' ? block(first, second) : first;
      if (outer === 'retained') first.nodes.push(second);
      for (const overlay of [undefined, 'explicit override', '']) {
        const options =
          overlay === undefined ? {} : {sources: {[original]: overlay}};
        Object.defineProperty(filter.sources(second), 'unused', {
          configurable: true,
          get() {
            assert.fail('unrelated source provider was evaluated');
          },
        });
        assert.throws(
          () => render(joined, options),
          (e) => {
            assert.equal(
              e.code,
              malformed
                ? 'PUGNEUM:INVALID_TAG_NAME'
                : 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
            );
            assert.equal(e.source, overlay ?? 'br Wrong');
            assert.equal(
              e.filename,
              overlay === undefined ? original + ' [fragment 2]' : original,
            );
            assert.equal(e.line, 1);
            return true;
          },
        );
        assert.equal(second.nodes[0].filename, original);
      }
    }
  }
});

test('renderer output limits follow the active carrier of a shared syntax occurrence', () => {
  const render = require('pugneum-renderer');
  const fragment = (source) =>
    filter(parse(lex(':emit')), {
      emit: {type: 'pugneum', filter: () => source},
    });
  const one = fragment('| A'),
    two = fragment('| B');
  const filename = one.nodes[0].filename;
  two.nodes[0].nodes[0] = one.nodes[0].nodes[0];
  assert.throws(
    () => render(block(one, two), {compilationLimits: {outputBytes: 1}}),
    {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      filename: filename + ' [fragment 2]',
      source: '| B',
    },
  );
});

test('returned filter fragments retain their source during generated preflight', () => {
  const filename = 'part.pg';
  for (const overlay of [undefined, 'override', '']) {
    const fragment = filter(parse(lex(':seed', {filename}), {filename}), {
      seed: {type: 'pugneum', filter: () => 'p retained'},
    });
    const generated = fragment.nodes[0].filename;
    const source = filter.sources(fragment);
    Object.defineProperty(source, 'unrelated', {
      get() {
        assert.fail('an unrelated source was read');
      },
    });
    const host = {
      filename: 'main.pg',
      compilationLimits: {astNodes: 25},
      sources: overlay === undefined ? undefined : {[generated]: overlay},
    };
    assert.throws(
      () =>
        filter(
          parse(lex(':outer', host), host),
          {
            outer: {type: 'syntax', filter: () => [fragment]},
          },
          host,
        ),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        filename: generated,
        source: overlay ?? 'p retained',
      },
    );
  }
});

test('pending filters in a returned fragment keep their invocation and body source', () => {
  const filename = 'part.pg',
    source = 'p Original\n:boom\n  body\n:seed';
  for (const overlay of [undefined, 'override', '']) {
    const part = {filename, sources: {[filename]: source}};
    const fragment = parse(lex(source, part), part);
    const [pending] = fragment.nodes.splice(1, 1);
    filter(
      fragment,
      {seed: {type: 'pugneum', filter: () => 'p retained'}},
      part,
    );
    fragment.nodes.splice(1, 0, pending);
    const host = {
      filename: 'main.pg',
      sources: overlay === undefined ? undefined : {[filename]: overlay},
    };
    const seen = [];
    const main = parse(lex(':outer', host), host);
    assert.throws(
      () =>
        filter(
          main,
          {
            outer: {type: 'syntax', filter: () => [fragment]},
            boom: {
              type: 'text',
              filter(input, attrs, context) {
                seen.push([input, attrs.filename, context]);
                throw Error('stop');
              },
            },
          },
          host,
        ),
      {
        code: 'PUGNEUM:FILTER_ERROR',
        filename,
        line: 2,
        column: 1,
        source: overlay ?? source,
      },
    );
    assert.deepEqual(seen, [
      [
        'body',
        filename,
        {
          invocation: {filename, line: 2, column: 1, source: overlay ?? source},
          body: {
            filename: '<filter boom input from part.pg:2:1>',
            line: 1,
            column: 1,
            source: 'body',
          },
        },
      ],
    ]);
    assert.equal(main.nodes[0].type, 'Filter');
    assert.equal(pending.type, 'Filter');
  }
});

test('independent returned fragments disambiguate pending filter callback locations', () => {
  function pending(source) {
    const filename = 'same.pg';
    const part = filter(parse(lex(':seed', {filename}), {filename}), {
      seed: {type: 'pugneum', filter: () => source},
    });
    const body = part.nodes[0];
    const original = body.filename;
    const options = {filename: original};
    body.nodes = parse(lex(':probe', options), options).nodes;
    return part;
  }
  for (const overlay of [undefined, '']) {
    const fragments = [pending('p First'), pending('p Second')];
    const original = fragments[0].nodes[0].filename;
    const seen = [];
    const entry = parse(lex(':outer'));
    filter(
      entry,
      {
        outer: {type: 'syntax', filter: () => fragments},
        probe: {
          type: 'text',
          filter(input, attrs, context) {
            seen.push([
              attrs.filename,
              context.invocation.filename,
              context.invocation.source,
            ]);
            return input;
          },
        },
      },
      {sources: overlay === undefined ? undefined : {[original]: overlay}},
    );
    assert.deepEqual(seen, [
      [original, original, overlay ?? 'p First'],
      [
        overlay === undefined ? original + ' [fragment 2]' : original,
        overlay === undefined ? original + ' [fragment 2]' : original,
        overlay ?? 'p Second',
      ],
    ]);
    assert.equal(fragments[1].nodes[0].filename, original);
  }
});

test('a filter generating source inside a returned carrier publishes its new physical source', () => {
  const filename = 'part.pg';
  const part = filter(parse(lex(':seed', {filename}), {filename}), {
    seed: {type: 'pugneum', filter: () => 'p First'},
  });
  const source = part.nodes[0].filename;
  const options = {filename: source};
  part.nodes[0].nodes = parse(lex(':next', options), options).nodes;
  const entry = parse(lex(':outer'));
  filter(entry, {
    outer: {type: 'syntax', filter: () => [part]},
    next: {type: 'pugneum', filter: () => 'br bad'},
  });
  const sources = filter.sources(entry);
  const [name] = Object.keys(sources);
  assert.equal(sources[name], 'br bad');
  assert.equal(
    sources[Symbol.for('pugneum.generatedSourceOrigins')][name],
    filename,
  );
  for (const ast of [entry, link.resolve(entry)]) {
    assert.throws(() => require('pugneum-renderer')(ast), {
      code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
      filename: name,
      source: 'br bad',
    });
  }
});

test('taking ownership of frozen filter output keeps one identity for a receiver-backed source', () => {
  const filename = 'part.pg';
  const part = filter(parse(lex(':seed', {filename}), {filename}), {
    seed: {type: 'pugneum', filter: () => 'p First'},
  });
  const source = part.nodes[0].filename;
  const registry = filter.sources(part);
  Object.defineProperty(registry, source, {
    configurable: true,
    get() {
      assert.equal(this, registry);
      return 'p First';
    },
  });
  const options = {filename: source};
  part.nodes[0].nodes = parse(lex(':pending', options), options).nodes;
  Object.freeze(part);
  const seen = [];
  const entry = parse(lex(':outer'));
  filter(entry, {
    outer: {type: 'syntax', filter: () => [part]},
    pending: {
      type: 'text',
      filter: (input, attrs, context) => {
        seen.push([context.invocation.filename, context.invocation.source]);
        return input;
      },
    },
  });
  assert.deepEqual(seen, [[source, 'p First']]);
});

test('flattening mixin caller blocks keeps each supplied fragment source', () => {
  function fragment(source) {
    return filter(parse(lex(':emit')), {
      emit: {type: 'pugneum', filter: () => source},
    });
  }
  const render = require('pugneum-renderer');
  const source =
    'mixin shell\n  block foo\n  block\n+shell\n  block foo\n    p valid';
  const document = parse(lex(source));
  const part = fragment('br bad');
  const original = part.nodes[0].filename;
  document.nodes[1].block.nodes.push(part);
  assert.throws(() => render(document), {
    code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    filename: original,
    source: 'br bad',
  });

  const first = fragment('p First'),
    second = fragment('p Second');
  const options = {filename: original};
  const named = parse(lex('+shell\n  block foo\n    br bad', options), options)
    .nodes[0].block.nodes[0];
  first.nodes[0].nodes = [named];
  second.nodes[0].nodes = [named];
  document.nodes[1].block.nodes = [first, second];
  assert.throws(() => render(document), {
    code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    filename: original + ' [fragment 2]',
    source: 'p Second',
  });
});

test('independent walkers retain the identity of a missing source frame', (t) => {
  const other = independentWalker(t);
  const item = filter(parse(lex(':make')), {
    make: {type: 'pugneum', filter: () => 'img(src=two)'},
  });
  const name = item.nodes[0].filename;
  delete filter.sources(item)[name];
  const copy = other(item, null, {clone: true});
  const warnings = pg.createWarningCollector();
  link.resolve(block(item, load(copy, {lex, parse})), {warnings});
  assert.deepEqual(
    warnings.map((w) => [w.filename, w.source]),
    [[name, '']],
  );
});
