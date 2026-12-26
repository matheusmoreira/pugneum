'use strict';

const {Lexer, validateWarnings} = require('./tokens');

module.exports = lex;

function lex(str, options) {
  if (typeof str !== 'string') {
    throw new Error(
      'Expected source code to be a string but got "' + typeof str + '"',
    );
  }
  if (options == null) options = {};
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new Error(
      'Expected "options" to be an object but got "' + typeof options + '"',
    );
  }

  const filename = options.filename;
  if (filename !== undefined && typeof filename !== 'string')
    throw new TypeError('options.filename must be a string or undefined');
  const warnings = options.warnings;
  validateWarnings(warnings);

  const lexer = new Lexer(str, {
    filename,
    compilationContext: options.compilationContext,
    warnings,
  });
  lexer.consumeEndOfLinePadding();
  return lexer.getTokens();
}
