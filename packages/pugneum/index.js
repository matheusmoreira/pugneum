const fs = require('fs');
const path = require('path');
const resolve = path.resolve;

const error = require('pugneum-error');
const compileEntry = require('./lib/compile');

function normalizeOptions(options) {
  if (options == null) options = {};
  if (
    typeof options !== 'object' ||
    Array.isArray(options) ||
    Object.prototype.toString.call(options) !== '[object Object]'
  ) {
    throw new TypeError('Expected "options" to be an object-like option bag');
  }

  // Keep extra enumerable hook settings and read each named option once.
  const normalized = {...options};
  for (const key of [
    'filename',
    'basedir',
    'allowUncontainedPathsForTrustedInput',
    'filters',
    'filterOptions',
    'resolve',
    'read',
    'canonicalize',
    'dependencyCache',
    'maxLoadDepth',
    'maxLinkDepth',
    'compilationLimits',
    'compilationContext',
    'warnings',
  ]) {
    if (!Object.hasOwn(normalized, key) && key in options)
      normalized[key] = options[key];
  }
  if (
    normalized.warnings !== undefined &&
    !error.isWarningCollector(normalized.warnings)
  ) {
    throw new TypeError('Expected "options.warnings" to be a mutable array');
  }
  normalized.compilationContext = error.getCompilationContext(normalized);
  delete normalized.compilationLimits;
  return normalized;
}

function renderPugneum(string, options) {
  options = normalizeOptions(options);
  if (typeof string !== 'string') {
    throw new TypeError(
      'Expected source code to be a string but got "' + typeof string + '"',
    );
  }
  return compileEntry(string, options);
}

function warningKey(warning) {
  // Accepted strings may contain any separator. Preserve the full semantic
  // detail independently of clipping applied to the displayed message.
  return JSON.stringify([
    warning.code,
    warning.filename,
    warning.line,
    warning.column,
    warning.msg === undefined ? warning.message : warning.msg,
  ]);
}

function validateWarnings(warnings) {
  if (!Array.isArray(warnings)) {
    throw new TypeError('Expected "warnings" to be an array');
  }

  const validated = new Array(warnings.length);
  for (let i = 0; i < warnings.length; i++) {
    const warning = warnings[i];
    if (!warning || typeof warning !== 'object' || Array.isArray(warning)) {
      throw new TypeError(`Expected warning at index ${i} to be an object`);
    }

    const versioned = warning.schemaVersion !== undefined;
    if (
      versioned &&
      (warning.schemaVersion !== error.DIAGNOSTIC_JSON_VERSION ||
        warning.severity !== 'warning' ||
        !warning.location ||
        typeof warning.location !== 'object' ||
        Array.isArray(warning.location))
    ) {
      throw new TypeError(
        `Expected warning at index ${i} to be a version ${error.DIAGNOSTIC_JSON_VERSION} warning record with a location object`,
      );
    }
    const code = warning.code;
    const message = versioned ? warning.displayMessage : warning.message;
    const msg = versioned ? warning.message : warning.msg;
    const location = versioned ? warning.location : warning;
    const filename = location.filename;
    const line = location.line;
    const column = location.column;
    if (typeof code !== 'string' || code.length === 0) {
      throw new TypeError(
        `Expected warning at index ${i} to have a non-empty string code`,
      );
    }
    if (typeof message !== 'string') {
      throw new TypeError(
        `Expected warning at index ${i} to have a string message`,
      );
    }
    if (msg !== undefined && typeof msg !== 'string') {
      throw new TypeError(
        `Expected warning at index ${i} to have a string msg`,
      );
    }
    if (versioned && typeof msg !== 'string') {
      throw new TypeError(
        `Expected warning at index ${i} to have a string message`,
      );
    }
    if (filename !== undefined && typeof filename !== 'string') {
      throw new TypeError(
        `Expected warning at index ${i} to have a string filename`,
      );
    }
    if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) {
      throw new TypeError(
        `Expected warning at index ${i} to have a positive integer line`,
      );
    }
    if (column !== undefined && (!Number.isSafeInteger(column) || column < 1)) {
      throw new TypeError(
        `Expected warning at index ${i} to have a positive integer column`,
      );
    }

    validated[i] = {code, message, msg, filename, line, column};
  }
  return validated;
}

function createWarningCollector(preferFallback = false) {
  const warnings = [];
  const seen = new Map();
  Object.defineProperty(warnings, 'push', {
    value: function () {
      const items = Array.from(arguments);
      const validated = validateWarnings(items);
      for (let i = 0; i < items.length; i++) {
        const key = warningKey(validated[i]);
        const index = seen.get(key);
        if (index !== undefined) {
          // Checked builds replace live warnings with output diagnostics.
          // A mixin can emit the same source warning in both contexts.
          if (preferFallback === true && items[i].fallbackOnly)
            warnings[index] = items[i];
          continue;
        }
        seen.set(key, warnings.length);
        Array.prototype.push.call(warnings, items[i]);
      }
      return warnings.length;
    },
  });
  return warnings;
}

// Print each distinct diagnostic once. General caller arrays may contain
// duplicates even though the CLI uses createWarningCollector() to discard
// repeated diagnostics as they arrive.
function emitWarnings(warnings) {
  warnings = validateWarnings(warnings);
  const seen = new Set();
  for (let i = 0; i < warnings.length; i++) {
    const key = warningKey(warnings[i]);
    if (seen.has(key)) continue;
    seen.add(key);
    // The PUGNEUM: namespace is an internal routing token (the error path never
    // shows it to users); strip it from the displayed warning header to match.
    const code = warnings[i].code.replace(/^PUGNEUM:/, '');
    process.stderr.write('warning ' + code + '\n');
    process.stderr.write(warnings[i].message + '\n\n');
  }
}

function renderPugneumFile(filename, options) {
  options = normalizeOptions(options);
  try {
    const compilation = options.compilationContext;
    filename = resolve(filename);
    const expectedSize = fs.statSync(filename).size;
    if (expectedSize > compilation.remaining('sourceBytes'))
      compilation.charge(
        'sourceBytes',
        expectedSize,
        {filename},
        'reading the entry source',
      );
    options.filename = filename;
    return compileEntry(fs.readFileSync(filename), options);
  } finally {
    error.clearSourceCache();
  }
}

exports.render = renderPugneum;
exports.renderFile = renderPugneumFile;
exports.createWarningCollector = createWarningCollector;
exports.emitWarnings = emitWarnings;
exports.createCompilationContext = error.createCompilationContext;
exports.DEFAULT_COMPILATION_LIMITS = error.DEFAULT_COMPILATION_LIMITS;
exports.build = function (configuration, options) {
  return require('./lib/build')(configuration, options);
};
exports.watch = function (configuration, options) {
  return require('./lib/watch')(configuration, options);
};
