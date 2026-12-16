'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {sameIdentity} = require('pugneum-filesystem/path-identity');
const build = require('./build');
const {inputError, absolutePath, pathComponents} = require('./config');
const {isBuildArtifact, OUTPUT_MANIFEST} = require('./inventory');

// Physical paths can keep their lookup spelling even when directory enumeration
// uses another one. Resolve ancestry once per observed path in this snapshot.
function directoryBoundary(
  directory,
  lstat = (name) => fs.lstatSync(name, {bigint: true}),
) {
  function stat(name) {
    try {
      return lstat(name);
    } catch (error) {
      if (
        !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)
      )
        throw error;
    }
  }
  const identity = stat(directory);
  const prefix = directory.endsWith(path.sep)
    ? directory
    : directory + path.sep;
  const membership = new Map();
  return {
    identity,
    includes(filename, includeRoot = true) {
      if (filename === directory) return includeRoot;
      if (filename.startsWith(prefix)) return true;
      if (!identity) return false;
      let current = includeRoot ? filename : path.dirname(filename);
      const pending = [];
      while (!membership.has(current)) {
        pending.push(current);
        if (sameIdentity(identity, stat(current))) {
          membership.set(current, true);
          break;
        }
        const parent = path.dirname(current);
        if (parent === current) {
          membership.set(current, false);
          break;
        }
        current = parent;
      }
      const inside = membership.get(current);
      for (const name of pending) membership.set(name, inside);
      return inside;
    },
  };
}

function fingerprint(
  targets,
  outputDirectory,
  watchDirectories,
  observations = new Map(),
  shallow = false,
  shallowTargets = new Set(),
  captureRoutes = false,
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
  // Preserve native component order and follow aliases that already exist,
  // even when their targets do not. A genuinely absent alias keeps its own
  // expected name, so creating it independently remains an input change.
  function physicalLocation(filename, seen = new Set()) {
    try {
      return sample('realpathSync', filename);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return;
    }
    return missingLocation(filename, seen);
  }
  function missingLocation(filename, seen = new Set()) {
    if (seen.has(filename)) return;
    seen.add(filename);
    const name = path.basename(filename);
    if (!name || name === '..') return;
    const parent = path.dirname(filename);
    if (name === '.') return physicalLocation(parent, seen);
    // A trailing directory separator follows a symlink even for lstat. Probe
    // the final entry itself without normalizing the route through its parent.
    const entry = absolutePath(parent, name);
    try {
      if (sample('lstatSync', entry, {bigint: true}).isSymbolicLink())
        return physicalLocation(
          absolutePath(parent, sample('readlinkSync', entry)),
          seen,
        );
      return;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return;
    }
    const resolvedParent = physicalLocation(parent, seen);
    return resolvedParent && path.join(resolvedParent, name);
  }
  function rememberFailure(filename, error) {
    records.set(filename, {
      error: error.code,
      // A removed descendant also has a physical location when publication
      // replaced one of its directory ancestors with a file.
      expectedPath: ['ENOENT', 'ENOTDIR'].includes(error.code)
        ? missingLocation(filename)
        : undefined,
    });
  }
  const visited = new Set();
  const boundary = (directory) =>
    directoryBoundary(directory, (name) =>
      sample('lstatSync', name, {bigint: true}),
    );
  const physicalOutput =
    !shallow && outputDirectory && physicalLocation(outputDirectory);
  const output = physicalOutput && boundary(physicalOutput);
  const overlap =
    output &&
    watchDirectories.some((directory) => {
      const resolved = physicalLocation(directory);
      return resolved && output.includes(resolved);
    });
  const excluded = (filename, explicit) =>
    !explicit && output && !overlap && output.includes(filename);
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
      rememberFailure(filename, error);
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
        records.set(filename, {
          directory: real,
          identity: stat.dev + ':' + stat.ino,
        });
        if (
          shallow ||
          (explicit &&
            shallowTargets.has(filename) &&
            !watchDirectories.includes(filename))
        )
          return;
        if (visited.has(real)) return;
        visited.add(real);
        for (const entry of sample('readdirSync', real).sort())
          visit(path.join(real, entry), false);
      } else
        records.set(filename, {
          file: explicit ? sample('realpathSync', filename) : filename,
          identity: [
            stat.dev,
            stat.ino,
            stat.size,
            stat.mtimeNs,
            stat.ctimeNs,
          ].join(':'),
        });
    } catch (error) {
      // Edits and access changes can affect any inventory probe. Keep the
      // failed observation so the handoff or next poll can detect recovery.
      if (
        !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)
      )
        throw error;
      rememberFailure(filename, error);
    }
  }
  const routes = new Map();
  const ordered = [...targets].sort();
  for (const target of ordered) {
    visit(target, true);
    const value = records.get(target);
    const physical = value?.directory || value?.file || value?.expectedPath;
    if (target === physical) continue;
    // A noncanonical root may reach external files through a link that the
    // next publication removes. Its authored links also affect eligibility
    // when an edit leads back to exactly the same referent.
    const parts = [];
    const links = [];
    let missing;
    try {
      for (const component of pathComponents(target, (name) => {
        if (sample('lstatSync', name, {bigint: true}).isSymbolicLink()) {
          const target = sample('readlinkSync', name);
          links.push([name, target]);
          return target;
        }
      }))
        if (captureRoutes) parts.push(component);
    } catch (error) {
      // The yielded prefix includes the entry at which traversal stopped.
      if (!error.code) throw error;
      if (error.code === 'ENOENT') missing = parts.at(-1);
    }
    if (links.length && value) value.links = links;
    if (captureRoutes) routes.set(target, {parts, missing});
  }
  // Only an alias handoff needs to retain the filesystem samples for replay.
  if (!routes.size) return {records};
  return {
    records,
    routes,
    openedByBuild(before, published, createdDirectories, createdParents) {
      const opened = new Set();
      for (const [name, route] of before.routes || []) {
        const blocked = route.missing;
        const afterRoute = routes.get(name);
        if (!blocked || !afterRoute?.parts.includes(blocked)) continue;
        // A new output or one of its new parents can make dir/../external
        // usable for the first time. Confirm our exact parent identity.
        const stat = observations.get('lstatSync\0' + blocked)?.value;
        if (
          !stat?.isDirectory() ||
          !(
            sameIdentity(published?.identity, stat) ||
            createdDirectories.has(stat.dev + ':' + stat.ino)
          )
        )
          continue;
        const value = records.get(name);
        const physical = value?.directory || value?.file;
        const created = boundary(blocked);
        // Even a route that ends at a build-created directory can have an
        // independently added symlink (or a directory traversed before "..").
        const authored = afterRoute.parts.some((part) => {
          if (!created.includes(part, false) || published?.includes(part))
            return false;
          const entry = observations.get('lstatSync\0' + part)?.value;
          return entry && !createdDirectories.has(entry.dev + ':' + entry.ino);
        });
        if (authored) continue;
        if (
          physical &&
          created.includes(physical) &&
          !published?.includes(physical)
        ) {
          // Retain recursive observations, including independent siblings.
          if (value.directory && createdDirectories.has(value.identity))
            createdParents.add(name);
        } else opened.add(name);
      }
      return opened;
    },
    forPublication(directory, opened) {
      const remaining = ordered.filter(
        (name) =>
          !opened?.has(name) &&
          !(
            directory &&
            routes
              .get(name)
              ?.parts.some((part) => directory.includes(part, false))
          ),
      );
      if (remaining.length === ordered.length) return records;
      // Replay the surviving recursive roots from their original samples. A
      // second route to the same external directory still observes its edits.
      return fingerprint(
        remaining,
        outputDirectory,
        watchDirectories,
        observations,
        shallow,
        shallowTargets,
      ).records;
    },
  };
}

function signature(
  snapshot,
  generated,
  targets,
  createdParents,
  publishedDirectory,
  openedRoutes,
) {
  const records =
    (publishedDirectory || openedRoutes?.size) && snapshot.forPublication
      ? snapshot.forPublication(publishedDirectory, openedRoutes)
      : snapshot.records;
  return JSON.stringify(
    [...records]
      .filter(([name, value]) => {
        // Replacing a disposable output owns its whole tree, including its
        // root and removed hand-added files. Old observation contexts may have
        // watched that tree through an alias before the configuration changed.
        const physical = value?.directory || value?.file || value?.expectedPath;
        if (
          publishedDirectory &&
          physical &&
          publishedDirectory.includes(physical)
        )
          return false;
        if (createdParents?.has(name)) return false;
        if (targets.has(name)) return true;
        return !generated.has(name);
      })
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

function generatedPaths(result) {
  const paths = new Set();
  for (const name of [...result.files, OUTPUT_MANIFEST]) {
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
  const empty = new Set();
  let generation = {directory: undefined, paths: empty};
  let shallowTargets = new Set();
  const generatedPathsForOutput = () =>
    generation.directory === outputDirectory ? generation.paths : empty;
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
    const observedContexts = new Map();
    const nextShallowTargets = new Set();
    const createdDirectories = new Set();
    function capture(names, output, directories, shallow = false) {
      directories = [...(directories || [])];
      // A new output exclusion changes what a recursive root observes. Capture
      // it again before reads, even when the configured root name is unchanged.
      const context = JSON.stringify([output, [...directories].sort()]);
      let observedKinds = observedContexts.get(context);
      if (!observedKinds)
        observedContexts.set(context, (observedKinds = [new Set(), new Set()]));
      const observed = observedKinds[Number(shallow)];
      const targets = new Set(names.filter((name) => !observed.has(name)));
      if (!targets.size) return;
      for (const name of targets) observed.add(name);
      snapshots.push({
        targets,
        output,
        directories,
        shallow,
        shallowTargets: new Set(shallowTargets),
        before: fingerprint(
          targets,
          output,
          directories,
          new Map(),
          shallow,
          shallowTargets,
          true,
        ),
      });
    }
    capture([...oldTargets], oldOutput, oldDirectories);
    // Configuration roots and newly resolved dependencies are captured before
    // their contents can be read by this build, including the initial build.
    const result = build(
      configuration,
      {...options, cwd},
      {
        inputs: capture,
        dependency(filename, shallow, output, directories) {
          if (shallow) nextShallowTargets.add(filename);
          capture([filename], output, directories, shallow);
        },
        createdDirectory(filename) {
          const stat = fs.statSync(filename, {bigint: true});
          createdDirectories.add(stat.dev + ':' + stat.ino);
        },
      },
    );
    controller.result = result;
    const next = new Set([
      ...(result.dependencies || []),
      ...(result.watchDirectories || []),
    ]);
    // Failed configuration/load passes retain known inputs so fixing a missing
    // or temporarily invalid dependency can recover without restarting.
    targets = result.ok ? next : new Set([...targets, ...next]);
    shallowTargets = result.ok
      ? nextShallowTargets
      : new Set([...shallowTargets, ...nextShallowTargets]);
    outputDirectory = result.outputDirectory || outputDirectory;
    watchDirectories = result.ok
      ? result.watchDirectories
      : [...new Set([...watchDirectories, ...result.watchDirectories])];
    let ignored = empty;
    if (result.published) {
      const previous = generatedPathsForOutput();
      generation = {directory: outputDirectory, paths: generatedPaths(result)};
      // Only this destination changed. After a move, the former output can be
      // a source and must participate in the same before/after comparison.
      ignored = new Set([...previous, ...generation.paths]);
    }
    const observations = new Map();
    const published = result.published
      ? directoryBoundary(result.outputDirectory)
      : undefined;
    const changedDuringBuild = snapshots.some(
      ({targets, output, directories, shallow, shallowTargets, before}) => {
        const after = fingerprint(
          targets,
          output,
          directories,
          observations,
          shallow,
          shallowTargets,
          result.published || createdDirectories.size > 0,
        );
        const createdParents = new Set();
        const opened = after.openedByBuild?.(
          before,
          published,
          createdDirectories,
          createdParents,
        );
        for (const [name, value] of after.records) {
          const prior = before.records.get(name);
          const expected =
            prior === undefined
              ? name
              : prior.error === 'ENOENT'
              ? prior.expectedPath
              : undefined;
          if (
            expected &&
            value?.directory &&
            createdDirectories.has(value.identity)
          ) {
            // Compare the expected entry itself, keeping independently created
            // symlinks distinct from alternate spellings of the created parent.
            const entry = observations.get('lstatSync\0' + expected)?.value;
            if (
              value.directory === expected ||
              (entry?.isDirectory() &&
                entry.dev + ':' + entry.ino === value.identity)
            )
              createdParents.add(name);
          }
        }
        return (
          signature(
            after,
            ignored,
            targets,
            createdParents,
            published,
            opened,
          ) !==
          signature(before, ignored, targets, createdParents, published, opened)
        );
      },
    );
    last = signature(
      fingerprint(
        targets,
        outputDirectory,
        watchDirectories,
        observations,
        false,
        shallowTargets,
      ),
      generatedPathsForOutput(),
      targets,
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
              fingerprint(
                targets,
                outputDirectory,
                watchDirectories,
                new Map(),
                false,
                shallowTargets,
              ),
              generatedPathsForOutput(),
              targets,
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
