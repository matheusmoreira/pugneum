'use strict';

const error = require('pugneum-error');
const literalText = Symbol.for('pugneum.literalText');
const attributeInterpolationSource = Symbol.for(
  'pugneum.attributeInterpolationSource',
);
const attributeInterpolationValue = Symbol.for(
  'pugneum.attributeInterpolationValue',
);

const MAX_PARSE_DEPTH = 256;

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

const referenceLabelTokens = new Set(['text', 'start-interpolation']);
const footnoteDefinitionTokens = new Set([
  ...referenceLabelTokens,
  'start-ref-link',
  'start-ref-image',
  'start-footnote-ref',
]);
const inlineStartTokens = new Set([...footnoteDefinitionTokens, 'variable']);

const filterOptionPolicy = {
  allowDuplicateClass: false,
  reservedNames: new Set(['filename']),
};

class Parser {
  constructor(tokens, {filename, source, mixinContext}) {
    this.tokens = tokens;
    this.index = 0;
    this.filename = filename;
    this.source = source;
    // Variables and anonymous blocks can use an enclosing definition.
    // Only the innermost mixin construct determines whether given is legal.
    this.inMixin = mixinContext.includes('def');
    this.mixinKind = mixinContext.at(-1);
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

  appendParsed(nodes, value) {
    if (value.type === 'Block') {
      for (const child of value.nodes) nodes.push(child);
    } else {
      nodes.push(value);
    }
  }

  error(code, message, token) {
    throw error(code, message, {
      line: token.loc.start.line,
      column: token.loc.start.column,
      filename: this.filename,
      source: this.source,
    });
  }

  duplicateAttribute(name, token) {
    const message = 'Duplicate attribute "' + name + '" is not allowed.';
    if (name === 'id') this.error('DUPLICATE_ID', message, token);
    this.error('DUPLICATE_ATTRIBUTE', message, token);
  }

  advance() {
    return this.tokens[this.index++];
  }

  peek() {
    return this.tokens[this.index];
  }

  parse() {
    return this.parseBody(0, 'eos');
  }

  parseBody(line, end) {
    const block = this.createBlock(line);
    while (this.peek().type !== end) {
      if (!this.accept('newline'))
        this.appendParsed(block.nodes, this.parseExpr());
    }
    this.advance();
    return block;
  }

  expect(type) {
    const tok = this.advance();
    if (tok.type !== type) {
      this.error(
        'INVALID_TOKEN',
        `expected "${type}", but got "${tok.type}"`,
        tok,
      );
    }
    return tok;
  }

  accept(type) {
    if (this.peek().type === type) {
      return this.advance();
    }
  }

  createBlock(line, nodes = []) {
    return {type: 'Block', nodes, line, filename: this.filename};
  }

  parseExpr(multilineText = true) {
    if (++this.depth > MAX_PARSE_DEPTH) {
      this.error(
        'NESTING_TOO_DEEP',
        `Template nesting exceeds maximum depth of ${MAX_PARSE_DEPTH}`,
        this.peek(),
      );
    }
    const expression = this._parseExpr(multilineText);
    this.depth--;
    return expression;
  }

  _parseExpr(multilineText) {
    const type = this.peek().type;
    if (inlineStartTokens.has(type)) return this.parseText(multilineText);

    switch (type) {
      case 'tag':
        return this.parseTag(this.advance());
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
      case 'yield':
        return this.parseYield();
      case 'id':
      case 'class':
        // An implicit div starts at its first shorthand. Leave that token
        // for the ordinary attribute loop.
        return this.parseTag(this.peek(), 'div');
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
    return this.parseTextBlock() || this.createBlock(tok.loc.start.line);
  }

  parseInlineNode() {
    switch (this.peek().type) {
      case 'text': {
        const tok = this.advance();
        if (tok.val !== '') return this.textNode(tok);
        return;
      }
      case 'variable':
        return this.parseVariable();
      case 'start-interpolation': {
        this.advance();
        const expression = this.parseExpr();
        this.expect('end-interpolation');
        return expression;
      }
      case 'start-ref-link':
      case 'start-ref-image':
        return this.parseReference();
      case 'start-footnote-ref':
        return this.parseFootnoteRef();
    }
  }

  parseText(multiline = false) {
    const line = this.peek().loc.start.line;
    const nodes = [];
    while (true) {
      if (inlineStartTokens.has(this.peek().type)) {
        const node = this.parseInlineNode();
        if (node) nodes.push(node);
      } else if (multiline && this.peek().type === 'newline') {
        const newline = this.advance();
        if (inlineStartTokens.has(this.peek().type))
          nodes.push(this.textNode(newline, '\n'));
      } else break;
    }
    return nodes.length === 1 ? nodes[0] : this.createBlock(line, nodes);
  }

  parseComment() {
    const tok = this.advance();
    const block = this.parseTextBlock();
    return block
      ? this.node('BlockComment', tok, {
          val: tok.val,
          block,
          buffer: tok.buffer,
        })
      : this.node('Comment', tok, {val: tok.val, buffer: tok.buffer});
  }

  parseIncludeFilter() {
    const tok = this.advance();
    return this.node('IncludeFilter', tok, {
      name: tok.val,
      attrs: this.parseOptionalAttrs(new Set(), filterOptionPolicy),
    });
  }

  /**
   * filter attrs? text-block
   */

  parseFilter() {
    const tok = this.advance();
    let block;
    const attrs = this.parseOptionalAttrs(new Set(), filterOptionPolicy);

    if (this.peek().type === 'text') {
      block = this.createBlock(this.peek().loc.start.line);
      const text = this.parseInlineNode();
      if (text) block.nodes.push(text);
    } else if (this.peek().type === 'filter') {
      block = this.createBlock(tok.loc.start.line, [this.parseExpr()]);
    } else {
      block = this.parseTextBlock() || this.createBlock(tok.loc.start.line);
    }

    return this.node('Filter', tok, {
      name: tok.val,
      block,
      attrs,
    });
  }

  /**
   * 'extends' name
   */

  parseExtends() {
    const tok = this.advance();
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
    const tok = this.advance();

    const node = this.optionalBlock(tok);
    node.type = 'NamedBlock';
    node.name = tok.val.trim();
    node.mode = tok.mode;
    return this.withLocation(tok, node);
  }

  parseMixinBlock() {
    const tok = this.advance();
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
    const tok = this.advance();
    if (this.mixinKind === undefined) {
      this.error(
        'GIVEN_OUTSIDE_MIXIN',
        'The given keyword can only be used inside a mixin definition.',
        tok,
      );
    }
    if (this.mixinKind === 'call') {
      this.error(
        'GIVEN_OUTSIDE_MIXIN',
        'The given keyword cannot be used inside a mixin call block.',
        tok,
      );
    }
    return this.node('Given', tok, {
      name: tok.val,
      block: this.optionalBlock(tok),
    });
  }

  parseVariable() {
    const tok = this.advance();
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
    const tok = this.advance();
    return this.node('YieldBlock', tok);
  }

  parseReferences() {
    const tok = this.advance();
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
      definitions,
    });
  }

  parseReference() {
    const tok = this.advance();
    const image = tok.type === 'start-ref-image';
    const end = image ? 'end-ref-image' : 'end-ref-link';
    const block = this.createBlock(tok.loc.start.line);

    while (!this.accept(end)) {
      const next = this.peek();
      if (!referenceLabelTokens.has(next.type)) {
        const kind = image ? 'image' : 'link';
        this.error(
          'INVALID_TOKEN',
          'Unexpected token in reference ' + kind + ': ' + next.type,
          next,
        );
      }
      const node = this.parseInlineNode();
      if (node) block.nodes.push(node);
    }

    return this.node(image ? 'ReferenceImage' : 'ReferenceLink', tok, {
      name: tok.val,
      block,
      attrs: this.parseOptionalAttrs(
        new Set(image ? ['src', 'alt'] : ['href']),
      ),
    });
  }

  parseFootnoteRef() {
    const tok = this.advance();
    this.expect('end-footnote-ref');
    return this.node('FootnoteRef', tok, {name: tok.val});
  }

  parseToc() {
    const tok = this.advance();
    return this.node('Toc', tok);
  }

  parseFootnotes() {
    const tok = this.advance();
    const definitions = [];

    while (this.peek().type === 'start-footnote-def') {
      const defTok = this.advance();
      const name = defTok.val;
      const block = this.createBlock(defTok.loc.start.line);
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
        this.peek().type !== 'end-footnote-def' &&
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
      this.expect('end-footnote-def');

      definitions.push(
        this.withLocation(defTok, {
          name,
          block,
        }),
      );
    }

    return this.node('Footnotes', tok, {
      definitions,
    });
  }

  /**
   * include filter* path
   *
   * An unfiltered `.pg` path may consume an `indent`/`outdent` block. Every
   * other path becomes a RawInclude and rejects a following `indent`.
   */

  parseInclude() {
    const tok = this.advance();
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
      node.block = this.optionalBlock(tok);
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
    const tok = this.advance();
    const {val: name, args} = tok;
    const mixin = this.node('Mixin', tok, {
      name,
      args,
      block: this.createBlock(tok.loc.start.line),
      call: true,
    });

    // A call expands into a fragment, which has no attribute target.
    // Its arguments are already part of the call token.
    const suffix = this.peek();
    if (
      suffix.type === 'class' ||
      suffix.type === 'id' ||
      suffix.type === 'start-attributes'
    ) {
      this.error(
        'UNSUPPORTED_MIXIN_CALL_ATTRIBUTES',
        `Mixin call '+${name}' cannot receive attributes. Apply them to an element inside the mixin.`,
        suffix,
      );
    }

    const outer = this.mixinKind;
    this.mixinKind = 'call';
    this.tagBody(mixin);
    this.mixinKind = outer;
    if (mixin.block.nodes.length === 0) mixin.block = null;
    return mixin;
  }

  /**
   * mixin block
   */

  parseMixin() {
    const tok = this.advance();
    const {val: name, args} = tok;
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

    if (this.peek().type !== 'indent') {
      this.error(
        'MIXIN_WITHOUT_BODY',
        'Mixin ' + name + ' declared without body',
        tok,
      );
    }

    const outer = this.mixinKind;
    const inMixin = this.inMixin;
    this.inMixin = true;
    this.mixinKind = 'def';
    const block = this.block();
    this.mixinKind = outer;
    this.inMixin = inMixin;
    return this.node('Mixin', tok, {name, args, block, call: false});
  }

  parseTextBlock() {
    const tok = this.accept('start-pipeless-text');
    if (!tok) return;
    const block = this.createBlock(tok.loc.start.line);
    while (!this.accept('end-pipeless-text')) {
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
    return block;
  }

  optionalBlock(tok) {
    return this.peek().type === 'indent'
      ? this.block()
      : this.createBlock(tok.loc.start.line);
  }

  block() {
    return this.parseBody(this.expect('indent').loc.start.line, 'outdent');
  }

  parseTag(head, name = head.val) {
    const tag = this.node('Tag', head, {
      name,
      block: this.createBlock(head.loc.start.line),
      attrs: [],
    });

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

    return this.tagBody(tag);
  }

  // Tags and mixin calls share the same kinds of body.
  tagBody(tag) {
    const pipeless = this.accept('dot');

    // Optional immediate inline content, colon expression, or mixin variable.
    if (inlineStartTokens.has(this.peek().type)) {
      this.appendParsed(tag.block.nodes, this.parseText());
    } else {
      switch (this.peek().type) {
        case ':': {
          this.advance();
          // The expanded child owns this expression, not subsequent sibling
          // text lines. Only an actual block may join those lines together.
          const expr = this.parseExpr(false);
          tag.block =
            expr.type === 'Block' ? expr : this.createBlock(tag.line, [expr]);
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
    if (pipeless) {
      tag.block = this.parseTextBlock() || this.createBlock(tag.line);
    } else if ('indent' === this.peek().type) {
      this.appendParsed(tag.block.nodes, this.block());
    }

    return tag;
  }

  attrs(attributeNames, policy) {
    this.expect('start-attributes');

    const attrs = [];
    attributeNames = attributeNames || new Set();
    while (this.peek().type === 'attribute') {
      const tok = this.advance();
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
    }
    this.expect('end-attributes');
    return attrs;
  }

  parseOptionalAttrs(attributeNames, policy) {
    if (this.peek().type !== 'start-attributes') return [];
    return this.attrs(attributeNames, policy);
  }
}

module.exports = {Parser, MAX_PARSE_DEPTH};
