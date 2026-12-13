const {
  asciiLowerCase,
  compactSvg,
  emitAttributes,
  hasFootnoteContent,
  htmlVoid,
  isFootnoteSeparator,
  sanitizeCommentContent,
  svgHtmlIntegrationPoint,
} = require('./markup');
const makeError = require('pugneum-error');
const sourceRegistry = require('pugneum-error/source-registry');
const walk = require('pugneum-walker');
const {
  inspectMixinSlots,
  createMixinScope,
  resolveMixinBinding,
  callerBlockOccurrences,
  appendCallerContent,
} = require('pugneum-walker/mixin-slots');
const {readField} = require('pugneum-walker/clone-graph');
const collectValidatedFields = Symbol.for('pugneum.collectValidatedFields');
const attributeInterpolationSource = Symbol.for(
  'pugneum.attributeInterpolationSource',
);
const attributeInterpolationValue = Symbol.for(
  'pugneum.attributeInterpolationValue',
);
const mixinArgumentInterpolation = Symbol.for(
  'pugneum.mixinArgumentInterpolation',
);
const attributeInterpolationResolved = Symbol.for(
  'pugneum.attributeInterpolationResolved',
);
const attributeVariableNameCharacter = /[-a-zA-Z_?]/;
const tagNamePattern = /^[A-Za-z](?:[-:A-Za-z0-9_]*[A-Za-z0-9_])?$/;

const MAX_MIXIN_DEPTH = 256;

const upstreamNodeStages = Object.freeze(
  Object.assign(Object.create(null), {
    Extends: 'load -> link.assemble',
    Include: 'load -> link.assemble',
    FileReference: 'load -> link.assemble',
    Filter: 'filter',
    IncludeFilter: 'filter',
    References: 'link.resolve',
    ReferenceLink: 'link.resolve',
    ReferenceImage: 'link.resolve',
    Footnotes: 'link.resolve',
    FootnoteRef: 'link.resolve',
    Toc: 'link.resolve',
  }),
);

function requiredStage(node, type) {
  if (type === 'RawInclude') {
    return Array.isArray(node.filters) && node.filters.length > 0
      ? 'filter'
      : 'load -> link.assemble';
  }
  return upstreamNodeStages[type];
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

function mixinIdentity(identities, mixin) {
  let identity = identities.get(mixin);
  if (!identity) {
    identity = {};
    identities.set(mixin, identity);
  }
  return identity;
}

module.exports = compileToHTML;

function compileToHTML(ast, options) {
  return new Compiler(ast, options).compile();
}

function reserveOccurrenceFilenames(
  entries,
  start,
  locations,
  compilation,
  fields,
) {
  const seen = new WeakMap();
  const compatible = new Map();
  const pending = [];
  function reserve(entry, carrier) {
    locations.reserve(entry.coordinates?.filename, carrier);
    const input = sourceRegistry.filterInputLocation(
      entry.node,
      entry.type,
      carrier,
      readField,
      fields,
    );
    if (input) locations.reserve(input.filename, input.carrier);
  }
  function revisit(entry, carrier) {
    const expanded = entry.children ? entry : entry.reusedFrom;
    if (!expanded || expanded.carrier === carrier) return;
    const previous = expanded.carrier;
    if (compatible.get(previous)?.has(carrier)) return;
    if (!seen.has(expanded)) seen.set(expanded, new Set());
    const contexts = seen.get(expanded);
    if (contexts.has(carrier)) return;
    contexts.add(carrier);
    if (locations.mayExposeAuthoredName(previous, carrier))
      pending.push({expanded, carrier});
    else {
      if (!compatible.has(previous)) compatible.set(previous, new Set());
      compatible.get(previous).add(carrier);
    }
  }
  for (let index = start; index < entries.length; index++) {
    const entry = entries[index];
    entry.carrier =
      locations.rootFor(entry.node, entry.type) || entry.parent?.carrier;
    reserve(entry, entry.carrier);
  }
  // A skipped subtree can turn a generated filename into an authored spelling
  // in a different physical source. Only that additional work consumes budget.
  for (let index = start; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.reused) revisit(entry, entry.carrier);
  }
  while (pending.length) {
    const {expanded, carrier} = pending.pop();
    function observe(child) {
      if (locations.rootFor(child.node, child.type)) return;
      if (compilation)
        compilation.charge(
          'astNodes',
          1,
          locations.location(child.coordinates || {}, carrier),
          'collecting AST source contexts',
        );
      reserve(child, carrier);
      revisit(child, carrier);
    }
    for (const child of Object.values(expanded.children)) {
      if (Array.isArray(child)) {
        for (const item of child) observe(item);
      } else observe(child);
    }
  }
}

class Compiler {
  constructor(node, options) {
    this.options = options = options || {};
    if (
      options.warnings !== undefined &&
      (!Array.isArray(options.warnings) ||
        !Object.isExtensible(options.warnings) ||
        !Object.getOwnPropertyDescriptor(options.warnings, 'length').writable)
    ) {
      throw new TypeError('Expected "options.warnings" to be a mutable array');
    }
    this.node = node;
    this.compilation = makeError.getCompilationContext(options);
    this.fields = new WeakMap();
    this.locations =
      options[Symbol.for('pugneum.sourceLocations')] ||
      sourceRegistry.trackLocations(node, options, (record, key) =>
        readField(record, key, this.fields),
      );
    this.typeOf = (node) => readField(node, 'type', this.fields);
    this.isCall = (node) => readField(node, 'call', this.fields);
    // Validation can skip a subtree already accepted at a sufficient depth.
    // Reuse its accepted children while keeping fresh coordinates at the
    // incoming edge. A deeper validation records its own children's readings.
    const expanded = new WeakMap();
    const entries = [];
    let reserved = 0;
    const reserve = (compilation) => {
      reserveOccurrenceFilenames(
        entries,
        reserved,
        this.locations,
        compilation,
        this.fields,
      );
      reserved = entries.length;
      return entries.at(-1);
    };
    const occurrence = (entry, role) => {
      if (role === 'MixinParameter') return;
      entries.push(entry);
      if (entry.type) entry.reusedFrom = expanded.get(entry.node);
      const parent = entry.parent;
      if (!parent) this.rootOccurrence = entry;
      else {
        if (!parent.children) {
          parent.children = Object.create(null);
          expanded.set(parent.node, parent);
        }
        if (entry.field === undefined)
          (parent.children.records ??= []).push(entry);
        else if (entry.index === undefined)
          parent.children[entry.field] = entry;
        else (parent.children[entry.field] ??= [])[entry.index] = entry;
      }
    };
    this.childSite = (node, parent, field, index) => {
      const entry = parent?.occurrence;
      const child = (entry?.children || entry?.reusedFrom?.children)?.[field];
      const occurrence = index === undefined ? child : child?.[index];
      return {
        occurrence,
        carrier:
          this.locations.rootFor(node, occurrence?.type) || parent?.carrier,
      };
    };
    this.callerSources = new WeakMap();
    this.namespace = 'html';
    this.mixinIdentities = new WeakMap();
    this.mixinDeclarations = new Map();
    this.usedMixinDeclarations = new Set();
    this.rootMixinScope = createMixinScope(null);
    this.mixinScope = this.rootMixinScope;
    this.warnings = this.compilation.wrapWarnings(
      options.warnings === undefined ? [] : options.warnings,
    );
    this.callStack = [];
    let failedCarrier;
    try {
      walk.validate(node, {
        compilationContext: this.compilation,
        locate: (record, coordinates, parent) =>
          this.locations.preflight(
            record,
            coordinates,
            parent,
            this.fields,
            reserve,
          ),
        [Symbol.for('pugneum.collectValidatedObjects')]: {
          add: (record, role, parent) =>
            this.locations.add(record, role, parent, this.fields, false),
          occurrence,
          invalid: (_, frame) => {
            failedCarrier = this.locations.atFailure(frame);
          },
        },
        maxDepth: walk.MAX_AST_DEPTH,
        // Rendering, including filter body serialization, leaves opaque
        // list entries for a later ownership transfer.
        [collectValidatedFields]: this.fields,
      });
    } catch (failure) {
      if (!failure || failure.code !== 'INVALID_AST') throw failure;
      reserve();
      const location = this.locations.location(failure, failedCarrier);
      if (
        failure.kind === 'shape' &&
        ((failure.nodeType === 'Tag' && failure.field === 'name') ||
          (failure.nodeType === 'InterpolatedTag' && failure.field === 'expr'))
      ) {
        throw makeError(
          'INVALID_TAG_NAME',
          'Tag names must start with an ASCII letter',
          location,
        );
      }
      if (
        failure.kind === 'shape' &&
        failure.nodeType === 'NamedBlock' &&
        failure.field === 'mode'
      ) {
        throw makeError('UNKNOWN_BLOCK_MODE', failure.message, location);
      }
      throw makeError('INVALID_AST', failure.message, location);
    }
    reserve(this.compilation);
  }

  locate(site = this.currentSite) {
    return this.locations.location(site.occurrence.coordinates, site.carrier);
  }

  error(code, message, site) {
    throw makeError(code, message, this.locate(site));
  }

  warn(code, message, site) {
    this.warnings.push(makeError.warning(code, message, this.locate(site)));
  }

  compile() {
    this.output = [];
    this.buf = this.output;
    this.pendingSurrogateLocation = null;
    this.visit(this.node, undefined, {
      occurrence: this.rootOccurrence,
      carrier: this.locations.roots.get(this.node),
    });
    if (this.pendingSurrogateLocation)
      this.chargeOutput(3, this.pendingSurrogateLocation);
    this.warnUnusedMixins();
    return this.buf.join('');
  }

  // Only flag mixins defined in the entry file: mixins from included files are
  // typically reusable library definitions that a given page may not call.
  warnUnusedMixins() {
    for (const [identity, {mixin, site}] of this.mixinDeclarations) {
      if (this.usedMixinDeclarations.has(identity)) continue;
      const filename = this.locate(site).filename;
      const {sources, carrierNames} = this.locations.sources();
      const entry = sourceRegistry.entryFilename(
        this.options.filename,
        this.rootOccurrence.coordinates?.filename,
        this.locations.roots.get(this.node),
        carrierNames,
      );
      if (filename !== entry) {
        if (
          sourceRegistry.sourceOrigin(sources, filename) !==
          sourceRegistry.sourceOrigin(sources, entry)
        )
          continue;
      }
      this.warn(
        'UNUSED_MIXIN',
        "Mixin '" + mixin.name + "' is defined but never called",
        site,
      );
    }
  }

  chargeOutput(bytes, location) {
    this.compilation.charge(
      'outputBytes',
      bytes,
      location,
      'rendering HTML output',
    );
  }

  rejectVoidContent() {
    const {name, site} = this.voidParent;
    this.error(
      'VOID_ELEMENT_WITH_CONTENT',
      name +
        ' is a self closing element: <' +
        name +
        '> but contains nested content',
      site,
    );
  }

  buffer(str, target = this.buf, site = this.currentSite) {
    if (this.voidParent) {
      if (/[^ \t\r\n\f]/.test(str)) this.rejectVoidContent();
      return;
    }
    if (target === this.output && str.length) {
      const location = this.locate(site);
      let bytes = Buffer.byteLength(str, 'utf8');
      if (this.pendingSurrogateLocation) {
        // The leading low surrogate was counted as a three-byte replacement
        // in this chunk. Together with the pending high surrogate it uses four.
        if (/^[\uDC00-\uDFFF]/.test(str)) bytes++;
        else this.chargeOutput(3, this.pendingSurrogateLocation);
      }
      if (/[\uD800-\uDBFF]$/.test(str)) {
        bytes -= 3;
        this.pendingSurrogateLocation = location;
      } else {
        this.pendingSurrogateLocation = null;
      }
      this.chargeOutput(bytes, location);
    }
    target.push(str);
  }

  captureOutput(render) {
    const saved = this.buf;
    this.buf = [];
    try {
      render();
      return this.buf.join('');
    } finally {
      this.buf = saved;
    }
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

  visit(
    node,
    parent,
    site = this.childSite(node, this.currentSite, 'block'),
    finishLine,
  ) {
    if (finishLine && isFootnoteSeparator(node, this.typeOf(node))) {
      finishLine();
      return;
    }
    this.compilation.charge(
      'astNodes',
      1,
      node && typeof node === 'object' ? this.locate(site) : {},
      'rendering AST nodes',
    );
    if (!node) {
      let msg;
      if (parent) {
        const {filename, line} = this.locate();
        msg =
          'A child of ' +
          this.typeOf(parent) +
          ' (' +
          (filename ? filename + ':' : '') +
          line +
          ')';
      } else {
        msg = 'A top-level node';
      }
      msg += ' is ' + node + ', expected a pugneum abstract syntax tree node';
      throw new TypeError(msg);
    }

    const type = this.typeOf(node);
    const visitor = this['visit' + type];
    if (!visitor) {
      const stage = requiredStage(node, type);
      if (stage) {
        this.error(
          'UNRESOLVED_AST_NODE',
          `AST node type '${type}' requires ${stage} before render`,
          site,
        );
      }

      let msg;
      if (parent) {
        msg = 'A child of ' + this.typeOf(parent);
      } else {
        msg = 'A top-level node';
      }
      const {filename, line} = this.locate(site);
      msg +=
        ' (' +
        (filename ? filename + ':' : '') +
        line +
        ')' +
        ' is of type ' +
        type +
        ',' +
        ' which is not supported by the pugneum compiler';
      throw new TypeError(msg);
    }

    const previousSite = this.currentSite;
    this.currentSite = site;
    try {
      return visitor.call(this, node, finishLine);
    } finally {
      this.currentSite = previousSite;
    }
  }

  visitInterpolatedTag(interp) {
    return this.renderTag(interp, interp.expr);
  }

  visitNamedBlock(namedBlock, finishLine) {
    if (this.callStack.length > 0) {
      const frame = this.callStack.at(-1);
      if (frame.namedBlocks) {
        const callerBlocks = frame.namedBlocks[namedBlock.name];
        if (callerBlocks) {
          delete frame.namedBlocks[namedBlock.name];
          let base = {
            nodes: namedBlock.nodes,
            scope: 'callee',
            site: this.currentSite,
          };
          const prepends = [];
          const appends = [];
          // A combined slot retains two lexical owners: defaults belong to the
          // callee, while supplied fragments belong to the caller. Keep that
          // boundary through composition instead of flattening both into one
          // array and evaluating the default after the callee frame is gone.
          // The named-block entry stays deleted while every fragment renders,
          // preventing same-name content from recursively re-substituting.
          try {
            for (const [index, callerBlock] of callerBlocks.entries()) {
              const fragment = {
                nodes: callerBlock.nodes,
                scope: 'caller',
                site: this.callerSources.get(callerBlocks)[index],
              };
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
                    fragment.site,
                  );
              }
            }

            const renderFragment = (fragment) => {
              const renderNodes = () =>
                this.renderChildren(
                  namedBlock,
                  fragment.nodes,
                  fragment.site,
                  finishLine,
                );
              if (fragment.scope === 'caller') {
                this.withCallerScope(renderNodes);
              } else {
                renderNodes();
              }
            };

            for (let index = prepends.length - 1; index >= 0; index--) {
              renderFragment(prepends[index]);
            }
            renderFragment(base);
            for (const fragment of appends) {
              renderFragment(fragment);
            }
          } finally {
            frame.namedBlocks[namedBlock.name] = callerBlocks;
          }
          return;
        }
      }
      this.visitBlock(namedBlock, finishLine);
      return;
    }
    this.visitBlock(namedBlock);
  }

  visitBlock(block, finishLine) {
    if (this.typeOf(block) === 'Block' && block.isFootnoteBody) {
      this.renderFootnoteBody(block);
      return;
    }
    this.renderChildren(block, block.nodes, this.currentSite, finishLine);
  }

  renderChildren(parent, nodes, site, finishLine) {
    const sources = this.callerSources.get(nodes);
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index];
      // Mixin declarations and slot contents are spliced into the current
      // sequence. An actual child Block has its own separator semantics.
      this.visit(
        node,
        parent,
        sources?.[index] || this.childSite(node, site, 'nodes', index),
        finishLine && this.typeOf(node) !== 'Block' ? finishLine : undefined,
      );
    }
  }

  renderFootnoteBody(block) {
    let wroteContent = false;
    const output = this.buf;
    const site = this.currentSite;
    this.captureOutput(() => {
      const line = this.buf;
      const finishLine = () => {
        const rendered = line.join('');
        line.length = 0;
        if (!hasFootnoteContent(rendered)) return;
        // Publish one completed line at its owning Block, even if a mixin
        // supplied the boundary. Charge only the bytes that actually survive.
        if (wroteContent) this.buffer(' ', output, site);
        this.buffer(rendered, output, site);
        wroteContent = true;
      };
      this.renderChildren(block, block.nodes, site, finishLine);
      finishLine();
    });
  }

  visitTag(tag) {
    return this.renderTag(tag);
  }

  renderTag(tag, explicitName) {
    const name = explicitName === undefined ? tag.name : explicitName;
    if (typeof name !== 'string' || !tagNamePattern.test(name)) {
      this.error(
        'INVALID_TAG_NAME',
        'Tag names must start with an ASCII letter',
      );
    }
    const normalizedName = asciiLowerCase(name);
    let namespace = this.namespace;
    const parent = this.parentTag;
    if (namespace === 'svg' && parent && svgHtmlIntegrationPoint[parent.name])
      namespace = 'html';
    if (namespace === 'math' && parent) {
      if (
        (['mi', 'mo', 'mn', 'ms', 'mtext'].includes(parent.name) &&
          !['mglyph', 'malignmark'].includes(normalizedName)) ||
        (parent.name === 'annotation-xml' &&
          (normalizedName === 'svg' || parent.htmlEncoding))
      )
        namespace = 'html';
    }
    if (namespace === 'html' && ['svg', 'math'].includes(normalizedName))
      namespace = normalizedName;
    const isHtmlVoid = namespace === 'html' && htmlVoid[normalizedName];
    const nodes = !tag.block
      ? []
      : this.typeOf(tag.block) === 'Block'
      ? tag.block.nodes
      : [tag.block];

    this.buffer('<');
    this.buffer(name);
    this.visitAttributes(tag.attrs);

    if (isHtmlVoid) {
      // Resolve slots, yields and variables in their normal scopes. While the
      // body is active, buffer discards formatting and rejects the first
      // substantive chunk without capturing or charging nonexistent output.
      if (nodes.length > 0) {
        this.voidParent = {name, site: this.currentSite};
        try {
          this.visit(tag.block, tag);
        } finally {
          this.voidParent = null;
        }
      }

      this.buffer('>');
      return;
    }

    if (
      namespace === 'svg' &&
      nodes.length === 0 &&
      (tag.selfClosing || compactSvg[normalizedName])
    ) {
      this.buffer(' />');
      return;
    }

    this.buffer('>');
    const parentNamespace = this.namespace;
    this.namespace = namespace;
    let htmlEncoding = false;
    if (namespace === 'math' && normalizedName === 'annotation-xml') {
      const index = tag.attrs.findIndex(
        (attr) => asciiLowerCase(attr.name) === 'encoding',
      );
      const encoding = index === -1 ? undefined : tag.attrs[index];
      const value =
        encoding && encoding.val !== true
          ? this.resolveAttrValue(encoding, index)
          : null;
      htmlEncoding =
        value !== null &&
        ['text/html', 'application/xhtml+xml'].includes(asciiLowerCase(value));
    }
    this.parentTag = {name: normalizedName, htmlEncoding};
    try {
      this.visit(tag.block, tag);
    } finally {
      this.namespace = parentNamespace;
      this.parentTag = parent;
    }
    this.buffer('</');
    this.buffer(name);
    this.buffer('>');
  }

  visitText(text) {
    this.buffer(text.val);
  }

  // The single HTML-comment envelope: guard, delimiters, and the
  // security-relevant sanitize step (§13.1.6) live here so the plain and
  // block comment paths cannot drift apart.
  emitComment(node, extra) {
    if (!node.buffer) return;
    this.buffer('<!--');
    this.buffer(sanitizeCommentContent((node.val || '') + (extra || '')));
    this.buffer('-->');
  }

  visitComment(comment) {
    this.emitComment(comment, '');
  }

  // YieldBlock is an include's unfilled yield point. The linker rewrites
  // filled yields into Block nodes, so an unfilled yield reaching the renderer
  // deliberately emits nothing.
  visitYieldBlock() {}

  visitBlockComment(comment) {
    // An unbuffered comment is opaque discarded source. Avoid evaluating its
    // descendants, which could otherwise throw or mutate compiler state even
    // though emitComment would discard the rendered bytes.
    if (!comment.buffer) return;
    // The comment envelope itself is substantive, regardless of its body.
    if (this.voidParent) this.rejectVoidContent();
    this.emitComment(
      comment,
      this.captureOutput(() => this.visit(comment.block)),
    );
  }

  visitAttributes(attrs) {
    emitAttributes(
      attrs,
      (attr, index) => this.resolveAttrValue(attr, index),
      (chunk) => this.buffer(chunk),
    );
  }

  resolveVariable(name, site) {
    if (this.callStack.length === 0) {
      this.error(
        'VARIABLE_OUTSIDE_MIXIN',
        `Variable '${name}' used outside mixin`,
        site,
      );
    }
    const frame = this.callStack.at(-1);
    if (!Object.prototype.hasOwnProperty.call(frame.environment, name)) {
      this.error('UNDEFINED_VARIABLE', `Variable '${name}' is undefined`, site);
    }
    return frame.environment[name];
  }

  resolveAttrValue(attr, index) {
    const str = String(attr.val);
    if (attr[attributeInterpolationResolved]) return str;
    return this.resolveInterpolatedValue(
      str,
      attr,
      undefined,
      this.childSite(attr, this.currentSite, 'attrs', index),
    );
  }

  resolveInterpolatedValue(str, record, source, site = this.currentSite) {
    if (source === undefined) {
      const retained = record[attributeInterpolationSource];
      source =
        typeof retained === 'string' &&
        record[attributeInterpolationValue] === str
          ? retained
          : str;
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
          const value = this.resolveVariable(variable.name, site);
          if (value === null) {
            hasNull = true;
          } else {
            pieces.push(value);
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

  visitMixin(mixin, finishLine) {
    if (this.isCall(mixin)) {
      const binding = resolveMixinBinding(this.mixinScope, mixin.name);
      if (!binding) {
        this.error('UNDEFINED_MIXIN', `Undefined mixin '${mixin.name}'`);
      }
      const declared = binding.declaration;
      this.usedMixinDeclarations.add(binding.identity);
      const block = mixin.block;
      const blockSite =
        block && this.childSite(block, this.currentSite, 'block');
      let slots = binding.slots;
      if (!slots) {
        slots = inspectMixinSlots(
          binding,
          mixin,
          'document',
          undefined,
          undefined,
          {
            typeOf: this.typeOf,
            isCall: this.isCall,
            maxDepth: MAX_MIXIN_DEPTH,
            scope: this.mixinScope,
            callStack: this.callStack,
            childSite: this.childSite,
            blockSite,
            callerSources: this.callerSources,
            charge: (_, site) =>
              this.compilation.charge(
                'astNodes',
                1,
                this.locate(site),
                'inspecting forwarded mixin slots',
              ),
          },
        );
        if (slots.cacheable)
          binding.slots = {
            usesNamedBlocks: slots.usesNamedBlocks,
            usesUnnamedBlock: slots.usesUnnamedBlock,
            namedBlockNames: slots.namedBlockNames,
          };
      }

      // Direct AST calls have no target for attributes. The validated list
      // lengths suffice even when a provider supplies the list.
      const hasEntries = (key) => {
        const list = readField(mixin, key, this.fields);
        return list && readField(list, 'length', this.fields) > 0;
      };
      if (hasEntries('attrs') || hasEntries('attributeBlocks')) {
        this.error(
          'UNSUPPORTED_MIXIN_CALL_ATTRIBUTES',
          `Attributes on a call to mixin '${mixin.name}' are not supported; ` +
            'apply classes, ids and attributes to an element inside the mixin instead',
        );
      }

      const rawArgs = mixin.args,
        len = declared.args.length;

      if (rawArgs.length > len) {
        this.error(
          'MIXIN_ARGUMENT_COUNT_MISMATCH',
          `Too many arguments: mixin '${mixin.name}' declared ${len} called ${rawArgs.length}`,
        );
      }

      for (const frame of this.callStack) {
        if (frame.declarationIdentity === binding.identity) {
          this.error(
            'RECURSIVE_MIXIN',
            `Recursive call to mixin '${mixin.name}' detected`,
          );
        }
      }

      if (this.callStack.length >= MAX_MIXIN_DEPTH) {
        this.error(
          'MIXIN_STACK_OVERFLOW',
          `Mixin call stack depth exceeded ${MAX_MIXIN_DEPTH}`,
        );
      }
      this.compilation.charge(
        'mixinInvocations',
        1,
        this.locate(),
        "rendering mixin '" + mixin.name + "'",
      );

      const args =
        this.callStack.length === 0 &&
        !this.options[Symbol.for('pugneum.enclosingMixinCall')]
          ? rawArgs
          : rawArgs.map((argument, index) => {
              const retained = rawArgs[mixinArgumentInterpolation]?.[index];
              const source =
                typeof retained?.source === 'string' &&
                retained.value === argument
                  ? retained.source
                  : String(argument);
              return this.resolveInterpolatedValue(
                String(argument),
                mixin,
                source,
              );
            });
      const environment = Object.create(null);

      for (let i = 0; i < len; ++i) {
        const param = declared.args[i];
        if (i < args.length) {
          environment[param.name] = args[i];
        } else {
          environment[param.name] = param.default ?? null;
        }
      }

      let namedBlocks = null;
      let unnamedBlock = null;
      let unnamedSite;
      if (slots.usesNamedBlocks) {
        namedBlocks = Object.create(null);
        const unnamedNodes = [];
        if (block) {
          for (const part of callerBlockOccurrences(
            block,
            this.typeOf,
            undefined,
            blockSite,
            this.childSite,
          )) {
            const {node, carrier: site} = part;
            const type = this.typeOf(node);
            if ((type === 'Comment' || type === 'BlockComment') && !node.buffer)
              continue;
            if (type === 'NamedBlock') {
              const nodes = (namedBlocks[node.name] ??= []);
              appendCallerContent(
                nodes,
                {node, carrier: site},
                this.callerSources,
              );
            } else if (slots.usesUnnamedBlock) {
              appendCallerContent(unnamedNodes, part, this.callerSources);
            } else if (
              !(part.group?.lines && isFootnoteSeparator(node, type))
            ) {
              this.error(
                'UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
                `Content outside named blocks in call to mixin '${mixin.name}' which uses named blocks`,
                site,
              );
            }
          }
        }
        if (unnamedNodes.length > 0) {
          unnamedSite = this.callerSources.get(unnamedNodes)[0];
          unnamedBlock = {
            type: 'Block',
            nodes: unnamedNodes,
          };
        }
        this.validateNamedBlocks(declared, namedBlocks, slots.namedBlockNames);
      }

      const callerScope = this.mixinScope;
      const calleeScope = createMixinScope(binding.scope);
      this.callStack.push({
        name: mixin.name,
        declarationIdentity: binding.identity,
        environment,
        block,
        blockSite,
        namedBlocks,
        suppliedBlockNames: new Set(Object.keys(namedBlocks || {})),
        unnamedBlock,
        unnamedSite,
        callerScope,
        calleeScope,
      });
      this.mixinScope = calleeScope;
      try {
        this.visit(
          declared.block,
          declared,
          this.childSite(declared.block, binding.site, 'block'),
          finishLine,
        );
      } finally {
        this.mixinScope = callerScope;
        this.callStack.pop();
      }
    } else {
      const identity = mixinIdentity(this.mixinIdentities, mixin);
      if (!this.mixinDeclarations.has(identity)) {
        this.mixinDeclarations.set(identity, {
          mixin,
          site: this.currentSite,
        });
      }
      // Parser flags describe the declaration when it was first parsed, but
      // includes and structured filters can replace its body before render.
      // Cache capabilities from the final declaration shape instead.
      this.mixinScope.bindings[mixin.name] = {
        declaration: mixin,
        site: this.currentSite,
        identity,
        scope: this.mixinScope,
        slots: null,
      };
    }
  }

  visitVariable(variable) {
    const value = this.resolveVariable(variable.name);
    if (value === null) return;
    this.buffer(value);
  }

  visitMixinBlock(node, finishLine) {
    if (this.callStack.length === 0) {
      this.error('CALL_STACK_UNDERFLOW', 'MixinBlock used outside mixin call');
    }
    // Pop so the caller's yielded content renders in the caller's scope (one
    // frame up), restored in finally. namedBlocks !== null means this mixin
    // mixes named blocks with an unnamed slot, so MixinBlock yields only the
    // unnamed remainder; otherwise it yields the whole caller block.
    this.withCallerScope((current) => {
      const target =
        current.namedBlocks !== null ? current.unnamedBlock : current.block;
      if (target) {
        this.visit(
          target,
          undefined,
          current.namedBlocks !== null
            ? current.unnamedSite
            : current.blockSite,
          finishLine,
        );
      }
    });
  }

  visitGiven(given, finishLine) {
    if (this.callStack.length === 0) {
      this.error('GIVEN_OUTSIDE_CALL', 'Given used outside mixin call');
    }
    const frame = this.callStack.at(-1);
    if (frame.suppliedBlockNames.has(given.name)) {
      this.visit(given.block, undefined, undefined, finishLine);
    }
  }

  validateNamedBlocks(declared, callerBlocks, declaredNames) {
    for (const name of Object.keys(callerBlocks)) {
      if (!declaredNames.has(name)) {
        this.error(
          'UNEXPECTED_NAMED_BLOCK',
          `Mixin '${declared.name}' does not define named block '${name}'`,
          this.callerSources.get(callerBlocks[name])[0],
        );
      }
    }
  }
}
