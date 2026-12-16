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

test('syntax inherits the surviving body of a consumed invocation', () => {
  for (const split of [true, false]) {
    for (const override of [true, false]) {
      const doc = parseAt(':verbatim:text\n  hello');
      const input = doc.nodes[0].block.nodes[0];
      const body = parseAt('p Right');
      Object.setPrototypeOf(input, {block: body});
      if (split) filter(doc, {});
      const [reuse] = parseAt(':reuse').nodes;
      doc.nodes.push(reuse);
      filter(doc, {
        reuse: {
          type: 'syntax',
          filter() {
            const tag = Object.assign(Object.create(input), {
              type: 'Tag',
              name: 'section',
              attrs: [],
              attributeBlocks: [],
            });
            if (override) tag.block = parseAt('p Own');
            return [tag];
          },
        },
      });
      assert.equal(input.block, body);
      assert.equal(
        render(doc),
        override
          ? 'hello<section><p>Own</p></section>'
          : 'hello<section><p>Right</p></section>',
      );
    }
  }
});

function rebuiltTags(input, reverse) {
  Object.assign(input, parseAt('p B').nodes[0]);
  const next = Object.assign(Object.create(input), {
    block: parseAt('| C'),
    attrs: [],
    attributeBlocks: [],
  });
  return reverse ? [next, input] : [input, next];
}

test('a rebuilt tag supplies its name in either sibling order', () => {
  for (const split of [true, false]) {
    for (const reverse of [false, true]) {
      const doc = parseAt(':verbatim:text\n  A');
      const input = doc.nodes[0].block.nodes[0];
      if (split) filter(doc, {});
      doc.nodes.push(...parseAt(':reuse').nodes);
      filter(doc, {
        reuse: {type: 'syntax', filter: () => rebuiltTags(input, reverse)},
      });
      walk.validate(doc, {allowAliases: false});
      assert.equal(
        render(doc),
        reverse ? 'A<p>C</p><p>B</p>' : 'A<p>B</p><p>C</p>',
      );
    }
  }
});

test('a rebuilt tag shadows a deeper name when syntax is copied', () => {
  const input = parseAt(':text\n  A').nodes[0];
  Object.setPrototypeOf(input, {name: 'em'});
  const filters = {
    first: {type: 'syntax', filter: () => [input]},
    reuse: {
      type: 'syntax',
      filter() {
        const nodes = rebuiltTags(input, true);
        Object.freeze(nodes[0]);
        return nodes;
      },
    },
  };
  assert.equal(
    pg.render(':verbatim:first\n:reuse', {filters}),
    'A<p>C</p><p>B</p>',
  );
});

test('a rebuilt tag inherits an untouched name after input cleanup', () => {
  for (const split of [true, false]) {
    const doc = parseAt(':verbatim:text\n  A');
    const input = doc.nodes[0].block.nodes[0];
    Object.setPrototypeOf(input, {name: 'em'});
    if (split) filter(doc, {});
    doc.nodes.push(...parseAt(':reuse').nodes);
    filter(doc, {
      reuse: {
        type: 'syntax',
        filter() {
          const [tag] = parseAt('p B').nodes;
          delete tag.name;
          Object.assign(input, tag);
          const next = Object.create(input);
          Object.assign(next, parseAt('strong C').nodes[0]);
          return [input, next];
        },
      },
    });
    assert.equal(render(doc), 'A<em>B</em><strong>C</strong>');
    assert.equal(Object.hasOwn(input, 'name'), false);
    assert.ok(Object.keys(doc.nodes[1].nodes[0]).includes('name'));
  }
});

test('spreading a rewritten invocation skips retired inputs', () => {
  const doc = parseAt(':verbatim:text\n  A\n:reuse');
  const input = doc.nodes[0].block.nodes[0];
  Object.setPrototypeOf(input, {
    get name() {
      assert.fail('a text result has no name');
    },
  });
  filter(doc, {reuse: {type: 'syntax', filter: () => [{...input}]}});
  assert.equal(render(doc), 'AA');
  for (const key of ['name', 'attrs', 'block'])
    assert.equal(Object.hasOwn(doc.nodes[1].nodes[0], key), false, key);
});

test('a reused attribute can supply the same name as its old invocation', () => {
  const doc = parseAt(':verbatim:text\n  A\n:reuse');
  const input = doc.nodes[0].block.nodes[0];
  filter(doc, {
    reuse: {
      type: 'syntax',
      filter() {
        // An attribute has no type discriminator. The name is a new write
        // even when its spelling matches the old filter name.
        Object.assign(input, {name: 'text', val: 'One'});
        const [first, second] = parseAt('p\np').nodes;
        first.attrs.push(Object.assign(Object.create(input), {val: 'Two'}));
        second.attrs.push(input);
        return [first, second];
      },
    },
  });
  assert.equal(render(doc), 'A<p text="Two"></p><p text="One"></p>');
  assert.equal(input.name, 'text');
  assert.ok(Object.keys(input).includes('name'));
});

test('a rebuilt name getter runs once per receiver across rollback and retry', () => {
  const doc = parseAt(':verbatim:text\n  A\n:reuse\n:late');
  const input = doc.nodes[0].block.nodes[0];
  const before = Object.getOwnPropertyDescriptors(input);
  const seen = [];
  let fail = true;
  const run = () =>
    filter(doc, {
      reuse: {
        type: 'syntax',
        filter() {
          const [next, tag] = rebuiltTags(input, true);
          Object.defineProperty(tag, 'name', {
            get() {
              seen.push(
                this === next ? 'next' : this === tag ? 'tag' : 'other',
              );
              return 'p';
            },
          });
          return [next, tag];
        },
      },
      late: {
        type: 'text',
        filter() {
          if (fail) throw Error('late');
          return '';
        },
      },
    });
  assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR', message: /late/});
  assert.deepEqual(Object.getOwnPropertyDescriptors(input), before);
  fail = false;
  assert.equal(render(run()), 'A<p>C</p><p>B</p>');
  assert.deepEqual(seen, ['next', 'tag', 'next', 'tag']);
});

test('syntax captures surviving schema getters once on the derived record', () => {
  const doc = parseAt(':verbatim:text\n  hello\n:reuse');
  const [outer, reuse] = doc.nodes;
  const input = outer.block.nodes[0];
  const tag = Object.assign(Object.create(input), {type: 'Tag'});
  const values = {
    name: 'section',
    attrs: [{name: 'title', val: 'Kept'}],
    block: parseAt('p Right'),
  };
  const seen = new Set();
  const provider = {
    get unrelated() {
      assert.fail('application getter was read');
    },
  };
  for (const [key, value] of Object.entries(values))
    Object.defineProperty(provider, key, {
      get() {
        assert.equal(this, tag);
        assert.equal(seen.has(key), false);
        seen.add(key);
        return value;
      },
    });
  Object.setPrototypeOf(input, provider);
  tag.metadata = values;
  filter(doc, {reuse: {type: 'syntax', filter: () => [tag]}});
  const [copy] = reuse.nodes;
  assert.deepEqual(seen, new Set(Object.keys(values)));
  assert.equal(copy.block, copy.metadata.block);
  assert.equal(copy.attrs, copy.metadata.attrs);
  assert.equal(
    render(doc),
    'hello<section title="Kept"><p>Right</p></section>',
  );
});

test('syntax requires a live inherited body and rolls back a failed lookup', () => {
  const doc = parseAt(':verbatim:text\n  hello\n:reuse');
  const [outer, reuse] = doc.nodes;
  const input = outer.block.nodes[0];
  const provider = {};
  Object.setPrototypeOf(input, provider);
  const before = Object.getOwnPropertyDescriptors(input);
  const tag = Object.assign(Object.create(input), {
    type: 'Tag',
    name: 'section',
    attrs: [],
  });
  const run = () => filter(doc, {reuse: {type: 'syntax', filter: () => [tag]}});
  assert.throws(run, {
    code: 'PUGNEUM:INVALID_FILTER_OUTPUT',
    message: /\.block/,
  });
  assert.equal(outer.type, 'Filter');
  assert.equal(reuse.type, 'Filter');
  assert.deepEqual(Object.getOwnPropertyDescriptors(input), before);
  provider.block = parseAt('p Right');
  assert.equal(render(run()), 'hello<section><p>Right</p></section>');
});

test('a consumed structured result exposes its inherited text value', () => {
  const doc = parseAt(':verbatim:first\n:reuse');
  const input = doc.nodes[0].block.nodes[0];
  input.val = 'stale';
  Object.setPrototypeOf(input, {val: 'live'});
  filter(doc, {
    first: {type: 'syntax', filter: () => [{type: 'Text', val: 'first'}]},
    reuse: {
      type: 'syntax',
      filter: () => [Object.assign(Object.create(input), {type: 'Text'})],
    },
  });
  assert.equal(input.val, 'live');
  assert.equal(render(doc), 'firstlive');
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

test('the last rewrite controls cleanup when a consumed invocation returns', () => {
  for (const last of ['syntax', 'text']) {
    const doc = parseAt(':verbatim:first\n:reuse\n:late');
    const before = structuredClone(doc);
    const inner = doc.nodes[0].block.nodes[0];
    const descriptors = Object.getOwnPropertyDescriptors(inner);
    const text = {type: 'text', filter: () => '<text>'};
    const syntax = {
      type: 'syntax',
      filter: () => [{type: 'Text', val: 'syntax'}],
    };
    const observed = [];
    let fail = true;
    const run = () =>
      filter(doc, {
        first: last === 'text' ? syntax : text,
        reuse: {
          type: 'syntax',
          filter() {
            // The second attachment inherits coordinates again. Undo must
            // still restore the coordinates of the first invocation.
            Object.assign(inner, parseAt(':last').nodes[0], {
              filename: undefined,
              line: undefined,
              column: undefined,
            });
            return [inner];
          },
        },
        last: last === 'text' ? text : syntax,
        late: {
          type: 'text',
          filter() {
            observed.push(
              inner.type === 'Text' ? inner.val : inner.nodes[0].val,
            );
            if (fail) throw Error('after second rewrite');
            return '';
          },
        },
      });
    assert.throws(run, {
      code: 'PUGNEUM:FILTER_ERROR',
      message: /after second rewrite/,
    });
    assert.deepEqual(doc, before);
    assert.equal(doc.nodes[0].block.nodes[0], inner);
    assert.deepEqual(Object.getOwnPropertyDescriptors(inner), descriptors);
    fail = false;
    run();
    const value = last === 'text' ? '<text>' : 'syntax';
    assert.deepEqual(observed, [value, value]);
    assert.equal(doc.nodes[1].nodes[0], inner);
    assert.deepEqual(
      [inner.filename, inner.line, inner.column],
      ['host.pg', 2, 1],
    );
    assert.equal(Object.hasOwn(inner, 'val'), last === 'text');
    assert.equal(Object.keys(inner).includes('val'), last === 'text');
    walk.validate(doc, {allowAliases: false});
    assert.equal(
      render(doc),
      last === 'text' ? 'syntax&lt;text&gt;' : '&lt;text&gt;syntax',
    );
  }
});

test('reaccepted syntax keeps the fields of its current role on transfer or copy', () => {
  for (const copied of [false, true]) {
    for (const rebuilt of [false, true]) {
      const doc = parseAt(':verbatim:first\n:reuse');
      const inner = doc.nodes[0].block.nodes[0];
      filter(doc, {
        first: {
          type: 'syntax',
          filter: () => [{type: 'Text', val: 'first'}],
        },
        reuse: {
          type: 'syntax',
          filter() {
            if (rebuilt) Object.assign(inner, parseAt('p Second').nodes[0]);
            const result = [inner];
            if (copied) result.push(Object.freeze({type: 'Text', val: ''}));
            return result;
          },
        },
      });
      const [output] = doc.nodes[1].nodes;
      assert.equal(output === inner, !copied);
      for (const record of [inner, output])
        for (const key of ['name', 'attrs', 'block'])
          assert.equal(Object.hasOwn(record, key), rebuilt, key);
      walk.validate(doc, {allowAliases: false});
      assert.equal(render(doc), rebuilt ? 'first<p>Second</p>' : 'firstfirst');
    }
  }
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
  assert.equal(Object.hasOwn(node, 'name'), false);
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

function generate(source, filename) {
  return filter(parseAt(':make', filename), {
    make: {type: 'pugneum', filter: () => source},
  });
}

function inheritedStackRoot(source = 'p Local') {
  const donor = generate(source);
  Object.freeze(donor.nodes[0]);
  donor.nodes.push({type: 'Text', val: ''});
  const root = filter(parseAt(':bring'), {
    bring: {type: 'syntax', filter: () => [donor]},
  }).nodes[0].nodes[0];
  const base = new Error();
  const descriptor = Object.getOwnPropertyDescriptor(base, 'stack');
  base.stack = filter.sources(root);
  Object.setPrototypeOf(root, base);
  return {root, base, descriptor};
}

const more = {type: 'pugneum', filter: () => 'p More'};
function publishMore(root) {
  const [next] = parseAt(':more').nodes;
  Object.freeze(filter.sources(root));
  root.nodes.push(next);
  filter(root, {more});
  assert.equal(filter.sources(root)[next.filename], 'p More');
  assert.equal(next.type, 'Block');
}

test('retained roots ignore storage after the last stack accessor disappears', () => {
  for (const mode of ['early', 'removed', 'shadowed']) {
    const {root, base, descriptor} = inheritedStackRoot();
    if (mode === 'early') delete base.stack;
    publishMore(root);
    const layer = Object.getPrototypeOf(root);
    assert.equal(layer === base, mode === 'early');
    const before = descriptor.get.call(root);
    const lazy = {get: () => assert.fail('application getter was read')};
    Object.defineProperty(root, 'lazy', lazy);
    if (mode === 'shadowed') Object.defineProperty(root, 'stack', lazy);
    else delete base.stack;
    assert.equal('stack' in root, mode === 'shadowed');
    Object.preventExtensions(root);
    publishMore(root);
    assert.equal(Object.getPrototypeOf(root), layer);
    assert.equal(descriptor.get.call(root), before);
    assert.equal(render(root), '<p>Local</p><p>More</p><p>More</p>');
  }
});

test('a renamed stack still uses its private layer after a failed publication', () => {
  for (const inherited of [false, true]) {
    const {root, base, descriptor} = inheritedStackRoot();
    publishMore(root);
    const before = filter.sources(root);
    const layer = Object.getPrototypeOf(root);
    const key = Symbol('trace');
    delete base.stack;
    Object.defineProperty(inherited ? base : root, key, {
      ...descriptor,
      configurable: true,
    });
    assert.equal(root[key], before);
    Object.preventExtensions(root);
    assert.throws(() => publishMore(root), {
      code: 'PUGNEUM:INVALID_AST',
      message: /Cannot remap a retained source reference in place/,
    });
    assert.equal(Object.getPrototypeOf(root), layer);
    assert.equal(root[key], before);
    assert.equal(filter.sources(root), before);
    assert.equal(root.nodes.at(-1).type, 'Filter');
    delete (inherited ? base : root)[key];
    filter(root, {more});
    assert.equal(Object.getPrototypeOf(root), layer);
    assert.equal(descriptor.get.call(root), before);
    assert.equal(render(root), '<p>Local</p><p>More</p><p>More</p>');
  }
});

test('a newly visible stack preserves shared storage across rollback and retry', () => {
  const {root, base, descriptor} = inheritedStackRoot(
    'mixin locked\n  p Local',
  );
  publishMore(root);
  const before = Object.freeze(filter.sources(root));
  const layer = Object.getPrototypeOf(root);
  root.alias = layer;
  delete base.stack;
  const child = root.nodes[1];
  Object.assign(child, parseAt(':text\n  Child').nodes[0]);
  // Only the child exposes the native getter when its name retires.
  Object.defineProperty(base, 'name', descriptor);
  Object.defineProperty(root, 'name', {value: 'hidden'});
  Object.setPrototypeOf(child, layer);
  const [next] = parseAt(':more').nodes;
  const locked = Object.freeze(root.nodes[0].nodes.pop());
  root.nodes.push(next, locked);
  assert.throws(() => filter(root, {more}), {
    code: 'PUGNEUM:INVALID_AST',
    filename: locked.filename,
  });
  assert.equal(Object.getPrototypeOf(root), layer);
  assert.equal(Object.getPrototypeOf(child), layer);
  assert.equal(root.alias, layer);
  assert.equal(child.name, 'text');
  assert.equal(next.type, 'Filter');
  assert.equal(filter.sources(root), before);
  assert.equal(descriptor.get.call(child), before);

  root.nodes.pop();
  filter(root, {more});
  assert.equal(child.name, filter.sources(root));
  assert.equal(child.name[next.filename], 'p More');
  assert.equal(child.val, 'Child');
  assert.equal(root.alias, Object.getPrototypeOf(root));
  assert.equal(Object.getPrototypeOf(child), root.alias);
  assert.equal(descriptor.get.call(layer), before);
});

test('a replacement invocation reserves only its current structured input', () => {
  const source = 'mixin local\n  p Generated';
  for (const split of [false, true]) {
    for (const mode of [
      'fresh',
      'unchanged',
      'reused',
      'assembly',
      'syntax',
      'new input',
      'scalar',
    ]) {
      const target = generate(source);
      const key = target.nodes[0].filename;
      const override = 'p Override';
      const options = {filename: 'host.pg', sources: {[key]: override}};
      const newInput = mode === 'new input';
      const [old] = generate('p Old', newInput ? 'other.pg' : key).nodes;
      let holder = parseAt(':replace', newInput ? key : 'holder.pg');
      if (mode === 'unchanged') holder.nodes[0] = old;
      else if (mode !== 'fresh')
        holder.nodes[0] = Object.assign(old, holder.nodes[0]);
      const copied = mode === 'assembly' || mode === 'syntax';
      if (copied) {
        Object.freeze(old);
        holder =
          mode === 'assembly' ? link.assemble(holder) : parseAt(':bring');
      }
      const seen = [];
      const filters = {
        bring: {type: 'syntax', filter: () => [old]},
        replace: newInput
          ? {type: 'pugneum', filter: () => 'p New'}
          : mode === 'scalar'
          ? {type: 'text', filter: () => ''}
          : {type: 'syntax', filter: () => []},
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push([attrs.filename, invocation.source]);
            return '';
          },
        },
      };
      if (split) filter(holder, filters);
      target.nodes[0].nodes[0].block = parseAt(':probe', key);
      const doc = {type: 'Block', nodes: [holder, target]};
      filter(doc, filters, options);
      const reserved = mode === 'unchanged' || newInput;
      const expected = reserved
        ? [key + ' [fragment 2]', source]
        : [key, override];
      assert.deepEqual(seen, [expected], mode);
      if (copied) assert.equal(old.type, 'Filter');
      for (const tree of [doc, walk(doc, null, {clone: true})]) {
        for (const stage of [render, link.resolve]) {
          const warnings = [];
          stage(tree, {...options, warnings});
          assert.deepEqual(
            warnings.map((w) => [w.filename, w.source]),
            [expected],
            mode,
          );
        }
      }
    }
  }
});

test('structured input annotations are checked and restored with the invocation', () => {
  const input = Symbol.for('pugneum.filterInputFilename');
  for (const locked of [true, false]) {
    const doc = parseAt(':replace\n:late');
    const [old] = generate('p Old', 'old.pg').nodes;
    doc.nodes[0] = Object.assign(old, doc.nodes[0]);
    if (locked) Object.defineProperty(old, input, {configurable: false});
    const before = Object.getOwnPropertyDescriptors(old);
    let calls = 0;
    const filters = {
      replace: {
        type: 'syntax',
        filter() {
          calls++;
          return [];
        },
      },
      late: {
        type: 'text',
        filter() {
          throw Error('late');
        },
      },
    };
    assert.throws(() => filter(doc, filters), {
      code: locked ? 'PUGNEUM:INVALID_AST' : 'PUGNEUM:FILTER_ERROR',
    });
    assert.equal(calls, locked ? 0 : 1);
    assert.deepEqual(Object.getOwnPropertyDescriptors(old), before);
    if (!locked) {
      doc.nodes.pop();
      filter(doc, filters);
      assert.equal(doc.nodes[0], old);
      assert.equal(old[input], null);
    }
  }
});

function imageWarnings(doc, stage = link.resolve) {
  const warnings = [];
  stage(doc, {warnings});
  return warnings.map(({code, filename, source}) => {
    assert.equal(code, 'PUGNEUM:IMG_WITHOUT_ALT');
    return [filename, source];
  });
}

test('a consumed generated Block keeps its frame when syntax accepts it again', () => {
  const source = 'img(src=x)';
  for (const split of [false, true]) {
    for (const copied of [false, true]) {
      const doc = parseAt(':verbatim:make');
      const item = doc.nodes[0].block.nodes[0];
      const make = {type: 'pugneum', filter: () => source};
      if (split) filter(doc, {make});
      doc.nodes.push(...parseAt(':verbatim:reuse\n:reuse\n:late').nodes);
      const descriptors = Object.getOwnPropertyDescriptors(item);
      const previous = filter.sources(doc);
      let fail = true;
      const run = () =>
        filter(doc, {
          make,
          reuse: {
            type: 'syntax',
            filter() {
              const result = [item];
              if (copied) result.push(Object.freeze({type: 'Text', val: ''}));
              return result;
            },
          },
          late: {
            type: 'text',
            filter() {
              if (fail) throw Error('stop');
              return '';
            },
          },
        });
      assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR', message: /stop/});
      assert.deepEqual(Object.getOwnPropertyDescriptors(item), descriptors);
      assert.equal(filter.sources(doc), previous);
      fail = false;
      run();
      assert.equal(doc.nodes[2].nodes[0] === item, !copied);
      assert.equal(filter.sources(doc)[item.filename], source);
      assert.deepEqual(imageWarnings(doc), [[item.filename, source]]);
      walk.validate(doc, {allowAliases: false});
    }
  }
});

test('reaccepted generated Blocks follow copies and local source renames', () => {
  const load = require('pugneum-loader');
  const source = 'img(src=x)';
  for (const copy of [
    (doc) => walk(doc, null, {clone: true}),
    (doc) => load(doc, {lex, parse}),
    link.assemble,
    link.resolve,
    link,
  ]) {
    const other = generate('p Other');
    const doc = copy(
      {type: 'Block', nodes: [other, generate(source)]},
      {warnings: []},
    );
    const holder = doc.nodes[1];
    const item = holder.nodes.pop();
    holder.nodes.push(...parseAt(':reuse').nodes);
    filter(doc, {reuse: {type: 'syntax', filter: () => [item]}});
    assert.deepEqual(imageWarnings(doc), [
      [other.nodes[0].filename + ' [fragment 2]', source],
    ]);
  }
});

test('a reaccepted frame stays separate from fresh syntax and other publishers', () => {
  const source = 'img(src=x)';
  for (const mode of ['fresh', 'unpublished', 'published', 'new role']) {
    const doc = generate(source);
    const item = doc.nodes.pop();
    const key = item.filename;
    const foreign = generate('img(src=foreign)');
    const [other] = foreign.nodes;
    assert.equal(other.filename, key);
    let sibling;
    if (mode === 'fresh') sibling = parseAt('img(src=fresh)', key);
    if (mode === 'unpublished') sibling = other;
    if (mode === 'published') sibling = foreign;
    if (mode === 'new role') {
      sibling = walk(item, null, {clone: true});
      Object.assign(sibling, parseAt('img(src=new)', key).nodes[0]);
    }
    doc.nodes.push(...parseAt(':reuse').nodes);
    filter(doc, {reuse: {type: 'syntax', filter: () => [item, sibling]}});
    const moved = key + ' [fragment 2]';
    const expected =
      mode === 'published'
        ? [
            [key, source],
            [moved, 'img(src=foreign)'],
          ]
        : [
            [moved, source],
            [key, ''],
          ];
    assert.deepEqual(imageWarnings(doc), expected, mode);
  }
});

test('an inherited generated frame follows later root source overrides', () => {
  for (const split of [true, false]) {
    for (const mixed of [true, false]) {
      const source = 'img(src=x)';
      const doc = filter(parseAt(':make\n:make'), {
        make: {type: 'pugneum', filter: () => source},
      });
      const [item, other] = doc.nodes.splice(0);
      const fresh = parseAt('img(src=fresh)', other.filename);
      const key = item.filename;
      const registry = Object.freeze(filter.sources(doc));
      doc.nodes.push(...parseAt(':reuse').nodes);
      const filters = {
        reuse: {type: 'syntax', filter: () => (mixed ? [item, fresh] : [item])},
        more: {type: 'pugneum', filter: () => 'p New'},
      };
      if (split) filter(doc, filters);
      doc.nodes.push(...parseAt(':more').nodes);
      filter(doc, filters, {sources: {[key]: 'override'}});
      assert.equal(registry[key], source);
      assert.equal(filter.sources(doc)[key], 'override');
      const expected = [[key, 'override']];
      if (mixed) expected.push([other.filename, '']);
      assert.deepEqual(imageWarnings(doc), expected);
    }
  }
});

test('a writable invocation can keep its registration on the parsed Block', () => {
  const item = Object.preventExtensions(
    Object.assign(Object.create({name: 'make', attrs: []}), {
      type: 'Filter',
      nodes: [],
      filename: undefined,
      line: 1,
      column: 1,
    }),
  );
  const source = 'img(src=x)';
  const doc = filter(
    {type: 'Block', nodes: [item]},
    {
      make: {type: 'pugneum', filter: () => source},
    },
  );
  assert.equal(doc.nodes[0], item);
  const [key] = Object.keys(filter.sources(doc));
  assert.deepEqual(imageWarnings(doc), [[key, source]]);
});

function priorPublisher(mixed = true) {
  const prior = generate('img(src=stale)');
  const item = prior.nodes.pop();
  prior.nodes.push(...parseAt(':reuse').nodes);
  const fresh = parseAt('img(src=fresh)', item.filename);
  filter(prior, {
    reuse: {type: 'syntax', filter: () => (mixed ? [item, fresh] : [item])},
  });
  const key = item.filename;
  assert.deepEqual(
    imageWarnings(prior),
    mixed
      ? [
          [key + ' [fragment 2]', 'img(src=stale)'],
          [key, ''],
        ]
      : [[key, 'img(src=stale)']],
  );
  return prior.nodes[0].nodes.shift();
}

test('a replacement invocation retires its prior publisher on success and retry', () => {
  for (const mixed of [false, true]) {
    for (const mode of ['direct', 'assembly', 'syntax']) {
      const source = 'img(src=new)';
      const item = priorPublisher(mixed);
      item.alias = filter.sources(item);
      Object.assign(item, parseAt(':make').nodes[0]);
      if (mode !== 'direct') Object.freeze(item);
      const before = Object.getOwnPropertyDescriptors(item);
      const doc = parseAt(':reuse\n:late');
      if (mode === 'direct') doc.nodes[0] = item;
      if (mode === 'assembly')
        doc.nodes[0] = link.assemble({type: 'Block', nodes: [item]}).nodes[0];
      const invocation = doc.nodes[0];
      const previous = Object.getOwnPropertyDescriptors(invocation);
      let fail = true;
      const run = () =>
        filter(doc, {
          reuse: {type: 'syntax', filter: () => [item]},
          make: {type: 'pugneum', filter: () => source},
          late: {
            type: 'text',
            filter() {
              if (fail) throw Error('late');
              return '';
            },
          },
        });
      assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR', message: /late/});
      assert.equal(filter.sources(doc), undefined);
      assert.equal(doc.nodes[0], invocation);
      assert.deepEqual(Object.getOwnPropertyDescriptors(invocation), previous);
      assert.deepEqual(Object.getOwnPropertyDescriptors(item), before);
      if (mode !== 'syntax')
        assert.equal(filter.sources(invocation), invocation.alias);
      fail = false;
      run();
      const result = mode === 'syntax' ? invocation.nodes[0] : invocation;
      const key = result.filename;
      assert.equal(filter.sources(doc)[key], source);
      assert.deepEqual(imageWarnings(doc), [[key, source]], mode);
      if (mixed) assert.equal(result.alias[key], 'img(src=stale)');
      if (mode !== 'direct')
        assert.deepEqual(Object.getOwnPropertyDescriptors(item), before);
      result.nodes.push(...parseAt(':probe', key).nodes);
      filter(doc, {
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            assert.equal(attrs.filename, key);
            assert.equal(invocation.filename, key);
            return invocation.source;
          },
        },
      });
      assert.equal(render(doc), '<img src="new">' + source);
    }
  }
});

test('retiring a publisher is checked before all filter output types', () => {
  const registry = Symbol.for('pugneum.sourceRegistry');
  for (const type of ['pugneum', 'syntax', 'text', 'html']) {
    for (const locked of [false, true]) {
      const item = priorPublisher();
      const doc = parseAt(':replace');
      doc.nodes[0] = Object.assign(item, doc.nodes[0]);
      if (locked)
        Object.defineProperty(item, registry, {
          configurable: false,
          writable: false,
        });
      const before = Object.getOwnPropertyDescriptors(item);
      let calls = 0;
      const run = () =>
        filter(doc, {
          replace: {
            type,
            filter() {
              calls++;
              return type === 'syntax' ? [] : '';
            },
          },
        });
      if (locked) {
        assert.throws(run, {code: 'PUGNEUM:INVALID_AST'});
        assert.equal(calls, 0);
        assert.deepEqual(Object.getOwnPropertyDescriptors(item), before);
      } else {
        run();
        assert.equal(calls, 1);
        assert.equal(filter.sources(item), undefined);
      }
    }
  }
  const root = generate('p Prior');
  const retained = filter.sources(root);
  const key = root.nodes[0].filename;
  Object.assign(root, parseAt(':make').nodes[0]);
  filter(root, {make: {type: 'pugneum', filter: () => 'img(src=current)'}});
  assert.equal(filter.sources(root), retained);
  assert.equal(retained[key], 'p Prior');
  assert.deepEqual(imageWarnings(root), [[root.filename, 'img(src=current)']]);
});

function probeSource(seen) {
  return {
    type: 'text',
    filter(_, attrs, {invocation}) {
      assert.equal(attrs.filename, invocation.filename);
      seen.push([invocation.filename, invocation.source]);
      return invocation.source ? 'found' : 'missing';
    },
  };
}

test('syntax finds an allocation made before or after detaching a Block', () => {
  const source = 'img(src=x)';
  for (const copy of [link.assemble, link.resolve, link]) {
    for (const mode of ['after', 'before', 'clone', 'frozen', 'independent']) {
      const first = generate('p First');
      const second = generate(source);
      const key = second.nodes[0].filename;
      const current = key + ' [fragment 2]';
      let item = mode === 'after' ? undefined : second.nodes.pop();
      const doc = copy({type: 'Block', nodes: [first, second]}, {warnings: []});
      const holder = doc.nodes[1];
      if (mode === 'after') item = holder.nodes.pop();
      if (mode === 'independent') item = generate(source).nodes.pop();
      if (mode === 'clone') item = walk(item, null, {clone: true});
      const probe = parseAt(':probe', item.filename).nodes[0];
      item.nodes.push(probe);
      item.alias = item.nodes[0].attrs[0];
      if (mode === 'frozen') Object.freeze(item);
      const before = Object.getOwnPropertyDescriptors(item);
      const attr = Object.getOwnPropertyDescriptors(item.alias);
      const invocation = Object.getOwnPropertyDescriptors(probe);
      holder.nodes.push(...parseAt(':reuse\n:late').nodes);
      const seen = [];
      let fail = true;
      const run = () =>
        filter(doc, {
          reuse: {type: 'syntax', filter: () => [item]},
          probe: probeSource(seen),
          late: {
            type: 'text',
            filter() {
              if (fail) throw Error('late');
              return '';
            },
          },
        });
      assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR', message: /late/});
      assert.deepEqual(Object.getOwnPropertyDescriptors(item), before);
      assert.deepEqual(Object.getOwnPropertyDescriptors(item.alias), attr);
      assert.deepEqual(Object.getOwnPropertyDescriptors(probe), invocation);
      fail = false;
      run();
      const live = mode !== 'independent';
      const expected = live ? [current, source] : [key, ''];
      assert.deepEqual(seen, [expected, expected], mode);
      assert.deepEqual(imageWarnings(doc), [expected], mode);
      const [accepted] = holder.nodes[0].nodes;
      assert.equal(accepted === item, mode !== 'frozen');
      assert.equal(accepted.alias, accepted.nodes[0].attrs[0]);
      for (const record of [accepted, ...accepted.nodes, accepted.alias])
        assert.equal(record.filename, expected[0]);
      if (mode === 'frozen') {
        assert.equal(item.filename, key);
        assert.equal(item.alias.filename, key);
        assert.equal(probe.type, 'Filter');
      }
      assert.equal(filter.sources(doc)[current], source);
      assert.equal(
        render(doc),
        '<p>First</p><img src="x">' + (live ? 'found' : 'missing'),
      );
    }
  }
});

test('a verified generated parent cannot publish a nested independent result', () => {
  for (const nested of [false, true]) {
    for (const mode of ['matched', 'independent', 'same name', 'ordinary']) {
      const own = 'img(src=own)';
      const other = 'img(src=other)';
      const doc = generate(own);
      doc.nodes.push(...parseAt(':other').nodes);
      const filters = {other: {type: 'pugneum', filter: () => other}};
      filter(doc, filters);
      const [parent, child] = doc.nodes.splice(0);
      const item =
        mode === 'matched'
          ? child
          : mode === 'ordinary'
          ? parseAt('img(src=other)', child.filename)
          : mode === 'same name'
          ? generate(other).nodes.pop()
          : filter(parseAt(':other'), filters).nodes.pop();
      const first = parent.filename;
      const second = item.filename;
      assert.equal(second, mode === 'same name' ? first : child.filename);
      for (const record of [parent, item])
        record.nodes.push(...parseAt(':probe', record.filename).nodes);
      if (nested) parent.nodes.push({type: 'Block', nodes: [item]});
      const seen = [];
      doc.nodes.push(...parseAt(':reuse').nodes);
      filter(doc, {
        reuse: {
          type: 'syntax',
          filter: () => (nested ? [parent] : [parent, item]),
        },
        probe: probeSource(seen),
      });
      const expected = [
        [first === second ? first + ' [fragment 2]' : first, own],
        [second, mode === 'matched' ? other : ''],
      ];
      assert.deepEqual(seen, expected, mode);
      for (const tree of [
        doc,
        walk(doc, null, {clone: true}),
        link.assemble(doc),
      ]) {
        assert.deepEqual(imageWarnings(tree), expected, mode);
        assert.equal(
          render(tree),
          '<img src="own">found<img src="other">' +
            (mode === 'matched' ? 'found' : 'missing'),
        );
      }
    }
  }
});

test('a returning registration requires an unambiguous live allocation', () => {
  const load = require('pugneum-loader');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const source = 'img(src=x)';
  for (const mode of [
    'edited',
    'origin',
    'physical',
    'overlay',
    'lazy',
    'diverged',
    'ambiguous',
    'twice',
  ]) {
    const second = generate(source);
    const item = second.nodes.pop();
    const key = item.filename;
    const original = filter.sources(second);
    const copy = mode === 'diverged' || mode === 'ambiguous';
    const first = copy
      ? walk(second, null, {clone: true})
      : generate('p First');
    if (copy) filter.sources(first)[key] = 'p Changed';
    if (mode === 'ambiguous') original[key] = 'p Also changed';
    let reads = 0;
    if (mode === 'lazy')
      Object.defineProperty(original, key, {
        get() {
          assert.equal(this, original);
          reads++;
          return source;
        },
      });
    let current = key + ' [fragment 2]';
    const sources = mode === 'overlay' ? {[current]: 'override'} : undefined;
    let doc = link.assemble({type: 'Block', nodes: [first, second]}, {sources});
    if (mode === 'twice') {
      doc = link.assemble({
        type: 'Block',
        nodes: [parseAt('p Reserve', current), doc],
      });
      current = key + ' [fragment 3]';
    }
    const registry = filter.sources(doc);
    if (mode === 'edited') registry[current] = 'p Edited';
    if (mode === 'origin') registry[origins][current] = 'different.pg';
    if (mode === 'physical')
      load(parseAt('p File', current), {
        lex,
        parse,
        sources: registry,
        filename: current,
        source: 'p File',
        canonicalize: (name) => name,
      });
    const live = ['lazy', 'diverged', 'twice', 'overlay'].includes(mode);
    const expected = live ? [current, sources?.[current] ?? source] : [key, ''];
    assert.equal(reads, 0);
    const seen = [];
    item.nodes.push(...parseAt(':probe', key).nodes);
    doc.nodes.push(...parseAt(':reuse').nodes);
    filter(doc, {
      reuse: {type: 'syntax', filter: () => [item]},
      probe: probeSource(seen),
    });
    assert.equal(reads, mode === 'lazy' ? 1 : 0);
    assert.deepEqual(seen, [expected], mode);
    assert.deepEqual(imageWarnings(doc), [expected], mode);
  }
});

test('an allocated Block keeps its current provider when a registration diverges', () => {
  for (const index of [0, 1]) {
    const first = generate('img(src=x)');
    const second = walk(first, null, {clone: true});
    const key = first.nodes[0].filename;
    filter.sources(first)[key] = 'p Changed';
    const doc = link.assemble({type: 'Block', nodes: [first, second]});
    const holder = doc.nodes[index];
    const item = holder.nodes.pop();
    const current = item.filename;
    const expected = [current, filter.sources(doc)[current]];
    const seen = [];
    item.nodes.push(...parseAt(':probe', current).nodes);
    holder.nodes.push(...parseAt(':reuse').nodes);
    filter(doc, {
      reuse: {type: 'syntax', filter: () => [item]},
      probe: probeSource(seen),
    });
    assert.deepEqual(seen, [expected]);
    assert.equal(item.filename, current);
    assert.deepEqual(imageWarnings(doc)[index], expected);
  }
});

test('an owned returning Block can reacquire a publisher after a role change', () => {
  const item = Object.assign(priorPublisher(), parseAt(':make').nodes[0]);
  const source = 'img(src=new)';
  const doc = filter(
    {type: 'Block', nodes: [item]},
    {
      make: {type: 'pugneum', filter: () => source},
    },
  );
  doc.nodes.pop();
  const key = item.filename;
  Object.freeze(item);
  const before = Object.getOwnPropertyDescriptors(item);
  doc.nodes.push(...parseAt(':again').nodes);
  filter(doc, {
    again: {
      type: 'syntax',
      filter: () => [item, parseAt('img(src=fresh)', key)],
    },
  });
  const accepted = doc.nodes[0].nodes[0];
  assert.notEqual(accepted, item);
  assert.equal(filter.sources(accepted), filter.sources(doc));
  assert.deepEqual(Object.getOwnPropertyDescriptors(item), before);
  assert.deepEqual(imageWarnings(doc), [
    [key + ' [fragment 2]', source],
    [key, ''],
  ]);
});

test('a detached allocation follows its own provider through recomposition', () => {
  const source = 'img(src=x)';
  const edited = 'p Edited';
  for (const stage of [link.assemble, link.resolve]) {
    for (const index of [0, 1]) {
      for (const reserve of [false, true]) {
        const a = generate(source);
        const b = walk(a, null, {clone: true});
        const key = a.nodes[0].filename;
        filter.sources(a)[key] = edited;
        const first = link.assemble({type: 'Block', nodes: [a, b]});
        const item = first.nodes[index].nodes.pop();
        const previous = item.filename;
        const input = reserve
          ? {type: 'Block', nodes: [first, parseAt('p Reserved', previous)]}
          : first;
        const registry = filter.sources(first);
        const before = Object.getOwnPropertyDescriptors(registry);
        const doc = stage(input, {warnings: []});
        const parent = reserve ? doc.nodes[0] : doc;
        item.nodes.push(...parseAt(':probe', previous).nodes);
        parent.nodes[index].nodes.push(...parseAt(':reuse').nodes);
        const seen = [];
        filter(doc, {
          reuse: {type: 'syntax', filter: () => [item]},
          probe: probeSource(seen),
        });
        const expected = [
          [key, edited],
          [key + ' [fragment 2]', source],
        ];
        if (reserve) expected[index][0] = key + ' [fragment 3]';
        assert.deepEqual(seen, [expected[index]]);
        assert.equal(item.filename, expected[index][0]);
        assert.deepEqual(imageWarnings(doc), expected);
        assert.deepEqual(Object.getOwnPropertyDescriptors(registry), before);
        assert.equal(
          render(doc),
          '<img src="x">'.repeat(index + 1) +
            'found' +
            '<img src="x">'.repeat(1 - index) +
            (reserve ? '<p>Reserved</p>' : ''),
        );
      }
    }
  }
});

for (const mixin of [false, true]) {
  const carrier = mixin ? 'a generated mixin' : 'a previously split Block';
  test(`syntax under ${carrier} requires the child's own registration`, () => {
    for (const mode of [
      'matched',
      'published',
      ...(mixin ? [] : ['replacement']),
      'ordinary',
      'independent',
      'same name',
    ]) {
      const own = mixin ? 'mixin card\n  img(src=own)' : 'img(src=own)';
      const other = 'img(src=other)';
      const fresh = 'img(src=fresh)';
      const doc = generate(own);
      doc.nodes.push(...parseAt(':other').nodes);
      filter(doc, {other: {type: 'pugneum', filter: () => other}});
      const [parent, child] = doc.nodes.splice(0);
      const first = parent.filename;
      const key = child.filename;
      if (!mixin) {
        doc.nodes.push(...parseAt(':reuse').nodes);
        filter(doc, {
          reuse: {
            type: 'syntax',
            filter: () => [parent, parseAt('p temp', key)],
          },
        });
        assert.equal(filter.sources(parent), filter.sources(doc));
        doc.nodes.length = 0;
        if (mode === 'replacement') {
          const copy = walk(doc, null, {clone: true});
          Object.defineProperty(parent, Symbol.for('pugneum.sourceRegistry'), {
            value: filter.sources(copy),
          });
        }
      }
      const foreign = filter(parseAt(':other'), {
        other: {type: 'pugneum', filter: () => fresh},
      });
      const item =
        mode === 'matched'
          ? child
          : mode === 'published'
          ? foreign
          : mode === 'same name'
          ? generate(fresh).nodes.pop()
          : mode === 'independent'
          ? foreign.nodes.pop()
          : parseAt(fresh, key);
      const target = mixin ? parent.nodes[0].block : parent;
      const nested = mode === 'published' ? item.nodes[0] : item;
      nested.nodes.push(...parseAt(':probe', nested.filename).nodes);
      target.nodes.push(...parseAt(':probe', first).nodes, item);
      const seen = [];
      doc.nodes.push(...parseAt(mixin ? ':reuse\n+card' : ':reuse').nodes);
      filter(doc, {
        reuse: {type: 'syntax', filter: () => [Object.freeze(parent)]},
        probe: probeSource(seen),
      });
      const expected = [
        [mode === 'same name' ? first + ' [fragment 2]' : first, own],
        mode === 'published'
          ? [key + ' [fragment 2]', fresh]
          : mode === 'matched' || mode === 'replacement'
          ? [key, other]
          : [mode === 'same name' ? first : key, ''],
      ];
      assert.deepEqual(seen, expected, mode);
      assert.deepEqual(imageWarnings(doc), expected, mode);
      assert.equal(
        render(doc),
        '<img src="own">found' +
          (mode === 'matched' ? '<img src="other">' : '<img src="fresh">') +
          (expected[1][1] ? 'found' : 'missing'),
        mode,
      );
    }
  });
}

test('a generated declaration scopes a single body just like a Block', () => {
  const own = 'mixin card\n  p own';
  for (const wrapped of [true, false]) {
    for (const source of [own, '', 'supplied']) {
      for (const input of [':probe', 'img(src=fresh)', 'br bad']) {
        const doc = filter(parseAt(':make\n:other'), {
          make: {type: 'pugneum', filter: () => own},
          other: {type: 'pugneum', filter: () => 'p discarded'},
        });
        const [parent, discarded] = doc.nodes.splice(0);
        const filename = source === own ? parent.filename : discarded.filename;
        const body = parseAt(input, filename);
        const declaration = parent.nodes[0];
        declaration.block = wrapped ? body : body.nodes[0];
        walk.validate(parent, {allowAliases: false});
        doc.nodes.push(...parseAt(':reuse\n+card').nodes);
        const seen = [];
        const filters = {
          reuse: {type: 'syntax', filter: () => [parent]},
          probe: probeSource(seen),
        };
        if (!wrapped && !source) {
          const before = Object.getOwnPropertyDescriptors(declaration);
          doc.nodes.push(...parseAt(':late').nodes);
          filters.late = {
            type: 'text',
            filter() {
              throw Error('late');
            },
          };
          assert.throws(() => filter(doc, filters), {
            code: 'PUGNEUM:FILTER_ERROR',
            message: /late/,
          });
          assert.deepEqual(
            Object.getOwnPropertyDescriptors(declaration),
            before,
          );
          doc.nodes.pop();
          seen.length = 0;
        }
        const sources =
          source === 'supplied' ? {[filename]: source} : undefined;
        filter(doc, filters, {sources});
        if (input === ':probe') assert.deepEqual(seen, [[filename, source]]);
        if (input === 'img(src=fresh)')
          assert.deepEqual(imageWarnings(doc), [[filename, source]]);
        for (const tree of [doc, link.resolve(doc, {warnings: []})]) {
          if (input === 'br bad')
            assert.throws(() => render(tree), {
              code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
              filename,
              source,
            });
          else
            assert.equal(
              render(tree),
              input === ':probe'
                ? source
                  ? 'found'
                  : 'missing'
                : '<img src="fresh">',
            );
        }
      }
    }
  }
});

test('a renamed declaration keeps its source when its former publisher returns', () => {
  const source = 'mixin card\n  img(src=x)';
  for (const frozen of [false, true]) {
    for (const order of [
      'standalone',
      'absent',
      'first',
      'last',
      'later pass',
    ]) {
      const second = generate(source);
      const item = second.nodes.pop();
      const name = item.filename;
      const standalone = order === 'standalone';
      const doc = standalone
        ? parseAt('')
        : link.assemble({type: 'Block', nodes: [generate('p First'), second]});
      const [reuse, publish, call] = parseAt(':reuse\n:publish\n+card').nodes;
      if (order === 'first') doc.nodes.push(publish);
      doc.nodes.push(reuse);
      if (order === 'last') doc.nodes.push(publish);
      doc.nodes.push(call);
      if (frozen) Object.freeze(item);
      const original = item.nodes[0];
      const origins = Symbol.for('pugneum.generatedSourceOrigins');
      const registry = filter.sources(second);
      original.metadata = Object.freeze({registry, origins: registry[origins]});
      const before = Object.getOwnPropertyDescriptors(original);
      const expected = standalone
        ? [name, '']
        : [name + ' [fragment 2]', source];
      const filters = {
        reuse: {type: 'syntax', filter: () => [item]},
        publish: {type: 'syntax', filter: () => [second]},
        late: {
          type: 'text',
          filter() {
            throw Error('late');
          },
        },
      };
      if (order === 'last') {
        doc.nodes.push(...parseAt(':late').nodes);
        assert.throws(() => filter(doc, filters), {
          code: 'PUGNEUM:FILTER_ERROR',
          message: /late/,
        });
        assert.deepEqual(Object.getOwnPropertyDescriptors(original), before);
        assert.equal(original.block.filename, name);
        doc.nodes.pop();
      }
      filter(doc, filters);
      assert.deepEqual(imageWarnings(doc), [expected], order);
      if (order === 'later pass') doc.nodes.push(second);
      const declaration = reuse.nodes[0].nodes[0];
      const retained = filter.sources(declaration);
      assert.equal(declaration.metadata.registry, retained);
      assert.equal(declaration.metadata.origins, retained[origins]);
      assert.equal(retained[declaration.filename], source, order);
      declaration.block.nodes.push(
        ...parseAt(':probe', declaration.filename).nodes,
      );
      const seen = [];
      filter(doc, {probe: probeSource(seen)});
      assert.deepEqual(seen, [expected], order);
      assert.deepEqual(imageWarnings(doc), [expected], order);
      assert.equal(
        render(doc),
        standalone ? '<img src="x">missing' : '<p>First</p><img src="x">found',
      );
      if (frozen)
        assert.deepEqual(Object.getOwnPropertyDescriptors(original), before);
    }
  }
});

for (const mode of [
  'own',
  'transplanted',
  'foreign',
  'edited',
  'origin',
  'restored',
]) {
  test(
    'a shared allocation projects a declaration with its own Block (' +
      mode +
      ')',
    () => {
      const origin = Symbol.for('pugneum.generatedSourceOrigins');
      const source = 'mixin card\n  img(src=x)';
      for (const index of [1, 0]) {
        for (const renamed of [true, false]) {
          const parts = [0, 1].map(() => link.assemble(generate(source)));
          const items = parts.map((part) => part.nodes.pop());
          const item = items[index];
          const key = item.filename;
          const nodes = renamed ? [generate('p First'), ...parts] : parts;
          const doc = link.assemble({type: 'Block', nodes});
          if (mode === 'transplanted') item.nodes = items[1 - index].nodes;
          if (mode === 'foreign')
            item.nodes = generate(source).nodes.pop().nodes;
          const registry = filter.sources(item.nodes[0]);
          item.nodes[0].metadata = Object.freeze({
            registry,
            origins: registry[origin],
          });
          if (mode === 'edited') registry[key] = 'p Other';
          if (mode === 'origin' || mode === 'restored')
            registry[origin][key] = 'other.pg';
          if (mode === 'restored') {
            registry[origin][key] = 'host.pg';
            Object.freeze(item);
          }
          item.nodes[0].block.nodes.push(...parseAt(':probe', key).nodes);
          const [reuse, call] = parseAt(':reuse\n+card').nodes;
          doc.nodes.push(reuse, call);
          const seen = [];
          filter(doc, {
            reuse: {type: 'syntax', filter: () => [item]},
            probe: probeSource(seen),
          });
          const name = renamed ? key + ' [fragment 2]' : key;
          const own = mode === 'own' || mode === 'restored';
          const expected = own ? [name, source] : [key, ''];
          const [accepted] = reuse.nodes;
          const [declaration] = accepted.nodes;
          assert.equal(accepted.filename, name, mode);
          for (const record of [
            declaration,
            declaration.block,
            ...declaration.block.nodes,
          ])
            assert.equal(record.filename, expected[0], mode);
          assert.deepEqual(seen, [expected], mode);
          assert.deepEqual(imageWarnings(doc), [expected], mode);
          assert.equal(
            render(doc),
            (renamed ? '<p>First</p>' : '') +
              '<img src="x">' +
              (own ? 'found' : 'missing'),
            mode,
          );

          const retained = filter.sources(declaration);
          assert.equal(declaration.metadata.registry, retained);
          assert.equal(declaration.metadata.origins, retained[origin]);
          assert.equal(retained === filter.sources(doc), own);
          if (!own) continue;
          // The enclosing Block can no longer supply an inherited source.
          accepted.nodes.pop();
          const moved = {
            type: 'Block',
            nodes: [doc, declaration, doc.nodes.pop()],
          };
          declaration.block.nodes.push(...parseAt(':probe', name).nodes);
          filter(moved, {probe: probeSource(seen)});
          assert.deepEqual(seen, [expected, expected]);
          assert.deepEqual(imageWarnings(moved), [expected]);
          assert.equal(
            render(moved),
            (renamed ? '<p>First</p>' : '') + '<img src="x">foundfound',
          );
        }
      }
    },
  );
}

test('syntax validation checks a declaration before inheriting its frame', () => {
  const source = 'mixin card\n  img(src=x)';
  for (const renamed of [false, true]) {
    for (const mode of ['own', 'transplanted', 'foreign']) {
      const parts = [0, 1].map(() => link.assemble(generate(source)));
      const [other, item] = parts.map((part) => part.nodes.pop());
      if (mode === 'transplanted') item.nodes = other.nodes;
      if (mode === 'foreign') item.nodes = generate(source).nodes.pop().nodes;
      const key = item.filename;
      const nodes = renamed ? [generate('p First'), ...parts] : parts;
      const doc = link.assemble({type: 'Block', nodes});
      doc.nodes.push(...parseAt(':reuse\n+card').nodes);
      const filters = {reuse: {type: 'syntax', filter: () => [item]}};
      const filename = mode === 'own' && renamed ? key + ' [fragment 2]' : key;
      const expected = mode === 'own' ? source : '';
      // Charge the image in each candidate validation pass before acceptance.
      for (const limit of [21, 31, 41]) {
        const astNodes = limit + (renamed ? 14 : 0);
        assert.throws(
          () => filter(doc, filters, {compilationLimits: {astNodes}}),
          {
            code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
            line: 2,
            column: 3,
            filename,
            source: expected,
          },
        );
        assert.equal(item.filename, key);
      }
      filter(doc, filters);
      assert.deepEqual(imageWarnings(doc), [[filename, expected]]);
    }
  }
});

for (const edit of ['getter', 'delete', 'replace']) {
  test(
    'syntax limit diagnostics reuse accepted registry edges (' + edit + ')',
    () => {
      const source = 'mixin card\n  img(src=x)';
      const binding = Symbol.for('pugneum.sourceRegistry');
      const origins = Symbol.for('pugneum.generatedSourceOrigins');
      for (const side of ['declaration', 'publisher']) {
        for (const field of [origins, binding]) {
          // Stop before the declaration, at the image in each validation
          // pass, or after enough budget for the complete output.
          for (const astNodes of [12, 20, 45, 60, 200]) {
            const donor = link.assemble(generate(source));
            const item = donor.nodes.pop();
            const [card] = item.nodes;
            const key = item.filename;
            const host = link.assemble({
              type: 'Block',
              nodes: [generate('p First'), donor],
            });
            host.nodes = [item];
            const record = side === 'declaration' ? card : host;
            const owner = field === binding ? record : filter.sources(record);
            const value = owner[field];
            let reads = 0;
            if (edit === 'getter')
              Object.defineProperty(owner, field, {
                get() {
                  assert.equal(this, owner);
                  assert.equal(++reads, 1);
                  return value;
                },
              });
            const [probe] = parseAt(':probe', key).nodes;
            Object.defineProperty(probe, 'filename', {
              get() {
                if (edit === 'delete') delete owner[field];
                if (edit === 'replace')
                  Object.defineProperty(owner, field, {value: {}});
                return key;
              },
            });
            let later = 0;
            Object.defineProperty(card.block.nodes[0], 'name', {
              get() {
                later++;
                return 'img';
              },
            });
            card.block.nodes.unshift(probe);
            const doc = parseAt(':reuse\n+card');
            const before = structuredClone(doc);
            const seen = [];
            const run = () =>
              filter(
                doc,
                {
                  reuse: {type: 'syntax', filter: () => [host]},
                  probe: probeSource(seen),
                },
                {compilationLimits: {astNodes}},
              );
            const filename = key + ' [fragment 2]';
            const early = astNodes === 12;
            if (astNodes < 200) {
              assert.throws(
                run,
                {
                  code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
                  resource: 'astNodes',
                  attempted: astNodes + 1,
                  limit: astNodes,
                  line: early ? 1 : 2,
                  column: early ? 1 : 3,
                  filename,
                  source,
                },
                side,
              );
              assert.deepEqual(seen, []);
              assert.deepEqual(doc, before);
              assert.equal(filter.sources(doc), undefined);
            } else {
              run();
              assert.deepEqual(seen, [[filename, source]]);
              assert.deepEqual(imageWarnings(doc), seen);
            }
            assert.equal(
              reads,
              Number(edit === 'getter' && (!early || record === host)),
            );
            assert.equal(later, Number(astNodes > 20));
            assert.equal(item.filename, key);
          }
        }
      }
    },
  );
}

test('a foreign declaration leaves its enclosing source available', () => {
  const source = 'img(src=parent)';
  for (const conflict of [true, false]) {
    const parent = link.assemble(generate(source));
    const child = link.assemble(generate('mixin card\n  img(src=child)'));
    const item = parent.nodes.pop();
    const key = item.filename;
    const declaration = child.nodes.pop().nodes.pop();
    declaration.block.nodes.push(...parseAt(':probe', key).nodes);
    item.nodes.push(...parseAt(':probe', key).nodes, declaration);
    const doc = link.assemble(
      conflict ? {type: 'Block', nodes: [generate('p First'), parent]} : parent,
    );
    doc.nodes.push(...parseAt(':reuse\n+card').nodes);
    const seen = [];
    filter(doc, {
      reuse: {type: 'syntax', filter: () => [item]},
      probe: probeSource(seen),
    });
    const expected = [
      [key + ' [fragment 2]', source],
      [key, ''],
    ];
    assert.deepEqual(seen, expected);
    for (const tree of [
      doc,
      walk(doc, null, {clone: true}),
      link.assemble(doc),
    ])
      assert.deepEqual(imageWarnings(tree), expected);
  }
});

test('a moved declaration checks the enclosing Block at each public stage', () => {
  const source = 'img(src=parent)';
  const child = 'mixin card\n  img(src=child)';
  for (const stage of ['direct', 'copy', 'assembly', 'syntax']) {
    for (const published of [false, true]) {
      let doc = generate(source);
      const donor = generate(child);
      const parent = doc.nodes[0];
      const key = parent.filename;
      const declaration = donor.nodes[0].nodes.pop();
      parent.nodes.push(...parseAt(':probe', key).nodes, declaration);
      declaration.block.nodes.push(...parseAt(':probe', key).nodes);
      if (stage === 'syntax') {
        doc.nodes.pop();
        doc.nodes.push(...parseAt(':reuse').nodes);
      }
      if (published) doc.nodes.push(donor);
      doc.nodes.push(...parseAt('+card').nodes);
      if (stage === 'copy') doc = walk(doc, null, {clone: true});
      if (stage === 'assembly') doc = link.assemble(doc);
      const seen = [];
      filter(doc, {
        reuse: {type: 'syntax', filter: () => [parent]},
        probe: probeSource(seen),
      });
      const suffix = key + ' [fragment 2]';
      const expected = [
        [published ? key : suffix, source],
        published ? [suffix, child] : [key, ''],
      ];
      assert.deepEqual(seen, expected, stage);
      for (const tree of [
        doc,
        walk(doc, null, {clone: true}),
        link.assemble(doc),
      ])
        assert.deepEqual(imageWarnings(tree), expected, stage);
      assert.equal(
        render(doc),
        '<img src="parent">found<img src="child">' +
          (published ? 'found' : 'missing'),
      );
    }
  }
});

test('a declaration beside a generated sibling needs its own publisher', () => {
  const source = 'img(src=parent)';
  const child = 'mixin card\n  img(src=child)';
  for (const stage of ['syntax', 'direct', 'copy', 'assembly']) {
    for (const mode of ['exact', 'copy', 'absent', 'override']) {
      let doc = generate(source);
      const donor = generate(child);
      const declaration = donor.nodes[0].nodes.pop();
      const key = declaration.filename;
      declaration.block.nodes.push(...parseAt(':probe', key).nodes);
      doc.nodes.push(
        stage === 'syntax' ? parseAt(':reuse').nodes[0] : declaration,
        ...parseAt('+card').nodes,
      );
      if (mode === 'exact') doc.nodes.push(donor);
      if (mode === 'copy') doc.nodes.push(walk(donor, null, {clone: true}));
      if (stage === 'copy') doc = walk(doc, null, {clone: true});
      if (stage === 'assembly') doc = link.assemble(doc);
      const seen = [];
      const options =
        mode === 'override' ? {sources: {[key]: 'p Override'}} : {};
      filter(
        doc,
        {
          reuse: {type: 'syntax', filter: () => [declaration]},
          probe: probeSource(seen),
        },
        options,
      );
      const suffix = key + ' [fragment 2]';
      const published = mode === 'exact' || mode === 'copy';
      const expected = [
        [published ? key : suffix, source],
        published
          ? [suffix, child]
          : [key, mode === 'override' ? 'p Override' : ''],
      ];
      assert.deepEqual(seen, [expected[1]], stage);
      const warnings = [];
      link.resolve(doc, {...options, warnings});
      assert.deepEqual(
        warnings.map(({filename, source}) => [filename, source]),
        expected,
        stage,
      );
      assert.equal(
        render(doc),
        '<img src="parent"><img src="child">' +
          (mode === 'absent' ? 'missing' : 'found'),
      );
    }
  }
});

test('a detached generated Block cannot lend its declaration a source', () => {
  const source = 'mixin card\n  img(src=x)';
  const parent = 'p Other';
  for (const mode of [
    'generated',
    'copy',
    'assembly',
    'syntax',
    'bare',
    'wrapped',
    'fresh',
  ]) {
    let doc = generate(parent);
    const donor = generate(source);
    const item = donor.nodes.pop();
    const key = item.filename;
    const fresh = mode === 'fresh';
    const [card] = fresh ? parseAt(source, key).nodes : item.nodes;
    card.block.nodes.push(...parseAt(':probe', key).nodes);
    if (fresh) doc.nodes[0].nodes.push(card);
    else if (mode === 'bare') doc.nodes.push(card);
    else if (mode === 'wrapped') doc.nodes.push({type: 'Block', nodes: [card]});
    else if (mode === 'syntax') doc.nodes.push(...parseAt(':reuse').nodes);
    else doc.nodes.push(item);
    doc.nodes.push(...parseAt('+card').nodes);
    if (mode === 'copy') doc = walk(doc, null, {clone: true});
    if (mode === 'assembly') doc = link.assemble(doc);
    const seen = [];
    filter(doc, {
      probe: probeSource(seen),
      reuse: {type: 'syntax', filter: () => [item]},
    });
    const expected = fresh ? parent : '';
    assert.deepEqual(seen, [[key, expected]], mode);
    assert.equal(
      render(doc),
      '<p>Other</p><img src="x">' + (fresh ? 'found' : 'missing'),
    );
    assert.throws(() => render(doc, {compilationLimits: {outputBytes: 12}}), {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      line: 2,
      filename: key,
      source: expected,
    });
    for (const stage of [link.resolve, link]) {
      const warnings = [];
      stage(doc, {warnings});
      assert.deepEqual(
        warnings.map(({filename, source}) => [filename, source]),
        seen,
        mode,
      );
    }
    if (!fresh) {
      doc.nodes.push(donor);
      const [[name, frame]] = imageWarnings(doc);
      // Assembly may already have moved the unrelated publisher.
      assert.notEqual(name, doc.nodes[0].filename, mode);
      assert.equal(frame, source, mode);
    }
  }
});

test('syntax preserves a failed registration on either side of a callback', () => {
  const source = 'mixin card\n  img(src=x)';
  for (const reverse of [false, true]) {
    for (const nested of [false, true]) {
      for (const local of [false, true]) {
        const donor = link.assemble(generate(source));
        const target = link.assemble(generate(source));
        const original = donor.nodes.pop();
        target.nodes.pop();
        const key = original.filename;
        const [card] = original.nodes;
        const nodes = reverse ? [target, donor] : [donor, target];
        const doc = link.assemble({type: 'Block', nodes});
        // The third generation shares a spelling and text with the merged
        // entry. Neither contributor published this enclosing Block.
        const holder = generate(source).nodes.pop();
        const [reuse] = parseAt(':reuse', local ? key : 'host.pg').nodes;
        holder.nodes = [nested ? reuse : card];
        doc.nodes.push(nested ? holder : reuse, ...parseAt('+card').nodes);
        card.block.nodes.push(...parseAt(':probe', key).nodes);
        const seen = [];
        filter(doc, {
          reuse: {type: 'syntax', filter: () => [nested ? card : holder]},
          probe: probeSource(seen),
        });
        assert.deepEqual(seen, [[key, '']]);
        assert.deepEqual(imageWarnings(doc), seen);
        doc.nodes.push(donor);
        assert.deepEqual(
          imageWarnings(doc).map(([, source]) => source),
          [source],
        );
      }
    }
  }
});

test('a declaration follows the presence of the receiving origin', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const parent = 'p Other';
  for (const when of [
    'before',
    'earlier filter',
    'descriptor',
    'nested serialization',
  ]) {
    for (const restore of [true, false]) {
      for (const nested of [false, true]) {
        const doc = generate(parent);
        const donor = generate('mixin card\n  img(src=child)');
        const card = donor.nodes[0].nodes.pop();
        const key = card.filename;
        const table = filter.sources(doc)[origins];
        const origin = table[key];
        const [probe] = parseAt(':probe', key).nodes;
        card.block.nodes.push(probe);
        (nested ? doc.nodes[0] : doc).nodes.push(card);
        doc.nodes.push(...parseAt('+card').nodes);
        function change() {
          if (restore) table[key] = origin;
          else delete table[key];
          return '';
        }
        const warnings = [];
        if (when === 'earlier filter')
          doc.nodes.unshift(...parseAt(':edit').nodes);
        if (when === 'nested serialization') {
          probe.block = parseAt('mixin unused\n  p note\np body');
          warnings.push = function (warning) {
            assert.equal(warning.code, 'PUGNEUM:UNUSED_MIXIN');
            change();
            return Array.prototype.push.call(this, warning);
          };
        }
        const expected = restore ? '' : parent;
        const seen = [];
        const before = Object.getOwnPropertyDescriptors(probe);
        function run(fail) {
          if (restore) delete table[key];
          else table[key] = origin;
          if (when === 'before') change();
          return filter(
            doc,
            {
              edit: {type: 'text', filter: change},
              probe: {
                get type() {
                  if (when === 'descriptor') change();
                  return 'text';
                },
                filter(...args) {
                  if (fail) throw Error('retry');
                  return probeSource(seen).filter(...args);
                },
              },
            },
            {filename: 'host.pg', warnings},
          );
        }
        assert.throws(
          () => run(true),
          {
            code: 'PUGNEUM:FILTER_ERROR',
            filename: key,
            source: expected,
          },
          when,
        );
        assert.deepEqual(Object.getOwnPropertyDescriptors(probe), before);
        run(false);
        assert.deepEqual(seen, [[key, expected]], when);
        assert.deepEqual(imageWarnings(doc), seen, when);
        assert.equal(
          render(doc),
          '<p>Other</p><img src="child">' + (restore ? 'missing' : 'found'),
        );
      }
    }
  }
});

for (const when of ['an earlier callback', 'nested serialization']) {
  test('a declaration rechecks local registrations after ' + when, () => {
    const source = 'mixin card\n  img(src=x)';
    const origins = Symbol.for('pugneum.generatedSourceOrigins');
    const nested = when === 'nested serialization';
    for (const extra of [false, true]) {
      for (const field of ['source', 'origin']) {
        for (const edit of ['unchanged', 'restore', 'revoke']) {
          const donor = link.assemble(generate(source));
          const item = donor.nodes.pop();
          const key = item.filename;
          const doc = !extra
            ? link.assemble(donor)
            : nested
            ? link.assemble(donor, {sources: {'other.pg': 'p Other'}})
            : link.assemble({
                type: 'Block',
                nodes: [donor, generate('p Other')],
              });
          const [probe] = parseAt(':probe', key).nodes;
          item.nodes[0].block.nodes.push(probe);
          const registry = filter.sources(donor);
          const table = field === 'source' ? registry : registry[origins];
          const original = table[key];
          if (edit !== 'revoke') table[key] = 'edited';
          let edits = 0;
          function change() {
            edits++;
            table[key] = edit === 'restore' ? original : 'edited';
            return '';
          }
          const warnings = [];
          if (nested) {
            probe.block = parseAt('mixin unused\n  p note\np body');
            warnings.push = function (warning) {
              assert.equal(warning.code, 'PUGNEUM:UNUSED_MIXIN');
              change();
              return Array.prototype.push.call(this, warning);
            };
          } else doc.nodes.push(...parseAt(':edit').nodes);
          doc.nodes.push(item, ...parseAt('+card').nodes);
          const options = {filename: 'host.pg', warnings};
          const expected = [[key, edit === 'restore' ? source : '']];
          const before = table[key];
          const filters = {
            edit: {type: 'text', filter: change},
            probe: {
              type: 'text',
              filter() {
                throw Error('probe failed');
              },
            },
          };
          assert.throws(() => filter(doc, filters, options), {
            code: 'PUGNEUM:FILTER_ERROR',
            filename: key,
            source: expected[0][1],
          });
          assert.equal(edits, 1);
          table[key] = before;
          edits = 0;
          warnings.length = 0;
          const seen = [];
          filters.probe = probeSource(seen);
          filter(doc, filters, options);
          assert.equal(edits, 1);
          assert.deepEqual(seen, expected, field + ' ' + edit);
          assert.deepEqual(imageWarnings(doc), expected);
          assert.equal(
            render(doc),
            (extra && !nested ? '<p>Other</p>' : '') +
              '<img src="x">' +
              (edit === 'restore' ? 'found' : 'missing'),
          );
        }
      }
    }
  });
}

for (const stage of ['filter', 'walk', 'assembly', 'syntax']) {
  test(stage + ' uses the effective registry of a moved declaration', () => {
    const source = 'mixin card\n  img(src=x)';
    const parent = 'p Unrelated';
    const binding = Symbol.for('pugneum.sourceRegistry');
    for (const kind of ['own', 'inherited', 'getter', 'override', 'shadow']) {
      for (const publisher of ['present', 'missing', 'copy', 'unrelated']) {
        const donor = generate(source);
        const [original] = donor.nodes.pop().nodes;
        const card = kind === 'own' ? original : Object.create(original);
        const key = card.filename;
        card.block.nodes.push(...parseAt(':probe', key).nodes);
        let doc = generate(parent);
        const local = kind === 'shadow' || kind === 'override';
        let reads = 0;
        if (local || kind === 'getter') {
          const registry = filter.sources(original);
          Object.defineProperty(original, binding, {
            get() {
              assert.equal(this, card);
              reads++;
              return registry;
            },
          });
          if (local)
            Object.defineProperty(card, binding, {
              configurable: true,
              value: kind === 'override' ? filter.sources(doc) : undefined,
            });
        }
        const [reuse] = parseAt(':reuse', key).nodes;
        doc.nodes[0].nodes.push(stage === 'syntax' ? reuse : card);
        if (publisher === 'present') doc.nodes.push(donor);
        if (publisher === 'copy')
          doc.nodes.push(walk(donor, null, {clone: true}));
        if (publisher === 'unrelated') {
          const other = generate(source);
          other.nodes.pop();
          doc.nodes.push(other);
        }
        doc.nodes.push(...parseAt('+card').nodes);
        if (stage === 'walk') doc = walk(doc, null, {clone: true});
        if (stage === 'assembly') doc = link.assemble(doc);
        const seen = [];
        filter(doc, {
          probe: probeSource(seen),
          reuse: {type: 'syntax', filter: () => [card]},
        });
        const matching = publisher === 'present' || publisher === 'copy';
        const filename = !local && matching ? key + ' [fragment 2]' : key;
        const frame = local ? parent : matching ? source : '';
        const label = kind + ' ' + publisher;
        assert.equal(reads, Number(kind === 'getter'), label);
        assert.deepEqual(seen, [[filename, frame]], label);
        assert.throws(
          () =>
            render(doc, {
              compilationLimits: {outputBytes: '<p>Unrelated</p>'.length},
            }),
          {code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED', filename, source: frame},
          label,
        );
        assert.deepEqual(imageWarnings(doc), seen, label);
        assert.equal(
          render(doc),
          '<p>Unrelated</p><img src="x">' + (frame ? 'found' : 'missing'),
          label,
        );
        if (local) assert.equal(reads, 0, label);
      }
    }
  });
}

test('a moved declaration cannot borrow a sibling after an enclosing rename', () => {
  const parent = 'img(src=parent)';
  const donor = generate('mixin card\n  img(src=child)');
  const declaration = donor.nodes[0].nodes.pop();
  const key = declaration.filename;
  const doc = link.assemble({
    type: 'Block',
    nodes: [generate('p Other'), generate(parent)],
  });
  doc.nodes[1].nodes[0].nodes.push(declaration);
  declaration.block.nodes.push(...parseAt(':probe', key).nodes);
  doc.nodes.push(...parseAt('+card').nodes);
  const seen = [];
  filter(doc, {probe: probeSource(seen)});
  assert.deepEqual(seen, [[key, '']]);
  assert.deepEqual(imageWarnings(doc), [
    [key + ' [fragment 2]', parent],
    [key, ''],
  ]);
});

test('checking a moved declaration reuses each stage’s accepted coordinates', () => {
  for (const stage of [render, link.resolve, link.assemble, link, filter]) {
    const doc = generate('img(src=parent)');
    const parent = doc.nodes[0];
    const declaration = generate(
      'mixin card\n  img(src=child)',
    ).nodes[0].nodes.pop();
    parent.nodes.push(declaration);
    doc.nodes.push(...parseAt('+card').nodes);
    const reads = [0, 0, 0];
    for (const [i, node] of [
      parent,
      declaration,
      declaration.block,
    ].entries()) {
      const filename = node.filename;
      Object.defineProperty(node, 'filename', {
        configurable: true,
        get() {
          reads[i]++;
          return filename;
        },
      });
    }
    stage(doc, {});
    // Filtering has separate input validation, traversal and output validation.
    assert.deepEqual(reads, stage === filter ? [3, 3, 3] : [1, 1, 1]);
  }
});

test('a helper retains the registration of a waiting declaration', () => {
  const source =
    'mixin card\n  img(src=a)\n  mixin row\n    img(src=b)\n  +row';
  const other = 'mixin row\n  img(src=c)';
  for (const reverse of [false, true]) {
    for (const mode of [
      'direct',
      'copy',
      'assembly',
      'syntax',
      'surviving',
      'shared',
      'independent',
      'published',
      'republished',
    ]) {
      const donor = link.assemble(generate(source));
      const target = link.assemble(generate(source));
      const original = donor.nodes.pop();
      const holder = target.nodes.pop();
      const [card] = original.nodes;
      const key = card.filename;
      let row = card.block.nodes[1];
      if (mode === 'independent') {
        const publication = generate(other);
        row = publication.nodes[0].nodes[0];
        card.block.nodes[1] = publication;
      }
      const shared = mode === 'shared';
      const surviving = shared || mode === 'surviving';
      if (!shared)
        for (const declaration of [card, row])
          declaration.block.nodes.unshift(...parseAt(':probe', key).nodes);
      holder.nodes = [
        mode === 'surviving' ? walk(card, null, {clone: true}) : card,
      ];
      const nodes = reverse ? [target, donor] : [donor, target];
      let doc = link.assemble({type: 'Block', nodes});
      if (surviving) doc.nodes.push(original, ...parseAt('+card').nodes);
      if (mode === 'syntax') doc.nodes.push(...parseAt(':reuse').nodes);
      else doc.nodes.push(holder);
      if (mode === 'published') doc.nodes.push(donor);
      if (mode === 'republished')
        doc.nodes.unshift(...parseAt(':publish').nodes);
      doc.nodes.push(...parseAt('+card').nodes);
      if (mode === 'copy') doc = walk(doc, null, {clone: true});
      if (mode === 'assembly') doc = link.assemble(doc);

      const published = mode === 'published' || mode === 'republished';
      const frame = [key, published ? source : ''];
      const own = [key + ' [fragment 2]', source];
      const expected = [
        ...(surviving ? [own, own] : []),
        frame,
        mode === 'independent' ? [key + ' [fragment 3]', other] : frame,
      ];
      // The same declaration object on both paths is accepted by the
      // read-only stages. Filtering requires independent structural records.
      if (!shared) {
        const seen = [];
        filter(doc, {
          probe: probeSource(seen),
          reuse: {type: 'syntax', filter: () => [holder]},
          publish: {type: 'syntax', filter: () => [donor]},
        });
        assert.deepEqual(seen, expected, mode);
      }
      assert.deepEqual(imageWarnings(doc), expected, mode);
      if (shared) {
        const outputBytes = '<img src="a"><img src="b"><img src="a">'.length;
        assert.throws(() => render(doc, {compilationLimits: {outputBytes}}), {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          filename: key,
          source: '',
          line: 4,
        });
      }
      if (!published) {
        doc.nodes.push(donor);
        assert.deepEqual(
          imageWarnings(doc).map(([, source]) => source),
          expected.map(([, frame]) => frame || source),
          mode,
        );
      }
    }
  }
});

test('a separately copied helper rechecks its donor with the outer declaration', () => {
  const source = 'mixin card\n  mixin row\n    img(src=b)\n  +row';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const local of [false, true]) {
    for (const restore of [true, false]) {
      const donor = link.assemble(generate(source));
      const target = link.assemble(generate(source));
      const original = donor.nodes.pop();
      const holder = local ? original : target.nodes.pop();
      const key = original.filename;
      const [card] = original.nodes;
      const row = walk(card.block.nodes[0], null, {clone: true});
      card.block.nodes[0] = row;
      holder.nodes = [card];
      row.block.nodes.push(...parseAt(':probe', key).nodes);
      const doc = link.assemble({
        type: 'Block',
        nodes: [donor, local ? generate('p Other') : target],
      });
      doc.nodes.push(
        ...parseAt(':edit').nodes,
        holder,
        ...parseAt('+card').nodes,
      );
      const tables = [card, row].map(
        (declaration) => filter.sources(declaration)[origins],
      );
      const origin = tables[0][key];
      if (restore) for (const table of tables) delete table[key];
      const seen = [];
      filter(doc, {
        edit: {
          type: 'text',
          filter() {
            for (const table of tables) {
              if (restore) table[key] = origin;
              else delete table[key];
            }
            return '';
          },
        },
        probe: probeSource(seen),
      });
      const expected = [[key, local && restore ? source : '']];
      assert.deepEqual(seen, expected);
      assert.deepEqual(imageWarnings(doc), expected);
    }
  }
});

test('a syntax helper follows publication within its own body', () => {
  const source = 'mixin card\n  mixin row\n    img(src=x)\n  +row';
  for (const fresh of [false, true]) {
    const donor = link.assemble(generate(source));
    const target = link.assemble(generate(source));
    const holder = target.nodes.pop();
    const [card] = donor.nodes.pop().nodes;
    const key = card.filename;
    const [row] = fresh
      ? parseAt('mixin row\n  img(src=x)', key).nodes
      : card.block.nodes;
    row.block.nodes.push(...parseAt(':probe\n:publish\n:probe', key).nodes);
    card.block.nodes[0] = parseAt(':reuse', key).nodes[0];
    holder.nodes = [card];
    const doc = link.assemble({type: 'Block', nodes: [donor, target]});
    doc.nodes.push(holder, ...parseAt('+card').nodes);
    const seen = [];
    filter(doc, {
      probe: probeSource(seen),
      reuse: {type: 'syntax', filter: () => [row]},
      publish: {type: 'syntax', filter: () => [donor]},
    });
    assert.deepEqual(seen, [
      [key, ''],
      [key, source],
    ]);
    assert.deepEqual(imageWarnings(doc), [[key, source]]);
    assert.equal(render(doc), '<img src="x">missingfound');
  }
});

test('an intervening helper preserves each outstanding registration', () => {
  const source =
    'mixin card\n  img(src=a)\n  mixin row\n    img(src=c)\n  +row';
  const other = 'mixin middle\n  img(src=b)';
  for (const reverse of [false, true]) {
    for (const syntax of [false, true]) {
      for (const publish of ['neither', 'card', 'middle', 'both']) {
        const donor = link.assemble(generate(source));
        const target = link.assemble(generate(source));
        const [card] = donor.nodes.pop().nodes;
        const row = walk(card.block.nodes[1], null, {clone: true});
        const holder = target.nodes.pop();
        const key = card.filename;
        // The middle declaration is already waiting for a different donor.
        const library = generate(other);
        const host = generate('p Other');
        host.nodes.push(library.nodes[0].nodes.pop());
        const middle = link.assemble(host).nodes.pop();
        middle.block.nodes.push(row, ...parseAt('+row', key).nodes);
        card.block.nodes.splice(1, 2, middle, ...parseAt('+middle', key).nodes);
        holder.nodes = [card];
        for (const declaration of [card, middle, row])
          declaration.block.nodes.unshift(...parseAt(':probe', key).nodes);
        const nodes = reverse ? [target, donor] : [donor, target];
        const doc = link.assemble({type: 'Block', nodes});
        doc.nodes.push(
          syntax ? parseAt(':reuse').nodes[0] : holder,
          ...parseAt('+card').nodes,
        );
        const a = publish === 'both' || publish === 'card';
        const b = publish === 'both' || publish === 'middle';
        if (a) doc.nodes.push(donor);
        if (b) doc.nodes.push(library);
        const seen = [];
        filter(doc, {
          probe: probeSource(seen),
          reuse: {type: 'syntax', filter: () => [holder]},
        });
        const expected = [a ? source : '', b ? other : '', a ? source : ''];
        assert.deepEqual(
          seen.map(([, frame]) => frame),
          expected,
          publish,
        );
        assert.deepEqual(imageWarnings(doc), seen, publish);
      }
    }
  }
});

test('a callback refreshes a declaration across a nested publisher', () => {
  const source = 'mixin card\n  mixin row\n    img(src=x)\n  +row';
  for (const restore of [false, true]) {
    const parts = [0, 1].map(() => link.assemble(generate(source)));
    const [original] = parts.map((part) => part.nodes.pop());
    const [card] = original.nodes;
    const key = card.filename;
    const row = walk(card.block.nodes[0], null, {clone: true});
    row.block.nodes.push(...parseAt(':probe', key).nodes);
    // The inner publisher stays fixed. The outer registration can change
    // while the copied row's map remains equivalent to the merged primary.
    const library = generate('p Library');
    library.nodes[0].nodes.push(row);
    card.block.nodes[0] = library;
    const doc = link.assemble({type: 'Block', nodes: parts});
    doc.nodes.push(
      ...parseAt(':edit').nodes,
      original,
      ...parseAt('+card').nodes,
    );
    const registry = filter.sources(card);
    if (restore) registry[key] = 'edited';
    const seen = [];
    filter(doc, {
      edit: {
        type: 'text',
        filter() {
          registry[key] = restore ? source : 'edited';
          return '';
        },
      },
      probe: probeSource(seen),
    });
    assert.deepEqual(seen, [[key, restore ? source : '']]);
    assert.deepEqual(imageWarnings(doc), seen);
  }
});

test('two references to the same declaration map check their own enclosing Blocks', () => {
  const source = 'mixin a\n  img(src=a)\nmixin b\n  img(src=b)';
  for (const reverse of [false, true]) {
    for (const stage of ['direct', 'copy', 'assembly', 'syntax']) {
      const donor = link.assemble(generate(source));
      const target = link.assemble(generate(source));
      const first = donor.nodes.pop();
      const second = target.nodes.pop();
      second.nodes = [first.nodes.pop()];
      const key = first.filename;
      const nodes = reverse ? [target, donor] : [donor, target];
      let doc = link.assemble({type: 'Block', nodes});
      const origins = Symbol.for('pugneum.generatedSourceOrigins');
      const registry = filter.sources(donor);
      for (const item of [first, second]) {
        item.nodes[0].metadata = Object.freeze({
          registry,
          origins: registry[origins],
        });
        item.nodes[0].block.nodes.push(...parseAt(':probe', key).nodes);
      }
      if (stage === 'syntax') doc.nodes.push(...parseAt(':reuse').nodes);
      else doc.nodes.push(first, second);
      doc.nodes.push(...parseAt('+a\n+b').nodes);
      if (stage === 'copy') doc = walk(doc, null, {clone: true});
      if (stage === 'assembly') doc = link.assemble(doc);
      const seen = [];
      filter(doc, {
        reuse: {type: 'syntax', filter: () => [first, second]},
        probe: probeSource(seen),
      });
      const expected = [
        [key + ' [fragment 2]', source],
        [key, ''],
      ];
      assert.deepEqual(seen, expected, stage);
      assert.deepEqual(imageWarnings(doc), expected, stage);
      const assembled = link.assemble(doc);
      assert.deepEqual(imageWarnings(assembled), expected, stage);
      const pair =
        stage === 'syntax'
          ? assembled.nodes[2].nodes
          : assembled.nodes.slice(2, 4);
      for (const [index, item] of pair.entries()) {
        const [declaration] = item.nodes;
        const retained = filter.sources(declaration);
        assert.equal(retained === filter.sources(assembled), index === 0);
        assert.equal(retained[declaration.filename], source);
        assert.equal(declaration.metadata.registry, retained);
        assert.equal(declaration.metadata.origins, retained[origins]);
      }
      assembled.nodes.push(donor);
      assert.deepEqual(
        imageWarnings(assembled),
        [expected[0], expected[0]],
        stage,
      );
    }
  }
});

test('shared ordinary bodies keep their own nested publisher', () => {
  const source = 'mixin inner\n  img(src=child)\n+inner';
  const inner = generate(source);
  const key = inner.nodes[0].filename;
  inner.nodes[0].nodes = parseAt(source, key).nodes;
  const body = {type: 'Block', nodes: [inner]};
  const doc = filter(parseAt(':make\n:other'), {
    make: {type: 'pugneum', filter: () => 'mixin a\n  p first'},
    other: {type: 'pugneum', filter: () => 'mixin b\n  p second'},
  });
  // These two generated paths share a registry. Preflight can visit the
  // ordinary body's children once. Both calls still enter the inner root.
  for (const item of doc.nodes) item.nodes[0].block = body;
  doc.nodes.push(...parseAt('+a\n+b').nodes);
  const expected = [key + ' [fragment 2]', source];
  assert.deepEqual(imageWarnings(doc), [expected, expected]);

  // An unrelated declaration needs both an active and a private copy.
  const parts = [0, 1].map(() =>
    link.assemble(generate('mixin local\n  p X', 'other.pg')),
  );
  const [first, second] = parts.map((part) => part.nodes.pop());
  second.nodes = [first.nodes[0]];
  const mixed = link.assemble({type: 'Block', nodes: parts});
  mixed.nodes.push(first, second);
  doc.nodes.push(mixed);
  assert.deepEqual(imageWarnings(doc), [expected, expected]);
});

test('shared ordinary children reserve each source once', () => {
  const {createCompilationContext} = require('pugneum-error');
  const parts = [0, 1].map(() => link.assemble(generate('p child')));
  const [first, second] = parts.map((part) => part.nodes.pop());
  const doc = link.assemble({type: 'Block', nodes: parts});
  const depth = 8;
  let child = first.nodes[0];
  for (let i = 0; i < depth; i++)
    child = {type: 'Block', nodes: [child, child]};
  first.nodes = [child];
  second.nodes = [child];
  doc.nodes.push(first, second);
  const validation = createCompilationContext();
  walk.validate(doc, {
    compilationContext: validation,
    maxDepth: walk.MAX_AST_DEPTH,
  });
  // Root, two publishers, two generated Blocks, two incoming edges,
  // two edges per shared level, and the paragraph body and text.
  const astNodes = validation.snapshot().used.astNodes + 9 + 2 * depth;
  assert.throws(
    () =>
      link.resolve(doc, {compilationLimits: {astNodes, materializedNodes: 0}}),
    {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      resource: 'materializedNodes',
    },
  );
});

test('renderer limits follow each path to a shared declaration', () => {
  const source = 'mixin card\n  img(src=x)';
  for (const reverse of [false, true]) {
    for (const mode of ['clone', 'shared', 'shared parent']) {
      const donor = link.assemble(generate(source));
      const target = link.assemble(generate(source));
      const first = donor.nodes.pop();
      const second = target.nodes.pop();
      const key = first.filename;
      const doc = link.assemble({type: 'Block', nodes: [donor, target]});
      if (mode === 'shared parent')
        first.nodes = [{type: 'Block', nodes: first.nodes}];
      second.nodes = [
        mode === 'clone'
          ? walk(first.nodes[0], null, {clone: true})
          : first.nodes[0],
      ];
      const parts = reverse ? [second, first] : [first, second];
      for (const item of parts) doc.nodes.push(item, ...parseAt('+card').nodes);
      const image = '<img src="x">';
      assert.equal(render(doc), image.repeat(2));
      if (mode === 'shared') {
        // Stop validation at the second incoming edge, before its schema
        // is reused. The first declaration has already reserved its name.
        for (const stage of [render, link.resolve])
          assert.throws(() => stage(doc, {compilationLimits: {astNodes: 20}}), {
            code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
            resource: 'astNodes',
            filename: reverse ? key + ' [fragment 2]' : key,
            source: reverse ? source : '',
          });
      }
      for (const [index, item] of parts.entries()) {
        const outputBytes = index * Buffer.byteLength(image);
        assert.throws(() => render(doc, {compilationLimits: {outputBytes}}), {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          resource: 'outputBytes',
          filename: item === first ? key + ' [fragment 2]' : key,
          source: item === first ? source : '',
        });
      }
    }
  }
});

for (const stage of ['resolution', 'includes', 'nested includes']) {
  test(stage + ' checks each path to a shared declaration', () => {
    const source = 'mixin card\n  img(src=x)';
    function include(ast) {
      const [node] = parseAt('include dep.pg').nodes;
      node.file.ast = ast;
      return node;
    }
    for (const reverse of [false, true]) {
      for (const mode of ['same owner', 'clone', 'shared']) {
        const donor = link.assemble(generate(source));
        const target = link.assemble(generate(source));
        const first = donor.nodes.pop();
        const other = target.nodes.pop();
        const second =
          mode === 'same owner' ? walk(first, null, {clone: true}) : other;
        const key = first.filename;
        const declaration = first.nodes[0];
        declaration.meta = Object.freeze({registry: filter.sources(donor)});
        const returned =
          mode === 'clone'
            ? walk(declaration, null, {clone: true})
            : declaration;
        second.nodes = [returned];
        const doc = link.assemble({type: 'Block', nodes: [donor, target]});
        const parts = reverse ? [second, first] : [first, second];
        const nested = {type: 'Block', nodes: [declaration]};
        for (const part of parts) {
          if (stage === 'nested includes')
            part.nodes = [
              include(
                part.nodes[0] === declaration
                  ? nested
                  : {type: 'Block', nodes: [returned]},
              ),
            ];
          doc.nodes.push(
            stage === 'resolution' ? part : include(part),
            ...parseAt('+card').nodes,
          );
        }
        const own = mode === 'same owner' ? key : key + ' [fragment 2]';
        const expected = parts.map((part) =>
          part === first || mode === 'same owner' ? [own, source] : [key, ''],
        );
        if (stage === 'resolution') {
          assert.deepEqual(imageWarnings(doc), expected, mode);
        } else {
          const warnings = [];
          link(doc, {warnings});
          assert.deepEqual(
            warnings.map(({filename, source}) => [filename, source]),
            expected,
            mode,
          );
          const assembled = link.assemble(doc);
          assert.deepEqual(imageWarnings(assembled), expected, mode);
          for (const [i, [, frame]] of expected.entries()) {
            const item = assembled.nodes[2 + i * 2].nodes[0];
            const copy = stage === 'nested includes' ? item.nodes[0] : item;
            assert.equal(
              filter.sources(copy) === filter.sources(assembled),
              !!frame,
            );
            assert.equal(copy.meta.registry, filter.sources(copy));
          }
          assembled.nodes.push(donor);
          assert.deepEqual(imageWarnings(assembled), [
            [own, source],
            [own, source],
          ]);
        }
        assert.equal(declaration.filename, key);
        assert.equal(declaration.meta.registry, filter.sources(donor));
      }
    }
  });
}

test('expanded image metadata follows the declaration used by that call', () => {
  const source = 'mixin card\n  img(src=x)';
  for (const reverse of [false, true]) {
    for (const shared of [false, true]) {
      const donor = link.assemble(generate(source));
      const target = link.assemble(generate(source));
      const first = donor.nodes.pop();
      const second = target.nodes.pop();
      const key = first.filename;
      const declaration = first.nodes[0];
      const registry = filter.sources(donor);
      const origins = Symbol.for('pugneum.generatedSourceOrigins');
      declaration.block.nodes[0].meta = Object.freeze({
        registry,
        origins: registry[origins],
      });
      second.nodes = [
        shared ? declaration : walk(declaration, null, {clone: true}),
      ];
      const doc = link.assemble({type: 'Block', nodes: [donor, target]});
      const parts = reverse ? [second, first] : [first, second];
      for (const part of parts) doc.nodes.push(part, ...parseAt('+card').nodes);
      const result = link.resolve(doc);
      const images = [];
      walk(result, (node) => {
        if (node.type === 'Tag') images.push(node);
      });
      assert.equal(images.length, 2);
      for (const [i, image] of images.entries()) {
        const name = parts[i] === first ? key + ' [fragment 2]' : key;
        assert.equal(image.meta.registry[name], source);
        assert.equal(image.meta.origins, image.meta.registry[origins]);
        assert.notEqual(image.meta.registry, filter.sources(result));
        assert.equal(image.filename, name);
      }
    }
  }
});

test('ordinary declarations track usage under each inherited publisher', () => {
  const text = 'mixin card\n  img(src=x)';
  for (const mode of ['distinct', 'equal text', 'same publisher']) {
    for (const reverse of [false, true]) {
      for (const shared of [false, true]) {
        const left = text + '\n//- left';
        const right = mode === 'distinct' ? text + '\n//- right' : left;
        const sources = reverse ? [right, left] : [left, right];
        const parts = sources.map((source) => generate(source));
        const key = parts[0].nodes[0].filename;
        // An ordinary parser declaration inherits the incoming source. It
        // has no private reference even if both occurrences share the node.
        const [card] = parseAt(text, key).nodes;
        parts[0].nodes[0].nodes = [card];
        parts[1].nodes[0].nodes = [
          shared ? card : walk(card, null, {clone: true}),
        ];
        const frames = [
          [key, sources[0]],
          [left === right ? key : key + ' [fragment 2]', sources[1]],
        ];
        for (const calls of [[1], [0], [], [0, 1]]) {
          const nodes = [];
          for (const [i, part] of parts.entries()) {
            nodes.push(mode === 'same publisher' ? part.nodes[0] : part);
            if (calls.includes(i)) nodes.push(...parseAt('+card').nodes);
          }
          const doc = mode === 'same publisher' ? parts[0] : {type: 'Block'};
          doc.nodes = nodes;
          const unused =
            shared && mode === 'same publisher'
              ? calls.length
                ? []
                : [frames[0]]
              : frames.filter((_, i) => !calls.includes(i));
          for (const stage of [render, link.resolve]) {
            const warnings = [];
            const output = stage(doc, {filename: 'host.pg', warnings});
            const html = stage === render ? output : render(output);
            assert.equal(html, '<img src="x">'.repeat(calls.length));
            const warningsAt = (code) =>
              warnings
                .filter((w) => w.code === 'PUGNEUM:' + code)
                .map(({filename, source}) => [filename, source]);
            assert.deepEqual(warningsAt('UNUSED_MIXIN'), unused, mode);
            if (stage === link.resolve)
              assert.deepEqual(
                warningsAt('IMG_WITHOUT_ALT'),
                calls.map((i) => frames[i]),
                mode,
              );
          }
          assert.equal(card.filename, key);
        }
      }
    }
  }
});

for (const [stage, run] of [
  ['renderer', render],
  ['resolver', link.resolve],
]) {
  test(stage + ' tracks use of a shared declaration by source', () => {
    const source = 'mixin card\n  img(src=x)';
    for (const reverse of [false, true]) {
      for (const used of ['owner', 'foreign', 'neither']) {
        const donor = link.assemble(generate(source));
        const target = link.assemble(generate(source));
        const owner = donor.nodes.pop();
        const foreign = target.nodes.pop();
        foreign.nodes = [owner.nodes[0]];
        const doc = link.assemble({type: 'Block', nodes: [donor, target]});
        for (const part of reverse ? [foreign, owner] : [owner, foreign]) {
          doc.nodes.push(part);
          if (used === (part === owner ? 'owner' : 'foreign'))
            doc.nodes.push(...parseAt('+card').nodes);
        }
        const warnings = [];
        run(doc, {filename: 'host.pg', warnings});
        const unused = warnings.filter(
          (w) => w.code === 'PUGNEUM:UNUSED_MIXIN',
        );
        assert.deepEqual(
          unused.map(({filename, source}) => [filename, source]),
          used === 'owner' ? [] : [[owner.filename + ' [fragment 2]', source]],
          used,
        );
      }
    }
  });
}

for (const stage of ['assembly', 'syntax']) {
  test(stage + ' preserves source aliases on accepted child lists', () => {
    const source = 'mixin a\n  img(src=a)\nmixin b\n  img(src=b)';
    const origins = Symbol.for('pugneum.generatedSourceOrigins');
    for (const mode of ['data', 'inherited', 'accessor', 'inherited getter']) {
      const donor = link.assemble(generate(source));
      const target = link.assemble(generate(source));
      const first = donor.nodes.pop();
      const second = target.nodes.pop();
      second.nodes = [first.nodes.pop()];
      const doc = link.assemble({type: 'Block', nodes: [donor, target]});
      const {block} = second.nodes[0];
      const list = block.nodes;
      const registry = filter.sources(donor);
      let reads = 0;
      list.meta = Object.freeze({
        registry,
        origins: registry[origins],
        get opaque() {
          assert.fail('application accessors must stay lazy');
        },
      });
      const common = Object.freeze({registry});
      list.common = first.nodes[0].block.nodes.common = common;
      let owner = block;
      if (mode.startsWith('inherited')) {
        delete block.nodes;
        owner = {nodes: list};
        Object.setPrototypeOf(block, owner);
      }
      const getter = mode === 'accessor' || mode === 'inherited getter';
      if (getter)
        Object.defineProperty(owner, 'nodes', {
          configurable: true,
          get() {
            reads++;
            return list;
          },
        });
      let output, pair;
      if (stage === 'assembly') {
        doc.nodes.push(first, second);
        output = link.assemble(doc);
        pair = output.nodes.slice(2);
      } else {
        const [reuse] = parseAt(':reuse').nodes;
        doc.nodes.push(reuse);
        output = filter(doc, {
          reuse: {type: 'syntax', filter: () => [first, second]},
        });
        pair = reuse.nodes;
      }
      const declaration = pair[1].nodes[0];
      const retained = filter.sources(declaration);
      const copy = declaration.block.nodes;
      assert.equal(reads, Number(getter), mode);
      assert.notEqual(copy, list);
      assert.equal(copy.common, pair[0].nodes[0].block.nodes.common);
      assert.ok(Object.isFrozen(copy.meta));
      assert.notEqual(retained, filter.sources(output));
      assert.equal(copy.meta.registry, retained, mode);
      assert.equal(copy.meta.origins, retained[origins], mode);
      assert.equal(list.meta.registry, registry);
    }
  });
}

test('a transplanted declaration can rejoin its own publisher', () => {
  const source = 'mixin card\n  img(src=x)';
  for (const index of [1, 0]) {
    for (const order of ['before', 'after', 'later']) {
      const parts = [0, 1].map(() => link.assemble(generate(source)));
      const items = parts.map((part) => part.nodes.pop());
      const item = items[index];
      const donor = parts[1 - index];
      item.nodes = items[1 - index].nodes;
      const joined = link.assemble({type: 'Block', nodes: parts});
      const [reuse, publish, call] = parseAt(':reuse\n:publish\n+card').nodes;
      if (order === 'before') joined.nodes.push(publish);
      joined.nodes.push(reuse);
      if (order === 'after') joined.nodes.push(publish);
      joined.nodes.push(call);
      filter(joined, {
        reuse: {type: 'syntax', filter: () => [item]},
        publish: {type: 'syntax', filter: () => [donor]},
      });
      const copy = walk(joined, null, {clone: true});
      if (order === 'later') {
        assert.deepEqual(imageWarnings(copy), [[item.filename, '']]);
        copy.nodes.push(donor);
      }
      const saved = copy.nodes[joined.nodes.indexOf(reuse)].nodes[0].nodes[0];
      saved.block.nodes.push(...parseAt(':probe', saved.filename).nodes);
      const seen = [];
      filter(copy, {probe: probeSource(seen)});
      assert.deepEqual(seen, [[item.filename, source]]);
      assert.deepEqual(imageWarnings(copy), seen);
      assert.equal(render(copy), '<img src="x">found');
    }
  }
});

test('a waiting declaration still requires its donor after source or origin restoration', () => {
  const source = 'mixin card\n  img(src=x)';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const field of ['source', 'origin']) {
    const table = (node) =>
      field === 'source' ? filter.sources(node) : filter.sources(node)[origins];
    for (const reverse of [false, true]) {
      for (const when of ['after', 'before', 'callback']) {
        const donor = link.assemble(generate(source));
        const target = link.assemble(generate(source));
        const item = target.nodes.pop();
        const key = item.filename;
        item.nodes = donor.nodes.pop().nodes;
        const nodes = reverse ? [target, donor] : [donor, target];
        const doc = link.assemble({type: 'Block', nodes});
        const original = table(donor)[key];
        table(donor)[key] = 'other';
        if (when === 'before') table(donor)[key] = original;
        const [reuse, call] = parseAt(':reuse\n+card').nodes;
        doc.nodes.push(reuse, call);
        filter(doc, {reuse: {type: 'syntax', filter: () => [item]}});
        const declaration = reuse.nodes[0].nodes[0];
        const restore = () => {
          table(declaration)[key] = original;
          return '';
        };
        if (when === 'after') restore();
        if (when === 'callback')
          doc.nodes.unshift(...parseAt(':restore').nodes);
        declaration.block.nodes.push(...parseAt(':probe', key).nodes);
        const seen = [];
        filter(doc, {
          restore: {type: 'text', filter: restore},
          probe: probeSource(seen),
        });
        assert.deepEqual(seen, [[key, '']]);
        const copy = walk(doc, null, {clone: true});
        for (const tree of [doc, copy, link.assemble(copy)])
          assert.deepEqual(imageWarnings(tree), [[key, '']]);
        table(donor)[key] = original;
        copy.nodes.push(donor);
        assert.deepEqual(imageWarnings(copy), [[key, source]]);
      }
    }
  }
});

test('a second syntax insertion preserves a waiting declaration', () => {
  const source = 'mixin card\n  img(src=x)';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const field of ['source', 'origin']) {
    const table = (node) =>
      field === 'source' ? filter.sources(node) : filter.sources(node)[origins];
    for (const reverse of [false, true]) {
      for (const mode of ['new', 'before', 'incoming', 'host', 'same']) {
        const donor = link.assemble(generate(source));
        const target = link.assemble(generate(source));
        const item = target.nodes.pop();
        const key = item.filename;
        item.nodes = donor.nodes.pop().nodes;
        const nodes = reverse ? [target, donor] : [donor, target];
        const doc = link.assemble({type: 'Block', nodes});
        let declaration = item.nodes[0];
        if (mode !== 'new') {
          const original = table(donor)[key];
          table(donor)[key] = 'edited';
          const [reuse] = parseAt(':reuse').nodes;
          doc.nodes.push(reuse);
          filter(doc, {reuse: {type: 'syntax', filter: () => [item]}});
          declaration = reuse.nodes[0].nodes.pop();
          doc.nodes.pop();
          table(declaration)[key] = original;
          table(donor)[key] = original;
        }
        if (mode === 'before') doc.nodes.push(donor);
        declaration.block.nodes.push(...parseAt(':probe', key).nodes);
        const [again] = parseAt(
          ':again',
          mode === 'host' ? 'host.pg' : key,
        ).nodes;
        doc.nodes.push(again, ...parseAt('+card').nodes);
        const seen = [];
        const returned =
          mode === 'incoming' ? [declaration, donor] : [declaration];
        filter(doc, {
          again: {type: 'syntax', filter: () => returned},
          probe: probeSource(seen),
        });
        const waiting = mode === 'host' || mode === 'same';
        const expected = [[key, waiting ? '' : source]];
        assert.deepEqual(seen, expected, mode);
        assert.deepEqual(imageWarnings(doc), expected, mode);
        if (waiting) {
          doc.nodes.push(donor);
          assert.deepEqual(imageWarnings(doc), [[key, source]]);
        }
      }
    }
  }
});

for (const stage of ['walk', 'syntax', 'assembly']) {
  test(
    stage + ' preserves the accepted binding of a waiting declaration',
    () => {
      const binding = Symbol.for('pugneum.sourceRegistry');
      const source = 'mixin card\n  img(src=x)';
      for (const reverse of [false, true]) {
        for (const edit of [
          'none',
          'before',
          'incoming',
          'delete',
          'replace',
          'getter',
        ]) {
          const donor = link.assemble(generate(source));
          const peer = link.assemble(generate(source));
          const item = peer.nodes.pop();
          const key = item.filename;
          item.nodes = donor.nodes.pop().nodes;
          const nodes = reverse ? [peer, donor] : [donor, peer];
          let doc = link.assemble({type: 'Block', nodes});
          filter.sources(donor)[key] = 'edited';
          const [reuse] = parseAt(':reuse').nodes;
          doc.nodes.push(reuse);
          filter(doc, {reuse: {type: 'syntax', filter: () => [item]}});
          const card = reuse.nodes[0].nodes.pop();
          doc.nodes.pop();
          const registry = filter.sources(card);
          registry[key] = source;
          filter.sources(donor)[key] = source;

          const replace = () =>
            Object.defineProperty(card, binding, {value: filter.sources(doc)});
          let reads = 0;
          if (edit === 'before') replace();
          if (edit === 'getter')
            Object.defineProperty(card, binding, {
              get() {
                assert.equal(++reads, 1);
                return registry;
              },
            });
          Object.defineProperty(card.block.nodes[0], 'filename', {
            get() {
              if (edit === 'delete' || edit === 'incoming')
                delete card[binding];
              if (edit === 'replace') replace();
              return key;
            },
          });
          card.block.nodes.push(...parseAt(':probe', key).nodes);
          const [again, call] = parseAt(':again\n+card').nodes;
          const incoming = edit === 'incoming';
          if (incoming && stage !== 'syntax') doc.nodes.push(donor);
          if (stage === 'syntax') doc.nodes.push(again, call);
          else if (stage === 'walk')
            doc.nodes.push(walk(card, null, {clone: true}), call);
          else {
            doc.nodes.push(card, call);
            doc = link.assemble(doc);
          }
          const seen = [];
          filter(doc, {
            again: {
              type: 'syntax',
              filter: () => (incoming ? [card, donor] : [card]),
            },
            probe: probeSource(seen),
          });
          const expected = [[key, incoming || edit === 'before' ? source : '']];
          assert.equal(reads, Number(edit === 'getter'));
          assert.deepEqual(seen, expected, edit);
          assert.deepEqual(imageWarnings(doc), expected, edit);
          if (!incoming && edit !== 'before') {
            doc.nodes.push(donor);
            // Assembly already reserved the waiting declaration's spelling.
            const name = stage === 'assembly' ? key + ' [fragment 2]' : key;
            assert.deepEqual(imageWarnings(doc), [[name, source]], edit);
          }
        }
      }
    },
  );
}

test('a declaration keeps its own spelling across a different enclosing rename', () => {
  for (const mode of ['unrelated', 'edited', 'override']) {
    for (const late of [false, true]) {
      const source = 'mixin card\n  img(src=x)';
      const second = generate(source);
      const item = second.nodes.pop();
      const key = item.filename;
      const other = 'mixin card\n  img(src=z)';
      const publisher = mode === 'unrelated' ? generate(other) : second;
      if (publisher !== second) item.nodes = publisher.nodes.pop().nodes;
      const sources =
        mode === 'override' ? {[key + ' [fragment 2]']: 'override'} : undefined;
      const doc = link.assemble(
        {type: 'Block', nodes: [generate('p First'), second]},
        {sources},
      );
      if (mode === 'edited') filter.sources(publisher)[key] = other;
      const [reuse, publish, call] = parseAt(':reuse\n:publish\n+card').nodes;
      doc.nodes.push(...(late ? [reuse, publish] : [publish, reuse]), call);
      filter(doc, {
        reuse: {type: 'syntax', filter: () => [item]},
        publish: {type: 'syntax', filter: () => [publisher]},
      });
      const expected = [
        key + ' [fragment 3]',
        mode === 'override' ? source : other,
      ];
      assert.deepEqual(imageWarnings(doc), [expected], mode);
      const declaration = reuse.nodes[0].nodes[0];
      declaration.block.nodes.push(
        ...parseAt(':probe', declaration.filename).nodes,
      );
      const seen = [];
      filter(doc, {probe: probeSource(seen)});
      assert.deepEqual(seen, [expected], mode);
    }
  }
});

test('a syntax declaration follows an incoming or resident allocation', () => {
  const source = 'mixin card\n  img(src=x)';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const incoming of [false, true]) {
    for (const frozen of [false, true]) {
      const donor = link.assemble(generate(source));
      const item = donor.nodes.pop();
      const key = item.filename;
      const name = key + ' [fragment 2]';
      const registry = filter.sources(donor);
      const host = link.assemble({
        type: 'Block',
        nodes: [generate('p First'), donor],
      });
      const [card] = item.nodes;
      const [probe] = parseAt(':probe', key).nodes;
      card.block.nodes.push(probe);
      card.metadata = Object.freeze({registry, origins: registry[origins]});
      let reads = 0;
      if (frozen) {
        Object.defineProperty(card, 'filename', {
          get() {
            reads++;
            return key;
          },
        });
        Object.freeze(item);
      }
      const before = Object.getOwnPropertyDescriptors(card);
      const doc = incoming ? parseAt('') : host;
      const [reuse, call, late] = parseAt(':reuse\n+card\n:late').nodes;
      if (incoming) host.nodes.push(item);
      doc.nodes.push(reuse, call, late);
      const seen = [];
      const filters = {
        reuse: {type: 'syntax', filter: () => [incoming ? host : item]},
        probe: probeSource(seen),
        late: {
          type: 'text',
          filter() {
            throw Error('late');
          },
        },
      };
      assert.throws(() => filter(doc, filters), {
        code: 'PUGNEUM:FILTER_ERROR',
        message: /late/,
      });
      assert.deepEqual(Object.getOwnPropertyDescriptors(card), before);
      assert.equal(probe.type, 'Filter');
      doc.nodes.pop();
      filter(doc, filters);
      assert.equal(reads, frozen ? 2 : 0);
      const expected = [name, source];
      assert.deepEqual(seen, [expected, expected]);
      const publisher = incoming ? reuse.nodes[0] : host;
      const retained = filter.sources(publisher);
      const [accepted] = (incoming ? publisher : reuse).nodes.at(-1).nodes;
      assert.equal(filter.sources(accepted), retained);
      assert.equal(accepted.metadata.registry, retained);
      assert.equal(accepted.metadata.origins, retained[origins]);
      assert.equal(retained[name], source);
      assert.equal(retained[origins][name], 'host.pg');
      for (const node of [accepted, accepted.block, ...accepted.block.nodes])
        assert.equal(node.filename, name);
      if (incoming && frozen) assert.notEqual(retained, filter.sources(host));
      assert.equal(render(doc), '<p>First</p><img src="x">found');
      for (const returning of [false, true]) {
        if (returning) doc.nodes.push(donor);
        for (const tree of [doc, walk(doc, null, {clone: true})])
          for (const stage of [link.resolve, link])
            assert.deepEqual(imageWarnings(tree, stage), [expected]);
      }
    }
  }
});

test('declaration transfers use the accepted origin tables', () => {
  const source = 'mixin card\n  img(src=x)';
  const binding = Symbol.for('pugneum.sourceRegistry');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const side of ['publisher', 'declaration']) {
    for (const change of ['getter', 'replace', 'delete table', 'delete map']) {
      const donor = link.assemble(generate(source));
      const item = donor.nodes.pop();
      const [card] = item.nodes;
      const host = link.assemble({
        type: 'Block',
        nodes: [generate('p First'), donor],
      });
      // Leave exactly one publisher in the candidate.
      host.nodes = [item];
      const record = side === 'publisher' ? host : card;
      const registry = filter.sources(record);
      const table = registry[origins];
      const key = item.filename;
      card.metadata = Object.freeze({
        table,
        registry: filter.sources(card),
        origins: filter.sources(card)[origins],
      });
      let reads = 0;
      const [probe] = parseAt(':probe', key).nodes;
      if (change !== 'getter') {
        // A later field can supersede an earlier accepted data property.
        Object.defineProperty(probe, 'filename', {
          get() {
            reads++;
            if (change === 'delete table') delete registry[origins];
            else if (change === 'delete map') delete record[binding];
            else Object.defineProperty(registry, origins, {value: {}});
            return key;
          },
        });
      } else {
        Object.defineProperty(registry, origins, {
          get() {
            return ++reads === 1 ? table : {};
          },
        });
      }
      card.block.nodes.push(probe);
      const seen = [];
      const doc = parseAt(':reuse\n+card');
      filter(doc, {
        reuse: {type: 'syntax', filter: () => [host]},
        probe: probeSource(seen),
      });
      assert.equal(reads, 1, side);
      const [accepted] = doc.nodes[0].nodes;
      const [declaration] = accepted.nodes.at(-1).nodes;
      const retained = filter.sources(accepted);
      assert.equal(filter.sources(declaration), retained);
      assert.equal(declaration.metadata.table, retained[origins]);
      assert.equal(declaration.metadata.registry, retained);
      assert.equal(declaration.metadata.origins, retained[origins]);
      assert.deepEqual(seen, [[key + ' [fragment 2]', source]]);
      assert.deepEqual(imageWarnings(doc), seen);
    }
  }
});

test('a declaration compares live publishers with its accepted origins', () => {
  const source = 'mixin card\n  img(src=x)';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const matching of [false, true]) {
    const donor = link.assemble(generate(source));
    const [card] = donor.nodes.pop().nodes;
    const live = walk(donor, null, {clone: true});
    const registry = filter.sources(card);
    const table = registry[origins];
    const key = card.filename;
    if (!matching) table[key] = 'other.pg';
    card.metadata = Object.freeze({table});
    const [probe] = parseAt(':probe', key).nodes;
    Object.defineProperty(probe, 'filename', {
      get() {
        Object.defineProperty(registry, origins, {
          value: {[key]: matching ? 'other.pg' : 'host.pg'},
        });
        return key;
      },
    });
    card.block.nodes.push(probe);
    const peer = generate(source);
    const holder = peer.nodes.pop();
    holder.nodes = [card];
    const host = link.assemble({
      type: 'Block',
      nodes: [generate('p First'), peer],
    });
    host.nodes.push(holder);
    const doc = parseAt(':reuse\n+card');
    doc.nodes.unshift(live);
    const seen = [];
    filter(doc, {
      reuse: {type: 'syntax', filter: () => [host]},
      probe: probeSource(seen),
    });
    const [accepted] = doc.nodes[1].nodes;
    const [declaration] = accepted.nodes.at(-1).nodes;
    const retained = filter.sources(declaration);
    const expected = matching ? [key + ' [fragment 2]', source] : [key, ''];
    assert.deepEqual(seen, [expected]);
    assert.equal(retained === filter.sources(live), matching);
    assert.equal(declaration.metadata.table, retained[origins]);
    assert.equal(retained[origins][key], table[key]);
    assert.deepEqual(imageWarnings(doc), [expected]);
  }
});

for (const stage of ['filter', 'syntax']) {
  test(stage + ' compares origin tables without forcing their entries', () => {
    const source = 'mixin card\n  img(src=x)';
    const origins = Symbol.for('pugneum.generatedSourceOrigins');
    for (const side of ['data', 'publisher', 'declaration', 'both']) {
      for (const change of [
        'none',
        'origin',
        'source receiver',
        'origin receiver',
      ]) {
        const donor = link.assemble(generate(source));
        const [card] = donor.nodes.pop().nodes;
        const key = card.filename;
        const registry = filter.sources(card);
        const table = registry[origins];
        let reads = 0;
        function text() {
          assert.equal(this, registry);
          reads++;
          return source;
        }
        function origin() {
          assert.fail('compared a filename by calling its origin getter');
        }
        Object.defineProperty(registry, key, {get: text});
        Object.defineProperty(table, key, {get: origin});
        const live = walk(donor, null, {clone: true});
        const published = filter.sources(live);
        const other = published[origins];
        if (change === 'origin')
          Object.defineProperty(other, key, {value: 'other.pg'});
        if (change === 'source receiver')
          Object.defineProperty(published, key, {get: text});
        if (change === 'origin receiver')
          Object.defineProperty(other, key, {get: origin});
        for (const [name, map] of [
          ['publisher', published],
          ['declaration', registry],
        ]) {
          if (side !== name && side !== 'both') continue;
          const accepted = map[origins];
          Object.defineProperty(map, origins, {
            get() {
              assert.equal(this, map);
              return accepted;
            },
          });
        }
        card.meta = Object.freeze({registry, table});
        card.block.nodes.push(...parseAt(':probe', key).nodes);
        const doc = parseAt('+card');
        const [reuse] = parseAt(':reuse').nodes;
        doc.nodes.unshift(live, stage === 'syntax' ? reuse : card);
        const seen = [];
        filter(doc, {
          reuse: {type: 'syntax', filter: () => [card]},
          probe: probeSource(seen),
        });
        const match = change === 'none';
        assert.equal(reads, Number(match));
        assert.deepEqual(seen, [[key, match ? source : '']], side);
        if (stage === 'syntax') {
          const [accepted] = reuse.nodes;
          const retained = filter.sources(accepted);
          assert.equal(retained === published, match);
          assert.equal(accepted.meta.registry, retained);
          assert.equal(accepted.meta.table, retained[origins]);
        }
        assert.deepEqual(imageWarnings(doc), seen);
        assert.equal(
          render(doc),
          '<img src="x">' + (match ? 'found' : 'missing'),
        );
      }
    }
  });
}

test('a declaration compares the origin tables accepted during linking and rendering', () => {
  const source = 'mixin card\n  img(src=x)';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const stage of [link, link.resolve, link.assemble, walk, render]) {
    for (const side of ['publisher', 'declaration']) {
      for (const edit of ['getter', 'delete', 'replace']) {
        const donor = link.assemble(generate(source));
        const [card] = donor.nodes.pop().nodes;
        const key = card.filename;
        const live = walk(donor, null, {clone: true});
        const registry = filter.sources(side === 'publisher' ? live : card);
        const table = registry[origins];
        let reads = 0;
        if (edit === 'getter')
          Object.defineProperty(registry, origins, {
            get() {
              assert.equal(++reads, 1);
              return table;
            },
          });
        else
          Object.defineProperty(card.block.nodes[0], 'filename', {
            get() {
              if (edit === 'delete') delete registry[origins];
              else Object.defineProperty(registry, origins, {value: {}});
              return key;
            },
          });
        const doc = parseAt('+card');
        doc.nodes.unshift(live, card);
        if (stage === render) {
          assert.throws(
            () => render(doc, {compilationLimits: {outputBytes: 0}}),
            {
              code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
              filename: key,
              source,
            },
          );
        } else {
          const copy =
            stage === walk
              ? walk(doc, null, {clone: true})
              : stage === link.assemble
              ? link.assemble(doc)
              : doc;
          assert.deepEqual(
            imageWarnings(copy, stage === link ? link : link.resolve),
            [[key, source]],
            side,
          );
        }
        assert.equal(reads, Number(edit === 'getter'));
      }
    }
  }
});

for (const mode of ['one-shot table', 'entry edit', 'entry restoration']) {
  test(
    'ordinary validation rechecks declaration sources (' + mode + ')',
    () => {
      const source = 'mixin card\n  img(src=x)';
      const origins = Symbol.for('pugneum.generatedSourceOrigins');
      for (const side of ['publisher', 'declaration']) {
        for (const stage of [link.resolve, render, filter]) {
          for (const phase of ['preflight', 'complete', 'invalid']) {
            if (phase === 'invalid' && stage === filter) continue;
            for (const field of mode === 'one-shot table'
              ? ['table']
              : ['source', 'origin']) {
              const donor = link.assemble(generate(source));
              const [card] = donor.nodes.pop().nodes;
              const key = card.filename;
              const live = walk(donor, null, {clone: true});
              const registry = filter.sources(
                side === 'publisher' ? live : card,
              );
              const table = registry[origins];
              let reads = 0;
              if (field === 'table') {
                Object.defineProperty(registry, origins, {
                  get() {
                    assert.equal(++reads, 1);
                    return table;
                  },
                });
              } else {
                const entries = field === 'source' ? registry : table;
                const original = entries[key];
                const restore = mode === 'entry restoration';
                if (restore) entries[key] = 'other';
                Object.defineProperty(card.block.nodes[0], 'filename', {
                  get() {
                    entries[key] = restore ? original : 'other';
                    return key;
                  },
                });
              }
              const doc = parseAt('+card');
              doc.nodes.unshift(live, card);
              const frame = mode === 'entry edit' ? '' : source;
              const location = {
                filename: key,
                line: 2,
                column: 3,
                source: frame,
              };
              if (phase === 'invalid') {
                card.block.nodes[0].name = '9';
                assert.throws(() => stage(doc), {
                  ...location,
                  code:
                    stage === render
                      ? 'PUGNEUM:INVALID_TAG_NAME'
                      : 'PUGNEUM:INVALID_AST',
                });
              } else if (phase === 'preflight' || stage !== link.resolve) {
                // Charge the image during validation, filter traversal or output.
                const compilationLimits =
                  phase === 'preflight'
                    ? {astNodes: 8}
                    : stage === filter
                    ? {astNodes: 16}
                    : {outputBytes: 0};
                const options = {compilationLimits};
                assert.throws(
                  () =>
                    stage === filter
                      ? filter(doc, {}, options)
                      : stage(doc, options),
                  {
                    ...location,
                    code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
                  },
                  side,
                );
              } else assert.deepEqual(imageWarnings(doc), [[key, frame]], side);
              assert.equal(reads, Number(field === 'table'));
            }
          }
        }
      }
    },
  );
}

test('a callback can revoke or restore an origin table match', () => {
  const source = 'mixin card\n  img(src=x)';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const side of ['publisher', 'declaration']) {
    for (const restore of [false, true]) {
      const donor = link.assemble(generate(source));
      const [card] = donor.nodes.pop().nodes;
      const key = card.filename;
      const live = walk(donor, null, {clone: true});
      const registry = filter.sources(side === 'publisher' ? live : card);
      const table = registry[origins];
      const other = {[key]: 'other.pg'};
      let current = restore ? other : table;
      Object.defineProperty(registry, origins, {get: () => current});
      card.block.nodes.push(...parseAt(':probe\n:edit\n:probe', key).nodes);
      const doc = parseAt('+card');
      doc.nodes.unshift(live, card);
      const seen = [];
      filter(doc, {
        probe: probeSource(seen),
        edit: {
          type: 'text',
          filter() {
            assert.equal(seen.length, 1);
            current = restore ? table : other;
            return '';
          },
        },
      });
      assert.deepEqual(seen, [
        [key, restore ? '' : source],
        [key, restore ? source : ''],
      ]);
      assert.deepEqual(imageWarnings(doc), [seen[1]]);
    }
  }
});

test('a later syntax getter cannot supply an absent registration', () => {
  const source = 'mixin card\n  img(src=x)';
  const binding = Symbol.for('pugneum.sourceRegistry');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const field of [binding, origins]) {
    for (const restore of [false, true]) {
      const donor = link.assemble(generate(source));
      const item = donor.nodes.pop();
      const [card] = item.nodes;
      const key = item.filename;
      const peer = generate('p Other');
      const holder = peer.nodes.pop();
      holder.nodes = [card];
      const host = link.assemble({
        type: 'Block',
        nodes: [generate('p First'), donor, peer],
      });
      const unbound = field === binding;
      host.nodes = [unbound ? holder : item];
      const owner = unbound ? card : filter.sources(card);
      const descriptor = Object.getOwnPropertyDescriptor(owner, field);
      delete owner[field];
      const [probe] = parseAt(':probe', key).nodes;
      Object.defineProperty(probe, 'filename', {
        get() {
          if (restore) Object.defineProperty(owner, field, descriptor);
          return key;
        },
      });
      card.block.nodes.push(probe);
      const doc = parseAt(':reuse\n+card');
      const seen = [];
      filter(doc, {
        reuse: {type: 'syntax', filter: () => [host]},
        probe: probeSource(seen),
      });
      const [accepted] = doc.nodes[0].nodes[0].nodes[0].nodes;
      assert.equal(
        Object.hasOwn(unbound ? accepted : filter.sources(accepted), field),
        false,
      );
      const expected = unbound ? [key + ' [fragment 3]', 'p Other'] : [key, ''];
      assert.deepEqual(seen, [expected]);
      assert.deepEqual(imageWarnings(doc), [expected]);
    }
  }
});

test('an incoming allocation transfers only matching declarations and helpers', () => {
  const source =
    'mixin card\n  img(src=a)\n  mixin row\n    img(src=b)\n  +row\nmixin other\n  img(src=c)';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const reverse of [false, true]) {
    for (const edit of ['none', 'source', 'origin']) {
      const donor = link.assemble(generate(source));
      const peer = link.assemble(generate(source));
      const item = donor.nodes.pop();
      const holder = peer.nodes.pop();
      // Only the first declaration and its helper stayed with their
      // generated Block. The peer contributed identical text and origin.
      holder.nodes = [item.nodes.pop()];
      const [card] = item.nodes;
      const [other] = holder.nodes;
      const key = item.filename;
      const registry = filter.sources(donor);
      const host = link.assemble({
        type: 'Block',
        nodes: [
          generate('p First'),
          ...(reverse ? [peer, donor] : [donor, peer]),
        ],
      });
      if (edit === 'source') registry[key] = 'edited';
      if (edit === 'origin') registry[origins][key] = 'edited.pg';
      for (const declaration of [card, card.block.nodes[1], other]) {
        declaration.block.nodes.unshift(...parseAt(':probe', key).nodes);
        declaration.block.nodes.metadata = Object.freeze({
          registry,
          aliases: new Map([[registry, registry[origins]]]),
        });
      }
      host.nodes.push(...(reverse ? [holder, item] : [item, holder]));
      const doc = parseAt(':reuse\n+card\n+other');
      const seen = [];
      filter(doc, {
        reuse: {type: 'syntax', filter: () => [Object.freeze(host)]},
        probe: probeSource(seen),
      });
      const active = edit === 'none';
      const missing = [key, ''];
      const own = active ? [key + ' [fragment 2]', source] : missing;
      const expected = [own, own, missing];
      assert.deepEqual(seen, reverse ? expected.toReversed() : expected);
      assert.deepEqual(imageWarnings(doc), expected);
      const [accepted] = doc.nodes[0].nodes;
      const pair = accepted.nodes.slice(-2);
      const [first, second] = (reverse ? pair.reverse() : pair).map(
        (block) => block.nodes[0],
      );
      for (const declaration of [first, first.block.nodes[2], second]) {
        const retained = filter.sources(declaration);
        const {metadata} = declaration.block.nodes;
        const transferred = active && declaration !== second;
        assert.equal(retained === filter.sources(accepted), transferred);
        assert.equal(declaration.filename, transferred ? own[0] : key);
        assert.equal(metadata.registry, retained);
        assert.equal(metadata.aliases.get(retained), retained[origins]);
        assert.equal(retained[declaration.filename], registry[key]);
        assert.equal(
          retained[origins][declaration.filename],
          registry[origins][key],
        );
        declaration.block.nodes.push(
          ...parseAt(':probe', declaration.filename).nodes,
        );
      }
      doc.nodes.push(donor);
      seen.length = 0;
      filter(doc, {probe: probeSource(seen)});
      const returned = [
        key + (active ? ' [fragment 2]' : ' [fragment 3]'),
        registry[key],
      ];
      assert.deepEqual(seen, [returned, returned, returned]);
      assert.deepEqual(imageWarnings(doc), seen);
    }
  }
});

test('a declaration rename requires a match for each reference to its map', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const pair = (a, b) =>
    filter(parseAt(':make\n:other'), {
      make: {type: 'pugneum', filter: () => a},
      other: {type: 'pugneum', filter: () => b},
    });
  const sources = ['mixin a\n  img(src=a)', 'mixin b\n  img(src=b)'];
  for (const mode of ['separate', 'combined', 'shared']) {
    for (const order of ['first', 'last', 'absent']) {
      for (const frozen of [false, true]) {
        const donor = pair(...sources);
        const items = donor.nodes.splice(0);
        const names = items.map((item) => item.filename);
        const doc = link.assemble({
          type: 'Block',
          nodes: [pair('p First', 'p Second'), donor],
        });
        const registry = filter.sources(donor);
        const changed = frozen ? 0 : 1;
        registry[names[changed]] = 'changed';
        const metadata = () => {
          const data = {
            registry,
            origins: registry[origins],
            aliases: new Map([[registry, new Set([registry[origins]])]]),
          };
          return Object.freeze(frozen ? Object.create(data) : data);
        };
        const original = items.map((item) => item.nodes[0]);
        original[0].metadata = metadata();
        original[1].metadata =
          mode === 'shared' ? original[0].metadata : metadata();
        if (frozen) items.forEach(Object.freeze);
        const before = original.map(Object.getOwnPropertyDescriptors);
        const [reuse, more, publish, ...calls] = parseAt(
          ':reuse\n:more\n:publish\n+a\n+b',
        ).nodes;
        const separate = mode === 'separate';
        if (order === 'first') doc.nodes.push(publish);
        doc.nodes.push(reuse);
        if (separate) doc.nodes.push(more);
        if (order === 'last') doc.nodes.push(publish);
        doc.nodes.push(...calls);
        const filters = {
          reuse: {
            type: 'syntax',
            filter: () => (separate ? [items[0]] : items),
          },
          more: {type: 'syntax', filter: () => [items[1]]},
          publish: {type: 'syntax', filter: () => [donor]},
          late: {
            type: 'text',
            filter() {
              throw Error('late');
            },
          },
        };
        if (order === 'last') {
          doc.nodes.push(...parseAt(':late').nodes);
          assert.throws(() => filter(doc, filters), {
            code: 'PUGNEUM:FILTER_ERROR',
            message: /late/,
          });
          assert.deepEqual(
            original.map(Object.getOwnPropertyDescriptors),
            before,
          );
          assert.deepEqual(
            original.map((d) => d.block.filename),
            names,
          );
          doc.nodes.pop();
        }
        filter(doc, filters);
        const expected = names.map((key, i) =>
          i !== changed
            ? [key + ' [fragment 2]', sources[i]]
            : order === 'absent'
            ? [key, '']
            : [key + ' [fragment 3]', 'changed'],
        );
        assert.deepEqual(imageWarnings(doc), expected, mode);
        const declarations = (
          separate ? [...reuse.nodes, ...more.nodes] : reuse.nodes
        ).map((item) => item.nodes[0]);
        if (mode === 'shared')
          assert.equal(declarations[0].metadata, declarations[1].metadata);
        for (const [i, declaration] of declarations.entries()) {
          const retained = filter.sources(declaration);
          assert.equal(retained[declaration.filename], registry[names[i]]);
          if (mode !== 'shared' || i === changed) {
            assert.equal(declaration.metadata.registry, retained);
            assert.equal(declaration.metadata.origins, retained[origins]);
            assert.ok(
              declaration.metadata.aliases
                .get(retained)
                ?.has(retained[origins]),
            );
          }
          declaration.block.nodes.push(
            ...parseAt(':probe', declaration.filename).nodes,
          );
        }
        const seen = [];
        filter(doc, {
          probe: {
            type: 'text',
            filter(_, attrs, {invocation}) {
              seen.push([invocation.filename, invocation.source]);
              return invocation.source;
            },
          },
        });
        assert.deepEqual(seen, expected);
        assert.deepEqual(imageWarnings(doc), expected);
        assert.equal(
          render(doc),
          '<p>First</p><p>Second</p><img src="a">' +
            expected[0][1] +
            '<img src="b">' +
            expected[1][1],
        );
        if (frozen)
          assert.deepEqual(
            original.map(Object.getOwnPropertyDescriptors),
            before,
          );
      }
    }
  }
});

test('nested syntax inherits verified ancestors across a private source map', () => {
  for (const mode of [
    'shared',
    'split',
    'clone',
    'assembly',
    'edited',
    'replaced',
  ]) {
    let doc = filter(parseAt(':make\n:other'), {
      make: {type: 'pugneum', filter: () => ':inner'},
      inner: {type: 'pugneum', filter: () => 'p inner'},
      other: {type: 'pugneum', filter: () => 'p other'},
    });
    const [parent, other] = doc.nodes.splice(0);
    const inner = parent.nodes[0];
    const key = parent.filename;
    const seen = [];
    const filters = {
      reuse: {type: 'syntax', filter: () => [parent]},
      give: {
        type: 'syntax',
        filter: () => [
          parseAt(':probe\nimg(src=x)', key),
          parseAt(':probe', inner.filename),
          parseAt(':probe', other.filename),
        ],
      },
      probe: probeSource(seen),
    };
    doc.nodes.push(...parseAt(':reuse').nodes);
    if (mode !== 'shared') inner.nodes.push(parseAt('p fresh', other.filename));
    let live = inner;
    if (mode !== 'shared' && mode !== 'split') {
      filter(doc, filters);
      assert.equal(filter.sources(inner)[key], ':inner');
      if (mode === 'clone') doc = walk(doc, null, {clone: true});
      if (mode === 'assembly') doc = link.assemble(doc);
      if (mode === 'edited') filter.sources(inner)[key] = 'different';
      if (mode === 'replaced')
        Object.defineProperty(inner, Symbol.for('pugneum.sourceRegistry'), {
          value: {[key]: 'explicit'},
        });
      live = doc.nodes[0].nodes[0].nodes[0];
    }
    live.nodes.push(...parseAt(':give', live.filename).nodes);
    filter(doc, filters);
    const outer =
      mode === 'replaced' ? 'explicit' : mode === 'edited' ? '' : ':inner';
    const local = mode === 'replaced' ? '' : 'p inner';
    assert.deepEqual(
      seen,
      [
        [key, outer],
        [inner.filename, local],
        [other.filename, ''],
      ],
      mode,
    );
    assert.deepEqual(imageWarnings(doc), [[key, outer]], mode);
    assert.equal(
      render(doc),
      '<p>inner</p>' +
        (mode === 'shared' ? '' : '<p>fresh</p>') +
        (outer ? 'found' : 'missing') +
        '<img src="x">' +
        (local ? 'found' : 'missing') +
        'missing',
      mode,
    );
  }
});

test('a private map can identify either contributor to a shared ancestor', () => {
  const filters = {
    make: {type: 'pugneum', filter: () => ':inner'},
    inner: {type: 'pugneum', filter: () => 'p inner'},
    extra: {type: 'pugneum', filter: () => 'p extra'},
  };
  for (const otherFirst of [true, false]) {
    for (const mode of [
      'own',
      'shared',
      'transplanted',
      'nested transplant',
      'foreign',
      'edited',
      'origin',
    ]) {
      const other = filter(parseAt(':make'), filters);
      const original = filter(parseAt(':make\n:extra'), filters);
      const [outer, extra] = original.nodes.splice(0);
      const [inner] = outer.nodes;
      const key = outer.filename;
      // A fresh authored occurrence makes the inner Block keep a private map.
      inner.nodes.push(parseAt('p temp', extra.filename));
      original.nodes.push(...parseAt(':reuse').nodes);
      filter(original, {reuse: {type: 'syntax', filter: () => [outer]}});
      original.nodes.length = 0;
      const local = filter.sources(inner);
      assert.notEqual(local, filter.sources(original));
      assert.equal(local[key], ':inner');
      const doc = link.assemble({
        type: 'Block',
        nodes: otherFirst ? [other, original] : [original, other],
      });
      assert.equal(filter.sources(doc)[key], ':inner');
      if (mode === 'edited') local[key] = 'p Other';
      if (mode === 'origin')
        local[Symbol.for('pugneum.generatedSourceOrigins')][key] = 'other.pg';
      let item = outer;
      if (
        mode === 'transplanted' ||
        mode === 'nested transplant' ||
        mode === 'foreign'
      ) {
        const parent =
          mode === 'foreign' ? filter(parseAt(':make'), filters) : other;
        item = parent.nodes.pop();
        item.nodes =
          mode === 'nested transplant' ? parseAt(':give', key).nodes : [inner];
      }
      // An invocation alone can identify the shared source, but no particular
      // contributor. Returning the outer Block also supplies its registration.
      const shared = mode === 'shared';
      doc.nodes.push(...parseAt(':reuse', shared ? key : 'host.pg').nodes);
      inner.nodes.push(...parseAt(':probe\nimg(src=x)', key).nodes);
      const seen = [];
      filter(doc, {
        reuse: {type: 'syntax', filter: () => [shared ? inner : item]},
        give: {type: 'syntax', filter: () => [inner]},
        probe: probeSource(seen),
      });
      const found = mode === 'own' || shared;
      const expected = [key, found ? ':inner' : ''];
      assert.deepEqual(seen, [expected], mode);
      assert.deepEqual(imageWarnings(doc), [expected], mode);
      assert.equal(
        render(doc),
        '<p>inner</p><p>inner</p><p>temp</p>' +
          (found ? 'found' : 'missing') +
          '<img src="x">',
        mode,
      );
    }
  }
});

test('a shared ancestor needs exactly one matching private name', () => {
  for (const mode of ['coalesced', 'distinct', 'ambiguous']) {
    const first = generate('p A');
    const second = generate('p B');
    const key = first.nodes[0].filename;
    const equal = link.assemble(second, {sources: {[key]: 'p A'}});
    const child = filter(parseAt(':inner\n:extra'), {
      inner: {type: 'pugneum', filter: () => 'p inner'},
      extra: {type: 'pugneum', filter: () => 'p extra'},
    });
    // Nest the contributors so both registrations cross into the private map.
    const local = link.assemble({
      type: 'Block',
      nodes: [first, mode === 'coalesced' ? equal : second, child],
    });
    const [a, b, c] = local.nodes.splice(0);
    const [outer] = a.nodes;
    const [middle] = b.nodes;
    const [inner, extra] = c.nodes;
    outer.nodes.push(middle);
    middle.nodes.push(inner);
    inner.nodes.push(parseAt('p temp', extra.filename));
    local.nodes.push(...parseAt(':build').nodes);
    filter(local, {build: {type: 'syntax', filter: () => [outer]}});
    const registry = filter.sources(inner);
    assert.equal(registry[key], 'p A');
    assert.equal(
      registry[middle.filename],
      mode === 'coalesced' ? 'p A' : 'p B',
    );
    if (mode === 'ambiguous') registry[middle.filename] = 'p A';
    const doc = link.assemble({type: 'Block', nodes: [first, equal]});
    doc.nodes.push(...parseAt(':reuse', key).nodes);
    inner.nodes.push(...parseAt(':probe\nimg(src=x)', key).nodes);
    const seen = [];
    filter(doc, {
      reuse: {type: 'syntax', filter: () => [inner]},
      probe: probeSource(seen),
    });
    const expected = [key, mode === 'ambiguous' ? '' : 'p A'];
    assert.deepEqual(seen, [expected], mode);
    assert.deepEqual(imageWarnings(doc), [expected], mode);
  }
});

test('a nested generation retains verified ancestor renames through syntax reuse', () => {
  for (const renameInner of [false, true]) {
    for (const detach of ['after', 'before', 'clone', 'split', 'split clone']) {
      let outer;
      const second = filter(parseAt(':make'), {
        make: {type: 'pugneum', filter: () => ':inner'},
        inner: {
          type: 'pugneum',
          filter(_, attrs) {
            outer = attrs.filename;
            return ':payload';
          },
        },
        payload: {type: 'syntax', filter: () => [parseAt('img(src=y)', outer)]},
      });
      const inner = second.nodes[0].nodes[0];
      const innerKey = inner.filename;
      const payload = inner.nodes[0].nodes[0];
      const split = detach.startsWith('split');
      if (split) {
        second.nodes.push(...parseAt(':extra').nodes);
        filter(second, {extra: {type: 'pugneum', filter: () => 'p extra'}});
        const extra = second.nodes.pop();
        const parent = second.nodes.pop();
        inner.nodes.push(parseAt('p temp', extra.filename));
        second.nodes.push(...parseAt(':first').nodes);
        filter(second, {first: {type: 'syntax', filter: () => [parent]}});
        assert.notEqual(filter.sources(inner), filter.sources(second));
        assert.equal(filter.sources(inner)[outer], ':inner');
        assert.deepEqual(imageWarnings(second), [[outer, ':inner']]);
        second.nodes = [parent];
      }
      for (const key of [outer, innerKey])
        payload.nodes.push(...parseAt(':probe', key).nodes);
      const first = renameInner
        ? filter(parseAt(':make'), {
            make: {type: 'pugneum', filter: () => ':inner\np First'},
            inner: {type: 'pugneum', filter: () => 'p Conflict'},
          })
        : generate('p Conflict');
      let item = detach === 'after' ? undefined : second.nodes.pop();
      const doc = link.assemble({type: 'Block', nodes: [first, second]});
      const holder = doc.nodes[1];
      item ??= holder.nodes.pop();
      if (detach.endsWith('clone')) item = walk(item, null, {clone: true});
      // A distinct occurrence with the old spelling must not move with
      // the ordinary references to the enclosing output.
      const foreign = renameInner
        ? parseAt('img(src=z)', outer)
        : generate('img(src=z)').nodes.pop();
      if (renameInner)
        Object.defineProperty(foreign, Symbol.for('pugneum.sourceRegistry'), {
          value: {[outer]: 'explicit'},
        });
      foreign.nodes.push(...parseAt(':probe', outer).nodes);
      item.nodes[0].nodes[0].nodes.push(foreign);
      holder.nodes.push(...parseAt(':reuse\n:late').nodes);
      const seen = [];
      let fail = true;
      const run = () =>
        filter(doc, {
          reuse: {type: 'syntax', filter: () => [item]},
          probe: probeSource(seen),
          late: {
            type: 'text',
            filter() {
              if (fail) throw Error('late');
              return '';
            },
          },
        });
      const before = Object.getOwnPropertyDescriptors(item);
      assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR', message: /late/});
      assert.deepEqual(Object.getOwnPropertyDescriptors(item), before);
      fail = false;
      run();
      const suffix = ' [fragment 2]';
      const expected = [
        [outer + suffix, ':inner'],
        [innerKey + (renameInner ? suffix : ''), ':payload'],
        [outer, renameInner ? 'explicit' : ''],
      ];
      assert.deepEqual(seen, [...expected, ...expected], detach);
      assert.deepEqual(imageWarnings(doc), [expected[0], expected[2]], detach);
      assert.equal(
        render(doc),
        '<p>Conflict</p>' +
          (renameInner ? '<p>First</p>' : '') +
          '<img src="y">foundfound<img src="z">' +
          (renameInner ? 'found' : 'missing') +
          (split ? '<p>temp</p>' : ''),
      );
    }
  }
});

test('a private mixin body stays scoped when assembly combines its sources', () => {
  const own = 'mixin card\n  img(src=own)';
  const other = 'img(src=other)';
  let doc = generate(own);
  doc.nodes.push(...parseAt(':other').nodes);
  filter(doc, {other: {type: 'pugneum', filter: () => other}});
  let [parent, previous] = doc.nodes.splice(0);
  const key = previous.filename;
  for (const pass of ['initial', 'copy', 'assembled']) {
    const body = parent.nodes[0].block;
    if (pass !== 'initial') body.nodes.pop();
    const name = pass === 'assembled' ? key + ' [fragment 2]' : key;
    assert.equal(filter.sources(doc)[name], other);
    body.nodes.push(parseAt('img(src=fresh)\n:probe', name));
    doc.nodes = parseAt(':reuse\n+card').nodes;
    const seen = [];
    filter(doc, {
      reuse: {type: 'syntax', filter: () => [parent]},
      probe: probeSource(seen),
    });
    assert.deepEqual(seen, [[name, '']], pass);
    assert.deepEqual(
      imageWarnings(doc),
      [
        [parent.filename, own],
        [name, ''],
      ],
      pass,
    );
    assert.equal(render(doc), '<img src="own"><img src="fresh">missing', pass);
    if (pass === 'assembled') break;
    doc =
      pass === 'initial' ? walk(doc, null, {clone: true}) : link.assemble(doc);
    parent = doc.nodes[0].nodes[0];
  }
});

test('a forwarding getter starts above the consumed invocation on a super read', () => {
  for (const split of [true, false]) {
    const doc = parseAt(':verbatim:text\n  A');
    const inner = doc.nodes[0].block.nodes[0];
    const receivers = [];
    Object.setPrototypeOf(inner, {
      get name() {
        receivers.push(this);
        return this.tagName;
      },
    });
    if (split) filter(doc, {});
    doc.nodes.push(...parseAt(':reuse').nodes);
    const defaults = {
      __proto__: inner,
      get name() {
        return super.name;
      },
    };
    const [tag] = parseAt('p B').nodes;
    delete tag.name;
    const next = Object.assign(Object.create(defaults), tag, {tagName: 'em'});
    filter(doc, {reuse: {type: 'syntax', filter: () => [next]}});
    assert.equal(render(doc), 'A<em>B</em>');
    assert.equal(receivers.length, 1);
    assert.equal(receivers[0], next);
  }
});

test('assignment to a reused invocation respects its inherited setter', () => {
  for (const split of [true, false]) {
    const doc = parseAt(':verbatim:text\n  A');
    const inner = doc.nodes[0].block.nodes[0];
    Object.setPrototypeOf(inner, {
      get name() {
        return this.tagName;
      },
      set name(value) {
        this.tagName = value === 'p' ? 'strong' : value;
      },
    });
    if (split) filter(doc, {});
    doc.nodes.push(...parseAt(':reuse').nodes);
    filter(doc, {
      reuse: {
        type: 'syntax',
        filter: () => [Object.assign(inner, parseAt('p B').nodes[0])],
      },
    });
    assert.equal(render(doc), 'A<strong>B</strong>');
    assert.equal(inner.tagName, 'strong');
    assert.equal(Object.hasOwn(inner, 'name'), false);
  }
});

test('a missing optional block keeps a rebuilt filter mutable in place', () => {
  for (const explicit of [true, false]) {
    const doc = parseAt(':verbatim:text\n  A\n:reuse');
    const inner = doc.nodes[0].block.nodes[0];
    filter(doc, {
      reuse: {
        type: 'syntax',
        filter() {
          const fields = {type: 'Filter', name: 'again', attrs: []};
          if (explicit) fields.block = undefined;
          return [Object.assign(inner, fields)];
        },
      },
      again: {type: 'text', filter: () => 'B'},
    });
    assert.equal(render(doc), 'AB');
    assert.equal(doc.nodes[1].nodes[0], inner);
    inner.val = 'C';
    assert.equal(render(doc), 'AC');
  }
});
