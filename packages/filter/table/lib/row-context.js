const lex = require('pugneum-lexer');

const closers = {'(': ')', '[': ']', '{': '}'};
const closing = new Set(Object.values(closers));
const inlineStart = /^(?:[!@*_~&^%,?`#]\(|[@!^]\[)/;

// Mark payload characters before splitting or normalizing a row. Inline
// constructs own their grammar; ordinary balanced groups and whole-cell quotes
// retain the table's grouping rules. Offsets always refer to the input string.
module.exports = function rowContext(line, delimiters = new Set('|')) {
  const protectedCharacters = new Uint8Array(line.length);
  const groups = [];
  let quote = null;
  let quoteStart;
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
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (
      groups.length === 0 &&
      char === '(' &&
      /^(?:tr|td|th|caption|thead|tbody|tfoot|:?(?:-+|─+):?)$/.test(
        line.slice(cellStart, i).trim(),
      )
    ) {
      const end = lex.scanExpressionGroup(line, i);
      if (end === -1)
        return failure('Unclosed attribute group in table row', i);
      protectedCharacters.fill(1, i, end);
      i = end - 1;
      emptyCell = false;
      continue;
    }
    if (inlineStart.test(line.slice(i, i + 2))) {
      const end = lex.scanInlineGroup(line, i);
      if (end === -1)
        return failure('Unclosed inline construct in table row', i + 1);
      protectedCharacters.fill(1, i, end);
      i = end - 1;
      emptyCell = false;
      continue;
    }
    if ((char === '"' || char === "'") && (groups.length > 0 || emptyCell)) {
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
