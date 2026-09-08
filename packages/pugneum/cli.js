#!/usr/bin/env node

/* pugneum - whole directory pugneum template renderer
 *
 * MIT License
 *
 * Copyright © 2023 Matheus Afonso Martins Moreira
 *
 * Permission is hereby granted, free of charge,
 * to any person obtaining a copy of this software
 * and associated documentation files (the "Software"),
 * to deal in the Software without restriction,
 * including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense,
 * and/or sell copies of the Software,
 * and to permit persons to whom the Software is furnished to do so,
 * subject to the following conditions:
 *
 * The above copyright notice and this permission notice
 * shall be included in all copies or substantial portions
 * of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
 * EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
 * OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
 * IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 * DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
 * TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE
 * OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

const pkg = require('./package.json');

const args = process.argv.slice(2);

if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
  console.log(`pugneum v${pkg.version} — ${pkg.description}

Usage: pugneum [options]

Reads pugneum.json in the current directory to compile .pg templates
from the configured input directory into HTML in the output directory.

Options:
  -h, --help     Show this help
  -v, --version  Show version number
  --check        Check all pages and local HTML relationships without publishing
  --diagnostics=text|json  Select diagnostic output (default: text)
  --warnings-as-errors[=CODE,...]  Fail on all or selected warnings`);
  process.exit(0);
}

if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
  console.log(pkg.version);
  process.exit(0);
}

const {diagnostic, printDiagnostics} = require('./lib/diagnostics');
const {inputError, validateWarningPolicy} = require('./lib/config');
const options = {};
let format = args.includes('--diagnostics=json') ? 'json' : 'text';
let result;
try {
  for (const arg of args) {
    if (arg === '--check') options.check = true;
    else if (arg === '--warnings-as-errors') options.warningsAsErrors = true;
    else if (arg.startsWith('--warnings-as-errors='))
      options.warningsAsErrors = arg
        .slice('--warnings-as-errors='.length)
        .split(',');
    else if (arg === '--diagnostics=json' || arg === '--diagnostics=text')
      format = arg.slice('--diagnostics='.length);
    else throw inputError(`Unknown argument: ${arg}`);
  }
  validateWarningPolicy(options.warningsAsErrors);
  result = require('./lib/build')(undefined, options);
} catch (error) {
  result = {
    schemaVersion: 1,
    ok: false,
    published: false,
    exitCode: 1,
    files: [],
    diagnostics: [diagnostic(error)],
  };
}
if (format === 'json') process.stdout.write(JSON.stringify(result) + '\n');
else printDiagnostics(result.diagnostics);
process.exitCode = result.exitCode;
