'use strict';

const error = require('pugneum-error');
const attributeInterpolationSource = Symbol.for(
  'pugneum.attributeInterpolationSource',
);
const attributeInterpolationValue = Symbol.for(
  'pugneum.attributeInterpolationValue',
);
const mixinArgumentInterpolation = Symbol.for(
  'pugneum.mixinArgumentInterpolation',
);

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
    kind: 'link',
    label: 'inline links',
  },
  {
    sigil: '!',
    kind: 'image',
    label: 'inline images',
  },
  {
    sigil: '*',
    kind: 'strong',
    label: 'inline strong',
  },
  {
    sigil: '_',
    kind: 'emphasis',
    label: 'inline emphasis',
  },
  {
    sigil: '~',
    kind: 'del',
    label: 'inline del',
  },
  {
    sigil: '&',
    kind: 'ins',
    label: 'inline ins',
  },
  {
    sigil: '^',
    kind: 'sup',
    label: 'inline sup',
  },
  {
    sigil: '%',
    kind: 'kbd',
    label: 'inline kbd',
  },
  {
    sigil: ',',
    kind: 'sub',
    label: 'inline sub',
  },
  {
    sigil: '?',
    kind: 'abbr',
    label: 'inline abbr',
  },
  {
    sigil: '`',
    kind: 'code',
    label: 'inline code',
  },
  {
    sigil: '#',
    kind: 'interpolation',
    label: 'inline tags',
  },
];

const bracketShorthands = [
  {
    sigil: '@',
    kind: 'reference',
    label: 'reference links',
  },
  {
    sigil: '!',
    kind: 'ref-image',
    label: 'reference images',
  },
  {
    sigil: '^',
    kind: 'footnote-ref',
    label: 'footnote references',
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

// An opener is lexical. Its closing delimiter and meaning depend on context.
function isInlineStart(source, start) {
  if (typeof source !== 'string' || !Number.isSafeInteger(start) || start < 0)
    return false;
  const next = source[start + 1];
  const sigil = source[start];
  return (
    (next === '(' && parenShorthandBySigil[sigil] !== undefined) ||
    (next === '[' && bracketShorthandBySigil[sigil] !== undefined)
  );
}

function needsInlineParsing(value) {
  for (let i = 0; i < value.length; i++) {
    if (
      value[i] === '\\' ||
      (value[i] === '#' && value[i + 1] === '{') ||
      isInlineStart(value, i)
    )
      return true;
  }
  return false;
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
    return {error: 'invalid', name, length: close - start + 1};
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

const tagSuffixTokens = new Set([
  'id',
  'class',
  'start-attributes',
  'attribute',
  'end-attributes',
]);

function validateWarnings(warnings) {
  if (
    warnings !== undefined &&
    (!Array.isArray(warnings) ||
      !Object.isExtensible(warnings) ||
      !Object.getOwnPropertyDescriptor(warnings, 'length').writable)
  ) {
    throw new Error('Expected "options.warnings" to be a mutable array');
  }
}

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
    // Normalize the physical document once. A child reads an already
    // normalized span, which can be a view of a much longer line.
    this.input =
      childContext.originalInput === undefined
        ? str.slice(this.bomOffset).replace(/\r\n|\r/g, '\n')
        : str;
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
    // A parser can override the diagnostic filename. New tokens still
    // belong to the same physical stream as the surrounding input.
    this.tokenFilename = Object.hasOwn(options, 'tokenFilename')
      ? options.tokenFilename
      : this.filename;
    // Shared sink for non-fatal diagnostics. The same array is threaded
    // through the loader and child lexers so warnings from included files
    // and nested inline content are collected in one place.
    this.warnings = options.warnings === undefined ? [] : options.warnings;
    this.interpolated = childContext.interpolated || false;
    this.boundedText = childContext.boundedText || false;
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
        filename: this.tokenFilename,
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
        this.unclosedField = true;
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
      // Recognizing a filter selects literal input. An error inside its
      // options must not turn the remaining body into rich text.
      if (!inInclude) this.interpolationAllowed = false;
      this.attrs();
      if (!inInclude) {
        this.consumeEndOfLinePadding();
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
  // Inline text is a physical source span. Preserve every possible reading
  // of its delimiters, including escapes. Plain and literal text need no
  // further scanning.
  addText(type, value) {
    const rich = this.interpolationAllowed && needsInlineParsing(value);
    const token = this.tok(rich ? 'inline-source' : type, value);
    this.advanceLocation(value);
    this.tokens.push(this.tokEnd(token));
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

  emitVariable(variable = parseVariableAt(this.input, 0)) {
    if (variable.error) this.raiseVariableError(variable);
    const tok = this.tok('variable', variable.name);
    this.tokens.push(tok);
    this.incrementColumn(variable.length);
    this.consume(variable.length);
    this.tokEnd(tok);
  }

  variable() {
    if (!this.input.startsWith('#{')) return;
    this.emitVariable();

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
        const input = this.input;
        const end = scanMixinArguments(
          input,
          argumentList[0].length,
          frame,
          tok.args,
        );
        // An unterminated field leaves the input at its opening delimiter,
        // just like an attribute list. Its diagnostic can still point at a
        // specific invalid argument or the end of the scanned input.
        if (end === -1) {
          this.unclosedField = true;
          this.consume(argumentList[0].length - 1);
        } else this.consume(end + 1);
        if (frame.invalidBoundary !== undefined) {
          this.advanceLocation(input.slice(0, frame.invalidBoundary));
          this.rejectNonAsciiStructuralWhitespace(input[frame.invalidBoundary]);
          this.error(
            'INVALID_MIXIN_ARGUMENT',
            'Expected whitespace after a quoted mixin argument.',
          );
        }
        if (end === -1) {
          this.advanceLocation(input);
          this.error(
            'NO_END_BRACKET',
            'End of source reached with no closing ) for mixin call arguments.',
          );
        }
        const spelling = input.slice(0, end + 1);
        // Report raw binding offsets before argument decoding changes them.
        if (this.onBinding)
          for (const offset of variableMarkers(spelling))
            this.onBinding(offset);
        this.advanceLocation(spelling);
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
        if (this.onBinding && validVariableAt(str, i)) this.onBinding(0);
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
      this.consume(index + 1);
      this.assertNestingCorrect(str);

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

      // Keep physical lines and their indentation offsets intact. The
      // parser folds only separators belonging to a complete inline group.
      for (let i = 0; i < tokens.length; i++) {
        this.incrementLine(1);
        const newline = i === 0 ? null : this.tok('newline');
        if (tokenIndents[i]) this.incrementColumn(indents);
        if (newline) this.tokens.push(this.tokEnd(newline));
        this.addText('text', tokens[i]);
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

module.exports = {
  Lexer,
  assertInterpolationSource,
  bracketShorthandBySigil,
  decodeResource,
  validateWarnings,
  escapeInterpolationOpeners,
  escapeLiveInterpolations,
  footnoteIdentifierRe,
  hasLiveInterpolation,
  interpolationOpenerIsLive,
  horizontalWhitespaceRe,
  isNesting,
  isInlineStart,
  isValidAttributeName,
  mixinArgumentsFrame,
  parenShorthandBySigil,
  parseExpressionUntil,
  parseVariableAt,
  findClosingQuote,
  readLeadingField,
  retainAttributeInterpolationSource,
  scanChar,
  scanExpressionGroup,
  scanMixinArguments,
  throwUnclosed,
  trimAsciiWhitespaceStart,
  validVariableAt,
  variableMarkers,
  whitespaceRe,
};
