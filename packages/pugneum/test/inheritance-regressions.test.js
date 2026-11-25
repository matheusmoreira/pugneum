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
