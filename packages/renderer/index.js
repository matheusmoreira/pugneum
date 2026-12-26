const {
  asciiLowerCase,
  compactSvg,
  elementNamespace,
  emitAttributes,
  escapeText,
  hasFootnoteContent,
  htmlTextOnly,
  htmlVoid,
  isFootnoteSeparator,
  sanitizeCommentContent,
} = require('./markup');
const makeError = require('pugneum-error');
const walk = require('pugneum-walker');

module.exports = render;

function requiredStage(node) {
  switch (node.type) {
    case 'RawInclude':
      return node.filters.length ? 'filter' : 'load -> link.assemble';
    case 'Extends':
    case 'Include':
    case 'FileReference':
      return 'load -> link.assemble';
    case 'Filter':
    case 'IncludeFilter':
      return 'filter';
    default:
      return 'link.resolve';
  }
}

function validate(node, options, compilation) {
  try {
    walk.validate(node, {
      compilationContext: compilation,
      maxDepth: walk.MAX_AST_DEPTH,
      locate: (_, coordinates) => makeError.location(coordinates, options),
    });
  } catch (failure) {
    if (failure?.code !== 'INVALID_AST') throw failure;
    const location = makeError.location(failure, options);
    if (
      failure.kind === 'shape' &&
      failure.nodeType === 'Tag' &&
      failure.field === 'name'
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

function render(ast, options = {}) {
  if (
    options === null ||
    typeof options !== 'object' ||
    Array.isArray(options)
  ) {
    throw new TypeError('options must be an object (non-null and non-array)');
  }
  const compilation = makeError.getCompilationContext(options);
  validate(ast, options, compilation);

  const output = [];
  let pendingSurrogateLocation;

  function chargeOutput(bytes, location) {
    compilation.charge('outputBytes', bytes, location, 'rendering HTML output');
  }

  // Only charge chunks that reach the final output. Captured footnote lines
  // and comment bodies still need trimming or escaping before that point.
  function writeOutput(str, location) {
    if (!str.length) return;
    let bytes = Buffer.byteLength(str, 'utf8');
    if (pendingSurrogateLocation) {
      // A leading low surrogate costs three bytes alone, four as a pair.
      if (/^[\uDC00-\uDFFF]/.test(str)) bytes++;
      else chargeOutput(3, pendingSurrogateLocation);
    }
    if (/[\uD800-\uDBFF]$/.test(str)) {
      bytes -= 3;
      pendingSurrogateLocation = location;
    } else {
      pendingSurrogateLocation = null;
    }
    chargeOutput(bytes, location);
    output.push(str);
  }

  function rejectVoidContent(tag) {
    throw makeError(
      'VOID_ELEMENT_WITH_CONTENT',
      `${tag.name} is a self closing element: <${tag.name}> but contains nested content`,
      makeError.location(tag, options),
    );
  }

  function visit(node, parent, write) {
    const location = makeError.location(node, options);
    compilation.charge('astNodes', 1, location, 'rendering AST nodes');
    switch (node.type) {
      case 'Block':
      case 'NamedBlock':
        if (node.type === 'Block' && node.isFootnoteBody)
          return renderFootnoteBody(node, parent, write, location);
        for (const child of node.nodes) visit(child, parent, write);
        return;
      case 'Doctype':
        if (parent.voidTag) rejectVoidContent(parent.voidTag);
        return write('<!DOCTYPE html>', location);
      case 'Html':
      case 'Text':
        if (parent.voidTag) {
          if (/[^ \t\r\n\f]/.test(node.val)) rejectVoidContent(parent.voidTag);
        } else
          write(
            node.type === 'Html' || parent.rawText
              ? node.val
              : escapeText(node.val),
            location,
            node.type === 'Text',
          );
        return;
      case 'Tag':
        if (parent.voidTag) rejectVoidContent(parent.voidTag);
        return renderTag(node, parent, write, location);
      case 'Comment':
      case 'BlockComment': {
        if (!node.buffer) return;
        if (parent.voidTag) rejectVoidContent(parent.voidTag);
        const body = [node.val || ''];
        if (node.type === 'BlockComment')
          visit(
            node.block,
            {...parent, rawText: true, textOnly: true},
            (chunk) => body.push(chunk),
          );
        write('<!--', location);
        write(sanitizeCommentContent(body.join('')), location);
        write('-->', location);
        return;
      }
      case 'YieldBlock':
        // The linker replaces filled yields with Blocks.
        return;
      default:
        throw makeError(
          'UNRESOLVED_AST_NODE',
          `AST node type '${node.type}' requires ${requiredStage(
            node,
          )} before render`,
          location,
        );
    }
  }

  function renderFootnoteBody(block, parent, write, location) {
    let wroteContent = false;
    const line = [];
    let startsWithText;
    const collect = (chunk, origin, literal) => {
      if (!chunk.length) return;
      if (!line.length) startsWithText = literal;
      line.push(chunk);
    };
    function finishLine() {
      const rendered = line.join('');
      line.length = 0;
      if (!hasFootnoteContent(rendered)) return;
      if (wroteContent) write(' ', location);
      write(rendered, location, startsWithText);
      wroteContent = true;
    }
    for (const child of block.nodes) {
      if (isFootnoteSeparator(child)) finishLine();
      else visit(child, parent, collect);
    }
    finishLine();
  }

  function renderTag(tag, parent, write, location) {
    const {name, attrs, block} = tag;
    const normalizedName = asciiLowerCase(name);
    const namespace = elementNamespace(parent, normalizedName);
    const empty = block.type === 'Block' && block.nodes.length === 0;
    const emit = (chunk) => write(chunk, location);
    emit('<');
    emit(name);
    emitAttributes(attrs, emit, (name, attr) => {
      throw makeError(
        name === 'id' ? 'DUPLICATE_ID' : 'DUPLICATE_ATTRIBUTE',
        'Duplicate attribute "' + name + '" is not allowed.',
        makeError.location(
          {
            filename: attr.filename ?? tag.filename,
            line: attr.line ?? tag.line,
            column: attr.column ?? tag.column,
          },
          options,
        ),
      );
    });

    if (namespace === 'html' && htmlVoid.has(normalizedName)) {
      if (!empty) visit(block, {voidTag: tag}, write);
      emit('>');
      return;
    }

    if (
      namespace === 'svg' &&
      empty &&
      (tag.selfClosing || compactSvg.has(normalizedName))
    ) {
      emit(' />');
      return;
    }

    emit('>');
    const rawText =
      namespace === 'html' &&
      (normalizedName === 'script' || normalizedName === 'style');
    // Markup nested in a text control, raw text or a comment is text.
    // Its apparent start tags do not consume a newline during HTML parsing.
    const textOnly =
      parent.textOnly ||
      (namespace === 'html' && htmlTextOnly.has(normalizedName));
    const context = {name: normalizedName, namespace, attrs, rawText, textOnly};
    if (
      !parent.textOnly &&
      namespace === 'html' &&
      (normalizedName === 'pre' || normalizedName === 'textarea')
    ) {
      // HTML consumes one LF after the start tag. Only compensate literal
      // text at that boundary. Trusted HTML controls its own serialization.
      let first = true;
      visit(block, context, (chunk, origin, literal) => {
        if (!chunk.length) return;
        if (first && literal && /^[\r\n]/.test(chunk)) write('\n', origin);
        first = false;
        write(chunk, origin);
      });
    } else visit(block, context, write);
    emit('</');
    emit(name);
    emit('>');
  }

  visit(ast, {namespace: 'html'}, writeOutput);
  if (pendingSurrogateLocation) chargeOutput(3, pendingSurrogateLocation);
  return output.join('');
}
