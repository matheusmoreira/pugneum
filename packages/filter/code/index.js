'use strict';

const error = require('pugneum-error');
const escapeHtml = require('pugneum-filterer/escape-text');

exports.type = 'html';

const optionNames = new Set([
  'filename',
  'language',
  'engine',
  'lines',
  'region',
  'dedent',
  'title',
  'caption',
  'highlight',
]);
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_LINES = 100000;

function optionError(message, context) {
  return error('INVALID_CODE_OPTION', message, context && context.invocation);
}

function normalizeOptions(attributes, context) {
  if (attributes === undefined) attributes = {};
  if (
    attributes === null ||
    typeof attributes !== 'object' ||
    Array.isArray(attributes)
  ) {
    throw optionError('code attributes must be an object', context);
  }
  const options = Object.create(null);
  for (const name of Object.keys(attributes)) {
    if (!optionNames.has(name)) {
      throw optionError('unknown code option: ' + name, context);
    }
    const value = attributes[name];
    if (name === 'filename' && value === undefined) continue;
    if (name === 'dedent') {
      if (value === true || value === 'true') options.dedent = true;
      else if (value === false || value === 'false') options.dedent = false;
      else throw optionError('dedent must be true or false', context);
    } else {
      if (typeof value !== 'string') {
        throw optionError(name + ' must be a string', context);
      }
      options[name] = value;
    }
  }
  if (options.dedent === undefined) options.dedent = true;
  if (options.language !== undefined) {
    options.language = options.language.trim().toLowerCase();
    if (!/^[a-z0-9_+#.-]+$/.test(options.language)) {
      throw optionError('language must be a nonempty language name', context);
    }
  }
  if (options.engine !== undefined && options.language === undefined) {
    throw optionError('engine requires an explicit language', context);
  }
  if (options.engine === undefined) options.engine = 'prismjs';
  if (!['prismjs', 'highlight.js'].includes(options.engine)) {
    throw optionError('engine must be prismjs or highlight.js', context);
  }
  if (options.region !== undefined) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(options.region)) {
      throw optionError('region must be a nonempty region name', context);
    }
    if (options.lines !== undefined) {
      throw optionError('region and lines cannot be combined', context);
    }
  }
  return options;
}

function ranges(value, name, count, context) {
  if (value === undefined) return undefined;
  if (value.length > 4096) {
    throw optionError(name + ' exceeds 4096 characters', context);
  }
  const result = value.split(',').map((part) => {
    const match = /^\s*([1-9]\d*)(?:-([1-9]\d*))?\s*$/.exec(part);
    if (!match) {
      throw optionError(name + ' must contain line numbers or ranges', context);
    }
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (!Number.isSafeInteger(end) || start > end || end > count) {
      throw optionError(
        name + ' range is outside source lines 1-' + count,
        context,
      );
    }
    return [start, end];
  });
  result.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const range of result) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
    else merged.push(range);
  }
  return merged;
}

function contains(ranges, number) {
  let start = 0;
  let end = ranges.length - 1;
  while (start <= end) {
    const middle = (start + end) >>> 1;
    if (number < ranges[middle][0]) end = middle - 1;
    else if (number > ranges[middle][1]) start = middle + 1;
    else return true;
  }
  return false;
}

function sourceError(message, number, source, options, context) {
  const body = context && context.body;
  const location = body
    ? {...body, line: body.line + number - 1}
    : {filename: options.filename, source, line: number, column: 1};
  return error('INVALID_CODE_REGION', message, location);
}

function regionMarker(line) {
  const comment =
    /^\s*(?:\/\/-?\s*(.*?)|#\s*(.*?)|<!--\s*(.*?)\s*-->|\/\*\s*(.*?)\s*\*\/)\s*$/.exec(
      line,
    );
  if (!comment) return undefined;
  return /^(region|endregion)\s+([a-zA-Z0-9_.-]+)$/.exec(
    comment
      .slice(1)
      .find((part) => part !== undefined)
      .trim(),
  );
}

function selectRegion(rows, source, options, context) {
  const stack = [];
  const selected = [];
  let found = false;
  let inside = false;
  for (const row of rows) {
    const marker = regionMarker(row.text);
    if (!marker) {
      if (inside) selected.push(row);
      continue;
    }
    const [, kind, name] = marker;
    if (kind === 'region') {
      if (stack.length >= 256) {
        throw sourceError(
          'region nesting exceeds 256',
          row.number,
          source,
          options,
          context,
        );
      }
      if (name === options.region) {
        if (found) {
          throw sourceError(
            'ambiguous region: ' + name,
            row.number,
            source,
            options,
            context,
          );
        }
        found = inside = true;
      }
      stack.push({name, number: row.number});
    } else {
      const opening = stack.pop();
      if (!opening || opening.name !== name) {
        throw sourceError(
          'unmatched endregion: ' + name,
          row.number,
          source,
          options,
          context,
        );
      }
      if (name === options.region) inside = false;
    }
  }
  if (stack.length) {
    const opening = stack[stack.length - 1];
    throw sourceError(
      'unclosed region: ' + opening.name,
      opening.number,
      source,
      options,
      context,
    );
  }
  if (!found) {
    throw sourceError(
      'region not found: ' + options.region,
      1,
      source,
      options,
      context,
    );
  }
  return selected;
}

function dedent(rows) {
  let prefix;
  for (const row of rows) {
    if (!/\S/.test(row.text)) continue;
    const indent = /^[\t ]*/.exec(row.text)[0];
    if (prefix === undefined) prefix = indent;
    else {
      let length = 0;
      while (length < prefix.length && prefix[length] === indent[length])
        length++;
      prefix = prefix.slice(0, length);
    }
    if (prefix === '') return;
  }
  if (!prefix) return;
  for (const row of rows) {
    let length = 0;
    while (length < prefix.length && row.text[length] === prefix[length])
      length++;
    row.text = row.text.slice(length);
  }
}

function highlight(text, options, context) {
  if (options.language === undefined) return escapeHtml(text);
  const name = 'pugneum-filter-' + options.engine;
  try {
    require.resolve(name);
  } catch (failure) {
    if (failure.code !== 'MODULE_NOT_FOUND') throw failure;
    throw error(
      'CODE_HIGHLIGHTER_MISSING',
      'Install ' + name + ' to use engine=' + options.engine,
      context && context.invocation,
    );
  }
  return require(name).filter(text, {language: options.language}, context);
}

// Both supported adapters emit escaped text and nested span elements. Split
// their complete highlighted fragment, closing/reopening tokens at newlines so
// a multi-line comment or string stays correctly nested inside each code line.
function highlightedLines(fragment, rows, highlights) {
  const lines = [];
  const stack = [];
  let chunks = [];
  let offset = 0;
  for (const match of fragment.matchAll(/<span\b[^>]*>|<\/span>|\n/g)) {
    chunks.push(fragment.slice(offset, match.index));
    const token = match[0];
    if (token === '\n') {
      lines.push(chunks.join('') + '</span>'.repeat(stack.length));
      chunks = stack.slice();
    } else {
      if (token === '</span>') stack.pop();
      else stack.push(token);
      chunks.push(token);
    }
    offset = match.index + token.length;
  }
  chunks.push(fragment.slice(offset));
  if (lines.length < rows.length) lines.push(chunks.join(''));
  return rows
    .map((row, index) => {
      const className = contains(highlights, row.number)
        ? 'code-line is-highlighted'
        : 'code-line';
      return (
        '<span class="' +
        className +
        '" data-line="' +
        row.number +
        '">' +
        lines[index] +
        '</span>' +
        (row.newline ? '\n' : '')
      );
    })
    .join('');
}

exports.filter = function codeFilter(source, attributes, context) {
  const options = normalizeOptions(attributes, context);
  if (typeof source !== 'string')
    throw optionError('code input must be text', context);
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
    throw optionError('code input exceeds 4 MiB', context);
  }
  source = source.replace(/\r\n?/g, '\n');
  const textLines = source.split('\n');
  if (source.endsWith('\n')) textLines.pop();
  if (textLines.length > MAX_LINES)
    throw optionError('code input exceeds ' + MAX_LINES + ' lines', context);
  let rows = textLines.map((text, index) => ({
    text,
    number: index + 1,
    newline: index < textLines.length - 1 || source.endsWith('\n'),
  }));
  const selected = ranges(options.lines, 'lines', rows.length, context);
  const highlights = ranges(
    options.highlight,
    'highlight',
    rows.length,
    context,
  );
  if (selected) rows = rows.filter((row) => contains(selected, row.number));
  if (options.region !== undefined)
    rows = selectRegion(rows, source, options, context);
  if (options.dedent) dedent(rows);
  const text = rows.map((row) => row.text + (row.newline ? '\n' : '')).join('');
  let fragment = highlight(text, options, context);
  if (highlights) fragment = highlightedLines(fragment, rows, highlights);
  const languageClass =
    options.language === undefined ? '' : 'language-' + options.language;
  const preClass =
    languageClass && options.engine === 'prismjs'
      ? ' class="' + languageClass + '"'
      : '';
  const codeClass =
    (options.language !== undefined && options.engine === 'highlight.js'
      ? 'hljs '
      : '') + languageClass;
  let html =
    '<pre' +
    preClass +
    '><code' +
    (codeClass ? ' class="' + codeClass + '"' : '') +
    '>' +
    fragment +
    '</code></pre>';
  if (options.title !== undefined || options.caption !== undefined) {
    html =
      '<figure class="code-example">' +
      (options.title === undefined
        ? ''
        : '<div class="code-title">' + escapeHtml(options.title) + '</div>') +
      html +
      (options.caption === undefined
        ? ''
        : '<figcaption>' + escapeHtml(options.caption) + '</figcaption>') +
      '</figure>';
  }
  return html;
};
