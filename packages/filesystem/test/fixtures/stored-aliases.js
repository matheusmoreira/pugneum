'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Model a case/short lookup alias that exists only while its stored entry
// exists. Creating the short spelling after removal creates a literal entry.
module.exports = function modelStoredAliases(t, aliases) {
  const lstat = fs.lstatSync;
  function physical(name) {
    if (typeof name !== 'string') return name;
    const parts = name.split(path.sep);
    for (let i = 0; i < parts.length; i++) {
      const stored = aliases.get(parts[i]);
      if (!stored) continue;
      const parent = parts.slice(0, i).join(path.sep);
      if (
        !lstat(path.join(parent, parts[i]), {throwIfNoEntry: false}) &&
        lstat(path.join(parent, stored), {throwIfNoEntry: false})
      )
        parts[i] = stored;
    }
    return parts.join(path.sep);
  }
  for (const method of [
    'lstatSync',
    'statSync',
    'mkdirSync',
    'rmdirSync',
    'openSync',
    'chmodSync',
    'unlinkSync',
  ]) {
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
