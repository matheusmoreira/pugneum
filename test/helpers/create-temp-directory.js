'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {storedDirectoryPath} = require('pugneum-filesystem/path-identity');

// TEMP can contain an 8.3 alias even after realpath. Use the stored parent
// name so only aliases created inside a fixture affect path comparisons.
const parent = storedDirectoryPath(os.tmpdir());

module.exports = function createTempDirectory(prefix) {
  return fs.mkdtempSync(path.join(parent, prefix));
};
