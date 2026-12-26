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

Run this stage once on an assembled document and pass its return value
to the linker for resolution. The stage can replace nodes in place.
If any filter fails, discard the tree and start again from source.
Omitting `filters` or passing `undefined` selects an empty registry. Otherwise
the stage requires a non-null, non-array object and throws `TypeError` for
other types. Supply descriptors as own properties, such as the named exports
of an ES module.

A filter descriptor has a `type` and a synchronous `filter(input, attrs, context)`
method. Return a string. Use `text` for literal text or `html` for trusted
markup. Filter results never enter the parser. A block contains literal text
or nested filters. A `text` result is escaped exactly once when it enters
an HTML filter. An `html` result stays raw unless an outer `text` filter
turns it back into literal text. HTML filters can use
`require('pugneum-filterer/escape-text')` to escape literal content.

The outermost result becomes a `Text` or `Html` node with the returned
string as `val`. The renderer escapes `Text` in ordinary HTML text positions
and preserves `Html` as markup.

The supplied `filters` object takes precedence over the bundled `text`
filter and installed `pugneum-filter-<name>` packages.
`options.filterOptions[name]` overrides inline attributes. The compiler
sets `attrs.filename` to the input file. The read-only `context.invocation`
points to the filter in the template. `context.body`, when available,
locates the input to a block filter or the generated text passed along an
include chain. When an earlier filter changes the input or an inline filter
spans multiple folded lines, use the generated filename, source and coordinates
in `context.body`. An unchanged empty block has only its invocation location. The chain starts from
the attachment's current contents at `attrs.filename`.

Chained includes such as `include:outer:inner example.txt` run from right
to left. The innermost filter can declare `binary: true` for a Buffer.
Otherwise, the first input is decoded text with normalized newlines.
Subsequent filters receive strings.

Use `options.filename`, `options.source` and `options.sources` to supply
diagnostic context. Set `options.compilationLimits` to bound `filterDepth`,
`filterInvocations` and `generatedBytes` or pass `options.compilationContext`
to share limits with the other stages.
