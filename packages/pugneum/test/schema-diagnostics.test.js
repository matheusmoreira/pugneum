'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const walk = require('pugneum-walker');
const render = require('pugneum-renderer');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const filter = require('pugneum-filterer');
const link = require('pugneum-linker');

test('failed linker preflight retains physical filenames accepted before the failure', () => {
  function generated(source) {
    const options = {filename: 'foreign.pg'};
    return filter(parse(lex(':seed', options), options), {
      seed: {type: 'pugneum', filter: () => source},
    });
  }
  for (const malformed of [false, true]) {
    for (const failingFirst of [false, true]) {
      const first = generated('p First');
      const second = generated('p @[missing]');
      const filename = first.nodes[0].filename;
      assert.equal(second.nodes[0].filename, filename);
      const physical = parse(lex('p Physical', {filename}), {filename});
      if (malformed) {
        let paragraph;
        walk(second, (node) => {
          if (node.type === 'Tag' && node.name === 'p') paragraph = node;
        });
        paragraph.attrs = [{name: 'title', val: false}];
      }
      const ast = {
        type: 'Block',
        nodes: [
          physical,
          ...(failingFirst ? [second, first] : [first, second]),
        ],
      };
      assert.throws(
        () => link.resolve(ast, {sources: {[filename]: 'p Physical'}}),
        (failure) => {
          assert.equal(
            failure.code,
            malformed ? 'PUGNEUM:INVALID_AST' : 'PUGNEUM:UNDEFINED_REFERENCE',
          );
          assert.equal(failure.source, 'p @[missing]');
          assert.equal(
            failure.filename,
            filename + (failingFirst ? ' [fragment 2]' : ' [fragment 3]'),
          );
          return true;
        },
      );
      assert.equal(first.nodes[0].filename, filename);
      assert.equal(second.nodes[0].filename, filename);
    }
  }
});

test('shared records report the location accepted for their failing schema role', () => {
  for (const consume of [walk.validate, render]) {
    const shared = {
      type: 'Tag',
      name: 'span',
      attrs: [],
      block: {type: 'Block', nodes: []},
      val: false,
    };
    const reads = {};
    for (const [field, values] of [
      ['filename', ['structural.pg', 'attribute.pg']],
      ['line', [2, 4]],
      ['column', [3, 7]],
    ]) {
      reads[field] = 0;
      Object.defineProperty(shared, field, {
        get() {
          assert.ok(
            reads[field] < 2,
            'coordinate read twice in one occurrence',
          );
          return values[reads[field]++];
        },
      });
    }
    const ast = {
      type: 'Block',
      nodes: [
        shared,
        {
          type: 'Tag',
          name: 'p',
          attrs: [shared],
          block: {type: 'Block', nodes: []},
        },
      ],
    };
    const source = 'one\ntwo\nthree\nfour';
    assert.throws(
      () => consume(ast, {sources: {'attribute.pg': source}}),
      (failure) => {
        assert.match(failure.code, /(?:^|:)INVALID_AST$/);
        assert.equal(failure.filename, 'attribute.pg');
        assert.equal(failure.line, 4);
        assert.equal(failure.column, 7);
        assert.match(failure.message, /\.nodes\[1\]\.attrs\[0\]\.val/);
        if (consume === render) assert.equal(failure.source, source);
        return true;
      },
    );
    assert.deepEqual(reads, {filename: 2, line: 2, column: 2});
  }
});

test('mixin parameter coordinates are optional diagnostic hints, not validated metadata', () => {
  for (const mode of ['data', 'getter', 'throwing', 'absent']) {
    for (const consume of [walk.validate, render]) {
      const parameter = {name: 'value'};
      let metadataReads = 0;
      for (const [field, value] of [
        ['filename', 'foreign.pg'],
        ['line', 83],
        ['column', 12],
      ]) {
        if (mode === 'absent') continue;
        Object.defineProperty(
          parameter,
          field,
          mode !== 'data'
            ? {
                get() {
                  metadataReads++;
                  if (mode === 'throwing')
                    throw new Error('parameter ' + field + ' unavailable');
                  return value;
                },
              }
            : {value},
        );
      }
      const declaration = {
        type: 'Mixin',
        name: 'example',
        call: false,
        args: [parameter],
        block: {type: 'Block', nodes: []},
        filename: 'main.pg',
        line: 3,
        column: 2,
      };
      const sources = {
        'foreign.pg': 'Parameter source',
        'main.pg': 'Declaration source',
      };
      consume(declaration, {sources});
      assert.equal(metadataReads, 0);
      parameter.name = 42;
      const ownLocation = mode === 'data' || mode === 'getter';
      assert.throws(
        () => consume(declaration, {sources}),
        (failure) => {
          assert.match(failure.code, /(?:^|:)INVALID_AST$/);
          assert.equal(
            failure.filename,
            ownLocation ? 'foreign.pg' : 'main.pg',
          );
          assert.equal(failure.line, ownLocation ? 83 : 3);
          assert.equal(failure.column, ownLocation ? 12 : 2);
          if (consume === render)
            assert.equal(failure.source, sources[failure.filename]);
          assert.match(failure.message, /\.args\[0\]\.name/);
          return true;
        },
      );
      assert.equal(
        metadataReads,
        mode === 'getter' || mode === 'throwing' ? 3 : 0,
      );
    }
  }
});
