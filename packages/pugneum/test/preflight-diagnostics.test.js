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

test('owned loading and generated syntax retain sources at traversal preflights', () => {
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
  const child = 'child.pg',
    childSource = 'child source';
  for (const astNodes of [11, 14]) {
    const invocation = ':emit';
    const ast = parse(lex(invocation, {filename}), {filename});
    let reads = 0;
    const sources = Object.defineProperty({}, child, {
      get() {
        reads++;
        return childSource;
      },
    });
    assert.throws(
      () =>
        filter(
          ast,
          {
            emit: {
              type: 'syntax',
              filter: () => [
                {type: 'Text', val: 'ok', filename: child, line: 7, column: 2},
              ],
            },
          },
          {
            filename,
            source: invocation,
            sources,
            compilationLimits: {astNodes},
          },
        ),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        resource: 'astNodes',
        filename: child,
        line: 7,
        column: 2,
        source: childSource,
      },
    );
    assert.equal(reads, 1);
  }
});

test('locationless generated leaves inherit the filter invocation during each validation', () => {
  const filename = 'entry.pg',
    source = '\np\n  :emit';
  for (const astNodes of [11, 13, 14, 16, 19]) {
    const ast = parse(lex(source, {filename}), {filename});
    assert.throws(
      () =>
        filter(
          ast,
          {emit: {type: 'syntax', filter: () => [{type: 'Text', val: 'leaf'}]}},
          {filename, source, compilationLimits: {astNodes}},
        ),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        resource: 'astNodes',
        filename,
        line: 3,
        column: 3,
        source,
      },
    );
  }
});

test('early serialization charges the temporary sibling block at its filter invocation', () => {
  const filename = 'entry.pg',
    source = 'p before\n:outer:inner';
  for (const astNodes of [56, 64, 72, 80]) {
    const ast = parse(lex(source, {filename}), {filename});
    assert.throws(
      () =>
        filter(
          ast,
          {
            inner: {type: 'pugneum', filter: () => 'p generated'},
            outer: {type: 'html', filter: (input) => input},
          },
          {filename, source, compilationLimits: {astNodes}},
        ),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        filename,
        line: 2,
        column: 1,
        source,
      },
    );
  }
});
