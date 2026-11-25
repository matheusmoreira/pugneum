'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const render = require('pugneum-renderer');
const pg = require('../');

function assertBoth(source, expected) {
  const options = {filename: 'slots.pg', source, warnings: []};
  assert.equal(render(parse(lex(source, options), options), options), expected);
  assert.equal(pg.render(source, {...options, warnings: []}), expected);
}

test('given retains caller presence throughout named-slot composition', () => {
  const declaration = [
    'mixin card(value)',
    '  given slot',
    '    p before-#{value}',
    '  block slot',
    '    given slot',
    '      p inside-#{value}',
    '    given other',
    '      p other-#{value}',
    '    p default-#{value}',
    '  given slot',
    '    p after-#{value}',
    '  block other',
    'mixin caller(value)',
    '  +card(callee)',
  ];
  for (const mode of ['omitted', 'block', 'append', 'prepend']) {
    for (const empty of [false, true]) {
      const source = declaration.slice();
      if (mode !== 'omitted') {
        source.push('    ' + mode + ' slot');
        if (!empty) source.push('      p #{value}');
      }
      source.push('    block other', '+caller(caller)');
      const defaultBody =
        (mode === 'omitted' ? '' : '<p>inside-callee</p>') +
        '<p>other-callee</p><p>default-callee</p>';
      const caller = empty ? '' : '<p>caller</p>';
      const body =
        mode === 'block'
          ? caller
          : mode === 'append'
          ? defaultBody + caller
          : mode === 'prepend'
          ? caller + defaultBody
          : defaultBody;
      assertBoth(
        source.join('\n'),
        mode === 'omitted'
          ? body
          : '<p>before-callee</p>' + body + '<p>after-callee</p>',
      );
    }
  }
});
