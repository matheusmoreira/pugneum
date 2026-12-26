'use strict';

var assert = require('node:assert/strict');
var fs = require('node:fs');
var path = require('node:path');
var {describe, test} = require('node:test');
var render = require('../');

var packageRoot = path.resolve(__dirname, '..');

const {
  block,
  tag,
  text,
  comment,
  footnoteBody,
  footnoteSeparator,
  namedBlock,
  variable,
  attr,
} = require('../../../test/helpers/render-ast');

describe('basic rendering', () => {
  test('empty block', () => {
    assert.strictEqual(render(block([])), '');
  });

  test('text node', () => {
    assert.strictEqual(render(block([text('hello')])), 'hello');
  });

  test('leading literal newlines survive an HTML parse and count toward output bytes', () => {
    const literal = () => block([text(''), block([text('\nHello')])]);
    for (const name of ['pre', 'TEXTAREA']) {
      const tree = tag(name, [], [literal()]);
      const expected = '<' + name + '>\n\nHello</' + name + '>';
      assert.equal(render(tree), expected);
      assert.equal(
        render(tag(name, [], [footnoteBody([text(''), literal()])])),
        expected,
      );
      const trusted = footnoteBody([{type: 'Html', val: '\nHello'}]);
      assert.equal(
        render(tag(name, [], [trusted])),
        '<' + name + '>\nHello</' + name + '>',
      );
      assert.throws(
        () =>
          render(tree, {compilationLimits: {outputBytes: expected.length - 1}}),
        {code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED', resource: 'outputBytes'},
      );
    }
    assert.equal(
      render(tag('pre', [], [{type: 'Html', val: '\nRaw'}])),
      '<pre>\nRaw</pre>',
    );
    assert.equal(
      render(tag('pre', [], [tag('i'), literal()])),
      '<pre><i></i>\nHello</pre>',
    );
    assert.equal(
      render(tag('svg', [], [tag('textarea', [], [literal()])])),
      '<svg><textarea>\nHello</textarea></svg>',
    );
  });

  test('a buffered comment preserves literal start tags and newlines', () => {
    assert.equal(
      render(block([comment('', true, [tag('pre', [], [text('\nHello')])])])),
      '<!--<pre>\nHello</pre>-->',
    );
    assert.equal(
      render(tag('template', [], [tag('pre', [], [text('\nHello')])])),
      '<template><pre>\n\nHello</pre></template>',
    );
  });

  test('tag with text', () => {
    assert.strictEqual(
      render(block([tag('p', [], [text('hi')])])),
      '<p>hi</p>',
    );
  });

  test('nested tags', () => {
    assert.strictEqual(
      render(block([tag('div', [], [tag('span', [], [text('x')])])])),
      '<div><span>x</span></div>',
    );
  });
});

test('malformed child records retain their containing node diagnostic location', () => {
  const filename = '/virtual/generated.pg';
  const source = '\n'.repeat(11) + '   generated source';
  for (const malformed of [
    tag('b', [null]),
    tag('b', [false]),
    block([42]),
    block([null]),
  ]) {
    Object.assign(malformed, {filename, line: 12, column: 4});
    let reads = 0;
    const sources = Object.defineProperty({}, filename, {
      get() {
        reads++;
        return source;
      },
    });
    assert.throws(
      () => render(block([malformed]), {filename: 'entry.pg', sources}),
      (failure) => {
        assert.equal(failure.code, 'PUGNEUM:INVALID_AST');
        assert.equal(failure.filename, filename);
        assert.equal(failure.line, 12);
        assert.equal(failure.column, 4);
        assert.equal(failure.source, source);
        return true;
      },
    );
    assert.equal(reads, 1);
  }
});

describe('footnote line joining', () => {
  test('joins only segments that produce meaningful output', () => {
    assert.strictEqual(
      render(
        footnoteBody([
          footnoteSeparator(),
          text('  '),
          footnoteSeparator(),
          text('first'),
          footnoteSeparator(),
          text(''),
          footnoteSeparator(),
          text('last'),
          footnoteSeparator(),
        ]),
      ),
      'first last',
    );
  });
});

describe('attributes', () => {
  test('linked attribute values are literal even when they resemble interpolation', () => {
    assert.equal(
      render(tag('p', [attr('title', '#{name}&')])),
      '<p title="#{name}&amp;"></p>',
    );
  });
  test('repeated attributes fail at the second spelling except for class', () => {
    for (const name of ['title', 'id']) {
      const duplicate = attr(name.toUpperCase(), 'second', 2);
      duplicate.column = 8;
      assert.throws(() => render(tag('p', [attr(name, 'first'), duplicate])), {
        code:
          name === 'id'
            ? 'PUGNEUM:DUPLICATE_ID'
            : 'PUGNEUM:DUPLICATE_ATTRIBUTE',
        line: 2,
        column: 8,
      });
    }
    assert.equal(
      render(tag('p', [attr('CLASS', 'one'), attr('class', 'two')])),
      '<p class="one two"></p>',
    );
  });

  test('string attribute', () => {
    var attrs = [attr('href', '/home')];
    assert.strictEqual(
      render(block([tag('a', attrs, [text('link')])])),
      '<a href="/home">link</a>',
    );
  });

  test('boolean attribute', () => {
    var attrs = [attr('disabled', true)];
    assert.strictEqual(
      render(block([tag('input', attrs)])),
      '<input disabled>',
    );
  });

  test('multiple classes joined with spaces', () => {
    var attrs = [attr('class', 'a'), attr('class', 'b')];
    assert.strictEqual(
      render(block([tag('div', attrs)])),
      '<div class="a b"></div>',
    );
  });

  test('a valueless class attribute is preserved', () => {
    var attrs = [attr('class', true)];
    assert.strictEqual(render(block([tag('div', attrs)])), '<div class></div>');
  });

  test('class coalescing uses ASCII-case-insensitive HTML identity', () => {
    var attrs = [attr('CLASS', 'a'), attr('Class', true), attr('class', 'b')];
    assert.strictEqual(
      render(block([tag('div', attrs)])),
      '<div class="a b"></div>',
    );
  });

  test('quotes in attribute values are escaped', () => {
    var attrs = [
      {
        name: 'title',
        val: 'say "hello"',
        line: 1,
        column: 1,
      },
    ];
    assert.strictEqual(
      render(block([tag('span', attrs, [text('x')])])),
      '<span title="say &quot;hello&quot;">x</span>',
    );
  });

  test('quotes in class values are escaped', () => {
    var attrs = [attr('class', 'a"b')];
    assert.strictEqual(
      render(block([tag('div', attrs)])),
      '<div class="a&quot;b"></div>',
    );
  });
});

describe('void elements', () => {
  test('self-closing by tag name', () => {
    assert.strictEqual(render(block([tag('br')])), '<br>');
    assert.strictEqual(render(block([tag('hr')])), '<hr>');
    assert.strictEqual(render(block([tag('img')])), '<img>');
  });

  test('a selfClosing flag cannot leave a non-void HTML element dangling', () => {
    assert.strictEqual(
      render(
        block([
          tag('custom', [], [], {selfClosing: true}),
          tag('p', [], [text('sibling')]),
        ]),
      ),
      '<custom></custom><p>sibling</p>',
    );
    assert.strictEqual(
      render(
        block([tag('custom', [], [text('content')], {selfClosing: true})]),
      ),
      '<custom>content</custom>',
    );
  });

  test('void element with whitespace-only content is allowed', () => {
    assert.strictEqual(
      render(block([tag('br', [], [text(' \t\r\n\f ')])])),
      '<br>',
    );
  });

  test('void formatting remains transparent through nested blocks', () => {
    for (const children of [[], [text(' \t\r\n\f ')]])
      assert.equal(
        render(block([tag('br', [], [block([block(children)])])])),
        '<br>',
      );
    for (const child of [text('\u00a0'), text('content'), tag('span')])
      assert.throws(
        () => render(block([tag('br', [], [block([block([child])])])])),
        {
          code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        },
      );
  });

  test('void elements discard opaque source comments through transparent blocks', () => {
    for (const child of [
      comment(' Private note', false),
      comment(' Private example', false, [variable('missing')]),
    ]) {
      assert.equal(
        render(block([tag('meta', [], [block([child])])])),
        '<meta>',
      );
    }
    for (const child of [
      comment(' Public note', true),
      comment(' Public example', true, []),
    ]) {
      assert.throws(() => render(block([tag('meta', [], [block([child])])])), {
        code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
      });
    }
  });

  test('non-ASCII spaces remain substantive void content across namespaces', () => {
    for (const space of ['\u00a0', '\u2003', '\u202f']) {
      for (const name of ['br', 'BR']) {
        const node = tag(name, [], [text(space)]);
        assert.throws(
          () => render(block([node])),
          (err) => err.code === 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        );
        assert.equal(
          render(block([tag('svg', [], [node])])),
          '<svg><' + name + '>' + space + '</' + name + '></svg>',
        );
        assert.throws(
          () =>
            render(block([tag('svg', [], [tag('foreignObject', [], [node])])])),
          (err) => err.code === 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
        );
      }
    }
  });

  test('void element with content throws VOID_ELEMENT_WITH_CONTENT', () => {
    assert.throws(
      () => render(block([tag('br', [], [text('content')])])),
      (err) => err.code === 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    );
  });

  test('mixed-case HTML void names preserve spelling and void semantics', () => {
    assert.strictEqual(render(block([tag('BR')])), '<BR>');
    assert.strictEqual(render(block([tag('iMg')])), '<iMg>');
    assert.throws(
      () => render(block([tag('Br', [], [text('content')])])),
      (err) => err.code === 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT',
    );
  });
});

describe('SVG foreign elements', () => {
  test('MathML retains foreign children and applies its HTML integration rules', () => {
    const source = (encoding, content) =>
      block([
        tag(
          'math',
          [],
          [tag('annotation-xml', [{name: 'encoding', val: encoding}], content)],
        ),
      ]);
    assert.equal(
      render(source('application/xml', [tag('source', [], [text('data')])])),
      '<math><annotation-xml encoding="application/xml"><source>data</source></annotation-xml></math>',
    );
    for (const encoding of ['text/html', 'APPLICATION/XHTML+XML']) {
      assert.throws(
        () => render(source(encoding, [tag('source', [], [text('data')])])),
        {code: 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT'},
      );
    }
    assert.equal(
      render(source('application/xml', [tag('svg', [], [tag('rect')])])),
      '<math><annotation-xml encoding="application/xml"><svg><rect /></svg></annotation-xml></math>',
    );
    assert.equal(
      render(
        block([
          tag(
            'math',
            [],
            [
              tag(
                'mtext',
                [],
                [
                  tag('br'),
                  tag('mglyph', [], [tag('source', [], [text('data')])]),
                ],
              ),
            ],
          ),
        ]),
      ),
      '<math><mtext><br><mglyph><source>data</source></mglyph></mtext></math>',
    );
  });

  test('an empty rect uses compact SVG syntax', () => {
    var attrs = [
      attr('x', '0'),
      attr('y', '0'),
      attr('width', '100'),
      attr('height', '50'),
    ];
    assert.strictEqual(
      render(block([tag('svg', [], [tag('rect', attrs)])])),
      '<svg><rect x="0" y="0" width="100" height="50" /></svg>',
    );
  });

  test('an empty circle uses compact SVG syntax', () => {
    var attrs = [attr('cx', '50'), attr('cy', '50'), attr('r', '25')];
    assert.strictEqual(
      render(block([tag('svg', [], [tag('circle', attrs)])])),
      '<svg><circle cx="50" cy="50" r="25" /></svg>',
    );
  });

  test('an empty line uses compact SVG syntax', () => {
    var attrs = [
      attr('x1', '0'),
      attr('y1', '0'),
      attr('x2', '100'),
      attr('y2', '100'),
    ];
    assert.strictEqual(
      render(block([tag('svg', [], [tag('line', attrs)])])),
      '<svg><line x1="0" y1="0" x2="100" y2="100" /></svg>',
    );
  });

  test('an empty path uses compact SVG syntax', () => {
    var attrs = [attr('d', 'M0 0 L100 100')];
    assert.strictEqual(
      render(block([tag('svg', [], [tag('path', attrs)])])),
      '<svg><path d="M0 0 L100 100" /></svg>',
    );
  });

  test('SVG container elements retain explicit end tags', () => {
    assert.strictEqual(
      render(block([tag('svg', [], [tag('rect')])])),
      '<svg><rect /></svg>',
    );
    assert.strictEqual(
      render(block([tag('svg', [], [tag('g', [], [tag('circle')])])])),
      '<svg><g><circle /></g></svg>',
    );
    assert.strictEqual(
      render(block([tag('svg', [], [tag('text', [], [text('hello')])])])),
      '<svg><text>hello</text></svg>',
    );
    assert.strictEqual(
      render(
        block([
          tag(
            'svg',
            [],
            [
              tag(
                'use',
                [
                  {
                    name: 'href',
                    val: '#icon',
                    line: 1,
                    column: 1,
                  },
                ],
                [text('')],
              ),
            ],
          ),
        ]),
      ),
      '<svg><use href="#icon"></use></svg>',
    );
    assert.strictEqual(
      render(
        block([
          tag(
            'svg',
            [],
            [
              tag(
                'image',
                [
                  {
                    name: 'href',
                    val: 'pic.png',
                    line: 1,
                    column: 1,
                  },
                ],
                [text('')],
              ),
            ],
          ),
        ]),
      ),
      '<svg><image href="pic.png"></image></svg>',
    );
  });

  test('non-empty SVG shapes retain descriptive and animation children', () => {
    assert.strictEqual(
      render(
        block([
          tag(
            'svg',
            [],
            [
              tag('rect', [], [tag('title', [], [text('A square')])]),
              tag('path', [], [tag('desc', [], [text('A route')])]),
              tag(
                'animateMotion',
                [],
                [tag('mpath', [attr('href', '#route')])],
              ),
            ],
          ),
        ]),
      ),
      '<svg><rect><title>A square</title></rect>' +
        '<path><desc>A route</desc></path>' +
        '<animateMotion><mpath href="#route"></mpath></animateMotion></svg>',
    );
  });

  test('SVG-like names in HTML remain ordinary paired elements', () => {
    assert.strictEqual(
      render(
        block([
          tag('rect', [], [tag('span', [], [text('ordinary')])]),
          tag('p', [], [text('sibling')]),
        ]),
      ),
      '<rect><span>ordinary</span></rect><p>sibling</p>',
    );
  });

  test('foreignObject children return to the HTML namespace', () => {
    assert.strictEqual(
      render(
        block([
          tag(
            'svg',
            [],
            [
              tag(
                'foreignObject',
                [],
                [tag('rect', [], [tag('span', [], [text('HTML child')])])],
              ),
              tag('rect'),
            ],
          ),
        ]),
      ),
      '<svg><foreignObject><rect><span>HTML child</span></rect>' +
        '</foreignObject><rect /></svg>',
    );
  });

  test('sibling SVG shapes do not misnest (self-closing slash separates them)', () => {
    // Without the trailing slash, <rect> stays open in SVG foreign content and
    // the following <rect> is parsed as its child rather than its sibling.
    var a = [attr('id', 'a')];
    var b = [attr('id', 'b')];
    assert.strictEqual(
      render(block([tag('svg', [], [tag('rect', a), tag('rect', b)])])),
      '<svg><rect id="a" /><rect id="b" /></svg>',
    );
  });

  test('SVG animation element followed by a shape stays a sibling', () => {
    var attrs = [attr('attributeName', 'x')];
    assert.strictEqual(
      render(block([tag('svg', [], [tag('animate', attrs), tag('rect')])])),
      '<svg><animate attributeName="x" /><rect /></svg>',
    );
  });
});

describe('comments', () => {
  test('buffered comment', () => {
    var node = comment(' hello ', true);
    assert.strictEqual(render(block([node])), '<!-- hello -->');
  });

  test('unbuffered comment produces no output', () => {
    var node = comment(' hidden ', false);
    assert.strictEqual(render(block([node])), '');
  });

  test('buffered block comment', () => {
    var node = comment(' start ', true, [text('body')]);
    assert.strictEqual(render(block([node])), '<!-- start body-->');
  });

  test('unbuffered block comment produces no output', () => {
    var node = comment(' hidden ', false, [text('body')]);
    assert.strictEqual(render(block([node])), '');
  });

  test('unbuffered block comments do not evaluate invalid descendants', () => {
    var node = comment(' hidden ', false, [variable('outside')]);
    assert.strictEqual(render(block([node])), '');
  });

  test('block comment with empty val', () => {
    var node = comment('', true, [text('content')]);
    assert.strictEqual(render(block([node])), '<!--content-->');
  });

  test('comment with null val renders empty comment', () => {
    var node = comment(null, true);
    assert.strictEqual(render(block([node])), '<!---->');
  });

  test('block comment with null val uses body only', () => {
    var node = comment(null, true, [text('body')]);
    assert.strictEqual(render(block([node])), '<!--body-->');
  });
});

describe('comment sanitization', () => {
  test('-- in comment is separated with spaces', () => {
    var node = comment('foo--bar', true);
    assert.strictEqual(render(block([node])), '<!--foo- -bar-->');
  });

  test('--- (odd-length dashes) are all separated', () => {
    var node = comment('foo---bar', true);
    assert.strictEqual(render(block([node])), '<!--foo- - -bar-->');
  });

  test('comment starting with > has space prepended', () => {
    var node = comment('>dangerous', true);
    assert.strictEqual(render(block([node])), '<!-- >dangerous-->');
  });

  test('comment starting with -> has space prepended', () => {
    var node = comment('->dangerous', true);
    assert.strictEqual(render(block([node])), '<!-- ->dangerous-->');
  });

  test('comment ending with - has space appended', () => {
    var node = comment('trailing-', true);
    assert.strictEqual(render(block([node])), '<!--trailing- -->');
  });

  test('block comment with -- in body text is sanitized', () => {
    var node = comment(' start ', true, [text('has--dashes')]);
    assert.strictEqual(render(block([node])), '<!-- start has- -dashes-->');
  });
});

test('rendering ignores unrelated tag metadata', () => {
  const node = tag('em', [], [text('x')]);
  Object.defineProperty(node, 'extensionMetadata', {
    enumerable: true,
    get() {
      assert.fail('read application metadata');
    },
  });
  assert.equal(render(block([node])), '<em>x</em>');
});

describe('yield block', () => {
  test('produces no output', () => {
    var node = {type: 'YieldBlock', line: 1, filename: 'test'};
    assert.strictEqual(render(block([node])), '');
  });
});

describe('named block', () => {
  test('ignores footnote metadata on ordinary and void-body named blocks', () => {
    for (const metadata of [
      {value: true},
      {
        get() {
          assert.fail('NamedBlock.isFootnoteBody is application metadata');
        },
      },
    ]) {
      const node = namedBlock('spacer', 'replace', [text(' ')]);
      Object.defineProperty(node, 'isFootnoteBody', metadata);
      assert.equal(
        render(block([text('left'), node, text('right')])),
        'left right',
      );
      assert.equal(render(block([tag('br', [], [node])])), '<br>');
    }
  });

  test('renders child nodes', () => {
    var node = {
      type: 'NamedBlock',
      name: 'content',
      mode: 'replace',
      nodes: [text('block content')],
      line: 1,
      filename: 'test',
    };
    assert.strictEqual(render(block([node])), 'block content');
  });
});

describe('error handling', () => {
  test('attribute metadata cannot change a structural validation diagnostic', () => {
    for (const metadata of [
      {value: 'Tag'},
      {
        get() {
          assert.fail('attribute type is application metadata');
        },
      },
    ]) {
      for (const malformed of [{val: 'x'}, {name: 'title', val: false}]) {
        Object.defineProperty(malformed, 'type', metadata);
        const node = tag('div', [malformed]);
        Object.assign(node, {filename: 'chap.pg', line: 9, column: 3});
        assert.throws(
          () => render(node),
          (error) => {
            assert.equal(error.code, 'PUGNEUM:INVALID_AST');
            assert.equal(error.filename, 'chap.pg');
            assert.equal(error.line, 9);
            assert.equal(error.column, 3);
            assert.match(error.message, /\$\.attrs\[0\]\.(?:name|val)/);
            return true;
          },
        );
      }
    }
  });

  test('validation diagnostics follow the failing occurrence of a shared object', () => {
    for (const parameter of [false, true])
      for (const reverse of [false, true]) {
        const child = {type: 'Text', val: 'x'};
        const owner = parameter
          ? {
              type: 'Mixin',
              name: 'show',
              call: false,
              args: [child],
              block: block([]),
            }
          : tag('b', [child]);
        Object.assign(owner, {filename: 'owner.pg', line: 7, column: 2});
        assert.throws(
          () => render(block(reverse ? [owner, child] : [child, owner])),
          (error) => {
            assert.equal(error.code, 'PUGNEUM:INVALID_AST');
            assert.equal(error.filename, 'owner.pg');
            assert.equal(error.line, 7);
            assert.equal(error.column, 2);
            assert.match(error.message, /\.(?:attrs|args)\[0\]\.name/);
            return true;
          },
        );
      }
  });

  test('a rejected block mode is not read again while translating its diagnostic', () => {
    const node = namedBlock('content', 'replace', []);
    let reads = 0;
    Object.defineProperty(node, 'mode', {
      get() {
        assert.equal(++reads, 1);
        return 'unknown';
      },
    });
    assert.throws(
      () => render(node),
      (error) => error.code === 'PUGNEUM:UNKNOWN_BLOCK_MODE',
    );
    assert.equal(reads, 1);
  });

  test('invalid nodes report their type and diagnostic coordinates', () => {
    for (const kind of ['tag', 'block', 'attribute']) {
      const node =
        kind === 'block'
          ? namedBlock('content', 'invalid', [])
          : tag(
              kind === 'attribute' ? 'div' : '9bad',
              kind === 'attribute' ? [{name: 'title', val: false}] : [],
            );
      const values = {
        type: node.type,
        filename: 'right.pg',
        line: 2,
        column: 3,
      };
      Object.assign(node, values);
      const source = '\n  invalid';
      let sourceReads = 0;
      assert.throws(
        () =>
          render(node, {
            sources: {
              get 'right.pg'() {
                sourceReads++;
                return source;
              },
            },
          }),
        (error) => {
          assert.equal(
            error.code,
            'PUGNEUM:' +
              (kind === 'block'
                ? 'UNKNOWN_BLOCK_MODE'
                : kind === 'attribute'
                ? 'INVALID_AST'
                : 'INVALID_TAG_NAME'),
          );
          assert.equal(error.filename, values.filename);
          assert.equal(error.line, values.line);
          assert.equal(error.column, values.column);
          assert.equal(error.source, source);
          return true;
        },
      );
      assert.equal(sourceReads, 1);
    }
  });

  test('each documented direct node renders without an upstream stage', () => {
    var readme = fs.readFileSync(path.join(packageRoot, 'README.md'), 'utf8');
    var directRow = readme.match(/^\| Direct renderer \| (.+) \|$/m);
    assert.ok(directRow, 'README must contain the direct-renderer node row');
    var documented = Array.from(
      directRow[1].matchAll(/`([A-Za-z]+)`/g),
      (match) => match[1],
    ).sort();
    const examples = [
      [block([text('x')]), 'x'],
      [comment('x', true, [text('y')]), '<!--xy-->'],
      [comment('x', true), '<!--x-->'],
      [namedBlock('slot', 'replace', [text('x')]), 'x'],
      [tag('p'), '<p></p>'],
      [text('<b>&'), '&lt;b&gt;&amp;'],
      [{type: 'Html', val: '<b>&amp;</b>'}, '<b>&amp;</b>'],
      [{type: 'Doctype'}, '<!DOCTYPE html>'],
      [{type: 'YieldBlock'}, ''],
    ];

    assert.deepStrictEqual(
      documented,
      examples.map(([node]) => node.type).sort(),
    );
    for (const [node, expected] of examples)
      assert.equal(render(node), expected);
    assert.match(
      readme,
      /`lex` -> `parse` -> `load` -> `link\.assemble` -> `filter` -> `link\.resolve` -> `render`/,
    );
  });

  test('README states the runtime, pipeline, and output trust contracts', () => {
    var readme = fs.readFileSync(path.join(packageRoot, 'README.md'), 'utf8');
    var manifest = require('../package.json');
    var documentedNode = /Node\.js (\d+) or newer/.exec(readme);

    assert.ok(documentedNode, 'README must state its Node.js floor');
    assert.strictEqual(manifest.engines.node, '>=' + documentedNode[1]);
    assert.match(readme, /var pugneum = require\('pugneum'\);/);
    assert.match(readme, /Use trusted templates and filters/);
    assert.match(readme, /escapes `&` as `&amp;` and `"` as `&quot;`/);
    assert.match(readme, /SVG-like names outside SVG are ordinary paired HTML/);
    assert.match(readme, /selfClosing.*never suppresses the end tag/s);
    assert.match(readme, /link\.resolve\(\).+handles mixins/);
    assert.match(readme, /code` begins\s+with `PUGNEUM:`/);
    assert.match(readme, /`compilationLimits` \/ `compilationContext`/);
    assert.match(
      readme,
      /renderer iteratively validates the complete direct\s+AST/,
    );
  });

  test('null and undefined nodes fail direct-AST validation', () => {
    [null, undefined].forEach((node) => {
      assert.throws(
        () => render(block([node])),
        (err) =>
          err.code === 'PUGNEUM:INVALID_AST' &&
          /expected a node object/.test(err.message),
      );
    });
  });

  test('direct AST names accept literal dots and reject tag delimiters', () => {
    assert.equal(render(tag('x-café.v2')), '<x-café.v2></x-café.v2>');
    for (const name of ['x bad', 'x/', 'x>', 'x\0', 'x\u00a0bad']) {
      assert.throws(() => render(tag(name)), {
        code: 'PUGNEUM:INVALID_TAG_NAME',
      });
    }
  });

  test('direct AST tag names require an ASCII-letter start', () => {
    var source = 'first\ninvalid tag\nthird';
    var cases = [tag('1card'), tag('_panel')];

    cases.forEach((node) => {
      Object.assign(node, {
        line: 2,
        column: 1,
        filename: 'invalid.pg',
      });
      assert.throws(
        () =>
          render(block([node]), {
            sources: {'invalid.pg': source},
          }),
        (err) =>
          err.code === 'PUGNEUM:INVALID_TAG_NAME' &&
          err.msg === 'Tag names must start with an ASCII letter' &&
          err.line === 2 &&
          err.column === 1 &&
          err.filename === 'invalid.pg',
      );
    });
  });

  test('errors route mapped, fallback, and absent sources', () => {
    var mapped = 'mapped first\nmapped selection\nmapped third';
    var fallback = 'fallback first\nfallback selection\nfallback third';
    var routes = [
      {
        options: {source: fallback, sources: {'partial.pg': mapped}},
        expected: mapped,
        marker: 'mapped selection',
      },
      {
        options: {source: fallback, sources: {'other.pg': mapped}},
        expected: fallback,
        marker: 'fallback selection',
      },
      {
        options: {source: fallback, sources: {'partial.pg': ''}},
        expected: '',
      },
      {
        options: {filename: 'entry.pg', source: fallback},
        expected: '',
      },
      {options: {}, expected: ''},
    ];

    routes.forEach((route) => {
      var options = Object.assign({filename: 'partial.pg'}, route.options);
      var invalid = tag('1invalid');
      Object.assign(invalid, {
        line: 2,
        column: 3,
        filename: 'partial.pg',
      });
      var failure;
      assert.throws(
        () => render(block([invalid]), options),
        (err) => {
          failure = err;
          return err.code === 'PUGNEUM:INVALID_TAG_NAME';
        },
      );

      const diagnostic = failure;
      assert.strictEqual(diagnostic.filename, 'partial.pg');
      assert.strictEqual(diagnostic.line, 2);
      assert.strictEqual(diagnostic.column, 3);
      assert.strictEqual(diagnostic.source, route.expected);
      if (route.marker) {
        assert.match(diagnostic.message, new RegExp(route.marker));
      } else {
        assert.doesNotMatch(
          diagnostic.message,
          /mapped selection|fallback selection/,
        );
      }
    });
  });

  test('upstream-only nodes name the required pipeline stage', () => {
    var file = () => ({
      type: 'FileReference',
      path: 'dependency.pg',
      line: 2,
      column: 3,
      filename: 'dependency.pg',
    });
    var cases = [
      ['Extends', 'load -> link.assemble', {file: file()}],
      ['Include', 'load -> link.assemble', {block: block([]), file: file()}],
      ['FileReference', 'load -> link.assemble', {path: 'dependency.pg'}],
      ['RawInclude', 'load -> link.assemble', {filters: [], file: file()}],
      ['Filter', 'filter', {name: 'test', attrs: [], block: block([])}],
      ['IncludeFilter', 'filter', {name: 'test', attrs: []}],
      [
        'RawInclude',
        'filter',
        {
          filters: [{type: 'IncludeFilter', name: 'test', attrs: []}],
          file: file(),
        },
      ],
      ['References', 'link.resolve', {definitions: []}],
      [
        'ReferenceLink',
        'link.resolve',
        {name: 'test', attrs: [], block: block([])},
      ],
      [
        'ReferenceImage',
        'link.resolve',
        {name: 'test', attrs: [], block: block([])},
      ],
      ['Footnotes', 'link.resolve', {definitions: []}],
      ['FootnoteRef', 'link.resolve', {name: 'test'}],
      ['Toc', 'link.resolve'],
      [
        'Mixin',
        'link.resolve',
        {name: 'example', call: false, args: [], block: block([])},
      ],
      [
        'Mixin',
        'link.resolve',
        {name: 'example', call: true, args: [], block: null},
      ],
      ['MixinBlock', 'link.resolve'],
      ['Variable', 'link.resolve', {name: 'example'}],
      ['Given', 'link.resolve', {name: 'example', block: block([])}],
    ];
    var source = 'first\nunresolved\nthird';

    cases.forEach(([type, stage, fields]) => {
      var node = Object.assign(
        {
          type,
          line: 2,
          column: 3,
          filename: 'dependency.pg',
        },
        fields,
      );

      assert.throws(
        () => render(block([node]), {sources: {'dependency.pg': source}}),
        (err) =>
          err.code === 'PUGNEUM:UNRESOLVED_AST_NODE' &&
          err.msg ===
            `AST node type '${type}' requires ${stage} before render` &&
          err.line === 2 &&
          err.column === 3 &&
          err.filename === 'dependency.pg' &&
          err.source === source &&
          /dependency\.pg:2:3/.test(err.message) &&
          /\n  > 2\| unresolved\n/.test(err.message),
        `${type} should require ${stage}`,
      );
    });
  });

  test('unknown extension nodes fail direct-AST validation', () => {
    ['PluginWidget', 'toString'].forEach((type) => {
      var node = {
        type,
        line: 1,
        column: 1,
        filename: 'test',
      };
      assert.throws(
        () => render(block([node])),
        (err) =>
          err.code === 'PUGNEUM:INVALID_AST' &&
          new RegExp(`unknown node type '${type}'`).test(err.message),
        type,
      );
    });
  });
});

describe('defensive error paths', () => {
  test('unknown block mode throws UNKNOWN_BLOCK_MODE', () => {
    assert.throws(
      () => render(block([namedBlock('slot', 'bogus', [text('X')])])),
      (err) => err.code === 'PUGNEUM:UNKNOWN_BLOCK_MODE',
    );
  });
});

describe('aggregate compilation limits', () => {
  test('successful rendering leaves diagnostic sources lazy', () => {
    const ast = block([tag('p', [], [text('OK')])]);
    let reads = 0;
    const sources = {
      get test() {
        assert.equal(this, sources);
        reads++;
        return 'p OK';
      },
    };
    assert.equal(render(ast, {sources}), '<p>OK</p>');
    assert.equal(reads, 0);
    assert.throws(
      () => render(ast, {sources, compilationLimits: {outputBytes: 0}}),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        source: 'p OK',
        filename: 'test',
      },
    );
    assert.ok(reads > 0);
  });

  test('anonymous diagnostics do not select a file literally named undefined', () => {
    for (const filename of [undefined, 'undefined']) {
      const ast = block([tag('img', [], [text('child')], {filename})]);
      assert.throws(
        () =>
          render(ast, {
            filename,
            source: 'img child',
            sources: {undefined: 'named file source'},
          }),
        (error) => {
          assert.equal(error.code, 'PUGNEUM:VOID_ELEMENT_WITH_CONTENT');
          assert.equal(
            error.source,
            filename ? 'named file source' : 'img child',
          );
          return true;
        },
      );
    }
  });

  test('direct rendering stops at the walker depth limit', () => {
    const {MAX_AST_DEPTH} = require('pugneum-walker');
    let ast = text('leaf');
    for (let i = 0; i < MAX_AST_DEPTH; i++) ast = block([ast]);
    assert.equal(render(ast), 'leaf');
    assert.throws(() => render(block([ast])), {
      code: 'PUGNEUM:INVALID_AST',
      msg: new RegExp('structural depth exceeds maximum of ' + MAX_AST_DEPTH),
    });
  });

  test('bounds direct-AST validation before recursive rendering', () => {
    const ast = block([text('first'), text('second'), text('third')]);

    assert.throws(
      () => render(ast, {compilationLimits: {astNodes: 2}}),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'astNodes' &&
        failure.attempted === 4 &&
        failure.limit === 2,
    );
  });

  test('validation limits resolve the same diagnostic source as rendering', () => {
    const ast = block([text('Hi')]);
    let reads = 0;
    const sources = {
      get test() {
        assert.equal(this, sources);
        reads++;
        return '| Hi';
      },
    };
    assert.equal(render(ast, {sources}), 'Hi');
    assert.equal(reads, 0);
    for (const limit of [1, 2]) {
      assert.throws(
        () => render(ast, {sources, compilationLimits: {astNodes: limit}}),
        {
          code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
          resource: 'astNodes',
          limit,
          attempted: limit + 1,
          filename: 'test',
          line: 1,
          source: '| Hi',
        },
      );
      assert.equal(reads, limit);
    }
  });

  test('counts rendered output as UTF-8 bytes', () => {
    assert.throws(
      () => render(block([text('é')]), {compilationLimits: {outputBytes: 1}}),
      (failure) =>
        failure.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
        failure.resource === 'outputBytes' &&
        failure.attempted === 2 &&
        failure.limit === 1 &&
        failure.filename === 'test',
    );
  });

  test('UTF-8 output budgets follow joined chunks, capture and entry boundaries', () => {
    const [high, low] = '🪴'.split('');
    const paired = block([
      text(high),
      text(''),
      comment('discarded', false),
      footnoteBody([text(low)]),
    ]);
    const unpaired = {...text(high), line: 7, column: 3};
    const separated = block([unpaired, comment('note', true), text(low)]);
    for (const [ast, expected] of [
      [paired, '🪴'],
      [separated, high + '<!--note-->' + low],
      [
        block([text('a' + high), text(low + high), text('b')]),
        'a🪴' + high + 'b',
      ],
    ]) {
      const bytes = Buffer.byteLength(expected);
      const context = require('pugneum-error').createCompilationContext({
        outputBytes: bytes,
      });
      assert.equal(render(ast, {compilationContext: context}), expected);
      assert.equal(context.snapshot().used.outputBytes, bytes);
      assert.throws(
        () => render(ast, {compilationLimits: {outputBytes: bytes - 1}}),
        {
          resource: 'outputBytes',
          attempted: bytes,
        },
      );
    }
    assert.throws(
      () =>
        render(block([unpaired, text('')]), {
          compilationLimits: {outputBytes: 2},
        }),
      {
        resource: 'outputBytes',
        attempted: 3,
        line: 7,
        column: 3,
      },
    );
    const shared = require('pugneum-error').createCompilationContext({
      outputBytes: 6,
    });
    for (const val of [high, low])
      assert.equal(
        render(block([text(val)]), {compilationContext: shared}),
        val,
      );
    assert.equal(shared.snapshot().used.outputBytes, 6);
  });

  test('the standalone renderer requires an options object when supplied', () => {
    const ast = block([text('ok')]);
    assert.equal(render(ast), 'ok');
    for (const options of [null, false, 0, 'oops', [], () => {}])
      assert.throws(() => render(ast, options), TypeError);
  });

  test('compilation limits use the provided options', () => {
    for (const inherited of [false, true]) {
      const context = require('pugneum-error').createCompilationContext({
        outputBytes: 1,
      });
      const owners = new WeakMap();
      const prototype = {};
      const options = Object.create(prototype);
      owners.set(options, context);
      Object.defineProperty(
        inherited ? prototype : options,
        'compilationContext',
        {
          get() {
            return owners.get(this);
          },
        },
      );
      const ast = block([text('é')]);
      assert.throws(
        () => render(ast, options),
        (error) =>
          error.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
          error.resource === 'outputBytes',
      );
      assert.equal(context.snapshot().used.outputBytes, 0);
    }
  });

  test('temporary comment and footnote captures charge only final emitted bytes', () => {
    const footnote = block([
      text('first'),
      {...text('\n'), isFootnoteSeparator: true},
      text('second'),
      {...text('\n'), isFootnoteSeparator: true},
      text('  '),
    ]);
    footnote.isFootnoteBody = true;
    for (const [ast, expected] of [
      [block([comment(' prefix ', true, [text('é')])]), '<!-- prefix é-->'],
      [
        block([comment('outer', true, [comment('inner', true, [text('é')])])]),
        '<!--outer<!- -inneré- ->-->',
      ],
      [block([comment('plain--text', true)]), '<!--plain- -text-->'],
      [block([comment('ignored', false, [variable('missing')])]), ''],
      [footnote, 'first second'],
    ]) {
      const bytes = Buffer.byteLength(expected);
      const context = require('pugneum-error').createCompilationContext({
        outputBytes: bytes * 2,
      });
      for (let count = 1; count <= 2; count++) {
        assert.equal(render(ast, {compilationContext: context}), expected);
        assert.equal(context.snapshot().used.outputBytes, bytes * count);
      }
      if (bytes)
        assert.throws(
          () => render(ast, {compilationLimits: {outputBytes: bytes - 1}}),
          (err) =>
            err.code === 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED' &&
            err.resource === 'outputBytes',
        );
    }
  });
});
