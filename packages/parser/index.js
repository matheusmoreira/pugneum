const error = require('pugneum-error');
const literalText = Symbol.for('pugneum.literalText');
const attributeInterpolationSource = Symbol.for(
  'pugneum.attributeInterpolationSource',
);
const attributeInterpolationValue = Symbol.for(
  'pugneum.attributeInterpolationValue',
);

const MAX_PARSE_DEPTH = 256;
const footnoteDefinitionStartTokens = new Set([
  'start-footnote-def',
  'footnote-def-start',
]);
const footnoteDefinitionEndTokens = new Set([
  'end-footnote-def',
  'footnote-def-end',
]);

class TokenStream {
  constructor(tokens) {
    this.tokens = tokens;
    this.index = 0;
    this.deferred = null;
  }
  peek() {
    if (this.deferred) {
      return this.deferred;
    }
    return this.tokens[this.index];
  }
  advance() {
    if (this.deferred) {
      const tok = this.deferred;
      this.deferred = null;
      return tok;
    }
    return this.tokens[this.index++];
  }
  defer(token) {
    if (this.deferred) {
      throw new Error('Cannot defer more than one token');
    }
    this.deferred = token;
  }
}

module.exports = parse;

function parse(tokens, options) {
  const parser = new Parser(tokens, options);
  return parser.parse();
}

function invalidTokenStream(message) {
  throw new TypeError('Invalid token stream: ' + message);
}

function validateTokenStream(tokens) {
  if (tokens.length === 0) {
    invalidTokenStream('expected at least one terminal "eos" token');
  }

  let filename;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || typeof token !== 'object' || Array.isArray(token)) {
      invalidTokenStream('token at index ' + i + ' must be an object');
    }
    if (typeof token.type !== 'string') {
      invalidTokenStream('token at index ' + i + ' must have a string "type"');
    }
    if (
      !token.loc ||
      typeof token.loc !== 'object' ||
      Array.isArray(token.loc)
    ) {
      invalidTokenStream('token at index ' + i + ' must have an object "loc"');
    }
    if (
      !token.loc.start ||
      typeof token.loc.start !== 'object' ||
      Array.isArray(token.loc.start)
    ) {
      invalidTokenStream(
        'token at index ' + i + ' must have an object "loc.start"',
      );
    }
    for (const field of ['line', 'column']) {
      if (
        !Number.isSafeInteger(token.loc.start[field]) ||
        token.loc.start[field] < 1
      ) {
        invalidTokenStream(
          'token at index ' +
            i +
            ' must have a one-based safe-integer "loc.start.' +
            field +
            '"',
        );
      }
    }
    if (
      token.loc.filename !== undefined &&
      typeof token.loc.filename !== 'string'
    ) {
      invalidTokenStream(
        'token at index ' +
          i +
          ' must have a string or undefined "loc.filename"',
      );
    }
    if (i === 0) {
      filename = token.loc.filename;
    } else if (token.loc.filename !== filename) {
      invalidTokenStream(
        'token at index ' +
          i +
          ' must have the same "loc.filename" as token at index 0',
      );
    }
    if (token.type === 'eos' && i !== tokens.length - 1) {
      invalidTokenStream(
        '"eos" token at index ' + i + ' must be the final token',
      );
    }
  }

  if (tokens[tokens.length - 1].type !== 'eos') {
    invalidTokenStream('the final token must have type "eos"');
  }

  return filename;
}

function asciiLowerCase(value) {
  return value.replace(/[A-Z]/g, function (character) {
    return String.fromCharCode(character.charCodeAt(0) + 32);
  });
}

function copyAttributeInterpolationSource(source, target) {
  for (const key of [
    attributeInterpolationSource,
    attributeInterpolationValue,
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor) Object.defineProperty(target, key, descriptor);
  }
  return target;
}

// Preserve the legacy parser flags in one bounded traversal. The stop at a
// nested Mixin is load-bearing: each declaration owns its own slot protocol,
// so nested definitions and calls cannot contribute to the enclosing flags.
function mixinSlotFlags(block) {
  const flags = {usesNamedBlocks: false, usesUnnamedBlock: false};
  const pending = [block];

  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if (node.type === 'Mixin') continue;

    if (node.type === 'MixinBlock') flags.usesUnnamedBlock = true;
    if (node.type === 'NamedBlock' || node.type === 'Given') {
      flags.usesNamedBlocks = true;
    }
    if (flags.usesNamedBlocks && flags.usesUnnamedBlock) return flags;

    if (node.nodes) {
      for (let i = node.nodes.length - 1; i >= 0; i--) {
        pending.push(node.nodes[i]);
      }
    }
    if (node.block) pending.push(node.block);
  }

  return flags;
}

// A context-free tag-name classification for the public Tag.isInline field.
// These are the built-in HTML phrasing-content names, plus the MathML and SVG
// roots admitted as phrasing content. Conditional content-model requirements
// still belong to an HTML validator; this table deliberately answers by name.
// https://html.spec.whatwg.org/multipage/dom.html#phrasing-content-2
const htmlTagMetadata = Object.freeze({
  a: true,
  abbr: true,
  area: true,
  audio: true,
  b: true,
  bdi: true,
  bdo: true,
  br: true,
  button: true,
  canvas: true,
  cite: true,
  code: true,
  data: true,
  datalist: true,
  del: true,
  dfn: true,
  em: true,
  embed: true,
  i: true,
  iframe: true,
  img: true,
  input: true,
  ins: true,
  kbd: true,
  label: true,
  link: true,
  map: true,
  mark: true,
  math: true,
  meta: true,
  meter: true,
  noscript: true,
  object: true,
  output: true,
  picture: true,
  progress: true,
  q: true,
  ruby: true,
  s: true,
  samp: true,
  script: true,
  select: true,
  selectedcontent: true,
  slot: true,
  small: true,
  span: true,
  strong: true,
  sub: true,
  sup: true,
  svg: true,
  template: true,
  textarea: true,
  time: true,
  u: true,
  var: true,
  video: true,
  wbr: true,
});

function isInlineHtmlTag(name) {
  return htmlTagMetadata[asciiLowerCase(name)] === true;
}

// One inline grammar descriptor drives expression/tag admission, pipeless and
// ordinary text collection, and the narrower reference-label/footnote-body
// subsets. Handler-specific construction remains in Parser methods.
const inlineTokenGrammar = Object.freeze({
  text: Object.freeze({
    parser: 'parseInlineText',
    referenceLabel: true,
    footnoteDefinition: true,
  }),
  variable: Object.freeze({parser: 'parseVariable'}),
  'start-interpolation': Object.freeze({
    parser: 'parseInlineInterpolation',
    referenceLabel: true,
    footnoteDefinition: true,
  }),
  'start-ref-link': Object.freeze({
    parser: 'parseRefLink',
    footnoteDefinition: true,
  }),
  'start-ref-image': Object.freeze({
    parser: 'parseRefImage',
    footnoteDefinition: true,
  }),
  'start-footnote-ref': Object.freeze({
    parser: 'parseFootnoteRef',
    footnoteDefinition: true,
  }),
});

function inlineTokenTypes(category) {
  return new Set(
    Object.keys(inlineTokenGrammar).filter(function (type) {
      return category === undefined || inlineTokenGrammar[type][category];
    }),
  );
}

const inlineStartTokens = inlineTokenTypes();
const referenceLabelTokens = inlineTokenTypes('referenceLabel');
const footnoteDefinitionTokens = inlineTokenTypes('footnoteDefinition');

const filterOptionPolicy = {
  allowDuplicateClass: false,
  reservedNames: new Set(['filename']),
};

class Parser {
  constructor(tokens, options) {
    if (options === undefined || options === null) {
      options = {};
    }
    if (!Array.isArray(tokens)) {
      throw new Error(
        'Expected tokens to be an Array but got "' + typeof tokens + '"',
      );
    }
    if (typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError(
        'Expected "options" to be an object but got "' +
          (Array.isArray(options) ? 'array' : typeof options) +
          '"',
      );
    }
    const tokenFilename = validateTokenStream(tokens);
    let mixinContext = options.mixinContext;
    if (mixinContext === undefined) mixinContext = [];
    if (
      !Array.isArray(mixinContext) ||
      mixinContext.some((kind) => kind !== 'def' && kind !== 'call')
    ) {
      throw new TypeError(
        'Expected "options.mixinContext" to be an array containing only "def" or "call"',
      );
    }
    const optionFilename = options.filename;
    if (optionFilename !== undefined && typeof optionFilename !== 'string') {
      throw new TypeError(
        'Expected "options.filename" to be a string but got "' +
          typeof optionFilename +
          '"',
      );
    }
    this.tokens = new TokenStream(tokens);
    this.filename =
      optionFilename === undefined ? tokenFilename : optionFilename;
    this.source = options.source;
    this.inMixin = mixinContext.reduce(
      (count, kind) => count + (kind === 'def' ? 1 : 0),
      0,
    );
    // Stack of the enclosing mixin constructs in lexical nesting order: 'def'
    // for a mixin definition body, 'call' for a mixin call block. The top of
    // the stack is the innermost enclosing mixin construct, which is what
    // decides `given` validity. Cumulative counters cannot express "innermost"
    // and mis-decide nested definition-inside-call / call-inside-definition.
    this.mixinCtx = mixinContext.slice();
    this.depth = 0;
  }

  textNode(tok, val) {
    const node = {
      type: 'Text',
      line: tok.loc.start.line,
      column: tok.loc.start.column,
      filename: this.filename,
      val: val !== undefined ? val : tok.val,
    };
    const literal = Object.getOwnPropertyDescriptor(tok, literalText);
    if (literal) Object.defineProperty(node, literalText, literal);
    return node;
  }

  withLocation(tok, value) {
    value.line = tok.loc.start.line;
    value.column = tok.loc.start.column;
    value.filename = this.filename;
    return value;
  }

  node(type, tok, properties) {
    return this.withLocation(tok, Object.assign({type: type}, properties));
  }

  appendText(nodes, tok, val) {
    const text = val !== undefined ? val : tok.val;
    if (text !== '') nodes.push(this.textNode(tok, text));
  }

  appendParsed(nodes, value) {
    if (!value) return;
    if (value.type === 'Block') {
      for (let i = 0; i < value.nodes.length; i++) {
        nodes.push(value.nodes[i]);
      }
    } else {
      nodes.push(value);
    }
  }

  error(code, message, token) {
    const err = error(code, message, {
      line: token.loc.start.line,
      column: token.loc.start.column,
      filename: this.filename,
      source: this.source,
    });
    throw err;
  }

  duplicateAttribute(name, token) {
    const message = 'Duplicate attribute "' + name + '" is not allowed.';
    if (name === 'id') this.error('DUPLICATE_ID', message, token);
    this.error('DUPLICATE_ATTRIBUTE', message, token);
  }

  advance() {
    return this.tokens.advance();
  }

  peek() {
    return this.tokens.peek();
  }

  parse() {
    const block = this.emptyBlock(0);

    while ('eos' !== this.peek().type) {
      if ('newline' === this.peek().type) {
        this.advance();
      } else {
        this.appendParsed(block.nodes, this.parseExpr());
      }
    }

    this.expect('eos');
    if (this.peek() !== undefined) {
      invalidTokenStream('parser left unread tokens after the terminal "eos"');
    }

    return block;
  }

  expect(type) {
    if (this.peek().type === type) {
      return this.advance();
    } else {
      this.error(
        'INVALID_TOKEN',
        'expected "' + type + '", but got "' + this.peek().type + '"',
        this.peek(),
      );
    }
  }

  accept(type) {
    if (this.peek().type === type) {
      return this.advance();
    }
  }

  initBlock(line, nodes) {
    if (!Number.isSafeInteger(line) || line < 0) {
      throw new TypeError('`line` must be a non-negative safe integer');
    }
    /* istanbul ignore if */
    if (!Array.isArray(nodes)) throw new Error('`nodes` is not an array');
    return {
      type: 'Block',
      nodes: nodes,
      line: line,
      filename: this.filename,
    };
  }

  emptyBlock(line) {
    return this.initBlock(line, []);
  }

  /**
   * Dispatch on the leading token. Kept in sync with the switch in
   * _parseExpr (the authoritative dispatch table):
   *
   *   tag
   * | mixin
   * | block
   * | mixin-block
   * | given
   * | extends
   * | include
   * | references
   * | footnotes
   * | toc
   * | filter
   * | comment
   * | any token in inlineTokenGrammar
   * | dot
   * | call
   * | interpolation
   * | yield
   * | id
   * | class
   */

  parseExpr(multilineText = true) {
    if (++this.depth > MAX_PARSE_DEPTH) {
      this.error(
        'NESTING_TOO_DEEP',
        `Template nesting exceeds maximum depth of ${MAX_PARSE_DEPTH}`,
        this.peek(),
      );
    }
    try {
      return this._parseExpr(multilineText);
    } finally {
      this.depth--;
    }
  }

  _parseExpr(multilineText) {
    const type = this.peek().type;
    if (inlineStartTokens.has(type))
      return this.parseText({block: multilineText});

    switch (type) {
      case 'tag':
        return this.parseTag();
      case 'mixin':
        return this.parseMixin();
      case 'block':
        return this.parseBlock();
      case 'mixin-block':
        return this.parseMixinBlock();
      case 'given':
        return this.parseGiven();
      case 'extends':
        return this.parseExtends();
      case 'include':
        return this.parseInclude();
      case 'references':
        return this.parseReferences();
      case 'footnotes':
        return this.parseFootnotes();
      case 'toc':
        return this.parseToc();
      case 'filter':
        return this.parseFilter();
      case 'comment':
        return this.parseComment();
      case 'dot':
        return this.parseDot();
      case 'call':
        return this.parseCall();
      case 'interpolation':
        return this.parseInterpolation();
      case 'yield':
        return this.parseYield();
      case 'id':
      case 'class':
        this.tokens.defer({
          type: 'tag',
          val: 'div',
          loc: this.peek().loc,
          filename: this.filename,
        });
        return this.parseTag();
      default:
        this.error(
          'INVALID_TOKEN',
          'unexpected token "' + this.peek().type + '"',
          this.peek(),
        );
    }
  }

  parseDot() {
    const tok = this.advance();
    return this.parseTextBlock() || this.emptyBlock(tok.loc.start.line);
  }

  /**
   * Text
   */

  parseInlineText() {
    const tok = this.expect('text');
    return tok.val === '' ? undefined : this.textNode(tok);
  }

  parseInlineInterpolation() {
    this.expect('start-interpolation');
    const expression = this.parseExpr();
    this.expect('end-interpolation');
    return expression;
  }

  parseInlineNode() {
    const grammar = inlineTokenGrammar[this.peek().type];
    return grammar ? this[grammar.parser]() : undefined;
  }

  collectInlineContent(nodes, options) {
    while (true) {
      if (inlineStartTokens.has(this.peek().type)) {
        const node = this.parseInlineNode();
        if (node) nodes.push(node);
        continue;
      }
      if (this.peek().type !== 'newline' || !options || !options.block) return;

      const tok = this.advance();
      // Emit the line separator whenever more inline content follows, not only
      // when the next line begins with literal text. An interpolation or inline
      // reference/footnote sigil is still inline content.
      if (inlineStartTokens.has(this.peek().type)) {
        nodes.push(this.textNode(tok, '\n'));
      }
    }
  }

  parseText(options) {
    const lineno = this.peek().loc.start.line;
    const tags = [];
    this.collectInlineContent(tags, options);
    if (tags.length === 1) return tags[0];
    else return this.initBlock(lineno, tags);
  }

  /**
   * comment
   */

  parseComment() {
    const tok = this.expect('comment');
    let block;
    if ((block = this.parseTextBlock())) {
      return this.node('BlockComment', tok, {
        val: tok.val,
        block: block,
        buffer: tok.buffer,
      });
    } else {
      return this.node('Comment', tok, {
        val: tok.val,
        buffer: tok.buffer,
      });
    }
  }

  parseIncludeFilter() {
    const tok = this.expect('filter');
    return this.node('IncludeFilter', tok, {
      name: tok.val,
      attrs: this.parseOptionalAttrs(new Set(), filterOptionPolicy),
    });
  }

  /**
   * filter attrs? text-block
   */

  parseFilter() {
    const tok = this.expect('filter');
    let block;
    const attrs = this.parseOptionalAttrs(new Set(), filterOptionPolicy);

    if (this.peek().type === 'text') {
      const textToken = this.advance();
      block = this.emptyBlock(textToken.loc.start.line);
      this.appendText(block.nodes, textToken);
    } else if (this.peek().type === 'filter') {
      block = this.initBlock(tok.loc.start.line, [this.parseExpr()]);
    } else {
      block = this.parseTextBlock() || this.emptyBlock(tok.loc.start.line);
    }

    return this.node('Filter', tok, {
      name: tok.val,
      block: block,
      attrs: attrs,
    });
  }

  /**
   * 'extends' name
   */

  parseExtends() {
    const tok = this.expect('extends');
    const path = this.expect('path');
    return this.node('Extends', tok, {
      file: this.node('FileReference', path, {
        path: path.val.trim(),
      }),
    });
  }

  /**
   * 'block' name block
   */

  parseBlock() {
    const tok = this.expect('block');

    const node =
      'indent' === this.peek().type
        ? this.block()
        : this.emptyBlock(tok.loc.start.line);
    node.type = 'NamedBlock';
    node.name = tok.val.trim();
    node.mode = tok.mode;
    return this.withLocation(tok, node);
  }

  parseMixinBlock() {
    const tok = this.expect('mixin-block');
    if (!this.inMixin) {
      this.error(
        'BLOCK_OUTSIDE_MIXIN',
        'Anonymous blocks are not allowed unless they are part of a mixin.',
        tok,
      );
    }
    return this.node('MixinBlock', tok);
  }

  parseGiven() {
    const tok = this.expect('given');
    const ctx = this.mixinCtx[this.mixinCtx.length - 1];
    if (ctx === undefined) {
      this.error(
        'GIVEN_OUTSIDE_MIXIN',
        'The given keyword can only be used inside a mixin definition.',
        tok,
      );
    }
    if (ctx !== 'def') {
      this.error(
        'GIVEN_OUTSIDE_MIXIN',
        'The given keyword cannot be used inside a mixin call block.',
        tok,
      );
    }
    return this.node('Given', tok, {
      name: tok.val,
      block:
        'indent' === this.peek().type
          ? this.block()
          : this.emptyBlock(tok.loc.start.line),
    });
  }

  parseVariable() {
    const tok = this.expect('variable');
    if (!this.inMixin) {
      this.error(
        'VARIABLE_OUTSIDE_MIXIN',
        'Variables cannot be used outside mixins',
        tok,
      );
    }
    return this.node('Variable', tok, {
      name: tok.val,
    });
  }

  parseYield() {
    const tok = this.expect('yield');
    return this.node('YieldBlock', tok);
  }

  parseReferences() {
    const tok = this.expect('references');
    const definitions = [];
    while (this.peek().type === 'ref-def') {
      const def = this.advance();
      definitions.push(
        copyAttributeInterpolationSource(
          def,
          this.withLocation(def, {
            name: def.name,
            url: def.url,
            defaultText: def.defaultText || null,
          }),
        ),
      );
    }
    return this.node('References', tok, {
      definitions: definitions,
    });
  }

  parseRefLink() {
    const tok = this.expect('start-ref-link');
    return this.parseRefLinkContent(tok);
  }

  parseRefLinkContent(tok) {
    const name = tok.val;
    const block = this.emptyBlock(tok.loc.start.line);

    while (this.peek().type !== 'end-ref-link') {
      const next = this.peek();
      if (referenceLabelTokens.has(next.type)) {
        const node = this.parseInlineNode();
        if (node) block.nodes.push(node);
      } else {
        this.error(
          'INVALID_TOKEN',
          'Unexpected token in reference link: ' + next.type,
          next,
        );
      }
    }
    this.expect('end-ref-link');

    // Collect optional (attrs) after ]
    return this.node('ReferenceLink', tok, {
      name: name,
      block: block,
      attrs: this.parseOptionalAttrs(new Set(['href'])),
    });
  }

  parseRefImage() {
    const tok = this.expect('start-ref-image');
    return this.parseRefImageContent(tok);
  }

  parseRefImageContent(tok) {
    const name = tok.val;
    const block = this.emptyBlock(tok.loc.start.line);

    while (this.peek().type !== 'end-ref-image') {
      const next = this.peek();
      if (referenceLabelTokens.has(next.type)) {
        const node = this.parseInlineNode();
        if (node) block.nodes.push(node);
      } else {
        this.error(
          'INVALID_TOKEN',
          'Unexpected token in reference image: ' + next.type,
          next,
        );
      }
    }
    this.expect('end-ref-image');

    return this.node('ReferenceImage', tok, {
      name: name,
      block: block,
      attrs: this.parseOptionalAttrs(new Set(['src', 'alt'])),
    });
  }

  parseFootnoteRef() {
    const tok = this.expect('start-footnote-ref');
    return this.parseFootnoteRefContent(tok);
  }

  parseFootnoteRefContent(tok) {
    const name = tok.val;
    this.expect('end-footnote-ref');
    return this.node('FootnoteRef', tok, {
      name: name,
    });
  }

  parseToc() {
    const tok = this.expect('toc');
    return this.node('Toc', tok);
  }

  parseFootnotes() {
    const tok = this.expect('footnotes');
    const definitions = [];

    while (footnoteDefinitionStartTokens.has(this.peek().type)) {
      const defTok = this.advance();
      const name = defTok.val;
      const block = this.emptyBlock(defTok.loc.start.line);
      block.isFootnoteBody = true;
      let pendingSeparator;

      const appendNode = (node) => {
        if (pendingSeparator) {
          const separator = this.textNode(pendingSeparator, ' ');
          separator.isFootnoteSeparator = true;
          block.nodes.push(separator);
          pendingSeparator = undefined;
        }
        block.nodes.push(node);
      };

      while (
        !footnoteDefinitionEndTokens.has(this.peek().type) &&
        this.peek().type !== 'eos'
      ) {
        const next = this.peek();
        if (footnoteDefinitionTokens.has(next.type)) {
          const node = this.parseInlineNode();
          if (node) appendNode(node);
        } else if (next.type === 'newline') {
          const newline = this.advance();
          // A physical line break is a pending semantic boundary, not
          // unconditional output. Leading and terminal boundaries disappear,
          // repeated boundaries coalesce, and the renderer decides whether
          // the surrounding segments produce content after mixin variables
          // have resolved.
          if (block.nodes.length > 0 && !pendingSeparator) {
            pendingSeparator = newline;
          }
        } else {
          this.error(
            'INVALID_TOKEN',
            'Unexpected token in footnote definition: ' + next.type,
            next,
          );
        }
      }
      if (footnoteDefinitionEndTokens.has(this.peek().type)) {
        this.advance();
      } else {
        this.expect('end-footnote-def');
      }

      definitions.push(
        this.withLocation(defTok, {
          name: name,
          block: block,
        }),
      );
    }

    return this.node('Footnotes', tok, {
      definitions: definitions,
    });
  }

  /**
   * include filter* path
   *
   * An unfiltered `.pg` path may consume an `indent`/`outdent` block. Every
   * other path becomes a RawInclude and rejects a following `indent`.
   */

  parseInclude() {
    const tok = this.expect('include');
    const file = {type: 'FileReference', filename: this.filename};
    const node = this.node('Include', tok, {file: file});
    const filters = [];
    while (this.peek().type === 'filter') {
      filters.push(this.parseIncludeFilter());
    }
    const path = this.expect('path');

    file.path = path.val.trim();
    this.withLocation(path, file);

    if (/\.pg$/.test(node.file.path) && !filters.length) {
      node.block =
        'indent' === this.peek().type
          ? this.block()
          : this.emptyBlock(tok.loc.start.line);
    } else {
      node.type = 'RawInclude';
      node.filters = filters;
      if (this.peek().type === 'indent') {
        this.error(
          'RAW_INCLUDE_BLOCK',
          'Raw inclusion cannot contain a block',
          this.peek(),
        );
      }
    }
    return node;
  }

  /**
   * call ident block
   */

  parseCall() {
    const tok = this.expect('call');
    const name = tok.val;
    const args = tok.args;
    const mixin = this.node('Mixin', tok, {
      name: name,
      args: args,
      block: this.emptyBlock(tok.loc.start.line),
      call: true,
      attrs: [],
      attributeBlocks: [],
    });

    this.mixinCtx.push('call');
    try {
      this.tag(mixin);
    } finally {
      this.mixinCtx.pop();
    }
    if (mixin.block.nodes.length === 0) mixin.block = null;
    return mixin;
  }

  /**
   * mixin block
   */

  parseMixin() {
    const tok = this.expect('mixin');
    const name = tok.val;
    const args = tok.args;
    const parameterNames = new Set();

    for (const parameter of args) {
      if (parameterNames.has(parameter.name)) {
        this.error(
          'DUPLICATE_MIXIN_PARAMETER',
          'Duplicate mixin parameter "' + parameter.name + '" is not allowed.',
          tok,
        );
      }
      parameterNames.add(parameter.name);
    }

    if ('indent' === this.peek().type) {
      this.inMixin++;
      this.mixinCtx.push('def');
      let block;
      try {
        block = this.block();
      } finally {
        this.mixinCtx.pop();
        this.inMixin--;
      }

      const slotFlags = mixinSlotFlags(block);

      return this.node('Mixin', tok, {
        name: name,
        args: args,
        block: block,
        call: false,
        usesNamedBlocks: slotFlags.usesNamedBlocks,
        usesUnnamedBlock: slotFlags.usesUnnamedBlock,
      });
    } else {
      this.error(
        'MIXIN_WITHOUT_BODY',
        'Mixin ' + name + ' declared without body',
        tok,
      );
    }
  }

  /**
   * start-pipeless-text
   *   (text | newline
   *     | start-interpolation expr end-interpolation
   *     | start-ref-link ... end-ref-link
   *     | start-ref-image ... end-ref-image
   *     | start-footnote-ref ... end-footnote-ref)*
   * end-pipeless-text
   */

  parseTextBlock() {
    const tok = this.accept('start-pipeless-text');
    if (!tok) return;
    const block = this.emptyBlock(tok.loc.start.line);
    while (this.peek().type !== 'end-pipeless-text') {
      const currentTok = this.peek();
      if (inlineStartTokens.has(currentTok.type)) {
        const node = this.parseInlineNode();
        if (node) block.nodes.push(node);
      } else if (currentTok.type === 'newline') {
        this.advance();
        block.nodes.push(this.textNode(currentTok, '\n'));
      } else {
        this.error(
          'INVALID_TOKEN',
          'Unexpected token type: ' + currentTok.type,
          currentTok,
        );
      }
    }
    this.expect('end-pipeless-text');
    return block;
  }

  /**
   * indent expr* outdent
   */

  block() {
    const tok = this.expect('indent');
    const block = this.emptyBlock(tok.loc.start.line);
    while ('outdent' !== this.peek().type) {
      if ('newline' === this.peek().type) {
        this.advance();
      } else {
        this.appendParsed(block.nodes, this.parseExpr());
      }
    }
    this.expect('outdent');
    return block;
  }

  /**
   * Create an InterpolatedTag from a direct compatibility token, then consume
   * its shared suffix in tag().
   */

  parseInterpolation() {
    const tok = this.advance();
    const tag = this.node('InterpolatedTag', tok, {
      expr: tok.val,
      block: this.emptyBlock(tok.loc.start.line),
      attrs: [],
      attributeBlocks: [],
      isInline: false,
    });

    return this.tag(tag);
  }

  /**
   * Create a Tag from its head token, then consume its shared suffix in tag().
   */

  parseTag() {
    const tok = this.advance();
    const tag = this.node('Tag', tok, {
      name: tok.val,
      block: this.emptyBlock(tok.loc.start.line),
      attrs: [],
      attributeBlocks: [],
      isInline: isInlineHtmlTag(tok.val),
    });

    return this.tag(tag);
  }

  /**
   * Consume the suffix shared by Tag, InterpolatedTag, and Mixin-call nodes.
   * The switches below are the authoritative accepted-token lists.
   */

  tag(tag) {
    let seenAttrs = false;
    const attributeNames = new Set();
    // Attribute and shorthand prefix.
    out: while (true) {
      switch (this.peek().type) {
        case 'id':
        case 'class':
          const tok = this.advance();
          if (tok.type === 'id') {
            if (attributeNames.has('id')) {
              this.duplicateAttribute('id', tok);
            }
            attributeNames.add('id');
          }
          tag.attrs.push(
            this.withLocation(tok, {
              name: tok.type,
              val: tok.val,
            }),
          );
          continue;
        case 'start-attributes':
          if (seenAttrs) {
            this.error(
              'MULTIPLE_ATTRIBUTES',
              'Tags should not have multiple attribute blocks',
              this.peek(),
            );
          }
          seenAttrs = true;
          tag.attrs = tag.attrs.concat(this.attrs(attributeNames));
          continue;
        default:
          break out;
      }
    }

    // An immediate dot selects pipeless-text body handling.
    if ('dot' === this.peek().type) {
      tag.textOnly = true;
      this.advance();
    }

    // Optional immediate inline content, colon expression, or mixin variable.
    if (inlineStartTokens.has(this.peek().type)) {
      // appendParsed uses bounded in-place pushes rather than argument
      // spreading, so a line with many inline shorthands remains safe.
      this.appendParsed(tag.block.nodes, this.parseText());
    } else {
      switch (this.peek().type) {
        case ':': {
          this.advance();
          // The expanded child owns this expression, not subsequent sibling
          // text lines. Only an actual block may join those lines together.
          const expr = this.parseExpr(false);
          tag.block =
            expr.type === 'Block' ? expr : this.initBlock(tag.line, [expr]);
          break;
        }
        case 'newline':
        case 'indent':
        case 'outdent':
        case 'eos':
        case 'start-pipeless-text':
        case 'end-interpolation':
          break;
        default:
          this.error(
            'INVALID_TOKEN',
            'Unexpected token `' +
              this.peek().type +
              '` while parsing tag content',
            this.peek(),
          );
      }
    }

    // Line separators before an optional body.
    while ('newline' === this.peek().type) this.advance();

    // Dot syntax owns a pipeless body; otherwise accept an ordinary block.
    if (tag.textOnly) {
      tag.block = this.parseTextBlock() || this.emptyBlock(tag.line);
    } else if ('indent' === this.peek().type) {
      this.appendParsed(tag.block.nodes, this.block());
    }

    return tag;
  }

  attrs(attributeNames, policy) {
    this.expect('start-attributes');

    const attrs = [];
    attributeNames = attributeNames || new Set();
    let tok = this.advance();
    while (tok.type === 'attribute') {
      const name = policy ? tok.name : asciiLowerCase(tok.name);
      const mergeClass =
        name === 'class' && (!policy || policy.allowDuplicateClass !== false);

      if (policy && policy.reservedNames.has(name)) {
        this.error(
          'RESERVED_FILTER_OPTION',
          'Filter option "' +
            name +
            '" is reserved for the invocation filename.',
          tok,
        );
      }
      if (!mergeClass) {
        if (attributeNames.has(name)) {
          if (policy) {
            this.error(
              'DUPLICATE_FILTER_OPTION',
              'Duplicate filter option "' + name + '" is not allowed.',
              tok,
            );
          } else {
            this.duplicateAttribute(name, tok);
          }
        }
        attributeNames.add(name);
      }
      attrs.push(
        copyAttributeInterpolationSource(
          tok,
          this.withLocation(tok, {
            name: mergeClass ? 'class' : tok.name,
            val: tok.val,
          }),
        ),
      );
      tok = this.advance();
    }
    this.tokens.defer(tok);
    this.expect('end-attributes');
    return attrs;
  }

  parseOptionalAttrs(attributeNames, policy) {
    if (this.peek().type !== 'start-attributes') return [];
    return this.attrs(attributeNames, policy);
  }
}
