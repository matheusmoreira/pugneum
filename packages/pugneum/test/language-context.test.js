'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const pg = require('../');

test('empty include yields under void elements follow their rendered content', () => {
  const options = {
    filename: '/virtual/entry.pg',
    resolve: () => '/virtual/icon.pg',
    read: () => Buffer.from('br\n  yield'),
  };
  for (const body of ['', '\n  //- note', '\n  |  '])
    assert.equal(pg.render('include icon.pg' + body, options), '<br>');
  assert.throws(() => pg.render('include icon.pg\n  em Visible', options), {
    code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    filename: '/virtual/icon.pg',
    line: 1,
  });
});

test('mixin padding locates Unicode separators before quoted arguments', () => {
  for (const padding of ['\u00a0', '\u202f', '\u200b']) {
    for (const source of [
      '+show(' + padding + '"two words")',
      '\ufeff+show(one \t' + padding + '"two words")',
      'p 🪴 #(+show(one ' + padding + '"caption ( two"))',
      '\ufeffp.\r\n  #(+show(one\r\n    ' + padding + '"caption ) two"))',
    ]) {
      const lines = source.split(/\r?\n/);
      assert.throws(() => lex(source, {filename: 'padding.pg'}), {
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
  assert.deepEqual(lex('+show(one \t"two words")')[0].args, [
    'one',
    'two words',
  ]);
  assert.throws(() => lex('+show("one"x \u00a0"two")'), {
    code: 'PUGNEUM:INVALID_MIXIN_ARGUMENT',
    column: 12,
  });
});
