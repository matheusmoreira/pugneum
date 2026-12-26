'use strict';

var assert = require('node:assert/strict');
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');
var {spawnSync} = require('node:child_process');
var {describe, test} = require('node:test');
var {
  DEFAULT_TEST_TIMEOUT_MS,
  assertNonzeroCounts,
  discoverTestFiles,
  runRepositoryTests,
} = require('../scripts/run-tests');

describe('repository test runner', () => {
  test('uses a finite repository-owned per-test timeout', () => {
    assert.strictEqual(DEFAULT_TEST_TIMEOUT_MS, 60_000);
  });

  test('discovers test files recursively in stable order', (t) => {
    var root = fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-test-runner-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));

    fs.mkdirSync(path.join(root, 'z', 'test'), {recursive: true});
    fs.mkdirSync(path.join(root, 'a', 'test'), {recursive: true});
    fs.writeFileSync(path.join(root, 'z', 'test', 'z.test.js'), '');
    fs.writeFileSync(path.join(root, 'a', 'test', 'a.test.js'), '');
    fs.writeFileSync(path.join(root, 'a', 'test', 'ignored.js'), '');

    assert.deepStrictEqual(discoverTestFiles([root]), [
      path.join(root, 'a', 'test', 'a.test.js'),
      path.join(root, 'z', 'test', 'z.test.js'),
    ]);
  });

  test('rejects empty discovery and zero-count executions', (t) => {
    var root = fs.mkdtempSync(path.join(os.tmpdir(), 'pugneum-empty-runner-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));

    assert.throws(
      () => runRepositoryTests([root]),
      /discovery found no .test.js files/,
    );
    assert.throws(
      () => assertNonzeroCounts({tests: 0, suites: 1}),
      /without running any tests/,
    );
    assert.throws(
      () => assertNonzeroCounts({tests: 1, suites: 0}),
      /without running any suites/,
    );
    assert.doesNotThrow(() => assertNonzeroCounts({tests: 1, suites: 1}));
  });

  test('a timed-out test fails and still runs its cleanup hook', (t) => {
    var root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'pugneum-timeout-runner-'),
    );
    var marker = path.join(root, 'temporary-artifact');
    var fixture = path.join(root, 'timeout.test.js');
    var launcher = path.join(root, 'run.js');
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));

    fs.writeFileSync(
      fixture,
      "'use strict';\n" +
        "var fs = require('node:fs');\n" +
        "var {describe, test} = require('node:test');\n" +
        'var marker = ' +
        JSON.stringify(marker) +
        ';\n' +
        "describe('timeout fixture', () => {\n" +
        "  test('does not finish', async (t) => {\n" +
        "    fs.writeFileSync(marker, 'created');\n" +
        '    t.after(() => fs.rmSync(marker, {force: true}));\n' +
        '    await new Promise(() => {});\n' +
        '  });\n' +
        '});\n',
    );

    var runner = path.resolve(__dirname, '../scripts/run-tests.js');
    var program =
      'require(' +
      JSON.stringify(runner) +
      ').runRepositoryTests([' +
      JSON.stringify(root) +
      '], 25);';
    fs.writeFileSync(launcher, program);
    var childEnvironment = {...process.env};
    delete childEnvironment.NODE_TEST_CONTEXT;
    var result = spawnSync(process.execPath, [launcher], {
      encoding: 'utf8',
      env: childEnvironment,
      timeout: 5_000,
    });

    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /timed out after 25ms/i);
    assert.strictEqual(fs.existsSync(marker), false);
  });

  test('real child runs require non-skipped, non-TODO tests', (t) => {
    const runner = path.resolve(__dirname, '../scripts/run-tests.js');
    const fixtures = [
      ['', false],
      ["describe('fixture', () => {});", false],
      [
        "describe('fixture', () => { test.skip('skip', () => { throw Error('unreachable'); }); });",
        false,
      ],
      ["describe('fixture', () => { test.todo('todo'); });", false],
      ["describe.skip('fixture', () => { test('skip', () => {}); });", false],
      ["describe('fixture', () => { test('pass', () => {}); });", true],
      [['', "describe('empty suite', () => {});"], false],
      [['', "describe('fixture', () => { test('pass', () => {}); });"], true],
      [
        [
          "throw new Error('file load failed');",
          "describe('fixture', () => { test('pass', () => {}); });",
        ],
        false,
        /file load failed/,
      ],
      [
        "describe('fixture', () => { test('pass', () => {}); }); test('skip', t => { t.after(() => { throw Error('cleanup failed'); }); t.skip('unavailable'); });",
        false,
        /cleanup failed/,
      ],
      [
        "describe('fixture', () => { test('pass', () => {}); }); test.todo('pending', t => { t.after(() => { throw Error('cleanup failed'); }); });",
        false,
        /cleanup failed/,
      ],
      [
        "describe('fixture', () => { test('pass', () => {}); test.skip('skip'); test.todo('todo', () => { throw Error('pending'); }); test('context skip', t => t.skip('')); });",
        true,
      ],
    ];
    for (const [body, succeeds, fileFailure] of fixtures) {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'pugneum-execution-runner-'),
      );
      t.after(() => fs.rmSync(root, {recursive: true, force: true}));
      const bodies = Array.isArray(body) ? body : [body];
      bodies.forEach((content, index) =>
        fs.writeFileSync(
          path.join(root, `fixture-${index}.test.js`),
          "const {describe, test} = require('node:test');\n" + content,
        ),
      );
      const launcher = path.join(root, 'run.js');
      fs.writeFileSync(
        launcher,
        `require(${JSON.stringify(
          runner,
        )}).runRepositoryTests([${JSON.stringify(root)}]);`,
      );
      const env = {...process.env};
      delete env.NODE_TEST_CONTEXT;
      const result = spawnSync(process.execPath, [launcher], {
        encoding: 'utf8',
        env,
        timeout: 5000,
      });
      const output = result.stdout + result.stderr;
      assert.strictEqual(result.status, succeeds ? 0 : 1, body + '\n' + output);
      if (succeeds)
        assert.ok(
          output.includes(
            `[test-runner] verified 1 tests in 1 suites across ${bodies.length} files`,
          ),
          output,
        );
      else if (fileFailure) assert.match(output, fileFailure);
      else {
        assert.match(output, /without running any (tests|suites)/);
        assert.doesNotMatch(output, /\[test-runner\] verified/);
      }
    }
  });

  test('relative roots do not count an empty file as an executed test', (t) => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'pugneum-relative-runner-'),
    );
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    fs.writeFileSync(path.join(root, 'empty.test.js'), '');
    fs.writeFileSync(
      path.join(root, 'suite.test.js'),
      "require('node:test').describe('empty suite', () => {});",
    );
    const launcher = path.join(root, 'run.js');
    fs.writeFileSync(
      launcher,
      `require(${JSON.stringify(
        require.resolve('../scripts/run-tests'),
      )}).runRepositoryTests(['.']);`,
    );
    const env = {...process.env};
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [launcher], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /without running any tests/);
  });
});
