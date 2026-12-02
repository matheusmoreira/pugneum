'use strict';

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

// Includes and structured filters introduce transparent Block wrappers.
const nodeType = (node) => node.type;

function* callerBlockOccurrences(
  block,
  typeOf = nodeType,
  roots,
  carrier,
  childSource,
) {
  if (!block) return;
  if (typeOf(block) !== 'Block') {
    yield {node: block, carrier};
    return;
  }
  const source = roots?.get(block) || carrier;
  for (const [index, node] of block.nodes.entries())
    yield* callerBlockOccurrences(
      node,
      typeOf,
      roots,
      childSource ? childSource(node, source, 'nodes', index) : source,
      childSource,
    );
}

function* callerBlockNodes(block, typeOf) {
  for (const {node} of callerBlockOccurrences(block, typeOf)) yield node;
}

function slotFrame(typeOf, scope, args, caller, plan, block, named, supplied) {
  const incoming = named ? undefined : [...callerBlockNodes(block, typeOf)];
  if (!named) {
    named = new Map();
    for (const child of incoming) {
      if (typeOf(child) !== 'NamedBlock') continue;
      if (!named.has(child.name)) named.set(child.name, []);
      named.get(child.name).push(child);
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
  const typeOf = options.typeOf || nodeType;
  const isCall = options.isCall || ((node) => node.call);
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
      typeOf,
      scopeFor(callers[0]?.callerScope || options.scope || binding.scope),
      undefined,
      undefined,
      outsidePlan,
    );
    for (const [index, call] of callers.entries()) {
      outside = slotFrame(
        typeOf,
        scopeFor(call.calleeScope),
        call.environment,
        outside,
        callerPlans[index],
        call.block,
        new Map(Object.entries(call.namedBlocks || {})),
        call.suppliedBlockNames,
      );
    }
    outside.scope = scopeFor(options.scope || binding.scope);
    root = slotFrame(
      typeOf,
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
    function children(nodes, owner, context, parent, skipNamed) {
      for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index];
        if (skipNamed && typeOf(node) === 'NamedBlock') continue;
        route.push(index);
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
      visit(binding.declaration.block, owner, context, parent);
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
    function visit(node, owner, context, parent) {
      if (owner !== root || replay) options.charge(node);
      switch (typeOf(node)) {
        case 'MixinBlock': {
          owner.usesUnnamedBlock = true;
          const named = owner.plan?.usesNamed || owner.namedBlockNames.size > 0;
          if (!named && owner.named.size) owner.guessedUnnamed = true;
          const incoming = (owner.incoming ??= [
            ...callerBlockNodes(owner.block, typeOf),
          ]);
          yieldToCaller(incoming, owner, context, parent, named);
          break;
        }
        case 'Block':
          children(node.nodes, owner, context, parent);
          break;
        case 'NamedBlock': {
          owner.namedBlockNames.add(node.name);
          if (node.nodes.length) owner.cacheable = false;
          const contributions =
            !owner.activeSlots.has(node.name) && owner.named.get(node.name);
          if (!contributions) {
            children(node.nodes, owner, context, parent);
            break;
          }
          owner.activeSlots.add(node.name);
          for (const [index, part] of selectedParts(
            node,
            contributions,
          ).entries()) {
            route.push(index);
            if (part === node) children(node.nodes, owner, context, parent);
            else yieldToCaller(part.nodes, owner, context, parent);
            route.pop();
          }
          owner.activeSlots.delete(node.name);
          break;
        }
        case 'Given':
          owner.namedBlockNames.add(node.name);
          owner.cacheable = false;
          if (owner.supplied.has(node.name))
            visit(node.block, owner, context, parent);
          break;
        case 'Mixin': {
          if (!isCall(node)) {
            if (noteWrites && !noteWrites.has(owner.scope)) {
              noteWrites.set(owner.scope, owner.scope.bindings);
              owner.scope.bindings = Object.create(owner.scope.bindings);
            }
            owner.scope.bindings[node.name] = {
              declaration: node,
              scope: owner.scope,
            };
            break;
          }
          if (!node.block) break;
          owner.cacheable = false;
          const callee = resolveMixinBinding(owner.scope, node.name);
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
              typeOf,
              localScope(callee.scope),
              args,
              owner,
              invocationPlan(),
              node.block,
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
                visit(definition.block, owner, context, parent);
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
            visit(node.block, owner, 'comment', options.html);
          break;
        case 'ReferenceImage':
          if (options.document)
            visit(
              node.block,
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
            if (child) visit(node.block, owner, context, child);
          } else visit(node.block, owner, context, parent);
          break;
        case 'Filter':
        case 'ReferenceLink':
        case 'Include':
          if (options.document && node.block)
            visit(node.block, owner, context, parent);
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
    if (part.mode === 'replace') {
      base = part;
      prepends.length = appends.length = 0;
    } else if (part.mode === 'prepend') prepends.push(part);
    else appends.push(part);
  }
  return [...prepends.reverse(), base, ...appends];
}

module.exports = {
  inspectMixinSlots,
  callerBlockNodes,
  callerBlockOccurrences,
  createMixinScope,
  resolveMixinBinding,
  selectedParts,
};
