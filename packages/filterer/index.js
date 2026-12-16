'use strict';

const error = require('pugneum-error');
const escapeFilterText = require('./escape-text');
const walk = require('pugneum-walker');

const packagePrefix = 'pugneum-filter-';
const validFilterTypes = new Set(['text', 'html']);
const literalText = Symbol.for('pugneum.literalText');

function nodeLocation(node, options) {
  const filename = node.filename || options.filename || '';
  return {
    filename,
    line: node.line,
    column: node.column,
    get source() {
      if (options.sources && Object.hasOwn(options.sources, filename))
        return options.sources[filename] ?? '';
      return !filename || filename === options.filename
        ? options.source ?? ''
        : '';
    },
  };
}

// Keep each segment's type until the enclosing callback consumes it.
function valueFor(segment, target) {
  return segment.type === 'text' && target === 'html'
    ? escapeFilterText(segment.value)
    : segment.value;
}

module.exports = function applyFilters(ast, filters, options = {}) {
  options = {...options, filename: options.filename ?? ast?.filename};
  const compilation = error.getCompilationContext(options);

  function descriptor(node) {
    const resolved = resolveFilter(node.name, filters, node, options);
    validateFilterType(resolved, node.name, node, options);
    return resolved;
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

  function include(node, depth) {
    const {file, filters: chain} = node;
    compilation.assertWithin(
      'filterDepth',
      depth + chain.length,
      nodeLocation(node, options),
      'applying include filter chain',
    );
    const descriptors = chain.map(descriptor);
    const inner = descriptors.at(-1);
    let result = {
      type: null,
      value: inner.binary ? file.raw : normalizeTextNewlines(file.str),
    };
    for (let i = chain.length - 1; i >= 0; i--) {
      const resolved = descriptors[i];
      result = invoke(
        chain[i],
        resolved,
        valueFor(result, resolved.type),
        undefined,
        file.fullPath,
      );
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
    if (parts.length && parts.every((part) => part.type === null)) {
      const first = children.find(
        (child) => child.line && child.column && /[^\r\n]/.test(child.val),
      );
      if (first) body = Object.freeze(nodeLocation(first, options));
    } else if (parts.length === 1 && input === parts[0].value)
      body = parts[0].origin;
    if (!body && children.length) {
      const {filename, line, column} = nodeLocation(node, options);
      body = Object.freeze({
        filename:
          '<filter ' +
          node.name +
          ' input from ' +
          (filename || '<anonymous>') +
          ':' +
          line +
          ':' +
          column +
          '>',
        line: 1,
        column: 1,
        source: input,
      });
    }
    return invoke(node, resolved, input, body);
  }

  return walk(
    ast,
    (node, replace) => {
      let result;
      if (node.type === 'Filter') result = blockFilter(node, 1);
      else if (node.type === 'RawInclude' && node.filters.length)
        result = include(node, 0);
      else return;
      const {line, column, filename} = node;
      const val = valueFor(result, 'html');
      const text = {type: 'Text', line, column, filename, val};
      if (result.type === 'text')
        Object.defineProperty(text, literalText, {
          value: {html: val, text: result.value},
        });
      replace.final(text);
    },
    undefined,
    {
      compilationContext: compilation,
      locate: (node, coords) => nodeLocation(coords ?? node, options),
    },
  );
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

function normalizeFilterDescriptor(candidate, name, node, options) {
  let objectLike;
  try {
    objectLike =
      candidate !== null &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      Object.prototype.toString.call(candidate) === '[object Object]';
  } catch (cause) {
    throw descriptorError(
      name,
      `descriptor could not be inspected: ${thrownDetail(cause)}`,
      node,
      options,
      cause,
    );
  }
  if (!objectLike) {
    throw descriptorError(
      name,
      'must resolve to an object-like descriptor',
      node,
      options,
    );
  }

  let type;
  let filter;
  let binary;
  try {
    type = candidate.type;
    filter = candidate.filter;
    binary = candidate.binary;
  } catch (cause) {
    throw descriptorError(
      name,
      `descriptor could not be read: ${thrownDetail(cause)}`,
      node,
      options,
      cause,
    );
  }
  if (typeof filter !== 'function') {
    throw descriptorError(
      name,
      'must provide a callable filter function',
      node,
      options,
    );
  }
  if (binary !== undefined && typeof binary !== 'boolean') {
    throw descriptorError(
      name,
      'must declare binary as a boolean when provided',
      node,
      options,
    );
  }

  return {type, filter, binary, receiver: candidate};
}

function validateFilterType(resolved, name, node, options) {
  if (
    resolved.type === undefined ||
    resolved.type === null ||
    resolved.type === ''
  ) {
    throw error(
      'MISSING_FILTER_TYPE',
      `Filter '${name}' must declare a type (text or html)`,
      nodeLocation(node, options),
    );
  }
  if (
    typeof resolved.type !== 'string' ||
    !validFilterTypes.has(resolved.type)
  ) {
    throw error(
      'INVALID_FILTER_TYPE',
      `Filter '${name}' has unknown type '${thrownDetail(
        resolved.type,
      )}' (must be text or html)`,
      nodeLocation(node, options),
    );
  }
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
  let result;
  try {
    result = resolved.filter.call(resolved.receiver, input, attrs, context);
  } catch (ex) {
    // A PUGNEUM:-coded diagnostic thrown directly by plugin code already has
    // its intended identity; re-throw it unchanged rather than double-wrapping.
    // Guard ex defensively: a filter may `throw null`/`throw 42`, which has no
    // `.code`/`.message`.
    if (thrownCode(ex)?.startsWith('PUGNEUM:')) throw ex;
    // This error describes the callback itself. Its invocation snapshot
    // predates any changes made by the callback or its thrown value.
    throw attachCause(
      error(
        'FILTER_ERROR',
        `Filter '${name}' failed: ${thrownDetail(ex)}`,
        context.invocation,
      ),
      ex,
    );
  }

  return result;
}

function getAttributes(node, options) {
  const attrs = Object.create(null);
  for (const attr of node.attrs || []) attrs[attr.name] = attr.val;
  const filterOptions = options && options.filterOptions;
  if (filterOptions === undefined) return attrs;

  let mapIsObject;
  try {
    mapIsObject =
      filterOptions !== null &&
      typeof filterOptions === 'object' &&
      !Array.isArray(filterOptions) &&
      Object.prototype.toString.call(filterOptions) === '[object Object]';
  } catch (cause) {
    throw invalidFilterOptions(
      node,
      options,
      `could not inspect filterOptions: ${thrownDetail(cause)}`,
      cause,
    );
  }
  if (!mapIsObject) {
    throw invalidFilterOptions(
      node,
      options,
      'filterOptions must be an object-like map',
    );
  }

  let hasOptions;
  let selected;
  try {
    hasOptions = Object.prototype.hasOwnProperty.call(filterOptions, node.name);
    if (hasOptions) selected = filterOptions[node.name];
  } catch (cause) {
    throw invalidFilterOptions(
      node,
      options,
      `could not read options for '${node.name}': ${thrownDetail(cause)}`,
      cause,
    );
  }
  if (!hasOptions) return attrs;

  let optionsAreObject;
  try {
    optionsAreObject =
      selected !== null &&
      typeof selected === 'object' &&
      !Array.isArray(selected) &&
      Object.prototype.toString.call(selected) === '[object Object]';
  } catch (cause) {
    throw invalidFilterOptions(
      node,
      options,
      `could not inspect options for '${node.name}': ${thrownDetail(cause)}`,
      cause,
    );
  }
  if (!optionsAreObject) {
    throw invalidFilterOptions(
      node,
      options,
      `options for '${node.name}' must be an object-like option bag`,
    );
  }

  try {
    Object.assign(attrs, selected);
  } catch (cause) {
    throw invalidFilterOptions(
      node,
      options,
      `could not copy options for '${node.name}': ${thrownDetail(cause)}`,
      cause,
    );
  }
  return attrs;
}

function invalidFilterOptions(node, options, message, cause) {
  const diagnostic = error(
    'INVALID_FILTER_OPTIONS',
    message,
    nodeLocation(node, options),
  );
  return cause === undefined ? diagnostic : attachCause(diagnostic, cause);
}

const builtinFilters = Object.create(null);
builtinFilters.verbatim = {type: 'html', filter: (text) => text};
builtinFilters.text = {type: 'text', filter: (text) => text};

function resolveFilter(name, filters, node, options) {
  let supplied, candidate;
  try {
    supplied = filters && Object.hasOwn(filters, name);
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
  if (supplied)
    return normalizeFilterDescriptor(candidate, name, node, options);
  if (name in builtinFilters) {
    candidate = builtinFilters[name];
  } else {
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
