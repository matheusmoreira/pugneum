# pugneum-linker

Link multiple pugneum ASTs together using include/extends

## Installation

    npm install pugneum-linker

Node.js 22 or newer is required.

## Usage

```js
var link = require('pugneum-linker');
```

### `link(ast, options)`

Assemble inclusion and inheritance, then resolve document-level references,
footnotes, table-of-contents nodes, and structured-AST lints. Pass in a fresh mutable
tree with one node per position. Use the returned root for the next stage.
Discard the tree after a failure and restart from source.

Use ordinary own enumerable data properties for syntax fields on nodes and
records. When copying syntax for mixins, yields and inherited blocks, the
linker skips inherited and non-enumerable fields. Keep application metadata
separate from syntax fields.

The linker doesn't read the file system to resolve
and parse included and extended files.
Thus, the main AST must already have the ASTs
of the included and extended files embedded
in the `FileReference` nodes.
`pugneum-loader` is designed to do that.

If the tree contains filters, apply them after assembly. This lets resolution
see the final text of headings and reference labels.

To run the full pipeline example, install each stage it imports.

    npm install pugneum-lexer pugneum-parser pugneum-loader pugneum-linker pugneum-filterer pugneum-renderer

<!-- executable-staged-example -->

```js
var lex = require('pugneum-lexer');
var parse = require('pugneum-parser');
var load = require('pugneum-loader');
var link = require('pugneum-linker');
var filter = require('pugneum-filterer');
var render = require('pugneum-renderer');

var source = 'p\n  :message\n    world';
var options = {
  lex: lex,
  parse: parse,
  source: source,
  filters: {
    message: {
      type: 'text',
      filter: function (text, attrs) { return attrs.prefix + text; },
    },
  },
  filterOptions: {message: {prefix: 'Hello '}},
};
var loaded = load(parse(lex(source, options), options), options);

var assembled = link.assemble(loaded, options);
var filtered = filter(assembled, options.filters, options);
var resolved = link.resolve(filtered, options);
console.log(render(resolved)); // <p>Hello world</p>
```

`link(ast, options)` combines assembly and resolution for already-filtered
trees or trees with no filters. `link.assemble(ast, options)` performs only
inheritance and inclusion. `link.resolve(ast, options)` handles document-wide
resolution and linting. Both `link()` and `link.resolve()` first expand mixin
calls into independent AST instances. Expansion records references to
footnotes in first-use order.
Each reached note can add more references to that same list.
The linker checks IDs and missing image alternatives once on the resolved tree.

Each public linker call checks its input tree once, including dependencies.
Calling `link.assemble` and `link.resolve` separately also checks the intermediate
tree on entry to `link.resolve`. That check can reject a tree over 512 edges
deep even when expanding a mixin would bring it back under the limit.
Internal passes work on that tree in place. Repeated yields, inheritance
slots, and mixin calls get independent syntax. Keep application data outside
the AST.

`options` can contain the following properties:

- `sources` (object): a map from filename to that file's Pugneum source string,
  used to attach source context (`±3` lines and a caret) to diagnostics. This is
  normally populated by `pugneum-loader`. For the entry file, scalar `source`
  and `filename` options are also used as a fallback.
- `warnings` (array): an extensible array that receives non-fatal diagnostics.
  If omitted, the linker establishes `options.warnings`; therefore a frozen
  options object must supply its own warnings array.
- `maxLinkDepth` (number): a safe integer from `0` through `256`, defaulting to
  `256`. Each `extends` or template `include` adds one level to the same chain.
  A limit of `0` still permits literal and filtered file includes. The linker
  reports failure at the edge that would exceed the limit.
- `compilationLimits` (object) or `compilationContext` (created by
  `pugneum-error`): a local budget or a shared build-wide budget. Linking
  charges AST validation, repeated syntax, copied
  binary bytes, and mixin invocations. Every yield receives a separately
  charged copy. Use `materializedNodes` to limit the total work of repeated copies.

### Inheritance blocks

A replace-mode `block name` in document structure declares an inheritance slot.
`block append name` and `block prepend name` modify an existing declared slot;
an append/prepend occurrence alone does not create a slot that descendants can
override. Validation and composition use this same effective-slot model.
Root contributions apply in authored order. Nested blocks in a contribution's
body remain declarations at their inserted positions; they are not additional
global overrides. Later root contributions target the current live occurrences,
including those replaced or added by an earlier outer contribution. A nested
same-name wrapper is not another target, but its differently named descendants
remain available for customization.

Named blocks inside mixin declarations or calls belong to that mixin and are
never template-inheritance targets. Put the inheritance block outside the mixin
call, then invoke or fill the mixin inside the overriding block when both
features are needed. An extending root may contain inheritance blocks, mixin
declarations, and document-global `references` declarations.

### Diagnostics

The linker throws `PUGNEUM:`-coded errors (e.g. `UNDEFINED_REFERENCE`,
`DUPLICATE_REFERENCE`, `UNDEFINED_FOOTNOTE`, `DUPLICATE_FOOTNOTE`,
`UNEXPECTED_BLOCK`, `LINK_DEPTH_EXCEEDED`, `MISSING_YIELD`) for fatal problems,
and pushes the following non-fatal warnings into `options.warnings`:

 - `DUPLICATE_ID` — two elements share the same `id`.
 - `IMG_WITHOUT_ALT` — an `img` has no `alt` attribute.
 - `UNUSED_REFERENCE` — a `references` entry is defined but never used.
 - `UNUSED_FOOTNOTE` — a `footnotes` entry is defined but never referenced.
 - `EMPTY_TOC` — a `toc` produced nothing (no headings with an explicit `id`).
 - `UNUSED_MIXIN` — an entry-file mixin declaration is never called. Each
   declaration is tracked separately, including redefinitions of the same name.
   Included library declarations are excluded.

HTML tag and attribute names used by these lints and by table-of-contents
discovery have ASCII-case-insensitive identity. Their authored spelling in the
AST is preserved.

These checks read the structured tree. HTML filter output is opaque to the
linker. Use the site checker to inspect final HTML, including filter output.

The linker also resolves:

 - **Reference links/images** — `@[name]` and `![name]` nodes are
   resolved against a `references` block. Definitions can include
   optional default display text: `name url Default Text`.
- **Footnotes** — `^[name]` nodes are resolved against a `footnotes` block.
  Names may contain only ASCII letters, digits, `-`, and `_`. Reachable nested
  references are numbered in first-discovery order, then the linker generates
  a `<section role="doc-endnotes">` with DPUB-ARIA roles. Preferred IDs use
  `footnote-<name>` and `footnote-reference-<name>` (with numbered references
  for repeated uses). Author IDs are reserved first; collisions receive the
  first free numeric suffix, starting at `-2`. Forward links and backlinks
  always use the allocated IDs. `DUPLICATE_ID` still reports duplicate author
  IDs; generating a footnote does not create a collision with an existing ID.
- **Table of contents** — `toc` nodes are replaced with a
  `<nav role="doc-toc">` containing nested `<ol>` lists. Optional `Toc.attrs`
  are applied to the navigation. The generated `role` and `aria-label` are
  reserved. Headings without
  an `id` are omitted. With `toc`, each participating heading's `id` must
  be a nonempty string using the reference-name alphabet of Unicode letters
  with combining marks, decimal digits and `-`, `_`, `.`, `/` or `+`.
  Invalid targets raise `PUGNEUM:INVALID_TOC_ID` at the heading. The rule
  applies only to generated TOC targets. Other HTML IDs remain unchanged.
  The linker reads labels directly from the tree. It includes literal text,
  image alternatives, plain-text footnote numbers and a space for each
  HTML `br`. It skips stored content. HTML `noscript` fallback content stays in the page
  but contributes neither TOC entries nor label text.
  An empty label uses the heading ID. An HTML filter
  contributing to a label raises `PUGNEUM:HTML_FILTER_IN_TOC` at the filter.
  Other headings can contain HTML filters. No HTML parser is required.

### Scope of references and footnotes

Resolution uses the assembled tree after inheritance, includes, filters and
mixin expansion. File boundaries have no effect on scope. Named links and
images (`@[name]`, `![name]`) share a document-wide `references` namespace.
Duplicate names raise `DUPLICATE_REFERENCE`. Missing names raise
`UNDEFINED_REFERENCE`. Filters return text or HTML. Table cells are literal.

Each HTML `template` has its own heading list. A local `toc` uses only that
fragment's eligible headings, including headings from its reached endnotes.
The page excludes template contents from its TOC and live ID/image diagnostics.
The template element's own ID belongs to its parent. Foreign elements named
`template` keep their namespace semantics. HTML integration points can start
new scopes. HTML text-only elements such as `iframe`, `script`, `style`,
`title` and `textarea` keep their contents outside live heading and
diagnostic checks. Markers in text-only elements
and HTML `noscript` retain their numbers and forward links. The list skips
backlinks to those markers.

A page and each HTML template may each declare one `footnotes` block.
Duplicate blocks or names in the same scope raise `DUPLICATE_FOOTNOTES_BLOCK`
or `DUPLICATE_FOOTNOTE`. A template without a block inherits the nearest
enclosing list. A local block, including an empty one, owns all references in
its scope regardless of declaration order. Missing names in that list raise
`UNDEFINED_FOOTNOTE`.

Each list numbers notes in first-use order. An inherited reference counts
toward that order and produces a forward link only, since an enclosing list
cannot link back into stored content. Locally generated IDs use a prefix such
as `template-1-` and avoid author IDs on the page and in the same fragment.
When inserting multiple copies of the same fragment, the caller must make
IDs unique and rewrite links to match.

`textarea` and `textarea.` process inline syntax. Generated anchors become
text in the control, so the list omits the backlink. Escape the
marker as `\^[name]` or use `textarea!` for literal body content. The lexer
treats `!` blocks and `script.` bodies as literal input.

`BlockComment` descendants are outside document resolution because the
renderer serializes a buffered body into one HTML comment string (and discards
an unbuffered body). Headings, IDs, images, references, footnotes, and `toc`
inside either form therefore do not create live navigation, endnotes, usage, or
lint facts. A buffered reference keeps only its local label/alt text, a footnote
reference remains readable literal `^[name]` text, and declarations/`toc` emit
nothing inside the comment.

A mixin invoked inside a buffered comment exposes the slots that can render
in that comment. A reference-image label contributes its alternative text.
Children of a footnote marker contribute no heading text, document references
or mixin slots.

An unused footnote definition is discarded content. Its reference links and
reference declarations do not participate in resolution or mark global
definitions as used. When a footnote is reached from the document—or
transitively from another reached footnote—its definition body joins the same
document-global reference namespace and is resolved normally.

Mixin calls are instantiated before this document-global pass. An unused
declaration contributes no IDs, headings, references, footnotes, images, or
lints; each rendered call contributes an independent instance; and only caller
content consumed by a named or unnamed slot participates. Parameter values are
resolved while lowering, including values used by heading IDs, visible TOC
text, attributes, reachable footnote bodies, and deferred reference URLs.
Deferred footnote bodies capture the visible mixin declaration environment at
registration. A helper declared while rendering one reached footnote is local
to that evaluation, including declarations supplied through caller slots.

The linker limits nested mixin calls to 256. It also limits active expansion
to 512 levels, including nested calls, default blocks, tags and text.
Siblings reuse the same depth. A deeper expansion stops at the offending
node with `PUGNEUM:NESTING_TOO_DEEP`, even if its final HTML would be shallow.

A bare `block` receives only unnamed content. The linker records the named
`block` and `given` sites it reaches while expanding each call. It reports
`UNEXPECTED_NAMED_BLOCK` at any supplied name it never reaches. A slot in
a footnote counts only if the document uses that footnote. The linker checks
those calls after expanding all referenced footnotes.

To forward a named slot, make both names explicit.

```pugneum
mixin card
  h2
    block title

mixin article
  +card
    block title
      block heading
        | Untitled

+article
  block heading
    | Introduction
```

Here `article` accepts `heading` and supplies it to `card` as `title`.
This renders `<h2>Introduction</h2>`.

## License

  MIT
