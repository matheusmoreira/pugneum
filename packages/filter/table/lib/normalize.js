const classifySeparatorLine = require('./parse').classifySeparatorLine;
const {rowContext, separatorContext} = require('./row-context');
const scanExpressionGroup = require('pugneum-lexer').scanExpressionGroup;

const BOX_GLYPHS = new Set('│║─═├┤┼╠╣╬┌┐└┘┬┴╔╗╚╝╦╩');

const VERTICAL = {
  '│': '|',
  '║': '||',
};

const DOUBLE_VERTICAL = {
  '║': '||',
};

const SEPARATOR = {
  ...VERTICAL,
  '─': '-',
  '═': '=',
  '├': '|',
  '┤': '|',
  '┼': '|',
  '╠': '||',
  '╣': '||',
  '╬': '||',
};

const BOX_ROW_SEPARATOR = {...VERTICAL, '─': '-', '═': '='};
const ASCII_ROW_SEPARATOR = {...DOUBLE_VERTICAL, '─': '-', '═': '='};

// Top and bottom borders carry no table data. Keep the accepted forms exact so
// a decorative glyph embedded in ordinary text cannot make that text vanish.
const OUTER_BORDER =
  /^(?:┌─+(?:┬─+)*┐|└─+(?:┴─+)*┘|╔═+(?:╦═+)*╗|╚═+(?:╩═+)*╝)$/;

function unchanged(line) {
  return {
    text: line,
    offsets: Array.from({length: line.length + 1}, (_, i) => i),
  };
}

function rewriteGlyphs(line, replacements, context) {
  const delimiters = new Set('|');
  for (const [glyph, value] of Object.entries(replacements))
    if (value.includes('|')) delimiters.add(glyph);
  const {protectedCharacters} = context(line, delimiters);
  let text = '';
  const offsets = [];
  function append(value, origin) {
    text += value;
    for (let n = 0; n < value.length; n++) offsets.push(origin);
  }
  let i = 0;
  while (i < line.length) {
    if (protectedCharacters[i]) {
      append(line[i], i++);
      continue;
    }
    if (line[i] === '\\') {
      const start = i;
      while (line[i] === '\\') i++;
      const count = i - start;
      const escaped = BOX_GLYPHS.has(line[i]) && count % 2 === 1;
      for (let n = 0; n < count - (escaped ? 1 : 0); n++)
        append('\\', start + n);
      if (escaped) append(line[i], i++);
      continue;
    }
    append(replacements[line[i]] || line[i], i);
    i++;
  }
  offsets.push(line.length);
  return {text, offsets};
}

function isCaption(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('caption')) return false;
  const after = trimmed.slice(7);
  const end = after[0] === '(' ? scanExpressionGroup(after, 0) : 0;
  return end >= 0 && /^\s/.test(after.slice(end));
}

function isBoxRow(trimmed) {
  return (
    trimmed.length >= 2 &&
    (trimmed[0] === '│' || trimmed[0] === '║') &&
    (trimmed[trimmed.length - 1] === '│' || trimmed[trimmed.length - 1] === '║')
  );
}

function isBoxSeparatorBorder(trimmed) {
  return (
    trimmed.length >= 2 &&
    (trimmed[0] === '├' || trimmed[0] === '╠') &&
    (trimmed[trimmed.length - 1] === '┤' || trimmed[trimmed.length - 1] === '╣')
  );
}

function normalizeLine(line) {
  const trimmed = line.trim();
  if (OUTER_BORDER.test(trimmed)) return {text: '', offsets: [0]};

  if (isBoxSeparatorBorder(trimmed)) {
    const candidate = rewriteGlyphs(line, SEPARATOR, separatorContext);
    if (classifySeparatorLine(candidate.text)) return candidate;
    return unchanged(line);
  }

  const boxRow = isBoxRow(trimmed);
  if (!boxRow && !line.includes('|')) return unchanged(line);

  // Horizontal glyphs are structural only when the complete row is a valid
  // separator. In data rows they remain ordinary payload. A single-line
  // vertical is structural only for a box-framed row; the double vertical keeps
  // its historical colgroup-boundary role in mixed ASCII/box rows.
  const rowReplacements = boxRow ? VERTICAL : DOUBLE_VERTICAL;
  const separatorCandidate = rewriteGlyphs(
    line,
    boxRow ? BOX_ROW_SEPARATOR : ASCII_ROW_SEPARATOR,
    separatorContext,
  );
  if (classifySeparatorLine(separatorCandidate.text)) return separatorCandidate;

  return rewriteGlyphs(line, rowReplacements, rowContext);
}

module.exports = function normalize(text) {
  let first = true;
  return text.split(/\r\n?|\n/).map((line) => {
    const record =
      first && isCaption(line) ? unchanged(line) : normalizeLine(line);
    if (record.text.trim()) first = false;
    return record;
  });
};
