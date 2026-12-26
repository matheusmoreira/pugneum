'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const pg = require('../');
const preview = require('../lib/preview');

function project(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-extensionless-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  function write(name, contents) {
    const filename = path.join(cwd, name);
    fs.mkdirSync(path.dirname(filename), {recursive: true});
    fs.writeFileSync(filename, contents);
  }
  return {
    cwd,
    write,
    config: {
      inputDirectory: 'src',
      outputDirectory: 'site',
      siteUrl: 'https://example.test/blog/',
    },
  };
}

test('extensionless URLs keep their spelling across build, feeds, checks and preview', async (t) => {
  const p = project(t);
  const links = [
    'post?view=full#body',
    '/blog/release.v2#body',
    'https://example.test/blog/my%20post#body',
    'empty#body',
    'exact#body',
    'guide#body',
  ];
  p.write(
    'src/index.pg',
    'head\n  title Site\n' +
      links
        .map(
          (href) =>
            'article(data-published-at="2026-01-01")\n  a(href="' +
            href +
            '") Post',
        )
        .join('\n'),
  );
  for (const name of ['post', 'release.v2', 'my post', 'empty'])
    p.write(
      'src/' + name + '.pg',
      'article#body\n  p HTML_FALLBACK\n  a(href="next") Next',
    );
  p.write('src/next.pg', 'p Next');
  p.write('src/empty/other.pg', 'p A directory without an index');
  p.write('static/exact', '<article id="body"><p>EXACT_FILE</p></article>');
  p.write('src/exact.pg', 'article\n  p WRONG_EXACT_FALLBACK');
  p.write(
    'src/guide/index.pg',
    'article#body\n  p DIRECTORY_INDEX\n  a(href="next") Next',
  );
  p.write('src/guide/next.pg', 'p Next');
  p.write('src/guide.pg', 'article\n  p WRONG_DIRECTORY_FALLBACK');
  const config = {
    ...p.config,
    extensionless: true,
    assets: [{from: 'static', to: '.'}],
    feeds: {author: 'Author', description: 'Description'},
  };
  const checked = pg.build(config, {cwd: p.cwd, check: true});
  assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));
  assert.deepEqual(checked.diagnostics, []);
  assert.equal(checked.extensionless, true);
  const watcher = pg.watch(config, {cwd: p.cwd, serve: true, port: 0});
  try {
    await watcher.ready;
    assert.equal(
      watcher.result.ok,
      true,
      JSON.stringify(watcher.result.diagnostics),
    );
    assert.equal(watcher.result.extensionless, true);
    const index = fs.readFileSync(path.join(p.cwd, 'site/index.html'), 'utf8');
    for (const href of links) assert.ok(index.includes('href="' + href + '"'));
    for (const name of ['post', 'release.v2', 'my post']) {
      assert.ok(fs.existsSync(path.join(p.cwd, 'site', name + '.html')));
      assert.equal(fs.existsSync(path.join(p.cwd, 'site', name)), false);
    }
    for (const filename of ['atom.xml', 'rss.xml']) {
      const feed = fs.readFileSync(path.join(p.cwd, 'site', filename), 'utf8');
      assert.equal((feed.match(/HTML_FALLBACK/g) || []).length, 4);
      assert.match(feed, /EXACT_FILE/);
      assert.match(feed, /DIRECTORY_INDEX/);
      assert.doesNotMatch(feed, /WRONG_/);
      for (const href of links)
        assert.ok(feed.includes(new URL(href, config.siteUrl).href));
      assert.ok(feed.includes('/blog/next'));
      assert.ok(feed.includes('/blog/guide/next'));
      assert.doesNotMatch(feed, /\.html/);
    }
    for (const [relative, marker] of [
      ['post?view=full', 'HTML_FALLBACK'],
      ['release.v2', 'HTML_FALLBACK'],
      ['my%20post', 'HTML_FALLBACK'],
      ['empty', 'HTML_FALLBACK'],
      ['exact', 'EXACT_FILE'],
      ['guide/', 'DIRECTORY_INDEX'],
    ]) {
      const response = await fetch(new URL(relative, watcher.url), {
        redirect: 'manual',
      });
      assert.equal(response.status, 200);
      const contents = await response.text();
      assert.match(contents, new RegExp(marker));
      const head = await fetch(new URL(relative, watcher.url), {
        method: 'HEAD',
      });
      assert.equal(head.status, 200);
      assert.equal(
        head.headers.get('content-length'),
        response.headers.get('content-length'),
      );
      assert.equal(await head.text(), '');
      if (relative !== 'exact')
        assert.match(response.headers.get('content-type'), /text\/html/);
    }
    const directory = await fetch(new URL('guide?view=full', watcher.url), {
      redirect: 'manual',
    });
    assert.equal(directory.status, 308);
    assert.equal(directory.headers.get('location'), '/blog/guide/?view=full');
    for (const relative of ['post/', 'exact/', 'empty/', 'missing', 'missing/'])
      assert.equal((await fetch(new URL(relative, watcher.url))).status, 404);
  } finally {
    await watcher.close();
  }
});

test('extensionless lookup is disabled by default and with explicit false', async (t) => {
  const p = project(t);
  p.write('src/index.pg', 'a(href="post#body") Post');
  p.write('src/post.pg', 'p#body Post');
  for (const extensionless of [undefined, false]) {
    const config = {...p.config, extensionless};
    const checked = pg.build(config, {cwd: p.cwd, check: true});
    assert.equal(checked.extensionless, false);
    assert.ok(
      checked.diagnostics.some(
        (record) => record.code === 'PUGNEUM:BROKEN_LINK',
      ),
    );
    const built = pg.build(config, {cwd: p.cwd});
    assert.equal(built.ok, true);
    assert.equal(built.extensionless, false);
    const server = preview(0);
    try {
      await server.ready;
      server.update(built);
      assert.equal((await fetch(new URL('post', server.url))).status, 404);
      assert.equal((await fetch(new URL('post.html', server.url))).status, 200);
    } finally {
      await server.close();
    }
  }
});

test('preview retains the published extensionless setting through failed rebuilds', async (t) => {
  const p = project(t);
  p.write('src/index.pg', 'p Home');
  p.write('src/post.pg', 'p Content');
  const built = pg.build({...p.config, extensionless: true}, {cwd: p.cwd});
  assert.equal(built.ok, true);
  const server = preview(0);
  try {
    await server.ready;
    server.update(built);
    const url = new URL('post', server.url);
    assert.equal((await fetch(url)).status, 200);
    server.update({
      ...built,
      ok: false,
      published: false,
      extensionless: false,
    });
    const retained = await fetch(url);
    assert.equal(retained.status, 200);
    assert.match(await retained.text(), /<p>Content<\/p>/);
    server.update({...built, extensionless: false});
    assert.equal((await fetch(url)).status, 404);
    server.update({...built, ok: false, published: false, extensionless: true});
    const failed = await fetch(url);
    // Missing pages display the existing rebuild error shell. The disabled
    // lookup must not start serving the authored post after a failed update.
    assert.equal(failed.status, 200);
    const failurePage = await failed.text();
    assert.match(failurePage, /Waiting for a successful build/);
    assert.doesNotMatch(failurePage, /<p>Content<\/p>/);
    server.update(built);
    assert.equal((await fetch(url)).status, 200);
  } finally {
    await server.close();
  }
});

test('build rejects non-boolean extensionless values before reading the source tree', () => {
  for (const extensionless of [null, 0, 1, 'true', 'false', [], {}]) {
    const result = pg.build({
      inputDirectory: 'unreadable',
      outputDirectory: 'unreadable-output',
      extensionless,
    });
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, 'PUGNEUM:CLI_INPUT_ERROR');
    assert.match(result.diagnostics[0].message, /extensionless.*boolean/);
  }
});
