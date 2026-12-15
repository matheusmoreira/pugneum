# pugneum-filter-table

Pipe-delimited table syntax for pugneum templates. The filter is `type: 'pugneum'`:
its output is pugneum source that the filterer re-lexes into table markup.

## Installation

    npm install pugneum-filter-table

## Usage

Apply the filter with a leading colon and write a Markdown-like table in the body:

```
:table
  | Name  | Count |
  | ---   | ---   |
  | Alice | 42    |
```

renders:

```
<table>
  <colgroup><col><col></colgroup>
  <thead><tr><th scope="col">Name</th><th scope="col">Count</th></tr></thead>
  <tbody><tr><td>Alice</td><td>42</td></tr></tbody>
</table>
```

The filter callback requires a string body. Its attributes argument is optional;
when present, it must be a non-null, non-array object. Invalid bodies and
attribute containers fail with `INVALID_TABLE_INPUT` and
`INVALID_TABLE_ATTRIBUTES`, respectively, instead of leaking native coercion
errors.

## Grammar

- **Rows** are pipe-delimited. Leading and trailing pipes are optional, so
  `| a | b |`, `a | b`, and `| a | b` are equivalent. A trailing/leading pipe just
  produces an empty edge cell that is dropped. Every nonblank, non-caption line
  must be a recognized section marker or contain a row delimiter; other text is
  rejected with `INVALID_TABLE_LINE` instead of being discarded. An ASCII `|`
  is structural only at the top-level cell context. Pipes inside balanced `()`,
  `[]`, or `{}` groups remain content, including code/link shorthands and quoted
  attribute values. Outside those groups, single or double quotes protect pipes
  only when the opening quote is the first non-whitespace character of the cell;
  the quotes remain in the cell text. Thus `| "left|right" | next |` has two cells.
  Quotes embedded in ordinary prose do not protect pipes: `| say "left|right" | next |`
  has three cells. Apostrophes in words such as `don't` are ordinary text,
  including inside single-quoted cells. For example, `| 'Ada's A|B' | next |`
  has two cells.
  At top level, `\|` emits a literal pipe and consumes the escape: write
  `| say "left\|right" | next |` for two cells. `&#124;` also supplies a literal
  pipe. Unclosed recognized quotes/groups, mismatched closers, and
  delimiter runs wider than `||` fail with
  `INVALID_TABLE_DELIMITER_CONTEXT` at the authored character.
- **Header separator** `| --- | --- |`: separator cells contain at least three
  dashes. The rows above it become a `<thead>`, and the rows below begin a
  `<tbody>`. A second `---` starts another `<tbody>`.
- **Footer separator** `| === |`: separator cells contain at least three equals
  signs. The rows below it become a `<tfoot>`. It may appear at most once and not
  after a `tfoot` marker. Shorter runs of dashes or equals signs are ordinary
  cell data.
- **Alignment** in a separator cell: `:---` left, `---:` right, `:---:` center.
  Each separator column emits a `<col>`, and its `text-align` style is also
  applied directly to generated `th`/`td` cells so it works in browser table
  layout. An explicit cell style is preserved after the generated declaration,
  allowing the cell to override it.
- **Per-column attributes** in a separator cell: `---(class="x")---`. Combined with
  alignment (`:---(class="x")---:`), both are emitted; if the attribute is `style`,
  the alignment is merged into it (one `style` attribute, never two).
- **Colgroup boundaries**: `||` in a *separator* row splits columns into separate
  `<colgroup>` elements. In a *data* row, `||` is treated as a single `|`.
- **Column shape** is permissive. The first dash separator defines all emitted
  `<colgroup>` elements and column alignments; later dash separators only start a
  new `<tbody>`. Rows may contain fewer or more cells than that first separator,
  and are emitted without padding or truncation. Alignment is applied only to
  columns described by the first separator, so excess cells have no generated
  alignment; the browser's table-layout algorithm handles the resulting ragged
  structure.
- **Caption**: a leading `caption text` or `caption(attrs) text` line.
- **Section markers**: a `thead`, `tbody`, or `tfoot` line (optionally with
  `(attrs)`) on its own declares the section for the rows that follow. A table may
  have at most one `<thead>` and one `<tfoot>`, and `<tfoot>` must come last;
  violating this is an error.
- **Row attributes**: a `tr(attrs)` prefix before the first pipe on a row applies
  attributes to that `<tr>`. The attribute group is required, so a bare first
  cell in `tr | value |` remains the text `tr`. Separator rows cannot carry row
  attributes because they do not emit a `<tr>`; doing so is an error instead of
  silently discarding the attributes.
- **Tagged cells**: a cell beginning with `th` or `td` followed by an optional
  balanced `(attrs)` group and then whitespace or end of cell is emitted verbatim,
  letting you set per-cell attributes (`td(colspan="2") x`). Header cells in
  `thead` get `scope="col"` automatically. An unbalanced parenthesis (e.g.
  `th(scope value`) is rejected as an invalid delimiter context rather than
  being allowed to hide the rest of the row. Tag `.class`/`#id` shorthands are
  not recognized in a cell — use an explicit `(attrs)` group (so a cell like
  `td.5` is treated as ordinary data).
- **Escapes**: prefix a cell with `\` (`\td foo`) to keep literal text that would
  otherwise be read as a tagged cell. At top-level cell context, `\|` is a
  literal pipe rather than a boundary. The inline escapes `\@[`, `\![`
  and `\^[` each print two characters and open no group. For example,
  `| \@[ | next] |` has two cells. In `(\@[x])` the `]` conflicts with
  the open parenthesis. Quote the cell as `"(\@[x])"` to print the example
  with the quotes included.
- **Box-drawing input** is recognized structurally, line by line. The supported
  single-line frame is `┌ ┬ ┐`, `├ ┼ ┤`, `└ ┴ ┘`, `│`, and `─`; the supported
  double-line frame is `╔ ╦ ╗`, `╠ ╬ ╣`, `╚ ╩ ╝`, `║`, and `═`. Outer border
  lines are discarded, middle borders become `---`/`===` separator rows, and
  verticals at box-row boundaries become cell delimiters. `║` also keeps its
  historical `||` colgroup-boundary meaning in an otherwise ASCII row.
  Horizontal and decorative glyphs inside ordinary cells, captions, and
  attribute values remain literal data. In a box-framed row, prefix an ambiguous
  literal vertical with a backslash (`\│` or `\║`); the escape is removed from
  the resulting cell text. Other heavy or mixed box-drawing families are not
  table syntax.

## Cell content contract

Because this filter is `type: 'pugneum'`, **cell and caption text is re-lexed as
pugneum inline content**:

- **Inline shorthands are active.** `*(strong)`, `_(em)`, `` `(code)` ``,
  `@(url text)`, `#(tag text)`, etc. all fire inside cell/caption text. This is the
  feature that lets tables contain rich inline markup.
- **A literal `#{` is neutralized.** `#{name}` is variable interpolation, which is
  illegal outside a mixin, so the filter escapes a literal `#{` in cell/caption
  text — a table documenting shell prompts or pugneum syntax will not crash.
  Backslashes follow the lexer contract: an odd-length run before `#{` already
  escapes it, while an even-length run leaves it live and is neutralized by the
  filter. Resource and attribute values already treat malformed markers as
  literal. For example, `@(/p#{x1} go)` links to the exact URL `/p#{x1}`.
  Reference identifiers and inline attribute names retain their spelling, so
  `@[ref#{x} go]` uses the reference named `ref#{x}`.
  Inline mixin arguments also preserve literal markers in cells and captions.
  For example, `#(+label(#{name}))` passes the literal text `#{name}` to `label`,
  including when the surrounding table appears inside another mixin.
- **Verbatim heads do not interpolate.** Attribute groups on captions, sections,
  rows, separator columns, and tagged cells are passed back to the pugneum lexer
  rather than treated as cell text. A live `#{` in one of those groups (or in a
  programmatic filter attribute value) is rejected with
  `INTERPOLATION_IN_TABLE_HEAD`; use an odd backslash run to make the opener
  literal. Even backslash runs leave it live and are rejected.
- **HTML metacharacters follow pugneum's normal text rules.** As with hand-written
  pugneum text, `<`, `>`, and `&` in cell text are emitted as-is (not
  HTML-escaped). If you splice externally-sourced data into a `:table` block, treat
  cell content as pugneum source, not opaque data.

## Diagnostics

Expected table failures use stable `PUGNEUM:` codes. Empty input and tables
without rows report `EMPTY_TABLE` and `TABLE_WITHOUT_ROWS`; malformed separator
or section structure reports `MIXED_TABLE_SEPARATOR`,
`INVALID_TABLE_SEPARATOR_ATTRIBUTES`, `INVALID_TABLE_SECTION_ORDER`,
`DUPLICATE_TABLE_SECTION`, `EMPTY_TABLE_SECTION`, `INVALID_TABLE_LINE`, or
`INVALID_TABLE_DELIMITER_CONTEXT`.
Generated attribute problems report `INVALID_TABLE_ATTRIBUTE_NAME`,
`DUPLICATE_TABLE_ATTRIBUTE`, or `INTERPOLATION_IN_TABLE_HEAD`. When invoked
through `pugneum-filterer`, these diagnostics retain the caller filename,
authored table line and column, and source frame rather than pointing at
generated output.

## License

  MIT
