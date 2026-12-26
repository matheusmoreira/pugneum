'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {describe, test} = require('node:test');

const pg = require('../');
const {checkRootReadme} = require('../../../scripts/sync-root-readme');

const readmePath = path.join(__dirname, '..', 'README.md');
const readme = fs.readFileSync(readmePath, 'utf8');
const feedDesign = fs.readFileSync(
  path.join(
    __dirname,
    '..',
    '..',
    '..',
    'documentation',
    'design',
    'pugneum-feed.md',
  ),
  'utf8',
);
const exampleFilename = path.join(
  path.dirname(readmePath),
  'README-example.pg',
);

function fencedExamples(language) {
  const lines = readme.split('\n');
  const examples = [];
  let heading;

  for (let line = 0; line < lines.length; line++) {
    const headingMatch = /^(#{2,3}) (.+)$/.exec(lines[line]);
    if (headingMatch) heading = headingMatch[2];
    if (lines[line] !== '```' + language) continue;

    const start = line + 2;
    const source = [];
    for (line++; line < lines.length && lines[line] !== '```'; line++) {
      source.push(lines[line]);
    }
    assert.ok(
      line < lines.length,
      `unterminated ${language} fence at ${start}`,
    );
    examples.push({heading, line: start, source: source.join('\n')});
  }

  return examples;
}

const pugneumExamples = fencedExamples('pugneum');
const javascriptExamples = fencedExamples('js');
const jsonExamples = fencedExamples('json');
const layoutExample = pugneumExamples.find((example) =>
  example.source.startsWith('//- layout.pg\n'),
);
const wrapperExample = pugneumExamples.find((example) =>
  example.source.startsWith('//- wrapper.pg\n'),
);
assert.ok(layoutExample, 'README must retain its documented layout.pg example');
assert.ok(
  wrapperExample,
  'README must retain its documented wrapper.pg example',
);
const virtualFiles = {
  'layout.pg': layoutExample.source,
  'wrapper.pg': wrapperExample.source,
  'partials/head.pg': 'meta(name="viewport" content="width=device-width")',
  'styles.css': 'body { color: black; }',
};

function renderExample(example) {
  const warnings = [];
  const options = {
    basedir: path.dirname(readmePath),
    filename: exampleFilename,
    warnings,
  };
  const virtualDependencies =
    example.source.includes('extends layout.pg') ||
    example.source.includes('include wrapper.pg') ||
    example.source.includes('include partials/head.pg') ||
    example.source.includes('include styles.css');

  if (virtualDependencies) {
    delete options.basedir;
    options.allowUncontainedPathsForTrustedInput = true;
    options.resolve = (requestedPath) => requestedPath;
    options.read = (resolvedPath) => {
      assert.ok(
        Object.hasOwn(virtualFiles, resolvedPath),
        `README example requested unknown virtual file ${resolvedPath}`,
      );
      return virtualFiles[resolvedPath];
    };
    options.canonicalize = (resolvedPath) => resolvedPath;
  }

  return pg.render(example.source, options);
}

describe('README examples', () => {
  test('the repository manual is a synchronized regular file', () => {
    assert.doesNotThrow(checkRootReadme);
  });

  test('names the build-root mapping and documentation authority', () => {
    assert.match(
      readme,
      /CLI configuration `baseDirectory` is passed to the compiler as\n`basedir`/,
    );
    assert.match(
      feedDesign,
      /Status: historical design proposal \(non-normative\)/,
    );
    assert.match(feedDesign, /packages\/feed\/README\.md/);
  });

  test('documents safe file defaults and byte-valid text input', () => {
    assert.match(
      readme,
      /inside the entry file's directory when it\s+is omitted/,
    );
    assert.match(readme, /`allowUncontainedPathsForTrustedInput: true`/);
    assert.match(readme, /fatal UTF-8/);
    assert.match(readme, /silently replaced with U\+FFFD or preserve NUL/);
    assert.match(readme, /zero-based `byteOffset`/);
  });

  test('documents the shared build-wide compilation budget', () => {
    assert.match(readme, /top-level `compilationLimits` object/);
    assert.match(readme, /`pg\.createCompilationContext\(overrides\?\)`/);
    assert.match(readme, /`pg\.DEFAULT_COMPILATION_LIMITS`/);
    assert.match(readme, /`PUGNEUM:COMPILATION_LIMIT_EXCEEDED`/);
  });

  test('documents disposable directory publication and its failure boundary', () => {
    assert.match(readme, /dedicated, disposable build result/);
    assert.match(
      readme,
      /all pages, copied assets, and optional feeds.*staging/s,
    );
    assert.match(readme, /operation uses two renames/);
    assert.match(readme, /backup is deleted after a successful swap/);
    assert.match(
      readme,
      /replaces its complete tree, including hand-added files/,
    );
    assert.match(readme, /restoring the previous tree if publication fails/);
    assert.match(readme, /Only site files go into the published tree/);
    assert.match(readme, /old or hand-added output files cannot satisfy links/);
  });

  test('every Pugneum fence compiles', () => {
    assert.strictEqual(pugneumExamples.length, 48);
    for (const example of pugneumExamples) {
      assert.doesNotThrow(
        () => renderExample(example),
        `${example.heading} example at README.md:${example.line}`,
      );
    }
  });

  test('the literal example and both template footnote examples render as described', () => {
    const literal = pugneumExamples.find(({source}) =>
      source.startsWith('pre.example!'),
    );
    assert.equal(
      renderExample(literal),
      '<pre class="example">*(bold) #{name} ^[shipping]\n&lt;b&gt; &amp; &lt;/b&gt;</pre>',
    );
    const [inherited, local] = pugneumExamples
      .filter(({heading}) => heading === 'Footnotes in HTML templates')
      .map(renderExample);
    assert.match(inherited, /href="#footnote-shipping"/);
    assert.match(inherited, /<\/template><section role="doc-endnotes">/);
    assert.doesNotMatch(inherited, /doc-backlink/);
    assert.match(local, /href="#template-1-footnote-shipping"/);
    assert.match(local, /role="doc-backlink".*<\/section><\/template>$/);
  });

  test('the reference example keeps punctuation in the displayed label', () => {
    const example = pugneumExamples.find((entry) =>
      entry.source.includes('lista-2 /tipos'),
    );
    assert.ok(example);
    assert.strictEqual(
      renderExample(example),
      '<p><a href="/tipos">List&lt;T&gt;</a></p>',
    );
  });

  test('corrected cross-feature examples reach their advertised behavior', () => {
    const multilineFootnote = pugneumExamples.find((example) =>
      example.source.includes('gc-history'),
    );
    const appendedTitle = pugneumExamples.find((example) =>
      example.source.includes('block append title'),
    );
    const inlineMixins = pugneumExamples.find((example) =>
      example.source.includes('#(+icon(settings))'),
    );
    const forwardedMixinArgument = pugneumExamples.find((example) =>
      example.source.includes('+label(#{text})'),
    );
    const namedBlocks = pugneumExamples.find((example) =>
      example.source.includes('William Shakespeare'),
    );
    const conditionalCaption = pugneumExamples.find((example) =>
      example.source.includes('Example Author,'),
    );
    const yieldedBlock = pugneumExamples.find((example) =>
      example.source.includes('include wrapper.pg'),
    );

    assert.match(
      renderExample(multilineFootnote),
      /href="https:\/\/example\.com\/mccarthy">McCarthy's paper<\/a>/,
    );
    assert.match(
      renderExample(appendedTitle),
      /<title>Default Title<\/title><meta name="description" content="My page">/,
    );
    assert.strictEqual(
      renderExample(inlineMixins),
      '<p>Click the <span class="icon icon-settings" aria-hidden="true"></span> button to open preferences.</p>' +
        '<p>I am <strong>very</strong> <strong>happy</strong> today.</p>',
    );
    assert.strictEqual(
      renderExample(forwardedMixinArgument),
      '<button><strong>Save</strong></button>',
    );
    assert.ok(
      renderExample(namedBlocks).includes(
        '<figcaption>William Shakespeare, <cite>Hamlet</cite></figcaption>',
      ),
    );
    assert.ok(
      renderExample(conditionalCaption).includes(
        '<figcaption>Example Author, <cite><a href="https://example.com/work">Example Work</a></cite></figcaption>',
      ),
    );
    assert.strictEqual(
      renderExample(yieldedBlock),
      '<article><p>Included content.</p></article>',
    );
  });

  test('every JavaScript fence parses', () => {
    assert.strictEqual(javascriptExamples.length, 3);
    for (const example of javascriptExamples) {
      assert.doesNotThrow(
        () => new vm.Script(example.source),
        `${example.heading} example at README.md:${example.line}`,
      );
    }
  });

  test('the documented HTML filter renders its heading', () => {
    const example = javascriptExamples.find(
      ({heading}) => heading === 'Filters',
    );
    const output = vm.runInNewContext(example.source, {
      require(name) {
        assert.equal(name, 'pugneum');
        return pg;
      },
    });
    assert.equal(output, '<h2>Notes</h2>');
  });

  test('every JSON fence parses', () => {
    assert.strictEqual(jsonExamples.length, 2);
    for (const example of jsonExamples) {
      assert.doesNotThrow(
        () => JSON.parse(example.source),
        `${example.heading} example at README.md:${example.line}`,
      );
    }
  });
});
