# pugneum-filterer

Code for processing filters in pugneum templates

## Installation

    npm install pugneum-filterer

## Usage

<!-- executable-quick-start -->

```js
var applyFilters = require('pugneum-filterer');

var ast = {
  type: 'Block',
  nodes: [
    {
      type: 'Filter',
      name: 'custom',
      attrs: [],
      block: {type: 'Block', nodes: [{type: 'Text', val: 'hello'}]},
    },
  ],
};
var filters = {
  custom: {
    type: 'html',
    filter: function (text) {
      return '<strong>' + text + '</strong>';
    },
  },
};

var output = applyFilters(ast, filters);
console.log(output.nodes[0].val); // <strong>hello</strong>
```

### `applyFilters(ast, filters, options)`

Applies filters to a pugneum abstract syntax tree, mutating it in
place and also returning it. Successful rewrites preserve the root and
invocation-node identities. Direct calls require each invocation to support the
field writes and deletions for its output type. An immutable destination raises
`INVALID_AST` before that invocation's callback runs. If a descriptor, callback,
generated parse, or later traversal fails, the filterer rolls back earlier AST
rewrites and discards unpublished generated sources so the caller can retry.
The filterer removes obsolete inputs as soon as it rewrites a node. Later
callbacks see ordinary JavaScript property lookup and assignment. On failure,
rollback restores object identities, values and property descriptors. The
enumeration order of restored keys can change, including in JSON output.
Keep the AST and its source maps unchanged while a pass runs. A callback
that freezes an invocation after the compiler has rewritten it can prevent
rollback. A callback's own side effects are outside the transaction.

The filterer processes two kinds of node.

- `Filter` nodes — block filters written as `:name`. These support
  `text`, `html` and `pugneum`.
- `RawInclude` nodes carrying filters — include filters written as
  `include:name path`. These are restricted to `text` and `html`
  types. A chain such as `include:a:b path` applies right-to-left:
  the rightmost filter (`b`) wraps the file contents first, then `a`
  wraps that result.

```js
output = applyFilters(ast, filters, {filterOptions: {custom: {opt: 'x'}}});
```

`options` is an optional object. Per-filter options are read from
`options.filterOptions`, an object whose keys are filter names and
whose values are objects merged into the attributes passed to that
filter. Only each option object's own enumerable properties are copied;
arrays, primitives, `null`, and collection objects are rejected with
`INVALID_FILTER_OPTIONS` instead of being coerced into attributes.
(Top-level option keys are never passed to filters.) The
`options.warnings` array, if provided, collects warnings raised while
re-lexing `pugneum`-type filter output.

`options.compilationLimits` creates a local compilation budget;
`options.compilationContext` accepts the shared context created by
`pugneum-error`. Filters charge input validation/traversal, callback
invocations, active generated-filter depth, generated strings, generated AST
work, nested rendering, and warnings. A self or mutual generated-filter cycle
throws `FILTER_CYCLE`; an active chain beyond `filterDepth` throws
`FILTER_DEPTH_EXCEEDED`. Reusing the same filter after an earlier invocation
has completed is allowed.

`options.mixinContext`, when applying the filterer to an AST fragment rather
than a complete document, is an outermost-to-innermost array containing `def`
and `call`. Generated `pugneum` inherits that context and the filter
invocation's AST ancestry. This keeps variables,
anonymous blocks, and `given` subject to the same lexical rules whether they
are written inline or generated inside a mixin.

The callback's second argument is assembled in a fixed precedence order:
template attributes, then `filterOptions[name]`, then the reserved `filename`
field. For a block filter, `filename` is the invocation's source filename. For
an include filter, it is the included file's full path. User attributes and
per-filter options cannot override this reserved value.

The optional third callback argument is an immutable source-context object.
Its `invocation` member identifies the filter token with `filename`, `line`,
`column`, and `source`. For an indented block filter, `body` carries the same
fields for the first line and column of the callback's string input. Context is
kept separate from the attributes object, so existing enumeration and option
precedence remain unchanged.

An identity string filter preserves the input's body origin through nesting.
When a transformation, typed escaping, or structured serialization changes the
input, `body` instead identifies a synthetic filter-input source at line 1,
column 1, with the complete callback input as `source`. Those coordinates never
refer to the original template. A blockless invocation has no body origin.

`filters` is an object mapping names to filter descriptor objects:

```js
{
  custom: {
    type: 'html',
    filter: function(text, options) {
      return 'filtered' + text;
    },

    binary: false
  }
}
```

`custom` is the name of the filter as written in the pugneum template.
Every key maps a name to an object describing the filter of that name.
Descriptors are read once before execution. `filter` must be callable and
`binary`, when present, must be a boolean; malformed or accessor-throwing
descriptors fail with `INVALID_FILTER_DESCRIPTOR` at the invocation.

Every filter must declare a `type` property:

- `text` — plain text output, HTML-escaped by the filterer
- `html` — raw HTML output, passed through as-is
- `pugneum` — Pugneum source output, re-lexed/re-parsed into AST nodes

All three types require a string. A non-string result raises
`INVALID_FILTER_OUTPUT`. The former `syntax` type raises `INVALID_FILTER_TYPE`
before the callback runs. To generate document structure, return Pugneum
source. If you need to work directly with nodes, transform the AST between
compiler stages.

Two identity filters are bundled: `:text` declares plain text, and `:verbatim`
declares HTML. Both work with block and include syntax. Use `:text` to display
literal examples: HTML characters are escaped at the output boundary, and
Pugneum shorthands inside its body are not interpreted. A caller-supplied filter
with either name overrides the bundled descriptor.

The filterer retains that type at every nested or include-filter edge. A
`text` result remains unescaped across a following `text` filter and is escaped
exactly once when it crosses into `html`/structured output or reaches the final
document. An `html` result stays raw across `html`; if a later `text` filter
returns it as text, that final text promise escapes it. Mixed authored and
generated body segments retain separate types, so crossing an edge never
escapes an unrelated authored segment or double-encodes an earlier text stage.
Chained include filters use the identical four `text`/`html` transition rules.

### `require('pugneum-filterer/escape-text')`

HTML-producing filters that need a literal-text fallback can use the same
escaping boundary as `text` filters without loading the filterer pipeline:

```js
var escapeText = require('pugneum-filterer/escape-text');

escapeText('<code title="example">&');
// &lt;code title=&quot;example&quot;&gt;&amp;
```

The helper requires a string and escapes `&`, `<`, `>`, and `"`. It deliberately
does not escape apostrophes, which are ordinary characters in HTML text nodes.

### Generated markup

The parser and the `pugneum-walker` schema validate generated Pugneum before
insertion. The combined document must fit the AST depth limit. Generated
named blocks must belong to a mixin definition or call.

```js
var filters = {
  heading: {type: 'pugneum', filter: () => 'h2 Notes'},
};
```

### Pipeline phase

The normal facade runs the relevant phases in this order:

```text
load and assemble -> apply filters -> resolve links/footnotes/TOC -> render
```

A top-level `pugneum` result stays structured, so references,
footnotes, and TOC nodes it emits participate in the later document-wide
resolution pass. Loading and template assembly have already finished, which is
why generated include, extends, raw-include, file-reference, include-filter,
and yield nodes are rejected at the filter invocation.

Each `pugneum` result receives a deterministic synthetic source name that also
identifies its filter invocation. Later errors and warnings use the generated
text with its generated line and column, rather than pairing those coordinates
with an unrelated caller line. The synthetic name retains the caller filename
and invocation location so the origin remains visible.

### Source text and diagnostics

The filterer reads authored source text from `options.sources`. The map may
be frozen. Generated text belongs to the document. Two compilations can use
the same input map without writing generated entries into it or changing
each other's diagnostics. A later pass on the same AST keeps the earlier
generated text.

After a successful pass, `applyFilters.sources(ast)` returns the retained map
or `undefined` if there is none. Treat it as read-only. Read it again after a
later pass since the compiler can replace it. Application metadata keeps its
own references. Use the callback's third argument for source locations while
filtering.

`link.resolve` and the renderer read retained sources automatically. A file
recorded by the loader always keeps its filename. If that name is also in
use for generated output, the compiler assigns the generated text a separate
name. This applies even when an earlier render loaded the file or a nested
render uses its callback's filename.

To replace a diagnostic excerpt deliberately, pass a plain `options.sources`
map to the next stage with the generated filename as an own key. Explicit
empty strings and nonenumerable keys work too. Registry accessors retain
their original receiver and run only when needed. Changing an excerpt
leaves the compiled template and its rendered output unchanged.

Warnings from parsing generated text or rendering a nested body count
toward the diagnostics limit immediately. The filterer sends them to the
collector in order when that pass ends, including on failure. This lets
the collector see each generated source under its final filename. A nested
render has its own pass, so its warnings can arrive before those of the
enclosing filter.

### Nested and binary filters

Nested block filters such as `:outer:inner` run from the inside out. A structured
inner result is serialized to HTML before the outer callback runs, regardless
of the outer filter's declared result type. That structure-to-string boundary
precedes document-wide resolution. If the inner result still contains a
reference, footnote, or TOC construct, filtering stops with a located
`UNSUPPORTED_FILTER_CONSTRUCT` error; the outer callback is not invoked. Keep
document-global constructs in a structured result that remains in the AST
until the later resolve phase.

Early serialization also cannot use an enclosing mixin's variables, anonymous
block, `given`, or named slots. Such a dependency produces
`UNSUPPORTED_FILTER_CONSTRUCT` at the dependent construct; keep the result
structured until mixin expansion. A self-contained generated mixin definition
and its calls can still be serialized together.

If `binary` is specified as true on the rightmost (innermost) include filter,
that callback receives the exact raw file `Buffer` (`file.raw`) instead of
decoded text. The loader keeps the decoded view lazy, so an all-binary initial
read does not allocate a second UTF-8 representation. Non-binary initial input
normalizes LF, CRLF, and CR line endings to LF. Every include filter must return
a string, including the binary filter; each outer filter consumes that
preceding string result. A `binary` flag on an outer filter does not select the
file bytes again. The flag is ignored for `:name` block filters, whose input is
always the filter body text.

If filtering fails, the pass restores a loader attachment's lazy text getter
and the previous diagnostic source entry. A retry reads the attachment's
current bytes. Binary input mutations are rolled back in place. If a binary
callback transferred the backing store, the loader
attachment receives a replacement `Buffer`. JavaScript permanently detaches
previous views when a buffer is transferred. To keep a separately held view
or an immutable caller-supplied attachment usable after a transfer, transfer
a copy such as `Uint8Array.from(input).buffer`.

```js
var binaryFilter = {
  type: 'html',
  binary: true,
  filter: function (raw) {
    if (!Buffer.isBuffer(raw)) throw new TypeError('expected file bytes');
    return raw.toString('base64');
  },
};
```

The built-in `verbatim` filter passes text through unchanged.
It is always available without any configuration.

When a filter is used in a pugneum template but is not present
in the custom filters map or built-in filters, the filterer will
require a package named `pugneum-filter-${name}` which is expected
to return the filter descriptor object. If not found, the result
is `UNKNOWN_FILTER`. Resolution is probed separately from loading: if the
package is present but one of its dependencies is missing, or its initialization
throws, that load error is preserved rather than being mislabeled as absence.

A callback-thrown diagnostic whose code begins with `PUGNEUM:` is preserved.
Other callback failures, including primitive and otherwise unprintable thrown
values, become `FILTER_ERROR` diagnostics with the invocation's filename,
source frame, and original value as `cause`.

## License

  MIT
