'use strict';

var path = require('path');
var assert = require('node:assert/strict');
var {test} = require('node:test');

var link = require('pugneum-linker');
var render = require('pugneum-renderer');
var filter = require('../');
var walk = require('pugneum-walker');
var {parseSource} = require('./helpers');

var filename = path.basename(__filename);

test('walker-preserved filter bodies reach the owning filter as Blocks', () => {
  const source = ':text\n  original';
  const ast = parseSource(source);
  const body = ast.nodes[0].block;
  assert.throws(
    () =>
      walk(ast, (node, replace) => {
        if (node === body) replace.final(body.nodes[0]);
      }),
    /Block/,
  );
  const transformed = walk(ast, (node, replace) => {
    if (node === body)
      replace.final({type: 'Block', nodes: [{type: 'Text', val: 'changed'}]});
  });
  assert.equal(walk.validate(transformed), transformed);
  assert.equal(
    render(
      filter(transformed, {
        text: {type: 'text', filter: (value) => value.toUpperCase()},
      }),
    ),
    'CHANGED',
  );
});

function renderPipeline(source, filters, opts) {
  const options = Object.assign({filename, source, warnings: []}, opts);
  const ast = parseSource(source, options);
  const assembled = link.assemble(ast, options);
  const filtered = filter(assembled, filters, options);
  const resolved = link.resolve(filtered, options);
  return render(resolved, options);
}

function singleFilterAst(name) {
  const source = ':' + name + '\n  input\n';
  const options = {filename, source, warnings: []};
  const ast = parseSource(source, options);
  return {ast, invocation: ast.nodes[0], options};
}

var customFilters = {
  custom: {
    type: 'html',
    filter: function (str, options) {
      return 'BEGIN' + str + 'END';
    },
  },
  'custom-with-options': {
    type: 'html',
    filter: function (str, options) {
      return (
        'option=' + options.option + ' number=' + options.number + ' ' + str
      );
    },
  },
};

test('filters can be used', (t) => {
  const source = `
p
  :custom
    Filters can be used.
`;

  const ast = parseSource(source, {filename});

  const output = filter(ast, customFilters);
  t.assert.snapshot(output);
});

test('__proto__ attribute does not pollute Object.prototype', () => {
  var calls = 0;
  var receivedOptions;
  const inspecting = {
    type: 'html',
    filter: function (str, options) {
      calls += 1;
      receivedOptions = options;
      return str;
    },
  };

  const source = `
p
  :inspecting(__proto__=malicious)
    test
`;

  const ast = parseSource(source, {filename});
  filter(ast, {inspecting});
  assert.strictEqual(calls, 1);
  assert.strictEqual(Object.getPrototypeOf(receivedOptions), null);
  assert.deepStrictEqual(Object.keys(receivedOptions), [
    '__proto__',
    'filename',
  ]);
  assert.ok(Object.hasOwn(receivedOptions, '__proto__'));
  assert.strictEqual(receivedOptions.__proto__, 'malicious');
  assert.strictEqual(receivedOptions.filename, filename);
  assert.strictEqual({}.malicious, undefined);
});

test('invalid filter name throws INVALID_FILTER_NAME', () => {
  const source = `
p
  :'../../../etc/malicious'
    test
`;

  const ast = parseSource(source, {filename});
  assert.throws(
    () => filter(ast),
    (err) =>
      err.code === 'PUGNEUM:INVALID_FILTER_NAME' &&
      /Invalid filter name/.test(err.message),
  );
});

test('filter that throws raw Error is wrapped as FILTER_ERROR', () => {
  var exploding = {
    type: 'html',
    filter: function () {
      throw new Error('kaboom');
    },
  };

  const source = `
p
  :exploding
    test
`;

  const ast = parseSource(source, {filename});
  assert.throws(
    () => filter(ast, {exploding}),
    (err) => err.code === 'PUGNEUM:FILTER_ERROR' && /kaboom/.test(err.message),
  );
});

test('FILTER_ERROR preserves the thrown cause and invocation source frame', () => {
  const fixture = singleFilterAst('exploding');
  const cause = new Error('kaboom');
  const exploding = {
    type: 'html',
    filter: function () {
      throw cause;
    },
  };

  assert.throws(
    () => filter(fixture.ast, {exploding}, fixture.options),
    (err) =>
      err.code === 'PUGNEUM:FILTER_ERROR' &&
      err.cause === cause &&
      /^index\.test\.js:1:1\n/.test(err.message) &&
      />\s*1\| :exploding/.test(err.message),
  );
});

test('FILTER_ERROR selects an included invocation source frame', () => {
  const ast = {
    type: 'Block',
    nodes: [
      {
        type: 'Filter',
        name: 'exploding',
        block: {type: 'Block', nodes: []},
        attrs: [],
        line: 2,
        column: 3,
        filename: 'included.pg',
      },
    ],
  };
  const includedSource = 'p before\n  :exploding\np after';
  const options = {
    source: 'entry source',
    sources: {'included.pg': includedSource},
  };
  const exploding = {
    type: 'html',
    filter() {
      throw new Error('included failure');
    },
  };

  assert.throws(
    () => filter(ast, {exploding}, options),
    (err) =>
      err.code === 'PUGNEUM:FILTER_ERROR' &&
      /^included\.pg:2:3\n/.test(err.message) &&
      />\s*2\|   :exploding/.test(err.message),
  );
});

test('arbitrary callback throw values normalize without masking the cause', () => {
  const cases = [
    ['null', null],
    ['undefined', undefined],
    ['number', 42],
    ['symbol', Symbol('boom')],
    ['numeric code', {code: 42, message: 'actual failure'}],
    [
      'unprintable object',
      {
        toString() {
          throw new Error('conversion trap');
        },
      },
    ],
  ];

  for (const [label, thrown] of cases) {
    const fixture = singleFilterAst('arbitrary');
    const arbitrary = {
      type: 'html',
      filter: function () {
        throw thrown;
      },
    };
    assert.throws(
      () => filter(fixture.ast, {arbitrary}, fixture.options),
      (err) =>
        err.code === 'PUGNEUM:FILTER_ERROR' &&
        err.cause === thrown &&
        !/TypeError.*startsWith/.test(err.message),
      label,
    );
  }
});

test('already-coded callback errors retain their identity', () => {
  const fixture = singleFilterAst('coded');
  const codedError = new Error('coded failure');
  codedError.code = 'PUGNEUM:CUSTOM_FAILURE';
  const coded = {
    type: 'html',
    filter: function () {
      throw codedError;
    },
  };

  assert.throws(
    () => filter(fixture.ast, {coded}, fixture.options),
    (err) => err === codedError,
  );
});

test('custom filter descriptors are validated before property use', () => {
  const cases = [
    ['null', null],
    ['number', 42],
    ['array', []],
    ['non-callable filter', {type: 'html', filter: 'nope'}],
    ['non-boolean binary', {type: 'html', filter: () => '', binary: 'yes'}],
    [
      'throwing proxy',
      new Proxy(
        {},
        {
          get() {
            throw new Error('descriptor trap');
          },
        },
      ),
    ],
  ];

  for (const [label, descriptor] of cases) {
    const fixture = singleFilterAst('invalidDescriptor');
    assert.throws(
      () =>
        filter(fixture.ast, {invalidDescriptor: descriptor}, fixture.options),
      (err) =>
        err.code === 'PUGNEUM:INVALID_FILTER_DESCRIPTOR' &&
        /^index\.test\.js:1:1\n/.test(err.message),
      label,
    );
    assert.strictEqual(fixture.invocation.type, 'Filter', label);
  }
});

test('descriptor normalization preserves the callback receiver', () => {
  const fixture = singleFilterAst('receiver');
  const descriptor = {
    type: 'html',
    marker: 'kept',
    filter(text) {
      assert.strictEqual(this, descriptor);
      assert.strictEqual(this.marker, 'kept');
      return text;
    },
  };

  assert.doesNotThrow(() =>
    filter(fixture.ast, {receiver: descriptor}, fixture.options),
  );
});

test('filter types must use the documented string protocol', () => {
  for (const type of [42, false, Symbol('html')]) {
    const fixture = singleFilterAst('invalidType');
    const invalidType = {type, filter: () => ''};
    assert.throws(
      () => filter(fixture.ast, {invalidType}, fixture.options),
      (err) => err.code === 'PUGNEUM:INVALID_FILTER_TYPE',
    );
  }
});

test('per-filter option maps reject unsafe coercion', () => {
  const invalidMaps = [null, 'characters', [], new Set()];
  for (const invalid of invalidMaps) {
    const fixture = singleFilterAst('capture');
    const capture = {type: 'html', filter: (text) => text};
    assert.throws(
      () =>
        filter(
          fixture.ast,
          {capture},
          {
            ...fixture.options,
            filterOptions: invalid,
          },
        ),
      (err) => err.code === 'PUGNEUM:INVALID_FILTER_OPTIONS',
    );
  }

  const invalidEntries = [null, 'characters', [], new Set()];
  for (const invalid of invalidEntries) {
    const fixture = singleFilterAst('capture');
    const capture = {type: 'html', filter: (text) => text};
    assert.throws(
      () =>
        filter(
          fixture.ast,
          {capture},
          {
            ...fixture.options,
            filterOptions: {capture: invalid},
          },
        ),
      (err) => err.code === 'PUGNEUM:INVALID_FILTER_OPTIONS',
    );
  }
});

test('per-filter options copy only own enumerable properties', () => {
  const fixture = singleFilterAst('capture');
  const inheritedMapEntry = Object.create({ignored: 'map prototype'});
  const optionBag = Object.create({ignored: 'entry prototype'});
  optionBag.kept = 'own value';
  inheritedMapEntry.capture = optionBag;
  let received;
  const capture = {
    type: 'html',
    filter: (text, attrs) => {
      received = attrs;
      return text;
    },
  };

  filter(
    fixture.ast,
    {capture},
    {
      ...fixture.options,
      filterOptions: inheritedMapEntry,
    },
  );

  assert.strictEqual(received.kept, 'own value');
  assert.strictEqual(received.ignored, undefined);
  assert.strictEqual(received.filename, filename);

  const inheritedOnly = Object.create({capture: {leaked: true}});
  const second = singleFilterAst('capture');
  filter(
    second.ast,
    {capture},
    {
      ...second.options,
      filterOptions: inheritedOnly,
    },
  );
  assert.strictEqual(received.leaked, undefined);
});

test('filter callbacks receive immutable invocation and body locations', () => {
  const source = 'main\n  :capture\n    first\n    second';
  const options = {filename: 'context.pg', source};
  const ast = parseSource(source, options);
  let receivedAttrs;
  let receivedContext;
  const capture = {
    type: 'html',
    filter(text, attrs, context) {
      assert.strictEqual(text, 'first\nsecond');
      receivedAttrs = attrs;
      receivedContext = context;
      return text;
    },
  };

  filter(ast, {capture}, options);

  assert.deepStrictEqual(Object.keys(receivedAttrs), ['filename']);
  assert.deepStrictEqual(receivedContext.invocation, {
    filename: 'context.pg',
    line: 2,
    column: 3,
    source,
  });
  assert.deepStrictEqual(receivedContext.body, {
    filename: 'context.pg',
    line: 3,
    column: 5,
    source,
  });
  assert.ok(Object.isFrozen(receivedContext));
  assert.ok(Object.isFrozen(receivedContext.invocation));
  assert.ok(Object.isFrozen(receivedContext.body));
});

test('a throwing per-filter option getter becomes a coded diagnostic', () => {
  const fixture = singleFilterAst('capture');
  const optionBag = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('option trap');
      },
    },
  );
  const capture = {type: 'html', filter: (text) => text};

  assert.throws(
    () =>
      filter(
        fixture.ast,
        {capture},
        {
          ...fixture.options,
          filterOptions: {capture: optionBag},
        },
      ),
    (err) =>
      err.code === 'PUGNEUM:INVALID_FILTER_OPTIONS' &&
      /option trap/.test(err.message),
  );
});

test('verbatim is no longer a bundled filter', () => {
  const ast = parseSource(':verbatim\n  <strong>raw html</strong>', {filename});
  assert.throws(() => filter(ast, {}), {code: 'PUGNEUM:UNKNOWN_FILTER'});
});

test('filters can be used with options', () => {
  const source = `
p
  :custom-with-options(option=value number=2)
    Filters can be used with options.
    The values aren't parsed though.
    They're just strings.
`;

  const ast = parseSource(source, {filename});

  const output = filter(ast, customFilters);

  // find the filtered text node
  const textNode = output.nodes[0].block.nodes[0];
  assert.strictEqual(
    textNode.val,
    "option=value number=2 Filters can be used with options.\nThe values aren't parsed though.\nThey're just strings.",
  );
});

test('text filters leave escaping to the renderer', () => {
  const textFilter = {
    type: 'text',
    filter: function (str) {
      return '<script>alert("xss")</script> & "quotes"';
    },
  };

  const source = `
p
  :textFilter
    input
`;

  const ast = parseSource(source, {filename});
  const output = filter(ast, {textFilter});

  const textNode = output.nodes[0].block.nodes[0];
  assert.strictEqual(textNode.type, 'Text');
  assert.strictEqual(textNode.val, '<script>alert("xss")</script> & "quotes"');
  assert.equal(
    render(output),
    '<p>&lt;script&gt;alert("xss")&lt;/script&gt; &amp; "quotes"</p>',
  );
});

test('html type filter outputs raw HTML', () => {
  const htmlFilter = {
    type: 'html',
    filter: function (str) {
      return '<strong>' + str.trim() + '</strong>';
    },
  };

  const source = `
p
  :htmlFilter
    bold text
`;

  const ast = parseSource(source, {filename});
  const output = filter(ast, {htmlFilter});

  const textNode = output.nodes[0].block.nodes[0];
  assert.strictEqual(textNode.type, 'Html');
  assert.strictEqual(textNode.val, '<strong>bold text</strong>');
});

test('MISSING_FILTER_TYPE when filter has no type', () => {
  const untyped = {
    filter: function (str) {
      return str;
    },
  };

  const source = `
p
  :untyped
    test
`;

  const ast = parseSource(source, {filename});
  assert.throws(
    () => filter(ast, {untyped}),
    (err) =>
      err.code === 'PUGNEUM:MISSING_FILTER_TYPE' &&
      /must declare a type/.test(err.message),
  );
});

test('INVALID_FILTER_TYPE when filter has unknown type', () => {
  const badType = {
    type: 'markdown',
    filter: function (str) {
      return str;
    },
  };

  const source = `
p
  :badType
    test
`;

  const ast = parseSource(source, {filename});
  assert.throws(
    () => filter(ast, {badType}),
    (err) =>
      err.code === 'PUGNEUM:INVALID_FILTER_TYPE' &&
      /unknown type/.test(err.message),
  );
});

test('text and html filters reject non-string output with exact context', () => {
  for (const type of ['text', 'html']) {
    const fixture = singleFilterAst('badString');
    const badString = {type, filter: () => 42};
    assert.throws(
      () => filter(fixture.ast, {badString}, fixture.options),
      (err) =>
        err.code === 'PUGNEUM:INVALID_FILTER_OUTPUT' &&
        err.msg === `Filter 'badString' (type ${type}) must return a string` &&
        /^index\.test\.js:1:1\n/.test(err.message),
    );
  }
});

test('filter preflight rejects malformed graphs before mutating the invocation', () => {
  const cases = [
    ['null member', () => [null]],
    [
      'malformed nested member',
      () => [{type: 'Block', nodes: [{type: 'Block', nodes: [null]}]}],
    ],
    ['malformed scalar field', () => [{type: 'Text', val: 42}]],
    [
      'invalid tag name',
      () => [
        {
          type: 'Tag',
          name: '1card',
          attrs: [],
          block: {type: 'Block', nodes: []},
        },
      ],
    ],
    [
      'malformed required child',
      () => [{type: 'Tag', name: 'p', attrs: [], block: null}],
    ],
    ['unknown node type', () => [{type: 'NotAPugneumNode'}]],
    [
      'cyclic graph',
      () => {
        const cyclic = {type: 'Block', nodes: []};
        cyclic.nodes.push(cyclic);
        return [cyclic];
      },
    ],
    [
      'shared node alias',
      () => {
        const shared = {type: 'Text', val: 'shared'};
        return [shared, shared];
      },
    ],
    [
      'shared attribute record',
      () => {
        const shared = {name: 'class', val: 'shared'};
        return [
          {
            type: 'Tag',
            name: 'p',
            attrs: [shared],
            block: {type: 'Block', nodes: []},
          },
          {
            type: 'Tag',
            name: 'p',
            attrs: [shared],
            block: {type: 'Block', nodes: []},
          },
        ];
      },
    ],
  ];

  for (const [label, makeResult] of cases) {
    const fixture = singleFilterAst('early');
    fixture.ast.nodes.push(...makeResult());
    let calls = 0;
    const early = {
      type: 'html',
      filter() {
        calls++;
        return 'unreachable';
      },
    };
    assert.throws(
      () => filter(fixture.ast, {early}, fixture.options),
      {code: 'INVALID_AST', message: /invalid AST/i},
      label,
    );
    assert.strictEqual(calls, 0, label);
    assert.strictEqual(fixture.invocation.type, 'Filter', label);
    assert.strictEqual(fixture.invocation.name, 'early', label);
  }
});

test('INVALID_FILTER_TYPE when include uses pugneum type filter', () => {
  const pugneumInclude = {
    type: 'pugneum',
    filter: function (str) {
      return 'p hello';
    },
  };

  const ast = rawIncludeAst(
    [{name: 'pugneumInclude', attrs: []}],
    'test content',
  );

  assert.throws(
    () => filter(ast, {pugneumInclude}),
    (err) =>
      err.code === 'PUGNEUM:INVALID_FILTER_TYPE' &&
      /must be text or html/.test(err.message),
  );
});

test('block filter edges preserve text and html types without double escaping', () => {
  const payload = '<strong>&amp; "quoted"</strong>';
  const escaped = '&lt;strong&gt;&amp;amp; &quot;quoted&quot;&lt;/strong&gt;';

  for (const innerType of ['text', 'html']) {
    for (const outerType of ['text', 'html']) {
      let outerInput;
      const filters = {
        inner: {type: innerType, filter: () => payload},
        outer: {
          type: outerType,
          filter(input) {
            outerInput = input;
            return input;
          },
        },
      };
      const ast = parseSource(':outer:inner\n  ignored', {filename});
      const output = filter(ast, filters);
      const crossesTextBoundary = innerType === 'text' && outerType !== 'text';

      assert.strictEqual(
        outerInput,
        crossesTextBoundary ? escaped : payload,
        `${innerType} -> ${outerType} input`,
      );
      assert.equal(output.nodes[0].val, outerInput);
      assert.strictEqual(
        render(output),
        outerType === 'text'
          ? '&lt;strong&gt;&amp;amp; "quoted"&lt;/strong&gt;'
          : outerInput,
        `${innerType} -> ${outerType} output`,
      );
    }
  }
});

test('typed segments escape only the nested text portion at an html edge', () => {
  let received;
  const filters = {
    inner: {type: 'text', filter: () => '<generated>&amp;'},
    outer: {
      type: 'html',
      filter(input) {
        received = input;
        return input;
      },
    },
  };

  const location = {line: 1, column: 1, filename};
  const output = filter(
    Object.assign({}, location, {
      type: 'Block',
      nodes: [
        Object.assign({}, location, {
          type: 'Filter',
          name: 'outer',
          attrs: [],
          block: Object.assign({}, location, {
            type: 'Block',
            nodes: [
              Object.assign({}, location, {
                type: 'Filter',
                name: 'inner',
                attrs: [],
                block: Object.assign({}, location, {
                  type: 'Block',
                  nodes: [
                    Object.assign({}, location, {
                      type: 'Text',
                      val: 'ignored',
                    }),
                  ],
                }),
              }),
              Object.assign({}, location, {
                type: 'Text',
                val: 'authored <raw>',
              }),
            ],
          }),
        }),
      ],
    }),
    filters,
  );

  assert.match(received, /authored <raw>/);
  assert.match(received, /&lt;generated&gt;&amp;amp;/);
  assert.doesNotMatch(received, /authored &lt;raw&gt;/);
  assert.strictEqual(output.nodes[0].val, received);
});

test('filterer errors carry the source code frame', () => {
  const source = `
p
  :bogusfilter
    test
`;
  const ast = parseSource(source, {filename});
  assert.throws(
    () => filter(ast, {}, {source}),
    (err) =>
      err.code === 'PUGNEUM:UNKNOWN_FILTER' &&
      // The ±3-line code frame (error/index.js) renders the offending line with
      // a "> N|" marker only when source is threaded through; previously every
      // filterer error hard-coded source:'' so this frame was absent.
      />\s*3\|/.test(err.message) &&
      /bogusfilter/.test(err.message),
  );
});

test('filterer errors use options.sources for an included node filename', () => {
  // A Filter node whose filename has its own entry in options.sources should
  // get that source for its code frame, not options.source.
  const ast = {
    type: 'Block',
    nodes: [
      {
        type: 'Filter',
        name: 'nope',
        block: {type: 'Block', nodes: []},
        attrs: [],
        line: 1,
        column: 1,
        filename: 'partial.pg',
      },
    ],
    line: 1,
    filename: 'partial.pg',
  };
  const opts = {source: 'entry source', sources: {'partial.pg': ':nope'}};
  assert.throws(
    () => filter(ast, {}, opts),
    (err) => err.code === 'PUGNEUM:UNKNOWN_FILTER' && /:nope/.test(err.message),
  );
});

test('filter that throws a primitive (null) is wrapped as FILTER_ERROR', () => {
  const exploding = {
    type: 'html',
    filter: function () {
      throw null;
    },
  };
  const source = `
p
  :exploding
    test
`;
  const ast = parseSource(source, {filename});
  assert.throws(
    () => filter(ast, {exploding}),
    (err) => err.code === 'PUGNEUM:FILTER_ERROR',
  );
});

test('rewritten filter node carries no stale name property', () => {
  const source = `
p
  :custom
    body
`;
  const ast = parseSource(source, {filename});
  const output = filter(ast, customFilters);

  const textNode = output.nodes[0].block.nodes[0];
  assert.strictEqual(textNode.type, 'Html');
  assert.strictEqual(textNode.name, undefined);
});

test('direct filtering honors inherited and hidden limits before invoking a filter', () => {
  const {createCompilationContext} = require('pugneum-error');
  const limits = {filterInvocations: 0};
  const source = ':probe\n  input';
  let calls = 0;
  const probe = {type: 'html', filter: () => String(++calls)};
  for (const options of [
    Object.create({compilationContext: createCompilationContext(limits)}),
    Object.defineProperty({}, 'compilationLimits', {value: limits}),
  ]) {
    let reads = 0;
    Object.defineProperty(options, 'filename', {
      enumerable: true,
      get() {
        reads++;
        return 'direct.pg';
      },
    });
    assert.throws(
      () => filter(parseSource(source), {probe}, Object.freeze(options)),
      {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        resource: 'filterInvocations',
        filename: 'direct.pg',
        limit: 0,
      },
    );
    assert.strictEqual(reads, 1);
    assert.strictEqual(calls, 0);
  }
});

test('direct filters see inherited and hidden settings and source text', () => {
  const source = ':probe(name=inline)\n  input';
  const filterOptions = {probe: {name: 'external'}};
  const probe = {
    type: 'html',
    filter(input, attrs, context) {
      return [attrs.name, context.invocation.source, input].join('|');
    },
  };
  for (const options of [
    Object.create({source, filterOptions}),
    Object.defineProperties(
      {},
      {source: {value: source}, filterOptions: {value: filterOptions}},
    ),
  ]) {
    const result = filter(parseSource(source), {probe}, options);
    assert.equal(result.nodes[0].val, 'external|' + source + '|input');
  }
});

test('filter invocation and generated byte budgets are cumulative', () => {
  const filters = {shout: {type: 'html', filter: (input) => input + '!'}};
  for (const [resource, limit, attempted] of [
    ['filterInvocations', 1, 2],
    ['generatedBytes', 5, 7],
  ]) {
    const ast = parseSource(':shout\n  é\n:shout\n  猫', {filename});
    assert.throws(
      () => filter(ast, filters, {compilationLimits: {[resource]: limit}}),
      {code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED', resource, attempted, limit},
    );
  }
});

// --- Positive include-filter coverage (the RawInclude chain path) ---

function rawIncludeAst(filters, str) {
  return {
    type: 'Block',
    nodes: [
      {
        type: 'RawInclude',
        filters: filters.map((item) =>
          Object.assign({type: 'IncludeFilter'}, item),
        ),
        file: {
          type: 'FileReference',
          path: 'data.txt',
          fullPath: 'data.txt',
          str: str,
          raw: Buffer.from(str),
        },
        line: 1,
        column: 1,
        filename,
      },
    ],
    line: 1,
    filename,
  };
}

test('only the innermost include filter selects the initial byte representation', () => {
  const load = require('pugneum-loader');
  const source = 'include:outer:inner data.txt';
  const invalid = Buffer.from([0xff, 0x00, 0xc3, 0x28]);
  for (const raw of [Buffer.from('decoded\r\ntext'), invalid]) {
    for (const innerBinary of [false, true]) {
      for (const outerBinary of [false, true]) {
        const options = {
          filename: '/entry.pg',
          lex: require('pugneum-lexer'),
          parse: require('pugneum-parser'),
          read: () => raw,
          resolve: () => '/data.txt',
        };
        const ast = link.assemble(
          load(parseSource(source, options), options),
          options,
        );
        const bytes = ast.nodes[0].file.raw;
        const inputs = [];
        const capture = (binary, result) => ({
          type: 'html',
          binary,
          filter(input) {
            inputs.push(input);
            return result;
          },
        });
        const filters = {
          inner: capture(innerBinary, 'inner'),
          outer: capture(outerBinary, 'outer'),
        };
        if (raw === invalid && !innerBinary) {
          assert.throws(() => filter(ast, filters), {
            code: 'PUGNEUM:INVALID_UTF8',
            byteOffset: 0,
          });
          assert.deepEqual(inputs, []);
        } else {
          assert.equal(filter(ast, filters).nodes[0].val, 'outer');
          if (innerBinary) assert.strictEqual(inputs[0], bytes);
          assert.deepEqual(inputs, [
            innerBinary ? raw : 'decoded\ntext',
            'inner',
          ]);
        }
      }
    }
  }
});

test('single html-type include filter passes file content through raw', () => {
  const wrap = {type: 'html', filter: (s) => '<b>' + s + '</b>'};
  const ast = rawIncludeAst([{name: 'wrap', attrs: []}], 'a & b');
  const output = filter(ast, {wrap});
  const node = output.nodes[0];
  assert.strictEqual(node.type, 'Html');
  assert.strictEqual(node.val, '<b>a & b</b>');
});

test('an include filter descriptor is snapshotted once before execution', () => {
  const reads = {type: 0, filter: 0, binary: 0};
  const descriptor = {
    get type() {
      reads.type++;
      return 'html';
    },
    get filter() {
      reads.filter++;
      return (text) => text;
    },
    get binary() {
      reads.binary++;
      return false;
    },
  };
  const ast = rawIncludeAst([{name: 'snapshot', attrs: []}], 'content');

  filter(ast, {snapshot: descriptor});

  assert.deepStrictEqual(reads, {type: 1, filter: 1, binary: 1});
});

['first\nsecond\n', 'first\r\nsecond\r\n', 'first\rsecond\r'].forEach(
  (input) => {
    test(
      'identity html include filter normalizes line endings: ' +
        JSON.stringify(input),
      () => {
        const ident = {type: 'html', filter: (str) => str};
        const output = filter(
          rawIncludeAst([{name: 'ident', attrs: []}], input),
          {ident},
        );
        assert.strictEqual(output.nodes[0].val, 'first\nsecond\n');
      },
    );
  },
);

test('single text-type include filter escapes the final output', () => {
  const ident = {type: 'text', filter: (s) => s};
  const ast = rawIncludeAst([{name: 'ident', attrs: []}], '<x> & "y"');
  const output = filter(ast, {ident});
  const node = output.nodes[0];
  assert.strictEqual(node.type, 'Text');
  assert.strictEqual(node.val, '<x> & "y"');
  assert.equal(render(output), '&lt;x&gt; &amp; "y"');
});

test('include filter chain applies right-to-left (innermost wraps file first)', () => {
  const filters = {
    a: {type: 'html', filter: (s) => 'A(' + s + ')'},
    b: {type: 'html', filter: (s) => 'B(' + s + ')'},
    c: {type: 'html', filter: (s) => 'C(' + s + ')'},
  };
  // Source order [a, b, c] => a(b(c(RAW))).
  const ast = rawIncludeAst(
    [
      {name: 'a', attrs: []},
      {name: 'b', attrs: []},
      {name: 'c', attrs: []},
    ],
    'X',
  );
  const output = filter(ast, filters);
  assert.strictEqual(output.nodes[0].val, 'A(B(C(X)))');
});

test('include filter edges preserve text and html types without double escaping', () => {
  const payload = '<strong>&amp; "quoted"</strong>';
  const escaped = '&lt;strong&gt;&amp;amp; &quot;quoted&quot;&lt;/strong&gt;';

  for (const innerType of ['text', 'html']) {
    for (const outerType of ['text', 'html']) {
      let outerInput;
      const filters = {
        inner: {type: innerType, filter: () => payload},
        outer: {
          type: outerType,
          filter(input) {
            outerInput = input;
            return input;
          },
        },
      };
      const ast = rawIncludeAst(
        [
          {name: 'outer', attrs: []},
          {name: 'inner', attrs: []},
        ],
        'ignored',
      );
      const output = filter(ast, filters);
      const crossesTextBoundary = innerType === 'text' && outerType !== 'text';

      assert.strictEqual(
        outerInput,
        crossesTextBoundary ? escaped : payload,
        `${innerType} -> ${outerType} input`,
      );
      assert.equal(output.nodes[0].val, outerInput);
      assert.strictEqual(
        render(output),
        outerType === 'text'
          ? '&lt;strong&gt;&amp;amp; "quoted"&lt;/strong&gt;'
          : outerInput,
        `${innerType} -> ${outerType} output`,
      );
    }
  }
});

test('include chain output-validation error names the failing (outermost) filter', () => {
  const filters = {
    // a is outermost (applied last) and returns a non-string.
    a: {type: 'html', filter: () => 999},
    b: {type: 'html', filter: (s) => s},
  };
  const ast = rawIncludeAst(
    [
      {name: 'a', attrs: []},
      {name: 'b', attrs: []},
    ],
    'X',
  );
  assert.throws(
    () => filter(ast, filters),
    (err) =>
      err.code === 'PUGNEUM:INVALID_FILTER_OUTPUT' &&
      /Filter 'a'/.test(err.message),
  );
});

test('include chain validates intermediate (non-final) filter output', () => {
  const filters = {
    // outer consumes; inner (applied first) returns a non-string.
    outer: {type: 'html', filter: (s) => 'O(' + s + ')'},
    inner: {type: 'html', filter: () => undefined},
  };
  const ast = rawIncludeAst(
    [
      {name: 'outer', attrs: []},
      {name: 'inner', attrs: []},
    ],
    'X',
  );
  assert.throws(
    () => filter(ast, filters),
    (err) =>
      err.code === 'PUGNEUM:INVALID_FILTER_OUTPUT' &&
      /Filter 'inner'/.test(err.message),
  );
});
