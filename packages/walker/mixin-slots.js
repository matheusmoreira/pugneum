'use strict';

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

// Includes can put transparent Block wrappers around slot contributions.
function* callerBlockOccurrences(block, group, nested = false) {
  if (!block) return;
  if (block.type !== 'Block') {
    yield {node: block, group};
    return;
  }
  if (group !== false && (block.isFootnoteBody || nested))
    group = {parent: group, lines: block.isFootnoteBody, block};
  for (const child of block.nodes)
    yield* callerBlockOccurrences(child, group, true);
}

function appendCallerContent(nodes, {node, group}) {
  if (group) {
    // Keep separators local to the wrapper that supplied them.
    if (!group.nodes) {
      const block = {type: 'Block', nodes: []};
      if (group.lines) block.isFootnoteBody = true;
      for (const key of ['filename', 'line', 'column']) {
        if (group.block[key] !== undefined) block[key] = group.block[key];
      }
      group.nodes = block.nodes;
      appendCallerContent(nodes, {node: block, group: group.parent});
    }
    nodes = group.nodes;
  }
  nodes.push(node);
}

function* callerBlockNodes(block) {
  for (const {node} of callerBlockOccurrences(block, false)) yield node;
}

// Follow selected fragments at their actual yield. Caller declarations can
// affect a later lookup by a helper that captured that caller's lexical scope.
function inspectMixinSlots(
  binding,
  call,
  projection,
  element,
  environment,
  options,
) {
  function slotFrame(scope, args, caller, plan, block, named, supplied) {
    const incoming = named ? undefined : [...callerBlockNodes(block)];
    if (!named) {
      named = new Map();
      for (const part of incoming) {
        if (part.type !== 'NamedBlock') continue;
        const name = part.name;
        if (!named.has(name)) named.set(name, []);
        named.get(name).push(part);
      }
    }
    return {
      scope,
      block,
      args,
      caller,
      plan,
      named,
      incoming,
      supplied: supplied || new Set(named.keys()),
      activeSlots: new Set(),
      namedBlockNames: new Set(),
      usesUnnamedBlock: false,
      cacheable: true,
    };
  }
  const plan = {};
  const callers = options.callStack || [];
  const outsidePlan = {};
  const callerPlans = callers.map((call) => ({
    usesNamed: call.namedBlocks !== null,
  }));
  let replay = false,
    repeat,
    root;
  do {
    repeat = false;
    const active = new Set();
    const scopeCopies = new Map();
    let noteWrites;
    // Existing bindings remain visible. Declarations encountered by discovery
    // are isolated from the real compiler and from any subsequent pass.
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
    let outside = slotFrame(
      scopeFor(callers[0]?.callerScope || options.scope || binding.scope),
      undefined,
      undefined,
      outsidePlan,
    );
    for (const [index, call] of callers.entries()) {
      const named = new Map(Object.entries(call.namedBlocks || {}));
      outside = slotFrame(
        scopeFor(call.calleeScope),
        call.environment,
        outside,
        callerPlans[index],
        call.block,
        named,
        call.suppliedBlockNames,
      );
    }
    outside.scope = scopeFor(options.scope || binding.scope);
    root = slotFrame(
      localScope(binding.scope),
      environment,
      outside,
      plan,
      call.block,
    );
    // Persist decisions only for actual call occurrences. A yielded caller
    // block can execute at multiple sites, with different bindings or namespaces.
    const route = [];
    function invocationPlan() {
      let current = plan;
      for (const step of route) {
        const children = (current.children ??= new Map());
        if (!children.has(step)) children.set(step, {});
        current = children.get(step);
      }
      return current;
    }
    function children(occurrences, owner, context, parent, skipNamed) {
      let index = 0;
      for (const node of occurrences) {
        const step = index++;
        if (skipNamed && node.type === 'NamedBlock') continue;
        route.push(step);
        visit(node, owner, context, parent);
        route.pop();
      }
    }
    function yieldToCaller(nodes, owner, context, parent, skipNamed) {
      if (!owner.caller) return;
      const suspended = active.delete(owner.declaration);
      try {
        children(nodes, owner.caller, context, parent, skipNamed);
      } finally {
        if (suspended) active.add(owner.declaration);
      }
    }
    function run(binding, owner, context, parent) {
      owner.declaration = binding.declaration;
      active.add(binding.declaration);
      visitBody(binding.declaration, owner, context, parent);
      active.delete(binding.declaration);
      if (
        owner.guessedUnnamed &&
        owner.namedBlockNames.size &&
        !owner.plan.usesNamed
      ) {
        // An unnamed yield appeared before the first named site. Replay that
        // invocation with its named contributions correctly excluded.
        owner.plan.usesNamed = true;
        repeat = true;
      }
    }
    function visitBody(node, owner, context, parent) {
      visit(node.block, owner, context, parent);
    }
    function visit(node, owner, context, parent) {
      if (owner !== root || replay) options.charge(node);
      switch (node.type) {
        case 'MixinBlock': {
          owner.usesUnnamedBlock = true;
          const named = owner.plan?.usesNamed || owner.namedBlockNames.size > 0;
          if (!named && owner.named.size) owner.guessedUnnamed = true;
          const incoming = (owner.incoming ??= [
            ...callerBlockNodes(owner.block),
          ]);
          yieldToCaller(incoming, owner, context, parent, named);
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
            !owner.activeSlots.has(name) && owner.named.get(name);
          if (!contributions) {
            children(node.nodes, owner, context, parent);
            break;
          }
          owner.activeSlots.add(name);
          for (const [index, part] of selectedParts(
            node,
            contributions,
          ).entries()) {
            route.push(index);
            const selected = part.nodes;
            if (part === node) children(selected, owner, context, parent);
            else yieldToCaller(selected, owner, context, parent);
            route.pop();
          }
          owner.activeSlots.delete(name);
          break;
        }
        case 'Given': {
          const name = node.name;
          owner.namedBlockNames.add(name);
          owner.cacheable = false;
          if (owner.supplied.has(name)) visitBody(node, owner, context, parent);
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
            active.size >= options.maxDepth
          )
            break;
          route.push(callee.declaration);
          const args = options.bind?.(
            callee.declaration,
            node.args,
            owner.args,
          );
          run(
            callee,
            slotFrame(
              localScope(callee.scope),
              args,
              owner,
              invocationPlan(),
              block,
            ),
            context,
            parent,
          );
          route.pop();
          break;
        }
        case 'Footnotes':
          if (options.document && context === 'document')
            for (const definition of node.definitions) {
              // A deferred note sees the same captured scopes as its helpers
              // and caller yields. Isolate declarations in each scope it writes.
              const previous = noteWrites;
              noteWrites = new Map();
              route.push(definition);
              try {
                visitBody(definition, owner, context, parent);
              } finally {
                for (const [scope, bindings] of noteWrites)
                  scope.bindings = bindings;
                noteWrites = previous;
                route.pop();
              }
            }
          break;
        case 'BlockComment':
          if (node.buffer && context !== 'image')
            visitBody(node, owner, 'comment', options.html);
          break;
        case 'ReferenceImage':
          if (options.document)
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
          if (options.document && node.block)
            visitBody(node, owner, context, parent);
          break;
      }
    }
    run(binding, root, projection, element);
    replay = true;
  } while (repeat);
  return {
    cacheable: root.cacheable,
    namedBlockNames: root.namedBlockNames,
    usesNamedBlocks: root.namedBlockNames.size > 0,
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
  MAX_MIXIN_DEPTH,
  validateMixinCall,
  bindMixinParameters,
  resolveRetainedInterpolation,
  inspectMixinSlots,
  callerBlockNodes,
  callerBlockOccurrences,
  appendCallerContent,
  createMixinScope,
  resolveMixinBinding,
  selectedParts,
};
