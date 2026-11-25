'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');
const {spawnSync} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {describe, test} = require('node:test');
const pg = require('../');

async function project(t, source = 'p Initial', serve = false) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-watch-'));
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
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-watch-close-'));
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
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-watch-alias-'));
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
    assert.strictEqual(
      (await fetch(url + '/.pugneum-manifest.json')).status,
      403,
    );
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
