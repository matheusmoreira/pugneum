const AST_SCHEMA_VERSION = 1;
const activeParentSeeds = new WeakMap();
const collectValidatedObjects = Symbol('collectValidatedObjects');
const validateDependencyASTs = Symbol('validateDependencyASTs');
const locatedDependency = Symbol('located dependency root');
// The parser permits 256 nested expressions. Each nested element contributes
// a semantic node plus its Block container, so its deepest valid tree has 512
// structural edges.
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
walkAST.validated = walkValidated;
walkAST.AST_SCHEMA_VERSION = AST_SCHEMA_VERSION;
walkAST.MAX_AST_DEPTH = MAX_AST_DEPTH;

/**
 * Depth-first traversal of a pugneum AST with before/after hooks.
 *
 * Used internally by the loader, linker, and filterer, and published as a
 * reusable utility. The AST is mutated in place.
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
  assertRootNode(ast);
  options = normalizeOptions(options);
  const context = createWalkContext(options, before, after);
  context.ownedObjects = new WeakSet();
  validateAST(ast, {
    allowAliases: false,
    [collectValidatedObjects]: context.ownedObjects,
    compilationContext: options.compilationContext,
    locate: options.locate,
    maxDepth: context.maxDepth,
    [validateDependencyASTs]: context.includeDependencies,
  });
  return traverse(ast, context);
}

// Internal linker passes own a tree already checked at the stage boundary.
// Keep this separate so caller-supplied walk options cannot skip validation.
function walkValidated(ast, before, after, options = {}) {
  return traverse(ast, createWalkContext(options, before, after));
}

function traverse(ast, context) {
  const parents = context.callerParents;
  if (!parents) return walkNode(ast, context, rootAttachment(ast, context));

  const suspendedParents = parents.slice();
  const suspendedSeed = activeParentSeeds.get(parents);
  setParents(parents, context.parentSeed);
  activeParentSeeds.set(parents, context.parentSeed);
  try {
    return walkNode(ast, context, rootAttachment(ast, context));
  } finally {
    setParents(parents, suspendedParents);
    if (suspendedSeed) activeParentSeeds.set(parents, suspendedSeed);
    else activeParentSeeds.delete(parents);
  }
}

function setParents(target, values) {
  target.length = 0;
  for (const value of values) target.push(value);
}

function walkNode(ast, context, attachment) {
  if (context.stopped) return ast;
  const {parents, before, after} = context;
  const currentDepth = parents.length - context.parentSeedLength;
  // Expansion can nest previously separate fragments.
  if (currentDepth > context.maxDepth)
    throw invalidAST(
      'depth',
      '$',
      'structural depth exceeds maximum of ' + context.maxDepth,
      ast,
    );
  if (before) {
    const hook = invokeHook(before, ast, attachment, context, currentDepth);
    if (hook.applied) return hook.value;
    if (context.stopped || hook.result === false) return ast;
  }

  if (context.callerParents) parents.unshift(ast);
  else parents.push(ast);
  addAncestor(context, ast);

  try {
    switch (ast.type) {
      case 'NamedBlock':
      case 'Block':
        assertField(ast, 'nodes', Array.isArray(ast.nodes), 'an array');
        commitAttachment(
          ast,
          'nodes',
          walkAndMergeNodes(ast.nodes, context, null),
        );
        break;
      case 'Filter':
        walkOptionalChild(ast, 'block', 'Block', context);
        break;
      case 'Mixin':
        if (ast.call) {
          walkOptionalChild(ast, 'block', null, context);
        } else {
          walkRequiredChild(ast, 'block', null, context);
        }
        break;
      case 'Tag':
      case 'InterpolatedTag':
      case 'BlockComment':
        walkRequiredChild(ast, 'block', null, context);
        break;
      case 'Include':
        walkRequiredChild(ast, 'block', 'Block', context);
        walkRequiredChild(ast, 'file', 'FileReference', context);
        break;
      case 'Extends':
        walkRequiredChild(ast, 'file', 'FileReference', context);
        break;
      case 'RawInclude':
        assertField(ast, 'filters', Array.isArray(ast.filters), 'an array');
        commitAttachment(
          ast,
          'filters',
          walkAndMergeNodes(ast.filters, context, 'IncludeFilter'),
        );
        walkRequiredChild(ast, 'file', 'FileReference', context);
        break;
      case 'ReferenceLink':
      case 'ReferenceImage':
        walkRequiredChild(ast, 'block', 'Block', context);
        break;
      case 'FootnoteRef':
        walkOptionalChild(ast, 'block', null, context);
        break;
      case 'Footnotes':
        assertField(
          ast,
          'definitions',
          Array.isArray(ast.definitions),
          'an array',
        );
        for (const definition of ast.definitions) {
          if (context.stopped) break;
          walkRequiredChild(definition, 'block', 'Block', context);
        }
        break;
      case 'Given':
        walkRequiredChild(ast, 'block', 'Block', context);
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
          walkOptionalChild(ast, 'ast', 'Block', context);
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
    removeAncestor(context, ast);
    if (context.callerParents) parents.shift();
    else parents.pop();
  }

  if (after && !context.stopped) {
    const hook = invokeHook(after, ast, attachment, context, currentDepth);
    if (hook.applied) return hook.value;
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

function invokeHook(hook, ast, attachment, context, currentDepth) {
  let active = true;
  let request = null;

  function requestReplacement(kind, replacement) {
    if (!active) {
      throw new Error('replacement controller is no longer active');
    }
    if (request) {
      throw new Error('a hook may request only one replacement');
    }
    if (isSelfReplacement(ast, replacement, attachment.arrayAllowed)) {
      request = {kind: 'self', value: ast};
      return;
    }
    validateReplacement(ast, replacement, attachment, context, currentDepth);
    request = {kind, value: replacement};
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

  let result;
  try {
    result = hook(ast, replace, context.control);
  } finally {
    active = false;
  }
  if (!request || request.kind === 'self') return {applied: false, result};
  let {value} = request;
  if (request.kind === 'revisit') {
    if (context.stopped) {
      throw new Error(
        'replace.revisit() cannot be combined with control.stop()',
      );
    }
    value = Array.isArray(value)
      ? walkAndMergeNodes(value, context, attachment.expectedType)
      : walkNode(value, context, attachment);
  }
  return {applied: true, value};
}

function validateReplacement(
  ast,
  replacement,
  attachment,
  context,
  currentDepth,
) {
  const isArray = Array.isArray(replacement);
  if (isArray && !attachment.arrayAllowed) {
    throw new TypeError(
      'replacement arrays require a Block or NamedBlock node list, or the IncludeFilter list of a RawInclude',
    );
  }
  const owned = context.ownedObjects;
  const outgoing = owned && new Set();
  const incoming = owned && new Set();
  const options = {
    allowAliases: false,
    maxDepth: context.maxDepth - currentDepth,
    [validateDependencyASTs]: context.includeDependencies,
  };
  // Public hooks can transfer objects from the subtree they replace, but
  // cannot take nodes or records that still belong to the surrounding tree.
  if (owned)
    validateAST(ast, {...options, [collectValidatedObjects]: outgoing});
  validateAST(replacement, {
    ...options,
    allowRootArray: isArray,
    [collectValidatedObjects]: incoming,
    forbiddenNodes: {
      has(value) {
        return (
          context.ancestors.has(value) ||
          (owned?.has(value) && !outgoing.has(value))
        );
      },
    },
  });
  if (attachment.expectedType !== null) {
    const roots = isArray ? replacement : [replacement];
    for (let index = 0; index < roots.length; index++) {
      if (roots[index].type !== attachment.expectedType) {
        throw invalidAST(
          'shape',
          isArray ? '$[' + index + ']' : '$',
          'expected a ' + attachment.expectedType + ' node at this position',
          roots[index],
        );
      }
    }
  }
  if (owned) {
    for (const value of outgoing) owned.delete(value);
    for (const value of incoming) owned.add(value);
  }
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

function walkAndMergeNodes(nodes, context, expectedType) {
  const attachment = {arrayAllowed: true, expectedType};
  let merged;
  let index = 0;
  for (; index < nodes.length && !context.stopped; index++) {
    const node = nodes[index];
    const result = walkNode(node, context, attachment);
    if (!merged && result === node) continue;
    merged ??= nodes.slice(0, index);
    if (Array.isArray(result)) {
      for (const replacement of result) merged.push(replacement);
    } else merged.push(result);
  }
  if (!merged) return nodes;
  for (; index < nodes.length; index++) merged.push(nodes[index]);
  return merged;
}

function walkRequiredChild(parent, field, expectedType, context) {
  const child = parent[field];
  assertField(
    parent,
    field,
    isNode(child) && (expectedType === null || child.type === expectedType),
    expectedType === null ? 'a node object' : 'a ' + expectedType + ' node',
  );
  commitAttachment(
    parent,
    field,
    walkNode(child, context, {arrayAllowed: false, expectedType}),
  );
}

function commitAttachment(parent, field, value) {
  if (parent[field] === value) return;
  if (!Reflect.set(parent, field, value) || parent[field] !== value) {
    throw invalidAST(
      'attachment',
      '$.' + field,
      'cannot commit changed ' + field + ' attachment',
      parent,
    );
  }
}

function walkOptionalChild(parent, field, expectedType, context) {
  if (parent[field] == null) return;
  walkRequiredChild(parent, field, expectedType, context);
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
  if (options.aliasMode !== undefined || options.clone !== undefined)
    throw new TypeError(
      'Walk a fresh tree with one node per position. clone and aliasMode are no longer supported.',
    );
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

function createWalkContext(options, before, after) {
  // Mutable parent stacks expose nearest-first ancestry. Private stacks
  // use push/pop. Reentrant walks start with the same seed as the outer walk.
  const parents = options.parents;
  const callerParents =
    parents && Object.isExtensible(parents) ? parents : null;
  const parentSeed = (activeParentSeeds.get(parents) || parents || []).slice();
  const context = {
    before,
    after,
    includeDependencies: options.includeDependencies === true,
    maxDepth: options.maxDepth ?? MAX_AST_DEPTH,
    callerParents,
    parents: callerParents || parentSeed.reverse(),
    parentSeed,
    parentSeedLength: parentSeed.length,
    stopped: false,
    ancestors: new Map(),
  };
  for (const parent of parentSeed)
    if (isNode(parent)) addAncestor(context, parent);
  context.control = createTraversalControl(context);
  return context;
}

function rootAttachment(ast, context) {
  const parents = context.parents;
  const parent = context.callerParents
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

function assertRootNode(ast) {
  if (!isNode(ast) || typeof ast.type !== 'string') {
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
// call stack. Replacements use the same validator.
// Structural aliases are accepted by default. Cycles are always invalid.
// Callers that require single-owner tree data can set allowAliases to false.
function validateAST(ast, options) {
  options = options || {};
  const allowRootArray = options.allowRootArray === true;
  const allowAliases = options.allowAliases !== false;
  const allowedTypes = options.allowedTypes;
  const compilationContext = options.compilationContext;
  const locate = options.locate;
  const objectCollector = options[collectValidatedObjects];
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
  const validationState = {
    active,
    allowAliases,
    objectCollector,
    completed,
    forbiddenNodes,
    validateDependencyASTs: options[validateDependencyASTs] !== false,
    recordObjects,
  };
  const stack = [];
  for (let index = roots.length - 1; index >= 0; index--) {
    stack.push({
      depth: 0,
      node: roots[index],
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
        const coordinates = !locate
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
      const type = entry.type ?? node.type;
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
            const path = frame.dependencyFile.fullPath;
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
    throw failure;
  }
  return ast;
}
function currentOccurrence(node, state) {
  if (state?.record?.node === node) return state?.record;
  if (state?.entry?.node === node) return state?.entry;
}

function readCoordinate(node, field, state, occurrence) {
  if (!occurrence) return node[field];
  // Reuse coordinates when reporting an error on this occurrence.
  const coordinates = (occurrence.coordinates ??= {});
  if (!Object.hasOwn(coordinates, field)) {
    coordinates[field] = node[field];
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
    const value = node[field];
    if (Array.isArray(value)) work += value.length;
  }
  return work;
}

function validateNodeShape(node, type, path, state) {
  state.nodeType = type;
  const children = [];
  validateLocation(node, path, state);
  switch (type) {
    case 'Block':
      expectOptionalBoolean(node, 'isFootnoteBody', path, state);
      addNodeArray(node, 'nodes', path, children, state);
      break;
    case 'NamedBlock':
      expectString(node, 'name', path, state);
      if (!['replace', 'append', 'prepend'].includes(node.mode)) {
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
      if (node.block != null)
        addTypedNode(node, 'block', 'Block', path, children, state);
      break;
    case 'Mixin': {
      expectString(node, 'name', path, state);
      const call = node.call;
      if (typeof call !== 'boolean') {
        throw invalidField(state, node, 'call', path, 'a boolean');
      }
      validateMixinArguments(node, call, path, state);
      if (node.block == null) {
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
    case 'InterpolatedTag':
      expectTagName(node, type === 'Tag' ? 'name' : 'expr', path, state);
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
      const dependency = node.ast;
      if (dependency != null) {
        if (!isNode(dependency) || dependency.type !== 'Block') {
          const location = isNode(dependency)
            ? errorLocation(dependency, state)
            : {};
          if (!location.filename) {
            try {
              const target = node.fullPath;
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
        }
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

function addNode(node, field, path, children, state, expectedType) {
  const child = node[field];
  if (!isNode(child))
    throw invalidField(state, node, field, path, 'a node object');
  if (expectedType && child.type !== expectedType) {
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
  if (node[field] != null) addNode(node, field, path, children, state);
}

function addNodeArray(node, field, path, children, state, expectedType) {
  const values = expectArray(node, field, path, state);
  for (let index = 0, length = values.length; index < length; index++) {
    const child = values[index];
    if (!isNode(child) || (expectedType && child.type !== expectedType)) {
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

function expectRecordString(record, field, path, state) {
  if (typeof record[field] !== 'string')
    throw validationError(
      state,
      'shape',
      path + '.' + field,
      'expected a string',
      record,
    );
}

function validateAttributes(node, field, path, state) {
  const attrs = expectArray(node, field, path, state);
  for (let index = 0, length = attrs.length; index < length; index++) {
    const attr = attrs[index];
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
    expectRecordString(attr, 'name', attrPath, state);
    const val = attr.val;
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
  if (node[field] !== undefined) validateAttributes(node, field, path, state);
}

function validateMixinArguments(node, call, path, state) {
  const args = expectArray(node, 'args', path, state);
  for (let index = 0, length = args.length; index < length; index++) {
    const argument = args[index];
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
    expectRecordString(argument, 'name', argumentPath, state);
    const fallback = argument.default;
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
  for (let index = 0, length = definitions.length; index < length; index++) {
    const definition = definitions[index];
    const definitionPath = path + '.definitions[' + index + ']';
    validateRecord(
      definition,
      definitionPath,
      'a footnote definition object',
      state,
      node,
      'FootnoteDefinition',
    );
    validateLocation(definition, definitionPath, state);
    expectRecordString(definition, 'name', definitionPath, state);
    const body = definition.block;
    if (!isNode(body) || body.type !== 'Block') {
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
  for (let index = 0, length = definitions.length; index < length; index++) {
    const definition = definitions[index];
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
    expectRecordString(definition, 'name', definitionPath, state);
    expectRecordString(definition, 'url', definitionPath, state);
    const fallback = definition.defaultText;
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
  const value = node[field];
  if (!Array.isArray(value)) {
    throw invalidField(state, node, field, path, 'an array');
  }
  return value;
}

function expectOptionalArray(node, field, path, state) {
  if (node[field] === undefined) return;
  expectArray(node, field, path, state);
}

function expectString(node, field, path, state) {
  const value = node[field];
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
  const value = node[field];
  if (value !== undefined && typeof value !== 'boolean') {
    throw invalidField(state, node, field, path, 'a boolean');
  }
}

function expectOptionalStringOrNull(node, field, path, state) {
  const value = node[field];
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
