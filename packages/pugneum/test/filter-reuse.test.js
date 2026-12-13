'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const filter = require('pugneum-filterer');
const link = require('pugneum-linker');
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

function finalizedText() {
  return filter(parseAt(':text\n  <'), {}).nodes[0];
}

function consumeAsText(block) {
  const doc = parseAt(':outer', 'outer.pg');
  doc.nodes[0].block = block;
  let seen;
  filter(doc, {
    outer: {
      type: 'text',
      filter(input, attrs, {body}) {
        seen = [input, body.line, body.column];
        return input;
      },
    },
  });
  return [render(doc), ...seen];
}

test('a new HTML result supersedes an earlier text result with the same bytes', () => {
  const expected = ['&amp;lt;', '&lt;', 2, 3];
  for (const mode of ['fresh', 'unchanged', 'different', 'same', 'inherited']) {
    const doc = parseAt(':verbatim\n  &lt;');
    const prior = finalizedText();
    if (mode === 'unchanged') doc.nodes[0] = prior;
    else if (mode === 'inherited') Object.setPrototypeOf(doc.nodes[0], prior);
    else if (mode !== 'fresh') {
      if (mode === 'different') doc.nodes[0].block.nodes[0].val = '&gt;';
      doc.nodes[0] = Object.assign(prior, doc.nodes[0]);
    }
    filter(doc, {});
    assert.equal(render(doc), mode === 'different' ? '&gt;' : '&lt;');
    const result = consumeAsText(doc);
    if (mode === 'unchanged') assert.deepEqual(result, ['&lt;', '<', 2, 3]);
    else if (mode === 'different')
      assert.deepEqual(result, ['&amp;gt;', '&gt;', 2, 3]);
    else assert.deepEqual(result, expected, mode);
  }
});

test('nested and include rewrites retire the previous literal interpretation', () => {
  for (const include of [false, true]) {
    const doc = parseAt(
      include ? 'include:verbatim file' : ':verbatim\n  &lt;',
    );
    doc.nodes[0] = Object.assign(finalizedText(), doc.nodes[0]);
    if (include) {
      doc.nodes[0].file.str = '&lt;';
      filter(doc, {});
    }
    assert.deepEqual(consumeAsText(doc), [
      '&amp;lt;',
      '&lt;',
      ...(include ? [1, 1] : [2, 3]),
    ]);
  }
});

test('owned invocation copies can replace frozen output annotations', () => {
  for (const owner of ['assembly', 'syntax']) {
    for (const name of ['text', 'verbatim']) {
      const invocation = finalizedText();
      delete invocation.val;
      Object.assign(invocation, parseAt(':' + name + '\n  &lt;').nodes[0]);
      Object.freeze(invocation);
      const before = Object.getOwnPropertyDescriptors(invocation);
      const doc =
        owner === 'assembly'
          ? link.assemble({type: 'Block', nodes: [invocation]})
          : parseAt(':bring');
      filter(doc, {bring: {type: 'syntax', filter: () => [invocation]}});
      const block = owner === 'assembly' ? doc : doc.nodes[0];
      assert.notEqual(block.nodes[0], invocation);
      assert.equal(render(block), name === 'text' ? '&amp;lt;' : '&lt;');
      const [html, input] = consumeAsText(block);
      assert.deepEqual([html, input], ['&amp;lt;', '&lt;']);
      assert.deepEqual(Object.getOwnPropertyDescriptors(invocation), before);
    }
  }
});

test('projection preserves the current type of a rewritten scalar', () => {
  const root = filter(parseAt(':make'), {
    make: {type: 'pugneum', filter: () => 'p Local'},
  });
  const registry = Object.freeze(filter.sources(root));
  const [first, more] = parseAt(':first\n:more').nodes;
  const prior = finalizedText();
  prior.data = Object.freeze({registry});
  root.nodes.push(first);
  filter(root, {
    first: {
      type: 'syntax',
      filter: () => [prior, Object.freeze({type: 'Text', val: ''})],
    },
  });
  first.nodes.pop();
  const [node] = first.nodes;
  Object.assign(node, parseAt(':verbatim\n  &lt;').nodes[0]);
  root.nodes.push(more);
  filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
  assert.equal(first.nodes[0], node);
  assert.equal(node.data.registry, filter.sources(root));
  assert.equal(node.data.registry[more.filename], 'p More');
  assert.deepEqual(consumeAsText(first), ['&amp;lt;', '&lt;', 2, 3]);
});

test('locked scalar annotations fail before callbacks and a later error restores them', () => {
  for (const mode of ['literalText', 'scalarBody', 'rollback']) {
    const doc = parseAt(':replace\n  &lt;\n:late');
    const node = Object.assign(finalizedText(), doc.nodes[0]);
    doc.nodes[0] = node;
    if (mode !== 'rollback')
      Object.defineProperty(node, Symbol.for('pugneum.' + mode), {
        configurable: false,
      });
    const before = Object.getOwnPropertyDescriptors(node);
    let calls = 0;
    const run = () =>
      filter(doc, {
        replace: {
          type: 'html',
          filter(input) {
            calls++;
            return input;
          },
        },
        late: {
          type: 'text',
          filter() {
            throw Error('stop');
          },
        },
      });
    assert.throws(run, {
      code:
        mode === 'rollback' ? 'PUGNEUM:FILTER_ERROR' : 'PUGNEUM:INVALID_AST',
    });
    assert.equal(calls, mode === 'rollback' ? 1 : 0);
    assert.deepEqual(Object.getOwnPropertyDescriptors(node), before);
  }
});
