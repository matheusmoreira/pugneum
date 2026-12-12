const walk = require('pugneum-walker');
const {remappedScalarBody} = require('pugneum-error/source-registry');
const cloneGraph = require('pugneum-walker/clone-graph');
const filterFields = require('pugneum-walker/filter-fields');
const diagnostics = require('./diagnostics');
const nodes = require('./nodes');

const DEFAULT_MAX_DEPTH = 256;
const retainedSources = Symbol.for('pugneum.sourceRegistry');
const scalarBody = Symbol.for('pugneum.scalarBody');
const readLazySource = Symbol.for('pugneum.readLazySource');
const bodyAndAttributes = ['block', 'attrs'];
const mutableFields = new Map(
  Object.entries({
    Block: ['nodes'],
    NamedBlock: ['nodes'],
    Tag: bodyAndAttributes,
    InterpolatedTag: bodyAndAttributes,
    BlockComment: ['block'],
    Mixin: [...bodyAndAttributes, 'args'],
    ReferenceLink: [
      ...bodyAndAttributes,
      Symbol.for('pugneum.mixinEnvironment'),
    ],
    ReferenceImage: [
      ...bodyAndAttributes,
      Symbol.for('pugneum.mixinEnvironment'),
      Symbol.for('pugneum.referenceImageAltOmitted'),
    ],
    Filter: filterFields.Filter.input,
    RawInclude: filterFields.RawInclude.input,
    IncludeFilter: ['attrs'],
    FileReference: ['ast', 'raw', 'fullPath'],
    Include: ['block', 'file'],
    Extends: ['file'],
    Given: ['block'],
    FootnoteRef: ['block'],
    Footnotes: ['definitions'],
    References: ['definitions'],
    FootnoteDefinition: [
      'block',
      Symbol.for('pugneum.mixinCallStack'),
      Symbol.for('pugneum.mixinBindingScope'),
    ],
    Attribute: [
      'val',
      Symbol.for('pugneum.attributeInterpolationSource'),
      Symbol.for('pugneum.attributeInterpolationValue'),
      Symbol.for('pugneum.attributeInterpolationResolved'),
    ],
  }),
);

const recordRoles = new Set([
  'Attribute',
  'MixinParameter',
  'FootnoteDefinition',
  'ReferenceDefinition',
]);

function syntaxOwnership(roles, fields, shared) {
  const types = new WeakMap();
  const structuredFiles = new WeakSet();
  function remember(source, key, value) {
    if (!fields.has(source)) fields.set(source, new Map());
    fields.get(source).set(key, value);
  }
  function collect(record, role) {
    // Parameters alone have opaque location metadata. A second role with
    // validated coordinates needs a writable location on the owned copy.
    if (
      !types.has(record) ||
      types.get(record) === 'MixinParameter' ||
      !recordRoles.has(role)
    )
      types.set(record, role);
    if (role === 'Include' || role === 'Extends')
      structuredFiles.add(cloneGraph.readField(record, 'file', fields));
    const selected = mutableFields.get(role) || [];
    for (const key of selected) {
      if (fields.get(record)?.has(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      if (!descriptor && !(key in record)) continue;
      const value = cloneGraph.readField(record, key, fields);
      if (!descriptor?.writable || !descriptor.configurable)
        remember(record, key, value);
    }
    if (!recordRoles.has(role)) {
      const type = Object.getOwnPropertyDescriptor(record, 'type');
      if (!type || !Object.hasOwn(type, 'value'))
        remember(record, 'type', role);
    }
  }
  for (const [record, role] of roles) {
    if (typeof role === 'string') collect(record, role);
    else for (const item of role) collect(record, item);
  }
  return {
    types,
    fields,
    structuredFiles,
    shared,
    mixinIdentities: new WeakMap(),
    slotSites: new WeakMap(),
    slotLocations: new WeakMap(),
    dependencies: new WeakMap(),
  };
}

function assemble(ast, options) {
  const state = createState(options);
  const result = linkInner(ast, options, state, 0);
  // An extends chain returns the layout root, which can have a different
  // source carrier from the entry that supplied this stage's registry.
  if (
    state.ownership.registryCopies &&
    result[retainedSources] !== options.sources
  )
    Object.defineProperty(result, retainedSources, {
      configurable: true,
      writable: true,
      value: options.sources,
    });
  return result;
}

function validateRoot(ast, sources, fields) {
  if (
    ast === null ||
    typeof ast !== 'object' ||
    Array.isArray(ast) ||
    cloneGraph.readField(ast, 'type', fields) !== 'Block'
  ) {
    diagnostics.error(
      'INVALID_AST',
      'The top level element should always be a block',
      ast,
      sources,
    );
  }
  if (!Array.isArray(cloneGraph.readField(ast, 'nodes', fields))) {
    diagnostics.error(
      'INVALID_AST',
      'The top level block should always contain a nodes array',
      ast,
      sources,
    );
  }
}

// Inheritance bookkeeping is needed only while one tree is being assembled.
// Keep it off public AST nodes so the linked result remains a serializable tree
// instead of exposing a repeated ancestry graph through enumerable metadata.
function createState(options) {
  return {
    compilation: options.compilationContext,
    ownership: options[Symbol.for('pugneum.linkerOwnership')],
    declaredBlocks: new WeakMap(),
    slotSummaries: new WeakMap(),
    slotParents: new WeakMap(),
    extendedTrees: new WeakSet(),
    maxDepth:
      options.maxLinkDepth === undefined
        ? DEFAULT_MAX_DEPTH
        : options.maxLinkDepth,
  };
}

function linkDependency(file, options, state, depth) {
  const dependency = state.ownership.dependencies.get(file);
  return linkInner(dependency.ast, options, state, depth + 1, dependency.names);
}

function linkInner(ast, options, state, depth, inheritedNames) {
  const sources = diagnostics.sources(options);
  validateRoot(ast, sources, state.ownership.fields);
  // Each physical AST is copied at its ownership boundary. FileReference.ast
  // values stay deferred until their own linkInner call, so the same child AST
  // can safely be used at multiple include/extends sites without preserving an
  // alias between rendered occurrences.
  ast = cloneOwnedAst(
    ast,
    state,
    diagnostics.context(ast, sources, state.ownership.fields),
    inheritedNames,
  );
  let extendsNode = null;
  if (ast.nodes.length) {
    const hasExtends = ast.nodes[0].type === 'Extends';
    checkExtendPosition(ast, hasExtends, sources);
    if (hasExtends) {
      extendsNode = ast.nodes[0];
      assertLinkEdge(depth, state.maxDepth, extendsNode, sources);
      ast.nodes = ast.nodes.slice(1);
    }
  }
  ast = applyIncludes(ast, options, state, depth);
  if (extendsNode) {
    const declarations = [];
    const expectedBlocks = [];
    ast.nodes.forEach(function addNode(node) {
      if (node.type === 'NamedBlock') {
        expectedBlocks.push(node);
      } else if (node.type === 'Block') {
        node.nodes.forEach(addNode);
      } else if (node.type === 'Mixin' && node.call === false) {
        declarations.push(node);
      } else if (node.type === 'References') {
        declarations.push(node);
      } else {
        diagnostics.error(
          'UNEXPECTED_NODES_IN_EXTENDING_ROOT',
          'Only named blocks, mixins, and references can appear at the top level of an extending template',
          node,
          sources,
        );
      }
    });

    const parent = linkDependency(extendsNode.file, options, state, depth);
    extend(parent, expectedBlocks, sources, state);
    parent.nodes = declarations.concat(parent.nodes);
    invalidateSlotSummary(parent, state);
    state.declaredBlocks.set(parent, findDeclaredBlocks(parent, state));
    state.extendedTrees.add(parent);
    return parent;
  }
  state.declaredBlocks.set(ast, findDeclaredBlocks(ast, state));
  return ast;
}

function findDeclaredBlocks(ast, state) {
  const definitions = Object.create(null);
  const activeNames = new Set();
  function collect(summary) {
    if (!summary) return;
    const node = summary.block;
    const ownsName = node && !activeNames.has(node.name);
    if (ownsName) activeNames.add(node.name);
    if (ownsName && node.mode === 'replace') {
      definitions[node.name] = definitions[node.name] || [];
      definitions[node.name].push(node);
    }
    for (const child of summary.children) collect(child);
    if (ownsName) activeNames.delete(node.name);
  }
  collect(slotSummary(ast, state));
  return definitions;
}

// Retain only inheritance structure in each owned subtree's summary. Empty
// payloads stay proven empty across include/layout wrappers; single-child
// containers share their child's immutable summary. Invalidation follows owned
// parent links, so composition revisits only changed bodies and their ancestors.
function slotSummary(node, state) {
  if (state.slotSummaries.has(node)) return state.slotSummaries.get(node);
  const children = childSlotSummaries(inheritanceChildren(node), node, state);
  const summary =
    node.type === 'NamedBlock'
      ? {block: node, children}
      : children.length === 0
      ? null
      : children.length === 1
      ? children[0]
      : {children};
  state.slotSummaries.set(node, summary);
  return summary;
}

function childSlotSummaries(nodes, parent, state) {
  const children = [];
  for (const child of nodes) {
    state.slotParents.set(child, parent);
    const summary = slotSummary(child, state);
    if (summary) children.push(summary);
  }
  return children;
}

// Assembly has already resolved Include/Extends and validated syntax. Only
// these structural edges can contain slots; FileReference payloads and mixin
// scopes never belong to the current document's inheritance namespace.
function inheritanceChildren(node) {
  switch (node.type) {
    case 'Block':
    case 'NamedBlock':
      return node.nodes;
    case 'Tag':
    case 'InterpolatedTag':
    case 'BlockComment':
    case 'Filter':
    case 'ReferenceLink':
    case 'ReferenceImage':
    case 'Given':
      return node.block ? [node.block] : [];
    case 'Footnotes':
      return node.definitions.map((definition) => definition.block);
    default:
      return [];
  }
}

function invalidateSlotSummary(node, state) {
  while (node) {
    state.slotSummaries.delete(node);
    node = state.slotParents.get(node);
  }
}

// Merge the child template's effective inheritance overrides into the parent's
// slots. Only root contributions are operations: nested NamedBlocks in their
// bodies become live slot declarations at their own inserted occurrences.
function extend(parent, overrides, sources, state) {
  let parentBlocks = state.declaredBlocks.get(parent);
  overrides.forEach(function (node) {
    const parentBlockList = parentBlocks[node.name] || [];
    if (!parentBlockList.length) {
      diagnostics.error(
        'UNEXPECTED_BLOCK',
        'Unexpected block ' + node.name,
        node,
        sources,
      );
    }
    let topologyChanged = false;
    parentBlockList.forEach(function (parentBlock) {
      // Every effective slot owns its occurrence. Later filters and document
      // resolution mutate subtrees, so sharing node.nodes here would process
      // one occurrence and merely alias the already-resolved result elsewhere.
      const children = cloneAst(
        node.nodes,
        false,
        state.compilation,
        diagnostics.context(node, sources),
        'materializing inheritance block ' + node.name,
        state.ownership,
      );
      const previous = slotSummary(parentBlock, state).children;
      let summaries = childSlotSummaries(children, parentBlock, state);
      const changed =
        summaries.length > 0 ||
        (node.mode === 'replace' && previous.length > 0);
      switch (node.mode) {
        case 'append':
          parentBlock.nodes = parentBlock.nodes.concat(children);
          summaries = previous.concat(summaries);
          break;
        case 'prepend':
          parentBlock.nodes = children.concat(parentBlock.nodes);
          summaries = summaries.concat(previous);
          break;
        case 'replace':
          parentBlock.nodes = children;
          break;
        default:
          diagnostics.error(
            'UNKNOWN_BLOCK_MODE',
            "Unknown block mode '" + node.mode + "'",
            node,
            sources,
          );
      }
      if (changed) {
        topologyChanged = true;
        state.slotSummaries.set(parentBlock, {
          block: parentBlock,
          children: summaries,
        });
        invalidateSlotSummary(state.slotParents.get(parentBlock), state);
      }
    });
    // An earlier outer contribution can replace old inner slots or introduce
    // additional live occurrences. Later contributions target the current tree.
    if (topologyChanged) parentBlocks = findDeclaredBlocks(parent, state);
  });
}

function assertLinkEdge(depth, maxDepth, node, sources) {
  if (depth >= maxDepth) {
    diagnostics.error(
      'LINK_DEPTH_EXCEEDED',
      `Template inheritance/include chain exceeds maximum depth of ${maxDepth}`,
      node,
      sources,
    );
  }
}

function normalizeTextNewlines(value) {
  return value.replace(/\r\n|\r/g, '\n');
}

function applyIncludes(ast, options, state, depth) {
  // RawInclude is handled in `before` (its content is a leaf string, nothing
  // below it to descend into). Include is handled in `after` so the includer's
  // passed-in `node.block` is fully walked before being yielded into the linked
  // child subtree.
  return walk(
    ast,
    function before(node, replace) {
      if (node.type === 'RawInclude' && node.filters.length === 0) {
        replace.final(nodes.text(node, normalizeTextNewlines(node.file.str)));
      }
    },
    function after(node, replace) {
      if (node.type === 'Include') {
        assertLinkEdge(
          depth,
          state.maxDepth,
          node,
          diagnostics.sources(options),
        );
        // linkInner, not the public entry: the included subtree is linted as
        // part of the final assembled tree, not once per include depth.
        let childAST = linkDependency(node.file, options, state, depth);
        if (state.extendedTrees.has(childAST)) {
          childAST = removeBlocks(childAST, state);
        }
        replace.final(applyYield(childAST, node.block, node, options, state));
      }
    },
  );
}

function removeBlocks(ast, state) {
  return walk(ast, function (node, replace) {
    // Mixin declarations/calls own their NamedBlock slots. Only flatten the
    // inheritance wrappers of the included, already-extended document.
    if (node.type === 'Mixin') return false;
    if (node.type === 'NamedBlock') {
      invalidateSlotSummary(node, state);
      replace.revisit(nodes.block(node, node.nodes));
    }
  });
}

// A custom loader may keep decoded text in receiver-keyed state. Keep it lazy
// for binary filters and memoize a text read only on the owned attachment.
function ownedTextView(source, {get: readOriginal, enumerable}) {
  function read(file, undo) {
    const value = readOriginal.call(source);
    const previous = Object.getOwnPropertyDescriptor(file, 'str');
    undo?.push(() => {
      if (previous) Object.defineProperty(file, 'str', previous);
      else Reflect.deleteProperty(file, 'str');
    });
    Object.defineProperty(file, 'str', {
      configurable: true,
      enumerable,
      writable: true,
      value,
    });
    return value;
  }
  function get() {
    return read(this);
  }
  Object.defineProperty(get, readLazySource, {value: read});
  return {configurable: true, enumerable, get};
}

// Clone owned graph state through the shared native-aware copier. Dependency
// attachments stay deferred by structural identity, never metadata spelling.
function cloneAst(
  value,
  deferDependencies,
  compilation,
  location,
  detail,
  ownership,
  inheritedNames,
) {
  const {types: nodeTypes, fields, carrierNames} = ownership;
  const carriers = carrierNames && new WeakMap();
  let remap = Boolean(inheritedNames);
  const copies = new Map();
  const fixedCoordinates = new Set();
  const result = cloneGraph(value, {
    copies,
    sharedCopies: ownership.registryCopies,
    compilationContext: compilation,
    location,
    detail,
    extensible: (source) => nodeTypes.has(source),
    materialize: (source) => cloneGraph.materializedFields(source, fields),
    property(source, key, descriptor) {
      const role = nodeTypes.get(source);
      if (
        carriers &&
        role &&
        role !== 'MixinParameter' &&
        key === 'filename' &&
        Object.hasOwn(descriptor, 'value') &&
        !descriptor.writable
      ) {
        descriptor.writable = true;
        fixedCoordinates.add(copies.get(source));
      }
      // The surrounding physical tree cannot inspect an unmaterialized child's
      // providers. Its Include/Extends retrieves the child when the edge is followed.
      if (
        deferDependencies &&
        key === 'ast' &&
        ownership.structuredFiles.has(source)
      )
        descriptor.value = undefined;
      if (
        ownership.registryCopies &&
        key === retainedSources &&
        (role === 'Block' || role === 'Mixin')
      )
        descriptor.configurable = true;
      if (filterFields[role]?.destinations?.has(key))
        descriptor.configurable = true;
      if (carriers && role === 'Text' && key === scalarBody)
        descriptor.configurable = true;
      // Reading a loader text view memoizes it on this owned FileReference.
      if (key === 'str' && role === 'FileReference' && descriptor.get) {
        if (!descriptor.get[readLazySource])
          Object.assign(descriptor, ownedTextView(source, descriptor), {
            set: undefined,
          });
        descriptor.configurable = true;
      }
      return true;
    },
    reference: (source, key) =>
      deferDependencies &&
      key === 'ast' &&
      nodeTypes.get(source) === 'FileReference',
    copied(source, copy) {
      if (nodeTypes.has(source)) nodeTypes.set(copy, nodeTypes.get(source));
      if (ownership.shared.has(source)) ownership.shared.add(copy);
      if (
        carriers &&
        (nodeTypes.get(source) === 'Block' ||
          nodeTypes.get(source) === 'Mixin') &&
        retainedSources in source
      ) {
        const carrier = cloneGraph.readField(source, retainedSources, fields);
        if (carrier && ownership.registryCopies.has(carrier)) {
          const names = carrierNames.get(carrier);
          carriers.set(copy, names);
          if (names) remap = true;
        }
      }
      if (deferDependencies && ownership.structuredFiles.has(source))
        ownership.dependencies.set(copy, {
          ast: cloneGraph.readField(source, 'ast', fields),
        });
      if (
        nodeTypes.get(source) === 'FileReference' &&
        !Object.hasOwn(source, 'str')
      ) {
        for (
          let proto = Object.getPrototypeOf(source);
          proto;
          proto = Object.getPrototypeOf(proto)
        ) {
          const descriptor = Object.getOwnPropertyDescriptor(proto, 'str');
          if (!descriptor) continue;
          if (descriptor.get && !descriptor.get[readLazySource])
            Object.defineProperty(
              copy,
              'str',
              ownedTextView(source, descriptor),
            );
          break;
        }
      }
    },
  });
  if (remap) {
    // The same source record can be a declaration in one include and an
    // attribute in another. Only a validated carrier edge changes sources.
    const shared = new Map();
    const children = new WeakMap();
    const roots = [];
    function sourceFor(entry, inherited) {
      return (entry.type === 'Block' || entry.type === 'Mixin') &&
        carriers.has(entry.node)
        ? carriers.get(entry.node)
        : inherited;
    }
    walk.validate(result, {
      allowRootArray: Array.isArray(result),
      compilationContext: compilation,
      locate: () => location,
      [Symbol.for('pugneum.collectValidatedObjects')]: {
        occurrence(entry, role) {
          if (role === 'MixinParameter') return;
          const record = entry.node;
          const names = sourceFor(
            entry,
            entry.parent ? entry.parent.names : inheritedNames,
          );
          entry.names = names;
          // A call's named contributions and a declaration's slot defaults
          // can be selected separately from ordinary content. The same
          // applies to the conditional body of a supplied slot.
          const parentScope = entry.parent?.scope;
          entry.scope =
            entry.type === 'Mixin' ||
            (parentScope &&
              (entry.type === 'NamedBlock' || entry.type === 'Given'))
              ? entry
              : parentScope;
          if (entry.scope === entry) entry.outer = parentScope;
          if (
            !deferDependencies &&
            (entry.parent?.shared || ownership.shared.has(record))
          ) {
            entry.shared = true;
            if (entry.parent?.shared) {
              if (!entry.parent.children) {
                entry.parent.children = [];
                children.set(entry.parent.node, entry.parent.children);
              }
              entry.parent.children.push(entry);
            } else roots.push(entry);
          } else if (names?.has(record.filename)) {
            record.filename = names.get(record.filename);
          }
          if (!names) return;
          const dependency = ownership.dependencies.get(record);
          if (dependency) dependency.names = names;
          if (role === 'Text') {
            const body = remappedScalarBody(record, names);
            if (body) Object.defineProperty(record, scalarBody, {value: body});
          }
        },
        add() {},
      },
    });
    // A reused node was validated only once. Propagate the accepted child
    // edges to each materialization that can receive a different source.
    const seen = new WeakMap();
    function collect(entry, inherited, scope) {
      const record = entry.node;
      const names = sourceFor(entry, inherited);
      // The same validated child edge can be reached in different
      // declarations. Nest its scope under the actual incoming instance.
      if (entry.scope === entry && scope !== entry) {
        if (scope === entry.outer) scope = entry;
        else {
          const instances = (entry.instances ??= new Map());
          if (!instances.has(scope))
            instances.set(scope, {...entry, outer: scope});
          scope = instances.get(scope);
        }
      }
      if (!shared.has(record)) shared.set(record, new Map());
      const locations = shared.get(record);
      if (!locations.has(scope))
        locations.set(scope, names?.get(record.filename) ?? record.filename);
      if (entry.role) return;
      const edges = children.get(record);
      if (!edges) return;
      if (!seen.has(edges)) seen.set(edges, new Set());
      if (seen.get(edges).has(scope)) return;
      seen.get(edges).add(scope);
      for (const child of edges) collect(child, names, scope);
    }
    for (const entry of roots) collect(entry, entry.names, entry.scope);
    projectSharedLocations(
      shared,
      ownership,
      fixedCoordinates,
      compilation,
      location,
    );
  }
  for (const record of fixedCoordinates)
    Object.defineProperty(record, 'filename', {writable: false});
  return result;
}

// Resolution removes mixin declarations and calls, materializing their
// contents independently. Keep all aliases within each such scope, including
// application metadata and the structural aliases the walker must reject.
// Keep conflicting locations independent at mixin and slot boundaries.
function projectSharedLocations(
  shared,
  ownership,
  fixedCoordinates,
  compilation,
  location,
) {
  const templates = new Map();
  function site(record) {
    if (!slotSites.has(record)) slotSites.set(record, {});
    return slotSites.get(record);
  }
  const {types, mixinIdentities, slotSites, slotLocations} = ownership;
  // Each independently materialized template has its own copy of the
  // contained slots. Build the parent first so nested copies are installed
  // on that instance, without changing another path to the shared body.
  function plan(scope) {
    if (!scope) return;
    if (templates.has(scope)) return templates.get(scope);
    const parent = plan(scope.outer);
    const current = {names: new Map(), slots: new Map()};
    templates.set(scope, current);
    if (scope.type === 'NamedBlock') {
      // The same slot can occur under independently selected defaults.
      // The incoming selection, not the shared slot object, owns this plan.
      current.templates = [];
      parent.slots.set(site(scope.node), current);
    } else {
      current.copies = new Map();
      current.parent = parent;
      if (parent?.templates && scope.parent.node !== scope.outer.node)
        current.target = site(scope.parent.node);
    }
    return current;
  }
  for (const [record, names] of shared) {
    const original = record.filename;
    const outer = names.has(undefined)
      ? names.get(undefined)
      : names.values().next().value;
    if (outer !== original) record.filename = outer;
    if ([...names.values()].every((name) => name === outer)) continue;
    // Even the outer name can be needed again inside another materialization.
    for (const [scope, filename] of names) {
      if (!scope) continue;
      // A named default may be discarded, selected independently or
      // expanded in place. Let the actual slot copy apply its locations.
      const {names} = plan(scope);
      names.set(scope.type === 'NamedBlock' ? site(record) : record, filename);
    }
  }
  const copiedLists = new WeakSet();
  for (const [entry, current] of templates) {
    if (entry.type === 'NamedBlock') continue;
    const {names, slots, copies, parent} = current;
    const template = cloneGraph(entry.node, {
      copies,
      compilationContext: compilation,
      location,
      detail: 'materializing a mixin with distinct source locations',
      sharedCopies: ownership.registryCopies,
      extensible: (source) => types.has(source),
      copied(source, copy) {
        const type = types.get(source);
        if (type) types.set(copy, type);
        const token = slotSites.get(source);
        if (token) slotSites.set(copy, token);
        if (slots.has(token)) slotLocations.set(copy, slots.get(token));
        if (type === 'Mixin' && source.call === false)
          mixinIdentities.set(
            copy,
            nodes.mixinIdentity(mixinIdentities, source),
          );
      },
      property(source, key, descriptor) {
        if (key === 'filename') {
          if (names.has(source)) descriptor.value = names.get(source);
          if (fixedCoordinates.has(source)) descriptor.writable = false;
        }
        return true;
      },
    });
    const {field, index} = entry;
    const edge = {field, index, template};
    if (parent?.templates) {
      // Defer even a nested call or conditional body until its enclosing
      // slot has an instance. The parent may itself be shared.
      parent.templates.push({...edge, target: current.target});
    } else {
      const target = parent
        ? parent.copies.get(entry.parent.node)
        : entry.parent.node;
      nodes.installTemplate(target, edge, copiedLists);
    }
  }
}

// Clone one physical syntax tree while retaining dependency ASTs as deferred
// inputs. Each dependency is copied independently when its include/extends edge
// is followed, which gives every rendered occurrence single ownership even if
// a direct API caller reuses the same FileReference.ast object.
function cloneOwnedAst(value, state, location, inheritedNames) {
  return cloneAst(
    value,
    true,
    state.compilation,
    location,
    'taking ownership of an assembled AST',
    state.ownership,
    inheritedNames,
  );
}

function applyYield(ast, block, includeNode, options, state) {
  if (!block || !block.nodes.length) return ast;
  let replaced = false;
  ast = walk(ast, null, function (node, replace) {
    if (node.type === 'YieldBlock') {
      invalidateSlotSummary(node, state);
      // Clone per yield site: an included template may contain more than one
      // `yield`; every position gets an independent mutable occurrence.
      replaced = true;
      replace.final(
        nodes.block(node, [
          cloneAst(
            block,
            false,
            options.compilationContext,
            diagnostics.context(includeNode, diagnostics.sources(options)),
            'materializing an include yield',
            state.ownership,
          ),
        ]),
      );
    }
  });
  if (!replaced) {
    diagnostics.error(
      'MISSING_YIELD',
      'Included template has no yield block but the include passes a block into it',
      includeNode,
      diagnostics.sources(options),
    );
  }
  return ast;
}

function checkExtendPosition(ast, hasExtends, sources) {
  let legitExtendsReached = false;
  walk(ast, function (node) {
    if (node.type === 'Extends') {
      if (hasExtends && !legitExtendsReached) {
        legitExtendsReached = true;
      } else {
        diagnostics.error(
          'EXTENDS_NOT_FIRST',
          'Declaration of template inheritance ("extends") should be the first thing in the file. There can only be one extends statement per file.',
          node,
          sources,
        );
      }
    }
  });
}

assemble.cloneAst = cloneAst;
assemble.syntaxOwnership = syntaxOwnership;
assemble.DEFAULT_MAX_DEPTH = DEFAULT_MAX_DEPTH;
assemble.validateRoot = validateRoot;

module.exports = assemble;
