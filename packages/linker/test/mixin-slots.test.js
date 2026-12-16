'use strict';
const assert = require('node:assert/strict');
const {test} = require('node:test');
test('caller content exposes each new wrapper with its incoming source', () => {
  const {splitCallerBlock} = require('../mixin-slots');
  const group = {
    type: 'Block',
    filename: 'content.pg',
    line: 2,
    nodes: [
      {type: 'Text', val: 'a'},
      {type: 'Text', val: 'b'},
    ],
  };
  const root = {type: 'Block', nodes: [group, group]};
  const {unnamedNodes: result} = splitCallerBlock(root);
  assert.deepEqual(result, [group, group]);
  assert.notEqual(result[0], result[1]);
});
