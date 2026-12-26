'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const link = require('pugneum-linker');
const filter = require('pugneum-filterer');
const render = require('pugneum-renderer');
const makeError = require('pugneum-error');

const stages = {
  load: (ast, options) =>
    load(ast, {
      ...options,
      lex,
      parse,
      read() {
        assert.fail('the entry has no dependency to read');
      },
    }),
  assemble: (ast, options) => link.assemble(ast, options),
  resolve: (ast, options) => link.resolve(ast, options),
  filter: (ast, options) => filter(ast, {}, options),
  render,
};

test('each source-aware AST preflight retains the same located resource diagnostic', () => {
  const filename = '/virtual/entry.pg';
  const source = '\np source';
  for (const [name, stage] of Object.entries(stages)) {
    for (const mode of ['scalar', 'mapped', 'mapped-empty']) {
      const ast = parse(lex(source, {filename}), {filename});
      const compilationContext = makeError.createCompilationContext({
        astNodes: 2,
      });
      const options = {filename, compilationContext};
      let reads = 0;
      const expected = mode === 'mapped-empty' ? '' : source;
      if (mode === 'scalar') options.source = source;
      else {
        const sources = {};
        const values = new WeakMap([[sources, expected]]);
        Object.defineProperty(sources, filename, {
          configurable: true,
          get() {
            reads++;
            return values.get(this);
          },
        });
        options.sources = sources;
      }
      assert.throws(
        () => stage(ast, options),
        (error) => {
          assert.equal(error.code, 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED');
          assert.equal(error.resource, 'astNodes');
          assert.equal(error.filename, filename);
          assert.equal(error.line, 2);
          assert.equal(error.column, 1);
          assert.equal(error.source, expected, name + ' ' + mode);
          return true;
        },
      );
      assert.equal(reads, mode === 'scalar' ? 0 : 1);
      assert.equal(compilationContext.snapshot().used.astNodes, 2);
    }
  }
});

test('successful AST preflights leave source accessors unread', () => {
  const filename = '/virtual/entry.pg';
  const source = '\np source';
  for (const stage of Object.values(stages)) {
    const ast = parse(lex(source, {filename}), {filename});
    const sources = Object.defineProperty({}, filename, {
      get() {
        assert.fail('successful compilation read diagnostic source');
      },
    });
    stage(ast, {filename, sources});
  }
});

test('an assembly preflight locates a foreign leaf in its own source', () => {
  const source = '\n\n part';
  const leaf = {
    type: 'Text',
    val: 'part',
    filename: 'part.pg',
    line: 3,
    column: 2,
  };
  assert.throws(
    () =>
      require('pugneum-linker').assemble(
        {type: 'Block', nodes: [leaf], filename: 'entry.pg'},
        {
          filename: 'entry.pg',
          source: 'p Entry',
          sources: {'part.pg': source},
          compilationLimits: {astNodes: 2},
        },
      ),
    {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      resource: 'astNodes',
      filename: 'part.pg',
      line: 3,
      column: 2,
      source,
    },
  );
});

test('owned loading and assembly retain sources at traversal preflights', () => {
  const filename = 'entry.pg',
    source = '\np source';
  for (const astNodes of [2, 12]) {
    assert.throws(
      () =>
        require('../').render(source, {
          filename,
          compilationLimits: {astNodes},
        }),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        resource: 'astNodes',
        filename,
        source,
      },
    );
  }
});
