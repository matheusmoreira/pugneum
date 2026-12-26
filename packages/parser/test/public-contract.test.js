'use strict';

var assert = require('node:assert/strict');
var fs = require('node:fs');
var path = require('node:path');
var {test} = require('node:test');
var lex = require('pugneum-lexer');
var parse = require('../');

var packageRoot = path.resolve(__dirname, '..');
var repositoryRoot = path.resolve(packageRoot, '../..');
var testCasesRoot = path.join(repositoryRoot, 'test-cases');
var manifest = require('../../../test-cases/manifest.json');
var readme = fs.readFileSync(path.join(packageRoot, 'README.md'), 'utf8');

test('inline expansion rejects unsafe spans before shifting positions', () => {
  for (const type of ['inline-source', 'text']) {
    const loc = {start: {line: 1, column: Number.MAX_SAFE_INTEGER - 3}};
    const tokens = [
      {type, val: '*(x)', loc},
      {type: 'eos', loc},
    ];
    for (const expand of [parse, parse.expandInline])
      assert.throws(
        () => expand(tokens),
        /token at index 0.*safe-integer column/,
      );
    loc.start.column--;
    const expanded = parse.expandInline(tokens);
    const [node] = parse(tokens).nodes;
    if (type === 'text') {
      assert.equal(expanded[0].val, '*(x)');
      assert.equal(node.val, '*(x)');
    } else {
      assert.equal(expanded[1].val, 'strong');
      assert.equal(node.name, 'strong');
    }
  }
});

test('a TOC retains an optional nav attribute list', () => {
  const [toc] = parse(lex('toc(class=wide)')).nodes;
  assert.equal(toc.type, 'Toc');
  assert.equal(toc.attrs[0].val, 'wide');
});

test('scanner treats unmatched quoted filter names as unclosed fields', () => {
  for (const group of ['#(:"text)', "*(#(:'text))"])
    assert.equal(parse.scanInlineGroup(group, 0), -1);
});

test('editing parsed arguments and their retained spelling leaves tokens reusable', () => {
  const tokens = lex('mixin show(x)\n  p #{x}\n+show("\\#{q}")');
  const key = Symbol.for('pugneum.mixinArgumentInterpolation');
  const [definition, call] = parse(tokens).nodes;
  definition.args[0].name = 'edited';
  call.args[0] = 'edited';
  call.args[key][0].source = 'edited';
  const [nextDefinition, nextCall] = parse(tokens).nodes;
  assert.equal(nextDefinition.args[0].name, 'x');
  assert.deepEqual(nextCall.args, ['#{q}']);
  assert.equal(nextCall.args[key][0].source, '\\#{q}');
});

var nodeShapes = {
  Block: [
    'filename,line,nodes,type',
    'filename,isFootnoteBody,line,nodes,type',
  ],
  BlockComment: ['block,buffer,column,filename,line,type,val'],
  Comment: ['buffer,column,filename,line,type,val'],
  Doctype: ['column,filename,line,type'],
  Extends: ['column,file,filename,line,type'],
  FileReference: ['column,filename,line,path,type'],
  Filter: ['attrs,block,column,filename,line,name,type'],
  FootnoteRef: ['column,filename,line,name,type'],
  Footnotes: ['column,definitions,filename,line,type'],
  Given: ['block,column,filename,line,name,type'],
  Include: ['block,column,file,filename,line,type'],
  IncludeFilter: ['attrs,column,filename,line,name,type'],
  Mixin: ['args,block,call,column,filename,line,name,type'],
  MixinBlock: ['column,filename,line,type'],
  NamedBlock: ['column,filename,line,mode,name,nodes,type'],
  RawInclude: ['column,file,filename,filters,line,type'],
  ReferenceImage: ['attrs,block,column,filename,line,name,type'],
  ReferenceLink: ['attrs,block,column,filename,line,name,type'],
  References: ['column,definitions,filename,line,type'],
  Tag: ['attrs,block,column,filename,line,name,type'],
  Text: [
    'column,filename,line,type,val',
    'column,filename,isFootnoteSeparator,line,type,val',
  ],
  Toc: ['column,filename,line,type', 'attrs,column,filename,line,type'],
  Variable: ['column,filename,line,name,type'],
  YieldBlock: ['column,filename,line,type'],
};

var recordNames = [
  'Attribute',
  'FootnoteDefinition',
  'MixinParameter',
  'ReferenceDefinition',
];

function markdownSection(startHeading, endHeading) {
  var start = readme.indexOf(startHeading);
  assert.notStrictEqual(start, -1, 'missing README heading ' + startHeading);
  var end = readme.indexOf(endHeading, start + startHeading.length);
  assert.notStrictEqual(end, -1, 'missing README heading ' + endHeading);
  return readme.slice(start, end);
}

function firstColumnNames(section) {
  return Array.from(
    section.matchAll(/^\| `([A-Za-z]+)` \|/gm),
    (match) => match[1],
  ).sort();
}

function assertLocation(value, filename, hasColumn) {
  assert.ok(
    Number.isInteger(value.line),
    value.type + '.line must be an integer',
  );
  assert.strictEqual(value.filename, filename);
  if (hasColumn) {
    assert.ok(
      Number.isInteger(value.column),
      value.type + '.column must be an integer',
    );
  } else {
    assert.ok(!Object.hasOwn(value, 'column'));
  }
}

function assertRecordLocation(value, filename) {
  assert.ok(Number.isInteger(value.line));
  assert.ok(Number.isInteger(value.column));
  assert.strictEqual(value.filename, filename);
}

function assertAttributes(attrs, filename) {
  assert.ok(Array.isArray(attrs));
  attrs.forEach((attr) => {
    assert.deepStrictEqual(Object.keys(attr).sort(), [
      'column',
      'filename',
      'line',
      'name',
      'val',
    ]);
    assert.strictEqual(typeof attr.name, 'string');
    assert.ok(typeof attr.val === 'string' || attr.val === true);
    assertRecordLocation(attr, filename);
  });
}

function assertDefinitions(node, filename) {
  assert.ok(Array.isArray(node.definitions));
  if (node.type === 'References') {
    node.definitions.forEach((definition) => {
      assert.deepStrictEqual(Object.keys(definition).sort(), [
        'column',
        'defaultText',
        'filename',
        'line',
        'name',
        'url',
      ]);
      assert.strictEqual(typeof definition.name, 'string');
      assert.strictEqual(typeof definition.url, 'string');
      assert.ok(
        typeof definition.defaultText === 'string' ||
          definition.defaultText === null,
      );
      assertRecordLocation(definition, filename);
    });
  } else {
    node.definitions.forEach((definition) => {
      assert.deepStrictEqual(Object.keys(definition).sort(), [
        'block',
        'column',
        'filename',
        'line',
        'name',
      ]);
      assert.strictEqual(typeof definition.name, 'string');
      assert.strictEqual(definition.block.type, 'Block');
      assertRecordLocation(definition, filename);
    });
  }
}

function assertMixinArguments(node) {
  assert.ok(Array.isArray(node.args));
  if (node.call) {
    node.args.forEach((argument) =>
      assert.strictEqual(typeof argument, 'string'),
    );
  } else {
    node.args.forEach((parameter) => {
      var keys = Object.keys(parameter).sort();
      assert.ok(
        ['name', 'default,name'].includes(keys.join(',')),
        'unexpected mixin parameter fields: ' + keys.join(', '),
      );
      assert.strictEqual(typeof parameter.name, 'string');
      if (Object.hasOwn(parameter, 'default')) {
        assert.strictEqual(typeof parameter.default, 'string');
      }
    });
  }
}

test('parse accepts only nullish or non-array object options', () => {
  var tokens = Object.freeze(lex(''));
  var emptyAst = {
    type: 'Block',
    nodes: [],
    line: 0,
    filename: undefined,
  };

  assert.deepStrictEqual(parse(tokens), emptyAst);
  assert.deepStrictEqual(parse(tokens, undefined), emptyAst);
  assert.deepStrictEqual(parse(tokens, null), emptyAst);
  assert.deepStrictEqual(parse(tokens, {}), emptyAst);
  assert.deepStrictEqual(parse(tokens, Object.create(null)), emptyAst);

  [
    false,
    true,
    0,
    1,
    NaN,
    0n,
    1n,
    '',
    'options',
    Symbol('options'),
    function options() {},
    [],
  ].forEach((options) => {
    var type = Array.isArray(options) ? 'array' : typeof options;
    assert.throws(
      () => parse(tokens, options),
      (err) =>
        err instanceof TypeError &&
        err.message ===
          'Expected "options" to be an object but got "' + type + '"',
    );
  });
});

test('a raw reference span survives transport before any boundary decision', () => {
  const filename = 'book.pg';
  const body = '@[guide Read me](title="Go")';
  const tokens = JSON.parse(JSON.stringify(lex('p ' + body, {filename})));
  assert.deepEqual(
    tokens.map((t) => t.type),
    ['tag', 'inline-source', 'eos'],
  );
  assert.deepEqual(tokens[1], {
    type: 'inline-source',
    val: body,
    loc: {filename, start: {line: 1, column: 3}, end: {line: 1, column: 31}},
  });
  for (const token of tokens) {
    Object.freeze(token.loc);
    Object.freeze(token);
  }
  Object.freeze(tokens);
  for (const override of [undefined, 'other.pg']) {
    const options = {filename: override};
    const expanded = parse.expandInline(tokens, options);
    assert.deepEqual(
      expanded.map((t) => t.type),
      [
        'tag',
        'start-ref-link',
        'text',
        'end-ref-link',
        'start-attributes',
        'attribute',
        'end-attributes',
        'eos',
      ],
    );
    assert.equal(expanded[1].val, 'guide');
    assert.equal(expanded[2].val, 'Read me');
    for (const token of expanded) assert.equal(token.loc.filename, filename);
    const ast = parse(tokens, options);
    assert.deepEqual(parse(expanded, options), ast);
    assert.deepEqual(parse.expandInline(expanded, options), expanded);
    const link = ast.nodes[0].block.nodes[0];
    assert.equal(link.type, 'ReferenceLink');
    assert.equal(link.name, 'guide');
    assert.equal(link.block.nodes[0].val, 'Read me');
    assert.equal(link.attrs[0].val, 'Go');
    assert.equal(link.filename, override ?? filename);
  }
});

test('a reference ends before the next expression in raw and expanded streams', () => {
  for (const sigil of ['@', '!']) {
    for (const head of [':text', 'a']) {
      const source = 'p (' + sigil + '[ação-2]#(' + head + '(a A) hi])';
      const raw = lex(source);
      const expanded = parse.expandInline(raw);
      const end = expanded.find((t) => t.type.startsWith('end-ref-'));
      assert.equal(end.loc.start.column, source.indexOf(']') + 1);
      for (const tokens of [raw, expanded]) {
        if (head === 'a') {
          assert.throws(() => parse(tokens, {source}), {
            code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
            line: 1,
            column: source.indexOf('A') + 1,
            source,
          });
          continue;
        }
        const [, reference, next] = parse(tokens).nodes[0].block.nodes;
        assert.equal(reference.name, 'ação-2');
        assert.equal(next.type, 'Filter');
        assert.equal(next.block.nodes[0].val, 'hi]');
      }
    }
  }
});

test('definitions, links and images share one reference name grammar', () => {
  for (const name of [
    'List<T>',
    'A&copy;B',
    'a:b',
    'a#b',
    'a@b',
    'a~b',
    'a🚲',
    '\u0301a',
    'doc\\]x',
    'doc\\\\part',
  ]) {
    for (const [source, line] of [
      ['references\n  ' + name + ' /docs', 2],
      ['p @[' + name + ']', 1],
      ['p ![' + name + ' alt]', 1],
    ]) {
      const raw = lex(source);
      for (const tokens of [raw, parse.expandInline(raw)])
        assert.throws(() => parse(tokens, {source}), {
          code: 'PUGNEUM:INVALID_REFERENCE_NAME',
          line,
          column: 3,
          source,
        });
    }
  }
});

test('invisible spaces in reference names fail at their first reader', () => {
  const source = 'references\n  a\u00a0b /docs';
  assert.throws(() => lex(source), {
    code: 'PUGNEUM:NON_ASCII_WHITESPACE',
    line: 2,
    column: 4,
    source,
  });
  for (const source of ['p @[a\u00a0b]', 'p ![a\u00a0b alt]']) {
    const tokens = lex(source);
    for (const stage of [parse, parse.expandInline])
      assert.throws(() => stage(tokens, {source}), {
        code: 'PUGNEUM:NON_ASCII_WHITESPACE',
        line: 1,
        column: 6,
        source,
      });
  }
});

test('the parser folds rich spans and leaves literal lines intact', () => {
  const payload = '  🌱 @[guide Read\r\n    *(here)]';
  for (const tag of ['p.', 'script.', ':literal']) {
    const source = tag + '\r\n' + payload;
    const raw = lex(source);
    const lines = raw.filter(
      (t) => t.type === 'inline-source' || t.type === 'text',
    );
    assert.deepEqual(
      lines.map((t) => t.val),
      ['🌱 @[guide Read', '  *(here)]'],
    );
    assert.deepEqual(
      lines.map((t) => t.loc.start),
      [
        {line: 2, column: 3},
        {line: 3, column: 3},
      ],
    );
    assert.equal(raw.filter((t) => t.type === 'newline').length, 1);
    const expanded = parse.expandInline(raw);
    if (tag === 'p.') {
      assert.equal(lines[0].type, 'inline-source');
      const label = expanded.find(
        (t) => t.type === 'tag' && t.val === 'strong',
      );
      assert.equal(label.loc.start.line, 3);
      assert.equal(
        expanded.some((t) => t.type === 'newline'),
        false,
      );
    } else {
      assert.equal(lines[0].type, 'text');
      assert.deepEqual(expanded, raw);
    }
  }
});

test('inline errors and warnings originate in expansion and honor parser options', () => {
  const source = 'p @[draft';
  const tokens = lex(source, {filename: 'input.pg'});
  assert.equal(tokens[1].val, '@[draft');
  for (const stage of [parse, parse.expandInline]) {
    const options = {filename: 'override.pg', source};
    assert.throws(() => stage(tokens, options), {
      code: 'PUGNEUM:NO_END_BRACKET',
      filename: options.filename,
      line: 1,
      column: 3,
      source,
    });
    const warnings = [];
    const good = 'p #(a(href=“x”) Label)';
    const raw = lex(good, {warnings});
    assert.equal(warnings.length, 0);
    stage(raw, {...options, source: good, warnings});
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].filename, options.filename);
    assert.equal(warnings[0].source, good);
    assert.equal(warnings[0].code, 'PUGNEUM:TYPOGRAPHIC_QUOTE_DELIMITER');
    for (const val of [null, {}, 'two\nlines', 'a\rb']) {
      const bad = [tokens[0], {...tokens[1], val}, tokens[2]];
      assert.throws(() => stage(bad), {
        name: 'TypeError',
        message: /token at index 1.*physical line/,
      });
    }
  }
});

test('inline group boundaries include the attached image attributes', () => {
  const prefix = 'prefix!(image alt)';
  const quoted = prefix + '(title="a)b" nested=(x)) suffix';
  assert.equal(parse.scanInlineGroup(quoted, 6), quoted.indexOf(' suffix'));
  const unquoted = prefix + '(title=x\\)) suffix';
  assert.equal(parse.scanInlineGroup(unquoted, 6), unquoted.indexOf('))') + 1);
  assert.equal(parse.scanInlineGroup(prefix + '(title="open', 6), -1);
  assert.equal(parse.scanInlineGroup('plain text', 0), -1);
});

test('mixin calls accept arguments and reject HTML attributes at parse time', () => {
  for (const [source, line, column] of [
    ['+box.highlight', 1, 5],
    ['p #(+box#main)', 1, 9],
    ['mixin unused\n  +box()(id=x)', 2, 9],
    ['+box(x)()', 1, 8],
  ]) {
    const options = {filename: 'box.pg', source};
    const raw = JSON.parse(JSON.stringify(lex(source, options)));
    for (const tokens of [raw, parse.expandInline(raw, options)])
      assert.throws(() => parse(tokens, options), {
        code: 'PUGNEUM:UNSUPPORTED_MIXIN_CALL_ATTRIBUTES',
        line,
        column,
        filename: 'box.pg',
        source,
      });
  }
  const call = parse(lex('+box(x=y): p.highlight Hi')).nodes[0];
  assert.deepEqual(call.args, ['x=y']);
  assert.equal(Object.hasOwn(call, 'attrs'), false);
  assert.equal(call.block.nodes[0].attrs[0].val, 'highlight');
});

test('parse rejects non-array token containers at the public boundary', () => {
  [
    undefined,
    null,
    false,
    0,
    '',
    'tokens',
    Symbol('tokens'),
    {},
    function tokens() {},
  ].forEach((tokens) => {
    assert.throws(
      () => parse(tokens),
      (err) =>
        err.constructor === Error &&
        err.message ===
          'Expected tokens to be an Array but got "' + typeof tokens + '"',
    );
  });
});

test('parse validates the complete token and location envelope up front', () => {
  var loc = {start: {line: 1, column: 1}};
  var eos = {type: 'eos', loc};
  var cases = [
    {tokens: [], message: 'expected at least one terminal "eos" token'},
    {tokens: [null], message: 'token at index 0 must be an object'},
    {tokens: [[]], message: 'token at index 0 must be an object'},
    {tokens: [{}], message: 'token at index 0 must have a string "type"'},
    {
      tokens: [{type: 1, loc}],
      message: 'token at index 0 must have a string "type"',
    },
    {
      tokens: [{type: 'eos'}],
      message: 'token at index 0 must have an object "loc"',
    },
    {
      tokens: [{type: 'eos', loc: []}],
      message: 'token at index 0 must have an object "loc"',
    },
    {
      tokens: [{type: 'eos', loc: {}}],
      message: 'token at index 0 must have an object "loc.start"',
    },
    {
      tokens: [{type: 'eos', loc: {start: null}}],
      message: 'token at index 0 must have an object "loc.start"',
    },
    {
      tokens: [{type: 'eos', loc: {start: {line: 0, column: 1}}}],
      message:
        'token at index 0 must have a one-based safe-integer "loc.start.line"',
    },
    {
      tokens: [{type: 'eos', loc: {start: {line: 1, column: 0}}}],
      message:
        'token at index 0 must have a one-based safe-integer "loc.start.column"',
    },
    {
      tokens: [
        {
          type: 'eos',
          loc: {start: {line: 1, column: 1}, filename: 42},
        },
      ],
      message:
        'token at index 0 must have a string or undefined "loc.filename"',
    },
    {
      tokens: [
        {
          type: 'tag',
          val: 'p',
          loc: {start: {line: 1, column: 1}, filename: 'one.pg'},
        },
        {
          type: 'eos',
          loc: {start: {line: 1, column: 2}, filename: 'two.pg'},
        },
      ],
      message:
        'token at index 1 must have the same "loc.filename" as token at index 0',
    },
    {
      tokens: [{type: 'tag', val: 'p', loc}],
      message: 'the final token must have type "eos"',
    },
    {
      tokens: [eos, {type: 'tag', val: 'p', loc}, eos],
      message: '"eos" token at index 0 must be the final token',
    },
    {
      tokens: [eos, eos],
      message: '"eos" token at index 0 must be the final token',
    },
  ];

  cases.forEach(({tokens, message}) => {
    assert.throws(
      () => parse(tokens),
      (err) =>
        err instanceof TypeError &&
        err.message === 'Invalid token stream: ' + message,
    );
  });
});

test('parse inherits one token filename and permits an explicit override', () => {
  var source = 'p text';
  var tokens = lex(source, {filename: 'token.pg'});

  var inherited = parse(tokens, {source});
  assert.strictEqual(inherited.filename, 'token.pg');
  assert.strictEqual(inherited.nodes[0].filename, 'token.pg');
  assert.strictEqual(inherited.nodes[0].block.nodes[0].filename, 'token.pg');

  var overridden = parse(tokens, {filename: 'override.pg', source});
  assert.strictEqual(overridden.filename, 'override.pg');
  assert.strictEqual(overridden.nodes[0].filename, 'override.pg');
});

test('inherited token filenames locate parser diagnostics', () => {
  var source = 'block';
  var tokens = lex(source, {filename: 'inherited.pg'});

  assert.throws(
    () => parse(tokens, {source}),
    (err) =>
      err.code === 'PUGNEUM:BLOCK_OUTSIDE_MIXIN' &&
      err.filename === 'inherited.pg' &&
      err.source === source &&
      err.message.startsWith('inherited.pg:1:1\n'),
  );
});

test('mixed token filenames are rejected even when options override output', () => {
  var start = {line: 1, column: 1};
  var tokens = [
    {type: 'tag', val: 'p', loc: {start, filename: 'one.pg'}},
    {type: 'eos', loc: {start, filename: 'two.pg'}},
  ];

  assert.throws(
    () => parse(tokens, {filename: 'override.pg'}),
    (err) =>
      err instanceof TypeError &&
      err.message ===
        'Invalid token stream: token at index 1 must have the same ' +
          '"loc.filename" as token at index 0',
  );
});

test('parse rejects a supplied non-string filename option', () => {
  var tokens = lex('');

  [null, false, 0, {}, []].forEach((filename) => {
    assert.throws(
      () => parse(tokens, {filename}),
      (err) =>
        err instanceof TypeError &&
        err.message ===
          'Expected "options.filename" to be a string but got "' +
            typeof filename +
            '"',
    );
  });
});

test('parse accepts and does not mutate a frozen complete token stream', () => {
  var loc = Object.freeze({
    start: Object.freeze({line: 1, column: 1}),
  });
  var tokens = Object.freeze([Object.freeze({type: 'eos', loc})]);

  assert.deepStrictEqual(parse(tokens), {
    type: 'Block',
    nodes: [],
    line: 0,
    filename: undefined,
  });
});

function tagTokensAt(line, middle) {
  var loc = {
    start: {line, column: 7},
    end: {line, column: 7},
  };
  return [{type: 'tag', val: 'p', loc}, ...(middle || []), {type: 'eos', loc}];
}

test('Block lines accept the complete non-negative safe-integer range', () => {
  [1, 2147483647, 2147483648, Number.MAX_SAFE_INTEGER].forEach((line) => {
    var ast = parse(tagTokensAt(line));
    assert.strictEqual(ast.nodes[0].line, line);
    assert.strictEqual(ast.nodes[0].block.line, line);
  });
});

test('token locations reject values outside the one-based safe-integer range', () => {
  ['line', 'column'].forEach((field) => {
    [
      -1,
      0,
      Number.MIN_SAFE_INTEGER,
      0.5,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      '1',
      1n,
      null,
      undefined,
      Symbol(field),
    ].forEach((value) => {
      var start = {line: 1, column: 1};
      start[field] = value;
      assert.throws(
        () => parse([{type: 'eos', loc: {start}}]),
        (err) =>
          err instanceof TypeError &&
          err.message ===
            'Invalid token stream: token at index 0 must have a ' +
              'one-based safe-integer "loc.start.' +
              field +
              '"',
      );
    });
  });
});

test('parser diagnostics preserve safe integer lines above signed 32-bit', () => {
  var line = 2147483648;
  var loc = {
    start: {line, column: 7},
    end: {line, column: 7},
  };

  assert.throws(
    () =>
      parse(tagTokensAt(line, [{type: 'bogus', loc}]), {
        filename: 'high-line.pg',
      }),
    (err) =>
      err.code === 'PUGNEUM:INVALID_TOKEN' &&
      err.line === line &&
      err.column === 7 &&
      err.filename === 'high-line.pg',
  );
});

test('parse reads accessor-backed options without modifying them', () => {
  var options = Object.freeze(
    Object.defineProperties(
      {},
      {
        filename: {
          get() {
            return 'accessor.pg';
          },
        },
        source: {
          get() {
            return 'p text';
          },
        },
      },
    ),
  );
  const descriptors = Object.getOwnPropertyDescriptors(options);

  var ast = parse(lex('p text', {filename: 'token.pg'}), options);

  assert.strictEqual(ast.filename, 'accessor.pg');
  assert.strictEqual(ast.nodes[0].filename, 'accessor.pg');
  assert.strictEqual(ast.nodes[0].block.nodes[0].val, 'text');
  const invalid = lex('p text', {filename: 'token.pg'});
  invalid[0].type = 'unknown';
  assert.throws(() => parse(invalid, options), {
    code: 'PUGNEUM:INVALID_TOKEN',
    filename: 'accessor.pg',
    source: 'p text',
    line: 1,
    column: 1,
  });
  assert.deepStrictEqual(
    Object.getOwnPropertyDescriptors(options),
    descriptors,
  );
});

test('inline tags and pipeless text use the ordinary tag shape', () => {
  const inline = parse(lex('p #(em Body)')).nodes[0].block.nodes[0];
  const pipeless = parse(lex('em.\n  Body')).nodes[0];
  for (const node of [inline, pipeless]) {
    assert.equal(node.type, 'Tag');
    assert.equal(node.name, 'em');
    assert.equal(node.block.nodes[0].val, 'Body');
    assert.equal(Object.keys(node).sort().join(','), nodeShapes.Tag[0]);
  }
});

function inspect(value, filename, seen) {
  if (Array.isArray(value)) {
    value.forEach((item) => inspect(item, filename, seen));
    return;
  }
  if (!value || typeof value !== 'object') return;

  if (typeof value.type === 'string') {
    var shapes = nodeShapes[value.type];
    assert.ok(shapes, 'undocumented parser node type ' + value.type);
    var actualShape = Object.keys(value).sort().join(',');
    assert.ok(
      shapes.includes(actualShape),
      value.type + ' has undocumented fields: ' + actualShape,
    );
    assertLocation(value, filename, value.type !== 'Block');
    seen.add(value.type);

    if (Object.hasOwn(value, 'name'))
      assert.strictEqual(typeof value.name, 'string');
    if (Object.hasOwn(value, 'val'))
      assert.strictEqual(typeof value.val, 'string');
    if (Object.hasOwn(value, 'nodes')) assert.ok(Array.isArray(value.nodes));
    if (Object.hasOwn(value, 'attrs')) assertAttributes(value.attrs, filename);
    if (Object.hasOwn(value, 'buffer')) {
      assert.strictEqual(typeof value.buffer, 'boolean');
    }
    if (Object.hasOwn(value, 'block')) {
      assert.ok(
        value.block === null || value.block.type === 'Block',
        value.type + '.block must be a Block or null',
      );
      if (value.block === null) {
        assert.strictEqual(value.type, 'Mixin');
        assert.strictEqual(value.call, true);
      }
    }
    if (Object.hasOwn(value, 'file')) {
      assert.strictEqual(value.file.type, 'FileReference');
    }
    if (Object.hasOwn(value, 'definitions')) assertDefinitions(value, filename);
    if (value.type === 'FileReference')
      assert.strictEqual(typeof value.path, 'string');
    if (value.type === 'NamedBlock') {
      assert.ok(['replace', 'append', 'prepend'].includes(value.mode));
    }
    if (value.type === 'Mixin') {
      assert.strictEqual(typeof value.call, 'boolean');
      assertMixinArguments(value);
    }
    if (value.type === 'RawInclude') {
      assert.ok(Array.isArray(value.filters));
      value.filters.forEach((filter) =>
        assert.strictEqual(filter.type, 'IncludeFilter'),
      );
    }
  }

  Object.values(value).forEach((child) => inspect(child, filename, seen));
}

test('README AST contract covers every parser-emitted node and record shape', () => {
  var nodeSection = markdownSection('#### Nodes', '#### Supporting records');
  var recordSection = markdownSection(
    '#### Supporting records',
    '#### Mixin and control fields',
  );
  assert.deepStrictEqual(
    firstColumnNames(nodeSection),
    Object.keys(nodeShapes).sort(),
  );
  assert.deepStrictEqual(firstColumnNames(recordSection), recordNames);

  var filenames = manifest.render
    .map((name) => name + '.pg')
    .concat(
      manifest.syntax,
      manifest.dependencies.filter((name) => name.endsWith('.pg')),
    )
    .sort();
  var seen = new Set();
  filenames.forEach((filename) => {
    var source = fs.readFileSync(path.join(testCasesRoot, filename), 'utf8');
    inspect(parse(lex(source, {filename}), {filename}), filename, seen);
  });

  assert.deepStrictEqual(
    Array.from(seen).sort(),
    Object.keys(nodeShapes).sort(),
  );
});

test('README error table matches parser-coded error sites and names the limit', () => {
  var implementation = [
    'index.js',
    'parser.js',
    'inline.js',
    'inline-boundaries.js',
  ]
    .map((file) => fs.readFileSync(path.join(packageRoot, file), 'utf8'))
    .join('\n');
  var emittedCodes = Array.from(
    new Set(
      Array.from(
        implementation.matchAll(
          /(?:this\.error\(\s*|this\.parseShorthandContent\([^;]+?,\s*)['"]([A-Z_]+)['"]/g,
        ),
        (match) => match[1],
      ),
    ),
  ).sort();
  var errorSection = markdownSection('### Errors and limits', '## License');
  var documentedCodes = Array.from(
    errorSection.matchAll(/^\| `PUGNEUM:([A-Z_]+)` \|/gm),
    (match) => match[1],
  ).sort();

  assert.deepStrictEqual(documentedCodes, emittedCodes);
  assert.match(errorSection, /fixed parser nesting limit is 256/);
  assert.match(errorSection, /malformed streams are not grammar diagnostics/);
});

test('the literal opener helper recognizes one escape at the supplied cursor', () => {
  for (const sigil of ['@', '!', '^']) {
    const line = '🚲\\' + sigil + '[rest';
    assert.equal(parse.isEscapedBracketOpener(line, 2), true);
    for (const start of [-1, 0, 1, 3, 4, 5, 6, 12, undefined, '2'])
      assert.equal(parse.isEscapedBracketOpener(line, start), false);
  }
  for (const spelling of [
    null,
    [],
    '\\*(',
    '\\#' + '{',
    '\\@(',
    '\\*[',
    '\\@',
    '\\[',
    '\\\\@[',
  ])
    assert.equal(parse.isEscapedBracketOpener(spelling, 0), false);
});
