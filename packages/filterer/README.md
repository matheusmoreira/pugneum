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

A filter descriptor has a `type` and a synchronous `filter(input, attrs, context)`
method. Return a string. Use `text` for literal text or `html` for trusted
markup. Filter results never enter the parser. A block contains literal text
or nested filters. A `text` result is escaped exactly once on the way into an
HTML filter or the document. An `html` result stays raw until a later filter
explicitly treats it as text. HTML filters can use
`require('pugneum-filterer/escape-text')` to escape literal content.

The supplied `filters` object takes precedence over the built-ins `text`
and `verbatim` and installed `pugneum-filter-<name>` packages.
`options.filterOptions[name]` overrides inline attributes. The compiler
sets `attrs.filename` to the input file. The read-only `context.invocation`
points to the filter in the template. `context.body`, when available,
locates the input to a block filter or the generated text passed along an
include chain. When an earlier filter changes the input, use the generated
filename, source and coordinates in `context.body`. The chain starts from
the attachment's current contents at `attrs.filename`.

Chained includes such as `include:outer:inner example.txt` run from right
to left. The innermost filter can declare `binary: true` for a Buffer.
Otherwise, the first input is decoded text with normalized newlines.
Subsequent filters receive strings.

Use `options.filename`, `options.source` and `options.sources` to supply
diagnostic context. Set `options.compilationLimits` to bound `filterDepth`,
`filterInvocations` and `generatedBytes` or pass `options.compilationContext`
to share limits with the other stages.
