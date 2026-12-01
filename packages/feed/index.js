const fs = require('fs');
const path = require('path');
const makeError = require('pugneum-error');
const createRootedFilesystem = require('pugneum-filesystem');
const createSiteMapping = require('pugneum-filesystem/site-mapping');
const filesystemErrors = createRootedFilesystem.ERROR_CODES;
const extract = require('./lib/extract');
const generateAtom = require('./lib/atom');
const feedError = require('./lib/error');
const {captureBuildEpoch} = require('./lib/model');
const generateRss = require('./lib/rss');
const {resolveDocumentBase} = createSiteMapping;

function invalidOptions(message) {
  throw feedError('FEED_INVALID_OPTIONS', 'Invalid feed options: ' + message);
}

function isOptionsObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateOptionalString(value, field) {
  if (value !== undefined && typeof value !== 'string') {
    invalidOptions(field + ' must be a string when provided');
  }
}

function validatePathString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    invalidOptions(field + ' must be a non-empty string');
  }
  if (value.includes('\0')) {
    invalidOptions(field + ' must not contain a null byte');
  }
}

function canonicalDestination(writeDirectory, outputPath) {
  const destination = path.resolve(writeDirectory, outputPath);
  return process.platform === 'win32' ? destination.toLowerCase() : destination;
}

function assertDistinctInputs(writeDirectory, feeds, inputs) {
  for (const role of ['atom', 'rss']) {
    if (inputs.has(canonicalDestination(writeDirectory, feeds[role])))
      invalidOptions(
        `feeds.${role} must not replace a feed input: ${feeds[role]}`,
      );
  }
}

function validateFilename(value, field) {
  validatePathString(value, field);
  if (path.parse(value).root !== '')
    invalidOptions(field + ' must be a relative filename');
  const normalized = path.normalize(value);
  if (normalized === '.')
    invalidOptions(field + ' must name a file below its configured directory');
  if (normalized === '..' || normalized.startsWith('..' + path.sep))
    invalidOptions(field + ' must stay below its configured directory');
  if (['.', '..'].includes(path.basename(value)))
    invalidOptions(
      field + ' must name a file without a terminal directory component',
    );
  if (path.sep === '\\' && value.includes(':'))
    invalidOptions(field + ' must not contain a Windows stream name');
  if ((path.sep === '\\' ? /[\\/]$/ : /\/$/).test(value))
    invalidOptions(field + ' must name a file without a trailing separator');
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
  if (configuredFeeds !== undefined && !isOptionsObject(configuredFeeds)) {
    invalidOptions('feeds must be an object when provided');
  }

  const feeds = configuredFeeds === undefined ? {} : configuredFeeds;
  const enabled = feeds.enabled;
  const url = feeds.url;
  const title = feeds.title;
  const author = feeds.author;
  const description = feeds.description;
  const buildDate = feeds.buildDate;
  const configuredIndex = feeds.index;
  const configuredSelector = feeds.selector;
  const configuredAtom = feeds.atom;
  const configuredRss = feeds.rss;

  if (enabled !== undefined && typeof enabled !== 'boolean') {
    invalidOptions('feeds.enabled must be a boolean when provided');
  }
  validateOptionalString(url, 'feeds.url');
  validateOptionalString(title, 'feeds.title');
  validateOptionalString(author, 'feeds.author');
  validateOptionalString(description, 'feeds.description');
  validateOptionalString(buildDate, 'feeds.buildDate');
  const buildEpoch =
    buildDate === undefined ? undefined : captureBuildEpoch(buildDate);

  const index = configuredIndex === undefined ? 'index.html' : configuredIndex;
  const selector =
    configuredSelector === undefined ? 'article' : configuredSelector;
  const atom = configuredAtom === undefined ? 'atom.xml' : configuredAtom;
  const rss = configuredRss === undefined ? 'rss.xml' : configuredRss;

  validateFilename(index, 'feeds.index');
  if (typeof selector !== 'string' || !/^\w(?:[-:\w]*\w)?$/.test(selector)) {
    invalidOptions('feeds.selector must be one element tag name');
  }
  validateFilename(atom, 'feeds.atom');
  validateFilename(rss, 'feeds.rss');

  const writeDirectory =
    configuredWriteDirectory === undefined
      ? outputDirectory
      : configuredWriteDirectory;
  const atomDestination = canonicalDestination(writeDirectory, atom);
  const rssDestination = canonicalDestination(writeDirectory, rss);
  if (atomDestination === rssDestination) {
    invalidOptions(
      'feeds.atom and feeds.rss must resolve to different destinations',
    );
  }
  if (
    atomDestination.startsWith(rssDestination + path.sep) ||
    rssDestination.startsWith(atomDestination + path.sep)
  )
    invalidOptions(
      'feeds.atom and feeds.rss must not contain one another as directories',
    );
  if (writeDirectory === outputDirectory)
    assertDistinctInputs(
      writeDirectory,
      {atom, rss},
      new Set([canonicalDestination(outputDirectory, index)]),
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
    feeds: {
      enabled: enabled === undefined ? true : enabled,
      url,
      title,
      author,
      description,
      buildDate,
      buildEpoch,
      index,
      selector: selector.toLowerCase(),
      atom: path.normalize(atom),
      rss: path.normalize(rss),
    },
  };
}

function cachedBoundedReader(inputFiles, compilation, cache) {
  return function readFile(requestedPath, options) {
    const identity = canonicalDestination(inputFiles.root, requestedPath);
    let raw = cache.get(identity);
    if (raw === undefined) {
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
      cache.set(identity, raw);
    }

    const encoding =
      typeof options === 'string' ? options : options && options.encoding;
    return encoding ? raw.toString(encoding) : Buffer.from(raw);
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
  const componentEnd = href.search(/[?#]/);
  const locator = componentEnd === -1 ? href : href.slice(0, componentEnd);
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
    assertDistinctInputs(outputFiles.root, feedsConfig, inputs);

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
