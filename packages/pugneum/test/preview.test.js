'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {once} = require('node:events');
const {test} = require('node:test');
const {parseDocument} = require('htmlparser2');
const preview = require('../lib/preview');
const statByHandle = require('../../../test/helpers/stat-by-handle');
const pg = require('../');

async function site(t, html) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-preview-'));
  fs.writeFileSync(path.join(root, 'index.html'), html);
  const server = preview(0);
  t.after(async () => {
    await server.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  const url = await server.ready;
  const publish = (ok = true, diagnostics = []) =>
    server.update({outputDirectory: root, published: ok, ok, diagnostics});
  publish();
  return {root, server, url, publish};
}

function elements(html) {
  const nodes = [];
  const pending = [...parseDocument(html).children];
  while (pending.length) {
    const node = pending.shift();
    if (node.attribs) nodes.push(node);
    if (node.children && node.name !== 'template')
      pending.unshift(...node.children);
  }
  return nodes;
}

async function client(page, url) {
  const nodes = elements(page);
  const base = new URL(
    nodes.find((node) => node.name === 'base')?.attribs.href || url,
    url,
  );
  const script = nodes.find(
    (node) =>
      node.name === 'script' &&
      node.attribs.src?.includes('/__pugneum/client.js'),
  );
  assert.ok(script, 'an active preview client exists');
  const scriptUrl = new URL(script.attribs.src, base);
  assert.strictEqual(scriptUrl.origin, new URL(url).origin);
  const response = await fetch(scriptUrl);
  assert.strictEqual(response.status, 200);
  const panels = [];
  const harness = {reloads: 0, panels, redirects: []};
  vm.runInNewContext(
    await response.text(),
    {
      URL,
      location: {
        origin: new URL(url).origin,
        href: url,
        pathname: new URL(url).pathname,
        search: new URL(url).search,
        hash: new URL(url).hash,
        replace(target) {
          harness.redirects.push(target);
        },
        reload() {
          harness.reloads++;
        },
      },
      document: {
        currentScript: {
          src: scriptUrl.href,
          dataset: Object.fromEntries(
            Object.entries(script.attribs)
              .filter(([key]) => key.startsWith('data-'))
              .map(([key, value]) => [key.slice(5), value]),
          ),
        },
        createElement(name) {
          assert.strictEqual(name, 'pre');
          return {
            style: {},
            setAttribute(key, value) {
              this[key] = value;
            },
            remove() {
              panels.splice(panels.indexOf(this), 1);
            },
          };
        },
        documentElement: {
          appendChild(node) {
            panels.push(node);
          },
        },
      },
      EventSource: class {
        constructor(target) {
          harness.eventUrl = new URL(target, base);
          harness.source = this;
        }
      },
    },
    {timeout: 1000},
  );
  assert.strictEqual(
    harness.eventUrl?.href,
    new URL('/__pugneum/events', url).href,
  );
  harness.deliver = (state) =>
    harness.source.onmessage({
      data: JSON.stringify({mountPath: '/', ...state}),
    });
  return harness;
}

test('preview insertion preserves authored HTML and avoids inert and raw-text contexts', async (t) => {
  for (const body of [
    '<!-- </body> --><p>Comment</p>',
    '<script>const tag = "</body>";</script>',
    '<style>p::before { content: "</body>"; }</style>',
    '<textarea></body></textarea><title></body></title>',
    '<xmp></body></xmp><iframe></body></iframe>',
    '<template><div></body></div></template>',
    '<p>Ordinary body</p>',
  ]) {
    const html =
      '<!doctype html><html><head><title>Test</title></head><body>' +
      body +
      '</body></html>';
    const p = await site(t, html);
    const served = await (await fetch(p.url)).text();
    const scripts = elements(served).filter(
      (node) =>
        node.name === 'script' &&
        node.attribs.src?.includes('/__pugneum/client.js'),
    );
    assert.strictEqual(scripts.length, 1, body);
    const script = scripts[0];
    // Removing only the inserted element must recover every authored byte.
    const inserted = served.match(
      /<script\b[^>]*src="[^"]*\/__pugneum\/client\.js[^\"]*"[^>]*><\/script>/g,
    );
    assert.strictEqual(inserted?.length, 1);
    assert.strictEqual(served.replace(inserted[0], ''), html);
    assert.ok(script);
    assert.strictEqual(
      fs.readFileSync(path.join(p.root, 'index.html'), 'utf8'),
      html,
    );
  }
});

test('preview preserves a leading UTF-8 signature and any following literal BOM', async (t) => {
  for (const body of [
    'Hello',
    '<p>Hello</p>',
    '\ufeffHello',
    '\ufeff<!doctype html><html><body>Hello</body></html>',
  ]) {
    const html = '\ufeff' + body;
    const p = await site(t, html);
    const served = Buffer.from(await (await fetch(p.url)).arrayBuffer());
    assert.deepEqual(served.subarray(0, 3), Buffer.from('\ufeff'));
    assert.equal(
      served.toString('utf8').match(/\/__pugneum\/client\.js/g)?.length,
      1,
    );
    const removeClient = (text) =>
      text.replace(
        /<script\b[^>]*src="[^"]*\/__pugneum\/client\.js"[^>]*><\/script>/,
        '',
      );
    assert.equal(removeClient(served.toString('utf8')), html);
    assert.equal(removeClient(new TextDecoder().decode(served)), body);
    assert.equal(
      fs.readFileSync(path.join(p.root, 'index.html'), 'utf8'),
      html,
    );
  }
});

test('the served client uses the preview origin and displays failure and recovery', async (t) => {
  for (const base of [
    'https://example.test/',
    'https://example.test/blog/',
    '/local/',
  ]) {
    const p = await site(
      t,
      '<!doctype html><html><head><base href="' +
        base +
        '"></head><body>Page</body></html>',
    );
    const page = await (await fetch(p.url)).text();
    const harness = await client(page, p.url);
    harness.deliver({revision: 1, ok: true, diagnostics: []});
    assert.strictEqual(harness.reloads, 0);
    harness.deliver({
      revision: 1,
      ok: false,
      diagnostics: [{displayMessage: 'Broken template'}],
    });
    assert.strictEqual(harness.reloads, 0);
    assert.strictEqual(harness.panels.length, 1);
    assert.strictEqual(harness.panels[0].role, 'alert');
    assert.strictEqual(
      harness.panels[0].textContent,
      'Pugneum build failed\n\nBroken template',
    );
    harness.deliver({revision: 1, ok: true, diagnostics: []});
    assert.strictEqual(harness.panels.length, 0);
    harness.deliver({revision: 2, ok: true, diagnostics: []});
    assert.strictEqual(harness.reloads, 1);
  }
});

test('first event compares the publication against the already delivered page', async (t) => {
  const p = await site(t, '<p>Revision one</p>');
  const page = await (await fetch(p.url)).text();
  fs.writeFileSync(path.join(p.root, 'index.html'), '<p>Revision two</p>');
  p.publish();
  const harness = await client(page, p.url);
  harness.deliver(await (await fetch(p.url + '/__pugneum/status')).json());
  assert.strictEqual(harness.reloads, 1);
});

test('preview serves a mount from the output root and keeps it after a failed update', async (t) => {
  const p = await site(t, '<p>Mounted index</p>');
  fs.writeFileSync(path.join(p.root, 'style.css'), 'body{}');
  const publish = (siteUrl, ok) =>
    p.server.update({
      outputDirectory: p.root,
      siteUrl,
      published: ok,
      ok,
      diagnostics: [],
    });
  publish('https://example.test/%62log/', true);
  assert.equal(p.server.url, p.url + '/blog/');
  assert.match(await (await fetch(p.server.url)).text(), /Mounted index/);
  assert.equal(
    await (await fetch(p.url + '/%62log/style.css')).text(),
    'body{}',
  );
  const redirect = await fetch(p.url + '/blog?view=full', {redirect: 'manual'});
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), '/blog/?view=full');
  for (const outside of ['/', '/style.css', '/blogger/style.css'])
    assert.equal((await fetch(p.url + outside)).status, 404);
  publish('https://example.test/new/', false);
  assert.equal(p.server.url, p.url + '/blog/');
  assert.match(await (await fetch(p.server.url)).text(), /Mounted index/);
  assert.equal((await fetch(p.url + '/new/')).status, 404);
  publish('https://example.test/new/', true);
  assert.equal(p.server.url, p.url + '/new/');
  assert.equal((await fetch(p.url + '/blog/')).status, 404);
});

test('failed new pages retain recovery clients across encoded and dotted URL spellings', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-preview-recovery-'));
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(path.join(cwd, 'src/index.pg'), 'p Index');
  const watcher = pg.watch(
    {inputDirectory: 'src', outputDirectory: 'site', extensionless: true},
    {cwd, serve: true, port: 0, pollInterval: 50, debounce: 0},
  );
  t.after(async () => {
    await watcher.close();
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  await watcher.ready;
  const edit = async (text) => {
    const next = once(watcher, 'build', {signal: AbortSignal.timeout(3000)});
    fs.writeFileSync(path.join(cwd, 'src/release.v2.pg'), text);
    return (await next)[0];
  };
  assert.equal((await edit('p(')).ok, false);
  const aliases = [
    'release.v2',
    'release%2Ev2',
    'release.v2.html',
    'release.v2.h%74ml',
  ];
  for (const name of [...aliases, 'section.v1/']) {
    const url = new URL(name, watcher.url);
    const response = await fetch(url, {headers: {Accept: 'text/html'}});
    assert.equal(response.status, 200, name);
    assert.match(await response.text(), /__pugneum\/client\.js/);
    const head = await fetch(url, {
      method: 'HEAD',
      headers: {Accept: 'text/html'},
    });
    assert.equal(head.status, 200, name);
    assert.equal(await head.text(), '');
  }
  for (const accept of [
    'text/css',
    'image/*',
    '*/*',
    'text/html;q=0, text/css',
  ])
    assert.equal(
      (
        await fetch(new URL('missing.css', watcher.url), {
          headers: {Accept: accept},
        })
      ).status,
      404,
    );
  assert.equal((await edit('p Ready')).ok, true);
  for (const name of aliases) {
    const response = await fetch(new URL(name, watcher.url));
    assert.equal(response.status, 200, name);
    const html = await response.text();
    assert.match(html, /<p>Ready<\/p>/);
    assert.match(html, /__pugneum\/client\.js/);
  }
});

test('an initial failed build shows its error page at the configured mount', async (t) => {
  const server = preview(0);
  t.after(() => server.close());
  const origin = await server.ready;
  server.update({
    siteUrl: 'https://example.test/blog/',
    published: false,
    ok: false,
    diagnostics: [{displayMessage: 'Initial failure'}],
  });
  assert.equal(server.url, origin + '/blog/');
  const page = await (await fetch(server.url)).text();
  assert.match(page, /Waiting for a successful build/);
  const harness = await client(page, server.url);
  harness.deliver(await (await fetch(origin + '/__pugneum/status')).json());
  assert.match(harness.panels[0].textContent, /Initial failure/);
  assert.equal((await fetch(origin)).status, 404);
});

test('slashless dotted directory navigations retain recovery clients in both lookup modes', async (t) => {
  for (const extensionless of [false, true]) {
    const p = await site(t, '<p>Index</p>');
    const update = (published) =>
      p.server.update({
        outputDirectory: p.root,
        extensionless,
        published,
        ok: published,
        diagnostics: published ? [] : [{displayMessage: 'Build failed'}],
      });
    update(true);
    update(false);
    for (const name of ['/guide.v2', '/guide%2Ev2', '/guide.v2/']) {
      const response = await fetch(p.url + name, {
        headers: {Accept: 'text/html'},
      });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /__pugneum\/client\.js/);
      const head = await fetch(p.url + name, {
        method: 'HEAD',
        headers: {Accept: 'text/html'},
      });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), '');
    }
    for (const accept of ['text/css', 'image/*', 'text/html;q=0, text/css'])
      assert.equal(
        (await fetch(p.url + '/missing.css', {headers: {Accept: accept}}))
          .status,
        404,
      );
    fs.mkdirSync(path.join(p.root, 'guide.v2'));
    fs.writeFileSync(path.join(p.root, 'guide.v2/index.html'), '<p>Ready</p>');
    update(true);
    const redirect = await fetch(p.url + '/guide.v2', {redirect: 'manual'});
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get('location'), '/guide.v2/');
    assert.match(
      await (await fetch(p.url + '/guide.v2/')).text(),
      /<p>Ready<\/p>/,
    );
  }
});

test('missing undotted assets keep their media-specific 404 through preview failures', async (t) => {
  const p = await site(t, '<p>Previous</p>');
  const empty = preview(0);
  t.after(() => empty.close());
  const waiting = await empty.ready;
  const failure = {ok: false, published: false, diagnostics: []};
  empty.update(failure);
  p.server.update(failure);
  for (const url of [waiting, p.url])
    for (const method of ['GET', 'HEAD'])
      for (const [accept, status] of [
        ['text/html; charset=utf-8;q=0, text/html', 404],
        ['text/html; charset=iso-8859-1;q=0, */*', 200],
        ['text/*; charset="UTF-8";q=0, */*', 404],
        ['text/html; profile="a,b;c";q=0, text/html', 200],
        ['text/html;q=0, text/html; CHARSET="UTF-8"', 200],
        ['image/png', 404],
        ['text/css', 404],
        ['text/html;q=0, image/png, */*', 404],
        ['text/*;q=0, */*', 404],
        ['*/*', 200],
        ['text/*', 200],
        ['text/html, image/png', 200],
      ]) {
        const response = await fetch(url + '/logo', {
          method,
          headers: {Accept: accept},
        });
        assert.equal(response.status, status, method + ' ' + accept);
        const body = await response.text();
        if (status === 200)
          assert.ok(Number(response.headers.get('content-length')) > 0);
        if (method === 'GET' && status === 200)
          assert.match(body, /Waiting for a successful build/);
        else assert.equal(body, '');
      }
});

test('recovery serves document destinations and keeps missing browser subresources at 404', async (t) => {
  const p = await site(t, '<p>Previous</p>');
  const empty = preview(0);
  t.after(() => empty.close());
  const waiting = await empty.ready;
  const failure = {ok: false, published: false, diagnostics: []};
  empty.update(failure);
  p.server.update(failure);
  for (const url of [waiting, p.url])
    for (const method of ['GET', 'HEAD'])
      for (const [accept, destination, status] of [
        ['image/avif,image/webp,image/*,*/*;q=0.8', 'image', 404],
        ['text/css,*/*;q=0.1', 'style', 404],
        ['image/*,*/*;q=0.8', undefined, 404],
        ['text/css,*/*;q=0.1', undefined, 404],
        ['text/html', 'image', 404],
        ['*/*', 'document', 200],
        ['text/html;q=0,*/*', 'iframe', 404],
        ['text/html,*/*;q=0.8', 'iframe', 200],
      ]) {
        const headers = {accept};
        if (destination) headers['sec-fetch-dest'] = destination;
        const response = await fetch(url + '/missing', {method, headers});
        assert.equal(
          response.status,
          status,
          method + ' ' + accept + ' ' + destination,
        );
        if (status === 200 && method === 'GET')
          assert.match(await response.text(), /Waiting for a successful build/);
        else assert.equal(await response.text(), '');
      }
});

test('preview withholds a rejected source root and recovers after the output is corrected', async (t) => {
  const cwd = fs.mkdtempSync(
    path.join(os.tmpdir(), 'pg-preview-rejected-root-'),
  );
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(path.join(cwd, 'src/index.pg'), 'p Published');
  fs.writeFileSync(
    path.join(cwd, 'src/index.html'),
    '<p>Unpublished source</p>',
  );
  const configure = (outputDirectory) =>
    fs.writeFileSync(
      path.join(cwd, 'pugneum.json'),
      JSON.stringify({inputDirectory: 'src', outputDirectory}),
    );
  configure('src');
  const watcher = pg.watch(undefined, {
    cwd,
    serve: true,
    port: 0,
    pollInterval: 50,
    debounce: 0,
  });
  t.after(async () => {
    await watcher.close();
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  await watcher.ready;
  assert.equal(watcher.result.ok, false);
  assert.equal(watcher.result.outputDirectory, undefined);
  assert.equal(watcher.result.diagnostics[0].code, 'PUGNEUM:CLI_OUTPUT_ERROR');
  const page = await (await fetch(watcher.url)).text();
  assert.match(page, /Waiting for a successful build/);
  assert.doesNotMatch(page, /Unpublished source/);
  const harness = await client(page, watcher.url);
  harness.deliver(
    await (await fetch(new URL('/__pugneum/status', watcher.url))).json(),
  );
  assert.match(harness.panels[0].textContent, /disposable output directory/);
  const next = once(watcher, 'build', {signal: AbortSignal.timeout(3000)});
  configure('site');
  assert.equal((await next)[0].ok, true);
  assert.match(await (await fetch(watcher.url)).text(), /<p>Published<\/p>/);
  assert.equal(
    fs.readFileSync(path.join(cwd, 'src/index.html'), 'utf8'),
    '<p>Unpublished source</p>',
  );
});

test('preview revokes an output root containing a discovered dependency even when compilation fails', async (t) => {
  for (const valid of [true, false])
    await t.test(String(valid), async (t) => {
      const cwd = fs.mkdtempSync(
        path.join(os.tmpdir(), 'pg-preview-dependency-root-'),
      );
      fs.mkdirSync(path.join(cwd, 'src'));
      fs.mkdirSync(path.join(cwd, 'site'));
      fs.writeFileSync(
        path.join(cwd, 'src/index.pg'),
        'include ../site/fragment.pg',
      );
      const fragment = path.join(cwd, 'site/fragment.pg');
      fs.writeFileSync(fragment, valid ? 'p Published' : 'p(');
      const marker = path.join(cwd, 'site/index.html');
      fs.writeFileSync(marker, '<p>Unpublished dependency tree</p>');
      const configure = (outputDirectory) =>
        fs.writeFileSync(
          path.join(cwd, 'pugneum.json'),
          JSON.stringify({
            inputDirectory: 'src',
            baseDirectory: '.',
            outputDirectory,
          }),
        );
      configure('site');
      const watcher = pg.watch(undefined, {
        cwd,
        serve: true,
        port: 0,
        pollInterval: 50,
        debounce: 0,
      });
      t.after(async () => {
        await watcher.close();
        fs.rmSync(cwd, {recursive: true, force: true});
      });
      await watcher.ready;
      assert.equal(watcher.result.ok, false);
      assert.equal(watcher.result.outputDirectory, undefined);
      assert.ok(
        watcher.result.diagnostics.some(
          (diagnostic) => diagnostic.code === 'PUGNEUM:CLI_OUTPUT_ERROR',
        ),
      );
      const page = await (await fetch(watcher.url)).text();
      assert.match(page, /Waiting for a successful build/);
      assert.doesNotMatch(page, /Unpublished dependency tree/);
      const next = once(watcher, 'build', {signal: AbortSignal.timeout(3000)});
      fs.writeFileSync(fragment, 'p Published');
      configure('dist');
      assert.equal((await next)[0].ok, true);
      assert.match(
        await (await fetch(watcher.url)).text(),
        /<p>Published<\/p>/,
      );
      assert.equal(
        fs.readFileSync(marker, 'utf8'),
        '<p>Unpublished dependency tree</p>',
      );
    });
});

test('a second failure withdraws a provisional directory newly disqualified by an include', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-preview-provisional-'));
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.mkdirSync(path.join(cwd, 'site'));
  const source = path.join(cwd, 'src/index.pg');
  fs.writeFileSync(source, 'p(');
  fs.writeFileSync(
    path.join(cwd, 'site/index.html'),
    '<p>Provisional marker</p>',
  );
  fs.writeFileSync(path.join(cwd, 'site/fragment.pg'), 'p Fragment');
  const watcher = pg.watch(
    {inputDirectory: 'src', baseDirectory: '.', outputDirectory: 'site'},
    {cwd, serve: true, port: 0, pollInterval: 50, debounce: 0},
  );
  t.after(async () => {
    await watcher.close();
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  await watcher.ready;
  assert.equal(watcher.result.published, false);
  assert.match(await (await fetch(watcher.url)).text(), /Provisional marker/);
  const failed = once(watcher, 'build', {signal: AbortSignal.timeout(3000)});
  fs.writeFileSync(source, 'include ../site/fragment.pg');
  assert.equal((await failed)[0].outputDirectory, undefined);
  const page = await (await fetch(watcher.url)).text();
  assert.match(page, /Waiting for a successful build/);
  assert.doesNotMatch(page, /Provisional marker/);
  const fixed = once(watcher, 'build', {signal: AbortSignal.timeout(3000)});
  fs.writeFileSync(source, 'p Published');
  assert.equal((await fixed)[0].published, true);
  assert.match(await (await fetch(watcher.url)).text(), /<p>Published<\/p>/);
});

test('an open preview page follows successful mount changes with its relative path, query and fragment', async (t) => {
  for (const [before, requested, after] of [
    ['/', '/guide/page.html', '/blog/'],
    ['/blog/', '/%62log/guide/page.html', '/new/'],
    ['/blog/', '/blog/guide/page.html', '/'],
    ['/a&b/', '/a&b/guide/page.html', '/café/'],
    ['//news/', '//news/guide/page.html', '//blog/'],
  ]) {
    const p = await site(t, '<p>Index</p>');
    fs.mkdirSync(path.join(p.root, 'guide'));
    fs.writeFileSync(
      path.join(p.root, 'guide/page.html'),
      '<base href="https://production.test/"><p>Article</p>',
    );
    const publish = (mount, ok) =>
      p.server.update({
        outputDirectory: p.root,
        siteUrl: 'https://example.test' + mount,
        published: ok,
        ok,
        diagnostics: [],
      });
    publish(before, true);
    const url = p.url + requested + '?view=full#section';
    const harness = await client(await (await fetch(url)).text(), url);
    publish(after, false);
    harness.deliver(await (await fetch(p.url + '/__pugneum/status')).json());
    assert.deepEqual(harness.redirects, []);
    publish(after, true);
    harness.deliver(await (await fetch(p.url + '/__pugneum/status')).json());
    assert.deepEqual(harness.redirects, [
      new URL(p.url + after + 'guide/page.html?view=full#section').href,
    ]);
    assert.equal(harness.reloads, 0);
  }
});

test('mount changes preserve empty query and fragment delimiters', async (t) => {
  const p = await site(t, '<p>Index</p>');
  const page = await (await fetch(p.url)).text();
  for (const suffix of [
    '',
    '?',
    '#',
    '?#',
    '?view=full#section',
    '?q=%2f#%25',
  ]) {
    const harness = await client(page, p.url + '/guide.html' + suffix);
    harness.deliver({
      revision: 2,
      ok: true,
      diagnostics: [],
      mountPath: '/blog/',
    });
    assert.deepEqual(harness.redirects, [p.url + '/blog/guide.html' + suffix]);
    assert.equal(harness.reloads, 0);
  }
});

test('preview keeps leading text intact after whitespace', async (t) => {
  for (const source of [
    '|  👋 Hello',
    '|  & Press',
    'doctype html\n|  👋',
    'html\n  |  & Text',
  ]) {
    const html = pg.render(source);
    const p = await site(t, html);
    const served = await (await fetch(p.url)).text();
    const text = html.slice(html.indexOf('>') + 1);
    assert.ok(served.endsWith('</script>' + text), served);
  }
});

test('fragment and omitted-head insertion precedes raw text without moving the doctype', async (t) => {
  for (const prefix of [
    '',
    '<!-- prolog --><!DOCTYPE html><html>',
    '<!doctype html><html><body>',
  ]) {
    const html =
      prefix +
      '<textarea>literal </body></textarea><template><script>inert()</script></template>';
    const p = await site(t, html);
    const served = await (await fetch(p.url)).text();
    const scriptOffset = served.indexOf('<script src=');
    assert.ok(scriptOffset < served.indexOf('<textarea>'));
    if (prefix.includes('<!')) assert.ok(scriptOffset > served.indexOf('<!'));
    assert.strictEqual((await client(served, p.url)).reloads, 0);
  }
});

test('requests retain the accepted publication root until another successful publication', async (t) => {
  const p = await site(t, '<p>Accepted publication</p>');
  assert.match(await (await fetch(p.url)).text(), /Accepted publication/);
  const previous = p.root + '-previous';
  fs.renameSync(p.root, previous);
  t.after(() => fs.rmSync(previous, {recursive: true, force: true}));
  fs.mkdirSync(p.root);
  fs.writeFileSync(
    path.join(p.root, 'index.html'),
    '<p>Replacement directory</p>',
  );
  assert.strictEqual((await fetch(p.url)).status, 403);
  p.publish(false);
  assert.strictEqual((await fetch(p.url)).status, 403);
  p.publish();
  assert.match(await (await fetch(p.url)).text(), /Replacement directory/);
});

test('directory redirects validate the index without reading its body', async (t) => {
  const p = await site(t, '<p>Index</p>');
  fs.mkdirSync(path.join(p.root, 'guide'));
  const filename = path.join(p.root, 'guide', 'index.html');
  fs.writeFileSync(filename, '<p>Guide</p>');
  const identity = statByHandle(filename);
  let reads = 0;
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', function (fd) {
    const stat = fs.fstatSync(fd);
    if (stat.dev === identity.dev && stat.ino === identity.ino) reads++;
    return Reflect.apply(read, this, arguments);
  });
  for (const mount of ['/', '//news/', '/blog//']) {
    p.server.update({
      outputDirectory: p.root,
      siteUrl: 'https://example.test' + mount,
      published: true,
      ok: true,
      diagnostics: [],
    });
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(p.url + mount + 'guide?view=full', {
        method,
        redirect: 'manual',
      });
      assert.equal(response.status, 308);
      assert.equal(
        new URL(response.headers.get('location'), p.url).href,
        p.url + mount + 'guide/?view=full',
      );
      assert.equal(reads, 0);
    }
  }
  const page = await fetch(p.url + '/blog//guide/');
  assert.match(await page.text(), /Guide/);
  assert.ok(reads > 0);
  const root = await fetch(p.url + '/blog/', {redirect: 'manual'});
  assert.equal(root.status, 308);
  assert.equal(root.headers.get('location'), '/blog//');
});

test('non-HTML HEAD validates metadata without reading the asset body', async (t) => {
  const p = await site(t, '<p>HTML is transformed</p>');
  const filename = path.join(p.root, 'large.bin');
  const body = Buffer.alloc(2 * 1024 * 1024, 7);
  fs.writeFileSync(filename, body);
  const identity = statByHandle(filename);
  let reads = 0;
  for (const name of ['readFileSync', 'readSync']) {
    const original = fs[name];
    t.mock.method(fs, name, function (fd) {
      if (typeof fd === 'number') {
        const stat = fs.fstatSync(fd);
        if (stat.dev === identity.dev && stat.ino === identity.ino) reads++;
      }
      return Reflect.apply(original, this, arguments);
    });
  }
  const head = await fetch(p.url + '/large.bin', {method: 'HEAD'});
  assert.strictEqual(head.status, 200);
  assert.strictEqual(
    head.headers.get('content-type'),
    'application/octet-stream',
  );
  assert.strictEqual(head.headers.get('content-length'), String(body.length));
  assert.strictEqual(await head.text(), '');
  assert.strictEqual(reads, 0);
  const get = await fetch(p.url + '/large.bin');
  assert.deepStrictEqual(Buffer.from(await get.arrayBuffer()), body);
  assert.ok(reads > 0);
  const html = await (await fetch(p.url)).text();
  const htmlHead = await fetch(p.url, {method: 'HEAD'});
  assert.strictEqual(
    htmlHead.headers.get('content-length'),
    String(Buffer.byteLength(html)),
  );
  assert.strictEqual(await htmlHead.text(), '');
  const large = fs.openSync(path.join(p.root, 'oversized.bin'), 'w');
  fs.ftruncateSync(large, 64 * 1024 * 1024 + 1);
  fs.closeSync(large);
  assert.strictEqual(
    (await fetch(p.url + '/oversized.bin', {method: 'HEAD'})).status,
    413,
  );
  assert.strictEqual(
    (await fetch(p.url + '/missing.bin', {method: 'HEAD'})).status,
    404,
  );
});
