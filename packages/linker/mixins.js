'use strict';

const makeError = require('pugneum-error');
const {
  acceptGeneratedAllocation,
  declarationUse,
  sourceOrigin,
  remapScalarBody,
} = require('pugneum-error/source-registry');
const walk = require('pugneum-walker');
const {isFootnoteSeparator} = require('pugneum-renderer/markup');
const cloneGraph = require('pugneum-walker/clone-graph');
const diagnostics = require('./diagnostics');
const {
  inspectMixinSlots,
  callerBlockOccurrences,
  appendCallerContent,
  createMixinScope,
  resolveMixinBinding,
  selectedParts,
} = require('pugneum-walker/mixin-slots');
const {
  asciiLowerCase,
  block,
  documentLeaf,
  elementContext,
  htmlContext,
  isHtmlImage,
  mixinIdentity,
  slotChildField,
} = require('./nodes');

const attributeInterpolationSource = Symbol.for(
  'pugneum.attributeInterpolationSource',
);
const attributeInterpolationValue = Symbol.for(
  'pugneum.attributeInterpolationValue',
);
const referenceImageAltOmitted = Symbol.for('pugneum.referenceImageAltOmitted');
const attributeInterpolationResolved = Symbol.for(
  'pugneum.attributeInterpolationResolved',
);
const mixinCallStack = Symbol.for('pugneum.mixinCallStack');
const mixinBindingScope = Symbol.for('pugneum.mixinBindingScope');
const mixinEnvironment = Symbol.for('pugneum.mixinEnvironment');
const mixinArgumentInterpolation = Symbol.for(
  'pugneum.mixinArgumentInterpolation',
);
const attributeVariableNameCharacter = /[-a-zA-Z_?]/;
const MAX_MIXIN_DEPTH = 256;
const discardedImageLabelTypes = new Set([
  'Comment',
  'BlockComment',
  'FootnoteRef',
  'Footnotes',
  'References',
  'Toc',
]);
const commentLocalTypes = new Set([
  'ReferenceLink',
  'ReferenceImage',
  'FootnoteRef',
  'References',
  'Footnotes',
  'Toc',
]);

module.exports = expandMixinInstances;
expandMixinInstances.resolveRetainedInterpolation =
  resolveRetainedInterpolation;

// Lower renderer-time mixin declarations and calls into the concrete AST that
// the document-global resolver will actually see. The caller supplies an owned
// tree; declaration and caller fragments are cloned at every rendered slot so
// repeated calls and repeated yields never share mutable output nodes.
function expandMixinInstances(ast, options, isolateCommentBlock) {
  const expander = new MixinExpander(options || {}, isolateCommentBlock);
  expander.expandBlock(ast);
  expander.expandReachableFootnotes(ast);
  for (const record of expander.fixedCoordinates)
    Object.defineProperty(record, 'filename', {writable: false});
  return {
    ast,
    finish() {
      expander.warnUnusedMixins();
    },
  };
}

class MixinExpander {
  constructor(options, isolateCommentBlock) {
    this.options = options;
    const ownership = options[Symbol.for('pugneum.linkerOwnership')];
    this.ownership = ownership;
    this.compilation = makeError.getCompilationContext(options);
    this.isolateCommentBlock = isolateCommentBlock;
    this.mixinIdentities = ownership.mixinIdentities;
    this.fixedCoordinates = ownership.fixedCoordinates;
    this.callerSources = new WeakMap();
    this.childSite = (node, parent) => {
      const template = ownership.templates?.get(node);
      if (template) return template.paths.get(parent) ?? parent;
      return ownership.sourceRoots.has(node)
        ? ownership.sourceRoots.get(node)
        : parent;
    };
    this.callerWrapper = (wrapper, block, site) => {
      ownership.sourceRoots.set(wrapper, site);
      const filename = this.at(block, site).filename;
      if (filename !== undefined) wrapper.filename = filename;
    };
    this.mixinDeclarations = new Map();
    this.usedMixinDeclarations = new Set();
    this.rootMixinScope = createMixinScope(null);
    this.mixinScope = this.rootMixinScope;
    this.noteBindings = null;
    this.callStack = [];
    this.footnoteDefinitions = Object.create(null);
    this.expandedFootnotes = new WeakSet();
    this.commentDepth = 0;
    this.imageAlternative = null;
    this.imageElement = null;
    this.finished = false;
  }

  names(site) {
    return this.ownership.templates
      ? this.ownership.carrierNames?.get(site?.registry)
      : site;
  }

  // The incoming source follows execution, including when the same template
  // appears more than once under a single declaration or call. Diagnostics
  // can inspect a template without changing a record that survives elsewhere.
  at(node, site) {
    const original = this.ownership.sharedFilenames?.get(node);
    if (original === undefined) return node;
    const filename = this.names(site)?.get(original) ?? original;
    return filename === node.filename
      ? node
      : {line: node.line, column: node.column, filename};
  }

  project(node, site, role) {
    const location = this.at(node, site);
    if (location !== node) node.filename = location.filename;
    if (!this.ownership.sharedFilenames?.has(node)) return;
    if (role === 'Block')
      acceptGeneratedAllocation(
        node,
        this.ownership.sources,
        node.filename,
        undefined,
        this.ownership.sharedFilenames.get(node),
      );
    if (role === 'Text' && site) remapScalarBody(node, this.names(site));
  }

  // A retained, opaque body needs the same source mapping as an executed
  // body, but must not expand declarations, calls or variables.
  projectRetained(root, site) {
    if (!this.ownership.sharedFilenames) return;
    walk.validate(root, {
      [Symbol.for('pugneum.collectValidatedObjects')]: {
        occurrence: (entry, role) => {
          if (role === 'MixinParameter') return;
          const parent = entry.parent ? entry.parent.site : site;
          entry.site = entry.role ? parent : this.childSite(entry.node, parent);
          this.project(entry.node, entry.site, role);
        },
        add() {},
      },
    });
  }

  locate(node) {
    return diagnostics.context(node, diagnostics.sources(this.options));
  }

  error(code, message, node) {
    throw makeError(code, message, this.locate(node));
  }

  warn(code, message, node) {
    this.options.warnings.push(
      makeError.warning(code, message, this.locate(node)),
    );
  }

  warnUnusedMixins() {
    if (this.finished) return;
    this.finished = true;
    const entry = this.options.filename;
    const sources = this.options.sources;
    for (const [identity, {mixin, site}] of this.mixinDeclarations) {
      if (this.usedMixinDeclarations.has(identity)) continue;
      const location = this.at(mixin, site);
      const filename = location.filename;
      if (
        filename !== entry &&
        sourceOrigin(sources, filename) !== sourceOrigin(sources, entry)
      )
        continue;
      this.warn(
        'UNUSED_MIXIN',
        "Mixin '" + mixin.name + "' is defined but never called",
        location,
      );
    }
  }

  expandBlock(block, parent) {
    const site = this.childSite(block, parent);
    this.project(block, site, 'Block');
    block.nodes = this.expandNodes(block.nodes, site);
    return block;
  }

  expandBody(body, parent) {
    if (body == null) return body;
    if (body.type === 'Block') return this.expandBlock(body, parent);
    const site = this.childSite(body, parent);
    return block(this.at(body, site), this.expandNode(body, site));
  }

  expandNodes(nodes, parent) {
    const expanded = [];
    for (const node of nodes)
      appendItems(
        expanded,
        this.expandNode(node, this.childSite(node, parent)),
      );
    return expanded;
  }

  expandNode(node, site) {
    if (this.imageAlternative && discardedImageLabelTypes.has(node.type))
      return [];
    // Calls may introduce these nodes after the authored comment was isolated.
    // Lower them locally before they can register document definitions.
    if (this.commentDepth && commentLocalTypes.has(node.type)) {
      // Choose local reference labels after calls and slots have produced
      // their visible output. Declarations and endnotes remain opaque.
      if (node.type === 'ReferenceLink' || node.type === 'ReferenceImage')
        this.expandBlock(node.block, site);
      this.project(node, site);
      return [this.isolateCommentBlock(node)];
    }
    this.compilation.charge(
      'astNodes',
      1,
      this.locate(this.at(node, site)),
      'expanding document AST nodes',
    );
    switch (node.type) {
      case 'Mixin':
        return node.call
          ? this.expandMixinCall(node, site)
          : this.declareMixin(node, site);
      case 'NamedBlock':
        return this.expandNamedBlock(node, site);
      case 'MixinBlock':
        return this.expandMixinBlock(this.at(node, site));
      case 'Given':
        return this.expandGiven(node, site);
      case 'Variable':
        return this.expandVariable(node, this.at(node, site));
    }
    this.project(node, site, node.type);
    if (
      [
        'Tag',
        'InterpolatedTag',
        'ReferenceLink',
        'ReferenceImage',
        'Filter',
      ].includes(node.type) &&
      node.attrs
    ) {
      for (const attr of node.attrs) this.project(attr, site);
      if (!this.imageAlternative)
        node.attrs = this.resolveAttributes(node.attrs);
      else if (node.type === 'Tag' || node.type === 'InterpolatedTag') {
        const element = elementContext(node, this.imageElement);
        if (isHtmlImage(node, element))
          node.attrs = this.resolveAttributes(node.attrs, 'alt');
        else if (
          element.namespace !== 'math' ||
          element.name !== 'annotation-xml'
        )
          node.attrs = [];
      } else node.attrs = [];
    }

    switch (node.type) {
      case 'Block':
        node.nodes = this.expandNodes(node.nodes, site);
        break;
      case 'Tag':
      case 'InterpolatedTag':
        node.block = this.expandTagBody(node, site);
        break;
      case 'Filter':
        node.block = this.expandBody(node.block, site);
        break;
      case 'ReferenceLink':
      case 'ReferenceImage':
        if (node.type === 'ReferenceImage') {
          const previous = this.imageAlternative;
          const parent = this.imageElement;
          this.imageAlternative = previous || node;
          this.imageElement = parent || htmlContext;
          try {
            this.expandBlock(node.block, site);
          } finally {
            this.imageAlternative = previous;
            this.imageElement = parent;
          }
        } else {
          this.expandBlock(node.block, site);
        }
        if (this.callStack.length > 0) {
          setHidden(node, mixinEnvironment, this.callStack.at(-1).environment);
        }
        break;
      case 'BlockComment':
        // Comment-local references, footnotes, and TOCs are not part of the
        // document tree. Make them opaque before this traversal can register
        // definitions or calls from the hidden subtree.
        // An unbuffered comment never executes its body. A buffered
        // comment uses the ordinary compiler state while producing
        // its local string, so preserve that behavior before semantic isolation.
        if (node.buffer) {
          this.commentDepth++;
          try {
            node.block = this.expandBody(node.block, site);
          } finally {
            this.commentDepth--;
          }
        } else {
          this.projectRetained(node.block, site);
          node.block = this.isolateCommentBlock(node.block);
        }
        break;
      case 'FootnoteRef':
        if (node.block) this.projectRetained(node.block, site);
        break;
      case 'Include':
      case 'Extends':
      case 'RawInclude':
      case 'IncludeFilter':
        this.projectRetained(node, site);
        break;
      case 'References':
        for (const definition of node.definitions)
          this.project(definition, site);
        break;
      case 'Footnotes': {
        // Definition bodies render only when a reachable FootnoteRef selects
        // them. Register now and expand those bodies in first-reference order.
        const scopeCopies = new Map();
        for (const definition of node.definitions) {
          this.project(definition, site);
          setHidden(
            definition,
            mixinBindingScope,
            snapshotMixinScope(this.mixinScope, scopeCopies, this.noteBindings),
          );
          if (this.callStack.length > 0) {
            setHidden(
              definition,
              mixinCallStack,
              this.callStack.map((frame) => ({
                ...frame,
                namedBlocks:
                  frame.namedBlocks &&
                  Object.assign(Object.create(null), frame.namedBlocks),
                callerScope: snapshotMixinScope(
                  frame.callerScope,
                  scopeCopies,
                  this.noteBindings,
                ),
                calleeScope: snapshotMixinScope(
                  frame.calleeScope,
                  scopeCopies,
                  this.noteBindings,
                ),
              })),
            );
          }
          if (!(definition.name in this.footnoteDefinitions)) {
            this.footnoteDefinitions[definition.name] = {definition, site};
          }
        }
        break;
      }
    }

    return [node];
  }

  expandTagBody(node, site) {
    const parent = this.imageElement;
    if (!parent) return this.expandBody(node.block, site);
    const context = elementContext(node, parent);
    if (isHtmlImage(node, context)) return block(node, []);
    const environment = this.callStack.at(-1)?.environment;
    this.imageElement = annotationContext(context, () => {
      node.attrs = projectedEncoding(node.attrs, (value, attr) =>
        resolveRetainedInterpolation(value, attr, (name) =>
          this.variableFrom(environment, name, attr),
        ),
      );
      return node.attrs;
    });
    try {
      return this.expandBody(node.block, site);
    } finally {
      this.imageElement = parent;
    }
  }

  resolveAttributes(attrs, selected) {
    const resolved = [];
    for (const attr of attrs) {
      if (selected && asciiLowerCase(attr.name) !== selected) continue;
      if (attr.val !== true && !attr[attributeInterpolationResolved]) {
        const value = this.resolveInterpolatedValue(String(attr.val), attr);
        Reflect.deleteProperty(attr, attributeInterpolationSource);
        Reflect.deleteProperty(attr, attributeInterpolationValue);
        if (value === null) continue;
        attr.val = value;
        setHidden(attr, attributeInterpolationResolved, true);
      }
      resolved.push(attr);
      if (selected) break;
    }
    return resolved;
  }

  resolveInterpolatedValue(value, record, source) {
    return resolveRetainedInterpolation(
      value,
      record,
      (name) => this.resolveVariable(name, record),
      source,
    );
  }

  resolveVariable(name, node) {
    return this.variableFrom(this.callStack.at(-1)?.environment, name, node);
  }

  variableFrom(environment, name, node) {
    if (!environment) {
      this.error(
        'VARIABLE_OUTSIDE_MIXIN',
        `Variable '${name}' used outside mixin`,
        node,
      );
    }
    if (!Object.prototype.hasOwnProperty.call(environment, name)) {
      this.error('UNDEFINED_VARIABLE', `Variable '${name}' is undefined`, node);
    }
    return environment[name];
  }

  expandVariable(variable, location) {
    const value = this.resolveVariable(variable.name, location);
    if (value === null) {
      if (this.imageAlternative)
        setHidden(this.imageAlternative, referenceImageAltOmitted, true);
      return [];
    }
    return [
      {
        type: 'Text',
        val: value,
        line: location.line,
        column: location.column,
        filename: location.filename,
      },
    ];
  }

  declareMixin(mixin, site) {
    const identity = mixinIdentity(this.mixinIdentities, mixin);
    const use = declarationUse(identity, site?.registry);
    if (!this.mixinDeclarations.has(use)) {
      this.mixinDeclarations.set(use, {mixin, site});
    }
    let bindings = this.mixinScope.bindings;
    if (this.noteBindings) {
      // A reached note and its caller contributions may declare helpers in
      // different captured scopes. Share the registration snapshot for reads
      // and give each affected scope its own table on the first declaration.
      if (!this.noteBindings.has(this.mixinScope)) {
        this.noteBindings.set(this.mixinScope, Object.create(bindings));
      }
      bindings = this.noteBindings.get(this.mixinScope);
    }
    bindings[mixin.name] = {
      declaration: mixin,
      site,
      identity,
      use,
      scope: this.mixinScope,
      slots: new Map(),
    };
    return [];
  }

  expandMixinCall(mixin, site) {
    const location = this.at(mixin, site);
    const blockSite = this.childSite(mixin.block, site);
    const binding = resolveMixinBinding(
      this.mixinScope,
      mixin.name,
      this.noteBindings,
    );
    if (!binding) {
      this.error(
        'UNDEFINED_MIXIN',
        `Undefined mixin '${mixin.name}'`,
        location,
      );
    }
    const declared = binding.declaration;
    this.usedMixinDeclarations.add(binding.use);

    if (
      (mixin.attrs && mixin.attrs.length > 0) ||
      (mixin.attributeBlocks && mixin.attributeBlocks.length > 0)
    ) {
      this.error(
        'UNSUPPORTED_MIXIN_CALL_ATTRIBUTES',
        `Attributes on a call to mixin '${mixin.name}' are not supported; ` +
          'apply classes, ids and attributes to an element inside the mixin instead',
        location,
      );
    }

    const rawArgs = mixin.args;
    const parameterCount = declared.args.length;
    if (rawArgs.length > parameterCount) {
      this.error(
        'MIXIN_ARGUMENT_COUNT_MISMATCH',
        `Too many arguments: mixin '${mixin.name}' declared ${parameterCount} called ${rawArgs.length}`,
        location,
      );
    }
    for (const frame of this.callStack) {
      if (frame.declarationIdentity === binding.identity) {
        this.error(
          'RECURSIVE_MIXIN',
          `Recursive call to mixin '${mixin.name}' detected`,
          location,
        );
      }
    }
    if (this.callStack.length >= MAX_MIXIN_DEPTH) {
      this.error(
        'MIXIN_STACK_OVERFLOW',
        `Mixin call stack depth exceeded ${MAX_MIXIN_DEPTH}`,
        location,
      );
    }
    this.compilation.charge(
      'mixinInvocations',
      1,
      this.locate(location),
      "expanding mixin '" + mixin.name + "'",
    );

    const environment = bindMixinParameters(
      declared,
      rawArgs,
      this.callStack.length
        ? (name) => this.resolveVariable(name, location)
        : null,
    );

    const projection = this.imageAlternative
      ? 'image'
      : this.commentDepth
      ? 'comment'
      : 'document';
    const slotKey = this.imageElement || projection;
    let slots = binding.slots.get(slotKey);
    if (!slots) {
      slots = inspectMixinSlots(
        binding,
        mixin,
        projection,
        this.imageElement || htmlContext,
        environment,
        {
          document: true,
          scope: this.mixinScope,
          callStack: this.callStack,
          html: htmlContext,
          maxDepth: MAX_MIXIN_DEPTH,
          noteBindings: this.noteBindings,
          childSite: this.childSite,
          callerSources: this.callerSources,
          blockSite,
          charge: (node, site) =>
            this.compilation.charge(
              'astNodes',
              1,
              this.locate(this.at(node, site)),
              'inspecting forwarded mixin slots',
            ),
          bind: (declaration, args, outer) =>
            bindMixinParameters(
              declaration,
              args,
              (name) => outer?.[name] ?? null,
            ),
          element: (node, parent, bindings) => {
            const element = elementContext(node, parent);
            if (isHtmlImage(node, element)) return null;
            return annotationContext(element, () =>
              projectedEncoding(node.attrs, (value, attr) =>
                resolveRetainedInterpolation(
                  value,
                  attr,
                  (name) => bindings?.[name] ?? null,
                ),
              ),
            );
          },
        },
      );
      if (slots.cacheable)
        binding.slots.set(slotKey, {
          usesNamedBlocks: slots.usesNamedBlocks,
          usesUnnamedBlock: slots.usesUnnamedBlock,
          namedBlockNames: slots.namedBlockNames,
        });
    }
    let namedBlocks = null;
    let unnamedBlock = null;
    if (slots.usesNamedBlocks) {
      namedBlocks = Object.create(null);
      const unnamedNodes = [];
      if (mixin.block) {
        for (const part of callerBlockOccurrences(
          mixin.block,
          undefined,
          undefined,
          blockSite,
          this.childSite,
        )) {
          const {node, carrier} = part;
          if (this.imageAlternative && discardedImageLabelTypes.has(node.type))
            continue;
          if (
            (node.type === 'Comment' || node.type === 'BlockComment') &&
            !node.buffer
          )
            continue;
          if (node.type === 'NamedBlock') {
            appendCallerContent(
              (namedBlocks[node.name] ??= []),
              {node, carrier},
              this.callerSources,
            );
          } else if (slots.usesUnnamedBlock) {
            appendCallerContent(
              unnamedNodes,
              part,
              undefined,
              this.callerWrapper,
            );
          } else if (
            !(part.group?.lines && isFootnoteSeparator(node, node.type))
          ) {
            this.error(
              'UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
              `Content outside named blocks in call to mixin '${mixin.name}' which uses named blocks`,
              this.at(node, carrier),
            );
          }
        }
      }
      if (unnamedNodes.length > 0) {
        unnamedBlock = {type: 'Block', nodes: unnamedNodes};
      }
      this.validateNamedBlocks(declared, namedBlocks, slots.namedBlockNames);
    }

    const callerScope = this.mixinScope;
    const calleeScope = createMixinScope(binding.scope);
    this.callStack.push({
      name: mixin.name,
      declarationIdentity: binding.identity,
      environment,
      block: mixin.block,
      blockSite,
      namedBlocks,
      suppliedBlockNames: new Set(Object.keys(namedBlocks || {})),
      unnamedBlock,
      callerScope,
      calleeScope,
    });
    this.mixinScope = calleeScope;
    try {
      const body = this.expandBody(
        this.cloneAst(
          declared.block,
          location,
          "materializing mixin '" + mixin.name + "'",
          this.ownership.templates?.get(declared)?.aliases?.get(binding.site),
        ),
        binding.site,
      );
      return mixinContents(body);
    } finally {
      this.mixinScope = callerScope;
      this.callStack.pop();
    }
  }

  cloneAst(value, node, detail, substitutions) {
    const {
      types,
      sourceRegistries,
      recordCopy,
      sharedContainers,
      sourceRoots,
      sharedFilenames,
      fixedCoordinates,
      mixinIdentities,
    } = this.ownership;
    const frame = this.callStack.at(-1);
    if (!Array.isArray(value) && consumesTemplate(value, frame)) return value;
    return cloneGraph(value, {
      sourceRegistries,
      substitutions,
      compilationContext: this.compilation,
      location: this.locate(node),
      detail,
      extensible: (source) => types.has(source),
      reference: expansionReferences(value, frame, sharedContainers),
      reused(source, copy) {
        sharedContainers.add(copy);
      },
      copied(source, copy) {
        recordCopy(source, copy);
        if (sourceRoots.has(source))
          sourceRoots.set(copy, sourceRoots.get(source));
        if (sharedFilenames?.has(source))
          sharedFilenames.set(copy, sharedFilenames.get(source));
        if (fixedCoordinates.has(source)) fixedCoordinates.add(copy);
        if (types.get(source) === 'Mixin' && source.call === false)
          mixinIdentities.set(copy, mixinIdentity(mixinIdentities, source));
      },
    });
  }

  withCallerScope(callback) {
    const current = this.callStack.pop();
    const activeScope = this.mixinScope;
    this.mixinScope = current.callerScope;
    try {
      return callback(current);
    } finally {
      this.mixinScope = activeScope;
      this.callStack.push(current);
    }
  }

  expandMixinBlock(mixinBlock) {
    if (this.callStack.length === 0) {
      this.error(
        'CALL_STACK_UNDERFLOW',
        'MixinBlock used outside mixin call',
        mixinBlock,
      );
    }
    return this.withCallerScope((current) => {
      const target =
        current.namedBlocks !== null ? current.unnamedBlock : current.block;
      return target
        ? this.expandNodes(
            this.cloneAst(
              mixinContents(target),
              mixinBlock,
              'materializing an unnamed mixin block',
            ),
            current.blockSite,
          )
        : [];
    });
  }

  expandGiven(given, site) {
    const location = this.at(given, site);
    if (this.callStack.length === 0) {
      this.error(
        'GIVEN_OUTSIDE_CALL',
        'Given used outside mixin call',
        location,
      );
    }
    const frame = this.callStack.at(-1);
    return frame.suppliedBlockNames.has(given.name)
      ? this.expandNodes(
          this.cloneAst(
            mixinContents(given.block),
            location,
            "materializing given block '" + given.name + "'",
          ),
          this.childSite(given.block, site),
        )
      : [];
  }

  expandNamedBlock(namedBlock, site) {
    if (this.callStack.length === 0) {
      this.project(namedBlock, site);
      namedBlock.nodes = this.expandNodes(namedBlock.nodes, site);
      return [namedBlock];
    }

    const frame = this.callStack.at(-1);
    const callerBlocks = frame.namedBlocks?.[namedBlock.name];
    // Without a contribution, expand in place. A structural alias that
    // survives in both positions must still reach the ownership check.
    if (!callerBlocks) return this.expandNodes(namedBlock.nodes, site);

    delete frame.namedBlocks[namedBlock.name];
    try {
      const result = [];
      const fallback = {node: namedBlock, site};
      const sites = this.callerSources.get(callerBlocks);
      const contributions = callerBlocks.map((node, index) => ({
        node,
        site: sites[index],
      }));
      for (const part of selectedParts(
        fallback,
        contributions,
        (part) => part.node.mode,
      )) {
        const expand = () =>
          this.expandNodes(
            this.cloneAst(
              part.node.nodes,
              this.at(namedBlock, site),
              "materializing named mixin block '" + namedBlock.name + "'",
            ),
            part.site,
          );
        appendItems(
          result,
          part === fallback ? expand() : this.withCallerScope(expand),
        );
      }
      return result;
    } finally {
      frame.namedBlocks[namedBlock.name] = callerBlocks;
    }
  }

  validateNamedBlocks(declared, callerBlocks, declaredNames) {
    for (const name of Object.keys(callerBlocks)) {
      if (!declaredNames.has(name)) {
        this.error(
          'UNEXPECTED_NAMED_BLOCK',
          `Mixin '${declared.name}' does not define named block '${name}'`,
          this.at(
            callerBlocks[name][0],
            this.callerSources.get(callerBlocks[name])[0],
          ),
        );
      }
    }
  }

  expandReachableFootnotes(ast) {
    if (Object.keys(this.footnoteDefinitions).length === 0) return;
    const names = [];
    const enqueued = Object.create(null);
    const enqueue = (node) => {
      if (node.type === 'FootnoteRef' && !(node.name in enqueued)) {
        enqueued[node.name] = true;
        names.push(node.name);
      }
    };
    collectFootnoteRefs(ast, enqueue);

    for (let index = 0; index < names.length; index++) {
      const entry = this.footnoteDefinitions[names[index]];
      if (!entry || this.expandedFootnotes.has(entry.definition)) continue;
      const {definition, site} = entry;
      this.expandedFootnotes.add(definition);
      const savedStack = this.callStack;
      const savedScope = this.mixinScope;
      this.callStack = definition[mixinCallStack]
        ? definition[mixinCallStack].slice()
        : [];
      this.mixinScope = definition[mixinBindingScope] || this.rootMixinScope;
      this.noteBindings = new WeakMap();
      try {
        this.expandBlock(definition.block, site);
      } finally {
        this.callStack = savedStack;
        this.mixinScope = savedScope;
        this.noteBindings = null;
      }
      collectFootnoteRefs(definition.block, enqueue);
    }
  }
}

function annotationContext(element, read) {
  if (element.namespace === 'math' && element.name === 'annotation-xml')
    Object.defineProperty(element, 'attrs', {
      configurable: true,
      get() {
        const value = read();
        Object.defineProperty(element, 'attrs', {value, configurable: true});
        return value;
      },
    });
  return element;
}

function projectedEncoding(attrs, resolve) {
  for (const attr of attrs) {
    if (asciiLowerCase(attr.name) !== 'encoding') continue;
    const val =
      typeof attr.val === 'string' && !attr[attributeInterpolationResolved]
        ? resolve(attr.val, attr)
        : attr.val;
    if (val !== null) return [{name: attr.name, val}];
  }
  return [];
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

function collectFootnoteRefs(ast, enqueue) {
  walk(ast, function (node) {
    if (node.type === 'BlockComment' || node.type === 'Footnotes') return false;
    enqueue(node);
    if (documentLeaf(node)) return false;
  });
}

// An ordinary Block is just a sequence. A parsed footnote body still
// needs to decide which lines emitted content after mixin expansion.
function mixinContents(body) {
  return body.type === 'Block' && !body.isFootnoteBody ? body.nodes : [body];
}

function appendItems(target, items) {
  for (const item of items) target.push(item);
}

// These nodes are consumed without modification. Each selected part gets
// its own materialization when expansion enters the corresponding frame.
function consumesTemplate(node, frame) {
  return (
    node.type === 'Mixin' ||
    node.type === 'Given' ||
    (node.type === 'NamedBlock' && frame?.namedBlocks?.[node.name])
  );
}

// Borrow only the incoming edge that expansion will consume. Keep the
// complete graph for opaque bodies, metadata and containers that may also
// occur on a retained path. The copier preserves aliases within that graph.
function expansionReferences(root, frame, sharedContainers) {
  if (sharedContainers.has(root)) return;
  const active = new WeakSet([root]);
  return (source, key, child) => {
    if (!active.has(source)) return false;
    if (Array.isArray(source)) {
      if (
        typeof key !== 'string' ||
        !/^(0|[1-9]\d*)$/.test(key) ||
        key >= source.length
      )
        return false;
    } else if (
      slotChildField(source.type) !== key ||
      (source.type === 'BlockComment' && !source.buffer)
    )
      return false;
    if (!child) return false;
    if (!Array.isArray(child) && consumesTemplate(child, frame)) return true;
    if (!sharedContainers.has(child)) active.add(child);
    return false;
  };
}

// Deferred bodies retain the bindings visible at registration. Copy scope
// links as well as lookup tables: a saved helper may call another helper in
// its declaration scope. Keep declaration identities for usage and recursion.
function snapshotMixinScope(scope, copies, noteBindings) {
  if (!scope) return null;
  if (copies.has(scope)) return copies.get(scope);
  const snapshot = createMixinScope(null);
  copies.set(scope, snapshot);
  snapshot.parent = snapshotMixinScope(scope.parent, copies, noteBindings);
  const bindings = noteBindings?.get(scope) || scope.bindings;
  for (const name in bindings) {
    const binding = bindings[name];
    snapshot.bindings[name] = {
      ...binding,
      scope: snapshotMixinScope(binding.scope, copies, noteBindings),
    };
  }
  return snapshot;
}

function setHidden(target, key, value) {
  Object.defineProperty(target, key, {
    configurable: true,
    value,
    writable: true,
  });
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
