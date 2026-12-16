'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('../');

test('shared reader buffers and typed-array slices stay independent across attachments', () => {
  for (const asBuffer of [false, true]) {
    for (const dependencyCache of [undefined, new Map()]) {
      const backing = Buffer.from('xsamey');
      const shared = asBuffer
        ? backing.subarray(1, 5)
        : new Uint8Array(backing.buffer, backing.byteOffset + 1, 4);
      const options = {
        lex,
        parse,
        dependencyCache,
        resolve: (name) => name,
        read: () => shared,
      };
      const input = () =>
        parse(lex('include:verbatim a.txt\ninclude:verbatim b.txt'));
      for (let pass = 0; pass < 2; pass++) {
        const [a, b] = load(input(), {...options}).nodes.map(
          (node) => node.file,
        );
        a.raw[0] = 88;
        assert.equal(a.str, 'Xame');
        assert.equal(b.str, 'same');
        assert.equal(backing.toString(), 'xsamey');
        assert.notEqual(a.raw.buffer, b.raw.buffer);
        assert.equal(a.raw.byteOffset, 0);
        assert.equal(a.raw.buffer.byteLength, 4);
      }
    }
  }
});

test('mutating one lazy raw attachment cannot alter cached source for later loads', () => {
  const dependencyCache = new Map();
  const options = {
    lex,
    parse,
    dependencyCache,
    filename: '/virtual/entry.pg',
    resolve: () => '/virtual/payload.txt',
    read: () => Buffer.from('First'),
  };
  const run = (source, settings = options) =>
    load(parse(lex(source, settings)), {...settings}).nodes[0].file;
  const first = run('include:verbatim payload.txt');
  first.raw[0] = 88;
  assert.equal(first.str, 'Xirst');
  const warm = run('include payload.txt');
  const cold = run('include payload.txt', {
    ...options,
    dependencyCache: new Map(),
  });
  assert.deepEqual(warm.raw, cold.raw);
  assert.equal(warm.str, cold.str);
  assert.equal(warm.str, 'First');
});
