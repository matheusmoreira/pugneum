'use strict';

const error = require('pugneum-error');

const borders = /^(?:┌─+(?:┬─+)*┐|└─+(?:┴─+)*┘|╔═+(?:╦═+)*╗|╚═+(?:╩═+)*╝)$/;
const order = {thead: 0, tbody: 1, tfoot: 2};

function trimSpaces(value) {
  let start = 0;
  let end = value.length;
  while (value[start] === ' ') start++;
  while (end > start && value[end - 1] === ' ') end--;
  return value.slice(start, end);
}

// Only table delimiters have special meaning here. Cell prose has no grammar.
function splitRow(line, location) {
  const box = /^[│║].*[│║]$/s.test(line);
  if (/^├[─┼]+┤$/.test(line)) line = line.replace(/[├┼┤]/g, '|');
  if (/^╠[═╬]+╣$/.test(line)) line = line.replace(/[╠╬╣]/g, '|');
  const cells = [];
  const groups = new Set();
  let cell = '',
    separated = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && ['|', '\\', '│', '║'].includes(line[i + 1])) {
      cell += line[++i];
    } else if (c === '|' || (box && (c === '│' || c === '║'))) {
      if (separated || cell) cells.push(trimSpaces(cell));
      cell = '';
      separated = true;
      const double = c === '|' && line[i + 1] === '|';
      if (double && line[i + 2] === '|')
        throw error(
          'INVALID_TABLE_DELIMITER_CONTEXT',
          'Use | or || between cells',
          {...location, column: location.column + i},
        );
      if ((double || c === '║') && cells.length) groups.add(cells.length);
      if (double) i++;
    } else cell += c;
  }
  if (cell) cells.push(trimSpaces(cell));
  if (!separated || !cells.length)
    throw error(
      'INVALID_TABLE_LINE',
      'Expected a pipe-delimited table row',
      location,
    );
  return {cells, groups};
}

function column(cell, group) {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  const align = left ? (right ? 'center' : 'left') : right ? 'right' : '';
  return {align, group};
}

module.exports = function parseTable(text, body, invocation) {
  let caption, columns, pending, location;
  const sections = [];
  let rows = [];

  function finish(defaultTag) {
    if (pending && !rows.length)
      throw error(
        'EMPTY_TABLE_SECTION',
        pending.tag + ' has no rows',
        pending.location,
      );
    if (!rows.length) return;
    const tag = pending?.tag ?? defaultTag;
    const last = sections.at(-1)?.tag;
    if (order[tag] < order[last])
      throw error(
        'INVALID_TABLE_SECTION_ORDER',
        tag + ' cannot follow ' + last,
        pending?.location || location,
      );
    if (tag === last && tag !== 'tbody')
      throw error(
        'DUPLICATE_TABLE_SECTION',
        'Duplicate ' + tag,
        pending?.location || location,
      );
    sections.push({tag, rows});
    pending = undefined;
    rows = [];
  }

  for (const [index, raw] of text.split(/\r\n?|\n/).entries()) {
    const line = trimSpaces(raw);
    if (!line || borders.test(line)) continue;
    const first = !location;
    location = {
      ...body,
      line: (body.line ?? 1) + index,
      column: (body.column ?? 1) + raw.indexOf(line),
    };
    if (first && line.startsWith('caption ')) {
      const title = trimSpaces(line.slice(8));
      if (!title.startsWith('|')) {
        caption = title.replace(/\\([|\\│║])/g, '$1');
        continue;
      }
    }
    if (Object.hasOwn(order, line)) {
      finish('tbody');
      pending = {tag: line, location};
      continue;
    }
    const {cells, groups} = splitRow(line, location);
    if (cells.every((c) => /^:?(?:-{3,}|─{3,}):?$/.test(c))) {
      if (pending?.tag === 'tfoot' || sections.at(-1)?.tag === 'tfoot')
        throw error(
          'INVALID_TABLE_SECTION_ORDER',
          'Separator after table footer',
          location,
        );
      finish(columns ? 'tbody' : 'thead');
      columns ??= cells.map((c, i) => column(c, groups.has(i)));
    } else if (cells.every((c) => /^(?:={3,}|═{3,})$/.test(c))) {
      finish('tbody');
      if (sections.at(-1)?.tag === 'tfoot')
        throw error('DUPLICATE_TABLE_SECTION', 'Duplicate tfoot', location);
      pending = {tag: 'tfoot', location};
    } else {
      if (cells.every((c) => /^:?(?:-{3,}|─{3,}|={3,}|═{3,}):?$/.test(c)))
        throw error(
          'MIXED_TABLE_SEPARATOR',
          'Cannot mix header and footer separators',
          location,
        );
      rows.push(cells);
    }
  }
  if (!location)
    throw error('EMPTY_TABLE', 'empty table body', invocation || body);
  finish('tbody');
  if (!sections.length)
    throw error('TABLE_WITHOUT_ROWS', 'no data rows found', location);
  return {caption, columns, sections};
};
