'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('../');

test('loader cloning preserves metadata discriminators and custom getters without invoking them', () => {
  const ast = parse(lex('p Hello'));
  ast.notes = {
    type: 'FileReference',
    fullPath: 'origin.pg',
    str: 'annotation',
    raw: 'raw',
    ast: 'reference',
  };
  let reads = 0;
  ast.lazy = Object.defineProperty({value: 1}, 'type', {
    get() {
      reads++;
      return 'FileReference';
    },
  });
  Object.freeze(ast.notes);
  const copy = load(ast, {lex, parse});
  assert.deepEqual(copy.notes, ast.notes);
  assert.notEqual(copy.notes, ast.notes);
  assert.equal(Object.isFrozen(copy.notes), true);
  assert.equal(reads, 0);
  assert.equal(
    Object.getOwnPropertyDescriptor(copy.lazy, 'type').get,
    Object.getOwnPropertyDescriptor(ast.lazy, 'type').get,
  );
});

test('frozen fresh and loaded dependency references permit new owned attachments', () => {
  const source = 'include payload.txt';
  const options = {
    lex,
    parse,
    filename: '/virtual/entry.pg',
    resolve: () => '/virtual/payload.txt',
    read: () => Buffer.from('First'),
  };
  const ast = parse(lex(source, options));
  Object.freeze(ast.nodes[0].file);
  const loaded = load(ast, {...options});
  assert.equal(loaded.nodes[0].file.str, 'First');
  Object.freeze(loaded.nodes[0].file);
  const reloaded = load(loaded, {
    ...options,
    read: () => Buffer.from('Second'),
  });
  assert.equal(reloaded.nodes[0].file.str, 'Second');
  assert.equal(loaded.nodes[0].file.str, 'First');
  assert.equal(Object.hasOwn(ast.nodes[0].file, 'raw'), false);
});

test('loading decorated references owns reconstructed fields on cold and warm reads', () => {
  const obsolete = {type: 'Block', nodes: []};
  const inherited = Object.freeze({
    ast: obsolete,
    raw: Buffer.from('old'),
    get fullPath() {
      throw new Error('stale path');
    },
    get str() {
      throw new Error('stale text');
    },
  });
  function decorate(source) {
    const ast = parse(lex(source));
    for (const node of ast.nodes) Object.setPrototypeOf(node.file, inherited);
    return ast;
  }
  const input = decorate('include child.pg');
  const child = decorate('include data.txt\ninclude:text data.txt');
  Object.defineProperty(input.nodes[0], 'filename', {get: () => undefined});
  let parses = 0;
  const options = {
    lex,
    allowUncontainedPathsForTrustedInput: true,
    filename: 'entry.pg',
    parse() {
      parses++;
      return child;
    },
    dependencyCache: new Map(),
    read: () => 'fresh',
    resolve: (name) => name,
  };
  for (let pass = 0; pass < 2; pass++) {
    const file = load(input, options).nodes[0].file;
    assert.equal(file.filename, 'entry.pg');
    assert.notEqual(file.ast, obsolete);
    assert.equal(file.fullPath, 'child.pg');
    for (const node of file.ast.nodes) {
      assert.equal(node.file.ast, undefined);
      assert.equal(node.file.fullPath, 'data.txt');
      assert.equal(node.file.str, 'fresh');
      assert.equal(node.file.raw.toString(), 'fresh');
    }
  }
  assert.equal(parses, 1);
  assert.equal(input.nodes[0].file.ast, obsolete);
  assert.equal(child.nodes[0].file.raw, inherited.raw);
});

test('inherited parser children remain independent across entry, cache and attachments', () => {
  const decorate = (parsed) => {
    const result = Object.create({nodes: parsed.nodes});
    result.type = 'Block';
    result.annotation = parsed.nodes;
    return result;
  };
  const entry = decorate(parse(lex('include child.pg')));
  const child = decorate(parse(lex('include part.txt')));
  const options = {
    lex,
    parse: () => child,
    dependencyCache: new Map(),
    allowUncontainedPathsForTrustedInput: true,
    resolve: (name) => name,
    read: (name) => (name === 'part.txt' ? 'OK' : 'ignored'),
  };
  const first = load(entry, options),
    second = load(entry, options);
  for (const result of [first, second]) {
    assert.equal(result.nodes, result.annotation);
    const attached = result.nodes[0].file.ast;
    assert.equal(attached.nodes, attached.annotation);
    assert.notEqual(attached.nodes, child.nodes);
    assert.equal(attached.nodes[0].file.str, 'OK');
  }
  assert.notEqual(
    first.nodes[0].file.ast.nodes,
    second.nodes[0].file.ast.nodes,
  );
  assert.equal(Object.hasOwn(entry.nodes[0].file, 'ast'), false);
  assert.equal(Object.hasOwn(child.nodes[0].file, 'str'), false);
});

test('cold and warm loads isolate their attachments from the dependency parser', () => {
  for (const dependencyCache of [undefined, new Map()]) {
    let parsed;
    let parses = 0;
    const options = {
      lex,
      dependencyCache,
      resolve: (name) => name,
      read: (name) => (name === 'child.pg' ? 'include leaf.txt' : 'Leaf'),
      parse(tokens, opts) {
        parses++;
        parsed = parse(tokens, opts);
        parsed.metadata = {value: 'original'};
        Object.freeze(parsed.nodes[0].file);
        return parsed;
      },
    };
    const input = parse(lex('include child.pg'));
    const first = load(input, options).nodes[0].file.ast;
    assert.equal(first.nodes[0].file.str, 'Leaf');
    assert.equal(Object.hasOwn(parsed.nodes[0].file, 'fullPath'), false);
    assert.notEqual(first.nodes[0].file, parsed.nodes[0].file);
    first.metadata.value = 'edited attachment';
    assert.equal(parsed.metadata.value, 'original');
    parsed.metadata.value = 'edited parser result';
    const second = load(input, options).nodes[0].file.ast;
    assert.equal(second.metadata.value, 'original');
    assert.equal(second.nodes[0].file.str, 'Leaf');
    assert.equal(parses, dependencyCache ? 1 : 2);
  }
});

test('shared reader buffers and typed-array slices stay independent across attachments', () => {
  for (const asBuffer of [false, true]) {
    for (const dependencyCache of [undefined, new Map()]) {
      const backing = Buffer.from('xsamey');
      const shared = asBuffer
        ? backing.subarray(1, 5)
        : new Uint8Array(backing.buffer, backing.byteOffset + 1, 4);
      const options = {
        lex,
        parse,
        dependencyCache,
        resolve: (name) => name,
        read: () => shared,
      };
      const input = parse(
        lex('include:verbatim a.txt\ninclude:verbatim b.txt'),
      );
      for (let pass = 0; pass < 2; pass++) {
        const [a, b] = load(input, options).nodes.map((node) => node.file);
        a.raw[0] = 88;
        assert.equal(a.str, 'Xame');
        assert.equal(b.str, 'same');
        assert.equal(backing.toString(), 'xsamey');
        assert.notEqual(a.raw.buffer, b.raw.buffer);
        assert.equal(a.raw.byteOffset, 0);
        assert.equal(a.raw.buffer.byteLength, 4);
      }
    }
  }
});

test('graph copies charge only the bytes in ordinary filesystem attachments', (t) => {
  const clone = require('pugneum-walker/clone-graph');
  const {createCompilationContext} = require('pugneum-error');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-loader-bytes-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const filename = path.join(directory, 'entry.pg');
  fs.writeFileSync(path.join(directory, 'tiny.txt'), 'A');
  const input = parse(lex('include tiny.txt', {filename}), {filename});
  for (const dependencyCache of [undefined, new Map()]) {
    for (let pass = 0; pass < 2; pass++) {
      const loaded = load(input, {filename, lex, parse, dependencyCache});
      const file = loaded.nodes[0].file;
      const compilationContext = createCompilationContext({generatedBytes: 1});
      const copy = clone(file, {compilationContext});
      assert.equal(copy.raw.toString(), 'A');
      assert.equal(compilationContext.snapshot().used.generatedBytes, 1);
      assert.notEqual(copy.raw.buffer, file.raw.buffer);
      if (dependencyCache) {
        const [entry] = dependencyCache.values();
        assert.equal(entry.raw.buffer.byteLength, 1);
        assert.notEqual(entry.raw.buffer, file.raw.buffer);
      }
    }
  }
});

test('an edited lazy view registers only authentic diagnostic text', () => {
  for (const eager of [false, true]) {
    for (const dependencyCache of [undefined, new Map()]) {
      const sources = {};
      const source =
        'include:verbatim file.txt' + (eager ? '\ninclude file.txt' : '');
      const options = {
        lex,
        parse,
        sources,
        dependencyCache,
        resolve: (name) => name,
        read: () => 'First',
      };
      const {nodes} = load(parse(lex(source)), options);
      assert.equal(Object.hasOwn(sources, 'file.txt'), eager);
      nodes[0].file.raw[0] = 88;
      assert.equal(nodes[0].file.str, 'Xirst');
      assert.equal(sources['file.txt'], 'First');
      if (eager) assert.equal(nodes[1].file.str, 'First');
    }
  }
  for (const invalid of [0xff, 0]) {
    const sources = {};
    const input = parse(lex('include:binary bytes.bin'));
    const file = load(input, {
      lex,
      parse,
      sources,
      resolve: (name) => name,
      read: () => Buffer.from([invalid]),
    }).nodes[0].file;
    file.raw[0] = 65;
    assert.equal(file.str, 'A');
    assert.equal(Object.hasOwn(sources, 'bytes.bin'), false);
  }
});

test('mutating one lazy raw attachment cannot alter cached source for later loads', () => {
  const dependencyCache = new Map();
  const options = {
    lex,
    parse,
    dependencyCache,
    filename: '/virtual/entry.pg',
    resolve: () => '/virtual/payload.txt',
    read: () => Buffer.from('First'),
  };
  const run = (source, settings = options) =>
    load(parse(lex(source, settings)), {...settings}).nodes[0].file;
  const first = run('include:verbatim payload.txt');
  first.raw[0] = 88;
  assert.equal(first.str, 'Xirst');
  const warm = run('include payload.txt');
  const cold = run('include payload.txt', {
    ...options,
    dependencyCache: new Map(),
  });
  assert.deepEqual(warm.raw, cold.raw);
  assert.equal(warm.str, cold.str);
  assert.equal(warm.str, 'First');
});

test('physical dependency text supersedes only its matching generated origin', () => {
  const {sourceOrigin, merge} = require('pugneum-error/source-registry');
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  for (const [name, source] of [
    ['child.pg', 'p Child'],
    ['child.txt', 'Child'],
  ]) {
    const origins = {[name]: 'old.pg', 'kept.pg': 'kept-origin.pg'};
    const sources = {[name]: 'old', [originKey]: origins};
    const peer = {[name]: 'independent generated text', [originKey]: origins};
    load(parse(lex('include ' + name)), {
      lex,
      parse,
      sources,
      resolve: (name) => name,
      read: () => source,
    });
    assert.equal(sources[name], source);
    assert.equal(sourceOrigin(sources, name), name);
    assert.equal(sourceOrigin(merge(sources), name), name);
    assert.equal(sourceOrigin(sources, 'kept.pg'), 'kept-origin.pg');
    assert.equal(sourceOrigin(peer, name), 'old.pg');
  }
});

test('lazy physical source origins roll back with their guarded writer', () => {
  const {sourceOrigin} = require('pugneum-error/source-registry');
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  const readLazy = Symbol.for('pugneum.readLazySource');
  for (const [kind, nested] of ['mutable', 'frozen', 'reader'].flatMap((kind) =>
    ['none', 'rollback', 'commit'].map((nested) => [kind, nested]),
  )) {
    const name = 'data.txt';
    const origins = {[name]: 'generator.pg'};
    const sources = {[name]: 'old', [originKey]: origins};
    if (kind === 'frozen') Object.freeze(origins);
    if (kind === 'reader')
      Object.defineProperty(sources, originKey, {get: () => origins});
    const options = {
      lex,
      parse,
      sources,
      resolve: (name) => name,
      read: () => 'fresh',
    };
    const loaded = load(
      parse(lex('include:text data.txt\ninclude:text data.txt')),
      options,
    );
    const [outer, inner] = loaded.nodes.map((node) => node.file);
    const undo = [];
    const read = (file, undo) =>
      Object.getOwnPropertyDescriptor(file, 'str').get[readLazy](file, undo);
    assert.equal(sourceOrigin(sources, name), 'generator.pg');
    assert.equal(read(outer, undo), 'fresh');
    assert.equal(sourceOrigin(sources, name), name);
    if (nested !== 'none') {
      const innerUndo = [];
      assert.equal(read(inner, innerUndo), 'fresh');
      if (nested === 'rollback') innerUndo.pop()();
    }
    undo.pop()();
    assert.equal(
      sourceOrigin(sources, name),
      nested === 'commit' ? name : 'generator.pg',
    );
    assert.equal(sources[name], nested === 'commit' ? 'fresh' : 'old');
    assert.equal(read(outer), 'fresh');
    assert.equal(sourceOrigin(sources, name), name);
  }
});

test('delayed physical source publication commits text and provenance together', () => {
  const {sourceOrigin} = require('pugneum-error/source-registry');
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  for (const locked of [false, true]) {
    const name = 'data.txt';
    const sources = {[name]: 'old', [originKey]: {[name]: 'generator.pg'}};
    const file = load(parse(lex('include:text data.txt')), {
      lex,
      parse,
      sources,
      resolve: (name) => name,
      read: () => 'physical',
    }).nodes[0].file;
    if (locked)
      Object.defineProperty(sources, name, {
        writable: false,
        configurable: false,
      });
    Object.preventExtensions(sources);
    if (locked) {
      assert.throws(() => file.str, TypeError);
      assert.equal(sources[name], 'old');
      assert.equal(sourceOrigin(sources, name), 'generator.pg');
    } else {
      assert.equal(file.str, 'physical');
      assert.equal(sources[name], 'physical');
      assert.equal(sourceOrigin(sources, name), name);
    }
  }
});

test('current lazy revisions refresh shared diagnostics and older views cannot overwrite them', () => {
  const {sourceOrigin} = require('pugneum-error/source-registry');
  const sources = {
    [Symbol.for('pugneum.generatedSourceOrigins')]: {
      'data.txt': 'generator.pg',
    },
  };
  let bytes = Buffer.from('old');
  const options = {
    lex,
    parse,
    sources,
    resolve: (name) => name,
    read: () => bytes,
  };
  const run = (kind) =>
    load(parse(lex(kind + ' data.txt')), options).nodes[0].file;
  const old = run('include:text');
  run('include');
  assert.equal(sources['data.txt'], 'old');
  assert.equal(sourceOrigin(sources, 'data.txt'), 'data.txt');
  bytes = Buffer.from('new');
  const fresh = run('include:text');
  fresh.raw[0] = 88;
  assert.equal(fresh.str, 'Xew');
  assert.equal(old.str, 'old');
  assert.equal(sources['data.txt'], 'new');
  bytes = Buffer.from('next');
  const stale = run('include:text');
  bytes = Buffer.from('latest');
  run('include');
  assert.equal(stale.str, 'next');
  assert.equal(sources['data.txt'], 'latest');
  assert.equal(sourceOrigin(sources, 'data.txt'), 'data.txt');
  bytes = Buffer.from([0xff]);
  const binary = run('include:text');
  binary.raw[0] = 65;
  assert.equal(binary.str, 'A');
  assert.equal(Object.hasOwn(sources, 'data.txt'), false);
  assert.equal(sourceOrigin(sources, 'data.txt'), 'data.txt');
});

test('pending paths remain reserved for independent filter calls on the same map', () => {
  const filter = require('pugneum-filterer');
  const pending = '<filter make output #1 from host.pg:1:1>';
  const selected = '<filter make output #2 from host.pg:1:1>';
  for (const binary of [false, true]) {
    const sources = {};
    const root = load(parse(lex('include:later data.txt')), {
      lex,
      parse,
      sources,
      resolve: () => pending,
      read: () => (binary ? Buffer.from([0xff]) : 'physical'),
    });
    const filename = 'host.pg';
    const fragment = filter(
      parse(lex(':make', {filename}), {filename}),
      {make: {type: 'pugneum', filter: () => 'p generated'}},
      {sources},
    );
    assert.equal(fragment.nodes[0].filename, selected);
    assert.equal(Object.hasOwn(sources, pending), false);
    filter(
      root,
      {later: {type: 'text', binary, filter: () => 'ok'}},
      {sources},
    );
    assert.equal(Object.hasOwn(sources, selected), false);
    assert.equal(filter.sources(fragment)[selected], 'p generated');
    assert.equal(Object.hasOwn(filter.sources(fragment), pending), false);
    assert.equal(sources[pending], binary ? undefined : 'physical');
  }
});

test('independent loader installations share current source publication and rollback', (t) => {
  const filter = require('pugneum-filterer');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-loader-copies-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  for (const name of ['loader', 'walker', 'error']) {
    const manifest = require.resolve('pugneum-' + name + '/package.json');
    const target = path.join(directory, 'node_modules', 'pugneum-' + name);
    fs.mkdirSync(target, {recursive: true});
    for (const file of ['package.json', ...require(manifest).files])
      fs.copyFileSync(
        path.join(path.dirname(manifest), file),
        path.join(target, file),
      );
  }
  const separate = require(
    path.join(directory, 'node_modules', 'pugneum-loader'),
  );
  assert.notEqual(separate, load);
  for (const [first, second] of [
    [load, load],
    [load, separate],
    [separate, load],
  ]) {
    for (const nested of ['pending', 'binary', 'failed']) {
      const sources = {'data.txt': 'before'};
      function read(loader, value) {
        return loader(parse(lex('include:check data.txt')), {
          lex,
          parse,
          sources,
          resolve: (name) => name,
          read: () => value,
        });
      }
      const outer = read(first, 'outer');
      const original = outer.nodes[0].file;
      let replacement;
      function attempt(root, callback, binary = false) {
        return filter(
          root,
          {check: {type: 'text', binary, filter: callback}},
          {sources},
        );
      }
      assert.throws(
        () =>
          attempt(outer, () => {
            const inner = read(second, 'inner');
            replacement = inner.nodes[0].file;
            if (nested === 'binary') attempt(inner, () => 'ok', true);
            if (nested === 'failed')
              assert.throws(
                () =>
                  attempt(inner, () => {
                    throw Error('inner failure');
                  }),
                {code: 'PUGNEUM:FILTER_ERROR'},
              );
            assert.equal(sources['data.txt'], 'outer');
            throw Error('outer failure');
          }),
        {code: 'PUGNEUM:FILTER_ERROR'},
      );
      assert.equal(sources['data.txt'], 'before');
      assert.equal(original.str, 'outer');
      assert.equal(sources['data.txt'], 'before');
      assert.equal(replacement.str, 'inner');
      assert.equal(sources['data.txt'], 'inner');
    }
    for (const freshKind of ['include', 'include:text']) {
      for (const rollback of [false, true]) {
        const sources = {'data.txt': 'before'};
        const read = (loader, kind, value) =>
          loader(parse(lex(kind + ' data.txt')), {
            lex,
            parse,
            sources,
            resolve: (name) => name,
            read: () => value,
          });
        const oldRoot = read(
          first,
          rollback ? 'include:fail' : 'include:text',
          'old',
        );
        const old = oldRoot.nodes[0].file;
        const publish = () => {
          const fresh = read(second, freshKind, 'new').nodes[0].file;
          assert.equal(fresh.str, 'new');
          assert.equal(sources['data.txt'], 'new');
        };
        if (rollback)
          assert.throws(
            () =>
              filter(
                oldRoot,
                {
                  fail: {
                    type: 'text',
                    filter(input) {
                      assert.equal(input, 'old');
                      publish();
                      throw Error('outer failure');
                    },
                  },
                },
                {sources},
              ),
            {code: 'PUGNEUM:FILTER_ERROR'},
          );
        else publish();
        assert.equal(sources['data.txt'], 'new');
        assert.equal(old.str, 'old');
        assert.equal(sources['data.txt'], 'new');
      }
    }
  }
});

test('reloading binary dependencies preserves lazy input and reconstructs fresh attachments', () => {
  for (const bytes of [Buffer.from([0xff, 0, 65]), Buffer.from('valid text')]) {
    const source = 'include:binary payload.bin';
    const filename = '/virtual/entry.pg';
    const filePath = '/virtual/payload.bin';
    let reads = 0;
    const options = () => ({
      source,
      filename,
      lex,
      parse,
      warnings: [],
      sources: {},
      resolve: () => filePath,
      read: () => {
        reads++;
        return Buffer.from(bytes);
      },
    });
    const firstOptions = options(),
      secondOptions = options();
    const original = load(parse(lex(source, {filename})), firstOptions);
    const file = original.nodes[0].file;
    const descriptor = Object.getOwnPropertyDescriptor(file, 'str');
    const marker = Symbol('custom');
    const metadata = {value: 'retained'};
    Object.defineProperty(file, marker, {value: metadata, enumerable: false});
    file.metadata = metadata;
    const reloaded = load(original, secondOptions);
    const next = reloaded.nodes[0].file;
    assert.equal(reads, 2);
    assert.deepEqual(next.raw, bytes);
    assert.notEqual(next.raw, file.raw);
    assert.equal(
      typeof Object.getOwnPropertyDescriptor(next, 'str').get,
      'function',
    );
    assert.deepEqual(Object.getOwnPropertyDescriptor(file, 'str'), descriptor);
    assert.equal(Object.hasOwn(firstOptions.sources, filePath), false);
    assert.equal(Object.hasOwn(secondOptions.sources, filePath), false);
    assert.equal(next[marker], next.metadata);
    assert.notEqual(next.metadata, metadata);
    if (bytes[0] === 0xff)
      assert.throws(() => next.str, {code: 'PUGNEUM:INVALID_UTF8'});
    else {
      assert.equal(next.str, 'valid text');
      assert.equal(secondOptions.sources[filePath], 'valid text');
    }
    assert.equal(Object.hasOwn(firstOptions.sources, filePath), false);
    assert.deepEqual(Object.getOwnPropertyDescriptor(file, 'str'), descriptor);
    next.raw[0] = 0;
    assert.deepEqual(file.raw, bytes);
  }
});

test('reloading skips obsolete payload keys while preserving syntax provenance and metadata', () => {
  for (const size of [64, 64 * 1024, 1024 * 1024]) {
    const source =
      'mixin show(x)\n  p(title="#{x}") Text\ninclude:binary payload.bin';
    const filename = '/virtual/entry.pg';
    const options = {
      source,
      filename,
      lex,
      parse,
      warnings: [],
      resolve: () => '/virtual/payload.bin',
      read: () => Buffer.alloc(size, 65),
    };
    const original = load(parse(lex(source, {filename})), {...options});
    const attribute = original.nodes[0].block.nodes[0].attrs[0];
    const file = original.nodes[1].file;
    const ownKeys = Reflect.ownKeys,
      keys = Object.keys;
    let payloadKeys = 0;
    let result;
    Reflect.ownKeys = (value) => {
      if (value === file.raw) payloadKeys++;
      return ownKeys(value);
    };
    Object.keys = (value) => {
      if (value === file.raw) payloadKeys++;
      return keys(value);
    };
    try {
      result = load(original, {...options});
    } finally {
      Reflect.ownKeys = ownKeys;
      Object.keys = keys;
    }
    assert.equal(payloadKeys, 0);
    assert.deepEqual(result.nodes[1].file.raw, file.raw);
    assert.notEqual(result.nodes[1].file.raw, file.raw);
    const copiedAttribute = result.nodes[0].block.nodes[0].attrs[0];
    for (const symbol of Object.getOwnPropertySymbols(attribute)) {
      assert.deepEqual(
        Object.getOwnPropertyDescriptor(copiedAttribute, symbol),
        Object.getOwnPropertyDescriptor(attribute, symbol),
      );
    }
    assert.equal(
      typeof Object.getOwnPropertyDescriptor(file, 'str').get,
      'function',
    );
  }
});
