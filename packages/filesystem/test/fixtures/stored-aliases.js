'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Model a case/short lookup alias that exists only while its stored entry
// exists. Creating the short spelling after removal creates a literal entry.
module.exports = function modelStoredAliases(t, aliases) {
  const lstat = fs.lstatSync;
  function physical(name) {
    if (typeof name !== 'string') return name;
    const stored = aliases.get(path.basename(name));
    if (!stored || lstat(name, {throwIfNoEntry: false})) return name;
    const file = path.join(path.dirname(name), stored);
    return lstat(file, {throwIfNoEntry: false}) ? file : name;
  }
  for (const method of ['lstatSync', 'statSync', 'chmodSync', 'unlinkSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (name, ...args) =>
      original(physical(name), ...args),
    );
  }
  for (const method of ['linkSync', 'renameSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (from, to) =>
      original(physical(from), physical(to)),
    );
  }
  const realpath = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', (name, ...args) => {
    const file = physical(name);
    const resolved = realpath(file, ...args);
    return file === name
      ? resolved
      : path.join(path.dirname(resolved), path.basename(name));
  });
};
