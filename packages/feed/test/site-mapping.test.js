'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {describe, test} = require('node:test');
const generate = require('../');
const {temporaryDirectory} = require('./helpers');

function fixture(t) {
  const root = temporaryDirectory(t, 'pg-feed-mount-');
  const write = (name, html) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, html);
  };
  return {
    write,
    generate(options) {
      generate({outputDirectory: root, ...options});
      return {
        atom: fs.readFileSync(path.join(root, 'atom.xml'), 'utf8'),
        rss: fs.readFileSync(path.join(root, 'rss.xml'), 'utf8'),
      };
    },
  };
}

function index(hrefs, base = '') {
  return (
    '<html><head><title>Feed</title><meta name="description" content="Feed"><meta name="author" content="Author">' +
    base +
    '</head><body>' +
    hrefs
      .map(
        (href) =>
          '<div data-published-at="2026-01-01"><a href="' +
          href +
          '">Post</a></div>',
      )
      .join('') +
    '</body></html>'
  );
}

function article(content) {
  return (
    '<html><head><title>Post</title></head><body><article>' +
    content +
    '<img src="image.png" alt=""></article></body></html>'
  );
}

describe('feed output-root URLs', () => {
  for (const mounted of [false, true]) {
    test(
      'equivalent article URLs read identical content with ' +
        (mounted ? 'a /blog/ mount' : 'a physical blog directory'),
      (t) => {
        const p = fixture(t);
        const prefix = mounted ? '' : 'blog/';
        p.write(
          prefix + 'index.html',
          index([
            'articles/post.html',
            '/blog/articles/post.html',
            'https://example.test/%62log/articles/post.html',
          ]),
        );
        p.write(prefix + 'articles/post.html', article('EXPECTED_ARTICLE'));
        p.write(
          (mounted ? 'blog/' : '') + 'articles/post.html',
          article('WRONG_ARTICLE'),
        );
        const result = p.generate({
          siteUrl: mounted
            ? 'https://example.test/blog/'
            : 'https://example.test/',
          feeds: {index: prefix + 'index.html'},
        });
        for (const xml of Object.values(result)) {
          assert.equal(xml.match(/EXPECTED_ARTICLE/g)?.length, 3);
          assert.doesNotMatch(xml, /WRONG_ARTICLE/);
          assert.equal(xml.match(/\/blog\/articles\/image\.png/g)?.length, 2);
          assert.match(xml, /\/%62log\/articles\/image\.png/);
        }
        assert.ok(
          result.atom.includes(
            'href="https://example.test/' +
              (mounted ? 'blog/' : '') +
              'atom.xml" rel="self"',
          ),
        );
        assert.ok(
          result.rss.includes(
            'href="https://example.test/' +
              (mounted ? 'blog/' : '') +
              'rss.xml"',
          ),
        );
      },
    );
  }

  test('feed home metadata cannot change document resolution or the output mount', (t) => {
    const p = fixture(t);
    p.write('index.html', index(['blog/post.html']));
    p.write('blog/post.html', article('ARTICLE'));
    const {atom} = p.generate({
      siteUrl: 'https://example.test/',
      feeds: {url: 'https://home.example/news/'},
    });
    assert.ok(atom.includes('<id>https://home.example/news/</id>'));
    assert.ok(atom.includes('href="https://example.test/blog/post.html"'));
    assert.ok(atom.includes('href="https://example.test/atom.xml" rel="self"'));
  });

  test('without siteUrl an absolute HTML base supplies only the origin', (t) => {
    const p = fixture(t);
    p.write(
      'index.html',
      index(['post.html'], '<base href="https://example.test/blog/">'),
    );
    p.write('blog/post.html', article('MOUNT_IN_TREE'));
    p.write('post.html', article('WRONG_ROOT'));
    const {atom} = p.generate({feeds: {url: 'https://home.example/'}});
    assert.match(atom, /MOUNT_IN_TREE/);
    assert.doesNotMatch(atom, /WRONG_ROOT/);
    assert.ok(atom.includes('href="https://example.test/atom.xml" rel="self"'));
  });

  test('a nested index resolves relative HTML bases and parent references as document URLs', (t) => {
    const p = fixture(t);
    p.write(
      'news/index.html',
      index(['../post.html', '%2e%2e/post.html'], '<base href="../articles/">'),
    );
    p.write('post.html', article('RESOLVED_PARENT'));
    const {atom} = p.generate({
      siteUrl: 'https://example.test/blog/',
      feeds: {index: 'news/index.html'},
    });
    assert.equal(atom.match(/RESOLVED_PARENT/g)?.length, 2);
    assert.ok(atom.includes('href="https://example.test/blog/post.html"'));
    assert.ok(atom.includes('https://example.test/blog/image.png'));
  });

  test('an ASCII-whitespace-only base uses the containing directory as feed home', (t) => {
    const p = fixture(t);
    p.write('list/index.html', index(['post.html'], '<base href=" \t \n ">'));
    p.write('list/post.html', article('Article body'));
    const options = {feeds: {index: 'list/index.html'}};
    const result = p.generate({...options, siteUrl: 'https://example.test/b/'});
    assert.ok(result.atom.includes('<id>https://example.test/b/list/</id>'));
    assert.ok(result.rss.includes('<link>https://example.test/b/list/</link>'));
    for (const xml of Object.values(result)) {
      assert.ok(xml.includes('https://example.test/b/list/post.html'));
      assert.ok(xml.includes('https://example.test/b/list/image.png'));
    }
    assert.throws(() => p.generate(options), {
      code: 'PUGNEUM:FEED_MISSING_URL',
    });
  });

  test('reads titles from BOM-prefixed index and article HTML with omitted head tags', (t) => {
    const p = fixture(t);
    p.write(
      'index.html',
      '\uFEFF<!doctype html><title>Feed Title</title><meta name="description" content="News">' +
        '<meta name="author" content="Editor"><body><article data-published-at="2026-01-01">' +
        '<a href="post.html">Link label</a></article>',
    );
    p.write(
      'post.html',
      '\uFEFF<!doctype html><title>Article Title</title><article>Published body</article>',
    );
    for (const xml of Object.values(
      p.generate({siteUrl: 'https://example.test/'}),
    )) {
      assert.ok(xml.includes('Feed Title'));
      assert.ok(xml.includes('Article Title'));
      assert.ok(xml.includes('Published body'));
      assert.ok(!xml.includes('Link label'));
    }
  });

  test('article URLs outside the mount do not map to output files', (t) => {
    for (const href of [
      '/post.html',
      '../post.html',
      '/blogger/post.html',
      'https://other.test/blog/post.html',
    ]) {
      const p = fixture(t);
      p.write('index.html', index([href]));
      p.write('post.html', article('MUST_NOT_READ'));
      assert.throws(() => p.generate({siteUrl: 'https://example.test/blog/'}), {
        code: 'PUGNEUM:FEED_INVALID_ARTICLE_URL',
      });
    }
  });

  test('validates and snapshots siteUrl before IO, including disabled feeds', (t) => {
    for (const siteUrl of [
      null,
      {},
      '/blog/',
      'https://example.test/bad%2fmount/',
      'https://u@example.test/',
    ]) {
      assert.throws(
        () =>
          generate({
            outputDirectory: 'nonexistent',
            siteUrl,
            feeds: {enabled: false},
          }),
        {code: 'PUGNEUM:FEED_INVALID_OPTIONS'},
      );
    }
    const root = temporaryDirectory(t, 'pg-feed-site-option-');
    fs.writeFileSync(path.join(root, 'index.html'), index([]));
    let reads = 0;
    generate({
      outputDirectory: root,
      get siteUrl() {
        reads++;
        return reads === 1 ? 'https://example.test/blog/' : '/invalid/';
      },
    });
    assert.equal(reads, 1);
    assert.match(
      fs.readFileSync(path.join(root, 'atom.xml'), 'utf8'),
      /https:\/\/example\.test\/blog\/atom\.xml/,
    );
  });
});
