'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {parseDocument, DomUtils} = require('htmlparser2');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const link = require('pugneum-linker');
const render = require('pugneum-renderer');
const walk = require('pugneum-walker');
const pg = require('../');

function compile(source, options = {}) {
  const warnings = [];
  const html = pg.render(source, {...options, warnings});
  return {html, warnings, document: parseDocument(html)};
}

function tags(document, name) {
  return DomUtils.getElementsByTagName(name, document.children, true);
}

function tocEntries(document) {
  return tags(document, 'nav').flatMap((nav) =>
    tags(nav, 'a').map((a) => [a.attribs.href, DomUtils.textContent(a)]),
  );
}

test('invariant annotation child namespaces do not resolve unused encoding', () => {
  function project(name, encoding, forwarding) {
    const body = [
      ...(forwarding ? ['mixin relay', '  block'] : []),
      'math',
      '  annotation-xml(encoding="' + encoding + '")',
      ...(forwarding ? ['    +relay'] : []),
      (forwarding ? '      ' : '    ') + name,
      (forwarding ? '        ' : '      ') + 'img(alt=Available) Child',
    ].join('\n');
    return compile('references\n  pic /p\n:emit', {
      filters: {
        emit: {
          type: 'syntax',
          filter: () => [
            {
              type: 'ReferenceImage',
              name: 'pic',
              attrs: [],
              block: parse(lex(body)),
            },
          ],
        },
      },
    });
  }
  for (const forwarding of [false, true]) {
    for (const name of ['svg', 'SVG', 'math', 'MATH']) {
      for (const encoding of ['#{unknown}', 'text/html', 'application/xml']) {
        const result = project(name, encoding, forwarding);
        assert.equal(tags(result.document, 'img')[0].attribs.alt, 'Child');
      }
    }
    assert.equal(
      tags(project('span', 'text/html', forwarding).document, 'img')[0].attribs
        .alt,
      'Available',
    );
    assert.equal(
      tags(project('span', 'application/xml', forwarding).document, 'img')[0]
        .attribs.alt,
      'Child',
    );
    assert.throws(() => project('span', '#{unknown}', forwarding), {
      code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
    });
  }
});

test('resource padding alone does not become an explicit link label', () => {
  for (const resource of ['/report', '"/report"', "'/report'"]) {
    for (const padding of ['', ' ', '  ', '\t', '\t\t', ' \t ']) {
      const result = compile('p @(' + resource + padding + ')');
      const anchor = tags(result.document, 'a')[0];
      assert.equal(anchor.attribs.href, '/report');
      assert.equal(DomUtils.textContent(anchor), '/report');
      const image = compile('p !(' + resource + padding + ')');
      assert.equal(tags(image.document, 'img')[0].attribs.alt, '');
    }
  }
  for (const newline of ['\n', '\r\n', '\r']) {
    const source = ['p.', '  @(/report ', '    ) tail'].join(newline);
    const result = compile(source);
    assert.equal(
      DomUtils.textContent(tags(result.document, 'a')[0]),
      '/report',
    );
    assert.equal(
      DomUtils.textContent(tags(result.document, 'p')[0]),
      '/report tail',
    );
  }
  const rich = compile('p @(/report  *(Label)  )');
  assert.equal(DomUtils.textContent(tags(rich.document, 'a')[0]), ' Label  ');
  assert.equal(tags(rich.document, 'strong').length, 1);
  const nonSeparator = compile('p @(/report \u00a0)');
  assert.equal(
    DomUtils.textContent(tags(nonSeparator.document, 'a')[0]),
    '\u00a0',
  );
});

test('literal display text retains its value when projected into an image alternative', () => {
  function imageAlternative(body) {
    return compile('references\n  pic /p\n:emit', {
      filters: {
        emit: {
          type: 'syntax',
          filter: () => [
            {
              type: 'ReferenceImage',
              name: 'pic',
              attrs: [],
              block: body,
            },
          ],
        },
      },
    });
  }
  for (const value of ['/a&b', '/a<b>', '/a"b', '/a&amp;b', '/&#x3c;', '/章']) {
    const source = 'p @(' + JSON.stringify(value) + ')';
    const link = tags(compile(source).document, 'a')[0];
    assert.equal(DomUtils.textContent(link), value);
    const heading = compile('toc\nh2#label @(' + JSON.stringify(value) + ')');
    assert.deepEqual(tocEntries(heading.document), [['#label', value]]);
    for (const body of [parse(lex(source)), parse(lex(':text\n  ' + value))]) {
      const result = imageAlternative(body);
      assert.equal(tags(result.document, 'img')[0].attribs.alt, value);
    }
  }

  // Authored alternatives are literal already; their entity-looking spelling
  // must not be decoded as if it had been escaped by a previous compiler stage.
  const authored = imageAlternative(parse(lex('| &amp;')));
  assert.equal(tags(authored.document, 'img')[0].attribs.alt, '&amp;');

  const edited = parse(lex('p @(/a&b)'));
  walk(edited, (node) => {
    if (node.type === 'Text') node.val = 'Edited &amp;';
  });
  assert.equal(
    tags(imageAlternative(edited).document, 'img')[0].attribs.alt,
    'Edited &amp;',
  );
});

test('discarded footnote-marker and image-label children create no document facts', () => {
  for (const image of [true, false]) {
    const source = [
      'toc',
      'h2#shown Visible',
      ...(image ? [] : ['  :emit']),
      'p ^[live]',
      ...(image ? [':emit'] : []),
      ...(image ? ['references', '  icon /icon.png'] : []),
      'footnotes',
      '  live Known',
      '  dead #(h2#ghost Ghost) @[missing]',
    ].join('\n');
    const hidden = {
      type: 'Block',
      nodes: [
        {type: 'Text', val: 'Icon'},
        {type: 'FootnoteRef', name: 'dead'},
        {
          type: 'ReferenceLink',
          name: 'ghost',
          attrs: [],
          block: {type: 'Block', nodes: [{type: 'Text', val: ' label'}]},
        },
      ],
    };
    const node = image
      ? {type: 'ReferenceImage', name: 'icon', attrs: [], block: hidden}
      : {type: 'FootnoteRef', name: 'live', block: hidden};
    const result = compile(source, {
      filters: {emit: {type: 'syntax', filter: () => [node]}},
    });
    assert.deepEqual(tocEntries(result.document), [['#shown', 'Visible']]);
    assert.ok(!result.html.includes('#ghost'));
    assert.deepEqual(
      result.warnings.map((w) => w.code),
      ['PUGNEUM:UNUSED_FOOTNOTE'],
    );
    if (image)
      assert.equal(tags(result.document, 'img')[0].attribs.alt, 'Icon label');
  }
});

test('script dot bodies bypass inline syntax without changing surrounding compilation', () => {
  const body = [
    'const letters = /^[a-z]+$/;',
    'const markers = "@(/docs Docs) @[missing] ^[missing] #{name}";',
    'const escaped = "\\\\@(literal)";',
    'if (left < right && ready) {',
    '  run();',
    '}',
  ].join('\n');
  const source = [
    'mixin code(path)',
    '  script(data-path="#{path}").',
    ...body.split('\n').map((line) => '    ' + line),
    '+code(/example)',
    'p.',
    '  @(/docs Docs) *(important) ^[note]',
    'footnotes',
    '  note A note.',
  ].join('\n');
  const result = compile(source);

  assert.ok(
    result.html.startsWith(
      '<script data-path="/example">' + body + '</script>',
    ),
  );
  assert.ok(
    result.html.includes(
      '<p><a href="/docs">Docs</a> <strong>important</strong>',
    ),
  );
  assert.deepEqual(
    tags(result.document, 'li').map((node) => node.attribs.id),
    ['footnote-note'],
  );
  assert.deepEqual(result.warnings, []);
});

test('non-dot scripts and other pipeless tags keep compiling inline markup', () => {
  for (const source of [
    'script(type=text/x-template)\n  p @(/docs Docs)',
    'script\n  | @(/docs Docs)',
    'template.\n  @(/docs Docs)',
    'textarea.\n  @(/docs Docs)',
  ]) {
    const result = compile(source);
    assert.ok(result.html.includes('<a href="/docs">Docs</a>'), source);
    assert.deepEqual(result.warnings, [], source);
  }
});

test('stored HTML preserves compilation without contributing live headings or IDs', () => {
  const check = require('../lib/check');
  for (const name of [
    'template',
    'TEMPLATE',
    'script(type=text/x-template)',
    'textarea',
    'style',
    'title',
  ]) {
    const source = [
      'toc',
      'h2#live Live',
      name,
      '  h2#hidden Hidden',
      '  p#live Stored',
      'template',
      '  p#live Another fragment',
    ].join('\n');
    const result = compile(source);
    assert.deepEqual(tocEntries(result.document), [['#live', 'Live']]);
    assert.deepEqual(result.warnings, []);
    assert.ok(result.html.includes('<h2 id="hidden">Hidden</h2>'));
    assert.deepEqual(
      check({
        files: ['index.html'],
        outputDirectory: '/virtual',
        compilation: pg.createCompilationContext(),
        stagingFiles: {readFile: () => result.html},
        checks: {images: false},
      }),
      [],
    );
  }
  const expanded = compile(
    'references\n  docs /docs\nmixin content\n  p @[docs Link]\ntemplate\n  +content',
  );
  assert.equal(
    expanded.html,
    '<template><p><a href="/docs">Link</a></p></template>',
  );
  assert.deepEqual(expanded.warnings, []);
});

test('outer stored element IDs remain live while foreign elements keep their namespace', () => {
  for (const source of [
    'p#same Live\ntemplate#same\n  p#same Stored',
    'p#same Live\nsvg\n  template\n    g#same',
  ]) {
    assert.deepEqual(
      compile(source).warnings.map((w) => w.code),
      ['PUGNEUM:DUPLICATE_ID'],
    );
  }
  for (const source of [
    'p#same Live\nsvg\n  foreignObject\n    template\n      p#same Stored',
    'p#same Live\nmath\n  annotation-xml(encoding="TEXT/HTML")\n    template\n      p#same Stored',
  ]) {
    assert.deepEqual(compile(source).warnings, []);
  }
  assert.deepEqual(compile('svg\n  img\n  h2#foreign Heading').warnings, []);
  assert.deepEqual(
    tocEntries(
      compile('toc\nsvg\n  h2#foreign Heading\nh2#live Live').document,
    ),
    [['#live', 'Live']],
  );
  const anchors = compile(
    'p ^[a]\ntemplate\n  p#footnote-a Stored\nfootnotes\n  a Note',
  );
  assert.match(anchors.html, /<li id="footnote-a" role="doc-endnote">/);
});

test('TOC labels project raw HTML without duplicating heading markup', () => {
  const markup = '<a id="learn" href="/more">More &amp; less</a>';
  for (const body of [
    ':verbatim\n    ' + markup,
    '| ' + markup,
    ':html',
    ':syntax',
  ]) {
    const result = compile('toc\nh2#topic\n  ' + body, {
      filters: {
        html: {type: 'html', filter: () => markup},
        syntax: {
          type: 'syntax',
          filter: () => [{type: 'Text', val: markup}],
        },
      },
    });
    assert.deepEqual(tocEntries(result.document), [['#topic', 'More & less']]);
    assert.equal(tags(result.document, 'a').length, 2);
    assert.equal(
      tags(result.document, 'h2')[0].children[0].attribs.id,
      'learn',
    );
    assert.ok(result.html.endsWith('<h2 id="topic">' + markup + '</h2>'));
  }
  const literal = compile('toc\nh2#topic\n  :text\n    ' + markup);
  assert.deepEqual(tocEntries(literal.document), [['#topic', markup]]);
  assert.equal(tags(literal.document, 'a').length, 1);
});

test('TOC raw HTML projection preserves split markup, entities and stored content', () => {
  const result = compile('toc\nh2#topic\n  :split', {
    filters: {
      split: {
        type: 'syntax',
        filter: () => [
          {type: 'Text', val: '<a id="learn" href="/more">Mo'},
          ...parse(lex('span re')).nodes,
          {type: 'Text', val: ' &am'},
          {type: 'Text', val: 'p; less</a>'},
        ],
      },
    },
  });
  assert.deepEqual(tocEntries(result.document), [['#topic', 'More & less']]);
  assert.equal(tags(result.document, 'a').length, 2);
  for (const body of [
    ':verbatim\n    One<br><img alt="&lt;picture&gt; &amp;amp;">' +
      '<script>Hidden</script><style>Hidden</style>' +
      '<template>Hidden</template><textarea>Hidden</textarea><title>Hidden</title>Two',
    '| One\n  br\n  img(alt="<picture> &amp;")\n  script.\n    Hidden\n  | Two',
  ]) {
    const projected = compile('toc\nh2#topic\n  ' + body);
    assert.deepEqual(tocEntries(projected.document), [
      ['#topic', 'One <picture> &amp;Two'],
    ]);
  }
  const boundary = compile('toc\nh2#topic &copy#(span ;)');
  assert.deepEqual(tocEntries(boundary.document), [['#topic', '©;']]);
});

test('TOC tokenization respects foreign content and HTML integration points', () => {
  for (const [body, expected] of [
    ['svg\n    title\n      b Bold', 'Bold'],
    ['svg\n    title\n      img(alt=Picture)', 'Picture'],
    ['| <svg><title>Chart <span>details</span></title></svg>', 'Chart details'],
    [
      ':verbatim\n    <svg><text>A<![CDATA[B < C & D]]>E</text></svg>',
      'AB < C & DE',
    ],
    [':verbatim\n    <math><mrow><![CDATA[1 < 2]]></mrow></math>', '1 < 2'],
    [':verbatim\n    A<![CDATA[hidden]]><title><b>Hidden</b></title>B', 'AB'],
    ['| <svg><title><title>Hidden</title>Visible</title></svg>', 'Visible'],
  ]) {
    const {document} = compile('toc\nh2#topic\n  ' + body);
    assert.deepEqual(tocEntries(document), [['#topic', expected]], body);
  }
});

test('equivalent raw and structured markup in an alternative gives the same TOC text', () => {
  const label =
    'Type <CODE class="first second" data-ex="1" enabled>sample</CODE>';
  const raw = compile("toc\nh2#topic <img alt='" + label + "'>");
  const mixed = compile(
    "toc\nh2#topic <img alt='Type #(CODE.first.second(data-ex=1 enabled) sample)'>",
  );
  assert.deepEqual(tocEntries(raw.document), [['#topic', label]]);
  assert.equal(mixed.html, raw.html);
});

test('compact SVG in a TOC alternative follows the final child list', () => {
  for (const [child, path] of [
    ['footnotes\n        n Unused', '<path />'],
    ['yield', '<path></path>'],
    ['//- invisible', '<path></path>'],
  ]) {
    const {html, document} = compile(
      "toc\nh2#a\n  | <img src=x alt='\n  svg\n    path\n      " +
        child +
        "\n  | '>",
    );
    const label = '<svg>' + path + '</svg>';
    assert.ok(html.includes("alt='" + label + "'"), html);
    assert.deepEqual(tocEntries(document), [['#a', label]]);
  }
});

test('TOC labels join only emitted lines of a reused footnote body', () => {
  for (const [line, expected] of [
    ['#(+empty)', 'a'],
    ['Visible', 'Visible'],
    ['Visible\n    Again', 'Visible Again'],
  ]) {
    const source =
      'footnotes\n  n\n    #(+empty)\n    ' + line + '\n    #(+empty)';
    const body = parse(lex(source)).nodes[0].definitions[0].block;
    const result = compile('mixin empty\n  block\ntoc\nh2#a\n  :body', {
      filters: {body: {type: 'syntax', filter: () => [body]}},
    });
    assert.deepEqual(tocEntries(result.document), [['#a', expected]]);
    const ast = parse(lex('mixin empty\n  block\ntoc\nh2#a'));
    ast.nodes.at(-1).block = body;
    assert.deepEqual(tocEntries(parseDocument(render(link.resolve(ast)))), [
      ['#a', expected],
    ]);
  }
});

test('reference alternatives join visible footnote lines before TOC extraction', () => {
  const prefix = 'mixin empty\n  block\nreferences\n  r /r Default\ntoc\n';
  for (const [line, expected] of [
    ['Visible', 'Visible'],
    ['A\n    #(+empty)\n    B', 'A B'],
    ['<&amp;\n    Again', '<&amp; Again'],
    ['#(+empty)', 'Default'],
  ]) {
    for (const nested of [false, true]) {
      const source =
        'footnotes\n  n\n    #(+empty)\n    ' + line + '\n    #(+empty)';
      function image() {
        const node = parse(lex('h2#a ![r]')).nodes[0].block.nodes[0];
        const body = parse(lex(source)).nodes[0].definitions[0].block;
        node.block = nested ? {type: 'Block', nodes: [body]} : body;
        return node;
      }
      const tree = parse(lex(prefix + 'h2#a'));
      tree.nodes.at(-1).block.nodes.push(image());
      const staged = parseDocument(render(link.resolve(tree)));
      const generated = compile(prefix + 'h2#a\n  :image', {
        filters: {image: {type: 'syntax', filter: () => [image()]}},
      });
      for (const document of [staged, generated.document]) {
        assert.equal(tags(document, 'img')[0].attribs.alt, expected);
        assert.deepEqual(tocEntries(document), [['#a', expected]]);
      }
    }
  }
});

test('mixins preserve deferred joins when inserting label content', () => {
  for (const [lines, expected] of [
    ['#(+empty)', 'Default'],
    ['A\n    #(+empty)\n    B', 'A B'],
  ]) {
    for (const placement of ['declaration', 'slot', 'mixed', 'given']) {
      const slots =
        placement === 'mixed'
          ? 'block title\n  block'
          : placement === 'given'
          ? 'block title\n  given title\n    p base'
          : 'block';
      const doc = parse(
        lex(
          'mixin empty\n  block\nmixin label\n  ' +
            slots +
            '\nreferences\n  r /r Default\ntoc\nh2#a ![r]',
        ),
      );
      const body = parse(
        lex('footnotes\n  n\n    #(+empty)\n    ' + lines + '\n    #(+empty)'),
      ).nodes[0].definitions[0].block;
      const call = parse(
        lex(placement === 'given' ? '+label\n  block title' : '+label'),
      );
      doc.nodes.at(-1).block.nodes[0].block = call;
      if (placement === 'declaration') doc.nodes[1].block = body;
      else if (placement === 'given') doc.nodes[1].block.nodes[1].block = body;
      else call.nodes[0].block = body;

      const document = parseDocument(render(link.resolve(doc)));
      assert.equal(tags(document, 'img')[0].attribs.alt, expected, placement);
      assert.deepEqual(tocEntries(document), [['#a', expected]], placement);
    }
  }
});

test('a marked caller block still supplies named and unnamed slots separately', () => {
  const doc = parse(
    lex(
      'mixin empty\n  block\nmixin label\n  block title\n    p Fallback\n  block\n+label\n  block title\n    p Header',
    ),
  );
  const body = parse(
    lex('footnotes\n  n\n    #(+empty)\n    A\n    #(+empty)\n    B'),
  ).nodes[0].definitions[0].block;
  const call = doc.nodes.at(-1);
  // A separator inside an ordinary nested Block is literal text. Moving it
  // up into the footnote body would discard the trailing space.
  body.nodes.push({type: 'Block', nodes: [{...body.nodes[1]}]});
  body.nodes.unshift(...call.block.nodes);
  call.block = body;
  for (const input of [doc, link.resolve(doc)]) {
    assert.equal(render(input), '<p>Header</p>A B ');
  }
});

test('only loose content rejects a named-only caller with deferred joins', () => {
  const doc = parse(
    lex(
      'mixin pair\n  block x\n  block y\n+pair\n  block x\n    | X\n  block y\n    | Y',
    ),
  );
  const call = doc.nodes.at(-1);
  const lines = parse(lex('footnotes\n  n\n    A\n    B')).nodes[0]
    .definitions[0].block;
  [lines.nodes[0], lines.nodes[2]] = call.block.nodes;
  call.block = lines;
  const stages = [render, (ast) => render(link.resolve(ast))];
  for (const stage of stages) assert.equal(stage(doc), 'XY');
  lines.nodes[1] = {type: 'Block', nodes: [lines.nodes[1]]};
  for (const stage of stages)
    assert.throws(() => stage(doc), {
      code: 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
    });
});

test('discarded image lines leave no loose content in a named-only call', () => {
  const image = parse(lex('p ![r]')).nodes[0].block.nodes[0];
  const call = parse(lex('+label')).nodes[0];
  call.block = parse(
    lex('footnotes\n  n\n    ^[x]\n    ^[y]'),
  ).nodes[0].definitions[0].block;
  image.block.nodes.push(call);
  const {document} = compile(
    'mixin label\n  block title\nreferences\n  r /r Default\ntoc\nh2#section\n  :image',
    {filters: {image: {type: 'syntax', filter: () => [image]}}},
  );
  assert.equal(tags(document, 'img')[0].attribs.alt, 'Default');
  assert.deepEqual(tocEntries(document), [['#section', 'Default']]);
});

test('mixed slots keep ordinary nested caller content literal in marked bodies', () => {
  const lines = (value) =>
    parse(lex('footnotes\n  n\n    ' + value)).nodes[0].definitions[0].block;
  const block = (...nodes) => ({type: 'Block', nodes});
  for (const named of ['', 'block title\n  ']) {
    for (const wrapped of [false, true]) {
      const doc = parse(lex('mixin m\n  ' + named + 'block\n+m'));
      const [decl, call] = doc.nodes;
      const body = lines('Prefix');
      body.nodes.push(...decl.block.nodes);
      decl.block = body;
      const sep = lines('A\n    B').nodes[1];
      call.block = block(wrapped ? block(sep) : sep);
      for (const tree of [doc, link.resolve(doc)]) {
        assert.equal(render(tree), wrapped ? 'Prefix ' : 'Prefix');
      }
    }
  }
});

test('direct and linked mixin insertions agree on immediate line joins', () => {
  const read = (value) => parse(lex(value));
  const lines = (value) =>
    read('footnotes\n  n\n    ' + value).nodes[0].definitions[0].block;
  for (const site of ['declaration', 'caller', 'given', 'named']) {
    for (const wrapped of [false, true]) {
      const body =
        site === 'named'
          ? 'block slot'
          : site === 'given'
          ? 'block slot\n  given slot\n    p base'
          : 'block';
      const doc = read('mixin gap\n  ' + body + '\nh2#a');
      const heading = doc.nodes.at(-1);
      heading.block = lines('#(+gap)end\n    next');
      const call = heading.block.nodes[0];
      const sep = lines('A\n    B').nodes[1];
      const nodes = [wrapped ? {type: 'Block', nodes: [sep]} : sep];
      if (site === 'declaration') doc.nodes[0].block.nodes = nodes;
      if (site === 'caller') call.block = {type: 'Block', nodes};
      if (site === 'given' || site === 'named') {
        call.block = read('+gap\n  block slot').nodes[0].block;
        if (site === 'named') call.block.nodes[0].nodes = nodes;
        else doc.nodes[0].block.nodes[1].block.nodes = nodes;
      }
      const expected = '<h2 id="a">' + (wrapped ? ' ' : '') + 'end next</h2>';
      assert.equal(render(link.resolve(doc)), expected, site);
      assert.equal(render(doc), expected, site);
    }
  }
});

test('TOC comment projection reads only block comment children', () => {
  for (const type of ['Comment', 'BlockComment']) {
    const ast = parse(lex('toc\nh2#title'));
    const comment = {type, buffer: true, val: 'kept'};
    if (type === 'BlockComment')
      comment.block = {type: 'Block', nodes: [{type: 'Text', val: ' child'}]};
    else
      Object.defineProperty(comment, 'block', {
        get() {
          assert.fail('leaf metadata');
        },
      });
    ast.nodes[1].block.nodes = [
      {type: 'Text', val: "<img alt='L"},
      comment,
      {type: 'Text', val: "R'>"},
    ];
    const html = render(link.resolve(ast));
    const text = type === 'BlockComment' ? 'kept child' : 'kept';
    const label = 'L<!--' + text + '-->R';
    assert.ok(html.includes("alt='" + label + "'"));
    assert.deepEqual(tocEntries(parseDocument(html)), [['#title', label]]);
  }
});

test('footnote boundaries are invisible even inside an alternative or CDATA', () => {
  for (const [body, expected] of [
    ["<img src=x alt='A^[n]B'>", 'AB'],
    ['<img src=x alt=A^[n]B>', 'AB'],
    ['<img src=x alt="\ue000^[n]&#xe001;^[n]&#xe000;">', '\ue000\ue001\ue000'],
    [String.raw`<svg><text><\![CDATA[A^[n]B]]></text></svg>`, 'AB'],
    ['&am^[n]p;', '&amp;'],
    ["<img src=x alt='&am^[n]p;'>", '&amp;'],
    [
      "<img src=x alt='<!---->^[n]&lt;!--a--&gt;^[n]<!--b-->'>",
      '<!----><!--a--><!--b-->',
    ],
  ]) {
    const {document} = compile('toc\nh2#a ' + body + '\nfootnotes\n  n Note');
    assert.deepEqual(tocEntries(document), [['#a', expected]], body);
  }
});

test('TOC labels keep text contiguous across discarded source and empty yields', () => {
  for (const omitted of [
    '//- discarded',
    '//- discarded\n    i Hidden',
    'yield',
    'footnotes\n    note Unused',
    'references\n    r /unused',
  ]) {
    for (const [before, after, expected] of [
      ['&am', 'p;', '&'],
      ['<em', '>Joined</em>', 'Joined'],
    ]) {
      const result = compile(
        'toc\nh2#topic\n  | ' + before + '\n  ' + omitted + '\n  | ' + after,
      );
      assert.deepEqual(tocEntries(result.document), [['#topic', expected]]);
      assert.equal(
        DomUtils.textContent(tags(result.document, 'h2')[0]),
        expected,
      );
    }
  }
  for (const buffered of ['// kept', '// kept\n    i Comment content']) {
    const result = compile(
      'toc\nh2#topic\n  | &am\n  ' + buffered + '\n  | p;',
    );
    assert.deepEqual(tocEntries(result.document), [['#topic', '&amp;']]);
    assert.equal(DomUtils.textContent(tags(result.document, 'h2')[0]), '&amp;');
  }
});

test('TOC line breaks preserve HTML text boundaries without spacing adjacent inline elements', () => {
  for (const name of ['br', 'BR', 'Br']) {
    const result = compile(`toc\nh2#heading First#(${name})Second`);
    assert.deepEqual(tocEntries(result.document), [
      ['#heading', 'First Second'],
    ]);
  }
  for (const [source, expected] of [
    ['h2#heading #(span First)#(span Second)', 'FirstSecond'],
    ['h2#heading First #(br) Second', 'First   Second'],
    ['h2#heading First\n  svg\n    br\n  | Second', 'FirstSecond'],
    [
      'h2#heading First\n  svg\n    foreignObject\n      br\n  | Second',
      'First Second',
    ],
  ]) {
    assert.deepEqual(tocEntries(compile('toc\n' + source).document), [
      ['#heading', expected],
    ]);
  }
});

test('static InterpolatedTag elements share Tag document semantics', () => {
  const source = [
    'toc',
    'H2#heading Text #(IMG(ALT="<literal> &amp;"))',
    'p#same One',
    'p#same Two',
    'IMG',
    'div#footnote-a',
    'div#footnote-reference-a',
    'p ^[a]',
    'footnotes',
    '  a Note',
  ].join('\n');
  const expected = compile(source);
  assert.deepEqual(
    expected.warnings.map((w) => w.code),
    ['PUGNEUM:DUPLICATE_ID', 'PUGNEUM:IMG_WITHOUT_ALT'],
  );
  for (const syntaxFilter of [false, true]) {
    const ast = walk(parse(lex(source)), (node, replace) => {
      if (node.type === 'Tag') {
        const {name, ...fields} = node;
        replace.revisit({...fields, type: 'InterpolatedTag', expr: name});
      }
    });
    let actual;
    if (syntaxFilter) {
      actual = compile(':static\n  ignored', {
        filters: {static: {type: 'syntax', filter: () => ast.nodes}},
      });
    } else {
      const warnings = [];
      const resolved = link.resolve(ast, {warnings});
      let preserved = 0;
      walk(resolved, (node) => {
        if (node.type === 'InterpolatedTag') preserved++;
      });
      assert.equal(preserved, 8);
      actual = {html: render(resolved), warnings};
    }
    assert.equal(actual.html, expected.html);
    assert.deepEqual(
      actual.warnings.map((w) => w.code),
      expected.warnings.map((w) => w.code),
    );
  }
  assert.deepEqual(tocEntries(expected.document), [
    ['#heading', 'Text <literal> &amp;'],
  ]);
  assert.match(
    expected.html,
    /href="#footnote-a-2" id="footnote-reference-a-2"/,
  );
});

test('TOC literal image alternatives and ID fallbacks retain their visible text', () => {
  for (const literal of ['<literal>', '&amp;', 'a&b<c>']) {
    const {document, warnings} = compile(
      [
        'toc',
        `h2#image Before &amp; #(img(alt="${literal}")) &lt;after&gt;`,
        `h2(id="${literal}")`,
      ].join('\n'),
    );
    assert.deepEqual(tocEntries(document), [
      ['#image', `Before & ${literal} <after>`],
      ['#' + literal, literal],
    ]);
    assert.deepEqual(warnings, []);
    assert.equal(tags(document, 'nav')[0].children[0].children.length, 2);
  }
  const reference = compile(
    'references\n  picture /picture.png\np ![picture <literal> &amp;]',
  );
  assert.equal(
    tags(reference.document, 'img')[0].attribs.alt,
    '<literal> &amp;',
  );
});

test('footnote ID allocation preserves the container document context', () => {
  for (const container of ['div', 'template', 'textarea']) {
    const source = `p ^[a]\n${container}\n  footnotes\n    a #(span#footnote-reference-a test)`;
    const {html} = compile(source);
    const live = container === 'div';
    assert.match(
      html,
      new RegExp(
        `id="footnote-reference-a${live ? '-2' : ''}" role="doc-noteref"`,
      ),
    );
    assert.match(html, /<span id="footnote-reference-a">test<\/span>/);
  }
});

test('projected footnotes include their generated wrapper namespace transitions', () => {
  for (const child of ['mglyph', 'malignmark']) {
    const heading = compile(
      'toc\np ^[note]\nmath\n  mtext\n    footnotes\n      note #(' +
        child +
        ' #(h2#topic Heading))',
    );
    assert.deepEqual(tocEntries(heading.document), [['#topic', 'Heading']]);
    assert.ok(
      !heading.warnings.some((warning) => warning.code === 'PUGNEUM:EMPTY_TOC'),
    );
    const stored = compile(
      'p ^[note]\nmath\n  mtext\n    footnotes\n      note #(' +
        child +
        ' #(template #(span#footnote-reference-note Stored)))',
    );
    assert.match(
      stored.html,
      /id="footnote-reference-note" role="doc-noteref"/,
    );
    assert.doesNotMatch(stored.html, /id="footnote-reference-note-2"/);
  }
});

test('mixin-produced comment content stays local before document registration', () => {
  for (const [body, local] of [
    ['p ^[note]', '<p>^[note]</p>'],
    ['p @[missing Label]', '<p>Label</p>'],
    ['p ![missing alt]', '<p>alt</p>'],
    ['toc', ''],
    ['footnotes\n  note Hidden', ''],
    ['references\n  missing /hidden', ''],
  ]) {
    const source =
      'mixin hidden\n' +
      body
        .split('\n')
        .map((line) => '  ' + line)
        .join('\n') +
      '\n// comment\n  #(+hidden)\np visible\nfootnotes\n  note Note';
    const {html, warnings} = compile(source);
    assert.equal(html, '<!-- comment' + local + '--><p>visible</p>');
    assert.deepEqual(
      warnings.map((warning) => warning.code),
      ['PUGNEUM:UNUSED_FOOTNOTE'],
    );
  }
});

test('TOC and author ID reservation exclude unused footnotes', () => {
  const dead = compile('toc\nfootnotes\n  dead #(h2#dead Dead)');
  assert.equal(dead.html, '');
  assert.deepEqual(
    dead.warnings.map((w) => w.code),
    ['PUGNEUM:EMPTY_TOC', 'PUGNEUM:UNUSED_FOOTNOTE'],
  );

  for (const reached of [false, true]) {
    const result = compile(
      [
        'p ^[a]' + (reached ? '^[b]' : ''),
        'footnotes',
        '  a Note',
        '  b #(span#footnote-a ID) #(span#footnote-reference-a ID)',
      ].join('\n'),
    );
    const reference = tags(result.document, 'a').find(
      (a) => a.attribs.role === 'doc-noteref',
    );
    const suffix = reached ? '-2' : '';
    assert.equal(reference.attribs.href, '#footnote-a' + suffix);
    assert.equal(reference.attribs.id, 'footnote-reference-a' + suffix);
    assert.deepEqual(
      result.warnings.map((w) => w.code),
      reached ? [] : ['PUGNEUM:UNUSED_FOOTNOTE'],
    );
  }
});

test('TOC follows live footnote order at their document position without markers', () => {
  for (const transitive of [false, true]) {
    const {document, warnings} = compile(
      [
        'toc',
        'h2#before Before',
        'p ^[b]' + (transitive ? '' : '^[a]'),
        'footnotes',
        '  a #(h2#a Alpha^[b])',
        '  b #(h2#b Beta^[a])',
        '  dead #(h2#dead Dead)',
        'h2#after After',
      ].join('\n'),
    );
    const expected = [
      ['#before', 'Before'],
      ['#b', 'Beta'],
      ['#a', 'Alpha'],
      ['#after', 'After'],
    ];
    assert.deepEqual(tocEntries(document), expected);
    const headings = tags(document, 'h2').map((h) => '#' + h.attribs.id);
    assert.deepEqual(
      headings,
      expected.map(([id]) => id),
    );
    assert.deepEqual(
      warnings.map((w) => w.code),
      ['PUGNEUM:UNUSED_FOOTNOTE'],
    );
  }
});

test('only reached footnote TOCs participate in document resolution', () => {
  for (const reached of [false, true]) {
    const source = [
      'h2#live Live',
      ...(reached ? ['p ^[a]'] : []),
      'footnotes',
      '  a #(toc)',
    ].join('\n');
    // Inline tag interpolation parses a tag named toc. Exercise the supported
    // public AST with a real document TOC in the deferred body instead.
    const ast = walk(parse(lex(source)), (node, replace) => {
      if (node.type === 'Tag' && node.name === 'toc') {
        replace.final({type: 'Toc', line: node.line, column: node.column});
      }
    });
    const warnings = [];
    const html = render(link(ast, {warnings}));
    const result = {document: parseDocument(html), warnings};
    assert.deepEqual(
      tocEntries(result.document),
      reached ? [['#live', 'Live']] : [],
    );
    assert.deepEqual(
      result.warnings.map((w) => w.code),
      reached ? [] : ['PUGNEUM:UNUSED_FOOTNOTE'],
    );
  }
});
