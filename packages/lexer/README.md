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

### Token stream contract (v2)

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

A `text` token carries plain or literal content. An explicit empty text line
keeps its empty token. An `inline-source` token carries one physical span of
prose in its string `val`, including escapes, possible markup, and adjacent
text. Its `loc` covers the entire span. A pipeless block keeps separate
physical lines and `newline` tokens. The parser decides where each reference,
label, and following expression ends and which line breaks belong to a group.
For example, `p @[guide Read me]` produces three tokens.

| Type | Value | Columns on line 1 |
| --- | --- | --- |
| `tag` | `p` | 1 to 2 |
| `inline-source` | `@[guide Read me]` | 3 to 19 |
| `eos` | | 19 to 19 |

Pass this array to `parse(tokens, options)` as usual. Tools that consume
the v1 expanded tokens can call `parse.expandInline(tokens, options)` from
`pugneum-parser`. The parser reports malformed inline syntax, including
unclosed references. Pass `options.source` to include the original lines in
diagnostics.

Structural whitespace is ASCII space, tab, or a physical line break.
Non-ASCII whitespace at a grammar boundary—including before, between, or
around attributes—throws `PUGNEUM:NON_ASCII_WHITESPACE`; the same code points
remain ordinary data inside text and quoted attribute values.

Mixin call arguments use the same ASCII separators. After a quoted argument,
an adjacent argument without a separator raises `PUGNEUM:INVALID_MIXIN_ARGUMENT`
at the first character of the adjacent argument.

Every `tag` token value begins with an ASCII letter. Later characters may be
ASCII letters, digits, underscores, hyphens, or colons. Hyphen and colon runs
are allowed internally; names end in a letter, digit, or underscore. The same rule applies inside `#(...)` and after
the keyword-escape backslash. A digit- or underscore-led candidate throws the
located `PUGNEUM:INVALID_TAG_NAME` diagnostic.

### Source coordinates

Token columns count one-based UTF-16 source units. A leading document BOM is
ignored as syntax but retained in source coordinates, so the first visible
character on that line has column 2. Mapped inline tokens use the same authored
coordinate space.

### Generated-source grammar helpers

The following helpers expose lexical rules to source generators.

- `lex.isInlineStart(source, start)` recognizes a two-character shorthand opener
  at a zero-based UTF-16 offset. Use `parse.scanInlineGroup` from
  `pugneum-parser` to find the end of the construct.
- `lex.isValidAttributeName(name)` reports whether `name` is one complete HTML
  attribute-name token accepted by the lexer.
- `lex.isUnquotedAttributeName(name)` additionally checks whether that complete
  name can be emitted unquoted in a Pugneum attribute group, including its bracket
  nesting and delimiter rules. Balanced brackets do not themselves require quotes.
- `lex.scanExpressionGroup(source, start)` scans a `(` at the zero-based
  `start` offset with the lexer's attribute/expression rules. It returns the
  offset just past the matching `)`, or `-1` when the offset is not an opener or
  the group is incomplete. Parentheses nest, quotes protect parentheses, and a
  backslash escapes the next byte only inside a quoted value.
- `lex.hasLiveInterpolation(source)` reports whether generated source contains
  a live `#{` opener. An even-length run of preceding backslashes leaves an
  opener live; an odd-length run escapes it.
- `lex.escapeLiveInterpolations(source)` inserts one backslash before each live
  `#{` opener. It is idempotent and is the supported way for source generators
  to preserve literal interpolation text through re-lexing, including inside
  inline code spans.

The former `lex.scanInlineGroup` and `lex.escapeInlineInterpolations` helpers
now live on `parse` in `pugneum-parser`. They use the same grammar as the
source-to-AST path.

## License

  MIT
