'use strict';

const {
  Lexer,
  validateWarnings,
  escapeLiveInterpolations,
  hasLiveInterpolation,
  isNesting,
  isInlineStart,
  isValidAttributeName,
  scanExpressionGroup,
} = require('./tokens');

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

  const warnings = options.warnings;
  validateWarnings(warnings);

  const lexer = new Lexer(str, {
    filename: options.filename,
    compilationContext: options.compilationContext,
    warnings,
  });
  return lexer.getTokens();
}

// Generated-source producers must apply the same HTML-name boundary as the
// lexer before emitting an attribute token. Keep this predicate on the public
// lexer function so packages do not maintain subtly different deny lists.
lex.isValidAttributeName = isValidAttributeName;

lex.isUnquotedAttributeName = function isUnquotedAttributeName(name) {
  return isValidAttributeName(name) && !isNesting(name);
};

// Generated-source producers must share the lexer's odd/even backslash rule.
// The escaping helper is idempotent: it adds one slash only before a live #{.
lex.hasLiveInterpolation = hasLiveInterpolation;
lex.escapeLiveInterpolations = escapeLiveInterpolations;

lex.scanExpressionGroup = scanExpressionGroup;
lex.isInlineStart = isInlineStart;
