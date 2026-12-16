'use strict';

const {inheritGeneratedLocation} = require('pugneum-error/source-registry');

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
const property = (record, key) => record[key];

function* childOccurrences(node, site, childSite, read, field = 'nodes') {
  const nodes = read(node, field);
  const length = read(nodes, 'length');
  for (let index = 0; index < length; index++) {
    const child = read(nodes, index);
    yield {
      node: child,
      carrier: childSite ? childSite(child, site, field, index) : site,
    };
  }
}

function* callerBlockOccurrences(
  block,
  typeOf = nodeType,
  roots,
  carrier,
  childSource,
  group,
  nested = false,
  read = property,
) {
  if (!block) return;
  if (typeOf(block) !== 'Block') {
    yield group ? {node: block, carrier, group} : {node: block, carrier};
    return;
  }
  const source = roots?.get(block) || carrier;
  // Slot discovery looks through every Block. When collecting the actual
  // unnamed content, splice just the ordinary caller root. A nested Block
  // owns its separators even if only the destination is a marked body.
  if (group !== false) {
    const lines = read(block, 'isFootnoteBody');
    if (lines || nested) group = {parent: group, carrier: source, lines, block};
  }
  for (const {node, carrier} of childOccurrences(
    block,
    source,
    childSource,
    read,
  ))
    yield* callerBlockOccurrences(
      node,
      typeOf,
      roots,
      carrier,
      childSource,
      group,
      true,
      read,
    );
}

function appendCallerContent(nodes, {node, carrier, group}, sites, onWrapper) {
  if (group) {
    // Create a wrapper only if some content remains after slot selection.
    if (!group.nodes) {
      group.nodes = [];
      const block = {type: 'Block', nodes: group.nodes};
      if (group.lines) block.isFootnoteBody = true;
      // Direct rendering uses its captured sites. The linker has an owned
      // snapshot and needs the original location on the emitted wrapper.
      if (!sites) {
        inheritGeneratedLocation(group.block, block, 'Block');
        for (const key of ['filename', 'line', 'column']) {
          const value = group.block[key];
          if (value !== undefined) block[key] = value;
        }
      }
      onWrapper?.(block, group.block, group.carrier);
      appendCallerContent(
        nodes,
        {node: block, carrier: group.carrier, group: group.parent},
        sites,
        onWrapper,
      );
    }
    nodes = group.nodes;
  }
  if (sites) {
    if (!sites.has(nodes)) sites.set(nodes, []);
    sites.get(nodes).push(carrier);
  }
  nodes.push(node);
}

function* callerBlockNodes(block, typeOf) {
  for (const {node} of callerBlockOccurrences(block, typeOf)) yield node;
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
  const childSite = options.childSite;
  const read = options.read || property;
  const childrenOf = (node, site, field) =>
    childOccurrences(node, site, childSite, read, field);
  const incomingNodes = (block, site) => [
    ...callerBlockOccurrences(
      block,
      typeOf,
      undefined,
      site,
      childSite,
      false,
      false,
      read,
    ),
  ];
  function slotFrame(
    scope,
    args,
    caller,
    plan,
    block,
    blockSite,
    named,
    supplied,
  ) {
    const incoming = named ? undefined : incomingNodes(block, blockSite);
    if (!named) {
      named = new Map();
      for (const part of incoming) {
        if (typeOf(part.node) !== 'NamedBlock') continue;
        const name = read(part.node, 'name');
        if (!named.has(name)) named.set(name, []);
        named.get(name).push(part);
      }
    }
    return {
      scope,
      block,
      blockSite,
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
      const named = new Map();
      for (const [name, nodes] of Object.entries(call.namedBlocks || {})) {
        const sites = options.callerSources?.get(nodes);
        named.set(
          name,
          nodes.map((node, index) => ({node, carrier: sites?.[index]})),
        );
      }
      outside = slotFrame(
        scopeFor(call.calleeScope),
        call.environment,
        outside,
        callerPlans[index],
        call.block,
        call.blockSite,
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
      read(call, 'block'),
      options.blockSite,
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
      for (const {node, carrier} of occurrences) {
        const step = index++;
        if (skipNamed && typeOf(node) === 'NamedBlock') continue;
        route.push(step);
        visit(node, owner, context, parent, carrier);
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
      visitBody(binding.declaration, owner, context, parent, binding.site);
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
    function visitBody(node, owner, context, parent, site) {
      const block = read(node, 'block');
      visit(block, owner, context, parent, childSite?.(block, site, 'block'));
    }
    function visit(node, owner, context, parent, site) {
      if (owner !== root || replay) options.charge(node, site);
      switch (typeOf(node)) {
        case 'MixinBlock': {
          owner.usesUnnamedBlock = true;
          const named = owner.plan?.usesNamed || owner.namedBlockNames.size > 0;
          if (!named && owner.named.size) owner.guessedUnnamed = true;
          const incoming = (owner.incoming ??= incomingNodes(
            owner.block,
            owner.blockSite,
          ));
          yieldToCaller(incoming, owner, context, parent, named);
          break;
        }
        case 'Block':
          children(childrenOf(node, site), owner, context, parent);
          break;
        case 'NamedBlock': {
          const name = read(node, 'name');
          owner.namedBlockNames.add(name);
          if (read(read(node, 'nodes'), 'length')) owner.cacheable = false;
          const contributions =
            !owner.activeSlots.has(name) && owner.named.get(name);
          if (!contributions) {
            children(childrenOf(node, site), owner, context, parent);
            break;
          }
          owner.activeSlots.add(name);
          const fallback = {node, carrier: site};
          for (const [index, part] of selectedParts(
            fallback,
            contributions,
            (part) => read(part.node, 'mode'),
          ).entries()) {
            route.push(index);
            const selected = childrenOf(part.node, part.carrier);
            if (part === fallback) children(selected, owner, context, parent);
            else yieldToCaller(selected, owner, context, parent);
            route.pop();
          }
          owner.activeSlots.delete(name);
          break;
        }
        case 'Given': {
          const name = read(node, 'name');
          owner.namedBlockNames.add(name);
          owner.cacheable = false;
          if (owner.supplied.has(name))
            visitBody(node, owner, context, parent, site);
          break;
        }
        case 'Mixin': {
          const name = read(node, 'name');
          if (!isCall(node)) {
            if (noteWrites && !noteWrites.has(owner.scope)) {
              noteWrites.set(owner.scope, owner.scope.bindings);
              owner.scope.bindings = Object.create(owner.scope.bindings);
            }
            owner.scope.bindings[name] = {
              declaration: node,
              site,
              scope: owner.scope,
            };
            break;
          }
          const block = read(node, 'block');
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
            read(node, 'args'),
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
              childSite?.(block, site, 'block'),
            ),
            context,
            parent,
          );
          route.pop();
          break;
        }
        case 'Footnotes':
          if (options.document && context === 'document')
            for (const {node: definition, carrier} of childrenOf(
              node,
              site,
              'definitions',
            )) {
              // A deferred note sees the same captured scopes as its helpers
              // and caller yields. Isolate declarations in each scope it writes.
              const previous = noteWrites;
              noteWrites = new Map();
              route.push(definition);
              try {
                visitBody(definition, owner, context, parent, carrier);
              } finally {
                for (const [scope, bindings] of noteWrites)
                  scope.bindings = bindings;
                noteWrites = previous;
                route.pop();
              }
            }
          break;
        case 'BlockComment':
          if (read(node, 'buffer') && context !== 'image')
            visitBody(node, owner, 'comment', options.html, site);
          break;
        case 'ReferenceImage':
          if (options.document)
            visitBody(
              node,
              owner,
              context === 'comment' ? 'comment' : 'image',
              context === 'image' ? parent : options.html,
              site,
            );
          break;
        case 'Tag':
        case 'InterpolatedTag':
          if (context === 'image') {
            owner.cacheable = false;
            const child = options.element(node, parent, owner.args);
            if (child) visitBody(node, owner, context, child, site);
          } else visitBody(node, owner, context, parent, site);
          break;
        case 'Filter':
        case 'ReferenceLink':
        case 'Include':
          if (options.document && read(node, 'block'))
            visitBody(node, owner, context, parent, site);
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
function selectedParts(
  declaration,
  contributions,
  modeOf = (part) => part.mode,
) {
  let base = declaration;
  const prepends = [],
    appends = [];
  for (const part of contributions) {
    const mode = modeOf(part);
    if (mode === 'replace') {
      base = part;
      prepends.length = appends.length = 0;
    } else if (mode === 'prepend') prepends.push(part);
    else appends.push(part);
  }
  return [...prepends.reverse(), base, ...appends];
}

module.exports = {
  inspectMixinSlots,
  callerBlockNodes,
  callerBlockOccurrences,
  appendCallerContent,
  createMixinScope,
  resolveMixinBinding,
  selectedParts,
};
