const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const filter = require('pugneum-filterer');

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
