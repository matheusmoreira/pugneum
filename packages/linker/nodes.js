const makeError = require('pugneum-error');
const {MAX_AST_DEPTH} = require('pugneum-walker');
const {
  asciiLowerCase,
  elementNamespace,
  htmlTextOnly,
} = require('pugneum-renderer/markup');

function staticElementName(node) {
  return node.type === 'Tag' ? asciiLowerCase(node.name) : null;
}

const htmlContext = {
  namespace: 'html',
  name: null,
  live: true,
  childrenLive: true,
  inNoscript: false,
};

function elementContext(node, parent) {
  const name = staticElementName(node);
  const live = parent.childrenLive;
  if (name === null) return parent.live === live ? parent : {...parent, live};
  const namespace = elementNamespace(parent, name);
  return {
    namespace,
    name,
    attrs: node.attrs,
    live,
    // Fallback markup still participates in author diagnostics, but a
    // page-wide TOC must work when scripting is enabled.
    inNoscript:
      parent.inNoscript || (namespace === 'html' && name === 'noscript'),
    childrenLive:
      live &&
      !(
        namespace === 'html' &&
        (name === 'template' || htmlTextOnly.has(name))
      ),
  };
}

// Endnote bodies render below these generated elements.
function footnoteBodyContext(context) {
  for (const name of ['section', 'ol', 'li'])
    context = elementContext({type: 'Tag', name}, context);
  return context;
}

function isHtmlImage(node, context) {
  return context.namespace === 'html' && staticElementName(node) === 'img';
}

function at(origin, value) {
  value.line = origin.line;
  value.column = origin.column;
  value.filename = origin.filename;
  return value;
}

function appendItems(target, items) {
  for (const item of items) target.push(item);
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
  };
  if (properties.selfClosing !== undefined) {
    result.selfClosing = properties.selfClosing;
  }
  return at(origin, result);
}

// Only syntax is repeated. Source coordinates are plain fields. Interpolation
// spellings are immutable parser data.
const syntaxFields = new Set([
  'type',
  'name',
  'line',
  'column',
  'filename',
  'val',
  'mode',
  'path',
  'fullPath',
  'url',
  'defaultText',
  'default',
  'call',
  'buffer',
  'selfClosing',
  'isFootnoteBody',
  'isFootnoteSeparator',
]);
// Syntax records share property names with application metadata. Only read
// child fields that belong to this node or to a footnote definition.
const childTypes = new Map([
  ['nodes', new Set(['Block', 'NamedBlock'])],
  [
    'block',
    new Set([
      'Tag',
      'BlockComment',
      'Mixin',
      'Filter',
      'Include',
      'ReferenceLink',
      'ReferenceImage',
      'Given',
      'FootnoteRef',
    ]),
  ],
  [
    'attrs',
    new Set([
      'Tag',
      'Toc',
      'Filter',
      'IncludeFilter',
      'ReferenceLink',
      'ReferenceImage',
    ]),
  ],
  ['args', new Set(['Mixin'])],
  ['definitions', new Set(['References', 'Footnotes'])],
  ['file', new Set(['Include', 'Extends', 'RawInclude'])],
  ['filters', new Set(['RawInclude'])],
]);
const attributeInterpolationSource = Symbol.for(
  'pugneum.attributeInterpolationSource',
);
const attributeInterpolationValue = Symbol.for(
  'pugneum.attributeInterpolationValue',
);
const mixinArgumentInterpolation = Symbol.for(
  'pugneum.mixinArgumentInterpolation',
);
const annotations = [
  Symbol.for('pugneum.foldedFilterText'),
  attributeInterpolationSource,
  attributeInterpolationValue,
  mixinArgumentInterpolation,
];

function copySyntax(root, compilation, location, detail, defer) {
  function copy(value, expanding, depth, noteDefinition = false) {
    if (value === null || typeof value !== 'object') return value;
    if (expanding && defer(value)) return value;
    // A previous yield can already be over the limit. Arrays and records
    // between syntax nodes do not add structural edges.
    if (value.type) {
      if (depth > MAX_AST_DEPTH)
        throw makeError(
          'INVALID_AST',
          'Copied tree exceeds maximum structural depth of ' + MAX_AST_DEPTH,
          location,
        );
      depth++;
    }
    compilation.charge('materializedNodes', 1, location, detail);
    let out;
    if (Array.isArray(value))
      out = value.map((child) => copy(child, expanding, depth, noteDefinition));
    else {
      out = {};
      if (value.type === 'BlockComment' && !value.buffer) expanding = false;
      for (const key of Object.keys(value)) {
        if (syntaxFields.has(key)) out[key] = value[key];
        else if (key === 'attrs' && value.type === 'Mixin' && value.call) {
          // Calls reject attributes during expansion. Retain the offending
          // field without traversing an unsupported payload.
          const attrs = value[key];
          if (attrs?.length) out[key] = attrs;
        } else if (
          childTypes.get(key)?.has(value.type) ||
          (noteDefinition && key === 'block')
        )
          out[key] = copy(
            value[key],
            expanding,
            depth,
            value.type === 'Footnotes' && key === 'definitions',
          );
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
        const str = Object.getOwnPropertyDescriptor(value, 'str');
        if (str) Object.defineProperty(out, 'str', str);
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
  return copy(root, Boolean(defer), 0);
}

module.exports = {
  attributeInterpolationSource,
  attributeInterpolationValue,
  mixinArgumentInterpolation,
  mixinEnvironment: Symbol('mixinEnvironment'),
  referenceImageAltOmitted: Symbol('referenceImageAltOmitted'),
  copySyntax,
  slotChildField,
  appendItems,
  elementContext,
  footnoteBodyContext,
  htmlContext,
  isHtmlImage,
  staticElementName,
  attribute,
  block,
  documentLeaf,
  tag,
  text,
};
