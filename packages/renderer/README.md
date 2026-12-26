# pugneum-renderer

Renders pugneum abstract syntax trees into HTML.

The renderer requires Node.js 22 or newer.

## Installation

Install only the renderer when your application already supplies a
renderer-ready AST:

    npm install pugneum-renderer

For ordinary source-to-HTML compilation, install the facade that owns the
complete pipeline:

    npm install pugneum

To run the deliberately limited direct-render example below, install its lexer
and parser too:

    npm install pugneum-renderer pugneum-parser pugneum-lexer

## Usage

Use the facade for general templates, especially ones containing includes,
inheritance, filters, mixins, references, footnotes, or a table of contents:

```js
var pugneum = require('pugneum');

let html = pugneum.render('p Hello, world!');
//=> '<p>Hello, world!</p>'
```

Use this package directly only when the input is already renderer-ready:

```js
var render = require('pugneum-renderer');
```

### `render(ast, options)`

Compile the given pugneum abstract syntax tree,
rendering it into an HTML string. Use plain syntax records with stable data
fields. The renderer reads each node’s original filename, line and column.

`ast` must be a renderer-ready pugneum abstract syntax tree. The complete
source pipeline used by the `pugneum` facade is:

`lex` -> `parse` -> `load` -> `link.assemble` -> `filter` -> `link.resolve` -> `render`

Each pre-render stage removes or rewrites node families the renderer does not
consume:

| Required work before render | Node types |
| --- | --- |
| Direct renderer | `Block`, `BlockComment`, `Comment`, `Doctype`, `Html`, `NamedBlock`, `Tag`, `Text`, `YieldBlock` |
| Load and assemble files/templates | `Extends`, `Include`, `RawInclude`, `FileReference` |
| Apply filters | `Filter`, `IncludeFilter`, and a filtered `RawInclude` |
| Resolve after filtering | `Mixin`, `MixinBlock`, `Given`, `Variable`, `References`, `ReferenceLink`, `ReferenceImage`, `Footnotes`, `FootnoteRef`, `Toc` |

Direct rendering of parser output is safe only when the entire tree contains
nodes from the `Direct renderer` row and satisfies their normal structural
requirements. Attribute values must also be final. In an attribute, the linker
turns `\#{name}` into literal `#{name}`. The renderer alone preserves the backslash.

The `link.resolve()` step handles mixins, variables, references, footnotes and
the TOC. Prefer the `pugneum` facade for general source templates. The example
below contains only `Block`, `Tag`, and `Text` nodes with final values.

Before emitting bytes, the renderer iteratively validates the complete direct
AST against `pugneum-walker`'s schema and 512-edge structural-depth ceiling.
Malformed, cyclic, over-deep, or unknown-node trees fail with a located
`PUGNEUM:INVALID_AST` instead of reaching recursive dispatch as a raw native
error. Established specialized diagnostics such as `INVALID_TAG_NAME` and
`UNKNOWN_BLOCK_MODE` remain specialized.

`Tag.name` is the decoded name, including any literal dots or Unicode
characters from quoted names. It must begin with an ASCII letter and cannot
contain whitespace, NUL, `/` or `>`. The renderer checks direct AST input
and throws a located `PUGNEUM:INVALID_TAG_NAME` for malformed names.

```js
var lex = require('pugneum-lexer');
var parse = require('pugneum-parser');
var render = require('pugneum-renderer');

let html = render(parse(lex('p Hello, world!')));
//=> '<p>Hello, world!</p>'
```

### Output and trust model

Use trusted templates and filters. The renderer escapes `&`, `<` and `>` in
literal `Text` nodes, keeping their physical newlines. When an HTML `pre`
or `textarea` starts with a literal newline, the renderer writes an extra
LF for the HTML parser to consume. Text inside HTML
`script` and `style` is code and passes through unchanged. In SVG the same
names follow foreign content rules, so text still receives HTML escaping.
An `Html` node carries trusted output from an HTML filter. Its `val` goes
directly into the document. A `Doctype` node emits `<!DOCTYPE html>`.

String attribute values are final, including any literal `#{name}` text. The
renderer double-quotes them and escapes `&` as `&amp;` and `"` as `&quot;`; `<` and `>` remain
literal because they are valid inside a quoted HTML attribute. Boolean
attributes use the value `true` and render without `="..."`. Other attribute
value types are outside the renderer contract.

Buffered `Comment` and `BlockComment` nodes render one HTML comment envelope.
The renderer makes forbidden comment byte patterns safe by separating repeated
hyphens and padding disallowed leading or trailing characters. Unbuffered
comments produce no output, and unbuffered block descendants are not evaluated.
Buffered comment text retains literal angle brackets, ampersands and newlines.

HTML void-element identity is ASCII-case-insensitive, while output retains the
tag name's authored spelling. Only void elements in the HTML namespace reject
substantive content, using `PUGNEUM:VOID_ELEMENT_WITH_CONTENT`; whitespace-only
source formatting is ignored. Empty common shapes inside `svg` retain compact
` />` spelling, but SVG elements with children use explicit end tags. Children
of SVG `foreignObject`, `desc`, and `title` return to HTML parsing, and a nested
`svg` enters SVG again. SVG-like names outside SVG are ordinary paired HTML
elements. Because HTML has no self-closing custom elements, a direct AST
`selfClosing` flag never suppresses the end tag of a non-void HTML element.

Class attributes are coalesced with the same HTML identity: string
contributions are space-joined into one canonical `class="..."`, and a lone
valueless contribution is preserved as `class`. Repeated non-class attributes
raise `PUGNEUM:DUPLICATE_ID` or `PUGNEUM:DUPLICATE_ATTRIBUTE` at the
second occurrence. Attribute names use ASCII case-insensitive comparison.

### `options`

- `filename` — a fallback filename for diagnostics.
- `source` / `sources` — source text used to attach ±3 lines of
  context to thrown errors. `sources` is a
  map keyed by filename (populated by the loader); `source` is the
  single-source fallback.
- `compilationLimits` / `compilationContext` — a local limit override object or
  the build-wide context created by `pugneum-error`. Direct-AST validation,
  rendered AST visits and UTF-8 output bytes consume
  the shared budget.

Located template/AST diagnostics throw `Error` instances whose `code` begins
with `PUGNEUM:` and which carry available `filename`, `line`, `column`, and
source context. Invalid public argument types throw `TypeError`.

## License

  MIT
