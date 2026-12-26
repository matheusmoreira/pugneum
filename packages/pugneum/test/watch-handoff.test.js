'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');
const {test} = require('node:test');
const createTempDirectory = require('../../../test/helpers/create-temp-directory');
const pg = require('../');

function project(t, source = 'p Page') {
  const cwd = createTempDirectory('pg-watch-handoff-');
  let watcher;
  const builds = [];
  const write = (name, text) => {
    const filename = path.join(cwd, name);
    fs.mkdirSync(path.dirname(filename), {recursive: true});
    fs.writeFileSync(filename, text);
  };
  write('src/index.pg', source);
  t.after(async () => {
    if (watcher) await watcher.close();
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  return {
    cwd,
    write,
    builds,
    read: (name) => fs.readFileSync(path.join(cwd, name), 'utf8'),
    configure: (config) => write('pugneum.json', JSON.stringify(config)),
    async start() {
      watcher = pg.watch(undefined, {cwd, pollInterval: 50, debounce: 0});
      watcher.on('build', (result) => builds.push(result));
      await watcher.ready;
      return watcher;
    },
  };
}

function nextBuild(watcher) {
  return once(watcher, 'build', {signal: AbortSignal.timeout(2500)}).then(
    ([result]) => result,
  );
}

test('physical watch roots outside a nested output do not disable its exclusion', async (t) => {
  if (process.platform === 'win32')
    return t.skip('literal POSIX path traversal');
  for (const exists of [false, true])
    await t.test(String(exists), async (t) => {
      const p = project(t);
      fs.mkdirSync(path.join(p.cwd, 'real/deep'), {recursive: true});
      if (exists)
        fs.mkdirSync(path.join(p.cwd, 'real/site/aux'), {recursive: true});
      fs.symlinkSync('../real/deep', path.join(p.cwd, 'src/pivot'));
      p.configure({
        inputDirectory: 'src',
        outputDirectory: 'src/site',
        watchTargets: ['src/pivot/../site/aux'],
      });
      const watcher = await p.start();
      assert.equal(watcher.result.ok, true);
      await delay(220);
      assert.equal(p.builds.length, 1);
      const changed = nextBuild(watcher);
      p.write('src/index.pg', 'p Edited');
      assert.equal((await changed).ok, true);
      assert.equal(p.read('src/site/index.html'), '<p>Edited</p>');
      await delay(180);
      assert.equal(p.builds.length, 2);
    });
});

test('watch excludes a nested output when enumeration normalizes its spelling', async (t) => {
  if (path.sep !== '/') return t.skip('POSIX volume naming simulation');
  for (const parent of [false, true])
    await t.test(parent ? 'created parent' : 'output directory', async (t) => {
      const p = project(t);
      const src = path.join(p.cwd, 'src');
      const name = 'café';
      const stored = name.normalize('NFD');
      const listed = path.join(src, stored);
      const output = path.join(src, name);
      const physical = (filename) =>
        typeof filename === 'string' &&
        (filename === listed || filename.startsWith(listed + path.sep))
          ? output + filename.slice(listed.length)
          : filename;
      // Model a volume that enumerates NFD while realpath preserves lookup spelling.
      for (const method of ['statSync', 'lstatSync']) {
        const original = fs[method];
        t.mock.method(fs, method, (filename, ...args) =>
          original(physical(filename), ...args),
        );
      }
      const real = fs.realpathSync.native;
      t.mock.method(fs.realpathSync, 'native', (filename, ...args) => {
        const native = physical(filename);
        const resolved = real(native, ...args);
        return native === filename ? resolved : filename;
      });
      const readdir = fs.readdirSync;
      t.mock.method(fs, 'readdirSync', (filename, ...args) => {
        const entries = readdir(physical(filename), ...args);
        if (filename !== src) return entries;
        return entries.map((entry) => {
          if (entry === name) return stored;
          if (entry.name === name) entry.name = stored;
          return entry;
        });
      });
      p.configure({
        inputDirectory: 'src',
        outputDirectory: 'src/' + name + (parent ? '/site' : ''),
        watchTargets: parent ? ['src/' + stored] : [],
      });
      const watcher = await p.start();
      assert.equal(watcher.result.published, true);
      await delay(180);
      assert.equal(p.builds.length, 1);
      const changed = nextBuild(watcher);
      p.write('src/new.pg', 'p New');
      assert.equal((await changed).published, true);
      await delay(180);
      assert.equal(p.builds.length, 2);
    });
});

test('pre-existing dangling aliases to build-created parents do not trigger a follow-up', async (t) => {
  if (process.platform === 'win32')
    return t.skip('POSIX dangling symlink layout');
  for (const valid of [false, true])
    await t.test(String(valid), async (t) => {
      const p = project(t, valid ? 'p Ready' : 'p(');
      fs.symlinkSync('generated', path.join(p.cwd, 'mirror'));
      fs.symlinkSync('mirror', path.join(p.cwd, 'second'));
      p.configure({
        inputDirectory: 'src',
        outputDirectory: 'generated/child/site',
        watchTargets: [
          'mirror',
          'mirror/.',
          'mirror/',
          'second///',
          'second/child',
        ],
      });
      const watcher = await p.start();
      assert.equal(watcher.result.ok, valid);
      await delay(220);
      assert.equal(p.builds.length, 1);
      const changed = nextBuild(watcher);
      p.write('generated/authored.txt', 'changed');
      assert.equal((await changed).ok, valid);
      await delay(180);
      assert.equal(p.builds.length, 2);
    });
});

test('moving output keeps edits to former generated files visible during handoff', async (t) => {
  for (const sharedAssetRoot of [false, true])
    await t.test(String(sharedAssetRoot), async (t) => {
      const p = project(t);
      p.write('static/asset.txt', 'A');
      const oldOutput = sharedAssetRoot ? 'static/original' : 'original';
      const config = {
        inputDirectory: 'src',
        outputDirectory: oldOutput,
        assets: [{from: 'static', to: 'copied'}],
      };
      p.configure(config);
      const watcher = await p.start();
      assert.equal(watcher.result.ok, true);
      const source = oldOutput + '/copied/asset.txt';
      const destination = sharedAssetRoot
        ? 'dist/copied/original/copied/asset.txt'
        : 'dist/copied/asset.txt';
      const rename = fs.renameSync;
      let changed = false;
      t.mock.method(fs, 'renameSync', function (from, to) {
        const value = Reflect.apply(rename, this, arguments);
        if (
          !changed &&
          path.basename(to) === 'dist' &&
          path.basename(from).startsWith('.dist.pugneum-stage-')
        ) {
          changed = true;
          p.write(source, 'B');
        }
        return value;
      });
      const moved = nextBuild(watcher);
      p.configure({
        ...config,
        outputDirectory: 'dist',
        assets: [
          {from: sharedAssetRoot ? 'static' : 'original/copied', to: 'copied'},
        ],
      });
      assert.equal((await moved).ok, true);
      assert.equal(changed, true);
      assert.equal((await nextBuild(watcher)).ok, true);
      assert.equal(p.read(destination), 'B');
      await delay(180);
      assert.equal(p.builds.length, 3);
    });
});

test('moving output into and out of a watched tree publishes once per edit', async (t) => {
  for (const alias of [false, true])
    await t.test(String(alias), async (t) => {
      const p = project(t);
      p.write('src/site/obsolete.css', 'disposable');
      if (alias)
        fs.symlinkSync(
          path.join(p.cwd, 'src/site'),
          path.join(p.cwd, 'observer'),
          'junction',
        );
      const watched = alias ? 'observer' : 'src/site';
      p.configure({
        inputDirectory: 'src',
        outputDirectory: 'out',
        watchTargets: [watched, watched + '/obsolete.css'],
      });
      const watcher = await p.start();
      assert.equal(watcher.result.ok, true);
      await delay(180);
      assert.equal(p.builds.length, 1);
      for (const [index, outputDirectory] of ['src/site', 'out'].entries()) {
        const changed = nextBuild(watcher);
        p.configure({inputDirectory: 'src', outputDirectory});
        assert.equal((await changed).ok, true);
        assert.equal(p.read(outputDirectory + '/index.html'), '<p>Page</p>');
        await delay(220);
        assert.equal(p.builds.length, index + 2);
      }
    });
});

test('replacing formerly watched directory descendants with a file does not duplicate publication', async (t) => {
  for (const alias of [false, true])
    for (const externalEdit of [false, true])
      await t.test(`${alias}/${externalEdit}`, async (t) => {
        const p = project(t);
        p.write('src/site/folder/item.txt', 'old descendant');
        p.write('replacement', 'new file');
        p.write('outside/folder/item.txt', 'outside');
        if (alias)
          fs.symlinkSync(
            path.join(p.cwd, 'src/site'),
            path.join(p.cwd, 'observer'),
            'junction',
          );
        const watched = alias ? 'observer' : 'src/site';
        p.configure({
          inputDirectory: 'src',
          outputDirectory: 'out',
          watchTargets: [
            watched + '/folder/item.txt',
            'outside/folder/item.txt',
          ],
        });
        const watcher = await p.start();
        assert.equal(watcher.result.ok, true);
        await delay(180);
        assert.equal(p.builds.length, 1);
        const rename = fs.renameSync;
        let changed = false;
        t.mock.method(fs, 'renameSync', function (from, to) {
          const value = Reflect.apply(rename, this, arguments);
          if (
            externalEdit &&
            !changed &&
            path.basename(to) === 'site' &&
            path.basename(from).startsWith('.site.pugneum-stage-')
          ) {
            changed = true;
            fs.rmSync(path.join(p.cwd, 'outside/folder'), {recursive: true});
            p.write('outside/folder', 'independent replacement');
          }
          return value;
        });
        const moved = nextBuild(watcher);
        p.configure({
          inputDirectory: 'src',
          outputDirectory: 'src/site',
          assets: [{from: 'replacement', to: 'folder'}],
          watchTargets: ['outside/folder/item.txt'],
        });
        assert.equal((await moved).ok, true);
        assert.equal(changed, externalEdit);
        if (externalEdit) {
          const failed = await nextBuild(watcher);
          assert.equal(failed.ok, false);
          assert.equal(failed.published, false);
          assert.equal(failed.diagnostics[0].code, 'ENOTDIR');
        }
        assert.equal(p.read('src/site/folder'), 'new file');
        await delay(220);
        assert.equal(p.builds.length, externalEdit ? 3 : 2);
      });
});

test('relocation removes watched symlink routes and retains independent external observations', async (t) => {
  for (const kind of ['file', 'directory', 'ancestor'])
    for (const independent of ['absent', 'stable', 'edited'])
      await t.test(`${kind}/${independent}`, async (t) => {
        const p = project(t);
        p.write('external/nested/item.txt', 'original');
        p.write('src/site/obsolete', 'disposable');
        const target =
          kind === 'file' ? 'external/nested/item.txt' : 'external';
        try {
          fs.symlinkSync(
            path.join(p.cwd, target),
            path.join(p.cwd, 'src/site/link'),
            kind === 'file' ? 'file' : 'junction',
          );
          fs.symlinkSync(
            path.join(p.cwd, 'src/site'),
            path.join(p.cwd, 'relay'),
            'junction',
          );
          fs.symlinkSync(
            path.join(p.cwd, 'external'),
            path.join(p.cwd, 'independent'),
            'junction',
          );
        } catch (error) {
          if (['EACCES', 'EPERM', 'ENOTSUP'].includes(error.code))
            return t.skip('symlinks unavailable');
          throw error;
        }
        const watched =
          kind === 'ancestor' ? 'relay/link/nested' : 'src/site/link';
        const retained = independent === 'absent' ? [] : ['independent'];
        p.configure({
          inputDirectory: 'src',
          outputDirectory: 'out',
          watchTargets: [watched, ...retained],
        });
        const watcher = await p.start();
        assert.equal(watcher.result.ok, true);
        let edited = false;
        const rename = fs.renameSync;
        t.mock.method(fs, 'renameSync', function (from, to) {
          const value = Reflect.apply(rename, this, arguments);
          if (
            independent === 'edited' &&
            !edited &&
            path.basename(to) === 'site' &&
            path.basename(from).startsWith('.site.pugneum-stage-')
          ) {
            edited = true;
            p.write('external/nested/item.txt', 'independent edit');
          }
          return value;
        });
        const moved = nextBuild(watcher);
        p.configure({
          inputDirectory: 'src',
          outputDirectory: 'src/site',
          watchTargets: retained,
        });
        assert.equal((await moved).ok, true);
        assert.equal(edited, independent === 'edited');
        if (edited) assert.equal((await nextBuild(watcher)).ok, true);
        await delay(170);
        assert.equal(p.builds.length, edited ? 3 : 2);
        assert.equal(fs.existsSync(path.join(p.cwd, 'src/site/link')), false);
      });
});

test('correcting a failed watch below a file does not republish the replacing directory', async (t) => {
  const p = project(t);
  p.write('future/entry', 'regular file');
  p.configure({
    inputDirectory: 'src',
    outputDirectory: 'out',
    watchTargets: ['future/entry/page'],
  });
  const watcher = await p.start();
  assert.equal(watcher.result.ok, false);
  assert.equal(watcher.result.diagnostics[0].code, 'ENOTDIR');
  const recovered = nextBuild(watcher);
  p.configure({inputDirectory: 'src', outputDirectory: 'future'});
  assert.equal((await recovered).published, true);
  await delay(220);
  assert.deepEqual(
    p.builds.map((result) => result.ok),
    [false, true],
  );
  assert.equal(p.read('future/index.html'), '<p>Page</p>');
});

test('authorizing a parent traversal by publishing its missing directory does not duplicate a recovery', async (t) => {
  if (path.sep !== '/') return t.skip('native POSIX parent traversal');
  for (const parent of [false, true])
    for (const edited of [false, true])
      await t.test(`${parent}/${edited}`, async (t) => {
        const p = project(t);
        p.write('future/outside', 'before');
        const target = 'future/newroot/../outside';
        const output = parent ? 'future/newroot/site' : 'future/newroot';
        p.configure({
          inputDirectory: 'src',
          outputDirectory: 'old',
          watchTargets: [target, 'future/outside'],
        });
        const watcher = await p.start();
        assert.equal(watcher.result.ok, false);
        let didEdit = false;
        const rename = fs.renameSync;
        t.mock.method(fs, 'renameSync', function (from, to) {
          const value = Reflect.apply(rename, this, arguments);
          if (
            edited &&
            !didEdit &&
            path.basename(from).includes('.pugneum-stage-') &&
            path.basename(to) === path.basename(output)
          ) {
            didEdit = true;
            p.write('future/outside', 'authored edit');
          }
          return value;
        });
        const recovery = nextBuild(watcher);
        p.configure({
          inputDirectory: 'src',
          outputDirectory: output,
          watchTargets: ['future/outside'],
        });
        assert.equal((await recovery).published, true);
        if (edited) assert.equal((await nextBuild(watcher)).published, true);
        await delay(180);
        assert.equal(p.builds.length, edited ? 3 : 2);
      });
});

test('a recursive alias observes authored siblings inside a build-created parent', async (t) => {
  if (path.sep !== '/') return t.skip('POSIX dangling directory symlinks');
  for (const edited of [false, true]) {
    await t.test(String(edited), async (t) => {
      const p = project(t);
      fs.symlinkSync('generated', path.join(p.cwd, 'alias'), 'dir');
      p.configure({
        inputDirectory: 'src',
        outputDirectory: 'generated/site',
        watchTargets: ['alias'],
      });
      let wrote = false;
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', function (from, to) {
        const result = Reflect.apply(rename, this, arguments);
        if (
          edited &&
          !wrote &&
          path.basename(to) === 'site' &&
          path.basename(from).startsWith('.site.pugneum-stage-')
        ) {
          wrote = true;
          p.write('generated/author.txt', 'authored while publishing');
        }
        return result;
      });
      const watcher = await p.start();
      assert.equal(watcher.result.published, true);
      assert.equal(wrote, edited);
      if (edited) assert.equal((await nextBuild(watcher)).published, true);
      await delay(180);
      assert.equal(p.builds.length, edited ? 2 : 1);
    });
  }
});

test('a changed watch route with the same referent triggers failure and recovery', async (t) => {
  if (path.sep !== '/')
    return t.skip('POSIX symlink route before parent traversal');
  const p = project(t);
  p.write('outside/item', 'Unchanged input');
  p.write('site/nested/previous', 'Previous site');
  p.write('src/nested/index.pg', 'p New');
  const route = path.join(p.cwd, 'route');
  const blocked = 'site/nested/../../outside';
  fs.symlinkSync(blocked, route);
  p.configure({
    inputDirectory: 'src',
    outputDirectory: 'site',
    watchTargets: ['route/item'],
  });
  const watcher = await p.start();
  assert.equal(watcher.result.ok, false);
  assert.match(watcher.result.diagnostics[0].message, /a watch input/);
  const original = fs.realpathSync.native(path.join(route, 'item'));
  for (const [target, expected] of [
    ['outside', true],
    [blocked, false],
  ]) {
    const next = nextBuild(watcher);
    const replacement = path.join(p.cwd, 'new-route');
    fs.symlinkSync(target, replacement);
    fs.renameSync(replacement, route);
    assert.equal(fs.realpathSync.native(path.join(route, 'item')), original);
    assert.equal((await next).published, expected);
  }
  assert.equal(p.read('site/nested/index.html'), '<p>New</p>');
  await delay(150);
  assert.equal(p.builds.length, 3);
});

test('publication retains an authored watch-route change with the same final file', async (t) => {
  if (path.sep !== '/')
    return t.skip('POSIX symlink route before parent traversal');
  const p = project(t);
  p.write('src/nested/page.pg', 'p New');
  p.write('outside', 'Unchanged');
  const route = path.join(p.cwd, 'route');
  fs.symlinkSync('outside', route);
  p.configure({
    inputDirectory: 'src',
    outputDirectory: 'site',
    watchTargets: ['route'],
  });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (
      path.basename(to) === 'site' &&
      path.basename(from).startsWith('.site.pugneum-stage-')
    ) {
      const replacement = path.join(p.cwd, 'new-route');
      fs.symlinkSync('site/nested/../../outside', replacement);
      rename(replacement, route);
    }
  });
  const watcher = await p.start();
  assert.equal(watcher.result.published, true);
  const followup = await nextBuild(watcher);
  assert.equal(followup.published, false);
  assert.match(followup.diagnostics[0].message, /a watch input/);
  await delay(150);
  assert.equal(p.builds.length, 2);
});

test('a watched symlink created inside a new output parent triggers a follow-up', async (t) => {
  if (path.sep !== '/') return t.skip('POSIX dangling symlink layout');
  for (const target of ['../external', 'child'])
    await t.test(target, async (t) => {
      const p = project(t);
      p.write('external', 'Authored target');
      fs.symlinkSync('generated', path.join(p.cwd, 'alias'));
      p.configure({
        inputDirectory: 'src',
        outputDirectory: 'generated/child/site',
        watchTargets: ['alias/marker'],
      });
      const rename = fs.renameSync;
      let created = false;
      t.mock.method(fs, 'renameSync', function (from, to) {
        const result = Reflect.apply(rename, this, arguments);
        if (
          !created &&
          path.basename(to) === 'site' &&
          path.basename(from).startsWith('.site.pugneum-stage-')
        ) {
          fs.symlinkSync(target, path.join(p.cwd, 'generated/marker'));
          created = true;
        }
        return result;
      });
      const watcher = await p.start();
      assert.ok(created);
      assert.equal(watcher.result.published, true);
      assert.equal((await nextBuild(watcher)).published, true);
      await delay(180);
      assert.equal(p.builds.length, 2);
    });
});

test('output parent creation on a failed build is bookkeeping for every existing alias', async (t) => {
  const p = project(t, 'p(');
  fs.symlinkSync(p.cwd, path.join(p.cwd, 'alias'), 'junction');
  p.configure({
    inputDirectory: 'src',
    outputDirectory: 'generated/site',
    watchTargets: ['generated', './generated', 'alias/generated'],
  });
  const watcher = await p.start();
  assert.equal(watcher.result.ok, false);
  await delay(220);
  assert.equal(p.builds.length, 1);
  assert.equal(fs.existsSync(path.join(p.cwd, 'generated/site')), false);
  const fixed = nextBuild(watcher);
  p.write('src/index.pg', 'p Fixed');
  assert.equal((await fixed).ok, true);
  await delay(180);
  assert.equal(p.builds.length, 2);
});

test('an independently created watched alias to an output parent is an input change', async (t) => {
  const p = project(t);
  fs.mkdirSync(path.join(p.cwd, 'generated'));
  p.configure({
    inputDirectory: 'src',
    outputDirectory: 'generated/site',
    watchTargets: ['observer'],
  });
  const rename = fs.renameSync;
  let created = false;
  t.mock.method(fs, 'renameSync', function (from, to) {
    const value = Reflect.apply(rename, this, arguments);
    if (
      !created &&
      path.basename(to) === 'site' &&
      path.basename(from).startsWith('.site.pugneum-stage-')
    ) {
      created = true;
      fs.symlinkSync(
        path.join(p.cwd, 'generated'),
        path.join(p.cwd, 'observer'),
        'junction',
      );
    }
    return value;
  });
  const watcher = await p.start();
  assert.equal(created, true);
  assert.equal((await nextBuild(watcher)).ok, true);
  await delay(180);
  assert.equal(p.builds.length, 2);
});

test('manifestless package selection observes directory identity without scanning package contents', async (t) => {
  const p = project(t, 'include @shadow-kit/part.pg');
  p.write('node_modules/shadow-kit/part.pg', 'p Far');
  p.configure({inputDirectory: 'src', outputDirectory: 'site'});
  const readdir = fs.readdirSync;
  const scanned = [];
  t.mock.method(fs, 'readdirSync', function (filename, options) {
    // The source inventory uses Dirents and can legitimately visit an authored
    // node_modules subtree. Watch's directory-name scans must stay shallow.
    if (
      !options?.withFileTypes &&
      typeof filename === 'string' &&
      filename.split(path.sep).includes('node_modules')
    )
      scanned.push(filename);
    return Reflect.apply(readdir, this, arguments);
  });
  const watcher = await p.start();
  assert.equal(watcher.result.ok, true);
  const shadowed = nextBuild(watcher);
  p.write('src/node_modules/shadow-kit/other.pg', 'p Other');
  assert.equal((await shadowed).ok, false);
  assert.equal(
    watcher.result.diagnostics[0].code,
    'PUGNEUM:LIBRARY_PATH_UNAVAILABLE',
  );
  const restored = nextBuild(watcher);
  fs.rmSync(path.join(p.cwd, 'src/node_modules/shadow-kit'), {recursive: true});
  assert.equal((await restored).ok, true);
  assert.equal(p.read('site/index.html'), '<p>Far</p>');
  assert.deepEqual(scanned, []);
  await delay(180);
  assert.equal(p.builds.length, 3);
});

test('a shallow package candidate does not narrow a configured recursive ancestor watch', async (t) => {
  const p = project(t, 'include @watch-probe/part.pg');
  p.write('node_modules/watch-probe/part.pg', 'p Package');
  p.write('node_modules/watch-probe/secondary.txt', 'first');
  p.configure({
    inputDirectory: 'src',
    outputDirectory: 'site',
    watchTargets: ['node_modules'],
  });
  const watcher = await p.start();
  assert.equal(watcher.result.ok, true);
  const changed = nextBuild(watcher);
  p.write('node_modules/watch-probe/secondary.txt', 'second');
  assert.equal((await changed).ok, true);
  await delay(180);
  assert.equal(p.builds.length, 2);
});
