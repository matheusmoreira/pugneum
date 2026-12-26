# pugneum-filter-table

The table filter returns HTML. Cell and caption text is literal and HTML-escaped.
Write ordinary Pugneum table tags for links, inline formatting, or individual cell attributes.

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

## Table syntax

- Separate cells with `|` and rows with newlines. Edge pipes are optional for
  rows with multiple cells. A single cell needs at least one pipe, as in `| A |`.
- Ordinary spaces pad rows, cells and captions. Tabs and Unicode spaces are literal text.
  Escape a pipe with `\|` and a backslash with `\\`. Quotes and brackets are literal.
- Start with a line such as `caption Results` to label the table. If the first
  non-space character after `caption` is a pipe, the line is a row.
  `caption | Count` and `| caption | Count |` give the same two cells.
- A row of at least three dashes per column makes the preceding rows column headers.
  Use :--- for left, ---: for right and :---: for centered alignment.
  A double pipe splits column groups in this separator and acts as a single
  delimiter in data rows. Subsequent dash rows start new body sections.
- A row of at least three equals signs per column starts the footer.
  Separate lines containing thead, tbody or tfoot can also mark sections.
- Rows can have different widths. Box-drawing borders and verticals are supported.
- Set HTML attributes on the table invocation, for example `:table(class="wide striped")`.
  Write each attribute once. Names that differ only in ASCII letter case,
  such as `CLASS` and `class`, raise `INVALID_TABLE_ATTRIBUTES`.
  Cell text such as td(colspan=2) is displayed literally.

An invalid row or section raises a located Pugneum error. The filter uses the
original body location supplied by the compiler.

## License

MIT
