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
  options = {...options, sources: Object.create(null)};
  if (ownsWarnings) options.warnings = [];
  try {
    const compilation = error.getCompilationContext(options);
    delete options.compilationLimits;
    options.compilationContext = compilation;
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
    const stage = (run) => error.collectWarnings(options, run);
    const tokens = stage((local) => lex(source, local));
    const ast = stage((local) => parse(tokens, local));
    const loaded = stage((local) => load(ast, {...local, lex, parse}));
    const assembled = stage((local) => link.assemble(loaded, local));
    const filtered = stage((local) => filter(assembled, local.filters, local));
    const resolved = stage((local) => link.resolve(filtered, local));
    return stage((local) => render(resolved, local));
  } finally {
    try {
      if (ownsWarnings) require('../').emitWarnings(options.warnings);
    } finally {
      error.clearSourceCache();
    }
  }
};
