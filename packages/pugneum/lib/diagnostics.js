'use strict';

const {DIAGNOSTIC_JSON_VERSION} = require('pugneum-error');
const BUILD_JSON_VERSION = 2;

function diagnostic(error, severity = 'error', includeFeedCause = true) {
  if (error && typeof error.toJSON === 'function') return error.toJSON();
  const code =
    error && typeof error.code === 'string'
      ? error.code
      : 'PUGNEUM:BUILD_FAILED';
  let displayMessage =
    error && typeof error.message === 'string' ? error.message : String(error);
  const messages = {
    ENOENT: 'Path not found',
    ENOTDIR: 'Expected directory',
    EISDIR: 'Expected file',
    EACCES: 'Permission denied',
  };
  if (messages[code] && error.path !== undefined)
    displayMessage = `${messages[code]}: '${error.path}'`;
  return {
    schemaVersion: DIAGNOSTIC_JSON_VERSION,
    code,
    severity: (error && error.severity) || severity,
    message: (error && error.msg) || displayMessage,
    displayMessage,
    location: {
      ...(error && error.filename !== undefined
        ? {filename: error.filename}
        : {}),
      ...(error && error.line !== undefined ? {line: error.line} : {}),
      ...(error && error.column !== undefined ? {column: error.column} : {}),
    },
    ...(includeFeedCause &&
    code === 'PUGNEUM:CLI_FEED_ERROR' &&
    error.cause !== undefined
      ? {cause: diagnostic(error.cause, 'error', false)}
      : {}),
  };
}

function exitCode(diagnostics) {
  const error = diagnostics.find((entry) => entry.severity === 'error');
  if (!error) return 0;
  return (
    {
      'PUGNEUM:CLI_INPUT_ERROR': 1,
      'PUGNEUM:CLI_OUTPUT_ERROR': 1,
      ENOENT: 2,
      EACCES: 3,
      ENOTDIR: 4,
      'PUGNEUM:FILESYSTEM_NOT_DIRECTORY': 4,
      EISDIR: 5,
      'PUGNEUM:CLI_FEED_ERROR': 7,
    }[error.code] || 6
  );
}

function printDiagnostics(diagnostics, stream = process.stderr) {
  for (const entry of diagnostics) {
    if (
      entry.severity === 'warning' &&
      entry.code !== 'PUGNEUM:FEED_NOT_INSTALLED'
    ) {
      stream.write('warning ' + entry.code.replace(/^PUGNEUM:/, '') + '\n');
    }
    stream.write(entry.displayMessage + '\n');
    if (
      entry.severity === 'warning' &&
      entry.code !== 'PUGNEUM:FEED_NOT_INSTALLED'
    )
      stream.write('\n');
  }
}

function warningPolicy(records, policy) {
  return records.map((entry) =>
    entry.severity === 'warning' &&
    (policy === true ||
      (Array.isArray(policy) &&
        policy.some(
          (code) => entry.code === code || entry.code === 'PUGNEUM:' + code,
        )))
      ? {...entry, severity: 'error'}
      : entry,
  );
}

module.exports = {
  BUILD_JSON_VERSION,
  diagnostic,
  exitCode,
  printDiagnostics,
  warningPolicy,
};
