'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const createTempDirectory = require('../../../test/helpers/create-temp-directory');
const rooted = require('../');
const modelStoredAliases = require('./fixtures/stored-aliases');

function fixture(t, existing = true) {
  const root = createTempDirectory('pg-publish-dir-');
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const stage = path.join(root, 'stage');
  fs.mkdirSync(stage, {mode: 0o700});
  fs.writeFileSync(path.join(stage, 'new.html'), 'new site');
  if (existing) {
    fs.mkdirSync(path.join(root, 'site'));
    fs.writeFileSync(path.join(root, 'site/old.html'), 'old site');
    fs.mkdirSync(path.join(root, 'site/empty'));
  }
  return {root, stage, site: path.join(root, 'site'), files: rooted(root)};
}

function ioFailure(message) {
  return Object.assign(new Error(message), {code: 'EIO'});
}

test('a postpublication close error reports cleanup and leaves the new site live', (t) => {
  if (process.platform === 'win32')
    return t.skip('Directory handles unavailable');
  const p = fixture(t, false);
  const publish = p.files.prepareDirectoryReplacement('site');
  const close = fs.closeSync;
  const failure = ioFailure('close failed');
  t.mock.method(fs, 'closeSync', (fd) => {
    close(fd);
    if (fs.existsSync(p.site)) throw failure;
  });
  const result = publish('stage');
  t.mock.restoreAll();
  assert.equal(result.cleanupError.cause, failure);
  assert.match(result.cleanupError.message, /close directory handle/);
  assert.equal(
    fs.readFileSync(path.join(p.site, 'new.html'), 'utf8'),
    'new site',
  );
});

test('directory publication replaces the complete tree and preserves basic permissions', (t) => {
  const p = fixture(t);
  fs.chmodSync(p.site, 0o750);
  const oldMode = fs.statSync(p.site).mode & 0o777;
  const oldIdentity = fs.statSync(p.site).ino;
  const publish = p.files.prepareDirectoryReplacement('site');
  assert.equal(
    fs.readFileSync(path.join(p.site, 'old.html'), 'utf8'),
    'old site',
  );
  const result = publish('stage');
  assert.equal(result.cleanupError, undefined);
  assert.equal(result.directory, fs.realpathSync.native(p.site));
  assert.deepEqual(fs.readdirSync(p.root), ['site']);
  assert.deepEqual(fs.readdirSync(p.site), ['new.html']);
  assert.equal(
    fs.readFileSync(path.join(p.site, 'new.html'), 'utf8'),
    'new site',
  );
  assert.notEqual(fs.statSync(p.site).ino, oldIdentity);
  assert.equal(fs.statSync(p.site).mode & 0o777, oldMode);
  assert.throws(() => publish('stage'), /already been attempted/);
});

test('directory publication supports first and empty builds', (t) => {
  const p = fixture(t, false);
  p.files.prepareDirectoryReplacement('site')('stage');
  assert.equal(
    fs.readFileSync(path.join(p.site, 'new.html'), 'utf8'),
    'new site',
  );
  fs.mkdirSync(p.stage);
  p.files.prepareDirectoryReplacement('site')('stage');
  assert.deepEqual(fs.readdirSync(p.site), []);
  assert.deepEqual(fs.readdirSync(p.root), ['site']);
});

test('reporting a published path permits traversal through a non-listable ancestor', (t) => {
  if (process.platform === 'win32' || process.getuid() === 0)
    return t.skip('requires unprivileged POSIX directory permissions');
  const p = fixture(t, false);
  const parent = path.join(p.root, 'traverse', 'parent');
  fs.mkdirSync(path.join(parent, 'stage'), {recursive: true});
  fs.chmodSync(path.dirname(parent), 0o111);
  try {
    const publish = rooted(parent).prepareDirectoryReplacement('site');
    assert.equal(
      publish('stage').directory,
      fs.realpathSync.native(path.join(parent, 'site')),
    );
  } finally {
    fs.chmodSync(path.dirname(parent), 0o700);
  }
});

for (const fail of [false, true]) {
  test(`directory publication keeps the stored output and staging names through aliases (rollback: ${fail})`, (t) => {
    const p = fixture(t);
    const stage = path.join(p.root, 'LongStagingTree');
    const site = path.join(p.root, 'LongPublishedTree');
    fs.renameSync(p.stage, stage);
    fs.renameSync(p.site, site);
    modelStoredAliases(
      t,
      new Map([
        ['LONGST~1', 'LongStagingTree'],
        ['LONGPU~1', 'LongPublishedTree'],
      ]),
    );
    const publish = p.files.prepareDirectoryReplacement('LONGPU~1');
    if (fail) {
      const realpath = fs.realpathSync.native;
      let injected = false;
      t.mock.method(fs.realpathSync, 'native', (name, ...args) => {
        if (
          !injected &&
          ['LONGPU~1', 'LongPublishedTree'].includes(path.basename(name)) &&
          !fs.existsSync(stage)
        ) {
          injected = true;
          throw ioFailure('post-promotion');
        }
        return realpath(name, ...args);
      });
      assert.throws(() => publish('LONGST~1'), {
        code: rooted.ERROR_CODES.WRITE_FAILED,
      });
      assert.equal(injected, true);
      assert.deepEqual(fs.readdirSync(p.root).sort(), [
        'LongPublishedTree',
        'LongStagingTree',
      ]);
      assert.equal(
        fs.readFileSync(path.join(site, 'old.html'), 'utf8'),
        'old site',
      );
      assert.equal(
        fs.readFileSync(path.join(stage, 'new.html'), 'utf8'),
        'new site',
      );
    } else {
      assert.equal(publish('LONGST~1').directory, fs.realpathSync.native(site));
      assert.deepEqual(fs.readdirSync(p.root), ['LongPublishedTree']);
      assert.equal(
        fs.readFileSync(path.join(site, 'new.html'), 'utf8'),
        'new site',
      );
    }
  });
}

for (const phase of ['backup', 'promote', 'realpath', 'sync']) {
  test(`a ${phase} failure restores the previous directory and staged tree`, (t) => {
    if (phase === 'sync' && process.platform === 'win32') {
      t.skip('Node does not open directory handles on Windows');
      return;
    }
    const p = fixture(t);
    const oldIdentity = fs.statSync(p.site).ino;
    const stageMode = fs.statSync(p.stage).mode & 0o7777;
    const publish = p.files.prepareDirectoryReplacement('site');
    const rename = fs.renameSync;
    const sync = fs.fsyncSync;
    let failed = false;
    let promoted = false;
    t.mock.method(fs, 'renameSync', (source, destination) => {
      if (
        !failed &&
        ((phase === 'backup' && path.basename(source) === 'site') ||
          (phase === 'promote' && path.basename(source) === 'stage'))
      ) {
        failed = true;
        throw ioFailure(phase);
      }
      rename(source, destination);
      if (path.basename(source) === 'stage') promoted = true;
    });
    const realpath = fs.realpathSync.native;
    t.mock.method(fs.realpathSync, 'native', (name, ...args) => {
      if (
        phase === 'realpath' &&
        promoted &&
        !failed &&
        path.basename(name) === 'site'
      ) {
        failed = true;
        throw ioFailure(phase);
      }
      return realpath(name, ...args);
    });
    t.mock.method(fs, 'fsyncSync', (fd) => {
      if (phase === 'sync' && promoted && !failed) {
        failed = true;
        throw ioFailure(phase);
      }
      sync(fd);
    });
    assert.throws(() => publish('stage'), {
      code: rooted.ERROR_CODES.WRITE_FAILED,
    });
    assert.equal(failed, true);
    assert.equal(fs.statSync(p.stage).mode & 0o7777, stageMode);
    assert.equal(fs.statSync(p.site).ino, oldIdentity);
    assert.deepEqual(fs.readdirSync(p.site).sort(), ['empty', 'old.html']);
    assert.equal(
      fs.readFileSync(path.join(p.site, 'old.html'), 'utf8'),
      'old site',
    );
    assert.equal(
      fs.readFileSync(path.join(p.stage, 'new.html'), 'utf8'),
      'new site',
    );
    assert.deepEqual(fs.readdirSync(p.root).sort(), ['site', 'stage']);
  });
}

test('failed first publication leaves the output absent', (t) => {
  const p = fixture(t, false);
  const stageMode = fs.statSync(p.stage).mode & 0o7777;
  const publish = p.files.prepareDirectoryReplacement('site');
  t.mock.method(fs, 'renameSync', () => {
    throw ioFailure('promote');
  });
  assert.throws(() => publish('stage'), {
    code: rooted.ERROR_CODES.WRITE_FAILED,
  });
  assert.equal(fs.existsSync(p.site), false);
  assert.equal(fs.statSync(p.stage).mode & 0o7777, stageMode);
  assert.deepEqual(fs.readdirSync(p.root), ['stage']);
});

test('unrecoverable rollback retains and identifies the previous tree', (t) => {
  const p = fixture(t);
  const stageMode = fs.statSync(p.stage).mode & 0o7777;
  const publish = p.files.prepareDirectoryReplacement('site');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (path.basename(destination) === 'site')
      throw ioFailure('cannot publish or restore');
    return rename(source, destination);
  });
  assert.throws(
    () => publish('stage'),
    (error) => {
      assert.equal(error.code, rooted.ERROR_CODES.WRITE_FAILED);
      assert.match(error.message, /recovery was incomplete/);
      assert.match(error.message, /previous output retained at:/);
      assert.equal(
        fs.readFileSync(path.join(error.recoveryPath, 'old.html'), 'utf8'),
        'old site',
      );
      return true;
    },
  );
  assert.equal(fs.existsSync(p.site), false);
  assert.equal(fs.statSync(p.stage).mode & 0o7777, stageMode);
  assert.equal(
    fs.readFileSync(path.join(p.stage, 'new.html'), 'utf8'),
    'new site',
  );
});

test('permission restoration failures report incomplete recovery after restoring output', (t) => {
  const p = fixture(t);
  const publish = p.files.prepareDirectoryReplacement('site');
  const chmod = fs.chmodSync;
  let modes = 0;
  t.mock.method(fs, 'chmodSync', (filename, mode) => {
    if (++modes === 2) throw ioFailure('restore permissions');
    return chmod(filename, mode);
  });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (path.basename(source) === 'stage') throw ioFailure('promote');
    return rename(source, destination);
  });
  assert.throws(
    () => publish('stage'),
    (error) => {
      assert.match(error.message, /recovery was incomplete/);
      assert.equal(error.recoveryPath, p.site);
      assert.match(error.cause.errors[1].message, /restore permissions/);
      return true;
    },
  );
  assert.equal(
    fs.readFileSync(path.join(p.site, 'old.html'), 'utf8'),
    'old site',
  );
});

test('a rollback sync failure identifies the restored output rather than a removed backup', (t) => {
  if (process.platform === 'win32') {
    t.skip('Node does not open directory handles on Windows');
    return;
  }
  const p = fixture(t);
  const publish = p.files.prepareDirectoryReplacement('site');
  t.mock.method(fs, 'fsyncSync', () => {
    throw ioFailure('directory sync failed');
  });
  assert.throws(
    () => publish('stage'),
    (error) => {
      assert.equal(error.code, rooted.ERROR_CODES.WRITE_FAILED);
      assert.equal(error.recoveryPath, p.site);
      assert.equal(
        fs.readFileSync(path.join(error.recoveryPath, 'old.html'), 'utf8'),
        'old site',
      );
      return true;
    },
  );
  assert.deepEqual(fs.readdirSync(p.root).sort(), ['site', 'stage']);
});

for (const code of ['EACCES', 'EEXIST']) {
  test(`failed backup creation with ${code} does not claim a cleanup artifact`, (t) => {
    const p = fixture(t);
    const publish = p.files.prepareDirectoryReplacement('site');
    const mkdir = fs.mkdirSync;
    let attempted;
    t.mock.method(fs, 'mkdirSync', (name, options) => {
      if (!path.basename(name).endsWith('.directory-rollback'))
        return mkdir(name, options);
      attempted = path.join(p.root, path.basename(name));
      if (code === 'EEXIST') {
        mkdir(name, options);
        fs.writeFileSync(path.join(name, 'unrelated'), 'keep');
      }
      throw Object.assign(new Error('backup creation failed'), {code});
    });
    assert.throws(
      () => publish('stage'),
      (error) => {
        assert.equal(error.code, rooted.ERROR_CODES.WRITE_FAILED);
        assert.equal(error.cause.code, code);
        assert.equal(error.cleanupError, undefined);
        return true;
      },
    );
    assert.ok(attempted);
    if (code === 'EEXIST')
      assert.equal(
        fs.readFileSync(path.join(attempted, 'unrelated'), 'utf8'),
        'keep',
      );
    else assert.equal(fs.existsSync(attempted), false);
    assert.equal(
      fs.readFileSync(path.join(p.site, 'old.html'), 'utf8'),
      'old site',
    );
    assert.equal(
      fs.readFileSync(path.join(p.stage, 'new.html'), 'utf8'),
      'new site',
    );
  });
}

test('a promotion failure retains the cause and names a leftover rollback container', (t) => {
  const p = fixture(t);
  const publish = p.files.prepareDirectoryReplacement('site');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(from) === 'stage') throw ioFailure('promotion');
    return rename(from, to);
  });
  const rm = fs.rmSync;
  t.mock.method(fs, 'rmSync', (name, options) => {
    if (path.basename(name).endsWith('.directory-rollback'))
      throw ioFailure('backup cleanup');
    return rm(name, options);
  });
  assert.throws(
    () => publish('stage'),
    (error) => {
      assert.equal(error.code, rooted.ERROR_CODES.WRITE_FAILED);
      assert.equal(error.cause.message, 'promotion');
      const cleanup = error.cleanupError;
      assert.equal(cleanup.cause.message, 'backup cleanup');
      assert.ok(error.message.includes(cleanup.artifactPath));
      assert.equal(path.dirname(cleanup.artifactPath), p.root);
      assert.deepEqual(fs.readdirSync(cleanup.artifactPath), []);
      return true;
    },
  );
  assert.equal(
    fs.readFileSync(path.join(p.site, 'old.html'), 'utf8'),
    'old site',
  );
  assert.equal(
    fs.readFileSync(path.join(p.stage, 'new.html'), 'utf8'),
    'new site',
  );
});

test('backup cleanup failure reports committed output without claiming publication failed', (t) => {
  const p = fixture(t);
  const publish = p.files.prepareDirectoryReplacement('site');
  const rm = fs.rmSync;
  t.mock.method(fs, 'rmSync', (filename, options) => {
    if (path.basename(filename).endsWith('.directory-rollback'))
      throw ioFailure('cleanup');
    return rm(filename, options);
  });
  const result = publish('stage');
  assert.equal(result.cleanupError.code, rooted.ERROR_CODES.WRITE_FAILED);
  assert.equal(result.directory, fs.realpathSync.native(p.site));
  assert.deepEqual(fs.readdirSync(p.site), ['new.html']);
  const backup = fs
    .readdirSync(p.root)
    .find((name) => name.endsWith('.directory-rollback'));
  assert.equal(
    fs.readFileSync(path.join(p.root, backup, 'previous/old.html'), 'utf8'),
    'old site',
  );
});

test('destination replacement or creation during generation is rejected before mutation', (t) => {
  for (const existing of [false, true]) {
    const p = fixture(t, existing);
    const publish = p.files.prepareDirectoryReplacement('site');
    if (existing) fs.renameSync(p.site, path.join(p.root, 'original'));
    fs.mkdirSync(p.site);
    fs.writeFileSync(path.join(p.site, 'concurrent'), 'keep');
    assert.throws(() => publish('stage'), {
      code: rooted.ERROR_CODES.WRITE_FAILED,
    });
    assert.deepEqual(fs.readdirSync(p.site), ['concurrent']);
    assert.equal(
      fs.readFileSync(path.join(p.site, 'concurrent'), 'utf8'),
      'keep',
    );
    assert.equal(
      fs.readFileSync(path.join(p.stage, 'new.html'), 'utf8'),
      'new site',
    );
  }
});

test('Win32 sibling checks use the actual directory entries and parents', (t) => {
  const p = fixture(t);
  if (fs.existsSync(path.join(p.root, 'SITE')))
    return t.skip('requires case-sensitive directory entries');
  const upper = path.join(p.root, 'SITE');
  fs.mkdirSync(upper);
  fs.writeFileSync(path.join(upper, 'page'), 'new');
  for (const name of ['A', 'a']) {
    fs.mkdirSync(path.join(p.root, name, 'stage'), {recursive: true});
    fs.writeFileSync(path.join(p.root, name, 'stage/page'), name);
  }
  // Model Win32 lexical equality on a case-sensitive test volume.
  const relative = path.relative;
  t.mock.method(path, 'relative', (from, to) =>
    from !== to && from.toLowerCase() === to.toLowerCase()
      ? ''
      : relative(from, to),
  );
  p.files.prepareDirectoryReplacement('site')('SITE');
  assert.equal(fs.readFileSync(path.join(p.site, 'page'), 'utf8'), 'new');
  const publish = p.files.prepareDirectoryReplacement('a/site');
  assert.throws(() => publish('A/stage'), /distinct sibling directories/);
  for (const name of ['A', 'a'])
    assert.equal(
      fs.readFileSync(path.join(p.root, name, 'stage/page'), 'utf8'),
      name,
    );
  assert.equal(fs.existsSync(path.join(p.root, 'a/site')), false);
});

test('publication paths must be distinct siblings inside the checked root', (t) => {
  const p = fixture(t);
  assert.throws(() => p.files.prepareDirectoryReplacement('../outside'), {
    code: rooted.ERROR_CODES.PATH_ESCAPE,
  });
  assert.throws(() => p.files.prepareDirectoryReplacement('.'), {
    code: rooted.ERROR_CODES.PATH_ESCAPE,
  });
  const publish = p.files.prepareDirectoryReplacement('site');
  assert.throws(() => publish('site'), /distinct sibling directories/);
  assert.throws(() => publish('nested/stage'), /distinct sibling directories/);
  assert.throws(() => publish('../stage'), {
    code: rooted.ERROR_CODES.PATH_ESCAPE,
  });
  if (fs.existsSync(path.join(p.root, 'SITE')))
    assert.throws(
      () => publish('SITE'),
      (error) => /distinct/.test((error.cause || error).message),
    );
  assert.equal(
    fs.readFileSync(path.join(p.site, 'old.html'), 'utf8'),
    'old site',
  );
});

test('rooted publication rejects symlink staging and destination entries', (t) => {
  const p = fixture(t);
  try {
    fs.symlinkSync(
      p.stage,
      path.join(p.root, 'alias'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch (error) {
    if (['EACCES', 'EPERM', 'ENOTSUP'].includes(error.code))
      return t.skip('symlinks unavailable');
    throw error;
  }
  assert.throws(() => p.files.prepareDirectoryReplacement('alias'), {
    code: rooted.ERROR_CODES.PATH_ESCAPE,
  });
  assert.throws(() => p.files.prepareDirectoryReplacement('site')('alias'), {
    code: rooted.ERROR_CODES.WRITE_FAILED,
  });
  assert.equal(
    fs.readFileSync(path.join(p.site, 'old.html'), 'utf8'),
    'old site',
  );
  assert.equal(
    fs.readFileSync(path.join(p.stage, 'new.html'), 'utf8'),
    'new site',
  );
});
