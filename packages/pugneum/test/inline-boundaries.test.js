'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const render = require('pugneum-renderer');
const pg = require('../');

function expandedTokens(source, options) {
  return parse.expandInline(lex(source, options), {...options, source});
}

test('table attribute spans follow unquoted value boundaries', () => {
  function table(source) {
    return pg.render(':table\n  ' + source.replace(/\n/g, '\n  '));
  }
  const head = 'th(data-open=( scope=row data-close=)) Header';
  const header = '<th data-open="(" scope="row" data-close=")">Header</th>';
  assert.equal(pg.render(head), header);
  assert.ok(table('| ' + head + ' |\n| --- |\n| Data |').includes(header));

  assert.ok(
    table(
      '| :--- |\n| td(data-open=( style=color:red data-close=)) Cell |',
    ).includes(
      '<td data-open="(" style="text-align:left;color:red" data-close=")">Cell</td>',
    ),
  );
  assert.ok(
    table(
      '| :---(data-open=( style=color:red data-close=)) |\n| Cell |',
    ).includes(
      '<col data-open="(" style="text-align:left;color:red" data-close=")">',
    ),
  );
  assert.ok(
    table(
      '| ---: | :---: | :--- |\n| td(data-open=( colspan=2 data-close=)) Span | Next |',
    ).includes('<td style="text-align:left">Next</td>'),
  );
  assert.ok(
    table(
      '| :--- | ---: |\n| td(data-open=( rowspan=2 data-close=)) Tall | Right1 |\n| Right2 |',
    ).includes('<td style="text-align:right">Right2</td>'),
  );
  assert.ok(
    table(
      '| th(data-note=mentions\\ scope=row) Header |\n| --- |\n| Data |',
    ).includes('<th scope="col" data-note="mentions scope=row">Header</th>'),
  );
});

test('invalid mixin parameter characters retain their physical UTF-16 column', () => {
  for (const [parameter, invalid] of [
    ['$bad', '$'],
    ['ok9', '9'],
  ])
    for (const newline of ['\n', '\r\n', '\r']) {
      const line = '  mixin demo(first="🌿" ' + parameter + ')';
      const source = '\ufeffp Start' + newline + line + newline + '    p X';
      for (const compile of [lex, pg.render])
        assert.throws(() => compile(source, {filename: 'params.pg'}), {
          code: 'PUGNEUM:INVALID_MIXIN_PARAM',
          filename: 'params.pg',
          line: 2,
          column: line.indexOf(invalid) + 1,
          source,
        });
    }
});

test('unquoted mixin defaults keep literal apostrophes independently of later parameters', () => {
  for (const suffix of ['', ' other=Library', " other=O'Reilly"]) {
    const source =
      "mixin book(name=O'Reilly" + suffix + ')\n  b #{name}\n+book';
    assert.equal(pg.render(source), "<b>O'Reilly</b>");
    assert.equal(render(parse(lex(source))), "<b>O'Reilly</b>");
  }
});

test('quoted decoding cannot turn authored literal text into a nested argument binding', () => {
  const definition = 'mixin show(value)\n  span #{value}\nmixin outer(x)\n';
  for (const quote of ['"', "'"]) {
    for (const value of [
      String.raw`\#{\x}`,
      String.raw`\#\{x}`,
      String.raw`#\{x}`,
      String.raw`#{\x}`,
      String.raw`#{x\}`,
      String.raw`\#{x\}`,
    ]) {
      const call = '+show(' + quote + value + ' #{x}' + quote + ')';
      assert.deepEqual(lex(call)[0].args, ['#{x} #{x}']);
      const source = definition + '  ' + call + '\n+outer(VALUE)';
      assert.equal(pg.render(source), '<span>#{x} VALUE</span>');
      assert.equal(render(parse(lex(source))), '<span>#{x} VALUE</span>');
      const table =
        definition + '  :table\n    | #(' + call + ') |\n+outer(VALUE)';
      assert.equal(
        pg.render(table),
        '<table><tbody><tr><td><span>#{x} #{x}</span></td></tr></tbody></table>',
      );
    }
    for (let count = 0; count <= 8; count++) {
      const value = '\\'.repeat(count) + String.raw`#{\x}`;
      const call = '+show(' + quote + value + quote + ')';
      const expected =
        '<span>' + '\\'.repeat(Math.floor(count / 2)) + '#{x}</span>';
      const source = definition + '  ' + call + '\n+outer(VALUE)';
      assert.equal(pg.render(source), expected);
      assert.equal(render(parse(lex(source))), expected);
    }
  }
});

test('nested mixin arguments retain authored escape parity across the full pipeline', () => {
  for (const quote of ['"', "'"])
    for (let count = 0; count <= 8; count++) {
      const value = 'Type ' + '\\'.repeat(count) + '#{x} here';
      const call = '#(+show(' + quote + value + quote + '))';
      const definition = 'mixin show(value)\n  span #{value}\nmixin outer(x)\n';
      const plain = definition + '  p ' + call + '\n+outer(VALUE)';
      const table =
        definition + '  :table\n    | ' + call + ' |\n+outer(VALUE)';
      const prefix = 'Type ' + '\\'.repeat(Math.floor(count / 2));
      assert.equal(
        pg.render(plain),
        '<p><span>' +
          prefix +
          (count % 2 ? '#{x}' : 'VALUE') +
          ' here</span></p>',
      );
      assert.equal(
        pg.render(table),
        '<table><tbody><tr><td><span>' +
          prefix +
          '#{x} here</span></td></tr></tbody></table>',
      );
    }
});

test('malformed markers preserve the ordinary spelling of literal attributes and resources', () => {
  const references = 'references\n  r /r\n';
  for (const marker of ['#{x1}', '#{}', '#{']) {
    for (let count = 0; count <= 4; count++) {
      const value = '\\'.repeat(count) + marker;
      const contents = [
        '@(/p' + value + ')',
        '@(/p' + value + ' go)',
        '!(/p' + value + ' alt ' + value + ')',
        '?(word title ' + value + ')',
        '#(b(title="' + value + '") example)',
        '![r label ' + value + '](title="' + value + '")',
      ].join(' ');
      const ordinary = references + 'p ' + contents;
      const expected = pg.render(ordinary).slice(3, -4);
      const table =
        references +
        ':table\n  caption ' +
        contents +
        '\n  | ' +
        contents +
        ' | td(class="cell") ' +
        contents +
        ' |';
      const html = pg.render(table);
      assert.equal(
        html,
        '<table><caption>' +
          expected +
          '</caption><tbody><tr><td>' +
          expected +
          '</td><td class="cell">' +
          expected +
          '</td></tr></tbody></table>',
        table,
      );
    }
  }
});

test('table calls preserve mixed arguments and leave code examples literal', () => {
  const definition = 'mixin show(a b c d)\n  b #{a}|#{b}|#{c}|#{d}\n';
  const call = String.raw`+show("quoted #{v}" C:\art\sample O'Reilly(#{v} end)"q)`;
  const example = '`(#(+show(#{v})))';
  const row = '| #(em: ' + call + ') | ' + example + ' |';
  const expected =
    '<table><tbody><tr><td><em><b>' +
    String.raw`quoted #{v}|C:\art\sample|O'Reilly(#{v}|end)"q` +
    '</b></em></td><td><code>#(+show(#{v}))</code></td></tr></tbody></table>';
  assert.equal(pg.render(definition + ':table\n  ' + row), expected);
  assert.equal(
    pg.render(
      definition + 'mixin outer(v)\n  :table\n    ' + row + '\n+outer(x)',
    ),
    expected,
  );
});

test('tables preserve literal names while protecting adjacent values and labels', () => {
  for (const [slashes, spelling] of [
    ['', ''],
    ['\\', '\\'],
    ['\\', '\\\\'],
    ['\\\\', '\\\\\\\\'],
  ]) {
    const reference = 'ref' + slashes + '#{x}';
    const use = 'ref' + spelling + '#{x}';
    const attr = 'data-' + slashes + '#{x}';
    const content = [
      '@[' + use + ']',
      '@[' + use + ' #{x}]',
      '![' + use + ' #{x}](' + attr + '=#{x})',
      '!(/#{x} icon)(' + attr + '="#{x}")',
      '#(b("' + attr + '"="#{x}") #{x})',
    ].join(' ');
    const html = [
      '<a href="/ok">' + reference + '</a>',
      '<a href="/ok">#{x}</a>',
      '<img src="/ok" alt="#{x}" ' + attr + '="#{x}">',
      '<img src="/#{x}" alt="icon" ' + attr + '="#{x}">',
      '<b ' + attr + '="#{x}">#{x}</b>',
    ].join(' ');
    const definitions = 'references\n  ' + reference + ' /ok\n';
    const table =
      ':table\n  caption ' +
      content +
      '\n  | ' +
      content +
      ' | td(class="cell") ' +
      content +
      ' |';
    const expected =
      '<table><caption>' +
      html +
      '</caption><tbody><tr><td>' +
      html +
      '</td><td class="cell">' +
      html +
      '</td></tr></tbody></table>';
    assert.equal(pg.render(definitions + table), expected);
    assert.equal(
      pg.render(
        definitions +
          'mixin outer(x)\n  ' +
          table.replaceAll('\n', '\n  ') +
          '\n+outer(bound)',
      ),
      expected,
    );
  }
});

// Only a use has an enclosing bracket. A definition spells the word literally.
function referenceSpelling(name) {
  return name.replaceAll('\\', '\\\\').replaceAll(']', '\\]');
}

test('reference keys keep shorthand-looking punctuation out of their label grammar', () => {
  for (const name of [
    'doc*(draft',
    'cover#(en',
    'ref#{id}*(draft',
    'doc@[draft',
    'doc@[x]',
    'doc*(a]b)',
    'doc]x',
    String.raw`doc\]x`,
    String.raw`doc\*(open`,
  ]) {
    const spelling = referenceSpelling(name);
    const definitions = 'references\n  ' + name + ' /ok\n';
    for (const [sigil, label, expected] of [
      ['@', '*(Rich)', '<a href="/ok"><strong>Rich</strong></a>'],
      ['!', '*(Rich)', '<img src="/ok" alt="*(Rich)">'],
    ]) {
      const item = sigil + '[' + spelling + ' ' + label + ']';
      assert.equal(parse.scanInlineGroup(item + ' tail', 0), item.length, name);
      const raw = lex('p 🌱 ' + item);
      assert.equal(raw[1].val, '🌱 ' + item);
      const tokens = parse.expandInline(raw);
      assert.deepEqual(parse(raw), parse(tokens));
      const start = tokens.find((t) => t.type.startsWith('start-ref-'));
      const end = tokens.find((t) => t.type.startsWith('end-ref-'));
      assert.equal(start.val, name);
      assert.equal(end.loc.start.column, 'p 🌱 '.length + item.length);
      assert.equal(
        pg.render(definitions + 'p ' + item),
        '<p>' + expected + '</p>',
      );
      assert.equal(
        pg.render(
          definitions + 'p.\n  ' + item.replace(' ' + label, '\n    ' + label),
        ),
        '<p>' + expected + '</p>',
      );
      assert.equal(
        pg.render(definitions + ':table\n  | ' + item + ' |'),
        '<table><tbody><tr><td>' + expected + '</td></tr></tbody></table>',
      );
    }
    assert.equal(
      pg.render(definitions + 'p @[' + spelling + ']'),
      '<p><a href="/ok">' + name + '</a></p>',
    );
  }
});

test('opaque reference keys keep the closers of independent elements separate', () => {
  for (const [sigil, html] of [
    ['@', '<a href="/A">doc@[draft</a>'],
    ['!', '<img src="/A" alt="">'],
  ]) {
    const first = sigil + '[doc@[draft]';
    for (const [sibling, siblingHtml] of [
      ['@[r]', '<a href="/R">r</a>'],
      ['![r]', '<img src="/R" alt="">'],
      ['`(])', '<code>]</code>'],
      ['~(`(]))', '<del><code>]</code></del>'],
      ['@[r L](title="]")', '<a href="/R" title="]">L</a>'],
      ['#(b(title="]") T)', '<b title="]">T</b>'],
    ]) {
      const definitions =
        'references\n  doc@[draft /A\n' +
        (sibling.includes('[r') ? '  r /R\n' : '');
      for (const between of ['', ' then ']) {
        const line = first + between + sibling;
        assert.equal(parse.scanInlineGroup('🌱 ' + line, 3), 3 + first.length);
        assert.equal(
          pg.render(definitions + 'p ' + line),
          '<p>' + html + between + siblingHtml + '</p>',
        );
      }
      assert.equal(
        pg.render(definitions + 'p.\r\n  ' + first + '\r\n  ' + sibling),
        '<p>' + html + '\n' + siblingHtml + '</p>',
      );
      assert.equal(
        pg.render(
          definitions + ':table\n  | ' + first + ' | ' + sibling + ' |',
        ),
        '<table><tbody><tr><td>' +
          html +
          '</td><td>' +
          siblingHtml +
          '</td></tr></tbody></table>',
      );
    }
  }
  for (const [sigil, html] of [
    ['@', '<a href="/A" title="]">doc@[draft</a>'],
    ['!', '<img src="/A" alt="" title="]">'],
  ]) {
    const first = sigil + '[doc@[draft](title="]")';
    const line = first + ' `(])';
    assert.equal(parse.scanInlineGroup(line, 0), first.length);
    assert.equal(
      pg.render('references\n  doc@[draft /A\np ' + line),
      '<p>' + html + ' <code>]</code></p>',
    );
  }
  const mixedNames = 'references\n  doc@[draft /A\n  doc@[x]word@[open /B\n';
  for (const separator of ['', ' ']) {
    const inputs = ['@[doc@[draft]', '@[doc@[draft]', '@[doc@[x\\]word@[open]'];
    const links = [
      '<a href="/A">doc@[draft</a>',
      '<a href="/A">doc@[draft</a>',
      '<a href="/B">doc@[x]word@[open</a>',
    ];
    assert.equal(
      pg.render(mixedNames + 'p ' + inputs.join(separator)),
      '<p>' + links.join(separator) + '</p>',
    );
  }
  for (const [name, sigil, label, html] of [
    ['doc@[draft]', '@', '', '<a href="/A">doc@[draft]</a>'],
    ['doc@[draft]', '@', ' *(Rich)', '<a href="/A"><strong>Rich</strong></a>'],
    ['doc@[draft]', '!', ' *(open', '<img src="/A" alt="*(open">'],
    ['doc@[x]word@[open', '@', '', '<a href="/A">doc@[x]word@[open</a>'],
    ['doc@[x]word*(open', '@', '', '<a href="/A">doc@[x]word*(open</a>'],
  ]) {
    const item = sigil + '[' + referenceSpelling(name) + label + ']';
    const line = item + ' `(])';
    assert.equal(parse.scanInlineGroup(line, 0), item.length);
    assert.equal(
      pg.render('references\n  ' + name + ' /A\np ' + line),
      '<p>' + html + ' <code>]</code></p>',
    );
  }
});

function assertIndependentGroups(definitions, items, html) {
  const renderItems = (source) =>
    pg.render(definitions + source, {warnings: []});
  for (const gap of ['', ' ']) {
    const line = items.join(gap);
    assert.equal(parse.scanInlineGroup(line, 0), items[0].length, line);
    assert.equal(
      renderItems('p ' + line),
      '<p>' + html.join(gap) + '</p>',
      line,
    );
  }
  assert.equal(
    renderItems('p.\r\n  ' + items.join('\r\n  ')),
    '<p>' + html.join('\n') + '</p>',
  );
  assert.equal(
    renderItems(':table\n  | ' + items.join(' | ') + ' |'),
    '<table><tbody><tr><td>' +
      html.join('</td><td>') +
      '</td></tr></tbody></table>',
  );
}

test('independent groups keep the same meaning in either order and on replay', () => {
  const defs = 'references\n  k@[x /short\n  k@[x]#(a/ /long\n  r /r\n';
  const image = '![r \\@[x]';
  const literal = '![r \\@[x\\]';
  const tag = '<img src="/r" alt="@[x';
  const attr = image + '(data[y])';
  const marked = tag + '" data[y]>';
  const examples = [
    ['@[k@[x]', '<a href="/short">k@[x</a>'],
    ['@[k@[x\\]#(a/ hi]', '<a href="/long">hi</a>'],
    ['`(] *(@[x))', '<code>] *(@[x)</code>'],
    ['*(' + literal + ' `(a] end)', '<strong>' + tag + '] `(a"> end</strong>'],
    [
      '*((' + literal + '(data[y] ' + attr + '))',
      '<strong>(' + tag + '](data[y"> ' + marked + ')</strong>',
    ],
    [image + '(title="]]")', tag + '" title="]]">'],
    [
      '*(*(' + attr + ') ' + attr + ' ' + literal + '(src=x data[y])',
      '<strong><strong>' +
        marked +
        '</strong> ' +
        marked +
        ' ' +
        tag +
        '](src=x data[y"></strong>',
    ],
    ['#(b(title="]") T)', '<b title="]">T</b>'],
    ['*(\\#(i #(b hi))])', '<strong>#(i <b>hi</b>)]</strong>'],
  ];
  for (const [first, left] of examples)
    for (const [second, right] of examples)
      assertIndependentGroups(
        defs,
        [first, second, first],
        [left, right, left],
      );
});

test('unfinished parenthesized fragments in mixed keys stop at the key boundary', () => {
  const definitions = 'references\n  k@[x /short\n  k@[x]w*(a /A\n  r /r\n';
  const key = '@[k@[x\\]w*(a]';
  const html = '<a href="/A">k@[x]w*(a</a>';
  for (const [sibling, output] of [
    ['@[r \\@[x](title="]")', '<a href="/r" title="]">@[x</a>'],
    ['*(\\@[x \\) d] end)', '<strong>@[x ) d] end</strong>'],
  ])
    assertIndependentGroups(definitions, [key, sibling], [html, output]);

  const group = '*(' + key + ' ![r *(open])';
  assert.equal(parse.scanInlineGroup(group, 0), group.length);
  assert.equal(
    pg.render(definitions + 'p ' + group, {warnings: []}),
    '<p><strong>' + html + ' <img src="/r" alt="*(open"></strong></p>',
  );
});

test('escapes and ordinary parentheses stay opaque in a mixed reference name', () => {
  const sibling = '@[r \\@[x](title="]")';
  for (const name of [
    'k@[x]w\\*(a',
    'k@[x]\\*(a',
    'k@[x]x(y)*(a',
    'k@[x]x(y)\\*(a',
    'k@[x]#(a',
    'k@[x])#(b',
    'k@[x]))#(tag',
    'k@[x])*(a',
  ]) {
    const refs = 'references\n  k@[x /short\n  ' + name + ' /A\n  r /r\n';
    for (const [sigil, html] of [
      ['@', '<a href="/A">' + name + '</a>'],
      ['!', '<img src="/A" alt="">'],
    ]) {
      const item = sigil + '[' + referenceSpelling(name) + ']';
      assert.equal(parse.scanInlineGroup(item, 0), item.length);
      assert.equal(
        pg.render(refs + 'p ' + item, {warnings: []}),
        '<p>' + html + '</p>',
      );
      assertIndependentGroups(
        refs,
        [item, sibling],
        [html, '<a href="/r" title="]">@[x</a>'],
      );
    }
  }
});

test('a complete inline tag after an opaque key keeps its quoted bracket', () => {
  const refs = 'references\n  k@[x /short\n';
  const first = '@[k@[x]';
  const tag = '#(b(title="]") T)';
  assertIndependentGroups(
    refs,
    [first, tag],
    ['<a href="/short">k@[x</a>', '<b title="]">T</b>'],
  );
  const outer = '*(' + first + ')';
  assertIndependentGroups(
    refs,
    [outer, tag],
    ['<strong><a href="/short">k@[x</a></strong>', '<b title="]">T</b>'],
  );
});

test('ordinary prose parentheses leave complete inline heads outside a mixed key', () => {
  const refs = 'mixin show(v)\n  i #{v}\nreferences\n  k@[x /short\n';
  const key = '@[k@[x]';
  const link = '<a href="/short">k@[x</a>';
  for (const [tag, html] of [
    ['#(b(title="]") T)', '<b title="]">T</b>'],
    ['#(.item(title="]") T)', '<div class="item" title="]">T</div>'],
    ['#(.1a(title="]") T)', '<div class="1a" title="]">T</div>'],
    ['#(b#12.x_1(title="]") T)', '<b class="x_1" id="12" title="]">T</b>'],
    ['#(#item(title="]") T)', '<div id="item" title="]">T</div>'],
    ['#(\\t1(title="](((") T)', '<t1 title="](((">T</t1>'],
    ['#(+ show ("]"))', '<i>]</i>'],
    ['#( T])', 'T]'],
  ]) {
    const source = '(see ' + key + ')' + tag;
    const expected = '(see ' + link + ')' + html;
    assert.equal(parse.scanInlineGroup(source, 5), 5 + key.length);
    assert.equal(
      pg.render(refs + 'p ' + source, {warnings: []}),
      '<p>' + expected + '</p>',
    );
    assert.equal(
      pg.render(refs + 'p.\r\n  ' + source, {warnings: []}),
      '<p>' + expected + '</p>',
    );
    assert.equal(
      pg.render(refs + ':table\n  | ' + source + ' | OK |', {warnings: []}),
      '<table><tbody><tr><td>' +
        expected +
        '</td><td>OK</td></tr></tbody></table>',
    );
  }
});

test('prose can close after complete siblings of a mixed key', () => {
  const refs = 'references\n  k@[x /short\n  r /r\n';
  for (const [middle, html] of [
    ['*(x)', '<strong>x</strong>'],
    ['*(x)~(y)', '<strong>x</strong><del>y</del>'],
    ['![r](title="T")', '<img src="/r" alt="" title="T">'],
  ]) {
    const source = '(@[k@[x]' + middle + ')#(b(title="]") T)';
    const expected =
      '(<a href="/short">k@[x</a>' + html + ')<b title="]">T</b>';
    assert.equal(parse.scanInlineGroup(source, 1), 8);
    assert.equal(
      pg.render(refs + 'p ' + source, {warnings: []}),
      '<p>' + expected + '</p>',
    );
    assert.equal(
      pg.render(refs + 'p.\r\n  ' + source, {warnings: []}),
      '<p>' + expected + '</p>',
    );
    assert.equal(
      pg.render(refs + ':table\n  | ' + source + ' | OK |', {warnings: []}),
      '<table><tbody><tr><td>' +
        expected +
        '</td><td>OK</td></tr></tbody></table>',
    );
  }
});

test('literal siblings of mixed keys can contain unfinished shorthand markers', () => {
  const refs = 'references\n  k@[x /short\n';
  for (const [item, markup] of [
    ['@[k@[x]', '<a href="/short">k@[x</a>'],
    ['![k@[x]', '<img src="/short" alt="">'],
  ])
    for (const [sibling, html] of [
      ['`(]@[)', '<code>]@[</code>'],
      ['`(] @[x)', '<code>] @[x</code>'],
      ['!(pic ] ![x)', '<img src="pic" alt="] ![x">'],
      ['?(x ] ^[y)', '<abbr title="] ^[y">x</abbr>'],
      ['@(/]@[x)', '<a href="/]@[x">/]@[x</a>'],
    ])
      assertIndependentGroups(refs, [item, sibling], [markup, html]);

  const name = 'k@[x])`(a';
  assertIndependentGroups(
    refs + '  ' + name + ' /A\n',
    ['@[' + referenceSpelling(name) + ']', '#(b(title=")") T)'],
    ['<a href="/A">' + name + '</a>', '<b title=")">T</b>'],
  );
});

test('unfinished markers in code cannot claim a later reference bracket', () => {
  const name = 'k@[x])`(a';
  const refs = 'references\n  k@[x /short\n  ' + name + ' /A\n  r /r\n';
  for (const [key, first] of [
    ['@[k@[x]', '<a href="/short">k@[x</a>'],
    ['![k@[x]', '<img src="/short" alt="">'],
  ]) {
    assertIndependentGroups(
      refs,
      [key, '`(]@[)', '@[r]'],
      [first, '<code>]@[</code>', '<a href="/r">r</a>'],
    );
    assertIndependentGroups(
      refs,
      [key, '`(] @[r @[r])', '![r \\@[x](data[y])'],
      [first, '<code>] @[r @[r]</code>', '<img src="/r" alt="@[x" data[y]>'],
    );
  }
  assertIndependentGroups(
    refs,
    ['@[' + referenceSpelling(name) + ']', '@[r hi)]'],
    ['<a href="/A">' + name + '</a>', '<a href="/r">hi)</a>'],
  );
});

test('nested examples after a mixed key leave following brackets with their owners', () => {
  const refs = 'references\n  k@[x /A\n  r /r\n';
  const image = '![r \\@[x]';
  const quoted = image + '(title="]]")';
  const quotedHtml = '<img src="/r" alt="@[x" title="]]">';
  for (const [key, first] of [
    ['@[k@[x]', '<a href="/A">k@[x</a>'],
    ['![k@[x]', '<img src="/A" alt="">'],
  ]) {
    for (const text of ['] *(@[x)', '] #(b ~(![x))', '] @(/go ^[x)', ']@[']) {
      const code = '`(' + text + ')';
      const html = '<code>' + text + '</code>';
      assertIndependentGroups(
        refs,
        [key, code, '`(])'],
        [first, html, '<code>]</code>'],
      );
      assertIndependentGroups(
        refs,
        [key, code, quoted],
        [first, html, quotedHtml],
      );
    }
    assertIndependentGroups(refs, [key, quoted], [first, quotedHtml]);
    assertIndependentGroups(
      refs,
      [key, image + '(data[y] title="]")'],
      [first, '<img src="/r" alt="@[x" data[y] title="]">'],
    );
  }
});

test('an escaped image leaves literal examples intact inside complete following elements', () => {
  const refs = 'references\n  r /r\n  k@[x /short\n';
  const image = '![r \\@[x]';
  const html = '<img src="/r" alt="@[x">';
  const wrapped = '*(' + image + ')';
  const strong = '<strong>' + html + '</strong>';
  for (const [item, tag] of [
    ['`(]@[)', '<code>]@[</code>'],
    ['`(] *(@[x))', '<code>] *(@[x)</code>'],
    ['*(`(]@[))', '<strong><code>]@[</code></strong>'],
    ['!(pic ] ![x)', '<img src="pic" alt="] ![x">'],
    ['?(word ] ^[x)', '<abbr title="] ^[x">word</abbr>'],
    ['#(b(title="]@[") T)', '<b title="]@[">T</b>'],
  ]) {
    assertIndependentGroups(refs, [image, item], [html, tag]);
    assertIndependentGroups(refs, [wrapped, item], [strong, tag]);
    assertIndependentGroups(
      refs,
      ['@[k@[x]', wrapped, item],
      ['<a href="/short">k@[x</a>', strong, tag],
    );
  }
  // An unfinished formatting example is literal inside the alternative.
  assertIndependentGroups(
    refs,
    ['![r \\@[x\\] *(open]', image, '#(i(title="]") foo)'],
    ['<img src="/r" alt="@[x] *(open">', html, '<i title="]">foo</i>'],
  );
});

test('nested reference text balances its own brackets after a literal opener', () => {
  const refs = 'references\n  r /r\n';
  for (const outer of ['@', '!']) {
    for (const depth of [0, 1, 3]) {
      const prefix = '@[s '.repeat(depth);
      const suffix = ' end]'.repeat(depth);
      const first = outer + '[r ' + prefix + '\\@[y]' + suffix;
      const label = prefix + '@[y' + '] end'.repeat(depth);
      const html =
        outer === '@'
          ? '<a href="/r">' + label + '</a>'
          : '<img src="/r" alt="' + label + '">';
      for (const value of [']', ']@[', ']]']) {
        const attrs = 'title="' + value + '"';
        assertIndependentGroups(
          refs,
          [first + '(' + attrs + ')', '`(])'],
          [html.replace('>', ' ' + attrs + '>'), '<code>]</code>'],
        );
        assertIndependentGroups(
          refs,
          [first, '![r](' + attrs + ')'],
          [html, '<img src="/r" alt="" ' + attrs + '>'],
        );
        assertIndependentGroups(
          refs,
          [first, '@[r](' + attrs + ')'],
          [html, '<a href="/r" ' + attrs + '>r</a>'],
        );
      }
    }
  }
});

test('nested reference text keeps parenthesized prose after its closing bracket', () => {
  const refs = 'references\n  k@[x /short\n  k@[x] /actual\n  r /r\n';
  for (const outer of ['@', '!']) {
    for (const inner of ['@', '!', '^']) {
      const label = 'see ' + inner + "[draft](don't) here";
      const item = outer + '[k@[x\\] ' + label + ']';
      const html =
        outer === '@'
          ? '<a href="/actual">' + label + '</a>'
          : '<img src="/actual" alt="' + label + '">';
      assertIndependentGroups(
        refs,
        [item, '*(end)'],
        [html, '<strong>end</strong>'],
      );
    }
    assertIndependentGroups(
      refs,
      [outer + '[k@[x]', '![r \\@[x](title="]]")'],
      [
        outer === '@'
          ? '<a href="/short">k@[x</a>'
          : '<img src="/short" alt="">',
        '<img src="/r" alt="@[x" title="]]">',
      ],
    );
  }
});

test('impossible tag heads cannot claim the explicit label of a mixed key', () => {
  for (const head of [
    '1',
    '_',
    '+1',
    '\\1',
    '.1',
    '.-',
    '#',
    'a#',
    'a.item.1',
    'a(foo).1',
    'a#first.1-',
    '\\a.1',
    'a@',
    'a-',
    'a/',
    'a//',
    'a(foo)/',
    'a(foo)@',
    'a(foo)b',
    'a(foo)(bar)',
    'a#tag(id=x)',
    'a.klass:x',
    '+call/',
    '+call().1',
    '+call()?',
  ]) {
    const name = 'k@[x]#(' + head;
    const refs = 'references\n  r /r\n  ' + name + ' /A\n';
    for (const [sigil, html] of [
      ['@', '<a href="/A">hi</a>'],
      ['!', '<img src="/A" alt="hi">'],
    ]) {
      const key = sigil + '[' + referenceSpelling(name) + ' hi]';
      assertIndependentGroups(
        refs,
        [key, '@[r \\@[x](title="]")'],
        [html, '<a href="/r" title="]">@[x</a>'],
      );
      assert.equal(
        pg.render(refs + 'p (' + key + ')', {warnings: []}),
        '<p>(' + html + ')</p>',
      );
    }
  }
});

test('inline heads are parsed only after the reference name ends', () => {
  const defs = 'references\n  k@[x /short\nmixin call\n  i C\n';
  for (const [key, html] of [
    ['@[k@[x]', '<a href="/short">k@[x</a>'],
    ['![k@[x]', '<img src="/short" alt="">'],
  ]) {
    for (const [head, expected] of [
      [':text(a A)', 'hi]'],
      [':text(a):text(a)', 'hi]'],
      [':text:verbatim', 'hi]'],
      ['b: :text:verbatim', '<b>hi]</b>'],
    ])
      assertIndependentGroups(
        defs,
        [key, '#(' + head + ' hi])'],
        [html, expected],
      );
  }
  for (const [head, code] of [
    [':text(filename=x)', 'RESERVED_FILTER_OPTION'],
    ['mixin', 'UNEXPECTED_TEXT'],
    ['+call().css', 'UNSUPPORTED_MIXIN_CALL_ATTRIBUTES'],
    ['+call()(id=x)', 'UNSUPPORTED_MIXIN_CALL_ATTRIBUTES'],
  ]) {
    assert.throws(() => pg.render(defs + 'p (@[k@[x]#(' + head + ' hi])'), {
      code: 'PUGNEUM:' + code,
    });
    const name = 'k@[x]#(' + head;
    assert.equal(
      pg.render(
        'references\n  ' +
          name +
          ' /long\nmixin call\n  i C\np (@[' +
          referenceSpelling(name) +
          ' hi])',
        {warnings: []},
      ),
      '<p>(<a href="/long">hi</a>)</p>',
    );
  }
});

test('a reference preserves the syntax and diagnostics of the following head', () => {
  const first = '@[k@[x]';
  for (const prefix of [
    'b',
    'b#x',
    '.a',
    'b: :text',
    ':text',
    ':text:text',
    'mixin',
    'given',
    'include',
    'extends',
  ])
    for (const suffix of [
      '',
      '(a A)',
      '(class class)',
      '(filename=name)',
      '(a a)',
      '(a):text(a)',
      ':text',
      '(a)(b)',
      '(id=y)',
      '.foo',
    ]) {
      const sibling = '#(' + prefix + suffix + ' hi])';
      const line = first + sibling;
      assert.equal(parse.scanInlineGroup(line, 0), first.length, sibling);
      assert.equal(
        parse.prepareInlineText(line).scanInlineGroup(0),
        first.length,
        sibling,
      );
      const raw = lex('p ' + line);
      try {
        parse(lex('p ' + sibling));
      } catch (error) {
        assert.match(error.code, /^PUGNEUM:/);
        const expected = {
          code: error.code,
          line: error.line,
          column: error.column + first.length,
        };
        assert.throws(() => parse(raw), expected, sibling);
        assert.throws(() => parse(parse.expandInline(raw)), expected, sibling);
        continue;
      }
      const expanded = parse.expandInline(raw);
      assert.equal(
        expanded.find((t) => t.type === 'end-ref-link').loc.start.column,
        2 + first.length,
      );
      const tree = parse(raw);
      assert.deepEqual(tree, parse(expanded), sibling);
      // Use prose of the same width to isolate the head without moving it.
      const padding = ' '.repeat(first.length);
      const comparison = parse(lex('p ' + padding + sibling));
      const [space, ...after] = comparison.nodes[0].block.nodes;
      assert.equal(space.val, padding, sibling);
      assert.ok(after.length, sibling);
      assert.deepEqual(
        tree.nodes[0].block.nodes,
        [...parse(lex('p ' + first)).nodes[0].block.nodes, ...after],
        sibling,
      );
    }
});

test('a tag after a short reference retains its fields and physical columns', () => {
  const tree = parse(lex('p @[k@[x]#(b(id=y) hi])'));
  const nodes = tree.nodes[0].block.nodes;
  assert.deepEqual(
    nodes.map((n) => [n.type, n.name, n.column]),
    [
      ['ReferenceLink', 'k@[x', 3],
      ['Tag', 'b', 12],
    ],
  );
  const tag = nodes[1];
  assert.deepEqual(
    tag.attrs.map((a) => [a.name, a.val, a.column]),
    [['id', 'y', 14]],
  );
  assert.deepEqual(
    tag.block.nodes.map((n) => [n.type, n.val, n.column]),
    [['Text', 'hi]', 20]],
  );
});

test('multiline sibling heads preserve physical offsets after a reference', () => {
  for (const nl of ['\n', '\r', '\r\n'])
    for (const key of ['@[k@[x]', '![k@[x]'])
      for (const head of [
        'em:' + nl + 'b hi]',
        '+' + nl + 'show("]")',
        '+show' + nl + '("]")',
        'b:' + nl + '  :text:verbatim hi]',
      ]) {
        const before = '🌱 ';
        const line = before + key + '#(' + head + ')';
        const start = before.length + key.length;
        assert.equal(parse.scanInlineGroup(line, before.length), start, line);
        assert.equal(parse.scanInlineGroup(line, start), line.length, line);
      }
});

test('a complete inline head after a mixed key keeps its own text', () => {
  const defs = 'references\n  k@[x /short\nmixin call\n  i C\n';
  for (const [head, html] of [
    ['a(ok).css', '<a class="css" ok>hi]</a>'],
    ['em: b', '<em><b>hi]</b></em>'],
    ['b#tag(foo)', '<b id="tag" foo>hi]</b>'],
    ['a#id.cls(class=bar)', '<a class="cls bar" id="id">hi]</a>'],
    ['+call()', '<i>C</i>'],
  ]) {
    assertIndependentGroups(
      defs,
      ['@[k@[x]', '#(' + head + ' hi])'],
      ['<a href="/short">k@[x</a>', html],
    );
  }
});

test('proposed attributes in a mixed key cannot close inside following prose escapes', () => {
  for (const name of ['k@[x](a', 'k@[x](#(a', 'k@[x](data[y']) {
    const refs = 'references\n  ' + name + ' /A\n';
    const key = '@[' + referenceSpelling(name) + ']';
    const html = '<a href="/A">' + name + '</a>';
    const escapes = '\\)'.repeat(name.includes('#(') ? 2 : 1);
    assertIndependentGroups(
      refs,
      [key, '*(' + escapes + ')'],
      [html, '<strong>' + escapes.replaceAll('\\', '') + '</strong>'],
    );
  }
  const refs = 'references\n  k@[x /short\n';
  assertIndependentGroups(
    refs,
    ['@[k@[x](data[y] title="]")', '*(\\))'],
    ['<a href="/short" data[y] title="]">k@[x</a>', '<strong>)</strong>'],
  );
});

// An alternative can contain a literal bracket followed by apparent syntax.
// Escape its closing bracket independently of the literal opener.
function imageWithExample(tail) {
  return '![r \\@[x\\]' + tail + ']';
}

test('complete siblings retain their own reference keys, escapes and enclosing delimiters', () => {
  const refs = 'references\n  doc@[draft /docs\n  r /r\n';
  const key = ['@[doc@[draft]', '<a href="/docs">doc@[draft</a>'];
  const image = [
    imageWithExample(' *(open'),
    '<img src="/r" alt="@[x] *(open">',
  ];
  const bare = ['![r \\@[open]', '<img src="/r" alt="@[open">'];
  const titled = [
    '![r \\@[open](title="]")',
    '<img src="/r" alt="@[open" title="]">',
  ];
  const strong = ['*(\\@[x \\) d] end)', '<strong>@[x ) d] end</strong>'];
  const wrap = ([item, html]) => [
    '*(' + item + ')',
    '<strong>' + html + '</strong>',
  ];
  for (const [[first, left], [second, right]] of [
    [key, strong],
    [key, ['#(i \\@[x \\) d] end)', '<i>@[x ) d] end</i>']],
    [key, wrap(['![doc@[draft]', '<img src="/docs" alt="">'])],
    [image, strong],
    [wrap(bare), ['`(])', '<code>]</code>']],
    [
      ['#(i ' + bare[0] + ')', '<i>' + bare[1] + '</i>'],
      ['#(b ])', '<b>]</b>'],
    ],
    [wrap(image), titled],
    [
      ['#(i ' + image[0] + ')', '<i>' + image[1] + '</i>'],
      ['@[r \\@[open](data[y]=yes)', '<a href="/r" data[y]="yes">@[open</a>'],
    ],
    [image, titled],
    [
      titled,
      wrap([imageWithExample('(data[y'), '<img src="/r" alt="@[x](data[y">']),
    ],
    [bare, wrap(image)],
    [wrap(bare), ['!(/i)(title="]")', '<img src="/i" alt="" title="]">']],
    [
      ['@[r \\@[x]', '<a href="/r">@[x</a>'],
      ['![r](title="]")', '<img src="/r" alt="" title="]">'],
    ],
    [bare, ['@[r `(])]', '<a href="/r"><code>]</code></a>']],
    [
      bare,
      ['![r \\@[y\\] o](title="]")', '<img src="/r" alt="@[y] o" title="]">'],
    ],
    [
      [imageWithExample('(data[y'), '<img src="/r" alt="@[x](data[y">'],
      ["Here's `(it's)", "Here's <code>it's</code>"],
    ],
    [
      [imageWithExample("(don't"), '<img src="/r" alt="@[x](don\'t">'],
      ["`(don't)", "<code>don't</code>"],
    ],
  ]) {
    for (const [item, html] of [
      [first, left],
      [second, right],
    ]) {
      assert.equal(
        pg.render(refs + 'p ' + item, {warnings: []}),
        '<p>' + html + '</p>',
      );
    }
    assertIndependentGroups(refs, [first, second], [left, right]);
  }
});

test('unquoted attribute backslashes remain literal after a reference', () => {
  const refs = 'references\n  r /r\n';
  for (const [sigil, tag] of [
    ['!', 'img'],
    ['@', 'a'],
  ]) {
    for (const attrs of ['data[y]=C:\\', 'title="]" data-root=C:\\']) {
      const source = sigil + '[r \\@[x](' + attrs + ')';
      assert.equal(parse.scanInlineGroup(source, 0), source.length);
      const html = pg.render(refs + 'p ' + source);
      assert.ok(html.startsWith('<p><' + tag + ' '));
      assert.ok(html.includes('="C:\\">'), html);
    }
  }
});

test('outside prose respects both complete attributes and escaped parentheses', () => {
  const refs = 'references\n  r /r\n';
  for (const [opening, tag] of [
    ['*(', 'strong'],
    ['#(i ', 'i'],
  ]) {
    const image = '![r \\@[x]';
    const literal = imageWithExample('(a');
    for (const [body, html] of [
      [image + '(x=z\\)', '<img src="/r" alt="@[x" x="z\\">'],
      [image + '(data[y]=C:\\)', '<img src="/r" alt="@[x" data[y]="C:\\">'],
      [
        image + '(title="]" data-root=C:\\)',
        '<img src="/r" alt="@[x" title="]" data-root="C:\\">',
      ],
      [image + '(title="(")', '<img src="/r" alt="@[x" title="(">'],
      [literal + ' \\)', '<img src="/r" alt="@[x](a"> )'],
      [literal + ' (hi \\))', '<img src="/r" alt="@[x](a"> (hi ))'],
      [
        literal + ' (one (two \\)))',
        '<img src="/r" alt="@[x](a"> (one (two )))',
      ],
      [
        literal + ' (hi \\) `(x))',
        '<img src="/r" alt="@[x](a"> (hi ) <code>x</code>)',
      ],
    ]) {
      const first = opening + body + ')';
      const result = '<' + tag + '>' + html + '</' + tag + '>';
      assertIndependentGroups(
        refs,
        [first, '`(])'],
        [result, '<code>]</code>'],
      );
    }
  }
  const image = imageWithExample('(a');
  assert.equal(parse.scanInlineGroup(image + ' \\)', 0), image.length);
  assert.equal(parse.scanInlineGroup(image + ' (hi \\))', 0), image.length);
});

test('attached reference fields and image examples keep separate wrapper boundaries', () => {
  const refs = 'references\n  r /r\n';
  for (const attrs of ['title="]"', 'data[y]', 'title="ok"']) {
    for (const [sigil, html] of [
      ['@', '<a href="/r" ' + attrs + '>@[x</a>'],
      ['!', '<img src="/r" alt="@[x" ' + attrs + '>'],
    ]) {
      const first = sigil + '[r \\@[x](' + attrs + ')';
      const left = '*(' + first;
      assert.equal(parse.scanInlineGroup(left, 0), -1);
      assert.throws(() => pg.render(refs + 'p ' + left), {
        code: 'PUGNEUM:NO_END_BRACKET',
      });
      for (const [tail, standalone] of [
        ['(a'],
        [' *(open', '<strong>open]</strong>'],
        ['(src=x data[y'],
        [' #(b(attr'],
        [' `(open', '<code>open]</code>'],
      ]) {
        if (standalone) {
          const right = '*(![r \\@[x]' + tail + ']))';
          const before = '<strong>' + html + '</strong>';
          const after =
            '<strong><img src="/r" alt="@[x"> ' + standalone + '</strong>';
          assert.equal(parse.scanInlineGroup(right, 0), right.length);
          assert.equal(pg.render(refs + 'p ' + right), '<p>' + after + '</p>');
          assertIndependentGroups(
            refs,
            [left + ')', right, '`(])'],
            [before, after, '<code>]</code>'],
          );
        }
        // An escaped bracket keeps the same suffix inside the alternative.
        const child = '*(' + imageWithExample(tail) + ')';
        const group = '*(' + first + ' ' + child + ')';
        const image = '<img src="/r" alt="@[x]' + tail + '">';
        const result =
          '<strong>' + html + ' <strong>' + image + '</strong></strong>';
        assert.equal(parse.scanInlineGroup(group, 0), group.length);
        assert.equal(pg.render(refs + 'p ' + group), '<p>' + result + '</p>');
        assertIndependentGroups(
          refs,
          [group, '`(])'],
          [result, '<code>]</code>'],
        );
      }
    }
  }
});

test('an image with a literal bracket leaves following code and rich references intact', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  assertIndependentGroups(
    refs,
    [imageWithExample(' #(b'), '`(\\))'],
    ['<img src="/r" alt="@[x] #(b">', '<code>)</code>'],
  );
  assertIndependentGroups(
    refs,
    [imageWithExample(' `(a'), '@[r \\@[x ) y]'],
    ['<img src="/r" alt="@[x] `(a">', '<a href="/r">@[x ) y</a>'],
  );

  const line = image + ' `(]) @[r inner] tail]';
  assert.equal(parse.scanInlineGroup(line, 0), image.length);
  assert.equal(
    pg.render(refs + 'p ' + line),
    '<p><img src="/r" alt="@[x"> <code>]</code> <a href="/r">inner</a> tail]</p>',
  );
  const literal = imageWithExample(' `(\\]) @[r inner] tail');
  assert.equal(parse.scanInlineGroup(literal, 0), literal.length);
  assert.equal(
    pg.render(refs + 'p ' + literal),
    '<p><img src="/r" alt="@[x] `(]) @[r inner] tail"></p>',
  );

  const tag = '*(' + image + ' #(b(title="]") hi))';
  assert.equal(parse.scanInlineGroup(tag, 0), tag.length);
  assert.equal(
    pg.render(refs + 'p ' + tag),
    '<p><strong><img src="/r" alt="@[x"> <b title="]">hi</b></strong></p>',
  );
});

test('an unfinished code span cannot use the closer reserved by a preceding image', () => {
  const refs = 'references\n  r /r\n';
  const first = '![r \\@[x](title="] !()")';
  const second = imageWithExample(' `(a');
  const group = '*(' + first + ' ' + second + ')';
  const expected =
    '<strong><img src="/r" alt="@[x" title="] !()"> <img src="/r" alt="@[x] `(a"></strong>';
  assert.equal(parse.scanInlineGroup(group, 0), group.length);
  assert.equal(pg.render(refs + 'p ' + group), '<p>' + expected + '</p>');
  assert.equal(
    pg.render(refs + 'p.\r\n  *(' + first + '\r\n    ' + second + ')'),
    '<p>' + expected + '</p>',
  );
  assert.equal(
    pg.render(refs + ':table\n  | ' + group + ' |'),
    '<table><tbody><tr><td>' + expected + '</td></tr></tbody></table>',
  );
});

test('a third group cannot supply a closer to either of two earlier images', () => {
  const refs = 'references\n  r /r\n';
  const bare = ['![r \\@[x]', '<img src="/r" alt="@[x">'];
  const open = [
    imageWithExample(' *(open'),
    '<img src="/r" alt="@[x] *(open">',
  ];
  const bracket = [
    imageWithExample('(data[y'),
    '<img src="/r" alt="@[x](data[y">',
  ];
  const strong = ([item, html]) => [
    '*(' + item + ')',
    '<strong>' + html + '</strong>',
  ];
  const code = ['`(])', '<code>]</code>'];
  const escaped = ['*(\\@[x \\) d] end)', '<strong>@[x ) d] end</strong>'];
  const resource = [
    imageWithExample(' !("" alt'),
    '<img src="/r" alt="@[x] !(&quot;&quot; alt">',
  ];
  const fragment = strong([
    imageWithExample(' `(a'),
    '<img src="/r" alt="@[x] `(a">',
  ]);
  const attributed = [
    bare[0] + '(data[y])',
    '<img src="/r" alt="@[x" data[y]>',
  ];
  const genuine = [bare[0] + ' *(open])', bare[1] + ' <strong>open]</strong>'];
  for (const groups of [
    [open, bare, code],
    [strong(open), bare, code],
    [bare, strong(bracket), code],
    [strong(bare), strong(strong(bracket)), code],
    [strong(bracket), bare, escaped],
    [strong(resource), bare, strong(genuine)],
    [strong(resource), attributed],
    [strong(bracket), attributed],
    [strong(bracket), strong(attributed)],
    [strong(strong(bracket)), strong(attributed)],
    [strong(bracket), strong(strong(attributed))],
    [
      strong([
        imageWithExample('(src=x data[y'),
        '<img src="/r" alt="@[x](src=x data[y">',
      ]),
      attributed,
    ],
    [strong(bracket), bare, ['@(/x ] T)', '<a href="/x">] T</a>']],
    [fragment, bare, ['!(a ])', '<img src="a" alt="]">']],
    [fragment, bare, ['@(/x ])', '<a href="/x">]</a>']],
    [fragment, bare, ['#(b hi])', '<b>hi]</b>']],
    [fragment, bare, ['*(#(b hi)])', '<strong><b>hi</b>]</strong>']],
    [fragment, bare, ['~(`(hi)])', '<del><code>hi</code>]</del>']],
    [fragment, bare, ['*(@[r]])', '<strong><a href="/r">r</a>]</strong>']],
    [
      fragment,
      bare,
      ['*(\\#(i #(b hi))])', '<strong>#(i <b>hi</b>)]</strong>'],
    ],
    [fragment, bare, ['*(\\*(#(b hi))])', '<strong>*(<b>hi</b>)]</strong>']],
    [fragment, bare, ['~(\\@[i #(b hi)]])', '<del>@[i <b>hi</b>]]</del>']],
    [
      fragment,
      bare,
      ['*(\\*(\\*(#(b hi)))])', '<strong>*(*(<b>hi</b>))]</strong>'],
    ],
  ]) {
    assertIndependentGroups(
      refs,
      groups.map(([item]) => item),
      groups.map(([, html]) => html),
    );
  }
});

test('plain and escaped formatting examples still share the outer wrapper', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  for (const [content, text = content] of [
    ['hi'],
    ['\\#(b hi)'],
    ['a (b)'],
    ['\\*(\\#(b hi))'],
    ['\\@[hi\\]', '@[hi]'],
  ]) {
    const source =
      '*(' + image + ' `(a]) ' + imageWithExample(' *(' + content) + ')';
    assert.equal(parse.scanInlineGroup(source, 0), source.length);
    assert.equal(
      pg.render(refs + 'p ' + source),
      '<p><strong><img src="/r" alt="@[x"> <code>a]</code> <img src="/r" alt="@[x] *(' +
        text +
        '"></strong></p>',
    );
  }
});

test('a later wrapper cannot supply a closer to an image alternative', () => {
  const refs = 'references\n  r /r\n';
  const first = '![r \\@[x](title="] !()")';
  for (const tail of [' `(a', ' *(open', '(src=x data[y']) {
    const group = '*(' + first + ' ' + imageWithExample(tail) + ')';
    const html =
      '<strong><img src="/r" alt="@[x" title="] !()"> <img src="/r" alt="@[x]' +
      tail +
      '"></strong>';
    assertIndependentGroups(refs, [group, group], [html, html]);
  }
});

test('image examples preserve enclosing delimiters across repeated groups', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  for (const [title, tail, depth, after] of [
    [']', '(a', 1, ''],
    ['])@()', ' *(o', 2, ''],
    [']', '(data[y', 2, ''],
    [']', ' `(a', 2, ' end'],
    [']', ' !(src', 2, ''],
    [']', ' `(', 1, ''],
  ]) {
    const body = image + '(title="' + title + '") ' + imageWithExample(tail);
    const html =
      '<img src="/r" alt="@[x" title="' +
      title +
      '"> <img src="/r" alt="@[x]' +
      tail +
      '">';
    const group =
      '*('.repeat(depth) + body + ')' + after + ')'.repeat(depth - 1);
    const output =
      '<strong>'.repeat(depth) +
      html +
      '</strong>' +
      after +
      '</strong>'.repeat(depth - 1);
    assert.equal(parse.scanInlineGroup(group, 0), group.length, group);
    assert.equal(pg.render(refs + 'p ' + group), '<p>' + output + '</p>');
    assertIndependentGroups(refs, [group, group], [output, output]);
    assertIndependentGroups(
      refs,
      [group, '*(\\@[a \\) y] end)'],
      [output, '<strong>@[a ) y] end</strong>'],
    );
    assertIndependentGroups(
      refs,
      [group, image + '(data[y])'],
      [output, '<img src="/r" alt="@[x" data[y]>'],
    );
  }
});

test('a later bracket cannot pair an escape inside a bounded image alternative', () => {
  const refs = 'references\n  r /r\n';
  const group = '*(![r \\@[x](title="]") ![r \\@[x\\] *(\\@[x])';
  const html =
    '<strong><img src="/r" alt="@[x" title="]"> <img src="/r" alt="@[x] *(@[x"></strong>';
  for (const [after, output] of [
    [group, html],
    ['@[r]', '<a href="/r">r</a>'],
    ['`(])', '<code>]</code>'],
    ['*(\\@[x \\) y] end)', '<strong>@[x ) y] end</strong>'],
  ])
    assertIndependentGroups(refs, [group, after], [html, output]);
});

test('intervening elements leave the outer closer for a literal image', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  const base = '<img src="/r" alt="@[x" ';
  for (const attr of ['title="])"', 'data[y]']) {
    for (const [middle, output] of [
      ['*(M)', '<strong>M</strong>'],
      ['*(M) #(b N)', '<strong>M</strong> <b>N</b>'],
      ['@[r M]', '<a href="/r">M</a>'],
      [image + '(title="]")', base + 'title="]">'],
    ]) {
      const group =
        '*(' +
        image +
        '(' +
        attr +
        ') ' +
        middle +
        ' ' +
        imageWithExample('(src=x data[y') +
        ')';
      const html =
        '<strong>' +
        base +
        attr +
        '> ' +
        output +
        ' <img src="/r" alt="@[x](src=x data[y"></strong>';
      assert.equal(parse.scanInlineGroup(group, 0), group.length);
      assert.equal(pg.render(refs + 'p ' + group), '<p>' + html + '</p>');
      assertIndependentGroups(
        refs,
        [group, '@[r]'],
        [html, '<a href="/r">r</a>'],
      );
    }
  }
});

test('prose after a literal image leaves its wrapper free to close', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  const next = '*(' + image + '(data[y]))';
  const nextHtml = '<strong><img src="/r" alt="@[x" data[y]></strong>';
  for (const [tail, text] of [
    [' ', ' '],
    [' end', ' end'],
    [' *(after)', ' <strong>after</strong>'],
    [' #(b hi)', ' <b>hi</b>'],
    [' `(hi)', ' <code>hi</code>'],
  ]) {
    const group = '*(' + imageWithExample('(data[y') + tail + ')';
    const html =
      '<strong><img src="/r" alt="@[x](data[y">' + text + '</strong>';
    assertIndependentGroups(refs, [group, next], [html, nextHtml]);

    for (const title of [']', '] more']) {
      const shared =
        '*(' +
        image +
        '(title="' +
        title +
        '") *(M) ' +
        imageWithExample('(src=x data[y') +
        tail +
        ')';
      const expected =
        '<strong><img src="/r" alt="@[x" title="' +
        title +
        '"> <strong>M</strong> <img src="/r" alt="@[x](src=x data[y">' +
        text +
        '</strong>';
      assert.equal(parse.scanInlineGroup(shared, 0), shared.length, shared);
      assert.equal(pg.render(refs + 'p ' + shared), '<p>' + expected + '</p>');
      assertIndependentGroups(refs, [shared, next], [expected, nextHtml]);
    }
  }
});

test('literal spans in image text leave trailing prose inside the wrapper', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  const attributed = image + '(data[y])';
  const tag = '<img src="/r" alt="@[x" data[y]>';
  for (const fragment of [' `(a', ' !(pic alt', ' ?(word meaning']) {
    const item = imageWithExample(fragment);
    const html = '<img src="/r" alt="@[x]' + fragment + '">';
    for (const [suffix, text] of [
      [' end', ' end'],
      [' #(b hi)', ' <b>hi</b>'],
    ]) {
      const group = '*(' + item + suffix + ')';
      const expected = '<strong>' + html + text + '</strong>';
      assertIndependentGroups(refs, [group, attributed], [expected, tag]);

      const titled = '*(' + image + '(title="]") ' + item + suffix + ')';
      assert.equal(parse.scanInlineGroup(titled, 0), titled.length);
      assert.equal(
        pg.render(refs + 'p ' + titled),
        '<p><strong><img src="/r" alt="@[x" title="]"> ' +
          html +
          text +
          '</strong></p>',
      );
    }
    assertIndependentGroups(
      refs,
      ['*((' + item + ' ' + attributed + '))', attributed],
      ['<strong>(' + html + ' ' + tag + ')</strong>', tag],
    );
  }
});

test('literal image text leaves bare and attributed siblings inside prose pairs', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  const attributed = image + '(data[y])';
  const tag = '<img src="/r" alt="@[x"';
  const prefix = '*(' + image + ' )';
  const line = prefix + ' then @[r inner] tail])';
  assert.equal(parse.scanInlineGroup(line, 0), prefix.length);
  assert.equal(
    pg.render(refs + 'p ' + line),
    '<p><strong><img src="/r" alt="@[x"> </strong> then <a href="/r">inner</a> tail])</p>',
  );
  const literal = '*(' + imageWithExample(' ) then @[r inner] tail') + ')';
  assert.equal(parse.scanInlineGroup(literal, 0), literal.length);
  assert.equal(
    pg.render(refs + 'p ' + literal),
    '<p><strong><img src="/r" alt="@[x] ) then @[r inner] tail"></strong></p>',
  );
  for (const depth of [0, 1, 2]) {
    const open = '('.repeat(depth);
    const close = ')'.repeat(depth);
    for (const [last, html] of [
      [image, tag + '>'],
      [attributed, tag + ' data[y]>'],
    ]) {
      const first =
        '*(' + open + imageWithExample('(data[y') + ' ' + last + close + ')';
      const expected =
        '<strong>' +
        open +
        '<img src="/r" alt="@[x](data[y"> ' +
        html +
        close +
        '</strong>';
      assert.equal(parse.scanInlineGroup(first, 0), first.length);
      assert.equal(pg.render(refs + 'p ' + first), '<p>' + expected + '</p>');
      assertIndependentGroups(
        refs,
        [first, attributed],
        [expected, tag + ' data[y]>'],
      );
      assertIndependentGroups(
        refs,
        [first, image + '(title="]]")'],
        [expected, tag + ' title="]]">'],
      );
    }
  }
});

test('a title and a following reference leave ordinary prose pairs inside their wrapper', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  const titled = image + '(title="]")';
  const title = '<img src="/r" alt="@[x" title="]">';
  for (const depth of [0, 1, 3]) {
    const open = '('.repeat(depth);
    const close = ')'.repeat(depth);
    for (const [next, html] of [
      [image, '<img src="/r" alt="@[x">'],
      ['![r @[s \\@[y] end]', '<img src="/r" alt="@[s @[y] end">'],
      ['@[r @[s \\@[y] end]', '<a href="/r">@[s @[y] end</a>'],
    ]) {
      const item = '*(' + open + titled + ' ' + next + close + ')';
      const output =
        '<strong>' + open + title + ' ' + html + close + '</strong>';
      for (const text of ['x', ']', ']@['])
        assertIndependentGroups(
          refs,
          [item, '`(' + text + ')'],
          [output, '<code>' + text + '</code>'],
        );
    }
  }
});

test('nested image examples keep fields separate in this cell and the next', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  const tag = '<img src="/r" alt="@[x';
  for (const depth of [1, 2]) {
    const open = '*('.repeat(depth);
    const close = ')'.repeat(depth);
    const start = '<strong>'.repeat(depth);
    const end = '</strong>'.repeat(depth);
    for (const brackets of [']', ']]']) {
      const attr = 't="' + brackets + '"';
      const next = image + '(' + attr + ')';
      const html = tag + '" ' + attr + '>';
      const group = open + image + ' ' + imageWithExample('(d[y') + close;
      const output = start + tag + '"> ' + tag + '](d[y">' + end;
      assertIndependentGroups(refs, [group, next], [output, html]);

      const literal =
        open +
        image +
        '(t="]") ' +
        next +
        ' ' +
        imageWithExample('(src=x d[y') +
        close;
      const expected =
        start + tag + '" t="]"> ' + html + ' ' + tag + '](src=x d[y">' + end;
      assertIndependentGroups(refs, [literal, next], [expected, html]);
    }
  }
});

test('closing inner wrappers leaves each remaining outer closer reserved', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  for (const depth of [1, 2, 4]) {
    const first = '*('.repeat(depth) + image + '(data[y])' + ')'.repeat(depth);
    const nested =
      '<strong>'.repeat(depth) +
      '<img src="/r" alt="@[x" data[y]>' +
      '</strong>'.repeat(depth);
    for (const [middle, html] of [
      ['', ''],
      ['#(b M) ', '<b>M</b> '],
      [image + '(data[y]) ', '<img src="/r" alt="@[x" data[y]> '],
      [
        (image + '(data[y]) ').repeat(2),
        '<img src="/r" alt="@[x" data[y]> '.repeat(2),
      ],
    ]) {
      const group =
        '*(' + first + ' ' + middle + imageWithExample('(src=x data[y') + ')';
      const expected =
        '<strong>' +
        nested +
        ' ' +
        html +
        '<img src="/r" alt="@[x](src=x data[y"></strong>';
      assert.equal(parse.scanInlineGroup(group, 0), group.length);
      assert.equal(pg.render(refs + 'p ' + group), '<p>' + expected + '</p>');
      assertIndependentGroups(refs, [group, group], [expected, expected]);
    }
  }
});

test('attached image fields report conflicts while the same text in an alternative stays literal', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  const first = '*(' + image + '(data[y])';
  for (const attrs of ['src=x', 'Alt=X', 'id=first ID=second']) {
    const second = image + '(' + attrs + ' data[y])';
    const incomplete = first + ' ' + second;
    assert.equal(parse.scanInlineGroup(incomplete, 0), -1);
    assert.throws(() => pg.render(refs + 'p ' + incomplete), {
      code: 'PUGNEUM:NO_END_BRACKET',
    });
    for (const group of [second, incomplete + ')']) {
      assert.throws(() => pg.render(refs + 'p ' + group), {
        code: attrs.startsWith('id')
          ? 'PUGNEUM:DUPLICATE_ID'
          : 'PUGNEUM:DUPLICATE_ATTRIBUTE',
      });
    }
    const shared =
      first + ' ' + imageWithExample('(' + attrs + ' data[y') + ')';
    assert.equal(parse.scanInlineGroup(shared, 0), shared.length);
    assert.equal(
      pg.render(refs + 'p ' + shared),
      '<p><strong><img src="/r" alt="@[x" data[y]> <img src="/r" alt="@[x](' +
        attrs +
        ' data[y"></strong></p>',
    );
  }
  assertIndependentGroups(
    refs,
    [
      '*(' + imageWithExample('(data[y') + ')',
      image + '(class=x CLASS=y data[y])',
    ],
    [
      '<strong><img src="/r" alt="@[x](data[y"></strong>',
      '<img class="x y" src="/r" alt="@[x" data[y]>',
    ],
  );
});

test('an image example can contain a literal field or an unfinished shorthand', () => {
  const refs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  const first = '*(' + imageWithExample('(data[y') + ')';
  const quoted = '*(' + image + '(title="] !()")';
  for (const [last, html] of [
    ['`(])', '<code>]</code>'],
    ['`(data])', '<code>data]</code>'],
    ['*(])', '<strong>]</strong>'],
    ['*(data])', '<strong>data]</strong>'],
    ['@(/x ])', '<a href="/x">]</a>'],
    ['!(pic ])', '<img src="pic" alt="]">'],
    ['#(b hi])', '<b>hi]</b>'],
  ]) {
    assertIndependentGroups(
      refs,
      [first, image, last],
      [
        '<strong><img src="/r" alt="@[x](data[y"></strong>',
        '<img src="/r" alt="@[x">',
        html,
      ],
    );
    const incomplete = quoted + ' ' + image + ' ' + last;
    assert.equal(parse.scanInlineGroup(incomplete, 0), -1);
    assert.throws(() => pg.render(refs + 'p ' + incomplete), {
      code: 'PUGNEUM:NO_END_BRACKET',
    });
    const shared =
      quoted + ' ' + imageWithExample(' ' + last.slice(0, -2)) + ')';
    assert.equal(parse.scanInlineGroup(shared, 0), shared.length, shared);
    assert.equal(
      pg.render(refs + 'p ' + shared),
      '<p><strong><img src="/r" alt="@[x" title="] !()"> <img src="/r" alt="@[x] ' +
        last.slice(0, -2) +
        '"></strong></p>',
    );
  }

  const prefix = '*(' + image + '(data[y]) ';
  assert.throws(
    () => pg.render(refs + 'p ' + prefix + image + ' !("" alt]))'),
    {
      code: 'PUGNEUM:INVALID_IMAGE',
    },
  );
  const shared = prefix + imageWithExample(' !("" alt') + ')';
  assert.equal(parse.scanInlineGroup(shared, 0), shared.length);
  assert.equal(
    pg.render(refs + 'p ' + shared),
    '<p><strong><img src="/r" alt="@[x" data[y]> <img src="/r" alt="@[x] !(&quot;&quot; alt"></strong></p>',
  );
});

test('a reference after an opaque key ends at its first unescaped label bracket', () => {
  const definitions = 'references\n  doc@[draft /docs\n  r /r\n';
  for (const [sigil, firstHtml] of [
    ['@', '<a href="/docs">doc@[draft</a>'],
    ['!', '<img src="/docs" alt="">'],
  ]) {
    const first = sigil + '[doc@[draft]';
    for (const [second, secondHtml] of [
      ['@[r \\@[x]]', '<a href="/r">@[x</a>]'],
      ['@[r \\@[x\\]]', '<a href="/r">@[x]</a>'],
      ['![r \\@[x] ok]', '<img src="/r" alt="@[x"> ok]'],
      ['![r \\@[x\\] ok]', '<img src="/r" alt="@[x] ok">'],
      ['@[r \\@[open]', '<a href="/r">@[open</a>'],
      ['![r \\@[open]', '<img src="/r" alt="@[open">'],
      ['@[r \\@[x]](title="]")', '<a href="/r">@[x</a>](title="]")'],
      ['@[r \\@[x\\]](title="]")', '<a href="/r" title="]">@[x]</a>'],
    ]) {
      for (const gap of ['', ' ']) {
        const items = first + gap + second;
        assert.equal(parse.scanInlineGroup('🌱' + items, 2), 2 + first.length);
        assert.equal(
          pg.render(definitions + 'p ' + items),
          '<p>' + firstHtml + gap + secondHtml + '</p>',
        );
      }
      assert.equal(
        pg.render(definitions + 'p.\r\n  ' + first + '\r\n  ' + second),
        '<p>' + firstHtml + '\n' + secondHtml + '</p>',
      );
      assert.equal(
        pg.render(definitions + ':table\n  | ' + first + ' | ' + second + ' |'),
        '<table><tbody><tr><td>' +
          firstHtml +
          '</td><td>' +
          secondHtml +
          '</td></tr></tbody></table>',
      );
    }
  }
});

test('table calls retain backslashes before already-literal malformed markers', () => {
  const declaration = 'mixin echo(value other)\n  span #{value}|#{other}\n';
  for (const marker of ['#{oops1}', '#{}', '#{']) {
    for (let count = 0; count <= 4; count++) {
      const value = '\\'.repeat(count) + marker;
      for (const mixed of [false, true]) {
        const call = '#(+echo(' + value + (mixed ? ' #{valid}' : '') + '))';
        const expected =
          '<span>' + value + '|' + (mixed ? '#{valid}' : '') + '</span>';
        const row = '| ' + call + ' | td(class="cell") ' + call + ' |';
        const table = ':table\n  caption ' + call + '\n  ' + row;
        const html =
          '<table><caption>' +
          expected +
          '</caption><tbody><tr><td>' +
          expected +
          '</td><td class="cell">' +
          expected +
          '</td></tr></tbody></table>';
        assert.equal(pg.render(declaration + table), html, call);
        assert.equal(
          pg.render(
            declaration +
              'mixin outer(valid)\n  ' +
              table.replaceAll('\n', '\n  ') +
              '\n+outer(bound)',
          ),
          html,
          call,
        );
        if (!mixed) {
          assert.equal(
            pg.render(declaration + 'p ' + call),
            '<p>' + expected + '</p>',
          );
          assert.equal(
            pg.render(declaration + 'mixin outer\n  p ' + call + '\n+outer'),
            '<p>' + expected + '</p>',
          );
        }
      }
    }
  }
});

test('mixed table prose and mixin calls keep malformed and valid markers literal', () => {
  const declarations =
    'references\n  r /r\nmixin show(a b)\n  span #{a}|#{b}\n';
  const contents =
    '🌿 #{x} #{bad1} @(/#{bad1} link #{}) ?(#{bad1} title #{}) ' +
    '@[r ref #{bad1}] !(/#{x} alt #{bad1}) #(+show(#{bad1} #{x}))';
  const table = ':table\n  | ' + contents + ' |';
  const html =
    '<table><tbody><tr><td>🌿 #{x} #{bad1} <a href="/#{bad1}">link #{}</a> ' +
    '<abbr title="title #{}">#{bad1}</abbr> <a href="/r">ref #{bad1}</a> ' +
    '<img src="/#{x}" alt="alt #{bad1}"> <span>#{bad1}|#{x}</span></td></tr></tbody></table>';
  assert.equal(pg.render(declarations + table), html);
  assert.equal(
    pg.render(
      declarations +
        'mixin outer(x)\n  ' +
        table.replace('\n', '\n  ') +
        '\n+outer(bound)',
    ),
    html,
  );
});

test('whitespace-led inline text shares its boundary with tables and pipeless text', () => {
  for (const space of [' ', '\t']) {
    const group = '#(' + space + "*(don't))";
    assert.equal(parse.scanInlineGroup(group + ' tail', 0), group.length);
    assert.equal(pg.render('p ' + group), "<p><strong>don't</strong></p>");
    for (const newline of ['\n', '\r\n'])
      assert.equal(
        pg.render('p.' + newline + '  ' + group + newline + '  Next'),
        "<p><strong>don't</strong>\nNext</p>",
      );
    assert.equal(
      pg.render(':table\n  | ' + group + ' | Next |'),
      "<table><tbody><tr><td><strong>don't</strong></td><td>Next</td></tr></tbody></table>",
    );
  }
  for (const newline of ['\n', '\r', '\r\n']) {
    for (const indent of ['', '    ']) {
      const group = '#(' + newline + indent + "*(don't))";
      assert.equal(
        parse.scanInlineGroup('🌱' + group + ' tail', 2),
        2 + group.length,
      );
      assert.equal(
        pg.render(
          'p.' +
            newline +
            '  ' +
            group.replace(newline, newline + '  ') +
            newline +
            '  Next',
        ),
        "<p><strong>don't</strong>\nNext</p>",
      );
    }
  }
  for (const space of ['   ', '\t', '\r\n  ']) {
    const group = '#(div:' + space + 'b(title="(") don\'t)';
    assert.equal(parse.scanInlineGroup(group + ' tail', 0), group.length);
    assert.equal(
      pg.render('p.\n  ' + group.replace(/\r\n/g, '\n  ') + '\n  Next'),
      '<p><div><b title="(">don\'t</b></div>\nNext</p>',
    );
    const call = '#(+' + space + 'show("don\'t"))';
    assert.equal(parse.scanInlineGroup(call + ' tail', 0), call.length);
    assert.equal(
      pg.render(
        'mixin show(x)\n  b #{x}\np.\n  ' +
          call.replace(/\r\n/g, '\n  ') +
          '\n  Next',
      ),
      "<p><b>don't</b>\nNext</p>",
    );
  }
});

test('direct variables keep their inline boundary and become literal text in generated tables', () => {
  for (const [group, markup] of [
    ['#(span#{x})', '<span>VALUE</span>'],
    ['#(span: #{x})', '<span>VALUE</span>'],
    ['#(#{x})', 'VALUE'],
    ["#(span#{x}*(it's fine))", "<span>VALUE<strong>it's fine</strong></span>"],
    ['#(i(title=")")#{x}#{x} (end))', '<i title=")">VALUEVALUE (end)</i>'],
  ]) {
    assert.equal(parse.scanInlineGroup(group + ' #(b Next)', 0), group.length);
    const source = 'mixin demo(x)\n  p ' + group + ' #(b Next)\n+demo(Bound)';
    for (const compile of [pg.render, (s) => render(parse(lex(s)))]) {
      assert.equal(
        compile(source),
        '<p>' + markup.replaceAll('VALUE', 'Bound') + ' <b>Next</b></p>',
      );
    }
    const create = parse.escapeInlineInterpolations(group);
    assert.equal(parse.escapeInlineInterpolations(create), create);
    const table = ':table\n  caption ' + group + '\n  | ' + group + ' |';
    const cell = markup.replaceAll('VALUE', '#{x}');
    const expected =
      '<table><caption>' +
      cell +
      '</caption><tbody><tr><td>' +
      cell +
      '</td></tr></tbody></table>';
    assert.equal(pg.render(table), expected);
    assert.equal(
      pg.render(
        'mixin demo(x)\n  ' + table.replaceAll('\n', '\n  ') + '\n+demo(Bound)',
      ),
      expected,
    );
  }
  const folded =
    '\ufeffmixin demo(x)\r\n  p.\r\n    🌱 #(span#{x} tail\r\n      *(end)) after\r\n+demo(x)';
  const tail = expandedTokens(folded).find((tok) => tok.val === ' after');
  assert.deepEqual(tail.loc.start, {line: 4, column: 14});
  assert.equal(
    pg.render(folded),
    '<p>🌱 <span>x tail <strong>end</strong></span> after</p>',
  );
  assert.throws(() => expandedTokens('p #(span#{bad1} end)'), {
    code: 'PUGNEUM:INVALID_VARIABLE_NAME',
  });
  assert.equal(
    pg.render(':table\n  | #(b("data-#{x}"="#{x}")#{bad1} end) |'),
    '<table><tbody><tr><td><b data-#{x}="#{x}">#{bad1} end</b></td></tr></tbody></table>',
  );
});

test('hand-authored unquoted calls keep their top-level and nested binding rules', () => {
  const definition = 'mixin show(v)\n  b #{v}\n';
  for (let count = 0; count <= 4; count++) {
    const value = '\\'.repeat(count) + '#{x}';
    const call = '+show(' + value + ')';
    assert.deepEqual(lex(call)[0].args, [value]);
    for (const compile of [pg.render, (s) => render(parse(lex(s)))]) {
      assert.equal(compile(definition + call), '<b>' + value + '</b>');
      assert.equal(
        compile(definition + 'mixin outer(x)\n  ' + call + '\n+outer(Value)'),
        '<b>' +
          '\\'.repeat(Math.floor(count / 2)) +
          (count % 2 ? '#{x}' : 'Value') +
          '</b>',
      );
    }
  }
});

test('reference image alternatives decode literal openers and closers separately', () => {
  const prefix = 'references\n  logo /logo.svg\n';
  for (const sigil of ['@', '!', '^']) {
    const start = '![logo Type \\' + sigil + '[';
    const html = '<img src="/logo.svg" alt="Type ' + sigil + '[';
    for (const [tail, text] of [
      [' here', ' here'],
      ['example\\] now', 'example] now'],
      ['example ) inside\\] now', 'example ) inside] now'],
    ]) {
      const item = start + tail + ']';
      const expected = html + text + '">';
      assert.equal(parse.scanInlineGroup(item + ' tail', 0), item.length);
      assert.equal(pg.render(prefix + 'p ' + item), '<p>' + expected + '</p>');
      assert.equal(
        pg.render(prefix + 'p.\r\n  ' + item + '\r\n  Next'),
        '<p>' + expected + '\nNext</p>',
      );
      assert.equal(
        pg.render(prefix + ':table\n  | ' + item + ' | next |'),
        '<table><tbody><tr><td>' +
          expected +
          '</td><td>next</td></tr></tbody></table>',
      );
    }
    const short = start + 'example]';
    const line = short + ' now]';
    assert.equal(parse.scanInlineGroup(line, 0), short.length);
    assert.equal(
      pg.render(prefix + 'p ' + line),
      '<p>' + html + 'example"> now]</p>',
    );
  }
  const single = '![logo Type \\![ here]';
  const full = '![logo Type \\@[example\\] now]';
  const items = [...Array(32).fill(single), full];
  assert.equal(parse.scanInlineGroup(items.join(' '), 0), single.length);
  assert.equal(
    pg.render(prefix + 'p ' + items.join(' ')),
    '<p>' +
      [
        ...Array(32).fill('<img src="/logo.svg" alt="Type ![ here">'),
        '<img src="/logo.svg" alt="Type @[example] now">',
      ].join(' ') +
      '</p>',
  );
});

test('an escaped image label cannot borrow its closer from sibling code or attributes', () => {
  const prefix = 'references\n  r /image\n';
  for (const sigil of ['@', '!', '^']) {
    const item = '![r Type \\' + sigil + '[ here](width=10)';
    const image =
      '<img src="/image" alt="Type ' + sigil + '[ here" width="10">';
    const code = '`(])';
    assert.equal(parse.scanInlineGroup(item + ' ' + code, 0), item.length);
    assert.equal(
      pg.render(prefix + 'p ' + item + ' ' + code),
      '<p>' + image + ' <code>]</code></p>',
    );
    for (const newline of ['\n', '\r', '\r\n']) {
      assert.equal(
        pg.render(
          prefix + 'p.' + newline + '  ' + item + newline + '  ' + code,
        ),
        '<p>' + image + '\n<code>]</code></p>',
      );
    }
    assert.equal(
      pg.render(prefix + ':table\n  | ' + item + ' | ' + code + ' |'),
      '<table><tbody><tr><td>' +
        image +
        '</td><td><code>]</code></td></tr></tbody></table>',
    );
    const withTitle = '![r Type \\' + sigil + '[ here](title="]")';
    assert.equal(parse.scanInlineGroup(withTitle, 0), withTitle.length);
    assert.equal(
      pg.render(prefix + 'p ' + withTitle),
      '<p><img src="/image" alt="Type ' + sigil + '[ here" title="]"></p>',
    );
  }
});

test('escaping a closing bracket keeps the remaining image alternative literal', () => {
  const references = 'references\n  r /image\n';
  for (const sigil of ['@', '!', '^']) {
    const example = '\\' + sigil + '[example\\]';
    for (const [tail, code] of [
      [' then *(open', 'NO_END_BRACKET'],
      [' then #(open', 'UNEXPECTED_TEXT'],
      ["(don't) now", 'NO_END_BRACKET'],
    ]) {
      const alt = 'Use ' + sigil + '[example]' + tail;
      const item = '![r Use ' + example + tail + ']';
      const unescaped = item.replace('\\]', ']');
      assert.throws(() => pg.render(references + 'p ' + unescaped), {
        code: 'PUGNEUM:' + code,
      });
      const image = '<img src="/image" alt="' + alt + '">';
      assert.equal(parse.scanInlineGroup(item + ' tail', 0), item.length);
      assert.equal(pg.render(references + 'p ' + item), '<p>' + image + '</p>');
      assert.equal(
        pg.render(references + 'p.\r\n  ' + item + '\r\n  Next'),
        '<p>' + image + '\nNext</p>',
      );
      const folded = item.replace('Use ', 'Use\r\n    ');
      assert.equal(
        pg.render(references + 'p.\r\n  ' + folded + '\r\n  Next'),
        '<p>' + image + '\nNext</p>',
      );
      assert.equal(
        pg.render(references + ':table\n  | ' + item + ' | next |'),
        '<table><tbody><tr><td>' +
          image +
          '</td><td>next</td></tr></tbody></table>',
      );
    }
    const link = '@[r ' + example + "(don't) now]";
    assert.equal(
      pg.render(references + 'p ' + link),
      '<p><a href="/image">' + sigil + "[example](don't) now</a></p>",
    );
  }
});

test('a sibling keeps the literal grammar of its own nested image', () => {
  const first = '![r Use \\@[ here]';
  const sibling = '*(See ![r literal *(open] `(]))';
  const source = first + ' ' + sibling;
  const expected =
    '<img src="/r" alt="Use @[ here"> <strong>See <img src="/r" alt="literal *(open"> <code>]</code></strong>';
  assert.equal(parse.scanInlineGroup(source, 0), first.length);
  assert.equal(
    pg.render('references\n  r /r\np ' + source),
    '<p>' + expected + '</p>',
  );
});

test('a literal image cannot spend its enclosing shorthand closer on a possible sibling', () => {
  const definitions = 'references\n  r /r\n';
  const wrappers = [
    ['*(', ')', '<strong>', '</strong>'],
    ['#(em ', ')', '<em>', '</em>'],
    ['@(/go ', ')', '<a href="/go">', '</a>'],
    ['*(#(i ', '))', '<strong><i>', '</i></strong>'],
  ];
  for (const sigil of ['@', '!', '^']) {
    for (const tail of [' *(open', ' #(b: open', '(open']) {
      const alt = 'Use ' + sigil + '[x]' + tail;
      const image = '![r Use \\' + sigil + '[x\\]' + tail + ']';
      for (const [open, close, startTag, endTag] of wrappers) {
        const group = open + image + close;
        const html = startTag + '<img src="/r" alt="' + alt + '">' + endTag;
        assert.equal(
          parse.scanInlineGroup('🌱 ' + group + ' *(next)', 3),
          3 + group.length,
        );
        assert.equal(
          pg.render(definitions + 'p ' + group),
          '<p>' + html + '</p>',
        );
        const folded = group.replace('Use ', 'Use\r\n    ');
        assert.equal(
          pg.render(definitions + 'p.\r\n  ' + folded + '\r\n  Next'),
          '<p>' + html + '\nNext</p>',
        );
        assert.equal(
          pg.render(definitions + ':table\n  | ' + group + ' | next |'),
          '<table><tbody><tr><td>' +
            html +
            '</td><td>next</td></tr></tbody></table>',
        );
      }
    }
  }
  assert.equal(parse.scanInlineGroup('*(![r \\@[x] *(open]', 0), -1);
  assert.equal(
    parse.scanInlineGroup('*(' + imageWithExample(' *(open'), 0),
    -1,
  );
});

test('an image cannot use an ordinary parenthesis inside the containing prose', () => {
  const definitions = 'references\n  r /r\n';
  const image = imageWithExample(' *(open');
  const img = '<img src="/r" alt="@[x] *(open">';
  for (const [left, right, opening, closing] of [
    ['*(', ')', '<strong>', '</strong>'],
    ['#(b ', ')', '<b>', '</b>'],
    ['@(/go ', ')', '<a href="/go">', '</a>'],
    ['*(#(em ', '))', '<strong><em>', '</em></strong>'],
  ])
    for (const depth of [1, 2]) {
      const before = '('.repeat(depth) + 'A ';
      const body = before + image + ')'.repeat(depth) + ' #(i B) after';
      const group = left + body + right;
      const html =
        opening +
        before +
        img +
        ')'.repeat(depth) +
        ' <i>B</i> after' +
        closing;
      assert.equal(
        parse.scanInlineGroup(group + ' #(b Next)', 0),
        group.length,
      );
      assert.equal(
        pg.render(definitions + 'p ' + group + ' #(b Next)'),
        '<p>' + html + ' <b>Next</b></p>',
      );
      const folded =
        '\ufeff' +
        definitions +
        'p.\r\n  🌱 ' +
        group.replace('A ', 'A\r\n    ') +
        '\r\n  next';
      assert.equal(pg.render(folded), '<p>🌱 ' + html + '\nnext</p>');
      assert.equal(
        pg.render(definitions + ':table\n  | ' + group + ' | next |'),
        '<table><tbody><tr><td>' +
          html +
          '</td><td>next</td></tr></tbody></table>',
      );
    }

  // Closing the image before the formatting makes the strong a sibling.
  assert.equal(
    pg.render(definitions + 'p *((A ![r \\@[x] *(open])) after)'),
    '<p><strong>(A <img src="/r" alt="@[x"> <strong>open]</strong>) after</strong></p>',
  );
  assert.equal(
    pg.render(definitions + 'p *((A ~(' + image + ')) after)'),
    '<p><strong>(A <del>' + img + '</del>) after</strong></p>',
  );
});

test('a literal image leaves the next independent inline group outside its wrapper', () => {
  const definitions = 'references\n  r /r\n';
  const group = '*(' + imageWithExample(' *(open') + ')';
  const first = '<strong><img src="/r" alt="@[x] *(open"></strong>';
  for (const [sibling, html] of [
    ['`(])', '<code>]</code>'],
    ['`(k)', '<code>k</code>'],
    ['~(`(]))', '<del><code>]</code></del>'],
    ['#(b(title="]") Text)', '<b title="]">Text</b>'],
    ['!(/i)(title="]")', '<img src="/i" alt="" title="]">'],
    ['@[r label](title="]")', '<a href="/r" title="]">label</a>'],
  ]) {
    const source = group + ' ' + sibling;
    assert.equal(parse.scanInlineGroup(source, 0), group.length);
    assert.equal(
      pg.render(definitions + 'p ' + source),
      '<p>' + first + ' ' + html + '</p>',
    );
    assert.equal(
      pg.render(definitions + 'p #(i ' + source + ' after)'),
      '<p><i>' + first + ' ' + html + ' after</i></p>',
    );
    assert.equal(
      pg.render(definitions + 'p.\r\n  ' + group + '\r\n  ' + sibling),
      '<p>' + first + '\n' + html + '</p>',
    );
    assert.equal(
      pg.render(definitions + ':table\n  | ' + group + ' | ' + sibling + ' |'),
      '<table><tbody><tr><td>' +
        first +
        '</td><td>' +
        html +
        '</td></tr></tbody></table>',
    );
  }
  const incomplete = '*(![r \\@[x] *(open])';
  assert.equal(parse.scanInlineGroup(incomplete, 0), -1);
  assert.throws(() => pg.render(definitions + 'p ' + incomplete), {
    code: 'PUGNEUM:NO_END_BRACKET',
  });
  const genuine = incomplete + ' *(k) after)';
  assert.equal(parse.scanInlineGroup(genuine, 0), genuine.length);
  assert.equal(
    pg.render(definitions + 'p ' + genuine),
    '<p><strong><img src="/r" alt="@[x"> <strong>open]</strong> <strong>k</strong> after</strong></p>',
  );
});

test('an image cannot use a protected parenthesis to absorb a following element', () => {
  const definitions = 'references\n  r /r\n';
  const image = imageWithExample(' *(open');
  const imageHtml = '<img src="/r" alt="@[x] *(open">';
  const second = String.raw`*(\@[x \) o] end)`;
  const secondHtml = '<strong>@[x ) o] end</strong>';
  for (const [tail, tailHtml] of [
    [String.raw` \)`, ' )'],
    [' (detail)', ' (detail)'],
    [' `(k)', ' <code>k</code>'],
    [' #(b(title=")") nested)', ' <b title=")">nested</b>'],
  ]) {
    const first = '*(' + image + tail + ')';
    const firstHtml = '<strong>' + imageHtml + tailHtml + '</strong>';
    assert.equal(parse.scanInlineGroup(first + ' ' + second, 0), first.length);
    assert.equal(
      pg.render(definitions + 'p ' + first + ' ' + second),
      '<p>' + firstHtml + ' ' + secondHtml + '</p>',
    );
    assert.equal(
      pg.render(definitions + 'p.\r\n  ' + first + '\r\n  ' + second),
      '<p>' + firstHtml + '\n' + secondHtml + '</p>',
    );
    assert.equal(
      pg.render(definitions + ':table\n  | ' + first + ' | ' + second + ' |'),
      '<table><tbody><tr><td>' +
        firstHtml +
        '</td><td>' +
        secondHtml +
        '</td></tr></tbody></table>',
    );
  }
});

test('a literal opener in prose leaves a closing parenthesis active', () => {
  const definitions = 'references\n  r /r\n';
  const incomplete = '*(![r \\@[x] *(open])';
  const complete = '*(' + imageWithExample(' *(open') + ')';
  for (const [text, suffix, after] of [
    ['paired ', ' end]', ' end]'],
    ['unpaired before', ' @[r]', ' <a href="/r">r</a>'],
  ]) {
    const tail = ' \\@[' + text + ')';
    const shared = incomplete + tail + suffix;
    assert.equal(
      parse.scanInlineGroup(shared, 0),
      incomplete.length + tail.length,
    );
    assert.equal(
      pg.render(definitions + 'p ' + shared),
      '<p><strong><img src="/r" alt="@[x"> <strong>open]</strong> @[' +
        text +
        '</strong>' +
        after +
        '</p>',
    );
    const separate = complete + tail + suffix;
    assert.equal(parse.scanInlineGroup(separate, 0), complete.length);
    assert.equal(
      pg.render(definitions + 'p ' + separate),
      '<p><strong><img src="/r" alt="@[x] *(open"></strong> @[' +
        text +
        ')' +
        after +
        '</p>',
    );
  }
});

test('a closing image bracket distinguishes attached fields from following code', () => {
  const definitions = 'references\n  r /r\n';
  const code = '`(\\))';
  const codeHtml = '<code>)</code>';
  // Immediately after a real closing bracket, code-like text in a field
  // follows the same attribute grammar as on a standalone tag.
  const image = '![r \\@[x]';
  const attrs = '(data[y] ' + code;
  assert.equal(
    parse.scanInlineGroup(image + attrs, 0),
    image.length + attrs.length,
  );
  for (const start of ['img', 'p ' + image]) {
    const fields = expandedTokens(start + attrs).filter(
      (t) => t.type === 'attribute',
    );
    assert.deepEqual(
      fields.map((t) => [t.name, t.val]),
      [
        ['data[y]', true],
        [code.slice(0, -1), true],
      ],
    );
    assert.throws(() => expandedTokens(start + '(a] ' + code), {
      code: 'PUGNEUM:INCORRECT_NESTING',
    });
  }
  for (const [first, firstHtml] of [
    [imageWithExample('(a'), '<img src="/r" alt="@[x](a">'],
    [imageWithExample('(data[y'), '<img src="/r" alt="@[x](data[y">'],
    // The explicit attribute owns the marker inside its quoted value.
    [
      '![r \\@[x](title="] `(\\))")',
      '<img src="/r" alt="@[x" title="] `(\\))">',
    ],
    ['![r \\@[x](data[y]=yes)', '<img src="/r" alt="@[x" data[y]="yes">'],
  ]) {
    const line = first + ' ' + code;
    assert.equal(parse.scanInlineGroup(line, 0), first.length);
    assert.equal(
      pg.render(definitions + 'p ' + line),
      '<p>' + firstHtml + ' ' + codeHtml + '</p>',
    );
    assert.equal(
      pg.render(definitions + 'p *(' + line + ')'),
      '<p><strong>' + firstHtml + ' ' + codeHtml + '</strong></p>',
    );
    assert.equal(
      pg.render(definitions + 'p.\r\n  ' + first + '\r\n  ' + code),
      '<p>' + firstHtml + '\n' + codeHtml + '</p>',
    );
    assert.equal(
      pg.render(definitions + ':table\n  | ' + first + ' | ' + code + ' |'),
      '<table><tbody><tr><td>' +
        firstHtml +
        '</td><td>' +
        codeHtml +
        '</td></tr></tbody></table>',
    );
  }
});

test('images with literal brackets leave siblings and adjacent groups independent', () => {
  const definitions = 'references\n  r /r\n';
  const image = [
    imageWithExample(' *(open'),
    '<img src="/r" alt="@[x] *(open">',
  ];
  const siblings = [
    '![r \\@[ words] `(])',
    '<img src="/r" alt="@[ words"> <code>]</code>',
  ];
  const strong = '*(![r \\@[x] *(open]))';
  const strongHTML =
    '<strong><img src="/r" alt="@[x"> <strong>open]</strong></strong>';
  const attrs = '*(![r \\@[ words](title="]"))';
  const attrsHTML = '<strong><img src="/r" alt="@[ words" title="]"></strong>';
  const cases = [
    ['*(' + image[0] + ')', '<strong>' + image[1] + '</strong>'],
    ['*(' + siblings[0] + ')', '<strong>' + siblings[1] + '</strong>'],
    [strong, strongHTML],
    [attrs, attrsHTML],
  ];
  for (const [first, second] of [
    [image, siblings],
    [siblings, image],
    [image, image],
  ]) {
    const source = '*(' + first[0] + ' ' + second[0] + ')';
    const html = '<strong>' + first[1] + ' ' + second[1] + '</strong>';
    assert.equal(parse.scanInlineGroup(source, 0), source.length);
    assert.equal(pg.render(definitions + 'p ' + source), '<p>' + html + '</p>');
  }
  // Every kind can follow every other kind, with enough groups to exercise
  // reuse of scanner decisions across a line and across physical lines.
  for (const first of cases) {
    const groups = cases.flatMap((other) => [first, other]);
    const sources = groups.map(([source]) => source);
    const html = groups.map(([, value]) => value);
    const line = sources.join(' ');
    let start = 0;
    for (const source of sources) {
      assert.equal(parse.scanInlineGroup(line, start), start + source.length);
      start += source.length + 1;
    }
    assert.equal(
      pg.render(definitions + 'p ' + line),
      '<p>' + html.join(' ') + '</p>',
    );
    assert.equal(
      pg.render(definitions + 'p.\r\n  ' + sources.join('\r\n  ')),
      '<p>' + html.join('\n') + '</p>',
    );
    assert.equal(
      pg.render(definitions + ':table\n  | ' + sources.join(' | ') + ' |'),
      '<table><tbody><tr><td>' +
        html.join('</td><td>') +
        '</td></tr></tbody></table>',
    );
  }
});

test('an escaped reference opener can stand alone in a rich inline element', () => {
  for (const sigil of ['@', '!', '^']) {
    for (const rest of [' here', 'name']) {
      const item = '#(kbd Type \\' + sigil + '[' + rest + ')';
      const expected = '<kbd>Type ' + sigil + '[' + rest + '</kbd>';
      assert.equal(parse.scanInlineGroup(item, 0), item.length);
      assert.equal(pg.render('p ' + item), '<p>' + expected + '</p>');
      const folded = '\ufeffp.\r\n  ' + item + '\r\n  Next line';
      assert.equal(pg.render(folded), '<p>' + expected + '\nNext line</p>');
      const next = expandedTokens(folded).find(
        (token) => token.val === 'Next line',
      );
      assert.deepEqual(next.loc.start, {line: 3, column: 3});
      assert.equal(
        pg.render(':table\n  | ' + item + ' | next |'),
        '<table><tbody><tr><td>' +
          expected +
          '</td><td>next</td></tr></tbody></table>',
      );
    }
  }
});

test('escaped closing parentheses stay literal across physical lines', () => {
  const source = 'references\n  x /x\np.\n  ';
  // Without the escape, the first line is complete. The next line keeps
  // both its line break and its extra indentation.
  const first = '#(kbd \\![example )';
  const lines = first + '\n    inside] end)';
  const separate = source + lines + '\n  Next';
  assert.equal(parse.scanInlineGroup(lines, 0), first.length);
  assert.equal(parse.prepareInlineText(lines).scanInlineGroup(0), first.length);
  assert.deepEqual(
    expandedTokens(separate).find((t) => t.type === 'end-interpolation').loc
      .start,
    {line: 4, column: 2 + first.length},
  );
  assert.equal(
    pg.render(separate, {warnings: []}),
    '<p><kbd>![example </kbd>\n  inside] end)\nNext</p>',
  );

  for (const [item, expected] of [
    [
      '#(kbd \\![example \\) inside] end)',
      '<kbd>![example ) inside] end</kbd>',
    ],
    ['@[x #(kbd Type \\![ here)]', '<a href="/x"><kbd>Type ![ here</kbd></a>'],
    [
      '#(b \\![outer \\) paired] #(i \\@[ unpaired) done)',
      '<b>![outer ) paired] <i>@[ unpaired</i> done</b>',
    ],
  ]) {
    const folded = item
      .replace(' \\) ', ' \\)\n    ')
      .replace(' here', '\n    here');
    assert.equal(parse.scanInlineGroup(item, 0), item.length);
    assert.equal(parse.scanInlineGroup(folded, 0), folded.length);
    const input = source + folded + '\n  Next';
    const raw = lex(input);
    const tokens = parse.expandInline(raw);
    assert.deepEqual(parse(raw), parse(tokens));
    const end = tokens.findLast(
      (t) => t.type === 'end-interpolation' || t.type === 'end-ref-link',
    );
    assert.deepEqual(end.loc.start, {
      line: 5,
      column: folded.split('\n').at(-1).length,
    });
    assert.equal(
      pg.render(input, {warnings: []}),
      '<p>' + expected + '\nNext</p>',
    );
  }
});

test('runs of literal openers leave the next element independent', () => {
  const single = '#(kbd \\![ here)';
  const short = '#(kbd \\@[pair )';
  const line = short + ' done] final)';
  assert.equal(parse.scanInlineGroup(line, 0), short.length);
  assert.equal(
    pg.render('p ' + line),
    '<p><kbd>@[pair </kbd> done] final)</p>',
  );
  const full = '#(kbd \\@[pair \\) done] final)';
  const elements = [...Array(32).fill(single), full];
  const markup = elements.map((item) =>
    item === single ? '<kbd>![ here</kbd>' : '<kbd>@[pair ) done] final</kbd>',
  );
  assert.equal(parse.scanInlineGroup(elements.join(' '), 0), single.length);
  assert.equal(
    pg.render('p ' + elements.join(' ')),
    '<p>' + markup.join(' ') + '</p>',
  );
  assert.equal(
    pg.render('p.\n  ' + elements.join('\n  ')),
    '<p>' + markup.join('\n') + '</p>',
  );
});

test('only a quote at the start of a mixin argument groups its text', () => {
  const definition = 'mixin label(name title)\n  span #{name} / #{title}\n';
  const args = `O'Reilly "Guide (A)"`;
  const call = '+label(' + args + ')';
  const inline = '#(' + call + ')';
  const expected = "<span>O'Reilly / Guide (A)</span>";
  assert.deepEqual(lex(call)[0].args, ["O'Reilly", 'Guide (A)']);
  assert.equal(pg.render(definition + call), expected);
  assert.equal(parse.scanInlineGroup(inline, 0), inline.length);
  assert.equal(
    pg.render(definition + 'p ' + inline),
    '<p>' + expected + '</p>',
  );
  assert.equal(
    pg.render(
      definition + 'p.\n  #(+label(O\'Reilly\n    "Guide (A)"))\n  next',
    ),
    '<p>' + expected + '\nnext</p>',
  );
  assert.equal(
    pg.render(definition + ':table\n  | ' + inline + ' |'),
    '<table><tbody><tr><td>' + expected + '</td></tr></tbody></table>',
  );
  assert.deepEqual(lex(`+label('' calc((1+2)) can"t)`)[0].args, [
    '',
    'calc((1+2))',
    'can"t',
  ]);
});

test('a word apostrophe cannot hide an earlier missing argument separator', () => {
  for (const source of [
    `+label("🪴"O'Reilly)`,
    `+label("🪴"O'Reilly`,
    `\ufeffp.\r\n  #(+label("first\r\n    🪴"O'Reilly))`,
  ]) {
    const lines = source.split(/\r?\n/);
    assert.throws(() => expandedTokens(source), {
      code: 'PUGNEUM:INVALID_MIXIN_ARGUMENT',
      line: lines.length,
      column: lines.at(-1).indexOf("O'Reilly") + 1,
      source,
    });
  }
});

test('mixin call name padding diagnoses the physical Unicode separator', () => {
  for (const space of ['\u00a0', '\u202f']) {
    for (const source of [
      '+' + space + 'note',
      '\ufeff+ \t' + space + 'note(x)',
      'p 🪴 #(+ \t' + space + 'note(x))',
      '\ufeffp.\r\n  🪴 #(+\r\n    ' + space + 'note(x))',
    ]) {
      const lines = source.split(/\r?\n/);
      assert.throws(() => expandedTokens(source), {
        code: 'PUGNEUM:NON_ASCII_WHITESPACE',
        line: lines.length,
        column: lines.at(-1).indexOf(space) + 1,
        source,
      });
    }
  }
  assert.equal(lex('+ \tnote')[0].val, 'note');
  assert.throws(() => lex('+!'), {
    code: 'PUGNEUM:UNEXPECTED_TEXT',
    column: 1,
  });
});
