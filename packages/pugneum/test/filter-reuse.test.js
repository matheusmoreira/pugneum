'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const filter = require('pugneum-filterer');
const render = require('pugneum-renderer');
const walk = require('pugneum-walker');
const pg = require('../');

const parseAt = (source, filename = 'host.pg') =>
  parse(lex(source, {filename}), {filename});

test('syntax can reuse a result after its last live attachment is consumed', () => {
  for (const frozen of [true, false]) {
    const word = {
      type: 'Text',
      val: 'word',
      filename: 'label.pg',
      line: 1,
      column: 1,
    };
    if (frozen) Object.freeze(word);
    const filters = {reuse: {type: 'syntax', filter: () => [word]}};
    const doc = filter(parseAt(':text:reuse'), filters);
    doc.nodes.push(...parseAt(':reuse').nodes);
    assert.equal(render(filter(doc, filters)), 'wordword');
    assert.equal(doc.nodes[1].nodes[0] === word, !frozen);
    for (const count of [1, 2]) {
      const source = ':text:reuse\n'.repeat(count) + ':reuse';
      assert.equal(
        pg.render(source, {filters, warnings: []}),
        'word'.repeat(count + 1),
      );
    }
  }
});

test('live siblings, ancestors and repeated syntax result members stay invalid', () => {
  for (const mode of ['sibling', 'ancestor', 'repeated']) {
    const doc = parseAt(mode === 'sibling' ? ':reuse\n:reuse' : ':reuse');
    const before = structuredClone(doc);
    const word = {type: 'Text', val: 'word'};
    const nodes =
      mode === 'ancestor' ? [doc] : mode === 'repeated' ? [word, word] : [word];
    assert.throws(
      () => filter(doc, {reuse: {type: 'syntax', filter: () => nodes}}),
      {code: 'PUGNEUM:INVALID_FILTER_OUTPUT'},
    );
    assert.deepEqual(doc, before);
    assert.deepEqual(word, {type: 'Text', val: 'word'});
  }
});

test('syntax record ownership follows the containing attachment', () => {
  const make = () =>
    parseAt('mixin card(value)\n  p(title=a) #{value}\n+card(Hi)').nodes;
  for (const role of ['parameter', 'attribute']) {
    for (const live of [true, false]) {
      const [first, second] = [make(), make()];
      if (role === 'parameter') second[0].args[0] = first[0].args[0];
      else second[0].block.nodes[0].attrs[0] = first[0].block.nodes[0].attrs[0];
      const doc = parseAt(live ? ':one\n:two' : ':verbatim:one\n:two');
      const run = () =>
        filter(doc, {
          one: {type: 'syntax', filter: () => first},
          two: {type: 'syntax', filter: () => second},
        });
      if (live) assert.throws(run, {code: 'PUGNEUM:INVALID_FILTER_OUTPUT'});
      else assert.equal(render(run()), '<p title="a">Hi</p>'.repeat(2));
    }
  }
});

test('reintroducing a consumed scalar invocation keeps the text promise', () => {
  const doc = parseAt(':text:text\n  <one>\n:reuse');
  const inner = doc.nodes[0].block.nodes[0];
  filter(doc, {reuse: {type: 'syntax', filter: () => [inner]}});
  assert.equal(doc.nodes[1].nodes[0], inner);
  assert.equal(render(doc), '&lt;one&gt;&lt;one&gt;');
  walk.validate(doc, {allowAliases: false});
});

test('a later failure rolls back reintroduced syntax and permits a retry', () => {
  const doc = parseAt(':text:reuse\n:reuse\n:late');
  const before = structuredClone(doc);
  const word = {type: 'Text', val: 'word'};
  let fail = true;
  const run = () =>
    filter(doc, {
      reuse: {type: 'syntax', filter: () => [word]},
      late: {
        type: 'text',
        filter() {
          if (fail) throw Error('late failure');
          return 'ok';
        },
      },
    });
  assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR', message: /late failure/});
  assert.deepEqual(doc, before);
  assert.deepEqual(word, {type: 'Text', val: 'word'});
  fail = false;
  assert.equal(render(run()), 'wordwordok');
  assert.equal(doc.nodes[1].nodes[0], word);
});
