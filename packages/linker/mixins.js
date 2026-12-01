'use strict';

const makeError = require('pugneum-error');
const walk = require('pugneum-walker');
const cloneGraph = require('pugneum-walker/clone-graph');
const diagnostics = require('./diagnostics');
const {
  asciiLowerCase,
  block,
  childNamespaceMode,
  documentLeaf,
  elementContext,
  htmlContext,
  isHtmlImage,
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
const generatedSourceOrigins = Symbol.for('pugneum.generatedSourceOrigins');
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
    this.nodeTypes = options[Symbol.for('pugneum.linkerOwnership')].types;
    this.compilation = makeError.getCompilationContext(options);
    this.isolateCommentBlock = isolateCommentBlock;
    this.mixinIdentities = new WeakMap();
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
    for (const [identity, mixin] of this.mixinDeclarations) {
      if (
        !this.usedMixinDeclarations.has(identity) &&
        sourceOrigin(sources, mixin.filename) === sourceOrigin(sources, entry)
      ) {
        this.warn(
          'UNUSED_MIXIN',
          "Mixin '" + mixin.name + "' is defined but never called",
          mixin,
        );
      }
    }
  }

  expandBlock(block) {
    block.nodes = this.expandNodes(block.nodes);
    return block;
  }

  expandBody(body) {
    if (body == null) return body;
    if (body.type === 'Block') return this.expandBlock(body);
    return {
      type: 'Block',
      nodes: this.expandNode(body),
      filename: body.filename,
      line: body.line,
      column: body.column,
    };
  }

  expandNodes(nodes) {
    const expanded = [];
    for (const node of nodes) appendItems(expanded, this.expandNode(node));
    return expanded;
  }

  expandNode(node) {
    if (this.imageAlternative && discardedImageLabelTypes.has(node.type))
      return [];
    // Calls may introduce these nodes after the authored comment was isolated.
    // Lower them locally before they can register document definitions.
    if (this.commentDepth && commentLocalTypes.has(node.type)) {
      // Choose local reference labels after calls and slots have produced
      // their visible output. Declarations and endnotes remain opaque.
      if (node.type === 'ReferenceLink' || node.type === 'ReferenceImage')
        this.expandBlock(node.block);
      return [this.isolateCommentBlock(node)];
    }
    this.compilation.charge(
      'astNodes',
      1,
      this.locate(node),
      'expanding document AST nodes',
    );
    if (node.type === 'Mixin') {
      return node.call ? this.expandMixinCall(node) : this.declareMixin(node);
    }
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
      if (!this.imageAlternative)
        node.attrs = this.resolveAttributes(node.attrs);
      else if (node.type === 'Tag' || node.type === 'InterpolatedTag') {
        const element = elementContext(node, this.imageElement);
        const selected = isHtmlImage(node, element)
          ? 'alt'
          : element.namespace === 'math' && element.name === 'annotation-xml'
          ? 'encoding'
          : null;
        node.attrs = selected
          ? this.resolveAttributes(node.attrs, selected)
          : [];
      } else node.attrs = [];
    }

    switch (node.type) {
      case 'Block':
        this.expandBlock(node);
        break;
      case 'Tag':
      case 'InterpolatedTag':
        node.block = this.expandTagBody(node);
        break;
      case 'Filter':
        node.block = this.expandBody(node.block);
        break;
      case 'ReferenceLink':
      case 'ReferenceImage':
        if (node.type === 'ReferenceImage') {
          const previous = this.imageAlternative;
          const parent = this.imageElement;
          this.imageAlternative = previous || node;
          this.imageElement = parent || htmlContext;
          try {
            this.expandBlock(node.block);
          } finally {
            this.imageAlternative = previous;
            this.imageElement = parent;
          }
        } else {
          this.expandBlock(node.block);
        }
        if (this.callStack.length > 0) {
          setHidden(node, mixinEnvironment, this.callStack.at(-1).environment);
        }
        break;
      case 'BlockComment':
        // Comment-local references, footnotes, and TOCs are not part of the
        // document tree. Make them opaque before this traversal can register
        // definitions or calls from the hidden subtree.
        // An unbuffered comment is discarded without visiting its body. A
        // buffered comment uses the ordinary compiler state while producing
        // its local string, so preserve that behavior before semantic isolation.
        if (node.buffer) {
          this.commentDepth++;
          try {
            node.block = this.expandBody(node.block);
          } finally {
            this.commentDepth--;
          }
        } else node.block = this.isolateCommentBlock(node.block);
        break;
      case 'NamedBlock':
        return this.expandNamedBlock(node);
      case 'MixinBlock':
        return this.expandMixinBlock(node);
      case 'Given':
        return this.expandGiven(node);
      case 'Variable':
        return this.expandVariable(node);
      case 'Footnotes': {
        // Definition bodies render only when a reachable FootnoteRef selects
        // them. Register now and expand those bodies in first-reference order.
        const scopeCopies = new Map();
        for (const definition of node.definitions) {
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
            this.footnoteDefinitions[definition.name] = definition;
          }
        }
        break;
      }
    }

    return [node];
  }

  expandTagBody(node) {
    const parent = this.imageElement;
    if (!parent) return this.expandBody(node.block);
    const context = elementContext(node, parent);
    if (isHtmlImage(node, context)) return block(node, []);
    this.imageElement = context;
    try {
      return this.expandBody(node.block);
    } finally {
      this.imageElement = parent;
    }
  }

  resolveAttributes(attrs, selected) {
    const resolved = [];
    for (const attr of attrs) {
      if (selected && asciiLowerCase(attr.name) !== selected) continue;
      if (attr.val !== true) {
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
    if (this.callStack.length === 0) {
      this.error(
        'VARIABLE_OUTSIDE_MIXIN',
        `Variable '${name}' used outside mixin`,
        node,
      );
    }
    const environment = this.callStack.at(-1).environment;
    if (!Object.prototype.hasOwnProperty.call(environment, name)) {
      this.error('UNDEFINED_VARIABLE', `Variable '${name}' is undefined`, node);
    }
    return environment[name];
  }

  expandVariable(variable) {
    const value = this.resolveVariable(variable.name, variable);
    if (value === null) {
      if (this.imageAlternative)
        setHidden(this.imageAlternative, referenceImageAltOmitted, true);
      return [];
    }
    return [
      {
        type: 'Text',
        val: value,
        line: variable.line,
        column: variable.column,
        filename: variable.filename,
      },
    ];
  }

  declareMixin(mixin) {
    const identity = mixinIdentity(this.mixinIdentities, mixin);
    if (!this.mixinDeclarations.has(identity)) {
      this.mixinDeclarations.set(identity, mixin);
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
      identity,
      scope: this.mixinScope,
      slots: new Map(),
    };
    return [];
  }

  expandMixinCall(mixin) {
    const binding = resolveMixinBinding(
      this.mixinScope,
      mixin.name,
      this.noteBindings,
    );
    if (!binding) {
      this.error('UNDEFINED_MIXIN', `Undefined mixin '${mixin.name}'`, mixin);
    }
    const declared = binding.declaration;
    this.usedMixinDeclarations.add(binding.identity);

    if (
      (mixin.attrs && mixin.attrs.length > 0) ||
      (mixin.attributeBlocks && mixin.attributeBlocks.length > 0)
    ) {
      this.error(
        'UNSUPPORTED_MIXIN_CALL_ATTRIBUTES',
        `Attributes on a call to mixin '${mixin.name}' are not supported; ` +
          'apply classes, ids and attributes to an element inside the mixin instead',
        mixin,
      );
    }

    const rawArgs = mixin.args;
    const parameterCount = declared.args.length;
    if (rawArgs.length > parameterCount) {
      this.error(
        'MIXIN_ARGUMENT_COUNT_MISMATCH',
        `Too many arguments: mixin '${mixin.name}' declared ${parameterCount} called ${rawArgs.length}`,
        mixin,
      );
    }
    for (const frame of this.callStack) {
      if (frame.declarationIdentity === binding.identity) {
        this.error(
          'RECURSIVE_MIXIN',
          `Recursive call to mixin '${mixin.name}' detected`,
          mixin,
        );
      }
    }
    if (this.callStack.length >= MAX_MIXIN_DEPTH) {
      this.error(
        'MIXIN_STACK_OVERFLOW',
        `Mixin call stack depth exceeded ${MAX_MIXIN_DEPTH}`,
        mixin,
      );
    }
    this.compilation.charge(
      'mixinInvocations',
      1,
      this.locate(mixin),
      "expanding mixin '" + mixin.name + "'",
    );

    const environment = bindMixinParameters(
      declared,
      rawArgs,
      this.callStack.length
        ? (name) => this.resolveVariable(name, mixin)
        : null,
    );

    const projection = this.imageAlternative
      ? 'image'
      : this.commentDepth
      ? 'comment'
      : 'document';
    const slotKey = this.imageElement
      ? 'image-' + childNamespaceMode(this.imageElement)
      : projection;
    let slots = binding.slots.get(slotKey);
    if (!slots) {
      slots = inspectMixinSlots(
        binding,
        projection,
        this.imageElement || htmlContext,
        environment,
        this,
      );
      if (slots.cacheable) binding.slots.set(slotKey, slots);
    }
    let namedBlocks = null;
    let unnamedBlock = null;
    if (slots.usesNamedBlocks) {
      namedBlocks = Object.create(null);
      const unnamedNodes = [];
      if (mixin.block) {
        for (const node of callerBlockNodes(mixin.block)) {
          if (this.imageAlternative && discardedImageLabelTypes.has(node.type))
            continue;
          if (
            (node.type === 'Comment' || node.type === 'BlockComment') &&
            !node.buffer
          )
            continue;
          if (node.type === 'NamedBlock') {
            if (!(node.name in namedBlocks)) namedBlocks[node.name] = [];
            namedBlocks[node.name].push(node);
          } else if (slots.usesUnnamedBlock) {
            unnamedNodes.push(node);
          } else {
            this.error(
              'UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
              `Content outside named blocks in call to mixin '${mixin.name}' which uses named blocks`,
              node,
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
      namedBlocks,
      suppliedBlockNames: new Set(Object.keys(namedBlocks || {})),
      unnamedBlock,
      callerScope,
      calleeScope,
    });
    this.mixinScope = calleeScope;
    try {
      const discarded = slots.usesNamedBlocks
        ? discardedMixinBodies(declared.block, this.callStack.at(-1))
        : undefined;
      return this.expandBody(
        this.cloneAst(
          declared.block,
          mixin,
          "materializing mixin '" + mixin.name + "'",
          discarded,
        ),
      ).nodes;
    } finally {
      this.mixinScope = callerScope;
      this.callStack.pop();
    }
  }

  cloneAst(value, node, detail, discarded) {
    return cloneAst(
      value,
      undefined,
      this.mixinIdentities,
      this.compilation,
      this.locate(node),
      detail,
      discarded,
      this.nodeTypes,
    );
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
              target.type === 'Block' ? target.nodes : [target],
              mixinBlock,
              'materializing an unnamed mixin block',
            ),
          )
        : [];
    });
  }

  expandGiven(given) {
    if (this.callStack.length === 0) {
      this.error('GIVEN_OUTSIDE_CALL', 'Given used outside mixin call', given);
    }
    const frame = this.callStack.at(-1);
    return frame.suppliedBlockNames.has(given.name)
      ? this.expandNodes(
          this.cloneAst(
            given.block.nodes,
            given,
            "materializing given block '" + given.name + "'",
          ),
        )
      : [];
  }

  expandNamedBlock(namedBlock) {
    if (this.callStack.length === 0) {
      namedBlock.nodes = this.expandNodes(namedBlock.nodes);
      return [namedBlock];
    }

    const frame = this.callStack.at(-1);
    if (!frame.namedBlocks) {
      return this.expandNodes(namedBlock.nodes);
    }
    const callerBlocks = frame.namedBlocks[namedBlock.name];
    if (!callerBlocks) return this.expandNodes(namedBlock.nodes);

    delete frame.namedBlocks[namedBlock.name];
    let base = {nodes: namedBlock.nodes, scope: 'callee'};
    const prepends = [];
    const appends = [];
    try {
      for (const callerBlock of callerBlocks) {
        const fragment = {nodes: callerBlock.nodes, scope: 'caller'};
        switch (callerBlock.mode) {
          case 'replace':
            base = fragment;
            prepends.length = 0;
            appends.length = 0;
            break;
          case 'append':
            appends.push(fragment);
            break;
          case 'prepend':
            prepends.push(fragment);
            break;
          default:
            this.error(
              'UNKNOWN_BLOCK_MODE',
              `Unknown block mode '${callerBlock.mode}'`,
              callerBlock,
            );
        }
      }

      const result = [];
      for (let index = prepends.length - 1; index >= 0; index--) {
        appendItems(result, this.expandFragment(prepends[index], namedBlock));
      }
      appendItems(result, this.expandFragment(base, namedBlock));
      for (const fragment of appends) {
        appendItems(result, this.expandFragment(fragment, namedBlock));
      }
      return result;
    } finally {
      frame.namedBlocks[namedBlock.name] = callerBlocks;
    }
  }

  expandFragment(fragment, namedBlock) {
    const nodes = this.cloneAst(
      fragment.nodes,
      namedBlock,
      "materializing named mixin block '" + namedBlock.name + "'",
    );
    if (fragment.scope !== 'caller') return this.expandNodes(nodes);
    return this.withCallerScope(() => this.expandNodes(nodes));
  }

  validateNamedBlocks(declared, callerBlocks, declaredNames) {
    for (const name of Object.keys(callerBlocks)) {
      if (!declaredNames.has(name)) {
        this.error(
          'UNEXPECTED_NAMED_BLOCK',
          `Mixin '${declared.name}' does not define named block '${name}'`,
          callerBlocks[name][0],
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
      const definition = this.footnoteDefinitions[names[index]];
      if (!definition || this.expandedFootnotes.has(definition)) continue;
      this.expandedFootnotes.add(definition);
      const savedStack = this.callStack;
      const savedScope = this.mixinScope;
      this.callStack = definition[mixinCallStack]
        ? definition[mixinCallStack].slice()
        : [];
      this.mixinScope = definition[mixinBindingScope] || this.rootMixinScope;
      this.noteBindings = new WeakMap();
      try {
        this.expandBlock(definition.block);
      } finally {
        this.callStack = savedStack;
        this.mixinScope = savedScope;
        this.noteBindings = null;
      }
      collectFootnoteRefs(definition.block, enqueue);
    }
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

function inspectMixinSlots(
  binding,
  projection,
  inheritedElement,
  environment,
  expander,
  active = new Set(),
  sites,
) {
  const scope = createMixinScope(binding.scope);
  const namedBlockNames = new Set();
  let usesUnnamedBlock = false;
  let cacheable = true;
  active.add(binding.declaration);

  function resolveEncoding(attr) {
    if (typeof attr.val !== 'string') return attr.val;
    return resolveRetainedInterpolation(attr.val, attr, (name) => {
      // A parameter can change whether child image bodies expose slots.
      cacheable = false;
      return environment[name] ?? null;
    });
  }

  function insertionParent(parent) {
    // Resolve the namespace selector before the yield or call changes scope.
    if (parent.namespace !== 'math' || parent.name !== 'annotation-xml')
      return parent;
    const mode = childNamespaceMode(
      parent,
      parent === inheritedElement ? undefined : resolveEncoding,
    );
    return {
      ...parent,
      attrs: [{name: 'encoding', val: mode === 'html' ? 'text/html' : ''}],
    };
  }
  function recordSite(name, context, parent) {
    if (!sites) return;
    if (!sites.has(name)) sites.set(name, new Map());
    parent = insertionParent(parent);
    const mode = context === 'image' ? childNamespaceMode(parent) : context;
    sites.get(name).set(mode, {context, parent});
  }
  function inspect(node, context, parent) {
    if (sites)
      expander.compilation.charge(
        'astNodes',
        1,
        expander.locate(node),
        'inspecting forwarded mixin slots',
      );
    switch (node.type) {
      case 'MixinBlock':
        usesUnnamedBlock = true;
        recordSite(null, context, parent);
        break;
      case 'NamedBlock':
      case 'Block':
        if (node.type === 'NamedBlock') {
          namedBlockNames.add(node.name);
          recordSite(node.name, context, parent);
        }
        for (const child of node.nodes) inspect(child, context, parent);
        break;
      case 'Mixin': {
        if (!node.call) {
          scope.bindings[node.name] = {declaration: node, scope};
          break;
        }
        if (!node.block) break;
        const callee =
          context === 'image' &&
          resolveMixinBinding(scope, node.name, expander.noteBindings);
        const yielded = new Map();
        let inner;
        if (
          callee &&
          !active.has(callee.declaration) &&
          active.size < MAX_MIXIN_DEPTH
        ) {
          // The available namespace can change with a helper's lexical
          // binding, its arguments, or the location of each rendered yield.
          cacheable = false;
          const args = bindMixinParameters(
            callee.declaration,
            node.args,
            (name) => environment[name] ?? null,
          );
          inner = inspectMixinSlots(
            callee,
            context,
            insertionParent(parent),
            args,
            expander,
            active,
            yielded,
          );
        }
        for (const contribution of callerBlockNodes(node.block)) {
          const named =
            contribution.type === 'NamedBlock' &&
            (!inner || inner.usesNamedBlocks);
          const positions = inner
            ? yielded.get(named ? contribution.name : null)?.values() || []
            : [{context, parent}];
          for (const position of positions) {
            if (named) {
              for (const child of contribution.nodes)
                inspect(child, position.context, position.parent);
            } else inspect(contribution, position.context, position.parent);
          }
        }
        break;
      }
      case 'Footnotes':
        if (context === 'document')
          for (const definition of node.definitions)
            inspect(definition.block, context, parent);
        break;
      case 'BlockComment':
        if (node.buffer && context !== 'image')
          inspect(node.block, 'comment', htmlContext);
        break;
      case 'ReferenceImage':
        inspect(
          node.block,
          context === 'comment' ? 'comment' : 'image',
          context === 'image' ? parent : htmlContext,
        );
        break;
      case 'Tag':
      case 'InterpolatedTag': {
        const element =
          context === 'image'
            ? elementContext(
                node,
                parent,
                parent === inheritedElement ? undefined : resolveEncoding,
              )
            : parent;
        if (context !== 'image' || !isHtmlImage(node, element))
          inspect(node.block, context, element);
        break;
      }
      case 'Given':
      case 'Filter':
      case 'ReferenceLink':
      case 'Include':
        if (node.type === 'Given') namedBlockNames.add(node.name);
        if (node.block) inspect(node.block, context, parent);
        break;
    }
  }
  inspect(binding.declaration.block, projection, inheritedElement);
  active.delete(binding.declaration);
  return {
    cacheable,
    namedBlockNames,
    usesNamedBlocks: namedBlockNames.size > 0,
    usesUnnamedBlock,
  };
}

function collectFootnoteRefs(ast, enqueue) {
  walk(ast, function (node) {
    if (node.type === 'BlockComment' || node.type === 'Footnotes') return false;
    enqueue(node);
    if (documentLeaf(node)) return false;
  });
}

function appendItems(target, items) {
  for (const item of items) target.push(item);
}

// Select defaults before making per-call owned copies. Capability discovery
// still sees the complete declaration. Nested calls/declarations and deferred
// footnotes select their own bodies when they execute in their lexical scope.
function discardedMixinBodies(block, frame) {
  const discarded = new WeakSet();
  const activeSlots = new Set();
  function inspect(node) {
    if (
      node.type === 'Mixin' ||
      node.type === 'Footnotes' ||
      node.type === 'BlockComment'
    )
      return;
    if (node.type === 'Given' && !frame.suppliedBlockNames.has(node.name)) {
      discarded.add(node.block);
      return;
    }
    const contributions =
      node.type === 'NamedBlock' &&
      !activeSlots.has(node.name) &&
      frame.namedBlocks &&
      frame.namedBlocks[node.name];
    if (
      contributions &&
      contributions.some((part) => part.mode === 'replace')
    ) {
      discarded.add(node);
      return;
    }
    if (contributions) activeSlots.add(node.name);
    if (node.type === 'Block' || node.type === 'NamedBlock') {
      for (const child of node.nodes) inspect(child);
    } else if (
      [
        'Tag',
        'InterpolatedTag',
        'Filter',
        'ReferenceLink',
        'ReferenceImage',
        'Given',
        'Include',
      ].includes(node.type) &&
      node.block
    )
      inspect(node.block);
    if (contributions) activeSlots.delete(node.name);
  }
  inspect(block);
  return discarded;
}

function createMixinScope(parent) {
  return {bindings: Object.create(null), parent};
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

// Includes and structured filters introduce transparent Block wrappers. Tags
// and nested calls remain content owned by their enclosing caller fragment.
function* callerBlockNodes(block) {
  if (block.type !== 'Block') {
    yield block;
    return;
  }
  for (const node of block.nodes) {
    if (node.type === 'Block') yield* callerBlockNodes(node);
    else yield node;
  }
}

function resolveMixinBinding(scope, name, noteBindings) {
  while (scope) {
    const bindings = noteBindings?.get(scope) || scope.bindings;
    if (name in bindings) return bindings[name];
    scope = scope.parent;
  }
}

function mixinIdentity(identities, mixin) {
  let identity = identities.get(mixin);
  if (!identity) {
    identity = {};
    identities.set(mixin, identity);
  }
  return identity;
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

function sourceOrigin(sources, filename) {
  const origins = sources && sources[generatedSourceOrigins];
  return typeof filename === 'string' &&
    origins &&
    Object.hasOwn(origins, filename)
    ? origins[filename]
    : filename;
}

function cloneAst(
  value,
  copies,
  mixinIdentities,
  compilation,
  location,
  detail,
  discarded,
  nodeTypes,
) {
  return cloneGraph(value, {
    copies,
    compilationContext: compilation,
    location,
    detail,
    extensible: (source) => nodeTypes.has(source),
    // Nested declarations and call contributions are immutable templates.
    // Their selected output receives its own copy when that call executes.
    reference: (source, key) =>
      key === 'block' && nodeTypes.get(source) === 'Mixin',
    copied(source, copy) {
      const type = nodeTypes.get(source);
      if (nodeTypes.has(source)) nodeTypes.set(copy, type);
      if (type === 'Mixin' && source.call === false)
        mixinIdentities.set(copy, mixinIdentity(mixinIdentities, source));
    },
    property(source, key, descriptor) {
      if (discarded && key === 'nodes' && discarded.has(source))
        descriptor.value = [];
      return true;
    },
  });
}
