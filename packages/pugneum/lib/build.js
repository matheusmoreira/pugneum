'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const pg = require('../');
const compileEntry = require('./compile');
const readInput = require('./read-input');
const createRootedFilesystem = require('pugneum-filesystem');
const {
  matchesEntry,
  sameIdentity,
} = require('pugneum-filesystem/path-identity');
const {
  readConfiguration,
  inputError,
  validateWarningPolicy,
  absolutePath,
  pathComponents,
} = require('./config');
const {
  BUILD_JSON_VERSION,
  diagnostic,
  exitCode,
  warningPolicy,
} = require('./diagnostics');
const {
  isExcluded,
  assetInventory,
  createClaims,
  isBuildArtifact,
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

function isPugneum(file) {
  return pgExtension.test(file);
}

function processDirectory(
  directory,
  f,
  activeDirectories,
  excludedIdentity,
  excluded = () => false,
) {
  if (excluded(directory)) return;

  activeDirectories = activeDirectories || new Set();
  const stat = fs.lstatSync(directory, {bigint: true});
  if (stat.isSymbolicLink() || sameIdentity(excludedIdentity, stat)) return;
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

      if (
        entry.isSymbolicLink() ||
        (entry.isDirectory() && isBuildArtifact(entry.name))
      )
        continue;

      if (entry.isDirectory()) {
        processDirectory(
          path.join(directory, entry.name),
          f,
          activeDirectories,
          excludedIdentity,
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

function prepareOutputDirectory(directory, observer) {
  try {
    const missing = [];
    let parent = directory;
    for (;;) {
      try {
        if (!fs.statSync(parent).isDirectory())
          throw Object.assign(new Error('output parent is not a directory'), {
            code: 'ENOTDIR',
          });
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        missing.push(parent);
        parent = path.dirname(parent);
      }
    }
    // Attribute each creation to this build even if later compilation fails.
    // An independently created directory is never reported as our own work.
    for (const filename of missing.reverse()) {
      try {
        fs.mkdirSync(filename);
      } catch (error) {
        if (error.code === 'EEXIST' && fs.statSync(filename).isDirectory())
          continue;
        throw error;
      }
      if (observer) observer.createdDirectory(filename);
    }
    const canonical = fs.realpathSync.native(directory);
    // A newly created component can acquire a different stored spelling.
    // Check each differing ancestor so a redirected symlink cannot pass
    // just because its descendant still resolves to the same directory.
    let requested = directory;
    let stored = canonical;
    while (requested !== stored) {
      const entry = fs.lstatSync(requested, {bigint: true});
      if (
        !entry.isDirectory() ||
        !sameIdentity(entry, fs.lstatSync(stored, {bigint: true}))
      )
        throw outputError('Output parent changed while preparing publication');
      const requestedParent = path.dirname(requested);
      const storedParent = path.dirname(stored);
      if (requestedParent === requested && storedParent === stored) break;
      requested = requestedParent;
      stored = storedParent;
    }
    return canonical;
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

// Prospective-name probes and check staging follow the same volume policy.
function makeCheckDirectory(prefix) {
  try {
    return fs.mkdtempSync(prefix);
  } catch (error) {
    if (['EACCES', 'EPERM', 'EROFS'].includes(error.code))
      return fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-check-'));
    throw error;
  }
}

function createStagingDirectory(outputDirectory, check) {
  let parent = path.dirname(outputDirectory);
  const basename = path.basename(outputDirectory).slice(0, 64) || 'root';
  const prefix = `.${basename}.pugneum-stage-`;
  for (;;) {
    try {
      const name = path.join(parent, prefix);
      return check ? makeCheckDirectory(name) : fs.mkdtempSync(name);
    } catch (error) {
      if (!check) throw error;
      // Inherit the publication's naming rules without creating a missing
      // output parent. A read-only destination can still be checked in temp.
      const ancestor = path.dirname(parent);
      if (error.code === 'ENOENT' && ancestor !== parent) {
        parent = ancestor;
        continue;
      }
      throw error;
    }
  }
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
      normalized === OUTPUT_MANIFEST
    ) {
      throw outputError(
        `Invalid Pugneum output manifest '${OUTPUT_MANIFEST}': files[${index}] is not a canonical descendant path`,
      );
    }

    if (destinations.has(normalized)) {
      throw outputError(
        `Invalid Pugneum output manifest '${OUTPUT_MANIFEST}': files[${index}] duplicates another destination`,
      );
    }
    destinations.add(normalized);
    return normalized;
  });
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

function prepareParents(files) {
  const prepared = new Set();
  return (filename) => {
    const parent = path.dirname(filename);
    if (prepared.has(parent)) return;
    files.ensureDirectory(parent);
    prepared.add(parent);
  };
}

function containsPath(directory, filename, includeRoot, existing, check) {
  if (directory === filename) return includeRoot;
  if (
    filename.startsWith(
      directory.endsWith(path.sep) ? directory : directory + path.sep,
    )
  )
    return true;
  // Only the volume can decide which other spellings name this directory.
  // Compare the directory with the applicable ancestors, including missing
  // components that a first publication would create.
  const ancestors = [];
  let candidate = includeRoot ? filename : path.dirname(filename);
  for (;;) {
    if (
      existing &&
      sameIdentity(
        existing,
        fs.statSync(candidate, {bigint: true, throwIfNoEntry: false}),
      )
    )
      return true;
    if (!existing) ancestors.push(candidate);
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return (
    !existing &&
    matchesEntry(directory, ancestors, {
      mkdtemp: check ? makeCheckDirectory : fs.mkdtempSync,
      allowTempFallback: check,
    })
  );
}

function assertOutsideOutput(
  outputDirectory,
  checkOnly,
  filename,
  kind,
  allowRoot = false,
  lookupProbe = false,
) {
  const existing = fs.statSync(outputDirectory, {
    bigint: true,
    throwIfNoEntry: false,
  });
  function check(candidate, intermediate = false) {
    if (
      containsPath(
        outputDirectory,
        candidate,
        !allowRoot && !intermediate,
        existing,
        checkOnly,
      )
    )
      throw outputError(
        `The disposable output directory must not contain ${kind}: ${filename}`,
      );
  }
  let canonical, blocked;
  try {
    canonical = canonicalPath(filename);
  } catch (error) {
    if (!lookupProbe || !error.code) throw error;
    blocked = error;
  }
  if (canonical) check(canonical);
  function linkTarget(candidate) {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink()) return fs.readlinkSync(candidate);
    // Only the prefix through the obstructing file participates in a failed
    // lookup. Its replacement could change package selection on the next build.
    if (blocked && !stat.isDirectory()) throw blocked;
  }
  try {
    for (const component of pathComponents(filename, linkTarget))
      check(component, true);
  } catch (error) {
    if (error.code === 'ENOENT' || (blocked && error.code === blocked.code))
      return;
    if (error.code === 'ELOOP') throw outputError(error.message, error);
    throw error;
  }
}

function canonicalPath(filename, links = new Set()) {
  try {
    // Match actual IO: a symlink before '..' in another link's target must be
    // followed before taking the parent, including for output replacement.
    return fs.realpathSync.native(filename);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Missing descendants can be created, including harmless '.' components.
    // An unresolved '..' must not select an unrelated existing directory.
    const name = path.basename(filename);
    if (name === '..') throw error;
    const parent = path.dirname(filename);
    if (name === '.') return canonicalPath(parent, links);
    const entry = absolutePath(parent, name);
    let stat;
    try {
      stat = fs.lstatSync(entry);
    } catch (failure) {
      if (failure.code !== 'ENOENT') throw failure;
    }
    if (stat?.isSymbolicLink()) {
      if (links.has(entry) || links.size >= 40) {
        const failure = new Error(`Too many symlinks: ${filename}`);
        failure.code = 'ELOOP';
        throw failure;
      }
      links.add(entry);
      // An existing link selects its target even before that target exists.
      // Keep its literal route so nested links precede any '..' component.
      return canonicalPath(absolutePath(parent, fs.readlinkSync(entry)), links);
    }
    return path.join(canonicalPath(parent, links), name);
  }
}

function resolveOutputDirectory(directory) {
  try {
    const resolved = canonicalPath(directory);
    if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
      const error = new Error('output is not a directory');
      error.code = 'ENOTDIR';
      throw error;
    }
    return resolved;
  } catch (error) {
    if (['EEXIST', 'ELOOP', 'ENOTDIR'].includes(error.code)) {
      const failure = new Error(`Expected directory: '${directory}'`, {
        cause: error,
      });
      failure.code = 'ENOTDIR';
      failure.path = directory;
      throw failure;
    }
    throw error;
  }
}

function validateOutputDependencies(state, dependencyCache, check) {
  for (const filename of dependencyCache.keys()) {
    state.dependencies.add(filename);
    state.lookupProbes.delete(filename);
  }
  if (!state.outputDirectory) return;
  try {
    for (const filename of state.dependencies)
      assertOutsideOutput(
        state.outputDirectory,
        check,
        filename,
        'a loaded source dependency',
        false,
        state.lookupProbes.has(filename),
      );
  } catch (error) {
    // Discovery can invalidate a previously eligible preview root, including
    // when compilation fails before reaching the publication checks.
    state.outputDirectory = undefined;
    throw error;
  }
}

function runBuild(configuration, cwd, pgOptions, warnings, options, state) {
  const config = readConfiguration(configuration, cwd);
  state.siteUrl = config.siteUrl;
  state.extensionless = config.extensionless;
  state.watchDirectories = [
    config.inputDirectory,
    config.baseDirectory,
    ...config.assets.map((mapping) => absolutePath(cwd, mapping.from)),
    ...config.watchTargets,
  ];
  // Remember root identity before any validation probe can fail. Recursive
  // content capture follows once the physical output exclusion is known.
  if (state.observer)
    state.observer.inputs(
      state.watchDirectories,
      config.outputDirectory,
      state.watchDirectories,
      true,
    );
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
    feeds: configuredFeeds,
    exclude,
    assets,
    siteUrl,
    extensionless,
    checks,
  } = config;
  let feeds;
  if (configuredFeeds !== undefined) {
    try {
      feeds = require('pugneum-filesystem/feed-config')(
        configuredFeeds,
        true,
        require('pugneum-error'),
      );
    } catch (error) {
      rethrowFeedError(error);
    }
  }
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
  const resolvedInputDir = fs.realpathSync.native(inputDirectory);
  pgOptions.basedir = canonicalPath(baseDirectory || inputDirectory);
  const inputFiles = createRootedFilesystem(resolvedInputDir);
  const resolvedOutputDir = outputDirectory;
  let realOutputDir = resolveOutputDirectory(resolvedOutputDir);
  const assertOutside = assertOutsideOutput.bind(
    null,
    realOutputDir,
    options.check,
  );
  assertOutside(resolvedOutputDir, 'a required output path component', true);
  assertOutside(cwd, 'the working directory');
  assertOutside(inputDirectory, 'the input directory');
  assertOutside(baseDirectory, 'the include base directory');
  for (const filename of state.dependencies)
    assertOutside(filename, 'the configuration file');
  for (const mapping of assets)
    assertOutside(absolutePath(cwd, mapping.from), 'an asset source');
  for (const target of config.watchTargets)
    assertOutside(target, 'a watch input');
  // An initial compilation failure may preview a previous publication here,
  // but only after this directory is known to be an eligible output root.
  state.outputDirectory = realOutputDir;
  state.watchDirectories.push(resolvedInputDir, canonicalPath(baseDirectory));
  if (state.observer)
    state.observer.inputs(
      state.watchDirectories,
      realOutputDir,
      state.watchDirectories,
    );
  const outputIdentity = fs.statSync(realOutputDir, {
    bigint: true,
    throwIfNoEntry: false,
  });

  // Freeze the source inventory before creating a sibling staging directory.
  // This keeps a nested output/staging layout from becoming input during the
  // same build and makes the later compile order deterministic.
  const inputs = [];
  processDirectory(
    resolvedInputDir,
    (input) => inputs.push(input),
    undefined,
    outputIdentity,
    (filename) =>
      isExcluded(path.relative(resolvedInputDir, filename), exclude),
  );

  const copied = assetInventory(assets, cwd, outputIdentity);
  for (const asset of copied)
    state.dependencies.add(path.join(asset.root, asset.relative));
  for (const mapping of assets)
    state.watchDirectories.push(absolutePath(cwd, mapping.from));
  for (const input of inputs) state.dependencies.add(input);
  const claim = createClaims();
  for (const input of inputs)
    claim(
      path.relative(resolvedInputDir, input).replace(pgExtension, '.html'),
      'page',
    );
  for (const asset of copied)
    asset.destination = claim(asset.destination, 'asset');
  let publish;
  if (!options.check) {
    const parent = prepareOutputDirectory(
      path.dirname(realOutputDir),
      state.observer,
    );
    realOutputDir = path.join(parent, path.basename(realOutputDir));
    state.outputDirectory = realOutputDir;
    publish = createRootedFilesystem(parent).prepareDirectoryReplacement(
      path.basename(realOutputDir),
    );
  }

  let stagingDirectory;
  try {
    stagingDirectory = createStagingDirectory(realOutputDir, options.check);
    const stagingFiles = createRootedFilesystem(stagingDirectory);
    const prepare = prepareParents(stagingFiles);
    function requireUnused(filename, kind) {
      if (
        fs.lstatSync(path.join(stagingDirectory, filename), {
          throwIfNoEntry: false,
        })
      )
        throw inputError(`Output collision at ${filename} (${kind})`);
    }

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
      requireUnused(asset.destination, 'asset');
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
          requireUnused(outputPath, 'page');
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
            path.normalize(filename) === OUTPUT_MANIFEST
          ) {
            throw outputError(
              `Invalid feed output '${filename}': expected a canonical descendant path other than the output inventory manifest`,
            );
          }
        }
        try {
          const generateFeeds = require('pugneum-feed');
          claim(feeds.atom, 'Atom feed');
          claim(feeds.rss, 'RSS feed');
          requireUnused(feeds.atom, 'Atom feed');
          requireUnused(feeds.rss, 'RSS feed');
          const publicationPaths = [feeds.atom, feeds.rss].map((filename) =>
            path.join(stagingDirectory, filename),
          );
          if (
            matchesEntry(publicationPaths[0], [publicationPaths[1]], {
              publicationPaths,
            })
          )
            throw inputError(`Output collision at ${feeds.rss} (RSS feed)`);
          generateFeeds({
            compilationContext: pgOptions.compilationContext,
            outputDirectory: stagingDirectory,
            writeDirectory: stagingDirectory,
            feeds: feeds,
            siteUrl,
            extensionless,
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
    validateOutputDependencies(state, pgOptions.dependencyCache, options.check);
    const manifest = serializeOutputManifest(
      state.files,
      pgOptions.compilationContext,
    );
    try {
      requireUnused(OUTPUT_MANIFEST, 'output inventory manifest');
      stagingFiles.writeFileAtomic(OUTPUT_MANIFEST, manifest, {
        encoding: 'utf8',
      });
    } catch (error) {
      throw outputError(
        `Could not stage output inventory: ${errorMessage(error)}`,
        error,
      );
    }
    if (options.check && checks !== false) {
      state.extraDiagnostics = require('./check')({
        files: state.files,
        stagingFiles,
        outputDirectory: realOutputDir,
        compilation: pgOptions.compilationContext,
        siteUrl,
        extensionless,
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

    // Publish one complete inventory. Old contents and their manifest do not
    // participate in the next site; the prepared operation can restore them.
    let publication;
    try {
      publication = publish(path.basename(stagingDirectory));
    } catch (error) {
      throw outputError(
        `Could not publish output transaction: ${realOutputDir}. ${errorMessage(
          error,
        )}`,
        error,
      );
    }
    state.published = true;
    state.outputDirectory = publication.directory;
    stagingDirectory = undefined;
    if (publication.cleanupError) {
      state.postPublicationWarnings.push({
        code: 'PUGNEUM:OUTPUT_CLEANUP_FAILED',
        message: errorMessage(publication.cleanupError),
      });
    }
  } finally {
    removeStagingDirectory(
      stagingDirectory,
      state.published ? state.postPublicationWarnings : warnings,
    );
  }
}

module.exports = function build(configuration, options = {}, observer) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Build options must be an object');
  const cwd = absolutePath(process.cwd(), options.cwd || process.cwd());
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
    lookupProbes: new Set(),
    observer,
  };
  pgOptions[Symbol.for('pugneum.observeDependencyPath')] = (
    filename,
    {shallow = false, lookupProbe = false} = {},
  ) => {
    if (!lookupProbe) state.lookupProbes.delete(filename);
    else if (!state.dependencies.has(filename))
      state.lookupProbes.add(filename);
    state.dependencies.add(filename);
    if (observer)
      observer.dependency(
        filename,
        shallow,
        state.outputDirectory,
        state.watchDirectories,
      );
  };
  if (configuration === undefined || typeof configuration === 'string')
    state.dependencies.add(absolutePath(cwd, configuration || 'pugneum.json'));
  try {
    runBuild(configuration, cwd, pgOptions, warnings, options, state);
  } catch (error) {
    state.failures.push(error);
  } finally {
    require('pugneum-error').clearSourceCache();
  }
  if (!state.published) {
    try {
      validateOutputDependencies(
        state,
        pgOptions.dependencyCache,
        options.check,
      );
    } catch (error) {
      state.failures.push(error);
    }
  }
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
  const originalDiagnostics = [
    ...compilerWarnings.map((warning) => diagnostic(warning, 'warning')),
    ...state.failures.map((error) => diagnostic(error)),
    ...state.extraDiagnostics,
  ];
  const diagnostics = warningPolicy(originalDiagnostics, state.policy);
  // Publication is already committed. Housekeeping warnings remain visible,
  // but cannot retroactively turn success into a failed-build result.
  diagnostics.push(
    ...state.postPublicationWarnings.map((warning) =>
      diagnostic(warning, 'warning'),
    ),
  );
  const status = exitCode(originalDiagnostics) || exitCode(diagnostics);
  return {
    schemaVersion: BUILD_JSON_VERSION,
    ok: status === 0,
    published: state.published,
    exitCode: status,
    files: state.files,
    outputDirectory: state.outputDirectory,
    siteUrl: state.siteUrl,
    extensionless: state.extensionless === true,
    dependencies: [...state.dependencies].sort(),
    watchDirectories: [...new Set(state.watchDirectories || [])].sort(),
    diagnostics,
  };
};
