'use strict';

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

function validateMixinCall(mixin, binding, callStack, fail) {
  if (mixin.attrs?.length || mixin.attributeBlocks?.length) {
    fail(
      'UNSUPPORTED_MIXIN_CALL_ATTRIBUTES',
      `Attributes on a call to mixin '${mixin.name}' are not supported; ` +
        'apply classes, ids and attributes to an element inside the mixin instead',
    );
  }

  const parameterCount = binding.declaration.args.length;
  if (mixin.args.length > parameterCount) {
    fail(
      'MIXIN_ARGUMENT_COUNT_MISMATCH',
      `Too many arguments: mixin '${mixin.name}' declared ${parameterCount} called ${mixin.args.length}`,
    );
  }
  for (const frame of callStack) {
    if (frame.declarationIdentity === binding.identity) {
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
    if (!(lines && isFootnoteSeparator(node, node.type))) loose ??= node;
    nodes.push(node);
  }
  if (block) collect(block, unnamedNodes);
  return {
    namedBlocks,
    unnamedNodes,
    suppliedBlockNames: new Set(Object.keys(namedBlocks)),
    loose,
  };
}

// Follow selected fragments at their actual yield. Caller declarations can
// affect a later lookup by a helper that captured that caller's lexical scope.
function inspectMixinSlots(
  binding,
  content,
  projection,
  element,
  environment,
  options,
) {
  function slotFrame(scope, args, caller, content) {
    return {
      scope,
      args,
      caller,
      ...content,
      activeSlots: new Set(),
      namedBlockNames: new Set(),
      usesUnnamedBlock: false,
      cacheable: true,
    };
  }
  const active = new Set();
  const scopeCopies = new Map();
  let noteWrites;
  // Isolate local declarations while following the selected caller content.
  function scopeFor(scope) {
    if (!scope || scopeCopies.has(scope)) return scopeCopies.get(scope);
    const copy = createMixinScope(scopeFor(scope.parent));
    copy.bindings = Object.create(
      options.noteBindings?.get(scope) || scope.bindings,
    );
    scopeCopies.set(scope, copy);
    scopeCopies.set(copy, copy);
    return copy;
  }
  function localScope(parent) {
    const scope = createMixinScope(scopeFor(parent));
    scopeCopies.set(scope, scope);
    return scope;
  }
  const callers = options.callStack;
  let outside = slotFrame(
    scopeFor(callers[0]?.callerScope || options.scope),
    undefined,
    undefined,
    splitCallerBlock(),
  );
  for (const call of callers)
    outside = slotFrame(
      scopeFor(call.calleeScope),
      call.environment,
      outside,
      call,
    );
  outside.scope = scopeFor(options.scope);
  const root = slotFrame(
    localScope(binding.scope),
    environment,
    outside,
    content,
  );
  function children(nodes, owner, context, parent) {
    for (const node of nodes) visit(node, owner, context, parent);
  }
  function yieldToCaller(nodes, owner, context, parent) {
    if (!owner.caller) return;
    const suspended = active.delete(owner.declaration);
    try {
      children(nodes, owner.caller, context, parent);
    } finally {
      if (suspended) active.add(owner.declaration);
    }
  }
  function run(binding, owner, context, parent) {
    owner.declaration = binding.declaration;
    active.add(binding.declaration);
    visitBody(binding.declaration, owner, context, parent);
    active.delete(binding.declaration);
  }
  function visitBody(node, owner, context, parent) {
    visit(node.block, owner, context, parent);
  }
  function visit(node, owner, context, parent) {
    if (owner !== root) options.charge(node);
    switch (node.type) {
      case 'MixinBlock': {
        owner.usesUnnamedBlock = true;
        yieldToCaller(owner.unnamedNodes, owner, context, parent);
        break;
      }
      case 'Block':
        children(node.nodes, owner, context, parent);
        break;
      case 'NamedBlock': {
        const name = node.name;
        owner.namedBlockNames.add(name);
        if (node.nodes.length) owner.cacheable = false;
        const contributions =
          !owner.activeSlots.has(name) && owner.namedBlocks[name];
        if (!contributions) {
          children(node.nodes, owner, context, parent);
          break;
        }
        owner.activeSlots.add(name);
        for (const part of selectedParts(node, contributions)) {
          if (part === node) children(part.nodes, owner, context, parent);
          else yieldToCaller(part.nodes, owner, context, parent);
        }
        owner.activeSlots.delete(name);
        break;
      }
      case 'Given': {
        const name = node.name;
        owner.namedBlockNames.add(name);
        owner.cacheable = false;
        if (owner.suppliedBlockNames.has(name))
          visitBody(node, owner, context, parent);
        break;
      }
      case 'Mixin': {
        const name = node.name;
        if (!node.call) {
          if (noteWrites && !noteWrites.has(owner.scope)) {
            noteWrites.set(owner.scope, owner.scope.bindings);
            owner.scope.bindings = Object.create(owner.scope.bindings);
          }
          owner.scope.bindings[name] = {
            declaration: node,
            scope: owner.scope,
          };
          break;
        }
        const block = node.block;
        if (!block) break;
        owner.cacheable = false;
        const callee = resolveMixinBinding(owner.scope, name);
        if (
          !callee ||
          active.has(callee.declaration) ||
          active.size >= MAX_MIXIN_DEPTH
        )
          break;
        const args = bindMixinParameters(
          callee.declaration,
          node.args,
          (name) => owner.args?.[name] ?? null,
        );
        const content = splitCallerBlock(block, context === 'image');
        run(
          callee,
          slotFrame(localScope(callee.scope), args, owner, content),
          context,
          parent,
        );
        break;
      }
      case 'Footnotes':
        if (context === 'document')
          for (const definition of node.definitions) {
            // A deferred note sees the same captured scopes as its helpers
            // and caller yields. Isolate declarations in each scope it writes.
            const previous = noteWrites;
            noteWrites = new Map();
            try {
              visitBody(definition, owner, context, parent);
            } finally {
              for (const [scope, bindings] of noteWrites)
                scope.bindings = bindings;
              noteWrites = previous;
            }
          }
        break;
      case 'BlockComment':
        if (node.buffer && context !== 'image')
          visitBody(node, owner, 'comment', options.html);
        break;
      case 'ReferenceImage':
        visitBody(
          node,
          owner,
          context === 'comment' ? 'comment' : 'image',
          context === 'image' ? parent : options.html,
        );
        break;
      case 'Tag':
      case 'InterpolatedTag':
        if (context === 'image') {
          owner.cacheable = false;
          const child = options.element(node, parent, owner.args);
          if (child) visitBody(node, owner, context, child);
        } else visitBody(node, owner, context, parent);
        break;
      case 'Filter':
      case 'ReferenceLink':
      case 'Include':
        if (node.block) visitBody(node, owner, context, parent);
        break;
    }
  }
  run(binding, root, projection, element);
  return {
    cacheable: root.cacheable,
    namedBlockNames: root.namedBlockNames,
    usesUnnamedBlock: root.usesUnnamedBlock,
  };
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
  resolveRetainedInterpolation,
  inspectMixinSlots,
  splitCallerBlock,
  discardedImageLabelTypes,
  createMixinScope,
  resolveMixinBinding,
  selectedParts,
};
