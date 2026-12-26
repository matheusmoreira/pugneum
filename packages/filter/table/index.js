'use strict';

const error = require('pugneum-error');
const escape = require('pugneum-filterer/escape-text');
const parseTable = require('./lib/parse');

exports.type = 'html';

function tableAttributes(attrs, location) {
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs))
    throw error(
      'INVALID_TABLE_ATTRIBUTES',
      'table attributes must be an object',
      location,
    );
  const names = new Set();
  let out = '';
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'filename' || value == null || value === false) continue;
    if (
      !/^[^\s"'<>/=\x00-\x1f]+$/u.test(key) ||
      !['string', 'number', 'boolean'].includes(typeof value)
    )
      throw error(
        'INVALID_TABLE_ATTRIBUTES',
        'Invalid table attribute ' + key,
        location,
      );
    const name = key.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    if (names.has(name))
      throw error(
        'INVALID_TABLE_ATTRIBUTES',
        'Duplicate table attribute ' + key,
        location,
      );
    names.add(name);
    out += ' ' + key;
    if (value !== true) out += '="' + escape(String(value)) + '"';
  }
  return out;
}

function style(align) {
  return align ? ' style="text-align:' + align + '"' : '';
}

exports.filter = function table(text, attrs = {}, context) {
  const invocation = context?.invocation;
  if (typeof text !== 'string')
    throw error(
      'INVALID_TABLE_INPUT',
      'table body must be a string',
      invocation,
    );
  const body = context?.body || {
    filename: attrs?.filename,
    line: 1,
    column: 1,
    source: text,
  };
  const attributes = tableAttributes(attrs, invocation || body);
  const {caption, columns, sections} = parseTable(text, body, invocation);
  const html = ['<table' + attributes + '>'];
  if (caption) html.push('<caption>', escape(caption), '</caption>');
  if (columns) {
    html.push('<colgroup>');
    for (const {align, group} of columns) {
      if (group) html.push('</colgroup><colgroup>');
      html.push('<col' + style(align) + '>');
    }
    html.push('</colgroup>');
  }
  for (const {tag, rows} of sections) {
    const header = tag === 'thead';
    html.push('<' + tag + '>');
    for (const row of rows) {
      html.push('<tr>');
      for (const [i, cell] of row.entries()) {
        html.push(
          header ? '<th scope="col"' : '<td',
          style(columns?.[i]?.align),
          '>',
          escape(cell),
          header ? '</th>' : '</td>',
        );
      }
      html.push('</tr>');
    }
    html.push('</' + tag + '>');
  }
  html.push('</table>');
  return html.join('');
};
