const sourceRegistry = require('pugneum-error/source-registry');
const {Tokenizer, TokenizerMode} = require('parse5');
const {
  compactSvg,
  emitAttributes,
  hasFootnoteContent,
  htmlVoid,
  isFootnoteSeparator,
  sanitizeCommentContent,
} = require('pugneum-renderer/markup');
const {readField, scopedAliases} = require('pugneum-walker/clone-graph');
const walk = require('pugneum-walker');
const makeError = require('pugneum-error');
const assemble = require('./assembly');
const diagnostics = require('./diagnostics');
const expandMixinInstances = require('./mixins');
const nodes = require('./nodes');
const resolveRetainedInterpolation =
  expandMixinInstances.resolveRetainedInterpolation;
const mixinEnvironment = Symbol.for('pugneum.mixinEnvironment');
const referenceImageAltOmitted = Symbol.for('pugneum.referenceImageAltOmitted');
const retainedSources = Symbol.for('pugneum.sourceRegistry');
const generatedOrigins = Symbol.for('pugneum.generatedSourceOrigins');
const literalText = Symbol.for('pugneum.literalText');

const diagnosticSources = diagnostics.sources;
const error = diagnostics.error;
const warn = diagnostics.warn;

const {
  asciiLowerCase,
  elementContext,
  htmlContext,
  isHtmlImage,
  staticElementName,
} = nodes;

// Reached definitions render below these generated elements, not directly
// beneath the authored footnotes container. Follow the same namespace changes.
function footnoteBodyContext(context) {
  for (const name of ['section', 'ol', 'li'])
    context = elementContext({type: 'Tag', name}, context);
  return context;
}

function resolvedReferenceUrl(definition, use, sources) {
  const environment = use[mixinEnvironment];
  return resolveRetainedInterpolation(
    String(definition.url),
    definition,
    function (name) {
      if (!environment) {
        error(
          'VARIABLE_OUTSIDE_MIXIN',
          `Variable '${name}' used outside mixin`,
          use,
          sources,
        );
      }
      const value = environment[name];
      if (value === undefined) {
        error(
          'UNDEFINED_VARIABLE',
          `Variable '${name}' is undefined`,
          use,
          sources,
        );
      }
      return value;
    },
  );
}

function appendItems(target, items) {
  for (let index = 0; index < items.length; index++) {
    target.push(items[index]);
  }
}

function commentText(node, value) {
  return nodes.text(node, value);
}

function hasLabelContent(node, footnotes = true, toc = true) {
  if (node.type === 'References' || node.type === 'YieldBlock') return false;
  if (node.type === 'Footnotes') return footnotes;
  if (node.type === 'Toc') return toc;
  if ((node.type === 'Comment' || node.type === 'BlockComment') && !node.buffer)
    return false;
  if (node.type !== 'Block' && node.type !== 'NamedBlock') return true;
  const lines = node.type === 'Block' && node.isFootnoteBody;
  return node.nodes.some(
    (child) =>
      !(lines && isFootnoteSeparator(child, child.type)) &&
      hasLabelContent(child, footnotes, toc),
  );
}

function commentBlock(node, fallback) {
  if (node.block && hasLabelContent(node.block)) {
    return node.block;
  }
  return nodes.block(
    node,
    fallback === '' ? [] : [commentText(node, fallback)],
  );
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
      replace.final(commentText(node, '^[' + node.name + ']'));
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

function walkDocumentContent(
  ast,
  before,
  after,
  inheritedContext = htmlContext,
) {
  const parents = [];
  const contexts = new WeakMap();
  return walk(
    ast,
    function (node, replace, control) {
      if (node.type === 'BlockComment') return false;
      const context = elementContext(
        node,
        contexts.get(parents[0]) || inheritedContext,
      );
      contexts.set(node, context);
      const descend = before(node, replace, control, context);
      return nodes.documentLeaf(node) ? false : descend;
    },
    after,
    {parents},
  );
}

function appendReferenceAttributes(target, attrs, reserved, sources) {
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

const LINK_RESERVED_ATTRIBUTES = new Set(['href']);
const IMAGE_RESERVED_ATTRIBUTES = new Set(['src', 'alt']);

function isIdAttribute(attribute) {
  return asciiLowerCase(attribute.name) === 'id';
}

function isStringIdAttribute(attribute) {
  return isIdAttribute(attribute) && typeof attribute.val === 'string';
}

function isUsableIdAttribute(attribute) {
  return (
    isStringIdAttribute(attribute) &&
    attribute.val !== '' &&
    !/[\t\n\f\r ]/.test(attribute.val)
  );
}

function lintNode(
  node,
  sources,
  warnings,
  seenIds,
  report = warn,
  context = htmlContext,
) {
  if (!context.live) return;
  const name = staticElementName(node);
  if (name === null) return;
  const attrs = node.attrs || [];
  for (const attr of attrs) {
    if (isStringIdAttribute(attr)) {
      const loc = attr.line != null ? attr : node;
      if (seenIds[attr.val]) {
        report(
          'DUPLICATE_ID',
          "Duplicate id '" + attr.val + "' (ids must be unique)",
          loc,
          sources,
          warnings,
        );
      } else {
        seenIds[attr.val] = true;
      }
    }
  }
  if (
    context.namespace === 'html' &&
    name === 'img' &&
    !attrs.some((a) => asciiLowerCase(a.name) === 'alt')
  ) {
    report(
      'IMG_WITHOUT_ALT',
      'img has no alt attribute (use alt="" for purely decorative images)',
      node,
      sources,
      warnings,
    );
  }
}

// Whole-document lints. Run once by link() on the final, fully assembled tree.
function lintDocument(ast, sources, warnings) {
  const seenIds = Object.create(null);
  walkDocumentContent(ast, function (node, replace, control, context) {
    lintNode(node, sources, warnings, seenIds, warn, context);
  });
}

// Isolate comment-local syntax, discover optional document features, and
// tentatively lint the untransformed tree in one pass. Defer diagnostic
// formatting until these records are known to belong to the final document.
// Once a resolver is needed, stop collecting provisional records entirely.
function censusDocumentSemantics(ast, sources) {
  const features = {
    references: false,
    footnotes: false,
    footnoteDefinitions: false,
    toc: false,
  };
  const lintWarnings = [];
  const seenIds = Object.create(null);
  function deferWarning(code, message, node) {
    lintWarnings.push({code, message, node});
  }

  ast = walkDocumentContent(ast, function (node, replace, control, context) {
    switch (node.type) {
      case 'References':
      case 'ReferenceLink':
      case 'ReferenceImage':
        features.references = true;
        break;
      case 'Footnotes':
        features.footnotes = true;
        features.footnoteDefinitions = true;
        break;
      case 'FootnoteRef':
        features.footnotes = true;
        break;
      case 'Toc':
        features.toc = true;
        break;
    }

    if (features.references || features.toc || features.footnotes) {
      lintWarnings.length = 0;
    } else {
      lintNode(node, sources, null, seenIds, deferWarning, context);
    }
  });

  return {ast, features, lintWarnings};
}

const DEFAULT_MAX_LINK_DEPTH = assemble.DEFAULT_MAX_DEPTH;

module.exports = link;

// Public entry. `link` assembles the tree (template inheritance + includes) and
// then resolves document-level constructs (references/footnotes/toc) + lints —
// the full single-call behaviour most callers want. The pipeline (packages/
// pugneum) instead calls `link.assemble` and, AFTER the filterer has run,
// `link.resolve`, so the constructs a pugneum-type filter emits (@[ref]/^[fn]/toc
// inside e.g. a table cell) participate in the same resolution as the rest of
// the tree instead of reaching the renderer unresolved. Splitting the passes is
// also why resolution is now document-global — one pass over the assembled tree
// rather than per-include-level, so references/footnotes/toc cross include/extends.
function link(ast, options) {
  options = prepareLink(ast, options);
  return resolveDocument(assemble(ast, options), options);
}

// Assembly only: template inheritance (extends/blocks) + includes. No reference/
// footnote/toc resolution and no whole-document lint — those run later, in
// resolve(), over the fully assembled + filtered tree.
link.assemble = function (ast, options) {
  options = prepareLink(ast, options);
  return assemble(ast, options);
};

// Document-level resolution over the final assembled + filtered tree: references,
// then TOC, then footnotes, then the whole-document lint. resolveToc must run
// before resolveFootnotes (heading text is captured before footnote [n] markers
// exist, so a heading like `h2#sec Title^[n]` does not pull a resolved "[1]" into
// its TOC entry). lintDocument runs last so it sees resolution-generated ids
// (footnote ids, etc.).
function resolveDocument(ast, options) {
  const expansion = expandMixinInstances(ast, options, isolateCommentBlock);
  ast = expansion.ast;
  const sources = diagnosticSources(options);
  const warnings = options.warnings;
  const census = censusDocumentSemantics(ast, sources);
  const features = census.features;
  ast = census.ast;

  const reachableFootnotes = features.footnoteDefinitions
    ? findReachableFootnoteDefinitions(ast)
    : [];
  const pendingLabels = [];
  if (features.references)
    ast = resolveReferences(
      ast,
      sources,
      warnings,
      reachableFootnotes,
      pendingLabels,
    );
  if (features.toc)
    ast = resolveToc(ast, sources, warnings, reachableFootnotes, pendingLabels);
  else completeReferenceLabels(pendingLabels, reachableFootnotes, false);
  if (features.footnotes)
    ast = resolveFootnotes(ast, sources, warnings, reachableFootnotes);

  if (features.references || features.toc || features.footnotes) {
    lintDocument(ast, sources, warnings);
  } else {
    for (const record of census.lintWarnings) {
      warn(record.code, record.message, record.node, sources, warnings);
    }
  }
  expansion.finish();
  return ast;
}
link.resolve = function (ast, options) {
  options = prepareLink(ast, options, true);
  return resolveDocument(
    assemble.cloneAst(
      ast,
      false,
      options.compilationContext,
      diagnostics.context(
        ast,
        diagnosticSources(options),
        options[Symbol.for('pugneum.linkerOwnership')].fields,
      ),
      'taking ownership for document resolution',
      options[Symbol.for('pugneum.linkerOwnership')],
    ),
    options,
  );
};

function prepareLink(ast, options, resolveOnly = false) {
  options = validateOptions(options);
  const fields = new WeakMap();
  assemble.validateRoot(ast, diagnosticSources(options), fields);
  if (options.warnings === undefined) options.warnings = [];
  const normalized = Object.assign({}, options);
  const compilation = makeError.getCompilationContext(normalized);
  delete normalized.compilationLimits;
  normalized.compilationContext = compilation;
  normalized.warnings = compilation.wrapWarnings(options.warnings);
  const roles = new Map();
  const parents = new WeakMap();
  // A detached declaration refers to a source map without publishing it.
  // Retain its registry and origin table even when composition has no work.
  const sourceRegistries = new WeakSet();
  const shared = new WeakSet();
  // Direct resolution keeps declarations as templates until their calls run.
  // Their sources are independent of any private metadata substitutions.
  const templates = resolveOnly ? new WeakMap() : undefined;
  // Matching, reservation and composition share preflight's own table
  // edge, including when a diagnostic stops validation partway through.
  const readOrigins = (registry) =>
    registry && readField(registry, generatedOrigins, fields, {own: true});
  const carriers = sourceRegistry.trackCarriers(
    (record, key) => readField(record, key, fields),
    {readOrigins},
  );
  carriers.add(ast, 'Block');
  let failedPath, lastOccurrence;
  function composeSources(failed, carrier, charge = false) {
    if (!carriers.registries.size) return;
    const {
      authored,
      active,
      reserve: reserveName,
    } = sourceRegistry.trackFilenames(options.sources, readOrigins);
    const reserve = (name, registry) =>
      reserveName(name, registry || options.sources);
    function reserveOccurrence(entry, registry, path) {
      // Ownership copies keep the record's first accepted filename. An alias
      // can also supply a different filename for this attachment's diagnostics.
      const owned = readField(entry.node, 'filename', fields);
      reserve(sourceRegistry.localFilename(path, owned), registry);
      const input = sourceRegistry.filterInputLocation(
        entry.node,
        entry.type,
        registry,
        readField,
        fields,
      );
      if (input) reserve(input.filename, input.carrier);
      if (entry.coordinates?.filename !== owned)
        reserve(
          sourceRegistry.localFilename(path, entry.coordinates?.filename),
          registry,
        );
    }
    reserve(options.filename, carriers.owners.get(ast));
    const occurrences = carriers.occurrences(templates);
    for (const [entry, registry, path] of occurrences) {
      reserveOccurrence(entry, registry, path);
      if (charge) {
        let location;
        const coordinates = entry.coordinates;
        const locate = () => {
          if (!location) {
            // The context only requests this location for a charge that will
            // throw. Finish reserving accepted names without charging again.
            for (const other of occurrences) reserveOccurrence(...other);
            const view = sourceRegistry.compose(
              carriers.registries,
              options.sources,
              authored,
              active,
              readOrigins,
            );
            const original = sourceRegistry.localFilename(
              path,
              coordinates.filename,
            );
            location = diagnostics.context(
              {
                ...coordinates,
                filename:
                  view.carrierNames.get(registry)?.get(original) ?? original,
              },
              {...diagnosticSources(options), byFilename: view.sources},
            );
          }
          return location;
        };
        compilation.charge(
          'astNodes',
          1,
          {
            line: coordinates.line,
            column: coordinates.column,
            get filename() {
              return locate().filename;
            },
            get source() {
              return locate().source;
            },
          },
          'collecting AST source contexts',
        );
      }
    }
    if (failed) reserve(failed.filename, carrier);
    const composed = sourceRegistry.compose(
      carriers.registries,
      options.sources,
      authored,
      active,
      readOrigins,
    );
    normalized.sources = composed.sources;
    return composed;
  }
  function preflightLocation(record, coordinates, parent) {
    // The compilation context requests this resolution only when a budget is
    // exhausted. Ordinary successful traversal leaves source providers lazy.
    let location;
    function resolve() {
      if (location) return location;
      if (retainedSources in record)
        carriers.add(record, readField(record, 'type', fields), parent);
      carriers.synchronize(true);
      const path = carriers.atCharge(record, parent, lastOccurrence);
      const carrier = path?.registry;
      const original = sourceRegistry.localFilename(path, coordinates.filename);
      const composed = composeSources({filename: original}, carrier);
      const filename =
        composed?.carrierNames.get(carrier)?.get(original) ?? original;
      location = diagnostics.context(
        {...coordinates, filename},
        diagnosticSources(normalized),
      );
      return location;
    }
    return {
      line: coordinates.line,
      column: coordinates.column,
      get filename() {
        return resolve().filename;
      },
      get source() {
        return resolve().source;
      },
    };
  }
  try {
    walk.validate(ast, {
      compilationContext: compilation,
      locate: preflightLocation,
      maxDepth: walk.MAX_AST_DEPTH,
      [Symbol.for('pugneum.collectCloneFields')]: fields,
      [Symbol.for('pugneum.collectSourceRegistries')]: sourceRegistries,
      [Symbol.for('pugneum.collectValidatedObjects')]: {
        occurrence(entry, role) {
          lastOccurrence = entry;
          if (roles.has(entry.node)) shared.add(entry.node);
          carriers.occurrence(entry, role);
        },
        invalid(failure, entry) {
          carriers.synchronize(true);
          failedPath = carriers.atFailure(entry);
        },
        add(record, role, parent) {
          carriers.add(record, role, parent);
          parents.set(record, parent);
          const previous = roles.get(record);
          if (previous === undefined) roles.set(record, role);
          else if (previous instanceof Set) previous.add(role);
          else if (previous !== role)
            roles.set(record, new Set([previous, role]));
        },
      },
    });
    // Recheck live entries once the accepted schema and tables are fixed.
    carriers.synchronize(true);
    const ownership = assemble.syntaxOwnership(
      roles,
      fields,
      shared,
      sourceRegistries,
    );
    const composed = composeSources(undefined, undefined, true);
    if (composed) {
      normalized.filename = sourceRegistry.entryFilename(
        options.filename,
        readField(ast, 'filename', fields),
        carriers.owners.get(ast),
        composed.carrierNames,
      );
      ownership.registryCopies = composed.registryCopies;
      ownership.coordinateSources = carriers.coordinates;
      ownership.isolatedDeclarations = carriers.isolated;
      ownership.document = carriers.document;
      ownership.conditionalCopies = carriers.conditionalCopies;
      const scoped = carriers.isolatedCopies(
        composed.registryCopies,
        templates,
      );
      ownership.templates = templates;
      if (scoped)
        ownership.edgeCopies = scopedAliases(
          scoped,
          roles,
          parents,
          sourceRegistries,
          fields,
          (record) => !!carriers.roots.get(record),
        );
      ownership.sources = composed.sources;
      for (const registry of composed.registryCopies.values())
        sourceRegistries.add(registry);
      if (composed.carrierNames.size || carriers.relocated)
        ownership.carrierNames = composed.carrierNames;
      if (!carriers.owners.get(ast)) {
        if (!fields.has(ast)) fields.set(ast, new Map());
        fields.get(ast).set(retainedSources, composed.sources);
      }
    }
    normalized[Symbol.for('pugneum.linkerOwnership')] = ownership;
  } catch (failure) {
    if (!failure || failure.code !== 'INVALID_AST') throw failure;
    const original = sourceRegistry.localFilename(failedPath, failure.filename);
    const composed = composeSources({filename: original}, failedPath?.registry);
    const name =
      composed?.carrierNames.get(failedPath?.registry)?.get(original) ??
      original;
    if (name && name !== failure.filename) {
      failure.filename = name;
      failure.inheritLocation({});
    }
    error(
      'INVALID_AST',
      failure.message,
      {
        filename:
          failure.filename ||
          readField(ast, 'filename', fields) ||
          normalized.filename,
        line: failure.line,
        column: failure.column,
      },
      diagnosticSources(normalized),
    );
  }
  return normalized;
}

function validateOptions(options) {
  if (options === undefined) options = {};
  if (
    options === null ||
    typeof options !== 'object' ||
    Array.isArray(options)
  ) {
    throw new TypeError('options must be an object (non-null and non-array)');
  }
  if (
    options.maxLinkDepth !== undefined &&
    (!Number.isSafeInteger(options.maxLinkDepth) ||
      options.maxLinkDepth < 0 ||
      options.maxLinkDepth > DEFAULT_MAX_LINK_DEPTH)
  ) {
    throw new TypeError(
      'options.maxLinkDepth must be an integer from 0 through ' +
        DEFAULT_MAX_LINK_DEPTH,
    );
  }
  if (
    options.sources !== undefined &&
    (options.sources === null ||
      typeof options.sources !== 'object' ||
      Array.isArray(options.sources))
  ) {
    throw new TypeError('options.sources must be a non-null, non-array object');
  }
  for (const name of ['filename', 'source']) {
    if (options[name] !== undefined && typeof options[name] !== 'string') {
      throw new TypeError('options.' + name + ' must be a string');
    }
  }
  if (options.warnings !== undefined) {
    if (
      !Array.isArray(options.warnings) ||
      !Object.isExtensible(options.warnings) ||
      !Object.getOwnPropertyDescriptor(options.warnings, 'length').writable
    ) {
      throw new TypeError('options.warnings must be an extensible array');
    }
  } else if (!Object.isExtensible(options)) {
    throw new TypeError(
      'options must permit the warnings output property or supply a warnings array',
    );
  }
  return options;
}

// Look up a reference definition by name, throwing the shared UNDEFINED_REFERENCE
// error if it is missing. Used by both the ReferenceLink and ReferenceImage
// branches so the error message and code stay in one place.
function resolveDefOrThrow(node, definitions, sources) {
  const def = definitions[node.name];
  if (def === undefined) {
    error(
      'UNDEFINED_REFERENCE',
      "Undefined reference '" + node.name + "'",
      node,
      sources,
    );
  }
  return def;
}

// Return definition records reachable from FootnoteRef nodes outside the
// Footnotes container, then transitively through reached definition bodies.
// This is deliberately a non-validating index: resolveFootnotes retains the
// established diagnostic ordering for duplicate/invalid/undefined footnotes.
function findReachableFootnoteDefinitions(ast) {
  const definitions = Object.create(null);
  const names = [];
  const enqueued = Object.create(null);
  function enqueue(node) {
    if (node.type === 'FootnoteRef' && !(node.name in enqueued)) {
      enqueued[node.name] = true;
      names.push(node.name);
    }
  }

  walkDocumentContent(ast, function (node) {
    if (node.type === 'Footnotes') {
      for (const definition of node.definitions) {
        if (!(definition.name in definitions)) {
          definitions[definition.name] = definition;
        }
      }
      return false;
    }
    enqueue(node);
  });

  const reachable = [];
  for (let index = 0; index < names.length; index++) {
    const definition = definitions[names[index]];
    if (!definition || !definition.block) continue;
    reachable.push(definition);
    walkDocumentContent(definition.block, function (node) {
      if (node.type === 'Footnotes') return false;
      enqueue(node);
    });
  }
  return reachable;
}

// Endnotes occupy the Footnotes container's document position, in first-use
// order. Inspect exactly those bodies before materialization so TOC labels do
// not include generated reference markers and diagnostic order stays stable.
// This projection is read-only. Structural rewrites use walkReferenceContent,
// whose definition walks run after the containing document walk has finished.
function visitProjectedDocument(ast, reachableFootnotes, visit) {
  walkDocumentContent(ast, function (node, replace, control, context) {
    if (node.type !== 'Footnotes') return visit(node, context);
    for (const definition of reachableFootnotes) {
      walkDocumentContent(
        definition.block,
        function (inner, innerReplace, innerControl, innerContext) {
          if (inner.type === 'Footnotes') return false;
          return visit(inner, innerContext);
        },
        null,
        footnoteBodyContext(context),
      );
    }
    return false;
  });
}

// Walk the rendered document while pruning the Footnotes container, then walk
// only definition bodies that the footnote reachability queue selected. This
// keeps reference collection, resolution, and unused diagnostics on the same
// content graph without requiring reference and footnote syntax to be coupled.
function walkReferenceContent(ast, reachableFootnotes, before) {
  function visit(node, replace, control) {
    if (node.type === 'Footnotes' || node.type === 'BlockComment') return false;
    const descend = before(node, replace, control);
    return nodes.documentLeaf(node) ? false : descend;
  }

  ast = walk(ast, visit);
  for (const definition of reachableFootnotes) {
    definition.block = walk(definition.block, visit);
  }
  return ast;
}

function completeReferenceLabels(labels, reachedNotes, hasHeadings) {
  for (const {block, fallback} of labels)
    if (!hasLabelContent(block, reachedNotes.length > 0, hasHeadings))
      block.nodes.push(fallback);
}

function resolveReferences(
  ast,
  sources,
  warnings,
  reachableFootnotes,
  pendingLabels,
) {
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
        definitions[def.name] = {
          url: def.url,
          defaultText: def.defaultText,
          node: def,
        };
      }
    }
  });

  function resolveReferenceNode(node, replace) {
    if (node.type === 'References') {
      replace.final([]);
    }
    if (node.type === 'ReferenceLink' || node.type === 'ReferenceImage') {
      used[node.name] = true;
    }
    if (node.type === 'ReferenceLink') {
      const def = resolveDefOrThrow(node, definitions, sources);
      const url = resolvedReferenceUrl(def.node, node, sources);

      let block = node.block;
      if (!block || !hasLabelContent(block, false, false)) {
        const fallback = nodes.text(node, def.defaultText || node.name);
        if (block && hasLabelContent(block))
          // Endnotes and TOCs still need to produce their output or diagnostics.
          pendingLabels.push({block, fallback});
        else block = nodes.block(node, [fallback]);
      }

      const attrs = [];
      if (url !== null) {
        attrs.push(nodes.resolvedAttribute(node, 'href', url));
      }
      appendReferenceAttributes(
        attrs,
        node.attrs,
        LINK_RESERVED_ATTRIBUTES,
        sources,
      );

      replace.revisit(
        nodes.tag(node, {
          name: 'a',
          attrs,
          block,
          isInline: true,
        }),
      );
    }
    if (node.type === 'ReferenceImage') {
      const def = resolveDefOrThrow(node, definitions, sources);
      const url = resolvedReferenceUrl(def.node, node, sources);

      let altBlock = node.block;
      if (!altBlock || !hasLabelContent(altBlock)) {
        const fallbackAlt = def.defaultText || '';
        altBlock = nodes.block(node, [nodes.text(node, fallbackAlt)]);
      }

      // Keep the Block's deferred line joins while flattening its content
      // into a literal attribute. A heading will see only the final text.
      const altText = extractText(altBlock);

      const attrs = [];
      if (url !== null) {
        attrs.push(nodes.resolvedAttribute(node, 'src', url));
      }
      if (!node[referenceImageAltOmitted]) {
        attrs.push(nodes.resolvedAttribute(node, 'alt', altText));
      }
      appendReferenceAttributes(
        attrs,
        node.attrs,
        IMAGE_RESERVED_ATTRIBUTES,
        sources,
      );

      replace.revisit(
        nodes.tag(node, {
          name: 'img',
          attrs,
          isInline: true,
          selfClosing: true,
        }),
      );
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
        definitions[name].node,
        sources,
        warnings,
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

// Preferred footnote anchor ids retain the established readable output. Actual
// ids are allocated once from the document-wide namespace below, because these
// candidates are not injective for adversarial names (`x` reference 2 versus
// `x-2` reference 1, or definition `reference-x` versus reference `x`) and can
// also collide with author-provided ids.
function footnoteDefId(name) {
  return 'footnote-' + name;
}

function footnoteRefId(name, index) {
  return index === 1
    ? 'footnote-reference-' + name
    : 'footnote-reference-' + name + '-' + index;
}

function allocateDocumentId(preferred, allocatedIds) {
  let id = preferred;
  let suffix = 2;
  while (allocatedIds.has(id)) {
    id = preferred + '-' + suffix++;
  }
  allocatedIds.add(id);
  return id;
}

function resolveFootnotes(ast, sources, warnings, reachableFootnotes) {
  const definitions = Object.create(null);
  const allocatedIds = new Set();
  const definitionContexts = new WeakMap();
  let footnotesBlockCount = 0;

  function reserveIds(node, context) {
    if (!context.live) return;
    if (staticElementName(node) !== null) {
      for (const attr of node.attrs || []) {
        if (isStringIdAttribute(attr)) {
          allocatedIds.add(attr.val);
        }
      }
    }
  }

  // Preserve validation order across all definitions, but reserve IDs only in
  // the main document and reached bodies. Dead notes cannot rename live anchors.
  let definitionDepth = 0;
  walkDocumentContent(
    ast,
    function (node, replace, control, context) {
      if (definitionDepth === 0) reserveIds(node, context);
      if (node.type === 'Footnotes') {
        definitionDepth++;
        footnotesBlockCount++;
        if (footnotesBlockCount > 1) {
          error(
            'DUPLICATE_FOOTNOTES_BLOCK',
            'Only one footnotes block is allowed per document',
            node,
            sources,
          );
        }
        for (const def of node.definitions) {
          if (!/^[a-zA-Z0-9_-]+$/.test(def.name)) {
            error(
              'INVALID_FOOTNOTE_NAME',
              "Footnote name '" +
                def.name +
                "' contains invalid characters (only a-z, A-Z, 0-9, -, _ allowed)",
              def,
              sources,
            );
          }
          if (def.name in definitions) {
            error(
              'DUPLICATE_FOOTNOTE',
              "Duplicate footnote '" + def.name + "'",
              def,
              sources,
            );
          }
          definitions[def.name] = def;
          definitionContexts.set(def, footnoteBodyContext(context));
        }
      }
    },
    function (node) {
      if (node.type === 'Footnotes') definitionDepth--;
    },
  );
  for (const definition of reachableFootnotes) {
    walkDocumentContent(
      definition.block,
      function (node, replace, control, context) {
        if (node.type === 'Footnotes') return false;
        reserveIds(node, context);
      },
      null,
      definitionContexts.get(definition),
    );
  }

  // Pass 2: resolve all FootnoteRef nodes (assign numbers, replace with sup>a)
  // This includes refs inside definition content blocks.
  const numberByName = Object.create(null);
  const refCountByName = Object.create(null);
  const defIdByName = Object.create(null);
  const refIdsByName = Object.create(null);
  const numberedNames = [];
  let nextNumber = 1;

  function resolveRef(node, replace) {
    const name = node.name;
    if (!(name in definitions)) {
      error(
        'UNDEFINED_FOOTNOTE',
        "Undefined footnote '" + name + "'",
        node,
        sources,
      );
    }

    if (!(name in numberByName)) {
      numberByName[name] = nextNumber++;
      refCountByName[name] = 0;
      defIdByName[name] = allocateDocumentId(footnoteDefId(name), allocatedIds);
      refIdsByName[name] = [];
      numberedNames.push(name);
    }

    const num = numberByName[name];
    const refIndex = ++refCountByName[name];
    const refId = allocateDocumentId(
      footnoteRefId(name, refIndex),
      allocatedIds,
    );
    refIdsByName[name].push(refId);

    const anchorNode = nodes.tag(node, {
      name: 'a',
      attrs: [
        nodes.attribute(node, 'href', '#' + defIdByName[name]),
        nodes.attribute(node, 'id', refId),
        nodes.attribute(node, 'role', 'doc-noteref'),
      ],
      isInline: true,
      nodes: [nodes.text(node, '[' + num + ']')],
    });

    replace.final(
      nodes.tag(node, {
        name: 'sup',
        isInline: true,
        nodes: [anchorNode],
      }),
    );
  }

  // Resolve refs in main document (skip into Footnotes definitions)
  ast = walkDocumentContent(ast, function before(node, replace) {
    if (node.type === 'FootnoteRef') {
      resolveRef(node, replace);
    }
    if (node.type === 'Footnotes') {
      return false;
    }
  });

  // Resolve definition bodies in the exact order their names first receive a
  // number. Newly reached definitions append to the same queue, so every
  // reachable body is processed once and numeric-looking names cannot be
  // reordered by Object key enumeration.
  for (let index = 0; index < numberedNames.length; index++) {
    const name = numberedNames[index];
    const def = definitions[name];
    if (def && def.block) {
      def.block = walkDocumentContent(
        def.block,
        function (innerNode, innerReplace) {
          if (innerNode.type === 'FootnoteRef') {
            resolveRef(innerNode, innerReplace);
          }
        },
      );
    }
  }

  for (const name in definitions) {
    if (!(name in numberByName)) {
      warn(
        'UNUSED_FOOTNOTE',
        "Footnote '" + name + "' is defined but never referenced",
        definitions[name],
        sources,
        warnings,
      );
    }
  }

  // Pass 3: replace Footnotes node with rendered section
  // All refs are now numbered so ordering is correct regardless of source position
  return walkDocumentContent(ast, function before(node, replace) {
    if (node.type === 'Footnotes') {
      const referenced = numberedNames;

      if (referenced.length === 0) {
        replace.final([]);
        return;
      }

      const listItems = referenced.map(function (name) {
        const def = definitions[name];
        const totalRefs = refCountByName[name];

        const backLinkNodes = [];
        for (let i = 1; i <= totalRefs; i++) {
          const backId = refIdsByName[name][i - 1];
          const label = i === 1 ? '↩' : '↩' + toSuperscript(i);
          backLinkNodes.push(
            nodes.tag(def, {
              name: 'a',
              attrs: [
                nodes.attribute(def, 'href', '#' + backId),
                nodes.attribute(def, 'role', 'doc-backlink'),
              ],
              isInline: true,
              nodes: [nodes.text(def, label)],
            }),
          );
        }

        // Parser-produced footnote bodies carry deferred line separators that
        // the renderer resolves after optional mixin variables are bound. Keep
        // that Block intact so its boundary remains scoped to source content
        // and cannot attach to a generated backlink. Continue accepting the
        // legacy flat shape for callers that construct linker ASTs directly.
        const liContentNodes = def.block
          ? def.block.isFootnoteBody
            ? [def.block]
            : def.block.nodes.slice()
          : [];
        appendItems(liContentNodes, backLinkNodes);

        return nodes.tag(def, {
          name: 'li',
          attrs: [
            nodes.attribute(def, 'id', defIdByName[name]),
            nodes.attribute(def, 'role', 'doc-endnote'),
          ],
          nodes: liContentNodes,
        });
      });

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
  });
}

function resolveToc(ast, sources, warnings, reachableFootnotes, pendingLabels) {
  const headings = [];
  const tocNodes = [];

  // Collect headings and TOCs in rendered order, including reached endnotes.
  visitProjectedDocument(ast, reachableFootnotes, function (node, context) {
    if (node.type === 'Toc') tocNodes.push(node);
    if (!context.live || context.namespace !== 'html') return;
    const headingName = staticElementName(node);
    if (headingName !== null) {
      if (!/^h[1-6]$/.test(headingName)) return;
      const idAttr = node.attrs && node.attrs.find(isIdAttribute);
      // Duplicate-id linting sees every string id, while TOC links need a
      // nonempty fragment without ASCII whitespace.
      if (!idAttr || !isUsableIdAttribute(idAttr)) return;

      headings.push({
        level: Number(headingName[1]),
        id: idAttr.val,
        node,
        context,
      });
    }
  });

  completeReferenceLabels(
    pendingLabels,
    reachableFootnotes,
    headings.length > 0,
  );
  for (const heading of headings) {
    const body = heading.node.block;
    heading.text =
      (body &&
        extractTocText(
          headingMarkup(body, heading.context, reachableFootnotes.length > 0),
          heading.context,
        )) ||
      escapeText(heading.id);
  }

  const replacements = new Map();
  for (const node of tocNodes) {
    if (headings.length === 0) {
      warn(
        'EMPTY_TOC',
        'toc has no entries: no headings with an explicit id were found',
        node,
        sources,
        warnings,
      );
      replacements.set(node, []);
    } else {
      replacements.set(node, buildTocNav(headings, node));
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

function escapeText(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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
    if (segment && isFootnoteSeparator(child, child.type))
      pending.push({segment});
    else pending.push({node: child, parent});
  }
}

function finishProjectedLine(chunks, segment) {
  const parts = chunks.splice(segment.start);
  if (parts.some((part) => part === null || hasFootnoteContent(part))) {
    if (segment.wroteContent) chunks.push(' ');
    for (const part of parts) chunks.push(part);
    segment.wroteContent = true;
  }
  segment.start = chunks.length;
}

function extractText(body) {
  const chunks = [];
  const pending = [{node: body, parent: htmlContext}];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry.segment) {
      finishProjectedLine(chunks, entry.segment);
      continue;
    }
    const {node, parent} = entry;
    const context = elementContext(node, parent);
    if (node.type === 'BlockComment' || node.type === 'FootnoteRef') continue;
    if (node.type === 'Text') {
      // Generated literal text retains its display value across an HTML-to-
      // attribute projection. Ordinary authored text stays literal here. A
      // later edit to Text.val supersedes the retained display value.
      const literal = node[literalText];
      chunks.push(
        literal && literal.html === node.val ? literal.text : node.val,
      );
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
      node.type === 'InterpolatedTag' ||
      node.type === 'ReferenceLink' ||
      node.type === 'ReferenceImage'
    ) {
      pending.push({node: node.block, parent: context});
    }
  }
  return chunks.join('');
}

function extractTocText(chunks, context) {
  if (!chunks.includes(null))
    return escapeText(headingText(chunks.join(''), context));

  // A marker interrupts an entity without opening or closing HTML syntax,
  // even inside an unquoted alternative. Tokenize with two private-use
  // characters that have identical HTML behavior. Only the generated
  // positions change, so literal and entity-encoded copies survive.
  function project(marker) {
    return headingText(
      chunks.map((chunk) => chunk ?? marker).join(''),
      context,
    );
  }
  let text = project('\ue000');
  if (text.includes('\ue000')) {
    const alternate = project('\ue001');
    text = text.replaceAll('\ue000', (match, offset) =>
      alternate[offset] === '\ue001' ? '' : match,
    );
  }
  return escapeText(text);
}

// Tokenize the heading as one stream. The tokenizer needs the namespace at
// each start tag, before it decides whether a title contains text or markup.
// Keep the same element contexts as the rest of the linker, including foreign
// br and img elements, rather than applying HTML tree repair to the AST.
function headingText(markup, inheritedContext) {
  let text = '';
  const contexts = [inheritedContext];
  function characters(token) {
    if (contexts.at(-1).childrenLive) text += token.chars;
  }
  function updateNamespace() {
    const mode = nodes.childNamespaceMode(contexts.at(-1));
    tokenizer.inForeignNode = mode !== 'html' && mode !== 'math-text';
  }
  const tokenizer = new Tokenizer(
    {},
    {
      onCharacter: characters,
      onWhitespaceCharacter: characters,
      onNullCharacter() {
        if (tokenizer.inForeignNode) characters({chars: '\uFFFD'});
      },
      onComment() {},
      onDoctype() {},
      onEof() {},
      onStartTag({tagName: name, attrs, selfClosing}) {
        const node = {
          type: 'Tag',
          name,
          attrs: attrs.map(({name, value}) => ({name, val: value})),
        };
        const context = elementContext(node, contexts.at(-1));
        if (context.namespace === 'html') {
          if (context.live) {
            if (name === 'br') text += ' ';
            if (name === 'img')
              text += attrs.find((a) => a.name === 'alt')?.value || '';
          }
          if (htmlVoid[name]) return;
          if (name === 'title' || name === 'textarea')
            tokenizer.state = TokenizerMode.RCDATA;
          else if (name === 'script')
            tokenizer.state = TokenizerMode.SCRIPT_DATA;
          else if (
            ['style', 'xmp', 'iframe', 'noembed', 'noframes'].includes(name)
          )
            tokenizer.state = TokenizerMode.RAWTEXT;
          else if (name === 'plaintext')
            tokenizer.state = TokenizerMode.PLAINTEXT;
        } else if (selfClosing) return;
        contexts.push(context);
        updateNamespace();
      },
      onEndTag({tagName}) {
        const index = contexts.findLastIndex(
          (context) => context.name === tagName,
        );
        if (index > 0) {
          contexts.length = index;
          updateNamespace();
        }
      },
    },
  );
  tokenizer.write(markup, true);
  return text;
}

// Raw markup may leave the tokenizer inside a quoted attribute when a
// structured element starts. Preserve the original tag spelling and every
// attribute, including class coalescing and boolean attributes.
function headingMarkup(body, inheritedContext, hasFootnotes) {
  const chunks = [];
  const write = (value) => chunks.push(value);
  const pending = [{node: body, parent: inheritedContext}];
  while (pending.length) {
    const entry = pending.pop();
    if (entry.close) {
      write(entry.close);
      continue;
    }
    if (entry.segment) {
      finishProjectedLine(chunks, entry.segment);
      continue;
    }
    if (entry.comment !== undefined) {
      const value = chunks.splice(entry.comment).join('');
      write('<!--' + sanitizeCommentContent(value) + '-->');
      continue;
    }
    const {node, parent} = entry;
    if (node.type === 'Comment' || node.type === 'BlockComment') {
      if (node.buffer) {
        pending.push({comment: chunks.length});
        write(node.val || '');
        if (node.type === 'BlockComment' && node.block)
          pending.push({node: node.block, parent});
      }
      continue;
    }
    if (node.type === 'Text') {
      write(node.val);
      continue;
    }
    if (node.type === 'Block' || node.type === 'NamedBlock') {
      scheduleBlock(node, parent, pending, chunks);
      continue;
    }
    const name = staticElementName(node);
    if (name !== null) {
      const context = elementContext(node, parent);
      const spelling = node.type === 'Tag' ? node.name : node.expr;
      write('<' + spelling);
      emitAttributes(node.attrs || [], (attr) => String(attr.val), write);
      if (context.namespace === 'html' && htmlVoid[name]) {
        write('>');
        continue;
      }
      if (
        context.namespace === 'svg' &&
        (node.selfClosing || compactSvg[name]) &&
        (!node.block ||
          (node.block.type === 'Block' &&
            node.block.nodes.every(
              (child) => child.type === 'Footnotes' && !hasFootnotes,
            )))
      ) {
        write(' />');
        continue;
      }
      write('>');
      pending.push({close: '</' + spelling + '>'});
      if (node.block) pending.push({node: node.block, parent: context});
    } else if (
      node.type === 'ReferenceLink' ||
      node.type === 'ReferenceImage'
    ) {
      pending.push({node: node.block, parent});
    } else if (hasLabelContent(node, hasFootnotes)) {
      // Rendered markers whose text is omitted still separate HTML tokens.
      write(null);
    }
  }
  return chunks;
}

function buildTocNav(headings, tocNode) {
  const items = buildTocItems(headings, 0, headings.length, tocNode);

  const ol = nodes.tag(tocNode, {
    name: 'ol',
    nodes: items,
  });

  return nodes.tag(tocNode, {
    name: 'nav',
    attrs: [
      nodes.attribute(tocNode, 'role', 'doc-toc'),
      nodes.attribute(tocNode, 'aria-label', 'Table of contents'),
    ],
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

    // Build the <a> link
    const link = nodes.tag(tocNode, {
      name: 'a',
      attrs: [nodes.resolvedAttribute(tocNode, 'href', '#' + heading.id)],
      isInline: true,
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
