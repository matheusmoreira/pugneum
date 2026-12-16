'use strict';

// Helper: minimal Block wrapper
function block(nodes) {
  return {type: 'Block', nodes: nodes, line: 1, filename: 'test'};
}

// Helper: Tag node
function tag(name, attrs, children, opts) {
  return Object.assign(
    {
      type: 'Tag',
      name: name,
      attrs: attrs || [],
      attributeBlocks: [],
      block: block(children || []),
      isInline: false,
      line: 1,
      column: 1,
      filename: 'test',
    },
    opts,
  );
}

// Helper: Text node
function text(val) {
  return {type: 'Text', val: val, line: 1, column: 1, filename: 'test'};
}

function comment(val, buffer, children) {
  const node = {
    type: children === undefined ? 'Comment' : 'BlockComment',
    val,
    buffer,
    line: 1,
    filename: 'test',
  };
  if (children !== undefined) node.block = block(children);
  return node;
}

function given(name, children) {
  return {
    type: 'Given',
    name,
    block: block(children || []),
    line: 1,
    column: 1,
    filename: 'test',
  };
}

function footnoteBody(nodes) {
  return Object.assign(block(nodes), {isFootnoteBody: true});
}

function footnoteSeparator() {
  return Object.assign(text(' '), {isFootnoteSeparator: true});
}

// Helper: NamedBlock node
function namedBlock(name, mode, nodes) {
  return {
    type: 'NamedBlock',
    name: name,
    mode: mode,
    nodes: nodes || [],
    line: 1,
    column: 1,
    filename: 'test',
  };
}

function mixinBlock() {
  return {type: 'MixinBlock', line: 1, column: 1, filename: 'test'};
}

// Helper: Mixin definition node
function mixinDef(name, args, body, opts) {
  return Object.assign(
    {
      type: 'Mixin',
      name: name,
      args: args || [],
      block: block(body || []),
      call: false,
      usesNamedBlocks: false,
      usesUnnamedBlock: false,
      line: 1,
      column: 1,
      filename: 'test',
    },
    opts,
  );
}

// Helper: Mixin call node
function mixinCall(name, args, children, opts) {
  return Object.assign(
    {
      type: 'Mixin',
      name: name,
      args: args || [],
      block: children ? block(children) : null,
      call: true,
      attrs: [],
      attributeBlocks: [],
      line: 2,
      column: 1,
      filename: 'test',
    },
    opts,
  );
}

// Helper: variable node
function variable(name) {
  return {type: 'Variable', name: name, line: 1, column: 1, filename: 'test'};
}

// Helper: attribute
function attr(name, val, line) {
  return {name: name, val: val, line: line || 1, column: 1};
}

module.exports = {
  block,
  tag,
  text,
  comment,
  given,
  footnoteBody,
  footnoteSeparator,
  namedBlock,
  mixinBlock,
  mixinDef,
  mixinCall,
  variable,
  attr,
};
