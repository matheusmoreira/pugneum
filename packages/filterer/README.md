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
rewrites and source registrations so the caller can inspect or retry the pass.
The filterer removes obsolete inputs as soon as it rewrites a node. Later
callbacks see ordinary JavaScript property lookup and assignment. On failure,
rollback restores object identities, values and property descriptors. The
enumeration order of restored keys can change, including in JSON output.
Callbacks must leave the compiler's writes reversible, as described below.

The filterer processes two kinds of node.

- `Filter` nodes — block filters written as `:name`. All four filter
  types (`text`, `html`, `pugneum`, `syntax`) are allowed.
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
and `call`. Both `pugneum` source output and direct `syntax` output inherit that
context plus the filter invocation's AST ancestry. This keeps variables,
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
- `syntax` — direct AST node array, inserted into the tree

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

Both structured forms pass through the versioned `pugneum-walker` AST schema
before insertion. The graph must be a single-owner, acyclic tree, cannot reuse
a node already owned by the surrounding document, and cannot make the complete
document deeper than the parser can produce. A generated node cannot introduce
`include`, `extends`, raw-include, file-reference, include-filter, or `yield`
work because loading and template assembly have already run. A `NamedBlock`
remains valid only when it belongs to a generated mixin definition or call.
Invalid shape is reported as `INVALID_FILTER_OUTPUT`; a construct owned by an
earlier phase is reported as `UNSUPPORTED_FILTER_CONSTRUCT`. Missing
node, attribute, mixin parameter, and definition locations in `syntax` output
inherit the filter invocation's filename, line, and column. Frozen records
receive this information on an owned copy. Application metadata retains its
property descriptors and aliases.

When a source map or origin table is replaced, direct aliases in own data
properties and visible native stacks on a retained root or invocation follow
the replacement. This includes mutable syntax transferred in place. The
filterer follows nested metadata aliases within its private syntax copies
and leaves other caller-owned metadata alone.

The filterer updates native stacks without writing to an external prototype.
For inherited storage it can insert a private prototype in the chain.
On a non-extensible receiver the update requires evidence that the
stack belongs to the receiver, such as a capture made during copying or
verified in a previous pass. If the caller captures a stack after copying
and immediately prevents extensions, the filterer may be unable to establish
ownership without formatting an unrelated prototype stack. In that case
filtering raises `INVALID_AST` and rolls the pass back.

```js
{
  custom: {
    type: 'html',
    filter: function(text, options) {
      return '<strong>' + text + '</strong>';
    }
  }
}
```

### Pipeline phase and nested filters

The normal facade runs the relevant phases in this order:

```text
load and assemble -> apply filters -> resolve links/footnotes/TOC -> render
```

A top-level `pugneum` or `syntax` result stays structured, so references,
footnotes, and TOC nodes it emits participate in the later document-wide
resolution pass. Loading and template assembly have already finished, which is
why generated include, extends, raw-include, file-reference, include-filter,
and yield nodes are rejected at the filter invocation.

Each `pugneum` result receives a deterministic synthetic source name that also
identifies its filter invocation. Later errors and warnings use the generated
text with its generated line and column, rather than pairing those coordinates
with an unrelated caller line. The synthetic name retains the caller filename
and invocation location so the origin remains visible.

The returned AST retains its source registry. `link.resolve` and the renderer
read it automatically, including when filtering received no `options.sources`
or a frozen options object or source map. Explicit downstream `options.sources`
entries override retained entries, including nonenumerable own filename keys
and explicit empty strings. Registry accessors retain their original receiver
and are evaluated only when their source is needed. `filter.sources(ast)` returns the retained
map for other consumers (or `undefined` when no generated sources were added).
Filters can read and edit generated source entries during the pass. A failed
pass restores the AST and rolls back the compiler's writes to caller-owned
registries. For rollback to work, callbacks must leave those writes reversible.
For example, freezing or sealing a registry after an earlier filter added entries
makes them permanent. Cleanup still reports the original filter error.
Passing a registry that is already frozen is supported. The compiler can use
a copy from the first write.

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
