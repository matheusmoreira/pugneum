'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const lex = require('pugneum-lexer');
const parse = require('pugneum-parser');
const pg = require('../');

const definitions = 'references\n  r /r\n';

function render(s, defs = definitions) {
  if (!s) return '';
  return pg.render(defs + 'p ' + s, {warnings: []}).slice(3, -4);
}
function check(s, end, html, defs = definitions) {
  assert.equal(parse.scanInlineGroup(s, 0), end, s);
  assert.equal(parse.prepareInlineText(s).scanInlineGroup(0), end, s);
  const raw = lex('p 🚲 ' + s);
  const tokens = parse.expandInline(raw);
  assert.deepEqual(parse(raw), parse(tokens), s);
  assert.equal(render(s, defs), html, s);
  return tokens;
}

test('an escaped bracket opener prints only its two characters', () => {
  for (const sigil of ['@', '!', '^']) {
    const open = sigil + '[',
      escaped = '\\' + open;
    assert.equal(render(escaped), open);
    for (const tail of ['', ' and more]', ' *(rich)]']) {
      const first = '@[r ' + escaped + 'example]';
      const tokens = check(
        first + tail,
        first.length,
        '<a href="/r">' + open + 'example</a>' + render(tail),
      );
      assert.equal(
        tokens.find((t) => t.type === 'end-ref-link').loc.start.column,
        'p 🚲 '.length + first.length,
      );
      const image = '![r ' + escaped + 'example]';
      check(
        image + tail,
        image.length,
        '<img src="/r" alt="' + open + 'example">' + render(tail),
      );
    }
    for (const [start, end] of [
      ['*(', 'strong'],
      ['~(', 'del'],
    ]) {
      const first = start + escaped + ')';
      check(
        first + '] next)',
        first.length,
        '<' + end + '>' + open + '</' + end + '>] next)',
      );
      const whole = start + escaped + '\\)] next)';
      check(
        whole,
        whole.length,
        '<' + end + '>' + open + ')] next</' + end + '>',
      );
    }
    // The text between two explicit escapes still has its usual grammar.
    const label = '@[r ' + escaped + ' *(rich)\\] end]';
    check(
      label,
      label.length,
      '<a href="/r">' + open + ' <strong>rich</strong>] end</a>',
    );
    const img = '![r ' + escaped + ' *(literal)\\] end]';
    check(img, img.length, '<img src="/r" alt="' + open + ' *(literal)] end">');
  }
});

test('the first unescaped closing bracket ends a reference name', () => {
  const defs =
    'references\n  doc@[x /short\n  doc@[x] /long\n  doc*(x /paren\n  doc]x /bracket\n  doc\\ /slash\n';
  for (const sigil of ['@', '!']) {
    for (const [spelling, name, path] of [
      ['doc@[x', 'doc@[x', '/short'],
      ['doc@[x\\]', 'doc@[x]', '/long'],
      ['doc*(x', 'doc*(x', '/paren'],
      ['doc\\]x', 'doc]x', '/bracket'],
      ['doc\\\\', 'doc\\', '/slash'],
    ]) {
      const item = sigil + '[' + spelling + ']';
      const html =
        sigil === '@'
          ? '<a href="' + path + '">' + name + '</a>'
          : '<img src="' + path + '" alt="">';
      for (const tail of [' more]', ') plain]', ']', ' *(x])']) {
        const tokens = check(
          item + tail,
          item.length,
          html + render(tail),
          defs,
        );
        const start = tokens.find((t) => t.type.startsWith('start-ref-'));
        const end = tokens.find((t) => t.type.startsWith('end-ref-'));
        assert.equal(start.val, name, item);
        assert.equal(end.loc.start.column, 'p 🚲 '.length + item.length);
      }
    }
    const full = sigil + '[doc@[x\\] label](title="]")';
    check(
      full,
      full.length,
      sigil === '@'
        ? '<a href="/long" title="]">label</a>'
        : '<img src="/long" alt="label" title="]">',
      defs,
    );
  }
});

test('literal openers leave the next complete group and table cell alone', () => {
  const a = '@[r *(\\@[)](title=")")';
  const left = '<a href="/r" title=")"><strong>@[</strong></a>';
  for (const [b, right] of [
    ['*(\\@[)])', '<strong>@[</strong>])'],
    ['*(\\@[\\)])', '<strong>@[)]</strong>'],
    ['@[r *(\\@[\\)])]', '<a href="/r"><strong>@[)]</strong></a>'],
  ]) {
    for (const gap of ['', ' ', ' | '])
      check(a + gap + b, a.length, left + gap + right);
    assert.equal(
      pg.render(definitions + ':table\n  |' + a + '|' + b + '|'),
      '<table><tbody><tr><td>' +
        left +
        '</td><td>' +
        right +
        '</td></tr></tbody></table>',
    );
    assert.equal(
      pg.render(definitions + 'p.\r\n  ' + a + '\r\n  ' + b),
      '<p>' + left + '\n' + right + '</p>',
    );
  }
});

test('escaping a closer preserves the title and the physical location of the label', () => {
  const term = '?(\\@[\\)] t)';
  const word = '<abbr title="t">@[)]</abbr>';
  const label = '@[r ' + term + ' ' + term + '](title="T")';
  const html = '<a href="/r" title="T">' + word + ' ' + word + '</a>';
  check(label, label.length, html);
  const source =
    definitions + 'p.\r\n  @[r ' + term + '\r\n  ' + term + '](title="T")';
  assert.equal(pg.render(source), '<p>' + html + '</p>');
  const raw = lex(source),
    tokens = parse.expandInline(raw);
  assert.deepEqual(parse(raw), parse(tokens));
  assert.deepEqual(tokens.find((t) => t.type === 'end-ref-link').loc.start, {
    line: 5,
    column: 3 + term.length,
  });
  const short = '?(\\@[)';
  check(short + '] t)', short.length, '<abbr>@[</abbr>] t)');
});

test('literal openers cannot hide errors in actual expressions', () => {
  for (const [prefix, code] of [
    ['@[r \\@[x\\]', 'NO_END_BRACKET'],
    ['*(\\@[\\)]', 'NO_END_BRACKET'],
    ['![r \\@[x] #(i(a A) ![r \\@[x] ])', 'DUPLICATE_ATTRIBUTE'],
    ['@[r \\@[x] #(i(a A) just text)', 'DUPLICATE_ATTRIBUTE'],
  ]) {
    assert.throws(() => render(prefix), {code: 'PUGNEUM:' + code}, prefix);
  }
  const s = '![r \\@[x\\] #(i(a A) literal)]';
  check(s, s.length, '<img src="/r" alt="@[x] #(i(a A) literal)">');
});

// An independent model for short strings with one enclosing delimiter.
// No atom can introduce a live child. Escaped text consumes itself and
// cannot change the depth. Extending the suffix cannot move a known end.
test('literal atom sequences obey the same delimiter rule in every prefix', () => {
  const atoms = [
    '\\@[',
    '\\![',
    '\\^[',
    '\\\\',
    '(',
    ')',
    ']',
    '\\)',
    '\\]',
    'x',
  ];
  for (const head of ['@[r ', '![r ', '*(', '~(']) {
    const bracket = head.endsWith(' ');
    for (const x of atoms)
      for (const y of atoms)
        for (const z of atoms) {
          let s = head,
            depth = 1,
            end = -1;
          for (const atom of [x, y, z, ']', ')', ')', ')', ')']) {
            s += atom;
            if (end !== -1) continue;
            if (bracket) {
              if (atom === ']') end = s.length;
            } else if (atom === '(') depth++;
            else if (atom === ')' && --depth === 0) end = s.length;
          }
          // A list immediately after a reference belongs to the reference.
          if (bracket && s[end] === '(') continue;
          assert.equal(parse.scanInlineGroup(s, 0), end, s);
          assert.equal(parse.prepareInlineText(s).scanInlineGroup(0), end, s);
        }
  }
});

// Count source units examined by field searches. A run of adjacent terms
// shares one separator. Reading each remaining suffix would be quadratic.
test('adjacent unquoted resources and terms search linear source volume', () => {
  for (const [group, kind] of [
    ['@(u)', 'a'],
    ['!(p)', 'img'],
    ['?(t)', 'abbr'],
    ['?(*(i))', 'abbr'],
  ])
    for (const wrapper of [false, true])
      for (const gap of ['', ' ']) {
        const count = 256;
        const run = (group.repeat(count / 2) + gap).repeat(2);
        const source =
          'p ' + (wrapper ? '*(' + run + ')' : run) + ' ?("word" title)';
        const raw = lex(source);
        const search = String.prototype.search;
        let searched = 0,
          tokens;
        String.prototype.search = function () {
          const at = Reflect.apply(search, this, arguments);
          searched += at < 0 ? this.length : at + 1;
          return at;
        };
        try {
          tokens = parse.expandInline(raw);
        } finally {
          String.prototype.search = search;
        }
        const tags = tokens.filter((t) => t.type === 'tag' && t.val === kind);
        assert.equal(tags.length, count + Number(kind === 'abbr'));
        assert.equal(tags[0].loc.start.column, wrapper ? 7 : 5);
        assert.equal(
          tags[count - 1].loc.start.column,
          tags[0].loc.start.column + (count - 1) * group.length + gap.length,
        );
        assert.equal(tokens.at(-1).loc.start.column, source.length + 1);
        assert.ok(
          searched <= source.length * 4,
          group +
            ' searched ' +
            searched +
            ' units for ' +
            source.length +
            ' source units',
        );
      }
});

test('a generated marker cannot swallow a malformed sibling in prose', () => {
  for (const tag of [
    '#(i(a A) !(p))',
    '#(b: i(a A) text)',
    '#(i(a A) ![r])',
    '*(#(i(a A)))',
  ]) {
    for (const prefix of ['', '🚲 #{x} ', '*(ok) ']) {
      const item = prefix + '#{!(} ' + tag + ' )';
      const view = parse.prepareInlineText(item);
      assert.equal(
        view.scanProtectedMarker(prefix.length),
        prefix.length + '#{!(}'.length,
      );
      assert.equal(view.scanProtectedMarker(prefix.length + 1), -1);
      const where = view.text.indexOf('A');
      assert.equal(parse.escapeInlineInterpolations(view.text), view.text);
      const raw = lex('p ' + view.text);
      for (const stream of [raw, parse.expandInline(raw)])
        assert.throws(
          () => parse(stream),
          {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE', column: where + 3},
          item,
        );
      for (const body of [
        'caption ' + item + '\n  | ok |',
        '| "' + item + '" | next |',
        '| ' + item + ' | next |',
      ])
        assert.throws(
          () => pg.render(definitions + ':table\n  ' + body, {warnings: []}),
          {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'},
          body,
        );
    }
  }
});

test('generated diagnostics use the parser for every active shorthand', () => {
  for (const [child, reason] of [
    ['!(p)(a A)', 'DUPLICATE_ATTRIBUTE'],
    ['![r](a A)', 'DUPLICATE_ATTRIBUTE'],
    ['@[r](a A)', 'DUPLICATE_ATTRIBUTE'],
    ['!(p)(src=dup)', 'DUPLICATE_ATTRIBUTE'],
    ['![r](src=dup)', 'DUPLICATE_ATTRIBUTE'],
    ['!(p)(a="x"b)', 'MALFORMED_ATTRIBUTE'],
    ['!()', 'INVALID_IMAGE'],
    ['@()', 'INVALID_LINK'],
    ['^[]', 'INVALID_FOOTNOTE_REF'],
    ['@[]', 'INVALID_REF_LINK'],
    ['![]', 'INVALID_REF_IMAGE'],
    ['#(+show().extra)', 'UNSUPPORTED_MIXIN_CALL_ATTRIBUTES'],
  ]) {
    const error = {code: 'PUGNEUM:' + reason};
    assert.throws(() => parse(lex('p ' + child)), error, child);
    for (const [open, close] of [
      ['*(', ')'],
      ['#(b ', ')'],
      ['@(url ', ')'],
      ['*(~(', '))'],
    ]) {
      const item = open + '#{!(} ' + child + ' )' + close;
      const view = parse.prepareInlineText(item);
      // The marker opens nothing in the authored diagnostic. The last
      // parenthesis follows the wrapper and remains plain prose.
      assert.equal(parse.scanInlineGroup(item, 0), item.length - 1, item);
      assert.equal(view.scanInlineGroup(0), item.length - 1, item);
      assert.equal(
        parse.escapeInlineInterpolations(view.text),
        view.text,
        item,
      );
      assert.throws(() => parse(lex('p ' + view.text)), error, item);
      for (const body of [
        '| ' + item + ' | next |',
        'caption ' + item + '\n  | ok |',
      ])
        assert.throws(
          () => pg.render(definitions + ':table\n  ' + body, {warnings: []}),
          error,
          body,
        );
    }
  }
});

test('generated diagnostics leave independent punctuation and data alone', () => {
  const invalid = '#(i(a A) !(p))';
  for (const part of ['*(#{(}x)|y)', '#{!(} ok )', '?()']) {
    const prepared = parse.escapeInlineInterpolations(part);
    assert.equal(
      parse.prepareInlineText(part).scanProtectedMarker(part.indexOf('#{')),
      -1,
    );
    for (const rest of [invalid, '!(p)(a A)']) {
      assert.equal(
        parse.escapeInlineInterpolations(part + ' ' + rest),
        prepared + ' ' + rest,
      );
      assert.equal(
        parse.escapeInlineInterpolations(rest + ' ' + part),
        rest + ' ' + prepared,
      );
    }
  }
  for (const data of [
    '!(s ' + invalid + ')',
    '?(a !(p)(a A))',
    '`(!(p)(a A))',
    '#(b ok)',
    '!(p)',
  ]) {
    const item = '*(#{!(} ' + data + ' ))';
    const text = item.replace('#{', '\\#{');
    assert.equal(parse.escapeInlineInterpolations(item), text, item);
    assert.equal(
      pg.render(':table\n  | ' + item + ' | next |', {warnings: []}),
      '<table><tbody><tr><td>' +
        render(text) +
        '</td><td>next</td></tr></tbody></table>',
      item,
    );
  }
});

test('an earlier generated expression keeps its own marker punctuation', () => {
  const valid = '#{!(} ok )';
  const hidden = '#{!(} !(p)(a A) )';
  const earlier = parse.escapeInlineInterpolations(valid);
  const input = valid + ' ' + hidden;
  const view = parse.prepareInlineText(input);
  assert.equal(
    view.text,
    earlier + ' ' + parse.escapeInlineInterpolations(hidden),
  );
  assert.equal(view.scanProtectedMarker(0), -1);
  assert.equal(
    view.scanProtectedMarker(valid.length + 1),
    valid.length + 1 + '#{!(}'.length,
  );
  assert.throws(() => parse(lex('p ' + view.text)), {
    code: 'PUGNEUM:DUPLICATE_ATTRIBUTE',
  });
});

test('an invalid variable used as literal text can be a complete colon child', () => {
  for (const child of ['#(i: #{x1})', '#(i: #{})', '#(i: #{v})']) {
    const item = '#{!(} ' + child + ' )';
    const view = parse.prepareInlineText(item);
    assert.equal(view.scanProtectedMarker(0), -1, item);
    assert.equal(
      render(view.text),
      '#{<img src="}" alt="' + child + ' ">',
      item,
    );
  }
});

test('pending literal punctuation cannot replace an element error with a row error', () => {
  for (const [element, code] of [
    ['#(i(a A) !(p))', 'PUGNEUM:DUPLICATE_ATTRIBUTE'],
    ['!(p)(a A)', 'PUGNEUM:DUPLICATE_ATTRIBUTE'],
    ['#(+show().extra)', 'PUGNEUM:UNSUPPORTED_MIXIN_CALL_ATTRIBUTES'],
    ['#(i#a#b)', 'PUGNEUM:DUPLICATE_ID'],
  ])
    for (const before of ['', '*(a) ', '🚲 #{v} ']) {
      const body = before + '#{(} ' + element + ' )';
      for (const sep of ['|', '│']) {
        const row = [sep, body, sep, 'next', sep].join(' ');
        assert.throws(
          () => pg.render(':table\n  ' + row, {warnings: []}),
          {code},
          row,
        );
      }
    }
});

test('table argument quoting preserves a quoted abbreviation term', () => {
  const define = 'mixin show(x)\n  b #{x}\n';
  for (const quote of ["'", '"'])
    for (const [before, after, tag] of [
      ['', '', ''],
      ['*(', ')', 'strong'],
      ['#(i ', ')', 'i'],
    ])
      for (const count of [0, 1, 2, 3]) {
        const value = 'a' + '\\'.repeat(count) + '#{x}';
        const visible = 'a' + '\\'.repeat(Math.floor(count / 2)) + '#{x}';
        const item =
          '?(' +
          quote +
          before +
          '#(+show(' +
          value +
          '))' +
          after +
          quote +
          ' title|end)';
        const child = '<b>' + visible + '</b>';
        const html =
          '<abbr title="title|end">' +
          (tag ? '<' + tag + '>' + child + '</' + tag + '>' : child) +
          '</abbr>';
        assert.equal(parse.scanInlineGroup(item, 0), item.length, item);
        const view = parse.prepareInlineText(item);
        assert.equal(view.scanInlineGroup(0), item.length, item);
        assert.equal(parse.prepareInlineText(view.text).text, view.text, item);
        const raw = lex(define + 'p ' + view.text);
        assert.deepEqual(parse(raw), parse(parse.expandInline(raw)));
        assert.equal(
          pg.render(define + 'p ' + view.text),
          '<p>' + html + '</p>',
          item,
        );
        const table =
          ':table\n  caption ' + item + '\n  | ' + item + ' | next |';
        const expected =
          '<table><caption>' +
          html +
          '</caption><tbody><tr><td>' +
          html +
          '</td><td>next</td></tr></tbody></table>';
        for (const source of [
          table,
          'mixin outer(x)\n  ' +
            table.replaceAll('\n', '\n  ') +
            '\n+outer(Bound)',
        ])
          assert.equal(pg.render(define + source), expected, source);
      }
});

test('children keep matching quotes inside a rich abbreviation term', () => {
  const define = definitions + 'mixin show(x)\n  b #{x}\n';
  for (const q of ["'", '"']) {
    const quoted = q + 'hello | world' + q;
    const term = (s) => '?(' + q + s + q + ' title)';
    const wrap = (s) => '<abbr title="title">' + s + '</abbr>';
    const call = '#(+show(' + quoted + '))';
    for (const [source, html] of [
      [call, '<b>hello | world</b>'],
      ['#(i(title=' + quoted + ') body)', '<i title="hello | world">body</i>'],
      ['@(' + q + '/hello' + q + ' text)', '<a href="/hello">text</a>'],
      [
        '!(p)(title=' + quoted + ')',
        '<img src="p" alt="" title="hello | world">',
      ],
      [
        '@[r text](title=' + quoted + ')',
        '<a href="/r" title="hello | world">text</a>',
      ],
      ['`(' + quoted + ')', '<code>' + quoted + '</code>'],
      ['*(' + quoted + ')', '<strong>' + quoted + '</strong>'],
      [term(call), wrap('<b>hello | world</b>')],
    ]) {
      const item = term(source);
      for (const [outer, expected] of [
        [item, wrap(html)],
        ['*(' + item + ')', '<strong>' + wrap(html) + '</strong>'],
        [term(item), wrap(wrap(html))],
      ]) {
        const input = outer + ' *(next)';
        assert.equal(parse.scanInlineGroup(input, 0), outer.length, input);
        assert.equal(
          parse.prepareInlineText(input).scanInlineGroup(0),
          outer.length,
          input,
        );
        const raw = lex(define + 'p ' + input);
        const expanded = parse.expandInline(raw);
        assert.deepEqual(parse(raw), parse(expanded));
        assert.equal(
          pg.render(define + 'p ' + input),
          '<p>' + expected + ' <strong>next</strong></p>',
          input,
        );
        assert.equal(
          pg.render(define + ':table\n  | ' + outer + ' | next |'),
          '<table><tbody><tr><td>' +
            expected +
            '</td><td>next</td></tr></tbody></table>',
          outer,
        );
      }
    }
    const incomplete = '?(' + q + call + ' title)';
    assert.equal(parse.scanInlineGroup(incomplete, 0), -1, incomplete);
    assert.throws(
      () => parse(lex('p ' + incomplete)),
      {code: 'PUGNEUM:INVALID_ABBR'},
      incomplete,
    );
  }
});

test('a quoted term can contain both quote styles after generation', () => {
  const defs = 'mixin show(x)\n  b #{x}\n';
  const call = '#(+show(#{x}))';
  for (const [a, b] of [
    ["'", '"'],
    ['"', "'"],
  ]) {
    const term = '?(' + a + '?(' + b + call + b + ' inner)' + a + ' outer)';
    const html =
      '<abbr title="outer"><abbr title="inner"><b>#{x}</b></abbr></abbr>';
    const prefix = '🚲 #{v} ';
    const view = parse.prepareInlineText(prefix + term + ' *(x)');
    assert.equal(
      view.scanInlineGroup(prefix.length),
      prefix.length + term.length,
      term,
    );
    assert.equal(pg.render(defs + 'p ' + term), '<p>' + html + '</p>', term);
    const first = term.replace(' inner)', '\r\n     inner)');
    const body = defs + 'p.\r\n  ' + first + '\r\n  Done';
    assert.equal(pg.render(body), '<p>' + html + '\nDone</p>', body);
    assert.equal(
      pg.render(defs + ':table\n  | ' + term + ' | next |'),
      '<table><tbody><tr><td>' +
        html +
        '</td><td>next</td></tr></tbody></table>',
      term,
    );
  }
});

test('a title brace cannot finish a marker inside the visible term', () => {
  for (const quote of ['"', "'"])
    for (const prefix of ['', 'escaped \\' + quote + ' '])
      for (const title of ['}title', 'caption }']) {
        const item = '?(' + quote + prefix + '#{x' + quote + ' ' + title + ')';
        const view = parse.prepareInlineText(item);
        assert.equal(parse.scanInlineGroup(item, 0), item.length, item);
        assert.equal(view.scanInlineGroup(0), item.length, item);
        assert.equal(view.text, item.replace('#{', '\\#{'), item);
        assert.throws(() => parse(lex('p ' + item)), {
          code: 'PUGNEUM:NO_END_BRACKET',
        });
        const html =
          '<abbr title="' +
          title +
          '">' +
          prefix.replace('\\', '') +
          '#{x</abbr>';
        assert.equal(
          pg.render(':table\n  | ' + item + ' | next |'),
          '<table><tbody><tr><td>' +
            html +
            '</td><td>next</td></tr></tbody></table>',
          item,
        );
      }
});

test('a missing quoted term reports the abbreviation field', () => {
  assert.throws(
    () => parse(lex('p ?("word)')),
    (error) => {
      assert.equal(error.code, 'PUGNEUM:INVALID_ABBR');
      assert.match(error.msg, /term/);
      assert.doesNotMatch(error.msg, /URL/);
      return true;
    },
  );
});

test('generated literal bindings introduce no whitespace inside an abbreviation word', () => {
  for (const marker of ['#{v}', '#{}', '#{x1}']) {
    for (const [before, after, left, right] of [
      ['', '', '', ''],
      ['*(', ')', '<strong>', '</strong>'],
    ]) {
      for (const quote of ['', '"', "'"]) {
        const head = '?(' + quote + before + '#(b';
        const tail = ')' + after + quote + ' title)';
        const input = head + marker + tail;
        const expected = head + '|\\' + marker + tail;
        const html =
          '<abbr title="title">' +
          left +
          '<b>' +
          marker +
          '</b>' +
          right +
          '</abbr>';
        const view = parse.prepareInlineText(input);
        assert.equal(parse.scanInlineGroup(input, 0), input.length, input);
        assert.equal(view.scanInlineGroup(0), input.length, input);
        assert.equal(view.text, expected, input);
        assert.equal(
          parse.escapeInlineInterpolations(expected),
          expected,
          input,
        );
        const raw = lex('p ' + expected);
        assert.deepEqual(parse(raw), parse(parse.expandInline(raw)), input);
        assert.equal(pg.render('p ' + expected), '<p>' + html + '</p>', input);
        assert.equal(
          pg.render(
            ':table\n  caption ' + input + '\n  | ' + input + ' | next |',
          ),
          '<table><caption>' +
            html +
            '</caption><tbody><tr><td>' +
            html +
            '</td><td>next</td></tr></tbody></table>',
          input,
        );
      }
    }
  }
});

test('only the expression containing a marker can settle its punctuation', () => {
  const error = {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'};
  const earlier = '*(#{(}x)|y)';
  const done = '*(\\#{(}x)|y)';
  for (const marker of ['#{(}', '#{x[}']) {
    const protectedText = marker === '#{(}' ? '\\#{\\(}' : '\\#{x\\[}';
    for (const before of ['', earlier + ' ']) {
      for (const between of ['*(ok)', '@(url ok) #(i body)', earlier]) {
        const tail = ' ' + between + ' !(p)(a A) )';
        const body = before + marker + tail;
        const view = parse.prepareInlineText(body);
        assert.equal(
          view.scanProtectedMarker(before.length),
          before.length + marker.length,
          body,
        );
        if (before) {
          assert.equal(view.scanProtectedMarker(2), -1, body);
          assert.equal(view.scanInlineGroup(0), earlier.length, body);
        }
        assert.equal(
          view.text,
          (before ? done + ' ' : '') +
            protectedText +
            tail.replace('#{', '\\#{'),
          body,
        );
        assert.throws(() => parse(lex('p ' + view.text)), error, body);
        for (const source of [
          'caption ' + body + '\n  | ok |',
          '| ' + body + ' | next |',
          '│ ' + body + ' │ next │',
        ])
          assert.throws(() => pg.render(':table\n  ' + source), error, source);
      }
    }
  }
});

test('the end of an unfinished expression retains pending diagnostic evidence', () => {
  for (const [start, fixed, code] of [
    ['?("open)', '?("open")', 'INVALID_ABBR'],
    ['!("open)', '!("open")', 'INVALID_IMAGE'],
    ['@("open)', '@("open")', 'INVALID_LINK'],
    ['#(b(t="x) hi)', '#(b(t="x") hi)', 'NO_END_BRACKET'],
  ]) {
    const failure = {code: 'PUGNEUM:' + code};
    assert.throws(() => parse(lex('p ' + start)), failure, start);
    for (const gap of [' ', ' *(ok) ']) {
      const body = '#{!(}' + gap + start + ' )';
      const view = parse.prepareInlineText(body);
      assert.equal(view.scanProtectedMarker(0), 5, body);
      assert.equal(view.text, '\\#{!\\(}' + gap + start + ' )', body);
      assert.equal(parse.escapeInlineInterpolations(view.text), view.text);
      assert.throws(() => parse(lex('p ' + view.text)), failure, body);
      assert.throws(
        () => pg.render(':table\n  caption ' + body + '\n  | ok |'),
        failure,
        body,
      );
      assert.throws(
        () => pg.render(":table\n  | '" + body + "' | next |"),
        {code: 'PUGNEUM:INVALID_TABLE_DELIMITER_CONTEXT'},
        body,
      );
      const valid = '#{!(}' + gap + fixed + ' )';
      const protectedView = parse.prepareInlineText(valid);
      assert.equal(protectedView.scanProtectedMarker(0), -1, valid);
      assert.equal(protectedView.text, '\\' + valid, valid);
      assert.match(
        pg.render(':table\n  caption ' + valid + '\n  | ok |'),
        /<caption>#\{<img src="}"/,
        valid,
      );
    }
  }
});

test('an incomplete generated group cannot replace a later child error', () => {
  const failure = {code: 'PUGNEUM:DUPLICATE_ATTRIBUTE'};
  for (const between of [' ', ' *(ok) ']) {
    const tail = between + '#(i(a A) !(p))';
    const body = '*(#{(}x)' + tail;
    const view = parse.prepareInlineText(body);
    assert.equal(view.scanProtectedMarker(2), 6, body);
    assert.equal(view.text, '*(\\#{\\(}x)' + tail, body);
    assert.throws(() => parse(lex('p ' + view.text)), failure, body);
    for (const source of [
      'caption ' + body + '\n  | ok |',
      '| ' + body + ' | next |',
    ])
      assert.throws(() => pg.render(':table\n  ' + source), failure, source);
    const balanced = '*(#{(}x)|y)' + tail;
    const active = parse.prepareInlineText(balanced);
    assert.equal(active.text, '*(\\#{(}x)|y)' + tail, balanced);
    assert.equal(active.scanProtectedMarker(2), -1, balanced);
    assert.equal(active.scanInlineGroup(0), '*(#{(}x)|y)'.length, balanced);
    assert.throws(() => parse(lex('p ' + active.text)), failure, balanced);
  }
});

test('a complete marker child keeps its quotes beside a diagnostic', () => {
  for (const quote of ['"', "'"]) {
    for (const [tag, child] of [
      ['strong', '*('],
      ['em', '_('],
    ]) {
      const text = quote + 'x' + quote;
      const marker = '#{' + child + text + ')}';
      const start = '?(' + quote + marker + ' ';
      const end = quote + ' t)';
      for (const [invalid, code] of [
        ['!()', 'PUGNEUM:INVALID_IMAGE'],
        ['#(i(a A) !(p))', 'PUGNEUM:DUPLICATE_ATTRIBUTE'],
      ]) {
        const item = start + invalid + end;
        const generated = start.replace('#{', '\\#{') + invalid + end;
        const view = parse.prepareInlineText(item);
        assert.equal(view.scanInlineGroup(0), item.length, item);
        assert.equal(view.scanProtectedMarker(3), -1, item);
        assert.equal(view.text, generated, item);
        const raw = lex('p ' + view.text);
        for (const read of [
          () => parse(raw),
          () => parse(parse.expandInline(raw)),
        ])
          assert.throws(read, {code}, item);
        for (const line of [
          'caption ' + item + '\n  | ok |',
          '| ' + item + ' | next |',
        ])
          assert.throws(() => pg.render(':table\n  ' + line), {code}, line);
      }
      const good = start + '!(p)' + end;
      assert.equal(
        pg.render(':table\n  | ' + good + ' |'),
        '<table><tbody><tr><td><abbr title="t">#{<' +
          tag +
          '>' +
          text +
          '</' +
          tag +
          '>} <img src="p" alt=""></abbr></td></tr></tbody></table>',
        good,
      );
    }
  }
});

test('a generated reference cannot swallow a malformed sibling of its label', () => {
  const failure = {code: 'PUGNEUM:INVALID_IMAGE'};
  for (const between of [' ', ' ] ', ' ] *(ok) ']) {
    const before = '@[r #{!(}' + between;
    const item = before + '!() )]';
    const view = parse.prepareInlineText(item);
    assert.equal(view.scanProtectedMarker(4), 9, item);
    assert.equal(view.scanInlineGroup(0), parse.scanInlineGroup(item, 0), item);
    assert.equal(view.text, item.replace('#{!(}', '\\#{!\\(}'), item);
    const raw = lex('p ' + view.text);
    for (const read of [() => parse(raw), () => parse(parse.expandInline(raw))])
      assert.throws(read, failure, item);
    for (const line of [
      'caption ' + item + '\n  | ok |',
      '| ' + item + ' | next |',
    ])
      assert.throws(
        () => pg.render(definitions + ':table\n  ' + line),
        failure,
        line,
      );
    const good = before + '!(photo) )]';
    const valid = parse.prepareInlineText(good);
    assert.equal(valid.scanProtectedMarker(4), -1, good);
    assert.equal(valid.scanInlineGroup(0), good.length, good);
    assert.equal(valid.text, good.replace('#{', '\\#{'), good);
    assert.equal(
      render(valid.text),
      '<a href="/r">#{<img src="}" alt="' +
        between.trimStart() +
        '!(photo) "></a>',
      good,
    );
  }
});

test('marker protection respects complete child spans even when another marker changes', () => {
  for (const q of ["'", '"']) {
    const word = '*(' + q + 'x' + q + ')';
    for (const between of ['} #{', '} *(ok) #{', '']) {
      const first = '?(' + q + '#{' + word + between;
      for (const opener of ['!(', '#(']) {
        const item = first + opener + '} !() )' + q + ' title)';
        const view = parse.prepareInlineText(item);
        assert.ok(view.text.includes(word), item);
        assert.equal(view.scanInlineGroup(0), item.length, item);
        assert.equal(
          parse.escapeInlineInterpolations(view.text),
          view.text,
          item,
        );
        const bad = {code: 'PUGNEUM:INVALID_IMAGE'};
        for (const run of [
          () => parse(lex('p ' + view.text)),
          () => parse(parse.expandInline(lex('p ' + view.text))),
          () => pg.render(':table\n  caption ' + item + '\n  | ok |'),
          () => pg.render(':table\n  | ' + item + ' | next |'),
        ])
          assert.throws(run, bad, item);
      }
    }
  }
});

test('a completed child keeps the quotes in its attached attributes', () => {
  const failure = {code: 'PUGNEUM:INVALID_IMAGE'};
  for (const q of ['"', "'"])
    for (const head of ['!(p)', '![r]', '@[r ok]']) {
      const child = head + '(title=' + q + 'inside' + q + ')';
      const start = '?(' + q + '#{' + child;
      for (const gap of ['} ', '} #{!(} ', '!(} ']) {
        const item =
          start + gap + '!()' + (gap === '} ' ? '' : ' )') + q + ' title)';
        const view = parse.prepareInlineText(item);
        assert.ok(view.text.includes(child), item);
        assert.equal(view.scanInlineGroup(0), item.length, item);
        assert.throws(() => parse(lex('p ' + view.text)), failure, item);
        for (const line of [
          'caption ' + item + '\n  | ok |',
          '| ' + item + ' | next |',
        ])
          assert.throws(
            () => pg.render(definitions + ':table\n  ' + line),
            failure,
            line,
          );
      }
    }
});
