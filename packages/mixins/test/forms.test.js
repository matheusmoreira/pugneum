'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {describe, test} = require('node:test');
const pg = require('pugneum');
const {createRenderer} = require('./helpers');

const field = createRenderer('form-field.pg');
const skip = createRenderer('skip-link.pg');

describe('navigation and form authoring helpers', () => {
  test('skip link defaults to main and supports a localized rich label', () => {
    assert.strictEqual(
      skip('+skip-link'),
      '<a class="skip-link" href="#main">Skip to content</a>',
    );
    assert.strictEqual(
      skip("+skip-link(conteudo 'Ir para conteúdo')"),
      '<a class="skip-link" href="#conteudo">Ir para conteúdo</a>',
    );
    assert.strictEqual(
      skip(
        '+skip-link(article Ignored)\n  block label\n    | Skip to *(article)',
      ),
      '<a class="skip-link" href="#article">Skip to <strong>article</strong></a>',
    );
  });

  test('field labels and descriptions use explicit IDs and rich named slots', () => {
    assert.strictEqual(
      field(
        '+form-field(email Ignored)\n  block label\n    | Your *(email)\n  input#email(type=email name=email aria-describedby="email-hint email-error" aria-invalid=true required)\n  block hint\n    | Use your @(https://example.com work) address.\n  block error\n    | Enter a valid address.',
      ),
      '<div class="form-field"><label for="email">Your <strong>email</strong></label><input id="email" type="email" name="email" aria-describedby="email-hint email-error" aria-invalid="true" required><div class="form-hint" id="email-hint">Use your <a href="https://example.com">work</a> address.</div><div class="form-error" id="email-error">Enter a valid address.</div></div>',
    );
  });

  test('omitted descriptions have no wrappers, while explicit empty slots do', () => {
    assert.strictEqual(
      field('+form-field(name Name)\n  input#name'),
      '<div class="form-field"><label for="name">Name</label><input id="name"></div>',
    );
    assert.strictEqual(
      field(
        '+form-field(name Name)\n  input#name\n  block hint\n  block error',
      ),
      '<div class="form-field"><label for="name">Name</label><input id="name"><div class="form-hint" id="name-hint"></div><div class="form-error" id="name-error"></div></div>',
    );
  });

  test('two fields and a skip target pass complete-site relationship checks', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-form-'));
    t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
    for (const name of ['form-field.pg', 'skip-link.pg'])
      fs.copyFileSync(
        path.join(__dirname, '..', name),
        path.join(directory, '_' + name),
      );
    fs.writeFileSync(
      path.join(directory, 'index.pg'),
      'include _form-field.pg\ninclude _skip-link.pg\n+skip-link\nmain#main(tabindex="-1")\n  form\n    +form-field(email Email)\n      input#email(type=email aria-describedby=email-hint)\n      block hint\n        | Your work address.\n    +form-field(message Message)\n      textarea#message(aria-describedby=message-error aria-invalid=true)\n      block error\n        | Please include a message.',
    );
    const result = pg.build(
      {
        inputDirectory: directory,
        exclude: ['_*.pg'],
        outputDirectory: path.join(directory, 'site'),
        checks: true,
      },
      {check: true},
    );
    assert.strictEqual(result.ok, true, JSON.stringify(result.diagnostics));
    assert.deepStrictEqual(result.diagnostics, []);
  });
});
