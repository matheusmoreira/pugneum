'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {describe, test} = require('node:test');
const pg = require('../');

describe('bundled literal text', () => {
  test('escapes HTML and preserves template syntax and physical lines', () => {
    assert.strictEqual(
      pg.render(
        'pre\n  code\n    :text\n      <div> & *(literal) #{name}\n      "quoted"',
        {warnings: []},
      ),
      '<pre><code>&lt;div&gt; &amp; *(literal) #{name}\n"quoted"</code></pre>',
    );
  });

  test('ordinary text, inline code, and text filters have one escaping boundary', () => {
    for (const source of [
      '| <b>&</b>',
      ':text\n  <b>&</b>',
      ':text:text\n  <b>&</b>',
    ])
      assert.equal(pg.render(source), '&lt;b&gt;&amp;&lt;/b&gt;');
    assert.equal(
      pg.render('p <b> &amp; & "hi"'),
      '<p>&lt;b&gt; &amp;amp; &amp; "hi"</p>',
    );
    assert.equal(
      pg.render('p `(<em> & </em>)'),
      '<p><code>&lt;em&gt; &amp; &lt;/em&gt;</code></p>',
    );
    assert.equal(pg.render('p #(b A & B)'), '<p><b>A &amp; B</b></p>');
    assert.equal(
      pg.render('doctype html\n| <!DOCTYPE html>'),
      '<!DOCTYPE html>&lt;!DOCTYPE html&gt;',
    );
  });

  test('HTML script and style keep their code, while foreign content and RCDATA receive literal text', () => {
    const body = 'a < b && c > d';
    for (const name of ['script', 'STYLE']) {
      assert.equal(
        pg.render(name + '.\n  ' + body),
        '<' + name + '>' + body + '</' + name + '>',
      );
      assert.equal(
        pg.render('svg\n  ' + name + '.\n    ' + body),
        '<svg><' + name + '>a &lt; b &amp;&amp; c &gt; d</' + name + '></svg>',
      );
    }
    assert.equal(
      pg.render('title <a> & B\ntextarea </textarea>'),
      '<title>&lt;a&gt; &amp; B</title><textarea>&lt;/textarea&gt;</textarea>',
    );
    assert.equal(pg.render('// <ok> &\n  <text> &'), '<!-- <ok> &<text> &-->');
  });

  test('loads literal files through the include pipeline', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-text-'));
    t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
    fs.writeFileSync(
      path.join(directory, 'example.html'),
      '<b>#{name}</b>\r\n&',
    );
    for (const include of ['include', 'include:text'])
      assert.strictEqual(
        pg.render(include + ' example.html', {
          filename: path.join(directory, 'page.pg'),
          warnings: [],
        }),
        '&lt;b&gt;#{name}&lt;/b&gt;\n&amp;',
      );
    for (const name of ['script', 'style'])
      assert.equal(
        pg.render(name + '\n  include example.html', {
          filename: path.join(directory, 'page.pg'),
        }),
        '<' + name + '><b>#{name}</b>\n&</' + name + '>',
      );
  });
});
