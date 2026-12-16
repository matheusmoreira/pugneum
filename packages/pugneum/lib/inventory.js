'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {sameIdentity} = require('pugneum-filesystem/path-identity');
const {inputError, absolutePath} = require('./config');

const OUTPUT_MANIFEST = '.pugneum-manifest.json';
const MAX_FILES = 1000000;

// Use code unit order so page, asset and output lists are independent of locale.
function stableDirectoryEntries(directory) {
  return fs
    .readdirSync(directory, {withFileTypes: true})
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function matchPart(pattern, text) {
  let p = 0,
    t = 0,
    star = -1,
    start = 0;
  while (t < text.length) {
    if (pattern[p] === '*') {
      star = p++;
      start = t;
    } else if (pattern[p] === '?' || pattern[p] === text[t]) {
      p++;
      t++;
    } else if (star !== -1) {
      p = star + 1;
      t = ++start;
    } else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

function matches(pattern, filename) {
  const parts = pattern.replace(/\/$/, '/**').split('/');
  const names = filename.split(path.sep);
  let states = new Set([0]);
  function expand() {
    for (const state of states)
      if (parts[state] === '**') states.add(state + 1);
  }
  expand();
  for (const name of names) {
    if (states.has(parts.length)) return true; // An excluded directory excludes its descendants.
    const next = new Set();
    for (const state of states) {
      if (parts[state] === '**') next.add(state);
      else if (state < parts.length && matchPart(parts[state], name))
        next.add(state + 1);
    }
    states = next;
    expand();
  }
  return states.has(parts.length);
}

function isExcluded(filename, patterns) {
  return patterns.some((pattern) => matches(pattern, filename));
}

function isBuildArtifact(name) {
  return (
    /^\..+\.pugneum-stage-/s.test(name) ||
    /^\.pugneum\.\d+\.[0-9a-f-]+\.directory-rollback$/.test(name)
  );
}

function assetInventory(mappings, cwd, outputIdentity) {
  const files = [];
  function add(root, relative, destination) {
    if (files.length >= MAX_FILES)
      throw inputError('Asset inventory exceeds one million files');
    files.push({root, relative, destination});
  }
  for (const mapping of mappings) {
    const source = absolutePath(cwd, mapping.from);
    const stat = fs.lstatSync(source);
    const destination = mapping.to.split('/').join(path.sep);
    if (stat.isFile()) {
      if (destination !== '.' && path.basename(destination) === '.')
        throw inputError(`Invalid asset output path: ${mapping.to}`);
      add(
        fs.realpathSync.native(path.dirname(source)),
        path.basename(source),
        destination === '.' ? path.basename(source) : destination,
      );
      continue;
    }
    if (!fs.statSync(source).isDirectory())
      throw inputError(`Asset source must be a file or directory: ${source}`);
    const root = fs.realpathSync.native(source);
    const active = new Set();
    function visit(relative) {
      const directory = path.join(root, relative);
      const stat = fs.lstatSync(directory, {bigint: true});
      if (stat.isSymbolicLink()) return;
      if (sameIdentity(outputIdentity, stat)) {
        if (!relative)
          throw inputError('An asset source cannot be the output directory');
        return;
      }
      const identity = stat.dev + ':' + stat.ino;
      if (active.has(identity)) return;
      active.add(identity);
      try {
        for (const entry of stableDirectoryEntries(directory)) {
          if (
            entry.isSymbolicLink() ||
            (entry.isDirectory() && isBuildArtifact(entry.name))
          )
            continue;
          const child = path.join(relative, entry.name);
          if (entry.isDirectory()) visit(child);
          else if (entry.isFile())
            add(root, child, path.join(destination, child));
          else
            throw inputError(
              `Asset is not a regular file: ${path.join(root, child)}`,
            );
        }
      } finally {
        active.delete(identity);
      }
    }
    visit('');
  }
  return files;
}

function createClaims() {
  const claims = new Map();
  const directories = new Set();
  return function claim(filename, kind) {
    const normalized = path.normalize(filename);
    if (
      !filename ||
      path.parse(normalized).root !== '' ||
      normalized.endsWith(path.sep) ||
      normalized === '.' ||
      normalized === '..' ||
      normalized.startsWith('..' + path.sep) ||
      filename.includes('\0') ||
      normalized === OUTPUT_MANIFEST
    ) {
      throw inputError(`Invalid ${kind} output path: ${filename}`);
    }
    if (claims.has(normalized) || directories.has(normalized))
      throw inputError(`Output collision at ${filename} (${kind})`);
    let parent = path.dirname(normalized);
    while (parent !== '.') {
      if (claims.has(parent))
        throw inputError(
          `Output collision at ${filename}: ${parent} is a file`,
        );
      directories.add(parent);
      const ancestor = path.dirname(parent);
      if (ancestor === parent)
        throw inputError(`Invalid ${kind} output path: ${filename}`);
      parent = ancestor;
    }
    claims.set(normalized, kind);
    return normalized;
  };
}

module.exports = {
  OUTPUT_MANIFEST,
  stableDirectoryEntries,
  isExcluded,
  assetInventory,
  createClaims,
  isBuildArtifact,
};
