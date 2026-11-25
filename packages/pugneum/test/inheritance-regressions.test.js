'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const {test} = require('node:test');
const pg = require('../');

function renderProject(files, entry) {
  return pg.render(files[entry], {
    filename: '/virtual/' + entry,
    warnings: [],
    resolve: (name, source) => path.resolve(path.dirname(source), name),
    read: (filename) => files[path.basename(filename)],
  });
}

test('inheritance summaries track yielded slots and flattened extended includes', () => {
  const files = {
    'yield.pg': 'section\n  yield',
    'base.pg': 'include yield.pg\n  block title\n    p Default',
    'leaf.pg': 'extends base.pg\nblock title\n  p Custom',
  };
  assert.equal(
    renderProject(files, 'leaf.pg'),
    '<section><p>Custom</p></section>',
  );
  files['included.pg'] = 'extends base.pg\nblock title\n  p Included';
  files['container.pg'] = 'include included.pg\nblock footer\n  p Footer';
  files['leaf.pg'] = 'extends container.pg\nblock footer\n  p Done';
  assert.equal(
    renderProject(files, 'leaf.pg'),
    '<section><p>Included</p></section><p>Done</p>',
  );
  files['leaf.pg'] = 'extends container.pg\nblock title\n  p Invalid';
  assert.throws(
    () => renderProject(files, 'leaf.pg'),
    (err) => err.code === 'PUGNEUM:UNEXPECTED_BLOCK',
  );
});

test('same-level inheritance contributions follow live nested slot occurrences', () => {
  for (const outerMode of ['block', 'append', 'prepend']) {
    for (const innerMode of ['block', 'append', 'prepend']) {
      for (const repeats of [1, 2]) {
        const base = Array(repeats)
          .fill('block outer\n  block inner\n    p Old')
          .join('\n');
        const outer = outerMode + ' outer\n  block inner\n    p New';
        const inner = innerMode + ' inner\n  p Final';
        const files = {
          'base.pg': base,
          'same.pg': 'extends base.pg\n' + outer + '\n' + inner,
          'middle.pg': 'extends base.pg\n' + outer,
          'split.pg': 'extends middle.pg\n' + inner,
        };
        const apply = (value) =>
          innerMode === 'block'
            ? '<p>Final</p>'
            : innerMode === 'append'
            ? '<p>' + value + '</p><p>Final</p>'
            : '<p>Final</p><p>' + value + '</p>';
        const values =
          outerMode === 'block'
            ? ['New']
            : outerMode === 'append'
            ? ['Old', 'New']
            : ['New', 'Old'];
        const expected = values.map(apply).join('').repeat(repeats);
        assert.equal(
          renderProject(files, 'same.pg'),
          expected,
          outerMode + '/' + innerMode,
        );
        assert.equal(
          renderProject(files, 'split.pg'),
          expected,
          'equivalent split levels',
        );
      }
    }
  }
});

test('same-name inheritance wrappers retain differently named descendant slots', () => {
  const files = {
    'base.pg': 'block content\n  p Base',
    'middle.pg':
      'extends base.pg\nblock content\n  block content\n    block content\n      block title\n        p Default\n    block subtitle\n      p Subtitle\n  block title\n    p Second',
    'leaf.pg':
      'extends middle.pg\nblock title\n  p Custom\nblock subtitle\n  p Subcustom',
  };
  assert.equal(
    renderProject(files, 'middle.pg'),
    '<p>Default</p><p>Subtitle</p><p>Second</p>',
  );
  assert.equal(
    renderProject(files, 'leaf.pg'),
    '<p>Custom</p><p>Subcustom</p><p>Custom</p>',
  );
  files['leaf.pg'] = 'extends middle.pg\nblock content\n  p Replaced';
  assert.equal(renderProject(files, 'leaf.pg'), '<p>Replaced</p>');
});
