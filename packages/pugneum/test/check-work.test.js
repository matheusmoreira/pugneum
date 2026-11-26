'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const rootedFilesystem = require('pugneum-filesystem');
const pg = require('../');
const check = require('../lib/check');

test('HTML node allocation is charged even inside inert templates', () => {
  const bytes = Buffer.from(
    '<template><img src="missing.png"><div></div></template>',
  );
  const run = (compilation) =>
    check({
      files: ['index.html'],
      outputDirectory: '/site',
      stagingFiles: {readFile: () => bytes},
      compilation,
    });
  const limited = pg.createCompilationContext({astNodes: 2});
  assert.throws(() => run(limited), {
    code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
    resource: 'astNodes',
    attempted: 3,
    limit: 2,
  });
  assert.strictEqual(limited.snapshot().used.astNodes, 2);
  const exact = pg.createCompilationContext({astNodes: 3});
  assert.deepStrictEqual(run(exact), []);
  assert.strictEqual(exact.snapshot().used.astNodes, 3);
});

function site(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-check-work-'));
  t.after(() => fs.rmSync(root, {recursive: true}));
  const actual = rootedFilesystem(root);
  return {
    root,
    write(name, text) {
      fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true});
      fs.writeFileSync(path.join(root, name), text);
    },
    run(files) {
      let reads = 0;
      const input = {
        readFile(name, options) {
          reads++;
          return actual.readFile(name, options);
        },
      };
      const diagnostics = check({
        files,
        stagingFiles: input,
        outputDirectory: root,
        compilation: pg.createCompilationContext(),
      });
      return {diagnostics, reads};
    },
  };
}

test('repeated navigation reads scale with unique documents per check', (t) => {
  const p = site(t);
  const files = Array.from({length: 60}, (_, i) => `page-${i}.html`);
  const navigation = files
    .map((name) => `<a href="${name}#heading">Page</a>`)
    .join('');
  for (const name of files)
    p.write(name, navigation + '<h1 id="heading">Heading</h1>');
  const result = p.run(files);
  assert.deepStrictEqual(result.diagnostics, []);
  assert.strictEqual(result.reads, files.length);
});

test('link targets come exclusively from each check’s current inventory', (t) => {
  const p = site(t);
  p.write(
    'index.html',
    '<a href="guide#heading">Guide</a><a href="manual.css">Manual</a><a href="missing.css">Missing</a><a href="stale.html">Stale</a>'.repeat(
      10,
    ),
  );
  p.write('guide/index.html', '<h1 id="heading">Heading</h1>');
  p.write('manual.css', 'body{}');
  p.write('stale.html', '<p>Retired</p>');
  const files = ['index.html', path.join('guide', 'index.html')];
  const first = p.run(files);
  assert.strictEqual(first.diagnostics.length, 30);
  assert.ok(
    first.diagnostics.every((entry) => entry.code === 'PUGNEUM:BROKEN_LINK'),
  );
  assert.strictEqual(first.reads, 2);
  const second = p.run(files.concat('manual.css'));
  assert.strictEqual(
    second.diagnostics.length,
    20,
    'newly inventoried assets must be recognized in the next check',
  );
  assert.strictEqual(second.reads, 2);
});
