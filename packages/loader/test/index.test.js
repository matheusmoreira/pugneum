'use strict';

var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');
var {test, describe} = require('node:test');
const createTempDirectory = require('../../../test/helpers/create-temp-directory');

var walk = require('pugneum-walker');
var lex = require('pugneum-lexer');
var parse = require('pugneum-parser');
var load = require('../');
var readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

function parseSource(source, filename) {
  const options = filename === undefined ? {source} : {filename, source};
  return parse(lex(source, options), options);
}

function findNode(ast, type) {
  let found;
  walk(
    ast,
    function (node, replace, control) {
      if (node.type === type) {
        found = node;
        control.stop();
      }
    },
    {includeDependencies: true},
  );
  return found;
}

describe('public documentation', () => {
  test('documents inferred confinement and its trusted-input opt-out', () => {
    assert.match(readme, /entry file's directory becomes the stable boundary/);
    assert.match(readme, /`allowUncontainedPathsForTrustedInput: true`/);
    assert.match(readme, /cannot be combined with\s+`basedir`/);
    assert.match(readme, /Installed\s+`@`-prefixed libraries remain available/);
  });

  test('documents strict text decoding and the binary exception', () => {
    assert.match(readme, /`load\.decodeSource\(value, filename\?\)`/);
    assert.match(readme, /`PUGNEUM:INVALID_UTF8`/);
    assert.match(readme, /`PUGNEUM:DISALLOWED_SOURCE_CONTROL`/);
    assert.match(readme, /zero-based `byteOffset`/);
    assert.match(readme, /binary include filter can therefore consume `raw`/);
  });

  test('documents the shared compilation budget boundary', () => {
    assert.match(readme, /`compilationLimits`/);
    assert.match(readme, /`compilationContext`/);
    assert.match(readme, /`COMPILATION_LIMIT_EXCEEDED`/);
  });
});

test('pugneum-loader', (t) => {
  let filename = __dirname + '/foo.pg';
  let source = fs.readFileSync(filename, 'utf8');
  let ast = parseSource(source, filename);

  ast = load(ast, {lex, parse});

  ast = walk(
    ast,
    function (node) {
      if (node.filename) node.filename = path.basename(node.filename);
      if (node.fullPath) node.fullPath = path.basename(node.fullPath);
      if (node.attrs) {
        node.attrs.forEach(function (attr) {
          if (attr.filename) attr.filename = path.basename(attr.filename);
        });
      }
    },
    {includeDependencies: true},
  );

  t.assert.snapshot(ast);
});

describe('option validation', () => {
  test('throws if options is not an object', () => {
    assert.throws(
      () => load({type: 'Block', nodes: []}, 'bad'),
      /options must be an object/,
    );
  });

  test('throws if lex is not a function', () => {
    assert.throws(
      () => load({type: 'Block', nodes: []}, {lex: 'bad', parse}),
      /lex.*function/,
    );
  });

  test('throws if parse is not a function', () => {
    assert.throws(
      () => load({type: 'Block', nodes: []}, {lex, parse: 42}),
      /parse.*function/,
    );
  });

  for (const invalid of [null, [], 42]) {
    test('rejects option container ' + JSON.stringify(invalid), () => {
      assert.throws(
        () => load({type: 'Block', nodes: []}, invalid),
        /options must be an object/,
      );
    });
  }

  for (const name of ['resolve', 'read', 'canonicalize']) {
    for (const invalid of [null, false, '', 0]) {
      test(`rejects ${name}=${JSON.stringify(
        invalid,
      )} before traversal`, () => {
        assert.throws(
          () =>
            load(
              {type: 'Block', nodes: []},
              Object.assign({lex, parse}, {[name]: invalid}),
            ),
          new RegExp(name + '.*function'),
        );
      });
    }
  }

  for (const invalid of [null, {}, [], new Set()]) {
    test(`rejects dependencyCache=${Object.prototype.toString.call(
      invalid,
    )}`, () => {
      assert.throws(
        () =>
          load(
            {type: 'Block', nodes: []},
            {lex, parse, dependencyCache: invalid},
          ),
        /dependencyCache must be a Map/,
      );
    });
  }

  for (const invalid of [null, 'def', {}, ['definition'], new Array(1)]) {
    test(`rejects mixinContext=${JSON.stringify(invalid)}`, () => {
      assert.throws(
        () =>
          load({type: 'Block', nodes: []}, {lex, parse, mixinContext: invalid}),
        /mixinContext.*"def" or "call"/,
      );
    });
  }

  test('undefined optional hooks select their defaults', () => {
    const ast = parseSource('include bing.pg', __dirname + '/test.pg');
    const loaded = load(ast, {
      lex,
      parse,
      resolve: undefined,
      read: undefined,
      canonicalize: undefined,
    });
    assert.match(findNode(loaded, 'Include').file.fullPath, /bing\.pg$/);
  });

  for (const invalid of [NaN, Infinity, -1, 1.5, '2', 257]) {
    test('rejects maxLoadDepth=' + String(invalid), () => {
      assert.throws(
        () =>
          load({type: 'Block', nodes: []}, {lex, parse, maxLoadDepth: invalid}),
        /maxLoadDepth.*0 through 256/,
      );
    });
  }

  for (const invalid of [null, 0, 'true', {}, []]) {
    test(`rejects allowUncontainedPathsForTrustedInput=${JSON.stringify(
      invalid,
    )}`, () => {
      assert.throws(
        () =>
          load(
            {type: 'Block', nodes: []},
            Object.assign(
              {lex, parse},
              {allowUncontainedPathsForTrustedInput: invalid},
            ),
          ),
        /allowUncontainedPathsForTrustedInput.*boolean/,
      );
    });
  }

  test('rejects a trusted-path opt-out combined with basedir', () => {
    assert.throws(
      () =>
        load(
          {type: 'Block', nodes: []},
          {
            lex,
            parse,
            basedir: __dirname,
            allowUncontainedPathsForTrustedInput: true,
          },
        ),
      /allowUncontainedPathsForTrustedInput.*basedir/,
    );
  });

  for (const name of ['basedir', 'filename', 'source']) {
    for (const invalid of [null, false, 42, {}]) {
      test(`rejects ${name}=${JSON.stringify(invalid)}`, () => {
        assert.throws(
          () =>
            load(
              {type: 'Block', nodes: []},
              Object.assign({lex, parse}, {[name]: invalid}),
            ),
          new RegExp(name + '.*string'),
        );
      });
    }
  }

  for (const [label, sources] of [
    ['null', null],
    ['array', []],
    ['non-extensible object', Object.preventExtensions({})],
  ]) {
    test(`rejects a ${label} sources registry`, () => {
      assert.throws(
        () => load({type: 'Block', nodes: []}, {lex, parse, sources}),
        /sources must be (?:a non-null, non-array object|extensible)/,
      );
    });
  }

  test('nested loads keep validated options regardless of property visibility', () => {
    for (const visibility of ['inherited', 'hidden', 'ordinary']) {
      const sources = {};
      const warnings = [];
      let reads = 0;
      const settings = {
        lex,
        parse,
        sources,
        warnings,
        resolve: (id) => path.resolve(id),
        read(id, options) {
          assert.equal(options.extension, 'custom');
          return id === path.resolve('outer.pg')
            ? 'include inner.pg'
            : 'p(title=“test”) ok';
        },
      };
      const options = {extension: 'custom'};
      if (visibility === 'inherited') Object.setPrototypeOf(options, settings);
      else
        for (const [key, value] of Object.entries(settings))
          Object.defineProperty(options, key, {
            value,
            enumerable: visibility === 'ordinary',
          });
      Object.defineProperty(options, 'maxLoadDepth', {
        enumerable: visibility === 'ordinary',
        get() {
          reads++;
          return 2;
        },
      });
      load(parseSource('include outer.pg'), Object.freeze(options));
      assert.equal(reads, 1);
      assert.equal(sources[path.resolve('inner.pg')], 'p(title=“test”) ok');
      assert.deepEqual(
        warnings.map((w) => w.code),
        ['PUGNEUM:TYPOGRAPHIC_QUOTE_DELIMITER'],
      );
    }
  });

  test('a non-enumerable zero depth limit stops before resolving a file', () => {
    const options = {
      lex,
      parse,
      resolve: () => assert.fail('unexpected lookup'),
    };
    Object.defineProperty(options, 'maxLoadDepth', {value: 0});
    assert.throws(() => load(parseSource('include outer.pg'), options), {
      code: 'PUGNEUM:LOAD_DEPTH_EXCEEDED',
    });
  });

  test('creating the source map requires a writable output property', () => {
    const options = Object.seal({lex, parse, sources: undefined});
    load(parseSource('p Text'), options);
    assert.deepEqual(options.sources, Object.create(null));
    const fixed = Object.defineProperty({lex, parse}, 'sources', {
      value: undefined,
    });
    assert.throws(
      () => load(parseSource('p Text'), fixed),
      /options must permit the sources output property/,
    );
  });

  test('a frozen options bag works when its output map is supplied', () => {
    const sources = {};
    const options = Object.freeze({lex, parse, sources});
    load({type: 'Block', nodes: []}, options);
    assert.strictEqual(options.sources, sources);
  });
});

describe('source registry and input ownership', () => {
  test('loads the input tree in place', () => {
    const ast = parseSource('p public', 'public.pg');
    assert.strictEqual(load(ast, {lex, parse}), ast);
  });

  test('preserves a supplied map while refreshing root and dependency text', () => {
    const filename = path.join(__dirname, 'entry.pg');
    const source = 'include bing.pg';
    const ast = parseSource(source, filename);
    const sources = Object.assign(Object.create(null), {
      kept: 'caller-owned',
      [filename]: 'stale entry text',
    });
    const options = {lex, parse, filename, source, sources};

    const loaded = load(ast, options);
    const include = findNode(loaded, 'Include');

    assert.strictEqual(options.sources, sources);
    assert.equal(sources.kept, 'caller-owned');
    assert.equal(sources[filename], source);
    assert.equal(
      sources[include.file.fullPath],
      fs.readFileSync(include.file.fullPath, 'utf8'),
    );
    assert.strictEqual(ast, loaded);
  });

  test('refreshed root text supplies the diagnostic frame', () => {
    const filename = path.join(__dirname, 'entry.pg');
    const source = 'include definitely-missing.pg';
    const sources = {[filename]: 'p stale'};

    assert.throws(
      () =>
        load(parseSource(source, filename), {
          lex,
          parse,
          filename,
          source,
          sources,
        }),
      (err) =>
        err.code === 'PUGNEUM:LOAD_ERROR' &&
        err.source === source &&
        /include definitely-missing\.pg/.test(err.message) &&
        !/p stale/.test(err.message),
    );
  });

  test('foreign loader diagnostics use only that filename’s own source', () => {
    const source = 'include part.pg';
    const filename = 'foreign.pg';
    for (const mapped of [undefined, '', source]) {
      const sources = Object.create({[filename]: 'wrong inherited frame'});
      if (mapped !== undefined) sources[filename] = mapped;
      assert.throws(
        () =>
          load(parseSource(source, filename), {
            lex,
            parse,
            filename: 'entry.pg',
            source: 'wrong entry frame',
            sources,
            resolve() {
              throw new Error('lookup failed');
            },
          }),
        (failure) => {
          assert.equal(failure.code, 'PUGNEUM:LOAD_ERROR');
          assert.equal(failure.filename, filename);
          assert.equal(failure.source, mapped || '');
          return true;
        },
      );
    }
  });
});

describe('AST boundary', () => {
  const dependencyKinds = [
    ['Include', 'include child.pg'],
    ['RawInclude', 'include child.txt'],
    ['Extends', 'extends child.pg'],
  ];
  const malformedFiles = [
    ['missing', (node) => delete node.file],
    ['null', (node) => (node.file = null)],
    ['scalar', (node) => (node.file = 42)],
    ['wrong node type', (node) => (node.file = {type: 'Text', val: ''})],
  ];

  for (const [type, source] of dependencyKinds) {
    for (const [shape, mutate] of malformedFiles) {
      test(`${type} with ${shape} file is a located INVALID_AST`, () => {
        const filename = path.join(__dirname, 'malformed.pg');
        const ast = parseSource(source, filename);
        mutate(findNode(ast, type));

        assert.throws(
          () => load(ast, {lex, parse, filename, source}),
          (err) => {
            assert.equal(err.code, 'PUGNEUM:INVALID_AST');
            assert.equal(err.filename, filename);
            assert.equal(err.line, 1);
            assert.equal(err.source, source);
            assert.match(err.msg, /file/);
            assert.match(err.message, new RegExp(source.replace('.', '\\.')));
            assert.ok(Object.hasOwn(err, 'cause'));
            return true;
          },
        );
      });
    }
  }
});

describe('path resolution', () => {
  test('throws FILENAME_REQUIRED for relative path without filename', () => {
    var ast = parseSource('include foo.pg');
    assert.throws(
      () => load(ast, {lex, parse}),
      (err) =>
        err.code === 'PUGNEUM:FILENAME_REQUIRED' &&
        /filename.*required/.test(err.message),
    );
  });

  test('throws BASEDIR_REQUIRED for absolute path without basedir', () => {
    var ast = parseSource('include /foo.pg', 'test.pg');
    assert.throws(
      () => load(ast, {lex, parse}),
      (err) =>
        err.code === 'PUGNEUM:BASEDIR_REQUIRED' &&
        /basedir.*required/.test(err.message),
    );
  });

  test('throws LOAD_ERROR for missing file', () => {
    var filename = __dirname + '/test.pg';
    var ast = parseSource('include nonexistent.pg', filename);
    assert.throws(
      () => load(ast, {lex, parse}),
      (err) => err.code === 'PUGNEUM:LOAD_ERROR' && /ENOENT/.test(err.message),
    );
  });

  test('throws PATH_ESCAPE for absolute path escaping basedir', () => {
    var filename = __dirname + '/test.pg';
    var basedir = __dirname;
    var ast = parseSource('include /../../etc/passwd', filename);
    assert.throws(
      () => load(ast, {lex, parse, basedir}),
      (err) =>
        err.code === 'PUGNEUM:PATH_ESCAPE' &&
        /escapes project root/.test(err.message),
    );
  });

  test('absolute path within basedir loads successfully', () => {
    var filename = __dirname + '/test.pg';
    var basedir = __dirname;
    var loaded = load(parseSource('include /bing.pg', filename), {
      lex,
      parse,
      basedir,
    });
    assert.equal(
      findNode(loaded, 'Include').file.fullPath,
      fs.realpathSync(path.join(basedir, 'bing.pg')),
    );
  });

  test('throws PATH_ESCAPE for relative path escaping basedir (default-deny)', () => {
    // Default-deny containment: a relative include must not climb out of the
    // project root. ../../etc/passwd from a file in basedir escapes and must
    // be rejected, not silently read.
    var filename = __dirname + '/test.pg';
    var basedir = __dirname;
    var ast = parseSource('include ../../../../etc/passwd', filename);
    assert.throws(
      () => load(ast, {lex, parse, basedir}),
      (err) =>
        err.code === 'PUGNEUM:PATH_ESCAPE' &&
        /escapes project root/.test(err.message),
    );
  });

  test('relative path within basedir loads successfully', () => {
    var filename = __dirname + '/test.pg';
    var basedir = __dirname;
    var loaded = load(parseSource('include bing.pg', filename), {
      lex,
      parse,
      basedir,
    });
    assert.equal(
      findNode(loaded, 'Include').file.fullPath,
      fs.realpathSync(path.join(basedir, 'bing.pg')),
    );
  });

  test('an omitted basedir confines relative loads to the entry directory', () => {
    const root = createTempDirectory('loader-entry-root-');
    const entryDirectory = path.join(root, 'site');
    fs.mkdirSync(entryDirectory);
    fs.writeFileSync(path.join(root, 'secret.pg'), 'p secret');
    const filename = path.join(entryDirectory, 'page.pg');
    const source = 'include ../secret.pg';

    try {
      assert.throws(
        () => load(parseSource(source, filename), {lex, parse}),
        (err) =>
          err.code === 'PUGNEUM:PATH_ESCAPE' &&
          err.filename === filename &&
          err.line === 1,
      );
    } finally {
      fs.rmSync(root, {recursive: true, force: true});
    }
  });

  test('trusted input can opt out of the inferred entry boundary explicitly', () => {
    const root = createTempDirectory('loader-trusted-');
    const entryDirectory = path.join(root, 'site');
    fs.mkdirSync(entryDirectory);
    fs.writeFileSync(path.join(root, 'shared.pg'), 'p shared');
    const filename = path.join(entryDirectory, 'page.pg');
    const source = 'include ../shared.pg';

    try {
      const loaded = load(parseSource(source, filename), {
        lex,
        parse,
        allowUncontainedPathsForTrustedInput: true,
      });
      assert.equal(findNode(loaded, 'Text').val, 'shared');
      assert.equal(
        findNode(loaded, 'Include').file.fullPath,
        path.join(root, 'shared.pg'),
      );
    } finally {
      fs.rmSync(root, {recursive: true, force: true});
    }
  });

  test('the inferred entry boundary rejects a symlink to an outside target', (t) => {
    const entryDirectory = createTempDirectory('loader-entry-symlink-');
    const outside = createTempDirectory('loader-outside-');
    fs.writeFileSync(path.join(outside, 'secret.pg'), 'p secret');
    try {
      fs.symlinkSync(outside, path.join(entryDirectory, 'escape'), 'dir');
    } catch (error) {
      fs.rmSync(entryDirectory, {recursive: true, force: true});
      fs.rmSync(outside, {recursive: true, force: true});
      if (['EACCES', 'ENOTSUP', 'EPERM'].includes(error.code)) {
        t.skip(`symlinks are unavailable on this runner (${error.code})`);
        return;
      }
      throw error;
    }

    try {
      const filename = path.join(entryDirectory, 'entry.pg');
      const source = 'include escape/secret.pg';
      assert.throws(
        () => load(parseSource(source, filename), {lex, parse}),
        (err) => err.code === 'PUGNEUM:PATH_ESCAPE',
      );
    } finally {
      fs.rmSync(entryDirectory, {recursive: true, force: true});
      fs.rmSync(outside, {recursive: true, force: true});
    }
  });

  test('direct resolution applies the same inferred boundary and opt-out', () => {
    const filename = path.join(__dirname, 'nested', 'entry.pg');
    assert.throws(
      () => load.resolve('../outside.pg', filename, {}),
      (err) => err.code === 'PUGNEUM:PATH_ESCAPE',
    );
    assert.equal(
      load.resolve('../outside.pg', filename, {
        allowUncontainedPathsForTrustedInput: true,
      }),
      path.join(__dirname, 'outside.pg'),
    );
  });

  test('throws PATH_ESCAPE for sibling-prefix absolute path', () => {
    // basedir /x must not be escaped by /../x-evil — the containment check
    // requires a path separator after the base, so a sibling whose name shares
    // the base prefix is rejected.
    var base = createTempDirectory('loader-base-');
    var evil = base + '-evil';
    fs.mkdirSync(evil, {recursive: true});
    fs.writeFileSync(evil + '/secret.pg', 'p secret');
    try {
      var filename = base + '/test.pg';
      var ast = parseSource(
        'include /../' + path.basename(evil) + '/secret.pg',
        filename,
      );
      assert.throws(
        () => load(ast, {lex, parse, basedir: base}),
        (err) => err.code === 'PUGNEUM:PATH_ESCAPE',
      );
    } finally {
      fs.rmSync(base, {recursive: true, force: true});
      fs.rmSync(evil, {recursive: true, force: true});
    }
  });

  test('throws PATH_ESCAPE when a symlink inside basedir points outside it', () => {
    // The containment check uses realpath, so a symlink that lives inside
    // basedir but resolves outside it cannot be used to escape the sandbox.
    var base = createTempDirectory('loader-sym-');
    var outside = createTempDirectory('loader-out-');
    fs.writeFileSync(outside + '/secret.pg', 'p secret');
    fs.symlinkSync(outside, base + '/escape');
    try {
      var filename = base + '/test.pg';
      var ast = parseSource('include /escape/secret.pg', filename);
      assert.throws(
        () => load(ast, {lex, parse, basedir: base}),
        (err) => err.code === 'PUGNEUM:PATH_ESCAPE',
      );
    } finally {
      fs.rmSync(base, {recursive: true, force: true});
      fs.rmSync(outside, {recursive: true, force: true});
    }
  });

  test('a filesystem root contains its ordinary descendants', () => {
    const root = path.parse(__filename).root;
    assert.equal(
      load.resolve(__filename, __filename, {basedir: root}),
      fs.realpathSync(__filename),
    );
  });

  test('relative entry filenames still produce absolute full paths', () => {
    const entry = path.relative(process.cwd(), path.join(__dirname, 'test.pg'));
    const resolved = load.resolve('bing.pg', entry, {});
    assert.equal(resolved, path.join(__dirname, 'bing.pg'));
    assert.ok(path.isAbsolute(resolved));
  });

  test('load filename resolves an otherwise unstamped entry AST', () => {
    const source = 'include bing.pg';
    const ast = parseSource(source);
    const filename = path.join(__dirname, 'entry.pg');
    const loaded = load(ast, {lex, parse, filename, source});
    const include = findNode(loaded, 'Include');
    assert.equal(include.filename, filename);
    assert.equal(include.file.filename, filename);
    assert.equal(include.file.fullPath, path.join(__dirname, 'bing.pg'));
  });

  test('basedir contains a custom resolver result before read', () => {
    const basedir = createTempDirectory('loader-custom-');
    const outside = createTempDirectory('loader-outside-');
    let reads = 0;
    try {
      const filename = path.join(basedir, 'page.pg');
      const source = 'include child.pg';
      const ast = parseSource(source, filename);
      assert.throws(
        () =>
          load(ast, {
            lex,
            parse,
            basedir,
            filename,
            source,
            resolve: () => path.join(outside, 'child.pg'),
            read() {
              reads++;
              return Buffer.from('p should-not-run');
            },
          }),
        (err) => err.code === 'PUGNEUM:PATH_ESCAPE',
      );
      assert.equal(reads, 0);
    } finally {
      fs.rmSync(basedir, {recursive: true, force: true});
      fs.rmSync(outside, {recursive: true, force: true});
    }
  });

  test('the inferred entry boundary contains a custom resolver before read', () => {
    const entryDirectory = createTempDirectory('loader-custom-entry-');
    const outside = createTempDirectory('loader-outside-');
    let reads = 0;
    try {
      const filename = path.join(entryDirectory, 'page.pg');
      const source = 'include child.pg';
      assert.throws(
        () =>
          load(parseSource(source, filename), {
            lex,
            parse,
            resolve: () => path.join(outside, 'child.pg'),
            read() {
              reads++;
              return Buffer.from('p should-not-run');
            },
          }),
        (err) => err.code === 'PUGNEUM:PATH_ESCAPE',
      );
      assert.equal(reads, 0);
    } finally {
      fs.rmSync(entryDirectory, {recursive: true, force: true});
      fs.rmSync(outside, {recursive: true, force: true});
    }
  });

  test('default resolution reads the checked target after a symlink swap', () => {
    const basedir = createTempDirectory('loader-swap-');
    const outside = createTempDirectory('loader-swap-out-');
    const insideFile = path.join(basedir, 'inside.pg');
    const outsideFile = path.join(outside, 'outside.pg');
    const alias = path.join(basedir, 'alias.pg');
    fs.writeFileSync(insideFile, 'p inside');
    fs.writeFileSync(outsideFile, 'p outside');
    fs.symlinkSync(insideFile, alias);
    try {
      const filename = path.join(basedir, 'page.pg');
      const source = 'include /alias.pg';
      const ast = parseSource(source, filename);
      const loaded = load(ast, {
        lex,
        parse,
        basedir,
        filename,
        source,
        read(resolved) {
          fs.unlinkSync(alias);
          fs.symlinkSync(outsideFile, alias);
          return fs.readFileSync(resolved);
        },
      });
      const include = findNode(loaded, 'Include');
      assert.equal(include.file.fullPath, fs.realpathSync(insideFile));
      assert.equal(findNode(include.file.ast, 'Text').val, 'inside');
    } finally {
      fs.rmSync(basedir, {recursive: true, force: true});
      fs.rmSync(outside, {recursive: true, force: true});
    }
  });

  test('direct resolver errors do not fabricate a zero location', () => {
    assert.throws(
      () => load.resolve('child.pg', '', {}),
      (err) =>
        err.code === 'PUGNEUM:FILENAME_REQUIRED' &&
        !/^0(?:\n|:)/.test(err.message),
    );
  });

  test('observes lexical and canonical includes before read and retains missing lookups', (t) => {
    const root = createTempDirectory('loader-observe-');
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const filename = path.join(root, 'index.pg');
    const observe = Symbol.for('pugneum.observeDependencyPath');
    for (const ext of ['pg', 'txt']) {
      const alias = path.join(root, 'alias.' + ext);
      const actual = path.join(root, 'actual.' + ext);
      fs.writeFileSync(actual, 'p content');
      fs.symlinkSync(actual, alias, 'file');
      const seen = [];
      const cache = new Map();
      const source = 'include alias.' + ext;
      const options = {
        lex,
        parse,
        dependencyCache: cache,
        [observe]: (file) => seen.push(file),
        read(file) {
          assert.deepEqual(seen, [alias, actual]);
          assert.equal(file, actual);
          return fs.readFileSync(file);
        },
      };
      for (let pass = 0; pass < 2; pass++) {
        seen.length = 0;
        load(parseSource(source, filename), options);
        assert.deepEqual(seen, [alias, actual]);
        assert.deepEqual([...cache.keys()], [actual]);
      }
    }
    const seen = [];
    const missing = path.join(root, 'missing.pg');
    assert.throws(
      () =>
        load(parseSource('include missing.pg', filename), {
          lex,
          parse,
          [observe]: (file) => seen.push(file),
        }),
      {code: 'PUGNEUM:LOAD_ERROR'},
    );
    assert.deepEqual(seen, [missing]);
  });
});

describe('library includes', () => {
  test('observes absent and higher-priority installations for each requested resource', (t) => {
    const root = createTempDirectory('loader-missing-install-');
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const directory = path.join(root, 'site');
    const filename = path.join(directory, 'entry.pg');
    const name = 'pugneum-test-absent-kit';
    const near = path.join(directory, 'node_modules', name);
    const far = path.join(root, 'node_modules', name);
    const seen = new Set();
    const shallow = new Set();
    const options = {
      lex,
      parse,
      filename,
      [Symbol.for('pugneum.observeDependencyPath')]: (file, mode) =>
        (mode?.shallow ? shallow : seen).add(file),
    };
    const run = (source) => load(parseSource(source, filename), options);
    assert.throws(() => run('include @' + name + '/one.pg'), {
      code: 'PUGNEUM:PACKAGE_NOT_FOUND',
    });
    for (const candidate of [near, far]) {
      assert.ok(seen.has(path.join(candidate, 'package.json')));
      assert.ok(seen.has(path.join(candidate, 'one.pg')));
      assert.ok(!seen.has(candidate));
      assert.ok(shallow.has(candidate));
    }
    fs.mkdirSync(far, {recursive: true});
    for (const file of ['one.pg', 'two.pg'])
      fs.writeFileSync(path.join(far, file), 'p far');
    seen.clear();
    shallow.clear();
    const source = 'include @' + name + '/one.pg\ninclude @' + name + '/two.pg';
    assert.equal(run(source).nodes[1].file.str, 'p far');
    assert.ok(shallow.has(near));
    assert.ok(shallow.has(far));
    assert.ok(seen.has(path.join(near, 'one.pg')));
    assert.ok(seen.has(path.join(near, 'two.pg')));
    fs.mkdirSync(near, {recursive: true});
    fs.writeFileSync(path.join(near, 'two.pg'), 'p near');
    assert.equal(
      run('include @' + name + '/two.pg').nodes[0].file.str,
      'p near',
    );
  });

  test('native canonical paths agree with reading nested directory symlinks containing a parent segment', (t) => {
    const root = createTempDirectory('loader-native-realpath-');
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    fs.mkdirSync(path.join(root, 'real/deep'), {recursive: true});
    fs.mkdirSync(path.join(root, 'real/site'));
    fs.mkdirSync(path.join(root, 'site'));
    fs.writeFileSync(path.join(root, 'real/site/part.pg'), 'p physical');
    fs.writeFileSync(path.join(root, 'site/part.pg'), 'p lexical');
    fs.symlinkSync('real/deep', path.join(root, 'pivot'), 'dir');
    fs.symlinkSync('pivot/../site', path.join(root, 'public'), 'dir');
    const filename = path.join(root, 'entry.pg');
    const requested = path.join(root, 'public/part.pg');
    assert.equal(
      load.resolve('public/part.pg', filename),
      fs.realpathSync.native(requested),
    );
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.symlinkSync(
      '../public',
      path.join(root, 'node_modules/physical-kit'),
      'dir',
    );
    assert.equal(
      load.resolve('@physical-kit/part.pg', filename),
      fs.realpathSync.native(requested),
    );
  });

  test('observes selected package manifest and resource spellings through installation aliases', (t) => {
    const root = createTempDirectory('loader-library-observe-');
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const filename = path.join(root, 'entry.pg');
    const modules = path.join(root, 'node_modules');
    fs.mkdirSync(modules);
    for (const exported of [false, true]) {
      const name = exported ? 'mapped-kit' : 'legacy-kit';
      const installation = path.join(modules, name);
      const actualRoot = path.join(root, name);
      const actual = path.join(actualRoot, 'actual.pg');
      const route = exported ? 'template file.pg' : 'page.pg';
      fs.mkdirSync(actualRoot);
      fs.symlinkSync(actualRoot, installation, 'dir');
      fs.writeFileSync(actual, 'p selected');
      fs.symlinkSync(actual, path.join(actualRoot, route), 'file');
      fs.writeFileSync(
        path.join(actualRoot, 'package.json'),
        JSON.stringify({
          name,
          ...(exported && {
            exports: {
              './page.pg': './template%20file.pg',
              './missing.pg': './absent.pg',
            },
          }),
        }),
      );
      const seen = [];
      const options = {
        [Symbol.for('pugneum.observeDependencyPath')]: (file, mode) => {
          if (!mode?.shallow) seen.push(file);
        },
      };
      const manifest = path.join(installation, 'package.json');
      assert.equal(
        load.resolve('@' + name + '/page.pg', filename, options),
        actual,
      );
      assert.ok(seen.includes(manifest));
      assert.ok(seen.includes(actual));
      if (exported) {
        assert.ok(!seen.includes(path.join(installation, 'page.pg')));
      } else {
        assert.ok(seen.includes(path.join(installation, route)));
      }

      seen.length = 0;
      assert.throws(
        () => load.resolve('@' + name + '/missing.pg', filename, options),
        {
          code: 'PUGNEUM:LIBRARY_PATH_UNAVAILABLE',
        },
      );
      assert.ok(seen.includes(manifest));
      if (!exported)
        assert.ok(seen.includes(path.join(installation, 'missing.pg')));
      assert.ok(!seen.includes(installation));
    }
  });

  test('exported packages remain available through NODE_PATH fallback', (t) => {
    const root = createTempDirectory('loader-global-package-');
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const modules = path.join(root, 'global');
    const installed = path.join(modules, 'global-kit');
    fs.mkdirSync(installed, {recursive: true});
    fs.writeFileSync(
      path.join(installed, 'package.json'),
      JSON.stringify({
        name: 'original-global-kit',
        exports: {'./page.pg': './page.pg'},
      }),
    );
    fs.writeFileSync(path.join(installed, 'page.pg'), 'p Global fallback');
    const result = require('node:child_process').spawnSync(
      process.execPath,
      [
        '-e',
        'console.log(require(process.argv[1]).resolve("@global-kit/page.pg", process.argv[2]))',
        require.resolve('../'),
        path.join(root, 'entry.pg'),
      ],
      {
        env: {...process.env, NODE_PATH: modules},
        encoding: 'utf8',
        timeout: 5000,
      },
    );
    assert.strictEqual(result.status, 0, result.stderr || String(result.error));
    assert.strictEqual(result.stdout.trim(), path.join(installed, 'page.pg'));
  });

  test('installed aliases use the installation boundary rather than manifest name', (t) => {
    const root = createTempDirectory('loader-package-alias-');
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    for (const name of ['alias-kit', '@scope/alias-kit']) {
      for (const exported of [false, true]) {
        const project = path.join(root, exported ? 'exports' : 'legacy');
        const installed = path.join(project, 'node_modules', name);
        fs.mkdirSync(installed, {recursive: true});
        fs.writeFileSync(
          path.join(installed, 'package.json'),
          JSON.stringify({
            name: 'original-kit',
            ...(exported ? {exports: {'./greeting.pg': './greeting.pg'}} : {}),
          }),
        );
        fs.writeFileSync(
          path.join(installed, 'greeting.pg'),
          'p Aliased package',
        );
        const filename = path.join(project, 'entry.pg');
        const source = 'include @' + name + '/greeting.pg';
        assert.strictEqual(
          require.resolve(name + '/greeting.pg', {paths: [project]}),
          path.join(installed, 'greeting.pg'),
        );
        assert.strictEqual(
          findNode(load(parseSource(source, filename), {lex, parse}), 'Text')
            .val,
          'Aliased package',
        );
        assert.throws(
          () => load.resolve('@' + name + '/missing.pg', filename),
          {code: 'PUGNEUM:LIBRARY_PATH_UNAVAILABLE'},
        );
        if (exported)
          assert.throws(
            () => load.resolve('@' + name + '/package.json', filename),
            {code: 'PUGNEUM:LIBRARY_PATH_UNAVAILABLE'},
          );
      }
    }
  });

  test('an unavailable template never falls through the selected package installation', (t) => {
    const root = createTempDirectory('loader-package-choice-');
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    for (const exported of [false, true]) {
      const name = 'chosen-' + (exported ? 'exports' : 'legacy');
      const near = path.join(root, 'project/node_modules', name);
      const far = path.join(root, 'node_modules', name);
      for (const directory of [near, far])
        fs.mkdirSync(directory, {recursive: true});
      fs.writeFileSync(
        path.join(near, 'package.json'),
        JSON.stringify({
          name,
          version: '2.0.0',
          ...(exported
            ? {
                exports: {
                  './present.pg': './present.pg',
                  './old.pg': './missing.pg',
                },
              }
            : {}),
        }),
      );
      fs.writeFileSync(
        path.join(far, 'package.json'),
        JSON.stringify({name, version: '1.0.0'}),
      );
      fs.writeFileSync(path.join(near, 'present.pg'), 'p New version');
      fs.writeFileSync(path.join(far, 'present.pg'), 'p Old version');
      fs.writeFileSync(path.join(far, 'old.pg'), 'p Obsolete template');
      const filename = path.join(root, 'project/entry.pg');
      assert.strictEqual(
        load.resolve('@' + name + '/present.pg', filename),
        path.join(near, 'present.pg'),
      );
      assert.throws(() => load.resolve('@' + name + '/old.pg', filename), {
        code: 'PUGNEUM:LIBRARY_PATH_UNAVAILABLE',
      });
      fs.rmSync(near, {recursive: true});
      // A different package absent nearby still uses the ordinary ancestor search.
      const other = path.join(root, 'node_modules/other-' + name);
      fs.mkdirSync(other);
      fs.writeFileSync(
        path.join(other, 'package.json'),
        JSON.stringify({name: 'other-' + name}),
      );
      fs.writeFileSync(path.join(other, 'page.pg'), 'p Ancestor package');
      assert.strictEqual(
        load.resolve('@other-' + name + '/page.pg', filename),
        path.join(other, 'page.pg'),
      );
    }
  });

  test('repeated package edges reuse installation discovery within each load', (t) => {
    const root = createTempDirectory('loader-package-work-');
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const installed = path.join(root, 'node_modules/repeated-kit');
    fs.mkdirSync(path.join(installed, 'templates/nested'), {recursive: true});
    fs.writeFileSync(
      path.join(installed, 'package.json'),
      JSON.stringify({
        name: 'repeated-kit',
        exports: {'./page.pg': './templates/nested/page.pg'},
      }),
    );
    fs.writeFileSync(
      path.join(installed, 'templates/nested/page.pg'),
      'p Repeated',
    );
    const read = fs.readFileSync;
    let manifests = 0;
    let reads = 0;
    t.mock.method(fs, 'readFileSync', function (filename) {
      if (
        typeof filename === 'string' &&
        filename.startsWith(installed) &&
        filename.endsWith('package.json')
      )
        manifests++;
      if (filename === path.join(installed, 'templates/nested/page.pg'))
        reads++;
      return Reflect.apply(read, this, arguments);
    });
    const source = Array(64).fill('include @repeated-kit/page.pg').join('\n');
    for (let iteration = 0; iteration < 2; iteration++) {
      manifests = 0;
      reads = 0;
      const ast = load(parseSource(source, path.join(root, 'entry.pg')), {
        lex,
        parse,
        dependencyCache: new Map(),
      });
      assert.strictEqual(ast.nodes.length, 64);
      assert.ok(
        ast.nodes.every(
          (node) => findNode(node.file.ast, 'Text').val === 'Repeated',
        ),
      );
      assert.strictEqual(reads, 1);
      assert.ok(
        manifests <= 3,
        `package metadata reads scale with edges: ${manifests}`,
      );
    }
  });

  test('filename-free library branches retain independent roots in either order', () => {
    const scoped = 'include @@pugneum/mock-lib/greeting.pg';
    const plain = 'include @unscoped-mock-lib/greeting.pg';
    for (const lines of [
      [scoped, plain],
      [plain, scoped],
    ]) {
      const files = [];
      load(parseSource(lines.join('\n')), {
        lex,
        parse,
        read(filename) {
          files.push(filename);
          return filename.endsWith('greeting.pg')
            ? 'include piece.pg'
            : 'p Part';
        },
      });
      assert.equal(files.length, 4);
      for (const i of [0, 2])
        assert.equal(
          files[i + 1],
          path.join(path.dirname(files[i]), 'piece.pg'),
        );
      assert.notEqual(files[1], files[3]);
    }
  });

  test('a custom top-level file cannot set a sibling library root', () => {
    const local = 'include local.pg';
    const library = 'include @component/card.pg';
    for (const lines of [
      [local, library],
      [library, local],
    ]) {
      const files = [];
      load(parseSource(lines.join('\n')), {
        lex,
        parse,
        resolve(name, from) {
          if (from) return path.join(path.dirname(from), name);
          if (name === 'local.pg') return path.resolve('local', name);
          return path.resolve(name.slice(1));
        },
        read(filename) {
          if (!filename.endsWith('piece.pg')) return 'include piece.pg';
          files.push(path.basename(path.dirname(filename)));
          return 'p Part';
        },
      });
      assert.deepEqual(files.sort(), ['component', 'local']);
    }
  });

  test('delegating to load.resolve keeps inferred roots on each branch', () => {
    const library = 'include @unscoped-mock-lib/greeting.pg';
    for (const local of ['include local.pg', 'include local.txt']) {
      for (const lines of [
        [local, library],
        [library, local],
      ]) {
        const pieces = [];
        load(parseSource(lines.join('\n')), {
          lex,
          parse,
          resolve(name, from, options) {
            return load.resolve(
              name,
              from || path.resolve('local/entry.pg'),
              options,
            );
          },
          read(filename) {
            if (filename.endsWith('piece.pg'))
              pieces.push(path.basename(path.dirname(filename)));
            else if (filename.endsWith('.pg')) return 'include piece.pg';
            return 'p Leaf';
          },
        });
        assert.deepEqual(
          pieces.sort(),
          local.endsWith('.pg')
            ? ['local', 'unscoped-mock-lib']
            : ['unscoped-mock-lib'],
        );
      }
    }
  });

  test('invalid root filenames are diagnosed before calling a canonicalizer', () => {
    for (const filename of [0, 7]) {
      let calls = 0;
      assert.throws(
        () =>
          load(
            {type: 'Block', nodes: [], filename},
            {
              lex,
              parse,
              canonicalize(value) {
                calls++;
                return value;
              },
            },
          ),
        {code: 'PUGNEUM:INVALID_AST'},
      );
      assert.equal(calls, 0);
    }
  });

  test('resolves @-prefixed include from node_modules', () => {
    assert.throws(
      () => require.resolve('@pugneum/mock-lib/package.json'),
      (err) => err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    );
    var filename = __dirname + '/test.pg';
    var source = 'include @@pugneum/mock-lib/greeting.pg';
    var ast = load(parseSource(source, filename), {lex, parse});

    assert.ok(
      findNode(ast, 'Include').file.ast,
      'library include was resolved and loaded',
    );
  });

  test('missing @-prefixed package produces PACKAGE_NOT_FOUND error', () => {
    var filename = __dirname + '/test.pg';
    var source = 'include @@pugneum/nonexistent/file.pg';
    var ast = parseSource(source, filename);

    assert.throws(
      () => load(ast, {lex, parse}),
      (err) =>
        err.code === 'PUGNEUM:PACKAGE_NOT_FOUND' &&
        /Package not found.*@pugneum\/nonexistent/.test(err.message),
    );
  });

  test('@-prefixed resolution works with extends', () => {
    var filename = __dirname + '/test.pg';
    var source = 'extends @@pugneum/mock-lib/greeting.pg';
    var ast = load(parseSource(source, filename), {lex, parse});

    assert.ok(
      findNode(ast, 'Extends').file.ast,
      'library extends was resolved and loaded',
    );
  });

  test('throws PATH_ESCAPE for @-prefixed path escaping package directory', () => {
    var filename = __dirname + '/test.pg';
    var source = 'include @@pugneum/mock-lib/../../etc/passwd';
    var ast = parseSource(source, filename);

    assert.throws(
      () => load(ast, {lex, parse}),
      (err) =>
        err.code === 'PUGNEUM:PATH_ESCAPE' &&
        /escapes package directory/.test(err.message),
    );
  });

  test('resolves unscoped package', () => {
    var filename = __dirname + '/test.pg';
    var source = 'include @unscoped-mock-lib/greeting.pg';
    var ast = load(parseSource(source, filename), {lex, parse});

    assert.ok(
      findNode(ast, 'Include').file.ast,
      'unscoped library include was resolved and loaded',
    );
  });

  test('throws INVALID_LIBRARY_PATH for bare @', () => {
    var filename = __dirname + '/test.pg';
    var source = 'include @';
    var ast = parseSource(source, filename);

    assert.throws(
      () => load(ast, {lex, parse}),
      (err) => err.code === 'PUGNEUM:INVALID_LIBRARY_PATH',
    );
  });

  test('throws INVALID_LIBRARY_PATH for @ without file path', () => {
    var filename = __dirname + '/test.pg';
    var source = 'include @@pugneum/mock-lib';
    var ast = parseSource(source, filename);

    assert.throws(
      () => load(ast, {lex, parse}),
      (err) =>
        err.code === 'PUGNEUM:INVALID_LIBRARY_PATH' &&
        /Use: @@pugneum\/mock-lib\/file\.pg/.test(err.message),
    );
  });

  test('error suggestion for trailing slash has no double slash', () => {
    var filename = __dirname + '/test.pg';
    var source = 'include @some-pkg/';
    var ast = parseSource(source, filename);

    assert.throws(
      () => load(ast, {lex, parse}),
      (err) =>
        err.code === 'PUGNEUM:INVALID_LIBRARY_PATH' &&
        /Use: @some-pkg\/file\.pg/.test(err.message) &&
        !/\/\//.test(err.message),
    );
  });

  test('library include resolves to the expected package-relative path', () => {
    // Pin the scoped @@-> @ de-doubling and the subpath join, not just that
    // "something" loaded.
    var filename = __dirname + '/test.pg';
    var source = 'include @@pugneum/mock-lib/greeting.pg';
    var loaded = load(parseSource(source, filename), {lex, parse});
    var fullPath = findNode(loaded, 'Include').file.fullPath;
    assert.ok(
      /mock-lib[\\/]greeting\.pg$/.test(fullPath),
      'resolved to the mock-lib greeting file: ' + fullPath,
    );
  });

  test('throws INVALID_LIBRARY_PATH for empty package name (@/file.pg)', () => {
    // Leading slash after @ yields an empty package name; it must be rejected
    // as an invalid library path, not fed to require.resolve as "/package.json"
    // and surfaced as a blank-named PACKAGE_NOT_FOUND.
    var filename = __dirname + '/test.pg';
    var source = 'include @/file.pg';
    var ast = parseSource(source, filename);

    assert.throws(
      () => load(ast, {lex, parse}),
      (err) => err.code === 'PUGNEUM:INVALID_LIBRARY_PATH',
    );
  });

  test('throws INVALID_LIBRARY_PATH for empty scope (@@/pkg/file.pg)', () => {
    var filename = __dirname + '/test.pg';
    var source = 'include @@/pkg/file.pg';
    var ast = parseSource(source, filename);

    assert.throws(
      () => load(ast, {lex, parse}),
      (err) => err.code === 'PUGNEUM:INVALID_LIBRARY_PATH',
    );
  });

  test('scoped trailing-slash suggestion has no double slash', () => {
    var filename = __dirname + '/test.pg';
    var source = 'include @@scope/';
    var ast = parseSource(source, filename);

    assert.throws(
      () => load(ast, {lex, parse}),
      (err) =>
        err.code === 'PUGNEUM:INVALID_LIBRARY_PATH' &&
        /Use: @@scope\/pkg\/file\.pg/.test(err.message) &&
        !/\/\//.test(err.message),
    );
  });

  for (const specifier of [
    '@./README.md',
    '@../README.md',
    '@_private/file.pg',
    '@pkg\\child/file.pg',
    '@pkg name/file.pg',
    '@' + 'a'.repeat(215) + '/file.pg',
    '@@scope/_private/file.pg',
  ]) {
    test('rejects path-like package name ' + JSON.stringify(specifier), () => {
      assert.throws(
        () => load.resolve(specifier, __filename, {}),
        (err) => err.code === 'PUGNEUM:INVALID_LIBRARY_PATH',
      );
    });
  }

  test('an installed package with an unavailable subpath is not called absent', () => {
    assert.throws(
      () => load.resolve('@@pugneum/mock-lib/not-exported.pg', __filename, {}),
      (err) =>
        err.code === 'PUGNEUM:LIBRARY_PATH_UNAVAILABLE' &&
        !/Install it/.test(err.message),
    );
  });

  test('library lookup prefers the version beside the including project', () => {
    const site = createTempDirectory('loader-site-');
    const packageName = '@pugneum/mock-lib';
    const packageRoot = path.join(site, 'node_modules', '@pugneum', 'mock-lib');
    fs.mkdirSync(packageRoot, {recursive: true});
    fs.writeFileSync(
      path.join(packageRoot, 'package.json'),
      JSON.stringify({
        name: packageName,
        version: '1.0.0',
        exports: {'./greeting.pg': './greeting.pg'},
      }),
    );
    fs.writeFileSync(path.join(packageRoot, 'greeting.pg'), 'p local');
    try {
      const page = path.join(site, 'page.pg');
      assert.equal(
        load.resolve('@' + packageName + '/greeting.pg', page, {
          basedir: site,
        }),
        fs.realpathSync(path.join(packageRoot, 'greeting.pg')),
      );
    } finally {
      fs.rmSync(site, {recursive: true, force: true});
    }
  });
});

describe('circular dependency detection', () => {
  test('circular include throws CIRCULAR_DEPENDENCY', () => {
    var filename = __dirname + '/cycle-a.pg';
    var source = fs.readFileSync(filename, 'utf8');
    var ast = parseSource(source, filename);
    var reads = [];
    assert.throws(
      () =>
        load(ast, {
          lex,
          parse,
          read(file) {
            reads.push(path.basename(file));
            return fs.readFileSync(file);
          },
        }),
      (err) =>
        err.code === 'PUGNEUM:CIRCULAR_DEPENDENCY' &&
        // The source-context header names the file containing the offending
        // include (cycle-b)...
        /cycle-b\.pg/.test(err.message) &&
        // ...and the detector clause names the entry being re-entered (cycle-a).
        /Circular dependency detected:.*cycle-a\.pg is already being loaded/.test(
          err.message,
        ),
    );
    assert.deepEqual(reads, ['cycle-b.pg']);
  });

  test('circular extends throws CIRCULAR_DEPENDENCY', () => {
    var filename = __dirname + '/extends-cycle-a.pg';
    var source = fs.readFileSync(filename, 'utf8');
    var ast = parseSource(source, filename);
    var reads = [];
    assert.throws(
      () =>
        load(ast, {
          lex,
          parse,
          read(file) {
            reads.push(path.basename(file));
            return fs.readFileSync(file);
          },
        }),
      (err) =>
        err.code === 'PUGNEUM:CIRCULAR_DEPENDENCY' &&
        /extends-cycle-b\.pg/.test(err.message) &&
        /Circular dependency detected:.*extends-cycle-a\.pg is already being loaded/.test(
          err.message,
        ),
    );
    assert.deepEqual(reads, ['extends-cycle-b.pg']);
  });

  test('a symlink alias back to the entry is rejected before read', () => {
    const basedir = createTempDirectory('loader-cycle-');
    const filename = path.join(basedir, 'entry.pg');
    const alias = path.join(basedir, 'entry-alias.pg');
    const source = 'include entry-alias.pg';
    fs.writeFileSync(filename, source);
    fs.symlinkSync(filename, alias, 'file');
    let reads = 0;

    try {
      assert.throws(
        () =>
          load(parseSource(source, filename), {
            lex,
            parse,
            basedir,
            filename,
            source,
            read(file) {
              reads++;
              return fs.readFileSync(file);
            },
          }),
        (err) =>
          err.code === 'PUGNEUM:CIRCULAR_DEPENDENCY' &&
          /entry\.pg is already being loaded/.test(err.msg),
      );
      assert.equal(reads, 0);
    } finally {
      fs.rmSync(basedir, {recursive: true, force: true});
    }
  });

  test('basedir gives custom filesystem resolvers canonical cycle identity', () => {
    const basedir = createTempDirectory('loader-custom-cycle-');
    const filename = path.join(basedir, 'entry.pg');
    const entryAlias = path.join(basedir, 'entry-alias.pg');
    const source = 'include entry.pg';
    fs.writeFileSync(filename, source);
    fs.symlinkSync(filename, entryAlias, 'file');
    let reads = 0;

    try {
      assert.throws(
        () =>
          load(parseSource(source, entryAlias), {
            lex,
            parse,
            basedir,
            resolve: () => filename,
            read(file) {
              reads++;
              return fs.readFileSync(file);
            },
          }),
        (err) => err.code === 'PUGNEUM:CIRCULAR_DEPENDENCY',
      );
      assert.equal(reads, 0);
    } finally {
      fs.rmSync(basedir, {recursive: true, force: true});
    }
  });

  test('diamond dependency: same file loaded via both branches', () => {
    // diamond-parent includes diamond-a and diamond-b, both of which include
    // diamond-shared. diamond-shared should load fine from both branches and
    // carry a populated file.ast on each (de-dup is NOT applied to a diamond).
    var filename = __dirname + '/diamond-parent.pg';
    var source = fs.readFileSync(filename, 'utf8');
    var ast = parseSource(source, filename);
    // Should not throw — the same file reached via independent branches is valid
    var loaded = load(ast, {lex, parse});

    var sharedLoaded = 0;
    walk(
      loaded,
      function (node) {
        if (
          node.type === 'Include' &&
          node.file &&
          /diamond-shared\.pg$/.test(node.file.path) &&
          node.file.ast
        ) {
          sharedLoaded++;
        }
      },
      {includeDependencies: true},
    );
    assert.equal(
      sharedLoaded,
      2,
      'diamond-shared.pg is loaded on both branches',
    );
  });
});

describe('custom resolve and read', () => {
  test('canonical byte aliases retain distinct located parses and relative children', () => {
    const source = 'include a/shared.pg\ninclude b/shared.pg';
    const filename = '/virtual/entry.pg';
    const run = (dependencyCache) => {
      const reads = [];
      const ast = load(parseSource(source, filename), {
        lex,
        parse,
        dependencyCache,
        allowUncontainedPathsForTrustedInput: true,
        resolve: (name, from) =>
          path.posix.resolve(path.posix.dirname(from), name),
        canonicalize: (name) =>
          name.endsWith('/shared.pg') ? '/virtual/shared.pg' : name,
        read(name) {
          reads.push(name);
          return name.endsWith('/shared.pg')
            ? 'include leaf.pg'
            : 'p ' + name.split('/').at(-2);
        },
      });
      const shared = ast.nodes.map((node) => node.file);
      assert.deepStrictEqual(
        shared.map((file) => file.ast.filename),
        ['/virtual/a/shared.pg', '/virtual/b/shared.pg'],
      );
      assert.deepStrictEqual(
        shared.map((file) => findNode(file.ast, 'Text').filename),
        ['/virtual/a/leaf.pg', '/virtual/b/leaf.pg'],
      );
      assert.deepStrictEqual(
        shared.map((file) => findNode(file.ast, 'Text').val),
        ['a', 'b'],
      );
      return {ast, reads};
    };
    const cold = run();
    const cached = run(new Map());
    assert.deepStrictEqual(cached.ast, cold.ast);
    assert.strictEqual(cold.reads.length, 4);
    assert.strictEqual(
      cached.reads.length,
      3,
      'aliases still share raw byte reads',
    );
  });

  test('reparsing a cached input preserves source descriptors and caller independence', () => {
    const source = 'p(title=“hello”) content';
    const dependencyCache = new Map();
    const options = {
      lex,
      parse,
      dependencyCache,
      resolve: () => '/virtual/child.pg',
      canonicalize: (name) => name,
      read: () => Buffer.from(source),
      allowUncontainedPathsForTrustedInput: true,
    };
    const run = () => {
      const warnings = [];
      load(parseSource('include child.pg', '/virtual/entry.pg'), {
        ...options,
        warnings,
      });
      assert.strictEqual(warnings.length, 1);
      return warnings[0];
    };
    const cold = run();
    const warm = run();
    assert.notStrictEqual(cold, warm);
    for (const warning of [cold, warm]) {
      assert.strictEqual(warning.source, source);
      assert.strictEqual(
        Object.getOwnPropertyDescriptor(warning, 'source').enumerable,
        false,
      );
      assert.strictEqual(Object.hasOwn(warning.toJSON(), 'source'), false);
      assert.strictEqual(warning.toJSON({includeSource: true}).source, source);
    }
    assert.deepStrictEqual(
      cold.toJSON({includeSource: true}),
      warm.toJSON({includeSource: true}),
    );
    cold.source = 'mutated caller source';
    assert.strictEqual(run().source, source);
  });

  test('each parse charges warnings before deduplication', () => {
    const {createWarningCollector} = require('../../pugneum');
    const {createCompilationContext} = require('pugneum-error');
    const child = 'p(title=“hello”) content';
    for (const seed of [false, true]) {
      const dependencyCache = new Map();
      const options = {
        lex,
        parse,
        dependencyCache,
        resolve: () => '/virtual/child.pg',
        canonicalize: (name) => name,
        read: () => Buffer.from(child),
        allowUncontainedPathsForTrustedInput: true,
      };
      const first = createWarningCollector();
      if (seed) lex(child, {filename: '/virtual/child.pg', warnings: first});
      const firstContext = createCompilationContext();
      load(
        parseSource(
          'include child.pg\nmixin wrap()\n  include child.pg',
          '/virtual/entry.pg',
        ),
        {...options, warnings: first, compilationContext: firstContext},
      );
      assert.strictEqual(first.length, 1);
      assert.strictEqual(firstContext.snapshot().used.diagnostics, 2);
      const second = createWarningCollector();
      const secondContext = createCompilationContext();
      load(
        parseSource('mixin wrap()\n  include child.pg', '/virtual/entry.pg'),
        {...options, warnings: second, compilationContext: secondContext},
      );
      assert.strictEqual(second.length, 1);
      assert.strictEqual(secondContext.snapshot().used.diagnostics, 1);
      assert.deepStrictEqual(
        second[0].toJSON({includeSource: true}),
        first[0].toJSON({includeSource: true}),
      );
    }
  });

  test('a build cache reads once and parses each occurrence independently', () => {
    const dependencyCache = new Map();
    const sharedPath = '/virtual/shared.pg';
    let reads = 0;
    let lexes = 0;
    let parses = 0;
    const firstWarnings = [];
    const secondWarnings = [];
    const dependencyWarning = {
      code: 'PUGNEUM:CACHED_DEPENDENCY_WARNING',
      message: '/virtual/shared.pg:1:1\n\nshared warning',
      filename: sharedPath,
      line: 1,
      column: 1,
    };
    const options = {
      dependencyCache,
      resolve() {
        return sharedPath;
      },
      canonicalize(filename) {
        return filename;
      },
      read() {
        reads++;
        return Buffer.from('p shared');
      },
      lex(source, nestedOptions) {
        lexes++;
        assert.deepEqual(nestedOptions.warnings, []);
        nestedOptions.warnings.push({...dependencyWarning});
        return lex(source, nestedOptions);
      },
      parse(tokens, nestedOptions) {
        parses++;
        assert.deepEqual(nestedOptions.warnings, []);
        return parse(tokens, nestedOptions);
      },
    };

    const first = load(
      parseSource('include shared.pg', '/virtual/one.pg'),
      Object.assign({}, options, {warnings: firstWarnings}),
    );
    const second = load(
      parseSource('include shared.pg', '/virtual/two.pg'),
      Object.assign({}, options, {warnings: secondWarnings}),
    );
    const firstFile = findNode(first, 'Include').file;
    const secondFile = findNode(second, 'Include').file;

    assert.strictEqual(reads, 1);
    assert.strictEqual(lexes, 2);
    assert.strictEqual(parses, 2);
    assert.deepStrictEqual(firstWarnings, [dependencyWarning]);
    assert.deepStrictEqual(secondWarnings, [dependencyWarning]);
    assert.notStrictEqual(firstWarnings[0], secondWarnings[0]);
    assert.notStrictEqual(firstFile.raw, secondFile.raw);
    assert.notStrictEqual(firstFile.ast, secondFile.ast);
    findNode(firstFile.ast, 'Text').val = 'changed';
    assert.strictEqual(findNode(secondFile.ast, 'Text').val, 'shared');
  });

  test('a build cache keeps parses from different mixin contexts separate', () => {
    const dependencyCache = new Map();
    const sharedPath = '/virtual/shared.pg';
    const contexts = [];
    let reads = 0;
    let lexes = 0;
    let parses = 0;
    const source = [
      'include shared.pg',
      'mixin wrapper()',
      '  include shared.pg',
    ].join('\n');

    load(parseSource(source, '/virtual/entry.pg'), {
      dependencyCache,
      warnings: [],
      resolve() {
        return sharedPath;
      },
      canonicalize(filename) {
        return filename;
      },
      read() {
        reads++;
        return Buffer.from('p shared');
      },
      lex(nestedSource, nestedOptions) {
        lexes++;
        return lex(nestedSource, nestedOptions);
      },
      parse(tokens, nestedOptions) {
        parses++;
        contexts.push(nestedOptions.mixinContext.slice());
        return parse(tokens, nestedOptions);
      },
    });

    assert.strictEqual(reads, 1, 'raw bytes are canonical-path cached');
    assert.strictEqual(lexes, 2, 'each lexical context is parsed once');
    assert.strictEqual(parses, 2, 'each lexical context is parsed once');
    assert.deepStrictEqual(contexts, [[], ['def']]);
  });

  test('custom resolve return value drives resolution', () => {
    // Point the include at a name that does not exist on disk and have the
    // custom resolver redirect it to a real file, proving the loader uses the
    // resolver's return value (not a default fallback).
    var filename = __dirname + '/test.pg';
    var ast = parseSource('include does-not-exist.pg', filename);
    var customResolveCalled = false;
    var customResolve = function (file, source, opts) {
      customResolveCalled = true;
      assert.equal(file, 'does-not-exist.pg');
      assert.equal(source, filename);
      assert.equal(opts.lex, lex);
      assert.equal(opts.parse, parse);
      return path.join(__dirname, 'bing.pg');
    };
    var loaded = load(ast, {lex, parse, resolve: customResolve});
    assert.ok(customResolveCalled, 'custom resolve was called');

    var resolvedPath = findNode(loaded, 'Include').file.fullPath;
    assert.ok(
      /bing\.pg$/.test(resolvedPath),
      'loader used the custom resolver return value: ' + resolvedPath,
    );
  });

  test('custom read return value flows into the loaded AST', () => {
    var filename = __dirname + '/test.pg';
    var ast = parseSource('include other.pg', filename);
    var readCalled = false;
    var customRead = function (file, opts) {
      readCalled = true;
      assert.equal(file, path.join(__dirname, 'other.pg'));
      assert.equal(opts.lex, lex);
      assert.equal(opts.parse, parse);
      return Buffer.from('p hello-from-custom-read');
    };
    var loaded = load(ast, {lex, parse, read: customRead});
    assert.ok(readCalled, 'custom read was called');

    // The buffer content must flow through raw.toString('utf8') into lex/parse,
    // producing a `p` tag with the custom text.
    assert.equal(findNode(loaded, 'Text').val, 'hello-from-custom-read');
  });

  for (const [label, thrown] of [
    ['null', null],
    ['undefined', undefined],
    ['number', 42],
    ['string', 'resolver stopped'],
    ['symbol', Symbol('resolver stopped')],
  ]) {
    for (const hook of ['resolve', 'read']) {
      test(`${hook} normalizes a thrown ${label}`, () => {
        const filename = path.join(__dirname, 'hook-error.pg');
        const source = 'include child.pg';
        const options = {
          lex,
          parse,
          filename,
          source,
          read: () => Buffer.from('p child'),
        };
        options[hook] = () => {
          throw thrown;
        };

        assert.throws(
          () => load(parseSource(source, filename), options),
          (err) => {
            assert.equal(err.code, 'PUGNEUM:LOAD_ERROR');
            assert.equal(err.filename, filename);
            assert.equal(err.line, 1);
            assert.match(
              err.msg,
              new RegExp(String(thrown).replace(/[()]/g, '\\$&')),
            );
            assert.ok(Object.hasOwn(err, 'cause'));
            assert.strictEqual(err.cause, thrown);
            return true;
          },
        );
      });
    }
  }

  test('preserves a custom PUGNEUM code and original cause', () => {
    const filename = path.join(__dirname, 'hook-error.pg');
    const source = 'include child.pg';
    const cause = Object.assign(new Error('generic message'), {
      code: 'PUGNEUM:CUSTOM_RESOLVE_FAILURE',
      msg: 'specific resolver detail',
    });

    assert.throws(
      () =>
        load(parseSource(source, filename), {
          lex,
          parse,
          filename,
          source,
          resolve() {
            throw cause;
          },
        }),
      (err) => {
        assert.equal(err.code, 'PUGNEUM:CUSTOM_RESOLVE_FAILURE');
        assert.equal(err.msg, 'specific resolver detail');
        assert.strictEqual(err.cause, cause);
        return true;
      },
    );
  });

  test('locating a reader limit error preserves its budget details and cause', () => {
    const filename = path.join(__dirname, 'hook-limit.pg');
    const source = 'p Start\ninclude child.pg';
    const options = {
      lex,
      parse,
      filename,
      source,
      compilationLimits: {sourceBytes: 3},
      read(file, {compilationContext}) {
        compilationContext.assertWithin('sourceBytes', 4);
      },
    };
    assert.throws(
      () => load(parseSource(source, filename), options),
      (err) => {
        assert.equal(err.code, 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED');
        assert.equal(err.filename, filename);
        assert.equal(err.line, 2);
        assert.equal(err.resource, 'sourceBytes');
        assert.deepEqual(err.toJSON().details, {
          resource: 'sourceBytes',
          attempted: 4,
          limit: 3,
        });
        assert.deepEqual(err.toJSON().details, err.cause.toJSON().details);
        return true;
      },
    );
  });

  test('rejects invalid resolver and reader results at the hook boundary', () => {
    const filename = path.join(__dirname, 'hook-result.pg');
    const source = 'include child.pg';
    const ast = parseSource(source, filename);

    assert.throws(
      () => load(ast, {lex, parse, resolve: () => null}),
      (err) =>
        err.code === 'PUGNEUM:LOAD_ERROR' &&
        /resolve must return a non-empty string/.test(err.msg),
    );
    assert.throws(
      () =>
        load(parseSource(source, filename), {
          lex,
          parse,
          read: () => ({text: 'p child'}),
        }),
      (err) =>
        err.code === 'PUGNEUM:LOAD_ERROR' &&
        /read must return a Buffer, Uint8Array, or string/.test(err.msg),
    );
  });
});

describe('binary contract and idempotency', () => {
  test('default read populates file.raw as a Buffer of the file bytes', () => {
    // The filterer hands file.raw to binary filters, so it must be genuine
    // bytes, not a UTF-8-decoded string.
    var filename = __dirname + '/test.pg';
    var ast = parseSource('include bing.pg', filename);
    var loaded = load(ast, {lex, parse});
    var raw = findNode(loaded, 'Include').file.raw;
    assert.ok(Buffer.isBuffer(raw), 'file.raw is a Buffer');
    assert.equal(
      raw.toString('utf8'),
      fs.readFileSync(__dirname + '/bing.pg', 'utf8'),
    );
  });

  test('non-UTF-8 bytes survive a binary-filter read without corruption', () => {
    // A custom Buffer-returning read carrying non-UTF-8 bytes must reach
    // file.raw byte-for-byte (it is not lossily decoded through UTF-8).
    var filename = __dirname + '/test.pg';
    var bytes = Buffer.from([0xff, 0xfe, 0x00, 0x41]);
    // Use a RawInclude (non-.pg) so the bytes are not re-lexed as pugneum.
    var ast = parseSource('include:binary blob.bin', filename);
    var loaded = load(ast, {lex, parse, read: () => bytes});
    var raw = findNode(loaded, 'RawInclude').file.raw;
    assert.ok(Buffer.isBuffer(raw), 'file.raw is a Buffer');
    assert.deepEqual([...raw], [0xff, 0xfe, 0x00, 0x41]);
  });

  test('decodeSource rejects malformed UTF-8 at its first sequence byte', () => {
    for (const bytes of [
      [0x80],
      [0xc0, 0x80],
      [0xe0, 0x80, 0x80],
      [0xed, 0xa0, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0xf0, 0x9f, 0x92],
      [0x61, 0xc2, 0x20],
    ]) {
      assert.throws(
        () => load.decodeSource(Buffer.from(bytes), 'invalid.pg'),
        (err) => {
          const expectedOffset = bytes[0] === 0x61 ? 1 : 0;
          assert.equal(err.code, 'PUGNEUM:INVALID_UTF8');
          assert.equal(err.filename, 'invalid.pg');
          assert.equal(err.byteOffset, expectedOffset);
          assert.equal(err.line, 1);
          assert.equal(err.column, expectedOffset + 1);
          assert.equal(err.toJSON().location.byteOffset, expectedOffset);
          assert.match(err.msg, new RegExp('byte offset ' + expectedOffset));
          assert.doesNotMatch(err.message, /�/);
          return true;
        },
      );
    }
  });

  test('decodeSource rejects disallowed controls with byte and text locations', () => {
    for (const [control, notation] of [
      ['\0', 'U+0000'],
      ['\u000b', 'U+000B'],
      ['\u007f', 'U+007F'],
    ]) {
      const source = 'é\r\ntext' + control + 'tail';
      assert.throws(
        () => load.decodeSource(Buffer.from(source), 'control.pg'),
        (err) => {
          assert.equal(err.code, 'PUGNEUM:DISALLOWED_SOURCE_CONTROL');
          assert.equal(err.filename, 'control.pg');
          assert.equal(err.byteOffset, 8);
          assert.equal(err.line, 2);
          assert.equal(err.column, 5);
          assert.match(err.msg, new RegExp(notation.replace('+', '\\+')));
          assert.equal(err.source, source);
          return true;
        },
      );
    }
  });

  test('decodeSource accepts UTF-8 BOM, tabs, all newline forms, and Unicode', () => {
    const source = '\ufeffp snowman ☃\twide\r\nnext\rother\nlast';
    assert.equal(load.decodeSource(Buffer.from(source), 'valid.pg'), source);
    assert.strictEqual(load.decodeSource(source, 'valid.pg'), source);
  });

  test('structured dependencies reject malformed bytes before lexing', () => {
    const filename = path.join(__dirname, 'entry.pg');
    let lexes = 0;
    assert.throws(
      () =>
        load(parseSource('include child.pg', filename), {
          lex(source, options) {
            lexes++;
            return lex(source, options);
          },
          parse,
          read: () => Buffer.from([0x70, 0x20, 0xc0, 0x80]),
        }),
      (err) =>
        err.code === 'PUGNEUM:INVALID_UTF8' &&
        err.filename === path.join(__dirname, 'child.pg') &&
        err.byteOffset === 2,
    );
    assert.equal(lexes, 0);
  });

  test('a binary include validates only when its text view is requested', () => {
    const filename = path.join(__dirname, 'entry.pg');
    const bytes = Buffer.from([0xff, 0x00, 0x41]);
    const loaded = load(parseSource('include:binary blob.bin', filename), {
      lex,
      parse,
      read: () => bytes,
    });
    const file = findNode(loaded, 'RawInclude').file;

    const attached = file.raw;
    assert.notStrictEqual(attached, bytes);
    assert.deepEqual(attached, bytes);
    assert.throws(
      () => file.str,
      (err) => err.code === 'PUGNEUM:INVALID_UTF8' && err.byteOffset === 0,
    );
    assert.strictEqual(file.raw, attached);
  });

  for (const [kind, input] of [
    ['string', 'snowman: ☃'],
    ['Uint8Array', new Uint8Array(Buffer.from('snowman: ☃'))],
    [
      'foreign sliced Uint8Array',
      require('node:vm').runInNewContext(
        'new Uint8Array(bytes).subarray(1, -1)',
        {bytes: [0xff, ...Buffer.from('snowman: ☃'), 0xff]},
      ),
    ],
  ]) {
    test(`normalizes a ${kind} read result to exact bytes and text`, () => {
      assert.equal(load.decodeSource(input), 'snowman: ☃');
      const filename = path.join(__dirname, 'entry.pg');
      const loaded = load(parseSource('include value.txt', filename), {
        lex,
        parse,
        read: () => input,
      });
      const file = findNode(loaded, 'RawInclude').file;

      assert.ok(Buffer.isBuffer(file.raw));
      assert.equal(file.raw.toString('utf8'), 'snowman: ☃');
      assert.equal(file.str, 'snowman: ☃');
      if (typeof input !== 'string')
        assert.notEqual(file.raw.buffer, input.buffer);
    });
  }

  test('a filtered raw include decodes only when its text view is read', (t) => {
    const filename = path.join(__dirname, 'entry.pg');
    const source = 'include:binary blob.bin';
    const sources = Object.create(null);
    const bytes = Buffer.from('binary payload');
    let decodes = 0;
    const toString = Buffer.prototype.toString;
    t.mock.method(Buffer.prototype, 'toString', function (...args) {
      if (this.equals(bytes)) decodes++;
      return Reflect.apply(toString, this, args);
    });

    const loaded = load(parseSource(source, filename), {
      lex,
      parse,
      filename,
      source,
      sources,
      read: () => bytes,
    });
    const file = findNode(loaded, 'RawInclude').file;

    assert.notStrictEqual(file.raw, bytes);
    assert.deepEqual(file.raw, bytes);
    assert.equal(decodes, 0);
    assert.equal(Object.hasOwn(sources, file.fullPath), false);
    assert.equal(
      typeof Object.getOwnPropertyDescriptor(file, 'str').get,
      'function',
    );

    assert.equal(file.str, 'binary payload');
    assert.equal(decodes, 1);
    assert.equal(sources[file.fullPath], 'binary payload');
    assert.equal(
      Object.getOwnPropertyDescriptor(file, 'str').value,
      'binary payload',
    );
  });
});

describe('recursion depth limit', () => {
  test('shares structural depth across files and reuses it for siblings', () => {
    const wrap = (child) => 'section: '.repeat(84) + child;
    const source = wrap('include middle.pg') + '\n' + wrap('include middle.pg');
    const filename = path.join(__dirname, 'entry.pg');
    const leaf = path.join(__dirname, 'leaf.pg');
    const reads = [];
    function run(last) {
      reads.length = 0;
      return load(parseSource(source, filename), {
        filename,
        source,
        lex,
        parse,
        resolve: (name) => path.join(__dirname, name),
        read(full) {
          const name = path.basename(full);
          reads.push(name);
          if (name === 'middle.pg') return wrap('include leaf.pg');
          if (name === 'leaf.pg') return wrap(last);
          return 'raw';
        },
      });
    }
    // 3 × 84 tag/block pairs and 2 include/file/root triples leave two
    // edges for the final tag/block or raw include/file.
    for (const last of ['p', 'include text.txt']) {
      const loaded = run(last);
      walk.validate(loaded, {maxDepth: walk.MAX_AST_DEPTH});
      assert.throws(
        () => walk.validate(loaded, {maxDepth: walk.MAX_AST_DEPTH - 1}),
        {
          code: 'INVALID_AST',
          kind: 'depth',
        },
      );
    }
    for (const last of ['p text', 'include next.pg']) {
      assert.throws(
        () => run(last),
        (failure) =>
          failure.code === 'PUGNEUM:INVALID_AST' &&
          failure.filename === leaf &&
          failure.line === 1 &&
          /maximum structural depth of 512/.test(failure.msg),
      );
      assert.deepEqual(reads, ['middle.pg', 'leaf.pg']);
    }
  });

  test('each extends edge counts toward the loaded tree limit', () => {
    const filename = path.join(__dirname, 'entry.pg');
    const source = 'extends 1.pg';
    function chain(end) {
      return load(parseSource(source, filename), {
        filename,
        source,
        lex,
        parse,
        resolve: (name) => path.join(__dirname, name),
        read(full) {
          const step = Number(path.basename(full, '.pg'));
          return step === 170 ? end : 'extends ' + (step + 1) + '.pg';
        },
      });
    }
    assert.equal(chain('p').type, 'Block');
    assert.throws(() => chain('p text'), {
      code: 'PUGNEUM:INVALID_AST',
      filename: path.join(__dirname, '170.pg'),
    });
  });

  test('depth zero rejects the first structured edge before hooks or sources', () => {
    const filename = path.join(__dirname, 'entry.pg');
    const source = 'include child.pg';
    const sources = Object.create(null);
    let resolves = 0;
    let reads = 0;

    assert.throws(
      () =>
        load(parseSource(source, filename), {
          lex,
          parse,
          filename,
          source,
          sources,
          maxLoadDepth: 0,
          resolve() {
            resolves++;
            return '/virtual/child.pg';
          },
          read() {
            reads++;
            return Buffer.from('p child');
          },
        }),
      (err) =>
        err.code === 'PUGNEUM:LOAD_DEPTH_EXCEEDED' &&
        /maximum depth of 0/.test(err.msg),
    );
    assert.equal(resolves, 0);
    assert.equal(reads, 0);
    assert.deepEqual(Object.keys(sources), [filename]);
  });

  test('deep non-cyclic include chain throws coded LOAD_DEPTH_EXCEEDED', () => {
    // A long but non-cyclic include chain must abort with a coded PUGNEUM
    // error (well below the native stack ceiling), not an uncatchable
    // RangeError. A custom resolve/read synthesizes the chain in memory.
    var filename = __dirname + '/test.pg';
    var ast = parseSource('include step-0.pg', filename);
    var resolves = 0;
    var reads = 0;
    var resolve = (file) => {
      resolves++;
      return '/virtual/' + file;
    };
    var read = (full) => {
      reads++;
      var m = /step-(\d+)\.pg$/.exec(full);
      var n = m ? parseInt(m[1], 10) : 0;
      return Buffer.from('p step ' + n + '\ninclude step-' + (n + 1) + '.pg');
    };
    assert.throws(
      () =>
        load(ast, {
          lex,
          parse,
          resolve,
          read,
          maxLoadDepth: 16,
          allowUncontainedPathsForTrustedInput: true,
        }),
      (err) =>
        err.code === 'PUGNEUM:LOAD_DEPTH_EXCEEDED' &&
        /maximum depth of 16/.test(err.msg),
    );
    assert.equal(resolves, 16);
    assert.equal(reads, 16);
  });
});

describe('aggregate compilation limits', () => {
  test('bounds validation of a wide input', () => {
    const ast = {
      type: 'Block',
      nodes: [
        {type: 'Text', val: 'first'},
        {type: 'Text', val: 'second'},
      ],
    };

    assert.throws(
      () =>
        load(ast, {
          lex,
          parse,
          compilationLimits: {astNodes: 2},
        }),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'astNodes' &&
        failure.attempted === 3 &&
        failure.limit === 2,
    );
  });

  test('bounds custom-reader bytes before parsing dependency output', () => {
    const filename = '/virtual/entry.pg';
    const ast = parseSource('include child.pg', filename);
    let reads = 0;
    let parses = 0;

    assert.throws(
      () =>
        load(ast, {
          lex,
          parse(tokens, options) {
            parses++;
            return parse(tokens, options);
          },
          resolve: () => '/virtual/child.pg',
          read() {
            reads++;
            return Buffer.from('p child');
          },
          compilationLimits: {sourceBytes: 6},
          allowUncontainedPathsForTrustedInput: true,
        }),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'sourceBytes' &&
        failure.attempted === 7 &&
        failure.limit === 6,
    );
    assert.strictEqual(reads, 1);
    assert.strictEqual(parses, 0);
  });

  test('cached dependency bytes count once per occurrence', () => {
    for (const sourceBytes of [13, 14]) {
      let reads = 0;
      const run = () =>
        load(
          parseSource(
            'include child.pg\ninclude child.pg',
            '/virtual/entry.pg',
          ),
          {
            lex,
            parse,
            resolve: () => '/virtual/child.pg',
            read() {
              reads++;
              return 'p child';
            },
            dependencyCache: new Map(),
            compilationLimits: {sourceBytes},
            allowUncontainedPathsForTrustedInput: true,
          },
        );
      if (sourceBytes === 13)
        assert.throws(run, {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          line: 2,
          resource: 'sourceBytes',
          attempted: 14,
        });
      else run();
      assert.equal(reads, 1);
    }
  });

  test('charges repeated cached dependency edges while reading once', () => {
    const filename = '/virtual/entry.pg';
    const ast = parseSource('include child.pg\ninclude child.pg', filename);
    let reads = 0;

    assert.throws(
      () =>
        load(ast, {
          lex,
          parse,
          resolve: () => '/virtual/child.pg',
          read() {
            reads++;
            return Buffer.from('p child');
          },
          dependencyCache: new Map(),
          compilationLimits: {dependencyFiles: 1},
          allowUncontainedPathsForTrustedInput: true,
        }),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'dependencyFiles' &&
        failure.attempted === 2 &&
        failure.limit === 1,
    );
    assert.strictEqual(reads, 1);
  });
});

describe('canonical identity work', () => {
  test('virtual custom resolvers do not probe the filesystem', () => {
    const originalRealpath = fs.realpathSync.native;
    let probes = 0;
    fs.realpathSync.native = () => {
      probes++;
      throw new Error('unexpected realpath');
    };
    try {
      const filename = '/virtual/entry.pg';
      const source = 'include child.pg';
      const loaded = load(parseSource(source, filename), {
        lex,
        parse,
        resolve: (file) => '/virtual/' + file,
        read: () => Buffer.from('p virtual'),
        allowUncontainedPathsForTrustedInput: true,
      });
      assert.equal(findNode(loaded, 'Text').val, 'virtual');
      assert.strictEqual(probes, 0);
    } finally {
      fs.realpathSync.native = originalRealpath;
    }
  });

  test('default resolution caches entry, root, and repeated target realpaths', () => {
    const originalRealpath = fs.realpathSync.native;
    let realpaths = 0;
    fs.realpathSync.native = function (...args) {
      realpaths++;
      return originalRealpath.apply(this, args);
    };
    try {
      const filename = path.join(__dirname, 'foo.pg');
      const source = 'include bing.pg\ninclude bing.pg';
      load(parseSource(source, filename), {
        lex,
        parse,
        basedir: __dirname,
      });
      assert.equal(realpaths, 3);
    } finally {
      fs.realpathSync.native = originalRealpath;
    }
  });

  test('a custom canonicalizer can identify virtual aliases', () => {
    const filename = '/virtual/entry.pg';
    const source = 'include alias.pg';
    let reads = 0;

    assert.throws(
      () =>
        load(parseSource(source, filename), {
          lex,
          parse,
          resolve: () => '/virtual/alias.pg',
          canonicalize: () => '/virtual/document.pg',
          read() {
            reads++;
            return Buffer.from('p unreachable');
          },
        }),
      (err) => err.code === 'PUGNEUM:CIRCULAR_DEPENDENCY',
    );
    assert.equal(reads, 0);
  });
});
