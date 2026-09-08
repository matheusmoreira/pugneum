'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {describe, test} = require('node:test');
const pg = require('../');

function project(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-build-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  function write(name, content) {
    const filename = path.join(cwd, name);
    fs.mkdirSync(path.dirname(filename), {recursive: true});
    fs.writeFileSync(filename, content);
  }
  write('src/index.pg', 'p Hello');
  return {
    cwd,
    write,
    read: (name) => fs.readFileSync(path.join(cwd, name), 'utf8'),
    build: (config, options) =>
      pg.build(
        {inputDirectory: 'src', outputDirectory: 'site', ...config},
        {cwd, ...options},
      ),
  };
}

describe('directory build API', () => {
  test('fresh calls see dependency edits and discard earlier warnings and budgets', (t) => {
    const p = project(t);
    p.write('shared/part.pg', 'a(href=‘/old’) Old');
    p.write('src/index.pg', 'include ../shared/part.pg');
    const config = {baseDirectory: '.', compilationLimits: {sourceBytes: 100}};
    const before = process.cwd();
    const first = p.build(config);
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.diagnostics.length, 1);
    p.write('shared/part.pg', 'p New');
    const second = p.build(config);
    assert.strictEqual(second.ok, true);
    assert.deepStrictEqual(second.files, ['index.html']);
    assert.deepStrictEqual(second.diagnostics, []);
    assert.strictEqual(p.read('site/index.html'), '<p>New</p>');
    assert.strictEqual(process.cwd(), before);
  });

  test('returns located failure records and recovers without publishing failed output', (t) => {
    const p = project(t);
    assert.strictEqual(p.build().published, true);
    const manifest = p.read('site/.pugneum-manifest.json');
    p.write('src/index.pg', 'p(');
    const failure = p.build();
    assert.strictEqual(failure.ok, false);
    assert.strictEqual(failure.published, false);
    assert.strictEqual(failure.exitCode, 6);
    assert.strictEqual(
      failure.diagnostics[0].location.filename,
      path.join(p.cwd, 'src/index.pg'),
    );
    assert.strictEqual(failure.diagnostics[0].schemaVersion, 1);
    assert.strictEqual(failure.diagnostics[0].severity, 'error');
    assert.strictEqual(p.read('site/.pugneum-manifest.json'), manifest);
    assert.strictEqual(p.read('site/index.html'), '<p>Hello</p>');
    p.write('src/index.pg', 'p Recovered');
    assert.strictEqual(p.build().ok, true);
  });
});
