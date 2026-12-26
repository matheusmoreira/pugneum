'use strict';

const {Parser} = require('./parser');
const {isEscapedBracketOpener} = require('./inline-boundaries');
const {expandInline, scanInlineGroup} = require('./inline');

module.exports = parse;

function invalidTokenStream(message) {
  throw new TypeError('Invalid token stream: ' + message);
}

function validateTokenStream(tokens) {
  if (tokens.length === 0) {
    invalidTokenStream('expected at least one terminal "eos" token');
  }

  let filename;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || typeof token !== 'object' || Array.isArray(token)) {
      invalidTokenStream('token at index ' + i + ' must be an object');
    }
    if (typeof token.type !== 'string') {
      invalidTokenStream('token at index ' + i + ' must have a string "type"');
    }
    if (
      token.type === 'inline-source' &&
      (typeof token.val !== 'string' || /[\r\n]/.test(token.val))
    ) {
      invalidTokenStream(
        'token at index ' +
          i +
          ' must have a single physical line of inline source',
      );
    }
    if (
      !token.loc ||
      typeof token.loc !== 'object' ||
      Array.isArray(token.loc)
    ) {
      invalidTokenStream('token at index ' + i + ' must have an object "loc"');
    }
    if (
      !token.loc.start ||
      typeof token.loc.start !== 'object' ||
      Array.isArray(token.loc.start)
    ) {
      invalidTokenStream(
        'token at index ' + i + ' must have an object "loc.start"',
      );
    }
    for (const field of ['line', 'column']) {
      if (
        !Number.isSafeInteger(token.loc.start[field]) ||
        token.loc.start[field] < 1
      ) {
        invalidTokenStream(
          'token at index ' +
            i +
            ' must have a one-based safe-integer "loc.start.' +
            field +
            '"',
        );
      }
    }
    if (
      (token.type === 'inline-source' || token.type === 'text') &&
      typeof token.val === 'string' &&
      token.val.length > Number.MAX_SAFE_INTEGER - token.loc.start.column
    ) {
      invalidTokenStream(
        'token at index ' + i + ' extends beyond a safe-integer column',
      );
    }
    if (
      token.loc.filename !== undefined &&
      typeof token.loc.filename !== 'string'
    ) {
      invalidTokenStream(
        'token at index ' +
          i +
          ' must have a string or undefined "loc.filename"',
      );
    }
    if (i === 0) {
      filename = token.loc.filename;
    } else if (token.loc.filename !== filename) {
      invalidTokenStream(
        'token at index ' +
          i +
          ' must have the same "loc.filename" as token at index 0',
      );
    }
    if (token.type === 'eos' && i !== tokens.length - 1) {
      invalidTokenStream(
        '"eos" token at index ' + i + ' must be the final token',
      );
    }
  }

  if (tokens[tokens.length - 1].type !== 'eos') {
    invalidTokenStream('the final token must have type "eos"');
  }

  return filename;
}

function prepare(tokens, options) {
  if (options === undefined || options === null) {
    options = {};
  }
  if (!Array.isArray(tokens)) {
    throw new Error(
      'Expected tokens to be an Array but got "' + typeof tokens + '"',
    );
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(
      'Expected "options" to be an object but got "' +
        (Array.isArray(options) ? 'array' : typeof options) +
        '"',
    );
  }
  const tokenFilename = validateTokenStream(tokens);
  let mixinContext = options.mixinContext;
  if (mixinContext === undefined) mixinContext = [];
  if (
    !Array.isArray(mixinContext) ||
    mixinContext.includes(undefined) ||
    mixinContext.some((kind) => kind !== 'def' && kind !== 'call')
  ) {
    throw new TypeError(
      'Expected "options.mixinContext" to be an array containing only "def" or "call"',
    );
  }
  const optionFilename = options.filename;
  if (optionFilename !== undefined && typeof optionFilename !== 'string') {
    throw new TypeError(
      'Expected "options.filename" to be a string but got "' +
        typeof optionFilename +
        '"',
    );
  }
  const filename =
    optionFilename === undefined ? tokenFilename : optionFilename;
  const source = options.source;
  const expanded = expandInline(tokens, {
    source,
    filename,
    tokenFilename,
    warnings: options.warnings,
    compilationContext: options.compilationContext,
  });
  return {tokens: expanded, filename, source, mixinContext};
}

function parse(tokens, options) {
  const input = prepare(tokens, options);
  return new Parser(input.tokens, input).parse();
}

parse.expandInline = function (tokens, options) {
  return prepare(tokens, options).tokens;
};
parse.isEscapedBracketOpener = isEscapedBracketOpener;
parse.scanInlineGroup = scanInlineGroup;
