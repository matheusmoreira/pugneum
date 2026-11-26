const fs = require('fs');
const path = require('path');
const resolve = path.resolve;

const error = require('pugneum-error');
const compileEntry = require('./lib/compile');

function isMutableArray(value) {
  return (
    Array.isArray(value) &&
    Object.isExtensible(value) &&
    Object.getOwnPropertyDescriptor(value, 'length').writable
  );
}

function normalizeOptions(options, overrides) {
  if (options == null) options = {};
  if (
    typeof options !== 'object' ||
    Array.isArray(options) ||
    Object.prototype.toString.call(options) !== '[object Object]'
  ) {
    throw new TypeError('Expected "options" to be an object-like option bag');
  }

  const hasWarnings = Object.prototype.hasOwnProperty.call(options, 'warnings');
  const warnings = hasWarnings ? options.warnings : undefined;
  if (hasWarnings && !isMutableArray(warnings)) {
    throw new TypeError('Expected "options.warnings" to be a mutable array');
  }

  const normalized = {};
  for (const key of Reflect.ownKeys(options)) {
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (descriptor && descriptor.enumerable && key !== 'warnings') {
      normalized[key] = options[key];
    }
  }
  Object.assign(normalized, overrides);
  // Object.assign intentionally ignores non-enumerable properties. Warning
  // ownership, however, is defined by an own property, so preserve that sink
  // explicitly while ignoring a collector inherited from a prototype.
  if (hasWarnings) normalized.warnings = warnings;

  return {options: normalized, ownsWarnings: !hasWarnings};
}

function attachCompilationContext(options) {
  const context = error.getCompilationContext(options);
  delete options.compilationLimits;
  options.compilationContext = context;
  return context;
}

function renderPugneum(string, options) {
  // If the caller supplies a warnings array we collect into it and let them
  // surface the diagnostics; otherwise we own them and emit them ourselves so
  // nothing fails silently.
  const normalized = normalizeOptions(options);
  if (typeof string !== 'string') {
    throw new TypeError(
      'Expected source code to be a string but got "' + typeof string + '"',
    );
  }
  return compileEntry(string, normalized.options, normalized.ownsWarnings);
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

function createWarningCollector() {
  const warnings = [];
  const seen = new Set();
  Object.defineProperty(warnings, 'push', {
    value: function () {
      const items = Array.from(arguments);
      const validated = validateWarnings(items);
      for (let i = 0; i < items.length; i++) {
        const key = warningKey(validated[i]);
        if (seen.has(key)) continue;
        seen.add(key);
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
  const normalized = normalizeOptions(options);
  options = normalized.options;
  try {
    const compilation = attachCompilationContext(options);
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
    return compileEntry(
      fs.readFileSync(filename),
      options,
      normalized.ownsWarnings,
    );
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
