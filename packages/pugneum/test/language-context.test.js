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

test('reference labels allow standalone escaped openers before their own closing bracket', () => {
  const refs = 'references\n  guide /guide\n';
  for (const sigil of ['@', '!', '^']) {
    const item = '@[guide 🪴 Type \\' + sigil + '[ here | now]';
    const html = '<a href="/guide">🪴 Type ' + sigil + '[ here | now</a>';
    assert.equal(
      parse.scanInlineGroup('pre ' + item + ' rest', 4),
      4 + item.length,
    );
    assert.equal(pg.render(refs + 'p ' + item), '<p>' + html + '</p>');
    assert.equal(
      pg.render(':table\n  | ' + item.replace('|', '\\|') + ' | next |'),
      '<table><tbody><tr><td>' +
        item +
        '</td><td>next</td></tr></tbody></table>',
    );

    const source =
      '\ufeff' +
      (
        refs +
        'p.\n  ' +
        item.replace(' here', '\n    here') +
        '\n  Next'
      ).replaceAll('\n', '\r\n');
    assert.equal(pg.render(source), '<p>' + html + '\nNext</p>');
    const tokens = expandedTokens(source);
    assert.deepEqual(tokens.find((t) => t.type === 'end-ref-link').loc.start, {
      line: 5,
      column: 15,
    });
    assert.deepEqual(tokens.find((t) => t.val === 'Next').loc.start, {
      line: 6,
      column: 3,
    });
  }
  assert.equal(parse.scanInlineGroup('@[guide Type \\![ here', 0), -1);
  assert.throws(() => expandedTokens('p @[guide Type \\![ here'), {
    code: 'PUGNEUM:NO_END_BRACKET',
    line: 1,
    column: 3,
  });
});

test('adjacent reference labels distinguish escaped closers from nested brackets', () => {
  const refs = 'references\n  r /r\n';
  const cases = [
    ...Array(32).fill(['@[r \\![ here]', '![ here']),
    ['@[r \\![first] \\@[ here]', '![first', ' @[ here]'],
    ['@[r \\![first\\] \\@[ here]', '![first] @[ here'],
    ['@[r \\![ first \\@[ second]', '![ first @[ second'],
    ['@[r @[nested \\![ here] end]', '@[nested ![ here] end'],
    [
      '@[r \\@[label] and #(kbd \\![ here)]',
      '@[label',
      ' and <kbd>![ here</kbd>]',
    ],
    [
      '@[r \\@[label\\] and #(kbd \\![ here)]',
      '@[label] and <kbd>![ here</kbd>',
    ],
    ['@[r \\^[pair ) done] end]', '^[pair ) done', ' end]'],
    ['@[r \\^[pair ) done\\] end]', '^[pair ) done] end'],
  ];
  for (const folded of [true, false]) {
    const source =
      (folded ? 'p.\n  ' : 'p ') +
      cases.map(([item]) => item).join(folded ? '\n  ' : ' ');
    const html = cases
      .map(([, label, tail = '']) => '<a href="/r">' + label + '</a>' + tail)
      .join(folded ? '\n' : ' ');
    assert.equal(pg.render(refs + source), '<p>' + html + '</p>');
  }
  assert.equal(
    pg.render(refs + 'p ![r \\![paired] alt]'),
    '<p><img src="/r" alt="![paired"> alt]</p>',
  );
  assert.equal(
    pg.render(refs + 'p ![r \\![paired\\] alt]'),
    '<p><img src="/r" alt="![paired] alt"></p>',
  );
});

test('empty include yields under void elements follow their rendered content', () => {
  const options = {
    filename: '/virtual/entry.pg',
    read: () => Buffer.from('br\n  yield'),
  };
  for (const body of ['', '\n  //- note', '\n  |  '])
    assert.equal(pg.render('include icon.pg' + body, options), '<br>');
  assert.throws(() => pg.render('include icon.pg\n  em Visible', options), {
    code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    filename: path.resolve('/virtual/icon.pg'),
    line: 1,
  });
});

test('mixin padding locates Unicode separators before quoted arguments', () => {
  for (const padding of ['\u00a0', '\u202f', '\u200b']) {
    for (const source of [
      '+show(' + padding + '"two words")',
      '\ufeff+show(one  ' + padding + '"two words")',
      'p 🪴 #(+show(one ' + padding + '"caption ( two"))',
      '\ufeffp.\r\n  #(+show(one\r\n    ' + padding + '"caption ) two"))',
    ]) {
      const lines = source.split(/\r?\n/);
      assert.throws(() => expandedTokens(source, {filename: 'padding.pg'}), {
        code: 'PUGNEUM:NON_ASCII_WHITESPACE',
        filename: 'padding.pg',
        line: lines.length,
        column: lines.at(-1).indexOf(padding) + 1,
        source,
      });
    }
    assert.deepEqual(lex('+show("two' + padding + 'words")')[0].args, [
      'two' + padding + 'words',
    ]);
  }
  assert.deepEqual(lex('+show(one  "two words")')[0].args, [
    'one',
    'two words',
  ]);
  assert.throws(() => lex('+show("one"x \u00a0"two")'), {
    code: 'PUGNEUM:INVALID_MIXIN_ARGUMENT',
    column: 12,
  });
});
