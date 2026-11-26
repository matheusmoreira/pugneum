'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const {describe, test} = require('node:test');
const createSiteMapping = require('../site-mapping');

describe('public output-root mapping', () => {
  test('both output layouts identify the same public article', () => {
    const wholeSite = createSiteMapping('https://example.test/');
    const blog = createSiteMapping('https://example.test/blog');
    const article = 'https://example.test/blog/articles/post.html';
    assert.equal(
      wholeSite.url(path.join('blog', 'articles', 'post.html')).href,
      article,
    );
    assert.equal(blog.url(path.join('articles', 'post.html')).href, article);
    assert.equal(
      wholeSite.path(article),
      path.join('blog', 'articles', 'post.html'),
    );
    assert.equal(blog.path(article), path.join('articles', 'post.html'));
    assert.equal(blog.path('https://example.test/blog/'), '');
    assert.equal(blog.path('https://example.test/blog'), '');
  });

  test('equivalent encoded paths decode once and query/fragment do not name files', () => {
    const site = createSiteMapping('https://example.test/%62log/caf%C3%A9/');
    assert.equal(site.href, 'https://example.test/blog/caf%C3%A9/');
    for (const mount of ['blog/café', '%62log/caf%C3%A9']) {
      assert.equal(
        site.path('https://example.test/' + mount + '/a%20%23%25.html?q#id'),
        'a #%.html',
      );
    }
    assert.equal(site.url('a #%.html').href, site.href + 'a%20%23%25.html');
    assert.equal(site.path(site.url('%2f.html')), '%2f.html');
    const copy = site.url('index.html');
    copy.pathname = '/elsewhere';
    assert.equal(site.url('index.html').pathname, '/blog/caf%C3%A9/index.html');
  });

  test('only URLs in the published directory map to files', () => {
    const site = createSiteMapping('https://example.test/blog/');
    for (const url of [
      'https://example.test/blogger/post.html',
      'https://example.test/post.html',
      'https://elsewhere.test/blog/post.html',
      'http://example.test/blog/post.html',
      'https://user:pass@example.test/blog/post.html',
      'file:///blog/post.html',
    ])
      assert.equal(site.path(url), null, url);
    assert.equal(
      site.path(new URL('../post.html', site.url('articles/index.html'))),
      'post.html',
    );
  });

  test('rejects invalid roots and ambiguous encoded file separators', () => {
    for (const root of [
      null,
      '/blog/',
      'ftp://example.test/',
      'https://u@example.test/',
      'https://example.test/?q',
      'https://example.test/#id',
      'https://example.test/bad%2fmount/',
      'https://example.test/%xx/',
    ]) {
      assert.throws(() => createSiteMapping(root));
    }
    const site = createSiteMapping('https://example.test/');
    for (const suffix of ['bad%2fpath', 'bad%5cpath', 'bad%00path', 'bad%xx']) {
      assert.throws(() => site.path(site.href + suffix));
    }
    for (const filename of [
      '../outside.html',
      path.resolve('outside.html'),
      'bad\0path',
    ]) {
      assert.throws(() => site.url(filename));
    }
  });
});
