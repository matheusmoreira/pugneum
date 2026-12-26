'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  sameIdentity,
  storedDirectoryPath,
  storedEntryName,
} = require('./path-identity');

const ERROR_CODES = Object.freeze({
  PATH_ESCAPE: 'PUGNEUM:FILESYSTEM_PATH_ESCAPE',
  NOT_REGULAR_FILE: 'PUGNEUM:FILESYSTEM_NOT_REGULAR_FILE',
  NOT_DIRECTORY: 'PUGNEUM:FILESYSTEM_NOT_DIRECTORY',
  LIMIT_EXCEEDED: 'PUGNEUM:FILESYSTEM_LIMIT_EXCEEDED',
  WRITE_FAILED: 'PUGNEUM:FILESYSTEM_WRITE_FAILED',
});

class RootedFilesystemError extends Error {
  constructor(code, message, requestedPath, cause) {
    super(message, cause ? {cause} : undefined);
    this.name = 'RootedFilesystemError';
    this.code = code;
    this.path = requestedPath;
  }
}

function rootedError(code, message, requestedPath, cause) {
  return new RootedFilesystemError(code, message, requestedPath, cause);
}

function pathEscaped(requestedPath, cause) {
  return rootedError(
    ERROR_CODES.PATH_ESCAPE,
    `Path escapes the rooted filesystem boundary: ${requestedPath}`,
    requestedPath,
    cause,
  );
}

function notRegularFile(requestedPath) {
  return rootedError(
    ERROR_CODES.NOT_REGULAR_FILE,
    `Expected a regular file: ${requestedPath}`,
    requestedPath,
  );
}

function notDirectory(requestedPath) {
  return rootedError(
    ERROR_CODES.NOT_DIRECTORY,
    `Expected a directory: ${requestedPath}`,
    requestedPath,
  );
}

function fileLimitExceeded(requestedPath, size, maxBytes) {
  const failure = rootedError(
    ERROR_CODES.LIMIT_EXCEEDED,
    `File exceeds the ${maxBytes}-byte read limit: ${requestedPath}`,
    requestedPath,
  );
  failure.size = size;
  failure.maxBytes = maxBytes;
  return failure;
}

function writeFailed(requestedPath, cause, detail) {
  return rootedError(
    ERROR_CODES.WRITE_FAILED,
    detail || `Could not publish directory at: ${requestedPath}`,
    requestedPath,
    cause,
  );
}

function escapesRoot(relative) {
  return (
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative)
  );
}

function isWithinRoot(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative === '' || !escapesRoot(relative);
}

function descriptorPath(fd) {
  if (process.platform === 'win32') return null;
  const candidates = [`/proc/self/fd/${fd}`, `/dev/fd/${fd}`];
  for (let i = 0; i < candidates.length; i++) {
    try {
      return {
        path: candidates[i],
        realpath: fs.realpathSync.native(candidates[i]),
      };
    } catch (error) {
      if (
        error.code !== 'ENOENT' &&
        error.code !== 'ENOTDIR' &&
        error.code !== 'EINVAL'
      ) {
        throw error;
      }
    }
  }
  return null;
}

function openFlags(base, extras) {
  return base | extras.reduce((flags, value) => flags | (value || 0), 0);
}

function privateSiblingName(role) {
  return `.pugneum.${process.pid}.${crypto.randomUUID()}.${role}`;
}

function readBounded(fd, requestedPath, maxBytes, options, sizeHint) {
  const encoding =
    typeof options === 'string' ? options : options && options.encoding;
  if (encoding && encoding !== 'buffer' && !Buffer.isEncoding(encoding)) {
    const error = new TypeError(`Unknown encoding: ${encoding}`);
    error.code = 'ERR_INVALID_ARG_VALUE';
    throw error;
  }
  const chunks = [];
  let total = 0;
  let remainingHint = sizeHint;
  let growing = false;
  for (;;) {
    // One lookahead byte distinguishes EOF at the limit from excess data.
    const capacity = Math.min(
      64 * 1024,
      maxBytes - total + 1,
      remainingHint > 0 ? remainingHint : growing ? 64 * 1024 : 1,
    );
    const chunk = Buffer.allocUnsafe(capacity);
    const count = fs.readSync(fd, chunk, 0, capacity, null);
    if (count === 0) break;
    total += count;
    if (total > maxBytes)
      throw fileLimitExceeded(requestedPath, total, maxBytes);
    if (remainingHint <= 0) growing = true;
    remainingHint = Math.max(0, remainingHint - count);
    chunks.push(chunk.subarray(0, count));
  }
  const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  return encoding ? bytes.toString(encoding) : bytes;
}

module.exports = function createRootedFilesystem(root) {
  if (typeof root !== 'string' || root.length === 0) {
    throw new TypeError('root must be a non-empty string');
  }

  // Resolve the supplied components in filesystem order. Normalizing first
  // would erase a symlink followed by '..' and select a different root.
  const realRoot = fs.realpathSync.native(root);
  const rootStat = fs.statSync(realRoot);
  if (!rootStat.isDirectory()) {
    throw rootedError(
      ERROR_CODES.NOT_DIRECTORY,
      `Expected a directory root: ${root}`,
      root,
    );
  }

  function verifyRootByName(requestedPath) {
    let currentRealpath, currentStat;
    try {
      currentRealpath = fs.realpathSync.native(realRoot);
      currentStat = fs.statSync(currentRealpath);
    } catch (error) {
      throw pathEscaped(requestedPath, error);
    }
    if (!currentStat.isDirectory() || !sameIdentity(rootStat, currentStat)) {
      throw pathEscaped(requestedPath);
    }
    return currentRealpath;
  }

  function openRoot(requestedPath) {
    let fd;
    let descriptor;
    try {
      if (process.platform !== 'win32') {
        fd = fs.openSync(
          realRoot,
          openFlags(fs.constants.O_RDONLY, [
            fs.constants.O_DIRECTORY,
            fs.constants.O_NOFOLLOW,
          ]),
        );
        const openedStat = fs.fstatSync(fd);
        if (!openedStat.isDirectory() || !sameIdentity(rootStat, openedStat)) {
          throw pathEscaped(requestedPath);
        }
        descriptor = descriptorPath(fd);
        if (
          descriptor &&
          !sameIdentity(openedStat, fs.statSync(descriptor.realpath))
        ) {
          throw pathEscaped(requestedPath);
        }
      }

      const currentRealpath = descriptor
        ? descriptor.realpath
        : verifyRootByName(requestedPath);
      return {
        fd,
        basePath: descriptor ? descriptor.path : realRoot,
        realpath: currentRealpath,
        stat: rootStat,
        descriptorBacked: Boolean(descriptor),
      };
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      if (['ELOOP', 'EMLINK', 'ENOENT', 'ENOTDIR'].includes(error.code)) {
        throw pathEscaped(requestedPath, error);
      }
      throw error;
    }
  }

  function closeRoot(handle) {
    if (handle && handle.fd !== undefined) fs.closeSync(handle.fd);
  }

  function resolveRequest(requestedPath, allowRoot) {
    if (typeof requestedPath !== 'string' || requestedPath.length === 0) {
      throw new TypeError('path must be a non-empty string');
    }

    if (path.isAbsolute(requestedPath)) {
      throw pathEscaped(requestedPath);
    }

    const lexicalPath = path.resolve(realRoot, requestedPath);
    const relative = path.relative(realRoot, lexicalPath);
    if ((!allowRoot && relative === '') || escapesRoot(relative)) {
      throw pathEscaped(requestedPath);
    }

    return {
      requestedPath,
      relative,
      physicalPath: path.join(realRoot, relative),
    };
  }

  function inspectExisting(resolved, leafKind, rootHandle) {
    const components = resolved.relative.split(path.sep);
    let current = rootHandle.basePath;
    let currentStat = rootHandle.stat;

    for (let i = 0; i < components.length; i++) {
      current = path.join(current, components[i]);
      currentStat = fs.lstatSync(current);
      if (currentStat.isSymbolicLink()) {
        throw pathEscaped(resolved.requestedPath);
      }
      if (i < components.length - 1 && !currentStat.isDirectory()) {
        throw notDirectory(resolved.requestedPath);
      }
    }

    if (leafKind === 'file' && !currentStat.isFile()) {
      throw notRegularFile(resolved.requestedPath);
    }
    if (leafKind === 'directory' && !currentStat.isDirectory()) {
      throw notDirectory(resolved.requestedPath);
    }
    return currentStat;
  }

  function expectedFile(resolved, rootHandle) {
    const inspectedStat = inspectExisting(resolved, 'file', rootHandle);
    const expectedPath = path.join(rootHandle.basePath, resolved.relative);
    const expectedRealpath = fs.realpathSync.native(expectedPath);
    if (!isWithinRoot(expectedRealpath, rootHandle.realpath)) {
      throw pathEscaped(resolved.requestedPath);
    }
    const expectedStat = fs.statSync(expectedRealpath);
    if (!expectedStat.isFile()) {
      throw notRegularFile(resolved.requestedPath);
    }
    if (!sameIdentity(inspectedStat, expectedStat)) {
      throw pathEscaped(resolved.requestedPath);
    }
    return {expectedRealpath, expectedStat};
  }

  function verifyOpenedFile(fd, resolved, expected, rootHandle) {
    const openedStat = fs.fstatSync(fd);
    if (!openedStat.isFile()) {
      throw notRegularFile(resolved.requestedPath);
    }
    // libuv 1.49 and 1.50 on Windows can report a different volume ID
    // by path than by handle (libuv #4696 and #4698). In that case
    // compare like with like below, still requiring matching file IDs.
    const checkSecondHandle = !sameIdentity(openedStat, expected.expectedStat);
    if (
      checkSecondHandle &&
      (process.platform !== 'win32' ||
        !/^1\.(49|50)\./.test(process.versions.uv) ||
        !openedStat.ino ||
        openedStat.ino !== expected.expectedStat.ino)
    )
      throw pathEscaped(resolved.requestedPath);

    const descriptor = descriptorPath(fd);
    if (descriptor) {
      if (!isWithinRoot(descriptor.realpath, rootHandle.realpath)) {
        throw pathEscaped(resolved.requestedPath);
      }
      return openedStat;
    }

    // Windows does not expose a portable /proc-style pathname for an open
    // handle. Re-resolve the name and require it still to identify the opened
    // object. This rejects static links and ordinary swaps; see the README for
    // the narrower hostile-race guarantee on platforms without openat/handle-
    // relative traversal in Node's public fs API.
    let currentRealpath, currentStat;
    try {
      currentRealpath = fs.realpathSync.native(
        path.join(rootHandle.basePath, resolved.relative),
      );
      currentStat = fs.statSync(currentRealpath);
    } catch (error) {
      throw pathEscaped(resolved.requestedPath, error);
    }
    if (
      !isWithinRoot(currentRealpath, rootHandle.realpath) ||
      !sameIdentity(expected.expectedStat, currentStat)
    ) {
      throw pathEscaped(resolved.requestedPath);
    }
    if (checkSecondHandle) {
      const checkFd = fs.openSync(currentRealpath, 'r');
      try {
        const checkedStat = fs.fstatSync(checkFd);
        if (!checkedStat.isFile() || !sameIdentity(openedStat, checkedStat))
          throw pathEscaped(resolved.requestedPath);
      } finally {
        fs.closeSync(checkFd);
      }
    }
    return openedStat;
  }

  function byteLimit(options) {
    let maxBytes;
    if (options !== null && typeof options === 'object') {
      maxBytes = options.maxBytes;
      if (
        maxBytes !== undefined &&
        (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
      ) {
        throw new TypeError('options.maxBytes must be a non-negative integer');
      }
    }
    return maxBytes;
  }

  function readFile(requestedPath, options) {
    const maxBytes = byteLimit(options);
    return withRegularFile(requestedPath, maxBytes, (fd, stat) =>
      maxBytes === undefined
        ? fs.readFileSync(fd, options)
        : readBounded(fd, requestedPath, maxBytes, options, stat.size),
    );
  }

  function statFile(requestedPath, options) {
    return withRegularFile(
      requestedPath,
      byteLimit(options),
      (fd, stat) => stat,
    );
  }

  function withRegularFile(requestedPath, maxBytes, operation) {
    const resolved = resolveRequest(requestedPath);
    let rootHandle;
    let fd;
    let expectedReady = false;
    try {
      rootHandle = openRoot(requestedPath);
      const expected = expectedFile(resolved, rootHandle);
      expectedReady = true;
      if (maxBytes !== undefined && expected.expectedStat.size > maxBytes) {
        throw fileLimitExceeded(
          requestedPath,
          expected.expectedStat.size,
          maxBytes,
        );
      }
      fd = fs.openSync(
        path.join(rootHandle.basePath, resolved.relative),
        openFlags(fs.constants.O_RDONLY, [
          fs.constants.O_NOFOLLOW,
          fs.constants.O_NONBLOCK,
        ]),
      );
      const openedStat = verifyOpenedFile(fd, resolved, expected, rootHandle);
      if (maxBytes !== undefined && openedStat.size > maxBytes) {
        throw fileLimitExceeded(requestedPath, openedStat.size, maxBytes);
      }
      return operation(fd, openedStat);
    } catch (error) {
      if (
        ['ELOOP', 'EMLINK'].includes(error.code) ||
        (expectedReady && ['ENOENT', 'ENOTDIR'].includes(error.code))
      ) {
        throw pathEscaped(requestedPath, error);
      }
      throw error;
    } finally {
      try {
        if (fd !== undefined) fs.closeSync(fd);
      } finally {
        closeRoot(rootHandle);
      }
    }
  }

  function prepareParent(resolved, rootHandle) {
    const parentRelative = path.dirname(resolved.relative);
    const parentPath = path.join(rootHandle.basePath, parentRelative);
    const parentRequest =
      parentRelative === '.' ? '.' : parentRelative.split(path.sep).join('/');
    const parentResolved = {
      requestedPath: parentRequest,
      relative: parentRelative,
      physicalPath: parentPath,
    };

    let inspectedStat;
    if (parentRelative === '.') {
      inspectedStat = rootHandle.stat;
    } else {
      inspectedStat = inspectExisting(parentResolved, 'directory', rootHandle);
    }
    const expectedRealpath = fs.realpathSync.native(parentPath);
    if (!isWithinRoot(expectedRealpath, rootHandle.realpath)) {
      throw pathEscaped(resolved.requestedPath);
    }
    const expectedStat = fs.statSync(expectedRealpath);
    if (
      !expectedStat.isDirectory() ||
      !sameIdentity(inspectedStat, expectedStat)
    ) {
      throw pathEscaped(resolved.requestedPath);
    }

    return {parentPath, expectedRealpath, expectedStat};
  }

  function verifyParentByName(resolved, parent, rootHandle) {
    let currentRealpath, currentStat;
    try {
      currentRealpath = fs.realpathSync.native(parent.parentPath);
      currentStat = fs.statSync(currentRealpath);
    } catch (error) {
      throw pathEscaped(resolved.requestedPath, error);
    }
    if (
      !isWithinRoot(currentRealpath, rootHandle.realpath) ||
      !sameIdentity(parent.expectedStat, currentStat)
    ) {
      throw pathEscaped(resolved.requestedPath);
    }
  }

  function openParent(resolved, parent, rootHandle) {
    let fd;
    let descriptor;

    // A descriptor pathname is itself a symlink in procfs/devfs. When the
    // requested parent is the root, reuse the already-verified root handle
    // instead of trying to reopen that pseudo-link with O_NOFOLLOW.
    if (
      rootHandle.descriptorBacked &&
      sameIdentity(parent.expectedStat, rootHandle.stat)
    ) {
      return {
        fd: undefined,
        basePath: rootHandle.basePath,
        descriptorBacked: true,
      };
    }

    // Opening directory handles is not supported by Node's fs.open on Windows.
    // Other platforms get an O_NOFOLLOW directory descriptor and, where the OS
    // exposes it, all subsequent names are resolved through that stable handle.
    if (process.platform !== 'win32') {
      try {
        fd = fs.openSync(
          parent.parentPath,
          openFlags(fs.constants.O_RDONLY, [
            fs.constants.O_DIRECTORY,
            fs.constants.O_NOFOLLOW,
          ]),
        );
      } catch (error) {
        if (['ELOOP', 'EMLINK', 'ENOENT', 'ENOTDIR'].includes(error.code)) {
          throw pathEscaped(resolved.requestedPath, error);
        }
        throw error;
      }

      try {
        const openedStat = fs.fstatSync(fd);
        if (
          !openedStat.isDirectory() ||
          !sameIdentity(openedStat, parent.expectedStat)
        ) {
          throw pathEscaped(resolved.requestedPath);
        }
        descriptor = descriptorPath(fd);
        if (
          descriptor &&
          (!isWithinRoot(descriptor.realpath, rootHandle.realpath) ||
            !sameIdentity(openedStat, fs.statSync(descriptor.realpath)))
        ) {
          throw pathEscaped(resolved.requestedPath);
        }
      } catch (error) {
        fs.closeSync(fd);
        throw error;
      }
    } else {
      verifyParentByName(resolved, parent, rootHandle);
    }

    return {
      fd,
      basePath: descriptor ? descriptor.path : parent.parentPath,
      descriptorBacked: Boolean(descriptor),
    };
  }

  function destinationStat(resolved, targetPath) {
    try {
      const stat = fs.lstatSync(targetPath);
      if (stat.isSymbolicLink()) {
        throw pathEscaped(resolved.requestedPath);
      }
      if (!stat.isFile()) {
        throw notRegularFile(resolved.requestedPath);
      }
      return stat;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  function closeParent(handle) {
    if (handle.fd !== undefined) fs.closeSync(handle.fd);
  }

  function ensureDirectory(requestedPath) {
    const resolved = resolveRequest(requestedPath, true);
    if (resolved.relative === '') return;

    let rootHandle;
    try {
      rootHandle = openRoot(requestedPath);
      const components = resolved.relative.split(path.sep);
      let currentRelative = '';
      for (let i = 0; i < components.length; i++) {
        currentRelative = path.join(currentRelative, components[i]);
        const childResolved = {
          requestedPath,
          relative: currentRelative,
          physicalPath: path.join(rootHandle.basePath, currentRelative),
        };
        const parent = prepareParent(childResolved, rootHandle);
        const handle = openParent(childResolved, parent, rootHandle);
        const childPath = path.join(handle.basePath, components[i]);

        try {
          let childStat;
          try {
            childStat = fs.lstatSync(childPath);
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            if (!handle.descriptorBacked) {
              verifyParentByName(childResolved, parent, rootHandle);
            }
            try {
              fs.mkdirSync(childPath);
            } catch (mkdirError) {
              if (mkdirError.code !== 'EEXIST') throw mkdirError;
            }
            childStat = fs.lstatSync(childPath);
          }

          if (childStat.isSymbolicLink()) {
            throw pathEscaped(requestedPath);
          }
          if (!childStat.isDirectory()) {
            throw notDirectory(requestedPath);
          }
          if (!handle.descriptorBacked) {
            verifyParentByName(childResolved, parent, rootHandle);
          }

          const childRealpath = fs.realpathSync.native(
            childResolved.physicalPath,
          );
          const childRealStat = fs.statSync(childRealpath);
          if (
            !isWithinRoot(childRealpath, rootHandle.realpath) ||
            !childRealStat.isDirectory() ||
            !sameIdentity(childStat, childRealStat)
          ) {
            throw pathEscaped(requestedPath);
          }
        } finally {
          closeParent(handle);
        }
      }
    } finally {
      closeRoot(rootHandle);
    }
  }

  function withWriteTarget(requestedPath, operation) {
    const resolved = resolveRequest(requestedPath);
    let rootHandle;
    let handle;
    try {
      rootHandle = openRoot(requestedPath);
      const parent = prepareParent(resolved, rootHandle);
      handle = openParent(resolved, parent, rootHandle);
      operation(
        resolved,
        path.join(handle.basePath, path.basename(resolved.relative)),
      );
      if (!handle.descriptorBacked) {
        verifyParentByName(resolved, parent, rootHandle);
      }
    } finally {
      try {
        if (handle) closeParent(handle);
      } finally {
        closeRoot(rootHandle);
      }
    }
  }

  function assertWritableFile(requestedPath) {
    withWriteTarget(requestedPath, destinationStat);
  }

  function writeData(fd, data, options) {
    if (typeof data === 'string' || ArrayBuffer.isView(data))
      fs.writeFileSync(fd, data, options);
    else for (const chunk of data) fs.writeFileSync(fd, chunk, options);
  }

  // The private staging tree owns any incomplete file after a failed write.
  function writeFileExclusive(requestedPath, data, options) {
    withWriteTarget(requestedPath, (_, target) => {
      const fd = fs.openSync(target, 'wx');
      try {
        writeData(fd, data, options);
      } finally {
        fs.closeSync(fd);
      }
    });
  }

  function writeFileAtomic(requestedPath, data, options) {
    const resolved = resolveRequest(requestedPath);
    let rootHandle;
    let handle;
    let parent;
    const basename = path.basename(resolved.relative);
    let targetPath;
    let tempPath;
    let tempFd;
    let publicationFailure;

    try {
      rootHandle = openRoot(requestedPath);
      parent = prepareParent(resolved, rootHandle);
      handle = openParent(resolved, parent, rootHandle);
      targetPath = path.join(handle.basePath, basename);
      const existing = destinationStat(resolved, targetPath);
      const mode = existing ? existing.mode & 0o777 : 0o666;
      const tempName = privateSiblingName('temporary');
      const candidatePath = path.join(handle.basePath, tempName);
      tempFd = fs.openSync(
        candidatePath,
        openFlags(fs.constants.O_WRONLY, [
          fs.constants.O_CREAT,
          fs.constants.O_EXCL,
          fs.constants.O_NOFOLLOW,
        ]),
        mode,
      );
      tempPath = candidatePath;
      if (!fs.fstatSync(tempFd).isFile()) {
        throw notRegularFile(requestedPath);
      }
      writeData(tempFd, data, options);
      fs.fsyncSync(tempFd);
      // A failed close may already have released the descriptor.
      const completedFd = tempFd;
      tempFd = undefined;
      fs.closeSync(completedFd);

      if (!handle.descriptorBacked) {
        verifyParentByName(resolved, parent, rootHandle);
      }
      destinationStat(resolved, targetPath);
      fs.renameSync(tempPath, targetPath);
      tempPath = undefined;

      syncDirectory(handle.fd === undefined ? rootHandle.fd : handle.fd);
    } catch (error) {
      publicationFailure = error;
      throw error;
    } finally {
      const cleanupErrors = [];
      function release(operation, ignoreMissing = false) {
        try {
          operation();
        } catch (error) {
          if (!ignoreMissing || error.code !== 'ENOENT')
            cleanupErrors.push(error);
        }
      }
      if (tempFd !== undefined) release(() => fs.closeSync(tempFd));
      if (tempPath !== undefined) release(() => fs.unlinkSync(tempPath), true);
      if (handle) release(() => closeParent(handle));
      if (rootHandle) release(() => closeRoot(rootHandle));
      if (cleanupErrors.length) {
        const cleanupError =
          cleanupErrors.length === 1
            ? cleanupErrors[0]
            : new AggregateError(cleanupErrors, 'Atomic write cleanup failed');
        if (publicationFailure === undefined) throw cleanupError;
        if (
          publicationFailure instanceof Error &&
          Object.isExtensible(publicationFailure)
        )
          publicationFailure.cleanupError = cleanupError;
        else
          throw new AggregateError(
            [publicationFailure, cleanupError],
            'Atomic write and cleanup failed',
            {cause: publicationFailure},
          );
      }
    }
  }

  function changedDestination() {
    const error = new Error('Directory changed during publication');
    error.code = 'EBUSY';
    return error;
  }

  function directoryState(resolved, filename) {
    try {
      const stat = fs.lstatSync(filename);
      if (stat.isSymbolicLink()) throw pathEscaped(resolved.requestedPath);
      if (!stat.isDirectory()) throw notDirectory(resolved.requestedPath);
      return stat;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  function syncDirectory(fd) {
    if (fd === undefined) return;
    try {
      fs.fsyncSync(fd);
    } catch (error) {
      if (!['EBADF', 'EINVAL', 'ENOTSUP'].includes(error.code)) throw error;
    }
  }

  // Capture the old directory before generation begins. No handle is retained
  // while the caller builds its replacement; publication reopens and checks the
  // root, parent and destination identities before moving either tree.
  function prepareDirectoryReplacement(destinationPath) {
    const destination = resolveRequest(destinationPath, false);
    let rootHandle, handle, parent, existing;
    try {
      rootHandle = openRoot(destinationPath);
      parent = prepareParent(destination, rootHandle);
      handle = openParent(destination, parent, rootHandle);
      existing = directoryState(
        destination,
        path.join(handle.basePath, path.basename(destination.relative)),
      );
    } finally {
      try {
        if (handle) closeParent(handle);
      } finally {
        closeRoot(rootHandle);
      }
    }
    function sharesParent(source) {
      if (
        path.dirname(source.physicalPath) ===
        path.dirname(destination.physicalPath)
      )
        return true;
      let sourceRoot;
      try {
        sourceRoot = openRoot(source.requestedPath);
        const sourceParent = prepareParent(source, sourceRoot);
        return sameIdentity(sourceParent.expectedStat, parent.expectedStat);
      } catch (error) {
        if (
          ['ENOENT', 'ENOTDIR', ERROR_CODES.NOT_DIRECTORY].includes(error.code)
        )
          return false;
        throw error;
      } finally {
        closeRoot(sourceRoot);
      }
    }
    let used = false;
    return function publishDirectory(sourcePath) {
      if (used)
        throw new Error('directory publication has already been attempted');
      const source = resolveRequest(sourcePath, false);
      if (
        source.physicalPath === destination.physicalPath ||
        !sharesParent(source)
      )
        throw new TypeError(
          'staging and output must be distinct sibling directories',
        );
      // Win32 lexical equality can describe either one entry or two different
      // siblings. Preserve the early rejection only for the actual old entry.
      if (
        existing &&
        path.relative(source.physicalPath, destination.physicalPath) === ''
      ) {
        const sourceEntry = fs.lstatSync(source.physicalPath, {
          throwIfNoEntry: false,
        });
        if (sourceEntry && sameIdentity(sourceEntry, existing))
          throw new TypeError(
            'staging and output must be distinct sibling directories',
          );
      }
      used = true;
      return replacePreparedDirectory(source, destination, parent, existing);
    };
  }

  function replacePreparedDirectory(
    source,
    destination,
    expectedParent,
    existing,
  ) {
    let rootHandle, handle, parent, sourceStat, sourcePath, targetPath;
    let backupPath,
      backupDirectory,
      backupStat,
      backupFd,
      previousPath,
      recoveryPath;
    let oldMoved = false,
      newMoved = false,
      committed = false,
      modeChanged = false;
    let publishedDirectory, failure, cleanupError;

    function verifyParent() {
      if (!handle.descriptorBacked)
        verifyParentByName(destination, parent, rootHandle);
    }
    function verifyDirectory(filename, expected) {
      const current = directoryState(destination, filename);
      if (
        expected === null
          ? current !== null
          : !current || !sameIdentity(current, expected)
      )
        throw changedDestination();
    }
    function removeBackup() {
      if (!backupPath || oldMoved) return;
      verifyParent();
      verifyDirectory(backupPath, backupStat);
      fs.rmSync(backupPath, {recursive: true, maxRetries: 2, retryDelay: 10});
      backupPath = undefined;
    }

    try {
      rootHandle = openRoot(destination.requestedPath);
      parent = prepareParent(destination, rootHandle);
      if (!sameIdentity(parent.expectedStat, expectedParent.expectedStat))
        throw changedDestination();
      handle = openParent(destination, parent, rootHandle);
      sourcePath = path.join(handle.basePath, path.basename(source.relative));
      targetPath = path.join(
        handle.basePath,
        path.basename(destination.relative),
      );
      sourceStat = directoryState(source, sourcePath);
      if (!sourceStat) {
        const error = new Error('staging directory does not exist');
        error.code = 'ENOENT';
        throw error;
      }
      verifyDirectory(targetPath, existing);
      if (existing && sameIdentity(sourceStat, existing))
        throw new TypeError('staging and output must be distinct directories');
      // A rename can release a short alias or change case-preserved spelling.
      // Subsequent promotion and rollback need the actual source and target
      // entries after those aliases no longer exist.
      const siblings = new Map();
      sourcePath = path.join(
        handle.basePath,
        storedEntryName(sourcePath, siblings),
      );
      verifyDirectory(sourcePath, sourceStat);
      if (existing) {
        targetPath = path.join(
          handle.basePath,
          storedEntryName(targetPath, siblings),
        );
        verifyDirectory(targetPath, existing);
      }
      // Staging roots are private while being populated. Publish with the
      // destination's basic permissions, or normal mkdir permissions initially.
      fs.chmodSync(
        sourcePath,
        existing ? existing.mode & 0o777 : 0o777 & ~process.umask(),
      );
      modeChanged = true;
      if (existing) {
        const backupName = privateSiblingName('directory-rollback');
        const candidate = path.join(handle.basePath, backupName);
        fs.mkdirSync(candidate, {mode: 0o700});
        backupPath = candidate;
        backupDirectory = path.join(parent.expectedRealpath, backupName);
        backupStat = fs.lstatSync(backupPath);
        let backupBase = backupPath;
        if (process.platform !== 'win32') {
          backupFd = fs.openSync(
            backupPath,
            openFlags(fs.constants.O_RDONLY, [
              fs.constants.O_DIRECTORY,
              fs.constants.O_NOFOLLOW,
            ]),
          );
          if (!sameIdentity(backupStat, fs.fstatSync(backupFd)))
            throw changedDestination();
          const descriptor = descriptorPath(backupFd);
          if (descriptor) backupBase = descriptor.path;
        }
        previousPath = path.join(backupBase, 'previous');
        recoveryPath = path.join(backupDirectory, 'previous');
        verifyParent();
        verifyDirectory(targetPath, existing);
        fs.renameSync(targetPath, previousPath);
        oldMoved = true;
      }
      verifyParent();
      verifyDirectory(sourcePath, sourceStat);
      verifyDirectory(targetPath, null);
      fs.renameSync(sourcePath, targetPath);
      newMoved = true;
      // The destination's stored spelling only exists after the rename. Resolve
      // it while rollback is available and verify it names the staged tree.
      publishedDirectory = storedDirectoryPath(targetPath);
      verifyDirectory(publishedDirectory, sourceStat);
      syncDirectory(backupFd);
      syncDirectory(handle.fd === undefined ? rootHandle.fd : handle.fd);
      committed = true;
    } catch (error) {
      failure = writeFailed(destination.requestedPath, error);
      let recoveryFailure;
      try {
        if (newMoved) {
          verifyParent();
          verifyDirectory(targetPath, sourceStat);
          verifyDirectory(sourcePath, null);
          fs.renameSync(targetPath, sourcePath);
          newMoved = false;
        }
        if (oldMoved) {
          verifyParent();
          verifyDirectory(previousPath, existing);
          verifyDirectory(targetPath, null);
          fs.renameSync(previousPath, targetPath);
          oldMoved = false;
        }
      } catch (recoveryError) {
        recoveryFailure = recoveryError;
      }
      try {
        if (modeChanged && !newMoved) {
          verifyParent();
          verifyDirectory(sourcePath, sourceStat);
          fs.chmodSync(sourcePath, sourceStat.mode & 0o7777);
          modeChanged = false;
        }
        if (handle)
          syncDirectory(handle.fd === undefined ? rootHandle.fd : handle.fd);
      } catch (recoveryError) {
        recoveryFailure = recoveryFailure
          ? new AggregateError([recoveryFailure, recoveryError])
          : recoveryError;
      }
      if (recoveryFailure) {
        const retainedPath = existing
          ? oldMoved
            ? recoveryPath
            : path.join(parent.expectedRealpath, path.basename(targetPath))
          : undefined;
        failure = writeFailed(
          destination.requestedPath,
          new AggregateError([error, recoveryFailure]),
          'Directory publication failed and recovery was incomplete' +
            (retainedPath
              ? `; previous output ${
                  oldMoved ? 'retained' : 'restored'
                } at: ${retainedPath}`
              : ''),
        );
        failure.recoveryPath = retainedPath;
      }
    } finally {
      if (committed) oldMoved = false;
      try {
        removeBackup();
      } catch (error) {
        cleanupError = writeFailed(
          destination.requestedPath,
          error,
          `Could not remove directory publication backup: ${backupDirectory}`,
        );
        cleanupError.artifactPath = backupDirectory;
      }
      for (const close of [
        () => {
          if (backupFd !== undefined) fs.closeSync(backupFd);
        },
        () => {
          if (handle) closeParent(handle);
        },
        () => closeRoot(rootHandle),
      ]) {
        try {
          close();
        } catch (error) {
          cleanupError =
            cleanupError ||
            writeFailed(
              destination.requestedPath,
              error,
              'Could not close directory handle after publication attempt at ' +
                destination.requestedPath,
            );
        }
      }
    }
    if (!committed) {
      if (failure && cleanupError) {
        failure.cleanupError = cleanupError;
        failure.message += '. ' + cleanupError.message;
      }
      throw failure || cleanupError;
    }
    // Once committed, housekeeping cannot turn the new site into a failed call.
    return {directory: publishedDirectory, cleanupError};
  }

  return Object.freeze({
    root: realRoot,
    readFile,
    statFile,
    ensureDirectory,
    assertWritableFile,
    writeFileAtomic,
    writeFileExclusive,
    prepareDirectoryReplacement,
  });
};

module.exports.ERROR_CODES = ERROR_CODES;
module.exports.RootedFilesystemError = RootedFilesystemError;
