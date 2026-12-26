'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {sameIdentity} = require('pugneum-filesystem/path-identity');
const {inputError} = require('./config');

const MAX_FILES = 1000000;

// Use code unit order so page, asset and output lists are independent of locale.
function stableDirectoryEntries(directory) {
  return fs
    .readdirSync(directory, {withFileTypes: true})
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function matchPart(pattern, text) {
  // Both ? and backtracking after * must advance by whole code points.
  if (pattern.includes('?')) {
    pattern = Array.from(pattern);
    text = Array.from(text);
  }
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

function matches(pattern, filename, directory) {
  const parts = pattern.replace(/\/$/, '').split('/');
  const names = filename.split(path.sep);
  let states = new Set([0]);
  function expand() {
    for (const state of states)
      if (parts[state] === '**') states.add(state + 1);
  }
  expand();
  for (const [index, name] of names.entries()) {
    // Only a real ancestor can exclude the rest of the path.
    if (index > 0 && states.has(parts.length)) return true;
    const next = new Set();
    for (const state of states) {
      if (parts[state] === '**') next.add(state);
      else if (state < parts.length && matchPart(parts[state], name))
        next.add(state + 1);
    }
    states = next;
    expand();
  }
  return states.has(parts.length) && (directory || !pattern.endsWith('/'));
}

function isExcluded(filename, patterns, directory = false) {
  return (
    filename !== '' &&
    patterns.some((pattern) => matches(pattern, filename, directory))
  );
}

function isBuildArtifact(name) {
  return (
    /^\..+\.pugneum-stage-/s.test(name) ||
    /^\.pugneum\.\d+\.[0-9a-f-]+\.directory-rollback$/.test(name)
  );
}

// Track only the active ancestors. Distinct entries can legitimately
// expose the same directory, but a nested output must never become input.
function visitFiles(root, outputIdentity, visitFile, exclude) {
  const active = new Set();
  function visit(relative) {
    if (exclude && isExcluded(relative, exclude, true)) return;
    const directory = path.join(root, relative);
    const stat = fs.lstatSync(directory, {bigint: true});
    if (stat.isSymbolicLink()) return;
    if (sameIdentity(outputIdentity, stat)) {
      if (!relative)
        throw inputError('A source directory cannot be the output directory');
      return;
    }
    const identity = stat.dev + ':' + stat.ino;
    if (active.has(identity)) return;
    active.add(identity);
    for (const entry of stableDirectoryEntries(directory)) {
      if (entry.isSymbolicLink()) continue;
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (!isBuildArtifact(entry.name)) visit(child);
      } else visitFile(child, entry);
    }
    active.delete(identity);
  }
  visit('');
}

function pageInventory(root, outputIdentity, exclude) {
  const pages = [];
  const pgExtension = /\.pg$/;
  visitFiles(
    root,
    outputIdentity,
    (relative) => {
      if (pgExtension.test(relative) && !isExcluded(relative, exclude)) {
        pages.push({
          relative,
          filename: path.join(root, relative),
          destination: relative.replace(pgExtension, '.html'),
        });
      }
    },
    exclude,
  );
  return pages;
}

function assetInventory(mappings, outputIdentity) {
  const files = [];
  function add(root, relative, destination) {
    if (files.length >= MAX_FILES)
      throw inputError('Asset inventory exceeds one million files');
    files.push({root, relative, destination});
  }
  for (const {from: source, to} of mappings) {
    const stat = fs.lstatSync(source);
    const destination = to.split('/').join(path.sep);
    if (stat.isFile()) {
      if (destination !== '.' && path.basename(destination) === '.')
        throw inputError(`Invalid asset output path: ${to}`);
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
    visitFiles(root, outputIdentity, (relative, entry) => {
      if (!entry.isFile())
        throw inputError(
          `Asset is not a regular file: ${path.join(root, relative)}`,
        );
      add(root, relative, path.join(destination, relative));
    });
  }
  return files;
}

function createClaims() {
  const claims = new Set();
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
      filename.includes('\0')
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
    claims.add(normalized);
    return normalized;
  };
}

module.exports = {
  pageInventory,
  isExcluded,
  assetInventory,
  createClaims,
  isBuildArtifact,
};
