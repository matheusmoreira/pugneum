const scanParenGroup = require('pugneum-lexer').scanExpressionGroup;

// Decide whether `cell` is an explicit tagged cell (th/td emitted verbatim so
// the real lexer parses its attrs). A tagged cell is `th`/`td`, then an optional
// BALANCED (attrs) group, then either end-of-string or whitespace (the cell
// text). Returning -1 for an unbalanced `(` is the key safety property:
// `th(scope value` (no closing paren) must NOT be passed verbatim — re-lexing it
// would throw NO_END_BRACKET; it is treated as plain data instead.
// Returns the matched head length, or -1 if the cell is not a tagged cell.
// Before row splitting, optional delimiters also mark the end of the cell.
// (Tag `.class`/`#id` shorthands are intentionally NOT recognized here — a cell
// like `td.5` is data, not a tag with an invalid class; see README. Use an
// explicit `(attrs)` group for tagged cells.)
module.exports = function taggedCellHeadLength(cell, delimiters) {
  if (cell[0] !== 't' || (cell[1] !== 'h' && cell[1] !== 'd')) return -1;
  let i = 2;
  // Optional balanced attribute group.
  if (cell[i] === '(') {
    const close = scanParenGroup(cell, i);
    if (close === -1) return -1; // unbalanced: treat as data, never verbatim
    i = close;
  }
  // Must be followed by end-of-string or whitespace.
  if (i === cell.length) return i;
  if (/\s/.test(cell[i]) || delimiters?.has(cell[i])) return i;
  return -1;
};
