'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const link = require('pugneum-linker');
const filter = require('pugneum-filterer');
const render = require('pugneum-renderer');
const pg = require('../');

test('public stages pass a plain page forward without copying it', () => {
  const source = 'p Ready';
  const options = {lex, parse, source, filename: 'page.pg'};
  const input = parse(lex(source, options), options);
  const tag = input.nodes[0];
  const loaded = load(input, options);
  const assembled = link.assemble(loaded, options);
  const filtered = filter(assembled, {}, options);
  const resolved = link.resolve(filtered, options);
  assert.equal(resolved.nodes[0], tag);
  assert.equal(render(resolved, options), '<p>Ready</p>');
});

test('a failed page can be compiled from cached input with a fresh tree', () => {
  let reads = 0;
  const source = 'include child.pg\ninclude child.pg';
  const filename = path.resolve('/pages/child.pg');
  const child = 'p\n  :custom\n    value';
  const options = {
    filename: path.resolve('/pages/root.pg'),
    resolve: () => filename,
    read() {
      reads++;
      return child;
    },
    dependencyCache: new Map(),
    warnings: [],
  };
  let calls = 0;
  const custom = {
    type: 'html',
    filter(input, attrs, context) {
      assert.equal(context.invocation.filename, filename);
      assert.equal(context.body.source, child);
      if (++calls === 2) throw Error('stop here');
      return '<i>' + input + calls + '</i>';
    },
  };
  assert.throws(() => pg.render(source, {...options, filters: {custom}}), {
    code: 'PUGNEUM:FILTER_ERROR',
    filename,
    source: child,
    line: 2,
  });
  assert.equal(
    pg.render(source, {...options, filters: {custom}}),
    '<p><i>value3</i></p><p><i>value4</i></p>',
  );
  assert.equal(reads, 1);
});

test('repeated mixin output has independent syntax with original coordinates', () => {
  const options = {filename: 'card.pg', warnings: []};
  const source =
    'mixin card(x)\n  p(title="#{x}") #{x}\n+card(One)\n+card(Two)';
  const ast = parse(lex(source, options), options);
  Object.defineProperty(ast.nodes[0].block.nodes[0], 'application', {
    enumerable: true,
    get() {
      assert.fail('reading unrelated application data');
    },
  });
  const resolved = link.resolve(ast, options);
  const [one, two] = resolved.nodes;
  assert.notEqual(one.attrs[0], two.attrs[0]);
  assert.equal(one.filename, 'card.pg');
  assert.equal(two.line, 2);
  assert.equal(
    render(resolved, options),
    '<p title="One">One</p><p title="Two">Two</p>',
  );
});

test('an error in a mixin body points back to its physical file', () => {
  const filename = path.resolve('/pages/card.pg');
  const source = 'mixin card\n  p @[missing]';
  assert.throws(
    () =>
      pg.render('include card.pg\n+card', {
        filename: path.resolve('/pages/root.pg'),
        resolve: () => filename,
        read: () => source,
        warnings: [],
      }),
    {code: 'PUGNEUM:UNDEFINED_REFERENCE', filename, source, line: 2},
  );
});
