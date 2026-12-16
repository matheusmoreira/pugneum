'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const walk = require('pugneum-walker');
const render = require('pugneum-renderer');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const filter = require('pugneum-filterer');
const link = require('pugneum-linker');
const pg = require('../');

function generatedFragment(source) {
  const options = {filename: 'host.pg'};
  return filter(parse(lex(':gen', options), options), {
    gen: {type: 'pugneum', filter: () => source},
  });
}

test('renderer source names include the filename accepted at every attachment', () => {
  const registry = Symbol.for('pugneum.sourceRegistry');
  const block = (...nodes) => ({type: 'Block', nodes});
  const sources = {
    get [Symbol.for('pugneum.generatedSourceOrigins')]() {
      assert.fail('unused origin registry was read');
    },
  };
  assert.equal(
    render(block({type: 'Text', val: 'X', filename: 'unused.pg'}), {sources}),
    'X',
  );
  for (const shape of [
    'distinct',
    'alias',
    'memoized',
    'retained',
    'different second reading',
    'budget',
  ]) {
    const generated = generatedFragment('br bad');
    const filename = generated.nodes[0].filename;
    const text = {type: 'Text', val: 'X', line: 7, column: 9};
    const transparent = block(text),
      retained = block(transparent);
    retained[registry] = generated[registry];
    let reads = 0;
    const readings =
      shape === 'alias'
        ? [undefined, filename]
        : shape === 'distinct'
        ? [undefined]
        : shape === 'different second reading'
        ? [filename, 'other.pg']
        : [filename];
    Object.defineProperty(text, 'filename', {
      get() {
        assert.ok(reads < readings.length, 'accepted filename was read again');
        return readings[reads++];
      },
    });
    let ast;
    if (shape === 'distinct' || shape === 'alias') {
      ast = block(
        generated,
        text,
        shape === 'alias' ? text : {type: 'Text', val: 'X', filename},
      );
    } else {
      const later =
        shape === 'different second reading' ? block(block(text)) : transparent;
      const boundary = block(later);
      if (shape === 'retained')
        boundary[registry] = generatedFragment('br bad')[registry];
      ast = block(generated, retained, shape === 'retained' ? boundary : later);
    }
    if (shape === 'budget') {
      assert.throws(
        () =>
          render(ast, {
            sources: {[filename]: 'Physical'},
            compilationLimits: {astNodes: 18},
          }),
        {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          attempted: 19,
          filename,
          line: 7,
          column: 9,
          source: 'Physical',
          msg: /collecting AST source contexts/,
        },
      );
    } else {
      const authored = !['retained', 'different second reading'].includes(
        shape,
      );
      assert.throws(() => render(ast), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        filename: authored ? filename + ' [fragment 2]' : filename,
        source: 'br bad',
      });
    }
    assert.equal(reads, readings.length);
  }
});

test('mixed slots retain the diagnostic location of a generated caller block', () => {
  const options = {filename: 'host.pg'};
  for (const mixed of [false, true]) {
    const source =
      'mixin m\n  ' + (mixed ? 'block title\n  ' : '') + 'block\n+m\n  :echo';
    const doc = parse(lex(source, options), options);
    filter(doc, {echo: {type: 'pugneum', filter: () => '| X'}});
    const caller = doc.nodes.at(-1).block.nodes[0];
    const root = link.resolve(doc);
    assert.equal(render(root), 'X');
    assert.throws(() => render(root, {compilationLimits: {astNodes: 2}}), {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      resource: 'astNodes',
      attempted: 3,
      filename: caller.filename,
      line: 1,
      column: 1,
      source: '| X',
    });
  }
});

test('slot discovery charges the active shared declaration body and helper child', () => {
  for (const body of [true, false])
    for (const shared of [true, false])
      for (const retained of [true, false]) {
        const source = (word) =>
          body
            ? 'mixin relay\n  block\nmixin outer\n  +relay\n    block\n+outer\n  p ' +
              word
            : 'mixin helper\n  | ' +
              word +
              '\n  block\nmixin outer\n  +helper\n    | Y\n+outer';
        const first = generatedFragment(source('First'));
        const second = generatedFragment(source('Second'));
        const filename = first.nodes[0].filename;
        const a = first.nodes[0].nodes[0],
          b = second.nodes[0].nodes[0];
        if (shared) {
          if (body) b.block = a.block;
          else b.block.nodes[0] = a.block.nodes[0];
        }
        if (!retained) delete second[Symbol.for('pugneum.sourceRegistry')];
        const ast = {type: 'Block', nodes: [first, second]};
        assert.equal(
          render(ast),
          body
            ? '<p>First</p><p>Second</p>'
            : shared
            ? 'FirstYFirstY'
            : 'FirstYSecondY',
        );
        const limit = body ? (shared ? 79 : 81) : 66;
        const options = {
          compilationLimits: {astNodes: limit},
          ...(retained ? {} : {sources: {[filename]: 'Physical source'}}),
        };
        assert.throws(() => render(ast, options), {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          resource: 'astNodes',
          attempted: limit + 1,
          filename: retained ? filename + ' [fragment 2]' : filename,
          source: retained ? source('Second') : 'Physical source',
          line: 2,
          column: body ? 1 : 5,
          msg: /inspecting forwarded mixin slots/,
        });
      }
});

test('slot discovery preserves caller sources across transparent blocks and repeated yields', () => {
  for (const named of [false, true]) {
    const source = named
      ? 'mixin relay\n  block inner\nmixin outer\n  +relay\n    block inner\n      block inner\n+outer'
      : 'mixin relay\n  block\nmixin outer\n  +relay\n    block\n+outer';
    const ast = parse(lex(source));
    const first = generatedFragment('| First'),
      second = generatedFragment('| Second');
    const filename = first.nodes[0].filename;
    const text = first.nodes[0].nodes[0];
    const part = named
      ? {type: 'NamedBlock', mode: 'append', name: 'inner', nodes: [text]}
      : text;
    first.nodes[0].nodes[0] = second.nodes[0].nodes[0] = part;
    ast.nodes.at(-1).block = {type: 'Block', nodes: [first, second]};
    assert.equal(render(ast), 'FirstFirst');
    for (const limit of named ? [40, 45] : [36, 41]) {
      // The shared named contribution is memoized with its child. A directly
      // repeated Text has its own accepted coordinates at the second edge.
      const columns = named ? [3] : [3, 9];
      let reads = 0;
      Object.defineProperty(text, 'column', {
        configurable: true,
        get() {
          assert.ok(reads < columns.length);
          return columns[reads++];
        },
      });
      assert.throws(() => render(ast, {compilationLimits: {astNodes: limit}}), {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        attempted: limit + 1,
        filename: filename + ' [fragment 2]',
        source: '| Second',
        line: 1,
        column: columns.at(-1),
        msg: /inspecting forwarded mixin slots/,
      });
      assert.equal(reads, columns.length);
    }
  }
});

test('generated fragments participate in preflight display name allocation', () => {
  const options = {filename: 'host.pg'};
  const parsed = (text, filename) => parse(lex(text, {filename}), {filename});
  for (const collision of [true, false]) {
    const source = 'img(src=b)';
    const first = generatedFragment('p First');
    const second = filter(parsed(':gen\n:other', options.filename), {
      gen: {type: 'pugneum', filter: () => source},
      other: {type: 'pugneum', filter: () => 'p Other'},
    });
    const other = second.nodes.pop();
    const item = second.nodes[0];
    const key = item.filename;
    if (collision) item.nodes.unshift(parsed('p Fresh', other.filename));
    const original = Object.getOwnPropertyDescriptors(item);
    const probe = parsed(':probe', options.filename).nodes[0];
    second.nodes.unshift(probe);
    const doc = {type: 'Block', nodes: [first, second]};
    const filters = {probe: {type: 'text', filter: () => ''}};
    const frame = {filename: key + ' [fragment 2]', source, line: 1, column: 1};
    // Visit the generated Block during preflight and the image before and after filtering.
    const charges = collision ? [16, 25, 41, 67] : [16, 18, 30, 49];
    for (const astNodes of charges) {
      assert.throws(
        () => filter(doc, filters, {compilationLimits: {astNodes}}),
        {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          resource: 'astNodes',
          ...frame,
        },
        String(astNodes),
      );
      assert.equal(probe.type, 'Filter');
      assert.deepEqual(Object.getOwnPropertyDescriptors(item), original);
      assert.equal(item.nodes.at(-1).filename, key);
    }
    filter(doc, filters);
    const warnings = [];
    link.resolve(doc, {warnings});
    assert.equal(warnings.length, 1);
    const [{filename, source: actual, line, column}] = warnings;
    assert.deepEqual({filename, source: actual, line, column}, frame);
  }
});

test('preflight and traversal agree on the source of composed fragments', () => {
  const opts = {filename: 'host.pg'};
  for (const kind of ['attached', 'copy', 'independent']) {
    const source = 'img(src=x)';
    const first = generatedFragment('p Other');
    const key = first.nodes[0].filename;
    const independent = kind === 'independent';
    const second = independent
      ? {
          type: 'Block',
          nodes: [parse(lex(source, {filename: key}), {filename: key})],
        }
      : generatedFragment(source);
    const assembled = link.assemble({type: 'Block', nodes: [first, second]});
    const doc =
      kind === 'copy' ? walk(assembled, null, {clone: true}) : assembled;
    const slot = doc.nodes[1];
    const output = slot.nodes[0];
    const original = output.filename;
    const invocation = parse(lex(':probe', opts), opts).nodes[0];
    slot.nodes.unshift(invocation);
    const filters = {probe: {type: 'text', filter: () => ''}};
    const frame = {
      filename: independent ? key : key + ' [fragment 2]',
      source: independent ? '' : source,
      line: 1,
      column: 1,
    };
    for (const [astNodes, msg] of [
      // The same image is charged during both validations and traversal.
      [18, /validating AST nodes/],
      [19, /validating AST collection entries/],
      [30, /applying filters to AST nodes/],
      [49, /validating AST nodes/],
    ]) {
      assert.throws(
        () => filter(doc, filters, {compilationLimits: {astNodes}}),
        {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          resource: 'astNodes',
          msg,
          ...frame,
        },
        kind,
      );
      assert.equal(output.filename, original);
      assert.equal(slot.nodes[0], invocation);
      assert.equal(invocation.type, 'Filter');
    }
    filter(doc, filters);
    const warnings = [];
    link.resolve(doc, {warnings});
    assert.equal(warnings.length, 1);
    const [{code, filename, source: actual, line, column}] = warnings;
    assert.deepEqual(
      {code, filename, source: actual, line, column},
      {code: 'PUGNEUM:IMG_WITHOUT_ALT', ...frame},
    );
  }
});

test('preflight resource diagnostics use the current shared-node source context', () => {
  const sourceRegistry = Symbol.for('pugneum.sourceRegistry');
  function fragment(source) {
    const options = {filename: 'main.pg'};
    return filter(parse(lex(':emit', options), options), {
      emit: {type: 'pugneum', filter: () => source},
    });
  }
  for (const consume of [link.assemble, link.resolve, render])
    for (const shared of [false, true])
      for (const retained of [false, true]) {
        const first = fragment('| First');
        const second = fragment('| Second');
        const key = first.nodes[0].filename;
        if (shared) second.nodes[0].nodes[0] = first.nodes[0].nodes[0];
        if (!retained) delete second[sourceRegistry];
        const options = {
          compilationLimits: {astNodes: 12},
          ...(retained ? {} : {sources: {[key]: '| Physical'}}),
        };
        assert.throws(
          () => consume({type: 'Block', nodes: [first, second]}, options),
          {
            code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
            resource: 'astNodes',
            attempted: 13,
            filename: retained ? key + ' [fragment 2]' : key,
            line: 1,
            column: 3,
            source: retained ? '| Second' : '| Physical',
            message: /validating AST nodes/,
          },
        );
      }
});

test('shared attributes report the active tag source and their own coordinates', () => {
  for (const insideMixin of [false, true]) {
    for (const attribute of ['title', 'class']) {
      for (const reversed of [false, true]) {
        function fragment(label) {
          const options = {filename: 'part.pg'};
          const paragraph = `p(\n  ${attribute}="#{missing}"\n) ${label}`;
          const source = insideMixin
            ? 'mixin show()\n  ' + paragraph.replace(/\n/g, '\n  ') + '\n+show'
            : paragraph;
          const ast = filter(parse(lex(':emit', options), options), {
            emit: {type: 'pugneum', filter: () => source},
          });
          let tag;
          walk(ast, (node) => {
            if (node.type === 'Tag' && node.name === 'p') tag = node;
          });
          return {ast, tag, source};
        }
        const first = fragment('First');
        const second = fragment('Second');
        const shared = first.tag.attrs[0];
        second.tag.attrs[0] = shared;
        const ordered = reversed ? [second, first] : [first, second];
        assert.notEqual(shared.line, first.tag.line);
        assert.throws(
          () => render({type: 'Block', nodes: ordered.map(({ast}) => ast)}),
          (failure) => {
            assert.equal(
              failure.code,
              insideMixin
                ? 'PUGNEUM:UNDEFINED_VARIABLE'
                : 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
            );
            assert.equal(failure.filename, shared.filename);
            assert.equal(failure.source, ordered[0].source);
            assert.equal(failure.line, shared.line);
            assert.equal(failure.column, shared.column);
            return true;
          },
        );
        assert.equal(first.tag.attrs[0], shared);
        assert.equal(second.tag.attrs[0], shared);
      }
    }
  }
});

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

test('linker source-collection failures reserve every accepted authored name', () => {
  for (const consume of [link.assemble, link.resolve])
    for (const physicalFirst of [false, true])
      for (const suffix of [false, true]) {
        const generated = generatedFragment('p generated');
        const key = generated.nodes[0].filename;
        const physicalName = key + (suffix ? ' [fragment 2]' : '');
        const options = {filename: physicalName};
        const physical = parse(lex('p physical', options), options);
        const fragments = suffix
          ? [generatedFragment('p first'), generated]
          : [generated];
        const ast = {
          type: 'Block',
          nodes: physicalFirst
            ? [physical, ...fragments]
            : [...fragments, physical],
        };
        const context = require('pugneum-error').createCompilationContext();
        walk.validate(ast, {compilationContext: context});
        // The generated text follows the root, two fragment blocks, the tag
        // and its body. A physical subtree costs four more nodes when first visited.
        const limit =
          context.snapshot().used.astNodes + 5 + (physicalFirst ? 0 : 4);
        assert.throws(
          () =>
            consume(ast, {
              sources: {[physicalName]: 'p physical'},
              compilationLimits: {astNodes: limit},
            }),
          {
            code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
            msg: /collecting AST source contexts/,
            attempted: limit + 1,
            filename: key + (suffix ? ' [fragment 3]' : ' [fragment 2]'),
            line: 1,
            column: 3,
            source: 'p generated',
          },
        );
      }
});

test('linker validation and source collection charge the accepted attachment coordinates', () => {
  for (const consume of [link.assemble, link.resolve])
    for (const limit of [12, 16])
      for (const share of [false, true])
        for (const authored of [false, true]) {
          const first = generatedFragment('| First');
          const second = generatedFragment('\n| Second');
          const key = first.nodes[0].filename;
          const a = first.nodes[0].nodes[0],
            b = second.nodes[0].nodes[0];
          if (share) second.nodes[0].nodes[0] = a;
          const reads = {};
          for (const [field, values] of [
            ['filename', authored ? ['first.pg', 'second.pg'] : [key, key]],
            ['line', [2, 4]],
            ['column', [3, 9]],
          ]) {
            if (share) {
              reads[field] = 0;
              Object.defineProperty(a, field, {
                get() {
                  assert.ok(reads[field] < values.length);
                  return values[reads[field]++];
                },
              });
            } else {
              a[field] = values[0];
              b[field] = values[1];
            }
          }
          assert.throws(
            () =>
              consume(
                {type: 'Block', nodes: [first, second]},
                {
                  compilationLimits: {astNodes: limit},
                  sources: {'first.pg': 'FIRST', 'second.pg': 'SECOND'},
                },
              ),
            {
              code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
              msg:
                limit === 12
                  ? /validating AST nodes/
                  : /collecting AST source contexts/,
              attempted: limit + 1,
              filename: authored ? 'second.pg' : key + ' [fragment 2]',
              line: 4,
              column: 9,
              source: authored ? 'SECOND' : '\n| Second',
            },
          );
          if (share) assert.deepEqual(reads, {filename: 2, line: 2, column: 2});
        }
});

test('linker reuses the accepted child readings of a memoized physical subtree', () => {
  for (const consume of [link.assemble, link.resolve])
    for (const deeper of [false, true]) {
      const first = generatedFragment('| First'),
        second = generatedFragment('\n| Second');
      const leaf = first.nodes[0].nodes[0];
      const key = leaf.filename;
      const wrapper = {type: 'Block', nodes: [leaf]};
      const readings = deeper ? [3, 9] : [3];
      let reads = 0;
      Object.defineProperty(leaf, 'column', {
        get() {
          assert.ok(reads < readings.length);
          return readings[reads++];
        },
      });
      first.nodes[0].nodes = [wrapper];
      second.nodes[0].nodes = [
        deeper ? {type: 'Block', nodes: [wrapper]} : wrapper,
      ];
      const nodes = [first, second];
      if (deeper) {
        const third = generatedFragment('\n\n| Third');
        third.nodes[0].nodes = [wrapper];
        nodes.push(third);
      }
      const limit = deeper ? 29 : 19;
      assert.throws(
        () =>
          consume(
            {type: 'Block', nodes},
            {compilationLimits: {astNodes: limit}},
          ),
        {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          msg: /collecting AST source contexts/,
          attempted: limit + 1,
          filename: key + (deeper ? ' [fragment 3]' : ' [fragment 2]'),
          column: readings.at(-1),
          source: deeper ? '\n\n| Third' : '\n| Second',
        },
      );
      assert.equal(reads, readings.length);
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

test('runtime diagnostics use the accepted coordinates of each attachment and replay', () => {
  const sources = {'one.pg': 'ONE', 'two.pg': 'TWO'};
  function coordinates(record) {
    const reads = {};
    for (const [field, values] of Object.entries({
      filename: ['one.pg', 'two.pg'],
      line: [2, 5],
      column: [3, 7],
    })) {
      reads[field] = 0;
      Object.defineProperty(record, field, {
        get() {
          assert.ok(
            reads[field] < values.length,
            'unexpected runtime read of ' + field,
          );
          return values[reads[field]++];
        },
      });
    }
    return reads;
  }
  const at = [
    {filename: 'one.pg', line: 2, column: 3, source: 'ONE'},
    {filename: 'two.pg', line: 5, column: 7, source: 'TWO'},
  ];
  const block = (...nodes) => ({type: 'Block', nodes});
  for (const shape of ['siblings', 'memoized block', 'mixin replay']) {
    for (const budget of [0, 1, 2, 3]) {
      const text = {type: 'Text', val: 'X'};
      const reads = coordinates(text);
      const body = block(text);
      const call = {type: 'Mixin', call: true, name: 'm', args: []};
      const ast =
        shape === 'siblings'
          ? block(text, text)
          : shape === 'memoized block'
          ? block(body, block(body), body)
          : block(text, {...call, call: false, block: body}, call, call);
      const length = shape === 'siblings' ? 2 : 3;
      const run = () =>
        render(ast, {sources, compilationLimits: {outputBytes: budget}});
      if (budget < length)
        assert.throws(run, {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          ...at[budget === 0 ? 0 : 1],
        });
      else assert.equal(run(), 'X'.repeat(length));
      assert.deepEqual(reads, {filename: 2, line: 2, column: 2});
    }
  }

  for (const name of ['class', 'title']) {
    const shared = {
      type: 'Tag',
      name,
      block: block(),
      attrs: [],
      val: '#{missing}',
    };
    const reads = coordinates(shared);
    const ast = block(shared, {
      type: 'Tag',
      name: 'p',
      block: block(),
      attrs: [shared],
    });
    assert.throws(() => render(ast, {sources}), {
      code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
      ...at[1],
    });
    assert.deepEqual(reads, {filename: 2, line: 2, column: 2});
  }
});

test('memoized syntax validates fresh coordinate readings before rendering', () => {
  for (const [field, readings] of [
    ['filename', ['one.pg', 42]],
    ['line', [1, 'wrong']],
    ['column', [1, -1]],
  ]) {
    let reads = 0;
    const shared = {
      type: 'Text',
      val: 'X',
      get [field]() {
        assert.ok(reads < readings.length);
        return readings[reads++];
      },
    };
    const ast = {type: 'Block', nodes: [shared, shared]};
    assert.throws(
      () => render(ast),
      (error) => {
        assert.equal(error.code, 'PUGNEUM:INVALID_AST');
        assert.ok(error.message.includes('$.nodes[1].' + field));
        return true;
      },
    );
    assert.equal(reads, 2);
  }
});

test('one record can describe an attribute and a disappearing mixin in different sources', () => {
  const declarationSource = 'mixin title\n  p First';
  for (const reversed of [false, true]) {
    for (const value of ['plain', '#{missing}']) {
      const tagSource = 'p(title="' + value + '") Second';
      const first = generatedFragment(declarationSource);
      const second = generatedFragment(tagSource);
      const declaration = first.nodes[0].nodes[0];
      const tag = second.nodes[0].nodes[0];
      declaration.val = tag.attrs[0].val;
      tag.application = tag.attrs[0] = Object.freeze(declaration);
      const root = {
        type: 'Block',
        nodes: reversed ? [second, first] : [first, second],
      };
      const filename = declaration.filename;
      // Assembly runs a single-owner walk before any declaration disappears.
      for (const stage of [link.assemble, link]) {
        assert.throws(() => stage(root), {code: 'INVALID_AST', kind: 'alias'});
      }
      const warnings = [];
      const options = {filename: 'host.pg', warnings};
      if (value === 'plain') {
        const owned = link.resolve(root, options);
        const projected = owned.nodes[reversed ? 0 : 1].nodes[0].nodes[0];
        assert.equal(projected.application, projected.attrs[0]);
        assert.equal(
          filter.sources(owned)[projected.attrs[0].filename],
          tagSource,
        );
        assert.deepEqual(
          warnings.map((w) => [w.code, w.source]),
          [['PUGNEUM:UNUSED_MIXIN', declarationSource]],
        );
      } else {
        assert.throws(() => link.resolve(root, options), {
          code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
          source: tagSource,
          filename: reversed ? filename : filename + ' [fragment 2]',
        });
      }
      assert.equal(declaration.filename, filename);
    }
  }
});

test('copied declarations find only a live matching publisher after assembly', () => {
  const source = 'mixin local\n  p Local';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const prior of ['none', 'render', 'clone'])
    for (const state of [
      'live',
      'missing',
      'independent',
      'edited',
      'origin',
    ]) {
      const provider = generatedFragment(source);
      const declaration = provider.nodes[0].nodes.pop();
      if (prior === 'render') render(provider);
      if (prior === 'clone') walk(provider, null, {clone: true});
      const detached = link.assemble({type: 'Block', nodes: [declaration]});
      assert.equal(filter.sources(detached), undefined);
      const [copy] = detached.nodes;
      const registry = filter.sources(copy);
      assert.notEqual(registry, filter.sources(provider));
      if (state === 'edited') registry[copy.filename] = 'p Edited';
      if (state === 'origin') registry[origins][copy.filename] = 'other.pg';
      if (state === 'independent') {
        const other = generatedFragment(source);
        other.nodes[0].nodes.pop();
        detached.nodes.unshift(other);
      } else if (state !== 'missing') detached.nodes.unshift(provider);

      const options = {filename: copy.filename};
      copy.block = parse(lex(':probe', options), options);
      const seen = [];
      filter(detached, {
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push(invocation.source);
            return '';
          },
        },
      });
      const live = state === 'live';
      assert.deepEqual(seen, [live ? source : ''], prior + ' ' + state);
      for (const consume of [render, link.resolve]) {
        const warnings = [];
        consume(detached, {filename: 'host.pg', warnings});
        assert.deepEqual(
          warnings.map((w) => [w.code, w.source]),
          live ? [['PUGNEUM:UNUSED_MIXIN', source]] : [],
        );
      }
      assert.equal(filter.sources(provider)[copy.filename], source);
      assert.equal(filter.sources(provider)[origins][copy.filename], 'host.pg');
    }
});

test('detached declaration registries keep lazy readers through each linker copy', () => {
  const source = 'mixin local\n  p Local';
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const stage of [link.assemble, link, link.resolve]) {
    const provider = generatedFragment(source);
    const declaration = provider.nodes[0].nodes.pop();
    const registry = filter.sources(provider);
    const table = registry[origins];
    declaration.data = Object.freeze({registry, table});
    const reads = [];
    for (const [map, value] of [
      [registry, source],
      [table, 'host.pg'],
    ]) {
      Object.defineProperty(map, declaration.filename, {
        get() {
          assert.ok(this === map);
          reads.push(value);
          return value;
        },
      });
      Object.defineProperty(map, 'unused', {
        get() {
          assert.fail('read unrelated source');
        },
      });
    }
    const host = parse(lex('mixin outer\n  //- hidden\n    p Old\n+outer'));
    host.nodes[0].block.nodes[0].block.nodes = [declaration];
    const result = stage(host);
    const body = stage === link.assemble ? result.nodes[0].block : result;
    const [copy] = body.nodes[0].block.nodes;
    assert.deepEqual(reads, []);
    assert.equal(copy.data.registry, filter.sources(copy));
    assert.notEqual(copy.data.registry, registry);
    assert.equal(copy.data.table, copy.data.registry[origins]);
    assert.notEqual(copy.data.table, table);
    assert.equal(copy.data.registry[copy.filename], source);
    assert.equal(copy.data.table[copy.filename], 'host.pg');
    assert.deepEqual(reads, [source, 'host.pg']);
    const warnings = [];
    link.resolve(
      {type: 'Block', nodes: [provider, copy]},
      {filename: 'host.pg', warnings},
    );
    assert.deepEqual(
      warnings.map((w) => w.source),
      [source],
    );
  }
});

test('a mixin body and a surviving attribute keep their own source locations', () => {
  const body = 'mixin title\n  | left';
  const source = 'p(title="#{missing}") Second';
  for (const reversed of [false, true]) {
    for (const role of ['Block', 'Text', 'Attribute']) {
      const first = generatedFragment(
        role === 'Attribute' ? 'mixin title\n  p(title="plain") left' : body,
      );
      const second = generatedFragment(source);
      const declaration = first.nodes[0].nodes[0];
      const text = declaration.block.nodes[0];
      const shared =
        role === 'Attribute'
          ? text.attrs[0]
          : role === 'Block'
          ? declaration.block
          : text;
      const tag = second.nodes[0].nodes[0];
      Object.assign(shared, tag.attrs[0]);
      tag.application = tag.attrs[0] = shared;
      const root = {
        type: 'Block',
        nodes: reversed ? [second, first] : [first, second],
      };
      assert.throws(() => link.resolve(root), {
        code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
        source,
      });
      shared.val = 'plain';
      Object.freeze(shared);
      const out = link.resolve(root);
      const result = out.nodes[reversed ? 0 : 1].nodes[0].nodes[0];
      assert.equal(result.attrs[0], result.application);
      assert.equal(filter.sources(out)[result.attrs[0].filename], source);
      assert.equal(render(out), '<p title="plain">Second</p>');
    }
  }
});

test('source projection preserves usage of one declaration at repeated positions', () => {
  const source = 'mixin x\n  p(title="A") value\n+x';
  for (const distinct of [false, true])
    for (const reversed of [false, true]) {
      const first = generatedFragment(source);
      const second = generatedFragment('p(title="A") outside');
      const body = first.nodes[0];
      const declaration = body.nodes[0];
      const again = distinct
        ? parse(lex(source, {filename: declaration.filename}), {
            filename: declaration.filename,
          }).nodes[0]
        : declaration;
      body.nodes.unshift(again);
      second.nodes[0].nodes[0].attrs[0] = declaration.block.nodes[0].attrs[0];
      const root = {
        type: 'Block',
        nodes: reversed ? [second, first] : [first, second],
      };
      for (const stage of [render, link.resolve]) {
        const warnings = [];
        stage(root, {filename: 'host.pg', warnings});
        assert.deepEqual(
          warnings.map((w) => [w.code, w.source]),
          distinct ? [['PUGNEUM:UNUSED_MIXIN', source]] : [],
        );
      }
    }
});

test('called mixins retain both the local attribute alias and its source', () => {
  const left = 'mixin x\n  p(title="text") First\n+x';
  const right = 'p(title="text") Second';
  for (const reversed of [false, true]) {
    const first = generatedFragment(left);
    const second = generatedFragment(right);
    const local = first.nodes[0].nodes[0].block.nodes[0];
    const outside = second.nodes[0].nodes[0];
    const shared = Object.freeze(local.attrs[0]);
    for (const tag of [local, outside]) {
      tag.application = tag.attrs[0] = shared;
      Object.freeze(tag.attrs);
    }
    const out = link.resolve({
      type: 'Block',
      nodes: reversed ? [second, first] : [first, second],
    });
    const expected = reversed ? [right, left] : [left, right];
    assert.deepEqual(
      out.nodes.map((block) => {
        const tag = block.nodes[0].nodes[0];
        assert.equal(tag.attrs[0], tag.application);
        return filter.sources(out)[tag.attrs[0].filename];
      }),
      expected,
    );
  }
});

test('source projection follows a shared tag through each materialized subtree', () => {
  for (const reversed of [false, true])
    for (const shareBlock of [false, true])
      for (const carriers of [true, false]) {
        const left = 'mixin x\n  p(title="A") hi\n+x',
          right = 'mixin y\n  p(title="A") hi\n+y';
        const first = generatedFragment(left),
          second = generatedFragment(right);
        const x = first.nodes[0].nodes[0],
          y = second.nodes[0].nodes[0],
          tag = x.block.nodes[0];
        tag.application = tag.attrs[0];
        if (carriers) tag.block.nodes.push(generatedFragment('b Inner'));
        if (shareBlock) y.block = x.block;
        else y.block.nodes[0] = tag;
        const out = link.resolve({
          type: 'Block',
          nodes: reversed ? [second, first] : [first, second],
        });
        const map = filter.sources(out);
        for (const [i, source] of (reversed
          ? [right, left]
          : [left, right]
        ).entries()) {
          const t = out.nodes[i].nodes[0].nodes[0];
          assert.equal(t.application, t.attrs[0]);
          for (const node of [t, t.attrs[0], t.block, t.block.nodes[0]])
            assert.equal(map[node.filename], source);
          if (carriers)
            assert.equal(map[t.block.nodes[1].nodes[0].filename], 'b Inner');
        }
      }
  const first = generatedFragment('mixin x(v)\n  p(title="#{v}") T\n+x(hi)');
  const source = 'div\n  p(title="#{v}") T';
  const second = generatedFragment(source);
  const local = first.nodes[0].nodes[0].block.nodes[0];
  second.nodes[0].nodes[0].block.nodes[0] = local;
  for (const stage of [link.resolve, render])
    assert.throws(() => stage({type: 'Block', nodes: [first, second]}), {
      code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
      source,
    });
});

test('a shared body selects nested sources in the active declaration', () => {
  for (const body of [
    'block a\n    br bad',
    'block a\n    block b\n      br bad',
    'block a\n  given a\n    br bad',
  ]) {
    for (const shared of ['none', 'body', 'children']) {
      for (const reversed of [false, true]) {
        for (const called of ['x', 'y']) {
          const call =
            '\n+' +
            called +
            (body.includes('given') ? '\n  block a\n    | ok' : '');
          const source = (name) =>
            'mixin ' + name + '\n  ' + body + (called === name ? call : '');
          const x = generatedFragment(source('x'));
          const y = generatedFragment(source('y'));
          const first = x.nodes[0].nodes[0],
            second = y.nodes[0].nodes[0];
          if (shared === 'body') second.block = first.block;
          if (shared === 'children')
            second.block.nodes = first.block.nodes.slice();
          const root = {type: 'Block', nodes: reversed ? [y, x] : [x, y]};
          for (const stage of [render, (doc) => render(link.resolve(doc))])
            assert.throws(() => stage(root), {
              code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
              source: source(called),
            });
        }
      }
    }
  }
});

test('source projection keeps each independently selected slot contribution', () => {
  for (const mode of ['replace', 'prepend', 'append', 'unnamed']) {
    const source =
      'mixin x\n  block a\n  block\n+x\n  block a\n    p first\n' +
      (mode === 'unnamed' ? '  p second' : '  block a\n    p second');
    for (const bad of [false, true]) {
      const doc = parse(lex(source));
      const left = 'p(title="' + (bad ? '#{bad}' : 'ok') + '") First',
        right = left.replace('First', 'Second');
      const first = generatedFragment(left),
        second = generatedFragment(right);
      const a = first.nodes[0].nodes[0],
        b = second.nodes[0].nodes[0];
      a.application = b.application = b.attrs[0] = Object.freeze(a.attrs[0]);
      const caller = doc.nodes[1].block.nodes;
      caller[0].nodes = [first];
      if (mode === 'unnamed') caller[1] = second;
      else {
        caller[1].mode = mode;
        caller[1].nodes = [second];
      }
      const order =
        mode === 'replace'
          ? [right]
          : mode === 'prepend'
          ? [right, left]
          : [left, right];
      if (bad) {
        for (const stage of [link.resolve, render])
          assert.throws(() => stage(doc), {
            code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
            source: order[0],
          });
      } else {
        const out = link.resolve(doc),
          map = filter.sources(out),
          sources = [];
        walk(out, (node) => {
          if (node.type !== 'Tag') return;
          assert.equal(node.attrs[0], node.application);
          sources.push(map[node.attrs[0].filename]);
        });
        assert.deepEqual(sources, order);
      }
    }
  }
});

test('unmodified slot defaults keep their source whenever they execute', () => {
  for (const route of ['direct', 'forwarded', 'comment', 'note']) {
    for (const mode of ['default', 'append', 'replace']) {
      const doc = parse(
        lex(
          'mixin inner\n  block\nmixin x\n  block a\n  block b\n+x\n  block a\n    p New' +
            (mode === 'default'
              ? ''
              : '\n  ' +
                (mode === 'replace' ? 'block' : mode) +
                ' b\n    p Supplied'),
        ),
      );
      const body = doc.nodes[1].block;
      const [a, b] = body.nodes;
      const left = generatedFragment('p(title="#{missing}") A');
      const source = 'p(title="#{missing}") B';
      const right = generatedFragment(source);
      const attr = Object.freeze(left.nodes[0].nodes[0].attrs[0]);
      right.nodes[0].nodes[0].attrs[0] = attr;
      a.nodes = [left];
      b.nodes = [right];
      if (route === 'note') {
        const [ref, notes] = parse(lex('p ^[n]\nfootnotes\n  n Hi')).nodes;
        notes.definitions[0].block.nodes = [b];
        body.nodes.splice(1, 1, ref, notes);
      } else if (route !== 'direct') {
        const wrapper = parse(
          lex((route === 'forwarded' ? '+inner' : '//') + '\n  p Body'),
        ).nodes[0];
        wrapper.block.nodes = [b];
        body.nodes[1] = wrapper;
      }

      if (mode === 'replace')
        assert.match(render(link.resolve(doc)), /Supplied/);
      else {
        const expected = {code: 'PUGNEUM:UNDEFINED_VARIABLE', source};
        if (route !== 'note') assert.throws(() => render(doc), expected);
        assert.throws(() => link.resolve(doc), expected);
      }
      assert.equal(right.nodes[0].nodes[0].attrs[0], attr);
    }
  }
});

test('nested defaults use the source of the enclosing selection', () => {
  for (const replace of ['left', 'right'])
    for (const append of [false, true])
      for (const wrapper of ['block nested', '+inner', 'given ' + replace])
        for (const shared of [true, false]) {
          const other = replace === 'left' ? 'right' : 'left';
          const doc = parse(
            lex(
              'mixin inner\n  block\nmixin local\n  block left\n  block right\n+local\n  block ' +
                replace +
                '\n    | supplied' +
                (append ? '\n  append ' + other + '\n    | post' : ''),
            ),
          );
          const source = (name) =>
            'mixin container\n  block shared\n    ' +
            wrapper +
            '\n      p(title="#{missing}") ' +
            name;
          const [left, right] = doc.nodes[1].block.nodes;
          const a = generatedFragment(source('A'));
          const b = generatedFragment(source('B'));
          for (const part of [a, b])
            part.nodes[0].nodes = part.nodes[0].nodes[0].block.nodes;
          if (shared) b.nodes[0].nodes[0] = a.nodes[0].nodes[0];
          left.nodes = [a];
          right.nodes = [b];
          const expected = {
            code: 'PUGNEUM:UNDEFINED_VARIABLE',
            source: source(replace === 'left' ? 'B' : 'A'),
          };
          assert.throws(() => render(doc), expected);
          assert.throws(() => link.resolve(doc), expected);
        }
});

function slotOccurrences(body, {shared = true, reverse = false} = {}) {
  const sources = ['A', 'B'].map(
    (label) => 'mixin source\n  block shared\n    ' + body + '\n//- ' + label,
  );
  const parts = sources.map(generatedFragment);
  for (const part of parts) {
    const [mixin] = part.nodes[0].nodes;
    part.nodes[0].nodes = mixin.block.nodes;
  }
  if (shared) parts[1].nodes[0].nodes[0] = parts[0].nodes[0].nodes[0];
  if (reverse) {
    parts.reverse();
    sources.reverse();
  }
  return {parts, sources};
}

function assertSlotSources(doc, expected) {
  const root = link.resolve(doc);
  assert.equal(render(root), render(doc));
  const sources = filter.sources(root);
  const actual = [];
  walk(root, (node) => {
    if (node.type !== 'Tag') return;
    const source = sources[node.filename];
    actual.push(source);
    for (const record of [...node.attrs, node.block, ...node.block.nodes])
      assert.equal(sources[record.filename], source);
  });
  assert.deepEqual(actual, expected);
}

test('the first incoming slot reports its own error before and after resolution', () => {
  for (const reverse of [false, true])
    for (const shared of [true, false])
      for (const [body, code] of [
        ['p(title="#{missing}") body', 'PUGNEUM:UNDEFINED_VARIABLE'],
        ['br bad', 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT'],
      ]) {
        const doc = parse(
          lex(
            'mixin local\n  block shared\n+local\n  append shared\n    | extra',
          ),
        );
        const {parts, sources} = slotOccurrences(body, {shared, reverse});
        doc.nodes[0].block.nodes = parts;
        const expected = {code, source: sources[0]};
        assert.throws(() => render(doc), expected);
        assert.throws(() => render(link.resolve(doc)), expected);
      }
});

test('each selected default keeps its incoming source and existing ownership', () => {
  for (const [prefix, aliased] of [
    ['', true],
    ['block nested\n      ', true],
    ['+relay\n      ', false],
  ])
    for (const mode of ['append', 'prepend', 'replace', 'none']) {
      const doc = parse(
        lex(
          'mixin relay\n  block\nmixin local\n  block shared\n+local' +
            (mode === 'none'
              ? ''
              : '\n  ' +
                (mode === 'replace' ? 'block' : mode) +
                ' shared\n    | extra'),
        ),
      );
      const {parts, sources} = slotOccurrences(prefix + 'p(title="ok") body');
      doc.nodes[1].block.nodes = parts;
      if (mode === 'none' && aliased) {
        assert.throws(() => link.resolve(doc), {
          code: 'INVALID_AST',
          kind: 'alias',
        });
      } else assertSlotSources(doc, mode === 'replace' ? [] : sources);
    }
});

test('each repeated caller contribution keeps its source through selection', () => {
  for (const mode of ['append', 'prepend', 'replace'])
    for (const sharedWrapper of [false, true]) {
      const doc = parse(
        lex(
          'mixin local\n  block shared\n  block shared\n+local\n  block shared',
        ),
      );
      const {parts, sources} = slotOccurrences('p(title="ok") body');
      const [first, second] = parts;
      first.nodes[0].nodes[0].mode = mode;
      if (sharedWrapper) second.nodes[0] = first.nodes[0];
      doc.nodes[1].block.nodes = parts;
      const selected =
        mode === 'replace'
          ? sources.slice(1)
          : mode === 'prepend'
          ? sources.reverse()
          : sources;
      assertSlotSources(doc, [...selected, ...selected]);
    }
});

test('skipping a given block leaves an active occurrence of its body intact', () => {
  for (const name of ['first', 'last']) {
    const doc = parse(
      lex(
        'mixin local\n  given first\n    p Live\n  given last\n    p Unused\n+local\n  block ' +
          name,
      ),
    );
    const [first, last] = doc.nodes[0].block.nodes;
    last.block = first.block;
    assert.equal(render(doc), '<p>Live</p>');
    assert.equal(render(link.resolve(doc)), '<p>Live</p>');
  }
});

test('mixed unnamed caller wrappers keep the incoming source on repeated yields', () => {
  const doc = parse(
    lex(
      'mixin relay\n  block\nmixin local\n  block shared\n  block\n  block\n+local\n  block shared',
    ),
  );
  const {parts, sources} = slotOccurrences('+relay\n      p(title="ok") body');
  const [first, second] = parts;
  first.nodes[0].nodes = first.nodes[0].nodes[0].nodes;
  second.nodes[0] = first.nodes[0];
  doc.nodes[2].block.nodes.push(...parts);
  assertSlotSources(doc, [...sources, ...sources]);
});

test('retained comment content follows the selected slot even when unbuffered', () => {
  for (const comment of ['//', '//-']) {
    const doc = parse(
      lex('mixin local\n  block shared\n+local\n  append shared\n    | extra'),
    );
    const {parts, sources} = slotOccurrences(
      comment + ' comment\n      content',
    );
    doc.nodes[0].block.nodes = parts;
    const root = link.resolve(doc);
    assert.equal(render(root), render(doc));
    const map = filter.sources(root);
    const actual = [];
    walk(root, (node) => {
      if (node.type !== 'BlockComment') return;
      actual.push(map[node.filename]);
      assert.equal(map[node.block.filename], actual.at(-1));
      assert.equal(map[node.block.nodes[0].filename], actual.at(-1));
    });
    assert.deepEqual(actual, sources);
  }
});

test('each call owns the given body retained by a comment after filtering', () => {
  for (const buffer of [true, false])
    for (const supplied of [false, true])
      for (const calls of [1, 2]) {
        const source =
          'mixin box\n  p Hello' +
          ('\n+box' + (supplied ? '\n  block slot' : '')).repeat(calls);
        const doc = parse(lex(source));
        doc.nodes[0].block.nodes.unshift({
          type: 'BlockComment',
          val: '',
          buffer,
          block: parse(lex('given slot\n  :content'), {
            mixinContext: ['def'],
          }),
        });
        filter(doc, {content: {type: 'pugneum', filter: () => 'i hidden'}});
        const comment = buffer
          ? '<!--' + (supplied ? '<i>hidden</i>' : '') + '-->'
          : '';
        const expected = (comment + '<p>Hello</p>').repeat(calls);
        walk.validate(doc, {allowAliases: false});
        assert.equal(render(doc), expected);
        for (const stage of [link, link.resolve]) {
          const result = stage(doc);
          walk.validate(result, {allowAliases: false});
          assert.equal(render(result), expected);
          if (buffer) continue;
          const bodies = new Set();
          walk(result, (node) => {
            if (node.type === 'Given') bodies.add(node.block);
          });
          assert.equal(bodies.size, calls);
        }
      }
});

test('retained declarations and calls keep local metadata and the selected source', () => {
  const doc = parse(
    lex('mixin local\n  block shared\n+local\n  append shared\n    | extra'),
  );
  const {parts, sources} = slotOccurrences(
    'mixin nested\n      i(title="Note") hidden\n    +missing\n      b hidden',
  );
  const slot = parts[0].nodes[0].nodes[0];
  const [declaration, call] = slot.nodes;
  delete declaration[Symbol.for('pugneum.sourceRegistry')];
  const attr = Object.freeze(declaration.block.nodes[0].attrs[0]);
  slot.nodes = [
    {
      type: 'BlockComment',
      buffer: false,
      val: '',
      block: {type: 'Block', nodes: [declaration, call]},
      data: Object.freeze({body: declaration.block, attr, content: call.block}),
    },
  ];
  doc.nodes[0].block.nodes = parts;
  const result = link.resolve(doc);
  assert.equal(render(result), render(doc));
  const map = filter.sources(result);
  const actual = [];
  walk(result, (node) => {
    if (node.type !== 'BlockComment') return;
    const [nested, missing] = node.block.nodes;
    assert.equal(nested.block, node.data.body);
    assert.equal(nested.block.nodes[0].attrs[0], node.data.attr);
    assert.equal(missing.block, node.data.content);
    assert.ok(Object.isFrozen(node.data));
    assert.notEqual(node.data.attr, attr);
    const source = map[nested.filename];
    for (const record of [nested.block, node.data.attr, missing, missing.block])
      assert.equal(map[record.filename], source);
    actual.push(source);
  });
  assert.deepEqual(actual, sources);
});

test('replacing a slot preserves its default at a retained occurrence', () => {
  for (const shared of [false, true])
    for (const first of [true, false]) {
      const doc = parse(
        lex(
          'mixin x\n  given g\n    block s\n      p Keep\n+x\n  block g\n  block s\n    p New',
        ),
      );
      const body = doc.nodes[0].block.nodes[0].block;
      const slot = body.nodes[0];
      slot.nodes[0].data = Object.freeze({label: 'application'});
      const retained = shared ? slot : walk(slot, null, {clone: true});
      const comment = {
        type: 'BlockComment',
        buffer: false,
        val: '',
        block: {type: 'Block', nodes: [retained]},
        data: retained.nodes[0].data,
      };
      body.nodes.splice(first ? 0 : 1, 0, comment);
      const result = link.resolve(doc);
      assert.equal(render(doc), '<p>New</p>');
      assert.equal(render(result), render(doc));
      const hidden = result.nodes.find((node) => node.type === 'BlockComment');
      const [copy] = hidden.block.nodes;
      assert.deepEqual(copy, retained);
      assert.equal(copy.nodes[0].data, hidden.data);
      assert.notEqual(hidden.data, comment.data);
      assert.equal(slot.nodes[0].block.nodes[0].val, 'Keep');
    }
});

test('retained metadata can reach the same given through its active child list', () => {
  for (const first of [false, true])
    for (const via of ['map', 'prototype', 'structural']) {
      const doc = parse(
        lex(
          'mixin box\n  block wrap\n    given slot\n      p Keep\n+box\n  block slot\n+box\n  block slot',
        ),
      );
      const body = doc.nodes[0].block;
      const wrapper = body.nodes[0];
      const [given] = wrapper.nodes;
      const data = Object.freeze({
        list:
          via === 'prototype'
            ? Object.create(wrapper.nodes)
            : new Map([['items', wrapper.nodes]]),
        given,
        body: given.block,
        get unused() {
          assert.fail('read unused metadata');
        },
      });
      body.nodes.splice(first ? 0 : 1, 0, {
        type: 'BlockComment',
        buffer: false,
        val: '',
        block: {
          type: 'Block',
          nodes: via === 'structural' ? wrapper.nodes : [],
        },
        data,
      });
      const result = link.resolve(doc);
      assert.equal(render(result), '<p>Keep</p><p>Keep</p>');
      const bodies = new Set();
      for (const node of result.nodes) {
        if (node.type !== 'BlockComment') continue;
        const retained = node.data;
        const items =
          via === 'prototype'
            ? Object.getPrototypeOf(retained.list)
            : retained.list.get('items');
        assert.equal(items[0], retained.given);
        assert.equal(retained.given.block, retained.body);
        if (via === 'structural')
          assert.equal(node.block.nodes[0], retained.given);
        bodies.add(retained.body);
      }
      assert.equal(bodies.size, 2);
    }
});

test('each call owns metadata inherited from a consumed template or its contents', () => {
  class External {}
  for (const directive of ['given', 'block'])
    for (const target of ['template', 'body', 'record', 'metadata'])
      for (const via of ['direct', 'prototype', 'intermediate', 'inherited']) {
        const call = directive === 'given' ? '\n+box' : '\n+box\n  block slot';
        const doc = parse(
          lex(
            'mixin box\n  ' +
              directive +
              ' slot\n    p Keep\n  i Live' +
              call.repeat(2),
          ),
        );
        const [template, visible] = doc.nodes[0].block.nodes;
        const body = template.block || template.nodes;
        const [record] = template.nodes || body.nodes;
        const metadata = (record.data = {});
        const original = {template, body, record, metadata}[target];
        original.history = [];
        const inherited = {items: new Map([['part', original]])};
        visible.external = new External();
        visible.data = Object.freeze(
          via === 'direct'
            ? {part: original}
            : via === 'prototype'
            ? Object.create(original)
            : via === 'intermediate'
            ? Object.create(Object.create(original))
            : Object.create(inherited),
        );
        Object.defineProperty(original, 'unused', {
          get() {
            assert.fail('read unrelated metadata');
          },
        });
        const part = ({data}) => {
          if (via === 'direct') return data.part;
          if (via === 'inherited') return data.items.get('part');
          const proto = Object.getPrototypeOf(data);
          return via === 'prototype' ? proto : Object.getPrototypeOf(proto);
        };
        for (const stage of [
          link,
          link.resolve,
          (root) => link.resolve(link.assemble(root)),
        ]) {
          const result = stage(doc);
          walk.validate(result, {allowAliases: false});
          assert.equal(render(result), '<i>Live</i><i>Live</i>');
          const [first, second] = result.nodes;
          assert.equal(
            Object.getPrototypeOf(first.external),
            External.prototype,
          );
          assert.ok(Object.isFrozen(first.data));
          const again = walk(first, null, {clone: true});
          part(first).history.push('one');
          assert.deepEqual(part(again).history, []);
          assert.deepEqual(
            part(second).history,
            [],
            [directive, target, via].join(' '),
          );
          assert.deepEqual(original.history, []);
          assert.notEqual(part(first), part(second));
          if (target === 'template') {
            assert.notEqual(
              part(first).block || part(first).nodes,
              part(second).block || part(second).nodes,
            );
          }
        }
      }
});

test('a repeated discarded template does not multiply materialization per call', () => {
  for (const given of [false, true]) {
    const costs = [];
    for (const size of [0, 20]) {
      const counts = [];
      for (const calls of [1, 4]) {
        const doc = parse(
          lex(
            'mixin box\n  ' +
              (given ? 'given' : 'block') +
              ' slot\n' +
              '    p Discarded\n'.repeat(size) +
              '  i Live' +
              (given ? '\n+box' : '\n+box\n  block slot').repeat(calls),
          ),
        );
        const body = doc.nodes[0].block;
        body.nodes.unshift(body.nodes[0]);
        const compilationContext = pg.createCompilationContext();
        const result = link.resolve(doc, {compilationContext});
        assert.equal(render(result), '<i>Live</i>'.repeat(calls));
        counts.push(compilationContext.snapshot().used.materializedNodes);
      }
      costs.push(counts[1] - counts[0]);
    }
    assert.equal(costs[0], costs[1]);
  }
});

test('two retained occurrences of the same deferred body still fail ownership', () => {
  const doc = parse(
    lex('mixin x\n  given a\n    p Keep\n  given b\n    p Other\n+x'),
  );
  const body = doc.nodes[0].block;
  const [first, second] = body.nodes;
  second.block = first.block;
  body.nodes = [first, second].map((node) => ({
    type: 'BlockComment',
    buffer: false,
    val: '',
    block: {type: 'Block', nodes: [node]},
  }));
  assert.throws(() => link.resolve(doc), {code: 'INVALID_AST', kind: 'alias'});
});

test('a nested declaration can carry a local source or inherit the incoming slot', () => {
  for (const local of [false, true]) {
    const doc = parse(
      lex('mixin local\n  block shared\n+local\n  append shared\n    | extra'),
    );
    const {parts, sources} = slotOccurrences(
      'mixin inner\n      p(title="ok") body\n    +inner',
    );
    const declaration = parts[0].nodes[0].nodes[0].nodes[0];
    if (!local) delete declaration[Symbol.for('pugneum.sourceRegistry')];
    doc.nodes[0].block.nodes = parts;
    assertSlotSources(doc, local ? [sources[0], sources[0]] : sources);
  }
});

test('source projection keeps in-place slot defaults under the same ownership check', () => {
  for (const name of ['a', 'b'])
    for (const mode of ['replace', 'append', 'none']) {
      const template = 'mixin x\n  block a\n    p A\n  block b\n    p B\n+x';
      const doc = parse(
        lex(
          template +
            (mode === 'none' ? '' : '\n  block ' + name + '\n    | new'),
        ),
      );
      if (mode === 'append') doc.nodes[1].block.nodes[0].mode = mode;
      const [x, y] = doc.nodes[0].block.nodes;
      const left = 'p(title="x") A',
        right = 'p(title="x") B';
      const a = generatedFragment(left),
        b = generatedFragment(right);
      b.nodes[0].nodes[0].attrs[0] = Object.freeze(
        a.nodes[0].nodes[0].attrs[0],
      );
      x.nodes = [a];
      y.nodes = [b];
      if (mode === 'none') {
        assert.throws(() => link.resolve(doc), {
          code: 'INVALID_AST',
          kind: 'alias',
        });
        continue;
      }
      const out = link.resolve(doc),
        map = filter.sources(out),
        sources = [];
      walk(out, (node) => {
        if (node.type !== 'Tag') return;
        const attr = node.attrs[0];
        assert.equal(
          Object.getOwnPropertyDescriptor(attr, 'filename').writable,
          false,
        );
        sources.push(map[attr.filename]);
      });
      assert.deepEqual(
        sources,
        mode === 'append' ? [left, right] : [name === 'a' ? right : left],
      );
    }
});

test('a name collision cannot suppress an alias between two retained positions', () => {
  const first = generatedFragment('p First');
  const second = generatedFragment('p(title="value") Second');
  const text = first.nodes[0].nodes[0].block.nodes[0];
  const tag = second.nodes[0].nodes[0];
  Object.assign(text, tag.attrs[0]);
  tag.attrs[0] = text;
  assert.throws(() => link.resolve({type: 'Block', nodes: [first, second]}), {
    code: 'INVALID_AST',
    kind: 'alias',
  });
});

test('an included attribute inherits its tag source when reused as a source carrier', () => {
  const source = 'p(title="#{missing}") second';
  for (const role of ['Block', 'Mixin']) {
    const left = generatedFragment('mixin title\n  i first');
    const right = generatedFragment(source);
    const attr = right.nodes[0].nodes[0].attrs[0];
    const record = role === 'Block' ? left : left.nodes[0].nodes[0];
    Object.assign(record, {
      name: attr.name,
      val: attr.val,
      filename: attr.filename,
      line: attr.line,
      column: attr.column,
    });
    right.nodes[0].nodes[0].attrs[0] = record;
    const doc = parse(lex('include a.pg\ninclude b.pg'));
    doc.nodes[0].file.ast = left;
    doc.nodes[1].file.ast = right;
    const owned = link.assemble(doc);
    walk.validate(owned, {allowAliases: false});
    for (const run of [() => render(owned), () => link(doc)]) {
      assert.throws(run, {
        code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
        filename: attr.filename + ' [fragment 2]',
        source,
      });
    }
  }
});

test('a Block reused as an attribute inherits the active tag source', () => {
  const fragment = (source) =>
    filter(parse(lex(':emit')), {
      emit: {type: 'pugneum', filter: () => source},
    });
  const first = fragment('p First');
  const second = fragment('p(title="#{missing}") Second');
  const attr = second.nodes[0].nodes[0].attrs[0];
  const filename = second.nodes[0].filename;
  Object.assign(first, {
    name: attr.name,
    val: attr.val,
    filename,
    line: attr.line,
    column: attr.column,
  });
  second.nodes[0].nodes[0].attrs[0] = first;
  assert.throws(() => render({type: 'Block', nodes: [first, second]}), {
    code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
    filename: filename + ' [fragment 2]',
    line: attr.line,
    column: attr.column,
    source: 'p(title="#{missing}") Second',
  });
});

test('a frozen parameter reused as an attribute keeps the attribute location', () => {
  for (const included of [true, false])
    for (const plain of [true, false])
      for (const reversed of [true, false]) {
        const source = 'p(title="' + (plain ? 'ok' : '#{bad}') + '") second';
        const first = generatedFragment('mixin x(title)\n  p first');
        const second = generatedFragment(source);
        const shared = Object.freeze(second.nodes[0].nodes[0].attrs[0]);
        first.nodes[0].nodes[0].args[0] = shared;
        const pair = reversed ? [second, first] : [first, second];
        const doc = included
          ? parse(lex('include a.pg\ninclude b.pg'))
          : {type: 'Block', nodes: pair};
        if (included) {
          doc.nodes[0].file.ast = pair[0];
          doc.nodes[1].file.ast = pair[1];
        }
        const resolve = () => (included ? link(doc) : link.resolve(doc));
        if (!plain)
          assert.throws(resolve, {
            code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
            source,
          });
        else {
          const out = resolve();
          const tags = [];
          walk(out, (node) => {
            if (node.type === 'Tag') tags.push(node);
          });
          const [attr] = tags[0].attrs;
          assert.equal(filter.sources(out)[attr.filename], source);
          assert.equal(
            Object.getOwnPropertyDescriptor(attr, 'filename').writable,
            false,
          );
        }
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
