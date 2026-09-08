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
  validateWarningPolicy(configuration.warningsAsErrors);
  const watchTargets =
    configuration.watchTargets === undefined ? [] : configuration.watchTargets;
  if (
    !Array.isArray(watchTargets) ||
    watchTargets.length > 1024 ||
    watchTargets.some(
      (name) => typeof name !== 'string' || !name || name.includes('\0'),
    )
  )
    throw inputError(
      '"watchTargets" must be an array of file or directory names',
    );
  const checks = configuration.checks;
  if (
    checks !== undefined &&
    checks !== false &&
    checks !== true &&
    (!checks ||
      typeof checks !== 'object' ||
      Array.isArray(checks) ||
      Object.entries(checks).some(
        ([key, value]) =>
          !['links', 'references', 'images', 'duplicates'].includes(key) ||
          typeof value !== 'boolean',
      ))
  )
    throw inputError(
      '"checks" must be a boolean or an object with boolean links, references, images, and duplicates fields',
    );
  let siteUrl;
  if (configuration.siteUrl !== undefined) {
    try {
      if (typeof configuration.siteUrl !== 'string') throw new Error();
      siteUrl = new URL(configuration.siteUrl);
      if (
        !['http:', 'https:'].includes(siteUrl.protocol) ||
        siteUrl.username ||
        siteUrl.password ||
        siteUrl.search ||
        siteUrl.hash
      )
        throw new Error();
      if (!siteUrl.pathname.endsWith('/')) siteUrl.pathname += '/';
    } catch (_) {
      throw inputError(
        '"siteUrl" must be an absolute HTTP(S) directory URL without credentials, query, or fragment',
      );
    }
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
    siteUrl: siteUrl && siteUrl.href,
    watchTargets: watchTargets.map((name) => path.resolve(cwd, name)),
  };
}

function validateWarningPolicy(value) {
  if (
    value !== undefined &&
    typeof value !== 'boolean' &&
    (!Array.isArray(value) ||
      value.length > 1024 ||
      value.some(
        (code) =>
          typeof code !== 'string' ||
          !/^(?:PUGNEUM:)?[A-Z][A-Z0-9_]*$/.test(code),
      ))
  )
    throw inputError(
      'warningsAsErrors must be a boolean or an array of diagnostic codes',
    );
}

module.exports = {readConfiguration, inputError, validateWarningPolicy};
