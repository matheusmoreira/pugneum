const error = require('pugneum-error');
const literalText = Symbol.for('pugneum.literalText');
const attributeInterpolationSource = Symbol.for(
  'pugneum.attributeInterpolationSource',
);
const attributeInterpolationValue = Symbol.for(
  'pugneum.attributeInterpolationValue',
);
const mixinArgumentInterpolation = Symbol.for(
  'pugneum.mixinArgumentInterpolation',
);

const MAX_TEMPLATE_DEPTH = 256;
const MAX_INLINE_ELEMENT_DEPTH = MAX_TEMPLATE_DEPTH - 1;

module.exports = lex;

function lex(str, options) {
  if (typeof str !== 'string') {
    throw new Error(
      'Expected source code to be a string but got "' + typeof str + '"',
    );
  }
  if (options == null) options = {};
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new Error(
      'Expected "options" to be an object but got "' + typeof options + '"',
    );
  }

  const warnings = options.warnings;
  if (
    warnings !== undefined &&
    (!Array.isArray(warnings) ||
      !Object.isExtensible(warnings) ||
      !Object.getOwnPropertyDescriptor(warnings, 'length').writable)
  ) {
    throw new Error('Expected "options.warnings" to be a mutable array');
  }

  const lexer = new Lexer(str, {
    filename: options.filename,
    warnings,
  });
  return lexer.getTokens();
}

// https://infra.spec.whatwg.org/#c0-control
const c0 = '\u0000-\u001F';

// https://infra.spec.whatwg.org/#control
const control = c0 + '\u007F-\u009F';

// https://infra.spec.whatwg.org/#noncharacter
const noncharacter =
  '\uFDD0-\uFDEF' +
  '\uFFFE\uFFFF' +
  '\u{1FFFE}\u{1FFFF}' +
  '\u{2FFFE}\u{2FFFF}' +
  '\u{3FFFE}\u{3FFFF}' +
  '\u{4FFFE}\u{4FFFF}' +
  '\u{5FFFE}\u{5FFFF}' +
  '\u{6FFFE}\u{6FFFF}' +
  '\u{7FFFE}\u{7FFFF}' +
  '\u{8FFFE}\u{8FFFF}' +
  '\u{9FFFE}\u{9FFFF}' +
  '\u{AFFFE}\u{AFFFF}' +
  '\u{BFFFE}\u{BFFFF}' +
  '\u{CFFFE}\u{CFFFF}' +
  '\u{DFFFE}\u{DFFFF}' +
  '\u{EFFFE}\u{EFFFF}' +
  '\u{FFFFE}\u{FFFFF}' +
  '\u{10FFFE}\u{10FFFF}';

// https://html.spec.whatwg.org/multipage/syntax.html#attributes-2
const attributeNamePunctuation = ' \'">/=';
// The `u` flag is required because `noncharacter` contains astral code points
// (\u{1FFFE}…\u{10FFFF}); without it the class would match their surrogate
// halves as separate UTF-16 code units rather than the intended code points.
const attributeName = new RegExp(
  '[^' + control + attributeNamePunctuation + noncharacter + ']',
  'gu',
);

function invalidAttributeNameCharacters(name) {
  return String(name).replaceAll(attributeName, '');
}

function isValidAttributeName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    !nonAsciiWhitespaceRe.test(name) &&
    invalidAttributeNameCharacters(name).length === 0
  );
}

// Generated-source producers must apply the same HTML-name boundary as the
// lexer before emitting an attribute token. Keep this predicate on the public
// lexer function so packages do not maintain subtly different deny lists.
lex.isValidAttributeName = isValidAttributeName;

lex.isUnquotedAttributeName = function isUnquotedAttributeName(name) {
  return isValidAttributeName(name) && !isNesting(name);
};

function assertInterpolationSource(source) {
  if (typeof source !== 'string') {
    throw new TypeError('Expected interpolation source to be a string');
  }
}

function interpolationOpenerIsLive(source, marker) {
  let slash = marker;
  while (slash > 0 && source[slash - 1] === '\\') slash--;
  return (marker - slash) % 2 === 0;
}

function hasLiveInterpolation(source) {
  assertInterpolationSource(source);
  let searchFrom = 0;
  for (;;) {
    const marker = source.indexOf('#{', searchFrom);
    if (marker === -1) return false;
    if (interpolationOpenerIsLive(source, marker)) return true;
    searchFrom = marker + 2;
  }
}

function* variableMarkers(source) {
  for (let start = source.indexOf('#{'); start !== -1; ) {
    if (validVariableAt(source, start)) yield start;
    start = source.indexOf('#{', start + 2);
  }
}

function escapeInterpolationOpeners(source, replacement) {
  assertInterpolationSource(source);
  const pieces = [];
  let copiedThrough = 0;
  let searchFrom = 0;

  for (;;) {
    const marker = source.indexOf('#{', searchFrom);
    if (marker === -1) break;
    const escaped = replacement ? replacement(marker) : '\\#{';
    if (escaped !== undefined && interpolationOpenerIsLive(source, marker)) {
      pieces.push(source.slice(copiedThrough, marker), escaped);
      copiedThrough = marker + 2;
    }
    searchFrom = marker + 2;
  }

  if (pieces.length === 0) return source;
  pieces.push(source.slice(copiedThrough));
  return pieces.join('');
}

function escapeLiveInterpolations(source) {
  return escapeInterpolationOpeners(source);
}

// Generated-source producers must share the lexer's odd/even backslash rule.
// The escaping helper is idempotent: it adds one slash only before a live #{.
lex.hasLiveInterpolation = hasLiveInterpolation;
lex.escapeLiveInterpolations = escapeLiveInterpolations;

// A top-level call receives an unquoted argument verbatim, whereas a nested
// call decodes its interpolation escapes. Quoted literal arguments have the
// same value in both positions. Ask the inline lexer which calls actually
// execute so call-like text in code, image alternatives and attributes stays
// in its original spelling.
lex.escapeInlineInterpolations = function escapeInlineInterpolations(source) {
  assertInterpolationSource(source);
  if (!source.includes('#{')) return source;

  // Discover folded inline syntax while retaining one string index per
  // authored UTF-16 unit. Only the grammar consuming a field can mark it:
  // reference identifiers and attribute names keep their exact spelling.
  const line = source.replace(/[\r\n]/g, ' ');
  const inlineMarkers = new Map();
  const lexer = new Lexer(line, {}, {originalInput: line, inlineMarkers});
  try {
    lexer.addText('text', line);
  } catch (failure) {
    if (!failure.code?.startsWith('PUGNEUM:')) throw failure;
    // The normal generated-source lexer owns the diagnostic and its location.
    return escapeLiveInterpolations(source);
  }

  const pieces = [];
  let copied = 0;
  function escapeRange(start, end) {
    return escapeInterpolationOpeners(source.slice(start, end), (marker) =>
      inlineMarkers.get(start + marker),
    );
  }
  for (const token of lexer.tokens) {
    if (token.type !== 'call' || !token.args.some((arg) => arg.includes('#{')))
      continue;
    const unquoted = [];
    const start = line.indexOf('(', token.loc.start.column - 1) + 1;
    scanMixinArguments(line, start, mixinArgumentsFrame(), undefined, unquoted);
    if (!unquoted.some(({value}) => !variableMarkers(value).next().done))
      continue;
    // Parentheses may balance across two unquoted arguments. Quote the whole
    // unquoted portion of the list to preserve these argument boundaries.
    for (const {start, value} of unquoted) {
      const end = start + value.length;
      const escaped = escapeRange(start, end);
      const literal = escaped.replace(/\\+|"/g, (match, offset) => {
        if (match !== '"' && validVariableAt(escaped, offset + match.length))
          return match;
        return match === '"' ? '\\"' : match + match;
      });
      pieces.push(escapeRange(copied, start), '"', literal, '"');
      copied = end;
    }
  }
  return pieces.join('') + escapeRange(copied, source.length);
};

const whitespaceRe = /[ \t\r\n]/;
const horizontalWhitespaceRe = /[ \t]/;

// Curly "smart" quotes that editors and AI tools auto-substitute for straight
// quotes. They are not attribute delimiters; left here they end up inside the
// value and silently produce broken output (e.g. href="‘/x’").
const typographicQuoteRe = /[‘’“”]/;

// Non-ASCII / invisible whitespace (NBSP, narrow NBSP, ideographic space,
// zero-width space, etc.) that editors and copy-paste introduce. Structural
// whitespace must be plain spaces or tabs, so these are never valid here.
const nonAsciiWhitespaceRe =
  /[\u0085\u00A0\u1680\u2000-\u200B\u2028\u2029\u202F\u205F\u3000\uFEFF]/;
const footnoteIdentifierRe = /^[A-Za-z0-9_-]+$/;

const bracketPairs = {'(': ')', '{': '}', '[': ']'};
const closingBrackets = {')': '(', '}': '{', ']': '['};

const parenShorthands = [
  {
    sigil: '@',
    key: 'link',
    kind: 'link',
    label: 'inline links',
    handler: 'handleLinkShorthand',
  },
  {
    sigil: '!',
    key: 'image',
    kind: 'image',
    label: 'inline images',
    handler: 'handleImageShorthand',
  },
  {
    sigil: '*',
    key: 'strong',
    kind: 'strong',
    label: 'inline strong',
    handler: 'handleInlineShorthand',
    handlerArgs: ['strong', '*', 'strong'],
  },
  {
    sigil: '_',
    key: 'emphasis',
    kind: 'emphasis',
    label: 'inline emphasis',
    handler: 'handleInlineShorthand',
    handlerArgs: ['em', '_', 'emphasis'],
  },
  {
    sigil: '~',
    key: 'del',
    kind: 'del',
    label: 'inline del',
    handler: 'handleInlineShorthand',
    handlerArgs: ['del', '~', 'del'],
  },
  {
    sigil: '&',
    key: 'ins',
    kind: 'ins',
    label: 'inline ins',
    handler: 'handleInlineShorthand',
    handlerArgs: ['ins', '&', 'ins'],
  },
  {
    sigil: '^',
    key: 'sup',
    kind: 'sup',
    label: 'inline sup',
    handler: 'handleInlineShorthand',
    handlerArgs: ['sup', '^', 'sup'],
  },
  {
    sigil: '%',
    key: 'kbd',
    kind: 'kbd',
    label: 'inline kbd',
    handler: 'handleInlineShorthand',
    handlerArgs: ['kbd', '%', 'kbd'],
  },
  {
    sigil: ',',
    key: 'sub',
    kind: 'sub',
    label: 'inline sub',
    handler: 'handleInlineShorthand',
    handlerArgs: ['sub', ',', 'sub'],
  },
  {
    sigil: '?',
    key: 'abbr',
    kind: 'abbr',
    label: 'inline abbr',
    handler: 'handleAbbrShorthand',
  },
  {
    sigil: '`',
    key: 'code',
    kind: 'code',
    label: 'inline code',
    handler: 'handleCodeShorthand',
  },
  {
    sigil: '#',
    key: 'interp',
    kind: 'interpolation',
    label: 'inline tags',
    handler: 'handleInterpolation',
  },
];

const bracketShorthands = [
  {
    sigil: '@',
    key: 'ref',
    kind: 'reference',
    label: 'reference links',
    handler: 'handleRefLink',
  },
  {
    sigil: '!',
    key: 'refImage',
    kind: 'ref-image',
    label: 'reference images',
    handler: 'handleRefImage',
  },
  {
    sigil: '^',
    key: 'footnoteRef',
    kind: 'footnote-ref',
    label: 'footnote references',
    handler: 'handleFootnoteRef',
  },
];

// Sigil -> kind lookups so findEarliestCandidate can classify a candidate in a
// single left-to-right pass (O(1) per character) instead of running a separate
// full-tail indexOf for every sigil (which was O(constructs) full scans per
// call and O(n^2) on a line packed with escapes/shorthands).
const parenShorthandBySigil = {};
for (const t of parenShorthands) parenShorthandBySigil[t.sigil] = t.kind;
const bracketShorthandBySigil = {};
for (const t of bracketShorthands) bracketShorthandBySigil[t.sigil] = t.kind;
const inlineShorthandByKind = Object.create(null);
for (const descriptor of parenShorthands.concat(bracketShorthands)) {
  if (inlineShorthandByKind[descriptor.kind]) {
    throw new Error('Duplicate inline shorthand kind: ' + descriptor.kind);
  }
  inlineShorthandByKind[descriptor.kind] = descriptor;
}

function escapeForRegex(ch) {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? '\\' + ch : ch;
}

// Format a character as its `U+XXXX` Unicode codepoint label for diagnostics.
function formatCodepoint(ch) {
  return 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
}

function isTagStart(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

const tagTokenRe = /^([A-Za-z](?:[-:\w]*\w)?)/;
const classTokenRe = /^\.([_a-z0-9\-]*[_a-z][_a-z0-9\-]*)/i;
const idTokenRe = /^#([\w-]+)/;

// A competing inline expression has to be able to consume its own head.
// Use the ordinary token readers on just the bounded candidate. Stop at
// prose, whose nested groups the boundary scanner has already handled.
function viableInlineHead(str, start, end) {
  // Pipeless text folds line breaks before child dispatch. Keep the original
  // indices in the caller for the public scanner's physical source offsets.
  const source = str.slice(start, end + 1).replace(/(?:\r\n?|\n)[ \t]*/g, ' ');
  const trial = new Lexer(
    source,
    {},
    {originalInput: source, interpolated: true, boundedText: true},
  );
  const text = () =>
    horizontalWhitespaceRe.test(trial.input[0]) || trial.input[0] === '|';
  const prose = () => text() || !!validVariableAt(trial.input, 0);
  try {
    for (;;) {
      if (prose()) return true;
      const from = trial.tokens.length;
      // Dispatch keywords before ordinary tags, as in a bounded child lexer.
      trial.advance();
      const kind = trial.tokens[from]?.type;
      if (kind === 'filter') {
        // Each filter owns a separate, case-sensitive set of options.
        let first = from;
        do {
          if (!validAttributeNames(trial.tokens, first, new Set(['filename'])))
            return false;
          first = trial.tokens.length;
        } while (trial.filter());
        return trial.input === ')' || text();
      }
      if (!['tag', 'class', 'id', 'call'].includes(kind)) return false;
      while (trial.id() || trial.className() || trial.attrs()) {
        // Each successful reader advances by one complete suffix.
      }
      if (!validAttributeNames(trial.tokens, from, new Set())) return false;
      if (!trial.colon()) return trial.input === ')' || prose();
    }
  } catch (error) {
    if (!error.code?.startsWith('PUGNEUM:')) throw error;
    return false;
  }
}

const variableNamePattern = '[-a-zA-Z_?]';
const variableNameRe = new RegExp(variableNamePattern);
const variableNameOnlyRe = new RegExp('^' + variableNamePattern + '+$');

function parseVariableAt(str, start) {
  if (str[start] !== '#' || str[start + 1] !== '{') return null;

  const bodyStart = start + 2;
  const close = str.indexOf('}', bodyStart);
  if (close === -1) return {error: 'unclosed'};

  const name = str.substring(bodyStart, close);
  if (!variableNameOnlyRe.test(name)) {
    // A valid candidate cannot contain a newline. Check only the candidate
    // when invalid, retaining unclosed-before-invalid diagnostic precedence.
    if (name.includes('\n')) return {error: 'unclosed'};
    return {error: 'invalid', name};
  }

  return {length: close - start + 1, name};
}

function validVariableAt(str, start) {
  if (str[start] !== '#' || str[start + 1] !== '{') return null;

  let end = start + 2;
  while (end < str.length && variableNameRe.test(str[end])) end++;
  if (end === start + 2 || str[end] !== '}') return null;

  return {length: end - start + 1, name: str.substring(start + 2, end)};
}

function backslashRun(str, start) {
  if (str[start] !== '\\') return null;
  let end = start;
  while (str[end] === '\\') end++;
  return {
    length: end - start,
    variable: validVariableAt(str, end),
  };
}

function retainAttributeInterpolationSource(target, value, source) {
  if (
    typeof value !== 'string' ||
    typeof source !== 'string' ||
    source === value
  ) {
    return;
  }
  Object.defineProperty(target, attributeInterpolationSource, {
    configurable: true,
    value: source,
    writable: true,
  });
  Object.defineProperty(target, attributeInterpolationValue, {
    // Retained source is valid only while the public cooked value is unchanged.
    configurable: true,
    value,
    writable: true,
  });
}

/**
 * Advance past one character inside a quote-aware bracket scan.
 * Handles escape sequences and quote toggling.
 *
 * @param {string} str - The string being scanned
 * @param {number} i - Current index
 * @param {string|null} quote - Current quote character, or null if not in a quote
 * @returns {{i: number, quote: string|null}} Updated index and quote state
 */
function scanChar(str, i, quote) {
  const c = str[i];

  if (quote) {
    if (c === '\\') return {i: i + 2, quote};
    if (c === quote) return {i: i + 1, quote: null};
    return {i: i + 1, quote};
  }

  if (c === '\\') return {i: i + 2, quote: null};

  if (c === "'" || c === '"') {
    return {i: i + 1, quote: c};
  }

  return {i: i + 1, quote: null};
}

function throwUnclosed(end, i, quoteStart) {
  const err = new Error(
    'The end of the string reached with no closing bracket ' + end + ' found.',
  );
  err.code = 'CHARACTER_PARSER:END_OF_STRING_REACHED';
  err.index = i;
  if (quoteStart >= 0) err.quoteStart = quoteStart;
  throw err;
}

/**
 * Find the closing bracket in an expression context (attributes, mixin args).
 * Quotes are string delimiters; backslash escaping inside quotes.
 */
function parseExpressionUntil(str, end, start) {
  let depth = 1;
  let i = start;
  let quote = null;
  let quoteStart = -1;
  const open = closingBrackets[end];

  while (i < str.length) {
    const c = str[i];

    if (quote || c === "'" || c === '"') {
      const wasQuoted = quote !== null;
      if (!wasQuoted) quoteStart = i;
      ({i, quote} = scanChar(str, i, quote));
      if (wasQuoted && quote === null) quoteStart = -1;
      continue;
    }

    if (c === open) {
      depth++;
    } else if (c === end) {
      depth--;
      if (depth === 0) {
        return {end: i, src: str.substring(start, i)};
      }
    }
    i++;
  }

  throwUnclosed(end, i, quoteStart);
}

// Return the index just past a balanced (...) expression group, or -1 when the
// requested offset is not an opener or the group is incomplete. Generated-
// source packages use this narrow helper instead of duplicating the lexer's
// quote and escape boundary rules.
function scanExpressionGroup(str, start) {
  if (
    typeof str !== 'string' ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    str[start] !== '('
  ) {
    return -1;
  }

  try {
    return parseExpressionUntil(str, ')', start + 1).end + 1;
  } catch (ex) {
    if (ex.code === 'CHARACTER_PARSER:END_OF_STRING_REACHED') return -1;
    throw ex;
  }
}

lex.scanExpressionGroup = scanExpressionGroup;

// Scan one inline construct, including an immediately appended attribute group
// where its grammar permits one. Its prose, resource and literal payloads use
// the same context rules as ordinary lexing.
function scanInlineGroup(str, start) {
  if (typeof str !== 'string' || !Number.isSafeInteger(start) || start < 0)
    return -1;
  return scanInlineGroupAt(str, start);
}

function scanInlineGroupAt(str, start, cache, disputedEnd) {
  const sigil = str[start];
  let frame;
  let attributes = false;
  if (str[start + 1] === '(' && parenShorthandBySigil[sigil] !== undefined) {
    frame = parenFrame(sigil, false);
    attributes = sigil === '!';
  } else if (
    str[start + 1] === '[' &&
    bracketShorthandBySigil[sigil] !== undefined
  ) {
    frame = bracketFrame(sigil, false, true);
    attributes = sigil === '@' || sigil === '!';
  } else return -1;
  frame.stop = true;
  if (disputedEnd !== undefined) frame.disputedEnd = disputedEnd;
  const end = scanCompleteInline(str, start + 2, frame, cache);
  if (end === -1) return -1;
  return attributes && str[end + 1] === '('
    ? scanExpressionGroup(str, end + 1)
    : end + 1;
}

lex.scanInlineGroup = scanInlineGroup;

/**
 * Find a shorthand boundary using the same contexts as multiline scanning.
 * Prose quotes remain literal; nested constructs own their delimiters.
 */
function parseTextUntil(str, start, sigil, referenceText, cache) {
  const frame = parenFrame(sigil, false, referenceText);
  frame.stop = true;
  const end = scanCompleteInline(str, start, frame, cache);
  if (end === -1) throwUnclosed(')', str.length);
  return {end, src: str.substring(start, end)};
}

function parenFrame(sigil, escaped, referenceText = false) {
  if (sigil === '#' && !escaped)
    return {
      kind: 'interpolation',
      depth: 0,
      head: 'start',
      rich: true,
      referenceText,
      stop: false,
    };
  return {
    kind: 'text-paren',
    depth: 1,
    escaped,
    referenceText,
    rich: escaped || (sigil !== '!' && sigil !== '?' && sigil !== '`'),
    resource: !escaped && ['@', '!', '?'].includes(sigil) ? 'start' : null,
    trailingAttributes: !escaped && sigil === '!',
    stop: false,
  };
}

function bracketFrame(sigil, escaped, stop, parent) {
  const nested = parent?.referenceText;
  return {
    kind: 'bracket',
    escaped,
    identifier: !escaped && !nested && sigil !== '^',
    image: !escaped && !nested && sigil === '!',
    // A reference inside another reference is literal bracketed text. Its
    // payload inherits the enclosing text grammar, not the nested sigil's.
    rich: nested ? parent.rich : escaped || sigil !== '!',
    referenceText: nested || !escaped,
    attributes: !escaped && (sigil === '@' || sigil === '!'),
    trailingAttributes:
      !nested && !escaped && !stop && (sigil === '@' || sigil === '!'),
    stop,
  };
}

function expressionFrame() {
  return {kind: 'expression', depth: 1, quote: null, stop: false};
}

function mixinArgumentsFrame() {
  return {kind: 'mixin-arguments', depth: 1, quote: null, atStart: true};
}

// Quoting cooks every escaped character. Only markers that were live in the
// authored spelling may bind in a caller; decoding an opener, name or closer
// must not manufacture a variable. Encode that distinction for the shared
// interpolation reader while keeping the public argument fully cooked.
function quotedArgumentInterpolationSource(value, liveMarkers) {
  if (!value.includes('#{')) return value;
  const pieces = [];
  for (let index = 0; index < value.length; ) {
    let marker = index;
    while (value[marker] === '\\') marker++;
    const variable = validVariableAt(value, marker);
    if (variable) {
      pieces.push(
        '\\'.repeat(2 * (marker - index) + (liveMarkers?.has(marker) ? 0 : 1)),
        value.slice(marker, marker + variable.length),
      );
      index = marker + variable.length;
    } else if (marker !== index) {
      pieces.push(value.slice(index, marker));
      index = marker;
    } else {
      pieces.push(value[index++]);
    }
  }
  return pieces.join('');
}

// Boundary discovery and direct lexing use the same argument grammar. Direct
// lexing also collects the decoded arguments here.
function scanMixinArguments(str, start, frame, args, unquoted) {
  let argument = '';
  let argumentStart = start;
  let quoted = false;
  let liveMarkers;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (frame.quote) {
      if (ch === frame.quote) {
        frame.quote = null;
        frame.afterQuote = true;
      } else {
        const escaped = ch === '\\' && i + 1 < str.length;
        if (escaped) i++;
        if (args) {
          if (!escaped && validVariableAt(str, i)) {
            liveMarkers ??= new Set();
            liveMarkers.add(argument.length);
          }
          argument += str[i];
        }
      }
      continue;
    }

    const closesList = ch === ')' && frame.depth === 1;
    // Treat illegal padding as a boundary during lookahead so a following
    // quoted argument still protects its delimiters. Direct lexing diagnoses
    // the first bad boundary in the original mapped source.
    const unicodePadding =
      (frame.atStart || frame.afterQuote) && nonAsciiWhitespaceRe.test(ch);
    if (unicodePadding) frame.invalidBoundary ??= i;
    if (closesList || whitespaceRe.test(ch) || unicodePadding) {
      if (unquoted && !frame.atStart && !quoted)
        unquoted.push({
          start: argumentStart,
          value: str.slice(argumentStart, i),
        });
      if (args && !frame.atStart) {
        const index = args.length;
        args.push(argument);
        const interpolationSource = quoted
          ? quotedArgumentInterpolationSource(argument, liveMarkers)
          : argument;
        if (interpolationSource !== argument) {
          if (!args[mixinArgumentInterpolation])
            Object.defineProperty(args, mixinArgumentInterpolation, {
              configurable: true,
              writable: true,
              value: [],
            });
          args[mixinArgumentInterpolation][index] = {
            value: argument,
            source: interpolationSource,
          };
        }
      }
      if (closesList) return i;
      argument = '';
      quoted = false;
      liveMarkers = undefined;
      frame.atStart = true;
      frame.afterQuote = false;
      continue;
    }

    if (frame.afterQuote) {
      frame.invalidBoundary ??= i;
      frame.afterQuote = false;
    }
    if (unquoted && frame.atStart) argumentStart = i;
    if (frame.atStart && (ch === "'" || ch === '"')) {
      frame.quote = ch;
      quoted = true;
    } else {
      if (ch === '(') frame.depth++;
      else if (ch === ')') frame.depth--;
      if (args) {
        argument += ch;
      }
    }
    frame.atStart = false;
  }
  return -1;
}

// An apparent sibling needs a closing parenthesis in addition to the closing
// parentheses owed to its ancestors. All direct suffix scans end at the same
// source position, so each successive bound can be found and cached once.
function hasSiblingCloser(str, index, end, required, offsets) {
  while (offsets.length <= required) {
    const last = offsets.at(-1) ?? 0;
    if (last === Infinity) return false;
    const before = end - last - 1;
    const previous = before >= 0 ? str.lastIndexOf(')', before) : -1;
    offsets.push(previous === -1 ? Infinity : end - previous);
    if (previous === -1) return false;
  }
  return end - index > offsets[required];
}

// Find a closing parenthesis in outside prose. Complete following elements
// own their internal delimiters. Direct suffix scans share the result for
// each position reached at the outer depth.
function outsideClosingParen(str, state, start, required, options) {
  // Each free parenthesis closes one ancestor. Keep the remaining depth
  // across intervening groups without including earlier speculative trials.
  while (required-- > 0) {
    const end = outsideBoundary(str, state, start, options);
    if (end === -1) return -1;
    start = end + 1;
    if (options?.reserve)
      options =
        options.required > 1
          ? {...options, required: options.required - 1}
          : {referenceText: options.referenceText};
  }
  return start - 1;
}

function outsideBoundary(
  str,
  state,
  start,
  {limit, referenceText, bracket, reserve, required} = {},
) {
  const cache = state.cache ?? state;
  if (start >= (limit ?? str.length)) return -1;
  if (str[start] === (bracket ? ']' : ')')) return start;
  const suffixes = (cache.suffixes ??= {});
  const key = bracket
    ? 'brackets'
    : referenceText
    ? 'referenceParens'
    : reserve
    ? reserve + required
    : 'parens';
  const boundaries = (suffixes[key] ??= new Map());
  const known = boundaries.get(str.length - start);
  if (known !== undefined) return known === -1 ? -1 : str.length - known;

  // An independent following group can have its own disputed closing
  // bracket. Resolve its outside prose first without recursing down a line
  // of such groups. Dependencies always start farther to the right.
  const task = {start, boundaries, bracket, reserve, required, key};
  const independent = limit === undefined && !referenceText;
  if (independent && cache.probingOutside) {
    cache.pending = task;
    return -1;
  }
  // Escape decisions are reusable only under the same outstanding parent
  // requirement. The suffix maps are shared by all probes.
  const probes = {};
  const work = [task];
  while (work.length) {
    const current = work.at(-1);
    const groups = independent
      ? (probes[current.reserve ? current.key : 'free'] ??= {
          suffixes,
          // Each probe scans the same suffix. Share resolved key boundaries,
          // while keeping pending work and escape decisions local.
          keys: (cache.keys ??= {}),
          probingOutside: true,
          reserve: current.reserve,
          required: current.required,
        })
      : undefined;
    const frame = parenFrame('*', false, referenceText);
    frame.stop = true;
    frame.requiredParens = 1;
    const probe = {
      stack: [frame],
      end: str.length,
      limit,
      literalProbe: true,
      outside: {
        boundaries: current.boundaries,
        bracket: current.bracket,
        visited: [],
        groups,
      },
    };
    const end = scanInlineContexts(str, probe, current.start);
    if (groups?.pending !== undefined) {
      work.push(groups.pending);
      groups.pending = undefined;
      continue;
    }
    const result = end === -1 ? -1 : str.length - end;
    for (const position of probe.outside.visited)
      current.boundaries.set(position, result);
    work.pop();
    if (!work.length) return end;
  }
}

function validAttributeNames(tokens, from, names) {
  const owner = tokens[from]?.type;
  let list = false;
  for (let i = from; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'start-attributes') {
      if (list) return false;
      list = true;
    }
    if (
      token.type !== 'attribute' &&
      token.type !== 'id' &&
      token.type !== 'class'
    )
      continue;
    // A mixin call can take arguments, but cannot apply attributes.
    if (owner === 'call') return false;
    const name =
      token.type !== 'attribute'
        ? token.type
        : owner === 'filter'
        ? token.name
        : token.name.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
    if (owner !== 'filter' && name === 'class') continue;
    if (names.has(name)) return false;
    names.add(name);
  }
  return true;
}

function viableAttributes(str, start, end, reference) {
  if (end === -1) return false;
  try {
    const trial = new Lexer(str.slice(start, end), {});
    if (!trial.attrs()) return false;
    if (!reference) return true;
    // When a complete literal reading competes with attached attributes,
    // only a list accepted by the reference can protect its closing bracket.
    // The reference supplies its own URL and, for images, alternative text.
    const names = new Set(reference.image ? ['src', 'alt'] : ['href']);
    return validAttributeNames(trial.tokens, 0, names);
  } catch (error) {
    if (!error.code?.startsWith('PUGNEUM:')) throw error;
    return false;
  }
}

function literalReferenceEnd(str, state, parent, start, end) {
  const bracket = str.indexOf(']', start + 1);
  if (bracket === -1 || bracket >= end) return -1;
  const reference = {...parent, stop: true, afterEscape: undefined};
  const probe = {
    stack: [reference],
    end: state.end,
    limit: end,
    literalProbe: true,
  };
  return scanInlineContexts(str, probe, start);
}

// After a paired escaped bracket, '(' may be literal reference text or an
// attribute group on a reference that closed earlier. The latter cannot use
// the closing parenthesis of a complete element following the literal text.
function prospectiveAttributes(str, state, start, key) {
  const end = scanExpressionGroup(str, start);
  if (end === -1) return;
  // Only an actual attribute list can move the start of an opaque key's
  // suffix scan. A balanced expression alone can end inside later prose.
  if (key && !viableAttributes(str, start, end, key)) return;
  const literalEnd = literalReferenceEnd(
    str,
    state,
    state.stack.at(-1),
    start,
    end,
  );
  if (literalEnd === -1) return {end};
  const after = literalEnd + 1;

  // A rejected expression cannot decide which parenthesis is free. From
  // the literal reference boundary, prose owns escapes, nested pairs and
  // complete following elements.
  if (!key && !viableAttributes(str, start, end)) {
    if (outsideBoundary(str, state, after) === end - 1)
      return {end, literal: true};
    return;
  }

  // A bracket inside a quoted value or partway through a field cannot
  // independently close the wrapper. After a complete field, ordinary prose
  // can still lead to the same free ')' as the attribute reading.
  let quote = null;
  for (let i = start + 1; i < after; ) {
    if (quote || str[i] === '"' || str[i] === "'")
      ({i, quote} = scanChar(str, i, quote));
    else i++;
  }
  if (endsInSibling(str, after, end, {quote})) return;
  if (key || quote) return {end};
  let next = after;
  while (whitespaceRe.test(str[next])) next++;
  const literal =
    after === end - 1 ||
    (next > after &&
      str[next] !== '=' &&
      outsideBoundary(str, {}, after, {limit: end}) === end - 1);
  return {end, literal};
}

// Only a complete following element can own the proposed closing parenthesis.
// An unfinished marker inside literal code or an image is ordinary data.
function endsInSibling(str, after, end, {quote, cache}) {
  // Quotes and unquoted backslashes in attributes keep expression rules.
  for (let i = after; i < end - 1; ) {
    const ch = str[i];
    if (quote !== undefined && (quote || ch === '"' || ch === "'")) {
      ({i, quote} = scanChar(str, i, quote));
      continue;
    }
    if (ch === '\\') {
      i += 2;
      continue;
    }
    const sibling = scanInlineGroupAt(str, i, cache, cache && end);
    if (cache?.pending || sibling >= end) return true;
    if (sibling !== -1) {
      i = sibling;
      continue;
    }
    i++;
  }
  return false;
}

// A disputed candidate inside an earlier trial can use a closing
// parenthesis only if all enclosing frames still have their own. Count
// free delimiters after the entire candidate, including for attributes.
function leavesEnclosingClosers(str, state, parent, start, end) {
  if (parent.siblingLimit === undefined || start >= parent.siblingLimit)
    return true;
  // A limit found for this very trial already counted its own closers.
  // An inherited limit may leave only some of those closers available.
  if (!parent.followsBracketEscape && end <= parent.siblingLimit) return true;
  return outsideClosingParen(str, state, end, parent.requiredParens) !== -1;
}

// The enclosing prose can already have closed after the disputed ']'.
// In that case a later independent element owes it no parenthesis.
function followsClosedWrapper(str, parent, index, reserve) {
  return (
    (parent.requiredParens || reserve) &&
    parent.escapeEnd < index &&
    str.slice(parent.escapeEnd, index).includes(')') &&
    outsideBoundary(str, {}, parent.escapeEnd, {limit: index}) !== -1
  );
}

function possibleSiblingOpener(str, state, index, opener) {
  if (
    opener === undefined ||
    state.literalProbe ||
    state.pairedOpeners?.has(opener) ||
    state.cache?.pairedOpeners?.has(opener)
  )
    return;
  const cache = state.cache ?? state;
  const offsets = (cache.parenOffsets ??= []);
  const parent = state.stack.at(-1);
  const required = parent.requiredParens;
  if (followsClosedWrapper(str, parent, index, cache.reserve)) {
    // Once the independent sibling completes, recover the known outer
    // boundary without probing the rest of the line for more brackets.
    parent.siblingLimit = index;
    return opener;
  }
  if (!hasSiblingCloser(str, index, str.length, required, offsets)) return;
  let attributes;
  if (str[index] === '(') {
    attributes = prospectiveAttributes(str, state, index);
    if (!attributes) return;
  }
  const start = attributes?.end ?? index;
  if (
    start !== index &&
    !leavesEnclosingClosers(str, state, parent, index, start)
  )
    return;
  if (required === 0 && !cache.reserve) return opener;
  // A complete attribute list or literal span protects its brackets.
  // A following candidate still owes the reserved parenthesis when it
  // could independently end the literal image and wrapper. For attributes
  // we already know that endpoint. Check other groups when the trial finishes.
  const protectedContent =
    start !== index
      ? viableAttributes(str, index, start, parent)
      : !parenFrame(str[index], false).rich;
  // A viable attribute list in a complete following wrapper owes its own
  // closers. Only an earlier mandatory reading can add to that count.
  const reserve =
    cache.reserve &&
    !parent.followsBracketEscape &&
    ((required && start === index) ||
      cache.reserve === 'protected' ||
      !protectedContent) &&
    (!attributes || attributes.literal)
      ? cache.required
      : 0;
  // A later complete group can satisfy the raw count without leaving a
  // free closer after these attributes. Check the actual suffix as well.
  if (
    reserve &&
    (required || start !== index) &&
    (!hasSiblingCloser(str, index, str.length, required + reserve, offsets) ||
      (start !== index &&
        outsideClosingParen(str, state, start, required + reserve) === -1))
  )
    return;
  if (required === 0) return opener;

  const enclosing = state.stack.findLastIndex(
    (frame) => frame.kind === 'text-paren' || frame.kind === 'interpolation',
  );
  if (enclosing === -1) return opener;
  const scope = state.stack[enclosing];
  // On replay the earlier image already has its bracket. Use the proposed
  // sibling's actual end to bound the literal alternative in finishInlineFrame.
  // An unbounded probe here can pair its escapes with every later group.
  if (scope.recoveredImage && parent.image && start === index) return opener;
  // A bounded attribute trial may already have identified the first free
  // parenthesis. A longer probe could pair an escape in the trailing prose
  // with a bracket from a later independent element.
  let boundary = attributes?.literal ? start : scope.literalEnd;
  if (boundary === undefined) {
    // Find the boundary the enclosing element already has if the image keeps
    // its literal alternative. Only spare parentheses can license a sibling.
    const stack = state.stack.slice(enclosing).map((frame) => ({...frame}));
    stack[0].stop = true;
    stack[0].afterEscape = undefined;
    const probe = {stack, end: state.end, literalProbe: true, enclosing: state};
    boundary = scanInlineContexts(str, probe, index) + 1;
    scope.literalEnd = boundary;
  }
  if (index < boundary) {
    const outside = scope.ancestorParens ?? 0;
    // Ordinary prose pairs add depth within this frame. Subtract only the
    // free closers reached after the candidate, which owes its own ')'.
    let remaining = required;
    if (attributes || str.indexOf(')', start) < boundary - 1) {
      let from = start;
      while (from < boundary) {
        const free = outsideBoundary(str, scope, from, {
          referenceText: scope.referenceText,
          limit: boundary,
        });
        if (free === -1) break;
        if (--remaining === outside) return opener;
        from = free + 1;
      }
    }
    // A literal alternative can close its own wrapper here. Protected
    // content cannot, even after recovering another image in this wrapper.
    let reservation;
    if (protectedContent && attributes) {
      reservation = attributes.literal ? 'attributes' : 'protected';
    } else if (protectedContent) {
      // Code, abbreviation and image text can contain the literal image's
      // own ']'. Prose after that bracket may still close this same wrapper.
      const bracket = literalReferenceEnd(str, state, parent, index, boundary);
      const literal =
        bracket !== -1 &&
        outsideClosingParen(str, {}, bracket + 1, required - outside, {
          referenceText: scope.referenceText,
          limit: boundary,
        }) ===
          boundary - 1;
      reservation = literal ? 'literal' : 'protected';
    }
    const end = outsideClosingParen(
      str,
      state,
      Math.max(start, boundary),
      remaining + reserve,
      {
        referenceText: scope.referenceText,
        reserve: reservation,
        // Count every outer closer above, but pass only this wrapper's
        // actual depth to the next group. A previous trial is not an ancestor.
        required: remaining,
      },
    );
    if (end === -1) return;
    // If the image remains open at this available enclosing closer, recover
    // its own bracket before attempting to read the following element.
    state.stack.at(-1).siblingLimit = end;
  }
  return opener;
}

function pushInlineFrame(state, frame, index) {
  const parent = state.stack.at(-1);
  // This subtree may already be outside a reference whose escaped opener
  // claimed its closing bracket. Its completed children keep their own pairs.
  frame.followsBracketEscape =
    parent.followsBracketEscape ||
    (parent.kind === 'bracket' && parent.directEscape !== undefined);
  frame.position = state.end - index;
  if (frame.image) {
    // A nested trial may already be outside the first image. It cannot
    // extend past the enclosing boundary found while probing that image.
    frame.siblingLimit = parent.siblingLimit;
    frame.imageClosingOffset = state.cache?.imageClosingOffset?.(
      frame.position,
    );
  }
  // A later sibling can contain its own contested image. Its decisions belong
  // to that sibling while we test whether an earlier image can end here.
  const separateScope =
    parent.requiredParens > 0 &&
    (frame.afterEscape !== undefined ||
      (parent.recoveredImage && frame.kind !== 'bracket'));
  frame.scope = separateScope ? frame.position : parent.scope;
  // Recovery changes which bracket escapes are in scope. Once the sibling
  // is part of the enclosing prose again it owes every enclosing closer.
  frame.ancestorParens =
    frame.afterEscape !== undefined ? 0 : parent.requiredParens;
  frame.requiredParens =
    frame.ancestorParens + (frame.kind === 'bracket' ? 0 : 1);
  state.stack.push(frame);
}

// Ordinary prose can close after a reference or any complete sibling. Start
// each key trial and its suffix lookup at the same following marker.
function keySiblingStart(str, start) {
  while (str[start] === ')') start++;
  return start;
}

function popInlineFrame(str, state, frame, index) {
  state.stack.pop();
  const parent = state.stack.at(-1);
  if (state.keyProbe && parent?.kind === 'bracket') {
    // A complete group, including its attached attributes, can be followed
    // immediately by the next sibling. Share those suffixes on replay too.
    const after = keySiblingStart(str, index + 1);
    if (state.stack.length === 1) parent.keyBoundary = after;
    const next = str[after];
    if (
      parent.rich === state.keyProbe.rich &&
      (next === undefined ||
        whitespaceRe.test(next) ||
        next === ']' ||
        (str[after + 1] === '(' && parenShorthandBySigil[next] !== undefined) ||
        (str[after + 1] === '[' && bracketShorthandBySigil[next] !== undefined))
    )
      (parent.keySuffixes ??= []).push(
        keySuffix(
          state.end,
          after,
          state.stack.length === 1 ? state.keyProbe.wordEnd : 0,
        ),
      );
  }
  if (frame.afterEscape !== undefined) {
    // A completed sibling keeps its span even if a later candidate fails.
    // Its ')' might still belong to an enclosing frame on replay.
    state.closedSiblings ??= new Map();
    state.closedSiblings.set(frame.afterEscape, parent.scope);
  }
}

// Once a complete sibling protects an apparent ']', the reference can only
// stay open if it has another closer outside subsequent complete siblings.
// Reuse that suffix result instead of replaying them all for each image.
function limitSibling(str, state, parent, end) {
  if (
    parent.siblingLimit === undefined &&
    outsideBoundary(str, state, end, {bracket: true}) === -1
  )
    parent.siblingLimit = end;
}

function finishInlineFrame(str, state, frame, index) {
  // A marker at the edge of a mixed key can instead be an unfinished
  // example in the name. Its ')' cannot come from a complete element
  // following the reference's own unprotected ']'.
  if (
    frame.keyCloser !== undefined &&
    endsInSibling(str, frame.keyCloser + 1, index + 1, {cache: state.cache})
  )
    return {end: -1};
  const reference = state.stack.at(-2);
  if (frame.afterEscape !== undefined && reference?.image) {
    // A tentative sibling may span the literal image's own closing bracket.
    // Verify that its ')' is available outside the complete groups that
    // would follow the literal image.
    const start = state.end - frame.position;
    if (!leavesEnclosingClosers(str, state, reference, start, index + 1))
      return {end: -1};
    const literal = literalReferenceEnd(str, state, reference, start, index);
    if (literal !== -1) {
      if (
        (str[start] === '@' || str[start] === '!') &&
        !readLeadingField(str.slice(start + 2, index)).raw
      )
        return {end: -1};
      // A complete literal span still takes priority over a competing
      // plain formatting marker. Tags, resources and formatting with
      // nested markup each have independent structure to preserve.
      const reserved = state.cache?.reserve;
      const prose =
        frame.kind === 'text-paren' &&
        frame.rich &&
        !frame.hasMarkup &&
        str[start] !== '@';
      let required =
        reference.siblingLimit === undefined ? reference.requiredParens : 0;
      if (
        (reserved === 'protected' || (reserved === 'literal' && prose)) &&
        !reference.followsBracketEscape &&
        reference.siblingLimit === undefined &&
        !reference.requiredParens
      )
        required = state.cache.required;
      // Only a complete element after the alternative image boundary can
      // own this ')'. An unfinished example within literal text needs no
      // closer of its own, just as it does in a disputed reference name.
      if (
        endsInSibling(str, literal + 1, index + 1, {
          cache: state.cache ?? state,
        })
      )
        return {end: -1};
      // Only a plain formatting example ending directly at the bracket
      // shares a preceding literal span's reservation. A mandatory outer
      // wrapper can also close after trailing prose.
      if (
        required &&
        (reserved !== 'literal' || literal + 1 === index) &&
        outsideClosingParen(str, state, index + 1, required) === -1
      ) {
        // The known literal boundary leaves this ')' for the wrapper.
        // Replaying the same image could borrow another group's bracket.
        state.stack.pop();
        return finishInlineFrame(str, state, reference, literal);
      }
    }
    // A top-level reference can only continue if some later bracket is
    // free, even when nested elements shielded every ']' in this sibling.
    if (literal !== -1 || !reference.requiredParens)
      limitSibling(str, state, reference, index + 1);
  }
  if (
    frame.image &&
    frame.position !== undefined &&
    frame.imageClosingOffset === undefined &&
    state.cache?.imageClosingOffset
  ) {
    const opener = state.end - frame.position;
    (state.images ??= []).push([frame.position, index - opener]);
  }
  if (state.keyProbe && !frame.keyEscape && frame.keySuffixes)
    for (const position of frame.keySuffixes)
      state.keyProbe.results.set(position, true);
  popInlineFrame(str, state, frame, index);
  const parent = state.stack.at(-1);
  // An escaped opener is literal, but live children in its rich payload
  // still belong to the surrounding formatting. Suppressed references
  // inside another reference likewise contribute only their live children.
  if (
    parent?.rich &&
    (frame.hasMarkup ||
      (!frame.escaped && (frame.kind !== 'bracket' || !parent.referenceText)))
  )
    parent.hasMarkup = true;
  // A complete following element owns its paired escapes. A speculative
  // outer key or image cannot shorten that element to obtain another closer.
  const ownsEscapes =
    (state.keyProbe || frame.followsBracketEscape) &&
    frame.escapedOpener === undefined;
  let claim;
  if (parent && !ownsEscapes) {
    if (frame.keyEscape) parent.keyEscape = true;
    if (frame.recoveredImage) parent.recoveredImage = true;
    // An escaped child can claim its parent's ']', or hide its ')'. If that
    // parent remains open, try its own closer before disturbing a sibling.
    if (parent.kind === 'bracket' && frame.kind === 'bracket') {
      if (frame.escapedOpener !== undefined) {
        claim = frame.escapedOpener;
        parent.directEscape = claim;
      } else if (parent.innerBracket === undefined) {
        // Giving back a nested pair also frees this frame's closing
        // bracket. Its parent can take a suffix at exactly that position.
        parent.innerBracket = frame.directEscape ?? frame.innerBracket;
        if (parent.directEscape === undefined) claim = parent.innerBracket;
      }
      if (claim !== undefined) parent.escapeEnd = index + 1;
    } else if (frame.swallowedParen) {
      parent.directEscape = frame.escapedOpener;
    }
    let hiddenParen = frame.innerParen;
    if (frame.swallowedParen) hiddenParen = frame.escapedOpener;
    else if (frame.kind !== 'bracket')
      hiddenParen = frame.directEscape ?? hiddenParen;
    if (hiddenParen !== undefined) parent.innerParen ??= hiddenParen;
  }
  if (frame.stop) return {end: index};
  if (str[index + 1] === '(') {
    const possibleSibling = parent?.attributes
      ? possibleSiblingOpener(str, state, index + 1, claim)
      : undefined;
    // An independent reference in a probe may also have borrowed its
    // closing bracket. A valid attached attribute group owns its internal
    // brackets and final parenthesis, even during literal lookahead.
    if (
      claim !== undefined &&
      parent?.trailingAttributes &&
      (state.literalProbe || state.keyProbe || parent.followsBracketEscape)
    ) {
      const end = scanExpressionGroup(str, index + 1);
      if (
        end > 0 &&
        str.slice(index + 2, end).includes(']') &&
        viableAttributes(str, index + 1, end, parent)
      )
        return finishInlineFrame(str, state, parent, index);
    }
    // A proposed reference in key lookahead might instead be suppressed
    // text in a real label. Only a complete attribute list switches out of
    // that inherited grammar. Ordinary references diagnose their own lists.
    const attached =
      frame.trailingAttributes &&
      (!state.keyProbe ||
        !frame.attributes ||
        viableAttributes(str, index + 1, scanExpressionGroup(str, index + 1)));
    if (!attached && possibleSibling === undefined) return {next: index + 1};
    const attributes = expressionFrame();
    attributes.afterEscape = possibleSibling;
    pushInlineFrame(state, attributes, index + 1);
    return {next: index + 2};
  }
  return {next: index + 1};
}

// An escaped reference sigil is literal text. A paired bracket can protect a
// literal ')' inside it, but an unpaired opener cannot keep its parent open.
// Prefer complete pairs; retry only the unfinished construct after discovering
// which escaped openers failed to close.
function recoverEscapedBrackets(state) {
  let openers = [];
  const borrowed = [];
  let disputed;
  let possibleSibling;
  for (const frame of state.stack) {
    if (frame.afterEscape !== undefined) {
      // This provisional sibling can protect its delimiters only if it
      // closes. First recover anything unfinished inside the sibling itself.
      possibleSibling = frame.afterEscape;
      openers = [];
      borrowed.length = 0;
      disputed = undefined;
    }
    if (frame.escapedOpener !== undefined) {
      // Preserve this pair if its own child can give back a closing bracket.
      // A pair hidden inside a complete sibling cannot supply that closer.
      openers.push(frame.directEscape ?? frame.escapedOpener);
      disputed = frame.directEscape;
    } else {
      const closer =
        frame.directEscape ?? frame.innerBracket ?? frame.innerParen;
      if (closer !== undefined) disputed = closer;
    }
    // Reclaim the closers lent by unfinished mandatory brackets together.
    // An intervening mandatory bracket without an escape is another required
    // closer, so it cannot satisfy an earlier pair by itself.
    if (frame.kind !== 'bracket' || frame.escapedOpener !== undefined)
      borrowed.length = 0;
    else if (frame.directEscape !== undefined)
      borrowed.push(frame.directEscape);
  }
  let cacheable = true;
  if (disputed !== undefined) {
    cacheable = borrowed.at(-1) === disputed;
    openers = cacheable ? borrowed : [disputed];
  } else if (!openers.length && state.closedSiblings?.has(possibleSibling)) {
    // An earlier sibling for this opener completed. Let it keep its own
    // delimiters before discarding all sibling interpretations for the image.
    openers.push(possibleSibling);
  } else if (!openers.length) {
    if (possibleSibling === undefined) {
      if (!state.closedSiblings?.size) return false;
      // Giving the escaped opener's ']' to the image still left a required
      // frame open. Keep the pair and let the literal image claim its own ']'.
      const owners = new Set(state.stack.map((frame) => frame.position));
      for (const [opener, scope] of state.closedSiblings)
        if (owners.has(scope)) possibleSibling = opener;
      if (possibleSibling === undefined) return false;
      state.closedSiblings.delete(possibleSibling);
      state.literalOpeners?.delete(possibleSibling);
    }
    // Its opening delimiter belongs to the original reference's literal
    // payload. Keep this escaped pair on replay and use the parent grammar.
    state.pairedOpeners ??= new Set();
    state.pairedOpeners.add(possibleSibling);
    if (state.cache && !state.literalOpeners) {
      state.cache.pairedOpeners ??= new Set();
      state.cache.pairedOpeners.add(possibleSibling);
    }
    return true;
  }
  if (cacheable && state.cache && !state.literalOpeners) {
    // These escaped frames failed to close in the original source suffix.
    // Adjacent inline elements on the same line can reuse that result.
    state.cache.unpaired ??= new Set();
    for (const opener of openers) {
      if (!state.closedSiblings?.has(opener)) state.cache.unpaired.add(opener);
    }
  }
  state.literalOpeners ??= new Set();
  for (const opener of openers) state.literalOpeners.add(opener);
  return true;
}

function scanCompleteInline(str, start, frame, cache, keyProbe) {
  const state = {cache, end: str.length, keyProbe};
  do {
    keyProbe?.results.clear();
    state.stack = [
      {...frame, requiredParens: frame.kind === 'bracket' ? 0 : 1},
    ];
    state.images = undefined;
    const end = scanInlineContexts(str, state, start);
    if (cache?.pending || keyProbe?.cache.pending) return -1;
    if (end !== -1) {
      if (state.images)
        for (const [position, span] of state.images)
          cache.imageClosingOffset(position, span);
      return end;
    }
  } while (recoverEscapedBrackets(state));
  if (keyProbe) {
    for (const remaining of state.stack) {
      if (remaining.keyEscape) continue;
      // This tells us the bracket itself never closed. It is not a
      // prediction about the name or label after a completed group.
      if (
        remaining.kind === 'bracket' &&
        !remaining.escaped &&
        remaining.position !== undefined &&
        remaining.rich === keyProbe.rich
      )
        keyProbe.unclosed.add(remaining.position);
      if (remaining.keySuffixes)
        for (const position of remaining.keySuffixes)
          keyProbe.results.set(position, false);
    }
  }
  return -1;
}

function escapedBracketOpener(str, state, index, parent) {
  // A provisional sibling can be replayed at the same position and depth
  // under a different disputed boundary. Compare bounds as suffix offsets
  // so repeated scans of one input can still share identical decisions.
  const context =
    parent.kind +
    ':' +
    parent.referenceText +
    ':' +
    parent.rich +
    ':' +
    parent.requiredParens +
    ':' +
    (parent.siblingLimit === undefined ? '' : state.end - parent.siblingLimit) +
    ':' +
    (parent.scope ?? '');
  // All successive direct scans consume suffixes of one input. A paired
  // escape needs its own ']' before the parent's possible closing delimiter.
  const cache = state.cache ?? state;
  const inBracket = parent.kind === 'bracket';
  const key = inBracket ? 'lastInnerBracketOffset' : 'lastBracketOffset';
  if (cache[key] === undefined) {
    const parentEnd = str.lastIndexOf(inBracket ? ']' : ')');
    const last = parentEnd > 0 ? str.lastIndexOf(']', parentEnd - 1) : -1;
    cache[key] = last < 0 ? Infinity : str.length - last;
  }
  const distance = str.length - index;
  if (distance <= cache[key]) return;
  // The same suffix may first be visited as suppressed text inside another
  // reference and later as independent rich text.
  const opener = distance + ':' + context;
  if (!cache.unpaired?.has(opener)) return opener;
}

// Inside the original word an unfinished marker is name text. In a label
// the same marker can open a required group. A nested bracket always scans
// its label, even if it starts and ends within the first word.
function keySuffix(end, start, wordEnd) {
  return (start < wordEnd ? 'word:' : 'label:') + (end - start);
}

// A closer inside a punctuation-bearing key belongs to that key only if the
// reference can still end beyond it. Complete elements following that point
// keep their own delimiters, including those in attached attributes.
function hasReferenceCloser(str, start, wordEnd, parent, state) {
  if (str[start - 1] === ']' && str[start] === '(') {
    const attributes = prospectiveAttributes(str, state, start, parent);
    if (attributes) start = attributes.end;
  }
  start = keySiblingStart(str, start);
  const cache = state.cache ?? state;
  const keys = (cache.keys ??= {});
  const mode = parent.rich ? 'rich' : 'literal';
  const {closers, unclosed} = (keys[mode] ??= {
    closers: new Map(),
    unclosed: new Set(),
  });
  const position = keySuffix(str.length, start, wordEnd);
  if (closers.has(position)) return closers.get(position);

  // An adjacent element can itself contain an opaque reference. Resolve its
  // suffix first, without recursive scans down the rest of the line. Each
  // dependency starts strictly farther to the right than the one awaiting it.
  const task = {rich: parent.rich, start, wordEnd, closers, unclosed};
  if (cache.probing) {
    cache.pending = task;
    return false;
  }
  const work = [task];
  const probes = {keys, probing: true, referenceWord: cache.referenceWord};
  while (work.length) {
    const current = work.at(-1);
    const suffix = keySuffix(str.length, current.start, current.wordEnd);
    // Beyond the name, a candidate needs a bracket outside complete groups.
    // Resolve each group's own escapes first, including for dependent trials.
    // Only publish the result once the outside scan has finished.
    if (
      current.start >= current.wordEnd &&
      outsideBoundary(str, state, current.start, {bracket: true}) === -1
    ) {
      if (cache.pending) return false;
      current.closers.set(suffix, false);
      work.pop();
      continue;
    }
    const label = bracketFrame(current.rich ? '@' : '!', false, true);
    label.identifier = false;
    const probe = {...current, results: new Map(), cache: probes};
    const found = scanCompleteInline(
      str,
      current.start,
      label,
      undefined,
      probe,
    );
    if (probes.pending) {
      work.push(probes.pending);
      probes.pending = undefined;
      continue;
    }
    // Publish only suffixes independent of a sibling's escape choices.
    for (const [suffix, result] of probe.results)
      current.closers.set(suffix, result);
    current.closers.set(suffix, found !== -1);
    work.pop();
  }
  return closers.get(position);
}

// A reference key is one opaque word. A complete group wholly inside the key
// can protect a literal ']', just as it does in existing bracketed spellings.
// An incomplete example in the name cannot consume its rich label or closer.
function referenceIdentifierEnd(str, start, parent, state) {
  let word, nextClose, lastParen, lastBracket;
  for (let i = start; i < str.length; ) {
    const ch = str[i];
    if (ch === ']' || whitespaceRe.test(ch)) return i;
    const escaped = ch === '\\';
    const sigil = escaped ? str[i + 1] : ch;
    const payload = i + (escaped ? 3 : 2);
    const delimiter = str[payload - 1];
    let frame;
    if (delimiter === '(' && parenShorthandBySigil[sigil] !== undefined)
      frame = parenFrame(sigil, escaped, true);
    else if (delimiter === '[' && bracketShorthandBySigil[sigil] !== undefined)
      frame = bracketFrame(sigil, escaped, true, parent);
    if (frame) {
      if (word === undefined) {
        // Adjacent references may all be part of the same whitespace-free
        // word. Its endpoint and last parenthesis are shared by suffix scans.
        const cache = state.cache ?? state;
        const position = str.length - payload;
        let bounds = cache.referenceWord;
        if (!bounds || position > bounds.start || position < bounds.end) {
          let end = payload;
          let paren = Infinity;
          while (end < str.length && !whitespaceRe.test(str[end])) {
            if (str[end] === ')') paren = str.length - end;
            end++;
          }
          bounds = cache.referenceWord = {
            start: position,
            end: str.length - end,
            paren,
          };
        }
        word = str.slice(start, str.length - bounds.end);
        nextClose = word.indexOf(']');
        lastParen = str.length - bounds.paren - start;
        lastBracket = str.lastIndexOf(']') - start;
      }
      if (nextClose !== -1 && nextClose < payload - start)
        nextClose = word.indexOf(']', payload - start);
      if (nextClose === -1) return start + word.length;
      if (
        nextClose < lastBracket &&
        (delimiter === '[' || nextClose < lastParen)
      ) {
        frame.stop = true;
        const end = scanCompleteInline(word, payload - start, frame);
        if (
          end >= nextClose &&
          end < lastBracket &&
          hasReferenceCloser(
            str,
            start + end + 1,
            start + word.length,
            parent,
            state,
          )
        ) {
          i = start + end + 1;
          continue;
        }
      }
    }
    i += escaped && str[i + 1] && !whitespaceRe.test(str[i + 1]) ? 2 : 1;
  }
  return str.length;
}

function scanInlineContexts(str, state, start) {
  let i = start;
  let disputedEnd = state.literalProbe ? undefined : state.stack[0].disputedEnd;

  // A literal trial owns only its prefix. Lookahead, including the last
  // possible closer for an escaped opener, must see the same boundary as
  // the loop. Keep state.end for the positions of inherited frames.
  if (state.limit !== undefined) str = str.slice(0, state.limit);
  while (i < str.length) {
    if (state.cache?.pending) return -1;
    const ch = str[i];
    const next = str[i + 1];
    const delimiter = str[i + 2];
    const frame = state.stack[state.stack.length - 1];

    if (!state.literalProbe && i >= frame.siblingLimit) return -1;

    // Every mandatory reference still open at a disputed ')' needs a free
    // ']' beyond it. An escaped pair may already hold that reference's own
    // closer, so finish its sibling trial before declaring it unfinished.
    // Check before reading a name that would extend beyond this boundary.
    if (
      disputedEnd !== undefined &&
      (i >= disputedEnd ||
        (frame.identifier && str.lastIndexOf(']', disputedEnd - 1) < i))
    ) {
      for (const open of state.stack)
        if (
          open.kind === 'bracket' &&
          open.directEscape === undefined &&
          open.innerBracket === undefined &&
          !hasReferenceCloser(str, disputedEnd, disputedEnd, open, state)
        )
          return -1;
      if (i >= disputedEnd) disputedEnd = undefined;
    }

    if (
      ch === ']' &&
      frame.keyCandidate &&
      frame.resource !== '"' &&
      frame.resource !== "'"
    )
      frame.keyCloser ??= i;

    if (state.keyProbe && state.stack.length === 1) {
      if (i === frame.keyBoundary && !frame.directEscape) {
        const known = state.keyProbe.closers.get(
          keySuffix(state.end, i, state.keyProbe.wordEnd),
        );
        if (known !== undefined) return known ? i : -1;
      }
      if (
        i < state.keyProbe.wordEnd &&
        ch !== ']' &&
        (ch === '\\' || (i > state.keyProbe.start && i !== frame.keyBoundary))
      ) {
        // Only a completed group can start a new sibling inside the word.
        // Leave punctuation and escaped markers joined to key characters
        // to referenceIdentifierEnd, which bounds them by the word itself.
        i += ch === '\\' && i + 1 < state.keyProbe.wordEnd ? 2 : 1;
        continue;
      }
    }

    if (state.outside && state.stack.length === 1 && frame.depth === 1) {
      const position = state.end - i;
      const result = state.outside.boundaries.get(position);
      if (result !== undefined) return result === -1 ? -1 : state.end - result;
      state.outside.visited.push(position);
      const groups = state.outside.groups;
      if (groups && (next === '(' || next === '[')) {
        const group = scanInlineGroupAt(str, i, groups);
        if (groups.pending !== undefined) return -1;
        if (group !== -1) {
          // A complete intervening element keeps its closing parenthesis.
          // Continue in the same suffix cache until a free closer appears.
          if (groups.reserve)
            return outsideBoundary(str, groups, group, {
              reserve: groups.reserve,
              required: groups.required,
            });
          i = group;
          continue;
        }
      }
      if (state.outside.bracket) {
        if (ch === ']') return i;
        i += ch === '\\' ? 2 : 1;
        continue;
      }
    }

    if (frame.imageClosingOffset !== undefined) {
      const end = state.end - frame.position + frame.imageClosingOffset;
      i = finishInlineFrame(str, state, frame, end).next;
      continue;
    }
    if (frame.identifier) {
      frame.identifier = false;
      i = referenceIdentifierEnd(str, i, frame, state);
      continue;
    }

    // Escaped shorthand openers retain their paired closer. Rich text inside
    // those pairs can still contain active markup.
    if (
      ch === '\\' &&
      (frame.kind === 'bracket' ||
        (frame.kind === 'text-paren' &&
          frame.rich &&
          frame.resource === null) ||
        (frame.kind === 'interpolation' && frame.head === 'text'))
    ) {
      if (
        frame.rich &&
        delimiter === '(' &&
        parenShorthandBySigil[next] !== undefined
      ) {
        pushInlineFrame(state, parenFrame(next, true, frame.referenceText), i);
        i += 3;
        continue;
      }
      if (delimiter === '[' && bracketShorthandBySigil[next] !== undefined) {
        if (state.keyProbe) frame.keyEscape = true;
        const child = bracketFrame(next, true, false, frame);
        const opener = escapedBracketOpener(str, state, i, frame);
        if (opener === undefined && state.outside && state.stack.length === 1) {
          // Outside prose has no parent that needs a ')'. A paired escaped
          // example can therefore own the last parenthesis in the source.
          const last = (state.lastOutsideBracket ??= str.lastIndexOf(']'));
          if (last >= i + 3) {
            child.stop = true;
            const end = scanCompleteInline(str, i + 3, child);
            if (end !== -1) {
              i = end + 1;
              continue;
            }
          }
        }
        if (opener === undefined || state.literalOpeners?.has(opener)) {
          if (state.closedSiblings?.has(opener)) frame.recoveredImage = true;
          i += 3;
          continue;
        }
        child.escapedOpener = opener;
        pushInlineFrame(state, child, i);
        i += 3;
        continue;
      }
    }

    if (frame.kind === 'text-paren') {
      // A link's first field is a literal resource. Only its explicit label
      // admits nested syntax; image alternatives, abbr titles and code remain
      // literal throughout. Track a quoted URL only to locate its field end.
      if (frame.resource === 'start') {
        if (/[ \t\r\n]/.test(ch)) {
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          frame.resource = ch;
          i++;
          continue;
        }
        frame.resource = 'unquoted';
      } else if (frame.resource === 'unquoted') {
        if (whitespaceRe.test(ch)) frame.resource = null;
      } else if (frame.resource !== null) {
        if (ch === '\\' && next !== undefined) {
          i += 2;
          continue;
        }
        if (ch === frame.resource) frame.resource = null;
        i++;
        continue;
      }

      if (frame.rich && frame.resource === null) {
        let child;
        if (next === '(' && parenShorthandBySigil[ch] !== undefined)
          child = parenFrame(ch, false, frame.referenceText);
        else if (next === '[' && bracketShorthandBySigil[ch] !== undefined)
          child = bracketFrame(ch, false, false, frame);
        if (child) {
          pushInlineFrame(state, child, i);
          i += 2;
          continue;
        }
      }
      if (ch === '\\' && (next === '\\' || next === '(' || next === ')')) {
        i += 2;
      } else if (ch === '(') {
        frame.depth++;
        frame.requiredParens++;
        i++;
      } else if (ch === ')') {
        frame.depth--;
        if (frame.depth === 0) {
          const finished = finishInlineFrame(str, state, frame, i);
          if (finished.end !== undefined) return finished.end;
          i = finished.next;
        } else {
          frame.requiredParens--;
          i++;
        }
      } else {
        i++;
      }
      continue;
    }

    if (frame.kind === 'mixin-arguments') {
      const end = scanMixinArguments(str, i, frame);
      if (end === -1) return -1;
      state.stack.pop();
      i = end + 1;
      continue;
    }

    if (frame.kind === 'expression') {
      if (frame.quote !== null) {
        if (ch === '\\' && next !== undefined) {
          i += 2;
        } else {
          if (ch === frame.quote) frame.quote = null;
          i++;
        }
      } else if (ch === "'" || ch === '"') {
        frame.quote = ch;
        i++;
      } else if (ch === '(') {
        frame.depth++;
        i++;
      } else if (ch === ')') {
        frame.depth--;
        if (frame.depth === 0) {
          popInlineFrame(str, state, frame, i);
          // Outside prose begins after the attached attributes. Replaying
          // them as prose would change how quotes and backslashes bind.
          if (frame.afterEscape !== undefined) {
            const parent = state.stack.at(-1);
            parent.escapeEnd = i + 1;
            if (!parent.requiredParens) limitSibling(str, state, parent, i + 1);
          }
        }
        i++;
      } else {
        i++;
      }
      continue;
    }

    if (frame.kind === 'interpolation') {
      const provisional = frame.afterEscape !== undefined || frame.keyCandidate;
      if (provisional) frame.headStart ??= i;
      if (ch === '\\') {
        i += next === undefined ? 1 : 2;
        continue;
      }

      if (
        frame.depth === 0 &&
        (ch === '|' ||
          (ch === '#' && next === '{') ||
          (frame.head === 'start' && whitespaceRe.test(ch)))
      )
        frame.head = 'text';

      if (frame.depth === 0 && frame.head !== 'text') {
        // A colon begins a new child expression. Mixin call heads also permit
        // folded spacing around their name, before the argument list.
        // Other head whitespace begins prose, whose quotes are ordinary text.
        if (ch === ':' && whitespaceRe.test(next)) {
          frame.head = 'start';
          i += 2;
          while (whitespaceRe.test(str[i])) i++;
          continue;
        }
        if (ch === '(') {
          const call = frame.head === 'call-name' || frame.head === 'call-args';
          frame.head = 'tag';
          pushInlineFrame(
            state,
            call ? mixinArgumentsFrame() : expressionFrame(),
            i,
          );
          i++;
          continue;
        }
        if (whitespaceRe.test(ch)) {
          if (frame.head === 'call-name') frame.head = 'call-args';
          else if (frame.head === 'tag') frame.head = 'text';
          // Public grammar scans retain raw offsets, even for CRLF input.
          i += ch === '\r' && next === '\n' ? 2 : 1;
          continue;
        }
        if (frame.head === 'start') {
          frame.head = ch === '+' ? 'call-start' : 'tag';
        } else if (frame.head === 'call-start') {
          frame.head = 'call-name';
        } else if (frame.head === 'call-args') {
          frame.head = 'text';
        }
      }

      if (frame.head === 'text') {
        if (next === '(' && parenShorthandBySigil[ch] !== undefined) {
          pushInlineFrame(state, parenFrame(ch, false, frame.referenceText), i);
          i += 2;
          continue;
        }
        if (next === '[' && bracketShorthandBySigil[ch] !== undefined) {
          pushInlineFrame(state, bracketFrame(ch, false, false, frame), i);
          i += 2;
          continue;
        }
      }

      if (ch === '(') {
        frame.depth++;
        frame.requiredParens++;
        i++;
      } else if (ch === ')') {
        if (frame.depth > 0) {
          frame.depth--;
          frame.requiredParens--;
          i++;
        } else {
          if (provisional && !viableInlineHead(str, frame.headStart, i))
            return -1;
          const finished = finishInlineFrame(str, state, frame, i);
          if (finished.end !== undefined) return finished.end;
          i = finished.next;
        }
      } else {
        i++;
      }
      continue;
    }

    if (ch === '\\') {
      i += next === undefined ? 1 : 2;
      continue;
    }

    // An optional escaped pair may have borrowed this reference's own ']'.
    // Following constructs and appended attributes then belong to its outside
    // text, so their payloads cannot lend the reference another delimiter.
    // This boundary check does not change the literal image's rendered text.
    if (
      state.keyProbe &&
      (!frame.rich ||
        (state.stack.length === 1 && i < state.keyProbe.wordEnd)) &&
      next === '(' &&
      parenShorthandBySigil[ch] !== undefined
    ) {
      // An independent sibling can contain references with opaque keys.
      const child = parenFrame(ch, false);
      child.stop = true;
      child.keyCandidate = true;
      const cache = state.keyProbe.cache;
      const end = hasSiblingCloser(
        str,
        i,
        str.length,
        0,
        (cache.parenOffsets ??= []),
      )
        ? scanCompleteInline(str, i + 2, child, cache)
        : -1;
      if (state.keyProbe.cache.pending) return -1;
      if (end !== -1) {
        child.stop = false;
        pushInlineFrame(state, child, i);
        i = finishInlineFrame(str, state, child, end).next;
        continue;
      }
      // An incomplete marker within the same opaque word remains key text.
      // Literal image labels likewise admit an unpaired opening parenthesis.
      i += 2;
      continue;
    }
    if (next === '(' && parenShorthandBySigil[ch] !== undefined) {
      const possibleSibling = frame.rich
        ? undefined
        : possibleSiblingOpener(
            str,
            state,
            i,
            frame.directEscape ?? frame.innerBracket,
          );
      if (frame.rich || possibleSibling !== undefined) {
        const referenceText =
          possibleSibling === undefined
            ? frame.referenceText
            : state.stack.at(-2)?.referenceText;
        const child = parenFrame(ch, false, referenceText);
        child.afterEscape = possibleSibling;
        pushInlineFrame(state, child, i);
        i += 2;
        continue;
      }
    }

    if (next === '[' && bracketShorthandBySigil[ch] !== undefined) {
      // Reclaiming an escaped pair in this label or a nested one can close
      // the entire reference. It can stay open only with a bracket outside
      // the following independent groups, even inside another wrapper.
      const claim = frame.directEscape ?? frame.innerBracket;
      if (
        claim !== undefined &&
        !state.literalProbe &&
        !state.keyProbe &&
        !state.closedSiblings?.has(claim) &&
        outsideBoundary(str, state, i, {bracket: true}) === -1
      )
        return -1;
      const owner =
        frame.directEscape === undefined ? frame : state.stack.at(-2);
      const child = bracketFrame(ch, false, false, owner);
      if (
        state.keyProbe &&
        owner?.referenceText &&
        state.keyProbe.rich === child.rich &&
        state.keyProbe.unclosed.has(state.end - i)
      )
        return -1;
      if (state.keyProbe && child.attributes) {
        // A possible sibling owns its attributes under its own reference
        // rules. Actual nested references retain their parent's grammar.
        child.trailingAttributes = true;
        child.image = ch === '!';
      }
      pushInlineFrame(state, child, i);
      i += 2;
      continue;
    }

    // A later reference in a literal trial can already have its own ']'.
    // Before pairing its escape into the next group, see whether the prose
    // after that bracket can close the whole current scope. Repeat the same
    // check when counting available closers in the bounded prefix.
    if (
      ch === ')' &&
      (state.enclosing || (state.outside && state.limit !== undefined)) &&
      frame.escapeEnd > start
    ) {
      const scope = state.stack[0];
      const free = outsideClosingParen(
        str,
        state.enclosing ?? state,
        frame.escapeEnd,
        frame.requiredParens - (scope.ancestorParens ?? 0),
        {referenceText: scope.referenceText},
      );
      if (state.enclosing?.cache?.pending) return -1;
      if (free >= i) return free;
    }
    if (ch === ')' && frame.escapedOpener !== undefined)
      frame.swallowedParen = true;
    if (ch === ']') {
      const finished = finishInlineFrame(str, state, frame, i);
      if (finished.end !== undefined) return finished.end;
      i = finished.next;
    } else {
      i++;
    }
  }

  return -1;
}

/**
 * Scan bracket content for `@[...]`, `![...]`, and `^[...]` shorthands.
 * Nested inline constructs delegate to their own text/expression boundary
 * grammar, so literal `]` characters inside them cannot close this bracket.
 * Escaped shorthand openers likewise retain a paired literal closer.
 *
 * @param {string} str - The string to scan
 * @param {number} start - The index to start scanning from
 * @returns {{end: number, src: string} | null}
 */
function parseBracketContent(str, start, sigil, cache) {
  const span =
    sigil === '!'
      ? cache?.imageClosingOffset?.(str.length - start + 2)
      : undefined;
  const end =
    span === undefined
      ? scanCompleteInline(str, start, bracketFrame(sigil, false, true), cache)
      : start + span - 2;
  return end === -1 ? null : {end, src: str.substring(start, end)};
}

function findInterpolationEnd(str, referenceText, cache) {
  const frame = parenFrame('#', false, referenceText);
  frame.stop = true;
  return scanCompleteInline(str, 0, frame, cache);
}

/**
 * Check if brackets are properly nested in the given expression string.
 * Returns true if nesting is incorrect (unbalanced brackets).
 *
 * @param {string} str - The expression to check
 * @returns {boolean}
 */
function isNesting(str) {
  const stack = [];
  let quote = null;
  let i = 0;

  while (i < str.length) {
    const c = str[i];

    if (quote || c === "'" || c === '"') {
      ({i, quote} = scanChar(str, i, quote));
      continue;
    }

    if (bracketPairs[c]) {
      stack.push(bracketPairs[c]);
    } else if (closingBrackets[c]) {
      if (stack.length === 0 || stack.pop() !== c) {
        return true;
      }
    }
    i++;
  }

  return stack.length !== 0 || quote !== null;
}

/**
 * Find the closing quote in a string, respecting backslash escapes.
 * Returns the index of the closing quote, or -1 if not found.
 *
 * @param {string} str - The string to search within
 * @param {string} quote - The quote character to find (' or ")
 * @param {number} start - The index to start searching from (after the opening quote)
 * @returns {number}
 */
function findClosingQuote(str, quote, start) {
  for (let i = start; i < str.length; i++) {
    if (str[i] === '\\' && i + 1 < str.length) {
      i++;
      continue;
    }
    if (str[i] === quote) {
      return i;
    }
  }
  return -1;
}

function trimAsciiWhitespace(str) {
  return str.replace(/^[ \t]+|[ \t]+$/g, '');
}

function trimAsciiWhitespaceStart(str) {
  return str.replace(/^[ \t]+/, '');
}

function referenceFields(content) {
  const separator = content.search(horizontalWhitespaceRe);
  return separator === -1
    ? {name: content, payload: null, payloadStart: content.length}
    : {
        name: content.slice(0, separator),
        payload: content.slice(separator + 1),
        payloadStart: separator + 1,
      };
}

// Read one leading resource-like field with the same quote, escape, and ASCII
// separator rules for inline URLs and reference-definition URLs. Callers own
// the field-specific diagnostic and trailing payload semantics.
function readLeadingField(str) {
  if (str[0] === "'" || str[0] === '"') {
    const quote = str[0];
    const end = findClosingQuote(str, quote, 1);
    return {
      quoted: true,
      quote,
      unclosed: end === -1,
      start: 1,
      end,
      afterStart: end === -1 ? str.length : end + 1,
      raw: end === -1 ? str.substring(1) : str.substring(1, end),
    };
  }

  const separator = str.search(/[ \t]/);
  const end = separator === -1 ? str.length : separator;
  return {
    quoted: false,
    quote: null,
    unclosed: false,
    start: 0,
    end,
    afterStart: end,
    raw: str.substring(0, end),
  };
}

/**
 * Decode resource escapes while retaining the original slash count before a
 * valid attribute interpolation. The public value still handles \( \) \\ \' \"
 * exactly as before; interpolationSource is private cross-stage provenance.
 * literalValue is the decoded display text, with no deferred interpolation.
 *
 * @param {string} str - The string to decode
 * @returns {{value: string, interpolationSource: string, literalValue: string}}
 */
function decodeResource(str) {
  let value = '';
  let interpolationSource = '';
  let literalValue = '';

  for (let i = 0; i < str.length; ) {
    const run = backslashRun(str, i);
    if (run) {
      if (run.variable) {
        value += '\\'.repeat(Math.ceil(run.length / 2));
        interpolationSource += '\\'.repeat(run.length);
        literalValue += '\\'.repeat(Math.floor(run.length / 2));
        i += run.length;
        continue;
      }
      const pairLength = run.length - (run.length % 2);
      if (pairLength !== 0) {
        const decoded = '\\'.repeat(pairLength / 2);
        value += decoded;
        interpolationSource += decoded;
        literalValue += decoded;
        i += pairLength;
        continue;
      }
    }

    if (
      str[i] === '\\' &&
      i + 1 < str.length &&
      '()\\\'"'.includes(str[i + 1])
    ) {
      value += str[i + 1];
      interpolationSource += str[i + 1];
      literalValue += str[i + 1];
      i += 2;
      continue;
    }

    value += str[i];
    interpolationSource += str[i];
    literalValue += str[i];
    i++;
  }

  return {value, interpolationSource, literalValue};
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

/**
 * Merge consecutive lines that have unclosed inline shorthand constructs
 * into single entries so multi-line inline elements are handled as one unit.
 *
 * Returns groups with both normalized text and the original line segments.
 * The segments let the lexer map each normalized boundary back to its physical
 * line and column instead of assigning a whole folded construct to line one.
 */
function mergeMultiLineInterpolations(
  tokens,
  tokenIndents,
  interpolationAllowed,
) {
  if (!interpolationAllowed || tokens.length < 2) {
    // Literal filter/comment bodies and single lines need no folding.
    return tokens.map((text, index) => ({
      text,
      indented: tokenIndents[index],
      lines: 1,
      segments: [{text, indented: tokenIndents[index]}],
    }));
  }

  // Fold only separators inside a complete inline group. Scanning each group
  // with its own required outer delimiter gives it the same boundary as a
  // direct source scan, including when the following physical line opens one
  // more otherwise independent group.
  const source = tokens.join(' ');
  const cache = {};
  const result = [];
  let scan = 0;
  let lineStart = 0;
  let groupStart = 0;
  for (let line = 0; line < tokens.length; line++) {
    const lineEnd = lineStart + tokens[line].length;
    while (scan < lineEnd) {
      if (source[scan] === '\\') {
        scan += 2;
        continue;
      }
      const sigil = source[scan];
      const next = source[scan + 1];
      if (
        (next === '(' && parenShorthandBySigil[sigil] !== undefined) ||
        (next === '[' && bracketShorthandBySigil[sigil] !== undefined)
      ) {
        const end = scanInlineGroupAt(source, scan, cache);
        scan = end === -1 ? source.length + 1 : end;
      } else {
        scan++;
      }
    }
    if (scan <= lineEnd + 1 || line === tokens.length - 1) {
      const segments = [];
      let text = tokens[groupStart];
      for (let i = groupStart; i <= line; i++) {
        if (i > groupStart) text += ' ' + tokens[i].replace(/^[ \t]+/, '');
        segments.push({text: tokens[i], indented: tokenIndents[i]});
      }
      result.push({
        text,
        indented: tokenIndents[groupStart],
        lines: segments.length,
        segments,
      });
      groupStart = line + 1;
    }
    lineStart = lineEnd + 1;
    scan = Math.max(scan, lineStart);
  }
  return result;
}

const tagSuffixTokens = new Set([
  'id',
  'class',
  'start-attributes',
  'attribute',
  'end-attributes',
]);

class Lexer {
  constructor(str, options, childContext) {
    childContext = childContext || {};
    this.originalInput =
      childContext.originalInput === undefined
        ? str
        : childContext.originalInput;
    // Ignore a document BOM as syntax while retaining its UTF-16 position in
    // authored coordinates and diagnostic source. A mapped child is payload,
    // so a BOM there is ordinary source content, not another document prefix.
    this.bomOffset =
      childContext.originalInput === undefined && str[0] === '\uFEFF' ? 1 : 0;
    this.input = str.slice(this.bomOffset).replace(/\r\n|\r/g, '\n');
    this.generatedInput = this.input;
    // Mapped child lexers scan normalized or generated input while publishing
    // locations and diagnostics in the root source coordinate space. Each
    // entry maps one generated string boundary, including the final boundary.
    this.locationMap = childContext.locationMap || null;
    this.generatedLineStarts = [0];
    if (this.locationMap) {
      for (let i = 0; i < this.generatedInput.length; i++) {
        if (this.generatedInput[i] === '\n')
          this.generatedLineStarts.push(i + 1);
      }
    }
    this.filename = options.filename;
    // Shared sink for non-fatal diagnostics. The same array is threaded
    // through the loader and child lexers so warnings from included files
    // and nested inline content are collected in one place.
    this.warnings = options.warnings === undefined ? [] : options.warnings;
    this.interpolated = childContext.interpolated || false;
    this.boundedText = childContext.boundedText || false;
    this.referenceText = childContext.referenceText || false;
    this.literalBindings = childContext.literalBindings || false;
    this.inlineMarkers = childContext.inlineMarkers;
    this.imageClosingOffsets = childContext.imageClosingOffsets || new Map();
    this.depth = childContext.depth || 0;
    this.lineno = 1;
    this.colno = 1;
    this.indentStack = [0];
    this.indentRe = null;
    // If #{} or inline shorthand syntax is allowed when adding text
    this.interpolationAllowed =
      childContext.interpolationAllowed === undefined
        ? true
        : childContext.interpolationAllowed;

    this.tokens = [];
    this.ended = false;
  }

  error(code, message) {
    const location = this.sourceLocation(this.lineno, this.colno);
    const err = error(code, message, {
      line: location.line,
      column: location.column,
      filename: this.filename,
      source: this.originalInput,
    });
    throw err;
  }

  warn(code, message) {
    const location = this.sourceLocation(this.lineno, this.colno);
    this.warnings.push(
      error.warning(code, message, {
        line: location.line,
        column: location.column,
        filename: this.filename,
        source: this.originalInput,
      }),
    );
  }

  warnTypographicQuote(char, field) {
    const codepoint = formatCodepoint(char);
    this.warn(
      'TYPOGRAPHIC_QUOTE_DELIMITER',
      'Unicode typographic quote ' +
        char +
        ' (' +
        codepoint +
        ') is not an attribute ' +
        field +
        ' delimiter; the ' +
        field +
        ' is used literally, which ' +
        'usually produces broken output. Use a straight quote (\' or ") or ' +
        'remove the quotes — your editor may have auto-replaced them.',
    );
  }

  rejectNonAsciiStructuralWhitespace(char, columnOffset = 0) {
    if (!char || !nonAsciiWhitespaceRe.test(char)) return;
    this.incrementColumn(columnOffset);
    this.error(
      'NON_ASCII_WHITESPACE',
      'Unexpected non-ASCII whitespace ' +
        formatCodepoint(char) +
        '. Structural whitespace must use regular spaces, tabs, or line ' +
        'breaks; Unicode whitespace is preserved only in text and quoted values.',
    );
  }

  assertNestingCorrect(exp) {
    if (isNesting(exp)) {
      this.error(
        'INCORRECT_NESTING',
        'Nesting must match on expression `' + exp + '`',
      );
    }
  }

  tok(type, val) {
    const start = this.sourceLocation(this.lineno, this.colno);
    const res = {
      type: type,
      loc: {
        start,
        filename: this.filename,
      },
    };

    if (val !== undefined) res.val = val;

    return res;
  }

  tokEnd(tok) {
    tok.loc.end = this.sourceLocation(this.lineno, this.colno);
    return tok;
  }

  sourceLocation(line, column) {
    if (!this.locationMap)
      return {line, column: column + (line === 1 ? this.bomOffset : 0)};

    const lineStart = this.generatedLineStarts[line - 1];
    const offset =
      lineStart === undefined
        ? this.locationMap.length - 1
        : lineStart + column - 1;
    const boundedOffset = Math.max(
      0,
      Math.min(offset, this.locationMap.length - 1),
    );
    const mapped = this.locationMap[boundedOffset];
    return {line: mapped.line, column: mapped.column};
  }

  sourceLocationMap(source) {
    let line = this.lineno;
    let column = this.colno;
    const locations = [this.sourceLocation(line, column)];

    for (let i = 0; i < source.length; i++) {
      if (source[i] === '\n') {
        line++;
        column = 1;
      } else {
        column++;
      }
      locations.push(this.sourceLocation(line, column));
    }

    return locations;
  }

  incrementLine(increment) {
    this.lineno += increment;
    if (increment) this.colno = 1;
  }

  incrementColumn(increment) {
    this.colno += increment;
  }

  locationAfter(source) {
    let newlineCount = 0;
    let lastNewline = -1;

    for (let i = 0; i < source.length; i++) {
      if (source[i] === '\n') {
        newlineCount++;
        lastNewline = i;
      }
    }

    if (!newlineCount) {
      return {line: this.lineno, column: this.colno + source.length};
    }

    return {
      line: this.lineno + newlineCount,
      column: source.length - lastNewline,
    };
  }

  advanceLocation(source) {
    const location = this.locationAfter(source);
    this.lineno = location.line;
    this.colno = location.column;
  }

  consume(len) {
    this.input = this.input.slice(len);
  }

  scan(regexp, type) {
    let captures;
    if ((captures = regexp.exec(this.input))) {
      const len = captures[0].length;
      const val = captures[1];
      const diff = len - (val ? val.length : 0);
      const tok = this.tok(type, val);
      this.consume(len);
      this.incrementColumn(diff);
      return tok;
    }
  }
  scanEndOfLine(regexp, type) {
    const captures = regexp.exec(this.input);
    if (!captures) return;

    const rest = this.input.slice(captures[0].length);
    const followedByColon = rest[0] === ':';
    const followedByEndOfLine = /^[ \t]*(\n|$)/.test(rest);

    if (!followedByColon && !followedByEndOfLine) return;

    // Match accepted — consume input and emit token
    const leadingSpaces = /^([ \t]+)/.exec(captures[0]);
    const whitespaceLength = leadingSpaces ? leadingSpaces[1].length : 0;
    this.incrementColumn(whitespaceLength);

    this.input = rest;

    const tok = this.tok(type, captures[1]);
    this.incrementColumn(captures[0].length - whitespaceLength);
    return tok;
  }

  consumeEndOfLinePadding() {
    const padding = /^[ \t]+(?=\n|$)/.exec(this.input);
    if (!padding) return;

    this.consume(padding[0].length);
    this.incrementColumn(padding[0].length);
  }

  bracketExpression(skip) {
    skip = skip || 0;
    const start = this.input[skip];
    const end = bracketPairs[start];
    if (!end) {
      throw new Error('The start character should be "(", "{" or "["');
    }
    let range;
    try {
      range = parseExpressionUntil(this.input, end, skip + 1);
    } catch (ex) {
      if (ex.index !== undefined) {
        this.advanceLocation(this.input.slice(0, ex.index));
      }
      if (ex.code === 'CHARACTER_PARSER:END_OF_STRING_REACHED') {
        this.error(
          'NO_END_BRACKET',
          'The end of the string reached with no closing bracket ' +
            end +
            ' found.',
        );
      }
      throw ex;
    }
    return range;
  }

  scanIndentation() {
    let captures, re;

    // established regexp
    if (this.indentRe) {
      captures = this.indentRe.exec(this.input);
      // determine regexp
    } else {
      // tabs
      re = /^\n(\t*) */;
      captures = re.exec(this.input);

      // spaces
      if (captures && !captures[1].length) {
        re = /^\n( *)/;
        captures = re.exec(this.input);
      }

      // established
      if (captures && captures[1].length) this.indentRe = re;
    }

    return captures;
  }

  collectIndentedBlockLines(minIndent) {
    const lines = [];
    let consumed = 0;
    let termination = 'end-of-source';

    while (consumed < this.input.length) {
      if (this.input[consumed] !== '\n') {
        termination = 'same-line-content';
        break;
      }

      const start = consumed + 1;
      let end = this.input.indexOf('\n', start);
      if (end === -1) end = this.input.length;

      const raw = this.input.slice(start, end);
      const captures = this.indentRe.exec('\n' + raw);
      const indent = captures ? captures[1].length : 0;
      const blank = /^[ \t]*$/.test(raw);
      if (!blank && indent < minIndent) {
        termination = 'outdent';
        break;
      }

      lines.push({
        raw,
        indent,
        blank,
        indented: indent >= minIndent,
        span: {start: consumed, contentStart: start, end},
      });
      consumed = end;
    }

    return {lines, consumed, termination};
  }

  /**
   * end-of-source.
   */

  eos() {
    if (this.input.length) return;
    if (this.interpolated) {
      this.error(
        'NO_END_BRACKET',
        'End of line was reached with no closing bracket for interpolation.',
      );
    }
    for (let i = 0; this.indentStack[i]; i++) {
      this.tokens.push(this.tokEnd(this.tok('outdent')));
    }
    this.tokens.push(this.tokEnd(this.tok('eos')));
    this.ended = true;
    return true;
  }

  /**
   * Blank line.
   */

  blank() {
    let captures;
    if ((captures = /^\n[ \t]*\n/.exec(this.input))) {
      this.consume(captures[0].length - 1);
      this.incrementLine(1);
      return true;
    }
  }

  /**
   * Comment.
   */

  comment() {
    let captures;
    if ((captures = /^\/\/(-)?([^\n]*)/.exec(this.input))) {
      this.consume(captures[0].length);
      const tok = this.tok('comment', captures[2]);
      tok.buffer = '-' !== captures[1];
      this.interpolationAllowed = tok.buffer;
      this.tokens.push(tok);
      this.incrementColumn(captures[0].length);
      this.tokEnd(tok);
      this.pipelessText();
      return true;
    }
  }

  /**
   * Escaped tag.
   *
   * A backslash before a valid tag name escapes keyword meaning,
   * forcing it to be treated as an HTML element name.
   * e.g. \extends → <extends>, \yield → <yield>
   */

  escapedTag() {
    if (this.input[0] !== '\\') return;
    if (/^\\[0-9_]/.test(this.input)) {
      this.consume(1);
      this.incrementColumn(1);
      return this.invalidTagName();
    }
    if (!/^\\([A-Za-z](?:[-:\w]*\w)?)/.test(this.input)) return;
    this.consume(1);
    this.incrementColumn(1);
    return this.tag();
  }

  invalidTagName() {
    this.error('INVALID_TAG_NAME', 'Tag names must start with an ASCII letter');
  }

  /**
   * Tag.
   */

  tag() {
    let captures;

    if ((captures = tagTokenRe.exec(this.input))) {
      let tok,
        name = captures[1],
        len = captures[0].length;
      this.consume(len);
      tok = this.tok('tag', name);
      this.tokens.push(tok);
      this.incrementColumn(len);
      this.tokEnd(tok);
      return true;
    }
  }

  /**
   * Filter.
   */

  filter(opts) {
    const tok =
      this.scan(/^:([\w-]+(?:\.[\w-]+)*)/, 'filter') ||
      this.scan(/^:'([^'\r\n]+)'/, 'filter') ||
      this.scan(/^:"([^"\r\n]+)"/, 'filter');

    const quote = this.input[0] === ':' ? this.input[1] : null;
    if (!tok && (quote === "'" || quote === '"')) {
      const close = this.input.indexOf(quote, 2);
      const newline = this.input.search(/[\r\n]/);
      if (close === -1 || (newline !== -1 && newline < close)) {
        this.incrementColumn(1);
        this.error(
          'MALFORMED_FILTER',
          'Quoted filter names must close on the same line.',
        );
      }
    }

    const inInclude = opts && opts.inInclude;
    if (tok) {
      this.tokens.push(tok);
      this.incrementColumn(tok.val.length);
      this.tokEnd(tok);
      this.attrs();
      if (!inInclude) {
        this.consumeEndOfLinePadding();
        this.interpolationAllowed = false;
        this.pipelessText();
      }
      return true;
    }
  }

  /**
   * Id.
   */

  id() {
    const tok = this.scan(idTokenRe, 'id');
    if (tok) {
      this.tokens.push(tok);
      this.incrementColumn(tok.val.length);
      this.tokEnd(tok);
      return true;
    }
    if (/^#/.test(this.input) && !/^#[({]/.test(this.input)) {
      this.error(
        'INVALID_ID',
        '"' +
          (/.[^ \t\(\#\.\:]*/.exec(this.input.slice(1)) || [''])[0] +
          '" is not a valid ID.',
      );
    }
  }

  /**
   * Class.
   */

  className() {
    const tok = this.scan(classTokenRe, 'class');
    if (tok) {
      this.tokens.push(tok);
      this.incrementColumn(tok.val.length);
      this.tokEnd(tok);
      return true;
    }
    if (/^\.[_a-z0-9\-]+/i.test(this.input)) {
      this.error(
        'INVALID_CLASS_NAME',
        'Class names must contain at least one letter or underscore.',
      );
    }
    if (/^\./.test(this.input)) {
      this.error(
        'INVALID_CLASS_NAME',
        '"' +
          (/.[^ \t\(\#\.\:]*/.exec(this.input.slice(1)) || [''])[0] +
          '" is not a valid class name.  Class names can only contain "_", "-", a-z, A-Z and 0-9, and must contain at least one of "_", a-z or A-Z',
      );
    }
  }

  /**
   * Text.
   */
  endInterpolation() {
    if (this.interpolated && this.input[0] === ')') {
      this.input = this.input.slice(1);
      this.ended = true;
      return true;
    }
  }
  addText(type, value, prefix, escaped) {
    prefix = prefix || '';
    escaped = escaped || 0;
    const line = this.lineno;
    const endColumn = this.colno + value.length;
    // Child lexers receive slices of the containing text. Reuse each accepted
    // image boundary at its physical opener so reparsing cannot spend an
    // ordinary parenthesis the enclosing scan has already assigned.
    this.inlineBoundaryCache = {
      imageClosingOffset: (distance, span) => {
        const at = this.sourceLocation(line, endColumn - distance);
        const key = at.line + ':' + at.column;
        if (span !== undefined) this.imageClosingOffsets.set(key, span);
        return this.imageClosingOffsets.get(key);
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

      const remainder = this._processInlineElement(
        type,
        value,
        prefix,
        escaped,
        earliest,
      );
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
      this.raiseVariableError(earliest.variable);
      return;
    }

    // Recognition, multiline completeness, and dispatch all consume the same
    // descriptor inventory. Adding a shorthand without a handler is therefore
    // a local invariant failure instead of a late undefined-return corruption.
    const descriptor = inlineShorthandByKind[earliest.kind];
    if (!descriptor || typeof this[descriptor.handler] !== 'function') {
      this.error(
        'LEXER_BUG',
        'Unhandled inline element kind: ' + earliest.kind,
      );
    }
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
          if (
            !this.literalBindings &&
            after === '[' &&
            bracketShorthandBySigil[next] !== undefined
          ) {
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

  createChildLexer(input, locationMap, options) {
    options = options || {};
    if (options.nested && this.depth >= MAX_INLINE_ELEMENT_DEPTH) {
      this.error(
        'NESTING_TOO_DEEP',
        `Template nesting exceeds maximum depth of ${MAX_TEMPLATE_DEPTH}`,
      );
    }
    const child = new Lexer(
      input,
      {filename: this.filename, warnings: this.warnings},
      {
        interpolated: options.interpolated,
        boundedText: options.boundedText,
        literalBindings: options.literalBindings,
        inlineMarkers: this.inlineMarkers,
        imageClosingOffsets: this.imageClosingOffsets,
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

  spawnChildLexer(input, locationMap, boundedText) {
    const child = this.createChildLexer(input, locationMap, {
      interpolated: true,
      boundedText,
      nested: true,
    });
    child.getTokens();
    return child;
  }

  addMappedText(value, locationMap, options) {
    options = options || {};
    // Invoke the inline scanner directly: running the normal dispatch loop
    // would reinterpret an authored leading word as a tag. The child retains
    // the original nesting/escaping behavior but exposes only mapped tokens.
    const child = this.createChildLexer(value, locationMap, {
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

  mapPipelessText(segments, startLine, indents) {
    let value = '';
    let locations = null;
    let endLine = startLine;
    let endColumn = 1;

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const line = startLine + i;
      const trimmed =
        i === 0 ? segment.text : segment.text.replace(/^[ \t]+/, '');
      const trimmedColumns = segment.text.length - trimmed.length;
      const column = (segment.indented ? indents : 0) + trimmedColumns + 1;

      if (i === 0) {
        locations = [this.sourceLocation(line, column)];
      } else {
        value += ' ';
        locations.push(this.sourceLocation(line, column));
      }

      value += trimmed;
      for (let j = 1; j <= trimmed.length; j++) {
        locations.push(this.sourceLocation(line, column + j));
      }

      endLine = line;
      endColumn = (segment.indented ? indents : 0) + segment.text.length + 1;
    }

    return {value, locations, endLine, endColumn};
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

  recordInlineMarker(offset, escaped = '\\#{') {
    const location = this.sourceLocation(this.lineno, this.colno + offset);
    this.inlineMarkers.set(location.column - 1, escaped);
  }

  recordInlineBindings(value, offset) {
    for (const marker of variableMarkers(value))
      this.recordInlineMarker(offset + marker);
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
    const child = this.spawnChildLexer(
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
        if (readLeadingField(rest.slice(1)).unclosed)
          this.error(errorCode, `Unclosed quote in ${label} URL.`);
        this.error('NO_END_BRACKET', errorPrefix);
      }
      throw ex;
    }
    const content = range.src;
    const after = rest.substring(range.end + 1);

    let text, textStart;
    const field = readLeadingField(content);
    if (field.unclosed) {
      this.error(errorCode, `Unclosed quote in ${label} URL.`);
    }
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

  handleInlineShorthand(type, value, prefix, escaped, pos, tag, sigil, name) {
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

  text() {
    const tok =
      this.scan(/^(?:\|[ \t]?|[ \t])([^\n]+)/, 'text') ||
      this.scan(/^([ \t])/, 'text') ||
      this.scan(/^\|([ \t]?)/, 'text');
    if (tok) {
      this.addLineText(tok.val);
      return true;
    }
  }

  addLineText(value) {
    // The containing inline tag owns the final ')' in a bounded child.
    if (
      this.interpolated &&
      this.boundedText &&
      !this.input &&
      value.endsWith(')')
    ) {
      this.input = ')';
      value = value.slice(0, -1);
      if (!value) return;
    }
    this.addText('text', value);
  }

  /**
   * Dot.
   */

  dot() {
    let tok;
    if ((tok = this.scanEndOfLine(/^\./, 'dot'))) {
      // Inspect only the owning tag's suffix. A previous sibling, a class
      // named script, or a mixin call named script must not select this mode.
      let owner = this.tokens.length - 1;
      while (owner >= 0 && tagSuffixTokens.has(this.tokens[owner].type)) {
        owner--;
      }
      const tag = this.tokens[owner];
      const interpolationAllowed = this.interpolationAllowed;
      if (tag && tag.type === 'tag' && /^script$/i.test(tag.val)) {
        this.interpolationAllowed = false;
      }
      this.tokens.push(this.tokEnd(tok));
      this.consumeEndOfLinePadding();
      try {
        this.pipelessText();
      } finally {
        this.interpolationAllowed = interpolationAllowed;
      }
      return true;
    }
  }

  /**
   * Extends.
   */

  ['extends']() {
    const tok = this.scan(/^extends(?=[ \t]|$|\n)/, 'extends');
    if (tok) {
      this.tokens.push(this.tokEnd(tok));
      if (!this.path()) {
        this.error('NO_EXTENDS_PATH', 'missing path for extends');
      }
      return true;
    }
    if (this.scan(/^extends(?![-:A-Za-z0-9_])/)) {
      this.rejectNonAsciiStructuralWhitespace(this.input[0]);
      this.error('MALFORMED_EXTENDS', 'malformed extends');
    }
  }

  /**
   * Block prepend.
   */

  blockDirective(regexp, mode) {
    let captures;
    if ((captures = regexp.exec(this.input))) {
      const commentStart = captures[0].indexOf('//');
      const consumed = commentStart === -1 ? captures[0].length : commentStart;
      const nameStart = captures[0].length - captures[1].length;
      const name = trimAsciiWhitespace(captures[0].slice(nameStart, consumed));
      if (!name) return;
      const tok = this.tok('block', name);
      let len = consumed;
      while (whitespaceRe.test(this.input.charAt(len - 1))) len--;
      this.incrementColumn(len);
      tok.mode = mode;
      this.tokens.push(this.tokEnd(tok));
      this.consume(consumed);
      this.incrementColumn(consumed - len);
      return true;
    }
  }

  prepend() {
    return this.blockDirective(
      /^(?:block[ \t]+)?prepend[ \t]+([^\n]+)/,
      'prepend',
    );
  }

  append() {
    return this.blockDirective(
      /^(?:block[ \t]+)?append[ \t]+([^\n]+)/,
      'append',
    );
  }

  block() {
    return this.blockDirective(/^block[ \t]+([^\n]+)/, 'replace');
  }

  /**
   * Mixin Block.
   */

  mixinBlock() {
    let tok;
    if ((tok = this.scanEndOfLine(/^block/, 'mixin-block'))) {
      this.tokens.push(this.tokEnd(tok));
      this.consumeEndOfLinePadding();
      return true;
    }
  }

  /**
   * Yield.
   */

  yield() {
    const tok = this.scanEndOfLine(/^yield/, 'yield');
    if (tok) {
      this.tokens.push(this.tokEnd(tok));
      this.consumeEndOfLinePadding();
      return true;
    }
  }

  /**
   * Include.
   */

  include() {
    const tok = this.scan(/^include(?=:|[ \t]|$|\n)/, 'include');
    if (tok) {
      this.tokens.push(this.tokEnd(tok));
      while (this.filter({inInclude: true}));
      if (!this.path()) {
        if (/^[^ \t\n]+/.test(this.input)) {
          // if there is more text
          this.fail();
        } else {
          // if not
          this.error('NO_INCLUDE_PATH', 'missing path for include');
        }
      }
      return true;
    }
    if (this.scan(/^include(?![-:A-Za-z0-9_])/)) {
      this.rejectNonAsciiStructuralWhitespace(this.input[0]);
      this.error('MALFORMED_INCLUDE', 'malformed include');
    }
  }

  /**
   * Path
   */

  path() {
    const tok = this.scanEndOfLine(/^[ \t]([^\n]+)/, 'path');
    if (tok && (tok.val = trimAsciiWhitespace(tok.val))) {
      this.tokens.push(this.tokEnd(tok));
      this.consumeEndOfLinePadding();
      return true;
    }
  }

  raiseVariableError(variable) {
    if (variable.error === 'unclosed') {
      this.error(
        'NO_END_BRACKET',
        'End of line reached with no closing } for variable interpolation.',
      );
    }
    this.error(
      'INVALID_VARIABLE_NAME',
      '"' +
        variable.name +
        '" is not a valid variable name.' +
        ' Variable names may only contain letters, hyphens, underscores and question marks.',
    );
  }

  variable() {
    if (!this.input.startsWith('#{')) return;
    if (this.inlineMarkers) {
      // Generated text needs a text introducer at an expression head. It
      // supplies no visible bytes, including immediately after a tag name.
      this.recordInlineMarker(0, '| \\#{');
      this.consume(2);
      this.incrementColumn(2);
    } else {
      const variable = parseVariableAt(this.input, 0);
      if (variable.error) this.raiseVariableError(variable);
      const tok = this.tok('variable', variable.name);
      this.tokens.push(tok);
      this.incrementColumn(variable.length);
      this.consume(variable.length);
      this.tokEnd(tok);
    }

    // A bare variable claims its remaining physical line as inline text.
    const newline = this.input.indexOf('\n');
    const continuation =
      newline === -1 ? this.input : this.input.substring(0, newline);
    if (continuation) {
      this.consume(continuation.length);
      this.addLineText(continuation);
    }
    return true;
  }

  /**
   * Call mixin.
   */

  call() {
    let tok, captures, increment;
    if ((captures = /^\+[ \t]*([a-zA-Z][-\w]*)?/.exec(this.input))) {
      increment = captures[0].length;
      if (!captures[1]) {
        this.rejectNonAsciiStructuralWhitespace(
          this.input[increment],
          increment,
        );
        return;
      }
      tok = this.tok('call', captures[1]);
      this.consume(increment);
      this.incrementColumn(increment);

      tok.args = [];
      // Check for args (not attributes)
      // Arguments are separated by ASCII spaces, tabs, or newlines. Balanced
      // parentheses remain part of an unquoted argument. A leading quote
      // groups separator whitespace; outer quotes are stripped and a
      // backslash escapes the next quoted character.
      const argumentList = /^[ \t]*\(/.exec(this.input);
      if (argumentList) {
        const frame = mixinArgumentsFrame();
        const end = scanMixinArguments(
          this.input,
          argumentList[0].length,
          frame,
          tok.args,
        );
        if (frame.invalidBoundary !== undefined) {
          this.advanceLocation(this.input.slice(0, frame.invalidBoundary));
          this.rejectNonAsciiStructuralWhitespace(
            this.input[frame.invalidBoundary],
          );
          this.error(
            'INVALID_MIXIN_ARGUMENT',
            'Expected whitespace after a quoted mixin argument.',
          );
        }
        if (end === -1) {
          this.advanceLocation(this.input);
          this.error(
            'NO_END_BRACKET',
            'End of source reached with no closing ) for mixin call arguments.',
          );
        }
        if (this.inlineMarkers)
          this.recordInlineBindings(this.input.slice(0, end + 1), 0);
        this.advanceLocation(this.input.slice(0, end + 1));
        this.consume(end + 1);
      }
      this.tokens.push(this.tokEnd(tok));
      return true;
    }
  }

  /**
   * Mixin.
   */

  mixin() {
    const captures = /^mixin[ \t]+([a-zA-Z][-\w]*)/.exec(this.input);
    if (!captures) return;

    let end = captures[0].length;
    while (horizontalWhitespaceRe.test(this.input[end])) end++;

    let params = [];
    if (this.input[end] === '(') {
      const lineEnd = this.input.indexOf('\n');
      const line =
        lineEnd === -1 ? this.input : this.input.substring(0, lineEnd);
      const parsed = this.parseMixinParams(line.slice(end + 1), end + 1);
      params = parsed.params;
      end += parsed.end + 2;
      while (horizontalWhitespaceRe.test(this.input[end])) end++;
    }

    const tok = this.tok('mixin', captures[1]);
    tok.args = params;
    this.consume(end);
    this.incrementColumn(end);
    this.tokens.push(this.tokEnd(tok));
    return true;
  }

  /**
   * Parse a mixin definition parameter list through its closing parenthesis.
   * The default-value grammar owns quote and parenthesis boundaries, so an
   * apostrophe inside an unquoted default is ordinary text.
   * Each object has a `name` property and an optional `default` property.
   *
   * Supports:
   *   name              → { name: 'name' }
   *   name?             → { name: 'name?' }  (? is part of the name)
   *   name=value        → { name: 'name', default: 'value' }
   *   name?=value       → { name: 'name?', default: 'value' }
   *   name='val ue'     → { name: 'name', default: 'val ue' }
   *   name="val ue"     → { name: 'name', default: 'val ue' }
   */
  parseMixinParams(str, paramsStart) {
    const params = [];
    let i = 0;

    while (i < str.length) {
      // skip whitespace
      while (i < str.length && horizontalWhitespaceRe.test(str[i])) i++;
      if (str[i] === ')') return {params, end: i};
      if (i >= str.length) break;
      this.rejectNonAsciiStructuralWhitespace(str[i], paramsStart + i);

      // read parameter name: only characters valid for variable interpolation
      let name = '';
      while (i < str.length && variableNameRe.test(str[i])) {
        name += str[i++];
      }

      if (!name) {
        this.incrementColumn(paramsStart + i);
        this.error(
          'INVALID_MIXIN_PARAM',
          'Invalid character in mixin parameter name: ' +
            JSON.stringify(str[i]),
        );
      }

      // check for default value
      if (i < str.length && str[i] === '=') {
        i++; // skip '='
        let dflt = '';
        if (i < str.length && (str[i] === "'" || str[i] === '"')) {
          // quoted default value with escape sequence support
          const quoteStart = i;
          const quote = str[i++];
          while (i < str.length && str[i] !== quote) {
            if (str[i] === '\\' && i + 1 < str.length) {
              i++; // skip backslash, include next char
            }
            dflt += str[i++];
          }
          if (i >= str.length) {
            this.incrementColumn(paramsStart + quoteStart);
            this.error(
              'INVALID_MIXIN_PARAM',
              'Unclosed quote in mixin parameter list.',
            );
          }
          i++; // skip closing quote
        } else {
          // unquoted default value
          let depth = 0;
          while (i < str.length && !horizontalWhitespaceRe.test(str[i])) {
            if (str[i] === ')') {
              if (depth === 0) break;
              depth--;
            } else if (str[i] === '(') depth++;
            this.rejectNonAsciiStructuralWhitespace(str[i], paramsStart + i);
            dflt += str[i++];
          }
          if (depth > 0 && i < str.length) {
            this.incrementColumn(paramsStart + i);
            this.error(
              'INVALID_MIXIN_PARAM',
              'Unclosed parenthesis in an unquoted mixin default.',
            );
          }
        }
        params.push({name, default: dflt});
      } else {
        params.push({name});
      }
    }

    this.advanceLocation(this.input.slice(0, paramsStart + i));
    this.error(
      'NO_END_BRACKET',
      'End of line reached with no closing ) for mixin parameters.',
    );
  }

  /**
   * References block.
   */

  references() {
    const tok = this.scanEndOfLine(/^references/, 'references');
    if (tok) {
      this.tokens.push(this.tokEnd(tok));
      this.consumeEndOfLinePadding();
      this.referencesBlock();
      return true;
    }
  }

  referencesBlock() {
    while (this.blank());

    const captures = this.scanIndentation();
    const indents = captures && captures[1].length;
    if (!indents || indents <= this.indentStack[0]) return;

    const block = this.collectIndentedBlockLines(indents);
    const consumedEnd = this.locationAfter(this.input.slice(0, block.consumed));
    for (const line of block.lines) {
      const contentStart =
        line.raw.length - trimAsciiWhitespaceStart(line.raw).length;
      const content = trimAsciiWhitespace(line.raw.slice(contentStart));
      if (content) {
        this.incrementLine(1);
        this.incrementColumn(contentStart);

        // Parse "name url" or "name 'quoted url'" or 'name "quoted url"'
        const spaceIdx = content.search(/[ \t]/);
        if (spaceIdx === -1) {
          this.error(
            'INVALID_REF_DEF',
            'Reference definition requires both a name and a URL: ' + content,
          );
        }
        const name = content.substring(0, spaceIdx);
        const rawRest = content.substring(spaceIdx);
        const leadingRestWhitespace =
          rawRest.length - trimAsciiWhitespaceStart(rawRest).length;
        const restStart = spaceIdx + leadingRestWhitespace;
        const rest = trimAsciiWhitespace(rawRest);
        let url;
        let urlInterpolationSource;
        let defaultText = null;
        const field = readLeadingField(rest);

        // Handle quoted URLs (may be followed by default text)
        if (field.quoted) {
          if (field.unclosed) {
            this.incrementColumn(restStart);
            this.error(
              'INVALID_REF_DEF',
              'Unclosed quote in reference definition URL: ' + content,
            );
          }
          const decodedUrl = decodeResource(field.raw);
          url = decodedUrl.value;
          urlInterpolationSource = decodedUrl.interpolationSource;
          this.rejectNonAsciiStructuralWhitespace(
            rest[field.afterStart],
            restStart + field.afterStart,
          );
          const afterUrl = trimAsciiWhitespace(
            rest.substring(field.afterStart),
          );
          if (afterUrl) defaultText = afterUrl;
        } else {
          // Unquoted URL: first word is URL, rest is default text
          url = field.raw;
          const afterUrl = trimAsciiWhitespace(
            rest.substring(field.afterStart),
          );
          if (afterUrl) defaultText = afterUrl;
          urlInterpolationSource = url;
        }

        if (!url) {
          this.error(
            'INVALID_REF_DEF',
            'Reference definition requires a non-empty URL: ' + content,
          );
        }

        const tok = this.tok('ref-def');
        tok.name = name;
        tok.url = url;
        tok.defaultText = defaultText;
        retainAttributeInterpolationSource(tok, url, urlInterpolationSource);
        this.incrementColumn(content.length);
        this.tokens.push(this.tokEnd(tok));
      } else {
        this.incrementLine(1);
      }
    }
    this.consume(block.consumed);
    this.lineno = consumedEnd.line;
    this.colno = consumedEnd.column;
  }

  /**
   * Doctype.
   */

  doctype() {
    const tok = this.scan(/^doctype[ \t]+html(?=[ \t]*(?:\n|$))/, 'text');
    if (tok) {
      tok.val = '<!DOCTYPE html>';
      this.tokens.push(this.tokEnd(tok));
      this.consumeEndOfLinePadding();
      return true;
    }
  }

  /**
   * Given.
   */

  given() {
    let captures;
    if ((captures = /^given[ \t]+([^\n]+)/.exec(this.input))) {
      let name = trimAsciiWhitespace(captures[1]);
      if (name.indexOf('//') !== -1) {
        name = trimAsciiWhitespace(name.split('//')[0]);
      }
      if (!name) {
        this.error('MALFORMED_GIVEN', 'given requires a block name');
      }
      const tok = this.tok('given', name);
      // Span "given", any (possibly multiple) spaces, and the name — not a
      // hard-coded single space — so the token's loc.end.column is accurate
      // when extra spaces separate the keyword from the name.
      const namePos = captures[0].length - captures[1].length;
      let len = namePos + name.length;
      this.incrementColumn(len);
      this.tokens.push(this.tokEnd(tok));
      this.consume(captures[0].length);
      this.incrementColumn(captures[0].length - len);
      return true;
    }
    if (/^given(?![-:A-Za-z0-9_])/.test(this.input)) {
      const keywordEnd = 'given'.length;
      this.rejectNonAsciiStructuralWhitespace(
        this.input[keywordEnd],
        keywordEnd,
      );
      this.error('MALFORMED_GIVEN', 'given requires a block name');
    }
  }

  /**
   * Table of contents.
   */

  toc() {
    const tok = this.scanEndOfLine(/^toc/, 'toc');
    if (tok) {
      this.tokens.push(this.tokEnd(tok));
      this.consumeEndOfLinePadding();
      return true;
    }
  }

  /**
   * Footnotes block.
   */

  footnotes() {
    const tok = this.scanEndOfLine(/^footnotes/, 'footnotes');
    if (tok) {
      this.tokens.push(this.tokEnd(tok));
      this.consumeEndOfLinePadding();
      this.footnotesBlock();
      return true;
    }
  }

  footnotesBlock() {
    while (this.blank());

    const captures = this.scanIndentation();
    const defIndent = captures && captures[1].length;
    if (!defIndent || defIndent <= this.indentStack[0]) return;

    const block = this.collectIndentedBlockLines(defIndent);
    const consumedEnd = this.locationAfter(this.input.slice(0, block.consumed));
    this.consume(block.consumed);

    // Group lines into definitions. Tokens are emitted eagerly, line by line,
    // so each one is tagged with the line/column it physically occupies (the
    // same discipline referencesBlock uses). Deferring emission until the next
    // definition starts — after incrementLine has already advanced — is what
    // mis-attributed every footnote token to the following line.
    let defOpen = false;

    const closeDefinition = () => {
      if (!defOpen) return;
      this.tokens.push(this.tokEnd(this.tok('end-footnote-def')));
      defOpen = false;
    };

    for (let li = 0; li < block.lines.length; li++) {
      const line = block.lines[li];

      if (/^[ \t]*$/.test(line.raw)) {
        this.incrementLine(1);
        continue;
      }

      if (line.indent <= defIndent) {
        // New definition starts. Close the previous one first, while the line
        // counter still points at its last content line.
        closeDefinition();
        this.incrementLine(1);

        const content = line.raw.slice(defIndent);
        const spaceIdx = content.search(/[ \t]/);
        const name = spaceIdx === -1 ? content : content.slice(0, spaceIdx);

        this.incrementColumn(defIndent);
        if (!footnoteIdentifierRe.test(name)) {
          this.error(
            'INVALID_FOOTNOTE_NAME',
            'Footnote definition identifiers may contain only ASCII letters, ' +
              'digits, "_", and "-".',
          );
        }
        const startTok = this.tok('start-footnote-def');
        startTok.val = name;
        this.incrementColumn(name.length);
        this.tokens.push(this.tokEnd(startTok));
        defOpen = true;

        if (spaceIdx !== -1) {
          const bodyStart = content.substring(spaceIdx).search(/[^ \t]/);
          if (bodyStart !== -1) {
            this.incrementColumn(bodyStart);
            this.addText('text', content.substring(spaceIdx + bodyStart));
          } else {
            this.incrementColumn(content.length - name.length);
          }
        }
      } else {
        // Continuation line of the current definition.
        this.incrementLine(1);
        const continuation = line.raw.slice(defIndent).replace(/^[ \t]+/, '');
        this.tokens.push(this.tokEnd(this.tok('newline')));
        this.incrementColumn(line.indent);
        this.addText('text', continuation);
      }
    }
    closeDefinition();
    this.lineno = consumedEnd.line;
    this.colno = consumedEnd.column;
  }

  skipWhitespace(str, i) {
    for (; i < str.length; i++) {
      if (!whitespaceRe.test(str[i])) break;
      if (str[i] === '\n') {
        this.incrementLine(1);
      } else {
        this.incrementColumn(1);
      }
    }
    return i;
  }

  /**
   * Attribute name and value.
   */
  attribute(str) {
    let quote = '';
    const quoteRe = /['"]/;
    let key = '',
      value = '',
      interpolationValue = '';
    let i;

    // consume all whitespace before the key
    i = this.skipWhitespace(str, 0);
    this.rejectNonAsciiStructuralWhitespace(str[i]);

    if (i === str.length) {
      return '';
    }

    const tok = this.tok('attribute');

    // quote?
    if (quoteRe.test(str[i])) {
      quote = str[i];
      this.incrementColumn(1);
      i++;
    } else if (typographicQuoteRe.test(str[i])) {
      this.warnTypographicQuote(str[i], 'name');
    }

    // start looping through the key
    for (; i < str.length; i++) {
      this.rejectNonAsciiStructuralWhitespace(str[i]);
      if (quote) {
        if (str[i] === quote) {
          this.incrementColumn(1);
          i++;
          break;
        }
      } else {
        if (whitespaceRe.test(str[i]) || str[i] === '=') {
          break;
        }
      }

      key += str[i];

      if (str[i] === '\n') {
        this.incrementLine(1);
      } else {
        this.incrementColumn(1);
      }
    }

    const invalid = invalidAttributeNameCharacters(key);
    if (invalid.length !== 0) {
      this.error(
        'INVALID_ATTRIBUTE_NAME',
        'Code points not allowed in HTML attribute names: ' + invalid,
      );
    }

    tok.name = key;

    if (key === '') {
      this.error('EMPTY_ATTRIBUTE_NAME', 'Attribute name cannot be empty');
    }
    const nameEnd = i;
    const quotedName = quote;
    quote = null;

    // consume all whitespace before the =
    i = this.skipWhitespace(str, i);

    if (str[i] === '=') {
      this.incrementColumn(1);
      ++i;

      // consume all whitespace after the =
      i = this.skipWhitespace(str, i);
      this.rejectNonAsciiStructuralWhitespace(str[i]);

      // quote?
      if (quoteRe.test(str[i])) {
        quote = str[i];
        this.incrementColumn(1);
        i++;
      } else {
        if (typographicQuoteRe.test(str[i])) {
          this.warnTypographicQuote(str[i], 'value');
        }
        quote = null;
      }

      // start looping through the value
      for (; i < str.length; i++) {
        if (this.inlineMarkers && validVariableAt(str, i))
          this.recordInlineMarker(0);
        const run = backslashRun(str, i);
        if (run) {
          if (run.variable) {
            value += '\\'.repeat(Math.ceil(run.length / 2));
            interpolationValue += '\\'.repeat(run.length);
            this.incrementColumn(run.length);
            i += run.length - 1;
            continue;
          }
          const pairLength = run.length - (run.length % 2);
          if (pairLength !== 0) {
            const decoded = '\\'.repeat(pairLength / 2);
            value += decoded;
            interpolationValue += decoded;
            this.incrementColumn(pairLength);
            i += pairLength - 1;
            continue;
          }
        }

        if (quote) {
          if (str[i] === quote) {
            this.incrementColumn(1);
            i++;
            break;
          }
          if (str[i] === '\\') {
            const escapeStart = i;
            let decoded;
            ++i;
            switch (str[i]) {
              case "'":
                decoded = "'";
                break;
              case '"':
                decoded = '"';
                break;
              case '\\':
                decoded = '\\';
                break;
              case 'n':
                decoded = '\n';
                break;
              case 't':
                decoded = '\t';
                break;
              default:
                decoded = '\\' + str[i];
                break;
            }
            value += decoded;
            interpolationValue += decoded;
            this.advanceLocation(str.slice(escapeStart, i + 1));
            continue;
          }
        } else {
          this.rejectNonAsciiStructuralWhitespace(str[i]);
          if (str[i] === '\\' && i + 1 < str.length) {
            const next = str[i + 1];
            if (next === '\\' || whitespaceRe.test(next)) {
              value += next;
              interpolationValue += next;
              this.advanceLocation(str.slice(i, i + 2));
              i++;
              continue;
            }
          }
          if (whitespaceRe.test(str[i])) {
            break;
          }
        }

        value += str[i];
        interpolationValue += str[i];

        if (str[i] === '\n') {
          this.incrementLine(1);
        } else {
          this.incrementColumn(1);
        }
      }
    } else {
      // was a boolean attribute (ex: `input(disabled)`)
      this.rejectNonAsciiStructuralWhitespace(str[i]);
      if (quotedName && i === nameEnd && str[i]) {
        this.error(
          'MALFORMED_ATTRIBUTE',
          'Invalid code point after attribute name: `' + str[i] + '`',
        );
      }
      value = true;
    }

    tok.val = value;
    retainAttributeInterpolationSource(tok, value, interpolationValue);

    this.tokens.push(this.tokEnd(tok));

    this.rejectNonAsciiStructuralWhitespace(str[i]);
    if (quote && str[i] && !whitespaceRe.test(str[i])) {
      this.error(
        'MALFORMED_ATTRIBUTE',
        'Invalid code point after attribute value: `' + str[i] + '`',
      );
    }

    i = this.skipWhitespace(str, i);

    return str.slice(i);
  }

  /**
   * Attributes.
   */

  attrs() {
    let tok;

    if ('(' === this.input.charAt(0)) {
      tok = this.tok('start-attributes');
      const index = this.bracketExpression().end;
      let str = this.input.slice(1, index);

      this.incrementColumn(1);
      this.tokens.push(this.tokEnd(tok));
      this.assertNestingCorrect(str);
      this.consume(index + 1);

      while (str) {
        str = this.attribute(str);
      }

      tok = this.tok('end-attributes');
      this.incrementColumn(1);
      this.tokens.push(this.tokEnd(tok));
      return true;
    }
  }

  /**
   * Indent | Outdent | Newline.
   */

  indent() {
    const captures = this.scanIndentation();
    let tok;

    if (captures) {
      const indents = captures[1].length;

      this.incrementLine(1);
      this.consume(indents + 1);

      if (' ' === this.input[0] || '\t' === this.input[0]) {
        this.error(
          'INVALID_INDENTATION',
          'Invalid indentation, you can use tabs or spaces but not both',
        );
      }

      // blank line
      if ('\n' === this.input[0]) {
        this.interpolationAllowed = true;
        return this.tokEnd(this.tok('newline'));
      }

      // outdent
      if (indents < this.indentStack[0]) {
        let outdentCount = 0;
        while (this.indentStack[0] > indents) {
          if (this.indentStack[1] < indents) {
            this.error(
              'INCONSISTENT_INDENTATION',
              'Inconsistent indentation. Expecting either ' +
                this.indentStack[1] +
                ' or ' +
                this.indentStack[0] +
                ' spaces/tabs.',
            );
          }
          outdentCount++;
          this.indentStack.shift();
        }
        this.colno = indents + 1;
        while (outdentCount--) {
          this.tokens.push(this.tokEnd(this.tok('outdent')));
        }
        // indent
      } else if (indents && indents !== this.indentStack[0]) {
        tok = this.tok('indent', indents);
        this.colno = 1 + indents;
        this.tokens.push(this.tokEnd(tok));
        this.indentStack.unshift(indents);
        // newline
      } else {
        tok = this.tok('newline');
        this.colno = 1 + Math.min(this.indentStack[0] || 0, indents);
        this.tokens.push(this.tokEnd(tok));
      }

      this.interpolationAllowed = true;
      return true;
    }
  }

  pipelessText(indents) {
    while (this.blank());

    const captures = this.scanIndentation();

    indents = indents || (captures && captures[1].length);
    if (indents > this.indentStack[0]) {
      const block = this.collectIndentedBlockLines(this.indentStack[0] + 1);
      for (const line of block.lines) {
        if (!line.blank && line.indent < indents) indents = line.indent;
      }

      this.tokens.push(this.tokEnd(this.tok('start-pipeless-text')));
      const tokens = block.lines.map((line) => line.raw.slice(indents));
      const tokenIndents = block.lines.map((line) => line.indent >= indents);
      const consumedEnd = this.locationAfter(
        this.input.slice(0, block.consumed),
      );
      this.consume(block.consumed);
      while (this.input.length === 0 && tokens[tokens.length - 1] === '')
        tokens.pop();

      // Merge lines with unclosed inline shorthand constructs so that
      // inline elements can span multiple lines in text blocks.
      const merged = mergeMultiLineInterpolations(
        tokens,
        tokenIndents,
        this.interpolationAllowed,
      );
      // Literal root-source groups each contain one physical line. Their two
      // endpoints suffice; only interpolated or mapped children need per-byte
      // locations and another lexer.
      const directLiteral = !this.interpolationAllowed && !this.locationMap;

      for (let mi = 0; mi < merged.length; mi++) {
        let tok;
        const mapped = directLiteral
          ? null
          : this.mapPipelessText(merged[mi].segments, this.lineno + 1, indents);
        this.incrementLine(1);
        if (mi !== 0) tok = this.tok('newline');
        if (merged[mi].indented) this.incrementColumn(indents);
        if (tok) this.tokens.push(this.tokEnd(tok));
        if (directLiteral) {
          const text = this.tok('text', merged[mi].text);
          this.incrementColumn(merged[mi].text.length);
          this.tokens.push(this.tokEnd(text));
        } else {
          this.addMappedText(mapped.value, mapped.locations);
          this.lineno = mapped.endLine;
          this.colno = mapped.endColumn;
        }
      }
      this.lineno = consumedEnd.line;
      this.colno = consumedEnd.column;
      this.tokens.push(this.tokEnd(this.tok('end-pipeless-text')));
      return true;
    }
  }

  /**
   * ':'
   */

  colon() {
    const tok = this.scan(/^:[ \t]+/, ':');
    if (tok) {
      this.tokens.push(this.tokEnd(tok));
      return true;
    }
  }

  fail() {
    const first = this.input[0];
    this.rejectNonAsciiStructuralWhitespace(first);

    const inlinePatterns = [];
    for (const t of parenShorthands) {
      inlinePatterns.push([
        new RegExp('^' + escapeForRegex(t.sigil) + '\\('),
        t.sigil + '(...) ' + t.label,
      ]);
    }
    for (const t of bracketShorthands) {
      inlinePatterns.push([
        new RegExp('^' + escapeForRegex(t.sigil) + '\\['),
        t.sigil + '[...] ' + t.label,
      ]);
    }
    for (const [re, name] of inlinePatterns) {
      if (re.test(this.input)) {
        this.error(
          'INLINE_SYNTAX_AT_LINE_START',
          name +
            ' can only appear inside text content,' +
            ' not at the start of a line.',
        );
      }
    }
    this.error(
      'UNEXPECTED_TEXT',
      'unexpected text "' + this.input.slice(0, 5) + '"',
    );
  }

  advance() {
    const first = this.input[0];

    if (first === undefined) return this.eos();

    switch (first) {
      case '\n':
        return this.blank() || this.indent() || this.fail();
      case ')':
        return this.endInterpolation() || this.fail();
      case '#':
        return this.variable() || this.id() || this.fail();
      case '\\':
        return this.escapedTag() || this.fail();
      case '+':
        return this.call() || this.fail();
      case ':':
        return this.filter() || this.colon() || this.fail();
      case '.':
        return this.dot() || this.className() || this.fail();
      case '(':
        return this.attrs() || this.fail();
      case ' ':
      case '\t':
      case '|':
        return this.text() || this.fail();
      case '/':
        return this.comment() || this.fail();
      case 'a':
        if (this.append()) return true;
        break;
      case 'b':
        if (
          this.append() ||
          this.prepend() ||
          this.block() ||
          this.mixinBlock()
        ) {
          return true;
        }
        break;
      case 'd':
        if (this.doctype()) return true;
        break;
      case 'e':
        if (this['extends']()) return true;
        break;
      case 'f':
        if (this.footnotes()) return true;
        break;
      case 'g':
        if (this.given()) return true;
        break;
      case 'i':
        if (this.include()) return true;
        break;
      case 'm':
        if (this.mixin()) return true;
        break;
      case 'p':
        if (this.prepend()) return true;
        break;
      case 'r':
        if (this.references()) return true;
        break;
      case 't':
        if (this.toc()) return true;
        break;
      case 'y':
        if (this.yield()) return true;
        break;
    }

    if (first === '_' || (first >= '0' && first <= '9')) {
      return this.invalidTagName();
    }
    if (isTagStart(first)) return this.tag();
    return this.fail();
  }

  getTokens() {
    while (!this.ended) {
      this.advance();
    }
    return this.tokens;
  }
}
