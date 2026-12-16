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
const walk = require('pugneum-walker');
const {
  inspectMixinSlots,
  createMixinScope,
  resolveMixinBinding,
  callerBlockOccurrences,
  appendCallerContent,
  selectedParts,
} = require('pugneum-walker/mixin-slots');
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
    return node.filters.length > 0 ? 'filter' : 'load -> link.assemble';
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

module.exports = compileToHTML;

function compileToHTML(ast, options) {
  return new Compiler(ast, options).compile();
}

class Compiler {
  constructor(node, options) {
    this.options = options = options || {};
    this.entryFilename = options.filename ?? node?.filename;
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
    this.namespace = 'html';
    this.mixinDeclarations = new Set();
    this.usedMixinDeclarations = new Set();
    this.rootMixinScope = createMixinScope(null);
    this.mixinScope = this.rootMixinScope;
    this.warnings = this.compilation.wrapWarnings(
      options.warnings === undefined ? [] : options.warnings,
    );
    this.callStack = [];
    try {
      walk.validate(node, {
        compilationContext: this.compilation,
        maxDepth: walk.MAX_AST_DEPTH,
        locate: (_, coordinates) => makeError.location(coordinates, options),
      });
    } catch (failure) {
      if (failure?.code !== 'INVALID_AST') throw failure;
      const location = makeError.location(failure, options);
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
  }

  locate(node = this.currentNode) {
    return makeError.location(node, this.options);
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
    this.visit(this.node);
    if (this.pendingSurrogateLocation)
      this.chargeOutput(3, this.pendingSurrogateLocation);
    this.warnUnusedMixins();
    return this.buf.join('');
  }

  // Only flag mixins defined in the entry file: mixins from included files are
  // typically reusable library definitions that a given page may not call.
  warnUnusedMixins() {
    for (const mixin of this.mixinDeclarations) {
      if (this.usedMixinDeclarations.has(mixin)) continue;
      if (mixin.filename !== this.entryFilename) continue;
      this.warn(
        'UNUSED_MIXIN',
        "Mixin '" + mixin.name + "' is defined but never called",
        mixin,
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

  buffer(str, target = this.buf, site = this.currentNode) {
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

  visit(node, parent, finishLine) {
    if (finishLine && isFootnoteSeparator(node, node.type)) {
      finishLine();
      return;
    }
    this.compilation.charge(
      'astNodes',
      1,
      node && typeof node === 'object' ? this.locate(node) : {},
      'rendering AST nodes',
    );
    if (!node) {
      let msg;
      if (parent) {
        const {filename, line} = this.locate();
        msg =
          'A child of ' +
          parent.type +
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

    const type = node.type;
    const visitor = this['visit' + type];
    if (!visitor) {
      const stage = requiredStage(node, type);
      if (stage) {
        this.error(
          'UNRESOLVED_AST_NODE',
          `AST node type '${type}' requires ${stage} before render`,
          node,
        );
      }

      let msg;
      if (parent) {
        msg = 'A child of ' + parent.type;
      } else {
        msg = 'A top-level node';
      }
      const {filename, line} = this.locate(node);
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

    const previousNode = this.currentNode;
    this.currentNode = node;
    try {
      return visitor.call(this, node, finishLine);
    } finally {
      this.currentNode = previousNode;
    }
  }

  visitInterpolatedTag(interp) {
    return this.renderTag(interp, interp.expr);
  }

  visitNamedBlock(namedBlock, finishLine) {
    const frame = this.callStack.at(-1);
    const name = namedBlock.name;
    const parts = frame?.namedBlocks?.[name];
    if (!parts)
      return this.visitBlock(namedBlock, frame ? finishLine : undefined);
    delete frame.namedBlocks[name];
    try {
      for (const part of selectedParts(namedBlock, parts)) {
        const render = () => this.renderChildren(part, finishLine);
        if (part === namedBlock) render();
        else this.withCallerScope(render);
      }
    } finally {
      frame.namedBlocks[name] = parts;
    }
  }

  visitBlock(block, finishLine) {
    if (block.type === 'Block' && block.isFootnoteBody)
      return this.renderFootnoteBody(block);
    this.renderChildren(block, finishLine);
  }

  renderChildren(parent, finishLine) {
    for (const child of parent.nodes)
      this.visit(
        child,
        parent,
        child.type === 'Block' ? undefined : finishLine,
      );
  }

  renderFootnoteBody(block) {
    let wroteContent = false;
    const output = this.buf;
    const site = this.currentNode;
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
      this.renderChildren(block, finishLine);
      finishLine();
    });
  }

  visitTag(tag) {
    return this.renderTag(tag, tag.name);
  }

  renderTag(tag, name) {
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
    const block = tag.block;
    const attrs = tag.attrs;
    const empty = block.type === 'Block' && block.nodes.length === 0;

    this.buffer('<');
    this.buffer(name);
    this.visitAttributes(attrs);

    if (isHtmlVoid) {
      // Resolve slots, yields and variables in their normal scopes. While the
      // body is active, buffer discards formatting and rejects the first
      // substantive chunk without capturing or charging nonexistent output.
      if (!empty) {
        this.voidParent = {name, site: this.currentNode};
        try {
          this.visit(block, tag);
        } finally {
          this.voidParent = null;
        }
      }

      this.buffer('>');
      return;
    }

    if (
      namespace === 'svg' &&
      empty &&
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
      const length = attrs.length;
      for (let index = 0; index < length; index++) {
        const attr = attrs[index];
        if (asciiLowerCase(attr.name) !== 'encoding') continue;
        if (attr.val === true) break;
        const value = this.resolveAttrValue(attr, index);
        htmlEncoding =
          value !== null &&
          ['text/html', 'application/xhtml+xml'].includes(
            asciiLowerCase(value),
          );
        break;
      }
    }
    this.parentTag = {name: normalizedName, htmlEncoding};
    try {
      this.visit(block, tag);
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

  resolveAttrValue(attr) {
    if (attr[attributeInterpolationResolved]) return String(attr.val);
    return this.resolveInterpolatedValue(
      String(attr.val),
      attr,
      undefined,
      attr,
    );
  }

  resolveInterpolatedValue(str, record, source, site = this.currentNode) {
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
    const name = mixin.name;
    if (mixin.call) {
      const binding = resolveMixinBinding(this.mixinScope, name);
      if (!binding) {
        this.error('UNDEFINED_MIXIN', `Undefined mixin '${name}'`);
      }
      const declared = binding.declaration;
      this.usedMixinDeclarations.add(declared);
      const block = mixin.block;
      let slots = binding.slots;
      if (!slots) {
        slots = inspectMixinSlots(
          binding,
          mixin,
          'document',
          undefined,
          undefined,
          {
            maxDepth: MAX_MIXIN_DEPTH,
            scope: this.mixinScope,
            callStack: this.callStack,
            charge: (site) =>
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

      const hasEntries = (key) => {
        const list = mixin[key];
        return list && list.length > 0;
      };
      if (hasEntries('attrs') || hasEntries('attributeBlocks')) {
        this.error(
          'UNSUPPORTED_MIXIN_CALL_ATTRIBUTES',
          `Attributes on a call to mixin '${name}' are not supported; ` +
            'apply classes, ids and attributes to an element inside the mixin instead',
        );
      }

      const rawArgs = mixin.args;
      const count = rawArgs.length;
      const parameters = declared.args;
      const parameterCount = parameters.length;

      if (count > parameterCount) {
        this.error(
          'MIXIN_ARGUMENT_COUNT_MISMATCH',
          `Too many arguments: mixin '${name}' declared ${parameterCount} called ${count}`,
        );
      }

      for (const frame of this.callStack) {
        if (frame.declarationIdentity === binding.identity) {
          this.error(
            'RECURSIVE_MIXIN',
            `Recursive call to mixin '${name}' detected`,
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
        "rendering mixin '" + name + "'",
      );

      const interpolate = this.callStack.length > 0;
      const environment = Object.create(null);

      for (let i = 0; i < parameterCount; ++i) {
        const param = parameters[i];
        const key = param.name;
        if (i >= count) {
          environment[key] = param.default ?? null;
          continue;
        }
        const argument = rawArgs[i];
        if (!interpolate) {
          environment[key] = argument;
          continue;
        }
        const retained = rawArgs[mixinArgumentInterpolation]?.[i];
        const source =
          typeof retained?.source === 'string' && retained.value === argument
            ? retained.source
            : argument;
        environment[key] = this.resolveInterpolatedValue(
          argument,
          mixin,
          source,
        );
      }

      let namedBlocks = null;
      let unnamedBlock = null;
      if (slots.usesNamedBlocks) {
        namedBlocks = Object.create(null);
        const unnamedNodes = [];
        if (block) {
          for (const part of callerBlockOccurrences(block)) {
            const {node} = part;
            const type = node.type;
            if ((type === 'Comment' || type === 'BlockComment') && !node.buffer)
              continue;
            if (type === 'NamedBlock') {
              (namedBlocks[node.name] ??= []).push(node);
            } else if (slots.usesUnnamedBlock) {
              appendCallerContent(unnamedNodes, part);
            } else if (
              !(part.group?.lines && isFootnoteSeparator(node, type))
            ) {
              this.error(
                'UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
                `Content outside named blocks in call to mixin '${name}' which uses named blocks`,
                node,
              );
            }
          }
        }
        if (unnamedNodes.length > 0) {
          unnamedBlock = {
            type: 'Block',
            nodes: unnamedNodes,
          };
        }
        this.validateNamedBlocks(name, namedBlocks, slots.namedBlockNames);
      }

      const callerScope = this.mixinScope;
      const calleeScope = createMixinScope(binding.scope);
      this.callStack.push({
        name,
        declarationIdentity: binding.identity,
        environment,
        block,
        namedBlocks,
        suppliedBlockNames: new Set(Object.keys(namedBlocks || {})),
        unnamedBlock,
        callerScope,
        calleeScope,
      });
      this.mixinScope = calleeScope;
      try {
        const body = declared.block;
        this.visit(body, declared, finishLine);
      } finally {
        this.mixinScope = callerScope;
        this.callStack.pop();
      }
    } else {
      this.mixinDeclarations.add(mixin);
      this.mixinScope.bindings[name] = {
        declaration: mixin,
        identity: mixin,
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
      if (target) this.visit(target, undefined, finishLine);
    });
  }

  visitGiven(given, finishLine) {
    if (this.callStack.length === 0) {
      this.error('GIVEN_OUTSIDE_CALL', 'Given used outside mixin call');
    }
    const frame = this.callStack.at(-1);
    if (frame.suppliedBlockNames.has(given.name)) {
      this.visit(given.block, undefined, finishLine);
    }
  }

  validateNamedBlocks(mixinName, callerBlocks, declaredNames) {
    for (const name of Object.keys(callerBlocks)) {
      if (!declaredNames.has(name)) {
        this.error(
          'UNEXPECTED_NAMED_BLOCK',
          `Mixin '${mixinName}' does not define named block '${name}'`,
          callerBlocks[name][0],
        );
      }
    }
  }
}
