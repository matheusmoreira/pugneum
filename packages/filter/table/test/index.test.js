'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const table = require('../');
const render = table.filter;

test('emits literal HTML cells with a literal caption', () => {
  assert.equal(table.type, 'html');
  assert.equal(
    render('caption *(A) & <b>\n| @(url Link) | #{arg} | <i>x</i> | &amp; |'),
    '<table><caption>*(A) &amp; &lt;b&gt;</caption><tbody><tr><td>@(url Link)</td><td>#{arg}</td><td>&lt;i&gt;x&lt;/i&gt;</td><td>&amp;amp;</td></tr></tbody></table>',
  );
  assert.equal(
    render('| th hello | td(colspan=2) demo |'),
    '<table><tbody><tr><td>th hello</td><td>td(colspan=2) demo</td></tr></tbody></table>',
  );
});

test('captions decode cell escapes after deciding whether a line is a row', () => {
  assert.equal(
    render('caption \\| A \\\\ B \\│ \\║ | \\x\nA|B'),
    '<table><caption>| A \\ B │ ║ | \\x</caption><tbody><tr><td>A</td><td>B</td></tr></tbody></table>',
  );
});

test('only ASCII spaces pad cells, rows and captions', () => {
  for (const value of ['\u00a0', '\t', '\u3000', 'a\u2028b', '\t你好\u00a0']) {
    const expected =
      '<table><caption>' +
      value +
      '</caption><tbody><tr><td>A</td><td>' +
      value +
      '</td></tr></tbody></table>';
    for (const row of [
      '| A | ' + value,
      'A | ' + value + ' |',
      '│ A │ ' + value + ' │',
    ])
      assert.equal(
        render('  caption  ' + value + '  \n  ' + row + '  '),
        expected,
      );
  }
});

test('a caption keyword requires an ordinary space', () => {
  for (const separator of ['\t', '\u00a0']) {
    const cell = 'caption' + separator + 'Left';
    assert.equal(
      render(cell + ' | Right'),
      '<table><tbody><tr><td>' +
        cell +
        '</td><td>Right</td></tr></tbody></table>',
    );
  }
});

test('a first cell named caption can omit the opening pipe', () => {
  const rest = '\n--- | ---\nPhoto | 2';
  const expected = render('| caption | Count |' + rest);
  for (const row of ['caption | Count', 'caption   | Count |', 'caption|Count'])
    assert.equal(render(row + rest), expected);
  assert.match(
    render('caption Photos | May\nName | Count' + rest),
    /^<table><caption>Photos \| May<\/caption>/,
  );
});

test('escapes attributes supplied on the table invocation', () => {
  assert.match(
    render('a|b', {filename: 'a.pg', class: 'a&"b', hidden: true, skip: false}),
    /^<table class="a&amp;&quot;b" hidden>/,
  );
  assert.throws(() => render('a|b', {'bad key': 'x'}), {
    code: 'PUGNEUM:INVALID_TABLE_ATTRIBUTES',
  });
  assert.throws(() => render('a|b', null), {
    code: 'PUGNEUM:INVALID_TABLE_ATTRIBUTES',
  });
  assert.throws(() => render(null), {code: 'PUGNEUM:INVALID_TABLE_INPUT'});
});

test('rejects duplicate HTML attributes at the table invocation', () => {
  const invocation = {filename: 'table.pg', line: 3, column: 5};
  for (const attrs of [
    {CLASS: 'wide', class: 'striped'},
    {'data-id': 1, 'Data-ID': 2},
    {HIDDEN: true, hidden: true},
  ])
    assert.throws(() => render('a|b', attrs, {invocation}), {
      code: 'PUGNEUM:INVALID_TABLE_ATTRIBUTES',
      ...invocation,
    });
  assert.match(
    render('a|b', {CLASS: false, class: 'wide striped', É: 1, é: 2}),
    /^<table class="wide striped" É="1" é="2">/,
  );
});

test('keeps pipe escapes and permits ragged data rows', () => {
  for (const nl of ['\n', '\r\n', '\r']) {
    assert.equal(
      render('left\\|right || (a' + nl + '| one |'),
      '<table><tbody><tr><td>left|right</td><td>(a</td></tr><tr><td>one</td></tr></tbody></table>',
    );
  }
});
test('uses the first separator for alignment across all sections', () => {
  const html = render('A|B\n:---||---:\nC|D\n---|---\nE|F\n===|===\nG|H');
  assert.match(
    html,
    /<colgroup><col style="text-align:left"><\/colgroup><colgroup><col style="text-align:right"><\/colgroup>/,
  );
  assert.match(html, /<thead><tr><th scope="col" style="text-align:left">A/);
  assert.equal(html.match(/<tbody>/g).length, 2);
  assert.match(html, /<td style="text-align:right">H<\/td><\/tr><\/tfoot>/);
});
test('supports section markers and box drawing borders', () => {
  const table = 'thead\nA|B\ntbody\n1|2\ntfoot\n3|4';
  assert.match(render(table), /<\/thead><tbody>.*<\/tbody><tfoot>/);
  assert.equal(
    render('┌───┬───┐\n│ A │ B │\n├───┼───┤\n│ 1 │ 2 │\n└───┴───┘'),
    render('A|B\n---|---\n1|2'),
  );
});
for (const [text, code] of [
  ['', 'EMPTY_TABLE'],
  ['caption title', 'TABLE_WITHOUT_ROWS'],
  ['a|||b', 'INVALID_TABLE_DELIMITER_CONTEXT'],
  ['---|===', 'MIXED_TABLE_SEPARATOR'],
  ['thead', 'EMPTY_TABLE_SECTION'],
  ['thead\na|b\nthead\nc|d', 'DUPLICATE_TABLE_SECTION'],
  ['tfoot\n| end |\ntbody\nx|y', 'INVALID_TABLE_SECTION_ORDER'],
  ['|a|\n|===|\n|b|\n|===|', 'DUPLICATE_TABLE_SECTION'],
])
  test('rejects ' + JSON.stringify(text), () =>
    assert.throws(() => render(text), {code: 'PUGNEUM:' + code}),
  );
test('diagnostics point at the authored row', () => {
  const body = {
    source: '\n\n:table\n  a|b\n  wrong',
    filename: 'test.pg',
    line: 4,
    column: 3,
  };
  assert.throws(() => render('a|b\nwrong', {}, {body}), {
    code: 'PUGNEUM:INVALID_TABLE_LINE',
    line: 5,
    column: 3,
    filename: 'test.pg',
  });
});
test('large sections are emitted incrementally', () => {
  assert.equal(render('a|b\n'.repeat(40000)).match(/<tr>/g).length, 40000);
});
