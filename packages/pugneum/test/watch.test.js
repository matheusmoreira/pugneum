'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {once} = require('node:events');
const {spawnSync} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {describe, test} = require('node:test');
const createTempDirectory = require('../../../test/helpers/create-temp-directory');
const pg = require('../');

async function project(t, source = 'p Initial', serve = false) {
  const cwd = createTempDirectory('pg-watch-');
  const write = (name, content) => {
    const filename = path.join(cwd, name);
    fs.mkdirSync(path.dirname(filename), {recursive: true});
    fs.writeFileSync(filename, content);
  };
  write('src/index.pg', source);
  write(
    'pugneum.json',
    JSON.stringify({
      inputDirectory: 'src',
      outputDirectory: 'src/site',
      assets: [{from: 'static', to: 'assets'}],
    }),
  );
  write('static/style.css', 'old');
  const controller = pg.watch(undefined, {
    cwd,
    serve,
    port: 0,
    pollInterval: 50,
    debounce: 10,
  });
  t.after(async () => {
    await controller.close();
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  await controller.ready;
  const edit = async (name, content) => {
    const next = once(controller, 'build', {signal: AbortSignal.timeout(5000)});
    write(name, content);
    return (await next)[0];
  };
  return {cwd, write, controller, edit};
}

describe('watch and preview', () => {
  test('watch preserves inherited check and hidden warning policies on rebuild', async (t) => {
    const cwd = createTempDirectory('pg-watch-options-');
    t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.mkdirSync(path.join(cwd, 'site'));
    const page = path.join(cwd, 'src/index.pg');
    const previous = path.join(cwd, 'site/index.html');
    fs.writeFileSync(previous, 'Previous');
    const config = {inputDirectory: 'src', outputDirectory: 'site'};
    const options = Object.assign(
      Object.create({
        get check() {
          return true;
        },
      }),
      {cwd, pollInterval: 50, debounce: 0},
    );
    Object.defineProperty(options, 'warningsAsErrors', {value: true});
    fs.writeFileSync(page, 'a(href="missing") Gone');
    const watcher = pg.watch(config, options);
    try {
      await watcher.ready;
      assert.equal(watcher.result.diagnostics[0].code, 'PUGNEUM:BROKEN_LINK');
      assert.equal(watcher.result.published, false);
      for (const [source, ok] of [
        ['img', false],
        ['p Fixed', true],
      ]) {
        const next = once(watcher, 'build', {
          signal: AbortSignal.timeout(5000),
        });
        fs.writeFileSync(page, source);
        const [result] = await next;
        assert.equal(result.ok, ok);
        assert.equal(result.published, false);
        assert.equal(fs.readFileSync(previous, 'utf8'), 'Previous');
        if (!ok)
          assert.equal(result.diagnostics[0].code, 'PUGNEUM:IMG_WITHOUT_ALT');
      }
    } finally {
      await watcher.close();
    }
  });

  test('closing from a startup error listener still rejects ready', async () => {
    const watcher = pg.watch(undefined, {check: 1});
    let failure;
    watcher.on('watchError', (error) => {
      failure = error;
      watcher.close();
    });
    await assert.rejects(
      watcher.ready,
      (error) => error === failure && error instanceof TypeError,
    );
  });

  test('library lookup watches missing and nearer installations with or without manifests', async (t) => {
    for (const existing of [false, true])
      for (const manifest of [false, true])
        await t.test(
          `existing=${existing}, manifest=${manifest}`,
          async (t) => {
            const cwd = createTempDirectory('pg-watch-library-');
            fs.mkdirSync(path.join(cwd, 'src'));
            fs.mkdirSync(path.join(cwd, 'node_modules'));
            fs.writeFileSync(
              path.join(cwd, 'src/index.pg'),
              'include @pg-watch-library/part.pg',
            );
            const outer = path.join(cwd, 'node_modules/pg-watch-library');
            const install = (directory, text, withManifest) => {
              fs.mkdirSync(directory, {recursive: true});
              if (withManifest)
                fs.writeFileSync(path.join(directory, 'package.json'), '{}');
              fs.writeFileSync(path.join(directory, 'part.pg'), 'p ' + text);
            };
            if (existing) install(outer, 'Outer', true);
            const watcher = pg.watch(
              {inputDirectory: 'src', outputDirectory: 'site'},
              {cwd, pollInterval: 50, debounce: 0},
            );
            t.after(async () => {
              await watcher.close();
              fs.rmSync(cwd, {recursive: true, force: true});
            });
            await watcher.ready;
            assert.equal(watcher.result.ok, existing);
            const selected = existing
              ? path.join(cwd, 'src/node_modules/pg-watch-library')
              : outer;
            for (const name of ['package.json', 'part.pg'])
              assert.ok(
                watcher.result.dependencies.includes(path.join(selected, name)),
              );
            const next = once(watcher, 'build', {
              signal: AbortSignal.timeout(2500),
            });
            install(selected, 'Installed', manifest);
            assert.equal((await next)[0].ok, true);
            assert.equal(
              fs.readFileSync(path.join(cwd, 'site/index.html'), 'utf8'),
              '<p>Installed</p>',
            );
          },
        );
  });

  test('initial missing inputs recover when they appear after the failing validation probe', async (t) => {
    for (const configuredByFile of [false, true])
      await t.test(String(configuredByFile), async (t) => {
        const cwd = createTempDirectory('pg-watch-early-input-');
        const input = path.join(cwd, 'src');
        const config = {inputDirectory: 'src', outputDirectory: 'site'};
        fs.writeFileSync(
          path.join(cwd, 'pugneum.json'),
          JSON.stringify(config),
        );
        const realpath = fs.realpathSync.native;
        let appeared = false;
        t.mock.method(fs.realpathSync, 'native', function (filename) {
          try {
            return Reflect.apply(realpath, this, arguments);
          } catch (error) {
            if (!appeared && filename === input && error.code === 'ENOENT') {
              appeared = true;
              fs.mkdirSync(input);
              fs.writeFileSync(path.join(input, 'index.pg'), 'p Appeared');
            }
            throw error;
          }
        });
        const watcher = pg.watch(configuredByFile ? undefined : config, {
          cwd,
          pollInterval: 50,
          debounce: 0,
        });
        t.after(async () => {
          await watcher.close();
          fs.rmSync(cwd, {recursive: true, force: true});
        });
        await watcher.ready;
        assert.equal(appeared, true);
        assert.equal(watcher.result.ok, false);
        const next = once(watcher, 'build', {
          signal: AbortSignal.timeout(2500),
        });
        assert.equal((await next)[0].ok, true);
        assert.equal(
          fs.readFileSync(path.join(cwd, 'site/index.html'), 'utf8'),
          '<p>Appeared</p>',
        );
      });
  });

  test('an explicit output parent ignores its publication creation but retains later edits and removal', async (t) => {
    const cwd = createTempDirectory('pg-watch-explicit-parent-');
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.writeFileSync(path.join(cwd, 'src/index.pg'), 'p Initial');
    const watcher = pg.watch(
      {
        inputDirectory: 'src',
        outputDirectory: 'generated/site',
        watchTargets: ['generated'],
      },
      {cwd, pollInterval: 50, debounce: 0},
    );
    let builds = 0;
    watcher.on('build', () => builds++);
    t.after(async () => {
      await watcher.close();
      fs.rmSync(cwd, {recursive: true, force: true});
    });
    await watcher.ready;
    await delay(220);
    assert.equal(builds, 1);
    const authored = path.join(cwd, 'generated/authored.txt');
    for (const edit of [
      () => fs.writeFileSync(authored, 'one'),
      () => fs.writeFileSync(authored, 'two'),
      () => fs.rmSync(path.join(cwd, 'generated'), {recursive: true}),
    ]) {
      const next = once(watcher, 'build', {signal: AbortSignal.timeout(2500)});
      edit();
      assert.equal((await next)[0].ok, true);
    }
    await delay(180);
    assert.equal(builds, 4);
    assert.equal(
      fs.readFileSync(path.join(cwd, 'generated/site/index.html'), 'utf8'),
      '<p>Initial</p>',
    );
  });

  test('retargeting an explicit directory alias remains visible beneath a shared base', async (t) => {
    for (const kind of ['input', 'asset'])
      await t.test(kind, async (t) => {
        const cwd = createTempDirectory('pg-watch-retarget-');
        for (const name of ['one', 'two', 'src'])
          fs.mkdirSync(path.join(cwd, name));
        fs.writeFileSync(path.join(cwd, 'src/index.pg'), 'p Page');
        for (const name of ['one', 'two'])
          fs.writeFileSync(
            path.join(cwd, name, kind === 'input' ? 'index.pg' : 'data.txt'),
            kind === 'input' ? 'p ' + name : name,
          );
        const alias = path.join(cwd, 'live');
        fs.symlinkSync(path.join(cwd, 'one'), alias, 'junction');
        const watcher = pg.watch(
          {
            baseDirectory: '.',
            inputDirectory: kind === 'input' ? 'live' : 'src',
            outputDirectory: 'site',
            assets: kind === 'asset' ? [{from: 'live', to: 'assets'}] : [],
          },
          {cwd, pollInterval: 50, debounce: 0},
        );
        t.after(async () => {
          await watcher.close();
          fs.rmSync(cwd, {recursive: true, force: true});
        });
        await watcher.ready;
        assert.equal(watcher.result.ok, true);
        const next = once(watcher, 'build', {
          signal: AbortSignal.timeout(2500),
        });
        fs.unlinkSync(alias);
        fs.symlinkSync(path.join(cwd, 'two'), alias, 'junction');
        assert.equal((await next)[0].ok, true);
        const output =
          kind === 'input' ? 'site/index.html' : 'site/assets/data.txt';
        assert.equal(
          fs.readFileSync(path.join(cwd, output), 'utf8'),
          kind === 'input' ? '<p>two</p>' : 'two',
        );
      });
  });

  test('directory access failures keep watch and preview available for recovery', async (t) => {
    for (const [code, excluded] of [
      ['EACCES', true],
      ['EACCES', false],
      ['EPERM', true],
      ['ELOOP', true],
    ])
      for (const initiallyDenied of [false, true])
        await t.test(
          `${code}, initial=${initiallyDenied}, excluded=${excluded}`,
          async (t) => {
            const cwd = createTempDirectory('pg-watch-access-');
            const notes = path.join(cwd, 'src/notes');
            const input = path.join(cwd, 'src/index.pg');
            fs.mkdirSync(notes, {recursive: true});
            fs.writeFileSync(input, 'p Initial');
            let denied = initiallyDenied;
            const readdir = fs.readdirSync;
            t.mock.method(fs, 'readdirSync', function (filename) {
              if (denied && filename === notes)
                throw Object.assign(new Error('directory unavailable'), {code});
              return Reflect.apply(readdir, this, arguments);
            });
            const watcher = pg.watch(
              {
                inputDirectory: 'src',
                outputDirectory: 'site',
                exclude: excluded ? ['notes/'] : [],
              },
              {cwd, serve: true, port: 0, pollInterval: 50, debounce: 0},
            );
            const errors = [];
            watcher.on('watchError', (error) => errors.push(error));
            t.after(async () => {
              denied = false;
              await watcher.close();
              fs.rmSync(cwd, {recursive: true, force: true});
            });
            await watcher.ready;
            assert.equal(watcher.result.ok, !initiallyDenied || excluded);
            if (!initiallyDenied) {
              const changed = once(watcher, 'build', {
                signal: AbortSignal.timeout(2500),
              });
              denied = true;
              assert.equal((await changed)[0].ok, excluded);
            }
            if (!initiallyDenied || excluded)
              assert.match(await (await fetch(watcher.url)).text(), /Initial/);
            const recovered = once(watcher, 'build', {
              signal: AbortSignal.timeout(2500),
            });
            denied = false;
            fs.writeFileSync(input, 'p Recovered');
            assert.equal((await recovered)[0].ok, true);
            assert.match(await (await fetch(watcher.url)).text(), /Recovered/);
            assert.deepEqual(errors, []);
          },
        );
  });

  test('directory edits between stat and enumeration keep watch available', async (t) => {
    for (const phase of ['realpath', 'readdir'])
      await t.test(phase, async (t) => {
        const cwd = createTempDirectory('pg-watch-rename-');
        const old = path.join(cwd, 'src/old');
        const moved = path.join(cwd, 'src/new');
        fs.mkdirSync(old, {recursive: true});
        fs.writeFileSync(path.join(old, 'item.pg'), 'p Before');
        const watcher = pg.watch(
          {inputDirectory: 'src', outputDirectory: 'site'},
          {cwd, pollInterval: 50, debounce: 0},
        );
        const errors = [];
        watcher.on('watchError', (error) => errors.push(error));
        t.after(async () => {
          await watcher.close();
          fs.rmSync(cwd, {recursive: true, force: true});
        });
        await watcher.ready;
        const owner = phase === 'realpath' ? fs.realpathSync : fs;
        const method = phase === 'realpath' ? 'native' : 'readdirSync';
        const operation = owner[method];
        let movedOnce = false;
        t.mock.method(owner, method, function (filename) {
          if (!movedOnce && filename === old) {
            movedOnce = true;
            fs.renameSync(old, moved);
          }
          return Reflect.apply(operation, this, arguments);
        });
        const next = once(watcher, 'build', {
          signal: AbortSignal.timeout(2500),
        });
        assert.equal((await next)[0].ok, true);
        assert.equal(movedOnce, true);
        assert.deepEqual(errors, []);
        assert.equal(
          fs.existsSync(path.join(cwd, 'site/old/item.html')),
          false,
        );
        assert.equal(
          fs.readFileSync(path.join(cwd, 'site/new/item.html'), 'utf8'),
          '<p>Before</p>',
        );
        const edited = once(watcher, 'build', {
          signal: AbortSignal.timeout(2500),
        });
        fs.writeFileSync(path.join(moved, 'item.pg'), 'p After');
        assert.equal((await edited)[0].ok, true);
        assert.equal(
          fs.readFileSync(path.join(cwd, 'site/new/item.html'), 'utf8'),
          '<p>After</p>',
        );
      });
  });

  test('an edit after a final stat is not absorbed by the poll baseline', async (t) => {
    const cwd = createTempDirectory('pg-watch-final-stat-');
    fs.mkdirSync(path.join(cwd, 'src'));
    const source = path.join(cwd, 'src/index.pg');
    const output = path.join(cwd, 'site/index.html');
    fs.writeFileSync(source, 'p Old');
    const lstat = fs.lstatSync;
    let edited = false;
    t.mock.method(fs, 'lstatSync', (filename, options) => {
      const stat = lstat(filename, options);
      if (
        !edited &&
        filename === source &&
        options?.bigint &&
        fs.existsSync(output)
      ) {
        edited = true;
        fs.writeFileSync(source, 'p New');
      }
      return stat;
    });
    const watcher = pg.watch(
      {inputDirectory: 'src', outputDirectory: 'site'},
      {cwd, pollInterval: 50, debounce: 0},
    );
    t.after(async () => {
      await watcher.close();
      fs.rmSync(cwd, {recursive: true, force: true});
    });
    await watcher.ready;
    assert.equal(edited, true);
    const next = once(watcher, 'build', {signal: AbortSignal.timeout(2500)});
    assert.equal((await next)[0].ok, true);
    assert.equal(fs.readFileSync(output, 'utf8'), '<p>New</p>');
  });

  test('a missing explicit package file remains watched until it is created', async (t) => {
    const cwd = createTempDirectory('pg-watch-missing-package-');
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.mkdirSync(path.join(cwd, 'node_modules/mylib'), {recursive: true});
    fs.writeFileSync(
      path.join(cwd, 'src/index.pg'),
      'include ../node_modules/mylib/part.pg',
    );
    const watcher = pg.watch(
      {inputDirectory: 'src', outputDirectory: 'site', baseDirectory: '.'},
      {cwd, pollInterval: 50, debounce: 0},
    );
    t.after(async () => {
      await watcher.close();
      fs.rmSync(cwd, {recursive: true, force: true});
    });
    await watcher.ready;
    assert.equal(watcher.result.ok, false);
    const missing = path.join(cwd, 'node_modules/mylib/part.pg');
    assert.ok(watcher.result.dependencies.includes(missing));
    const next = once(watcher, 'build', {signal: AbortSignal.timeout(2500)});
    fs.writeFileSync(missing, 'p Restored');
    assert.equal((await next)[0].ok, true);
    assert.equal(
      fs.readFileSync(path.join(cwd, 'site/index.html'), 'utf8'),
      '<p>Restored</p>',
    );
  });

  test('creating output parents does not rebuild but authored files there remain watched', async (t) => {
    const cwd = createTempDirectory('pg-watch-output-parent-');
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.writeFileSync(path.join(cwd, 'src/index.pg'), 'p Initial');
    const watcher = pg.watch(
      {inputDirectory: 'src', outputDirectory: 'src/generated/site'},
      {cwd, pollInterval: 50, debounce: 0},
    );
    let builds = 0;
    watcher.on('build', () => builds++);
    t.after(async () => {
      await watcher.close();
      fs.rmSync(cwd, {recursive: true, force: true});
    });
    await watcher.ready;
    await delay(220);
    assert.equal(builds, 1);
    const next = once(watcher, 'build', {signal: AbortSignal.timeout(2500)});
    fs.writeFileSync(path.join(cwd, 'src/generated/authored.pg'), 'p Authored');
    assert.equal((await next)[0].ok, true);
    assert.equal(
      fs.readFileSync(
        path.join(cwd, 'src/generated/site/generated/authored.html'),
        'utf8',
      ),
      '<p>Authored</p>',
    );
  });

  test('initial and newly configured roots retain edits made during compilation', async (t) => {
    const cwd = createTempDirectory('pg-watch-new-roots-');
    const config = path.join(cwd, 'pugneum.json');
    for (const root of ['first', 'second']) {
      fs.mkdirSync(path.join(cwd, root));
      fs.writeFileSync(path.join(cwd, root, 'index.pg'), 'p ' + root);
    }
    const configure = (root) =>
      fs.writeFileSync(
        config,
        JSON.stringify({inputDirectory: root, outputDirectory: 'site'}),
      );
    configure('first');
    const write = fs.writeFileSync;
    const changed = new Set();
    t.mock.method(fs, 'writeFileSync', function (filename, data) {
      const result = Reflect.apply(write, this, arguments);
      for (const root of ['first', 'second'])
        if (!changed.has(root) && data === `<p>${root}</p>`) {
          changed.add(root);
          write(path.join(cwd, root, 'index.pg'), `p ${root} edited`);
        }
      return result;
    });
    const watcher = pg.watch(undefined, {cwd, pollInterval: 50, debounce: 10});
    t.after(async () => {
      await watcher.close();
      fs.rmSync(cwd, {recursive: true, force: true});
    });
    function edited(root) {
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error(`missed ${root} edit`)),
          2500,
        );
        const listener = (result) => {
          if (
            result.ok &&
            fs.readFileSync(path.join(cwd, 'site/index.html'), 'utf8') ===
              `<p>${root} edited</p>`
          ) {
            clearTimeout(timeout);
            watcher.off('build', listener);
            resolve();
          }
        };
        watcher.on('build', listener);
        t.after(() => {
          clearTimeout(timeout);
          watcher.off('build', listener);
        });
      });
    }
    await edited('first');
    const next = edited('second');
    configure('second');
    await next;
    assert.deepEqual([...changed], ['first', 'second']);
  });

  test('ordinary files with staging-like names remain watched', async (t) => {
    const p = await project(t);
    for (const [name, content] of [
      ['src/.site.pugneum-stage-page.pg', 'p Authored'],
      ['static/.site.pugneum-stage-style.css', 'asset'],
    ]) {
      assert.equal((await p.edit(name, content)).ok, true);
      assert.equal((await p.edit(name, content + ' changed')).ok, true);
    }
  });

  test('separate and nested outputs observe source changes without output loops', async (t) => {
    for (const outputDirectory of ['site', 'src/site']) {
      await t.test(outputDirectory, async (t) => {
        const cwd = createTempDirectory('pg-watch-overlap-');
        fs.mkdirSync(path.join(cwd, 'src'));
        const write = (name, contents) => {
          fs.mkdirSync(path.dirname(path.join(cwd, name)), {recursive: true});
          fs.writeFileSync(path.join(cwd, name), contents);
        };
        const config = {inputDirectory: 'src', outputDirectory};
        write('src/index.pg', 'p Initial');
        write('pugneum.json', JSON.stringify(config));
        const watcher = pg.watch(undefined, {
          cwd,
          pollInterval: 50,
          debounce: 10,
        });
        t.after(async () => {
          await watcher.close();
          fs.rmSync(cwd, {recursive: true, force: true});
        });
        await watcher.ready;
        const next = async (action) => {
          const event = once(watcher, 'build', {
            signal: AbortSignal.timeout(2500),
          });
          action();
          assert.strictEqual((await event)[0].ok, true);
        };
        await next(() => write('src/index.pg', 'p Edited'));
        assert.strictEqual(
          fs.readFileSync(
            path.join(cwd, outputDirectory, 'index.html'),
            'utf8',
          ),
          '<p>Edited</p>',
        );
        await next(() => write('src/new.pg', 'p Added'));
        assert.strictEqual(
          fs.readFileSync(path.join(cwd, outputDirectory, 'new.html'), 'utf8'),
          '<p>Added</p>',
        );
        await next(() => fs.unlinkSync(path.join(cwd, 'src/new.pg')));
        assert.ok(!fs.existsSync(path.join(cwd, outputDirectory, 'new.html')));
        await next(() => write('src/guide/topic.pg', 'p Nested addition'));
        assert.strictEqual(
          fs.readFileSync(
            path.join(cwd, outputDirectory, 'guide/topic.html'),
            'utf8',
          ),
          '<p>Nested addition</p>',
        );
        await next(() =>
          write('pugneum.json', JSON.stringify({...config, pretty: true})),
        );
        let builds = 0;
        watcher.on('build', () => builds++);
        write(
          path.join(outputDirectory, 'index.html'),
          '<p>Output-only edit</p>',
        );
        await delay(250);
        assert.strictEqual(
          builds,
          0,
          'owned output changes must not feed back',
        );
        await next(() => write('src/index.pg', 'p Another source edit'));
      });
    }
  });

  test('a source edit during staged publication schedules another build', async (t) => {
    const p = await project(t);
    await p.edit(
      'pugneum.json',
      JSON.stringify({inputDirectory: 'src', outputDirectory: 'src/site'}),
    );
    const original = fs.writeFileSync;
    let changed = false;
    t.mock.method(fs, 'writeFileSync', function (filename, data) {
      const result = Reflect.apply(original, this, arguments);
      if (!changed && String(data) === '<p>First edit</p>') {
        changed = true;
        original(path.join(p.cwd, 'src/index.pg'), 'p Later edit');
      }
      return result;
    });
    const final = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('follow-up build was missed')),
        2500,
      );
      t.after(() => clearTimeout(timer));
      p.controller.on('build', (result) => {
        if (
          fs.readFileSync(path.join(p.cwd, 'src/site/index.html'), 'utf8') ===
          '<p>Later edit</p>'
        ) {
          clearTimeout(timer);
          resolve(result);
        }
      });
    });
    p.write('src/index.pg', 'p First edit');
    assert.strictEqual((await final).ok, true);
    assert.strictEqual(changed, true);
  });

  test('an occupied preview port rejects ready and reports watchError exactly once', (t) => {
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `
      const assert = require('node:assert/strict');
      const http = require('node:http');
      const pg = require(process.argv[1]);
      const server = http.createServer();
      server.listen(0, '127.0.0.1', async () => {
        const watcher = pg.watch({}, {serve: true, port: server.address().port});
        const errors = [];
        watcher.on('watchError', error => errors.push(error));
        await assert.rejects(watcher.ready, {code: 'EADDRINUSE'});
        assert.strictEqual(errors.length, 1);
        assert.strictEqual(errors[0].code, 'EADDRINUSE');
        await watcher.close();
        server.close();
      });
    `,
        require.resolve('../'),
      ],
      {encoding: 'utf8', timeout: 5000},
    );
    assert.strictEqual(result.status, 0, result.stderr || String(result.error));
  });

  test('a server error after listening reaches watchError and closes the watcher', async (t) => {
    const create = http.createServer;
    let server;
    const mocked = t.mock.method(http, 'createServer', function () {
      server = Reflect.apply(create, this, arguments);
      return server;
    });
    const p = await project(t, 'p Initial', true);
    mocked.mock.restore();
    assert.ok(server.listenerCount('error') > 0);
    const error = new Error('Test post-listen server error');
    const errors = [];
    p.controller.on('watchError', (value) => errors.push(value));
    const closed = new Promise((resolve) => server.once('close', resolve));
    server.emit('error', error);
    await closed;
    assert.deepStrictEqual(errors, [error]);
    let builds = 0;
    p.controller.on('build', () => builds++);
    p.write('src/index.pg', 'p No longer watched');
    await delay(200);
    assert.strictEqual(builds, 0);
  });

  test('closing before startup or from the first build event releases the process', (t) => {
    const cwd = createTempDirectory('pg-watch-close-');
    t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.writeFileSync(path.join(cwd, 'src/index.pg'), 'p Test');
    for (const mode of ['immediate', 'first-build']) {
      const result = spawnSync(
        process.execPath,
        [
          '-e',
          `
        const pg = require(process.argv[1]);
        const controller = pg.watch({inputDirectory: 'src', outputDirectory: 'site'}, {cwd: process.argv[2], serve: true, port: 0});
        if (process.argv[3] === 'immediate') controller.close();
        else controller.once('build', () => controller.close());
      `,
          require.resolve('../'),
          cwd,
          mode,
        ],
        {timeout: 3000, encoding: 'utf8'},
      );
      assert.strictEqual(
        result.status,
        0,
        mode + ': ' + (result.error || result.stderr),
      );
    }
  });

  test('an explicit symlinked source root does not watch its nested output', async (t) => {
    const cwd = createTempDirectory('pg-watch-alias-');
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.writeFileSync(path.join(cwd, 'src/index.pg'), 'p Initial');
    fs.symlinkSync(path.join(cwd, 'src'), path.join(cwd, 'alias'), 'junction');
    const controller = pg.watch(
      {inputDirectory: 'alias', outputDirectory: 'src/site'},
      {cwd, pollInterval: 50, debounce: 10},
    );
    t.after(async () => {
      await controller.close();
      fs.rmSync(cwd, {recursive: true, force: true});
    });
    await controller.ready;
    const next = once(controller, 'build', {signal: AbortSignal.timeout(5000)});
    fs.writeFileSync(path.join(cwd, 'src/index.pg'), 'p Edited');
    assert.strictEqual((await next)[0].ok, true);
    let builds = 0;
    controller.on('build', () => builds++);
    await delay(250);
    assert.strictEqual(builds, 0);
  });

  test('directory previews redirect to a slash URL so relative links stay correct', async (t) => {
    const p = await project(t, 'p Home', true);
    await p.edit('src/guide/index.pg', 'a(href="next.html") Next');
    await p.edit('src/guide/next.pg', 'p Next page');
    const response = await fetch(p.controller.url + '/guide?query=1', {
      redirect: 'manual',
    });
    assert.strictEqual(response.status, 308);
    assert.strictEqual(response.headers.get('location'), '/guide/?query=1');
    assert.match(
      await (
        await fetch(
          new URL(
            'next.html',
            new URL(response.headers.get('location'), p.controller.url),
          ),
        )
      ).text(),
      /Next page/,
    );
  });

  test('rebuilds edits, additions, deletions, assets, and failed-to-successful recovery', async (t) => {
    const p = await project(t);
    assert.strictEqual(p.controller.result.ok, true);
    const failed = await p.edit('src/index.pg', 'p(');
    assert.strictEqual(failed.ok, false);
    assert.strictEqual(
      fs.readFileSync(path.join(p.cwd, 'src/site/index.html'), 'utf8'),
      '<p>Initial</p>',
    );
    const recovered = await p.edit('src/index.pg', 'include part.pg');
    assert.strictEqual(recovered.ok, false);
    assert.strictEqual((await p.edit('src/part.pg', 'p Recovered')).ok, true);
    assert.strictEqual(
      fs.readFileSync(path.join(p.cwd, 'src/site/index.html'), 'utf8'),
      '<p>Recovered</p>',
    );
    assert.strictEqual((await p.edit('static/style.css', 'new')).ok, true);
    assert.strictEqual(
      fs.readFileSync(path.join(p.cwd, 'src/site/assets/style.css'), 'utf8'),
      'new',
    );
    await p.edit('src/index.pg', 'p Final');
    const next = once(p.controller, 'build', {
      signal: AbortSignal.timeout(5000),
    });
    fs.unlinkSync(path.join(p.cwd, 'src/part.pg'));
    assert.strictEqual((await next)[0].ok, true);
    assert.ok(!fs.existsSync(path.join(p.cwd, 'src/site/part.html')));
    let builds = 0;
    p.controller.on('build', () => builds++);
    await delay(250);
    assert.strictEqual(
      builds,
      0,
      'output/staging changes do not cause a build loop',
    );
  });

  test('serves the last good output and reports failure/recovery without modifying published HTML', async (t) => {
    const p = await project(
      t,
      'doctype html\nhtml\n  body\n    p Initial',
      true,
    );
    const url = p.controller.url;
    const response = await fetch(url);
    assert.strictEqual(response.status, 200);
    assert.match(await response.text(), /__pugneum\/client.js/);
    assert.doesNotMatch(
      fs.readFileSync(path.join(p.cwd, 'src/site/index.html'), 'utf8'),
      /__pugneum/,
    );
    const initial = await (await fetch(url + '/__pugneum/status')).json();
    const events = await fetch(url + '/__pugneum/events', {
      signal: AbortSignal.timeout(5000),
    });
    assert.match(events.headers.get('content-type'), /text\/event-stream/);
    const reader = events.body.getReader();
    t.after(() => reader.cancel());
    const decoder = new TextDecoder();
    let buffered = '';
    async function nextState() {
      while (!buffered.includes('\n\n')) {
        const chunk = await reader.read();
        assert.strictEqual(chunk.done, false);
        buffered += decoder.decode(chunk.value, {stream: true});
      }
      const end = buffered.indexOf('\n\n');
      const frame = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      assert.match(frame, /^data: /);
      return JSON.parse(frame.slice('data: '.length));
    }
    assert.deepStrictEqual(await nextState(), initial);
    await p.edit('src/index.pg', 'p(');
    assert.match(await (await fetch(url)).text(), /Initial/);
    const failed = await (await fetch(url + '/__pugneum/status')).json();
    assert.strictEqual(failed.ok, false);
    assert.strictEqual(failed.revision, initial.revision);
    assert.deepStrictEqual(await nextState(), failed);
    await p.edit('src/index.pg', 'p Recovered');
    const recovered = await (await fetch(url + '/__pugneum/status')).json();
    assert.strictEqual(recovered.ok, true);
    assert.ok(recovered.revision > failed.revision);
    assert.deepStrictEqual(await nextState(), recovered);
    await reader.cancel();
    assert.strictEqual((await fetch(url + '/.hidden')).status, 403);
    assert.strictEqual((await fetch(url + '/%2fetc%2fpasswd')).status, 403);
    assert.strictEqual((await fetch(url, {method: 'POST'})).status, 405);
    assert.strictEqual(await (await fetch(url, {method: 'HEAD'})).text(), '');
    assert.strictEqual(
      await (await fetch(url + '/assets/style.css')).text(),
      'old',
    );
  });

  test('shows an initial compilation error and recovers when a new page is fixed', async (t) => {
    const p = await project(t, 'p(', true);
    assert.strictEqual(p.controller.result.ok, false);
    const response = await fetch(p.controller.url);
    assert.strictEqual(response.status, 200);
    assert.match(await response.text(), /__pugneum\/client.js/);
    await p.edit('src/index.pg', 'p Ready');
    assert.match(await (await fetch(p.controller.url)).text(), /Ready/);
  });
});
