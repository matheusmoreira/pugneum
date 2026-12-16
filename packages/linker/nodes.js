const {inheritGeneratedLocation} = require('pugneum-error/source-registry');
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
  inheritGeneratedLocation(origin, value);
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

function mixinIdentity(identities, mixin) {
  let identity = identities.get(mixin);
  if (!identity) {
    identity = {};
    identities.set(mixin, identity);
  }
  return identity;
}

module.exports = {
  mixinIdentity,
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
