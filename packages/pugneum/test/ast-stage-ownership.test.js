'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const link = require('pugneum-linker');
const filter = require('pugneum-filterer');
const pg = require('../');

const block = (...nodes) => ({type: 'Block', nodes});
const text = (val) => ({type: 'Text', val});

test('successful AST stages leave foreign diagnostic sources lazy', () => {
  let reads = 0;
  const sources = {
    get ['foreign.pg']() {
      reads++;
      return 'p foreign';
    },
  };
  const foreign = () => ({...text('OK'), filename: 'foreign.pg'});
  const options = {lex, parse, sources, warnings: []};
  const ast = block(foreign());
  load(ast, options);
  link.resolve(ast, options);
  filter(ast, {}, options);
  assert.equal(
    pg.render(':emit', {
      ...options,
      filters: {emit: {type: 'syntax', filter: () => [foreign()]}},
    }),
    'OK',
  );
  assert.equal(reads, 0);
  const missing = {
    type: 'ReferenceLink',
    name: 'missing',
    attrs: [],
    block: block(),
    filename: 'foreign.pg',
  };
  assert.throws(() => link.resolve(block(missing), options), {
    code: 'PUGNEUM:UNDEFINED_REFERENCE',
    source: 'p foreign',
  });
  assert.ok(reads > 0);
});
