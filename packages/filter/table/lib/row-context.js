const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const taggedCellHeadLength = require('./tagged-cell');

const closers = {'(': ')', '[': ']', '{': '}'};
const closing = new Set(Object.values(closers));
const wordBefore = /(?<=[\p{L}\p{M}\p{N}_])$/u;
const wordAfter = /^[\p{L}\p{M}\p{N}_]/u;

// A verbatim field can neither interrupt marker preparation nor supply
// punctuation to earlier prose. The same rule recognizes a prospective
// head during lookahead and an actual head at a cell boundary.
function headAt(line, start, delimiters) {
  const match = /^\s*(?:(td|th)|(tr|thead|tbody|tfoot))(?=\()/.exec(
    line.slice(start),
  );
  if (!match) return;
  const open = start + match[0].length;
  const [, cell, row] = match;
  if (cell) {
    const length = taggedCellHeadLength(line.slice(open - 2), delimiters);
    if (length > 2) return {open, end: open - 2 + length};
    return;
  }
  if (start !== 0) return;
  const end = lex.scanExpressionGroup(line, open);
  if (end < 0) return;
  const rest = line.slice(end).trim();
  if (row === 'tr' ? !delimiters.has(rest[0]) : rest !== '') return;
  return {open, end};
}

// The part before a prospective head has to stand on its own. In
// particular, a pipe inside an ordinary group or a whole-cell quote cannot
// introduce attributes. Keep the previous head in the trial so its text
// starts in the same table context as it does in the complete row.
function prospectiveHeads(line, delimiters, rejected) {
  const boundaries = [];
  const pieces = [];
  let previous = 0;
  let copied = 0;
  for (let i = headAt(line, 0, delimiters)?.end ?? 0; i < line.length; i++) {
    if (line[i] === '\\') {
      i++;
      continue;
    }
    if (!delimiters.has(line[i]) || rejected.has(i)) continue;
    const field = headAt(line, i + 1, delimiters);
    if (!field) continue;
    const prefix = scanRow(line.slice(previous, i), delimiters);
    if (prefix.failure) {
      // Only the unfinished cell can reach the next candidate.
      previous += prefix.lastDelimiter;
      continue;
    }
    boundaries.push(i);
    previous = i;
    pieces.push(
      line.slice(copied, field.open),
      ' '.repeat(field.end - field.open),
    );
    copied = field.end;
    i = copied - 1;
  }
  pieces.push(line.slice(copied));
  return {boundaries, prose: pieces.join('')};
}

// A group can still cross a possible head without using any punctuation
// from its attributes. Return that field to the parser and discard the
// provisional marker roles along with the provisional group ends.
function rowContext(line, delimiters = new Set('|')) {
  const rejected = new Set();
  for (;;) {
    const {boundaries, prose} = prospectiveHeads(line, delimiters, rejected);
    const spans = boundaries.length ? [] : undefined;
    const result = scanRow(line, delimiters, prose, spans);
    const before = rejected.size;
    let next = 0;
    for (let i = 0; i < boundaries.length; i++) {
      const at = boundaries[i];
      if (!result.protectedCharacters[at]) continue;
      rejected.add(at);
      if (i + 1 === boundaries.length) break;
      // Independent groups can settle their fields together. If the real
      // spelling changes a span, reconsider later candidates in the new
      // context before releasing any more of their punctuation.
      while (next < spans.length && spans[next].end <= at) next++;
      const span = spans[next];
      if (!span || span.start > at || boundaries[i + 1] < span.end) break;
      const group = line.slice(span.start, span.end);
      if (parse.prepareInlineText(group).scanInlineGroup(0) !== group.length)
        break;
    }
    if (rejected.size !== before) continue;
    // Keep unread bytes intact for normalization. They provide no evidence
    // about which candidate fields the parser actually crossed.
    if (result.failure)
      result.protectedCharacters.fill(1, result.failure.index);
    return result;
  }
}

// Mark payload characters before splitting or normalizing a row. Inline
// constructs own their grammar; ordinary balanced groups and whole-cell quotes
// retain the table's grouping rules. Offsets always refer to the input string.
function scanRow(line, delimiters, prose = line, spans) {
  const protectedCharacters = new Uint8Array(line.length);
  const groups = [];
  let quote = null;
  let quoteStart;
  let inline;
  let start;
  let emptyCell = true;
  let lastDelimiter = 0;
  let head = headAt(line, 0, delimiters);
  function failure(message, index) {
    return {protectedCharacters, lastDelimiter, failure: {message, index}};
  }
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const protectedHere = quote !== null || groups.length > 0;
    if (protectedHere) protectedCharacters[i] = 1;
    if (char === '\\') {
      // Only bare brackets start table groups. The parser consumes the
      // entire literal opener, including its bracket.
      const width = parse.isEscapedBracketOpener(line, i) ? 3 : 2;
      if (protectedHere) protectedCharacters.fill(1, i, i + width);
      i += width - 1;
      emptyCell = false;
      continue;
    }
    // A whole-cell quote preserves text, including active inline constructs.
    // A child's quotes must not close the containing cell quotation.
    const marker = char === '#' && line[i + 1] === '{';
    if (marker || lex.isInlineStart(line, i)) {
      if (!inline) {
        start = i;
        inline = parse.prepareInlineText(prose.slice(i));
      }
      // Keep a diagnostic's literal marker whole. Other markers leave
      // ordinary punctuation active, including the table's brace groups.
      const close = marker
        ? inline.scanProtectedMarker(i - start)
        : inline.scanInlineGroup(i - start);
      if (close !== -1) {
        const end = start + close;
        spans?.push({start: i, end});
        protectedCharacters.fill(1, i, end);
        i = end - 1;
        emptyCell = false;
        continue;
      }
      if (!marker)
        return failure('Unclosed inline construct in table row', i + 1);
    }
    // Include combining marks and complete astral characters on either side.
    // Inside single quotes a contraction continues the word, while the quote
    // at the end of that word may close the quotation.
    const followsWord =
      char === "'" && wordBefore.test(line.slice(Math.max(0, i - 2), i));
    if (quote !== null) {
      if (
        char === quote &&
        !(followsWord && wordAfter.test(line.slice(i + 1, i + 3)))
      )
        quote = null;
      continue;
    }
    if (i === head?.open) {
      protectedCharacters.fill(1, i, head.end);
      i = head.end - 1;
      emptyCell = false;
      continue;
    }
    if (
      (char === '"' || (char === "'" && !followsWord)) &&
      (groups.length > 0 || emptyCell)
    ) {
      quote = char;
      quoteStart = i;
      protectedCharacters[i] = 1;
    } else if (Object.hasOwn(closers, char)) {
      groups.push({character: char, close: closers[char], index: i});
      protectedCharacters[i] = 1;
    } else if (closing.has(char) && groups.length > 0) {
      const group = groups[groups.length - 1];
      if (char !== group.close)
        return failure(
          `Mismatched ${char} in table row; expected ${group.close}`,
          i,
        );
      groups.pop();
    } else if (groups.length === 0 && delimiters.has(char)) {
      lastDelimiter = i;
      emptyCell = true;
      head = headAt(line, i + 1, delimiters);
      continue;
    }
    if (!/\s/.test(char)) emptyCell = false;
  }
  if (quote !== null)
    return failure(`Unclosed ${quote} quote in table row`, quoteStart);
  if (groups.length > 0) {
    const group = groups[groups.length - 1];
    return failure(
      `Unclosed ${group.character} group in table row`,
      group.index,
    );
  }
  return {protectedCharacters};
}

// A possible separator has only attribute groups and structural punctuation.
// Its complete grammar decides whether to use this view. A rejected candidate
// leaves no private fields in the data row.
function separatorContext(line) {
  const protectedCharacters = new Uint8Array(line.length);
  let open = line.indexOf('(');
  while (open !== -1) {
    const end = lex.scanExpressionGroup(line, open);
    if (end === -1) break;
    protectedCharacters.fill(1, open, end);
    open = line.indexOf('(', end);
  }
  return {protectedCharacters};
}

module.exports = {rowContext, separatorContext};
