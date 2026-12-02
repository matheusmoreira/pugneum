'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const render = require('pugneum-renderer');
const pg = require('../');
const link = require('pugneum-linker');

function assertBoth(source, expected) {
  const options = {filename: 'slots.pg', source, warnings: []};
  assert.equal(render(parse(lex(source, options), options), options), expected);
  assert.equal(pg.render(source, {...options, warnings: []}), expected);
}

test('scalar node bodies retain their content through resolution and rendering', () => {
  const text = (val) => ({type: 'Text', val});
  const tag = () => ({type: 'Tag', name: 'p', attrs: [], block: text('hello')});
  const cases = [
    [[tag()], '<p>hello</p>'],
    [
      [{type: 'InterpolatedTag', expr: 'b', attrs: [], block: text('hello')}],
      '<b>hello</b>',
    ],
    [
      [{type: 'BlockComment', val: '', buffer: true, block: text('hello')}],
      '<!--hello-->',
    ],
    [
      [
        {type: 'Mixin', name: 'm', call: false, args: [], block: tag()},
        {type: 'Mixin', name: 'm', call: true, args: []},
      ],
      '<p>hello</p>',
    ],
    [
      [
        {
          type: 'Mixin',
          name: 'm',
          call: false,
          args: [],
          block: {type: 'MixinBlock'},
        },
        {
          type: 'Mixin',
          name: 'm',
          call: true,
          args: [],
          block: text('supplied'),
        },
      ],
      'supplied',
    ],
  ];
  for (const [nodes, expected] of cases) {
    assert.equal(
      render({type: 'Block', nodes: structuredClone(nodes)}, {warnings: []}),
      expected,
    );
    assert.equal(
      pg.render(':generated', {
        warnings: [],
        filters: {
          generated: {type: 'syntax', filter: () => structuredClone(nodes)},
        },
      }),
      expected,
    );
  }
});

test('scalar bodies obey void, SVG and named-slot rules in both public pipelines', () => {
  const text = (val) => ({type: 'Text', val});
  const block = (...nodes) => ({type: 'Block', nodes});
  const tag = (name, body) => ({type: 'Tag', name, attrs: [], block: body});
  function check(nodes, expected) {
    for (const run of [
      () => render(block(...structuredClone(nodes)), {warnings: []}),
      () =>
        pg.render(':generated', {
          warnings: [],
          filters: {
            generated: {type: 'syntax', filter: () => structuredClone(nodes)},
          },
        }),
    ]) {
      if (typeof expected === 'string') assert.equal(run(), expected);
      else assert.throws(run, expected);
    }
  }
  check([tag('br', text(' \t'))], '<br>');
  for (const body of [text('data'), tag('span', text('data'))])
    check([tag('input', body)], {code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT'});
  check(
    [tag('svg', tag('rect', text('data')))],
    '<svg><rect>data</rect></svg>',
  );
  check(
    [tag('svg', tag('rect', tag('title', text('data'))))],
    '<svg><rect><title>data</title></rect></svg>',
  );
  for (const [body, rendered] of [
    [text('supplied'), 'supplied'],
    [tag('p', text('supplied')), '<p>supplied</p>'],
  ]) {
    for (const unnamed of [false, true]) {
      const declaration = {
        type: 'Mixin',
        name: 'card',
        call: false,
        args: [],
        block: block(
          {
            type: 'NamedBlock',
            name: 'header',
            mode: 'replace',
            nodes: [text('head')],
          },
          ...(unnamed ? [{type: 'MixinBlock'}] : []),
        ),
      };
      const call = {
        type: 'Mixin',
        name: 'card',
        call: true,
        args: [],
        block: body,
      };
      check(
        [declaration, call],
        unnamed
          ? 'head' + rendered
          : {code: 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL'},
      );
    }
  }
});

test('discarded mixin body size does not multiply per-call materialization', () => {
  for (const mode of ['given', 'replace']) {
    const costs = [];
    for (const paragraphs of [0, 200]) {
      const counts = [];
      for (const calls of [1, 50]) {
        const lines = [
          'mixin card',
          mode === 'given' ? '  given optional' : '  block content',
          ...Array(paragraphs).fill('    p Discarded'),
        ];
        if (mode === 'given') lines.push('  p Live');
        for (let i = 0; i < calls; i++) {
          lines.push('+card');
          if (mode === 'replace')
            lines.push(
              '  append content',
              '    p Also discarded',
              '  block content',
              '    p Live',
            );
        }
        const compilationContext = pg.createCompilationContext();
        assert.equal(
          pg.render(lines.join('\n'), {warnings: [], compilationContext}),
          '<p>Live</p>'.repeat(calls),
        );
        counts.push(compilationContext.snapshot().used.materializedNodes);
      }
      costs.push(counts[1] - counts[0]);
    }
    assert.equal(
      costs[1],
      costs[0],
      mode + ' per-call copies depend on selected content',
    );
  }
});

test('mixin slot discovery includes deferred footnote bodies', () => {
  for (const named of [false, true]) {
    for (const other of [false, true]) {
      const source =
        'mixin wrap\n  p ^[x]\n  :gen\n' +
        (other ? '  block other\n' : '') +
        '+wrap\n' +
        (named ? '  block slot\n    | supplied' : '  | supplied');
      const html = pg.render(source, {
        warnings: [],
        filters: {
          gen: {
            type: 'syntax',
            filter: () => [
              {
                type: 'Footnotes',
                definitions: [
                  {
                    name: 'x',
                    block: {
                      type: 'Block',
                      nodes: [
                        named
                          ? {
                              type: 'NamedBlock',
                              name: 'slot',
                              mode: 'replace',
                              nodes: [{type: 'Text', val: 'fallback'}],
                            }
                          : {type: 'MixinBlock'},
                      ],
                    },
                  },
                ],
              },
            ],
          },
        },
      });
      assert.match(html, /supplied/);
      assert.doesNotMatch(html, /fallback/);
    }
  }
});

test('outer calls defer discarded nested declarations and caller contributions', () => {
  for (const mode of ['given', 'contribution']) {
    const costs = [];
    for (const paragraphs of [0, 40]) {
      const counts = [];
      for (const calls of [1, 12]) {
        const lines =
          mode === 'given'
            ? [
                'mixin outer',
                '  mixin inner',
                '    given optional',
                ...Array(paragraphs).fill('      p Discarded'),
                '    p Live',
                '  +inner',
              ]
            : [
                'mixin outer',
                '  mixin inner',
                '    block slot',
                '  +inner',
                '    append slot',
                ...Array(paragraphs).fill('      p Discarded'),
                '    block slot',
                '      p Live',
              ];
        lines.push(...Array(calls).fill('+outer'));
        const compilationContext = pg.createCompilationContext();
        assert.equal(
          pg.render(lines.join('\n'), {warnings: [], compilationContext}),
          '<p>Live</p>'.repeat(calls),
        );
        counts.push(compilationContext.snapshot().used.materializedNodes);
      }
      costs.push(counts[1] - counts[0]);
    }
    assert.equal(
      costs[1],
      costs[0],
      mode + ': repeated calls copied discarded content',
    );
  }
});

test('discarded comment slots cannot consume unnamed caller content', () => {
  const source = 'mixin widget\n  block title\n  :hidden\n+widget\n  p extra';
  for (const wrapper of [false, true]) {
    const filters = {
      hidden: {
        type: 'syntax',
        filter: () => {
          const comment = {
            type: 'BlockComment',
            buffer: false,
            val: 'annotation',
            block: {type: 'Block', nodes: [{type: 'MixinBlock'}]},
          };
          return [wrapper ? {type: 'Block', nodes: [comment]} : comment];
        },
      },
    };
    for (const run of [
      () => pg.render(source, {filters, warnings: []}),
      () =>
        render(require('pugneum-filterer')(parse(lex(source)), filters), {
          warnings: [],
        }),
    ])
      assert.throws(run, {
        code: 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
      });
  }
});

test('comment-local footnote declarations cannot advertise mixin slots', () => {
  for (const named of [false, true]) {
    const slot = named
      ? {type: 'NamedBlock', name: 'ghost', mode: 'replace', nodes: []}
      : {type: 'MixinBlock'};
    const source =
      'mixin card\n  block title\n  :generated\n+card\n' +
      (named ? '  block ghost\n    p supplied' : '  p supplied');
    assert.throws(
      () =>
        pg.render(source, {
          warnings: [],
          filters: {
            generated: {
              type: 'syntax',
              filter: () => [
                {
                  type: 'BlockComment',
                  buffer: true,
                  val: ' note',
                  block: {
                    type: 'Block',
                    nodes: [
                      {
                        type: 'Footnotes',
                        definitions: [
                          {
                            name: 'unused',
                            block: {type: 'Block', nodes: [slot]},
                          },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          },
        }),
      {
        code: named
          ? 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'
          : 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
      },
    );
  }
});

test('a discarded footnote-marker body cannot advertise named or unnamed mixin slots', () => {
  for (const named of [false, true]) {
    const source =
      'mixin card\n  block title\n  :mark\n+card\n' +
      (named ? '  block ghost\n    p supplied' : '  p supplied') +
      '\nfootnotes\n  note body';
    const slot = named
      ? {type: 'NamedBlock', name: 'ghost', mode: 'replace', nodes: []}
      : {type: 'MixinBlock'};
    assert.throws(
      () =>
        pg.render(source, {
          warnings: [],
          filters: {
            mark: {
              type: 'syntax',
              filter: () => [
                {
                  type: 'FootnoteRef',
                  name: 'note',
                  block: {type: 'Block', nodes: [slot]},
                },
              ],
            },
          },
        }),
      {
        code: named
          ? 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'
          : 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
      },
    );
  }
});

test('mixin slots follow the buffered comment at the invocation site', () => {
  for (const named of [false, true]) {
    const slot = named
      ? {type: 'NamedBlock', name: 'ghost', mode: 'replace', nodes: []}
      : {type: 'MixinBlock'};
    const lines = [
      'mixin card',
      '  block title',
      '  p ^[note]',
      '  :notes',
      'mixin example',
      '  +card',
      ...(named ? ['    block ghost', '      p supplied'] : ['    p supplied']),
    ];
    function options() {
      return {
        warnings: [],
        filters: {
          notes: {
            type: 'syntax',
            filter: () => [
              {
                type: 'Footnotes',
                definitions: [
                  {
                    name: 'note',
                    block: {type: 'Block', nodes: [structuredClone(slot)]},
                  },
                ],
              },
            ],
          },
        },
      };
    }
    assert.match(
      pg.render([...lines, '+example'].join('\n'), options()),
      /supplied/,
    );
    for (const priorCall of [false, true]) {
      const calls = priorCall ? ['+example'] : [];
      assert.throws(
        () =>
          pg.render(
            [...lines, ...calls, '// Example', '  #(+example)'].join('\n'),
            options(),
          ),
        {
          code: named
            ? 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'
            : 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
        },
      );
    }
  }
});

test('deferred footnotes snapshot effective slots while retaining supplied names', () => {
  for (const mode of ['append', 'prepend']) {
    const source =
      'mixin card\n  block slot\n    p ^[note]\n    :generated\n+card\n  ' +
      mode +
      ' slot\n    p contribution';
    const html = pg.render(source, {
      warnings: [],
      filters: {
        generated: {
          type: 'syntax',
          filter: () => [
            {
              type: 'Footnotes',
              definitions: [
                {
                  name: 'note',
                  block: {
                    type: 'Block',
                    nodes: [
                      {
                        type: 'NamedBlock',
                        name: 'slot',
                        mode: 'replace',
                        nodes: [{type: 'Text', val: 'default'}],
                      },
                      {
                        type: 'Given',
                        name: 'slot',
                        block: {
                          type: 'Block',
                          nodes: [{type: 'Text', val: 'present'}],
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
    });
    assert.equal((html.match(/<p>contribution<\/p>/g) || []).length, 1);
    assert.match(html, /defaultpresent/);
  }
});

test('body selection preserves nested-call scope and same-slot recursion guards', () => {
  assertBoth(
    'mixin child\n  given slot\n    block slot\nmixin parent\n  given omitted\n    p Hidden\n  +child\n    block slot\n      p Visible\n+parent',
    '<p>Visible</p>',
  );
  assertBoth(
    'mixin card\n  block slot\n    block slot\n      p Default\n+card\n  append slot\n    p Added',
    '<p>Default</p><p>Added</p>',
  );
  assertBoth(
    'mixin card\n  given omitted\n    mixin unused\n      p Hidden\n  p Visible\n+card',
    '<p>Visible</p>',
  );
});

test('deferred footnotes retain source-order helper bindings and declaration identity', () => {
  for (const local of [false, true]) {
    for (const deferred of [false, true]) {
      const body = [
        'mixin helper',
        '  b before',
        'mixin indirect',
        '  +helper',
        ...(deferred
          ? ['p See^[n]', 'footnotes', '  n #(+indirect)']
          : ['p #(+indirect)']),
        'mixin helper',
        '  b after',
      ];
      const lines = local
        ? ['mixin wrapper', ...body.map((line) => '  ' + line), '+wrapper']
        : body;
      const source = lines.join('\n');
      for (const direct of [false, true]) {
        const options = {filename: 'bindings.pg', source, warnings: []};
        const html = direct
          ? render(
              link.resolve(parse(lex(source, options), options), options),
              options,
            )
          : pg.render(source, options);
        assert.deepEqual(
          [...html.matchAll(/<b>(.*?)<\/b>/g)].map((match) => match[1]),
          ['before'],
        );
        assert.deepEqual(
          options.warnings.map((warning) => [
            warning.code,
            warning.line,
            warning.filename,
          ]),
          [
            [
              'PUGNEUM:UNUSED_MIXIN',
              lines.findLastIndex((line) => line.trim() === 'mixin helper') + 1,
              'bindings.pg',
            ],
          ],
        );
      }
    }
  }
});

test('transitively reached notes retain captured arguments and helper scope', () => {
  const source =
    'mixin wrapper(value)\n  mixin helper(label)\n    b before-#{label}\n  p See^[one]\n  footnotes\n    one #(+helper(#{value}))^[two]\n    two #(+helper(second))\n  mixin helper(label)\n    b after-#{label}\n+wrapper(first)';
  const warnings = [];
  const html = pg.render(source, {filename: 'transitive.pg', warnings});
  assert.deepEqual(
    [...html.matchAll(/<b>(.*?)<\/b>/g)].map((match) => match[1]),
    ['before-first', 'before-second'],
  );
  assert.deepEqual(
    warnings.map((warning) => [warning.code, warning.line]),
    [['PUGNEUM:UNUSED_MIXIN', 8]],
  );
});

test('sibling footnotes isolate local and caller-contributed helper bindings', () => {
  function nodes(source) {
    return parse(lex(source, {}), {}).nodes;
  }
  for (const contributed of [false, true]) {
    for (const order of [['a', 'b'], ['b', 'a'], ['b']]) {
      const source = [
        'mixin helper',
        '  b ROOT',
        'mixin wrapper',
        '  p ' + order.map((name) => '^[' + name + ']').join(' '),
        '  :notes',
        '+wrapper',
        ...(contributed ? ['  mixin helper', '    b A-LOCAL'] : []),
      ].join('\n');
      const html = pg.render(source, {
        warnings: [],
        filters: {
          notes: {
            type: 'syntax',
            filter: () => [
              {
                type: 'Footnotes',
                definitions: [
                  {
                    name: 'a',
                    block: {
                      type: 'Block',
                      nodes: [
                        ...(contributed
                          ? [{type: 'MixinBlock'}]
                          : nodes('mixin helper\n  b A-LOCAL')),
                        ...nodes('+helper'),
                      ],
                    },
                  },
                  {name: 'b', block: {type: 'Block', nodes: nodes('+helper')}},
                ],
              },
            ],
          },
        },
      });
      assert.deepEqual(
        [...html.matchAll(/<b>(.*?)<\/b>/g)].map((match) => match[1]),
        order.map((name) => (name === 'a' ? 'A-LOCAL' : 'ROOT')),
      );
    }
  }
});

test('named slots forward through caller-owned nested contributions', () => {
  for (const depth of [1, 2, 3]) {
    for (const unrelated of [false, true]) {
      const lines = ['mixin layer-zero', '  section', '    block slot-zero'];
      const names = ['zero', 'one', 'two', 'three'];
      for (let i = 1; i <= depth; i++) {
        lines.push('mixin layer-' + names[i]);
        if (unrelated && i === depth) lines.push('  block introduction');
        lines.push(
          '  +layer-' + names[i - 1],
          '    block slot-' + names[i - 1],
          '      block slot-' + names[i],
          '        | default',
        );
      }
      lines.push('+layer-' + names[depth]);
      if (unrelated) lines.push('  block introduction', '    p Intro');
      lines.push('  block slot-' + names[depth], '    | Forwarded');
      assertBoth(
        lines.join('\n'),
        (unrelated ? '<p>Intro</p>' : '') + '<section>Forwarded</section>',
      );
      // The inner helper's contribution label never becomes an outer slot.
      lines.push('  block slot-zero', '    | Invalid');
      for (const run of [
        () => render(parse(lex(lines.join('\n'))), {warnings: []}),
        () => pg.render(lines.join('\n'), {warnings: []}),
      ]) {
        assert.throws(
          run,
          (err) => err.code === 'PUGNEUM:UNEXPECTED_NAMED_BLOCK',
        );
      }
    }
  }
});

test('an unnamed helper yields a directly forwarded named slot to its caller', () => {
  for (const extra of ['', '  block stable\n']) {
    const declaration =
      'mixin relay\n  block\nmixin outer\n' +
      extra +
      '  +relay\n    block inside\n      | Default\n';
    assertBoth(declaration + '+outer', 'Default');
    assertBoth(
      declaration + '+outer\n  block inside\n    | Supplied',
      'Supplied',
    );
    assertBoth(
      declaration + '+outer\n  append inside\n    | After',
      'DefaultAfter',
    );
  }
});

test('the shipped figure forwards a wrapper caption in its caller scope', () => {
  const figure = fs.readFileSync(
    path.join(__dirname, '../../mixins/figure.pg'),
    'utf8',
  );
  const source =
    figure +
    '\nmixin picture(src)\n  +figure\n    img(src="#{src}" alt=Photo)\n    block caption\n      block caption\n+picture(photo.jpg)\n  block caption\n    | A photo';
  assertBoth(
    source,
    '<figure><img src="photo.jpg" alt="Photo"><figcaption>A photo</figcaption></figure>',
  );
});

test('included and filter-generated Blocks preserve named caller contributions', () => {
  for (const mixed of [false, true]) {
    const declaration =
      'mixin card\n  given title\n    header\n      block title\n        | D\n' +
      (mixed ? '  block\n' : '');
    const fragment =
      'prepend title\n  | P1\nappend title\n  | A1\nprepend title\n  | P2' +
      (mixed ? '\np Body' : '');
    const expected = '<header>P2P1DA1</header>' + (mixed ? '<p>Body</p>' : '');
    const inline =
      declaration +
      '+card\n' +
      fragment
        .split('\n')
        .map((line) => '  ' + line)
        .join('\n');
    assertBoth(inline, expected);
    const ast = parse(lex(inline));
    ast.nodes[1].block.nodes = [
      {
        type: 'Block',
        nodes: [{type: 'Block', nodes: ast.nodes[1].block.nodes}],
      },
    ];
    const original = structuredClone(ast);
    assert.equal(render(ast, {warnings: []}), expected);
    assert.equal(render(link.resolve(ast, {warnings: []})), expected);
    assert.deepEqual(ast, original);

    for (const nested of [false, true]) {
      const files = {
        'fragment.pg': fragment,
        'outer.pg': 'include fragment.pg',
      };
      assert.equal(
        pg.render(
          declaration +
            '+card\n  include ' +
            (nested ? 'outer.pg' : 'fragment.pg'),
          {
            filename: '/virtual/caller.pg',
            warnings: [],
            resolve: (filename) => path.resolve('/virtual', filename),
            read: (filename) => files[path.basename(filename)],
          },
        ),
        expected,
      );
    }
    for (const type of ['pugneum', 'syntax']) {
      assert.equal(
        pg.render(declaration + '+card\n  :contributions\n    ignored', {
          filename: 'filters.pg',
          warnings: [],
          filters: {
            contributions: {
              type,
              filter: () =>
                type === 'pugneum'
                  ? fragment
                  : [{type: 'Block', nodes: parse(lex(fragment)).nodes}],
            },
          },
        }),
        expected,
      );
    }
  }
});

test('caller classification stops at tags and nested mixin calls', () => {
  const source =
    'mixin helper\n  block title\nmixin card\n  block title\n    | D\n  block\n+card\n  section\n    block title\n      | Tagged\n  +helper\n    block title\n      | Nested';
  assertBoth(source, 'D<section>Tagged</section>Nested');
});

test('the shipped figure accepts an included caption contribution', () => {
  const figure = fs.readFileSync(
    path.join(__dirname, '../../mixins/figure.pg'),
    'utf8',
  );
  assert.equal(
    pg.render(figure + '\n+figure\n  p Body\n  include caption.pg', {
      filename: '/virtual/figure.pg',
      warnings: [],
      resolve: () => '/virtual/caption.pg',
      read: () => 'block caption\n  | Caption',
    }),
    '<figure><p>Body</p><figcaption>Caption</figcaption></figure>',
  );
});

test('source-only comments do not count as unnamed mixin content', () => {
  const declaration = 'mixin card\n  block title\n';
  for (const annotation of [
    '  //- note\n',
    '  //- note\n    +missing\n    #{outside}\n',
  ]) {
    const source =
      declaration + '+card\n' + annotation + '  block title\n    p Title';
    assertBoth(source, '<p>Title</p>');
  }
  const options = {filename: 'opaque.pg', warnings: []};
  const ast = parse(
    lex(
      declaration +
        '+card\n  //- note\n    ignored\n  block title\n    p Title',
      options,
    ),
    options,
  );
  ast.nodes[1].block.nodes[0].block.nodes = [
    {type: 'Variable', name: 'outside', line: 4, filename: 'opaque.pg'},
  ];
  assert.equal(render(ast, options), '<p>Title</p>');
  assert.equal(render(link.resolve(ast, options), options), '<p>Title</p>');

  const library = fs.readFileSync(
    path.join(__dirname, '../../mixins/quote.pg'),
    'utf8',
  );
  assertBoth(
    library +
      '\n+linked-citation(/book)\n  //- editorial note\n  block title\n    | Book',
    '<cite><a href="/book">Book</a></cite>',
  );

  const source =
    declaration + '+card\n  // visible\n  block title\n    p Title';
  for (const run of [
    () => render(parse(lex(source)), {warnings: []}),
    () => pg.render(source, {warnings: []}),
  ])
    assert.throws(
      run,
      (err) => err.code === 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
    );
});

test('given retains caller presence throughout named-slot composition', () => {
  const declaration = [
    'mixin card(value)',
    '  given slot',
    '    p before-#{value}',
    '  block slot',
    '    given slot',
    '      p inside-#{value}',
    '    given other',
    '      p other-#{value}',
    '    p default-#{value}',
    '  given slot',
    '    p after-#{value}',
    '  block other',
    'mixin caller(value)',
    '  +card(callee)',
  ];
  for (const mode of ['omitted', 'block', 'append', 'prepend']) {
    for (const empty of [false, true]) {
      const source = declaration.slice();
      if (mode !== 'omitted') {
        source.push('    ' + mode + ' slot');
        if (!empty) source.push('      p #{value}');
      }
      source.push('    block other', '+caller(caller)');
      const defaultBody =
        (mode === 'omitted' ? '' : '<p>inside-callee</p>') +
        '<p>other-callee</p><p>default-callee</p>';
      const caller = empty ? '' : '<p>caller</p>';
      const body =
        mode === 'block'
          ? caller
          : mode === 'append'
          ? defaultBody + caller
          : mode === 'prepend'
          ? caller + defaultBody
          : defaultBody;
      assertBoth(
        source.join('\n'),
        mode === 'omitted'
          ? body
          : '<p>before-callee</p>' + body + '<p>after-callee</p>',
      );
    }
  }
});

test('a declaration in selected caller content is visible to a helper that captured its scope', () => {
  const source = [
    'mixin outer',
    '  mixin layer',
    '    block def',
    '    +relay',
    '      block payload',
    '        | Lost',
    '  +layer',
    '    block def',
    '      mixin relay',
    '        block',
    '    block payload',
    '      block inside',
    '        | Default',
    '+outer',
  ].join('\n');
  assertBoth(source, 'Default');
  assertBoth(source + '\n  block inside\n    | Supplied', 'Supplied');
});

test('caller-supplied helpers can yield before their first named site', () => {
  const source = [
    'mixin relay',
    '  block',
    '  block kept',
    'mixin owner',
    '  block named',
    '+owner',
    '  block named',
    '    +relay',
    '      block kept',
    '        | Kept',
  ].join('\n');
  assertBoth(source, 'Kept');
});

test('discovery isolates deferred declarations across callee and caller scopes', () => {
  const note = (nodes) => ({
    type: 'syntax',
    filter: () => [
      {
        type: 'Footnotes',
        definitions: [{name: 'n', block: {type: 'Block', nodes}}],
      },
    ],
  });
  const inherited = [
    'mixin relay',
    '  block',
    'mixin outer',
    '  :note',
    '  +relay',
    '    block wanted',
    '      | D',
    '+outer',
    '  block inject',
    '    mixin relay',
    '      | changed',
    '  block wanted',
    '    | PASS',
  ];
  for (const reached of [false, true]) {
    const lines = inherited.slice();
    if (reached) lines.splice(7, 0, '  p ^[n]');
    const html = pg.render(lines.join('\n'), {
      warnings: [],
      filters: {
        note: note([
          {type: 'NamedBlock', name: 'inject', mode: 'replace', nodes: []},
        ]),
      },
    });
    assert.ok(html.includes('PASS'));
    assert.ok(!html.includes('changed'));
  }

  const local = [
    'mixin wrap',
    '  mixin relay',
    '    | Old',
    '  mixin layer',
    '    +relay',
    '      block',
    '  block stable',
    '  p ^[n]',
    '  :note',
    '+wrap',
    '  block inside',
    '    | Supplied',
  ].join('\n');
  const body = parse(
    lex('mixin relay\n  block\n+layer\n  block inside\n    | Default'),
  );
  const html = pg.render(local, {
    warnings: [],
    filters: {note: note(body.nodes)},
  });
  assert.ok(html.includes('Supplied'));
  assert.ok(!html.includes('Default'));
});

test('repeated caller-block occurrences keep their own slot decisions on replay', () => {
  const source = [
    'mixin twice',
    '  block',
    '  block change',
    '  block',
    'mixin outer',
    '  mixin relay',
    '    block',
    '  mixin mixed',
    '    block',
    '    +relay',
    '      block option',
    '  block stable',
    '  +twice',
    '    +mixed',
    '      block option',
    '        | D',
    '    block change',
    '      mixin relay',
    '        | I',
    '+outer',
    '  block option',
    '    | X',
  ].join('\n');
  assertBoth(source, 'DXI');

  for (const svgFirst of [true, false]) {
    const contexts = svgFirst
      ? ['  svg', '    block', '  block']
      : ['  block', '  svg', '    block'];
    const input = [
      'mixin mixed',
      '  block',
      '  img(alt=I)',
      '    block option',
      'mixin twice',
      ...contexts,
      'mixin outer',
      '  block stable',
      '  +twice',
      '    +mixed',
      '      block option',
      '        | D',
      'references',
      '  pic /pic',
      ':emit',
    ].join('\n');
    const html = pg.render(input, {
      warnings: [],
      filters: {
        emit: {
          type: 'syntax',
          filter: () => [
            {
              type: 'ReferenceImage',
              name: 'pic',
              attrs: [],
              block: parse(lex('+outer\n  block option\n    | X')),
            },
          ],
        },
      },
    });
    assert.equal(
      html,
      svgFirst ? '<img src="/pic" alt="DXI">' : '<img src="/pic" alt="XID">',
    );
  }
});

test('aliased named contributions keep distinct discovery replay decisions', () => {
  const source = [
    'mixin twice',
    '  block flush',
    'mixin outer',
    '  mixin relay',
    '    block',
    '  mixin mixed',
    '    block',
    '    +relay',
    '      block option',
    '  block stable',
    '  +twice',
    '    append flush',
    '      +mixed',
    '        block option',
    '          | D',
    '    append flush',
    '      mixin relay',
    '        | I',
    '    append flush',
    '      +mixed',
    '        block option',
    '          | D',
    '+outer',
    '  block option',
    '    | X',
  ].join('\n');
  for (const mode of ['append', 'prepend']) {
    for (const shared of [false, true]) {
      const ast = parse(lex(source));
      const parts = ast.nodes[1].block.nodes.at(-1).block.nodes;
      if (shared) parts[2] = parts[0];
      for (const part of parts) part.mode = mode;
      assert.equal(require('pugneum-walker').validate(ast), ast);
      assert.equal(render(ast, {warnings: []}), 'DXI');
      assert.equal(
        render(link.resolve(ast, {warnings: []}), {warnings: []}),
        'DXI',
      );
    }
  }
});

test('direct rendering classifies mixin slots using the accepted discriminators', () => {
  const source =
    'mixin card\n  block title\n    | Default\n+card\n  block title\n    | Supplied';
  const ast = parse(lex(source));
  const [decl, call] = ast.nodes;
  const group = {type: 'Block', nodes: call.block.nodes};
  call.block.nodes = [group];
  function once(record, key) {
    const value = record[key];
    let seen = false;
    Object.defineProperty(record, key, {
      get() {
        assert.equal(seen, false, key + ' read twice');
        seen = true;
        return value;
      },
    });
  }
  for (const node of [
    decl,
    decl.block,
    decl.block.nodes[0],
    call,
    call.block,
    group,
    group.nodes[0],
  ])
    once(node, 'type');
  for (const node of [decl, call]) once(node, 'call');
  assert.equal(render(ast, {warnings: []}), 'Supplied');
});
