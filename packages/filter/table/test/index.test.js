'use strict';

var assert = require('node:assert/strict');
var fs = require('node:fs');
var path = require('node:path');
var {test, describe} = require('node:test');

var tableFilter = require('../');
var applyFilters = require('pugneum-filterer');
var lex = require('pugneum-lexer');
var parse = require('pugneum-parser');
var render = require('pugneum-renderer');
var readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

// The table filter is type:'pugneum' — the filterer re-lexes/re-parses its
// output. Round-trip the generated source through the real lexer+parser so a
// future change that emits subtly invalid Pugneum fails here rather than at
// build time. Every caller receives the same source, AST, and rendered HTML.
function roundTrip(input, attrs) {
  var src = tableFilter.filter(input, attrs || {});
  var options = {filename: 'gen.pg', source: src, warnings: []};
  var ast = parse(lex(src, options), options);
  return {src, ast, html: render(ast, options)};
}

function collectNodes(root, type, result) {
  result = result || [];
  if (!root || typeof root !== 'object') return result;
  if (root.type === type) result.push(root);
  Object.keys(root).forEach((key) => {
    if (key === 'loc') return;
    var value = root[key];
    if (Array.isArray(value)) {
      value.forEach((entry) => collectNodes(entry, type, result));
    } else if (value && typeof value === 'object') {
      collectNodes(value, type, result);
    }
  });
  return result;
}

function applyTableSource(source, attrs, filename) {
  var options = {
    filename: filename || 'table-option.pg',
    source,
  };
  if (attrs !== undefined) options.filterOptions = {table: attrs};
  var ast = parse(lex(source, options), options);
  return applyFilters(ast, {table: tableFilter}, options);
}

function applyTableThroughFilterer(attrs) {
  return applyTableSource(
    ':table\n  | a |\n  | --- |\n  | b |',
    attrs,
    'table-option.pg',
  );
}

describe('table filter', () => {
  test('exports type pugneum', () => {
    assert.strictEqual(tableFilter.type, 'pugneum');
  });

  test('bare rows without separator produce tbody only', () => {
    var input = '| Name | Count |\n| Alice | 42 |';
    var result = tableFilter.filter(input, {});
    assert.strictEqual(
      result,
      'table\n  tbody\n    tr\n      td Name\n      td Count\n    tr\n      td Alice\n      td 42',
    );
  });

  test('basic header-separator-body table', () => {
    var input = '| Name | Count |\n| --- | --- |\n| Alice | 42 |';
    var result = tableFilter.filter(input, {});
    assert.strictEqual(
      result,
      'table\n' +
        '  colgroup\n    col\n    col\n' +
        '  thead\n    tr\n      th(scope="col") Name\n      th(scope="col") Count\n' +
        '  tbody\n    tr\n      td Alice\n      td 42',
    );
  });

  test('filter attrs become table attrs', () => {
    var input = '| a |\n| --- |\n| b |';
    var result = tableFilter.filter(input, {class: 'data'});
    assert.match(result, /^table\(class="data"\)/);
  });

  test('physical newline forms preserve direct table rows and error locations', () => {
    const rows = ['| a | b |', '| --- | --- |', '| 1 | 2 |'];
    const expected = tableFilter.filter(rows.join('\n'));
    for (const newline of ['\n', '\r\n', '\r']) {
      assert.equal(tableFilter.filter(rows.join(newline)), expected);
      const source = [...rows, '  broken'].join(newline);
      assert.throws(() => tableFilter.filter(source, {filename: 'rows.pg'}), {
        code: 'PUGNEUM:INVALID_TABLE_LINE',
        filename: 'rows.pg',
        line: 4,
        column: 3,
        source,
      });
    }
  });

  test('large sections append output with constant-arity operations', () => {
    var input = Array.from(
      {length: 256},
      (_, index) => '| ' + index + ' |',
    ).join('\n');
    var originalPush = Array.prototype.push;
    var maxArguments = 0;
    var result;

    Array.prototype.push = function () {
      maxArguments = Math.max(maxArguments, arguments.length);
      return Reflect.apply(originalPush, this, arguments);
    };
    try {
      result = tableFilter.filter(input, {});
    } finally {
      Array.prototype.push = originalPush;
    }

    assert.match(result, /td 255$/);
    assert.strictEqual(maxArguments, 1);
  });
});

describe('tagged cells', () => {
  test('th with attrs', () => {
    var input = '| th(scope="col") Name | th Count |\n| --- | --- |\n| a | 1 |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /th\(scope="col"\) Name/);
  });

  test('td with attrs', () => {
    var input = '| a |\n| --- |\n| td(class="mono") value |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /td\(class="mono"\) value/);
  });

  test('td with colspan', () => {
    var input = '| a | b |\n| --- | --- |\n| td(colspan="2") merged |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /td\(colspan="2"\) merged/);
  });

  test('tagged cell with nested parens in attrs passes through verbatim', () => {
    var input = '| a |\n| --- |\n| td(style="width:calc(100% - 2em)") value |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /td\(style="width:calc\(100% - 2em\)"\) value/);
  });

  test('tagged cell with no text', () => {
    var input = '| a |\n| --- |\n| td(class="empty") |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /td\(class="empty"\)/);
  });

  test('bare td tag with no content', () => {
    var input = '| a |\n| --- |\n| td |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /^\s+td$/m);
  });

  test('escaped \\th produces literal text', () => {
    var input = '| --- |\n| \\th is not a tag |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /td th is not a tag/);
  });

  test('escaped \\td produces literal text', () => {
    var input = '| --- |\n| \\td also literal |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /td td also literal/);
  });
});

describe('row attrs', () => {
  test('tr(attrs) before first pipe', () => {
    var input = '| a |\n| --- |\ntr(class="highlight") | value |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /tr\(class="highlight"\)/);
  });

  test('a bare tr before the first pipe remains the first data cell', () => {
    var result = tableFilter.filter('tr | value |', {});
    assert.strictEqual(
      result,
      'table\n  tbody\n    tr\n      td tr\n      td value',
    );
  });
});

describe('context-aware cell delimiters', () => {
  test('README publishes the top-level delimiter and escape contract', () => {
    assert.match(readme, /structural only at the top-level cell context/);
    assert.match(readme, /`\\\|` emits a literal pipe/);
    assert.match(readme, /`INVALID_TABLE_DELIMITER_CONTEXT`/);
  });

  test('pipes in quoted tagged-cell attributes remain in one cell', () => {
    var result = roundTrip(
      '| td(title="left|right" data-note=\'up|down\') value |',
    );
    var cells = collectNodes(result.ast, 'Tag').filter(
      (node) => node.name === 'td',
    );

    assert.strictEqual(cells.length, 1);
    assert.match(
      result.html,
      /<td title="left\|right" data-note="up\|down">value<\/td>/,
    );
  });

  test('pipes in balanced code and link shorthands remain cell content', () => {
    var result = roundTrip(
      '| `(left | right) | @(https://example.test/a|b linked) |',
    );
    var cells = collectNodes(result.ast, 'Tag').filter(
      (node) => node.name === 'td',
    );

    assert.strictEqual(cells.length, 2);
    assert.match(result.html, /<code>left \| right<\/code>/);
    assert.match(
      result.html,
      /<a href="https:\/\/example\.test\/a\|b">linked<\/a>/,
    );
  });

  test('a top-level escaped pipe is literal and HTML references still work', () => {
    var result = roundTrip('| left \\| right | left &#124; right |');
    var cells = collectNodes(result.ast, 'Tag').filter(
      (node) => node.name === 'td',
    );

    assert.strictEqual(cells.length, 2);
    assert.match(result.html, /<td>left \| right<\/td>/);
    assert.match(result.html, /<td>left &#124; right<\/td>/);
  });

  test('pipes survive row and separator attribute groups', () => {
    var result = roundTrip(
      'tr(title="row|title") | head |\n' +
        '| ---(title="column|title")--- |\n' +
        '| value |',
    );

    assert.match(result.html, /<col title="column\|title">/);
    assert.match(result.html, /<tr title="row\|title">/);
  });

  test('separator colgroups still use only top-level double pipes', () => {
    var result = roundTrip(
      '| left | right |\n' +
        '| ---(title="a||b")--- || --- |\n' +
        '| one || two |',
    );

    assert.strictEqual((result.html.match(/<colgroup>/g) || []).length, 2);
    assert.strictEqual(
      collectNodes(result.ast, 'Tag').filter((node) => node.name === 'td')
        .length,
      2,
    );
    assert.match(result.html, /<col title="a\|\|b">/);
  });

  test('mismatched and unclosed contexts fail at the authored character', () => {
    for (const input of ['| (left | right] |', '| "left | right |']) {
      const character = input.includes(']') ? ']' : '"';
      assert.throws(
        () => tableFilter.filter(input, {}),
        (failure) => {
          assert.strictEqual(
            failure.code,
            'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT',
          );
          assert.strictEqual(failure.line, 1);
          assert.strictEqual(failure.column, input.indexOf(character) + 1);
          assert.strictEqual(failure.source, input);
          return true;
        },
      );
    }
  });

  test('delimiter runs longer than a colgroup boundary are rejected', () => {
    assert.throws(
      () => tableFilter.filter('| a ||| b |', {}),
      (failure) => failure.code === 'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT',
    );
  });
});

describe('caption', () => {
  test('plain caption', () => {
    var input = 'caption System calls\n| Name |\n| --- |\n| read |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /caption System calls/);
  });

  test('caption with attrs', () => {
    var input =
      'caption(class="sr-only") System call reference\n| Name |\n| --- |\n| read |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /caption\(class="sr-only"\) System call reference/);
  });
});

describe('alignment', () => {
  test('left alignment :---', () => {
    var input = '| a |\n| :--- |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /col\(style="text-align:left"\)/);
  });

  test('right alignment ---:', () => {
    var input = '| a |\n| ---: |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /col\(style="text-align:right"\)/);
  });

  test('center alignment :---:', () => {
    var input = '| a |\n| :---: |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /col\(style="text-align:center"\)/);
  });

  test('no alignment ---', () => {
    var input = '| a |\n| --- |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /^\s*col$/m);
  });

  test('col attrs ---(class="mono")---', () => {
    var input = '| a |\n| ---(class="mono")--- |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /col\(class="mono"\)/);
  });

  test('alignment + col attrs :---(class="x")---:', () => {
    var input = '| a |\n| :---(class="x")---: |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /col\(style="text-align:center" class="x"\)/);
  });

  test('mixed alignment across columns', () => {
    var input = '| a | b | c |\n| :--- | ---: | :---: |\n| 1 | 2 | 3 |';
    var result = roundTrip(input);
    assert.match(result.src, /col\(style="text-align:left"\)/);
    assert.match(result.src, /col\(style="text-align:right"\)/);
    assert.match(result.src, /col\(style="text-align:center"\)/);
    assert.match(
      result.html,
      /<th scope="col" style="text-align:left">a<\/th><th scope="col" style="text-align:right">b<\/th><th scope="col" style="text-align:center">c<\/th>/,
    );
    assert.match(
      result.html,
      /<td style="text-align:left">1<\/td><td style="text-align:right">2<\/td><td style="text-align:center">3<\/td>/,
    );
  });

  test('alignment merges into explicit header and data cell styles', () => {
    var input =
      '| th(style="color:red") Heading |\n' +
      '| :---: |\n' +
      '| td(style="font-weight:bold") value |';
    var result = roundTrip(input);

    assert.match(
      result.html,
      /<th scope="col" style="text-align:center;color:red">Heading<\/th>/,
    );
    assert.match(
      result.html,
      /<td style="text-align:center;font-weight:bold">value<\/td>/,
    );
  });

  test('appended alignment preserves values terminated by the end of a cell head', () => {
    for (const raw of [
      '',
      '\t ',
      '""',
      'plain',
      'escaped\\ space',
      ...Array.from({length: 6}, (_, n) => 'C:' + '\\'.repeat(n)),
    ]) {
      const attrs = 'data-id=first data-path=' + raw;
      const expected = parse(lex('td(' + attrs + ')')).nodes[0].attrs.map(
        ({name, val}) => [name, val],
      );
      const table = roundTrip(
        '| th(' + attrs + ') Heading |\n| :--- |\n| td(' + attrs + ') Body |',
      );
      for (const tag of collectNodes(table.ast, 'Tag')) {
        if (tag.name !== 'th' && tag.name !== 'td') continue;
        assert.deepEqual(
          tag.attrs.map(({name, val}) => [name, val]),
          [
            ...(tag.name === 'th' ? [['scope', 'col']] : []),
            ...expected,
            ['style', 'text-align:left'],
          ],
          raw,
        );
      }
    }
  });

  test('a colspan advances alignment to the next represented column', () => {
    var input =
      '| a | b | c |\n' +
      '| :--- | ---: | :---: |\n' +
      '| td(colspan="2") merged | tail |';
    var result = roundTrip(input);

    assert.match(
      result.html,
      /<td colspan="2" style="text-align:left">merged<\/td><td style="text-align:center">tail<\/td>/,
    );
  });

  test('cell alignment follows occupied columns within each row group', () => {
    const cases = [
      [
        '| td(rowspan=2) left | first |\n| below |\n| reset | tail |',
        ['left', 'right', 'right', 'left', 'right'],
      ],
      [
        '| td(rowspan=2 colspan=2) wide | first |\n| below |\n| reset | middle | tail |',
        ['left', 'center', 'center', 'left', 'right', 'center'],
      ],
      [
        '| first | td(rowspan=2) middle | last |\n| next | after |',
        ['left', 'right', 'center', 'left', 'center'],
      ],
      [
        '| td(rowspan=0) left | first |\n| second |\n| third |\ntbody\n| reset | tail |',
        ['left', 'right', 'right', 'right', 'left', 'right'],
      ],
    ];
    for (const [body, expected] of cases) {
      const result = roundTrip('| :--- | ---: | :---: |\n' + body);
      const cells = collectNodes(result.ast, 'Tag').filter(
        (node) => node.name === 'td',
      );
      assert.deepStrictEqual(
        cells.map(
          (node) => node.attrs.find((attr) => attr.name === 'style')?.val,
        ),
        expected.map((align) => 'text-align:' + align),
      );
    }
    const result = roundTrip(
      '| th(rowspan=0) Heading | Other |\n| :--- | ---: |\n| body | tail |',
    );
    assert.deepStrictEqual(
      collectNodes(result.ast, 'Tag')
        .filter((node) => node.name === 'td')
        .map((node) => node.attrs.find((attr) => attr.name === 'style').val),
      ['text-align:left', 'text-align:right'],
    );
  });

  test('column span attributes expand alignment using HTML numeric defaults and caps', () => {
    for (const [raw, span] of [
      ['2', 2],
      ['02', 2],
      ['+2', 2],
      ['2suffix', 2],
      [' 2', 2],
      ['\\t2', 2],
      ['0', 1],
      ['-1', 1],
      ['bad', 1],
      ['\u00a02', 1],
      ['1001', 1000],
      ['99999999999999999999999', 1000],
    ]) {
      for (const boundary of ['|', '||']) {
        const row =
          '| ' +
          Array.from({length: span + 2}, (_, i) => 'cell' + i).join(' | ') +
          ' |';
        const result = roundTrip(
          row + `\n| :---(span="${raw}")--- ${boundary} ---: |\n` + row,
        );
        for (const tag of ['th', 'td']) {
          const cells = collectNodes(result.ast, 'Tag').filter(
            (node) => node.name === tag,
          );
          const alignments = cells.map(
            (node) => node.attrs.find((attr) => attr.name === 'style')?.val,
          );
          assert.deepStrictEqual(
            alignments,
            [
              ...Array(span).fill('text-align:left'),
              'text-align:right',
              undefined,
            ],
            raw,
          );
        }
      }
    }
  });
});

describe('colgroup boundaries', () => {
  test('|| creates separate colgroups', () => {
    var input =
      '| a | b | c | d |\n| :--- | ---: || :--- | :---: |\n| 1 | 2 | 3 | 4 |';
    var result = tableFilter.filter(input, {});
    var colgroups = result.match(/colgroup/g);
    assert.strictEqual(colgroups.length, 2);
  });

  test('|| in data rows treated as |', () => {
    var input =
      '| a | b || c | d |\n| --- | --- || --- | --- |\n| 1 | 2 || 3 | 4 |';
    var result = tableFilter.filter(input, {});
    var tds = result.match(/td /g);
    assert.strictEqual(tds.length, 4);
  });

  test('|| collapses to | in a data row (no separator) — no empty cell', () => {
    // Isolated data-row test: with no separator row, `||` must produce two
    // non-empty cells, not three cells with an empty middle one. Asserting the
    // full tbody pins the behavior the test above only names.
    var input = '| a || b |';
    var result = tableFilter.filter(input, {});
    assert.strictEqual(
      result,
      'table\n  tbody\n    tr\n      td a\n      td b',
    );
  });
});

describe('ragged row widths', () => {
  test('short and long rows are emitted without padding or truncation', () => {
    var input =
      '| first | second |\n' +
      '| :--- | ---: |\n' +
      '| short |\n' +
      '| one | two | excess |';
    var result = roundTrip(input);

    assert.match(
      result.html,
      /<tr><td style="text-align:left">short<\/td><\/tr>/,
    );
    assert.match(
      result.html,
      /<tr><td style="text-align:left">one<\/td><td style="text-align:right">two<\/td><td>excess<\/td><\/tr>/,
    );
  });

  test('later dash separators do not redefine the first column shape', () => {
    var input =
      '| heading |\n' +
      '| :--- |\n' +
      '| first body |\n' +
      '| ---: | :---: |\n' +
      '| left | excess |';
    var result = roundTrip(input);

    assert.strictEqual((result.html.match(/<col(?=[ >])/g) || []).length, 1);
    assert.match(
      result.html,
      /<tr><td style="text-align:left">left<\/td><td>excess<\/td><\/tr>/,
    );
  });
});

describe('table structure', () => {
  test('second --- separator starts new tbody', () => {
    var input = '| a |\n| --- |\n| b |\n| --- |\n| c |';
    var result = tableFilter.filter(input, {});
    var tbodies = result.match(/tbody/g);
    assert.strictEqual(tbodies.length, 2);
  });

  test('=== separator starts tfoot', () => {
    var input = '| a |\n| --- |\n| b |\n| === |\n| c |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /tfoot\n\s+tr\n\s+td c/);
  });

  test('=== without --- produces tbody and tfoot, not thead', () => {
    var input = '| a |\n| === |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.doesNotMatch(result, /thead/);
    assert.doesNotMatch(result, /colgroup/);
    assert.match(result, /tbody\n\s+tr\n\s+td a/);
    assert.match(result, /tfoot\n\s+tr\n\s+td b/);
  });

  test('second --- creates only one colgroup', () => {
    var input = '| a |\n| --- |\n| b |\n| --- |\n| c |';
    var result = tableFilter.filter(input, {});
    var colgroups = result.match(/colgroup/g);
    assert.strictEqual(colgroups.length, 1);
  });

  test('multiple === throws error', () => {
    var input = '| a |\n| --- |\n| b |\n| === |\n| c |\n| === |\n| d |';
    assert.throws(() => tableFilter.filter(input, {}), /===.*once/i);
  });

  test('--- after === throws error', () => {
    var input = '| a |\n| --- |\n| b |\n| === |\n| c |\n| --- |\n| d |';
    assert.throws(() => tableFilter.filter(input, {}), /---.*after.*===/i);
  });

  test('mixed --- and === in same row throws error', () => {
    assert.throws(
      () => tableFilter.filter('| --- | === |', {}),
      /[Mm]ixed separator/,
    );
  });

  test('one- and two-character dash or equals cells remain data', () => {
    ['-', '--', '=', '=='].forEach((value) => {
      var result = tableFilter.filter('| ' + value + ' |', {});
      assert.strictEqual(result, 'table\n  tbody\n    tr\n      td ' + value);
    });

    assert.strictEqual(
      tableFilter.filter('| - | = |', {}),
      'table\n  tbody\n    tr\n      td -\n      td =',
    );
  });

  test('three-character dash and equals cells remain section separators', () => {
    assert.throws(() => tableFilter.filter('| --- |', {}), /no.*data.*rows/i);
    assert.throws(
      () => tableFilter.filter('| === |', {}),
      /pending tfoot has no rows/i,
    );
  });
});

describe('box drawing normalization', () => {
  test('structural glyphs preserve attribute, caption and inline payload bytes', () => {
    const payload = '│ ║ ─ ═ ┼ ╬';
    for (const delimiter of ['|', '│', '║']) {
      const row = (cells) =>
        delimiter + ' ' + cells.join(' ' + delimiter + ' ') + ' ' + delimiter;
      const body =
        'caption(title="' +
        payload +
        '") Caption | ' +
        payload +
        '\n' +
        row(['───(title="' + payload + '")───', '───']) +
        '\n' +
        row([
          'td(title="' + payload + '") `(code ' + payload + ')',
          '*(rich ' + payload + ')',
        ]);
      const result = roundTrip(body);
      for (const name of ['caption', 'col', 'td']) {
        const node = collectNodes(result.ast, 'Tag').find(
          (node) => node.name === name,
        );
        assert.equal(
          node.attrs.find((attr) => attr.name === 'title').val,
          payload,
        );
      }
      assert.ok(result.html.includes('Caption | ' + payload + '</caption>'));
      assert.ok(result.html.includes('<code>code ' + payload + '</code>'));
      assert.ok(result.html.includes('<strong>rich ' + payload + '</strong>'));
    }
  });

  test('delimiter diagnostics retain authored columns after glyph width changes', () => {
    for (const inline of [
      '║ one ║ two ║ (bad] ║',
      '| left \\║ right | (bad] |',
      '║ left \\║ right ║ two ║ (bad] ║',
      'tr(class="x") | left \\║ right ║ (bad] |',
    ])
      for (const body of [inline, '(See ' + inline + ')']) {
        const source = 'main\n  :table\n      ' + body;
        assert.throws(
          () => applyTableSource(source, undefined, 'glyph-map.pg'),
          (err) => {
            assert.equal(err.code, 'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT');
            assert.equal(err.filename, 'glyph-map.pg');
            assert.equal(err.line, 3);
            assert.equal(err.column, 7 + body.indexOf(']'));
            assert.equal(err.source, source);
            return true;
          },
        );
      }
  });

  test('box glyphs inside ASCII-delimited cells remain literal payload', () => {
    var input =
      '| Glyphs |\n| --- |\n| vertical │ horizontal ─═ junctions ┼╬ corners ┌┘ |';
    var result = roundTrip(input);

    assert.match(
      result.html,
      /<td>vertical │ horizontal ─═ junctions ┼╬ corners ┌┘<\/td>/,
    );
    assert.strictEqual(
      collectNodes(result.ast, 'Tag').filter((node) => node.name === 'td')
        .length,
      1,
    );
  });

  test('a backslash preserves an ambiguous delimiter inside a box row', () => {
    var input =
      '┌───────────┐\n│ Glyph     │\n├───────────┤\n│ left \\│ right │\n└───────────┘';
    var result = roundTrip(input);

    assert.match(result.html, /<td>left │ right<\/td>/);
    assert.doesNotMatch(result.html, /\\│/);
    assert.strictEqual(
      collectNodes(result.ast, 'Tag').filter((node) => node.name === 'td')
        .length,
      1,
    );
  });

  test('caption and attribute payload is not normalized as box structure', () => {
    var input =
      'caption(title="│ ─ ═ ┼ ╬ ┌ ┘") Glyphs ┬ ┴\n' +
      '| td(title="│ ─ ═ ┼ ╬ ┌ ┘") value |';
    var result = roundTrip(input);

    assert.match(result.src, /caption\(title="│ ─ ═ ┼ ╬ ┌ ┘"\) Glyphs ┬ ┴/);
    assert.match(result.src, /td\(title="│ ─ ═ ┼ ╬ ┌ ┘"\) value/);
    assert.match(
      result.html,
      /<caption title="│ ─ ═ ┼ ╬ ┌ ┘">Glyphs ┬ ┴<\/caption>/,
    );
    assert.match(result.html, /<td title="│ ─ ═ ┼ ╬ ┌ ┘">value<\/td>/);
  });

  test('an escaped double vertical stays data in a mixed ASCII row', () => {
    var result = roundTrip('| --- |\n| left \\║ right |');

    assert.match(result.html, /<td>left ║ right<\/td>/);
    assert.strictEqual(
      collectNodes(result.ast, 'Tag').filter((node) => node.name === 'td')
        .length,
      1,
    );
  });

  test('│ normalizes to |', () => {
    var input = '│ a │ b │\n│ --- │ --- │\n│ 1 │ 2 │';
    var result = tableFilter.filter(input, {});
    assert.match(result, /thead/);
    assert.match(result, /tbody/);
  });

  test('║ normalizes to ||', () => {
    var input =
      '| a | b ║ c | d |\n| --- | --- ║ --- | --- |\n| 1 | 2 ║ 3 | 4 |';
    var result = tableFilter.filter(input, {});
    var colgroups = result.match(/colgroup/g);
    assert.strictEqual(colgroups.length, 2);
  });

  test('─ normalizes to -', () => {
    var input = '| a |\n| ─── |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /thead/);
  });

  test('═ normalizes to =', () => {
    var input = '| a |\n| --- |\n| b |\n| ═══ |\n| c |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /tfoot/);
  });

  test('full box drawing table with junctions', () => {
    var input =
      '┌──────┬──────┐\n│ Name │ Type │\n├──────┼──────┤\n│ fd   │ int  │\n└──────┴──────┘';
    var result = tableFilter.filter(input, {});
    assert.match(result, /thead/);
    assert.match(result, /th\(scope="col"\) Name/);
    assert.match(result, /td fd/);
  });

  test('╠, ╣, and ╬ preserve double-line colgroup boundaries', () => {
    var input = '| a | b |\n╠───╬───╣\n| 1 | 2 |';
    assert.strictEqual(
      tableFilter.filter(input, {}),
      'table\n' +
        '  colgroup\n    col\n' +
        '  colgroup\n    col\n' +
        '  thead\n    tr\n      th(scope="col") a\n      th(scope="col") b\n' +
        '  tbody\n    tr\n      td 1\n      td 2',
    );
  });
});

describe('section markers', () => {
  test('thead(attrs) applies attrs to thead', () => {
    var input = 'thead(class="sticky")\n| a |\n| --- |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /thead\(class="sticky"\)/);
  });

  test('tbody(attrs) applies attrs to tbody', () => {
    var input = '| a |\n| --- |\ntbody(class="primary")\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /tbody\(class="primary"\)/);
  });

  test('tfoot(attrs) applies attrs to tfoot', () => {
    var input = '| a |\n| --- |\n| b |\ntfoot(class="totals")\n| c |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /tfoot\(class="totals"\)/);
  });

  test('section markers without separators', () => {
    var input = 'thead\n| a |\ntbody\n| b |\ntfoot\n| c |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /thead\n/);
    assert.match(result, /th\(scope="col"\) a/);
    assert.match(result, /tbody\n/);
    assert.match(result, /td b/);
    assert.match(result, /tfoot\n/);
    assert.match(result, /td c/);
  });

  test('section marker after untagged rows uses tbody, not thead', () => {
    var input = '| a |\ntbody\n| b |';
    var result = tableFilter.filter(input, {});
    assert.doesNotMatch(result, /thead/);
    assert.match(result, /td a/);
    assert.match(result, /td b/);
  });

  test('thead marker followed by --- preserves thead', () => {
    var input = 'thead\n| a |\n| --- |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /thead\n\s+tr\n\s+th\(scope="col"\) a/);
    assert.match(result, /tbody\n\s+tr\n\s+td b/);
  });

  test('tfoot marker then === throws error', () => {
    var input = '| a |\n| --- |\ntfoot\n| b |\n| === |\n| c |';
    // The === appears exactly once, so the message must name the real cause
    // (a tfoot marker already opened the foot), not "=== can only appear once".
    assert.throws(
      () => tableFilter.filter(input, {}),
      /===.*follow.*tfoot|tfoot.*===/i,
    );
  });
});

describe('inline cell contexts', () => {
  test('literal reference names and adjacent expressions keep their own pipes', () => {
    // References await document resolution. Compare their public names and
    // labels here, and render the independent expressions beside them.
    function contents(tag) {
      return tag.block.nodes.map((node) =>
        node.type === 'ReferenceLink' || node.type === 'ReferenceImage'
          ? [node.type, node.name, render(node.block)]
          : render(node),
      );
    }

    for (const [reference, expected, sibling, html] of [
      [
        '@[k@[x]',
        ['ReferenceLink', 'k@[x', ''],
        '#(b: :text:verbatim left|right])',
        '<b>left|right]</b>',
      ],
      [
        '@[k@[x\\]#(:text(filename=x) left|right]',
        ['ReferenceLink', 'k@[x]#(:text(filename=x)', 'left|right'],
        '`(]|code)',
        '<code>]|code</code>',
      ],
      [
        '![k@[x]',
        ['ReferenceImage', 'k@[x', ''],
        '#(b(title="]|title") left|right])',
        '<b title="]|title">left|right]</b>',
      ],
      [
        '![k@[x\\]w*(left|right]',
        ['ReferenceImage', 'k@[x]w*(left|right', ''],
        '!(icon)(title="]|alt")',
        '<img src="icon" alt="" title="]|alt">',
      ],
    ]) {
      const body = reference + sibling;
      const ordinary = contents(applyTableSource('p ' + body).nodes[0]);
      assert.deepEqual(ordinary, [expected, html], body);
      const folded = 'p.\r\n  ' + body.replace(' ', '\r\n    ');
      assert.deepEqual(
        contents(applyTableSource(folded).nodes[0]),
        ordinary,
        folded,
      );

      for (const pipe of ['|', '│']) {
        const row = (...cells) =>
          ['  ' + pipe, cells.join(' ' + pipe + ' '), pipe].join(' ');
        const source = [
          ':table',
          row(body, 'tail'),
          row(reference, sibling, 'tail'),
        ].join('\r\n');
        const rows = collectNodes(applyTableSource(source), 'Tag')
          .filter((tag) => tag.name === 'tr')
          .map((tr) => tr.block.nodes.map(contents));
        assert.deepEqual(
          rows,
          [
            [ordinary, ['tail']],
            [[expected], [html], ['tail']],
          ],
          source,
        );
      }
    }
  });

  test('a closed name exposes an unfinished expression in the same cell', () => {
    for (const [body, opener] of [
      ['@[k@[x]#(:text(filename=x) left|right]`(]|code)', '#('],
      ['![k@[x]w*(left|right]!(icon)(title="]|alt")', '*('],
    ]) {
      const source = 'p ' + body;
      assert.throws(() => applyTableSource(source), {
        code: 'PUGNEUM:NO_END_BRACKET',
        line: 1,
        column:
          opener === '#(' ? source.length + 1 : source.indexOf(opener) + 1,
        source,
      });
      for (const pipe of ['|', '│']) {
        const row = [pipe, body, pipe, 'tail', pipe].join(' ');
        assert.throws(() => tableFilter.filter(row), {
          code: 'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT',
          line: 1,
          column: row.indexOf(opener) + 2,
          source: row,
        });
      }
    }
  });

  test('word apostrophes preserve quoted and grouped cell boundaries', () => {
    for (const delimiter of ['|', '│']) {
      for (const name of [
        'Ada',
        'André',
        'André'.normalize('NFD'),
        'नदी',
        '𐐀',
      ]) {
        for (const [left, right] of [
          ["'", "'"],
          ['(', ')'],
        ]) {
          const cell = left + name + "'s choice: A " + delimiter + ' B' + right;
          const row = [delimiter, cell, delimiter, 'next', delimiter].join(' ');
          assert.equal(
            roundTrip(row).html,
            '<table><tbody><tr><td>' +
              cell +
              '</td><td>next</td></tr></tbody></table>',
          );
        }
      }
    }
    assert.equal(
      roundTrip("| 'first'| plain\\|pipe |").html,
      "<table><tbody><tr><td>'first'</td><td>plain|pipe</td></tr></tbody></table>",
    );
  });

  test('tagged prose, grouped contractions and whole-cell quotes retain inline grammar', () => {
    const prose = "(See *(don't | mind))";
    for (const tag of ['td', 'th']) {
      const result = roundTrip('| ' + tag + ' ' + prose + ' | next |');
      assert.equal(
        result.html,
        '<table><tbody><tr><' +
          tag +
          ">(See <strong>don't | mind</strong>)</" +
          tag +
          '><td>next</td></tr></tbody></table>',
      );
    }
    for (const body of [
      "(It's *(important | urgent))",
      "(Éléonore's *(important | urgent))",
      "(authors' *(important | urgent))",
      'caption ' + prose,
      'thead ' + prose,
      'tbody' + prose,
      'tfoot' + prose,
      'tr' + prose,
      '"Read #(span(title="A|B") docs)"',
      "'Read #(span(title='A|B') docs)'",
      '"See !("a|b.png" alternative)"',
    ]) {
      const ordinary = render(parse(lex('p ' + body))).slice(3, -4);
      for (const [open, close] of [
        ['| ', ' |'],
        ['│ ', ' │'],
      ]) {
        const result = roundTrip(open + body + ' | next' + close);
        assert.equal(
          result.html,
          '<table><tbody><tr><td>' +
            ordinary +
            '</td><td>next</td></tr></tbody></table>',
          body,
        );
      }
    }
  });

  test('rich prose and literal payloads match ordinary inline content', () => {
    for (const body of [
      "*(don't stop | keep going)",
      "@(/target don't stop | continue)",
      '`([ { " | code)',
      "?(term don't | expand)",
      '!(image.png [ " | alt)',
      '#(span(title="left|right") don\'t | stop)',
      '*(nested `(a[ | b) and #(i(title=")|") word))',
    ]) {
      const direct = render(parse(lex('p ' + body)));
      const result = roundTrip('| ' + body + ' | tail |');
      assert.equal(
        result.html,
        '<table><tbody><tr><td>' +
          direct.slice(3, -4) +
          '</td><td>tail</td></tr></tbody></table>',
        body,
      );
    }
  });
});

describe('edge cases', () => {
  test('empty cells', () => {
    var input = '| a |  | c |\n| --- | --- | --- |\n|  | b |  |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /th\(scope="col"\) a\n/);
    assert.match(result, /th\(scope="col"\)\n/);
    assert.match(result, /td\n/);
    assert.match(result, /td b\n/);
  });

  test('single column table', () => {
    var input = '| Name |\n| --- |\n| Alice |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /th\(scope="col"\) Name/);
    assert.match(result, /td Alice/);
  });

  test('no header (no separator)', () => {
    var input = '| a | b |\n| c | d |';
    var result = tableFilter.filter(input, {});
    assert.doesNotMatch(result, /thead/);
    assert.match(result, /tbody/);
    var ths = result.match(/\bth\b/g);
    assert.strictEqual(ths, null);
  });

  test('only whitespace lines are skipped', () => {
    var input = '\n\n| a |\n| --- |\n| b |\n\n';
    var result = tableFilter.filter(input, {});
    assert.match(result, /th\(scope="col"\) a/);
    assert.match(result, /td b/);
  });

  test('a quoted whole-cell pipe is content', () => {
    assert.strictEqual(
      tableFilter.filter('| "left|right" |', {}),
      'table\n  tbody\n    tr\n      td "left|right"',
    );
  });

  test('an HTML character reference supplies a rendered literal pipe', () => {
    var result = roundTrip('| left&#124;right |');
    assert.match(result.html, /<td>left&#124;right<\/td>/);
  });
});

describe('public input validation', () => {
  test('table attributes retain authored interpolation escapes through serialization', () => {
    for (let count = 0; count <= 5; count++) {
      const value = '\\'.repeat(count) + '#{q}';
      const source = ':table(title="' + value + '")\n  | cell |';
      const callbacks = [
        () => roundTrip('| cell |', {title: value}).html,
        () => render(applyTableSource(source)),
        () => roundTrip('| td(title="' + value + '") cell |').html,
      ];
      for (const callback of callbacks) {
        if (count % 2 === 0) {
          assert.throws(callback, {
            code: 'PUGNEUM:INTERPOLATION_IN_TABLE_HEAD',
          });
        } else {
          assert.ok(
            callback().includes(
              'title="' + '\\'.repeat(Math.floor(count / 2)) + '#{q}"',
            ),
          );
        }
      }
    }
    const authored = ':table(title="\\\\#{q}")\n  | cell |';
    assert.ok(
      render(applyTableSource(authored, {title: '\\#{q}'})).includes(
        'title="#{q}"',
      ),
    );
  });

  test('requires the table body to be a string', () => {
    [undefined, null, false, 0, 0n, {}, [], function () {}].forEach((value) => {
      assert.throws(
        () => tableFilter.filter(value, {}),
        (err) => {
          assert.strictEqual(err.code, 'PUGNEUM:INVALID_TABLE_INPUT');
          assert.match(err.msg, /body must be a string/i);
          return true;
        },
      );
    });
  });

  test('defaults omitted attributes to an empty option bag', () => {
    assert.strictEqual(
      tableFilter.filter('| value |'),
      'table\n  tbody\n    tr\n      td value',
    );
  });

  test('requires attributes to be a non-null, non-array object', () => {
    [null, false, 0, 0n, '', 'attrs', [], function () {}].forEach((value) => {
      assert.throws(
        () => tableFilter.filter('| value |', value),
        (err) => {
          assert.strictEqual(err.code, 'PUGNEUM:INVALID_TABLE_ATTRIBUTES');
          assert.match(err.msg, /attributes must be an object/i);
          return true;
        },
      );
    });
  });

  test('accepts null-prototype and frozen attribute objects', () => {
    var nullPrototype = Object.create(null);
    nullPrototype.compact = true;
    assert.match(tableFilter.filter('| value |', nullPrototype), /compact/);
    assert.match(
      tableFilter.filter('| value |', Object.freeze({compact: true})),
      /compact/,
    );
  });
});

describe('errors', () => {
  test('nested identity and transformed input diagnostics use coherent body sources', () => {
    const body = '| first |\n| (bad] |';
    for (const chain of ['', ':identity']) {
      const source =
        'main\n  :table' + chain + '\n    ' + body.replaceAll('\n', '\n    ');
      const options = {filename: 'nested-table.pg', source};
      assert.throws(
        () =>
          applyFilters(
            parse(lex(source, options), options),
            {
              table: tableFilter,
              identity: {type: 'html', filter: (input) => input},
            },
            options,
          ),
        (err) => {
          assert.equal(err.filename, options.filename);
          assert.equal(err.source, source);
          assert.equal(err.line, 4);
          assert.equal(err.column, 11);
          return true;
        },
      );
    }
    const source = ':table:changed\n  unrelated';
    const options = {filename: 'transformed.pg', source};
    assert.throws(
      () =>
        applyFilters(
          parse(lex(source, options), options),
          {
            table: tableFilter,
            changed: {type: 'html', filter: () => body},
          },
          options,
        ),
      (err) => {
        assert.ok(
          err.filename.startsWith(
            '<filter table input from transformed.pg:1:1>',
          ),
        );
        assert.equal(err.source, body);
        assert.equal(err.line, 2);
        assert.equal(err.column, 7);
        return true;
      },
    );
  });

  test('empty filter body', () => {
    assert.throws(
      () => tableFilter.filter('', {}),
      (err) => {
        assert.strictEqual(err.code, 'PUGNEUM:EMPTY_TABLE');
        assert.strictEqual(err.line, 1);
        assert.strictEqual(err.column, 1);
        return true;
      },
    );
  });

  test('whitespace-only body', () => {
    assert.throws(
      () => tableFilter.filter('   \n   \n', {}),
      (err) => {
        assert.strictEqual(err.code, 'PUGNEUM:EMPTY_TABLE');
        assert.strictEqual(err.line, 1);
        assert.strictEqual(err.column, 1);
        return true;
      },
    );
  });

  test('separator-only table throws error', () => {
    assert.throws(
      () => tableFilter.filter('| --- | --- |', {}),
      (err) => {
        assert.strictEqual(err.code, 'PUGNEUM:TABLE_WITHOUT_ROWS');
        assert.strictEqual(err.line, 1);
        assert.strictEqual(err.column, 1);
        return true;
      },
    );
  });

  test('grammar failures retain exact caller lines and source frames', () => {
    var cases = [
      {
        body: '| head |\n| --- | === |\n| body |',
        code: 'PUGNEUM:MIXED_TABLE_SEPARATOR',
        bodyLine: 2,
      },
      {
        body: '| a |\n| --- |\n| b |\n| === |\n| c |\n| === |\n| d |',
        code: 'PUGNEUM:DUPLICATE_TABLE_SECTION',
        bodyLine: 6,
      },
      {
        body: '| a |\n| === |\n| b |\n| --- |\n| c |',
        code: 'PUGNEUM:INVALID_TABLE_SECTION_ORDER',
        bodyLine: 4,
      },
      {
        body: 'tfoot\n| foot |\nthead\n| head |',
        code: 'PUGNEUM:INVALID_TABLE_SECTION_ORDER',
        bodyLine: 3,
      },
      {
        body: 'tfoot\n| foot |\n| --- |\n| body |',
        code: 'PUGNEUM:INVALID_TABLE_SECTION_ORDER',
        bodyLine: 3,
      },
      {
        body: 'tfoot\n| foot |\n| === |\n| body |',
        code: 'PUGNEUM:INVALID_TABLE_SECTION_ORDER',
        bodyLine: 3,
      },
      {
        body: 'thead\n| head |\nthead\n| head 2 |',
        code: 'PUGNEUM:DUPLICATE_TABLE_SECTION',
        bodyLine: 3,
      },
      {
        body: 'tfoot\n| foot |\ntfoot\n| foot 2 |',
        code: 'PUGNEUM:DUPLICATE_TABLE_SECTION',
        bodyLine: 3,
      },
      {
        body: 'thead\ntbody\n| body |',
        code: 'PUGNEUM:EMPTY_TABLE_SECTION',
        bodyLine: 2,
      },
      {
        body: '| body |\n| === |',
        code: 'PUGNEUM:EMPTY_TABLE_SECTION',
        bodyLine: 2,
      },
      {
        body: '| body |\n| === |\nthead\n| head |',
        code: 'PUGNEUM:EMPTY_TABLE_SECTION',
        bodyLine: 3,
      },
      {
        body: '| --- |',
        code: 'PUGNEUM:TABLE_WITHOUT_ROWS',
        bodyLine: 1,
      },
      {
        body: 'tr(class="lost") | --- |',
        code: 'PUGNEUM:INVALID_TABLE_SEPARATOR_ATTRIBUTES',
        bodyLine: 1,
      },
      {
        body: 'tr(class="lost") | === |',
        code: 'PUGNEUM:INVALID_TABLE_SEPARATOR_ATTRIBUTES',
        bodyLine: 1,
      },
      {
        body: '| kept |\nmissing delimiter',
        code: 'PUGNEUM:INVALID_TABLE_LINE',
        bodyLine: 2,
      },
      {
        body: 'thead(class="x") trailing text\n| kept |',
        code: 'PUGNEUM:INVALID_TABLE_LINE',
        bodyLine: 1,
      },
      {
        body: '┏━━━━┓\n| kept |',
        code: 'PUGNEUM:INVALID_TABLE_LINE',
        bodyLine: 1,
      },
      {
        body: '| head |\n| --- |\n| td(title="#{q}") value |',
        code: 'PUGNEUM:INTERPOLATION_IN_TABLE_HEAD',
        bodyLine: 3,
      },
      {
        body: '| head |\n| :---(style="a" style="b")---: |\n| body |',
        code: 'PUGNEUM:DUPLICATE_TABLE_ATTRIBUTE',
        bodyLine: 2,
      },
    ];

    cases.forEach((fixture) => {
      var source =
        'main\n  :table\n' +
        fixture.body
          .split('\n')
          .map((line) => '    ' + line)
          .join('\n');
      var expectedLine = fixture.bodyLine + 2;
      assert.throws(
        () => applyTableSource(source, undefined, 'located-table.pg'),
        (err) => {
          assert.strictEqual(err.code, fixture.code);
          assert.strictEqual(err.filename, 'located-table.pg');
          assert.strictEqual(err.line, expectedLine);
          assert.strictEqual(err.column, 5);
          assert.strictEqual(err.source, source);
          assert.match(err.message, new RegExp('>\\s*' + expectedLine + '\\|'));
          return true;
        },
      );
    });
  });

  test('a blockless table error points at its invocation', () => {
    var source = 'main\n  :table';
    assert.throws(
      () => applyTableSource(source, undefined, 'located-table.pg'),
      (err) => {
        assert.strictEqual(err.code, 'PUGNEUM:EMPTY_TABLE');
        assert.strictEqual(err.filename, 'located-table.pg');
        assert.strictEqual(err.line, 2);
        assert.strictEqual(err.column, 3);
        assert.strictEqual(err.source, source);
        return true;
      },
    );
  });

  test('blank lines and retained indentation map to physical coordinates', () => {
    var source = 'main\n  :table\n\n    | head |\n\n      | --- | === |';
    assert.throws(
      () => applyTableSource(source, undefined, 'located-table.pg'),
      (err) => {
        assert.strictEqual(err.code, 'PUGNEUM:MIXED_TABLE_SEPARATOR');
        assert.strictEqual(err.filename, 'located-table.pg');
        assert.strictEqual(err.line, 6);
        assert.strictEqual(err.column, 7);
        assert.strictEqual(err.source, source);
        return true;
      },
    );
  });

  test('programmatic table attributes fail at the invocation location', () => {
    var source = 'main\n  :table\n    | a |';
    assert.throws(
      () => applyTableSource(source, {'x/y': true}, 'located-table.pg'),
      (err) => {
        assert.strictEqual(err.code, 'PUGNEUM:INVALID_TABLE_ATTRIBUTE_NAME');
        assert.strictEqual(err.filename, 'located-table.pg');
        assert.strictEqual(err.line, 2);
        assert.strictEqual(err.column, 3);
        assert.strictEqual(err.source, source);
        return true;
      },
    );
  });
});

// A ')' inside a quoted attribute value (calc(), url(), rgb()) used to truncate
// the old `\([^)]*\)` regexes, silently dropping or misparsing the construct.
// Balanced-paren scanning fixes all five sites; each output must also re-lex.
describe('balanced parens in attribute groups', () => {
  test('an unquoted backslash cannot hide the lexer closing paren', () => {
    var input = '| --- |\n| td(title=x\\)) value |';
    var result = roundTrip(input);

    assert.match(result.src, /^\s+td td\(title=x\\\)\) value$/m);
    assert.match(result.html, /<td>td\(title=x\\\)\) value<\/td>/);
  });

  test('caption(style="calc(...)") is recognized, not dropped', () => {
    var input =
      'caption(style="width:calc(100% - 1em)") Title\n| a |\n| --- |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /caption\(style="width:calc\(100% - 1em\)"\) Title/);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('thead(style="calc(...)") marker keeps its attrs', () => {
    var input = 'thead(style="width:calc(1px)")\n| a |\n| --- |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /thead\(style="width:calc\(1px\)"\)/);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('tbody(style="calc(...)") marker keeps its attrs', () => {
    var input = '| a |\n| --- |\ntbody(style="width:calc(1px)")\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /tbody\(style="width:calc\(1px\)"\)/);
  });

  test('tr(style="calc(...)") prefix is recognized, not leaked into a cell', () => {
    var input = '| a |\n| --- |\ntr(style="width:calc(100% - 2em)") | v |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /tr\(style="width:calc\(100% - 2em\)"\)/);
    // The literal tr(...) must not appear as cell text.
    assert.doesNotMatch(result, /td tr\(/);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('separator ---(style="calc(...)")--- is recognized as a separator', () => {
    var input = '| a |\n| ---(style="width:calc(1px)")--- |\n| b |';
    var result = tableFilter.filter(input, {});
    // Not demoted to a data row: a thead/colgroup must appear.
    assert.match(result, /thead/);
    assert.match(result, /col\(style="width:calc\(1px\)"\)/);
    assert.doesNotMatch(result, /td ---/);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('a long run of unbalanced ( fails in linear time', () => {
    // The old `\([^)]*\)` regexes backtracked O(n^2): ~80 KB stalled >10 s.
    var input = '| --- |\n| ' + '('.repeat(200000) + ' |';
    var t0 = Date.now();
    assert.throws(
      () => tableFilter.filter(input, {}),
      (failure) => failure.code === 'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT',
    );
    var elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, 'took ' + elapsed + 'ms (expected linear)');
  });
});

// formatAttrs emits Pugneum source the filterer re-lexes; it must escape
// backslashes (not just quotes) and reject keys that are not lexable names.
describe('formatAttrs serialization', () => {
  test('a value ending in a backslash re-lexes (no NO_END_BRACKET)', () => {
    var input = '| a |\n| --- |\n| b |';
    var result = tableFilter.filter(input, {'data-path': 'C:\\'});
    assert.match(result, /^table\(data-path="C:\\\\"\)/);
    assert.doesNotThrow(() => roundTrip(input, {'data-path': 'C:\\'}));
  });

  test('a value with backslash-quote re-lexes', () => {
    var attrs = {title: 'a\\"b'};
    var result = roundTrip('| a |\n| --- |\n| b |', attrs);
    var table = collectNodes(result.ast, 'Tag').find(
      (node) => node.name === 'table',
    );
    assert.strictEqual(
      result.src.split('\n')[0],
      String.raw`table(title="a\\\"b")`,
    );
    assert.deepStrictEqual(
      table.attrs.map(({name, val}) => ({name, val})),
      [{name: 'title', val: attrs.title}],
    );
    assert.match(result.html, /^<table title="a\\&quot;b">/);
  });

  test('a boolean compact option survives source, AST, and HTML', () => {
    var result = roundTrip('| a |\n| --- |\n| b |', {compact: true});
    var table = collectNodes(result.ast, 'Tag').find(
      (node) => node.name === 'table',
    );
    assert.strictEqual(result.src.split('\n')[0], 'table(compact)');
    assert.deepStrictEqual(
      table.attrs.map(({name, val}) => ({name, val})),
      [{name: 'compact', val: true}],
    );
    assert.match(result.html, /^<table compact>/);
  });

  test('a key that is not a lexable attribute name is rejected', () => {
    assert.throws(
      () =>
        tableFilter.filter('| a |\n| --- |\n| b |', {'x) tr.injected(': true}),
      (err) => {
        assert.strictEqual(err.code, 'PUGNEUM:INVALID_TABLE_ATTRIBUTE_NAME');
        assert.match(err.msg, /invalid table filter attribute name/i);
        return true;
      },
    );
  });

  test('lexer-forbidden programmatic keys fail at the table boundary', () => {
    ['x/y', 'x>y', 'x\0y'].forEach((key) => {
      assert.throws(
        () => applyTableThroughFilterer({[key]: 'value'}),
        (err) => {
          assert.strictEqual(err.code, 'PUGNEUM:INVALID_TABLE_ATTRIBUTE_NAME');
          assert.strictEqual(
            err.msg,
            'invalid table filter attribute name: ' + JSON.stringify(key),
          );
          assert.strictEqual(err.filename, 'table-option.pg');
          assert.strictEqual(err.line, 1);
          assert.strictEqual(err.column, 1);
          return true;
        },
      );
    });
  });
});

describe('grammar-boundary value preservation', () => {
  test('generated duplicate attributes report the filter invocation', () => {
    const source = 'main\n  :table(id=example)\n    | one |';
    assert.throws(() => applyTableSource(source, {ID: 'other'}, 'prices.pg'), {
      code: 'PUGNEUM:DUPLICATE_TABLE_ATTRIBUTE',
      filename: 'prices.pg',
      line: 2,
      column: 3,
      source,
    });
    assert.throws(
      () => tableFilter.filter('| one |', {STYLE: 'a', style: 'b'}),
      {
        code: 'PUGNEUM:DUPLICATE_TABLE_ATTRIBUTE',
      },
    );
    assert.ok(
      roundTrip('| one |', {
        CLASS: 'a',
        class: 'b',
        'data-K': 'kelvin',
        'data-K': 'letter',
      }).html.startsWith('<table class="a b" data-K="kelvin" data-K="letter">'),
    );
  });

  test('balanced attribute names can remain unquoted with terminal backslashes', () => {
    for (const key of [
      'data[]\\',
      'data{}\\',
      'data[{x}]\\',
      'data[\\]\\',
      'data(zoom)\\',
      '(click)\\',
      'data,zoom\\',
    ])
      for (const value of [true, 'target']) {
        const result = roundTrip('| x |', {[key]: value});
        const node = collectNodes(result.ast, 'Tag').find(
          (node) => node.name === 'table',
        );
        assert.deepEqual(
          node.attrs.map(({name, val}) => ({name, val})),
          [{name: key, val: value}],
        );
        const spelling = key + (value === true ? '' : '=target');
        assert.equal(
          render(applyTableSource(':table(' + spelling + ')\n  | x |')),
          result.html,
        );
      }
    for (const key of ['data[}\\', 'data]x[\\'])
      assert.throws(() => tableFilter.filter('| x |', {[key]: true}), {
        code: 'PUGNEUM:INVALID_TABLE_ATTRIBUTE_NAME',
      });
  });

  test('quoted table attribute names retain delimiters through generated source', () => {
    for (const key of [
      'data[',
      'data]',
      'data{',
      'data}',
      'item(a)',
      'item,aa',
    ]) {
      for (const value of [true, 'target']) {
        const result = roundTrip('| x |', {[key]: value});
        const expected = value === true ? key : key + '="target"';
        assert.ok(result.html.startsWith('<table ' + expected + '>'));
        const source =
          ':table("' +
          key +
          '"' +
          (value === true ? '' : '=target') +
          ')\n  | x |';
        assert.equal(render(applyTableSource(source)), result.html);
      }
    }
    assert.throws(() => tableFilter.filter('| x |', {'data[\\': 'value'}), {
      code: 'PUGNEUM:INVALID_TABLE_ATTRIBUTE_NAME',
    });
  });

  test('an unquoted value with nested parentheses round-trips exactly', () => {
    var input = '| a |\n| ---(style=width:calc(1px))--- |\n| b |';
    var result = roundTrip(input);
    var col = collectNodes(result.ast, 'Tag').find(
      (node) => node.name === 'col',
    );
    assert.match(result.src, /col\(style=width:calc\(1px\)\)/);
    assert.deepStrictEqual(
      col.attrs.map(({name, val}) => ({name, val})),
      [{name: 'style', val: 'width:calc(1px)'}],
    );
    assert.match(result.html, /<col style="width:calc\(1px\)">/);
  });

  test('odd backslash runs keep literal interpolation text', () => {
    [
      [1, 'path #{x}'],
      [3, 'path \\#{x}'],
    ].forEach(([count, expected]) => {
      var input = '| --- |\n| path ' + '\\'.repeat(count) + '#{x} |';
      var result = roundTrip(input);
      var text = collectNodes(result.ast, 'Text').find((node) =>
        node.val.startsWith('path'),
      );
      assert.strictEqual(text.val, expected);
      assert.ok(result.html.includes('<td>' + expected + '</td>'));
    });
  });
});

describe('cell-text interpolation escape scaling', () => {
  test('preserves odd and even backslash parity before every marker', () => {
    for (var count = 0; count <= 8; count++) {
      var slashes = '\\'.repeat(count);
      var result = tableFilter.filter('| ' + slashes + '#{x} |', {});
      var expected = '\\'.repeat(count + (count % 2 === 0 ? 1 : 0)) + '#{x}';
      assert.ok(result.endsWith('td ' + expected), 'slash count ' + count);
    }
  });

  test('an unmatched backslash run is processed within a linear-work budget', () => {
    var slashes = '\\'.repeat(50000);
    var start = process.hrtime.bigint();
    var result = tableFilter.filter('| ' + slashes + 'x |', {});
    var elapsed = Number(process.hrtime.bigint() - start) / 1e6;

    assert.ok(elapsed < 2000, 'escaping took ' + elapsed.toFixed(0) + 'ms');
    assert.ok(result.endsWith('td ' + slashes + 'x'));
  });
});

// Alignment is emitted as style="text-align:..."; combining it with an explicit
// col `style` attr must merge, not emit two style attributes (DUPLICATE_ATTRIBUTE).
describe('alignment + explicit style attr', () => {
  test(':---(style="color:red")---: merges alignment into the style', () => {
    var input = '| a |\n| :---(style="color:red")---: |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /col\(style="text-align:center;color:red"\)/);
    // Exactly one style attribute on the col.
    var col = result.split('\n').find((l) => /col\(/.test(l));
    assert.strictEqual((col.match(/style=/g) || []).length, 1);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('alignment + non-style attr still emits two attributes', () => {
    var input = '| a |\n| :---(class="x")---: |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /col\(style="text-align:center" class="x"\)/);
  });

  test('single-quoted, spaced style merges as one semantic attribute', () => {
    var input = "| a |\n| :---(style = 'color:red')---: |\n| b |";
    var result = roundTrip(input);
    var col = collectNodes(result.ast, 'Tag').find(
      (node) => node.name === 'col',
    );
    assert.match(result.src, /col\(style = 'text-align:center;color:red'\)/);
    assert.deepStrictEqual(
      col.attrs.map(({name, val}) => ({name, val})),
      [{name: 'style', val: 'text-align:center;color:red'}],
    );
    assert.match(result.html, /<col style="text-align:center;color:red">/);
  });

  test('style-like text inside another value is not rewritten', () => {
    var input = '| a |\n| :---(title=\'mentions style="x"\')---: |\n| b |';
    var result = roundTrip(input);
    var col = collectNodes(result.ast, 'Tag').find(
      (node) => node.name === 'col',
    );
    assert.match(
      result.src,
      /col\(style="text-align:center" title='mentions style="x"'\)/,
    );
    assert.deepStrictEqual(
      col.attrs.map(({name, val}) => ({name, val})),
      [
        {name: 'style', val: 'text-align:center'},
        {name: 'title', val: 'mentions style="x"'},
      ],
    );
  });

  test('boolean style is replaced rather than duplicated', () => {
    var input = '| a |\n| :---(style)---: |\n| b |';
    var result = roundTrip(input);
    var col = collectNodes(result.ast, 'Tag').find(
      (node) => node.name === 'col',
    );
    assert.match(result.src, /col\(style="text-align:center"\)/);
    assert.deepStrictEqual(
      col.attrs.map(({name, val}) => ({name, val})),
      [{name: 'style', val: 'text-align:center'}],
    );
  });

  test('replacing boolean style preserves separators and neighboring attributes', () => {
    for (const attrs of [
      'style class=x hidden',
      'class=x style hidden',
      'class=x hidden style ',
      '"style"\tclass=x\thidden',
    ]) {
      for (const tag of ['col', 'th', 'td']) {
        const input =
          tag === 'col'
            ? `| a |\n| :---(${attrs})---: |\n| b |`
            : `| :---: |\n| ${tag}(${attrs}) content |`;
        const result = roundTrip(input);
        const element = collectNodes(result.ast, 'Tag').find(
          (node) => node.name === tag,
        );
        assert.deepStrictEqual(
          Object.fromEntries(element.attrs.map(({name, val}) => [name, val])),
          {
            style: 'text-align:center',
            class: 'x',
            hidden: true,
          },
        );
      }
    }
  });
});

// DECISION #4: cell/caption text keeps inline shorthands ACTIVE, but a literal
// `#{` is neutralized so tabular data cannot crash with VARIABLE_OUTSIDE_MIXIN.
describe('literal #{ in cell/caption text', () => {
  test('inline calls keep literal markers through direct and forwarded binding', () => {
    const definition = 'mixin show(value)\n  span #{value}\n';
    for (const quote of ['', '"', "'"])
      for (let count = 0; count <= 4; count++)
        for (const forward of [false, true]) {
          const prefix = quote ? 'Type ' : 'Type-';
          const suffix = quote ? ' here' : '-here';
          const value = prefix + '\\'.repeat(count) + '#{missing}' + suffix;
          const call = '#(+show(' + quote + value + quote + '))';
          for (const table of [
            '| ' + call + ' |',
            '| th(scope="col") ' + call + ' |',
            'caption ' + call + '\n| content |',
          ]) {
            const indent = forward ? '    ' : '  ';
            const source =
              definition +
              (forward ? 'mixin outer(x)\n  :table\n' : ':table\n') +
              table
                .split('\n')
                .map((line) => indent + line)
                .join('\n') +
              (forward ? '\n+outer(VALUE)' : '');
            const html = render(applyTableSource(source));
            assert.ok(
              html.includes(
                '<span>' +
                  prefix +
                  '\\'.repeat(Math.floor(count / 2)) +
                  '#{missing}' +
                  suffix +
                  '</span>',
              ),
              source + '\n' + html,
            );
          }
        }
  });

  test('a cell containing #{x} does not crash and re-lexes', () => {
    var input = '| --- |\n| value #{x} here |';
    var result = tableFilter.filter(input, {});
    // The emitted source escapes the interpolation so the lexer treats it as
    // literal text.
    assert.match(result, /td value \\#\{x\} here/);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('a caption containing #{n} does not crash and re-lexes', () => {
    var input = 'caption ref #{n}\n| a |\n| --- |\n| b |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /caption ref \\#\{n\}/);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('inline shorthands stay active in cell text', () => {
    var input = '| --- |\n| *(bold) |';
    var result = tableFilter.filter(input, {});
    // *(bold) is left intact (the lexer turns it into <strong>); only #{ is
    // neutralized.
    assert.match(result, /td \*\(bold\)/);
  });

  // The over-escape leak only manifests after render (the intermediate source
  // looks fine), so render the filter output through the full pipeline.
  function renderTable(input) {
    var src = tableFilter.filter(input, {});
    var options = {filename: 'gen.pg', source: src};
    return render(parse(lex(src, options), options), options);
  }

  test('a TAGGED cell containing #{x} does not crash and renders it literally', () => {
    var input = '| --- |\n| th(scope="col") cost #{usd} |';
    assert.doesNotThrow(() => roundTrip(input));
    assert.match(renderTable(input), /<th[^>]*>cost #\{usd\}<\/th>/);
  });

  test('#{ inside a `(...) code span renders literally with no leaked backslash', () => {
    var html = renderTable('| --- |\n| `(fmt #{n} end)` |');
    assert.match(html, /<code>fmt #\{n\} end<\/code>/);
    assert.doesNotMatch(html, /\\#\{/);
  });

  test('an even-length backslash run before #{ cannot smuggle a live interpolation', () => {
    // `\\#{x}` is a literal backslash + a would-be interpolation; escaping must
    // account for the run so the re-lex does not crash with VARIABLE_OUTSIDE_MIXIN.
    var input = '| --- |\n| path \\\\#{x} |';
    assert.doesNotThrow(() => roundTrip(input));
    assert.doesNotThrow(() => renderTable(input));
    // ...and the rendered output keeps the author's literal backslash: a run of
    // two collapses to one with #{x} inert, NOT stripped to a bare #{x}. Guards a
    // backslash-count regression the doesNotThrow checks alone would let through.
    assert.match(renderTable(input), /<td>path \\#\{x\}<\/td>/);
  });

  test('#{ inside link/image/abbr shorthands in a cell renders literally (attribute sinks)', () => {
    // @()/!()/?() route content into href/alt/title ATTRIBUTES that interpolate
    // later, so the escaped \#{ must survive the shorthand unescape (which must
    // NOT strip \#) and be resolved at attribute time. Regression guard: a shared
    // \#-># unescape re-exposed a live #{ here and crashed CALL_STACK_UNDERFLOW.
    assert.match(
      renderTable('| --- |\n| @(http://x/#{n} go) |'),
      /<a href="http:\/\/x\/#\{n\}">go<\/a>/,
    );
    assert.match(
      renderTable('| --- |\n| !(a.png alt #{n}) |'),
      /<img src="a\.png" alt="alt #\{n\}">/,
    );
    assert.match(
      renderTable('| --- |\n| ?(API uses #{tok}) |'),
      /<abbr title="uses #\{tok\}">API<\/abbr>/,
    );
  });
});

// classifyCell still requires a balanced (attrs) group for verbatim treatment;
// the row scanner now rejects an unclosed group before it can hide a delimiter.
describe('cell classification edge cases', () => {
  test('unbalanced th( produces the row-delimiter diagnostic', () => {
    var input = '| a |\n| --- |\n| th(scope value |';
    assert.throws(
      () => tableFilter.filter(input, {}),
      (failure) => failure.code === 'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT',
    );
  });

  test('a cell with a .class/#id is data, not an invalid tag (no re-lex crash)', () => {
    // td.5 is NOT treated as a tag with class "5" (which would throw
    // INVALID_CLASS_NAME on re-lex); it is plain cell data.
    var input = '| --- |\n| td.5 |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /td td\.5/);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('\\theme keeps its literal text (backslash escape is precise)', () => {
    // \theme is not a tagged-cell form, so the backslash is not stripped.
    var input = '| --- |\n| \\theme |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /td \\theme/);
  });
});

// Section uniqueness is enforced uniformly across marker and separator paths.
describe('section uniqueness', () => {
  test('two thead markers throw', () => {
    assert.throws(
      () => tableFilter.filter('thead\n| 1 |\nthead\n| 2 |', {}),
      /only one thead/i,
    );
  });

  test('implicit thead (dash-sep) plus an explicit thead marker throws', () => {
    var input = '| h |\n| --- |\nthead(class="x")\n| 2 |\n| b |';
    assert.throws(() => tableFilter.filter(input, {}), /only one thead/i);
  });

  test('two tfoot markers throw', () => {
    assert.throws(
      () => tableFilter.filter('tfoot\n| 1 |\ntfoot\n| 2 |', {}),
      /only one tfoot/i,
    );
  });

  test('a tbody marker after a tfoot marker throws (tfoot must be last)', () => {
    assert.throws(
      () => tableFilter.filter('tfoot\n| 1 |\ntbody\n| 2 |', {}),
      /tbody cannot appear after a tfoot/i,
    );
  });

  test('a thead marker cannot regress from a populated tfoot', () => {
    assert.throws(
      () => tableFilter.filter('tfoot\n| 1 |\nthead\n| 2 |', {}),
      /thead cannot appear after a tfoot/i,
    );
  });

  test('a thead marker cannot regress from a populated tbody', () => {
    assert.throws(
      () => tableFilter.filter('tbody\n| 1 |\nthead\n| 2 |', {}),
      /thead cannot appear after a tbody/i,
    );
  });

  test('a marker cannot overwrite a pending separator-created footer', () => {
    assert.throws(
      () => tableFilter.filter('| 1 |\n| === |\nthead\n| 2 |', {}),
      /thead marker cannot replace an empty pending tfoot/i,
    );
  });

  test('an end-of-input footer boundary cannot remain pending', () => {
    assert.throws(
      () => tableFilter.filter('| 1 |\n| === |', {}),
      /pending tfoot has no rows/i,
    );
  });
});

// An empty separator cell is a type-neutral column, not a demotion to data.
describe('empty separator cells', () => {
  test('a blank middle separator cell still yields a thead', () => {
    var input = '| a | b | c |\n| --- |   | --- |\n| 1 | 2 | 3 |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /thead/);
    // The --- separator text must not leak as a data cell.
    assert.doesNotMatch(result, /td ---/);
  });
});

// DECIDED ITEM: a live interpolation `#{...}` inside a VERBATIM attribute group
// (a tagged cell head, a caption/section/tr/separator attr group, or a filter
// attribute value) used to reach the renderer and crash with the raw, uncoded
// PUGNEUM:CALL_STACK_UNDERFLOW ("variable used outside mixin") pointing at
// synthetic generated source. The decision was to RAISE A CLEAN coded error
// (not neutralize). The filter must throw INTERPOLATION_IN_TABLE_HEAD up front.
describe('live #{ in a verbatim attribute group is a clean coded error', () => {
  // Assert the filter throws the coded error AND that it is NOT the old raw
  // CALL_STACK_UNDERFLOW crash.
  function assertCodedInterpolationError(input, attrs) {
    assert.throws(
      () => tableFilter.filter(input, attrs || {}),
      (err) => {
        assert.strictEqual(err.code, 'PUGNEUM:INTERPOLATION_IN_TABLE_HEAD');
        assert.notStrictEqual(err.code, 'PUGNEUM:CALL_STACK_UNDERFLOW');
        assert.match(err.message, /interpolation/i);
        return true;
      },
    );
  }

  test('cell head td(title="#{q}") throws the coded error, not a crash', () => {
    assertCodedInterpolationError('| --- |\n| td(title="#{q}") x |');
  });

  test('cell head th(data-a="#{p}") throws the coded error', () => {
    assertCodedInterpolationError('| th(data-a="#{p}") text |\n| --- |\n| x |');
  });

  test('a #{ in the middle of an attribute value is caught too', () => {
    assertCodedInterpolationError('| --- |\n| td(class="a#{n}b") x |');
  });

  test('caption(attrs) with #{ throws the coded error', () => {
    assertCodedInterpolationError(
      'caption(class="#{c}") Title\n| a |\n| --- |\n| b |',
    );
  });

  test('thead/tbody/tfoot marker attrs with #{ throw the coded error', () => {
    assertCodedInterpolationError('thead(class="#{c}")\n| a |\n| --- |\n| b |');
    assertCodedInterpolationError('| a |\n| --- |\ntbody(class="#{c}")\n| b |');
    assertCodedInterpolationError(
      '| a |\n| --- |\n| b |\ntfoot(class="#{c}")\n| c |',
    );
  });

  test('tr(attrs) prefix with #{ throws the coded error', () => {
    assertCodedInterpolationError('| a |\n| --- |\ntr(class="#{c}") | v |');
  });

  test('separator col attrs ---(class="#{c}")--- throw the coded error', () => {
    assertCodedInterpolationError('| a |\n| ---(class="#{c}")--- |\n| b |');
  });

  test('a filter attribute value with #{ throws the coded error', () => {
    // Reachable via programmatic filterOptions.
    assertCodedInterpolationError('| a |\n| --- |\n| b |', {title: '#{x}'});
  });

  // The fix must NOT break currently-working input: an author who escapes the
  // interpolation (`\#{`) keeps a literal `#{...}` in the output. Render through
  // the full pipeline to prove the escaped form survives and is not rejected.
  function renderTable(input, attrs) {
    var src = tableFilter.filter(input, attrs || {});
    var options = {filename: 'gen.pg', source: src};
    return render(parse(lex(src, options), options), options);
  }

  test('an ESCAPED \\#{ in a cell head still renders a literal #{', () => {
    var input = '| --- |\n| td(title="\\#{q}") x |';
    assert.doesNotThrow(() => tableFilter.filter(input, {}));
    assert.match(renderTable(input), /<td title="#\{q\}">x<\/td>/);
  });

  test('an ESCAPED \\#{ in a separator col attr still renders literally', () => {
    var input = '| a |\n| ---(class="\\#{c}")--- |\n| b |';
    assert.doesNotThrow(() => tableFilter.filter(input, {}));
    assert.match(renderTable(input), /<col class="#\{c\}">/);
  });

  test('even backslash runs cannot bypass the clean head diagnostic', () => {
    [2, 4, 6].forEach((count) => {
      var slashes = '\\'.repeat(count);
      assertCodedInterpolationError(
        '| --- |\n| td(title="' + slashes + '#{x}") value |',
      );
    });
  });

  test('odd backslash runs remain literal in verbatim attributes', () => {
    [1, 3, 5].forEach((count) => {
      var slashes = '\\'.repeat(count);
      var html = renderTable(
        '| --- |\n| td(title="' + slashes + '#{x}") value |',
      );
      assert.match(html, /<td title=".*#\{x\}">value<\/td>/);
    });
  });

  test('a # not opening an interpolation (#tag) is fine in a head', () => {
    var input = '| --- |\n| td(data-x="#tag") v |';
    assert.doesNotThrow(() => tableFilter.filter(input, {}));
    assert.match(renderTable(input), /<td data-x="#tag">v<\/td>/);
  });

  test('a #{ in cell TEXT is still neutralized, not rejected (decision #4 intact)', () => {
    // The head is plain; the trailing #{ is TEXT, which is neutralized — it must
    // NOT trip the head-interpolation error.
    var input = '| --- |\n| td(class="k") cost #{usd} |';
    assert.doesNotThrow(() => tableFilter.filter(input, {}));
    assert.match(renderTable(input), /<td class="k">cost #\{usd\}<\/td>/);
  });
});

// The README documents "header cells in a thead get scope=col automatically".
// A bare cell got it, but an EXPLICIT th/th(...) head took the verbatim branch
// and silently lost scope — inconsistent within one thead and contradicting the
// package's own docs.
describe('explicit th cells in thead get scope="col"', () => {
  test('bare th and explicit th cells in thead are both scoped', () => {
    var input = '| th Name | Count |\n| --- | --- |\n| a | 1 |';
    var result = tableFilter.filter(input, {});
    // BOTH header cells carry scope="col" (the explicit `th Name` no longer
    // loses it). Two scope="col" tokens, both on th in the thead.
    var headLines = result
      .split('\n')
      .filter((l) => /^\s+th/.test(l) && /Name|Count/.test(l));
    assert.strictEqual(headLines.length, 2);
    headLines.forEach((l) => assert.match(l, /th\(scope="col"\)/));
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('explicit th(attrs) head in thead merges scope without duplicating', () => {
    var input = '| th(class="k") Name |\n| --- |\n| a |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /th\(scope="col" class="k"\) Name/);
    // Exactly one scope on the header cell — no DUPLICATE_ATTRIBUTE on re-lex.
    var th = result.split('\n').find((l) => /th\(/.test(l));
    assert.strictEqual((th.match(/scope=/g) || []).length, 1);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('an author-set scope on a th head is preserved, not duplicated', () => {
    // th(scope="row") in a thead must keep the author's value and NOT get a
    // second scope (which would crash the re-lex with DUPLICATE_ATTRIBUTE).
    var input = '| th(scope="row") Name |\n| --- |\n| a |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /th\(scope="row"\) Name/);
    assert.doesNotMatch(result, /scope="col"/);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('a spaced scope assignment is detected and preserves its value', () => {
    var input = '| th(scope = "row") Name |\n| --- |\n| a |';
    var result = roundTrip(input);
    var header = collectNodes(result.ast, 'Tag').find(
      (node) => node.name === 'th',
    );
    assert.match(result.src, /th\(scope = "row"\) Name/);
    assert.deepStrictEqual(
      header.attrs.map(({name, val}) => ({name, val})),
      [{name: 'scope', val: 'row'}],
    );
    assert.doesNotMatch(result.src, /scope="col"/);
  });

  test('a boolean scope is detected and not duplicated', () => {
    var input = '| th(scope) Name |\n| --- |\n| a |';
    var result = roundTrip(input);
    var header = collectNodes(result.ast, 'Tag').find(
      (node) => node.name === 'th',
    );
    assert.match(result.src, /th\(scope\) Name/);
    assert.deepStrictEqual(
      header.attrs.map(({name, val}) => ({name, val})),
      [{name: 'scope', val: true}],
    );
  });

  test('scope-like text inside another value still gets scope="col"', () => {
    var input = '| th(title="mentions scope=x") Name |\n| --- |\n| a |';
    var result = roundTrip(input);
    var header = collectNodes(result.ast, 'Tag').find(
      (node) => node.name === 'th',
    );
    assert.match(result.src, /th\(scope="col" title="mentions scope=x"\) Name/);
    assert.deepStrictEqual(
      header.attrs.map(({name, val}) => ({name, val})),
      [
        {name: 'scope', val: 'col'},
        {name: 'title', val: 'mentions scope=x'},
      ],
    );
  });

  test('data-scope is not mistaken for scope (scope="col" still added)', () => {
    var input = '| th(data-scope="x") Name |\n| --- |\n| a |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /th\(scope="col" data-scope="x"\) Name/);
    assert.doesNotThrow(() => roundTrip(input));
  });

  test('an explicit td head in thead is NOT given scope', () => {
    var input = '| td(class="k") Name |\n| --- |\n| a |';
    var result = tableFilter.filter(input, {});
    assert.match(result, /td\(class="k"\) Name/);
    assert.doesNotMatch(result, /scope=/);
  });

  test('an explicit th head in tbody is NOT given scope', () => {
    var input = '| a |\n| --- |\n| th(class="k") row |';
    var result = tableFilter.filter(input, {});
    // The thead's bare `a` becomes th(scope="col"); the tbody th(class) must not.
    var tbodyTh = result.split('\n').find((l) => /th\(class="k"\)/.test(l));
    assert.ok(tbodyTh, 'expected the tbody th(class="k") line');
    assert.doesNotMatch(tbodyTh, /scope=/);
  });
});

test('generated rows isolate head attributes from inline punctuation', () => {
  const row = '| td(title="!()") first | *(#{(}x)|y) | th(title="]") last |';
  const src = tableFilter.filter(row);
  assert.deepEqual(
    src
      .trimEnd()
      .split('\n')
      .slice(-3)
      .map((s) => s.trim()),
    ['td(title="!()") first', 'td *(\\#{(}x)|y)', 'th(title="]") last'],
  );
  assert.equal(tableFilter.filter(row.replace('#{', '\\#{')), src);
});

describe('verbatim fields in table rows', () => {
  function checkRow(row, cells, html) {
    const source = tableFilter.filter(row);
    assert.equal(
      source,
      'table\n  tbody\n    tr\n      ' + cells.join('\n      '),
      row,
    );
    assert.equal(
      render(parse(lex(source))),
      '<table><tbody><tr>' + html + '</tr></tbody></table>',
      row,
    );
  }

  test('dash lookalikes keep their punctuation in data rows', () => {
    for (const pipe of ['|', '||', '│', '║']) {
      const dash = pipe.startsWith('|') ? '-' : '─';
      for (const phrase of [
        '-("](") y)',
        '--("](") y)',
        '---(t="]")',
        '-(t="](")-- y)',
      ]) {
        const right = phrase.replaceAll('-', dash);
        const first = '*(\\@[x)';
        const suffix = ' ' + pipe + ' ' + right;
        assert.equal(parse.scanInlineGroup(first + suffix, 0), first.length);
        assert.equal(
          parse.prepareInlineText(first + suffix).scanInlineGroup(0),
          first.length,
        );
        checkRow(
          [pipe, first, pipe, right, pipe].join(' '),
          ['td ' + first, 'td ' + right],
          '<td><strong>@[x</strong></td><td>' + right + '</td>',
        );

        const group = '*(\\@[x\\)' + suffix + ')';
        const row = [pipe, group, pipe].join(' ');
        assert.equal(parse.scanInlineGroup(group, 0), group.length, row);
        assert.equal(
          parse.prepareInlineText(group).scanInlineGroup(0),
          group.length,
          row,
        );
        const html = '<strong>@[x)' + suffix + '</strong>';
        assert.equal(render(parse(lex('p ' + group))), '<p>' + html + '</p>');
        checkRow(row, ['td ' + group], '<td>' + html + '</td>');
        const headed = roundTrip(row + '\n| --- |\n| ok |');
        assert.ok(
          headed.html.includes('<tr><th scope="col">' + html + '</th></tr>'),
          row,
        );
      }
    }
  });

  test('a complete separator owns its attributes anywhere among the dashes', () => {
    const attrs = '(title="*(x|║─")';
    for (const [left, dash, right] of [
      ['|', '-', '|'],
      ['│', '─', '│'],
      ['├', '─', '┤'],
    ]) {
      for (let before = 0; before <= 3; before++) {
        const field = dash.repeat(before) + attrs + dash.repeat(3 - before);
        const row = left + field + right + '\n| ok |';
        const result = roundTrip(row);
        assert.equal(result.src.split('\n')[2], '    col' + attrs, row);
        assert.equal(
          result.html,
          '<table><colgroup><col title="*(x|║─"></colgroup><tbody><tr><td>ok</td></tr></tbody></table>',
          row,
        );
      }
    }
  });

  test('only a top-level pipe can introduce a tagged cell', () => {
    for (const pipe of ['|', '||', '│', '║'])
      for (const tag of ['td', 'th']) {
        const head = tag + '(t="](") y)';
        const real = '<' + tag + ' t="](">y)</' + tag + '>';
        const gap = ' ' + pipe + ' ';
        // The first ) ends strong and the one after y closes ordinary prose.
        const short = '(*(\\@[x)' + gap + head;
        checkRow(
          [pipe, short, pipe, 'z)', pipe, head, pipe].join(' '),
          ['td ' + short, 'td z)', head],
          '<td>(<strong>@[x</strong>' + gap + head + '</td><td>z)</td>' + real,
        );
        for (const [left, right] of ['()', '[]', '{}', '""', "''"]) {
          for (const [content, markup] of [
            ['*(\\@[x)', '<strong>@[x</strong>'],
            [
              '*(\\@[x\\)' + gap + head + ')' + gap + 'z',
              '<strong>@[x)' + gap + head + '</strong>' + gap + 'z',
            ],
          ]) {
            const cell = left + content + right;
            const row = [pipe, cell, pipe, head, pipe].join(' ');
            const html = left + markup + right;
            assert.equal(
              render(parse(lex('p ' + cell))),
              '<p>' + html + '</p>',
            );
            checkRow(row, ['td ' + cell, head], '<td>' + html + '</td>' + real);
          }
        }
      }
  });

  test('a head inside code leaves later marker punctuation active', () => {
    for (const pipe of ['|', '||', '│', '║'])
      for (const tag of ['td', 'th']) {
        const code = '`(x ' + pipe + ' ' + tag + '(t=")")';
        const first = [
          code,
          'td ' + code,
          '<td><code>' + code.slice(2, -1) + '</code></td>',
        ];
        const marker = [
          '*(#{(}x)|y)',
          'td *(\\#{(}x)|y)',
          '<td><strong>#{(}x)|y</strong></td>',
        ];
        const strong = [
          '*(\\@[x)',
          'td *(\\@[x)',
          '<td><strong>@[x</strong></td>',
        ];
        const tagged = tag + '(t="](") ok';
        const head = [tagged, tagged, '<' + tag + ' t="](">ok</' + tag + '>'];
        for (const order of [
          [first, marker],
          [marker, first],
          [first, strong, head, marker],
        ]) {
          const data = order.map(([text]) => text).join(' ' + pipe + ' ');
          checkRow(
            [pipe, data, pipe].join(' '),
            order.map(([, source]) => source),
            order.map(([, , html]) => html).join(''),
          );
        }
      }
  });
});

function checkAdjacentCells(left, leftHtml, pad) {
  for (const pipe of ['|', '│'])
    for (const [right, rightHtml] of [
      ['?(\\@[)] t)', '<abbr>@[</abbr>] t)'],
      ['?(\\@[\\)] t)', '<abbr title="t">@[)]</abbr>'],
    ]) {
      const row = [pipe, left, pipe, right, pipe].join(pad);
      const {src, html} = roundTrip(row);
      assert.equal(
        src,
        'table\n  tbody\n    tr\n      td ' + left + '\n      td ' + right,
        row,
      );
      assert.equal(
        html,
        '<table><tbody><tr><td>' +
          leftHtml +
          '</td><td>' +
          rightHtml +
          '</td></tr></tbody></table>',
        row,
      );
    }
}

test('a literal opener in formatting leaves the next cell independent', () => {
  for (const [left, html] of [
    ['*(\\@[x)', '<strong>@[x</strong>'],
    ['*(~(\\@[)])', '<strong><del>@[</del>]</strong>'],
    ['*(~(\\@[\\)]))', '<strong><del>@[)]</del></strong>'],
  ])
    checkAdjacentCells(left, html, ' ');
});

test('compact cells preserve independent abbreviation titles', () => {
  for (const [left, html] of [
    ['?(\\@[)', '<abbr>@[</abbr>'],
    ['?(\\![x)', '<abbr>![x</abbr>'],
    ['?(*(\\@[x))', '<abbr><strong>@[x</strong></abbr>'],
  ])
    for (const pad of ['', ' ']) checkAdjacentCells(left, html, pad);
});

test('a literal bracket opener in cell prose leaves the next delimiter active', () => {
  for (const sigil of ['@', '!', '^'])
    for (const count of [1, 3, 5])
      for (const pipe of ['|', '│'])
        for (const pad of ['', ' '])
          for (const tagged of [false, true]) {
            const word = '\\'.repeat(count) + sigil + '[';
            const printed = '\\'.repeat((count - 1) / 2) + sigil + '[';
            const head = tagged ? 'td(class="a")' : 'td';
            const first = tagged ? head + ' ' + word : word;
            for (const last of ['next', 'next]']) {
              const row = [pipe, first, pipe, last, pipe].join(pad);
              const {src, html} = roundTrip(row);
              assert.equal(
                src,
                'table\n  tbody\n    tr\n      ' +
                  head +
                  ' ' +
                  word +
                  '\n      td ' +
                  last,
                row,
              );
              assert.equal(
                html,
                '<table><tbody><tr><td' +
                  (tagged ? ' class="a"' : '') +
                  '>' +
                  printed +
                  '</td><td>' +
                  last +
                  '</td></tr></tbody></table>',
                row,
              );
            }
          }
});

test('escaped openers preserve ordinary row groups and backslash pairs', () => {
  for (const [left, visible] of [
    ['[a|b]', '[a|b]'],
    ['\\@(a|b)', '@(a|b)'],
    ['[\\@[a|b]', '[@[a|b]'],
    ['(\\![a|b)', '(![a|b)'],
    ['"\\^[a|b"', '"^[a|b"'],
    ['\\@[a\\|b', '@[a|b'],
  ]) {
    const row = '| ' + left + ' | next |';
    assert.equal(
      roundTrip(row).html,
      '<table><tbody><tr><td>' +
        visible +
        '</td><td>next</td></tr></tbody></table>',
      row,
    );
  }
  for (const sigil of ['@', '!', '^'])
    for (const even of [2, 4]) {
      const live = '\\'.repeat(even) + sigil + '[r a|b]';
      for (const pipe of ['|', '│']) {
        const row = [pipe, live, pipe, 'next', pipe].join(' ');
        assert.equal(
          tableFilter.filter(row, {}),
          'table\n  tbody\n    tr\n      td ' + live + '\n      td next',
          row,
        );
      }
    }
});
