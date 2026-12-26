'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {parseDocument, DomUtils} = require('htmlparser2');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const link = require('pugneum-linker');
const render = require('pugneum-renderer');
const filter = require('pugneum-filterer');
const walk = require('pugneum-walker');
const pg = require('../');

function compile(source, options = {}) {
  const warnings = [];
  const html = pg.render(source, {...options, warnings});
  return {html, warnings, document: parseDocument(html)};
}

function* linkBoth(create) {
  yield link(create());
  yield link.resolve(link.assemble(create()));
}

function compileAst(ast) {
  const warnings = [];
  const options = {warnings};
  filter(ast, {}, options);
  const html = render(link.resolve(ast, options), options);
  return {html, warnings, document: parseDocument(html)};
}

function imageAlternative(body) {
  const ast = parse(lex('references\n  pic /p\n| ![pic]'));
  ast.nodes[1].block = body;
  return compileAst(ast);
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
    return imageAlternative(parse(lex(body)));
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

test('all ordinary spaces between shorthand fields are separators', () => {
  for (const first of ['term', '"term"', "'term'"]) {
    const content = '(' + first + '    one  two  )';
    assert.equal(
      pg.render('p @' + content + ' !' + content + ' ?' + content),
      '<p><a href="term">one  two  </a> <img src="term" alt="one  two  "> <abbr title="one  two  ">term</abbr></p>',
    );
  }
  assert.equal(
    pg.render('p !(/x   \talt)'),
    '<p><img src="/x" alt="\talt"></p>',
  );
  const source = 'p.\r\n  @(/x    \r\n    *(Label)  ) end';
  const text = parse.expandInline(lex(source)).filter((t) => t.type === 'text');
  assert.deepEqual(
    text.map(({val, loc}) => [val, loc.start.line, loc.start.column]),
    [
      ['Label', 3, 7],
      ['  ', 3, 13],
      [' end', 3, 16],
    ],
  );
});

test('resource padding alone does not become an explicit link label', () => {
  for (const resource of ['/report', '"/report"', "'/report'"]) {
    for (const padding of ['', ' ', '  ', '   ']) {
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
  assert.equal(DomUtils.textContent(tags(rich.document, 'a')[0]), 'Label  ');
  assert.equal(tags(rich.document, 'strong').length, 1);
  const nonSeparator = compile('p @(/report \u00a0)');
  assert.equal(
    DomUtils.textContent(tags(nonSeparator.document, 'a')[0]),
    '\u00a0',
  );
});

test('literal display text retains its value when projected into an image alternative', () => {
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
      'p ^[live]',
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
    const ast = parse(lex(source));
    if (image) ast.nodes.splice(3, 0, node);
    else ast.nodes[1].block.nodes.push(node);
    const result = compileAst(ast);
    assert.deepEqual(tocEntries(result.document), [
      ['#shown', image ? 'Visible' : 'Visible[1]'],
    ]);
    assert.ok(!result.html.includes('#ghost'));
    assert.deepEqual(
      result.warnings.map((w) => w.code),
      ['PUGNEUM:UNUSED_FOOTNOTE'],
    );
    if (image)
      assert.equal(tags(result.document, 'img')[0].attribs.alt, 'Icon label');
  }
});

test('bang blocks keep literal text, with normal attributes and HTML escaping', () => {
  const source = [
    'mixin example(name)',
    '  pre(data-name="#{name}")!',
    '    *(bold) #{name} ^[missing] \\@(url) #(em',
    '      :table <b>&',
    '+example(test)',
    'style!',
    '  /* #{name} < & */',
    'pre!',
    'p.',
    '  *(bold) !(/icon alt)',
  ].join('\n');
  assert.equal(
    pg.render(source),
    '<pre data-name="test">*(bold) #{name} ^[missing] \\@(url) #(em\n' +
      '  :table &lt;b&gt;&amp;</pre><style>/* #{name} < & */</style><pre></pre>' +
      '<p><strong>bold</strong> <img src="/icon" alt="alt"></p>',
  );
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

test('only HTML noscript content is omitted from TOC headings and labels', () => {
  const fallback = compile('toc\nNOSCRIPT\n  h2(id="api:v2") Fallback');
  assert.deepEqual(
    fallback.warnings.map((w) => w.code),
    ['PUGNEUM:EMPTY_TOC'],
  );
  assert.equal(
    fallback.html,
    '<NOSCRIPT><h2 id="api:v2">Fallback</h2></NOSCRIPT>',
  );

  const result = compile(
    'toc\nh1#map Map\n  noscript Alternative\nsvg\n  noscript\n    foreignObject\n      h2#live Live',
  );
  assert.deepEqual(tocEntries(result.document), [
    ['#map', 'Map'],
    ['#live', 'Live'],
  ]);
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

test('TOC labels read literal text and structured elements without interpreting markup', () => {
  const markup = '<a id="learn" href="/more">More &amp; less</a>';
  for (const body of ['| ' + markup, ':text\n    ' + markup]) {
    const result = compile('toc\nh2#topic\n  ' + body);
    assert.deepEqual(tocEntries(result.document), [['#topic', markup]]);
    assert.equal(tags(result.document, 'a').length, 1);
    assert.equal(DomUtils.textContent(tags(result.document, 'h2')[0]), markup);
  }
  const result = compile('toc\nh2#topic\n  a#learn(href="/more") More & less');
  assert.deepEqual(tocEntries(result.document), [['#topic', 'More & less']]);
  assert.equal(tags(result.document, 'a').length, 2);
  assert.ok(result.html.endsWith('<h2 id="topic">' + markup + '</h2>'));
});

test('only HTML filters contributing to a TOC label fail, at the filter site', () => {
  const filters = {badge: {type: 'html', filter: () => '<span>Beta</span>'}};
  const options = {filename: 'guide.pg', filters, read: () => 'Beta'};
  for (const [source, line, column] of [
    ['toc\nh2#install\n  :badge', 3, 3],
    ['toc\nh2#install Install\n  em\n    :badge', 4, 5],
    ['mixin new\n  :badge\ntoc\nh2#install\n  +new', 2, 3],
    ['toc\nh2#install\n  :badge:text\n    Text', 3, 3],
    ['toc\nh2#install\n  include:badge:text badge.txt', 3, 10],
  ]) {
    assert.throws(() => compile(source, options), {
      code: 'PUGNEUM:HTML_FILTER_IN_TOC',
      filename: 'guide.pg',
      line,
      column,
    });
  }
  for (const source of [
    'h2#install Install\n  :badge',
    'toc\nh2 Install\n  :badge',
  ])
    assert.ok(compile(source, options).html.includes('<span>Beta</span>'));
  const hidden = compile(
    'toc\nh2#install Install\n  template\n    :badge',
    options,
  );
  assert.deepEqual(tocEntries(hidden.document), [['#install', 'Install']]);
});

test('TOC labels retain alternatives and skip stored HTML content', () => {
  const result = compile(
    [
      'toc',
      'h2#topic One',
      '  br',
      '  img(alt="<picture> &amp;")',
      '  script Hidden',
      '  style Hidden',
      '  template Hidden',
      '  textarea Hidden',
      '  title Hidden',
      '  | Two',
    ].join('\n'),
  );
  assert.deepEqual(tocEntries(result.document), [
    ['#topic', 'One <picture> &amp;Two'],
  ]);
  const boundary = compile('toc\nh2#topic &copy#(span ;)');
  assert.deepEqual(tocEntries(boundary.document), [['#topic', '&copy;']]);
});

test('TOC labels respect foreign content and HTML integration points', () => {
  for (const [body, expected] of [
    ['svg\n    title\n      b Bold', 'Bold'],
    ['svg\n    title\n      img(alt=Picture)', 'Picture'],
    ['svg\n    title Chart #(span details)', 'Chart details'],
    ['svg\n    text AB < C & DE', 'AB < C & DE'],
    ['math\n    mrow 1 < 2', '1 < 2'],
    ['svg\n    title\n      title Hidden\n      | Visible', 'Visible'],
  ]) {
    const {document} = compile('toc\nh2#topic\n  ' + body);
    assert.deepEqual(tocEntries(document), [['#topic', expected]], body);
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
    for (const tree of linkBoth(() => {
      const body = parse(lex(source)).nodes[0].definitions[0].block;
      const ast = parse(lex('mixin empty\n  block\ntoc\nh2#a'));
      ast.nodes.at(-1).block = body;
      return ast;
    }))
      assert.deepEqual(tocEntries(parseDocument(render(tree))), [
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
      const document = parseDocument(render(link.resolve(tree)));
      assert.equal(tags(document, 'img')[0].attribs.alt, expected);
      assert.deepEqual(tocEntries(document), [['#a', expected]]);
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
  for (const tree of linkBoth(() => {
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
    return doc;
  })) {
    assert.equal(render(tree), '<p>Header</p>A B ');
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
  assert.equal(render(link.resolve(structuredClone(doc))), 'XY');
  lines.nodes[1] = {type: 'Block', nodes: [lines.nodes[1]]};
  assert.throws(() => link.resolve(doc), {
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
  const ast = parse(
    lex(
      'mixin label\n  block title\nreferences\n  r /r Default\ntoc\nh2#section',
    ),
  );
  ast.nodes.at(-1).block.nodes.push(image);
  const {document} = compileAst(ast);
  assert.equal(tags(document, 'img')[0].attribs.alt, 'Default');
  assert.deepEqual(tocEntries(document), [['#section', 'Default']]);
});

test('mixed slots keep ordinary nested caller content literal in marked bodies', () => {
  const lines = (value) =>
    parse(lex('footnotes\n  n\n    ' + value)).nodes[0].definitions[0].block;
  const block = (...nodes) => ({type: 'Block', nodes});
  for (const named of ['', 'block title\n  ']) {
    for (const wrapped of [false, true]) {
      for (const tree of linkBoth(() => {
        const doc = parse(lex('mixin m\n  ' + named + 'block\n+m'));
        const [decl, call] = doc.nodes;
        const body = lines('Prefix');
        body.nodes.push(...decl.block.nodes);
        decl.block = body;
        const sep = lines('A\n    B').nodes[1];
        call.block = block(wrapped ? block(sep) : sep);
        return doc;
      })) {
        assert.equal(render(tree), wrapped ? 'Prefix ' : 'Prefix');
      }
    }
  }
});

test('combined and staged mixin insertions agree on immediate line joins', () => {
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
      for (const tree of linkBoth(() => {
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
        return doc;
      })) {
        assert.equal(
          render(tree),
          '<h2 id="a">' + (wrapped ? ' ' : '') + 'end next</h2>',
          site,
        );
      }
    }
  }
});

test('TOC labels omit both kinds of comments', () => {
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
      {type: 'Text', val: 'L'},
      comment,
      {type: 'Text', val: 'R'},
    ];
    const html = render(link.resolve(ast));
    const text = type === 'BlockComment' ? 'kept child' : 'kept';
    const label = 'L<!--' + text + '-->R';
    assert.ok(html.includes(label));
    assert.deepEqual(tocEntries(parseDocument(html)), [['#title', 'LR']]);
  }
});

test('TOC labels show footnote numbers without changing adjacent text', () => {
  for (const [body, expected] of [
    ['A^[n]B', 'A[1]B'],
    ['^[n] ^[n]', '[1] [1]'],
    ['\ue000^[n]\ue001^[n]\ue000', '\ue000[1]\ue001[1]\ue000'],
    ['&am^[n]p;', '&am[1]p;'],
    ['<b>^[n]</b>', '<b>[1]</b>'],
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
      ['&am', 'p;', '&amp;'],
      ['<em', '>Joined</em>', '<em>Joined</em>'],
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

test('inline images contribute alt text to headings and preserve document IDs', () => {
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
        `h2#image Before & #(img(alt="${literal}")) <after>`,
        'h2(id="café-2")',
      ].join('\n'),
    );
    assert.deepEqual(tocEntries(document), [
      ['#image', `Before & ${literal} <after>`],
      ['#café-2', 'café-2'],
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

test('HTML templates have independent TOCs at each nesting level', () => {
  const {document, warnings} = compile(
    [
      'toc',
      'h2#page Page',
      'TEMPLATE',
      '  toc',
      '  h2#outer Outer',
      '  noscript: h2#fallback Hidden',
      '  template',
      '    toc',
      '    h3#inner Inner',
      '  h3#more More',
      'template',
      '  h2(id="x:y") No TOC here',
      'template',
      '  toc',
    ].join('\n'),
  );
  assert.deepEqual(
    tags(document, 'nav').map((nav) =>
      tags(nav, 'a').map((a) => a.attribs.href),
    ),
    [['#page'], ['#outer', '#more'], ['#inner']],
  );
  assert.deepEqual(
    warnings.map((w) => w.code),
    ['PUGNEUM:EMPTY_TOC'],
  );
  assert.throws(() => compile('template\n  toc\n  h2(id="x:y") Local'), {
    code: 'PUGNEUM:INVALID_TOC_ID',
    line: 3,
  });
});

test('only HTML template elements start a new scope at integration points', () => {
  const {document} = compile(
    [
      'svg',
      '  template',
      '    toc',
      '    foreignObject: h2#page On page',
      '  foreignObject',
      '    template',
      '      toc',
      '      h2#local In template',
    ].join('\n'),
  );
  assert.deepEqual(tocEntries(document), [
    ['#page', 'On page'],
    ['#local', 'In template'],
  ]);
});

test('TOCs share the numbers in their headings without creating references', () => {
  const {document} = compile(
    'toc\ntoc\nh2#delivery ^[a] ^[b]\ntemplate\n  toc\n  h2#more More^[b]\nfootnotes\n  b Second\n  a First',
  );
  assert.deepEqual(tocEntries(document), [
    ['#delivery', '[1] [2]'],
    ['#delivery', '[1] [2]'],
    ['#more', 'More[2]'],
  ]);
  assert.equal(
    tags(document, 'a').filter((a) => a.attribs.role === 'doc-backlink').length,
    2,
  );
});

test('template references without a local list share page numbering and omit inert backlinks', () => {
  const {document, warnings} = compile(
    [
      'template',
      '  p Details^[shipping] ^[rates]',
      'p Read^[terms] and see^[shipping]',
      'footnotes',
      '  terms Terms',
      '  rates Rates',
      '  shipping Shipping',
    ].join('\n'),
  );
  assert.deepEqual(
    tags(document, 'sup').map((sup) => DomUtils.textContent(sup)),
    ['[1]', '[2]', '[3]', '[1]'],
  );
  assert.deepEqual(
    tags(document, 'li').map((li) => li.attribs.id),
    ['footnote-shipping', 'footnote-rates', 'footnote-terms'],
  );
  assert.deepEqual(
    tags(document, 'a').map((a) => [a.attribs.href, a.attribs.id]),
    [
      ['#footnote-shipping', undefined],
      ['#footnote-rates', undefined],
      ['#footnote-terms', 'footnote-reference-terms'],
      ['#footnote-shipping', 'footnote-reference-shipping'],
      ['#footnote-reference-shipping', undefined],
      ['#footnote-reference-terms', undefined],
    ],
  );
  assert.deepEqual(warnings, []);
});

test('local footnotes belong to the template instance, even through mixin slots and nested templates', () => {
  const {document, warnings} = compile(
    [
      'references',
      '  docs /docs Docs',
      'mixin card(label)',
      '  template',
      '    toc',
      '    block',
      '    template: p Nested^[shipping]',
      '    footnotes',
      '      shipping #(h2#info #{label}) @[docs] ^[rates]',
      '      rates Local rates',
      'p Page^[shipping]',
      '+card(First)',
      '  p#template-1-footnote-reference-shipping Local^[shipping]',
      '+card(Second)',
      '  p Local^[shipping]',
      'div#template-3-footnote-shipping',
      'footnotes',
      '  shipping Main page',
    ].join('\n'),
  );
  assert.deepEqual(warnings, []);
  assert.deepEqual(tocEntries(document), [
    ['#info', 'First'],
    ['#info', 'Second'],
  ]);
  assert.deepEqual(
    tags(document, 'li')
      .filter((li) => li.attribs.role)
      .map((li) => li.attribs.id),
    [
      'template-1-footnote-shipping',
      'template-1-footnote-rates',
      'template-3-footnote-shipping-2',
      'template-3-footnote-rates',
      'footnote-shipping',
    ],
  );
  const links = tags(document, 'a');
  assert.equal(links.filter((a) => a.attribs.href === '/docs').length, 2);
  assert.equal(
    links.filter((a) => a.attribs.href === '#template-1-footnote-shipping')
      .length,
    2,
  );
  assert.ok(
    links.some(
      (a) => a.attribs.href === '#template-1-footnote-reference-shipping-2',
    ),
  );
  assert.deepEqual(
    tags(document, 'sup').map((sup) => DomUtils.textContent(sup)),
    ['[1]', '[1]', '[1]', '[2]', '[1]', '[1]', '[2]'],
  );
});

test('a template in a reached note expands only its own reached definitions', () => {
  const {document, warnings} = compile(
    [
      'mixin card',
      '  template',
      '    toc',
      '    h2#local Local^[x]',
      '    footnotes',
      '      x Local note',
      '      dead @[missing]',
      'toc',
      'h1#page Page^[x]',
      'footnotes',
      '  x #(+card)',
    ].join('\n'),
  );
  assert.deepEqual(tocEntries(document), [
    ['#page', 'Page[1]'],
    ['#local', 'Local[1]'],
  ]);
  assert.deepEqual(
    tags(document, 'section').map((section) => section.attribs.role),
    ['doc-endnotes', 'doc-endnotes'],
  );
  assert.deepEqual(
    warnings.map((w) => w.code),
    ['PUGNEUM:UNUSED_FOOTNOTE'],
  );
});

test('a local list is a boundary even if empty or missing the requested name', () => {
  for (const source of [
    'p ^[a]\ntemplate\n  footnotes\n    a Private',
    'template\n  p ^[a]\n  footnotes\nfootnotes\n  a Public',
    'footnotes\n  a Public\ntemplate\n  p ^[a]\n  footnotes\n    b Other',
  ])
    assert.throws(() => compile(source), {code: 'PUGNEUM:UNDEFINED_FOOTNOTE'});
  assert.throws(() => compile('template\n  footnotes\n  footnotes'), {
    code: 'PUGNEUM:DUPLICATE_FOOTNOTES_BLOCK',
    line: 3,
  });
});

test('footnote ID allocation preserves the container document context', () => {
  for (const container of ['div', 'textarea']) {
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

test('TOC follows live footnote order and preserves marker numbers', () => {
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
      ['#b', 'Beta[2]'],
      ['#a', 'Alpha[1]'],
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
