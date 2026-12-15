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

// Keep the original offsets while testing which fields really are heads.
// If a group crosses a candidate without using any punctuation from it,
// that candidate is part of the prose. Read it again in its actual role.
function inlineGroups(line, start, delimiters) {
  const fields = [];
  const pieces = [];
  let copied = start;
  for (let i = start; i < line.length; i++) {
    if (line[i] === '\\') {
      i++;
      continue;
    }
    if (!delimiters.has(line[i])) continue;
    const field = headAt(line, i + 1, delimiters);
    if (!field) continue;
    fields.push({boundary: i, ...field});
    pieces.push(
      line.slice(copied, field.open),
      ' '.repeat(field.end - field.open),
    );
    copied = field.end;
    i = copied - 1;
  }
  pieces.push(line.slice(copied));
  const prose = parse.prepareInlineText(pieces.join(''));
  let first = 0;
  return function groupEnd(at) {
    while (first < fields.length && fields[first].end <= at) first++;
    const close = prose.scanInlineGroup(at - start);
    const end = close === -1 ? -1 : start + close;
    if (first === fields.length || (end !== -1 && end <= fields[first].open))
      return end;
    for (let next = first + 1; ; next++) {
      if (next < fields.length && fields[next].open < end) continue;
      const limit = fields[next]?.boundary ?? line.length;
      const group = parse.prepareInlineText(line.slice(at, limit));
      const length = group.scanInlineGroup(0);
      if (length !== -1) return at + length;
      // An unclosed group includes this pipe too.
      if (limit === line.length) return -1;
    }
  };
}

// Mark payload characters before splitting or normalizing a row. Inline
// constructs own their grammar; ordinary balanced groups and whole-cell quotes
// retain the table's grouping rules. Offsets always refer to the input string.
function rowContext(line, delimiters = new Set('|')) {
  const protectedCharacters = new Uint8Array(line.length);
  const groups = [];
  let quote = null;
  let quoteStart;
  let groupEnd;
  let emptyCell = true;
  let head = headAt(line, 0, delimiters);
  function failure(message, index) {
    protectedCharacters.fill(1, index);
    return {protectedCharacters, failure: {message, index}};
  }
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const protectedHere = quote !== null || groups.length > 0;
    if (protectedHere) protectedCharacters[i] = 1;
    if (char === '\\') {
      if (protectedHere && i + 1 < line.length) protectedCharacters[i + 1] = 1;
      i++;
      emptyCell = false;
      continue;
    }
    // A whole-cell quote preserves text, including active inline constructs.
    // A child's quotes must not close the containing cell quotation.
    if (lex.isInlineStart(line, i)) {
      groupEnd ??= inlineGroups(line, i, delimiters);
      const end = groupEnd(i);
      if (end === -1)
        return failure('Unclosed inline construct in table row', i + 1);
      protectedCharacters.fill(1, i, end);
      i = end - 1;
      emptyCell = false;
      continue;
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
