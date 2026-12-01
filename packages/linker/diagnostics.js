const makeError = require('pugneum-error');
const sourceRegistry = require('pugneum-error/source-registry');

function sources(options) {
  return {
    byFilename: options && options.sources,
    entryFilename: options && options.filename,
    entrySource: options && options.source,
  };
}

// Build the {line, column, filename, source} context both error() and warn()
// attach to a diagnostic. The source line is looked up per-filename so an error
// in an included/generated file shows that source. A filename-less entry still
// uses the scalar source supplied by the programmatic facade.
function context(node, sourceSet) {
  const filename = node && node.filename;
  const byFilename = sourceSet && sourceSet.byFilename;
  return {
    line: node && node.line,
    column: node && node.column,
    filename,
    get source() {
      const mapped = sourceRegistry.lookup(byFilename, filename);
      if (mapped !== undefined) return mapped;
      return sourceSet &&
        (!filename || filename === sourceSet.entryFilename) &&
        typeof sourceSet.entrySource === 'string'
        ? sourceSet.entrySource
        : '';
    },
  };
}

function error(code, message, node, sourceSet) {
  throw makeError(code, message, context(node, sourceSet));
}

function warn(code, message, node, sourceSet, warnings) {
  warnings.push(makeError.warning(code, message, context(node, sourceSet)));
}

module.exports = {context, error, sources, warn};
