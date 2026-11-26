'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const {describe, test} = require('node:test');
const createSiteMapping = require('../site-mapping');

function mappingFor(nativePath) {
  const context = vm.createContext({
    module: {exports: {}},
    URL,
    require: (name) => (name === 'node:path' ? nativePath : require(name)),
  });
  vm.runInContext(
    fs.readFileSync(require.resolve('../site-mapping'), 'utf8'),
    context,
  );
  return context.module.exports;
}

describe('public output-root mapping', () => {
  test('rejects Windows drive-relative filenames before URL generation', () => {
    const site = mappingFor(path.win32)('https://example.test/');
    for (const filename of ['C:feed.xml', 'C:', 'C:\\feed.xml', '\\feed.xml'])
      assert.throws(() => site.url(filename), /relative output path/);
    assert.equal(
      site.url('feeds\\atom.xml').href,
      'https://example.test/feeds/atom.xml',
    );
    assert.equal(
      site.path('https://example.test/feeds/atom.xml'),
      'feeds\\atom.xml',
    );
    for (const filename of ['feeds\\atom:alternate.xml', 'feeds\\C:atom.xml'])
      assert.throws(() => site.url(filename), /Invalid output path/);
    for (const suffix of [
      'feeds%5Catom.xml',
      'feeds/atom%3Aalternate.xml',
      'feeds/C%3Aatom.xml',
    ])
      assert.throws(() => site.path(site.href + suffix), /Invalid/);
  });

  test('round-trips POSIX backslashes and colons as literal filename characters', () => {
    const site = mappingFor(path.posix)('https://example.test/blog/');
    for (const [filename, suffix] of [
      ['a\\b.html', 'a%5Cb.html'],
      ['content:page.html', 'content%3Apage.html'],
      ['dir\\/file:name.html', 'dir%5C/file%3Aname.html'],
    ]) {
      assert.equal(site.url(filename).href, site.href + suffix);
      assert.equal(site.path(site.href + suffix), filename);
    }
    const mount = mappingFor(path.posix)('https://example.test/mount%5Cname/');
    assert.equal(mount.path(mount.url('post.html')), 'post.html');
  });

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
      'blob:https://example.test/token',
      'https://example.test/api/feature%2Fname',
      'https://example.test/api/bad%xx',
      'https://example.test/%xx/post.html',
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
      'https://example.test/?',
      'https://example.test/#',
      'https://example.test/?#',
      'https://example.test/bad%2fmount/',
      'https://example.test/%xx/',
    ]) {
      assert.throws(() => createSiteMapping(root));
    }
    const site = createSiteMapping('https://example.test/');
    for (const suffix of ['bad%2fpath', 'bad%00path', 'bad%xx']) {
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

  test('normalizes repeated suffix separators without losing directory identity', () => {
    const site = createSiteMapping('https://example.test/blog/');
    for (const suffix of ['/post.html', '//post.html', 'a//post.html']) {
      const relative = site.path(site.href + suffix);
      assert.equal(relative, path.join(...suffix.split('/').filter(Boolean)));
      assert.equal(path.isAbsolute(relative), false);
    }
    assert.equal(site.path(site.href + '//guide///'), 'guide' + path.sep);
    assert.equal(site.path(site.href + '//'), '');
    const encoded = createSiteMapping('https://example.test/what%3F%23/');
    assert.equal(encoded.path(encoded.url('post.html')), 'post.html');
  });

  test('document URLs retain query, fragment and encoded names across route aliases', () => {
    const site = createSiteMapping('https://example.test//blog//');
    for (const [requested, file, directory, expected] of [
      ['//%62log/', '', true, '//blog//'],
      ['//blog////', '', true, '//blog//'],
      [
        '//%62log//a///p%6Fst',
        path.join('a', 'post'),
        false,
        '//%62log//a/p%6Fst',
      ],
      ['//blog//a///guide', path.join('a', 'guide'), true, '//blog//a/guide/'],
      ['//blog//guide///', 'guide' + path.sep, true, '//blog//guide/'],
    ]) {
      const url = 'https://example.test' + requested + '?q#part';
      const location = site.locate(url);
      assert.equal(location.path, file);
      assert.equal(location.href, url);
      assert.equal(
        location.documentUrl(directory).href,
        'https://example.test' + expected + '?q#part',
      );
    }
    const emptyQuery = site.locate(site.href + 'a//post?');
    assert.equal(emptyQuery.documentUrl().href, site.href + 'a/post?');
  });

  test('only a nonblank usable HTML base supplies a homepage', () => {
    const document = 'https://example.test/blog/index.html';
    for (const base of [undefined, '', ' ', '\t\n\f\r ']) {
      assert.deepEqual(createSiteMapping.resolveDocumentBase(base, document), {
        url: document,
        authored: false,
      });
    }
    assert.deepEqual(
      createSiteMapping.resolveDocumentBase('\u00a0', document),
      {
        url: 'https://example.test/blog/%C2%A0',
        authored: true,
      },
    );
  });
});
