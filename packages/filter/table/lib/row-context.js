const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const taggedCellHeadLength = require('./tagged-cell');

const closers = {'(': ')', '[': ']', '{': '}'};
const closing = new Set(Object.values(closers));
const wordBefore = /(?<=[\p{L}\p{M}\p{N}_])$/u;
const wordAfter = /^[\p{L}\p{M}\p{N}_]/u;

// Mark payload characters before splitting or normalizing a row. Inline
// constructs own their grammar; ordinary balanced groups and whole-cell quotes
// retain the table's grouping rules. Offsets always refer to the input string.
module.exports = function rowContext(line, delimiters = new Set('|')) {
  const protectedCharacters = new Uint8Array(line.length);
  const groups = [];
  let quote = null;
  let quoteStart;
  let inline;
  let emptyCell = true;
  let cellStart = 0;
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
      inline ??= parse.prepareInlineText(line);
      const end = inline.scanInlineGroup(i);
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
    if (groups.length === 0 && char === '(') {
      // Attribute groups must be adjacent to a real head, in a position where
      // the row parser accepts that head. Whitespace after td/th begins prose.
      const prefix = line.slice(cellStart, i).trimStart();
      let end = -1;
      if (prefix === 'td' || prefix === 'th') {
        const length = taggedCellHeadLength(line.slice(i - 2), delimiters);
        if (length > 2) end = i - 2 + length;
      } else if (/^:?(?:-+|─+)$/.test(prefix)) {
        end = lex.scanExpressionGroup(line, i);
      } else if (
        cellStart === 0 &&
        ['tr', 'thead', 'tbody', 'tfoot'].includes(prefix)
      ) {
        end = lex.scanExpressionGroup(line, i);
        const rest = end < 0 ? line : line.slice(end).trim();
        if (prefix === 'tr' ? !delimiters.has(rest[0]) : rest !== '') end = -1;
      }
      if (end >= 0) {
        protectedCharacters.fill(1, i, end);
        i = end - 1;
        emptyCell = false;
        continue;
      }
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
      cellStart = i + 1;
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
};
