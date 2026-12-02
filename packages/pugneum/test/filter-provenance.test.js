const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const filter = require('pugneum-filterer');

test('ordinary filtering and rendering leave unused origin metadata lazy', () => {
  const render = require('pugneum-renderer');
  const pg = require('../');
  const filename = 'entry.pg';
  for (const stage of ['facade', 'filterer', 'renderer']) {
    const source = stage === 'renderer' ? 'br bad' : ':pass';
    let reads = 0;
    const sources = Object.defineProperty(
      {[filename]: source},
      Symbol.for('pugneum.generatedSourceOrigins'),
      {
        get() {
          reads++;
          throw Error('unused origin metadata');
        },
      },
    );
    let calls = 0;
    const filters = {
      pass: {
        type: 'text',
        filter(input, attrs, context) {
          calls++;
          assert.equal(context.invocation.source, source);
          return 'Plain';
        },
      },
    };
    const options = {filename, sources, filters};
    if (stage === 'renderer')
      assert.throws(
        () => render(parse(lex(source, options), options), options),
        {
          code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
          filename,
          source,
        },
      );
    else {
      const result =
        stage === 'facade'
          ? pg.render(source, options)
          : render(
              filter(parse(lex(source, options), options), filters, options),
              options,
            );
      assert.equal(result, 'Plain');
      assert.equal(calls, 1);
    }
    assert.equal(reads, 0);
  }
});

test('source-map copies and mixin warnings use only the child map’s origin table', () => {
  const link = require('pugneum-linker');
  const render = require('pugneum-renderer');
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  const parseAt = (source, filename) =>
    parse(lex(source, {filename}), {filename});
  const emit = (filename, source, sources) =>
    filter(
      parseAt(':emit', filename),
      {
        emit: {type: 'pugneum', filter: () => source},
      },
      {filename, sources},
    );
  const parent = {};
  const key = emit('host.pg', 'p first', parent).nodes[0].filename;
  const declaration = 'mixin helper\n  p unused';
  for (const frozen of [false, true]) {
    const child = Object.create(parent);
    Object.defineProperty(child, key, {value: ':emit'});
    if (frozen) Object.freeze(child);
    const fragment = emit(key, declaration, child);
    const retained = filter.sources(fragment);
    const generated = fragment.nodes[0].filename;
    assert.deepEqual({...retained[originKey]}, {[generated]: key});
    for (const [stage, ast] of [
      [link.resolve, fragment],
      [render, parseAt(declaration, key)],
    ]) {
      const warnings = [];
      stage(ast, {filename: 'host.pg', sources: child, warnings});
      assert.deepEqual(warnings, []);
    }
    assert.deepEqual({...parent[originKey]}, {[key]: 'host.pg'});
  }
});

test('entry-file mixin usage does not read irrelevant source origins', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const pg = require('../');
  const filename = 'guide.pg';
  for (const stage of ['facade', 'renderer', 'linker']) {
    for (const used of [false, true]) {
      for (const kind of ['table', 'entry', 'changing']) {
        const source =
          'mixin unused\n  span x\n' + (used ? '+unused\n' : '') + 'p Page';
        const sources = {[filename]: source};
        const key = Symbol.for('pugneum.generatedSourceOrigins');
        let reads = 0;
        const origin = () => {
          reads++;
          if (kind !== 'changing') throw Error('irrelevant source origin');
          return 'origin-' + reads + '.pg';
        };
        if (kind === 'table')
          Object.defineProperty(sources, key, {get: origin});
        else sources[key] = Object.defineProperty({}, filename, {get: origin});
        const options = {filename, sources, warnings: []};
        const ast =
          stage === 'facade' ? null : parse(lex(source, options), options);
        const html =
          stage === 'facade'
            ? pg.render(source, options)
            : render(
                stage === 'linker' ? link.resolve(ast, options) : ast,
                options,
              );
        assert.equal(html, (used ? '<span>x</span>' : '') + '<p>Page</p>');
        assert.deepEqual(
          options.warnings.map((warning) => warning.code),
          used ? [] : ['PUGNEUM:UNUSED_MIXIN'],
        );
        if (!used) {
          assert.equal(options.warnings[0].filename, filename);
          assert.equal(options.warnings[0].source, source);
        }
        assert.equal(reads, 0);
      }
    }
  }
});

test('generated names reserve authored filenames supplied through the scalar entry source', () => {
  const render = require('pugneum-renderer');
  const link = require('pugneum-linker');
  const filename = '<filter emit output #1 from main.pg:1:1>';
  const generated = '<filter emit output #2 from main.pg:1:1>';
  const source = 'br Authored';
  for (const mapped of [false, true]) {
    const ast = parse(lex(source, {filename}), {filename});
    ast.nodes.push(
      parse(lex(':emit', {filename: 'main.pg'}), {filename: 'main.pg'}),
    );
    let reads = 0;
    const sources = mapped
      ? Object.defineProperty({}, filename, {
          get() {
            reads++;
            return source;
          },
        })
      : undefined;
    const options = {filename, source, sources};
    filter(
      ast,
      {emit: {type: 'pugneum', filter: () => 'p Generated'}},
      options,
    );
    assert.equal(filter.sources(ast)[generated], 'p Generated');
    assert.equal(Object.hasOwn(filter.sources(ast), filename), mapped);
    const resolved = link.resolve(ast, options);
    assert.equal(reads, 0);
    for (const input of [ast, resolved])
      assert.throws(() => render(input, options), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename,
        source,
      });
    assert.equal(reads, mapped ? 2 : 0);
  }
});

test('each include filter uses its own token location throughout execution', () => {
  const filename = '/virtual/entry.pg';
  const source = 'include:outer:inner data.txt';
  function fixture() {
    const options = {
      filename,
      source,
      lex,
      parse,
      resolve: () => '/virtual/data.txt',
      read: () => Buffer.from('payload'),
    };
    return {options, ast: load(parse(lex(source, options), options), options)};
  }
  const calls = [];
  const descriptor = (name) => ({
    type: 'html',
    filter(input, attrs, context) {
      calls.push(name);
      assert.equal(attrs.filename, '/virtual/data.txt');
      assert.deepEqual(context.invocation, {
        filename,
        source,
        line: 1,
        column: name === 'outer' ? 8 : 14,
      });
      assert.ok(Object.isFrozen(context));
      assert.ok(Object.isFrozen(context.invocation));
      return input;
    },
  });
  const first = fixture();
  filter(
    first.ast,
    {outer: descriptor('outer'), inner: descriptor('inner')},
    first.options,
  );
  assert.deepEqual(calls, ['inner', 'outer']);
  for (const name of ['outer', 'inner']) {
    for (const failure of [
      null,
      {type: 'syntax', filter: () => []},
      {type: 'html', filter: () => 1},
      {
        type: 'html',
        filter() {
          throw Error('callback');
        },
      },
    ]) {
      const {ast, options} = fixture();
      assert.throws(
        () =>
          filter(
            ast,
            {
              outer: {type: 'html', filter: (x) => x},
              inner: {type: 'html', filter: (x) => x},
              [name]: failure,
            },
            options,
          ),
        (err) => {
          assert.equal(err.filename, filename);
          assert.equal(err.line, 1);
          assert.equal(err.column, name === 'outer' ? 8 : 14);
          assert.equal(err.source, source);
          return true;
        },
      );
    }
  }
});
