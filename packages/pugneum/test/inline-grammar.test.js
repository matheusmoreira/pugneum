'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const pg = require('../');

function paragraph(content) {
  const source = 'p ' + content;
  const options = {filename: 'example.pg', source, mixinContext: ['def']};
  return parse(lex(source, options), options).nodes[0].block;
}

// The same parser must make the same decision on a standalone expression.
function independentExpression(source) {
  try {
    paragraph(source);
    return true;
  } catch (error) {
    assert.match(error.code, /^PUGNEUM:/);
    return false;
  }
}

test('a reference ends before an expression accepted on its own', () => {
  const starts = [
    'a',
    'a.css',
    '.css',
    '#main',
    'b#d',
    '\\a',
    '+call',
    '+call()',
    'mixin',
    'block',
    'given',
    'append',
    'prepend',
    'include',
    'extends',
    'references',
    'footnotes',
    'toc',
    'yield',
    'doctype',
    'a-',
    'a/',
    'b: +call',
    'b: :text',
    ':text',
    ':verbatim',
    'b: :verbatim',
    ':text:text',
    ":'text'",
    ':"text"',
  ];
  const tails = [
    '',
    '.css',
    '#i',
    '()',
    '(x)',
    '(filename=name)',
    '(FILENAME=name)',
    '(x=X X=y)',
    '(x x)',
    '(class class)',
    '(ClAsS class)',
    '()(id=x)',
    '(a)()',
    '(key=x)',
    '(x)[z]',
    ':text',
    ':text(k)',
    ': :text',
    '(a A):text(a A)',
    ':verbatim:verbatim',
    '(k=k):text(k=k)',
    '(data[y])',
    '(title="]")',
    '(title="]")#t',
    '(a)#',
    '#',
    ': b',
    '/',
    '+x',
    '@',
    '1',
    '-',
    '*',
    '()()()',
    ': +call',
    '(a#)',
    '(aA)#{x}',
  ];
  for (const head of starts)
    for (const suffix of tails) {
      const sibling = '#(' + head + suffix + ' hi])';
      const separate = independentExpression(sibling);
      for (const sigil of ['@', '!']) {
        const combined = '(' + sigil + '[k@[x]' + sibling;
        const node = paragraph(combined).nodes[1];
        assert.equal(
          node.type,
          sigil === '@' ? 'ReferenceLink' : 'ReferenceImage',
          combined,
        );
        assert.equal(node.name === 'k@[x', separate, combined);
      }
    }
});

test('generated text at expression heads leaves authored variables alone', () => {
  const defs = 'mixin show(x)\n  em #{x}\n';
  for (const marker of ['#{v}', '#{x1}', '#{}']) {
    const call = '#(+show(' + marker + '))';
    const source = '#(b' + marker + ') #(i: ' + marker + ') ' + call;
    const raw = lex('p ' + source);
    const literal = parse.escapeInlineInterpolations(source);
    const quoted = marker === '#{v}' ? '#(+show("\\#{v}"))' : call;
    assert.equal(
      literal,
      '#(b| \\' + marker + ') #(i: | \\' + marker + ') ' + quoted,
    );
    assert.equal(parse.escapeInlineInterpolations(literal), literal);
    assert.equal(
      pg.render(defs + ':table\n  | ' + source + ' |'),
      '<table><tbody><tr><td><b>' +
        marker +
        '</b> <i>' +
        marker +
        '</i> <em>' +
        marker +
        '</em></td></tr></tbody></table>',
    );
    assert.deepEqual(lex('p ' + source), raw);
    if (marker === '#{v}') {
      const variables = parse
        .expandInline(raw)
        .filter((token) => token.type === 'variable');
      assert.deepEqual(
        variables.map((token) => token.val),
        ['v', 'v'],
      );
    } else {
      assert.throws(() => parse(raw), {code: 'PUGNEUM:INVALID_VARIABLE_NAME'});
    }
  }
});

test('inline filters choose literal input before scanning the body', () => {
  for (const [item, html] of [
    ['#(:text @[x)', '@[x'],
    ['#(:text(x=")") @[)', '@['],
    ['#(b(x=")"): :text @[)', '<b x=")">@[</b>'],
    ['#(:text ]@[)', ']@['],
    ['#(:text (unfinished @[x))', '(unfinished @[x)'],
    ['#(b: :text:verbatim @[x)', '<b>@[x</b>'],
    ['#(b: :"text" ]@[)', '<b>]@[</b>'],
  ]) {
    assert.equal(parse.scanInlineGroup(item + ' *(more)', 0), item.length);
    assert.equal(pg.render('p ' + item), '<p>' + html + '</p>');
    const source = 'p.\n  ' + item + '\n  Next';
    assert.equal(pg.render(source), '<p>' + html + '\nNext</p>');
    const raw = JSON.parse(JSON.stringify(lex(source)));
    const expanded = parse.expandInline(raw, {source});
    assert.deepEqual(parse(raw, {source}), parse(expanded, {source}));
    assert.equal(
      pg.render(':table\n  | ' + item + ' | next |'),
      '<table><tbody><tr><td>' +
        html +
        '</td><td>next</td></tr></tbody></table>',
    );
  }
  const key = '@[k@[x]';
  const pair = key + '#(:text ]@[)';
  assert.equal(parse.scanInlineGroup(pair, 0), key.length);
  assert.equal(
    pg.render('references\n  k@[x /s\np ' + pair),
    '<p><a href="/s">k@[x</a>]@[</p>',
  );
  assert.equal(parse.scanInlineGroup('#(b @[x)', 0), -1);
  assert.equal(parse.scanInlineGroup('*(#(b(x=")"y): i @[))', 0), -1);
  assert.throws(() => paragraph('#(b @[x)'), {code: 'PUGNEUM:NO_END_BRACKET'});
});

test('a disputed expression must also accept its active children', () => {
  const image = '![k@[x]';
  const samples = [
    '#(i(a A) x)',
    '#(i(a z) x)',
    '#(i: b(a A) x)',
    '#(+call.css)',
    '#(em #(i(a A)))',
    '?(a #(i(a A)))',
    '`(#(i(a A)))',
    '#(:text #(i(a A)))',
    '*(#(i(a A)))',
    '#{bad name}',
    '#{}',
    '#{a}',
    '^[a+]',
    '^[x]',
    '@[r](href=x)',
    '![r](src=x)',
    '!(foo hi)(alt=y)',
    '@(foo #(i(a A)))',
    '![r #(i(a A))]',
    '@[r #(i(a A))]',
    '![]',
    '@[]',
    '!()',
    '@()',
    '?()',
    '@["]',
    '@[r](x X)',
    '@[r](x z)',
    '\\#(b hi)',
    '\\@[x]',
    '#(a#b#c text)',
  ];
  for (const child of samples)
    for (const body of [child, '#(em ' + child + ')', '*(' + child + ')']) {
      const candidate = '#(b ' + body + ' hi])';
      const source = image + candidate;
      const short = independentExpression(candidate);
      assert.equal(
        parse.scanInlineGroup(source, 0),
        short ? image.length : source.length - 1,
        source,
      );
      const node = paragraph('(' + source).nodes[1];
      assert.equal(node.name, short ? 'k@[x' : 'k@[x]#(b', source);
    }

  const defs = 'references\n  k@[x /s\n  k@[x]#(b /long\n';
  for (const [child, html] of [
    ['#(i(a A) bad)', '(<img src="/long" alt="#(i(a A) bad) hi">)'],
    ['#(i(a z) bad)', '(<img src="/s" alt=""><b><i a z>bad</i> hi]</b>'],
    [
      '#(:text #(i(a A) bad))',
      '(<img src="/s" alt=""><b>#(i(a A) bad) hi]</b>',
    ],
  ]) {
    const pair = '(' + image + '#(b ' + child + ' hi])';
    assert.equal(
      pg.render(defs + 'p ' + pair, {warnings: []}),
      '<p>' + html + '</p>',
    );
  }
  assert.throws(() => paragraph('#(b #(i(a A) bad) hi])'), {
    code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
  });
});

test('a complete group reports its malformed child at the authored position', () => {
  for (const [child, code, column] of [
    ['#(1bad text)', 'PUGNEUM:INVALID_TAG_NAME', 7],
    ["#(1bad it's text)", 'PUGNEUM:INVALID_TAG_NAME', 7],
    ["#(1bad (it's text))", 'PUGNEUM:INVALID_TAG_NAME', 7],
    ["#(1bad *(it's text))", 'PUGNEUM:INVALID_TAG_NAME', 7],
    ['#(1bad (its text))', 'PUGNEUM:INVALID_TAG_NAME', 7],
    ['#(i(a=")"z) text)', 'PUGNEUM:MALFORMED_ATTRIBUTE', 14],
    ['#(:text(x=")"y) @[)', 'PUGNEUM:MALFORMED_ATTRIBUTE', 18],
    ['#(b: :text(x=")"y) @[)', 'PUGNEUM:MALFORMED_ATTRIBUTE', 21],
    ['#(b(x=")"y): :text @[)', 'PUGNEUM:MALFORMED_ATTRIBUTE', 14],
    ['#(+call(")"y): :text @[)', 'PUGNEUM:INVALID_MIXIN_ARGUMENT', 16],
    ['#(1bad: :text @[)', 'PUGNEUM:INVALID_TAG_NAME', 7],
    ['#(1bad(a=")") hi)', 'PUGNEUM:INVALID_TAG_NAME', 7],
    ['#(+call  ("a"y) hi)', 'PUGNEUM:INVALID_MIXIN_ARGUMENT', 18],
    [`#(+call(")"y it's) hi)`, 'PUGNEUM:INVALID_MIXIN_ARGUMENT', 16],
    [`#(+call(")"y it's) (it's text))`, 'PUGNEUM:INVALID_MIXIN_ARGUMENT', 16],
    ['#(+call("x"y))', 'PUGNEUM:INVALID_MIXIN_ARGUMENT', 16],
    ['#(+call(")"y))', 'PUGNEUM:INVALID_MIXIN_ARGUMENT', 16],
  ]) {
    const group = '*(' + child + ')';
    assert.equal(parse.scanInlineGroup(group + ' after', 0), group.length);
    for (const [source, line] of [
      ['p ' + group, 1],
      ['p.\r\n  🌾 *(\r\n    ' + child + ')\r\n  after', 3],
    ]) {
      const tokens = lex(source);
      assert.throws(() => parse(tokens, {source}), {code, line, column});
      assert.throws(() => parse.expandInline(tokens, {source}), {
        code,
        line,
        column,
      });
    }
    assert.throws(() => pg.render(':table\n  | ' + group + ' | next |'), {
      code,
    });
  }
  assert.equal(parse.scanInlineGroup('*(#(b hi))', 0), 10);
  assert.equal(parse.scanInlineGroup('*(#(b hi)', 0), -1);
  assert.throws(() => paragraph('*(#(b hi)'), {code: 'PUGNEUM:NO_END_BRACKET'});
});

test('a missing argument quote consumes the remaining source with any allowed padding', () => {
  for (const gap of ['', ' ', '\t ']) {
    for (const args of ['"unclosed', '"ok"y "unclosed']) {
      const group = '*(#(+call' + gap + '(' + args + ')))';
      assert.equal(parse.scanInlineGroup(group, 0), -1, group);
      assert.throws(() => paragraph(group), {
        code: 'PUGNEUM:NO_END_BRACKET',
        line: 1,
        column: 3,
      });
    }
  }
});

test('balanced punctuation in a reference name cannot silently change its target', () => {
  for (const name of [
    ...['@', '!', '?', '#', '*', '_', '~', '^', '&', '%', ',', '`'].flatMap(
      (sigil) => [
        'doc' + sigil + "('a]b)",
        'doc*(' + sigil + '("a]b))',
        'doc@[' + sigil + '("a]b)]',
      ],
    ),
    'doc#(a]b)',
    'doc*(a]b)',
    'doc*(#(a]b))',
    "doc#(it's]b)",
    "doc#(a(it's]b))",
    "doc#(x((it's]b)))",
    "doc*(#(a(it's]b)))",
    'doc#(a(its]b))',
    'doc#(a(b"]c))',
  ]) {
    const short = name.slice(0, name.indexOf(']'));
    const defs = 'references\n  ' + name + ' /right\n  ' + short + ' /wrong\n';
    for (const [sigil, expected] of [
      ['@', '<a href="/right">Label</a>'],
      ['!', '<img src="/right" alt="Label">'],
    ]) {
      const item = sigil + '[' + name + ' Label]';
      assert.equal(parse.scanInlineGroup(item, 0), item.length, name);
      assert.equal(paragraph(item).nodes[0].name, name);
      for (const head of ['p ', 'p.\n  '])
        assert.equal(
          pg.render(defs + head + item, {warnings: []}),
          '<p>' + expected + '</p>',
        );
      assert.equal(
        pg.render(defs + ':table\n  | ' + item + ' |', {warnings: []}),
        '<table><tbody><tr><td>' + expected + '</td></tr></tbody></table>',
      );
    }
  }
  assert.equal(paragraph('@[doc#(a]#(i ok)').nodes[0].name, 'doc#(a');
});

test('escaped groups in opaque names keep their own punctuation at every depth', () => {
  for (const slashes of ['', '\\', '\\\\', '\\\\\\']) {
    for (const nested of ['@[a]', '![a]', '^[a]', '*(a]b)', '@(a]b)']) {
      const part = slashes + nested;
      for (const name of ['doc@[' + part + 'b]', 'doc![^[' + part + ']]']) {
        const short = name.slice(0, -1);
        const defs =
          'references\n  ' + name + ' /right\n  ' + short + ' /short\n';
        for (const [sigil, html] of [
          ['@', '<a href="/right">Label</a>'],
          ['!', '<img src="/right" alt="Label">'],
        ]) {
          const group = sigil + '[' + name + ' Label]';
          const later = ' #(i next])';
          const input = group + later;
          assert.equal(parse.scanInlineGroup(input, 0), group.length, input);
          assert.equal(paragraph(input).nodes[0].name, name);
          assert.equal(parse.expandInline(lex('p ' + input))[1].val, name);
          for (const prefix of ['p ', 'p.\r\n  ']) {
            assert.equal(
              pg.render(defs + prefix + input, {warnings: []}),
              '<p>' + html + ' <i>next]</i></p>',
              input,
            );
          }
          assert.equal(
            pg.render(defs + ':table\n  | ' + group + ' |', {warnings: []}),
            '<table><tbody><tr><td>' + html + '</td></tr></tbody></table>',
            input,
          );
        }
      }
    }
  }
  for (const sigil of ['@', '!']) {
    const key = 'doc@[\\@[a]b';
    const short = sigil + '[' + key + ']';
    for (const suffix of ['', ' #(i next])']) {
      assert.equal(parse.scanInlineGroup(short + suffix, 0), short.length);
      assert.equal(paragraph(short + suffix).nodes[0].name, key);
    }
  }
});

test('every disputed sibling uses the standalone grammar across surrounding prose', () => {
  const image = '![k@[x]';
  const children = [
    '#(i(a A) x)',
    '#(i(a b) x)',
    '#(+call.css)',
    '#(+call())',
    '#{bad name}',
    '#{a}',
    '^(#(i(a A)))',
    '#(:text #(i(a A)))',
    '!(photo #(i(a A)))',
    String.fromCharCode(96) + '(#(i(a A)))',
  ];
  for (const child of children)
    for (const head of [
      '#(b ',
      '*( ',
      '@(/url ',
      '!(url ',
      '?(name ',
      '_(*( ',
    ]) {
      const sibling = head + child + ' hi])' + (head === '_(*( ' ? ')' : '');
      const short = independentExpression(sibling);
      for (const gap of ['', ' ', ' before ']) {
        const source = image + gap + sibling;
        const end = short
          ? image.length
          : source.indexOf(']', image.length) + 1;
        assert.equal(parse.scanInlineGroup(source, 0), end, source);
        const node = paragraph('(' + source).nodes[1];
        assert.equal(
          node.name,
          short ? 'k@[x' : 'k@[x]' + (gap ? '' : head.trim()),
          source,
        );
      }
    }
});

test('a rejected call after prose cannot reserve a literal alternative’s bracket', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /full\n';
  for (const gap of [' see ', ' see\r\n    ', '\n    see ']) {
    const item = '![k@[x]' + gap + '#(+call.css hi])';
    assert.equal(parse.scanInlineGroup(item, 0), item.length - 1);
    assert.equal(
      pg.render(defs + 'p.\n  ' + item, {warnings: []}),
      '<p><img src="/full" alt="see #(+call.css hi">)</p>',
    );
  }
});

test('invalid siblings leave a literal alternative in paragraphs and table cells', () => {
  const defs =
    'references\n  k@[x /short\n  k@[x] /long\n  k@[x]*( /formatted\n';
  for (const [item, expected] of [
    ['![k@[x] #(i(a A) hi])', '<img src="/long" alt="#(i(a A) hi">)'],
    ['![k@[x] #(i(a b) hi])', '<img src="/short" alt=""> <i a b>hi]</i>'],
    ['![k@[x]*( #(i(a A))])', '<img src="/formatted" alt="#(i(a A))">)'],
    [
      '![k@[x]*( #(i(a b))])',
      '<img src="/short" alt=""><strong> <i a b></i>]</strong>',
    ],
  ]) {
    for (const prefix of ['p ', 'p.\n  ']) {
      assert.equal(
        pg.render(defs + prefix + item, {warnings: []}),
        '<p>' + expected + '</p>',
      );
    }
    assert.equal(
      pg.render(defs + ':table\n  | ' + item + ' | next |', {warnings: []}),
      '<table><tbody><tr><td>' +
        expected +
        '</td><td>next</td></tr></tbody></table>',
    );
  }
});

test('alternate readings inherit completed children and keep their own suffix', () => {
  const defs = 'references\n  k@[x /short\n  r /rec\n';
  const image = '![k@[x]';
  const expected = '<img src="/short" alt="">';
  for (const prefix of ['', '#(em x) '])
    for (const next of ['*(ok])', '#(b ok])', '!(pic ])']) {
      const sibling =
        '#(b ' + prefix + '![r \\@[x] *(open] ![r \\@[x] ' + next + ' hi])';
      const standalone = pg.render(defs + 'p ' + sibling, {warnings: []});
      const pair = image + sibling;
      assert.equal(parse.scanInlineGroup(pair, 0), image.length);
      assert.equal(
        pg.render(defs + 'p ' + pair),
        '<p>' + expected + standalone.slice(3),
      );
    }
});

test('nested candidate validation reuses completed child boundaries', () => {
  const depth = 12;
  let source = 'ok';
  for (let i = 0; i < depth; i++) source = '@[k@[x]#(b ' + source + '])';
  let frames = 0;
  const push = Array.prototype.push;
  Array.prototype.push = function (...items) {
    if (items[0]?.kind && ++frames > 4 * depth * depth)
      assert.fail('nested trials repeatedly scanned completed children');
    return Reflect.apply(push, this, items);
  };
  try {
    assert.equal(parse.scanInlineGroup(source, 0), 7);
  } finally {
    Array.prototype.push = push;
  }
});

function checkNeighbors(defs, first, second, left, right, quoteSecond = false) {
  // Table cells require unmatched delimiters in examples to be quoted.
  const quote = quoteSecond ? '"' : '';
  const ordinary = first + ' ' + second;
  assert.equal(parse.scanInlineGroup(ordinary, 0), first.length);
  const outputs = [
    ['p ' + ordinary, '<p>' + left + ' ' + right + '</p>'],
    ['p.\n  ' + first + '\n  ' + second, '<p>' + left + '\n' + right + '</p>'],
    [
      ':table\n  | ' + first + ' | ' + quote + second + quote + ' |',
      '<table><tbody><tr><td>' +
        left +
        '</td><td>' +
        quote +
        right +
        quote +
        '</td></tr></tbody></table>',
    ],
  ];
  for (const [input, html] of outputs)
    assert.equal(pg.render(defs + input, {warnings: []}), html, input);
}

test('a literal image owns its complete attributes during sibling recovery', () => {
  for (const value of ['xx', '@[', '![', '^[']) {
    checkNeighbors(
      'references\n  r /r\n',
      '![r \\@[x] ?(](t="' + value + '")',
      '*(\\@[)])',
      '<img src="/r" alt="\\@[x] ?(" t="' + value + '">',
      '<strong>@[)]</strong>',
    );
  }
});

test('a literal image protects its escaped text and complete suffix before another wrapper', () => {
  const defs = 'references\n  r /r\n';
  const second = '*(![r \\@[x] #(b ok]))';
  const right = '<strong><img src="/r" alt="\\@[x"> <b>ok]</b></strong>';
  for (const [first, left] of [
    ['![r \\@[x] *(\\@[x]', '<img src="/r" alt="\\@[x] *(\\@[x">'],
    ['![r \\@[x] *(\\@[x]]', '<img src="/r" alt="\\@[x] *(\\@[x]">'],
    [
      '*(![r \\@[x] ?(\\@[x](t="]"))',
      '<strong><img src="/r" alt="\\@[x] ?(\\@[x" t="]"></strong>',
    ],
    ['![r \\@[x] *(open]', '<img src="/r" alt="\\@[x] *(open">'],
    [
      '*(![r \\@[x] ?(](t="@["))',
      '<strong><img src="/r" alt="\\@[x] ?(" t="@["></strong>',
    ],
    [
      '*(![r \\@[x] ?(](t="xx"))',
      '<strong><img src="/r" alt="\\@[x] ?(" t="xx"></strong>',
    ],
  ]) {
    assert.equal(parse.scanInlineGroup(first, 0), first.length);
    assert.equal(pg.render(defs + 'p ' + first), '<p>' + left + '</p>');
    checkNeighbors(defs, first, second, left, right);
  }
});

test('one wrapper cannot spend the closing parenthesis of the next', () => {
  const defs = 'references\n  r /r\n';
  const left = '*(![r \\@[x](d[y])';
  const first = '<strong><img src="/r" alt="\\@[x](d[y"></strong>';
  for (const alt of ['ok', ']']) {
    const right = '*(![r \\@[x] !(pic ' + alt + '))';
    const second =
      '<strong><img src="/r" alt="\\@[x"> <img src="pic" alt="' +
      alt +
      '"></strong>';
    for (const [group, html] of [
      [left, first],
      [right, second],
    ]) {
      assert.equal(parse.scanInlineGroup(group, 0), group.length);
      assert.equal(pg.render(defs + 'p ' + group), '<p>' + html + '</p>');
    }
    checkNeighbors(defs, left, right, first, second);
  }
});

test('complete structured children keep their own closing parentheses at any depth', () => {
  const image = '![r \\@[x]';
  for (const child of [
    '!(pic ])',
    '@(/url ])',
    '?(abbr ])',
    '#(b hi])',
    '*(#(i hi)])',
    '!("/url" ])',
    '!(pic ])(t="[")',
  ]) {
    for (const left of [1, 2, 3])
      for (const right of [1, 2, 3]) {
        const first = '*('.repeat(left) + image + '(d[y]' + ')'.repeat(left);
        const second =
          '*('.repeat(right) + image + ' ' + child + ')'.repeat(right);
        for (const join of [' ', ' | ', '\n  '])
          assert.equal(
            parse.scanInlineGroup(first + join + second, 0),
            first.length,
            first + join + second,
          );
      }
  }
});

test('a proposed immediate image has to accept its whole attribute list', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /long\n  r /r\n';
  for (const [invalid, valid, code] of [
    ['!(pic)(alt=x data[y])', '!(pic)(id=x data[y])', 'DUPLICATE_ATTRIBUTE'],
    ['!(pic ])(a A)', '!(pic ])(a b)', 'DUPLICATE_ATTRIBUTE'],
    ['!(pic ])(id=x ID=y)', '!(pic ])(id=x title=y)', 'DUPLICATE_ID'],
    ['!(pic ])(title=val', '!(pic ])(title=val)', 'NO_END_BRACKET'],
  ]) {
    assert.throws(() => paragraph(invalid), {code: 'PUGNEUM:' + code});
    const html = pg.render('p ' + valid).slice(3, -4);
    for (const [image, src, before] of [
      ['![k@[x]', '/long', ''],
      ['![r \\@[x]', '/r', '\\@[x] '],
    ]) {
      const first = pg.render(defs + 'p ' + image, {warnings: []}).slice(3, -4);
      for (const gap of ['', ' ', ' see ']) {
        const source = image + gap + invalid;
        const close = source.indexOf(']', image.length);
        assert.equal(parse.scanInlineGroup(source, 0), close + 1, source);
        assert.equal(
          parse.scanInlineGroup(image + gap + valid, 0),
          image.length,
          valid,
        );
        if (!gap) continue;
        const expected =
          '<img src="' +
          src +
          '" alt="' +
          before +
          source.slice(image.length + 1, close) +
          '">' +
          source.slice(close + 1);
        for (const [candidate, result, folded] of [
          [invalid, expected, expected],
          [valid, first + gap + html, first + gap.slice(0, -1) + '\n  ' + html],
        ]) {
          const item = image + gap + candidate;
          assert.equal(
            pg.render(defs + 'p ' + item, {warnings: []}),
            '<p>' + result + '</p>',
          );
          assert.equal(
            pg.render(
              defs +
                'p.\r\n  ' +
                image +
                gap.slice(0, -1) +
                '\r\n    ' +
                candidate,
              {warnings: []},
            ),
            '<p>' + folded + '</p>',
          );
          const table = () =>
            pg.render(defs + ':table\n  | ' + item + ' | next |', {
              warnings: [],
            });
          // Outside the image, this unclosed '(' belongs to the row.
          if (candidate === invalid && code === 'NO_END_BRACKET')
            assert.throws(table, {
              code: 'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT',
            });
          else
            assert.equal(
              table(),
              '<table><tbody><tr><td>' +
                result +
                '</td><td>next</td></tr></tbody></table>',
            );
        }
      }
    }
  }
});

test('a key trial and an image label share the same unfinished attribute field', () => {
  const defs = 'references\n  k@[x /short\n  k@[x](a /full\n';
  for (const value of [
    'hi]',
    'x(hi])',
    '*(hi])',
    '#(i hi])',
    '!(pic ])',
    '@[s](d[y])',
    '![s \\@[x] a]',
  ]) {
    const input = '![k@[x](a t="' + value + '"';
    const end = input.lastIndexOf(']') + 1;
    const alt = input.slice(input.indexOf('t='), end - 1);
    const expected =
      '<img src="/full" alt="' +
      alt.replace('"', '&quot;') +
      '">' +
      input.slice(end);
    const closed = input + ')';
    assert.equal(parse.scanInlineGroup(input, 0), end, input);
    assert.equal(parse.scanInlineGroup(closed, 0), closed.length, closed);
    assert.equal(paragraph(input).nodes[0].name, 'k@[x](a');
    assert.equal(paragraph(input).nodes[0].block.nodes[0].val, alt);
    assert.equal(paragraph(closed).nodes[0].name, 'k@[x');
    assert.equal(paragraph(closed).nodes[0].attrs[1].val, value);
    const raw = lex('p ' + input);
    const tokens = parse.expandInline(raw);
    assert.equal(
      tokens.find((t) => t.type === 'end-ref-image').loc.start.column,
      end + 2,
    );
    assert.deepEqual(parse(raw), parse(tokens));
    for (const [line, html] of [
      [input, expected],
      [closed, '<img src="/short" alt="" a t="' + value + '">'],
    ]) {
      const render = (s) => pg.render(defs + s, {warnings: []});
      assert.equal(render('p ' + line), '<p>' + html + '</p>', line);
      assert.equal(render('p.\r\n  ' + line), '<p>' + html + '</p>', line);
      assert.equal(
        render(':table\n  | ' + line + ' | next |'),
        '<table><tbody><tr><td>' +
          html +
          '</td><td>next</td></tr></tbody></table>',
        line,
      );
    }
  }
  assert.throws(() => paragraph('![k@[x](a t="missing"'), {
    code: 'PUGNEUM:NO_END_BRACKET',
  });
});

test('unfinished attributes keep their own field after a disputed bracket', () => {
  const defs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  for (const value of [
    'hi]',
    'x(hi])',
    '*(hi])',
    '#(i hi])',
    '!(pic ])',
    '@[s](d[y])',
    '![s \\@[x] a]',
  ]) {
    const field = '(t="' + value + '"';
    const incomplete = image + field;
    const complete = incomplete + ')';
    const close = incomplete.lastIndexOf(']');
    const alt = incomplete.slice(4, close);
    const expected =
      '<img src="/r" alt="' +
      alt.replace('"', '&quot;') +
      '">' +
      incomplete.slice(close + 1);
    assert.equal(parse.scanInlineGroup(incomplete, 0), close + 1, incomplete);
    const raw = lex('p ' + incomplete);
    const tokens = parse.expandInline(raw);
    assert.equal(
      tokens.find((t) => t.type === 'end-ref-image').loc.start.column,
      close + 3,
    );
    assert.equal(parse(raw).nodes[0].block.nodes[0].block.nodes[0].val, alt);
    assert.equal(parse.scanInlineGroup(complete, 0), complete.length, complete);
    assert.equal(paragraph(complete).nodes[0].attrs[0].val, value);
    for (const [text, html] of [
      [incomplete, expected],
      [complete, '<img src="/r" alt="\\@[x" t="' + value + '">'],
    ]) {
      for (const prefix of ['p ', 'p.\r\n  ']) {
        assert.equal(
          pg.render(defs + prefix + text),
          '<p>' + html + '</p>',
          text,
        );
      }
      assert.equal(
        pg.render(defs + ':table\n  | ' + text + ' | next |'),
        '<table><tbody><tr><td>' +
          html +
          '</td><td>next</td></tr></tbody></table>',
        text,
      );
    }
  }
  assert.throws(() => paragraph(image + '(alt=x t="hi]")'), {
    code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
  });
  assert.throws(() => paragraph(image + '(t="none"'), {
    code: 'PUGNEUM:NO_END_BRACKET',
  });
});

test('a rejected sibling keeps quoted fields private even when unfinished', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /long\n  r /r\n';
  for (const [head, end] of [
    ['!(pic)(title=', ')'],
    ['![r](title=', ')'],
    ['@[r](title=', ')'],
    ['#(i(title=', '))'],
    ['#(+call(', '))'],
    ['!(', ')'],
    ['@(', ')'],
  ]) {
    const field = head + '"*(hi])"';
    const complete = field + end;
    assert.equal(independentExpression(complete), true, complete);
    for (const left of ['![k@[x]', '![r \\@[x]']) {
      const [name, url, prefix] =
        left === '![k@[x]' ? ['k@[x]', '/long', ''] : ['r', '/r', '\\@[x] '];
      assert.equal(
        parse.scanInlineGroup(left + ' ' + complete, 0),
        left.length,
        complete,
      );
      for (const tail of end === '))' ? [field, field + ')'] : [field]) {
        assert.throws(() => paragraph(tail), {code: 'PUGNEUM:NO_END_BRACKET'});
        const close = tail.lastIndexOf(']');
        const alt = prefix + tail.slice(0, close);
        const text = tail.slice(close + 1);
        const expected =
          '<img src="' +
          url +
          '" alt="' +
          alt.replace('"', '&quot;') +
          '">' +
          text;
        for (const gap of [' ', '\r\n    ']) {
          const item = left + gap + tail;
          assert.equal(
            parse.scanInlineGroup(item, 0),
            item.lastIndexOf(']') + 1,
            item,
          );
          const folded = gap !== ' ';
          const source = (folded ? 'p.\r\n  ' : 'p ') + item;
          const tokens = lex(source);
          const expanded = parse.expandInline(tokens, {source});
          const finish = expanded.find((t) => t.type === 'end-ref-image').loc
            .start;
          assert.deepEqual(
            [finish.line, finish.column],
            folded ? [3, close + 5] : [1, item.lastIndexOf(']') + 3],
          );
          const [image, rest] = parse(tokens, {source}).nodes[0].block.nodes;
          assert.equal(image.name, name);
          assert.equal(image.block.nodes[0].val, alt);
          assert.equal(rest.val, text);
          assert.equal(
            pg.render(defs + source, {warnings: []}),
            '<p>' + expected + '</p>',
          );
          if (!folded)
            assert.equal(
              pg.render(defs + ':table\n  | ' + item + ' | next |', {
                warnings: [],
              }),
              '<table><tbody><tr><td>' +
                expected +
                '</td><td>next</td></tr></tbody></table>',
            );
        }
      }
    }
  }
});

test('each intervening group keeps only its own delimiters during image recovery', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /long\n  r /r\n';
  for (const [bad, good] of [
    ['!(pic ])(a A)', '!(pic ])(a b)'],
    ['@[r #(1bad hi])]', '@[r #(b hi])]'],
    ['#(i(a A) hi])', '#(i(a b) hi])'],
    ['!(pic)(title="*(hi])"', '!(pic)(title="*(hi])")'],
    ['@[r](a A t="@[s](d[y])")', '@[r](a b t="@[s](d[y])")'],
    ['![r](a A t="![s](d[y])")', '![r](a b t="![s](d[y])")'],
  ]) {
    assert.equal(independentExpression(bad), false);
    assert.equal(independentExpression(good), true);
    for (const [left, name, url, before] of [
      ['![r \\@[x]', 'r', '/r', '\\@[x] '],
      ['![k@[x]', 'k@[x]', '/long', ''],
    ]) {
      for (const between of ['', '*(x) ', '#(i x) *(y) ']) {
        const item = left + ' ' + between + bad;
        const end = item.lastIndexOf(']') + 1;
        const alt = before + between + bad.slice(0, bad.lastIndexOf(']'));
        const expected =
          '<img src="' +
          url +
          '" alt="' +
          alt.replace('"', '&quot;') +
          '">' +
          item.slice(end);
        const valid = left + ' ' + between + good;
        assert.equal(parse.scanInlineGroup(valid, 0), left.length, valid);
        assert.equal(parse.scanInlineGroup(item, 0), end, item);
        const expanded = parse.expandInline(lex('p ' + item));
        assert.equal(
          expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
          end + 2,
        );
        const image = paragraph(item).nodes[0];
        assert.equal(image.name, name);
        assert.equal(image.block.nodes[0].val, alt);
        const render = (source) => pg.render(defs + source, {warnings: []});
        assert.equal(
          render('p ' + valid),
          render('p ' + left).slice(0, -4) +
            ' ' +
            render('p ' + between + good).slice(3),
        );
        assert.equal(render('p ' + item), '<p>' + expected + '</p>');
        assert.equal(
          render('p.\r\n  ' + left + '\r\n    ' + between + bad),
          '<p>' + expected + '</p>',
        );
        assert.equal(
          render(':table\n  | ' + item + ' | next |'),
          '<table><tbody><tr><td>' +
            expected +
            '</td><td>next</td></tr></tbody></table>',
        );
      }
    }
  }
});

test('the chosen image label keeps delimiters protected during name lookup', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /full\n  r /r\n';
  const render = (source) => pg.render(defs + source, {warnings: []});
  for (const first of [
    '#(b hi])',
    '#(:text @[)',
    '*(hi])',
    '@[r](title="]")',
    '!(pic alt])',
    '#(i(title="]")) *(x)',
  ]) {
    for (const [prefix, url, alt] of [
      ['![k@[x]', '/full', ''],
      ['![r \\@[x]', '/r', '\\@[x] '],
    ]) {
      for (const suffix of [' after]', ' #(i(a A) hi])']) {
        const text = first + suffix;
        const body = prefix + ' ' + text;
        const close = body.lastIndexOf(']');
        const value = alt + text.slice(0, text.lastIndexOf(']'));
        const expected =
          '<img src="' +
          url +
          '" alt="' +
          value.replace(/"/g, '&quot;') +
          '">' +
          body.slice(close + 1);
        assert.equal(parse.scanInlineGroup(body, 0), close + 1, body);
        const expanded = parse.expandInline(lex('p ' + body));
        assert.equal(
          expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
          close + 3,
        );
        assert.equal(paragraph(body).nodes[0].block.nodes[0].val, value);
        assert.equal(render('p ' + body), '<p>' + expected + '</p>', body);
        assert.equal(
          render('p.\r\n  ' + prefix + '\r\n    ' + text),
          '<p>' + expected + '</p>',
          body,
        );
        assert.equal(
          render(':table\n  | ' + body + ' | next |'),
          '<table><tbody><tr><td>' +
            expected +
            '</td><td>next</td></tr></tbody></table>',
          body,
        );
      }
      for (const suffix of ['', ' #(i(a b) hi])']) {
        const rest = first + suffix;
        const body = prefix + ' ' + rest;
        assert.equal(parse.scanInlineGroup(body, 0), prefix.length, body);
        assert.equal(
          render('p ' + body),
          render('p ' + prefix).slice(0, -4) +
            ' ' +
            render('p ' + rest).slice(3),
          body,
        );
      }
    }
  }
  // A closer still inside the word belongs to the opaque name scanner.
  for (const name of ['doc@[a]s@[b]', 'doc@[a]s#(cat])', 'doc@[a]e@[b]end']) {
    const body = '![' + name + ' Label]';
    assert.equal(parse.scanInlineGroup(body, 0), body.length);
    assert.equal(paragraph(body).nodes[0].name, name);
  }
});

test('an accepted field does not decide the next bracketed proposal', () => {
  const defs = 'references\n  r /r\n';
  const left = '![r \\@[x]';
  const render = (content) => pg.render(defs + 'p ' + content);
  for (const field of ['(t=x)', '(lang=fr id=a)']) {
    for (const gap of [' ', ' *(hi) ']) {
      const pair = left + field + gap;
      const good = '@[r #(b hi])]';
      const bad = '@[r #(1bad hi])]';
      assert.equal(
        parse.scanInlineGroup(pair + good, 0),
        left.length + field.length,
      );
      assert.equal(
        render(pair + good),
        render(left + field).slice(0, -4) +
          ' ' +
          render(gap.slice(1) + good).slice(3),
      );
      const first = pair + bad;
      const text = '\\@[x]' + field + gap + bad.slice(0, -1);
      assert.equal(parse.scanInlineGroup(first, 0), first.length);
      assert.equal(render(first), '<p><img src="/r" alt="' + text + '"></p>');
    }
  }
});

test('a literal probe inside an expression cannot reject its own enclosing group', () => {
  const image = '![r \\@[x]';
  for (const child of ['*(ok])', '!(x ])', '@(url ])', '#(b hi])']) {
    for (const [head, code] of [
      ['#(i(a A))', 'PUGNEUM:DUPLICATE_ATTRIBUTE'],
      ['#(1bad)', 'PUGNEUM:INVALID_TAG_NAME'],
      ['#(i(a b))', null],
    ]) {
      const sibling =
        '#(b ' + image + ' ' + head + ' ' + image + ' ' + child + ' hi])';
      const item = image + ' ' + sibling;
      assert.equal(parse.scanInlineGroup(sibling, 0), sibling.length, sibling);
      assert.equal(parse.scanInlineGroup(item, 0), image.length, item);
      const source = 'p ' + item;
      const input = lex(source);
      if (code) {
        assert.throws(() => parse(input, {source}), {code});
        assert.throws(
          () => parse(parse.expandInline(input, {source}), {source}),
          {code},
        );
      } else {
        const expanded = parse.expandInline(input, {source});
        assert.deepEqual(parse(input, {source}), parse(expanded, {source}));
        assert.equal(paragraph(item).nodes.at(-1).name, 'b');
      }
    }
  }
});

test('earlier and later groups leave each candidate to its own parser', () => {
  const literal = '![r word ';
  for (const head of ['!(x)', '@[r]', '![r label]', '#(i', '#(b: :text']) {
    for (const fields of ['lang=fr', 'a A', 'alt=x', 'href=x']) {
      for (const example of ['hi]', '*(hi])', '@[s](d[y])']) {
        const open = head + '(' + fields + ' t="' + example + '"';
        const closed = open + (head.startsWith('#') ? '))' : ')');
        for (const candidate of [open, closed]) {
          // Compare with both unambiguous readings. The expression parser
          // determines validity and a plain image supplies the literal span.
          const accepted = independentExpression(candidate);
          const end = parse.scanInlineGroup(literal + candidate, 0);
          assert.ok(end > literal.length, candidate);
          for (const image of ['![r \\@[x]', '![k@[x]']) {
            for (const between of [' ', ' *(x) ', ' #(i ok) *(one) ']) {
              const start = image + between;
              const expected = accepted
                ? image.length
                : start.length + end - literal.length;
              for (const suffix of ['', ' #(i next])']) {
                const content = start + candidate + suffix;
                assert.equal(
                  parse.scanInlineGroup(content, 0),
                  expected,
                  content,
                );
                const tokens = parse.expandInline(lex('p ' + content));
                const close = tokens.find(
                  (token) => token.type === 'end-ref-image',
                );
                assert.equal(close.loc.start.column, expected + 2, content);
                assert.doesNotThrow(() => parse(tokens), content);
              }
            }
          }
        }
      }
    }
  }
});

test('a complete child of an unfinished proposal cannot escape its parent', () => {
  const literal = '![r word ';
  for (const nested of [
    '#(i(t="a]"))',
    '#(:text !(a b] hi]))',
    '*(hi])',
    '!(img alt])',
    '#(i(t="@[r](d[y])"))',
    '@(x ok])',
  ]) {
    for (const opening of ['#(b ', '*(open ', '!(unclosed ']) {
      const unfinished = opening + nested;
      const complete = unfinished + ')';
      assert.throws(() => paragraph(unfinished), {
        code: 'PUGNEUM:NO_END_BRACKET',
      });
      assert.doesNotThrow(() => paragraph(complete));
      const offset =
        parse.scanInlineGroup(literal + unfinished, 0) - literal.length;
      assert.ok(offset > 0, unfinished);
      for (const image of ['![r \\@[x]', '![k@[x]']) {
        for (const gap of [' ', ' *(x) ']) {
          for (const suffix of ['', ' #(b next])']) {
            for (const [trial, end] of [
              [unfinished, image.length + gap.length + offset],
              [complete, image.length],
            ]) {
              const input = image + gap + trial + suffix;
              assert.equal(parse.scanInlineGroup(input, 0), end, input);
              const tokens = parse.expandInline(lex('p ' + input));
              const close = tokens.find(
                (token) => token.type === 'end-ref-image',
              );
              assert.equal(close.loc.start.column, end + 2, input);
              assert.doesNotThrow(() => parse(tokens), input);
            }
          }
        }
      }
    }
  }
});

test('reclaiming a field bracket starts an independent continuation', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /full\n  r /r\n';
  const render = (body) =>
    pg.render(defs + 'p ' + body, {warnings: []}).slice(3, -4);
  for (const image of ['![r word ', '![k@[x] ', '![r \\@[x] ']) {
    for (const value of ['\\@[x]', '![r \\@[x] a]']) {
      for (const head of ['!("', '!(pic)(t="', '@[r](t="', '#(i(t="']) {
        const line = image + head + value + '"';
        const end = line.lastIndexOf(']') + 1;
        const expected = render(line);
        assert.equal(parse.scanInlineGroup(line, 0), end, line);
        const complete = line + (head.startsWith('#') ? '))' : ')');
        if (!image.includes('word'))
          assert.equal(
            parse.scanInlineGroup(complete, 0),
            image.length - 1,
            complete,
          );
        const next = '#(b ok])';
        const input = line + ' ' + next;
        assert.equal(parse.scanInlineGroup(input, 0), end, input);
        const tokens = lex('p ' + input);
        const expanded = parse.expandInline(tokens);
        assert.equal(
          expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
          end + 2,
        );
        assert.deepEqual(parse(tokens), parse(expanded));
        assert.equal(render(input), expected + ' <b>ok]</b>', input);
        assert.equal(
          pg.render(defs + 'p.\r\n  ' + line + '\r\n  ' + next, {warnings: []}),
          '<p>' + expected + '\n<b>ok]</b></p>',
        );
        assert.equal(
          pg.render(defs + ':table\n  | ' + line + ' | ' + next + ' |', {
            warnings: [],
          }),
          '<table><tbody><tr><td>' +
            expected +
            '</td><td><b>ok]</b></td></tr></tbody></table>',
        );
      }
    }
  }
});

test('balanced prose and escaped examples keep their own closing parentheses', () => {
  checkImageWrapperContinuations([
    '(ok)',
    '(a (b) c)',
    '\\@[)]',
    '\\![a )]',
    '*(ok)',
  ]);
});

test('two independent wrappers retain their own image decisions when joined', () => {
  checkImageWrapperContinuations([
    '*(![r \\@[x] !(pic ]))',
    '*(![k@[x] !(pic ]))',
    '#(b ![r \\@[x] !(pic ]))',
  ]);
});

function checkImageWrapperContinuations(rights) {
  const defs = 'references\n  k@[x /short\n  k@[x] /full\n  r /r\n';
  const render = (body) =>
    pg.render(defs + 'p ' + body, {warnings: []}).slice(3, -4);
  for (const [image, url] of [
    ['![k@[x]', '/full'],
    ['![r \\@[x]', '/r'],
  ]) {
    for (const [open, close] of [
      ['*(', ')'],
      ['#(b ', ')'],
      ['*(#(b ', '))'],
    ]) {
      const left = open + image + ' *(open]' + close;
      const html = render(left);
      assert.equal(parse.scanInlineGroup(left, 0), left.length, left);
      assert.ok(html.includes('src="' + url + '"'), left);
      for (const right of rights) {
        const input = left + ' ' + right;
        const other = render(right);
        if (lex.isInlineStart(right, 0))
          assert.equal(parse.scanInlineGroup(right, 0), right.length, right);
        assert.equal(parse.scanInlineGroup(input, 0), left.length, input);
        const tokens = lex('p ' + input);
        const expanded = parse.expandInline(tokens);
        assert.equal(
          expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
          left.lastIndexOf(']') + 3,
          input,
        );
        assert.deepEqual(parse(tokens), parse(expanded));
        checkNeighbors(defs, left, right, html, other, right.startsWith('\\'));
      }
    }
  }
}

test('a following wrapper owns even a plain formatting child', () => {
  const defs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  const html = '<img src="/r" alt="\\@[x">';
  const first = '*(' + image + '(d[y])';
  const before = '<strong><img src="/r" alt="\\@[x](d[y"></strong>';
  for (const open of ['*(', '#(b ']) {
    const second = open + image + ' *(ok]))';
    const after =
      open === '*('
        ? '<strong>' + html + ' <strong>ok]</strong></strong>'
        : '<b>' + html + ' <strong>ok]</strong></b>';
    assert.equal(pg.render(defs + 'p ' + second), '<p>' + after + '</p>');
    checkNeighbors(defs, first, second, before, after);
  }
});

test('a reclaimed field leaves the following wrapper and its image intact', () => {
  const defs = 'references\n  r /r\n';
  const first = '*(![r \\@[x] !(x)(a b t="@[s \\@[x]a]")';
  const before =
    '<strong><img src="/r" alt="\\@[x] !(x)(a b t=&quot;@[s \\@[x]a">"</strong>';
  assert.equal(pg.render(defs + 'p ' + first), '<p>' + before + '</p>');
  for (const child of [
    '!(pic ])',
    '*(ok])',
    '*(open]',
    '*(#(b hi)])',
    '*(open] \\@[)]',
  ]) {
    for (const second of [
      '*(![r \\@[x] ' + child + ')',
      '*(#(b ![r \\@[x] ' + child + '))',
    ]) {
      const after = pg.render(defs + 'p ' + second).slice(3, -4);
      checkNeighbors(defs, first, second, before, after);
    }
  }
  checkNeighbors(defs, first, '(k\\@[)])', before, '(k@[)])', true);
});

test('an escaped example nested in prose cannot lengthen an earlier image', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /full\n  r /r\n';
  for (const first of ['*(![k@[x] *(open])', '*(![r \\@[x] !(pic "x"))']) {
    const before = pg.render(defs + 'p ' + first, {warnings: []}).slice(3, -4);
    const second = '(k\\@[)])';
    checkNeighbors(defs, first, second, before, '(k@[)])', true);
  }
});

test('a disputed image leaves the surrounding prose its required closers', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /long\n  r /r\n';
  const render = (body) =>
    pg.render(defs + 'p ' + body, {warnings: []}).slice(3, -4);
  for (const field of [
    '#(i(a b t="@[s \\@[x]a]"',
    '#(i(a A t="@[s \\@[x]a]"))',
    '!("![r \\@[x] a]"',
    '@[r](a b t="@[s \\@[x]a]"',
    '!(x)(a b t="@[s \\@[x]a]"',
  ]) {
    for (const image of ['![r \\@[x] ', '![k@[x] ']) {
      const text = image + field;
      // After the image's own bracket, the first free parenthesis closes
      // the wrapper. Any extra parentheses remain ordinary following text.
      const extra = field.endsWith('))') ? '))' : '';
      const plain = render(text).replace(/\)+$/, '');
      const expected = text.lastIndexOf(']') + 1;
      assert.equal(parse.scanInlineGroup(text, 0), expected, text);
      for (const [open, close, html] of [
        ['*(', ')', '<strong>' + plain + '</strong>'],
        ['#(b ', ')', '<b>' + plain + '</b>'],
        ['*(*(', '))', '<strong><strong>' + plain + '</strong></strong>'],
        ['*(#(b ', '))', '<strong><b>' + plain + '</b></strong>'],
      ]) {
        const input = open + text + close;
        assert.equal(
          parse.scanInlineGroup(input, 0),
          input.length - extra.length,
          input,
        );
        const raw = lex('p ' + input);
        const expanded = parse.expandInline(raw);
        assert.equal(
          expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
          open.length + expected + 2,
          input,
        );
        assert.deepEqual(parse(raw), parse(expanded));
        assert.equal(render(input), html + extra, input);
        for (const next of [
          '*(ok)',
          '#(i hi])',
          '![r ok]',
          '*(#(i hi]) )',
          '@[r x](title="]")',
          '*(ok) *(hi)',
        ]) {
          const together = input + ' ' + next;
          assert.equal(
            parse.scanInlineGroup(together, 0),
            input.length - extra.length,
            together,
          );
          assert.equal(
            render(together),
            html + extra + ' ' + render(next),
            together,
          );
        }
        assert.equal(
          pg.render(defs + ':table\n  | ' + input + ' | next |', {
            warnings: [],
          }),
          '<table><tbody><tr><td>' +
            html +
            extra +
            '</td><td>next</td></tr></tbody></table>',
          input,
        );
      }
    }
  }
});

test('a rejected quoted resource gives its examples back to the image label', () => {
  const example = '![r \\@[x] a]';
  for (const sigil of ['!', '@', '?']) {
    const field = sigil + '("' + example + '"';
    for (const left of ['![r \\@[x] ', '![k@[x] ']) {
      assert.equal(
        parse.scanInlineGroup(left + field + ')', 0),
        left.length - 1,
      );
      for (const suffix of ['', ' #(b hi])']) {
        const input = left + field + suffix;
        const end = left.length + field.lastIndexOf(']') + 1;
        assert.equal(parse.scanInlineGroup(input, 0), end, input);
        const raw = lex('p ' + input);
        const tokens = parse.expandInline(raw);
        assert.equal(
          tokens.find((t) => t.type === 'end-ref-image').loc.start.column,
          end + 2,
        );
        assert.deepEqual(parse(tokens), parse(raw));
        assert.equal(
          paragraph(input).nodes[0].block.nodes[0].val.endsWith(
            field.slice(0, -2),
          ),
          true,
        );
        if (suffix) assert.equal(paragraph(input).nodes.at(-1).name, 'b');
      }
    }
  }
});

test('every proposed sibling keeps its attached fields in the same reading', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const image of ['![r \\@[x]', '![k@[x]']) {
    for (const group of ['@[r]', '![r]', '!(p)'])
      for (const attrs of ['d[y]', 't="]"']) {
        const field = group + '(' + attrs + ')';
        const left = '*(' + image + ' ' + field;
        const html = render(left);
        assert.equal(parse.scanInlineGroup(left, 0), left.length, left);
        assert.ok(html.includes(group), left);
        const nested = left + ')';
        assert.equal(
          render(nested),
          '<strong>' + render(image) + ' ' + render(field) + '</strong>',
          nested,
        );
        for (const opening of ['*(', '`(']) {
          const right = '*(![r \\@[x] ' + opening + 'ok]))';
          const other = render(right);
          assert.equal(parse.scanInlineGroup(right, 0), right.length, right);
          checkNeighbors(defs, left, right, html, other);
          checkNeighbors(defs, right, left, other, html);
          checkNeighbors(defs, nested, right, render(nested), other);
        }
      }
  }
});

test('a common parent keeps complete children in both orders', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  // If the left child can lend its last ')' and the right can use another,
  // the source already consists of two independently complete wrappers.
  // Only the other combinations need a shared parent.
  const children = new Map();
  for (const image of ['![r \\@[x]', '![k@[x]'])
    for (const suffix of [
      '*(ok]',
      '*(ok])',
      '#(i x])',
      '!(p ])',
      '@[r](d[y]',
    ]) {
      const child = '*(' + image + ' ' + suffix + ')';
      assert.equal(parse.scanInlineGroup(child, 0), child.length, child);
      children.set(child, {html: render(child), closed: suffix.endsWith(')')});
    }
  for (const [left, first] of children)
    for (const [right, second] of children) {
      const pair = left + ' ' + right;
      const source = '*(' + pair + ')';
      assert.equal(parse.scanInlineGroup(pair, 0), left.length, pair);
      if (first.closed && !second.closed) {
        const a = '*(' + left;
        const b = right + ')';
        assert.equal(parse.scanInlineGroup(a, 0), a.length, a);
        assert.equal(parse.scanInlineGroup(b, 0), b.length, b);
        assert.equal(parse.scanInlineGroup(source, 0), a.length, source);
        assert.equal(render(source), render(a) + ' ' + render(b), source);
        continue;
      }
      assert.equal(parse.scanInlineGroup(source, 0), source.length, source);
      assert.equal(
        render(source),
        '<strong>' + first.html + ' ' + second.html + '</strong>',
        source,
      );
    }
});

test('independent image wrappers keep their common parent open', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (value) => pg.render(defs + value, {warnings: []});
  const para = (value) => render('p ' + value).slice(3, -4);
  const cases = ['*(![r \\@[x] *(ok])', '*(![k@[x] *(ok])'];
  for (const left of cases)
    for (const right of cases) {
      const pair = left + ' ' + right;
      const both = para(left) + ' ' + para(right);
      assert.equal(para(pair), both);
      for (const [open, close, start, end] of [
        ['*(', ')', '<strong>', '</strong>'],
        ['#(b ', ')', '<b>', '</b>'],
        ['*(#(b ', '))', '<strong><b>', '</b></strong>'],
      ]) {
        for (const extra of ['', ')']) {
          const source = open + pair + extra + close;
          const expected = start + para(left) + ' ' + para(right + extra) + end;
          assert.equal(parse.scanInlineGroup(source, 0), source.length, source);
          const raw = lex('p ' + source);
          const expanded = parse.expandInline(raw);
          assert.deepEqual(parse(raw), parse(expanded));
          assert.deepEqual(
            expanded
              .filter((t) => t.type === 'end-ref-image')
              .map((t) => t.loc.start.column),
            [
              3 + open.length + left.lastIndexOf(']'),
              3 +
                open.length +
                left.length +
                1 +
                (extra ? right.indexOf(']') : right.lastIndexOf(']')),
            ],
            source,
          );
          assert.equal(para(source), expected, source);
          assert.equal(
            render(
              'p.\r\n  ' + open + left + '\r\n    ' + right + extra + close,
            ),
            '<p>' + expected + '</p>',
            source,
          );
          assert.equal(
            render(':table\n  | ' + source + ' | next |'),
            '<table><tbody><tr><td>' +
              expected +
              '</td><td>next</td></tr></tbody></table>',
            source,
          );
        }
      }
    }
});

test('an escape in a rejected field keeps its origin through reference labels', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (body) =>
    pg.render(defs + 'p ' + body, {warnings: []}).slice(3, -4);
  for (const wrap of [
    (s) => '@[r ' + s + ']',
    (s) => '@[r *(' + s + ')]',
    (s) => '@[r @[r ' + s + ']]',
    (s) => '@[r @[r @[r ' + s + ']]]',
  ]) {
    const bad = wrap('#(i(a A t="\\@[x]"))');
    const good = wrap('#(i(a b t="\\@[x]"))');
    const control = '![r word ' + bad;
    assert.equal(parse.scanInlineGroup(control, 0), control.length, control);
    for (const [first, prefix, url] of [
      ['![r \\@[x]', '\\@[x] ', '/r'],
      ['![k@[x]', '', '/full'],
    ]) {
      const before = first + ' ' + bad;
      const expected = render(control)
        .replace('word ', () => prefix)
        .replace('/r', url);
      assert.equal(parse.scanInlineGroup(before, 0), before.length, before);
      assert.equal(render(before), expected, before);
      const raw = lex('p ' + before);
      assert.deepEqual(parse(raw), parse(parse.expandInline(raw)));
      checkNeighbors(defs, before, '#(b ok])', expected, '<b>ok]</b>');
      checkNeighbors(defs, first, good, render(first), render(good));
    }
  }
});

test('every escape retains its field until the literal label closes', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (body) =>
    pg.render(defs + 'p ' + body, {warnings: []}).slice(3, -4);
  for (const fields of [
    't="\\@[x]\\@[y]"',
    't="\\@[x] #(i(a A)) \\@[y]"',
    't="\\@[x] !(p) \\@[y]"',
    't="\\@[x] \\@[y] \\@[z]"',
    't="\\@[x]" u="\\@[y]"',
    't="\\![x] \\@[y]"',
  ])
    for (const depth of [1, 2, 3]) {
      const withFields = (pair) =>
        '@[r '.repeat(depth) +
        '#(i(' +
        pair +
        ' ' +
        fields +
        '))' +
        ']'.repeat(depth);
      const bad = withFields('a A');
      const literal = '![r word ' + bad;
      assert.equal(parse.scanInlineGroup(literal, 0), literal.length, literal);
      for (const [first, prefix, url] of [
        ['![r \\@[x]', '\\@[x] ', '/r'],
        ['![k@[x]', '', '/full'],
      ]) {
        const input = first + ' ' + bad;
        const expected = render(literal)
          .replace('word ', () => prefix)
          .replace('/r', url);
        assert.equal(parse.scanInlineGroup(input, 0), input.length, input);
        assert.equal(render(input), expected, input);
        const raw = lex('p ' + input);
        assert.deepEqual(parse(raw), parse(parse.expandInline(raw)));
        checkNeighbors(defs, input, '#(b ok])', expected, '<b>ok]</b>');
        const good = withFields('a b');
        checkNeighbors(defs, first, good, render(first), render(good));
      }
    }
});

test('a failed owner keeps images in colon children and visible inline fields', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  for (const [attrs, code, offset] of [
    ['a A t="]"', 'PUGNEUM:DUPLICATE_ATTRIBUTE', 2],
    ['a="]"b', 'PUGNEUM:MALFORMED_ATTRIBUTE', 5],
  ])
    for (const first of ['![r \\@[x]', '![k@[x]'])
      for (const [parent, body] of [
        ['i', ': img(src=p)'],
        ['i', ': em: img(src=p)'],
        ['em: i', ': .nested: IMG(src=p)'],
        ['i', ' ?(!(p) title)'],
        ['i', ' ?("!(p)" title)'],
        ['i', ' ?(#(img) title)'],
        ['i', ' ?(![r] title)'],
        ['i', ' ?("*(#(img))" title)'],
        ['i', ': em ?(!(p) title)'],
      ]) {
        const group = '#(' + parent + '(' + attrs + ')' + body + ')';
        const legal = '#(' + parent + '(a b t="]")' + body + ')';
        const input = first + ' ' + group;
        assert.ok(
          /<img\b/i.test(pg.render(defs + 'p ' + legal, {warnings: []})),
          legal,
        );
        assert.throws(() => paragraph(group), {code}, group);
        assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
        const raw = lex('p ' + input);
        const expected = {
          code,
          line: 1,
          column: 3 + input.indexOf(attrs) + offset,
        };
        assert.throws(() => parse(raw), expected, input);
        assert.throws(() => parse(parse.expandInline(raw)), expected, input);
        for (const source of [
          'p ' + input,
          'p.\r\n  ' + input,
          ':table\n  | ' + input + ' | next |',
        ])
          assert.throws(
            () => pg.render(defs + source, {warnings: []}),
            {code},
            input,
          );
      }
});

test('a rejected tag distinguishes descendants from literal and unrelated images', () => {
  for (const body of [
    'img(a A t="]")',
    'i(t="]"): img(a A)',
    'i(t="]"): img(a="x"b)',
    'i(t="]"): img: b(a A)',
    'i(a A t="]"): b img',
    'i(a A t="]"): :text !(p)',
    'i(a A t="]") ?(term !(p))',
    'i(a A t="]") ?(\\!(p) title)',
    'i(a A t="]") @(!(p))',
    'i(a A t="]") `(!(p))',
  ]) {
    const first = '![r \\@[x]';
    const input = first + ' #(' + body + ')';
    assert.equal(
      parse.scanInlineGroup(input, 0),
      input.indexOf('"]') + 2,
      input,
    );
    const raw = lex('p ' + input);
    assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), input);
  }
});

test('an image in a text expression cannot commit an unrelated error', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  for (const first of ['![r \\@[x]', '![k@[x]'])
    for (const sibling of [
      '!(p)',
      '#(| !(p))',
      '#(b: | !(p))',
      '#(em: b: | !(p))',
      '#(| ?(!(p) title))',
    ]) {
      const input = first + ' *(#(i(a A t="]")) ' + sibling + ')';
      assert.ok(
        pg.render(defs + 'p ' + sibling, {warnings: []}).includes('<img'),
        sibling,
      );
      assert.equal(
        parse.scanInlineGroup(input, 0),
        input.indexOf('"]') + 2,
        input,
      );
      const raw = lex('p ' + input);
      assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), input);
      assert.equal(paragraph(input).nodes[0].type, 'ReferenceImage');
    }
});

test('an invalid head cannot move the trial cursor onto another child', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  for (const first of ['![r \\@[x]', '![k@[x]'])
    for (const gap of [' ', '    ', ' x '])
      for (const attr of [
        'clas',
        'class',
        'class' + 'x'.repeat(gap.length - 1),
      ]) {
        const body = '*(ok)' + gap + '!("pic")';
        const start = '#(i(a="]"';
        const tag = start + attr + ') ' + body + ')';
        const input = first + ' ' + tag;
        const fixed = start + ' ' + attr + ') ' + body + ')';
        assert.match(
          pg.render(defs + 'p ' + first + ' ' + fixed, {warnings: []}),
          /<strong>ok<\/strong>.*<img src="pic"/,
        );
        assert.throws(() => paragraph(tag), {
          code: 'PUGNEUM:MALFORMED_ATTRIBUTE',
        });
        assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
        const raw = lex('p ' + input);
        const error = {
          code: 'PUGNEUM:MALFORMED_ATTRIBUTE',
          line: 1,
          column: 3 + input.indexOf(attr),
        };
        assert.throws(() => parse(raw), error, input);
        assert.throws(() => parse(parse.expandInline(raw)), error, input);
        const folded = input.replace(' *(ok)', '\r\n  *(ok)');
        for (const source of [
          'p.\r\n  ' + folded,
          ':table\n  | ' + input + ' | next |',
        ])
          assert.throws(
            () => pg.render(defs + source, {warnings: []}),
            {code: error.code},
            source,
          );
        const unrelated = input.replace('!("pic")', '*(label)');
        assert.equal(
          parse.scanInlineGroup(unrelated, 0),
          unrelated.indexOf('"]') + 2,
          unrelated,
        );
      }
});

test('a failed inline sibling cannot erase a live image from its owning tag', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  for (const first of ['![r \\@[x]', '![k@[x]'])
    for (const wrap of [
      '%',
      '#(b %)',
      '?("%" t)',
      '*(%)',
      '@(url %)',
      '@[r %]',
      '#(b ?("*(%)" t))',
    ])
      for (const failure of ['@()', '#{}'])
        for (const imageFirst of [true, false]) {
          const child = (image) =>
            wrap.replace(
              '%',
              imageFirst ? image + ' ' + failure : failure + ' ' + image,
            );
          const group = (image) => '#(i(a="x"b) ' + child(image) + ' ])';
          const input = first + ' ' + group('!(p)');
          assert.throws(
            () => paragraph(group('!(p)')),
            {code: 'PUGNEUM:MALFORMED_ATTRIBUTE'},
            input,
          );
          assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
          const raw = lex('p ' + input);
          const error = {
            code: 'PUGNEUM:MALFORMED_ATTRIBUTE',
            line: 1,
            column: 3 + input.indexOf('"b') + 1,
          };
          assert.throws(() => parse(raw), error, input);
          assert.throws(() => parse(parse.expandInline(raw)), error, input);
          for (const source of [
            'p.\r\n  ' + input.replace('b) ', 'b)\r\n    '),
            ':table\n  | ' + input + ' | next |',
          ])
            assert.throws(
              () => pg.render(defs + source, {warnings: []}),
              {code: error.code},
              source,
            );
          for (const text of ['\\!(p)', '?(term !(p))', '@(url)']) {
            const plain = first + ' ' + group(text);
            assert.ok(parse.scanInlineGroup(plain, 0) > first.length, plain);
          }
        }
});

test('recovering a nested bracket does not activate syntax inside a rejected field', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (body) =>
    pg.render(defs + 'p ' + body, {warnings: []}).slice(3, -4);
  for (const group of [
    '#(b(a A) !(p))',
    '#(b(a A): img(src=p))',
    '#(b(a A) ?(!(p) title))',
  ])
    for (const depth of [1, 2, 4]) {
      const wrapper = '@[r '.repeat(depth);
      const closers = ']'.repeat(depth);
      const quoted = wrapper + '#(i(a A t="\\@[x] ' + group + '"))' + closers;
      const control = render('![r word ' + quoted);
      for (const [lead, prefix, url] of [
        ['![r \\@[x]', '\\@[x] ', '/r'],
        ['![k@[x]', '', '/full'],
      ]) {
        const input = lead + ' ' + quoted;
        const expected = control
          .replace('word ', () => prefix)
          .replace('/r', url);
        assert.equal(parse.scanInlineGroup(input, 0), input.length, input);
        assert.equal(render(input), expected, input);
        const raw = lex('p ' + input);
        assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), input);
        checkNeighbors(defs, input, '#(b ok])', expected, '<b>ok]</b>');
        assert.throws(() => paragraph(lead + ' ' + wrapper + group + closers), {
          code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
        });
      }
    }
});

test('a paired example in following prose cannot close an opaque image key', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (body) =>
    pg.render(defs + 'p ' + body, {warnings: []}).slice(3, -4);
  for (const first of ['![r word', '![r \\@[x]', '![k@[x]'])
    for (const group of ['*(ok)', '#(b ok)', '!(pic)'])
      for (const pair of ['\\@[y]', '\\![z]']) {
        const label = first + ' #(i(a A t="\\@[x]"))';
        const next = group + ' ' + pair;
        const end = label.lastIndexOf(']') + 1;
        const input = label + ' ' + next;
        const raw = lex('p ' + input);
        assert.equal(parse.scanInlineGroup(input, 0), end, input);
        assert.equal(render(input), render(label) + ' ' + render(next), input);
        const expanded = parse.expandInline(raw);
        assert.equal(
          expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
          end + 2,
        );
        assert.deepEqual(parse(raw), parse(expanded), input);
        assert.equal(
          pg.render(defs + 'p.\r\n  ' + label + '\r\n  ' + next, {
            warnings: [],
          }),
          '<p>' + render(label) + '\n' + render(next) + '</p>',
        );
        const table = pg.render(
          defs + ':table\n  | ' + label + ' | ' + next + ' |',
          {warnings: []},
        );
        assert.equal(
          table,
          '<table><tbody><tr><td>' +
            render(label) +
            '</td><td>' +
            render(next) +
            '</td></tr></tbody></table>',
          input,
        );
        const extra = input + ' after]';
        assert.equal(parse.scanInlineGroup(extra, 0), extra.length, extra);
      }
});

test('a shared wrapper keeps the delimiters of a complete nested child', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const html = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const first of ['![k@[x]', '![r \\@[x]'])
    for (const nested of [
      '*((x]))',
      '*(((x])))',
      '#(b (x]))',
      '*(#(b x]))',
      '`((x]))',
    ]) {
      const left = '*(' + first + ' ' + nested + ')';
      for (const second of ['![r \\@[x]', '![k@[x]']) {
        const right = '*(' + second + ' *(y])';
        const pair = left + ' ' + right;
        const body = '*(' + pair + ')';
        const expected = html(left) + ' ' + html(right);
        assert.equal(html(pair), expected, pair);
        assert.ok(
          parse.scanInlineGroup('*(' + left, 0) < left.length + 2,
          left,
        );
        assert.equal(parse.scanInlineGroup(body, 0), body.length, body);
        const tokens = lex('p ' + body);
        const expanded = parse.expandInline(tokens);
        assert.deepEqual(parse(tokens), parse(expanded));
        assert.deepEqual(
          expanded
            .filter((t) => t.type === 'end-ref-image')
            .map((t) => t.loc.start.column),
          [5 + left.indexOf(']'), 3 + body.lastIndexOf(']')],
          body,
        );
        const strong = '<strong>' + expected + '</strong>';
        assert.equal(html(body), strong, body);
        assert.equal(
          pg.render(defs + 'p.\r\n  *(' + left + '\r\n  ' + right + ')', {
            warnings: [],
          }),
          '<p>' + strong + '</p>',
        );
        assert.equal(
          pg.render(defs + ':table\n  | ' + body + ' | next |', {warnings: []}),
          '<table><tbody><tr><td>' +
            strong +
            '</td><td>next</td></tr></tbody></table>',
        );
      }
    }
});

test('complete and unfinished siblings recover locally in either order', () => {
  const defs = 'references\n  r /r\n';
  const image = '![r \\@[x]';
  const titled = image + '(title="]") ' + image;
  const groups = [
    '*(*(' + image + ' *(((x])))) *(' + image + ' *(y]))',
    '*(*(' + titled + ' `(a]) end)',
    '*(' + titled + ' `(a] end)',
    '*(' + image + ' `(a]) ' + image + ' *(hi])',
  ];
  const render = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  const controls = groups.map((s) => {
    assert.equal(parse.scanInlineGroup(s, 0), s.length, s);
    return [s, render(s)];
  });
  for (const [first, left] of controls) {
    for (const [second, right] of controls) {
      const joined = first + second;
      assert.equal(parse.scanInlineGroup(joined, 0), first.length, joined);
      assert.equal(render(joined), left + right, joined);
      checkNeighbors(defs, first, second, left, right);
    }
  }
});

test('the active abbreviation term owns its child resource delimiters', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const ch of ['(', ')']) {
    for (const word of [
      '!("p' + ch + '")',
      '!(p)(title="' + ch + '")',
      '#(img(src="p' + ch + '"))',
      '*(!("p' + ch + '"))',
    ]) {
      const expected = '<abbr title="title">' + render(word) + '</abbr>';
      for (const term of [word, "'" + word + "'"]) {
        const item = '?(' + term + ' title)';
        assert.equal(parse.scanInlineGroup(item, 0), item.length, item);
        checkNeighbors(defs, item, '#(b ok)', expected, '<b>ok</b>');
        assert.equal(
          pg.render(defs + 'p.\r\n  ?(' + term + '\r\n    title)', {
            warnings: [],
          }),
          '<p>' + expected + '</p>',
        );
        const tokens = lex('p ' + item);
        assert.deepEqual(parse(tokens), parse(parse.expandInline(tokens)));
        for (const first of ['![r \\@[x]', '![k@[x]']) {
          const body = first + ' #(i(a="]"b) ' + item + ')';
          assert.equal(parse.scanInlineGroup(body, 0), first.length, body);
          assert.throws(
            () => paragraph(body),
            {code: 'PUGNEUM:MALFORMED_ATTRIBUTE'},
            body,
          );
        }
      }
    }
  }
  assert.equal(render('?(term !(p))'), '<abbr title="!(p)">term</abbr>');
});

test('all reference and wrapper trials keep a child tag diagnostic', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const failed = '#(i(a A) !(p))';
  for (const group of [
    '@[r ' + failed + ']',
    '@[r *(' + failed + ')]',
    '*(@[r ' + failed + '])',
    '@(/url ' + failed + ')',
    failed,
  ]) {
    for (const first of ['![r \\@[x]', '![k@[x]']) {
      const input = first + ' ' + group;
      assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
      const tokens = lex('p ' + input);
      for (const stream of [tokens, parse.expandInline(tokens)]) {
        assert.throws(
          () => parse(stream),
          {
            code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
            line: 1,
            column: input.indexOf('A') + 3,
          },
          input,
        );
      }
      for (const source of [
        'p ' + input,
        'p.\r\n  ' + input,
        ':table\n  | ' + input + ' | next |',
      ])
        assert.throws(
          () => pg.render(defs + source, {warnings: []}),
          {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'},
          input,
        );
    }
  }
});

test('a malformed tag with an image keeps both lexical and syntax errors', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  for (const [attrs, code] of [
    ['a="]"b', 'PUGNEUM:MALFORMED_ATTRIBUTE'],
    ['t="]" =', 'PUGNEUM:EMPTY_ATTRIBUTE_NAME'],
    ['t="]" a A', 'PUGNEUM:DUPLICATE_ATTRIBUTE'],
  ]) {
    for (const first of ['![r \\@[x]', '![k@[x]']) {
      const head = '#(i(' + attrs + ')';
      for (const image of [
        '!(p)',
        '![r x]',
        '#(img(src="p"))',
        '*(#(img(src="p")))',
      ]) {
        for (const trial of [
          head + ' ' + image + ')',
          '*(' + head + ' ' + image + '))',
          '@[r ' + head + ' !(p))]',
        ]) {
          assert.throws(() => paragraph(trial), {code}, trial);
          const input = first + ' ' + trial;
          assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
          const raw = lex('p ' + input);
          assert.throws(() => parse(raw), {code}, input);
          assert.throws(() => parse(parse.expandInline(raw)), {code}, input);
          for (const source of [
            'p.\r\n  ' + input,
            ':table\n  | ' + input + ' | next |',
          ])
            assert.throws(
              () => pg.render(defs + source, {warnings: []}),
              {code},
              input,
            );
        }
        // Moving the image outside the failing tag changes its ownership.
        const beside = first + ' *(' + head + ') ' + image + ')';
        assert.equal(
          parse.scanInlineGroup(beside, 0),
          beside.indexOf('"]') + 2,
          beside,
        );
        assert.equal(paragraph(beside).nodes[0].type, 'ReferenceImage');
      }
    }
  }
  for (const first of ['![r \\@[x]', '![k@[x]']) {
    const tail = '#(i(a="x"b) !(p ]))';
    assert.equal(parse.scanInlineGroup(first + ' ' + tail, 0), first.length);
    assert.throws(() => paragraph(first + ' ' + tail), {
      code: 'PUGNEUM:MALFORMED_ATTRIBUTE',
    });
  }
});

test('a real image preserves a malformed tag error even after quoted examples', () => {
  const example = '![r \\@[x] a]';
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  for (const first of ['![r \\@[x]', '![k@[x]']) {
    for (const quoted of ['', ' t="]"', ' t="' + example + '"']) {
      const head = first + ' #(i(a A' + quoted + ')';
      // Quoted, escaped and literal examples are data. None of these
      // by themselves can make the tag own an image child.
      if (quoted) {
        for (const text of ['', ' \\' + example, ' #(:text ' + example + ')']) {
          const input = head + text + ')';
          assert.ok(parse.scanInlineGroup(input, 0) > first.length, input);
          const raw = lex('p ' + input);
          assert.deepEqual(parse(raw), parse(parse.expandInline(raw)));
        }
      }
      for (const child of [
        example,
        '![r \\@[x] ]',
        '*(' + example + ')',
        '!(pic ])',
      ]) {
        const input = head + ' ' + child + ')';
        assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
        const raw = lex('p ' + input);
        const expanded = parse.expandInline(raw);
        for (const tokens of [raw, expanded])
          assert.throws(
            () => parse(tokens),
            {
              code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
              line: 1,
              column: input.indexOf('A') + 3,
            },
            input,
          );
        for (const source of [
          'p.\r\n  ' + input,
          ':table\n  | ' + input + ' | next |',
        ])
          assert.throws(
            () => pg.render(defs + source, {warnings: []}),
            {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'},
            input,
          );
      }
    }
  }
});

test('only images in the malformed tag count as its children', () => {
  for (const first of ['![r \\@[x]', '![k@[x]']) {
    const head = '#(i(a A t="]")';
    for (const image of ['![r \\@[x] a]', '#(img(src="a"))']) {
      const inside = first + ' *(' + head + ' ' + image + '))';
      const outside = first + ' *(' + head + ') ' + image + ')';
      assert.equal(parse.scanInlineGroup(inside, 0), first.length, inside);
      assert.throws(() => paragraph(inside), {
        code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
      });
      assert.equal(
        parse.scanInlineGroup(outside, 0),
        outside.indexOf('"]') + 2,
        outside,
      );
      assert.equal(paragraph(outside).nodes[0].type, 'ReferenceImage');
    }
  }
});

test('a malformed tag keeps its diagnostic when its child is a real image', () => {
  for (const left of ['![r \\@[x]', '![k@[x]']) {
    for (const nested of ['![r \\@[x] ]', '![r \\@[x] a]']) {
      const input = left + ' #(i(a A) ' + nested + ')';
      assert.equal(parse.scanInlineGroup(input, 0), left.length, input);
      const tokens = lex('p ' + input);
      const expanded = parse.expandInline(tokens);
      for (const stream of [tokens, expanded]) {
        assert.throws(
          () => parse(stream),
          {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'},
          input,
        );
      }
    }
  }
});

test('rejected groups retain the lexical fields of their descendants', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /long\n';
  const example = '![r \\@[x] a]';
  const render = (source) => pg.render(defs + source, {warnings: []});
  for (const wrap of [
    (s) => '*(' + s + ')',
    (s) => '#(b *(@(/url ' + s + ')))',
  ]) {
    for (const head of [
      (pair) => '#(i(' + pair + ' t="' + example + '"))',
      (pair) => '!(x)(' + pair + ' t="' + example + '")',
      (pair) => '@[r](' + pair + ' t="' + example + '")',
      (pair) => '![r alt](' + pair + ' t="' + example + '")',
      (pair) => '!("' + example + '")(' + pair + ')',
    ]) {
      const accepted = wrap(head('a b'));
      const rejected = wrap(head('a A'));
      const open = accepted.slice(0, -1);
      assert.throws(() => paragraph(rejected), {
        code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
      });
      assert.throws(() => paragraph(open), {code: 'PUGNEUM:NO_END_BRACKET'});
      for (const image of ['![r \\@[x]', '![k@[x]']) {
        assert.equal(
          parse.scanInlineGroup(image + ' ' + accepted, 0),
          image.length,
          accepted,
        );
        for (const trial of [rejected, open]) {
          const control = '![r word ' + trial;
          const input = image + ' ' + trial;
          const end = image.length + 1 + parse.scanInlineGroup(control, 0) - 9;
          assert.equal(end, input.lastIndexOf(']') + 1, control);
          assert.equal(parse.scanInlineGroup(input, 0), end, input);
          const raw = lex('p ' + input);
          const expanded = parse.expandInline(raw);
          assert.equal(
            expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
            end + 2,
          );
          assert.deepEqual(parse(raw), parse(expanded));
          const alt = paragraph(input).nodes[0].block.nodes[0].val;
          assert.equal(
            alt,
            (image === '![k@[x]' ? '' : '\\@[x] ') +
              trial.slice(0, trial.lastIndexOf(']')),
            input,
          );
          const html = render('p ' + input).slice(3, -4);
          assert.equal(render('p.\r\n  ' + input), '<p>' + html + '</p>');
          assert.equal(
            render(':table\n  | ' + input + ' | next |'),
            '<table><tbody><tr><td>' +
              html +
              '</td><td>next</td></tr></tbody></table>',
          );
        }
        const active = image + ' ' + wrap('#(i(a A) ' + example + ')');
        assert.equal(parse.scanInlineGroup(active, 0), image.length, active);
        assert.throws(
          () => paragraph(active),
          {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'},
          active,
        );
      }
    }
  }
});

test('escaped examples in rejected fields retain plain image grammar', () => {
  const literal = '![r word ';
  const defs = 'references\n  k@[x /short\n  k@[x] /long\n  r /r\n';
  for (const example of [
    '@[s \\@[x]a]',
    '![r \\@[x] ]',
    '![r \\@[x] a](d[y])',
    '@[s ![r \\@[x] ] s]',
  ]) {
    for (const [head, end] of [
      ['#(i', '))'],
      ['!(x)', ')'],
      ['@[r]', ')'],
      ['![r label]', ')'],
    ]) {
      const good = head + '(a b t="' + example + '"' + end;
      const bad = head + '(a A t="' + example + '"' + end;
      const open = head + '(a b t="' + example + '"';
      assert.throws(() => paragraph(bad), {
        code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
      });
      assert.throws(() => paragraph(open), {code: 'PUGNEUM:NO_END_BRACKET'});
      for (const left of ['![r \\@[x] ', '![k@[x] ']) {
        assert.equal(
          parse.scanInlineGroup(left + good, 0),
          left.length - 1,
          good,
        );
        for (const trial of [open, bad]) {
          for (const suffix of ['', ' #(b next])']) {
            const body = trial + suffix;
            const plain = literal + body;
            const control = parse.scanInlineGroup(plain, 0);
            assert.ok(control > literal.length, plain);
            const input = left + body;
            const expected = left.length + control - literal.length;
            assert.equal(parse.scanInlineGroup(input, 0), expected, input);
            const raw = lex('p ' + input);
            const tokens = parse.expandInline(raw);
            const close = tokens.find((t) => t.type === 'end-ref-image');
            const ref = paragraph(plain).nodes[0];
            const image = parse(tokens).nodes[0].block.nodes[0];
            assert.deepEqual(parse(raw), parse(tokens));
            assert.equal(
              close.loc.start.column,
              left.length + ref.block.nodes[0].val.length - 5 + 3,
              input,
            );
            const alt =
              (left.startsWith('![r') ? '\\@[x] ' : '') +
              ref.block.nodes[0].val.slice(5);
            assert.equal(image.block.nodes[0].val, alt, input);
            const render = (source) => pg.render(defs + source, {warnings: []});
            const html = render('p ' + input).slice(3, -4);
            assert.equal(render('p.\r\n  ' + input), '<p>' + html + '</p>');
            assert.equal(
              render(':table\n  | ' + input + ' | next |'),
              '<table><tbody><tr><td>' +
                html +
                '</td><td>next</td></tr></tbody></table>',
              input,
            );
          }
        }
      }
    }
  }
});

test('a rejected expression cannot promote its quoted data to a sibling', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /long\n';
  for (const [candidate, alt, rest] of [
    ['#(i(a A title="*(hi])"))', '#(i(a A title=&quot;*(hi', ')"))'],
    ['#(i(a A title="hi]"))', '#(i(a A title=&quot;hi', '"))'],
    ['!(pic)(a A title="*(hi])")', '!(pic)(a A title=&quot;*(hi', ')")'],
  ]) {
    assert.throws(() => paragraph(candidate), {
      code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
    });
    for (const suffix of ['', ' #(b next])']) {
      const good = candidate.replace('a A', 'a b');
      const item = '![k@[x] ' + candidate + suffix;
      const after = suffix ? ' <b>next]</b>' : '';
      const expected = '<img src="/long" alt="' + alt + '">' + rest + after;
      assert.equal(
        parse.scanInlineGroup(item, 0),
        item.indexOf(']', 7) + 1,
        item,
      );
      assert.equal(
        pg.render(defs + 'p ' + item, {warnings: []}),
        '<p>' + expected + '</p>',
      );
      assert.equal(
        pg.render(defs + ':table\n  | ' + item + ' | next |', {warnings: []}),
        '<table><tbody><tr><td>' +
          expected +
          '</td><td>next</td></tr></tbody></table>',
      );
      assert.equal(
        pg.render(defs + 'p ![k@[x] ' + good + suffix, {warnings: []}),
        '<p><img src="/short" alt=""> ' +
          pg.render('p ' + good).slice(3, -4) +
          after +
          '</p>',
      );
    }
  }
});

test('a bracketed candidate must accept its active label before owning its brackets', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /long\n  r /r\n';
  for (const [bad, valid, code] of [
    ['1bad', 'b', 'INVALID_TAG_NAME'],
    ['i(a A)', 'i(a b)', 'DUPLICATE_ATTRIBUTE'],
  ]) {
    const sibling = '@[r #(' + bad + ' hi])]';
    const good = '@[r #(' + valid + ' hi])]';
    assert.throws(() => paragraph(sibling), {code: 'PUGNEUM:' + code});
    const right = pg.render(defs + 'p ' + good, {warnings: []}).slice(3, -4);
    for (const [image, src, prefix] of [
      ['![k@[x]', '/long', ''],
      ['![r \\@[x]', '/r', '\\@[x] '],
    ]) {
      const first = pg.render(defs + 'p ' + image, {warnings: []}).slice(3, -4);
      const line = image + ' ' + sibling;
      assert.equal(parse.scanInlineGroup(line, 0), line.length, line);
      assert.equal(parse.scanInlineGroup(image + ' ' + good, 0), image.length);
      const result =
        '<img src="' + src + '" alt="' + prefix + sibling.slice(0, -1) + '">';
      for (const head of ['p ', 'p.\r\n  ']) {
        assert.equal(
          pg.render(defs + head + line, {warnings: []}),
          '<p>' + result + '</p>',
        );
        assert.equal(
          pg.render(defs + head + image + ' ' + good, {warnings: []}),
          '<p>' + first + ' ' + right + '</p>',
        );
      }
      assert.equal(
        pg.render(defs + ':table\n  | ' + line + ' | next |', {warnings: []}),
        '<table><tbody><tr><td>' +
          result +
          '</td><td>next</td></tr></tbody></table>',
      );
    }
  }
});

test('rejected reference fields remain data through literal image recovery', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /long\n  r /r\n';
  for (const [prefix, url, before] of [
    ['![k@[x] ', '/long', ''],
    ['![r \\@[x] ', '/r', '\\@[x] '],
  ]) {
    const previous = pg
      .render(defs + 'p ' + prefix.trim(), {warnings: []})
      .slice(3, -4);
    for (const head of ['@[r]', '![r]', '![r x]']) {
      for (const data of ['*(hi])', '#(b hi])', 'hi]']) {
        const trial = head + '(a A title="' + data + '")';
        const good = trial.replace('a A', 'a b');
        assert.throws(() => paragraph(trial), {
          code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
        });
        const first = prefix + trial;
        const close = first.lastIndexOf(']');
        const expected =
          '<img src="' +
          url +
          '" alt="' +
          before +
          trial.slice(0, trial.lastIndexOf(']')).replace('"', '&quot;') +
          '">' +
          first.slice(close + 1);
        const right = ' #(b next])';
        assert.equal(parse.scanInlineGroup(first + right, 0), close + 1, first);
        assert.equal(
          pg.render(defs + 'p ' + first + right, {warnings: []}),
          '<p>' + expected + ' <b>next]</b></p>',
        );
        assert.equal(
          pg.render(defs + 'p ' + prefix + good, {warnings: []}),
          '<p>' +
            previous +
            ' ' +
            pg.render(defs + 'p ' + good, {warnings: []}).slice(3),
        );
      }
    }
    const end = prefix + '@[r #(b hi])](href=z)';
    assert.equal(parse.scanInlineGroup(end, 0), end.length, end);
    assert.equal(
      pg.render(defs + 'p ' + end, {warnings: []}),
      '<p><img src="' +
        url +
        '" alt="' +
        before +
        '@[r #(b hi])" href="z"></p>',
    );
  }
});

test('an image inside a possible reference label keeps its own literal grammar', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /long\n  r /r\n';
  for (const [start, src, before] of [
    ['![k@[x] ', '/long', ''],
    ['![r \\@[x] ', '/r', '\\@[x] '],
  ]) {
    for (const content of [
      '![r #(b hi])',
      '![r word])',
      '![r #(b hi]) prose',
    ]) {
      const group = start + content + ']';
      assert.equal(parse.scanInlineGroup(group, 0), group.length, group);
      assert.equal(
        pg.render(defs + 'p ' + group, {warnings: []}),
        '<p><img src="' + src + '" alt="' + before + content + '"></p>',
      );
    }
  }
});

test('only attributes accepted by the proposed reference can hide a bracket', () => {
  const definitions = 'references\n  k@[x /s\n  k@[x] /full\n  r /r\n';
  for (const [suffix, code] of [
    ['(x=])', 'INCORRECT_NESTING'],
    ['(href=x data[y])', 'DUPLICATE_ATTRIBUTE'],
    ['(lang=x LANG=y data[y])', 'DUPLICATE_ATTRIBUTE'],
  ]) {
    assert.throws(() => paragraph('@[r]' + suffix), {code: 'PUGNEUM:' + code});
    const body = 'see @[r]' + suffix;
    const item = '@[k@[x] ' + body;
    assert.equal(parse.scanInlineGroup(item, 0), item.length - 1);
    assert.equal(
      pg.render(definitions + 'p (' + item, {warnings: []}),
      '<p>(<a href="/full">' + body.slice(0, -2) + '</a>)</p>',
    );
  }
  const pair = '@[k@[x] see @[r](lang=x data[y])';
  assert.equal(parse.scanInlineGroup(pair, 0), 7);
  assert.equal(
    pg.render(definitions + 'p ' + pair, {warnings: []}),
    '<p><a href="/s">k@[x</a> see <a href="/r" lang="x" data[y]>r</a></p>',
  );
  for (const word of ["it's", 'its']) {
    checkNeighbors(
      definitions,
      "@[k@[x] see @[draft](don't) here]",
      '*(' + word + ' fine)',
      '<a href="/full">see @[draft](don\'t) here</a>',
      '<strong>' + word + ' fine</strong>',
    );
  }
});

test('head and attribute trials see the same folding as the committed group', () => {
  const key = '@[k@[x]';
  for (const newline of ['\r\n', '\n', '\r'])
    for (const indent of ['', '  ', '\t'])
      for (const tag of [true, false]) {
        const next = newline + '  ' + indent;
        const fields = '(a=x\\' + next + 'A=x title="]")';
        const body = key + (tag ? '#(i' + fields + next + 'text])' : fields);
        const input = '🌱 ' + body;
        const source =
          'references' +
          newline +
          '  k@[x /ok' +
          newline +
          'p.' +
          newline +
          '  ' +
          input +
          newline +
          '  Next';
        assert.equal(
          parse.scanInlineGroup(input + newline + '  Next', 3),
          tag ? 3 + key.length : input.length,
        );
        if (tag)
          assert.equal(
            parse.scanInlineGroup(input, 3 + key.length),
            input.length,
          );
        const expected = tag
          ? '<a href="/ok">k@[x</a><i a="x A=x" title="]">text]</i>'
          : '<a href="/ok" a="x A=x" title="]">k@[x</a>';
        assert.equal(pg.render(source), '<p>🌱 ' + expected + '\nNext</p>');
        const tokens = JSON.parse(JSON.stringify(lex(source)));
        const expanded = parse.expandInline(tokens, {source});
        assert.deepEqual(parse(tokens, {source}), parse(expanded, {source}));
        const title = expanded.find(
          (t) => t.type === 'attribute' && t.name === 'title',
        );
        assert.deepEqual(title.loc.start, {line: 5, column: 7 + indent.length});
      }
});

test('a mixin call can take arguments but never extra HTML attributes', () => {
  const defs = 'mixin call\n  i C\nreferences\n  k@[x /short\n';
  for (const head of ['+call', '+call()']) {
    const suffix = '#(' + head + ' hi])';
    assert.equal(
      pg.render(defs + 'p @[k@[x]' + suffix),
      '<p><a href="/short">k@[x</a><i>C</i></p>',
    );
    for (const extra of [
      '.css',
      '#id',
      ...(head.endsWith(')') ? ['(id=x)'] : []),
    ]) {
      const rejected = head + extra;
      assert.throws(() => pg.render(defs + 'p #(' + rejected + ' hi])'), {
        code: 'PUGNEUM:UNSUPPORTED_MIXIN_CALL_ATTRIBUTES',
      });
      const name = 'k@[x]#(' + rejected;
      const source = defs + '  ' + name + ' /long\np (@[' + name + ' hi])';
      assert.equal(
        pg.render(source, {warnings: []}),
        '<p>(<a href="/long">hi</a>)</p>',
      );
    }
  }
});

test('reported coordinates never identify an inline group', () => {
  // A stream producer can map several spans to one origin. Equal locations
  // do not imply equal text, even within one folded expression.
  function oneOrigin(tokens) {
    return tokens.map((token) => ({
      ...token,
      loc: {
        ...token.loc,
        start: {...token.loc.start, line: 1},
        end: {...token.loc.end, line: 1},
      },
    }));
  }
  for (const source of [
    'p *(![r x])\np a ![r qrst] tail',
    'p *(![r abcdefg])\np a ![r q] tail',
    'p *(![r x])\np *(![r qrst])',
    'p.\r\n  *(![r x])\r\n  a ![r qrst] tail',
    'p.\r\n  *(![r x]\r\n    ![r longer])',
    'p.\n  #(i ![r abcdefg]\n      ![r y])',
  ]) {
    const tokens = lex(source);
    const mapped = oneOrigin(tokens);
    const expected = oneOrigin(parse.expandInline(tokens));
    assert.deepEqual(parse.expandInline(mapped), expected, source);
    assert.deepEqual(parse(mapped), parse(expected), source);
  }
  const incomplete = oneOrigin(lex('p *(![r x])\np a ![orphan'));
  for (const read of [parse, parse.expandInline]) {
    assert.throws(() => read(incomplete), {
      code: 'PUGNEUM:NO_END_BRACKET',
      line: 1,
      column: 5,
    });
  }
});

test('rich references retain physical coordinates when transported as tokens', () => {
  for (const newline of ['\r\n', '\n', '\r']) {
    const source = [
      'p.',
      '  🌱 @[manual see',
      '    *(here)](title="]") #(b next)',
      '  after',
    ].join(newline);
    const options = {source, filename: 'guide.pg'};
    const tokens = JSON.parse(JSON.stringify(lex(source, options)));
    const original = JSON.stringify(tokens);
    const ast = parse(tokens, options);
    const [before, ref, space, tag] = ast.nodes[0].block.nodes;
    assert.equal(before.val, '🌱 ');
    assert.deepEqual(
      [ref.type, ref.name, ref.line, ref.column],
      ['ReferenceLink', 'manual', 2, 6],
    );
    assert.equal(ref.attrs[0].val, ']');
    assert.equal(ref.attrs[0].line, 3);
    assert.equal(ref.block.nodes[0].val, 'see ');
    assert.equal(ref.block.nodes[1].name, 'strong');
    assert.equal(ref.block.nodes[1].line, 3);
    assert.equal(space.val, ' ');
    assert.equal(tag.name, 'b');
    assert.equal(tag.line, 3);
    assert.equal(tag.filename, 'guide.pg');
    assert.deepEqual(parse(tokens, options), ast);
    assert.equal(JSON.stringify(tokens), original);
  }
});

test('title punctuation cannot change a reference image in the abbreviation term', () => {
  const defs = 'references\n  k@[x /short\n  k@[x] /full\n';
  const render = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const word of ['*(![k@[x])', '![k@[x]', '![k@[x](title=x)']) {
    const child = render(word);
    assert.match(child, /src="\/short"/);
    for (const title of ['t', 't]', 't[]'])
      for (const term of ['"' + word + '"', word]) {
        const input = '?(' + term + ' ' + title + ')';
        const expected = '<abbr title="' + title + '">' + child + '</abbr>';
        assert.equal(render(input), expected, input);
        const raw = lex('p ' + input);
        const expanded = parse.expandInline(raw);
        const {loc} = expanded.find((t) => t.type === 'end-ref-image');
        const close = input.indexOf(']') + 3;
        assert.deepEqual(
          [loc.start.column, loc.end.column],
          [close, close + 1],
          input,
        );
        assert.deepEqual(parse(raw), parse(expanded));
        assert.equal(
          pg.render(defs + 'p.\r\n  ?(' + term + '\r\n    ' + title + ')', {
            warnings: [],
          }),
          '<p>' + expected + '</p>',
        );
        checkNeighbors(
          defs,
          input,
          '*(next)',
          expected,
          '<strong>next</strong>',
        );
      }
  }
});

test('a closed invalid variable at the head boundary preserves later images', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  for (const first of ['![r \\@[x]', '![k@[x]'])
    for (const gap of [' ', ''])
      for (const variable of ['#{}', '#{bad+}']) {
        const prefix = first + ' #(i(a="x"b)' + gap;
        const input = prefix + variable + ' !(p) ])';
        const code = 'PUGNEUM:MALFORMED_ATTRIBUTE';
        for (const literal of [
          prefix + variable + ' \\!(p) ])',
          prefix + '#{ !(p) ])',
        ]) {
          assert.equal(
            parse.scanInlineGroup(literal, 0),
            literal.lastIndexOf(']') + 1,
            literal,
          );
          assert.equal(paragraph(literal).nodes[0].type, 'ReferenceImage');
        }
        assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
        const raw = lex('p ' + input);
        const error = {code, line: 1, column: 3 + input.indexOf('b)')};
        assert.throws(() => parse(raw), error);
        assert.throws(() => parse(parse.expandInline(raw)), error);
        for (const s of [
          'p.\r\n  ' + input.replace(' !(p)', '\r\n  !(p)'),
          ':table\n  | ' + input + ' | next |',
        ])
          assert.throws(() => pg.render(defs + s, {warnings: []}), {code});
      }
});

test('escaped prose between complete wrappers preserves both children', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const start of ['![k@[x]', '![r \\@[x]']) {
    const first = '*(' + start + ')';
    const last = '*(x])';
    for (const example of ['\\@[l]', '\\![l]']) {
      const end = example + ' ' + last;
      const full = first + ' ' + end;
      const expected = [first, example, last].map(render).join(' ');
      assert.equal(
        render(first + ' ' + example),
        render(first) + ' ' + render(example),
      );
      assert.equal(
        render(first + ' ' + last),
        render(first) + ' ' + render(last),
      );
      checkNeighbors(defs, first, end, render(first), render(end));
      assert.equal(parse.scanInlineGroup(full, 0), first.length, full);
      assert.equal(render(full), expected);
      const raw = lex('p ' + full);
      const expanded = parse.expandInline(raw);
      assert.equal(
        expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
        first.length + 1,
      );
      assert.deepEqual(parse(raw), parse(expanded));
      assert.equal(
        pg.render(defs + 'p.\r\n  ' + first + '\r\n  ' + end, {warnings: []}),
        '<p>' + render(first) + '\n' + render(end) + '</p>',
      );
      assert.equal(
        pg.render(defs + ':table\n  | ' + full + ' | next |', {warnings: []}),
        '<table><tbody><tr><td>' +
          expected +
          '</td><td>next</td></tr></tbody></table>',
      );
    }
  }
});

test('a spare closer beyond escaped prose can still enclose both children', () => {
  const defs = 'references\n  r /r\n';
  const input = '*(![r \\@[x]) \\@[l] *(x]) extra)';
  assert.equal(parse.scanInlineGroup(input, 0), input.length);
  assert.equal(
    pg.render(defs + 'p ' + input, {warnings: []}),
    '<p><strong><img src="/r" alt="\\@[x]) \\@[l"> <strong>x]</strong> extra</strong></p>',
  );
});

test('repeated bracket recovery preserves examples inside a rejected reference field', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const group = '#(b(a A) !(p))';
  const render = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const first of ['![r \\@[x]', '![k@[x]'])
    for (const pair of ['\\@[x]', '\\@[x] \\@[y]', '\\![x] \\@[y]']) {
      const quoted = '@[r #(i(a A t="' + pair + ' ' + group + '"))]';
      const input = first + ' ' + quoted;
      const expected = render(input.replace('!(p)', '*(p)')).replace(
        '*(p)',
        '!(p)',
      );
      assert.equal(parse.scanInlineGroup(input, 0), input.length, input);
      assert.equal(render(input), expected, input);
      const raw = lex('p ' + input);
      assert.deepEqual(parse(raw), parse(parse.expandInline(raw)));
      checkNeighbors(defs, input, '*(next)', expected, '<strong>next</strong>');
      assert.throws(() => paragraph(first + ' @[r ' + group + ']'), {
        code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
      });
    }
});

test('escaped prose keeps its grouping across an abbreviation title separator', () => {
  for (const [term, open, visible] of [
    ['\\*(x', 1, '*(x'],
    ['a(\\@(x', 2, 'a(@(x'],
    ['\\!(x(y', 2, '!(x(y'],
    ['\\#(x\\*(y', 2, '#(x*(y'],
    ['\\*(x!(p)', 1, '*(x<img src="p" alt="">'],
    ['\\*(x)', 0, '*(x)'],
    ['q(x', 1, 'q(x'],
    ['\\(x', 0, '(x'],
  ]) {
    const title = 'y' + ')'.repeat(open) + '|z';
    const item = '?(' + term + ' ' + title + ')';
    const expected = '<abbr title="' + title + '">' + visible + '</abbr>';
    assert.equal(parse.scanInlineGroup(item, 0), item.length, item);
    const raw = lex('p ' + item);
    const expanded = parse.expandInline(raw);
    assert.equal(expanded.at(-2).loc.start.column, item.length + 2, item);
    assert.deepEqual(parse(raw), parse(expanded));
    assert.equal(pg.render('p ' + item), '<p>' + expected + '</p>', item);
    assert.equal(
      pg.render('p.\r\n  ?(' + term + '\r\n    ' + title + ')'),
      '<p>' + expected + '</p>',
      item,
    );
    assert.equal(
      pg.render(':table\n  | ' + item + ' | next |'),
      '<table><tbody><tr><td>' +
        expected +
        '</td><td>next</td></tr></tbody></table>',
      item,
    );
    const incomplete = item.slice(0, -1);
    assert.equal(parse.scanInlineGroup(incomplete, 0), -1, incomplete);
    assert.throws(
      () => paragraph(incomplete),
      {code: 'PUGNEUM:NO_END_BRACKET'},
      incomplete,
    );
  }
});

test('a complete abbreviation term can end at the separator after a child', () => {
  const defs = 'references\n  k@[x /short\n';
  const html = (s) => pg.render(defs + 'p ' + s).slice(3, -4);
  for (const suffix of ['*(b])', '`(b])', '!(p)(title="]")', '*(*(b]))']) {
    const word = '![k@[x]' + suffix;
    const visible = html(word);
    assert.match(visible, /src="\/short"/);
    for (const quotation of ["'", '']) {
      const term = quotation + word + quotation;
      for (const title of ['', 'x', 'x]']) {
        const item = '?(' + term + (title ? ' ' + title : '') + ')';
        const expected =
          '<abbr' +
          (title ? ' title="' + title + '"' : '') +
          '>' +
          visible +
          '</abbr>';
        assert.equal(parse.scanInlineGroup(item, 0), item.length, item);
        assert.equal(html(item), expected, item);
        const raw = lex('p ' + item);
        const expanded = parse.expandInline(raw);
        assert.equal(
          expanded.find((t) => t.type === 'start-ref-image').val,
          'k@[x',
        );
        assert.deepEqual(parse(raw), parse(expanded));
        checkNeighbors(
          defs,
          item,
          '*(next)',
          expected,
          '<strong>next</strong>',
        );
        if (title)
          assert.equal(
            pg.render(defs + 'p.\r\n  ?(' + term + '\r\n    ' + title + ')'),
            '<p>' + expected + '</p>',
            item,
          );
      }
    }
  }
});

test('punctuation in closed invalid variables stays inside the token', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const code = 'PUGNEUM:MALFORMED_ATTRIBUTE';
  for (const first of ['![r \\@[x]', '![k@[x]'])
    for (const marker of [
      '#{(}',
      '#{x!(}',
      '#{x(y)}',
      '#{x@[}',
      '#{x@[q]}',
      '#{!(x)}',
    ])
      for (const prefix of ['', ' ', ' words ']) {
        const stem = first + ' #(i(a="x"b)' + prefix + marker;
        const input = stem + ' !(p) ])';
        assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
        const error = {code, line: 1, column: 3 + input.indexOf('b)')};
        const tokens = lex('p ' + input);
        assert.throws(() => parse(tokens), error, input);
        assert.throws(() => parse(parse.expandInline(tokens)), error, input);
        for (const text of ['\\!(p)', '?(term !(p))', '*(ok)']) {
          const literal = stem + ' ' + text + ' ])';
          // In literal alt text a marker can itself leave an open bracket.
          // Only an independently complete label can take the later exit.
          const plain = '![r word' + literal.slice(first.length);
          if (parse.scanInlineGroup(plain, 0) === -1) {
            assert.throws(
              () => paragraph(plain),
              {code: 'PUGNEUM:NO_END_BRACKET'},
              plain,
            );
            assert.throws(() => paragraph(literal), error, literal);
            continue;
          }
          assert.ok(parse.scanInlineGroup(literal, 0) > first.length, literal);
          assert.equal(
            paragraph(literal).nodes[0].type,
            'ReferenceImage',
            literal,
          );
        }
        for (const source of [
          'p.\r\n  ' + stem + '\r\n    !(p) ])',
          ':table\n  | ' + input + ' | next |',
        ])
          assert.throws(
            () => pg.render(defs + source, {warnings: []}),
            {code},
            source,
          );
      }
});

test('only active variables shield punctuation from their enclosing groups', () => {
  for (const prefix of ['#(i', '#(i ', '*(', '@(url ', '@[r ', '?(']) {
    const input = prefix + '#{bad(} text' + (prefix === '@[r ' ? ']' : ')');
    assert.equal(parse.scanInlineGroup(input, 0), input.length, input);
    assert.throws(
      () => paragraph(input),
      {code: 'PUGNEUM:INVALID_VARIABLE_NAME'},
      input,
    );
  }
  for (const s of [
    '*(\\#{bad(} text)',
    '!(src #{bad(} text)',
    '?(term #{bad(} text)',
    '`(#{bad(} text)',
    '#(:text #{bad(} text)',
  ]) {
    assert.equal(parse.scanInlineGroup(s, 0), -1, s);
    assert.equal(parse.scanInlineGroup(s + ')', 0), s.length + 1, s);
  }
});

test('balanced intervening prose retains all its own closing parentheses', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const image of ['![r \\@[x]', '![k@[x]'])
    for (const first of [
      '*(' + image + ')',
      '#(b ' + image + ')',
      '*(*(' + image + '))',
    ])
      for (const middle of [
        '(\\@[a])',
        'x((\\![a]))',
        '(\\@[a] *(t))',
        '\\*(\\@[a])',
      ]) {
        const last = '*(x])';
        const right = middle + ' ' + last;
        const leftHtml = render(first);
        const rightHtml = render(middle) + ' ' + render(last);
        const input = first + ' ' + right;
        const expected = leftHtml + ' ' + rightHtml;
        assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
        assert.equal(render(input), expected, input);
        assert.equal(
          render('~(' + input + ')'),
          '<del>' + expected + '</del>',
          input,
        );
        const raw = lex('p ' + input);
        const expanded = parse.expandInline(raw);
        assert.deepEqual(parse(raw), parse(expanded));
        assert.equal(
          expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
          first.indexOf(']') + 3,
          input,
        );
        checkNeighbors(defs, first, right, leftHtml, rightHtml);
        assert.equal(
          pg.render(
            defs + 'p.\r\n  ' + first + '\r\n  ' + middle + '\r\n  ' + last,
            {warnings: []},
          ),
          '<p>' + [leftHtml, render(middle), render(last)].join('\n') + '</p>',
          input,
        );
      }
});

test('bounded abbreviation terms retain quoted fields on rejection', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const render = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const first of ['![r \\@[x]', '![k@[x]'])
    for (const title of [' t', ''])
      for (const quote of ['', "'"]) {
        const term = quote + '#(i#a#b(t="\\@[x]"))' + quote;
        const reference = '@[r ?(' + term + title + ')]';
        const s = first + ' ' + reference;

        assert.throws(
          () => paragraph(reference),
          {code: 'PUGNEUM:DUPLICATE_ID'},
          reference,
        );
        const alt = reference.slice(0, -1).replaceAll('"', '&quot;');
        const expected = first.startsWith('![r ')
          ? '<img src="/r" alt="\\@[x] ' + alt + '">'
          : '<img src="/full" alt="' + alt + '">';
        assert.equal(parse.scanInlineGroup(s, 0), s.length, s);
        assert.equal(parse.scanInlineGroup(s + ' next', 0), s.length, s);
        const raw = lex('p ' + s);
        assert.deepEqual(parse(raw), parse(parse.expandInline(raw)));
        assert.equal(render(s), expected, s);
        checkNeighbors(defs, s, '*(next)', expected, '<strong>next</strong>');
        if (title)
          assert.equal(
            pg.render(defs + 'p.\r\n  ' + s.replace(' t)', '\r\n    t)'), {
              warnings: [],
            }),
            '<p>' + expected + '</p>',
          );
        const valid = s.replace('i#a#b', 'i#a');
        assert.equal(parse.scanInlineGroup(valid, 0), first.length, valid);
        assert.match(render(valid), /<a href="\/r"><abbr/);
      }
});

test('a complete final field protects quoted examples in a rejected group', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const html = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const first of ['![r \\@[x]', '![k@[x]'])
    for (const element of ['@[r]', '![r]', '!(pic)']) {
      const resource = element + '(a A t="\\@[x] #(b(a A) !(p)) ]")';
      const input = first + ' ' + resource;
      const end = input.lastIndexOf(']') + 1;
      const expected = html(input.replace('!(p)', '*(p)')).replace(
        '*(p)',
        '!(p)',
      );
      assert.equal(parse.scanInlineGroup(input, 0), end, input);
      assert.equal(html(input), expected, input);
      const tokens = lex('p ' + input);
      const expanded = parse.expandInline(tokens);
      assert.equal(
        expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
        end + 2,
      );
      assert.deepEqual(parse(tokens), parse(expanded));
      const good = resource.replace('a A', 'a b');
      checkNeighbors(defs, first, good, html(first), html(good));
      assert.equal(
        pg.render(defs + 'p.\r\n  ' + input.replace(' #(b', '\r\n    #(b'), {
          warnings: [],
        }),
        '<p>' + expected + '</p>',
      );
    }
});

test('literalizing a failed group cannot change the diagnostic owner', () => {
  const prefix = '#{invalid1} ';
  const tag = '#(i(a="x"b) #{(} !(p) ])';
  const first = '![r \\@[x]';
  const line = first + ' ' + tag;
  const generated = parse.escapeInlineInterpolations(prefix + line + ' #{v}');
  assert.ok(generated.startsWith('\\#{invalid1} '), generated);
  assert.ok(generated.endsWith(' \\#{v}'), generated);
  assert.equal(
    parse.scanInlineGroup(generated, prefix.length + 1),
    prefix.length + 1 + first.length,
    generated,
  );
  assert.throws(() => paragraph(generated), {
    code: 'PUGNEUM:MALFORMED_ATTRIBUTE',
  });
  const defs = 'references\n  r /r\n';
  for (const s of [
    '| ' + prefix + line + ' |',
    'caption ' + prefix + line + '\n  | X |',
  ])
    assert.throws(
      () => pg.render(defs + ':table\n  ' + s),
      {code: 'PUGNEUM:MALFORMED_ATTRIBUTE'},
      s,
    );
});

test('a brace beyond the enclosing group cannot finish a variable', () => {
  const defs = 'references\n  r /r\n';
  for (const [left, content] of [
    ['*(#{x)', '<strong>#{x</strong>'],
    ['#(b#{x)', '<b>#{x</b>'],
    ['#(em #{x)', '<em>#{x</em>'],
    ['@[r #{x]', '<a href="/r">#{x</a>'],
    ['?("word" #{x)', '<abbr title="#{x">word</abbr>'],
  ])
    for (const [right, tail] of [
      ['*(#{v})', '<strong>#{v}</strong>'],
      ['*(a})', '<strong>a}</strong>'],
      ['b }', 'b }'],
    ]) {
      const line = left + ' | ' + right;
      assert.equal(parse.scanInlineGroup(line, 0), left.length, line);
      const generated = parse.escapeInlineInterpolations(line);
      assert.equal(
        parse.scanInlineGroup(generated, 0),
        parse.escapeInlineInterpolations(left).length,
        line,
      );
      const row = ':table\n  | ' + line + ' |';
      assert.equal(
        pg.render(defs + row, {warnings: []}),
        '<table><tbody><tr><td>' +
          content +
          '</td><td>' +
          tail +
          '</td></tr></tbody></table>',
        line,
      );
      if (!left.startsWith('?'))
        assert.throws(
          () => paragraph(left + ' ' + right),
          {code: 'PUGNEUM:NO_END_BRACKET'},
          line,
        );
    }
});

test('a free group closer outside a variable stays in its own reading', () => {
  for (const left of ['#(b #{x)', '*(#{x)', '@[r #{x]']) {
    const line = left + '} !(p) ])';
    assert.equal(parse.scanInlineGroup(line, 0), left.length, line);
    assert.throws(
      () => paragraph(line),
      {code: 'PUGNEUM:NO_END_BRACKET'},
      line,
    );
  }
  const first = '![r \\@[x]';
  const input = first + ' #(i(a="x"b) #{x)} !(p) ])';
  assert.equal(
    parse.scanInlineGroup(input, 0),
    input.lastIndexOf(']') + 1,
    input,
  );
  assert.equal(paragraph(input).nodes[0].type, 'ReferenceImage');
});

test('a paired example in an abbreviation owns its parentheses before a title', () => {
  for (const sigil of ['@', '!', '^'])
    for (const symbol of [')', '(', '))', '((']) {
      const word = '\\' + sigil + '[' + symbol + ']';
      for (const term of [word, '*(' + word + ')']) {
        const visible = pg.render('p ' + term).slice(3, -4);
        for (const quote of ['', "'"]) {
          const start = '?(' + quote + term + quote;
          const item = start + ' t|u)';
          const expected = '<abbr title="t|u">' + visible + '</abbr>';
          assert.equal(parse.scanInlineGroup(item, 0), item.length, item);
          assert.equal(pg.render('p ' + item), '<p>' + expected + '</p>', item);
          assert.equal(
            pg.render('p ' + start + ')'),
            '<p><abbr>' + visible + '</abbr></p>',
            start,
          );
          const raw = lex('p ' + item);
          const expanded = parse.expandInline(raw);
          assert.equal(expanded.at(-2).loc.start.column, item.length + 2, item);
          assert.deepEqual(parse(raw), parse(expanded));
          assert.equal(
            pg.render('p.\r\n  ' + start + '\r\n    t|u)'),
            '<p>' + expected + '</p>',
            item,
          );
          assert.equal(
            pg.render(':table\n  | ' + item + ' | next |'),
            '<table><tbody><tr><td>' +
              expected +
              '</td><td>next</td></tr></tbody></table>',
            item,
          );
        }
      }
      const opener = '\\' + sigil + '[';
      for (const rest of [' tail', '] tail']) {
        const item = '?(' + opener + ')' + rest;
        assert.equal(
          parse.scanInlineGroup(item, 0),
          item.length - rest.length,
          item,
        );
        assert.equal(
          pg.render('p ' + item),
          '<p><abbr>' + opener.slice(1) + '</abbr>' + rest + '</p>',
          item,
        );
      }
    }
});

test('ordinary grouping can pass into the title without shortening a visible child', () => {
  const defs = 'references\n  k@[x /short\n';
  const html = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const [open, depth] of [
    ['\\*(', 1],
    ['v(', 1],
    ['a(\\#(', 2],
  ])
    for (const suffix of ['*(b])', '!(p)(title="]")', '*(*(x]))']) {
      const close = ')'.repeat(depth);
      const word = open + '![k@[x]' + suffix;
      const visible = html(word);
      assert.match(visible, /src="\/short"/);
      for (const before of [true, false]) {
        const term = word + (before ? close : '');
        const title = 't' + (before ? '' : close) + '|z';
        const item = '?(' + term + ' ' + title + ')';
        const expected =
          '<abbr title="' +
          title +
          '">' +
          visible +
          (before ? close : '') +
          '</abbr>';
        assert.equal(parse.scanInlineGroup(item, 0), item.length, item);
        assert.equal(html(item), expected, item);
        const raw = lex('p ' + item);
        const expanded = parse.expandInline(raw);
        assert.equal(
          expanded.find((t) => t.type === 'start-ref-image').val,
          'k@[x',
          item,
        );
        assert.deepEqual(parse(raw), parse(expanded));
        assert.equal(
          pg.render(defs + 'p.\r\n  ?(' + term + '\r\n    ' + title + ')', {
            warnings: [],
          }),
          '<p>' + expected + '</p>',
          item,
        );
        assert.equal(
          pg.render(defs + ':table\n  | ' + item + ' | next |', {warnings: []}),
          '<table><tbody><tr><td>' +
            expected +
            '</td><td>next</td></tr></tbody></table>',
          item,
        );
      }
    }
  assert.throws(() => paragraph('?(*(active title))'), {
    code: 'PUGNEUM:NO_END_BRACKET',
  });
});

test('local and shared bracket recovery agree on independent table cells', () => {
  const defs = 'references\n  r /r\n';
  const html = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  const first = '*(![r \\@[x])';
  for (const middle of ['(\\@[x] ![r \\@[x])', '(\\![x] ![r \\@[x])'])
    for (const last of ['*(b])', '*(a *(b]))', '*(a #(i b]))']) {
      const parts = [first, middle, last];
      const row = parts.join(' | ');
      const raw = lex('p ' + row);
      const expanded = parse.expandInline(raw);
      assert.equal(parse.scanInlineGroup(row, 0), first.length, row);
      assert.equal(
        expanded.find((t) => t.type === 'end-interpolation').loc.start.column,
        first.length + 2,
        row,
      );
      assert.deepEqual(parse(raw), parse(expanded));
      assert.equal(html(row), parts.map(html).join(' | '), row);
      assert.equal(
        pg.render(defs + ':table\n  | ' + row + ' |', {warnings: []}),
        '<table><tbody><tr><td>' +
          parts.map(html).join('</td><td>') +
          '</td></tr></tbody></table>',
        row,
      );
      const lines = parts.join('\r\n  ');
      assert.equal(parse.scanInlineGroup(lines, 0), first.length, lines);
      assert.equal(
        pg.render(defs + 'p.\r\n  ' + lines, {warnings: []}),
        '<p>' + parts.map(html).join('\n') + '</p>',
        row,
      );
    }
});

test('an unfinished child head preserves earlier completed fields', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  const example = '\\@[x] #(b(a A) !(p)) ]';
  const html = (s) => pg.render(defs + 'p ' + s, {warnings: []});
  for (const first of ['![r \\@[x]', '![k@[x]'])
    for (const name of ['i(t=', 'i: em(t=', '+label(']) {
      const head = first + ' #(' + name + '"' + example + '")';
      for (const tail of [
        '(',
        ': b(',
        ': b(t="',
        ': b(z): i(',
        ': b()',
        ': +fn(',
      ]) {
        const item = head + tail;
        const end = item.lastIndexOf(']') + 1;
        const expected = html(item.replace('!(p)', '*(p)')).replace(
          '*(p)',
          '!(p)',
        );
        assert.equal(parse.scanInlineGroup(item, 0), end, item);
        assert.equal(html(item), expected, item);
        const raw = lex('p ' + item);
        const expanded = parse.expandInline(raw);
        assert.equal(
          expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
          end + 2,
          item,
        );
        assert.deepEqual(parse(raw), parse(expanded));
        assert.equal(
          pg.render(defs + 'p.\r\n  ' + item.replace(' #(b', '\r\n    #(b'), {
            warnings: [],
          }),
          expected,
          item,
        );
      }
      const complete = head + ': b())';
      assert.equal(parse.scanInlineGroup(complete, 0), first.length, complete);
      const live = head + ': b(a A) !(p) ])';
      assert.throws(
        () => paragraph(live),
        {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'},
        live,
      );
    }
  const incomplete = '![r \\@[x] #(i(t="ok"): b(t="' + example;
  assert.throws(() => paragraph(incomplete), {
    code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
  });
});

test('a failed suffix leaves earlier marker classifications and argument quoting intact', () => {
  for (const [source, expected] of [
    ['@[r#{x}]', '@[r#{x}]'],
    ['![r#{x}]', '![r#{x}]'],
    ['@[r#{x} hi #{v}]', '@[r#{x} hi \\#{v}]'],
    ['#(i(aria-#{x}="#{v}"))', '#(i(aria-#{x}="\\#{v}"))'],
    ['#(+label(#{v}))', '#(+label("\\#{v}"))'],
    ['*(🚲 @[r#{x}] #{v})', '*(🚲 @[r#{x}] \\#{v})'],
    ['*(x\r\n    @[r#{x}] #{v})', '*(x\r\n    @[r#{x}] \\#{v})'],
  ]) {
    assert.equal(parse.escapeInlineInterpolations(source), expected, source);
    for (const wrapper of ['', '#(b ']) {
      const input =
        wrapper + source + ' #{v} !() #{later}' + (wrapper ? ')' : '');
      const want =
        wrapper + expected + ' \\#{v} !() \\#{later}' + (wrapper ? ')' : '');
      assert.equal(parse.escapeInlineInterpolations(input), want, input);
    }
  }
});

test('table boundaries use the literal marker grammar of generated cell text', () => {
  for (const group of [
    '*(#{(}x)|y)',
    '#(b #{(}x)|y)',
    '#(b#{(}x)|y)',
    '@(url #{x(}x)|y)',
    '*(#{(}x)|y #{v})',
    '*(#{(}x)|y !(p))',
    '*(x #{x(y)}|z)',
  ]) {
    const generated = parse.escapeInlineInterpolations(group);
    const expected = pg.render('p ' + generated, {warnings: []}).slice(3, -4);
    assert.match(expected, /\|/);
    assert.equal(parse.scanInlineGroup(generated, 0), generated.length, group);
    assert.throws(
      () => paragraph(group),
      {code: 'PUGNEUM:INVALID_VARIABLE_NAME'},
      group,
    );
    for (const original of [group, generated]) {
      const table =
        ':table\n  caption ' +
        original +
        '\n  | first | ' +
        original +
        ' | next |';
      assert.equal(
        pg.render(table, {warnings: []}),
        '<table><caption>' +
          expected +
          '</caption><tbody><tr><td>first</td><td>' +
          expected +
          '</td><td>next</td></tr></tbody></table>',
        table,
      );
    }
  }
});

test('a generated literal cannot conceal an invalid tag with an image', () => {
  const defs = 'references\n  r /r\n  k@[x /short\n  k@[x] /full\n';
  for (const first of ['![r \\@[x]', '![k@[x]'])
    for (const marker of [
      '#{(}',
      '#{((}',
      '#{x!(}',
      '#{#(x}',
      '#{x(y)}',
      '#{x1}',
    ])
      for (const image of ['!(p)', '![r]']) {
        const group = '#(i(a A) ' + marker + ' ' + image + ' ])';
        const item = first + ' ' + group;
        assert.equal(parse.scanInlineGroup(item, 0), first.length, item);
        const generated = parse.escapeInlineInterpolations(item);
        assert.equal(
          parse.scanInlineGroup(generated, 0),
          first.length,
          generated,
        );
        assert.equal(parse.escapeInlineInterpolations(generated), generated);
        const error = {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'};
        const raw = lex('p ' + generated);
        assert.throws(() => parse(raw), error, item);
        assert.throws(() => parse(parse.expandInline(raw)), error, item);
        for (const body of [
          '| ' + item + ' | next |',
          'caption ' + item + '\n  | v |',
        ]) {
          assert.throws(
            () => pg.render(defs + ':table\n  ' + body, {warnings: []}),
            error,
            body,
          );
        }
      }
});

test('generated group scans map inserted escapes and quotes to authored offsets', () => {
  const groups = [
    '#(+label(#{name} path\\name foo"bar))',
    '#(b#{v} *(more))',
    '*(#{(}x)|y)',
    '@[r#{key} hello #{who}]',
    '*(before\r\n    #{v} after)',
    '?(ABC #{title})',
  ];
  for (const line of [groups, groups.toReversed()]) {
    const prefix = '🚲 #{start} \\#{prior} ';
    const input = prefix + line.join(' | ') + ' | end';
    const view = parse.prepareInlineText(input);
    assert.equal(view.text, parse.escapeInlineInterpolations(input));
    assert.equal(
      view.text,
      '🚲 \\#{start} \\#{prior} ' +
        line.map((item) => parse.escapeInlineInterpolations(item)).join(' | ') +
        ' | end',
    );
    let start = prefix.length;
    for (const item of line) {
      assert.equal(view.scanInlineGroup(start), start + item.length, item);
      assert.equal(view.scanInlineGroup(start + 1), -1, item);
      start += item.length + 3;
    }
  }
});

test('nested marker punctuation cannot change the owner of a generated diagnostic', () => {
  const defs = 'references\n  r /r\n';
  for (const marker of ['#{x@[}', '#{x![}', '#{x^[}', '#{x@[z]}', '#{((}'])
    for (const [open, close] of [
      ['*(word ', ')'],
      ['@(url ', ')'],
      ['#(b ', ')'],
    ]) {
      const first = '![r \\@[x]';
      const tag = '#(i(a A) ' + open + marker + ' !(p)' + close + ' ])';
      const item = first + ' ' + tag;
      assert.equal(parse.scanInlineGroup(item, 0), first.length, item);
      const generated = parse.prepareInlineText(item);
      assert.equal(generated.scanInlineGroup(0), first.length, generated.text);
      const error = {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'};
      assert.throws(() => paragraph(generated.text), error, generated.text);
      for (const body of [
        '| ' + item + ' | next |',
        'caption ' + item + '\n  | v |',
      ]) {
        assert.throws(
          () => pg.render(defs + ':table\n  ' + body, {warnings: []}),
          error,
          body,
        );
      }
    }
});

test('an unfinished argument list cannot own the rest of a rejected head', () => {
  const defs = 'references\n  r /r\n';
  for (const parent of ['', 'i(t=x): ', 'em(title="\\@[x]"): i: '])
    for (const call of ['+f(', '+f (', '+f("', '+f("x"y ']) {
      const left = '![r \\@[x] #(' + parent + call + '\\@[x]';
      const after = '#(b(a A) !(p)) ]';
      const item = left + ' ' + after;
      const raw = lex('p ' + item);
      const expanded = parse.expandInline(raw);
      assert.equal(parse.scanInlineGroup(item, 0), left.length, item);
      assert.equal(
        expanded.find((t) => t.type === 'end-ref-image').loc.start.column,
        left.length + 2,
        item,
      );
      for (const tokens of [raw, expanded])
        assert.throws(
          () => parse(tokens),
          {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE', column: item.indexOf('A') + 3},
          item,
        );
      for (const input of [
        'p.\r\n  ' + left + '\r\n  ' + after,
        ':table\n  | ' + item + ' |',
      ])
        assert.throws(
          () => pg.render(defs + input, {warnings: []}),
          {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'},
          input,
        );
      const bounded = item + (call.endsWith('"') ? '"' : '') + ')';
      assert.equal(parse.scanInlineGroup(bounded, 0), item.length, bounded);
    }
  for (const [call, line, column] of [
    ['+f(', 1, 4],
    ['+f (', 1, 5],
    ['+f(\n  word with\n   line', 3, 8],
    ['p #(+f(arg', 1, 11],
  ])
    assert.throws(
      () => parse(lex(call)),
      {code: 'PUGNEUM:NO_END_BRACKET', line, column},
      call,
    );
  for (const call of ['+f("x"y', '+f("x"y)'])
    assert.throws(
      () => lex(call),
      {code: 'PUGNEUM:INVALID_MIXIN_ARGUMENT', column: 7},
      call,
    );
});

test('an abbreviation title cannot take the closer from a complete following group', () => {
  for (const example of ['\\@[)]', '\\![)]', '\\^[)]'])
    for (const term of [example, '*(' + example + ')']) {
      const left = '?(' + term;
      const expected = pg.render('p ' + left).slice(3, -4);
      for (const right of [
        '*(\\@[)])',
        '#(i(t=")"))',
        '*(x *(\\![)]))',
        '#(i(a A) !(p) \\@[)])',
      ]) {
        const item = left + ' ' + right;
        assert.equal(
          parse.scanInlineGroup(item, 0),
          parse.scanInlineGroup(left, 0),
          item,
        );
        if (right.includes('a A')) {
          assert.throws(
            () => paragraph(item),
            {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'},
            item,
          );
          continue;
        }
        const after = pg.render('p ' + right).slice(3, -4);
        const raw = lex('p ' + item);
        const expanded = parse.expandInline(raw);
        assert.deepEqual(parse(raw), parse(expanded));
        assert.equal(
          pg.render('p ' + item),
          '<p>' + expected + ' ' + after + '</p>',
          item,
        );
        assert.equal(
          pg.render('p.\r\n  ' + left + '\r\n  ' + right),
          '<p>' + expected + '\n' + after + '</p>',
          item,
        );
        assert.equal(
          pg.render(':table\n  | ' + left + ' | ' + right + ' |'),
          '<table><tbody><tr><td>' +
            expected +
            '</td><td>' +
            after +
            '</td></tr></tbody></table>',
          item,
        );
      }
      const title = left + ' title)';
      assert.equal(parse.scanInlineGroup(title, 0), title.length, title);
    }
});

test('an unfinished term keeps its paired reading when only its title can close it', () => {
  const item = '?(x(\\@[)] *(\\@[))])';
  assert.equal(parse.scanInlineGroup('?(x(\\@[)]', 0), -1);
  assert.equal(parse.scanInlineGroup(item, 0), item.length);
  assert.equal(
    pg.render('p ' + item),
    '<p><abbr title="*(\\@[))]">x(@[)]</abbr></p>',
  );
});

test('a chain of recovered abbreviations preserves each following group', () => {
  const count = 24;
  const pairs = '?(\\@[)] '.repeat(count);
  const input = pairs + '*(\\@[)])';
  const html = '<abbr>@[</abbr>] '.repeat(count);
  assert.equal(parse.scanInlineGroup(input, 0), 6);
  assert.equal(
    pg.render('p ' + input),
    '<p>' + html + '<strong>@[)]</strong></p>',
  );
  const raw = lex('p ' + input);
  const expanded = parse.expandInline(raw);
  assert.equal(
    expanded.filter((t) => t.type === 'end-interpolation').length,
    count + 1,
  );
  assert.deepEqual(parse(raw), parse(expanded));
});

test('verbatim table heads have no influence on generated cell prose', () => {
  const content = '<strong>#{(}x)|y</strong>';
  for (const tag of ['td', 'th'])
    for (const title of ['ok', '!()', '#(i(a A)', '*(x'])
      for (const sep of ['|', '│', '║']) {
        const head = tag + '(title="' + title + '")';
        const expect = '<' + tag + ' title="' + title + '">';
        for (const previous of [false, true]) {
          const row = [
            sep,
            head,
            ...(previous ? ['first', sep] : []),
            '*(#{(}x)|y)',
            sep,
            'next',
            sep,
          ].join(' ');
          const current = previous ? 'td' : tag;
          const want =
            expect +
            (previous ? 'first</' + tag + '><td>' : '') +
            content +
            '</' +
            current +
            '><td>next</td>';
          assert.equal(
            pg.render(':table\n  ' + row),
            '<table><tbody><tr>' + want + '</tr></tbody></table>',
            row,
          );
        }
      }
});

test('a later table attribute cannot supply a closer to earlier cell prose', () => {
  const defs = 'references\n  r /r\n';
  for (const first of ['*(![r \\@[x])', '*(a \\@[x)']) {
    const html = pg.render(defs + 'p ' + first, {warnings: []}).slice(3, -4);
    for (const title of ['ok', 'foo]', 'x) ] )'])
      for (const sep of ['|', '||', '│', '║']) {
        const row = [sep, first, sep, 'td(title="' + title + '") ok', sep].join(
          ' ',
        );
        assert.equal(
          pg.render(defs + ':table\n  ' + row, {warnings: []}),
          '<table><tbody><tr><td>' +
            html +
            '</td><td title="' +
            title +
            '">ok</td></tr></tbody></table>',
          row,
        );
      }
  }
});

test('a head-like phrase inside a group is ordinary inline text', () => {
  for (const group of [
    '*(x | td(title="a") y)',
    '!(p left | th(title="a") right)',
    '*(x | td(title="a") y | th(title="b") z)',
    '*(x \\| td(title="a") y)',
    '*(x | td(title="a]") y)',
    '*(a (| td(title="a") | z))',
  ]) {
    const html = pg.render('p ' + group).slice(3, -4);
    assert.equal(
      pg.render(':table\n  | ' + group + ' | next |'),
      '<table><tbody><tr><td>' +
        html +
        '</td><td>next</td></tr></tbody></table>',
      group,
    );
  }
});

test('a group can close beyond a heading phrase without using any of its punctuation', () => {
  const defs = 'references\n  r /r\n';
  for (const head of [
    'td(title="hey")',
    'th(title="!(p alt)")',
    'td(title="a|b")',
  ])
    for (const content of [
      '![r \\@[example] left | ' + head + ' right]',
      '@[r \\@[example] left | ' + head + ' right]',
      '*(\\@[x) | ' + head + ' ]y)',
    ]) {
      const html = pg
        .render(defs + 'p ' + content, {warnings: []})
        .slice(3, -4);
      assert.equal(parse.scanInlineGroup(content, 0), content.length, content);
      assert.equal(
        pg.render(defs + ':table\n  | ' + content + ' | td(title="]") end |', {
          warnings: [],
        }),
        '<table><tbody><tr><td>' +
          html +
          '</td><td title="]">end</td></tr></tbody></table>',
        content,
      );
    }
});

test('every marker in a committed diagnostic keeps its own spelling and extent', () => {
  const defs = 'references\n  r /r\n';
  const first = '![r \\@[x]';
  for (const marker of ['#{!(}', '#{#(}', '#{(}', '#{*(}'])
    for (const later of ['#{x1}', '#{x#{1}', '#{!(}']) {
      const item = first + ' #(i(a A) ' + marker + ' ' + later + ' !(p) ])';
      const view = parse.prepareInlineText(item);
      assert.equal(view.scanInlineGroup(0), first.length, item);
      assert.equal(
        parse.escapeInlineInterpolations(view.text),
        view.text,
        item,
      );
      const raw = lex('p ' + view.text);
      for (const tokens of [raw, parse.expandInline(raw)])
        assert.throws(
          () => parse(tokens),
          {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE', column: 19},
          item,
        );
      for (const body of ['| ' + item + ' |', 'caption ' + item + '\n  | ok |'])
        assert.throws(
          () => pg.render(defs + ':table\n  ' + body, {warnings: []}),
          {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'},
          item,
        );
    }
});

test('generated marker roles belong to the final reference label', () => {
  const defs = 'references\n  r /r\n  k#{v} /key\n';
  for (const sigil of ['@', '!'])
    for (const text of ['', ' label']) {
      const key = sigil + '[k#{v}' + text + ']';
      const item = '@[r #{@[}] ' + key + ']';
      const generated = '@[r \\#{@[}] ' + key.replace('#{', '\\#{') + ']';
      const view = parse.prepareInlineText(item);
      assert.equal(view.text, generated);
      assert.equal(parse.escapeInlineInterpolations(view.text), generated);
      assert.equal(view.scanInlineGroup(0), item.length);
      assert.equal(parse.escapeInlineInterpolations(key), key);
      const html = '<a href="/r">#{@[}] ' + key + '</a>';
      const table = ':table\n  caption ' + item + '\n  | ' + item + ' | next |';
      const expected =
        '<table><caption>' +
        html +
        '</caption><tbody><tr><td>' +
        html +
        '</td><td>next</td></tr></tbody></table>';
      for (const body of [
        table,
        'mixin demo(v)\n  ' + table.replaceAll('\n', '\n  ') + '\n+demo(BOUND)',
      ]) {
        assert.equal(pg.render(defs + body, {warnings: []}), expected, body);
      }
    }
});

test('diagnostic evidence preserves an introducer at each expression head', () => {
  for (const gap of ['', ' '])
    for (const later of [
      '#(i#{x1} !(p))',
      '#(b#{v} !(p))',
      '#(b #{x1} !(p))',
    ]) {
      const source = '![r \\@[x] #(i(a A)' + gap + '#{!(} ' + later + ' ])';
      const generated = parse.prepareInlineText(source);
      const head = '![r \\@[x] #(i(a A)' + (gap || '| ') + '\\#{!\\(} ';
      const expected =
        head +
        later.replace(/([ib])(#\{)/, '$1| $2').replace('#{', '\\#{') +
        ' ])';
      assert.equal(generated.text, expected, source);
      assert.equal(generated.scanInlineGroup(0), 9, source);
      assert.throws(
        () => paragraph(generated.text),
        {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE', column: 19},
        source,
      );
    }
});

test('calls newly exposed in a generated label keep their own arguments', () => {
  const defs = 'references\n  r /r\n  k#{v} /key\nmixin ex(a)\n  b #{a}\n';
  const key = '@[k#{v}]';
  const label = '@[r #{@[}] ![k#{v} #(+ex(#{v}))]]';
  const generated = '@[r \\#{@[}] ![k\\#{v} #(+ex("\\#{v}"))]]';
  for (const prefix of ['', '🚲 #{intro} ', '📚 #{intro}\r\n   ']) {
    const s = prefix + label + ' ' + key;
    const view = parse.prepareInlineText(s);
    assert.equal(
      view.text,
      prefix.replace('#{', '\\#{') + generated + ' ' + key,
    );
    assert.equal(
      view.scanInlineGroup(prefix.length),
      prefix.length + label.length,
    );
    assert.equal(
      view.scanInlineGroup(prefix.length + label.length + 1),
      s.length,
    );
    assert.equal(parse.escapeInlineInterpolations(view.text), view.text);
  }
  const input =
    defs +
    'mixin demo(v)\n  :table\n    | ' +
    label +
    ' | ' +
    key +
    ' |\n+demo(BOUND)';
  assert.equal(
    pg.render(input, {warnings: []}),
    '<table><tbody><tr><td><a href="/r">#{@[}] ![k#{v} <b>#{v}</b>]</a></td><td><a href="/key">k#{v}</a></td></tr></tbody></table>',
  );
});

test('brackets in a complete following group cannot erase a literal title', () => {
  for (const example of ['\\@[x', '\\![x', '\\^[x', '\\@[q *(x]) t']) {
    const first = '?(\\@[)] ' + example + ')';
    const left = pg.render('p ' + first).slice(3, -4);
    assert.match(left, /<abbr title=/);
    for (const second of [
      '*(x])',
      '*(\\@[)])',
      '#(i(t="]"))',
      '!(p)(title="]")',
      '*(x)',
    ]) {
      const right = pg.render('p ' + second, {warnings: []}).slice(3, -4);
      const input = first + ' ' + second;
      assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
      const raw = lex('p 🚲 ' + input);
      const tokens = parse.expandInline(raw);
      assert.deepEqual(parse(raw), parse(tokens), input);
      assert.equal(
        tokens.find((t) => t.type === 'end-interpolation').loc.start.column,
        'p 🚲 '.length + first.length,
        input,
      );
      const render = (s) => pg.render(s, {warnings: []});
      assert.equal(
        render('p ' + input),
        '<p>' + left + ' ' + right + '</p>',
        input,
      );
      assert.equal(
        render('p.\r\n  ' + first + '\r\n  ' + second),
        '<p>' + left + '\n' + right + '</p>',
        input,
      );
      assert.equal(
        render(':table\n  | ' + first + ' | ' + second + ' |'),
        '<table><tbody><tr><td>' +
          left +
          '</td><td>' +
          right +
          '</td></tr></tbody></table>',
        input,
      );
    }
  }
});

test('an optional abbreviation title leaves every enclosing delimiter available', () => {
  const defs = 'references\n  r /r\n';
  const first = '?(\\@[)]';
  const left = '<abbr>@[</abbr>]';
  for (const [before, after, open, close] of [
    ['*(', ')', '<strong>', '</strong>'],
    ['#(b ~(', '))', '<b><del>', '</del></b>'],
    ['@(/ ', ')', '<a href="/">', '</a>'],
    ['@[r *(', ')]', '<a href="/r"><strong>', '</strong></a>'],
    ['*(v(', '))', '<strong>v(', ')</strong>'],
  ])
    for (const right of ['*(x)', 'plain', '!(p)', '#(i x)']) {
      const rest = pg.render('p ' + right, {warnings: []}).slice(3, -4);
      const item = before + first + ' ' + right + after;
      const body = open + left + ' ' + rest + close;
      assert.equal(parse.scanInlineGroup(item, 0), item.length, item);
      const html = (source) => pg.render(defs + source, {warnings: []});
      const raw = lex('p ' + item);
      assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), item);
      assert.equal(html('p ' + item), '<p>' + body + '</p>', item);
      assert.equal(
        html('p.\r\n  🚲 ' + before + first + '\r\n    ' + right + after),
        '<p>🚲 ' + body + '</p>',
        item,
      );
      assert.equal(
        html(':table\n  | ' + item + ' | next |'),
        '<table><tbody><tr><td>' +
          body +
          '</td><td>next</td></tr></tbody></table>',
        item,
      );
      const longer = before + first + ' ' + right + ')' + after;
      assert.equal(parse.scanInlineGroup(longer, 0), longer.length, longer);
      assert.equal(
        html('p ' + longer),
        '<p>' +
          open +
          '<abbr title="' +
          right +
          '">@[)]</abbr>' +
          close +
          '</p>',
        longer,
      );
    }
});

test('restoring a wrapper closer preserves the next child and its errors', () => {
  const prefix = '*(?(\\@[)] ';
  const first = prefix + '*(x))';
  for (const [tail, right] of [
    ['*(\\@[)])', '<strong>@[)]</strong>'],
    ['#(i(t=")"))', '<i t=")"></i>'],
  ]) {
    const input = first + ' ' + tail;
    assert.equal(parse.scanInlineGroup(input, 0), first.length, input);
    assert.equal(
      pg.render('p ' + input),
      '<p><strong><abbr>@[</abbr>] <strong>x</strong></strong> ' +
        right +
        '</p>',
      input,
    );
  }
  const bad = prefix + '#(i(a A) !(p)))';
  const tokens = lex('p ' + bad);
  for (const input of [tokens, parse.expandInline(tokens)])
    assert.throws(() => parse(input), {
      code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
      column: bad.indexOf('A') + 3,
    });
  assert.throws(() => pg.render(':table\n  | ' + bad + ' |'), {
    code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
  });
});

test('committed diagnostics retain marker spans across formatting and label readers', () => {
  const defs = 'references\n  r /r\n';
  const first = '![r \\@[x]';
  for (const [begin, end] of [
    ['*(', ')'],
    ['#(b ', ')'],
    ['@(/ ', ')'],
    ['@[r *(', ')]'],
    ['*(~(', '))'],
  ]) {
    const wrap = (child) =>
      first + ' ' + begin + '#{(} #(i(a A) ' + child + ') ]' + end;
    for (const child of ['!(p)', '#(img)']) {
      const item = wrap(child);
      const view = parse.prepareInlineText(item);
      assert.equal(parse.scanInlineGroup(item, 0), first.length, item);
      assert.equal(view.scanInlineGroup(0), first.length, item);
      assert.equal(view.text, item.replace('#{(}', '\\#{\\(}'), item);
      assert.equal(
        parse.escapeInlineInterpolations(view.text),
        view.text,
        item,
      );
      const raw = lex('p 🚲 ' + view.text);
      for (const stream of [raw, parse.expandInline(raw)])
        assert.throws(
          () => parse(stream),
          {
            code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
            column: 'p 🚲 '.length + view.text.indexOf('A') + 1,
          },
          item,
        );
      for (const body of ['| ' + item + ' |', 'caption ' + item + '\n  | ok |'])
        assert.throws(
          () => pg.render(defs + ':table\n  ' + body, {warnings: []}),
          {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'},
          item,
        );
    }
    const plain = wrap('*(p)');
    const generated = parse.prepareInlineText(plain);
    assert.equal(
      generated.scanInlineGroup(0),
      parse.scanInlineGroup(plain, 0),
      plain,
    );
    assert.ok(generated.scanInlineGroup(0) > first.length, plain);
    assert.match(
      pg.render(defs + ':table\n  | ' + plain + ' |', {warnings: []}),
      /<td><img src="\/r" alt=/,
      plain,
    );
  }
});

test('a disputed reference closing bracket cannot split a complete abbreviation', () => {
  const defs = 'references\n  r /r\n';
  const h = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const left of ['@[r \\@[x]', '@[r \\![x]', '@[r \\^[x]'])
    for (const right of ['?(\\@[)] \\@[x)', '?(\\![)] t)', '?(\\^[)] \\![x)']) {
      const label = h(left),
        title = h(right);
      assert.match(title, /<abbr title=/);
      const item = left + ' ' + right;
      assert.equal(parse.scanInlineGroup(item, 0), left.length, item);
      assert.equal(h(item), label + ' ' + title, item);
      assert.equal(
        h('*(' + item + ')'),
        '<strong>' + label + ' ' + title + '</strong>',
        item,
      );
      const first = '*(' + left + ')';
      for (const last of [right, '*(' + right + ')']) {
        const joined = first + ' ' + last;
        assert.equal(parse.scanInlineGroup(joined, 0), first.length, joined);
        assert.equal(h(joined), h(first) + ' ' + h(last), joined);
      }
      assert.equal(
        pg.render(defs + ':table\n  | ' + left + ' | ' + right + ' |', {
          warnings: [],
        }),
        '<table><tbody><tr><td>' +
          label +
          '</td><td>' +
          title +
          '</td></tr></tbody></table>',
        item,
      );
    }
});

test('a wrapper preserves the closing bracket of a complete rich label', () => {
  const defs = 'references\n  r /r\n';
  const h = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const child of ['?(\\@[)]', '*(\\@[)]', '~(\\![)]', '#(i \\^[)]']) {
    const item = '@[r \\@[x] ' + child;
    const html = h(item);
    assert.equal(parse.scanInlineGroup(item, 0), item.length, item);
    assert.match(html, /<\/a>$/);
    for (const tail of ['', ' *(q)', ' *(\\@[)])']) {
      const wrapped = '*(' + item + ')';
      const s = wrapped + tail;
      const after = tail ? ' ' + h(tail.slice(1)) : '';
      assert.equal(parse.scanInlineGroup(s, 0), wrapped.length, s);
      assert.equal(h(s), '<strong>' + html + '</strong>' + after, s);
      const raw = lex('p ' + s);
      assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), s);
    }
  }
});

test('balanced prose keeps the same complete children as a formatting wrapper', () => {
  const h = (s) => pg.render('p ' + s).slice(3, -4);
  for (const left of ['*(\\@[)])', '~(q v(\\@[)]))', '?(\\@[)] \\@[x)']) {
    const right = '?(\\@[)])';
    const pair = '~(' + left;
    const whole = pair + ' ' + right;
    const separate = h(pair) + ' ' + h(right);
    assert.equal(parse.scanInlineGroup(whole, 0), pair.length, whole);
    assert.equal(
      h('*(' + whole + ')'),
      '<strong>' + separate + '</strong>',
      whole,
    );
    const ordinary = '*(p(' + left + ' ' + right + ')';
    assert.equal(
      h(ordinary),
      '<strong>' +
        separate.replace('<del>', 'p(').replace('</del> ', ') ') +
        '</strong>',
      ordinary,
    );
  }
});

test('an earlier escape cannot shorten a complete following abbreviation', () => {
  const title = '?(\\@[)] t)';
  const full = '<abbr title="t">@[)]</abbr>';
  const render = (s) => pg.render('references\n  r /r\n' + s, {warnings: []});
  for (const left of [
    '*(\\@[x)',
    '#(i \\![x)',
    '@(/ \\^[x)',
    '*(\\@[*(a)x)',
    '*(~(\\@[)])',
    '@[r \\@[x] *(\\@[)]',
  ]) {
    const first = render('p ' + left).slice(3, -4);
    assert.equal(parse.scanInlineGroup(left, 0), left.length, left);
    const pair = left + ' ' + title;
    assert.equal(parse.scanInlineGroup(pair, 0), left.length, pair);
    assert.equal(
      parse.prepareInlineText(pair).scanInlineGroup(0),
      left.length,
      pair,
    );
    const raw = lex('p 🚲 ' + pair);
    const expanded = parse.expandInline(raw);
    assert.deepEqual(parse(raw), parse(expanded), pair);
    const second = expanded.find((t) => t.type === 'tag' && t.val === 'abbr');
    assert.equal(
      second.loc.start.column,
      'p 🚲 '.length + left.length + 4,
      pair,
    );
    assert.equal(
      render('p ' + pair),
      '<p>' + first + ' ' + full + '</p>',
      pair,
    );
    assert.equal(
      render('p.\r\n  🚲 ' + left + '\r\n  ' + title),
      '<p>🚲 ' + first + '\n' + full + '</p>',
      pair,
    );
    assert.equal(
      render('p ~(' + pair + ')'),
      '<p><del>' + first + ' ' + full + '</del></p>',
      pair,
    );
    assert.equal(
      render(':table\n  | ' + left + ' | ' + title + ' |'),
      '<table><tbody><tr><td>' +
        first +
        '</td><td>' +
        full +
        '</td></tr></tbody></table>',
      pair,
    );
  }
  const nested = '*(\\@[x) ' + title + '])';
  assert.equal(parse.scanInlineGroup(nested, 0), nested.length);
  assert.equal(
    render('p ' + nested),
    '<p><strong>@[x) ' + full + ']</strong></p>',
  );
  // No earlier close is available here. The abbreviation must leave
  // the final parenthesis for the outer element.
  assert.equal(
    render('p *(\\@[x] ' + title),
    '<p><strong>@[x] <abbr>@[</abbr>] t</strong></p>',
  );
});

test('a rich label recovers its child before splitting a later group', () => {
  const render = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  for (const child of ['*(\\@[)]', '#(i \\^[)]', '~(\\![q)]']) {
    const left = '@[r \\@[x] ' + child,
      first = render(left);
    assert.match(first, /<\/a>$/);
    for (const next of [
      '*(\\@[)])',
      '?(\\@[)])',
      '?(\\@[)] t)',
      '*(?(\\@[)] t))',
      '@(url \\@[)])',
      '#(i \\^[)])',
    ]) {
      assert.equal(parse.scanInlineGroup(next, 0), next.length, next);
      const pair = left + ' ' + next,
        expected = first + ' ' + render(next);
      assert.equal(parse.scanInlineGroup(pair, 0), left.length, pair);
      assert.equal(render(pair), expected, pair);
      assert.equal(
        render('*(p(' + pair + '))'),
        '<strong>p(' + expected + ')</strong>',
        pair,
      );
      const raw = lex('p 🚲 ' + pair);
      const tokens = parse.expandInline(raw);
      assert.equal(
        tokens.find((t) => t.type === 'end-ref-link').loc.start.column,
        'p 🚲 '.length + left.length,
        pair,
      );
      assert.deepEqual(parse(raw), parse(tokens), pair);
    }
  }
});

test('a complete following group can start inside a disputed term', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  for (const first of ['?(*(\\@[)])', '@[r \\@[x] ?(\\@[)]']) {
    const left = h(first);
    assert.equal(parse.scanInlineGroup(first, 0), first.length, first);
    for (const second of [
      '?(\\@[)] t)',
      '?(*(\\@[)]) t)',
      '?(word title)',
      '?(\\@[)])',
      '*(\\@[)])',
    ]) {
      const s = first + second,
        right = h(second);
      assert.equal(parse.scanInlineGroup(second, 0), second.length, s);
      assert.equal(parse.scanInlineGroup(s, 0), first.length, s);
      assert.equal(h(s), left + right, s);
      assert.equal(h('~(' + s + ')'), '<del>' + left + right + '</del>', s);
      const raw = lex('p ' + s);
      assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), s);
    }
  }
  const nested = '?(\\@[)]*(a) title)';
  assert.equal(parse.scanInlineGroup(nested, 0), nested.length);
  assert.equal(h(nested), '<abbr title="title">@[)]<strong>a</strong></abbr>');
});

test('a complete link between two wrappers cannot combine them', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  for (const left of [
    '~(*(\\@[)])',
    '~(?(\\@[)] t)',
    '~(@(/ \\@[)])',
    '#(b *(\\@[)])',
  ]) {
    const first = h(left);
    assert.equal(parse.scanInlineGroup(left, 0), left.length, left);
    for (const mid of ['@[r x]', '@[r \\@[x]']) {
      const link = h(mid);
      assert.equal(parse.scanInlineGroup(mid, 0), mid.length, mid);
      const last = '*(\\@[)])';
      const rest = mid + ' ' + last;
      assert.equal(parse.scanInlineGroup(rest, 0), mid.length, rest);
      assert.equal(h(rest), link + ' ' + h(last), rest);
      const joined = left + ' ' + rest;
      assert.equal(parse.scanInlineGroup(joined, 0), left.length, joined);
      assert.equal(h(joined), first + ' ' + link + ' ' + h(last), joined);
      const raw = lex('p ' + joined);
      assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), joined);
    }
  }
});

test('a following title protects its word as well as its final closer', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  const left = '@[r \\![x] ?(\\![)]';
  for (const depth of [1, 2, 4]) {
    const nested =
      '*(' +
      '('.repeat(depth) +
      '\\@[' +
      ')'.repeat(depth + 1) +
      ']' +
      ')'.repeat(depth + 1);
    const right = '?(' + nested + ' title)';
    const s = left + right;
    assert.equal(parse.scanInlineGroup(right, 0), right.length, right);
    const expected = h(left) + h(right);
    assert.equal(parse.scanInlineGroup(s, 0), left.length, s);
    assert.equal(h(s), expected, s);
    assert.equal(h('~(' + s + ')'), '<del>' + expected + '</del>', s);
  }
});

test('an abbreviation cannot pair an escape across the next complete term', () => {
  const h = (s) => pg.render('p ' + s, {warnings: []}).slice(3, -4);
  for (const left of [
    '?(\\@[)',
    '?(\\@[x)',
    '?(a\\![b)',
    '?(\\^[x)',
    '?(\\@[*(i)x)',
    '?(\\@[x\\)y)',
    '?(@(u)\\@[x)',
    '?(*(\\@[x)\\@[x)',
  ])
    for (const right of [
      '?(\\@[)] t)',
      '?(\\![)] title)',
      '?(\\^[)] \\@[x)',
      '?(\\@[)] *(q))',
    ]) {
      const a = h(left),
        b = h(right);
      assert.equal(parse.scanInlineGroup(left, 0), left.length, left);
      assert.equal(parse.scanInlineGroup(right, 0), right.length, right);
      assert.match(b, /<abbr title=/);
      for (const sep of ['', ' ', '|']) {
        const pair = left + sep + right;
        const expected = a + sep + b;
        assert.equal(parse.scanInlineGroup(pair, 0), left.length, pair);
        assert.equal(
          parse.prepareInlineText(pair).scanInlineGroup(0),
          left.length,
          pair,
        );
        assert.equal(h(pair), expected, pair);
        assert.equal(
          h('*(' + pair + ')'),
          '<strong>' + expected + '</strong>',
          pair,
        );
        const raw = lex('p 🚲 ' + pair);
        assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), pair);
      }
    }
  const left = '?(\\@[)',
    right = '?(\\@[)] t)';
  const src = 'p.\r\n  🚲 ' + left + right.replace(' ', '\r\n    ');
  const raw = lex(src),
    expanded = parse.expandInline(raw);
  assert.deepEqual(parse(raw), parse(expanded));
  assert.deepEqual(
    expanded
      .filter((t) => t.type === 'end-interpolation')
      .map((t) => t.loc.start),
    [
      {line: 2, column: 11},
      {line: 3, column: 6},
    ],
  );
  assert.equal(pg.render(src), '<p>🚲 ' + h(left) + h(right) + '</p>');
  // Here the example has its own closing bracket and the entire
  // nested abbreviation fits before the actual title separator.
  const nested = '?(\\@[x)?(\\@[)])] more)';
  assert.equal(parse.scanInlineGroup(nested, 0), nested.length);
  assert.equal(h(nested), '<abbr title="more">@[x)<abbr>@[)]</abbr>]</abbr>');
});

test('a bounded term keeps paired and unpaired examples inside a rich label', () => {
  const h = (s) => pg.render('references\n  r /r\n' + s, {warnings: []});
  for (const first of ['\\@[)]', '\\^[)]', '\\![)]', '*(\\@[)])'])
    for (const second of [
      '\\@[',
      '\\![x',
      '\\^[',
      '\\@[\\^[',
      ' \\@[',
      '\\![x title',
      '\\@[)]\\![',
    ]) {
      const term = '?(' + first + second + ')';
      const expected = h('p ' + term).slice(3, -4);
      assert.match(expected, /<abbr[^>]*>.*\)\]/);
      assert.equal(parse.scanInlineGroup(term, 0), term.length);
      for (const tail of [' y', '', ' ~(tail)'])
        for (const attrs of ['', '(title="T")']) {
          const label = '@[r ' + term + tail + ']',
            s = label + attrs;
          const html =
            '<a href="/r"' +
            (attrs ? ' title="T"' : '') +
            '>' +
            expected +
            tail.replace('~(tail)', '<del>tail</del>') +
            '</a>';
          assert.equal(parse.scanInlineGroup(s, 0), s.length, s);
          assert.equal(
            parse.prepareInlineText(s).scanInlineGroup(0),
            s.length,
            s,
          );
          const raw = lex('p 🚲 ' + s),
            expanded = parse.expandInline(raw);
          assert.deepEqual(parse(raw), parse(expanded), s);
          assert.equal(
            expanded.find((t) => t.type === 'end-ref-link').loc.start.column,
            'p 🚲 '.length + label.length,
            s,
          );
          assert.equal(h('p ' + s), '<p>' + html + '</p>', s);
          assert.equal(
            h(':table\n  | ' + s + ' | next |'),
            '<table><tbody><tr><td>' +
              html +
              '</td><td>next</td></tr></tbody></table>',
            s,
          );
        }
    }
  const src = 'p.\r\n  @[r ?(\\@[)]\\@[)\r\n  y](title="T")';
  assert.equal(
    h(src),
    '<p><a href="/r" title="T"><abbr>@[)]@[</abbr> y</a></p>',
  );
});

test('a hidden closer can release only its own part of a shared wrapper', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  for (const depth of [1, 2, 3, 5]) {
    const right =
      '@[r \\@[]*(' + '('.repeat(depth - 1) + '\\@[' + ')'.repeat(depth) + ']';
    assert.equal(parse.scanInlineGroup(right, 0), right.length, right);
    const rightHtml = h(right);
    for (const hidden of [0, 1, 2, 3]) {
      if (hidden >= depth) continue;
      const left = '~(\\@[' + ')'.repeat(hidden) + '])';
      const closers = ')'.repeat(depth);
      for (const nested of [false, true]) {
        const start = nested
          ? '*('.repeat(depth)
          : '*(' + '('.repeat(depth - 1);
        const open = nested
          ? '<strong>'.repeat(depth)
          : '<strong>' + '('.repeat(depth - 1);
        const close = nested
          ? '</strong>'.repeat(depth)
          : ')'.repeat(depth - 1) + '</strong>';
        const prefix = start + left;
        assert.equal(parse.scanInlineGroup(prefix, 0), -1, prefix);
        for (const sep of ['', ' ', ' | ']) {
          const s = prefix + sep + right + closers;
          const expected = open + h(left) + sep + rightHtml + close;
          assert.equal(parse.scanInlineGroup(s, 0), s.length, s);
          assert.equal(
            parse.prepareInlineText(s).scanInlineGroup(0),
            s.length,
            s,
          );
          assert.equal(h(s), expected, s);
          const raw = lex('p ' + s);
          assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), s);
        }
      }
    }
  }
  // With enough closers hidden, two complete groups can follow the
  // earlier exit. Keep the independent reading at every depth.
  for (const depth of [1, 2, 4]) {
    const closers = ')'.repeat(depth);
    const first = '*('.repeat(depth) + '~(\\@[' + closers + '])';
    const rest =
      '@[r \\@[]*(' + '('.repeat(depth - 1) + '\\@[' + closers + ']' + closers;
    const end = parse.scanInlineGroup(rest, 0);
    assert.equal(parse.scanInlineGroup(first, 0), first.length, first);
    assert.equal(parse.scanInlineGroup(rest, end), rest.length, rest);
    assert.equal(
      parse.scanInlineGroup(first + rest, 0),
      first.length,
      first + rest,
    );
    assert.equal(h(first + rest), h(first) + h(rest), first + rest);
  }
  const first = '~(\\@[)])',
    second = '@[r \\@[]*((\\@[))]';
  const prefix = '*((' + first;
  const pair = prefix + second + '))';
  const html = '<strong>(' + h(first) + h(second) + ')</strong>';
  assert.equal(
    pg.render('references\n  r /r\n:table\n  | ' + pair + ' |'),
    '<table><tbody><tr><td>' + html + '</td></tr></tbody></table>',
  );
  assert.equal(
    pg.render(
      'references\n  r /r\np.\r\n  ' + prefix + '\r\n  ' + second + '))',
    ),
    '<p>' + html.replace('</del>', '</del> ') + '</p>',
  );
  // Without that spare closer the earlier child does have to release one.
  assert.equal(
    h(prefix + second + ')'),
    '<strong>(<del>@[</del>])' + h(second) + '</strong>',
  );
});

test('only a spare bracket can pair an example across a proposed title', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  for (const word of ['?(\\@[)]', '?(*(\\@[)])'])
    for (const marker of ['\\@[', '\\^[', '\\![']) {
      const start = word + ' ' + marker + 'x)';
      const standalone = h(start);
      assert.match(standalone, /<abbr title=/);
      for (const tail of ['', ' y']) {
        const pair = marker + 'x)' + tail + ']';
        const joined = word + ' ' + pair;
        const expected = h(word) + ' ' + h(pair);
        assert.equal(
          parse.scanInlineGroup(joined, 0),
          parse.scanInlineGroup(word, 0),
          joined,
        );
        assert.equal(h(joined), expected, joined);
        assert.equal(
          h('*(' + joined + ')'),
          '<strong>' + expected + '</strong>',
          joined,
        );
        // Inside a link this bracket is required by the label. A second
        // free bracket allows both the label and the example to close.
        const label = '@[r ' + joined;
        assert.equal(
          h(label),
          '<a href="/r">' + standalone + tail + '</a>',
          label,
        );
        if (word.includes('*('))
          assert.equal(
            h(label + ']'),
            '<a href="/r">' + expected + '</a>',
            label,
          );
      }
    }
});

test('a quoted attribute cannot supply a bracket to an abbreviation', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  for (const term of [
    '?(\\@[)]\\@[)',
    '?(\\@[)] \\![x)',
    '?(*(\\@[)])\\^[x t)',
  ]) {
    const text = h(term);
    for (const [attrs, suffix] of [
      ['(title="]")', ' title="]"'],
      ['(data-foo="]]")', ' data-foo="]]"'],
      ['(title="T")', ' title="T"'],
    ]) {
      const s = '@[r ' + term + ' *(x])]' + attrs;
      assert.equal(parse.scanInlineGroup(s, 0), s.length, s);
      assert.equal(
        h(s),
        '<a href="/r"' + suffix + '>' + text + ' <strong>x]</strong></a>',
        s,
      );
    }
  }
});

test('a recovered parenthesis cannot release a required reference bracket', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  const left = '~(\\@[)])';
  for (const term of [
    '?(\\@[)]\\@[)',
    '?(\\@[)] \\![x)',
    '?(*(\\@[)])\\^[x t)',
  ]) {
    const start = '@[r *(' + left;
    assert.equal(parse.scanInlineGroup(start, 0), -1);
    const s = start + ' ' + term + ' y)]';
    const html =
      '<a href="/r"><strong>' + h(left) + ' ' + h(term) + ' y</strong></a>';
    assert.equal(h(s), html, s);
    assert.equal(h('~(' + s + ')'), '<del>' + html + '</del>', s);
    const raw = lex('p ' + s);
    assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), s);
  }
});

test('following words cannot take the closing bracket of the label being scanned', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  const first = '?(\\@[)] t)';
  for (const second of [
    '?(*(\\@[)])\\@[)',
    '?(*(\\@[)])\\![x)',
    '?(*(\\@[)])\\@[ title)',
  ]) {
    const s = '@[r ' + first + ' ' + second + ' y]';
    assert.equal(parse.scanInlineGroup(s, 0), s.length, s);
    assert.equal(
      h(s),
      '<a href="/r">' + h(first) + ' ' + h(second) + ' y</a>',
      s,
    );
  }
});

test('an unchanged abbreviation word keeps its boundary before more prose', () => {
  const h = (s) => pg.render('p ' + s, {warnings: []}).slice(3, -4);
  for (const word of ['?(\\@[)]\\@[)', '?(\\^[)]\\![x)', '?(*(\\@[)])\\^[)']) {
    const visible = h(word);
    for (const tail of ['] q', ' y]', '] q *(t)', ' *(x])', '] *(y)']) {
      assert.equal(
        parse.scanInlineGroup(word + tail, 0),
        word.length,
        word + tail,
      );
      assert.equal(
        h(word + tail),
        visible +
          (tail[0] === ']' ? '] ' : ' ') +
          h(tail.slice(tail[0] === ']' ? 2 : 1)),
        word + tail,
      );
    }
  }
});

test('a later nested escape releases its closer before shortening an earlier child', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  for (const count of [1, 2, 4]) {
    const term = '?(\\@[)]' + '\\!['.repeat(count) + ')';
    assert.equal(h(term), '<abbr>@[)]' + '!['.repeat(count) + '</abbr>');
    for (const tail of ['', ' y']) {
      const s = '@[r ' + term + tail + '](title="' + ']'.repeat(count) + '")';
      assert.equal(parse.scanInlineGroup(s, 0), s.length, s);
      assert.equal(
        h(s),
        '<a href="/r" title="' +
          ']'.repeat(count) +
          '">' +
          h(term) +
          tail +
          '</a>',
        s,
      );
    }
    const prefix = '*(@[r ~((~(\\@[)]) ';
    const s = prefix + term + '))])';
    assert.equal(
      h(s),
      '<strong><a href="/r"><del>(<del>@[)]</del> ' +
        h(term) +
        ')</del></a></strong>',
      s,
    );
  }
});

test('all titles share the same mandatory closing bracket while scanning a label', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  const first = '?(\\@[)] t)';
  for (const next of ['?(*(\\@[)]) \\@[)', '?(\\@[)] \\@[)'])
    for (const tail of [' y', '']) {
      const pair = first + ' ' + next + tail;
      const expected = h(first) + ' ' + h(next) + tail;
      for (const [a, b, start, end] of [
        ['', '', '', ''],
        ['*(', ')', '<strong>', '</strong>'],
        ['~((', '))', '<del>(', ')</del>'],
      ]) {
        const s = '@[r ' + a + pair + b + ']';
        assert.equal(
          h(s),
          '<a href="/r">' + start + expected + end + '</a>',
          s,
        );
      }
    }
});

test('an earlier link cannot shorten the child of a complete following link', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  for (const sigil of ['*', '~', '?'])
    for (const follow of ['*', '~', '?']) {
      const a = '@[r ' + sigil + '(\\@[)]',
        b = '@[r ' + follow + '(\\@[)])]';
      assert.equal(parse.scanInlineGroup(a, 0), a.length, a);
      assert.equal(parse.scanInlineGroup(b, 0), b.length, b);
      for (const gap of ['', ' ', ' | ']) {
        const pair = a + gap + b;
        assert.equal(parse.scanInlineGroup(pair, 0), a.length, pair);
        assert.equal(h(pair), h(a) + gap + h(b), pair);
        assert.equal(
          h('*(' + pair + ')'),
          '<strong>' + h(a) + gap + h(b) + '</strong>',
          pair,
        );
        const raw = lex('p ' + pair);
        assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), pair);
      }
    }
});

test('an optional title in a link cannot consume a later paired example', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  for (const term of ['?(\\@[)]', '?(*(\\@[)])'])
    for (const title of ['plain', '*(x)', '#(i x)'])
      for (const depth of [1, 2, 4]) {
        const first =
          '@[r ' +
          '*('.repeat(depth) +
          term +
          ' ' +
          title +
          ')'.repeat(depth) +
          ']';
        assert.equal(parse.scanInlineGroup(first, 0), first.length, first);
        for (const next of ['\\@[)]', '\\![))]', '\\^[))))]']) {
          const s = first + ' ' + next;
          assert.equal(parse.scanInlineGroup(s, 0), first.length, s);
          assert.equal(h(s), h(first) + ' ' + h(next), s);
        }
      }
});

test('an escaped example cannot take a bracket from a complete child link', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  for (const sigil of ['*', '?', '~', '#'])
    for (const count of [1, 2, 4]) {
      const word =
        (sigil === '#' ? '#(i ' : sigil + '(') +
        '\\@[)]' +
        '\\!['.repeat(count) +
        ')';
      const close = ']'.repeat(count);
      const title = '(title="' + close + '")';
      const link = '@[r ' + word + ']' + title;
      assert.equal(
        h(link),
        '<a href="/r" title="' + close + '">' + h(word) + '</a>',
        link,
      );
      const full = '@[r ' + (sigil === '#' ? '#(i ' : sigil + '(') + '\\@[)])]';
      for (const gap of ['', ' ', ' | ']) {
        const s = '*(\\@[x' + gap + full + ')';
        assert.equal(h(s), '<strong>@[x' + gap + h(full) + '</strong>', s);
      }
    }
});

test('a completed label child cannot lend punctuation across the label boundary', () => {
  const h = (s) =>
    pg.render('references\n  r /r\np ' + s, {warnings: []}).slice(3, -4);
  const first = '~(\\@[)])';
  for (const word of [
    '?(\\@[)] \\@[)',
    '?(\\^[)] \\![)',
    '?(*(\\@[)]) \\@[)',
  ]) {
    for (const tail of ['', ' y', ' *(x])']) {
      const pair = first + ' ' + word + tail;
      const s = '*(@[r ' + pair + '])';
      const html =
        h(first) + ' ' + h(word) + (tail ? ' ' + h(tail.slice(1)) : '');
      assert.equal(h(s), '<strong><a href="/r">' + html + '</a></strong>', s);
    }
  }
});

test('successive escaped titles keep their shared label and attached fields', () => {
  const defs = 'references\n  r /r\n';
  const h = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  const terms = ['?(\\@[)] \\@[)', '?(\\![)] \\^[)', '?(*(\\@[)]) \\![x)'];
  for (const first of terms)
    for (const last of terms) {
      const a = h(first),
        b = h(last);
      assert.match(a, /<abbr title=/);
      assert.match(b, /<abbr title=/);
      for (const gap of [' ', '', ' | '])
        for (const title of ['', 'T', ']']) {
          const label = '@[r ' + first + gap + last + ']';
          const attrs = title ? '(title="' + title + '")' : '';
          const s = label + attrs;
          const html =
            '<a href="/r"' +
            (title ? ' title="' + title + '"' : '') +
            '>' +
            a +
            gap +
            b +
            '</a>';
          assert.equal(parse.scanInlineGroup(s, 0), s.length, s);
          assert.equal(
            parse.prepareInlineText(s).scanInlineGroup(0),
            s.length,
            s,
          );
          assert.equal(h(s), html, s);
          const raw = lex('p 🚲 ' + s),
            expanded = parse.expandInline(raw);
          assert.deepEqual(parse(raw), parse(expanded), s);
          assert.equal(
            expanded.find((t) => t.type === 'end-ref-link').loc.start.column,
            'p 🚲 '.length + label.length,
            s,
          );
          assert.equal(
            pg.render(defs + ':table\n  |' + s + '|next|'),
            '<table><tbody><tr><td>' +
              html +
              '</td><td>next</td></tr></tbody></table>',
            s,
          );
        }
    }
  const t = terms[0];
  const folded =
    defs + 'p.\r\n  @[r ' + t + '\r\n  ' + t + '\r\n  ' + t + '](title="T")';
  const expected =
    '<a href="/r" title="T">' + [h(t), h(t), h(t)].join(' ') + '</a>';
  assert.equal(pg.render(folded), '<p>' + expected + '</p>');
  const raw = lex(folded),
    expanded = parse.expandInline(raw);
  assert.deepEqual(parse(raw), parse(expanded));
  assert.deepEqual(expanded.find((t) => t.type === 'end-ref-link').loc.start, {
    line: 6,
    column: 3 + t.length,
  });
});

test('a recovered label keeps its attributes before a complete sibling', () => {
  const defs = 'references\n  r /r\n';
  const h = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const open of ['*(', '~(', '#(i '])
    for (const title of [')', 'T']) {
      const link = '@[r ' + open + '\\@[)]';
      const a = link + '(title="' + title + '")';
      const left = h(a);
      assert.ok(left.includes(' title="' + title + '"'), a);
      for (const b of ['*(\\@[)])', '@[r *(\\@[)])]', '~(\\![)])']) {
        const right = h(b);
        for (const gap of ['', ' ', ' | ']) {
          const pair = a + gap + b;
          assert.equal(parse.scanInlineGroup(pair, 0), a.length, pair);
          assert.equal(
            parse.prepareInlineText(pair).scanInlineGroup(0),
            a.length,
            pair,
          );
          assert.equal(h(pair), left + gap + right, pair);
          assert.equal(
            h('~(' + pair + ')'),
            '<del>' + left + gap + right + '</del>',
            pair,
          );
          const raw = lex('p ' + pair),
            expanded = parse.expandInline(raw);
          assert.deepEqual(parse(raw), parse(expanded), pair);
          assert.equal(
            expanded.find((t) => t.type === 'end-ref-link').loc.start.column,
            link.length + 2,
            pair,
          );
        }
        assert.equal(
          pg.render(defs + ':table\n  |' + a + '|' + b + '|'),
          '<table><tbody><tr><td>' +
            left +
            '</td><td>' +
            right +
            '</td></tr></tbody></table>',
        );
        assert.equal(
          pg.render(defs + 'p.\r\n  ' + a + '\r\n  ' + b),
          '<p>' + left + '\n' + right + '</p>',
        );
      }
    }
  // An extra bracket outside both groups allows the longer label.
  const spare = '@[r *(\\@[)](title=")") *(\\@[)])]';
  assert.equal(parse.scanInlineGroup(spare, 0), spare.length);
  assert.equal(
    h(spare),
    '<a href="/r"><strong>@[)](title=")"</strong> <strong>@[)]</strong></a>',
  );
});

test('only a reachable label ending can own an attribute list', () => {
  const defs = 'references\n  r /r\n';
  const h = (s) => pg.render(defs + 'p ' + s).slice(3, -4);
  for (const depth of [1, 2, 4])
    for (const bracket of ['\\]', ']', 'x']) {
      const pre = '@[r *(' + '('.repeat(depth - 1);
      const word = '?(\\@[)] t)';
      const s =
        pre + word + ' ' + bracket + '(t=")")' + ')'.repeat(depth - 1) + ']';
      if (depth === 1 && bracket === ']') {
        assert.equal(parse.scanInlineGroup(s, 0), s.length - 1, s);
        assert.equal(
          h(s),
          '<a href="/r" t=")"><strong><abbr>@[</abbr>] t</strong> </a>]',
          s,
        );
        continue;
      }
      const expected =
        '<a href="/r"><strong>' +
        '('.repeat(depth - 1) +
        '<abbr title="t">@[)]</abbr> ' +
        bracket.at(-1) +
        '(t=")"' +
        ')'.repeat(depth - 1) +
        '</strong></a>';
      assert.equal(parse.scanInlineGroup(s, 0), s.length, s);
      assert.equal(parse.prepareInlineText(s).scanInlineGroup(0), s.length, s);
      assert.equal(h(s), expected, s);
      const raw = lex('p ' + s),
        expanded = parse.expandInline(raw);
      assert.deepEqual(parse(raw), parse(expanded));
      assert.deepEqual(
        expanded
          .filter((t) => t.type === 'end-interpolation')
          .map((t) => t.loc.start.column),
        [pre.length + word.length + 2, s.length + 1],
        s,
      );
      assert.equal(
        pg.render(defs + ':table\n  |' + s + '|'),
        '<table><tbody><tr><td>' + expected + '</td></tr></tbody></table>',
        s,
      );
    }
});

test('several completed children can each release a closer to the same prefix', () => {
  const h = (s) => pg.render('p ' + s).slice(3, -4);
  for (const depth of [2, 3, 4])
    for (const nested of [false, true]) {
      const child = '~(\\@[)])';
      const open = '*(' + (nested ? '*(' : '(').repeat(depth - 1);
      const right = '?(\\@[' + ')'.repeat(depth) + '] t)';
      const left = open + child.repeat(depth);
      const oneShort = open + child.repeat(depth - 1);
      assert.equal(parse.scanInlineGroup(left, 0), left.length, left);
      assert.equal(parse.scanInlineGroup(oneShort, 0), -1, oneShort);
      const first = h(left),
        second = h(right);
      assert.match(second, /<abbr title="t">/);
      for (const gap of [' ', '', ' | ']) {
        const s = left + gap + right;
        assert.equal(parse.scanInlineGroup(s, 0), left.length, s);
        assert.equal(
          parse.prepareInlineText(s).scanInlineGroup(0),
          left.length,
          s,
        );
        assert.equal(h(s), first + gap + second, s);
        const raw = lex('p ' + s);
        assert.deepEqual(parse(raw), parse(parse.expandInline(raw)));
        const full = oneShort + gap + right + ')'.repeat(depth);
        assert.equal(parse.scanInlineGroup(full, 0), full.length, full);
        assert.equal(
          h(full),
          '<strong>' +
            (nested ? '<strong>' : '(').repeat(depth - 1) +
            h(child).repeat(depth - 1) +
            gap +
            second +
            (nested ? '</strong>' : ')').repeat(depth - 1) +
            '</strong>',
          full,
        );
      }
      assert.equal(
        pg.render(':table\n  |' + left + '|' + right + '|'),
        '<table><tbody><tr><td>' +
          first +
          '</td><td>' +
          second +
          '</td></tr></tbody></table>',
      );
    }
});

test('an unfinished wrapper reserves its own closers after a titled abbreviation', () => {
  const defs = 'references\n  r /r\n';
  const h = (s) => pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
  for (const depth of [2, 3, 4])
    for (const nested of [false, true]) {
      const end = ')'.repeat(depth);
      const right = '@[r \\@[]*(' + '('.repeat(depth - 1) + '\\@[' + end + ']';
      for (const left of ['?(\\@[)] t)', '?(\\![)] x)', '~(\\@[)])']) {
        const prefix = '*(' + (nested ? '*(' : '(').repeat(depth - 1) + left;
        assert.equal(parse.scanInlineGroup(prefix, 0), -1, prefix);
        for (const gap of [' ', '', ' | ']) {
          const s = prefix + gap + right + end;
          const html =
            '<strong>' +
            (nested ? '<strong>' : '(').repeat(depth - 1) +
            h(left) +
            gap +
            h(right) +
            (nested ? '</strong>' : ')').repeat(depth - 1) +
            '</strong>';
          assert.equal(parse.scanInlineGroup(s, 0), s.length, s);
          assert.equal(
            parse.prepareInlineText(s).scanInlineGroup(0),
            s.length,
            s,
          );
          assert.equal(h(s), html, s);
          const raw = lex('p ' + s);
          assert.deepEqual(parse(raw), parse(parse.expandInline(raw)));
          assert.equal(
            pg.render(defs + ':table\n  |' + s + '|'),
            '<table><tbody><tr><td>' + html + '</td></tr></tbody></table>',
            s,
          );
        }
      }
    }
});
