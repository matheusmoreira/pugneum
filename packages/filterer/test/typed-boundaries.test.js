'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const applyFilters = require('../');
const escapeText = require('../escape-text');
const render = require('pugneum-renderer');
const link = require('pugneum-linker');
const {parseSource} = require('./helpers');

test('generated warning ownership reaches the authored source through every level', () => {
  const generated = 'mixin unused\n  p hidden\np visible';
  for (const origin of ['entry.pg', 'library.pg']) {
    for (const depth of [1, 2, 3]) {
      for (const early of [false, true]) {
        const source = early ? ':outer:levela' : ':levela';
        const options = {
          filename: 'entry.pg',
          source,
          sources: {[origin]: source},
          warnings: [],
        };
        const names = ['levela', 'levelb', 'levelc'];
        const filters = {outer: {type: 'html', filter: (text) => text}};
        for (let i = 0; i < depth; i++)
          filters[names[i]] = {
            type: 'pugneum',
            filter: () => (i === depth - 1 ? generated : ':' + names[i + 1]),
          };
        const ast = applyFilters(
          parseSource(source, {filename: origin}),
          filters,
          options,
        );
        assert.equal(
          render(early ? ast : link.resolve(ast, options), options),
          '<p>visible</p>',
        );
        const warnings = options.warnings.filter(
          (warning) => warning.code === 'PUGNEUM:UNUSED_MIXIN',
        );
        assert.equal(
          warnings.length,
          origin === 'entry.pg' ? 1 : 0,
          `${origin}, depth=${depth}, early=${early}`,
        );
        if (warnings.length) {
          assert.equal(warnings[0].source, generated);
          assert.equal(warnings[0].line, 1);
          assert.equal(warnings[0].column, 1);
          assert.ok(
            warnings[0].filename.startsWith('<filter ' + names[depth - 1]),
          );
        }
      }
    }
  }
});

test('structured serialization finalizes nested text results exactly once', () => {
  for (const producerType of ['pugneum', 'syntax']) {
    for (const outerType of ['html', 'text']) {
      for (const wrapper of [false, true]) {
        const source = ':outer:producer\n  ignored';
        const generated = wrapper
          ? 'div\n  :literal\n    ignored'
          : ':literal\n  ignored';
        const expectedInput =
          (wrapper ? '<div>' : '') +
          '&lt;b&gt;&amp;amp;' +
          (wrapper ? '</div>' : '');
        const order = [];
        const filters = {
          producer: {
            type: producerType,
            filter() {
              order.push('producer');
              return producerType === 'pugneum'
                ? generated
                : parseSource(generated).nodes;
            },
          },
          literal: {
            type: 'text',
            filter() {
              order.push('literal');
              return '<b>&amp;';
            },
          },
          outer: {
            type: outerType,
            filter(input) {
              order.push('outer');
              assert.equal(input, expectedInput);
              return input;
            },
          },
        };
        const ast = applyFilters(parseSource(source), filters);
        assert.deepEqual(order, ['producer', 'literal', 'outer']);
        assert.equal(
          render(ast),
          outerType === 'text' ? escapeText(expectedInput) : expectedInput,
        );
      }
    }
  }
});

test('all generated body descendants execute inside-out in source order', () => {
  for (const variant of ['first', 'last', 'tag', 'block']) {
    const order = [];
    let expected;
    const filters = {
      produce: {
        type: 'syntax',
        filter() {
          const inner = parseSource(':inner\n  input').nodes[0];
          let nodes = [
            {type: 'Text', val: 'before <raw>'},
            inner,
            {type: 'Text', val: 'after'},
          ];
          expected = 'before <raw>&lt;inner&gt;&amp;after';
          if (variant === 'first') {
            nodes = [inner, nodes[0], nodes[2]];
            expected = '&lt;inner&gt;&amp;before <raw>after';
          } else if (variant === 'tag') {
            const tag = parseSource('div').nodes[0];
            tag.block.nodes = nodes;
            nodes = [tag];
            expected = '<div>' + expected + '</div>';
          } else if (variant === 'block') nodes = [{type: 'Block', nodes}];
          const outer = parseSource(':outer\n  ignored').nodes[0];
          outer.block.nodes = nodes;
          return [outer];
        },
      },
      inner: {
        type: 'text',
        filter() {
          order.push('inner');
          return '<inner>&';
        },
      },
      outer: {
        type: 'html',
        filter(input) {
          order.push('outer');
          assert.equal(input, expected);
          return input;
        },
      },
    };
    assert.equal(
      render(applyFilters(parseSource(':produce'), filters)),
      expected,
    );
    assert.deepEqual(order, ['inner', 'outer']);
  }
});

test('a failed outer callback restores descendants finalized for serialization', () => {
  const source = ':outer:producer\n  input';
  const ast = parseSource(source);
  const original = structuredClone(ast);
  assert.throws(
    () =>
      applyFilters(ast, {
        producer: {type: 'pugneum', filter: () => 'div\n  :text\n    <b>&'},
        outer: {
          type: 'html',
          filter() {
            throw new Error('outer failed');
          },
        },
      }),
    {code: 'PUGNEUM:FILTER_ERROR'},
  );
  assert.deepEqual(ast, original);
});

test('large mixed and homogeneous bodies keep exact typed segment order', () => {
  for (const mixed of [false, true]) {
    const count = 256;
    const outer = parseSource(':outer').nodes[0];
    const expected = [];
    for (let i = 0; i < count; i++) {
      const inner = parseSource(mixed && i % 2 ? ':verbatim' : ':text')
        .nodes[0];
      inner.block = {
        type: 'Block',
        nodes: [{type: 'Text', val: '<b>' + i + '&amp;'}],
      };
      (outer.block ||= {type: 'Block', nodes: []}).nodes.push(inner);
      expected.push(
        mixed && i % 2 ? '<b>' + i + '&amp;' : '&lt;b&gt;' + i + '&amp;amp;',
      );
    }
    const html = expected.join('');
    const ast = applyFilters(
      {type: 'Block', nodes: [outer]},
      {
        outer: {
          type: 'html',
          filter(input) {
            assert.equal(input, html);
            return input;
          },
        },
      },
    );
    assert.equal(render(ast), html);
  }
});
