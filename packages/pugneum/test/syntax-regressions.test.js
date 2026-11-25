'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const pg = require('../');

test('quoted boolean attribute names compose with following attributes', () => {
  for (const quote of ['"', "'"])
    for (const separator of [' ', '\t', '\n'])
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

test('attribute-name validation agrees with quoted lexing for structural whitespace', () => {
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
    assert.strictEqual(
      lex.isValidAttributeName(name),
      false,
      JSON.stringify(name),
    );
    assert.throws(() => lex(`p("${name}"=value)`), {
      code: 'PUGNEUM:NON_ASCII_WHITESPACE',
    });
  }
  for (const name of ['data-value', 'xml:lang', 'café', '漢字']) {
    assert.strictEqual(lex.isValidAttributeName(name), true);
    assert.strictEqual(
      lex(`p("${name}"=value)`).find((token) => token.type === 'attribute')
        .name,
      name,
    );
  }
});
