'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('../');

test('reloading binary dependencies preserves lazy input and reconstructs fresh attachments', () => {
  for (const bytes of [Buffer.from([0xff, 0, 65]), Buffer.from('valid text')]) {
    const source = 'include:binary payload.bin';
    const filename = '/virtual/entry.pg';
    const filePath = '/virtual/payload.bin';
    let reads = 0;
    const options = () => ({
      source,
      filename,
      lex,
      parse,
      warnings: [],
      sources: {},
      resolve: () => filePath,
      read: () => {
        reads++;
        return Buffer.from(bytes);
      },
    });
    const firstOptions = options(),
      secondOptions = options();
    const original = load(parse(lex(source, {filename})), firstOptions);
    const file = original.nodes[0].file;
    const descriptor = Object.getOwnPropertyDescriptor(file, 'str');
    const marker = Symbol('custom');
    const metadata = {value: 'retained'};
    Object.defineProperty(file, marker, {value: metadata, enumerable: false});
    file.metadata = metadata;
    const reloaded = load(original, secondOptions);
    const next = reloaded.nodes[0].file;
    assert.equal(reads, 2);
    assert.deepEqual(next.raw, bytes);
    assert.notEqual(next.raw, file.raw);
    assert.equal(
      typeof Object.getOwnPropertyDescriptor(next, 'str').get,
      'function',
    );
    assert.deepEqual(Object.getOwnPropertyDescriptor(file, 'str'), descriptor);
    assert.equal(Object.hasOwn(firstOptions.sources, filePath), false);
    assert.equal(Object.hasOwn(secondOptions.sources, filePath), false);
    assert.equal(next[marker], next.metadata);
    assert.notEqual(next.metadata, metadata);
    if (bytes[0] === 0xff)
      assert.throws(() => next.str, {code: 'PUGNEUM:INVALID_UTF8'});
    else {
      assert.equal(next.str, 'valid text');
      assert.equal(secondOptions.sources[filePath], 'valid text');
    }
    assert.equal(Object.hasOwn(firstOptions.sources, filePath), false);
    assert.deepEqual(Object.getOwnPropertyDescriptor(file, 'str'), descriptor);
    next.raw[0] = 0;
    assert.deepEqual(file.raw, bytes);
  }
});

test('reloading skips obsolete payload keys while preserving syntax provenance and metadata', () => {
  for (const size of [64, 64 * 1024, 1024 * 1024]) {
    const source =
      'mixin show(x)\n  p(title="#{x}") Text\ninclude:binary payload.bin';
    const filename = '/virtual/entry.pg';
    const options = {
      source,
      filename,
      lex,
      parse,
      warnings: [],
      resolve: () => '/virtual/payload.bin',
      read: () => Buffer.alloc(size, 65),
    };
    const original = load(parse(lex(source, {filename})), {...options});
    const attribute = original.nodes[0].block.nodes[0].attrs[0];
    const file = original.nodes[1].file;
    const ownKeys = Reflect.ownKeys,
      keys = Object.keys;
    let payloadKeys = 0;
    let result;
    Reflect.ownKeys = (value) => {
      if (value === file.raw) payloadKeys++;
      return ownKeys(value);
    };
    Object.keys = (value) => {
      if (value === file.raw) payloadKeys++;
      return keys(value);
    };
    try {
      result = load(original, {...options});
    } finally {
      Reflect.ownKeys = ownKeys;
      Object.keys = keys;
    }
    assert.equal(payloadKeys, 0);
    assert.deepEqual(result.nodes[1].file.raw, file.raw);
    assert.notEqual(result.nodes[1].file.raw, file.raw);
    const copiedAttribute = result.nodes[0].block.nodes[0].attrs[0];
    for (const symbol of Object.getOwnPropertySymbols(attribute)) {
      assert.deepEqual(
        Object.getOwnPropertyDescriptor(copiedAttribute, symbol),
        Object.getOwnPropertyDescriptor(attribute, symbol),
      );
    }
    assert.equal(
      typeof Object.getOwnPropertyDescriptor(file, 'str').get,
      'function',
    );
  }
});
