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
    const ast = walk(parse(lex(source)), (node) => {
      if (node.type === 'Tag') {
        node.type = 'InterpolatedTag';
        node.expr = node.name;
        delete node.name;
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
