'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const link = require('pugneum-linker');
const render = require('pugneum-renderer');
const walk = require('pugneum-walker');
const pg = require('../');

test('void formatting survives included and filter-generated block grouping', () => {
  const group = (nodes) => ({type: 'Block', nodes});
  for (const source of ['', '|  ', '| \t'])
    assert.equal(
      pg.render('br\n  include child.pg', {
        filename: '/virtual/entry.pg',
        resolve: () => '/virtual/child.pg',
        read: () => Buffer.from(source),
      }),
      '<br>',
    );
  for (const [nodes, generated, substantive] of [
    [[], '', false],
    [[{type: 'Text', val: ' \t\r\n\f '}], '|  \t', false],
    [[{type: 'Text', val: '\u00a0'}], '| \u00a0', true],
    [[{type: 'Tag', name: 'span', attrs: [], block: group([])}], 'span', true],
  ]) {
    const ast = parse(lex('br'));
    ast.nodes[0].block = group([group(nodes)]);
    const plugin = {type: 'pugneum', filter: () => generated};
    for (const compile of [
      () => render(link.resolve(ast)),
      () => pg.render('br\n  :group', {filters: {group: plugin}}),
    ]) {
      if (substantive)
        assert.throws(compile, {code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT'});
      else assert.equal(compile(), '<br>');
    }
  }
});

test('public AST value edits supersede retained interpolation source', () => {
  for (let count = 0; count <= 5; count++) {
    const value = '\\'.repeat(count) + '#{x}';
    for (const reference of [false, true]) {
      const source = reference
        ? `references\n  r "${value}"\nmixin show(x)\n  p @[r Link]\n+show(Value)`
        : `mixin show(x)\n  div(data-x="${value}")\n+show(Value)`;
      const options = {source, lex, parse, warnings: []};
      const original = parse(lex(source), options);
      const originalJson = JSON.stringify(original);
      const renderPipeline = (ast) => render(link(load(ast, options), options));
      const expectedValue =
        '\\'.repeat(Math.floor(count / 2)) + (count % 2 ? '#{x}' : 'Value');
      assert.strictEqual(
        renderPipeline(original),
        reference
          ? `<p><a href="${expectedValue}">Link</a></p>`
          : `<div data-x="${expectedValue}"></div>`,
      );

      for (const replacement of ['replacement', '#{x}', '\\#{x}']) {
        if (replacement === '\\'.repeat(Math.ceil(count / 2)) + '#{x}')
          continue;
        const transformed = walk(
          original,
          (node) => {
            if (node.type === 'References')
              node.definitions[0].url = replacement;
            if (node.type === 'Tag' && node.name === 'div')
              node.attrs[0].val = replacement;
          },
          {clone: true},
        );
        const outputValue =
          replacement === '#{x}'
            ? 'Value'
            : replacement === '\\#{x}'
            ? '#{x}'
            : replacement;
        const expected = reference
          ? `<p><a href="${outputValue}">Link</a></p>`
          : `<div data-x="${outputValue}"></div>`;
        assert.strictEqual(renderPipeline(transformed), expected);
        if (!reference) assert.strictEqual(render(transformed), expected);
        assert.strictEqual(JSON.stringify(original), originalJson);
      }
    }
  }
});
