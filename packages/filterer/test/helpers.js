'use strict';

const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');

function parseSource(source, options) {
  const parseOptions = Object.assign({}, options, {source});
  return parse(lex(source, parseOptions), parseOptions);
}

module.exports = {parseSource};
