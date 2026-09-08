'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');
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
    await p.edit('src/index.pg', 'p(');
    assert.match(await (await fetch(url)).text(), /Initial/);
    const failed = await (await fetch(url + '/__pugneum/status')).json();
    assert.strictEqual(failed.ok, false);
    assert.strictEqual(failed.revision, initial.revision);
    await p.edit('src/index.pg', 'p Recovered');
    const recovered = await (await fetch(url + '/__pugneum/status')).json();
    assert.strictEqual(recovered.ok, true);
    assert.ok(recovered.revision > failed.revision);
    const events = await fetch(url + '/__pugneum/events');
    assert.match(events.headers.get('content-type'), /text\/event-stream/);
    const reader = events.body.getReader();
    assert.match(
      new TextDecoder().decode((await reader.read()).value),
      /"ok":true/,
    );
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
