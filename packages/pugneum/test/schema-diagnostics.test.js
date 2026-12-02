'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const walk = require('pugneum-walker');
const render = require('pugneum-renderer');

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
