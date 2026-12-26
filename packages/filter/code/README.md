# pugneum-filter-code

Complete static code examples, optionally selected from maintained source files.
Produces escaped `<pre><code>` HTML; no browser JavaScript is required.

## Installation

    npm install pugneum-filter-code

Plain code needs no highlighter. For syntax coloring, also install
`pugneum-filter-prismjs` (the default engine) or `pugneum-filter-highlight.js`.
Include the corresponding highlighter theme stylesheet in your page.

```pugneum
:code(language=javascript title="hello.js" caption="A minimal program.")
  console.log('hello');

include:code(language=javascript region=example highlight="4-5") examples/demo.js
```

The filter emits the whole code block. Use it directly; the existing `+code`
mixin and fragment-only `:prismjs` / `:highlight.js` filters remain available
for custom wrappers.

## Options

| Option | Behavior |
| --- | --- |
| `language` | Explicit language or alias, normalized to lowercase. Omit for escaped plain text. |
| `engine` | `prismjs` (default) or `highlight.js`; requires `language`. No automatic language detection. |
| `lines` | One-based original source lines, e.g. `"2-5,8"`. Ranges are inclusive, merged, and emitted in source order. |
| `region` | Select one named region; cannot be combined with `lines`. |
| `dedent` | Remove the exact common spaces/tabs prefix of nonblank selected lines (default `true`). Set `false` to retain indentation. |
| `title` | Visible, escaped filename/title above the code. Never inferred from an absolute source path. |
| `caption` | Escaped plain-text caption below the code. |
| `highlight` | Original source line numbers/ranges, using the same syntax as `lines`. Numbers outside the selected excerpt have no effect. |

`title` or `caption` adds `<figure class="code-example">`; the title is a
`div.code-title` and the caption is `figcaption`. Neither accepts HTML or
Pugneum inline markup. An explicit empty value still creates its wrapper.

Prism receives `language-NAME` on both `pre` and `code`. Highlight.js receives
`hljs language-NAME` on `code`. With `highlight`, each selected line has a
`span.code-line` and `data-line` containing its original source line number;
selected highlights additionally have `is-highlighted`. Style those classes
in your stylesheet. Multiline syntax tokens remain correctly nested. Visible
line numbers are not inserted into the copyable text.

Newlines normalize to LF. The last selected line retains its original newline
terminator. Noncontiguous excerpts join the selected lines without ellipses.
Without selection, region comments remain literal code. Code input is limited
to 4 MiB and 100,000 lines; range expressions to 4,096 characters.

## Named regions

Use balanced, whole-line comments with a name on both delimiters:

```javascript
// region example
function greet(name) {
  return `Hello, ${name}!`;
}
// endregion example
```

Names contain letters, digits, `_`, `.`, or `-`. Supported comment forms are
`// region NAME`, `//- region NAME`, `# region NAME`, `/* region NAME */`, and
`<!-- region NAME -->`, with matching `endregion` forms. Nested regions are
allowed up to depth 256. The selected region must be unique. Its delimiter
lines and any nested delimiter lines are omitted; nested content is retained.
When `region` is used, all recognized delimiters in the source must balance.

Missing, duplicate, unclosed, or mismatched regions produce
`PUGNEUM:INVALID_CODE_REGION` with the included source filename and line (or
the filter body's source location). An empty block points to the `:code`
directive. An empty included file points to its first line. Malformed options produce
`PUGNEUM:INVALID_CODE_OPTION`; unavailable highlighter packages produce
`PUGNEUM:CODE_HIGHLIGHTER_MISSING`. Filter options are static, so use an explicit
language rather than a mixin argument interpolation inside the filter.

## License

MIT
