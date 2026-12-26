'use strict';

const {MAX_AST_DEPTH} = require('pugneum-walker');
const {asciiLowerCase} = require('pugneum-renderer/markup');
const diagnostics = require('./diagnostics');
const {
  validateMixinCall,
  bindMixinParameters,
  variableFrom,
  resolveRetainedInterpolation,
  splitCallerBlock,
  discardedImageLabelTypes,
  createMixinScope,
  resolveMixinBinding,
  selectedParts,
} = require('./mixin-slots');
const {
  attributeInterpolationSource,
  attributeInterpolationValue,
  mixinEnvironment,
  referenceImageAltOmitted,
  appendItems,
  block,
  elementContext,
  footnoteBodyContext,
  htmlContext,
  isHtmlImage,
  copySyntax,
  text,
} = require('./nodes');

const commentLocalTypes = new Set([
  'ReferenceLink',
  'ReferenceImage',
  'FootnoteRef',
  'References',
  'Footnotes',
  'Toc',
]);

module.exports = expandMixinInstances;

// Discover document features as each selected body is expanded. References
// in unused mixins, ignored caller blocks and dead notes never enter the queue.
function expandMixinInstances(ast, options, isolateCommentBlock) {
  const expander = new MixinExpander(options, isolateCommentBlock);
  expander.expandBlock(ast);
  const reachableFootnotes = expander.expandReachableFootnotes();
  for (const frame of expander.deferredCalls) expander.validateSlots(frame);
  return {
    ...expander.features,
    reachableFootnotes,
    unusedMixins: [...expander.mixinDeclarations].filter(
      (mixin) =>
        !expander.usedMixinDeclarations.has(mixin) &&
        diagnostics.context(mixin, options).filename === options.filename,
    ),
  };
}

class MixinExpander {
  constructor(options, isolateCommentBlock) {
    this.options = options;
    this.compilation = options.compilationContext;
    this.isolateCommentBlock = isolateCommentBlock;
    this.mixinDeclarations = new Set();
    this.usedMixinDeclarations = new Set();
    this.mixinScope = createMixinScope(null);
    this.noteBindings = null;
    this.callStack = [];
    this.expansionDepth = 0;
    this.features = {
      references: false,
      toc: false,
      footnotes: false,
      scopes: [],
      scopeFor: new WeakMap(),
      inactiveRefs: new WeakSet(),
    };
    this.documentScope = this.createDocumentScope();
    this.element = htmlContext;
    this.footnoteRefs = [];
    this.deferredCalls = [];
    this.commentDepth = 0;
    this.imageAlternative = null;
    this.imageElement = null;
  }

  createDocumentScope(template, parent) {
    const {scopes, scopeFor} = this.features;
    const scope = {
      template,
      parent,
      prefix: template ? 'template-' + scopes.length + '-' : '',
      reached: new Map(),
    };
    scopes.push(scope);
    if (template) scopeFor.set(template, scope);
    return scope;
  }

  locate(node) {
    return diagnostics.context(node, this.options);
  }

  error(code, message, node) {
    diagnostics.error(code, message, node, this.options);
  }

  expandBlock(block) {
    block.nodes = this.expandNodes(block.nodes);
    return block;
  }

  expandBody(body) {
    if (body == null) return body;
    return this.expandBlock(body.type === 'Block' ? body : block(body, [body]));
  }

  expandNodes(nodes) {
    if (!nodes.length) return nodes;
    // Slots can nest deeply even when they emit no wrapper elements.
    if (++this.expansionDepth > MAX_AST_DEPTH)
      this.error(
        'NESTING_TOO_DEEP',
        'Template expansion exceeds maximum depth of ' + MAX_AST_DEPTH,
        nodes[0],
      );
    const expanded = [];
    for (const node of nodes) appendItems(expanded, this.expandNode(node));
    this.expansionDepth--;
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
    switch (node.type) {
      case 'Mixin':
        return node.call ? this.expandMixinCall(node) : this.declareMixin(node);
      case 'NamedBlock':
        return this.expandNamedBlock(node);
      case 'MixinBlock':
        return this.expandMixinBlock(node);
      case 'Given':
        return this.expandGiven(node);
      case 'Variable':
        return this.expandVariable(node);
    }
    if (
      ['Tag', 'Toc', 'ReferenceLink', 'ReferenceImage', 'Filter'].includes(
        node.type,
      ) &&
      node.attrs?.length
    ) {
      if (!this.imageAlternative)
        node.attrs = this.resolveAttributes(node.attrs);
      else if (node.type === 'Tag') {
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
        node.nodes = this.expandNodes(node.nodes);
        break;
      case 'Tag':
        node.block = this.imageElement
          ? this.expandImageTagBody(node)
          : this.expandElementBody(node);
        break;
      case 'Filter':
        node.block = this.expandBody(node.block);
        break;
      case 'Toc':
        this.features.toc = true;
        this.documentScope.headings ??= [];
        this.features.scopeFor.set(node, this.documentScope);
        break;
      case 'FootnoteRef':
        this.features.footnotes = true;
        this.features.scopeFor.set(node, this.documentScope);
        if (!this.element.childrenLive || this.element.inNoscript)
          this.features.inactiveRefs.add(node);
        this.footnoteRefs.push(node);
        break;
      case 'References':
        this.features.references = true;
        break;
      case 'ReferenceLink':
      case 'ReferenceImage':
        this.features.references = true;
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
          // A resolved reference link wraps its label in an anchor.
          this.expandElementBody({type: 'Tag', name: 'a', block: node.block});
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
            node.block = this.expandBody(node.block);
          } finally {
            this.commentDepth--;
          }
        } else {
          node.block = this.isolateCommentBlock(node.block);
        }
        break;
      case 'Footnotes': {
        this.features.footnotes = true;
        if (this.documentScope.definitions)
          this.error(
            'DUPLICATE_FOOTNOTES_BLOCK',
            'Only one footnotes block is allowed per page or HTML template',
            node,
          );
        this.features.scopeFor.set(node, this.documentScope);
        // Save lexical bindings once for all the definitions in this block.
        const copies = new Map();
        const capture = (scope) =>
          snapshotMixinScope(scope, copies, this.noteBindings);
        const scope = capture(this.mixinScope);
        // A reached note can yield into any enclosing call. Share the slots
        // it encounters, but capture the bindings and available blocks here.
        const stack = this.callStack.map((frame) => {
          frame.deferValidation = true;
          return {
            ...frame,
            namedBlocks: Object.assign(Object.create(null), frame.namedBlocks),
            callerScope: capture(frame.callerScope),
          };
        });
        this.documentScope.bindings = {
          scope,
          stack,
          context: footnoteBodyContext(this.element),
        };
        const definitions = new Map();
        this.documentScope.definitions = definitions;
        for (const definition of node.definitions) {
          if (!/^[a-zA-Z0-9_-]+$/.test(definition.name))
            this.error(
              'INVALID_FOOTNOTE_NAME',
              "Footnote name '" +
                definition.name +
                "' contains invalid characters (only a-z, A-Z, 0-9, -, _ allowed)",
              definition,
            );
          if (definitions.has(definition.name))
            this.error(
              'DUPLICATE_FOOTNOTE',
              "Duplicate footnote '" + definition.name + "'",
              definition,
            );
          definitions.set(definition.name, definition);
        }
        break;
      }
    }

    return [node];
  }

  expandElementBody(node) {
    const parent = this.element;
    const outer = this.documentScope;
    const context = elementContext(node, parent);
    if (
      !this.commentDepth &&
      context.live &&
      context.namespace === 'html' &&
      context.name === 'template'
    ) {
      this.documentScope = this.createDocumentScope(node, outer);
      this.element = htmlContext;
    } else this.element = context;
    try {
      return this.expandBody(node.block);
    } finally {
      this.element = parent;
      this.documentScope = outer;
    }
  }

  expandImageTagBody(node) {
    const parent = this.imageElement;
    const context = elementContext(node, parent);
    if (isHtmlImage(node, context)) return block(node, []);
    const environment = this.callStack.at(-1)?.environment;
    this.imageElement = annotationContext(context, () => {
      node.attrs = projectedEncoding(node.attrs, (value, attr) =>
        resolveRetainedInterpolation(value, attr, (name) =>
          variableFrom(environment, name, attr, this.options),
        ),
      );
      return node.attrs;
    });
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
        const value = resolveRetainedInterpolation(
          String(attr.val),
          attr,
          (name) => this.resolveVariable(name, attr),
        );
        Reflect.deleteProperty(attr, attributeInterpolationSource);
        Reflect.deleteProperty(attr, attributeInterpolationValue);
        if (value === null) continue;
        attr.val = value;
      }
      resolved.push(attr);
      if (selected) break;
    }
    return resolved;
  }

  resolveVariable(name, node) {
    return variableFrom(
      this.callStack.at(-1)?.environment,
      name,
      node,
      this.options,
    );
  }

  expandVariable(variable) {
    const value = this.resolveVariable(variable.name, variable);
    if (value === null) {
      if (this.imageAlternative)
        setHidden(this.imageAlternative, referenceImageAltOmitted, true);
      return [];
    }
    return [text(variable, value)];
  }

  declareMixin(mixin) {
    this.mixinDeclarations.add(mixin);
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
    bindings[mixin.name] = {declaration: mixin, scope: this.mixinScope};
    return [];
  }

  expandMixinCall(mixin) {
    const location = mixin;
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
    this.usedMixinDeclarations.add(declared);

    validateMixinCall(mixin, declared, this.callStack, (code, message) =>
      this.error(code, message, location),
    );
    this.compilation.charge(
      'mixinInvocations',
      1,
      this.locate(location),
      "expanding mixin '" + mixin.name + "'",
    );

    const environment = bindMixinParameters(
      declared,
      mixin.args,
      this.callStack.length
        ? (name) => this.resolveVariable(name, location)
        : null,
    );

    const frame = {
      declaration: declared,
      environment,
      callerScope: this.mixinScope,
      ...splitCallerBlock(mixin.block, this.imageAlternative),
      slots: {named: new Set(), unnamed: false},
    };
    this.callStack.push(frame);
    this.mixinScope = createMixinScope(binding.scope);
    try {
      const body = this.expandBody(
        this.copySyntax(
          declared.block,
          location,
          "materializing mixin '" + mixin.name + "'",
        ),
      );
      if (mixin.block) {
        if (frame.deferValidation) this.deferredCalls.push(frame);
        else this.validateSlots(frame);
      }
      return mixinContents(body);
    } finally {
      this.mixinScope = frame.callerScope;
      this.callStack.pop();
    }
  }

  copySyntax(value, node, detail) {
    return copySyntax(
      value,
      this.compilation,
      this.locate(node),
      detail,
      // Expansion reads these templates and copies only the selected bodies.
      (child) =>
        child.type === 'Mixin' ||
        child.type === 'Given' ||
        (child.type === 'NamedBlock' &&
          this.callStack.at(-1)?.namedBlocks[child.name]),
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
      current.slots.unnamed = true;
      return current.unnamedNodes.length
        ? this.expandNodes(
            this.copySyntax(
              current.unnamedNodes,
              mixinBlock,
              'materializing an unnamed mixin block',
            ),
          )
        : [];
    });
  }

  expandGiven(given) {
    const location = given;
    if (this.callStack.length === 0) {
      this.error(
        'GIVEN_OUTSIDE_CALL',
        'Given used outside mixin call',
        location,
      );
    }
    const frame = this.callStack.at(-1);
    frame.slots.named.add(given.name);
    return given.name in frame.namedBlocks
      ? this.expandNodes(
          this.copySyntax(
            mixinContents(given.block),
            location,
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
    frame.slots.named.add(namedBlock.name);
    const callerBlocks = frame.namedBlocks[namedBlock.name];
    if (!callerBlocks) return this.expandNodes(namedBlock.nodes);

    // Suppress recursive substitution while keeping the name visible to given.
    frame.namedBlocks[namedBlock.name] = null;
    try {
      const result = [];
      for (const part of selectedParts(namedBlock, callerBlocks)) {
        const expand = () =>
          this.expandNodes(
            this.copySyntax(
              part.nodes,
              namedBlock,
              "materializing named mixin block '" + namedBlock.name + "'",
            ),
          );
        appendItems(
          result,
          part === namedBlock ? expand() : this.withCallerScope(expand),
        );
      }
      return result;
    } finally {
      frame.namedBlocks[namedBlock.name] = callerBlocks;
    }
  }

  validateSlots({declaration, namedBlocks, loose, slots}) {
    const mixinName = declaration.name;
    if (loose && slots.named.size && !slots.unnamed) {
      this.error(
        'UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
        `Content outside named blocks in call to mixin '${mixinName}' which uses named blocks`,
        loose,
      );
    }
    for (const name in namedBlocks) {
      if (!slots.named.has(name)) {
        this.error(
          'UNEXPECTED_NAMED_BLOCK',
          `Mixin '${mixinName}' does not define named block '${name}'`,
          namedBlocks[name][0],
        );
      }
    }
  }

  expandReachableFootnotes() {
    const reached = [];
    // Resolve ownership only after all sibling blocks are known. Expanding a
    // reached definition appends its own references to the same queue.
    for (const ref of this.footnoteRefs) {
      const scope = this.features.scopeFor.get(ref);
      if (!scope.owner) {
        let owner = scope;
        while (!owner.definitions && owner.parent) owner = owner.parent;
        scope.owner = owner;
      }
      const owner = scope.owner;
      const definition = owner.definitions?.get(ref.name);
      if (!definition || owner.reached.has(ref.name)) continue;
      owner.reached.set(ref.name, {
        definition,
        number: owner.reached.size + 1,
        refIds: [],
      });
      this.documentScope = owner;
      this.element = owner.bindings.context;
      this.callStack = owner.bindings.stack.slice();
      this.mixinScope = owner.bindings.scope;
      this.noteBindings = new WeakMap();
      this.expandBlock(definition.block);
      reached.push(definition);
    }
    return reached;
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
      typeof attr.val === 'string' ? resolve(attr.val, attr) : attr.val;
    if (val !== null) return [{name: attr.name, val}];
  }
  return [];
}

// An ordinary Block is just a sequence. A parsed footnote body still
// needs to decide which lines emitted content after mixin expansion.
function mixinContents(body) {
  return body.type === 'Block' && !body.isFootnoteBody ? body.nodes : [body];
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
