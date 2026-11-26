'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const pg = require('../');
const compileEntry = require('./compile');
const readInput = require('./read-input');
const createRootedFilesystem = require('pugneum-filesystem');
const {readConfiguration, validateWarningPolicy} = require('./config');
const {diagnostic, exitCode, warningPolicy} = require('./diagnostics');
const {
  isExcluded,
  assetInventory,
  createClaims,
  destinationKey,
} = require('./inventory');
const filesystemErrors = createRootedFilesystem.ERROR_CODES;
const pgExtension = /\.pg$/;
const CLI_INPUT_ERROR = 'PUGNEUM:CLI_INPUT_ERROR';
const CLI_OUTPUT_ERROR = 'PUGNEUM:CLI_OUTPUT_ERROR';
const CLI_FEED_ERROR = 'PUGNEUM:CLI_FEED_ERROR';
const OUTPUT_MANIFEST = '.pugneum-manifest.json';
const OUTPUT_MANIFEST_VERSION = 1;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_FILES = 1000000;
const STAGED_FILE_CHUNK_BYTES = 64 * 1024;

function isPugneum(file) {
  return pgExtension.test(file);
}

function processDirectory(
  directory,
  f,
  activeDirectories,
  excludedDirectory,
  excluded = () => false,
) {
  if (directory === excludedDirectory) return;
  if (excluded(directory)) return;

  activeDirectories = activeDirectories || new Set();
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink()) return;
  // Inode (dev:ino) loop guard: defence-in-depth against directory cycles that
  // the per-entry symlink skip would not catch (e.g. hardlinked dirs / bind
  // mounts). On ordinary filesystems the symlink skips already prevent cycles.
  const inode = stat.dev + ':' + stat.ino;
  if (activeDirectories.has(inode)) return;
  activeDirectories.add(inode);

  try {
    // withFileTypes reads each entry's type from the same getdents the listing
    // already performs, so no extra per-entry stat is needed. Dirent type
    // checks use lstat semantics (a symlink reports isSymbolicLink, never the
    // target's type), matching the per-entry skip the old code did with
    // fs.lstatSync. Sort by code unit so failure and output order do not depend
    // on the filesystem's directory enumeration order or process locale.
    const entries = fs
      .readdirSync(directory, {withFileTypes: true})
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (let i = 0; i < entries.length; ++i) {
      const entry = entries[i];

      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        processDirectory(
          path.join(directory, entry.name),
          f,
          activeDirectories,
          excludedDirectory,
          excluded,
        );
      } else {
        if (
          isPugneum(entry.name) &&
          !excluded(path.join(directory, entry.name))
        ) {
          f(path.join(directory, entry.name));
        }
      }
    }
  } finally {
    // The inode is a recursion-stack guard, not a global de-duplication key:
    // separate directory entries can legitimately expose the same identity.
    activeDirectories.delete(inode);
  }
}

function rethrowOutputBoundary(error, relative) {
  if (error.code === filesystemErrors.WRITE_FAILED) {
    throw outputError(
      `Could not publish output transaction: ${error.path || relative}`,
      error,
    );
  }
  if (
    error.code === filesystemErrors.PATH_ESCAPE ||
    error.code === filesystemErrors.NOT_REGULAR_FILE ||
    error.code === filesystemErrors.NOT_DIRECTORY
  ) {
    const outputError = new Error(
      `Output path escapes output directory: ${relative}`,
      {cause: error},
    );
    outputError.code = CLI_OUTPUT_ERROR;
    throw outputError;
  }
  throw error;
}

function outputError(message, cause) {
  const error = new Error(message, cause ? {cause} : undefined);
  error.code = CLI_OUTPUT_ERROR;
  return error;
}

function rethrowInputBoundary(error, relative) {
  if (
    error.code === filesystemErrors.PATH_ESCAPE ||
    error.code === filesystemErrors.NOT_REGULAR_FILE ||
    error.code === filesystemErrors.NOT_DIRECTORY
  ) {
    const inputError = new Error(
      `Input path escapes input directory or is not a regular file: ${relative}`,
      {cause: error},
    );
    inputError.code = CLI_INPUT_ERROR;
    throw inputError;
  }
  throw error;
}

function prepareOutputDirectory(directory) {
  try {
    fs.mkdirSync(directory, {recursive: true});
    return fs.realpathSync(directory);
  } catch (error) {
    if (error && ['EEXIST', 'ELOOP', 'ENOTDIR'].includes(error.code)) {
      const directoryError = new Error(`Expected directory: '${directory}'`, {
        cause: error,
      });
      directoryError.code = 'ENOTDIR';
      directoryError.path = directory;
      throw directoryError;
    }
    throw error;
  }
}

function errorMessage(error) {
  if (error && typeof error.message === 'string') return error.message;
  try {
    return String(error);
  } catch (_) {
    return 'Unknown error';
  }
}

function rethrowFeedError(error) {
  let message;
  if (
    error &&
    typeof error.code === 'string' &&
    error.code.startsWith('PUGNEUM:')
  ) {
    message = errorMessage(error);
  } else {
    message = `Feed generation failed: ${errorMessage(error)}`;
  }
  const wrapped = new Error(message, {cause: error});
  wrapped.code = CLI_FEED_ERROR;
  throw wrapped;
}

function createStagingDirectory(outputDirectory) {
  const parent = path.dirname(outputDirectory);
  const basename = path.basename(outputDirectory) || 'root';
  return fs.mkdtempSync(path.join(parent, `.${basename}.pugneum-stage-`));
}

function removeStagingDirectory(directory, warnings) {
  if (directory === undefined) return;
  try {
    fs.rmSync(directory, {recursive: true, force: true});
  } catch (error) {
    warnings.push({
      code: 'PUGNEUM:STAGING_CLEANUP_FAILED',
      message: `Could not remove Pugneum staging directory '${directory}': ${errorMessage(
        error,
      )}`,
    });
  }
}

function stableDirectoryEntries(directory) {
  return fs
    .readdirSync(directory, {withFileTypes: true})
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function collectStagedFiles(root) {
  const files = [];

  function visit(relativeDirectory) {
    const directory = path.join(root, relativeDirectory);
    const entries = stableDirectoryEntries(directory);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const relative = path.join(relativeDirectory, entry.name);
      if (entry.isDirectory()) {
        visit(relative);
      } else if (entry.isFile()) {
        files.push(relative);
      } else {
        throw outputError(
          `Staged output is not a regular file or directory: ${relative}`,
        );
      }
    }
  }

  visit('');
  return files.sort();
}

function manifestKey(filename) {
  return process.platform === 'win32' ? filename.toLowerCase() : filename;
}

function validateManifestFiles(files) {
  if (!Array.isArray(files) || files.length > MAX_MANIFEST_FILES) {
    throw outputError(
      `Invalid Pugneum output manifest '${OUTPUT_MANIFEST}': files must be an array of at most ${MAX_MANIFEST_FILES} paths`,
    );
  }

  const destinations = new Set();
  return files.map((filename, index) => {
    const normalized =
      typeof filename === 'string' ? path.normalize(filename) : undefined;
    if (
      typeof filename !== 'string' ||
      filename === '' ||
      filename.includes('\0') ||
      path.isAbsolute(filename) ||
      normalized !== filename ||
      normalized === '.' ||
      normalized === '..' ||
      normalized.startsWith('..' + path.sep) ||
      manifestKey(normalized) === manifestKey(OUTPUT_MANIFEST)
    ) {
      throw outputError(
        `Invalid Pugneum output manifest '${OUTPUT_MANIFEST}': files[${index}] is not a canonical descendant path`,
      );
    }

    const key = manifestKey(normalized);
    if (destinations.has(key)) {
      throw outputError(
        `Invalid Pugneum output manifest '${OUTPUT_MANIFEST}': files[${index}] duplicates another destination`,
      );
    }
    destinations.add(key);
    return normalized;
  });
}

function readOutputManifest(outputFiles) {
  let source;
  try {
    source = outputFiles.readFile(OUTPUT_MANIFEST, {
      encoding: 'utf8',
      maxBytes: MAX_MANIFEST_BYTES,
    });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    if (error.code === filesystemErrors.LIMIT_EXCEEDED) {
      throw outputError(
        `Invalid Pugneum output manifest '${OUTPUT_MANIFEST}': file exceeds ${MAX_MANIFEST_BYTES} bytes`,
        error,
      );
    }
    rethrowOutputBoundary(error, OUTPUT_MANIFEST);
  }

  let manifest;
  try {
    manifest = JSON.parse(source);
  } catch (error) {
    throw outputError(
      `Invalid Pugneum output manifest '${OUTPUT_MANIFEST}': ${errorMessage(
        error,
      )}`,
      error,
    );
  }
  if (
    manifest === null ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    manifest.version !== OUTPUT_MANIFEST_VERSION
  ) {
    throw outputError(
      `Invalid Pugneum output manifest '${OUTPUT_MANIFEST}': expected version ${OUTPUT_MANIFEST_VERSION}`,
    );
  }
  return validateManifestFiles(manifest.files);
}

function serializeOutputManifest(files, compilation) {
  const source =
    JSON.stringify(
      {version: OUTPUT_MANIFEST_VERSION, files: validateManifestFiles(files)},
      null,
      2,
    ) + '\n';
  const bytes = Buffer.byteLength(source, 'utf8');
  if (bytes > MAX_MANIFEST_BYTES) {
    throw outputError(
      `Pugneum output manifest exceeds ${MAX_MANIFEST_BYTES} bytes`,
    );
  }
  compilation.charge(
    'outputBytes',
    bytes,
    {},
    'serializing the output manifest',
  );
  return source;
}

function* stagedFileChunks(filename) {
  let fd;
  try {
    fd = fs.openSync(
      filename,
      fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW || 0) |
        (fs.constants.O_NONBLOCK || 0),
    );
    if (!fs.fstatSync(fd).isFile()) {
      throw outputError(`Staged output is not a regular file: ${filename}`);
    }
    const buffer = Buffer.allocUnsafe(STAGED_FILE_CHUNK_BYTES);
    let bytesRead;
    do {
      bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead > 0) yield buffer.subarray(0, bytesRead);
    } while (bytesRead > 0);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function prepareParents(files) {
  const prepared = new Set();
  return (filename) => {
    const parent = path.dirname(filename);
    if (prepared.has(parent)) return;
    files.ensureDirectory(parent);
    prepared.add(parent);
  };
}

function publishStagedBuild(stagingDirectory, outputFiles, compilation) {
  const files = collectStagedFiles(stagingDirectory);
  const priorFiles = readOutputManifest(outputFiles);
  const current = new Set(files.map(manifestKey));
  const stale = priorFiles
    .filter((filename) => !current.has(manifestKey(filename)))
    .sort();
  const manifest = serializeOutputManifest(files, compilation);

  try {
    const prepare = prepareParents(outputFiles);
    for (let i = 0; i < files.length; i++) {
      prepare(files[i]);
    }
    const transaction = files.map((filename) => ({
      path: filename,
      chunks: stagedFileChunks(path.join(stagingDirectory, filename)),
    }));
    for (let i = 0; i < stale.length; i++) {
      transaction.push({path: stale[i], remove: true});
    }
    transaction.push({
      path: OUTPUT_MANIFEST,
      data: manifest,
      options: {encoding: 'utf8'},
    });
    outputFiles.writeFilesTransaction(transaction);
  } catch (error) {
    rethrowOutputBoundary(error, error.path || OUTPUT_MANIFEST);
  }
}

function canonicalPath(filename) {
  try {
    return fs.realpathSync(filename);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(
      canonicalPath(path.dirname(filename)),
      path.basename(filename),
    );
  }
}

function runBuild(configuration, cwd, pgOptions, warnings, options, state) {
  const config = readConfiguration(configuration, cwd);
  state.watchDirectories = [
    config.inputDirectory,
    config.baseDirectory,
    ...config.assets.map((mapping) => path.resolve(cwd, mapping.from)),
    ...config.watchTargets,
  ];
  state.policy =
    options.warningsAsErrors === undefined
      ? config.warningsAsErrors
      : options.warningsAsErrors;
  validateWarningPolicy(state.policy);
  const {
    baseDirectory,
    inputDirectory,
    outputDirectory,
    compilationLimits,
    feeds,
    exclude,
    assets,
    siteUrl,
    checks,
  } = config;
  try {
    pgOptions.compilationContext =
      pg.createCompilationContext(compilationLimits);
  } catch (error) {
    const inputError = new Error(errorMessage(error), {cause: error});
    inputError.code = CLI_INPUT_ERROR;
    throw inputError;
  }
  // baseDirectory is the include-containment root; default it to the input
  // tree so default-deny is always on even when the config omits it.
  pgOptions.basedir = baseDirectory || inputDirectory;

  const resolvedInputDir = fs.realpathSync(inputDirectory);
  const inputFiles = createRootedFilesystem(resolvedInputDir);
  const resolvedOutputDir = path.resolve(outputDirectory);
  const realOutputDir = options.check
    ? canonicalPath(resolvedOutputDir)
    : prepareOutputDirectory(resolvedOutputDir);
  const outputFiles = fs.existsSync(realOutputDir)
    ? createRootedFilesystem(realOutputDir)
    : null;
  state.outputDirectory = realOutputDir;
  state.watchDirectories.push(resolvedInputDir, canonicalPath(baseDirectory));
  const outputRelativeToInput = path.relative(resolvedInputDir, realOutputDir);
  const nestedOutputDir =
    outputRelativeToInput &&
    !path.isAbsolute(outputRelativeToInput) &&
    outputRelativeToInput !== '..' &&
    !outputRelativeToInput.startsWith('..' + path.sep)
      ? realOutputDir
      : undefined;

  // Freeze the source inventory before creating a sibling staging directory.
  // This keeps a nested output/staging layout from becoming input during the
  // same build and makes the later compile order deterministic.
  const inputs = [];
  processDirectory(
    resolvedInputDir,
    (input) => inputs.push(input),
    undefined,
    nestedOutputDir,
    (filename) =>
      isExcluded(path.relative(resolvedInputDir, filename), exclude),
  );

  const copied = assetInventory(assets, cwd, realOutputDir);
  for (const asset of copied)
    state.dependencies.add(path.join(asset.root, asset.relative));
  for (const mapping of assets)
    state.watchDirectories.push(path.resolve(cwd, mapping.from));
  for (const input of inputs) state.dependencies.add(input);
  const claim = createClaims();
  for (const input of inputs)
    claim(
      path.relative(resolvedInputDir, input).replace(pgExtension, '.html'),
      'page',
    );
  for (const asset of copied)
    asset.destination = claim(asset.destination, 'asset');
  const priorFiles = new Set(
    (outputFiles ? readOutputManifest(outputFiles) : []).map(destinationKey),
  );
  for (const asset of copied) {
    if (!outputFiles) continue;
    try {
      outputFiles.assertWritableFile(asset.destination);
    } catch (error) {
      if (error.code !== 'ENOENT')
        rethrowOutputBoundary(error, asset.destination);
    }
    if (
      !priorFiles.has(destinationKey(asset.destination)) &&
      fs.existsSync(path.join(realOutputDir, asset.destination))
    ) {
      throw outputError(
        `Refusing to overwrite an unmanaged asset: ${asset.destination}`,
      );
    }
  }

  let stagingDirectory;
  try {
    stagingDirectory = options.check
      ? fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-check-'))
      : createStagingDirectory(realOutputDir);
    const stagingFiles = createRootedFilesystem(stagingDirectory);
    const prepare = prepareParents(stagingFiles);

    for (const asset of copied) {
      const compilation = pgOptions.compilationContext;
      const input = createRootedFilesystem(asset.root);
      const bytes = readInput(
        input,
        asset.relative,
        compilation,
        path.join(asset.root, asset.relative),
        'copying asset',
      );
      compilation.charge(
        'sourceBytes',
        bytes.length,
        {filename: path.join(asset.root, asset.relative)},
        'copying asset',
      );
      compilation.charge('outputBytes', bytes.length, {}, 'copying asset');
      prepare(asset.destination);
      stagingFiles.writeFileAtomic(asset.destination, bytes);
    }

    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i];
      // Compute the relative path against the SAME base the walk uses
      // (resolvedInputDir, the realpath). Using the raw inputDirectory here would
      // diverge whenever the input dir is a symlink (or has a symlinked parent
      // component): path.relative resolves it lexically against cwd while every
      // walked input is symlink-resolved, yielding a spurious ../-laden path that
      // trips the output-escape guard below and aborts the whole build.
      const relative = path.relative(resolvedInputDir, input);
      const outputPath = relative.replace(pgExtension, '.html');
      try {
        let source;
        try {
          source = readInput(
            inputFiles,
            relative,
            pgOptions.compilationContext,
            input,
            'reading the entry source',
          );
        } catch (error) {
          rethrowInputBoundary(error, relative);
        }
        const output = compileEntry(
          source,
          Object.assign({}, pgOptions, {filename: input}),
        );
        try {
          prepare(outputPath);
          stagingFiles.writeFileAtomic(outputPath, output, {encoding: 'utf8'});
        } catch (error) {
          rethrowOutputBoundary(error, outputPath);
        }
      } catch (error) {
        if (!options.check) throw error;
        state.failures.push(error);
        if (error.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED') break;
      }
    }

    state.files = collectStagedFiles(stagingDirectory);
    if (state.failures.length) return;

    if (feeds && feeds.enabled !== false) {
      // pugneum-feed is an optional peer dependency. Detect its absence with an
      // isolated resolution probe: only failure here means "not installed". A
      // MODULE_NOT_FOUND raised while loading a present package can instead name
      // one of its transitive dependencies and is handled as a feed failure.
      let feedAvailable = true;
      try {
        require.resolve('pugneum-feed');
      } catch (resolveError) {
        if (resolveError && resolveError.code === 'MODULE_NOT_FOUND') {
          feedAvailable = false;
          warnings.push({
            code: 'PUGNEUM:FEED_NOT_INSTALLED',
            message: 'pugneum-feed is not installed, skipping feed generation',
          });
        } else {
          throw resolveError;
        }
      }

      if (feedAvailable) {
        for (const filename of [feeds.atom, feeds.rss]) {
          if (
            typeof filename === 'string' &&
            manifestKey(path.normalize(filename)) ===
              manifestKey(OUTPUT_MANIFEST)
          ) {
            throw outputError(
              `Invalid feed output '${filename}': expected a canonical descendant path other than the ownership manifest`,
            );
          }
        }
        try {
          const generateFeeds = require('pugneum-feed');
          claim(
            feeds.atom === undefined ? 'atom.xml' : feeds.atom,
            'Atom feed',
          );
          claim(feeds.rss === undefined ? 'rss.xml' : feeds.rss, 'RSS feed');
          generateFeeds({
            compilationContext: pgOptions.compilationContext,
            outputDirectory: stagingDirectory,
            writeDirectory: stagingDirectory,
            feeds: feeds,
          });
        } catch (feedError) {
          // Loading a present package can fail on initialization or a transitive
          // dependency just as invocation can. Both are feed failures, while
          // only the resolution probe above represents an absent optional peer.
          rethrowFeedError(feedError);
        }
      }
    }

    state.files = collectStagedFiles(stagingDirectory);
    if (options.check && checks !== false) {
      state.extraDiagnostics = require('./check')({
        files: state.files,
        stagingFiles,
        outputFiles,
        outputDirectory: realOutputDir,
        priorFiles: [...priorFiles],
        compilation: pgOptions.compilationContext,
        siteUrl,
        checks,
      });
      state.checked = checks === undefined || checks === true ? {} : checks;
    }
    if (
      options.check ||
      warningPolicy(
        warnings.map((entry) => diagnostic(entry, 'warning')),
        state.policy,
      ).some((entry) => entry.severity === 'error')
    )
      return;

    // Nothing under the published output root changes until page rendering and
    // optional feed generation have both completed. The final transaction also
    // replaces the ownership manifest and removes only its now-stale paths.
    publishStagedBuild(
      stagingDirectory,
      outputFiles,
      pgOptions.compilationContext,
    );
    state.published = true;
  } finally {
    removeStagingDirectory(
      stagingDirectory,
      state.published ? state.postPublicationWarnings : warnings,
    );
  }
}

module.exports = function build(configuration, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Build options must be an object');
  const cwd = path.resolve(options.cwd || process.cwd());
  if (options.check !== undefined && typeof options.check !== 'boolean')
    throw new TypeError('Build check option must be a boolean');
  const warnings = pg.createWarningCollector();
  const pgOptions = {dependencyCache: new Map(), warnings};
  const state = {
    files: [],
    failures: [],
    extraDiagnostics: [],
    postPublicationWarnings: [],
    published: false,
    dependencies: new Set(),
  };
  if (configuration === undefined || typeof configuration === 'string')
    state.dependencies.add(path.resolve(cwd, configuration || 'pugneum.json'));
  try {
    runBuild(configuration, cwd, pgOptions, warnings, options, state);
  } catch (error) {
    state.failures.push(error);
  } finally {
    require('pugneum-error').clearSourceCache();
  }
  for (const dependency of pgOptions.dependencyCache.keys())
    state.dependencies.add(dependency);
  const compilerWarnings = warnings.filter(
    (entry) =>
      !state.checked ||
      !(
        (entry.code === 'PUGNEUM:IMG_WITHOUT_ALT' &&
          state.checked.images !== false) ||
        (entry.code === 'PUGNEUM:DUPLICATE_ID' &&
          state.checked.duplicates !== false)
      ),
  );
  const diagnostics = warningPolicy(
    [
      ...compilerWarnings.map((warning) => diagnostic(warning, 'warning')),
      ...state.failures.map((error) => diagnostic(error)),
      ...state.extraDiagnostics,
    ],
    state.policy,
  );
  // Publication is already committed. Housekeeping warnings remain visible,
  // but cannot retroactively turn success into a failed-build result.
  diagnostics.push(
    ...state.postPublicationWarnings.map((warning) =>
      diagnostic(warning, 'warning'),
    ),
  );
  const status = exitCode(diagnostics);
  return {
    schemaVersion: 1,
    ok: status === 0,
    published: state.published,
    exitCode: status,
    files: state.files,
    outputDirectory: state.outputDirectory,
    dependencies: [...state.dependencies].sort(),
    watchDirectories: [...new Set(state.watchDirectories || [])].sort(),
    diagnostics,
  };
};
