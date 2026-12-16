const attributeInterpolationResolved = Symbol.for(
  'pugneum.attributeInterpolationResolved',
);

function asciiLowerCase(value) {
  return value.replace(/[A-Z]/g, function (character) {
    return String.fromCharCode(character.charCodeAt(0) + 32);
  });
}

function staticElementName(node) {
  const name =
    node.type === 'Tag'
      ? node.name
      : node.type === 'InterpolatedTag'
      ? node.expr
      : null;
  return typeof name === 'string' ? asciiLowerCase(name) : null;
}

const htmlContext = {
  namespace: 'html',
  name: null,
  live: true,
  childrenLive: true,
};
const storedHtmlElements = new Set([
  'template',
  'script',
  'style',
  'textarea',
  'title',
]);

function childNamespaceMode(parent, resolveEncoding) {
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
        const encoding = resolveEncoding ? resolveEncoding(attr) : attr.val;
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
      return 'math-annotation';
    }
  }
  return parent.namespace;
}

function elementContext(node, parent, resolveEncoding) {
  const name = staticElementName(node);
  const live = parent.childrenLive;
  if (name === null) return parent.live === live ? parent : {...parent, live};
  // These child roots have the same final namespace on either side of the
  // annotation integration boundary, so its encoding cannot affect them.
  let namespace =
    parent.namespace === 'math' &&
    parent.name === 'annotation-xml' &&
    ['svg', 'math'].includes(name)
      ? name
      : childNamespaceMode(parent, resolveEncoding);
  if (namespace === 'math-text')
    namespace = ['mglyph', 'malignmark'].includes(name) ? 'math' : 'html';
  else if (namespace === 'math-annotation')
    namespace = name === 'svg' ? 'html' : 'math';
  if (namespace === 'html' && ['svg', 'math'].includes(name)) namespace = name;
  return {
    namespace,
    name,
    attrs: node.attrs,
    live,
    childrenLive:
      live && !(namespace === 'html' && storedHtmlElements.has(name)),
  };
}

function isHtmlImage(node, context) {
  return context.namespace === 'html' && staticElementName(node) === 'img';
}

function at(origin, value, filename = origin.filename) {
  value.line = origin.line;
  value.column = origin.column;
  value.filename = filename;
  return value;
}

function block(origin, children) {
  return at(origin, {
    type: 'Block',
    nodes: children,
  });
}

function text(origin, value) {
  return at(origin, {
    type: 'Text',
    val: value,
  });
}

function attribute(origin, name, value) {
  return at(origin, {
    name,
    val: value,
  });
}

function resolvedAttribute(origin, name, value) {
  const result = attribute(origin, name, value);
  Object.defineProperty(result, attributeInterpolationResolved, {
    configurable: true,
    value: true,
    writable: true,
  });
  return result;
}

// Their own marker/image is visible, but their children never emit separate
// document nodes. The reference-image resolver consumes its label as alt text.
function documentLeaf(node) {
  return node.type === 'FootnoteRef' || node.type === 'ReferenceImage';
}

// Structural fields carrying slots through ordinary document containers.
// Declarations, calls and footnote definitions have their own scope rules.
function slotChildField(type) {
  switch (type) {
    case 'Block':
    case 'NamedBlock':
      return 'nodes';
    case 'Tag':
    case 'InterpolatedTag':
    case 'BlockComment':
    case 'Filter':
    case 'ReferenceLink':
    case 'ReferenceImage':
    case 'Given':
      return 'block';
  }
}

function tag(origin, properties) {
  const result = {
    type: 'Tag',
    name: properties.name,
    block:
      properties.block === undefined
        ? block(origin, properties.nodes || [])
        : properties.block,
    attrs: properties.attrs || [],
    attributeBlocks: [],
    isInline: properties.isInline === true,
  };
  if (properties.selfClosing !== undefined) {
    result.selfClosing = properties.selfClosing;
  }
  return at(origin, result);
}

// Only syntax is repeated. Source coordinates are plain fields. Interpolation
// spellings and literal-text annotations are immutable parser/filter data.
const syntaxFields = new Set([
  'type',
  'name',
  'line',
  'column',
  'filename',
  'val',
  'expr',
  'mode',
  'path',
  'fullPath',
  'url',
  'defaultText',
  'default',
  'call',
  'buffer',
  'isInline',
  'selfClosing',
  'isFootnoteBody',
  'isFootnoteSeparator',
  'usesNamedBlocks',
  'usesUnnamedBlock',
  'mustEscape',
]);
const childFields = new Set([
  'nodes',
  'block',
  'attrs',
  'args',
  'definitions',
  'file',
  'filters',
]);
const annotations = [
  'pugneum.literalText',
  'pugneum.attributeInterpolationSource',
  'pugneum.attributeInterpolationValue',
  'pugneum.attributeInterpolationResolved',
  'pugneum.mixinArgumentInterpolation',
].map(Symbol.for);

function copySyntax(root, compilation, location, detail, defer) {
  function copy(value, expanding) {
    if (value === null || typeof value !== 'object') return value;
    if (expanding && defer(value)) return value;
    compilation.charge('materializedNodes', 1, location, detail);
    let out;
    if (Array.isArray(value))
      out = value.map((child) => copy(child, expanding));
    else {
      out = {};
      if (value.type === 'BlockComment' && !value.buffer) expanding = false;
      for (const key of Object.keys(value)) {
        if (syntaxFields.has(key)) out[key] = value[key];
        else if (childFields.has(key)) out[key] = copy(value[key], expanding);
        else if (key === 'attributeBlocks') out[key] = value[key]?.slice();
      }
      if (value.type === 'FileReference') {
        if (value.raw) {
          compilation.charge(
            'generatedBytes',
            value.raw.length,
            location,
            detail,
          );
          out.raw = Buffer.from(value.raw);
        }
        // Preserve lazy decoding for binary include filters.
        Object.defineProperty(out, 'str', {
          enumerable: true,
          get: () => value.str,
        });
      }
    }
    for (const key of annotations) {
      const annotation = Object.getOwnPropertyDescriptor(value, key);
      if (annotation && 'value' in annotation)
        Object.defineProperty(out, key, {
          value: annotation.value,
          configurable: true,
        });
    }
    return out;
  }
  return copy(root, Boolean(defer));
}

module.exports = {
  copySyntax,
  slotChildField,
  asciiLowerCase,
  childNamespaceMode,
  elementContext,
  htmlContext,
  isHtmlImage,
  staticElementName,
  at,
  attribute,
  block,
  documentLeaf,
  resolvedAttribute,
  tag,
  text,
};
