'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const build = require('./build');
const {inputError} = require('./config');

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith('..' + path.sep))
  );
}

function fingerprint(targets, outputDirectory) {
  const records = new Map();
  const visited = new Set();
  function visit(filename, explicit) {
    if (outputDirectory && within(outputDirectory, filename)) return;
    const name = path.basename(filename);
    if (
      !explicit &&
      (name === '.git' ||
        name === 'node_modules' ||
        /^\..+\.pugneum-stage-/.test(name))
    )
      return;
    if (records.size > 1000000)
      throw inputError('Watch inventory exceeds one million entries');
    let stat;
    try {
      stat = explicit
        ? fs.statSync(filename, {bigint: true})
        : fs.lstatSync(filename, {bigint: true});
    } catch (error) {
      records.set(filename, error.code);
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const real = fs.realpathSync(filename);
      if (outputDirectory && within(outputDirectory, real)) return;
      if (visited.has(real)) return;
      visited.add(real);
      records.set(filename, 'directory');
      for (const entry of fs.readdirSync(filename).sort())
        visit(path.join(filename, entry), false);
    } else
      records.set(
        filename,
        [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'),
      );
  }
  for (const target of [...targets].sort()) visit(target, true);
  return JSON.stringify(
    [...records].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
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
  const cwd = path.resolve(options.cwd || process.cwd());
  const controller = new EventEmitter();
  let targets = new Set(
    typeof configuration === 'object'
      ? []
      : [path.resolve(cwd, configuration || 'pugneum.json')],
  );
  let outputDirectory,
    last,
    timer,
    pending,
    closed = false;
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
    const before = fingerprint(oldTargets, oldOutput);
    const result = build(configuration, {...options, cwd});
    controller.result = result;
    const next = new Set([
      ...(result.dependencies || []),
      ...(result.watchDirectories || []),
    ]);
    // Failed configuration/load passes retain known inputs so fixing a missing
    // or temporarily invalid dependency can recover without restarting.
    targets = result.ok ? next : new Set([...targets, ...next]);
    outputDirectory = result.outputDirectory || outputDirectory;
    const changedDuringBuild = fingerprint(oldTargets, oldOutput) !== before;
    last = fingerprint(targets, outputDirectory);
    if (preview) preview.update(result);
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
            const current = fingerprint(targets, outputDirectory);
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
