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
const tagNamePattern = /^[A-Za-z](?:[-:A-Za-z0-9_]*[A-Za-z0-9_])?$/;

const upstreamNodeStages = Object.freeze(
  Object.assign(Object.create(null), {
    Extends: 'load -> link.assemble',
    Include: 'load -> link.assemble',
    FileReference: 'load -> link.assemble',
    Filter: 'filter',
    IncludeFilter: 'filter',
    Mixin: 'link.resolve',
    MixinBlock: 'link.resolve',
    Given: 'link.resolve',
    Variable: 'link.resolve',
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

module.exports = compileToHTML;

function compileToHTML(ast, options) {
  return new Compiler(ast, options).compile();
}

class Compiler {
  constructor(node, options) {
    this.options = options = options || {};
    this.node = node;
    this.compilation = makeError.getCompilationContext(options);
    this.namespace = 'html';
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

  compile() {
    this.output = [];
    this.buf = this.output;
    this.pendingSurrogateLocation = null;
    this.visit(this.node);
    if (this.pendingSurrogateLocation)
      this.chargeOutput(3, this.pendingSurrogateLocation);
    return this.buf.join('');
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

  visit(node, parent) {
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
      return visitor.call(this, node);
    } finally {
      this.currentNode = previousNode;
    }
  }

  visitInterpolatedTag(interp) {
    return this.renderTag(interp, interp.expr);
  }

  visitNamedBlock(node) {
    this.renderChildren(node);
  }

  visitBlock(block) {
    if (block.isFootnoteBody) return this.renderFootnoteBody(block);
    this.renderChildren(block);
  }

  renderChildren(parent) {
    for (const child of parent.nodes) this.visit(child, parent);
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
        if (wroteContent) this.buffer(' ', output, site);
        this.buffer(rendered, output, site);
        wroteContent = true;
      };
      for (const child of block.nodes) {
        if (isFootnoteSeparator(child, child.type)) finishLine();
        else this.visit(child, block);
      }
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
      const encoding = attrs.find(
        (attr) => asciiLowerCase(attr.name) === 'encoding',
      );
      if (typeof encoding?.val === 'string')
        htmlEncoding = ['text/html', 'application/xhtml+xml'].includes(
          asciiLowerCase(encoding.val),
        );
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
    emitAttributes(attrs, (chunk) => this.buffer(chunk));
  }
}
