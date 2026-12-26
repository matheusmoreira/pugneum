'use strict';

const error = require('pugneum-error');
const escapeFilterText = require('./escape-text');
const walk = require('pugneum-walker');

const packagePrefix = 'pugneum-filter-';

const nodeLocation = error.location;

// Keep each segment's type until the enclosing callback consumes it.
function valueFor(segment, target) {
  return segment.type === 'text' && target === 'html'
    ? escapeFilterText(segment.value)
    : segment.value;
}

module.exports = function applyFilters(ast, filters = {}, input = {}) {
  if (filters === null || typeof filters !== 'object' || Array.isArray(filters))
    throw new TypeError('filters must be an object');
  const compilation = error.getCompilationContext(input);
  const options = {
    filename: input.filename ?? ast?.filename ?? '',
    source: input.source,
    sources: input.sources,
    filterOptions: input.filterOptions,
  };

  function descriptor(node) {
    return resolveFilter(node.name, filters, node, options);
  }

  function invoke(node, resolved, input, body, filename) {
    const invocation = Object.freeze(nodeLocation(node, options));
    const attrs = getAttributes(node, options);
    attrs.filename = filename ?? invocation.filename;
    compilation.charge(
      'filterInvocations',
      1,
      invocation,
      "running filter '" + node.name + "'",
    );
    const value = runFilter(
      resolved,
      node.name,
      input,
      attrs,
      Object.freeze({invocation, body}),
    );
    validateStringOutput(value, node.name, resolved.type, node, options);
    compilation.charge(
      'generatedBytes',
      Buffer.byteLength(value),
      invocation,
      "receiving output from filter '" + node.name + "'",
    );
    return {
      type: resolved.type,
      value,
      origin: value === input ? body : undefined,
    };
  }

  function generatedBody(node, source) {
    const {filename, line, column} = nodeLocation(node, options);
    return Object.freeze({
      filename: `<filter ${node.name} input from ${
        filename || '<anonymous>'
      }:${line}:${column}>`,
      line: 1,
      column: 1,
      source,
    });
  }

  function include(node, depth) {
    const {file, filters: chain} = node;
    compilation.assertWithin(
      'filterDepth',
      depth + chain.length,
      nodeLocation(node, options),
      'applying include filter chain',
    );
    const descriptors = chain.map(descriptor);
    const original = descriptors.at(-1).binary
      ? file.raw
      : normalizeTextNewlines(file.str);
    let result = {type: null, value: original};
    for (let i = chain.length - 1; i >= 0; i--) {
      const resolved = descriptors[i];
      const input = valueFor(result, resolved.type);
      const body =
        input === original ? undefined : generatedBody(chain[i], input);
      result = invoke(chain[i], resolved, input, body, file.fullPath);
    }
    return result;
  }

  function blockFilter(node, depth) {
    compilation.assertWithin(
      'filterDepth',
      depth,
      nodeLocation(node, options),
      'applying block filters',
    );
    const children = node.block?.nodes || [];
    const parts = children.map((child) => {
      if (child.type === 'Filter') return blockFilter(child, depth + 1);
      if (child.type === 'RawInclude' && child.filters.length)
        return include(child, depth);
      if (child.type !== 'Text')
        throw error(
          'UNSUPPORTED_FILTER_CONSTRUCT',
          'A filter body must contain text or nested filters',
          nodeLocation(child, options),
        );
      return {type: null, value: child.val};
    });
    const resolved = descriptor(node);
    const input = parts.map((part) => valueFor(part, resolved.type)).join('');
    let body;
    let emptyBlock = children.length === 0;
    if (parts.length && parts.every((part) => part.type === null)) {
      const first = children.find(
        (child) => child.line && child.column && /[^\r\n]/.test(child.val),
      );
      if (first && !first[Symbol.for('pugneum.foldedFilterText')])
        body = Object.freeze(nodeLocation(first, options));
    } else if (parts.length === 1 && input === parts[0].value) {
      body = parts[0].origin;
      emptyBlock = parts[0].emptyBlock;
    }
    if (!body && !emptyBlock) body = generatedBody(node, input);
    const result = invoke(node, resolved, input, body);
    // An unchanged empty block has no first line. Let the next filter use
    // its own invocation, keeping generated empty strings distinct.
    result.emptyBlock = emptyBlock && result.value === '';
    return result;
  }

  function apply(node, replace) {
    let result;
    if (node.type === 'Filter') result = blockFilter(node, 1);
    else if (node.type === 'RawInclude' && node.filters.length)
      result = include(node, 0);
    else return;
    const {line, column, filename} =
      node.type === 'RawInclude' ? node.filters[0] : node;
    replace.final({
      type: result.type === 'html' ? 'Html' : 'Text',
      line,
      column,
      filename,
      val: result.value,
    });
  }

  try {
    walk.validate(ast, {
      allowAliases: false,
      maxDepth: walk.MAX_AST_DEPTH,
      compilationContext: compilation,
      locate: (node, coords) => nodeLocation(coords ?? node, options),
    });
  } catch (failure) {
    // Assembly can combine two valid inputs into one over-deep document.
    if (thrownCode(failure) !== 'INVALID_AST' || failure.kind !== 'depth')
      throw failure;
    throw error('INVALID_AST', failure.message, nodeLocation(failure, options));
  }
  return walk.validated(ast, apply);
};

function thrownCode(value) {
  try {
    const code = value?.code;
    return typeof code === 'string' ? code : undefined;
  } catch (_) {
    return undefined;
  }
}

function thrownDetail(value) {
  try {
    const message = value?.message;
    if (typeof message === 'string') return message;
  } catch (_) {
    // Fall through to the general coercion path.
  }
  try {
    return String(value);
  } catch (_) {
    return '[unprintable thrown value]';
  }
}

function attachCause(diagnostic, cause) {
  Object.defineProperty(diagnostic, 'cause', {
    configurable: true,
    value: cause,
    writable: true,
  });
  return diagnostic;
}

function descriptorError(name, message, node, options, cause) {
  const diagnostic = error(
    'INVALID_FILTER_DESCRIPTOR',
    `Filter '${name}' ${message}`,
    nodeLocation(node, options),
  );
  return cause === undefined ? diagnostic : attachCause(diagnostic, cause);
}

function isRecord(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

function normalizeFilterDescriptor(candidate, name, node, options) {
  let type, filter, binary;
  try {
    if (!isRecord(candidate)) throw new TypeError('expected an object');
    ({type, filter, binary} = candidate);
    if (typeof filter !== 'function')
      throw new TypeError('expected a callable filter');
    if (binary !== undefined && typeof binary !== 'boolean')
      throw new TypeError('expected binary to be a boolean');
  } catch (cause) {
    throw descriptorError(
      name,
      'has an invalid descriptor: ' + thrownDetail(cause),
      node,
      options,
      cause,
    );
  }
  if (type == null || type === '') {
    throw error(
      'MISSING_FILTER_TYPE',
      "Filter '" + name + "' must declare a type (text or html)",
      nodeLocation(node, options),
    );
  }
  if (type !== 'text' && type !== 'html') {
    throw error(
      'INVALID_FILTER_TYPE',
      "Filter '" +
        name +
        "' has unknown type '" +
        thrownDetail(type) +
        "' (must be text or html)",
      nodeLocation(node, options),
    );
  }
  return {type, filter, binary, receiver: candidate};
}

function normalizeTextNewlines(value) {
  return value.replace(/\r\n|\r/g, '\n');
}

function validateStringOutput(result, name, type, node, options) {
  if (typeof result !== 'string') {
    throw error(
      'INVALID_FILTER_OUTPUT',
      `Filter '${name}' (type ${type}) must return a string`,
      nodeLocation(node, options),
    );
  }
}

function runFilter(resolved, name, input, attrs, context) {
  try {
    return resolved.filter.call(resolved.receiver, input, attrs, context);
  } catch (cause) {
    if (thrownCode(cause)?.startsWith('PUGNEUM:')) throw cause;
    throw attachCause(
      error(
        'FILTER_ERROR',
        "Filter '" + name + "' failed: " + thrownDetail(cause),
        context.invocation,
      ),
      cause,
    );
  }
}

function getAttributes(node, options) {
  const attrs = Object.create(null);
  for (const attr of node.attrs || []) attrs[attr.name] = attr.val;
  const {filterOptions} = options;
  if (filterOptions === undefined) return attrs;

  try {
    if (!isRecord(filterOptions))
      throw new TypeError('filterOptions must be a map');
    if (!Object.hasOwn(filterOptions, node.name)) return attrs;
    const selected = filterOptions[node.name];
    if (!isRecord(selected)) throw new TypeError('expected an options object');
    return Object.assign(attrs, selected);
  } catch (cause) {
    throw attachCause(
      error(
        'INVALID_FILTER_OPTIONS',
        "Options for '" + node.name + "': " + thrownDetail(cause),
        nodeLocation(node, options),
      ),
      cause,
    );
  }
}

const textFilter = {type: 'text', filter: (text) => text};

function resolveFilter(name, filters, node, options) {
  let supplied, candidate;
  try {
    supplied = Object.hasOwn(filters, name);
    if (supplied) candidate = filters[name];
  } catch (cause) {
    if (thrownCode(cause)?.startsWith('PUGNEUM:')) throw cause;
    throw descriptorError(
      name,
      `descriptor could not be read: ${thrownDetail(cause)}`,
      node,
      options,
      cause,
    );
  }
  if (!supplied) {
    if (name === 'text') return textFilter;
    // Validate filter name before require() — only allow safe package name
    // characters.
    if (!/^[\w][\w\-.]*$/.test(name)) {
      throw error(
        'INVALID_FILTER_NAME',
        `Invalid filter name '${name}'`,
        nodeLocation(node, options),
      );
    }

    const specifier = packagePrefix + name;
    let resolvedFilename;
    try {
      // Keep the optional-package absence probe separate from module loading.
      // A MODULE_NOT_FOUND raised after this point belongs to a present
      // package (usually one of its transitive dependencies) and must retain
      // its identity rather than becoming UNKNOWN_FILTER.
      resolvedFilename = require.resolve(specifier);
    } catch (ex) {
      if (thrownCode(ex) === 'MODULE_NOT_FOUND') {
        throw error(
          'UNKNOWN_FILTER',
          `Unknown filter '${name}'`,
          nodeLocation(node, options),
        );
      }
      if (ex instanceof Error) throw ex;
      throw attachCause(
        error(
          'FILTER_LOAD_ERROR',
          `Filter '${name}' failed to resolve: ${thrownDetail(ex)}`,
          nodeLocation(node, options),
        ),
        ex,
      );
    }

    try {
      candidate = require(resolvedFilename);
    } catch (ex) {
      if (ex instanceof Error) throw ex;
      throw attachCause(
        error(
          'FILTER_LOAD_ERROR',
          `Filter '${name}' failed to load: ${thrownDetail(ex)}`,
          nodeLocation(node, options),
        ),
        ex,
      );
    }
  }

  return normalizeFilterDescriptor(candidate, name, node, options);
}
