const {
  asciiLowerCase,
  hasFootnoteContent,
  isFootnoteSeparator,
} = require('pugneum-renderer/markup');
const {validated: walk, validate, MAX_AST_DEPTH} = require('pugneum-walker');
const makeError = require('pugneum-error');
const assemble = require('./assembly');
const diagnostics = require('./diagnostics');
const expandMixinInstances = require('./mixins');
const nodes = require('./nodes');
const {resolveRetainedInterpolation, variableFrom} = require('./mixin-slots');
const {mixinEnvironment, referenceImageAltOmitted} = nodes;

const error = diagnostics.error;
const warn = diagnostics.warn;

const {elementContext, htmlContext, isHtmlImage, staticElementName} = nodes;

function hasLabelContent(node, emits = () => true) {
  if (node.type === 'References' || node.type === 'YieldBlock') return false;
  if (node.type === 'Footnotes' || node.type === 'Toc') return emits(node);
  if ((node.type === 'Comment' || node.type === 'BlockComment') && !node.buffer)
    return false;
  if (node.type !== 'Block' && node.type !== 'NamedBlock') return true;
  const lines = node.type === 'Block' && node.isFootnoteBody;
  return node.nodes.some(
    (child) =>
      !(lines && isFootnoteSeparator(child)) && hasLabelContent(child, emits),
  );
}

function commentBlock(node, fallback) {
  if (node.block && hasLabelContent(node.block)) {
    return node.block;
  }
  return nodes.block(node, fallback === '' ? [] : [nodes.text(node, fallback)]);
}

// A buffered comment's body is rendered locally into one HTML comment string,
// not into the document DOM. Remove document-global constructs while retaining
// their authored local label/text so the renderer never needs unresolved nodes
// and the hidden subtree cannot create visible TOC/endnote/navigation output.
function isolateCommentBlock(block) {
  return walk(block, function (node, replace) {
    if (node.type === 'ReferenceLink') {
      replace.revisit(commentBlock(node, node.name));
    }
    if (node.type === 'ReferenceImage') {
      replace.revisit(commentBlock(node, ''));
    }
    if (node.type === 'FootnoteRef') {
      replace.final(nodes.text(node, '^[' + node.name + ']'));
    }
    if (
      node.type === 'References' ||
      node.type === 'Footnotes' ||
      node.type === 'Toc'
    ) {
      replace.final(nodes.block(node, []));
    }
  });
}

function walkDocumentContent(ast, before, inheritedContext = htmlContext) {
  const parents = [];
  const contexts = new WeakMap();
  return walk(
    ast,
    function (node, replace, control) {
      if (node.type === 'BlockComment') return false;
      const parent = contexts.get(parents[0]) || inheritedContext;
      const context = elementContext(node, parent);
      contexts.set(node, context);
      const descend = before(node, replace, control, context, parent);
      return nodes.documentLeaf(node) ? false : descend;
    },
    null,
    {parents},
  );
}

function appendGeneratedAttributes(target, attrs, reserved, sources) {
  if (!attrs) return;
  for (const attr of attrs) {
    const name = asciiLowerCase(attr.name);
    if (reserved.has(name)) {
      error(
        'DUPLICATE_ATTRIBUTE',
        'Duplicate attribute "' + name + '" is not allowed.',
        attr,
        sources,
      );
    }
    target.push(attr);
  }
}

const TOC_RESERVED_ATTRIBUTES = new Set(['role', 'aria-label']);
const LINK_RESERVED_ATTRIBUTES = new Set(['href']);
const IMAGE_RESERVED_ATTRIBUTES = new Set(['src', 'alt']);

function isIdAttribute(attribute) {
  return asciiLowerCase(attribute.name) === 'id';
}

function isStringIdAttribute(attribute) {
  return isIdAttribute(attribute) && typeof attribute.val === 'string';
}

function lintNode(node, sources, seenIds, context, parent) {
  if (!context.live) return;
  // A noscript element's own attributes are live. Only its descendants
  // disappear when the checker parses the output with scripting enabled.
  const fallback = parent.inNoscript;
  const name = staticElementName(node);
  if (name === null) return;
  const attrs = node.attrs || [];
  for (const attr of attrs) {
    if (isIdAttribute(attr)) {
      const id = attr.val === true ? '' : attr.val;
      const previous = seenIds[id];
      if (previous) {
        warn(
          'DUPLICATE_ID',
          "Duplicate id '" + id + "' (ids must be unique)",
          attr.line != null ? attr : node,
          sources,
          fallback || previous === 'fallback',
        );
      }
      if (!previous || !fallback) seenIds[id] = fallback ? 'fallback' : 'live';
    }
  }
  if (
    context.namespace === 'html' &&
    name === 'img' &&
    !attrs.some((a) => asciiLowerCase(a.name) === 'alt')
  ) {
    warn(
      'IMG_WITHOUT_ALT',
      'img has no alt attribute (use alt="" for purely decorative images)',
      node,
      sources,
      fallback,
    );
  }
}

// Whole-document lints. Run once by link() on the final, fully assembled tree.
function lintDocument(ast, sources) {
  const seenIds = Object.create(null);
  walkDocumentContent(ast, function (node, replace, control, context, parent) {
    lintNode(node, sources, seenIds, context, parent);
  });
}

const DEFAULT_MAX_LINK_DEPTH = assemble.DEFAULT_MAX_DEPTH;

// Staged callers can run filters between assembly and document resolution.
function link(ast, options) {
  return runStage(ast, options, (root, settings) =>
    resolveDocument(assemble(root, settings), settings),
  );
}

link.assemble = (ast, options) => runStage(ast, options, assemble);
link.resolve = (ast, options) => runStage(ast, options, resolveDocument);
module.exports = link;

// Read the assigned note numbers for heading labels before replacing markers
// with links. Lint last so generated IDs participate in duplicate detection.
function resolveDocument(ast, options) {
  const features = expandMixinInstances(ast, options, isolateCommentBlock);
  const {reachableFootnotes, unusedMixins} = features;
  const sources = options;
  const pendingLabels = [];
  if (features.references)
    ast = resolveReferences(ast, sources, reachableFootnotes, pendingLabels);
  if (features.toc) ast = resolveToc(ast, sources, features, pendingLabels);
  else completeReferenceLabels(pendingLabels, features);
  if (features.footnotes) ast = resolveFootnotes(ast, sources, features);

  lintDocument(ast, sources);
  for (const mixin of unusedMixins) {
    warn(
      'UNUSED_MIXIN',
      "Mixin '" + mixin.name + "' is defined but never called",
      mixin,
      sources,
    );
  }
  return ast;
}

function runStage(ast, options, stage) {
  const normalized = normalizeOptions(ast, options);
  assemble.validateRoot(ast, normalized);
  try {
    validate(ast, {
      allowAliases: false,
      compilationContext: normalized.compilationContext,
      locate: (_, coordinates) => makeError.location(coordinates, normalized),
      maxDepth: MAX_AST_DEPTH,
    });
    return stage(ast, normalized);
  } catch (failure) {
    if (failure?.code !== 'INVALID_AST') throw failure;
    error('INVALID_AST', failure.message, failure, normalized);
  }
}

function normalizeOptions(ast, options = {}) {
  if (
    options === null ||
    typeof options !== 'object' ||
    Array.isArray(options)
  ) {
    throw new TypeError('options must be an object (non-null and non-array)');
  }
  const {maxLinkDepth, sources, filename, source} = options;
  if (
    maxLinkDepth !== undefined &&
    (!Number.isSafeInteger(maxLinkDepth) ||
      maxLinkDepth < 0 ||
      maxLinkDepth > DEFAULT_MAX_LINK_DEPTH)
  ) {
    throw new TypeError(
      'options.maxLinkDepth must be an integer from 0 through ' +
        DEFAULT_MAX_LINK_DEPTH,
    );
  }
  if (
    sources !== undefined &&
    (sources === null || typeof sources !== 'object' || Array.isArray(sources))
  ) {
    throw new TypeError('options.sources must be a non-null, non-array object');
  }
  if (filename !== undefined && typeof filename !== 'string')
    throw new TypeError('options.filename must be a string');
  if (source !== undefined && typeof source !== 'string')
    throw new TypeError('options.source must be a string');

  let warnings = options.warnings;
  if (warnings === undefined) {
    warnings = [];
    if (!Reflect.set(options, 'warnings', warnings)) {
      throw new TypeError(
        'options must permit the warnings output property or supply a warnings array',
      );
    }
  } else if (!makeError.isWarningCollector(warnings)) {
    throw new TypeError('options.warnings must be an extensible array');
  }
  return {
    filename: filename ?? ast?.filename,
    source,
    sources,
    maxLinkDepth,
    warnings,
    compilationContext: makeError.getCompilationContext(options),
  };
}

// Endnotes occupy the Footnotes container's document position, in first-use
// order. Inspect exactly those bodies before materialization so TOC labels do
// not include generated reference markers and diagnostic order stays stable.
// This projection is read-only. Structural rewrites use walkReferenceContent,
// whose definition walks run after the containing document walk has finished.
function visitProjectedDocument(ast, {scopes, scopeFor}, visit) {
  // Each template element belongs to the outer document. Visit its contents
  // exactly once, as a separate HTML fragment with its own headings and IDs.
  for (const scope of scopes) {
    function project(node, replace, control, context) {
      if (node.type === 'Footnotes') {
        for (const {definition} of scope.reached.values())
          walkDocumentContent(
            definition.block,
            project,
            scope.bindings.context,
          );
        return false;
      }
      visit(node, context, scope);
      if (node.type === 'Tag' && scopeFor.has(node)) return false;
    }
    walkDocumentContent(scope.template ? scope.template.block : ast, project);
  }
}

// Walk the rendered document while pruning the Footnotes container, then walk
// only definition bodies that the footnote reachability queue selected. This
// keeps reference collection, resolution, and unused diagnostics on the same
// content graph without requiring reference and footnote syntax to be coupled.
function walkReferenceContent(ast, reachableFootnotes, before) {
  function visit(node, replace, control) {
    if (node.type === 'BlockComment') return false;
    const descend = before(node, replace, control);
    return node.type === 'Footnotes' || nodes.documentLeaf(node)
      ? false
      : descend;
  }

  ast = walk(ast, visit);
  for (const definition of reachableFootnotes) {
    definition.block = walk(definition.block, visit);
  }
  return ast;
}

function completeReferenceLabels(labels, {scopeFor}) {
  function emits(node) {
    const scope = scopeFor.get(node);
    return node.type === 'Footnotes'
      ? scope.reached.size > 0
      : scope.headings.length > 0;
  }
  for (const {block, fallback} of labels)
    if (!hasLabelContent(block, emits)) block.nodes.push(fallback);
}

function resolveReferences(ast, sources, reachableFootnotes, pendingLabels) {
  const definitions = Object.create(null);
  const used = Object.create(null);
  walkReferenceContent(ast, reachableFootnotes, function (node) {
    if (node.type === 'References') {
      for (const def of node.definitions) {
        if (def.name in definitions) {
          error(
            'DUPLICATE_REFERENCE',
            `Duplicate reference '${def.name}'`,
            def,
            sources,
          );
        }
        definitions[def.name] = def;
      }
    }
  });

  function resolveReferenceNode(node, replace) {
    if (node.type === 'References') return replace.final([]);
    if (node.type !== 'ReferenceLink' && node.type !== 'ReferenceImage') return;
    const def = definitions[node.name];
    if (def === undefined) {
      error(
        'UNDEFINED_REFERENCE',
        "Undefined reference '" + node.name + "'",
        node,
        sources,
      );
    }
    used[node.name] = true;
    const url = resolveRetainedInterpolation(def.url, def, (name) =>
      variableFrom(node[mixinEnvironment], name, node, sources),
    );
    const attrs = [];
    if (node.type === 'ReferenceLink') {
      let block = node.block;
      if (!hasLabelContent(block, () => false)) {
        const fallback = nodes.text(node, def.defaultText || node.name);
        if (hasLabelContent(block))
          // Endnotes and TOCs still need to produce their output or diagnostics.
          pendingLabels.push({block, fallback});
        else block = nodes.block(node, [fallback]);
      }

      if (url !== null) attrs.push(nodes.attribute(node, 'href', url));
      appendGeneratedAttributes(
        attrs,
        node.attrs,
        LINK_RESERVED_ATTRIBUTES,
        sources,
      );
      replace.revisit(nodes.tag(node, {name: 'a', attrs, block}));
    } else {
      if (url !== null) attrs.push(nodes.attribute(node, 'src', url));
      if (!node[referenceImageAltOmitted]) {
        const alt = hasLabelContent(node.block)
          ? extractText(node.block)
          : def.defaultText ?? '';
        attrs.push(nodes.attribute(node, 'alt', alt));
      }
      appendGeneratedAttributes(
        attrs,
        node.attrs,
        IMAGE_RESERVED_ATTRIBUTES,
        sources,
      );

      replace.final(nodes.tag(node, {name: 'img', attrs, selfClosing: true}));
    }
  }

  const result = walkReferenceContent(
    ast,
    reachableFootnotes,
    resolveReferenceNode,
  );

  for (const name in definitions) {
    if (!used[name]) {
      warn(
        'UNUSED_REFERENCE',
        "Reference '" + name + "' is defined but never used",
        definitions[name],
        sources,
      );
    }
  }
  return result;
}

function toSuperscript(n) {
  const digits = '⁰¹²³⁴⁵⁶⁷⁸⁹';
  return String(n)
    .split('')
    .map(function (d) {
      return digits[Number(d)];
    })
    .join('');
}

// Local template prefixes keep generated IDs distinct when inserting a
// fragment. A repeated reference to x can still collide with a name like x-2.
function footnoteDefId(name) {
  return 'footnote-' + name;
}

function footnoteRefId(name, index) {
  return index === 1
    ? 'footnote-reference-' + name
    : 'footnote-reference-' + name + '-' + index;
}

function allocateDocumentId(preferred, scope, page) {
  const base = scope.prefix + preferred;
  let id = base;
  let suffix = 2;
  while (scope.ids.has(id) || page.ids.has(id)) id = base + '-' + suffix++;
  scope.ids.add(id);
  return id;
}

function resolveFootnotes(ast, sources, features) {
  const {scopes, scopeFor, reachableFootnotes} = features;
  const page = scopes[0];
  for (const scope of scopes) scope.ids = new Set();
  visitProjectedDocument(ast, features, function (node, context, scope) {
    if (!context.live || node.type !== 'Tag') return;
    for (const attr of node.attrs || [])
      if (isStringIdAttribute(attr)) scope.ids.add(attr.val);
  });

  function resolveRef(node, replace) {
    if (node.type !== 'FootnoteRef') return;
    const {name} = node;
    const scope = scopeFor.get(node);
    const {owner} = scope;
    const note = owner.reached.get(name);
    if (!note) {
      error(
        'UNDEFINED_FOOTNOTE',
        "Undefined footnote '" + name + "'",
        node,
        sources,
      );
    }

    note.id ??= allocateDocumentId(footnoteDefId(name), owner, page);
    const attrs = [nodes.attribute(node, 'href', '#' + note.id)];
    // A backlink needs a reachable marker in the same document as the list.
    if (scope === owner && !features.inactiveRefs.has(node)) {
      const refId = allocateDocumentId(
        footnoteRefId(name, note.refIds.length + 1),
        owner,
        page,
      );
      note.refIds.push(refId);
      attrs.push(nodes.attribute(node, 'id', refId));
    }
    attrs.push(nodes.attribute(node, 'role', 'doc-noteref'));
    const anchorNode = nodes.tag(node, {
      name: 'a',
      attrs,
      nodes: [nodes.text(node, '[' + note.number + ']')],
    });

    replace.final(
      nodes.tag(node, {
        name: 'sup',
        nodes: [anchorNode],
      }),
    );
  }

  ast = walkReferenceContent(ast, reachableFootnotes, resolveRef);

  for (const scope of scopes) {
    if (!scope.definitions) continue;
    for (const [name, definition] of scope.definitions) {
      if (!scope.reached.has(name)) {
        warn(
          'UNUSED_FOOTNOTE',
          "Footnote '" + name + "' is defined but never referenced",
          definition,
          sources,
        );
      }
    }
  }

  return walkReferenceContent(
    ast,
    reachableFootnotes,
    function before(node, replace) {
      if (node.type === 'Footnotes') {
        const {reached} = scopeFor.get(node);
        if (reached.size === 0) {
          replace.final([]);
          return;
        }

        const listItems = Array.from(
          reached.values(),
          ({definition, id, refIds}) => {
            // The body owns its line separators. Backlinks stay outside it.
            const content = [definition.block];
            for (const [index, refId] of refIds.entries()) {
              const label =
                index === 0 ? '↩' : '↩' + toSuperscript(index + 1);
              content.push(
                nodes.tag(definition, {
                  name: 'a',
                  attrs: [
                    nodes.attribute(definition, 'href', '#' + refId),
                    nodes.attribute(definition, 'role', 'doc-backlink'),
                  ],
                  nodes: [nodes.text(definition, label)],
                }),
              );
            }
            return nodes.tag(definition, {
              name: 'li',
              attrs: [
                nodes.attribute(definition, 'id', id),
                nodes.attribute(definition, 'role', 'doc-endnote'),
              ],
              nodes: content,
            });
          },
        );

        const olNode = nodes.tag(node, {
          name: 'ol',
          nodes: listItems,
        });

        replace.final(
          nodes.tag(node, {
            name: 'section',
            attrs: [nodes.attribute(node, 'role', 'doc-endnotes')],
            nodes: [olNode],
          }),
        );
      }
    },
  );
}

function resolveToc(ast, sources, features, pendingLabels) {
  const {scopes, scopeFor, reachableFootnotes} = features;
  const tocNodes = [];

  // Collect headings and TOCs in rendered order, including reached endnotes.
  visitProjectedDocument(ast, features, function (node, context, {headings}) {
    if (!headings) return;
    if (node.type === 'Toc') tocNodes.push(node);
    if (!context.live || context.inNoscript || context.namespace !== 'html')
      return;
    const headingName = staticElementName(node);
    if (headingName !== null) {
      if (!/^h[1-6]$/.test(headingName)) return;
      const idAttr = node.attrs && node.attrs.find(isIdAttribute);
      if (!idAttr) return;
      // Only generated TOC targets use the reference-name grammar.
      if (
        typeof idAttr.val !== 'string' ||
        !/^(?:\p{L}\p{M}*|[-_./+\p{Nd}])+$/u.test(idAttr.val)
      )
        error(
          'INVALID_TOC_ID',
          'TOC heading IDs must be nonempty and contain only letters, decimal digits, "-", "_", ".", "/" and "+".',
          idAttr.line != null ? idAttr : node,
          sources,
        );

      headings.push({
        level: Number(headingName[1]),
        id: idAttr.val,
        node,
        context,
      });
    }
  });

  completeReferenceLabels(pendingLabels, features);
  for (const {headings} of scopes)
    for (const heading of headings || []) {
      heading.text =
        extractText(heading.node.block, heading.context, sources, scopeFor) ||
        heading.id;
    }

  const replacements = new Map();
  for (const node of tocNodes) {
    const {headings} = scopeFor.get(node);
    const attrs = [
      nodes.attribute(node, 'role', 'doc-toc'),
      nodes.attribute(node, 'aria-label', 'Table of contents'),
    ];
    appendGeneratedAttributes(
      attrs,
      node.attrs,
      TOC_RESERVED_ATTRIBUTES,
      sources,
    );
    if (headings.length === 0) {
      warn(
        'EMPTY_TOC',
        'toc has no entries: no headings with an explicit id were found',
        node,
        sources,
      );
      replacements.set(node, []);
    } else {
      replacements.set(node, buildTocNav(headings, node, attrs));
    }
  }

  return walkReferenceContent(
    ast,
    reachableFootnotes,
    function before(node, replace) {
      if (replacements.has(node)) {
        replace.final(replacements.get(node));
      }
    },
  );
}

// A parser-produced footnote body can be reused as a heading or image
// label. Decide which lines survive only after projecting their children.
function scheduleBlock(node, parent, pending, chunks) {
  const segment =
    node.type === 'Block' && node.isFootnoteBody
      ? {start: chunks.length, wroteContent: false}
      : undefined;
  if (segment) pending.push({segment});
  for (let index = node.nodes.length - 1; index >= 0; index--) {
    const child = node.nodes[index];
    if (segment && isFootnoteSeparator(child)) pending.push({segment});
    else pending.push({node: child, parent});
  }
}

function finishProjectedLine(chunks, segment) {
  const parts = chunks.splice(segment.start);
  if (parts.some(hasFootnoteContent)) {
    if (segment.wroteContent) chunks.push(' ');
    for (const part of parts) chunks.push(part);
    segment.wroteContent = true;
  }
  segment.start = chunks.length;
}

function extractText(body, heading, sources, scopeFor) {
  const chunks = [];
  const pending = [{node: body, parent: heading || htmlContext}];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry.segment) {
      finishProjectedLine(chunks, entry.segment);
      continue;
    }
    const {node, parent} = entry;
    const context = elementContext(node, parent);
    if (heading && (!context.live || context.inNoscript)) continue;
    if (heading && node.type === 'FootnoteRef') {
      const note = scopeFor.get(node).owner.reached.get(node.name);
      // resolveFootnotes diagnoses undefined names at the original marker.
      if (note) chunks.push('[' + note.number + ']');
      continue;
    }
    if (node.type === 'Html' && heading)
      error(
        'HTML_FILTER_IN_TOC',
        'Cannot derive a TOC label from an HTML filter. Use text or structured tags in this heading.',
        node,
        sources,
      );
    if (node.type === 'Text' || node.type === 'Html') {
      chunks.push(node.val);
      continue;
    }
    if (
      heading &&
      node.type === 'Tag' &&
      context.namespace === 'html' &&
      context.name === 'br'
    ) {
      chunks.push(' ');
      continue;
    }
    if (isHtmlImage(node, context)) {
      const alt = node.attrs.find(function (attr) {
        return asciiLowerCase(attr.name) === 'alt';
      });
      if (alt && typeof alt.val === 'string') {
        chunks.push(alt.val);
      }
      continue;
    }
    if (node.type === 'Block' || node.type === 'NamedBlock') {
      scheduleBlock(node, context, pending, chunks);
    } else if (
      node.type === 'Tag' ||
      node.type === 'ReferenceLink' ||
      node.type === 'ReferenceImage'
    ) {
      pending.push({node: node.block, parent: context});
    }
  }
  return chunks.join('');
}

function buildTocNav(headings, tocNode, attrs) {
  const items = buildTocItems(headings, 0, headings.length, tocNode);

  const ol = nodes.tag(tocNode, {
    name: 'ol',
    nodes: items,
  });

  return nodes.tag(tocNode, {
    name: 'nav',
    attrs,
    nodes: [ol],
  });
}

function buildTocItems(headings, start, end, tocNode) {
  if (start >= end) return [];

  const items = [];
  let i = start;

  while (i < end) {
    const heading = headings[i];
    // Find the range of children (deeper headings until next same-or-higher level)
    let j = i + 1;
    while (j < end && headings[j].level > heading.level) {
      j++;
    }

    const link = nodes.tag(tocNode, {
      name: 'a',
      attrs: [nodes.attribute(tocNode, 'href', '#' + heading.id)],
      nodes: [nodes.text(tocNode, heading.text)],
    });

    // Build children (sub-headings)
    const liContent = [link];
    if (j > i + 1) {
      const childItems = buildTocItems(headings, i + 1, j, tocNode);
      if (childItems.length > 0) {
        liContent.push(
          nodes.tag(tocNode, {
            name: 'ol',
            nodes: childItems,
          }),
        );
      }
    }

    items.push(nodes.tag(tocNode, {name: 'li', nodes: liContent}));

    i = j;
  }

  return items;
}
