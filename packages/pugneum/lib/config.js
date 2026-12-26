'use strict';

const fs = require('node:fs');
const path = require('node:path');
const createSiteMapping = require('pugneum-filesystem/site-mapping');

function absolutePath(cwd, filename) {
  // POSIX resolves symlinks before later '..' components. Keep the route for
  // native filesystem probes and disposable-output dependency checks.
  if (path.sep === '/')
    return path.isAbsolute(filename) ? filename : cwd + path.sep + filename;
  return path.resolve(cwd, filename);
}

// Yield the physical entries a route needs, including a symlink itself and
// directories traversed before '..'. The caller supplies its filesystem view.
function* pathComponents(filename, linkTarget) {
  const absolute = absolutePath(process.cwd(), filename);
  let current = path.parse(absolute).root;
  const pending = absolute.slice(current.length).split(path.sep).reverse();
  let links = 0;
  while (pending.length) {
    const part = pending.pop();
    if (!part || part === '.') continue;
    if (part === '..') {
      current = path.dirname(current);
      continue;
    }
    const candidate = path.join(current, part);
    yield candidate;
    const target = linkTarget(candidate);
    if (target === undefined) {
      current = candidate;
      continue;
    }
    if (++links > 40) {
      const error = new Error(`Too many source symlinks: ${filename}`);
      error.code = 'ELOOP';
      throw error;
    }
    const root = path.parse(target).root;
    if (path.isAbsolute(target)) current = root;
    pending.push(...target.slice(root.length).split(path.sep).reverse());
  }
}

function inputError(message, cause) {
  const error = new Error(message, cause ? {cause} : undefined);
  error.code = 'PUGNEUM:CLI_INPUT_ERROR';
  return error;
}

function readConfiguration(configuration, cwd) {
  if (configuration === undefined) configuration = 'pugneum.json';
  if (typeof configuration === 'string') {
    const filename = absolutePath(cwd, configuration);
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
  for (const [name, value] of Object.entries({
    inputDirectory,
    outputDirectory,
    baseDirectory,
  })) {
    if (value?.includes('\0'))
      throw inputError(name + ' cannot contain a NUL character');
  }
  validateWarningPolicy(configuration.warningsAsErrors);
  const extensionless = configuration.extensionless;
  if (extensionless !== undefined && typeof extensionless !== 'boolean')
    throw inputError('"extensionless" must be a boolean');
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
      siteUrl = createSiteMapping(configuration.siteUrl);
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
        (path.sep === '\\' && /[\\:]/.test(pattern)) ||
        pattern.includes('\0') ||
        pattern.startsWith('/') ||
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
        (path.sep === '\\' && /[\\:]/.test(mapping.to)) ||
        mapping.to.includes('\0') ||
        mapping.from.includes('\0') ||
        mapping.to.startsWith('/') ||
        mapping.to.split('/').includes('..'),
    )
  ) {
    throw inputError(
      '"assets" must contain {from, to} mappings with relative output paths',
    );
  }
  return {
    ...configuration,
    inputDirectory: absolutePath(cwd, inputDirectory),
    outputDirectory: absolutePath(cwd, outputDirectory),
    baseDirectory: absolutePath(cwd, baseDirectory || inputDirectory),
    exclude: exclude.slice(),
    assets: assets.map(({from, to}) => ({from: absolutePath(cwd, from), to})),
    siteUrl: siteUrl && siteUrl.href,
    extensionless: extensionless === true,
    watchTargets: watchTargets.map((name) => absolutePath(cwd, name)),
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

module.exports = {
  readConfiguration,
  inputError,
  validateWarningPolicy,
  absolutePath,
  pathComponents,
};
