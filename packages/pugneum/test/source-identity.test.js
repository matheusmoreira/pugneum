'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const load = require('pugneum-loader');
const walk = require('pugneum-walker');
const filter = require('pugneum-filterer');
const link = require('pugneum-linker');
const render = require('pugneum-renderer');
const pg = require('../');

const origins = Symbol.for('pugneum.generatedSourceOrigins');

const block = (...nodes) => ({type: 'Block', nodes});
const parseAt = (source, filename = 'host.pg') =>
  parse(lex(source, {filename}), {filename});
const make = (source) =>
  filter(parseAt(':make'), {make: {type: 'pugneum', filter: () => source}});

test('only an unchanged scalar keeps its input filename across public stages', () => {
  for (const mode of ['unchanged', 'fresh', 'independent', 'edited']) {
    const source = 'mixin local\n  p Target';
    const target = make(source);
    const key = target.nodes[0].filename;
    const override = 'p Override';
    const options = {filename: 'host.pg', sources: {[key]: override}};
    const prior = parseAt(':text\n  Scalar', 'holder.pg');
    prior.nodes[0].block.nodes[0].filename = key;
    filter(prior, {}, options);
    const node = prior.nodes[0];
    if (mode !== 'unchanged') node.val = 'Edited';
    if (mode === 'fresh') prior.nodes[0] = {...node};
    if (mode === 'independent')
      prior.nodes.push({type: 'Text', filename: key, val: ''});
    const reserved = mode === 'unchanged' || mode === 'independent';
    const expected = reserved ? source : override;
    const name = reserved ? key + ' [fragment 2]' : key;
    const declaration = target.nodes[0].nodes[0];
    declaration.block = parseAt(':probe', key);
    const doc = block(prior, target);
    const seen = [];
    filter(
      doc,
      {
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push([attrs.filename, invocation.filename, invocation.source]);
            return invocation.source;
          },
        },
      },
      options,
    );
    assert.deepEqual(seen, [[name, name, expected]], mode);
    for (const stage of [render, link.resolve]) {
      const warnings = [];
      stage(doc, {...options, warnings});
      assert.deepEqual(
        warnings.map((warning) => [warning.filename, warning.source]),
        [[name, expected]],
        mode,
      );
    }
    doc.nodes.push(...parseAt('+local').nodes);
    for (const tree of [doc, link.resolve(doc, options)])
      assert.equal(render(tree, options), node.val + expected, mode);
  }
});

function probeScalar(doc, holder, current) {
  const [probe] = parseAt(':probe', 'report.pg').nodes;
  probe.block = holder.nodes[0];
  holder.nodes[0] = probe;
  const seen = [];
  filter(
    doc,
    {
      probe: {
        type: 'text',
        filter(value, attrs, {body}) {
          seen.push(body);
          return value;
        },
      },
    },
    {sources: {[current]: 'override'}},
  );
  return seen;
}

test('a restored scalar follows its own source through allocation and copies', () => {
  for (const copy of [link.assemble, link.resolve, link]) {
    for (const mode of ['unchanged', 'edited', 'restored', 'diverged']) {
      const target = make(':text\n  caption Original');
      const item = target.nodes[0].nodes[0];
      const original = item.val;
      const key = item.filename;
      // Two copies of a single registration can have different current
      // names in one composed map. Only this occurrence moves.
      const other =
        mode === 'diverged'
          ? walk(target, null, {clone: true})
          : make('p Other');
      if (mode === 'diverged') filter.sources(other)[key] = 'p Edited';
      if (mode !== 'unchanged') item.val = 'edited';
      const result = copy(block(other, target));
      const doc = load(walk(result, null, {clone: true}), {lex, parse});
      const holder = doc.nodes[1];
      const fragment = holder.nodes[0];
      const current = key + ' [fragment 2]';
      assert.equal(fragment.filename, current);
      if (mode !== 'edited') fragment.nodes[0].val = original;
      assert.deepEqual(
        probeScalar(doc, holder, current),
        [
          mode === 'edited'
            ? {
                filename: '<filter probe input from report.pg:1:1>',
                line: 1,
                column: 1,
                source: 'edited',
              }
            : {filename: current, line: 2, column: 3, source: 'override'},
        ],
        mode,
      );
      assert.equal(item.filename, key);
      assert.equal(item.val, mode === 'unchanged' ? original : 'edited');
    }
  }
});

test('rewriting a remapped scalar replaces its local name even for equal input', () => {
  const source = ':text\n  caption Original';
  const first = make(source);
  const key = first.nodes[0].filename;
  const second = walk(first, null, {clone: true});
  filter.sources(first)[key] = 'p Edited';
  const doc = link.assemble(block(first, second));
  const holder = doc.nodes[1];
  const item = holder.nodes[0].nodes[0];
  assert.equal(item.filename, key + ' [fragment 2]');
  Object.assign(item, parseAt(source, key).nodes[0]);
  filter(doc, {});
  assert.deepEqual(probeScalar(doc, holder, key), [
    {filename: key, line: 2, column: 3, source: 'override'},
  ]);
});

test('each expansion of a shared scalar has its own local input name', () => {
  const first = make('mixin show\n  :text\n    caption Original\n+show');
  const body = first.nodes[0].nodes[0].block;
  const item = body.nodes[0];
  const original = item.val;
  const key = item.filename;
  item.val = 'edited';
  const second = walk(first, null, {clone: true});
  second.nodes[0].nodes[0].block = body;
  filter.sources(first)[key] = 'p Edited';
  const doc = link.resolve(block(first, second));
  for (const [index, holder] of doc.nodes.entries()) {
    const current = index ? key + ' [fragment 2]' : key;
    holder.nodes[0].nodes[0].val = original;
    assert.deepEqual(probeScalar(doc, holder, current), [
      {filename: current, line: 3, column: 5, source: 'override'},
    ]);
  }
});

test('publishing a new source alias leaves the prior scalar copy intact', () => {
  const doc = make(':text\n  caption Original');
  const holder = doc.nodes[0];
  const item = holder.nodes.pop();
  const key = item.filename;
  const original = item.val;
  item.alias = filter.sources(doc);
  item.val = 'edited';
  holder.nodes.push(...parseAt(':insert', key).nodes);
  filter(doc, {insert: {type: 'syntax', filter: () => Object.freeze([item])}});
  const before = holder.nodes[0].nodes[0];
  const claim = filter(parseAt(':claim', key), {
    claim: {type: 'pugneum', filter: () => ''},
  });
  doc.nodes.push(claim, ...parseAt(':add').nodes);
  filter(doc, {add: {type: 'pugneum', filter: () => ''}}, {sources: {}});
  const after = holder.nodes[0].nodes[0];
  assert.equal(before.alias, item.alias);
  assert.equal(after.alias, filter.sources(doc));
  for (const [record, filename] of [
    [before, key],
    [after, key + ' [fragment 2]'],
  ]) {
    record.val = original;
    const root = block(block(record));
    assert.deepEqual(probeScalar(root, root, filename), [
      {filename, line: 2, column: 3, source: 'override'},
    ]);
  }
});

test('an inactive locked scalar keeps the last committed source name', () => {
  const scalarBody = Symbol.for('pugneum.scalarBody');
  for (const rollback of [false, true]) {
    const doc = make(':text\n  caption Original');
    const item = doc.nodes[0].nodes[0];
    const original = item.val;
    const key = item.filename;
    item.val = 'edited';
    Object.freeze(item[scalarBody]);
    Object.defineProperty(item, scalarBody, {configurable: false});
    for (let step = 1; step <= 2; step++) {
      const filename = item.filename;
      const claim = filter(parseAt(':claim', filename), {
        claim: {type: 'pugneum', filter: () => ''},
      });
      doc.nodes.push(claim, ...parseAt(':add').nodes);
      const run = () =>
        filter(doc, {add: {type: 'pugneum', filter: () => ''}}, {sources: {}});
      if (rollback && step === 2) {
        const locked = {type: 'Text', val: ''};
        Object.defineProperty(locked, 'filename', {value: filename});
        doc.nodes.push(locked);
        assert.throws(run, {code: 'PUGNEUM:INVALID_AST'});
      } else run();
      doc.nodes.length = 1;
    }
    const current = key + (rollback ? ' [fragment 2]' : ' [fragment 3]');
    assert.equal(item.filename, current);
    item.val = original;
    assert.deepEqual(probeScalar(doc, doc, current), [
      {filename: current, line: 2, column: 3, source: 'override'},
    ]);
  }
});

test('layout substitution preserves the authored inputs of each root', () => {
  for (const mode of [
    'implicit',
    'entry',
    'layout',
    'nested',
    'later',
    'frozen',
  ]) {
    let reads = 0;
    const sources = {};
    for (const key of ['host.pg', 'middle.pg', 'layout.pg'])
      Object.defineProperty(sources, key, {
        get() {
          assert.equal(this, sources);
          return 'frame ' + ++reads;
        },
      });
    if (mode === 'frozen') Object.freeze(sources);
    function publish(root) {
      root.nodes.push(...parseAt(':gen').nodes);
      filter(
        root,
        {gen: {type: 'pugneum', filter: () => 'p Other'}},
        {sources},
      );
      root.nodes.pop();
    }
    function forward(source, filename, value) {
      const root = parseAt(source, filename);
      const [outer] = parseAt(':outer:text\n  ' + value, filename).nodes;
      root.nodes.at(-1).nodes.push(outer.block);
      filter(root, {}, {sources});
      if (mode === value) publish(root);
      return {root, outer};
    }

    const entry = forward(
      'extends middle.pg\nblock content',
      'host.pg',
      'entry',
    );
    const middle = forward(
      'extends layout.pg\nblock note',
      'middle.pg',
      'middle',
    );
    const layout = forward(
      'block content\nblock note\nblock footer',
      'layout.pg',
      'layout',
    );
    const foreign = forward('block content', 'host.pg', 'foreign');
    entry.root.nodes[0].file.ast = middle.root;
    middle.root.nodes[0].file.ast = layout.root;
    if (mode === 'nested') layout.root.nodes.push(make('p Other'));
    const assembled = link.assemble(entry.root, {sources});
    assert.equal(
      !!filter.sources(assembled),
      ['entry', 'layout', 'nested'].includes(mode),
    );
    const doc = walk(assembled, null, {clone: true});
    if (mode === 'later' || mode === 'frozen') publish(doc);
    for (const [index, {outer}] of [entry, middle, layout].entries()) {
      const slot = doc.nodes[index];
      outer.block = slot.nodes[0];
      slot.nodes = [outer];
    }
    doc.nodes.push(foreign.outer);
    reads = 0;
    const seen = [];
    filter(
      doc,
      {
        outer: {
          type: 'text',
          filter(value, attrs, {invocation, body}) {
            seen.push([value, invocation.source, body.source, reads]);
            return value;
          },
        },
      },
      {sources: filter.sources(doc) || sources},
    );
    assert.deepEqual(
      seen,
      [
        ['entry', 'frame 1', 'frame 1', 1],
        ['middle', 'frame 2', 'frame 2', 2],
        ['layout', 'frame 3', 'frame 3', 3],
        ['foreign', 'frame 4', 'frame 5', 5],
      ],
      mode,
    );
  }
});

test('included documents contribute their authored inputs to the host', () => {
  for (const extendsLayout of [false, true]) {
    for (const mode of [
      'implicit',
      'nested',
      'host',
      'child',
      'sibling',
      'later',
    ]) {
      let reads = 0;
      const sources = Object.freeze({
        get 'child.pg'() {
          assert.equal(this, sources);
          return 'frame ' + ++reads;
        },
      });
      function publish(root) {
        const pending = root.nodes;
        root.nodes = parseAt(':gen').nodes;
        filter(
          root,
          {gen: {type: 'pugneum', filter: () => 'p Other'}},
          {sources},
        );
        root.nodes = pending;
      }
      function prepare(value) {
        const root = parseAt(
          extendsLayout ? 'extends layout.pg\nblock content' : '',
          'child.pg',
        );
        const slot = extendsLayout ? root.nodes[1] : root;
        const [outer] = parseAt(':outer:text\n  ' + value, 'child.pg').nodes;
        slot.nodes = [outer.block];
        filter(root, {}, {sources});
        slot.nodes = [outer];
        return root;
      }
      const child = prepare('included');
      if (mode === 'child') publish(child);
      if (extendsLayout)
        child.nodes[0].file.ast = parseAt('block content', 'layout.pg');
      const host = parseAt('include child.pg');
      if (mode === 'host') publish(host);
      if (mode === 'sibling') host.nodes.push(make('p Other'));
      host.nodes[0].file.ast = child;
      let entry = host;
      if (mode === 'nested') {
        entry = parseAt(
          'extends page.pg\nblock main\n  include host.pg',
          'entry.pg',
        );
        entry.nodes[0].file.ast = parseAt('block main', 'page.pg');
        entry.nodes[1].nodes[0].file.ast = host;
      }
      const assembled = link.assemble(entry, {sources});
      assert.equal(
        !!filter.sources(assembled),
        ['host', 'child', 'sibling'].includes(mode),
      );
      for (const doc of [walk(assembled, null, {clone: true}), assembled]) {
        if (mode === 'later') publish(doc);
        const foreign = prepare('foreign');
        doc.nodes.push((extendsLayout ? foreign.nodes[1] : foreign).nodes[0]);
        const seen = [];
        reads = 0;
        filter(
          doc,
          {
            outer: {
              type: 'text',
              filter(value, attrs, {invocation, body}) {
                seen.push([value, invocation.source, body.source, reads]);
                return value;
              },
            },
          },
          {sources},
        );
        assert.deepEqual(
          seen,
          [
            ['included', 'frame 1', 'frame 1', 1],
            ['foreign', 'frame 2', 'frame 3', 3],
          ],
          mode,
        );
      }
    }
  }
});

test('an include reserves its visible data path while the edge is live', () => {
  for (const first of [true, false]) {
    for (const mode of ['own', 'shadow', 'accessor', 'inherited']) {
      const include = 'include:echo data.txt';
      const doc = parseAt(first ? include + '\n:end' : ':end\n' + include);
      const file = doc.nodes[first ? 0 : 1].file;
      const key = `<filter end output #1 from host.pg:${first ? 2 : 1}:1>`;
      const prototype = Object.create({fullPath: key});
      Object.setPrototypeOf(file, prototype);
      file.raw = Buffer.from('Hello');
      let reads = 0;
      if (mode === 'own') file.fullPath = key;
      if (mode === 'shadow') prototype.fullPath = 'elsewhere.txt';
      if (mode === 'accessor')
        Object.defineProperty(prototype, 'fullPath', {
          get() {
            reads++;
            return 'elsewhere.txt';
          },
        });
      const seen = {};
      filter(doc, {
        end: {type: 'pugneum', filter: () => ':probe'},
        probe: {
          type: 'text',
          filter(_, attrs) {
            if (!first) assert.equal(reads, 0);
            seen.generated = attrs.filename;
            return attrs.filename;
          },
        },
        echo: {
          type: 'text',
          binary: true,
          filter(bytes, attrs) {
            seen.physical = attrs.filename;
            return bytes.toString();
          },
        },
      });
      const matches = mode === 'own' || mode === 'inherited';
      assert.equal(reads, mode === 'accessor' ? 1 : 0);
      assert.equal(seen.physical, matches ? key : 'elsewhere.txt', mode);
      assert.equal(
        seen.generated,
        matches && !first ? key.replace('#1', '#2') : key,
        mode,
      );
    }
  }
});

test('scalar reservations reuse the accepted Text value', () => {
  for (const stage of [render, link.resolve, filter]) {
    for (const edited of [false, true]) {
      const target = make('mixin local\n  p Target');
      const key = target.nodes[0].filename;
      const prior = parseAt(':text\n  Scalar', 'holder.pg');
      prior.nodes[0].block.nodes[0].filename = key;
      filter(prior, {});
      const doc = block(prior, target);
      const warnings = [];
      const options = {
        filename: 'host.pg',
        sources: {[key]: 'override'},
        warnings,
      };
      let reads = 0;
      Object.defineProperty(prior.nodes[0], 'val', {
        get() {
          reads++;
          return edited ? 'Edited' : 'Scalar';
        },
      });
      if (stage === filter) {
        target.nodes[0].nodes[0].block = parseAt(':probe', key);
        filter(
          doc,
          {
            probe: {
              type: 'text',
              filter(_, attrs, {invocation}) {
                assert.equal(reads, 1);
                warnings.push(invocation);
                return '';
              },
            },
          },
          options,
        );
      } else if (stage === render) {
        assert.equal(render(doc, options), edited ? 'Edited' : 'Scalar');
      } else stage(doc, options);
      // Filtering validates again after rewriting the invocation.
      assert.equal(reads, stage === filter ? 2 : 1);
      assert.equal(warnings[0].filename, edited ? key : key + ' [fragment 2]');
    }
  }
});

for (const role of ['Block', 'Mixin']) {
  test(`linking keeps the ${role} source binding accepted before a child getter`, () => {
    const binding = Symbol.for('pugneum.sourceRegistry');
    const moved = role === 'Mixin';
    const source = moved ? 'mixin card\n  img(src=x)' : 'img(src=x)';
    for (const stage of [link, link.resolve, link.assemble]) {
      for (const inherited of [false, true]) {
        for (const edit of ['keep', 'replace', 'install', 'delete']) {
          const first = make('p First');
          const publisher = make(source);
          const doc = block(first, publisher);
          const [item] = publisher.nodes[0].nodes;
          if (moved) {
            publisher.nodes.pop();
            doc.nodes.push(item, ...parseAt('+card').nodes);
          }
          const target = moved ? item : publisher;
          const holder = inherited ? {} : target;
          const original = Object.getOwnPropertyDescriptor(target, binding);
          if (inherited) {
            delete target[binding];
            Object.setPrototypeOf(target, holder);
            Object.defineProperty(holder, binding, original);
          }
          if (edit === 'install') delete holder[binding];
          const image = moved ? item.block.nodes[0] : item;
          const key = image.filename;
          let reads = 0;
          Object.defineProperty(image, 'filename', {
            get() {
              reads++;
              if (edit === 'delete') delete holder[binding];
              if (edit === 'install')
                Object.defineProperty(holder, binding, original);
              if (edit === 'replace')
                Object.defineProperty(holder, binding, {
                  value: filter.sources(first),
                });
              return key;
            },
          });
          const warnings = [];
          const result = stage(doc, {warnings});
          if (stage === link.assemble) link.resolve(result, {warnings});
          const name = edit === 'install' ? key : key + ' [fragment 2]';
          const projected = moved ? result.nodes[2] : result.nodes[1].nodes[0];
          assert.equal(reads, 1, edit);
          assert.equal(projected.filename, name, edit);
          assert.equal(warnings.length, 1, edit);
          const [warning] = warnings;
          assert.equal(warning.code, 'PUGNEUM:IMG_WITHOUT_ALT');
          assert.equal(warning.filename, name, edit);
          assert.equal(warning.source, edit === 'install' ? '' : source, edit);
          assert.equal(warning.line, moved ? 2 : 1);
          assert.equal(warning.column, moved ? 3 : 1);
        }
      }
    }
  });
}

test('validation charges follow the live publisher of a declaration', () => {
  const filename = 'host.pg';
  for (const mode of ['original', 'copy', 'published', 'detached']) {
    const source = 'mixin helper\n  p X';
    const target = make(source);
    const detached = mode === 'detached';
    const name = target.nodes[0].filename + (detached ? '' : ' [fragment 2]');
    const doc = block(make('p Other'), target);
    const published = mode === 'published';
    const other = published ? 'mixin local\n  p Y' : source;
    const expected = detached ? '' : other;
    if (mode !== 'original') {
      const donor = mode === 'copy' ? target : make(other);
      const declaration = donor.nodes[0].nodes.pop();
      target.nodes[0].nodes = link.assemble(block(declaration)).nodes;
      if (published) doc.nodes.splice(1, 0, donor);
    }
    const location = {filename: name, line: 1, column: 1};
    // Charge the declaration at validation, then at source collection.
    // The additional publisher occupies four AST units in either pass.
    for (const stage of [render, link.resolve, link.assemble, link]) {
      for (const limit of stage === render ? [15] : [25, 15]) {
        const astNodes = published ? limit + 4 : limit;
        assert.throws(
          () => stage(doc, {filename, compilationLimits: {astNodes}}),
          (failure) => {
            assert.equal(failure.code, 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED');
            assert.equal(failure.filename, name, mode);
            assert.equal(failure.source, expected, mode);
            const json = failure.toJSON({includeSource: true});
            assert.deepEqual(json.location, location);
            assert.equal(json.source, expected);
            return true;
          },
        );
      }
    }
    for (const stage of [render, link.resolve, link]) {
      const warnings = [];
      stage(doc, {filename, warnings});
      // An unpublished declaration has no verified origin in host.pg.
      // Naming its own file as the entry still reports the unused mixin.
      if (detached) {
        assert.deepEqual(warnings, []);
        stage(doc, {filename: name, warnings});
      }
      assert.deepEqual(
        warnings.map((w) => [w.code, w.filename, w.source]),
        [['PUGNEUM:UNUSED_MIXIN', name, expected]],
      );
    }
  }
});

test('a publisher visited in a prior sibling is live at validation failure', () => {
  const source = 'mixin helper\n  p X';
  const publisher = make(source);
  const target = make('p Target');
  const declaration = publisher.nodes[0].nodes.pop();
  declaration.block.nodes.unshift(publisher);
  target.nodes[0].nodes = [declaration];
  const doc = block(make('p Other'), target);
  const name = declaration.filename + ' [fragment 3]';
  for (const stage of [render, link.resolve]) {
    // Visit p X after its containing declaration has acquired a publisher.
    for (const astNodes of stage === render ? [22] : [31, 22]) {
      assert.throws(() => stage(doc, {compilationLimits: {astNodes}}), {
        code: 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
        filename: name,
        source,
        line: 2,
        column: 3,
      });
    }
  }
});

test('a missing generated frame joins only copies with the same live origin', () => {
  const source = 'img(src=two)';
  for (const mode of [
    'present',
    'empty',
    'other',
    'changed',
    'independent',
    'deleted',
    'later',
  ]) {
    const item = make(source);
    const key = item.nodes[0].filename;
    const registry = filter.sources(item);
    if (mode === 'empty') registry[key] = '';
    if (!['present', 'empty', 'later'].includes(mode)) delete registry[key];
    const copy =
      mode === 'independent' ? make(source) : walk(item, null, {clone: true});
    const copied = filter.sources(copy);
    if (mode === 'later') delete registry[key];
    if (mode === 'later' || mode === 'independent') delete copied[key];
    if (mode === 'other') copied[key] = '';
    if (mode === 'changed') copied[origins][key] = 'other.pg';
    const same = ['present', 'empty', 'deleted', 'later'].includes(mode);
    for (const nodes of [
      [item, copy],
      [copy, item],
    ]) {
      const warnings = pg.createWarningCollector();
      const result = link.resolve(block(...nodes), {warnings});
      const names = same ? [key] : [key, key + ' [fragment 2]'];
      assert.deepEqual(
        warnings.map((w) => w.filename),
        names,
        mode,
      );
      assert.deepEqual(
        Object.getOwnPropertyNames(filter.sources(result)[origins]),
        names,
      );
      assert.equal(
        Object.hasOwn(filter.sources(result), key),
        Object.hasOwn(filter.sources(nodes[0]), key),
      );
    }
  }
});

test('copies of an allocated missing frame keep the same suffix override', () => {
  for (const lazy of [false, true]) {
    const item = make('img(src=two)');
    const key = item.nodes[0].filename;
    const name = key + ' [fragment 2]';
    const registry = filter.sources(item);
    delete registry[key];
    const table = registry[origins];
    if (lazy)
      Object.defineProperty(table, key, {
        get() {
          assert.fail('source allocation evaluated the origin');
        },
      });
    const assembly = link.assemble(block(make('p First'), item));
    for (const copy of [assembly, walk(assembly, null, {clone: true})]) {
      for (const nodes of [
        [copy, item],
        [item, copy],
      ]) {
        for (const override of ['override', undefined]) {
          const warnings = pg.createWarningCollector();
          const doc = link.resolve(block(...nodes), {
            warnings,
            sources: override === undefined ? undefined : {[name]: override},
          });
          assert.deepEqual(
            warnings.map((w) => [w.filename, w.source]),
            [[name, override ?? '']],
          );
          const retained = filter.sources(doc);
          assert.equal(Object.hasOwn(retained, name), override !== undefined);
          assert.deepEqual(
            Object.getOwnPropertyNames(retained[origins]).sort(),
            [key, name],
          );
        }
      }
    }
  }
});

test('accepted filenames keep independent overrides after their text matches', () => {
  const source = 'img(src=a)';
  const raw = link.assemble(
    block(make(source), make('img(src=b)'), make('img(src=c)')),
  );
  const filenames = (doc) => doc.nodes.map((part) => part.nodes[0].filename);
  const names = filenames(raw);
  const [base, second, third] = names;
  for (const prior of [source, 'p Different']) {
    const accepted = link.assemble(raw, {
      sources: {[second]: prior, [third]: prior},
    });
    assert.deepEqual(filenames(accepted), names);
    for (const input of [accepted, link.assemble(accepted)]) {
      for (const both of [true, false]) {
        let reads = 0;
        const sources = both ? {[base]: 'p A', [second]: ''} : {};
        Object.defineProperty(sources, third, {
          get() {
            assert.equal(this, sources);
            reads++;
            return 'p C';
          },
        });
        const expected = [
          [base, both ? 'p A' : source],
          [second, both ? '' : prior],
          [third, 'p C'],
        ];
        const assembled = link.assemble(input, {sources});
        assert.equal(reads, 0);
        for (const [stage, doc, overlay] of [
          [link.resolve, input, sources],
          [link, input, sources],
          [link.resolve, assembled],
        ]) {
          const warnings = [];
          stage(doc, {sources: overlay, warnings});
          assert.deepEqual(
            warnings.map((w) => [w.filename, w.source]),
            expected,
          );
        }
        const copy = walk(input, null, {clone: true});
        for (const part of copy.nodes) {
          const item = part.nodes[0];
          item.nodes.push(...parseAt(':probe', item.filename).nodes);
        }
        const seen = [];
        filter(
          copy,
          {
            probe: {
              type: 'text',
              filter(_, attrs, {invocation}) {
                seen.push([attrs.filename, invocation.source]);
                return invocation.source;
              },
            },
          },
          {sources},
        );
        assert.deepEqual(seen, expected);
        assert.ok(render(copy).endsWith('p C'));
      }
    }
  }
});

test('an original follows its allocated suffix across an equal base override', () => {
  const text = 'img(src=b)';
  const original = make(text);
  const raw = link.assemble(block(make('img(src=a)'), original));
  const [base, suffix] = raw.nodes.map((part) => part.nodes[0].filename);
  const pair = link.assemble(raw, {sources: {[base]: text}});
  const sources = {[base]: 'p A', [suffix]: 'p B'};
  for (const parts of [
    [pair, original],
    [original, pair],
  ]) {
    const warnings = [];
    link.resolve(block(...parts), {sources, warnings});
    assert.deepEqual(
      warnings.map((w) => [w.filename, w.source]),
      parts.flatMap((part) =>
        part === pair
          ? [
              [base, 'p A'],
              [suffix, 'p B'],
            ]
          : [[suffix, 'p B']],
      ),
    );
  }
});

test('equivalent sources still join across different allocation orders', () => {
  const a = make('img(src=a)');
  const b = make('img(src=b)');
  const first = link.assemble(block(a, b));
  const second = link.assemble(block(b, a));
  const [base, suffix] = first.nodes.map((part) => part.nodes[0].filename);
  for (const parts of [
    [first, second],
    [second, first],
  ]) {
    const warnings = pg.createWarningCollector();
    const doc = link.resolve(block(...parts), {warnings});
    assert.deepEqual(
      warnings.map((w) => [w.filename, w.source]),
      [base, suffix].map((name) => [name, filter.sources(parts[0])[name]]),
    );
    assert.deepEqual(Object.getOwnPropertyNames(filter.sources(doc)), [
      base,
      suffix,
    ]);
  }
});

test('a suffix override joins equal origins and preserves separate origins', () => {
  const parts = ['a', 'b', 'c'].map((id) =>
    link.assemble(block(make('p First'), make('img(src=' + id + ')'))),
  );
  const [base, suffix] = parts[0].nodes.map((part) => part.nodes[0].filename);
  const third = base + ' [fragment 3]';
  filter.sources(parts[2])[origins][suffix] = 'other.pg';
  const origin = (part) => filter.sources(part)[origins][suffix];
  for (const order of [parts, parts.toReversed()]) {
    for (const physical of [false, true]) {
      const sources = {[suffix]: 'p Shared'};
      if (physical)
        load(parseAt('p Shared', suffix), {
          lex,
          parse,
          sources,
          filename: suffix,
          source: 'p Shared',
          canonicalize: (name) => name,
        });
      const doc = link.assemble(block(...order), {sources});
      const warnings = [];
      link.resolve(doc, {warnings});
      assert.deepEqual(
        warnings.map((w) => [w.filename, w.source]),
        order.map((part) => [
          physical || origin(part) === origin(order[0]) ? suffix : third,
          'p Shared',
        ]),
      );
    }
  }
});

test('new entries generated separately in related registries have distinct missing frames', () => {
  const original = make('p Shared');
  const copy = walk(original, null, {clone: true});
  let name;
  for (const part of [original, copy]) {
    const [invocation] = parseAt(':next').nodes;
    part.nodes.push(invocation);
    filter(part, {next: {type: 'pugneum', filter: () => 'img(src=next)'}});
    name = invocation.filename;
    delete filter.sources(part)[name];
  }
  const warnings = pg.createWarningCollector();
  link.resolve(block(original, copy), {warnings});
  assert.deepEqual(
    warnings.map((w) => w.filename),
    [name, name + ' [fragment 2]'],
  );
});

function reuseAllocation(doc, holder, item, expected, images = [expected]) {
  const seen = [];
  const before = item.filename;
  item.nodes.push(...parseAt(':probe', before).nodes);
  holder.nodes.push(...parseAt(':reuse\n:late').nodes);
  let retry = false;
  const run = () =>
    filter(doc, {
      reuse: {type: 'syntax', filter: () => [item]},
      probe: {
        type: 'text',
        filter(_, attrs, {invocation}) {
          assert.equal(attrs.filename, invocation.filename);
          seen.push([attrs.filename, invocation.source]);
          return invocation.source ? 'found' : 'missing';
        },
      },
      late: {
        type: 'text',
        filter() {
          if (!retry) throw Error('late');
          return '';
        },
      },
    });
  assert.throws(run, {code: 'PUGNEUM:FILTER_ERROR', message: /late/});
  assert.equal(item.filename, before);
  retry = true;
  run();
  assert.deepEqual(seen, [expected, expected]);
  const warnings = [];
  link.resolve(doc, {warnings});
  assert.deepEqual(
    warnings.map(({filename, source}) => [filename, source]),
    images,
  );
  assert.ok(render(doc).includes(expected[1] ? 'found' : 'missing'));
}

test('a detached allocation follows the provider accepted at projection', () => {
  const source = 'img(src=x)';
  for (const mode of [
    'unchanged',
    'override',
    'stale',
    'edited',
    'origin',
    'lazy',
    'revised',
  ]) {
    const start = make(source);
    const key = start.nodes[0].filename;
    const before = link.assemble(block(start, parseAt('p First', key)));
    const current = before.nodes[0].nodes[0].filename;
    const registry = filter.sources(before);
    let item = mode === 'stale' && before.nodes[0].nodes.pop();
    const changed = 'p Changed';
    const options = {};
    let reads = 0;
    if (mode === 'override') options.sources = {[current]: changed};
    else if (mode === 'origin') registry[origins][current] = 'other.pg';
    else if (mode === 'lazy') {
      Object.defineProperty(registry, current, {
        get() {
          assert.equal(this, registry);
          reads++;
          return changed;
        },
      });
      Object.defineProperty(registry[origins], current, {
        get() {
          assert.fail('allocation read the origin');
        },
      });
    } else if (mode !== 'unchanged') registry[current] = changed;
    const projected = link.assemble(before, options);
    item ||= projected.nodes[0].nodes.pop();
    if (mode === 'revised') filter.sources(projected)[current] = 'p Later';
    const copy = walk(projected, null, {clone: true});
    const doc = link.assemble(block(copy, parseAt('p Second', current)));
    assert.equal(reads, 0);
    const expected = ['stale', 'revised'].includes(mode)
      ? [current, '']
      : [
          key + ' [fragment 3]',
          ['unchanged', 'origin'].includes(mode) ? source : changed,
        ];
    reuseAllocation(doc, doc.nodes[0].nodes[0], item, expected);
  }
});

test('detachment on either side of a projection checks its accepted frame', () => {
  const source = 'img(src=x)';
  for (const renamed of [false, true]) {
    for (const detachFirst of [true, false]) {
      for (const mode of ['accepted', 'edit', 'origin', 'restored']) {
        const original = make(source);
        const key = original.nodes[0].filename;
        const name = renamed ? key + ' [fragment 2]' : key;
        let item = detachFirst && original.nodes.pop();
        const input = renamed
          ? block(original, parseAt('p Reserve', key))
          : original;
        const doc = link.assemble(input, {sources: {[name]: 'p Accepted'}});
        const holder = renamed ? doc.nodes[0] : doc;
        item ||= holder.nodes.pop();
        const registry = filter.sources(doc);
        if (mode === 'origin') registry[origins][name] = 'other.pg';
        if (mode === 'edit' || mode === 'restored') registry[name] = 'p Later';
        if (mode === 'restored') registry[name] = 'p Accepted';
        const live = mode === 'accepted' || mode === 'restored';
        reuseAllocation(
          doc,
          holder,
          item,
          live ? [name, 'p Accepted'] : [item.filename, ''],
        );
      }
    }
  }
});

test('an unchanged singleton can return to its original publisher', () => {
  const source = 'img(src=x)';
  const original = make(source);
  const image = [original.nodes[0].filename, source];
  const item = link.assemble(original).nodes.pop();
  reuseAllocation(original, original, item, image, [image, image]);
});

test('a singleton projection accepts its provider before the first split', () => {
  const source = 'img(src=x)';
  const changed = 'p Changed';
  for (const index of [1, 0]) {
    for (const mode of ['before', 'after', 'override', 'edit', 'reader']) {
      const original = make(source);
      const key = original.nodes[0].filename;
      const copy = walk(original, null, {clone: true});
      let item = mode === 'before' && copy.nodes.pop();
      let reads = 0;
      const sources = {[key]: changed};
      if (mode === 'reader')
        Object.defineProperty(sources, key, {
          get() {
            assert.equal(this, sources);
            reads++;
            return changed;
          },
        });
      if (mode === 'edit') filter.sources(copy)[key] = changed;
      const accepted = link.assemble(copy, mode === 'edit' ? {} : {sources});
      if (mode !== 'after') item ||= accepted.nodes.pop();
      const branches = index ? [original, accepted] : [accepted, original];
      const doc = link.assemble(block(...branches));
      const holder = doc.nodes[index];
      item ||= holder.nodes.pop();
      assert.equal(reads, 0);
      const images = branches.map((part, i) => [
        i ? key + ' [fragment 2]' : key,
        part === original ? source : changed,
      ]);
      if (mode === 'before') images[index] = images[1 - index];
      reuseAllocation(doc, holder, item, images[index], images);
    }
  }
});

test('independently accepted providers stay distinct across a split', () => {
  for (const index of [0, 1]) {
    for (const reserve of [false, true]) {
      for (const mode of ['after', 'ambiguous', 'before', 'edit', 'reader']) {
        const original = link.assemble(
          block(make('p First'), make('img(src=x)')),
        );
        const key = original.nodes[0].nodes[0].filename;
        const current = original.nodes[1].nodes[0].filename;
        let item = mode === 'ambiguous' && original.nodes[1].nodes.pop();
        const values = index ? ['p A', 'p B'] : ['p B', 'p A'];
        const readers = new Map();
        function get() {
          assert.ok(readers.has(this));
          return readers.get(this);
        }
        const branches = values.map((value) => {
          if (mode === 'edit') {
            const tree = walk(original, null, {clone: true});
            filter.sources(tree)[current] = value;
            return link.assemble(tree);
          }
          const sources = {[current]: value};
          if (mode === 'reader') {
            readers.set(sources, value);
            Object.defineProperty(sources, current, {get});
          }
          return link.assemble(original, {sources});
        });
        if (mode !== 'after') item ||= branches[index].nodes[1].nodes.pop();
        const joined = link.assemble(block(...branches));
        item ||= joined.nodes[index].nodes[1].nodes.pop();
        const doc = reserve
          ? link.assemble(
              block(
                joined,
                parseAt('p Reserve', current),
                parseAt('p Reserve', key + ' [fragment 3]'),
              ),
            )
          : joined;
        const holder = (reserve ? doc.nodes[0] : doc).nodes[index].nodes[1];
        if (mode === 'ambiguous') {
          reuseAllocation(doc, holder, item, [current, '']);
          continue;
        }
        const images = values.map((value, i) => [
          key + ' [fragment ' + ((reserve ? 4 : 2) + i) + ']',
          value,
        ]);
        reuseAllocation(doc, holder, item, images[index], images);
      }
    }
  }
});

test('merging equal overrides preserves both accepted providers on a split', () => {
  const accepted = 'img(src=accepted)';
  const other = 'img(src=other)';
  for (const index of [1, 0]) {
    for (const reverse of [false, true]) {
      const first = link.assemble(block(make('p First'), make('img(src=x)')));
      const key = first.nodes[0].nodes[0].filename;
      const name = first.nodes[1].nodes[0].filename;
      const branches = [0, 1].map(() =>
        link.assemble(first, {sources: {[name]: accepted}}),
      );
      const item = branches[index].nodes[1].nodes.pop();
      const joined = link.assemble(block(...branches));
      const fork = link.assemble(joined, {sources: {[name]: other}});
      const parts = reverse ? [fork, joined] : [joined, fork];
      const doc = link.assemble(block(...parts));
      const images = parts.map((part, i) => [
        i ? key + ' [fragment 3]' : name,
        part === joined ? accepted : other,
      ]);
      const expected = images[reverse ? 1 : 0];
      reuseAllocation(doc, doc, item, expected, [...images, expected]);
    }
  }
});

test('a merged provider still requires a unique live successor', () => {
  for (const mode of ['edited', 'ambiguous', 'unique']) {
    const first = link.assemble(block(make('p First'), make('img(src=x)')));
    const name = first.nodes[1].nodes[0].filename;
    const branches = [0, 1].map(() =>
      link.assemble(first, {sources: {[name]: 'p Accepted'}}),
    );
    branches[0].nodes[1].nodes.pop();
    const item = branches[1].nodes[1].nodes.pop();
    const joined = link.assemble(block(...branches));
    const override = (value) =>
      link.assemble(joined, {sources: {[name]: value}});
    if (mode === 'edited') filter.sources(joined)[name] = 'p Later';
    const doc =
      mode === 'edited'
        ? link.assemble(joined)
        : mode === 'ambiguous'
        ? link.assemble(block(override('p A'), override('p B')))
        : override('p A');
    reuseAllocation(doc, doc, item, [name, mode === 'unique' ? 'p A' : '']);
  }
});

test('the accepted provider outranks sibling overrides in either order', () => {
  for (const reverse of [false, true]) {
    const source = 'img(src=x)';
    const original = link.assemble(block(make('p First'), make(source)));
    const key = original.nodes[0].nodes[0].filename;
    const item = original.nodes[1].nodes.pop();
    const branches = ['p A', 'p B'].map((value) =>
      link.assemble(original, {sources: {[item.filename]: value}}),
    );
    branches.push(original);
    if (reverse) branches.reverse();
    const doc = link.assemble(block(...branches));
    reuseAllocation(doc, doc.nodes[reverse ? 0 : 2].nodes[1], item, [
      key + (reverse ? ' [fragment 2]' : ' [fragment 4]'),
      source,
    ]);
  }
});

test('a restored source and origin outrank other successors in either order', () => {
  const source = 'img(src=A)';
  for (const mode of ['override', 'edit', 'origin', 'lazy', 'ambiguous']) {
    for (const first of mode === 'lazy' ? [false] : [true, false]) {
      for (const reverse of [false, true]) {
        const input = make(source);
        const key = input.nodes[0].filename;
        let reads = 0;
        const sources = {
          get [key]() {
            assert.equal(this, sources);
            reads++;
            return source;
          },
        };
        const options = mode === 'lazy' ? {sources} : {};
        const root = first ? input : link.assemble(input, options);
        const item = root.nodes.pop();
        function project(doc, value, origin) {
          if (mode === 'edit' || mode === 'origin') {
            const copy = walk(doc, null, {clone: true});
            filter.sources(copy)[key] = value;
            if (mode === 'origin') filter.sources(copy)[origins][key] = origin;
            return link.assemble(copy);
          }
          const overlay =
            mode === 'lazy' && value === source ? sources : {[key]: value};
          return link.assemble(doc, {sources: overlay});
        }
        const other = project(
          // A direct edit before the first projection establishes that
          // projection's provider. Edit an already accepted pair here.
          mode === 'edit' || mode === 'origin' ? link.assemble(root) : root,
          mode === 'origin' ? source : 'p B',
          'other.pg',
        );
        const restored = project(other, source, 'host.pg');
        const parts = [restored, other];
        if (mode === 'ambiguous') {
          // The text matches, but this copy still has a different origin.
          filter.sources(restored)[origins][key] = 'other.pg';
          parts.push(project(other, 'p C'));
        }
        if (reverse) parts.reverse();
        const doc = link.assemble(block(...parts));
        assert.equal(reads, 0);
        const expected =
          mode === 'ambiguous'
            ? [key, '']
            : [reverse ? key + ' [fragment 2]' : key, source];
        reuseAllocation(doc, doc, item, expected);
      }
    }
  }
});

test('returning a restored allocation preserves the verified provider', () => {
  const source = 'img(src=x)';
  for (const mode of ['restored', 'exact', 'live', 'edited', 'origin']) {
    for (const copy of [false, true]) {
      const first = link.assemble(make(source));
      let item = first.nodes.pop();
      const key = item.filename;
      const override = 'p Override';
      const edited = 'p Edited';
      const branch = link.assemble(first, {sources: {[key]: override}});
      const registry = filter.sources(branch);
      if (mode === 'origin') registry[origins][key] = 'other.pg';
      else if (mode !== 'live') registry[key] = edited;
      const doc = link.assemble(branch);
      const current = filter.sources(doc);
      if (mode === 'origin') current[origins][key] = 'host.pg';
      if (mode === 'restored') current[key] = override;
      if (mode === 'exact') current[key] = source;
      const expected =
        mode === 'exact' ? source : mode === 'edited' ? '' : override;

      for (let pass = 0; pass < 2; pass++) {
        const [give] = parseAt(':give').nodes;
        doc.nodes = [give];
        const seen = [];
        item.nodes.push(...parseAt(':probe', key).nodes);
        filter(doc, {
          give: {type: 'syntax', filter: () => [item]},
          probe: {
            type: 'text',
            filter(_, attrs, {invocation}) {
              seen.push(invocation.source);
              return '';
            },
          },
        });
        assert.deepEqual(seen, [expected], mode);
        const warnings = [];
        link.resolve(doc, {warnings});
        assert.deepEqual(
          warnings.map((w) => w.source),
          [expected],
          mode,
        );
        item = give.nodes.pop();
        if (copy) item = walk(item, null, {clone: true});
      }
      // The unaccepted edit does not become live on a return to its map.
      if (mode === 'edited') continue;
      current[key] = mode === 'live' ? source : edited;
      reuseAllocation(doc, doc, item, [key, '']);
    }
  }
});

test('reintroduced syntax publishes only its current registry', () => {
  const registry = Symbol.for('pugneum.sourceRegistry');
  for (const split of [true, false]) {
    for (const mode of ['keep', 'remove', 'replace']) {
      const item = make('p First');
      const filename = item.nodes[0].filename;
      const doc = parseAt(
        split ? ':verbatim:first' : ':verbatim:first\n:again',
      );
      const filters = {
        first: {type: 'syntax', filter: () => [item]},
        again: {
          type: 'syntax',
          filter() {
            if (mode === 'remove') delete item[registry];
            if (mode === 'replace')
              Object.defineProperty(item, registry, {
                value: filter.sources(make('p New')),
              });
            item.nodes[0].nodes = parseAt(':probe', filename).nodes;
            return [item];
          },
        },
        probe: {
          type: 'text',
          filter: (_, attrs, {invocation}) => invocation.source || 'missing',
        },
      };
      filter(doc, filters);
      if (split) {
        doc.nodes.push(...parseAt(':again').nodes);
        filter(doc, filters);
      }
      const expected = {keep: 'p First', remove: 'missing', replace: 'p New'};
      assert.equal(doc.nodes[1].nodes[0], item);
      assert.equal(render(doc), '<p>First</p>' + expected[mode]);
    }
  }
});

for (const [label, copy] of [
  ['assembly', link.assemble],
  ['resolution', link.resolve],
  ['linking', link],
]) {
  test(`${label} follows the registration that survives composition`, () => {
    const source = 'mixin local\n  p X';
    for (const mode of ['duplicate', 'overlay', 'inactive', 'physical']) {
      const publisher = make(source);
      const declaration = publisher.nodes[0].nodes.pop();
      const key = declaration.filename;
      const original = filter.sources(publisher);
      let other = make(source);
      const independent = other.nodes[0].nodes.pop();
      if (mode === 'overlay' || mode === 'inactive') publisher.nodes.pop();
      if (mode === 'inactive') {
        other.nodes.pop();
        delete filter.sources(other)[key];
        delete filter.sources(other)[origins][key];
      }
      if (mode === 'physical') {
        other = filter(parseAt(':extra'), {
          extra: {type: 'pugneum', filter: () => 'p Extra'},
        });
        const filename = other.nodes.pop().filename;
        load(parseAt('p File', filename), {
          lex,
          parse,
          sources: original,
          filename,
          source: 'p File',
          canonicalize: (name) => name,
        });
      }
      // Equal generated entries keep the first registration. An inactive
      // overlay replaces it, and a physical file masks a generated origin.
      const input =
        mode === 'duplicate'
          ? block(publisher, other)
          : block(other, publisher);
      const sources = mode === 'duplicate' ? undefined : original;
      const result = copy(input, {sources});
      const active = walk(result, null, {clone: true});
      const retained = filter.sources(active);
      assert.equal(retained[key], source);
      for (const [item, text, expected] of [
        [independent, source, ''],
        [declaration, 'p Changed', ''],
        [declaration, source, source],
      ]) {
        retained[key] = text;
        item.block = parseAt(':probe', key);
        const doc = block(active, item);
        const seen = [];
        filter(doc, {
          probe: {
            type: 'text',
            filter(_, attrs, {invocation}) {
              seen.push([invocation.filename, invocation.source]);
              return invocation.source || 'missing';
            },
          },
        });
        assert.deepEqual(seen, [[key, expected]], mode);
        const warnings = [];
        link.resolve(doc, {filename: 'host.pg', warnings});
        assert.deepEqual(
          warnings.map((w) => [w.filename, w.source]),
          expected ? [[key, source]] : [],
          mode,
        );
      }
    }
  });

  test(`a publisher copied by ${label} can still supply a detached declaration`, () => {
    const source = 'mixin local\n  p X';
    for (const mode of [
      'independent',
      'edited',
      'origin',
      'extra',
      'override',
      'matching',
      'restored',
      'lazy',
      'missing',
      'empty',
      'transitive',
      'related',
    ]) {
      const publisher = make(source);
      const declaration = publisher.nodes[0].nodes.pop();
      const key = declaration.filename;
      const original = filter.sources(publisher);
      let input = publisher;
      if (mode === 'independent') {
        input = make(source);
        input.nodes[0].nodes.pop();
      }
      if (mode === 'missing') delete original[key];
      if (mode === 'empty') original[key] = '';
      let reads = 0;
      if (mode === 'lazy')
        for (const [receiver, value] of [
          [original, source],
          [original[origins], 'host.pg'],
        ])
          Object.defineProperty(receiver, key, {
            get() {
              assert.equal(this, receiver);
              reads++;
              return value;
            },
          });
      if (mode === 'related')
        input = block(input, walk(input, null, {clone: true}));
      const overlay =
        mode === 'override' || mode === 'restored' ? {[key]: 'p Other'} : {};
      let active = copy(input, {sources: overlay});
      if (mode === 'transitive')
        active = link.assemble(walk(active, null, {clone: true}));
      const retained = filter.sources(active);
      assert.notEqual(retained, original);
      assert.equal(reads, 0);
      if (mode === 'edited') retained[key] = 'p Changed';
      if (mode === 'origin') retained[origins][key] = 'other.pg';
      if (mode === 'extra') retained['added.pg'] = 'p Added';
      if (mode === 'restored') retained[key] = source;
      const live = ![
        'independent',
        'edited',
        'origin',
        'extra',
        'override',
      ].includes(mode);
      const frame = live ? original[key] ?? '' : '';
      const doc = block(active, declaration);
      declaration.block = parseAt(':probe', key);
      const seen = [];
      filter(doc, {
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push([invocation.filename, invocation.source]);
            return invocation.source || 'missing';
          },
        },
      });
      assert.deepEqual(seen, [[key, frame]], mode);
      assert.equal(filter.sources(declaration), original);
      const assembled = link.assemble(doc);
      assert.equal(
        filter.sources(assembled.nodes[1]) === filter.sources(assembled),
        live,
        mode,
      );
      for (const stage of [render, link.resolve]) {
        const warnings = [];
        stage(doc, {filename: 'host.pg', warnings});
        assert.deepEqual(
          warnings.map((w) => [w.filename, w.source]),
          live ? [[key, frame]] : [],
          mode,
        );
      }
      doc.nodes.push(...parseAt('+local').nodes);
      for (const tree of [doc, link.resolve(doc)])
        assert.equal(render(tree), frame || 'missing', mode);
    }
  });
}

test('a new generation in a related registry cannot publish an independent declaration', () => {
  for (const missing of [true, false]) {
    const first = make('p First');
    const other = walk(first, null, {clone: true});
    function declare(part) {
      const [node] = parseAt(':next').nodes;
      part.nodes.push(node);
      filter(part, {
        next: {type: 'pugneum', filter: () => 'mixin local\n  p X'},
      });
      if (missing) delete filter.sources(part)[node.filename];
      return node.nodes.pop();
    }
    const item = declare(first);
    declare(other);
    const warnings = [];
    render(block(other, item), {filename: 'host.pg', warnings});
    assert.deepEqual(
      warnings.map((w) => w.source),
      [],
    );
  }
});

test('publisher matching ignores origins superseded by the same physical file', () => {
  const source = 'mixin local\n  p X';
  for (const before of [false, true]) {
    const publisher = make(source);
    const declaration = publisher.nodes[0].nodes.pop();
    publisher.nodes.push(...parseAt(':extra').nodes);
    const physical = 'p File';
    filter(publisher, {extra: {type: 'pugneum', filter: () => physical}});
    const filename = publisher.nodes.pop().filename;
    const original = filter.sources(publisher);
    function replace(sources) {
      load(parseAt(physical, filename), {
        lex,
        parse,
        sources,
        filename,
        source: physical,
        canonicalize: (name) => name,
      });
    }
    if (before) {
      Object.defineProperty(original[origins], filename, {
        get() {
          assert.fail('read superseded origin');
        },
      });
      replace(original);
    }
    const copy = link.assemble(publisher);
    if (!before) replace(filter.sources(copy));
    const warnings = [];
    link.resolve(block(copy, declaration), {filename: 'host.pg', warnings});
    assert.deepEqual(
      warnings.map((w) => w.source),
      before ? [source] : [],
    );
  }
});

test('a physical refresh can restore a match after distinct sources were combined', () => {
  const source = 'mixin local\n  p X';
  for (const reverse of [true, false]) {
    for (const mode of [
      'one',
      'both',
      'copy',
      'late',
      'publish',
      'edited',
      'independent',
    ]) {
      const first = make(source);
      const input = mode === 'independent' ? make(source) : first;
      const other = filter(parseAt(':other'), {
        other: {type: 'pugneum', filter: () => 'p Other'},
      });
      const mixed = link.assemble(block(input, other));
      const filename = mixed.nodes.pop().nodes[0].filename;
      const original = first.nodes[0].nodes.pop();
      const combined = mixed.nodes[0].nodes[0].nodes.pop();
      const declaration = reverse ? combined : original;
      const key = declaration.filename;
      function refresh(root) {
        load(parseAt('p File', filename), {
          lex,
          parse,
          sources: filter.sources(root),
          filename,
          source: 'p File',
          canonicalize: (name) => name,
        });
      }
      if (mode !== 'late') refresh(mixed);
      if (mode !== 'one') refresh(first);
      if (mode === 'edited') filter.sources(mixed)[key] = 'p Changed';
      const publisher = reverse ? first : mixed;
      const active = mode === 'copy' ? link.assemble(publisher) : publisher;
      declaration.block = parseAt(':probe', key);
      // The other contributor can already have failed to match before
      // syntax brings the effective publisher back into the document.
      const publish = mode === 'publish';
      const doc = block(...parseAt(':change').nodes, declaration);
      if (publish) doc.nodes.unshift(other);
      else doc.nodes.push(active);
      const seen = [];
      filter(doc, {
        change: {
          type: 'syntax',
          filter() {
            if (mode === 'late') refresh(mixed);
            return publish ? [active] : [];
          },
        },
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            seen.push(invocation.source);
            return '';
          },
        },
      });
      const live = ['both', 'copy', 'late', 'publish'].includes(mode);
      assert.deepEqual(seen, [live ? source : ''], mode);
      const warnings = [];
      link.resolve(doc, {filename: 'host.pg', warnings});
      assert.deepEqual(
        warnings.map((w) => [w.filename, w.source]),
        live ? [[key, source]] : [],
        mode,
      );
    }
  }
});

test('another registry without generated entries cannot obscure an equivalent publisher', () => {
  const source = 'mixin local\n  p X';
  const active = make(source);
  const declaration = active.nodes[0].nodes.pop();
  const other = make('p Other');
  const registry = filter.sources(other);
  const key = other.nodes.pop().filename;
  delete registry[key];
  delete registry[origins][key];
  for (const nodes of [
    [active, other],
    [other, active],
  ]) {
    for (const extra of [true, false]) {
      if (extra) registry['extra.pg'] = 'p Extra';
      else delete registry['extra.pg'];
      const copy = link.assemble(block(...nodes));
      const warnings = [];
      render(block(copy, declaration), {filename: 'host.pg', warnings});
      assert.deepEqual(
        warnings.map((w) => w.source),
        extra ? [] : [source],
      );
    }
  }
});

test('extending a source map preserves surviving publishers after a refresh', () => {
  const source = 'mixin local\n  p X';
  for (const frozen of [false, true]) {
    for (const mode of ['extra', 'edited', 'independent', 'both', 'lazy']) {
      const first = make(source);
      const declaration = first.nodes[0].nodes.pop();
      const key = declaration.filename;
      const original = filter.sources(first);
      let reads = 0;
      if (mode === 'lazy') {
        for (const [receiver, value] of [
          [original, source],
          [original[origins], 'host.pg'],
        ]) {
          Object.defineProperty(receiver, key, {
            get() {
              assert.equal(this, receiver);
              reads++;
              return value;
            },
          });
        }
      }
      const donor = mode === 'independent' ? make(source) : first;
      const sources = filter.sources(walk(donor, null, {clone: true}));
      if (frozen) Object.freeze(sources);
      const mixed = filter(
        parseAt(':other'),
        {other: {type: 'pugneum', filter: () => 'p Other'}},
        {sources},
      );
      const filename = mixed.nodes.pop().filename;
      assert.equal(Object.hasOwn(sources, filename), !frozen);
      for (const root of mode === 'extra' ? [first] : [first, mixed]) {
        load(parseAt('p File', filename), {
          lex,
          parse,
          sources: filter.sources(root),
          filename,
          source: 'p File',
          canonicalize: (name) => name,
        });
      }
      if (mode === 'edited') filter.sources(mixed)[key] = 'p Edited';
      declaration.block = parseAt(':probe', key);
      const doc = block(mixed, declaration);
      const seen = [];
      filter(doc, {
        probe: {
          type: 'text',
          filter(_, attrs, {invocation}) {
            assert.equal(reads, mode === 'lazy' ? 1 : 0);
            seen.push([attrs.filename, invocation.filename, invocation.source]);
            return invocation.source ? 'ok' : 'missing';
          },
        },
      });
      const live = mode === 'both' || mode === 'lazy';
      assert.deepEqual(seen, [[key, key, live ? source : '']], mode);
      for (const stage of [render, link.resolve]) {
        const warnings = [];
        stage(doc, {filename: 'host.pg', warnings});
        assert.deepEqual(
          warnings.map((w) => [w.code, w.filename, w.source]),
          live ? [['PUGNEUM:UNUSED_MIXIN', key, source]] : [],
          mode,
        );
      }
      doc.nodes.push(...parseAt('+local').nodes);
      for (const tree of [doc, link.resolve(doc)])
        assert.equal(render(tree), live ? 'ok' : 'missing', mode);
    }
  }
});

test('equal independent generations keep both registrations after composition', () => {
  for (const edited of [true, false])
    for (const index of [0, 1]) {
      const source = edited ? 'p Accepted' : 'img(src=x)';
      const branches = ['a', 'b'].map((x) => {
        const original = make(edited ? 'img(src=' + x + ')' : source);
        const name = original.nodes[0].filename;
        return edited
          ? link.assemble(original, {sources: {[name]: source}})
          : link.assemble(original);
      });
      const doc = link.assemble(block(...branches));
      const holder = doc.nodes[index];
      const item = holder.nodes.pop();
      const expected = [item.filename, source];
      reuseAllocation(doc, holder, item, expected, [expected, expected]);
    }
});

test('a noncontributor with an equal name and value stays independent', () => {
  const source = 'img(src=x)';
  const [left, right, foreign] = [0, 1, 2].map(() =>
    link.assemble(make(source)),
  );
  const item = foreign.nodes.pop();
  const doc = link.assemble(block(left, right));
  const second = doc.nodes[1];
  const seen = [];
  item.nodes.push(...parseAt(':probe', item.filename).nodes);
  second.nodes.push(...parseAt(':reuse').nodes);
  filter(doc, {
    reuse: {type: 'syntax', filter: () => [item]},
    probe: {
      type: 'text',
      filter(_, attrs, {invocation}) {
        seen.push(invocation.source);
        return 'done';
      },
    },
  });
  assert.deepEqual(seen, ['']);
  const warnings = [];
  link.resolve(doc, {warnings});
  assert.deepEqual(
    warnings.map((w) => w.source),
    [source, source, ''],
  );
  assert.ok(render(doc).endsWith('done'));
});

test('an unchanged projection also rejects a later unaccepted provider edit', () => {
  const source = 'img(src=x)';
  for (const accepted of ['p Accepted', source, undefined]) {
    for (const kind of ['restore', 'override', 'edit']) {
      const original = make(source);
      const name = original.nodes[0].filename;
      const before = link.assemble(
        original,
        accepted ? {sources: {[name]: accepted}} : {},
      );
      const item = before.nodes.pop();
      let doc = before;
      if (kind === 'override')
        doc = link.assemble(before, {sources: {[name]: 'p Override'}});
      else {
        filter.sources(doc)[name] = 'p Later';
        if (kind === 'restore') filter.sources(doc)[name] = accepted ?? source;
      }
      const expected =
        kind === 'override'
          ? 'p Override'
          : kind === 'restore'
          ? accepted ?? source
          : '';
      reuseAllocation(doc, doc, item, [name, expected]);
    }
  }
});

test('independent registrations follow their shared provider through a split', () => {
  for (const index of [1, 0]) {
    for (const reverse of [false, true]) {
      const source = 'img(src=x)';
      const branches = [0, 1].map(() => link.assemble(make(source)));
      const item = branches[index].nodes.pop();
      const name = item.filename;
      const merged = link.assemble(block(...branches));
      const copy = walk(merged, null, {clone: true});
      const fork = link.assemble(copy, {sources: {[name]: 'p Override'}});
      const parts = reverse ? [fork, copy] : [copy, fork];
      const doc = link.assemble(block(...parts));
      const images = parts.map((part, i) => [
        i ? name + ' [fragment 2]' : name,
        part === copy ? source : 'p Override',
      ]);
      const expected = images[reverse ? 1 : 0];
      reuseAllocation(doc, doc, item, expected, [...images, expected]);
    }
  }
});

for (const field of ['source', 'origin']) {
  test('detached contributors keep their own ' + field + ' history', () => {
    const source = 'img(src=b)';
    for (const before of [false, true]) {
      for (const reverse of [false, true]) {
        for (const index of [0, 1]) {
          for (const mode of ['shared', 'restored', 'override', 'split']) {
            const inputs = [
              make(field === 'source' ? 'img(src=a)' : source),
              make(source),
            ];
            const key = inputs[0].nodes[0].filename;
            const table = (doc) => {
              const registry = filter.sources(doc);
              return field === 'source' ? registry : registry[origins];
            };
            if (field === 'origin') table(inputs[0])[key] = 'old.pg';
            const previous = table(inputs[0])[key];
            const detached = (parts) =>
              parts.map((part) => part.nodes.pop())[index];
            let item = before && detached(inputs);
            const parts = inputs.map((part) => link.assemble(part));
            item ||= detached(parts);
            table(parts[0])[key] = table(parts[1])[key];
            if (reverse) parts.reverse();
            const joined = link.assemble(block(...parts));
            let doc = joined;
            if (mode !== 'shared') {
              const copy = walk(joined, null, {clone: true});
              if (mode === 'restored') {
                table(copy)[key] = previous;
                doc = link.assemble(copy);
              } else {
                const fork = link.assemble(copy, {
                  sources: {[key]: 'p Override'},
                });
                doc =
                  mode === 'split' ? link.assemble(block(copy, fork)) : fork;
              }
            }
            const live = mode === 'restored' ? index === 0 : index === 1;
            const text =
              mode === 'override' ? 'p Override' : filter.sources(doc)[key];
            reuseAllocation(doc, doc, item, [key, live ? text : '']);
          }
        }
      }
    }
  });
}

test('a shared override can return to either contributing allocation', () => {
  for (const index of [1, 0]) {
    const source = 'img(src=accepted)';
    const parts = [make('img(src=a)'), make('img(src=b)')];
    const item = parts.map((part) => part.nodes.pop())[index];
    const key = item.filename;
    const branches = parts.map((part) =>
      link.assemble(part, {sources: {[key]: source}}),
    );
    const doc = link.assemble(block(...branches));
    const [give] = parseAt(':give').nodes;
    doc.nodes.push(give);
    filter(doc, {give: {type: 'syntax', filter: () => [item]}});
    const accepted = walk(give.nodes[0], null, {clone: true});
    const original = branches[index];
    reuseAllocation(original, original, accepted, [key, source]);
  }
});

test('a shared override keeps both registrations before and during composition', () => {
  const source = 'img(src=b)';
  for (const before of [true, false]) {
    for (const reverse of [false, true]) {
      for (const index of [1, 0]) {
        for (const mode of ['equal', 'reader', 'detached']) {
          const parts = [make('img(src=a)'), make(source)];
          const key = parts[index].nodes[0].filename;
          const sources = {[key]: source};
          let reads = 0;
          if (mode === 'reader')
            Object.defineProperty(sources, key, {
              get() {
                assert.equal(this, sources);
                reads++;
                return 'p Shared';
              },
            });
          let item = mode === 'detached' && parts[index].nodes.pop();
          if (reverse) parts.reverse();
          const doc = before
            ? link.assemble(
                block(...parts.map((part) => link.assemble(part, {sources}))),
              )
            : link.assemble(block(...parts), {sources});
          const holder = doc.nodes[reverse ? 1 - index : index];
          item ||= holder.nodes.pop();
          assert.equal(reads, 0);
          const image = [key, mode === 'reader' ? 'p Shared' : source];
          reuseAllocation(doc, holder, item, image, [image, image]);
        }
      }
    }
  }
});

test('a text override preserves each declaration’s authored origin', () => {
  // The first invocation has a generated parent. The second comes from a
  // physical file whose spelling happens to match that parent.
  const local = make('p First');
  const name = local.nodes[0].filename;
  local.nodes = parseAt(':decl', name).nodes;
  const other = parseAt(':decl', name);
  const emit = (mixin) => ({
    decl: {type: 'pugneum', filter: () => 'mixin ' + mixin + '\n  p Hi'},
  });
  filter(local, emit('local'));
  filter(other, emit('other'));
  const key = local.nodes[0].filename;
  assert.equal(other.nodes[0].filename, key);
  for (const doc of [block(local, other), block(other, local)]) {
    let reads = 0;
    const sources = {
      get [key]() {
        assert.equal(this, sources);
        reads++;
        return 'p Shared';
      },
    };
    const assembled = link.assemble(doc, {sources});
    assert.equal(reads, 0);
    for (const stage of [link.resolve, render]) {
      for (const [tree, overlay] of [
        [doc, undefined],
        [doc, sources],
        [assembled, undefined],
        [walk(assembled, null, {clone: true}), undefined],
      ]) {
        const warnings = [];
        stage(tree, {warnings, filename: 'host.pg', sources: overlay});
        assert.deepEqual(
          warnings.map((w) => [w.msg, w.source]),
          [
            [
              "Mixin 'local' is defined but never called",
              tree === doc && !overlay ? 'mixin local\n  p Hi' : 'p Shared',
            ],
          ],
        );
      }
    }
  }
});

test('a shared override keeps distinct origins and their own registrations', () => {
  for (const index of [0, 1]) {
    const parts = [make('img(src=a)'), make('img(src=b)')];
    const key = parts[0].nodes[0].filename;
    filter.sources(parts[index])[origins][key] = 'other.pg';
    const source = 'p Shared';
    const doc = link.assemble(block(...parts), {sources: {[key]: source}});
    const holder = doc.nodes[index];
    const expected = [
      [key, source],
      [key + ' [fragment 2]', source],
    ];
    reuseAllocation(doc, holder, holder.nodes.pop(), expected[index], expected);
  }
});

test('a shared override respects physical masks and noncontributors', () => {
  const source = 'img(src=b)';
  for (const mode of ['physical', 'foreign']) {
    const parts = [make('img(src=a)'), make(source)];
    const key = parts[0].nodes[0].filename;
    const sources = {[key]: source};
    if (mode === 'physical')
      load(parseAt('p Physical', key), {
        lex,
        parse,
        sources,
        filename: key,
        source: 'p Physical',
        canonicalize: (name) => name,
      });
    const doc = link.assemble(block(...parts), {sources});
    const holder = doc.nodes[1];
    const item =
      mode === 'foreign' ? make(source).nodes.pop() : holder.nodes.pop();
    const physical = mode === 'physical';
    const image = physical
      ? [key, 'p Physical']
      : [key + ' [fragment 2]', source];
    const returned = physical ? image : [key, ''];
    const others = mode === 'foreign' ? [image, image] : [image];
    reuseAllocation(doc, holder, item, returned, [...others, returned]);
  }
});

test('a manual rename cannot claim a new or former allocation', () => {
  const source = 'img(src=x)';
  for (const reserve of [false, true]) {
    for (const manual of [false, true]) {
      const original = make(source);
      const item = original.nodes.pop();
      const key = item.filename;
      const suffix = key + ' [fragment 2]';
      const first = link.assemble(block(make('p First'), original));
      const doc = reserve
        ? link.assemble(block(first, parseAt('p Reserve', suffix)))
        : first;
      if (manual) {
        item.filename = suffix;
        item.nodes = parseAt(source, suffix).nodes;
      }
      const name = reserve ? key + ' [fragment 3]' : suffix;
      reuseAllocation(doc, doc, item, manual ? [suffix, ''] : [name, source]);
    }
  }
});

for (const stage of [
  'direct',
  'clone',
  'assemble',
  'resolve',
  'link',
  'shared',
  'filter',
  'reserved',
]) {
  test('a sibling name must be assigned before reuse after ' + stage, () => {
    const source = 'img(src=x)';
    const override = 'p Different';
    for (const index of [0, 1]) {
      for (const manual of [false, true]) {
        const first = link.assemble(make(source));
        const key = first.nodes[0].filename;
        const second = link.assemble(first, {sources: {[key]: override}});
        const joined = link.assemble(block(first, second));
        const items = joined.nodes.splice(0).map((part) => part.nodes.pop());
        const current = items[index];
        if (manual) {
          current.filename = items[1 - index].filename;
          current.nodes = parseAt(source, current.filename).nodes;
        }
        joined.nodes.push(current);
        let doc = joined;
        if (stage === 'clone') doc = walk(joined, null, {clone: true});
        if (stage === 'assemble') doc = link.assemble(joined);
        if (stage === 'resolve') doc = link.resolve(joined);
        if (stage === 'link') doc = link(joined);
        if (stage === 'reserved')
          doc = link.assemble(
            block(joined, parseAt('p Reserve', current.filename)),
          );
        if (stage === 'filter') {
          joined.nodes.push(...parseAt(':more').nodes);
          filter(
            joined,
            {more: {type: 'pugneum', filter: () => ''}},
            {sources: {}},
          );
        }
        if (stage === 'shared') {
          // A shared declaration body receives its filename at expansion.
          const [a, b, call] = parseAt(
            'mixin a\n  p A\nmixin b\n  p B\n+a',
          ).nodes;
          a.block = b.block = block(current);
          joined.nodes = [a, b, call, make('p Force')];
          doc = link.resolve(joined);
        }
        const item = (stage === 'reserved' ? doc.nodes[0] : doc).nodes.shift();
        const name =
          stage === 'reserved' ? key + ' [fragment 3]' : current.filename;
        assert.equal(item.filename, name);
        reuseAllocation(doc, doc, item, [
          name,
          manual ? '' : index ? override : source,
        ]);
      }
    }
  });
}

test('a manual rename before the first projection cannot claim a sibling', () => {
  const source = 'img(src=x)';
  const original = make(source);
  const item = original.nodes[0];
  const key = item.filename;
  const fork = link.assemble(original, {sources: {[key]: 'p Changed'}});
  fork.nodes.pop();
  item.filename = key + ' [fragment 2]';
  item.nodes = parseAt(source, item.filename).nodes;
  const doc = link.assemble(block(original, fork));
  reuseAllocation(doc, doc, doc.nodes[0].nodes.pop(), [item.filename, '']);
});

test('a projected Block can return to its verified original publisher', () => {
  const source = 'img(src=x)';
  for (const renamed of [true, false]) {
    for (const mode of [
      'return',
      'clone',
      'edit',
      'origin',
      'foreign',
      'manual',
      'override',
    ]) {
      const original = make(source);
      const key = original.nodes[0].filename;
      const name = renamed ? key + ' [fragment 2]' : key;
      const input = renamed ? block(make('p First'), original) : original;
      const projected = link.assemble(input, {
        sources: mode === 'override' ? {[name]: 'p Different'} : undefined,
      });
      let item = (renamed ? projected.nodes[1] : projected).nodes.pop();
      assert.equal(item.filename, name);
      if (mode === 'clone') item = walk(item, null, {clone: true});
      if (mode === 'manual') {
        item.filename = renamed ? key : 'manual.pg';
        item.nodes = parseAt(source, item.filename).nodes;
      }
      const doc = mode === 'foreign' ? make(source) : original;
      doc.nodes.pop();
      if (mode === 'edit') filter.sources(doc)[key] = 'p Edited';
      if (mode === 'origin') filter.sources(doc)[origins][key] = 'other.pg';
      const live = mode === 'return' || mode === 'clone';
      const expected = live ? [key, source] : [item.filename, ''];
      reuseAllocation(doc, doc, item, expected);
      const [accepted] = doc.nodes[0].nodes;
      for (const node of [
        accepted,
        ...accepted.nodes,
        accepted.nodes[0].attrs[0],
      ])
        assert.equal(node.filename, expected[0], mode);
    }
  }
});
