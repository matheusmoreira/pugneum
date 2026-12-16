'use strict';
const assert = require('node:assert/strict');
const {test} = require('node:test');
const apply = require('../');
const {parseSource} = require('./helpers');

for (const type of ['syntax', 'pugneum'])
  test('rejects ' + type + ' before invoking the callback', () => {
    let called = false;
    assert.throws(
      () =>
        apply(parseSource(':make'), {
          make: {
            type,
            filter() {
              called = true;
              return 'p Hello';
            },
          },
        }),
      {code: 'PUGNEUM:INVALID_FILTER_TYPE'},
    );
    assert.equal(called, false);
  });

test('failed transformations stop at the first fatal error and can be rebuilt from source', () => {
  const source = ':first\n:second\n:last';
  const calls = [];
  const first = {
    type: 'html',
    filter() {
      calls.push('first');
      return 'ok';
    },
  };
  const second = {
    type: 'html',
    filter() {
      calls.push('second');
      throw Error('broken');
    },
  };
  const last = {
    type: 'html',
    filter() {
      calls.push('last');
      return 'done';
    },
  };
  assert.throws(() => apply(parseSource(source), {first, second, last}), {
    code: 'PUGNEUM:FILTER_ERROR',
  });
  assert.deepEqual(calls, ['first', 'second']);
  const ast = apply(parseSource(source), {first, second: first, last});
  assert.deepEqual(
    ast.nodes.map((n) => n.val),
    ['ok', 'ok', 'done'],
  );
});

test('nested filters have an input depth bound', () => {
  assert.throws(
    () =>
      apply(
        parseSource(':text:text\n  input'),
        {},
        {compilationLimits: {filterDepth: 1}},
      ),
    {code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED', resource: 'filterDepth'},
  );
});

test('a structured body cannot cause an early render', () => {
  const root = parseSource(':text');
  root.nodes[0].block = parseSource('p Never render here');
  assert.throws(() => apply(root), {
    code: 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT',
  });
});
