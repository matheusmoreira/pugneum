'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const filter = require('pugneum-filterer');
const link = require('pugneum-linker');
const render = require('pugneum-renderer');

const block = (...nodes) => ({type: 'Block', nodes});
const parseAt = (source, filename = 'host.pg') =>
  parse(lex(source, {filename}), {filename});
const make = (source) =>
  filter(parseAt(':make'), {make: {type: 'pugneum', filter: () => source}});

test('only an unchanged scalar keeps its input filename across public stages', () => {
  for (const mode of ['unchanged', 'fresh', 'independent', 'edited']) {
    const source = 'mixin local\n  p Target';
    const target = make(source);
    const key = target.nodes[0].filename;
    const override = 'p Override';
    const options = {filename: 'host.pg', sources: {[key]: override}};
    const prior = parseAt(':text\n  Scalar', 'holder.pg');
    prior.nodes[0].block.nodes[0].filename = key;
    filter(prior, {}, options);
    const node = prior.nodes[0];
    if (mode !== 'unchanged') node.val = 'Edited';
    if (mode === 'fresh') prior.nodes[0] = {...node};
    if (mode === 'independent')
      prior.nodes.push({type: 'Text', filename: key, val: ''});
    const reserved = mode === 'unchanged' || mode === 'independent';
    const expected = reserved ? source : override;
    const name = reserved ? key + ' [fragment 2]' : key;
    const declaration = target.nodes[0].nodes[0];
    declaration.block = parseAt(':probe', key);
    const doc = block(prior, target);
    const seen = [];
    filter(
      doc,
      {
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push([attrs.filename, invocation.filename, invocation.source]);
            return invocation.source;
          },
        },
      },
      options,
    );
    assert.deepEqual(seen, [[name, name, expected]], mode);
    for (const stage of [render, link.resolve]) {
      const warnings = [];
      stage(doc, {...options, warnings});
      assert.deepEqual(
        warnings.map((warning) => [warning.filename, warning.source]),
        [[name, expected]],
        mode,
      );
    }
    doc.nodes.push(...parseAt('+local').nodes);
    for (const tree of [doc, link.resolve(doc, options)])
      assert.equal(render(tree, options), node.val + expected, mode);
  }
});

test('an include reserves its visible data path while the edge is live', () => {
  for (const first of [true, false]) {
    for (const mode of ['own', 'shadow', 'accessor', 'inherited']) {
      const include = 'include:echo data.txt';
      const doc = parseAt(first ? include + '\n:end' : ':end\n' + include);
      const file = doc.nodes[first ? 0 : 1].file;
      const key = `<filter end output #1 from host.pg:${first ? 2 : 1}:1>`;
      const prototype = Object.create({fullPath: key});
      Object.setPrototypeOf(file, prototype);
      file.raw = Buffer.from('Hello');
      let reads = 0;
      if (mode === 'own') file.fullPath = key;
      if (mode === 'shadow') prototype.fullPath = 'elsewhere.txt';
      if (mode === 'accessor')
        Object.defineProperty(prototype, 'fullPath', {
          get() {
            reads++;
            return 'elsewhere.txt';
          },
        });
      const seen = {};
      filter(doc, {
        end: {type: 'pugneum', filter: () => ':probe'},
        probe: {
          type: 'text',
          filter(_, attrs) {
            if (!first) assert.equal(reads, 0);
            seen.generated = attrs.filename;
            return attrs.filename;
          },
        },
        echo: {
          type: 'text',
          binary: true,
          filter(bytes, attrs) {
            seen.physical = attrs.filename;
            return bytes.toString();
          },
        },
      });
      const matches = mode === 'own' || mode === 'inherited';
      assert.equal(reads, mode === 'accessor' ? 1 : 0);
      assert.equal(seen.physical, matches ? key : 'elsewhere.txt', mode);
      assert.equal(
        seen.generated,
        matches && !first ? key.replace('#1', '#2') : key,
        mode,
      );
    }
  }
});

test('scalar reservations reuse the accepted Text value', () => {
  for (const stage of [render, link.resolve, filter]) {
    for (const edited of [false, true]) {
      const target = make('mixin local\n  p Target');
      const key = target.nodes[0].filename;
      const prior = parseAt(':text\n  Scalar', 'holder.pg');
      prior.nodes[0].block.nodes[0].filename = key;
      filter(prior, {});
      const doc = block(prior, target);
      const warnings = [];
      const options = {
        filename: 'host.pg',
        sources: {[key]: 'override'},
        warnings,
      };
      let reads = 0;
      Object.defineProperty(prior.nodes[0], 'val', {
        get() {
          reads++;
          return edited ? 'Edited' : 'Scalar';
        },
      });
      if (stage === filter) {
        target.nodes[0].nodes[0].block = parseAt(':probe', key);
        filter(
          doc,
          {
            probe: {
              type: 'text',
              filter(_, attrs, {invocation}) {
                assert.equal(reads, 1);
                warnings.push(invocation);
                return '';
              },
            },
          },
          options,
        );
      } else stage(doc, options);
      // The renderer visits the original Text after validating it, and
      // filtering validates again after rewriting the invocation.
      assert.equal(reads, stage === link.resolve ? 1 : 2);
      assert.equal(warnings[0].filename, edited ? key : key + ' [fragment 2]');
    }
  }
});
