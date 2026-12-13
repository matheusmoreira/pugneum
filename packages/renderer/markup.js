// HTML output context escaping.
//
// Pugneum templates are trusted source — the template author IS the HTML
// author. Text content passes through raw so authors can embed inline HTML.
// Escaping is applied only at syntactic boundaries where unescaped characters
// produce structurally invalid HTML.
//
// Attribute values: & and " must be escaped to prevent entity corruption
// and attribute breakout. < and > are legal in quoted attribute values
// per the HTML spec and are preserved so authors can store markup in
// data attributes.
//
// Comments: the HTML spec (§13.1.6) forbids the sequence -- inside
// comments, starting with > or ->, and ending with -. Consecutive
// hyphens are separated, and leading/trailing padding is applied.
//
// Static tag names are validated by the lexer, and direct/generated AST names
// are revalidated by the renderer. Attribute names are validated by the lexer.
//
// HTML voidness is namespace-sensitive and rejects substantive content. SVG
// elements are never void: selected childless shapes may use compact `/>`
// syntax while non-empty shapes retain their children and explicit end tags.
// A selfClosing flag on a non-void HTML node is normalized to an ordinary empty
// element with an end tag because HTML has no self-closing custom elements.
//
// Value contract: the renderer expects attribute values (attr.val) to be
// either a string or the boolean true (a valueless/boolean attribute), and
// mixin variable values to be a string or null (null = omit). These are the
// only shapes the lexer/parser produce. Any other value (false, a number,
// an object) is not part of the contract; it would be String()-coerced and
// emitted literally rather than treated as an omit/boolean.

function escapeAttrValue(str) {
  return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function sanitizeCommentContent(str) {
  let result = str.replace(/-{2,}/g, (m) => m.split('').join(' '));
  if (result.startsWith('>') || result.startsWith('->')) result = ' ' + result;
  if (result.endsWith('-')) result += ' ';
  return result;
}

function asciiLowerCase(value) {
  return value.replace(/[A-Z]/g, function (character) {
    return String.fromCharCode(character.charCodeAt(0) + 32);
  });
}

function nameSet(names) {
  return names.split(', ').reduce(function (set, element) {
    set[element] = true;
    return set;
  }, Object.create(null));
}

// HTML void elements render with a bare '>'.
const htmlVoid = nameSet(
  'area, base, br, col, embed, hr, img, input, link, meta, source, track, wbr',
);

// Empty forms of these common SVG elements retain the compact spelling used by
// Pugneum historically. This is only a serialization preference inside SVG;
// it never makes the element void or forbids children.
const compactSvg = nameSet(
  'circle, ellipse, line, path, polygon, polyline, rect, stop, ' +
    'animate, animatemotion, animatetransform, set',
);
const svgHtmlIntegrationPoint = nameSet('foreignobject, desc, title');

// The linker owns its syntax. Direct rendering supplies the values already
// observed by schema validation, including list entries and optional flags.
const property = (record, key) => record[key];

function isFootnoteSeparator(node, type, read = property) {
  return type === 'Text' && read(node, 'isFootnoteSeparator') === true;
}

// Indentation and blank definition lines contribute no output. Preserve
// non-ASCII whitespace such as a deliberate non-breaking space.
function hasFootnoteContent(value) {
  return /[^ \t\r\n\f]/.test(value);
}

function emitAttributes(attrs, resolve, write, read = property) {
  const classes = [];
  const others = [];
  const length = read(attrs, 'length');
  for (let index = 0; index < length; index++) {
    const attr = read(attrs, index);
    if (asciiLowerCase(read(attr, 'name')) === 'class') {
      classes.push(index);
    } else {
      others.push(index);
    }
  }
  if (classes.length > 0) {
    const resolved = [];
    let hasValuelessClass = false;
    for (const index of classes) {
      const attr = read(attrs, index);
      if (read(attr, 'val') === true) {
        hasValuelessClass = true;
        continue;
      }
      const val = resolve(attr, index);
      if (val !== null) resolved.push(val);
    }
    if (resolved.length > 0) {
      write(' class="');
      write(escapeAttrValue(resolved.join(' ')));
      write('"');
    } else if (hasValuelessClass) {
      write(' class');
    }
  }
  for (const index of others) {
    const attr = read(attrs, index);
    if (read(attr, 'val') === true) {
      write(' ');
      write(read(attr, 'name'));
    } else {
      const val = resolve(attr, index);
      if (val === null) continue;
      write(' ');
      write(read(attr, 'name'));
      write('="');
      write(escapeAttrValue(val));
      write('"');
    }
  }
}

module.exports = {
  asciiLowerCase,
  compactSvg,
  emitAttributes,
  hasFootnoteContent,
  htmlVoid,
  isFootnoteSeparator,
  sanitizeCommentContent,
  svgHtmlIntegrationPoint,
};
