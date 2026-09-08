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
  const exclude =
    configuration.exclude === undefined ? [] : configuration.exclude;
  if (
    !Array.isArray(exclude) ||
    exclude.length > 1024 ||
    exclude.some(
      (pattern) =>
        typeof pattern !== 'string' ||
        !pattern ||
        pattern.length > 1024 ||
        pattern.includes('\\') ||
        pattern.includes('\0') ||
        pattern.startsWith('/') ||
        /^[A-Za-z]:/.test(pattern) ||
        pattern.split('/').some((part) => part === '..' || part === '.'),
    )
  ) {
    throw inputError(
      '"exclude" must be an array of relative patterns using /, *, **, and ?',
    );
  }
  const assets = configuration.assets === undefined ? [] : configuration.assets;
  if (
    !Array.isArray(assets) ||
    assets.length > 1024 ||
    assets.some(
      (mapping) =>
        !mapping ||
        typeof mapping !== 'object' ||
        Array.isArray(mapping) ||
        Object.keys(mapping).some((key) => key !== 'from' && key !== 'to') ||
        typeof mapping.from !== 'string' ||
        !mapping.from ||
        typeof mapping.to !== 'string' ||
        !mapping.to ||
        mapping.to.includes('\\') ||
        mapping.to.includes('\0') ||
        mapping.from.includes('\0') ||
        mapping.to.startsWith('/') ||
        /^[A-Za-z]:/.test(mapping.to) ||
        mapping.to.split('/').includes('..'),
    )
  ) {
    throw inputError(
      '"assets" must contain {from, to} mappings with relative output paths',
    );
  }
  return {
    ...configuration,
    inputDirectory: path.resolve(cwd, inputDirectory),
    outputDirectory: path.resolve(cwd, outputDirectory),
    baseDirectory: path.resolve(cwd, baseDirectory || inputDirectory),
    exclude: exclude.slice(),
    assets: assets.map((mapping) => ({...mapping})),
  };
}

module.exports = {readConfiguration, inputError};
