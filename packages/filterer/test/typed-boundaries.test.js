'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const applyFilters = require('../');
const escapeText = require('../escape-text');
const render = require('pugneum-renderer');
const link = require('pugneum-linker');
const {parseSource} = require('./helpers');

test('ownership follows schema roles without reading record type metadata', () => {
  const ast = parseSource(
    'mixin card(value)\n  p(title="x") hi\nfootnotes\n  note body\nreferences\n  link /target',
  );
  const records = [
    ast.nodes[0].args[0],
    ast.nodes[0].block.nodes[0].attrs[0],
    ast.nodes[1].definitions[0],
    ast.nodes[2].definitions[0],
  ];
  for (const record of records)
    Object.defineProperty(record, 'type', {
      get() {
        assert.fail('record metadata was interpreted as a node discriminator');
      },
    });
  assert.equal(applyFilters(ast), ast);
});

test('syntax provenance follows real roles and owns immutable generated records', () => {
  const options = {
    filename: 'entry.pg',
    source: 'p first\n:emit',
    warnings: [],
  };
  const sourceAst = () => parseSource(options.source, options);
  const meta = [{symbol: 'custom'}];
  const text = {
    type: 'Text',
    val: 'ok',
    attrs: {custom: true},
    definitions: meta,
  };
  const input = sourceAst();
  input.metadata = meta;
  const output = applyFilters(
    input,
    {emit: {type: 'syntax', filter: () => [text]}},
    options,
  );
  assert.deepEqual(meta, [{symbol: 'custom'}]);
  assert.equal(output.nodes[1].nodes[0], text);
  assert.equal(render(link.resolve(output, options)), '<p>first</p>ok');

  const marker = Symbol('metadata');
  const attr = Object.freeze({name: 'title', val: 'literal'});
  const tag = {
    type: 'Tag',
    name: 'img',
    attrs: [attr],
    block: {type: 'Block', nodes: []},
  };
  const metadata = Object.freeze({attr, tag});
  Object.defineProperty(tag, marker, {value: metadata});
  Object.freeze(tag);
  const immutable = applyFilters(
    sourceAst(),
    {emit: {type: 'syntax', filter: () => [tag]}},
    options,
  ).nodes[1].nodes[0];
  assert.notEqual(immutable, tag);
  assert.equal(immutable.filename, 'entry.pg');
  assert.equal(immutable.line, 2);
  assert.equal(immutable.attrs[0].column, 1);
  assert.equal(immutable[marker].attr, immutable.attrs[0]);
  assert.equal(immutable[marker].tag, immutable);
  assert.ok(Object.isFrozen(immutable[marker]));
  assert.equal(
    Object.getOwnPropertyDescriptor(immutable, marker).configurable,
    false,
  );
  assert.equal(Object.hasOwn(tag, 'filename'), false);
  assert.equal(Object.hasOwn(attr, 'line'), false);
  const missing = Object.preventExtensions({
    type: 'ReferenceLink',
    name: 'missing',
    attrs: [],
    block: {type: 'Block', nodes: []},
  });
  assert.throws(
    () =>
      link.resolve(
        applyFilters(
          sourceAst(),
          {emit: {type: 'syntax', filter: () => [missing]}},
          options,
        ),
        options,
      ),
    {
      code: 'PUGNEUM:UNDEFINED_REFERENCE',
      filename: 'entry.pg',
      line: 2,
      column: 1,
    },
  );
});

test('assembled and generated invocations own rewrite destinations without reading them', () => {
  for (const type of ['text', 'html', 'syntax', 'pugneum', 'include']) {
    const scalar = ['text', 'html', 'include'].includes(type);
    const source = type === 'include' ? 'include:test data' : ':test';
    const descriptor = {
      type: type === 'include' ? 'text' : type,
      filter: () => (type === 'syntax' ? [{type: 'Text', val: 'NEW'}] : 'NEW'),
    };
    if (type === 'pugneum') descriptor.filter = () => '| NEW';
    for (const owner of type === 'include'
      ? ['assembly']
      : ['assembly', 'generated']) {
      const ast = parseSource(source);
      const invocation = ast.nodes[0];
      if (type === 'include') invocation.file.str = 'body';
      const dormant = {
        get() {
          assert.fail('read obsolete destination');
        },
      };
      const active = scalar ? 'val' : 'nodes';
      Object.defineProperty(invocation, active, {
        value: scalar ? 'WRONG' : [{type: 'Text', val: 'WRONG'}],
      });
      if (type !== 'include') {
        Object.defineProperty(invocation, scalar ? 'nodes' : 'val', dormant);
        Object.defineProperty(invocation, 'attributeBlocks', dormant);
      }
      Object.defineProperty(invocation, 'annotation', dormant);
      const tree =
        owner === 'assembly' ? link.assemble(ast) : parseSource(':emit');
      applyFilters(tree, {
        test: descriptor,
        emit: {type: 'syntax', filter: () => [invocation]},
      });
      assert.equal(render(link.resolve(tree)), 'NEW');
      assert.equal(
        invocation.type,
        type === 'include' ? 'RawInclude' : 'Filter',
      );
      const rewritten =
        owner === 'assembly' ? tree.nodes[0] : tree.nodes[0].nodes[0];
      assert.equal(
        Object.getOwnPropertyDescriptor(rewritten, 'annotation').get,
        dormant.get,
      );
      if (type !== 'include' && scalar)
        assert.equal(
          Object.getOwnPropertyDescriptor(rewritten, 'nodes').get,
          dormant.get,
        );
    }
  }
});

test('mutable generated invocations leave inherited and own destination getters lazy', () => {
  for (const inherited of [false, true]) {
    const invocation = parseSource(':text\n  OK').nodes[0];
    const owner = inherited
      ? Object.create(Object.getPrototypeOf(invocation))
      : invocation;
    const get = () => assert.fail('read old destination');
    for (const key of ['nodes', 'val'])
      Object.defineProperty(owner, key, {configurable: true, get});
    if (inherited) Object.setPrototypeOf(invocation, owner);
    const tree = applyFilters(parseSource(':emit'), {
      emit: {type: 'syntax', filter: () => [invocation]},
    });
    assert.equal(tree.nodes[0].nodes[0], invocation);
    assert.equal(invocation.val, 'OK');
    assert.equal(Object.getOwnPropertyDescriptor(owner, 'nodes').get, get);
  }
});

test('in-place invocations reject immutable destinations before callbacks and replace configurable accessors', () => {
  for (const type of ['text', 'html', 'syntax', 'pugneum', 'include']) {
    const scalar = ['text', 'html', 'include'].includes(type);
    const source = type === 'include' ? 'include:test data' : ':test';
    for (const configurable of [false, true]) {
      const ast = parseSource(source);
      const invocation = ast.nodes[0];
      if (type === 'include') invocation.file.str = 'body';
      const field = scalar ? 'val' : 'nodes';
      const get = () => assert.fail('read old destination');
      Object.defineProperty(invocation, field, {get, configurable});
      let calls = 0;
      const apply = () =>
        applyFilters(ast, {
          test: {
            type: type === 'include' ? 'text' : type,
            filter() {
              calls++;
              return type === 'syntax'
                ? [{type: 'Text', val: 'NEW'}]
                : type === 'pugneum'
                ? '| NEW'
                : 'NEW';
            },
          },
        });
      if (configurable) {
        apply();
        assert.equal(render(link.resolve(ast)), 'NEW');
        assert.equal(calls, 1);
      } else {
        assert.throws(apply, {code: 'PUGNEUM:INVALID_AST'});
        assert.equal(calls, 0);
        assert.equal(
          Object.getOwnPropertyDescriptor(invocation, field).get,
          get,
        );
      }
    }
  }
});

test('failed syntax output restores missing and explicit original location descriptors', () => {
  const options = {filename: 'first.pg', source: ':emit\n:fail'};
  const input = parseSource(options.source, options);
  const child = {type: 'Text', val: 'fresh'};
  Object.defineProperty(child, 'filename', {
    configurable: true,
    writable: true,
    value: '',
  });
  input.annotation = child;
  const before = Object.getOwnPropertyDescriptors(child);
  assert.throws(
    () =>
      applyFilters(
        input,
        {
          emit: {type: 'syntax', filter: () => [child]},
          fail: {
            type: 'text',
            filter() {
              throw new Error('later');
            },
          },
        },
        options,
      ),
    {code: 'PUGNEUM:FILTER_ERROR'},
  );
  assert.equal(input.annotation, child);
  assert.deepEqual(Object.getOwnPropertyDescriptors(child), before);
  const retry = parseSource('p before\n:emit', {filename: 'retry.pg'});
  applyFilters(retry, {emit: {type: 'syntax', filter: () => [child]}});
  assert.equal(child.filename, 'retry.pg');
  assert.equal(child.line, 2);
});

test('copies of reusable immutable syntax receive independent call-site locations', () => {
  const source = ':emit\n:emit';
  const fragment = Object.freeze({type: 'Text', val: 'X'});
  const root = applyFilters(parseSource(source), {
    emit: {type: 'syntax', filter: () => [fragment]},
  });
  const copies = root.nodes.map((node) => node.nodes[0]);
  assert.notEqual(copies[0], copies[1]);
  assert.deepEqual(
    copies.map((node) => node.line),
    [1, 2],
  );
  assert.equal(Object.hasOwn(fragment, 'line'), false);
  assert.equal(render(root), 'XX');
});

test('include execution uses effective schema fields and preserves application accessors', () => {
  for (const inherited of [false, true]) {
    const schema = {
      name: 'capture',
      attrs: [{name: 'label', val: 'ok'}],
      column: 8,
    };
    const invocation = Object.create(inherited ? schema : null);
    if (!inherited)
      for (const [key, value] of Object.entries(schema))
        Object.defineProperty(invocation, key, {value});
    invocation.type = 'IncludeFilter';
    Object.defineProperty(invocation, 'annotation', {
      enumerable: true,
      get() {
        assert.fail('read include-filter metadata');
      },
    });
    const raw = {
      type: 'RawInclude',
      filename: 'entry.pg',
      line: 3,
      column: 1,
      filters: [invocation],
      file: {
        type: 'FileReference',
        path: 'data',
        fullPath: 'data',
        str: 'body',
      },
    };
    const output = applyFilters(raw, {
      capture: {
        type: 'html',
        filter(input, attrs, context) {
          assert.equal(attrs.label, 'ok');
          assert.equal(attrs.filename, 'data');
          assert.deepEqual(context.invocation, {
            filename: 'entry.pg',
            line: 3,
            column: 8,
            source: '',
          });
          return input;
        },
      },
    });
    assert.equal(output.val, 'body');
  }
});

test('a failed pass restores loader lazy views and authentic source entries', () => {
  const load = require('pugneum-loader');
  const lex = require('pugneum-lexer');
  const parse = require('pugneum-parser');
  const source = 'include:text data.txt\n:again';
  const options = {
    source,
    filename: '/virtual/entry.pg',
    sources: {},
    lex,
    parse,
    resolve: () => '/virtual/data.txt',
    read: () => 'alpha',
  };
  const input = load(parseSource(source, options), options);
  const file = input.nodes[0].file;
  const before = Object.getOwnPropertyDescriptor(file, 'str');
  assert.equal(typeof before.get, 'function');
  assert.throws(
    () =>
      applyFilters(
        input,
        {
          again: {
            type: 'text',
            filter() {
              throw Error('retry');
            },
          },
        },
        options,
      ),
    {code: 'PUGNEUM:FILTER_ERROR'},
  );
  assert.deepEqual(Object.getOwnPropertyDescriptor(file, 'str'), before);
  assert.ok(!Object.hasOwn(options.sources, '/virtual/data.txt'));
  file.raw[0] = 66;
  const retried = applyFilters(
    input,
    {again: {type: 'text', filter: () => ''}},
    options,
  );
  assert.equal(retried.nodes[0].val, 'Blpha');
  assert.equal(options.sources['/virtual/data.txt'], 'alpha');
});

test('a committed nested lazy read retains its source after outer rollback', () => {
  const lex = require('pugneum-lexer'),
    parse = require('pugneum-parser'),
    load = require('pugneum-loader');
  for (const innerSucceeds of [false, true]) {
    const options = {
      lex,
      parse,
      sources: {},
      resolve: (name) => name,
      read: () => 'DOC',
    };
    const loaded = load(
      parse(lex('include:text document.txt\n:trigger')),
      options,
    );
    const outer = link.assemble(loaded),
      inner = link.assemble(loaded);
    const fail = () => {
      throw Error('stop');
    };
    assert.throws(
      () =>
        applyFilters(
          outer,
          {
            trigger: {
              type: 'text',
              filter() {
                const run = () =>
                  applyFilters(
                    inner,
                    {
                      trigger: {
                        type: 'text',
                        filter: innerSucceeds ? () => 'inside' : fail,
                      },
                    },
                    options,
                  );
                if (innerSucceeds) run();
                else assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR'});
                assert.equal(options.sources['document.txt'], 'DOC');
                fail();
              },
            },
          },
          options,
        ),
      {code: 'PUGNEUM:FILTER_ERROR'},
    );
    assert.equal(
      options.sources['document.txt'],
      innerSucceeds ? 'DOC' : undefined,
    );
    assert.equal(outer.nodes[0].type, 'RawInclude');
    assert.equal(inner.nodes[0].type, innerSucceeds ? 'Text' : 'RawInclude');
  }
});

test('retry restores bytes exposed to binary include filters in place', () => {
  const load = require('pugneum-loader');
  const source = 'include:bytes data.bin\n:again';
  const options = {
    lex: require('pugneum-lexer'),
    parse: require('pugneum-parser'),
    filename: '/virtual/main.pg',
    resolve: () => '/virtual/data.bin',
    read: () => Buffer.from('AB'),
  };
  const ast = load(parseSource(source, options), options);
  const raw = ast.nodes[0].file.raw;
  const bytes = {
    type: 'text',
    binary: true,
    filter(input) {
      assert.equal(input, raw);
      return input.reverse().toString();
    },
  };
  assert.throws(
    () =>
      applyFilters(ast, {
        bytes,
        again: {
          type: 'text',
          filter: () => {
            throw Error('retry');
          },
        },
      }),
    {code: 'PUGNEUM:FILTER_ERROR'},
  );
  assert.equal(raw.toString(), 'AB');
  let calls = 0;
  assert.throws(
    () =>
      applyFilters(
        ast,
        {
          bytes: {
            ...bytes,
            filter: () => {
              calls++;
              return '';
            },
          },
        },
        {compilationLimits: {sourceBytes: 1}},
      ),
    {
      code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      resource: 'sourceBytes',
    },
  );
  assert.equal(calls, 0);
  const output = applyFilters(ast, {
    bytes,
    again: {type: 'text', filter: () => ''},
  });
  assert.equal(output.nodes[0].val, 'BA');
  assert.equal(raw.toString(), 'BA');
});

test('transferred binary inputs retain the failure, other rewrites and retry bytes', () => {
  const load = require('pugneum-loader');
  const source =
    ':generated\ninclude:text note.txt\ninclude:bytes data.bin\n:later';
  for (const transfer of [
    (buffer) => structuredClone(buffer, {transfer: [buffer]}),
    (buffer) => buffer.transfer(),
  ])
    for (const failInFilter of [false, true]) {
      const options = {
        lex: require('pugneum-lexer'),
        parse: require('pugneum-parser'),
        filename: '/virtual/main.pg',
        source,
        sources: {},
        resolve: (name) => '/virtual/' + name,
        read: (name) =>
          name === '/virtual/data.bin' ? Buffer.from('ABC') : 'before',
      };
      const ast = load(parseSource(source, options), options);
      const [first, note, include, last] = ast.nodes;
      const file = include.file,
        original = file.raw;
      const lazy = Object.getOwnPropertyDescriptor(note.file, 'str');
      const sourceKeys = Reflect.ownKeys(options.sources);
      const failure = Error('decode failed');
      const generated = {type: 'pugneum', filter: () => 'p generated'};
      const bytes = {
        type: 'text',
        binary: true,
        filter(input) {
          assert.equal(input, original);
          input[0] = 68;
          assert.equal(Buffer.from(transfer(input.buffer)).toString(), 'DBC');
          if (failInFilter) throw failure;
          return 'transferred';
        },
      };
      assert.throws(
        () =>
          applyFilters(
            ast,
            {
              generated,
              bytes,
              later: {
                type: 'text',
                filter() {
                  throw failure;
                },
              },
            },
            options,
          ),
        (err) => {
          assert.equal(err.code, 'PUGNEUM:FILTER_ERROR');
          assert.equal(err.cause, failure);
          assert.equal(err.line, failInFilter ? 3 : 4);
          return true;
        },
      );
      assert.deepEqual(
        ast.nodes.map((node) => node.type),
        ['Filter', 'RawInclude', 'RawInclude', 'Filter'],
      );
      assert.deepEqual(ast.nodes, [first, note, include, last]);
      assert.equal(include.file, file);
      assert.equal(original.length, 0);
      assert.equal(file.raw.toString(), 'ABC');
      assert.deepEqual(Object.getOwnPropertyDescriptor(note.file, 'str'), lazy);
      assert.deepEqual(Reflect.ownKeys(options.sources), sourceKeys);
      applyFilters(
        ast,
        {
          generated,
          bytes: {
            ...bytes,
            filter(input) {
              assert.equal(input, file.raw);
              return Buffer.from(transfer(input.buffer)).toString();
            },
          },
          later: {type: 'text', filter: () => ''},
        },
        options,
      );
      assert.equal(include.val, 'ABC');
    }
});

test('an early transfer restores later writable file views before retry', () => {
  const ast = parseSource(
    'include:bytes one.bin\ninclude:bytes two.bin\ninclude:bytes three.bin',
  );
  const files = ast.nodes.map((node) => node.file);
  const backing = Buffer.allocUnsafeSlow(10);
  backing.write('ABCDEFGHIJ');
  files[0].raw = backing.subarray(0, 3);
  files[1].raw = backing.subarray(2, 5);
  Object.setPrototypeOf(files[2], {raw: backing.subarray(8, 10)});
  const run = (callback) =>
    applyFilters(ast, {bytes: {type: 'text', binary: true, filter: callback}});
  const failure = Error('early');
  assert.throws(
    () =>
      run((input) => {
        input.buffer.transfer();
        throw failure;
      }),
    (e) => e.cause === failure,
  );
  assert.deepEqual(
    files.map((f) => f.raw.toString()),
    ['ABC', 'CDE', 'IJ'],
  );
  assert.equal(files[0].raw.buffer, files[1].raw.buffer);
  const result = run((input) => input.toString());
  assert.deepEqual(
    result.nodes.map((n) => n.val),
    ['ABC', 'CDE', 'IJ'],
  );
});

test('rollback recovers overlapping transferred byte ranges and skips fixed raw properties', () => {
  for (const fixed of [false, true]) {
    const ast = parseSource('include:first one.bin\ninclude:second two.bin');
    const [one, two] = ast.nodes.map((node) => node.file);
    const shared = Buffer.allocUnsafeSlow(5);
    shared.write('ABCDE');
    one.raw = shared.subarray(0, 3);
    Object.defineProperty(two, 'raw', {
      value: shared.subarray(2),
      writable: !fixed,
      configurable: !fixed,
    });
    const second = two.raw;
    const fail = Error('transferred');
    const binary = {type: 'text', binary: true};
    assert.throws(
      () =>
        applyFilters(ast, {
          first: {
            ...binary,
            filter(input) {
              input[2] = 88;
              return 'first';
            },
          },
          second: {
            ...binary,
            filter(input) {
              assert.equal(input.toString(), 'XDE');
              input.buffer.transfer();
              throw fail;
            },
          },
        }),
      (err) => err.code === 'PUGNEUM:FILTER_ERROR' && err.cause === fail,
    );
    assert.deepEqual(
      ast.nodes.map((node) => node.type),
      ['RawInclude', 'RawInclude'],
    );
    assert.equal(one.raw.toString(), 'ABC');
    if (fixed) {
      assert.equal(two.raw, second);
      assert.equal(two.raw.length, 0);
    } else {
      assert.equal(two.raw.toString(), 'CDE');
      assert.equal(one.raw.buffer, two.raw.buffer);
      one.raw[2] = 90;
      assert.equal(two.raw[0], 90);
    }
  }
});

test('assembled sealed file references and decorated lazy reads preserve ownership', () => {
  const lex = require('pugneum-lexer'),
    parse = require('pugneum-parser'),
    load = require('pugneum-loader');
  for (const mode of ['seal', 'freeze', 'inherit']) {
    const source = 'include:text data.txt\n:again';
    const options = {
      lex,
      parse,
      sources: {},
      resolve: (name) => name,
      read: () => 'alpha',
    };
    const loaded = load(parseSource(source), options);
    const original = loaded.nodes[0].file;
    let tree = loaded;
    if (mode === 'inherit') tree.nodes[0].file = Object.create(original);
    else {
      Object[mode](original);
      tree = link.assemble(loaded, options);
    }
    const file = tree.nodes[0].file;
    const before = Object.getOwnPropertyDescriptor(file, 'str');
    assert.throws(
      () =>
        applyFilters(
          tree,
          {
            again: {
              type: 'text',
              filter() {
                throw Error('retry');
              },
            },
          },
          options,
        ),
      {code: 'PUGNEUM:FILTER_ERROR'},
    );
    assert.deepEqual(Object.getOwnPropertyDescriptor(file, 'str'), before);
    assert.equal(Object.hasOwn(options.sources, 'data.txt'), false);
    file.raw[0] = 66;
    const output = applyFilters(
      tree,
      {again: {type: 'text', filter: () => ''}},
      options,
    );
    assert.equal(output.nodes[0].val, 'Blpha');
    assert.equal(options.sources['data.txt'], 'alpha');
    assert.ok(Object.getOwnPropertyDescriptor(original, 'str').get);
  }
});

test('immutable syntax owns inherited and accessor-backed structural edges', () => {
  const options = {filename: 'entry.pg', source: ':emit', warnings: []};
  const text = Object.freeze({type: 'Text', val: 'kept'});
  const members = [];
  Object.defineProperty(members, 0, {get: () => text, enumerable: true});
  const block = Object.create(Object.freeze({nodes: members}));
  block.type = 'Block';
  const meta = {text, members};
  Object.defineProperty(meta, 'definitions', {
    get() {
      assert.fail('application accessor was evaluated');
    },
  });
  Object.defineProperty(block, 'application', {value: meta});
  const result = applyFilters(
    parseSource(options.source, options),
    {
      emit: {type: 'syntax', filter: () => [block]},
    },
    options,
  ).nodes[0].nodes[0];
  assert.equal(result.nodes[0].filename, 'entry.pg');
  assert.notEqual(result.nodes[0], text);
  assert.equal(result.application.text, result.nodes[0]);
  assert.equal(result.application.members, result.nodes);
  assert.equal(result.nodes[0].val, 'kept');
  assert.equal(Object.hasOwn(text, 'filename'), false);
  assert.ok(
    Object.getOwnPropertyDescriptor(result.application, 'definitions').get,
  );
  let reads = 0;
  const provided = {
    type: 'Block',
    get nodes() {
      return [{type: 'Text', val: String(++reads)}];
    },
  };
  const generated = applyFilters(
    parseSource(options.source, options),
    {
      emit: {type: 'syntax', filter: () => [provided]},
    },
    options,
  );
  assert.equal(render(generated), '1');
  assert.equal(reads, 1);
});

test('syntax preflight rejects a generated object shared by node and attribute roles', () => {
  for (const reversed of [false, true]) {
    const shared = Object.freeze({type: 'Text', name: 'title', val: 'plain'});
    const tag = {
      type: 'Tag',
      name: 'p',
      attrs: [shared],
      block: {type: 'Block', nodes: []},
    };
    const output = reversed ? [tag, shared] : [shared, tag];
    const root = {type: 'Block', nodes: output};
    const walk = require('pugneum-walker');
    walk.validate(root);
    assert.throws(() => walk.validate(root, {allowAliases: false}), {
      code: 'INVALID_AST',
      kind: 'alias',
    });
    assert.throws(
      () =>
        applyFilters(parseSource(':emit'), {
          emit: {type: 'syntax', filter: () => output},
        }),
      {code: 'PUGNEUM:INVALID_FILTER_OUTPUT', message: /shared by/},
    );
    assert.equal(Object.hasOwn(shared, 'line'), false);
  }
});

test('identity chains preserve body origins while transformed inputs get their own source', () => {
  for (const innerType of ['html', 'text']) {
    for (const chain of ['', ':inner', ':inner:inner']) {
      let received;
      const source = 'main\n  :outer' + chain + '\n    first\n    second';
      const options = {filename: 'body.pg', source};
      applyFilters(
        parseSource(source, options),
        {
          inner: {type: innerType, filter: (input) => input},
          outer: {
            type: 'html',
            filter(input, attrs, context) {
              received = input;
              assert.deepEqual(context.body, {
                filename: 'body.pg',
                source,
                line: 3,
                column: 5,
              });
              assert.ok(Object.isFrozen(context.body));
              return input;
            },
          },
        },
        options,
      );
      assert.equal(received, 'first\nsecond');
    }
  }
  for (const type of ['html', 'text', 'pugneum', 'syntax']) {
    const source = ':outer:inner\n  authored';
    const options = {filename: 'body.pg', source};
    const result =
      type === 'pugneum'
        ? 'p changed'
        : type === 'syntax'
        ? [{type: 'Text', val: '<changed>&'}]
        : '<changed>&';
    applyFilters(
      parseSource(source, options),
      {
        inner: {type, filter: () => result},
        outer: {
          type: 'html',
          filter(input, attrs, context) {
            assert.equal(context.body.source, input);
            assert.ok(
              context.body.filename.startsWith(
                '<filter outer input from body.pg:1:1>',
              ),
            );
            assert.equal(context.body.line, 1);
            assert.equal(context.body.column, 1);
            assert.notEqual(context.body.source, source);
            return input;
          },
        },
      },
      options,
    );
  }
});

test('scalar bodies retain accurate origins across separate filter passes', () => {
  const source = ':inner\n  A & B';
  const sources = {'inner.pg': source, 'outer.pg': ':outer'};
  for (const from of ['text', 'html'])
    for (const to of ['text', 'html'])
      for (const mode of ['identity', 'changed', 'edited', 'mixed']) {
        const body = applyFilters(
          parseSource(source, {filename: 'inner.pg'}),
          {
            inner: {
              type: from,
              filter: (input) => (mode === 'changed' ? '<new>' : input),
            },
          },
          {sources},
        );
        if (mode === 'edited') body.nodes[0].val = 'edited';
        if (mode === 'mixed') body.nodes.push({type: 'Text', val: '!'});
        const tree = parseSource(':outer', {filename: 'outer.pg'});
        tree.nodes[0].block = body;
        let seen;
        applyFilters(
          tree,
          {
            outer: {
              type: to,
              filter(input, attrs, context) {
                seen = {input, body: context.body};
                return input;
              },
            },
          },
          {sources},
        );
        const {input, body: origin} = seen;
        assert.ok(Object.isFrozen(origin));
        if (mode === 'identity' && input === 'A & B') {
          assert.deepEqual(origin, {
            filename: 'inner.pg',
            source,
            line: 2,
            column: 3,
          });
        } else {
          assert.deepEqual(origin, {
            filename: '<filter outer input from outer.pg:1:1>',
            source: input,
            line: 1,
            column: 1,
          });
        }
      }
});

test('reused anonymous bodies retain their own source in a named document', () => {
  const source = ':text\n  caption Original';
  const tree = parseSource(':table', {filename: 'holder.pg'});
  tree.nodes[0].block = applyFilters(parseSource(source), {}, {source});
  assert.throws(
    () => applyFilters(tree, {}, {filename: 'holder.pg', source: ':table'}),
    {code: 'PUGNEUM:TABLE_WITHOUT_ROWS', source, line: 2, column: 3},
  );
});

test('syntax results retain unchanged identity inputs across ownership copies', () => {
  const filename = 'input.pg';
  const source = ':text\n  caption Original';
  const sources = {[filename]: source + '\n// Refreshed'};
  for (const frozen of [false, true])
    for (const mode of ['identity', 'edited', 'generated']) {
      const tree = parseSource(':table', {filename: 'holder.pg'});
      const block =
        mode === 'generated'
          ? parseSource('p caption Original', {filename}).nodes[0].block
          : applyFilters(
              parseSource(source, {filename}),
              {},
              {
                filename,
                source,
              },
            );
      if (mode === 'edited') block.nodes[0].val = 'caption Edited';
      tree.nodes[0].block = block;
      if (frozen) Object.freeze(tree.nodes[0]);
      const bring = {type: 'syntax', filter: () => [tree]};
      const frame =
        mode === 'identity'
          ? {filename, source: sources[filename], line: 2, column: 3}
          : {
              filename: '<filter table input from holder.pg:1:1>',
              source: mode === 'edited' ? 'caption Edited' : 'caption Original',
              line: 1,
              column: 1,
            };
      assert.throws(
        () => applyFilters(parseSource(':bring'), {bring}, {sources}),
        {code: 'PUGNEUM:TABLE_WITHOUT_ROWS', ...frame},
      );
    }
});

test('reused identity bodies resolve the current source and retain a fallback', () => {
  const filename = 'inner.pg';
  const source = ':inner\n  value';
  for (const type of ['text', 'html']) {
    for (const previous of [source, undefined]) {
      for (const override of [undefined, '', 'new source']) {
        const tree = parseSource(':outer', {filename: 'holder.pg'});
        tree.nodes[0].block = applyFilters(
          parseSource(source, {filename}),
          {inner: {type, filter: (input) => input}},
          {filename, source: previous},
        );
        let reads = 0;
        const sources = {};
        if (override !== undefined)
          Object.defineProperty(sources, filename, {
            get() {
              assert.equal(this, sources);
              reads++;
              return override;
            },
          });
        let body;
        applyFilters(
          tree,
          {
            outer: {
              type,
              filter(input, attrs, context) {
                body = context.body;
                return input;
              },
            },
          },
          {sources},
        );
        assert.equal(reads, override === undefined ? 0 : 1);
        assert.ok(Object.isFrozen(body));
        assert.deepEqual(body, {
          filename,
          line: 2,
          column: 3,
          source: override ?? previous ?? '',
        });
      }
    }
  }
});

test('early serialization explains dependence on an enclosing mixin', () => {
  for (const type of ['pugneum', 'syntax']) {
    for (const generated of [
      'p #{value}',
      'p(title="#{value}") attr',
      'block',
      'given slot\n  p given',
      'mixin local(arg)\n  p #{arg}\n+local(#{value})',
    ]) {
      const filters = {
        generated: {
          type,
          filter: () =>
            type === 'pugneum'
              ? generated
              : parseSource(generated, {mixinContext: ['def']}).nodes,
        },
        outer: {
          type: 'html',
          filter() {
            assert.fail('dependent body must fail before outer callback');
          },
        },
      };
      const source =
        'mixin container(value)\n  :generated\n+container("bound")' +
        (generated === 'block'
          ? '\n  p supplied'
          : generated.startsWith('given')
          ? '\n  block slot\n    p supplied'
          : '');
      const options = {filename: 'mixin-filter.pg', source, warnings: []};
      const direct = applyFilters(
        parseSource(source, options),
        filters,
        options,
      );
      const expected =
        generated === 'block'
          ? '<p>supplied</p>'
          : generated.startsWith('given')
          ? '<p>given</p>'
          : generated.startsWith('p(')
          ? '<p title="bound">attr</p>'
          : '<p>bound</p>';
      assert.equal(render(link.resolve(direct, options), options), expected);
      const chained = source.replace(':generated', ':outer:generated');
      assert.throws(
        () =>
          applyFilters(
            parseSource(chained, {...options, source: chained}),
            filters,
            {...options, source: chained},
          ),
        (err) => {
          assert.equal(err.code, 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT');
          assert.ok(err.msg.includes('enclosing mixin'));
          assert.ok(err.filename);
          assert.ok(err.line >= 1);
          assert.ok(err.column >= 1);
          return true;
        },
      );
    }
  }
  const generated =
    'mixin local(value)\n  p(title="#{value}") #{value}\n+local("owned")';
  const ast = applyFilters(parseSource(':outer:generated'), {
    generated: {type: 'pugneum', filter: () => generated},
    outer: {type: 'html', filter: (input) => input},
  });
  assert.equal(render(ast), '<p title="owned">owned</p>');
});

test('self-contained and escaped mixin call arguments can cross string boundaries', () => {
  for (const [generated, expected] of [
    ['mixin local(arg)\n  p #{arg}\n+local(#{value})', '<p>#{value}</p>'],
    [
      'mixin local(arg)\n  p #{arg}\nmixin wrapper(value)\n  +local(#{value})\n+wrapper(owned)',
      '<p>owned</p>',
    ],
    ['mixin local(arg)\n  p #{arg}\n+local(\\#{value})', '<p>\\#{value}</p>'],
  ]) {
    const ast = applyFilters(parseSource(':outer:generated'), {
      generated: {type: 'pugneum', filter: () => generated},
      outer: {type: 'html', filter: (input) => input},
    });
    assert.equal(render(ast), expected);
  }
});

test('early mixin serialization preserves escaped argument evaluation context', () => {
  for (const slashes of [1, 3, 5]) {
    const generated =
      'mixin local(arg)\n  p #{arg}\n+local(' +
      '\\'.repeat(slashes) +
      '#{value})';
    const filters = {
      generated: {type: 'pugneum', filter: () => generated},
      outer: {type: 'html', filter: (input) => input},
    };
    for (const wrapped of [false, true]) {
      const compile = (body) => {
        const source = wrapped
          ? 'mixin wrapper(value)\n  ' + body + '\n+wrapper(bound)'
          : body;
        const options = {source, warnings: []};
        return render(
          link.resolve(
            applyFilters(parseSource(source, options), filters, options),
            options,
          ),
          options,
        );
      };
      const direct = compile(':generated');
      assert.equal(compile(':outer:generated'), direct);
      assert.equal(
        direct,
        '<p>' +
          '\\'.repeat(wrapped ? (slashes - 1) / 2 : slashes) +
          '#{value}</p>',
      );
    }
  }
});

test('early serialization checks the authored parity of quoted mixin arguments', () => {
  const source = 'mixin outer(v)\n  :identity:gen\n+outer(Value)';
  for (const type of ['pugneum', 'syntax']) {
    for (const count of [1, 2, 3, 4]) {
      const generated =
        'mixin local(v)\n  p #{v}\n+local("' + '\\'.repeat(count) + '#{v}")';
      const run = () =>
        render(
          link.resolve(
            applyFilters(parseSource(source), {
              identity: {type: 'html', filter: (value) => value},
              gen: {
                type,
                filter: () =>
                  type === 'syntax' ? parseSource(generated).nodes : generated,
              },
            }),
          ),
        );
      if (count % 2)
        assert.equal(
          run(),
          '<p>' + '\\'.repeat(Math.floor(count / 2)) + '#{v}</p>',
        );
      else assert.throws(run, {code: 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT'});
    }
  }
});

test('syntax parameter ownership fails at its producer before later callbacks', () => {
  for (const existing of [false, true]) {
    const shared = {name: 'value'};
    const mixin = (name) => ({
      type: 'Mixin',
      name,
      call: false,
      args: [shared],
      block: {type: 'Block', nodes: []},
    });
    const source = (existing ? '' : ':first\n') + ':produce\n:later';
    const options = {filename: 'owner.pg', source};
    const ast = parseSource(source, options);
    if (existing) ast.nodes.unshift(mixin('a'));
    const original = structuredClone(ast);
    assert.throws(
      () =>
        applyFilters(
          ast,
          {
            first: {type: 'syntax', filter: () => [mixin('a')]},
            produce: {type: 'syntax', filter: () => [mixin('b')]},
            later: {
              type: 'text',
              filter() {
                assert.fail('later callback ran');
              },
            },
          },
          options,
        ),
      (err) => {
        assert.equal(err.code, 'PUGNEUM:INVALID_FILTER_OUTPUT');
        assert.equal(err.filename, 'owner.pg');
        assert.equal(err.line, existing ? 1 : 2);
        return true;
      },
    );
    assert.deepEqual(ast, original);
  }
});

test('generated source registries survive standalone stages with optional or frozen maps', () => {
  for (const mapKind of ['absent', 'mutable', 'frozen']) {
    for (const frozen of [false, true]) {
      for (const mode of ['link-error', 'render-error', 'warning']) {
        const source = ':generated\n  caller-only text';
        const generated =
          mode === 'link-error'
            ? 'p first\np @[missing]'
            : mode === 'render-error'
            ? 'p first\nimg child'
            : 'mixin unused\n  p hidden\np visible';
        const options = {filename: 'entry.pg', source, warnings: []};
        if (mapKind !== 'absent') options.sources = {'entry.pg': source};
        if (mapKind === 'frozen') Object.freeze(options.sources);
        if (frozen) Object.freeze(options);
        const ast = applyFilters(
          parseSource(source, options),
          {generated: {type: 'pugneum', filter: () => generated}},
          options,
        );
        const registry = applyFilters.sources(ast);
        const generatedName = ast.nodes[0].filename;
        assert.equal(registry[generatedName], generated);
        assert.equal(Object.keys(ast).includes('sources'), false);
        if (mode === 'warning') {
          assert.equal(
            render(link.resolve(ast, options), options),
            '<p>visible</p>',
          );
          const warnings = options.warnings.filter(
            (item) => item.code === 'PUGNEUM:UNUSED_MIXIN',
          );
          assert.equal(warnings.length, 1);
          assert.equal(warnings[0].source, generated);
        } else {
          assert.throws(
            () =>
              mode === 'link-error'
                ? link.resolve(ast, options)
                : render(ast, options),
            (err) => {
              assert.equal(err.filename, generatedName);
              assert.equal(err.line, 2);
              assert.equal(err.source, generated);
              assert.ok(
                err.message.includes(
                  mode === 'link-error' ? 'p @[missing]' : 'img child',
                ),
              );
              return true;
            },
          );
        }
      }
    }
  }
});

test('generated source and origin entries own their keys over inherited descriptors', () => {
  const filename = 'entry.pg';
  const key = '<filter emit output #1 from entry.pg:1:1>';
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  const generated = 'p @[missing]';
  const filters = {emit: {type: 'pugneum', filter: () => generated}};
  for (const descriptor of [
    {value: 'inherited', writable: false},
    {
      get() {
        assert.fail('inherited filename getter was invoked');
      },
      set() {
        assert.fail('inherited filename setter was invoked');
      },
    },
  ]) {
    const inherited = Object.defineProperty({}, key, descriptor);
    const origins = Object.create(inherited);
    const sources = Object.assign(Object.create(inherited), {
      [originKey]: origins,
    });
    const options = {filename, sources};
    const ast = applyFilters(parseSource(':emit', options), filters, options);
    assert.equal(ast.nodes[0].filename, key);
    assert.equal(
      Object.getOwnPropertyDescriptor(sources, key).value,
      generated,
    );
    assert.equal(Object.getOwnPropertyDescriptor(origins, key).value, filename);
    assert.throws(() => link.resolve(ast), {
      code: 'PUGNEUM:UNDEFINED_REFERENCE',
      filename: key,
      source: generated,
    });
  }
});

test('a child registry owns its origin table through failure and retry', () => {
  const parent = {};
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  const filters = {
    emit: {type: 'pugneum', filter: () => 'p Generated'},
    broken: null,
  };
  const apply = (source, filename, sources) => {
    const options = {filename, sources};
    return applyFilters(parseSource(source, options), filters, options);
  };
  const parentKey = apply(':emit', 'parent.pg', parent).nodes[0].filename;
  const child = Object.create(parent);
  assert.throws(() => apply(':emit\n:broken', 'child.pg', child), {
    code: 'PUGNEUM:INVALID_FILTER_DESCRIPTOR',
  });
  assert.deepEqual(Reflect.ownKeys(child), []);
  assert.deepEqual(Object.keys(parent[originKey]), [parentKey]);
  const childKey = apply(':emit', 'child.pg', child).nodes[0].filename;
  assert.ok(Object.hasOwn(child, originKey));
  assert.deepEqual({...child[originKey]}, {[childKey]: 'child.pg'});
  assert.deepEqual({...parent[originKey]}, {[parentKey]: 'parent.pg'});
});

test('generated source carrier is restored on failed repeated filtering', () => {
  const source = ':generated';
  const options = Object.freeze({
    filename: 'entry.pg',
    source,
    sources: Object.freeze({}),
    warnings: [],
  });
  const ast = applyFilters(
    parseSource(source, options),
    {generated: {type: 'pugneum', filter: () => 'p kept'}},
    options,
  );
  const registry = applyFilters.sources(ast);
  const keys = Reflect.ownKeys(registry);
  ast.nodes.push(...parseSource(':good\n:bad', options).nodes);
  const before = require('pugneum-walker')(ast, () => {}, {clone: true});
  assert.throws(
    () =>
      applyFilters(
        ast,
        {good: {type: 'pugneum', filter: () => 'p discarded'}, bad: null},
        options,
      ),
    {code: 'PUGNEUM:INVALID_FILTER_DESCRIPTOR'},
  );
  assert.equal(applyFilters.sources(ast), registry);
  assert.deepEqual(Reflect.ownKeys(registry), keys);
  assert.deepEqual(ast, before);
});

test("repeated filtering reuses a frozen root's retained mutable registry", () => {
  const filename = 'entry.pg';
  const sources = {};
  const generated = {type: 'pugneum', filter: () => 'p output'};
  const ast = applyFilters(
    parseSource(':generated', {filename}),
    {generated},
    {filename, sources},
  );
  Object.freeze(ast);
  for (const options of [{filename, sources}, {filename}]) {
    ast.nodes.push(...parseSource(':generated', options).nodes);
    assert.equal(applyFilters(ast, {generated}, options), ast);
    assert.equal(applyFilters.sources(ast), sources);
    assert.equal(sources[ast.nodes.at(-1).filename], 'p output');
  }
  assert.equal(new Set(ast.nodes.map((node) => node.filename)).size, 3);
});

test('a failed outer pass preserves independently committed source origins', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const prior of [undefined, Object.freeze({'kept.pg': 'authored.pg'})]) {
    const sources = {};
    if (prior)
      Object.defineProperty(sources, origins, {
        value: prior,
        configurable: true,
      });
    const outer = parseSource(':generated\n:sub', {filename: 'outer.pg'});
    let inner;
    const innerSource = 'mixin idle\n  p hidden\np inner';
    const generated = {type: 'pugneum', filter: () => 'p discarded'};
    assert.throws(
      () =>
        applyFilters(
          outer,
          {
            generated,
            sub: {
              type: 'text',
              filter() {
                const options = {filename: 'inner.pg', sources};
                inner = applyFilters(
                  parseSource(':generated', options),
                  {
                    generated: {type: 'pugneum', filter: () => innerSource},
                  },
                  options,
                );
                throw Error('outer failed');
              },
            },
          },
          {filename: 'outer.pg', sources},
        ),
      {code: 'PUGNEUM:FILTER_ERROR'},
    );
    const identity = inner.nodes[0].filename;
    assert.equal(applyFilters.sources(inner), sources);
    assert.deepEqual(Object.keys(sources), [identity]);
    assert.equal(sources[identity], innerSource);
    assert.deepEqual({...sources[origins]}, {...prior, [identity]: 'inner.pg'});
    const warnings = [];
    assert.equal(
      render(link.resolve(inner, {filename: 'inner.pg', warnings})),
      '<p>inner</p>',
    );
    assert.deepEqual(
      warnings.map((warning) => warning.code),
      ['PUGNEUM:UNUSED_MIXIN'],
    );

    const fresh = {};
    if (prior)
      Object.defineProperty(fresh, origins, {value: prior, configurable: true});
    assert.throws(
      () =>
        applyFilters(
          outer,
          {generated, sub: null},
          {filename: 'outer.pg', sources: fresh},
        ),
      {code: 'PUGNEUM:INVALID_FILTER_DESCRIPTOR'},
    );
    assert.equal(fresh[origins], prior);
    assert.equal(Object.hasOwn(fresh, origins), !!prior);
  }
});

test('a generated parse failure leaves retry warning filenames unchanged', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const sources = {};
  const doc = parseSource(':a\n:b', {filename: 'host.pg'});
  const first = '<filter a output #1 from host.pg:1:1>';
  const second = '<filter b output #2 from host.pg:2:1>';
  let output = 'p *(oops';
  const filters = {
    a: {type: 'pugneum', filter: () => 'img(src=a)'},
    b: {
      type: 'pugneum',
      filter() {
        Object.preventExtensions(sources[origins]);
        return output;
      },
    },
  };
  const run = () => applyFilters(doc, filters, {sources});
  assert.throws(run, {
    code: 'PUGNEUM:NO_END_BRACKET',
    filename: second,
    source: output,
  });
  const remaining = Reflect.ownKeys(sources);
  output = 'img(src=b)';
  run();
  const warnings = [];
  link.resolve(doc, {warnings});
  assert.deepEqual(
    warnings.map(({code, filename, source}) => [code, filename, source]),
    [
      ['PUGNEUM:IMG_WITHOUT_ALT', first, 'img(src=a)'],
      ['PUGNEUM:IMG_WITHOUT_ALT', second, output],
    ],
  );
  assert.deepEqual(remaining, []);
});

test('failed publication restores a replaced origin table and its aliases', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const sources = {};
  const options = {filename: 'host.pg', sources};
  const generate = {type: 'pugneum', filter: () => 'p Generated'};
  applyFilters(parseSource(':generate', options), {generate}, options);
  const table = sources[origins];
  const prior = Object.getOwnPropertyDescriptors(sources);
  const priorOrigins = Object.getOwnPropertyDescriptors(table);
  const doc = parseSource(':a\n:b', options);
  const [a] = doc.nodes;
  Object.defineProperty(a, 'pinned', {value: table});
  const before = Object.getOwnPropertyDescriptors(a);
  const filters = {
    a: generate,
    b: {
      type: 'pugneum',
      filter() {
        Object.preventExtensions(table);
        return 'p More';
      },
    },
  };
  const run = () => applyFilters(doc, filters, options);
  assert.throws(run, {
    code: 'PUGNEUM:INVALID_AST',
    message: /Cannot remap a retained source reference in place/,
  });
  assert.equal(applyFilters.sources(doc), undefined);
  assert.deepEqual(Object.getOwnPropertyDescriptors(a), before);
  assert.equal(sources[origins], table);
  assert.deepEqual(Object.getOwnPropertyDescriptors(sources), prior);
  assert.deepEqual(Object.getOwnPropertyDescriptors(table), priorOrigins);
  doc.nodes[0] = parseSource(':a', options).nodes[0];
  run();
  assert.equal(doc.nodes[0].filename, '<filter a output #1 from host.pg:1:1>');
});

for (const copy of ['the outer pass', 'the inner pass', 'both passes']) {
  test(`outer rollback removes pending origins copied by ${copy}`, () => {
    const origins = Symbol.for('pugneum.generatedSourceOrigins');
    const sources = {};
    const outer = parseSource(':a\n:b\n:fail', {filename: 'outer.pg'});
    const inner = parseSource(':keep', {filename: 'inner.pg'});
    const keep = {type: 'pugneum', filter: () => 'p Kept'};
    const failure = Error('outer failed');
    let first, second;
    const filters = {
      a: {type: 'pugneum', filter: () => 'p First'},
      b: {
        type: 'pugneum',
        filter() {
          first = sources[origins];
          if (copy !== 'the inner pass') Object.preventExtensions(first);
          return 'p Second';
        },
      },
      fail: {
        type: 'text',
        filter() {
          second = sources[origins];
          if (copy !== 'the outer pass') Object.preventExtensions(second);
          applyFilters(inner, {keep}, {sources});
          throw failure;
        },
      },
    };
    const run = () => applyFilters(outer, filters, {sources});
    assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR', cause: failure});
    const key = inner.nodes[0].filename;
    assert.equal(applyFilters.sources(inner), sources);
    assert.deepEqual({...sources}, {[key]: 'p Kept'});
    assert.deepEqual({...sources[origins]}, {[key]: 'inner.pg'});
    for (const table of [first, second])
      if (table !== sources[origins])
        assert.deepEqual(Reflect.ownKeys(table), []);
    filters.fail.filter = () => '';
    run();
    assert.equal(
      outer.nodes[0].filename,
      '<filter a output #1 from outer.pg:1:1>',
    );
    assert.equal(sources[origins][key], 'inner.pg');
  });
}

test('rollback keeps an inner registration that reuses a deleted filename', () => {
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  for (const copy of [true, false]) {
    const sources = {};
    const options = {filename: 'host.pg', sources};
    const outer = parseSource(':make\n:more\n:fail', options);
    const inner = parseSource(':make', options);
    const make = {type: 'pugneum', filter: () => 'img(src=kept)'};
    const failure = Error('outer failed');
    let first, key;
    const filters = {
      make,
      more: {
        type: 'pugneum',
        filter() {
          first = sources[origins];
          if (copy) Object.preventExtensions(first);
          return 'p More';
        },
      },
      fail: {
        type: 'text',
        filter() {
          key = outer.nodes[0].filename;
          delete sources[key];
          delete sources[origins][key];
          applyFilters(inner, {make}, options);
          throw failure;
        },
      },
    };
    assert.throws(() => applyFilters(outer, filters, options), {
      code: 'PUGNEUM:FILTER_ERROR',
      cause: failure,
    });
    assert.equal(inner.nodes[0].filename, key);
    assert.deepEqual({...sources}, {[key]: 'img(src=kept)'});
    assert.deepEqual({...sources[origins]}, {[key]: 'host.pg'});
    if (copy) assert.deepEqual(Reflect.ownKeys(first), []);
  }
});

test('rollback keeps a physical source written over a copied origin', () => {
  const load = require('pugneum-loader');
  const origins = Symbol.for('pugneum.generatedSourceOrigins');
  const sources = {};
  const doc = parseSource(':a\n:b\n:fail', {filename: 'host.pg'});
  const failure = Error('later callback');
  let filename, copy;
  const filters = {
    a: {type: 'pugneum', filter: () => 'p First'},
    b: {
      type: 'pugneum',
      filter() {
        Object.preventExtensions(sources[origins]);
        return 'p Second';
      },
    },
    fail: {
      type: 'text',
      filter() {
        filename = doc.nodes[0].filename;
        copy = sources[origins];
        const source = 'p Physical';
        load(parseSource(source, {filename}), {
          filename,
          source,
          sources,
          lex: require('pugneum-lexer'),
          parse: require('pugneum-parser'),
          canonicalize: (name) => name,
        });
        throw failure;
      },
    },
  };
  assert.throws(() => applyFilters(doc, filters, {sources}), {
    code: 'PUGNEUM:FILTER_ERROR',
    cause: failure,
  });
  assert.equal(sources[filename], 'p Physical');
  assert.deepEqual(Reflect.ownKeys(copy), []);
  assert.ok(!Object.hasOwn(sources, origins));
});

test('a new source registry requires a publishable root carrier before the callback', () => {
  const options = {filename: 'entry.pg', source: 'p entry\n:generated'};
  const ast = parseSource(options.source, options);
  const carrier = Symbol.for('pugneum.sourceRegistry');
  Object.preventExtensions(ast);
  let calls = 0;
  const generated = {
    type: 'pugneum',
    filter() {
      calls++;
      return 'p output';
    },
  };
  assert.throws(() => applyFilters(ast, {generated}, options), {
    code: 'PUGNEUM:INVALID_AST',
    filename: 'entry.pg',
    line: 2,
    column: 1,
  });
  assert.equal(calls, 0);
  assert.equal(Object.hasOwn(ast, carrier), false);

  const writable = parseSource(options.source, options);
  const oldSources = Object.freeze({'foreign.pg': 'p foreign'});
  Object.defineProperty(writable, carrier, {value: oldSources, writable: true});
  applyFilters(writable, {generated}, options);
  assert.equal(calls, 1);
  assert.notEqual(applyFilters.sources(writable), oldSources);
  assert.equal(applyFilters.sources(writable)['foreign.pg'], 'p foreign');
  assert.equal(
    applyFilters.sources(writable)[writable.nodes[1].filename],
    'p output',
  );
  assert.equal(
    Object.getOwnPropertyDescriptor(writable, carrier).configurable,
    false,
  );
});

test('extending a populated frozen registry owns and retains warning origins', () => {
  const options = {filename: 'entry.pg', source: ':generated', sources: {}};
  const first = applyFilters(
    parseSource(options.source, options),
    {
      generated: {type: 'pugneum', filter: () => 'p first'},
    },
    options,
  );
  const registry = Object.freeze(applyFilters.sources(first));
  const originKey = Symbol.for('pugneum.generatedSourceOrigins');
  const oldOrigins = {...registry[originKey]};
  const second = applyFilters(
    parseSource(options.source, options),
    {
      generated: {
        type: 'pugneum',
        filter: () => 'mixin unused\n  p hidden\np visible',
      },
    },
    {...options, sources: registry},
  );
  const warnings = [];
  assert.equal(
    render(link.resolve(second, {filename: 'entry.pg', warnings})),
    '<p>visible</p>',
  );
  assert.equal(
    warnings.filter((item) => item.code === 'PUGNEUM:UNUSED_MIXIN').length,
    1,
  );
  assert.notEqual(applyFilters.sources(second)[originKey], registry[originKey]);
  assert.deepEqual({...registry[originKey]}, oldOrigins);
});

test('syntax filter diagnostics use only source text belonging to their filename', () => {
  for (const filename of ['library.pg', 'entry.pg', '']) {
    for (const mapped of [undefined, '', 'library text']) {
      const source = 'p ordinary entry\n:generated';
      const options = {filename: 'entry.pg', source, sources: {}};
      if (mapped !== undefined)
        options.sources[filename || 'entry.pg'] = mapped;
      assert.throws(
        () =>
          applyFilters(
            parseSource(source, options),
            {
              generated: {
                type: 'syntax',
                filter: () => [
                  {
                    type: 'Filter',
                    name: 'bad',
                    attrs: [],
                    filename,
                    line: 1,
                    column: 1,
                  },
                ],
              },
              bad: null,
            },
            options,
          ),
        (err) => {
          assert.equal(err.code, 'PUGNEUM:INVALID_FILTER_DESCRIPTOR');
          assert.equal(err.filename, filename || 'entry.pg');
          assert.equal(
            err.source,
            mapped !== undefined
              ? mapped
              : filename === 'library.pg'
              ? ''
              : source,
          );
          return true;
        },
      );
    }
  }
});

test('anonymous filter diagnostics stay distinct from a file named undefined', () => {
  for (const filename of [undefined, 'undefined']) {
    const options = {
      filename,
      source: ':broken',
      sources: {undefined: 'named file source'},
    };
    assert.throws(
      () =>
        applyFilters(
          parseSource(options.source, options),
          {
            broken: {
              type: 'text',
              filter() {
                throw new Error('failure');
              },
            },
          },
          options,
        ),
      (error) => {
        assert.equal(error.code, 'PUGNEUM:FILTER_ERROR');
        assert.equal(error.source, filename ? 'named file source' : ':broken');
        return true;
      },
    );
  }
});

test('explicit downstream sources override retained generated text', () => {
  const options = {filename: 'entry.pg', source: ':generated', warnings: []};
  const ast = applyFilters(
    parseSource(options.source, options),
    {
      generated: {type: 'pugneum', filter: () => 'p @[missing]'},
    },
    options,
  );
  const filename = ast.nodes[0].filename;
  const override = {
    ...options,
    sources: {[filename]: 'p @[different-source-frame]'},
  };
  assert.throws(
    () => link.resolve(ast, override),
    (err) => {
      assert.equal(err.source, override.sources[filename]);
      return true;
    },
  );
});

test('source overlays preserve all own filename entries and accessor receivers', () => {
  for (const mode of ['link', 'render', 'filter']) {
    for (const mapped of ['', 'explicit source text']) {
      const options = {filename: 'entry.pg', source: ':generated'};
      const ast = applyFilters(
        parseSource(options.source, options),
        {
          generated: {
            type: 'pugneum',
            filter: () => (mode === 'link' ? 'p @[missing]' : 'br child'),
          },
        },
        options,
      );
      const filename = ast.nodes[0].filename;
      const values = new WeakMap();
      const sources = Object.create({'inherited.pg': 'not an own entry'});
      values.set(sources, mapped);
      Object.defineProperty(sources, filename, {
        get() {
          assert.equal(this, sources);
          return values.get(this);
        },
      });
      Object.defineProperty(sources, 'unrelated.pg', {
        get() {
          assert.fail('an unrelated source getter was read');
        },
      });
      Object.freeze(sources);
      const downstream = {...options, sources};
      assert.throws(
        () => {
          if (mode === 'link') return link.resolve(ast, downstream);
          const filtered =
            mode === 'filter' ? applyFilters(ast, {}, downstream) : ast;
          return render(filtered, downstream);
        },
        (err) => {
          assert.equal(err.filename, filename);
          assert.equal(err.source, mapped);
          return true;
        },
      );
    }
  }
});

test('extending a frozen source map preserves nonenumerable foreign entries', () => {
  for (const accessor of [false, true]) {
    const sources = {};
    const mapped = 'authentic foreign text';
    Object.defineProperty(
      sources,
      'foreign.pg',
      accessor
        ? {
            get() {
              assert.equal(this, sources);
              return mapped;
            },
          }
        : {value: mapped},
    );
    Object.freeze(sources);
    const options = {
      filename: 'entry.pg',
      source: ':insert\n:external',
      sources,
    };
    assert.throws(
      () =>
        applyFilters(
          parseSource(options.source, options),
          {
            insert: {type: 'pugneum', filter: () => 'p inserted'},
            external: {
              type: 'syntax',
              filter: () => [
                {
                  type: 'Filter',
                  name: 'bad',
                  attrs: [],
                  filename: 'foreign.pg',
                  line: 1,
                  column: 1,
                },
              ],
            },
            bad: null,
          },
          options,
        ),
      (err) => {
        assert.equal(err.code, 'PUGNEUM:INVALID_FILTER_DESCRIPTOR');
        assert.equal(err.source, mapped);
        return true;
      },
    );
    assert.deepEqual(Object.getOwnPropertyNames(sources), ['foreign.pg']);
  }
});

test('generated warning ownership reaches the authored source through every level', () => {
  const generated = 'mixin unused\n  p hidden\np visible';
  for (const origin of ['entry.pg', 'library.pg']) {
    for (const depth of [1, 2, 3]) {
      for (const early of [false, true]) {
        const source = early ? ':outer:levela' : ':levela';
        const options = {
          filename: 'entry.pg',
          source,
          sources: {[origin]: source},
          warnings: [],
        };
        const names = ['levela', 'levelb', 'levelc'];
        const filters = {outer: {type: 'html', filter: (text) => text}};
        for (let i = 0; i < depth; i++)
          filters[names[i]] = {
            type: 'pugneum',
            filter: () => (i === depth - 1 ? generated : ':' + names[i + 1]),
          };
        const ast = applyFilters(
          parseSource(source, {filename: origin}),
          filters,
          options,
        );
        assert.equal(
          render(early ? ast : link.resolve(ast, options), options),
          '<p>visible</p>',
        );
        const warnings = options.warnings.filter(
          (warning) => warning.code === 'PUGNEUM:UNUSED_MIXIN',
        );
        assert.equal(
          warnings.length,
          origin === 'entry.pg' ? 1 : 0,
          `${origin}, depth=${depth}, early=${early}`,
        );
        if (warnings.length) {
          assert.equal(warnings[0].source, generated);
          assert.equal(warnings[0].line, 1);
          assert.equal(warnings[0].column, 1);
          assert.ok(
            warnings[0].filename.startsWith('<filter ' + names[depth - 1]),
          );
        }
      }
    }
  }
});

test('structured serialization finalizes nested text results exactly once', () => {
  for (const producerType of ['pugneum', 'syntax']) {
    for (const outerType of ['html', 'text']) {
      for (const wrapper of [false, true]) {
        const source = ':outer:producer\n  ignored';
        const generated = wrapper
          ? 'div\n  :literal\n    ignored'
          : ':literal\n  ignored';
        const expectedInput =
          (wrapper ? '<div>' : '') +
          '&lt;b&gt;&amp;amp;' +
          (wrapper ? '</div>' : '');
        const order = [];
        const filters = {
          producer: {
            type: producerType,
            filter() {
              order.push('producer');
              return producerType === 'pugneum'
                ? generated
                : parseSource(generated).nodes;
            },
          },
          literal: {
            type: 'text',
            filter() {
              order.push('literal');
              return '<b>&amp;';
            },
          },
          outer: {
            type: outerType,
            filter(input) {
              order.push('outer');
              assert.equal(input, expectedInput);
              return input;
            },
          },
        };
        const ast = applyFilters(parseSource(source), filters);
        assert.deepEqual(order, ['producer', 'literal', 'outer']);
        assert.equal(
          render(ast),
          outerType === 'text' ? escapeText(expectedInput) : expectedInput,
        );
      }
    }
  }
});

test('precomputed scalar text keeps its original value at a later text edge', () => {
  const input = '<em>A & B</em>';
  for (const outerType of ['text', 'html']) {
    for (const edited of [false, true]) {
      const scalar = applyFilters(parseSource(':text\n  ' + input)).nodes[0];
      if (edited) scalar.val = 'new &amp; value';
      const expected = edited || outerType === 'html' ? scalar.val : input;
      const ast = applyFilters(parseSource(':make'), {
        make: {
          type: 'syntax',
          filter: () => [
            {
              type: 'Filter',
              name: 'inspect',
              attrs: [],
              block: {type: 'Block', nodes: [scalar]},
            },
          ],
        },
        inspect: {
          type: outerType,
          filter(value) {
            assert.equal(value, expected);
            return value;
          },
        },
      });
      assert.equal(
        render(ast),
        outerType === 'text' ? escapeText(expected) : expected,
      );
    }
  }
});

test('included text retains its type across a containing filter boundary', () => {
  for (const type of ['text', 'html']) {
    const source = 'include:text data.txt';
    const loader = require('pugneum-loader');
    const loaded = loader(parseSource(source, {filename: '/entry.pg'}), {
      lex: require('pugneum-lexer'),
      parse: require('pugneum-parser'),
      read: () => Buffer.from('x&y'),
      resolve: () => '/data.txt',
    });
    const outer = parseSource(':outer').nodes[0];
    outer.block = loaded;
    const result = applyFilters(
      {type: 'Block', nodes: [outer]},
      {
        outer: {
          type,
          filter(input) {
            assert.equal(input, type === 'text' ? 'x&y' : 'x&amp;y');
            return input;
          },
        },
      },
    );
    assert.equal(render(result), 'x&amp;y');
  }
});

test('all generated body descendants execute inside-out in source order', () => {
  for (const variant of ['first', 'last', 'tag', 'block']) {
    const order = [];
    let expected;
    const filters = {
      produce: {
        type: 'syntax',
        filter() {
          const inner = parseSource(':inner\n  input').nodes[0];
          let nodes = [
            {type: 'Text', val: 'before <raw>'},
            inner,
            {type: 'Text', val: 'after'},
          ];
          expected = 'before <raw>&lt;inner&gt;&amp;after';
          if (variant === 'first') {
            nodes = [inner, nodes[0], nodes[2]];
            expected = '&lt;inner&gt;&amp;before <raw>after';
          } else if (variant === 'tag') {
            const tag = parseSource('div').nodes[0];
            tag.block.nodes = nodes;
            nodes = [tag];
            expected = '<div>' + expected + '</div>';
          } else if (variant === 'block') nodes = [{type: 'Block', nodes}];
          const outer = parseSource(':outer\n  ignored').nodes[0];
          outer.block.nodes = nodes;
          return [outer];
        },
      },
      inner: {
        type: 'text',
        filter() {
          order.push('inner');
          return '<inner>&';
        },
      },
      outer: {
        type: 'html',
        filter(input) {
          order.push('outer');
          assert.equal(input, expected);
          return input;
        },
      },
    };
    assert.equal(
      render(applyFilters(parseSource(':produce'), filters)),
      expected,
    );
    assert.deepEqual(order, ['inner', 'outer']);
  }
});

test('structured siblings share mixin scope across typed text segments', () => {
  for (const type of ['text', 'html']) {
    for (const wrapped of [false, true]) {
      const body = parseSource('mixin local(arg)\n  p #{arg}\n+local(owned)');
      if (!wrapped) {
        body.nodes.splice(1, 0, parseSource(':text\n  <first>&').nodes[0]);
        body.nodes.push(parseSource(':verbatim\n  <last>').nodes[0]);
      }
      const expected = wrapped
        ? '<p>owned</p>'
        : (type === 'text' ? '<first>&' : '&lt;first&gt;&amp;') +
          '<p>owned</p><last>';
      const outer = parseSource(':outer').nodes[0];
      outer.block = wrapped ? {type: 'Block', nodes: [body]} : body;
      const ast = applyFilters(parseSource(':produce'), {
        produce: {type: 'syntax', filter: () => [outer]},
        outer: {
          type,
          filter(input) {
            assert.equal(input, expected);
            return input;
          },
        },
      });
      assert.equal(
        render(ast),
        type === 'text' ? escapeText(expected) : expected,
      );
    }
  }
});

test('a failed outer callback restores descendants finalized for serialization', () => {
  const source = ':outer:producer\n  input';
  const ast = parseSource(source);
  const original = structuredClone(ast);
  assert.throws(
    () =>
      applyFilters(ast, {
        producer: {type: 'pugneum', filter: () => 'div\n  :text\n    <b>&'},
        outer: {
          type: 'html',
          filter() {
            throw new Error('outer failed');
          },
        },
      }),
    {code: 'PUGNEUM:FILTER_ERROR'},
  );
  assert.deepEqual(ast, original);
});

test('rollback restores invocation descriptors and fixed application metadata', () => {
  const ast = parseSource(':text\n  first\n:fail');
  const invocation = ast.nodes[0];
  Object.defineProperty(invocation, 'annotation', {
    value: 'application data',
    enumerable: true,
  });
  invocation[Symbol('marker')] = true;
  const descriptors = Object.getOwnPropertyDescriptors(invocation);
  const {attrs, block} = invocation;
  assert.throws(
    () =>
      applyFilters(ast, {
        fail: {
          type: 'text',
          filter() {
            throw Error('retry');
          },
        },
      }),
    {code: 'PUGNEUM:FILTER_ERROR'},
  );
  assert.equal(ast.nodes[0], invocation);
  assert.equal(invocation.block, block);
  assert.equal(invocation.attrs, attrs);
  assert.deepEqual(Object.getOwnPropertyDescriptors(invocation), descriptors);
  applyFilters(ast, {fail: {type: 'text', filter: () => 'second'}});
  assert.equal(render(ast), 'firstsecond');
  for (const key of ['name', 'block', 'attrs'])
    assert.equal(Object.hasOwn(invocation, key), false);
});

test('large mixed and homogeneous bodies keep exact typed segment order with linear copying', () => {
  for (const mixed of [false, true]) {
    for (const count of [64, 128]) {
      const outer = parseSource(':outer').nodes[0];
      const expected = [];
      for (let i = 0; i < count; i++) {
        const inner = parseSource(mixed && i % 2 ? ':verbatim' : ':text')
          .nodes[0];
        inner.block = {
          type: 'Block',
          nodes: [{type: 'Text', val: '<b>' + i + '&amp;'}],
        };
        (outer.block ||= {type: 'Block', nodes: []}).nodes.push(inner);
        expected.push(
          mixed && i % 2 ? '<b>' + i + '&amp;' : '&lt;b&gt;' + i + '&amp;amp;',
        );
      }
      const html = expected.join('');
      let copiedSegments = 0;
      const concat = Array.prototype.concat;
      Array.prototype.concat = function (...values) {
        if (
          this[0] &&
          Object.hasOwn(this[0], 'value') &&
          ['text', 'html', null].includes(this[0].type)
        )
          copiedSegments += this.length;
        return Reflect.apply(concat, this, values);
      };
      let ast;
      try {
        [{type: 'text', value: 'control'}].concat([]);
        assert.equal(copiedSegments, 1);
        copiedSegments = 0;
        ast = applyFilters(
          {type: 'Block', nodes: [outer]},
          {
            outer: {
              type: 'html',
              filter(input) {
                assert.equal(input, html);
                return input;
              },
            },
          },
        );
      } finally {
        Array.prototype.concat = concat;
      }
      assert.ok(
        copiedSegments <= count * 4,
        `${count} segments recopied ${copiedSegments} prior segments`,
      );
      assert.equal(render(ast), html);
    }
  }
});

test('binary rollback indexing reads later byte providers only once', () => {
  for (const shared of [false, true]) {
    const make = () => {
      const ast = parseSource('include:bin one.bin\ninclude:bin two.bin');
      const [first, second] = ast.nodes.map((n) => n.file);
      const both = Buffer.allocUnsafeSlow(2);
      both.write('AB');
      first.raw = both.subarray(0, 1);
      let reads = 0;
      const next = shared ? both.subarray(1) : Buffer.from('B');
      Object.defineProperty(second, 'raw', {
        configurable: true,
        get() {
          assert.equal(++reads, 1);
          return next;
        },
      });
      return {ast, first, second, reads: () => reads};
    };
    const before = make();
    applyFilters(before.ast, {
      bin: {type: 'text', binary: true, filter: (b) => b.toString()},
    });
    assert.equal(before.reads(), 1);
    assert.deepEqual(
      before.ast.nodes.map((n) => n.val),
      ['A', 'B'],
    );
    if (shared) {
      const interrupted = make();
      assert.throws(
        () =>
          applyFilters(interrupted.ast, {
            bin: {
              type: 'text',
              binary: true,
              filter(b) {
                b.buffer.transfer();
                throw Error('interrupted');
              },
            },
          }),
        {code: 'PUGNEUM:FILTER_ERROR'},
      );
      assert.equal(interrupted.reads(), 1);
      assert.equal(interrupted.second.raw.toString(), 'B');
    }
  }
});

test('binary rollback reattaches writable accessor views before retry', () => {
  for (const inherited of [false, true]) {
    const ast = parseSource('include:bytes one.bin\ninclude:bytes two.bin');
    const [one, two] = ast.nodes.map((node) => node.file);
    const store = Buffer.allocUnsafeSlow(6);
    store.write('ABCDEF');
    one.raw = store.subarray(0, 3);
    let saved = store.subarray(3),
      writes = 0;
    const provider = inherited
      ? Object.create(Object.getPrototypeOf(two))
      : two;
    Object.defineProperty(provider, 'raw', {
      get() {
        return saved;
      },
      set(value) {
        assert.equal(this, two);
        writes++;
        saved = value;
      },
    });
    if (inherited) {
      Object.setPrototypeOf(two, provider);
      Object.preventExtensions(two);
    }
    const run = (callback) =>
      applyFilters(ast, {
        bytes: {type: 'text', binary: true, filter: callback},
      });
    const failure = Error('transfer');
    assert.throws(
      () =>
        run((input) => {
          input.buffer.transfer();
          throw failure;
        }),
      (e) => e.cause === failure,
    );
    assert.equal(writes, 1);
    assert.equal(saved.toString(), 'DEF');
    assert.deepEqual(
      run((input) => input.toString()).nodes.map((node) => node.val),
      ['ABC', 'DEF'],
    );
  }
});

test('binary rollback preserves configurable and inherited setter-backed reads', () => {
  for (const inherited of [false, true]) {
    const root = parseSource('include:bin data.bin');
    const file = root.nodes[0].file;
    const provider = inherited
      ? Object.create(Object.getPrototypeOf(file))
      : file;
    let saved = Buffer.allocUnsafeSlow(1);
    saved.write('A');
    const set = function (value) {
      assert.equal(this, file);
      saved = value;
    };
    Object.defineProperty(provider, 'raw', {
      configurable: true,
      get() {
        return saved;
      },
      set,
    });
    if (inherited) Object.setPrototypeOf(file, provider);
    const run = (callback) =>
      applyFilters(root, {bin: {type: 'text', binary: true, filter: callback}});
    const cause = Error('transfer');
    assert.throws(
      () =>
        run((input) => {
          input.buffer.transfer();
          throw cause;
        }),
      (e) => e.cause === cause,
    );
    assert.equal(Object.hasOwn(file, 'raw'), !inherited);
    assert.equal(Object.getOwnPropertyDescriptor(provider, 'raw').set, set);
    assert.equal(saved.toString(), 'A');
    saved = Buffer.from('B');
    assert.equal(run((input) => input.toString()).nodes[0].val, 'B');
  }
});

test('early serialization diagnoses attribute interpolation by schema role', () => {
  for (const name of ['code', 'prismjs']) {
    const attrs = [
      {
        name: 'title',
        val: '#{v}',
        get type() {
          assert.fail('read opaque attribute type');
        },
      },
    ];
    const gen = {
      type: 'syntax',
      filter: () => [
        {type: 'Tag', name: 'p', attrs, block: {type: 'Block', nodes: []}},
      ],
    };
    const root = parseSource('mixin outer(v)\n  :' + name + ':gen\n+outer(x)');
    assert.throws(
      () => applyFilters(root, {gen}),
      (e) =>
        e.code === 'PUGNEUM:UNSUPPORTED_FILTER_CONSTRUCT' &&
        e.msg.includes('attribute interpolation'),
    );
  }
});

test('indexed binary read failures belong to their original provider and consumer', () => {
  for (const mode of ['consume', 'replace', 'earlier failure', 'text']) {
    const ast = parseSource(
      'include:bytes one.bin\ninclude:' +
        (mode === 'text' ? 'text' : 'bytes') +
        ' two.bin',
    );
    const [one, two] = ast.nodes.map((node) => node.file);
    one.raw = Buffer.from('A');
    two.str = 'text';
    const readFailure = Error('first read');
    const earlier = Error('earlier filter');
    let reads = 0;
    Object.defineProperty(two, 'raw', {
      configurable: true,
      get() {
        if (++reads === 1) throw readFailure;
        return Buffer.from('B');
      },
    });
    const run = (first) =>
      applyFilters(ast, {
        bytes: {
          type: 'text',
          binary: true,
          filter(input) {
            if (input.toString() === 'A' && first) first();
            return input.toString();
          },
        },
        text: {type: 'text', filter: (input) => input},
      });
    if (mode === 'earlier failure')
      assert.throws(
        () =>
          run(() => {
            throw earlier;
          }),
        (e) => e.cause === earlier,
      );
    else if (mode === 'consume')
      assert.throws(
        () => run(),
        (e) => e === readFailure,
      );
    else {
      const output = run(
        mode === 'replace'
          ? () =>
              Object.defineProperty(two, 'raw', {get: () => Buffer.from('new')})
          : undefined,
      );
      assert.deepEqual(
        output.nodes.map((node) => node.val),
        ['A', mode === 'text' ? 'text' : 'new'],
      );
    }
    assert.equal(reads, 1);
    if (mode === 'consume' || mode === 'earlier failure') {
      assert.deepEqual(
        run().nodes.map((node) => node.val),
        ['A', 'B'],
      );
      assert.equal(reads, 2);
    }
  }
});

test('an inaccessible raw descriptor during recovery preserves the filter failure', () => {
  const ast = parseSource('include:bytes one.bin');
  const file = ast.nodes[0].file;
  file.raw = Buffer.allocUnsafeSlow(1);
  let transferred = false;
  ast.nodes[0].file = new Proxy(file, {
    getOwnPropertyDescriptor(target, key) {
      if (transferred && key === 'raw') throw Error('descriptor unavailable');
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const original = Error('filter failure');
  assert.throws(
    () =>
      applyFilters(ast, {
        bytes: {
          type: 'text',
          binary: true,
          filter(input) {
            input.buffer.transfer();
            transferred = true;
            throw original;
          },
        },
      }),
    (e) => e.cause === original,
  );
});

test('indexed proxy byte reads retain their first outcome until the raw property changes', () => {
  for (const virtual of [false, true]) {
    for (const mode of ['value', 'failure', 'replace']) {
      const ast = parseSource('include:bytes a.bin\ninclude:bytes b.bin');
      const [a, b] = ast.nodes.map((node) => node.file);
      a.raw = Buffer.from('A');
      const initial = Buffer.from('B');
      if (!virtual) b.raw = initial;
      const failure = Error('first byte read');
      let reads = 0;
      ast.nodes[1].file = new Proxy(b, {
        get(target, key, receiver) {
          if (key !== 'raw') return Reflect.get(target, key, receiver);
          if (++reads === 1 && mode !== 'value') throw failure;
          return target.raw ?? initial;
        },
      });
      const seen = [];
      const run = () =>
        applyFilters(ast, {
          bytes: {
            type: 'text',
            binary: true,
            filter(input) {
              const value = input.toString();
              seen.push(value);
              if (value === 'A' && mode === 'replace')
                b.raw = Buffer.from('new');
              return value;
            },
          },
        });
      if (mode === 'failure') {
        assert.throws(run, (cause) => cause === failure);
        assert.deepEqual(seen, ['A']);
      } else {
        run();
        assert.deepEqual(seen, ['A', mode === 'replace' ? 'new' : 'B']);
      }
      assert.equal(reads, mode === 'replace' ? 2 : 1);
    }
  }
});

test('consumed filter fields are absent before the next callback', () => {
  const doc = parseSource(':verbatim:text\n  A\n:reuse');
  const input = doc.nodes[0].block.nodes[0];
  const prototype = {name: 'em'};
  Object.setPrototypeOf(input, prototype);
  let keys;
  applyFilters(doc, {
    reuse: {
      type: 'syntax',
      filter() {
        keys = Reflect.ownKeys(input);
        return [{type: 'Text', val: input.name}];
      },
    },
  });
  for (const key of ['name', 'attrs', 'block', 'attributeBlocks'])
    assert.equal(keys.includes(key), false, key);
  assert.equal(render(doc), 'Aem');
});
