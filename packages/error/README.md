# pugneum-error

Shared error and warning diagnostic factories used by Pugneum's lexer, parser,
loader, linker, renderer, and plugins.

## Installation

```sh
npm install pugneum-error
```

## Usage

```js
var pugneumError = require('pugneum-error');
```

### `error(code, message, options)`

Creates an `Error` instance with a Pugneum diagnostic code and optional source
location.

- `code` is a required code without the `PUGNEUM:` prefix. The returned
  diagnostic adds the prefix.
- `message` is the unformatted, human-readable explanation. It is converted to
  a string once; an omitted message becomes the empty string, and a value whose
  string conversion throws becomes `[unprintable diagnostic message]`.
- `options` is optional (and may be `null`). It can contain `filename`, `line`,
  `column`, `byteOffset`, and `source`. Each option is read once. `filename`
  must be a non-empty string, and `source` must be a string. An empty string is
  retained as the source value but means that source context is unavailable.
- `line` and `column` are normalized to one-based safe integers. Numbers,
  numeric strings, and safely representable BigInts are accepted; malformed,
  fractional, non-positive, non-finite, and unsafe values become `undefined`.
  A column is unavailable when its line is unavailable.
  Source columns count UTF-16 code units, as JavaScript string indexes do,
  rather than Unicode code points, UTF-8 bytes, or terminal display cells.
- `byteOffset` is an optional zero-based byte position. It accepts the same
  numeric forms but permits zero; malformed, negative, fractional, and unsafe
  values become `undefined`.

The returned error has these public fields:

- `code`: the prefixed code, such as `PUGNEUM:MY_CODE`;
- `severity`: `error`;
- `msg`: the normalized, unformatted message string;
- `message`: the standard `Error` message, formatted with any available
  filename, location, and source excerpt;
- `line`, `column`, `byteOffset`, and `filename`: the normalized location
  values;
- `source`: the normalized raw source string as a non-enumerable property;
- `toJSON()`: the versioned serialization described below.

The normalized, unformatted explanation is stored in `err.msg` because
`err.message` contains the formatted diagnostic intended for display.

For example, in `p 😀中X`, `X` is at column 6 (`source[5]`) and zero-based
UTF-8 byte offset 9. Its terminal position depends on the display widths of the
preceding characters. Lexer tokens, parser/loader locations, and plugin source
locations use the same UTF-16 column units. A leading BOM remains part of the
source coordinate space, so the first visible character has column 2; the
lexer ignores that BOM as syntax. See the
[loader's decoding contract](../loader/README.md#loaddecodesourcevalue-filename)
for raw byte offsets and the [lexer contract](../lexer/README.md#source-coordinates)
for token locations. Consumers that use zero-based positions subtract one from
`line` and `column`; they should not convert columns to code-point counts.

Formatted diagnostics use one line model for LF, CRLF, and CR source. Tabs are
expanded to eight-column stops, wide and combining Unicode characters use
terminal display-cell widths, and the line-number gutter remains aligned across
decimal boundaries. Text-default symbols such as © occupy one cell; default or
explicit emoji presentation occupies two. Combining and default-ignorable
characters add no cells. Terminal controls in filenames, source excerpts, and
messages are rendered as visible escapes. Source lines are shown through a
bounded 120-cell excerpt; displayed filenames and messages are likewise bounded
and use `…` to mark truncation. The full normalized `msg`, `filename`, and
`source` fields remain available to programmatic consumers.

```js
var pugneumError = require('pugneum-error');

var err = pugneumError('MY_CODE', 'My message', {
  line: 3,
  column: 2,
  filename: 'myfile.pg',
  source: 'foo\nbar\nbaz',
});

console.error(err.code); // PUGNEUM:MY_CODE
throw err;
```

### `error.warning(code, message, options)`

Creates a nonthrowing diagnostic with the same code, location, source,
formatted `message`, and `toJSON()` contract as `error()`. The result is a plain
object, not an `Error` instance: it has no `Error` stack and the factory neither
throws nor logs it. Its `severity` is `warning`. Callers decide how to collect
or report warnings.

```js
var pugneumError = require('pugneum-error');
var warnings = [];

warnings.push(
  pugneumError.warning('DEPRECATED_SYNTAX', 'Use the new syntax', {
    filename: 'page.pg',
    line: 4,
    column: 7,
  }),
);
```

Keeping warnings as plain values lets a compiler collect several diagnostics
without interrupting the build. The live and serialized `severity` fields
preserve whether a value came from `error()` or `error.warning()`.

### `error.createCompilationContext(limits?)`

Creates the shared, synchronous work budget used by Pugneum's loader,
filterer, linker, renderer, facade, CLI, and feed generator. A context is
cumulative: pass the same instance through every stage and every page in one
build so a sequence of individually small operations cannot evade the total.

`limits` is an optional object containing exact overrides. Unknown keys and
values that are not non-negative safe integers throw `TypeError`. Omitted keys
use these generous local-build defaults, also exported as the frozen
`error.DEFAULT_COMPILATION_LIMITS` object:

| Resource | Default | Charged work |
| --- | ---: | --- |
| `sourceBytes` | 67,108,864 | Entry, dependency, feed, and copied asset input bytes; rendered HTML re-read by output checks |
| `dependencyFiles` | 4,096 | Followed include/extends edges, including cache hits |
| `astNodes` | 2,000,000 | AST validation, traversal, collection entries, and output-checker DOM nodes |
| `materializedNodes` | 1,000,000 | Owned, inherited, yielded, and mixin-expanded copies |
| `filterInvocations` | 10,000 | Filter callback calls |
| `filterDepth` | 64 | Nested block or include filters |
| `generatedBytes` | 67,108,864 | Filter strings and repeated binary input |
| `mixinInvocations` | 100,000 | Mixin calls during linking |
| `diagnostics` | 10,000 | Attempted warning insertions and output-check diagnostics, including checker errors |
| `feedEntries` | 10,000 | Discovered feed entries |
| `outputBytes` | 268,435,456 | Rendered HTML, serialized Atom/RSS and copied assets |

```js
var pugneumError = require('pugneum-error');

var compilation = pugneumError.createCompilationContext({
  sourceBytes: 8 * 1024 * 1024,
  outputBytes: 32 * 1024 * 1024,
});

compilation.charge('sourceBytes', 1200, {filename: 'page.pg'});
console.log(compilation.remaining('sourceBytes'));
console.log(compilation.snapshot());
```

`charge(resource, amount, location?, detail?)` consumes work atomically.
`assertWithin(resource, attempted, location?, detail?)` checks a prospective
absolute amount without consuming it. `limit(resource)`, `remaining(resource)`,
and `snapshot()` expose immutable numeric state.

`error.collectWarnings(options, run)` calls the stage with an empty
warning array. On return or failure it appends each warning to the caller’s
collector. `error.recordWarning(options, warning)` charges the diagnostics
budget before appending a warning, so a later deduplication cannot hide work.
`error.isWarningCollector(value)` checks for an extensible array with a
writable length.

Exceeding a limit throws a located
`PUGNEUM:COMPILATION_LIMIT_EXCEEDED` diagnostic with enumerable `resource`,
`attempted`, and `limit` fields. JSON preserves these fields in `details`.
Work already completed remains charged; create a new context to begin a separate
build.

### `error.getCompilationContext(options?)`

Returns `options.compilationContext` after validating that it came from
`createCompilationContext()`, or creates a context from
`options.compilationLimits`. Supplying both is an error. This helper lets
individual pipeline packages accept the same two option forms without
silently starting a fresh budget.

### `error.clearSourceCache()`

Clears the bounded internal source-line index used to format repeated
diagnostics efficiently. Long-lived compilers should call this after a
synchronous compilation finishes so completed work does not retain source text.
Clearing changes only formatter performance; existing diagnostic values and
future formatted output are unchanged. The `pugneum` facade does this after
every successful or failed render.

## Serialization

Both diagnostic shapes implement a versioned `toJSON()` record. The current
schema is `schemaVersion: 2`, also exported as
`error.DIAGNOSTIC_JSON_VERSION`. Its stable shape is:

```js
{
  schemaVersion: 2,
  code: diagnostic.code,
  severity: diagnostic.severity, // "error" or "warning"
  message: diagnostic.msg, // short, unformatted explanation
  displayMessage: diagnostic.message, // formatted display text
  location: {
    filename: diagnostic.filename,
    line: diagnostic.line,
    column: diagnostic.column,
    byteOffset: diagnostic.byteOffset, // present only when available
  },
}
```

For `PUGNEUM:COMPILATION_LIMIT_EXCEEDED`, the record also contains a fresh
`details` object with the resource name and numeric attempted and allowed amounts:

```js
details: {resource: 'astNodes', attempted: 3, limit: 2}
```

These values survive both `toJSON()` and `JSON.stringify()`, including the
explicit source-bearing form. Ordinary diagnostics omit `details`; arbitrary
properties attached to an error are not serialized. Version 2 adds this structured
payload; consumers should read it instead of parsing the message.

`JSON.stringify()` uses that method and, following normal JSON behavior, omits
location members whose values are `undefined`; `byteOffset` is added only when
available. Accepted BigInt coordinates have already been normalized to
JSON-safe numbers. Default JSON omits the raw
`source` and an error `stack`; the bounded, terminal-safe formatted text is
already present as `displayMessage`.

The live diagnostic still exposes its original `source`, but that property is
non-enumerable. Object spread and default object inspection therefore do not
copy or print the full input document accidentally. A trusted caller that
deliberately needs raw source can opt in explicitly:

```js
var recordWithSource = diagnostic.toJSON({includeSource: true});
```

Do not use the source-bearing form for untrusted telemetry or remote logs: it
can contain the complete authored document, not merely the bounded excerpt in
`displayMessage`. `JSON.stringify(diagnostic)` always uses the safe default;
JavaScript's property-key argument to `toJSON` never enables source export.

## License

MIT
