'use strict';

var assert = require('node:assert/strict');
var crypto = require('node:crypto');
var {describe, it} = require('node:test');
var fs = require('fs');
var htmlparser2 = require('htmlparser2');
var os = require('os');
var path = require('path');
var pugneumError = require('pugneum-error');
var pg = require('../');

var testCasesDir = path.resolve(__dirname, '../../../test-cases');
var fixtureManifest = require('../../../test-cases/manifest.json');

function fixturePath(filename) {
  var absolute = path.resolve(filename);
  if (!absolute.startsWith(testCasesDir + path.sep)) return null;
  return path.relative(testCasesDir, absolute).split(path.sep).join('/');
}

function renderFixturePaths(name) {
  return {
    source: path.join(testCasesDir, name + '.pg'),
    oracle: path.join(testCasesDir, name + '.html'),
  };
}

function listFixtureFiles(directory) {
  var files = [];
  fs.readdirSync(directory, {withFileTypes: true}).forEach((entry) => {
    var absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listFixtureFiles(absolute));
    else if (entry.isFile()) files.push(fixturePath(absolute));
  });
  return files;
}

function declaredFixtureFiles() {
  var files = ['manifest.json'];
  fixtureManifest.render.forEach((name) => {
    files.push(name + '.pg', name + '.html');
  });
  files.push(...fixtureManifest.syntax, ...fixtureManifest.dependencies);
  files.push(...Object.values(fixtureManifest.warningOracles));
  return files;
}

function assertFixtureInventory(actual, declared) {
  assert.deepStrictEqual(actual.slice().sort(), declared.slice().sort());
}

function serializeWarning(warning) {
  var filename = fixturePath(warning.filename);
  return {
    code: warning.code,
    msg: warning.msg,
    line: warning.line,
    column: warning.column,
    filename,
    source: warning.source,
    message: warning.message.replace(warning.filename, filename),
  };
}

describe('render()', () => {
  it('shares one compilation context across every pipeline stage', () => {
    var context = pg.createCompilationContext();
    var html = pg.render(':identity\n  <em>value</em>', {
      compilationContext: context,
      filters: {
        identity: {type: 'html', filter: (input) => input},
      },
      warnings: [],
    });

    assert.strictEqual(html, '<em>value</em>');
    var used = context.snapshot().used;
    assert.equal(
      used.materializedNodes,
      0,
      'A simple document needs no syntax copies',
    );
    for (const resource of [
      'sourceBytes',
      'astNodes',
      'filterInvocations',
      'generatedBytes',
      'outputBytes',
    ]) {
      assert.ok(used[resource] > 0, resource + ' was not charged');
    }
  });

  it('accumulates source bytes across completed render calls', () => {
    var context = pg.createCompilationContext({sourceBytes: 5});
    assert.strictEqual(
      pg.render('p x', {compilationContext: context, warnings: []}),
      '<p>x</p>',
    );
    assert.throws(
      () => pg.render('p x', {compilationContext: context, warnings: []}),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'sourceBytes' &&
        failure.attempted === 6 &&
        failure.limit === 5,
    );
  });

  it('accumulates output bytes across completed render calls', () => {
    var context = pg.createCompilationContext({outputBytes: 8});
    assert.strictEqual(
      pg.render('p x', {compilationContext: context, warnings: []}),
      '<p>x</p>',
    );
    assert.throws(
      () => pg.render('p x', {compilationContext: context, warnings: []}),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'outputBytes' &&
        failure.attempted === 9 &&
        failure.limit === 8,
    );
  });

  it('renderFile preflights the source byte budget before reading', (t) => {
    var directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-budget-'));
    var filename = path.join(directory, 'page.pg');
    fs.writeFileSync(filename, 'p abc');
    t.after(() => fs.rmSync(directory, {recursive: true}));
    var originalReadFileSync = fs.readFileSync;
    var reads = 0;
    fs.readFileSync = function (candidate) {
      if (path.resolve(String(candidate)) === filename) reads++;
      return Reflect.apply(originalReadFileSync, this, arguments);
    };
    t.after(() => {
      fs.readFileSync = originalReadFileSync;
    });

    assert.throws(
      () =>
        pg.renderFile(filename, {
          compilationLimits: {sourceBytes: 4},
          warnings: [],
        }),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'sourceBytes' &&
        failure.attempted === 5 &&
        failure.limit === 4,
    );
    assert.strictEqual(reads, 0);
  });

  it('releases diagnostic source indexes after a failed render', () => {
    var source = [
      'p lifecycle-one',
      'p lifecycle-two',
      'p lifecycle-three',
      'p lifecycle-four',
      'p @[missing-lifecycle-reference]',
      'p lifecycle-six',
      'p lifecycle-seven',
      'p lifecycle-eight',
      'p lifecycle-nine',
    ].join('\n');

    assert.throws(
      () => pg.render(source, {filename: 'cache-lifecycle.pg', warnings: []}),
      (err) => err.code === 'PUGNEUM:UNDEFINED_REFERENCE',
    );

    var originalCharCodeAt = String.prototype.charCodeAt;
    var scans = 0;
    String.prototype.charCodeAt = function (index) {
      if (String(this) === source) scans++;
      return originalCharCodeAt.call(this, index);
    };
    try {
      pugneumError('CACHE_LIFECYCLE_PROBE', 'probe', {
        line: 5,
        source: source,
      });
    } finally {
      String.prototype.charCodeAt = originalCharCodeAt;
    }

    assert.ok(scans > 0, 'the completed render retained its source index');
  });

  it('should render a simple tag', () => {
    assert.strictEqual(pg.render('h1 Hello'), '<h1>Hello</h1>');
  });

  it('does not defensively clone its fresh parser AST before loading', () => {
    var originalStructuredClone = global.structuredClone;
    var clones = 0;
    global.structuredClone = function () {
      clones++;
      return Reflect.apply(originalStructuredClone, this, arguments);
    };
    try {
      assert.strictEqual(
        pg.render('p single owner', {warnings: []}),
        '<p>single owner</p>',
      );
    } finally {
      global.structuredClone = originalStructuredClone;
    }
    assert.strictEqual(clones, 0);
  });

  it('rejects invalid tag starts while preserving supported names', () => {
    for (const source of ['1card Hello', '_panel Hello', 'p #(1shape Hello)']) {
      assert.throws(
        () => pg.render(source, {filename: 'invalid-tag.pg'}),
        (err) => err.code === 'PUGNEUM:INVALID_TAG_NAME',
      );
    }
    assert.strictEqual(
      pg.render('x-card Hello\nsvg:path Vector'),
      '<x-card>Hello</x-card><svg:path>Vector</svg:path>',
    );
  });

  it('uses quoted tag names literally in block and inline positions', () => {
    assert.equal(
      pg.render('x-chart.v2 Sales\n"x-chart.v2".large#plot(data-n=1) Sales'),
      '<x-chart class="v2">Sales</x-chart><x-chart.v2 class="large" id="plot" data-n="1">Sales</x-chart.v2>',
    );
    assert.equal(
      pg.render('"toc": \'x-café\' Hello #("x-test.v2" World)!'),
      '<toc><x-café>Hello <x-test.v2>World</x-test.v2>!</x-café></toc>',
    );
    assert.equal(pg.render('p Say "hello"'), '<p>Say "hello"</p>');
  });

  it('keeps combined named-slot fragments in their lexical scopes', () => {
    var source = [
      'mixin inner(label)',
      '  block slot',
      '    | #{label}',
      'mixin outer(label)',
      '  +inner(inner)',
      '    append slot',
      '      | |caller:#{label}',
      '+outer(outer)',
    ].join('\n');

    assert.strictEqual(pg.render(source), 'inner|caller:outer');
  });

  it('forwards an unnamed slot through nested mixin calls', () => {
    var source = [
      'mixin leaf',
      '  block',
      'mixin relay',
      '  +leaf',
      '    block',
      'mixin page',
      '  block title',
      '  +relay',
      '    block',
      '+page',
      '  block title',
      '    h1 Title',
      '  p Body',
    ].join('\n');

    assert.strictEqual(pg.render(source), '<h1>Title</h1><p>Body</p>');
  });

  it('preserves NBSP in rendered text', () => {
    assert.strictEqual(
      pg.render('p hello\u00a0world'),
      '<p>hello\u00a0world</p>',
    );
  });

  it('should render nested tags', () => {
    var input = 'div\n  p Hello';
    assert.strictEqual(pg.render(input), '<div><p>Hello</p></div>');
  });

  it('should render attributes', () => {
    var input = 'a(href="/home") Home';
    assert.strictEqual(pg.render(input), '<a href="/home">Home</a>');
  });

  it('should render id shorthand', () => {
    assert.strictEqual(pg.render('#main'), '<div id="main"></div>');
  });

  it('should render class shorthand', () => {
    assert.strictEqual(
      pg.render('.container'),
      '<div class="container"></div>',
    );
  });

  it('should render self-closing tags', () => {
    assert.strictEqual(pg.render('br'), '<br>');
    assert.strictEqual(pg.render('img(src="a.png")'), '<img src="a.png">');
    assert.strictEqual(pg.render('hr'), '<hr>');
  });

  it('preserves a first blank line in parsed HTML text controls', () => {
    const {parseFragment} = require('parse5');
    for (const name of ['pre', 'textarea']) {
      const html = pg.render(name + '\n  |\n  | hello');
      assert.equal(
        parseFragment(html).childNodes[0].childNodes[0].value,
        '\nhello',
      );
    }
  });

  it('keeps the exact newline count in markup serialized as text', () => {
    const {
      parseFragment,
      html: {NS},
    } = require('parse5');
    for (const name of [
      'textarea',
      'title',
      'style',
      'script',
      'iframe',
      'xmp',
      'noembed',
      'noframes',
    ]) {
      const html = pg.render(
        name + '\n  span\n    pre\n      |\n      | hello',
      );
      assert.equal(
        parseFragment(html).childNodes[0].childNodes[0].value,
        '<span><pre>\nhello</pre></span>',
      );
    }
    const svg = pg.render('svg\n  textarea\n    |\n    | hello');
    const control = parseFragment(svg).childNodes[0].childNodes[0];
    assert.equal(control.namespaceURI, NS.SVG);
    assert.equal(control.childNodes[0].value, '\nhello');
  });

  it('keeps reference images in HTML at SVG integration points', () => {
    const {
      parseFragment,
      html: {NS},
    } = require('parse5');
    const source = [
      'references',
      '  icon /mark',
      'svg',
      '  image(href="/mark")',
      '  foreignObject',
      '    | ![icon Logo]',
      '  circle',
      'p ![icon Logo]',
    ].join('\n');
    const [svg, p] = parseFragment(pg.render(source)).childNodes;
    assert.deepEqual(
      svg.childNodes.map((n) => [n.tagName, n.namespaceURI]),
      [
        ['image', NS.SVG],
        ['foreignObject', NS.SVG],
        ['circle', NS.SVG],
      ],
    );
    for (const parent of [svg.childNodes[1], p]) {
      const [img] = parent.childNodes;
      assert.equal(img.tagName, 'img');
      assert.equal(img.namespaceURI, NS.HTML);
      assert.deepEqual(
        img.attrs.map((a) => [a.name, a.value]),
        [
          ['src', '/mark'],
          ['alt', 'Logo'],
        ],
      );
    }
  });

  it('preserves content and namespace boundaries in SVG', () => {
    var source = [
      'svg',
      '  rect',
      '    title A square',
      '  circle',
      '  animateMotion',
      '    mpath(href="#route")',
      '  foreignObject',
      '    rect',
      '      span HTML child',
      'rect',
      '  span HTML sibling',
    ].join('\n');
    var html = pg.render(source);
    assert.strictEqual(
      html,
      '<svg><rect><title>A square</title></rect><circle />' +
        '<animateMotion><mpath href="#route"></mpath></animateMotion>' +
        '<foreignObject><rect><span>HTML child</span></rect></foreignObject>' +
        '</svg><rect><span>HTML sibling</span></rect>',
    );

    var document = htmlparser2.parseDocument(html);
    var topLevel = document.children.filter((node) => node.type === 'tag');
    var svgChildren = topLevel[0].children.filter(
      (node) => node.type === 'tag',
    );
    assert.deepStrictEqual(
      topLevel.map((node) => node.name),
      ['svg', 'rect'],
    );
    assert.deepStrictEqual(
      svgChildren.map((node) => node.name),
      ['rect', 'circle', 'animateMotion', 'foreignObject'],
    );
    assert.deepStrictEqual(
      svgChildren.map((node) =>
        node.children
          .filter((child) => child.type === 'tag')
          .map((child) => child.name),
      ),
      [['title'], [], ['mpath'], ['rect']],
    );
    assert.strictEqual(topLevel[1].children[0].name, 'span');
  });

  it('should render buffered comments', () => {
    assert.strictEqual(pg.render('// comment'), '<!-- comment-->');
  });

  it('should suppress unbuffered comments', () => {
    assert.strictEqual(pg.render('//- hidden'), '');
  });

  it('keeps buffered-comment headings out of the document toc', () => {
    var source = [
      '//',
      '  #(h2#hidden Hidden)',
      'toc',
      'h2#visible Visible',
    ].join('\n');

    assert.strictEqual(
      pg.render(source, {warnings: []}),
      '<!--<h2 id="hidden">Hidden</h2>-->' +
        '<nav role="doc-toc" aria-label="Table of contents"><ol>' +
        '<li><a href="#visible">Visible</a></li></ol></nav>' +
        '<h2 id="visible">Visible</h2>',
    );
  });

  it('keeps discarded comment subtrees out of document passes', () => {
    var source = [
      '//-',
      '  #(h2#hidden Hidden)',
      'toc',
      'h2#visible Visible',
    ].join('\n');

    assert.strictEqual(
      pg.render(source, {warnings: []}),
      '<nav role="doc-toc" aria-label="Table of contents"><ol>' +
        '<li><a href="#visible">Visible</a></li></ol></nav>' +
        '<h2 id="visible">Visible</h2>',
    );
  });

  it('keeps buffered-comment footnotes local and leaves definitions unused', () => {
    var warnings = [];
    var result = pg.render('//\n  hidden^[n]\nfootnotes\n  n Note', {
      filename: 'comment.pg',
      warnings: warnings,
    });

    assert.strictEqual(result, '<!--hidden^[n]-->');
    assert.deepStrictEqual(
      warnings.map((warning) => warning.code),
      ['PUGNEUM:UNUSED_FOOTNOTE'],
    );
  });

  it('keeps a hidden footnote definition out of mixin expansion state', () => {
    var source = [
      '//',
      '  footnotes',
      '    n Hidden',
      'mixin note(value)',
      '  p visible^[n]',
      '  footnotes',
      '    n #{value}',
      '+note(Live)',
    ].join('\n');

    var result = pg.render(source, {warnings: []});

    assert.match(result, /<!--footnotes\n  n Hidden-->/);
    assert.match(result, /<p>visible<sup>/);
    assert.match(result, /role="doc-endnote">Live/);
  });

  it('does not lint ids or images inside buffered comments as live DOM', () => {
    var warnings = [];
    var source = [
      'p#same Live',
      '//',
      '  #(p#same Hidden)',
      '  #(img(src=x))',
    ].join('\n');

    assert.strictEqual(
      pg.render(source, {warnings: warnings}),
      '<p id="same">Live</p>' + '<!--<p id="same">Hidden</p>\n<img src="x">-->',
    );
    assert.deepStrictEqual(warnings, []);
  });

  it('does not count a reference used only inside a comment as live usage', () => {
    var warnings = [];
    var result = pg.render('references\n  docs /docs\n//\n  @[docs]', {
      filename: 'comment.pg',
      warnings: warnings,
    });

    assert.strictEqual(result, '<!--docs-->');
    assert.deepStrictEqual(
      warnings.map((warning) => warning.code),
      ['PUGNEUM:UNUSED_REFERENCE'],
    );
  });

  it('should render text blocks', () => {
    var input = 'p.\n  Line 1\n  Line 2';
    assert.strictEqual(pg.render(input), '<p>Line 1\nLine 2</p>');
  });

  it('should render multiple classes', () => {
    assert.strictEqual(pg.render('.a.b.c'), '<div class="a b c"></div>');
  });

  it('should render boolean attributes', () => {
    assert.strictEqual(pg.render('input(disabled)'), '<input disabled>');
  });

  it('should preserve a valueless class attribute', () => {
    assert.strictEqual(pg.render('div(class)'), '<div class></div>');
  });

  it('keeps direct mixin-variable suffixes in their source container', () => {
    var input = [
      'mixin show(x)',
      '  div',
      '    p#{x} tail',
      '    p#{x}#{x}',
      '    p#{x}tail',
      '    p #{x} tail',
      '    p#{x}*(bold)',
      '  #{x}tail',
      '+show(V)',
    ].join('\n');

    assert.strictEqual(
      pg.render(input),
      '<div>' +
        '<p>V tail</p>' +
        '<p>VV</p>' +
        '<p>Vtail</p>' +
        '<p>V tail</p>' +
        '<p>V<strong>bold</strong></p>' +
        '</div>' +
        'Vtail',
    );
  });
});

describe('documented escaping', () => {
  it('matches every escape-table row in ordinary text', () => {
    var escapeCases = [
      ['\\@(value)', '@(value)'],
      ['\\!(value)', '!(value)'],
      ['\\*(value)', '*(value)'],
      ['\\_(value)', '_(value)'],
      ['\\`(value)', '`(value)'],
      ['\\~(value)', '~(value)'],
      ['\\&(value)', '&amp;(value)'],
      ['\\^(value)', '^(value)'],
      ['\\%(value)', '%(value)'],
      ['\\,(value)', ',(value)'],
      ['\\?(value)', '?(value)'],
      ['\\@[value]', '@[value]'],
      ['\\![value]', '![value]'],
      ['\\^[value]', '^[value]'],
      ['\\#{value}', '#{value}'],
      ['\\#(value)', '#(value)'],
    ];

    escapeCases.forEach(function (escapeCase) {
      assert.strictEqual(
        pg.render('p ' + escapeCase[0]),
        '<p>' + escapeCase[1] + '</p>',
        escapeCase[0],
      );
    });
  });

  it('defines the context boundary for the interpolation escape', () => {
    assert.strictEqual(pg.render('p.\n  \\#{name}'), '<p>#{name}</p>');
    assert.strictEqual(
      pg.render('p(data-template="\\#{name}") value'),
      '<p data-template="#{name}">value</p>',
    );
    assert.strictEqual(
      pg.render('p `(\\#{name})'),
      '<p><code>#{name}</code></p>',
    );
    assert.strictEqual(pg.render(':text\n  \\#{name}'), '\\#{name}');
  });
});

describe('doctype end-of-line padding', () => {
  it('does not render spaces before newline or EOF', () => {
    const cases = [
      ['doctype html', '<!DOCTYPE html>'],
      ['doctype html   ', '<!DOCTYPE html>'],
      ['doctype html\np x', '<!DOCTYPE html><p>x</p>'],
      ['doctype html   \np x', '<!DOCTYPE html><p>x</p>'],
    ];

    cases.forEach(([source, expected]) => {
      assert.strictEqual(pg.render(source), expected, source);
    });
  });
});

describe('reference links', () => {
  it('should resolve @[name] to <a> with identifier as text', () => {
    var input = 'references\n  example https://example.com\n\np @[example]';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://example.com">example</a></p>',
    );
  });

  it('should use explicit link text when provided', () => {
    var input =
      "references\n  gc https://example.com/gc\n\np @[gc Baby's First Garbage Collector]";
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://example.com/gc">Baby\'s First Garbage Collector</a></p>',
    );
  });

  it('should resolve multiple references', () => {
    var input =
      'references\n  one https://one.com\n  two https://two.com\n\np @[one] and @[two]';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://one.com">one</a> and <a href="https://two.com">two</a></p>',
    );
  });

  it('should work inline in prose', () => {
    var input =
      'references\n  docs https://docs.com\n\np Read @[docs the docs] today.';
    assert.strictEqual(
      pg.render(input),
      '<p>Read <a href="https://docs.com">the docs</a> today.</p>',
    );
  });

  it('should support forward references', () => {
    var input =
      'p @[example click here]\n\nreferences\n  example https://example.com';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://example.com">click here</a></p>',
    );
  });

  it('should work in text blocks', () => {
    var input =
      'references\n  ex https://example.com\n\np.\n  Visit @[ex the site] now.';
    assert.strictEqual(
      pg.render(input),
      '<p>Visit <a href="https://example.com">the site</a> now.</p>',
    );
  });

  it('should escape \\@[ as literal text', () => {
    assert.strictEqual(pg.render('p \\@[not a ref]'), '<p>@[not a ref]</p>');
  });

  it('should support quoted URLs with spaces', () => {
    var input = "references\n  ex 'https://example.com/a b'\n\np @[ex]";
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://example.com/a b">ex</a></p>',
    );
  });

  it('should work inside #(...) interpolation', () => {
    var input =
      'references\n  docs https://docs.com\n\np #(em check @[docs the docs] out)';
    assert.strictEqual(
      pg.render(input),
      '<p><em>check <a href="https://docs.com">the docs</a> out</em></p>',
    );
  });

  it('should handle ![...] inside @[...] without premature ] close', () => {
    var input =
      'references\n  docs /docs\n  logo /logo.png\n\np @[docs click ![logo icon] here]';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="/docs">click ![logo icon] here</a></p>',
    );
  });

  it('should handle @[...] inside ![...] without premature ] close', () => {
    var input =
      'references\n  docs /docs\n  logo /logo.png\n\np ![logo alt @[docs link] end]';
    assert.strictEqual(
      pg.render(input),
      '<p><img src="/logo.png" alt="alt @[docs link] end"></p>',
    );
  });

  it('should handle ^[...] inside @[...] without premature ] close', () => {
    // Define `note` as a real footnote and thread a warnings collector (so the
    // UNUSED_FOOTNOTE diagnostic does not leak to stderr). The footnote ref must
    // stay literal inside link text — proven by the literal output AND by the
    // footnote remaining unused (it was never actually expanded as a reference).
    var warnings = [];
    var input =
      'references\n  docs /docs\nfootnotes\n  note A note.\n\np @[docs text ^[note] end]';
    assert.strictEqual(
      pg.render(input, {filename: 't.pg', warnings: warnings}),
      '<p><a href="/docs">text ^[note] end</a></p>',
    );
    assert.ok(
      warnings.some((w) => w.code === 'PUGNEUM:UNUSED_FOOTNOTE'),
      'footnote ref inside link text must stay literal (footnote unused)',
    );
  });

  it('should produce no output for the references block itself', () => {
    var input = 'references\n  ex https://example.com';
    assert.strictEqual(pg.render(input), '');
  });

  it('should use default text when no explicit text is provided', () => {
    var input =
      'references\n  docs https://docs.com Documentation\n\np @[docs]';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://docs.com">Documentation</a></p>',
    );
  });

  it('should use explicit text over default text', () => {
    var input =
      'references\n  docs https://docs.com Documentation\n\np @[docs click here]';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://docs.com">click here</a></p>',
    );
  });

  it('should use default text for reference images', () => {
    var input = 'references\n  logo /logo.png Pugneum Logo\n\np ![logo]';
    assert.strictEqual(
      pg.render(input),
      '<p><img src="/logo.png" alt="Pugneum Logo"></p>',
    );
  });

  it('should support default text with quoted URLs', () => {
    var input =
      "references\n  ex 'https://example.com/path with spaces' Example Site\n\np @[ex]";
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://example.com/path with spaces">Example Site</a></p>',
    );
  });

  it('should throw for undefined reference links', () => {
    assert.throws(
      () => pg.render('p @[missing]'),
      /Undefined reference 'missing'/,
    );
  });

  it('should throw for undefined reference images', () => {
    assert.throws(
      () => pg.render('p ![missing]'),
      /Undefined reference 'missing'/,
    );
  });

  it('should support (attrs) after @[...]', () => {
    var input =
      'references\n  ex https://example.com\n\np @[ex click](class="cite")';
    assert.strictEqual(
      pg.render(input),
      '<p><a class="cite" href="https://example.com">click</a></p>',
    );
  });

  it('should support multiple custom attributes', () => {
    var input =
      'references\n  ex https://example.com\n\np @[ex click](target="_blank" rel="noopener")';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://example.com" target="_blank" rel="noopener">click</a></p>',
    );
  });

  it('should support (attrs) with default text', () => {
    var input =
      'references\n  ex https://example.com\n\np @[ex](class="external")';
    assert.strictEqual(
      pg.render(input),
      '<p><a class="external" href="https://example.com">ex</a></p>',
    );
  });

  it('merges case variants of class on reference attributes', () => {
    var input =
      'references\n  ex https://example.com\n\np @[ex](CLASS="primary" class="secondary")';
    assert.strictEqual(
      pg.render(input),
      '<p><a class="primary secondary" href="https://example.com">ex</a></p>',
    );
  });

  it('rejects attributes owned by reference resolution', () => {
    [
      {
        source:
          'references\n  ex https://example.com\n\np @[ex](HREF="/override")',
        name: 'href',
      },
      {
        source:
          'references\n  logo /logo.png\n\np ![logo alt](SRC="/override")',
        name: 'src',
      },
      {
        source: 'references\n  logo /logo.png\n\np ![logo alt](ALT="override")',
        name: 'alt',
      },
    ].forEach(({source, name}) => {
      assert.throws(
        () => pg.render(source, {filename: 'reference-attrs.pg'}),
        (err) =>
          err.code === 'PUGNEUM:DUPLICATE_ATTRIBUTE' &&
          err.msg === 'Duplicate attribute "' + name + '" is not allowed.',
        source,
      );
    });
  });

  it('should treat bare [ as literal in link text', () => {
    var input =
      'references\n  mdn https://developer.mozilla.org\n\np @[mdn see [ bracket]';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://developer.mozilla.org">see [ bracket</a></p>',
    );
  });

  it('should unescape \\] to literal ] in link text', () => {
    var input =
      'references\n  mdn https://developer.mozilla.org\n\np @[mdn text \\] more]';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://developer.mozilla.org">text ] more</a></p>',
    );
  });

  it('should unescape \\[ and \\] in link text', () => {
    var input =
      'references\n  mdn https://developer.mozilla.org\n\np @[mdn Array\\[0\\]]';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://developer.mozilla.org">Array[0]</a></p>',
    );
  });

  it('should unescape \\\\ to literal backslash before brackets', () => {
    var input = 'references\n  ex https://example.com\n\np @[ex text \\\\]';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://example.com">text \\</a></p>',
    );
  });

  it('should handle #(...) interpolation inside ref link text', () => {
    var input =
      'references\n  docs https://docs.com\n\np @[docs text with #(em emphasis) end]';
    assert.strictEqual(
      pg.render(input),
      '<p><a href="https://docs.com">text with <em>emphasis</em> end</a></p>',
    );
  });
});

describe('image shorthand', () => {
  it('should render basic image', () => {
    assert.strictEqual(
      pg.render('p !(/photo.jpg A photo)'),
      '<p><img src="/photo.jpg" alt="A photo"></p>',
    );
  });

  it('should use empty alt for decorative image when no alt provided', () => {
    assert.strictEqual(
      pg.render('p !(/logo.png)'),
      '<p><img src="/logo.png" alt=""></p>',
    );
  });

  it('should support quoted URLs with spaces', () => {
    assert.strictEqual(
      pg.render("p !('/my image.jpg' Photo)"),
      '<p><img src="/my image.jpg" alt="Photo"></p>',
    );
  });

  it('should support custom attributes after shorthand', () => {
    assert.strictEqual(
      pg.render('p !(/hero.jpg Hero)(class="hero")'),
      '<p><img class="hero" src="/hero.jpg" alt="Hero"></p>',
    );
  });

  it('should support multiple custom attributes', () => {
    assert.strictEqual(
      pg.render('p !(/img.jpg Alt)(class="lazy" loading="lazy")'),
      '<p><img class="lazy" src="/img.jpg" alt="Alt" loading="lazy"></p>',
    );
  });

  it('should work inline in text', () => {
    assert.strictEqual(
      pg.render('p See !(/cat.jpg a cat) here.'),
      '<p>See <img src="/cat.jpg" alt="a cat"> here.</p>',
    );
  });

  it('should escape \\!( as literal text', () => {
    assert.strictEqual(
      pg.render('p \\!(not an image)'),
      '<p>!(not an image)</p>',
    );
  });

  it('should work inside #(...) interpolation', () => {
    assert.strictEqual(
      pg.render('p #(span !(/icon.png icon))'),
      '<p><span><img src="/icon.png" alt="icon"></span></p>',
    );
  });

  it('should work in text blocks', () => {
    assert.strictEqual(
      pg.render('p.\n  Image: !(/x.png alt text)'),
      '<p>Image: <img src="/x.png" alt="alt text"></p>',
    );
  });

  it('should unescape \\( and \\) in unquoted content', () => {
    assert.strictEqual(
      pg.render('p !(photo_\\(1\\).jpg Alt)'),
      '<p><img src="photo_(1).jpg" alt="Alt"></p>',
    );
  });
});

describe('mixin parameter bindings', () => {
  it('keeps case-distinct parameter names and positions independent', () => {
    assert.strictEqual(
      pg.render(
        'mixin pair(value Value)\n  p #{value} #{Value}\n+pair(lower upper)',
      ),
      '<p>lower upper</p>',
    );
  });

  it('forwards caller parameters explicitly across a mixin call', () => {
    assert.strictEqual(
      pg.render(
        'mixin inner(x)\n  span #{x}\nmixin outer(x)\n  +inner(#{x})\n+outer(hello)',
      ),
      '<span>hello</span>',
    );
  });

  it('keeps escaped forwarding syntax literal', () => {
    assert.strictEqual(
      pg.render(
        'mixin inner(x)\n  span #{x}\nmixin outer(x)\n  +inner(\\#{x})\n+outer(hello)',
      ),
      '<span>#{x}</span>',
    );
  });
});

describe('mixin declaration scope', () => {
  it('allows a nested declaration to shadow an active same-name declaration', () => {
    assert.strictEqual(
      pg.render('mixin outer\n  mixin outer\n    p inner\n  +outer\n+outer'),
      '<p>inner</p>',
    );
  });

  it('restores a surrounding binding after a nested declaration returns', () => {
    assert.strictEqual(
      pg.render(
        'mixin helper\n' +
          '  p global\n' +
          'mixin install\n' +
          '  mixin helper\n' +
          '    p local\n' +
          '  +helper\n' +
          '+install\n' +
          '+helper',
      ),
      '<p>local</p><p>global</p>',
    );
  });
});

describe('filter option validation', () => {
  it('rejects a source filename option before invoking the filter', () => {
    var calls = 0;
    assert.throws(
      () =>
        pg.render(':probe(filename=claimed.pg)\n  body', {
          filename: 'main.pg',
          warnings: [],
          filters: {
            probe: {
              type: 'html',
              filter() {
                calls++;
                return '';
              },
            },
          },
        }),
      (err) =>
        err.code === 'PUGNEUM:RESERVED_FILTER_OPTION' &&
        err.filename === 'main.pg' &&
        err.line === 1 &&
        err.column === 8,
    );
    assert.strictEqual(calls, 0);
  });
});

describe('public custom filters', () => {
  it('keeps anonymous overrides separate from the layout source', () => {
    const layout = 'mixin parent\n  p Parent\nh1 Layout\nblock body';
    const source =
      'extends /layout.pg\nmixin child\n  p Child\nblock body\n  :probe\n    Text';
    const warnings = [];
    const options = {
      basedir: '/virtual',
      read: () => layout,
      warnings,
      filters: {
        probe: {
          type: 'text',
          filter(text, attrs, {invocation}) {
            assert.equal(attrs.filename, '');
            assert.equal(invocation.source, source);
            return text;
          },
        },
      },
    };
    assert.equal(pg.render(source, options), '<h1>Layout</h1>Text');
    assert.deepEqual(
      warnings.map((w) => w.code),
      ['PUGNEUM:UNUSED_MIXIN'],
    );
    assert.match(warnings[0].msg, /'child'/);
    const broken = 'extends /layout.pg\nblock body\n  p @[missing]';
    assert.throws(() => pg.render(broken, options), {
      code: 'PUGNEUM:UNDEFINED_REFERENCE',
      filename: undefined,
      source: broken,
      line: 3,
    });
  });

  it('keeps scalar entry source on filename-less linker diagnostics', () => {
    var source = 'p before\np @[missing-entry]\np after';

    assert.throws(
      () => pg.render(source, {warnings: []}),
      (err) => {
        assert.strictEqual(err.code, 'PUGNEUM:UNDEFINED_REFERENCE');
        assert.strictEqual(err.filename, undefined);
        assert.strictEqual(err.source, source);
        assert.strictEqual(err.line, 2);
        assert.match(err.message, />\s*2\| p @\[missing-entry\]/);
        return true;
      },
    );
  });
});

describe('mixin-scoped fragments', () => {
  var cases = [
    {
      name: 'variable',
      fragment: 'p Hello #{name}',
      inline: 'mixin greeting(name)\n  p Hello #{name}\n+greeting(World)',
      include: 'mixin greeting(name)\n  include partial.pg\n+greeting(World)',
      expected: '<p>Hello World</p>',
    },
    {
      name: 'unnamed block',
      fragment: 'block',
      inline: 'mixin wrapper()\n  block\n+wrapper()\n  p Body',
      include: 'mixin wrapper()\n  include partial.pg\n+wrapper()\n  p Body',
      expected: '<p>Body</p>',
    },
    {
      name: 'given',
      fragment: 'given header\n  p supplied',
      inline:
        'mixin card()\n  given header\n    p supplied\n+card()\n  block header\n    p Header',
      include:
        'mixin card()\n  include partial.pg\n+card()\n  block header\n    p Header',
      expected: '<p>supplied</p>',
    },
  ];

  for (const example of cases) {
    it(example.name + ' behaves identically inline and included', () => {
      var includeOptions = {
        filename: '/virtual/entry.pg',
        warnings: [],
        resolve() {
          return '/virtual/partial.pg';
        },
        canonicalize(filename) {
          return filename;
        },
        read() {
          return Buffer.from(example.fragment);
        },
      };

      assert.strictEqual(
        pg.render(example.inline, {warnings: []}),
        example.expected,
      );
      assert.strictEqual(
        pg.render(example.include, includeOptions),
        example.expected,
      );
    });
  }
});

describe('mixin-expanded document semantics', () => {
  it('excludes facts that exist only in an unused declaration', () => {
    const source = [
      'mixin ghost()',
      '  h2#ghost Ghost',
      '  img',
      '  p hidden^[note]',
      'h2#live Live',
      'toc',
      'footnotes',
      '  note A note',
    ].join('\n');
    const warnings = [];

    const html = pg.render(source, {filename: 'unused.pg', warnings});

    assert.match(html, /<a href="#live">Live<\/a>/);
    assert.doesNotMatch(html, /ghost|doc-endnotes|doc-noteref/);
    assert.deepStrictEqual(warnings.map((warning) => warning.code).sort(), [
      'PUGNEUM:UNUSED_FOOTNOTE',
      'PUGNEUM:UNUSED_MIXIN',
    ]);
  });

  it('resolves each parameterized call as an independent document instance', () => {
    const source = [
      'mixin item(id title)',
      '  h2(id="#{id}") #{title}',
      '  p note^[n]',
      '+item(one First)',
      '+item(two Second)',
      'toc',
      'footnotes',
      '  n The note',
    ].join('\n');
    const warnings = [];

    const html = pg.render(source, {filename: 'instances.pg', warnings});

    assert.match(html, /<a href="#one">First<\/a>/);
    assert.match(html, /<a href="#two">Second<\/a>/);
    assert.match(html, /id="footnote-reference-n"/);
    assert.match(html, /id="footnote-reference-n-2"/);
    assert.strictEqual((html.match(/role="doc-backlink"/g) || []).length, 2);
    assert.deepStrictEqual(warnings, []);
  });

  it('retains each call environment for deferred reference URLs', () => {
    const source = [
      'references',
      '  site "#{url}"',
      'mixin linked(url label)',
      '  p @[site #{label}]',
      '+linked(/one One)',
      '+linked(/two Two)',
    ].join('\n');

    const html = pg.render(source, {
      filename: 'reference-environments.pg',
      warnings: [],
    });

    assert.strictEqual(
      html,
      '<p><a href="/one">One</a></p><p><a href="/two">Two</a></p>',
    );
  });

  it('retains lexical mixin bindings for deferred footnote bodies', () => {
    const source = [
      'mixin note-wrap(value)',
      '  mixin helper(x)',
      '    strong #{x}',
      '  p See^[n]',
      '  footnotes',
      '    n #(+helper(#{value}))',
      '+note-wrap(hello)',
    ].join('\n');

    assert.match(
      pg.render(source, {filename: 'footnote-mixin.pg', warnings: []}),
      /<li id="footnote-n" role="doc-endnote"><strong>hello<\/strong>/,
    );
  });

  it('checks TOC IDs after one substitution and keeps label markers literal', () => {
    const source = [
      'mixin example(id label)',
      '  h2(id="#{id}") #{label}',
      "+example('section#{literal}' 'Text#{literal}')",
    ].join('\n');
    const filename = 'single-pass-generated-attrs.pg';
    assert.strictEqual(
      pg.render(source, {filename}),
      '<h2 id="section#{literal}">Text#{literal}</h2>',
    );
    assert.throws(() => pg.render(source + '\ntoc', {filename}), {
      code: 'PUGNEUM:INVALID_TOC_ID',
      filename,
      line: 2,
      column: 6,
    });
    const valid = source.replace('section#{literal}', 'section-2');
    assert.match(
      pg.render(valid + '\ntoc', {filename}),
      /<a href="#section-2">Text#\{literal\}<\/a>/,
    );
  });

  it('counts only caller content consumed by a rendered slot', () => {
    const source = [
      'mixin ignoresBody()',
      '  p fixed',
      'mixin usesBody()',
      '  main',
      '    block',
      '+ignoresBody()',
      '  h2#ignored Ignored',
      '+usesBody()',
      '  h2#used Used',
      'toc',
    ].join('\n');
    const warnings = [];

    const html = pg.render(source, {filename: 'slots.pg', warnings});

    assert.doesNotMatch(html, /ignored/i);
    assert.match(html, /<h2 id="used">Used<\/h2>/);
    assert.match(html, /<a href="#used">Used<\/a>/);
    assert.deepStrictEqual(warnings, []);
  });

  it('lints duplicate facts produced by separate calls', () => {
    const source = [
      'mixin badge()',
      '  p#same badge',
      '+badge()',
      '+badge()',
    ].join('\n');
    const warnings = [];

    assert.strictEqual(
      pg.render(source, {filename: 'duplicate-calls.pg', warnings}),
      '<p id="same">badge</p><p id="same">badge</p>',
    );
    assert.deepStrictEqual(
      warnings.map((warning) => warning.code),
      ['PUGNEUM:DUPLICATE_ID'],
    );
  });

  it('preserves mixin diagnostics in the pre-resolution expansion stage', () => {
    const cases = [
      ['+missing()', 'PUGNEUM:UNDEFINED_MIXIN'],
      ['mixin loop()\n  +loop()\n+loop()', 'PUGNEUM:RECURSIVE_MIXIN'],
      [
        'mixin one(value)\n  p #{value}\n+one(first second)',
        'PUGNEUM:MIXIN_ARGUMENT_COUNT_MISMATCH',
      ],
      [
        'mixin card()\n  block title\n+card()\n  block body',
        'PUGNEUM:UNEXPECTED_NAMED_BLOCK',
      ],
    ];

    for (const [source, code] of cases) {
      assert.throws(
        () => pg.render(source, {filename: 'mixin-error.pg', warnings: []}),
        (err) => err.code === code,
        code,
      );
    }
  });
});

describe('variables in attributes', () => {
  function interpolationResult(backslashes, value) {
    return (
      '\\'.repeat(Math.floor(backslashes / 2)) +
      (backslashes % 2 === 0 ? value : '#{x}')
    );
  }

  it('should resolve #{var} in attribute values', () => {
    assert.strictEqual(
      pg.render('mixin link(url)\n  a(href="#{url}") Click\n+link(/home)'),
      '<a href="/home">Click</a>',
    );
  });

  it('should resolve multiple variables in one value', () => {
    assert.strictEqual(
      pg.render(
        'mixin tag(cls id)\n  div(class="#{cls}" id="#{id}")\n+tag(main header)',
      ),
      '<div class="main" id="header"></div>',
    );
  });

  it('should mix literal text with variables', () => {
    assert.strictEqual(
      pg.render(
        'mixin item(name)\n  div(class="item-#{name}") #{name}\n+item(active)',
      ),
      '<div class="item-active">active</div>',
    );
  });

  it('does not capture undeclared variables from the caller mixin', () => {
    assert.throws(
      () =>
        pg.render(
          'mixin inner()\n  span(data-x="#{x}")\nmixin outer(x)\n  +inner()\n+outer(hello)',
        ),
      (err) => err.code === 'PUGNEUM:UNDEFINED_VARIABLE',
    );
  });

  it('should escape \\#{var} as literal text', () => {
    assert.strictEqual(
      pg.render('mixin test(x)\n  div(data-template="\\#{x}") Hi\n+test(val)'),
      '<div data-template="#{x}">Hi</div>',
    );
  });

  it('keeps text and attribute interpolation escape parity', () => {
    for (let count = 0; count <= 4; count++) {
      const slashes = '\\'.repeat(count);
      const expected = interpolationResult(count, 'value');
      const source =
        'mixin sample(x)\n' +
        '  p ' +
        slashes +
        '#{x}\n' +
        '  div(data-quoted="' +
        slashes +
        '#{x}" data-bare=' +
        slashes +
        '#{x})\n' +
        '+sample(value)';

      assert.strictEqual(
        pg.render(source, {warnings: []}),
        '<p>' +
          expected +
          '</p><div data-quoted="' +
          expected +
          '" data-bare="' +
          expected +
          '"></div>',
        count + ' source backslashes',
      );
    }
  });

  it('keeps generated shorthand attribute interpolation escape parity', () => {
    for (let count = 0; count <= 4; count++) {
      const slashes = '\\'.repeat(count);
      const expected = interpolationResult(count, 'value');
      const source =
        'mixin sample(x)\n' +
        '  p @(' +
        slashes +
        '#{x} label)\n' +
        '  p !(' +
        slashes +
        '#{x} ' +
        slashes +
        '#{x})\n' +
        '  p ?(abbr ' +
        slashes +
        '#{x})\n' +
        '+sample(value)';

      assert.strictEqual(
        pg.render(source, {warnings: []}),
        '<p><a href="' +
          expected +
          '">label</a></p>' +
          '<p><img src="' +
          expected +
          '" alt="' +
          expected +
          '"></p>' +
          '<p><abbr title="' +
          expected +
          '">abbr</abbr></p>',
        count + ' source backslashes',
      );
    }
  });

  it('keeps quoted reference URL interpolation escape parity', () => {
    for (let count = 0; count <= 4; count++) {
      const slashes = '\\'.repeat(count);
      const expected = interpolationResult(count, 'value');
      const source =
        'references\n' +
        '  item "' +
        slashes +
        '#{x}"\n' +
        'mixin sample(x)\n' +
        '  p @[item label]\n' +
        '+sample(value)';

      assert.strictEqual(
        pg.render(source, {warnings: []}),
        '<p><a href="' + expected + '">label</a></p>',
        count + ' source backslashes',
      );
    }
  });

  it('should error on #{var} outside mixin', () => {
    assert.throws(
      () => pg.render('div(data-x="#{oops}")'),
      (err) => err.code === 'PUGNEUM:VARIABLE_OUTSIDE_MIXIN',
    );
  });

  it('should error on undefined variable in attribute', () => {
    assert.throws(
      () => pg.render('mixin test(a)\n  div(data-x="#{b}")\n+test(val)'),
      (err) => err.code === 'PUGNEUM:UNDEFINED_VARIABLE',
    );
  });

  it('should pass through explicitly escaped #{...} with non-name chars', () => {
    assert.strictEqual(
      pg.render('mixin test(x)\n  div(data-x="#{x}") \\#{ }\n+test(val)'),
      '<div data-x="val">#{ }</div>',
    );
  });
});

describe('inline mixin calls', () => {
  it('should render mixin inline in text', () => {
    assert.strictEqual(
      pg.render('mixin b(text)\n  strong #{text}\n\np I am #(+b(very)) happy.'),
      '<p>I am <strong>very</strong> happy.</p>',
    );
  });

  it('should support multiple inline calls in one line', () => {
    assert.strictEqual(
      pg.render('mixin b(t)\n  strong #{t}\n\np #(+b(a)) and #(+b(b))'),
      '<p><strong>a</strong> and <strong>b</strong></p>',
    );
  });

  it('should support inline mixin with no args', () => {
    assert.strictEqual(
      pg.render('mixin sep()\n  span |\n\np A #(+sep()) B'),
      '<p>A <span>|</span> B</p>',
    );
  });

  it('should support inline mixin with block content', () => {
    assert.strictEqual(
      pg.render(
        'mixin wrap()\n  span.w\n    block\n\np #(+wrap() #(em hi)) end',
      ),
      '<p><span class="w"><em>hi</em></span> end</p>',
    );
  });

  it('should work in text blocks', () => {
    assert.strictEqual(
      pg.render(
        'mixin code(name)\n  code #{name}\n\np.\n  Use #(+code(div)) elements.',
      ),
      '<p>Use <code>div</code> elements.</p>',
    );
  });

  it('should work with #{var} in attributes', () => {
    assert.strictEqual(
      pg.render(
        'mixin link(url text)\n  a(href="#{url}") #{text}\n\np Go #(+link(/x here))',
      ),
      '<p>Go <a href="/x">here</a></p>',
    );
  });
});

describe('interpolated tags', () => {
  it('should handle balanced parentheses in text content', () => {
    assert.strictEqual(
      pg.render('p #(strong text (with parens) more)'),
      '<p><strong>text (with parens) more</strong></p>',
    );
  });

  it('should handle escaped shorthands with parens inside interpolation', () => {
    assert.strictEqual(
      pg.render('p *(text \\#(em inner) end)'),
      '<p><strong>text #(em inner) end</strong></p>',
    );
  });

  it('should handle escaped shorthands inside link shorthand', () => {
    assert.strictEqual(
      pg.render('p @(url text \\#(not interp) end)'),
      '<p><a href="url">text #(not interp) end</a></p>',
    );
  });

  it('should handle multiple escaped shorthands inside interpolation', () => {
    assert.strictEqual(
      pg.render('p #(em \\@(a) \\@(b) text)'),
      '<p><em>@(a) @(b) text</em></p>',
    );
  });

  it('should handle escaped shorthands with balanced parens between them', () => {
    assert.strictEqual(
      pg.render('p #(em \\@(a) (parens) \\@(b) text)'),
      '<p><em>@(a) (parens) @(b) text</em></p>',
    );
  });

  it('should handle escaped shorthands inside balanced parens', () => {
    assert.strictEqual(
      pg.render('p #(em (before \\@(inner) after) text)'),
      '<p><em>(before @(inner) after) text</em></p>',
    );
  });

  it('should handle mixed real and escaped shorthands', () => {
    assert.strictEqual(
      pg.render('p #(em *(real) \\@(escaped) text)'),
      '<p><em><strong>real</strong> @(escaped) text</em></p>',
    );
  });

  it('should handle three escaped shorthands of different types', () => {
    assert.strictEqual(
      pg.render('p #(em \\@(a) \\*(b) \\_(c) text)'),
      '<p><em>@(a) *(b) _(c) text</em></p>',
    );
  });

  it('should handle escaped shorthand with nested parens in content', () => {
    assert.strictEqual(
      pg.render('p #(em \\@(fn()) text)'),
      '<p><em>@(fn()) text</em></p>',
    );
  });

  it('should handle escaped shorthand as only content before close', () => {
    assert.strictEqual(
      pg.render('p #(em \\@(only))'),
      '<p><em>@(only)</em></p>',
    );
  });

  it('should handle adjacent escaped shorthands with no space', () => {
    assert.strictEqual(
      pg.render('p #(em \\@(a)\\*(b) text)'),
      '<p><em>@(a)*(b) text</em></p>',
    );
  });

  it('should handle escaped shorthands in strong child lexer', () => {
    assert.strictEqual(
      pg.render('p *(bold \\@(escaped) end)'),
      '<p><strong>bold @(escaped) end</strong></p>',
    );
  });

  it('should handle multiple escaped shorthands in emphasis child lexer', () => {
    assert.strictEqual(
      pg.render('p _(\\@(a) \\@(b) \\@(c))'),
      '<p><em>@(a) @(b) @(c)</em></p>',
    );
  });

  it('should handle deeply nested escaped shorthand', () => {
    assert.strictEqual(
      pg.render('p #(strong *(text \\@(x) end))'),
      '<p><strong><strong>text @(x) end</strong></strong></p>',
    );
  });
});

describe('del/ins/sup/kbd/sub shorthands', () => {
  it('should render ~(del) shorthand', () => {
    assert.strictEqual(pg.render('p ~(deleted)'), '<p><del>deleted</del></p>');
  });

  it('should render &(ins) shorthand', () => {
    assert.strictEqual(
      pg.render('p &(inserted)'),
      '<p><ins>inserted</ins></p>',
    );
  });

  it('should render ~(del) and &(ins) together', () => {
    assert.strictEqual(
      pg.render('p Returns ~(NULL) &(nullptr).'),
      '<p>Returns <del>NULL</del> <ins>nullptr</ins>.</p>',
    );
  });

  it('should render escaped \\&( as literal', () => {
    assert.strictEqual(pg.render('p \\&(not ins)'), '<p>&amp;(not ins)</p>');
  });

  it('should render ^(sup) shorthand', () => {
    assert.strictEqual(pg.render('p x^(2)'), '<p>x<sup>2</sup></p>');
  });

  it('should render %(kbd) shorthand', () => {
    assert.strictEqual(pg.render('p %(Ctrl+C)'), '<p><kbd>Ctrl+C</kbd></p>');
  });

  it('should render ,(sub) shorthand', () => {
    assert.strictEqual(pg.render('p H,(2)O'), '<p>H<sub>2</sub>O</p>');
  });

  it('should render escaped \\~( \\^( \\%( \\,( as literal', () => {
    assert.strictEqual(
      pg.render('p \\~(not del) \\^(not sup) \\%(not kbd)'),
      '<p>~(not del) ^(not sup) %(not kbd)</p>',
    );
    assert.strictEqual(pg.render('p \\,(not sub)'), '<p>,(not sub)</p>');
  });

  it('should render nested sup and sub', () => {
    assert.strictEqual(
      pg.render('p x^(2),(i)'),
      '<p>x<sup>2</sup><sub>i</sub></p>',
    );
  });

  it('should render nested del/sup/kbd shorthands', () => {
    assert.strictEqual(
      pg.render('p *(strong ~(deleted))'),
      '<p><strong>strong <del>deleted</del></strong></p>',
    );
  });

  it('should render adjacent shorthands without boundary padding', () => {
    assert.strictEqual(
      pg.render('p *(one)*(two)*(three)'),
      '<p><strong>one</strong><strong>two</strong><strong>three</strong></p>',
    );
  });

  it('should render escaped \\^[ as literal text', () => {
    assert.strictEqual(
      pg.render('p \\^[not a footnote]'),
      '<p>^[not a footnote]</p>',
    );
  });
});

describe('variable edge cases', () => {
  it('should render #{var} followed by @[ref] without space', () => {
    assert.strictEqual(
      pg.render(
        'references\n  ex https://example.com\nmixin foo(v)\n  p #{v}@[ex]\n+foo(test)',
      ),
      '<p>test<a href="https://example.com">ex</a></p>',
    );
  });

  it('should render #{var} followed by @[ref] with space', () => {
    assert.strictEqual(
      pg.render(
        'references\n  ex https://example.com\nmixin foo(v)\n  p #{v} @[ex click]\n+foo(test)',
      ),
      '<p>test <a href="https://example.com">click</a></p>',
    );
  });

  it('should render #{var} followed by @() link shorthand', () => {
    assert.strictEqual(
      pg.render('mixin foo(v)\n  p #{v} @(/url link)\n+foo(test)'),
      '<p>test <a href="/url">link</a></p>',
    );
  });

  it('should resolve hyphenated variable names in text', () => {
    assert.strictEqual(
      pg.render('mixin foo(my-var)\n  p #{my-var}\n+foo(hello)'),
      '<p>hello</p>',
    );
  });

  it('should resolve hyphenated variable names in attributes', () => {
    assert.strictEqual(
      pg.render('mixin foo(my-var)\n  a(href="#{my-var}") link\n+foo(/url)'),
      '<a href="/url">link</a>',
    );
  });

  it('should handle quoted mixin arg with spaces', () => {
    assert.strictEqual(
      pg.render('mixin foo(a)\n  p #{a}\n+foo("hello, world")'),
      '<p>hello, world</p>',
    );
  });

  it('should handle escaped quotes in mixin args', () => {
    assert.strictEqual(
      pg.render('mixin foo(a)\n  p #{a}\n+foo("say \\"hi\\"")'),
      '<p>say "hi"</p>',
    );
  });

  it('should handle escaped quotes in mixin default values', () => {
    assert.strictEqual(
      pg.render('mixin foo(a="it\\"s")\n  p #{a}\n+foo'),
      '<p>it"s</p>',
    );
  });
});

describe('link shorthand', () => {
  it('should render basic link', () => {
    assert.strictEqual(
      pg.render('p @(/contact contact us)'),
      '<p><a href="/contact">contact us</a></p>',
    );
  });

  it('should use URL as text when no text provided', () => {
    assert.strictEqual(
      pg.render('p @(https://example.com)'),
      '<p><a href="https://example.com">https://example.com</a></p>',
    );
  });

  it('keeps shorthand-looking URL fallback text literal', () => {
    assert.strictEqual(
      pg.render('p @(/docs/_(draft))'),
      '<p><a href="/docs/_(draft)">/docs/_(draft)</a></p>',
    );
  });

  it('displays fallback URLs as literal HTML text with decoded resource escapes', () => {
    function anchor(source) {
      const dom = htmlparser2.parseDocument(pg.render(source));
      return htmlparser2.DomUtils.findOne(
        (node) => node.name === 'a',
        dom.children,
      );
    }
    for (const url of [
      '/?a=1&copy;=2',
      '/a/<i>x</i>',
      '/&#x3c;img&#x3e;',
      '/docs/_(draft)',
      '/p#{x1}',
      String.raw`/p\#{x1}`,
    ])
      for (const quote of ['', '"', "'"]) {
        const result = anchor('p @(' + quote + url + quote + ')');
        assert.equal(result.attribs.href, url);
        assert.equal(htmlparser2.DomUtils.textContent(result), url);
        assert.ok(result.children.every((node) => node.type === 'text'));
      }
    for (let count = 0; count <= 5; count++) {
      const url = '/p' + '\\'.repeat(count) + '#{x}';
      const literal = '/p' + '\\'.repeat(Math.floor(count / 2)) + '#{x}';
      const result = anchor(
        'mixin label(x)\n  p @(' + url + ')\n+label(Value)',
      );
      assert.equal(htmlparser2.DomUtils.textContent(result), literal);
      assert.equal(
        result.attribs.href,
        count % 2 ? literal : literal.replace('#{x}', 'Value'),
      );
    }
    assert.equal(
      pg.render('p @(/plain <b>Explicit</b>)'),
      '<p><a href="/plain">&lt;b&gt;Explicit&lt;/b&gt;</a></p>',
    );
    assert.equal(
      pg.render('p @(/plain #(b Explicit))'),
      '<p><a href="/plain"><b>Explicit</b></a></p>',
    );
  });

  it('should work inline in text', () => {
    assert.strictEqual(
      pg.render('p Visit @(https://example.com our site) today.'),
      '<p>Visit <a href="https://example.com">our site</a> today.</p>',
    );
  });

  it('should escape \\@( as literal text', () => {
    assert.strictEqual(pg.render('p \\@(not a link)'), '<p>@(not a link)</p>');
  });

  it('should unescape \\( and \\) in unquoted content', () => {
    assert.strictEqual(
      pg.render('p @(https://example.com/Rust_\\(language\\) Rust)'),
      '<p><a href="https://example.com/Rust_(language)">Rust</a></p>',
    );
  });
});

describe('footnotes', () => {
  function renderedFootnoteBody(result, name) {
    const bodyMarker = '<li id="footnote-' + name + '" role="doc-endnote">';
    const bodyStart = result.indexOf(bodyMarker);
    const contentStart = bodyStart + bodyMarker.length;
    const backlinkStart = result.indexOf(
      '<a href="#footnote-reference-' + name + '"',
      contentStart,
    );
    assert.notStrictEqual(bodyStart, -1);
    assert.notStrictEqual(backlinkStart, -1);
    return result.slice(contentStart, backlinkStart);
  }

  it('should render a basic footnote', () => {
    const result = pg.render('p Note^[fn1].\n\nfootnotes\n  fn1 Content.');
    assert.match(result, /<sup><a href="#footnote-fn1"/);
    assert.match(result, /id="footnote-reference-fn1"/);
    assert.match(result, /role="doc-noteref"/);
    assert.match(result, /\[1\]<\/a><\/sup>/);
    assert.match(result, /<section role="doc-endnotes">/);
    assert.match(result, /<li id="footnote-fn1" role="doc-endnote">/);
    assert.match(result, /Content\./);
    assert.match(result, /role="doc-backlink"/);
    assert.match(result, /↩<\/a>/);
  });

  it('should throw UNDEFINED_FOOTNOTE for unknown reference', () => {
    assert.throws(
      () => pg.render('p ^[unknown]\n\nfootnotes\n  other Content.'),
      (err) => err.code === 'PUGNEUM:UNDEFINED_FOOTNOTE',
    );
  });

  it('should throw DUPLICATE_FOOTNOTE for duplicate definitions', () => {
    assert.throws(
      () => pg.render('p ^[dup]\n\nfootnotes\n  dup First.\n  dup Second.'),
      (err) => err.code === 'PUGNEUM:DUPLICATE_FOOTNOTE',
    );
  });

  it('should number footnotes by order of appearance', () => {
    const result = pg.render(
      'p First^[beta] then^[alpha].\n\nfootnotes\n  alpha Alpha.\n  beta Beta.',
    );
    assert.match(result, /First<sup><a[^>]*>\[1\]/);
    assert.match(result, /then<sup><a[^>]*>\[2\]/);
  });

  it('should render repeated references with same number and multiple back-links', () => {
    const result = pg.render('p A^[x] and B^[x].\n\nfootnotes\n  x Shared.');
    var markers = result.match(/\[1\]/g);
    assert.strictEqual(markers.length, 2);
    assert.match(result, /↩<\/a>/);
    assert.match(result, /↩²<\/a>/);
    assert.match(result, /id="footnote-reference-x"/);
    assert.match(result, /id="footnote-reference-x-2"/);
  });

  it('should support inline shorthands in footnote content', () => {
    const result = pg.render(
      'p Note^[fn1].\n\nfootnotes\n  fn1 This is *(important).',
    );
    assert.match(result, /<strong>important<\/strong>/);
  });

  it('should resolve attributed references in continued footnote content', () => {
    const warnings = [];
    const result = pg.render(
      [
        'references',
        '  doc https://example.test/doc',
        '  logo https://example.test/logo.png',
        '',
        'p Cite^[one].',
        '',
        'footnotes',
        '  one See @[doc documentation](class=source) and ![logo diagram](class=icon).',
        '    Continue ^[two].',
        '  two Next.',
      ].join('\n'),
      {filename: 'footnote.pg', warnings: warnings},
    );

    assert.strictEqual(
      renderedFootnoteBody(result, 'one'),
      'See <a class="source" href="https://example.test/doc">documentation</a> and ' +
        '<img class="icon" src="https://example.test/logo.png" alt="diagram">. Continue ' +
        '<sup><a href="#footnote-two" id="footnote-reference-two" role="doc-noteref">[2]</a></sup>.',
    );
    assert.strictEqual(renderedFootnoteBody(result, 'two'), 'Next.');
    assert.deepStrictEqual(warnings, []);
  });

  it('should render reference images and footnote refs in pipeless text', () => {
    const warnings = [];
    const result = pg.render(
      [
        'references',
        '  logo /logo.png',
        '',
        'p.',
        '  Before ![logo alt](class=hero)',
        '  after ^[note].',
        '',
        'footnotes',
        '  note Note.',
      ].join('\n'),
      {filename: 'pipeless.pg', warnings: warnings},
    );
    const sectionStart = result.indexOf('<section role="doc-endnotes">');

    assert.notStrictEqual(sectionStart, -1);
    assert.strictEqual(
      result.slice(0, sectionStart),
      '<p>Before <img class="hero" src="/logo.png" alt="alt">\n' +
        'after <sup><a href="#footnote-note" id="footnote-reference-note" ' +
        'role="doc-noteref">[1]</a></sup>.\n</p>',
    );
    assert.strictEqual(renderedFootnoteBody(result, 'note'), 'Note.');
    assert.deepStrictEqual(warnings, []);
  });

  it('should ignore name-line separator whitespace before a continuation', () => {
    for (const definitionHead of ['n', 'n ', 'n   ']) {
      const result = pg.render(
        'p Note^[n].\nfootnotes\n  ' + definitionHead + '\n    continuation',
      );
      assert.strictEqual(renderedFootnoteBody(result, 'n'), 'continuation');
    }
  });

  it('should join around omitted and provided optional variables', () => {
    const definition = [
      'mixin note(value)',
      '  p Note^[n].',
      '  footnotes',
      '    n #{value}',
      '      continuation',
    ].join('\n');

    assert.strictEqual(
      renderedFootnoteBody(pg.render(definition + '\n+note'), 'n'),
      'continuation',
    );
    assert.strictEqual(
      renderedFootnoteBody(pg.render(definition + '\n+note(first)'), 'n'),
      'first continuation',
    );
  });

  it('should not carry an empty terminal line into generated backlinks', () => {
    const definition = [
      'mixin note(value)',
      '  p Note^[n].',
      '  footnotes',
      '    n first',
      '      #{value}',
    ].join('\n');

    assert.strictEqual(
      renderedFootnoteBody(pg.render(definition + '\n+note'), 'n'),
      'first',
    );
    assert.strictEqual(
      renderedFootnoteBody(pg.render(definition + '\n+note(last)'), 'n'),
      'first last',
    );
  });

  it('should work with footnotes block before call sites', () => {
    const result = pg.render('footnotes\n  fn1 Content.\n\np Note^[fn1].');
    assert.match(result, /\[1\]<\/a><\/sup>/);
    assert.match(result, /<li id="footnote-fn1"/);
    assert.match(result, /Content\./);
  });

  it('should handle empty footnotes block without crashing', () => {
    const result = pg.render('p Text.\n\nfootnotes');
    assert.doesNotMatch(result, /section/);
    assert.match(result, /<p>Text.<\/p>/);
  });

  it('should throw UNDEFINED_FOOTNOTE when no footnotes block exists', () => {
    assert.throws(
      () => pg.render('p ^[missing].'),
      (err) => err.code === 'PUGNEUM:UNDEFINED_FOOTNOTE',
    );
  });

  it('should throw DUPLICATE_FOOTNOTES_BLOCK for multiple blocks', () => {
    assert.throws(
      () =>
        pg.render('p ^[a].\n\nfootnotes\n  a First.\n\nfootnotes\n  b Second.'),
      (err) => err.code === 'PUGNEUM:DUPLICATE_FOOTNOTES_BLOCK',
    );
  });

  it('should suppress section when no footnotes are referenced', () => {
    const result = pg.render('p No refs.\n\nfootnotes\n  unused Content.');
    assert.doesNotMatch(result, /section/);
    assert.doesNotMatch(result, /footnote/);
  });

  it('should resolve footnote refs inside definition content', () => {
    const result = pg.render(
      'p Start^[fn1].\n\nfootnotes\n  fn1 See also^[fn2].\n  fn2 Second.',
    );
    assert.match(result, /\[1\]/);
    assert.match(result, /\[2\]/);
    assert.match(result, /<li id="footnote-fn1"/);
    assert.match(result, /<li id="footnote-fn2"/);
  });

  it('should not render orphan footnotes with internal cross-refs', () => {
    const result = pg.render(
      'p Clean text.\n\nfootnotes\n  orphan1 See^[orphan2].\n  orphan2 Content.',
    );
    assert.doesNotMatch(result, /section/);
    assert.doesNotMatch(result, /footnote/);
  });
});

describe('table of contents', () => {
  it('should generate nav with links to headings that have IDs', () => {
    const result = pg.render(
      'toc\n\nh2#intro Introduction\np Text.\nh2#design Design',
    );
    assert.match(
      result,
      /<nav role="doc-toc" aria-label="Table of contents"><ol>/,
    );
  });

  it('should exclude headings without IDs', () => {
    const result = pg.render(
      'toc\n\nh2#included Included\nh2 Excluded\nh2#also Also',
    );
    assert.match(result, /href="#included"/);
    assert.match(result, /href="#also"/);
    // "Excluded" appears in the body but must not appear as a nav link
    assert.doesNotMatch(result, /href="#excluded"/);
    assert.doesNotMatch(result, /<a[^>]*>Excluded<\/a>/);
  });

  it('should nest deeper headings', () => {
    const result = pg.render(
      'toc\n\nh2#a Section\nh3#b Subsection\nh2#c Another',
    );
    assert.match(
      result,
      /<li><a href="#a">Section<\/a><ol><li><a href="#b">Subsection<\/a><\/li><\/ol><\/li>/,
    );
  });

  it('should produce empty output when no headings have IDs', () => {
    const result = pg.render('toc\n\nh2 No ID\np Text.');
    assert.doesNotMatch(result, /nav/);
  });

  it('should work with toc placed after headings', () => {
    const result = pg.render('h2#first First\np Text.\n\ntoc');
    assert.match(result, /href="#first"/);
  });

  it('includes footnote numbers as plain text in the TOC', () => {
    const result = pg.render(
      'toc\n\nh2#intro Introduction^[fn1]\np Text.\n\nfootnotes\n  fn1 A note.',
    );
    assert.match(result, /<a href="#intro">Introduction\[1\]<\/a>/);
    assert.equal(result.match(/role="doc-backlink"/g).length, 1);
    // Heading itself should have the footnote marker
    assert.match(result, /<h2 id="intro">Introduction<sup>/);
    // Footnote section should still render
    assert.match(result, /role="doc-endnotes"/);
  });

  it('should work with footnotes block before toc', () => {
    const result = pg.render(
      'footnotes\n  fn1 A note.\n\ntoc\n\nh2#sec Section^[fn1]',
    );
    assert.match(result, /<a href="#sec">Section\[1\]<\/a>/);
    assert.match(result, /\[1\]<\/a><\/sup>/);
  });

  it('compares valueless and empty IDs as HTML does', () => {
    const warnings = [];
    pg.render('p(id)\np(ID="")', {warnings});
    assert.deepEqual(
      warnings.map((w) => [w.code, w.line]),
      [['PUGNEUM:DUPLICATE_ID', 2]],
    );
  });

  it('applies HTML semantics case-insensitively while preserving tag spelling', () => {
    const warnings = [];
    const result = pg.render(
      'toc\n\nH2#intro Introduction\nBR\nIMG(src=/x.png ALT="")',
      {filename: 'case.pg', warnings},
    );

    assert.match(result, /<a href="#intro">Introduction<\/a>/);
    assert.match(result, /<H2 id="intro">Introduction<\/H2>/);
    assert.match(result, /<BR>/);
    assert.match(result, /<IMG src="\/x\.png" ALT="">/);
    assert.doesNotMatch(result, /<\/(?:BR|IMG)>/);
    assert.deepStrictEqual(warnings, []);
  });
});

describe('abbr shorthand', () => {
  it('should render ?(abbr expansion) as <abbr>', () => {
    assert.strictEqual(
      pg.render('p ?(HTML Hypertext Markup Language)'),
      '<p><abbr title="Hypertext Markup Language">HTML</abbr></p>',
    );
  });

  it('should render ?(abbr) without expansion', () => {
    assert.strictEqual(pg.render('p ?(CPU)'), '<p><abbr>CPU</abbr></p>');
  });

  it('should render escaped \\?( as literal', () => {
    assert.strictEqual(pg.render('p \\?(not abbr)'), '<p>?(not abbr)</p>');
  });

  it('should nest inside other shorthands', () => {
    assert.strictEqual(
      pg.render('p The *(?(API Application Programming Interface)) is stable.'),
      '<p>The <strong><abbr title="Application Programming Interface">API</abbr></strong> is stable.</p>',
    );
  });
});

describe('renderFile()', () => {
  var filePath = path.join(testCasesDir, 'basic.pg');

  it('should render a file from disk', () => {
    var result = pg.renderFile(filePath);
    assert.strictEqual(typeof result, 'string');
    assert.match(result, /^<html>/);
  });

  it('confines omitted-basedir dependencies to the entry directory', (t) => {
    var root = fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-entry-root-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    var entryDirectory = path.join(root, 'site');
    fs.mkdirSync(entryDirectory);
    fs.writeFileSync(path.join(root, 'shared.pg'), 'p shared');
    var entry = path.join(entryDirectory, 'entry.pg');
    fs.writeFileSync(entry, 'include ../shared.pg');

    assert.throws(
      () => pg.renderFile(entry),
      (err) => err.code === 'PUGNEUM:PATH_ESCAPE' && err.filename === entry,
    );
    assert.strictEqual(
      pg.renderFile(entry, {allowUncontainedPathsForTrustedInput: true}),
      '<p>shared</p>',
    );
  });

  it('rejects malformed UTF-8 entry bytes without replacement text', (t) => {
    var root = fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-invalid-utf8-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    var entry = path.join(root, 'entry.pg');
    fs.writeFileSync(entry, Buffer.from([0x70, 0x20, 0xc0, 0x80]));

    assert.throws(
      () => pg.renderFile(entry),
      (err) => {
        assert.equal(err.code, 'PUGNEUM:INVALID_UTF8');
        assert.equal(err.filename, entry);
        assert.equal(err.byteOffset, 2);
        assert.equal(err.line, 1);
        assert.equal(err.column, 3);
        assert.doesNotMatch(err.message, /�/);
        return true;
      },
    );
  });

  it('rejects NUL in file and direct-string source', (t) => {
    var root = fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-nul-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    var entry = path.join(root, 'entry.pg');
    var source = 'p first\np bad\0tail';
    fs.writeFileSync(entry, source);

    for (const renderSource of [
      () => pg.renderFile(entry),
      () => pg.render(source, {filename: entry}),
    ]) {
      assert.throws(renderSource, (err) => {
        assert.equal(err.code, 'PUGNEUM:DISALLOWED_SOURCE_CONTROL');
        assert.equal(err.filename, entry);
        assert.equal(err.byteOffset, 13);
        assert.equal(err.line, 2);
        assert.equal(err.column, 6);
        assert.match(err.msg, /U\+0000/);
        return true;
      });
    }
  });

  it('passes yielded raw-include bytes to a binary filter as a Buffer', (t) => {
    var root = fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-binary-yield-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    var entry = path.join(root, 'entry.pg');
    var payload = Buffer.from([0x00, 0x26, 0x3c, 0xff]);
    fs.writeFileSync(path.join(root, 'wrapper.pg'), 'yield\n');
    fs.writeFileSync(
      entry,
      'include wrapper.pg\n  include:binary payload.bin\n',
    );
    fs.writeFileSync(path.join(root, 'payload.bin'), payload);
    var received;

    var html = pg.renderFile(entry, {
      basedir: root,
      warnings: [],
      filters: {
        binary: {
          binary: true,
          type: 'text',
          filter(value) {
            received = value;
            return Buffer.from(value).toString('hex');
          },
        },
      },
    });

    assert.ok(Buffer.isBuffer(received));
    assert.strictEqual(html, '00263cff');
  });
});

describe('documented library include', () => {
  it('renders the published pugneum-mixins example', () => {
    var filename = path.join(__dirname, 'readme-library-example.pg');
    var html = pg.render(
      'include @pugneum-mixins/quote.pg\n\n' +
        '+quote(https://example.com/quotation)\n' +
        '  | To be or not to be.\n' +
        '  block caption\n' +
        '    +citation\n' +
        '      block attribution\n' +
        '        | Example Author\n' +
        '      block title\n' +
        '        | Example Work',
      {filename, warnings: []},
    );

    assert.strictEqual(
      html,
      '<figure><blockquote cite="https://example.com/quotation">To be or not to be.</blockquote><figcaption>Example Author, <cite>Example Work</cite></figcaption></figure>',
    );
  });
});

describe('test-case manifest', () => {
  it('declares every fixture exactly once', () => {
    var declared = declaredFixtureFiles();
    assert.strictEqual(
      new Set(declared).size,
      declared.length,
      'fixture roles must not overlap',
    );
    assertFixtureInventory(listFixtureFiles(testCasesDir), declared);

    Object.keys(fixtureManifest.warningOracles).forEach((name) => {
      assert.ok(
        fixtureManifest.render.includes(name),
        `${name} has a warning oracle but is not a render case`,
      );
    });
  });

  it('fails closed when a declared oracle disappears', () => {
    var declared = declaredFixtureFiles();
    var missingOracle = listFixtureFiles(testCasesDir).filter(
      (relativePath) => relativePath !== 'basic.html',
    );
    assert.throws(() => assertFixtureInventory(missingOracle, declared));
  });

  it('preserves intentional byte-sensitive fixtures', () => {
    Object.entries(fixtureManifest.integrity).forEach(
      ([relativePath, expected]) => {
        var contents = fs.readFileSync(path.join(testCasesDir, relativePath));
        var actual = crypto.createHash('sha256').update(contents).digest('hex');
        assert.strictEqual(actual, expected, relativePath);
      },
    );
  });
});

describe('test-cases/', () => {
  var cases = fixtureManifest.render;

  it('pairs a basename containing .pg only at its final suffix', () => {
    assert.deepStrictEqual(renderFixturePaths('oracle.pg.segment'), {
      source: path.join(testCasesDir, 'oracle.pg.segment.pg'),
      oracle: path.join(testCasesDir, 'oracle.pg.segment.html'),
    });
  });

  cases.forEach((name) => {
    var fixture = renderFixturePaths(name);

    it(name, () => {
      var expected = fs.readFileSync(fixture.oracle, 'utf8');
      var warningOracle = fixtureManifest.warningOracles[name];
      var expectedWarnings = warningOracle
        ? JSON.parse(
            fs.readFileSync(path.join(testCasesDir, warningOracle), 'utf8'),
          )
        : [];
      var warnings = [];
      // test-cases/ is the build root; layout cases reach their layouts via
      // the in-tree absolute path /fixtures/... Default-deny contains here.
      var options = {
        filename: fixture.source,
        basedir: testCasesDir,
        warnings,
      };
      var actual = pg.renderFile(fixture.source, options);
      assert.strictEqual(actual, expected);
      assert.deepStrictEqual(warnings.map(serializeWarning), expectedWarnings);
    });
  });

  it('opens every declared dependency from a render case', () => {
    const dependencyCache = new Map();
    for (const name of cases) {
      pg.renderFile(renderFixturePaths(name).source, {
        basedir: testCasesDir,
        dependencyCache,
        warnings: [],
      });
    }
    for (const relativePath of fixtureManifest.dependencies) {
      assert.ok(
        dependencyCache.has(
          fs.realpathSync.native(path.join(testCasesDir, relativePath)),
        ),
        relativePath,
      );
    }
  });
});

describe('attribute value quoting', () => {
  // Attribute values must normalize identically across bare, single-quoted,
  // and double-quoted source forms.
  it('treats unquoted, single-quoted, and double-quoted values identically', () => {
    var url = '/articles/babys-second-garbage-collector';
    var expected = '<a href="' + url + '">T</a>';
    assert.strictEqual(pg.render('a(href=' + url + ') T'), expected);
    assert.strictEqual(pg.render("a(href='" + url + "') T"), expected);
    assert.strictEqual(pg.render('a(href="' + url + '") T'), expected);
  });

  it('strips quotes from values containing reserved characters', () => {
    assert.strictEqual(
      pg.render("a(href='/a, b' title='x=y') T"),
      '<a href="/a, b" title="x=y">T</a>',
    );
  });
});

describe('public options', () => {
  for (const [label, options] of [
    ['number', 1],
    ['string', 'options'],
    ['boolean', true],
    ['array', []],
    ['Set', new Set()],
  ]) {
    it('rejects a ' + label + ' render option bag', () => {
      assert.throws(
        () => pg.render('p page', options),
        /Expected "options" to be an object-like option bag/,
      );
    });
  }

  it('rejects invalid renderFile options before reading the file', () => {
    var readFileSync = fs.readFileSync;
    var reads = 0;
    fs.readFileSync = function () {
      reads++;
      return readFileSync.apply(this, arguments);
    };
    try {
      assert.throws(
        () => pg.renderFile(path.join(testCasesDir, 'basic.pg'), new Set()),
        /Expected "options" to be an object-like option bag/,
      );
      assert.strictEqual(reads, 0);
    } finally {
      fs.readFileSync = readFileSync;
    }
  });

  it('accepts nullish and frozen option bags without mutating them', () => {
    assert.strictEqual(pg.render('p page', null), '<p>page</p>');
    assert.strictEqual(pg.render('p page', undefined), '<p>page</p>');

    var warnings = [];
    var options = Object.freeze({filename: 'frozen.pg', warnings});
    assert.doesNotThrow(() => pg.render('a(href=‘/x’) link', options));
    assert.strictEqual(warnings.length, 1);
  });
});

describe('warnings', () => {
  var LSQUO = '‘';
  var RSQUO = '’';

  function captureStderr(fn) {
    var original = process.stderr.write;
    var output = '';
    process.stderr.write = function (chunk) {
      output += chunk;
      return true;
    };
    try {
      fn();
    } finally {
      process.stderr.write = original;
    }
    return output;
  }

  function warning(overrides) {
    return Object.assign(
      {
        code: 'PUGNEUM:X',
        message: 'f.pg:1:1\n\nm',
        filename: 'f.pg',
        line: 1,
        column: 1,
      },
      overrides,
    );
  }

  it('collects typographic-quote warnings into a provided array and keeps the value literal', () => {
    var warnings = [];
    var html = pg.render('a(href=' + LSQUO + '/x' + RSQUO + ') T', {
      filename: 'p.pg',
      warnings: warnings,
    });
    assert.strictEqual(html, '<a href="' + LSQUO + '/x' + RSQUO + '">T</a>');
    assert.strictEqual(warnings.length, 1);
    assert.strictEqual(warnings[0].code, 'PUGNEUM:TYPOGRAPHIC_QUOTE_DELIMITER');
  });

  it('collects warnings silently for ordinary, hidden and inherited arrays', () => {
    for (const options of [
      {warnings: []},
      Object.defineProperty({}, 'warnings', {value: []}),
      Object.create({warnings: []}),
    ]) {
      const out = captureStderr(() => pg.render('img', options));
      assert.deepStrictEqual(
        options.warnings.map((w) => w.code),
        ['PUGNEUM:IMG_WITHOUT_ALT'],
      );
      assert.strictEqual(out, '');
    }
  });

  it('rejects an explicitly supplied non-array warning collector', () => {
    assert.throws(
      () => pg.render('p clean', {warnings: new Set()}),
      /Expected "options\.warnings" to be a mutable array/,
    );
  });

  it('treats an undefined warning collector as omitted', () => {
    let reads = 0;
    const options = {
      get warnings() {
        reads++;
        return undefined;
      },
    };
    const out = captureStderr(() => pg.render('img', options));
    assert.equal(reads, 1);
    assert.equal(out.match(/IMG_WITHOUT_ALT/g)?.length, 1);
  });

  it('prints the warning to stderr when no collector is provided', () => {
    var out = captureStderr(function () {
      pg.render('a(href=' + LSQUO + '/x' + RSQUO + ') T', {filename: 'p.pg'});
    });
    assert.match(out, /TYPOGRAPHIC_QUOTE_DELIMITER/);
    assert.match(out, /p\.pg:1/);
  });

  it('clean source produces no warnings and no stderr output', () => {
    var warnings = [];
    var out = captureStderr(function () {
      pg.render('a(href="/x") T', {filename: 'clean.pg', warnings: warnings});
    });
    assert.strictEqual(warnings.length, 0);
    assert.strictEqual(out, '');
  });

  function unusedMixinWarnings(source) {
    var warnings = [];
    pg.render(source, {filename: 'p.pg', warnings: warnings});
    return warnings.filter((w) => w.code === 'PUGNEUM:UNUSED_MIXIN');
  }

  it('warns when a mixin defined in the entry file is never called', () => {
    assert.strictEqual(
      unusedMixinWarnings('mixin unused()\n  p x\np hello').length,
      1,
    );
  });

  it('does not warn when a defined mixin is called', () => {
    assert.strictEqual(
      unusedMixinWarnings('mixin used()\n  p x\n+used()').length,
      0,
    );
  });

  it('warns for the specific redefinition that was never called', () => {
    var warnings = unusedMixinWarnings(
      'mixin item\n  p first\n+item\nmixin item\n  p second',
    );

    assert.deepStrictEqual(
      warnings.map((warning) => warning.line),
      [4],
    );
  });

  it('warns once for each unused same-name declaration', () => {
    var warnings = unusedMixinWarnings(
      'mixin item\n  p first\nmixin item\n  p second',
    );

    assert.deepStrictEqual(
      warnings.map((warning) => warning.line),
      [1, 3],
    );
  });

  it('warns once for an unused nested declaration expanded repeatedly', () => {
    var warnings = unusedMixinWarnings(
      'mixin outer\n  mixin helper\n    p unused\n+outer\n+outer',
    );

    assert.deepStrictEqual(
      warnings.map((warning) => warning.line),
      [2],
    );
  });

  it('emitWarnings collapses duplicate warnings to a single line', () => {
    var dup = warning({
      code: 'PUGNEUM:DUP',
      message: 'f.pg:1:1\n\nmsg',
    });
    var out = captureStderr(function () {
      pg.emitWarnings([Object.assign({}, dup), Object.assign({}, dup)]);
    });
    assert.strictEqual((out.match(/warning DUP/g) || []).length, 1);
  });

  it('keeps distinct accepted warning tuples containing NUL separators', () => {
    var first = warning({code: 'A\0B', filename: 'C', message: 'same'});
    var second = warning({code: 'A', filename: 'B\0C', message: 'same'});
    var warnings = pg.createWarningCollector();
    warnings.push(first, second, Object.assign({}, first));
    assert.deepStrictEqual(warnings, [first, second]);
    var out = captureStderr(() => pg.emitWarnings([first, second, first]));
    assert.strictEqual((out.match(/warning /g) || []).length, 2);
  });

  it('retains different full warnings even when their display is clipped identically', () => {
    var common = 'identifier'.repeat(125);
    var source = [
      'mixin pair(id)',
      '  div(id="#{id}")',
      '  div(id="#{id}")',
      '+pair(' + common + 'A)',
      '+pair(' + common + 'B)',
    ].join('\n');
    var ordinary = [];
    var expected = pg.render(source, {warnings: ordinary});
    assert.strictEqual(ordinary.length, 2);
    assert.strictEqual(ordinary[0].message, ordinary[1].message);
    assert.notStrictEqual(ordinary[0].msg, ordinary[1].msg);
    var warnings = pg.createWarningCollector();
    for (var i = 0; i < 2; i++)
      assert.strictEqual(pg.render(source, {warnings}), expected);
    assert.strictEqual(warnings.length, 2);
    assert.deepStrictEqual(
      warnings.map((entry) => entry.msg),
      ordinary.map((entry) => entry.msg),
    );
    var out = captureStderr(() => pg.emitWarnings([...ordinary, ...ordinary]));
    assert.strictEqual((out.match(/warning DUPLICATE_ID/g) || []).length, 2);
  });

  it('createWarningCollector deduplicates on insertion in first-seen order', () => {
    var first = warning({code: 'PUGNEUM:FIRST'});
    var duplicate = Object.assign({}, first);
    var second = warning({
      code: 'PUGNEUM:SECOND',
      message: 'f.pg:2:1\n\nsecond',
      line: 2,
    });
    var warnings = pg.createWarningCollector();

    assert.strictEqual(warnings.push(first, duplicate), 1);
    for (var i = 0; i < 1024; i++) {
      assert.strictEqual(warnings.push(Object.assign({}, first)), 1);
    }
    assert.strictEqual(warnings.push(second), 2);
    assert.deepStrictEqual(warnings, [first, second]);
  });

  it('emitWarnings keeps warnings that differ in location', () => {
    var a = warning();
    var b = warning({
      message: 'f.pg:2:1\n\nm',
      line: 2,
    });
    var out = captureStderr(function () {
      pg.emitWarnings([a, b]);
    });
    assert.strictEqual((out.match(/warning X/g) || []).length, 2);
  });

  it('emitWarnings keeps warnings sharing a code+location but differing in message', () => {
    // The dedup key now includes the message, so two diagnostics at the same
    // code+location but with different detail are both emitted instead of one
    // silently swallowing the other.
    var a = warning({
      message: 'f.pg:1:1\n\ndetail A',
    });
    var b = warning({
      message: 'f.pg:1:1\n\ndetail B',
    });
    var out = captureStderr(function () {
      pg.emitWarnings([a, b]);
    });
    assert.match(out, /detail A/);
    assert.match(out, /detail B/);
    assert.strictEqual((out.match(/warning X/g) || []).length, 2);
  });

  it('emitWarnings strips the internal PUGNEUM: prefix from the header', () => {
    // The error path treats PUGNEUM: as an internal routing token never shown
    // to users; the warning header must match that convention.
    var w = warning({
      code: 'PUGNEUM:TYPOGRAPHIC_QUOTE_DELIMITER',
      message: 'f.pg:1:1\n\nmsg',
    });
    var out = captureStderr(function () {
      pg.emitWarnings([w]);
    });
    assert.match(out, /warning TYPOGRAPHIC_QUOTE_DELIMITER/);
    assert.doesNotMatch(out, /warning PUGNEUM:/);
  });

  it('emitWarnings validates the entire batch before writing', () => {
    var w = warning();
    var out = captureStderr(function () {
      assert.throws(function () {
        pg.emitWarnings([null, w]);
      }, /warning at index 0/);
      assert.throws(function () {
        pg.emitWarnings([w, {code: 7, message: 'broken'}]);
      }, /warning at index 1/);
    });
    assert.strictEqual(out, '');
  });

  it('emitWarnings requires an array', () => {
    for (const warnings of [null, {}, new Set()]) {
      assert.throws(
        () => pg.emitWarnings(warnings),
        /Expected "warnings" to be an array/,
      );
    }
  });

  it('reports warnings in stage order and stops at the first fatal stage', () => {
    const prefix = 'a(title=‘a’) A\np #(i(title=“b”) B)';
    for (const [tail, code, lines] of [
      [' #{bad1}\nimg', 'INVALID_VARIABLE_NAME', [1, 2]],
      ['\nimg\np @[missing]\nbr\n  p bad', 'UNDEFINED_REFERENCE', [1, 2]],
      ['\nimg\nbr\n  p bad', 'VOID_ELEMENT_WITH_CONTENT', [1, 2, 3]],
    ]) {
      const warnings = [];
      const compilationContext = pg.createCompilationContext();
      assert.throws(
        () => pg.render(prefix + tail, {warnings, compilationContext}),
        {code: 'PUGNEUM:' + code},
      );
      assert.deepEqual(
        warnings.map((w) => w.line),
        lines,
      );
      assert.equal(
        compilationContext.snapshot().used.diagnostics,
        lines.length,
      );
    }
  });

  it('finishes entry diagnostics before loading and isolates dependency warnings', () => {
    const warnings = [];
    let seen;
    const compilationContext = pg.createCompilationContext();
    const source = 'a(title=‘a’) A\np #(i(title=“b”) B)\ninclude part.pg\nimg';
    assert.throws(
      () =>
        pg.render(source, {
          compilationContext,
          filename: 'entry.pg',
          warnings,
          allowUncontainedPathsForTrustedInput: true,
          resolve: () => 'part.pg',
          read(filename, options) {
            seen = {
              entry: warnings.map((w) => w.line),
              loader: options.warnings.slice(),
            };
            return 'p(title=“c”) #{bad1}';
          },
        }),
      {code: 'PUGNEUM:INVALID_VARIABLE_NAME', filename: 'part.pg'},
    );
    assert.deepEqual(seen, {entry: [1, 2], loader: []});
    assert.deepEqual(
      warnings.map((w) => w.filename),
      ['entry.pg', 'entry.pg', 'part.pg'],
    );
    assert.equal(compilationContext.snapshot().used.diagnostics, 3);
  });

  it('stops at the warning limit inside an inline expression', () => {
    const warnings = [];
    const source = 'a(title=‘a’) A\np #(i(title=“b”) B)\nimg';
    assert.throws(
      () => pg.render(source, {warnings, compilationLimits: {diagnostics: 1}}),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        resource: 'diagnostics',
        line: 2,
        column: 13,
      },
    );
    assert.deepEqual(
      warnings.map((w) => w.line),
      [1],
    );
  });

  it('emits collected warnings even when a later stage throws', () => {
    // When render() owns the warnings array, diagnostics collected before a
    // hard error must still reach stderr (finally), not be discarded.
    var out = captureStderr(function () {
      assert.throws(
        function () {
          // Typographic quote (warning) on line 1, undefined reference (hard
          // error) on line 2.
          pg.render('a(href=' + LSQUO + '/x' + RSQUO + ') T\np @[missing]', {
            filename: 'h.pg',
          });
        },
        {code: 'PUGNEUM:UNDEFINED_REFERENCE', line: 2, column: 3},
      );
    });
    assert.match(out, /TYPOGRAPHIC_QUOTE_DELIMITER/);
  });
});
