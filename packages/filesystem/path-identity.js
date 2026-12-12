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
  // Other aliases can still be identified when this parent contains exactly
  // one entry for the inode. Hard links in a different parent do not interfere.
  return findIdentity(entries.names);
}

function storedEntryName(
  filename,
  directories,
  parentKey = path.dirname(filename),
) {
  const parent = path.dirname(filename);
  let entries = directories?.get(parentKey);
  if (!entries) {
    entries = directoryEntries(parent);
    directories?.set(parentKey, entries);
  }
  const requested = path.basename(filename);
  if (entries.names.has(requested)) return requested;
  const stat = fs.lstatSync(filename, {bigint: true});
  const name = storedName(filename, parent, stat, entries);
  if (name !== undefined) return name;
  throw Object.assign(
    new Error('Could not identify directory entry: ' + filename),
    {
      code: 'EBUSY',
    },
  );
}

// realpath follows the native route, but can preserve a lookup spelling in any
// of its components. Return the spelling exposed by the actual directories.
function storedDirectoryPath(filename) {
  const resolved = fs.realpathSync.native(filename);
  let parent = path.parse(resolved).root;
  const parts = resolved.slice(parent.length).split(path.sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const child = path.join(parent, parts[i]);
    try {
      parent = path.join(parent, storedEntryName(child));
    } catch (error) {
      // A traversable ancestor need not grant permission to list its children.
      // Its native realpath spelling is the available spelling for that step.
      if (i === parts.length - 1 || !['EACCES', 'EPERM'].includes(error.code))
        throw error;
      parent = child;
    }
  }
  return parent;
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

function asciiKey(value) {
  if (/^[\x00-\x7f]*$/.test(value)) return value.toLowerCase();
}

// Check a whole ASCII name, or just the known ASCII extension of a Unicode
// name. Win32 can ignore terminal dots/spaces and allocate a DOS short alias.
// For an ambiguous spelling the actual volume still makes the decision.
function spellingKeys(name) {
  const trimmed = name.replace(/[. ]+$/, '');
  if (shortName(trimmed) || (path.sep === '\\' && /[<>:"|?*]/.test(trimmed)))
    return [undefined, undefined];
  const whole = asciiKey(trimmed);
  const dot = trimmed.lastIndexOf('.');
  const extension =
    dot < 0
      ? whole === undefined
        ? undefined
        : ''
      : asciiKey(trimmed.slice(dot));
  return [whole, extension];
}

function possibleSpelling(a, b) {
  if (a === b) return true;
  const right = spellingKeys(b);
  return spellingKeys(a).every(
    (key, i) => key === undefined || right[i] === undefined || key === right[i],
  );
}

function shortName(name) {
  return /^[^.]{0,6}~\d+(?:\.[^.]{1,3})?$/.test(name.replace(/[. ]+$/, ''));
}

function mayShareProspectiveTail(tails, removalsOnly) {
  // Removing absent paths allocates no entries or short aliases. Preserve
  // literal Linux punctuation and compare complete paths, including Unicode
  // stems. Leave possible case and normalization overlaps to the volume.
  if (removalsOnly && process.platform === 'linux') {
    const seen = new Set();
    for (const tail of tails) {
      const name = tail
        .toWellFormed()
        .replace(/\p{Default_Ignorable_Code_Point}/gu, '');
      // Casefolded ext4 expands letters before combining marks are reordered.
      // Decomposing first can move an accent past a subscript iota. Keep
      // both candidates and let the destination decide actual equivalence.
      const folded = name.toLowerCase().toUpperCase().normalize('NFD');
      const canonical = name
        .normalize('NFD')
        .toLowerCase()
        .toUpperCase()
        .normalize('NFD');
      if (seen.has(folded) || seen.has(canonical)) return true;
      seen.add(folded);
      seen.add(canonical);
    }
    return false;
  }

  // Each row has the same depth and the same checked physical ancestor.
  // Index known components so ordinary paths only follow their own prefix.
  // An unknown component can match any spelling at its position.
  const index = new Map();
  for (const tail of tails) {
    const keys = tail.split(path.sep).flatMap(spellingKeys);
    let matches = [index];
    for (const key of keys) {
      const next = [];
      for (const parent of matches) {
        if (key === undefined) {
          for (const child of parent.values()) next.push(child);
        } else {
          if (parent.has(key)) next.push(parent.get(key));
          if (parent.has(undefined)) next.push(parent.get(undefined));
        }
      }
      matches = next;
      if (!matches.length) break;
    }
    if (matches.length) return true;
    let parent = index;
    for (const key of keys) {
      if (!parent.has(key)) parent.set(key, new Map());
      parent = parent.get(key);
    }
  }
  return false;
}

// DOS alias allocation depends on the other entries in the actual directory.
// Represent prospective files with empty directories so every regular file
// keeps its original contents throughout the probe. Callers verify the nearest
// existing ancestor of every tail before entering this operation.
function probeDirectoryEntries(entries, inspect) {
  const owned = new Map();
  let failure;
  function create(name) {
    try {
      fs.mkdirSync(name, {mode: 0o700});
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const stat = fs.lstatSync(name, {bigint: true});
      if (!owned.has(stat.dev + ':' + stat.ino)) throw error;
      return;
    }
    let stat;
    try {
      stat = fs.lstatSync(name, {bigint: true});
    } catch (error) {
      // Without its identity we cannot safely remove this newly created entry.
      // Retain the path for recovery, including when the original error is a
      // transient permissions error during a check-mode probe.
      const failure =
        error instanceof Error && Object.isExtensible(error)
          ? error
          : new Error('Could not verify newly created directory: ' + name, {
              cause: error,
            });
      failure.artifactPath = name;
      throw failure;
    }
    if (!stat.isDirectory())
      throw new Error('Prospective directory changed: ' + name);
    owned.set(stat.dev + ':' + stat.ino, {name, stat});
  }
  try {
    // Publication prepares parent directories before installing final files.
    for (const {directory, tail} of entries) {
      let parent = directory;
      for (const part of tail.split(path.sep).slice(0, -1)) {
        parent = path.join(parent, part);
        create(parent);
      }
    }
    for (const {directory, tail} of entries) create(path.join(directory, tail));
    return inspect();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors = [];
    for (const {name, stat} of [...owned.values()].reverse()) {
      try {
        const current = fs.lstatSync(name, {
          bigint: true,
          throwIfNoEntry: false,
        });
        if (!current) continue;
        if (!sameIdentity(current, stat))
          throw new Error('Prospective directory changed: ' + name);
        fs.rmdirSync(name);
      } catch (error) {
        if (error.code !== 'ENOENT') errors.push(error);
      }
    }
    if (errors.length) {
      const cleanup = new AggregateError(
        errors,
        'Prospective directory cleanup failed: ' + errors[0].message,
        {cause: errors[0]},
      );
      if (failure === undefined) throw cleanup;
      if (failure instanceof Error && Object.isExtensible(failure))
        failure.cleanupError = cleanup;
      else
        throw new AggregateError(
          [failure, cleanup],
          'Prospective directory probe and cleanup failed',
          {cause: failure},
        );
    }
  }
}

function duplicateIdentity(directory, tails) {
  const identities = new Set();
  for (const tail of tails) {
    const stat = fs.statSync(path.join(directory, tail), {bigint: true});
    const key = stat.dev + ':' + stat.ino;
    if (identities.has(key)) return tail;
    identities.add(key);
  }
}

function duplicateProspectiveTail(directory, tails, willWrite = () => false) {
  const writes = [],
    longRemovals = [],
    shortRemovals = [];
  let hasShortName = false;
  for (const tail of tails) {
    const short = tail.split(path.sep).some(shortName);
    if (short) hasShortName = true;
    const entries = willWrite(tail)
      ? writes
      : short
      ? shortRemovals
      : longRemovals;
    entries.push({directory, tail});
  }
  // Actual writes allocate aliases in install order. Absent removals must
  // remain distinct from those files and from each other in either order.
  if (hasShortName)
    return probeDirectoryEntries(
      [...writes, ...longRemovals, ...shortRemovals],
      () => duplicateIdentity(directory, tails),
    );
  // Case and normalization can be checked in a private directory on the volume.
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
    return duplicateIdentity(probe, tails);
  } finally {
    fs.rmSync(probe, {recursive: true, maxRetries: 2, retryDelay: 10});
  }
}

function projectedEntriesMatch(
  destination,
  candidate,
  publicationPaths,
  directories,
  verifyParent,
) {
  const pending = [];
  for (const filename of publicationPaths) {
    if (fs.lstatSync(filename, {throwIfNoEntry: false})) continue;
    const entry = prospectiveEntry(filename, directories);
    if (entry) {
      verifyParent?.(entry.directory);
      pending.push(entry);
    }
  }
  return probeDirectoryEntries(pending, () =>
    sameIdentity(
      fs.statSync(destination, {bigint: true, throwIfNoEntry: false}),
      fs.statSync(candidate, {bigint: true, throwIfNoEntry: false}),
    ),
  );
}

function matchesEntry(
  destination,
  candidates,
  {
    verifyParent,
    mkdtemp = fs.mkdtempSync,
    allowTempFallback = false,
    publicationPaths = [destination],
  } = {},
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
      const left = output.tail.split(path.sep);
      const right = candidate.tail.split(path.sep);
      if (
        left.length !== right.length ||
        !left.every((part, i) => possibleSpelling(part, right[i]))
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
      if (
        left.some(
          (part, i) =>
            part !== right[i] && (shortName(part) || shortName(right[i])),
        )
      ) {
        try {
          if (
            projectedEntriesMatch(
              destination,
              name,
              publicationPaths,
              directories,
              verifyParent,
            )
          )
            return true;
          continue;
        } catch (error) {
          if (
            !allowTempFallback ||
            error.artifactPath ||
            error.cleanupError ||
            !['EACCES', 'EPERM', 'EROFS'].includes(error.code)
          )
            throw error;
        }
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
  mayShareProspectiveTail,
  prospectiveEntry,
  sameFileEntry,
  sameIdentity,
  storedDirectoryPath,
  storedEntryName,
  storedRelativeFile,
};
