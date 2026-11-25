'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const render = require('pugneum-renderer');
const pg = require('../');
const link = require('pugneum-linker');

function assertBoth(source, expected) {
  const options = {filename: 'slots.pg', source, warnings: []};
  assert.equal(render(parse(lex(source, options), options), options), expected);
  assert.equal(pg.render(source, {...options, warnings: []}), expected);
}

test('source-only comments do not count as unnamed mixin content', () => {
  const declaration = 'mixin card\n  block title\n';
  for (const annotation of [
    '  //- note\n',
    '  //- note\n    +missing\n    #{outside}\n',
  ]) {
    const source =
      declaration + '+card\n' + annotation + '  block title\n    p Title';
    assertBoth(source, '<p>Title</p>');
  }
  const options = {filename: 'opaque.pg', warnings: []};
  const ast = parse(
    lex(
      declaration +
        '+card\n  //- note\n    ignored\n  block title\n    p Title',
      options,
    ),
    options,
  );
  ast.nodes[1].block.nodes[0].block.nodes = [
    {type: 'Variable', name: 'outside', line: 4, filename: 'opaque.pg'},
  ];
  assert.equal(render(ast, options), '<p>Title</p>');
  assert.equal(render(link.resolve(ast, options), options), '<p>Title</p>');

  const library = fs.readFileSync(
    path.join(__dirname, '../../mixins/quote.pg'),
    'utf8',
  );
  assertBoth(
    library +
      '\n+linked-citation(/book)\n  //- editorial note\n  block title\n    | Book',
    '<cite><a href="/book">Book</a></cite>',
  );

  const source =
    declaration + '+card\n  // visible\n  block title\n    p Title';
  for (const run of [
    () => render(parse(lex(source)), {warnings: []}),
    () => pg.render(source, {warnings: []}),
  ])
    assert.throws(
      run,
      (err) => err.code === 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
    );
});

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
