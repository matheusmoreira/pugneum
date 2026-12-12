const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {describe, test} = require('node:test');

const createRootedFilesystem = require('../');
const {ERROR_CODES} = createRootedFilesystem;

function temporaryRoot(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-fs-'));
  t.after(() => fs.rmSync(directory, {recursive: true}));
  return directory;
}

function makeSymlinkOrSkip(t, target, link, type) {
  try {
    const platformType =
      process.platform === 'win32' && type === 'dir' ? 'junction' : type;
    fs.symlinkSync(target, link, platformType);
    return true;
  } catch (error) {
    if (['EACCES', 'ENOTSUP', 'EPERM'].includes(error.code)) {
      t.skip(`symlinks are unavailable on this runner (${error.code})`);
      return false;
    }
    throw error;
  }
}

function assertPathEscape(fn) {
  assert.throws(fn, (error) => {
    assert.strictEqual(error.code, ERROR_CODES.PATH_ESCAPE);
    return true;
  });
}

function assertNotRegular(fn) {
  assert.throws(fn, (error) => {
    assert.strictEqual(error.code, ERROR_CODES.NOT_REGULAR_FILE);
    return true;
  });
}

function assertNotDirectory(fn) {
  assert.throws(fn, (error) => {
    assert.strictEqual(error.code, ERROR_CODES.NOT_DIRECTORY);
    return true;
  });
}

function assertWriteFailed(fn, requestedPath) {
  assert.throws(fn, (error) => {
    assert.strictEqual(error.code, 'PUGNEUM:FILESYSTEM_WRITE_FAILED');
    assert.strictEqual(error.path, requestedPath);
    return true;
  });
}

function failPublicationRename(t, destinationName) {
  const originalRenameSync = fs.renameSync;
  let failed = false;
  fs.renameSync = function (source, destination) {
    if (
      !failed &&
      path.basename(destination) === destinationName &&
      path.basename(source).endsWith('.temporary')
    ) {
      failed = true;
      const error = new Error('injected publication failure');
      error.code = 'EIO';
      throw error;
    }
    return Reflect.apply(originalRenameSync, this, arguments);
  };
  t.after(() => {
    fs.renameSync = originalRenameSync;
  });
  return () => failed;
}

describe('rooted regular-file reads', () => {
  test('statFile validates the same regular-file boundary without reading content', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'file.bin'), '1234');
    fs.mkdirSync(path.join(root, 'directory'));
    const files = createRootedFilesystem(root);
    const read = t.mock.method(fs, 'readSync', () =>
      assert.fail('metadata operation read file bytes'),
    );
    const wholeRead = t.mock.method(fs, 'readFileSync', () =>
      assert.fail('metadata operation read file bytes'),
    );
    const stat = files.statFile('file.bin', {maxBytes: 4});
    assert.ok(stat.isFile());
    assert.strictEqual(stat.size, 4);
    assert.throws(() => files.statFile('file.bin', {maxBytes: 3}), {
      code: ERROR_CODES.LIMIT_EXCEEDED,
      size: 4,
      maxBytes: 3,
    });
    assert.throws(() => files.statFile('file.bin', {maxBytes: -1}), TypeError);
    assertNotRegular(() => files.statFile('directory'));
    assertPathEscape(() => files.statFile('../escape'));
    assert.throws(() => files.statFile('missing'), {code: 'ENOENT'});
    if (
      makeSymlinkOrSkip(
        t,
        path.join(root, 'file.bin'),
        path.join(root, 'alias'),
        'file',
      )
    )
      assertPathEscape(() => files.statFile('alias'));
    assert.strictEqual(read.mock.callCount(), 0);
    assert.strictEqual(wholeRead.mock.callCount(), 0);
  });

  test('bounded small files allocate their checked size plus one EOF probe', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const alloc = Buffer.allocUnsafe;
    let capacities = [];
    t.mock.method(Buffer, 'allocUnsafe', (size) => {
      capacities.push(size);
      return alloc(size);
    });
    for (const size of [4, 16]) {
      const bytes = Buffer.alloc(size, 65);
      fs.writeFileSync(path.join(root, 'small'), bytes);
      capacities = [];
      const actual = files.readFile('small', {maxBytes: 64 * 1024 * 1024});
      assert.deepEqual(actual, bytes);
      assert.deepEqual(capacities, [size, 1]);
    }
  });

  test('enforces actual bytes after a file grows beyond its checked size', (t) => {
    const root = temporaryRoot(t);
    const target = path.join(root, 'growing.txt');
    fs.writeFileSync(target, '1234');
    const files = createRootedFilesystem(root);
    const originalFstat = fs.fstatSync;
    let grew = false;
    t.mock.method(fs, 'fstatSync', function (fd) {
      const stat = Reflect.apply(originalFstat, this, arguments);
      if (stat.isFile() && !grew) {
        grew = true;
        fs.appendFileSync(target, '56789');
      }
      return stat;
    });
    assert.throws(
      () => files.readFile('growing.txt', {maxBytes: 4}),
      (error) => {
        assert.strictEqual(error.code, ERROR_CODES.LIMIT_EXCEEDED);
        assert.strictEqual(error.maxBytes, 4);
        assert.ok(error.size > 4);
        return true;
      },
    );
    assert.strictEqual(grew, true);
  });

  test('bounds regular size-zero pseudo-files by bytes actually returned', (t) => {
    if (process.platform !== 'linux' || !fs.existsSync('/proc/self/status'))
      return t.skip('Linux proc status is unavailable');
    const files = createRootedFilesystem('/proc/self');
    assert.strictEqual(fs.statSync('/proc/self/status').size, 0);
    assert.throws(() => files.readFile('status', {maxBytes: 0}), {
      code: ERROR_CODES.LIMIT_EXCEEDED,
    });
  });

  test('bounded reads preserve byte and encoding results at exact limits', (t) => {
    const root = temporaryRoot(t);
    const bytes = Buffer.from('é😀');
    fs.writeFileSync(path.join(root, 'text'), bytes);
    fs.writeFileSync(path.join(root, 'empty'), '');
    const files = createRootedFilesystem(root);
    for (const encoding of [undefined, null, 'utf8', 'hex', 'base64']) {
      const options = {maxBytes: bytes.length, encoding};
      assert.deepStrictEqual(
        files.readFile('text', options),
        fs.readFileSync(path.join(root, 'text'), {encoding}),
      );
    }
    assert.deepStrictEqual(
      files.readFile('empty', {maxBytes: 0}),
      Buffer.alloc(0),
    );
  });

  test('requires a directory as the configured root', (t) => {
    const sandbox = temporaryRoot(t);
    const file = path.join(sandbox, 'file.txt');
    fs.writeFileSync(file, 'not a directory');

    assertNotDirectory(() => createRootedFilesystem(file));
  });

  test('reads the opened regular-file descriptor', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'index.html'), 'hello');
    const files = createRootedFilesystem(root);

    assert.strictEqual(files.readFile('index.html', 'utf8'), 'hello');
    assert.deepStrictEqual(files.readFile('index.html'), Buffer.from('hello'));
  });

  test('rejects an oversized regular file before allocating its contents', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'large.txt'), '12345');
    const files = createRootedFilesystem(root);
    const originalReadSync = fs.readSync;
    let reads = 0;
    fs.readSync = function () {
      reads++;
      return Reflect.apply(originalReadSync, this, arguments);
    };
    t.after(() => {
      fs.readSync = originalReadSync;
    });

    assert.throws(
      () => files.readFile('large.txt', {encoding: 'utf8', maxBytes: 4}),
      (failure) => {
        assert.strictEqual(failure.code, ERROR_CODES.LIMIT_EXCEEDED);
        assert.strictEqual(failure.path, 'large.txt');
        assert.strictEqual(failure.size, 5);
        assert.strictEqual(failure.maxBytes, 4);
        return true;
      },
    );
    assert.strictEqual(reads, 0);
    assert.strictEqual(
      files.readFile('large.txt', {encoding: 'utf8', maxBytes: 5}),
      '12345',
    );
    assert.ok(reads > 0);
  });

  test('rechecks the opened file size before reading across a growth race', (t) => {
    const root = temporaryRoot(t);
    const target = path.join(root, 'growing.txt');
    fs.writeFileSync(target, '1234');
    const files = createRootedFilesystem(root);
    const originalOpenSync = fs.openSync;
    const originalReadFileSync = fs.readFileSync;
    let opens = 0;
    let reads = 0;
    fs.openSync = function () {
      opens++;
      if (opens === 2) {
        const appendDescriptor = originalOpenSync(target, 'a');
        try {
          fs.writeSync(appendDescriptor, '5');
        } finally {
          fs.closeSync(appendDescriptor);
        }
      }
      return Reflect.apply(originalOpenSync, this, arguments);
    };
    fs.readFileSync = function () {
      reads++;
      return Reflect.apply(originalReadFileSync, this, arguments);
    };
    t.after(() => {
      fs.openSync = originalOpenSync;
      fs.readFileSync = originalReadFileSync;
    });

    assert.throws(
      () => files.readFile('growing.txt', {encoding: 'utf8', maxBytes: 4}),
      (failure) => {
        assert.strictEqual(failure.code, ERROR_CODES.LIMIT_EXCEEDED);
        assert.strictEqual(failure.size, 5);
        assert.strictEqual(failure.maxBytes, 4);
        return true;
      },
    );
    assert.strictEqual(reads, 0);
  });

  test('validates maxBytes without touching the filesystem', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);

    for (const maxBytes of [-1, 1.5, '1']) {
      assert.throws(
        () => files.readFile('missing.txt', {maxBytes}),
        /options\.maxBytes must be a non-negative integer/,
      );
    }
  });

  test('contains descendants when the configured root is a filesystem root', (t) => {
    const sandbox = temporaryRoot(t);
    const systemRoot = path.parse(sandbox).root;
    const target = path.join(sandbox, 'inside.txt');
    const relative = path.relative(systemRoot, target);
    fs.writeFileSync(target, 'inside');
    const files = createRootedFilesystem(systemRoot);

    assert.strictEqual(files.readFile(relative, 'utf8'), 'inside');
  });

  test('rejects lexical escapes and the root itself', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);

    assertPathEscape(() => files.readFile('../outside'));
    assertPathEscape(() => files.readFile('.'));
    assertPathEscape(() => files.readFile(path.join(root, 'inside')));
  });

  test('preserves ENOENT for an ordinary missing descendant', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);

    assert.throws(
      () => files.readFile('missing.html'),
      (error) => error.code === 'ENOENT',
    );
  });

  test('accepts a symlink as the configured root identity', (t) => {
    const sandbox = temporaryRoot(t);
    const actual = path.join(sandbox, 'actual');
    const alias = path.join(sandbox, 'alias');
    fs.mkdirSync(actual);
    fs.writeFileSync(path.join(actual, 'index.html'), 'inside');
    if (!makeSymlinkOrSkip(t, actual, alias, 'dir')) return;
    const files = createRootedFilesystem(alias);

    assert.strictEqual(files.readFile('index.html', 'utf8'), 'inside');
    files.writeFileAtomic('atom.xml', 'feed', 'utf8');
    assert.strictEqual(
      fs.readFileSync(path.join(actual, 'atom.xml'), 'utf8'),
      'feed',
    );
  });

  test('root aliases follow symlink targets before parent components', (t) => {
    if (process.platform === 'win32') return t.skip('POSIX symlink targets');
    const sandbox = temporaryRoot(t);
    fs.mkdirSync(path.join(sandbox, 'real/deep'), {recursive: true});
    for (const [directory, text] of [
      ['real/data', 'actual'],
      ['data', 'other'],
    ]) {
      fs.mkdirSync(path.join(sandbox, directory));
      fs.writeFileSync(path.join(sandbox, directory, 'index.html'), text);
    }
    if (!makeSymlinkOrSkip(t, 'real/deep', path.join(sandbox, 'pivot'), 'dir'))
      return;
    if (
      !makeSymlinkOrSkip(
        t,
        'pivot/../data',
        path.join(sandbox, 'public'),
        'dir',
      )
    )
      return;
    const files = createRootedFilesystem(path.join(sandbox, 'public'));
    assert.equal(files.root, path.join(sandbox, 'real/data'));
    assert.equal(files.readFile('index.html', 'utf8'), 'actual');
    files.writeFileAtomic('index.html', 'updated', 'utf8');
    assert.equal(
      fs.readFileSync(path.join(sandbox, 'public/index.html'), 'utf8'),
      'updated',
    );
    assert.equal(
      fs.readFileSync(path.join(sandbox, 'data/index.html'), 'utf8'),
      'other',
    );
  });

  test('configured root components follow symlinks before taking parents', (t) => {
    if (process.platform === 'win32') return t.skip('POSIX path traversal');
    const sandbox = temporaryRoot(t);
    fs.mkdirSync(path.join(sandbox, 'real/deep'), {recursive: true});
    for (const [directory, text] of [
      ['real/data', 'actual'],
      ['data', 'other'],
    ]) {
      fs.mkdirSync(path.join(sandbox, directory));
      fs.writeFileSync(path.join(sandbox, directory, 'index.html'), text);
    }
    if (!makeSymlinkOrSkip(t, 'real/deep', path.join(sandbox, 'pivot'), 'dir'))
      return;
    const files = createRootedFilesystem(sandbox + '/pivot/../data');
    assert.equal(files.root, path.join(sandbox, 'real/data'));
    assert.equal(files.readFile('index.html', 'utf8'), 'actual');
    files.writeFileAtomic('index.html', 'updated');
    assert.equal(
      fs.readFileSync(path.join(sandbox, 'real/data/index.html'), 'utf8'),
      'updated',
    );
    assert.equal(
      fs.readFileSync(path.join(sandbox, 'data/index.html'), 'utf8'),
      'other',
    );
  });

  test('rejects replacement of the configured root identity', (t) => {
    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    const parked = path.join(sandbox, 'parked');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'index.html'), 'trusted');
    const files = createRootedFilesystem(root);

    fs.renameSync(root, parked);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'index.html'), 'replacement');

    assertPathEscape(() => files.readFile('index.html', 'utf8'));
    assertPathEscape(() => files.ensureDirectory('nested'));
    assertPathEscape(() => files.writeFileAtomic('atom.xml', 'bad'));
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'index.html'), 'utf8'),
      'replacement',
    );
    assert.ok(!fs.existsSync(path.join(root, 'atom.xml')));
  });

  test('rejects a leaf symlink', (t) => {
    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    const outside = path.join(sandbox, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret'), 'secret');

    if (
      !makeSymlinkOrSkip(
        t,
        path.join(outside, 'secret'),
        path.join(root, 'leaf'),
        'file',
      )
    ) {
      return;
    }

    const files = createRootedFilesystem(root);
    assertPathEscape(() => files.readFile('leaf'));
  });

  test('rejects an ancestor symlink', (t) => {
    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    const outside = path.join(sandbox, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret'), 'secret');
    if (!makeSymlinkOrSkip(t, outside, path.join(root, 'ancestor'), 'dir')) {
      return;
    }

    const files = createRootedFilesystem(root);
    assertPathEscape(() => files.readFile('ancestor/secret'));
  });

  test('rejects a socket leaf before a read or write can block', async (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows named pipes are not filesystem socket entries');
      return;
    }

    const root = temporaryRoot(t);
    const socketPath = path.join(root, 'special');
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });

    try {
      const files = createRootedFilesystem(root);
      assertNotRegular(() => files.readFile('special'));
      assertNotRegular(() => files.writeFileAtomic('special', 'content'));
    } finally {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  test('a regular leaf swapped to a FIFO cannot block before fstat', (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows named pipes are not filesystem FIFO entries');
      return;
    }

    const root = temporaryRoot(t);
    const probe = path.join(root, 'mkfifo-probe');
    const mkfifo = spawnSync('mkfifo', [probe], {encoding: 'utf8'});
    if (mkfifo.error && mkfifo.error.code === 'ENOENT') {
      t.skip('mkfifo is unavailable on this runner');
      return;
    }
    assert.strictEqual(mkfifo.status, 0, mkfifo.stderr);
    fs.unlinkSync(probe);

    const fixture = path.join(__dirname, 'fixtures', 'fifo-race.js');
    const result = spawnSync(process.execPath, [fixture, root], {
      encoding: 'utf8',
      timeout: 2000,
    });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 0, result.stderr);
  });

  test('a leaf swapped to a symlink at open time is not followed', (t) => {
    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    fs.mkdirSync(root);
    const target = path.join(root, 'page.html');
    const outside = path.join(sandbox, 'outside.html');
    const probe = path.join(root, 'probe');
    fs.writeFileSync(target, 'inside');
    fs.writeFileSync(outside, 'outside');
    if (!makeSymlinkOrSkip(t, outside, probe, 'file')) return;
    fs.unlinkSync(probe);

    const originalOpenSync = fs.openSync;
    let swapped = false;
    fs.openSync = function (filename) {
      if (!swapped && path.basename(filename) === path.basename(target)) {
        swapped = true;
        fs.unlinkSync(target);
        fs.symlinkSync(outside, target, 'file');
      }
      return Reflect.apply(originalOpenSync, this, arguments);
    };

    try {
      const files = createRootedFilesystem(root);
      assertPathEscape(() => files.readFile('page.html', 'utf8'));
      assert.ok(swapped);
    } finally {
      fs.openSync = originalOpenSync;
    }
  });

  test('an ancestor swapped at open time fails descriptor containment', (t) => {
    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    const section = path.join(root, 'section');
    const parked = path.join(root, 'parked');
    const outside = path.join(sandbox, 'outside');
    fs.mkdirSync(section, {recursive: true});
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(section, 'page.html'), 'inside');
    fs.writeFileSync(path.join(outside, 'page.html'), 'outside');

    const probe = path.join(root, 'probe');
    if (!makeSymlinkOrSkip(t, outside, probe, 'dir')) return;
    fs.unlinkSync(probe);

    const target = path.join(section, 'page.html');
    const originalOpenSync = fs.openSync;
    let swapped = false;
    fs.openSync = function (filename) {
      if (!swapped && path.basename(filename) === path.basename(target)) {
        swapped = true;
        fs.renameSync(section, parked);
        fs.symlinkSync(
          outside,
          section,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      }
      return Reflect.apply(originalOpenSync, this, arguments);
    };

    try {
      const files = createRootedFilesystem(root);
      assertPathEscape(() => files.readFile('section/page.html', 'utf8'));
      assert.ok(swapped);
    } finally {
      fs.openSync = originalOpenSync;
    }
  });
});

describe('rooted atomic publication', () => {
  test('publishes beneath a configured filesystem root', (t) => {
    const sandbox = temporaryRoot(t);
    const systemRoot = path.parse(sandbox).root;
    const target = path.join(sandbox, 'rooted-output.html');
    const relative = path.relative(systemRoot, target);
    const files = createRootedFilesystem(systemRoot);

    files.writeFileAtomic(relative, 'inside', 'utf8');

    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'inside');
  });

  test('creates descendant directories without following links', (t) => {
    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    const outside = path.join(sandbox, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    const files = createRootedFilesystem(root);

    files.ensureDirectory('articles/2026');
    assert.ok(fs.statSync(path.join(root, 'articles', '2026')).isDirectory());

    if (!makeSymlinkOrSkip(t, outside, path.join(root, 'redirect'), 'dir')) {
      return;
    }
    assertPathEscape(() => files.ensureDirectory('redirect/nested'));
    assert.ok(!fs.existsSync(path.join(outside, 'nested')));
  });

  test('reports an existing file where a parent directory is required', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'blocked'), 'file');
    const files = createRootedFilesystem(root);

    assertNotDirectory(() => files.ensureDirectory('blocked/nested'));
  });

  test('atomically replaces a regular destination', (t) => {
    const root = temporaryRoot(t);
    const target = path.join(root, 'atom.xml');
    fs.writeFileSync(target, 'old');
    const files = createRootedFilesystem(root);

    files.writeFileAtomic('atom.xml', 'new', 'utf8');

    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'new');
    assert.deepStrictEqual(fs.readdirSync(root), ['atom.xml']);
  });

  test('an exclusive-open collision preserves the unrelated temporary sibling', (t) => {
    const root = temporaryRoot(t);
    fs.mkdirSync(path.join(root, 'nested'));
    const files = createRootedFilesystem(root);
    const uuid = '00000000-0000-4000-8000-000000000001';
    const sibling = path.join(
      root,
      'nested',
      `.pugneum.${process.pid}.${uuid}.temporary`,
    );
    fs.writeFileSync(sibling, 'unrelated');
    fs.writeFileSync(path.join(root, 'nested/existing'), 'old');
    t.mock.method(crypto, 'randomUUID', () => uuid);
    for (const name of ['fresh', 'existing']) {
      assert.throws(() => files.writeFileAtomic('nested/' + name, 'new'), {
        code: 'EEXIST',
      });
      assert.equal(fs.readFileSync(sibling, 'utf8'), 'unrelated');
      assert.equal(
        fs.readFileSync(path.join(root, 'nested/existing'), 'utf8'),
        'old',
      );
      assert.equal(fs.existsSync(path.join(root, 'nested/fresh')), false);
    }
    t.mock.restoreAll();
    files.writeFileAtomic('nested/existing', 'new');
    assert.equal(
      fs.readFileSync(path.join(root, 'nested/existing'), 'utf8'),
      'new',
    );
    assert.equal(fs.readFileSync(sibling, 'utf8'), 'unrelated');
    assert.equal(fs.readdirSync(path.join(root, 'nested')).length, 2);
  });

  test('a failed atomic cleanup preserves the publication error and releases all handles', (t) => {
    const root = temporaryRoot(t);
    fs.mkdirSync(path.join(root, 'nested'));
    const target = path.join(root, 'nested', 'page');
    fs.writeFileSync(target, 'old');
    const files = createRootedFilesystem(root);
    const publication = Object.assign(new Error('rename denied'), {
      code: 'EACCES',
    });
    const cleanup = Object.assign(new Error('unlink denied'), {code: 'EACCES'});
    const opened = new Set();
    const open = fs.openSync;
    const close = fs.closeSync;
    t.mock.method(fs, 'openSync', (...args) => {
      const fd = open(...args);
      opened.add(fd);
      return fd;
    });
    t.mock.method(fs, 'closeSync', (fd) => {
      close(fd);
      opened.delete(fd);
    });
    t.mock.method(fs, 'renameSync', () => {
      throw publication;
    });
    t.mock.method(fs, 'unlinkSync', () => {
      throw cleanup;
    });
    try {
      assert.throws(
        () => files.writeFileAtomic('nested/page', 'new'),
        (error) => error === publication && error.cleanupError === cleanup,
      );
      assert.equal(opened.size, 0);
    } finally {
      for (const fd of opened) close(fd);
      t.mock.restoreAll();
    }
    assert.equal(fs.readFileSync(target, 'utf8'), 'old');
  });

  test('syncs each published file and its containing directory', (t) => {
    if (process.platform === 'win32') {
      t.skip('Node does not expose writable Windows directory handles');
      return;
    }

    const root = temporaryRoot(t);
    fs.mkdirSync(path.join(root, 'nested'));
    const files = createRootedFilesystem(root);
    const originalFsyncSync = fs.fsyncSync;
    const stages = [];
    fs.fsyncSync = function (fd) {
      const stat = fs.fstatSync(fd);
      stages.push(stat.isDirectory() ? 'directory' : 'file');
    };

    try {
      files.writeFileAtomic('atom.xml', 'root feed', 'utf8');
      assert.deepStrictEqual(stages, ['file', 'directory']);

      stages.length = 0;
      files.writeFileAtomic('nested/rss.xml', 'nested feed', 'utf8');
      assert.deepStrictEqual(stages, ['file', 'directory']);
    } finally {
      fs.fsyncSync = originalFsyncSync;
    }
  });

  test('replacing a hard-linked destination does not truncate its other name', (t) => {
    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    const outside = path.join(sandbox, 'outside');
    fs.mkdirSync(root);
    fs.writeFileSync(outside, 'outside sentinel');
    fs.linkSync(outside, path.join(root, 'rss.xml'));
    const files = createRootedFilesystem(root);

    files.writeFileAtomic('rss.xml', 'new feed', 'utf8');

    assert.strictEqual(
      fs.readFileSync(path.join(root, 'rss.xml'), 'utf8'),
      'new feed',
    );
    assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'outside sentinel');
  });

  test('a failed write preserves the old file and removes its temporary file', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'atom.xml'), 'old');
    const files = createRootedFilesystem(root);

    assert.throws(() => files.writeFileAtomic('atom.xml', Symbol('invalid')));

    assert.strictEqual(
      fs.readFileSync(path.join(root, 'atom.xml'), 'utf8'),
      'old',
    );
    assert.deepStrictEqual(fs.readdirSync(root), ['atom.xml']);
  });

  test('rejects a symlinked leaf destination', (t) => {
    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    const outside = path.join(sandbox, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'sentinel'), 'outside sentinel');

    if (
      !makeSymlinkOrSkip(
        t,
        path.join(outside, 'sentinel'),
        path.join(root, 'atom.xml'),
        'file',
      )
    ) {
      return;
    }

    const files = createRootedFilesystem(root);
    assertPathEscape(() => files.writeFileAtomic('atom.xml', 'bad'));
    assert.strictEqual(
      fs.readFileSync(path.join(outside, 'sentinel'), 'utf8'),
      'outside sentinel',
    );
  });

  test('rejects a symlinked ancestor destination', (t) => {
    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    const outside = path.join(sandbox, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    if (!makeSymlinkOrSkip(t, outside, path.join(root, 'redirect'), 'dir')) {
      return;
    }

    const files = createRootedFilesystem(root);
    assertPathEscape(() => files.writeFileAtomic('redirect/rss.xml', 'bad'));
    assert.ok(!fs.existsSync(path.join(outside, 'rss.xml')));
  });

  test('a parent swapped while it is opened cannot redirect publication', (t) => {
    if (process.platform === 'win32') {
      t.skip('Node cannot open a Windows directory handle through node:fs');
      return;
    }

    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    const feeds = path.join(root, 'feeds');
    const parked = path.join(root, 'parked');
    const outside = path.join(sandbox, 'outside');
    fs.mkdirSync(feeds, {recursive: true});
    fs.mkdirSync(outside);

    const probe = path.join(root, 'probe');
    if (!makeSymlinkOrSkip(t, outside, probe, 'dir')) return;
    fs.unlinkSync(probe);

    const originalOpenSync = fs.openSync;
    let swapped = false;
    fs.openSync = function (filename) {
      if (!swapped && path.basename(filename) === path.basename(feeds)) {
        swapped = true;
        fs.renameSync(feeds, parked);
        fs.symlinkSync(outside, feeds, 'dir');
      }
      return Reflect.apply(originalOpenSync, this, arguments);
    };

    try {
      const files = createRootedFilesystem(root);
      assertPathEscape(() => files.writeFileAtomic('feeds/atom.xml', 'bad'));
      assert.ok(swapped);
      assert.ok(!fs.existsSync(path.join(outside, 'atom.xml')));
    } finally {
      fs.openSync = originalOpenSync;
    }
  });

  test('a parent swapped after temporary-file creation cannot redirect rename', (t) => {
    if (process.platform === 'win32') {
      t.skip('Node cannot open a Windows directory handle through node:fs');
      return;
    }

    const sandbox = temporaryRoot(t);
    const root = path.join(sandbox, 'root');
    const feeds = path.join(root, 'feeds');
    const parked = path.join(root, 'parked');
    const outside = path.join(sandbox, 'outside');
    fs.mkdirSync(feeds, {recursive: true});
    fs.mkdirSync(outside);

    const probe = path.join(root, 'probe');
    if (!makeSymlinkOrSkip(t, outside, probe, 'dir')) return;
    fs.unlinkSync(probe);

    const originalOpenSync = fs.openSync;
    let swapped = false;
    fs.openSync = function (filename) {
      const fd = Reflect.apply(originalOpenSync, this, arguments);
      const basename = path.basename(filename);
      if (
        !swapped &&
        basename.startsWith('.pugneum.') &&
        basename.endsWith('.temporary')
      ) {
        swapped = true;
        fs.renameSync(feeds, parked);
        fs.symlinkSync(outside, feeds, 'dir');
      }
      return fd;
    };

    try {
      const files = createRootedFilesystem(root);
      files.writeFileAtomic('feeds/atom.xml', 'inside feed', 'utf8');
      assert.ok(swapped);
      assert.ok(!fs.existsSync(path.join(outside, 'atom.xml')));
      assert.strictEqual(
        fs.readFileSync(path.join(parked, 'atom.xml'), 'utf8'),
        'inside feed',
      );
    } finally {
      fs.openSync = originalOpenSync;
    }
  });
});

describe('rooted transactional publication', () => {
  test('writable preflight preserves bytes and creates no destination or artifact', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'existing'), 'authored');
    const files = createRootedFilesystem(root);
    const names = fs.readdirSync(root);
    for (const name of ['existing', 'absent']) {
      files.assertWritableFile(name);
      assert.deepStrictEqual(fs.readdirSync(root), names);
      assert.strictEqual(files.readFile('existing', 'utf8'), 'authored');
    }
  });

  test('supports filesystem-valid long names through every publication API', async (t) => {
    for (const name of [
      'a'.repeat(240) + '.html',
      '日本語'.repeat(27) + '.html',
    ]) {
      await t.test(name, (t) => {
        const root = temporaryRoot(t);
        try {
          fs.writeFileSync(path.join(root, name), 'old');
        } catch (error) {
          if (error.code === 'ENAMETOOLONG')
            return t.skip('fixture name exceeds this filesystem limit');
          throw error;
        }
        const files = createRootedFilesystem(root);
        assert.strictEqual(files.readFile(name, 'utf8'), 'old');
        files.assertWritableFile(name);
        files.writeFileAtomic(name, 'atomic');
        assert.strictEqual(files.readFile(name, 'utf8'), 'atomic');
        files.writeFilesTransaction([{path: name, data: 'transaction'}]);
        assert.strictEqual(files.readFile(name, 'utf8'), 'transaction');
        files.writeFilesTransaction([{path: name, remove: true}]);
        assert.deepStrictEqual(fs.readdirSync(root), []);
        files.writeFileAtomic(name, 'fresh');
        assert.strictEqual(files.readFile(name, 'utf8'), 'fresh');
        assert.deepStrictEqual(fs.readdirSync(root), [name]);
      });
    }
  });

  test('absent removal ancestors are checked no-ops beside real writes', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    files.writeFilesTransaction([{path: 'missing/old/file', remove: true}]);
    assert.deepStrictEqual(fs.readdirSync(root), []);
    files.writeFilesTransaction([
      {path: 'fresh.html', data: 'fresh'},
      {path: 'missing/old/file', remove: true},
    ]);
    assert.deepStrictEqual(fs.readdirSync(root), ['fresh.html']);
    assert.strictEqual(files.readFile('fresh.html', 'utf8'), 'fresh');
    assertNotDirectory(() =>
      files.writeFilesTransaction([{path: 'fresh.html/absent', remove: true}]),
    );
  });

  test('absent removals still reject existing symlink ancestors', (t) => {
    const root = temporaryRoot(t);
    fs.mkdirSync(path.join(root, 'real'));
    if (
      !makeSymlinkOrSkip(
        t,
        path.join(root, 'real'),
        path.join(root, 'alias'),
        'dir',
      )
    )
      return;
    const files = createRootedFilesystem(root);
    assertPathEscape(() =>
      files.writeFilesTransaction([{path: 'alias/missing/file', remove: true}]),
    );
  });

  test('rejects sparse requests before opening transaction handles', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const records = [{path: 'fresh.html', data: 'fresh'}];
    records.length = 2;
    const originalOpen = fs.openSync;
    let opened = 0;
    t.mock.method(fs, 'openSync', function () {
      opened++;
      return Reflect.apply(originalOpen, this, arguments);
    });
    assert.throws(() => files.writeFilesTransaction(records), {
      name: 'TypeError',
      message: 'files[1] must be an object',
    });
    assert.strictEqual(opened, 0);
    assert.deepStrictEqual(fs.readdirSync(root), []);
  });

  test('rejects normalized duplicate destinations before publication', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);

    assert.throws(
      () =>
        files.writeFilesTransaction([
          {path: 'feeds/../feed.xml', data: 'atom'},
          {path: 'feed.xml', data: 'rss'},
        ]),
      /duplicate destination/,
    );

    assert.deepStrictEqual(fs.readdirSync(root), []);
  });

  test('transaction preflight compares prospective aliases on their destination volume', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const stat = fs.statSync;
    // Simulate a case-insensitive volume only inside the private filename probe.
    t.mock.method(fs, 'statSync', (name, ...args) => {
      if (
        typeof name === 'string' &&
        name.includes('.names.pugneum-stage-') &&
        path.basename(name) === 'FEED'
      )
        name = path.join(path.dirname(name), 'feed');
      return stat(name, ...args);
    });
    let consumed = false;
    const chunks = {
      *[Symbol.iterator]() {
        consumed = true;
        yield 'data';
      },
    };
    assert.throws(
      () =>
        files.writeFilesTransaction([
          {path: 'FEED', chunks},
          {path: 'feed', chunks},
        ]),
      /duplicate destination/,
    );
    assert.equal(consumed, false);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  test('transaction compares native parent aliases before consuming chunks in either order', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    fs.mkdirSync(path.join(root, 'AlternateFolder'));
    // Model an existing Windows short name for the same physical parent.
    const physical = (name) =>
      typeof name !== 'string'
        ? name
        : name
            .split(path.sep)
            .map((part) => (part === 'ALTERN~1' ? 'AlternateFolder' : part))
            .join(path.sep);
    for (const [owner, key] of [
      [fs, 'statSync'],
      [fs, 'lstatSync'],
      [fs, 'openSync'],
      [fs.realpathSync, 'native'],
    ]) {
      const original = owner[key];
      t.mock.method(owner, key, (name, ...args) =>
        original(physical(name), ...args),
      );
    }
    let consumed = false;
    const write = {
      path: 'AlternateFolder/news.xml',
      chunks: {
        *[Symbol.iterator]() {
          consumed = true;
          yield 'news';
        },
      },
    };
    const remove = {path: 'ALTERN~1/news.xml', remove: true};
    for (const ops of [
      [write, remove],
      [remove, write],
    ]) {
      assert.throws(
        () => files.writeFilesTransaction(ops),
        /duplicate destination/,
      );
      assert.equal(consumed, false);
      assert.deepEqual(fs.readdirSync(path.join(root, 'AlternateFolder')), []);
    }
  });

  test('native Unicode equivalence and absent removals participate in transaction preflight', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const stat = fs.statSync;
    // Only the private spelling probe equates sharp s and capital sharp s.
    // JavaScript NFD-uppercase leaves them in different string buckets.
    t.mock.method(fs, 'statSync', (name, ...args) => {
      if (typeof name === 'string' && name.includes('.names.pugneum-stage-'))
        name = name.replace('straẞe', 'straße');
      return stat(name, ...args);
    });
    let consumed = false;
    const chunks = {
      *[Symbol.iterator]() {
        consumed = true;
        yield 'data';
      },
    };
    for (const pair of [
      [
        {path: 'straẞe', chunks},
        {path: 'straße', chunks},
      ],
      [
        {path: 'missing/straẞe', remove: true},
        {path: 'missing/straße', remove: true},
      ],
    ]) {
      assert.throws(
        () => files.writeFilesTransaction(pair),
        /duplicate destination/,
      );
      assert.equal(consumed, false);
      assert.deepEqual(fs.readdirSync(root), []);
    }
    files.writeFilesTransaction([
      {path: 'missing/one', remove: true},
      {path: 'missing/two', remove: true},
    ]);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  test('provably distinct absent removals do not need a writable ancestor', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const probe = t.mock.method(fs, 'mkdtempSync', () => {
      throw Object.assign(new Error('read-only ancestor'), {code: 'EACCES'});
    });
    const mkdir = t.mock.method(fs, 'mkdirSync', () => {
      throw Object.assign(new Error('read-only ancestor'), {code: 'EACCES'});
    });
    for (const paths of [
      ['.gone-a', '.gone-b'],
      ['First edition.txt', 'Second edition.txt'],
      ['left+part.txt', 'right+part.xml'],
      ['photo(1).webp', 'file(2).pdf'],
      ['résumé.txt', 'archive.zip'],
      ['missing/file', 'other/file'],
      ['missing/café', 'other/cafe\u0301'],
      ['LongFolderName/one', 'LONGFO~1/two'],
    ]) {
      files.writeFilesTransaction(paths.map((path) => ({path, remove: true})));
    }
    assert.equal(probe.mock.callCount(), 0);
    assert.equal(mkdir.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  test('Linux removal preflight checks ambiguous names before consuming chunks', (t) => {
    if (process.platform !== 'linux') return;
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const cases = [
      ['old/post.html', 'old/Post.html'],
      ['old/café', 'old/cafe\u0301'],
      // On casefolded ext4 the iota in U+1FB3 receives the following acute.
      ['old/\u1fb3\u0301.txt', 'old/\u03b1\u03af.txt'],
    ];
    const cause = Object.assign(new Error('volume check'), {code: 'EACCES'});
    const probe = t.mock.method(fs, 'mkdtempSync', () => {
      throw cause;
    });
    for (const names of cases)
      for (const pair of [names, names.slice().reverse()]) {
        let consumed = false;
        function* chunks() {
          consumed = true;
          yield 'new';
        }
        const removals = pair.map((path) => ({path, remove: true}));
        assert.throws(
          () =>
            files.writeFilesTransaction([
              ...removals,
              {path: 'feed.xml', chunks: chunks()},
            ]),
          {code: 'PUGNEUM:FILESYSTEM_WRITE_FAILED', cause},
        );
        assert.equal(consumed, false);
      }
    assert.equal(probe.mock.callCount(), 2 * cases.length);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  test('distinct missing Linux paths remain no-ops under a read-only parent', (t) => {
    if (process.platform !== 'linux') return;
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const pairs = [
      ['résumé(1).webp', 'résumé(2).webp'],
      ['Álbum 1.txt', 'Álbum 2.txt'],
      ['small/猫.txt', 'small/犬.txt'],
      ['report(1).txt', 'report(1).txt.'],
      ['draft', 'draft '],
      ['FILE~1.TXT', 'FILE~2.ZIP'],
      ['draft~20260101.txt', 'draft~20260102.txt'],
    ];
    fs.chmodSync(root, 0o555);
    try {
      const probe = t.mock.method(fs, 'mkdtempSync');
      const mkdir = t.mock.method(fs, 'mkdirSync');
      for (const pair of pairs) {
        const removals = pair.map((path) => ({path, remove: true}));
        files.writeFilesTransaction(removals);
        files.writeFilesTransaction(removals.reverse());
      }
      assert.equal(probe.mock.callCount(), 0);
      assert.equal(mkdir.mock.callCount(), 0);
      assert.deepEqual(fs.readdirSync(root), []);
    } finally {
      fs.chmodSync(root, 0o700);
    }
  });

  test('occupied short names are checked in the actual parent before reading chunks', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    fs.writeFileSync(path.join(root, 'LONGFO~1'), 'occupied');
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (name, ...args) => {
      if (
        typeof name === 'string' &&
        path.basename(name) === 'LONGFO~2' &&
        fs.existsSync(path.join(path.dirname(name), 'LONGFO~1'))
      )
        name = path.join(path.dirname(name), 'LongFolderName');
      return stat(name, ...args);
    });
    let consumed = false;
    const write = {
      path: 'LongFolderName',
      chunks: {
        *[Symbol.iterator]() {
          consumed = true;
          yield 'feed';
        },
      },
    };
    const remove = {path: 'LONGFO~2', remove: true};
    for (const operations of [
      [write, remove],
      [remove, write],
    ]) {
      assert.throws(
        () => files.writeFilesTransaction(operations),
        /duplicate destination/,
      );
      assert.equal(consumed, false);
      assert.deepEqual(fs.readdirSync(root), ['LONGFO~1']);
    }
    assert.equal(
      fs.readFileSync(path.join(root, 'LONGFO~1'), 'utf8'),
      'occupied',
    );
  });

  test('rollback restores a removed short alias to the original file entry', (t) => {
    const root = temporaryRoot(t);
    const file = path.join(root, 'LongArticleName.html');
    fs.writeFileSync(file, 'previous');
    fs.mkdirSync(path.join(root, 'archive'));
    fs.linkSync(file, path.join(root, 'archive', 'copy'));
    require('./fixtures/stored-aliases')(
      t,
      new Map([['LONGAR~1.HTM', 'LongArticleName.html']]),
    );
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === 'second')
        throw Object.assign(new Error('publish second'), {code: 'EIO'});
      return rename(from, to);
    });
    assert.throws(
      () =>
        createRootedFilesystem(root).writeFilesTransaction([
          {path: 'LONGAR~1.HTM', remove: true},
          {path: 'second', data: 'new'},
        ]),
      {code: createRootedFilesystem.ERROR_CODES.WRITE_FAILED},
    );
    assert.deepEqual(fs.readdirSync(root).sort(), [
      'LongArticleName.html',
      'archive',
    ]);
    assert.equal(fs.readFileSync(file, 'utf8'), 'previous');
    assert.equal(
      fs.statSync(file).ino,
      fs.statSync(path.join(root, 'archive', 'copy')).ino,
    );
  });

  test('independent hard-link destinations can be replaced separately', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    fs.writeFileSync(first, 'shared');
    fs.linkSync(first, second);
    files.writeFilesTransaction([
      {path: 'first', data: 'one'},
      {path: 'second', data: 'two'},
    ]);
    assert.equal(fs.readFileSync(first, 'utf8'), 'one');
    assert.equal(fs.readFileSync(second, 'utf8'), 'two');
  });

  test('short-name preflight preserves an entry that wins exclusive creation', (t) => {
    const root = temporaryRoot(t);
    const long = path.join(root, 'LongFolderName');
    const short = path.join(root, 'LONGFO~1');
    const mkdir = fs.mkdirSync;
    t.mock.method(fs, 'mkdirSync', (name, options) => {
      if (name === long)
        fs.writeFileSync(long, 'Independent entry', {flag: 'wx'});
      return mkdir(name, options);
    });
    assert.throws(
      () => require('../path-identity').matchesEntry(long, [short]),
      {code: 'EEXIST'},
    );
    assert.equal(fs.readFileSync(long, 'utf8'), 'Independent entry');
  });

  test('an unverifiable newly created probe retains its path and primary error', (t) => {
    const root = temporaryRoot(t);
    const long = path.join(root, 'LongFolderName');
    const short = path.join(root, 'LONGFO~1');
    const primary = Object.assign(new Error('cannot confirm identity'), {
      code: 'EACCES',
    });
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (name, ...args) => {
      if (name === long && fs.existsSync(name)) throw primary;
      return lstat(name, ...args);
    });
    assert.throws(
      () =>
        require('../path-identity').matchesEntry(long, [short], {
          allowTempFallback: true,
        }),
      (error) => error === primary && error.artifactPath === long,
    );
    assert.deepEqual(fs.readdirSync(root), ['LongFolderName']);
  });

  test('short-name cleanup verifies identity and retains the primary failure', (t) => {
    const root = temporaryRoot(t);
    const long = path.join(root, 'LongFolderName');
    const short = path.join(root, 'LONGFO~1');
    const moved = path.join(root, 'saved');
    const primary = Object.assign(new Error('lookup failed'), {code: 'EIO'});
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (name, ...args) => {
      if (name === long && fs.existsSync(long)) {
        fs.renameSync(long, moved);
        fs.mkdirSync(long);
        throw primary;
      }
      return stat(name, ...args);
    });
    assert.throws(
      () => require('../path-identity').matchesEntry(long, [short]),
      (error) =>
        error === primary &&
        /directory changed/.test(error.cleanupError.message),
    );
    assert.deepEqual(fs.readdirSync(root).sort(), ['LongFolderName', 'saved']);
  });

  test('publishes a complete set and removes transaction artifacts', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'atom.xml'), 'old atom');
    const files = createRootedFilesystem(root);

    files.writeFilesTransaction([
      {path: 'atom.xml', data: 'new atom', options: 'utf8'},
      {path: 'rss.xml', data: 'new rss', options: 'utf8'},
    ]);

    assert.strictEqual(
      fs.readFileSync(path.join(root, 'atom.xml'), 'utf8'),
      'new atom',
    );
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'rss.xml'), 'utf8'),
      'new rss',
    );
    assert.deepStrictEqual(fs.readdirSync(root).sort(), [
      'atom.xml',
      'rss.xml',
    ]);
  });

  test('publishes writes and removals as one complete set', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'stale.html'), 'stale');
    fs.writeFileSync(path.join(root, 'asset.css'), 'asset');
    const files = createRootedFilesystem(root);

    files.writeFilesTransaction([
      {path: 'fresh.html', data: 'fresh'},
      {path: 'stale.html', remove: true},
      {path: 'already-absent.html', remove: true},
    ]);

    assert.deepStrictEqual(fs.readdirSync(root).sort(), [
      'asset.css',
      'fresh.html',
    ]);
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'asset.css'), 'utf8'),
      'asset',
    );
  });

  test('does not report a durable commit as failed when cleanup is retried', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'index.html'), 'old');
    const files = createRootedFilesystem(root);
    const originalUnlinkSync = fs.unlinkSync;
    let cleanupFailures = 0;
    fs.unlinkSync = function (filename) {
      if (
        cleanupFailures === 0 &&
        path.basename(filename).endsWith('.rollback')
      ) {
        cleanupFailures++;
        const error = new Error('injected cleanup failure');
        error.code = 'EIO';
        throw error;
      }
      return Reflect.apply(originalUnlinkSync, this, arguments);
    };
    t.after(() => {
      fs.unlinkSync = originalUnlinkSync;
    });

    files.writeFilesTransaction([{path: 'index.html', data: 'new'}]);

    assert.strictEqual(cleanupFailures, 1);
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'index.html'), 'utf8'),
      'new',
    );
    assert.deepStrictEqual(fs.readdirSync(root), ['index.html']);
  });

  test('rejects data on a removal before publication', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);

    assert.throws(
      () =>
        files.writeFilesTransaction([
          {path: 'stale.html', remove: true, data: 'ambiguous'},
        ]),
      /cannot provide data.*when remove is true/,
    );
    assert.deepStrictEqual(fs.readdirSync(root), []);
  });

  test('syncs both staged files before committing directory metadata', (t) => {
    if (process.platform === 'win32') {
      t.skip('Node does not expose writable Windows directory handles');
      return;
    }

    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const originalFsyncSync = fs.fsyncSync;
    const originalRenameSync = fs.renameSync;
    const originalUnlinkSync = fs.unlinkSync;
    const stages = [];
    fs.fsyncSync = function (fd) {
      const stat = fs.fstatSync(fd);
      stages.push(stat.isDirectory() ? 'directory' : 'file');
    };
    t.after(() => {
      fs.fsyncSync = originalFsyncSync;
    });
    t.mock.method(fs, 'renameSync', function (source, destination) {
      stages.push('publish:' + path.basename(destination));
      return Reflect.apply(originalRenameSync, this, arguments);
    });
    t.mock.method(fs, 'unlinkSync', function (filename) {
      if (filename.endsWith('.rollback')) stages.push('cleanup');
      return Reflect.apply(originalUnlinkSync, this, arguments);
    });

    for (const replacing of [false, true]) {
      stages.length = 0;
      files.writeFilesTransaction([
        {path: 'atom.xml', data: 'new atom'},
        {path: 'rss.xml', data: 'new rss'},
      ]);
      const commit = stages.indexOf('directory');
      assert.deepStrictEqual(stages.slice(0, commit), [
        'file',
        'file',
        'publish:atom.xml',
        'publish:rss.xml',
      ]);
      assert.ok(commit > 0, 'publication requires a directory sync');
      if (replacing) {
        assert.ok(stages.indexOf('cleanup') > commit);
        assert.ok(
          stages.lastIndexOf('directory') > stages.lastIndexOf('cleanup'),
        );
      } else {
        assert.strictEqual(stages.includes('cleanup'), false);
      }
    }
  });

  test('stages chunk iterables sequentially without whole-file data', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const events = [];

    function* chunks(name) {
      events.push(name + ':start');
      yield name + ' one';
      yield ' two';
      events.push(name + ':end');
    }

    files.writeFilesTransaction([
      {path: 'atom.xml', chunks: chunks('atom'), options: 'utf8'},
      {path: 'rss.xml', chunks: chunks('rss'), options: 'utf8'},
    ]);

    assert.deepStrictEqual(events, [
      'atom:start',
      'atom:end',
      'rss:start',
      'rss:end',
    ]);
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'atom.xml'), 'utf8'),
      'atom one two',
    );
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'rss.xml'), 'utf8'),
      'rss one two',
    );
  });

  test('a chunk producer failure leaves every final destination untouched', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'atom.xml'), 'old atom');
    fs.writeFileSync(path.join(root, 'rss.xml'), 'old rss');
    const files = createRootedFilesystem(root);

    function* failedRss() {
      yield 'partial rss';
      throw new Error('serializer failed');
    }

    assertWriteFailed(
      () =>
        files.writeFilesTransaction([
          {path: 'atom.xml', chunks: ['new atom']},
          {path: 'rss.xml', chunks: failedRss()},
        ]),
      'rss.xml',
    );

    assert.strictEqual(
      fs.readFileSync(path.join(root, 'atom.xml'), 'utf8'),
      'old atom',
    );
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'rss.xml'), 'utf8'),
      'old rss',
    );
    assert.deepStrictEqual(fs.readdirSync(root).sort(), [
      'atom.xml',
      'rss.xml',
    ]);
  });

  test('a staging failure preserves all prior destinations', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'atom.xml'), 'old atom');
    fs.writeFileSync(path.join(root, 'rss.xml'), 'old rss');
    const files = createRootedFilesystem(root);

    assertWriteFailed(
      () =>
        files.writeFilesTransaction([
          {path: 'atom.xml', data: 'new atom'},
          {path: 'rss.xml', data: Symbol('invalid')},
        ]),
      'rss.xml',
    );

    assert.strictEqual(
      fs.readFileSync(path.join(root, 'atom.xml'), 'utf8'),
      'old atom',
    );
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'rss.xml'), 'utf8'),
      'old rss',
    );
    assert.deepStrictEqual(fs.readdirSync(root).sort(), [
      'atom.xml',
      'rss.xml',
    ]);
  });

  test('a later commit failure removes every fresh destination', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const didFail = failPublicationRename(t, 'rss.xml');

    assertWriteFailed(
      () =>
        files.writeFilesTransaction([
          {path: 'atom.xml', data: 'new atom'},
          {path: 'rss.xml', data: 'new rss'},
        ]),
      'rss.xml',
    );

    assert.ok(didFail());
    assert.deepStrictEqual(fs.readdirSync(root), []);
  });

  test('a later commit failure restores every prior destination', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'atom.xml'), 'old atom');
    fs.writeFileSync(path.join(root, 'rss.xml'), 'old rss');
    const files = createRootedFilesystem(root);
    const didFail = failPublicationRename(t, 'rss.xml');

    assertWriteFailed(
      () =>
        files.writeFilesTransaction([
          {path: 'atom.xml', data: 'new atom'},
          {path: 'rss.xml', data: 'new rss'},
        ]),
      'rss.xml',
    );

    assert.ok(didFail());
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'atom.xml'), 'utf8'),
      'old atom',
    );
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'rss.xml'), 'utf8'),
      'old rss',
    );
    assert.deepStrictEqual(fs.readdirSync(root).sort(), [
      'atom.xml',
      'rss.xml',
    ]);
  });

  test('a later commit failure restores an earlier removal', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'stale.html'), 'stale');
    fs.writeFileSync(path.join(root, 'manifest.json'), 'old manifest');
    const files = createRootedFilesystem(root);
    const didFail = failPublicationRename(t, 'manifest.json');

    assertWriteFailed(
      () =>
        files.writeFilesTransaction([
          {path: 'stale.html', remove: true},
          {path: 'manifest.json', data: 'new manifest'},
        ]),
      'manifest.json',
    );

    assert.ok(didFail());
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'stale.html'), 'utf8'),
      'stale',
    );
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'),
      'old manifest',
    );
    assert.deepStrictEqual(fs.readdirSync(root).sort(), [
      'manifest.json',
      'stale.html',
    ]);
  });

  test('preflights every destination before creating a temporary file', (t) => {
    const root = temporaryRoot(t);
    fs.mkdirSync(path.join(root, 'rss.xml'));
    const files = createRootedFilesystem(root);

    assertNotRegular(() =>
      files.writeFilesTransaction([
        {path: 'atom.xml', data: 'new atom'},
        {path: 'rss.xml', data: 'new rss'},
      ]),
    );

    assert.deepStrictEqual(fs.readdirSync(root), ['rss.xml']);
  });
});
