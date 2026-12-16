const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const filter = require('pugneum-filterer');

const parseAt = (source, filename) =>
  parse(lex(source, {filename}), {filename});

function publish(source, filename, sources) {
  return load(parseAt(source, filename), {
    lex,
    parse,
    filename,
    source,
    sources,
    canonicalize: (name) => name,
  });
}

function make(source, sources) {
  return filter(
    parseAt(':make', 'host.pg'),
    {make: {type: 'pugneum', filter: () => source}},
    {sources},
  );
}

test('ordinary filtering and rendering leave unused source accessors lazy', () => {
  const render = require('pugneum-renderer');
  const pg = require('../');
  const filename = 'entry.pg';
  for (const stage of ['facade', 'filterer', 'renderer']) {
    const source = stage === 'renderer' ? 'br bad' : ':pass';
    let reads = 0;
    const sources = {
      [filename]: source,
      get 'unused.pg'() {
        reads++;
        throw Error('unused source read');
      },
    };
    let calls = 0;
    const filters = {
      pass: {
        type: 'text',
        filter(input, attrs, context) {
          calls++;
          assert.equal(context.invocation.source, source);
          return 'Plain';
        },
      },
    };
    const options = {filename, sources, filters};
    if (stage === 'renderer')
      assert.throws(
        () => render(parse(lex(source, options), options), options),
        {
          code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
          filename,
          source,
        },
      );
    else {
      const result =
        stage === 'facade'
          ? pg.render(source, options)
          : render(
              filter(parse(lex(source, options), options), filters, options),
              options,
            );
      assert.equal(result, 'Plain');
      assert.equal(calls, 1);
    }
    assert.equal(reads, 0);
  }
});

test('a moved declaration keeps its diagnostic frame through a copied source block', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const walk = require('pugneum-walker');
  const source = 'mixin card\n  img(src=x)';
  for (const sourceFirst of [true, false]) {
    const donor = link.assemble(make(source));
    const [card] = donor.nodes.pop().nodes;
    const live = walk(donor, null, {clone: true});
    const middle = parseAt('', 'mid.pg');
    const doc = parseAt('+card', 'host.pg');
    doc.nodes.unshift(
      ...(sourceFirst ? [live, middle, card] : [card, middle, live]),
    );
    const location = {filename: card.filename, line: 2, column: 3, source};
    const warnings = [];
    link.resolve(doc, {warnings});
    assert.equal(warnings.length, 1);
    const [{code, filename, line, column, source: frame}] = warnings;
    assert.equal(code, 'PUGNEUM:IMG_WITHOUT_ALT');
    assert.deepEqual({filename, line, column, source: frame}, location);
    for (const input of [doc, walk(doc, null, {clone: true})]) {
      assert.throws(
        () => render(input, {compilationLimits: {outputBytes: 0}}),
        {
          ...location,
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          resource: 'outputBytes',
        },
      );
    }
    // A malformed tree stops validation at the image. A later sibling's
    // source is only available once the whole tree has been validated.
    const partial = sourceFirst ? location : {...location, source: ''};
    if (sourceFirst)
      assert.throws(
        () => filter(doc, {}, {compilationLimits: {astNodes: 10}}),
        {
          ...location,
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          resource: 'astNodes',
        },
      );
    card.block.nodes[0].name = '9';
    assert.throws(() => render(doc), {
      ...partial,
      code: 'PUGNEUM:INVALID_TAG_NAME',
    });
    assert.throws(() => render(doc, {sources: {[card.filename]: source}}), {
      ...location,
      code: 'PUGNEUM:INVALID_TAG_NAME',
    });
  }
});

test('filter limits retain a moved declaration’s source and undo earlier rewrites', () => {
  const walk = require('pugneum-walker');
  const source = 'mixin card\n  img(src=x)';
  for (const frozen of [false, true]) {
    const donor = make(source);
    const [card] = donor.nodes.pop().nodes;
    const first = walk(donor, null, {clone: true});
    const second = walk(donor, null, {clone: true});
    const doc = make('p First');
    if (frozen) Object.freeze(filter.sources(doc));
    const [more, call] = parseAt(':more\n+card', 'host.pg').nodes;
    doc.nodes = [first, second, card, more, call];
    let calls = 0;
    const filters = {
      more: {
        type: 'text',
        filter() {
          calls++;
          return '';
        },
      },
    };
    // Stop on the image in the final validation after rewriting :more.
    assert.throws(
      () => filter(doc, filters, {compilationLimits: {astNodes: 37}}),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        resource: 'astNodes',
        filename: card.filename + ' [fragment 2]',
        line: 2,
        column: 3,
        source,
      },
    );
    assert.equal(calls, 1);
    assert.equal(more.type, 'Filter');
    assert.equal(filter(doc, filters), doc);
    assert.equal(calls, 2);
    assert.equal(require('pugneum-renderer')(doc), '<img src="x">');
  }
});

test('source-map copies and mixin warnings use only the child map’s origin table', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const {sourceOrigin} = require('pugneum-error/source-registry');
  const emit = (filename, source, sources) =>
    filter(
      parseAt(':emit', filename),
      {
        emit: {type: 'pugneum', filter: () => source},
      },
      {filename, sources},
    );
  const prior = emit('host.pg', 'p first', {});
  const parent = filter.sources(prior);
  const key = prior.nodes[0].filename;
  const declaration = 'mixin helper\n  p unused';
  for (const frozen of [false, true]) {
    const child = Object.create(parent);
    Object.defineProperty(child, key, {value: ':emit'});
    if (frozen) Object.freeze(child);
    const fragment = emit(key, declaration, child);
    const retained = filter.sources(fragment);
    const generated = fragment.nodes[0].filename;
    assert.equal(sourceOrigin(retained, generated), key);
    assert.equal(Object.hasOwn(child, generated), false);
    for (const [stage, ast] of [
      [link.resolve, fragment],
      [render, parseAt(declaration, key)],
    ]) {
      const warnings = [];
      stage(ast, {filename: 'host.pg', sources: child, warnings});
      assert.deepEqual(warnings, []);
    }
    assert.equal(sourceOrigin(parent, key), 'host.pg');
  }
});

test('a physical load supersedes a previous generated origin in a copied registry', () => {
  const link = require('pugneum-linker');
  const registries = require('pugneum-error/source-registry');
  const generated = filter(parseAt(':make\n:other', 'host.pg'), {
    make: {type: 'pugneum', filter: () => 'p Generated'},
    other: {type: 'pugneum', filter: () => 'p Other'},
  });
  const [filename, other] = generated.nodes.map((node) => node.filename);
  const sources = registries.merge(filter.sources(generated));
  const source = 'mixin helper\n  p unused';
  const loaded = publish(source, filename, sources);
  assert.equal(registries.sourceOrigin(sources, filename), filename);
  assert.equal(filter.sources(generated)[filename], 'p Generated');
  const warnings = [];
  link.resolve(
    {type: 'Block', nodes: [parseAt('p Page', 'host.pg'), loaded]},
    {filename: 'host.pg', sources, warnings},
  );
  assert.deepEqual(warnings, []);
  const next = filter(
    parseAt(':make', filename),
    {make: {type: 'pugneum', filter: () => 'p Next'}},
    {filename, sources},
  );
  const nextSources = filter.sources(next);
  assert.equal(
    registries.sourceOrigin(nextSources, next.nodes[0].filename),
    filename,
  );
  for (const copy of [
    registries.merge(sources),
    registries.compose(new Set([sources])).sources,
    registries.compose(new Set(), sources).sources,
    filter.sources(require('pugneum-walker')(next, null, {clone: true})),
  ]) {
    assert.equal(registries.sourceOrigin(copy, filename), filename);
    assert.equal(registries.sourceOrigin(copy, other), 'host.pg');
  }
});

test('physical provenance survives registry copies reused as source overlays', () => {
  const link = require('pugneum-linker');
  const registries = require('pugneum-error/source-registry');
  const emit = (source, sources = {}) =>
    filter(
      parseAt(':make', 'host.pg'),
      {
        make: {type: 'pugneum', filter: () => source},
      },
      {sources},
    );
  const original = emit('p old');
  const sources = registries.merge(filter.sources(original));
  const filename = original.nodes[0].filename;
  load(parseAt('p physical', filename), {
    lex,
    parse,
    filename,
    source: 'p physical',
    sources,
    canonicalize: (name) => name,
  });
  for (const overlay of [
    sources,
    registries.merge(sources),
    filter.sources(link.assemble(original, {sources})),
  ]) {
    const warnings = [];
    const unused = 'mixin helper\n  p ignored';
    link.resolve(emit(unused), {
      filename: 'host.pg',
      sources: overlay,
      warnings,
    });
    assert.equal(overlay[filename], 'p physical');
    assert.deepEqual(
      warnings.map((w) => [w.code, w.source]),
      [['PUGNEUM:UNUSED_MIXIN', unused]],
    );
    assert.notEqual(warnings[0].filename, filename);
  }
  for (const frozen of [false, true]) {
    const prior = emit('p old');
    const map = registries.merge(filter.sources(prior));
    const key = prior.nodes[0].filename;
    const file = load(parse(lex('include:text data.txt')), {
      lex,
      parse,
      sources: map,
      resolve: () => key,
      read: () => Buffer.from([0xff]),
    }).nodes[0].file;
    file.raw[0] = 65;
    assert.equal(file.str, 'A');
    assert.equal(Object.hasOwn(map, key), false);
    if (frozen) Object.freeze(map);
    const fresh = emit('p fresh', map);
    assert.notEqual(fresh.nodes[0].filename, key);
  }
});

test('loaded text stays separate from generated diagnostic frames in every stage', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  for (const reused of [false, true]) {
    const prior = make('p old');
    const sources = reused
      ? require('pugneum-error/source-registry').merge(filter.sources(prior))
      : {};
    const key = prior.nodes[0].filename;
    const source = 'p physical';
    publish(source, key, sources);
    for (const frozen of [false, true]) {
      if (frozen) Object.freeze(sources);
      const options = {sources, filename: 'host.pg'};
      for (const stage of [link.resolve, render]) {
        const warnings = [];
        const text = 'mixin helper\n  p unused';
        stage(make(text), {...options, warnings});
        assert.deepEqual(
          warnings.map((w) => [w.code, w.source, w.filename]),
          [['PUGNEUM:UNUSED_MIXIN', text, key + ' [fragment 2]']],
        );
      }
      const selected = key + ' [fragment 2]';
      assert.throws(() => render(make('br bad'), options), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename: selected,
        source: 'br bad',
      });
      const fragment = make('p previous');
      fragment.nodes[0].nodes = parseAt(':inspect', key).nodes;
      const seen = [];
      filter(
        fragment,
        {
          inspect: {
            type: 'pugneum',
            filter(input, attrs, {invocation}) {
              seen.push([
                attrs.filename,
                invocation.filename,
                invocation.source,
              ]);
              return 'p new';
            },
          },
        },
        options,
      );
      assert.deepEqual(seen, [[selected, selected, 'p previous']]);
      assert.equal(filter.sources(fragment)[key], source);
      assert.equal(filter.sources(fragment)[selected], 'p previous');
      assert.equal(fragment.nodes[0].filename, selected);
    }
  }
});

test('two independently generated fragments keep their names and diagnostic frames', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  for (const frozen of [false, true]) {
    const sources = {'host.pg': ':make'};
    if (frozen) Object.freeze(sources);
    const first = make('img(src=left)', sources);
    const second = make('img(src=right)', sources);
    const key = first.nodes[0].filename;
    const other = key + ' [fragment 2]';
    assert.equal(second.nodes[0].filename, key);
    assert.notEqual(filter.sources(first), filter.sources(second));
    assert.deepEqual(Reflect.ownKeys(sources), ['host.pg']);
    const doc = {type: 'Block', nodes: [first, second]};
    for (const tree of [doc, link.assemble(doc)]) {
      const warnings = [];
      const resolved = link.resolve(tree, {sources, warnings});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        [
          ['PUGNEUM:IMG_WITHOUT_ALT', key, 'img(src=left)'],
          ['PUGNEUM:IMG_WITHOUT_ALT', other, 'img(src=right)'],
        ],
      );
      assert.equal(render(resolved), '<img src="left"><img src="right">');
      assert.equal(filter.sources(resolved)[key], 'img(src=left)');
      assert.equal(filter.sources(resolved)[other], 'img(src=right)');
    }
  }
});

test('an explicit override survives output generated beside or inside an assembled fragment', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const source = 'br foreign';
  for (const kind of ['physical', 'plain', 'empty', 'generated', 'absent']) {
    for (const frozen of [false, true]) {
      for (const position of [
        'before',
        'after',
        'inside',
        'sibling',
        'authored',
      ]) {
        const fragment = make(source);
        const key = fragment.nodes[0].filename;
        const sources =
          kind === 'generated' ? filter.sources(make('p previous')) : {};
        if (kind === 'physical') publish('p physical', key, sources);
        if (kind === 'plain') sources[key] = 'plain';
        if (kind === 'empty')
          Object.defineProperty(sources, key, {
            get() {
              assert.equal(this, sources);
              return '';
            },
          });
        const inspections =
          position === 'inside' ? ':probe\n:extra\n:probe' : ':probe';
        fragment.nodes[0].nodes.unshift(...parseAt(inspections, key).nodes);
        const seen = [];
        const filters = {
          extra: {type: 'pugneum', filter: () => 'p more'},
          probe: {
            type: 'text',
            filter(input, attrs, {invocation}) {
              seen.push([
                attrs.filename,
                invocation.filename,
                invocation.source,
              ]);
              return input;
            },
          },
        };
        const root = parseAt(
          position === 'before' || position === 'after' ? ':extra' : '',
          'main.pg',
        );
        if (position === 'before') root.nodes.push(fragment);
        else root.nodes.unshift(fragment);
        const authored = position === 'authored';
        if (authored || position === 'sibling')
          root.nodes.unshift(
            filter(parseAt(':extra', authored ? key : 'other.pg'), filters, {
              sources: authored && kind === 'generated' ? {} : sources,
            }),
          );
        if (frozen) Object.freeze(sources);
        const options = {sources};
        filter(root, filters, options);
        const reserved = authored || kind === 'physical';
        const filename = reserved ? key + ' [fragment 2]' : key;
        const expected = reserved ? source : sources[key] ?? source;
        const probe = [filename, filename, expected];
        assert.deepEqual(
          seen,
          position === 'inside' ? [probe, probe] : [probe],
        );
        for (const downstream of [options, {sources: {[key]: 'later'}}, {}]) {
          const separate =
            reserved || (!downstream.sources && kind !== 'absent');
          const name = separate ? key + ' [fragment 2]' : key;
          const frame = separate ? source : downstream.sources?.[key] ?? source;
          fragment.nodes[0].nodes.unshift(...parseAt(':probe', key).nodes);
          filter(root, filters, downstream);
          assert.deepEqual(seen.at(-1), [name, name, frame]);
          const resolved = link.resolve(root, downstream);
          for (const input of [root, resolved])
            assert.throws(() => render(input, downstream), {
              code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
              filename: name,
              source: frame,
            });
        }
      }
    }
  }
});

test('the facade reserves physical source names for generated mixin warnings', () => {
  const pg = require('../');
  for (const source of [':make', ':extra\n:make', ':make\n:extra']) {
    const sources = {};
    const reserved = make('p Other').nodes[0].filename;
    publish('p physical', reserved, sources);
    const warnings = [];
    const local = 'mixin helper\n  i unused';
    const html = pg.render(source, {
      filename: 'host.pg',
      sources,
      warnings,
      filters: {
        make: {type: 'pugneum', filter: () => local},
        extra: {type: 'pugneum', filter: () => 'p more'},
      },
    });
    assert.equal(html, source === ':make' ? '' : '<p>more</p>');
    assert.equal(sources[reserved], 'p physical');
    assert.deepEqual(
      warnings.map((w) => [w.code, w.source]),
      [['PUGNEUM:UNUSED_MIXIN', local]],
    );
    assert.notEqual(warnings[0].filename, reserved);
  }
});

test('the published filter root keeps a physical refresh made during the pass', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  for (const early of [false, true]) {
    const sources = {};
    const key = make('p old', sources).nodes[0].filename;
    const source = 'mixin helper\n  p unused\nbr bad';
    const included = load(parse(lex('include:text data.txt')), {
      lex,
      parse,
      sources,
      resolve: () => key,
      read: () => source,
    });
    if (early) assert.equal(included.nodes[0].file.str, source);
    const root = filter(parseAt(':other', 'host.pg'), {
      other: {type: 'pugneum', filter: () => 'p ordinary'},
    });
    root.nodes.push(
      ...included.nodes,
      ...parseAt(source, key).nodes,
      ...parseAt(':more', 'more.pg').nodes,
    );
    filter(
      root,
      {more: {type: 'pugneum', filter: () => 'p output'}},
      {sources},
    );
    assert.equal(sources[key], source);
    assert.equal(filter.sources(root)[key], source);
    const warnings = [];
    const resolved = link.resolve(root, {filename: 'host.pg', warnings});
    assert.deepEqual(warnings, []);
    assert.throws(() => render(resolved), {
      code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
      filename: key,
      source,
    });
  }
});

test('retained roots publish physical writes and clears without generating more source', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const filename = 'part.pg';
  const current = 'br current';
  for (const clear of [false, true]) {
    const original = {};
    const sources = {};
    publish('p obsolete', filename, original);
    const root = make('p Host', original);
    const prior = filter.sources(root);
    const bytes = Buffer.from(current);
    if (clear) bytes[0] = 0xff;
    const pending = load(parse(lex('include:text data.txt\n:use')), {
      lex,
      parse,
      sources,
      resolve: () => filename,
      read: () => bytes,
    });
    if (clear) pending.nodes[0].file.raw[0] = current.charCodeAt(0);
    root.nodes.push(...pending.nodes);
    root.nodes.push(...parseAt(current, filename).nodes);
    const options = {sources};
    assert.throws(() => filter(root, {use: null}, options), {
      code: 'PUGNEUM:INVALID_FILTER_DESCRIPTOR',
    });
    assert.equal(filter.sources(root), prior);
    assert.equal(Object.hasOwn(sources, filename), false);
    filter(
      root,
      {
        use: {type: 'text', filter: (input) => input},
      },
      options,
    );
    const retained = filter.sources(root);
    assert.equal(original[filename], 'p obsolete');
    assert.equal(Object.hasOwn(retained, filename), !clear);
    assert.equal(retained[filename], clear ? undefined : current);
    filter(root, {}, {sources: {[filename]: 'temporary'}});
    assert.equal(filter.sources(root), retained);
    for (const input of [root, link.resolve(root)])
      assert.throws(() => render(input), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename,
        source: clear ? '' : current,
      });
  }
});

test('a rolled-back nested read leaves a retained root unchanged', () => {
  const sources = {};
  const root = make('p Host');
  const retained = filter.sources(root);
  const filename = 'part.pg';
  publish('p previous', filename, sources);
  const pending = load(parse(lex('include:fail data.txt')), {
    lex,
    parse,
    sources,
    resolve: () => filename,
    read: () => 'p discarded',
  });
  root.nodes.push(...parseAt(':outer', 'host.pg').nodes);
  filter(
    root,
    {
      outer: {
        type: 'text',
        filter() {
          const fail = {
            type: 'text',
            filter() {
              throw Error('stop');
            },
          };
          assert.throws(() => filter(pending, {fail}, {sources}), {
            code: 'PUGNEUM:FILTER_ERROR',
          });
          return '';
        },
      },
    },
    {sources},
  );
  assert.equal(sources[filename], 'p previous');
  assert.equal(filter.sources(root), retained);
});

test('a nested load refreshes the next callback on an existing physical source', () => {
  const filename = 'part.pg';
  const source = 'p refreshed\n:probe';
  for (const shared of [true, false]) {
    for (const lazy of [false, true]) {
      const sources = {};
      const root = make('p Earlier', shared ? sources : {});
      root.nodes.push(
        ...publish(':import', filename, sources).nodes,
        ...parseAt(source, filename).nodes,
      );
      const seen = [];
      filter(
        root,
        {
          import: {
            type: 'text',
            filter(input, attrs, {invocation}) {
              seen.push(invocation);
              if (!lazy) {
                publish(source, filename, sources);
                return '';
              }
              const file = load(parse(lex('include:text piece.txt')), {
                lex,
                parse,
                sources,
                resolve: () => filename,
                read: () => source,
              }).nodes[0].file;
              assert.equal(file.str, source);
              return '';
            },
          },
          probe: {
            type: 'text',
            filter(input, attrs, {invocation}) {
              seen.push(invocation);
              return input;
            },
          },
        },
        {sources},
      );
      assert.deepEqual(seen, [
        {filename, line: 1, column: 1, source: ':import'},
        {filename, line: 2, column: 1, source},
      ]);
      assert.equal(filter.sources(root)[filename], source);
    }
  }
});

test('a cleared physical frame overrides a retained copy of the old file', () => {
  const link = require('pugneum-linker');
  const {merge} = require('pugneum-error/source-registry');
  const sources = {};
  const filename = 'part.pg';
  const previous = link.assemble(
    filter(
      publish(':make', filename, sources),
      {make: {type: 'pugneum', filter: () => 'p Previous'}},
      {sources},
    ),
  );
  const bytes = Buffer.from('img(src=picture)');
  bytes[0] = 0xff;
  const file = load(parse(lex('include:text bytes.bin')), {
    lex,
    parse,
    sources,
    resolve: () => filename,
    read: () => bytes,
  }).nodes[0].file;
  file.raw[0] = 0x69;
  const current = parseAt(file.str, filename);
  assert.equal(Object.hasOwn(sources, filename), false);
  for (const frame of [undefined, '', 'current source']) {
    if (frame !== undefined) sources[filename] = frame;
    for (const nodes of [
      [current, previous],
      [previous, current],
    ]) {
      const warnings = [];
      const result = link.resolve({type: 'Block', nodes}, {sources, warnings});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        [['PUGNEUM:IMG_WITHOUT_ALT', filename, frame ?? '']],
      );
      for (const copy of [
        filter.sources(result),
        merge(filter.sources(previous), sources),
      ]) {
        assert.equal(Object.hasOwn(copy, filename), frame !== undefined);
        assert.equal(copy[filename], frame);
      }
    }
  }
  assert.equal(filter.sources(previous)[filename], ':make');
});

test('filter rollback preserves a nested physical source committed at its generated name', () => {
  const registries = require('pugneum-error/source-registry');
  for (const lazy of [false, true]) {
    const sources = {};
    const filename = make('p generated').nodes[0].filename;
    const options = {filename: 'host.pg', sources};
    assert.throws(
      () =>
        filter(
          parse(lex(':make\n:after', options), options),
          {
            make: {type: 'pugneum', filter: () => 'p generated'},
            after: {
              type: 'text',
              filter() {
                assert.equal(Object.hasOwn(sources, filename), false);
                if (lazy) {
                  const file = load(parse(lex('include:text data.txt')), {
                    lex,
                    parse,
                    sources,
                    resolve: () => filename,
                    read: () => 'p physical',
                  }).nodes[0].file;
                  assert.equal(file.str, 'p physical');
                } else
                  load(parse(lex('p physical', {filename}), {filename}), {
                    lex,
                    parse,
                    filename,
                    source: 'p physical',
                    sources,
                    canonicalize: (name) => name,
                  });
                assert.equal(sources[filename], 'p physical');
                throw Error('outer failure');
              },
            },
          },
          options,
        ),
      {code: 'PUGNEUM:FILTER_ERROR'},
    );
    assert.equal(sources[filename], 'p physical');
    assert.equal(registries.sourceOrigin(sources, filename), filename);
  }
});

test('refiltering preserves a retained generated source against a physical name without text', () => {
  const link = require('pugneum-linker');
  const {sourceOrigin} = require('pugneum-error/source-registry');
  const filename = 'host.pg';
  const generate = (source, sources) =>
    filter(
      parseAt(':make', filename),
      {
        make: {type: 'pugneum', filter: () => source},
      },
      {sources},
    );
  const physical = {};
  const key = generate('p old', physical).nodes[0].filename;
  const selected = key + ' [fragment 2]';
  const file = load(parse(lex('include:text data.txt')), {
    lex,
    parse,
    sources: physical,
    resolve: () => key,
    read: () => Buffer.from([0xff]),
  }).nodes[0].file;
  file.raw[0] = 65;
  assert.equal(file.str, 'A');
  const refilter = (tree) =>
    filter(
      tree,
      {add: {type: 'pugneum', filter: () => 'p extra'}},
      {sources: physical},
    );
  const source = 'mixin helper\n  p unused';
  for (const override of [undefined, '', 'override']) {
    if (override !== undefined)
      Object.defineProperty(physical, selected, {
        value: override,
        configurable: true,
      });
    const fragment = generate(source);
    fragment.nodes.push(...parseAt(':add', 'extra.pg').nodes);
    const output = refilter(fragment);
    const registry = filter.sources(output);
    assert.equal(Object.hasOwn(registry, key), false);
    assert.equal(registry[selected], override ?? source);
    assert.equal(sourceOrigin(registry, selected), filename);
    const warnings = [];
    link.resolve(output, {filename, warnings});
    assert.deepEqual(
      warnings.map((w) => [w.code, w.filename, w.source]),
      [['PUGNEUM:UNUSED_MIXIN', selected, override ?? source]],
    );
    assert.equal(Object.hasOwn(physical, key), false);
  }
  delete physical[selected];

  // An independent nested carrier keeps its local name. An authored filename
  // can reserve the provisional suffix when the complete tree is inspected.
  const primary = generate('img(src=owned)');
  const foreign = generate('img(src=foreign)');
  const ownAttr = primary.nodes[0].nodes[0].attrs[0];
  const attributeDescriptor = Object.getOwnPropertyDescriptor(
    ownAttr,
    'filename',
  );
  Object.defineProperty(ownAttr, 'filename', {
    configurable: true,
    enumerable: attributeDescriptor.enumerable,
    get() {
      assert.equal(this, ownAttr);
      return key;
    },
  });
  primary.nodes.push(
    foreign,
    ...parseAt('p authored', selected).nodes,
    ...parseAt(':add', 'extra.pg').nodes,
  );
  const updated = refilter(primary);
  const collected = [];
  link.resolve(updated, {filename, warnings: collected});
  const frames = new Map(collected.map((w) => [w.source, w.filename]));
  assert.equal(frames.size, 2);
  assert.notEqual(frames.get('img(src=owned)'), selected);
  assert.notEqual(frames.get('img(src=owned)'), frames.get('img(src=foreign)'));
  assert.equal(ownAttr.filename, frames.get('img(src=owned)'));
  assert.equal(foreign.nodes[0].filename, key);

  // A nonconfigurable coordinate can prevent in-place publication. Revert
  // prior remaps, the completed invocation, and the original registry.
  const locked = generate('img(src=locked)');
  const originalSources = filter.sources(locked);
  const child = locked.nodes[0];
  const tag = child.nodes[0];
  const attr = tag.attrs[0];
  Object.defineProperty(attr, 'filename', {
    value: key,
    writable: false,
    configurable: false,
  });
  const invocation = parseAt(':add', 'extra.pg').nodes[0];
  locked.nodes.push(invocation);
  assert.throws(() => refilter(locked), {code: 'PUGNEUM:INVALID_AST'});
  assert.equal(locked.nodes[0], child);
  assert.equal(child.filename, key);
  assert.equal(tag.filename, key);
  assert.equal(attr.filename, key);
  assert.equal(locked.nodes[1], invocation);
  assert.equal(invocation.type, 'Filter');
  assert.equal(filter.sources(locked), originalSources);
  assert.deepEqual(Object.getOwnPropertyNames(originalSources), [key]);
});

test('saved scalar filenames stay reserved for assembly and new output', () => {
  const link = require('pugneum-linker');
  const generated = 'p unrelated';
  const filename = make(generated).nodes[0].filename;
  const source = ':text\n  caption Original';
  for (const stage of ['assemble', 'generate', 'direct']) {
    for (const reverse of [false, true]) {
      const holder = parseAt(':verbatim', 'holder.pg');
      holder.nodes[0].block = filter(
        parseAt(source, filename),
        {},
        {
          filename,
          source,
        },
      );
      filter(holder, {});
      const outer = parseAt(':table', 'out.pg');
      outer.nodes[0].block = holder;
      const sibling =
        stage === 'generate' ? parseAt(':make', 'host.pg') : make(generated);
      const doc = {
        type: 'Block',
        nodes: reverse ? [outer, sibling] : [sibling, outer],
      };
      const input = stage === 'assemble' ? link.assemble(doc) : doc;
      const filters = {make: {type: 'pugneum', filter: () => generated}};
      assert.throws(() => filter(input, filters), {
        code: 'PUGNEUM:TABLE_WITHOUT_ROWS',
        filename,
        line: 2,
        column: 3,
        source,
      });
    }
  }
});

test('an identity input keeps its source after consuming a separate root', () => {
  const link = require('pugneum-linker');
  const source = ':text\n  caption First';
  const generate = (text) =>
    filter(parseAt(':make', 'host.pg').nodes[0], {
      make: {type: 'pugneum', filter: () => text},
    });
  const filename = generate(source).filename;
  for (const stage of [(tree) => tree, link.assemble, link.resolve]) {
    for (const mode of ['sibling', 'parent', 'authored']) {
      for (const override of [undefined, '', 'current']) {
        const root = parseAt(':text', 'holder.pg');
        root.nodes[0].block =
          mode === 'authored'
            ? filter(parseAt(source, filename), {}, {filename, source})
            : generate(source);
        filter(root, {});
        const other = generate('p unrelated');
        if (mode !== 'sibling') other.nodes.unshift(root);
        const doc = stage(
          mode === 'sibling' ? {type: 'Block', nodes: [root, other]} : other,
        );
        const table = parseAt(':table', 'report.pg').nodes[0];
        table.block = doc.nodes[0];
        doc.nodes[0] = table;
        const sources =
          override === undefined ? undefined : {[filename]: override};
        assert.throws(() => filter(doc, {}, {sources}), {
          code: 'PUGNEUM:TABLE_WITHOUT_ROWS',
          filename,
          source: override ?? source,
          line: 2,
          column: 3,
        });
      }
    }
  }
});

test('a saved input stays independent of output from the current pass', () => {
  const source = ':text\n  caption Original';
  const generate = (value) => ({type: 'pugneum', filter: () => value});
  for (const override of [undefined, '', 'updated']) {
    const child = filter(parseAt(':make', 'host.pg').nodes[0], {
      make: generate(source),
    });
    const filename = child.filename;
    const saved = parseAt(':text', 'holder.pg');
    saved.nodes[0].block = child;
    filter(saved, {});
    const table = parseAt(':table', 'out.pg').nodes[0];
    table.block = saved;
    const filters = {
      make: generate('p unrelated'),
    };
    const sources = override === undefined ? undefined : {[filename]: override};
    const doc = parseAt(':make', 'host.pg');
    doc.nodes.push(table);
    assert.throws(() => filter(doc, filters, {sources}), {
      code: 'PUGNEUM:TABLE_WITHOUT_ROWS',
      filename,
      source: override ?? source,
      line: 2,
      column: 3,
    });
  }
});

test('mixin expansion keeps generated scalar inputs with their source', () => {
  const link = require('pugneum-linker');
  const source = ':text\n  caption Original';
  for (const override of [undefined, '', 'updated']) {
    const original = filter(parseAt(':make', 'host.pg').nodes[0], {
      make: {type: 'pugneum', filter: () => source},
    });
    const filename = original.filename;
    const tree = parseAt('mixin show\n  p base\n+show', 'host.pg');
    const sources = override === undefined ? undefined : {[filename]: override};
    tree.nodes[0].block.nodes = [original];
    const result = link.resolve(tree, {sources});
    const table = parseAt(':table', 'probe.pg').nodes[0];
    table.block = result.nodes[0];
    result.nodes[0] = table;
    assert.throws(() => filter(result, {}), {
      code: 'PUGNEUM:TABLE_WITHOUT_ROWS',
      filename,
      source: override ?? source,
      line: 2,
      column: 3,
    });
  }
});

test('a moved Text input does not take its new parent’s generated source', () => {
  const link = require('pugneum-linker');
  const walk = require('pugneum-walker');
  const source = ':text\n  caption Original';
  const generate = (value) =>
    filter(parseAt(':make', 'host.pg').nodes[0], {
      make: {type: 'pugneum', filter: () => value},
    });
  for (const stage of [(doc) => doc, link.assemble, link.resolve]) {
    for (const clone of [false, true]) {
      for (const override of [undefined, 'current']) {
        const original = generate(source);
        const filename = original.filename;
        const other = generate('p unrelated');
        const table = parseAt(':table', 'holder.pg').nodes[0];
        table.block = {type: 'Block', nodes: [original.nodes[0]]};
        other.nodes.unshift(table);
        const result = stage(other);
        const input = clone ? walk(result, null, {clone: true}) : result;
        const sources =
          override === undefined ? undefined : {[filename]: override};
        assert.throws(() => filter(input, {}, {sources}), {
          code: 'PUGNEUM:TABLE_WITHOUT_ROWS',
          filename,
          source: override ?? source,
          line: 2,
          column: 3,
        });
      }
    }
  }
});

test('each identity callback resolves its body in the current source view', () => {
  const source = ':outer:inner\n  input';
  for (const split of [false, true]) {
    for (const mode of ['authored', 'empty', 'transformed']) {
      const key = 'host.pg';
      const current = mode === 'empty' ? '' : source + '\n//- updated';
      let reads = 0;
      const sources = {
        get [key]() {
          assert.equal(this, sources);
          return ++reads === 1 ? source : current;
        },
      };
      const doc = parseAt(source, key);
      const outer = doc.nodes[0];
      const options = {sources};
      const frames = [];
      const filters = {
        inner: {
          type: 'text',
          filter(input, attrs, context) {
            frames.push(context);
            return mode === 'transformed' ? 'changed' : input;
          },
        },
        outer: {
          type: 'text',
          filter(input, attrs, context) {
            frames.push(context);
            return input;
          },
        },
      };
      if (split) {
        doc.nodes[0] = outer.block;
        filter(doc, filters, options);
        doc.nodes[0] = outer;
      }
      filter(doc, filters, options);
      const [before, after] = frames;
      assert.equal(reads, 2);
      assert.ok(Object.isFrozen(before.body));
      assert.deepEqual(before.body, {
        filename: key,
        source,
        line: 2,
        column: 3,
      });
      assert.deepEqual(after.invocation, {
        filename: key,
        source: current,
        line: 1,
        column: 1,
      });
      assert.deepEqual(
        after.body,
        mode === 'transformed'
          ? {
              filename: '<filter outer input from host.pg:1:1>',
              source: 'changed',
              line: 1,
              column: 1,
            }
          : {filename: key, source: current, line: 2, column: 3},
      );
    }
  }
});

test('an ordinary body shares its invocation source snapshot only within the same publisher', () => {
  for (const mode of ['other publisher', 'other filename', 'same']) {
    const doc = make('p Left');
    const key = doc.nodes[0].filename;
    const [first, second] = parseAt(
      ':probe\n  input\n:probe\n  later',
      key,
    ).nodes;
    if (mode === 'other publisher') {
      // The override gives two independent publishers the same display
      // name. They still resolve the reader independently.
      const right = make('p Right');
      right.nodes = first.block.nodes;
      first.block = right;
    }
    if (mode === 'other filename') first.block.nodes[0].filename = 'body.pg';
    doc.nodes.push(first, second);
    let reads = 0;
    const sources = {
      'body.pg': 'other',
      get [key]() {
        assert.equal(this, sources);
        return 'frame ' + ++reads;
      },
    };
    const seen = [];
    const probe = {
      type: 'text',
      filter(input, attrs, {invocation, body}) {
        seen.push([
          invocation.source,
          body.filename,
          body.source,
          body.line,
          body.column,
        ]);
        return '';
      },
    };
    filter(doc, {probe}, {sources});
    const body =
      mode === 'other filename'
        ? ['body.pg', 'other']
        : [key, mode === 'other publisher' ? 'frame 2' : 'frame 1'];
    const next = mode === 'other publisher' ? 'frame 3' : 'frame 2';
    assert.deepEqual(
      seen,
      [
        ['frame 1', ...body, 2, 3],
        [next, key, next, 4, 3],
      ],
      mode,
    );
  }
});

test('identity chains share one live frame per callback and publisher', () => {
  for (const mode of [
    'generated',
    'other publisher',
    'other filename',
    'authored',
    'retained',
  ]) {
    for (const split of [false, true]) {
      const doc = mode === 'authored' ? parseAt('', 'host.pg') : make('p Seed');
      const key = ['authored', 'retained', 'other publisher'].includes(mode)
        ? 'host.pg'
        : doc.nodes[0].filename;
      const [outer, next] = parseAt(
        ':outer:middle:inner\n  input\n:next\n  later',
        key,
      ).nodes;
      if (mode === 'other publisher') {
        const other = make('p Other');
        other.nodes = outer.block.nodes;
        outer.block = other;
      }
      if (mode === 'other filename') outer.filename = 'other.pg';
      let reads = 0;
      const sources = {
        'other.pg': 'other',
        get [key]() {
          assert.equal(this, sources);
          return 'frame ' + ++reads;
        },
      };
      const seen = [];
      const pass = {
        type: 'text',
        filter(input, attrs, {invocation, body}) {
          assert.ok(Object.isFrozen(body));
          assert.equal(body.filename, key);
          seen.push([invocation.source, body.source, body.line, body.column]);
          return input;
        },
      };
      const run = (...nodes) => {
        doc.nodes = nodes;
        filter(
          doc,
          {outer: pass, middle: pass, inner: pass, next: pass},
          {sources},
        );
      };
      if (split) run(outer.block);
      run(outer, next);
      const other = mode === 'other publisher';
      const last = other ? 'frame 5' : 'frame 4';
      assert.deepEqual(
        seen,
        [
          ['frame 1', 'frame 1', 2, 3],
          ['frame 2', 'frame 2', 2, 3],
          [
            mode === 'other filename' ? 'other' : 'frame 3',
            other ? 'frame 4' : 'frame 3',
            2,
            3,
          ],
          [last, last, 4, 3],
        ],
        mode + (split ? ' split' : ''),
      );
    }
  }
});

test('a forwarded authored input shares only its own publisher or a copy', () => {
  const walk = require('pugneum-walker');
  const link = require('pugneum-linker');
  for (const mode of ['foreign', 'crossed', 'original', 'copy', 'assembled']) {
    const original = make('p Seed');
    const other = make('p Other');
    const key = 'authored.pg';
    const [outer] = parseAt(':outer:inner\n  input', key).nodes;
    const [inner] = outer.block.nodes;
    if (mode === 'crossed') {
      other.nodes = inner.block.nodes;
      inner.block = other;
    }
    original.nodes = [inner];
    filter(original, {inner: {type: 'text', filter: (input) => input}});
    let doc = original;
    if (mode === 'copy') doc = walk(original, null, {clone: true});
    if (mode === 'assembled') doc = link.assemble(original);
    if (mode === 'foreign') {
      doc = other;
      doc.nodes = original.nodes;
    }
    outer.block.nodes = doc.nodes;
    doc.nodes = [outer];
    let reads = 0;
    const sources = {
      get [key]() {
        return 'frame ' + ++reads;
      },
    };
    let seen;
    filter(
      doc,
      {
        outer: {
          type: 'text',
          filter(input, attrs, {invocation, body}) {
            seen = [invocation.source, body.source];
            return input;
          },
        },
      },
      {sources},
    );
    const independent = mode === 'foreign' || mode === 'crossed';
    assert.deepEqual(
      seen,
      ['frame 1', independent ? 'frame 2' : 'frame 1'],
      mode,
    );
  }
});

test('a forwarded authored input follows its document through first publication', () => {
  const walk = require('pugneum-walker');
  const link = require('pugneum-linker');
  const seen = [];
  const expected = [];
  for (const mode of [
    'before',
    'after',
    'frozen',
    'copy',
    'assemble',
    'first assembly',
    'implicit copy',
    'implicit',
    'retained',
  ]) {
    let reads = 0;
    const sources = {
      get 'host.pg'() {
        assert.equal(this, sources);
        return 'frame ' + ++reads;
      },
    };
    if (mode === 'frozen') Object.freeze(sources);
    const [outer, gen] = parseAt(':outer:text\n  word\n:gen', 'host.pg').nodes;
    let doc = mode === 'retained' ? make('p Seed', sources) : parseAt('');
    doc.nodes = [outer.block];
    const firstAssembly = mode === 'first assembly';
    const implicit =
      firstAssembly || mode === 'implicit' || mode === 'implicit copy';
    if (mode === 'before') doc.nodes.unshift(gen);
    else if (!implicit) doc.nodes.push(gen);
    filter(
      doc,
      {gen: {type: 'pugneum', filter: () => 'p Generated'}},
      {sources},
    );
    if (implicit) assert.equal(filter.sources(doc), undefined);
    else {
      assert.notEqual(filter.sources(doc), sources);
      assert.equal(filter.sources(doc)[gen.filename], 'p Generated');
    }
    if (mode === 'copy' || mode === 'implicit copy')
      doc = walk(doc, null, {clone: true});
    if (firstAssembly) doc.nodes.push(make('p Other'));
    if (mode === 'assemble' || firstAssembly)
      doc = link.assemble(doc, {sources});
    const index = mode === 'before' ? 1 : 0;
    outer.block = doc.nodes[index];
    doc.nodes[index] = outer;
    reads = 0;
    const outerFilter = {
      type: 'text',
      filter(input, attrs, {invocation, body}) {
        seen.push([mode, invocation.source, body.source, reads, input]);
        return input;
      },
    };
    filter(
      doc,
      {outer: outerFilter},
      {sources: filter.sources(doc) || sources},
    );
    expected.push([mode, 'frame 1', 'frame 1', 1, 'word']);
  }
  assert.deepEqual(seen, expected);
});

test('an implicit input shares only its own document’s source after rollback', () => {
  for (const mode of ['published', 'retry', 'other']) {
    let reads = 0;
    const sources = {
      get 'host.pg'() {
        return 'frame ' + ++reads;
      },
    };
    const doc = parseAt(':outer:text\n  word\n:gen\n:fail', 'host.pg');
    const [outer, gen, fail] = doc.nodes;
    doc.nodes = [outer.block];
    filter(doc, {}, {sources});
    doc.nodes.push(gen, fail);
    const filters = {
      gen: {type: 'pugneum', filter: () => 'p Generated'},
      fail: {
        type: 'html',
        filter: () => {
          throw Error('stop');
        },
      },
    };
    assert.throws(() => filter(doc, filters, {sources}), {
      code: 'PUGNEUM:FILTER_ERROR',
    });
    assert.equal(filter.sources(doc), undefined);
    let target;
    if (mode === 'retry') {
      doc.nodes.pop();
      filter(doc, filters, {sources});
      assert.notEqual(filter.sources(doc), sources);
      assert.equal(filter.sources(doc)[gen.filename], 'p Generated');
      target = doc;
    } else
      target = mode === 'published' ? make('p Other', sources) : parseAt('');
    target.nodes = [outer];
    reads = 0;
    let seen;
    const capture = {
      type: 'text',
      filter(input, attrs, {invocation, body}) {
        seen = [invocation.source, body.source, reads];
        return input;
      },
    };
    filter(target, {outer: capture}, {sources});
    assert.deepEqual(
      seen,
      mode === 'retry' ? ['frame 1', 'frame 1', 1] : ['frame 1', 'frame 2', 2],
      mode,
    );
  }
});

test('a forwarded authored input stays independent of a later generated key', () => {
  const doc = make('p Seed');
  const key = doc.nodes[0].filename;
  const [outer] = parseAt(':outer:text\n  input', key).nodes;
  filter(outer.block, {}, {sources: {[key]: 'authored'}});
  doc.nodes = [outer];
  let seen;
  filter(
    doc,
    {
      outer: {
        type: 'text',
        filter(input, attrs, {invocation, body}) {
          seen = [
            invocation.filename,
            invocation.source,
            body.filename,
            body.source,
          ];
          return input;
        },
      },
    },
    {sources: {[key]: 'authored'}},
  );
  assert.deepEqual(seen, [key + ' [fragment 2]', 'p Seed', key, 'authored']);
});

test('a missing identity source falls back without repeating the live read', () => {
  for (const current of [undefined, '', 'updated']) {
    const doc = parseAt(':outer:inner\n  input', 'host.pg');
    let reads = 0;
    const sources = {
      get 'host.pg'() {
        return ++reads === 1 ? 'original' : current;
      },
    };
    const seen = [];
    const pass = {
      type: 'text',
      filter(input, attrs, {invocation, body}) {
        seen.push([invocation.source, body.source]);
        return input;
      },
    };
    filter(doc, {inner: pass, outer: pass}, {sources});
    assert.deepEqual(seen, [
      ['original', 'original'],
      [current ?? '', current ?? 'original'],
    ]);
    assert.equal(reads, 2);
  }
});

test('callbacks and warnings agree on independent generated fragments', () => {
  const link = require('pugneum-linker');
  const original = 'img(src=x)';
  const revised = 'img(src=y)';
  for (const known of [false, true]) {
    for (const distinct of [false, true]) {
      const left = make(original);
      const right = make(distinct ? revised : original);
      const target = right.nodes[0];
      const key = target.filename;
      if (known) {
        // Exercise the same registry with an existing scalar input token.
        target.nodes.push(...parseAt(':text\n  prior', key).nodes);
        filter(right, {});
        target.nodes.pop();
      }
      target.nodes.push(
        ...parseAt(':probe\n  input\n:again\n  later', key).nodes,
      );
      const doc = {type: 'Block', nodes: [left, right]};
      const frames = [];
      function read(input, attrs, {invocation, body}) {
        frames.push([
          attrs.filename,
          invocation.filename,
          invocation.source,
          body.filename,
          body.source,
        ]);
        return input;
      }
      filter(doc, {
        probe: {type: 'text', filter: read},
        again: {type: 'text', filter: read},
      });
      const name = key + ' [fragment 2]';
      const first = [key, key, original, key, original];
      const last = distinct ? [name, name, revised, name, revised] : first;
      assert.deepEqual(frames, [last, last], 'distinct=' + distinct);
      const warnings = [];
      link.resolve(doc, {filename: 'host.pg', warnings});
      assert.deepEqual(
        warnings.map((w) => [w.filename, w.source]),
        [[key, original], last.slice(-2)],
        'distinct=' + distinct,
      );
    }
  }
});

function movedProbe(include) {
  const walk = require('pugneum-walker');
  const source = 'mixin local\n  p Original';
  const provider = make(source);
  const declaration = provider.nodes[0].nodes.pop();
  const key = declaration.filename;
  const copy = walk(provider, null, {clone: true});
  declaration.block = parseAt(
    include ? 'include:probe file.txt' : ':probe\n  input',
    key,
  );
  const [node] = declaration.block.nodes;
  if (include) Object.assign(node.file, {str: 'input', fullPath: '/file.txt'});
  const doc = {type: 'Block', nodes: [copy, declaration]};
  return {doc, node, key, source};
}

test('option and descriptor errors retain a moved declaration’s source on retry', () => {
  for (const include of [false, true]) {
    for (const timing of ['none', 'options', 'descriptor']) {
      const {doc, key, source} = movedProbe(include);
      let fail = true;
      let seen;
      const probe = {
        get type() {
          if (fail && timing === 'descriptor') throw Error('bad descriptor');
          return 'text';
        },
        filter(input, attrs, {invocation, body}) {
          seen = [attrs.filename, invocation.source, body?.source];
          return input;
        },
      };
      const options = {
        get filename() {
          if (fail && timing === 'options') throw Error('bad options');
          return 'ignored.pg';
        },
      };
      const run = () => filter(doc, {probe}, {filterOptions: {probe: options}});
      if (timing !== 'none') {
        assert.throws(run, {
          code:
            timing === 'options'
              ? 'PUGNEUM:INVALID_FILTER_OPTIONS'
              : 'PUGNEUM:INVALID_FILTER_DESCRIPTOR',
          filename: key,
          source,
        });
        assert.equal(seen, undefined);
      }
      fail = false;
      run();
      assert.deepEqual(
        seen,
        [include ? '/file.txt' : key, source, include ? undefined : source],
        timing,
      );
    }
  }
});

test('a failed filter uses the invocation frame of a moved declaration', () => {
  for (const include of [false, true]) {
    for (const mode of ['invalid output', 'coded', 'throw']) {
      const {doc, key, source} = movedProbe(include);
      const cause = Error('stop');
      if (mode === 'coded') cause.code = 'PUGNEUM:CUSTOM';
      let frame;
      const probe = {
        type: 'text',
        filter(input, attrs, {invocation}) {
          frame = invocation;
          if (mode === 'invalid output') return null;
          throw cause;
        },
      };
      assert.throws(
        () => filter(doc, {probe}),
        (error) => {
          assert.equal(frame.source, source);
          if (mode === 'coded') return error === cause;
          if (mode === 'invalid output') {
            // This is a new diagnostic after the callback returned normally.
            assert.equal(error.code, 'PUGNEUM:INVALID_FILTER_OUTPUT');
            assert.equal(error.source, source);
          } else {
            assert.equal(error.code, 'PUGNEUM:FILTER_ERROR');
            assert.equal(error.cause, cause);
            assert.equal(error.source, frame.source);
          }
          assert.equal(error.filename, key);
          assert.equal(error.line, frame.line);
          assert.equal(error.column, frame.column);
          return true;
        },
      );
    }
  }
});

test('outer callbacks capture their invocation after nested rendering', () => {
  const nested = 'mixin unused\n  p X\np Body';
  const seen = [];
  const expected = [];
  for (const mode of ['direct', 'shared', 'moved']) {
    for (const override of [undefined, '', 'explicit']) {
      let doc, node, key, source;
      if (mode === 'moved') {
        ({doc, node, key, source} = movedProbe(false));
      } else {
        source = 'p Original';
        const owner = make(source);
        const part = owner.nodes[0];
        key = part.filename;
        part.nodes = parseAt(':probe', key).nodes;
        [node] = part.nodes;
        doc =
          mode === 'shared'
            ? {type: 'Block', nodes: [make(source), owner]}
            : owner;
      }
      node.block = parseAt(nested, 'host.pg');
      let reads = 0;
      const sources = {
        get 'host.pg'() {
          reads++;
          return nested;
        },
      };
      const warnings = [];
      if (override !== undefined) sources[key] = override;
      const probe = {
        type: 'html',
        filter(input, attrs, {invocation, body}) {
          assert.equal(input, '<p>Body</p>');
          assert.equal(body.source, input);
          assert.equal(attrs.filename, invocation.filename);
          seen.push([mode, override, invocation.filename, invocation.source]);
          throw Error('stop');
        },
      };
      assert.throws(
        () => filter(doc, {probe}, {filename: 'host.pg', sources, warnings}),
        (failure) => {
          assert.equal(failure.code, 'PUGNEUM:FILTER_ERROR');
          assert.deepEqual(
            [failure.filename, failure.source],
            seen.at(-1).slice(2),
          );
          return true;
        },
      );
      assert.equal(reads, 1);
      assert.deepEqual(
        warnings.map((w) => [w.code, w.source]),
        [['PUGNEUM:UNUSED_MIXIN', nested]],
      );
      assert.equal(node.type, 'Filter');
      expected.push([mode, override, key, override ?? source]);
    }
  }
  assert.deepEqual(seen, expected);
});

test('include limits keep source ownership through descriptor and file reads', () => {
  for (const lazy of [true, false]) {
    const {doc, node, key, source} = movedProbe(true);
    let calls = 0;
    let reads = 0;
    const probe = {
      get type() {
        assert.equal(this, probe);
        return 'text';
      },
      filter() {
        calls++;
        return '';
      },
    };
    if (lazy)
      Object.defineProperty(node.file, 'str', {
        get() {
          reads++;
          return 'input';
        },
      });
    assert.throws(
      () => filter(doc, {probe}, {compilationLimits: {filterDepth: 0}}),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        resource: 'filterDepth',
        filename: key,
        source,
      },
      'lazy=' + lazy,
    );
    assert.equal(calls, 0);
    assert.equal(reads, Number(lazy));
  }
});

test('invalid filter types report the moved invocation before a callback runs', () => {
  for (const include of [false, true]) {
    const {doc, key, source} = movedProbe(include);
    let reads = 0;
    const probe = {
      type: {
        toString() {
          reads++;
          return 'invalid';
        },
      },
      filter: () => assert.fail('unexpected callback'),
    };
    assert.throws(() => filter(doc, {probe}), {
      code: 'PUGNEUM:INVALID_FILTER_TYPE',
      message: /unknown type 'invalid'/,
      filename: key,
      source,
    });
    assert.equal(reads, 1);
  }
});

test('a failing filter map getter is a located descriptor error', () => {
  for (const include of [false, true]) {
    for (const coded of [false, true]) {
      const {doc, key, source} = movedProbe(include);
      const cause = Error('no descriptor');
      if (coded) cause.code = 'PUGNEUM:CUSTOM';
      let reads = 0;
      const filters = {
        get probe() {
          reads++;
          throw cause;
        },
      };
      assert.throws(
        () => filter(doc, filters),
        coded
          ? (error) => error === cause
          : {
              code: 'PUGNEUM:INVALID_FILTER_DESCRIPTOR',
              cause,
              filename: key,
              source,
            },
      );
      assert.equal(reads, 1);
    }
  }
});

test('binary input indexing preserves the invocation source for a limit or callback', () => {
  for (const limited of [false, true]) {
    const {doc, node, key, source} = movedProbe(true);
    node.file.raw = Buffer.alloc(1);
    const [other] = parseAt('include:probe other.txt', 'host.pg').nodes;
    let reads = 0;
    Object.defineProperty(other.file, 'raw', {
      get() {
        reads++;
        return Buffer.alloc(1);
      },
    });
    doc.nodes.push(other);
    let invocation;
    const probe = {
      type: 'text',
      binary: true,
      filter(input, attrs, context) {
        invocation = context.invocation;
        throw Error('stop');
      },
    };
    const options = limited ? {compilationLimits: {sourceBytes: 0}} : {};
    assert.throws(() => filter(doc, {probe}, options), {
      code: limited
        ? 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED'
        : 'PUGNEUM:FILTER_ERROR',
      filename: key,
      source,
    });
    assert.equal(reads, 1);
    if (limited) assert.equal(invocation, undefined);
    else assert.equal(invocation.source, source);
  }
});

test('an input getter retains its diagnostic frame through validation and traversal', () => {
  const {createCompilationContext} = require('pugneum-error');
  // Stop at the body's Text during validation or the invocation on traversal.
  for (const remaining of [2, 8]) {
    const {doc, node, key, source} = movedProbe(false);
    const compilationContext = createCompilationContext();
    let reads = 0;
    Object.defineProperty(node, 'name', {
      configurable: true,
      get() {
        reads++;
        compilationContext.charge(
          'astNodes',
          compilationContext.remaining('astNodes') - remaining,
        );
        return 'probe';
      },
    });
    const probe = {
      type: 'text',
      filter: () => assert.fail('unexpected callback'),
    };
    assert.throws(() => filter(doc, {probe}, {compilationContext}), {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      resource: 'astNodes',
      filename: key,
      source,
      line: remaining === 2 ? 2 : 1,
      column: remaining === 2 ? 3 : 1,
    });
    assert.equal(reads, 1);
  }
});

test('a failed generated callback preserves arbitrary causes and allows a retry', () => {
  const render = require('pugneum-renderer');
  const source = ':text\n  earlier\n:emit';
  const filename = '<filter make output #1 from host.pg:1:1>';
  for (const [cause, detail] of [
    [Error('halt'), 'halt'],
    [null, 'null'],
    [undefined, 'undefined'],
    [42, '42'],
    [Symbol('halt'), 'Symbol(halt)'],
    [Object.create(null), '[unprintable thrown value]'],
    [
      {
        get code() {
          throw Error('no code');
        },
        get message() {
          throw Error('no message');
        },
        toString() {
          return 'fallback';
        },
      },
      'fallback',
    ],
  ]) {
    const doc = parseAt(':make', 'host.pg');
    const [make] = doc.nodes;
    let calls = 0;
    const filters = {
      make: {type: 'pugneum', filter: () => source},
      emit: {
        type: 'text',
        filter() {
          if (++calls === 1) throw cause;
          return 'ok';
        },
      },
    };
    assert.throws(
      () => filter(doc, filters),
      (failure) => {
        assert.equal(failure.code, 'PUGNEUM:FILTER_ERROR');
        assert.equal(failure.msg, "Filter 'emit' failed: " + detail);
        assert.equal(failure.filename, filename);
        assert.equal(failure.source, source);
        assert.equal(failure.line, 3);
        assert.equal(failure.column, 1);
        assert.equal(failure.cause, cause);
        return true;
      },
    );
    assert.equal(calls, 1);
    assert.equal(make.type, 'Filter');
    assert.equal(filter.sources(doc), undefined);
    assert.equal(filter(doc, filters), doc);
    assert.equal(calls, 2);
    assert.equal(make.filename, filename);
    assert.equal(filter.sources(doc)[filename], source);
    assert.equal(render(doc), 'earlierok');
  }
});

test('forwarded bodies keep private generated sources before root publication', () => {
  const source = ':outer:middle:inner\n  input';
  const sources = {};
  const seen = [];
  const pass = {
    type: 'text',
    filter(input, attrs, {invocation, body}) {
      seen.push([invocation, body]);
      assert.equal(Object.hasOwn(sources, attrs.filename), false);
      return input;
    },
  };
  const doc = filter(
    parseAt(':make', 'host.pg'),
    {
      make: {type: 'pugneum', filter: () => source},
      outer: pass,
      middle: pass,
      inner: pass,
    },
    {sources},
  );
  assert.equal(seen.length, 3);
  for (const [invocation, body] of seen) {
    assert.equal(invocation.filename, doc.nodes[0].filename);
    assert.equal(invocation.source, source);
    assert.deepEqual(body, {
      filename: doc.nodes[0].filename,
      line: 2,
      column: 3,
      source,
    });
  }
});

test('identity bodies follow their own fragment through composition and copying', () => {
  const link = require('pugneum-linker');
  const walk = require('pugneum-walker');
  const first = ':text\n  caption First';
  const second = ':text\n  caption Second';
  const base = make(first).nodes[0].filename;
  const selected = base + ' [fragment 2]';
  for (const stage of [
    (ast) => ast,
    link.assemble,
    link.resolve,
    (ast) => walk(link.assemble(ast), null, {clone: true}),
  ]) {
    const doc = stage({type: 'Block', nodes: [make(first), make(second)]});
    for (const part of doc.nodes) {
      const outer = parseAt(':outer', 'holder.pg').nodes[0];
      outer.block = part.nodes[0];
      part.nodes[0] = outer;
    }
    const seen = [];
    filter(doc, {
      outer: {
        type: 'html',
        filter(input, attrs, {body}) {
          seen.push(body);
          return input;
        },
      },
    });
    assert.ok(seen.every(Object.isFrozen));
    assert.deepEqual(seen, [
      {filename: base, line: 2, column: 3, source: first},
      {filename: selected, line: 2, column: 3, source: second},
    ]);
    // After an identity pass the text belongs to holder.pg, but the body
    // still belongs to the second generated source when composed again.
    const combined = link.assemble(doc);
    const outer = parseAt(':table', 'out.pg');
    outer.nodes[0].block = combined.nodes[1];
    assert.throws(() => filter(outer, {}), {
      code: 'PUGNEUM:TABLE_WITHOUT_ROWS',
      filename: selected,
      source: filter.sources(combined)[selected],
    });
  }
});

test('a renamed generated entry keeps its own unused mixin warning', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const source = 'mixin main\n  i x';
  const root = filter(parseAt(':make', 'host.pg').nodes[0], {
    make: {type: 'pugneum', filter: () => source},
  });
  const filename = root.filename;
  const sources = {};
  const dependency = publish('mixin library\n  i y\n:extra', filename, sources);
  root.nodes.push(
    filter(
      dependency,
      {extra: {type: 'pugneum', filter: () => 'p dep'}},
      {sources},
    ),
  );
  const selected = filename + ' [fragment 2]';
  const assembled = link.assemble(root, {filename});
  assert.equal(assembled.filename, selected);
  for (const input of [root, assembled]) {
    for (const stage of [link, link.resolve, render]) {
      const warnings = [];
      const options = {filename, warnings};
      stage(input, options);
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        [['PUGNEUM:UNUSED_MIXIN', selected, source]],
      );
      assert.equal(options.filename, filename);
    }
  }
  assert.equal(root.filename, filename);
});

test('an entry selected after assembly follows later generated root renames', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const walk = require('pugneum-walker');
  const source = 'mixin main\n  i x';
  let root = filter(parseAt(':make', 'host.pg').nodes[0], {
    make: {type: 'pugneum', filter: () => source},
  });
  const base = root.filename;
  const entries = new Set([base]);
  for (const name of ['one', 'two', 'three']) {
    root.nodes.push(
      filter(parseAt(':extra', root.filename), {
        extra: {type: 'pugneum', filter: () => 'mixin ' + name + '\n  i y'},
      }),
    );
    const options = {filename: root.filename, warnings: []};
    const next = link.assemble(root, options);
    assert.equal(
      next.filename,
      base + ' [fragment ' + (entries.size + 1) + ']',
    );
    assert.equal(options.filename, root.filename);
    link.resolve(next, options);
    assert.deepEqual(
      options.warnings.map((w) => w.source),
      [source],
    );
    entries.add(next.filename);
    root = walk(next, null, {clone: true});
    for (const stage of [link, link.resolve, render]) {
      for (const filename of entries) {
        const warnings = [];
        stage(root, {filename, warnings});
        assert.deepEqual(
          warnings.map((w) => [w.code, w.filename, w.source]),
          [['PUGNEUM:UNUSED_MIXIN', root.filename, source]],
        );
      }
      const warnings = [];
      stage(root, {filename: base + ' [fragment 20]', warnings});
      assert.deepEqual(warnings, []);
    }
  }
});

test('entry-file mixin usage does not read irrelevant source frames', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const pg = require('../');
  const filename = 'guide.pg';
  for (const stage of ['facade', 'renderer', 'linker']) {
    for (const used of [false, true]) {
      const source =
        'mixin unused\n  span x\n' + (used ? '+unused\n' : '') + 'p Page';
      const sources = {[filename]: source};
      let reads = 0;
      Object.defineProperty(sources, 'unused.pg', {
        get() {
          reads++;
          throw Error('irrelevant source');
        },
      });
      const options = {filename, sources, warnings: []};
      const ast =
        stage === 'facade' ? null : parse(lex(source, options), options);
      const html =
        stage === 'facade'
          ? pg.render(source, options)
          : render(
              stage === 'linker' ? link.resolve(ast, options) : ast,
              options,
            );
      assert.equal(html, (used ? '<span>x</span>' : '') + '<p>Page</p>');
      assert.deepEqual(
        options.warnings.map((warning) => warning.code),
        used ? [] : ['PUGNEUM:UNUSED_MIXIN'],
      );
      if (!used) {
        assert.equal(options.warnings[0].filename, filename);
        assert.equal(options.warnings[0].source, source);
      }
      assert.equal(reads, 0);
    }
  }
});

test('generated names reserve authored filenames supplied through the scalar entry source', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const filename = '<filter emit output #1 from main.pg:1:1>';
  const generated = '<filter emit output #2 from main.pg:1:1>';
  const source = 'br Authored';
  for (const mapped of [false, true]) {
    const ast = parse(lex(source, {filename}), {filename});
    ast.nodes.push(
      parse(lex(':emit', {filename: 'main.pg'}), {filename: 'main.pg'}),
    );
    let reads = 0;
    const sources = mapped
      ? Object.defineProperty({}, filename, {
          get() {
            reads++;
            return source;
          },
        })
      : undefined;
    const options = {filename, source, sources};
    filter(
      ast,
      {emit: {type: 'pugneum', filter: () => 'p Generated'}},
      options,
    );
    assert.equal(filter.sources(ast)[generated], 'p Generated');
    assert.equal(Object.hasOwn(filter.sources(ast), filename), mapped);
    const resolved = link.resolve(ast, options);
    assert.equal(reads, 0);
    for (const input of [ast, resolved])
      assert.throws(() => render(input, options), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename,
        source,
      });
    assert.equal(reads, mapped ? 2 : 0);
  }
});

test('a reused entry map preserves active mixin origins during assembly', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const local = 'mixin local\n  p local';
  for (const frozen of [false, true]) {
    const library = make('mixin library\n  p lib');
    const filename = library.nodes[0].filename;
    const sources = {[filename]: ':kid'};
    const root = filter(
      parseAt(':kid', filename).nodes[0],
      {kid: {type: 'pugneum', filter: () => local}},
      {filename, source: ':kid', sources},
    );
    root.nodes.push(library);
    if (frozen) Object.freeze(sources);
    for (const map of [sources, {...sources}, undefined]) {
      const assembled = link.assemble(root, {sources: map});
      assert.equal(filter.sources(assembled)[filename], ':kid');
      for (const stage of [link.resolve, render]) {
        for (const input of [root, assembled]) {
          const warnings = [];
          stage(input, {
            filename,
            sources: input === root ? map : undefined,
            warnings,
          });
          assert.deepEqual(
            warnings.map((w) => [w.code, w.source]),
            [['PUGNEUM:UNUSED_MIXIN', local]],
          );
        }
      }
    }
  }
});

test('a moved declaration rejoins its root when refiltering replaces the map', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const local = 'mixin local\n  p Local';
  for (const replacement of [undefined, '', 'explicit']) {
    const root = make(local);
    const other = make('mixin foreign\n  p Other');
    const declaration = root.nodes[0].nodes.pop();
    other.nodes.push(declaration);
    root.nodes.push(other, ...parseAt(':more', 'host.pg').nodes);
    const sources =
      replacement === undefined ? {} : {[declaration.filename]: replacement};
    filter(root, {more: {type: 'pugneum', filter: () => 'p extra'}}, {sources});
    for (const stage of [render, link.resolve]) {
      const warnings = [];
      stage(root, {filename: 'host.pg', warnings});
      assert.deepEqual(
        warnings.map((w) => w.source),
        ['mixin foreign\n  p Other', replacement ?? local],
      );
    }
  }
});

test('extending a frozen root map keeps moved declarations with the new map', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const local = 'mixin local\n  p Local';
  const extra = {type: 'pugneum', filter: () => 'p Extra'};
  for (const reuse of [false, true]) {
    const root = make(local);
    const original = Object.freeze(filter.sources(root));
    const options = reuse ? {sources: original} : {};
    const declaration = root.nodes[0].nodes[0];
    const invocation = parseAt(':extra', 'host.pg').nodes[0];
    root.nodes.push(invocation);
    filter(root, {extra}, options);
    assert.notEqual(filter.sources(root), original);
    assert.deepEqual({...original}, {[declaration.filename]: local});
    assert.equal(filter.sources(root)[invocation.filename], 'p Extra');
    root.nodes[0].nodes.pop();
    const doc = {type: 'Block', nodes: [root, declaration]};
    for (const tree of [doc, link.assemble(doc)]) {
      for (const stage of [render, link.resolve]) {
        const warnings = [];
        stage(tree, {filename: 'host.pg', warnings});
        assert.deepEqual(
          warnings.map((w) => [w.code, w.source]),
          [['PUGNEUM:UNUSED_MIXIN', local]],
        );
      }
    }
  }
});

test('a failed frozen map replacement restores earlier declarations', () => {
  const root = make('mixin first\n  p A\nmixin locked\n  p B');
  const original = Object.freeze(filter.sources(root));
  const [first, locked] = root.nodes[0].nodes;
  Object.freeze(locked);
  const invocation = parseAt(':extra', 'host.pg').nodes[0];
  root.nodes.push(invocation);
  assert.throws(
    () => filter(root, {extra: {type: 'pugneum', filter: () => 'p Extra'}}),
    {code: 'PUGNEUM:INVALID_AST'},
  );
  assert.equal(filter.sources(root), original);
  assert.equal(filter.sources(first), original);
  assert.equal(invocation.type, 'Filter');
  assert.equal(Object.keys(original).length, 1);
});

test('refiltering a moved mixin waits for the block that supplies its source', () => {
  const render = require('pugneum-renderer');
  const source = 'mixin local\n  :verbatim\n    :probe';
  for (const before of [true, false]) {
    const generated = make(source);
    const declaration = generated.nodes[0].nodes.pop();
    declaration.block = parseAt(
      declaration.block.nodes[0].val,
      declaration.filename,
    );
    const nodes = before ? [declaration, generated] : [generated, declaration];
    const doc = parseAt('+local', 'host.pg');
    doc.nodes.unshift(...nodes);
    doc.nodes.unshift(make('p Other'));
    const seen = [];
    filter(doc, {
      probe: {
        type: 'text',
        filter(_, attrs, {invocation}) {
          seen.push([attrs.filename, invocation.source]);
          return invocation.source ? 'found' : 'missing';
        },
      },
    });
    assert.deepEqual(seen, [[declaration.filename + ' [fragment 2]', source]]);
    assert.equal(render(doc), '<p>Other</p>found');
  }
});

test('a moved declaration finds its source in a sibling or nested block', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const source = 'mixin local\n  :verbatim\n    :probe\n      hello';
  for (const frozen of [false, true]) {
    for (const placement of ['sibling', 'nested', 'missing']) {
      const provider = make(source);
      const declaration = provider.nodes[0].nodes.pop();
      const filename = declaration.filename;
      declaration.block = parseAt(declaration.block.nodes[0].val, filename);
      const doc = parseAt('+local', 'host.pg');
      const other = filter(parseAt(':other', 'other.pg'), {
        other: {type: 'pugneum', filter: () => ''},
      });
      doc.nodes.unshift(other);
      const nested = placement === 'nested';
      const destination = nested ? make('') : declaration;
      if (nested) destination.nodes.push(declaration);
      doc.nodes.splice(1, 0, destination);
      if (placement !== 'missing')
        doc.nodes.push(frozen ? Object.freeze(provider) : provider);
      const seen = [];
      filter(doc, {
        probe: {
          type: 'text',
          filter(_, attrs, {invocation, body}) {
            seen.push([attrs.filename, invocation.source, body.source]);
            return invocation.source ? 'found' : 'missing';
          },
        },
      });
      const expected = placement === 'missing' ? '' : source;
      assert.deepEqual(seen, [
        [nested ? filename + ' [fragment 2]' : filename, expected, expected],
      ]);
      assert.equal(render(link.resolve(doc)), expected ? 'found' : 'missing');
    }
  }
});

test('a declaration can recover its original source on a later pass', () => {
  const source = 'mixin local\n  p Original';
  const provider = make(source);
  const declaration = provider.nodes[0].nodes.pop();
  const filename = declaration.filename;
  declaration.block = parseAt(':first', filename);
  const doc = parseAt('+local', 'host.pg');
  doc.nodes.unshift(
    filter(parseAt(':other', 'other.pg'), {
      other: {type: 'pugneum', filter: () => ''},
    }),
    declaration,
  );
  const seen = [];
  const probe = {
    type: 'text',
    filter(_, attrs, {invocation}) {
      seen.push([attrs.filename, invocation.source]);
      return '';
    },
  };
  filter(doc, {first: probe});
  doc.nodes.push(provider);
  declaration.block.nodes.push(...parseAt(':last', filename).nodes);
  filter(doc, {last: probe});
  assert.deepEqual(seen, [
    [filename, ''],
    [filename, source],
  ]);
});

test('a moved declaration keeps reparsed filter output in its own source scope', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  for (const when of ['before', 'absent', 'after']) {
    const provider = make('mixin local\n  p Local');
    const declaration = provider.nodes[0].nodes.pop();
    declaration.block = parseAt(':more', declaration.filename);
    const doc = parseAt('+local', 'host.pg');
    doc.nodes.unshift(declaration);
    if (when === 'before') doc.nodes.unshift(provider);
    if (when === 'after') doc.nodes.push(provider);
    const source = ':probe\nbr bad';
    const seen = [];
    filter(doc, {
      more: {type: 'pugneum', filter: () => source},
      probe: {
        type: 'text',
        filter(_, attrs, {invocation}) {
          seen.push(invocation.source);
          return '';
        },
      },
    });
    assert.deepEqual(seen, [source], when);
    for (const tree of [doc, link.resolve(doc)])
      assert.throws(() => render(tree), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        source,
      });
  }
});

test('only retained Blocks publish to declarations after a filter consumes its body', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const source = 'mixin x\n  p Original';
  for (const split of [false, true]) {
    for (const exposure of ['consumed', 'retained', 'both']) {
      for (const frozen of [false, true]) {
        const provider = make(source);
        const declaration = provider.nodes[0].nodes.pop();
        declaration.block = parseAt(':probe', declaration.filename);
        const doc = parseAt('', 'host.pg');
        if (frozen) Object.freeze(provider);
        if (exposure !== 'retained') {
          const [outer] = parseAt(':text', 'host.pg').nodes;
          outer.block = provider;
          doc.nodes.push(outer);
        } else doc.nodes.push(provider);
        if (exposure === 'both')
          doc.nodes.push(
            require('pugneum-walker')(provider, null, {clone: true}),
          );
        const filters = {
          probe: {
            type: 'text',
            filter(_, attrs, {invocation}) {
              return invocation.source ? 'found' : 'missing';
            },
          },
        };
        if (split) filter(doc, filters);
        doc.nodes.push(declaration, ...parseAt('+x', 'host.pg').nodes);
        filter(doc, filters);
        const expected = exposure === 'consumed' ? 'missing' : 'found';
        assert.equal(render(doc), expected);
        assert.equal(render(link.resolve(doc)), expected);
      }
    }
  }
});

test('serializing a body releases only the filenames it consumed', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  for (const split of [true, false]) {
    for (const mode of ['unrelated', 'retained', 'scalar', 'removed']) {
      for (const override of ['p Override', '']) {
        const target = make('p Target');
        const child = target.nodes[0];
        const key = child.filename;
        const doc = parseAt(':text', 'host.pg');
        doc.nodes.push(target);
        const temporary = filter(parseAt(':other', 'host.pg'), {
          other: {type: 'pugneum', filter: () => 'p Temporary'},
        });
        temporary.nodes = parseAt(
          'p Removed',
          mode === 'unrelated' ? 'other.pg' : key,
        ).nodes;
        doc.nodes[0].block = temporary;
        if (mode === 'retained') doc.nodes.push(parseAt('', key));
        if (mode === 'scalar') {
          const saved = parseAt(':text\n  Scalar', 'holder.pg');
          saved.nodes[0].block.nodes[0].filename = key;
          doc.nodes.push(filter(saved, {}));
        }
        const options = {sources: {[key]: override}};
        const filters = {
          probe: {
            type: 'text',
            filter: (_, attrs, {invocation}) => invocation.source,
          },
        };
        if (split) filter(doc, filters, options);
        child.nodes = parseAt(':probe', key).nodes;
        filter(doc, filters, options);
        const retained = mode === 'retained' || mode === 'scalar';
        const expected =
          '&lt;p&gt;Removed&lt;/p&gt;' +
          (retained ? 'p Target' : override) +
          (mode === 'scalar' ? 'Scalar' : '');
        for (const tree of [doc, link.resolve(doc, options)])
          assert.equal(render(tree, options), expected, mode);
      }
    }
  }
});

test('a rewrite releases consumed options and include attachments', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const source = 'mixin local\n  p Target';
  for (const mode of [
    'option',
    'include option',
    'include',
    'file',
    'unrelated',
    'surviving',
  ]) {
    for (const split of [false, true]) {
      for (const override of ['p Override', '']) {
        const target = make(source);
        const declaration = target.nodes[0].nodes[0];
        const key = declaration.filename;
        const include = mode.startsWith('include') || mode === 'file';
        const doc = parseAt(
          include ? 'include:text(k=v):text data.txt' : ':text(k=v)\n  Scalar',
          'host.pg',
        );
        const first = doc.nodes[0];
        if (include) {
          Object.assign(first.file, {fullPath: 'data.txt', str: 'Scalar'});
          if (mode === 'include option')
            first.filters[0].attrs[0].filename = key;
          if (mode === 'include') first.filters[0].filename = key;
          if (mode === 'file') first.file.filename = key;
        } else if (mode !== 'unrelated') first.attrs[0].filename = key;
        if (mode === 'surviving') doc.nodes.push(parseAt('', key));
        doc.nodes.push(target);
        const options = {filename: 'host.pg', sources: {[key]: override}};
        let seen;
        const filters = {
          probe: {
            type: 'text',
            filter(_, attrs, {invocation}) {
              seen = invocation;
              return invocation.source;
            },
          },
        };
        if (split) filter(doc, filters, options);
        declaration.block = parseAt(':probe', key);
        filter(doc, filters, options);
        const retained = mode === 'surviving';
        const expected = retained ? source : override;
        const name = retained ? key + ' [fragment 2]' : key;
        assert.equal(seen.filename, name, mode);
        assert.equal(seen.source, expected, mode);
        for (const stage of [render, link.resolve]) {
          const warnings = [];
          stage(doc, {...options, warnings});
          assert.deepEqual(
            warnings.map((w) => [w.filename, w.source]),
            [[name, expected]],
          );
        }
        doc.nodes.push(...parseAt('+local', 'host.pg').nodes);
        assert.equal(render(doc, options), 'Scalar' + expected);
      }
    }
  }
});

test('a scalar keeps its consumed filename only while it retains the input', () => {
  for (const split of [true, false]) {
    for (const identity of [true, false]) {
      const target = make('p Target');
      const child = target.nodes[0];
      const key = child.filename;
      const doc = parseAt(':outer\n  Scalar', 'holder.pg');
      doc.nodes[0].block.nodes[0].filename = key;
      doc.nodes.push(target);
      const filters = {
        outer: {type: 'text', filter: (text) => (identity ? text : '')},
        probe: {
          type: 'text',
          filter: (_, attrs, {invocation}) => invocation.source,
        },
      };
      const options = {sources: {[key]: 'p Override'}};
      if (split) filter(doc, filters, options);
      child.nodes = parseAt(':probe', key).nodes;
      filter(doc, filters, options);
      assert.equal(child.nodes[0].val, identity ? 'p Target' : 'p Override');
    }
  }
});

test('authored filenames and independent generated origins reserve colliding names', () => {
  const render = require('pugneum-renderer');
  const source = 'mixin local\n  p Local';
  for (const generated of [true, false]) {
    const second = make(source);
    const filename = second.nodes[0].filename;
    const first = generated ? make('p Other') : parseAt('p Other', filename);
    const definition = second.nodes[0].nodes[0];
    definition.block = parseAt(':probe', filename);
    const doc = {type: 'Block', nodes: [first, second]};
    const seen = [];
    filter(doc, {probe: probeSource(seen)});
    const warnings = [];
    render(doc, {filename: 'host.pg', warnings});
    const expected = [[filename + ' [fragment 2]', source]];
    assert.deepEqual(
      warnings.map((w) => [w.filename, w.source]),
      expected,
    );
    assert.deepEqual(seen, expected);
  }
});

test('only surviving terminal origins reserve a later generated filename', () => {
  const key = '<filter end output #2 from host.pg:2:1>';
  for (const mode of ['unrelated', 'retained', 'consumed']) {
    const temporary = filter(
      parseAt(':other', mode === 'unrelated' ? 'other.pg' : key),
      {other: {type: 'pugneum', filter: () => 'p Temporary'}},
    );
    // This generation observes the temporary publisher's terminal origins.
    // Its own source remains available after serialization.
    temporary.nodes.push(
      ...parseAt(':middle', mode === 'retained' ? key : 'inside.pg').nodes,
    );
    const doc = parseAt(':text\n:end', 'host.pg');
    doc.nodes[0].block = temporary;
    filter(doc, {
      middle: {type: 'pugneum', filter: () => 'p Middle'},
      end: {type: 'pugneum', filter: () => 'p End'},
    });
    assert.equal(
      doc.nodes[1].filename,
      mode === 'retained' ? '<filter end output #3 from host.pg:2:1>' : key,
      mode,
    );
  }
});

// The declarations start with one registry. Only the first rejoins its
// publisher, so the second declaration's private data needs a different copy.
function copyScopedBodies(prepare) {
  const link = require('pugneum-linker');
  const source = 'mixin a\n  img(src=a)\nmixin b\n  img(src=b)';
  const donor = link.assemble(make(source));
  const target = link.assemble(make(source));
  const first = donor.nodes.pop();
  const second = target.nodes.pop();
  second.nodes = [first.nodes.pop()];
  const doc = link.assemble({type: 'Block', nodes: [donor, target]});
  const active = first.nodes[0].block;
  const waiting = second.nodes[0].block;
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const registry = filter.sources(donor);
  const meta = Object.freeze({
    registry,
    origins: registry[origins],
    get lazy() {
      assert.fail('read application metadata');
    },
  });
  waiting.nodes.meta = meta;
  const common = Object.freeze({name: 'shared'});
  // A numeric-looking application key survives a change in list length.
  active.nodes[0].attrs['01'] = waiting.nodes.common = common;
  prepare(active, waiting, meta);

  doc.nodes.push(first, second);
  const pair = link.assemble(doc).nodes.slice(2);
  const [published, isolated] = pair.map((item) => item.nodes[0]);
  const retained = filter.sources(isolated);
  const {nodes} = isolated.block;
  const attrs = published.block.nodes[0].attrs;
  assert.notEqual(retained, filter.sources(published));
  assert.equal(attrs.length, 1);
  assert.notEqual(nodes.common, common);
  assert.equal(attrs['01'], nodes.common);
  assert.notEqual(nodes.meta, meta);
  assert.ok(Object.isFrozen(nodes.meta));
  assert.equal(nodes.meta.registry, retained);
  assert.equal(nodes.meta.origins, retained[origins]);
  assert.equal(meta.registry, registry);
  return [published.block, isolated.block];
}

test('assembly ignores a shadowed child list when scoping metadata', () => {
  const prototype = {};
  const [active] = copyScopedBodies((first, _, meta) => {
    prototype.nodes = Object.assign([], {meta});
    Object.setPrototypeOf(first, prototype);
  });
  assert.equal(Object.getPrototypeOf(active), prototype);
});

for (const edit of ['appends an attribute', 'replaces an inherited list']) {
  test('assembly keeps accepted aliases when a getter ' + edit, () => {
    let reads = 0;
    const prototype = {};
    const [active] = copyScopedBodies((first, second, meta) => {
      const attrs = first.nodes[0].attrs;
      if (edit === 'replaces an inherited list') {
        prototype.nodes = first.nodes;
        delete first.nodes;
        Object.setPrototypeOf(first, prototype);
      }
      const filename = second.filename;
      Object.defineProperty(second, 'filename', {
        get() {
          reads++;
          if (edit === 'appends an attribute')
            attrs.push({name: 'another', val: 'added', meta});
          else prototype.nodes = Object.assign([], {meta});
          return filename;
        },
      });
    });
    assert.equal(reads, 1);
    assert.ok(Object.hasOwn(active, 'nodes'));
    if (edit === 'replaces an inherited list')
      assert.equal(Object.getPrototypeOf(active), prototype);
  });
}

test('assembly scopes records derived from an accepted block', () => {
  for (const inherited of [false, true]) {
    let reads = 0;
    const [active] = copyScopedBodies((first, second, meta) => {
      const owner = inherited ? {nodes: first.nodes} : first;
      if (inherited) {
        delete first.nodes;
        Object.setPrototypeOf(first, owner);
      }
      first.record = Object.create(inherited ? Object.create(first) : first);
      const filename = second.filename;
      Object.defineProperty(second, 'filename', {
        get() {
          reads++;
          owner.nodes = Object.assign([], {meta});
          return filename;
        },
      });
    });
    assert.equal(reads, 1);
    assert.equal(active.record.nodes, active.nodes);
    assert.equal(Object.hasOwn(active.record, 'nodes'), false);
    const parent = Object.getPrototypeOf(active.record);
    assert.equal(inherited ? Object.getPrototypeOf(parent) : parent, active);
  }
});

test('assembly scopes records derived from accepted attribute arrays', () => {
  for (const edit of ['unchanged', 'append', 'replace', 'truncate']) {
    let reads = 0;
    const [active, waiting] = copyScopedBodies((first, second, meta) => {
      const attrs = first.nodes[0].attrs;
      const extra = {name: 'other', val: 'added', meta};
      Object.setPrototypeOf(
        attrs,
        Object.create(Array.prototype, {0: {value: extra}}),
      );
      first.record = Object.create(Object.create(attrs));
      const filename = second.filename;
      Object.defineProperty(second, 'filename', {
        get() {
          reads++;
          if (edit === 'append') attrs.push(extra);
          if (edit === 'replace') attrs[0] = extra;
          if (edit === 'truncate') attrs.length = 0;
          return filename;
        },
      });
    });
    assert.equal(reads, 1);
    const attrs = active.nodes[0].attrs;
    assert.equal(
      Object.getPrototypeOf(Object.getPrototypeOf(active.record)),
      attrs,
    );
    assert.equal(active.record.length, 1);
    assert.equal(active.record[0], attrs[0]);
    assert.equal(active.record[0].name, 'src');
    assert.equal(active.record[1], undefined);
    assert.equal(active.record['01'], waiting.nodes.common);
  }
});

test('assembly scopes inherited aliases by the visible keys on each record', () => {
  const key = Symbol('registry');
  const [active, waiting] = copyScopedBodies((first, second, meta) => {
    const prototype = Object.freeze({
      [key]: meta.registry,
      origins: meta.origins,
      view: Object.create(Object.create(meta.origins)),
      shared: second.nodes.common,
    });
    Object.setPrototypeOf(first, prototype);
    Object.setPrototypeOf(second, prototype);
    Object.defineProperties(first, {
      [key]: {value: null},
      origins: {get: () => assert.fail('read shadowing accessor')},
      view: {value: null},
    });
  });
  assert.equal(Object.getPrototypeOf(active), Object.getPrototypeOf(waiting));
  assert.equal(active.shared, waiting.nodes.common);
  assert.equal(waiting.shared, active.shared);
  assert.equal(active[key], null);
  assert.equal(Object.hasOwn(waiting, key), false);
  assert.equal(waiting[key], waiting.nodes.meta.registry);
  assert.equal(waiting.origins, waiting.nodes.meta.origins);
  assert.equal(
    Object.getPrototypeOf(Object.getPrototypeOf(waiting.view)),
    waiting.origins,
  );
});

test('assembly skips numeric prototype properties on typed arrays', () => {
  const [active, waiting] = copyScopedBodies((first, second, meta) => {
    const prototype = Object.create(Uint8Array.prototype, {
      0: {value: meta},
      1: {value: meta},
      '01': {value: second.nodes.common},
    });
    first.bytes = Object.setPrototypeOf(new Uint8Array([7]), prototype);
  });
  assert.equal(active.bytes[0], 7);
  assert.equal(active.bytes[1], undefined);
  assert.equal(active.bytes['01'], waiting.nodes.common);
});

test('assembly scopes aliases through typed array ancestors', () => {
  for (const direct of [true, false]) {
    const [active, waiting] = copyScopedBodies((first, second, meta) => {
      const parent = Object.create(Uint8Array.prototype, {
        1: {value: meta},
        '-0': {value: meta},
        '01': {value: second.nodes.common},
      });
      const bytes = Object.setPrototypeOf(new Uint8Array([7]), parent);
      const near = Object.create(bytes, {1: {value: second.nodes.common}});
      first.record = Object.create(direct ? bytes : near);
    });
    assert.equal(active.record[0], 7);
    assert.equal(active.record[1], direct ? undefined : waiting.nodes.common);
    assert.equal(active.record['-0'], undefined);
    assert.equal(active.record['01'], waiting.nodes.common);
  }
});

test('assembly preserves a prototype also held as application data', () => {
  for (const direct of [true, false]) {
    const [active, waiting] = copyScopedBodies((first, second, meta) => {
      const alias = Object.freeze({registry: meta.registry});
      const prototype = Object.freeze({alias, registry: meta.registry});
      Object.setPrototypeOf(
        first,
        direct ? prototype : Object.create(prototype),
      );
      second.nodes.prototype = prototype;
    });
    const prototype = waiting.nodes.prototype;
    const parent = Object.getPrototypeOf(active);
    assert.equal(direct ? parent : Object.getPrototypeOf(parent), prototype);
    assert.ok(Object.isFrozen(prototype));
    assert.equal(active.alias, prototype.alias);
    assert.equal(active.registry, active.alias.registry);
    assert.notEqual(active.registry, waiting.nodes.meta.registry);
    assert.equal(Object.hasOwn(active, 'alias'), false);
  }
});

function probeSource(seen) {
  return {
    type: 'text',
    filter(_, attrs, {invocation}) {
      assert.equal(attrs.filename, invocation.filename);
      seen.push([invocation.filename, invocation.source]);
      return invocation.source ? 'found' : 'missing';
    },
  };
}

test('a walker copy retains its source independently of earlier reads', () => {
  const render = require('pugneum-renderer');
  const walk = require('pugneum-walker');
  const source = 'mixin local\n  p Original';
  for (const before of ['none', 'render', 'filter']) {
    for (const input of ['publisher', 'reference']) {
      for (const mode of ['matching', 'independent']) {
        const provider = make(source, {});
        const declaration = provider.nodes[0].nodes.pop();
        if (before === 'render') render(provider);
        if (before === 'filter') filter(provider, {});
        const part = input === 'publisher' ? provider : declaration;
        const copy = walk(part, null, {clone: true});
        const key = declaration.filename;
        assert.notEqual(filter.sources(copy), filter.sources(part));
        let active = input === 'publisher' ? copy : provider;
        if (mode === 'independent') {
          active = make(source, {});
          active.nodes[0].nodes.pop();
        }
        const reference = input === 'reference' ? copy : declaration;
        reference.block = parseAt(':probe', key);
        const doc = {type: 'Block', nodes: [active, reference]};
        filter(doc, {
          probe: {
            type: 'text',
            filter: (_, attrs, {invocation}) => invocation.source || 'missing',
          },
        });
        const expected = mode === 'matching' ? source : 'missing';
        assert.equal(reference.block.nodes[0].val, expected, before);
      }
    }
  }
});

test('a nested filter using the same sources leaves a moved declaration intact', () => {
  const render = require('pugneum-renderer');
  const source = 'mixin local\n  p Local';
  for (const copy of [false, true]) {
    const provider = make(source, {
      get 'unused.pg'() {
        assert.fail('unrelated source reader evaluated');
      },
    });
    const declaration = provider.nodes[0].nodes.pop();
    const active = copy
      ? require('pugneum-walker')(provider, null, {clone: true})
      : provider;
    const sources = filter.sources(active);
    const doc = parseAt(':intervene', 'host.pg');
    doc.nodes.unshift(active);
    declaration.block = parseAt(':probe\n  input', declaration.filename);
    doc.nodes.push(declaration);
    const seen = [];
    let nested;
    filter(doc, {
      intervene: {
        type: 'text',
        filter() {
          nested = make('p Additional', sources);
          return '';
        },
      },
      probe: {
        type: 'text',
        filter(_, attrs, {invocation, body}) {
          seen.push([invocation.source, body.source]);
          return '';
        },
      },
    });
    assert.deepEqual(seen, [[source, source]]);
    const warnings = [];
    render(doc, {filename: 'host.pg', warnings});
    assert.deepEqual(
      warnings.map((w) => w.source),
      [source],
    );
    const next = nested.nodes[0].filename;
    assert.equal(Object.hasOwn(sources, next), false);
    assert.equal(filter.sources(nested)[next], 'p Additional');
    assert.equal(render(nested), '<p>Additional</p>');
  }
});

test('a declaration copied first still requires its original source block', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  for (const retained of [true, false]) {
    const source = 'mixin local\n  p ok';
    const provider = make(source);
    const declaration = provider.nodes[0].nodes.pop();
    const copy = require('pugneum-walker')(declaration, null, {clone: true});
    const doc = {type: 'Block', nodes: [copy]};
    copy.block = parseAt(':probe', declaration.filename);
    if (retained) doc.nodes.unshift(provider);
    filter(doc, {
      probe: {
        type: 'text',
        filter: (_, attrs, {invocation}) =>
          invocation.source ? 'found' : 'missing',
      },
    });
    for (const stage of [render, link.resolve]) {
      const warnings = [];
      stage(doc, {filename: 'host.pg', warnings});
      assert.deepEqual(
        warnings.map((w) => w.source),
        retained ? [source] : [],
      );
    }
    doc.nodes.push(...parseAt('+local', 'host.pg').nodes);
    assert.equal(render(link.resolve(doc)), retained ? 'found' : 'missing');
  }
});

test('a standalone mixin cannot publish its former source map', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const source = 'mixin local\n  :verbatim\n    :probe';
  for (const active of [false, true]) {
    for (const override of [undefined, '', 'explicit']) {
      const generated = make(source);
      const declaration = generated.nodes[0].nodes.pop();
      const original = filter.sources(generated);
      const filename = declaration.filename;
      declaration.block = parseAt(declaration.block.nodes[0].val, filename);
      if (active) declaration.block.nodes.push(generated);
      const seen = [];
      const probe = {
        type: 'pugneum',
        filter(_, attrs, {invocation}) {
          seen.push(invocation.source);
          return 'br bad';
        },
      };
      const sources =
        override === undefined
          ? undefined
          : Object.freeze({[filename]: override});
      filter(declaration, {probe}, {filename, source: ':probe', sources});
      assert.deepEqual(seen, [override ?? (active ? source : ':probe')]);
      assert.deepEqual({...original}, {[filename]: source});
      assert.equal(filter.sources(declaration), original);
      const doc = parseAt('+local', 'host.pg');
      doc.nodes.unshift(declaration);
      for (const tree of [doc, link.resolve(doc)]) {
        assert.throws(() => render(tree), {
          code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
          source: 'br bad',
        });
      }
    }
  }
});

test('a moved generated mixin retains its warning source and origin', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const walk = require('pugneum-walker');
  const local = 'mixin local\n  p hi';
  const generated = make(local);
  const declaration = generated.nodes[0].nodes.pop();
  // Either sibling may be visited first during validation.
  const doc = {type: 'Block', nodes: [declaration, generated]};
  for (const tree of [
    doc,
    {...doc, nodes: [generated, declaration]},
    walk(doc, null, {clone: true}),
    link.assemble(doc),
  ]) {
    for (const stage of [render, link.resolve]) {
      for (const replacement of [undefined, '', 'updated']) {
        const warnings = [];
        const sources =
          replacement === undefined
            ? undefined
            : {[declaration.filename]: replacement};
        stage(tree, {filename: 'host.pg', warnings, sources});
        assert.deepEqual(
          warnings.map((w) => [w.code, w.source]),
          [['PUGNEUM:UNUSED_MIXIN', replacement ?? local]],
        );
      }
    }
  }
  // Removing the only registry removes the association. An explicit text
  // override on its own cannot establish ownership of a generated name.
  doc.nodes.pop();
  for (const stage of [render, link.resolve]) {
    const warnings = [];
    stage(doc, {
      filename: 'host.pg',
      warnings,
      sources: {[declaration.filename]: 'Frame'},
    });
    assert.deepEqual(warnings, []);
  }
});

test('an authored fragment keeps its own origin when a generated name would collide', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const foreign = make('p Library').nodes[0].filename;
  const local = 'mixin local\n  p Local';
  const emit = (source) => ({type: 'pugneum', filter: () => source});
  for (const nested of [false, true]) {
    for (const override of [undefined, '', 'explicit']) {
      const warnings = [];
      const sources = override === undefined ? {} : {[foreign]: override};
      const seen = [];
      const doc = parseAt(':make', 'host.pg');
      doc.nodes.push(parseAt(':kid', foreign));
      const options = {
        filename: 'host.pg',
        sources,
        warnings,
        filters: {
          make: emit('p Library'),
          kid: {
            type: 'pugneum',
            filter(_, attrs, {invocation}) {
              seen.push([attrs.filename, invocation.source]);
              return nested ? ':inner' : local;
            },
          },
          inner: emit(local),
        },
      };
      filter(doc, options.filters, options);
      const html = render(link.resolve(doc, options), options);
      assert.equal(html, '<p>Library</p>');
      assert.deepEqual(seen, [[foreign, override ?? '']]);
      assert.deepEqual(warnings, []);
    }
  }
});

test('an authored sibling stays independent of output retained from a previous pass', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  for (const frozen of [false, true]) {
    for (const override of [undefined, '', 'explicit']) {
      const library = make('p Library');
      const filename = library.nodes[0].filename;
      if (frozen) Object.freeze(filter.sources(library));
      const root = {
        type: 'Block',
        nodes: [library, parseAt(':kid\nbr bad', filename)],
      };
      const seen = [];
      const sources =
        override === undefined ? undefined : {[filename]: override};
      filter(
        root,
        {
          kid: {
            type: 'pugneum',
            filter(_, attrs, {invocation}) {
              seen.push([attrs.filename, invocation.source]);
              return 'mixin local\n  p Local';
            },
          },
        },
        {sources},
      );
      assert.deepEqual(seen, [[filename, override ?? '']]);
      const warnings = [];
      const resolved = link.resolve(root, {filename: 'host.pg', warnings});
      assert.deepEqual(warnings, []);
      for (const tree of [root, link.assemble(root), resolved]) {
        assert.throws(() => render(tree), {
          code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
          filename,
          source: override ?? '',
        });
      }
    }
  }
});

test('assembly retains explicit text without reading it before a diagnostic', () => {
  const render = require('pugneum-renderer');
  const prior = make('p Library');
  const filename = prior.nodes[0].filename;
  const doc = {type: 'Block', nodes: [prior, parseAt('br bad', filename)]};
  let reads = 0;
  const sources = Object.freeze(
    Object.defineProperty({}, filename, {
      get() {
        assert.equal(this, sources);
        reads++;
        return 'explicit';
      },
    }),
  );
  const root = require('pugneum-linker').assemble(doc, {sources});
  assert.equal(reads, 0);
  assert.throws(() => render(root), {
    code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    filename,
    source: 'explicit',
  });
  assert.equal(reads, 1);
  assert.throws(() => render(root, {sources: {[filename]: ''}}), {
    code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    source: '',
  });
  assert.equal(reads, 1);
});

test('splitting filter passes preserves callback inputs and later diagnostics', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const output = {type: 'pugneum', filter: () => 'p Library'};
  const filename = make('p Library').nodes[0].filename;

  for (const split of [false, true]) {
    for (const source of [undefined, '', 'explicit']) {
      const library = parseAt(':make', 'host.pg');
      if (split) {
        filter(library, {make: output});
        Object.freeze(filter.sources(library));
      }
      const root = {
        type: 'Block',
        nodes: [
          library,
          parseAt(':probe:hello\nbr bad', filename),
          ...parseAt(':extra', 'more.pg').nodes,
        ],
      };

      const seen = [];
      filter(
        root,
        {
          make: output,
          extra: {type: 'pugneum', filter: () => 'p Second'},
          hello: {type: 'html', filter: () => 'hello'},
          probe: {
            type: 'text',
            filter(input, attrs, {invocation, body}) {
              assert.equal(input, 'hello');
              seen.push([invocation.source, body.source]);
              return 'done';
            },
          },
        },
        {sources: source === undefined ? undefined : {[filename]: source}},
      );
      assert.deepEqual(seen, [[source ?? '', 'hello']]);

      // A subsequent pass has no override to reconstruct the original input.
      // Extending the frozen map must keep the earlier diagnostic intact.
      assert.equal(filter.sources(root)[root.nodes[2].filename], 'p Second');
      Object.freeze(filter.sources(root));
      root.nodes.push(...parseAt(':make', 'host.pg').nodes);
      filter(root, {make: output});
      for (const tree of [root, link.assemble(root), link.resolve(root)])
        assert.throws(() => render(tree), {
          code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
          filename,
          source: source ?? '',
        });
    }
  }
});

test('a parsed child can refer to its enclosing generated Block after refiltering', () => {
  const outer = 'p Outer';
  const root = make(outer);
  const filename = root.nodes[0].filename;
  root.nodes[0].nodes.push(...parseAt(':kid', filename).nodes);
  const seen = [];
  filter(root, {
    kid: {
      type: 'text',
      filter(_, attrs, {invocation}) {
        seen.push([attrs.filename, invocation.source]);
        return '';
      },
    },
  });
  assert.deepEqual(seen, [[filename, outer]]);
});

test('authored filenames survive a collision through rendering and resolution', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const foreign = make('p Library').nodes[0].filename;
  for (const wrapped of [false, true]) {
    const root = parseAt(':make', 'host.pg');
    const part = parseAt('br bad', foreign);
    if (wrapped) root.nodes.push(Object.freeze(part));
    else root.nodes.push(...part.nodes);
    filter(root, {
      make: {type: 'pugneum', filter: () => 'p Library'},
    });
    for (const tree of [root, link.assemble(root), link.resolve(root)]) {
      for (const override of [undefined, '', 'explicit']) {
        const sources =
          override === undefined ? undefined : {[foreign]: override};
        assert.throws(() => render(tree, {sources}), {
          code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
          filename: foreign,
          source: override ?? '',
        });
      }
    }
  }
});

test('nested generated mixins retain their entry and immediate invocation sources', () => {
  const pg = require('../');
  const source = 'p Foreign\n:kid';
  const local = 'mixin local\n  p Local';
  const warnings = [];
  let seen;
  const html = pg.render(':make\n:outer', {
    filename: 'host.pg',
    warnings,
    filters: {
      make: {type: 'pugneum', filter: () => 'p Library'},
      outer: {type: 'pugneum', filter: () => source},
      kid: {
        type: 'pugneum',
        filter(_, attrs, {invocation}) {
          assert.equal(attrs.filename, invocation.filename);
          seen = invocation;
          return local;
        },
      },
    },
  });
  const filename = '<filter outer output #2 from host.pg:2:1>';
  assert.deepEqual(seen, {filename, line: 2, column: 1, source});
  assert.deepEqual(
    warnings.map((w) => [w.code, w.filename, w.source]),
    [
      [
        'PUGNEUM:UNUSED_MIXIN',
        '<filter kid output #3 from ' + filename + ':2:1>',
        local,
      ],
    ],
  );
  assert.equal(html, '<p>Library</p><p>Foreign</p>');
});

test('nested callbacks and diagnostics use the generated name of a colliding fragment', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const source = ':probe\nbr bad';
  const other = make('p Other');
  const target = make('p Target');
  const child = target.nodes[0];
  child.nodes = parseAt(':bring', child.filename).nodes;
  const doc = {type: 'Block', nodes: [other, target]};
  const seen = [];
  filter(doc, {
    bring: {
      type: 'pugneum',
      filter(_, attrs, {invocation}) {
        seen.push([attrs.filename, invocation.source]);
        return source;
      },
    },
    probe: {
      type: 'text',
      filter(_, attrs, {invocation}) {
        seen.push([attrs.filename, invocation.source]);
        return 'ok';
      },
    },
  });
  const projected = child.filename + ' [fragment 2]';
  const generated = '<filter bring output #1 from ' + projected + ':1:1>';
  assert.deepEqual(seen, [
    [projected, 'p Target'],
    [generated, source],
  ]);
  for (const tree of [doc, link.assemble(doc), link.resolve(doc)])
    assert.throws(() => render(tree), {
      code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
      filename: generated,
      source,
      line: 2,
      column: 1,
    });
});

test('generated declarations keep colliding authored origins through inheritance', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const walk = require('pugneum-walker');
  const emit = (source) => ({type: 'pugneum', filter: () => source});
  const entry = make('p example').nodes[0].filename;
  const local = 'mixin local\n  p Local';
  for (const nested of [false, true]) {
    const part = filter(
      parseAt(':seed', entry),
      {seed: emit('p x')},
      {
        sources: {[entry]: ':kid'},
      },
    );
    part.nodes = parseAt(':kid', entry).nodes;
    const generated = parseAt(':make', 'host.pg');
    generated.nodes.push(part);
    filter(generated, {
      make: emit('mixin library\n  p Library'),
      kid: emit(nested ? ':inner' : local),
      inner: emit(local),
    });
    const child = parseAt('extends layout.pg', entry);
    child.nodes[0].file.ast = parseAt('p Layout', 'layout.pg');
    child.nodes.push(generated);
    for (const tree of [child, walk(child, null, {clone: true})]) {
      const assembled = link.assemble(tree, {filename: entry});
      for (const stage of [link.resolve, render]) {
        const warnings = [];
        stage(assembled, {filename: entry, warnings});
        assert.deepEqual(
          warnings.map((w) => [w.code, w.source]),
          [['PUGNEUM:UNUSED_MIXIN', local]],
        );
      }
    }
  }
});

test('layout assembly keeps the source of extracted mixin declarations', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const local = 'mixin local\n  p local';
  const library = make('mixin library\n  p lib');
  const filename = library.nodes[0].filename;
  const source = 'extends layout.pg\n:kid';
  const sources = {[filename]: source};
  const root = parseAt(source, filename);
  root.nodes[0].file.ast = parseAt('p outside', 'layout.pg');
  filter(
    root,
    {kid: {type: 'pugneum', filter: () => local}},
    {
      filename,
      source,
      sources,
    },
  );
  const assembled = link.assemble(root, {sources});
  assembled.nodes.push(library);
  const final = link.assemble(assembled, {sources});
  for (const stage of [link.resolve, render]) {
    const warnings = [];
    stage(final, {filename, warnings});
    assert.deepEqual(
      warnings.map((w) => [w.code, w.source]),
      [['PUGNEUM:UNUSED_MIXIN', local]],
    );
  }
});

test('assembly reserves authored origins before combining generated roots', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const base = '<filter make output #1 from host.pg:1:1>';
  const local = 'mixin local\n  p local';
  for (const filename of [base, base + ' [fragment 2]']) {
    const root = filter(
      parseAt(':kid', filename).nodes[0],
      {kid: {type: 'pugneum', filter: () => local}},
      {filename, source: ':kid'},
    );
    root.nodes.push(make('mixin library\n  p lib'), make('p other'));
    const assembled = link.assemble(root);
    assert.equal(Object.hasOwn(filter.sources(assembled), filename), false);
    for (const input of [root, assembled, link.assemble(assembled)]) {
      for (const stage of [link, link.resolve, render]) {
        const warnings = [];
        stage(input, {filename, warnings});
        assert.deepEqual(
          warnings.map((w) => [w.code, w.source]),
          [['PUGNEUM:UNUSED_MIXIN', local]],
        );
      }
    }
  }
});

test('later filter calls respect a scalar entry recorded only as a generated origin', () => {
  const link = require('pugneum-linker');
  const walk = require('pugneum-walker');
  const {merge, sourceOrigin} = require('pugneum-error/source-registry');
  const filename = '<filter make output #1 from host.pg:1:1>';
  const selected = '<filter make output #2 from host.pg:1:1>';
  const declaration = 'mixin local\n  p unused';
  const kid = {type: 'pugneum', filter: () => declaration};
  const entry = filter(
    parseAt(':kid', filename),
    {kid},
    {
      filename,
      source: ':kid',
    },
  );
  const sources = filter.sources(entry);
  const copies = [
    merge(sources),
    filter.sources(link.assemble(entry)),
    filter.sources(walk(entry, null, {clone: true})),
    Object.freeze(merge(sources)),
    sources,
  ];
  for (const map of copies) {
    const result = make('p unrelated', map);
    assert.equal(result.nodes[0].filename, selected);
    assert.equal(sourceOrigin(filter.sources(result), filename), filename);
    assert.equal(Object.hasOwn(map, filename), false);
  }
  const warnings = [];
  link.resolve(entry, {filename, warnings});
  assert.deepEqual(
    warnings.map((w) => [w.code, w.source]),
    [['PUGNEUM:UNUSED_MIXIN', declaration]],
  );

  const failed = {};
  assert.throws(
    () =>
      filter(
        parseAt(':kid\n:bad', filename),
        {kid, bad: null},
        {
          filename,
          source: ':kid\n:bad',
          sources: failed,
        },
      ),
    {code: 'PUGNEUM:INVALID_FILTER_DESCRIPTOR'},
  );
  assert.equal(make('p retry', failed).nodes[0].filename, filename);
});

test('a nested compilation does not reserve a filename in the outer document', () => {
  const sources = {};
  const filename = '<filter make output #2 from host.pg:2:1>';
  let nested;
  const result = filter(
    parseAt(':start\n:make', 'host.pg'),
    {
      start: {type: 'pugneum', filter: () => 'p first'},
      make: {
        type: 'pugneum',
        filter() {
          nested = filter(
            parseAt(':kid', filename),
            {kid: {type: 'pugneum', filter: () => 'p nested'}},
            {filename, source: ':kid', sources},
          );
          return 'p after';
        },
      },
    },
    {sources},
  );
  assert.equal(result.nodes[1].filename, filename);
  assert.equal(filter.sources(result)[filename], 'p after');
  assert.equal(filter.sources(nested)[nested.nodes[0].filename], 'p nested');
  assert.equal(Object.hasOwn(filter.sources(nested), filename), false);
  assert.equal(Object.hasOwn(sources, filename), false);
});

test('generated filenames leave room for pending filtered include paths', () => {
  const pg = require('../');
  const filename = 'host.pg';
  const pending = '<filter make output #1 from host.pg:1:1>';
  const selected = '<filter make output #2 from host.pg:1:1>';
  const generated = 'mixin helper\n  p unused\nimg(src=x)';
  for (const name of ['text', 'verbatim', 'bytes']) {
    const warnings = [];
    const sources = {};
    const binary = name === 'bytes';
    const html = pg.render(':make\ninclude:' + name + ' data.txt', {
      filename,
      sources,
      warnings,
      allowUncontainedPathsForTrustedInput: true,
      resolve: () => pending,
      read: () => (binary ? Buffer.from([0xff]) : 'physical'),
      filters: {
        make: {
          type: 'pugneum',
          filter() {
            assert.equal(Object.hasOwn(sources, pending), false);
            return generated;
          },
        },
        bytes: {type: 'text', binary: true, filter: () => 'physical'},
      },
    });
    assert.equal(html, '<img src="x">physical');
    assert.equal(sources[pending], binary ? undefined : 'physical');
    assert.deepEqual(
      warnings.map((w) => [w.code, w.filename, w.source]),
      [
        ['PUGNEUM:IMG_WITHOUT_ALT', selected, generated],
        ['PUGNEUM:UNUSED_MIXIN', selected, generated],
      ],
    );
  }
});

test('each include filter uses its own token location throughout execution', () => {
  const filename = '/virtual/entry.pg';
  const source = 'include:outer:inner data.txt';
  function fixture() {
    const options = {
      filename,
      source,
      lex,
      parse,
      resolve: () => '/virtual/data.txt',
      read: () => Buffer.from('payload'),
    };
    return {options, ast: load(parse(lex(source, options), options), options)};
  }
  const calls = [];
  const descriptor = (name) => ({
    type: 'html',
    filter(input, attrs, context) {
      calls.push(name);
      assert.equal(attrs.filename, '/virtual/data.txt');
      assert.deepEqual(context.invocation, {
        filename,
        source,
        line: 1,
        column: name === 'outer' ? 8 : 14,
      });
      assert.ok(Object.isFrozen(context));
      assert.ok(Object.isFrozen(context.invocation));
      return input;
    },
  });
  const first = fixture();
  filter(
    first.ast,
    {outer: descriptor('outer'), inner: descriptor('inner')},
    first.options,
  );
  assert.deepEqual(calls, ['inner', 'outer']);
  for (const name of ['outer', 'inner']) {
    for (const [code, failure] of [
      ['INVALID_FILTER_DESCRIPTOR', null],
      [
        'INVALID_FILTER_TYPE',
        {type: 'syntax', filter: () => assert.fail('retired callback')},
      ],
      ['INVALID_FILTER_OUTPUT', {type: 'html', filter: () => 1}],
      [
        'FILTER_ERROR',
        {
          type: 'html',
          filter() {
            throw Error('callback');
          },
        },
      ],
    ]) {
      const {ast, options} = fixture();
      assert.throws(
        () =>
          filter(
            ast,
            {
              outer: {type: 'html', filter: (x) => x},
              inner: {type: 'html', filter: (x) => x},
              [name]: failure,
            },
            options,
          ),
        (err) => {
          assert.equal(err.code, 'PUGNEUM:' + code);
          assert.equal(err.filename, filename);
          assert.equal(err.line, 1);
          assert.equal(err.column, name === 'outer' ? 8 : 14);
          assert.equal(err.source, source);
          return true;
        },
      );
    }
  }
});

test('source projection preserves the final text and HTML boundaries', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const raw = '<one> & "two"';
  for (const type of ['text', 'html']) {
    const expected =
      type === 'text' ? '&lt;one&gt; &amp; &quot;two&quot;' : raw;
    for (const mode of ['unchanged', 'split', 'together']) {
      const root = make('p base');
      const registry = Object.freeze(filter.sources(root));
      const [child] = parseAt(':example\n  ' + raw, 'host.pg').nodes;
      child.data = Object.freeze({registry});
      const [more] = parseAt(':more', 'host.pg').nodes;
      const filters = {
        example: {type, filter: (text) => text},
        more: {type: 'pugneum', filter: () => 'p More'},
      };
      root.nodes.push(child);
      if (mode === 'split') filter(root, filters);
      if (mode !== 'unchanged') root.nodes.push(more);
      filter(root, filters);
      assert.equal(root.nodes[1], child);
      assert.equal(child.type, 'Text');
      assert.equal(child.val, expected, mode);
      assert.equal(child.data.registry, registry);
      const suffix = mode === 'unchanged' ? '' : '<p>More</p>';
      for (const tree of [root, link.resolve(root)])
        assert.equal(render(tree), '<p>base</p>' + expected + suffix);
    }
  }
});

test('filter limits use the projected invocation source', () => {
  const source = 'article\n  :bring';
  for (const frozen of [false, true]) {
    const target = make('p Target');
    const child = target.nodes[0];
    const key = child.filename;
    const expected = {filename: key + ' [fragment 2]', line: 2, column: 3};
    let reads = 0;
    const sources = {
      get [expected.filename]() {
        assert.equal(this, sources);
        reads++;
        return source;
      },
    };
    if (frozen) Object.freeze(sources);
    child.nodes = parseAt(source, key).nodes;
    const invocation = child.nodes[0].block.nodes[0];
    const doc = {type: 'Block', nodes: [make('p Other'), target]};
    const filters = {bring: {type: 'pugneum', filter: () => 'p Local'}};
    for (const resource of ['filterInvocations', 'generatedBytes']) {
      assert.throws(
        () =>
          filter(doc, filters, {sources, compilationLimits: {[resource]: 0}}),
        (failure) => {
          assert.equal(failure.code, 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED');
          assert.equal(failure.resource, resource);
          for (const [key, value] of Object.entries(expected))
            assert.equal(failure[key], value);
          assert.equal(failure.source, source);
          const json = failure.toJSON({includeSource: true});
          assert.deepEqual(json.location, expected);
          assert.equal(json.source, source);
          return true;
        },
      );
      assert.equal(invocation.type, 'Filter');
    }
    reads = 0;
    filter(doc, filters, {sources});
    assert.equal(reads, 1);
    assert.equal(invocation.type, 'Block');
    assert.equal(
      require('pugneum-renderer')(doc),
      '<p>Other</p><article><p>Local</p></article>',
    );
  }
});

test('a resolved include path expires with its last live attachment', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const filename = 'host.pg';
  const source = 'include:echo foo.txt\n:end';
  const key = '<filter end output #1 from host.pg:2:1>';
  for (const mode of [
    'pending',
    'registered',
    'accessor',
    'direct',
    'loader',
  ]) {
    for (const split of [true, false]) {
      const options = {
        lex,
        parse,
        filename,
        source,
        sources: {},
        allowUncontainedPathsForTrustedInput: true,
        resolve: () => key,
        read: () => Buffer.from('Hi'),
      };
      let doc = parseAt(source, filename);
      let reads = 0;
      if (mode === 'loader' || mode === 'registered') doc = load(doc, options);
      else {
        const file = doc.nodes[0].file;
        file.raw = Buffer.from('Hi');
        if (mode === 'accessor')
          Object.defineProperty(file, 'fullPath', {
            get() {
              reads++;
              return key;
            },
          });
        else file.fullPath = key;
      }
      if (mode === 'pending') {
        const [pending] = parseAt('include:echo bar.txt', filename).nodes;
        Object.assign(pending.file, {fullPath: key, raw: Buffer.from('Hi')});
        doc.nodes.push(pending);
      }
      let selected;
      const filters = {
        echo: {type: 'text', binary: true, filter: (bytes) => bytes.toString()},
        end: {type: 'pugneum', filter: () => ':probe'},
        probe: {
          type: 'text',
          filter(_, attrs) {
            selected = attrs.filename;
            return selected;
          },
        },
      };
      const apply = () =>
        filter(doc, filters, mode === 'registered' ? options : {});
      if (split) {
        const rest = doc.nodes.splice(1);
        apply();
        doc.nodes.push(...rest);
      }
      apply();
      const reserved = mode === 'registered' || mode === 'pending';
      const expected = reserved ? key.replace('#1', '#2') : key;
      assert.equal(selected, expected, mode);
      assert.equal(doc.nodes[1].filename, expected);
      assert.equal(reads, mode === 'accessor' ? 1 : 0);
      const html =
        'Hi' +
        expected.replace('<', '&lt;').replace('>', '&gt;') +
        (mode === 'pending' ? 'Hi' : '');
      for (const tree of [doc, link.resolve(doc)])
        assert.equal(render(tree), html);
    }
  }
});

test('generated source overlays agree across invocations, bodies and warnings', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const source = ':outer:middle:inner\n  input\nmixin local\n  p note';
  for (const order of ['alone', 'before', 'after']) {
    for (const split of [false, true]) {
      for (const override of [undefined, '', 'Updated source']) {
        const target = make('p before', {
          get 'unrelated.pg'() {
            assert.fail('unexpected source lookup');
          },
        });
        const child = target.nodes[0];
        const key = child.filename;
        child.nodes = parseAt(source, key).nodes;
        const [outer] = child.nodes;
        const [middle] = outer.block.nodes;
        const doc = {type: 'Block', nodes: [target]};
        if (order === 'before') doc.nodes.unshift(make('p Other'));
        if (order === 'after') doc.nodes.push(make('p Other'));
        const filename = order === 'before' ? key + ' [fragment 2]' : key;
        const frame = override ?? 'p before';
        const sources =
          override === undefined ? undefined : {[filename]: override};
        const seen = [];
        const pass = {
          type: 'text',
          filter(input, attrs, context) {
            seen.push(context);
            return input;
          },
        };
        const filters = {
          inner: pass,
          middle: pass,
          outer: pass,
        };
        if (split) {
          for (const block of [middle.block, outer.block]) {
            child.nodes[0] = block;
            filter(doc, filters, {sources});
          }
          child.nodes[0] = outer;
        }
        filter(doc, filters, {sources});
        assert.equal(seen.length, 3);
        for (const {invocation, body} of seen) {
          assert.equal(invocation.filename, filename);
          assert.equal(invocation.source, frame);
          assert.deepEqual(body, {
            filename,
            source: frame,
            line: 2,
            column: 3,
          });
        }
        for (const stage of [render, link.resolve]) {
          const warnings = [];
          stage(doc, {filename: 'host.pg', sources, warnings});
          assert.deepEqual(
            warnings.map((w) => [w.code, w.filename, w.source]),
            [['PUGNEUM:UNUSED_MIXIN', filename, frame]],
          );
        }
        const combined = filter.sources(link.assemble(doc));
        assert.equal(combined[filename], 'p before');
        if (order !== 'alone')
          assert.equal(
            combined[order === 'before' ? key : key + ' [fragment 2]'],
            'p Other',
          );
      }
    }
  }
});

function observeOptionalEntry(node) {
  const entries = [];
  let reads = 0;
  Object.defineProperty(entries, 0, {
    get() {
      assert.equal(this, entries);
      if (++reads > 1) throw Error('optional entry read twice');
      return {data: 'accepted'};
    },
  });
  node.attributeBlocks = entries;
  Object.defineProperty(node, 'metadata', {
    get() {
      assert.fail('read unrelated metadata');
    },
  });
  return () => reads;
}

test('filter preflight leaves opaque entries for the next ownership copy', () => {
  const walk = require('pugneum-walker');
  const link = require('pugneum-linker');
  for (const type of ['Tag', 'InterpolatedTag', 'Mixin']) {
    for (const copy of [
      (root) => walk(root, null, {clone: true}),
      (root) => link.resolve(root, {warnings: []}),
    ]) {
      const root = parseAt(
        type === 'Mixin' ? 'mixin local\n  p body' : 'p body',
        'host.pg',
      );
      const [node] = root.nodes;
      if (type === 'InterpolatedTag') Object.assign(node, {type, expr: 'p'});
      const reads = observeOptionalEntry(node);
      filter(root, {});
      assert.equal(reads(), 0, type);
      copy(root);
      assert.equal(reads(), 1, type);
    }
  }
});

test('direct rendering leaves opaque entries for a later walker clone', () => {
  const render = require('pugneum-renderer');
  const walk = require('pugneum-walker');
  const doc = parseAt('mixin local\n  p body\n+local\nspan extra', 'host.pg');
  const [declaration, , tag] = doc.nodes;
  const [inner] = declaration.block.nodes;
  Object.assign(inner, {type: 'InterpolatedTag', expr: 'p'});
  const reads = [declaration, inner, tag].map(observeOptionalEntry);
  const html = '<p>body</p><span>extra</span>';
  assert.equal(render(doc), html);
  for (const count of reads) assert.equal(count(), 0);
  const copy = walk(doc, null, {clone: true});
  assert.equal(render(copy), html);
  for (const count of reads) assert.equal(count(), 1);
});

test('serializing a filter body leaves opaque entries for a later walker clone', () => {
  const render = require('pugneum-renderer');
  for (const serialize of [false, true]) {
    const body = parseAt('p body', 'host.pg');
    const reads = observeOptionalEntry(body.nodes[0]);
    const doc = parseAt(serialize ? ':verbatim' : '', 'host.pg');
    if (serialize) doc.nodes[0].block = body;
    filter(doc, {});
    assert.equal(reads(), 0);
    const copy = require('pugneum-walker')(body, null, {clone: true});
    doc.nodes.push(copy);
    assert.notEqual(copy, body);
    assert.deepEqual(copy.nodes[0].attributeBlocks[0], {data: 'accepted'});
    assert.equal(render(doc), '<p>body</p>'.repeat(serialize ? 2 : 1));
    assert.equal(reads(), 1);
  }
});

function footnoteBody(first, middle) {
  const source = 'footnotes\n  note\n    ' + first + '\n    middle\n    last';
  const body = parseAt(source, 'note.pg').nodes[0].definitions[0].block;
  body.nodes.find((node) => node.val === 'middle').val = middle;
  return body;
}

function filterFootnoteBody(body, type) {
  const render = require('pugneum-renderer');
  const doc = parseAt(':capture', 'host.pg');
  doc.nodes[0].block = body;
  let received;
  filter(doc, {
    capture: {
      type,
      filter(input) {
        received = input;
        return input;
      },
    },
  });
  return [received, render(doc)];
}

for (const [first, prefix] of [
  ['first', 'first'],
  ['*(first)', '<strong>first</strong>'],
]) {
  test(`filter bodies preserve footnote lines starting with ${first}`, () => {
    const render = require('pugneum-renderer');
    for (const [marked, middle, suffix] of [
      [true, 'middle', ' middle last'],
      [false, '', '  last'],
      [true, '', ' last'],
      [true, ' \t', ' last'],
    ]) {
      for (const wrapped of [true, false]) {
        const body = footnoteBody(first, middle);
        if (!marked) delete body.isFootnoteBody;
        const expected = render(body);
        assert.equal(expected, prefix + suffix);
        const block = wrapped ? {type: 'Block', nodes: [body]} : body;
        assert.deepEqual(filterFootnoteBody(block, 'html'), [
          expected,
          expected,
        ]);
      }
    }
  });
}

test('footnote filter bodies keep typed text at the outer callback boundary', () => {
  for (const type of ['text', 'html']) {
    const body = footnoteBody('first', '');
    body.nodes[0] = parseAt(':text\n  <tag>&', 'note.pg').nodes[0];
    const html = '&lt;tag&gt;&amp; last';
    const input = type === 'text' ? '<tag>& last' : html;
    assert.deepEqual(filterFootnoteBody(Object.freeze(body), type), [
      input,
      html,
    ]);
  }
});

test('footnote filter bodies use the accepted flags and serialized input source', () => {
  const doc = parseAt(':capture', 'host.pg');
  const body = footnoteBody('first', '');
  doc.nodes[0].block = body;
  for (const [record, key] of [
    [body, 'isFootnoteBody'],
    [body.nodes[1], 'isFootnoteSeparator'],
  ]) {
    let seen = false;
    Object.defineProperty(record, key, {
      get() {
        assert.equal(this, record);
        assert.equal(seen, false, 'second read of ' + key);
        seen = true;
        return true;
      },
    });
    Object.defineProperty(record, 'metadata', {
      enumerable: true,
      get() {
        assert.fail('read unrelated metadata');
      },
    });
  }
  let received;
  filter(doc, {
    capture: {
      type: 'html',
      filter(input, attrs, context) {
        received = [input, context.body.source];
        return input;
      },
    },
  });
  assert.deepEqual(received, ['first last', 'first last']);
});

function provideOnce(record, key) {
  const value = record[key];
  let reads = 0;
  const get = function () {
    assert.equal(this, record);
    assert.equal(++reads, 1, 'second read of ' + key);
    return value;
  };
  Object.defineProperty(record, key, {get, configurable: true});
  return () => {
    assert.equal(reads, 1, key);
    assert.equal(Object.getOwnPropertyDescriptor(record, key).get, get);
  };
}

test('ordinary filter text and its body origin use the same accepted fields', () => {
  const render = require('pugneum-renderer');
  const source = ':capture\n  original';
  const filename = 'host.pg';
  const doc = parseAt(source, filename);
  const [outer] = doc.nodes;
  const {block} = outer;
  const {nodes} = block;
  const [text] = nodes;
  const checks = ['val', 'line', 'column', 'filename'].map((key) =>
    provideOnce(text, key),
  );
  checks.push(provideOnce(nodes, '0'), provideOnce(block, 'nodes'));
  let seen;
  filter(
    doc,
    {
      capture: {
        type: 'text',
        filter(input, attrs, {body}) {
          seen = [input, body];
          return input;
        },
      },
    },
    {filename, source},
  );
  assert.deepEqual(seen, ['original', {filename, source, line: 2, column: 3}]);
  for (const check of checks) check();
  assert.equal(render(doc), 'original');
});

test('direct bodies retain accepted fields through nested validation and serialization', () => {
  const render = require('pugneum-renderer');
  for (const wrapped of [false, true]) {
    for (const rich of [false, true]) {
      const body = footnoteBody(rich ? '*(first)' : 'first', '');
      const [first, separator] = body.nodes;
      const text = rich ? first.block.nodes[0] : first;
      const [outer] = parseAt(':capture', 'host.pg').nodes;
      outer.block = wrapped ? {type: 'Block', nodes: [body]} : body;
      const checks = [
        provideOnce(body, 'isFootnoteBody'),
        provideOnce(separator, 'isFootnoteSeparator'),
        provideOnce(text, 'val'),
        provideOnce(text, 'line'),
        provideOnce(body.nodes, '0'),
        provideOnce(body, 'nodes'),
      ];
      if (rich)
        checks.push(provideOnce(first, 'block'), provideOnce(first, 'name'));
      const doc = {type: 'Block', nodes: [outer]};
      let seen;
      filter(doc, {
        capture: {
          type: 'html',
          filter(input, attrs, {body}) {
            seen = [input, body.source];
            return input;
          },
        },
      });
      const expected = rich ? '<strong>first</strong> last' : 'first last';
      assert.deepEqual(seen, [expected, expected]);
      assert.equal(render(doc), expected);
      for (const check of checks) check();
      assert.equal(outer.type, 'Text');
    }
  }
});

test('a nested rewrite replaces its inputs while unchanged siblings retain their accepted fields', () => {
  const render = require('pugneum-renderer');
  for (const type of ['text', 'html']) {
    const doc = parseAt(':capture', 'host.pg');
    const [outer] = doc.nodes;
    const body = footnoteBody('first', '');
    outer.block = body;
    const [inner] = parseAt(':inner(title=ok)\n  <inside>', 'note.pg').nodes;
    const last = body.nodes.at(-1);
    body.nodes[0] = inner;
    const checks = [
      provideOnce(inner.attrs[0], 'val'),
      provideOnce(inner.block.nodes[0], 'val'),
      provideOnce(last, 'column'),
      provideOnce(last, 'val'),
      provideOnce(body, 'isFootnoteBody'),
    ];
    provideOnce(inner, 'block');
    provideOnce(outer, 'block');
    let seen;
    filter(doc, {
      inner: {
        type: 'text',
        filter(input, attrs) {
          assert.equal(attrs.title, 'ok');
          return input;
        },
      },
      capture: {
        type,
        filter(input, attrs, {body}) {
          seen = [input, body.source];
          return input;
        },
      },
    });
    const expected = type === 'text' ? '<inside> last' : '&lt;inside&gt; last';
    assert.deepEqual(seen, [expected, expected]);
    assert.equal(render(doc), '&lt;inside&gt; last');
    assert.equal(inner.type, 'Text');
    assert.equal(inner.val, '&lt;inside&gt;');
    for (const check of checks) check();
  }
});

test('nested callbacks preserve the body through a later stage', () => {
  const render = require('pugneum-renderer');
  for (const mode of ['direct', 'copy']) {
    for (const structured of [false, true]) {
      const [outer, inner, sibling] = parseAt(
        ':capture\n:inner\n' + (structured ? 'b original' : '| original'),
        'host.pg',
      ).nodes;
      const last = structured ? sibling.block.nodes[0] : sibling;
      outer.block = {type: 'Block', nodes: [inner, sibling]};
      const original = {type: 'Block', nodes: [outer]};
      const doc =
        mode === 'direct'
          ? original
          : require('pugneum-walker')(original, null, {clone: true});
      let seen;
      filter(doc, {
        inner: {
          type: 'text',
          filter() {
            return '<first>';
          },
        },
        capture: {
          type: 'html',
          filter(input, attrs, {body}) {
            seen = [input, body.source];
            return input;
          },
        },
      });
      const expected =
        '&lt;first&gt;' + (structured ? '<b>original</b>' : 'original');
      assert.deepEqual(seen, [expected, expected], mode);
      assert.equal(render(doc), expected, mode);
      last.val = 'edited';
      doc.nodes.push(last);
      assert.equal(render(doc), expected + 'edited', mode);
      assert.equal(last.val, 'edited');
      assert.equal(outer.type, mode === 'copy' ? 'Filter' : 'Text');
      assert.equal(inner.type, mode === 'copy' ? 'Filter' : 'Text');
    }
  }
});

test('invalid filter options retain the invocation’s owner through an accepted field view', () => {
  for (const getter of [false, true]) {
    const left = make('p Left');
    const right = make('p Right');
    const target = right.nodes[0];
    const [call] = parseAt(':test', target.filename).nodes;
    target.nodes.push(call);
    const check = getter && provideOnce(call, 'name');
    let ran = false;
    assert.throws(
      () =>
        filter(
          {type: 'Block', nodes: [left, right]},
          {
            test: {
              type: 'text',
              filter() {
                ran = true;
                return '';
              },
            },
          },
          {filterOptions: {test: 'invalid'}},
        ),
      {
        code: 'PUGNEUM:INVALID_FILTER_OPTIONS',
        filename: target.filename + ' [fragment 2]',
        source: 'p Right',
        line: 1,
        column: 1,
      },
    );
    assert.equal(ran, false);
    if (check) check();
  }
});

test('a generated block uses the accepted invocation filename once per pass', () => {
  const render = require('pugneum-renderer');
  const doc = parseAt(':verbatim:reuse', 'host.pg');
  const [inner] = doc.nodes[0].block.nodes;
  let reads = 0;
  let filename = 'host.pg';
  Object.defineProperty(inner, 'filename', {
    configurable: true,
    get() {
      assert.equal(this, inner);
      assert.equal(++reads, 1);
      return filename;
    },
  });
  const filters = {
    reuse: {
      type: 'pugneum',
      filter(input, attrs, {invocation}) {
        assert.equal(invocation.filename, filename);
        return 'p Fresh';
      },
    },
  };
  // Stop while charging the generated text at column 3, then retry.
  assert.throws(
    () => filter(doc, filters, {compilationLimits: {astNodes: 20}}),
    {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      filename: '<filter reuse output #1 from host.pg:1:10>',
      source: 'p Fresh',
      line: 1,
      column: 3,
    },
  );
  assert.equal(inner.type, 'Filter');
  assert.equal(reads, 1);
  reads = 0;
  filename = 'retry.pg';
  filter(doc, filters);
  assert.equal(reads, 1);
  assert.equal(render(doc), '<p>Fresh</p>');
});

test('nested invocation coordinates survive only the rewrites that retain them', () => {
  const render = require('pugneum-renderer');
  for (const type of ['text', 'html', 'pugneum', 'include']) {
    const nested = type === 'include' ? 'include:text file' : ':inside';
    const doc = parseAt(':capture', 'host.pg');
    const body = parseAt('div\n  ' + nested, 'body.pg');
    doc.nodes[0].block = body;
    const [inner] = body.nodes[0].block.nodes;
    if (inner.file) inner.file.str = '<word>';
    const checks = ['filename', 'line', 'column'].map((key) =>
      provideOnce(inner, key),
    );
    let seen;
    filter(doc, {
      inside: {
        type,
        filter(input, attrs, {invocation}) {
          assert.equal(invocation.filename, 'body.pg');
          assert.equal(invocation.line, 2);
          assert.equal(invocation.column, 3);
          return type === 'pugneum' ? 'b word' : '<word>';
        },
      },
      capture: {
        type: 'html',
        filter(input, attrs, {body}) {
          seen = [input, body.source];
          return input;
        },
      },
    });
    const text =
      type === 'pugneum'
        ? '<b>word</b>'
        : type === 'html'
        ? '<word>'
        : '&lt;word&gt;';
    const expected = '<div>' + text + '</div>';
    assert.deepEqual(seen, [expected, expected], type);
    assert.equal(render(doc), expected);
    if (type === 'pugneum') {
      assert.match(inner.filename, /from body\.pg:2:3>/);
      assert.equal(inner.line, 1);
    } else for (const check of checks) check();
    if (inner.type === 'Text') assert.equal(inner.val, text);
  }
});

test('new scalar results supersede separator flags on reused invocations', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  for (const source of [
    ':text\n  <middle>',
    ':verbatim\n  <middle>',
    'include:text file',
  ]) {
    for (const mode of ['unchanged', 'fresh', 'own', 'inherited', 'assembly']) {
      const body = footnoteBody('first', '');
      body.nodes.splice(2, 2);
      const separator = body.nodes[1];
      const [invocation] = parseAt(source, 'note.pg').nodes;
      if (invocation.file) invocation.file.str = '<middle>';
      if (mode === 'fresh') body.nodes[1] = invocation;
      if (mode === 'inherited')
        body.nodes[1] = Object.setPrototypeOf(invocation, separator);
      if (mode === 'own' || mode === 'assembly')
        Object.assign(separator, invocation);
      if (mode === 'assembly') Object.freeze(separator);
      const doc = parseAt(':capture', 'host.pg');
      doc.nodes[0].block = body;
      const tree = mode === 'assembly' ? link.assemble(doc) : doc;
      const accepted = tree.nodes[0].block;
      let seen;
      filter(tree, {
        capture: {
          type: 'html',
          filter(input, attrs, {body}) {
            seen = [input, body.source];
            return input;
          },
        },
      });
      const expected =
        mode === 'unchanged'
          ? 'first last'
          : source.startsWith(':verbatim')
          ? 'first<middle>last'
          : 'first&lt;middle&gt;last';
      assert.deepEqual(seen, [expected, expected], mode);
      assert.equal(render(tree), expected);
      assert.equal(render(accepted), expected);
      if (mode === 'assembly') {
        assert.notEqual(accepted.nodes[1], separator);
        assert.equal(separator.type, invocation.type);
        assert.equal(separator.isFootnoteSeparator, true);
      }
    }
  }
});

test('structured rewrites suppress former body flags without changing adjacent footnotes', () => {
  const render = require('pugneum-renderer');
  for (const copied of [false, true]) {
    const prior = footnoteBody('first', '');
    Object.assign(prior, parseAt(':replace', 'host.pg').nodes[0]);
    if (copied) Object.freeze(prior);
    const note = footnoteBody('first', '');
    const original = {type: 'Block', nodes: [prior, note]};
    const doc = copied
      ? require('pugneum-linker').assemble(original)
      : original;
    filter(doc, {
      replace: {
        type: 'pugneum',
        filter: () => '| first  last',
      },
    });
    assert.equal(render(doc), 'first  lastfirst last');
    assert.equal(doc.nodes[1].isFootnoteBody, true);
    assert.equal(Boolean(doc.nodes[0].isFootnoteBody), false);
    if (copied) {
      assert.equal(prior.type, 'Filter');
      assert.equal(prior.isFootnoteBody, true);
    }
  }
});

test('separator destinations stay lazy and roll back with the invocation', () => {
  for (const configurable of [true, false]) {
    const doc = parseAt(':capture', 'host.pg');
    const body = footnoteBody('first', '');
    doc.nodes[0].block = body;
    const inner = Object.assign(
      body.nodes[1],
      parseAt(':inner', 'note.pg').nodes[0],
    );
    Object.defineProperty(inner, 'isFootnoteSeparator', {
      configurable,
      get() {
        assert.fail('read previous separator');
      },
    });
    const original = Object.getOwnPropertyDescriptors(inner);
    let calls = 0;
    assert.throws(
      () =>
        filter(doc, {
          inner: {
            type: 'text',
            filter() {
              calls++;
              return 'between';
            },
          },
          capture: {
            type: 'html',
            filter() {
              throw Error('rollback');
            },
          },
        }),
      {code: configurable ? 'PUGNEUM:FILTER_ERROR' : 'PUGNEUM:INVALID_AST'},
    );
    assert.equal(calls, configurable ? 1 : 0);
    assert.deepEqual(Object.getOwnPropertyDescriptors(inner), original);
  }
});

test('rendering checks the validated mixin call list without reading its entries', () => {
  const render = require('pugneum-renderer');
  const source = 'mixin local\n  p body\n+local';
  const filename = 'host.pg';
  const present = Object.defineProperty([], 0, {
    get() {
      assert.fail('read an opaque entry');
    },
  });
  for (const [entries, code] of [
    [[], null],
    [present, 'PUGNEUM:UNSUPPORTED_MIXIN_CALL_ATTRIBUTES'],
    [{}, 'PUGNEUM:INVALID_AST'],
  ]) {
    const doc = parseAt(source, filename);
    const call = doc.nodes[1];
    call.attributeBlocks = entries;
    const seen = new Set();
    for (const key of ['call', 'line', 'attrs', 'attributeBlocks']) {
      const value = call[key];
      Object.defineProperty(call, key, {
        get() {
          assert.equal(this, call);
          assert.ok(!seen.has(key), 'second read of ' + key);
          seen.add(key);
          return value;
        },
      });
    }
    const run = () => render(doc, {filename, source});
    if (code) assert.throws(run, {code, filename, line: 3, column: 1, source});
    else assert.equal(run(), '<p>body</p>');
    assert.equal(seen.size, 4);
  }
});

test('a rendered scalar uses the same value as its input reservation', () => {
  const render = require('pugneum-renderer');
  const doc = filter(parseAt(':text\n  <body>', 'host.pg'), {});
  const [text] = doc.nodes;
  const original = text.val;
  let reads = 0;
  Object.defineProperty(text, 'val', {
    get() {
      assert.equal(this, text);
      return ++reads === 1 ? original : 'edited';
    },
  });
  assert.equal(render(doc), '&lt;body&gt;');
  assert.equal(render(doc), 'edited');
  assert.equal(reads, 2);
});

test('rendering and slot inspection share the accepted syntax providers', () => {
  const render = require('pugneum-renderer');
  const source = [
    'mixin local(word)',
    '  p(title="#{word}") #{word}',
    '  given head',
    '    block head',
    '  block',
    '+local(Hi)',
    '  block head',
    '    span Head',
    '  p Body',
    '+local(Again)',
  ].join('\n');
  const doc = parseAt(source, 'host.pg');
  const parameter = doc.nodes[0].args[0];
  function provideOnce(record) {
    for (const [key, value] of Object.entries(record)) {
      if (value && typeof value === 'object') provideOnce(value);
      let seen = false;
      Object.defineProperty(record, key, {
        get() {
          assert.equal(this, record);
          assert.equal(seen, false, 'second read of ' + key);
          seen = true;
          return value;
        },
      });
    }
  }
  provideOnce(doc);
  Object.defineProperty(parameter, 'line', {
    get() {
      assert.fail('read unused parameter metadata');
    },
  });
  assert.equal(
    render(doc),
    '<p title="Hi">Hi</p><span>Head</span><p>Body</p><p title="Again">Again</p>',
  );
});

test('a later provider cannot replace accepted fields and list entries during render', () => {
  const render = require('pugneum-renderer');
  const doc = parseAt('p(title=initial) first\n| later', 'host.pg');
  const [tag, later] = doc.nodes;
  Object.defineProperty(later, 'val', {
    get() {
      tag.name = 'br';
      tag.attrs.length = 0;
      tag.block.nodes.length = 0;
      doc.nodes.length = 0;
      return 'later';
    },
  });
  assert.equal(render(doc), '<p title="initial">first</p>later');
  assert.equal(render(doc), '');
});

test('renderer diagnostics follow the accepted include filters', () => {
  const render = require('pugneum-renderer');
  for (const filtered of [true, false]) {
    const source = 'include' + (filtered ? ':verbatim' : '') + ' file.txt';
    const doc = parseAt(source, 'host.pg');
    const [include] = doc.nodes;
    const filters = include.filters;
    const run = () => render(doc, {filename: 'host.pg', source});
    const expected = {
      code: 'PUGNEUM:UNRESOLVED_AST_NODE',
      msg: filtered ? /requires filter/ : /requires load -> link\.assemble/,
      filename: 'host.pg',
      source,
    };
    assert.throws(run, expected);
    let reads = 0;
    Object.defineProperty(include, 'filters', {
      get() {
        assert.equal(++reads, 1);
        return filters;
      },
    });
    assert.throws(run, expected);
  }
});

test('publication keeps optional entries lazy after failure and retry', () => {
  for (const frozen of [false, true]) {
    const root = make('p base');
    const registry = filter.sources(root);
    if (frozen) Object.freeze(registry);
    const reads = observeOptionalEntry(root.nodes[0].nodes[0]);
    filter(root, {});
    assert.equal(reads(), 0);
    const [more, late] = parseAt(':more\n:late', 'host.pg').nodes;
    root.nodes.push(more, late);
    let fail = true;
    const run = () =>
      filter(root, {
        more: {type: 'pugneum', filter: () => 'p New'},
        late: {
          type: 'text',
          filter() {
            if (fail) throw Error('stop');
            return '';
          },
        },
      });
    assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR', message: /stop/});
    assert.equal(reads(), 0);
    assert.equal(more.type, 'Filter');
    assert.equal(filter.sources(root), registry);
    fail = false;
    run();
    assert.equal(reads(), 0);
    require('pugneum-walker')(root, null, {clone: true});
    assert.equal(reads(), 1);
    assert.equal(filter.sources(root)[more.filename], 'p New');
  }
});

test('a saved scalar reserves its accepted value before projection', () => {
  const root = make('p base');
  const key = root.nodes[0].filename;
  const prior = parseAt(':text\n  body', 'holder.pg');
  prior.nodes[0].block.nodes[0].filename = key;
  const [saved] = filter(prior, {}).nodes;
  let reads = 0;
  Object.defineProperty(saved, 'val', {
    configurable: true,
    get() {
      reads++;
      return 'body';
    },
  });
  root.nodes.unshift(saved);
  root.nodes[1].nodes = parseAt(':probe', key).nodes;
  let seen;
  filter(
    root,
    {
      probe: {
        type: 'text',
        filter(_, attrs, {invocation}) {
          seen = [reads, invocation.filename, invocation.source];
          return '';
        },
      },
    },
    {sources: {[key]: 'override'}},
  );
  assert.deepEqual(seen, [1, key + ' [fragment 2]', 'p base']);
  // This scalar is still in the final tree and is validated again.
  assert.equal(reads, 2);
});

test('nested traversal reads the body and each invocation once', () => {
  const render = require('pugneum-renderer');
  const doc = parseAt(':capture', 'host.pg');
  const [outer] = doc.nodes;
  const body = (outer.block = parseAt(':inner\n:next', 'host.pg'));
  const checks = [
    provideOnce(body.nodes, '0'),
    provideOnce(body.nodes, '1'),
    provideOnce(body, 'nodes'),
  ];
  provideOnce(outer, 'block');
  const calls = [];
  filter(doc, {
    inner: {
      type: 'text',
      filter() {
        calls.push('inner');
        return 'I';
      },
    },
    next: {
      type: 'text',
      filter() {
        calls.push('next');
        return 'N';
      },
    },
    capture: {type: 'html', filter: (input) => input},
  });
  assert.deepEqual(calls, ['inner', 'next']);
  assert.equal(render(doc), 'IN');
  for (const check of checks) check();
});

test('an enclosing filter consumes the accepted children of a structured result', () => {
  const render = require('pugneum-renderer');
  for (const generated of [false, true]) {
    const doc = parseAt(':capture:emit', 'host.pg');
    const source = ':inner\n:next\nb original';
    if (!generated) doc.nodes[0].block = parseAt(source, 'body.pg');
    const body = doc.nodes[0].block;
    const [emitted] = body.nodes;
    const calls = [];
    filter(doc, {
      emit: {type: 'pugneum', filter: () => source},
      inner: {
        type: 'text',
        filter() {
          calls.push('inner');
          return '<I>';
        },
      },
      next: {
        type: 'pugneum',
        filter() {
          calls.push('next');
          return 'strong\n  :text\n    <N>';
        },
      },
      capture: {
        type: 'html',
        filter(input, attrs, {body}) {
          calls.push([input, body.source]);
          return input;
        },
      },
    });
    const expected = '&lt;I&gt;<strong>&lt;N&gt;</strong><b>original</b>';
    assert.deepEqual(calls, ['inner', 'next', [expected, expected]]);
    assert.equal(render(doc), expected);
    // Reuse a detached child between stages. The serialized input stays fixed.
    const tag = generated ? emitted.nodes[2] : body.nodes[2];
    tag.name = 'i';
    doc.nodes.push(tag);
    assert.equal(render(doc), expected + '<i>original</i>');
  }
});

test('a pending reference stops nested serialization and allows a corrected retry', () => {
  const render = require('pugneum-renderer');
  for (const generated of [false, true]) {
    const doc = parseAt(':capture:emit', 'host.pg');
    const [capture] = doc.nodes;
    const [emit] = capture.block.nodes;
    const before = Object.getOwnPropertyDescriptors(emit);
    let source = ':inner\np @[missing]';
    const filename = generated
      ? '<filter emit output #1 from host.pg:1:9>'
      : 'body.pg';
    const sources = generated ? {} : {[filename]: source};
    if (!generated) capture.block = parseAt(source, filename);
    const [first] = capture.block.nodes;
    const calls = [];
    const filters = {
      emit: {type: 'pugneum', filter: () => source},
      inner: {type: 'pugneum', filter: () => 'i I'},
      capture: {
        type: 'html',
        filter(input) {
          calls.push(input);
          return input;
        },
      },
    };
    assert.throws(() => filter(doc, filters, {sources}), {
      code: 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT',
      message: /Filter 'capture' cannot serialize nested ReferenceLink/,
      filename,
      source,
      line: 2,
      column: 3,
    });
    assert.deepEqual(calls, []);
    assert.equal(filter.sources(doc), undefined);
    assert.deepEqual(Reflect.ownKeys(sources), generated ? [] : [filename]);
    assert.equal(capture.type, 'Filter');
    assert.equal(capture.block.nodes[0], first);
    assert.equal(first.type, 'Filter');
    if (generated)
      assert.deepEqual(Object.getOwnPropertyDescriptors(emit), before);
    source = ':inner\np ready';
    if (!generated) {
      sources[filename] = source;
      capture.block.nodes[1] = parseAt(source, filename).nodes[1];
    }
    filter(doc, filters, {sources});
    assert.deepEqual(calls, ['<i>I</i><p>ready</p>']);
    assert.equal(render(doc), calls[0]);
  }
});

test('nested scalar rewrites keep their typed value until consumption', () => {
  const render = require('pugneum-renderer');
  for (const output of ['text', 'html', 'include']) {
    for (const wrapped of [true, false]) {
      for (const target of ['text', 'html']) {
        const doc = parseAt(':capture', 'host.pg');
        const [outer] = doc.nodes;
        const nested =
          output === 'include' ? 'include:text file.txt' : ':inside';
        const body = parseAt(nested, 'body.pg');
        const [inner] = body.nodes;
        if (inner.file) inner.file.str = '<original>';
        outer.block = wrapped ? {type: 'Block', nodes: [body]} : body;
        const seen = [];
        filter(doc, {
          inside: {type: output, filter: () => '<original>'},
          capture: {
            type: target,
            filter(input) {
              seen.push(input);
              return input;
            },
          },
        });
        const escaped = '&lt;original&gt;';
        const expected =
          output === 'html' || (!wrapped && target === 'text')
            ? '<original>'
            : escaped;
        assert.deepEqual(seen, [expected]);
        const html =
          target === 'html'
            ? expected
            : wrapped && output !== 'html'
            ? '&amp;lt;original&amp;gt;'
            : escaped;
        assert.equal(render(doc), html);
        // A subsequent stage sees the caller's new value.
        inner.val = 'changed';
        doc.nodes.push(inner);
        assert.equal(render(doc), html + 'changed');
      }
    }
  }
});

test('generated errors under a retained root roll back before a successful retry', () => {
  const render = require('pugneum-renderer');
  for (const wrapped of [false, true]) {
    const doc = make('p Seed');
    const key = doc.nodes.pop().filename;
    const [outer] = parseAt(':capture:emit', 'host.pg').nodes;
    const emit = wrapped
      ? Object.preventExtensions(
          Object.assign(Object.create({name: 'emit', attrs: []}), {
            type: 'Filter',
            nodes: [],
            filename: 'host.pg',
            line: 1,
            column: 10,
          }),
        )
      : outer.block.nodes[0];
    outer.block.nodes[0] = emit;
    doc.nodes.push(outer);
    const seen = [];
    let source = ':verbatim\np @[missing]';
    const filters = {
      emit: {type: 'pugneum', filter: () => source},
      capture: {
        type: 'html',
        filter(input) {
          seen.push(input);
          return input;
        },
      },
    };
    const before = Object.getOwnPropertyDescriptors(emit);
    const run = () => filter(doc, filters);
    assert.throws(run, {
      code: 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT',
      filename: /<filter emit output #/,
      line: 2,
      column: 3,
      source,
    });
    assert.deepEqual(seen, []);
    assert.equal(outer.type, 'Filter');
    assert.deepEqual(Object.getOwnPropertyDescriptors(emit), before);
    assert.deepEqual(Object.keys(filter.sources(doc)), [key]);
    source = ':verbatim\np ready';
    run();
    assert.deepEqual(seen, ['<p>ready</p>']);
    assert.equal(render(doc), '<p>ready</p>');
    // The consumed Block can be reused with different content between passes.
    const consumed = wrapped ? emit.nodes[0] : emit;
    consumed.nodes = parseAt('| changed', 'host.pg').nodes;
    doc.nodes.push(consumed);
    assert.equal(render(doc), '<p>ready</p>changed');
  }
});
