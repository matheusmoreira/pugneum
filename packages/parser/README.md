# pugneum-parser

The pugneum parser transforms an array of tokens into an abstract syntax tree.

## Installation

Install the parser and the lexer used by the source-to-AST example below:

    npm install pugneum-parser pugneum-lexer

The parser installs `pugneum-lexer` for the token readers it uses inside
inline expressions. Installing `pugneum-parser` alone is sufficient for a
consumer that supplies token arrays.

## Usage

```js
var parse = require('pugneum-parser');
```

### `parse(tokens, options)`

Convert pugneum tokens into an abstract syntax tree (AST).

`options` can contain the following properties:

 - `filename` (string): pugneum file name; included in AST nodes and used in
   error handling. When omitted, the parser inherits the token stream's one
   consistent `loc.filename`
 - `source` (string): pugneum source code before tokenization; used in error handling
 - `warnings` (array): shared mutable sink for warnings from inline expressions
 - `mixinContext` (`Array<'def' | 'call'>`): lexical context inherited by a
   fragment parse, ordered outermost to innermost. Pipeline stages use this
   when included or generated source will be inserted into an existing mixin;
   omit it for a complete standalone document

```js
const lex = require('pugneum-lexer');

let filename = 'my-file.pg';
let source = 'div(data-foo="bar")';
let tokens = lex(source, {filename});

let ast = parse(tokens, {filename, source});

console.log(JSON.stringify(ast, null, '  '))
```

```json
{
  "type": "Block",
  "nodes": [
    {
      "type": "Tag",
      "name": "div",
      "block": {
        "type": "Block",
        "nodes": [],
        "line": 1,
        "filename": "my-file.pg"
      },
      "attrs": [
        {
          "name": "data-foo",
          "val": "bar",
          "line": 1,
          "column": 5,
          "filename": "my-file.pg"
        }
      ],
      "attributeBlocks": [],
      "isInline": false,
      "line": 1,
      "column": 1,
      "filename": "my-file.pg"
    }
  ],
  "line": 0,
  "filename": "my-file.pg"
}
```

### Input contract

Pass a flat array of tokens from `pugneum-lexer` (token stream v2) or an
already expanded stream (v1). Each token needs a string `type` and a
`loc.start` with one-based safe-integer `line` and `column` numbers.
Structural boundary tokens must balance and one `eos` must end the array.
An `inline-source` token requires a string `val` without CR or LF.
`options` may be omitted, set to `null`, or supplied as a non-array object.
Other values throw a `TypeError`.

The parser validates that `tokens` is an array, but it does not revalidate the
lexer's complete structural balance. It does validate every token's object
shape, string `type`, one-based safe-integer `loc.start`, and optional string
`loc.filename`, and requires exactly one `eos` as the final token. Every token
must carry the same filename value, including consistently carrying none. A
malformed or mixed-filename hand-built stream throws a stable, indexed
`TypeError` before parsing; a complete stream that violates the parser grammar
throws the coded diagnostic documented below. Use the lexer contract when
another producer needs to construct compatible tokens.

Current lexer streams delimit footnote definitions with `start-footnote-def`
and `end-footnote-def`. For compatibility with older hand-built streams, the
parser also accepts the former `footnote-def-start` and `footnote-def-end`
spellings.

### Inline grammar

A lexer span preserves the original text. The parser finds the end of each
group as it reads the line. The table filter uses the same rules to split
rows. A pipe inside an inline group belongs to the group.

For `p @[guide Read me](title="Go")`, the tag and final `eos` surround a
single `inline-source` token whose `val` is `@[guide Read me](title="Go")`.
The parser builds a `ReferenceLink` named `guide` with a `Text("Read me")`
child in its `block` and a `title` attribute with value `Go`. The same rule
produces `ReferenceImage` for `![...]` and `FootnoteRef` for `^[...]`.
Footnote names use `[A-Za-z0-9_-]+`. Immediate links and images need a
nonempty URL. A link without an explicit label displays its decoded URL as
literal text.

The parser reads each link or image name as plain text through the first
space, tab or unescaped `]`. A folded line break contributes one space.
Only `\]` and `\\` decode in a name. For example, `@[doc@[x]` names
`doc@[x`, while `@[doc@[x\]]` names `doc@[x]`. Definitions use literal
names. Token locations span the authored spelling.

In inline prose and reference image alternatives, `\@[`, `\![` and `\^[`
consume only their own three source characters. Each prints the sigil
and bracket. Escape a literal `]` in a label or a literal `)` in a
parenthesized group separately. A following expression keeps its own
delimiters and diagnostics. Code, URLs and abbreviation titles retain
their own field rules.

An abbreviation's visible term supports inline children. When the term is
quoted, only a matching quote outside those children ends it. In
`?("#(+show("hello"))" greeting)`, the call owns its argument quotes.
The title after the term remains data.

- `parse.expandInline(tokens, options)` exposes the expanded sequence used to
  build the AST. For the link above the span becomes `start-ref-link` with
  `val: "guide"`, `text` with `val: "Read me"`, `end-ref-link`, then the
  three attribute tokens. It preserves source order and physical locations,
  even across folded lines. Synthetic structure can have zero width. The
  original array and existing tokens may be reused. Treat them as read-only.
  Feeding an expanded array to `parse` skips the expansion step.
- `parse.isEscapedBracketOpener(source, start)` checks for `\@[`, `\![` or
  `\^[` at a zero-based UTF-16 offset. Pass the cursor at a backslash
  after consuming any preceding pairs. A match consumes three source
  characters and opens no group.
- `parse.scanInlineGroup(source, start)` returns the zero-based UTF-16 offset
  past one shorthand and any attached attributes. It returns `-1` for an
  invalid opener or incomplete group. Use `lex.isInlineStart` to distinguish
  those cases. This helper locates a span. Full parsing still checks the
  enclosing syntax.
- `parse.escapeInlineInterpolations(source)` protects live interpolation
  markers in generated prose, resources, attributes and call arguments.
  It preserves reference identifiers, attribute names and other inline
  markup. It quotes call arguments when needed to keep their literal value.
  A malformed marker such as `#{x1}` keeps its spelling in a URL or image
  alternative. At a tag head the generator introduces literal text with
  `|` and no extra space. For example, `?(#(b#{v}) title)` becomes
  `?(#(b|\#{v}) title)` so the tag stays inside the abbreviation word.
- `parse.prepareInlineText(source)` prepares literal interpolation text for a
  generator such as the table filter. Its `text` equals the result of
  `parse.escapeInlineInterpolations(source)`. The returned object's
  `scanInlineGroup(start)` scans that generated spelling. Both the start and
  returned end are UTF-16 offsets in the original source. For example,
  `*(#{(}x)|y)` becomes `*(\#{(}x)|y)` and the group ends after the final
  parenthesis. The pipe stays inside the strong element.
  When a malformed marker would hide a syntax error, the parser protects
  the punctuation responsible. In `#{!(} *(ok) !() )` the middle group
  is complete, but the earlier `!(` could still absorb the invalid image.
  Preparation produces `\#{!\(} *(ok) !() )` so the image error survives.
  Complete children within a marker keep their own delimiters, including
  quotes in attached attributes. `scanProtectedMarker(start)` returns the
  original offset after a protected marker at `start`, or `-1` elsewhere.
  This lets a generator skip the marker without opening another group.

### AST contract (v1)

The parser returns a `Block` root. The tables below describe fields emitted by
the parser itself; later pipeline stages may deliberately extend these nodes.
Except for `Block`, every node has these location fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | `string` | Node discriminator. |
| `line` | `number` | One-based start line. |
| `column` | `number` | One-based start column. |
| `filename` | `string \| undefined` | `options.filename` when supplied; otherwise the token stream's consistent `loc.filename`. |

Locations identify starts only. Parser AST nodes have no end location and no
`loc` wrapper. A `Block` has `line` and `filename` but no `column`; the root
uses line `0`, while nested blocks use the line of their opening or owning
construct.

#### Nodes

Fields in this table are in addition to the location fields above unless the
row says otherwise. A field is always present unless marked optional.

| Node | Parser-owned fields |
| --- | --- |
| `Block` | `nodes: Node[]`, `line: number`, `filename: string \| undefined`; no `column`; optional `isFootnoteBody: true` |
| `Text` | `val: string`; optional `isFootnoteSeparator: true` |
| `Tag` | `name: string`, `block: Block`, `attrs: Attribute[]`, `attributeBlocks: []`, `isInline: boolean`, optional `textOnly: true` |
| `InterpolatedTag` | `expr: string`, `block: Block`, `attrs: Attribute[]`, `attributeBlocks: []`, `isInline: false`, optional `textOnly: true` |
| `Comment` | `val: string`, `buffer: boolean` |
| `BlockComment` | `val: string`, `buffer: boolean`, `block: Block` |
| `Filter` | `name: string`, `attrs: Attribute[]`, `block: Block` |
| `IncludeFilter` | `name: string`, `attrs: Attribute[]` |
| `Extends` | `file: FileReference` |
| `Include` | `file: FileReference`, `block: Block` |
| `RawInclude` | `file: FileReference`, `filters: IncludeFilter[]` |
| `FileReference` | `path: string` |
| `NamedBlock` | `name: string`, `mode: "replace" \| "append" \| "prepend"`, `nodes: Node[]` |
| `MixinBlock` | Location fields only. |
| `Given` | `name: string`, `block: Block` |
| `Variable` | `name: string` |
| `YieldBlock` | Location fields only. |
| `References` | `definitions: ReferenceDefinition[]` |
| `ReferenceLink` | `name: string`, `block: Block`, `attrs: Attribute[]` |
| `ReferenceImage` | `name: string`, `block: Block`, `attrs: Attribute[]` |
| `FootnoteRef` | `name: string` |
| `Footnotes` | `definitions: FootnoteDefinition[]` |
| `Toc` | Location fields only. |
| `Mixin` | Discriminated definition/call fields described below. |

`Text.val` is nonempty in parser output. Zero-length lexer boundary fragments
are discarded, while explicit structural separators such as preserved text
block newlines remain ordinary `Text` nodes. A footnote definition's `Block`
has `isFootnoteBody: true`; its physical line joins are `Text(" ")` nodes with
`isFootnoteSeparator: true`. Those joins remain semantic boundaries until the
renderer resolves nullable mixin variables, so they never become leading or
terminal output.

The parser retains `InterpolatedTag` support for compatible token producers
that emit a direct `interpolation` token. The parser expands ordinary
inline expressions from `inline-source` into paired interpolation tokens.

#### Supporting records

These records do not have a `type` discriminator:

| Record | Fields |
| --- | --- |
| `Attribute` | `name: string`, `val: string \| true`, `line: number`, `column: number`, `filename: string \| undefined` |
| `MixinParameter` | `name: string`, optional `default: string`; definition parameters only |
| `ReferenceDefinition` | `name: string`, `url: string`, `defaultText: string \| null`, `line: number`, `column: number`, `filename: string \| undefined` |
| `FootnoteDefinition` | `name: string`, `block: Block`, `line: number`, `column: number`, `filename: string \| undefined` |

HTML attribute identity is ASCII-case-insensitive. The parser preserves an
attribute's authored spelling except that every `class` case variant is
canonicalized to `class`, so repeated class contributions keep the documented
merge behavior. Other repeated names are rejected. Reference-link attributes
cannot supply `href`, and reference-image attributes cannot supply `src` or
`alt`, because reference resolution owns those values. Filter option names are
a separate, case-sensitive namespace.

#### Mixin and control fields

A `Mixin` definition has `name: string`, `args: MixinParameter[]`,
`block: Block`, `call: false`, `usesNamedBlocks: boolean`, and
`usesUnnamedBlock: boolean`. A `Mixin` call has `name: string`,
`args: string[]`, `block: Block | null`, `call: true`, `attrs: []`,
`attributeBlocks: []`, and optional `textOnly: true`. The call's `block` is
`null` when it has no body or inline content. Calls accept arguments and a
body. Only an element can receive HTML attributes.

`attributeBlocks` is a reserved downstream compatibility slot and is always an
empty array at the parser boundary. `isInline` is the parser's context-free,
name-only HTML phrasing-content classification. It uses ASCII-case-insensitive
identity while `name` retains its authored spelling; it does not validate the
attribute or ancestry conditions that apply to some HTML content categories.
The complete built-in table is: `a`, `abbr`, `area`, `audio`, `b`, `bdi`,
`bdo`, `br`, `button`, `canvas`, `cite`, `code`, `data`, `datalist`, `del`,
`dfn`, `em`, `embed`, `i`, `iframe`, `img`, `input`, `ins`, `kbd`, `label`,
`link`, `map`, `mark`, `math`, `meta`, `meter`, `noscript`, `object`, `output`,
`picture`, `progress`, `q`, `ruby`, `s`, `samp`, `script`, `select`,
`selectedcontent`, `slot`, `small`, `span`, `strong`, `sub`, `sup`, `svg`,
`template`, `textarea`, `time`, `u`, `var`, `video`, and `wbr`. Other names,
including custom and direct interpolated tags, receive `false` because the
parser cannot infer their content model from a built-in name table.
`textOnly` is absent unless immediate dot/pipeless syntax sets it to `true`.
The two `uses*Block` flags inspect a mixin definition's own body and stop at
nested mixins. The parser does not emit downstream fields such as `selfClosing`
or a loaded `FileReference.ast`.

The only parser-emitted `null` values are an empty mixin call's `block` and a
reference definition without `defaultText`. Optional fields are absent rather
than set to `undefined`; `filename` is always present, but its value is
`undefined` when neither the options nor token stream supplies one.

### Errors and limits

Supported token streams that violate parser grammar throw Pugneum diagnostics.
Their `code` values and conditions are:

| Code | Condition |
| --- | --- |
| `PUGNEUM:BLOCK_OUTSIDE_MIXIN` | An anonymous mixin block appears outside a mixin. |
| `PUGNEUM:DUPLICATE_ATTRIBUTE` | A non-class, non-`id` HTML attribute name is repeated under ASCII-case-insensitive comparison, including a resolver-owned reference attribute. |
| `PUGNEUM:DUPLICATE_FILTER_OPTION` | A block or include filter repeats an exact option name. |
| `PUGNEUM:DUPLICATE_ID` | An `id` is repeated under ASCII-case-insensitive comparison, using shorthand, a parenthesized attribute, or both. |
| `PUGNEUM:DUPLICATE_MIXIN_PARAMETER` | A mixin declaration repeats an exact parameter name. |
| `PUGNEUM:GIVEN_OUTSIDE_MIXIN` | `given` is outside a mixin definition or inside a mixin call body. |
| `PUGNEUM:INVALID_ABBR` | The quoted term in an abbreviation is incomplete. |
| `PUGNEUM:INVALID_FOOTNOTE_REF` | A footnote reference has a missing or invalid identifier. |
| `PUGNEUM:INVALID_IMAGE` | An image has an empty source or an incomplete quoted source. |
| `PUGNEUM:INVALID_LINK` | A link has an empty URL or an incomplete quoted URL. |
| `PUGNEUM:INVALID_REF_IMAGE` | A reference image has no identifier. |
| `PUGNEUM:INVALID_REF_LINK` | A reference link has no identifier. |
| `PUGNEUM:INVALID_TOKEN` | A well-formed token is not valid in the current grammar position. |
| `PUGNEUM:MIXIN_WITHOUT_BODY` | A mixin definition has no indented body. |
| `PUGNEUM:MULTIPLE_ATTRIBUTES` | A tag has more than one parenthesized attribute block. |
| `PUGNEUM:NESTING_TOO_DEEP` | Expression parsing would exceed 256 nested dispatches. |
| `PUGNEUM:NO_END_BRACKET` | An inline construct or attribute list is missing its closing delimiter. |
| `PUGNEUM:RAW_INCLUDE_BLOCK` | A raw include has an indented block. |
| `PUGNEUM:RESERVED_FILTER_OPTION` | A filter uses the infrastructure-owned `filename` option. |
| `PUGNEUM:UNSUPPORTED_MIXIN_CALL_ATTRIBUTES` | A class, ID or attribute list follows a mixin call. |
| `PUGNEUM:VARIABLE_OUTSIDE_MIXIN` | A mixin variable appears outside a mixin definition. |

Coded diagnostics use the current token's start location, the resolved filename
(explicit option or inherited token filename), and `options.source`.
The fixed parser nesting limit is 256. Inline expansion reserves one level
for the containing expression and accepts up to 255 nested inline elements.
Token readers inside expressions may also report lexical diagnostics.
Invalid API argument types and malformed streams are not grammar diagnostics.
Callers must not rely on them having a `PUGNEUM:*` code.

## License

  MIT
