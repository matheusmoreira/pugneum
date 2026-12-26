'use strict';

const fs = require('node:fs');

// Read spies observe open handles. Use the same API for their reference
// identity because older Windows libuv can give stat and fstat different devs.
module.exports = function statByHandle(filename) {
  const fd = fs.openSync(filename, 'r');
  try {
    return fs.fstatSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};
