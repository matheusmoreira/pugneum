'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {describe, test} = require('node:test');
const pg = require('../');

function project(t, config = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-check-test-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  const write = (name, content) => {
    const filename = path.join(cwd, name);
    fs.mkdirSync(path.dirname(filename), {recursive: true});
    fs.writeFileSync(filename, content);
  };
  write(
    'pugneum.json',
    JSON.stringify({inputDirectory: 'src', outputDirectory: 'site', ...config}),
  );
  write('src/index.pg', 'p Hello');
  return {
    cwd,
    write,
    build: (options) => pg.build(undefined, {cwd, check: true, ...options}),
  };
}

describe('check mode', () => {
  test('collects independent failures in path order without creating the output directory', (t) => {
    const p = project(t);
    p.write('src/a.pg', 'p(');
    p.write('src/z.pg', '+missing');
    const result = p.build();
    assert.strictEqual(result.ok, false);
    assert.deepStrictEqual(
      result.diagnostics.map((entry) => path.basename(entry.location.filename)),
      ['a.pg', 'z.pg'],
    );
    assert.strictEqual(result.published, false);
    assert.ok(!fs.existsSync(path.join(p.cwd, 'site')));
  });

  test('checks raw HTML, copied documents, local fragments, labels, and ARIA targets', (t) => {
    const p = project(t, {assets: [{from: 'static', to: '.'}]});
    p.write('static/other.html', '<h2 id="present">Other</h2>');
    p.write(
      'src/index.pg',
      '| <img src="missing.png"><label for="absent">Name</label><div aria-labelledby="absent" aria-describedby="hint"></div><a href="other.html#absent">Jump</a><i id="duplicate"></i><i id="duplicate"></i>',
    );
    const result = p.build();
    const codes = result.diagnostics.map((entry) => entry.code);
    for (const code of [
      'IMG_WITHOUT_ALT',
      'BROKEN_LINK',
      'INVALID_LABEL_TARGET',
      'MISSING_ID_TARGET',
      'BROKEN_FRAGMENT',
      'DUPLICATE_ID',
    ])
      assert.ok(codes.includes('PUGNEUM:' + code), code);
    assert.strictEqual(
      codes.filter((code) => code === 'PUGNEUM:DUPLICATE_ID').length,
      1,
    );
    assert.ok(
      result.diagnostics.every((entry) =>
        entry.location.filename.endsWith('index.html'),
      ),
    );
  });

  test('resolves effective bases, encoded names, directories, srcset, and legacy anchors', (t) => {
    const p = project(t, {
      siteUrl: 'https://example.test/blog/',
      assets: [{from: 'static', to: '.'}],
    });
    p.write('static/images/a b.png', Buffer.from([0, 1]));
    p.write(
      'static/guide/index.html',
      '<h2 id="café">Heading</h2><a name="legacy"></a>',
    );
    p.write(
      'src/index.pg',
      '| <base href="https://example.test/blog/guide/"><a href="?q=1#caf%C3%A9">A</a><a href="#legacy">B</a><a href="#top">Top</a><a href="https://external.test/missing">External</a><img alt="" src="../images/a%20b.png" srcset="data:image/png;base64,AAAA 1x, ../images/a%20b.png 2x"><input id="name"><label for="name">Name</label><label>Implicit<input></label>',
    );
    const result = p.build();
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.deepStrictEqual(result.diagnostics, []);
  });

  test('uses preserved assets but excludes stale owned outputs from the future site', (t) => {
    const p = project(t);
    p.write('src/old.pg', 'h1#old Old');
    assert.strictEqual(p.build({check: false}).ok, true);
    p.write('site/manual.css', 'body{}');
    const manifest = fs.readFileSync(
      path.join(p.cwd, 'site/.pugneum-manifest.json'),
    );
    fs.unlinkSync(path.join(p.cwd, 'src/old.pg'));
    p.write(
      'src/index.pg',
      'link(rel=stylesheet href=manual.css)\na(href="old.html#old") Stale',
    );
    const result = p.build();
    assert.strictEqual(result.diagnostics.length, 1);
    assert.strictEqual(result.diagnostics[0].code, 'PUGNEUM:BROKEN_LINK');
    assert.deepStrictEqual(
      fs.readFileSync(path.join(p.cwd, 'site/.pugneum-manifest.json')),
      manifest,
    );
    assert.ok(fs.existsSync(path.join(p.cwd, 'site/old.html')));
  });

  test('emits one JSON result, including configuration errors and selected warning failures', (t) => {
    const p = project(t, {checks: {links: false}});
    p.write('src/index.pg', 'img(src="decorative.png")');
    const run = (...args) =>
      spawnSync(
        process.execPath,
        [path.join(__dirname, '../cli.js'), '--diagnostics=json', ...args],
        {cwd: p.cwd, encoding: 'utf8', timeout: 10000},
      );
    const result = run('--check', '--warnings-as-errors=IMG_WITHOUT_ALT');
    assert.strictEqual(result.status, 6, result.stderr);
    assert.strictEqual(result.stderr, '');
    assert.strictEqual(
      JSON.parse(result.stdout).diagnostics[0].severity,
      'error',
    );
    const invalidArg = run('--bad');
    assert.strictEqual(invalidArg.status, 1);
    assert.strictEqual(JSON.parse(invalidArg.stdout).ok, false);
    p.write('pugneum.json', '{');
    const invalid = run('--check');
    assert.strictEqual(invalid.status, 1);
    assert.strictEqual(invalid.stderr, '');
    assert.match(
      JSON.parse(invalid.stdout).diagnostics[0].message,
      /Invalid JSON/,
    );
  });

  test('warnings-as-errors also prevents normal publication and template content is inert', (t) => {
    const p = project(t, {warningsAsErrors: ['IMG_WITHOUT_ALT']});
    assert.strictEqual(p.build({check: false}).published, true);
    p.write('src/index.pg', 'img(src="missing.png")');
    const result = p.build({check: false});
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.published, false);
    assert.strictEqual(
      fs.readFileSync(path.join(p.cwd, 'site/index.html'), 'utf8'),
      '<p>Hello</p>',
    );
    p.write(
      'src/index.pg',
      '| <template><img src="missing.png"><label for="missing">Inert</label></template>',
    );
    assert.strictEqual(p.build().ok, true);
  });
});
