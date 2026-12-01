'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {once} = require('node:events');
const {describe, test} = require('node:test');
const pg = require('../');
const preview = require('../lib/preview');

function project(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-site-mount-'));
  const write = (name, contents) => {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), {recursive: true});
    fs.writeFileSync(path.join(cwd, name), contents);
  };
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  return {cwd, write};
}

describe('site mounting across build, check, feeds and preview', () => {
  test('Windows exclusions use slash separators and reject drive and stream names', () => {
    const context = {
      module: {exports: {}},
      require: (name) => (name === 'node:path' ? path.win32 : require(name)),
    };
    vm.runInNewContext(
      fs.readFileSync(require.resolve('../lib/config'), 'utf8'),
      context,
    );
    const configure = (pattern) =>
      context.module.exports.readConfiguration(
        {
          inputDirectory: 'src',
          outputDirectory: 'site',
          exclude: [pattern],
        },
        'C:\\project',
      );
    for (const pattern of [
      'C:draft.pg',
      'nested/content:part.pg',
      'nested\\*.pg',
    ])
      assert.throws(() => configure(pattern), {
        code: 'PUGNEUM:CLI_INPUT_ERROR',
      });
    assert.equal(configure('nested/**/*.pg').exclude[0], 'nested/**/*.pg');
  });

  test('Windows asset mappings accept slash-separated destinations and reject drive and stream names', () => {
    const context = {
      module: {exports: {}},
      require: (name) => (name === 'node:path' ? path.win32 : require(name)),
    };
    vm.runInNewContext(
      fs.readFileSync(require.resolve('../lib/config'), 'utf8'),
      context,
    );
    const configure = (to) =>
      context.module.exports.readConfiguration(
        {
          inputDirectory: 'src',
          outputDirectory: 'site',
          assets: [{from: 'input', to}],
        },
        'C:\\project',
      );
    for (const name of [
      'A:file',
      'nested/name:stream',
      'nested\\asset',
      '/file',
    ])
      assert.throws(() => configure(name), {code: 'PUGNEUM:CLI_INPUT_ERROR'});
    assert.equal(configure('nested/asset').assets[0].to, 'nested/asset');
  });

  test(
    'native POSIX filenames work across generated URLs, feeds, checks and preview',
    {skip: path.sep !== '/'},
    async (t) => {
      const p = project(t);
      const filenames = ['post\\name', 'content:page'];
      const links = filenames.map((name) => encodeURIComponent(name) + '.html');
      const assets = ['a:asset.txt', 'asset\\name.txt'];
      p.write('static/input.txt', 'Copied asset');
      p.write(
        'src/index.pg',
        'head\n  title Site\n' +
          links
            .map(
              (href) =>
                'article(data-published-at="2026-01-01")\n  a(href="' +
                href +
                '#body") Post',
            )
            .join('\n') +
          assets
            .map((name) => '\na(href="' + encodeURIComponent(name) + '") Asset')
            .join(''),
      );
      for (const name of filenames)
        p.write(
          'src/' + name + '.pg',
          'article#body\n  p NATIVE_FILENAME_BODY',
        );
      const config = {
        inputDirectory: 'src',
        outputDirectory: 'site',
        siteUrl: 'https://example.test/blog/',
        assets: assets.map((to) => ({from: 'static/input.txt', to})),
        feeds: {
          author: 'Author',
          description: 'Description',
          atom: 'feed\\name.xml',
          rss: 'feed:name.xml',
        },
      };
      const checked = pg.build(config, {cwd: p.cwd, check: true});
      assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));
      assert.deepEqual(checked.diagnostics, []);
      const watcher = pg.watch(config, {cwd: p.cwd, serve: true, port: 0});
      try {
        await watcher.ready;
        assert.equal(
          watcher.result.ok,
          true,
          JSON.stringify(watcher.result.diagnostics),
        );
        for (const href of links) {
          const page = await fetch(new URL(href, watcher.url));
          assert.equal(page.status, 200);
          assert.match(await page.text(), /NATIVE_FILENAME_BODY/);
        }
        for (const asset of assets) {
          const response = await fetch(
            new URL(encodeURIComponent(asset), watcher.url),
          );
          assert.equal(response.status, 200);
          assert.equal(await response.text(), 'Copied asset');
        }
        for (const filename of [config.feeds.atom, config.feeds.rss]) {
          const response = await fetch(
            new URL(encodeURIComponent(filename), watcher.url),
          );
          assert.equal(response.status, 200);
          const contents = await response.text();
          assert.equal(
            (contents.match(/NATIVE_FILENAME_BODY/g) || []).length,
            2,
          );
          assert.ok(contents.includes('/blog/' + encodeURIComponent(filename)));
          for (const href of links)
            assert.ok(contents.includes('/blog/' + href + '#body'));
        }
      } finally {
        await watcher.close();
      }
    },
  );

  test('feed article content, checked links and preview use the final route URL', async (t) => {
    const p = project(t);
    const config = {
      inputDirectory: 'src',
      outputDirectory: 'site',
      siteUrl: 'https://example.test/blog//',
      extensionless: true,
      feeds: {index: 'news.html', author: 'Author', description: 'News'},
      assets: [{from: 'static/asset.txt', to: 'asset.txt'}],
    };
    const entries = [
      ['/blog/?view=root#body', '/blog//', 'asset.txt'],
      ['a//post.html?view=file#body', '/blog//a/post.html', '../asset.txt'],
      ['a//post?view=short#body', '/blog//a/post', '../asset.txt'],
      ['a///guide?view=index#body', '/blog//a/guide/', '../../asset.txt'],
    ];
    p.write(
      'src/news.pg',
      'head\n  title News\n' +
        entries
          .map(
            ([href]) =>
              'article(data-published-at="2026-01-01")\n  a(href="' +
              href +
              '") Read',
          )
          .join('\n'),
    );
    for (const [name, href] of [
      ['index', 'asset.txt'],
      ['a/post', '../asset.txt'],
      ['a/guide/index', '../../asset.txt'],
    ]) {
      p.write(
        'src/' + name + '.pg',
        'article#body\n  a(href="' + href + '") Asset',
      );
    }
    p.write('static/asset.txt', 'Shared asset');
    const checked = pg.build(config, {cwd: p.cwd, check: true});
    assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));
    assert.deepEqual(checked.diagnostics, []);
    const built = pg.build(config, {cwd: p.cwd});
    assert.equal(built.ok, true, JSON.stringify(built.diagnostics));
    const server = preview(0);
    t.after(() => server.close());
    await server.ready;
    server.update(built);
    const news = await (await fetch(new URL('news.html', server.url))).text();
    for (const [href, pathname, asset] of entries) {
      assert.ok(news.includes('href="' + href + '"'));
      const authored = new URL(href, server.url);
      const redirect = await fetch(authored, {redirect: 'manual'});
      assert.equal(redirect.status, 308);
      assert.equal(
        redirect.headers.get('location'),
        pathname + authored.search,
      );
      const page = await fetch(authored);
      assert.equal(page.status, 200);
      assert.equal(new URL(page.url).pathname, pathname);
      assert.ok((await page.text()).includes('href="' + asset + '"'));
      const linked = new URL(asset, page.url);
      assert.equal(linked.pathname, '/blog//asset.txt');
      assert.equal(await (await fetch(linked)).text(), 'Shared asset');
    }
    for (const name of ['atom.xml', 'rss.xml']) {
      const xml = await (await fetch(new URL(name, server.url))).text();
      assert.equal(
        xml.split(config.siteUrl + 'asset.txt').length - 1,
        entries.length,
      );
      for (const [href] of entries)
        assert.ok(xml.includes(new URL(href, config.siteUrl).href));
    }
  });

  test('directory article URLs select their index and use its public content base', (t) => {
    const p = project(t);
    p.write(
      'src/index.pg',
      'head\n  title Site\narticle(data-published-at="2026-01-01")\n  a(href="guide/") Guide\narticle(data-published-at="2026-01-01")\n  a(href="guide") Guide',
    );
    p.write(
      'src/guide/index.pg',
      'article\n  p Guide body\n  a(href="next.html") Next',
    );
    p.write('src/guide/next.pg', 'p Next');
    const config = {
      inputDirectory: 'src',
      outputDirectory: 'site',
      siteUrl: 'https://example.test/blog/',
      feeds: {author: 'Author', description: 'Description'},
    };
    assert.deepEqual(
      pg.build(config, {cwd: p.cwd, check: true}).diagnostics,
      [],
    );
    assert.equal(pg.build(config, {cwd: p.cwd}).ok, true);
    const atom = fs.readFileSync(path.join(p.cwd, 'site/atom.xml'), 'utf8');
    assert.equal((atom.match(/Guide body/g) || []).length, 2);
    assert.equal(
      (atom.match(/https:\/\/example.test\/blog\/guide\/next.html/g) || [])
        .length,
      2,
    );
    p.write(
      'src/index.pg',
      'head\n  title Site\narticle(data-published-at="2026-01-01")\n  a(href="guide/next.html/") Invalid',
    );
    const invalid = pg.build(config, {cwd: p.cwd});
    assert.equal(invalid.ok, false);
    assert.equal(
      invalid.diagnostics[0].cause.code,
      'PUGNEUM:FEED_ARTICLE_NOT_FOUND',
    );
  });

  test('unusable HTML bases fall back to the mapped document and its directory', (t) => {
    const p = project(t);
    for (const base of ['data:text/plain,x', 'http://[invalid']) {
      p.write(
        'src/index.pg',
        `head\n  base(href="${base}")\n  title Site\narticle(data-published-at="2026-01-01")\n  a(href="post.html") Post`,
      );
      p.write('src/post.pg', 'article\n  p Content');
      const config = {
        inputDirectory: 'src',
        outputDirectory: 'site',
        siteUrl: 'https://example.test/blog/',
        feeds: {author: 'Author', description: 'Description'},
      };
      const checked = pg.build(config, {cwd: p.cwd, check: true});
      assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));
      assert.equal(pg.build(config, {cwd: p.cwd}).ok, true);
      const atom = fs.readFileSync(path.join(p.cwd, 'site/atom.xml'), 'utf8');
      assert.match(atom, /<id>https:\/\/example.test\/blog\/<\/id>/);
      assert.match(atom, /<id>https:\/\/example.test\/blog\/post.html<\/id>/);
      assert.doesNotMatch(atom, /index.html\//);
    }
  });

  for (const mounted of [false, true]) {
    test(
      mounted
        ? 'publish the output at /blog/'
        : 'publish a physical blog directory at /',
      async (t) => {
        const p = project(t);
        const prefix = mounted ? '' : 'blog/';
        const config = {
          inputDirectory: 'pg/files',
          outputDirectory: 'output',
          siteUrl: 'https://example.test/' + (mounted ? 'blog/' : ''),
          assets: [{from: 'static', to: prefix || '.'}],
          feeds: {
            index: prefix + 'index.html',
            title: 'Feed',
            description: 'Feed',
            author: 'Author',
          },
        };
        p.write(
          'pg/files/' + prefix + 'index.pg',
          'article(data-published-at="2026-01-01")\n  a(href="articles/post.html") Post\narticle(data-published-at="2026-01-01")\n  a(href="/blog/articles/post.html") Post\narticle(data-published-at="2026-01-01")\n  a(href="https://example.test/blog/articles/post.html") Post',
        );
        p.write(
          'pg/files/' + prefix + 'articles/post.pg',
          'link(rel="stylesheet" href="/blog/style.css")\narticle\n  p EXPECTED_ARTICLE\n  img(src="../image.png" alt="Image")',
        );
        p.write('static/style.css', 'body{color:blue}');
        const png = Buffer.from([0, 1, 2, 255]);
        p.write('static/image.png', png);
        assert.deepEqual(
          pg.build(config, {cwd: p.cwd, check: true}).diagnostics,
          [],
        );
        const watcher = pg.watch(config, {cwd: p.cwd, serve: true, port: 0});
        try {
          await watcher.ready;
          assert.equal(
            watcher.result.ok,
            true,
            JSON.stringify(watcher.result.diagnostics),
          );
          assert.equal(new URL(watcher.url).pathname, mounted ? '/blog/' : '/');
          const page = await fetch(
            new URL('/blog/articles/post.html', watcher.url),
          );
          assert.equal(page.status, 200);
          assert.match(await page.text(), /EXPECTED_ARTICLE/);
          const css = await fetch(new URL('/blog/style.css', watcher.url));
          assert.equal(
            css.headers.get('content-type'),
            'text/css; charset=utf-8',
          );
          assert.equal(await css.text(), 'body{color:blue}');
          const image = await fetch(new URL('/blog/image.png', watcher.url));
          assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
          const feed = fs.readFileSync(
            path.join(p.cwd, 'output/atom.xml'),
            'utf8',
          );
          assert.equal(feed.match(/EXPECTED_ARTICLE/g)?.length, 3);
          assert.equal(
            feed.match(/https:\/\/example.test\/blog\/image.png/g)?.length,
            3,
          );
        } finally {
          await watcher.close();
        }
      },
    );
  }

  test('watch exposes the successful mount before emitting a build and retains it through failure', async (t) => {
    const p = project(t);
    const config = {
      inputDirectory: 'src',
      outputDirectory: 'output',
      siteUrl: 'https://example.test/blog/',
    };
    p.write('pugneum.json', JSON.stringify(config));
    p.write('src/index.pg', 'p Initial');
    const watcher = pg.watch(undefined, {
      cwd: p.cwd,
      serve: true,
      port: 0,
      pollInterval: 50,
      debounce: 10,
    });
    try {
      await watcher.ready;
      const initial = watcher.url;
      assert.equal(new URL(initial).pathname, '/blog/');
      const edit = async (name, contents) => {
        const event = once(watcher, 'build', {
          signal: AbortSignal.timeout(5000),
        });
        p.write(name, contents);
        return (await event)[0];
      };
      assert.equal(
        (await edit('src/index.pg', 'include missing.pg')).ok,
        false,
      );
      assert.equal(
        (
          await edit(
            'pugneum.json',
            JSON.stringify({...config, siteUrl: 'https://example.test/news/'}),
          )
        ).ok,
        false,
      );
      assert.equal(watcher.url, initial);
      assert.match(await (await fetch(initial)).text(), /Initial/);
      let eventUrl;
      watcher.once('build', () => {
        eventUrl = watcher.url;
      });
      assert.equal((await edit('src/index.pg', 'p Recovered')).ok, true);
      assert.equal(new URL(eventUrl).pathname, '/news/');
      assert.equal(watcher.url, eventUrl);
      assert.equal((await fetch(initial)).status, 404);
      assert.match(await (await fetch(watcher.url)).text(), /Recovered/);
    } finally {
      await watcher.close();
    }
  });
});
