'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const pg = require('../');
const error = require('pugneum-error');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');

function fixture(t, bytes) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'pg-entry-boundary-'),
  );
  t.after(() => fs.rmSync(directory, {recursive: true}));
  const filename = path.join(directory, 'page.pg');
  fs.writeFileSync(filename, bytes);
  return filename;
}

test('dependency caching preserves relative resolution through trusted filesystem aliases', (t) => {
  const filename = fixture(t, 'include a/shared.pg\ninclude b/shared.pg');
  const root = path.dirname(filename);
  const shared = path.join(root, 'shared.pg');
  fs.writeFileSync(shared, 'include leaf.pg');
  for (const name of ['a', 'b']) {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'leaf.pg'), 'p ' + name);
    try {
      fs.symlinkSync(shared, path.join(directory, 'shared.pg'), 'file');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
        t.skip('file symlinks unavailable: ' + error.code);
        return;
      }
      throw error;
    }
  }
  for (const dependencyCache of [undefined, new Map()])
    assert.strictEqual(
      pg.renderFile(filename, {
        allowUncontainedPathsForTrustedInput: true,
        dependencyCache,
        warnings: [],
      }),
      '<p>a</p><p>b</p>',
    );
});

test('relative entry filenames keep spaces in directory names', () => {
  for (const folder of [' notes', '\u00a0notes']) {
    const entry = path.join(folder, 'guide.pg');
    const candidates = [];
    load.resolve('@@pugneum/mock-lib/greeting.pg', entry, {
      [Symbol.for('pugneum.observeDependencyPath')]: (file) =>
        candidates.push(file),
    });
    assert.equal(
      candidates[0],
      path.resolve(folder, 'node_modules/@pugneum/mock-lib'),
    );
    for (const filename of [entry, path.resolve(entry)]) {
      const html = pg.render('include intro.pg', {
        filename,
        read(file) {
          assert.equal(file, path.resolve(folder, 'intro.pg'));
          return 'p Intro';
        },
      });
      assert.equal(html, '<p>Intro</p>');
    }
  }
});

test('render and renderFile read hidden and inherited settings once', (t) => {
  const source = 'include child.pg';
  const filename = fixture(t, source);
  for (const render of [
    (options) => pg.render(source, options),
    (options) => pg.renderFile(filename, options),
  ]) {
    let reads = 0;
    const options = Object.create({
      filename,
      get read() {
        reads++;
        return (path, settings) => 'p ' + settings.label;
      },
    });
    options.label = 'Child';
    assert.equal(render(options), '<p>Child</p>');
    assert.equal(reads, 1);

    Object.defineProperty(options, 'maxLoadDepth', {value: 0});
    assert.throws(() => render(options), {code: 'PUGNEUM:LOAD_DEPTH_EXCEEDED'});
    assert.equal(reads, 2);
  }
});

test('nonstring render inputs use the documented TypeError boundary', () => {
  for (const source of [
    undefined,
    null,
    123,
    false,
    {},
    [],
    Buffer.from('p x'),
  ]) {
    assert.throws(() => pg.render(source), TypeError);
  }
});

test('failed decoding retains entry charges for both file and string input', (t) => {
  const filename = fixture(t, Buffer.from([0x70, 0x20, 0x80]));
  for (const mode of ['file', 'string']) {
    const compilationContext = pg.createCompilationContext({sourceBytes: 6});
    const options = {compilationContext, warnings: []};
    assert.throws(
      () =>
        mode === 'file'
          ? pg.renderFile(filename, options)
          : pg.render('p\0x', options),
      {
        code:
          mode === 'file'
            ? 'PUGNEUM:INVALID_UTF8'
            : 'PUGNEUM:DISALLOWED_SOURCE_CONTROL',
      },
    );
    assert.strictEqual(compilationContext.snapshot().used.sourceBytes, 3);
    assert.strictEqual(pg.render('p x', options), '<p>x</p>');
    assert.strictEqual(compilationContext.snapshot().used.sourceBytes, 6);
    assert.throws(() => pg.render('p y', options), {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
    });
    assert.strictEqual(compilationContext.snapshot().used.sourceBytes, 6);
  }
  fs.writeFileSync(filename, '\ufeffp x');
  const compilationContext = pg.createCompilationContext({sourceBytes: 6});
  assert.strictEqual(
    pg.renderFile(filename, {compilationContext, warnings: []}),
    '<p>x</p>',
  );
  assert.strictEqual(compilationContext.snapshot().used.sourceBytes, 6);
});

test('early entry failures release diagnostic source indexes', (t) => {
  const source = 'p first\np second\np third\np fourth\np fifth\np sixth';
  const invalid = source + '\0';
  const filename = fixture(t, invalid);
  const calls = [
    () => pg.render(invalid, {warnings: []}),
    () => pg.renderFile(filename, {warnings: []}),
    () =>
      pg.render(source, {compilationLimits: {sourceBytes: 0}, warnings: []}),
  ];
  for (const call of calls) {
    let failure;
    try {
      call();
    } catch (caught) {
      failure = caught;
    }
    assert.ok(failure && typeof failure.source === 'string');
    const originalCharCodeAt = String.prototype.charCodeAt;
    let scans = 0;
    String.prototype.charCodeAt = function (index) {
      if (String(this) === failure.source) scans++;
      return originalCharCodeAt.call(this, index);
    };
    try {
      error('CACHE_PROBE', 'probe', {
        source: failure.source,
        line: failure.line || 1,
      });
    } finally {
      String.prototype.charCodeAt = originalCharCodeAt;
      error.clearSourceCache();
    }
    assert.ok(scans > 0, failure.code + ' retained its source cache');
  }
});

test('near-safe-integer capacity failures preserve compilation classification', (t) => {
  const filename = fixture(t, 'p tiny');
  for (const mode of ['entry', 'dependency']) {
    const compilationContext = pg.createCompilationContext({
      sourceBytes: Number.MAX_SAFE_INTEGER,
    });
    const used = Number.MAX_SAFE_INTEGER - 1;
    compilationContext.charge('sourceBytes', used);
    const options = {
      filename: path.join(path.dirname(filename), 'main.pg'),
      lex,
      parse,
      compilationContext,
    };
    assert.throws(
      () =>
        mode === 'entry'
          ? pg.renderFile(filename, {compilationContext, warnings: []})
          : load(
              parse(lex('include page.pg', {filename: options.filename})),
              options,
            ),
      {code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED', resource: 'sourceBytes'},
    );
    assert.strictEqual(compilationContext.snapshot().used.sourceBytes, used);
  }
});
