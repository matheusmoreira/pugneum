'use strict';

const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const link = require('pugneum-linker');
const filter = require('pugneum-filterer');
const render = require('pugneum-renderer');
const error = require('pugneum-error');

// Private entry point shared by string, file and directory compilation. Each
// caller supplies owned options; raw bytes are charged exactly once, before
// decoding, so failed entries consume the same budget as failed dependencies.
module.exports = function compileEntry(input, options, ownsWarnings = false) {
  options = Object.assign({}, options, {lex, parse});
  if (ownsWarnings) options.warnings = [];
  try {
    const compilation = error.getCompilationContext(options);
    delete options.compilationLimits;
    options.compilationContext = compilation;
    options.warnings = compilation.wrapWarnings(options.warnings);
    compilation.charge(
      'sourceBytes',
      typeof input === 'string'
        ? Buffer.byteLength(input, 'utf8')
        : input.length,
      {
        filename: options.filename,
        line: 1,
        column: 1,
        source: typeof input === 'string' ? input : undefined,
      },
      'reading the entry source',
    );
    const source = load.decodeSource(input, options.filename);
    options.source = source;
    const ast = parse(lex(source, options), options);
    // This parse is invocation-owned; retain the loader's no-clone fast path.
    const loaded = load.loadOwned(ast, options);
    const assembled = link.assemble(loaded, options);
    const filtered = filter(assembled, options.filters, options);
    return render(link.resolve(filtered, options), options);
  } finally {
    try {
      if (ownsWarnings) require('../').emitWarnings(options.warnings);
    } finally {
      error.clearSourceCache();
    }
  }
};
