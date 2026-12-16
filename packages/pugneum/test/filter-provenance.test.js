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

test('ordinary filtering and rendering leave unused origin metadata lazy', () => {
  const render = require('pugneum-renderer');
  const pg = require('../');
  const filename = 'entry.pg';
  for (const stage of ['facade', 'filterer', 'renderer']) {
    const source = stage === 'renderer' ? 'br bad' : ':pass';
    let reads = 0;
    const sources = Object.defineProperty(
      {[filename]: source},
      Symbol.for('pugneum.generatedSourceOrigins'),
      {
        get() {
          reads++;
          throw Error('unused origin metadata');
        },
      },
    );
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

test('admitting a publisher or declaration leaves unused origin getters lazy', () => {
  const render = require('pugneum-renderer');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const publisher of [true, false]) {
    const donor = make('mixin card\n  p Card');
    const [card] = donor.nodes.pop().nodes;
    const first = publisher ? donor : card;
    Object.defineProperty(filter.sources(first), origins, {
      get() {
        assert.fail('unused origin table read');
      },
    });
    const doc = parseAt(publisher ? 'p Card' : '+card', 'host.pg');
    doc.nodes.unshift(first);
    filter(doc, {});
    assert.equal(render(doc), '<p>Card</p>');
  }
});

test('a later child preserves the accepted origin table until the first comparison', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const walk = require('pugneum-walker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin card\n  img(src=x)';
  for (const publisher of [true, false]) {
    const stages = ['link', 'clone', 'render', 'filter'];
    // A failed validation sees only the prefix preceding the image.
    if (publisher) stages.push('preflight', 'invalid');
    for (const stage of stages) {
      for (const edit of ['replace', 'getter', 'install', 'entry', 'restore']) {
        const donor = link.assemble(make(source));
        const [card] = donor.nodes.pop().nodes;
        const key = card.filename;
        const live = walk(donor, null, {clone: true});
        const registry = filter.sources(publisher ? live : card);
        const table = registry[origins];
        let reads = 0;
        const getter = {
          get() {
            assert.equal(this, registry);
            reads++;
            return table;
          },
        };
        if (edit === 'getter') Object.defineProperty(registry, origins, getter);
        if (edit === 'install') delete registry[origins];
        if (edit === 'restore') table[key] = 'other.pg';
        const middle = {
          type: 'Text',
          val: '',
          get filename() {
            if (edit === 'entry') table[key] = 'other.pg';
            else if (edit === 'restore') table[key] = 'host.pg';
            else if (edit === 'install')
              Object.defineProperty(registry, origins, getter);
            else
              Object.defineProperty(registry, origins, {
                value: {[key]: 'other.pg'},
              });
            return 'mid.pg';
          },
        };
        const doc = parseAt('+card', 'host.pg');
        if (publisher) {
          live.nodes.push(middle);
          doc.nodes.unshift(live, card);
        } else doc.nodes.unshift(card, middle, live);
        // Without a generated origin the publisher's own text is authored.
        // An unregistered declaration cannot supply a generated frame.
        const missing = edit === 'entry' || (edit === 'install' && !publisher);
        const location = {
          filename: key,
          line: 2,
          column: 3,
          source: missing ? '' : source,
        };
        if (stage === 'link') {
          const warnings = [];
          link.resolve(doc, {warnings});
          assert.equal(warnings.length, 1);
          const [{code, filename, line, column, source: frame}] = warnings;
          assert.equal(code, 'PUGNEUM:IMG_WITHOUT_ALT');
          assert.deepEqual({filename, line, column, source: frame}, location);
        } else if (stage === 'invalid') {
          card.block.nodes[0].name = '9';
          assert.throws(() => render(doc), {
            ...location,
            code: 'PUGNEUM:INVALID_TAG_NAME',
          });
        } else {
          const copy = stage === 'clone' ? walk(doc, null, {clone: true}) : doc;
          const astNodes = stage === 'preflight' ? 10 : publisher ? 19 : 17;
          assert.throws(
            () =>
              stage === 'filter' || stage === 'preflight'
                ? filter(copy, {}, {compilationLimits: {astNodes}})
                : render(copy, {compilationLimits: {outputBytes: 0}}),
            {...location, code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED'},
            stage + ' ' + edit,
          );
        }
        assert.equal(reads, Number(edit === 'getter'));
      }
    }
  }
});

for (const state of ['writable', 'frozen']) {
  test(
    'final filter limits recheck fallback publishers with a ' +
      state +
      ' registry',
    () => {
      const link = require('pugneum-linker');
      const walk = require('pugneum-walker');
      const origins = Symbol.for('pugneum.generatedSourceOrigins');
      const source = 'mixin card\n  img(src=x)';
      for (const edit of ['table', 'entry', 'callback', 'none']) {
        for (const field of ['filename', 'line', 'column']) {
          const donor = link.assemble(make(source));
          const [card] = donor.nodes.pop().nodes;
          const key = card.filename;
          const first = walk(donor, null, {clone: true});
          const second = walk(donor, null, {clone: true});
          const fallback = filter.sources(second);
          const replace = () =>
            Object.defineProperty(fallback, origins, {
              value: {[key]: 'other.pg'},
            });
          const doc = make('p First');
          if (state === 'frozen') Object.freeze(filter.sources(doc));
          const [more, call] = parseAt(':more\n+card', 'host.pg').nodes;
          doc.nodes = [first, second, card, more, call];
          const [image] = card.block.nodes;
          const value = image[field];
          let reads = 0;
          Object.defineProperty(image, field, {
            get() {
              if (more.type === 'Text') {
                reads++;
                // Only the failed final charge needs the second publisher.
                filter.sources(first)[key] = 'changed';
                if (edit === 'entry') fallback[origins][key] = 'other.pg';
                if (edit === 'table') replace();
              }
              return value;
            },
          });
          const filters = {
            more: {
              type: 'text',
              filter() {
                if (edit === 'callback') replace();
                return '';
              },
            },
          };
          const match = edit === 'none' || edit === 'table';
          assert.throws(
            () => filter(doc, filters, {compilationLimits: {astNodes: 37}}),
            {
              code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
              filename: match ? key + ' [fragment 3]' : key,
              line: 2,
              column: 3,
              source: match ? source : '',
            },
            field + ' ' + edit,
          );
          assert.equal(reads, 1);
          assert.equal(more.type, 'Filter');
        }
      }
    },
  );
}

test('source-map copies and mixin warnings use only the child map’s origin table', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  const emit = (filename, source, sources) =>
    filter(
      parseAt(':emit', filename),
      {
        emit: {type: 'pugneum', filter: () => source},
      },
      {filename, sources},
    );
  const parent = {};
  const key = emit('host.pg', 'p first', parent).nodes[0].filename;
  const declaration = 'mixin helper\n  p unused';
  for (const frozen of [false, true]) {
    const child = Object.create(parent);
    Object.defineProperty(child, key, {value: ':emit'});
    if (frozen) Object.freeze(child);
    const fragment = emit(key, declaration, child);
    const retained = filter.sources(fragment);
    const generated = fragment.nodes[0].filename;
    assert.deepEqual({...retained[originKey]}, {[generated]: key});
    for (const [stage, ast] of [
      [link.resolve, fragment],
      [render, parseAt(declaration, key)],
    ]) {
      const warnings = [];
      stage(ast, {filename: 'host.pg', sources: child, warnings});
      assert.deepEqual(warnings, []);
    }
    assert.deepEqual({...parent[originKey]}, {[key]: 'host.pg'});
  }
});

test('a physical load supersedes a previous generated origin without reading providers', () => {
  const link = require('pugneum-linker');
  const registries = require('pugneum-error/source-registry');
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  for (const kind of ['mutable', 'frozen', 'table-reader', 'entry-reader']) {
    const sources = {};
    const generated = filter(
      parseAt(':make', 'host.pg'),
      {make: {type: 'pugneum', filter: () => 'p Generated'}},
      {sources},
    );
    const filename = generated.nodes[0].filename;
    const origins = sources[originKey];
    origins['other.pg'] = 'other-origin.pg';
    let reads = 0;
    if (kind === 'frozen') Object.freeze(origins);
    if (kind === 'table-reader')
      Object.defineProperty(sources, originKey, {
        configurable: true,
        get() {
          reads++;
          return origins;
        },
      });
    if (kind === 'entry-reader')
      Object.defineProperty(origins, filename, {
        configurable: true,
        get() {
          reads++;
          throw Error('superseded origin');
        },
      });
    const source = 'mixin helper\n  p unused';
    const loaded = load(parseAt(source, filename), {
      lex,
      parse,
      filename,
      source,
      sources,
      canonicalize: (name) => name,
    });
    assert.equal(reads, 0);
    assert.equal(registries.sourceOrigin(sources, filename), filename);
    assert.equal(reads, 0);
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
      assert.equal(
        registries.sourceOrigin(copy, 'other.pg'),
        'other-origin.pg',
      );
    }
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
  const sources = {};
  const original = emit('p old', sources);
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
    filter.sources(link.assemble(original)),
  ]) {
    const warnings = [];
    link.resolve(emit('mixin helper\n  p ignored'), {
      filename: 'host.pg',
      sources: overlay,
      warnings,
    });
    assert.deepEqual(warnings, []);
  }
  for (const frozen of [false, true]) {
    const map = {};
    const key = emit('p old', map).nodes[0].filename;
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

test('explicit physical text overrides retained diagnostic frames in every stage', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  for (const reused of [false, true]) {
    const sources = {};
    const key = make('p old', reused ? sources : {}).nodes[0].filename;
    const source = 'p physical';
    publish(source, key, sources);
    for (const frozen of [false, true]) {
      if (frozen) Object.freeze(sources);
      const options = {sources, filename: 'host.pg'};
      for (const stage of [link.resolve, render]) {
        const warnings = [];
        stage(make('mixin helper\n  p unused'), {...options, warnings});
        assert.deepEqual(warnings, []);
      }
      assert.throws(() => render(make('br bad'), options), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename: key,
        source,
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
      assert.deepEqual(seen, [[key, key, source]]);
      assert.equal(filter.sources(fragment)[key], source);
      assert.equal(fragment.nodes[0].filename, key);
    }
  }
});

test('new output in an explicit map stays separate from a later returned fragment', () => {
  for (const physical of [false, true]) {
    const sources = {};
    const fragment = make('p foreign');
    const key = fragment.nodes[0].filename;
    if (physical) publish('p physical', key, sources);
    fragment.nodes[0].nodes = parseAt(':inspect', key).nodes;
    const seen = [];
    const root = filter(
      parseAt(':make\n:import', 'host.pg'),
      {
        make: {type: 'pugneum', filter: () => 'p current'},
        import: {type: 'syntax', filter: () => [fragment]},
        inspect: {
          type: 'text',
          filter(input, attrs, {invocation}) {
            seen.push([invocation.filename, invocation.source]);
            return input;
          },
        },
      },
      {sources},
    );
    assert.deepEqual(
      seen,
      physical ? [[key, 'p physical']] : [[key + ' [fragment 2]', 'p foreign']],
    );
    const resolved = require('pugneum-linker').resolve(root, {sources});
    assert.equal(
      filter.sources(resolved)[key],
      physical ? 'p physical' : 'p current',
    );
    assert.equal(filter.sources(resolved)[seen[0][0]], seen[0][1]);
  }
});

test('an explicit override survives output generated beside or inside a returned fragment', () => {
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
        const sources = {};
        if (kind === 'physical') publish('p physical', key, sources);
        if (kind === 'plain') sources[key] = 'plain';
        if (kind === 'generated') make('p previous', sources);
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
          import: {type: 'syntax', filter: () => [fragment]},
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
        const main =
          position === 'before'
            ? ':extra\n:import'
            : position === 'after'
            ? ':import\n:extra'
            : ':import';
        const root = parseAt(main, 'main.pg');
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
        const filename = authored ? key + ' [fragment 2]' : key;
        const expected = authored ? source : sources[key] ?? source;
        const probe = [filename, filename, expected];
        assert.deepEqual(
          seen,
          position === 'inside' ? [probe, probe] : [probe],
        );
        for (const downstream of [options, {sources: {[key]: 'later'}}, {}]) {
          const separate =
            authored || (!downstream.sources && kind !== 'absent');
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

test('extra filter output preserves physical override ownership in the facade', () => {
  const pg = require('../');
  for (const source of [':import', ':extra\n:import', ':import\n:extra']) {
    const fragment = make('mixin helper\n  i unused');
    const sources = {};
    publish('p physical', fragment.nodes[0].filename, sources);
    const warnings = [];
    pg.render(source, {
      filename: 'host.pg',
      sources,
      warnings,
      filters: {
        import: {type: 'syntax', filter: () => [fragment]},
        extra: {type: 'pugneum', filter: () => 'p more'},
      },
    });
    assert.deepEqual(warnings, []);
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
  for (const syntax of [true, false]) {
    for (const clear of [false, true]) {
      const original = {};
      const sources = {};
      publish('p obsolete', filename, original);
      const root = make('p Host', original);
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
      if (!syntax) root.nodes.push(...parseAt(current, filename).nodes);
      const options = {sources};
      assert.throws(() => filter(root, {use: null}, options), {
        code: 'PUGNEUM:INVALID_FILTER_DESCRIPTOR',
      });
      assert.equal(filter.sources(root), original);
      assert.equal(Object.hasOwn(sources, filename), false);
      filter(
        root,
        {
          use: syntax
            ? {
                type: 'syntax',
                filter: () =>
                  parseAt(sources[filename] ?? current, filename).nodes,
              }
            : {type: 'text', filter: (input) => input},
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
      root.nodes.push(...publish(':import', filename, sources).nodes);
      const seen = [];
      filter(
        root,
        {
          import: {
            type: 'syntax',
            filter(input, attrs, {invocation}) {
              seen.push(invocation);
              if (!lazy) return [publish(source, filename, sources)];
              const file = load(parse(lex('include:text piece.txt')), {
                lex,
                parse,
                sources,
                resolve: () => filename,
                read: () => source,
              }).nodes[0].file;
              return [parseAt(file.str, filename)];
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
    let filename;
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
                filename = Object.getOwnPropertyNames(sources)[0];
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

test('a late syntax input stays independent of output from the current pass', () => {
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
      bring: {type: 'syntax', filter: () => [table]},
    };
    const sources = override === undefined ? undefined : {[filename]: override};
    assert.throws(
      () => filter(parseAt(':make\n:bring', 'host.pg'), filters, {sources}),
      {
        code: 'PUGNEUM:TABLE_WITHOUT_ROWS',
        filename,
        source: override ?? source,
        line: 2,
        column: 3,
      },
    );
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
    for (const mode of ['authored', 'collision', 'empty', 'transformed']) {
      const target = make('p Seed');
      const other = make('p Seed');
      const collision = mode === 'collision';
      const key = collision ? target.nodes[0].filename : 'host.pg';
      const current = mode === 'empty' ? '' : source + '\n//- updated';
      const sources = collision ? filter.sources(target) : {};
      sources[key] = source;
      filter.sources(other)[key] = source;
      const body = parseAt(source, key);
      const outer = body.nodes[0];
      const doc = collision ? {type: 'Block', nodes: [other, target]} : body;
      if (collision) target.nodes[0].nodes = body.nodes;
      const options = collision ? {} : {sources};
      const frames = [];
      const filters = {
        inner: {
          type: 'text',
          filter(input, attrs, context) {
            frames.push(context);
            sources[key] = current;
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
        body.nodes[0] = outer.block;
        filter(doc, filters, options);
        body.nodes[0] = outer;
      }
      filter(doc, filters, options);
      const [before, after] = frames;
      const filename = collision ? key + ' [fragment 2]' : key;
      assert.ok(Object.isFrozen(before.body));
      assert.deepEqual(before.body, {
        filename: key,
        source,
        line: 2,
        column: 3,
      });
      assert.deepEqual(after.invocation, {
        filename,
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
          : {filename, source: current, line: 2, column: 3},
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
    'retired',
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
    if (mode === 'retired') {
      // Rewriting a nested publisher as syntax leaves a Block with an
      // empty registry field. Its next publication belongs to this Block.
      doc = make('p Previous');
      Object.assign(doc, parseAt(':replace', 'host.pg').nodes[0]);
      delete doc.nodes;
      filter(
        {type: 'Block', nodes: [doc]},
        {
          replace: {type: 'syntax', filter: () => []},
        },
      );
    }
    doc.nodes = [outer.block];
    const firstAssembly = mode === 'first assembly' || mode === 'retired';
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
    else if (mode === 'frozen') assert.notEqual(filter.sources(doc), sources);
    else assert.equal(filter.sources(doc), sources);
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
      assert.equal(filter.sources(doc), sources);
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
  const origins =
    filter.sources(doc)[Symbol.for('pugneum.generatedSourceOrigins')];
  delete origins[key];
  const [outer] = parseAt(':outer:text\n  input', key).nodes;
  doc.nodes = outer.block.nodes;
  filter(doc, {});
  origins[key] = 'host.pg';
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

test('one callback sees the same publishers after descriptor resolution', () => {
  const link = require('pugneum-linker');
  const original = 'img(src=x)';
  const revised = 'p Revised';
  for (const known of [false, true]) {
    for (const timing of ['none', 'before', 'callback', 'descriptor']) {
      const left = make(original);
      const right = make(original);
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
      const edit = (phase) => {
        if (phase === timing) filter.sources(right)[key] = revised;
      };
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
      edit('before');
      filter(doc, {
        probe: {
          get type() {
            edit('descriptor');
            return 'text';
          },
          filter(...args) {
            edit('callback');
            return read(...args);
          },
        },
        again: {type: 'text', filter: read},
      });
      const name = key + ' [fragment 2]';
      const first = [key, key, original, key, original];
      const last =
        timing === 'none' ? first : [name, name, revised, name, revised];
      assert.deepEqual(
        frames,
        [timing === 'callback' ? first : last, last],
        timing,
      );
      const warnings = [];
      link.resolve(doc, {filename: 'host.pg', warnings});
      assert.deepEqual(
        warnings.map((w) => [w.filename, w.source]),
        [[key, original], last.slice(-2)],
        timing,
      );
    }
  }
});

test('option and descriptor getters can change a moved declaration’s publisher', () => {
  for (const include of [false, true]) {
    for (const timing of ['none', 'options', 'descriptor']) {
      const source = 'mixin local\n  p Original';
      const provider = make(source);
      const declaration = provider.nodes[0].nodes.pop();
      const key = declaration.filename;
      const copy = filter(parseAt(':publish', 'host.pg'), {
        publish: {type: 'syntax', filter: () => [Object.freeze(provider)]},
      }).nodes[0].nodes[0];
      declaration.block = parseAt(
        include ? 'include:probe file.txt' : ':probe\n  input',
        key,
      );
      const path = '/virtual/file.txt';
      if (include)
        Object.assign(declaration.block.nodes[0].file, {
          str: 'input',
          fullPath: path,
        });
      let fail = true;
      const edit = (phase) => {
        if (phase !== timing) return;
        filter.sources(copy)[key] = 'p Other';
        if (fail) throw Error('after changing the publisher');
      };
      let seen;
      const probe = {
        get type() {
          edit('descriptor');
          return 'text';
        },
        filter(input, attrs, {invocation, body}) {
          seen = [attrs.filename, invocation.source, body?.source];
          return input;
        },
      };
      const options = {
        get filename() {
          edit('options');
          return 'ignored.pg';
        },
      };
      const doc = {type: 'Block', nodes: [copy, declaration]};
      const run = () => filter(doc, {probe}, {filterOptions: {probe: options}});
      if (timing !== 'none') {
        assert.throws(run, {
          code:
            timing === 'options'
              ? 'PUGNEUM:INVALID_FILTER_OPTIONS'
              : 'PUGNEUM:INVALID_FILTER_DESCRIPTOR',
          filename: key,
          source: '',
        });
        assert.equal(seen, undefined);
        filter.sources(copy)[key] = source;
      }
      fail = false;
      run();
      const expected = timing === 'none' ? source : '';
      assert.deepEqual(
        seen,
        [include ? path : key, expected, include ? undefined : expected],
        timing,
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
  return {
    doc,
    node,
    key,
    source,
    edit(value = 'p Edited') {
      filter.sources(copy)[key] = value;
    },
  };
}

test('a thrown filter uses its invocation frame even after a publisher changes', () => {
  for (const include of [false, true]) {
    for (const mode of ['unchanged', 'invalid output', 'coded', 'throw']) {
      const {doc, key, source, edit} = movedProbe(include);
      const cause = Error('stop');
      if (mode === 'coded') cause.code = 'PUGNEUM:CUSTOM';
      let frame;
      const probe = {
        type: 'text',
        filter(input, attrs, {invocation}) {
          frame = invocation;
          if (mode !== 'unchanged') edit();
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
            assert.equal(error.source, '');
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
    for (const timing of [
      'none',
      'before',
      'reader',
      'warning',
      'restore',
      'callback',
    ]) {
      let doc, node, key, source, edit;
      if (mode === 'moved') {
        ({doc, node, key, source, edit} = movedProbe(false));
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
        edit = (value = 'p Edited') => {
          filter.sources(owner)[key] = value;
        };
      }
      node.block = parseAt(nested, 'host.pg');
      if (timing === 'before' || timing === 'restore') edit();
      let reads = 0;
      const sources = {
        get 'host.pg'() {
          reads++;
          if (timing === 'reader') edit();
          return nested;
        },
      };
      const warnings = [];
      warnings.push = function (warning) {
        if (timing === 'warning') edit();
        if (timing === 'restore') edit(source);
        return Array.prototype.push.call(this, warning);
      };
      const probe = {
        type: 'html',
        filter(input, attrs, {invocation, body}) {
          assert.equal(input, '<p>Body</p>');
          assert.equal(body.source, input);
          assert.equal(attrs.filename, invocation.filename);
          seen.push([mode, timing, invocation.filename, invocation.source]);
          if (timing === 'callback') edit();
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
      const changed = ['before', 'reader', 'warning'].includes(timing);
      const name = mode === 'shared' && changed ? key + ' [fragment 2]' : key;
      const current = mode === 'moved' ? '' : 'p Edited';
      expected.push([mode, timing, name, changed ? current : source]);
    }
  }
  assert.deepEqual(seen, expected);
});

test('include limits observe the publisher after descriptor and file reads', () => {
  for (const phase of ['none', 'before', 'descriptor', 'file']) {
    const {doc, node, key, source, edit} = movedProbe(true);
    let calls = 0;
    const probe = {
      get type() {
        if (phase === 'descriptor') edit();
        return 'text';
      },
      filter() {
        calls++;
        return '';
      },
    };
    if (phase === 'before') edit();
    if (phase === 'file')
      Object.defineProperty(node.file, 'str', {
        get() {
          edit();
          return 'input';
        },
      });
    assert.throws(
      () => filter(doc, {probe}, {compilationLimits: {filterDepth: 0}}),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        resource: 'filterDepth',
        filename: key,
        source: phase === 'none' ? source : '',
      },
      phase,
    );
    assert.equal(calls, 0);
  }
});

test('reporting an invalid filter type observes its final descriptor read', () => {
  for (const include of [false, true]) {
    const {doc, key, edit} = movedProbe(include);
    const probe = {
      type: {
        toString() {
          edit();
          return 'invalid';
        },
      },
      filter: () => assert.fail('unexpected callback'),
    };
    assert.throws(() => filter(doc, {probe}), {
      code: 'PUGNEUM:INVALID_FILTER_TYPE',
      filename: key,
      source: '',
    });
  }
});

test('a failing filter map getter is a located descriptor error', () => {
  for (const include of [false, true]) {
    for (const coded of [false, true]) {
      const {doc, key, edit} = movedProbe(include);
      const cause = Error('no descriptor');
      if (coded) cause.code = 'PUGNEUM:CUSTOM';
      let reads = 0;
      const filters = {
        get probe() {
          reads++;
          edit();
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
              source: '',
            },
      );
      assert.equal(reads, 1);
    }
  }
});

test('binary input indexing refreshes the publisher before a limit or callback', () => {
  for (const limited of [false, true]) {
    const {doc, node, key, edit} = movedProbe(true);
    node.file.raw = Buffer.alloc(1);
    const [other] = parseAt('include:probe other.txt', 'host.pg').nodes;
    Object.defineProperty(other.file, 'raw', {
      get() {
        edit();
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
      source: '',
    });
    if (limited) assert.equal(invocation, undefined);
    else assert.equal(invocation.source, '');
  }
});

test('an input getter can invalidate a publisher during validation or traversal', () => {
  const {createCompilationContext} = require('pugneum-error');
  // Stop at the body's Text during validation or the invocation on traversal.
  for (const remaining of [2, 8]) {
    const {doc, node, key, edit} = movedProbe(false);
    const compilationContext = createCompilationContext();
    let reads = 0;
    Object.defineProperty(node, 'name', {
      configurable: true,
      get() {
        reads++;
        edit();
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
      source: '',
      line: remaining === 2 ? 2 : 1,
      column: remaining === 2 ? 3 : 1,
    });
    assert.equal(reads, 1);
  }
});

test('syntax diagnostics refresh a publisher after reading the returned fields', () => {
  for (const mode of ['unchanged', 'invalid', 'throw', 'unsupported']) {
    const {doc, key, source, edit} = movedProbe(false);
    let reads = 0;
    const result = {
      get type() {
        reads++;
        if (mode !== 'unchanged') edit();
        if (mode === 'throw') throw Error('bad type');
        return mode === 'unsupported' ? 'YieldBlock' : 'Invalid';
      },
    };
    const probe = {type: 'syntax', filter: () => [result]};
    assert.throws(
      () => filter(doc, {probe}),
      {
        code:
          mode === 'unsupported'
            ? 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT'
            : 'PUGNEUM:INVALID_FILTER_OUTPUT',
        filename: key,
        source: mode === 'unchanged' ? source : '',
      },
      mode,
    );
    assert.equal(reads, 1);
  }
});

test('syntax field failures report arbitrary thrown values and allow retry', () => {
  const source = ':text\n  earlier\n:emit';
  const sources = {'host.pg': source};
  for (const [cause, detail] of [
    [Error('halt'), 'halt'],
    [null, 'null'],
    [undefined, 'undefined'],
    [42, '42'],
    [Symbol('halt'), 'Symbol(halt)'],
    [Object.create(null), '[unprintable thrown value]'],
  ]) {
    const doc = parseAt(source, 'host.pg');
    const [first, emit] = doc.nodes;
    let reads = 0;
    const result = {
      get type() {
        if (++reads === 1) throw cause;
        return 'Text';
      },
      val: 'ok',
    };
    const run = () =>
      filter(doc, {emit: {type: 'syntax', filter: () => [result]}}, {sources});
    assert.throws(
      run,
      {
        code: 'PUGNEUM:INVALID_FILTER_OUTPUT',
        msg: `Filter 'emit' (type syntax) returned invalid AST: ${detail}`,
        filename: 'host.pg',
        source,
        line: 3,
        column: 1,
      },
      detail,
    );
    assert.equal(reads, 1);
    assert.equal(first.type, 'Filter');
    assert.equal(emit.type, 'Filter');
    assert.equal(run(), doc);
    assert.equal(reads, 2);
    assert.equal(first.val, 'earlier');
    assert.equal(emit.nodes[0].val, 'ok');
  }
});

test('syntax diagnostics refresh after formatting a failed field', () => {
  for (const when of ['field', 'code', 'message', 'conversion']) {
    const {doc, node, key, edit} = movedProbe(false);
    const cause = {
      get code() {
        if (when === 'code') edit();
        throw Error('no code');
      },
      get message() {
        if (when === 'message') edit();
        throw Error('no message');
      },
      toString() {
        if (when === 'conversion') edit();
        return 'fallback';
      },
    };
    let reads = 0;
    const result = {
      get type() {
        if (++reads > 1) return 'Text';
        if (when === 'field') {
          edit();
          throw null;
        }
        throw cause;
      },
      val: 'ok',
    };
    const probe = {type: 'syntax', filter: () => [result]};
    const run = () => filter(doc, {probe});
    const detail = when === 'field' ? 'null' : 'fallback';
    assert.throws(
      run,
      {
        code: 'PUGNEUM:INVALID_FILTER_OUTPUT',
        msg: `Filter 'probe' (type syntax) returned invalid AST: ${detail}`,
        filename: key,
        source: '',
        line: 1,
        column: 1,
      },
      when,
    );
    assert.equal(reads, 1);
    assert.equal(node.type, 'Filter');
    assert.equal(run(), doc);
    assert.equal(reads, 2);
    assert.equal(node.nodes[0].val, 'ok');
  }
});

test('syntax validation and acceptance limits agree after a provider runs', () => {
  const {createCompilationContext} = require('pugneum-error');
  // Stop on the collection entry, its child, then accepting the whole tree.
  for (const remaining of [0, 1, 2]) {
    const {doc, key, edit} = movedProbe(false);
    const compilationContext = createCompilationContext();
    const result = {
      get type() {
        edit();
        compilationContext.charge(
          'astNodes',
          compilationContext.remaining('astNodes') - remaining,
        );
        return 'Block';
      },
      filename: key,
      line: 1,
      column: 1,
      nodes: [
        {type: 'Text', val: 'content', filename: key, line: 2, column: 4},
      ],
    };
    const probe = {type: 'syntax', filter: () => [result]};
    assert.throws(() => filter(doc, {probe}, {compilationContext}), {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      resource: 'astNodes',
      filename: key,
      source: '',
      line: remaining === 1 ? 2 : 1,
      column: remaining === 1 ? 4 : 1,
    });
  }
});

test('forwarded bodies follow the live output map before root publication', () => {
  const source = ':outer:middle:inner\n  input';
  const sources = {};
  const seen = [];
  const pass = {
    type: 'text',
    filter(input, attrs, {invocation, body}) {
      seen.push([invocation, body]);
      sources[attrs.filename] += '\n//- updated';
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
  for (const [index, [invocation, body]] of seen.entries()) {
    const current = source + '\n//- updated'.repeat(index);
    assert.equal(invocation.source, current);
    assert.deepEqual(body, {
      filename: doc.nodes[0].filename,
      line: 2,
      column: 3,
      source: current,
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

test('entry-file mixin usage does not read irrelevant source origins', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const pg = require('../');
  const filename = 'guide.pg';
  for (const stage of ['facade', 'renderer', 'linker']) {
    for (const used of [false, true]) {
      for (const kind of ['table', 'entry', 'changing']) {
        const source =
          'mixin unused\n  span x\n' + (used ? '+unused\n' : '') + 'p Page';
        const sources = {[filename]: source};
        const key = Symbol.for('pugneum.generatedSourceOrigins');
        let reads = 0;
        const origin = () => {
          reads++;
          if (kind !== 'changing') throw Error('irrelevant source origin');
          return 'origin-' + reads + '.pg';
        };
        if (kind === 'table')
          Object.defineProperty(sources, key, {get: origin});
        else sources[key] = Object.defineProperty({}, filename, {get: origin});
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
    for (const syntax of [false, true]) {
      const generated = make(source);
      const declaration = generated.nodes[0].nodes.pop();
      declaration.block = parseAt(
        declaration.block.nodes[0].val,
        declaration.filename,
      );
      const nodes = before
        ? [declaration, generated]
        : [generated, declaration];
      const doc = parseAt((syntax ? ':bring\n' : '') + '+local', 'host.pg');
      if (!syntax) doc.nodes.unshift(...nodes);
      doc.nodes.unshift(make('p Other'));
      const seen = [];
      filter(doc, {
        bring: {type: 'syntax', filter: () => nodes},
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push([attrs.filename, invocation.source]);
            return invocation.source ? 'found' : 'missing';
          },
        },
      });
      assert.deepEqual(seen, [
        [declaration.filename + ' [fragment 2]', source],
      ]);
      assert.equal(render(doc), '<p>Other</p>found');
    }
  }
});

test('a syntax publisher activates waiting declarations before their callbacks', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const source = 'mixin local\n  :verbatim\n    :probe\n      hello';
  for (const frozen of [false, true]) {
    for (const placement of ['sibling', 'nested', 'missing']) {
      const provider = make(source);
      const declaration = provider.nodes[0].nodes.pop();
      const filename = declaration.filename;
      declaration.block = parseAt(declaration.block.nodes[0].val, filename);
      const doc = parseAt(':publish\n+local', 'host.pg');
      // Force source allocation before the matching publisher arrives.
      const other = filter(parseAt(':other', 'other.pg'), {
        other: {type: 'pugneum', filter: () => ''},
      });
      doc.nodes.unshift(other);
      const nested = placement === 'nested';
      const destination = nested ? make('') : declaration;
      if (nested) destination.nodes.push(declaration);
      doc.nodes.splice(2, 0, destination);
      const seen = [];
      filter(doc, {
        publish: {
          type: 'syntax',
          filter: () =>
            placement === 'missing'
              ? []
              : [frozen ? Object.freeze(provider) : provider],
        },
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

test('a lookup before publication leaves a temporary filename claim', () => {
  const source = 'mixin local\n  p Original';
  const provider = make(source);
  const declaration = provider.nodes[0].nodes.pop();
  const filename = declaration.filename;
  declaration.block = parseAt(':first\n:publish\n:last', filename);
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
  filter(doc, {
    first: probe,
    publish: {type: 'syntax', filter: () => [provider]},
    last: probe,
  });
  assert.deepEqual(seen, [
    [filename, ''],
    [filename, source],
  ]);
});

test('publisher activation respects the local source of returned syntax', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  for (const when of ['before', 'inside', 'after']) {
    for (const frozen of [false, true]) {
      const doc = make('p Sibling');
      const provider = filter(parseAt(':make\n:other', 'host.pg'), {
        make: {type: 'pugneum', filter: () => 'p Other'},
        other: {type: 'pugneum', filter: () => 'mixin local\n  p Declaration'},
      });
      const declaration = provider.nodes[1].nodes.pop();
      const filename = provider.nodes[0].filename;
      declaration.block = parseAt(':bring', 'host.pg');
      if (when === 'before') doc.nodes.push(provider);
      doc.nodes.push(declaration, ...parseAt('+local', 'host.pg').nodes);
      if (when === 'after')
        doc.nodes.push(...parseAt(':publish', 'host.pg').nodes);
      const seen = [];
      filter(doc, {
        bring: {
          type: 'syntax',
          filter() {
            const result = parseAt(
              (when === 'inside' ? ':publish\n' : '') + ':probe\nbr bad',
              filename,
            );
            return frozen ? [Object.freeze(result)] : result.nodes;
          },
        },
        publish: {type: 'syntax', filter: () => [provider]},
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push([attrs.filename, invocation.source]);
            return 'ok';
          },
        },
      });
      assert.deepEqual(seen, [[filename, '']]);
      for (const tree of [doc, link.resolve(doc)])
        assert.throws(() => render(tree), {
          code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
          filename,
          source: '',
        });
    }
  }
});

test('a moved declaration keeps reparsed filter output in its own source scope', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  for (const when of ['before', 'absent', 'inside', 'after']) {
    const provider = make('mixin local\n  p Local');
    const declaration = provider.nodes[0].nodes.pop();
    declaration.block = parseAt(':more', declaration.filename);
    const doc = parseAt('+local', 'host.pg');
    doc.nodes.unshift(declaration);
    if (when === 'before') doc.nodes.unshift(provider);
    if (when === 'after')
      doc.nodes.push(...parseAt(':publish', 'host.pg').nodes);
    const source = (when === 'inside' ? ':publish\n' : '') + ':probe\nbr bad';
    const seen = [];
    filter(doc, {
      more: {type: 'pugneum', filter: () => source},
      publish: {type: 'syntax', filter: () => [provider]},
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
        const doc = parseAt(
          exposure === 'retained' ? ':publish' : ':text:publish',
          'host.pg',
        );
        if (exposure === 'both')
          doc.nodes.push(make('', filter.sources(provider)));
        const filters = {
          publish: {
            type: 'syntax',
            filter: () => [frozen ? Object.freeze(provider) : provider],
          },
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

test('serialized syntax releases authored filenames while surviving claims still displace overrides', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  for (const split of [true, false]) {
    for (const mode of ['unrelated', 'retained', 'scalar', 'removed']) {
      for (const override of ['p Override', '']) {
        const target = make('p Target');
        const child = target.nodes[0];
        const key = child.filename;
        const doc = parseAt(':text:publish', 'host.pg');
        doc.nodes.push(target);
        const temporary = filter(parseAt(':other', 'host.pg'), {
          other: {type: 'pugneum', filter: () => 'p Temporary'},
        });
        temporary.nodes = parseAt(
          'p Removed',
          mode === 'unrelated' ? 'other.pg' : key,
        ).nodes;
        if (mode === 'retained') doc.nodes.push(parseAt('', key));
        if (mode === 'scalar') {
          const saved = parseAt(':text\n  Scalar', 'holder.pg');
          saved.nodes[0].block.nodes[0].filename = key;
          doc.nodes.push(filter(saved, {}));
        }
        const options = {sources: {[key]: override}};
        const filters = {
          publish: {type: 'syntax', filter: () => [temporary]},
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

test('a source changing between authored and generated updates live filename claims', () => {
  const render = require('pugneum-renderer');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin local\n  p Local';
  for (const generated of [true, false]) {
    const first = make('p Other');
    const second = make(source);
    const filename = second.nodes[0].filename;
    const registry = filter.sources(first);
    const definition = second.nodes[0].nodes[0];
    definition.block = parseAt(':probe', filename);
    const doc = parseAt(':edit', 'host.pg');
    doc.nodes.unshift(first);
    doc.nodes.push(second);
    if (generated) delete registry[origins][filename];
    const seen = [];
    filter(doc, {
      edit: {
        type: 'text',
        filter() {
          if (generated) registry[origins][filename] = 'host.pg';
          else delete registry[origins][filename];
          return '';
        },
      },
      probe: {
        type: 'text',
        filter(_, attrs, {invocation}) {
          seen.push([invocation.filename, invocation.source]);
          return '';
        },
      },
    });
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

test('direct edits to a shared origin change its reservation before the next allocation', () => {
  const key = '<filter end output #2 from host.pg:2:1>';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const claimed of [true, false]) {
    const sources = {};
    const earlier = filter(
      parseAt(':other', claimed ? 'other.pg' : key),
      {other: {type: 'pugneum', filter: () => 'p Other'}},
      {sources},
    );
    const name = earlier.nodes[0].filename;
    const doc = filter(
      parseAt(':middle\n:end', 'host.pg'),
      {
        middle: {type: 'pugneum', filter: () => 'p Middle'},
        end: {
          type: 'pugneum',
          filter() {
            sources[origins][name] = claimed ? key : 'other.pg';
            return 'p End';
          },
        },
      },
      {sources},
    );
    assert.equal(
      doc.nodes[1].filename,
      claimed ? '<filter end output #3 from host.pg:2:1>' : key,
    );
  }
});

test('editing an origin through a generated declaration changes the next name and entry warnings', () => {
  const link = require('pugneum-linker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const filename = '<filter end output #4 from host.pg:4:1>';
  for (const supplied of [false, true]) {
    for (const replace of ['neither', 'registry', 'origins']) {
      for (const claimed of [true, false]) {
        const sources = supplied ? {} : undefined;
        const doc = parseAt(':start\n:more\n:middle\n:end', 'host.pg');
        const [start, , middle, end] = doc.nodes;
        filter(
          doc,
          {
            start: {type: 'pugneum', filter: () => 'mixin start\n  p First'},
            more: {
              type: 'pugneum',
              filter() {
                const map = filter.sources(start.nodes[0]);
                if (!claimed) map[origins][start.filename] = filename;
                if (replace === 'registry') Object.preventExtensions(map);
                if (replace === 'origins')
                  Object.preventExtensions(map[origins]);
                return 'p More';
              },
            },
            middle: {type: 'pugneum', filter: () => 'mixin middle\n  p Middle'},
            end: {
              type: 'pugneum',
              filter() {
                const map = filter.sources(middle.nodes[0]);
                map[origins][start.filename] = claimed ? filename : 'host.pg';
                return 'p End';
              },
            },
          },
          {sources},
        );
        const warnings = [];
        link.resolve(doc, {filename, warnings});
        const expected = claimed ? [start] : [start, middle];
        assert.equal(
          end.filename,
          claimed ? filename.replace('#4', '#5') : filename,
        );
        assert.deepEqual(
          warnings.map((w) => [w.code, w.filename]),
          expected.map((node) => ['PUGNEUM:UNUSED_MIXIN', node.filename]),
        );
      }
    }
  }
});

test('a source map saved from a consumed Block still accepts edits to origin reservations', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const filename = '<filter end output #3 from host.pg:3:1>';
  for (const claimed of [true, false]) {
    const temporary = make('p Other');
    const [start] = parseAt(':start', 'host.pg').nodes;
    temporary.nodes.push(start);
    let saved;
    const doc = filter(parseAt(':outer:bring\n:middle\n:end', 'host.pg'), {
      bring: {type: 'syntax', filter: () => [temporary]},
      start: {type: 'pugneum', filter: () => 'p First'},
      outer: {
        type: 'text',
        filter(text) {
          saved = filter.sources(start);
          if (!claimed) saved[origins][start.filename] = filename;
          Object.defineProperty(saved[origins], 'unused', {
            get: () => assert.fail('read unused origin'),
          });
          return text;
        },
      },
      middle: {type: 'pugneum', filter: () => 'p Middle'},
      end: {
        type: 'pugneum',
        filter() {
          saved[origins][start.filename] = claimed ? filename : 'host.pg';
          return 'p End';
        },
      },
    });
    assert.equal(filter.sources(doc), saved);
    assert.equal(
      doc.nodes[2].filename,
      claimed ? filename.replace('#3', '#4') : filename,
    );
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
    const doc = filter(parseAt(':text:bring\n:end', 'host.pg'), {
      bring: {type: 'syntax', filter: () => [temporary]},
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

test('owning immutable syntax keeps references to an existing publisher', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const local = 'mixin local\n  p Local';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const before of [true, false]) {
    const provider = make(local);
    const registry = filter.sources(provider);
    const decl = provider.nodes[0].nodes.pop();
    decl.metadata = {registry, origins: registry[origins]};
    const doc = parseAt(':bring', 'host.pg');
    doc.nodes.splice(before ? 0 : 1, 0, provider);
    filter(doc, {
      bring: {type: 'syntax', filter: () => [Object.freeze(decl)]},
    });
    const owned = doc.nodes[before ? 1 : 0].nodes[0];
    assert.notEqual(owned, decl);
    assert.equal(filter.sources(owned), registry);
    assert.equal(owned.metadata.registry, registry);
    assert.equal(owned.metadata.origins, registry[origins]);
    for (const active of [true, false]) {
      if (!active) delete provider[Symbol.for('pugneum.sourceRegistry')];
      for (const stage of [render, link.resolve]) {
        const warnings = [];
        stage(doc, {filename: 'host.pg', warnings});
        assert.deepEqual(
          warnings.map((w) => [w.code, w.source]),
          active ? [['PUGNEUM:UNUSED_MIXIN', local]] : [],
        );
      }
    }
  }
});

// The declarations start with one registry. Only the first rejoins its
// publisher, so the second declaration's private data needs a different copy.
function copyScopedBodies(stage, prepare) {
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

  let pair;
  if (stage === 'assembly') {
    doc.nodes.push(first, second);
    pair = link.assemble(doc).nodes.slice(2);
  } else {
    const [reuse] = parseAt(':reuse', 'host.pg').nodes;
    doc.nodes.push(reuse);
    filter(doc, {reuse: {type: 'syntax', filter: () => [first, second]}});
    pair = reuse.nodes;
  }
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

for (const stage of ['assembly', 'syntax']) {
  test(stage + ' ignores a shadowed child list when scoping metadata', () => {
    const prototype = {};
    const [active] = copyScopedBodies(stage, (first, _, meta) => {
      prototype.nodes = Object.assign([], {meta});
      Object.setPrototypeOf(first, prototype);
    });
    assert.equal(Object.getPrototypeOf(active), prototype);
  });

  for (const edit of ['appends an attribute', 'replaces an inherited list']) {
    test(stage + ' keeps accepted aliases when a getter ' + edit, () => {
      let reads = 0;
      const prototype = {};
      const [active] = copyScopedBodies(stage, (first, second, meta) => {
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

  test(stage + ' scopes records derived from an accepted block', () => {
    for (const inherited of [false, true]) {
      let reads = 0;
      const [active] = copyScopedBodies(stage, (first, second, meta) => {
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

  test(stage + ' scopes records derived from accepted attribute arrays', () => {
    for (const edit of ['unchanged', 'append', 'replace', 'truncate']) {
      let reads = 0;
      const [active, waiting] = copyScopedBodies(
        stage,
        (first, second, meta) => {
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
        },
      );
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

  test(
    stage + ' scopes inherited aliases by the visible keys on each record',
    () => {
      const key = Symbol('registry');
      const [active, waiting] = copyScopedBodies(
        stage,
        (first, second, meta) => {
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
        },
      );
      assert.equal(
        Object.getPrototypeOf(active),
        Object.getPrototypeOf(waiting),
      );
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
    },
  );

  test(stage + ' skips numeric prototype properties on typed arrays', () => {
    const [active, waiting] = copyScopedBodies(stage, (first, second, meta) => {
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

  test(stage + ' scopes aliases through typed array ancestors', () => {
    for (const direct of [true, false]) {
      const [active, waiting] = copyScopedBodies(
        stage,
        (first, second, meta) => {
          const parent = Object.create(Uint8Array.prototype, {
            1: {value: meta},
            '-0': {value: meta},
            '01': {value: second.nodes.common},
          });
          const bytes = Object.setPrototypeOf(new Uint8Array([7]), parent);
          const near = Object.create(bytes, {1: {value: second.nodes.common}});
          first.record = Object.create(direct ? bytes : near);
        },
      );
      assert.equal(active.record[0], 7);
      assert.equal(active.record[1], direct ? undefined : waiting.nodes.common);
      assert.equal(active.record['-0'], undefined);
      assert.equal(active.record['01'], waiting.nodes.common);
    }
  });

  test(stage + ' preserves a prototype also held as application data', () => {
    for (const direct of [true, false]) {
      const [active, waiting] = copyScopedBodies(
        stage,
        (first, second, meta) => {
          const alias = Object.freeze({registry: meta.registry});
          const prototype = Object.freeze({alias, registry: meta.registry});
          Object.setPrototypeOf(
            first,
            direct ? prototype : Object.create(prototype),
          );
          second.nodes.prototype = prototype;
        },
      );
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
}

test('owned syntax aliases follow publication of the final source and origin tables', () => {
  const local = 'mixin local\n  p Local';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const mode of ['frozen', 'overlay', 'unchanged']) {
    for (const split of [false, true]) {
      const root = make(local);
      const original = filter.sources(root);
      const declaration = root.nodes[0].nodes.pop();
      const name = declaration.filename;
      const metadata = Object.freeze({
        declaration,
        registry: original,
        origins: original[origins],
        index: new Map([[original, original[origins]]]),
      });
      declaration.metadata = metadata;
      declaration.alias = original;
      if (mode !== 'overlay') Object.freeze(original);
      const options = mode === 'overlay' ? {sources: {}} : {};
      const filters = {
        bring: {
          type: 'syntax',
          filter: () => [
            Object.freeze(declaration),
            ...parseAt('p Independent', name).nodes,
          ],
        },
        more: {type: 'pugneum', filter: () => 'p more'},
      };
      root.nodes.push(...parseAt(':bring', 'host.pg').nodes);
      if (split) filter(root, filters, options);
      if (mode !== 'unchanged')
        root.nodes.push(...parseAt(':more', 'host.pg').nodes);
      filter(root, filters, options);
      const owned = root.nodes[1].nodes[0];
      const registry = filter.sources(root);
      const data = owned.metadata;
      assert.notEqual(data, metadata);
      assert.equal(data.declaration, owned);
      assert.equal(filter.sources(owned), registry);
      assert.equal(owned.alias, registry);
      assert.equal(data.registry, registry);
      assert.equal(data.origins, registry[origins]);
      assert.equal(data.index.get(registry), data.origins);
      assert.ok(Object.isFrozen(data));
      assert.equal(
        Object.getOwnPropertyDescriptor(owned, 'alias').writable,
        false,
      );
      assert.equal(data.registry[owned.filename], local);
      if (mode !== 'unchanged') {
        assert.notEqual(registry, original);
        assert.notEqual(owned.filename, name);
        const output = root.nodes[2].filename;
        assert.equal(data.registry[output], 'p more');
        assert.equal(data.origins[output], 'host.pg');
      } else assert.equal(registry, original);
      assert.equal(declaration.alias, original);
      assert.equal(filter.sources(declaration), original);
      assert.deepEqual({...original}, {[name]: local});
    }
  }
});

test('owned syntax keeps registry aliases after replacing a child list, moving a declaration or cloning the tree', () => {
  const walk = require('pugneum-walker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin local\n  p Local';
  for (const edit of ['unchanged', 'slice', 'move', 'replace', 'clone']) {
    let root = make(source);
    const original = Object.freeze(filter.sources(root));
    const declaration = root.nodes[0].nodes.pop();
    declaration.data = Object.freeze({
      self: declaration,
      registry: original,
      origins: original[origins],
      providers: new Map([[original, original[origins]]]),
    });
    root.nodes.push(...parseAt(':bring', 'host.pg').nodes);
    filter(root, {
      bring: {type: 'syntax', filter: () => [Object.freeze(declaration)]},
    });
    if (edit === 'clone') root = walk(root, null, {clone: true});
    if (edit === 'replace')
      walk(root, (node, replace) => {
        if (node === root.nodes[1])
          replace.final({...node, nodes: node.nodes.slice()});
      });
    const block = root.nodes[1];
    if (edit === 'slice') block.nodes = block.nodes.slice();
    if (edit === 'move') root.nodes[0].nodes.push(block.nodes.pop());
    const destination = edit === 'move' ? root.nodes[0] : block;
    const before = destination.nodes[0];
    const previous = filter.sources(root);
    const more = parseAt(':more', 'host.pg').nodes[0];
    root.nodes.push(more);
    filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
    const owned = destination.nodes[0];
    const current = filter.sources(root);
    assert.notEqual(current, previous);
    assert.equal(filter.sources(owned), current);
    assert.equal(owned.data.self, owned);
    assert.ok(Object.isFrozen(owned.data));
    assert.equal(owned.data.registry, current, edit);
    assert.equal(owned.data.origins, current[origins]);
    assert.equal(owned.data.providers.get(current), current[origins]);
    assert.equal(owned.data.registry[more.filename], 'p More');
    assert.equal(before.data.registry, previous);
    assert.equal(filter.sources(before), previous);
    assert.equal(declaration.data.registry, original);
    assert.equal(declaration.data.self, declaration);
    assert.deepEqual({...original}, {[declaration.filename]: source});
  }
});

test('a separately owned declaration projects aliases only through a matching publisher', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const edited of [true, false]) {
    const root = make('mixin local\n  p Local');
    const original = filter.sources(root);
    const declaration = root.nodes[0].nodes.pop();
    declaration.data = Object.freeze({
      registry: original,
      origins: original[origins],
    });
    const part = filter(parseAt(':bring', 'host.pg'), {
      bring: {type: 'syntax', filter: () => [Object.freeze(declaration)]},
    });
    const before = part.nodes[0].nodes[0];
    const copy = filter.sources(before);
    assert.notEqual(copy, original);
    if (edited) copy[declaration.filename] = 'p Other';
    root.nodes.push(part, ...parseAt(':more', 'host.pg').nodes);
    filter(
      root,
      {more: {type: 'pugneum', filter: () => 'p More'}},
      {sources: {}},
    );
    const owned = part.nodes[0].nodes[0];
    const expected = edited ? copy : filter.sources(root);
    assert.equal(filter.sources(owned), expected);
    assert.equal(owned.data.registry, expected);
    assert.equal(owned.data.origins, expected[origins]);
    assert.equal(before.data.registry, copy);
    assert.equal(declaration.data.registry, original);
  }
});

test('final validation decides which declarations follow source publication', () => {
  const link = require('pugneum-linker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin card\n  img(src=x)';
  for (const replace of ['registry', 'origins', 'neither']) {
    for (const field of ['source', 'origin']) {
      for (const edit of ['revoke', 'restore', 'unchanged', 'cancel']) {
        const root = make(source);
        const registry = filter.sources(root);
        const card = root.nodes[0].nodes.pop();
        const key = card.filename;
        card.data = Object.freeze({card, registry, origins: registry[origins]});
        const [part] = filter(parseAt(':bring', 'host.pg'), {
          bring: {type: 'syntax', filter: () => [Object.freeze(card)]},
        }).nodes;
        const [before] = part.nodes;
        const copy = filter.sources(before);
        const entries = field === 'source' ? copy : copy[origins];
        const original = entries[key];
        if (edit === 'restore') entries[key] = 'other';
        if (replace === 'origins') {
          // The enclosing output can still identify its local registration
          // after a new source has been added to the same writable map.
          Object.freeze(registry[origins]);
          root.nodes[0].nodes.push(part);
        } else {
          Object.freeze(registry);
          root.nodes = [part];
          // An authored use in a different publisher forces a rename.
          if (replace === 'registry')
            root.nodes.push(
              filter(parseAt(':other', key), {
                other: {type: 'pugneum', filter: () => ''},
              }),
            );
        }
        const [more, call] = parseAt(':more\n+card', 'host.pg').nodes;
        // These records precede :more. Only final validation visits them
        // after the invocation has been rewritten during filtering.
        function change(value) {
          return {
            type: 'Text',
            val: '',
            get filename() {
              if (more.type !== 'Filter') entries[key] = value;
              return 'host.pg';
            },
          };
        }
        if (edit !== 'unchanged')
          root.nodes.push(change(edit === 'restore' ? original : 'other'));
        if (edit === 'cancel') root.nodes.push(change(original));
        root.nodes.push(more, call);
        filter(root, {
          more: {
            type: replace === 'neither' ? 'html' : 'pugneum',
            filter: () => 'p More',
          },
        });
        const [after] = part.nodes;
        const published = filter.sources(root);
        const match = edit !== 'revoke';
        const expected = match && replace !== 'neither' ? published : copy;
        const filename =
          match && replace === 'registry' ? key + ' [fragment 2]' : key;
        assert.equal(published === registry, replace !== 'registry');
        assert.equal(filter.sources(after), expected, replace + ' ' + edit);
        assert.equal(after.data.card, after);
        assert.equal(after.data.registry, expected);
        assert.equal(after.data.origins, expected[origins]);
        assert.equal(after.filename, filename);
        assert.equal(filter.sources(before), copy);
        const warnings = [];
        link.resolve(root, {warnings});
        assert.deepEqual(
          warnings.map((w) => [w.filename, w.source]),
          [[filename, match ? source : '']],
        );
      }
    }
  }
});

test('final validation compares a restored source with the table left by the callback', () => {
  const walk = require('pugneum-walker');
  const link = require('pugneum-linker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin card\n  img(src=x)';
  for (const restore of [true, false]) {
    const root = make(source);
    const [card] = walk(root.nodes.pop(), null, {clone: true}).nodes;
    const key = card.filename;
    const registry = filter.sources(card);
    const table = registry[origins];
    const other = {[key]: 'other.pg'};
    const setTable = (value) =>
      Object.defineProperty(registry, origins, {value});
    setTable(restore ? other : table);
    // A source mismatch can short-circuit comparison of the origin tables.
    registry[key] = 'other';
    Object.freeze(filter.sources(root));
    const [more, call] = parseAt(':more\n+card', 'host.pg').nodes;
    Object.defineProperty(card.block.nodes[0], 'filename', {
      get() {
        if (more.type === 'Block') {
          registry[key] = source;
          setTable(restore ? other : table);
        }
        return key;
      },
    });
    root.nodes.push(card, more, call);
    filter(root, {
      more: {
        type: 'pugneum',
        filter() {
          setTable(restore ? table : other);
          return 'p More';
        },
      },
    });
    assert.equal(
      filter.sources(card),
      restore ? filter.sources(root) : registry,
    );
    const warnings = [];
    link.resolve(root, {warnings});
    assert.deepEqual(
      warnings.map((w) => w.source),
      [restore ? source : ''],
    );
  }
});

test('a delayed origin read can revoke its own source match', () => {
  const walk = require('pugneum-walker');
  const link = require('pugneum-linker');
  const {preparePhysicalSources} = require('pugneum-error/source-registry');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin card\n  img(src=x)';
  for (const local of [false, true]) {
    for (const edit of ['coordinate', 'same', 'source', 'physical']) {
      const root = make(source);
      const [block] = root.nodes;
      const [card] = walk(block, null, {clone: true}).nodes;
      const key = card.filename;
      const copy = filter.sources(card);
      const table = copy[origins];
      copy[key] = 'pending';
      if (local) {
        block.nodes = [card];
        // Whole maps differ, but this Block can still prove its own key.
        copy.other = 'extra';
      } else root.nodes = [card];
      Object.freeze(filter.sources(root));
      const [more, call] = parseAt(':more\n+card', 'host.pg').nodes;
      root.nodes.push(
        {
          type: 'Text',
          val: '',
          get filename() {
            // Restore once during final validation, never again in the linker.
            if (more.type === 'Block' && copy[key] === 'pending')
              copy[key] = edit === 'coordinate' ? 'edited' : source;
            return 'host.pg';
          },
        },
        more,
        call,
      );
      const reads = [];
      filter(root, {
        more: {
          type: 'pugneum',
          filter() {
            Object.defineProperty(copy, origins, {
              get() {
                reads.push(more.type);
                if (edit === 'source') copy[key] = 'edited';
                if (edit === 'physical') preparePhysicalSources(copy).add(key);
                return table;
              },
            });
            return 'p More';
          },
        },
      });
      assert.deepEqual(reads, edit === 'coordinate' ? [] : ['Block']);
      const match = edit === 'same';
      assert.equal(filter.sources(card), match ? filter.sources(root) : copy);
      Object.defineProperty(copy, origins, {value: table});
      const warnings = [];
      link.resolve(root, {warnings});
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        [['PUGNEUM:IMG_WITHOUT_ALT', key, match ? source : '']],
      );
    }
  }
});

test('a later origin read can revoke or restore an earlier declaration', () => {
  const walk = require('pugneum-walker');
  const link = require('pugneum-linker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const first = 'mixin a\n  img(src=a)';
  const second = 'mixin b\n  img(src=b)';
  for (const local of ['neither', 'first', 'second']) {
    for (const field of ['source', 'origin', 'unrelated']) {
      for (const restore of [false, true]) {
        const root = filter(parseAt(':one\n:two', 'host.pg'), {
          one: {type: 'pugneum', filter: () => first},
          two: {type: 'pugneum', filter: () => second},
        });
        const [one, two] = root.nodes;
        const [a] = walk(one, null, {clone: true}).nodes;
        const [b] = walk(two, null, {clone: true}).nodes;
        const live = Object.freeze(filter.sources(root));
        const copy = filter.sources(a);
        const later = filter.sources(b);
        const table = later[origins];
        const entries = field === 'origin' ? copy[origins] : copy;
        const key = field === 'unrelated' ? b.filename : a.filename;
        const initial = entries[key];
        if (restore) entries[key] = 'edited';
        if (local === 'first') copy.extra = 'extra';
        if (local === 'second') {
          later.extra = 'extra';
          delete live[origins][b.filename];
        } else later[b.filename] = 'pending';
        one.nodes = [a];
        two.nodes = [b];
        root.nodes = [
          local === 'first' ? one : a,
          local === 'second' ? two : b,
        ];
        const [more, ...calls] = parseAt(':more\n+a\n+b', 'host.pg').nodes;
        root.nodes.push(
          {
            type: 'Text',
            val: '',
            get filename() {
              if (more.type === 'Block') {
                if (local === 'second') live[origins][b.filename] = 'host.pg';
                else later[b.filename] = second;
              }
              return 'host.pg';
            },
          },
          more,
          ...calls,
        );
        let reads = 0;
        filter(root, {
          more: {
            type: 'pugneum',
            filter() {
              Object.defineProperty(later, origins, {
                get() {
                  assert.equal(more.type, 'Block');
                  reads++;
                  entries[key] = restore ? initial : 'edited';
                  return table;
                },
              });
              return 'p More';
            },
          },
        });
        assert.equal(reads, 1);
        const match = restore || (local === 'first' && field === 'unrelated');
        assert.equal(filter.sources(a), match ? filter.sources(root) : copy);
        assert.equal(filter.sources(b), filter.sources(root));
        Object.defineProperty(later, origins, {value: table});
        const warnings = [];
        link.resolve(root, {warnings});
        assert.deepEqual(
          warnings.map((w) => w.source),
          [match ? first : '', second],
        );
      }
    }
  }
});

test('syntax admission revisits earlier matches after reading a different publisher', () => {
  const walk = require('pugneum-walker');
  const link = require('pugneum-linker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const first = 'mixin a\n  img(src=a)';
  const second = 'mixin b\n  img(src=b)';
  for (const delayed of [false, true]) {
    for (const restore of [false, true]) {
      const one = make(first);
      const two = make(second);
      const [a] = walk(one.nodes.pop(), null, {clone: true}).nodes;
      const [b] = walk(two.nodes.pop(), null, {clone: true}).nodes;
      const copy = filter.sources(a);
      const other = filter.sources(two);
      const table = other[origins];
      if (restore) copy[a.filename] = 'edited';
      const edit = () => {
        copy[a.filename] = restore ? first : 'edited';
      };
      const root = parseAt(':bring\n+a\n+b', 'host.pg');
      const [bring] = root.nodes;
      root.nodes.unshift(one, two);
      let reads = 0;
      filter(root, {
        bring: {
          type: 'syntax',
          filter() {
            if (!delayed) edit();
            Object.defineProperty(other, origins, {
              get() {
                reads++;
                if (delayed) edit();
                return table;
              },
            });
            return [Object.freeze(a), Object.freeze(b)];
          },
        },
      });
      assert.equal(reads, 1);
      const [owned, next] = bring.nodes;
      assert.equal(filter.sources(owned) === filter.sources(one), restore);
      assert.equal(filter.sources(next), other);
      Object.defineProperty(other, origins, {value: table});
      const warnings = [];
      link.resolve(root, {warnings});
      assert.deepEqual(
        warnings.map((w) => w.source),
        [restore ? first : '', second],
      );
    }
  }
});

test('syntax limits and successful admission inherit the same live coordinates', () => {
  const {createCompilationContext} = require('pugneum-error');
  const walk = require('pugneum-walker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin a\n  p A';
  for (const restore of [false, true]) {
    const root = make(source);
    const other = make('mixin b\n  p B');
    const [a] = walk(root.nodes.pop(), null, {clone: true}).nodes;
    const [b] = walk(other.nodes.pop(), null, {clone: true}).nodes;
    const copy = filter.sources(a);
    const live = filter.sources(other);
    const table = live[origins];
    const key = a.filename;
    const [bring] = parseAt(':bring', key).nodes;
    root.nodes.push(other, bring);
    const compilationContext = createCompilationContext();
    let limited = true;
    a.block.nodes = [
      b,
      {
        get type() {
          // Charge the list of this unlocated Block after both references.
          if (limited)
            compilationContext.charge(
              'astNodes',
              compilationContext.remaining('astNodes'),
            );
          return 'Block';
        },
        nodes: [{type: 'Text', val: 'body'}],
      },
    ];
    let reads = 0;
    const filters = {
      bring: {
        type: 'syntax',
        filter() {
          copy[key] = restore ? 'edited' : source;
          Object.defineProperty(live, origins, {
            get() {
              reads++;
              copy[key] = restore ? source : 'edited';
              return table;
            },
          });
          return [a];
        },
      },
    };
    const expected = restore ? [key, 1, 1] : [undefined, undefined, undefined];
    const coordinates = (node) => [node.filename, node.line, node.column];
    assert.throws(
      () => filter(root, filters, {compilationContext}),
      (err) => {
        assert.equal(err.code, 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED');
        assert.deepEqual(coordinates(err), expected);
        assert.equal(err.source, restore ? source : '');
        return true;
      },
    );
    assert.equal(reads, 1);
    assert.equal(bring.type, 'Filter');
    Object.defineProperty(live, origins, {value: table});
    limited = false;
    filter(root, filters);
    assert.equal(reads, 2);
    assert.deepEqual(coordinates(bring.nodes[0].block.nodes[1]), expected);
  }
});

test('a table first needed for composition can change a declaration match', () => {
  const walk = require('pugneum-walker');
  const link = require('pugneum-linker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin card\n  img(src=x)';
  for (const restore of [false, true]) {
    const root = make(source);
    const [card] = walk(root.nodes.pop(), null, {clone: true}).nodes;
    const copy = filter.sources(card);
    const key = card.filename;
    const donor = make('p Extra');
    const unrelated = filter.sources(donor);
    const table = unrelated[origins];
    if (restore) copy[key] = 'edited';
    Object.freeze(filter.sources(root));
    const [more, done, call] = parseAt(':more\n:done\n+card', 'host.pg').nodes;
    root.nodes.push(card, donor, more, done, call);
    const reads = [];
    filter(root, {
      more: {type: 'pugneum', filter: () => 'p More'},
      done: {
        type: 'text',
        filter() {
          // No declaration needs this Block's table to match its source.
          Object.defineProperty(unrelated, origins, {
            get() {
              reads.push(done.type);
              copy[key] = restore ? source : 'edited';
              return table;
            },
          });
          return '';
        },
      },
    });
    assert.deepEqual(reads, ['Text']);
    assert.equal(filter.sources(card), restore ? filter.sources(root) : copy);
    Object.defineProperty(unrelated, origins, {value: table});
    const warnings = [];
    link.resolve(root, {warnings});
    assert.deepEqual(
      warnings.map((w) => w.source),
      [restore ? source : ''],
    );
  }
});

test('replacing the root map preserves aliases on surviving syntax siblings', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const replace of ['registry', 'origins']) {
    for (const remove of [true, false]) {
      const root = make('mixin local\n  p Local');
      const registry = filter.sources(root);
      Object.freeze(replace === 'registry' ? registry : registry[origins]);
      const decl = root.nodes[0].nodes.pop();
      const unrelated = filter.sources(make('p Other'));
      const data = Object.freeze({
        registry,
        origins: registry[origins],
        unrelated,
        get unread() {
          assert.fail('metadata getter evaluated');
        },
      });
      decl.metadata = data;
      root.nodes.push(...parseAt(':bring', 'host.pg').nodes);
      filter(root, {
        bring: {
          type: 'syntax',
          filter: () => [
            Object.freeze(decl),
            {type: 'Text', val: 'Bar', metadata: data},
          ],
        },
      });
      const part = root.nodes[1];
      const before = part.nodes[1].metadata;
      assert.equal(before, part.nodes[0].metadata);
      if (remove) part.nodes.shift();
      const more = parseAt(':more', 'host.pg').nodes[0];
      root.nodes.push(more);
      filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
      const retained = part.nodes.at(-1).metadata;
      assert.equal(retained.registry, filter.sources(root));
      assert.equal(retained.origins, filter.sources(root)[origins]);
      assert.equal(retained.registry[more.filename], 'p More');
      assert.equal(retained.origins[more.filename], 'host.pg');
      assert.equal(retained.unrelated[more.filename], undefined);
      assert.ok(Object.isFrozen(retained));
      assert.equal(data.registry, registry);
      assert.equal(data.origins[more.filename], undefined);
      if (!remove) assert.equal(retained, part.nodes[0].metadata);
    }
  }
});

test('owned syntax can refer to an existing map solely through application data', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const replace of ['registry', 'origins']) {
    for (const order of ['before', 'after', 'separate']) {
      const root = make('p Local');
      const registry = filter.sources(root);
      Object.freeze(replace === 'registry' ? registry : registry[origins]);
      const data = Object.freeze({
        registry,
        origins: registry[origins],
      });
      const text = Object.freeze({type: 'Text', val: 'Bar', data});
      const bring = parseAt(':bring', 'host.pg').nodes[0];
      const more = parseAt(':more', 'host.pg').nodes[0];
      const filters = {
        bring: {type: 'syntax', filter: () => [text]},
        more: {type: 'pugneum', filter: () => 'p More'},
      };
      if (order === 'after') root.nodes.push(more);
      root.nodes.push(bring);
      if (order === 'separate') {
        filter(root, filters);
        const prior = bring.nodes[0].data;
        assert.equal(prior.registry, registry);
        assert.equal(prior.origins, registry[origins]);
      }
      if (order !== 'after') root.nodes.push(more);
      filter(root, filters);
      const current = filter.sources(root);
      const owned = bring.nodes[0].data;
      assert.equal(owned.registry, current);
      assert.equal(owned.origins, current[origins]);
      assert.equal(owned.registry[more.filename], 'p More');
      assert.equal(owned.origins[more.filename], 'host.pg');
      assert.equal(data.origins[more.filename], undefined);
      assert.equal(text.data, data);
    }
  }
});

test('owned source aliases can survive on a list after its last owned child leaves', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const edit of ['empty', 'replace', 'move']) {
    const root = make('mixin local\n  p Local');
    const registry = Object.freeze(filter.sources(root));
    const declaration = root.nodes[0].nodes.pop();
    const list = [Object.freeze(declaration)];
    list.data = Object.freeze({
      registry,
      providers: new Map([[registry, registry[origins]]]),
    });
    root.nodes.push(...parseAt(':bring', 'host.pg').nodes);
    filter(root, {bring: {type: 'syntax', filter: () => list}});
    const part = root.nodes[1];
    const before = part.nodes;
    const child = before.shift();
    const unrelated = parseAt('p Other', 'host.pg').nodes[0];
    if (edit === 'move') root.nodes[0].nodes.push(child);
    if (edit === 'replace') before.push(unrelated);
    const more = parseAt(':more', 'host.pg').nodes[0];
    root.nodes.push(more);
    filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
    const current = filter.sources(root);
    assert.equal(part.nodes.data.registry, current);
    assert.equal(part.nodes.data.providers.get(current), current[origins]);
    assert.equal(part.nodes.data.registry[more.filename], 'p More');
    if (edit === 'replace') assert.equal(part.nodes[0], unrelated);
    assert.equal(before.data.registry, registry);
    assert.equal(list.data.registry, registry);
  }
});

test('a nested publisher keeps its registry and coordinates together during recomposition', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  for (const together of [true, false]) {
    const root = make('mixin local\n  p Local');
    const original = filter.sources(root);
    const child = make('br bad', original);
    const key = child.nodes[0].filename;
    const declaration = root.nodes[0].nodes.pop();
    declaration.metadata = Object.freeze({registry: original});
    Object.freeze(original);
    root.nodes.push(...parseAt(':bring', 'host.pg').nodes);
    filter(root, {
      bring: {
        type: 'syntax',
        filter: () => [
          Object.freeze(declaration),
          ...(together ? [child] : []),
        ],
      },
    });
    const wrap = root.nodes[1];
    wrap.nodes = wrap.nodes.slice();
    if (!together) wrap.nodes.push(child);
    root.nodes.push(
      make('p Authored', {[key]: 'p Physical'}),
      ...parseAt(':more', 'host.pg').nodes,
    );
    filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
    const [owned, nested] = wrap.nodes;
    assert.equal(owned.metadata.registry, filter.sources(root));
    assert.equal(filter.sources(nested)[nested.nodes[0].filename], 'br bad');
    assert.equal(filter.sources(child), original);
    assert.equal(child.nodes[0].filename, key);
    if (!together) assert.equal(nested, child);
    for (const tree of [root, link.resolve(root)])
      assert.throws(() => render(tree), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        source: 'br bad',
        filename: key + ' [fragment 2]',
      });
  }
});

test('an owned syntax alias follows a replaced origin table in a mutable registry', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const first of [true, false]) {
    const root = make('mixin local\n  p ok');
    const registry = filter.sources(root);
    const declaration = root.nodes[0].nodes.pop();
    const previous = Object.freeze(registry[origins]);
    declaration.metadata = Object.freeze({origins: previous});
    root.nodes.push(
      ...parseAt(first ? ':more\n:bring' : ':bring\n:more', 'host.pg').nodes,
    );
    filter(root, {
      bring: {type: 'syntax', filter: () => [Object.freeze(declaration)]},
      more: {type: 'pugneum', filter: () => 'p more'},
    });
    const owned = root.nodes[first ? 2 : 1].nodes[0];
    assert.equal(filter.sources(owned), registry);
    assert.equal(owned.metadata.origins, registry[origins]);
    assert.notEqual(owned.metadata.origins, previous);
    assert.equal(declaration.metadata.origins, previous);
  }
});

test('failed source publication restores an earlier owned syntax graph', () => {
  const root = make('mixin local\n  p ok\nmixin locked\n  p locked');
  const original = Object.freeze(filter.sources(root));
  const [declaration, locked] = root.nodes[0].nodes.splice(0);
  declaration.metadata = Object.freeze({registry: original});
  declaration.block = parseAt(':text\n  input', declaration.filename);
  root.nodes.push(...parseAt(':bring', 'host.pg').nodes);
  filter(root, {
    bring: {type: 'syntax', filter: () => [Object.freeze(declaration)]},
  });
  const previous = root.nodes[1].nodes;
  const more = parseAt(':more', 'host.pg').nodes[0];
  root.nodes.push(more, Object.freeze(locked));
  const filters = {more: {type: 'pugneum', filter: () => 'p more'}};
  assert.throws(() => filter(root, filters), {code: 'PUGNEUM:INVALID_AST'});
  assert.equal(filter.sources(root), original);
  assert.equal(root.nodes[1].nodes, previous);
  assert.equal(previous[0].metadata.registry, original);
  assert.equal(filter.sources(previous[0]), original);
  assert.equal(more.type, 'Filter');
  root.nodes.pop();
  filter(root, filters);
  const owned = root.nodes[1].nodes[0];
  assert.equal(owned.metadata.registry, filter.sources(root));
  assert.equal(owned.metadata.registry[more.filename], 'p more');
  assert.equal(owned.block.nodes[0].type, 'Text');
  assert.equal(Object.hasOwn(owned.block.nodes[0], 'block'), false);
  assert.equal(filter.sources(previous[0]), original);
});

test('separate syntax results agree on a newly owned source map', () => {
  const render = require('pugneum-renderer');
  const local = 'mixin local\n  p Local';
  const provider = make(local);
  const original = filter.sources(provider);
  const declaration = provider.nodes[0].nodes.pop();
  declaration.metadata = original;
  const root = filter(parseAt(':publish\n:bring', 'host.pg'), {
    publish: {type: 'syntax', filter: () => [Object.freeze(provider)]},
    bring: {type: 'syntax', filter: () => [declaration]},
  });
  const retained = filter.sources(root.nodes[0].nodes[0]);
  const owned = root.nodes[1].nodes[0];
  assert.notEqual(retained, original);
  assert.equal(filter.sources(owned), retained);
  assert.equal(owned.metadata, retained);
  assert.equal(declaration.metadata, original);
  const warnings = [];
  render(root, {filename: 'host.pg', warnings});
  assert.deepEqual(
    warnings.map((w) => w.source),
    [local],
  );
});

test('owned source publishers retain unchanged references across filter passes', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const source = 'mixin local\n  :verbatim\n    :probe';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const via of ['syntax', 'document']) {
    for (const status of [
      'live',
      'withdrawn',
      'edited',
      'origin',
      'unrelated',
    ]) {
      const provider = make(source);
      const declaration = provider.nodes[0].nodes.pop();
      const original = filter.sources(provider);
      declaration.block = parseAt(
        declaration.block.nodes[0].val,
        declaration.filename,
      );
      declaration.metadata = {original, origins: original[origins]};
      if (status !== 'unrelated')
        Object.defineProperty(original, 'unused', {
          get() {
            assert.fail('unrelated provider evaluated');
          },
        });
      const doc = parseAt(':publish', 'host.pg');
      const filters = {
        publish: {type: 'syntax', filter: () => [Object.freeze(provider)]},
        bring: {type: 'syntax', filter: () => [declaration]},
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            return invocation.source ? 'found' : 'missing';
          },
        },
      };
      filter(doc, filters);
      const block = doc.nodes[0].nodes[0];
      const owned = filter.sources(block);
      assert.notEqual(owned, original);
      if (status === 'withdrawn') doc.nodes.pop();
      if (status === 'edited') owned[declaration.filename] = 'p changed';
      if (status === 'origin')
        owned[origins][declaration.filename] = 'other.pg';
      if (status === 'unrelated') {
        const other = make(source);
        other.nodes[0].nodes.pop();
        doc.nodes[0] = other;
      }
      const suffix =
        via === 'syntax' ? parseAt(':bring', 'host.pg').nodes[0] : declaration;
      doc.nodes.push(suffix);
      filter(doc, filters);
      const live = status === 'live';
      if (live && via === 'syntax') {
        const copy = suffix.nodes[0];
        assert.equal(filter.sources(copy), owned);
        assert.equal(copy.metadata.original, owned);
        assert.equal(copy.metadata.origins, owned[origins]);
        assert.equal(declaration.metadata.original, original);
      }
      for (const stage of [render, link.resolve]) {
        const warnings = [];
        stage(doc, {filename: 'host.pg', warnings});
        assert.deepEqual(
          warnings.map((w) => w.source),
          live ? [source] : [],
        );
      }
      doc.nodes.push(...parseAt('+local', 'host.pg').nodes);
      assert.equal(render(link.resolve(doc)), live ? 'found' : 'missing');
    }
  }
});

test('a declaration chooses an unchanged copy or its exact published map', () => {
  const source = 'mixin local\n  p ok';
  for (const exact of [true, false]) {
    const provider = make(source);
    const declaration = provider.nodes[0].nodes.pop();
    const original = filter.sources(provider);
    const copy = () =>
      filter(parseAt(':publish', 'host.pg'), {
        publish: {type: 'syntax', filter: () => [Object.freeze(provider)]},
      }).nodes[0].nodes[0];
    const changed = copy();
    const matching = copy();
    filter.sources(changed)[declaration.filename] = 'p other';
    const doc = parseAt(':bring', 'host.pg');
    doc.nodes.unshift(changed, matching);
    if (exact) doc.nodes.push(provider);
    filter(doc, {
      bring: {type: 'syntax', filter: () => [Object.freeze(declaration)]},
    });
    assert.equal(
      filter.sources(doc.nodes[2].nodes[0]),
      exact ? original : filter.sources(matching),
    );
  }
});

test('a returned publisher keeps its exact sources ahead of older equivalent copies', () => {
  const render = require('pugneum-renderer');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin local\n  p Local';
  for (const placement of ['document', 'syntax', 'together']) {
    const provider = make(source);
    const declaration = provider.nodes[0].nodes.pop();
    const registry = filter.sources(provider);
    provider.metadata = {registry, origins: registry[origins]};
    const doc = filter(parseAt(':first', 'host.pg'), {
      first: {
        type: 'syntax',
        filter: () => [provider, Object.freeze({type: 'Text', val: ''})],
      },
    });
    const older = filter.sources(doc.nodes[0].nodes[0]);
    assert.notEqual(older, registry);
    if (placement !== 'together') doc.nodes.push(declaration);
    if (placement === 'document') doc.nodes.push(provider);
    else {
      const again = parseAt(':again', 'host.pg').nodes[0];
      doc.nodes.push(again);
      filter(doc, {
        again: {
          type: 'syntax',
          filter: () =>
            placement === 'together' ? [declaration, provider] : [provider],
        },
      });
      const accepted = again.nodes.at(-1);
      assert.equal(filter.sources(accepted), registry, placement);
      assert.equal(accepted.metadata.registry, registry);
      assert.equal(accepted.metadata.origins, registry[origins]);
      if (placement === 'together')
        assert.equal(filter.sources(again.nodes[0]), registry);
    }
    older[declaration.filename] = 'p Edited';
    declaration.block = parseAt(':probe', declaration.filename);
    const seen = [];
    filter(doc, {
      probe: {
        type: 'text',
        filter(_, attrs, {invocation}) {
          seen.push(invocation.source);
          return '';
        },
      },
    });
    assert.deepEqual(seen, [source]);
    const warnings = [];
    render(doc, {filename: 'host.pg', warnings});
    assert.deepEqual(
      warnings.map((w) => w.source),
      [source],
    );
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

for (const provider of ['no provider', 'data', 'a getter']) {
  test(`syntax keeps the accepted own origin with ${provider} on the prototype`, () => {
    const link = require('pugneum-linker');
    const render = require('pugneum-renderer');
    const origins = Symbol.for('pugneum.generatedSourceOrigins');
    const source = 'mixin card\n  img(src=x)';
    for (const [initial, edit] of [
      ['table', 'keep'],
      ['table', 'remove'],
      ['table', 'replace'],
      ['undefined', 'restore'],
      ['missing', 'keep'],
      ['missing', 'restore'],
    ]) {
      const donor = link.assemble(make(source));
      const item = donor.nodes.pop();
      const [card] = item.nodes;
      const key = item.filename;
      const host = link.assemble({
        type: 'Block',
        nodes: [make('p First'), donor],
      });
      host.nodes = [item];
      const registry = filter.sources(card);
      const descriptor = Object.getOwnPropertyDescriptor(registry, origins);
      const table = descriptor.value;
      card.metadata = Object.freeze({registry, table});
      const inherited = () => assert.fail('read an inherited origin table');
      if (provider === 'data')
        Object.setPrototypeOf(registry, {[origins]: table});
      if (provider === 'a getter')
        Object.setPrototypeOf(
          registry,
          Object.defineProperty({}, origins, {get: inherited}),
        );
      if (initial === 'missing') delete registry[origins];
      if (initial === 'undefined')
        Object.defineProperty(registry, origins, {value: undefined});
      const [probe] = parseAt(':probe', key).nodes;
      let reads = 0;
      Object.defineProperty(probe, 'filename', {
        get() {
          reads++;
          if (edit === 'remove') delete registry[origins];
          if (edit === 'replace')
            Object.defineProperty(registry, origins, {value: {}});
          if (edit === 'restore')
            Object.defineProperty(registry, origins, descriptor);
          return key;
        },
      });
      card.block.nodes.push(probe);
      const doc = parseAt(':reuse\n+card', 'host.pg');
      const seen = [];
      filter(doc, {
        reuse: {type: 'syntax', filter: () => [host]},
        probe: probeSource(seen),
      });
      const [accepted] = doc.nodes[0].nodes;
      const [declaration] = accepted.nodes[0].nodes;
      const retained = filter.sources(declaration);
      const matched = initial === 'table';
      const expected = matched ? [key + ' [fragment 2]', source] : [key, ''];
      assert.equal(reads, 1);
      assert.deepEqual(seen, [expected], edit);
      assert.equal(retained === filter.sources(accepted), matched);
      assert.equal(declaration.metadata.registry, retained);
      assert.equal(Object.hasOwn(retained, origins), initial !== 'missing');
      if (matched || (initial === 'missing' && provider === 'data'))
        assert.equal(retained[origins], declaration.metadata.table);
      else if (initial === 'missing' && provider === 'a getter')
        assert.equal(
          Object.getOwnPropertyDescriptor(
            Object.getPrototypeOf(retained),
            origins,
          ).get,
          inherited,
        );
      else assert.equal(retained[origins], undefined);
      const warnings = [];
      link.resolve(doc, {warnings});
      assert.deepEqual(
        warnings.map(({code, filename, source}) => [code, filename, source]),
        [['PUGNEUM:IMG_WITHOUT_ALT', ...expected]],
      );
      assert.equal(
        render(doc),
        '<img src="x">' + (matched ? 'found' : 'missing'),
      );
    }
  });
}

for (const stage of ['walker', 'syntax']) {
  test(`a ${stage} copy keeps a later Block's accepted registry lookup`, () => {
    const walk = require('pugneum-walker');
    const render = require('pugneum-renderer');
    const binding = Symbol.for('pugneum.sourceRegistry');
    for (const indirect of [false, true]) {
      for (const mode of ['inherited', 'undefined', 'absent']) {
        const first = make('p hello');
        const key = first.nodes.pop().filename;
        const prototype = indirect ? Object.create(first) : first;
        const last = Object.setPrototypeOf(parseAt(':probe', key), prototype);
        if (mode === 'undefined')
          Object.defineProperty(last, binding, {value: undefined});
        let reads = 0;
        const mid = {
          type: 'Text',
          val: 'x',
          get filename() {
            reads++;
            if (mode !== 'inherited') delete first[binding];
            return 'mid.pg';
          },
        };
        const nodes = [first, mid, last];
        const syntax = stage === 'syntax';
        const doc = syntax
          ? parseAt(':reuse', 'host.pg')
          : walk({type: 'Block', nodes}, null, {clone: true});
        const seen = [];
        filter(doc, {
          reuse: {type: 'syntax', filter: () => nodes},
          probe: probeSource(seen),
        });
        const [publisher, , receiver] = syntax ? doc.nodes[0].nodes : doc.nodes;
        const inherited = mode === 'inherited';
        assert.equal(reads, 1);
        assert.deepEqual(seen, [[key, inherited ? 'p hello' : '']], mode);
        assert.equal(render(doc), inherited ? 'xfound' : 'xmissing');
        assert.equal(filter.sources(publisher)[key], 'p hello');
        assert.equal(
          filter.sources(receiver),
          inherited ? filter.sources(publisher) : undefined,
        );
        const parent = Object.getPrototypeOf(receiver);
        assert.equal(
          indirect ? Object.getPrototypeOf(parent) : parent,
          publisher,
        );
      }
    }
  });
}

test('a newly accepted publisher supplies its own current text and origin', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin local\n  p Original';
  for (const split of [false, true]) {
    for (const frozen of [true, false]) {
      for (const edit of ['donor', 'accepted', 'both', 'origin']) {
        const provider = make(source);
        const original = filter.sources(provider);
        const declaration = provider.nodes[0].nodes[0];
        const key = declaration.filename;
        Object.defineProperty(original, 'unused', {
          get() {
            assert.fail('unrelated source reader evaluated');
          },
        });
        const doc = parseAt(':publish', 'host.pg');
        const accepted = () => doc.nodes[0].nodes[0];
        let seen;
        const filters = {
          publish: {
            type: 'syntax',
            filter: () => [frozen ? Object.freeze(provider) : provider],
          },
          edit: {
            type: 'text',
            filter() {
              const current = filter.sources(accepted());
              if (edit === 'origin') current[origins][key] = 'other.pg';
              else {
                if (edit !== 'accepted') original[key] = 'p Donor';
                if (edit !== 'donor') current[key] = 'p Edited';
              }
              return '';
            },
          },
          probe: {
            type: 'text',
            filter(_, attrs, {invocation}) {
              seen = invocation;
              return invocation.source;
            },
          },
        };
        if (split) filter(doc, filters);
        const owner = split ? accepted().nodes[0].nodes[0] : declaration;
        owner.block = parseAt(':edit\n:probe', key);
        filter(doc, filters);
        const current = filter.sources(accepted());
        assert.equal(current !== original, frozen);
        assert.equal(filter.sources(accepted().nodes[0].nodes[0]), current);
        const expected = current[key];
        assert.equal(seen.source, expected, edit);
        for (const stage of [render, link.resolve]) {
          const warnings = [];
          stage(doc, {filename: 'host.pg', warnings});
          assert.deepEqual(
            warnings.map((warning) => warning.source),
            edit === 'origin' ? [] : [expected],
          );
        }
        doc.nodes.push(...parseAt('+local', 'host.pg').nodes);
        assert.equal(render(doc), expected);
        assert.equal(render(link.resolve(doc)), expected);
      }
    }
  }
});

test('returning a declaration after its publisher was copied requires a live match', () => {
  const source = 'mixin local\n  p Original';
  for (const split of [false, true]) {
    for (const edit of ['donor', 'accepted', 'none']) {
      const provider = make(source);
      const original = filter.sources(provider);
      const declaration = provider.nodes[0].nodes.pop();
      declaration.block = parseAt(':probe', declaration.filename);
      const doc = parseAt(':publish', 'host.pg');
      const filters = {
        publish: {type: 'syntax', filter: () => [Object.freeze(provider)]},
        bring: {
          type: 'syntax',
          filter() {
            const current = filter.sources(doc.nodes[0].nodes[0]);
            if (edit === 'accepted') current[declaration.filename] = 'p Edited';
            if (edit === 'donor') original[declaration.filename] = 'p Edited';
            return [declaration];
          },
        },
        probe: {
          type: 'text',
          filter: (_, attrs, {invocation}) => invocation.source || 'missing',
        },
      };
      if (split) filter(doc, filters);
      doc.nodes.push(...parseAt(':bring', 'host.pg').nodes);
      filter(doc, filters);
      const returned = doc.nodes[1].nodes[0];
      assert.equal(
        returned.block.nodes[0].val,
        edit === 'none' ? source : 'missing',
      );
    }
  }
});

test('a walker copy matches its live source independently of earlier reads', () => {
  const render = require('pugneum-renderer');
  const walk = require('pugneum-walker');
  const source = 'mixin local\n  p Original';
  for (const before of ['none', 'render', 'filter']) {
    for (const input of ['publisher', 'reference']) {
      for (const mode of ['matching', 'divergent', 'independent']) {
        const provider = make(source, {});
        const declaration = provider.nodes[0].nodes.pop();
        if (before === 'render') render(provider);
        if (before === 'filter') filter(provider, {});
        const part = input === 'publisher' ? provider : declaration;
        const copy = walk(part, null, {clone: true});
        const key = declaration.filename;
        assert.notEqual(filter.sources(copy), filter.sources(part));
        if (mode === 'divergent') filter.sources(copy)[key] = 'p Changed';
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

test('a publisher and its first related copy can meet during a callback', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const source = 'mixin local\n  p Original';
  for (const during of [false, true]) {
    for (const copied of ['declaration', 'publisher']) {
      for (const mode of ['active', 'edited', 'consumed']) {
        const provider = make(source);
        const decl = provider.nodes[0].nodes.pop();
        function own() {
          const part = copied === 'declaration' ? decl : provider;
          const copy = filter(parseAt(':own', 'host.pg'), {
            own: {type: 'syntax', filter: () => [Object.freeze(part)]},
          }).nodes[0].nodes[0];
          if (mode === 'edited')
            filter.sources(copy)[decl.filename] = 'p Edited';
          return copy;
        }
        const prior = during ? undefined : own();
        const doc = parseAt(':bring', 'host.pg');
        if (copied === 'declaration') {
          if (mode === 'consumed') {
            const holder = parseAt(':text', 'host.pg').nodes[0];
            holder.block = provider;
            doc.nodes.unshift(holder);
          } else doc.nodes.unshift(provider);
        } else {
          if (mode === 'consumed')
            doc.nodes = parseAt(':text:bring', 'host.pg').nodes;
          decl.block = parseAt(':probe', decl.filename);
          doc.nodes.push(decl);
        }
        filter(doc, {
          bring: {
            type: 'syntax',
            filter() {
              const copy = prior || own();
              if (copied === 'declaration')
                copy.block = parseAt(':probe', decl.filename);
              return [copy];
            },
          },
          probe: {
            type: 'text',
            filter: (_, attrs, {invocation}) => invocation.source || 'missing',
          },
        });
        const active = mode === 'active';
        const warnings = [];
        render(doc, {filename: 'host.pg', warnings});
        assert.deepEqual(
          warnings.map((w) => w.source),
          active ? [source] : [],
        );
        doc.nodes.push(...parseAt('+local', 'host.pg').nodes);
        for (const tree of [doc, link.resolve(doc)])
          assert.equal(render(tree), active ? source : 'missing', copied);
      }
    }
  }
});

test('a live publisher exposes source edits even when its identity stays the same', () => {
  const render = require('pugneum-renderer');
  for (const ownership of ['exact', 'related']) {
    const provider = make('mixin local\n  p Original');
    const declaration = provider.nodes[0].nodes.pop();
    const original = filter.sources(provider);
    const filename = declaration.filename;
    Object.defineProperty(original, 'unused', {
      get() {
        assert.fail('unrelated source reader evaluated');
      },
    });
    const active =
      ownership === 'exact'
        ? provider
        : filter(parseAt(':publish', 'host.pg'), {
            publish: {type: 'syntax', filter: () => [Object.freeze(provider)]},
          }).nodes[0].nodes[0];
    const registry = filter.sources(active);
    assert.equal(registry === original, ownership === 'exact');
    declaration.block = parseAt(':probe\n  input', filename);
    const doc = parseAt(':edit', 'host.pg');
    doc.nodes.unshift(active);
    doc.nodes.push(declaration);
    const seen = [];
    filter(doc, {
      edit: {
        type: 'text',
        filter() {
          original[filename] = registry[filename] = 'p Edited';
          return '';
        },
      },
      probe: {
        type: 'text',
        filter(_, attrs, {invocation, body}) {
          seen.push(invocation.source, body.source);
          return '';
        },
      },
    });
    const warnings = [];
    render(doc, {filename: 'host.pg', warnings});
    assert.deepEqual(
      warnings.map((warning) => warning.source),
      ['p Edited'],
    );
    assert.deepEqual(seen, ['p Edited', 'p Edited'], ownership);
  }
});

test('nested source publications reselect a moved declaration’s live provider', () => {
  const render = require('pugneum-renderer');
  const source = 'mixin local\n  p Local';
  for (const change of [
    'none',
    'before',
    'publisher',
    'reference',
    'other copy',
    'exact',
    'load before',
    'load during',
    'edit text',
    'edit origin',
    'restore match',
    'fallback',
  ]) {
    const provider = make(source);
    const declaration = provider.nodes[0].nodes.pop();
    const original = filter.sources(provider);
    Object.defineProperty(original, 'unused', {
      get() {
        assert.fail('unrelated source reader evaluated');
      },
    });
    const copy = () =>
      filter(parseAt(':publish', 'host.pg'), {
        publish: {type: 'syntax', filter: () => [Object.freeze(provider)]},
      }).nodes[0].nodes[0];
    const first = copy();
    const registry = filter.sources(first);
    if (change === 'restore match') registry[declaration.filename] = 'p Other';
    const doc = parseAt(':intervene', 'host.pg');
    doc.nodes.unshift(first);
    if (change === 'other copy' || change === 'fallback')
      doc.nodes.push(copy());
    if (change === 'exact') doc.nodes.push(provider);
    declaration.block = parseAt(':probe\n  input', declaration.filename);
    doc.nodes.push(declaration);
    function update() {
      if (change === 'edit text' || change === 'fallback') {
        registry[declaration.filename] = 'p Other';
        return;
      }
      if (change === 'edit origin') {
        original[Symbol.for('pugneum.generatedSourceOrigins')][
          declaration.filename
        ] = 'other.pg';
        return;
      }
      if (change === 'restore match') {
        registry[declaration.filename] = source;
        return;
      }
      if (change.startsWith('load')) {
        publish('p Other', 'new.pg', registry);
        return;
      }
      filter(
        parseAt(':new', 'host.pg'),
        {
          new: {type: 'pugneum', filter: () => 'p Additional'},
        },
        {sources: change === 'reference' ? original : registry},
      );
    }
    const before = change === 'before' || change === 'load before';
    if (before) update();
    const seen = [];
    filter(doc, {
      intervene: {
        type: 'text',
        filter() {
          if (!before && change !== 'none') update();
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
    const live = [
      'none',
      'other copy',
      'exact',
      'restore match',
      'fallback',
    ].includes(change);
    const expected = live ? source : '';
    assert.deepEqual(seen, [[expected, expected]], change);
    const warnings = [];
    render(doc, {filename: 'host.pg', warnings});
    assert.deepEqual(
      warnings.map((w) => w.source),
      live ? [source] : [],
    );
  }
});

test('a declaration copied first still requires a live equivalent publisher', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  for (const retained of [true, false]) {
    const source = 'mixin local\n  p ok';
    const provider = make(source);
    const declaration = provider.nodes[0].nodes.pop();
    const doc = parseAt(':bring', 'host.pg');
    filter(doc, {
      bring: {type: 'syntax', filter: () => [Object.freeze(declaration)]},
    });
    const copy = doc.nodes[0].nodes[0];
    copy.block = parseAt(':probe', declaration.filename);
    doc.nodes.unshift(...parseAt(':publish', 'host.pg').nodes);
    filter(doc, {
      publish: {type: 'syntax', filter: () => (retained ? [provider] : [])},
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
      else delete generated[Symbol.for('pugneum.sourceRegistry')];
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
  delete generated[Symbol.for('pugneum.sourceRegistry')];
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

test('fresh syntax keeps its own origin when an earlier output used its filename', () => {
  const pg = require('../');
  const foreign = make('p Library').nodes[0].filename;
  const local = 'mixin local\n  p Local';
  const emit = (source) => ({type: 'pugneum', filter: () => source});
  for (const nested of [false, true]) {
    for (const override of [undefined, '', 'explicit']) {
      const warnings = [];
      const sources = override === undefined ? {} : {[foreign]: override};
      const seen = [];
      const html = pg.render(':make\n:bring', {
        filename: 'host.pg',
        sources,
        warnings,
        filters: {
          make: emit('p Library'),
          bring: {type: 'syntax', filter: () => [parseAt(':kid', foreign)]},
          kid: {
            type: 'pugneum',
            filter(_, attrs, {invocation}) {
              seen.push([attrs.filename, invocation.source]);
              return nested ? ':inner' : local;
            },
          },
          inner: emit(local),
        },
      });
      assert.equal(html, '<p>Library</p>');
      assert.deepEqual(seen, [[foreign, override ?? '']]);
      assert.deepEqual(warnings, []);
    }
  }
});

test('fresh syntax stays independent of output retained from a previous pass', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  for (const frozen of [false, true]) {
    for (const override of [undefined, '', 'explicit']) {
      const root = make('p Library');
      const filename = root.nodes[0].filename;
      if (frozen) Object.freeze(filter.sources(root));
      root.nodes.push(...parseAt(':bring', 'host.pg').nodes);
      const seen = [];
      const sources =
        override === undefined ? undefined : {[filename]: override};
      filter(
        root,
        {
          bring: {
            type: 'syntax',
            filter: () => parseAt(':kid\nbr bad', filename).nodes,
          },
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

test('a new syntax map retains explicit text without further generated output', () => {
  const render = require('pugneum-renderer');
  const root = make('p Library');
  const filename = root.nodes[0].filename;
  root.nodes.push(...parseAt(':bring', 'host.pg').nodes);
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
  filter(
    root,
    {
      bring: {type: 'syntax', filter: () => parseAt('br bad', filename).nodes},
    },
    {sources},
  );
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
      const root = parseAt(split ? ':make' : ':make\n:bring', 'host.pg');
      if (split) {
        filter(root, {make: output});
        Object.freeze(filter.sources(root));
        root.nodes.push(...parseAt(':bring', 'host.pg').nodes);
      }

      const seen = [];
      filter(
        root,
        {
          make: output,
          bring: {
            type: 'syntax',
            filter: () => [parseAt(':probe\n  hello\nbr bad', filename)],
          },
          probe: {
            type: 'text',
            filter(_, attrs, {invocation, body}) {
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

test('fresh syntax can still refer to an enclosing generated Block after refiltering', () => {
  const outer = 'p Outer';
  const root = make(outer);
  const filename = root.nodes[0].filename;
  root.nodes[0].nodes.push(...parseAt(':bring', 'host.pg').nodes);
  const seen = [];
  filter(root, {
    bring: {type: 'syntax', filter: () => parseAt(':kid', filename).nodes},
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

test('late syntax keeps authored filenames through rendering and resolution', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const foreign = make('p Library').nodes[0].filename;
  for (const wrapped of [false, true]) {
    for (const nested of [false, true]) {
      const root = parseAt(':make\n:bring', 'host.pg');
      const part = parseAt(nested ? ':kid\n  hello' : 'br bad', foreign);
      if (wrapped) Object.freeze(part);
      filter(root, {
        make: {type: 'pugneum', filter: () => 'p Library'},
        bring: {type: 'syntax', filter: () => (wrapped ? [part] : part.nodes)},
        kid: {type: 'syntax', filter: () => parseAt('br bad', foreign).nodes},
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
  }
});

test('syntax with its invocation filename retains a generated ancestor', () => {
  const pg = require('../');
  const foreign = make('p Library').nodes[0].filename;
  const source = ':bring';
  const local = 'mixin local\n  p Local';
  for (const explicit of [false, true]) {
    const warnings = [];
    const seen = [];
    pg.render(':make\n:outer', {
      filename: 'host.pg',
      warnings,
      filters: {
        make: {type: 'pugneum', filter: () => 'p Library'},
        outer: {type: 'pugneum', filter: () => source},
        bring: {
          type: 'syntax',
          filter: (_, attrs) => [
            parseAt('p Foreign', foreign),
            parseAt(':kid', explicit ? attrs.filename : undefined),
          ],
        },
        kid: {
          type: 'pugneum',
          filter(_, attrs, {invocation}) {
            seen.push(invocation.source);
            return local;
          },
        },
      },
    });
    assert.deepEqual(seen, [source]);
    assert.deepEqual(
      warnings.map((w) => [w.code, w.source]),
      [['PUGNEUM:UNUSED_MIXIN', local]],
    );
  }
});

function registerWithOriginEdit(edit, frozen, rollback) {
  const link = require('pugneum-linker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin card\n  p unused';
  const input = edit === 'entry' ? 'input.pg' : 'host.pg';
  const root = parseAt(rollback ? ':more\n:fail' : ':more', input);
  const [next] = root.nodes;
  const sources = {};
  const table = {prior: 'prior.pg'};
  const taken = '<filter more output #1 from host.pg:1:1>';
  const replacement = {[taken]: 'saved.pg'};
  const descriptor = {
    configurable: true,
    enumerable: true,
    writable: false,
    value: replacement,
  };
  let reads = 0;
  if (edit === 'entry')
    Object.defineProperty(table, input, {
      get() {
        // The edit belongs to registration, before any linker reads.
        if (next.type === 'Filter') delete sources[origins];
        return 'host.pg';
      },
    });
  if (frozen) {
    Object.freeze(table);
    Object.freeze(replacement);
  }
  Object.defineProperty(sources, origins, {
    configurable: true,
    get() {
      assert.equal(this, sources);
      reads++;
      if (edit === 'remove') delete this[origins];
      if (edit === 'replace') Object.defineProperty(this, origins, descriptor);
      return table;
    },
  });
  const run = () =>
    filter(
      root,
      {
        more: {type: 'pugneum', filter: () => source},
        fail: {
          type: 'text',
          filter() {
            throw Error('stop');
          },
        },
      },
      {sources},
    );
  if (rollback) {
    assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR'});
    assert.equal(next.type, 'Filter');
    assert.deepEqual(Object.getOwnPropertyNames(sources), []);
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(sources, origins),
      edit === 'replace' ? descriptor : undefined,
    );
    assert.deepEqual(replacement, {[taken]: 'saved.pg'});
  } else {
    run();
    const key = next.filename;
    assert.equal(filter.sources(root), sources);
    assert.equal(sources[key], source);
    const published = sources[origins];
    assert.equal(published?.[key], 'host.pg');
    if (edit === 'replace') {
      assert.equal(published[taken], 'saved.pg');
      assert.equal(published === replacement, !frozen);
    } else assert.equal(published.prior, 'prior.pg');
    const warnings = [];
    link.resolve(root, {filename: 'host.pg', warnings});
    assert.deepEqual(
      warnings.map((w) => [w.code, w.filename, w.source]),
      [['PUGNEUM:UNUSED_MIXIN', key, source]],
    );
  }
  assert.equal(reads, 1);
  assert.deepEqual({...table}, {prior: 'prior.pg'});
}

test('generated text and its origin stay together when a provider removes itself', () => {
  for (const frozen of [false, true])
    for (const edit of ['remove', 'entry'])
      registerWithOriginEdit(edit, frozen, false);
});

test('generated origins follow a table installed by the caller during lookup', () => {
  for (const frozen of [false, true])
    registerWithOriginEdit('replace', frozen, false);
});

test('rolling back registration preserves origin edits made by the caller', () => {
  for (const frozen of [false, true])
    for (const edit of ['remove', 'replace', 'entry'])
      registerWithOriginEdit(edit, frozen, true);
});

test('syntax inherits the accepted origin even when its getter removes itself', () => {
  const link = require('pugneum-linker');
  const walk = require('pugneum-walker');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'mixin card\n  p Card\n+card\nimg(src=x)';
  for (const remove of [false, true]) {
    const root = make(source);
    const [card] = walk(root.nodes.pop(), null, {clone: true}).nodes;
    const registry = filter.sources(root);
    const table = registry[origins];
    const key = card.filename;
    const [emit, call] = parseAt(':emit\n+card', key).nodes;
    root.nodes.push(card, emit, call);
    const result = parseAt(
      'mixin row(x)\n  p #{x}\n+row(Hi)\nimg(src=x)',
      key,
    ).nodes;
    const [parameter] = result[0].args;
    const line = parameter.line;
    let reads = 0;
    // The filterer reads this annotation while taking ownership. The moved
    // declaration then consults the new table before syntax selects its scope.
    Object.defineProperty(parameter, 'line', {
      get() {
        Object.defineProperty(registry, origins, {
          get() {
            reads++;
            if (remove) delete registry[origins];
            return table;
          },
        });
        return line;
      },
    });
    filter(root, {emit: {type: 'syntax', filter: () => result}});
    assert.equal(reads, 1);
    // Give both linker calls identical inputs apart from filterer decisions.
    Object.defineProperty(registry, origins, {value: table});
    const warnings = [];
    link.resolve(root, {warnings});
    assert.deepEqual(
      warnings.map((w) => [w.filename, w.line, w.source]),
      [[key, 4, source]],
    );
    assert.equal(filter.sources(emit), undefined);
  }
});

test('syntax can return the projected invocation filename under a colliding publisher', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const source = 'p Target';
  for (const explicit of [true, false]) {
    for (const frozen of [true, false]) {
      const other = make('p Other');
      const target = make(source);
      const child = target.nodes[0];
      child.nodes = parseAt(':bring', child.filename).nodes;
      const doc = {type: 'Block', nodes: [other, target]};
      const seen = [];
      let selected;
      filter(doc, {
        bring: {
          type: 'syntax',
          filter(_, attrs, {invocation}) {
            selected = attrs.filename;
            seen.push([invocation.filename, invocation.source]);
            const result = parseAt(
              ':probe\nbr bad',
              explicit ? selected : undefined,
            );
            return frozen ? [Object.freeze(result)] : result.nodes;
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
      assert.notEqual(selected, child.filename);
      assert.deepEqual(seen, [
        [selected, source],
        [selected, source],
      ]);
      for (const tree of [doc, link.assemble(doc), link.resolve(doc)])
        assert.throws(() => render(tree), {
          code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
          filename: selected,
          source,
        });
    }
  }
});

test('syntax can refer to a projected invocation while its first generated ancestor is active', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const source = ':inject\n:bring';
  for (const prior of [true, false]) {
    for (const explicit of [false, true]) {
      const doc = parseAt((prior ? ':earlier\n' : '') + ':start', 'host.pg');
      const seen = [];
      let selected;
      filter(doc, {
        earlier: {type: 'pugneum', filter: () => ''},
        start: {type: 'pugneum', filter: () => source},
        inject: {
          type: 'syntax',
          filter: (_, attrs) => [
            make('p Independent', {[attrs.filename]: 'p Physical'}),
          ],
        },
        bring: {
          type: 'syntax',
          filter(_, attrs, {invocation}) {
            selected = attrs.filename;
            seen.push([selected, invocation.source]);
            return parseAt(':probe\nbr bad', explicit ? selected : undefined)
              .nodes;
          },
        },
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push([attrs.filename, invocation.source]);
            return '';
          },
        },
      });
      assert.notEqual(selected, doc.nodes.at(-1).filename);
      assert.deepEqual(seen, [
        [selected, source],
        [selected, source],
      ]);
      for (const tree of [doc, link.resolve(doc)])
        assert.throws(() => render(tree), {
          code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
          filename: selected,
          source,
        });
    }
  }
});

test('a projected invocation filename inherits just the missing coordinates', () => {
  for (const frozen of [false, true]) {
    for (const partial of [{}, {line: 5}, {column: 9}, {line: 2, column: 3}]) {
      const target = make('p Target');
      const child = target.nodes[0];
      child.nodes = parseAt(':bring', child.filename).nodes;
      Object.assign(child.nodes[0], {line: 7, column: 13});
      const doc = {type: 'Block', nodes: [make('p Other'), target]};
      let returned, seen;
      filter(doc, {
        bring: {
          type: 'syntax',
          filter(_, attrs) {
            returned = {
              type: 'Filter',
              name: 'probe',
              attrs: [],
              block: {type: 'Block', nodes: []},
              filename: attrs.filename,
              ...partial,
            };
            return [frozen ? Object.freeze(returned) : returned];
          },
        },
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen = invocation;
            return '';
          },
        },
      });
      assert.deepEqual(seen, {
        filename: child.filename + ' [fragment 2]',
        source: 'p Target',
        line: 7,
        column: 13,
        ...partial,
      });
      if (frozen) {
        assert.equal(returned.filename, seen.filename);
        assert.equal(returned.line, partial.line);
        assert.equal(returned.column, partial.column);
      }
    }
  }
});

test('matching local names inherit coordinates only in the invoking source', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  for (const mode of ['same name', 'different name', 'local']) {
    for (const frozen of [true, false]) {
      const target = make('article\n  p Target');
      const key = target.nodes[0].filename;
      const source = 'article\n  :bring';
      filter.sources(target)[key] = source;
      target.nodes[0].nodes = parseAt(source, key).nodes;
      const local = mode === 'local';
      const foreign = make(
        'br bad',
        mode === 'different name' ? {[key]: 'other'} : undefined,
      );
      const filename = local ? key : foreign.nodes[0].filename;
      const part = local ? parseAt('br bad', key) : foreign;
      const block = local ? part : part.nodes[0];
      const br = block.nodes[0];
      delete br.line;
      delete br.column;
      const probes = [{}, {line: 5}, {column: 9}, {line: 7, column: 11}];
      for (const coordinates of probes)
        block.nodes.unshift({
          type: 'Filter',
          name: 'probe',
          attrs: [],
          block: {type: 'Block', nodes: []},
          filename,
          ...coordinates,
        });
      const seen = [];
      filter(target, {
        bring: {
          type: 'syntax',
          filter: () => [frozen ? Object.freeze(part) : part],
        },
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push(invocation);
            return '';
          },
        },
      });
      const expected = {
        filename: mode === 'same name' ? key + ' [fragment 2]' : filename,
        source: local ? source : 'br bad',
        line: local ? 2 : undefined,
        column: local ? 3 : undefined,
      };
      assert.deepEqual(
        seen,
        probes.reverse().map((coords) => ({...expected, ...coords})),
      );
      for (const tree of [target, link.resolve(target)])
        assert.throws(
          () => render(tree),
          (err) => {
            assert.equal(err.code, 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT');
            for (const field of Object.keys(expected))
              assert.equal(err[field], expected[field], field);
            return true;
          },
        );
    }
  }
});

test('a projected invocation keeps its source during syntax preflight', () => {
  for (const astNodes of [33, 36, 39, 42]) {
    const target = make('p Target');
    const key = target.nodes[0].filename;
    const source = 'article\n  :bring';
    filter.sources(target)[key] = source;
    target.nodes[0].nodes = parseAt(source, key).nodes;
    const doc = {type: 'Block', nodes: [make('p Other'), target]};
    assert.throws(
      () =>
        filter(
          doc,
          {
            bring: {
              type: 'syntax',
              filter: (_, attrs) => [
                {type: 'Text', val: 'ok', filename: attrs.filename},
              ],
            },
          },
          {compilationLimits: {astNodes}},
        ),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        filename: key + ' [fragment 2]',
        source,
        line: 2,
        column: 3,
      },
    );
  }
});

test('preflight and accepted syntax agree on missing coordinates in a foreign source', () => {
  // The same Tag is charged during validation, inspection and traversal.
  for (const astNodes of [20, 30, 40, 52]) {
    const target = make('p Target');
    const key = target.nodes[0].filename;
    const source = 'article\n  :bring';
    filter.sources(target)[key] = source;
    target.nodes[0].nodes = parseAt(source, key).nodes;
    const foreign = make('br bad');
    const br = foreign.nodes[0].nodes[0];
    delete br.line;
    delete br.column;
    assert.throws(
      () =>
        filter(
          target,
          {
            bring: {type: 'syntax', filter: () => [foreign]},
          },
          {compilationLimits: {astNodes}},
        ),
      (err) => {
        assert.equal(err.code, 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED');
        assert.equal(err.filename, key + ' [fragment 2]');
        assert.equal(err.source, 'br bad');
        assert.equal(err.line, undefined);
        assert.equal(err.column, undefined);
        return true;
      },
    );
  }
});

test('a projected syntax name stops at a publisher and rolls back on failure', () => {
  const target = make('p Target');
  const child = target.nodes[0];
  child.nodes = parseAt(':bring', child.filename).nodes;
  const doc = {type: 'Block', nodes: [make('p Other'), target]};
  const seen = [];
  let original;
  let selected;
  assert.throws(
    () =>
      filter(doc, {
        bring: {
          type: 'syntax',
          filter(_, attrs) {
            selected = attrs.filename;
            original = parseAt(':probe', selected);
            const foreign = make('p Foreign', {[selected]: 'p Independent'});
            foreign.nodes = parseAt(':probe', selected).nodes;
            for (const probe of [original.nodes[0], foreign.nodes[0]]) {
              delete probe.line;
              delete probe.column;
            }
            return [original, foreign, ...parseAt(':bad').nodes];
          },
        },
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push([invocation.source, invocation.line, invocation.column]);
            return '';
          },
        },
        bad: null,
      }),
    {code: 'PUGNEUM:INVALID_FILTER_DESCRIPTOR'},
  );
  assert.deepEqual(seen, [
    ['p Target', 1, 1],
    ['p Independent', undefined, undefined],
  ]);
  assert.equal(original.filename, selected);
  assert.equal(original.nodes[0].filename, selected);
  assert.equal(original.nodes[0].type, 'Filter');
  assert.equal(Object.hasOwn(original.nodes[0], 'line'), false);
  assert.equal(Object.hasOwn(original.nodes[0], 'column'), false);
});

test('late generated declarations keep colliding authored origins after allocation', () => {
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
    const generated = filter(parseAt(':make\n:bring', 'host.pg'), {
      make: emit('mixin library\n  p Library'),
      bring: {type: 'syntax', filter: () => [part]},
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
  const {
    merge,
    originsOf,
    sourceOrigin,
  } = require('pugneum-error/source-registry');
  const filename = '<filter make output #1 from host.pg:1:1>';
  const selected = '<filter make output #2 from host.pg:1:1>';
  const declaration = 'mixin local\n  p unused';
  const sources = {};
  const kid = {type: 'pugneum', filter: () => declaration};
  const entry = filter(
    parseAt(':kid', filename),
    {kid},
    {
      filename,
      source: ':kid',
      sources,
    },
  );
  Object.defineProperty(originsOf(sources), 'other.pg', {
    get() {
      assert.fail('unrelated origin read');
    },
  });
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

test('a nested successful filter can reserve a later generated filename', () => {
  const sources = {};
  const filename = '<filter make output #2 from host.pg:2:1>';
  const result = filter(
    parseAt(':start\n:make', 'host.pg'),
    {
      start: {type: 'pugneum', filter: () => 'p first'},
      make: {
        type: 'pugneum',
        filter() {
          filter(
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
  assert.equal(
    result.nodes[1].filename,
    '<filter make output #3 from host.pg:2:1>',
  );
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
    for (const failure of [
      null,
      {type: 'syntax', filter: () => []},
      {type: 'html', filter: () => 1},
      {
        type: 'html',
        filter() {
          throw Error('callback');
        },
      },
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
      const [bring, more] = parseAt(':bring\n:more', 'host.pg').nodes;
      const filters = {
        bring: {type: 'syntax', filter: () => [Object.freeze(child)]},
        example: {type, filter: (text) => text},
        more: {type: 'pugneum', filter: () => 'p More'},
      };
      root.nodes.push(bring);
      if (mode === 'split') filter(root, filters);
      if (mode !== 'unchanged') root.nodes.push(more);
      filter(root, filters);
      const [output] = bring.nodes;
      assert.equal(output.val, expected, mode);
      assert.equal(output.data.registry, filter.sources(root));
      assert.equal(child.type, 'Filter');
      assert.equal(child.data.registry, registry);
      const suffix = mode === 'unchanged' ? '' : '<p>More</p>';
      for (const tree of [root, link.resolve(root)])
        assert.equal(render(tree), '<p>base</p>' + expected + suffix);
    }
  }
});

test('every live field receives the same projected syntax list', () => {
  const walk = require('pugneum-walker');
  for (const mode of ['single', 'before', 'after', 'locked']) {
    const root = make('p base');
    const registry = Object.freeze(filter.sources(root));
    const list = [Object.freeze({type: 'Text', val: 'one'})];
    list.data = Object.freeze({registry});
    const [bring, more] = parseAt(':bring\n:more', 'host.pg').nodes;
    root.nodes.push(bring);
    filter(root, {bring: {type: 'syntax', filter: () => list}});
    const prior = bring.nodes;
    const other = {type: 'Block', nodes: prior};
    if (mode !== 'single') {
      if (mode === 'before') root.nodes.unshift(other);
      else root.nodes.push(other);
      assert.throws(() => walk.validate(root, {allowAliases: false}), {
        code: 'INVALID_AST',
      });
    }
    prior.pop();
    root.nodes.push(more);
    walk.validate(root, {allowAliases: false});
    const publish = () =>
      filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
    if (mode === 'locked') {
      Object.freeze(other);
      assert.throws(publish, {code: 'PUGNEUM:INVALID_AST'});
      assert.equal(more.type, 'Filter');
      assert.equal(bring.nodes, prior);
      assert.equal(other.nodes, prior);
      assert.equal(filter.sources(root), registry);
    } else {
      publish();
      assert.equal(bring.nodes.data.registry, filter.sources(root));
      assert.equal(bring.nodes.data.registry[more.filename], 'p More');
      assert.equal(bring.nodes === other.nodes, mode !== 'single');
      walk.validate(root, {allowAliases: false});
    }
    assert.equal(list.data.registry, registry);
    assert.equal(prior.data.registry, registry);
  }
});

test('projection updates every validated list attachment and leaves metadata alone', () => {
  const walk = require('pugneum-walker');
  for (const type of ['Tag', 'InterpolatedTag', 'Mixin']) {
    for (const mode of ['attrs', 'attributeBlocks', 'inherited', 'locked']) {
      const root = make('p base');
      const registry = Object.freeze(filter.sources(root));
      const [bring, more] = parseAt(':bring\n:more', 'host.pg').nodes;
      const list = [Object.freeze({type: 'Text', val: 'one'})];
      list.data = {registry};
      root.nodes.push(bring);
      filter(root, {bring: {type: 'syntax', filter: () => list}});
      const prior = bring.nodes;
      prior.pop();
      const node = {
        type,
        name: 'i',
        expr: 'i',
        attrs: [],
        call: false,
        args: [],
        block: {type: 'Block', nodes: []},
        metadata: prior,
      };
      const key = mode === 'attrs' ? mode : 'attributeBlocks';
      if (mode === 'inherited') Object.setPrototypeOf(node, {[key]: prior});
      else node[key] = prior;
      root.nodes.push(node, more);
      walk.validate(root, {allowAliases: false});
      const publish = () =>
        filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
      if (mode === 'locked') {
        Object.freeze(node);
        assert.throws(publish, {code: 'PUGNEUM:INVALID_AST'});
        assert.equal(bring.nodes, prior);
        assert.equal(more.type, 'Filter');
        assert.equal(filter.sources(root), registry);
      } else {
        publish();
        assert.equal(node[key].data.registry, filter.sources(root));
        assert.equal(node[key].data.registry[more.filename], 'p More');
      }
      assert.equal(node[key], bring.nodes);
      assert.equal(node.metadata, prior);
      assert.equal(prior.data.registry, registry);
      walk.validate(root, {allowAliases: false});
    }
  }
});

test('owned prototypes, properties and Map keys follow a replaced origin table', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const mode of ['direct', 'map', 'prototype', 'intermediate']) {
    for (const split of [false, true]) {
      const root = make('p base');
      const previous = Object.freeze(filter.sources(root)[origins]);
      const data =
        mode === 'direct'
          ? {origins: previous}
          : mode === 'map'
          ? new Map([[previous, 1]])
          : Object.create(
              mode === 'prototype' ? previous : Object.create(previous),
            );
      Object.defineProperty(data, 'lazy', {
        get() {
          assert.fail('unexpected application getter');
        },
      });
      const read = (value) => {
        if (mode === 'direct') return value.origins;
        if (mode === 'map') return value.keys().next().value;
        const proto = Object.getPrototypeOf(value);
        return mode === 'prototype' ? proto : Object.getPrototypeOf(proto);
      };
      const item = Object.freeze({type: 'Text', val: 'one', data});
      const [bring, more] = parseAt(':bring\n:more', 'host.pg').nodes;
      const filters = {
        bring: {type: 'syntax', filter: () => [item]},
        more: {type: 'pugneum', filter: () => 'p More'},
      };
      root.nodes.push(bring);
      if (split) filter(root, filters);
      root.nodes.push(more);
      filter(root, filters);
      const current = read(bring.nodes[0].data);
      assert.equal(current, filter.sources(root)[origins], mode);
      assert.equal(current[more.filename], 'host.pg');
      assert.equal(read(data), previous);
      assert.equal(previous[more.filename], undefined);
    }
  }
});

test('an owned Block keeps its metadata aliases when filtered as a root', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const mode of ['unchanged', 'shared', 'alone', 'locked']) {
    const donor = make('p Local');
    const original = filter.sources(donor);
    if (mode !== 'unchanged') Object.freeze(original);
    Object.setPrototypeOf(donor, original[origins]);
    Object.defineProperty(donor, 'external', {
      value: Object.freeze({note: 'unchanged'}),
    });
    const data = Object.freeze({registry: original, root: donor});
    donor.data = data;
    if (mode !== 'alone') donor.nodes[0].data = data;
    Object.freeze(donor.nodes[0]);
    const parent = filter(parseAt(':bring', 'host.pg'), {
      bring: {type: 'syntax', filter: () => [donor]},
    });
    const [root] = parent.nodes[0].nodes;
    const before = root.data;
    const registry = filter.sources(root);
    const unrelated = root.external;
    Object.defineProperty(root, 'alias', {
      value: before,
      configurable: mode !== 'locked',
    });
    const [more] = parseAt(':more', 'host.pg').nodes;
    const previous = root.nodes;
    previous.push(more);
    const publish = () =>
      filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
    if (mode === 'locked') {
      assert.throws(publish, {
        code: 'PUGNEUM:INVALID_AST',
        filename: 'host.pg',
      });
      assert.equal(more.type, 'Filter');
      assert.equal(filter.sources(root), registry);
      assert.equal(root.data, before);
      assert.equal(root.nodes, previous);
    } else {
      assert.equal(publish(), root);
      const current = filter.sources(root);
      assert.equal(root.data.registry, current);
      assert.equal(root.data.registry[more.filename], 'p More');
      if (mode !== 'alone') assert.equal(root.nodes[0].data, root.data);
      assert.equal(root.data.root, root);
      assert.ok(Object.isFrozen(root.data));
      assert.equal(
        Object.getOwnPropertyDescriptor(root, 'alias').writable,
        false,
      );
    }
    assert.equal(Object.getPrototypeOf(root), filter.sources(root)[origins]);
    assert.equal(Object.getPrototypeOf(donor), original[origins]);
    assert.equal(root.external, unrelated);
    assert.equal(root.alias, root.data);
    assert.equal(donor.data, data);
    assert.equal(data.registry, original);
    assert.equal(Object.hasOwn(original, more.filename), false);
  }
});

test('projecting source aliases preserves the caller’s filter invocation', () => {
  const root = make('p Local');
  const registry = Object.freeze(filter.sources(root));
  const [bring, more] = parseAt(':bring\n:more', 'host.pg').nodes;
  root.nodes.push(bring);
  const item = {type: 'Text', val: '', data: Object.freeze({registry})};
  filter(root, {
    bring: {
      type: 'syntax',
      filter: () => [item, Object.freeze({type: 'Text', val: ''})],
    },
  });
  const [invocation] = bring.nodes;
  Object.assign(invocation, parseAt(':text\n  <one>', 'host.pg').nodes[0]);
  root.nodes.push(more);
  filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
  assert.equal(bring.nodes[0], invocation);
  assert.equal(invocation.val, '&lt;one&gt;');
  assert.equal(invocation.data.registry, filter.sources(root));
  assert.equal(item.data.registry, registry);
});

test('source projection respects invocation ownership on syntax ingress', () => {
  for (const mode of ['external', 'frozen', 'mutable', 'locked']) {
    const root = make('p Local');
    const registry = Object.freeze(filter.sources(root));
    const [seed, bring, more] = parseAt(
      ':seed\n:bring\n:more',
      'host.pg',
    ).nodes;
    const item = {type: 'Text', val: '', data: Object.freeze({registry})};
    root.nodes.push(seed);
    filter(root, {
      seed: {
        type: 'syntax',
        filter: () => [item, Object.freeze({type: 'Text', val: ''})],
      },
    });
    const invocation = mode === 'external' ? item : seed.nodes.shift();
    Object.assign(invocation, parseAt(':text\n  <one>', 'host.pg').nodes[0]);
    if (mode === 'frozen') Object.freeze(invocation);
    if (mode === 'locked')
      Object.defineProperty(invocation, 'data', {
        writable: false,
        configurable: false,
      });
    const before = Object.getOwnPropertyDescriptors(invocation);
    root.nodes.push(bring, more);
    const publish = () =>
      filter(root, {
        bring: {type: 'syntax', filter: () => [invocation]},
        more: {type: 'pugneum', filter: () => 'p More'},
      });
    if (mode === 'locked') {
      assert.throws(publish, {code: 'PUGNEUM:INVALID_AST'});
      assert.deepEqual(Object.getOwnPropertyDescriptors(invocation), before);
      assert.equal(filter.sources(root), registry);
      assert.equal(bring.type, 'Filter');
      assert.equal(more.type, 'Filter');
      continue;
    }
    publish();
    const [output] = bring.nodes;
    assert.equal(output === invocation, mode !== 'frozen', mode);
    if (mode === 'frozen')
      assert.deepEqual(Object.getOwnPropertyDescriptors(invocation), before);
    assert.equal(output.val, '&lt;one&gt;');
    assert.equal(
      output.data.registry,
      mode === 'external' ? registry : filter.sources(root),
    );
    assert.equal(filter.sources(root)[more.filename], 'p More');
    assert.equal(item.data.registry, registry);
  }
});

test('syntax ownership limits use the projected invocation source', () => {
  const walk = require('pugneum-walker');
  const source = 'article\n  :bring';
  for (const frozen of [false, true]) {
    const target = make('p Target');
    const child = target.nodes[0];
    const key = child.filename;
    const expected = {filename: key + ' [fragment 2]', line: 2, column: 3};
    const registry = filter.sources(target);
    let reads = 0;
    Object.defineProperty(registry, key, {
      get() {
        assert.equal(this, registry);
        reads++;
        return source;
      },
    });
    child.nodes = parseAt(source, key).nodes;
    const invocation = child.nodes[0].block.nodes[0];
    const donor = make('mixin local\n  p local');
    const declaration = donor.nodes[0].nodes.pop();
    if (frozen) Object.freeze(declaration);
    const publisher = walk(donor, null, {clone: true});
    const doc = {type: 'Block', nodes: [make('p Other'), target, publisher]};
    const filters = {bring: {type: 'syntax', filter: () => [declaration]}};
    for (const resource of ['filterInvocations', 'materializedNodes']) {
      assert.throws(
        () => filter(doc, filters, {compilationLimits: {[resource]: 0}}),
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
    filter(doc, filters);
    assert.equal(reads, 1);
    assert.equal(
      filter.sources(invocation.nodes[0]),
      filter.sources(publisher),
    );
  }
});

test('syntax inherits its caller’s coordinates through the same source binding', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const filename = 'host.pg';
  const source = ':extra\narticle\n  :bring';
  for (const shared of [false, true]) {
    for (const frozen of [false, true]) {
      for (const type of ['text', 'pugneum']) {
        const sources = {[filename]: source};
        const provider = shared ? sources : {...sources};
        const part = make('p Before', provider);
        const [probe, br] = parseAt(':probe\nbr bad', filename).nodes;
        delete br.line;
        delete br.column;
        delete probe.line;
        probe.column = 7;
        const seen = [];
        const filters = {
          extra: {type, filter: () => ''},
          bring: {type: 'syntax', filter: () => [part]},
          probe: {
            type: 'text',
            filter(_, attrs, {invocation}) {
              seen.push(invocation);
              return '';
            },
          },
        };
        part.nodes.push(br);
        if (frozen) Object.freeze(part);
        const expected = {
          filename,
          source,
          line: shared ? 3 : undefined,
          column: shared ? 3 : undefined,
        };
        const check = (operation, code) =>
          assert.throws(operation, (failure) => {
            assert.equal(failure.code, 'PUGNEUM:' + code);
            for (const [key, value] of Object.entries(expected))
              assert.equal(failure[key], value, key);
            return true;
          });
        // Intercept the unlocated Tag during the returned tree's preflight.
        const astNodes = type === 'text' ? 26 : 30;
        check(
          () =>
            filter(parseAt(source, filename), filters, {
              sources,
              compilationLimits: {astNodes},
            }),
          'COMPILATION_LIMIT_EXCEEDED',
        );
        part.nodes.unshift(probe);
        const doc = filter(parseAt(source, filename), filters, {sources});
        assert.deepEqual(seen, [{...expected, column: 7}]);
        for (const tree of [doc, link.resolve(doc)])
          check(() => render(tree), 'VOID_ELEMENT_WITH_CONTENT');
        if (frozen) {
          assert.equal(br.line, undefined);
          assert.equal(probe.line, undefined);
        }
      }
    }
  }
});

test('copied syntax reads its live carrier after coordinate inheritance', () => {
  const source = 'article\n  :bring';
  for (const frozen of [false, true]) {
    const sources = {'host.pg': source};
    const part = make('p Before', sources);
    const [change, outer] = parseAt(':change\n:outer', 'host.pg').nodes;
    delete outer.line;
    outer.block = filter(
      parseAt(':text\n  input', 'host.pg'),
      {},
      {
        sources: {'host.pg': 'saved body'},
      },
    );
    part.nodes.push(change, outer);
    let seen;
    filter(
      parseAt(source, 'host.pg'),
      {
        bring: {
          type: 'syntax',
          filter: () => [frozen ? Object.freeze(part) : part],
        },
        change: {
          type: 'text',
          filter() {
            delete sources['host.pg'];
            return '';
          },
        },
        outer: {
          type: 'text',
          filter(input, attrs, context) {
            seen = context;
            return input;
          },
        },
      },
      {sources},
    );
    assert.equal(seen.invocation.line, 2);
    assert.equal(seen.invocation.source, frozen ? source : '');
    assert.equal(seen.body.source, frozen ? source : 'saved body');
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

test('a missing generated frame keeps its own invocation, body and warning', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = ':outer:middle:inner\n  input\nmixin local\n  p note';
  for (const order of ['alone', 'before', 'after']) {
    for (const split of [false, true]) {
      for (const mode of ['empty', 'updated', 'deleted']) {
        const target = make('p before');
        const child = target.nodes[0];
        const key = child.filename;
        const registry = filter.sources(target);
        registry[key] = source;
        Object.defineProperty(registry, 'unrelated.pg', {
          get() {
            assert.fail('unexpected source lookup');
          },
        });
        child.nodes = parseAt(source, key).nodes;
        const [outer] = child.nodes;
        const [middle] = outer.block.nodes;
        const doc = {type: 'Block', nodes: [target]};
        if (order === 'before') doc.nodes.unshift(make('p Other'));
        if (order === 'after') doc.nodes.push(make('p Other'));
        const filename = order === 'before' ? key + ' [fragment 2]' : key;
        const frame = mode === 'updated' ? 'Updated source' : '';
        const seen = [];
        const pass = {
          type: 'text',
          filter(input, attrs, context) {
            seen.push(context);
            return input;
          },
        };
        const filters = {
          inner: {
            type: 'text',
            filter(input) {
              if (mode === 'deleted') delete registry[key];
              else registry[key] = frame;
              return input;
            },
          },
          middle: pass,
          outer: pass,
        };
        if (split) {
          for (const block of [middle.block, outer.block]) {
            child.nodes[0] = block;
            filter(doc, filters);
          }
          child.nodes[0] = outer;
        }
        filter(doc, filters);
        assert.equal(seen.length, 2);
        for (const {invocation, body} of seen) {
          assert.equal(invocation.filename, filename);
          assert.equal(invocation.source, frame);
          assert.deepEqual(body, {
            filename,
            source: mode === 'deleted' ? source : frame,
            line: 2,
            column: 3,
          });
        }
        for (const stage of [render, link.resolve]) {
          const warnings = [];
          stage(doc, {filename: 'host.pg', warnings});
          assert.deepEqual(
            warnings.map((w) => [w.code, w.filename, w.source]),
            [['PUGNEUM:UNUSED_MIXIN', filename, frame]],
          );
        }
        const combined = filter.sources(link.assemble(doc));
        assert.equal(combined[origins][filename], 'host.pg');
        assert.equal(Object.hasOwn(combined, filename), mode !== 'deleted');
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

test('serializing a filter body leaves opaque entries for syntax reuse', () => {
  const render = require('pugneum-renderer');
  for (const serialize of [false, true]) {
    const body = parseAt('p body', 'host.pg');
    const reads = observeOptionalEntry(body.nodes[0]);
    const doc = parseAt(serialize ? ':verbatim\n:reuse' : ':reuse', 'host.pg');
    if (serialize) doc.nodes[0].block = body;
    let beforeTransfer;
    filter(doc, {
      reuse: {
        type: 'syntax',
        filter() {
          beforeTransfer = reads();
          return [body];
        },
      },
    });
    assert.equal(beforeTransfer, 0);
    const [copy] = doc.nodes.at(-1).nodes;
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
  const [outer] = parseAt(':capture', 'host.pg').nodes;
  outer.block = body;
  let received;
  const doc = filter(parseAt(':emit', 'host.pg'), {
    emit: {type: 'syntax', filter: () => [outer]},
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

test('direct and generated bodies retain accepted fields through nested validation and serialization', () => {
  const render = require('pugneum-renderer');
  for (const syntax of [false, true]) {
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
        const doc = syntax
          ? parseAt(':emit', 'host.pg')
          : {type: 'Block', nodes: [outer]};
        let seen;
        filter(doc, {
          emit: {type: 'syntax', filter: () => [outer]},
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
        assert.equal(outer.type, syntax ? 'Filter' : 'Text');
      }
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
          last.val = 'edited';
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
    assert.equal(last.val, 'edited');
    for (const check of checks) check();
  }
});

test('nested callbacks see the accepted body on direct, transferred and copied invocations', () => {
  const render = require('pugneum-renderer');
  for (const mode of ['direct', 'copy', 'transfer']) {
    for (const structured of [false, true]) {
      const [outer, inner, sibling] = parseAt(
        ':capture\n:inner\n' + (structured ? 'b original' : '| original'),
        'host.pg',
      ).nodes;
      const last = structured ? sibling.block.nodes[0] : sibling;
      outer.block = {type: 'Block', nodes: [inner, sibling]};
      if (mode === 'copy') Object.freeze(outer);
      const doc = parseAt(':give\n:again', 'host.pg');
      if (mode === 'direct') doc.nodes[0] = outer;
      let seen;
      filter(doc, {
        give: {type: 'syntax', filter: () => [outer]},
        inner: {
          type: 'text',
          filter() {
            last.val = 'edited';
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
        // A later acceptance of the consumed sibling gets its current value.
        again: {type: 'syntax', filter: () => [last]},
      });
      const expected =
        '&lt;first&gt;' + (structured ? '<b>original</b>' : 'original');
      assert.deepEqual(seen, [expected, expected], mode);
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

test('returning a foreign publisher uses the accepted invocation filename once per pass', () => {
  const render = require('pugneum-renderer');
  for (const mode of ['local', 'transfer', 'copy']) {
    const doc = parseAt(':verbatim:reuse', 'host.pg');
    const [inner] = doc.nodes[0].block.nodes;
    const result =
      mode === 'local' ? parseAt('p Fresh', 'host.pg') : make('p Fresh');
    if (mode === 'copy') Object.freeze(result);
    let reads = 0;
    let filename = 'host.pg';
    Object.defineProperty(inner, 'filename', {
      configurable: true,
      get() {
        assert.equal(this, inner);
        assert.equal(++reads, 1, mode);
        return filename;
      },
    });
    const filters = {
      reuse: {
        type: 'syntax',
        filter(input, attrs, {invocation}) {
          assert.equal(invocation.filename, filename);
          return [result];
        },
      },
    };
    if (mode !== 'local') {
      // Charge the generated Block during syntax preflight, then retry.
      assert.throws(
        () => filter(doc, filters, {compilationLimits: {astNodes: 19}}),
        {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          filename: result.nodes[0].filename,
          source: 'p Fresh',
          line: 1,
          column: 1,
        },
      );
      assert.equal(inner.type, 'Filter');
      assert.equal(reads, 1);
      reads = 0;
      filename = 'retry.pg';
    }
    filter(doc, filters);
    assert.equal(reads, 1);
    assert.equal(render(doc), '<p>Fresh</p>');
  }
});

test('nested invocation coordinates survive only the rewrites that retain them', () => {
  const render = require('pugneum-renderer');
  for (const type of ['text', 'html', 'syntax', 'pugneum', 'include']) {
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
          if (type === 'syntax') return [{type: 'Text', val: 'syntax'}];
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
      type === 'syntax'
        ? 'syntax'
        : type === 'pugneum'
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

test('structured rewrites suppress former body flags without changing syntax children', () => {
  const render = require('pugneum-renderer');
  for (const copied of [false, true]) {
    const prior = footnoteBody('first', '');
    Object.assign(prior, parseAt(':replace', 'host.pg').nodes[0]);
    if (copied) Object.freeze(prior);
    const note = footnoteBody('first', '');
    const doc = copied
      ? parseAt(':emit', 'host.pg')
      : {type: 'Block', nodes: [prior]};
    filter(doc, {
      emit: {type: 'syntax', filter: () => [prior]},
      replace: {
        type: 'syntax',
        filter: () => [...footnoteBody('first', '').nodes, note],
      },
    });
    assert.equal(render(doc), 'first  lastfirst last');
    assert.equal(note.isFootnoteBody, true);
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

test('publication observes optional entries once after successful filtering', () => {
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
    assert.equal(reads(), frozen ? 1 : 0);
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
      if (++reads > 1) throw Error('saved scalar read twice');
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
          Object.defineProperty(saved, 'val', {value: 'edited'});
          return '';
        },
      },
    },
    {sources: {[key]: 'override'}},
  );
  assert.deepEqual(seen, [1, key + ' [fragment 2]', 'p base']);
  assert.equal(saved.val, 'edited');
});

test('nested filters serialize the accepted block after its parent changes', () => {
  const render = require('pugneum-renderer');
  for (const mode of ['copy', 'direct', 'transfer']) {
    const [outer] = parseAt(':capture:inner', 'host.pg').nodes;
    const doc = parseAt(':emit', 'host.pg');
    if (mode === 'copy') Object.freeze(outer.block);
    if (mode === 'direct') doc.nodes[0] = outer;
    let seen;
    filter(doc, {
      emit: {type: 'syntax', filter: () => [outer]},
      inner: {
        type: 'text',
        filter() {
          outer.block = parseAt('b replacement', 'host.pg');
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
    assert.deepEqual(seen, ['&lt;first&gt;', '&lt;first&gt;'], mode);
    assert.equal(render(doc), '&lt;first&gt;', mode);
  }
});

test('nested traversal follows the accepted list across callbacks', () => {
  const render = require('pugneum-renderer');
  for (const mode of ['copy', 'direct', 'transfer']) {
    const [outer] = parseAt(':capture', 'host.pg').nodes;
    const body = (outer.block = parseAt(':inner\n:next', 'host.pg'));
    if (mode === 'copy') Object.freeze(body);
    const doc = parseAt(':emit', 'host.pg');
    if (mode === 'direct') doc.nodes[0] = outer;
    const calls = [];
    filter(doc, {
      emit: {type: 'syntax', filter: () => [outer]},
      inner: {
        type: 'text',
        filter() {
          calls.push('inner');
          body.nodes[1] = parseAt(':stray', 'host.pg').nodes[0];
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
      stray: {
        type: 'text',
        filter() {
          calls.push('stray');
          return 'S';
        },
      },
      capture: {type: 'html', filter: (input) => input},
    });
    assert.deepEqual(calls, ['inner', 'next'], mode);
    assert.equal(render(doc), 'IN', mode);
  }
});

test('an enclosing filter consumes the accepted children of a structured result', () => {
  const render = require('pugneum-renderer');
  for (const mode of ['direct', 'copy', 'transfer']) {
    const doc = parseAt(':capture:emit\n:reuse', 'host.pg');
    const result = parseAt(':inner\n:next\nb original', 'body.pg');
    const [inner, next, tag] = result.nodes;
    if (mode === 'direct') doc.nodes[0].block = result;
    if (mode === 'copy') Object.freeze(inner);
    const calls = [];
    filter(doc, {
      emit: {type: 'syntax', filter: () => result.nodes},
      inner: {
        type: 'text',
        filter() {
          calls.push('inner');
          result.nodes[1] = parseAt(':stray', 'body.pg').nodes[0];
          tag.name = 'i';
          return '<I>';
        },
      },
      next: {
        type: 'syntax',
        filter() {
          calls.push('next');
          return parseAt('strong\n  :text\n    <N>', 'next.pg').nodes;
        },
      },
      stray: {
        type: 'text',
        filter() {
          calls.push('stray');
          return 'S';
        },
      },
      capture: {
        type: 'html',
        filter(input, attrs, {body}) {
          calls.push([input, body.source]);
          return input;
        },
      },
      // Reaccepting the consumed sibling sees the callback's edit.
      reuse: {type: 'syntax', filter: () => [tag]},
    });
    const expected = '&lt;I&gt;<strong>&lt;N&gt;</strong><b>original</b>';
    assert.deepEqual(calls, ['inner', 'next', [expected, expected]], mode);
    assert.equal(render(doc), expected + '<i>original</i>', mode);
    assert.equal(inner.type, mode === 'copy' ? 'Filter' : 'Text');
    assert.equal(next.type, mode === 'copy' ? 'Filter' : 'Block');
  }
});

test('a nested result cannot drop a pending reference before serialization', () => {
  const render = require('pugneum-renderer');
  for (const mode of ['direct', 'copy', 'transfer']) {
    const doc = parseAt(':capture:emit', 'host.pg');
    const [capture] = doc.nodes;
    const [emit] = capture.block.nodes;
    const result = parseAt(':inner\np @[missing]', 'body.pg');
    const [inner, tag] = result.nodes;
    if (mode === 'direct') capture.block = result;
    if (mode === 'copy') Object.freeze(inner);
    const calls = [];
    const sources = {};
    const filters = {
      emit: {type: 'syntax', filter: () => result.nodes},
      inner: {
        type: 'pugneum',
        filter() {
          tag.block.nodes = parseAt('| ready', 'body.pg').nodes;
          return 'i I';
        },
      },
      capture: {
        type: 'html',
        filter(input) {
          calls.push(input);
          return input;
        },
      },
    };
    assert.throws(
      () => filter(doc, filters, {sources}),
      {
        code: 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT',
        filename: 'body.pg',
        line: 2,
        column: 3,
      },
      mode,
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(Object.keys(sources), []);
    for (const invocation of [capture, emit, inner])
      assert.equal(invocation.type, 'Filter');
    // Rollback restores the compiler's rewrites. A fresh pass accepts
    // the caller's replacement of the original reference.
    filter(doc, filters, {sources});
    assert.deepEqual(calls, ['<i>I</i><p>ready</p>']);
    assert.equal(render(doc), calls[0]);
  }
});

test('a rewritten Block keeps its accepted role through serialization', () => {
  const render = require('pugneum-renderer');
  for (const type of ['syntax', 'pugneum']) {
    for (const mode of ['list', 'direct', 'transfer', 'wrapper']) {
      const doc = make('p Seed');
      const key = doc.nodes.pop().filename;
      const wrapped = mode === 'wrapper';
      const transferred = mode === 'transfer';
      const [outer, reuse] = parseAt(':capture:emit\n:reuse', 'host.pg').nodes;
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
      if (transferred) outer.block = parseAt(':give', 'host.pg');
      doc.nodes.push(outer, reuse);
      const filename = wrapped ? key : 'body.pg';
      const seen = [];
      let pending = true;
      let edited;
      const filters = {
        give: {
          type: 'syntax',
          filter: () => [emit, ...parseAt(':edit', filename).nodes],
        },
        emit: {
          type,
          filter() {
            const source =
              (transferred ? '' : ':edit\n') +
              (pending ? 'p @[missing]' : 'p ready');
            return type === 'syntax' ? parseAt(source, filename).nodes : source;
          },
        },
        edit: {
          type: 'html',
          filter() {
            edited = wrapped ? emit.nodes[0] : emit;
            if (mode === 'list')
              edited.nodes = parseAt('| changed', filename).nodes;
            else Object.assign(edited, {type: 'Text', val: 'changed'});
            return '';
          },
        },
        capture: {
          type: 'html',
          filter(input) {
            seen.push(input);
            return input;
          },
        },
        // After consumption the same record has a fresh attachment.
        reuse: {type: 'syntax', filter: () => [edited]},
      };
      const before = Object.getOwnPropertyDescriptors(emit);
      const run = () => filter(doc, filters);
      assert.throws(
        run,
        {
          code: 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT',
          filename: type === 'syntax' ? filename : /<filter emit output #/,
          line: transferred ? 1 : 2,
          column: 3,
        },
        mode,
      );
      assert.deepEqual(seen, []);
      assert.equal(outer.type, 'Filter');
      assert.deepEqual(Object.getOwnPropertyDescriptors(emit), before);
      assert.deepEqual(Object.keys(filter.sources(doc)), [key]);
      pending = false;
      run();
      assert.deepEqual(seen, ['<p>ready</p>'], mode);
      assert.equal(render(doc), '<p>ready</p>changed', mode);
    }
  }
});

test('nested scalar rewrites keep their typed value until consumption', () => {
  const render = require('pugneum-renderer');
  for (const output of ['text', 'html', 'include']) {
    for (const mode of ['value', 'role', 'wrapped']) {
      for (const target of ['text', 'html']) {
        const doc = parseAt(':capture\n:reuse', 'host.pg');
        const [outer] = doc.nodes;
        const nested =
          output === 'include' ? 'include:text file.txt' : ':inside';
        const body = parseAt(nested + '\n:edit', 'body.pg');
        const [inner] = body.nodes;
        if (inner.file) inner.file.str = '<original>';
        const wrapped = mode === 'wrapped';
        outer.block = wrapped ? {type: 'Block', nodes: [body]} : body;
        const seen = [];
        filter(doc, {
          inside: {type: output, filter: () => '<original>'},
          edit: {
            type: 'html',
            filter() {
              if (mode === 'role')
                Object.assign(inner, parseAt('| changed', 'body.pg'));
              else inner.val = 'changed';
              return '';
            },
          },
          capture: {
            type: target,
            filter(input) {
              seen.push(input);
              return input;
            },
          },
          reuse: {type: 'syntax', filter: () => [inner]},
        });
        const escaped = '&lt;original&gt;';
        const expected =
          output === 'html' || (!wrapped && target === 'text')
            ? '<original>'
            : escaped;
        assert.deepEqual(seen, [expected], mode);
        const html =
          target === 'html'
            ? expected
            : wrapped && output !== 'html'
            ? '&amp;lt;original&amp;gt;'
            : escaped;
        assert.equal(render(doc), html + 'changed', mode);
      }
    }
  }
});

test('rewritten coordinates and line roles stay with the accepted value', () => {
  for (const type of ['text', 'html', 'syntax', 'pugneum']) {
    const doc = parseAt(':capture', 'host.pg');
    const body = parseAt('b\n  :inside\n:edit', 'body.pg');
    doc.nodes[0].block = body;
    const [inner] = body.nodes[0].block.nodes;
    const reads = [];
    let seen;
    filter(doc, {
      inside: {
        type,
        filter: () =>
          type === 'syntax'
            ? parseAt('| word', 'body.pg').nodes
            : type === 'pugneum'
            ? '| word'
            : 'word',
      },
      edit: {
        type: 'text',
        filter() {
          const flag =
            inner.type === 'Block' ? 'isFootnoteBody' : 'isFootnoteSeparator';
          for (const key of [flag, 'filename', 'line', 'column']) {
            const value = inner[key];
            Object.defineProperty(inner, key, {
              configurable: true,
              get() {
                reads.push(key);
                return value;
              },
            });
          }
          return '';
        },
      },
      capture: {
        type: 'html',
        filter(input) {
          seen = input;
          return input;
        },
      },
    });
    assert.equal(seen, '<b>word</b>');
    assert.deepEqual(reads, [], type);
  }
});

test('a nested serialization error uses the accepted filter name', () => {
  for (const mode of ['copy', 'direct', 'transfer']) {
    const [outer] = parseAt(':capture:inner', 'host.pg').nodes;
    if (mode === 'copy') Object.freeze(outer.block);
    const doc = parseAt(':emit', 'host.pg');
    if (mode === 'direct') doc.nodes[0] = outer;
    const filters = {
      emit: {type: 'syntax', filter: () => [outer]},
      inner: {
        type: 'syntax',
        filter() {
          outer.name = 'changed';
          return parseAt('p @[missing]', 'host.pg').nodes;
        },
      },
      capture: {type: 'text', filter: () => assert.fail('unexpected callback')},
    };
    assert.throws(
      () => filter(doc, filters),
      {
        code: 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT',
        message: /Filter 'capture' cannot serialize nested ReferenceLink/,
      },
      mode,
    );
  }
});

test('syntax annotation failures retain their invocation and allow retry', () => {
  const source = ':text\n  earlier\n:emit';
  for (const [key, cause, detail] of [
    ['line', null, 'null'],
    ['column', Symbol('bad'), 'Symbol(bad)'],
    ['filename', Object.create(null), '[unprintable thrown value]'],
  ]) {
    const doc = parseAt(source, 'host.pg');
    const [first, emit] = doc.nodes;
    const [mixin] = parseAt('mixin m(x)\n  p Hi', 'host.pg').nodes;
    const parameter = mixin.args[0];
    const value = parameter[key];
    let reads = 0;
    Object.defineProperty(parameter, key, {
      configurable: true,
      get() {
        if (++reads === 1) throw cause;
        return value;
      },
    });
    const run = () =>
      filter(
        doc,
        {emit: {type: 'syntax', filter: () => [mixin]}},
        {sources: {'host.pg': source}},
      );
    assert.throws(
      run,
      {
        code: 'PUGNEUM:INVALID_FILTER_OUTPUT',
        msg: "Filter 'emit' (type syntax) returned invalid AST: " + detail,
        filename: 'host.pg',
        source,
        line: 3,
        column: 1,
      },
      key,
    );
    assert.equal(reads, 1);
    assert.equal(first.type, 'Filter');
    assert.equal(emit.type, 'Filter');
    assert.equal(run(), doc);
    assert.equal(reads, 2);
    assert.equal(first.val, 'earlier');
    assert.equal(emit.nodes[0].args[0].name, 'x');
  }
});

test('registration chooses a writable destination after resolving the input origin', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const link = require('pugneum-linker');
  const text = 'mixin card\n  p Card';
  for (const timing of ['entry', 'lookup', 'replace', 'remove']) {
    const sources = {};
    const replacement = {prior: 'saved.pg'};
    let reads = 0;
    const table = {
      get 'host.pg'() {
        reads++;
        if (timing === 'remove') delete sources[origins];
        if (timing === 'replace')
          Object.defineProperty(sources, origins, {value: replacement});
        Object.preventExtensions(sources);
        return 'entry.pg';
      },
    };
    Object.defineProperty(sources, origins, {configurable: true, value: table});
    if (timing === 'entry') Object.preventExtensions(sources);
    const root = make(text, sources);
    const key = root.nodes[0].filename;
    const published = filter.sources(root);
    assert.notEqual(published, sources);
    assert.equal(reads, 1);
    assert.equal(published[key], text);
    assert.equal(published[origins][key], 'entry.pg');
    if (timing === 'replace')
      assert.equal(published[origins].prior, 'saved.pg');
    for (const original of [sources, table, replacement])
      assert.equal(Object.hasOwn(original, key), false);
    const warnings = [];
    link.resolve(root, {filename: 'entry.pg', warnings});
    assert.deepEqual(
      warnings.map((w) => [w.code, w.filename, w.source]),
      [['PUGNEUM:UNUSED_MIXIN', key, text]],
    );
  }
});
