'use strict';

const {
  Lexer,
  validateWarnings,
  assertInterpolationSource,
  bracketShorthandBySigil,
  isInlineStart,
  decodeResource,
  interpolationOpenerIsLive,
  footnoteIdentifierRe,
  horizontalWhitespaceRe,
  mixinArgumentsFrame,
  parenShorthandBySigil,
  parseExpressionUntil,
  parseVariableAt,
  readLeadingField,
  retainAttributeInterpolationSource,
  scanMixinArguments,
  trimAsciiWhitespaceStart,
  validVariableAt,
  variableMarkers,
} = require('pugneum-lexer/tokens');
const {
  findInterpolationEnd,
  isEscapedBracketOpener,
  parseBracketContent,
  parseTextUntil,
  scanInlineGroupAt,
  readHead,
} = require('./inline-boundaries');

const {MAX_PARSE_DEPTH, Parser} = require('./parser');
const MAX_INLINE_ELEMENT_DEPTH = MAX_PARSE_DEPTH - 1;

// A diagnostic can belong to any element, including a shorthand with
// attached attributes. Validate one complete outer expression at a time.
function invalidExpression(reader, from) {
  const tokens = reader.tokens.slice(from);
  tokens.push(reader.tokEnd(reader.tok('eos')));
  try {
    new Parser(tokens, {mixinContext: ['def']}).parse();
    return false;
  } catch (failure) {
    if (!failure.code?.startsWith('PUGNEUM:')) throw failure;
    return true;
  }
}

// Only trials can continue after an error, and only across complete groups.
function readExpressions(line, visit) {
  const evidence = {variables: new Map(), invalid: false};
  const reader = new InlineReader('', {}, {originalInput: line, evidence});
  reader.onElement = (start, from, unfinished) => {
    visit(reader, {
      start,
      from,
      end: unfinished ? undefined : reader.colno - 1,
    });
    evidence.invalid = false;
  };
  try {
    reader.addText('text', line);
  } catch (failure) {
    if (!failure.code?.startsWith('PUGNEUM:')) throw failure;
  }
}

// In the authored reading a closed invalid variable remains one text token.
// Keep it until we know which generated groups have actually finished before
// the next diagnostic. A successful authored group alone proves nothing
// about the reach of an opener introduced by escaping its contents.
function diagnosticMarkers(source) {
  const {line, offset} = foldedSource(source);
  const markers = [];
  readExpressions(line, (reader, {start, from}) => {
    const {variables, invalid} = reader.evidence;
    if (!variables.size || (!invalid && !invalidExpression(reader, from)))
      return;
    for (const [index, {length, prefix}] of variables) {
      const end = index + length;
      const escapes = [];
      // A child already used to find the field's boundary must keep its
      // own delimiters. In particular, its quotes cannot close the field.
      for (let i = index + 2; i < end - 1; i++) {
        const child = reader.committed.get(i);
        if (child && i + child.length <= end - 1) {
          i += child.length - 1;
        } else if ('()[]\\'.includes(line[i]) || line.startsWith('#{', i)) {
          escapes.push(offset(i));
        }
      }
      if (!escapes.length) continue;
      markers.push({
        start: offset(index),
        end: offset(end),
        prefix,
        escapes,
        errorStart: offset(start),
      });
    }
    variables.clear();
  });
  return markers;
}

function preserveDiagnostics(projection, markers, view) {
  const {line, offset} = foldedSource(view.text);
  const spans = [];
  readExpressions(line, (reader, {start, end}) => {
    if (end !== undefined)
      spans.push({
        start: view.authored(offset(start)),
        end: view.authored(offset(end)),
      });
  });
  let next = 0;
  for (const {start, end, prefix, escapes, errorStart} of markers) {
    if (projection.markers.has(start)) continue;
    // Only a group containing this punctuation can settle it. An
    // unrelated sibling can finish while an earlier opener stays live.
    const loose = [];
    for (const at of escapes) {
      while (next < spans.length && spans[next].end <= at) next++;
      const group = spans[next];
      if (!group || group.start > at || group.end > errorStart) loose.push(at);
    }
    if (!loose.length) continue;
    projection.protect(start, prefix);
    projection.markers.set(start, end);
    for (const at of loose) projection.protect(at, '\\');
  }
}

// Outside groups, physical lines retain their authored indentation. Every
// continuation inside a group contributes one space and its unindented tail.
function foldedLine(value, first) {
  return first ? value : trimAsciiWhitespaceStart(value);
}

// Public helpers accept authored strings, including CRLF. Keep the boundary
// after each logical unit so generated escapes and returned spans still index
// the original UTF-16 source.
function foldedSource(source) {
  if (!/[\r\n]/.test(source)) return {line: source, offset: (i) => i};
  const pieces = source.split(/(\r\n?|\n)/);
  const offsets = [];
  let start = 0;
  let line = '';
  for (let i = 0; i < pieces.length; i += 2) {
    const value = pieces[i];
    const text = foldedLine(value, i === 0);
    if (i) line += ' ';
    line += text;
    for (let j = value.length - text.length; j <= value.length; j++)
      offsets.push(start + j);
    start += value.length + (pieces[i + 1]?.length ?? 0);
  }
  return {line, offset: (i) => offsets[i]};
}

function scanInlineGroup(source, start) {
  if (!isInlineStart(source, start)) return -1;
  const {line, offset} = foldedSource(source.slice(start));
  const end = scanInlineGroupAt(line, 0);
  return end === -1 ? -1 : start + offset(end);
}

// Generated inline text only inserts escapes, introducers and quotes.
// Retain their positions so a caller can split the authored text at the
// boundaries of the exact spelling that will be parsed.
class InlineProjection {
  constructor(base) {
    this.insertions = new Map(base?.insertions);
    this.markers = new Map(base?.markers);
  }

  // A syntax change belongs to one authored position even when a
  // reader revisits that position through an enclosing diagnostic.
  protect(at, value) {
    if (!this.insertions.has(at)) this.insertions.set(at, value);
  }

  insert(at, value) {
    this.insertions.set(at, (this.insertions.get(at) ?? '') + value);
  }

  view(source) {
    const positions = [];
    const pieces = [];
    let copied = 0;
    let extra = 0;
    for (const at of Array.from(this.insertions.keys()).sort((a, b) => a - b)) {
      const value = this.insertions.get(at);
      pieces.push(source.slice(copied, at), value);
      copied = at;
      extra += value.length;
      positions.push({at, after: at + extra, extra});
    }
    pieces.push(source.slice(copied));
    const text = pieces.join('');
    function shift(index, key) {
      let lo = 0,
        hi = positions.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (positions[mid][key] <= index) lo = mid + 1;
        else hi = mid;
      }
      return lo ? positions[lo - 1].extra : 0;
    }
    return {
      text,
      authored: (index) => index - shift(index, 'after'),
      projected: (index) => index + shift(index, 'at'),
    };
  }

  apply(source) {
    const {text, authored, projected} = this.view(source);
    return {
      text,
      scanProtectedMarker: (start) => this.markers.get(start) ?? -1,
      scanInlineGroup(start) {
        const end = scanInlineGroup(text, projected(start));
        return end === -1 ? -1 : authored(end);
      },
    };
  }
}

function escapeInlineInterpolations(source) {
  return prepareInlineText(source).text;
}

function inlineFields(view) {
  // Only the grammar consuming a field can mark it. Reference identifiers
  // and attribute names keep their exact spelling.
  const {line, offset} = foldedSource(view.text);
  const inlineMarkers = {
    line,
    replacements: new Map(),
    calls: [],
    through: 0,
  };
  const reader = new InlineReader(
    line,
    {},
    {originalInput: line, inlineMarkers},
  );
  try {
    reader.addText('text', line);
  } catch (failure) {
    if (!failure.code?.startsWith('PUGNEUM:')) throw failure;
    // An absent replacement in a consumed field means keep its spelling.
    // Only unread text still needs a fallback. Protect valid bindings there
    // without turning the punctuation of an invalid name into prose.
    for (const marker of variableMarkers(line.slice(inlineMarkers.through))) {
      const index = inlineMarkers.through + marker;
      if (!inlineMarkers.replacements.has(index))
        inlineMarkers.replacements.set(index, '\\');
    }
  }

  return {
    ...inlineMarkers,
    line,
    offset: (index) => view.authored(offset(index)),
  };
}

function prepareInlineText(source) {
  assertInterpolationSource(source);
  const diagnostics = new InlineProjection();
  if (!source.includes('#{')) return diagnostics.apply(source);

  const markers = diagnosticMarkers(source);
  for (;;) {
    // Adding protection changes which fields own the following text.
    // Keep only confirmed escapes between passes. Each retry protects
    // at least one more marker at its original source position.
    const projection = new InlineProjection(diagnostics);
    generateInlineText(source, projection);
    if (markers.length)
      preserveDiagnostics(diagnostics, markers, projection.view(source));
    if (projection.markers.size === diagnostics.markers.size)
      return projection.apply(source);
  }
}

function generateInlineText(source, projection) {
  // Literal punctuation can change which reader owns a later field.
  let fields;
  for (;;) {
    fields = inlineFields(projection.view(source));
    const before = projection.insertions.size;
    for (const [index, prefix] of fields.replacements) {
      // Plain names can wait. A text introducer at a head affects its body.
      if (prefix === '\\' && validVariableAt(fields.line, index)) continue;
      if (interpolationOpenerIsLive(fields.line, index))
        projection.protect(fields.offset(index), prefix);
    }
    if (projection.insertions.size === before) break;
  }
  quoteArguments(projection, source, fields);
  for (const [index, prefix] of fields.replacements) {
    if (interpolationOpenerIsLive(fields.line, index))
      projection.insert(fields.offset(index), prefix);
  }
}

// A top-level call receives an unquoted argument verbatim, whereas a nested
// call decodes its interpolation escapes. Quoted literal arguments have the
// same value in both positions. Ask the inline parser which calls actually
// execute so call-like text in code, image alternatives and attributes stays
// in its original spelling.
function quoteArguments(projection, source, {line, offset, calls}) {
  for (const token of calls) {
    if (!token.args.some((arg) => arg.includes('#{'))) continue;
    const unquoted = [];
    const start = line.indexOf('(', token.loc.start.column - 1) + 1;
    scanMixinArguments(line, start, mixinArgumentsFrame(), undefined, unquoted);
    if (!unquoted.some(({value}) => !variableMarkers(value).next().done))
      continue;
    // Parentheses may balance across two unquoted arguments. Quote the whole
    // unquoted portion of the list to preserve these argument boundaries.
    for (const {start, value} of unquoted) {
      const from = offset(start);
      const to = offset(start + value.length);
      projection.insert(from, '"');
      for (const match of source.slice(from, to).matchAll(/\\+|"/g)) {
        const at = from + match.index;
        if (match[0] === '"') projection.insert(at, '\\');
        else if (!validVariableAt(source, at + match[0].length))
          projection.insert(at, match[0]);
      }
      projection.insert(to, '"');
    }
  }
}

const inlineShorthandByKind = {
  link: {handler: 'handleLinkShorthand'},
  image: {handler: 'handleImageShorthand'},
  strong: {
    handler: 'handleInlineShorthand',
    handlerArgs: ['strong'],
  },
  emphasis: {
    handler: 'handleInlineShorthand',
    handlerArgs: ['em'],
  },
  del: {handler: 'handleInlineShorthand', handlerArgs: ['del']},
  ins: {handler: 'handleInlineShorthand', handlerArgs: ['ins']},
  sup: {handler: 'handleInlineShorthand', handlerArgs: ['sup']},
  kbd: {handler: 'handleInlineShorthand', handlerArgs: ['kbd']},
  sub: {handler: 'handleInlineShorthand', handlerArgs: ['sub']},
  abbr: {handler: 'handleAbbrShorthand'},
  code: {handler: 'handleCodeShorthand'},
  interpolation: {handler: 'handleInterpolation'},
  reference: {handler: 'handleRefLink'},
  'ref-image': {handler: 'handleRefImage'},
  'footnote-ref': {handler: 'handleFootnoteRef'},
};

const literalText = Symbol.for('pugneum.literalText');
function referenceFields(content) {
  const separator = content.search(horizontalWhitespaceRe);
  const name = (
    separator === -1 ? content : content.slice(0, separator)
  ).replace(/\\([\\\]])/g, '$1');
  return separator === -1
    ? {name, payload: null, payloadStart: content.length}
    : {
        name,
        payload: content.slice(separator + 1),
        payloadStart: separator + 1,
      };
}

// Code-span content is literal text and is NOT re-interpolated downstream, so an
// escaped \#{ must become the literal #{ right here — this is how a table cell's
// neutralized `#{` renders correctly inside `(...). The \# strip is scoped to a
// following `{` on purpose: `#` is
// only special as the head of an interpolation, so a bare \# elsewhere in a code
// span (e.g. `\#general`) keeps its backslash, exactly as base and every other
// shorthand do — only the interpolation sigil the table filter neutralizes is
// unescaped here.
function unescapeCodeSpan(str) {
  return str.replace(/\\([()\\'"])|\\(#)(?=\{)/g, '$1$2');
}

class InlineReader extends Lexer {
  constructor(input, options, childContext = {}) {
    super(input, options, childContext);
    this.referenceText = childContext.referenceText || false;
    this.evidence = childContext.evidence;
    this.literalBindings = childContext.literalBindings || false;
    this.inlineOffset = childContext.inlineOffset ?? 0;
    this.committed = childContext.committed ?? new Map();
    this.depth = childContext.depth || 0;
    this.inlineMarkers = childContext.inlineMarkers;
    if (this.inlineMarkers) this.onBinding = this.recordInlineMarker;
  }

  // A child passes tokens to its parent only after a successful read.
  // Preserve completed decisions even if a later child fails. Generation
  // works on one folded line, with absolute offsets into that same line.
  tokEnd(token) {
    if (this.inlineMarkers) {
      this.inlineMarkers.through = this.inlineOffset + this.colno - 1;
      if (token.type === 'call') this.inlineMarkers.calls.push(token);
    }
    return super.tokEnd(token);
  }

  recordInlineMarker(offset, prefix = '\\') {
    const location = this.sourceLocation(this.lineno, this.colno + offset);
    this.inlineMarkers.replacements.set(location.column - 1, prefix);
  }

  recordInlineBindings(value, offset) {
    for (const marker of variableMarkers(value))
      this.recordInlineMarker(offset + marker);
  }

  // Both expression heads and inline text can meet a malformed variable.
  // Only a trial may continue, and only at a known closing brace.
  skipInvalidVariable(variable, prefix = '\\') {
    if (!this.evidence || variable.length === undefined)
      this.raiseVariableError(variable);
    this.evidence.variables.set(this.inlineOffset + this.colno - 1, {
      length: variable.length,
      prefix,
    });
    // Marker text can itself satisfy a required child after a colon.
    // Keep that token while checking the rest of the expression.
    const text = this.tok('text', '#{' + variable.name + '}');
    this.incrementColumn(variable.length);
    this.tokens.push(this.tokEnd(text));
    return variable.length;
  }

  emitVariable() {
    // A literal at an expression head needs a text introducer. Omit its
    // optional space, which would split an unquoted abbreviation word.
    const prefix = '|\\';
    if (!this.inlineMarkers) {
      const variable = parseVariableAt(this.input, 0);
      if (variable.error)
        return this.consume(this.skipInvalidVariable(variable, prefix));
      return super.emitVariable(variable);
    }
    this.recordInlineMarker(0, prefix);
    this.consume(2);
    this.incrementColumn(2);
  }

  addText(type, value, prefix, escaped) {
    if (this.inlineMarkers)
      this.inlineMarkers.through = this.inlineOffset + this.colno - 1;
    prefix = prefix || '';
    escaped = escaped || 0;
    // Readers share boundaries only within this logical span. Every child
    // reads a slice at its parent's current offset. Diagnostic coordinates
    // can repeat, even across two lines folded into the same expression.
    const endColumn = this.inlineOffset + this.colno + value.length;
    this.inlineBoundaryCache = {
      childSpan: (distance) => {
        const column = endColumn - distance;
        return this.committed.get(column - 1);
      },
      commitReading: (length, children) => {
        // Nested readers consume bounded slices, sometimes ending before
        // the parent's closer. Keep the original choices at their offsets
        // within the shared logical span.
        const offset = endColumn - length - 1;
        for (const [start, span] of children)
          this.committed.set(offset + start, span);
      },
    };
    // Candidate handlers consume their own syntax, but the surrounding text's
    // ordinary parenthesis depth must survive each dispatch.
    let parenDepth = 0;
    let sawInlineConstruct = false;

    while (true) {
      let earliest;
      let scanPos = 0;

      for (;;) {
        earliest = this.findEarliestCandidate(value, scanPos, parenDepth);

        if (!earliest) {
          value = prefix + value.substring(scanPos);
          this.emitInlineText(type, value, escaped, !sawInlineConstruct);
          return;
        }

        parenDepth = earliest.parenDepth;
        if (earliest.kind !== 'escaped') {
          prefix = prefix + value.substring(scanPos, earliest.pos);
          value = value.substring(earliest.pos);
          earliest.pos = 0;
          break;
        }

        const segment = value.substring(scanPos, earliest.pos);
        // Sigil-specific escapes like \*( produce literals containing brackets
        // that the end-of-interpolation scanner would count for depth. Track them.
        // Standalone delimiter escapes (\(, \), \\, \', \") produce single-char
        // literals that are text content, not bracket structure.
        if (earliest.literal.length > 1) {
          for (let ci = 0; ci < earliest.literal.length; ci++) {
            if (earliest.literal[ci] === '(') parenDepth++;
            else if (earliest.literal[ci] === ')' && parenDepth > 0)
              parenDepth--;
          }
        }

        prefix = prefix + segment + earliest.literal;
        scanPos = earliest.pos + 1 + earliest.literal.length;
        escaped++;
      }

      if (earliest.kind === 'end') {
        this.emitInlineText(
          type,
          prefix + value.substring(0, earliest.pos),
          escaped,
        );
        this.ended = true;
        this.input = value.slice(earliest.pos + 1) + this.input;
        return;
      }

      const from = this.tokens.length;
      let remainder;
      try {
        remainder = this._processInlineElement(
          type,
          value,
          prefix,
          escaped,
          earliest,
        );
      } catch (error) {
        if (!this.evidence || !error.code?.startsWith('PUGNEUM:')) throw error;
        // Only a trial can resume after a failed sibling. The same grammar
        // must have a complete boundary before we visit any later children.
        const end = scanInlineGroupAt(
          value,
          0,
          this.inlineBoundaryCache,
          this.referenceText,
        );
        this.evidence.invalid = true;
        if (end < 0) {
          if (this.onElement && isInlineStart(value, 0))
            this.onElement(endColumn - value.length - 1, from, true);
          throw error;
        }
        remainder = value.slice(end);
        this.colno = endColumn - this.inlineOffset - remainder.length;
      }
      if (this.onElement && isInlineStart(value, 0))
        this.onElement(endColumn - value.length - 1, from);
      sawInlineConstruct = true;
      value = remainder;
      prefix = '';
      escaped = 0;
    }
  }

  emitInlineText(type, value, escaped, preserveEmpty) {
    const tok = value || preserveEmpty ? this.tok(type, value) : null;
    this.incrementColumn(value.length + (escaped || 0));
    if (tok) this.tokens.push(this.tokEnd(tok));
  }

  _processInlineElement(type, value, prefix, escaped, earliest) {
    if (earliest.kind === 'variable') {
      return this.handleVariableRef(type, value, prefix, escaped, earliest);
    }
    if (earliest.kind === 'invalid-variable') {
      this.incrementColumn(prefix.length + earliest.pos + escaped);
      return value.slice(this.skipInvalidVariable(earliest.variable));
    }

    const descriptor = inlineShorthandByKind[earliest.kind];
    return this[descriptor.handler](
      type,
      value,
      prefix,
      escaped,
      earliest.pos,
      ...(descriptor.handlerArgs || []),
    );
  }

  findEarliestCandidate(value, startPos, initialParenDepth) {
    startPos = startPos || 0;
    const interpolated = this.interpolated;
    const interpolationAllowed = this.interpolationAllowed;

    // Single left-to-right scan returning the earliest inline candidate. The
    // candidate kinds are positionally disjoint (each begins with a distinct
    // character or sigil+delimiter pair), so the first position carrying any
    // candidate is the earliest — no need to run a separate full-tail indexOf
    // per construct and sort, which scanned O(constructs * tail) on every call
    // and made a line of N escapes/shorthands O(N^2).
    let parenDepth = initialParenDepth || 0;
    for (let i = startPos; i < value.length; i++) {
      const ch = value[i];

      if (ch === '\\') {
        if (interpolationAllowed) {
          const next = value[i + 1];
          if (next === '\\') {
            return {pos: i, kind: 'escaped', literal: '\\', parenDepth};
          }
          const after = value[i + 2];
          if (
            !this.literalBindings &&
            after === '(' &&
            parenShorthandBySigil[next] !== undefined
          ) {
            return {
              pos: i,
              kind: 'escaped',
              literal: next + '(',
              parenDepth,
            };
          }
          if (isEscapedBracketOpener(value, i)) {
            return {
              pos: i,
              kind: 'escaped',
              literal: next + '[',
              parenDepth,
            };
          }
          if (
            (interpolated &&
              (next === '(' || next === ')' || next === "'" || next === '"')) ||
            (this.referenceText && (next === '[' || next === ']'))
          ) {
            return {pos: i, kind: 'escaped', literal: next, parenDepth};
          }
          if (
            next === '#' &&
            after === '{' &&
            (!this.literalBindings || validVariableAt(value, i + 1))
          ) {
            return {pos: i, kind: 'escaped', literal: '#{', parenDepth};
          }
        }
        // Backslash that is not a recognized escape: skip the escaped char so
        // it cannot start a construct or count toward interpolation paren depth
        // (matches the original paren-tracking pass, which skipped 2 on '\\').
        i++;
        continue;
      }

      if (interpolationAllowed) {
        const next = value[i + 1];
        if (
          !this.literalBindings &&
          next === '(' &&
          parenShorthandBySigil[ch] !== undefined
        ) {
          return {
            pos: i,
            kind: parenShorthandBySigil[ch],
            parenDepth,
          };
        }
        if (
          !this.referenceText &&
          !this.literalBindings &&
          next === '[' &&
          bracketShorthandBySigil[ch] !== undefined
        ) {
          return {
            pos: i,
            kind: bracketShorthandBySigil[ch],
            parenDepth,
          };
        }
        if (ch === '#' && next === '{') {
          if (this.inlineMarkers) {
            if (!this.literalBindings || validVariableAt(value, i))
              this.recordInlineMarker(i);
            continue;
          }
          const variable = this.literalBindings
            ? validVariableAt(value, i)
            : parseVariableAt(value, i);
          if (!variable) continue;
          return {
            pos: i,
            kind: variable.error ? 'invalid-variable' : 'variable',
            variable,
            parenDepth,
          };
        }
      }

      if (interpolated && !this.boundedText) {
        if (ch === '(') {
          parenDepth++;
        } else if (ch === ')') {
          if (parenDepth > 0) {
            parenDepth--;
          } else {
            return {pos: i, kind: 'end', parenDepth};
          }
        }
      }
    }

    return null;
  }

  createChildReader(input, locationMap, options) {
    options = options || {};
    if (options.nested && this.depth >= MAX_INLINE_ELEMENT_DEPTH) {
      this.error(
        'NESTING_TOO_DEEP',
        `Template nesting exceeds maximum depth of ${MAX_PARSE_DEPTH}`,
      );
    }
    const child = new InlineReader(
      input,
      {
        filename: this.filename,
        tokenFilename: this.tokenFilename,
        warnings: this.warnings,
      },
      {
        interpolated: options.interpolated,
        boundedText: options.boundedText,
        literalBindings: options.literalBindings,
        inlineMarkers: this.inlineMarkers,
        evidence: this.evidence,
        inlineOffset: this.inlineOffset + this.colno - 1,
        committed: this.committed,
        referenceText:
          options.referenceText === undefined
            ? this.referenceText
            : options.referenceText,
        interpolationAllowed: this.interpolationAllowed,
        depth: this.depth + (options.nested ? 1 : 0),
        originalInput: this.originalInput,
        locationMap,
      },
    );
    return child;
  }

  spawnChildReader(input, locationMap, boundedText) {
    const child = this.createChildReader(input, locationMap, {
      interpolated: true,
      boundedText,
      nested: true,
    });
    if (this.evidence) {
      const head = readHead(child);
      if (!head || head.malformed) this.evidence.invalid = true;
    }
    child.getTokens();
    return child;
  }

  addMappedText(value, locationMap, options) {
    options = options || {};
    // Invoke the inline scanner directly: running the normal dispatch loop
    // would reinterpret an authored leading word as a tag. The child retains
    // the original nesting/escaping behavior but exposes only mapped tokens.
    const child = this.createChildReader(value, locationMap, {
      ...options,
      boundedText: true,
    });
    child.input = '';
    child.addText('text', value);
    const trailing = child.tokens[child.tokens.length - 1];
    // Synthetic shorthand children used to stop at an invented closing `)`
    // before addText could emit its final empty text token. Preserve that token
    // only for direct pipeless/reference text, where it was already observable.
    if (
      options.trimTrailingEmpty &&
      value &&
      trailing &&
      trailing.type === 'text' &&
      trailing.val === ''
    ) {
      child.tokens.pop();
    }
    for (let ti = 0; ti < child.tokens.length; ti++) {
      this.tokens.push(child.tokens[ti]);
    }
  }

  addSourceText(value) {
    if (value) {
      this.addMappedText(value, this.sourceLocationMap(value), {
        interpolated: true,
        nested: true,
        trimTrailingEmpty: true,
      });
    }
    this.advanceLocation(value);
  }

  addLiteralSourceText(value, rawSource) {
    const literal = value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const tok = this.tok('text', literal);
    Object.defineProperty(tok, literalText, {
      configurable: true,
      value: {html: literal, text: value},
    });
    this.advanceLocation(rawSource);
    this.tokens.push(this.tokEnd(tok));
  }

  addReferenceText(value) {
    // Keep authored bytes intact. The child disables reference recognition in
    // active text only, so literal code, resources and attributes are untouched.
    this.addMappedText(value, this.sourceLocationMap(value), {
      referenceText: true,
    });
    this.advanceLocation(value);
  }

  startDesugaredElement(tag) {
    let tok = this.tok('start-interpolation');
    this.incrementColumn(2);
    this.tokens.push(this.tokEnd(tok));

    // The tag spelling is generated, so it is zero-width at the first authored
    // payload boundary. User-authored child text receives its own mapped span.
    tok = this.tok('tag', tag);
    this.tokens.push(this.tokEnd(tok));
  }

  generatedAttribute(name, value, interpolationSource) {
    // Generated attributes share the same zero-width origin policy as their
    // generated tag. Appended source attributes are parsed at physical spans.
    const tok = this.tok('attribute');
    tok.name = name;
    tok.val = value;
    retainAttributeInterpolationSource(tok, value, interpolationSource);
    this.tokens.push(this.tokEnd(tok));
  }

  handleInterpolation(type, value, prefix, escaped, pos) {
    this.emitInlineText(type, prefix + value.substring(0, pos), escaped);
    let tok;
    tok = this.tok('start-interpolation');
    this.incrementColumn(2);
    this.tokens.push(this.tokEnd(tok));
    const remainder = value.slice(pos + 2);
    const end = findInterpolationEnd(
      remainder,
      this.referenceText,
      this.inlineBoundaryCache,
    );
    // Keep the trailing caller text out of the child. Passing the whole suffix
    // makes a dense run of sibling #() tags normalize and scan shrinking tails,
    // turning linear source into quadratic work. An unclosed interpolation is
    // left intact so the child retains its established diagnostic path.
    const childInput = end === -1 ? remainder : remainder.slice(0, end + 1);
    const child = this.spawnChildReader(
      childInput,
      this.sourceLocationMap(childInput),
      end !== -1,
    );
    const consumed = childInput.length - child.input.length - 1;
    this.advanceLocation(childInput.slice(0, consumed));
    for (let ti = 0; ti < child.tokens.length; ti++) {
      this.tokens.push(child.tokens[ti]);
    }
    tok = this.tok('end-interpolation');
    this.incrementColumn(1);
    this.tokens.push(this.tokEnd(tok));
    return child.input + remainder.slice(childInput.length);
  }

  parseShorthandContent(rest, sigil, errorPrefix, errorCode, label) {
    let range;
    try {
      range = parseTextUntil(
        rest,
        1,
        sigil,
        this.referenceText,
        this.inlineBoundaryCache,
      );
    } catch (ex) {
      if (ex.code === 'CHARACTER_PARSER:END_OF_STRING_REACHED') {
        if (ex.quoteStart !== undefined) {
          const field = sigil === '?' ? 'abbreviation term' : label + ' URL';
          this.error(errorCode, `Unclosed quote in ${field}.`);
        }
        this.error('NO_END_BRACKET', errorPrefix);
      }
      throw ex;
    }
    const content = range.src;
    const after = rest.substring(range.end + 1);

    let text, textStart;
    // A rich term has already consumed its children, including any quotes
    // they own. Use that boundary instead of scanning it again as a URL.
    const field =
      range.termEnd === undefined
        ? readLeadingField(content)
        : {
            quoted: true,
            start: 1,
            end: range.termEnd,
            afterStart: range.termEnd + 1,
            raw: content.slice(1, range.termEnd),
          };
    if (field.quoted) {
      const afterUrl = content.substring(field.afterStart);
      this.rejectNonAsciiStructuralWhitespace(
        afterUrl[0],
        2 + field.afterStart,
      );
      const trimmed = trimAsciiWhitespaceStart(afterUrl);
      text = trimmed || null;
      textStart = text === null ? null : content.length - trimmed.length;
    } else {
      if (!trimAsciiWhitespaceStart(content.substring(field.afterStart + 1))) {
        text = null;
        textStart = null;
      } else {
        text = content.substring(field.afterStart + 1);
        textStart = field.afterStart + 1;
      }
    }
    if (this.inlineMarkers) {
      if (sigil !== '?') this.recordInlineBindings(field.raw, 2 + field.start);
      if (sigil !== '@' && text !== null)
        this.recordInlineBindings(text, 2 + textStart);
    }
    const decodedUrl = decodeResource(field.raw);
    return {
      url: decodedUrl.value,
      literalUrl: decodedUrl.literalValue,
      urlInterpolationSource: decodedUrl.interpolationSource,
      rawUrl: field.raw,
      text,
      urlStart: field.start,
      urlEnd: field.end,
      textStart,
      content,
      after,
    };
  }

  handleLinkShorthand(type, value, prefix, escaped, pos) {
    this.emitInlineText(type, prefix + value.substring(0, pos), escaped);
    let tok;

    const rest = value.substring(pos + 1);
    const parsed = this.parseShorthandContent(
      rest,
      '@',
      'End of line reached with no closing ) for @() link shorthand.',
      'INVALID_LINK',
      '@() link',
    );
    if (!parsed.url) {
      this.error('INVALID_LINK', '@() link requires a non-empty URL.');
    }
    this.startDesugaredElement('a');

    tok = this.tok('start-attributes');
    this.tokens.push(this.tokEnd(tok));
    this.generatedAttribute('href', parsed.url, parsed.urlInterpolationSource);
    tok = this.tok('end-attributes');
    this.tokens.push(this.tokEnd(tok));

    const linkText = parsed.text !== null ? parsed.text : parsed.rawUrl;
    const textStart = parsed.text !== null ? parsed.textStart : parsed.urlStart;
    this.advanceLocation(parsed.content.slice(0, textStart));
    if (parsed.text !== null) {
      this.addSourceText(linkText);
    } else {
      // A URL that doubles as its own label is data, not inline source. Only
      // an explicitly authored label opts into recursive shorthand parsing.
      this.addLiteralSourceText(parsed.literalUrl, parsed.rawUrl);
    }
    this.advanceLocation(parsed.content.slice(textStart + linkText.length));

    tok = this.tok('end-interpolation');
    this.incrementColumn(1);
    this.tokens.push(this.tokEnd(tok));
    return parsed.after;
  }

  handleImageShorthand(type, value, prefix, escaped, pos) {
    this.emitInlineText(type, prefix + value.substring(0, pos), escaped);
    let tok;

    const rest = value.substring(pos + 1);
    const parsed = this.parseShorthandContent(
      rest,
      '!',
      'End of line reached with no closing ) for !() image shorthand.',
      'INVALID_IMAGE',
      '!() image',
    );
    if (!parsed.url) {
      this.error('INVALID_IMAGE', '!() image requires a non-empty source.');
    }
    const decodedAlt =
      parsed.text !== null
        ? decodeResource(parsed.text)
        : {value: '', interpolationSource: ''};
    let afterImage = parsed.after;
    let attrRange = null;
    if (afterImage.startsWith('(')) {
      try {
        attrRange = parseExpressionUntil(afterImage, ')', 1);
      } catch (ex) {
        if (ex.code === 'CHARACTER_PARSER:END_OF_STRING_REACHED') {
          this.error(
            'NO_END_BRACKET',
            'End of line reached with no closing ) for !() image attributes.',
          );
        }
        throw ex;
      }
    }

    this.startDesugaredElement('img');
    tok = this.tok('start-attributes');
    this.tokens.push(this.tokEnd(tok));
    this.generatedAttribute('src', parsed.url, parsed.urlInterpolationSource);
    this.generatedAttribute(
      'alt',
      decodedAlt.value,
      decodedAlt.interpolationSource,
    );

    this.advanceLocation(parsed.content);
    if (attrRange) {
      this.incrementColumn(1); // primary shorthand close
      this.incrementColumn(1); // appended attribute block open
      let attrs = attrRange.src;
      this.assertNestingCorrect(attrs);
      while (attrs) attrs = this.attribute(attrs);
      this.incrementColumn(1); // appended attribute block close
      afterImage = afterImage.substring(attrRange.end + 1);

      tok = this.tok('end-attributes');
      this.tokens.push(this.tokEnd(tok));
      tok = this.tok('end-interpolation');
      this.tokens.push(this.tokEnd(tok));
    } else {
      tok = this.tok('end-attributes');
      this.tokens.push(this.tokEnd(tok));
      tok = this.tok('end-interpolation');
      this.incrementColumn(1);
      this.tokens.push(this.tokEnd(tok));
    }
    return afterImage;
  }

  handleAbbrShorthand(type, value, prefix, escaped, pos) {
    this.emitInlineText(type, prefix + value.substring(0, pos), escaped);
    let tok;

    const rest = value.substring(pos + 1);
    const parsed = this.parseShorthandContent(
      rest,
      '?',
      'End of line reached with no closing ) for ?() abbr shorthand.',
      'INVALID_ABBR',
      '?() abbr',
    );
    // parsed.url = first word (the abbreviation), unescaped for attributes
    // parsed.rawUrl = raw abbreviation, for visible text
    // parsed.text = rest (the expansion), or null if no space
    const decodedExpansion =
      parsed.text !== null
        ? decodeResource(parsed.text)
        : {value: '', interpolationSource: ''};

    this.startDesugaredElement('abbr');
    if (decodedExpansion.value) {
      tok = this.tok('start-attributes');
      this.tokens.push(this.tokEnd(tok));
      this.generatedAttribute(
        'title',
        decodedExpansion.value,
        decodedExpansion.interpolationSource,
      );
      tok = this.tok('end-attributes');
      this.tokens.push(this.tokEnd(tok));
    }

    this.advanceLocation(parsed.content.slice(0, parsed.urlStart));
    this.addSourceText(parsed.rawUrl);
    this.advanceLocation(parsed.content.slice(parsed.urlEnd));

    tok = this.tok('end-interpolation');
    this.incrementColumn(1);
    this.tokens.push(this.tokEnd(tok));
    return parsed.after;
  }

  handleInlineShorthand(type, value, prefix, escaped, pos, tag) {
    const sigil = value[pos];
    const name = parenShorthandBySigil[sigil];
    this.emitInlineText(type, prefix + value.substring(0, pos), escaped);
    let tok;

    const rest = value.substring(pos + 1);
    let range;
    try {
      range = parseTextUntil(
        rest,
        1,
        sigil,
        this.referenceText,
        this.inlineBoundaryCache,
      );
    } catch (ex) {
      if (ex.code === 'CHARACTER_PARSER:END_OF_STRING_REACHED') {
        this.error(
          'NO_END_BRACKET',
          `End of line reached with no closing ) for ${sigil}() ${name} shorthand.`,
        );
      }
      throw ex;
    }
    const afterShorthand = rest.substring(range.end + 1);
    this.startDesugaredElement(tag);
    this.addSourceText(range.src);

    tok = this.tok('end-interpolation');
    this.incrementColumn(1);
    this.tokens.push(this.tokEnd(tok));
    return afterShorthand;
  }

  handleCodeShorthand(type, value, prefix, escaped, pos) {
    this.emitInlineText(type, prefix + value.substring(0, pos), escaped);
    let tok;

    const rest = value.substring(pos + 1);
    let range;
    try {
      range = parseTextUntil(rest, 1, '`');
    } catch (ex) {
      if (ex.code === 'CHARACTER_PARSER:END_OF_STRING_REACHED') {
        this.error(
          'NO_END_BRACKET',
          'End of line reached with no closing ) for `() code shorthand.',
        );
      }
      throw ex;
    }
    if (this.inlineMarkers) this.recordInlineBindings(range.src, 2);
    const content = unescapeCodeSpan(range.src);

    tok = this.tok('start-interpolation');
    this.incrementColumn(2);
    this.tokens.push(this.tokEnd(tok));

    // The synthetic `code` tag occupies zero source columns (the
    // `start-interpolation` above already advanced past the opener), so there
    // is no column increment here.
    tok = this.tok('tag', 'code');
    this.tokens.push(this.tokEnd(tok));

    tok = this.tok('text', content);
    this.incrementColumn(range.src.length);
    this.tokens.push(this.tokEnd(tok));

    tok = this.tok('end-interpolation');
    this.incrementColumn(1);
    this.tokens.push(this.tokEnd(tok));

    return rest.substring(range.end + 1);
  }

  handleRefLink(type, value, prefix, escaped, pos) {
    this.emitInlineText(type, prefix + value.substring(0, pos), escaped);
    let tok;

    const inner = value.substring(pos + 2); // after @[
    const result = parseBracketContent(inner, 0, '@', this.inlineBoundaryCache);
    if (!result) {
      this.error(
        'NO_END_BRACKET',
        'End of line reached with no closing ] for @[] reference link.',
      );
    }
    const content = inner.substring(0, result.end);
    let afterLink = inner.substring(result.end + 1);

    // Extract identifier (first word) and optional link text
    const {name, payload: linkText, payloadStart} = referenceFields(content);

    if (!name) {
      this.error(
        'INVALID_REF_LINK',
        'Reference link @[] requires an identifier.',
      );
    }

    tok = this.tok('start-ref-link');
    tok.val = name;
    this.incrementColumn(2); // @[
    this.tokens.push(this.tokEnd(tok));

    this.incrementColumn(payloadStart);
    if (linkText) this.addReferenceText(linkText);

    tok = this.tok('end-ref-link');
    this.incrementColumn(1); // ]
    this.tokens.push(this.tokEnd(tok));

    // Support (attrs) immediately after ]: @[name text](class="x")
    if (afterLink.startsWith('(')) {
      const savedInput = this.input;
      this.input = afterLink;
      try {
        this.attrs();
        afterLink = this.input;
      } finally {
        this.input = savedInput;
      }
    }

    return afterLink;
  }

  handleRefImage(type, value, prefix, escaped, pos) {
    this.emitInlineText(type, prefix + value.substring(0, pos), escaped);
    let tok;

    const inner = value.substring(pos + 2); // after ![
    const result = parseBracketContent(inner, 0, '!', this.inlineBoundaryCache);
    if (!result) {
      this.error(
        'NO_END_BRACKET',
        'End of line reached with no closing ] for ![] reference image.',
      );
    }
    const content = inner.substring(0, result.end);
    let afterImage = inner.substring(result.end + 1);

    const {name, payload: altText, payloadStart} = referenceFields(content);

    if (!name) {
      this.error(
        'INVALID_REF_IMAGE',
        'Reference image ![] requires an identifier.',
      );
    }

    tok = this.tok('start-ref-image');
    tok.val = name;
    this.incrementColumn(2); // ![
    this.tokens.push(this.tokEnd(tok));

    this.incrementColumn(payloadStart);
    if (altText) {
      // Alternative text admits static bindings but no formatting shorthands.
      this.addMappedText(altText, this.sourceLocationMap(altText), {
        referenceText: true,
        literalBindings: true,
      });
      this.advanceLocation(altText);
    }

    tok = this.tok('end-ref-image');
    this.incrementColumn(1); // ]
    this.tokens.push(this.tokEnd(tok));

    // Support (attrs) immediately after ]: ![name alt](class="x")
    if (afterImage.startsWith('(')) {
      const savedInput = this.input;
      this.input = afterImage;
      try {
        this.attrs();
        afterImage = this.input;
      } finally {
        this.input = savedInput;
      }
    }

    return afterImage;
  }

  handleFootnoteRef(type, value, prefix, escaped, pos) {
    this.emitInlineText(type, prefix + value.substring(0, pos), escaped);
    let tok;

    const inner = value.substring(pos + 2); // after ^[
    const result = parseBracketContent(inner, 0, '^', this.inlineBoundaryCache);
    if (!result) {
      this.error(
        'NO_END_BRACKET',
        'End of line reached with no closing ] for ^[] footnote reference.',
      );
    }
    const rawName = inner.substring(0, result.end);
    if (!rawName) {
      this.error(
        'INVALID_FOOTNOTE_REF',
        'Footnote reference ^[] requires an identifier.',
      );
    }
    if (!footnoteIdentifierRe.test(rawName)) {
      this.error(
        'INVALID_FOOTNOTE_REF',
        'Footnote reference identifiers may contain only ASCII letters, ' +
          'digits, "_", and "-".',
      );
    }
    const name = rawName;

    tok = this.tok('start-footnote-ref');
    tok.val = name;
    this.incrementColumn(2); // ^[
    this.tokens.push(this.tokEnd(tok));
    this.incrementColumn(rawName.length);

    tok = this.tok('end-footnote-ref');
    this.incrementColumn(1); // ]
    this.tokens.push(this.tokEnd(tok));

    return inner.substring(result.end + 1);
  }

  handleVariableRef(type, value, prefix, escaped, candidate) {
    let tok;
    const before = prefix + value.slice(0, candidate.pos);
    this.emitInlineText(type, before, escaped);

    tok = this.tok('start-interpolation');
    this.incrementColumn(2);
    this.tokens.push(this.tokEnd(tok));

    tok = this.tok('variable', candidate.variable.name);
    this.incrementColumn(candidate.variable.name.length);
    this.tokens.push(this.tokEnd(tok));

    tok = this.tok('end-interpolation');
    this.incrementColumn(1);
    this.tokens.push(this.tokEnd(tok));

    return value.slice(candidate.pos + candidate.variable.length);
  }
}

// Pipeless text still has physical line breaks here. Find groups in one
// pass, keeping a separate map back to the authored columns of folded lines.
function pipelessGroups(lines) {
  const values = lines.map((line, i) => foldedLine(line.val, i === 0));
  const source = values.join(' ');
  const cache = {};
  const groups = [];
  let scan = 0;
  let lineStart = 0;
  let first = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineEnd = lineStart + values[i].length;
    while (scan < lineEnd) {
      if (source[scan] === '\\') {
        scan += isEscapedBracketOpener(source, scan) ? 3 : 2;
        continue;
      }
      if (isInlineStart(source, scan)) {
        const end = scanInlineGroupAt(source, scan, cache);
        scan = end === -1 ? source.length + 1 : end;
      } else scan++;
    }
    if (scan <= lineEnd + 1 || i === lines.length - 1) {
      groups.push([first, i]);
      first = i + 1;
    }
    lineStart = lineEnd + 1;
    scan = Math.max(scan, lineStart);
  }
  return groups;
}

function foldLines(lines, first, last) {
  let value = '';
  const locations = [];
  for (let i = first; i <= last; i++) {
    const token = lines[i];
    const {line, column} = token.loc.start;
    const text = foldedLine(token.val, i === first);
    const trim = token.val.length - text.length;
    if (i !== first) value += ' ';
    value += text;
    for (let j = trim; j <= token.val.length; j++)
      locations.push({line, column: column + j});
  }
  return {value, locations};
}

// Expand each physical source span without editing the supplied tokens.
// Existing expanded streams can also be passed directly to the parser.
function expandInline(tokens, options) {
  if (!tokens.some((token) => token.type === 'inline-source')) return tokens;
  validateWarnings(options.warnings);
  const output = [];
  function spanReader() {
    const reader = new InlineReader('', options, {
      originalInput: options.source ?? '',
    });
    reader.tokens = output;
    return reader;
  }
  let pipeless = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'start-pipeless-text') pipeless = true;
    if (token.type === 'end-pipeless-text') pipeless = false;
    if (token.type !== 'inline-source') {
      output.push(token);
      continue;
    }
    if (!pipeless) {
      const reader = spanReader();
      reader.lineno = token.loc.start.line;
      reader.colno = token.loc.start.column;
      reader.addText('text', token.val);
      continue;
    }
    const lines = [token];
    const separators = [];
    while (
      tokens[i + 1]?.type === 'newline' &&
      (tokens[i + 2]?.type === 'inline-source' ||
        tokens[i + 2]?.type === 'text')
    ) {
      separators.push(tokens[++i]);
      lines.push(tokens[++i]);
    }
    for (const [first, last] of pipelessGroups(lines)) {
      if (first) output.push(separators[first - 1]);
      if (first === last && lines[first].type === 'text')
        output.push(lines[first]);
      else {
        const {value, locations} = foldLines(lines, first, last);
        spanReader().addMappedText(value, locations);
      }
    }
  }
  return output;
}

// Check the complete lexical inventory, even for rarely used shorthands.
for (const table of [parenShorthandBySigil, bracketShorthandBySigil]) {
  for (const kind of Object.values(table)) {
    const handler = inlineShorthandByKind[kind]?.handler;
    if (typeof InlineReader.prototype[handler] !== 'function')
      throw new Error('Missing inline parser for ' + kind);
  }
}

module.exports = {
  expandInline,
  escapeInlineInterpolations,
  prepareInlineText,
  scanInlineGroup,
};
