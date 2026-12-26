'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {test} = require('node:test');
const {isExcluded} = require('../lib/inventory');

test('a question mark matches one Unicode code point, including after a star', () => {
  for (const name of ['a', '🌱', 'é']) {
    assert.equal(isExcluded(name + '.pg', ['?.pg']), true);
    assert.equal(isExcluded(name + '.pg', ['??.pg']), false);
    assert.equal(isExcluded('🌱' + name + '.pg', ['🌱?.pg']), true);
    assert.equal(isExcluded(name + '.pg', ['*??.pg']), false);
  }
  for (const name of ['e\u0301', '🇧🇷', '🌱a']) {
    assert.equal(isExcluded(name + '.pg', ['?.pg']), false);
    assert.equal(isExcluded(name + '.pg', ['??.pg']), true);
    assert.equal(isExcluded('prefix' + name + '.pg', ['*??.pg']), true);
  }
});

test('wildcards retain their meaning when filenames contain literal asterisks', () => {
  for (const name of ['*draft.pg', 'draft*.pg', '**.pg', 'ordinary.pg']) {
    assert.strictEqual(isExcluded(name, ['*.pg']), true, name);
    assert.strictEqual(
      isExcluded(path.join('a', 'b', name), ['**/*.pg']),
      true,
      name,
    );
  }
  assert.strictEqual(isExcluded('draft*later.pg', ['draft*.pg']), true);
  assert.strictEqual(isExcluded('ordinary.txt', ['*.pg']), false);
  assert.strictEqual(isExcluded('different*later.pg', ['draft*.pg']), false);
});

test('Windows output claims reject drive-relative roots without looping', () => {
  const context = vm.createContext({
    module: {exports: {}},
    process: {platform: 'win32'},
    require: (name) =>
      name === 'node:path'
        ? path.win32
        : name === './config'
        ? require('../lib/config')
        : require(name),
  });
  vm.runInContext(
    fs.readFileSync(require.resolve('../lib/inventory'), 'utf8'),
    context,
  );
  for (const filename of ['C:feed.xml', 'C:', 'C:\\feed.xml', 'feed.xml\\']) {
    context.filename = filename;
    assert.throws(
      () =>
        vm.runInContext(
          'module.exports.createClaims()(filename, "feed")',
          context,
          {
            timeout: 1000,
          },
        ),
      {code: 'PUGNEUM:CLI_INPUT_ERROR'},
      filename,
    );
  }
  assert.strictEqual(
    vm.runInContext(
      'module.exports.createClaims()("feeds/atom.xml", "feed")',
      context,
    ),
    'feeds\\atom.xml',
  );
});
