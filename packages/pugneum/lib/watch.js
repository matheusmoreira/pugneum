'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const build = require('./build');
const {inputError, absolutePath} = require('./config');
const {isBuildArtifact} = require('./inventory');

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith('..' + path.sep))
  );
}

function fingerprint(
  targets,
  outputDirectory,
  watchDirectories,
  observations = new Map(),
  shallow = false,
) {
  // A handoff can query several target sets. Share their filesystem samples so
  // the next poll baseline is exactly the observation compared with the build.
  function sample(method, filename, ...args) {
    const key = method + '\0' + filename;
    let entry = observations.get(key);
    if (!entry) {
      try {
        const operation =
          method === 'realpathSync' ? fs.realpathSync.native : fs[method];
        entry = {value: operation(filename, ...args)};
      } catch (error) {
        entry = {error};
      }
      observations.set(key, entry);
    }
    if (entry.error) throw entry.error;
    return entry.value;
  }
  const records = new Map();
  const visited = new Set();
  const overlap =
    outputDirectory &&
    watchDirectories.some((directory) => within(outputDirectory, directory));
  const excluded = (filename, explicit) =>
    !explicit &&
    outputDirectory &&
    !overlap &&
    within(outputDirectory, filename);
  function visit(filename, explicit) {
    if (excluded(filename, explicit)) return;
    const name = path.basename(filename);
    if (!explicit && (name === '.git' || name === 'node_modules')) return;
    if (records.size > 1000000)
      throw inputError('Watch inventory exceeds one million entries');
    let stat;
    try {
      stat = sample('lstatSync', filename, {bigint: true});
      if (explicit && stat.isSymbolicLink())
        stat = sample('statSync', filename, {bigint: true});
    } catch (error) {
      records.set(filename, error.code);
      return;
    }
    try {
      if (stat.isSymbolicLink()) return;
      if (stat.isDirectory()) {
        if (!explicit && isBuildArtifact(name)) return;
        const real = sample('realpathSync', filename);
        if (excluded(real, explicit)) return;
        // Every explicit alias needs its own identity even when another root
        // has already enumerated the same physical directory.
        records.set(filename, {directory: real});
        if (shallow) return;
        if (visited.has(real)) return;
        visited.add(real);
        for (const entry of sample('readdirSync', real).sort())
          visit(path.join(real, entry), false);
      } else
        records.set(
          filename,
          [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'),
        );
    } catch (error) {
      // Renames and directory-to-file edits can race any inventory probe.
      // Keep the failed observation so the handoff or next poll retries it.
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      records.set(filename, error.code);
    }
  }
  for (const target of [...targets].sort()) visit(target, true);
  return records;
}

function signature(
  records,
  generated,
  targets,
  outputDirectory,
  createdParents,
) {
  return JSON.stringify(
    [...records]
      .filter(([name, value]) => {
        if (createdParents?.has(name)) return false;
        if (targets.has(name)) return true;
        if (generated.has(name)) return false;
        // Creating an output parent is publication bookkeeping. Files beneath
        // that directory still have their own records and remain watched.
        return !(
          value?.directory &&
          outputDirectory &&
          within(name, outputDirectory)
        );
      })
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

function generatedPaths(result) {
  const paths = new Set();
  for (const name of [...result.files, '.pugneum-manifest.json']) {
    let filename = path.resolve(result.outputDirectory, name);
    while (filename !== result.outputDirectory) {
      paths.add(filename);
      filename = path.dirname(filename);
    }
  }
  return paths;
}

module.exports = function watch(configuration, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Watch options must be an object');
  const interval =
    options.pollInterval === undefined ? 250 : options.pollInterval;
  const debounce = options.debounce === undefined ? 75 : options.debounce;
  const port = options.port === undefined ? 3000 : options.port;
  if (
    !Number.isSafeInteger(interval) ||
    interval < 50 ||
    interval > 60000 ||
    !Number.isSafeInteger(debounce) ||
    debounce < 0 ||
    debounce > 60000
  )
    throw new TypeError(
      'Watch interval must be 50–60000 ms and debounce 0–60000 ms',
    );
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
    throw new TypeError('Preview port must be an integer from 0 to 65535');
  if (options.serve && options.check)
    throw new TypeError(
      'Preview requires publication; --serve and --check cannot be combined',
    );
  const cwd = absolutePath(process.cwd(), options.cwd || process.cwd());
  const controller = new EventEmitter();
  let targets = new Set(
    typeof configuration === 'object'
      ? []
      : [absolutePath(cwd, configuration || 'pugneum.json')],
  );
  let outputDirectory,
    last,
    timer,
    pending,
    closed = false;
  let watchDirectories = [];
  let generated = new Set();
  let readyResolve, readyReject;
  controller.ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const preview = options.serve ? require('./preview')(port, fail) : null;
  controller.close = async () => {
    closed = true;
    clearInterval(timer);
    clearTimeout(pending);
    if (preview) await preview.close();
    readyResolve(controller);
  };
  function schedule() {
    if (closed) return;
    clearTimeout(pending);
    pending = setTimeout(() => {
      try {
        rebuild();
      } catch (error) {
        fail(error);
      }
    }, debounce);
  }
  function rebuild() {
    if (closed) return;
    const oldTargets = targets;
    const oldOutput = outputDirectory;
    const oldDirectories = watchDirectories;
    const snapshots = [];
    const observedKinds = [new Set(), new Set()];
    function capture(names, output, directories, shallow = false) {
      const observed = observedKinds[Number(shallow)];
      const targets = new Set(names.filter((name) => !observed.has(name)));
      if (!targets.size) return;
      for (const name of targets) observed.add(name);
      snapshots.push({
        targets,
        output,
        directories,
        shallow,
        before: fingerprint(targets, output, directories, new Map(), shallow),
      });
    }
    capture([...oldTargets], oldOutput, oldDirectories);
    // Configuration roots and newly resolved dependencies are captured before
    // their contents can be read by this build, including the initial build.
    const result = build(configuration, {...options, cwd}, capture);
    controller.result = result;
    const next = new Set([
      ...(result.dependencies || []),
      ...(result.watchDirectories || []),
    ]);
    // Failed configuration/load passes retain known inputs so fixing a missing
    // or temporarily invalid dependency can recover without restarting.
    targets = result.ok ? next : new Set([...targets, ...next]);
    outputDirectory = result.outputDirectory || outputDirectory;
    watchDirectories = result.ok
      ? result.watchDirectories
      : [...new Set([...watchDirectories, ...result.watchDirectories])];
    const previousGenerated = generated;
    if (result.published) generated = generatedPaths(result);
    // Exclude both retired and newly generated paths from the before/after
    // comparison, so a publication does not masquerade as an input edit.
    const ignored = new Set([...previousGenerated, ...generated]);
    const observations = new Map();
    const changedDuringBuild = snapshots.some(
      ({targets, output, directories, shallow, before}) => {
        const after = fingerprint(
          targets,
          output,
          directories,
          observations,
          shallow,
        );
        const createdParents = new Set();
        // Ignore only the publication's absent-to-directory handoff. The poll
        // baseline keeps explicit parents, including their future removal.
        if (result.published)
          for (const [name, value] of after)
            if (
              before.get(name) === 'ENOENT' &&
              value?.directory &&
              within(value.directory, outputDirectory)
            )
              createdParents.add(name);
        return (
          signature(
            after,
            ignored,
            targets,
            outputDirectory,
            createdParents,
          ) !==
          signature(before, ignored, targets, outputDirectory, createdParents)
        );
      },
    );
    last = signature(
      fingerprint(targets, outputDirectory, watchDirectories, observations),
      generated,
      targets,
      outputDirectory,
    );
    if (preview) {
      preview.update(result);
      controller.url = preview.url;
    }
    controller.emit('build', result);
    if (changedDuringBuild) schedule();
  }
  function fail(error) {
    if (closed) return;
    controller.emit('watchError', error);
    readyReject(error);
    controller.close();
  }
  function start() {
    setImmediate(() => {
      try {
        if (closed) return;
        rebuild();
        if (closed) return;
        timer = setInterval(() => {
          try {
            const current = signature(
              fingerprint(targets, outputDirectory, watchDirectories),
              generated,
              targets,
              outputDirectory,
            );
            if (current !== last) {
              last = current;
              schedule();
            }
          } catch (error) {
            fail(error);
          }
        }, interval);
        readyResolve(controller);
      } catch (error) {
        fail(error);
      }
    });
  }
  // Handle the private startup promise before listen can reject on nextTick.
  if (preview)
    preview.ready.then((url) => {
      controller.url = url;
      start();
    }, fail);
  else start();
  return controller;
};
