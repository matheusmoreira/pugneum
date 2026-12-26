'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const createTempDirectory = require('../../../test/helpers/create-temp-directory');
const pg = require('../');

function project(t) {
  const cwd = createTempDirectory('pg-disposable-');
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  function write(name, data) {
    const filename = path.join(cwd, name);
    fs.mkdirSync(path.dirname(filename), {recursive: true});
    fs.writeFileSync(filename, data);
  }
  write('src/index.pg', 'p Hello');
  write('static/value', 'asset');
  return {
    cwd,
    write,
    site: path.join(cwd, 'site'),
    read: (name) => fs.readFileSync(path.join(cwd, name), 'utf8'),
    build: (config = {}, options = {}) =>
      pg.build(
        {inputDirectory: 'src', outputDirectory: 'site', ...config},
        {cwd, ...options},
      ),
  };
}

function snapshot(root) {
  const result = [];
  function visit(directory) {
    for (const entry of fs
      .readdirSync(directory, {withFileTypes: true})
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = path.join(directory, entry.name);
      result.push([
        path.relative(root, filename),
        entry.isDirectory() ? 'directory' : fs.readFileSync(filename, 'base64'),
      ]);
      if (entry.isDirectory()) visit(filename);
    }
  }
  visit(root);
  return result;
}

function success(result) {
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
}

test('each rebuild matches fresh output across file, subtree and empty inventories', (t) => {
  const reused = project(t);
  for (const destination of [
    'assets/logo',
    'assets/logo/icon.svg',
    null,
    'assets/logo',
  ]) {
    const config = {
      assets: destination ? [{from: 'static/value', to: destination}] : [],
    };
    if (fs.existsSync(reused.site)) {
      reused.write('site/hand-added', 'discard');
      fs.mkdirSync(path.join(reused.site, 'untracked/empty'), {
        recursive: true,
      });
    }
    success(reused.build(config));
    const fresh = project(t);
    success(fresh.build(config));
    assert.deepEqual(snapshot(reused.site), snapshot(fresh.site));
  }
  fs.unlinkSync(path.join(reused.cwd, 'src/index.pg'));
  success(reused.build());
  assert.deepEqual(fs.readdirSync(reused.site), []);
});

test('check uses the complete staged tree across old topology conflicts without publishing', (t) => {
  const p = project(t);
  success(p.build({assets: [{from: 'static/value', to: 'asset'}]}));
  const before = snapshot(p.site);
  const identity = fs.statSync(p.site).ino;
  p.write('src/index.pg', 'a(href="asset/value.txt") Asset');
  const config = {assets: [{from: 'static/value', to: 'asset/value.txt'}]};
  const result = p.build(config, {check: true});
  success(result);
  assert.equal(result.published, false);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(fs.statSync(p.site).ino, identity);
  assert.deepEqual(snapshot(p.site), before);
  success(p.build(config));
  assert.equal(p.read('site/asset/value.txt'), 'asset');
});

test('a failed first compilation leaves output absent', (t) => {
  const p = project(t);
  p.write('src/index.pg', 'p(');
  assert.equal(p.build().ok, false);
  assert.equal(fs.existsSync(p.site), false);
  assert.deepEqual(fs.readdirSync(p.cwd).sort(), ['src', 'static']);
});

test('a partial staging write leaves the previous site intact', (t) => {
  const p = project(t);
  success(p.build());
  p.write('site/manual', 'previous manual file');
  const before = snapshot(p.site);
  p.write('src/index.pg', 'p New');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', function (target, data) {
    if (data !== '<p>New</p>') return Reflect.apply(write, this, arguments);
    write(target, 'partial');
    throw Object.assign(new Error('staging write failed'), {code: 'EIO'});
  });
  const result = p.build();
  assert.equal(result.ok, false);
  assert.equal(result.published, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.diagnostics[0].code, 'PUGNEUM:CLI_OUTPUT_ERROR');
  assert.match(result.diagnostics[0].message, /staging write failed/);
  assert.deepEqual(snapshot(p.site), before);
  assert.deepEqual(fs.readdirSync(p.cwd).sort(), ['site', 'src', 'static']);
});

test('an exact page budget covers all output in build and check modes', (t) => {
  const p = project(t);
  for (const check of [true, false]) {
    const result = p.build(
      {compilationLimits: {outputBytes: Buffer.byteLength('<p>Hello</p>')}},
      {check},
    );
    success(result);
    assert.equal(result.published, !check);
    assert.deepEqual(result.files, ['index.html']);
    assert.equal(fs.existsSync(p.site), !check);
  }
  assert.deepEqual(fs.readdirSync(p.site), ['index.html']);
});

test('a complete site with feeds needs only directory renames', (t) => {
  const p = project(t);
  success(p.build());
  const rename = fs.renameSync;
  const swaps = [];
  t.mock.method(fs, 'renameSync', (from, to) => {
    swaps.push([path.basename(from), path.basename(to)]);
    return rename(from, to);
  });
  const result = p.build({
    assets: [{from: 'static/value', to: 'value'}],
    feeds: {url: 'https://example.test/', title: 'Site', description: 'Site'},
  });
  success(result);
  assert.equal(swaps.length, 2, JSON.stringify(swaps));
  assert.equal(swaps[0][0], 'site');
  assert.equal(swaps[1][1], 'site');
  assert.deepEqual(result.files, [
    'atom.xml',
    'index.html',
    'rss.xml',
    'value',
  ]);
  assert.deepEqual(fs.readdirSync(p.site).sort(), result.files);
  assert.deepEqual(fs.readdirSync(p.cwd).sort(), ['site', 'src', 'static']);
});

test('directory promotion failure restores the prior root and removes staging', (t) => {
  const p = project(t);
  success(p.build());
  p.write('site/manual', 'keep on failure');
  fs.mkdirSync(path.join(p.site, 'empty'));
  const before = snapshot(p.site);
  const identity = fs.statSync(p.site).ino;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (
      path.basename(source).includes('.pugneum-stage-') &&
      path.basename(destination) === 'site'
    )
      throw Object.assign(new Error('promotion failed'), {code: 'EIO'});
    return rename(source, destination);
  });
  p.write('src/index.pg', 'p New');
  const result = p.build();
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.published, false);
  assert.equal(fs.statSync(p.site).ino, identity);
  assert.deepEqual(snapshot(p.site), before);
  assert.deepEqual(fs.readdirSync(p.cwd).sort(), ['site', 'src', 'static']);
});

test('postpublication backup cleanup failures remain warnings under warningsAsErrors', (t) => {
  const p = project(t);
  success(p.build());
  const rm = fs.rmSync;
  t.mock.method(fs, 'rmSync', (filename, options) => {
    if (path.basename(filename).endsWith('.directory-rollback'))
      throw Object.assign(new Error('backup busy'), {code: 'EIO'});
    return rm(filename, options);
  });
  p.write('src/index.pg', 'p New');
  const result = p.build({warningsAsErrors: true});
  success(result);
  assert.equal(result.published, true);
  assert.equal(p.read('site/index.html'), '<p>New</p>');
  assert.deepEqual(
    result.diagnostics.map((d) => [d.code, d.severity]),
    [['PUGNEUM:OUTPUT_CLEANUP_FAILED', 'warning']],
  );
  const backup = fs
    .readdirSync(p.cwd)
    .find((name) => name.endsWith('.directory-rollback'));
  assert.equal(
    p.read(path.join(backup, 'previous/index.html')),
    '<p>Hello</p>',
  );
});

test('disposable output cannot contain source roots, assets or configuration', (t) => {
  const p = project(t);
  p.write('site/source.css', 'keep');
  const configurations = [
    {outputDirectory: 'src'},
    {outputDirectory: '.'},
    {baseDirectory: 'site'},
    {assets: [{from: 'site/source.css', to: 'copied.css'}]},
    {assets: [{from: 'site', to: '.'}]},
    {watchTargets: ['site/source.css']},
  ];
  for (const check of [false, true]) {
    for (const config of configurations) {
      const result = p.build(config, {check});
      assert.equal(result.ok, false, JSON.stringify(config));
      assert.equal(result.exitCode, 1);
      assert.match(
        result.diagnostics[0].message,
        /disposable output directory must not contain/,
      );
      assert.equal(p.read('src/index.pg'), 'p Hello');
      assert.equal(p.read('site/source.css'), 'keep');
    }
    p.write(
      'site/config.json',
      JSON.stringify({inputDirectory: 'src', outputDirectory: 'site'}),
    );
    const result = pg.build('site/config.json', {cwd: p.cwd, check});
    assert.equal(result.ok, false);
    assert.match(result.diagnostics[0].message, /configuration file/);
  }
});

test('native-equivalent output spellings allow the root and reject source descendants', (t) => {
  const p = project(t);
  p.write('site/previous', 'previous');
  const alias = path.join(p.cwd, 'SITE');
  if (!fs.existsSync(alias)) {
    // Supply the native Win32 equality result on a case-sensitive test volume.
    fs.symlinkSync(p.site, alias, 'junction');
    const relative = path.relative;
    t.mock.method(path, 'relative', (from, to) =>
      from === p.site && to === alias
        ? path.win32.relative(from, to)
        : relative(from, to),
    );
  }
  for (const check of [true, false])
    success(p.build({outputDirectory: 'SITE'}, {check}));
  const blocked = p.build({
    outputDirectory: 'SITE',
    watchTargets: ['SITE/index.html'],
  });
  assert.equal(blocked.published, false);
  assert.equal(blocked.diagnostics[0].code, 'PUGNEUM:CLI_OUTPUT_ERROR');
  assert.equal(p.read('site/index.html'), '<p>Hello</p>');
});

test('the physical output identity cannot also be an input or its ancestor', (t) => {
  if (path.sep !== '/') return t.skip('POSIX spelling-preserving volume');
  const p = project(t);
  p.write('src/nested/second.pg', 'p Second');
  const stored = path.join(p.cwd, 'src');
  const spelling = path.join(p.cwd, 'SRC');
  // Simulate a volume whose realpath preserves both lookup spellings.
  const real = fs.realpathSync.native;
  const stat = fs.statSync;
  t.mock.method(fs.realpathSync, 'native', (name, ...args) =>
    name === spelling ? spelling : real(name, ...args),
  );
  t.mock.method(fs, 'statSync', (name, ...args) =>
    stat(name === spelling ? stored : name, ...args),
  );
  for (const inputDirectory of ['src', 'src/nested']) {
    const result = p.build(
      {outputDirectory: 'SRC', inputDirectory},
      {check: true},
    );
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, 'PUGNEUM:CLI_OUTPUT_ERROR');
    assert.match(result.diagnostics[0].message, /input directory/);
    assert.equal(p.read('src/index.pg'), 'p Hello');
  }
});

test('page and asset discovery skip a nested output by its directory identity', (t) => {
  if (path.sep !== '/') return t.skip('POSIX spelling-preserving volume');
  const p = project(t);
  p.write('src/site/previous.pg', 'p Old publication');
  const stored = path.join(p.cwd, 'src/site');
  const alias = path.join(p.cwd, 'src/SITE');
  // Simulate a volume that preserves the lookup spelling for this directory.
  const real = fs.realpathSync.native;
  const stat = fs.statSync;
  t.mock.method(fs.realpathSync, 'native', (name, ...args) =>
    name === alias ? alias : real(name, ...args),
  );
  t.mock.method(fs, 'statSync', (name, ...args) =>
    stat(name === alias ? stored : name, ...args),
  );
  const result = p.build(
    {outputDirectory: 'src/SITE', assets: [{from: 'src', to: 'copy'}]},
    {check: true},
  );
  success(result);
  assert.deepEqual(result.files, [path.join('copy', 'index.pg'), 'index.html']);
  assert.equal(p.read('src/site/previous.pg'), 'p Old publication');
});

test('a prospective output uses the volume spelling of a watched descendant', async (t) => {
  if (path.sep !== '/') return t.skip('POSIX volume equivalence');
  for (const [actual, alternate] of [
    ['site', 'SITE'],
    ['café', 'cafe\u0301'],
  ]) {
    await t.test(alternate, (t) => {
      const p = project(t);
      const options = {
        outputDirectory: 'uncreated/' + actual,
        watchTargets: ['uncreated/' + alternate + '/index.html'],
      };
      p.write('static/' + actual, 'volume check');
      if (!fs.existsSync(path.join(p.cwd, 'static', alternate))) {
        // Distinct on this native volume. Then simulate equivalence only
        // inside the private spelling probe for the prospective output.
        success(p.build(options, {check: true}));
        const stat = fs.statSync;
        t.mock.method(fs, 'statSync', (name, options) => {
          if (
            typeof name === 'string' &&
            name.includes('.names.pugneum-stage-')
          )
            name = name.replace(path.sep + alternate, path.sep + actual);
          return stat(name, options);
        });
      }
      for (const check of [true, false]) {
        const result = p.build(options, {check});
        assert.equal(result.outputDirectory, undefined);
        assert.equal(result.diagnostics[0].code, 'PUGNEUM:CLI_OUTPUT_ERROR');
        assert.match(result.diagnostics[0].message, /watch input/);
      }
      assert.equal(fs.existsSync(path.join(p.cwd, 'uncreated')), false);
      assert.ok(
        !fs.readdirSync(p.cwd).some((name) => name.includes('.names.')),
      );
    });
  }
});

test('loaded include dependencies inside disposable output prevent publication', (t) => {
  const p = project(t);
  p.write('site/old.pg', 'p Existing source');
  p.write('src/index.pg', 'include ../site/old.pg');
  for (const check of [false, true]) {
    const result = p.build({baseDirectory: '.'}, {check});
    assert.equal(result.ok, false);
    assert.match(result.diagnostics[0].message, /loaded source dependency/);
    assert.equal(p.read('site/old.pg'), 'p Existing source');
    assert.equal(fs.existsSync(path.join(p.site, 'index.html')), false);
  }
});

test('source paths cannot depend on links inside disposable output', (t) => {
  const p = project(t);
  fs.mkdirSync(p.site);
  const link = (target, name, directory = true) =>
    fs.symlinkSync(
      path.join(p.cwd, target),
      path.join(p.cwd, name),
      directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file',
    );
  try {
    link('src', 'site/input');
    link('site', 'alias');
    link('site/input', 'indirect');
    link('static', 'site/assets');
    p.write(
      'config.json',
      JSON.stringify({inputDirectory: 'src', outputDirectory: 'site'}),
    );
    link('config.json', 'site/config.json', false);
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code))
      return t.skip('symlinks unavailable');
    throw error;
  }
  for (const check of [false, true]) {
    for (const config of [
      {inputDirectory: 'site/input'},
      {inputDirectory: 'alias/input'},
      {inputDirectory: 'indirect'},
      {baseDirectory: 'alias/input'},
      {assets: [{from: 'alias/assets', to: 'assets'}]},
      {watchTargets: ['alias/input/index.pg']},
    ]) {
      const result = p.build(config, {check});
      assert.equal(result.ok, false, JSON.stringify(config));
      assert.match(
        result.diagnostics[0].message,
        /disposable output directory must not contain/,
      );
    }
    const result = pg.build('alias/config.json', {cwd: p.cwd, check});
    assert.equal(result.ok, false);
    assert.match(result.diagnostics[0].message, /configuration file/);
  }
  assert.equal(p.read('site/input/index.pg'), 'p Hello');
});

test('dependency lookup routes must survive disposable output replacement', (t) => {
  const p = project(t);
  p.write('content/part.pg', 'p Included');
  p.write('content/part.txt', 'Included raw');
  fs.mkdirSync(p.site);
  try {
    for (const name of ['part.pg', 'part.txt'])
      fs.symlinkSync(
        path.join(p.cwd, 'content', name),
        path.join(p.site, name),
        'file',
      );
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code))
      return t.skip('symlinks unavailable');
    throw error;
  }
  for (const name of ['part.pg', 'part.txt']) {
    p.write('src/index.pg', 'include ../site/' + name);
    const result = p.build({baseDirectory: '.'});
    assert.equal(result.ok, false);
    assert.match(result.diagnostics[0].message, /loaded source dependency/);
    assert.ok(fs.lstatSync(path.join(p.site, name)).isSymbolicLink());
    assert.ok(result.dependencies.includes(path.join(p.site, name)));
  }
});

test('non-directory package probes retain their traversed prefix without blocking an independent installation', (t) => {
  const p = project(t);
  p.write('src/index.pg', 'include @pg-probe-test/page.pg');
  p.write('src/node_modules/pg-probe-test', 'not a package');
  p.write('node_modules/pg-probe-test/page.pg', 'p Parent package');
  for (const check of [true, false]) {
    const result = p.build({}, {check});
    success(result);
    assert.ok(
      result.dependencies.includes(
        path.join(p.cwd, 'src/node_modules/pg-probe-test/package.json'),
      ),
    );
  }
  assert.equal(p.read('site/index.html'), '<p>Parent package</p>');

  const candidate = path.join(p.cwd, 'src/node_modules/pg-probe-test');
  fs.unlinkSync(candidate);
  p.write('site/placeholder', 'obstruction inside disposable output');
  try {
    fs.symlinkSync(path.join(p.site, 'placeholder'), candidate, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return;
    throw error;
  }
  const blocked = p.build();
  assert.equal(blocked.published, false);
  assert.ok(
    blocked.diagnostics.some((d) => d.code === 'PUGNEUM:CLI_OUTPUT_ERROR'),
  );
  assert.equal(
    p.read('site/placeholder'),
    'obstruction inside disposable output',
  );
});

test('unusable skipped package routes only depend on the prefix the lookup reached', (t) => {
  if (path.sep !== '/') return t.skip('POSIX symlink and permission errors');
  const p = project(t);
  p.write('src/index.pg', 'include @pg-probe-test/page.pg');
  p.write('node_modules/pg-probe-test/page.pg', 'p Parent package');
  const near = path.join(p.cwd, 'src/node_modules/pg-probe-test');
  fs.mkdirSync(path.dirname(near));
  const restricted = path.join(p.cwd, 'restricted');
  fs.mkdirSync(restricted);
  fs.chmodSync(restricted, 0);
  try {
    for (const target of ['pg-probe-test', path.join(restricted, 'package')]) {
      fs.symlinkSync(target, near);
      for (const check of [true, false]) success(p.build({}, {check}));
      assert.equal(p.read('site/index.html'), '<p>Parent package</p>');
      fs.unlinkSync(near);
    }
  } finally {
    fs.chmodSync(restricted, 0o700);
  }
  fs.symlinkSync('loop', path.join(p.site, 'loop'));
  fs.symlinkSync(path.join(p.site, 'loop'), near);
  for (const check of [true, false]) {
    const result = p.build({}, {check});
    assert.equal(result.published, false);
    assert.equal(result.outputDirectory, undefined);
    assert.equal(result.diagnostics[0].code, 'PUGNEUM:CLI_OUTPUT_ERROR');
    assert.ok(fs.lstatSync(path.join(p.site, 'loop')).isSymbolicLink());
  }
});

test('required symlink target components are checked before parent traversal', (t) => {
  if (process.platform === 'win32')
    return t.skip('POSIX relative symlink traversal');
  const p = project(t);
  fs.mkdirSync(path.join(p.site, 'old'), {recursive: true});
  fs.symlinkSync('site/old/../../src', path.join(p.cwd, 'alias'), 'dir');
  const result = p.build({inputDirectory: 'alias'});
  assert.equal(result.ok, false);
  assert.match(result.diagnostics[0].message, /disposable output directory/);
  assert.equal(p.read('alias/index.pg'), 'p Hello');
  assert.ok(fs.existsSync(path.join(p.site, 'old')));
});

test('the configured output route cannot depend on its old descendants', (t) => {
  const p = project(t);
  fs.mkdirSync(p.site);
  try {
    fs.symlinkSync(
      p.site,
      path.join(p.site, 'current'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    fs.symlinkSync(
      path.join(p.site, 'current'),
      path.join(p.cwd, 'public'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code))
      return t.skip('symlinks unavailable');
    throw error;
  }
  for (const outputDirectory of ['site/current', 'public']) {
    const result = p.build({outputDirectory});
    assert.equal(result.ok, false);
    assert.match(
      result.diagnostics[0].message,
      /required output path component/,
    );
    assert.ok(fs.statSync(path.join(p.cwd, outputDirectory)).isDirectory());
  }
});

test('private staging and backup leftovers are excluded from page and asset inventories', (t) => {
  const p = project(t);
  for (const name of [
    '.site.pugneum-stage-leftover',
    ...(path.sep === '/' ? ['.my\nsite.pugneum-stage-leftover'] : []),
    '.pugneum.7.aaaa-bbbb.directory-rollback',
  ]) {
    p.write(`src/${name}/bad.pg`, 'p(');
    p.write(`static/${name}/old.txt`, 'obsolete');
  }
  p.write('src/.site.pugneum-stage-page.pg', 'p Authored page');
  p.write('static/.site.pugneum-stage-style.css', 'authored asset');
  const result = p.build({assets: [{from: 'static', to: 'assets'}]});
  success(result);
  assert.deepEqual(result.files, [
    '.site.pugneum-stage-page.html',
    path.join('assets', '.site.pugneum-stage-style.css'),
    path.join('assets', 'value'),
    'index.html',
  ]);
});

test('publication follows nested symlinks before parent components', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX symlink targets');
  for (const suffix of ['', '/nested/site']) {
    const p = project(t);
    fs.mkdirSync(path.join(p.cwd, 'real/deep'), {recursive: true});
    p.write('real/site/old', 'previous target');
    p.write('site/unrelated', 'keep this tree');
    fs.symlinkSync('real/deep', path.join(p.cwd, 'pivot'), 'dir');
    fs.symlinkSync('pivot/../site', path.join(p.cwd, 'public'), 'dir');
    const config = {outputDirectory: 'public' + suffix};
    const check = p.build(config, {check: true});
    success(check);
    assert.equal(check.published, false);
    assert.equal(p.read('public/old'), 'previous target');
    assert.equal(p.read('site/unrelated'), 'keep this tree');
    const result = p.build(config);
    success(result);
    assert.equal(
      result.outputDirectory,
      path.join(p.cwd, 'real/site' + suffix),
    );
    assert.equal(p.read('public' + suffix + '/index.html'), '<p>Hello</p>');
    assert.equal(p.read('site/unrelated'), 'keep this tree');
    assert.ok(fs.lstatSync(path.join(p.cwd, 'public')).isSymbolicLink());
    assert.equal(
      fs.existsSync(path.join(p.cwd, 'real/site/old')),
      suffix !== '',
    );
  }
});

test('dangling output aliases select the same prospective target in check and publication', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX dangling symlinks');
  for (const suffix of ['', '/', '///', '/nested/site', '/./nested/.']) {
    const p = project(t);
    fs.mkdirSync(path.join(p.cwd, 'real/deep'), {recursive: true});
    p.write('site/unrelated', 'keep this tree');
    fs.symlinkSync('real/deep', path.join(p.cwd, 'pivot'), 'dir');
    fs.symlinkSync('pivot/../target', path.join(p.cwd, 'public'), 'dir');
    fs.symlinkSync('public', path.join(p.cwd, 'second'), 'dir');
    const config = {outputDirectory: 'second' + suffix};
    const expected = path.resolve(p.cwd, 'real/target' + suffix);
    const checked = p.build(config, {check: true});
    success(checked);
    assert.equal(checked.outputDirectory, expected);
    assert.equal(fs.existsSync(path.join(p.cwd, 'real/target')), false);
    for (let attempt = 0; attempt < 2; attempt++) {
      const built = p.build(config);
      success(built);
      assert.equal(built.outputDirectory, expected);
      assert.equal(p.read('second' + suffix + '/index.html'), '<p>Hello</p>');
      assert.equal(p.read('site/unrelated'), 'keep this tree');
      for (const alias of ['public', 'second'])
        assert.equal(
          fs.lstatSync(path.join(p.cwd, alias)).isSymbolicLink(),
          true,
        );
    }
  }
});

test('a dangling watch alias to prospective output is rejected before its first publication', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX dangling symlinks');
  for (const watched of ['public', 'public/.', 'second', 'second/child']) {
    const p = project(t);
    fs.symlinkSync('target', path.join(p.cwd, 'public'), 'dir');
    fs.symlinkSync('public', path.join(p.cwd, 'second'), 'dir');
    for (const check of [true, false]) {
      const result = p.build(
        {outputDirectory: 'target', watchTargets: [watched]},
        {check},
      );
      assert.equal(result.ok, false);
      assert.equal(result.outputDirectory, undefined);
      assert.equal(result.diagnostics[0].code, 'PUGNEUM:CLI_OUTPUT_ERROR');
      assert.equal(fs.existsSync(path.join(p.cwd, 'target')), false);
    }
  }
});

test('dangling links do not bypass unresolved parent traversal', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX dangling symlinks');
  const p = project(t);
  p.write('site/keep', 'unrelated');
  fs.symlinkSync('missing/../site', path.join(p.cwd, 'public'), 'dir');
  for (const check of [true, false]) {
    const result = p.build({outputDirectory: 'public'}, {check});
    assert.equal(result.ok, false);
    assert.equal(p.read('site/keep'), 'unrelated');
    assert.equal(fs.existsSync(path.join(p.cwd, 'missing')), false);
    assert.equal(
      fs.lstatSync(path.join(p.cwd, 'public')).isSymbolicLink(),
      true,
    );
  }
});

test('literal configured paths follow symlinks before parent traversal', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX path traversal');
  for (const suffix of ['', '/nested/site']) {
    const p = project(t);
    fs.mkdirSync(path.join(p.cwd, 'real/deep'), {recursive: true});
    p.write('real/site/old', 'previous target');
    p.write('site/unrelated', 'keep this tree');
    fs.symlinkSync('real/deep', path.join(p.cwd, 'pivot'), 'dir');
    const config = {outputDirectory: 'pivot/../site' + suffix};
    const expected = path.join(p.cwd, 'real/site' + suffix);
    const check = p.build(config, {check: true});
    success(check);
    assert.equal(check.outputDirectory, expected);
    assert.equal(p.read('real/site/old'), 'previous target');
    const result = p.build(config);
    success(result);
    assert.equal(result.outputDirectory, expected);
    assert.equal(
      fs.readFileSync(expected + '/index.html', 'utf8'),
      '<p>Hello</p>',
    );
    assert.equal(p.read('site/unrelated'), 'keep this tree');
  }
});

test('configuration, working directory, inputs, include base and assets retain physical paths', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX path traversal');
  const p = project(t);
  fs.mkdirSync(path.join(p.cwd, 'real/deep'), {recursive: true});
  fs.symlinkSync('real/deep', path.join(p.cwd, 'pivot'), 'dir');
  p.write('real/src/index.pg', 'include /part.pg');
  p.write('real/base/part.pg', 'p Physical');
  p.write('real/assets/value', 'physical asset');
  const config = {
    inputDirectory: 'pivot/../src',
    outputDirectory: 'site',
    baseDirectory: 'pivot/../base',
    assets: [
      {from: 'pivot/../assets', to: 'assets'},
      {from: 'pivot/../assets/value', to: 'value'},
    ],
    watchTargets: ['pivot/../assets'],
  };
  p.write('real/config.json', JSON.stringify(config));
  const result = pg.build('pivot/../config.json', {cwd: p.cwd});
  success(result);
  assert.equal(p.read('site/index.html'), '<p>Physical</p>');
  assert.equal(p.read('site/assets/value'), 'physical asset');
  assert.equal(p.read('site/value'), 'physical asset');
  assert.ok(result.watchDirectories.includes(p.cwd + '/pivot/../assets'));
  p.write('real/src/index.pg', 'p Working directory');
  p.write(
    'real/config.json',
    JSON.stringify({inputDirectory: 'src', outputDirectory: 'site'}),
  );
  success(pg.build('config.json', {cwd: p.cwd + '/pivot/..'}));
  assert.equal(p.read('real/site/index.html'), '<p>Working directory</p>');
});

test('literal required path components cannot pass through disposable descendants', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX path traversal');
  const p = project(t);
  fs.mkdirSync(path.join(p.site, 'old'), {recursive: true});
  const prefix = 'site/old/../../';
  p.write(
    'config.json',
    JSON.stringify({inputDirectory: 'src', outputDirectory: 'site'}),
  );
  for (const config of [
    {inputDirectory: prefix + 'src'},
    {baseDirectory: prefix + 'src'},
    {outputDirectory: 'site/old/..'},
    {assets: [{from: prefix + 'static', to: 'assets'}]},
    {watchTargets: [prefix + 'static']},
  ]) {
    const result = p.build(config);
    assert.equal(result.ok, false, JSON.stringify(config));
    assert.match(result.diagnostics[0].message, /disposable output directory/);
  }
  const result = pg.build(prefix + 'config.json', {cwd: p.cwd});
  assert.equal(result.ok, false);
  assert.match(result.diagnostics[0].message, /configuration file/);
  assert.ok(fs.statSync(path.join(p.site, 'old')).isDirectory());
});

test('an absent component before a parent traversal cannot select an unrelated output', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX path traversal');
  const p = project(t);
  p.write('site/keep', 'unrelated');
  const result = p.build({outputDirectory: 'missing/../site'});
  assert.equal(result.ok, false);
  assert.equal(p.read('site/keep'), 'unrelated');
});

test('a new output accepts current-directory components without check mode creating them', (t) => {
  const p = project(t);
  for (const outputDirectory of [
    'new/.',
    'parent/./site',
    './another/./level/.',
  ]) {
    const destination = path.resolve(p.cwd, outputDirectory);
    const checked = p.build({outputDirectory}, {check: true});
    success(checked);
    assert.equal(checked.outputDirectory, destination);
    assert.equal(checked.published, false);
    assert.equal(fs.existsSync(destination), false);
    const built = p.build({outputDirectory});
    success(built);
    assert.equal(built.outputDirectory, destination);
    assert.equal(built.published, true);
    assert.equal(
      fs.readFileSync(path.join(destination, 'index.html'), 'utf8'),
      '<p>Hello</p>',
    );
  }
});

for (const preserveRealpathSpelling of [false, true])
  test(`first publication reports stored parent and output spellings (lookup-preserving realpath: ${preserveRealpathSpelling})`, (t) => {
    const p = project(t);
    const requested = 'café';
    const stored = requested.normalize('NFD');
    // Model a normalizing volume. Some realpath implementations return the
    // stored name while others preserve the caller's valid lookup spelling.
    const physical = (name) =>
      typeof name === 'string'
        ? name
            .split(path.sep)
            .map((part) => (part === requested ? stored : part))
            .join(path.sep)
        : name;
    for (const [owner, key] of [
      [fs, 'lstatSync'],
      [fs, 'statSync'],
      [fs, 'mkdirSync'],
      [fs, 'existsSync'],
      [fs, 'openSync'],
      [fs, 'mkdtempSync'],
      [fs, 'readdirSync'],
      [fs, 'chmodSync'],
      [fs, 'rmSync'],
    ]) {
      const original = owner[key];
      t.mock.method(owner, key, (name, ...args) =>
        original(physical(name), ...args),
      );
    }
    const realpath = fs.realpathSync.native;
    t.mock.method(fs.realpathSync, 'native', (name, ...args) => {
      const resolved = realpath(physical(name), ...args);
      return preserveRealpathSpelling && physical(name) !== name
        ? resolved
            .split(path.sep)
            .map((part) => (part === stored ? requested : part))
            .join(path.sep)
        : resolved;
    });
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) =>
      rename(physical(from), physical(to)),
    );
    const config = {outputDirectory: requested + '/sub/' + requested};
    success(p.build(config, {check: true}));
    assert.equal(fs.existsSync(path.join(p.cwd, stored)), false);
    const first = p.build(config);
    success(first);
    const destination = fs.realpathSync.native(
      path.join(p.cwd, stored, 'sub', stored),
    );
    assert.equal(first.outputDirectory, destination);
    const second = p.build(config);
    success(second);
    assert.deepEqual(second.diagnostics, []);
    assert.equal(second.outputDirectory, destination);
    assert.equal(
      fs.readFileSync(path.join(destination, 'index.html'), 'utf8'),
      '<p>Hello</p>',
    );
  });

test('new output parents cannot change to a symlink during preparation', (t) => {
  const p = project(t);
  p.write('elsewhere/sub/site/old', 'Keep');
  const candidate = path.join(p.cwd, 'generated');
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (filename, ...args) => {
    if (filename === candidate)
      fs.symlinkSync(path.join(p.cwd, 'elsewhere'), candidate, 'junction');
    return mkdir(filename, ...args);
  });
  const result = p.build({outputDirectory: 'generated/sub/site'});
  assert.equal(result.published, false);
  assert.match(result.diagnostics[0].message, /Output parent changed/);
  assert.equal(p.read('elsewhere/sub/site/old'), 'Keep');
});

test('check uses the volume of a prospective output for local link lookup', (t) => {
  const p = project(t);
  p.write('volume/keep', 'Previous contents');
  p.write('src/about.pg', 'h1#here About');
  p.write('src/index.pg', 'a(href="ABOUT.HTML#here") About');
  const volume = fs.realpathSync.native(path.join(p.cwd, 'volume'));
  const stages = [];
  const mkdtemp = fs.mkdtempSync;
  t.mock.method(fs, 'mkdtempSync', (prefix, ...args) => {
    const stage = mkdtemp(prefix, ...args);
    stages.push(stage);
    return stage;
  });
  // Only the prospective output's volume folds this spelling. System
  // temporary storage retains the host's native rules.
  function physical(name) {
    if (
      typeof name === 'string' &&
      name.startsWith(volume + path.sep) &&
      path.basename(name) === 'ABOUT.HTML'
    )
      return path.join(path.dirname(name), 'about.html');
    return name;
  }
  const lstat = fs.lstatSync;
  const realpath = fs.realpathSync.native;
  t.mock.method(fs, 'lstatSync', (name, ...args) =>
    lstat(physical(name), ...args),
  );
  t.mock.method(fs.realpathSync, 'native', (name, ...args) =>
    realpath(physical(name), ...args),
  );
  const result = p.build(
    {outputDirectory: 'volume/missing/nested/site'},
    {check: true},
  );
  success(result);
  assert.equal(result.published, false);
  assert.deepEqual(result.files, ['about.html', 'index.html']);
  assert.equal(stages.length, 1);
  assert.equal(path.dirname(stages[0]), volume);
  assert.equal(fs.existsSync(stages[0]), false);
  assert.deepEqual(fs.readdirSync(volume), ['keep']);
});

test('check can stage in system temporary storage when the output parent is read-only', (t) => {
  const p = project(t);
  p.write('site/previous', 'Keep');
  const parent = fs.realpathSync.native(p.cwd);
  const mkdtemp = fs.mkdtempSync;
  const stages = [];
  t.mock.method(fs, 'mkdtempSync', (prefix, ...args) => {
    if (path.dirname(prefix) === parent)
      throw Object.assign(new Error('read-only output parent'), {
        code: 'EROFS',
      });
    const stage = mkdtemp(prefix, ...args);
    stages.push(stage);
    return stage;
  });
  const result = p.build({}, {check: true});
  success(result);
  assert.equal(result.published, false);
  assert.equal(stages.length, 1);
  assert.equal(path.dirname(stages[0]), os.tmpdir());
  assert.equal(fs.existsSync(stages[0]), false);
  assert.deepEqual(fs.readdirSync(p.site), ['previous']);
  assert.equal(p.read('site/previous'), 'Keep');
});

test('check also uses temporary storage for a read-only prospective name probe', (t) => {
  const p = project(t);
  const parent = path.join(p.cwd, 'locked');
  fs.mkdirSync(parent);
  const config = {
    outputDirectory: 'locked/café',
    watchTargets: ['locked/notes/file'],
  };
  const stages = [];
  const mkdtemp = fs.mkdtempSync;
  t.mock.method(fs, 'mkdtempSync', (prefix, ...args) => {
    if (path.dirname(prefix) === parent)
      throw Object.assign(new Error('read-only publication volume'), {
        code: 'EROFS',
      });
    const value = mkdtemp(prefix, ...args);
    stages.push(value);
    return value;
  });
  success(p.build(config, {check: true}));
  assert.ok(stages.length >= 2);
  for (const stage of stages) {
    assert.equal(path.dirname(stage), os.tmpdir());
    assert.equal(fs.existsSync(stage), false);
  }
  const beforePublish = stages.length;
  assert.equal(p.build(config).ok, false);
  assert.equal(stages.length, beforePublish);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test('a configured symlinked output root keeps the link and replaces its target tree', (t) => {
  const p = project(t);
  p.write('site/old', 'old');
  const alias = path.join(p.cwd, 'alias');
  try {
    fs.symlinkSync(
      p.site,
      alias,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch (error) {
    if (['EACCES', 'EPERM', 'ENOTSUP'].includes(error.code))
      return t.skip('symlinks unavailable');
    throw error;
  }
  const identity = fs.statSync(p.site).ino;
  success(p.build({outputDirectory: 'alias'}));
  assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
  assert.notEqual(fs.statSync(p.site).ino, identity);
  assert.equal(fs.existsSync(path.join(p.site, 'old')), false);
  assert.equal(p.read('alias/index.html'), '<p>Hello</p>');
});
