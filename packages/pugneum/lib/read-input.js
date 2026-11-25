'use strict';

const {ERROR_CODES} = require('pugneum-filesystem');

// The caller charges returned bytes once, before interpreting them. Translate
// preflight/read overflow with that same compilation budget and source location.
module.exports = function readInput(
  files,
  name,
  compilation,
  filename,
  detail,
) {
  try {
    return files.readFile(name, {
      maxBytes: compilation.remaining('sourceBytes'),
    });
  } catch (error) {
    if (error.code === ERROR_CODES.LIMIT_EXCEEDED)
      compilation.charge('sourceBytes', error.size, {filename}, detail);
    throw error;
  }
};
