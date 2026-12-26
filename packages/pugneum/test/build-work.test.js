'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const createTempDirectory = require('../../../test/helpers/create-temp-directory');
const rootedFilesystem = require('pugneum-filesystem');
const pg = require('../');

test('sibling assets and pages prepare their staging parent once per build', (t) => {
  const cwd = createTempDirectory('pg-build-work-');
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  fs.mkdirSync(path.join(cwd, 'src/group'), {recursive: true});
  fs.mkdirSync(path.join(cwd, 'static'));
  const shared = path.join(cwd, 'src/_shared.pg');
  const expected = [];
  for (let i = 0; i < 36; i++) {
    fs.writeFileSync(
      path.join(cwd, `src/group/page-${i}.pg`),
      'include ../_shared.pg',
    );
    fs.writeFileSync(path.join(cwd, `static/file-${i}.css`), `asset ${i}`);
    expected.push(
      path.join('group', `page-${i}.html`),
      path.join('group', `file-${i}.css`),
    );
  }
  const calls = new Map();
  const assetRoot = fs.realpathSync.native(path.join(cwd, 'static'));
  let assetReaders = 0;
  const factory = t.mock.method(
    require.cache[require.resolve('pugneum-filesystem')],
    'exports',
    (root) => {
      const files = rootedFilesystem(root);
      if (files.root === assetRoot) assetReaders++;
      return {
        ...files,
        ensureDirectory(name) {
          const key = path.join(files.root, name);
          calls.set(key, (calls.get(key) || 0) + 1);
          return files.ensureDirectory(name);
        },
      };
    },
  );
  Object.assign(factory, rootedFilesystem);
  const readFile = fs.readFileSync;
  let dependencyReads = 0;
  t.mock.method(fs, 'readFileSync', function (filename) {
    if (filename === shared) dependencyReads++;
    return Reflect.apply(readFile, this, arguments);
  });
  for (const text of ['First', 'Second']) {
    calls.clear();
    assetReaders = 0;
    dependencyReads = 0;
    fs.writeFileSync(shared, 'p ' + text);
    const start = performance.now();
    const result = pg.build(
      {
        inputDirectory: 'src',
        outputDirectory: 'site',
        exclude: ['**/_*.pg'],
        assets: [{from: 'static', to: 'group'}],
      },
      {cwd},
    );
    t.diagnostic(
      `${text} build: ${(performance.now() - start).toFixed(2)} ms, ${[
        ...calls.values(),
      ].reduce((a, b) => a + b, 0)} parent preparations`,
    );
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.deepStrictEqual(result.files, expected.sort());
    assert.deepEqual(fs.readdirSync(path.join(cwd, 'site')), ['group']);
    for (let i = 0; i < 36; i++) {
      assert.strictEqual(
        fs.readFileSync(path.join(cwd, `site/group/page-${i}.html`), 'utf8'),
        `<p>${text}</p>`,
      );
      assert.strictEqual(
        fs.readFileSync(path.join(cwd, `site/group/file-${i}.css`), 'utf8'),
        `asset ${i}`,
      );
    }
    assert.strictEqual(dependencyReads, 1);
    assert.strictEqual(
      assetReaders,
      1,
      'one rooted reader per asset directory',
    );
    assert.strictEqual(
      calls.size,
      1,
      'one private staging parent; publication moves the complete tree',
    );
    assert.ok([...calls.values()].every((count) => count === 1));
  }
});
