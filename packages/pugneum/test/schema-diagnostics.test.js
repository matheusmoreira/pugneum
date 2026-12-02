'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const walk = require('pugneum-walker');
const render = require('pugneum-renderer');

test('shared records report the location accepted for their failing schema role', () => {
  for (const consume of [walk.validate, render]) {
    const shared = {
      type: 'Tag',
      name: 'span',
      attrs: [],
      block: {type: 'Block', nodes: []},
      val: false,
    };
    const reads = {};
    for (const [field, values] of [
      ['filename', ['structural.pg', 'attribute.pg']],
      ['line', [2, 4]],
      ['column', [3, 7]],
    ]) {
      reads[field] = 0;
      Object.defineProperty(shared, field, {
        get() {
          assert.ok(
            reads[field] < 2,
            'coordinate read twice in one occurrence',
          );
          return values[reads[field]++];
        },
      });
    }
    const ast = {
      type: 'Block',
      nodes: [
        shared,
        {
          type: 'Tag',
          name: 'p',
          attrs: [shared],
          block: {type: 'Block', nodes: []},
        },
      ],
    };
    const source = 'one\ntwo\nthree\nfour';
    assert.throws(
      () => consume(ast, {sources: {'attribute.pg': source}}),
      (failure) => {
        assert.match(failure.code, /(?:^|:)INVALID_AST$/);
        assert.equal(failure.filename, 'attribute.pg');
        assert.equal(failure.line, 4);
        assert.equal(failure.column, 7);
        assert.match(failure.message, /\.nodes\[1\]\.attrs\[0\]\.val/);
        if (consume === render) assert.equal(failure.source, source);
        return true;
      },
    );
    assert.deepEqual(reads, {filename: 2, line: 2, column: 2});
  }
});

test('invalid mixin parameters inherit their declaration location, leaving metadata opaque', () => {
  for (const accessors of [false, true]) {
    for (const consume of [walk.validate, render]) {
      const parameter = {name: 42};
      let metadataReads = 0;
      for (const [field, value] of [
        ['filename', 'foreign.pg'],
        ['line', 83],
        ['column', 12],
      ]) {
        Object.defineProperty(
          parameter,
          field,
          accessors
            ? {
                get() {
                  metadataReads++;
                  throw new Error('opaque parameter ' + field + ' was read');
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
      assert.throws(
        () => consume(declaration),
        (failure) => {
          assert.match(failure.code, /(?:^|:)INVALID_AST$/);
          assert.equal(failure.filename, 'main.pg');
          assert.equal(failure.line, 3);
          assert.equal(failure.column, 2);
          assert.match(failure.message, /\.args\[0\]\.name/);
          return true;
        },
      );
      assert.equal(metadataReads, 0);
    }
  }
});
