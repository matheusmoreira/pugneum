'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const pg = require('../');

test('empty include yields under void elements follow their rendered content', () => {
  const options = {
    filename: '/virtual/entry.pg',
    resolve: () => '/virtual/icon.pg',
    read: () => Buffer.from('br\n  yield'),
  };
  for (const body of ['', '\n  //- note', '\n  |  '])
    assert.equal(pg.render('include icon.pg' + body, options), '<br>');
  assert.throws(() => pg.render('include icon.pg\n  em Visible', options), {
    code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    filename: '/virtual/icon.pg',
    line: 1,
  });
});
