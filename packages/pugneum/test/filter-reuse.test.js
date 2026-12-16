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

test('a filter can generate the same result after an earlier body was consumed', () => {
  for (const type of ['text', 'html', 'pugneum']) {
    const result = type === 'pugneum' ? '| word' : 'word';
    const filters = {reuse: {type, filter: () => result}};
    const doc = filter(parseAt(':text:reuse'), filters);
    doc.nodes.push(...parseAt(':reuse').nodes);
    assert.equal(render(filter(doc, filters)), 'wordword');
    for (const count of [1, 2]) {
      const source = ':text:reuse\n'.repeat(count) + ':reuse';
      assert.equal(
        pg.render(source, {filters, warnings: []}),
        'word'.repeat(count + 1),
      );
    }
  }
});

test('live siblings, ancestors and repeated body members fail standalone filtering', () => {
  for (const mode of ['sibling', 'ancestor', 'repeated']) {
    const doc = parseAt(':text\n  word\n:text\n  second');
    const [first, second] = doc.nodes;
    if (mode === 'sibling') second.block = first.block;
    if (mode === 'ancestor') second.block = doc;
    if (mode === 'repeated') first.block.nodes.push(first.block.nodes[0]);
    const before = structuredClone(doc);
    assert.throws(() => filter(doc), {code: 'INVALID_AST'});
    assert.deepEqual(doc, before);
  }
});

test('independent generated mixins can repeat a parameter and an attribute', () => {
  const source = 'mixin card(value)\n  p(title=a) #{value}\n+card(Hi)';
  for (const input of [':one\n:two', ':verbatim:one\n:two']) {
    const emit = {type: 'pugneum', filter: () => source};
    const doc = filter(parseAt(input), {one: emit, two: emit});
    assert.equal(render(doc), '<p title="a">Hi</p>'.repeat(2));
    walk.validate(doc, {allowAliases: false});
  }
});

test('reintroducing a consumed scalar invocation keeps the text promise', () => {
  const doc = parseAt(':text:text\n  <one>');
  const inner = doc.nodes[0].block.nodes[0];
  filter(doc);
  doc.nodes.push(inner);
  filter(doc);
  assert.equal(doc.nodes[1], inner);
  assert.equal(render(doc), '&lt;one&gt;&lt;one&gt;');
  walk.validate(doc, {allowAliases: false});
});

function consumedText(text = 'A', prototype) {
  const doc = parseAt(':verbatim:text\n  ' + text);
  const input = doc.nodes[0].block.nodes[0];
  if (prototype) Object.setPrototypeOf(input, prototype);
  filter(doc);
  return {doc, input};
}

test('a consumed invocation exposes its surviving inherited body', () => {
  for (const override of [true, false]) {
    const body = parseAt('p Right');
    const {doc, input} = consumedText('hello', {block: body});
    const tag = Object.assign(Object.create(input), {
      type: 'Tag',
      name: 'section',
      attrs: [],
      attributeBlocks: [],
    });
    if (override) tag.block = parseAt('p Own');
    doc.nodes.push(tag);
    filter(doc);
    assert.equal(input.block, body);
    assert.equal(
      render(doc),
      override
        ? 'hello<section><p>Own</p></section>'
        : 'hello<section><p>Right</p></section>',
    );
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
  for (const reverse of [false, true]) {
    const {doc, input} = consumedText();
    doc.nodes.push(...rebuiltTags(input, reverse));
    filter(doc);
    walk.validate(doc, {allowAliases: false});
    assert.equal(
      render(doc),
      reverse ? 'A<p>C</p><p>B</p>' : 'A<p>B</p><p>C</p>',
    );
  }
});

test('a rebuilt tag shadows a deeper name when assembly copies it', () => {
  const {doc, input} = consumedText('A', {name: 'em'});
  const nodes = rebuiltTags(input, true);
  Object.freeze(nodes[0]);
  doc.nodes.push(...nodes);
  assert.equal(render(link.assemble(doc)), 'A<p>C</p><p>B</p>');
});

test('a rebuilt tag inherits an untouched name after input cleanup', () => {
  const {doc, input} = consumedText('A', {name: 'em'});
  const [tag] = parseAt('p B').nodes;
  delete tag.name;
  Object.assign(input, tag);
  const next = Object.assign(
    Object.create(input),
    parseAt('strong C').nodes[0],
  );
  doc.nodes.push(input, next);
  const assembled = link.assemble(doc);
  assert.equal(render(assembled), 'A<em>B</em><strong>C</strong>');
  assert.equal(Object.hasOwn(input, 'name'), false);
  assert.ok(Object.keys(assembled.nodes[1]).includes('name'));
});

test('spreading a rewritten invocation skips retired inputs', () => {
  const doc = parseAt(':verbatim:text\n  A\n:copy');
  const input = doc.nodes[0].block.nodes[0];
  Object.setPrototypeOf(input, {
    get name() {
      assert.fail('a text result has no name');
    },
  });
  let copy;
  filter(doc, {
    copy: {
      type: 'text',
      filter() {
        copy = {...input};
        return copy.val;
      },
    },
  });
  assert.equal(render(doc), 'AA');
  for (const key of ['name', 'attrs', 'block'])
    assert.equal(Object.hasOwn(copy, key), false, key);
});

test('a reused attribute can supply the same name as its old invocation', () => {
  const {doc, input} = consumedText();
  // An attribute has no type discriminator. Its name can match an old input.
  Object.assign(input, {name: 'text', val: 'One'});
  const [first, second] = parseAt('p\np').nodes;
  first.attrs.push(Object.assign(Object.create(input), {val: 'Two'}));
  second.attrs.push(input);
  doc.nodes.push(first, second);
  filter(doc);
  assert.equal(render(doc), 'A<p text="Two"></p><p text="One"></p>');
  assert.equal(input.name, 'text');
  assert.ok(Object.keys(input).includes('name'));
});

test('a rebuilt name getter runs once per receiver and validation pass', () => {
  const {doc, input} = consumedText();
  const [next, tag] = rebuiltTags(input, true);
  const seen = [];
  Object.defineProperty(tag, 'name', {
    get() {
      seen.push(this === next ? 'next' : this === tag ? 'tag' : 'other');
      return 'p';
    },
  });
  doc.nodes.push(next, tag, ...parseAt(':late').nodes);
  const before = Object.getOwnPropertyDescriptors(tag);
  let fail = true;
  const run = () =>
    filter(doc, {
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
  assert.deepEqual(seen, ['next', 'tag']);
  seen.length = 0;
  fail = false;
  run();
  assert.deepEqual(seen, ['next', 'tag', 'next', 'tag']);
  assert.equal(render(doc), 'A<p>C</p><p>B</p>');
});

test('assembly captures surviving schema getters once on the derived record', () => {
  const {doc, input} = consumedText('hello');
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
  doc.nodes.push(tag);
  const assembled = link.assemble(doc);
  const copy = assembled.nodes[1];
  assert.deepEqual(seen, new Set(Object.keys(values)));
  assert.equal(copy.block, copy.metadata.block);
  assert.equal(copy.attrs, copy.metadata.attrs);
  assert.equal(
    render(assembled),
    'hello<section title="Kept"><p>Right</p></section>',
  );
});

test('validation requires an inherited body and accepts a corrected provider', () => {
  const provider = {};
  const {doc, input} = consumedText('hello', provider);
  const before = Object.getOwnPropertyDescriptors(input);
  const tag = Object.assign(Object.create(input), {
    type: 'Tag',
    name: 'section',
    attrs: [],
  });
  doc.nodes.push(tag);
  assert.throws(() => filter(doc), {code: 'INVALID_AST', message: /\.block/});
  assert.deepEqual(Object.getOwnPropertyDescriptors(input), before);
  provider.block = parseAt('p Right');
  assert.equal(render(filter(doc)), 'hello<section><p>Right</p></section>');
});

test('a consumed structured result exposes its inherited text value', () => {
  const doc = parseAt(':verbatim:first\n:read');
  const input = doc.nodes[0].block.nodes[0];
  input.val = 'stale';
  Object.setPrototypeOf(input, {val: 'live'});
  filter(doc, {
    first: {type: 'pugneum', filter: () => '| first'},
    read: {type: 'text', filter: () => input.val},
  });
  assert.equal(input.val, 'live');
  assert.equal(render(doc), 'firstlive');
});

test('a later failure rolls back repeated generated results and permits a retry', () => {
  const doc = parseAt(':text:reuse\n:reuse\n:late');
  const before = structuredClone(doc);
  const invocation = doc.nodes[1];
  let fail = true;
  const run = () =>
    filter(doc, {
      reuse: {type: 'pugneum', filter: () => '| word'},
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
  assert.equal(filter.sources(doc), undefined);
  fail = false;
  assert.equal(render(run()), 'wordwordok');
  assert.equal(doc.nodes[1], invocation);
  assert.equal(filter.sources(doc)[invocation.filename], '| word');
});

test('the last rewrite controls cleanup when a consumed invocation returns', () => {
  for (const last of ['pugneum', 'text']) {
    const doc = parseAt(':verbatim:first');
    const inner = doc.nodes[0].block.nodes[0];
    const text = {type: 'text', filter: () => '<text>'};
    const structured = {type: 'pugneum', filter: () => '| syntax'};
    filter(doc, {first: last === 'text' ? structured : text});
    const [, replacement, late] = parseAt('p first\n:last\n:late').nodes;
    doc.nodes.push(Object.assign(inner, replacement), late);
    const before = structuredClone(doc);
    const descriptors = Object.getOwnPropertyDescriptors(inner);
    const observed = [];
    let fail = true;
    const run = () =>
      filter(doc, {
        last: last === 'text' ? text : structured,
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
    assert.equal(doc.nodes[1], inner);
    assert.deepEqual(Object.getOwnPropertyDescriptors(inner), descriptors);
    fail = false;
    run();
    const value = last === 'text' ? '<text>' : 'syntax';
    assert.deepEqual(observed, [value, value]);
    assert.equal(doc.nodes[1], inner);
    assert.deepEqual(
      [inner.filename, inner.line, inner.column],
      last === 'text'
        ? ['host.pg', 2, 1]
        : ['<filter last output #1 from host.pg:2:1>', 1, 1],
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

test('a consumed Block keeps the fields of its current role across copies', () => {
  for (const copied of [false, true]) {
    for (const rebuilt of [false, true]) {
      const doc = parseAt(':verbatim:first');
      const inner = doc.nodes[0].block.nodes[0];
      filter(doc, {first: {type: 'pugneum', filter: () => '| first'}});
      if (rebuilt) Object.assign(inner, parseAt('p Second').nodes[0]);
      doc.nodes.push(copied ? walk(inner, null, {clone: true}) : inner);
      filter(doc);
      const output = doc.nodes[1];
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
  for (const name of ['text', 'verbatim']) {
    const invocation = finalizedText();
    delete invocation.val;
    Object.assign(invocation, parseAt(':' + name + '\n  &lt;').nodes[0]);
    Object.freeze(invocation);
    const before = Object.getOwnPropertyDescriptors(invocation);
    const block = link.assemble({type: 'Block', nodes: [invocation]});
    filter(block);
    assert.notEqual(block.nodes[0], invocation);
    assert.equal(render(block), name === 'text' ? '&amp;lt;' : '&lt;');
    const [html, input] = consumeAsText(block);
    assert.deepEqual([html, input], ['&amp;lt;', '&lt;']);
    assert.deepEqual(Object.getOwnPropertyDescriptors(invocation), before);
  }
});

test('a new generated sibling preserves the current type of a rewritten scalar', () => {
  const root = generate('p Local');
  const registry = filter.sources(root);
  const prior = finalizedText();
  const holder = {type: 'Block', nodes: [prior]};
  root.nodes.push(holder);
  filter(root);
  Object.assign(prior, parseAt(':verbatim\n  &lt;').nodes[0]);
  const [more] = parseAt(':more').nodes;
  root.nodes.push(more);
  filter(root, {more: {type: 'pugneum', filter: () => 'p More'}});
  assert.equal(holder.nodes[0], prior);
  assert.equal(Object.hasOwn(prior, 'name'), false);
  assert.equal(Object.hasOwn(registry, more.filename), false);
  assert.equal(filter.sources(root)[more.filename], 'p More');
  assert.deepEqual(consumeAsText(holder), ['&amp;lt;', '&lt;', 2, 3]);
});

test('locked scalar destinations fail before callbacks and later failures restore prior fields', () => {
  for (const locked of [false, true]) {
    const doc = parseAt(':replace\n  &lt;\n:late');
    const node = Object.assign(finalizedText(), doc.nodes[0]);
    doc.nodes[0] = node;
    if (locked)
      Object.defineProperty(node, 'val', {
        writable: false,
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
      code: locked ? 'PUGNEUM:INVALID_AST' : 'PUGNEUM:FILTER_ERROR',
    });
    assert.equal(calls, locked ? 0 : 1);
    assert.deepEqual(Object.getOwnPropertyDescriptors(node), before);
  }
});

function generate(source, filename) {
  return filter(parseAt(':make', filename), {
    make: {type: 'pugneum', filter: () => source},
  });
}

test('publishing generated sources leaves inherited application accessors alone', () => {
  const root = generate('p Local');
  const previous = filter.sources(root);
  const base = {};
  const lazy = () => assert.fail('application getter was read');
  Object.defineProperty(base, 'stack', {get: lazy});
  Object.setPrototypeOf(root, base);
  Object.defineProperty(root, 'annotation', {get: lazy});
  const [next, fail] = parseAt(':more\n:fail').nodes;
  root.nodes.push(next, fail);
  const filters = {more: {type: 'pugneum', filter: () => 'p More'}, fail: null};
  assert.throws(() => filter(root, filters), {
    code: 'PUGNEUM:INVALID_FILTER_DESCRIPTOR',
  });
  assert.equal(filter.sources(root), previous);
  assert.equal(next.type, 'Filter');
  assert.equal(Object.getPrototypeOf(root), base);
  filters.fail = {type: 'text', filter: () => ''};
  filter(root, filters);
  assert.equal(Object.getPrototypeOf(root), base);
  assert.equal(Object.getOwnPropertyDescriptor(root, 'annotation').get, lazy);
  assert.equal(Object.getOwnPropertyDescriptor(base, 'stack').get, lazy);
  assert.equal(filter.sources(root)[next.filename], 'p More');
  assert.equal(render(root), '<p>Local</p><p>More</p>');
});

test('a replacement invocation reserves only its current structured input', () => {
  const source = 'mixin local\n  p Generated';
  for (const split of [false, true]) {
    for (const mode of [
      'fresh',
      'unchanged',
      'reused',
      'assembly',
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
      const copied = mode === 'assembly';
      if (copied) {
        Object.freeze(old);
        holder = link.assemble(holder);
      }
      const seen = [];
      const filters = {
        replace: newInput
          ? {type: 'pugneum', filter: () => 'p New'}
          : mode === 'scalar'
          ? {type: 'text', filter: () => ''}
          : {type: 'pugneum', filter: () => ''},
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
  for (const locked of [true, false]) {
    const doc = parseAt(':replace\n:late');
    const [old] = generate('p Old', 'old.pg').nodes;
    doc.nodes[0] = Object.assign(old, doc.nodes[0]);
    if (locked)
      Object.defineProperty(old, 'filename', {
        writable: false,
        configurable: false,
      });
    const before = Object.getOwnPropertyDescriptors(old);
    let calls = 0;
    const filters = {
      replace: {
        type: 'pugneum',
        filter() {
          calls++;
          return 'p New';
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
      assert.equal(filter.sources(doc)[old.filename], 'p New');
      assert.equal(render(doc), '<p>New</p>');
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

test('a consumed generated Block keeps its frame on a later pass', () => {
  const source = 'img(src=x)';
  for (const copied of [false, true]) {
    const doc = parseAt(':verbatim:make');
    const item = doc.nodes[0].block.nodes[0];
    const make = {type: 'pugneum', filter: () => source};
    filter(doc, {make});
    const copy = copied ? walk(item, null, {clone: true}) : item;
    doc.nodes.push(
      ...parseAt(':verbatim:make').nodes,
      copy,
      ...parseAt(':late').nodes,
    );
    const descriptors = Object.getOwnPropertyDescriptors(item);
    const previous = filter.sources(doc);
    let fail = true;
    const run = () =>
      filter(doc, {
        make,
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
    assert.equal(doc.nodes[2] === item, !copied);
    assert.equal(filter.sources(doc)[item.filename], source);
    assert.deepEqual(imageWarnings(doc), [[item.filename, source]]);
    assert.equal(render(doc), '<img src="x">'.repeat(3));
    walk.validate(doc, {allowAliases: false});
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
    const item = holder.nodes[0];
    holder.nodes.push(...parseAt(':text\n  more').nodes);
    filter(doc);
    assert.equal(holder.nodes[0], item);
    assert.equal(render(doc), '<p>Other</p><img src="x">more');
    assert.deepEqual(imageWarnings(doc), [
      [other.nodes[0].filename + ' [fragment 2]', source],
    ]);
  }
});

test('a generated frame stays separate from fresh nodes and other publishers', () => {
  const source = 'img(src=x)';
  for (const mode of ['fresh', 'unpublished', 'published', 'new role']) {
    const doc = generate(source);
    const [item] = doc.nodes;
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
    const tree = {type: 'Block', nodes: [doc, sibling]};
    filter(tree);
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
    assert.deepEqual(imageWarnings(tree), expected, mode);
  }
});

test('an inherited generated frame follows later root source overrides', () => {
  for (const split of [true, false]) {
    for (const mixed of [true, false]) {
      const source = 'img(src=x)';
      const doc = filter(parseAt(':make\n:make'), {
        make: {type: 'pugneum', filter: () => source},
      });
      const other = doc.nodes.pop();
      const [item] = doc.nodes;
      const fresh = parseAt('img(src=fresh)', other.filename);
      const key = item.filename;
      const registry = filter.sources(doc);
      const tree = mixed ? {type: 'Block', nodes: [doc, fresh]} : doc;
      const filters = {more: {type: 'pugneum', filter: () => 'p New'}};
      if (split) filter(doc, filters);
      doc.nodes.push(...parseAt(':more').nodes);
      filter(doc, filters, {sources: {[key]: 'override'}});
      assert.equal(registry[key], source);
      assert.equal(filter.sources(doc)[key], 'override');
      const expected = [[key, 'override']];
      if (mixed) expected.push([other.filename, '']);
      assert.deepEqual(imageWarnings(tree), expected);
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

test('a replacement invocation retires its prior publisher on success and retry', () => {
  for (const assembled of [false, true]) {
    const source = 'img(src=new)';
    const item = generate('img(src=stale)');
    const prior = filter.sources(item);
    const key = item.nodes[0].filename;
    Object.assign(item, parseAt(':make').nodes[0]);
    if (assembled) Object.freeze(item);
    const before = Object.getOwnPropertyDescriptors(item);
    const doc = parseAt(':late');
    doc.nodes.unshift(item);
    const tree = assembled ? link.assemble(doc) : doc;
    const invocation = tree.nodes[0];
    const previous = Object.getOwnPropertyDescriptors(invocation);
    let fail = true;
    const run = () =>
      filter(tree, {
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
    assert.equal(tree.nodes[0], invocation);
    assert.deepEqual(Object.getOwnPropertyDescriptors(invocation), previous);
    assert.deepEqual(Object.getOwnPropertyDescriptors(item), before);
    fail = false;
    run();
    assert.equal(filter.sources(tree)[invocation.filename], source);
    assert.deepEqual(imageWarnings(tree), [[invocation.filename, source]]);
    assert.equal(prior[key], 'img(src=stale)');
    if (assembled)
      assert.deepEqual(Object.getOwnPropertyDescriptors(item), before);
    invocation.nodes.push(...parseAt(':probe', invocation.filename).nodes);
    filter(tree, {
      probe: {
        type: 'text',
        filter(_, attrs, {invocation: location}) {
          assert.equal(attrs.filename, invocation.filename);
          assert.equal(location.filename, invocation.filename);
          return location.source;
        },
      },
    });
    assert.equal(render(tree), '<img src="new">' + source);
  }
});

test('retiring a publisher is checked before all filter output types', () => {
  for (const type of ['pugneum', 'text', 'html']) {
    for (const locked of [false, true]) {
      const item = generate('p Prior');
      const doc = parseAt(':replace');
      doc.nodes[0] = Object.assign(item, doc.nodes[0]);
      if (locked) Object.freeze(item);
      const before = Object.getOwnPropertyDescriptors(item);
      let calls = 0;
      const run = () =>
        filter(doc, {
          replace: {
            type,
            filter() {
              calls++;
              return '';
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
        assert.equal(render(doc), '');
      }
    }
  }
  const root = generate('p Prior');
  const retained = filter.sources(root);
  const key = root.nodes[0].filename;
  Object.assign(root, parseAt(':make').nodes[0]);
  filter(root, {make: {type: 'pugneum', filter: () => 'img(src=current)'}});
  assert.notEqual(filter.sources(root), retained);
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

test('merged generated sources survive a failed callback and a later pass', () => {
  const source = 'img(src=x)';
  for (const copy of [link.assemble, link.resolve, link]) {
    for (const cloned of [false, true]) {
      const first = generate('p First');
      const second = generate(source);
      const key = second.nodes[0].filename;
      const current = key + ' [fragment 2]';
      const doc = copy({type: 'Block', nodes: [first, second]}, {warnings: []});
      const holder = doc.nodes[1];
      if (cloned) holder.nodes[0] = walk(holder.nodes[0], null, {clone: true});
      const item = holder.nodes[0];
      const probe = parseAt(':probe', item.filename).nodes[0];
      item.nodes.push(probe);
      item.alias = item.nodes[0].attrs[0];
      const before = Object.getOwnPropertyDescriptors(item);
      const attr = Object.getOwnPropertyDescriptors(item.alias);
      const invocation = Object.getOwnPropertyDescriptors(probe);
      holder.nodes.push(...parseAt(':late').nodes);
      const seen = [];
      let fail = true;
      const run = () =>
        filter(doc, {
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
      const expected = [current, source];
      assert.deepEqual(seen, [expected, expected]);
      assert.deepEqual(imageWarnings(doc), [expected]);
      assert.equal(holder.nodes[0], item);
      assert.equal(item.alias, item.nodes[0].attrs[0]);
      for (const record of [item, ...item.nodes, item.alias])
        assert.equal(record.filename, current);
      assert.equal(filter.sources(doc)[current], source);
      assert.equal(render(doc), '<p>First</p><img src="x">found');
    }
  }
});

test('a generated document keeps its own source when composed with independent siblings', () => {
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
      const seen = [];
      doc.nodes.push(parent);
      const treeRoot = {type: 'Block', nodes: [doc]};
      const holder = mode === 'matched' ? doc : treeRoot;
      holder.nodes.push(nested ? {type: 'Block', nodes: [item]} : item);
      filter(treeRoot, {probe: probeSource(seen)});
      const expected = [
        [first === second ? first + ' [fragment 2]' : first, own],
        [second, mode === 'matched' ? other : ''],
      ];
      assert.deepEqual(seen, expected, mode);
      for (const tree of [
        treeRoot,
        walk(treeRoot, null, {clone: true}),
        link.assemble(treeRoot),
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

test('a composed Block retains the correct source for each independent input', () => {
  const sources = ['img(src=first)', 'img(src=second)'];
  for (const stage of [link.assemble, link.resolve]) {
    for (const index of [0, 1]) {
      for (const reserve of [false, true]) {
        const first = link.assemble({
          type: 'Block',
          nodes: sources.map((source) => generate(source)),
        });
        const key = first.nodes[0].nodes[0].filename;
        const previous = first.nodes[index].nodes[0].filename;
        const input = reserve
          ? {type: 'Block', nodes: [first, parseAt('p Reserved', previous)]}
          : first;
        const registry = filter.sources(first);
        const before = Object.getOwnPropertyDescriptors(registry);
        const doc = stage(input, {warnings: []});
        const parent = reserve ? doc.nodes[0] : doc;
        const item = parent.nodes[index].nodes[0];
        item.nodes.push(...parseAt(':probe', item.filename).nodes);
        const seen = [];
        filter(doc, {probe: probeSource(seen)});
        const expected = [
          [key, sources[0]],
          [key + ' [fragment 2]', sources[1]],
        ];
        if (reserve) expected[index][0] = key + ' [fragment 3]';
        assert.deepEqual(seen, [expected[index]]);
        assert.equal(item.filename, expected[index][0]);
        assert.deepEqual(imageWarnings(doc), expected);
        assert.deepEqual(Object.getOwnPropertyDescriptors(registry), before);
        assert.equal(
          render(doc),
          '<img src="first">' +
            (index === 0 ? 'found' : '') +
            '<img src="second">' +
            (index === 1 ? 'found' : '') +
            (reserve ? '<p>Reserved</p>' : ''),
        );
      }
    }
  }
});

test('a generated declaration scopes a single body just like a Block', () => {
  const own = 'mixin card\n  p own';
  for (const wrapped of [true, false]) {
    for (const source of [own, '', 'supplied']) {
      for (const input of [':probe', 'img(src=fresh)', 'br bad']) {
        const doc = generate(own);
        const [parent] = doc.nodes;
        const filename = source === own ? parent.filename : 'foreign.pg';
        const body = parseAt(input, filename);
        const declaration = parent.nodes[0];
        declaration.block = wrapped ? body : body.nodes[0];
        walk.validate(parent, {allowAliases: false});
        doc.nodes.push(...parseAt('+card\n:empty').nodes);
        const seen = [];
        const filters = {
          probe: probeSource(seen),
          empty: {type: 'pugneum', filter: () => ''},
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

test('a renamed declaration keeps its source across assembly and later passes', () => {
  const source = 'mixin card\n  img(src=x)';
  for (const frozen of [false, true]) {
    for (const standalone of [false, true]) {
      const second = generate(source);
      const item = second.nodes[0];
      const name = item.filename;
      if (frozen) Object.freeze(item);
      const original = item.nodes[0];
      const before = Object.getOwnPropertyDescriptors(original);
      const input = standalone
        ? {type: 'Block', nodes: [item]}
        : {type: 'Block', nodes: [generate('p First'), second]};
      const doc = link.assemble(input);
      doc.nodes.push(...parseAt('+card').nodes);
      const expected = standalone
        ? [name, '']
        : [name + ' [fragment 2]', source];
      assert.deepEqual(imageWarnings(doc), [expected]);
      const declaration = standalone
        ? doc.nodes[0].nodes[0]
        : doc.nodes[1].nodes[0].nodes[0];
      declaration.block.nodes.push(
        ...parseAt(':probe', declaration.filename).nodes,
      );
      const seen = [];
      filter(doc, {probe: probeSource(seen)});
      assert.deepEqual(seen, [expected]);
      assert.deepEqual(imageWarnings(doc), [expected]);
      assert.equal(
        render(doc),
        standalone ? '<img src="x">missing' : '<p>First</p><img src="x">found',
      );
      assert.deepEqual(Object.getOwnPropertyDescriptors(original), before);
    }
  }
});

for (const mode of ['own', 'transplanted', 'foreign']) {
  test(
    'a shared allocation projects a declaration with its own Block (' +
      mode +
      ')',
    () => {
      const source = 'mixin card\n  img(src=x)';
      for (const index of [1, 0]) {
        for (const renamed of [true, false]) {
          const parts = [0, 1].map(() => link.assemble(generate(source)));
          const items = parts.map((part) => part.nodes.pop());
          const item = items[index];
          const key = item.filename;
          const base = link.assemble({type: 'Block', nodes: parts});
          if (mode === 'transplanted') item.nodes = items[1 - index].nodes;
          if (mode === 'foreign')
            item.nodes = generate(source).nodes.pop().nodes;
          item.nodes[0].block.nodes.push(...parseAt(':probe', key).nodes);
          base.nodes.push(item, ...parseAt('+card').nodes);
          const doc = renamed
            ? {type: 'Block', nodes: [generate('p First'), base]}
            : base;
          const seen = [];
          filter(doc, {probe: probeSource(seen)});
          const name = renamed ? key + ' [fragment 2]' : key;
          const own = mode === 'own';
          const expected = own ? [name, source] : [key, ''];
          assert.deepEqual(seen, [expected], mode);
          assert.deepEqual(imageWarnings(doc), [expected], mode);
          assert.equal(
            render(doc),
            (renamed ? '<p>First</p>' : '') +
              '<img src="x">' +
              (own ? 'found' : 'missing'),
            mode,
          );
          const assembled = link.assemble(doc);
          const group = renamed ? assembled.nodes[1] : assembled;
          const accepted = group.nodes.at(-2);
          const [declaration] = accepted.nodes;
          // The unmatched declaration reserves the original spelling first.
          const enclosing = own
            ? name
            : key + (renamed ? ' [fragment 3]' : ' [fragment 2]');
          assert.equal(accepted.filename, enclosing, mode);
          for (const record of [
            declaration,
            declaration.block,
            ...declaration.block.nodes,
          ])
            assert.equal(record.filename, expected[0], mode);
          if (!own) continue;
          // The enclosing Block can no longer supply an inherited source.
          accepted.nodes.pop();
          const moved = {
            type: 'Block',
            nodes: [assembled, declaration, group.nodes.pop()],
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

test('validation checks a declaration before inheriting its frame', () => {
  const source = 'mixin card\n  img(src=x)';
  for (const renamed of [false, true]) {
    for (const mode of ['own', 'transplanted', 'foreign']) {
      const parts = [0, 1].map(() => link.assemble(generate(source)));
      const [other, item] = parts.map((part) => part.nodes.pop());
      if (mode === 'transplanted') item.nodes = other.nodes;
      if (mode === 'foreign') item.nodes = generate(source).nodes.pop().nodes;
      const key = item.filename;
      const base = link.assemble({type: 'Block', nodes: parts});
      base.nodes.push(item, ...parseAt('+card').nodes);
      const doc = renamed
        ? {type: 'Block', nodes: [generate('p First'), base]}
        : base;
      const filename = mode === 'own' && renamed ? key + ' [fragment 2]' : key;
      const expected = mode === 'own' ? source : '';
      // Stop at the image during input validation, traversal and output validation.
      for (const astNodes of renamed ? [23, 39, 65] : [12, 22, 37]) {
        assert.throws(() => filter(doc, {}, {compilationLimits: {astNodes}}), {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          line: 2,
          column: 3,
          filename,
          source: expected,
        });
        assert.equal(item.filename, key);
      }
      filter(doc);
      assert.deepEqual(imageWarnings(doc), [[filename, expected]]);
    }
  }
});

test('a foreign declaration leaves its enclosing source available', () => {
  const source = 'img(src=parent)';
  for (const conflict of [true, false]) {
    const parent = link.assemble(generate(source));
    const child = link.assemble(generate('mixin card\n  img(src=child)'));
    const item = parent.nodes[0];
    const key = item.filename;
    const declaration = child.nodes.pop().nodes.pop();
    declaration.block.nodes.push(...parseAt(':probe', key).nodes);
    item.nodes.push(...parseAt(':probe', key).nodes, declaration);
    const doc = conflict
      ? {type: 'Block', nodes: [parent, generate('p Other')]}
      : parent;
    doc.nodes.push(...parseAt('+card').nodes);
    const seen = [];
    filter(doc, {probe: probeSource(seen)});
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
  for (const stage of ['direct', 'copy', 'assembly']) {
    for (const published of [false, true]) {
      let doc = generate(source);
      const donor = generate(child);
      const parent = doc.nodes[0];
      const key = parent.filename;
      const declaration = donor.nodes[0].nodes.pop();
      parent.nodes.push(...parseAt(':probe', key).nodes, declaration);
      declaration.block.nodes.push(...parseAt(':probe', key).nodes);
      if (published) doc.nodes.push(donor);
      doc.nodes.push(...parseAt('+card').nodes);
      if (stage === 'copy') doc = walk(doc, null, {clone: true});
      if (stage === 'assembly') doc = link.assemble(doc);
      const seen = [];
      filter(doc, {probe: probeSource(seen)});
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
  for (const stage of ['direct', 'copy', 'assembly']) {
    for (const mode of ['exact', 'copy', 'absent', 'override']) {
      let doc = generate(source);
      const donor = generate(child);
      const declaration = donor.nodes[0].nodes.pop();
      const key = declaration.filename;
      declaration.block.nodes.push(...parseAt(':probe', key).nodes);
      doc.nodes.push(declaration, ...parseAt('+card').nodes);
      if (mode === 'exact') doc.nodes.push(donor);
      if (mode === 'copy') doc.nodes.push(walk(donor, null, {clone: true}));
      if (stage === 'copy') doc = walk(doc, null, {clone: true});
      if (stage === 'assembly') doc = link.assemble(doc);
      const seen = [];
      const options =
        mode === 'override' ? {sources: {[key]: 'p Override'}} : {};
      filter(doc, {probe: probeSource(seen)}, options);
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
    else doc.nodes.push(item);
    doc.nodes.push(...parseAt('+card').nodes);
    if (mode === 'copy') doc = walk(doc, null, {clone: true});
    if (mode === 'assembly') doc = link.assemble(doc);
    const seen = [];
    filter(doc, {probe: probeSource(seen)});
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

test('a detached third document cannot claim an unrelated shared source', () => {
  const source = 'mixin card\n  img(src=x)';
  for (const reverse of [false, true]) {
    const donor = link.assemble(generate(source));
    const target = link.assemble(generate(source));
    const original = donor.nodes.pop();
    target.nodes.pop();
    const key = original.filename;
    const [card] = original.nodes;
    const nodes = reverse ? [target, donor] : [donor, target];
    const doc = link.assemble({type: 'Block', nodes});
    const holder = generate(source).nodes.pop();
    holder.nodes = [card];
    doc.nodes.push(holder, ...parseAt('+card').nodes);
    card.block.nodes.push(...parseAt(':probe', key).nodes);
    const seen = [];
    filter(doc, {probe: probeSource(seen)});
    assert.deepEqual(seen, [[key, '']]);
    assert.deepEqual(imageWarnings(doc), seen);
    doc.nodes.push(donor);
    assert.deepEqual(
      imageWarnings(doc).map(([, source]) => source),
      [source],
    );
  }
});

for (const stage of ['filter', 'walk', 'assembly']) {
  test(stage + ' uses the effective registry of a moved declaration', () => {
    const source = 'mixin card\n  img(src=x)';
    const parent = 'p Unrelated';
    for (const kind of ['own', 'inherited']) {
      for (const publisher of ['present', 'missing', 'copy', 'unrelated']) {
        const donor = generate(source);
        const [original] = donor.nodes.pop().nodes;
        const card = kind === 'own' ? original : Object.create(original);
        const key = card.filename;
        card.block.nodes.push(...parseAt(':probe', key).nodes);
        let doc = generate(parent);
        doc.nodes[0].nodes.push(card);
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
        filter(doc, {probe: probeSource(seen)});
        const matching = publisher === 'present' || publisher === 'copy';
        const filename = matching ? key + ' [fragment 2]' : key;
        const frame = matching ? source : '';
        const label = kind + ' ' + publisher;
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
      'surviving',
      'shared',
      'independent',
      'published',
      'published first',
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
      doc.nodes.push(holder);
      if (mode === 'published') doc.nodes.push(donor);
      if (mode === 'published first') doc.nodes.unshift(donor);
      doc.nodes.push(...parseAt('+card').nodes);
      if (mode === 'copy') doc = walk(doc, null, {clone: true});
      if (mode === 'assembly') doc = link.assemble(doc);

      const published = mode === 'published' || mode === 'published first';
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
        filter(doc, {probe: probeSource(seen)});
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
  for (const local of [false, true]) {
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
    doc.nodes.push(holder, ...parseAt('+card').nodes);
    const seen = [];
    filter(doc, {probe: probeSource(seen)});
    const expected = [[key, local ? source : '']];
    assert.deepEqual(seen, expected);
    assert.deepEqual(imageWarnings(doc), expected);
  }
});

test('a nested helper follows a later attachment of its source document', () => {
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
    row.block.nodes.push(...parseAt(':probe', key).nodes);
    card.block.nodes[0] = row;
    holder.nodes = [card];
    const doc = link.assemble({type: 'Block', nodes: [donor, target]});
    doc.nodes.push(holder, ...parseAt('+card').nodes);
    const seen = [];
    filter(doc, {probe: probeSource(seen)});
    assert.deepEqual(imageWarnings(doc), [[key, '']]);
    doc.nodes.push(donor);
    row.block.nodes.push(...parseAt(':probe', key).nodes);
    filter(doc, {probe: probeSource(seen)});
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
      doc.nodes.push(holder, ...parseAt('+card').nodes);
      const a = publish === 'both' || publish === 'card';
      const b = publish === 'both' || publish === 'middle';
      if (a) doc.nodes.push(donor);
      if (b) doc.nodes.push(library);
      const seen = [];
      filter(doc, {probe: probeSource(seen)});
      const expected = [a ? source : '', b ? other : '', a ? source : ''];
      assert.deepEqual(
        seen.map(([, frame]) => frame),
        expected,
        publish,
      );
      assert.deepEqual(imageWarnings(doc), seen, publish);
    }
  }
});

test('two references to the same declaration map check their own enclosing Blocks', () => {
  const source = 'mixin a\n  img(src=a)\nmixin b\n  img(src=b)';
  for (const reverse of [false, true]) {
    for (const stage of ['direct', 'copy', 'assembly']) {
      const donor = link.assemble(generate(source));
      const target = link.assemble(generate(source));
      const first = donor.nodes.pop();
      const second = target.nodes.pop();
      second.nodes = [first.nodes.pop()];
      const key = first.filename;
      const nodes = reverse ? [target, donor] : [donor, target];
      let doc = link.assemble({type: 'Block', nodes});
      for (const item of [first, second]) {
        item.nodes[0].block.nodes.push(...parseAt(':probe', key).nodes);
      }
      doc.nodes.push(first, second);
      doc.nodes.push(...parseAt('+a\n+b').nodes);
      if (stage === 'copy') doc = walk(doc, null, {clone: true});
      if (stage === 'assembly') doc = link.assemble(doc);
      const seen = [];
      filter(doc, {probe: probeSource(seen)});
      const expected = [
        [key + ' [fragment 2]', source],
        [key, ''],
      ];
      assert.deepEqual(seen, expected, stage);
      assert.deepEqual(imageWarnings(doc), expected, stage);
      const assembled = link.assemble(doc);
      assert.deepEqual(imageWarnings(assembled), expected, stage);
      const pair = assembled.nodes.slice(2, 4);
      for (const [index, item] of pair.entries()) {
        const [declaration] = item.nodes;
        const retained = filter.sources(declaration);
        assert.equal(retained === filter.sources(assembled), index === 0);
        assert.equal(retained[declaration.filename], source);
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
        declaration.meta = Object.freeze({name: 'card'});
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
            assert.equal(copy.meta.name, 'card');
          }
          assembled.nodes.push(donor);
          assert.deepEqual(imageWarnings(assembled), [
            [own, source],
            [own, source],
          ]);
        }
        assert.equal(declaration.filename, key);
        assert.equal(declaration.meta.name, 'card');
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
      declaration.block.nodes[0].meta = Object.freeze({name: 'card'});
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
        assert.equal(image.meta.name, 'card');
        assert.equal(image.line, 2);
        assert.equal(image.column, 3);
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

test('assembly preserves metadata and lazy access on accepted child lists', () => {
  const source = 'mixin a\n  img(src=a)\nmixin b\n  img(src=b)';
  for (const mode of ['data', 'inherited', 'accessor', 'inherited getter']) {
    const donor = link.assemble(generate(source));
    const target = link.assemble(generate(source));
    const first = donor.nodes.pop();
    const second = target.nodes.pop();
    second.nodes = [first.nodes.pop()];
    const doc = link.assemble({type: 'Block', nodes: [donor, target]});
    const {block} = second.nodes[0];
    const list = block.nodes;
    let reads = 0;
    list.meta = Object.freeze({
      label: 'child',
      get opaque() {
        assert.fail('application accessors must stay lazy');
      },
    });
    const common = Object.freeze({name: 'common'});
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
    doc.nodes.push(first, second);
    const output = link.assemble(doc);
    const pair = output.nodes.slice(2);
    const declaration = pair[1].nodes[0];
    const retained = filter.sources(declaration);
    const copy = declaration.block.nodes;
    assert.equal(reads, Number(getter), mode);
    assert.notEqual(copy, list);
    assert.equal(copy.common, pair[0].nodes[0].block.nodes.common);
    assert.ok(Object.isFrozen(copy.meta));
    assert.notEqual(retained, filter.sources(output));
    assert.equal(copy.meta.label, 'child');
    assert.equal(retained[declaration.filename], source);
    assert.equal(copy[0].filename, declaration.filename);
  }
});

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
      if (order === 'before') joined.nodes.push(donor);
      joined.nodes.push(item);
      if (order === 'after') joined.nodes.push(donor);
      joined.nodes.push(...parseAt('+card').nodes);
      filter(joined);
      const copy = walk(joined, null, {clone: true});
      if (order === 'later') {
        assert.deepEqual(imageWarnings(copy), [[item.filename, '']]);
        copy.nodes.push(donor);
      }
      const saved = copy.nodes[joined.nodes.indexOf(item)].nodes[0];
      saved.block.nodes.push(...parseAt(':probe', saved.filename).nodes);
      const seen = [];
      filter(copy, {probe: probeSource(seen)});
      assert.deepEqual(seen, [[item.filename, source]]);
      assert.deepEqual(imageWarnings(copy), seen);
      assert.equal(render(copy), '<img src="x">found');
    }
  }
});

for (const stage of ['walk', 'assembly']) {
  test(
    stage + ' preserves the accepted binding of a waiting declaration',
    () => {
      const source = 'mixin card\n  img(src=x)';
      for (const reverse of [false, true]) {
        for (const incoming of [false, true]) {
          const donor = link.assemble(generate(source));
          const peer = link.assemble(generate(source));
          const item = peer.nodes.pop();
          const key = item.filename;
          item.nodes = donor.nodes.pop().nodes;
          const nodes = reverse ? [peer, donor] : [donor, peer];
          let doc = link.assemble({type: 'Block', nodes});
          item.nodes[0].block.nodes.push(...parseAt(':probe', key).nodes);
          doc.nodes.push(item, ...parseAt('+card').nodes);
          if (incoming) doc.nodes.push(donor);
          doc =
            stage === 'walk'
              ? walk(doc, null, {clone: true})
              : link.assemble(doc);
          const seen = [];
          filter(doc, {probe: probeSource(seen)});
          const expected = [[key, incoming ? source : '']];
          assert.deepEqual(seen, expected);
          assert.deepEqual(imageWarnings(doc), expected);
          if (!incoming) {
            doc.nodes.push(donor);
            // Assembly already reserved the waiting declaration's spelling.
            const name = stage === 'assembly' ? key + ' [fragment 2]' : key;
            assert.deepEqual(imageWarnings(doc), [[name, source]]);
          }
        }
      }
    },
  );
}

test('a declaration keeps its own spelling across a different enclosing rename', () => {
  for (const mode of ['unrelated', 'override']) {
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
      doc.nodes.push(
        ...(late ? [item, publisher] : [publisher, item]),
        ...parseAt('+card').nodes,
      );
      filter(doc);
      const expected = [
        key + ' [fragment 3]',
        mode === 'override' ? source : other,
      ];
      assert.deepEqual(imageWarnings(doc), [expected], mode);
      const declaration = item.nodes[0];
      declaration.block.nodes.push(
        ...parseAt(':probe', declaration.filename).nodes,
      );
      const seen = [];
      filter(doc, {probe: probeSource(seen)});
      assert.deepEqual(seen, [expected], mode);
    }
  }
});

test('a generated declaration keeps renamed source coordinates across retry', () => {
  const source = 'mixin card\n  img(src=x)';
  for (const incoming of [false, true]) {
    for (const frozen of [false, true]) {
      const donor = link.assemble(generate(source));
      const item = donor.nodes[0];
      const key = item.filename;
      const name = key + ' [fragment 2]';
      const [card] = item.nodes;
      const [probe] = parseAt(':probe', key).nodes;
      card.block.nodes.push(probe);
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
      const host = link.assemble({
        type: 'Block',
        nodes: [generate('p First'), donor],
      });
      assert.equal(reads, Number(frozen));
      const doc = incoming ? {type: 'Block', nodes: [host]} : host;
      doc.nodes.push(...parseAt('+card\n:late').nodes);
      const seen = [];
      const filters = {
        probe: probeSource(seen),
        late: {
          type: 'text',
          filter() {
            throw Error('late');
          },
        },
      };
      const [accepted] = host.nodes[1].nodes[0].nodes;
      const pending = accepted.block.nodes.at(-1);
      const original = Object.getOwnPropertyDescriptors(pending);
      assert.throws(() => filter(doc, filters), {
        code: 'PUGNEUM:FILTER_ERROR',
        message: /late/,
      });
      assert.deepEqual(Object.getOwnPropertyDescriptors(card), before);
      assert.equal(probe.type, 'Filter');
      assert.deepEqual(Object.getOwnPropertyDescriptors(pending), original);
      doc.nodes.pop();
      filter(doc, filters);
      assert.equal(reads, Number(frozen));
      const expected = [name, source];
      assert.deepEqual(seen, [expected, expected]);
      const retained = filter.sources(host);
      assert.equal(filter.sources(accepted), retained);
      assert.equal(retained[name], source);
      for (const node of [accepted, accepted.block, ...accepted.block.nodes])
        assert.equal(node.filename, name);
      assert.equal(render(doc), '<p>First</p><img src="x">found');
      for (const tree of [doc, walk(doc, null, {clone: true})])
        for (const stage of [link.resolve, link])
          assert.deepEqual(imageWarnings(tree, stage), [expected]);
    }
  }
});

test('a composed source applies to matching declarations and their helpers', () => {
  const source =
    'mixin card\n  img(src=a)\n  mixin row\n    img(src=b)\n  +row\nmixin other\n  img(src=c)';
  for (const reverse of [false, true]) {
    const donor = link.assemble(generate(source));
    const peer = link.assemble(generate(source));
    const item = donor.nodes.pop();
    const holder = peer.nodes.pop();
    // Only the first declaration and its helper stayed with their Block.
    holder.nodes = [item.nodes.pop()];
    const [card] = item.nodes;
    const [other] = holder.nodes;
    const key = item.filename;
    const host = link.assemble({
      type: 'Block',
      nodes: reverse ? [peer, donor] : [donor, peer],
    });
    const declarations = [card, card.block.nodes[1], other];
    for (const declaration of declarations)
      declaration.block.nodes.unshift(...parseAt(':probe', key).nodes);
    host.nodes.push(...(reverse ? [holder, item] : [item, holder]));
    const doc = {
      type: 'Block',
      nodes: [generate('p First'), host, ...parseAt('+card\n+other').nodes],
    };
    const seen = [];
    filter(doc, {probe: probeSource(seen)});
    const missing = [key, ''];
    const own = [key + ' [fragment 3]', source];
    const expected = [own, own, missing];
    assert.deepEqual(seen, reverse ? expected.toReversed() : expected);
    assert.deepEqual(imageWarnings(doc), expected);
    for (const declaration of declarations)
      declaration.block.nodes.push(...parseAt(':probe', key).nodes);
    doc.nodes.push(donor);
    seen.length = 0;
    filter(doc, {probe: probeSource(seen)});
    const returned = [key + ' [fragment 2]', source];
    assert.deepEqual(seen, [returned, returned, returned]);
    assert.deepEqual(imageWarnings(doc), seen);
  }
});

test('separate generated declarations retain their own source across assembly', () => {
  const sources = ['mixin a\n  img(src=a)', 'mixin b\n  img(src=b)'];
  const pair = (first, second) =>
    filter(parseAt(':make\n:other'), {
      make: {type: 'pugneum', filter: () => first},
      other: {type: 'pugneum', filter: () => second},
    });
  for (const cloned of [false, true]) {
    const donor = pair(...sources);
    const keys = donor.nodes.map(({filename}) => filename);
    for (const item of donor.nodes)
      item.nodes[0].block.nodes.push(...parseAt(':probe', item.filename).nodes);
    const doc = link.assemble({
      type: 'Block',
      nodes: [
        pair('p First', 'p Second'),
        cloned ? walk(donor, null, {clone: true}) : donor,
        ...parseAt('+a\n+b').nodes,
      ],
    });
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
    const expected = keys.map((key, i) => [key + ' [fragment 2]', sources[i]]);
    assert.deepEqual(seen, expected);
    assert.deepEqual(imageWarnings(doc), expected);
    assert.equal(
      render(doc),
      '<p>First</p><p>Second</p><img src="a">' +
        sources[0] +
        '<img src="b">' +
        sources[1],
    );
  }
});

test('nested generated filters retain ancestor source names through assembly and retry', () => {
  for (const renameInner of [false, true]) {
    for (const cloned of [true, false]) {
      const second = filter(parseAt(':make'), {
        make: {type: 'pugneum', filter: () => ':inner'},
        inner: {type: 'pugneum', filter: () => ':payload'},
        payload: {type: 'pugneum', filter: () => 'img(src=y)'},
      });
      const [item] = second.nodes;
      const [inner] = item.nodes;
      const [payload] = inner.nodes;
      const keys = [item.filename, inner.filename];
      for (const key of keys)
        payload.nodes.push(...parseAt(':probe', key).nodes);
      const first = renameInner
        ? filter(parseAt(':make'), {
            make: {type: 'pugneum', filter: () => ':inner\np First'},
            inner: {type: 'pugneum', filter: () => 'p Conflict'},
          })
        : generate('p Conflict');
      const assembled = link.assemble({type: 'Block', nodes: [first, second]});
      const foreign = parseAt('img(src=z)\n:probe', 'foreign.pg');
      const retained = cloned
        ? walk(assembled, null, {clone: true})
        : assembled;
      const doc = {
        type: 'Block',
        nodes: [retained, foreign, ...parseAt(':late').nodes],
      };
      const sources = renameInner ? {'foreign.pg': 'explicit'} : {};
      const seen = [];
      let fail = true;
      const run = () =>
        filter(
          doc,
          {
            probe: probeSource(seen),
            late: {
              type: 'text',
              filter() {
                if (fail) throw Error('late');
                return '';
              },
            },
          },
          {sources},
        );
      const probes = [];
      walk(doc, (node) => {
        if (node.type === 'Filter' && node.name === 'probe') probes.push(node);
      });
      assert.equal(probes.length, 3);
      const before = probes.map(Object.getOwnPropertyDescriptors);
      assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR', message: /late/});
      assert.deepEqual(probes.map(Object.getOwnPropertyDescriptors), before);
      fail = false;
      run();
      const suffix = ' [fragment 2]';
      const expected = [
        [keys[0] + suffix, ':inner'],
        [keys[1] + (renameInner ? suffix : ''), ':payload'],
        ['foreign.pg', renameInner ? 'explicit' : ''],
      ];
      assert.deepEqual(seen, [...expected, ...expected]);
      const warnings = [];
      link.resolve(doc, {sources, warnings});
      assert.deepEqual(
        warnings.map(({filename, source}) => [filename, source]),
        [[payload.filename, 'img(src=y)'], expected[2]],
      );
      assert.equal(
        render(doc),
        '<p>Conflict</p>' +
          (renameInner ? '<p>First</p>' : '') +
          '<img src="y">foundfound<img src="z">' +
          (renameInner ? 'found' : 'missing'),
      );
    }
  }
});

test('a private mixin body stays scoped when assembly combines its sources', () => {
  const own = 'mixin card\n  img(src=own)';
  const other = 'img(src=other)';
  for (const pass of ['initial', 'copy', 'assembled']) {
    const doc = generate(own);
    const sibling = filter(parseAt(':other'), {
      other: {type: 'pugneum', filter: () => other},
    });
    const [parent] = doc.nodes;
    const name = sibling.nodes.pop().filename;
    const body = parent.nodes[0].block;
    body.nodes.push(parseAt('img(src=fresh)\n:probe', name));
    doc.nodes.push(sibling, ...parseAt('+card').nodes);
    const tree =
      pass === 'initial'
        ? doc
        : pass === 'copy'
        ? walk(doc, null, {clone: true})
        : link.assemble(doc);
    const seen = [];
    filter(tree, {probe: probeSource(seen)});
    assert.deepEqual(seen, [[name, '']], pass);
    assert.deepEqual(
      imageWarnings(tree),
      [
        [parent.filename, own],
        [name, ''],
      ],
      pass,
    );
    assert.equal(render(tree), '<img src="own"><img src="fresh">missing', pass);
  }
});

test('a forwarding getter starts above the consumed invocation on a super read', () => {
  const receivers = [];
  const {doc, input} = consumedText('A', {
    get name() {
      receivers.push(this);
      return this.tagName;
    },
  });
  const defaults = {
    __proto__: input,
    get name() {
      return super.name;
    },
  };
  const [tag] = parseAt('p B').nodes;
  delete tag.name;
  const next = Object.assign(Object.create(defaults), tag, {tagName: 'em'});
  doc.nodes.push(next);
  assert.equal(render(doc), 'A<em>B</em>');
  assert.equal(receivers.length, 1);
  assert.equal(receivers[0], next);
});

test('assignment to a reused invocation respects its inherited setter', () => {
  const {doc, input} = consumedText('A', {
    get name() {
      return this.tagName;
    },
    set name(value) {
      this.tagName = value === 'p' ? 'strong' : value;
    },
  });
  doc.nodes.push(Object.assign(input, parseAt('p B').nodes[0]));
  filter(doc);
  assert.equal(render(doc), 'A<strong>B</strong>');
  assert.equal(input.tagName, 'strong');
  assert.equal(Object.hasOwn(input, 'name'), false);
});

test('a missing optional block keeps a rebuilt filter mutable in place', () => {
  for (const explicit of [true, false]) {
    const {doc, input} = consumedText();
    const fields = {type: 'Filter', name: 'again', attrs: []};
    if (explicit) fields.block = undefined;
    doc.nodes.push(Object.assign(input, fields));
    filter(doc, {again: {type: 'text', filter: () => 'B'}});
    assert.equal(render(doc), 'AB');
    assert.equal(doc.nodes[1], input);
    input.val = 'C';
    assert.equal(render(doc), 'AC');
  }
});
