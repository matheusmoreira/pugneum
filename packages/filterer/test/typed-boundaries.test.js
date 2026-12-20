'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const applyFilters = require('../');
const escapeText = require('../escape-text');
const render = require('pugneum-renderer');
const {parseSource} = require('./helpers');

test('filter preflight rejects an object shared by node and attribute roles', () => {
  for (const reversed of [false, true]) {
    const shared = Object.freeze({type: 'Text', name: 'title', val: 'plain'});
    const tag = {
      type: 'Tag',
      name: 'p',
      attrs: [shared],
      block: {type: 'Block', nodes: []},
    };
    const output = reversed ? [tag, shared] : [shared, tag];
    const root = {type: 'Block', nodes: output};
    const walk = require('pugneum-walker');
    walk.validate(root);
    assert.throws(() => walk.validate(root, {allowAliases: false}), {
      code: 'INVALID_AST',
      kind: 'alias',
    });
    assert.throws(() => applyFilters(root), {
      code: 'INVALID_AST',
      kind: 'alias',
      message: /shared by/,
    });
    assert.equal(Object.hasOwn(shared, 'line'), false);
  }
});

test('identity chains preserve body origins while transformed inputs get their own source', () => {
  for (const innerType of ['html', 'text']) {
    for (const chain of ['', ':inner', ':inner:inner']) {
      let received;
      const source = 'main\n  :outer' + chain + '\n    first\n    second';
      const options = {filename: 'body.pg', source};
      applyFilters(
        parseSource(source, options),
        {
          inner: {type: innerType, filter: (input) => input},
          outer: {
            type: 'html',
            filter(input, attrs, context) {
              received = input;
              assert.deepEqual(context.body, {
                filename: 'body.pg',
                source,
                line: 3,
                column: 5,
              });
              assert.ok(Object.isFrozen(context.body));
              return input;
            },
          },
        },
        options,
      );
      assert.equal(received, 'first\nsecond');
    }
  }
  for (const type of ['html', 'text']) {
    const source = ':outer:inner\n  authored';
    const options = {filename: 'body.pg', source};
    const result = '<changed>&';
    applyFilters(
      parseSource(source, options),
      {
        inner: {type, filter: () => result},
        outer: {
          type: 'html',
          filter(input, attrs, context) {
            assert.equal(context.body.source, input);
            assert.ok(
              context.body.filename.startsWith(
                '<filter outer input from body.pg:1:1>',
              ),
            );
            assert.equal(context.body.line, 1);
            assert.equal(context.body.column, 1);
            assert.notEqual(context.body.source, source);
            return input;
          },
        },
      },
      options,
    );
  }
});

test('shared mixin parameters fail input validation before callbacks', () => {
  for (const invocationFirst of [false, true]) {
    const ast = parseSource(
      'mixin a(value)\n  p #{value}\nmixin b(value)\n  p #{value}',
      {
        filename: 'owner.pg',
      },
    );
    ast.nodes[1].args[0] = ast.nodes[0].args[0];
    const [invocation] = parseSource(':probe').nodes;
    if (invocationFirst) ast.nodes.unshift(invocation);
    else ast.nodes.push(invocation);
    const original = structuredClone(ast);
    let calls = 0;
    const probe = {
      type: 'text',
      filter() {
        calls++;
        return 'unexpected';
      },
    };
    assert.throws(() => applyFilters(ast, {probe}), {
      code: 'INVALID_AST',
      kind: 'alias',
    });
    assert.equal(calls, 0);
    assert.deepEqual(ast, original);
  }
});

test('included text retains its type across a containing filter boundary', () => {
  for (const type of ['text', 'html']) {
    const source = 'include:text data.txt';
    const loader = require('pugneum-loader');
    const loaded = loader(parseSource(source, {filename: '/entry.pg'}), {
      lex: require('pugneum-lexer'),
      parse: require('pugneum-parser'),
      read: () => Buffer.from('x&y'),
      resolve: () => '/data.txt',
    });
    const outer = parseSource(':outer').nodes[0];
    outer.block = loaded;
    const result = applyFilters(
      {type: 'Block', nodes: [outer]},
      {
        outer: {
          type,
          filter(input) {
            assert.equal(input, type === 'text' ? 'x&y' : 'x&amp;y');
            return input;
          },
        },
      },
    );
    assert.equal(render(result), 'x&amp;y');
  }
});

test('large mixed and homogeneous bodies keep exact typed segment order with linear copying', () => {
  for (const mixed of [false, true]) {
    for (const count of [64, 128]) {
      const outer = parseSource(':outer').nodes[0];
      const expected = [];
      for (let i = 0; i < count; i++) {
        const inner = parseSource(mixed && i % 2 ? ':markup' : ':text')
          .nodes[0];
        inner.block = {
          type: 'Block',
          nodes: [{type: 'Text', val: '<b>' + i + '&amp;'}],
        };
        (outer.block ||= {type: 'Block', nodes: []}).nodes.push(inner);
        expected.push(
          mixed && i % 2 ? '<b>' + i + '&amp;' : '&lt;b&gt;' + i + '&amp;amp;',
        );
      }
      const html = expected.join('');
      let copiedSegments = 0;
      const concat = Array.prototype.concat;
      Array.prototype.concat = function (...values) {
        if (
          this[0] &&
          Object.hasOwn(this[0], 'value') &&
          ['text', 'html', null].includes(this[0].type)
        )
          copiedSegments += this.length;
        return Reflect.apply(concat, this, values);
      };
      let ast;
      try {
        [{type: 'text', value: 'control'}].concat([]);
        assert.equal(copiedSegments, 1);
        copiedSegments = 0;
        ast = applyFilters(
          {type: 'Block', nodes: [outer]},
          {
            markup: {type: 'html', filter: (input) => input},
            outer: {
              type: 'html',
              filter(input) {
                assert.equal(input, html);
                return input;
              },
            },
          },
        );
      } finally {
        Array.prototype.concat = concat;
      }
      assert.ok(
        copiedSegments <= count * 4,
        `${count} segments recopied ${copiedSegments} prior segments`,
      );
      assert.equal(render(ast), html);
    }
  }
});
