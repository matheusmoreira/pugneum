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

const EXIT_CODES = {
  INVALID_INPUT: 1,
  NOT_FOUND: 2,
  PERMISSION_DENIED: 3,
  NOT_DIRECTORY: 4,
  NOT_FILE: 5,
  TEMPLATE_ERROR: 6,
  FEED_ERROR: 7,
};

const args = process.argv.slice(2);

if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
  console.log(`pugneum v${pkg.version} — ${pkg.description}

Usage: pugneum [options]

Reads pugneum.json in the current directory to compile .pg templates
from the configured input directory into HTML in the output directory.

Options:
  -h, --help     Show this help
  -v, --version  Show version number`);
  process.exit(0);
}

if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
  console.log(pkg.version);
  process.exit(0);
}

if (args.length > 0) {
  console.error(
    `Unknown argument${args.length === 1 ? '' : 's'}: ${args.join(' ')}`,
  );
  process.exit(EXIT_CODES.INVALID_INPUT);
}

const build = require('./lib/build');
const {printDiagnostics} = require('./lib/diagnostics');
const result = build();
printDiagnostics(result.diagnostics);
process.exitCode = result.exitCode;
