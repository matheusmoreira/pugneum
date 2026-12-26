'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {describe, test} = require('node:test');
const createTempDirectory = require('../../../../test/helpers/create-temp-directory');
const {Parser} = require('htmlparser2');
const pg = require('pugneum');
const code = require('../');

function parseCode(html) {
  const stack = [];
  const lines = [];
  let text = '';
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        stack.push(name);
        if (name === 'span' && attributes['data-line']) {
          assert.deepStrictEqual(stack.slice(-3), ['pre', 'code', 'span']);
          lines.push({
            number: Number(attributes['data-line']),
            text: '',
            attributes,
          });
        }
      },
      ontext(value) {
        if (stack.includes('code')) text += value;
        if (stack.includes('span') && lines.length)
          lines[lines.length - 1].text += value;
      },
      onclosetag(name, implied) {
        assert.strictEqual(implied, false, 'all tags are explicitly balanced');
        assert.strictEqual(stack.pop(), name);
      },
    },
    {xmlMode: true},
  );
  parser.end(html);
  return {text, lines};
}

function temporary(t) {
  const directory = createTempDirectory('pg-code-');
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  return directory;
}

describe('complete code examples', () => {
  test('plain code loads no highlighter and escapes exactly once', () => {
    assert.strictEqual(code.type, 'html');
    const prism = require.resolve('pugneum-filter-prismjs');
    const hljs = require.resolve('pugneum-filter-highlight.js');
    assert.strictEqual(require.cache[prism], undefined);
    assert.strictEqual(require.cache[hljs], undefined);
    assert.strictEqual(
      code.filter('  <b>& "quoted" #{literal}\r\n'),
      '<pre><code>&lt;b&gt;&amp; &quot;quoted&quot; #{literal}\n</code></pre>',
    );
    assert.strictEqual(require.cache[prism], undefined);
    assert.strictEqual(require.cache[hljs], undefined);
  });

  test('common indentation is removed without changing tabs or line endings', () => {
    const source = '\t  one\n\t    two\n\t\n\t  three';
    assert.strictEqual(
      parseCode(code.filter(source)).text,
      'one\n  two\n\nthree',
    );
    assert.strictEqual(
      parseCode(code.filter(source, {dedent: 'false'})).text,
      source,
    );
    assert.strictEqual(
      parseCode(code.filter('\tfirst\n  second')).text,
      '\tfirst\n  second',
    );
  });

  test('complete code accepts maintained C# and F# aliases', () => {
    const fragment = require('pugneum-filter-highlight.js');
    for (const [language, canonical, source] of [
      ['c#', 'csharp', 'class Example { static void Main() {} }'],
      ['f#', 'fsharp', 'let square x = x * x'],
      ['c++', 'cpp', 'int main() { return 0; }'],
    ]) {
      const highlighted = fragment.filter(source, {language});
      assert.strictEqual(
        highlighted,
        fragment.filter(source, {language: canonical}),
      );
      assert.match(highlighted, /class="hljs-/);
      const expected = `<pre><code class="hljs language-${language}">${highlighted}</code></pre>`;
      assert.strictEqual(
        code.filter(source, {language, engine: 'highlight.js'}),
        expected,
      );
      assert.strictEqual(
        pg.render(
          `:code(language="${language}" engine=highlight.js)\n  ${source}`,
        ),
        expected,
      );
    }
  });

  test('highlighting preserves non-breaking spaces in fragments and line wrappers', () => {
    const fragments = {
      prismjs: require('pugneum-filter-prismjs'),
      'highlight.js': require('pugneum-filter-highlight.js'),
    };
    for (const [language, source] of [
      [
        'javascript',
        'const message = "one\u00a0two";\n/* another\u00a0line */\n',
      ],
      [
        'markup',
        '<p title="one\u00a0two">three\u00a0four &amp;</p>\n<em>next\u00a0line</em>',
      ],
    ]) {
      for (const engine of ['prismjs', 'highlight.js', 'plain']) {
        const options =
          engine === 'plain'
            ? {}
            : {
                language:
                  engine === 'highlight.js' && language === 'markup'
                    ? 'xml'
                    : language,
                engine,
              };
        if (engine !== 'plain') {
          const fragment = fragments[engine].filter(source, {
            language: options.language,
          });
          assert.match(fragment, /<span class=/);
          assert.strictEqual(
            parseCode('<pre><code>' + fragment + '</code></pre>').text,
            source,
          );
        }
        for (const lines of [false, true]) {
          const html = code.filter(source, {
            ...options,
            ...(lines ? {highlight: '1'} : {}),
          });
          assert.strictEqual(parseCode(html).text, source);
          if (lines) assert.ok(parseCode(html).lines.length >= 2);
        }
      }
    }
  });

  test('line selection uses source order and preserves the last selected terminator', () => {
    const html = code.filter('zero\n  one\n  two\n  three\nlast', {
      lines: '4,2-3,3',
      highlight: '3',
    });
    const result = parseCode(html);
    assert.strictEqual(result.text, 'one\ntwo\nthree\n');
    assert.deepStrictEqual(
      result.lines.map((line) => line.number),
      [2, 3, 4],
    );
    assert.deepStrictEqual(
      result.lines.map((line) => line.attributes.class),
      ['code-line', 'code-line is-highlighted', 'code-line'],
    );
    assert.strictEqual(parseCode(code.filter('a\nb', {lines: '2'})).text, 'b');
  });

  for (const engine of ['prismjs', 'highlight.js']) {
    test(
      engine +
        ' has theme classes and preserves multiline syntax and copyable text',
      () => {
        const source = '/* first\nsecond */\nconst text = `one\ntwo`;\n';
        const html = code.filter(source, {
          language: 'JavaScript',
          engine,
          highlight: '2,4',
        });
        const {text, lines} = parseCode(html);
        assert.strictEqual(text, source);
        assert.strictEqual(lines.length, 4);
        assert.match(lines[1].text, /second/);
        assert.match(
          html,
          engine === 'prismjs'
            ? /<pre class="language-javascript"><code class="language-javascript">/
            : /<pre><code class="hljs language-javascript">/,
        );
        assert.match(
          html,
          engine === 'prismjs'
            ? /class="token comment"/
            : /class="hljs-comment"/,
        );
        assert.match(
          html,
          /data-line="2"><span class="(?:token comment|hljs-comment)">second/,
        );
      },
    );
  }

  test('title and caption are plain escaped text with optional figure structure', () => {
    assert.strictEqual(
      code.filter('x', {title: '<file.js>', caption: '*(literal) & "caption"'}),
      '<figure class="code-example"><div class="code-title">&lt;file.js&gt;</div><pre><code>x</code></pre><figcaption>*(literal) &amp; &quot;caption&quot;</figcaption></figure>',
    );
    assert.strictEqual(
      code.filter('x', {caption: ''}),
      '<figure class="code-example"><pre><code>x</code></pre><figcaption></figcaption></figure>',
    );
    assert.strictEqual(
      code.filter('x', {title: ''}),
      '<figure class="code-example"><div class="code-title"></div><pre><code>x</code></pre></figure>',
    );
    assert.strictEqual(
      code.filter('x', {title: '', caption: ''}),
      '<figure class="code-example"><div class="code-title"></div><pre><code>x</code></pre><figcaption></figcaption></figure>',
    );
  });

  test('regions support nested comment markers and original highlighted line numbers', () => {
    const source = [
      'ignored',
      '// region example',
      '  one',
      '# region inner',
      '    two',
      '# endregion inner',
      '  three',
      '// endregion example',
      'ignored',
    ].join('\n');
    const result = parseCode(
      code.filter(source, {region: 'example', highlight: '5'}),
    );
    assert.strictEqual(result.text, 'one\n  two\nthree\n');
    assert.deepStrictEqual(
      result.lines.map((line) => line.number),
      [3, 5, 7],
    );
    assert.match(result.lines[1].attributes.class, /is-highlighted/);
    for (const [opening, closing] of [
      ['<!-- region x -->', '<!-- endregion x -->'],
      ['/* region x */', '/* endregion x */'],
      ['//- region x', '//- endregion x'],
    ]) {
      assert.strictEqual(
        parseCode(code.filter(opening + '\nhello\n' + closing, {region: 'x'}))
          .text,
        'hello\n',
      );
    }
    assert.strictEqual(
      code.filter('// region x\n// endregion x', {region: 'x'}),
      '<pre><code></code></pre>',
    );
  });

  test('invalid ranges, options, and language names fail at the invocation', () => {
    for (const attributes of [
      null,
      [],
      {unknown: ''},
      {lines: ''},
      {lines: '2-1'},
      {lines: '0'},
      {lines: '2'},
      {lines: '1-'},
      {lines: '1,9007199254740992'},
      {highlight: '1,2'},
      {lines: '1', region: 'x'},
      {dedent: 'no'},
      {language: true},
      {language: '__proto__'},
      {language: 'javascript"'},
      {language: 'javascript', engine: 'other'},
      {engine: 'highlight.js'},
      {caption: true},
    ]) {
      assert.throws(
        () =>
          code.filter('a', attributes, {
            invocation: {filename: 'page.pg', line: 2, column: 3},
          }),
        (failure) => {
          assert.match(
            failure.code,
            /^PUGNEUM:INVALID_(CODE|HIGHLIGHT)_OPTION$/,
          );
          assert.strictEqual(failure.filename, 'page.pg');
          assert.strictEqual(failure.line, 2);
          return true;
        },
      );
    }
    assert.strictEqual(
      code.filter('x', Object.create({language: 'unknown'})),
      '<pre><code>x</code></pre>',
    );
  });

  test('region errors identify malformed, duplicate, and missing source regions', () => {
    for (const [source, line, message] of [
      ['// region x\na', 1, /unclosed/],
      ['// region x\na\n// endregion other', 3, /unmatched/],
      [
        '// region x\n// endregion x\n// region x\n// endregion x',
        3,
        /ambiguous/,
      ],
      ['no markers', 1, /not found/],
    ]) {
      assert.throws(
        () => code.filter(source, {region: 'x', filename: 'source.js'}),
        (failure) => {
          assert.strictEqual(failure.code, 'PUGNEUM:INVALID_CODE_REGION');
          assert.strictEqual(failure.filename, 'source.js');
          assert.strictEqual(failure.line, line);
          assert.match(failure.msg, message);
          return true;
        },
      );
    }
  });

  test('include:code reads source edits and locates region errors in the included file', (t) => {
    const directory = temporary(t);
    const filename = path.join(directory, 'source.js');
    fs.writeFileSync(
      filename,
      '// region example\n  <original>\n// endregion example\n',
    );
    const source = 'include:code(region=example) source.js';
    const options = {
      filename: path.join(directory, 'page.pg'),
      filters: {code},
      warnings: [],
    };
    assert.strictEqual(
      parseCode(pg.render(source, options)).text,
      '<original>\n',
    );
    fs.writeFileSync(
      filename,
      '// region example\n  <edited>\n// endregion example\n',
    );
    assert.strictEqual(
      parseCode(pg.render(source, options)).text,
      '<edited>\n',
    );
    fs.writeFileSync(
      filename,
      '// region example\n  <edited>\n// endregion other\n',
    );
    assert.throws(
      () => pg.render(source, options),
      (failure) =>
        failure.filename === filename &&
        failure.line === 3 &&
        /3\| \/\/ endregion other/.test(failure.message),
    );
  });

  test('empty region input points to the block directive or to the included file', (t) => {
    const directory = temporary(t);
    const filename = path.join(directory, 'page.pg');
    const included = path.join(directory, 'empty.js');
    fs.writeFileSync(included, '');
    const prefix = 'p Intro\ndiv\n  ';
    for (const name of [undefined, filename]) {
      for (const chain of ['', ':text', ':text:text'])
        assert.throws(
          () =>
            pg.render(prefix + ':code(region=demo)' + chain, {
              filename: name,
              filters: {code},
            }),
          (err) =>
            err.code === 'PUGNEUM:INVALID_CODE_REGION' &&
            err.filename === name &&
            err.line === 3 &&
            err.column === 3 &&
            err.message.includes('3|   :code(region=demo)'),
        );
    }
    assert.throws(
      () =>
        pg.render(prefix + ':code(region=demo):discard remove', {
          filename,
          filters: {code, discard: {type: 'text', filter: () => ''}},
        }),
      {
        code: 'PUGNEUM:INVALID_CODE_REGION',
        filename: '<filter code input from ' + filename + ':3:3>',
        line: 1,
        column: 1,
      },
    );
    assert.throws(
      () =>
        pg.render(prefix + 'include:code(region=demo) empty.js', {
          filename,
          filters: {code},
        }),
      {
        code: 'PUGNEUM:INVALID_CODE_REGION',
        filename: included,
        line: 1,
        column: 1,
      },
    );
  });

  test('block filter errors retain source body coordinates and literals stay literal', () => {
    assert.strictEqual(
      parseCode(
        pg.render(':code\n  *(text) #{name} <b>', {
          filters: {code},
          warnings: [],
        }),
      ).text,
      '*(text) #{name} <b>',
    );
    assert.throws(
      () =>
        pg.render(
          'div\n  :code(region=x)\n    // region x\n    hello\n    // endregion other',
          {filename: 'page.pg', filters: {code}, warnings: []},
        ),
      (failure) =>
        failure.filename === 'page.pg' &&
        failure.line === 5 &&
        failure.column === 5,
    );
  });

  test('resource bounds fail before highlighting', (t) => {
    const spy = t.mock.method(
      require('pugneum-filter-prismjs'),
      'filter',
      () => 'x',
    );
    for (const [input, options, message] of [
      ['x'.repeat(4 * 1024 * 1024 + 1), {}, /exceeds 4 MiB/],
      ['x\n'.repeat(100001), {}, /exceeds 100000 lines/],
      ['x', {lines: '1,'.repeat(2049)}, /4096 characters/],
    ])
      assert.throws(() => code.filter(input, {language: 'js', ...options}), {
        code: 'PUGNEUM:INVALID_CODE_OPTION',
        message,
      });
    assert.equal(spy.mock.callCount(), 0);
    code.filter('x', {language: 'js'});
    assert.equal(spy.mock.callCount(), 1);
  });
});
