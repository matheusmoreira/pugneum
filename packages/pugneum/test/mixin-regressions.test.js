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

test('included and filter-generated Blocks preserve named caller contributions', () => {
  for (const mixed of [false, true]) {
    const declaration =
      'mixin card\n  given title\n    header\n      block title\n        | D\n' +
      (mixed ? '  block\n' : '');
    const fragment =
      'prepend title\n  | P1\nappend title\n  | A1\nprepend title\n  | P2' +
      (mixed ? '\np Body' : '');
    const expected = '<header>P2P1DA1</header>' + (mixed ? '<p>Body</p>' : '');
    const inline =
      declaration +
      '+card\n' +
      fragment
        .split('\n')
        .map((line) => '  ' + line)
        .join('\n');
    assertBoth(inline, expected);
    const ast = parse(lex(inline));
    ast.nodes[1].block.nodes = [
      {
        type: 'Block',
        nodes: [{type: 'Block', nodes: ast.nodes[1].block.nodes}],
      },
    ];
    const original = structuredClone(ast);
    assert.equal(render(ast, {warnings: []}), expected);
    assert.equal(render(link.resolve(ast, {warnings: []})), expected);
    assert.deepEqual(ast, original);

    for (const nested of [false, true]) {
      const files = {
        'fragment.pg': fragment,
        'outer.pg': 'include fragment.pg',
      };
      assert.equal(
        pg.render(
          declaration +
            '+card\n  include ' +
            (nested ? 'outer.pg' : 'fragment.pg'),
          {
            filename: '/virtual/caller.pg',
            warnings: [],
            resolve: (filename) => path.resolve('/virtual', filename),
            read: (filename) => files[path.basename(filename)],
          },
        ),
        expected,
      );
    }
    for (const type of ['pugneum', 'syntax']) {
      assert.equal(
        pg.render(declaration + '+card\n  :contributions\n    ignored', {
          filename: 'filters.pg',
          warnings: [],
          filters: {
            contributions: {
              type,
              filter: () =>
                type === 'pugneum'
                  ? fragment
                  : [{type: 'Block', nodes: parse(lex(fragment)).nodes}],
            },
          },
        }),
        expected,
      );
    }
  }
});

test('caller classification stops at tags and nested mixin calls', () => {
  const source =
    'mixin helper\n  block title\nmixin card\n  block title\n    | D\n  block\n+card\n  section\n    block title\n      | Tagged\n  +helper\n    block title\n      | Nested';
  assertBoth(source, 'D<section>Tagged</section>Nested');
});

test('the shipped figure accepts an included caption contribution', () => {
  const figure = fs.readFileSync(
    path.join(__dirname, '../../mixins/figure.pg'),
    'utf8',
  );
  assert.equal(
    pg.render(figure + '\n+figure\n  p Body\n  include caption.pg', {
      filename: '/virtual/figure.pg',
      warnings: [],
      resolve: () => '/virtual/caption.pg',
      read: () => 'block caption\n  | Caption',
    }),
    '<figure><p>Body</p><figcaption>Caption</figcaption></figure>',
  );
});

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
