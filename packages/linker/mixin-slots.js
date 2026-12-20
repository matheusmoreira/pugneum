'use strict';

const {error} = require('./diagnostics');
const {isFootnoteSeparator} = require('pugneum-renderer/markup');
const discardedImageLabelTypes = new Set([
  'Comment',
  'BlockComment',
  'FootnoteRef',
  'Footnotes',
  'References',
  'Toc',
]);
const attributeInterpolationSource = Symbol.for(
  'pugneum.attributeInterpolationSource',
);
const attributeInterpolationValue = Symbol.for(
  'pugneum.attributeInterpolationValue',
);
const mixinArgumentInterpolation = Symbol.for(
  'pugneum.mixinArgumentInterpolation',
);
const attributeVariableNameCharacter = /[-a-zA-Z_?]/;
const MAX_MIXIN_DEPTH = 256;

function createMixinScope(parent) {
  return {bindings: Object.create(null), parent};
}

function resolveMixinBinding(scope, name, noteBindings) {
  while (scope) {
    const bindings = noteBindings?.get(scope) || scope.bindings;
    if (name in bindings) return bindings[name];
    scope = scope.parent;
  }
}

function validateMixinCall(mixin, declared, callStack, fail) {
  if (mixin.attrs?.length) {
    fail(
      'UNSUPPORTED_MIXIN_CALL_ATTRIBUTES',
      `Attributes on a call to mixin '${mixin.name}' are not supported; ` +
        'apply classes, ids and attributes to an element inside the mixin instead',
    );
  }

  const parameterCount = declared.args.length;
  if (mixin.args.length > parameterCount) {
    fail(
      'MIXIN_ARGUMENT_COUNT_MISMATCH',
      `Too many arguments: mixin '${mixin.name}' declared ${parameterCount} called ${mixin.args.length}`,
    );
  }
  for (const frame of callStack) {
    if (frame.declaration === declared) {
      fail(
        'RECURSIVE_MIXIN',
        `Recursive call to mixin '${mixin.name}' detected`,
      );
    }
  }
  if (callStack.length >= MAX_MIXIN_DEPTH) {
    fail(
      'MIXIN_STACK_OVERFLOW',
      `Mixin call stack depth exceeded ${MAX_MIXIN_DEPTH}`,
    );
  }
}

function bindMixinParameters(declared, args, resolveVariable) {
  const environment = Object.create(null);
  for (let index = 0; index < declared.args.length; index++) {
    const parameter = declared.args[index];
    if (index >= args.length) {
      environment[parameter.name] = parameter.default ?? null;
      continue;
    }
    const value = args[index];
    if (!resolveVariable) {
      environment[parameter.name] = value;
      continue;
    }
    const retained = args[mixinArgumentInterpolation]?.[index];
    const source =
      typeof retained?.source === 'string' && retained.value === value
        ? retained.source
        : String(value);
    environment[parameter.name] = resolveRetainedInterpolation(
      String(value),
      null,
      resolveVariable,
      source,
    );
  }
  return environment;
}

function variableFrom(environment, name, node, options) {
  if (!environment) {
    error(
      'VARIABLE_OUTSIDE_MIXIN',
      `Variable '${name}' used outside mixin`,
      node,
      options,
    );
  }
  if (!Object.hasOwn(environment, name)) {
    error(
      'UNDEFINED_VARIABLE',
      `Variable '${name}' is undefined`,
      node,
      options,
    );
  }
  return environment[name];
}

function attributeVariableAt(str, start) {
  if (str[start] !== '#' || str[start + 1] !== '{') return null;
  let end = start + 2;
  while (end < str.length && attributeVariableNameCharacter.test(str[end])) {
    end++;
  }
  if (end === start + 2 || str[end] !== '}') return null;
  return {end: end + 1, name: str.substring(start + 2, end)};
}

function resolveRetainedInterpolation(value, record, resolveVariable, source) {
  if (source === undefined) {
    const retained = record[attributeInterpolationSource];
    source =
      typeof retained === 'string' &&
      record[attributeInterpolationValue] === value
        ? retained
        : value;
  }
  if (!source.includes('#{')) return source;

  const pieces = [];
  let hasNull = false;
  let index = 0;
  while (index < source.length) {
    let marker = index;
    while (source[marker] === '\\') marker++;
    const variable = attributeVariableAt(source, marker);

    if (variable) {
      const backslashes = marker - index;
      pieces.push('\\'.repeat(Math.floor(backslashes / 2)));
      if (backslashes % 2 !== 0) {
        pieces.push(source.slice(marker, variable.end));
      } else {
        const variableValue = resolveVariable(variable.name);
        if (variableValue === null) {
          hasNull = true;
        } else {
          pieces.push(variableValue);
        }
      }
      index = variable.end;
      continue;
    }

    if (marker !== index) {
      pieces.push(source.slice(index, marker));
      index = marker;
    } else {
      let literalEnd = index + 1;
      while (
        literalEnd < source.length &&
        source[literalEnd] !== '\\' &&
        (source[literalEnd] !== '#' || source[literalEnd + 1] !== '{')
      ) {
        literalEnd++;
      }
      pieces.push(source.slice(index, literalEnd));
      index = literalEnd;
    }
  }

  return hasNull ? null : pieces.join('');
}

// Only loose content belongs to a bare block. Includes can wrap either
// kind of contribution in transparent Blocks with their own source locations.
function splitCallerBlock(block, image) {
  const namedBlocks = Object.create(null);
  const unnamedNodes = [];
  let loose;
  function collect(node, nodes, lines) {
    if (node.type === 'Block') {
      const wrap = node !== block || node.isFootnoteBody;
      const children = wrap ? [] : nodes;
      for (const child of node.nodes)
        collect(child, children, node.isFootnoteBody);
      if (wrap && children.length) {
        const group = {type: 'Block', nodes: children};
        if (node.isFootnoteBody) group.isFootnoteBody = true;
        for (const key of ['filename', 'line', 'column'])
          if (node[key] !== undefined) group[key] = node[key];
        nodes.push(group);
      }
      return;
    }
    if (node.type === 'NamedBlock') {
      (namedBlocks[node.name] ??= []).push(node);
      return;
    }
    if (image && discardedImageLabelTypes.has(node.type)) return;
    if (
      (node.type === 'Comment' || node.type === 'BlockComment') &&
      !node.buffer
    )
      return;
    if (node.type !== 'YieldBlock' && !(lines && isFootnoteSeparator(node)))
      loose ??= node;
    nodes.push(node);
  }
  if (block) collect(block, unnamedNodes);
  return {namedBlocks, unnamedNodes, loose};
}

// A replacement discards all preceding additions. Later prepends render in
// reverse order, then the selected base, then appends in authored order.
function selectedParts(declaration, contributions) {
  let base = declaration;
  const prepends = [],
    appends = [];
  for (const part of contributions) {
    const mode = part.mode;
    if (mode === 'replace') {
      base = part;
      prepends.length = appends.length = 0;
    } else if (mode === 'prepend') prepends.push(part);
    else appends.push(part);
  }
  return [...prepends.reverse(), base, ...appends];
}

module.exports = {
  validateMixinCall,
  bindMixinParameters,
  variableFrom,
  resolveRetainedInterpolation,
  splitCallerBlock,
  discardedImageLabelTypes,
  createMixinScope,
  resolveMixinBinding,
  selectedParts,
};
