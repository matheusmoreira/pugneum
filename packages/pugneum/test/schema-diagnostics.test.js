'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const {test} = require('node:test');
const walk = require('pugneum-walker');
const render = require('pugneum-renderer');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const filter = require('pugneum-filterer');
const link = require('pugneum-linker');
const pg = require('../');

test('folded inline filters report columns in the actual joined input', () => {
  const filename = 'page.pg';
  assert.throws(() => pg.render('div.\n  #(:table A\n  B|||C)', {filename}), {
    code: 'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT',
    filename: '<filter table input from page.pg:2:5>',
    source: 'A B|||C',
    line: 1,
    column: 4,
  });
  const source = 'div.\n  #(:table A B|||C)';
  assert.throws(() => pg.render(source, {filename}), {
    code: 'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT',
    filename,
    source,
    line: 2,
    column: 15,
  });
});

test('chained include diagnostics identify the actual filter input', () => {
  const filename = '/virtual/page.pg';
  const read = () => 'A & B ||| C';
  for (const chain of ['table', 'table:identity', 'table:text']) {
    const changed = chain === 'table:text';
    assert.throws(
      () =>
        pg.render('include:' + chain + ' rows.txt', {
          filename,
          read,
          filters: {identity: {type: 'html', filter: (text) => text}},
        }),
      {
        code: 'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT',
        filename: changed
          ? '<filter table input from /virtual/page.pg:1:8>'
          : path.resolve('/virtual/rows.txt'),
        line: 1,
        column: changed ? 11 : 7,
        source: changed ? 'A &amp; B ||| C' : read(),
      },
    );
  }
  const code = '// region x\nlet a = 2;\n// endregion other';
  const filters = {
    prefix: {type: 'html', filter: (text) => 'one\ntwo\n' + text},
  };
  assert.throws(
    () =>
      pg.render('include:code(region=x):prefix x.js', {
        filename,
        read: () => code,
        filters,
      }),
    {
      code: 'PUGNEUM:INVALID_CODE_REGION',
      filename: '<filter code input from /virtual/page.pg:1:8>',
      line: 5,
      column: 1,
      source: 'one\ntwo\n' + code,
    },
  );
});

test('excessive depth after assembly or mixin expansion has a located diagnostic', () => {
  const chain = 'div: '.repeat(walk.MAX_AST_DEPTH / 4);
  const body = '  ' + chain + '| Body';
  const filename = '/virtual/page.pg';
  for (const [source, line, layout] of [
    ['include layout.pg\n' + body, 2, chain + 'yield'],
    [
      'include layout.pg\n  include layout.pg\n    include layout.pg\n      p Body',
      1,
      chain + 'yield',
    ],
    ['extends layout.pg\nblock content\n' + body, 3, chain + 'block content'],
    [
      [
        'mixin inner',
        body,
        'mixin outer',
        '  ' + chain + '+inner',
        '+outer',
      ].join('\n'),
      2,
    ],
  ]) {
    assert.throws(
      () => pg.render(source, {filename, read: () => layout}),
      (error) => {
        const record = error.toJSON();
        assert.equal(record.code, 'PUGNEUM:INVALID_AST');
        assert.equal(record.location.filename, filename);
        assert.equal(record.location.line, line);
        assert.equal(error.source, source);
        return true;
      },
    );
  }
});

test('active expansion counts nested slots but releases sibling calls', () => {
  // 255 calls and their default blocks take 510 levels, leaving two for p and its text.
  function chain(leaf) {
    const declarations = Array.from(
      {length: 255},
      (_, i) =>
        'mixin m' + i + '\n  block body\n    ' + (i ? '+m' + (i - 1) : leaf),
    );
    return declarations.join('\n') + '\n+m254\n+m254';
  }
  assert.equal(pg.render(chain('p Text')), '<p>Text</p><p>Text</p>');
  const source = chain('div: p Text');
  assert.throws(() => pg.render(source, {filename: 'deep.pg'}), {
    code: 'PUGNEUM:NESTING_TOO_DEEP',
    filename: 'deep.pg',
    line: 3,
    source,
  });
});

test('each call owns the given body retained by a comment after filtering', () => {
  for (const buffer of [true, false])
    for (const supplied of [false, true])
      for (const calls of [1, 2]) {
        const source =
          // An unbuffered comment alone cannot declare a caller slot.
          'mixin box\n  block slot\n  p Hello' +
          ('\n+box' + (supplied ? '\n  block slot' : '')).repeat(calls);
        const doc = parse(lex(source));
        doc.nodes[0].block.nodes.unshift({
          type: 'BlockComment',
          val: '',
          buffer,
          block: parse(lex('given slot\n  :content'), {
            mixinContext: ['def'],
          }),
        });
        filter(doc, {content: {type: 'html', filter: () => '<i>hidden</i>'}});
        const comment = buffer
          ? '<!--' + (supplied ? '<i>hidden</i>' : '') + '-->'
          : '';
        const expected = (comment + '<p>Hello</p>').repeat(calls);
        walk.validate(doc, {allowAliases: false});
        for (const stage of [link, link.resolve]) {
          const result = stage(structuredClone(doc));
          walk.validate(result, {allowAliases: false});
          assert.equal(render(result), expected);
          if (buffer) continue;
          const bodies = new Set();
          walk(result, (node) => {
            if (node.type === 'Given') bodies.add(node.block);
          });
          assert.equal(bodies.size, calls);
        }
      }
});

test('mixin parameter coordinates are optional diagnostic hints, not validated metadata', () => {
  for (const mode of ['data', 'getter', 'throwing', 'absent']) {
    for (const consume of [walk.validate, render]) {
      const parameter = {name: 'value'};
      let metadataReads = 0;
      for (const [field, value] of [
        ['filename', 'foreign.pg'],
        ['line', 83],
        ['column', 12],
      ]) {
        if (mode === 'absent') continue;
        Object.defineProperty(
          parameter,
          field,
          mode !== 'data'
            ? {
                get() {
                  metadataReads++;
                  if (mode === 'throwing')
                    throw new Error('parameter ' + field + ' unavailable');
                  return value;
                },
              }
            : {value},
        );
      }
      const declaration = {
        type: 'Mixin',
        name: 'example',
        call: false,
        args: [parameter],
        block: {type: 'Block', nodes: []},
        filename: 'main.pg',
        line: 3,
        column: 2,
      };
      const sources = {
        'foreign.pg': 'Parameter source',
        'main.pg': 'Declaration source',
      };
      if (consume === render)
        assert.throws(() => render(declaration, {sources}), {
          code: 'PUGNEUM:UNRESOLVED_AST_NODE',
        });
      else consume(declaration, {sources});
      assert.equal(metadataReads, 0);
      parameter.name = 42;
      const ownLocation = mode === 'data' || mode === 'getter';
      assert.throws(
        () => consume(declaration, {sources}),
        (failure) => {
          assert.match(failure.code, /(?:^|:)INVALID_AST$/);
          assert.equal(
            failure.filename,
            ownLocation ? 'foreign.pg' : 'main.pg',
          );
          assert.equal(failure.line, ownLocation ? 83 : 3);
          assert.equal(failure.column, ownLocation ? 12 : 2);
          if (consume === render)
            assert.equal(failure.source, sources[failure.filename]);
          assert.match(failure.message, /\.args\[0\]\.name/);
          return true;
        },
      );
      assert.equal(
        metadataReads,
        mode === 'getter' || mode === 'throwing' ? 3 : 0,
      );
    }
  }
});
