'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {test} = require('node:test');
const pg = require('pugneum');

test('the complete highlighter introduction examples render stylesheet and tokens', () => {
  for (const [name, theme, tokenClass] of [
    ['highlight.js', 'highlight', 'hljs-'],
    ['prismjs', 'prism', 'token '],
  ]) {
    const filename = path.resolve(
      __dirname,
      '../packages/filter',
      name,
      'README.md',
    );
    const readme = fs.readFileSync(filename, 'utf8');
    const source = /```\n([\s\S]*?)\n```/.exec(readme)[1];
    const html = pg.render(source, {filename});
    assert.ok(
      html.startsWith(
        `<link rel="stylesheet" href="/styles/${theme}-theme.css">`,
      ),
    );
    assert.ok(
      html.includes(
        name === 'prismjs'
          ? '<pre class="language-scheme"><code class="language-scheme">'
          : '<pre><code class="hljs language-scheme">',
      ),
    );
    assert.ok(html.includes('<span class="' + tokenClass));
    assert.ok(html.endsWith('</code></pre>'));
  }
});

test('the staged linker example forwards its custom filter map and settings', () => {
  const filename = path.resolve(__dirname, '../packages/linker/README.md');
  const readme = fs.readFileSync(filename, 'utf8');
  const source =
    /<!-- executable-staged-example -->\s*```js\n([\s\S]*?)\n```/.exec(
      readme,
    )[1];
  const output = [];
  vm.runInNewContext(
    source,
    {require, console: {log: (value) => output.push(value)}},
    {filename},
  );
  assert.deepStrictEqual(output, ['<p>Hello world</p>']);
});
