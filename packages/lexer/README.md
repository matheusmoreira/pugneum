# pugneum-lexer

This module is responsible for transforming a pugneum string into an array of tokens.

## Installation

    npm install pugneum-lexer

## Usage

```js
var lex = require('pugneum-lexer');
```

### `lex(str, options)`

Convert pugneum string to array of tokens.

`str` must be a string. `options` may be omitted or `null`; any supplied value
must otherwise be a non-array object. Invalid public arguments fail before
lexing with a stable argument error.

`options` can contain the following properties:

 - `filename` (string): name of the pugneum file; used in error reporting.
 - `warnings` (array): optional shared sink for non-fatal diagnostics. The lexer
   pushes warning objects (as produced by `pugneum-error`'s `warning()`) into this
   array — for example when a typographic "smart" quote is used where a straight
   attribute delimiter was expected. Pass the same array to the parser
   to collect warnings inside inline expressions. Without a sink the
   corresponding stage discards its warnings.

```js
console.log(JSON.stringify(lex('div(data-foo="bar")\n  p Hello', {filename: 'my-file.pg'}), null, 2))
```

```json
[
  {
    "type": "tag",
    "loc": {
      "start": { "line": 1, "column": 1 },
      "filename": "my-file.pg",
      "end": { "line": 1, "column": 4 }
    },
    "val": "div"
  },
  {
    "type": "start-attributes",
    "loc": {
      "start": { "line": 1, "column": 4 },
      "filename": "my-file.pg",
      "end": { "line": 1, "column": 5 }
    }
  },
  {
    "type": "attribute",
    "loc": {
      "start": { "line": 1, "column": 5 },
      "filename": "my-file.pg",
      "end": { "line": 1, "column": 19 }
    },
    "name": "data-foo",
    "val": "bar"
  },
  {
    "type": "end-attributes",
    "loc": {
      "start": { "line": 1, "column": 19 },
      "filename": "my-file.pg",
      "end": { "line": 1, "column": 20 }
    }
  },
  {
    "type": "indent",
    "loc": {
      "start": { "line": 2, "column": 1 },
      "filename": "my-file.pg",
      "end": { "line": 2, "column": 3 }
    },
    "val": 2
  },
  {
    "type": "tag",
    "loc": {
      "start": { "line": 2, "column": 3 },
      "filename": "my-file.pg",
      "end": { "line": 2, "column": 4 }
    },
    "val": "p"
  },
  {
    "type": "text",
    "loc": {
      "start": { "line": 2, "column": 5 },
      "filename": "my-file.pg",
      "end": { "line": 2, "column": 10 }
    },
    "val": "Hello"
  },
  {
    "type": "outdent",
    "loc": {
      "start": { "line": 2, "column": 10 },
      "filename": "my-file.pg",
      "end": { "line": 2, "column": 10 }
    }
  },
  {
    "type": "eos",
    "loc": {
      "start": { "line": 2, "column": 10 },
      "filename": "my-file.pg",
      "end": { "line": 2, "column": 10 }
    }
  }
]
```

### Token stream contract (v3)

`lex()` returns a flat array of tokens. Every token has a string `type` and a
`loc` object containing `start`, `end`, and the supplied `filename` (or
`undefined` when none was supplied). Token-specific fields such as `val`,
`name`, or `args` are added where applicable. Lines and columns are one-based,
and `loc.end` is end-exclusive. Locations always refer to the normalized
physical input, remain in source order, and stay within physical source bounds.

A successful stream has these balance and termination guarantees:

- `indent` and `outdent` tokens balance without an underflow.
- Each `start-attributes`, `start-pipeless-text`, and `start-footnote-def`
  token has a matching, properly nested `end-*` token.
- Exactly one zero-width `eos` token terminates the array. Empty input therefore
  returns an array containing only `eos`.

A `doctype` token represents the `doctype html` directive. It has no `val`.
A `text` token carries literal characters without HTML escaping. An explicit empty text line
keeps its empty token. An `inline-source` token carries one physical span of
prose in its string `val`, including escapes, possible markup, and adjacent
text. Its `loc` covers the entire span. A pipeless block keeps separate
physical lines and `newline` tokens. The parser decides where each reference,
label, and following expression ends and which line breaks belong to a group.

The pipeless markers `.` and `!` produce `dot` and `bang` tokens respectively.
The body of a `bang` block or `script.` uses literal `text` tokens for all
lines, even when they contain inline syntax.

For example, `p @[guide Read me]` produces three tokens.

| Type | Value | Columns on line 1 |
| --- | --- | --- |
| `tag` | `p` | 1 to 2 |
| `inline-source` | `@[guide Read me]` | 3 to 19 |
| `eos` | | 19 to 19 |

Pass this array to `parse(tokens, options)` as usual. Tools that consume
expanded tokens can call `parse.expandInline(tokens, options)` from
`pugneum-parser`. The parser reports malformed inline syntax, including
unclosed references. Pass `options.source` to include the original lines in
diagnostics.

Use ASCII spaces for indentation and separators. Physical line breaks are
also allowed between attributes and mixin arguments. A tab in the grammar
raises `PUGNEUM:INVALID_TAB`. Other invisible spacing raises
`PUGNEUM:NON_ASCII_WHITESPACE`. Text, quoted values and literal filter
bodies preserve tabs and Unicode.

Mixin call arguments use the same ASCII separators. After a quoted argument,
an adjacent argument without a separator raises `PUGNEUM:INVALID_MIXIN_ARGUMENT`
at the first character of the adjacent argument.

Every `tag` token value begins with an ASCII letter. Bare names use ASCII
letters, digits and underscores, plus internal hyphens and colons. The
keyword-escape backslash uses the same rules. Single and double quotes allow
literal dots, Unicode and trailing hyphens. Whitespace, NUL, `/` and `>`
are forbidden. The token span includes both quotes, and the value contains
only the decoded name. These rules also apply inside `#(...)`.

A filter attached to `toc`, `footnotes`, `references`, `yield` or anonymous
`block` raises `PUGNEUM:FILTER_ON_DIRECTIVE`. Quote a literal tag such as
`"toc:text"`. The `toc` token may be followed by an attribute list.
`include:code` and other include filters retain their filter syntax.

### Source coordinates

Token columns count one-based UTF-16 source units. A leading document BOM is
ignored as syntax but retained in source coordinates, so the first visible
character on that line has column 2. Mapped inline tokens use the same authored
coordinate space.

Use `parse.scanInlineGroup` from `pugneum-parser` to locate a complete inline
group in authored source.

## License

  MIT
