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
function* callerBlockNodes(block) {
  if (!block) return;
  if (block.type !== 'Block') {
    yield block;
    return;
  }
  for (const node of block.nodes) {
    if (node.type === 'Block') yield* callerBlockNodes(node);
    else yield node;
  }
}

// Evaluate declarations and default bodies in source order. A nested helper's
// yields belong to its caller, in the projection where the helper inserts them.
function inspectMixinSlots(
  binding,
  call,
  projection,
  element,
  environment,
  options,
  active = new Set(),
) {
  const named = new Map();
  const incoming = [...callerBlockNodes(call.block)];
  for (const child of incoming) {
    if (child.type !== 'NamedBlock') continue;
    if (!named.has(child.name)) named.set(child.name, []);
    named.get(child.name).push(child);
  }
  let scope = createMixinScope(binding.scope);
  const names = new Set(),
    activeSlots = new Set(),
    yields = [];
  let usesUnnamedBlock = false,
    cacheable = true;
  active.add(binding.declaration);
  function visitChildren(children, context, parent) {
    for (const child of children) visit(child, context, parent);
  }
  function visit(node, context, parent) {
    if (active.size > 1) options.charge(node);
    switch (node.type) {
      case 'MixinBlock':
        usesUnnamedBlock = true;
        yields.push({context, parent});
        break;
      case 'Block':
        visitChildren(node.nodes, context, parent);
        break;
      case 'NamedBlock': {
        names.add(node.name);
        if (node.nodes.length) cacheable = false;
        const contributions =
          !activeSlots.has(node.name) && named.get(node.name);
        if (!contributions) {
          visitChildren(node.nodes, context, parent);
          break;
        }
        activeSlots.add(node.name);
        for (const part of selectedParts(node, contributions)) {
          if (part === node) visitChildren(node.nodes, context, parent);
          else yields.push({context, parent, nodes: part.nodes});
        }
        activeSlots.delete(node.name);
        break;
      }
      case 'Given':
        names.add(node.name);
        cacheable = false;
        if (named.has(node.name)) visit(node.block, context, parent);
        break;
      case 'Mixin': {
        if (!node.call) {
          scope.bindings[node.name] = {declaration: node, scope};
          break;
        }
        if (!node.block) break;
        cacheable = false;
        const callee = resolveMixinBinding(
          scope,
          node.name,
          options.noteBindings,
        );
        if (
          !callee ||
          active.has(callee.declaration) ||
          active.size >= options.maxDepth
        )
          break;
        const args = options.bind?.(callee.declaration, node.args, environment);
        const inner = inspectMixinSlots(
          callee,
          node,
          context,
          parent,
          args,
          options,
          active,
        );
        for (const site of inner.yields) {
          const children =
            site.nodes ||
            (inner.usesNamedBlocks
              ? inner.incoming.filter((part) => part.type !== 'NamedBlock')
              : inner.incoming);
          visitChildren(children, site.context, site.parent);
        }
        break;
      }
      case 'Footnotes':
        if (options.document && context === 'document')
          for (const definition of node.definitions) {
            const previous = scope;
            scope = createMixinScope(previous);
            visit(definition.block, context, parent);
            scope = previous;
          }
        break;
      case 'BlockComment':
        if (node.buffer && context !== 'image')
          visit(node.block, 'comment', options.html);
        break;
      case 'ReferenceImage':
        if (options.document)
          visit(
            node.block,
            context === 'comment' ? 'comment' : 'image',
            context === 'image' ? parent : options.html,
          );
        break;
      case 'Tag':
      case 'InterpolatedTag':
        if (context === 'image') {
          // Namespace-sensitive inventory can depend on this call's parameters.
          cacheable = false;
          const child = options.element(node, parent, environment);
          if (child) visit(node.block, context, child);
        } else visit(node.block, context, parent);
        break;
      case 'Filter':
      case 'ReferenceLink':
      case 'Include':
        if (options.document && node.block) visit(node.block, context, parent);
        break;
    }
  }
  visit(binding.declaration.block, projection, element);
  active.delete(binding.declaration);
  return {
    cacheable,
    namedBlockNames: names,
    usesNamedBlocks: names.size > 0,
    usesUnnamedBlock,
    incoming,
    yields,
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
  createMixinScope,
  resolveMixinBinding,
  selectedParts,
};
