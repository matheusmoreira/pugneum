const walk = require('pugneum-walker');
const diagnostics = require('./diagnostics');
const nodes = require('./nodes');

const DEFAULT_MAX_DEPTH = 256;

function assemble(ast, options) {
  return linkInner(ast, options, createState(options), 0);
}

function validateRoot(ast, sources) {
  if (
    ast === null ||
    typeof ast !== 'object' ||
    Array.isArray(ast) ||
    ast.type !== 'Block'
  ) {
    diagnostics.error(
      'INVALID_AST',
      'The top level element should always be a block',
      ast,
      sources,
    );
  }
  if (!Array.isArray(ast.nodes)) {
    diagnostics.error(
      'INVALID_AST',
      'The top level block should always contain a nodes array',
      ast,
      sources,
    );
  }
}

// Inheritance bookkeeping is needed only while one tree is being assembled.
// Keep it off public AST nodes so the linked result remains a serializable tree
// instead of exposing a repeated ancestry graph through enumerable metadata.
function createState(options) {
  return {
    compilation: options.compilationContext,
    declaredBlocks: new WeakMap(),
    slotSummaries: new WeakMap(),
    slotParents: new WeakMap(),
    extendedTrees: new WeakSet(),
    maxDepth:
      options.maxLinkDepth === undefined
        ? DEFAULT_MAX_DEPTH
        : options.maxLinkDepth,
  };
}

function linkInner(ast, options, state, depth) {
  const sources = diagnostics.sources(options);
  validateRoot(ast, sources);
  // Each physical AST is copied at its ownership boundary. FileReference.ast
  // values stay deferred until their own linkInner call, so the same child AST
  // can safely be used at multiple include/extends sites without preserving an
  // alias between rendered occurrences.
  ast = cloneOwnedAst(ast, state, diagnostics.context(ast, sources));
  let extendsNode = null;
  if (ast.nodes.length) {
    const hasExtends = ast.nodes[0].type === 'Extends';
    checkExtendPosition(ast, hasExtends, sources);
    if (hasExtends) {
      extendsNode = ast.nodes[0];
      assertLinkEdge(depth, state.maxDepth, extendsNode, sources);
      ast.nodes.shift();
    }
  }
  ast = applyIncludes(ast, options, state, depth);
  if (extendsNode) {
    const declarations = [];
    const expectedBlocks = [];
    ast.nodes.forEach(function addNode(node) {
      if (node.type === 'NamedBlock') {
        expectedBlocks.push(node);
      } else if (node.type === 'Block') {
        node.nodes.forEach(addNode);
      } else if (node.type === 'Mixin' && node.call === false) {
        declarations.push(node);
      } else if (node.type === 'References') {
        declarations.push(node);
      } else {
        diagnostics.error(
          'UNEXPECTED_NODES_IN_EXTENDING_ROOT',
          'Only named blocks, mixins, and references can appear at the top level of an extending template',
          node,
          sources,
        );
      }
    });

    // Validate expected blocks BEFORE mutating parent via extend()
    const parent = linkInner(extendsNode.file.ast, options, state, depth + 1);
    const parentDeclaredBlocks = state.declaredBlocks.get(parent);
    for (const expectedBlock of expectedBlocks) {
      if (
        !Object.prototype.hasOwnProperty.call(
          parentDeclaredBlocks,
          expectedBlock.name,
        )
      ) {
        diagnostics.error(
          'UNEXPECTED_BLOCK',
          'Unexpected block ' + expectedBlock.name,
          expectedBlock,
          sources,
        );
      }
    }

    extend(parent, expectedBlocks, sources, state);
    parent.nodes = declarations.concat(parent.nodes);
    invalidateSlotSummary(parent, state);
    state.declaredBlocks.set(parent, findDeclaredBlocks(parent, state));
    state.extendedTrees.add(parent);
    return parent;
  }
  state.declaredBlocks.set(ast, findDeclaredBlocks(ast, state));
  return ast;
}

function findDeclaredBlocks(ast, state) {
  const definitions = Object.create(null);
  const activeNames = new Set();
  function collect(summary) {
    if (!summary) return;
    const node = summary.block;
    const ownsName = node && !activeNames.has(node.name);
    if (ownsName) activeNames.add(node.name);
    if (ownsName && node.mode === 'replace') {
      definitions[node.name] = definitions[node.name] || [];
      definitions[node.name].push(node);
    }
    for (const child of summary.children) collect(child);
    if (ownsName) activeNames.delete(node.name);
  }
  collect(slotSummary(ast, state));
  return definitions;
}

// Retain only inheritance structure in each owned subtree's summary. Empty
// payloads stay proven empty across include/layout wrappers; single-child
// containers share their child's immutable summary. Invalidation follows owned
// parent links, so composition revisits only changed bodies and their ancestors.
function slotSummary(node, state) {
  if (state.slotSummaries.has(node)) return state.slotSummaries.get(node);
  const children = childSlotSummaries(inheritanceChildren(node), node, state);
  const summary =
    node.type === 'NamedBlock'
      ? {block: node, children}
      : children.length === 0
      ? null
      : children.length === 1
      ? children[0]
      : {children};
  state.slotSummaries.set(node, summary);
  return summary;
}

function childSlotSummaries(nodes, parent, state) {
  const children = [];
  for (const child of nodes) {
    state.slotParents.set(child, parent);
    const summary = slotSummary(child, state);
    if (summary) children.push(summary);
  }
  return children;
}

// Assembly has already resolved Include/Extends and validated syntax. Only
// these structural edges can contain slots; FileReference payloads and mixin
// scopes never belong to the current document's inheritance namespace.
function inheritanceChildren(node) {
  switch (node.type) {
    case 'Block':
    case 'NamedBlock':
      return node.nodes;
    case 'Tag':
    case 'InterpolatedTag':
    case 'BlockComment':
    case 'Filter':
    case 'ReferenceLink':
    case 'ReferenceImage':
    case 'FootnoteRef':
    case 'Given':
      return node.block ? [node.block] : [];
    case 'Footnotes':
      return node.definitions.map((definition) => definition.block);
    default:
      return [];
  }
}

function invalidateSlotSummary(node, state) {
  while (node) {
    state.slotSummaries.delete(node);
    node = state.slotParents.get(node);
  }
}

// Merge the child template's effective inheritance overrides into the parent's
// slots. Only root contributions are operations: nested NamedBlocks in their
// bodies become live slot declarations at their own inserted occurrences.
function extend(parent, overrides, sources, state) {
  let parentBlocks = state.declaredBlocks.get(parent);
  overrides.forEach(function (node) {
    const parentBlockList = parentBlocks[node.name] || [];
    if (!parentBlockList.length) return;
    parentBlockList.forEach(function (parentBlock) {
      // Every effective slot owns its occurrence. Later filters and document
      // resolution mutate subtrees, so sharing node.nodes here would process
      // one occurrence and merely alias the already-resolved result elsewhere.
      const children = cloneAst(
        node.nodes,
        undefined,
        false,
        state.compilation,
        diagnostics.context(node, sources),
        'materializing inheritance block ' + node.name,
      );
      const previous = slotSummary(parentBlock, state).children;
      let summaries = childSlotSummaries(children, parentBlock, state);
      switch (node.mode) {
        case 'append':
          parentBlock.nodes = parentBlock.nodes.concat(children);
          summaries = previous.concat(summaries);
          break;
        case 'prepend':
          parentBlock.nodes = children.concat(parentBlock.nodes);
          summaries = summaries.concat(previous);
          break;
        case 'replace':
          parentBlock.nodes = children;
          break;
        default:
          diagnostics.error(
            'UNKNOWN_BLOCK_MODE',
            "Unknown block mode '" + node.mode + "'",
            node,
            sources,
          );
      }
      state.slotSummaries.set(parentBlock, {
        block: parentBlock,
        children: summaries,
      });
      invalidateSlotSummary(state.slotParents.get(parentBlock), state);
    });
    // An earlier outer contribution can replace old inner slots or introduce
    // additional live occurrences. Later contributions target the current tree.
    parentBlocks = findDeclaredBlocks(parent, state);
  });
}

function assertLinkEdge(depth, maxDepth, node, sources) {
  if (depth >= maxDepth) {
    diagnostics.error(
      'LINK_DEPTH_EXCEEDED',
      `Template inheritance/include chain exceeds maximum depth of ${maxDepth}`,
      node,
      sources,
    );
  }
}

function normalizeTextNewlines(value) {
  return value.replace(/\r\n|\r/g, '\n');
}

function applyIncludes(ast, options, state, depth) {
  // RawInclude is handled in `before` (its content is a leaf string, nothing
  // below it to descend into). Include is handled in `after` so the includer's
  // passed-in `node.block` is fully walked before being yielded into the linked
  // child subtree.
  return walk(
    ast,
    function before(node, replace) {
      if (node.type === 'RawInclude' && node.filters.length === 0) {
        replace.final(nodes.text(node, normalizeTextNewlines(node.file.str)));
      }
    },
    function after(node, replace) {
      if (node.type === 'Include') {
        assertLinkEdge(
          depth,
          state.maxDepth,
          node,
          diagnostics.sources(options),
        );
        // linkInner, not the public entry: the included subtree is linted as
        // part of the final assembled tree, not once per include depth.
        let childAST = linkInner(node.file.ast, options, state, depth + 1);
        if (state.extendedTrees.has(childAST)) {
          childAST = removeBlocks(childAST, state);
        }
        replace.final(applyYield(childAST, node.block, node, options, state));
      }
    },
  );
}

function removeBlocks(ast, state) {
  return walk(ast, function (node, replace) {
    // Mixin declarations/calls own their NamedBlock slots. Only flatten the
    // inheritance wrappers of the included, already-extended document.
    if (node.type === 'Mixin') return false;
    if (node.type === 'NamedBlock') {
      invalidateSlotSummary(node, state);
      replace.revisit(nodes.block(node, node.nodes));
    }
  });
}

// ASTs are arrays/plain records plus Buffer payloads attached to RawInclude
// nodes. structuredClone preserves the graph, but converts those Buffers to
// Uint8Arrays. Clone the AST graph explicitly so binary filters keep receiving
// the loader's Buffer contract while aliases within one copy stay aliases.
function cloneAst(
  value,
  copies,
  deferDependencies,
  compilation,
  location,
  detail,
) {
  if (value === null || typeof value !== 'object') return value;
  copies = copies || new Map();
  if (copies.has(value)) return copies.get(value);

  if (Buffer.isBuffer(value)) {
    if (compilation) {
      compilation.charge(
        'generatedBytes',
        value.length,
        location,
        detail || 'cloning binary AST data',
      );
    }
    const copy = Buffer.from(value);
    copies.set(value, copy);
    return copy;
  }

  if (compilation) {
    compilation.charge(
      'materializedNodes',
      1,
      location,
      detail || 'cloning AST structure',
    );
  }

  const copy = Array.isArray(value)
    ? []
    : Object.create(Object.getPrototypeOf(value));
  copies.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      descriptor.value =
        deferDependencies && value.type === 'FileReference' && key === 'ast'
          ? descriptor.value
          : cloneAst(
              descriptor.value,
              copies,
              deferDependencies,
              compilation,
              location,
              detail,
            );
    }
    Object.defineProperty(copy, key, descriptor);
  }
  return copy;
}

// Clone one physical syntax tree while retaining dependency ASTs as deferred
// inputs. Each dependency is copied independently when its include/extends edge
// is followed, which gives every rendered occurrence single ownership even if
// a direct API caller reuses the same FileReference.ast object.
function cloneOwnedAst(value, state, location) {
  return cloneAst(
    value,
    undefined,
    true,
    state.compilation,
    location,
    'taking ownership of an assembled AST',
  );
}

function applyYield(ast, block, includeNode, options, state) {
  if (!block || !block.nodes.length) return ast;
  let replaced = false;
  ast = walk(ast, null, function (node, replace) {
    if (node.type === 'YieldBlock') {
      invalidateSlotSummary(node, state);
      // Clone per yield site: an included template may contain more than one
      // `yield`; every position gets an independent mutable occurrence.
      replaced = true;
      replace.final(
        nodes.block(node, [
          cloneAst(
            block,
            undefined,
            false,
            options.compilationContext,
            diagnostics.context(includeNode, diagnostics.sources(options)),
            'materializing an include yield',
          ),
        ]),
      );
    }
  });
  if (!replaced) {
    diagnostics.error(
      'MISSING_YIELD',
      'Included template has no yield block but the include passes a block into it',
      includeNode,
      diagnostics.sources(options),
    );
  }
  return ast;
}

function checkExtendPosition(ast, hasExtends, sources) {
  let legitExtendsReached = false;
  walk(ast, function (node) {
    if (node.type === 'Extends') {
      if (hasExtends && !legitExtendsReached) {
        legitExtendsReached = true;
      } else {
        diagnostics.error(
          'EXTENDS_NOT_FIRST',
          'Declaration of template inheritance ("extends") should be the first thing in the file. There can only be one extends statement per file.',
          node,
          sources,
        );
      }
    }
  });
}

assemble.cloneAst = cloneAst;
assemble.DEFAULT_MAX_DEPTH = DEFAULT_MAX_DEPTH;
assemble.validateRoot = validateRoot;

module.exports = assemble;
