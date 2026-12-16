'use strict';

const fs = require('fs');
const path = require('path');
const {globalPaths} = require('node:module');
const {isUint8Array} = require('node:util').types;
const walk = require('pugneum-walker');
const cloneGraph = require('pugneum-walker/clone-graph');
const makeError = require('pugneum-error');
const sourceRegistry = require('pugneum-error/source-registry');

module.exports = load;
module.exports.resolve = resolve;
module.exports.loadOwned = loadOwned;
module.exports.decodeSource = decodeSource;

// Maximum include/extends recursion depth. Mirrors the parser's
// MAX_PARSE_DEPTH and the linker's DEFAULT_MAX_LINK_DEPTH so that a deep
// (non-cyclic) include chain aborts with a coded PUGNEUM error instead of
// overflowing the native call stack with an uncatchable RangeError.
const DEFAULT_MAX_LOAD_DEPTH = 256;
const loadState = Symbol('pugneumLoaderState');
const observeDependencyPath = Symbol.for('pugneum.observeDependencyPath');
const readLazySource = Symbol.for('pugneum.readLazySource');
const {lazySourceRevisions} = sourceRegistry;

// Resolve/resolveLibrary throw before they have access to the AST node, so
// they cannot supply a real source location. load()'s catch re-stamps the
// node's real line/column/filename/source onto these errors (see loadAST), so
// the placeholder location below is only ever seen by direct callers of the
// exported resolve() helper, which the README documents as taking no node.
function zeroLoc() {
  return {};
}

function locationFor(options, node) {
  const filename = node.filename || options.filename;
  return {
    line: node.line,
    column: node.column,
    filename,
    get source() {
      return sourceFor(options, filename);
    },
  };
}

function attachCause(diagnostic, cause) {
  Object.defineProperty(diagnostic, 'cause', {
    configurable: true,
    value: cause,
  });
  return diagnostic;
}

function thrownProperty(thrown, key) {
  if (
    thrown == null ||
    (typeof thrown !== 'object' && typeof thrown !== 'function')
  ) {
    return undefined;
  }
  try {
    return thrown[key];
  } catch (_error) {
    return undefined;
  }
}

function thrownDetail(thrown) {
  const msg = thrownProperty(thrown, 'msg');
  if (msg !== undefined) return safeString(msg);
  const message = thrownProperty(thrown, 'message');
  if (message !== undefined) return safeString(message);
  return safeString(thrown);
}

function safeString(value) {
  try {
    return String(value);
  } catch (_error) {
    return '[unprintable thrown value]';
  }
}

function wrapLoadFailure(failure, options, node) {
  const failureCode = thrownProperty(failure, 'code');
  const code =
    typeof failureCode === 'string' && failureCode.startsWith('PUGNEUM:')
      ? failureCode.slice('PUGNEUM:'.length)
      : 'LOAD_ERROR';
  return attachCause(
    makeError(code, thrownDetail(failure), locationFor(options, node)),
    failure,
  );
}

function registerSource(sources, filename, source) {
  const restoreOrigin = sourceRegistry.markPhysicalSource(sources, filename);
  try {
    writeOwn(sources, filename, source);
  } catch (failure) {
    restoreOrigin();
    throw failure;
  }
  lazySourceRevisions.get(sources)?.delete(filename);
}

function writeOwn(record, key, value) {
  Object.defineProperty(record, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

function copyWarning(warning) {
  return Object.create(
    Object.getPrototypeOf(warning),
    Object.getOwnPropertyDescriptors(warning),
  );
}

function captureWarnings(warnings, emitted) {
  const push = (...items) => {
    emitted.push(...items.map(copyWarning));
    return Reflect.apply(warnings.push, warnings, items);
  };
  // getOptions has already supplied a context-bound forwarding array whose
  // push is configurable. Preserve its contents, return values and accounting
  // while observing emissions before the caller's deduplication policy.
  return new Proxy(warnings, {
    get(target, key, receiver) {
      return key === 'push' ? push : Reflect.get(target, key, receiver);
    },
  });
}

const dependencyAttachments = new Set(['ast', 'raw', 'str', 'fullPath']);

function createASTCopier(
  ast,
  compilation,
  sourceOptions,
  fields = new WeakMap(),
) {
  const types = new Map();
  const sourceRegistries = new WeakSet();
  try {
    walk.validate(ast, {
      compilationContext: compilation,
      locate: (_, coordinates) => locationFor(sourceOptions, coordinates),
      maxDepth: walk.MAX_AST_DEPTH,
      [Symbol.for('pugneum.collectValidatedTypes')]: types,
      [Symbol.for('pugneum.collectCloneFields')]: fields,
      [Symbol.for('pugneum.collectSourceRegistries')]: sourceRegistries,
    });
  } catch (failure) {
    throw wrapInvalidAST(failure, sourceOptions);
  }
  const options = {
    sourceRegistries,
    extensible: (source) => types.has(source),
    materialize: (source) => cloneGraph.materializedFields(source, fields),
    property(source, key, descriptor) {
      // Loading reconstructs these fields. In particular, never evaluate or
      // copy a stale lazy text view or enumerate an obsolete binary payload.
      if (types.has(source) && key === 'filename') {
        descriptor.configurable = true;
        if (Object.hasOwn(descriptor, 'value')) descriptor.writable = true;
      }
      return (
        types.get(source) !== 'FileReference' || !dependencyAttachments.has(key)
      );
    },
  };
  return () => cloneGraph(ast, options);
}

function mixinContextAt(options, parents) {
  const context = options.mixinContext.slice();
  for (let i = parents.length - 1; i >= 0; i--) {
    const parent = parents[i];
    if (parent.type === 'Mixin') context.push(parent.call ? 'call' : 'def');
  }
  return context;
}

function load(ast, options) {
  return loadWithOwnership(ast, options, false);
}

function loadOwned(ast, options) {
  return loadWithOwnership(ast, options, true);
}

function loadWithOwnership(ast, options, ownsAst) {
  // Validate before mutating anything: load() is otherwise free to be called
  // with a non-object options bag, and writing options.sources onto it first
  // would mask the intended "options must be an object" error with a raw
  // TypeError under strict mode.
  validateOptions(options);
  // The `sources` map (resolved path -> source text) is an output side-channel:
  // the linker and renderer read options.sources[node.filename] to attach
  // source context to their own diagnostics. It is attached to the caller's
  // object on purpose so the orchestrator can thread one options bag through
  // load -> link -> render. getOptions() then layers the resolve/read defaults
  // onto a copy that shares this same sources reference.
  if (options.sources === undefined) {
    options.sources = Object.create(null);
  }
  if (options.filename !== undefined && options.source !== undefined) {
    registerSource(options.sources, options.filename, options.source);
  }
  const entryFields = ownsAst ? undefined : new WeakMap();
  const entryFilename =
    options.filename || cloneGraph.readField(ast, 'filename', entryFields);
  options = getOptions(options, entryFilename);
  const state = options[loadState];
  if (entryFilename) {
    try {
      state.visiting.add(canonicalIdentity(entryFilename, options));
    } catch (failure) {
      throw wrapLoadFailure(failure, options, ast);
    }
  }
  try {
    // loadOwned transfers the entry AST. A parser hook may retain its own
    // result, so dependency ASTs acquire separate ownership inside loadAST.
    // Validate inside this boundary to give malformed ASTs a located error.
    if (!ownsAst) {
      const copy = createASTCopier(
        ast,
        options.compilationContext,
        options,
        entryFields,
      );
      ast = copy();
    }
    return loadAST(ast, options, 0, entryFilename);
  } catch (failure) {
    throw wrapInvalidAST(failure, options);
  }
}

function wrapInvalidAST(failure, options) {
  if (thrownProperty(failure, 'code') !== 'INVALID_AST') return failure;
  const filename = thrownProperty(failure, 'filename') || options.filename;
  return attachCause(
    makeError('INVALID_AST', thrownDetail(failure), {
      line: thrownProperty(failure, 'line'),
      column: thrownProperty(failure, 'column'),
      filename,
      source: sourceFor(options, filename),
    }),
    failure,
  );
}

function loadAST(ast, options, depth, filename = options.filename) {
  const physical =
    filename && sourceRegistry.hasPhysicalSource(options.sources, filename);
  const parents = [];
  return walk(
    ast,
    function (node) {
      options.compilationContext.charge(
        'astNodes',
        1,
        locationFor(options, node),
        'loading AST nodes',
      );
      if (!node.filename && options.filename)
        writeOwn(node, 'filename', options.filename);
      if (
        node.type !== 'Include' &&
        node.type !== 'RawInclude' &&
        node.type !== 'Extends'
      ) {
        return;
      }
      const file = node.file;
      if (
        file == null ||
        typeof file !== 'object' ||
        Array.isArray(file) ||
        file.type !== 'FileReference'
      ) {
        throw makeError(
          'INVALID_AST',
          'Expected file.type to be "FileReference"',
          locationFor(options, node),
        );
      }
      const structured = node.type === 'Extends' || node.type === 'Include';
      const maxDepth = options.maxLoadDepth;
      if (structured && depth >= maxDepth) {
        throw makeError(
          'LOAD_DEPTH_EXCEEDED',
          'Include/extends chain exceeds maximum depth of ' + maxDepth,
          locationFor(options, node),
        );
      }

      const fromFilename = file.filename || node.filename || options.filename;
      if (!file.filename && fromFilename)
        writeOwn(file, 'filename', fromFilename);
      let filePath;
      let canonical;
      try {
        filePath = validateResolvedPath(
          options.resolve(file.path, fromFilename, options),
        );
        // `basedir` remains the filesystem boundary even when a caller
        // supplies a custom resolver. Library references deliberately select
        // an installed package outside that project boundary and are checked
        // against their package root by the default resolver instead.
        const containmentRoot = sourceContainmentRoot(fromFilename, options);
        if (
          options.resolve !== resolve &&
          containmentRoot &&
          file.path[0] !== '@'
        ) {
          filePath = assertWithin(
            filePath,
            containmentRoot,
            'Include path escapes project root: ' + filePath,
            options,
          );
        } else if (options.resolve !== resolve) {
          options[observeDependencyPath]?.(filePath);
        }
        if (structured || options.dependencyCache) {
          canonical = canonicalIdentity(filePath, options);
          if (
            options.canonicalize === canonicalizeFilesystem &&
            canonical !== filePath
          ) {
            options[observeDependencyPath]?.(canonical);
          }
        }
      } catch (ex) {
        throw wrapLoadFailure(ex, options, node);
      }

      const visiting = options[loadState].visiting;
      if (structured && visiting.has(canonical)) {
        throw makeError(
          'CIRCULAR_DEPENDENCY',
          'Circular dependency detected: ' +
            canonical +
            ' is already being loaded',
          locationFor(options, node),
        );
      }

      if (structured) visiting.add(canonical);
      try {
        let raw;
        let cacheEntry;
        const cache = options.dependencyCache;
        const filesystemRead = options.read === read;
        options.compilationContext.charge(
          'dependencyFiles',
          1,
          locationFor(options, node),
          'loading ' + filePath,
        );
        if (cache && cache.has(canonical)) {
          cacheEntry = cache.get(canonical);
          if (
            cacheEntry === null ||
            typeof cacheEntry !== 'object' ||
            !Buffer.isBuffer(cacheEntry.raw)
          ) {
            throw new TypeError(
              'options.dependencyCache contains an invalid loader entry',
            );
          }
          raw = cacheEntry.raw;
        } else {
          if (filesystemRead) {
            let expectedSize;
            try {
              expectedSize = fs.statSync(filePath).size;
            } catch (ex) {
              throw wrapLoadFailure(ex, options, node);
            }
            assertSourceCapacity(
              options.compilationContext,
              expectedSize,
              locationFor(options, node),
              'reading source ' + filePath,
            );
          }
          try {
            raw = validateReadResult(options.read(filePath, options));
          } catch (ex) {
            throw wrapLoadFailure(ex, options, node);
          }
        }
        const byteLength = Buffer.byteLength(raw);
        options.compilationContext.charge(
          'sourceBytes',
          byteLength,
          locationFor(options, node),
          (cacheEntry ? 'copying cached source ' : 'loading source ') +
            filePath,
        );
        if (!cacheEntry) {
          // Only the built-in reader transfers ownership. A pooled or sliced
          // result needs an exact backing store before downstream graph copies.
          const transferred =
            filesystemRead && raw.buffer.byteLength === byteLength;
          cacheEntry = {
            raw: transferred ? raw : copyReadBytes(raw, byteLength),
          };
          if (cache) cache.set(canonical, cacheEntry);
        }
        const lazy = node.type === 'RawInclude' && node.filters.length > 0;
        writeOwn(file, 'fullPath', filePath);
        if (!structured && 'ast' in file) {
          // A decorated reference can inherit an earlier structured attachment.
          // Preserve the prototype while hiding the stale tree from consumers.
          Object.defineProperty(file, 'ast', {
            configurable: true,
            value: undefined,
            writable: true,
          });
        }
        if (lazy) {
          attachLazyText(
            file,
            filePath,
            options.sources,
            cacheEntry,
            options[loadState].revision,
          );
        } else {
          writeOwn(file, 'str', originalText(cacheEntry, filePath));
          registerSource(options.sources, filePath, file.str);
        }
        // A cached or lazily decoded source retains its original private bytes.
        writeOwn(
          file,
          'raw',
          cache || lazy
            ? copyReadBytes(cacheEntry.raw, byteLength)
            : cacheEntry.raw,
        );

        if (structured) {
          const str = file.str;
          const mixinContext = mixinContextAt(options, parents);
          const opts = Object.assign({}, options, {
            filename: filePath,
            mixinContext,
            source: str,
          });
          Object.defineProperty(opts, loadState, {
            value: options[loadState],
          });
          let fileAst;
          const parseKey = JSON.stringify([filePath, mixinContext]);
          const parsedEntry = cacheEntry.parses?.get(parseKey);
          if (parsedEntry) {
            const copy = createASTCopier(
              parsedEntry.ast,
              options.compilationContext,
              opts,
            );
            fileAst = copy();
            if (Array.isArray(options.warnings) && parsedEntry.warnings) {
              for (const warning of parsedEntry.warnings) {
                options.warnings.push(copyWarning(warning));
              }
            }
          } else {
            const emitted = [];
            if (cache && Array.isArray(options.warnings))
              opts.warnings = captureWarnings(options.warnings, emitted);
            try {
              const tokens = options.lex(str, opts);
              fileAst = options.parse(tokens, opts);
            } finally {
              opts.warnings = options.warnings;
            }
            // The parser, the cache and the loaded attachment have separate
            // owners. Validate the hook result once for both mutable copies.
            const copy = createASTCopier(
              fileAst,
              options.compilationContext,
              opts,
            );
            if (cache) {
              if (!cacheEntry.parses) cacheEntry.parses = new Map();
              cacheEntry.parses.set(parseKey, {
                ast: copy(),
                warnings: Array.isArray(options.warnings) ? emitted : undefined,
              });
            }
            fileAst = copy();
          }
          writeOwn(file, 'ast', loadAST(fileAst, opts, depth + 1));
        }
      } finally {
        if (structured) visiting.delete(canonical);
      }
    },
    {
      compilationContext: options.compilationContext,
      locate: (node) => locationFor(options, node),
      // Remember which file supplied the location of every accepted record,
      // including attributes and definitions that the walk does not visit.
      [Symbol.for('pugneum.collectValidatedObjects')]: {
        add(record, role) {
          if (role !== 'MixinParameter' && physical)
            sourceRegistry.rememberPhysicalLocation(record, filename);
        },
      },
      parents,
    },
  );
}

function assertSourceCapacity(compilation, byteLength, location, detail) {
  if (byteLength > compilation.remaining('sourceBytes'))
    compilation.charge('sourceBytes', byteLength, location, detail);
}

function validateResolvedPath(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('resolve must return a non-empty string');
  }
  return filePath;
}

function validateReadResult(raw) {
  if (typeof raw === 'string' || Buffer.isBuffer(raw) || isUint8Array(raw))
    return raw;
  throw new TypeError('read must return a Buffer, Uint8Array, or string');
}

function copyReadBytes(input, byteLength) {
  const bytes = Buffer.allocUnsafeSlow(byteLength);
  if (typeof input === 'string') bytes.write(input);
  else bytes.set(input);
  return bytes;
}

function invalidUtf8Offset(raw) {
  for (let index = 0; index < raw.length; ) {
    const first = raw[index];
    if (first <= 0x7f) {
      index++;
      continue;
    }

    let length;
    let secondMinimum = 0x80;
    let secondMaximum = 0xbf;
    if (first >= 0xc2 && first <= 0xdf) {
      length = 2;
    } else if (first === 0xe0) {
      length = 3;
      secondMinimum = 0xa0;
    } else if (
      (first >= 0xe1 && first <= 0xec) ||
      (first >= 0xee && first <= 0xef)
    ) {
      length = 3;
    } else if (first === 0xed) {
      length = 3;
      secondMaximum = 0x9f;
    } else if (first === 0xf0) {
      length = 4;
      secondMinimum = 0x90;
    } else if (first >= 0xf1 && first <= 0xf3) {
      length = 4;
    } else if (first === 0xf4) {
      length = 4;
      secondMaximum = 0x8f;
    } else {
      return index;
    }

    if (index + length > raw.length) return index;
    const second = raw[index + 1];
    if (second < secondMinimum || second > secondMaximum) return index;
    for (let offset = 2; offset < length; offset++) {
      const continuation = raw[index + offset];
      if (continuation < 0x80 || continuation > 0xbf) return index;
    }
    index += length;
  }
  return -1;
}

function sourceLocationAt(source, index) {
  let line = 1;
  let column = 1;
  for (let offset = 0; offset < index; offset++) {
    const code = source.charCodeAt(offset);
    if (code === 13) {
      if (source.charCodeAt(offset + 1) === 10 && offset + 1 < index) offset++;
      line++;
      column = 1;
    } else if (code === 10) {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return {line, column};
}

function sourceDiagnostic(code, message, filename, source, index, byteOffset) {
  const location = sourceLocationAt(source, index);
  return makeError(code, message, {
    filename,
    line: location.line,
    column: location.column,
    source,
    byteOffset,
  });
}

function validateSourceText(source, filename) {
  for (let index = 0; index < source.length; index++) {
    const code = source.charCodeAt(index);
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f
    ) {
      const byteOffset = Buffer.byteLength(source.slice(0, index), 'utf8');
      const notation = 'U+' + code.toString(16).toUpperCase().padStart(4, '0');
      throw sourceDiagnostic(
        'DISALLOWED_SOURCE_CONTROL',
        'Disallowed source control ' +
          notation +
          ' at zero-based byte offset ' +
          byteOffset,
        filename,
        source,
        index,
        byteOffset,
      );
    }
  }
  return source;
}

function decodeSource(value, filename) {
  if (filename !== undefined && typeof filename !== 'string') {
    throw new TypeError('filename must be a string');
  }
  if (typeof value === 'string') return validateSourceText(value, filename);

  const raw = Buffer.isBuffer(value)
    ? value
    : Buffer.from(validateReadResult(value));
  const invalidOffset = invalidUtf8Offset(raw);
  if (invalidOffset !== -1) {
    const prefix = raw.subarray(0, invalidOffset).toString('utf8');
    throw sourceDiagnostic(
      'INVALID_UTF8',
      'Invalid UTF-8 sequence at zero-based byte offset ' + invalidOffset,
      filename,
      prefix,
      prefix.length,
      invalidOffset,
    );
  }
  return validateSourceText(raw.toString('utf8'), filename);
}

function originalText(entry, filePath) {
  if (!Object.hasOwn(entry, 'str'))
    entry.str = decodeSource(entry.raw, filePath);
  return entry.str;
}

function attachLazyText(file, filePath, sources, entry, loadRevision) {
  // The caller may prevent extensions after loading while leaving existing
  // source slots writable. Prepare metadata before that delayed publication.
  sourceRegistry.preparePhysicalSources(sources);
  let revisions = lazySourceRevisions.get(sources);
  if (!revisions) {
    revisions = new Map();
    lazySourceRevisions.set(sources, revisions);
  }
  let revision = revisions.get(filePath);
  // Equal occurrences in this load may provide the same frame. A fresh load
  // supersedes them even when an older attachment's getter runs much later.
  if (
    revision?.load !== loadRevision ||
    !revision.bytes.deref()?.equals(entry.raw)
  ) {
    // A new attachment takes over future reads. Until one publishes text,
    // the previous writer still owns the frame and can roll it back.
    revision = {
      load: loadRevision,
      bytes: new WeakRef(entry.raw),
      writer: revision?.writer,
    };
    revisions.set(filePath, revision);
  }
  function readText(file, undo) {
    const unchanged = Buffer.isBuffer(file.raw) && file.raw.equals(entry.raw);
    const str = unchanged
      ? originalText(entry, filePath)
      : decodeSource(file.raw, filePath);
    const current = revisions.get(filePath) === revision;
    const previousWriter = revision.writer;
    const writer = {};
    let restoreOrigin;
    if (undo) {
      const view = Object.getOwnPropertyDescriptor(file, 'str');
      const previous =
        current && Object.getOwnPropertyDescriptor(sources, filePath);
      undo.push(() => {
        if (view) Object.defineProperty(file, 'str', view);
        else Reflect.deleteProperty(file, 'str');
        const latest = revisions.get(filePath);
        if (current && latest?.writer === writer) {
          if (previous) Object.defineProperty(sources, filePath, previous);
          else Reflect.deleteProperty(sources, filePath);
          restoreOrigin?.();
          latest.writer = previousWriter;
        }
      });
    }
    if (current) {
      let original;
      try {
        original = originalText(entry, filePath);
      } catch (failure) {
        if (
          failure.code !== 'PUGNEUM:INVALID_UTF8' &&
          failure.code !== 'PUGNEUM:DISALLOWED_SOURCE_CONTROL'
        )
          throw failure;
      }
      restoreOrigin = sourceRegistry.markPhysicalSource(sources, filePath);
      try {
        if (original !== undefined) writeOwn(sources, filePath, original);
        else if (!Reflect.deleteProperty(sources, filePath))
          throw new TypeError('Cannot refresh diagnostic source ' + filePath);
      } catch (failure) {
        restoreOrigin();
        throw failure;
      }
      revision.writer = writer;
    }
    Object.defineProperty(file, 'str', {
      configurable: true,
      enumerable: true,
      value: str,
      writable: true,
    });
    return str;
  }
  function get() {
    return readText(this);
  }
  Object.defineProperty(get, readLazySource, {value: readText});
  Object.defineProperty(file, 'str', {
    configurable: true,
    enumerable: true,
    get,
  });
}

function sourceFor(options, filename) {
  const mapped = sourceRegistry.lookup(options.sources, filename);
  if (mapped !== undefined) return mapped;
  return !filename || filename === options.filename ? options.source : '';
}

// Is `resolved` contained within `base` (equal to it or a descendant)?
function isWithin(resolved, base) {
  const relative = path.relative(base, resolved);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith('..' + path.sep) &&
      !path.isAbsolute(relative))
  );
}

// Canonicalize a candidate path for containment checking. The target may not
// exist yet (e.g. an include of a not-yet-created file), so realpath the
// longest existing prefix and re-append the missing tail. This resolves any
// symlink inside the boundary — a symlink within the root that points outside
// it can no longer escape the containment check.
function realpathBoundary(candidate, options) {
  const cache = options && options[loadState] && options[loadState].realpaths;
  const cacheKey = path.resolve(candidate);
  if (cache && cache.has(cacheKey)) return cache.get(cacheKey);

  let current = path.resolve(candidate);
  const tail = [];
  for (;;) {
    try {
      const resolved = path.join(
        fs.realpathSync.native(current),
        ...tail.reverse(),
      );
      if (cache) {
        cache.set(cacheKey, resolved);
        // Default resolution returns the checked canonical path. Cache that
        // spelling too so cycle identity does not immediately realpath the
        // same target a second time.
        cache.set(resolved, resolved);
      }
      return resolved;
    } catch (e) {
      const parent = path.dirname(current);
      if (parent === current) {
        // Reached the filesystem root without finding an existing prefix;
        // fall back to the lexically-resolved path.
        const resolved = path.resolve(candidate);
        if (cache) cache.set(cacheKey, resolved);
        return resolved;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

// Throw PUGNEUM:PATH_ESCAPE if `candidate` resolves outside `baseDir`.
// Containment is checked against real (symlink-resolved) paths so a symlink
// inside the boundary cannot be used to escape it.
function assertWithin(candidate, baseDir, message, options) {
  options?.[observeDependencyPath]?.(candidate);
  const resolved = realpathBoundary(candidate, options);
  const base = realpathBoundary(baseDir, options);
  if (!isWithin(resolved, base)) {
    throw makeError('PATH_ESCAPE', message, zeroLoc());
  }
  if (resolved !== candidate) options?.[observeDependencyPath]?.(resolved);
  return resolved;
}

function sourceContainmentRoot(source, options) {
  const state = options && options[loadState];
  if (state && state.containmentRoot) return state.containmentRoot;
  if (options && options.basedir) return path.resolve(options.basedir);
  if (options && options.allowUncontainedPathsForTrustedInput === true) {
    return undefined;
  }
  if (typeof source !== 'string' || source.trim().length === 0) {
    return undefined;
  }

  const root = path.dirname(path.resolve(source.trim()));
  if (state) state.containmentRoot = root;
  return root;
}

function resolve(filename, source, options) {
  if (typeof filename !== 'string') {
    throw new TypeError('filename must be a string');
  }
  options = options || {};
  filename = filename.trim();

  if (filename[0] === '@') {
    return resolveLibrary(filename, source, options);
  }

  if (filename[0] !== '/' && !source)
    throw makeError(
      'FILENAME_REQUIRED',
      'the "filename" option is required to use includes and extends with "relative" paths',
      zeroLoc(),
    );

  if (filename[0] === '/' && !options.basedir)
    throw makeError(
      'BASEDIR_REQUIRED',
      'the "basedir" option is required to use includes and extends with "absolute" paths',
      zeroLoc(),
    );

  const isAbsolute = filename[0] === '/';
  const baseDir = isAbsolute
    ? path.resolve(options.basedir)
    : path.dirname(path.resolve(source.trim()));
  const resolved = isAbsolute
    ? path.resolve(baseDir, '.' + filename)
    : path.resolve(baseDir, filename);

  // Default-deny containment: include/extends must stay within basedir (the
  // project root — baseDirectory in the CLI config, which defaults to
  // inputDirectory). Absolute paths already require basedir; relative paths
  // must not climb out of it either. When basedir is omitted, the entry file's
  // directory becomes the stable compilation boundary. The only sanctioned
  // defaults outside that root are installed @-prefixed packages. Callers that
  // deliberately load trusted input without containment must say so through
  // allowUncontainedPathsForTrustedInput.
  const containmentRoot = sourceContainmentRoot(source, options);
  if (containmentRoot) {
    return assertWithin(
      resolved,
      containmentRoot,
      'Include path escapes project root: ' + resolved,
      options,
    );
  }

  options[observeDependencyPath]?.(resolved);
  return resolved;
}

function resolveLibrary(filename, source, options) {
  // Leading @ is the library-mode trigger; the rest is the npm path verbatim.
  // Unscoped: @pkg/file.pg        → pkg/file.pg
  // Scoped:   @@scope/pkg/file.pg  → @scope/pkg/file.pg
  const rest = filename.slice(1);

  if (!rest) {
    throw makeError(
      'INVALID_LIBRARY_PATH',
      'Library include is missing a package name: ' + filename,
      zeroLoc(),
    );
  }

  const parts = rest.split('/');
  const scoped = rest[0] === '@';
  const pkg = scoped ? parts.slice(0, 2).join('/') : parts[0];
  const subpath = parts.slice(scoped ? 2 : 1).join('/');

  if (!validPackageName(pkg)) {
    const bareScope = scoped && validPackagePart(parts[0].slice(1));
    const suggestion = bareScope
      ? filename.replace(/\/+$/, '') + '/pkg/file.pg'
      : '';
    throw makeError(
      'INVALID_LIBRARY_PATH',
      'Library include has an invalid package name: ' +
        filename +
        (suggestion ? '\n    Use: ' + suggestion : ''),
      zeroLoc(),
    );
  }

  if (!subpath) {
    throw makeError(
      'INVALID_LIBRARY_PATH',
      'Library include is missing a file path: ' +
        filename +
        '\n    Use: @' +
        pkg +
        '/file.pg',
      zeroLoc(),
    );
  }

  const normalizedSubpath = path.normalize(subpath);
  if (
    normalizedSubpath === '..' ||
    normalizedSubpath.startsWith('..' + path.sep) ||
    path.isAbsolute(normalizedSubpath)
  ) {
    throw makeError(
      'PATH_ESCAPE',
      'Library path escapes package directory: ' + filename,
      zeroLoc(),
    );
  }

  const lookupRoots = libraryLookupRoots(source, options);
  const request = pkg + '/' + subpath;
  const installed = findInstalledPackage(pkg, subpath, lookupRoots, options);
  if (!installed) {
    throw makeError(
      'PACKAGE_NOT_FOUND',
      'Package not found: ' + pkg + '\n    Install it with: npm install ' + pkg,
      zeroLoc(),
    );
  }
  const observe = options[observeDependencyPath];
  let target;
  try {
    if (!installed.inspected) {
      let manifest;
      try {
        manifest = JSON.parse(
          fs.readFileSync(path.join(installed.root, 'package.json'), 'utf8'),
        );
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      installed.hasExports = manifest != null && manifest.exports != null;
      installed.inspected = true;
    }
    // Node enforces exports for package requests. Legacy paths instead resolve
    // inside the selected installation, so a missing file cannot fall through
    // to an older package farther up the module search path.
    if (installed.hasExports) {
      // Native export resolution returns the selected real file. An exported
      // subpath can be virtual, and Node can retain earlier package metadata,
      // so a fresh manifest cannot establish the lexical target it selected.
      target = require.resolve(request, {
        paths:
          installed.lookupRoot === undefined
            ? lookupRoots
            : [installed.lookupRoot],
      });
    } else {
      observe?.(path.join(installed.directory, subpath));
      target = require.resolve(path.join(installed.root, subpath));
    }
  } catch (failure) {
    throw attachCause(
      makeError(
        'LIBRARY_PATH_UNAVAILABLE',
        'Could not resolve library path ' +
          request +
          ': ' +
          thrownDetail(failure),
        zeroLoc(),
      ),
      failure,
    );
  }

  return assertWithin(
    target,
    installed.root,
    'Library path escapes package directory: ' + filename,
    options,
  );
}

function validPackagePart(part) {
  return (
    typeof part === 'string' &&
    part.length > 0 &&
    part.length <= 214 &&
    !part.startsWith('.') &&
    !part.startsWith('_') &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)
  );
}

function validPackageName(pkg) {
  if (pkg.length > 214) return false;
  if (pkg[0] !== '@') return validPackagePart(pkg);
  const parts = pkg.slice(1).split('/');
  return parts.length === 2 && parts.every(validPackagePart);
}

function libraryLookupRoots(source, options) {
  const roots = [];
  if (typeof source === 'string' && source.trim()) {
    roots.push(path.dirname(path.resolve(source.trim())));
  }
  if (typeof options.basedir === 'string' && options.basedir) {
    roots.push(path.resolve(options.basedir));
  }
  roots.push(process.cwd(), __dirname);
  return [...new Set(roots)];
}

function findInstalledPackage(pkg, subpath, roots, options) {
  const cache = options[loadState]?.packages;
  const key = JSON.stringify([pkg, roots]);
  const observe = options[observeDependencyPath];
  if (cache?.has(key)) {
    const {installed, missing} = cache.get(key);
    if (observe)
      for (const candidate of missing)
        observe(path.join(candidate, subpath), {lookupProbe: true});
    return installed;
  }
  const packageSegments = pkg.split('/');
  const search = new Map();
  for (const root of roots) {
    let current = path.resolve(root);
    for (;;) {
      if (path.basename(current) !== 'node_modules')
        search.set(
          path.join(current, 'node_modules', ...packageSegments),
          current,
        );
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  for (const directory of globalPaths) {
    const candidate = path.join(directory, ...packageSegments);
    if (!search.has(candidate)) search.set(candidate, undefined);
  }
  const missing = [];
  for (const [candidate, lookupRoot] of search) {
    // A directory alone selects an installation, even if the requested file
    // and manifest are absent. Observe its identity without enumerating it.
    observe?.(candidate, {shallow: true, lookupProbe: true});
    let installed;
    try {
      const real = fs.realpathSync.native(candidate);
      if (fs.statSync(real).isDirectory())
        installed = {root: real, directory: candidate, lookupRoot};
    } catch (_error) {
      // Keep searching the caller-rooted module path.
    }
    if (installed) {
      observe?.(candidate, {shallow: true});
      observe?.(path.join(candidate, 'package.json'));
      if (cache) cache.set(key, {installed, missing});
      return installed;
    }
    if (observe) {
      missing.push(candidate);
      observe(path.join(candidate, 'package.json'), {lookupProbe: true});
      observe(path.join(candidate, subpath), {lookupProbe: true});
    }
  }
  if (cache) cache.set(key, {installed: undefined, missing});
  return undefined;
}

function read(filename) {
  // No encoding: return a Buffer so file.raw is genuine bytes (binary
  // include-filters depend on this). Text consumers use strict decodeSource().
  return fs.readFileSync(filename);
}

function canonicalizeFilesystem(filename, options) {
  return realpathBoundary(filename, options);
}

function canonicalizeOpaque(filename) {
  return filename;
}

function canonicalIdentity(filename, options) {
  const identity = options.canonicalize(filename, options);
  if (typeof identity !== 'string' || identity.length === 0) {
    throw new TypeError('canonicalize must return a non-empty string');
  }
  return identity;
}

function validateOptions(options) {
  if (
    options === null ||
    typeof options !== 'object' ||
    Array.isArray(options)
  ) {
    throw new TypeError('options must be an object (non-null and non-array)');
  }
  if (typeof options.lex !== 'function') {
    throw new TypeError('options.lex must be a function');
  }
  if (typeof options.parse !== 'function') {
    throw new TypeError('options.parse must be a function');
  }
  if (options.resolve !== undefined && typeof options.resolve !== 'function') {
    throw new TypeError('options.resolve must be a function');
  }
  if (options.read !== undefined && typeof options.read !== 'function') {
    throw new TypeError('options.read must be a function');
  }
  if (
    options.dependencyCache !== undefined &&
    !(options.dependencyCache instanceof Map)
  ) {
    throw new TypeError('options.dependencyCache must be a Map');
  }
  if (
    options.mixinContext !== undefined &&
    (!Array.isArray(options.mixinContext) ||
      options.mixinContext.some((kind) => kind !== 'def' && kind !== 'call'))
  ) {
    throw new TypeError(
      'options.mixinContext must be an array containing only "def" or "call"',
    );
  }
  if (
    options.canonicalize !== undefined &&
    typeof options.canonicalize !== 'function'
  ) {
    throw new TypeError('options.canonicalize must be a function');
  }
  if (
    options.maxLoadDepth !== undefined &&
    (!Number.isSafeInteger(options.maxLoadDepth) ||
      options.maxLoadDepth < 0 ||
      options.maxLoadDepth > DEFAULT_MAX_LOAD_DEPTH)
  ) {
    throw new TypeError(
      'options.maxLoadDepth must be an integer from 0 through ' +
        DEFAULT_MAX_LOAD_DEPTH,
    );
  }
  if (
    options.allowUncontainedPathsForTrustedInput !== undefined &&
    typeof options.allowUncontainedPathsForTrustedInput !== 'boolean'
  ) {
    throw new TypeError(
      'options.allowUncontainedPathsForTrustedInput must be a boolean',
    );
  }
  if (
    options.allowUncontainedPathsForTrustedInput === true &&
    options.basedir !== undefined
  ) {
    throw new TypeError(
      'options.allowUncontainedPathsForTrustedInput cannot be true when options.basedir is set',
    );
  }
  for (const name of ['basedir', 'filename', 'source']) {
    if (options[name] !== undefined && typeof options[name] !== 'string') {
      throw new TypeError('options.' + name + ' must be a string');
    }
  }
  if (
    options.sources !== undefined &&
    (options.sources === null ||
      typeof options.sources !== 'object' ||
      Array.isArray(options.sources))
  ) {
    throw new TypeError('options.sources must be a non-null, non-array object');
  }
  if (options.sources !== undefined && !Object.isExtensible(options.sources)) {
    throw new TypeError('options.sources must be extensible');
  }
  if (options.sources === undefined && !Object.isExtensible(options)) {
    throw new TypeError('options must permit the sources output property');
  }
}

function getOptions(options, entryFilename) {
  const normalized = Object.assign({}, options);
  const compilation = makeError.getCompilationContext(normalized);
  delete normalized.compilationLimits;
  normalized.compilationContext = compilation;
  if (normalized.warnings !== undefined) {
    normalized.warnings = compilation.wrapWarnings(normalized.warnings);
  }
  if (normalized.mixinContext === undefined) normalized.mixinContext = [];
  if (normalized.resolve === undefined) normalized.resolve = resolve;
  if (normalized.read === undefined) normalized.read = read;
  if (normalized.maxLoadDepth === undefined) {
    normalized.maxLoadDepth = DEFAULT_MAX_LOAD_DEPTH;
  }
  const containmentRoot = sourceContainmentRoot(entryFilename, normalized);
  if (normalized.canonicalize === undefined) {
    normalized.canonicalize =
      normalized.resolve === resolve || containmentRoot
        ? canonicalizeFilesystem
        : canonicalizeOpaque;
  }
  Object.defineProperty(normalized, loadState, {
    value: {
      containmentRoot,
      realpaths: new Map(),
      revision: {},
      visiting: new Set(),
      packages: new Map(),
    },
  });
  return normalized;
}
