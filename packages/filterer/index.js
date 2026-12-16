const error = require('pugneum-error');
const sourceRegistries = require('pugneum-error/source-registry');
const escapeFilterText = require('./escape-text');
const walk = require('pugneum-walker');
const cloneGraph = require('pugneum-walker/clone-graph');
const filterFields = require('pugneum-walker/filter-fields');

module.exports = applyFilters;

const packagePrefix = 'pugneum-filter-';
const generatedSourceOrigins = Symbol.for('pugneum.generatedSourceOrigins');
const sourceRegistry = Symbol.for('pugneum.sourceRegistry');
const {syntaxOwners} = sourceRegistries;
const filterLocations = Symbol('filterLocations');
const collectValidatedFields = Symbol.for('pugneum.collectValidatedFields');
const collectCloneFields = Symbol.for('pugneum.collectCloneFields');
const readLazySource = Symbol.for('pugneum.readLazySource');
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(
  typedArray,
  'byteLength',
).get;
const byteOffset = Object.getOwnPropertyDescriptor(
  typedArray,
  'byteOffset',
).get;
const backingStore = Object.getOwnPropertyDescriptor(typedArray, 'buffer').get;
applyFilters.sources = (ast) => ast && ast[sourceRegistry];
const filterOutputType = Symbol('pugneum.filterOutputType');
const literalText = Symbol.for('pugneum.literalText');
const scalarBody = Symbol.for('pugneum.scalarBody');
const generatedOutput = Symbol.for('pugneum.generatedOutput');
const attributeInterpolationSource = Symbol.for(
  'pugneum.attributeInterpolationSource',
);
const attributeInterpolationValue = Symbol.for(
  'pugneum.attributeInterpolationValue',
);
const attributeInterpolationResolved = Symbol.for(
  'pugneum.attributeInterpolationResolved',
);
const filterAttributeSources = Symbol.for('pugneum.filterAttributeSources');
const mixinArgumentInterpolation = Symbol.for(
  'pugneum.mixinArgumentInterpolation',
);

const validFilterTypes = new Set(['text', 'html', 'pugneum', 'syntax']);

// These constructs require loading or template assembly, both of which run
// BEFORE the filterer. Generated output cannot introduce them resolvably at
// this stage. NamedBlock is handled contextually below because it is too late
// for a template override but still valid as a renderer-owned mixin slot.
//
// Reference/footnote/toc constructs in a structured result remain available to
// the later document-level resolve pass when that result stays structured.
// getBodyAsText documents the earlier serialization boundary for a structured
// inner filter nested under a string-consuming outer filter.
const earlierPhaseTypes = new Set([
  'Include',
  'Extends',
  'RawInclude',
  'FileReference',
  'IncludeFilter',
  'YieldBlock',
]);

// These constructs are meaningful only while the result remains in the final
// document AST. A nested structured result must cross a structure-to-string
// boundary before its outer callback can run, which is too early for the
// linker's document-wide pass.
const documentResolutionTypes = new Set([
  'References',
  'ReferenceLink',
  'ReferenceImage',
  'Footnotes',
  'FootnoteRef',
  'Toc',
]);

function normalizeMixinContext(value) {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((kind) => kind !== 'def' && kind !== 'call')
  ) {
    throw new TypeError(
      'options.mixinContext must be an array containing only "def" or "call"',
    );
  }
  return value.slice();
}

function trackMixinContext(kinds = [], inherited = {}) {
  let definitions = kinds.filter((kind) => kind === 'def').length;
  return {
    get nearest() {
      return kinds.at(-1) || inherited.nearest;
    },
    get insideDefinition() {
      return definitions > 0 || inherited.insideDefinition === true;
    },
    enter(node) {
      if (node.type !== 'Mixin') return;
      const kind = node.call ? 'call' : 'def';
      kinds.push(kind);
      if (kind === 'def') definitions++;
    },
    leave(node) {
      if (node.type === 'Mixin' && kinds.pop() === 'def') definitions--;
    },
  };
}

function inspectGeneratedAst(root, inheritedMixinContext, compilation, locate) {
  const mixins = trackMixinContext([], inheritedMixinContext);
  let unsupported = null;
  walk(
    root,
    function (node, replace, control) {
      const nearestMixinKind = mixins.nearest;
      const insideMixinDefinition = mixins.insideDefinition;
      const insideMixin = nearestMixinKind !== undefined;

      if (
        earlierPhaseTypes.has(node.type) ||
        (node.type === 'NamedBlock' && !insideMixin) ||
        (node.type === 'Given' && nearestMixinKind !== 'def') ||
        ((node.type === 'MixinBlock' || node.type === 'Variable') &&
          !insideMixinDefinition)
      ) {
        unsupported = node;
        control.stop();
        return;
      }

      mixins.enter(node);
    },
    (node) => mixins.leave(node),
    {compilationContext: compilation, locate},
  );
  return unsupported;
}

// Validation rejects structural aliases, so every live record has one
// incoming attachment. Keep its outgoing records separate from the rollback
// snapshots, which must survive even after the attachment is consumed.
function ownRecord(owned, record, parent) {
  owned.set(record, null);
  if (!parent) return;
  const children = owned.get(parent);
  if (children) children.push(record);
  else owned.set(parent, [record]);
}

function consumeFilterInputs(node, options, context) {
  options[filterLocations].consumeInputs(node);
  const {ownedNodes, inputOrigins} = context;
  const pending = ownedNodes.get(node);
  if (!pending) return;
  ownedNodes.set(node, null);
  while (pending.length) {
    const record = pending.pop();
    const children = ownedNodes.get(record);
    if (children) for (const child of children) pending.push(child);
    ownedNodes.delete(record);
    inputOrigins.delete(record);
    context.inputs.release(record);
  }
}

function invalidGeneratedAst(validationError, name, type, invocation, options) {
  if (thrownCode(validationError) === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED') {
    return validationError;
  }
  const detail = thrownDetail(validationError);
  return error(
    'INVALID_FILTER_OUTPUT',
    `Filter '${name}' (type ${type}) returned invalid AST: ${detail}`,
    setupLocation(invocation, options),
  );
}

function validateGeneratedAst(
  ast,
  name,
  type,
  invocation,
  options,
  context,
  invocationDepth,
  mixinContext,
  fields,
  registries,
  syntax,
) {
  const syntaxParents = syntax?.parents;
  const accepted = {
    fields: fields || new WeakMap(),
    attachments: fields ? syntax.attachments : syntaxAttachments(),
    inBody: context.inBody,
  };
  const input = context.inputs.view(invocation);
  const root = Array.isArray(ast)
    ? {
        type: 'Block',
        nodes: ast,
        filename: input.filename,
        line: input.line,
        column: input.column,
      }
    : ast;
  const records = new Map();
  const locations = options[filterLocations];
  // A failed preflight still needs the providers seen up to the failure.
  // Successful validation leaves the candidate unpublished until acceptance.
  const project = (coordinates, owner) =>
    !syntax || syntax.local(owner)
      ? nodeCoordinates(coordinates, input, syntax?.filename)
      : nodeCoordinates(coordinates);
  const preview = syntaxParents && {
    invocation,
    records,
    parents: syntaxParents,
    fields,
    // A failed charge can precede the validator's normal final comparison
    // of captured data properties against their current descriptors.
    retain() {
      if (fields) cloneGraph.retainObservedData(fields);
    },
    project,
    completed: context.sourceState.completedSources,
  };
  const locate = (record, coordinates, parent) => {
    if (preview)
      return locations.preflightSyntax(
        record,
        coordinates,
        parent === root ? invocation : parent || invocation,
        preview,
      );
    return locations.preflight(
      record,
      coordinates,
      parent || invocation,
      fields,
      undefined,
      project,
    );
  };
  let unsupported;
  try {
    const remainingDepth = walk.MAX_AST_DEPTH - invocationDepth;
    if (remainingDepth < 0) {
      throw new Error(
        'structural depth exceeds maximum of ' + walk.MAX_AST_DEPTH,
      );
    }
    walk.validate(root, {
      allowAliases: false,
      compilationContext: context.compilation,
      locate,
      forbiddenNodes: context.ownedNodes,
      maxDepth: remainingDepth,
      [collectCloneFields]: fields,
      [collectValidatedFields]: accepted.fields,
      [Symbol.for('pugneum.collectSourceRegistries')]: registries,
      [Symbol.for('pugneum.collectValidatedObjects')]: {
        attachment: accepted.attachments.add,
        add(record, role, parent) {
          // A syntax result can be replaced by an owned copy. Register only
          // the accepted tree, with the invocation as its actual parent.
          if (syntaxParents) {
            if (record !== root)
              syntaxParents.set(record, parent === root ? invocation : parent);
          } else {
            context.inputs.add(record, role, parent, accepted);
            locations.add(record, role, parent || invocation, fields);
            ownRecord(context.ownedNodes, record, parent || invocation);
          }
          if (record !== root) records.set(record, role);
        },
      },
    });
    // Syntax providers can change a declaration's live publisher during
    // validation. Recheck it before projecting or charging for this output.
    if (fields) locations.afterCallback();
    // Accessor-backed syntax is inspected on its owned projection below.
    // Revalidating caller records would read accepted scalar providers twice.
    if (!fields?.size)
      unsupported = inspectGeneratedAst(
        root,
        mixinContext,
        context.compilation,
        locate,
      );
  } catch (validationError) {
    throw invalidGeneratedAst(validationError, name, type, invocation, options);
  }

  if (unsupported) {
    throw error(
      'UNSUPPORTED_FILTER_CONSTRUCT',
      `Filter '${name}' (type ${type}) cannot emit ${unsupported.type}: ` +
        'file loading and template assembly run before filters',
      nodeLocation(invocation, options),
    );
  }
  return {records, accepted};
}

const locationFields = filterFields.location;

// Collect the walker's actual schema attachments. Their accepted values can
// be inherited or accessor-backed, and may also occur in application data.
function syntaxAttachments() {
  const keys = new WeakMap();
  return {
    add(record, key) {
      if (!keys.has(record)) keys.set(record, []);
      keys.get(record).push(key);
    },
    get: (record) => keys.get(record) || [],
  };
}

// Each validation owns its accepted fields and edges. A later syntax result
// may reuse a consumed record, so select the validation by live attachment.
// A shallow view keeps child identities for the transaction. Validation
// and serialization can use a complete view of the same accepted subtree.
function filterInputs(fields) {
  const live = new WeakMap();
  const output = new WeakMap();
  const initial = {fields, attachments: syntaxAttachments()};
  let retainedCoordinates = false;

  function listView(list, key, descend, fields) {
    const length = cloneGraph.readField(list, 'length', fields);
    // Preflight accepts the length alone on an optional attribute block list.
    if (key === 'attributeBlocks')
      return length === list.length ? list : new Array(length);
    // Shallow views drive traversal across callbacks. Snapshot the accepted
    // child identities even if every slot still matches when traversal starts.
    let changed = !descend || !!cloneGraph.materializedFields(list, fields);
    const values = new Array(length);
    for (let i = 0; i < length; i++) {
      const item = cloneGraph.readField(list, String(i), fields);
      values[i] = descend ? descend(item) : item;
      if (item !== values[i]) changed = true;
    }
    if (!changed) return list;
    // Supply the accepted indices without reading unrelated list metadata.
    return Object.setPrototypeOf(values, list);
  }

  function view(record, descend) {
    const active = live.get(record);
    const changes = active
      ? cloneGraph.materializedFields(record, active.fields)
      : output.get(record);
    if (!active && !changes) return record;
    let descriptors;
    function replace(key, value) {
      descriptors ??= Object.getOwnPropertyDescriptors(record);
      descriptors[key] = {value};
    }
    for (const [key, value] of changes || []) replace(key, value);
    for (const key of active?.attachments.get(record) || []) {
      const edge = cloneGraph.readField(record, key, active.fields);
      const projected = Array.isArray(edge)
        ? listView(edge, key, descend, active.fields)
        : descend
        ? descend(edge)
        : edge;
      if (edge !== projected) replace(key, projected);
    }
    return descriptors
      ? Object.create(Object.getPrototypeOf(record), descriptors)
      : record;
  }

  function tree(record) {
    return view(record, tree);
  }

  // A rewrite creates a new schema role. Keep that role and its value
  // together until the enclosing body is consumed. Only coordinates can
  // survive from the old validation. A Block keeps the new validation's
  // list slots and descendants, including through a compiler-made wrapper.
  function bindOutput(record, accepted, inputFields) {
    const shape = filterFields.Filter.outputs[accepted ? 'syntax' : 'text'];
    const retained = new Map();
    for (const key of shape.write) retained.set(key, record[key]);
    retained.set(shape.lineFlag, undefined);
    for (const key of locationFields)
      retained.set(key, cloneGraph.readField(record, key, inputFields));
    if (accepted) {
      live.set(record, accepted);
      accepted.attachments.add(record, 'nodes');
      accepted.fields.set(record, retained);
    } else output.set(record, retained);
  }

  return {
    add(record, role, parent, accepted = initial) {
      // A generated tree starts a new validation. Only an enclosing filter
      // consumes its whole result. Otherwise retain each filter's own inputs.
      if (
        accepted.inBody ||
        filterFields[role]?.outputs ||
        live.get(parent) === accepted
      )
        live.set(record, accepted);
    },
    wrap(record, parent) {
      const accepted = live.get(parent);
      if (accepted) bindOutput(record, accepted);
    },
    attachment(record, key) {
      if (live.has(record)) initial.attachments.add(record, key);
    },
    // Coordinate inheritance and private source publication finish accepting
    // the candidate. Replace only the fields the compiler actually writes.
    project(record, key, value) {
      const fields = live.get(record)?.fields;
      if (!fields) return;
      if (!fields.has(record)) fields.set(record, new Map());
      fields.get(record).set(key, value);
    },
    release(record) {
      live.delete(record);
      output.delete(record);
    },
    rewritten(record, location, accepted, inBody) {
      const active = live.get(record);
      if (!live.delete(record)) return;
      if (inBody) {
        bindOutput(record, accepted, location ? undefined : active.fields);
        return;
      }
      // At the document boundary only inherited coordinates can still
      // depend on providers accepted before the rewrite.
      if (location) return;
      const captured = active.fields.get(record);
      if (!captured) return;
      const retained = new Map();
      for (const key of locationFields)
        if (captured.has(key)) retained.set(key, captured.get(key));
      if (retained.size) {
        output.set(record, retained);
        retainedCoordinates = true;
      }
    },
    fields: (record) =>
      live.get(record)?.fields || (output.has(record) ? output : undefined),
    output,
    get retainedCoordinates() {
      return retainedCoordinates;
    },
    tree,
    view,
  };
}

const schemaRecordRoles = new Set([
  'Attribute',
  'MixinParameter',
  'FootnoteDefinition',
  'ReferenceDefinition',
]);

function syntaxProjection(ast, records, fields, attachments) {
  const arrays = new Set([ast]);
  let requiresCopy = false;
  function select(record, key, edge) {
    const captured = fields.get(record);
    if (captured?.has(key)) {
      const value = captured.get(key);
      if (edge && Array.isArray(value)) arrays.add(value);
      return;
    }
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor && !(key in record)) return;
    const value = cloneGraph.readField(record, key, fields);
    if (edge && Array.isArray(value)) arrays.add(value);
    if (descriptor?.configurable && descriptor.writable) return;
    if (!fields.has(record)) fields.set(record, new Map());
    fields.get(record).set(key, value);
  }
  for (const [record, role] of records) {
    if (!Object.isExtensible(record)) requiresCopy = true;
    if (!schemaRecordRoles.has(role)) select(record, 'type', false);
    for (const key of attachments.get(record)) select(record, key, true);
    for (const key of role === 'Filter'
      ? filterFields.Filter.input
      : locationFields)
      select(record, key, false);
    if (role === 'Filter') {
      for (const key of filterFields.Filter.destinations)
        if (
          Object.getOwnPropertyDescriptor(record, key)?.configurable === false
        )
          requiresCopy = true;
    } else if (role === 'Block' && !canCarrySources(record)) {
      // A retired binding or compiler-installed map can be locked between
      // passes. New children may require a different private map.
      const registry = Object.getOwnPropertyDescriptor(
        record,
        sourceRegistry,
      )?.value;
      if (!registry || sourceRegistries.isGeneratedBinding(record, registry))
        requiresCopy = true;
    }
  }
  for (const array of arrays)
    for (
      let i = 0, length = cloneGraph.readField(array, 'length', fields);
      i < length;
      i++
    )
      select(array, String(i), false);
  cloneGraph.retainObservedData(fields);
  return requiresCopy || fields.size ? fields : undefined;
}

// Syntax admission and final publication can both encounter one registry
// shared by declarations that chose different publishers. A miss contributes
// a group too. Only unanimous choices can redirect every alias in the graph.
function planDeclarationAliases(plans, registry, groups, alias) {
  for (const [target, declarations] of groups || []) {
    if (!target || target === registry) continue;
    if (groups.size === 1) {
      alias((plans.shared ??= new Map()), registry, target);
      continue;
    }
    const plan = new Map();
    alias(plan, registry, target);
    plans.scoped ??= new Map();
    for (const record of declarations) plans.scoped.set(record, plan);
  }
}

function acceptGeneratedOutput(
  ast,
  {records, accepted},
  invocation,
  context,
  validateCopy,
  {
    fields: schemaFields,
    registries,
    bindings,
    projection: fields,
    parents,
  } = {},
) {
  let copies;
  const changes = context.rollback.changes;
  const {ownedRegistries} = context.sourceState;
  const locations = context.sourceState.options[filterLocations];
  const plans = {};
  // Classify the entire candidate first. A Block publishes its own map even
  // when an earlier copy could currently satisfy a declaration's reference.
  const incoming = new Set();
  const roots = new Map();
  const tableOf = (registry) =>
    sourceRegistries.originsOf(registry, schemaFields, locations.readOrigins);
  if (registries?.size) {
    for (const [record, role] of records) {
      if (role !== 'Block' && role !== 'Mixin') continue;
      // A later provider can remove an earlier accepted binding. The
      // declaration, its alias boundary and its publisher must agree.
      const registry = cloneGraph.readField(
        record,
        sourceRegistry,
        schemaFields,
      );
      if (!registries.has(registry)) continue;
      roots.set(record, registry);
      if (role !== 'Block') continue;
      incoming.add(registry);
      const origins = tableOf(registry);
      if (origins) incoming.add(origins);
    }
  }
  // A graph can share an already owned map by identity. A reference to a
  // different map can share only its current live publisher. Related maps
  // may have diverged or disappeared since the last syntax callback.
  if (registries)
    for (const {sources, previous, origins} of context.sourceState
      .originDescriptors)
      if (previous && (ownedRegistries.has(sources) || registries.has(sources)))
        (plans.shared ??= new Map()).set(previous, origins);
  let incomingAliases;
  function alias(map, registry, published) {
    map.set(registry, published);
    const origins = tableOf(registry);
    if (origins && !incoming.has(origins)) map.set(origins, tableOf(published));
    if (incoming.has(published)) (incomingAliases ??= new Set()).add(map);
  }
  let projected;
  for (const registry of registries || []) {
    let published;
    if (!incoming.has(registry)) {
      published = locations.publisher(registry);
      if (!published) {
        projected ??= locations.projectedDeclarations(
          invocation,
          records,
          parents,
          schemaFields,
          {incoming, roots},
          context.sourceState.completedSources,
        );
        planDeclarationAliases(plans, registry, projected.get(registry), alias);
      }
    }
    if (published && published !== registry)
      alias((plans.shared ??= new Map()), registry, published);
    if (plans.shared?.has(registry)) fields ||= schemaFields;
    if (ownedRegistries.has(registry)) {
      const origins = tableOf(registry);
      if (registries.has(origins)) ownedRegistries.add(origins);
    }
  }
  const {shared: aliases, scoped} = plans;
  if (scoped) fields ||= schemaFields;
  if (fields) {
    const {output} = context.sourceState;
    const shared = (value) =>
      ownedRegistries.has(value) || (output.has(value) && !incoming.has(value));
    copies = new Map();
    ast = cloneGraph(ast, {
      copies,
      // An incoming publisher belongs to this same copy. Its aliases can
      // occur before the publishing Block, even in a frozen container.
      prepareAliases(allocate) {
        for (const plan of incomingAliases || [])
          for (const [original, target] of plan)
            if (incoming.has(target)) plan.set(original, allocate(target));
      },
      edgeCopies:
        scoped &&
        cloneGraph.scopedAliases(
          scoped,
          records,
          parents,
          registries,
          fields,
          (record, role) => role === 'Mixin' && roots.has(record),
        ),
      sharedCopies: {
        has: (value) => aliases?.has(value) || shared(value),
        get(value) {
          if (aliases?.has(value)) return aliases.get(value);
          if (shared(value)) return value;
        },
      },
      sourceRegistries: registries,
      copied(original, copy) {
        if (context.sourceState.rootDeclarations.has(original))
          context.sourceState.rootDeclarations.add(copy);
        if (registries.has(original)) {
          ownedRegistries.add(copy);
          bindings.set(copy, original);
        }
      },
      compilationContext: context.compilation,
      location: nodeLocation(invocation, context.sourceState.options),
      detail: 'taking ownership of immutable syntax output',
      extensible: (record) => records.has(record),
      materialize: (record) => cloneGraph.materializedFields(record, fields),
      property(record, key, descriptor) {
        if (
          (records.get(record) === 'Filter' &&
            filterFields.Filter.destinations.has(key)) ||
          (key === sourceRegistry &&
            (records.get(record) === 'Mixin' ||
              records.get(record) === 'Block'))
        )
          descriptor.configurable = true;
        return true;
      },
    });
    // A structural getter can return different objects on separate reads.
    // Check the exact retained graph against the roles accepted at preflight.
    const {records: actual, accepted: owned} = validateCopy(ast);
    let changed = actual.size !== records.size;
    for (const [record, role] of records)
      if (actual.get(copies.get(record)) !== role) changed = true;
    if (changed)
      throw error(
        'INVALID_FILTER_OUTPUT',
        'Syntax filter structural fields changed while taking ownership of its output',
        nodeLocation(invocation, context.sourceState.options),
      );
    // A reference to a document registry can occur solely in application
    // data. Keep the ownership boundary even without a publishing node.
    const owner = {};
    for (const [original, copy] of copies) {
      if (registries.has(original)) continue;
      syntaxOwners.set(copy, owner);
      const prototype = Object.getPrototypeOf(copy);
      if (prototype && prototype !== Object.getPrototypeOf(original))
        syntaxOwners.set(prototype, owner);
    }
    records = actual;
    accepted = owned;
  } else if (registries) {
    for (const registry of registries) ownedRegistries.add(registry);
  }
  const input = context.inputs.view(invocation);
  function inheritLocation(record, projected) {
    const location = nodeCoordinates(record, input, projected);
    for (const field of locationFields) {
      const value = record[field];
      if (
        location[field] != null &&
        (value == null || (field === 'filename' && value !== location.filename))
      ) {
        const descriptor = Object.getOwnPropertyDescriptor(record, field);
        // A snapshot taken before this attachment already owns these fields.
        if (validateCopy && !copies && !changes.has(record))
          context.rollback.locations.push({record, field, descriptor});
        Object.defineProperty(record, field, {
          configurable: true,
          enumerable: descriptor?.enumerable ?? true,
          writable: true,
          value: location[field],
        });
        context.inputs.project(record, field, location[field]);
      }
    }
  }
  for (const [record, role] of records) {
    if (parents) {
      const parent = parents.get(record);
      ownRecord(context.ownedNodes, record, parent);
      context.inputs.add(record, role, parent, accepted);
    }
    // A mutable syntax result transfers the invocation itself. Its metadata
    // can still belong to a private graph from an earlier public pass.
    if (validateCopy && !copies && filterFields[role]?.outputs)
      context.sourceState.fixed.add(record);
    if (!validateCopy) inheritLocation(record);
    // Fresh syntax text has no authored body. A previously finalized
    // scalar retains its own origin, subject to the usual value check.
    if (validateCopy && !(role === 'Text' && Object.hasOwn(record, scalarBody)))
      context.inputOrigins.set(record, null);
  }
  return {ast, records, inheritLocation, accepted};
}

function createSourceState(options, root, retained, ownedRegistries) {
  // A syntax result can refer to the output destination before it has
  // any entries. An incoming Block still owns its own publisher.
  const output = new WeakSet();
  const current = options.sources;
  if (
    current &&
    (typeof current === 'object' || typeof current === 'function')
  ) {
    output.add(current);
    const table = Object.getOwnPropertyDescriptor(
      current,
      generatedSourceOrigins,
    )?.value;
    if (table && typeof table === 'object') output.add(table);
  }
  return {
    output,
    next: 1,
    root,
    retained,
    fixed: new WeakSet(),
    replacements: new Map(),
    rootDeclarations: new WeakSet(),
    ownedRegistries,
    options,
    optionsSourcesDescriptor: Object.getOwnPropertyDescriptor(
      options,
      'sources',
    ),
    entries: [],
    completedSources: new Set(),
    originDescriptors: [],
  };
}

// When the new root registry moves a retained source, coordinates inherited
// from the old root must move with it. A nested publisher keeps its local
// names only while it keeps its map. Final schema validation supplies the
// coordinates it accepted, including those on attributes and definitions.
function rootSourceProjection(state, fields) {
  const {root, retained, options, fixed} = state;
  if (!root) return;
  // A pass can create its first registry and copy it again before the
  // root has a binding. Follow the actual destinations of those writes.
  // A map still published by a nested Block keeps its own declarations.
  const locations = options[filterLocations];
  const displaced = new Set();
  const surviving = new Set();
  const replacedTables = new Map();
  for (const [sources, origins] of state.replacements) {
    if (sources !== retained && locations.publisher(sources))
      surviving.add(sources);
    else displaced.add(sources);
    if (origins) replacedTables.set(origins, sources);
  }
  for (const {sources, previous} of state.originDescriptors)
    if (previous) replacedTables.set(previous, sources);
  if (
    (!retained || options.sources === retained) &&
    !state.replacements.size &&
    !replacedTables.size
  )
    return;
  fixed.add(root);
  const occurrences = [];
  const attachments = syntaxAttachments();
  const references = new Map();
  const prototype = Symbol('prototype');
  function remap(node, key, value, context) {
    if (value === undefined) return;
    const descriptor = Object.getOwnPropertyDescriptor(node, key);
    if (
      descriptor
        ? !descriptor.configurable && !descriptor.writable
        : !Object.isExtensible(node)
    )
      throw error(
        'INVALID_AST',
        'Cannot remap a retained source reference in place',
        nodeLocation(node, options),
      );
    rememberNode(node, context);
    if (key === prototype) {
      cloneGraph.installPrototype(
        node,
        value,
        (context.rollback.prototypes ??= new Map()),
      );
    } else if (descriptor && Object.hasOwn(descriptor, 'value'))
      Object.defineProperty(node, key, {value});
    else writeFilterField(node, key, value);
  }
  // A frozen metadata property, a Map key or a cycle can all refer to the
  // map through the same graph as the declaration. Project that graph once
  // with the final substitutions. Keep separately accepted children shared.
  function projectSyntax(context, sources) {
    const owned = new Set();
    const edges = [];
    const lists = new Set();
    for (const {node} of occurrences) {
      // A root or transferred invocation keeps its own data and native
      // stack edges even when admission never needed to make a copy.
      if (fixed.has(node) || syntaxOwners.has(node)) owned.add(node);
      // Even an empty list may carry its own metadata and appear in more
      // than one field. Use every validated attachment, including new lists
      // inserted between passes and accessor-backed structural fields.
      for (const key of attachments.get(node)) {
        const value = cloneGraph.readField(node, key, fields);
        if (Array.isArray(value)) {
          lists.add(value);
          if (syntaxOwners.has(value)) owned.add(value);
        } else if (!syntaxOwners.has(value)) continue;
        edges.push({parent: node, key, value});
      }
    }
    const aliases = new Map();
    const publishedOrigins = locations.readOrigins(sources);
    function alias(plan, registry) {
      plan.set(registry, sources);
      const origins = locations.readOrigins(registry);
      if (origins) plan.set(origins, publishedOrigins);
    }
    if (retained) alias(aliases, retained);
    for (const registry of displaced) aliases.set(registry, sources);
    // An independently published intermediate registry can itself have
    // replaced its table. Keep the alias with that exact publisher.
    for (const [table, registry] of replacedTables) {
      const local = registry !== retained && locations.publisher(registry);
      aliases.set(
        table,
        local ? locations.readOrigins(registry) : publishedOrigins,
      );
    }
    const plans = {shared: aliases};
    for (const [registry, groups] of references)
      planDeclarationAliases(plans, registry, groups, alias);
    // A surviving destination also serves an independent Block. Redirect
    // only references in the document scope and its own declarations.
    if (surviving.size) {
      const plan = new Map();
      for (const registry of surviving) plan.set(registry, sources);
      for (const [table, registry] of replacedTables)
        if (surviving.has(registry)) plan.set(table, publishedOrigins);
      plans.scoped ??= new Map();
      plans.scoped.set(root, plan);
      for (const {node} of occurrences)
        if (
          state.rootDeclarations.has(node) &&
          surviving.has(locations.roots.get(node))
        )
          plans.scoped.set(node, plan);
    }
    const {scoped} = plans;
    // Work backwards from the substituted maps. Copy only the parts of
    // the private graph that lead to one, keeping unrelated data intact.
    // Roots and rewritten invocations stay in place even in metadata cycles.
    // Discover references through the same accepted fields and list bounds
    // that the published graph will expose.
    const materialize = (record) =>
      cloneGraph.materializedFields(record, fields);
    if (scoped) {
      // A declaration may have gained an ordinary wrapper between passes.
      // Carry its scope through every structural edge, but discover metadata
      // only on the private records and the fixed receivers being projected.
      const records = new Map();
      const declarations = new WeakMap();
      for (const {node, type, parent, publisher} of occurrences) {
        const declaration =
          scoped.has(node) ||
          (surviving.size && type === 'Block' && publisher) ||
          (type === 'Mixin' && locations.roots.get(node))
            ? node
            : declarations.get(parent?.node);
        declarations.set(node, declaration);
        if (owned.has(node)) records.set(node, type);
      }
      // A caller-owned wrapper can retain an owned list. Start discovery
      // from the accepted attachment so that the list receives every
      // incoming scope without traversing the wrapper's application data.
      for (const edge of edges) {
        if (owned.has(edge.parent) || !owned.has(edge.value)) continue;
        declarations.set(edge, declarations.get(edge.parent));
        records.set(edge, undefined);
      }
      cloneGraph.scopedAliases(
        scoped,
        records,
        declarations,
        {has: (value) => aliases.has(value) || !syntaxOwners.has(value)},
        fields,
        (node) => declarations.get(node) === node,
      );
    }
    const affected = new Set();
    const parents = new Map();
    const owns = (value) => syntaxOwners.has(value) || aliases.has(value);
    function follow(parent, value, key, stack) {
      // A scoped edge changes its owner. Marking its target would redirect
      // unrelated references to the same registry or origin table.
      const target = scoped?.get(parent)?.get(value);
      if (target && target !== value) {
        if (fixed.has(parent)) edges.push({parent, key, value, stack, target});
        else affected.add(parent);
        return;
      }
      if (!owns(value) && !lists.has(value)) return;
      if (syntaxOwners.has(value) && !aliases.has(value)) owned.add(value);
      if (fixed.has(parent)) {
        if (key !== undefined || stack) edges.push({parent, key, value, stack});
        return;
      }
      if (!parents.has(value)) parents.set(value, new Set());
      parents.get(value).add(parent);
    }
    for (const {parent, value} of edges)
      if (owned.has(parent)) follow(parent, value);
    for (const list of lists) {
      const length = cloneGraph.readField(list, 'length', fields);
      for (let i = 0; i < length; i++)
        follow(list, cloneGraph.readField(list, String(i), fields));
    }
    const prototypes = new WeakMap();
    const nativeStacks = cloneGraph.stackReferences(follow);
    for (const value of owned) {
      follow(value, Object.getPrototypeOf(value), prototype);
      if (fixed.has(value)) {
        // Discover the visible native stack independently of its storage.
        // Leave application getters and their descriptors alone.
        const stack = cloneGraph.visibleStack(value, prototypes, materialize);
        if (stack) nativeStacks.visit(value, stack);
        const keys = attachments.get(value);
        for (const key of Reflect.ownKeys(value)) {
          if ((value === root && key === sourceRegistry) || keys.includes(key))
            continue;
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          follow(value, descriptor.value, key);
        }
      } else {
        for (const child of cloneGraph.objectReferences(
          value,
          prototypes,
          materialize,
          undefined,
          nativeStacks.visit,
        ))
          follow(value, child);
      }
    }
    for (const [value, replacement] of aliases)
      if (value !== replacement) affected.add(value);
    for (const value of affected)
      for (const parent of parents.get(value) || []) affected.add(parent);

    const copies = new Map(aliases);
    const stacks = new Map();
    const shared = (value) => aliases.has(value) || !affected.has(value);
    for (const {parent, key, value, stack, target} of edges) {
      if (affected.has(parent) || (!target && !affected.has(value))) continue;
      if (!target && !copies.has(value))
        cloneGraph(value, {
          copies,
          edgeCopies: scoped,
          sharedCopies: {
            has: shared,
            get: (value) =>
              aliases.get(value) || (shared(value) ? value : undefined),
          },
          compilationContext: context.compilation,
          location: nodeLocation(parent, options),
          detail: 'publishing syntax source aliases',
          stackLayers: nativeStacks.layers,
          materialize,
        });
      const replacement = target || copies.get(value);
      if (stack) stacks.set(parent, {value, replacement});
      else remap(parent, key, replacement, context);
    }
    // Install all projected prototypes before deciding where a stack lives.
    cloneGraph.publishStacks(stacks, {
      save(record, restore) {
        // Restoring property descriptors cannot undo private receiver state.
        rememberNode(record, context).restoreStack ??= restore;
      },
      install(record, layer) {
        remap(record, prototype, layer, context);
        syntaxOwners.set(layer, syntaxOwners.get(record));
      },
    });
    return copies;
  }
  // Validation and composition can both materialize a provider that edits
  // an earlier registration. Choose once for both aliases and coordinates.
  function selectPublishers() {
    for (const entry of occurrences) {
      const {node, type} = entry;
      if (type !== 'Mixin' && type !== 'Block') continue;
      entry.publisher = locations.rootFor(node, type);
      const registry = locations.roots.get(node);
      if (type !== 'Mixin' || !registry || registry === retained) continue;
      if (displaced.has(registry)) {
        // An implicit root only becomes a publisher at the end of the pass.
        entry.publisher ??= registry;
        continue;
      }
      const target = entry.publisher === retained ? retained : undefined;
      if (!references.has(registry)) references.set(registry, new Map());
      const groups = references.get(registry);
      if (!groups.has(target)) groups.set(target, []);
      groups.get(target).push(node);
    }
  }
  return {
    fields,
    // The validator captures coordinates and incoming fields on occurrences.
    add() {},
    attachment: attachments.add,
    occurrence(entry) {
      occurrences.push(entry);
    },
    publish(context) {
      const view = retained
        ? locations.publicationSources(retained)
        : {sources: options.sources};
      selectPublishers();
      const names = view.carrierNames?.get(retained);
      const copies = projectSyntax(context, view.sources);
      const inherited = new WeakSet();
      for (const entry of occurrences) {
        if (entry.role === 'MixinParameter') continue;
        const {node: original, coordinates, type} = entry;
        const node = copies?.get(original) || original;
        const own = entry.publisher;
        // Extractable declarations and reaccepted outputs from this root
        // follow its new map even when only a source override changed.
        if (
          own &&
          (own === retained ||
            displaced.has(own) ||
            (surviving.has(own) && state.rootDeclarations.has(original))) &&
          original !== root &&
          (type === 'Mixin' ||
            (type === 'Block' &&
              hasGeneratedSource(
                original,
                retained,
                coordinates?.filename,
                locations.readOrigins,
              )))
        )
          remap(node, sourceRegistry, view.sources, context);
        // Project descendants exactly when their final publisher received
        // the replacement map. An independently attached child can still
        // retain the previous registry and its original local coordinates.
        if (original !== root) {
          if (own) {
            if (
              Object.getOwnPropertyDescriptor(node, sourceRegistry)?.value !==
              view.sources
            )
              continue;
          } else if (!inherited.has(entry.parent)) continue;
        }
        inherited.add(entry);
        const filename = names?.get(coordinates?.filename);
        remap(node, 'filename', filename, context);
        if (type === 'Block') {
          const remember = (location) => rememberNode(location, context);
          if (sourceRegistries.isGeneratedBinding(original, retained))
            sourceRegistries.bindGeneratedSource(node, view.sources, remember);
          sourceRegistries.acceptGeneratedAllocation(
            node,
            view.sources,
            filename ?? coordinates?.filename,
            remember,
            coordinates?.filename,
            undefined,
            locations.readOrigins,
          );
        }
        if (type === 'Text' && names)
          sourceRegistries.remapScalarBody(node, names, (location) =>
            rememberNode(location, context),
          );
      }
      return view.sources;
    },
    publishOrigins(context) {
      // A writable registry can replace a frozen origin table in place.
      if (!replacedTables.size) return;
      locations.readOrigins(retained);
      locations.refreshEntries();
      selectPublishers();
      projectSyntax(context, retained);
    },
  };
}

function canCarrySources(node) {
  const carrier = Object.getOwnPropertyDescriptor(node, sourceRegistry);
  return carrier
    ? carrier.configurable || carrier.writable
    : Object.isExtensible(node);
}

function writeSourceRegistry(node, sources) {
  const descriptor = Object.getOwnPropertyDescriptor(node, sourceRegistry);
  Object.defineProperty(
    node,
    sourceRegistry,
    descriptor && !descriptor.configurable
      ? {value: sources}
      : {
          configurable: true,
          writable: true,
          enumerable: descriptor?.enumerable ?? false,
          value: sources,
        },
  );
}

function retainBlockSources(node, sources, locations, parent) {
  writeSourceRegistry(node, sources);
  locations.add(node, 'Block', parent);
}

function hasGeneratedSource(record, registry, filename, readOrigins) {
  const token = Object.getOwnPropertyDescriptor(record, generatedOutput)?.value;
  return (
    token &&
    sourceRegistries.hasGeneratedToken(registry, filename, token, readOrigins)
  );
}

// A reaccepted output inherits its original registration across copies and
// local renames. Only give it a separate publisher if freshly authored syntax
// needs a new scope. Otherwise it still follows replacements of the root map.
function syntaxSources(node, records, parents, locations, context) {
  return locations.syntaxSources(
    node,
    records,
    context.sourceState.completedSources,
    {
      remember: (location) => rememberNode(location, context),
      publish(record, registry, declaration) {
        // Only Blocks publish. If a direct declaration body needs a private
        // map, put its original node inside a transparent Block.
        let block = record;
        if (declaration) {
          block = {type: 'Block', nodes: [record], ...nodeCoordinates(record)};
          rememberNode(declaration, context);
          writeFilterField(declaration, 'block', block);
          context.inputs.project(declaration, 'block', block);
          context.inputs.wrap(block, declaration);
          const children = context.ownedNodes.get(declaration);
          children[children.indexOf(record)] = block;
          context.ownedNodes.set(block, [record]);
          parents.set(block, declaration);
          parents.set(record, block);
        } else rememberNode(record, context);
        locations.roots.set(block, registry);
        retainBlockSources(block, registry, locations, parents.get(block));
        context.inputs.project(block, sourceRegistry, registry);
        return block;
      },
      project(record, role, names) {
        const filename = names.get(record.filename);
        if (filename !== undefined) {
          rememberNode(record, context);
          writeFilterField(record, 'filename', filename);
          context.inputs.project(record, 'filename', filename);
        }
        if (role === 'Text')
          sourceRegistries.remapScalarBody(record, names, (location) =>
            rememberNode(location, context),
          );
      },
    },
  );
}

function assertCanRetainSources(root, node, options) {
  if (
    canCarrySources(root) ||
    (Object.isExtensible(options.sources) &&
      root[sourceRegistry] === options.sources)
  )
    return;
  throw error(
    'INVALID_AST',
    'Cannot retain generated sources on the filter root',
    nodeLocation(node, options),
  );
}

// A callback can run another public pass on the same registry. Keep the
// writer of each live key until its pass finishes, including when a deleted
// name is reused for an independent registration.
const pendingSourceWrites = new WeakMap();

function rememberSourceWrite(target, entry) {
  let writes = pendingSourceWrites.get(target);
  if (!writes) pendingSourceWrites.set(target, (writes = new Map()));
  writes.set(entry.identity, entry);
  entry.targets.push(target);
}

function finishSourceWrites(state, rollback = false) {
  for (let index = state.entries.length - 1; index >= 0; index--) {
    const entry = state.entries[index];
    const {sources, identity} = entry;
    for (const target of entry.targets) {
      const writes = pendingSourceWrites.get(target);
      if (writes?.get(identity) !== entry) continue;
      writes.delete(identity);
      if (!writes.size) pendingSourceWrites.delete(target);
      if (!rollback) continue;
      if (target === sources) {
        if (!sourceRegistries.hasPhysicalSource(sources, identity))
          Reflect.deleteProperty(sources, identity);
        sourceRegistries.forgetScalarInput(sources, identity);
      } else {
        Reflect.deleteProperty(target, identity);
        sourceRegistries.rememberTerminal(target, identity);
      }
    }
    if (rollback) sourceRegistries.markChanged(sources);
  }
}

function restoreSourceState(state) {
  finishSourceWrites(state, true);
  for (let index = state.originDescriptors.length - 1; index >= 0; index--) {
    const record = state.originDescriptors[index];
    // Another public filter pass can commit to this same registry from a
    // callback. Leave its active table and independently registered keys live.
    if (
      Object.getOwnPropertyDescriptor(record.sources, generatedSourceOrigins)
        ?.value !== record.origins ||
      Reflect.ownKeys(record.origins).some(
        (key) => !record.previous || !Object.hasOwn(record.previous, key),
      )
    )
      continue;
    if (record.descriptor) {
      // A callback can make the installed descriptor permanent. As for
      // key deletion above, continue restoring the other registrations
      // and keep the failure that caused this rollback.
      Reflect.defineProperty(
        record.sources,
        generatedSourceOrigins,
        record.descriptor,
      );
    } else {
      Reflect.deleteProperty(record.sources, generatedSourceOrigins);
    }
  }

  Reflect.deleteProperty(state.options, 'sources');
  if (state.optionsSourcesDescriptor) {
    Object.defineProperty(
      state.options,
      'sources',
      state.optionsSourcesDescriptor,
    );
  }
}

function rememberNode(node, context) {
  const rollback = context.rollback;
  let change = rollback.changes.get(node);
  if (!change) {
    change = {
      node,
      descriptors: Object.getOwnPropertyDescriptors(node),
    };
    rollback.changes.set(node, change);
    rollback.nodes.push(change);
  }
  return change;
}

function rollbackFilterPass(context) {
  restoreBinaryInputs(context.rollback.buffers);
  for (const restore of context.rollback.prototypes?.values() || []) restore();
  for (let index = context.rollback.nodes.length - 1; index >= 0; index--) {
    const record = context.rollback.nodes[index];
    for (const key of Reflect.ownKeys(record.node)) {
      if (!Object.prototype.hasOwnProperty.call(record.descriptors, key)) {
        Reflect.deleteProperty(record.node, key);
      }
    }
    Object.defineProperties(record.node, record.descriptors);
    record.restoreStack?.();
  }
  for (let index = context.rollback.locations.length - 1; index >= 0; index--) {
    const {record, field, descriptor} = context.rollback.locations[index];
    if (descriptor) Object.defineProperty(record, field, descriptor);
    else Reflect.deleteProperty(record, field);
  }
  for (let index = context.rollback.lazyReads.length - 1; index >= 0; index--)
    context.rollback.lazyReads[index]();
  restoreSourceState(context.sourceState);
}

function readIncludeText(file, context) {
  for (let owner = file; owner !== null; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, 'str');
    if (!descriptor) continue;
    const read = descriptor.get?.[readLazySource];
    return read ? read(file, context.rollback.lazyReads) : file.str;
  }
  return undefined;
}

function rawDescriptor(file) {
  for (let owner = file; owner; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, 'raw');
    if (descriptor) return descriptor;
  }
}

function readBinaryInput(file, rollback) {
  const indexed = rollback.reads.get(file);
  if (indexed) {
    const current = rawDescriptor(file);
    const previous = indexed.descriptor;
    if (
      (!current && !previous) ||
      (current &&
        previous &&
        Object.hasOwn(current, 'value') === Object.hasOwn(previous, 'value') &&
        current.get === previous.get &&
        Object.is(current.value, previous.value))
    ) {
      if (Object.hasOwn(indexed, 'failure')) throw indexed.failure;
      return indexed.value;
    }
  }
  return file.raw;
}

function rememberBinaryInput(input, file, node, options, context) {
  const rollback = context.rollback;
  if (!Buffer.isBuffer(input)) return;
  if (rollback.files) {
    // A transfer detaches every view of the backing store, including files
    // whose callbacks have not run. Index attachments on first binary use.
    for (const owner of rollback.files) {
      let view = input;
      if (owner !== file) {
        let descriptor;
        try {
          descriptor = rawDescriptor(owner);
        } catch {
          continue;
        }
        try {
          view = owner.raw;
          rollback.reads.set(owner, {descriptor, value: view});
        } catch (failure) {
          // A proxy can intercept ordinary data properties and virtual reads
          // too. Defer the first outcome until this attachment is consumed.
          rollback.reads.set(owner, {descriptor, failure});
          continue;
        }
      }
      if (!Buffer.isBuffer(view)) continue;
      const store = backingStore.call(view);
      if (!rollback.stores.has(store)) rollback.stores.set(store, []);
      rollback.stores.get(store).push([view, owner]);
    }
    rollback.files = null;
    // Indexing the other attachments can invoke their raw getters. The
    // rollback budget and the callback both need the current publisher.
    options[filterLocations].afterCallback();
  }
  const store = backingStore.call(input);
  const views = rollback.stores.get(store) || [];
  rollback.stores.delete(store);
  views.push([input, file]);
  for (const [view, owner] of views) {
    let copy = rollback.buffers.get(view);
    if (!copy) {
      // Bound the undo copies by their individual exposed ranges.
      rollback.bytes = context.compilation.assertWithin(
        'sourceBytes',
        rollback.bytes + byteLength.call(view),
        nodeLocation(node, options),
        'saving binary filter inputs for rollback',
      );
      copy = {
        bytes: new Uint8Array(view),
        offset: byteOffset.call(view),
        files: new Set(),
      };
      rollback.buffers.set(view, copy);
    }
    copy.files.add(owner);
  }
}

function restoreBinaryInputs(buffers) {
  const detached = new Map();
  // Earlier snapshots contain the original bytes where two views overlap.
  for (const [input, record] of [...buffers].reverse()) {
    try {
      Uint8Array.prototype.set.call(input, record.bytes);
    } catch {
      // Transferring a backing store permanently detaches its old views.
      const backing = backingStore.call(input);
      if (!detached.has(backing)) detached.set(backing, []);
      detached.get(backing).push(record);
    }
  }
  for (const records of detached.values()) {
    // Only allocate the exposed ranges. Two tiny slices can be far apart in
    // an arbitrarily large caller-supplied backing store.
    const sorted = records.toSorted((a, b) => a.offset - b.offset);
    for (let first = 0; first < sorted.length; ) {
      const start = sorted[first].offset;
      let end = start + sorted[first].bytes.length;
      let next = first + 1;
      while (next < sorted.length && sorted[next].offset <= end) {
        end = Math.max(end, sorted[next].offset + sorted[next].bytes.length);
        next++;
      }
      const backing =
        next === first + 1
          ? sorted[first].bytes.buffer
          : new ArrayBuffer(end - start);
      for (let i = first; i < next; i++) {
        const record = sorted[i];
        record.replacement = Buffer.from(
          backing,
          record.offset - start,
          record.bytes.length,
        );
      }
      first = next;
    }
    for (const record of records) {
      record.replacement.set(record.bytes);
      for (const file of record.files) {
        try {
          if (rawDescriptor(file)?.set) {
            try {
              if (Reflect.set(file, 'raw', record.replacement)) continue;
            } catch {
              // A throwing setter may still have a replaceable descriptor.
            }
          }
          const own = Object.getOwnPropertyDescriptor(file, 'raw');
          if (own ? own.configurable : Object.isExtensible(file))
            writeFilterField(file, 'raw', record.replacement);
          else if (own?.writable) Reflect.set(file, 'raw', record.replacement);
        } catch {
          // A caller may supply an immutable attachment. Its transferred
          // view cannot be revived; carry on restoring the rest of the pass.
        }
      }
    }
  }
}

function registerGeneratedSource(result, name, invocation, options, state) {
  const locations = options[filterLocations];
  let current = options.sources;
  if (
    current == null ||
    (typeof current !== 'object' && typeof current !== 'function')
  ) {
    current = Object.create(null);
    options.sources = current;
  }

  const accepted = locations.readOrigins(current);
  const carrier = locations.owners.get(invocation);
  const input = locations.input(invocation);
  const inputFilename = input.filename;
  const retained = locations.sources(inputFilename, carrier).sources;
  const retainedOrigins = locations.readOrigins(retained);
  const inputOrigins = retainedOrigins || accepted || Object.create(null);
  const inputRegistry = retainedOrigins ? retained : current;
  const filename = nodeLocation(invocation, options).filename;
  let authoredOrigin = filename || inputFilename;
  const seen = new Set();
  while (
    typeof authoredOrigin === 'string' &&
    !sourceRegistries.hasPhysicalSource(inputRegistry, authoredOrigin) &&
    Object.hasOwn(inputOrigins, authoredOrigin) &&
    !seen.has(authoredOrigin)
  ) {
    seen.add(authoredOrigin);
    const next = inputOrigins[authoredOrigin];
    if (sourceRegistries.isTerminal(inputOrigins, authoredOrigin, next)) {
      authoredOrigin = next;
      break;
    }
    authoredOrigin = next;
  }

  // Input lookup can change the writable destination for either map.
  const {
    registry: sources,
    descriptor,
    table,
  } = locations.registrationDestination(current);
  if (current !== sources) state.replacements.set(current, accepted);
  options.sources = sources;
  let origins = table;
  if (!descriptor || origins == null || !Object.isExtensible(origins)) {
    const previous = origins;
    origins = sourceRegistries.copyEntries(Object.create(null), previous);
    // A copied origin still belongs to the pass that registered it, even
    // when a nested pass made the copy and commits its own keys here.
    for (const entry of pendingSourceWrites.get(previous)?.values() || [])
      if (entry.sources === sources && Object.hasOwn(origins, entry.identity))
        rememberSourceWrite(origins, entry);
    state.originDescriptors.push({
      sources,
      previous,
      origins,
      descriptor,
    });
    Object.defineProperty(sources, generatedSourceOrigins, {
      configurable: true,
      value: origins,
    });
    sourceRegistries.markChanged(sources);
    if (state.ownedRegistries.has(sources)) state.ownedRegistries.add(origins);
  }
  state.output.add(sources);
  state.output.add(origins);

  locations.reserveOrigins(
    inputRegistry,
    inputOrigins,
    table !== accepted ? table : undefined,
  );
  const origin = filename || '<anonymous>';
  const line = input.line ?? '?';
  const column = input.column ?? '?';
  let identity;
  do {
    identity = `<filter ${name} output #${state.next++} from ${origin}:${line}:${column}>`;
  } while (
    locations.hasAuthoredFilename(identity) ||
    sourceRegistries.hasPhysicalSource(retained, identity) ||
    Object.prototype.hasOwnProperty.call(sources, identity) ||
    Object.prototype.hasOwnProperty.call(origins, identity) ||
    (retained && Object.hasOwn(retained, identity))
  );
  const entry = {sources, origins, identity, targets: []};
  state.entries.push(entry);
  rememberSourceWrite(sources, entry);
  rememberSourceWrite(origins, entry);
  writeFilterField(sources, identity, result);
  // Identity retains the immediate invocation; warning ownership uses the
  // terminal authored source even through several generated filter levels.
  writeFilterField(origins, identity, authoredOrigin);
  if (
    typeof authoredOrigin === 'string' &&
    Object.hasOwn(origins, authoredOrigin)
  )
    sourceRegistries.rememberTerminal(origins, identity, authoredOrigin);
  const token = locations.registerGenerated(identity, authoredOrigin, result);
  return {filename: identity, inputFilename, authoredOrigin, token};
}

// Build the location/source context object shared by every error() call in
// this file. Threading options through lets filterer diagnostics render the
// same ±3-line code frame the lexer/parser/linker produce: pugneum-error only
// emits the frame when `source` is a non-empty string containing the line
// (see packages/error/index.js). `options.sources` is the loader-populated
// filename→source map; `options.source` is the entry-file source.
function nodeCoordinates(node, fallback, projected) {
  const local = node?.filename;
  const filename = !local || local === projected ? fallback?.filename : local;
  const origin = filename === fallback?.filename ? fallback : undefined;
  return {
    line: node ? node.line ?? origin?.line : 0,
    column: node ? node.column ?? origin?.column : 0,
    filename: filename || '',
  };
}

function nodeLocation(node, options, missingSource) {
  const locations = options?.[filterLocations];
  const coordinates = nodeCoordinates(locations ? locations.input(node) : node);
  return locations
    ? locations.location(
        coordinates,
        locations.owners.get(node),
        undefined,
        missingSource,
      )
    : coordinates;
}

function firstBodyLocation(children, view) {
  for (const record of children) {
    const child = view(record);
    if (
      child &&
      typeof child === 'object' &&
      Number.isSafeInteger(child.line) &&
      child.line >= 1 &&
      Number.isSafeInteger(child.column) &&
      child.column >= 1 &&
      (child.type !== 'Text' || /[^\r\n]/.test(child.val || ''))
    ) {
      return record;
    }
  }
  return undefined;
}

// The third callback argument carries source identity without adding reserved
// enumerable keys to the filter's attribute bag. `invocation` identifies the
// :filter token; `body` identifies line 1 / column 1 of the callback's string
// input when it came from an indented block. Both snapshots are immutable so a
// plugin cannot alter diagnostics observed by a later stage.
function createFilterContext(node, options, context, input, serialized) {
  // Body preparation can run source readers and warning collectors in the
  // nested renderer. Select the live publisher as we capture the callback.
  // Distinguish a missing live entry from an explicit empty frame. Only
  // the former permits a forwarded body to use its saved source.
  const snapshot = {...setupLocation(node, options, null)};
  const source = snapshot.source;
  snapshot.source ??= '';
  const invocation = Object.freeze(snapshot);
  let body, filename, inputToken, authoredToken;
  const locations = options[filterLocations];
  const view = locations.input;
  const filter = view(node);
  if (filter.block) {
    const children = view(filter.block).nodes;
    const invocationOwner = locations.inputOwner(node);
    let owner, coordinates, fallback;
    const inherited =
      children.length === 1 && context && context.inputOrigins.get(children[0]);
    if (inherited && inherited.value === input && inherited.origin) {
      filename = inherited.filename;
      inputToken = inherited.inputToken;
      if (filename) {
        const carrier = locations.inputOwner(children[0]);
        owner = sourceRegistries.scalarBodyCarrier(inherited, carrier);
        const prior = inherited.authoredToken;
        if (
          prior !== undefined &&
          locations.authoredInputToken(filename, carrier, prior) === prior
        ) {
          owner = carrier;
          authoredToken = prior;
        }
        coordinates = {...inherited.origin, filename};
        fallback = inherited.origin.source;
      } else body = Object.freeze({...inherited.origin});
    } else if (
      !serialized &&
      children.every(
        (child) =>
          view(child).type === 'Text' &&
          (!context || !context.inputOrigins.has(child)),
      )
    ) {
      const start = firstBodyLocation(children, view);
      if (start !== undefined) {
        owner = locations.inputOwner(start);
        coordinates = nodeCoordinates(view(start));
        filename = coordinates.filename;
        if (filename) inputToken = locations.inputToken(filename, owner);
        if (filename && !inputToken && owner === invocationOwner)
          authoredToken = locations.authoredInputToken(filename, owner);
      }
    }
    if (coordinates) {
      // One callback reads each publisher and local key once, regardless
      // of how many identity filters the input has passed through.
      body = Object.freeze(
        owner === invocationOwner && filename === (filter.filename || '')
          ? {
              filename: invocation.filename,
              line: coordinates.line,
              column: coordinates.column,
              source: source ?? fallback ?? '',
            }
          : {...locations.location(coordinates, owner, undefined, fallback)},
      );
    }
    if (!body && children.length && typeof input === 'string') {
      body = Object.freeze({
        filename: `<filter ${filter.name} input from ${
          invocation.filename || '<anonymous>'
        }:${invocation.line}:${invocation.column}>`,
        line: 1,
        column: 1,
        source: input,
      });
    }
    // Inside one carrier keep its local key. If the input crosses a source
    // boundary, the consuming node inherits the projected name instead.
    if (filename !== undefined && owner !== invocationOwner) {
      filename = body.filename;
      inputToken = undefined;
      authoredToken = undefined;
    }
  }
  return {
    callback: Object.freeze({invocation, body}),
    filename,
    inputToken,
    authoredToken,
  };
}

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

// Getters can edit published sources during setup. Select the publisher
// after the last read, including any formatting of a bad value.
function setupLocation(node, options, missingSource) {
  options[filterLocations].afterCallback();
  return nodeLocation(node, options, missingSource);
}

function descriptorError(name, message, node, options, cause) {
  const diagnostic = error(
    'INVALID_FILTER_DESCRIPTOR',
    `Filter '${name}' ${message}`,
    setupLocation(node, options),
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
      `Filter '${name}' must declare a type (text, html, pugneum, or syntax)`,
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
      )}' (must be text, html, pugneum, or syntax)`,
      setupLocation(node, options),
    );
  }
}

function normalizeTextNewlines(value) {
  return value.replace(/\r\n|\r/g, '\n');
}

function chargeStringOutput(result, name, type, node, options, context) {
  context.compilation.charge(
    'generatedBytes',
    Buffer.byteLength(result, 'utf8'),
    nodeLocation(node, options),
    `receiving output from filter '${name}' (type ${type})`,
  );
}

function setFilterOutputType(node, type, context) {
  context.typedOutputs.add(node);
  Object.defineProperty(node, filterOutputType, {
    configurable: true,
    value: type,
  });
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

function validateArrayOutput(result, name, type, node, options) {
  if (!Array.isArray(result)) {
    throw error(
      'INVALID_FILTER_OUTPUT',
      `Filter '${name}' (type ${type}) must return an array of AST nodes`,
      nodeLocation(node, options),
    );
  }
}

// Only the document root publishes across output roles. A nested Filter
// never owns a registry on input, even when it used to be a Block. Shadow
// inherited maps as well, without evaluating a former source provider.
function retiresPublisher(node, context) {
  if (node === context.sourceState.root || !(sourceRegistry in node))
    return false;
  const descriptor = Object.getOwnPropertyDescriptor(node, sourceRegistry);
  return !descriptor || Boolean(descriptor.get || descriptor.value);
}

function assertCanRewrite(node, type, options, context) {
  const role = context.inputs.view(node).type;
  const {write, remove, lineFlag} = filterFields[role].outputs[type];
  const extensible = Object.isExtensible(node);
  function invalid(key) {
    throw error(
      'INVALID_AST',
      `Cannot rewrite ${role} field '${key}' in place`,
      nodeLocation(node, options),
    );
  }
  for (const key of lineFlag in node ? [...write, lineFlag] : write) {
    const descriptor = Object.getOwnPropertyDescriptor(node, key);
    if (
      descriptor
        ? !descriptor.configurable && !descriptor.writable
        : !extensible
    )
      invalid(key);
  }
  // An in-place transaction must be able to restore each deleted field.
  for (const key of remove) {
    const descriptor = Object.getOwnPropertyDescriptor(node, key);
    if (descriptor && (!descriptor.configurable || !extensible)) invalid(key);
  }
  for (const key of filterFields.outputAnnotations) {
    const descriptor = Object.getOwnPropertyDescriptor(node, key);
    if (descriptor ? !descriptor.configurable : !extensible && key in node)
      invalid(String(key));
  }
  if (retiresPublisher(node, context) && !canCarrySources(node))
    invalid(String(sourceRegistry));
  if (!extensible && (type === 'text' || type === 'html'))
    invalid('output type');
}

function writeFilterField(node, key, value) {
  const descriptor = Object.getOwnPropertyDescriptor(node, key);
  if (descriptor && !descriptor.configurable)
    Object.defineProperty(node, key, {value});
  else
    Object.defineProperty(node, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
    });
}

function rewriteFilter(node, type, value, context, {location, accepted} = {}) {
  const role = context.inputs.view(node).type;
  const {remove, lineFlag} = filterFields[role].outputs[type];
  const scalar = type === 'text' || type === 'html';
  // A consumed invocation can return through a later syntax callback.
  // Remove inputs now so reuse follows ordinary property lookup and writes.
  rememberNode(node, context);
  for (const key of remove)
    if (!Reflect.deleteProperty(node, key))
      throw new TypeError("Cannot delete filter field '" + key + "'");
  // An own null shadows annotations inherited from a previous output.
  for (const key of filterFields.outputAnnotations)
    if (key in node)
      Object.defineProperty(node, key, {configurable: true, value: null});
  if (lineFlag in node) writeFilterField(node, lineFlag, undefined);
  if (retiresPublisher(node, context)) writeSourceRegistry(node, undefined);
  writeFilterField(node, 'type', scalar ? 'Text' : 'Block');
  writeFilterField(node, scalar ? 'val' : 'nodes', value);
  if (location)
    for (const field of locationFields)
      writeFilterField(node, field, location[field]);
  if (scalar) setFilterOutputType(node, type, context);
  context.inputs.rewritten(node, location, accepted, context.inBody);
}

function applyFilterResult(
  node,
  type,
  result,
  name,
  options,
  context,
  nodeDepth,
  mixinContext,
  invocation,
) {
  switch (type) {
    case 'text':
    case 'html':
      validateStringOutput(result, name, type, node, options);
      chargeStringOutput(result, name, type, node, options, context);
      rewriteFilter(node, type, result, context);
      break;
    case 'pugneum': {
      validateStringOutput(result, name, type, node, options);
      chargeStringOutput(result, name, type, node, options, context);
      const generated = parsePugneum(
        result,
        name,
        node,
        options,
        context.sourceState,
        mixinContext,
      );
      const ast = generated.ast;
      context.enteredFilters.get(node).generated = generated.filename;
      const locations = options[filterLocations];
      const enclosing = locations.owners.get(node);
      // Reparsed output keeps its known source even if a moved declaration
      // above it gains or loses a publisher after this invocation.
      const foreign =
        locations.dependsOnPublisher(node) ||
        (enclosing ? enclosing !== options.sources : !context.sourceState.root);
      // A writable invocation can still lack room for the private
      // registration. In that case retain the parser's own Block.
      const wrap =
        !Object.isExtensible(node) || (foreign && !canCarrySources(node));
      if (foreign || wrap)
        Object.defineProperty(ast, sourceRegistry, {
          configurable: true,
          value: options.sources,
        });
      const candidate = validateGeneratedAst(
        ast,
        name,
        type,
        node,
        options,
        context,
        nodeDepth,
        mixinContext,
      );
      context.compilation.charge(
        'astNodes',
        candidate.records.size + 1,
        nodeLocation(node, options),
        `accepting AST output from filter '${name}'`,
      );
      const generatedLocation = {
        filename: generated.filename,
        line: 1,
        column: 1,
      };
      acceptGeneratedOutput(ast, candidate, generatedLocation, context, false);
      // A newly parsed source belongs to this pass's registry, even inside
      // independently retained syntax. Keep the carrier on the rewritten
      // Block, or on the parser's own Block if the invocation cannot hold it.
      rewriteFilter(node, type, wrap ? [ast] : ast.nodes, context, {
        location: wrap ? undefined : generatedLocation,
        accepted: candidate.accepted,
      });
      Object.defineProperty(wrap ? ast : node, generatedOutput, {
        configurable: true,
        value: generated.token,
      });
      if (!wrap)
        sourceRegistries.rememberFilterInput(
          node,
          generated.inputFilename,
          enclosing || options.sources,
          locations.readOrigins,
        );
      // A declaration can leave its enclosing Block through assembly or
      // inter-stage edits. Keep its provider and authored input together.
      for (const [record, role] of candidate.records) {
        if (role !== 'Mixin' || record.call) continue;
        Object.defineProperty(record, sourceRegistry, {
          configurable: true,
          value: options.sources,
        });
        // Sharing a registry with an unrelated Block does not make that
        // Block the owner of this declaration.
        if (!enclosing && !foreign && !wrap)
          context.sourceState.rootDeclarations.add(record);
        // This binding was installed after preflight. A later callback can
        // still move the registry before the declaration leaves this pass.
        locations.bindDeclaration(record, options.sources);
        sourceRegistries.rememberFilterInput(
          record,
          generated.authoredOrigin,
          enclosing || options.sources,
          locations.readOrigins,
        );
      }
      if (foreign && !wrap)
        retainBlockSources(node, options.sources, locations);
      if (foreign || wrap)
        sourceRegistries.bindGeneratedSource(
          wrap ? ast : node,
          options.sources,
          (location) => rememberNode(location, context),
        );
      break;
    }
    case 'syntax': {
      validateArrayOutput(result, name, type, node, options);
      const fields = new Map();
      const registries = new Set();
      const locations = options[filterLocations];
      // Only coordinate inheritance compares the pre-copy bindings. Reads
      // after acceptance always use the live publisher in the accepted tree.
      const bindings = new WeakMap();
      const parents = new WeakMap();
      const syntax = {
        fields,
        registries,
        bindings,
        attachments: syntaxAttachments(),
        parents,
        filename: invocation.filename,
        local: (carrier) =>
          locations.sameSource(node, bindings.get(carrier) || carrier),
      };
      const validate = (output, schemaFields) =>
        validateGeneratedAst(
          output,
          name,
          type,
          node,
          options,
          context,
          nodeDepth,
          mixinContext,
          schemaFields,
          schemaFields && registries,
          syntax,
        );
      const candidate = validate(result, fields);
      context.compilation.charge(
        'astNodes',
        candidate.records.size + 1,
        nodeLocation(node, options),
        `accepting AST output from filter '${name}'`,
      );
      // Annotation fields such as a mixin parameter's coordinates are
      // first read when planning the owned copy. They are still supplied
      // by the syntax callback and can change the invocation's provider.
      try {
        syntax.projection = syntaxProjection(
          result,
          candidate.records,
          fields,
          syntax.attachments,
        );
      } catch (cause) {
        throw invalidGeneratedAst(cause, name, type, node, options);
      }
      locations.afterCallback();
      const {ast, records, inheritLocation, accepted} = acceptGeneratedOutput(
        result,
        candidate,
        node,
        context,
        validate,
        syntax,
      );
      locations.addSyntax(records, parents);
      // A local key identifies a source only inside its publisher. Restore
      // projected echoes and fill missing coordinates under the same binding.
      // Parameter locations are annotations in their declaration's scope.
      for (const [record, role] of records) {
        const scope = role === 'MixinParameter' ? parents.get(record) : record;
        if (syntax.local(locations.owners.get(scope)))
          inheritLocation(record, invocation.filename);
      }
      const sources = syntaxSources(node, records, parents, locations, context);
      const wrap =
        sources &&
        (node === context.sourceState.root || !canCarrySources(node));
      const block = wrap
        ? {
            type: 'Block',
            nodes: ast,
            ...nodeCoordinates(context.inputs.view(node)),
          }
        : node;
      if (wrap) ownRecord(context.ownedNodes, block, node);
      rewriteFilter(node, type, wrap ? [block] : ast, context, {accepted});
      if (wrap) context.inputs.wrap(block, node);
      if (sources) {
        retainBlockSources(block, sources, locations, wrap ? node : undefined);
        sourceRegistries.bindGeneratedSource(block, sources, (location) =>
          rememberNode(location, context),
        );
      }
      break;
    }
    default:
      // validateFilterType runs before every applyFilterResult call, so this
      // is unreachable in normal flow; guard it so the dispatcher is
      // self-defending if a new call path forgets that ordering.
      throw error(
        'INVALID_FILTER_TYPE',
        `Filter '${name}' has unknown type '${type}' (must be text, html, pugneum, or syntax)`,
        nodeLocation(node, options),
      );
  }
}

// Re-lex/re-parse a pugneum-type filter's output into AST nodes. The whole
// options object is threaded through (overriding only the per-source bits) so
// that lexer/parser options such as `warnings` reach this re-lex the same way
// they reach the loader's re-lex of included files. lexer/parser are required
// lazily so a build using no pugneum/syntax filters never loads them.
//
// When this structured result remains in the AST, reference/footnote/toc nodes
// reach the document-level resolve pass that runs after filtering. A structured
// inner result is instead checked and serialized by getBodyAsTypedValue before that
// pass; document-global constructs are rejected at that explicit boundary. A
// loader construct (include/extends/raw-include) cannot be resolved downstream
// because loading already ran. Both this parsed tree and direct syntax output
// pass through validateGeneratedAst before insertion.
function parsePugneum(result, name, node, options, sourceState, mixinContext) {
  const lex = require('pugneum-lexer');
  const parse = require('pugneum-parser');
  const generated = registerGeneratedSource(
    result,
    name,
    node,
    options,
    sourceState,
  );
  // The parser pushes its own frames. Its inherited state needs only the
  // nearest kind for `given` and an enclosing definition for variables/slots.
  const nearest = mixinContext.nearest;
  const seed = nearest ? [nearest] : [];
  if (nearest === 'call' && mixinContext.insideDefinition) seed.unshift('def');
  const reopts = Object.assign({}, options, {
    filename: generated.filename,
    mixinContext: seed,
    source: result,
  });
  const tokens = lex(result, reopts);
  return {ast: parse(tokens, reopts), ...generated};
}

function enterFilter(node, name, options, context) {
  const location = nodeLocation(node, options);
  const cycleStart = context.filterStack.findIndex(
    (entry) => entry.name === name,
  );
  if (cycleStart !== -1) {
    const chain = context.filterStack
      .slice(cycleStart)
      .map((entry) => entry.name)
      .concat(name);
    throw error(
      'FILTER_CYCLE',
      'Filter expansion cycle detected: ' + chain.join(' -> '),
      location,
    );
  }

  const depth = context.filterStack.length + 1;
  try {
    context.compilation.assertWithin(
      'filterDepth',
      depth,
      location,
      'expanding filter chain ' +
        context.filterStack
          .map((entry) => entry.name)
          .concat(name)
          .join(' -> '),
    );
  } catch (failure) {
    if (failure.code !== 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED') throw failure;
    throw attachCause(
      error(
        'FILTER_DEPTH_EXCEEDED',
        `Filter expansion depth exceeds maximum of ${context.compilation.limit(
          'filterDepth',
        )}: ` +
          context.filterStack
            .map((entry) => entry.name)
            .concat(name)
            .join(' -> '),
        location,
      ),
      failure,
    );
  }
  context.compilation.charge(
    'filterInvocations',
    1,
    location,
    `running filter '${name}'`,
  );
  const entry = {name, node};
  context.filterStack.push(entry);
  context.enteredFilters.set(node, entry);
}

function leaveFilter(node, context) {
  const entry = context.enteredFilters.get(node);
  if (!entry) return;
  context.enteredFilters.delete(node);
  // A syntax result can still refer to any active generated ancestor.
  if (entry.generated)
    context.sourceState.completedSources.add(entry.generated);
  const removed = context.filterStack.pop();
  if (removed !== entry) {
    throw new Error('Internal filter expansion stack mismatch');
  }
}

function runIncludeFilter(
  resolved,
  name,
  input,
  attrs,
  node,
  options,
  context,
) {
  enterFilter(node, name, options, context);
  try {
    const result = runFilter(
      resolved,
      name,
      input,
      attrs,
      options,
      createFilterContext(node, options).callback,
    );
    validateStringOutput(result, name, resolved.type, node, options);
    chargeStringOutput(result, name, resolved.type, node, options, context);
    return {type: resolved.type, value: result};
  } finally {
    leaveFilter(node, context);
  }
}

function finalizeTypedFilterOutput(node, context) {
  const type = node[filterOutputType];
  if (type === undefined) return;
  Reflect.deleteProperty(node, filterOutputType);
  context.typedOutputs.delete(node);
  const retained = context.inputs.output.get(node);
  const nested = retained?.get('type') === 'Text';
  if (!nested && node.type !== 'Text')
    throw new Error('Internal typed filter output is not a Text node');
  const text = nested ? retained.get('val') : node.val;
  const html = type === 'text' ? escapeFilterText(text) : text;
  if (nested) {
    // Serialization sees the finalized value. If a callback already
    // repurposed the record, a fresh attachment must see the caller's edit.
    retained.set('val', html);
    if (
      Object.getOwnPropertyDescriptor(node, 'type')?.value !== 'Text' ||
      Object.getOwnPropertyDescriptor(node, 'val')?.value !== text
    )
      return;
  }
  if (type === 'text') {
    node.val = html;
    Object.defineProperty(node, literalText, {
      configurable: true,
      value: {html, text},
    });
  }
  // A finalized Text node may be used directly in a later filter body.
  // Its own coordinates describe the invocation, never the input string.
  const input = context.inputOrigins.get(node);
  Object.defineProperty(node, scalarBody, {
    configurable: true,
    value: input?.origin ? {...input, html, identity: Symbol()} : null,
  });
}

function hasSourceChanges(context, options) {
  return (
    context.sourceState.entries.length ||
    (context.sourceState.retained &&
      options[filterLocations].physicalOverlayChanged())
  );
}

// Filtering preserves invocation identities, including when a Filter becomes a
// Text or Block. Perform those mutations under the filterer's own rollback
// transaction instead of a generic walker callback, where structure is changed
// through replacement controllers. Both schema checks retain the depth bound.
function transformFilterTree(
  ast,
  before,
  after,
  parents,
  mixins,
  context,
  options,
  rootCall,
) {
  const validation = {
    allowAliases: false,
    compilationContext: context.compilation,
    locate: options[filterLocations].preflight,
    maxDepth: walk.MAX_AST_DEPTH,
  };
  const {view} = context.inputs;
  if (!rootCall) walk.validate(context.inputs.tree(ast), validation);

  function visit(record) {
    before(record, view(record));
    const node = view(record);
    parents.push(record);
    mixins.enter(node);
    try {
      switch (node.type) {
        case 'Block':
        case 'NamedBlock':
          for (const child of node.nodes) visit(child);
          break;
        case 'Include':
          visit(node.block);
          visit(node.file);
          break;
        case 'Extends':
          visit(node.file);
          break;
        case 'RawInclude':
          for (const child of node.filters) visit(child);
          visit(node.file);
          break;
        case 'FileReference':
          if (node.ast != null) visit(node.ast);
          break;
        case 'Footnotes':
          for (const definition of node.definitions)
            visit(view(definition).block);
          break;
        case 'Filter':
        case 'Mixin':
        case 'Tag':
        case 'InterpolatedTag':
        case 'BlockComment':
        case 'ReferenceLink':
        case 'ReferenceImage':
        case 'FootnoteRef':
        case 'Given':
          if (node.block != null) visit(node.block);
          break;
      }
    } finally {
      parents.pop();
      mixins.leave(node);
    }
    after(record);
  }

  visit(ast);
  // Nested consumers still choose the transition for each input. At the
  // document boundary, validate and project the final escaped values.
  if (rootCall)
    for (const node of context.typedOutputs)
      finalizeTypedFilterOutput(node, context);
  const projection =
    rootCall &&
    rootSourceProjection(context.sourceState, context.inputs.output);
  if (projection) {
    validation[Symbol.for('pugneum.collectValidatedObjects')] = projection;
    // A read-only root can finish without publishing a new map. Capture
    // additional ownership fields only for an actual projection.
    const fields = hasSourceChanges(context, options)
      ? collectCloneFields
      : collectValidatedFields;
    validation[fields] = projection.fields;
  } else if (rootCall && context.inputs.retainedCoordinates)
    validation[collectValidatedFields] = context.inputs.output;
  walk.validate(rootCall ? ast : context.inputs.tree(ast), validation);
  return projection;
}

function applyFilters(ast, filters, options, context) {
  const rootCall = !context;
  if (!context) {
    options = Object.assign({}, options || {});
    const fields = new WeakMap();
    const readRoot = (key) =>
      ast && typeof ast === 'object'
        ? cloneGraph.readField(ast, key, fields)
        : undefined;
    if (options.filename === undefined) options.filename = readRoot('filename');
    const overlay = options.sources;
    // A mixin's registry is a reference to a Block elsewhere in this tree.
    // Resolve it through the validated edges, even for a standalone mixin.
    const sourceRoot = readRoot('type') === 'Mixin' ? undefined : ast;
    const retained = sourceRoot && sourceRoot[sourceRegistry];
    const remapRoot =
      retained &&
      ((overlay && retained !== overlay) || !Object.isExtensible(retained));
    if (retained) {
      // Both an independent overlay and a read-only retained map require
      // a new root registry. Project the existing declarations in either case.
      // Keep the overlay live for physical writes by filtered includes.
      options.sources = remapRoot ? sourceRegistries.merge() : retained;
    }
    const compilation = error.getCompilationContext(options);
    delete options.compilationLimits;
    options.compilationContext = compilation;
    if (options.warnings !== undefined) {
      options.warnings = compilation.wrapWarnings(options.warnings);
    }
    const ownedNodes = new WeakMap();
    const files = [];
    const ownedRegistries = new WeakSet();
    const inputs = filterInputs(fields);
    const locations = sourceRegistries.trackLocations(
      ast,
      options,
      (record, key, accepted) => {
        const value =
          record === sourceRoot && key === sourceRegistry
            ? retained
            : cloneGraph.readField(
                record,
                key,
                accepted || inputs.fields(record),
              );
        // During input validation the tracker can observe the table as soon
        // as it receives the binding. Syntax candidates acquire ownership
        // separately, once their actual copies have been selected.
        if (accepted === fields && key === sourceRegistry && value)
          ownedRegistries.add(value);
        return value;
      },
      // Reusing a retained map for output does not make it an explicit
      // downstream override of independently retained fragments.
      overlay ?? null,
      (registry, table) => {
        if (ownedRegistries.has(registry) && typeof table === 'object')
          ownedRegistries.add(table);
      },
    );
    locations.input = inputs.view;
    Object.defineProperty(options, filterLocations, {value: locations});
    // Save fixed receivers at admission. Whether they need projection can
    // only be established after all callbacks and registrations have run.
    const sourceState = createSourceState(
      options,
      sourceRoot,
      retained,
      ownedRegistries,
    );
    // A saved input belongs to the Text value accepted at preflight.
    // Keep this snapshot separate from the final, rewritten graph.
    walk.validate(ast, {
      allowAliases: false,
      compilationContext: compilation,
      locate: locations.preflight,
      maxDepth: walk.MAX_AST_DEPTH,
      [collectValidatedFields]: fields,
      [Symbol.for('pugneum.collectValidatedObjects')]: {
        attachment: inputs.attachment,
        add(record, role, parent) {
          inputs.add(record, role, parent);
          locations.add(
            record,
            remapRoot && record === ast ? 'Block' : role,
            parent,
            fields,
          );
          ownRecord(ownedNodes, record, parent);
          if (filterFields[role]?.outputs) sourceState.fixed.add(record);
          if (role === 'FileReference') files.push(record);
        },
      },
    });
    context = {
      baseDepth: 0,
      inputs,
      compilation,
      enteredFilters: new WeakMap(),
      filterStack: [],
      typedOutputs: new Set(),
      inputOrigins: new WeakMap(),
      mixinContext: trackMixinContext(
        normalizeMixinContext(options.mixinContext),
      ),
      ownedNodes,
      sourceState,
      rollback: {
        nodes: [],
        changes: new WeakMap(),
        lazyReads: [],
        locations: [],
        buffers: new Map(),
        reads: new WeakMap(),
        files,
        stores: new Map(),
        bytes: 0,
      },
    };
    // A validated input getter may have edited a publisher visited earlier.
    // Refresh once before traversal starts charging work against its frames.
    locations.refreshEntries();
  }
  const parents = [];
  const mixinContext = context.mixinContext;
  try {
    const projection = transformFilterTree(
      ast,
      function (node, input) {
        context.compilation.charge(
          'astNodes',
          1,
          nodeLocation(node, options),
          'applying filters to AST nodes',
        );
        const nodeDepth = context.baseDepth + parents.length;
        if (input.type === 'Filter') {
          const {name} = input;
          handleNestedFilters(
            input,
            filters,
            options,
            context,
            nodeDepth,
            mixinContext,
          );
          const attrs = getAttributes(node, options);
          const resolved = resolveFilter(name, filters, node, options);
          // Both lookups can run user code. Resolve the body and invocation
          // against the publishers still live after the last getter.
          options[filterLocations].afterCallback();
          validateFilterType(resolved, name, node, options);
          assertCanRewrite(node, resolved.type, options, context);
          if (resolved.type === 'pugneum' && context.sourceState.root)
            assertCanRetainSources(context.sourceState.root, node, options);
          // Nested callbacks and descriptor lookups can change the original
          // invocation after we first read it. Reapply its accepted fields
          // while retaining the compiler's rewrites of the physical children.
          const body = getBodyAsTypedValue(
            context.inputs.view(node),
            options,
            context,
            resolved.type,
            mixinContext,
          );
          const text = transitionFilterInput(body, resolved.type);
          const {callback, ...origin} = createFilterContext(
            node,
            options,
            context,
            text,
            body.serialized,
          );
          attrs.filename = callback.invocation.filename;
          enterFilter(node, name, options, context);
          const result = runFilter(
            resolved,
            name,
            text,
            attrs,
            options,
            callback,
          );
          consumeFilterInputs(node, options, context);
          applyFilterResult(
            node,
            resolved.type,
            result,
            name,
            options,
            context,
            nodeDepth,
            mixinContext,
            callback.invocation,
          );
          options[filterLocations].rewritten(node);
          if (resolved.type === 'text' || resolved.type === 'html') {
            const scalar = {
              value: result,
              origin: result === text ? callback.body : undefined,
              ...origin,
            };
            context.inputOrigins.set(node, scalar);
            options[filterLocations].retainScalar(node, scalar);
          }
        } else if (input.type === 'RawInclude' && input.filters.length) {
          assertCanRewrite(node, 'text', options, context);
          // Source order [a, b, c] applies right-to-left: c (innermost) wraps the
          // file content, then b, then a (outermost), matching nested `:` order.
          const invocations = input.filters.map((record) => {
            const invocation = context.inputs.view(record);
            return {
              name: invocation.name,
              attrs: invocation.attrs,
              filename: invocation.filename ?? input.filename,
              line: invocation.line ?? input.line,
              column: invocation.column ?? input.column,
            };
          });
          for (const invocation of invocations)
            options[filterLocations].add(invocation, 'IncludeFilter', node);
          const innermostIndex = invocations.length - 1;
          const descriptors = new Array(invocations.length);
          for (let index = innermostIndex; index >= 0; index--) {
            const invocation = invocations[index];
            descriptors[index] = resolveFilter(
              invocation.name,
              filters,
              invocation,
              options,
            );
          }
          // The innermost filter reads the file; its `binary` flag chooses raw
          // bytes vs decoded text. Each later filter consumes the previous result.
          const file = input.file;
          const innermost = descriptors[innermostIndex];
          let typed = {
            type: null,
            value: innermost.binary
              ? readBinaryInput(file, context.rollback)
              : normalizeTextNewlines(readIncludeText(file, context)),
          };
          context.compilation.assertWithin(
            'filterDepth',
            invocations.length,
            setupLocation(node, options),
            'applying include filter chain',
          );
          for (let index = innermostIndex; index >= 0; index--) {
            const f = invocations[index];
            const resolved = descriptors[index];
            const filterAttrs = getAttributes(f, options);
            filterAttrs.filename = file.fullPath;
            options[filterLocations].afterCallback();
            validateIncludeFilterType(resolved, f.name, f, options);
            if (index === innermostIndex && resolved.binary)
              rememberBinaryInput(typed.value, file, f, options, context);
            typed = runIncludeFilter(
              resolved,
              f.name,
              transitionFilterInput(typed, resolved.type),
              filterAttrs,
              f,
              options,
              context,
            );
          }
          consumeFilterInputs(node, options, context);
          rewriteFilter(node, typed.type, typed.value, context);
          options[filterLocations].rewritten(node);
          context.inputOrigins.set(node, {value: typed.value});
        }
      },
      function (node) {
        leaveFilter(node, context);
      },
      parents,
      mixinContext,
      context,
      options,
      rootCall,
    );
    if (rootCall) {
      let published;
      if (
        context.sourceState.root &&
        hasSourceChanges(context, options) &&
        ast[sourceRegistry] !== options.sources
      ) {
        assertCanRetainSources(ast, ast, options);
        const sources = projection
          ? projection.publish(context)
          : options.sources;
        rememberNode(ast, context);
        const carrier = Object.getOwnPropertyDescriptor(ast, sourceRegistry);
        Object.defineProperty(ast, sourceRegistry, {
          configurable: carrier?.configurable ?? true,
          writable: true,
          value: sources,
        });
        published = sources;
      } else if (projection) projection.publishOrigins(context);
      if (published) sourceRegistries.publishAuthoredInput(ast, published);
      finishSourceWrites(context.sourceState);
    }
    return ast;
  } catch (failure) {
    if (rootCall) rollbackFilterPass(context);
    throw failure;
  }
}

// Resolve body filters before the containing callback consumes their output.
// Authored pipeless bodies contain only Text; structured generated bodies can
// contain filters at any position or depth.
function handleNestedFilters(
  node,
  filters,
  options,
  context,
  nodeDepth,
  mixinContext,
) {
  const {view} = context.inputs;
  if (
    node.block &&
    view(node.block).nodes.some((child) => view(child).type !== 'Text')
  ) {
    applyFilters(node.block, filters, options, {
      ...context,
      inBody: true,
      baseDepth: nodeDepth + 1,
      mixinContext,
    });
  }
}

function validateIncludeFilterType(resolved, name, node, options) {
  validateFilterType(resolved, name, node, options);
  if (resolved.type !== 'text' && resolved.type !== 'html') {
    throw error(
      'INVALID_FILTER_TYPE',
      `Filter '${name}' has type '${resolved.type}' which cannot be used with include (only text and html are valid)`,
      nodeLocation(node, options),
    );
  }
}

function runFilter(resolved, name, input, attrs, options, context) {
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
  options[filterLocations].afterCallback();
  return result;
}

// A filter result keeps its semantic type until the next edge. Text remains
// unescaped across text->text transitions and is escaped exactly once before
// crossing into html/structured output. Structured values serialize as HTML at
// their explicit string boundary. This prevents a later html filter from
// erasing an inner text promise without double-encoding repeated text stages.
function transitionFilterInput(typed, targetType) {
  const segments = typed.segments || [typed];
  if (segments.length === 1 && segments[0].type === null) {
    return segments[0].value;
  }
  return segments
    .map((segment) => {
      if (segment.type === 'text' && targetType !== 'text') {
        return escapeFilterText(segment.value);
      }
      return segment.value;
    })
    .join('');
}

function appendTypedValue(segments, value) {
  for (const segment of value.segments || [value]) {
    const previous = segments.at(-1);
    if (previous && previous.type === segment.type) {
      previous.value += segment.value;
    } else {
      segments.push({type: segment.type, value: segment.value});
    }
  }
}

function getBodyAsTypedValue(node, options, context, targetType, mixinContext) {
  if (!node.block) return {type: null, value: ''};
  const {view} = context.inputs;
  const block = view(node.block);
  function takeText(child) {
    const type = child[filterOutputType] || null;
    const html = view(child).val;
    if (!context.inputOrigins.has(child) && Object.hasOwn(child, scalarBody)) {
      context.inputOrigins.set(
        child,
        sourceRegistries.savedScalarBody(child, html) ?? null,
      );
    }
    const literal = !type && targetType === 'text' && child[literalText];
    // Previously finalized scalar output still has its original display text.
    // An edited node or a structure-to-HTML boundary keeps the current value.
    // The edge consumes the original typed value. A subsequent syntax
    // callback can transfer this same record back into the document.
    if (type) finalizeTypedFilterOutput(child, context);
    return {
      type,
      value: literal && literal.html === html ? literal.text : html,
    };
  }
  const {isFootnoteBody} = block;
  if (
    isFootnoteBody ||
    block.nodes.some((child) => view(child).type !== 'Text')
  ) {
    // Siblings share one lexical scope. Consume top-level text at its typed
    // edge first. Even an all-Text footnote needs the renderer's line handling.
    function structured(record) {
      // Commit the text promise on its actual destination before projecting
      // retained coordinates for the renderer.
      finalizeTypedFilterOutput(record, context);
      return view(record, structured);
    }
    const nodes = block.nodes.map((child) => {
      const input = view(child);
      if (input.type !== 'Text') return structured(child);
      return {
        type: 'Text',
        val: transitionFilterInput(takeText(child), targetType),
        isFootnoteSeparator: isFootnoteBody && input.isFootnoteSeparator,
        filename: input.filename,
        line: input.line,
        column: input.column,
      };
    });
    const body = {
      type: 'Block',
      nodes,
      isFootnoteBody,
      filename: block.filename ?? node.filename,
      line: block.line ?? node.line,
      column: block.column ?? node.column,
    };
    const carrier = options[filterLocations].owners.get(node.block);
    if (carrier) body[sourceRegistry] = carrier;
    const serialized = serializeFilterBody(
      body,
      node,
      options,
      context,
      mixinContext,
    );
    options[filterLocations].consume(body);
    return serialized;
  }
  const segments = [];
  for (const child of block.nodes) {
    appendTypedValue(segments, takeText(child));
  }
  return segments.length === 0
    ? {type: null, value: ''}
    : segments.length === 1
    ? segments[0]
    : {segments};
}

function serializeFilterBody(node, invocation, options, context, mixinContext) {
  // Any non-Text node (a Block produced by a nested pugneum/syntax filter, or
  // any other structured node) is rendered to its HTML serialization so a
  // string-consuming outer filter receives the inner output as HTML. Refuse
  // nodes whose meaning depends on the later document-wide linker pass rather
  // than letting the renderer fail on an unresolved implementation detail.
  let unresolved = null;
  let externalContext = null;
  // A temporary body keeps names allocated by the enclosing pass, including
  // collisions with physical fragments outside this serialization boundary.
  const locations = options[filterLocations];
  const enclosingDefinition = mixinContext.insideDefinition;
  const mixins = trackMixinContext();
  walk(
    node,
    function (candidate, replace, control) {
      finalizeTypedFilterOutput(candidate, context);
      if (documentResolutionTypes.has(candidate.type)) {
        unresolved = candidate;
        control.stop();
        return;
      }
      const insideDefinition = mixins.insideDefinition;
      if (
        ((candidate.type === 'Variable' || candidate.type === 'MixinBlock') &&
          !insideDefinition) ||
        (candidate.type === 'Given' && mixins.nearest !== 'def') ||
        (candidate.type === 'NamedBlock' && mixins.nearest === undefined)
      )
        externalContext = {node: candidate, role: candidate.type};
      if (!insideDefinition) {
        if (
          candidate.type === 'Mixin' &&
          candidate.call &&
          enclosingDefinition &&
          candidate.args.some((value, index) => {
            const retained =
              candidate.args[mixinArgumentInterpolation]?.[index];
            return hasInterpolation(
              retained?.value === value && typeof retained.source === 'string'
                ? retained.source
                : value,
            );
          })
        )
          externalContext = {node: candidate, role: candidate.type};
        const attrs = ['Tag', 'InterpolatedTag', 'Mixin'].includes(
          candidate.type,
        )
          ? candidate.attrs
          : null;
        for (const attr of attrs || []) {
          if (attr[attributeInterpolationResolved]) continue;
          const source =
            attr.val === attr[attributeInterpolationValue] &&
            typeof attr[attributeInterpolationSource] === 'string'
              ? attr[attributeInterpolationSource]
              : attr.val;
          if (hasInterpolation(source))
            externalContext = {node: attr, role: 'attribute interpolation'};
        }
      }
      if (externalContext) control.stop();
      else mixins.enter(candidate);
    },
    (candidate) => mixins.leave(candidate),
    {
      [Symbol.for('pugneum.collectValidatedObjects')]: locations,
      compilationContext: context.compilation,
      locate: locations.preflight,
    },
  );
  function location(record) {
    return locations.location(record, locations.owners.get(record));
  }
  if (externalContext) {
    throw error(
      'UNSUPPORTED_FILTER_CONSTRUCT',
      `Filter '${invocation.name}' cannot serialize nested ${externalContext.role} requiring its enclosing mixin; ` +
        'keep this output structured until mixin expansion',
      location(externalContext.node),
    );
  }
  if (unresolved) {
    throw error(
      'UNSUPPORTED_FILTER_CONSTRUCT',
      `Filter '${invocation.name}' cannot serialize nested ${unresolved.type} ` +
        'before document resolution; keep document-global constructs in structured output',
      location(unresolved),
    );
  }
  const render = require('pugneum-renderer');
  return {
    type: 'html',
    serialized: true,
    value: render(node, {
      // No enclosing bindings are needed at this point, but escaped call
      // arguments still follow their eventual mixin evaluation context.
      [Symbol.for('pugneum.enclosingMixinCall')]: enclosingDefinition,
      [Symbol.for('pugneum.sourceLocations')]: locations.forSerialization(node),
      compilationContext: options && options.compilationContext,
      warnings: options && options.warnings,
      filename: (options && options.filename) || node.filename,
      source: options && options.source,
      sources: options && options.sources,
    }),
  };
}

function hasInterpolation(source) {
  return (
    typeof source === 'string' &&
    Array.from(source.matchAll(/(\\*)#\{[-a-zA-Z_?]+\}/g)).some(
      (match) => match[1].length % 2 === 0,
    )
  );
}

function getAttributes(node, options) {
  const view = options[filterLocations].input;
  const input = view(node);
  const attrs = Object.create(null);
  const sources = Object.create(null);
  Object.defineProperty(attrs, filterAttributeSources, {value: sources});
  (input.attrs || []).forEach(function (record) {
    const attr = view(record);
    attrs[attr.name] = attr.val;
    delete sources[attr.name];
    if (
      attr.val === attr[attributeInterpolationValue] &&
      typeof attr[attributeInterpolationSource] === 'string'
    ) {
      sources[attr.name] = {
        value: attr.val,
        source: attr[attributeInterpolationSource],
      };
    }
  });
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
    hasOptions = Object.prototype.hasOwnProperty.call(
      filterOptions,
      input.name,
    );
    if (hasOptions) selected = filterOptions[input.name];
  } catch (cause) {
    throw invalidFilterOptions(
      node,
      options,
      `could not read options for '${input.name}': ${thrownDetail(cause)}`,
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
      `could not inspect options for '${input.name}': ${thrownDetail(cause)}`,
      cause,
    );
  }
  if (!optionsAreObject) {
    throw invalidFilterOptions(
      node,
      options,
      `options for '${input.name}' must be an object-like option bag`,
    );
  }

  try {
    Object.assign(attrs, selected);
    // An explicit option replaces authored provenance, even if its cooked
    // value happens to equal the old value. Inspect descriptors, not getters.
    for (const key of Object.keys(sources)) {
      if (Object.getOwnPropertyDescriptor(selected, key)?.enumerable)
        delete sources[key];
    }
  } catch (cause) {
    throw invalidFilterOptions(
      node,
      options,
      `could not copy options for '${input.name}': ${thrownDetail(cause)}`,
      cause,
    );
  }
  return attrs;
}

function invalidFilterOptions(node, options, message, cause) {
  const diagnostic = error(
    'INVALID_FILTER_OPTIONS',
    message,
    setupLocation(node, options),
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
        setupLocation(node, options),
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
          setupLocation(node, options),
        );
      }
      if (ex instanceof Error) throw ex;
      throw attachCause(
        error(
          'FILTER_LOAD_ERROR',
          `Filter '${name}' failed to resolve: ${thrownDetail(ex)}`,
          setupLocation(node, options),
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
          setupLocation(node, options),
        ),
        ex,
      );
    }
  }

  return normalizeFilterDescriptor(candidate, name, node, options);
}
