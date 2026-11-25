'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {test} = require('node:test');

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
