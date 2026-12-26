var path = require('path');
var fs = require('fs');
var os = require('os');
var crypto = require('crypto');
var vm = require('node:vm');
var {createRequire} = require('node:module');
var htmlparser2 = require('htmlparser2');
const parse5 = require('parse5');
var assert = require('node:assert/strict');
var {describe, test} = require('node:test');
var generateFeeds = require('../');
var generateAtom = require('../lib/atom');
var generateRss = require('../lib/rss');
var {rewriteRelativeUrls} = require('../lib/urls');
var {temporaryDirectory} = require('./helpers');
var {assertValidAtom, assertValidRss} = require('./validate');

var fixturesDir = path.join(__dirname, 'fixtures');

function makeSymlinkOrSkip(t, target, link, type) {
  try {
    var platformType =
      process.platform === 'win32' && type === 'dir' ? 'junction' : type;
    fs.symlinkSync(target, link, platformType);
    return true;
  } catch (error) {
    if (['EACCES', 'ENOTSUP', 'EPERM'].includes(error.code)) {
      t.skip('symlinks are unavailable on this runner (' + error.code + ')');
      return false;
    }
    throw error;
  }
}

function feedIndex(articleHref) {
  return (
    '<!DOCTYPE html><html lang="en"><head>' +
    '<base href="https://example.com/"><title>Site</title>' +
    '<meta name="description" content="description">' +
    '<meta name="author" content="Author"></head><body>' +
    '<div data-published-at="2026-01-01"><a href="' +
    articleHref +
    '">Post</a></div></body></html>'
  );
}

function feedArticle(content) {
  return (
    '<!DOCTYPE html><html><head><title>Post</title>' +
    '<meta name="description" content="summary">' +
    '<meta name="author" content="Author"></head><body>' +
    '<article><p>' +
    content +
    '</p></article></body></html>'
  );
}

function boundaryFixture(t) {
  var sandbox = temporaryDirectory(t, 'pugneum-feed-boundary-');
  var input = path.join(sandbox, 'input');
  var output = path.join(sandbox, 'output');
  var outside = path.join(sandbox, 'outside');
  fs.mkdirSync(path.join(input, 'articles'), {recursive: true});
  fs.mkdirSync(output);
  fs.mkdirSync(outside);
  fs.writeFileSync(
    path.join(input, 'index.html'),
    feedIndex('articles/post.html'),
  );
  fs.writeFileSync(
    path.join(input, 'articles', 'post.html'),
    feedArticle('inside content'),
  );
  return {
    input,
    output,
    outside,
    generate(feeds, extensionless) {
      return generateFeeds({
        outputDirectory: input,
        writeDirectory: output,
        extensionless,
        feeds: Object.assign({enabled: true}, feeds),
      });
    },
  };
}

function assertFeedTraversal(fn) {
  assert.throws(fn, (error) => {
    assert.strictEqual(error.code, 'PUGNEUM:FEED_PATH_TRAVERSAL');
    return true;
  });
}

function assertNoGeneratedFeeds(fixture) {
  assert.ok(!fs.existsSync(path.join(fixture.output, 'atom.xml')));
  assert.ok(!fs.existsSync(path.join(fixture.output, 'rss.xml')));
}

function assertInvalidOptions(options, field) {
  assert.throws(
    () => generateFeeds(options),
    (error) => {
      assert.strictEqual(error.code, 'PUGNEUM:FEED_INVALID_OPTIONS');
      assert.ok(error.message.includes(field));
      return true;
    },
  );
}

function failPublicationRename(t, destinationName) {
  var originalRenameSync = fs.renameSync;
  var failed = false;
  fs.renameSync = function (source, destination) {
    if (
      !failed &&
      path.basename(destination) === destinationName &&
      path.basename(source).endsWith('.temporary')
    ) {
      failed = true;
      var error = new Error('injected publication failure');
      error.code = 'EIO';
      throw error;
    }
    return Reflect.apply(originalRenameSync, this, arguments);
  };
  t.after(() => {
    fs.renameSync = originalRenameSync;
  });
  return () => failed;
}

function assertFeedWriteFailed(fn, outputName) {
  assert.throws(fn, (error) => {
    assert.strictEqual(error.code, 'PUGNEUM:FEED_WRITE_FAILED');
    assert.ok(error.message.includes(outputName));
    return true;
  });
}

function assertResolution(input, expected, base) {
  const doc = parse5.parseFragment(input);
  rewriteRelativeUrls(doc, base || 'https://example.com/');
  assert.strictEqual(parse5.serialize(doc), expected);
}

describe('rewriteRelativeUrls', () => {
  test('/path is resolved to absolute URL', () => {
    assertResolution(
      '<a href="/articles/post.html">link</a>',
      '<a href="https://example.com/articles/post.html">link</a>',
    );
  });

  test('protocol-relative //cdn.example.com is unchanged', () => {
    assertResolution(
      '<a href="//cdn.example.com/file.js">link</a>',
      '<a href="//cdn.example.com/file.js">link</a>',
    );
  });

  test('absolute https://other.com is unchanged', () => {
    assertResolution(
      '<a href="https://other.com/page">link</a>',
      '<a href="https://other.com/page">link</a>',
    );
  });

  test('base URL with $ is not corrupted', () => {
    assertResolution(
      '<a href="/path">link</a>',
      '<a href="https://ca$h.example.com/path">link</a>',
      'https://ca$h.example.com/',
    );
  });

  test('img src is resolved', () => {
    assertResolution(
      '<img src="/images/photo.jpg">',
      '<img src="https://example.com/images/photo.jpg">',
    );
  });

  test('data-href is not rewritten and the real href still is', () => {
    // Regex over serialized HTML matched any attribute ending in href/src and
    // preferred the rightmost one, corrupting data-* and leaving the real link
    // relative. The DOM rewrite keys on the exact attribute name.
    assertResolution(
      '<a href="/real" data-href="/widget">x</a>',
      '<a href="https://example.com/real" data-href="/widget">x</a>',
    );
  });

  test('lone data-src attribute is left untouched', () => {
    assertResolution(
      '<img data-src="/lazy.jpg">',
      '<img data-src="/lazy.jpg">',
    );
  });

  test('single-quoted attribute is resolved', () => {
    assertResolution(
      "<a href='/sq.html'>x</a>",
      '<a href="https://example.com/sq.html">x</a>',
    );
  });

  test('href is resolved even when an earlier attribute value contains >', () => {
    // The old regex stopped at the first '>' and missed the href.
    assertResolution(
      '<a title="a > b" href="/x.html">z</a>',
      '<a title="a &gt; b" href="https://example.com/x.html">z</a>',
    );
  });

  test('srcset relative URLs are resolved, descriptors preserved', () => {
    assertResolution(
      '<img srcset="/a.jpg 1x, /b.jpg 2x" src="/a.jpg">',
      '<img srcset="https://example.com/a.jpg 1x, https://example.com/b.jpg 2x" src="https://example.com/a.jpg">',
    );
  });

  test('srcset retains a separator when the HTML uses form feed', () => {
    assertResolution(
      '<img srcset="/a.png&#12;1x, b.png 2x">',
      '<img srcset="https://example.com/a.png 1x, https://example.com/b.png 2x">',
    );
  });

  test('srcset data URL commas remain inside their candidate', () => {
    assertResolution(
      '<img srcset="data:image/png;base64,AAAA 1x, /fallback.png 2x">',
      '<img srcset="data:image/png;base64,AAAA 1x, https://example.com/fallback.png 2x">',
    );
  });

  test('srcset commas in a root-relative path are not separators', () => {
    assertResolution(
      '<img srcset="/images/a,b.png 1x, /fallback.png 2x">',
      '<img srcset="https://example.com/images/a,b.png 1x, https://example.com/fallback.png 2x">',
    );
  });

  test('srcset preserves empty candidates, spacing, and untouched URLs', () => {
    var html =
      '<img srcset=",  /a.png 1x,, data:image/svg+xml,%3Csvg%3E 2x, https://cdn.example/x.png 3x">';
    assertResolution(
      html,
      '<img srcset=",  https://example.com/a.png 1x,, data:image/svg+xml,%3Csvg%3E 2x, https://cdn.example/x.png 3x">',
    );
  });

  test('srcset preserves encoded commas and parenthesized descriptor text', () => {
    var html =
      '<img srcset="/images/a%2Cb.png type(foo,bar), /fallback.png 2x">';
    assertResolution(
      html,
      '<img srcset="https://example.com/images/a%2Cb.png type(foo,bar), https://example.com/fallback.png 2x">',
    );
  });

  test('source srcset relative URL is resolved', () => {
    assertResolution(
      '<source srcset="/img.jpg">',
      '<source srcset="https://example.com/img.jpg">',
    );
  });

  test('video poster and src are resolved', () => {
    assertResolution(
      '<video poster="/p.png" src="/v.mp4"></video>',
      '<video poster="https://example.com/p.png" src="https://example.com/v.mp4"></video>',
    );
  });

  test('XML-significant characters stay escaped in surrounding markup', () => {
    assertResolution(
      '<p>a &amp; b &lt; c</p><a href="/z">t</a>',
      '<p>a &amp; b &lt; c</p><a href="https://example.com/z">t</a>',
    );
  });

  test('document-relative attributes resolve against the article URL', () => {
    var html =
      '<a href="next.html">next</a>' +
      '<img src="../images/p.png">' +
      '<video poster="?poster=1" src="./v.mp4"></video>' +
      '<audio src="audio.mp3"></audio>' +
      '<iframe src="../../frame.html"></iframe>';
    assertResolution(
      html,
      '<a href="https://example.com/blog/articles/next.html">next</a>' +
        '<img src="https://example.com/blog/images/p.png">' +
        '<video poster="https://example.com/blog/articles/post.html?poster=1" src="https://example.com/blog/articles/v.mp4"></video>' +
        '<audio src="https://example.com/blog/articles/audio.mp3"></audio>' +
        '<iframe src="https://example.com/frame.html"></iframe>',
      'https://example.com/blog/articles/post.html?view=full#top',
    );
  });

  test('fragment-only, protocol-relative, and explicit schemes stay unchanged', () => {
    var html =
      '<a href="#part">part</a>' +
      '<a href="mailto:a@example.com">mail</a>' +
      '<img src="data:image/png;base64,AAAA">' +
      '<img src="//cdn.example.com/p.png">' +
      '<iframe src="https://other.example/frame"></iframe>';
    assertResolution(html, html, 'https://example.com/articles/post.html');
  });

  test('document-relative srcset candidates use the article URL', () => {
    var html =
      '<img srcset="small.png 1x, ../large.png 2x, data:image/png;base64,AAAA 3x">';
    assertResolution(
      html,
      '<img srcset="https://example.com/blog/articles/small.png 1x, https://example.com/blog/large.png 2x, data:image/png;base64,AAAA 3x">',
      'https://example.com/blog/articles/post.html',
    );
  });
});

describe('end-to-end feed generation', () => {
  test('self URLs identify the normalized native files actually published', (t) => {
    var fixture = boundaryFixture(t);
    for (var prefix of ['feeds//nested/./', 'feeds\\nested\\']) {
      var atom = prefix + 'atom%#?.xml';
      var rss = prefix + 'rss%#?.xml';
      // Windows filenames cannot contain '?' even though it is valid on POSIX.
      if (process.platform === 'win32') {
        atom = atom.replace('?', '');
        rss = rss.replace('?', '');
      }
      fixture.generate({atom, rss});
      for (var name of [atom, rss]) {
        var nativeName = path.relative(
          fixture.output,
          path.resolve(fixture.output, name),
        );
        var publicUrl = new URL(
          nativeName.split(path.sep).map(encodeURIComponent).join('/'),
          'https://example.com/',
        ).href;
        var xml = fs.readFileSync(
          path.join(fixture.output, nativeName),
          'utf8',
        );
        var dom = htmlparser2.parseDocument(xml, {xmlMode: true});
        var self = htmlparser2.DomUtils.findOne(
          (node) => node.attribs.rel === 'self',
          dom,
        );
        assert.strictEqual(self.attribs.href, publicUrl);
        assert.strictEqual(
          decodeURIComponent(new URL(publicUrl).pathname.slice(1)),
          nativeName.split(path.sep).join('/'),
        );
      }
    }
  });

  test('uses the index headline for missing or blank HTML titles and ignores SVG titles', (t) => {
    var fixture = boundaryFixture(t);
    for (const [title, expected] of [
      ['', 'Post'],
      ['<title></title>', 'Post'],
      ['<title>\x01\ufffe </title>', 'Post'],
      ['<title> \n\t&nbsp; </title>', 'Post'],
      ['<title>Document title</title>', 'Document title'],
    ]) {
      fs.writeFileSync(
        path.join(fixture.input, 'articles', 'post.html'),
        '<html><head>' +
          title +
          '</head><body>' +
          '<article><svg><title>Accessible icon</title></svg>Body</article>' +
          '</body></html>',
      );
      fixture.generate();
      for (var name of ['atom.xml', 'rss.xml']) {
        var feed = htmlparser2.parseFeed(
          fs.readFileSync(path.join(fixture.output, name), 'utf8'),
        );
        assert.strictEqual(feed.items[0].title, expected);
      }
    }
  });

  test('both feeds preserve textarea text, SVG title markup and CDATA text', (t) => {
    const fixture = boundaryFixture(t);
    const textarea = '<textarea>&lt;b&gt;x&amp;y&lt;/b&gt;</textarea>';
    const title = '<title><span id="desc">Chart</span></title>';
    fs.writeFileSync(
      path.join(fixture.input, 'articles', 'post.html'),
      feedArticle(
        textarea + '<svg>' + title + '<text><![CDATA[1 < 2]]></text></svg>',
      ),
    );
    fixture.generate();
    for (const [name, tag] of [
      ['atom.xml', 'content'],
      ['rss.xml', 'content:encoded'],
    ]) {
      const xml = fs.readFileSync(path.join(fixture.output, name), 'utf8');
      const doc = htmlparser2.parseDocument(xml, {xmlMode: true});
      const content = htmlparser2.DomUtils.getElementsByTagName(tag, doc)[0];
      assert.equal(
        htmlparser2.DomUtils.textContent(content),
        '<p>' + textarea + '<svg>' + title + '<text>1 &lt; 2</text></svg></p>',
      );
    }
  });

  test('feed HTML keeps visible leading blank lines after a second parse', (t) => {
    const fixture = boundaryFixture(t);
    const body = [
      '<pre>\n\n&lt;code&gt; &amp;</pre>',
      '<textarea>\n\n\n&lt;b&gt;</textarea>',
      '<pre>\nSingle</pre>',
      '<pre><!--first-->\nNext</pre>',
      '<pre><b>Prefix</b>\nNext</pre>',
      '<template><pre>\n\nStored</pre></template>',
      '<svg><textarea>\nForeign</textarea></svg>',
    ].join('');
    fs.writeFileSync(
      path.join(fixture.input, 'articles', 'post.html'),
      '<article>' + body + '</article>',
    );
    for (const selector of ['article', 'pre']) {
      fixture.generate({selector});
      for (const [name, tag] of [
        ['atom.xml', 'content'],
        ['rss.xml', 'content:encoded'],
      ]) {
        const xml = fs.readFileSync(path.join(fixture.output, name), 'utf8');
        const doc = htmlparser2.parseDocument(xml, {xmlMode: true});
        const content = htmlparser2.DomUtils.getElementsByTagName(tag, doc)[0];
        const html = htmlparser2.DomUtils.textContent(content);
        if (selector === 'pre') assert.equal(html, '\n&lt;code&gt; &amp;');
        else
          assert.equal(
            parse5.serialize(parse5.parseFragment(html)),
            parse5.serialize(parse5.parseFragment(body)),
            name,
          );
      }
    }
  });

  test('ignores template-local metadata and entries while retaining article markup', (t) => {
    var fixture = boundaryFixture(t);
    var inertMetadata =
      '<template><base href="https://wrong.example/">' +
      '<title>Hidden title</title><meta name="author" content="Hidden author">' +
      '<meta name="description" content="Hidden summary">' +
      '<a data-published-at="2026-06-01" href="draft.html">Draft</a></template>';
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex('articles/post.html')
        .replace('<head>', '<head>' + inertMetadata)
        .replace(
          '<a href="articles/post.html">',
          '<template><a href="missing.html">Hidden</a></template><a href="articles/post.html">',
        ),
    );
    fs.writeFileSync(
      path.join(fixture.input, 'articles', 'post.html'),
      '<html><head>' +
        inertMetadata +
        '</head><body>' +
        '<template><article>Hidden body</article></template>' +
        '<article><a href="next.html">Next</a><template><a href="saved.html">Stored markup</a></template></article>' +
        '</body></html>',
    );
    fixture.generate();
    for (var name of ['atom.xml', 'rss.xml']) {
      var xml = fs.readFileSync(path.join(fixture.output, name), 'utf8');
      var feed = htmlparser2.parseFeed(xml);
      assert.strictEqual(feed.title, 'Site');
      assert.strictEqual(feed.link, 'https://example.com/');
      assert.strictEqual(feed.items.length, 1);
      assert.strictEqual(feed.items[0].title, 'Post');
      assert.ok(!xml.includes('Hidden'));
      var document = htmlparser2.parseDocument(xml, {xmlMode: true});
      var content = htmlparser2.DomUtils.getElementsByTagName(
        name === 'atom.xml' ? 'content' : 'content:encoded',
        document,
      )[0];
      assert.strictEqual(
        htmlparser2.DomUtils.textContent(content),
        '<a href="https://example.com/articles/next.html">Next</a><template><a href="https://example.com/articles/saved.html">Stored markup</a></template>',
      );
      assert.ok(
        xml.includes(
          name === 'atom.xml'
            ? '<name>Author</name>'
            : '<dc:creator>Author</dc:creator>',
        ),
      );
    }
  });

  test('matches article selector case consistently in both feed formats', (t) => {
    var fixture = boundaryFixture(t);
    var expected;
    for (var tag of ['article', 'Article', 'ARTICLE']) {
      fs.writeFileSync(
        path.join(fixture.input, 'articles', 'post.html'),
        feedArticle('full body').replace(/article/g, tag),
      );
      for (var selector of ['article', 'Article', 'ARTICLE']) {
        fixture.generate({selector, buildDate: '2026-01-02T00:00:00Z'});
        var xml = ['atom.xml', 'rss.xml'].map((name) =>
          fs.readFileSync(path.join(fixture.output, name), 'utf8'),
        );
        for (var output of xml) assert.ok(output.includes('full body'));
        if (expected) assert.deepStrictEqual(xml, expected);
        expected = xml;
      }
    }
  });

  test('generates atom.xml and rss.xml from fixtures', (t) => {
    var output = temporaryDirectory(t, 'pugneum-feed-output-');

    generateFeeds({
      outputDirectory: fixturesDir,
      feeds: {
        enabled: true,
        buildDate: '2026-05-02T03:04:05Z',
      },
      writeDirectory: output,
    });

    var atom = fs.readFileSync(path.join(output, 'atom.xml'), 'utf8');
    var rss = fs.readFileSync(path.join(output, 'rss.xml'), 'utf8');

    t.assert.snapshot(atom);
    t.assert.snapshot(rss);
  });

  test('creates contained parents for distinct nested feed paths', (t) => {
    var fixture = boundaryFixture(t);
    fixture.generate({
      atom: 'feeds/atom/site.xml',
      rss: 'feeds/rss/site.xml',
    });

    var atomPath = path.join(fixture.output, 'feeds', 'atom', 'site.xml');
    var rssPath = path.join(fixture.output, 'feeds', 'rss', 'site.xml');
    assert.ok(
      fs.readFileSync(atomPath, 'utf8').includes('feeds/atom/site.xml'),
    );
    assert.ok(fs.readFileSync(rssPath, 'utf8').includes('feeds/rss/site.xml'));
  });

  test('keeps the feed home independent of URL-encoded output names', (t) => {
    var fixture = boundaryFixture(t);
    fixture.generate({
      url: 'https://example.com/blog',
      atom: 'feeds/atom#v.xml',
      rss: 'feeds/rss#v.xml',
    });

    var atom = fs.readFileSync(
      path.join(fixture.output, 'feeds', 'atom#v.xml'),
      'utf8',
    );
    var rss = fs.readFileSync(
      path.join(fixture.output, 'feeds', 'rss#v.xml'),
      'utf8',
    );
    assert.ok(atom.includes('<id>https://example.com/blog/</id>'));
    assert.ok(
      atom.includes(
        '<link href="https://example.com/feeds/atom%23v.xml" rel="self"/>',
      ),
    );
    assert.ok(
      rss.includes('<atom:link href="https://example.com/feeds/rss%23v.xml"'),
    );
  });

  test('orders entries by publication instant and keeps build time exact', (t) => {
    var sandbox = temporaryDirectory(t, 'pugneum-feed-order-');
    var input = path.join(sandbox, 'input');
    var output = path.join(sandbox, 'output');
    fs.mkdirSync(path.join(input, 'articles'), {recursive: true});
    fs.mkdirSync(output);
    fs.writeFileSync(
      path.join(input, 'index.html'),
      '<!DOCTYPE html><html><head><base href="https://example.com/">' +
        '<title>Site</title><meta name="description" content="D">' +
        '<meta name="author" content="A"></head><body>' +
        '<a data-published-at="2026-01-01T00:30:00+01:00" href="articles/older.html">Older</a>' +
        '<a data-published-at="2026-01-01T00:00:00Z" href="articles/newer.html">Newer</a>' +
        '</body></html>',
    );
    fs.writeFileSync(
      path.join(input, 'articles', 'older.html'),
      feedArticle('older').replace(
        '<title>Post</title>',
        '<title>Older</title>',
      ),
    );
    fs.writeFileSync(
      path.join(input, 'articles', 'newer.html'),
      feedArticle('newer').replace(
        '<title>Post</title>',
        '<title>Newer</title>',
      ),
    );

    generateFeeds({
      outputDirectory: input,
      writeDirectory: output,
      feeds: {
        enabled: true,
        buildDate: '2026-02-03T04:05:06Z',
      },
    });
    var atom = fs.readFileSync(path.join(output, 'atom.xml'), 'utf8');
    var rss = fs.readFileSync(path.join(output, 'rss.xml'), 'utf8');
    for (const [xml, marker] of [
      [atom, '<entry>'],
      [rss, '<item>'],
    ]) {
      assert.deepEqual(
        xml
          .split(marker)
          .slice(1)
          .map((item) => item.match(/<title>(.*?)<\/title>/)?.[1]),
        ['Newer', 'Older'],
      );
    }
    assert.ok(
      atom
        .split('<entry>')[0]
        .includes('<updated>2026-01-01T00:00:00.000Z</updated>'),
    );
    assert.ok(
      rss.includes(
        '<lastBuildDate>Tue, 03 Feb 2026 04:05:06 GMT</lastBuildDate>',
      ),
    );
  });

  test('preserves fractional instants across offset, tie and invalid dates', (t) => {
    const f = boundaryFixture(t);
    const dates = [
      ['earlier', '2026-01-01T00:00:00.987234Z'],
      ['later', '2026-01-01T01:00:00.987654+01:00'],
      ['equal', '2026-01-01T00:00:00.9876540Z'],
      ['newest', '2026-01-01T00:00:00.98765400000000000001Z'],
      ['fraction', '2026-01-01T00:00:00.0123456789Z'],
      ['middle', '2026-01-01T00:00:00.050Z'],
      ['boundary', '0000-01-01T00:00:00.000Z'],
      ['invalid', '9999-12-31T23:30:00-01:00'],
    ];
    const rows = dates.map(([title, date]) => {
      fs.writeFileSync(
        path.join(f.input, title + '.html'),
        feedArticle(title).replace(
          '<title>Post</title>',
          '<title>' + title + '</title>',
        ),
      );
      return (
        '<a href="' +
        title +
        '.html" data-published-at="' +
        date +
        '">' +
        title +
        '</a>'
      );
    });
    fs.writeFileSync(
      path.join(f.input, 'index.html'),
      feedIndex('articles/post.html').replace(/<div.*?<\/div>/, rows.join('')),
    );
    const buildDate = '2026-01-02T00:00:00.0000123456789Z';
    f.generate({buildDate});
    const atom = fs.readFileSync(path.join(f.output, 'atom.xml'), 'utf8');
    const rss = fs.readFileSync(path.join(f.output, 'rss.xml'), 'utf8');
    assertValidAtom(atom);
    assertValidRss(rss);
    const [header, ...entries] = atom.split('<entry>');
    const items = rss.split('<item>').slice(1);
    for (const list of [entries, items])
      assert.deepEqual(
        list.map((item) => item.match(/<title>(.*?)<\/title>/)[1]),
        [
          'newest',
          'later',
          'equal',
          'earlier',
          'middle',
          'fraction',
          'boundary',
          'invalid',
        ],
      );
    assert.ok(header.includes('<updated>' + dates[3][1] + '</updated>'));
    assert.deepEqual(
      entries.map((e) => e.match(/<published>(.*?)<\/published>/)[1]),
      [
        dates[3][1],
        '2026-01-01T00:00:00.987654Z',
        dates[2][1],
        dates[0][1],
        dates[5][1],
        dates[4][1],
        dates[6][1],
        buildDate,
      ],
    );
    // Legacy date readers can interpret the year 0000 as 2000.
    // Assert the actual RSS dates before any reader can reinterpret them.
    assert.deepEqual(
      items.map((item) => item.match(/<pubDate>(.*?)<\/pubDate>/)[1]),
      [
        ...Array(6).fill('Thu, 01 Jan 2026 00:00:00 GMT'),
        'Sat, 01 Jan 0000 00:00:00 GMT',
        'Fri, 02 Jan 2026 00:00:00 GMT',
      ],
    );
    fs.writeFileSync(
      path.join(f.input, 'index.html'),
      feedIndex('articles/post.html').replace('2026-01-01', 'invalid'),
    );
    f.generate({buildDate});
    assert.ok(
      fs
        .readFileSync(path.join(f.output, 'atom.xml'), 'utf8')
        .split('<entry>')[0]
        .includes('<updated>' + buildDate + '</updated>'),
    );
  });

  test('captures one build-start instant for both empty formats', (t) => {
    var sandbox = temporaryDirectory(t, 'pugneum-feed-empty-clock-');
    var input = path.join(sandbox, 'input');
    var output = path.join(sandbox, 'output');
    fs.mkdirSync(input);
    fs.mkdirSync(output);
    fs.writeFileSync(
      path.join(input, 'index.html'),
      '<!DOCTYPE html><html><head><base href="https://example.com/">' +
        '<title>Empty Site</title><meta name="description" content="D">' +
        '<meta name="author" content="A"></head><body></body></html>',
    );
    var originalNow = Date.now;
    var expected = Date.parse('2026-07-08T09:10:11.000Z');
    var calls = 0;
    Date.now = function () {
      calls++;
      return expected;
    };
    t.after(() => {
      Date.now = originalNow;
    });

    generateFeeds({
      outputDirectory: input,
      writeDirectory: output,
      feeds: {enabled: true},
    });

    var atom = fs.readFileSync(path.join(output, 'atom.xml'), 'utf8');
    var rss = fs.readFileSync(path.join(output, 'rss.xml'), 'utf8');
    assert.ok(atom.includes('<updated>2026-07-08T09:10:11.000Z</updated>'));
    assert.ok(
      rss.includes(
        '<lastBuildDate>Wed, 08 Jul 2026 09:10:11 GMT</lastBuildDate>',
      ),
    );
    assert.strictEqual(calls, 1);
  });
});

test('a standalone RSS failure leaves the completed Atom file in place', (t) => {
  const fixture = boundaryFixture(t);
  fs.writeFileSync(path.join(fixture.output, 'rss.xml'), 'old rss');
  const didFail = failPublicationRename(t, 'rss.xml');
  assertFeedWriteFailed(() => fixture.generate(), 'rss.xml');
  assert.ok(didFail());
  assertValidAtom(
    fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8'),
  );
  assert.equal(
    fs.readFileSync(path.join(fixture.output, 'rss.xml'), 'utf8'),
    'old rss',
  );
  assert.deepEqual(fs.readdirSync(fixture.output).sort(), [
    'atom.xml',
    'rss.xml',
  ]);
});

describe('feed generation work bounds', () => {
  test('resolves an extensionless physical fallback once for all fragments', (t) => {
    const fixture = boundaryFixture(t);
    const lstat = fs.lstatSync;
    let misses = 0;
    t.mock.method(fs, 'lstatSync', function (filename) {
      if (path.basename(filename) === 'post') misses++;
      return Reflect.apply(lstat, this, arguments);
    });
    const counts = [];
    for (const count of [8, 16]) {
      const links = Array.from(
        {length: count},
        (_, i) =>
          `<a data-published-at="2026-01-01" href="articles/post#item${i}">Post</a>`,
      ).join('');
      fs.writeFileSync(
        path.join(fixture.input, 'index.html'),
        feedIndex('articles/post#first').replace('</body>', links + '</body>'),
      );
      misses = 0;
      fixture.generate(undefined, true);
      counts.push(misses);
      const atom = fs.readFileSync(
        path.join(fixture.output, 'atom.xml'),
        'utf8',
      );
      assert.equal((atom.match(/<entry>/g) || []).length, count + 1);
      assert.match(atom, new RegExp('articles/post#item' + (count - 1)));
    }
    assert.ok(counts[0] > 0);
    assert.equal(counts[1], counts[0]);
  });

  test('shares fragment content while preserving entry IDs and query/base distinctions', (t) => {
    var fixture = boundaryFixture(t);
    const parse = t.mock.method(parse5.Parser, 'parse');
    var hrefs = [
      'articles/post.html?first#one',
      'articles/post.html?first#two',
      'articles/post.html?second#one',
      'articles/other.html?first#one',
    ];
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex(hrefs[0]).replace(
        '</body>',
        hrefs
          .slice(1)
          .map(
            (href) =>
              '<a data-published-at="2026-01-01" href="' + href + '">Post</a>',
          )
          .join('') + '</body>',
      ),
    );
    var body =
      '<html><head><title>Post</title></head><body><article>' +
      '<img src="image.png"><a href="?next">Next</a><a href="#local">Local</a>' +
      '</article></body></html>';
    for (var base of ['', '<base href="../assets/">']) {
      for (var name of ['post.html', 'other.html'])
        fs.writeFileSync(
          path.join(fixture.input, 'articles', name),
          body.replace('<head>', '<head>' + base),
        );
      parse.mock.resetCalls();
      fixture.generate({buildDate: '2026-01-02T00:00:00Z'});
      assert.strictEqual(
        parse.mock.callCount(),
        4,
        'index plus three path/query content identities',
      );
      for (var format of ['atom', 'rss']) {
        var xml = fs.readFileSync(
          path.join(fixture.output, format + '.xml'),
          'utf8',
        );
        var feed =
          format === 'atom' ? assertValidAtom(xml) : assertValidRss(xml);
        assert.deepStrictEqual(
          feed.items.map((item) => item.id),
          hrefs.map((href) => 'https://example.com/' + href),
        );
        var dom = htmlparser2.parseDocument(xml, {xmlMode: true});
        var contents = htmlparser2.DomUtils.getElementsByTagName(
          format === 'atom' ? 'content' : 'content:encoded',
          dom,
        ).map(htmlparser2.DomUtils.textContent);
        var image = base
          ? 'https://example.com/assets/image.png'
          : 'https://example.com/articles/image.png';
        assert.deepStrictEqual(
          contents,
          hrefs.map((href) => {
            var queryBase = base
              ? 'https://example.com/assets/'
              : 'https://example.com/' + href.split('?')[0];
            return (
              '<img src="' +
              image +
              '"><a href="' +
              queryBase +
              '?next">Next</a><a href="#local">Local</a>'
            );
          }),
        );
      }
    }
  });

  test('parses the index and each selected article only once', (t) => {
    var fixture = boundaryFixture(t);
    const parse = t.mock.method(parse5.Parser, 'parse');

    fixture.generate();

    assert.strictEqual(parse.mock.callCount(), 2);
  });

  test('creates and stages Atom and RSS chunk iterators sequentially', (t) => {
    var fixture = boundaryFixture(t);
    const events = [];
    const models = [];
    for (const [name, format] of [
      ['atom', generateAtom],
      ['rss', generateRss],
    ]) {
      const original = format.chunks;
      t.mock.method(format, 'chunks', (feed) => {
        models.push(feed);
        events.push(name + ':create');
        const chunks = original(feed);
        return {
          *[Symbol.iterator]() {
            events.push(name + ':start');
            yield* chunks;
            events.push(name + ':end');
          },
        };
      });
    }
    fixture.generate();
    assert.strictEqual(models[0], models[1]);
    assert.ok(Number.isFinite(models[0].updatedEpoch));
    assert.deepStrictEqual(events, [
      'atom:create',
      'rss:create',
      'atom:start',
      'atom:end',
      'rss:start',
      'rss:end',
    ]);
  });

  test('rejects oversized input before reading the index body', (t) => {
    var fixture = boundaryFixture(t);
    var indexSize = fs.statSync(path.join(fixture.input, 'index.html')).size;
    const read = t.mock.method(fs, 'readSync');

    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: fixture.input,
          writeDirectory: fixture.output,
          feeds: {enabled: true},
          compilationLimits: {sourceBytes: indexSize - 1},
        }),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'sourceBytes' &&
        failure.attempted === indexSize &&
        failure.limit === indexSize - 1,
    );
    assert.strictEqual(read.mock.callCount(), 0);
    assertNoGeneratedFeeds(fixture);
  });

  test('bounds entry discovery before reading article pages', (t) => {
    var fixture = boundaryFixture(t);
    const open = t.mock.method(fs, 'openSync');

    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: fixture.input,
          writeDirectory: fixture.output,
          feeds: {enabled: true},
          compilationLimits: {feedEntries: 0},
        }),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'feedEntries' &&
        failure.attempted === 1 &&
        failure.limit === 0,
    );
    const opened = open.mock.calls.map((call) =>
      path.basename(call.arguments[0]),
    );
    assert.ok(opened.includes('index.html'));
    assert.ok(!opened.includes('post.html'));
    assertNoGeneratedFeeds(fixture);
  });

  test('bounds cumulative serialized bytes during individual writes', (t) => {
    var fixture = boundaryFixture(t);

    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: fixture.input,
          writeDirectory: fixture.output,
          feeds: {enabled: true},
          compilationLimits: {outputBytes: 0},
        }),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'outputBytes' &&
        failure.attempted > 0 &&
        failure.limit === 0,
    );
    assertNoGeneratedFeeds(fixture);
    assert.deepStrictEqual(fs.readdirSync(fixture.output), []);
  });

  test('counts UTF-8 bytes across the Atom and RSS writes', (t) => {
    const fixture = boundaryFixture(t);
    const {input, output, outside} = fixture;
    fs.writeFileSync(
      path.join(input, 'articles', 'post.html'),
      feedArticle('Café 🌱'),
    );
    const feeds = {enabled: true, buildDate: '2026-01-02T00:00:00Z'};
    const generate = (writeDirectory, outputBytes) =>
      generateFeeds({
        outputDirectory: input,
        writeDirectory,
        feeds,
        compilationLimits: {outputBytes},
      });
    fixture.generate(feeds);
    const size =
      fs.statSync(path.join(output, 'atom.xml')).size +
      fs.statSync(path.join(output, 'rss.xml')).size;
    generate(output, size);
    assert.throws(() => generate(outside, size - 1), {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      resource: 'outputBytes',
      attempted: size,
      limit: size - 1,
    });
    assert.deepStrictEqual(fs.readdirSync(outside), ['atom.xml']);
  });

  test('reuses an exact article href without reparsing the document', (t) => {
    var fixture = boundaryFixture(t);
    var indexPath = path.join(fixture.input, 'index.html');
    var index = fs.readFileSync(indexPath, 'utf8');
    fs.writeFileSync(
      indexPath,
      index.replace(
        '</body>',
        '<div data-published-at="2026-01-02"><a href="articles/post.html">Post again</a></div></body>',
      ),
    );
    const parse = t.mock.method(parse5.Parser, 'parse');

    fixture.generate();

    assert.strictEqual(
      parse.mock.callCount(),
      2,
      'one index parse and one article parse',
    );
    var atom = fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8');
    var rss = fs.readFileSync(path.join(fixture.output, 'rss.xml'), 'utf8');
    for (var feed of [assertValidAtom(atom), assertValidRss(rss)]) {
      assert.deepStrictEqual(
        feed.items.map((item) => [item.id, item.pubDate.toISOString()]),
        [
          [
            'https://example.com/articles/post.html',
            '2026-01-02T00:00:00.000Z',
          ],
          [
            'https://example.com/articles/post.html',
            '2026-01-01T00:00:00.000Z',
          ],
        ],
      );
    }
  });
});

describe('config overrides', () => {
  test('json config overrides html-extracted values', (t) => {
    var output = temporaryDirectory(t, 'pugneum-feed-output-');

    generateFeeds({
      outputDirectory: fixturesDir,
      feeds: {
        enabled: true,
        url: 'https://override.com/',
        title: 'Override Title',
        author: 'Override Author',
        description: 'Override Description',
      },
      writeDirectory: output,
    });

    var atom = fs.readFileSync(path.join(output, 'atom.xml'), 'utf8');
    assert.match(atom, /https:\/\/override\.com\//);
    assert.ok(atom.includes('Override Title'));
    assert.ok(atom.includes('Override Author'));
    assert.ok(atom.includes('Override Description'));
  });
});

describe('required feed metadata', () => {
  test('rejects an explicitly blank feed title before output setup', (t) => {
    var fixture = boundaryFixture(t);

    assert.throws(
      () => fixture.generate({title: '   '}),
      (error) => error.code === 'PUGNEUM:FEED_MISSING_TITLE',
    );
    assertNoGeneratedFeeds(fixture);
  });

  test('rejects an entry when article and link titles are blank', (t) => {
    var fixture = boundaryFixture(t);
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex('articles/post.html').replace('>Post</a>', '>   </a>'),
    );
    fs.writeFileSync(
      path.join(fixture.input, 'articles', 'post.html'),
      feedArticle('inside content').replace(
        '<title>Post</title>',
        '<title>   </title>',
      ),
    );

    assert.throws(
      () => fixture.generate(),
      (error) => error.code === 'PUGNEUM:FEED_MISSING_ENTRY_TITLE',
    );
    assertNoGeneratedFeeds(fixture);
  });

  test('uses an article author when the feed has no author', (t) => {
    var fixture = boundaryFixture(t);
    var indexPath = path.join(fixture.input, 'index.html');
    fs.writeFileSync(
      indexPath,
      fs
        .readFileSync(indexPath, 'utf8')
        .replace('<meta name="author" content="Author">', ''),
    );

    fixture.generate();

    var atom = fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8');
    var header = atom.slice(0, atom.indexOf('  <entry>'));
    assert.ok(!header.includes('<author>'));
    assert.ok(atom.includes('<name>Author</name>'));
  });

  test('uses the feed author when an article has no author', (t) => {
    var fixture = boundaryFixture(t);
    var articlePath = path.join(fixture.input, 'articles', 'post.html');
    fs.writeFileSync(
      articlePath,
      fs
        .readFileSync(articlePath, 'utf8')
        .replace('<meta name="author" content="Author">', ''),
    );

    fixture.generate();

    var atom = fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8');
    assert.strictEqual((atom.match(/<name>Author<\/name>/g) || []).length, 2);
  });

  test('rejects an Atom entry when neither author source exists', (t) => {
    var fixture = boundaryFixture(t);
    var indexPath = path.join(fixture.input, 'index.html');
    var articlePath = path.join(fixture.input, 'articles', 'post.html');
    fs.writeFileSync(
      indexPath,
      fs
        .readFileSync(indexPath, 'utf8')
        .replace('<meta name="author" content="Author">', ''),
    );
    fs.writeFileSync(
      articlePath,
      fs
        .readFileSync(articlePath, 'utf8')
        .replace('<meta name="author" content="Author">', ''),
    );

    assert.throws(
      () => fixture.generate(),
      (error) => error.code === 'PUGNEUM:FEED_MISSING_AUTHOR',
    );
    assertNoGeneratedFeeds(fixture);
  });
});

describe('end-to-end URL resolution', () => {
  test('article content keeps its original URL semantics in the feed', (t) => {
    var dir = temporaryDirectory(t, 'pugneum-feed-urls-');
    fs.mkdirSync(path.join(dir, 'articles'), {recursive: true});
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!DOCTYPE html><html lang="en"><head>' +
        '<base href="https://example.com/">' +
        '<title>Site</title>' +
        '<meta name="description" content="d">' +
        '<meta name="author" content="A">' +
        '</head><body>' +
        '<li data-published-at="2026-01-01"><a href="articles/post.html">Post</a></li>' +
        '</body></html>',
    );
    fs.writeFileSync(
      path.join(dir, 'articles', 'post.html'),
      '<!DOCTYPE html><html><head><title>Post</title>' +
        '<meta name="description" content="s"></head><body><article>' +
        '<a href="/other.html">root</a>' +
        '<a href="next.html">relative</a>' +
        '<a href="?print=1">query</a>' +
        '<a href="#local">fragment</a>' +
        '<a href="mailto:a@example.com">mail</a>' +
        '<img src="hero.png" srcset="small.png 1x, ../large.png 2x">' +
        '<video poster="poster.png" src="/video.mp4"></video>' +
        '<audio src="audio.mp3"></audio>' +
        '<iframe src="../frame.html"></iframe>' +
        '<a data-href="/keep">keep</a>' +
        '</article></body></html>',
    );

    generateFeeds({
      outputDirectory: dir,
      feeds: {enabled: true},
      writeDirectory: dir,
    });
    var atom = fs.readFileSync(path.join(dir, 'atom.xml'), 'utf8');
    // Root-relative href/src/srcset are absolutized...
    assert.ok(atom.includes('https://example.com/other.html'));
    assert.ok(atom.includes('https://example.com/articles/next.html'));
    assert.ok(atom.includes('https://example.com/articles/post.html?print=1'));
    assert.ok(atom.includes('href=&quot;#local&quot;'));
    assert.ok(atom.includes('href=&quot;mailto:a@example.com&quot;'));
    assert.ok(atom.includes('https://example.com/articles/hero.png'));
    assert.ok(atom.includes('https://example.com/articles/small.png 1x'));
    assert.ok(atom.includes('https://example.com/large.png 2x'));
    assert.ok(atom.includes('https://example.com/articles/poster.png'));
    assert.ok(atom.includes('https://example.com/video.mp4'));
    assert.ok(atom.includes('https://example.com/articles/audio.mp3'));
    assert.ok(atom.includes('https://example.com/frame.html'));
    // ...but data-href is left exactly as authored.
    assert.ok(atom.includes('data-href=&quot;/keep&quot;'));
  });
});

describe('article URL to filesystem mapping', () => {
  test('decodes only the path for lookup and preserves query and fragment', (t) => {
    var fixture = boundaryFixture(t);
    fs.unlinkSync(path.join(fixture.input, 'articles', 'post.html'));
    fs.writeFileSync(
      path.join(fixture.input, 'articles', 'my post.html'),
      feedArticle('decoded filename sentinel'),
    );
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex('articles/my%20post.html?view=full#top').replace(
        'https://example.com/',
        '/blog/',
      ),
    );

    generateFeeds({
      outputDirectory: fixture.input,
      writeDirectory: fixture.output,
      siteUrl: 'https://example.com/blog/',
    });

    var atom = fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8');
    var rss = fs.readFileSync(path.join(fixture.output, 'rss.xml'), 'utf8');
    var publicUrl =
      'https://example.com/blog/articles/my%20post.html?view=full#top';
    assert.match(atom, /decoded filename sentinel/);
    assert.ok(
      atom.includes('<link href="' + publicUrl + '" rel="alternate"/>'),
    );
    assert.ok(
      rss.includes('<guid isPermaLink="true">' + publicUrl + '</guid>'),
    );
  });

  test('accepts an absolute same-origin article URL', (t) => {
    var fixture = boundaryFixture(t);
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex('https://example.com/articles/post.html'),
    );

    fixture.generate();

    var atom = fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8');
    assert.match(atom, /inside content/);
    assert.ok(
      atom.includes(
        '<link href="https://example.com/articles/post.html" rel="alternate"/>',
      ),
    );
  });

  [
    ['an external origin', 'https://other.example/articles/post.html'],
    ['an explicit scheme without an authority', 'https:articles/post.html'],
    ['a padded scheme without an authority', ' https:articles/post.html '],
    [
      'a line break in a scheme without an authority',
      'htt\nps:articles/post.html',
    ],
    ['an unsupported scheme', 'mailto:author@example.com'],
    ['malformed percent encoding', 'articles/post%ZZ.html'],
  ].forEach(([label, href]) => {
    test('rejects ' + label + ' with an article-URL error', (t) => {
      var fixture = boundaryFixture(t);
      fs.writeFileSync(path.join(fixture.input, 'index.html'), feedIndex(href));

      assert.throws(
        () => fixture.generate(),
        (error) => {
          assert.strictEqual(error.code, 'PUGNEUM:FEED_INVALID_ARTICLE_URL');
          return true;
        },
      );
      assertNoGeneratedFeeds(fixture);
    });
  });

  [
    ['a raw relative backslash', 'articles\\post.html'],
    [
      'a raw backslash after an absolute authority',
      'https://example.com\\articles/post.html',
    ],
    [
      'a raw backslash after a protocol-relative authority',
      '//example.com\\articles/post.html',
    ],
    ['an encoded forward slash', 'articles%2fpost.html'],
    ...(path.sep === '\\'
      ? [['an encoded backslash', 'articles%5cpost.html']]
      : []),
  ].forEach(([label, href]) => {
    test('rejects ' + label + ' before filesystem lookup', (t) => {
      var fixture = boundaryFixture(t);
      fs.writeFileSync(path.join(fixture.input, 'index.html'), feedIndex(href));

      assertFeedTraversal(() => fixture.generate());
      assertNoGeneratedFeeds(fixture);
    });
  });

  test('raw backslashes in query and fragment text do not name article files', (t) => {
    const fixture = boundaryFixture(t);
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex('https://example.com/articles/post.html?q=a\\b#c\\d'),
    );
    fixture.generate();
    assertValidAtom(
      fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8'),
    );
  });
});

describe('option validation', () => {
  test('rejects a feed that replaces its index, including disabled configurations', () => {
    for (const enabled of [false, true])
      for (const role of ['atom', 'rss'])
        assertInvalidOptions(
          {
            outputDirectory: unreadableRoot,
            feeds: {
              enabled,
              index: 'news/index.html',
              [role]: 'unused/../news/index.html',
            },
          },
          'feeds.' + role,
        );
    assert.equal(fs.existsSync(unreadableRoot), false);
  });

  test('equivalent directory spellings reject index collisions before input IO', () => {
    const relative = path.relative(process.cwd(), unreadableRoot);
    for (const writeDirectory of [
      unreadableRoot + '/',
      unreadableRoot + '/./',
      relative,
    ])
      for (const enabled of [false, true])
        assertInvalidOptions(
          {
            outputDirectory: unreadableRoot,
            writeDirectory,
            feeds: {enabled, atom: 'index.html'},
          },
          'feeds.atom',
        );
  });

  test('absolute and relative working-directory ascents share pure feed preflight', () => {
    const relative = '../missing-pugneum-' + crypto.randomUUID();
    const explicit = process.cwd() + path.sep + './' + relative;
    for (const [outputDirectory, writeDirectory] of [
      [relative, explicit],
      [explicit, relative],
    ])
      for (const enabled of [false, true])
        assertInvalidOptions(
          {
            outputDirectory,
            writeDirectory,
            feeds: {enabled, atom: 'index.html'},
          },
          'feeds.atom',
        );
  });

  test('feed preflight keeps a symlink before a parent component', (t) => {
    if (path.sep !== '/') return t.skip('native POSIX routes');
    const fixture = boundaryFixture(t);
    fs.mkdirSync(path.join(fixture.outside, 'deep'));
    fs.mkdirSync(path.join(fixture.outside, 'input'));
    const alias = path.join(path.dirname(fixture.input), 'alias');
    if (!makeSymlinkOrSkip(t, path.join(fixture.outside, 'deep'), alias, 'dir'))
      return;
    generateFeeds({
      outputDirectory: fixture.input,
      writeDirectory: alias + '/../input',
      feeds: {atom: 'index.html'},
    });
    assertValidAtom(
      fs.readFileSync(path.join(fixture.outside, 'input/index.html'), 'utf8'),
    );
    assert.match(
      fs.readFileSync(path.join(fixture.input, 'index.html'), 'utf8'),
      /<!DOCTYPE html>/,
    );
  });

  test('protects selected article files and directory indexes in overlapping write roots', (t) => {
    const fixture = boundaryFixture(t);
    const articles = path.join(fixture.input, 'articles');
    const alias = path.join(fixture.outside, 'articles');
    if (!makeSymlinkOrSkip(t, articles, alias, 'dir')) return;
    fs.mkdirSync(path.join(articles, 'section'));
    fs.writeFileSync(
      path.join(articles, 'section/index.html'),
      feedArticle('section'),
    );
    for (const [href, name] of [
      ['articles/post.html', 'post.html'],
      ['articles/post?view=full#post', 'post.html'],
      ['articles/section', 'section/index.html'],
    ]) {
      fs.writeFileSync(path.join(fixture.input, 'index.html'), feedIndex(href));
      const original = fs.readFileSync(path.join(articles, name));
      for (const [directory, destination] of [
        [fixture.input, 'unused/../articles/' + name],
        [alias, name],
      ]) {
        for (const role of ['atom', 'rss']) {
          const other = role === 'atom' ? 'rss' : 'atom';
          assertInvalidOptions(
            {
              outputDirectory: fixture.input,
              writeDirectory: directory,
              extensionless: true,
              feeds: {[role]: destination, [other]: 'new/other.xml'},
            },
            'feeds.' + role,
          );
          assert.deepEqual(
            fs.readFileSync(path.join(articles, name)),
            original,
          );
          assert.equal(fs.existsSync(path.join(directory, 'new')), false);
        }
      }
      fixture.generate({atom: 'articles/' + name}, true);
      assertValidAtom(
        fs.readFileSync(path.join(fixture.output, 'articles', name), 'utf8'),
      );
    }
  });

  test('outputs cannot shadow a selected extensionless article with an earlier candidate', (t) => {
    const fixture = boundaryFixture(t);
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex('articles/post'),
    );
    const article = path.join(fixture.input, 'articles/post.html');
    const original = fs.readFileSync(article);
    for (const role of ['atom', 'rss'])
      for (const name of ['post', 'post/index.html']) {
        const config = {
          extensionless: true,
          feeds: {[role]: name},
          outputDirectory: fixture.input,
        };
        assertInvalidOptions(
          {...config, writeDirectory: path.dirname(article)},
          'feeds.' + role,
        );
        assert.deepEqual(fs.readFileSync(article), original);
        assert.equal(
          fs.existsSync(path.join(path.dirname(article), 'post')),
          false,
        );
        generateFeeds({...config, writeDirectory: fixture.output});
        fs.rmSync(path.join(fixture.output, 'post'), {recursive: true});
      }
    for (let attempt = 0; attempt < 2; attempt++)
      generateFeeds({outputDirectory: fixture.input, extensionless: true});
    assertValidAtom(
      fs.readFileSync(path.join(fixture.input, 'atom.xml'), 'utf8'),
    );
  });

  for (const [label, alternate, index] of [
    ['case', 'CAFÉ', 'INDEX.HTML'],
    ['normalization', 'cafe\u0301', 'index.html'],
  ])
    test(
      'prospective article candidates use the volume’s ' +
        label +
        ' equivalence',
      (t) => {
        const fixture = boundaryFixture(t);
        const articles = path.join(fixture.input, 'articles');
        fs.writeFileSync(
          path.join(articles, 'café.html'),
          feedArticle('Article contents'),
        );
        fs.writeFileSync(
          path.join(fixture.input, 'index.html'),
          feedIndex('articles/caf%C3%A9'),
        );
        const config = {
          outputDirectory: fixture.input,
          writeDirectory: articles,
          extensionless: true,
        };
        if (!fs.existsSync(path.join(articles, alternate + '.html'))) {
          // Distinct names on the actual volume remain legal.
          generateFeeds({...config, feeds: {atom: alternate}});
          fs.unlinkSync(path.join(articles, alternate));
          // Simulate this equivalence only when the native volume lacks it.
          const stat = fs.statSync;
          t.mock.method(fs, 'statSync', (name, options) => {
            if (
              typeof name === 'string' &&
              name.includes('.names.pugneum-stage-')
            )
              name = name
                .replace('café', alternate)
                .replace('index.html', index);
            return stat(name, options);
          });
        }
        for (const atom of [alternate, alternate + '/' + index])
          assertInvalidOptions({...config, feeds: {atom}}, 'feeds.atom');
        assert.equal(fs.existsSync(path.join(articles, alternate)), false);
        assert.ok(
          !fs
            .readdirSync(articles)
            .some((name) => name.startsWith('.names.pugneum-stage-')),
        );
      },
    );

  test('feed pairs allocate both parent directories before installing leaves in order', async (t) => {
    const long = 'LongFolderName';
    const short = 'LONGFO~1';
    for (const [atom, rss, valid] of [
      [long, short + '/rss.xml', true],
      [short, long + '/rss.xml', false],
      [short + '/atom.xml', long, true],
      [long + '/atom.xml', short, false],
      [short, long, true],
      [long, short, false],
    ]) {
      await t.test(atom + ' and ' + rss, (t) => {
        const fixture = boundaryFixture(t);
        const options = {
          outputDirectory: fixture.input,
          writeDirectory: fixture.output,
          feeds: {atom, rss},
        };
        function verifyPair(writeDirectory) {
          generateFeeds({...options, writeDirectory});
          assertValidAtom(
            fs.readFileSync(path.join(writeDirectory, atom), 'utf8'),
          );
          assertValidRss(
            fs.readFileSync(path.join(writeDirectory, rss), 'utf8'),
          );
        }
        // Native positive control on volumes that leave these names distinct.
        fs.mkdirSync(path.join(fixture.outside, long));
        if (!fs.existsSync(path.join(fixture.outside, short)))
          verifyPair(path.join(fixture.outside, 'native'));
        require('../../filesystem/test/fixtures/stored-aliases')(
          t,
          new Map([[short, long]]),
        );
        if (!valid) {
          assertInvalidOptions(options, 'feeds.atom and feeds.rss');
          assert.deepEqual(fs.readdirSync(fixture.output), []);
          return;
        }
        verifyPair(fixture.output);
        if ([atom, rss].some((name) => path.dirname(name) === short)) {
          const occupied = path.join(fixture.outside, 'preexisting');
          fs.mkdirSync(path.join(occupied, short), {recursive: true});
          const marker = path.join(occupied, short, 'keep');
          fs.writeFileSync(marker, 'prior file');
          verifyPair(occupied);
          assert.equal(fs.readFileSync(marker, 'utf8'), 'prior file');
        }
      });
    }
  });

  test('a native short name for a prospective feed file or parent cannot shadow an article', (t) => {
    const fixture = boundaryFixture(t);
    const short = 'LONGFO~2';
    const long = 'LongFolderName';
    const occupied = path.join(fixture.input, 'LONGFO~1');
    fs.writeFileSync(occupied, 'Keep occupied alias');
    const article = path.join(fixture.input, short + '.html');
    fs.writeFileSync(article, feedArticle('Original article'));
    fs.writeFileSync(path.join(fixture.input, 'index.html'), feedIndex(short));
    const stat = fs.statSync;
    // In this volume model the actual parent has ~1 occupied. An empty
    // private directory would assign ~1, while the real parent must assign ~2.
    t.mock.method(fs, 'statSync', (name, ...args) => {
      if (typeof name === 'string') {
        const parts = name.split(path.sep);
        const index = parts.indexOf(short);
        if (
          index !== -1 &&
          fs.existsSync(
            path.join(parts.slice(0, index).join(path.sep), 'LONGFO~1'),
          )
        ) {
          parts[index] = long;
          name = parts.join(path.sep);
        }
      }
      return stat(name, ...args);
    });
    for (const atom of [long, long + '/index.html']) {
      assertInvalidOptions(
        {outputDirectory: fixture.input, extensionless: true, feeds: {atom}},
        'feeds.atom',
      );
      assert.equal(fs.existsSync(path.join(fixture.input, long)), false);
      assert.equal(fs.existsSync(path.join(fixture.input, 'rss.xml')), false);
    }
    assert.equal(fs.readFileSync(occupied, 'utf8'), 'Keep occupied alias');
    assert.match(fs.readFileSync(article, 'utf8'), /Original article/);
  });

  test('both feed parents participate in native short-name allocation', (t) => {
    const fixture = boundaryFixture(t);
    const article = path.join(fixture.input, 'LONGFO~2.html');
    fs.writeFileSync(article, feedArticle('Original article'));
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex('LONGFO~2'),
    );
    const first = path.join(fixture.input, 'LongFolderAtom');
    const second = path.join(fixture.input, 'LongFolderRss');
    const stat = fs.statSync;
    // Simulate ~2 being allocated to the second new directory only while
    // both output parents coexist in the actual directory.
    t.mock.method(fs, 'statSync', (name, ...args) => {
      const short = path.join(fixture.input, 'LONGFO~2');
      if (
        typeof name === 'string' &&
        (name === short || name.startsWith(short + path.sep)) &&
        fs.existsSync(first) &&
        fs.existsSync(second)
      )
        name = second + name.slice(short.length);
      return stat(name, ...args);
    });
    assertInvalidOptions(
      {
        outputDirectory: fixture.input,
        extensionless: true,
        feeds: {
          atom: 'LongFolderAtom/index.html',
          rss: 'LongFolderRss/index.html',
        },
      },
      'feeds.rss',
    );
    assert.equal(fs.existsSync(first), false);
    assert.equal(fs.existsSync(second), false);
    assert.match(fs.readFileSync(article, 'utf8'), /Original article/);
  });

  test('protects an input named through a case-folding filesystem lookup', (t) => {
    const fixture = boundaryFixture(t);
    const articles = path.join(fixture.input, 'articles');
    const input = path.join(articles, 'post.html');
    const alias = path.join(articles, 'POST.HTML');
    // Exercise a case-insensitive result even on a case-sensitive CI volume.
    if (!fs.existsSync(alias)) {
      const lstat = fs.lstatSync;
      t.mock.method(fs, 'lstatSync', (name, options) =>
        lstat(name === alias ? input : name, options),
      );
    }
    const original = fs.readFileSync(input);
    assertInvalidOptions(
      {
        outputDirectory: fixture.input,
        writeDirectory: articles,
        feeds: {atom: 'POST.HTML'},
      },
      'feeds.atom',
    );
    assert.deepEqual(fs.readFileSync(input), original);
  });

  test('replacing an independent feed hard link keeps the selected HTML entry', (t) => {
    const fixture = boundaryFixture(t);
    const articles = path.join(fixture.input, 'articles');
    const input = path.join(articles, 'post.html');
    const original = fs.readFileSync(input);
    for (const directory of [articles, fixture.output]) {
      const output = path.join(directory, 'linked.xml');
      fs.linkSync(input, output);
      generateFeeds({
        outputDirectory: fixture.input,
        writeDirectory: directory,
        feeds: {atom: 'linked.xml'},
      });
      assert.deepEqual(fs.readFileSync(input), original);
      assertValidAtom(fs.readFileSync(output, 'utf8'));
    }
  });

  test('prospective Atom and RSS filenames cannot share a file or use it as a parent on the output volume', (t) => {
    const fixture = boundaryFixture(t);
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (name, ...args) => {
      // Only the private filename probe simulates a case-insensitive volume.
      if (typeof name === 'string' && name.includes('.names.pugneum-stage-'))
        name = name.replace(/([/\\])FEED(?=$|[/\\])/, '$1feed');
      return stat(name, ...args);
    });
    for (const rss of ['FEED', 'FEED/rss.xml']) {
      assertInvalidOptions(
        {
          outputDirectory: fixture.input,
          writeDirectory: fixture.output,
          feeds: {atom: 'feed', rss},
        },
        'feeds.atom and feeds.rss',
      );
      assert.deepEqual(fs.readdirSync(fixture.output), []);
    }
  });

  test('a case-sensitive Windows directory keeps its distinct article and feed entries', (t) => {
    const fixture = boundaryFixture(t);
    const upper = path.join(fixture.input, 'articles', 'POST.HTML');
    if (fs.existsSync(upper))
      return t.skip('requires distinct native case spellings');
    fs.writeFileSync(upper, feedArticle('second article'));
    const indexPath = path.join(fixture.input, 'index.html');
    fs.writeFileSync(
      indexPath,
      feedIndex('articles/post.html').replace(
        '</body>',
        '<a data-published-at="2025-01-01" href="articles/POST.HTML">Second</a></body>',
      ),
    );
    // Exercise Win32 platform branches on a case-sensitive test volume.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', {...platform, value: 'win32'});
      fixture.generate();
      for (const name of ['atom.xml', 'rss.xml']) {
        const xml = fs.readFileSync(path.join(fixture.output, name), 'utf8');
        assert.match(xml, /inside content/);
        assert.match(xml, /second article/);
      }
      fixture.generate({atom: 'feed.xml', rss: 'FEED.XML'});
      assertValidAtom(
        fs.readFileSync(path.join(fixture.output, 'feed.xml'), 'utf8'),
      );
      assertValidRss(
        fs.readFileSync(path.join(fixture.output, 'FEED.XML'), 'utf8'),
      );
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  test('differently cased hard-link entries remain independent on a case-sensitive volume', (t) => {
    const fixture = boundaryFixture(t);
    const articles = path.join(fixture.input, 'articles');
    const input = path.join(articles, 'post.html');
    const alternate = path.join(articles, 'POST.HTML');
    if (fs.existsSync(alternate))
      return t.skip('requires distinct directory entries');
    const original = fs.readFileSync(input);
    fs.linkSync(input, alternate);
    generateFeeds({
      outputDirectory: fixture.input,
      writeDirectory: articles,
      feeds: {atom: 'POST.HTML'},
    });
    assert.deepEqual(fs.readFileSync(input), original);
    assertValidAtom(fs.readFileSync(alternate, 'utf8'));
  });

  test('selectors begin with an HTML tag-opening ASCII letter', (t) => {
    for (const enabled of [false, true])
      for (const selector of ['3section', '_article'])
        assertInvalidOptions(
          {outputDirectory: unreadableRoot, feeds: {enabled, selector}},
          'feeds.selector',
        );
    const fixture = boundaryFixture(t);
    for (const selector of ['My-Article', 'My-Article-', 'x:article:', 'x_']) {
      const tag = selector.toUpperCase();
      fs.writeFileSync(
        path.join(fixture.input, 'articles/post.html'),
        '<' + tag + '>Selected custom element</' + tag + '>',
      );
      fixture.generate({selector});
      for (const name of ['atom.xml', 'rss.xml'])
        assert.match(
          fs.readFileSync(path.join(fixture.output, name), 'utf8'),
          /Selected custom element/,
          selector,
        );
    }
  });

  test('exclusive feed writes refuse existing files', (t) => {
    assertInvalidOptions(
      {outputDirectory: 'unused', exclusive: 1, feeds: {enabled: false}},
      'exclusive',
    );
    const fixture = boundaryFixture(t);
    const options = {
      outputDirectory: fixture.input,
      writeDirectory: fixture.output,
      exclusive: true,
      feeds: {url: 'https://example.test/'},
    };
    generateFeeds(options);
    const atom = path.join(fixture.output, 'atom.xml');
    fs.writeFileSync(atom, 'prior');
    assert.throws(() => generateFeeds(options), {
      code: 'PUGNEUM:FEED_WRITE_FAILED',
    });
    assert.equal(fs.readFileSync(atom, 'utf8'), 'prior');
  });

  test('rejects invalid extensionless options even when feeds are disabled', () => {
    for (const extensionless of [null, 0, 1, 'true', 'false', {}, []])
      assertInvalidOptions(
        {
          outputDirectory: 'unreadable',
          extensionless,
          feeds: {enabled: false},
        },
        'extensionless',
      );
  });

  test('snapshots the extensionless option before using it', (t) => {
    const fixture = boundaryFixture(t);
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex('articles/post'),
    );
    let reads = 0;
    generateFeeds({
      outputDirectory: fixture.input,
      writeDirectory: fixture.output,
      get extensionless() {
        reads++;
        return reads === 1;
      },
    });
    assert.equal(reads, 1);
    assert.match(
      fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8'),
      /inside content/,
    );
  });

  test('rejects Windows rooted, drive-relative and stream input/output names before reading inputs', () => {
    const request = createRequire(require.resolve('../'));
    const config = vm.createContext({
      module: {exports: {}},
      require: (name) => (name === 'node:path' ? path.win32 : request(name)),
    });
    vm.runInContext(
      fs.readFileSync(
        request.resolve('pugneum-filesystem/feed-config'),
        'utf8',
      ),
      config,
    );
    const context = vm.createContext({
      module: {exports: {}},
      exports: {},
      URL,
      Buffer,
      process,
      require: (name) =>
        name === 'path'
          ? path.win32
          : name === 'pugneum-filesystem/feed-config'
          ? config.module.exports
          : request(name),
    });
    vm.runInContext(fs.readFileSync(require.resolve('../'), 'utf8'), context);
    for (const field of ['index', 'atom', 'rss'])
      for (const filename of [
        'C:feed.xml',
        'C:',
        'C:\\feed.xml',
        '\\feed.xml',
        'feeds/header:alternate.xml',
        'name:alt.xml',
        '..',
        '..\\feed.xml',
        'nested\\..\\..\\feed.xml',
        'nested/../../feed.xml',
        'feed.xml\\.',
        'feed.xml/.',
        'feed.xml/child/..',
      ])
        for (const enabled of [false, true])
          assert.throws(
            () =>
              context.module.exports({
                outputDirectory: 'unreadable',
                feeds: {enabled, [field]: filename},
              }),
            {code: 'PUGNEUM:FEED_INVALID_OPTIONS'},
          );
  });

  test('validates the rooted index filename even when feeds are disabled', () => {
    for (const index of ['/index.html', '.', 'nested/..', 'index.html/'])
      for (const enabled of [false, true])
        assertInvalidOptions(
          {outputDirectory: 'unreadable', feeds: {enabled, index}},
          'feeds.index',
        );
  });

  test(
    'preserves native POSIX colons in the index filename',
    {skip: path.sep !== '/'},
    (t) => {
      const fixture = boundaryFixture(t);
      fs.renameSync(
        path.join(fixture.input, 'index.html'),
        path.join(fixture.input, 'index:local.html'),
      );
      fixture.generate({index: 'index:local.html'});
      assertValidAtom(
        fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8'),
      );
    },
  );

  var unreadableRoot = path.join(
    os.tmpdir(),
    'pugneum-feed-options-' + crypto.randomUUID(),
  );

  test('rejects normalized escaping filenames before IO, including disabled feeds', () => {
    for (const field of ['index', 'atom', 'rss'])
      for (const filename of ['..', '../outside.xml', 'p/../../outside.xml'])
        for (const enabled of [false, true])
          assertInvalidOptions(
            {
              outputDirectory: unreadableRoot,
              feeds: {enabled, [field]: filename},
            },
            'feeds.' + field,
          );
    assert.equal(fs.existsSync(unreadableRoot), false);
  });

  test('rejects terminal directory components in feed filenames before IO', () => {
    for (const field of ['index', 'atom', 'rss'])
      for (const filename of ['feed.xml/.', 'feed.xml/child/..'])
        for (const enabled of [false, true])
          assertInvalidOptions(
            {
              outputDirectory: unreadableRoot,
              feeds: {enabled, [field]: filename},
            },
            'feeds.' + field,
          );
  });

  test('permits normalized filenames that remain inside their roots', (t) => {
    const fixture = boundaryFixture(t);
    fixture.generate({
      index: 'unused/../index.html',
      atom: 'unused/../atom.xml',
      rss: 'unused/../rss.xml',
    });
    assertValidAtom(
      fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8'),
    );
    assertValidRss(
      fs.readFileSync(path.join(fixture.output, 'rss.xml'), 'utf8'),
    );
  });

  test('rejects feed output directory spellings before reading inputs', () => {
    for (var field of ['atom', 'rss']) {
      for (var suffix of process.platform === 'win32' ? ['/', '\\'] : ['/']) {
        assertInvalidOptions(
          {
            outputDirectory: unreadableRoot,
            feeds: {[field]: 'feed.xml' + suffix},
          },
          'feeds.' + field,
        );
      }
    }
    assert.ok(!fs.existsSync(unreadableRoot));
  });

  [
    ['an absent options value', undefined, 'options'],
    ['a null options value', null, 'options'],
    ['an options array', [], 'options'],
    ['a missing output directory', {}, 'outputDirectory'],
    ['an empty output directory', {outputDirectory: ''}, 'outputDirectory'],
    ['a non-string output directory', {outputDirectory: 42}, 'outputDirectory'],
    [
      'a null write directory',
      {outputDirectory: unreadableRoot, writeDirectory: null},
      'writeDirectory',
    ],
    [
      'a null feeds object',
      {outputDirectory: unreadableRoot, feeds: null},
      'feeds',
    ],
    ['a feeds array', {outputDirectory: unreadableRoot, feeds: []}, 'feeds'],
    [
      'a non-boolean enabled flag',
      {outputDirectory: unreadableRoot, feeds: {enabled: 'false'}},
      'feeds.enabled',
    ],
    [
      'a non-string URL override',
      {outputDirectory: unreadableRoot, feeds: {url: new URL('https://x/')}},
      'feeds.url',
    ],
    [
      'a non-string title override',
      {outputDirectory: unreadableRoot, feeds: {title: null}},
      'feeds.title',
    ],
    [
      'a non-string author override',
      {outputDirectory: unreadableRoot, feeds: {author: []}},
      'feeds.author',
    ],
    [
      'a non-string description override',
      {outputDirectory: unreadableRoot, feeds: {description: {}}},
      'feeds.description',
    ],
    [
      'a non-string build date',
      {outputDirectory: unreadableRoot, feeds: {buildDate: 0}},
      'feeds.buildDate',
    ],
    [
      'an empty index path',
      {outputDirectory: unreadableRoot, feeds: {index: ''}},
      'feeds.index',
    ],
    [
      'selector syntax beyond one tag name',
      {outputDirectory: unreadableRoot, feeds: {selector: 'article.main'}},
      'feeds.selector',
    ],
    [
      'an empty Atom path',
      {outputDirectory: unreadableRoot, feeds: {atom: ''}},
      'feeds.atom',
    ],
    [
      'a non-string RSS path',
      {outputDirectory: unreadableRoot, feeds: {rss: 3}},
      'feeds.rss',
    ],
    [
      'an invalid ignored field while disabled',
      {
        outputDirectory: unreadableRoot,
        feeds: {enabled: false, atom: false},
      },
      'feeds.atom',
    ],
  ].forEach(([label, options, field]) => {
    test('rejects ' + label + ' before filesystem access', () => {
      assertInvalidOptions(options, field);
      assert.ok(!fs.existsSync(unreadableRoot));
    });
  });

  [
    [{atom: 'feed.xml', rss: 'feed.xml'}, 'the same spelling'],
    [{atom: 'feeds/../feed.xml', rss: 'feed.xml'}, 'normalized aliases'],
    [{atom: 'rss.xml'}, 'an explicit name colliding with a default'],
  ].forEach(([feeds, label]) => {
    test('rejects Atom/RSS destinations using ' + label, () => {
      assertInvalidOptions(
        {outputDirectory: unreadableRoot, feeds},
        'feeds.atom and feeds.rss',
      );
      assert.ok(!fs.existsSync(unreadableRoot));
    });
  });

  test('a valid disabled configuration still performs no filesystem work', () => {
    assert.strictEqual(
      generateFeeds({
        outputDirectory: unreadableRoot,
        feeds: {enabled: false},
      }),
      undefined,
    );
    assert.ok(!fs.existsSync(unreadableRoot));
  });

  test('rejects output roots and ancestor collisions before IO, including disabled feeds', () => {
    for (const enabled of [false, true]) {
      for (const name of ['.', 'nested/..'])
        for (const field of ['atom', 'rss'])
          assertInvalidOptions(
            {outputDirectory: unreadableRoot, feeds: {enabled, [field]: name}},
            'feeds.' + field,
          );
      for (const feeds of [
        {atom: 'feed.xml', rss: 'feed.xml/rss.xml'},
        {atom: 'feeds/atom.xml', rss: 'feeds'},
        {atom: 'a/../feed.xml', rss: 'feed.xml/nested/rss.xml'},
      ])
        assertInvalidOptions(
          {outputDirectory: unreadableRoot, feeds: {...feeds, enabled}},
          'feeds.atom and feeds.rss',
        );
    }
    assert.ok(!fs.existsSync(unreadableRoot));
  });

  test('an invalid destination pair leaves no artifact that blocks a corrected retry', (t) => {
    const fixture = boundaryFixture(t);
    assert.throws(
      () => fixture.generate({atom: 'feed.xml', rss: 'feed.xml/rss.xml'}),
      {code: 'PUGNEUM:FEED_INVALID_OPTIONS'},
    );
    assert.deepEqual(fs.readdirSync(fixture.output), []);
    fixture.generate({atom: 'feed.xml', rss: 'rss.xml'});
    assertValidAtom(
      fs.readFileSync(path.join(fixture.output, 'feed.xml'), 'utf8'),
    );
    assertValidRss(
      fs.readFileSync(path.join(fixture.output, 'rss.xml'), 'utf8'),
    );
    fixture.generate({atom: 'feeds/atom.xml', rss: 'feeds/rss.xml'});
    assert.ok(
      fs.statSync(path.join(fixture.output, 'feeds/atom.xml')).isFile(),
    );
    assert.ok(fs.statSync(path.join(fixture.output, 'feeds/rss.xml')).isFile());
  });

  test('an invalid build date is rejected before filesystem access', () => {
    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: unreadableRoot,
          feeds: {enabled: false, buildDate: 'not-an-instant'},
        }),
      (error) => error.code === 'PUGNEUM:FEED_INVALID_BUILD_DATE',
    );
    assert.ok(!fs.existsSync(unreadableRoot));
  });
});

describe('error handling', () => {
  test('throws FEED_INVALID_URL for a path-only base href', (t) => {
    var dir = temporaryDirectory(t, 'pugneum-feed-relative-base-');
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!DOCTYPE html><html><head>' +
        '<base href="/blog/">' +
        '<title>T</title>' +
        '<meta name="description" content="d"></head><body></body></html>',
    );

    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: dir,
          feeds: {enabled: true},
          writeDirectory: dir,
        }),
      (err) => err.code === 'PUGNEUM:FEED_INVALID_URL',
    );
  });

  test('throws FEED_INVALID_URL for a protocol-relative feeds.url', (t) => {
    var output = temporaryDirectory(t, 'pugneum-feed-output-');
    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: fixturesDir,
          feeds: {enabled: true, url: '//cdn.example.com/'},
          writeDirectory: output,
        }),
      (err) => err.code === 'PUGNEUM:FEED_INVALID_URL',
    );
  });

  ['?view=full', '#section', '?', '#', '?#'].forEach((suffix) => {
    test('throws FEED_INVALID_URL for a base URL ending in ' + suffix, (t) => {
      var fixture = boundaryFixture(t);
      assert.throws(
        () => fixture.generate({url: 'https://example.com/blog' + suffix}),
        (err) => err.code === 'PUGNEUM:FEED_INVALID_URL',
      );
      assertNoGeneratedFeeds(fixture);
    });
  });

  test('throws when base URL is unresolvable', (t) => {
    var noBaseDir = temporaryDirectory(t, 'pugneum-feed-no-base-');
    fs.writeFileSync(
      path.join(noBaseDir, 'index.html'),
      '<!DOCTYPE html><html><head><title>No Base</title><meta name="description" content="test"></head><body></body></html>',
    );

    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: noBaseDir,
          feeds: {enabled: true},
          writeDirectory: noBaseDir,
        }),
      (err) => err.code === 'PUGNEUM:FEED_MISSING_URL',
    );
  });

  test('error messages do not carry a stray leading "0"', (t) => {
    // Feed errors have no source-template location. pugneum-error builds its
    // header from present parts, so passing line:0 (finite but not a real line)
    // used to push a literal "0", rendering every message as "0\n\n<message>".
    // The message must equal the raw message text with no header prefix.
    var noBaseDir = temporaryDirectory(t, 'pugneum-feed-no-base-message-');
    fs.writeFileSync(
      path.join(noBaseDir, 'index.html'),
      '<!DOCTYPE html><html><head><title>No Base</title>' +
        '<meta name="description" content="test"></head><body></body></html>',
    );

    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: noBaseDir,
          feeds: {enabled: true},
          writeDirectory: noBaseDir,
        }),
      (err) => {
        assert.strictEqual(err.code, 'PUGNEUM:FEED_MISSING_URL');
        // No "0\n\n" (or any) header in front of the message.
        assert.strictEqual(err.message, err.msg);
        assert.doesNotMatch(err.message, /^0\n/);
        return true;
      },
    );
  });

  test('extensionless article href only uses the .html fallback when enabled', (t) => {
    // A common SSG pattern: index links to "articles/post" (no extension) and the
    // file on disk is "articles/post.html". The opt-in lookup preserves the
    // authored extensionless public URL.
    var dir = temporaryDirectory(t, 'pugneum-feed-html-fallback-');
    fs.mkdirSync(path.join(dir, 'articles'), {recursive: true});
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!DOCTYPE html><html lang="en"><head>' +
        '<base href="https://example.com/"><title>T</title>' +
        '<meta name="description" content="d">' +
        '<meta name="author" content="A"></head><body>' +
        '<li data-published-at="2026-01-01"><a href="articles/post">No ext</a></li>' +
        '</body></html>',
    );
    fs.writeFileSync(
      path.join(dir, 'articles', 'post.html'),
      '<!DOCTYPE html><html><head><title>Post</title>' +
        '<meta name="description" content="s"></head><body>' +
        '<article><p>hi</p></article></body></html>',
    );

    for (const extensionless of [undefined, false])
      assert.throws(
        () =>
          generateFeeds({
            outputDirectory: dir,
            extensionless,
            feeds: {enabled: true},
            writeDirectory: dir,
          }),
        {code: 'PUGNEUM:FEED_ARTICLE_NOT_FOUND'},
      );
    generateFeeds({
      outputDirectory: dir,
      extensionless: true,
      feeds: {enabled: true},
      writeDirectory: dir,
    });
    var atom = fs.readFileSync(path.join(dir, 'atom.xml'), 'utf8');
    // The entry was built from the .html file: its link is the (extensionless)
    // href resolved against the base, and title/content came from the article
    // page (the article body content is XML-escaped inside <content>).
    assert.ok(atom.includes('https://example.com/articles/post'));
    assert.doesNotMatch(atom, /articles\/post\.html/);
    assert.ok(atom.includes('<title>Post</title>'));
    assert.ok(
      atom.includes('<content type="html">&lt;p&gt;hi&lt;/p&gt;</content>'),
    );
  });

  test('throws FEED_ARTICLE_NOT_FOUND when an article href is a directory', (t) => {
    // The href resolves to an existing path, but it is a directory, not a file.
    // The rooted reader rejects it before attempting a content read.
    var dir = temporaryDirectory(t, 'pugneum-feed-article-directory-');
    fs.mkdirSync(path.join(dir, 'articles', 'post.html'), {recursive: true});
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!DOCTYPE html><html lang="en"><head>' +
        '<base href="https://example.com/"><title>T</title>' +
        '<meta name="description" content="d">' +
        '<meta name="author" content="A"></head><body>' +
        '<li data-published-at="2026-01-01"><a href="articles/post.html">Dir</a></li>' +
        '</body></html>',
    );

    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: dir,
          feeds: {enabled: true},
          writeDirectory: dir,
        }),
      (err) => err.code === 'PUGNEUM:FEED_ARTICLE_NOT_FOUND',
    );
  });

  test('throws FEED_ARTICLE_NOT_FOUND for missing article', (t) => {
    var missingDir = temporaryDirectory(t, 'pugneum-feed-missing-article-');
    fs.writeFileSync(
      path.join(missingDir, 'index.html'),
      '<!DOCTYPE html><html lang="en"><head>' +
        '<base href="https://example.com/">' +
        '<title>Test</title>' +
        '<meta name="description" content="test">' +
        '<meta name="author" content="Author">' +
        '</head><body>' +
        '<div data-published-at="2026-01-01"><a href="nonexistent.html">Missing</a></div>' +
        '</body></html>',
    );

    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: missingDir,
          feeds: {enabled: true},
          writeDirectory: missingDir,
        }),
      (err) => err.code === 'PUGNEUM:FEED_ARTICLE_NOT_FOUND',
    );
  });

  test('parent URL references cannot read files outside the output directory', (t) => {
    var traversalDir = temporaryDirectory(t, 'pugneum-feed-traversal-');
    fs.writeFileSync(
      path.join(traversalDir, 'index.html'),
      '<!DOCTYPE html><html lang="en"><head>' +
        '<base href="https://example.com/">' +
        '<title>Test</title>' +
        '<meta name="description" content="test">' +
        '<meta name="author" content="Author">' +
        '</head><body>' +
        '<div data-published-at="2026-01-01"><a href="../../etc/passwd">Malicious</a></div>' +
        '</body></html>',
    );

    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: traversalDir,
          feeds: {enabled: true},
          writeDirectory: traversalDir,
        }),
      (err) => err.code === 'PUGNEUM:FEED_ARTICLE_NOT_FOUND',
    );
  });

  test('throws FEED_INVALID_OPTIONS for a feed write path escaping its directory', (t) => {
    var output = temporaryDirectory(t, 'pugneum-feed-output-');

    assert.throws(
      () =>
        generateFeeds({
          outputDirectory: fixturesDir,
          feeds: {enabled: true, atom: '../../malicious.xml'},
          writeDirectory: output,
        }),
      (err) => err.code === 'PUGNEUM:FEED_INVALID_OPTIONS',
    );
  });

  test('skips when feeds.enabled is false', (t) => {
    var output = temporaryDirectory(t, 'pugneum-feed-output-');

    generateFeeds({
      outputDirectory: fixturesDir,
      feeds: {enabled: false},
      writeDirectory: output,
    });

    assert.ok(!fs.existsSync(path.join(output, 'atom.xml')));
    assert.ok(!fs.existsSync(path.join(output, 'rss.xml')));
  });
});

describe('feed filesystem boundary', () => {
  test('maps a URL-root-relative article href beneath the input root', (t) => {
    var fixture = boundaryFixture(t);
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex('/articles/post.html'),
    );

    fixture.generate();

    var atom = fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8');
    assert.match(atom, /inside content/);
    assert.match(atom, /https:\/\/example\.com\/articles\/post\.html/);
  });

  test('maps a root-only article href to the root index', (t) => {
    var fixture = boundaryFixture(t);
    fs.writeFileSync(path.join(fixture.input, 'index.html'), feedIndex('/'));

    fixture.generate();
    const atom = fs.readFileSync(path.join(fixture.output, 'atom.xml'), 'utf8');
    assert.equal((atom.match(/<entry>/g) || []).length, 1);
    assert.match(atom.split('<entry>')[1], /<title>Site<\/title>/);
  });

  test('does not reinterpret a protocol-relative host as a local directory', (t) => {
    var fixture = boundaryFixture(t);
    var localAuthority = path.join(fixture.input, 'cdn.example.com');
    fs.mkdirSync(localAuthority);
    fs.writeFileSync(
      path.join(localAuthority, 'post.html'),
      feedArticle('local authority sentinel'),
    );
    fs.writeFileSync(
      path.join(fixture.input, 'index.html'),
      feedIndex('//cdn.example.com/post.html'),
    );

    assert.throws(
      () => fixture.generate(),
      (error) => error.code === 'PUGNEUM:FEED_INVALID_ARTICLE_URL',
    );
    assertNoGeneratedFeeds(fixture);
  });

  test('rejects a configured index that lexically escapes the input root', (t) => {
    var fixture = boundaryFixture(t);
    fs.writeFileSync(
      path.join(fixture.outside, 'external-index.html'),
      feedIndex('nothing.html'),
    );

    assert.throws(
      () => fixture.generate({index: '../outside/external-index.html'}),
      {code: 'PUGNEUM:FEED_INVALID_OPTIONS'},
    );
    assertNoGeneratedFeeds(fixture);
  });

  test('rejects a leaf index symlink', (t) => {
    var fixture = boundaryFixture(t);
    var external = path.join(fixture.outside, 'index.html');
    fs.writeFileSync(external, feedIndex('nothing.html'));
    fs.unlinkSync(path.join(fixture.input, 'index.html'));
    if (
      !makeSymlinkOrSkip(
        t,
        external,
        path.join(fixture.input, 'index.html'),
        'file',
      )
    ) {
      return;
    }

    assertFeedTraversal(() => fixture.generate());
    assertNoGeneratedFeeds(fixture);
  });

  test('rejects an ancestor index symlink', (t) => {
    var fixture = boundaryFixture(t);
    fs.writeFileSync(path.join(fixture.outside, 'index.html'), feedIndex('x'));
    if (
      !makeSymlinkOrSkip(
        t,
        fixture.outside,
        path.join(fixture.input, 'redirect'),
        'dir',
      )
    ) {
      return;
    }

    assertFeedTraversal(() => fixture.generate({index: 'redirect/index.html'}));
    assertNoGeneratedFeeds(fixture);
  });

  test('rejects a dangling index symlink', (t) => {
    var fixture = boundaryFixture(t);
    if (
      !makeSymlinkOrSkip(
        t,
        path.join(fixture.outside, 'missing-index.html'),
        path.join(fixture.input, 'dangling-index.html'),
        'file',
      )
    ) {
      return;
    }

    assertFeedTraversal(() => fixture.generate({index: 'dangling-index.html'}));
    assertNoGeneratedFeeds(fixture);
  });

  test('rejects a leaf article symlink without reading outside content', (t) => {
    var fixture = boundaryFixture(t);
    var external = path.join(fixture.outside, 'article.html');
    fs.writeFileSync(external, feedArticle('outside sentinel'));
    fs.unlinkSync(path.join(fixture.input, 'articles', 'post.html'));
    if (
      !makeSymlinkOrSkip(
        t,
        external,
        path.join(fixture.input, 'articles', 'post.html'),
        'file',
      )
    ) {
      return;
    }

    assertFeedTraversal(() => fixture.generate());
    assertNoGeneratedFeeds(fixture);
    assert.match(fs.readFileSync(external, 'utf8'), /outside sentinel/);
  });

  test('rejects an ancestor article symlink', (t) => {
    var fixture = boundaryFixture(t);
    fs.rmSync(path.join(fixture.input, 'articles'), {recursive: true});
    fs.mkdirSync(path.join(fixture.outside, 'articles'));
    fs.writeFileSync(
      path.join(fixture.outside, 'articles', 'post.html'),
      feedArticle('outside sentinel'),
    );
    if (
      !makeSymlinkOrSkip(
        t,
        path.join(fixture.outside, 'articles'),
        path.join(fixture.input, 'articles'),
        'dir',
      )
    ) {
      return;
    }

    assertFeedTraversal(() => fixture.generate());
    assertNoGeneratedFeeds(fixture);
  });

  test('rejects a dangling article symlink', (t) => {
    var fixture = boundaryFixture(t);
    fs.unlinkSync(path.join(fixture.input, 'articles', 'post.html'));
    if (
      !makeSymlinkOrSkip(
        t,
        path.join(fixture.outside, 'missing-article.html'),
        path.join(fixture.input, 'articles', 'post.html'),
        'file',
      )
    ) {
      return;
    }

    assertFeedTraversal(() => fixture.generate());
    assertNoGeneratedFeeds(fixture);
  });

  for (const role of ['atom', 'rss']) {
    test(
      'rejects a leaf ' + role + ' output symlink without clobbering it',
      (t) => {
        var fixture = boundaryFixture(t);
        var external = path.join(fixture.outside, role + '-sentinel');
        var outputName = role + '.xml';
        fs.writeFileSync(external, 'outside sentinel');
        if (
          !makeSymlinkOrSkip(
            t,
            external,
            path.join(fixture.output, outputName),
            'file',
          )
        ) {
          return;
        }

        assertFeedTraversal(() => fixture.generate());
        assert.strictEqual(
          fs.readFileSync(external, 'utf8'),
          'outside sentinel',
        );
        assert.ok(
          !fs.existsSync(
            path.join(fixture.output, role === 'atom' ? 'rss.xml' : 'atom.xml'),
          ),
        );
      },
    );

    test('rejects an ancestor ' + role + ' output symlink', (t) => {
      var fixture = boundaryFixture(t);
      var outsideOutput = path.join(fixture.outside, role + '-output');
      fs.mkdirSync(outsideOutput);
      if (
        !makeSymlinkOrSkip(
          t,
          outsideOutput,
          path.join(fixture.output, 'redirect'),
          'dir',
        )
      ) {
        return;
      }

      var feeds = {};
      feeds[role] = 'redirect/' + role + '.xml';
      assertFeedTraversal(() => fixture.generate(feeds));
      assertNoGeneratedFeeds(fixture);
      assert.ok(!fs.existsSync(path.join(outsideOutput, role + '.xml')));
    });

    test('rejects a dangling ' + role + ' output symlink', (t) => {
      var fixture = boundaryFixture(t);
      var outsideTarget = path.join(
        fixture.outside,
        'missing-' + role + '.xml',
      );
      if (
        !makeSymlinkOrSkip(
          t,
          outsideTarget,
          path.join(fixture.output, role + '.xml'),
          'file',
        )
      ) {
        return;
      }

      assertFeedTraversal(() => fixture.generate());
      assertNoGeneratedFeeds(fixture);
      assert.ok(!fs.existsSync(outsideTarget));
    });
  }
});
