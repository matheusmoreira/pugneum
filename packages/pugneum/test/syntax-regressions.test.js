'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const pg = require('../');

function expandedTokens(source, options) {
  return parse.expandInline(lex(source, options), {...options, source});
}

test('directives reject attached filters and quoted names remain tags', () => {
  for (const head of [
    'toc',
    'yield',
    'block',
    'references',
    'footnotes',
    'toc(class=wide)',
  ]) {
    for (const suffix of [':text Help', ':"text" Help', ":'text' Help"]) {
      for (const prefix of ['', 'p #(']) {
        const source = prefix + head + suffix + (prefix ? ')' : '');
        assert.throws(() => pg.render(source), {
          code: 'PUGNEUM:FILTER_ON_DIRECTIVE',
          line: 1,
          column: prefix.length + head.length + 1,
        });
      }
    }
    if (!head.includes('(')) {
      assert.equal(
        pg.render('"' + head + ':text" Help'),
        '<' + head + ':text>Help</' + head + ':text>',
      );
      assert.equal(
        pg.render('p #(\\' + head + ':text Help)'),
        '<p><' + head + ':text>Help</' + head + ':text></p>',
      );
    }
  }
  assert.equal(
    pg.render('include:text demo.txt', {
      filename: 'page.pg',
      read: () => '<b>',
    }),
    '&lt;b&gt;',
  );
});

test('a tag containing a TOC can also have indented siblings of the TOC', () => {
  for (const toc of ['toc', 'toc(class=wide)']) {
    assert.equal(
      pg.render('main: ' + toc + '\n  h2#intro Intro'),
      pg.render('main\n  ' + toc + '\n  h2#intro Intro'),
    );
    assert.throws(() => pg.render(toc + '\n  h2#intro Intro'), {
      code: 'PUGNEUM:INVALID_TOKEN',
    });
  }
});

test('toc attributes decorate the generated nav and reserve its accessible name and role', () => {
  const page =
    'mixin contents(style)\n  toc(CLASS="#{style}" class=striped id=contents data-x="A&B")\n+contents(wide)\nh2#a A';
  assert.equal(
    pg.render(page),
    '<nav class="wide striped" role="doc-toc" aria-label="Table of contents" id="contents" data-x="A&amp;B"><ol><li><a href="#a">A</a></li></ol></nav><h2 id="a">A</h2>',
  );
  for (const name of ['role', 'ROLE', 'aria-label', 'Aria-LABEL'])
    assert.throws(() => pg.render('toc(' + name + '=override)'), {
      code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
      line: 1,
      column: 5,
    });
  assert.throws(() => pg.render('toc(class=a) Text'), {
    code: 'PUGNEUM:INVALID_TOKEN',
  });
  assert.equal(pg.render('"toc"(class=wide)'), '<toc class="wide"></toc>');
  const warnings = [];
  assert.equal(pg.render('toc(id=unused)', {warnings}), '');
  assert.equal(warnings[0].code, 'PUGNEUM:EMPTY_TOC');
  assert.match(
    pg.render('template\n  toc(class=local)\n  h2#a A'),
    /<template><nav class="local"/,
  );
});

test('authored Unicode spaces are not discarded as void-tag formatting', () => {
  for (const space of ['\u00a0', '\u2003', '\u202f']) {
    assert.throws(
      () => pg.render('br ' + space, {warnings: []}),
      (err) => err.code === 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    );
    assert.equal(
      pg.render('svg\n  br ' + space, {warnings: []}),
      '<svg><br>' + space + '</br></svg>',
    );
    assert.throws(
      () => pg.render('svg\n  foreignObject\n    br ' + space, {warnings: []}),
      (err) => err.code === 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    );
  }
  assert.equal(pg.render('br   ', {warnings: []}), '<br>');
});

test('BOM-prefixed entries and dependencies retain physical diagnostic columns', () => {
  for (const included of [false, true]) {
    for (const [input, code, html] of [
      ['given slot', 'GIVEN_OUTSIDE_MIXIN'],
      ['p #{value}', 'VARIABLE_OUTSIDE_MIXIN'],
      ['+missing', 'UNDEFINED_MIXIN'],
      ['p @[missing]', 'UNDEFINED_REFERENCE'],
      [
        'a(href=‘/path’) text',
        'TYPOGRAPHIC_QUOTE_DELIMITER',
        '<a href="‘/path’">text</a>',
      ],
      ['img', 'IMG_WITHOUT_ALT', '<img>'],
    ]) {
      const diagnostics = [];
      for (const bom of ['', '\uFEFF']) {
        const source = bom + input;
        const warnings = [];
        const options = {filename: '/virtual/entry.pg', warnings};
        if (included) {
          options.read = () => Buffer.from(source);
        }
        let diagnostic;
        const render = () =>
          pg.render(included ? 'include child.pg' : source, options);
        if (html === undefined) {
          assert.throws(render, (error) => {
            assert.equal(error.code, 'PUGNEUM:' + code);
            diagnostic = error;
            return true;
          });
        } else {
          assert.equal(render(), html);
          assert.equal(warnings.length, 1);
          diagnostic = warnings[0];
          assert.equal(diagnostic.code, 'PUGNEUM:' + code);
        }
        assert.ok(diagnostic, input);
        assert.equal(diagnostic.source, source);
        assert.equal(
          diagnostic.filename,
          included ? path.resolve('/virtual/child.pg') : '/virtual/entry.pg',
        );
        assert.equal(diagnostic.line, 1);
        diagnostics.push(diagnostic);
      }
      assert.equal(diagnostics[1].code, diagnostics[0].code);
      assert.equal(diagnostics[1].column, diagnostics[0].column + 1);
      assert.equal(
        diagnostics[1].source[diagnostics[1].column - 1],
        input[diagnostics[0].column - 1],
      );
    }
  }
});

test('BOM offsets propagate through mapped inline tokens and retain raw decoder offsets', () => {
  for (const source of [
    'p *(rich #(span text))',
    'p first\n  | next',
    'p.\n  line\n  second',
    '',
  ]) {
    const plain = expandedTokens(source);
    const withBom = expandedTokens('\uFEFF' + source);
    for (const token of withBom)
      for (const point of [token.loc.start, token.loc.end])
        if (point.line === 1) point.column--;
    assert.deepEqual(withBom, plain);
  }
  assert.equal(
    pg.render('p *(\uFEFFliteral)', {warnings: []}),
    '<p><strong>\uFEFFliteral</strong></p>',
  );
  const load = require('pugneum-loader');
  for (const input of [
    Buffer.from('\uFEFFp \0'),
    Buffer.concat([Buffer.from('\uFEFFp '), Buffer.from([0xff])]),
  ]) {
    assert.throws(
      () => load.decodeSource(input, 'bytes.pg'),
      (err) => {
        assert.equal(err.byteOffset, 5);
        assert.equal(err.line, 1);
        assert.equal(err.column, 4);
        return true;
      },
    );
  }
});

test('reference image alternatives bind variables while keeping markup literal', () => {
  const render = (source) => pg.render(source, {warnings: []});
  const definitions = 'references\n  image /image.png Fallback\n';
  for (let count = 0; count <= 5; count++)
    for (const argument of ['Description', '#{unbound}', '*(literal)']) {
      const alt = '\\'.repeat(count) + '#{label}';
      const declaration = 'mixin picture(label)\n  p ';
      const call = '\n+picture("' + argument + '")';
      assert.strictEqual(
        render(definitions + declaration + `![image ${alt}]` + call),
        render(declaration + `!(/image.png ${alt})` + call),
      );
    }
  for (const alt of ['#{label?}', 'before #{label?} after']) {
    const declaration = 'mixin picture(label?)\n  p ';
    assert.strictEqual(
      render(definitions + declaration + `![image ${alt}]\n+picture()`),
      render(declaration + `!(/image.png ${alt})\n+picture()`),
    );
  }
  assert.strictEqual(
    render(definitions + 'p ![image \\#{label}]'),
    '<p><img src="/image.png" alt="#{label}"></p>',
  );
  assert.strictEqual(
    render(
      definitions +
        'mixin picture(label)\n  p ![image *(bold) @[missing] #(span hi) #{label}]\n+picture(Description)',
    ),
    '<p><img src="/image.png" alt="*(bold) @[missing] #(span hi) Description"></p>',
  );
  assert.strictEqual(
    render(definitions + 'p ![image]'),
    '<p><img src="/image.png" alt="Fallback"></p>',
  );
  const source =
    definitions +
    'mixin picture(label)\n  p ![image A #{label} tail]\n+picture(Description)';
  assert.deepStrictEqual(
    expandedTokens(source).find((token) => token.type === 'variable').loc,
    {
      start: {line: 4, column: 17},
      end: {line: 4, column: 22},
      filename: undefined,
    },
  );
});

test('reference labels decode authored escapes once in their own contexts', () => {
  const definitions = 'references\n  r /url\n';
  const render = (source) => pg.render(source, {warnings: []});
  for (let count = 0; count <= 5; count++)
    for (const suffix of ['*(bold)', '#{name}', 'path']) {
      const payload = '\\'.repeat(count) + suffix;
      const declaration = definitions + 'mixin show(name)\n  p ';
      assert.strictEqual(
        render(declaration + '@[r ' + payload + ']\n+show(Value)'),
        render(declaration + '@(/url ' + payload + ')\n+show(Value)'),
        JSON.stringify(payload),
      );
    }
  for (const payload of [
    '`(literal @[x ![x ^[x)',
    '`(literal \\[x\\])',
    '#(span(title="\\\\") hi)',
    '#(span(title="@[x ![x ^[x") hi)',
    '@(/path@[x label)',
    '@("/path![x" label)',
    '!(/image alt @[x ![x ^[x)',
  ]) {
    assert.strictEqual(
      render(definitions + 'p @[r ' + payload + ']'),
      '<p><a href="/url">' + render('| ' + payload) + '</a></p>',
    );
  }
  for (const sigil of ['@', '!', '^']) {
    const open = sigil + '[missing';
    for (let count = 0; count <= 5; count++) {
      // Even runs leave a nested reference spelling that balances its own
      // brackets. Odd runs print the opener and leave the next ] to the link.
      const prefix = 'p @[r ' + '\\'.repeat(count) + open;
      const label = '\\'.repeat(Math.floor(count / 2)) + open;
      const escaped = count % 2 === 1;
      for (const close of escaped ? [']', '\\]'] : [']']) {
        const source = definitions + prefix + close + '] tail';
        const short = escaped && close === ']';
        assert.strictEqual(
          render(source),
          '<p><a href="/url">' +
            label +
            (short ? '</a>]' : ']</a>') +
            ' tail</p>',
        );
        const tokens = expandedTokens(source);
        assert.deepStrictEqual(
          tokens.find((t) => t.type === 'end-ref-link').loc.start,
          {
            line: 3,
            column: prefix.length + (short ? 0 : close.length) + 1,
          },
        );
        assert.deepStrictEqual(tokens.at(-1).loc.end, {
          line: 3,
          column: source.split('\n').at(-1).length + 1,
        });
      }
    }
  }
  assert.strictEqual(
    render(definitions + 'p @[r *(@[missing ) text]) end]'),
    '<p><a href="/url"><strong>@[missing ) text]</strong> end</a></p>',
  );
  const neutralized = '\\#{name} \\#{name}';
  assert.strictEqual(
    render(definitions + 'p @[r ' + neutralized + ']'),
    render('p @(/url ' + neutralized + ')'),
  );
});

test('rich inline wrappers respect each nested construct delimiter grammar', () => {
  const render = (source) => pg.render(source, {warnings: []});
  const definitions = 'references\n  r /ref\n';
  const wrappers = [
    ['*', 'strong'],
    ['_', 'em'],
    ['~', 'del'],
    ['&', 'ins'],
    ['^', 'sup'],
    ['%', 'kbd'],
    [',', 'sub'],
    ['@/outer', 'a'],
  ];
  for (const [sigil, tag] of wrappers)
    for (const value of ['(', ')'])
      for (const inner of [
        `#(span(title="${value}") hi)`,
        `!(/image alt)(title="${value}")`,
        `![r alt](title="${value}")`,
        `@[r label](title="${value}")`,
        `@[r literal ${value} here]`,
      ]) {
        const source =
          sigil === '@/outer' ? `@(/outer ${inner})` : `${sigil}(${inner})`;
        const child = render(definitions + '| ' + inner);
        const opening = tag === 'a' ? '<a href="/outer">' : `<${tag}>`;
        const expected = opening + child + `</${tag}> tail`;
        assert.strictEqual(
          render(definitions + 'p ' + source + ' tail'),
          `<p>${expected}</p>`,
        );
        assert.strictEqual(
          render(definitions + 'p.\n  ' + source + ' tail\n  next line'),
          `<p>${expected}\nnext line</p>`,
        );
      }
  for (const inner of [
    "don't stop",
    '`(@[literal)',
    '!(/img @[literal)',
    '? (ordinary)',
    '@(/path@[literal label)',
  ]) {
    assert.strictEqual(
      render('p *(' + inner + ') tail'),
      '<p><strong>' + render('| ' + inner) + '</strong> tail</p>',
    );
  }
});

test('escaped openers leave independent nested markup active inside rich wrappers', () => {
  for (const sigil of ['*', '@', '!', '?', '#']) {
    for (const punctuation of ['(', ')']) {
      const inner = `\\${sigil}(lit #(span(title="${punctuation}") one))`;
      const expected =
        '<strong>before ' +
        pg.render('| ' + inner, {warnings: []}) +
        ' after</strong> tail';
      assert.equal(pg.render('| *(before ' + inner + ' after) tail'), expected);
      assert.equal(
        pg.render('p.\n  *(before ' + inner + ' after) tail\n  next'),
        '<p>' + expected + '\nnext</p>',
      );
    }
  }
});

test('quoted resource punctuation remains literal during boundary discovery', () => {
  for (const sigil of ['@', '!']) {
    for (const quote of ['"', "'"]) {
      for (const url of ['/a)b', '/a(b', '/a([b']) {
        const inline = `${sigil}(${quote}${url}${quote} label)`;
        const expected =
          sigil === '@'
            ? `<a href="${url}">label</a>`
            : `<img src="${url}" alt="label">`;
        assert.equal(pg.render('| ' + inline), expected);
        assert.equal(
          pg.render('| *(' + inline + ')'),
          '<strong>' + expected + '</strong>',
        );
        assert.equal(
          pg.render('p.\n  ' + inline + '\n  next'),
          '<p>' + expected + '\nnext</p>',
        );
      }
    }
  }
});

test('a pipeless body cannot swallow a colon expansion', () => {
  for (const source of ['p.: em Heading', '+x.: +missing']) {
    assert.throws(() => pg.render(source), {
      code: 'PUGNEUM:INVALID_TOKEN',
      line: 1,
      column: source.indexOf(':') + 1,
    });
  }
  assert.equal(pg.render('p: .\n  Heading'), '<p>Heading</p>');
});

test('colon expansions folded across lines retain later pipeless newlines and spans', () => {
  for (const punctuation of ['(', ')']) {
    const child = `b(title="${punctuation}") here) end`;
    const source = 'p.\n  #(span:\n    ' + child + '\n  NEW-LINE\n  another';
    const control = 'p.\n  #(span: ' + child + '\n  NEW-LINE\n  another';
    assert.equal(pg.render(source), pg.render(control));
    assert.equal(
      pg.render(source),
      `<p><span><b title="${punctuation}">here</b></span> end\nNEW-LINE\nanother</p>`,
    );
    const token = expandedTokens(source).find(
      (token) => token.type === 'text' && token.val === 'NEW-LINE',
    );
    assert.deepEqual(token.loc.start, {line: 4, column: 3});
    assert.deepEqual(token.loc.end, {line: 4, column: 11});
  }
});

test('reference-image alternatives do not require literal shorthand parentheses to balance', () => {
  const definitions = 'references\n  image /logo\n';
  for (const alt of [
    'Press *( now',
    'Press #( now',
    'Press @( now',
    'literal @[name *( now] end',
  ]) {
    const inline = `![image ${alt}]`;
    const expected = `<img src="/logo" alt="${alt}">`;
    assert.equal(pg.render(definitions + '| ' + inline), expected);
    assert.equal(
      pg.render(definitions + '| *(' + inline + ')'),
      '<strong>' + expected + '</strong>',
    );
    assert.equal(
      pg.render(definitions + 'p.\n  ' + inline + '\n  next'),
      '<p>' + expected + '\nnext</p>',
    );
  }
});

test('literal nested references inherit their enclosing payload grammar', () => {
  const definitions = 'references\n  x /x\n';
  for (const outer of ['@', '!']) {
    for (const inner of ['@', '!', '^']) {
      const payload = 'see ' + inner + "[sample](don't) here";
      const inline = outer + '[x ' + payload + ']';
      const expected =
        outer === '@'
          ? '<a href="/x">' + payload + '</a>'
          : '<img src="/x" alt="' + payload + '">';
      assert.equal(pg.render(definitions + '| ' + inline), expected);
      assert.equal(
        pg.render(definitions + '| *(' + inline + ')'),
        '<strong>' + expected + '</strong>',
      );
      assert.equal(
        pg.render(definitions + 'p.\n  ' + inline + '\n  next'),
        '<p>' + expected + '\nnext</p>',
      );
      assert.equal(parse.scanInlineGroup(inline, 0), inline.length);
    }
  }
  for (const inner of ['@', '!', '^']) {
    const inline = '@[x ' + inner + '[sample #(i(title="]") word)] tail]';
    const expected =
      '<a href="/x">' + inner + '[sample <i title="]">word</i>] tail</a>';
    assert.equal(pg.render(definitions + '| ' + inline), expected);
    assert.equal(
      pg.render(definitions + 'p.\n  ' + inline + '\n  next'),
      '<p>' + expected + '\nnext</p>',
    );
    assert.equal(parse.scanInlineGroup(inline, 0), inline.length);
  }
});

test('reference suppression follows rich children through folding', () => {
  const definitions = 'references\n  x /x\n';
  for (const [inner, markup] of [
    ["*(@[demo](don't | split))", "<strong>@[demo](don't | split)</strong>"],
    [
      "*(read ![draft](don't) here)",
      "<strong>read ![draft](don't) here</strong>",
    ],
    [
      "#(span Read @[draft](don't) here)",
      "<span>Read @[draft](don't) here</span>",
    ],
    [
      '*(#(i Read ^[draft ) example] here))',
      '<strong><i>Read ^[draft ) example] here</i></strong>',
    ],
    [
      '#(i Read \\![draft \\) example] here)',
      '<i>Read ![draft ) example] here</i>',
    ],
    [
      '*(Read ![draft #(i(title="]") word)] here)',
      '<strong>Read ![draft <i title="]">word</i>] here</strong>',
    ],
  ]) {
    const inline = '@[x ' + inner + ']';
    const expected = '<a href="/x">' + markup + '</a>';
    assert.equal(parse.scanInlineGroup(inline, 0), inline.length);
    assert.equal(
      pg.render(definitions + 'p ' + inline + ' tail'),
      '<p>' + expected + ' tail</p>',
    );
    const folded = inline.replace(' ', '\n    ').replace(' here', '\n    here');
    assert.equal(
      pg.render(definitions + 'p.\n  ' + folded + '\n  next'),
      '<p>' + expected + '\nnext</p>',
    );
  }
  const short = '@[x #(i Read \\![draft ) example]';
  const source = short + ' here)]';
  assert.equal(parse.scanInlineGroup(source, 0), short.length);
  assert.equal(
    pg.render(definitions + 'p ' + source),
    '<p><a href="/x"><i>Read ![draft </i> example</a> here)]</p>',
  );
  const active = '#(b Read ![x](title=")") here)';
  assert.equal(
    pg.render(definitions + 'p ' + active),
    '<p><b>Read <img src="/x" alt="" title=")"> here</b></p>',
  );
});

test('inline colon expansions retain child expression boundaries', () => {
  for (const value of ['(', ')', '(both)', "don't ("])
    for (const parent of ['span: ', 'span: i: ', 'svg:g: ']) {
      const child = `b(title="${value}") hi`;
      const inline = `#(${parent}${child}) tail`;
      const content = pg.render(parent + child) + ' tail';
      assert.strictEqual(pg.render('p ' + inline), `<p>${content}</p>`);
      assert.strictEqual(
        pg.render('p.\n  ' + inline + '\n  next line'),
        `<p>${content}\nnext line</p>`,
      );
      const title = expandedTokens('p ' + inline).find(
        (token) => token.type === 'attribute' && token.name === 'title',
      );
      assert.strictEqual(title.val, value);
    }
  assert.strictEqual(
    pg.render('p #(span prose: ordinary (text)) tail'),
    '<p><span>prose: ordinary (text)</span> tail</p>',
  );
});

test('inline mixin calls retain allowed head whitespace and quoted arguments', () => {
  const definition = 'mixin show(x)\n  span #{x}\n';
  for (const head of ['+show', '+ show', '+show ', '+  show  '])
    for (const value of ['a)b', 'a(b', '(both)', "don't ("]) {
      const call = `${head}("${value}")`;
      const inline = `#(${call}) tail`;
      const content = pg.render(definition + call) + ' tail';
      const tokens = expandedTokens('p ' + inline);
      assert.deepStrictEqual(
        tokens.find((token) => token.type === 'call').args,
        [value],
      );
      assert.strictEqual(
        pg.render(definition + 'p ' + inline),
        `<p>${content}</p>`,
      );
      assert.strictEqual(
        pg.render(definition + 'p.\n  ' + inline + '\n  next line'),
        `<p>${content}\nnext line</p>`,
      );
    }
});

test('quoted boolean attribute names compose with following attributes', () => {
  for (const source of ['input("disabled"id=x)', 'input("disabled""hidden")'])
    assert.throws(() => pg.render(source), {
      code: 'PUGNEUM:MALFORMED_ATTRIBUTE',
      column: 17,
    });
  for (const quote of ['"', "'"])
    for (const separator of [' ', '  ', '\n'])
      for (const tail of ['id=x', 'checked']) {
        const quoted = `input(${quote}disabled${quote}${separator}${tail})`;
        const plain = `input(disabled${separator}${tail})`;
        assert.strictEqual(pg.render(quoted), pg.render(plain));
        assert.deepStrictEqual(
          lex(quoted)
            .filter((token) => token.type === 'attribute')
            .map(({name, val}) => ({name, val})),
          lex(plain)
            .filter((token) => token.type === 'attribute')
            .map(({name, val}) => ({name, val})),
        );
      }
  assert.throws(() => pg.render('p(title="value"x)'), {
    code: 'PUGNEUM:MALFORMED_ATTRIBUTE',
  });
});

test('horizontal separators agree across expansion, doctype and text boundaries', () => {
  for (const separator of [' ', '  ']) {
    for (const [source, expected] of [
      ['doctype' + separator + 'html', '<!DOCTYPE html>'],
      ['span:' + separator + 'b test', '<span><b>test</b></span>'],
      [
        '| #(span:' + separator + 'b(title=")") test) end',
        '<span><b title=")">test</b></span> end',
      ],
      [
        'p.\n  #(span:' + separator + 'b(title=")") test) end',
        '<p><span><b title=")">test</b></span> end</p>',
      ],
      [
        'p.\n  #(span:' + separator + '\n    b(title=")") test) end',
        '<p><span><b title=")">test</b></span> end</p>',
      ],
    ])
      assert.equal(pg.render(source), expected, JSON.stringify(source));
  }
  for (const [source, expected] of [
    ['p \tHello', '<p>\tHello</p>'],
    ['|\tHello', '\tHello'],
  ]) {
    // One separator is structural; additional whitespace remains text data.
    assert.equal(pg.render(source), expected);
  }
});

test('quoted boolean names retain the dedicated Unicode separator diagnostic', () => {
  for (const quote of ['"', "'"])
    for (const separator of ['\u00a0', '\u2003', '\u202f'])
      assert.throws(
        () =>
          pg.render(
            'input(' + quote + 'disabled' + quote + separator + 'id=x)',
          ),
        (error) =>
          error.code === 'PUGNEUM:NON_ASCII_WHITESPACE' && error.column === 17,
      );
});

test('quoted resource separators use their physical column and preserve subsequent prose', () => {
  for (const separator of ['\u00a0', '\u202f']) {
    for (const sigil of ['@', '!', '?']) {
      for (const source of [
        '\uFEFFp See ' + sigil + '("/🌿guide"' + separator + 'Label)',
        '\uFEFFp.\r\n  See ' +
          sigil +
          '("/🌿\r\n    guide"' +
          separator +
          'Label)',
      ]) {
        const lines = source.split(/\r?\n/);
        assert.throws(() => expandedTokens(source), {
          code: 'PUGNEUM:NON_ASCII_WHITESPACE',
          line: lines.length,
          column: lines.at(-1).indexOf(separator) + 1,
          source,
        });
      }
    }
    const definition = '  r "/🌿guide"';
    const source =
      '\uFEFFreferences\n' + definition + separator + 'Label\np @[r]';
    assert.throws(() => pg.render(source), {
      code: 'PUGNEUM:NON_ASCII_WHITESPACE',
      line: 2,
      column: definition.length + 1,
    });
    const expected = '<p><a href="/🌿guide">' + separator + 'Label</a></p>';
    assert.equal(
      pg.render(source.replace(separator, ' ' + separator)),
      expected,
    );
    assert.equal(pg.render('p @("/🌿guide" ' + separator + 'Label)'), expected);
  }
});

test('a quoted mixin argument requires a separator at its physical boundary', () => {
  for (const [between, code] of [
    ['', 'PUGNEUM:INVALID_MIXIN_ARGUMENT'],
    ['\u00a0', 'PUGNEUM:NON_ASCII_WHITESPACE'],
  ]) {
    for (const source of [
      '\uFEFF+pair("🌿first"' + between + '"b")',
      '+pair( "🌿\r\nfirst"' + between + '"b")',
      'p.\n  #(+pair("🌿\n    first"' + between + '"b"))',
    ]) {
      const lines = source.split(/\r?\n/);
      assert.throws(() => expandedTokens(source), {
        code,
        line: lines.length,
        column: lines.at(-1).indexOf('"b"') - between.length + 1,
        source,
      });
    }
  }
  for (const sep of [' ', '  ', '\n  ']) {
    const source = '+pair("🌿\u00a0word"' + sep + "'two words')";
    assert.deepEqual(lex(source)[0].args, ['🌿\u00a0word', 'two words']);
  }
  const source = 'mixin pair(x y)\n  p #{x} / #{y}\n+pair("left"right)';
  assert.throws(() => pg.render(source), {
    code: 'PUGNEUM:INVALID_MIXIN_ARGUMENT',
    line: 3,
    column: source.split('\n').at(-1).indexOf('right') + 1,
  });
});

test('malformed directive guards locate Unicode separators after the keyword', () => {
  for (const [keyword, operand] of [
    ['extends', 'base.pg'],
    ['include', 'child.pg'],
    ['given', 'title'],
  ]) {
    for (const separator of ['\u00a0', '\u202f', '\u200b']) {
      const source = '\uFEFF' + keyword + separator + operand;
      assert.throws(() => lex(source), {
        code: 'PUGNEUM:NON_ASCII_WHITESPACE',
        line: 1,
        column: keyword.length + 2,
        source,
      });
    }
  }
});

test('directive operands reject invisible padding before file or slot lookup', () => {
  for (const prefix of [
    'include',
    'include:text',
    'extends',
    'block',
    'append',
    'block prepend',
    'given',
  ]) {
    for (const operand of [
      '\u00a0title.pg',
      'title.pg\u200b',
      'my\u00a0page.pg',
    ]) {
      const source = prefix + '   ' + operand + '  ';
      assert.throws(() => lex(source), {
        code: 'PUGNEUM:NON_ASCII_WHITESPACE',
        line: 1,
        column: source.search(/[\u00a0\u200b]/) + 1,
      });
    }
  }
  const filename = '/virtual/entry.pg';
  const read = (name) => {
    assert.equal(name, path.resolve('/virtual/my page.pg'));
    return 'p Included';
  };
  assert.equal(
    pg.render('include  my page.pg  ', {filename, read}),
    '<p>Included</p>',
  );
});

test('only ordinary spaces separate syntax, including inside inline groups', () => {
  for (const space of ['\t', '\u00a0', '\u200b', '\u2060', '\u3000']) {
    for (const pattern of [
      '~p Text',
      'div\n  ~p Text',
      'p Text\n~',
      'div\n~\np',
      'p~Text',
      'div:~p Text',
      'doctype ~html',
      'doctype html ~',
      'toc ~',
      'references~',
      ':text~',
      'p(x=ok~y=b)',
      'input(a=one~two)',
      'input(title="x"~disabled)',
      'include~child.pg',
      'extends~base.pg',
      'block~slot',
      'block append~slot',
      'given~slot',
      'block s~lot',
      'mixin~show',
      'mixin  ~show',
      'mixin show~(x)',
      'mixin show(x~y)',
      'mixin show(x=a~b)',
      '+show(a~b)',
      '+weird~mixin~name',
      'p 🪴 #(+show(one~two))',
      'references\n  key~/file',
      'references\n  key /my~path',
      'footnotes\n  k~Text',
      'p @[key~label]',
      'p ![key~label]',
      'p @(/a~b label)',
      'p !("/a"~label)',
    ]) {
      const source = pattern.replaceAll('~', space);
      const lines = source.split('\n');
      assert.throws(
        () => expandedTokens(source),
        {
          code:
            space === '\t'
              ? 'PUGNEUM:INVALID_TAB'
              : 'PUGNEUM:NON_ASCII_WHITESPACE',
          line: lines.findIndex((line) => line.includes(space)) + 1,
          column: lines.find((line) => line.includes(space)).indexOf(space) + 1,
        },
        JSON.stringify(source),
      );
    }
  }
  assert.throws(() => lex('block two words'), {
    code: 'PUGNEUM:INVALID_BLOCK_NAME',
    column: 10,
  });
});

test('authored text and quoted values keep tabs and Unicode unchanged', () => {
  const text = '\t👩‍💻e\u0301 中文\u00a0\u200b\u2060\u2028\u2029\t';
  for (const [source, html] of [
    ['p ' + text, '<p>' + text + '</p>'],
    ['|' + text, text],
    ['pre.\n  ' + text, '<pre>' + text + '</pre>'],
    [':text\n  ' + text, text],
    [':text \u00a0', '\u00a0'],
    ['p: :text(x=y) \t\u3000\np Next', '<p>\t\u3000</p><p>Next</p>'],
    ['p(title="' + text + '")', '<p title="' + text + '"></p>'],
    ['mixin show(x)\n  p #{x}\n+show("' + text + '")', '<p>' + text + '</p>'],
    ['mixin show(x="' + text + '")\n  p #{x}\n+show()', '<p>' + text + '</p>'],
  ])
    assert.equal(pg.render(source), html, JSON.stringify(source));
});

test('escaped attribute newlines advance subsequent physical locations', () => {
  for (const newline of ['\n', '\r\n']) {
    const source = [
      'input(title=one\\',
      'two\\',
      'three id=x)',
      'p After',
    ].join(newline);
    const tokens = lex(source, {filename: 'continuation.pg'});
    const attr = tokens.find(
      (token) => token.type === 'attribute' && token.name === 'id',
    );
    assert.deepStrictEqual(attr.loc.start, {line: 3, column: 7});
    const tag = tokens.find(
      (token) => token.type === 'tag' && token.val === 'p',
    );
    assert.deepStrictEqual(tag.loc.start, {line: 4, column: 1});
    assert.deepStrictEqual(tokens.at(-1).loc.end, {line: 4, column: 8});
    assert.strictEqual(
      pg.render(source),
      '<input title="one\ntwo\nthree" id="x"><p>After</p>',
    );
    assert.throws(() => lex(source + newline + 'p(title="bad"x)'), {
      code: 'PUGNEUM:MALFORMED_ATTRIBUTE',
      line: 5,
      column: 14,
    });
  }
});

test('quoted attribute names reject non-ASCII structural whitespace', () => {
  for (const character of [
    '\u0085',
    '\u00a0',
    '\u1680',
    '\u2000',
    '\u2001',
    '\u2002',
    '\u2003',
    '\u2004',
    '\u2005',
    '\u2006',
    '\u2007',
    '\u2008',
    '\u2009',
    '\u200a',
    '\u200b',
    '\u2028',
    '\u2029',
    '\u202f',
    '\u205f',
    '\u3000',
    '\ufeff',
  ]) {
    const name = 'x' + character + 'y';
    assert.throws(() => lex(`p("${name}"=value)`), {
      code: 'PUGNEUM:NON_ASCII_WHITESPACE',
    });
  }
  for (const name of ['data-value', 'xml:lang', 'café', '漢字']) {
    assert.strictEqual(
      lex(`p("${name}"=value)`).find((token) => token.type === 'attribute')
        .name,
      name,
    );
  }
});

test('mixin definition signatures cannot cross physical lines', () => {
  assert.throws(() => lex('mixin greeting(first\nlast)'), {
    code: 'PUGNEUM:NO_END_BRACKET',
  });
});

test('a comment after a block directive cannot swallow its body', () => {
  for (const directive of [
    'block',
    'block links',
    'append links',
    'prepend links',
    'block append links',
    'block prepend links',
    'given links',
  ]) {
    for (const comment of ['//', '//-']) {
      const source = directive + ' ' + comment + ' note\n  a Home';
      assert.throws(() => pg.render(source), {
        code: 'PUGNEUM:TRAILING_BLOCK_COMMENT',
        line: 1,
        column: source.indexOf('//') + 1,
        source,
      });
    }
  }
  assert.equal(
    pg.render('extends base.pg\nblock links\n  //- Defaults\n  a Home', {
      filename: '/virtual/page.pg',
      read: () => 'main\n  block links',
    }),
    '<main><a>Home</a></main>',
  );
  assert.equal(
    pg.render('// Note\n  body\np Hello'),
    '<!-- Notebody--><p>Hello</p>',
  );
});

test('directive prefixes remain available in complete custom tag identifiers', () => {
  for (const name of [
    'include-panel',
    'extends-panel',
    'given-name',
    'extends:panel',
    'given:panel',
    'extends--:panel',
  ])
    assert.strictEqual(pg.render(name + ' Body'), `<${name}>Body</${name}>`);
  assert.strictEqual(
    pg.render('\\include:panel Body'),
    '<include:panel>Body</include:panel>',
  );
  for (const [source, code] of [
    ['extends(foo)', 'MALFORMED_EXTENDS'],
    ['include(foo)', 'MALFORMED_INCLUDE'],
    ['given', 'MALFORMED_GIVEN'],
  ])
    assert.throws(() => lex(source), {code: 'PUGNEUM:' + code});
  const include = lex('include:text page.html');
  assert.deepStrictEqual(
    include
      .filter((token) => ['include', 'filter', 'path'].includes(token.type))
      .map((token) => token.type),
    ['include', 'filter', 'path'],
  );
});

test('reference separators consume all padding and preserve label text and positions', () => {
  for (const sigil of ['@', '!'])
    for (const [payload, label] of [
      ['', 'Default'],
      [' ', 'Default'],
      ['      ', 'Default'],
      [' label', 'label'],
      [' \tlabel', '\tlabel'],
      ['    alt    text  ', 'alt    text  '],
      [' \u00a0', '\u00a0'],
    ]) {
      const source = `p ${sigil}[r${payload}](title=“value”) tail`;
      const warnings = [];
      const tokens = expandedTokens(source, {warnings});
      const start = tokens.find(
        (token) =>
          token.type === (sigil === '@' ? 'start-ref-link' : 'start-ref-image'),
      );
      const end = tokens.find(
        (token) =>
          token.type === (sigil === '@' ? 'end-ref-link' : 'end-ref-image'),
      );
      assert.strictEqual(start.val, 'r');
      if (label !== 'Default')
        assert.strictEqual(
          tokens.find((token) => token.type === 'text').loc.start.column,
          source.indexOf(label) + 1,
        );
      assert.strictEqual(end.loc.end.column, source.indexOf(']') + 2);
      assert.strictEqual(
        tokens.find((token) => token.type === 'attribute').loc.start.column,
        source.indexOf('title') + 1,
      );
      assert.strictEqual(
        tokens.find((token) => token.type === 'text' && token.val === ' tail')
          .loc.start.column,
        source.indexOf(' tail') + 1,
      );
      assert.strictEqual(tokens.at(-1).loc.end.column, source.length + 1);
      assert.strictEqual(warnings.length, 1);
      assert.strictEqual(warnings[0].column, source.indexOf('“') + 1);
      const render = (separator) =>
        pg.render(
          `references\n  r${separator}/target Default\np ${sigil}[r${payload}] tail`,
          {warnings: []},
        );
      const expected =
        sigil === '@'
          ? `<p><a href="/target">${label}</a> tail</p>`
          : `<p><img src="/target" alt="${label}"> tail</p>`;
      assert.strictEqual(render(' '), expected);
      assert.strictEqual(render('  '), expected);
    }
});

function eof(source) {
  const lines = source.replace(/\r\n|\r/g, '\n').split('\n');
  return {line: lines.length, column: lines.at(-1).length + 1};
}

test('directive padding advances physical EOF without widening meaningful tokens', () => {
  for (const [directive, type] of [
    ['toc', 'toc'],
    ['yield', 'yield'],
    ['block', 'mixin-block'],
    ['references', 'references'],
    ['footnotes', 'footnotes'],
    ['.', 'dot'],
    [':text', 'filter'],
    ['doctype html', 'doctype'],
  ])
    for (const padding of [' ', '   ']) {
      const source = directive + padding;
      const tokens = lex(source);
      assert.deepStrictEqual(
        tokens.at(-1).loc.end,
        eof(source),
        JSON.stringify(source),
      );
      const meaningful = tokens.find((token) => token.type === type);
      assert.deepStrictEqual(meaningful.loc.end, {
        line: 1,
        column: directive.length + 1,
      });
    }
});

test('a blank first line leaves extends first and preserves physical locations', () => {
  for (const start of [' \n', '    \r', '\uFEFF  \r\n']) {
    const source = start + 'extends layout.pg\nblock title\n  h1 Heading';
    const directive = lex(source).find((token) => token.type === 'extends');
    assert.deepEqual(directive.loc.start, {line: 2, column: 1});
    assert.equal(
      pg.render(source, {
        filename: '/virtual/page.pg',
        read: () => 'main\n  block title',
      }),
      '<main><h1>Heading</h1></main>',
    );
  }
  assert.equal(pg.render('  p hello  '), ' p hello  ');
  assert.equal(pg.render('pre.\n  hi   '), '<pre>hi   </pre>');
  assert.deepEqual(lex('   ').at(-1).loc.end, {line: 1, column: 4});
});

test('a whitespace-only final line never opens a block', () => {
  for (const ending of ['\n ', '\n  ', '\r\n  ', '\n  \n']) {
    const source = 'include page.txt' + ending;
    assert.deepEqual(lex(source).at(-1).loc.end, eof(source));
    assert.equal(
      pg.render(source, {filename: '/virtual/page.pg', read: () => 'ok'}),
      'ok',
    );
    assert.equal(
      pg.render('div\n  p Hello' + ending),
      '<div><p>Hello</p></div>',
    );
    assert.throws(() => pg.render('mixin empty' + ending), {
      code: 'PUGNEUM:MIXIN_WITHOUT_BODY',
    });
  }
});

test('footnote continuations count all stripped spaces in source columns', () => {
  const tokens = lex('p ^[a]\nfootnotes\n a\n    *(note)');
  const body = tokens.find((token) => token.val === '*(note)');
  assert.deepEqual(body.loc.start, {line: 4, column: 5});
  assert.deepEqual(body.loc.end, {line: 4, column: 12});
  assert.throws(() => pg.render('p ^[a]\nfootnotes\n  a\n    \t*(note'), {
    code: 'PUGNEUM:NO_END_BRACKET',
    line: 4,
    column: 6,
  });
});

test('definition block EOF follows raw padding while reference tokens use actual indentation', () => {
  for (const newline of ['\n', '\r\n'])
    for (const indent of ['  ', ' ']) {
      const source = [
        'references',
        indent + 'first /first',
        indent + indent + 'second "/second path" Label   ',
      ].join(newline);
      const tokens = lex(source);
      const second = tokens.find(
        (token) => token.type === 'ref-def' && token.name === 'second',
      );
      assert.deepStrictEqual(second.loc.start, {
        line: 3,
        column: indent.length * 2 + 1,
      });
      assert.deepStrictEqual(second.loc.end, {
        line: 3,
        column: indent.length * 2 + 'second "/second path" Label'.length + 1,
      });
      assert.strictEqual(second.url, '/second path');
      assert.deepStrictEqual(tokens.at(-1).loc.end, eof(source));
      const invalid = [
        'references',
        indent + 'first /first',
        indent + indent + 'second "unclosed',
      ].join(newline);
      assert.throws(() => lex(invalid), {
        code: 'PUGNEUM:INVALID_REF_DEF',
        line: 3,
        column: indent.length * 2 + 8,
      });
    }
  for (const source of [
    'references\n  ref /target  ',
    'references\n  ref /target\n   ',
    'footnotes\n  note Content\n   ',
    'references\n   ',
    'footnotes\n   ',
  ])
    assert.deepStrictEqual(
      lex(source).at(-1).loc.end,
      eof(source),
      JSON.stringify(source),
    );
});

test('colon text expressions leave subsequent sibling lines in their owning block', () => {
  const cases = [
    ['p: | inner\n| outer', 'p\n  | inner\n| outer', '<p>inner</p>outer'],
    ['p: |\n| outer', 'p\n  |\n| outer', '<p></p>outer'],
    [
      'section\n  p: | inner\n  | outer',
      'section\n  p\n    | inner\n  | outer',
      '<section><p>inner</p>outer</section>',
    ],
    [
      'p: | *(inner)\n| outer',
      'p\n  | *(inner)\n| outer',
      '<p><strong>inner</strong></p>outer',
    ],
    [
      'mixin wrap(x)\n  p: #{x}\n  | outer\n+wrap(inner)',
      'mixin wrap(x)\n  p\n    #{x}\n  | outer\n+wrap(inner)',
      '<p>inner</p>outer',
    ],
    [
      'mixin wrap()\n  block\n+wrap()\n  p: | inner\n  | outer',
      'mixin wrap()\n  block\n+wrap()\n  p\n    | inner\n  | outer',
      '<p>inner</p>outer',
    ],
  ];
  for (const [inline, indented, expected] of cases) {
    assert.strictEqual(pg.render(indented), expected);
    assert.strictEqual(pg.render(inline), expected);
  }
  assert.strictEqual(
    pg.render('p\n  | first\n  |\n  | third'),
    '<p>first\n\nthird</p>',
  );
});
