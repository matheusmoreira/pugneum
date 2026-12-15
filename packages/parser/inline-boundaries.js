'use strict';

const {
  Lexer,
  isInlineStart,
  parenShorthandBySigil,
  parseVariableAt,
  findClosingQuote,
  readLeadingField,
  scanExpressionGroup,
  throwUnclosed,
  whitespaceRe,
} = require('pugneum-lexer/tokens');

// Callers advance past each escape once, so an even backslash pair
// leaves the following opener active.
function isEscapedBracketOpener(source, start) {
  return (
    typeof source === 'string' &&
    Number.isSafeInteger(start) &&
    source[start] === '\\' &&
    source[start + 2] === '[' &&
    isInlineStart(source, start + 1)
  );
}

function endsHead(str, i) {
  return (
    i >= str.length ||
    str[i] === ' ' ||
    str[i] === '\t' ||
    str[i] === '|' ||
    str[i] === ')' ||
    (str[i] === '#' && str[i + 1] === '{')
  );
}

// Read structural tokens with the same dispatch as a real inline child.
// Preserve the body mode even if a delimited field fails.
function inlineHead(str, start) {
  const reader = new Lexer(
    str.slice(start),
    {},
    {
      originalInput: str,
      interpolated: true,
    },
  );
  const head = readHead(reader);
  return {
    complete: head !== undefined,
    end: str.length - reader.input.length,
    rich: reader.interpolationAllowed,
  };
}

// Stop at the start of the body, including after any colon children.
// An unclosed field has no body boundary. A closed invalid field still does.
function readHead(reader) {
  // Trials operate on one folded logical line. A lexical failure can leave
  // the diagnostic column inside a field whose entire input was consumed.
  const endColumn = reader.colno + reader.input.length;
  let malformed = false;
  while (!endsHead(reader.input, 0)) {
    const before = reader.input;
    try {
      reader.advance();
    } catch (error) {
      if (!error.code?.startsWith('PUGNEUM:')) throw error;
      if (reader.unclosedField) return;
      malformed = true;
      // A delimited field can fail after consuming its entire spelling.
      // Continue with the actual lexer so a following colon child still
      // chooses its own text mode. The committed reader reports the error.
      if (before === reader.input) {
        // For an unrecognized head, resume at the next attached field,
        // colon or text separator.
        let i = 1;
        while (!endsHead(before, i) && before[i] !== '(' && before[i] !== ':')
          i++;
        reader.consume(i);
      }
      // Replay child spans from the actual cursor, including explicit skips.
      reader.colno = endColumn - reader.input.length;
    }
  }
  return {malformed};
}

// A reference name has no inline grammar. Only the field separator and
// its own unescaped closing bracket have a structural meaning.
function nameEnd(str, start) {
  for (let i = start; i < str.length; i++) {
    if (str[i] === ']' || whitespaceRe.test(str[i])) return i;
    if (str[i] === '\\' && (str[i + 1] === '\\' || str[i + 1] === ']')) i++;
  }
  return str.length;
}

function bracketFrame(sigil, parent) {
  // Inside a reference, another bracketed shorthand is displayed as text.
  // It still balances its own brackets with the surrounding text mode.
  const nested = parent?.referenceText;
  return {
    kind: 'bracket',
    identifier: !nested && sigil !== '^',
    rich: nested ? parent.rich : sigil !== '!',
    referenceText: true,
    attributes: !nested && sigil !== '^',
  };
}

function parenFrame(sigil, referenceText = false) {
  return {
    kind: sigil === '#' ? 'interpolation' : 'text-paren',
    depth: 1,
    rich: sigil !== '!' && sigil !== '?' && sigil !== '`',
    referenceText,
    resource: sigil === '@' || sigil === '!' || sigil === '?' ? 'start' : null,
    abbreviation: sigil === '?',
    attributes: sigil === '!',
  };
}

function openingFrame(str, start, parent) {
  return str[start + 1] === '['
    ? bracketFrame(str[start], parent)
    : parenFrame(str[start], parent?.referenceText);
}

function afterGroup(str, close, frame) {
  if (close === -1) return -1;
  return frame.attributes && str[close + 1] === '('
    ? scanExpressionGroup(str, close + 1)
    : close + 1;
}

function scanInlineGroupAt(str, start, cache, referenceText = false) {
  if (!isInlineStart(str, start)) return -1;
  const frame = openingFrame(str, start, {referenceText, rich: true});
  const close = scanCompleteInline(str, start + 2, frame, cache);
  return afterGroup(str, close, frame);
}

// A closed malformed variable can own punctuation inside its spelling.
// Leave a closer to the current group if it actually ends the prose.
function variableLength(str, start, frame) {
  const {name, length, error} = parseVariableAt(str, start);
  if (!error || length === undefined) return length;
  if (frame.quote)
    return findClosingQuote(name, frame.quote, 0) === -1 ? length : undefined;
  const bracket = frame.kind === 'bracket';
  if (!name.includes(bracket ? ']' : ')')) return length;
  const prose = bracket
    ? bracketFrame('@')
    : parenFrame('*', frame.referenceText);
  prose.identifier = false;
  if (scanCompleteInline(name, 0, prose) === -1) return length;
}

// Unquoted terms on the same run of non-whitespace share a separator.
// Readers pass successive suffixes of one logical line, so distances from
// its end stay valid when a reader consumes a preceding sibling.
function termEnd(str, start, scan) {
  const remaining = str.length - start;
  const word = scan.word;
  if (word && word.from >= remaining && remaining >= word.to)
    return str.length - word.to;
  const end = start + readLeadingField(str.slice(start)).end;
  scan.word = {from: remaining, to: str.length - end};
  return end;
}

// The visible abbreviation word admits children. The title is data.
// A child must end inside the word. Ordinary punctuation can balance
// across its separator. URLs need only the forward scan below.
function startField(str, i, frame, children, scan) {
  frame.resource = null;
  if (str[i] === '"' || str[i] === "'") {
    if (frame.abbreviation) {
      // A term contains inline text. Its closing quote is active only
      // while the term itself is the innermost frame.
      frame.quote = str[i];
      frame.quoteStart = i;
      frame.rich = true;
      return i + 1;
    }
    const field = readLeadingField(str.slice(i));
    if (field.unclosed) frame.quoteStart = i;
    return field.unclosed ? str.length : i + field.afterStart;
  }
  if (!frame.abbreviation) {
    frame.resource = 'unquoted';
    return i;
  }
  const separator = termEnd(str, i, scan);
  if (separator === str.length) {
    frame.rich = true;
    return i;
  }
  const word = parenFrame('*', frame.referenceText);
  const close = scanFrames(str.slice(0, separator), i, word, children, {
    word: {from: separator - i, to: 0},
  });
  if (close !== -1) return close;
  frame.depth = word.depth;
  return separator;
}

// Each opener pushes exactly one frame. Each completed child records
// its own span for the reader that will emit its tokens. An escape emits
// text and cannot reserve a delimiter in later prose.
function scanFrames(str, start, outer, children, scan = {}) {
  const stack = [outer];
  let i = start;
  while (i < str.length) {
    const frame = stack.at(-1);
    const bracket = frame.kind === 'bracket';
    if (frame.identifier) {
      frame.identifier = false;
      i = nameEnd(str, i);
      continue;
    }
    if (frame.kind === 'interpolation' && !frame.headRead) {
      const head = inlineHead(str, i);
      if (!head.complete) return -1;
      frame.headRead = true;
      frame.rich = head.rich;
      i = head.end;
      continue;
    }
    if (frame.resource === 'start') {
      i = startField(str, i, frame, children, scan);
      continue;
    }

    const ch = str[i],
      next = str[i + 1];
    if (frame.quote && ch === frame.quote) {
      frame.termEnd = i - frame.quoteStart;
      frame.quoteStart = undefined;
      frame.quote = null;
      frame.rich = false;
      i++;
      continue;
    }
    if (frame.resource === 'unquoted' && whitespaceRe.test(ch))
      frame.resource = null;
    const active = frame.rich && !frame.resource;
    if (active && ch === '#' && next === '{') {
      const length = variableLength(str, i, frame);
      if (length !== undefined) {
        i += length;
        continue;
      }
    }
    if (ch === '\\') {
      const delimiter = str[i + 2];
      if ((active || bracket) && isEscapedBracketOpener(str, i)) {
        i += 3;
        continue;
      }
      if (frame.quote) {
        i += 2;
        continue;
      }
      if (
        active &&
        delimiter === '(' &&
        parenShorthandBySigil[next] !== undefined
      ) {
        // Existing escaped parenthesized examples count their ordinary
        // parentheses. A reference has no surrounding parenthesis depth.
        if (bracket) stack.push(parenFrame('*', true));
        else frame.depth++;
        i += 3;
        continue;
      }
      if (
        bracket ||
        frame.kind === 'interpolation' ||
        next === '\\' ||
        next === '(' ||
        next === ')'
      ) {
        i += 2;
        continue;
      }
      if (active && next === '#' && delimiter === '{') {
        i += 3;
        continue;
      }
    }
    if ((active || (bracket && next === '[')) && isInlineStart(str, i)) {
      const child = openingFrame(str, i, frame);
      child.start = i;
      stack.push(child);
      i += 2;
      continue;
    }
    // Plain parentheses inside quotes belong to the visible term.
    if (frame.quote) {
      i++;
      continue;
    }
    if (bracket ? ch === ']' : ch === ')' && --frame.depth === 0) {
      if (stack.length === 1) return i;
      const end = afterGroup(str, i, frame);
      if (end === -1) return -1;
      // Token readers stop at the closer. The child owns any attached
      // attributes as well, including quotes inside their values.
      if (frame.start !== undefined)
        children?.set(frame.start, {
          closeOffset: i - frame.start,
          length: end - frame.start,
          termEnd: frame.termEnd,
        });
      stack.pop();
      i = end;
      continue;
    }
    if (!bracket && ch === '(') frame.depth++;
    i++;
  }
  return -1;
}

function scanCompleteInline(str, start, frame, cache) {
  const span = cache?.childSpan?.(str.length - start + 2);
  if (span) {
    frame.termEnd = span.termEnd;
    return start + span.closeOffset - 2;
  }
  const children = cache?.commitReading ? new Map() : undefined;
  const close = scanFrames(str, start, frame, children, cache);
  if (close !== -1 && children) cache.commitReading(str.length, children);
  return close;
}

function parseTextUntil(str, start, sigil, referenceText, cache) {
  const frame = parenFrame(sigil, referenceText);
  const end = scanCompleteInline(str, start, frame, cache);
  if (end === -1) throwUnclosed(')', str.length, frame.quoteStart);
  return {end, src: str.substring(start, end), termEnd: frame.termEnd};
}

function parseBracketContent(str, start, sigil, cache) {
  const end = scanCompleteInline(str, start, bracketFrame(sigil), cache);
  return end === -1 ? null : {end, src: str.substring(start, end)};
}

function findInterpolationEnd(str, referenceText, cache) {
  return scanCompleteInline(str, 0, parenFrame('#', referenceText), cache);
}

module.exports = {
  isEscapedBracketOpener,
  readHead,
  findInterpolationEnd,
  parseBracketContent,
  parseTextUntil,
  scanInlineGroupAt,
};
