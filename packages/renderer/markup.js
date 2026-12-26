function escapeText(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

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

// HTML parses apparent child tags here as text. Unlike noscript, the
// behavior does not depend on scripting being enabled.
const htmlTextOnly = new Set([
  'iframe',
  'noembed',
  'noframes',
  'plaintext',
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
]);

const htmlVoid = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);

// These SVG shapes use compact syntax only when empty.
const compactSvg = new Set([
  'circle',
  'ellipse',
  'line',
  'path',
  'polygon',
  'polyline',
  'rect',
  'stop',
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
]);

function childNamespaceMode(parent) {
  if (
    parent.namespace === 'svg' &&
    ['foreignobject', 'desc', 'title'].includes(parent.name)
  )
    return 'html';
  if (parent.namespace === 'math') {
    if (['mi', 'mo', 'mn', 'ms', 'mtext'].includes(parent.name))
      return 'math-text';
    if (parent.name === 'annotation-xml') {
      for (const attr of parent.attrs || []) {
        if (asciiLowerCase(attr.name) !== 'encoding') continue;
        const encoding = attr.val;
        if (encoding === null) continue;
        if (
          typeof encoding === 'string' &&
          ['text/html', 'application/xhtml+xml'].includes(
            asciiLowerCase(encoding),
          )
        )
          return 'html';
        break;
      }
    }
  }
  return parent.namespace;
}

// Link-time HTML decisions and final serialization must agree. Avoid reading
// a deferred annotation encoding when it cannot affect the child namespace.
function elementNamespace(parent, name) {
  const root = name === 'svg' || name === 'math';
  if (root && parent.namespace === 'math' && parent.name === 'annotation-xml')
    return name;
  const mode = childNamespaceMode(parent);
  if (mode === 'svg' || mode === 'math') return mode;
  if (mode === 'math-text' && (name === 'mglyph' || name === 'malignmark'))
    return 'math';
  return root ? name : 'html';
}

function isFootnoteSeparator(node) {
  return node.type === 'Text' && node.isFootnoteSeparator === true;
}

// Indentation and blank definition lines contribute no output. Preserve
// non-ASCII whitespace such as a deliberate non-breaking space.
function hasFootnoteContent(value) {
  return /[^ \t\r\n\f]/.test(value);
}

function emitAttributes(attrs, write, duplicate) {
  const names = attrs.length > 1 && duplicate ? new Set() : null;
  const classes = [];
  let valuelessClass = false;
  for (const attr of attrs) {
    const name = asciiLowerCase(attr.name);
    if (name !== 'class') {
      if (names?.has(name)) duplicate(name, attr);
      names?.add(name);
      continue;
    }
    if (attr.val === true) valuelessClass = true;
    else classes.push(attr.val);
  }
  if (classes.length) {
    write(' class="');
    write(escapeAttrValue(classes.join(' ')));
    write('"');
  } else if (valuelessClass) {
    write(' class');
  }
  for (const attr of attrs) {
    if (asciiLowerCase(attr.name) === 'class') continue;
    write(' ');
    write(attr.name);
    if (attr.val !== true) {
      write('="');
      write(escapeAttrValue(attr.val));
      write('"');
    }
  }
}

module.exports = {
  asciiLowerCase,
  compactSvg,
  elementNamespace,
  emitAttributes,
  escapeText,
  hasFootnoteContent,
  htmlTextOnly,
  htmlVoid,
  isFootnoteSeparator,
  sanitizeCommentContent,
};
