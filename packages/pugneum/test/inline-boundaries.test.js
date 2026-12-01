'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const pg = require('../');

test('only a quote at the start of a mixin argument groups its text', () => {
  const definition = 'mixin label(name title)\n  span #{name} / #{title}\n';
  const args = `O'Reilly "Guide (A)"`;
  const call = '+label(' + args + ')';
  const inline = '#(' + call + ')';
  const expected = "<span>O'Reilly / Guide (A)</span>";
  assert.deepEqual(lex(call)[0].args, ["O'Reilly", 'Guide (A)']);
  assert.equal(pg.render(definition + call), expected);
  assert.equal(lex.scanInlineGroup(inline, 0), inline.length);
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
    assert.throws(() => lex(source), {
      code: 'PUGNEUM:INVALID_MIXIN_ARGUMENT',
      line: lines.length,
      column: lines.at(-1).indexOf("O'Reilly") + 1,
      source,
    });
  }
});
