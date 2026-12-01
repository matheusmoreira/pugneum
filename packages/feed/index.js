const fs = require('fs');
const path = require('path');
const makeError = require('pugneum-error');
const createRootedFilesystem = require('pugneum-filesystem');
const createSiteMapping = require('pugneum-filesystem/site-mapping');
const filesystemErrors = createRootedFilesystem.ERROR_CODES;
const extract = require('./lib/extract');
const generateAtom = require('./lib/atom');
const feedError = require('./lib/error');
const validateFeedConfig = require('pugneum-filesystem/feed-config');
const generateRss = require('./lib/rss');
const {resolveDocumentBase} = createSiteMapping;

function invalidOptions(message) {
  throw feedError('FEED_INVALID_OPTIONS', 'Invalid feed options: ' + message);
}

function isOptionsObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validatePathString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    invalidOptions(field + ' must be a non-empty string');
  }
  if (value.includes('\0')) {
    invalidOptions(field + ' must not contain a null byte');
  }
}

function directoryKey(directory) {
  if (path.sep === '\\') return path.resolve(directory).toLowerCase();
  const cwd = process.cwd().split('/').filter(Boolean);
  const parts = path.isAbsolute(directory) ? [] : cwd.slice();
  let knownPrefix = true;
  for (const part of directory.split('/')) {
    if (!part || part === '.') continue;
    // The working directory and its ancestors are known physical components,
    // whether written explicitly or supplied by a relative path. Preserve
    // every '..' after leaving that chain, where it can follow a symlink.
    if (knownPrefix && part === '..') {
      parts.pop();
    } else {
      knownPrefix = knownPrefix && part === cwd[parts.length];
      parts.push(part);
    }
  }
  return '/' + parts.join('/');
}

function canonicalDestination(writeDirectory, outputPath) {
  const destination = path.resolve(writeDirectory, outputPath);
  return process.platform === 'win32' ? destination.toLowerCase() : destination;
}

function sameIdentity(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}

function sameFileEntry(input, destination, stat) {
  // One link to this inode can only be one entry. Multiple links may be
  // replaced independently, including when they are in the same directory.
  if (stat.nlink === 1n) return true;
  const parent = path.dirname(destination);
  if (
    !sameIdentity(
      fs.statSync(parent, {bigint: true}),
      fs.statSync(path.dirname(input), {bigint: true}),
    )
  )
    return false;
  const names = fs.readdirSync(parent);
  function storedName(filename) {
    const name = path.basename(fs.realpathSync.native(filename));
    if (names.includes(name)) return name;
    // Some POSIX volumes preserve the lookup spelling even in realpath.
    // Match an enumerated entry only when its spelling and inode agree.
    const fold = (value) => value.normalize('NFD').toUpperCase();
    const folded = fold(name);
    const matches = names.filter(
      (entry) =>
        fold(entry) === folded &&
        sameIdentity(
          stat,
          fs.lstatSync(path.join(parent, entry), {bigint: true}),
        ),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  const source = storedName(input);
  const output = storedName(destination);
  // Ambiguous aliases of the same inode cannot safely be replaced.
  return !source || !output || source === output;
}

// Identify the existing directory and the missing tail that publication would
// create. Directory identity also covers overlapping roots with different names.
function prospectiveEntry(filename, directories) {
  let directory = path.dirname(filename);
  for (;;) {
    if (!directories.has(directory))
      directories.set(
        directory,
        fs.statSync(directory, {bigint: true, throwIfNoEntry: false}),
      );
    const stat = directories.get(directory);
    if (stat)
      return stat.isDirectory()
        ? {directory, stat, tail: path.relative(directory, filename)}
        : undefined;
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

function possibleSpelling(a, b) {
  // Distinct ASCII spellings beyond letter case cannot be case or Unicode
  // normalization aliases. Ask the actual volume about other differing names.
  return a.toLowerCase() === b.toLowerCase() || /[^\x00-\x7f]/.test(a + b);
}

function shadowsEarlierCandidate(files, requested, candidates) {
  if (!candidates.size) return false;
  if (candidates.has(canonicalDestination(files.root, requested))) return true;
  const destination = path.resolve(files.root, requested);
  const directories = new Map();
  let output, probe;
  try {
    for (const name of candidates) {
      if (!possibleSpelling(path.basename(requested), path.basename(name)))
        continue;
      output ||= prospectiveEntry(destination, directories);
      if (!output) return false;
      const candidate = prospectiveEntry(name, directories);
      if (!candidate || !sameIdentity(output.stat, candidate.stat)) continue;
      if (output.tail === candidate.tail) return true;
      if (
        output.tail.split(path.sep).length !==
          candidate.tail.split(path.sep).length ||
        !possibleSpelling(output.tail, candidate.tail)
      )
        continue;
      // An absent name has no inode. Try the proposed spelling privately on
      // its own volume, leaving the article route and both feed names intact.
      if (!probe) {
        files.ensureDirectory(
          path.relative(files.root, output.directory) || '.',
        );
        probe = fs.mkdtempSync(
          path.join(output.directory, '.feed-names.pugneum-stage-'),
        );
        const spelling = path.join(probe, output.tail);
        fs.mkdirSync(path.dirname(spelling), {recursive: true});
        fs.writeFileSync(spelling, '', {flag: 'wx'});
      }
      if (
        fs
          .statSync(path.join(probe, candidate.tail), {throwIfNoEntry: false})
          ?.isFile()
      )
        return true;
    }
    return false;
  } finally {
    if (probe)
      fs.rmSync(probe, {recursive: true, maxRetries: 2, retryDelay: 10});
  }
}

function assertDistinctInputs(outputFiles, feeds, inputs, earlierCandidates) {
  for (const role of ['atom', 'rss']) {
    const destination = path.resolve(outputFiles.root, feeds[role]);
    function collision() {
      invalidOptions(
        `feeds.${role} must not replace a feed input: ${feeds[role]}`,
      );
    }
    if (inputs.has(canonicalDestination(outputFiles.root, feeds[role])))
      collision();
    if (shadowsEarlierCandidate(outputFiles, feeds[role], earlierCandidates))
      invalidOptions(
        `feeds.${role} must not shadow a feed article URL: ${feeds[role]}`,
      );
    const stat = fs.lstatSync(destination, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!stat?.isFile()) continue;
    for (const {filename} of inputs.values()) {
      const source = fs.lstatSync(filename, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (
        sameIdentity(source, stat) &&
        sameFileEntry(filename, destination, stat)
      )
        collision();
    }
  }
}

function configuredValue(configured, extracted) {
  return configured === undefined ? extracted : configured;
}

// Snapshot and validate the entire public option surface before touching the
// filesystem. Accessor-backed option bags therefore cannot change meaning
// between validation and use, and disabled feeds do not hide invalid siblings.
function validateOptions(options) {
  if (!isOptionsObject(options)) {
    invalidOptions('options must be an object');
  }

  const outputDirectory = options.outputDirectory;
  const configuredWriteDirectory = options.writeDirectory;
  const configuredSiteUrl = options.siteUrl;
  const extensionless = options.extensionless;
  const configuredFeeds = options.feeds;
  const configuredCompilationContext = options.compilationContext;
  const configuredCompilationLimits = options.compilationLimits;

  validatePathString(outputDirectory, 'outputDirectory');
  if (extensionless !== undefined && typeof extensionless !== 'boolean')
    invalidOptions('extensionless must be a boolean when provided');
  let site;
  if (configuredSiteUrl !== undefined) {
    try {
      site = createSiteMapping(configuredSiteUrl);
    } catch (_) {
      invalidOptions(
        'siteUrl must be an absolute HTTP(S) directory URL without credentials, query, or fragment',
      );
    }
  }
  if (configuredWriteDirectory !== undefined) {
    validatePathString(configuredWriteDirectory, 'writeDirectory');
  }
  const writeDirectory =
    configuredWriteDirectory === undefined
      ? outputDirectory
      : configuredWriteDirectory;
  const feeds = validateFeedConfig(
    configuredFeeds,
    directoryKey(writeDirectory) === directoryKey(outputDirectory),
    feedError,
  );

  let compilationContext;
  try {
    compilationContext = makeError.getCompilationContext({
      compilationContext: configuredCompilationContext,
      compilationLimits: configuredCompilationLimits,
    });
  } catch (error) {
    invalidOptions(error.message);
  }

  return {
    compilationContext,
    outputDirectory,
    writeDirectory,
    site,
    extensionless: extensionless === true,
    feeds,
  };
}

function cachedBoundedReader(inputFiles, compilation, cache) {
  return function readFile(requestedPath, options) {
    const identity = canonicalDestination(inputFiles.root, requestedPath);
    let entry = cache.get(identity);
    if (entry === undefined) {
      let raw;
      try {
        raw = inputFiles.readFile(requestedPath, {
          maxBytes: compilation.remaining('sourceBytes'),
        });
      } catch (error) {
        if (error.code === filesystemErrors.LIMIT_EXCEEDED) {
          compilation.charge(
            'sourceBytes',
            error.size,
            {},
            'reading feed input ' + requestedPath,
          );
        }
        throw error;
      }
      compilation.charge(
        'sourceBytes',
        raw.length,
        {},
        'reading feed input ' + requestedPath,
      );
      entry = {filename: path.resolve(inputFiles.root, requestedPath), raw};
      cache.set(identity, entry);
    }

    const encoding =
      typeof options === 'string' ? options : options && options.encoding;
    return encoding ? entry.raw.toString(encoding) : Buffer.from(entry.raw);
  };
}

function boundedChunks(chunks, format, compilation) {
  return {
    *[Symbol.iterator]() {
      for (const chunk of chunks) {
        compilation.charge(
          'outputBytes',
          Buffer.byteLength(chunk, 'utf8'),
          {},
          'serializing the ' + format + ' feed',
        );
        yield chunk;
      }
    },
  };
}

function findCompilationLimit(error, seen) {
  if (error === null || typeof error !== 'object') return undefined;
  seen = seen || new Set();
  if (seen.has(error)) return undefined;
  seen.add(error);
  if (error.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED') return error;

  const cause = findCompilationLimit(error.cause, seen);
  if (cause) return cause;
  if (Array.isArray(error.errors)) {
    for (const nested of error.errors) {
      const found = findCompilationLimit(nested, seen);
      if (found) return found;
    }
  }
}

function isFilesystemBoundary(error, includeNonRegular) {
  return (
    error.code === filesystemErrors.PATH_ESCAPE ||
    (includeNonRegular &&
      (error.code === filesystemErrors.NOT_REGULAR_FILE ||
        error.code === filesystemErrors.NOT_DIRECTORY))
  );
}

function rethrowFilesystemBoundary(error, message, includeNonRegular) {
  if (isFilesystemBoundary(error, includeNonRegular)) {
    throw feedError('FEED_PATH_TRAVERSAL', message);
  }
  throw error;
}

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const ABSOLUTE_URL_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

// The feed entry retains its authored public URL. Its article content uses the
// document URL served for the selected file or directory index.
function resolveArticleLocation(href, baseUrl, site) {
  if (typeof href !== 'string') {
    throwInvalidArticleUrl(href, 'href must be a string');
  }

  let publicUrl;
  try {
    publicUrl = new URL(href, baseUrl);
  } catch (error) {
    throwInvalidArticleUrl(href, 'href is not a valid URL reference');
  }

  const rawPath = rawArticlePath(href);
  validateArticlePathSegments(rawPath, href);

  let location;
  try {
    location = site.locate(publicUrl);
  } catch (_) {
    throwInvalidArticleUrl(href, 'path cannot be mapped to an output file');
  }
  if (location === null) {
    throwInvalidArticleUrl(
      href,
      'href must resolve inside the published output directory',
    );
  }
  return location;
}

function rawArticlePath(href) {
  // Match URL preprocessing before deciding whether an explicit scheme is
  // absolute. Preserve the authored path long enough to reject raw backslashes.
  const spelling = href
    .replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '')
    .replace(/[\t\n\r]/g, '');
  const componentEnd = spelling.search(/[?#]/);
  const locator =
    componentEnd === -1 ? spelling : spelling.slice(0, componentEnd);
  // HTTP URL parsing treats a raw backslash after the authority as the
  // beginning of a path. Check its authored spelling before slicing it away.
  if (locator.includes('\\')) throwArticlePathTraversal(href);

  if (URL_SCHEME.test(locator)) {
    if (!ABSOLUTE_URL_PREFIX.test(locator)) {
      throwInvalidArticleUrl(
        href,
        'an explicit scheme must use an absolute URL',
      );
    }
    const authorityStart = locator.indexOf('//') + 2;
    const pathStart = locator.indexOf('/', authorityStart);
    return pathStart === -1 ? '' : locator.slice(pathStart);
  }

  if (locator.startsWith('//')) {
    const pathStart = locator.indexOf('/', 2);
    return pathStart === -1 ? '' : locator.slice(pathStart);
  }

  return locator;
}

function validateArticlePathSegments(rawPath, href) {
  const segments = rawPath.split('/');
  for (let i = 0; i < segments.length; i++) {
    let decoded;
    try {
      decoded = decodeURIComponent(segments[i]);
    } catch (error) {
      throwInvalidArticleUrl(href, 'path contains malformed percent encoding');
    }
    if (decoded.includes('/') || decoded.includes(path.sep)) {
      throwArticlePathTraversal(href);
    }
    if (decoded.includes('\0')) {
      throwInvalidArticleUrl(href, 'path contains a null byte');
    }
  }
}

function throwInvalidArticleUrl(href, reason) {
  throw feedError(
    'FEED_INVALID_ARTICLE_URL',
    'Article href is not a supported local URL: ' + href + '\n    ' + reason,
  );
}

function throwArticlePathTraversal(href) {
  throw feedError(
    'FEED_PATH_TRAVERSAL',
    'Article href contains an unsafe path: ' + href,
  );
}

function openWriteDirectory(directory) {
  try {
    return createRootedFilesystem(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(directory, {recursive: true});
    return createRootedFilesystem(directory);
  }
}

module.exports = function generateFeeds(options) {
  const validatedOptions = validateOptions(options);
  const feedsConfig = validatedOptions.feeds;
  const compilation = validatedOptions.compilationContext;

  if (feedsConfig.enabled === false) {
    return;
  }

  // Capture one instant before input work. Passing its numeric identity to both
  // serializers keeps their fallback/build timestamps exactly aligned.
  const buildEpoch =
    feedsConfig.buildEpoch === undefined ? Date.now() : feedsConfig.buildEpoch;

  const outputDir = validatedOptions.outputDirectory;
  const writeDir = validatedOptions.writeDirectory;
  const indexFile = feedsConfig.index;
  const tagName = feedsConfig.selector;
  const atomPath = feedsConfig.atom;
  const rssPath = feedsConfig.rss;

  const inputFiles = createRootedFilesystem(outputDir);
  const inputs = new Map();
  const readInput = cachedBoundedReader(inputFiles, compilation, inputs);

  // Phase 1: Extract feed-level metadata from a regular, no-follow index file
  // rooted beneath outputDirectory.
  let indexData;
  try {
    indexData = extract.indexPage(indexFile, readInput);
  } catch (error) {
    rethrowFilesystemBoundary(
      error,
      'Index path escapes output directory or is not a regular file: ' +
        indexFile,
      true,
    );
  }

  compilation.charge(
    'feedEntries',
    indexData.entries.length,
    {},
    'discovering feed entries',
  );

  // Resolve metadata: config overrides HTML
  const title = configuredValue(feedsConfig.title, indexData.title);
  const author = configuredValue(feedsConfig.author, indexData.author);
  const description = configuredValue(
    feedsConfig.description,
    indexData.description,
  );
  const language = indexData.language;

  // siteUrl identifies the output root, independently of feed-home metadata
  // and the HTML document base. Without it, infer only an origin, never a mount.
  let site = validatedOptions.site;
  if (!site) {
    const hint = configuredValue(feedsConfig.url, indexData.url);
    if (!hint) throwMissingUrl();
    const originUrl = parseSiteBaseUrl(indexData.url) || parseSiteBaseUrl(hint);
    if (!originUrl) throwInvalidSiteUrl(hint);
    site = createSiteMapping(originUrl.origin + '/');
  }
  const indexUrl = site.url(indexFile);
  const base = resolveDocumentBase(indexData.url, indexUrl.href);
  const documentBase = base.url;
  const home = configuredValue(
    feedsConfig.url,
    base.authored ? documentBase : new URL('.', indexUrl).href,
  );
  if (!home) throwMissingUrl();
  const homeUrl = parseSiteBaseUrl(home);
  if (!homeUrl || /[?#]/.test(homeUrl.href)) throwInvalidSiteUrl(home);
  if (!homeUrl.pathname.endsWith('/')) homeUrl.pathname += '/';
  const url = homeUrl.href;

  // Phase 2: Enrich entries from article pages
  const entries = [];
  const articleCache = new Map();
  const articlePaths = new Map();
  const earlierCandidates = new Set();
  function readArticle(articlePath, contentUrl) {
    // A fragment identifies an entry but cannot change the article's parsed
    // content or the base of its relative URLs. Keep pathname/query identity.
    contentUrl.hash = '';
    const identity = articlePath + '\0' + contentUrl.href;
    if (!articleCache.has(identity)) {
      articleCache.set(
        identity,
        extract.articlePage(articlePath, tagName, readInput, contentUrl.href),
      );
    }
    return articleCache.get(identity);
  }
  function readLocatedArticle(location) {
    const candidate = location.path;
    const cached = articlePaths.get(candidate);
    const candidates = cached
      ? [cached]
      : createSiteMapping.fileCandidates(
          candidate,
          validatedOptions.extensionless,
        );
    let missing;
    for (const resolved of candidates) {
      try {
        const article = readArticle(
          resolved.path,
          location.documentUrl(resolved.directory),
        );
        articlePaths.set(candidate, resolved);
        return article;
      } catch (error) {
        if (
          ![
            'ENOENT',
            'ENOTDIR',
            'EISDIR',
            filesystemErrors.NOT_REGULAR_FILE,
            filesystemErrors.NOT_DIRECTORY,
          ].includes(error.code)
        )
          throw error;
        // Publishing this name would change which document the entry URL serves.
        earlierCandidates.add(
          canonicalDestination(inputFiles.root, resolved.path),
        );
        missing = error;
      }
    }
    throw missing;
  }
  for (let i = 0; i < indexData.entries.length; i++) {
    const entry = indexData.entries[i];
    const articleLocation = resolveArticleLocation(
      entry.href,
      documentBase,
      site,
    );
    let articleData;
    try {
      articleData = readLocatedArticle(articleLocation);
    } catch (error) {
      if (error.code === filesystemErrors.PATH_ESCAPE) {
        rethrowFilesystemBoundary(
          error,
          'Article href escapes output directory: ' + entry.href,
          false,
        );
      }
      if (
        ![
          'ENOENT',
          'ENOTDIR',
          filesystemErrors.NOT_REGULAR_FILE,
          filesystemErrors.NOT_DIRECTORY,
        ].includes(error.code)
      )
        throw error;
      throw feedError(
        'FEED_ARTICLE_NOT_FOUND',
        'Article not found: ' +
          entry.href +
          '\n    resolved to: ' +
          articleLocation.path,
      );
    }

    entries.push({
      url: articleLocation.href,
      title: articleData.title || entry.title,
      published: entry.published,
      publishedEpoch: entry.publishedEpoch,
      summary: articleData.description,
      author: articleData.author || author,
      content: articleData.content,
      keywords: articleData.keywords,
    });
  }

  // Build feed data
  const feed = {
    url: url,
    title: title,
    description: description,
    author: author,
    language: language,
    entries: entries,
    atomPath: atomPath,
    rssPath: rssPath,
    atomUrl: publicFeedUrl(site, atomPath),
    rssUrl: publicFeedUrl(site, rssPath),
    buildEpoch: buildEpoch,
  };

  // Construct both serializers before filesystem work so their eager
  // validation still fails before output setup. Their chunks are consumed one
  // format at a time while the transaction stages its temporary siblings.
  const atomChunks = boundedChunks(
    generateAtom.chunks(feed),
    'Atom',
    compilation,
  );
  const rssChunks = boundedChunks(generateRss.chunks(feed), 'RSS', compilation);

  try {
    const outputFiles = openWriteDirectory(writeDir);
    // The cache contains the index and actual article candidates that supplied
    // content. A nested or symlinked write root may name the same entries.
    assertDistinctInputs(outputFiles, feedsConfig, inputs, earlierCandidates);

    // Create each contained parent chain without following symlinks. The batch
    // writer then preflights both final names, stages and syncs both documents,
    // and keeps rollback links until every final rename has committed.
    outputFiles.ensureDirectory(path.dirname(atomPath));
    outputFiles.ensureDirectory(path.dirname(rssPath));
    outputFiles.writeFilesTransaction([
      {path: atomPath, chunks: atomChunks, options: {encoding: 'utf8'}},
      {path: rssPath, chunks: rssChunks, options: {encoding: 'utf8'}},
    ]);
  } catch (error) {
    if (error.code === 'PUGNEUM:FEED_INVALID_OPTIONS') throw error;
    const compilationLimit = findCompilationLimit(error);
    if (compilationLimit) throw compilationLimit;
    if (isFilesystemBoundary(error, true)) {
      rethrowFilesystemBoundary(
        error,
        'Feed output path escapes write directory or is not a regular file',
        true,
      );
    }
    const failedOutput =
      error.code === filesystemErrors.WRITE_FAILED && error.path
        ? error.path
        : writeDir;
    throw feedError(
      'FEED_WRITE_FAILED',
      'Could not publish feed output: ' + failedOutput,
    );
  }
};

function throwMissingUrl() {
  throw feedError(
    'FEED_MISSING_URL',
    'Could not determine the public site URL. Set siteUrl, add an absolute <base href="..."> to the index page, or set feeds.url.',
  );
}

function throwInvalidSiteUrl(value) {
  throw feedError(
    'FEED_INVALID_URL',
    'Feed home URL must be an absolute HTTP(S) URL without credentials, query, or fragment, got: ' +
      value,
  );
}

function parseSiteBaseUrl(value) {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password
      ? parsed
      : null;
  } catch (_) {
    return null;
  }
}

function publicFeedUrl(site, outputPath) {
  try {
    return site.url(outputPath).href;
  } catch (_) {
    throw feedError(
      'FEED_PATH_TRAVERSAL',
      'Feed output path escapes the output directory: ' + outputPath,
    );
  }
}
