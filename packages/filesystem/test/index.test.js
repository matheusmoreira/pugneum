const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {describe, test} = require('node:test');
const createTempDirectory = require('../../../test/helpers/create-temp-directory');

const createRootedFilesystem = require('../');
const {ERROR_CODES} = createRootedFilesystem;

function temporaryRoot(t) {
  const directory = createTempDirectory('pugneum-fs-');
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
    const inherited = Object.create({encoding: 'utf8'});
    let reads = 0;
    Object.defineProperty(inherited, 'maxBytes', {
      enumerable: true,
      get() {
        reads++;
        return bytes.length;
      },
    });
    assert.equal(files.readFile('text', inherited), bytes.toString());
    assert.equal(reads, 1);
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

  test('Windows compares path and handle identities separately on older libuv', (t) => {
    const root = temporaryRoot(t);
    fs.writeFileSync(path.join(root, 'page'), 'hello');
    const files = createRootedFilesystem(root);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const uv = Object.getOwnPropertyDescriptor(process.versions, 'uv');
    t.after(() => {
      Object.defineProperty(process, 'platform', platform);
      Object.defineProperty(process.versions, 'uv', uv);
    });
    Object.defineProperty(process, 'platform', {...platform, value: 'win32'});
    Object.defineProperty(process.versions, 'uv', {...uv, value: '1.49.2'});

    const open = t.mock.method(fs, 'openSync');
    const close = t.mock.method(fs, 'closeSync');
    const read = t.mock.method(fs, 'readSync');
    const wholeRead = t.mock.method(fs, 'readFileSync');
    const checked = new Set();
    function verifyHandles(count, readBytes = false) {
      const handles = open.mock.calls.map((call) => call.result);
      assert.equal(handles.length, count);
      assert.deepEqual([...checked], handles);
      assert.deepEqual(
        close.mock.calls.map((call) => call.arguments[0]),
        handles.toReversed(),
      );
      const readers = new Set(
        [...read.mock.calls, ...wholeRead.mock.calls].map(
          (call) => call.arguments[0],
        ),
      );
      assert.deepEqual([...readers], readBytes ? [handles[0]] : []);
      for (const method of [open, close, read, wholeRead])
        method.mock.resetCalls();
      checked.clear();
    }

    let changed;
    for (const name of ['lstatSync', 'statSync', 'fstatSync']) {
      const original = fs[name];
      t.mock.method(fs, name, (...args) => {
        const stat = original(...args);
        if (stat.isFile()) {
          stat.ino = changed === 'missing file ID' ? 0 : 101;
          if (name === 'fstatSync') {
            checked.add(args[0]);
            const second = args[0] !== open.mock.calls[0].result;
            stat.dev = changed === 'volume' && second ? 9 : 7;
            if (changed === 'file') stat.ino = 102;
            if (changed === 'second file' && second) stat.ino = 103;
          } else stat.dev = changed === 'path' && checked.size ? 8 : 0;
        }
        return stat;
      });
    }
    assert.equal(
      files.readFile('page', {encoding: 'utf8', maxBytes: 5}),
      'hello',
    );
    verifyHandles(2, true);
    assert.equal(files.readFile('page', 'utf8'), 'hello');
    verifyHandles(2, true);
    Object.defineProperty(process.versions, 'uv', {...uv, value: '1.50.0'});
    const stat = files.statFile('page');
    assert.equal(stat.size, 5);
    assert.equal(stat.dev, 7);
    verifyHandles(2);
    for (changed of [
      'file',
      'second file',
      'missing file ID',
      'volume',
      'path',
    ]) {
      assertPathEscape(() => files.readFile('page'));
      verifyHandles(changed === 'second file' || changed === 'volume' ? 2 : 1);
    }
    changed = undefined;
    Object.defineProperty(process.versions, 'uv', {...uv, value: '1.51.0'});
    assertPathEscape(() => files.readFile('page'));
    verifyHandles(1);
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
    const read = t.mock.method(fs, 'readSync');
    let grew = false;
    t.mock.method(fs, 'openSync', function (filename) {
      if (!grew && path.basename(filename) === 'growing.txt') {
        grew = true;
        fs.appendFileSync(target, '5');
      }
      return Reflect.apply(originalOpenSync, this, arguments);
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
    assert.strictEqual(grew, true);
    assert.strictEqual(read.mock.callCount(), 0);
    assert.strictEqual(
      files.readFile('growing.txt', {encoding: 'utf8', maxBytes: 5}),
      '12345',
    );
    assert.ok(read.mock.callCount() > 0);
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

  test('failed closes release the remaining handles and never retry a descriptor', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    fs.mkdirSync(path.join(root, 'nested'));
    fs.writeFileSync(path.join(root, 'nested/file'), 'old');
    const open = fs.openSync;
    const close = fs.closeSync;
    const handles = new Set();
    const failure = new Error('close failed');
    let failAfter;
    let retries = 0;
    t.mock.method(fs, 'openSync', (...args) => {
      const fd = open(...args);
      handles.add(fd);
      return fd;
    });
    t.mock.method(fs, 'closeSync', (fd) => {
      if (!handles.delete(fd)) {
        retries++;
        return;
      }
      close(fd);
      if (--failAfter === 0) throw failure;
    });
    try {
      const operations = [
        () => files.readFile('nested/file'),
        () => files.statFile('nested/file'),
        () => files.writeFileAtomic('nested/file', 'new'),
      ];
      if (process.platform !== 'win32')
        operations.push(() => files.assertWritableFile('nested/file'));
      for (const operation of operations) {
        failAfter = 1;
        assert.throws(operation, (err) => err === failure);
        assert.equal(handles.size, 0);
        assert.equal(retries, 0);
      }
    } finally {
      t.mock.restoreAll();
      for (const fd of handles) close(fd);
    }
    assert.deepEqual(fs.readdirSync(path.join(root, 'nested')), ['file']);
    assert.equal(
      fs.readFileSync(path.join(root, 'nested/file'), 'utf8'),
      'old',
    );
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
    const fd = fs.openSync(sandbox, 'r');
    try {
      if (
        !['/proc/self/fd/', '/dev/fd/'].some((prefix) => {
          try {
            return (
              fs.realpathSync.native(prefix + fd) ===
              fs.realpathSync.native(sandbox)
            );
          } catch {
            return false;
          }
        })
      )
        return t.skip('Directory descriptor paths unavailable');
    } finally {
      fs.closeSync(fd);
    }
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

describe('rooted output paths', () => {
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
        files.writeFileAtomic(name, 'fresh');
        assert.strictEqual(files.readFile(name, 'utf8'), 'fresh');
        assert.deepStrictEqual(fs.readdirSync(root), [name]);
      });
    }
  });

  test('independent hard-link destinations can be replaced separately', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    fs.writeFileSync(first, 'shared');
    fs.linkSync(first, second);
    files.writeFileAtomic('first', 'one');
    files.writeFileAtomic('second', 'two');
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

  test('a chunk failure discards only the incomplete file', (t) => {
    const root = temporaryRoot(t);
    const files = createRootedFilesystem(root);
    files.writeFileAtomic('feed', 'old');
    function* chunks() {
      yield 'first';
      throw new Error('broken stream');
    }
    assert.throws(
      () => files.writeFileAtomic('feed', chunks()),
      /broken stream/,
    );
    assert.equal(files.readFile('feed', 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(root), ['feed']);
  });
});

test('exclusive staging writes create a file once and refuse occupied paths', (t) => {
  const root = temporaryRoot(t);
  const files = createRootedFilesystem(root);
  files.ensureDirectory('dir');
  files.writeFileExclusive('dir/file', ['hello', Buffer.from(' world')]);
  assert.throws(() => files.writeFileExclusive('dir/file', 'changed'), {
    code: 'EEXIST',
  });
  assert.equal(files.readFile('dir/file', 'utf8'), 'hello world');
  assertPathEscape(() => files.writeFileExclusive('../outside', 'bad'));
});

test('exclusive staging writes refuse redirected parents and leaves', (t) => {
  const root = temporaryRoot(t);
  const other = temporaryRoot(t);
  const files = createRootedFilesystem(root);
  if (!makeSymlinkOrSkip(t, other, path.join(root, 'dir'), 'dir')) return;
  assertPathEscape(() => files.writeFileExclusive('dir/file', 'bad'));
  assert.deepEqual(fs.readdirSync(other), []);
  const leaf = path.join(other, 'target');
  fs.writeFileSync(leaf, 'keep');
  if (!makeSymlinkOrSkip(t, leaf, path.join(root, 'leaf'), 'file')) return;
  assert.throws(() => files.writeFileExclusive('leaf', 'bad'));
  assert.equal(fs.readFileSync(leaf, 'utf8'), 'keep');
});
