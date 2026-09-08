'use strict';

const fs = require('node:fs');
const path = require('node:path');

function inputError(message, cause) {
  const error = new Error(message, cause ? {cause} : undefined);
  error.code = 'PUGNEUM:CLI_INPUT_ERROR';
  return error;
}

function readConfiguration(configuration, cwd) {
  if (configuration === undefined) configuration = 'pugneum.json';
  if (typeof configuration === 'string') {
    const filename = path.resolve(cwd, configuration);
    const input = fs.readFileSync(filename, 'utf8');
    try {
      configuration = JSON.parse(input);
    } catch (error) {
      throw inputError(`Invalid JSON in ${filename}: ${error.message}`, error);
    }
  }
  if (
    !configuration ||
    typeof configuration !== 'object' ||
    Array.isArray(configuration)
  ) {
    throw inputError('pugneum.json must contain a JSON object');
  }
  const {inputDirectory, outputDirectory, baseDirectory} = configuration;
  if (!inputDirectory || !outputDirectory) {
    throw inputError('"inputDirectory" and "outputDirectory" are required');
  }
  if (
    typeof inputDirectory !== 'string' ||
    typeof outputDirectory !== 'string'
  ) {
    throw inputError('"inputDirectory" and "outputDirectory" must be strings');
  }
  if (baseDirectory != null && typeof baseDirectory !== 'string') {
    throw inputError('"baseDirectory" must be a string');
  }
  return {
    ...configuration,
    inputDirectory: path.resolve(cwd, inputDirectory),
    outputDirectory: path.resolve(cwd, outputDirectory),
    baseDirectory: path.resolve(cwd, baseDirectory || inputDirectory),
  };
}

module.exports = {readConfiguration, inputError};
