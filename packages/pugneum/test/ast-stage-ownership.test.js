'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const link = require('pugneum-linker');
const pg = require('../');

const block = (...nodes) => ({type: 'Block', nodes});
const text = (val) => ({type: 'Text', val});

function renderAst(ast, warnings = []) {
  return require('pugneum-renderer')(link.resolve(ast, {warnings}), {warnings});
}

function imageDocument(source, body) {
  const ast = parse(lex(source + '\n| ![pic]'));
  ast.nodes.at(-1).block = body;
  return ast;
}

test('linker distinguishes an empty default from a missing or undefined default', () => {
  const source = 'mixin label(x)\n  p(title="#{x}") #{x}\n+label';
  for (const [parameter, expected] of [
    [{name: 'x'}, '<p></p>'],
    [{name: 'x', default: undefined}, '<p></p>'],
    [{name: 'x', default: ''}, '<p title=""></p>'],
  ]) {
    const ast = parse(lex(source));
    ast.nodes[0].args = [parameter];
    assert.equal(require('pugneum-renderer')(link.resolve(ast)), expected);
  }
});

test('nested linker calls use retained argument spelling only for an unchanged cooked value', () => {
  const source =
    'mixin inner(x)\n  p #{x}\nmixin outer(x)\n  +inner(placeholder)\n+outer(Value)';
  const symbol = Symbol.for('pugneum.mixinArgumentInterpolation');
  for (const [argument, expected] of [
    ['#{x}', '#{x}'],
    ['changed #{x}', 'changed Value'],
  ]) {
    for (const pipeline of [
      link,
      (tree) => link.resolve(link.assemble(load(tree, {lex, parse}))),
    ]) {
      const ast = parse(lex(source));
      const call = ast.nodes[1].block.nodes[0];
      call.args[0] = argument;
      Object.defineProperty(call.args, symbol, {
        value: [{value: '#{x}', source: '\\#{x}'}],
      });
      Object.defineProperty(
        call,
        Symbol.for('pugneum.attributeInterpolationSource'),
        {
          get() {
            assert.fail('read attribute provenance on a mixin call');
          },
        },
      );
      assert.equal(
        require('pugneum-renderer')(pipeline(ast)),
        '<p>' + expected + '</p>',
      );
    }
  }
});

test('malformed dependency records retain their containing source frame', () => {
  const filename = '/virtual/entry.pg',
    child = path.resolve('/virtual/child.pg');
  const source = 'include child.pg',
    childSource = 'p child text';
  const entry = parse(lex(source, {filename}), {filename});
  const dependency = parse(lex(childSource, {filename: child}), {
    filename: child,
  });
  dependency.nodes[0].attrs = [17];
  const options = {
    filename,
    source,
    lex,
    parse: () => dependency,
    sources: {[filename]: source, [child]: childSource},
    resolve: () => child,
    read: () => childSource,
  };
  const expected = {
    code: 'PUGNEUM:INVALID_AST',
    filename: child,
    line: 1,
    column: 1,
    source: childSource,
  };
  assert.throws(() => load(entry, options), expected);
  entry.nodes[0].file.ast = dependency;
  assert.throws(() => link.assemble(entry, options), expected);
  // The record's own coordinates are optional. Its containing tag supplies
  // them even for an invalid scalar inside an otherwise valid record.
  dependency.nodes[0].attrs = [{name: 'title', val: false}];
  assert.throws(() => load(entry, options), expected);
  assert.throws(() => link.assemble(entry, options), expected);
  const freshEntry = parse(lex(source, {filename}), {filename});
  delete dependency.nodes[0].filename;
  delete dependency.filename;
  assert.throws(() => load(freshEntry, options), expected);
  freshEntry.nodes[0].file.ast = dependency;
  freshEntry.nodes[0].file.fullPath = child;
  assert.throws(() => link.assemble(freshEntry, options), expected);
});

test('heading labels and image alternatives read only rendered syntax edges', () => {
  for (const image of [false, true]) {
    const span = {
      type: 'Tag',
      name: 'span',
      attrs: [],
      block: block(text('Visible')),
    };
    Object.defineProperty(span, 'nodes', {
      get() {
        assert.fail('read Tag application metadata');
      },
    });
    const result = image
      ? {type: 'ReferenceImage', name: 'pic', attrs: [], block: block(span)}
      : span;
    const ast = parse(lex(image ? 'references\n  pic /p' : 'toc\nh2#id'));
    if (image) ast.nodes.push(result);
    else ast.nodes[1].block.nodes.push(result);
    const html = renderAst(ast);
    assert.match(html, image ? /alt="Visible"/ : /href="#id">Visible<\/a>/);
  }
});

test('an empty transparent reference label uses its default without dropping authored markup', () => {
  function render(type, ...children) {
    const node = {type, name: 'ref', attrs: [], block: block(...children)};
    const ast = parse(lex('references\n  ref /target Readable'));
    ast.nodes.push(node);
    return renderAst(ast);
  }
  for (const type of ['ReferenceLink', 'ReferenceImage']) {
    assert.equal(render(type, block(block())), render(type));
    assert.match(render(type, block(block())), /Readable/);
    assert.doesNotMatch(render(type, block(text(''))), /Readable/);
  }
  assert.equal(
    render(
      'ReferenceLink',
      block({
        type: 'Tag',
        name: 'span',
        attrs: [],
        block: block(),
      }),
    ),
    '<a href="/target"><span></span></a>',
  );
});

test('a missing binding omits an image alternative through transparent blocks', () => {
  for (const grouped of [false, true]) {
    const variable = {type: 'Variable', name: 'x?'};
    const warnings = [];
    const source =
      'references\n  pic /p Default\nmixin image(x?)\n  block\n+image';
    const image = {
      type: 'ReferenceImage',
      name: 'pic',
      attrs: [],
      block: block(text('prefix'), grouped ? block(block(variable)) : variable),
    };
    const ast = parse(lex(source));
    ast.nodes[1].block = block(image);
    const html = renderAst(ast, warnings);
    assert.equal(html, '<img src="/p">');
    assert.deepEqual(
      warnings.map((w) => w.code),
      ['PUGNEUM:IMG_WITHOUT_ALT'],
    );
  }
});

test('reference label fallback follows substitutions and skips source-only comments', () => {
  for (const body of [
    'block',
    '//- source note\n  block',
    '//- source note\n    p hidden',
  ]) {
    const base = 'mixin silent\n  ' + body + '\nreferences\n  r /r Default\n';
    assert.equal(
      pg.render(base + 'p @[r #(+silent)]', {warnings: []}),
      '<p><a href="/r">Default</a></p>',
    );
    assert.equal(
      pg.render(base + '// note\n  p @[r #(+silent)]', {warnings: []}),
      pg.render(base + '// note\n  p @[r]', {warnings: []}),
    );
  }
  const visible = 'mixin label\n  | Kept\n// note\n  p @[r #(+label)]';
  assert.match(pg.render(visible, {warnings: []}), /p Kept/);
});

test('discarded image-label comments cannot consume mixin slots', () => {
  for (const named of [false, true]) {
    const slot = named
      ? {type: 'NamedBlock', name: 'absent', mode: 'replace', nodes: []}
      : {type: 'MixinBlock'};
    const body = {
      type: 'BlockComment',
      buffer: true,
      val: 'annotation',
      block: block(slot),
    };
    const image = {
      type: 'ReferenceImage',
      name: 'pic',
      attrs: [],
      block: block(body),
    };
    const source =
      'references\n  pic /p\nmixin card\n  block title\n+card\n' +
      (named ? '  block absent\n    p supplied' : '  p supplied');
    const ast = parse(lex(source));
    ast.nodes[1].block.nodes.push(image);
    assert.throws(() => renderAst(ast), {
      code: named
        ? 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'
        : 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
    });
  }
});

test('named-only image-label calls ignore discarded caller siblings', () => {
  const source = 'mixin label\n  block title\nreferences\n  pic /img';
  function compile(sibling) {
    const body = parse(
      lex('+label\n  ' + sibling + '\n  block title\n    | Visible'),
    );
    return renderAst(imageDocument(source, body));
  }
  for (const hidden of [
    '// note',
    '// note\n    +missing',
    'toc',
    '| ^[unused]',
  ]) {
    assert.equal(compile(hidden), '<img src="/img" alt="Visible">');
  }
  assert.throws(() => compile('p ordinary'), {
    code: 'PUGNEUM:UNEXPECTED_CONTENT_IN_NAMED_BLOCK_CALL',
  });
});

test('mixin declarations and calls in discarded image-label comments do not execute', () => {
  const source = 'mixin helper\n  p LIVE\nreferences\n  icon /img\n+helper';
  for (const hidden of ['mixin helper\n  p HIDDEN', '+missing']) {
    const comment = {
      type: 'BlockComment',
      buffer: true,
      val: 'hidden',
      block: parse(lex(hidden)),
    };
    const label = {
      type: 'ReferenceImage',
      name: 'icon',
      attrs: [],
      block: block(text('Label'), comment),
    };
    const ast = parse(lex(source));
    ast.nodes.splice(2, 0, label);
    assert.equal(renderAst(ast), '<img src="/img" alt="Label"><p>LIVE</p>');
  }
});

test('image alternatives and mixin slots follow the nested image namespace', () => {
  const tag = (name, child, attrs = []) => ({
    type: 'Tag',
    name,
    attrs,
    block: block(child),
  });
  const image = (child) => ({
    type: 'ReferenceImage',
    name: 'pic',
    attrs: [],
    block: block(child),
  });
  const root = 'references\n  pic /pic\n';
  for (const mode of ['html', 'svg', 'foreignObject']) {
    const nested = (body) => {
      const img = tag('img', body, [{name: 'alt', val: 'Nested label'}]);
      return mode === 'html'
        ? img
        : tag('svg', mode === 'svg' ? img : tag('foreignObject', img));
    };
    for (const supplied of [false, true]) {
      const source =
        root +
        'mixin outer(x?)\n  block\n+outer' +
        (supplied ? '(Visible)' : '');
      const warnings = [];
      const ast = parse(lex(source));
      ast.nodes[1].block = block(image(nested({type: 'Variable', name: 'x?'})));
      const html = renderAst(ast, warnings);
      assert.equal(
        html,
        mode === 'svg'
          ? supplied
            ? '<img src="/pic" alt="Visible">'
            : '<img src="/pic">'
          : '<img src="/pic" alt="Nested label">',
      );
      assert.equal(warnings.length, mode === 'svg' && !supplied ? 1 : 0);
    }
    const declaration = parse(lex('mixin label\n  block stable')).nodes[0];
    declaration.block.nodes.push(
      nested({type: 'NamedBlock', mode: 'replace', name: 'hidden', nodes: []}),
    );
    const call = parse(lex('+label\n  block hidden\n    | Visible')).nodes[0];
    const ast = parse(lex(root));
    ast.nodes.push(declaration, image(call));
    const compile = () => renderAst(ast);
    if (mode === 'svg')
      assert.equal(compile(), '<img src="/pic" alt="Visible">');
    else assert.throws(compile, {code: 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'});
  }
});

test('parameterized MathML annotation encoding selects image-label slots for each call', () => {
  const declaration = parse(lex('mixin label(encoding)\n  block stable'))
    .nodes[0];
  const tag = (name, child, attrs = []) => ({
    type: 'Tag',
    name,
    attrs,
    block: block(child),
  });
  declaration.block.nodes.push(
    tag(
      'math',
      tag(
        'annotation-xml',
        tag(
          'img',
          {type: 'NamedBlock', name: 'inside', mode: 'replace', nodes: []},
          [{name: 'alt', val: 'Nested label'}],
        ),
        [{name: 'encoding', val: '#{encoding}'}],
      ),
    ),
  );
  const call = (encoding, supply) => ({
    type: 'ReferenceImage',
    name: 'pic',
    attrs: [],
    block: block(
      parse(
        lex(
          '+label(' +
            encoding +
            ')' +
            (supply ? '\n  block inside\n    | Visible' : ''),
        ),
      ).nodes[0],
    ),
  });
  const render = (...calls) => {
    const ast = parse(lex('references\n  pic /pic'));
    ast.nodes.push(declaration, ...calls);
    return renderAst(ast);
  };
  assert.equal(
    render(call('text/html', false), call('application/xml', true)),
    '<img src="/pic" alt="Nested label"><img src="/pic" alt="Visible">',
  );
  assert.equal(
    render(call('application/xml', true), call('text/html', false)),
    '<img src="/pic" alt="Visible"><img src="/pic" alt="Nested label">',
  );
  assert.throws(
    () => render(call('application/xml', true), call('text/html', true)),
    {
      code: 'PUGNEUM:UNEXPECTED_NAMED_BLOCK',
    },
  );
});

test('validation budgets use a loaded dependency path for unstamped descendants', () => {
  const filename = 'entry.pg',
    source = 'include child.pg',
    child = '\np child';
  const ast = parse(lex(source, {filename}), {filename});
  const file = ast.nodes[0].file;
  file.fullPath = 'child.pg';
  file.ast = parse(lex(child));
  assert.throws(
    () =>
      link.assemble(ast, {
        filename,
        source,
        sources: {'child.pg': child},
        compilationLimits: {astNodes: 7},
      }),
    {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      filename: 'child.pg',
      source: child,
      line: 2,
      column: 1,
    },
  );
});

test('invalid descendants use the nearest definition record and effective physical file', () => {
  const filename = 'entry.pg',
    child = 'child.pg',
    source = 'include child.pg\n\n\n\n\n\n\np unrelated';
  const sources = {[child]: '\n\n\n\n\n\n\n  broken'};
  for (const mode of ['own', 'inherited', 'getter', 'throwing', 'missing']) {
    const ast = parse(lex(source, {filename}), {filename});
    const file = ast.nodes[0].file;
    const note = {
      name: 'n',
      line: 8,
      column: 3,
      block: block({type: 'Text', val: 17}),
    };
    file.ast = block({
      type: 'Footnotes',
      line: 2,
      column: 1,
      definitions: [note],
    });
    if (mode === 'own') file.fullPath = child;
    if (mode === 'inherited') Object.setPrototypeOf(file, {fullPath: child});
    if (mode === 'getter')
      Object.defineProperty(file, 'fullPath', {get: () => child});
    if (mode === 'throwing')
      Object.defineProperty(file, 'fullPath', {
        get() {
          throw Error('no path');
        },
      });
    assert.throws(() => link.assemble(ast, {filename, source, sources}), {
      code: 'PUGNEUM:INVALID_AST',
      line: 8,
      column: 3,
      filename: ['throwing', 'missing'].includes(mode) ? undefined : child,
      source: ['throwing', 'missing'].includes(mode)
        ? undefined
        : sources[child],
    });
  }
});

test('reference defaults preserve discarded document declarations and unfilled yields', () => {
  const source = 'references\n  r /r Default\nmixin content\n  ';
  for (const [body, suffix, expectedWarnings] of [
    ['references\n    local /local', '\np @[local]', []],
    ['footnotes\n    unused Unused', '', ['PUGNEUM:UNUSED_FOOTNOTE']],
    ['toc', '', ['PUGNEUM:EMPTY_TOC']],
    ['include empty.pg', '', []],
  ]) {
    const warnings = [];
    const result = pg.render(source + body + '\np @[r #(+content)]' + suffix, {
      filename: '/virtual/entry.pg',
      warnings,
      resolve: () => '/virtual/empty.pg',
      read: () => 'yield',
    });
    assert.equal(
      result,
      '<p><a href="/r">Default</a></p>' +
        (suffix ? '<p><a href="/local">local</a></p>' : ''),
    );
    assert.deepEqual(
      warnings.map((w) => w.code),
      expectedWarnings,
    );
  }
  const heading = pg.render(
    source + 'footnotes\n    unused Unused\ntoc\nh2#topic @[r #(+content)]',
    {warnings: []},
  );
  assert.match(heading, /href="#topic">Default<\/a>/);
  for (const [body, document, rendered] of [
    ['toc', '\nh2#topic Heading', '<nav'],
    ['footnotes\n    note Reached', '\np ^[note]', '<section'],
  ]) {
    const result = pg.render(
      source + body + '\np @[r #(+content)]' + document,
      {warnings: []},
    );
    assert.ok(result.includes('<a href="/r">' + rendered));
    assert.ok(!result.includes('Default'));
  }
});

test('image alternatives resolve only attributes used by text projection', () => {
  const render = (body) =>
    renderAst(imageDocument('references\n  pic /p', parse(lex(body))));
  for (const [body, alternative] of [
    ['span(title="#{ignored}") Visible', 'Visible'],
    ['img(alt=Available title="#{ignored}")', 'Available'],
    ['svg\n  img(alt="#{ignored}") Inside', 'Inside'],
    ['annotation-xml(encoding="#{ignored}") Inside', 'Inside'],
    ['math\n  annotation-xml(encoding="#{ignored}") Label', 'Label'],
    ['math\n  annotation-xml(encoding="#{ignored}")', ''],
    [
      'mixin relay\n  block\nmath\n  annotation-xml(encoding="#{ignored}")\n    +relay\n      | Through slot',
      'Through slot',
    ],
    [
      'math\n  annotation-xml(encoding="text/html" title="#{ignored}")\n    img(alt=Available)',
      'Available',
    ],
  ])
    assert.equal(render(body), '<img src="/p" alt="' + alternative + '">');
  for (const body of [
    'img(alt="#{required}")',
    'math\n  annotation-xml(encoding="#{required}")\n    img',
  ]) {
    assert.throws(() => render(body), {code: 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN'});
  }
});

test('forwarded image-label slots use the namespace where each helper yields', () => {
  const render = (declarations, call) =>
    renderAst(
      imageDocument(
        declarations + '\nreferences\n  pic /pic',
        parse(lex(call)),
      ),
    );
  const call = '+outer\n  block inside\n    | Supplied';
  const visible =
    'mixin wrap\n  svg\n    block\nmixin outer\n  block stable\n  +wrap\n    img(alt=Nested)\n      block inside\n        | Default';
  const hidden =
    'mixin wrap\n  foreignObject\n    block\nmixin outer\n  block stable\n  svg\n    +wrap\n      img(alt=Nested)\n        block inside\n          | Default';
  assert.equal(render(visible, call), '<img src="/pic" alt="Supplied">');
  assert.equal(render(visible, '+outer'), '<img src="/pic" alt="Default">');
  assert.equal(render(hidden, '+outer'), '<img src="/pic" alt="Nested">');
  assert.throws(() => render(hidden, call), {
    code: 'PUGNEUM:UNEXPECTED_NAMED_BLOCK',
  });
  const chained = visible
    .replace('mixin outer', 'mixin middle\n  +wrap\n    block\nmixin outer')
    .replace('block stable\n  +wrap', 'block stable\n  +middle');
  assert.equal(render(chained, call), '<img src="/pic" alt="Supplied">');
  const callerEncoding =
    'mixin relay\n  block\nmixin outer(enc)\n  block stable\n  math\n    annotation-xml(encoding="#{enc}")\n      +relay\n        img(alt=Nested)\n          block inside';
  assert.equal(
    render(callerEncoding, call.replace('+outer', '+outer(application/xml)')),
    '<img src="/pic" alt="Supplied">',
  );
  assert.throws(
    () => render(callerEncoding, call.replace('+outer', '+outer(text/html)')),
    {code: 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'},
  );
  const parameterized =
    'mixin outer(enc)\n  mixin relay(mode)\n    math\n      annotation-xml(encoding="#{mode}")\n        block payload\n  block stable\n  +relay("#{enc}")\n    block payload\n      img(alt=Nested)\n        block inside';
  assert.equal(
    render(parameterized, call.replace('+outer', '+outer(application/xml)')),
    '<img src="/pic" alt="Supplied">',
  );
  assert.throws(
    () => render(parameterized, call.replace('+outer', '+outer(text/html)')),
    {code: 'PUGNEUM:UNEXPECTED_NAMED_BLOCK'},
  );
});

test('image slot discovery uses declarations from selected branches in source order', () => {
  const image = (call) => ({
    type: 'ReferenceImage',
    name: 'pic',
    attrs: [],
    block: parse(lex(call)),
  });
  const declared = 'mixin relay\n  svg\n    block\nmixin outer\n';
  const slots =
    '  block stable\n  +relay\n    img(alt=Nested)\n      block inside\n        | Default';
  for (const guard of ['given change', 'block hook']) {
    const source =
      declared +
      '  ' +
      guard +
      '\n    mixin relay\n      block\n' +
      slots +
      '\nreferences\n  pic /pic';
    const call =
      '+outer' +
      (guard === 'block hook' ? '\n  block hook' : '') +
      '\n  block inside\n    | Supplied';
    const ast = parse(lex(source));
    ast.nodes.push(image(call));
    assert.equal(renderAst(ast), '<img src="/pic" alt="Supplied">');
  }
  const outer =
    'mixin outer\n  given work\n    +relay\n      img(alt=Nested)\n        block inside\n  block stable\nreferences\n  pic /pic\n';
  const late = 'mixin relay\n  svg\n    block';
  for (const first of [false, true]) {
    const ast = parse(lex(outer));
    if (first) ast.nodes.push(image('+outer'));
    ast.nodes.push(
      ...parse(lex(late)).nodes,
      image('+outer\n  block work\n  block inside\n    | Supplied'),
    );
    const html = renderAst(ast);
    assert.ok(html.endsWith('<img src="/pic" alt="Supplied">'), html);
  }
});

test('invalid dependency root types retain the rejected file and its coordinates', () => {
  const filename = '/virtual/main.pg',
    child = path.resolve('/virtual/child.pg'),
    source = 'include child.pg',
    contents = '\n\n\n x';
  for (const hasFilename of [true, false]) {
    const invalid = {
      type: 'Text',
      val: 'x',
      line: 4,
      column: 2,
      ...(hasFilename && {filename: child}),
    };
    const root = parse(lex(source, {filename}), {filename});
    const options = {
      lex,
      parse: () => invalid,
      filename,
      source,
      sources: {[child]: contents},
      resolve: () => child,
      read: () => contents,
    };
    const expected = {
      code: 'PUGNEUM:INVALID_AST',
      filename: child,
      line: 4,
      column: 2,
      source: contents,
    };
    assert.throws(() => load(root, options), expected);
    root.nodes[0].file.fullPath = child;
    root.nodes[0].file.ast = invalid;
    assert.throws(() => link.assemble(root, options), expected);
  }
});
