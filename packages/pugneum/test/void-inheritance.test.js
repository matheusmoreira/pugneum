'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const pg = require('../');

test('void elements accept formatting in resolved inheritance blocks', () => {
  const layout = 'br\n  block optional';
  for (const body of ['', '\n    |  ', '\n    //- author note']) {
    assert.equal(pg.render(layout + body), '<br>');
  }
  const options = {
    filename: '/virtual/page.pg',
    resolve: () => '/virtual/layout.pg',
    read: () => Buffer.from(layout),
  };
  const child = 'extends layout.pg\nblock optional';
  assert.equal(pg.render(child + '\n  |  ', options), '<br>');
  for (const body of ['\n  | content', '\n  em']) {
    assert.throws(() => pg.render(child + body, options), {
      code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    });
  }
});
