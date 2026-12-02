'use strict';

const fs = require('node:fs');
const path = require('node:path');

function sameIdentity(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}

function directoryEntries(parent) {
  return {names: new Set(fs.readdirSync(parent))};
}

function storedName(filename, parent, stat, entries) {
  const name = path.basename(fs.realpathSync.native(filename));
  if (entries.names.has(name)) return name;
  // Some POSIX volumes preserve the lookup spelling even in realpath.
  // A folded spelling identifies candidates only. Verify actual entry identity.
  const fold = (value) => value.normalize('NFD').toUpperCase();
  if (!entries.spellings) {
    entries.spellings = new Map();
    for (const entry of entries.names) {
      const key = fold(entry);
      if (!entries.spellings.has(key)) entries.spellings.set(key, []);
      entries.spellings.get(key).push(entry);
    }
  }
  function findIdentity(candidates) {
    let matched;
    for (const entry of candidates) {
      const candidate = fs.lstatSync(path.join(parent, entry), {bigint: true});
      if (!sameIdentity(stat, candidate)) continue;
      if (matched !== undefined) return;
      matched = entry;
    }
    return matched;
  }
  const matched = findIdentity(entries.spellings.get(fold(name)) || []);
  if (matched !== undefined) return matched;
  // A volume may have naming rules beyond Unicode case and normalization.
  // A directory or singly linked file can still be identified unambiguously.
  if (stat.isDirectory() || stat.nlink === 1n)
    return findIdentity(entries.names);
}

function sameFileEntry(input, destination, stat) {
  // One link to this inode can only be one entry. Multiple links may be
  // replaced independently, including when they are in the same directory.
  if (stat.nlink === 1n) return true;
  const parent = path.dirname(destination);
  if (
    !sameIdentity(
      fs.statSync(parent, {bigint: true}),
      fs.statSync(path.dirname(input), {bigint: true}),
    )
  )
    return false;
  const entries = directoryEntries(parent);
  const source = storedName(input, parent, stat, entries);
  const output = storedName(destination, parent, stat, entries);
  // Ambiguous aliases of the same inode cannot safely be replaced.
  return !source || !output || source === output;
}

// Recover an inventory spelling even if realpath preserves the lookup spelling.
// Every step is a real entry inside the private staging tree.
function storedRelativeFile(root, relative, directories = new Map()) {
  const components = relative.split(path.sep);
  if (
    path.parse(relative).root !== '' ||
    components.some((part) => !part || part === '.' || part === '..')
  )
    return;
  let directory = root;
  const verified = [];
  for (let i = 0; i < components.length; i++) {
    directory = path.join(directory, components[i]);
    const stat = fs.lstatSync(directory, {bigint: true, throwIfNoEntry: false});
    if (i === components.length - 1 ? !stat?.isFile() : !stat?.isDirectory())
      return;
    verified.push(stat);
  }
  // Missing links require no directory enumeration.
  const stored = [];
  directory = root;
  for (let i = 0; i < components.length; i++) {
    const requested = components[i];
    if (!directories.has(directory))
      directories.set(directory, directoryEntries(directory));
    const entries = directories.get(directory);
    const name = entries.names.has(requested)
      ? requested
      : storedName(
          path.join(directory, requested),
          directory,
          verified[i],
          entries,
        );
    if (name === undefined) return;
    stored.push(name);
    directory = path.join(directory, name);
  }
  return stored.join(path.sep);
}

// Identify the existing directory and the missing tail that publication would
// create. Directory identity also covers overlapping roots with different names.
function prospectiveEntry(filename, directories) {
  let directory = path.dirname(filename);
  for (;;) {
    if (!directories.has(directory))
      directories.set(
        directory,
        fs.statSync(directory, {bigint: true, throwIfNoEntry: false}),
      );
    const stat = directories.get(directory);
    if (stat)
      return stat.isDirectory()
        ? {directory, stat, tail: path.relative(directory, filename)}
        : undefined;
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

function possibleSpelling(a, b) {
  // Distinct ASCII spellings beyond letter case cannot be case or Unicode
  // normalization aliases. Ask the actual volume about other differing names.
  return a.toLowerCase() === b.toLowerCase() || /[^\x00-\x7f]/.test(a + b);
}

// The caller has verified the ancestor directory. Equal-depth missing tails
// can all be represented as files in one private directory on its volume.
function duplicateProspectiveTail(directory, tails) {
  const probe = fs.mkdtempSync(path.join(directory, '.names.pugneum-stage-'));
  try {
    for (const tail of tails) {
      const name = path.join(probe, tail);
      fs.mkdirSync(path.dirname(name), {recursive: true});
      try {
        fs.writeFileSync(name, '', {flag: 'wx'});
      } catch (error) {
        if (error.code === 'EEXIST') return tail;
        throw error;
      }
    }
    const identities = new Set();
    for (const tail of tails) {
      const stat = fs.statSync(path.join(probe, tail), {bigint: true});
      const key = stat.dev + ':' + stat.ino;
      if (identities.has(key)) return tail;
      identities.add(key);
    }
  } finally {
    fs.rmSync(probe, {recursive: true, maxRetries: 2, retryDelay: 10});
  }
}

function matchesEntry(
  destination,
  candidates,
  {verifyParent, mkdtemp = fs.mkdtempSync} = {},
) {
  const directories = new Map();
  let output, probe;
  try {
    for (const name of candidates) {
      if (destination === name) return true;
      if (!possibleSpelling(path.basename(destination), path.basename(name)))
        continue;
      output ||= prospectiveEntry(destination, directories);
      if (!output) return false;
      const candidate = prospectiveEntry(name, directories);
      if (!candidate || !sameIdentity(output.stat, candidate.stat)) continue;
      if (output.tail === candidate.tail) return true;
      if (
        output.tail.split(path.sep).length !==
          candidate.tail.split(path.sep).length ||
        !possibleSpelling(output.tail, candidate.tail)
      )
        continue;
      const outputStat = fs.lstatSync(destination, {
        bigint: true,
        throwIfNoEntry: false,
      });
      const candidateStat = fs.lstatSync(name, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (outputStat || candidateStat) {
        if (
          sameIdentity(outputStat, candidateStat) &&
          (outputStat.isDirectory() ||
            sameFileEntry(name, destination, outputStat))
        )
          return true;
        continue;
      }
      // An absent name has no inode. Try the proposed spelling in a private
      // directory on the volume whose naming rules apply to the new entry.
      if (!probe) {
        verifyParent?.(output.directory);
        probe = mkdtemp(path.join(output.directory, '.names.pugneum-stage-'));
        const spelling = path.join(probe, output.tail);
        fs.mkdirSync(path.dirname(spelling), {recursive: true});
        fs.writeFileSync(spelling, '', {flag: 'wx'});
      }
      if (
        fs
          .statSync(path.join(probe, candidate.tail), {throwIfNoEntry: false})
          ?.isFile()
      )
        return true;
    }
    return false;
  } finally {
    if (probe)
      fs.rmSync(probe, {recursive: true, maxRetries: 2, retryDelay: 10});
  }
}

module.exports = {
  duplicateProspectiveTail,
  matchesEntry,
  prospectiveEntry,
  sameFileEntry,
  sameIdentity,
  storedRelativeFile,
};
