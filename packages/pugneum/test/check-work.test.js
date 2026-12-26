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
    run(files, extensionless = false) {
      let reads = 0;
      const input = {
        root: actual.root,
        readFile(name, options) {
          reads++;
          return actual.readFile(name, options);
        },
      };
      const diagnostics = check({
        files,
        stagingFiles: input,
        outputDirectory: root,
        extensionless,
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

test('volume-equivalent links and fragments use the inventoried directory entry', (t) => {
  const p = site(t);
  p.write(
    'index.html',
    '<a href="POST.HTML#heading">Post</a><a href="POST.HTML#absent">Missing fragment</a>' +
      '<a href="guide/map.png">Map</a><a href="GUIDE/CAFE%CC%81#heading">Guide</a><a href="UNLISTED.HTML#heading">Unlisted</a>',
  );
  p.write('post.html', '<h1 id="heading">Post</h1>');
  p.write('guide/café.html', '<h1 id="heading">Guide</h1>');
  fs.linkSync(
    path.join(p.root, 'post.html'),
    path.join(p.root, 'unlisted.html'),
  );
  const [guide] = fs.readdirSync(path.join(p.root, 'guide'));
  const files = ['index.html', 'post.html', path.join('guide', guide)];
  if (!fs.existsSync(path.join(p.root, 'POST.HTML'))) {
    const native = p.run(files, true);
    assert.ok(
      native.diagnostics.some(
        ({code, message}) =>
          code === 'PUGNEUM:BROKEN_LINK' &&
          message.includes('POST.HTML#heading'),
      ),
    );
  }

  // Simulate case and normalization equivalence while realpath retains the
  // requested spelling. The unlisted entry shares the listed post's inode.
  const spellings = new Map([
    ['POST.HTML', 'post.html'],
    ['UNLISTED.HTML', 'unlisted.html'],
    ['GUIDE', 'guide'],
    ['CAFE\u0301.html', guide],
  ]);
  const root = fs.realpathSync.native(p.root);
  function physical(name) {
    if (typeof name !== 'string' || !name.startsWith(root + path.sep))
      return name;
    return path.join(
      root,
      ...path
        .relative(root, name)
        .split(path.sep)
        .map((part) => spellings.get(part) ?? part),
    );
  }
  const lstat = fs.lstatSync;
  const realpath = fs.realpathSync.native;
  t.mock.method(fs, 'lstatSync', (name, ...args) =>
    lstat(physical(name), ...args),
  );
  t.mock.method(fs.realpathSync, 'native', (name, ...args) => {
    const stored = physical(name);
    const resolved = realpath(stored, ...args);
    return stored === name ? resolved : name;
  });

  p.write('guide/map.png', 'image');
  files.push(path.join('GUIDE', 'map.png'));
  const first = p.run(files, true);
  assert.deepEqual(
    first.diagnostics.map(({code}) => code),
    ['PUGNEUM:BROKEN_FRAGMENT', 'PUGNEUM:BROKEN_LINK'],
  );
  assert.match(first.diagnostics[0].message, /POST.HTML#absent/);
  assert.match(first.diagnostics[1].message, /UNLISTED.HTML#heading/);
  assert.equal(first.reads, files.length - 1);
  const second = p.run([...files, 'unlisted.html'], true);
  assert.deepEqual(
    second.diagnostics.map(({code}) => code),
    ['PUGNEUM:BROKEN_FRAGMENT'],
  );
  assert.equal(second.reads, files.length);
});
