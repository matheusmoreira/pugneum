'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const walk = require('pugneum-walker');
const pg = require('../');

function paragraph(content) {
  const source = 'p ' + content;
  const options = {filename: 'example.pg', source, mixinContext: ['def']};
  return parse(lex(source, options), options).nodes[0].block;
}

// Use the actual independent parse as the oracle. The one additional
// restriction is checked against the full compiler below.
function independentExpression(source) {
  let body;
  try {
    body = paragraph(source);
  } catch (error) {
    assert.match(error.code, /^PUGNEUM:/);
    return false;
  }
  let valid = true;
  walk(body, (node) => {
    if (node.type === 'Mixin' && node.call && node.attrs.length) valid = false;
  });
  return valid;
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
