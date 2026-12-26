'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {describe, test} = require('node:test');
const createTempDirectory = require('../../../test/helpers/create-temp-directory');
const statByHandle = require('../../../test/helpers/stat-by-handle');
const pg = require('../');

function project(t) {
  const cwd = createTempDirectory('pg-build-');
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  function write(name, content) {
    const filename = path.join(cwd, name);
    fs.mkdirSync(path.dirname(filename), {recursive: true});
    fs.writeFileSync(filename, content);
  }
  write('src/index.pg', 'p Hello');
  return {
    cwd,
    write,
    read: (name) => fs.readFileSync(path.join(cwd, name), 'utf8'),
    build: (config, options) =>
      pg.build(
        {inputDirectory: 'src', outputDirectory: 'site', ...config},
        {cwd, ...options},
      ),
  };
}

describe('directory build API', () => {
  test('feed extraction accepts a custom element ending with a hyphen', (t) => {
    const p = project(t);
    p.write(
      'src/index.pg',
      'article(data-published-at="2026-01-02")\n  a(href="post.html") Post',
    );
    p.write('src/post.pg', '"x-article-" Selected content');
    for (const check of [true, false]) {
      const result = p.build(
        {
          feeds: {
            url: 'https://example.test/',
            title: 'Example',
            author: 'Author',
            description: 'Description',
            selector: 'x-article-',
          },
        },
        {check},
      );
      assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    }
    for (const name of ['atom.xml', 'rss.xml'])
      assert.match(p.read('site/' + name), /Selected content/);
  });

  test('directory errors retain the failing path and pathless messages', (t) => {
    const p = project(t);
    p.write('site', 'existing file');
    const result = p.build();
    assert.equal(result.exitCode, 4);
    assert.equal(
      result.diagnostics[0].displayMessage,
      `Expected directory: '${path.join(p.cwd, 'site')}'`,
    );
    const {diagnostic} = require('../lib/diagnostics');
    assert.equal(
      diagnostic(
        Object.assign(new Error('specific failure'), {code: 'ENOTDIR'}),
      ).displayMessage,
      'specific failure',
    );
  });

  test('a missing watch target can only be created below a directory', (t) => {
    const p = project(t);
    p.write('site/old', 'Keep');
    p.write('notes', 'regular file');
    const target = path.join(p.cwd, 'notes', 'page');
    // Windows reports ENOENT for a child of a file. Exercise that result on
    // hosts where the same lookup fails with ENOTDIR.
    for (const [owner, method] of [
      [fs.realpathSync, 'native'],
      [fs, 'lstatSync'],
    ]) {
      const original = owner[method];
      t.mock.method(owner, method, (filename, ...args) => {
        if (filename === target)
          throw Object.assign(new Error('missing child'), {code: 'ENOENT'});
        return original(filename, ...args);
      });
    }
    for (const check of [true, false]) {
      const result = p.build({watchTargets: ['notes/page']}, {check});
      assert.equal(result.diagnostics[0]?.code, 'ENOTDIR');
      assert.equal(result.exitCode, 4);
      assert.equal(result.published, false);
      assert.equal(p.read('site/old'), 'Keep');
    }
    fs.unlinkSync(path.join(p.cwd, 'notes'));
    assert.equal(p.build({watchTargets: ['notes/page']}).published, true);
  });

  test('hard failures determine exit status before promoted warnings', (t) => {
    const p = project(t);
    p.write('src/index.pg', 'img(src=/missing.png)');
    const result = p.build({feeds: {}, warningsAsErrors: true});
    assert.equal(result.ok, false);
    assert.equal(result.published, false);
    assert.equal(result.exitCode, 7);
    assert.deepEqual(
      result.diagnostics.map((entry) => [entry.code, entry.severity]),
      [
        ['PUGNEUM:IMG_WITHOUT_ALT', 'error'],
        ['PUGNEUM:CLI_FEED_ERROR', 'error'],
      ],
    );
  });

  test('build and check JSON retain limit details, including nested feed causes', (t) => {
    const p = project(t);
    for (const check of [false, true]) {
      const result = JSON.parse(
        JSON.stringify(p.build({compilationLimits: {sourceBytes: 1}}, {check})),
      );
      assert.equal(result.schemaVersion, 2);
      assert.equal(result.ok, false);
      assert.equal(result.published, false);
      assert.equal(result.diagnostics[0].schemaVersion, 2);
      assert.deepEqual(result.diagnostics[0].details, {
        resource: 'sourceBytes',
        attempted: 7,
        limit: 1,
      });
    }
    p.write(
      'src/index.pg',
      'article(data-published-at="2026-01-02")\n  a(href="post.html") Post',
    );
    p.write('src/post.pg', 'article Body');
    const result = JSON.parse(
      JSON.stringify(
        p.build({
          feeds: {url: 'https://example.test/'},
          compilationLimits: {feedEntries: 0},
        }),
      ),
    );
    assert.equal(result.exitCode, 7);
    assert.equal(result.diagnostics[0].schemaVersion, 2);
    assert.equal(result.diagnostics[0].code, 'PUGNEUM:CLI_FEED_ERROR');
    assert.equal(result.diagnostics[0].cause.schemaVersion, 2);
    assert.deepEqual(result.diagnostics[0].cause.details, {
      resource: 'feedEntries',
      attempted: 1,
      limit: 0,
    });
  });

  test('feed failures retain their originating structured diagnostic and exit classification', (t) => {
    const p = project(t);
    assert.equal(p.build().ok, true);
    for (const [feeds, code] of [
      [{}, 'PUGNEUM:FEED_MISSING_URL'],
      [
        {url: 'https://example.com/', buildDate: 'invalid'},
        'PUGNEUM:FEED_INVALID_BUILD_DATE',
      ],
    ]) {
      const result = p.build({feeds});
      assert.equal(result.ok, false);
      assert.equal(result.published, false);
      assert.equal(result.exitCode, 7);
      assert.equal(p.read('site/index.html'), '<p>Hello</p>');
      const diagnostic = JSON.parse(JSON.stringify(result)).diagnostics[0];
      assert.equal(diagnostic.code, 'PUGNEUM:CLI_FEED_ERROR');
      assert.equal(diagnostic.cause.schemaVersion, 2);
      assert.equal(diagnostic.cause.code, code);
      assert.equal(diagnostic.cause.severity, 'error');
      assert.equal(diagnostic.cause.displayMessage, diagnostic.displayMessage);
    }
  });

  test('feed preflight preserves the same diagnostic for each filename in check and publication', (t) => {
    const p = project(t);
    assert.equal(p.build().published, true);
    for (const check of [false, true])
      for (const enabled of [false, true])
        for (const field of ['index', 'atom', 'rss'])
          for (const name of ['../outside.xml', 'nested/file.xml/.']) {
            const result = p.build(
              {
                inputDirectory: 'not-yet-created',
                feeds: {enabled, [field]: name},
              },
              {check},
            );
            assert.equal(result.published, false);
            assert.equal(result.exitCode, 7);
            const [diagnostic] = result.diagnostics;
            assert.equal(diagnostic.code, 'PUGNEUM:CLI_FEED_ERROR');
            assert.equal(diagnostic.cause.code, 'PUGNEUM:FEED_INVALID_OPTIONS');
            assert.ok(diagnostic.cause.message.includes('feeds.' + field));
          }
    for (const check of [false, true])
      for (const enabled of [false, true])
        for (const selector of ['3section', '_article']) {
          const result = p.build(
            {inputDirectory: 'not-yet-created', feeds: {enabled, selector}},
            {check},
          );
          assert.equal(result.exitCode, 7);
          assert.equal(
            result.diagnostics[0].cause.code,
            'PUGNEUM:FEED_INVALID_OPTIONS',
          );
        }
    for (const [feeds, code] of [
      [{enabled: false, selector: 'a[href]'}, 'PUGNEUM:FEED_INVALID_OPTIONS'],
      [
        {enabled: false, buildDate: '2026-02-30'},
        'PUGNEUM:FEED_INVALID_BUILD_DATE',
      ],
      [
        {enabled: false, atom: 'same', rss: 'unused/../same'},
        'PUGNEUM:FEED_INVALID_OPTIONS',
      ],
    ]) {
      const result = p.build({feeds});
      assert.equal(result.published, false);
      assert.equal(result.diagnostics[0].cause.code, code);
    }
    assert.equal(p.read('site/index.html'), '<p>Hello</p>');
  });

  test('a staging cleanup warning is reported alongside the original failure', (t) => {
    const p = project(t);
    p.write('src/index.pg', 'p(');
    const rm = fs.rmSync;
    t.mock.method(fs, 'rmSync', (name, options) => {
      if (path.basename(name).startsWith('.site.pugneum-stage-'))
        throw new Error('Could not clean stage');
      return rm(name, options);
    });
    const result = p.build();
    assert.equal(result.published, false);
    assert.ok(
      result.diagnostics.some(
        (d) =>
          d.severity === 'error' && d.location.filename.endsWith('index.pg'),
      ),
    );
    assert.ok(
      result.diagnostics.some(
        (d) =>
          d.code === 'PUGNEUM:STAGING_CLEANUP_FAILED' &&
          d.severity === 'warning',
      ),
    );
  });

  test('postpublication cleanup warnings cannot retroactively fail a committed build', (t) => {
    const p = project(t);
    assert.equal(p.build().ok, true);
    const rm = fs.rmSync;
    t.mock.method(fs, 'rmSync', (filename, options) => {
      if (
        path.basename(String(filename)).includes('directory-rollback') &&
        fs.existsSync(filename)
      )
        throw new Error('cleanup-only failure');
      return rm(filename, options);
    });
    p.write('src/index.pg', 'p Published');
    const result = p.build({warningsAsErrors: true});
    assert.equal(result.ok, true);
    assert.equal(result.published, true);
    assert.equal(result.exitCode, 0);
    assert.equal(p.read('site/index.html'), '<p>Published</p>');
    assert.deepEqual(
      result.diagnostics.map((d) => [d.code, d.severity]),
      [['PUGNEUM:OUTPUT_CLEANUP_FAILED', 'warning']],
    );

    p.write('src/index.pg', 'img(src=/missing.png)');
    const blocked = p.build({warningsAsErrors: true});
    assert.equal(blocked.ok, false);
    assert.equal(blocked.published, false);
    assert.equal(blocked.exitCode, 6);
    assert.equal(p.read('site/index.html'), '<p>Published</p>');
    assert.ok(
      blocked.diagnostics.some(
        (d) => d.code === 'PUGNEUM:IMG_WITHOUT_ALT' && d.severity === 'error',
      ),
    );
  });

  test('public warning formatting preserves versioned build locations and multiplicity', (t) => {
    const p = project(t);
    p.write('src/index.pg', 'img(src=/one.png)');
    p.write('src/other.pg', 'img(src=/two.png)');
    const result = p.build();
    assert.equal(result.ok, true);
    assert.equal(result.diagnostics.length, 2);
    assert.deepEqual(
      result.diagnostics.map((d) => d.code),
      ['PUGNEUM:IMG_WITHOUT_ALT', 'PUGNEUM:IMG_WITHOUT_ALT'],
    );
    assert.notEqual(
      result.diagnostics[0].location.filename,
      result.diagnostics[1].location.filename,
    );
    const before = JSON.stringify(result.diagnostics);
    const collector = pg.createWarningCollector();
    collector.push(...result.diagnostics, ...result.diagnostics);
    assert.equal(collector.length, 2);
    const legacy = {
      code: 'CUSTOM',
      message: 'legacy display',
      msg: 'legacy detail',
      filename: 'custom.pg',
      line: 3,
    };
    let output = '';
    t.mock.method(process.stderr, 'write', (chunk) => {
      output += chunk;
      return true;
    });
    pg.emitWarnings([...collector, ...collector, legacy, legacy]);
    assert.equal(
      output,
      result.diagnostics
        .map((d) => 'warning IMG_WITHOUT_ALT\n' + d.displayMessage + '\n\n')
        .join('') + 'warning CUSTOM\nlegacy display\n\n',
    );
    assert.equal(JSON.stringify(result.diagnostics), before);
    for (const override of [
      {schemaVersion: 3},
      {location: null},
      {location: {line: 0}},
      {displayMessage: null},
      {message: undefined},
    ]) {
      output = '';
      assert.throws(
        () =>
          pg.emitWarnings([legacy, {...result.diagnostics[0], ...override}]),
        TypeError,
      );
      assert.equal(output, '');
    }
  });

  test('regular-file directory roots consistently use the directory-required exit status', (t) => {
    const p = project(t);
    p.write('not-a-directory', 'keep');
    for (const check of [false, true]) {
      for (const key of ['inputDirectory', 'outputDirectory']) {
        const result = p.build({[key]: 'not-a-directory'}, {check});
        assert.strictEqual(
          result.exitCode,
          4,
          JSON.stringify(result.diagnostics),
        );
        assert.strictEqual(result.published, false);
        assert.strictEqual(p.read('not-a-directory'), 'keep');
      }
    }
  });

  test('preflights first and later page byte budgets before descriptor reads', (t) => {
    const p = project(t);
    p.write('src/index.pg', 'p x');
    p.write('src/z.pg', 'p z');
    const first = statByHandle(path.join(p.cwd, 'src/index.pg'));
    const later = statByHandle(path.join(p.cwd, 'src/z.pg'));
    const originalRead = fs.readSync;
    let laterReads = 0;
    let firstReads = 0;
    t.mock.method(fs, 'readSync', function (fd) {
      const stat = fs.fstatSync(fd);
      if (stat.dev === first.dev && stat.ino === first.ino) firstReads++;
      if (stat.dev === later.dev && stat.ino === later.ino) laterReads++;
      return Reflect.apply(originalRead, this, arguments);
    });
    for (const sourceBytes of [0, 3]) {
      const result = p.build({compilationLimits: {sourceBytes}});
      assert.strictEqual(result.ok, false);
      assert.strictEqual(
        result.diagnostics[0].code,
        'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      );
      assert.strictEqual(
        laterReads,
        0,
        'oversized later entry must not be read',
      );
      if (sourceBytes === 0) assert.strictEqual(firstReads, 0);
    }
    const result = p.build({compilationLimits: {sourceBytes: 6}});
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.ok(laterReads > 0);
  });

  test('check mode retains charges for malformed entries before checking later pages', (t) => {
    const p = project(t);
    p.write('src/index.pg', Buffer.from([0x70, 0x20, 0x80]));
    p.write('src/z.pg', 'p z');
    const result = p.build(
      {compilationLimits: {sourceBytes: 5}},
      {check: true},
    );
    assert.strictEqual(result.published, false);
    assert.deepStrictEqual(
      result.diagnostics.map((entry) => entry.code),
      ['PUGNEUM:INVALID_UTF8', 'PUGNEUM:COMPILATION_LIMIT_EXCEEDED'],
    );
    assert.strictEqual(
      result.diagnostics[1].location.filename,
      path.join(p.cwd, 'src/z.pg'),
    );
  });

  test('asset and HTML-check byte limits retain compilation diagnostics', (t) => {
    const p = project(t);
    p.write('src/index.pg', 'p x');
    p.write('static/file', 'abc');
    const assets = [{from: 'static/file', to: 'file'}];
    for (const resource of ['sourceBytes', 'outputBytes']) {
      const assetFailure = p.build({
        assets,
        compilationLimits: {[resource]: 2},
      });
      assert.strictEqual(
        assetFailure.diagnostics[0].code,
        'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
      );
      assert.strictEqual(
        assetFailure.diagnostics[0].location.filename,
        path.join(p.cwd, 'static/file'),
      );
    }
    assert.strictEqual(
      p.build({assets, compilationLimits: {sourceBytes: 6}}).ok,
      true,
    );
    const checkFailure = p.build(
      {compilationLimits: {sourceBytes: 3}},
      {check: true},
    );
    assert.strictEqual(
      checkFailure.diagnostics[0].code,
      'PUGNEUM:COMPILATION_LIMIT_EXCEEDED',
    );
    assert.strictEqual(
      checkFailure.diagnostics[0].location.filename,
      path.join(p.cwd, 'site/index.html'),
    );
    assert.strictEqual(
      p.build({compilationLimits: {sourceBytes: 11}}, {check: true}).ok,
      true,
    );
  });

  test('publishes pages with legal long basenames', (t) => {
    const p = project(t);
    const name = 'a'.repeat(240);
    try {
      p.write(`src/${name}.pg`, 'p Long name');
    } catch (error) {
      if (error.code === 'ENAMETOOLONG')
        return t.skip('fixture name exceeds this filesystem limit');
      throw error;
    }
    const result = p.build();
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.strictEqual(p.read(`site/${name}.html`), '<p>Long name</p>');
    fs.unlinkSync(path.join(p.cwd, `src/${name}.pg`));
    assert.strictEqual(p.build().ok, true);
    assert.strictEqual(
      fs.existsSync(path.join(p.cwd, `site/${name}.html`)),
      false,
    );
  });

  test('retires missing output subtrees without blocking the next build', (t) => {
    const p = project(t);
    p.write('src/old/page.pg', 'p Old');
    assert.strictEqual(p.build().ok, true);
    fs.rmSync(path.join(p.cwd, 'src/old'), {recursive: true});
    fs.rmSync(path.join(p.cwd, 'site/old'), {recursive: true});
    p.write('src/index.pg', 'p Updated');
    const result = p.build();
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.strictEqual(result.published, true);
    assert.strictEqual(p.read('site/index.html'), '<p>Updated</p>');
    assert.deepStrictEqual(fs.readdirSync(path.join(p.cwd, 'site')), [
      'index.html',
    ]);
    assert.strictEqual(fs.existsSync(path.join(p.cwd, 'site/old')), false);
  });

  test('fresh calls see dependency edits and discard earlier warnings and budgets', (t) => {
    const p = project(t);
    p.write('shared/part.pg', 'a(href=‘/old’) Old');
    p.write('src/index.pg', 'include ../shared/part.pg');
    const config = {baseDirectory: '.', compilationLimits: {sourceBytes: 48}};
    const before = process.cwd();
    const first = p.build(config);
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.diagnostics.length, 1);
    p.write('shared/part.pg', 'p New');
    const second = p.build(config);
    assert.strictEqual(second.ok, true);
    assert.deepStrictEqual(second.files, ['index.html']);
    assert.deepStrictEqual(second.diagnostics, []);
    assert.strictEqual(p.read('site/index.html'), '<p>New</p>');
    assert.strictEqual(process.cwd(), before);
  });

  test('returns located failure records and recovers without publishing failed output', (t) => {
    const p = project(t);
    assert.strictEqual(p.build().published, true);
    p.write('src/index.pg', 'p(');
    const failure = p.build();
    assert.strictEqual(failure.ok, false);
    assert.strictEqual(failure.published, false);
    assert.strictEqual(failure.exitCode, 6);
    assert.strictEqual(
      failure.diagnostics[0].location.filename,
      path.join(p.cwd, 'src/index.pg'),
    );
    assert.strictEqual(failure.diagnostics[0].schemaVersion, 2);
    assert.strictEqual(failure.diagnostics[0].severity, 'error');
    assert.strictEqual(p.read('site/index.html'), '<p>Hello</p>');
    p.write('src/index.pg', 'p Recovered');
    assert.strictEqual(p.build().ok, true);
  });
});

describe('entry selection and assets', () => {
  test('directory patterns leave the root and regular pages in the inventory', (t) => {
    const p = project(t);
    p.write('src/draft.pg/index.pg', 'p Nested');
    p.write('src/🌱.pg', 'p Kept');
    p.write('src/draft/entry.pg', 'p Draft');
    for (const exclude of [
      ['*/'],
      ['index.pg/', 'draft*/', '🌱.pg/'],
      ['**/*/'],
      ['**/'],
    ]) {
      const result = p.build({exclude});
      assert.equal(result.ok, true);
      assert.deepEqual(result.files, ['index.html', '🌱.html']);
    }
  });

  test('excludes single-code-point entry and directory names', (t) => {
    const p = project(t);
    for (const name of ['a.pg', '🌱.pg', '🌱/post.pg'])
      p.write('src/' + name, 'p(');
    p.write('src/🌱a.pg', 'p Kept');
    const result = p.build({exclude: ['?.pg', '?/']});
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    assert.deepEqual(result.files, ['index.html', '🌱a.html']);
  });

  test('globstar excludes root, one-level and deep fragments with retained neighbors', (t) => {
    const p = project(t);
    for (const name of [
      '_root.pg',
      'posts/_part.pg',
      'posts/deep/nested/_part.pg',
    ])
      p.write('src/' + name, 'p(');
    p.write('src/posts/kept.pg', 'p Post');
    p.write('src/posts/deep/nested/kept.pg', 'p Deep');
    const result = p.build({exclude: ['**/_*']});
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.deepStrictEqual(result.files, [
      'index.html',
      path.join('posts', 'deep', 'nested', 'kept.html'),
      path.join('posts', 'kept.html'),
    ]);
  });

  test('literal asterisks in POSIX source names do not bypass exclusion patterns', (t) => {
    if (process.platform === 'win32')
      return t.skip('Windows filenames cannot contain asterisks');
    const p = project(t);
    p.write('src/*draft.pg', 'p(');
    p.write('src/drafts/draft*later.pg', 'p(');
    const result = p.build({exclude: ['*draft.pg', '**/draft*.pg']});
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.deepStrictEqual(result.files, ['index.html']);
  });

  test(
    'exclusions support literal native POSIX backslashes and colons',
    {skip: path.sep !== '/'},
    (t) => {
      const p = project(t);
      const excluded = [
        'draft\\name.pg',
        'C:draft.pg',
        'nested/content:part.pg',
      ];
      for (const name of excluded) p.write('src/' + name, 'p(');
      p.write('src/nested/kept.pg', 'p Retained');
      const result = p.build({exclude: excluded});
      assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
      assert.deepEqual(result.files, [
        'index.html',
        path.join('nested', 'kept.html'),
      ]);
    },
  );

  test('replaces prior output with the complete generated inventory', (t) => {
    const p = project(t);
    p.write('site/index.html', 'previous page');
    p.write('site/manual.css', 'authored');
    assert.strictEqual(p.build().ok, true);
    assert.strictEqual(p.read('site/index.html'), '<p>Hello</p>');
    assert.equal(fs.existsSync(path.join(p.cwd, 'site/manual.css')), false);
    assert.deepStrictEqual(fs.readdirSync(path.join(p.cwd, 'site')), [
      'index.html',
    ]);
  });

  test('rejects file destination aliases without changing published output', (t) => {
    const p = project(t);
    p.write('static/file', 'replacement');
    assert.strictEqual(p.build().ok, true);
    p.write('site/user.txt', 'authored');
    const configurations = [
      ...['user.txt/', 'index.html/', 'css/.', 'css//.'].map((to) => ({
        assets: [{from: 'static/file', to}],
      })),
      {
        assets: [
          {from: 'static/file', to: 'same'},
          {from: 'static/file', to: 'same/'},
        ],
      },
      ...['index.html/', 'user.txt/'].map((atom) => ({
        feeds: {url: 'https://example.test/', atom},
      })),
      {
        assets: [{from: 'static/file', to: 'feed.xml'}],
        feeds: {url: 'https://example.test/', atom: 'feed.xml/'},
      },
      {
        feeds: {
          url: 'https://example.test/',
          atom: 'same.xml',
          rss: 'same.xml/',
        },
      },
    ];
    for (const check of [false, true]) {
      for (const config of configurations) {
        const result = p.build(config, {check});
        assert.strictEqual(result.ok, false, JSON.stringify({config, check}));
        assert.strictEqual(result.published, false);
        if (config.feeds)
          assert.equal(
            result.diagnostics[0].cause.code,
            'PUGNEUM:FEED_INVALID_OPTIONS',
          );
        else
          assert.match(result.diagnostics[0].message, /Invalid .*output path/);
        assert.strictEqual(p.read('site/user.txt'), 'authored');
        assert.strictEqual(p.read('site/index.html'), '<p>Hello</p>');
        assert.deepStrictEqual(
          fs.readdirSync(path.join(p.cwd, 'site')).sort(),
          ['index.html', 'user.txt'],
        );
      }
    }
    const valid = p.build({
      assets: [
        {from: 'static', to: 'assets/'},
        {from: 'static', to: 'css/.'},
        {from: 'static/file', to: '.'},
      ],
    });
    assert.strictEqual(valid.ok, true, JSON.stringify(valid.diagnostics));
    assert.strictEqual(p.read('site/assets/file'), 'replacement');
    assert.strictEqual(p.read('site/css/file'), 'replacement');
    assert.strictEqual(p.read('site/file'), 'replacement');
  });

  test('excludes pages while retaining includes and retires prior generated fragments', (t) => {
    const p = project(t);
    p.write('src/parts/header.pg', 'h1 Header');
    p.write('src/index.pg', 'include parts/header.pg');
    assert.strictEqual(p.build().ok, true);
    assert.ok(fs.existsSync(path.join(p.cwd, 'site/parts/header.html')));
    p.write('src/drafts/unfinished.pg', 'p(');
    p.write('src/posts/_private.pg', 'p(');
    const result = p.build({exclude: ['parts/', 'drafts/**', '**/_*']});
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.deepStrictEqual(result.files, ['index.html']);
    assert.strictEqual(p.read('site/index.html'), '<h1>Header</h1>');
    assert.ok(!fs.existsSync(path.join(p.cwd, 'site/parts/header.html')));
  });

  test('copies binary assets and removes obsolete and undeclared output', (t) => {
    const p = project(t);
    const bytes = Buffer.from([0, 255, 13, 10, 128]);
    p.write('static/images/pixel.bin', bytes);
    p.write('static/site.css', 'body{}');
    const config = {assets: [{from: 'static', to: 'assets'}]};
    const result = p.build(config);
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.deepStrictEqual(
      fs.readFileSync(path.join(p.cwd, 'site/assets/images/pixel.bin')),
      bytes,
    );
    p.write('site/unmanaged.txt', 'keep');
    fs.unlinkSync(path.join(p.cwd, 'static/site.css'));
    assert.strictEqual(p.build(config).ok, true);
    assert.ok(!fs.existsSync(path.join(p.cwd, 'site/assets/site.css')));
    assert.equal(fs.existsSync(path.join(p.cwd, 'site/unmanaged.txt')), false);
  });

  test('case-sensitive Windows output preserves distinct staged names', (t) => {
    const p = project(t);
    if (fs.existsSync(path.join(p.cwd, 'SRC')))
      return t.skip('requires distinct native case spellings');
    p.write('static/value', 'Asset');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const relative = path.relative;
    // Model Win32 lexical comparison while the actual source and output entries
    // have different identities on this test filesystem.
    t.mock.method(path, 'relative', (from, to) =>
      from !== to && from.toLowerCase() === to.toLowerCase()
        ? ''
        : relative(from, to),
    );
    try {
      Object.defineProperty(process, 'platform', {...platform, value: 'win32'});
      const config = {
        outputDirectory: 'SRC',
        assets: ['INDEX.HTML', '.DATA.JSON'].map((to) => ({
          from: 'static/value',
          to,
        })),
      };
      for (const check of [true, false]) {
        const result = p.build(config, {check});
        assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
      }
      assert.equal(p.read('SRC/INDEX.HTML'), 'Asset');
      assert.equal(p.read('SRC/index.html'), '<p>Hello</p>');
      assert.equal(p.read('SRC/.DATA.JSON'), 'Asset');
      assert.deepEqual(fs.readdirSync(path.join(p.cwd, 'SRC')).sort(), [
        '.DATA.JSON',
        'INDEX.HTML',
        'index.html',
      ]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  test('check and publishing builds use the feed installation order for short-name aliases', (t) => {
    const p = project(t);
    const long = 'LongFolderName';
    const short = 'LONGFO~1';
    require('../../filesystem/test/fixtures/stored-aliases')(
      t,
      new Map([[short, long]]),
    );
    const feeds = {
      title: 'Site',
      description: 'Description',
      url: 'https://example.test/',
    };
    for (const check of [true, false]) {
      const result = p.build(
        {feeds: {...feeds, atom: short, rss: long}},
        {check},
      );
      assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
      assert.deepEqual(result.files, [short, long, 'index.html']);
      const collision = p.build(
        {feeds: {...feeds, atom: long, rss: short}},
        {check},
      );
      assert.equal(collision.published, false);
      assert.equal(collision.diagnostics[0].code, 'PUGNEUM:CLI_FEED_ERROR');
    }
    assert.match(p.read('site/' + short), /<feed /);
    assert.match(p.read('site/' + long), /<rss /);
  });

  test('every staged owner rejects case and normalization aliases of another output', (t) => {
    const p = project(t);
    const feed = {
      title: 'Site',
      author: 'Author',
      description: 'Description',
      url: 'https://example.test/',
    };
    p.write('src/about.pg', 'p About');
    p.write('static/file', 'Asset');
    const asset = (to) => ({from: 'static/file', to});
    const cases = [
      {assets: [asset('ABOUT.HTML')]},
      {assets: [asset('café.txt'), asset('cafe\u0301.txt')]},
      {feeds: {...feed, atom: 'ABOUT.HTML'}},
      {assets: [asset('app.css')], feeds: {...feed, rss: 'APP.CSS'}},
      {feeds: {...feed, atom: 'feed.xml', rss: 'FEED.XML'}},
    ];
    p.write('static/probe', '');
    p.write('static/café', '');
    const caseSensitive = !fs.existsSync(path.join(p.cwd, 'static/PROBE'));
    const normalizationSensitive = !fs.existsSync(
      path.join(p.cwd, 'static/cafe\u0301'),
    );
    if (caseSensitive) {
      for (const config of cases.filter((_, i) => i !== 1))
        assert.equal(p.build(config, {check: true}).ok, true);
    }
    if (normalizationSensitive)
      assert.equal(p.build(cases[1], {check: true}).ok, true);
    if (caseSensitive || normalizationSensitive) {
      // Model equivalent entries only on the destination side. The system
      // temporary directory keeps its native spelling rules.
      const projectRoot = fs.realpathSync.native(p.cwd);
      const folded = (name) => name.normalize('NFD').toUpperCase();
      for (const method of ['statSync', 'lstatSync']) {
        const original = fs[method];
        t.mock.method(fs, method, (name, ...args) => {
          if (
            typeof name === 'string' &&
            name.startsWith(projectRoot + path.sep) &&
            name.includes('.pugneum-stage-')
          ) {
            const parent = path.dirname(name);
            const leaf = path.basename(name);
            if (fs.existsSync(parent) && !fs.existsSync(name)) {
              const entry = fs
                .readdirSync(parent)
                .find((entry) => folded(entry) === folded(leaf));
              if (entry) name = path.join(parent, entry);
            }
          }
          return original(name, ...args);
        });
      }
    }
    p.write('site/prior.txt', 'Published');
    for (const config of cases) {
      for (const check of [true, false]) {
        const result = p.build(config, {check});
        assert.equal(result.ok, false, JSON.stringify(config));
        assert.equal(result.published, false);
        assert.match(
          result.diagnostics[0].message,
          /collision|invalid .*output/i,
        );
        assert.equal(p.read('site/prior.txt'), 'Published');
        assert.deepEqual(
          fs
            .readdirSync(p.cwd)
            .filter((name) => name.includes('.pugneum-stage-')),
          [],
        );
      }
    }
  });

  test('prevents page, asset and ancestor output collisions', (t) => {
    const p = project(t);
    p.write('static/file', 'asset');
    const collision = p.build({
      assets: [{from: 'static/file', to: 'index.html'}],
    });
    assert.equal(collision.ok, false);
    assert.match(collision.diagnostics[0].message, /collision/);
    const result = p.build({
      assets: [
        {from: 'static/file', to: 'folder'},
        {from: 'static/file', to: 'folder/child'},
      ],
    });
    assert.strictEqual(result.ok, false);
    assert.match(result.diagnostics[0].message, /collision/);
  });

  test('replaces prior asset destinations and rejects escaping configuration', (t) => {
    const p = project(t);
    p.write('static/style.css', 'new');
    p.write('site/style.css', 'authored');
    const result = p.build({
      assets: [{from: 'static/style.css', to: 'style.css'}],
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(p.read('site/style.css'), 'new');
    for (const config of [
      {inputDirectory: 'src\0'},
      {outputDirectory: 'site\0'},
      {baseDirectory: 'base\0'},
      {exclude: ['../escape']},
      {exclude: '**/*.pg'},
      {assets: [{from: 'static', to: '../escape'}]},
    ]) {
      assert.strictEqual(p.build(config).exitCode, 1);
    }
  });

  test('a later compile failure preserves the previous copied assets', (t) => {
    const p = project(t);
    p.write('static/style.css', 'old');
    const config = {assets: [{from: 'static', to: '.'}]};
    assert.strictEqual(p.build(config).ok, true);
    p.write('static/style.css', 'new');
    p.write('src/index.pg', 'p(');
    assert.strictEqual(p.build(config).ok, false);
    assert.strictEqual(p.read('site/style.css'), 'old');
  });
});
