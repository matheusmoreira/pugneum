const cloneGraph = require('./clone-graph');
const AST_SCHEMA_VERSION = 1;
const activeParentSeeds = new WeakMap();
const collectValidatedObjects = Symbol.for('pugneum.collectValidatedObjects');
const observeStructure = Symbol('observeStructure');
const validateDependencyASTs = Symbol('validateDependencyASTs');
const locatedDependency = Symbol('located dependency root');
const collectValidatedTypes = Symbol.for('pugneum.collectValidatedTypes');
const collectValidatedFields = Symbol.for('pugneum.collectValidatedFields');
const collectCloneFields = Symbol.for('pugneum.collectCloneFields');
const selectCloneProperty = Symbol.for('pugneum.selectCloneProperty');
const collectSourceRegistries = Symbol.for('pugneum.collectSourceRegistries');
const retainedSources = Symbol.for('pugneum.sourceRegistry');
const generatedOrigins = Symbol.for('pugneum.generatedSourceOrigins');
// The parser permits 256 nested expressions. Each nested element contributes
// a semantic node plus its Block container, so its deepest valid tree has 512
// structural edges. Generated-source boundaries use the same ceiling.
const MAX_AST_DEPTH = 512;
const tagNamePattern = /^[A-Za-z](?:[-:A-Za-z0-9_]*[A-Za-z0-9_])?$/;

const knownNodeTypes = new Set([
  'Block',
  'BlockComment',
  'Comment',
  'Extends',
  'FileReference',
  'Filter',
  'FootnoteRef',
  'Footnotes',
  'Given',
  'Include',
  'IncludeFilter',
  'InterpolatedTag',
  'Mixin',
  'MixinBlock',
  'NamedBlock',
  'RawInclude',
  'ReferenceImage',
  'ReferenceLink',
  'References',
  'Tag',
  'Text',
  'Toc',
  'Variable',
  'YieldBlock',
]);

module.exports = walkAST;
walkAST.validate = validateAST;
walkAST.AST_SCHEMA_VERSION = AST_SCHEMA_VERSION;
walkAST.MAX_AST_DEPTH = MAX_AST_DEPTH;

/**
 * Depth-first traversal of a pugneum AST with before/after hooks.
 *
 * Used internally by the loader, linker, and filterer, and published as a
 * reusable utility. The AST is mutated in place unless `options.clone` is true.
 *
 * Arguments
 *   walkAST(ast, before, after, options)
 *   walkAST(ast, before, options)        // 3-arg form: `after` omitted
 *
 *   `before(node, replace, control)` runs before a node's children are walked.
 *   `after(node, replace, control)`  runs after a node's children are walked.
 *   Either hook may be omitted (pass null/undefined). The return value of
 *   `after` is always ignored; `before` returning exactly `false` skips the
 *   node's children (and the `after` call) for that node.
 *   `control.stop()` ends the whole traversal; its read-only `stopped` getter
 *   reports whether a hook has already requested that stop.
 *   Invalid hook values are rejected before traversal or options mutation.
 *
 * The frozen `replace` controller has two explicit operations:
 *   - `replace.revisit(value)` substitutes a node or splice and walks the new
 *     value with balanced before/after events.
 *   - `replace.final(value)` substitutes a node or splice without visiting it.
 * Arrays are permitted only when `replace.arrayAllowed` is true. The phase and
 * callback return value never change the requested replacement lifecycle.
 * Direct value edits are allowed. Structural edits (node types, owned child
 * attachments and node/record lists) must use these controllers.
 *
 * Input contract: `ast` must be well-formed parser output (a single node, not a
 * bare array). Reachable structure and cycles are validated before hooks run.
 * The default total structural-depth budget is MAX_AST_DEPTH (512), including
 * syntax and dependency edges. Callers may select a smaller `options.maxDepth`;
 * cycles and over-budget graphs fail schema preflight before recursive walking.
 */
function walkAST(ast, before, after, options) {
  // 3-arg overload: walkAST(ast, before, options). Reject arrays explicitly so
  // an array passed where `after` was intended is not silently swallowed as
  // options (arrays are typeof 'object'), which would skip the after hook.
  if (
    after &&
    typeof after === 'object' &&
    !Array.isArray(after) &&
    typeof options === 'undefined'
  ) {
    options = after;
    after = null;
  }
  assertHook('before', before);
  assertHook('after', after);
  const rootFields = new WeakMap();
  assertRootNode(ast, rootFields);
  options = normalizeOptions(options);
  const cloneFields = options.clone ? rootFields : undefined;
  const context = createWalkContext(options);
  context.ancestors = new Map();
  for (const parent of context.parentSeed || context.parents) {
    if (isNode(parent)) addAncestor(context, parent);
  }
  context.stopped = false;
  context.control = createTraversalControl(context);
  context.ownedObjects =
    context.aliasMode === 'reject' ? new WeakSet() : undefined;
  context.structures = {nodes: new WeakMap(), definitions: new WeakMap()};
  const sourceRegistries = context.clone ? new WeakSet() : undefined;
  const locate = options.locate;
  const observer = options[collectValidatedObjects];
  const owned = context.clone ? undefined : context.ownedObjects;
  validateAST(ast, {
    [collectCloneFields]: cloneFields,
    [collectSourceRegistries]: sourceRegistries,
    allowAliases: context.aliasMode === 'per-edge',
    [collectValidatedObjects]:
      observer && owned
        ? {
            add(record, role, parent) {
              owned.add(record);
              observer.add(record, role, parent);
            },
          }
        : observer || owned,
    compilationContext: context.compilationContext,
    locate,
    maxDepth: context.maxDepth,
    [validateDependencyASTs]: context.includeDependencies,
    [observeStructure]: context.clone
      ? undefined
      : structuralObserver(context, context.structures),
  });
  if (context.clone) {
    context.sourceCopies = new Map();
    ast = cloneGraph(ast, {
      copies: context.sourceCopies,
      sourceRegistries,
      materialize: (record) =>
        cloneGraph.materializedFields(record, cloneFields),
    });
    validateAST(ast, {
      allowAliases: context.aliasMode === 'per-edge',
      compilationContext: context.compilationContext,
      locate,
      maxDepth: context.maxDepth,
      [collectValidatedObjects]: context.ownedObjects,
      [validateDependencyASTs]: context.includeDependencies,
      [observeStructure]: structuralObserver(context, context.structures),
    });
  }
  if (context.aliasMode === 'per-edge')
    context.liveStructures = createLiveStructures(context, ast);

  let result;
  if (!context.callerParents) {
    result = walkNode(
      ast,
      before,
      after,
      context,
      rootAttachment(ast, context),
    );
  } else {
    const suspendedParents = context.callerParents.slice();
    const suspendedSeed = activeParentSeeds.get(context.callerParents);
    setParents(context.callerParents, context.parentSeed);
    activeParentSeeds.set(context.callerParents, context.parentSeed);
    try {
      result = walkNode(
        ast,
        before,
        after,
        context,
        rootAttachment(ast, context),
      );
    } finally {
      setParents(context.callerParents, suspendedParents);
      if (suspendedSeed)
        activeParentSeeds.set(context.callerParents, suspendedSeed);
      else activeParentSeeds.delete(context.callerParents);
    }
  }

  // Check pruned/stopped branches too. Direct value edits are allowed, but
  // owned attachments must still match the last controller-managed structure.
  validateAST(result, {
    allowAliases: context.aliasMode === 'per-edge',
    allowRootArray: Array.isArray(result),
    compilationContext: context.compilationContext,
    locate,
    maxDepth: context.maxDepth,
    [validateDependencyASTs]: context.includeDependencies,
    [observeStructure]: structuralObserver(context),
  });
  return result;
}

function setParents(target, values) {
  target.length = 0;
  for (const value of values) target.push(value);
}

function walkNode(ast, before, after, context, attachment) {
  if (context.stopped) return ast;
  assertStructure(context, ast);

  const parents = context.parents;
  const currentDepth = Math.max(0, parents.length - context.parentSeedLength);
  // Controllers are synchronous and expire with their callback. Private active
  // membership remains stable for that lifetime, independently of public
  // parent-array edits or a nested traversal's temporary parent view.
  const forbiddenReplacementNodes = context.ancestors;

  if (before) {
    const hook = invokeHook(
      before,
      ast,
      attachment,
      context,
      currentDepth,
      forbiddenReplacementNodes,
    );
    const replacement = applyReplacementRequest(
      hook.request,
      ast,
      before,
      after,
      context,
      attachment,
    );
    if (replacement.applied) return replacement.value;
    if (context.stopped || hook.result === false) return ast;
  }

  if (context.parentsAreNearestFirst) parents.unshift(ast);
  else parents.push(ast);
  addAncestor(context, ast);
  const previousAncestor = context.currentAncestor;
  context.currentAncestor = ast;

  try {
    switch (ast.type) {
      case 'NamedBlock':
      case 'Block':
        assertField(ast, 'nodes', Array.isArray(ast.nodes), 'an array');
        commitAttachment(
          ast,
          'nodes',
          walkAndMergeNodes(
            listSnapshot(context, ast, 'nodes'),
            before,
            after,
            context,
            null,
          ),
          context,
        );
        break;
      case 'Filter':
        walkOptionalChild(ast, 'block', 'Block', before, after, context);
        break;
      case 'Mixin':
        if (ast.call) {
          walkOptionalChild(ast, 'block', null, before, after, context);
        } else {
          walkRequiredChild(ast, 'block', null, before, after, context);
        }
        break;
      case 'Tag':
      case 'InterpolatedTag':
      case 'BlockComment':
        walkRequiredChild(ast, 'block', null, before, after, context);
        break;
      case 'Include':
        walkRequiredChild(ast, 'block', 'Block', before, after, context);
        walkRequiredChild(ast, 'file', 'FileReference', before, after, context);
        break;
      case 'Extends':
        walkRequiredChild(ast, 'file', 'FileReference', before, after, context);
        break;
      case 'RawInclude':
        assertField(ast, 'filters', Array.isArray(ast.filters), 'an array');
        commitAttachment(
          ast,
          'filters',
          walkAndMergeNodes(
            listSnapshot(context, ast, 'filters'),
            before,
            after,
            context,
            'IncludeFilter',
          ),
          context,
        );
        walkRequiredChild(ast, 'file', 'FileReference', before, after, context);
        break;
      case 'ReferenceLink':
      case 'ReferenceImage':
        walkRequiredChild(ast, 'block', 'Block', before, after, context);
        break;
      case 'FootnoteRef':
        walkOptionalChild(ast, 'block', null, before, after, context);
        break;
      case 'Footnotes':
        assertField(
          ast,
          'definitions',
          Array.isArray(ast.definitions),
          'an array',
        );
        walkFootnoteDefinitions(
          listSnapshot(context, ast, 'definitions'),
          before,
          after,
          context,
        );
        break;
      case 'Given':
        walkRequiredChild(ast, 'block', 'Block', before, after, context);
        break;
      case 'Toc':
      case 'References':
      case 'Comment':
      case 'IncludeFilter':
      case 'MixinBlock':
      case 'YieldBlock':
      case 'Text':
      case 'Variable':
        break;
      case 'FileReference':
        if (context.includeDependencies) {
          walkOptionalChild(ast, 'ast', 'Block', before, after, context);
        }
        break;
      default:
        throw invalidAST(
          'unknown-type',
          '$',
          "unknown node type '" + String(ast.type) + "'",
          ast,
        );
    }
  } finally {
    context.currentAncestor = previousAncestor;
    removeAncestor(context, ast);
    if (context.parentsAreNearestFirst) parents.shift();
    else parents.pop();
  }

  if (after && !context.stopped) {
    const hook = invokeHook(
      after,
      ast,
      attachment,
      context,
      currentDepth,
      forbiddenReplacementNodes,
    );
    const replacement = applyReplacementRequest(
      hook.request,
      ast,
      before,
      after,
      context,
      attachment,
    );
    if (replacement.applied) return replacement.value;
  }
  return ast;
}

function addAncestor(context, node) {
  context.ancestors.set(node, (context.ancestors.get(node) || 0) + 1);
}

function removeAncestor(context, node) {
  const remaining = context.ancestors.get(node) - 1;
  if (remaining) context.ancestors.set(node, remaining);
  else context.ancestors.delete(node);
}

function assertRevisitAncestors(context) {
  for (const ancestor of context.ancestors.keys()) {
    const snapshot = context.structures.nodes.get(ancestor);
    if (snapshot) assertSnapshot(ancestor, snapshot, false);
  }
  // A same-length edit can detach the active branch without replacing the
  // list. Check its current positions without rescanning unrelated siblings.
  for (let edge = context.activeListEdge; edge; edge = edge.previous) {
    const member = activeListMember(context, edge);
    if (edge.kind === 'definitions')
      assertStructure(context, member, true, true);
  }
}

function invokeHook(
  hook,
  ast,
  attachment,
  context,
  currentDepth,
  forbiddenReplacementNodes,
) {
  let active = true;
  let request = null;

  function requestReplacement(kind, replacement) {
    if (!active) {
      throw new Error('replacement controller is no longer active');
    }
    if (request) {
      throw new Error('a hook may request only one replacement');
    }
    assertStructure(context, ast);
    // Check ancestor attachments at the request and again when the requesting
    // hook returns, before replacement callbacks.
    // Final replacements continue to check more distant ancestors on unwind.
    if (kind === 'revisit') {
      assertRevisitAncestors(context);
    } else if (context.structures.nodes.has(context.currentAncestor)) {
      assertStructure(context, context.currentAncestor, false);
    }
    if (context.sourceCopies)
      assertIsolatedReplacement(replacement, context.sourceCopies);
    if (isSelfReplacement(ast, replacement, attachment.arrayAllowed)) {
      request = {kind: 'self', value: ast};
      return;
    }
    const ownership = validateReplacement(
      ast,
      replacement,
      attachment,
      context,
      currentDepth,
      forbiddenReplacementNodes,
    );
    request = {kind, ownership, value: replacement};
  }

  const replace = Object.freeze({
    arrayAllowed: attachment.arrayAllowed,
    final(replacement) {
      requestReplacement('final', replacement);
    },
    revisit(replacement) {
      if (context.stopped) {
        throw new Error(
          'replace.revisit() cannot be combined with control.stop()',
        );
      }
      requestReplacement('revisit', replacement);
    },
  });

  try {
    const result = hook(ast, replace, context.control);
    assertStructure(context, ast);
    return {request, result};
  } finally {
    active = false;
  }
}

function assertIsolatedReplacement(replacement, sourceCopies, schemaFields) {
  const pending = [replacement];
  const seen = new WeakSet();
  const checkedPrototypes = new WeakSet();
  const inheritedData = new WeakMap();
  while (pending.length) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object' || seen.has(value))
      continue;
    for (
      let receiver = value;
      receiver !== null && !checkedPrototypes.has(receiver);
      receiver = Object.getPrototypeOf(receiver)
    ) {
      if (sourceCopies.has(receiver))
        throw invalidAST(
          'ownership',
          '$',
          'clone-mode replacements cannot contain objects from the original input graph',
          receiver,
        );
      checkedPrototypes.add(receiver);
    }
    seen.add(value);
    // Validation follows effective syntax edges, including inherited fields and
    // accessor-backed list entries. Those edges own objects just as data
    // descriptors do; unrelated application accessors remain lazy.
    const fields = schemaFields?.get(value);
    if (fields) for (const item of fields.values()) pending.push(item);
    for (const child of cloneGraph.objectReferences(value, inheritedData))
      pending.push(child);
  }
}

function applyReplacementRequest(
  request,
  ast,
  before,
  after,
  context,
  attachment,
) {
  if (request && context.sourceCopies) {
    // A getter (including one newly installed by the hook) can now expose a
    // different subtree. Read the current effective graph before transfer.
    const state = {fields: new WeakMap(), sourceRegistries: new WeakSet()};
    const roots = [];
    if (Array.isArray(request.value)) {
      for (let index = 0; index < request.value.length; index++)
        roots.push(readEdge(request.value, String(index), state));
    } else roots.push(request.value);
    collectEffectiveCloneFields(roots, state);
    assertIsolatedReplacement(
      request.value,
      context.sourceCopies,
      state.fields,
    );
  }
  if (!request || request.kind === 'self') {
    return {applied: false};
  }
  for (const snapshots of Object.values(request.ownership.structures)) {
    for (const [value, snapshot] of snapshots) assertSnapshot(value, snapshot);
  }
  if (request.ownership.roots)
    assertList(request.value, request.ownership.roots, '$', ast);
  if (request.kind === 'revisit') assertRevisitAncestors(context);
  updateOwnership(context, request.ownership);
  if (request.kind === 'revisit') {
    if (context.stopped) {
      throw new Error(
        'replace.revisit() cannot be combined with control.stop()',
      );
    }
    if (Array.isArray(request.value)) {
      const value = walkAndMergeNodes(
        {value: request.value, items: request.ownership.roots},
        before,
        after,
        context,
        attachment.expectedType,
      );
      // This temporary splice has no parent attachment to check on unwind.
      assertList(request.value, request.ownership.roots, '$', ast);
      return {applied: true, value};
    }
    return {
      applied: true,
      value: walkNode(request.value, before, after, context, attachment),
    };
  }
  return {applied: true, value: request.value};
}

function validateReplacement(
  ast,
  replacement,
  attachment,
  context,
  currentDepth,
  forbiddenReplacementNodes,
) {
  const isArray = Array.isArray(replacement);
  if (isArray && !attachment.arrayAllowed) {
    throw new TypeError(
      'replacement arrays require a Block or NamedBlock node list, or the IncludeFilter list of a RawInclude',
    );
  }
  const outgoing = collectASTObjects(ast, context, currentDepth);
  let incoming;
  const structures = {nodes: new Map(), definitions: new Map()};
  const schemaFields = context.sourceCopies ? new WeakMap() : undefined;
  let forbiddenNodes = forbiddenReplacementNodes;
  if (context.ownedObjects) incoming = createObjectCollection();
  if (context.ownedObjects || context.sourceCopies) {
    forbiddenNodes = {
      has(value) {
        return (
          forbiddenReplacementNodes.has(value) ||
          context.sourceCopies?.has(value) ||
          (context.ownedObjects?.has(value) && !outgoing.has(value))
        );
      },
    };
  }
  validateAST(replacement, {
    allowAliases: context.aliasMode === 'per-edge',
    allowRootArray: isArray,
    forbiddenNodes,
    maxDepth: context.maxDepth - currentDepth,
    [collectValidatedObjects]: incoming,
    [collectCloneFields]: schemaFields,
    [collectSourceRegistries]: schemaFields ? new WeakSet() : undefined,
    [validateDependencyASTs]: context.includeDependencies,
    [observeStructure]: structuralObserver(context, structures),
  });
  if (context.sourceCopies)
    assertIsolatedReplacement(replacement, context.sourceCopies, schemaFields);
  const ownership = {
    original: ast,
    replacement,
    incoming,
    outgoing,
    structures,
    roots: isArray ? replacement.slice() : null,
  };
  if (attachment.expectedType === null) return ownership;
  const roots = isArray ? replacement : [replacement];
  for (let index = 0; index < roots.length; index++) {
    if (roots[index].type !== attachment.expectedType) {
      const path = isArray ? '$[' + index + ']' : '$';
      throw invalidAST(
        'shape',
        path,
        'expected a ' + attachment.expectedType + ' node at this position',
        roots[index],
      );
    }
  }
  return ownership;
}

function collectASTObjects(ast, context, currentDepth) {
  const objects = createObjectCollection();
  validateAST(ast, {
    allowAliases: context.aliasMode === 'per-edge',
    maxDepth: context.maxDepth - currentDepth,
    [collectValidatedObjects]: objects,
    [validateDependencyASTs]: context.includeDependencies,
    [observeStructure]: structuralObserver(context),
  });
  return objects;
}

function createObjectCollection() {
  const seen = new WeakSet();
  const values = [];
  return {
    add(value) {
      if (seen.has(value)) return;
      seen.add(value);
      values.push(value);
    },
    has(value) {
      return seen.has(value);
    },
    values,
  };
}

function updateOwnership(context, ownership) {
  if (context.liveStructures) context.liveStructures.remove(ownership.original);
  if (context.ownedObjects) {
    for (const value of ownership.outgoing.values) {
      context.ownedObjects.delete(value);
      context.structures.nodes.delete(value);
      context.structures.definitions.delete(value);
    }
    for (const value of ownership.incoming.values) {
      context.ownedObjects.add(value);
    }
  }
  for (const kind of ['nodes', 'definitions']) {
    for (const [value, snapshot] of ownership.structures[kind])
      context.structures[kind].set(value, snapshot);
  }
  if (context.liveStructures) {
    for (const node of ownership.roots || [ownership.replacement])
      context.liveStructures.add(node);
  }
}

// Alias mode tracks live incoming edges independently from the single-owner
// policy. Count node and definition roles separately: each active role owns
// its outgoing edges once, however many paths reach that role.
function createLiveStructures(context, root) {
  const counts = {nodes: new WeakMap(), definitions: new WeakMap()};
  function edges(snapshot, callback, onlyField, replacement) {
    for (const entry of snapshot?.fields || []) {
      if (onlyField !== undefined && entry.field !== onlyField) continue;
      let kind;
      if (entry.field === 'definitions' && snapshot.type === 'Footnotes')
        kind = 'definitions';
      else if (
        ['nodes', 'filters', 'block', 'file', 'ast'].includes(entry.field)
      )
        kind = 'nodes';
      else continue;
      const value = onlyField === undefined ? entry.value : replacement;
      for (const child of Array.isArray(value) ? value : [value])
        if (child != null) callback(child, kind);
    }
  }
  function add(node, kind = 'nodes') {
    const count = counts[kind].get(node) || 0;
    counts[kind].set(node, count + 1);
    if (!count) edges(context.structures[kind].get(node), add);
  }
  function remove(node, kind = 'nodes') {
    const count = counts[kind].get(node);
    if (count > 1) counts[kind].set(node, count - 1);
    else {
      counts[kind].delete(node);
      const snapshot = context.structures[kind].get(node);
      context.structures[kind].delete(node);
      edges(snapshot, remove);
    }
  }
  add(root);
  return {
    add,
    remove,
    has: (node, kind) => counts[kind].has(node),
    edit(snapshot, field, oldValue, newValue) {
      edges(snapshot, remove, field, oldValue);
      edges(snapshot, add, field, newValue);
    },
  };
}

function isSelfReplacement(ast, replacement, arrayAllowed) {
  return (
    replacement === ast ||
    (arrayAllowed &&
      Array.isArray(replacement) &&
      replacement.length === 1 &&
      replacement[0] === ast)
  );
}

function listSnapshot(context, owner, field) {
  return context.structures.nodes
    .get(owner)
    .fields.find((entry) => entry.field === field);
}

function activeListMember(context, edge) {
  const member = edge.items[edge.index];
  if (
    edge.list.length !== edge.items.length ||
    edge.list[edge.index] !== member
  ) {
    const snapshot = context.structures[edge.kind].get(member);
    throw structuralMutation(member, snapshot?.path || '$');
  }
  return member;
}

function walkAndMergeNodes(
  {value: nodes, items},
  before,
  after,
  context,
  expectedType,
) {
  let merged;
  const attachment = {arrayAllowed: true, expectedType};
  const edge = {
    kind: 'nodes',
    list: nodes,
    items,
    previous: context.activeListEdge,
  };
  context.activeListEdge = edge;
  try {
    for (let index = 0; index < nodes.length; index++) {
      edge.index = index;
      const node = activeListMember(context, edge);
      const result = walkNode(node, before, after, context, attachment);
      if (Array.isArray(result)) {
        if (!merged) merged = nodes.slice(0, index);
        for (const replacement of result) merged.push(replacement);
      } else if (merged) {
        merged.push(result);
      } else if (result !== node) {
        merged = nodes.slice(0, index);
        merged.push(result);
      }
      if (context.stopped) {
        if (merged) {
          for (let rest = index + 1; rest < nodes.length; rest++) {
            merged.push(nodes[rest]);
          }
        }
        break;
      }
    }
    return merged || nodes;
  } finally {
    context.activeListEdge = edge.previous;
  }
}

function walkFootnoteDefinitions(
  {value: definitions, items},
  before,
  after,
  context,
) {
  const edge = {
    kind: 'definitions',
    list: definitions,
    items,
    previous: context.activeListEdge,
  };
  context.activeListEdge = edge;
  try {
    for (let index = 0; index < definitions.length; index++) {
      edge.index = index;
      walkRequiredChild(
        activeListMember(context, edge),
        'block',
        'Block',
        before,
        after,
        context,
        true,
      );
    }
  } finally {
    context.activeListEdge = edge.previous;
  }
}

function walkRequiredChild(
  parent,
  field,
  expectedType,
  before,
  after,
  context,
  definition = false,
) {
  const child = parent[field];
  const valid =
    isNode(child) && (expectedType === null || child.type === expectedType);
  assertField(
    parent,
    field,
    valid,
    expectedType === null ? 'a node object' : 'a ' + expectedType + ' node',
  );
  commitAttachment(
    parent,
    field,
    walkNode(child, before, after, context, {
      arrayAllowed: false,
      expectedType,
    }),
    context,
    definition,
  );
}

function commitAttachment(parent, field, value, context, definition = false) {
  assertStructure(context, parent, true, definition);
  if (parent[field] === value) return;
  const snapshots = Object.entries(context.structures)
    .map(([kind, structures]) => [kind, structures.get(parent)])
    .filter(([, snapshot]) =>
      snapshot?.fields?.some((entry) => entry.field === field),
    );
  for (const [, snapshot] of snapshots) assertSnapshot(parent, snapshot);
  if (!Reflect.set(parent, field, value) || parent[field] !== value) {
    throw invalidAST(
      'attachment',
      '$.' + field,
      'cannot commit changed ' + field + ' attachment',
      parent,
    );
  }
  for (const [kind, snapshot] of snapshots) {
    const entry = snapshot.fields.find((entry) => entry.field === field);
    if (
      context.liveStructures &&
      kind !== (definition ? 'definitions' : 'nodes') &&
      context.liveStructures.has(parent, kind)
    )
      context.liveStructures.edit(snapshot, field, entry.value, value);
    entry.value = value;
    entry.items = Array.isArray(value) ? value.slice() : null;
  }
}

// Only schema-owned edges are guarded. Scalar values, arbitrary metadata, and
// untraversed dependency ASTs remain editable. Definition records own a block
// even though they do not receive hooks themselves.
const typeFields = ['type'];
const dependencyFields = ['type', 'ast'];
const mixinCallFields = ['type', 'call', 'block', 'attrs'];
const mixinDefinitionFields = [...mixinCallFields, 'args'];
const definitionFields = ['block'];
const nodeStructureFields = {
  Block: ['type', 'nodes'],
  NamedBlock: ['type', 'nodes'],
  Include: ['type', 'block', 'file'],
  Extends: ['type', 'file'],
  RawInclude: ['type', 'filters', 'file'],
  Footnotes: ['type', 'definitions'],
  References: ['type', 'definitions'],
  Filter: ['type', 'block', 'attrs'],
  Tag: ['type', 'block', 'attrs'],
  InterpolatedTag: ['type', 'block', 'attrs'],
  ReferenceLink: ['type', 'block', 'attrs'],
  ReferenceImage: ['type', 'block', 'attrs'],
  IncludeFilter: ['type', 'attrs'],
  BlockComment: ['type', 'block'],
  FootnoteRef: ['type', 'block'],
  Given: ['type', 'block'],
};

function structuralFields(node, includeDependencies) {
  if (node.type === 'FileReference' && includeDependencies)
    return dependencyFields;
  if (node.type === 'Mixin')
    return node.call ? mixinCallFields : mixinDefinitionFields;
  return nodeStructureFields[node.type] || typeFields;
}

function structuralObserver(context, snapshots) {
  function observe(node, path, fields, kind) {
    const current = context.structures[kind].get(node);
    if (
      current &&
      (context.ownedObjects?.has(node) ||
        context.liveStructures?.has(node, kind))
    )
      assertSnapshot(node, current);
    let snapshot = snapshots[kind].get(node);
    if (!snapshot) {
      snapshot = {path, type: undefined, fields: null};
      snapshots[kind].set(node, snapshot);
    }
    for (const field of fields) {
      if (field === 'type') {
        snapshot.type = node.type;
        continue;
      }
      if (!snapshot.fields) snapshot.fields = [];
      if (snapshot.fields.some((entry) => entry.field === field)) continue;
      const value = node[field];
      snapshot.fields.push({
        field,
        value,
        items: Array.isArray(value) ? value.slice() : null,
      });
    }
  }
  return {
    node(node, path) {
      if (snapshots)
        observe(
          node,
          path,
          structuralFields(node, context.includeDependencies),
          'nodes',
        );
      else assertStructure(context, node);
    },
    definition(node, path) {
      if (snapshots) observe(node, path, definitionFields, 'definitions');
      else assertStructure(context, node, true, true);
    },
  };
}

function assertStructure(
  context,
  node,
  checkMembers = true,
  definition = false,
) {
  const snapshot = definition
    ? context.structures.definitions.get(node)
    : context.structures.nodes.get(node);
  if (!snapshot) throw structuralMutation(node, '$');
  assertSnapshot(node, snapshot, checkMembers);
}

function assertSnapshot(node, snapshot, checkMembers = true) {
  if (snapshot.type !== undefined && node.type !== snapshot.type)
    throw structuralMutation(node, snapshot.path + '.type');
  if (!snapshot.fields) return;
  for (const {field, value, items} of snapshot.fields) {
    if (node[field] !== value || (items && value.length !== items.length))
      throw structuralMutation(node, snapshot.path + '.' + field);
    if (items && checkMembers) {
      for (let index = 0; index < items.length; index++) {
        if (value[index] !== items[index])
          throw structuralMutation(
            node,
            snapshot.path + '.' + field + '[' + index + ']',
          );
      }
    }
  }
}

function assertList(values, expected, path, node) {
  if (values.length !== expected.length) throw structuralMutation(node, path);
  for (let index = 0; index < expected.length; index++) {
    if (values[index] !== expected[index])
      throw structuralMutation(node, path + '[' + index + ']');
  }
}

function structuralMutation(node, path) {
  return invalidAST(
    'structural-mutation',
    path,
    'structural edits during a walk require replace.final() or replace.revisit()',
    node,
  );
}

function walkOptionalChild(
  parent,
  field,
  expectedType,
  before,
  after,
  context,
) {
  if (parent[field] == null) return;
  walkRequiredChild(parent, field, expectedType, before, after, context);
}

function createTraversalControl(context) {
  const control = {
    stop() {
      context.stopped = true;
    },
  };
  Object.defineProperty(control, 'stopped', {
    enumerable: true,
    get() {
      return context.stopped;
    },
  });
  return Object.freeze(control);
}

function assertHook(name, hook) {
  if (hook != null && typeof hook !== 'function') {
    throw new TypeError(name + ' must be a function, null, or undefined');
  }
}

function normalizeOptions(options) {
  if (options === undefined) return {includeDependencies: false};
  if (
    options === null ||
    typeof options !== 'object' ||
    Array.isArray(options)
  ) {
    throw new TypeError(
      'options must be a non-null, non-array object or undefined',
    );
  }
  if (
    options.includeDependencies !== undefined &&
    typeof options.includeDependencies !== 'boolean'
  ) {
    throw new TypeError(
      'options.includeDependencies must be a boolean or undefined',
    );
  }
  if (
    options.aliasMode !== undefined &&
    options.aliasMode !== 'reject' &&
    options.aliasMode !== 'per-edge'
  ) {
    throw new TypeError(
      'options.aliasMode must be "reject", "per-edge", or undefined',
    );
  }
  if (options.clone !== undefined && typeof options.clone !== 'boolean') {
    throw new TypeError('options.clone must be a boolean or undefined');
  }
  if (options.parents !== undefined && !Array.isArray(options.parents)) {
    throw new TypeError('options.parents must be an array or undefined');
  }
  if (
    options.compilationContext !== undefined &&
    (!options.compilationContext ||
      typeof options.compilationContext.charge !== 'function')
  ) {
    throw new TypeError(
      'options.compilationContext must provide charge(resource, amount)',
    );
  }
  if (
    options.maxDepth !== undefined &&
    (!Number.isSafeInteger(options.maxDepth) ||
      options.maxDepth < 0 ||
      options.maxDepth > MAX_AST_DEPTH)
  ) {
    throw new TypeError(
      'options.maxDepth must be an integer from 0 through ' + MAX_AST_DEPTH,
    );
  }
  return options;
}

function createWalkContext(options) {
  const aliasMode = options.aliasMode || 'reject';
  const clone = options.clone === true;
  const compilationContext = options.compilationContext;
  const includeDependencies = options.includeDependencies === true;
  const maxDepth =
    options.maxDepth === undefined ? MAX_AST_DEPTH : options.maxDepth;
  const callerParents = options.parents;
  if (callerParents === undefined) {
    return {
      aliasMode,
      clone,
      compilationContext,
      includeDependencies,
      maxDepth,
      parentSeedLength: 0,
      parents: [],
      parentsAreNearestFirst: false,
    };
  }

  // Immutable arrays are read-only seeds. Private stacks are outermost-first
  // for constant-time push/pop. Mutable arrays show the active traversal's
  // nearest-first ancestry; reentry suspends the outer frames in walkAST.
  if (!Object.isExtensible(callerParents)) {
    return {
      aliasMode,
      clone,
      compilationContext,
      includeDependencies,
      maxDepth,
      parentSeedLength: callerParents.length,
      parents: callerParents.slice().reverse(),
      parentsAreNearestFirst: false,
    };
  }
  const activeSeed = activeParentSeeds.get(callerParents);
  if (activeSeed) {
    return {
      aliasMode,
      callerParents,
      clone,
      compilationContext,
      includeDependencies,
      maxDepth,
      parentSeedLength: activeSeed.length,
      parents: callerParents,
      parentsAreNearestFirst: true,
      parentSeed: activeSeed.slice(),
    };
  }
  return {
    aliasMode,
    callerParents,
    clone,
    compilationContext,
    includeDependencies,
    maxDepth,
    parents: callerParents,
    parentsAreNearestFirst: true,
    parentSeed: callerParents.slice(),
    parentSeedLength: callerParents.length,
  };
}

function rootAttachment(ast, context) {
  const parents = context.parents;
  const parent = context.parentsAreNearestFirst
    ? parents[0]
    : parents[parents.length - 1];
  const parentType = parent && parent.type;
  if (parentType === 'Block' || parentType === 'NamedBlock') {
    return {arrayAllowed: true, expectedType: null};
  }
  if (parentType === 'RawInclude' && ast.type === 'IncludeFilter') {
    return {arrayAllowed: true, expectedType: 'IncludeFilter'};
  }
  return {arrayAllowed: false, expectedType: null};
}

function assertRootNode(ast, fields) {
  if (
    !isNode(ast) ||
    typeof cloneGraph.readField(ast, 'type', fields) !== 'string'
  ) {
    throw new TypeError('ast must be a single node object with a string type');
  }
}

function isNode(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

// Keep dispatch guards on the same stable, located schema-error path.
function assertField(node, field, ok, expected) {
  if (!ok) {
    throw invalidField(undefined, node, field, '$', expected);
  }
}

// Validate a complete AST graph without recursively consuming the JavaScript
// call stack. This is shared by replacement validation and by generated-AST
// boundaries such as syntax filters. Structural aliases are accepted by
// default, but cycles never are; callers that require single-owner tree data
// can set allowAliases to false.
function validateAST(ast, options) {
  options = options || {};
  const allowRootArray = options.allowRootArray === true;
  const allowAliases = options.allowAliases !== false;
  const allowedTypes = options.allowedTypes;
  const compilationContext = options.compilationContext;
  const locate = options.locate;
  const typeCollector = options[collectValidatedTypes];
  const objectCollector = options[collectValidatedObjects];
  const structureObserver = options[observeStructure];
  const forbiddenNodes = options.forbiddenNodes;
  const maxDepth = options.maxDepth === undefined ? Infinity : options.maxDepth;

  if (locate !== undefined && typeof locate !== 'function')
    throw new TypeError('validateAST locate must be a function');

  if (
    maxDepth !== Infinity &&
    (!Number.isSafeInteger(maxDepth) || maxDepth < 0)
  ) {
    throw new TypeError('validateAST maxDepth must be a non-negative integer');
  }
  if (allowedTypes !== undefined && typeof allowedTypes.has !== 'function') {
    throw new TypeError('validateAST allowedTypes must provide has(type)');
  }
  if (
    objectCollector !== undefined &&
    typeof objectCollector.add !== 'function'
  ) {
    throw new TypeError('validateAST object collector must provide add(value)');
  }
  if (
    forbiddenNodes !== undefined &&
    typeof forbiddenNodes.has !== 'function'
  ) {
    throw new TypeError('validateAST forbiddenNodes must provide has(node)');
  }
  if (typeCollector !== undefined && typeof typeCollector.set !== 'function') {
    throw new TypeError(
      'validateAST type collector must provide set(node, type)',
    );
  }
  if (
    compilationContext !== undefined &&
    (!compilationContext || typeof compilationContext.charge !== 'function')
  ) {
    throw new TypeError(
      'validateAST compilationContext must provide charge(resource, amount)',
    );
  }

  const roots = Array.isArray(ast) ? ast : [ast];
  if (Array.isArray(ast) && !allowRootArray) {
    throw invalidAST(
      'shape',
      '$',
      'expected one node, but received a root array',
      ast,
    );
  }

  const active = new WeakSet();
  const completed = new WeakMap();
  const recordObjects = new WeakSet();
  const cloneFields = options[collectCloneFields];
  const select = cloneFields && options[selectCloneProperty];
  const validationState = {
    active,
    allowAliases,
    objectCollector,
    // Cache values read by validation independently of the extra fields a
    // graph copy needs, such as the opaque members of an optional list.
    fields: cloneFields || options[collectValidatedFields],
    fieldOptions: select && {select},
    cloneFields,
    sourceRegistries: options[collectSourceRegistries],
    deferredRoots:
      cloneFields && options[validateDependencyASTs] === false ? [] : undefined,
    completed,
    forbiddenNodes,
    validateDependencyASTs: options[validateDependencyASTs] !== false,
    recordObjects,
    structureObserver,
  };
  const stack = [];
  for (
    let index = readEdge(roots, 'length', validationState) - 1;
    index >= 0;
    index--
  ) {
    stack.push({
      depth: 0,
      node: readEdge(roots, String(index), validationState),
      path: Array.isArray(ast) ? '$[' + index + ']' : '$',
    });
  }

  let entry;
  try {
    while (stack.length > 0) {
      entry = stack.pop();
      const node = entry.node;
      if (entry.exit) {
        active.delete(node);
        if (!completed.has(node)) completed.set(node, new Map());
        completed.get(node).set(entry.type, entry.depth);
        continue;
      }

      validationState.entry = entry;
      validationState.record = undefined;
      if (!isNode(node)) {
        throw validationError(
          validationState,
          'shape',
          entry.path,
          'expected a node object',
          node,
        );
      }
      let location;
      if (compilationContext) {
        const coordinates =
          validationState.fields || !locate
            ? validationLocation(node, validationState)
            : node;
        location = locate
          ? locate(node, coordinates, entry.parent?.node)
          : coordinates;
        compilationContext.charge(
          'astNodes',
          1,
          location,
          'validating AST nodes',
        );
      }
      if (forbiddenNodes && forbiddenNodes.has(node)) {
        throw validationError(
          validationState,
          'ownership',
          entry.path,
          'node is already owned by the surrounding AST',
          node,
        );
      }
      if (entry.depth > maxDepth) {
        throw validationError(
          validationState,
          'depth',
          entry.path,
          'structural depth exceeds maximum of ' + maxDepth,
          node,
        );
      }
      if (active.has(node)) {
        throw validationError(
          validationState,
          'cycle',
          entry.path,
          'structural cycle reaches an ancestor node',
          node,
        );
      }
      if (recordObjects.has(node) && !allowAliases) {
        throw validationError(
          validationState,
          'alias',
          entry.path,
          'object is shared by structural and record positions',
          node,
        );
      }
      if (completed.has(node)) {
        if (!allowAliases) {
          throw validationError(
            validationState,
            'alias',
            entry.path,
            'node object is shared by more than one structural position',
            node,
          );
        }
      }
      const type = entry.type ?? readEdge(node, 'type', validationState);
      if (typeof type !== 'string' || !knownNodeTypes.has(type)) {
        throw validationError(
          validationState,
          'unknown-type',
          entry.path,
          "unknown node type '" + String(type) + "'",
          node,
        );
      }
      if (allowedTypes && !allowedTypes.has(type)) {
        const err = validationError(
          validationState,
          'disallowed-type',
          entry.path,
          "node type '" + type + "' is not allowed at this stage",
          node,
        );
        err.nodeType = type;
        throw err;
      }

      entry.type = type;
      objectCollector?.occurrence?.(entry, type);

      // Reuse a completed subtree only for the same accepted schema and an
      // already-checked depth. A typed alias may require a different schema.
      const completedDepth = completed.get(node)?.get(type);
      if (
        completedDepth !== undefined &&
        (maxDepth === Infinity || entry.depth <= completedDepth)
      ) {
        entry.reused = true;
        // A resource charge can observe fresh coordinates at this attachment
        // even when the rest of its schema is already known.
        if (entry.coordinates)
          validateLocation(node, entry.path, validationState);
        continue;
      }

      if (compilationContext) {
        const fanout = validationArrayWork(node, type, validationState);
        if (fanout > 0) {
          compilationContext.charge(
            'astNodes',
            fanout,
            location,
            'validating AST collection entries',
          );
        }
      }

      if (structureObserver) structureObserver.node(node, entry.path);
      if (typeCollector) typeCollector.set(node, type);
      if (objectCollector) objectCollector.add(node, type, entry.parent?.node);
      active.add(node);
      const children = validateNodeShape(
        node,
        type,
        entry.path,
        validationState,
      );
      stack.push({exit: true, node, type, depth: entry.depth});
      for (let index = children.length - 1; index >= 0; index--) {
        const child = children[index];
        stack.push({
          depth: entry.depth + 1,
          ...child,
          parent: entry,
        });
      }
    }
  } catch (failure) {
    if (failure instanceof ASTValidationError && !failure[locatedDependency]) {
      const locations = [];
      let filename;
      for (let frame = entry; frame; frame = frame.parent) {
        locations.push(errorLocation(frame.node, validationState, frame));
        if (frame.definition)
          locations.push(
            errorLocation(
              frame.definition,
              validationState,
              frame.definitionOccurrence,
            ),
          );
        if (frame.dependencyFile) {
          try {
            const path = readEdge(
              frame.dependencyFile,
              'fullPath',
              validationState,
            );
            if (typeof path === 'string') filename = path;
          } catch {
            // A location provider cannot supersede the original schema error.
          }
          break;
        }
      }
      // First establish the physical file of each occurrence. Only then can
      // the nearest same-file ancestor lend a missing line or column.
      for (let i = locations.length - 1; i >= 0; i--) {
        const location = locations[i];
        if (!isNode(location)) continue;
        if (location.filename) filename = location.filename;
        else if (filename) location.filename = filename;
      }
      for (const location of locations) failure.inheritLocation(location);
    }
    objectCollector?.invalid?.(failure, entry);
    throw failure;
  }
  if (validationState.deferredRoots?.length)
    collectEffectiveCloneFields(validationState.deferredRoots, validationState);
  if (validationState.cloneFields)
    cloneGraph.retainObservedData(validationState.cloneFields);
  return ast;
}

const deferredScalars = {
  Block: ['isFootnoteBody'],
  NamedBlock: ['name', 'mode'],
  Filter: ['name'],
  Mixin: ['name', 'call', 'usesNamedBlocks', 'usesUnnamedBlock'],
  Tag: ['name', 'isInline', 'selfClosing'],
  InterpolatedTag: ['expr', 'isInline', 'selfClosing'],
  BlockComment: ['val', 'buffer'],
  Comment: ['val', 'buffer'],
  IncludeFilter: ['name'],
  ReferenceLink: ['name'],
  ReferenceImage: ['name'],
  FootnoteRef: ['name'],
  Given: ['name'],
  Text: ['val', 'isFootnoteSeparator'],
  Variable: ['name'],
  FileReference: ['path'],
  Attribute: ['name', 'val'],
  MixinParameter: ['name', 'default'],
  FootnoteDefinition: ['name'],
  ReferenceDefinition: ['name', 'url', 'defaultText'],
};

function hasLocationSchema(role) {
  return role !== 'MixinParameter';
}

// Unvisited dependency syntax still belongs to the clone. Follow its effective
// edges without requiring it to pass the selected walk's shape/depth checks.
function collectEffectiveCloneFields(pending, state) {
  const seen = new WeakSet();
  function captureScalars(record, role) {
    if (hasLocationSchema(role)) {
      for (const key of ['filename', 'line', 'column'])
        readEdge(record, key, state);
    }
    for (const key of deferredScalars[role] || []) readEdge(record, key, state);
  }
  while (pending.length) {
    const node = pending.pop();
    if (!isNode(node) || seen.has(node)) continue;
    seen.add(node);
    const type = readEdge(node, 'type', state);
    if (!knownNodeTypes.has(type)) continue;
    captureSourceRegistry(node, state);
    captureScalars(node, type);
    let fields =
      type === 'FileReference'
        ? dependencyFields
        : type === 'Mixin'
        ? mixinDefinitionFields
        : nodeStructureFields[type] || typeFields;
    if (type === 'Tag' || type === 'InterpolatedTag' || type === 'Mixin')
      fields = [...fields, 'attributeBlocks'];
    for (const field of fields) {
      if (field === 'type' || field === 'call') continue;
      const edge = readEdge(node, field, state);
      if (Array.isArray(edge)) {
        for (
          let index = 0, length = readEdge(edge, 'length', state);
          index < length;
          index++
        ) {
          const item = readEdge(edge, String(index), state);
          if (field === 'nodes' || field === 'filters') pending.push(item);
          else if (isNode(item)) {
            if (field === 'attrs') captureScalars(item, 'Attribute');
            if (field === 'args' && !readEdge(node, 'call', state))
              captureScalars(item, 'MixinParameter');
            if (field === 'definitions') {
              if (type === 'Footnotes') {
                captureScalars(item, 'FootnoteDefinition');
                pending.push(readEdge(item, 'block', state));
              } else captureScalars(item, 'ReferenceDefinition');
            }
          }
        }
      } else if (field === 'ast' || field === 'block' || field === 'file') {
        pending.push(edge);
      }
    }
  }
}

function currentOccurrence(node, state) {
  if (state?.record?.node === node) return state?.record;
  if (state?.entry?.node === node) return state?.entry;
}

function readCoordinate(node, field, state, occurrence) {
  if (!occurrence) return readEdge(node, field, state);
  // An accepted object can occur in several schema roles. Diagnostics belong
  // to the current occurrence even when ownership retains the first value.
  const coordinates = (occurrence.coordinates ??= {});
  if (!Object.hasOwn(coordinates, field)) {
    let fields = state.fields;
    if (fields) {
      const owners = (state.coordinateOwners ??= new WeakMap());
      const first = owners.get(node);
      if (!first) owners.set(node, occurrence);
      else if (first !== occurrence) fields = undefined;
    }
    coordinates[field] = cloneGraph.readField(
      node,
      field,
      fields,
      state.fieldOptions,
    );
  }
  return coordinates[field];
}

function validationLocation(node, state) {
  const occurrence = currentOccurrence(node, state);
  return {
    column: readCoordinate(node, 'column', state, occurrence),
    filename: readCoordinate(node, 'filename', state, occurrence),
    line: readCoordinate(node, 'line', state, occurrence),
  };
}

function validationArrayWork(node, type, state) {
  const fields = [];
  switch (type) {
    case 'Block':
    case 'NamedBlock':
      fields.push('nodes');
      break;
    case 'RawInclude':
      fields.push('filters');
      break;
    case 'Footnotes':
    case 'References':
      fields.push('definitions');
      break;
  }
  switch (type) {
    case 'Filter':
    case 'IncludeFilter':
    case 'ReferenceLink':
    case 'ReferenceImage':
    case 'Tag':
    case 'InterpolatedTag':
      fields.push('attrs');
      break;
    case 'Mixin':
      fields.push('args', 'attrs', 'attributeBlocks');
      break;
  }
  if (type === 'Tag' || type === 'InterpolatedTag') {
    fields.push('attributeBlocks');
  }

  let work = 0;
  for (const field of fields) {
    const value = readEdge(node, field, state);
    if (Array.isArray(value)) work += readEdge(value, 'length', state);
  }
  return work;
}

function validateNodeShape(node, type, path, state) {
  state.nodeType = type;
  const children = [];
  captureSourceRegistry(node, state);
  validateLocation(node, path, state);
  switch (type) {
    case 'Block':
      expectOptionalBoolean(node, 'isFootnoteBody', path, state);
      addNodeArray(node, 'nodes', path, children, state);
      break;
    case 'NamedBlock':
      expectString(node, 'name', path, state);
      if (
        !['replace', 'append', 'prepend'].includes(
          readEdge(node, 'mode', state),
        )
      ) {
        throw invalidField(
          state,
          node,
          'mode',
          path,
          'replace, append, or prepend',
        );
      }
      addNodeArray(node, 'nodes', path, children, state);
      break;
    case 'Filter':
      expectString(node, 'name', path, state);
      validateAttributes(node, 'attrs', path, state);
      if (readEdge(node, 'block', state) != null)
        addTypedNode(node, 'block', 'Block', path, children, state);
      break;
    case 'Mixin': {
      expectString(node, 'name', path, state);
      const call = readEdge(node, 'call', state);
      if (typeof call !== 'boolean') {
        throw invalidField(state, node, 'call', path, 'a boolean');
      }
      validateMixinArguments(node, call, path, state);
      if (readEdge(node, 'block', state) == null) {
        if (!call) {
          throw invalidField(state, node, 'block', path, 'a node object');
        }
      } else {
        addNode(node, 'block', path, children, state);
      }
      validateOptionalAttributes(node, 'attrs', path, state);
      expectOptionalArray(node, 'attributeBlocks', path, state);
      expectOptionalBoolean(node, 'usesNamedBlocks', path, state);
      expectOptionalBoolean(node, 'usesUnnamedBlock', path, state);
      break;
    }
    case 'Tag':
      expectTagName(node, 'name', path, state);
      validateAttributes(node, 'attrs', path, state);
      expectOptionalArray(node, 'attributeBlocks', path, state);
      expectOptionalBoolean(node, 'isInline', path, state);
      expectOptionalBoolean(node, 'selfClosing', path, state);
      addNode(node, 'block', path, children, state);
      break;
    case 'InterpolatedTag':
      expectTagName(node, 'expr', path, state);
      validateAttributes(node, 'attrs', path, state);
      expectOptionalArray(node, 'attributeBlocks', path, state);
      expectOptionalBoolean(node, 'isInline', path, state);
      expectOptionalBoolean(node, 'selfClosing', path, state);
      addNode(node, 'block', path, children, state);
      break;
    case 'BlockComment':
      expectOptionalStringOrNull(node, 'val', path, state);
      expectOptionalBoolean(node, 'buffer', path, state);
      addNode(node, 'block', path, children, state);
      break;
    case 'Comment':
      expectOptionalStringOrNull(node, 'val', path, state);
      expectOptionalBoolean(node, 'buffer', path, state);
      break;
    case 'Include':
      addTypedNode(node, 'block', 'Block', path, children, state);
      addTypedNode(node, 'file', 'FileReference', path, children, state);
      break;
    case 'Extends':
      addTypedNode(node, 'file', 'FileReference', path, children, state);
      break;
    case 'RawInclude':
      addNodeArray(node, 'filters', path, children, state, 'IncludeFilter');
      addTypedNode(node, 'file', 'FileReference', path, children, state);
      break;
    case 'IncludeFilter':
      expectString(node, 'name', path, state);
      validateAttributes(node, 'attrs', path, state);
      break;
    case 'ReferenceLink':
    case 'ReferenceImage':
      expectString(node, 'name', path, state);
      validateAttributes(node, 'attrs', path, state);
      addTypedNode(node, 'block', 'Block', path, children, state);
      break;
    case 'FootnoteRef':
      expectString(node, 'name', path, state);
      addOptionalNode(node, 'block', path, children, state);
      break;
    case 'Footnotes':
      validateFootnoteDefinitions(node, path, children, state);
      break;
    case 'References':
      validateReferenceDefinitions(node, path, state);
      break;
    case 'Given':
      expectString(node, 'name', path, state);
      addTypedNode(node, 'block', 'Block', path, children, state);
      break;
    case 'Text':
      expectString(node, 'val', path, state);
      expectOptionalBoolean(node, 'isFootnoteSeparator', path, state);
      break;
    case 'Variable':
      expectString(node, 'name', path, state);
      break;
    case 'FileReference': {
      expectString(node, 'path', path, state);
      const dependency = readAttachment(node, 'ast', state);
      if (dependency != null) {
        if (
          !isNode(dependency) ||
          readEdge(dependency, 'type', state) !== 'Block'
        ) {
          const location = isNode(dependency)
            ? errorLocation(dependency, state)
            : {};
          if (!location.filename) {
            try {
              const target = readEdge(node, 'fullPath', state);
              if (typeof target === 'string' && target)
                location.filename = target;
            } catch {
              // An unavailable location cannot replace the root shape error.
            }
          }
          const located =
            Boolean(location.filename) ||
            Number.isSafeInteger(location.line) ||
            Number.isSafeInteger(location.column);
          const failure = invalidField(
            state,
            node,
            'ast',
            path,
            'a Block node',
            located ? location : undefined,
          );
          if (located) failure[locatedDependency] = true;
          throw failure;
        }
        if (state.validateDependencyASTs) {
          children.push({
            node: dependency,
            type: 'Block',
            path: path + '.ast',
            dependencyFile: node,
          });
        } else state.deferredRoots?.push(dependency);
      }
      break;
    }
    case 'MixinBlock':
    case 'Toc':
    case 'YieldBlock':
      break;
  }
  return children;
}

function captureSourceRegistry(node, state) {
  if (!state.sourceRegistries) return;
  // The absence of either edge is also an accepted value. A subsequent
  // getter can install it before ownership copying begins.
  const registry = readEdge(node, retainedSources, state);
  if (!isNode(registry)) return;
  // This map may already supply another registry's origins. Let the field
  // cache decide whether its own table has been read.
  state.sourceRegistries.add(registry);
  // Only an own table registers origins. An inherited provider is metadata.
  const origins = readEdge(registry, generatedOrigins, state, {own: true});
  if (isNode(origins)) state.sourceRegistries.add(origins);
}

// Preflight records the actual inherited or accessor-backed edges it follows.
// A transaction can then copy those objects with their metadata aliases while
// ordinary data descriptors and unrelated application getters stay intact.
function readEdge(record, key, state, options) {
  return cloneGraph.readField(
    record,
    key,
    state.fields,
    options || state.fieldOptions,
  );
}

// A validated list is an attachment even when it has no members. Expose its
// incoming field alongside single-child fields to phases projecting aliases.
function readAttachment(record, field, state) {
  const value = readEdge(record, field, state);
  if (value != null) state.objectCollector?.attachment?.(record, field);
  return value;
}

function addNode(node, field, path, children, state, expectedType) {
  const child = readAttachment(node, field, state);
  if (!isNode(child))
    throw invalidField(state, node, field, path, 'a node object');
  if (expectedType && readEdge(child, 'type', state) !== expectedType) {
    throw invalidField(state, node, field, path, 'a ' + expectedType + ' node');
  }
  children.push({
    node: child,
    type: expectedType,
    field,
    path: path + '.' + field,
  });
}

function addTypedNode(node, field, type, path, children, state) {
  addNode(node, field, path, children, state, type);
}

function addOptionalNode(node, field, path, children, state) {
  if (readEdge(node, field, state) != null)
    addNode(node, field, path, children, state);
}

function addNodeArray(node, field, path, children, state, expectedType) {
  const values = expectArray(node, field, path, state);
  for (
    let index = 0, length = readEdge(values, 'length', state);
    index < length;
    index++
  ) {
    const child = readEdge(values, String(index), state);
    if (
      !isNode(child) ||
      (expectedType && readEdge(child, 'type', state) !== expectedType)
    ) {
      throw validationError(
        state,
        'shape',
        path + '.' + field + '[' + index + ']',
        expectedType
          ? 'expected a ' + expectedType + ' node'
          : 'expected a node object',
        child,
        node,
      );
    }
    children.push({
      node: child,
      type: expectedType,
      field,
      index,
      path: path + '.' + field + '[' + index + ']',
    });
  }
}

function validateAttributes(node, field, path, state) {
  const attrs = expectArray(node, field, path, state);
  for (
    let index = 0, length = readEdge(attrs, 'length', state);
    index < length;
    index++
  ) {
    const attr = readEdge(attrs, String(index), state);
    const attrPath = path + '.' + field + '[' + index + ']';
    validateRecord(
      attr,
      attrPath,
      'an attribute object',
      state,
      node,
      'Attribute',
      field,
      index,
    );
    validateLocation(attr, attrPath, state);
    if (typeof readEdge(attr, 'name', state) !== 'string') {
      throw validationError(
        state,
        'shape',
        attrPath + '.name',
        'expected a string',
        attr,
      );
    }
    const val = readEdge(attr, 'val', state);
    if (typeof val !== 'string' && val !== true) {
      throw validationError(
        state,
        'shape',
        attrPath + '.val',
        'expected a string or true',
        attr,
      );
    }
  }
}

function validateOptionalAttributes(node, field, path, state) {
  if (readEdge(node, field, state) !== undefined)
    validateAttributes(node, field, path, state);
}

function validateMixinArguments(node, call, path, state) {
  const args = expectArray(node, 'args', path, state);
  for (
    let index = 0, length = readEdge(args, 'length', state);
    index < length;
    index++
  ) {
    const argument = readEdge(args, String(index), state);
    const argumentPath = path + '.args[' + index + ']';
    if (call) {
      if (typeof argument !== 'string') {
        throw validationError(
          state,
          'shape',
          argumentPath,
          'expected a string mixin argument',
          argument,
        );
      }
      continue;
    }

    validateRecord(
      argument,
      argumentPath,
      'a mixin parameter object',
      state,
      node,
      'MixinParameter',
    );
    if (typeof readEdge(argument, 'name', state) !== 'string') {
      throw validationError(
        state,
        'shape',
        argumentPath + '.name',
        'expected a string',
        argument,
      );
    }
    const fallback = readEdge(argument, 'default', state);
    if (fallback !== undefined && typeof fallback !== 'string') {
      throw validationError(
        state,
        'shape',
        argumentPath + '.default',
        'expected a string',
        argument,
      );
    }
  }
}

function validateFootnoteDefinitions(node, path, children, state) {
  const definitions = expectArray(node, 'definitions', path, state);
  for (
    let index = 0, length = readEdge(definitions, 'length', state);
    index < length;
    index++
  ) {
    const definition = readEdge(definitions, String(index), state);
    const definitionPath = path + '.definitions[' + index + ']';
    validateRecord(
      definition,
      definitionPath,
      'a footnote definition object',
      state,
      node,
      'FootnoteDefinition',
    );
    if (state.structureObserver)
      state.structureObserver.definition(definition, definitionPath);
    validateLocation(definition, definitionPath, state);
    if (typeof readEdge(definition, 'name', state) !== 'string') {
      throw validationError(
        state,
        'shape',
        definitionPath + '.name',
        'expected a string',
        definition,
      );
    }
    const body = readAttachment(definition, 'block', state);
    if (!isNode(body) || readEdge(body, 'type', state) !== 'Block') {
      throw validationError(
        state,
        'shape',
        definitionPath + '.block',
        'expected a Block node',
        body,
        definition,
      );
    }
    children.push({
      node: body,
      type: 'Block',
      path: definitionPath + '.block',
      definition,
      definitionOccurrence: state.record,
    });
  }
}

function validateReferenceDefinitions(node, path, state) {
  const definitions = expectArray(node, 'definitions', path, state);
  for (
    let index = 0, length = readEdge(definitions, 'length', state);
    index < length;
    index++
  ) {
    const definition = readEdge(definitions, String(index), state);
    const definitionPath = path + '.definitions[' + index + ']';
    validateRecord(
      definition,
      definitionPath,
      'a reference definition object',
      state,
      node,
      'ReferenceDefinition',
    );
    validateLocation(definition, definitionPath, state);
    if (typeof readEdge(definition, 'name', state) !== 'string') {
      throw validationError(
        state,
        'shape',
        definitionPath + '.name',
        'expected a string',
        definition,
      );
    }
    if (typeof readEdge(definition, 'url', state) !== 'string') {
      throw validationError(
        state,
        'shape',
        definitionPath + '.url',
        'expected a string',
        definition,
      );
    }
    const fallback = readEdge(definition, 'defaultText', state);
    if (fallback != null && typeof fallback !== 'string') {
      throw validationError(
        state,
        'shape',
        definitionPath + '.defaultText',
        'expected a string or null',
        definition,
      );
    }
  }
}

function validateRecord(
  record,
  path,
  expected,
  state,
  locationNode,
  role,
  field,
  index,
) {
  state.record = {node: record, role, parent: state.entry, path, field, index};
  if (!isNode(record)) {
    throw validationError(
      state,
      'shape',
      path,
      'expected ' + expected,
      record,
      locationNode,
    );
  }
  if (state.forbiddenNodes && state.forbiddenNodes.has(record)) {
    throw validationError(
      state,
      'ownership',
      path,
      'record is already owned by the surrounding AST',
      record,
    );
  }
  if (
    !state.allowAliases &&
    (state.active.has(record) ||
      state.completed.has(record) ||
      state.recordObjects.has(record))
  ) {
    throw validationError(
      state,
      'alias',
      path,
      'record object is shared by more than one AST position',
      record,
    );
  }
  if (state.objectCollector) {
    state.objectCollector.occurrence?.(state.record, role);
    state.objectCollector.add(record, role, locationNode);
  }
  state.recordObjects.add(record);
}

function validateLocation(record, path, state) {
  const occurrence = currentOccurrence(record, state);
  const filename = readCoordinate(record, 'filename', state, occurrence);
  if (filename !== undefined && typeof filename !== 'string') {
    throw validationError(
      state,
      'shape',
      path + '.filename',
      'expected a string',
      record,
    );
  }
  for (const field of ['line', 'column']) {
    const value = readCoordinate(record, field, state, occurrence);
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw validationError(
        state,
        'shape',
        path + '.' + field,
        'expected a non-negative integer',
        record,
      );
    }
  }
}

function expectArray(node, field, path, state) {
  const value = readAttachment(node, field, state);
  if (!Array.isArray(value)) {
    throw invalidField(state, node, field, path, 'an array');
  }
  return value;
}

function expectOptionalArray(node, field, path, state) {
  if (readEdge(node, field, state) === undefined) return;
  const values = expectArray(node, field, path, state);
  if (state.cloneFields)
    for (
      let index = 0, length = readEdge(values, 'length', state);
      index < length;
      index++
    )
      readEdge(values, String(index), state);
}

function expectString(node, field, path, state) {
  const value = readEdge(node, field, state);
  if (typeof value !== 'string') {
    throw invalidField(state, node, field, path, 'a string');
  }
  return value;
}

function expectTagName(node, field, path, state) {
  const value = expectString(node, field, path, state);
  if (!tagNamePattern.test(value)) {
    throw invalidField(
      state,
      node,
      field,
      path,
      'a tag name beginning with an ASCII letter',
    );
  }
}

function expectOptionalBoolean(node, field, path, state) {
  const value = readEdge(node, field, state);
  if (value !== undefined && typeof value !== 'boolean') {
    throw invalidField(state, node, field, path, 'a boolean');
  }
}

function expectOptionalStringOrNull(node, field, path, state) {
  const value = readEdge(node, field, state);
  if (value != null && typeof value !== 'string') {
    throw invalidField(state, node, field, path, 'a string or null');
  }
}

function invalidField(state, node, field, path, expected, location) {
  const type = state ? state.nodeType : node.type;
  const failure = new ASTValidationError(
    'shape',
    path + '.' + field,
    'expected ' + expected + ' on ' + type,
    node,
    location || errorLocation(node, state, state?.entry),
  );
  // An object may also occur as an attribute or another schema record.
  // Preserve the node-field rule that failed, rather than infer it from the
  // object's discriminator or another occurrence's previously accepted role.
  failure.nodeType = type;
  failure.field = field;
  return failure;
}

function errorLocation(
  node,
  state,
  occurrence = currentOccurrence(node, state),
) {
  if (!isNode(node) || !state) return node;
  const location = {};
  for (const field of ['filename', 'line', 'column']) {
    try {
      location[field] = readCoordinate(node, field, state, occurrence);
    } catch {
      // Diagnostic-only providers cannot replace the schema failure.
    }
  }
  return location;
}

function validationError(state, kind, path, message, node, owner) {
  return new ASTValidationError(
    kind,
    path,
    message,
    node,
    errorLocation(isNode(owner) ? owner : node, state),
  );
}

class ASTValidationError extends Error {
  #detail;
  constructor(kind, path, detail, node, location) {
    super(detail);
    this.#detail = detail;
    this.name = 'ASTValidationError';
    this.code = 'INVALID_AST';
    this.kind = kind;
    this.path = path;
    this.node = node;
    this.inheritLocation(location);
  }

  inheritLocation(location) {
    if (
      isNode(location) &&
      (!this.filename || this.filename === location.filename)
    ) {
      if (!this.filename && typeof location.filename === 'string')
        this.filename = location.filename;
      for (const key of ['line', 'column']) {
        if (
          this[key] === undefined &&
          Number.isSafeInteger(location[key]) &&
          location[key] >= 0
        )
          this[key] = location[key];
      }
    }
    const sourceLocation = formatSourceLocation(this);
    const where = sourceLocation
      ? sourceLocation + ' (' + this.path + ')'
      : this.path;
    this.message = 'Invalid AST at ' + where + ': ' + this.#detail;
  }
}

function invalidAST(kind, path, message, node, locationNode) {
  return new ASTValidationError(
    kind,
    path,
    message,
    node,
    isNode(locationNode) ? locationNode : node,
  );
}

function formatSourceLocation(node) {
  if (!isNode(node)) return '';
  const filename = typeof node.filename === 'string' ? node.filename : '';
  const line =
    Number.isSafeInteger(node.line) && node.line >= 0 ? node.line : '';
  const column =
    Number.isSafeInteger(node.column) && node.column >= 0 ? node.column : '';
  if (!filename && line === '' && column === '') return '';
  if (filename) {
    return (
      filename +
      (line === '' ? '' : ':' + line + (column === '' ? '' : ':' + column))
    );
  }
  if (line !== '') {
    return 'line ' + line + (column === '' ? '' : ', column ' + column);
  }
  return 'column ' + column;
}
