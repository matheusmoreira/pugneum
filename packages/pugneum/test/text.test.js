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
      '<pre><code>&lt;div&gt; &amp; *(literal) #{name}\n&quot;quoted&quot;</code></pre>',
    );
  });

  test('keeps text typed through nested filters and preserves verbatim', () => {
    assert.strictEqual(
      pg.render(':verbatim:text:text\n  <b>&</b>', {warnings: []}),
      '&lt;b&gt;&amp;&lt;/b&gt;',
    );
    assert.strictEqual(
      pg.render(':verbatim\n  <b>&</b>', {warnings: []}),
      '<b>&</b>',
    );
  });

  test('loads literal files through the include pipeline', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-text-'));
    t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
    fs.writeFileSync(
      path.join(directory, 'example.html'),
      '<b>#{name}</b>\r\n&',
    );
    assert.strictEqual(
      pg.render('include:verbatim:text example.html', {
        filename: path.join(directory, 'page.pg'),
        warnings: [],
      }),
      '&lt;b&gt;#{name}&lt;/b&gt;\n&amp;',
    );
  });
});
