'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Windows can report an 8.3 alias for TEMP. Start fixtures under the same
// physical parent used by native realpath, keeping aliases inside each test.
const parent = fs.realpathSync.native(os.tmpdir());

module.exports = function createTempDirectory(prefix) {
  return fs.mkdtempSync(path.join(parent, prefix));
};
