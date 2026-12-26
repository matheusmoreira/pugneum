'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {describe, test} = require('node:test');
const pg = require('../');

function project(t, config = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-check-test-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  const write = (name, content) => {
    const filename = path.join(cwd, name);
    fs.mkdirSync(path.dirname(filename), {recursive: true});
    fs.writeFileSync(filename, content);
  };
  write(
    'pugneum.json',
    JSON.stringify({inputDirectory: 'src', outputDirectory: 'site', ...config}),
  );
  write('src/index.pg', 'p Hello');
  return {
    cwd,
    write,
    build: (options) => pg.build(undefined, {cwd, check: true, ...options}),
  };
}

describe('check mode', () => {
  test('no page backlink targets an inherited reference in inert content', (t) => {
    const p = project(t);
    p.write(
      'src/index.pg',
      'template\n  p See^[shipping]\nfootnotes\n  shipping Ships free.',
    );
    assert.deepEqual(p.build().diagnostics, []);
  });

  test('only live footnote markers get backlinks and reference IDs', (t) => {
    const p = project(t);
    const source =
      'noscript: p ^[a]\ntextarea ^[b]\np ^[a]\nfootnotes\n  a First\n  b Second';
    p.write('src/index.pg', source);
    assert.deepEqual(p.build().diagnostics, []);
    const html = pg.render(source);
    assert.equal(html.match(/role="doc-backlink"/g).length, 1);
    assert.equal(html.match(/id="footnote-reference-/g).length, 1);
    assert.match(
      html,
      /<p><sup><a href="#footnote-a" id="footnote-reference-a" role="doc-noteref">\[1\]/,
    );
    assert.match(
      html,
      /<textarea><sup><a href="#footnote-b" role="doc-noteref">\[2\]/,
    );
  });

  test('iframe contents contribute no TOC text or unreachable backlinks', (t) => {
    const p = project(t);
    const source =
      'h1#title Hi\n  iframe(title=test) ^[x]\ntoc\np ^[y]\nfootnotes\n  x First\n  y Second';
    p.write('src/index.pg', source);
    assert.deepEqual(p.build().diagnostics, []);
    const html = pg.render(source);
    assert.match(html, /href="#title">Hi<\/a>/);
    assert.match(html, /href="#footnote-x" role="doc-noteref">\[1\]/);
    assert.match(
      html,
      /href="#footnote-y" id="footnote-reference-y" role="doc-noteref">\[2\]/,
    );
    assert.doesNotMatch(html, /footnote-reference-x/);
  });

  test('a UTF-8 signature preserves the head and first-line columns', (t) => {
    const p = project(t, {assets: [{from: 'raw.html', to: '.'}]});
    const html =
      '\uFEFF<!doctype html><head id="meta"><title>Test</title></head>' +
      '<body><a href="#meta">Head</a><img></body>';
    p.write('raw.html', html);
    assert.deepEqual(
      p.build().diagnostics.map(({code, location}) => [code, location.column]),
      [['PUGNEUM:IMG_WITHOUT_ALT', html.indexOf('<img>') + 1]],
    );
  });

  test('checks live SVG title children and preserves HTML source locations', (t) => {
    const p = project(t, {assets: [{from: 'raw.html', to: '.'}]});
    p.write(
      'raw.html',
      '<svg><title><span id="desc">Chart</span>\r\n😃<img src="missing.png"></title></svg>' +
        '<a href="#desc">Details</a><template><img src="stored.png"></template>',
    );
    assert.deepEqual(
      p
        .build()
        .diagnostics.map(({code, location}) => [
          code,
          location.line,
          location.column,
        ]),
      [
        ['PUGNEUM:IMG_WITHOUT_ALT', 2, 3],
        ['PUGNEUM:BROKEN_LINK', 2, 3],
      ],
    );
  });

  test('label targets must be controls in the HTML namespace', (t) => {
    const p = project(t);
    p.write(
      'src/index.pg',
      [
        'label(for=foreign) Foreign',
        'label(for=custom) Custom',
        'label(for=integrated) Integrated',
        'math',
        '  annotation-xml#foreign(encoding="application/xml")',
        '  annotation-xml(encoding="text/html")',
        '    input#integrated',
        'x-control#custom',
      ].join('\n'),
    );
    const result = p.build();
    assert.deepEqual(
      result.diagnostics.map((d) => d.code),
      ['PUGNEUM:INVALID_LABEL_TARGET'],
    );
    assert.match(result.diagnostics[0].message, /foreign/);
  });

  test('canonicalizes local separators and ignores opaque or outside-mount URLs', (t) => {
    const p = project(t, {siteUrl: 'https://example.test/blog/'});
    p.write('src/guide/post.pg', 'h1#target Post');
    p.write('src/guide/index.pg', 'p Guide');
    p.write(
      'src/index.pg',
      [
        'a(href="/blog//guide///post.html#target") Post',
        'a(href="/blog//guide///") Guide',
        'a(href="blob:https://example.test/token") Blob',
        'a(href="/api/feature%2Fname") API',
      ].join('\n'),
    );
    assert.deepEqual(p.build().diagnostics, []);
  });

  test('checks equivalent encoded mounts against the same output root', (t) => {
    const p = project(t, {siteUrl: 'https://example.test/%62log/'});
    p.write('src/post.pg', 'h1#heading Post');
    p.write(
      'src/index.pg',
      [
        'a(href="post.html#heading") Relative',
        'a(href="/blog/post.html#heading") Root',
        'a(href="https://example.test/%62log/post.html#heading") Absolute',
        'a(href="/blogger/unmanaged.html") Outside mount',
      ].join('\n'),
    );
    assert.deepEqual(p.build().diagnostics, []);
    p.write(
      'src/index.pg',
      [
        'a(href="/blog/missing.html") Missing',
        'a(href="/%62log/post.html#missing") Missing fragment',
      ].join('\n'),
    );
    assert.deepEqual(
      p.build().diagnostics.map((entry) => entry.code),
      ['PUGNEUM:BROKEN_LINK', 'PUGNEUM:BROKEN_FRAGMENT'],
    );
  });

  test('SVG element references require IDs while anchors allow navigation fallbacks', (t) => {
    const p = project(t);
    p.write(
      'src/index.pg',
      [
        'a(name="legacy")',
        'a(href="#top") Top',
        'svg',
        '  a(href="#legacy") Link',
        '  a(href="#top") Top',
        '  use(href="#legacy")',
        '  textPath(href="#%74op")',
        '  path#present',
        '  animate(href="#%70resent")',
      ].join('\n'),
    );
    const {diagnostics} = p.build();
    assert.deepEqual(
      diagnostics.map((d) => d.code),
      Array(2).fill('PUGNEUM:BROKEN_FRAGMENT'),
    );
    assert.match(diagnostics[0].message, /#legacy/);
    assert.match(diagnostics[1].message, /#%74op/);
  });

  test('check retains author warnings that depend on fallback markup', (t) => {
    const p = project(t);
    for (const order of [
      ['noscript: p#help', 'p#help'],
      ['p#help', 'noscript: p#help'],
    ]) {
      p.write(
        'src/index.pg',
        [
          'body',
          ...[...order, 'p#help', 'noscript: img', 'img'].map(
            (line) => '  ' + line,
          ),
        ].join('\n'),
      );
      const result = p.build({warningsAsErrors: ['DUPLICATE_ID']});
      assert.equal(result.ok, false);
      assert.deepEqual(
        result.diagnostics.map((d) => [d.code, d.severity]).sort(),
        [
          ['PUGNEUM:DUPLICATE_ID', 'error'],
          ['PUGNEUM:DUPLICATE_ID', 'error'],
          ['PUGNEUM:IMG_WITHOUT_ALT', 'warning'],
          ['PUGNEUM:IMG_WITHOUT_ALT', 'warning'],
        ],
      );
    }
  });

  test('an ID on noscript itself receives one output diagnostic', (t) => {
    const p = project(t);
    for (const order of [
      ['p#help', 'noscript#help'],
      ['noscript#help', 'p#help'],
    ]) {
      p.write('src/index.pg', 'body\n  ' + order.join('\n  '));
      const result = p.build({warningsAsErrors: ['DUPLICATE_ID']});
      assert.deepEqual(
        result.diagnostics.map((d) => [d.code, d.severity]),
        [['PUGNEUM:DUPLICATE_ID', 'error']],
      );
    }
  });

  test('fallback warnings from a shared mixin survive either call order', (t) => {
    const p = project(t);
    for (const calls of [
      ['+pic', 'noscript: +pic'],
      ['noscript: +pic', '+pic'],
    ]) {
      p.write(
        'src/index.pg',
        'mixin pic\n  img#x\nbody\n  p#x\n  ' + calls.join('\n  '),
      );
      const {diagnostics} = p.build();
      for (const code of ['PUGNEUM:IMG_WITHOUT_ALT', 'PUGNEUM:DUPLICATE_ID']) {
        const matches = diagnostics.filter((d) => d.code === code);
        assert.equal(matches.length, 2);
        assert.deepEqual(matches.map((d) => d.location.line).sort(), [1, 2]);
      }
      assert.equal(p.build({check: false}).diagnostics.length, 2);
    }
  });

  test('fallback links are inactive and fallback IDs are unreachable', (t) => {
    const p = project(t);
    p.write(
      'src/index.pg',
      'noscript: a#directions(href="missing") Help\na(href="#directions") Directions',
    );
    assert.deepEqual(
      p.build().diagnostics.map((d) => d.code),
      ['PUGNEUM:BROKEN_FRAGMENT'],
    );
  });

  test('checks SVG paths, paint servers and animation targets', (t) => {
    const p = project(t);
    const elements = [
      'a',
      'image',
      'use',
      'textPath',
      'mpath',
      'linearGradient',
      'radialGradient',
      'pattern',
      'animate',
      'animateMotion',
      'animateTransform',
      'set',
    ];
    p.write(
      'src/index.pg',
      [
        'svg',
        '  path#present',
        ...elements.map((tag) => '  ' + tag + '(href="#missing-' + tag + '")'),
        '  textPath(xlink:href="#missing-legacy")',
        '  linearGradient(href="#present" xlink:href="#ignored")',
        '  g(href="#ignored")',
        '  foreignObject: pattern(href="#ignored")',
        'set(href="#ignored")',
      ].join('\n'),
    );
    const {diagnostics} = p.build();
    const targets = [...elements, 'legacy'];
    assert.equal(diagnostics.length, targets.length);
    for (const [index, target] of targets.entries()) {
      assert.equal(diagnostics[index].code, 'PUGNEUM:BROKEN_FRAGMENT');
      assert.ok(diagnostics[index].message.includes('#missing-' + target));
    }
  });

  test('checks SVG resource hrefs in their namespace and honors href precedence', (t) => {
    const p = project(t, {assets: [{from: 'static', to: '.'}]});
    p.write('static/present.png', 'image');
    p.write('static/present.js', '/* example */');
    p.write('static/present.svg', '<svg></svg>');
    p.write(
      'src/index.pg',
      [
        'svg',
        '  filter',
        '    feImage(href="missing-feimage.png")',
        '    feImage(href="present.png" xlink:href="ignored.png")',
        '    feImage(xlink:href="missing-legacy.png")',
        '  script(href="missing-svg.js")',
        '  script(href="present.js" src="ignored-src.js")',
        '  image(href="present.png")',
        '  use(href="present.svg")',
        '  foreignObject',
        '    script(src="present.js" href="ignored-html-href.js")',
        'script(src="missing-html.js")',
        'script(href="ignored-html.js")',
        'feimage(href="ignored-outside-svg.png")',
      ].join('\n'),
    );
    const result = p.build();
    assert.deepStrictEqual(
      result.diagnostics.map((entry) => entry.code),
      Array(4).fill('PUGNEUM:BROKEN_LINK'),
    );
    for (const [index, filename] of [
      'missing-feimage.png',
      'missing-legacy.png',
      'missing-svg.js',
      'missing-html.js',
    ].entries())
      assert.ok(result.diagnostics[index].message.includes(filename));
  });

  test('TOC links use the reference alphabet and target their own heading', (t) => {
    const p = project(t);
    const ids = ['café', '章', 'guide-2/v1.0', 'C++', 'a_b', 'a\u0301'];
    const source = [
      'toc',
      ...ids.map((id) => 'h2(id="' + id + '") ' + id),
    ].join('\n');
    const html = pg.render(source);
    for (const id of ids)
      assert.ok(html.includes('<a href="#' + id + '">' + id + '</a>'));
    p.write('src/index.pg', source);
    assert.deepEqual(p.build().diagnostics, []);
  });

  test('the TOC skips noscript headings while preserving fallback HTML', (t) => {
    const p = project(t);
    const source = [
      'toc',
      'h1#map Getting here',
      'noscript',
      '  section',
      '    h2#directions Written directions',
      '    p Take the second exit.',
    ].join('\n');
    const html = pg.render(source);
    assert.ok(html.includes('<a href="#map">Getting here</a>'));
    assert.ok(html.includes('<h2 id="directions">Written directions</h2>'));
    assert.ok(!html.includes('href="#directions"'));
    p.write('src/index.pg', source);
    assert.deepEqual(p.build().diagnostics, []);
  });

  test('only headings used by a TOC must have unambiguous IDs', () => {
    for (const id of [
      'v%2F',
      'v%252F',
      'caf%C3%A9',
      'a:~:b',
      'api:v2',
      'any:thing',
      '<literal>',
    ]) {
      const heading = 'h2(id="' + id + '") Heading';
      assert.equal(pg.render(heading), '<h2 id="' + id + '">Heading</h2>');
      const source = 'toc\n' + heading;
      assert.throws(() => pg.render(source), {
        code: 'PUGNEUM:INVALID_TOC_ID',
        line: 2,
        column: 4,
        source,
      });
    }
    const html = pg.render(
      'toc\nh2#main Main\np(id="api:v2") Text\ntemplate\n  h2(id="x%y") Stored',
    );
    assert.ok(html.includes('<p id="api:v2">Text</p>'));
    assert.ok(html.includes('<h2 id="x%y">Stored</h2>'));
  });

  test('matches literal fragment IDs and names before decoded fallback', (t) => {
    const p = project(t, {assets: [{from: 'static', to: '.'}]});
    p.write(
      'static/raw.html',
      '<i id="caf%C3%A9"></i><a name="legacy%20name"></a><i id="bad%name"></i>',
    );
    p.write('static/decoded.html', '<i id="café"></i>');
    p.write(
      'src/index.pg',
      [
        'a(href="raw.html#caf%C3%A9") raw',
        'a(href="raw.html#legacy%20name") name',
        'a(href="raw.html#bad%name") percent',
        'a(href="decoded.html#caf%C3%A9") decoded',
        'a(href="decoded.html#TOP") top',
        'a(href="decoded.html#caf%C3%A9:~:text=Heading") text',
        'a(href="decoded.html#absent") missing',
      ].join('\n'),
    );
    const result = p.build();
    assert.deepStrictEqual(
      result.diagnostics.map((entry) => entry.code),
      ['PUGNEUM:BROKEN_FRAGMENT'],
    );
    assert.match(result.diagnostics[0].message, /#absent/);
  });

  test('locates copied HTML diagnostics across mixed line endings', (t) => {
    const p = project(t, {assets: [{from: 'static', to: '.'}]});
    p.write('static/copy.html', '<p>Title</p>\r<img>\r\n <img>\n  <img>');
    assert.deepEqual(
      p
        .build()
        .diagnostics.map(({location}) => [location.line, location.column]),
      [
        [2, 1],
        [3, 2],
        [4, 3],
      ],
    );
  });

  test('inspects relationships in copied and secondary generated HTML', (t) => {
    const p = project(t, {assets: [{from: 'static', to: '.'}]});
    p.write('src/index.pg', 'a(href="copy.html#present") Valid copied target');
    p.write(
      'static/copy.html',
      '<h2 id="present">Heading</h2><a href="missing-copy.html">Broken</a>',
    );
    p.write('src/second.pg', 'label(for="missing-control") Name');
    const result = p.build();
    assert.deepStrictEqual(
      result.diagnostics.map((entry) => [
        entry.code,
        path.basename(entry.location.filename),
      ]),
      [
        ['PUGNEUM:BROKEN_LINK', 'copy.html'],
        ['PUGNEUM:INVALID_LABEL_TARGET', 'second.html'],
      ],
    );
  });

  test('checks missing srcset-only candidates after valid and data URLs', (t) => {
    const p = project(t, {assets: [{from: 'static', to: '.'}]});
    p.write('static/present.png', 'image');
    p.write(
      'src/index.pg',
      [
        'img(alt="" src="present.png" srcset="present.png 1x, missing-img.png 2x")',
        'picture',
        '  source(srcset="data:image/png;base64,AAAA 1x, missing-source.png 2x")',
      ].join('\n'),
    );
    const result = p.build();
    assert.deepStrictEqual(
      result.diagnostics.map((entry) => entry.code),
      ['PUGNEUM:BROKEN_LINK', 'PUGNEUM:BROKEN_LINK'],
    );
    assert.match(result.diagnostics[0].message, /missing-img\.png/);
    assert.match(result.diagnostics[1].message, /missing-source\.png/);
  });

  test('each output check switch suppresses only its own relationship diagnostics', (t) => {
    const assets = [{from: 'static', to: '.'}];
    const p = project(t, {assets});
    p.write(
      'static/checks.html',
      '<img src="absent.png"><label for="absent">Name</label><i id="dup"></i><i id="dup"></i>',
    );
    const codes = {
      links: 'PUGNEUM:BROKEN_LINK',
      references: 'PUGNEUM:INVALID_LABEL_TARGET',
      images: 'PUGNEUM:IMG_WITHOUT_ALT',
      duplicates: 'PUGNEUM:DUPLICATE_ID',
    };
    for (const disabled of [undefined, ...Object.keys(codes)]) {
      p.write(
        'pugneum.json',
        JSON.stringify({
          inputDirectory: 'src',
          outputDirectory: 'site',
          assets,
          checks: disabled ? {[disabled]: false} : true,
        }),
      );
      assert.deepStrictEqual(
        p
          .build()
          .diagnostics.map((entry) => entry.code)
          .sort(),
        Object.entries(codes)
          .filter(([key]) => key !== disabled)
          .map(([, code]) => code)
          .sort(),
      );
    }
  });

  test('collects independent failures in path order without creating the output directory', (t) => {
    const p = project(t);
    p.write('src/a.pg', 'p(');
    p.write('src/z.pg', '+missing');
    const result = p.build();
    assert.strictEqual(result.ok, false);
    assert.deepStrictEqual(
      result.diagnostics.map((entry) => path.basename(entry.location.filename)),
      ['a.pg', 'z.pg'],
    );
    assert.strictEqual(result.published, false);
    assert.ok(!fs.existsSync(path.join(p.cwd, 'site')));
  });

  test('checks copied HTML, local fragments, labels, and ARIA targets', (t) => {
    const p = project(t, {assets: [{from: 'static', to: '.'}]});
    p.write('static/other.html', '<h2 id="present">Other</h2>');
    p.write(
      'static/relationships.html',
      '<img src="missing.png"><label for="absent">Name</label><div aria-labelledby="absent" aria-describedby="hint"></div><a href="other.html#absent">Jump</a><i id="duplicate"></i><i id="duplicate"></i>',
    );
    const result = p.build();
    const codes = result.diagnostics.map((entry) => entry.code);
    assert.deepEqual(
      result.diagnostics
        .filter((d) => d.code === 'PUGNEUM:MISSING_ID_TARGET')
        .map((d) => d.message)
        .sort(),
      [
        "aria-describedby refers to missing id 'hint'",
        "aria-labelledby refers to missing id 'absent'",
      ],
    );
    for (const code of [
      'IMG_WITHOUT_ALT',
      'BROKEN_LINK',
      'INVALID_LABEL_TARGET',
      'MISSING_ID_TARGET',
      'BROKEN_FRAGMENT',
      'DUPLICATE_ID',
    ])
      assert.ok(codes.includes('PUGNEUM:' + code), code);
    assert.strictEqual(
      codes.filter((code) => code === 'PUGNEUM:DUPLICATE_ID').length,
      1,
    );
    assert.ok(
      result.diagnostics.every((entry) =>
        entry.location.filename.endsWith('relationships.html'),
      ),
    );
  });

  test('resolves effective bases, encoded names, directories, srcset, and legacy anchors', (t) => {
    const p = project(t, {
      siteUrl: 'https://example.test/blog/',
      assets: [{from: 'static', to: '.'}],
    });
    p.write('static/images/a b.png', Buffer.from([0, 1]));
    p.write(
      'static/guide/index.html',
      '<h2 id="café">Heading</h2><a name="legacy"></a>',
    );
    p.write(
      'src/index.pg',
      [
        'base(href="https://example.test/blog/guide/")',
        'a(href="?q=1#caf%C3%A9") A',
        'a(href="#legacy") B',
        'a(href="#top") Top',
        'a(href="https://external.test/missing") External',
        'img(alt="" src="../images/a%20b.png" srcset="data:image/png;base64,AAAA 1x, ../images/a%20b.png 2x")',
        'input#name',
        'label(for="name") Name',
        'label Implicit',
        '  input',
      ].join('\n'),
    );
    const result = p.build();
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.deepStrictEqual(result.diagnostics, []);
  });

  test('excludes undeclared assets and stale outputs from the future site', (t) => {
    const p = project(t);
    p.write('src/old.pg', 'h1#old Old');
    assert.strictEqual(p.build({check: false}).ok, true);
    p.write('site/manual.css', 'body{}');
    fs.unlinkSync(path.join(p.cwd, 'src/old.pg'));
    p.write(
      'src/index.pg',
      'link(rel=stylesheet href=manual.css)\na(href="old.html#old") Stale',
    );
    const result = p.build();
    assert.deepEqual(
      result.diagnostics.map((d) => d.code),
      ['PUGNEUM:BROKEN_LINK', 'PUGNEUM:BROKEN_LINK'],
    );
    assert.equal(
      fs.readFileSync(path.join(p.cwd, 'site/manual.css'), 'utf8'),
      'body{}',
    );
    assert.ok(fs.existsSync(path.join(p.cwd, 'site/old.html')));
  });

  test('emits consistent JSON results for limits, configuration errors and selected warning failures', (t) => {
    const p = project(t, {checks: {links: false}});
    p.write('src/index.pg', 'img(src="decorative.png")');
    const run = (...args) =>
      spawnSync(
        process.execPath,
        [path.join(__dirname, '../cli.js'), '--diagnostics=json', ...args],
        {cwd: p.cwd, encoding: 'utf8', timeout: 10000},
      );
    const result = run('--check', '--warnings-as-errors=IMG_WITHOUT_ALT');
    assert.strictEqual(result.status, 6, result.stderr);
    assert.strictEqual(result.stderr, '');
    assert.strictEqual(
      JSON.parse(result.stdout).diagnostics[0].severity,
      'error',
    );
    assert.deepStrictEqual(
      JSON.parse(result.stdout).diagnostics.map((entry) => entry.code),
      ['PUGNEUM:IMG_WITHOUT_ALT'],
    );
    const invalidArg = run('--bad');
    assert.strictEqual(invalidArg.status, 1);
    assert.strictEqual(JSON.parse(invalidArg.stdout).ok, false);
    p.write('pugneum.json', '{');
    const invalid = run('--check');
    assert.strictEqual(invalid.status, 1);
    assert.strictEqual(invalid.stderr, '');
    assert.match(
      JSON.parse(invalid.stdout).diagnostics[0].message,
      /Invalid JSON/,
    );
    p.write('src/index.pg', 'p Hello');
    p.write(
      'pugneum.json',
      JSON.stringify({
        inputDirectory: 'src',
        outputDirectory: 'site',
        compilationLimits: {sourceBytes: 1},
      }),
    );
    const limited = run('--check');
    assert.equal(limited.status, 6);
    assert.deepEqual(JSON.parse(limited.stdout).diagnostics[0].details, {
      resource: 'sourceBytes',
      attempted: 7,
      limit: 1,
    });
    for (const output of [result, invalidArg, invalid, limited]) {
      const report = JSON.parse(output.stdout);
      assert.equal(report.schemaVersion, 2);
      assert.ok(report.diagnostics.length > 0);
      assert.ok(report.diagnostics.every((entry) => entry.schemaVersion === 2));
    }
  });

  test('warnings-as-errors also prevents normal publication and template content is inert', (t) => {
    const p = project(t, {warningsAsErrors: ['IMG_WITHOUT_ALT']});
    assert.strictEqual(p.build({check: false}).published, true);
    p.write('src/index.pg', 'img(src="missing.png")');
    const result = p.build({check: false});
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.published, false);
    assert.strictEqual(
      fs.readFileSync(path.join(p.cwd, 'site/index.html'), 'utf8'),
      '<p>Hello</p>',
    );
    p.write(
      'src/index.pg',
      [
        'template',
        '  img(src="missing.png")',
        '  label(for="missing") Inert',
      ].join('\n'),
    );
    assert.strictEqual(p.build().ok, true);
  });
});
