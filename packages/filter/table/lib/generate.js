// This module emits a *Pugneum source string*, not HTML. The table filter is
// `exports.type = 'pugneum'`, so the filterer re-lexes/re-parses this output
// (packages/filterer/index.js applyFilterResult case 'pugneum'). Consequences a
// maintainer must respect:
//   - Indentation is significant: exactly 2 spaces per nesting level (the lexer
//     infers block structure from it).
//   - A tag's trailing text (`tag <text>`) becomes a text node the lexer/parser
//     reprocesses, so inline shorthands (`*(...)`, `@(...)`, ...) stay active in
//     cell text by design. A literal `#{` would be read as a mixin interpolation
//     (VARIABLE_OUTSIDE_MIXIN), so the lexer-owned generated-source helper
//     neutralizes it before this source is returned.
//   - `(...)` after a tag is parsed by the lexer's attribute grammar, so any
//     attribute string this module emits (formatAttrs) must be valid Pugneum
//     source that survives re-lexing — escape backslashes and quotes, and keep
//     keys to lexable attribute-name characters.
//   - A VERBATIM attribute group taken straight from the table body (a tagged
//     cell head `td(...)`, a caption/section/tr/separator attr group) is NOT
//     cell text and is NOT escaped — it is handed to the lexer's attribute
//     grammar as-is. A live `#{...}` there is variable interpolation outside a
//     mixin, which crashes the re-lex (PUGNEUM:CALL_STACK_UNDERFLOW). Cell TEXT
//     neutralizes `#{` through lex.escapeInlineInterpolations, but neutralizing
//     inside an attribute value was rejected; instead we detect it up front and
//     raise a clean, coded INTERPOLATION_IN_TABLE_HEAD error.

const classifyCell = require('./parse').classifyCell;
const error = require('pugneum-error');
const lex = require('pugneum-lexer');
const filterAttributeSources = Symbol.for('pugneum.filterAttributeSources');

// A verbatim attribute group (or tagged-cell head) is emitted as-is for the
// re-lex. A live `#{...}` in it cannot be neutralized without rewriting the
// author's attribute value (the rejected option), and reaching the renderer
// crashes with PUGNEUM:CALL_STACK_UNDERFLOW pointing at synthetic source the
// author never wrote. Detect it here and throw a clean, located, coded error
// naming the offending construct instead. `what` describes the construct (e.g.
// "table cell head") and `source` is the verbatim string for the message.
function assertNoInterpolation(source, what, location) {
  if (lex.hasLiveInterpolation(source)) {
    throw error(
      'INTERPOLATION_IN_TABLE_HEAD',
      'live interpolation #{...} is not allowed in a ' +
        what +
        " (it is re-lexed verbatim and would crash); escape it as '\\#{' or " +
        'remove it: ' +
        source,
      location,
    );
  }
}

// Escape a value for a Pugneum double-quoted attribute string so it survives
// the type:'pugneum' re-lex. Backslash MUST be escaped before the quote, else a
// trailing `\` would escape the closing quote and break string termination
// (PUGNEUM:NO_END_BRACKET). Must stay in sync with the lexer's quoted-attribute
// unescaping (packages/lexer/index.js scanChar).
function escapeAttrValue(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Choose a source spelling for every representable HTML attribute name.
function generatedAttributeName(name) {
  if (!lex.isValidAttributeName(name)) return null;
  if (lex.isUnquotedAttributeName(name)) return name;
  // Quoted names retain their literal bytes. An odd terminal backslash would
  // escape the closing quote, so it cannot represent the requested name.
  return name.match(/\\*$/)[0].length % 2 === 0 ? '"' + name + '"' : null;
}

// Scan the raw contents of one Pugneum (...) attribute group. Quoted values and
// escaped whitespace stay within one attribute. Unquoted values end at the
// next unescaped ASCII whitespace, including when they contain parentheses.
// Offsets point into the original source for style merging without rewriting
// unrelated author bytes.
function scanRawAttributes(source) {
  const attributes = [];
  let i = 0;

  while (i < source.length) {
    while (/\s/.test(source[i])) i++;
    if (i >= source.length) break;

    const start = i;
    let name;
    if (source[i] === '"' || source[i] === "'") {
      const quote = source[i++];
      const nameStart = i;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < source.length) i += 2;
        else i++;
      }
      name = source.slice(nameStart, i);
      if (source[i] === quote) i++;
    } else {
      const nameStart = i;
      while (i < source.length && !/\s|=/.test(source[i])) i++;
      name = source.slice(nameStart, i);
    }

    const nameEnd = i;
    while (/\s/.test(source[i])) i++;
    let hasValue = false;
    let valueStart = i;
    let valueEnd = i;
    if (source[i] === '=') {
      hasValue = true;
      i++;
      while (/\s/.test(source[i])) i++;

      if (source[i] === '"' || source[i] === "'") {
        const quote = source[i++];
        valueStart = i;
        while (i < source.length && source[i] !== quote) {
          if (source[i] === '\\' && i + 1 < source.length) i += 2;
          else i++;
        }
        valueEnd = i;
        if (source[i] === quote) i++;
      } else {
        valueStart = i;
        while (i < source.length) {
          const char = source[i];
          if (
            char === '\\' &&
            i + 1 < source.length &&
            (source[i + 1] === '\\' || /[ \t\r\n]/.test(source[i + 1]))
          ) {
            i += 2;
            continue;
          }
          if (/[ \t\r\n]/.test(char)) break;
          i++;
        }
        valueEnd = i;
      }
    }

    attributes.push({
      name,
      start,
      end: hasValue ? i : nameEnd,
      hasValue,
      valueStart,
      valueEnd,
    });
  }

  return attributes;
}

// Render a col element line given {align, attrs} and an indent string.
function renderCol(seg, indent) {
  const alignStyle = seg.align ? 'text-align:' + seg.align : '';
  const attrs = seg.attrs || '';
  // The separator's (attrs) are emitted verbatim into a col(...) group; a live
  // `#{` would crash the re-lex.
  assertNoInterpolation(
    attrs,
    'separator column attribute group',
    seg.location,
  );
  // Alignment is emitted as style="text-align:...". If the user's col attrs
  // also carry a `style`, merging into two `style="..."` tokens would make the
  // re-lex throw PUGNEUM:DUPLICATE_ATTRIBUTE, so fold the alignment declaration
  // into the user's style value instead of emitting a second attribute.
  if (alignStyle) {
    const merged = mergeAlignmentIntoStyle(
      attrs,
      alignStyle,
      seg.location,
      'table separator',
    );
    if (merged !== null) {
      // Alignment was folded into an existing style="..."; emit attrs alone.
      return indent + 'col(' + merged + ')';
    }
  }
  const parts = [];
  if (alignStyle) {
    parts.push('style="' + alignStyle + '"');
  }
  if (attrs) {
    parts.push(attrs);
  }
  if (parts.length === 0) {
    return indent + 'col';
  }
  return indent + 'col(' + parts.join(' ') + ')';
}

// If `attrs` contains a semantic style attribute in any supported spelling,
// prepend `alignStyle;` to its value while preserving all unrelated raw bytes.
// Returns null when there is no style attribute (the caller emits a separate
// style token). A boolean style is replaced by the alignment declaration rather
// than duplicated; duplicate style attributes remain an explicit error.
function mergeAlignmentIntoStyle(
  attrs,
  alignStyle,
  location,
  what,
  attributes = scanRawAttributes(attrs),
) {
  const styles = attributes.filter(
    (attr) => attr.name.toLowerCase() === 'style',
  );
  if (styles.length === 0) return null;
  if (styles.length > 1) {
    throw error(
      'DUPLICATE_TABLE_ATTRIBUTE',
      'duplicate style attribute in ' + what,
      location,
    );
  }

  const style = styles[0];
  if (!style.hasValue) {
    return (
      attrs.slice(0, style.start) +
      'style="' +
      alignStyle +
      '"' +
      attrs.slice(style.end)
    );
  }

  const separator = style.valueStart === style.valueEnd ? '' : ';';
  return (
    attrs.slice(0, style.valueStart) +
    alignStyle +
    separator +
    attrs.slice(style.valueStart)
  );
}

function addAlignmentToCellHead(head, align, location) {
  if (!align) return head;

  const tag = head.slice(0, 2);
  const attrs = head.length === 2 ? '' : head.slice(3, -1);
  const alignStyle = 'text-align:' + align;
  const attributes = scanRawAttributes(attrs);
  const merged = mergeAlignmentIntoStyle(
    attrs,
    alignStyle,
    location,
    'table cell head',
    attributes,
  );
  if (merged !== null) return tag + '(' + merged + ')';

  // An unquoted value can end at the closing parenthesis. Preserve that
  // value when the inserted style makes a space its new terminator.
  let separator = attrs ? ' ' : '';
  const last = attributes.at(-1);
  if (last?.hasValue && last.valueEnd === attrs.length) {
    if (last.valueStart === last.valueEnd) separator = '"" ';
    else {
      let end = attrs.length;
      while (attrs[end - 1] === '\\') end--;
      if ((attrs.length - end) % 2) separator = '\\ ';
    }
  }
  return tag + '(' + attrs + separator + 'style="' + alignStyle + '")';
}

// HTML table placement uses parsed non-negative integers, with defaults and
// caps, rather than the stricter syntax required of conforming authored values.
// https://html.spec.whatwg.org/multipage/tables.html#processing-model-1
function spanValue(source, attributes, name, maximum, allowZero) {
  const attribute = attributes.find((attr) => attr.name.toLowerCase() === name);
  if (!attribute || !attribute.hasValue) return 1;
  let value = source.slice(attribute.valueStart, attribute.valueEnd);
  const quote = source[attribute.valueStart - 1];
  if (quote === '"' || quote === "'") {
    value = value.replace(/\\([\\'"nt])/g, (_, char) =>
      char === 'n' ? '\n' : char === 't' ? '\t' : char,
    );
  } else {
    value = value.replace(/\\([\\ \t\n\r])/g, '$1');
  }
  const integer = /^[ \t\n\r\f]*([+-]?[0-9]+)/.exec(value);
  if (!integer) return 1;
  const span = Number(integer[1]);
  if (span < 0 || (span === 0 && !allowZero)) return 1;
  return Math.min(maximum, span);
}

function cellSpans(head) {
  const source =
    head === undefined || head.length === 2 ? '' : head.slice(3, -1);
  const attributes = scanRawAttributes(source);
  return {
    columns: spanValue(source, attributes, 'colspan', 1000, false),
    rows: spanValue(source, attributes, 'rowspan', 65534, true),
  };
}

function hasRawAttribute(attrs, name) {
  const expected = name.toLowerCase();
  return scanRawAttributes(attrs).some(
    (attr) => attr.name.toLowerCase() === expected,
  );
}

// Add scope="col" to a verbatim `th` head for a thead cell, honoring the
// documented contract that header cells in a thead are scoped automatically.
// `td` heads are left untouched. If the author already set a `scope`, the head
// is returned unchanged — appending a second `scope` would make the re-lex throw
// PUGNEUM:DUPLICATE_ATTRIBUTE. Otherwise scope is the first attribute so it
// merges cleanly into an existing group or opens a new one.
function addScopeColToThHead(head) {
  if (head.slice(0, 2) !== 'th') return head;
  // The head is `th` optionally followed by a balanced `(attrs)` group (no
  // trailing text — classifyCell split that off). A 3rd char other than `(`
  // would mean this is not a plain `th` head (e.g. a longer tag the lexer would
  // reject anyway); leave it untouched.
  if (head.length === 2) return 'th(scope="col")';
  if (head[2] !== '(') return head;
  const inner = head.slice(3, -1); // contents between the outer parens
  if (hasRawAttribute(inner, 'scope')) return head;
  return 'th(scope="col"' + (inner ? ' ' + inner : '') + ')';
}

// Format filter attributes (excluding filename) as a Pugneum attribute string.
// Returns '' if no relevant attrs, or '(key="value" ...)' otherwise.
function formatAttrs(attrs, location) {
  const pairs = [];
  const seenNames = new Set();
  Object.keys(attrs).forEach(function (key) {
    if (key === 'filename') return;
    // A key that is not a single lexable attribute-name token (e.g. one
    // containing `)` or whitespace, reachable via programmatic filterOptions)
    // would break out of the attribute group and inject Pugneum. Reject it
    // rather than emit un-lexable source.
    const name = generatedAttributeName(key);
    if (name === null) {
      throw error(
        'INVALID_TABLE_ATTRIBUTE_NAME',
        'invalid table filter attribute name: ' + JSON.stringify(key),
        location,
      );
    }
    const htmlName = key.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    if (htmlName !== 'class' && seenNames.has(htmlName)) {
      throw error(
        'DUPLICATE_TABLE_ATTRIBUTE',
        'duplicate table filter attribute: ' + key,
        location,
      );
    }
    seenNames.add(htmlName);
    const val = attrs[key];
    if (val === true) {
      pairs.push(name);
    } else {
      const value = String(val);
      const provenance = attrs[filterAttributeSources]?.[key];
      const source =
        provenance && provenance.value === val ? provenance.source : value;
      // Validate interpolation before quoting can alter escape parity.
      assertNoInterpolation(
        source,
        'filter attribute value for ' + key,
        location,
      );
      // Quoting doubles ordinary backslashes, but interpolation escapes must
      // keep their authored parity and count through the second lexer pass.
      const runs = Array.from(
        source.matchAll(/(\\*)#\{/g),
        (match) => match[1],
      );
      let marker = 0;
      const escaped = escapeAttrValue(value).replace(
        /\\*#\{/g,
        () => runs[marker++] + '#{',
      );
      pairs.push(name + '="' + escaped + '"');
    }
  });
  if (pairs.length === 0) return '';
  return '(' + pairs.join(' ') + ')';
}

// Build one cell source line regardless of whether its head was authored
// explicitly or supplied by the section. Alignment and header scope therefore
// have one ordering and duplicate-attribute policy for both forms. Cell text
// uses the lexer-owned literal-interpolation contract; inline shorthands stay
// active, while every live `#{` survives the generated-source re-lex literally.
function renderCell(classified, sectionTag, align, location) {
  const isVerbatim = classified.verbatim !== undefined;
  let head = isVerbatim ? classified.verbatim : classified.tag;

  if (isVerbatim) {
    // Tagged-cell heads are handed back to the real lexer. Reject live
    // interpolation here; only the trailing text is cell-escaped.
    assertNoInterpolation(head, 'table cell head', location);
  }

  head = addAlignmentToCellHead(head, align, location);
  if (sectionTag === 'thead') head = addScopeColToThHead(head);

  const textPrefix = !isVerbatim && classified.text !== '' ? ' ' : '';
  return head + textPrefix + lex.escapeInlineInterpolations(classified.text);
}

// Append indented Pugneum lines for a section (thead, tbody, or tfoot) directly
// to the caller-owned accumulator, with the given default cell tag (th or td).
// rows is an array of {trAttrs, cells} objects.
// sectionAttrs is an optional attribute string like '(class="x")' or ''.
function renderSection(
  lines,
  sectionTag,
  rows,
  defaultCellTag,
  indent,
  sectionAttrs,
  sectionLocation,
  columnAlignments,
) {
  // The section's (attrs) marker group is emitted verbatim; a live `#{` crashes.
  assertNoInterpolation(
    sectionAttrs || '',
    sectionTag + ' marker attribute group',
    sectionLocation,
  );
  lines.push(indent + sectionTag + (sectionAttrs || ''));
  const occupiedUntil = [];
  rows.forEach(function (row, rowIndex) {
    let trLine = indent + '  tr';
    if (row.trAttrs !== null && row.trAttrs !== '') {
      // The tr(attrs) prefix group is emitted verbatim; a live `#{` crashes.
      assertNoInterpolation(
        row.trAttrs,
        'tr prefix attribute group',
        row.location,
      );
      trLine = indent + '  tr' + row.trAttrs;
    }
    lines.push(trLine);
    let columnIndex = 0;
    row.cells.forEach(function (cell) {
      const classified = classifyCell(cell, defaultCellTag);
      while (occupiedUntil[columnIndex] > rowIndex) columnIndex++;
      const align = columnAlignments[columnIndex] || '';
      const span = cellSpans(classified.verbatim);
      const endRow = span.rows === 0 ? Infinity : rowIndex + span.rows;
      for (
        let column = columnIndex;
        column < columnIndex + span.columns;
        column++
      ) {
        occupiedUntil[column] = Math.max(occupiedUntil[column] || 0, endRow);
      }
      columnIndex += span.columns;
      const source = renderCell(classified, sectionTag, align, row.location);
      lines.push(indent + '    ' + source);
    });
  });
}

// Generate a Pugneum source string from the parsed table structure and filter attrs.
// parsed is {caption, sections, colgroups, hasSeparatorOrMarker}.
// attrs is the raw filter attributes object.
function generate(parsed, attrs, invocationLocation) {
  const caption = parsed.caption;
  const sections = parsed.sections;
  const colgroups = parsed.colgroups;
  const hasSeparatorOrMarker = parsed.hasSeparatorOrMarker;

  const attrStr = formatAttrs(attrs, invocationLocation);
  const lines = [];
  lines.push('table' + attrStr);

  // Emit caption if present. The attrs group is emitted verbatim (a live `#{`
  // there crashes the re-lex); the text is re-lexed as inline content, so a
  // literal `#{` in the text is neutralized.
  if (caption !== null) {
    assertNoInterpolation(
      caption.attrStr,
      'caption attribute group',
      caption.location,
    );
    lines.push(
      '  caption' +
        caption.attrStr +
        ' ' +
        lex.escapeInlineInterpolations(caption.text),
    );
  }

  if (!hasSeparatorOrMarker) {
    // No separators or markers: all rows go in tbody with td.
    const allRows = sections.length > 0 ? sections[0].rows : [];
    renderSection(
      lines,
      'tbody',
      allRows,
      'td',
      '  ',
      '',
      allRows[0] && allRows[0].location,
      [],
    );
  } else {
    // Emit colgroups (from first dash-sep, if any).
    if (colgroups !== null) {
      colgroups.forEach(function (cg) {
        lines.push('  colgroup');
        cg.segs.forEach(function (seg) {
          lines.push(renderCol(seg, '    '));
        });
      });
    }

    const columnAlignments = [];
    if (colgroups !== null) {
      colgroups.forEach(function (colgroup) {
        colgroup.segs.forEach(function (segment) {
          const span = spanValue(
            segment.attrs,
            scanRawAttributes(segment.attrs),
            'span',
            1000,
            false,
          );
          for (let column = 0; column < span; column++)
            columnAlignments.push(segment.align);
        });
      });
    }

    // Emit each section.
    sections.forEach(function (section) {
      if (section.rows.length === 0) return;
      const defaultCellTag = section.tag === 'thead' ? 'th' : 'td';
      renderSection(
        lines,
        section.tag,
        section.rows,
        defaultCellTag,
        '  ',
        section.attrStr,
        section.location,
        columnAlignments,
      );
    });
  }

  return lines.join('\n');
}

module.exports = generate;
