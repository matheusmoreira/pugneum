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
