# Pugneum

Clean HTML templates for static sites.

## Installation

    npm install pugneum

Pugneum requires Node.js 22.13 or newer. Contributors also need npm 10.9.9
to run this repository's tests and release checks.

## Syntax

Pugneum uses indentation to nest HTML elements. It compiles templates to
static HTML without evaluating JavaScript.

```pugneum
html(lang="en")
  head
    title Example
    script(type='text/javascript').
      if (foo) {
        bar(1 + 5);
      }
  body
    h1 Pugneum
    #container.centered
      p.
        Pugneum is a terse and simple templating language
        with a focus on static pure HTML web sites.
```

That code compiles to:

```html
<html lang="en">
  <head>
    <title>Example</title>
    <script type="text/javascript">
      if (foo) {
        bar(1 + 5);
      }
    </script>
  </head>
  <body>
    <h1>Pugneum</h1>
    <div class="centered" id="container">
      <p>
        Pugneum is a terse and simple templating language
        with a focus on static pure HTML web sites.
      </p>
    </div>
  </body>
</html>
```

> The HTML output blocks throughout this document are indented and wrapped for
> readability. Pugneum does not add indentation or whitespace between elements,
> but it preserves newlines that are part of authored text, included files, and
> filter output. The tags, attributes, escaping, and ordering shown are exact;
> presentation-only indentation and wrapping are not byte-for-byte.

Use ordinary ASCII spaces for indentation and separators. Physical line
breaks also separate attributes and mixin arguments. A tab in the grammar
raises `PUGNEUM:INVALID_TAB`. Other invisible spacing, including nonbreaking
spaces, raises `PUGNEUM:NON_ASCII_WHITESPACE`.

Text, quoted values and literal filter bodies preserve tabs and Unicode.
In `p Hello` the first space starts the text. A tab in place of that space
is an error. A tab immediately after it is part of the text.

## Text

Write the characters you want to display. For example, `p A & B < C`
produces `<p>A &amp; B &lt; C</p>`. Writing `&amp;` in the template displays
the five characters `&amp;`. Use Unicode directly for symbols such as © and →.

Ordinary text, inline code, link labels, mixin arguments in text positions
and included text files all follow this rule. Use `p #(b Hello)` for a bold
element. Writing `p <b>Hello</b>` displays the angle brackets and tags.
The built-in `:verbatim` filter has been removed.

### Piped text

Use `|` at the start of a line to add text content:

```pugneum
p
  | This is a paragraph
  | with two lines.
```

```html
<p>This is a paragraph
with two lines.</p>
```

### Block text

A trailing `.` after a tag creates pipeless text: indented lines are text rather
than tag declarations. Inline shorthands and mixin-variable substitutions still
work in these blocks:

```pugneum
p.
  This entire block is text.
  Bare tag declarations are not parsed here.
```

```html
<p>This entire block is text.
Bare tag declarations are not parsed here.</p>
```

Use a trailing `!` for a literal block. It disables all Pugneum syntax in the
body, including shorthands, mixin variables and backslash escapes. Attributes
still work as usual. Both markers strip common indentation and normalize line
endings. The surrounding element determines HTML escaping.

```pugneum
pre.example!
  *(bold) #{name} ^[shipping]
  <b> & </b>
```

```html
<pre class="example">*(bold) #{name} ^[shipping]
&lt;b&gt; &amp; &lt;/b&gt;</pre>
```

`script.` already works like `script!` for every script type. Its contents
are emitted without HTML escaping.

```pugneum
script(type='text/javascript').
  const letters = /^[a-z]+$/;
  if (foo) {
    bar();
  }
```

```html
<script type="text/javascript">const letters = /^[a-z]+$/;
if (foo) {
  bar();
}</script>
```

Use a `script` without the dot to compile child markup, includes, or mixins,
such as an HTML template stored in a script element. Attributes on `script.`
still support the ordinary attribute syntax, including mixin variables.

Text directly inside HTML `script` and `style` elements passes through as code.
Use `include` for an external script or stylesheet, or `style!` to disable
inline syntax in a style block. The browser still recognizes the closing tag
of the enclosing element in these bodies.

## Inline tag shorthand

Use `#(tag content)` to insert tags inline within text:

```pugneum
p This is #(strong very) important.
p Click #(a(href="/help") here) for help.
```

```html
<p>This is <strong>very</strong> important.</p>
<p>Click <a href="/help">here</a> for help.</p>
```

The first word is the tag name and the rest is its content. Attributes are
supported, as in `#(a(href="/help") click here)`, and a mixin call can be
inserted with `#(+mixin(args))`. Escape `#(` as `\#(` for literal output.

Tag names start with an ASCII letter. In an unquoted name, use ASCII letters,
digits and underscores, with hyphens and colons allowed internally.
Attaching a filter to `toc`, `footnotes`, `references`, `yield` or anonymous
`block` raises `PUGNEUM:FILTER_ON_DIRECTIVE`. For a literal tag, quote
the full name, as in `"yield:text" Help`. Includes still accept filters
such as `include:code`.

Quote the name with single or double quotes to use a literal dot, Unicode
characters, a trailing hyphen, or a keyword. Quotes work on block and inline
tags. Class, ID and attribute syntax still applies after the closing quote.

```pugneum
x-chart.v2 Sales
"x-chart.v2".large Sales
p See #('x-café' Menu).
```

```html
<x-chart class="v2">Sales</x-chart><x-chart.v2 class="large">Sales</x-chart.v2><p>See <x-café>Menu</x-café>.</p>
```

Quoted names cannot contain whitespace, NUL, `/` or `>`. A backslash can
escape a quote or another backslash inside the name.

## Comments

Buffered comments appear in the HTML output:

```pugneum
// This comment is visible.
p Hello
```

```html
<!-- This comment is visible.-->
<p>Hello</p>
```

Unbuffered comments (with `-`) are removed as opaque source; their contents are
not evaluated:

```pugneum
//- This is only in the source.
p Hello
```

```html
<p>Hello</p>
```

Put comments on a separate line from `block`, `append`, `prepend` and
`given` directives. A trailing `//` or `//-` is an error because an
indented body could belong to either the comment or the block. In an
extending template, indent the comment inside the override as shown in
[Template inheritance](#template-inheritance).

Block comments indent their content:

```pugneum
//
  This is a
  block comment.
```

```html
<!--This is a
block comment.-->
```

## Doctype

Use `doctype html` to emit an HTML5 doctype declaration:

```pugneum
doctype html
html
  head
    title Page
  body
    p Hello
```

```html
<!DOCTYPE html><html><head><title>Page</title></head><body><p>Hello</p></body></html>
```

Place it at the top of your root template.
Templates that extend a layout with `doctype html`
inherit the declaration automatically.

## Usage

The command line utility requires a `pugneum.json` file to work:

```json
{
    "inputDirectory": "pg/files",
    "outputDirectory": "example.com",
    "baseDirectory": "pg"
}
```

`baseDirectory` is the include/extends confinement root. The CLI defaults it
to `inputDirectory`, so both relative and `/`-prefixed template references stay
inside the input project unless an explicit broader root is configured.
An optional top-level `compilationLimits` object overrides the documented
per-resource defaults for the entire directory build, including feeds. Unknown
keys and values that are not non-negative safe integers are configuration
errors.

The same boundary is named `basedir` in the JavaScript API and loader options.
In other words, CLI configuration `baseDirectory` is passed to the compiler as
`basedir`; `inputDirectory` and `outputDirectory` remain traversal/input and
publication roots, respectively. These spellings are retained for compatibility,
not separate security boundaries.

Committing this file to version control is recommended.

Run the locally installed compiler from the directory containing `pugneum.json`.

```shell
npm exec -- pugneum
```

All configured paths are interpreted relative to the directory where the
command runs. `inputDirectory` and `outputDirectory` are required non-empty
strings. `baseDirectory` is optional; an omitted or empty value defaults to
`inputDirectory`. A `feeds` object enables feed generation unless its
`enabled` property is `false`. The build validates feed option types, filenames
and the configured build date even when feeds are disabled. Only enabled feed
generation needs the optional `pugneum-feed` package.

The command recursively visits the input tree in deterministic name order and
compiles files whose names end in the case-sensitive `.pg` extension. It
mirrors their relative directories under `outputDirectory` and changes the
extension to `.html`. Nested symlink entries are skipped, as are files without
the `.pg` extension. A configured symlinked input root itself is followed. If
the output directory is inside the input tree, that output subtree is excluded
from traversal. A `.pg` entry must be a regular file; a special file such as a
FIFO is rejected without being opened.

`outputDirectory` is a **dedicated, disposable build result**. Every successful
build replaces its complete tree, including hand-added files and empty folders.
Keep CSS, JavaScript, images, and other source assets elsewhere and declare them
through `assets`. Output must not contain the working directory, input directory,
include base directory, configuration file, asset sources, watch inputs, or loaded
source dependencies. Output nested inside the input tree remains supported. An
explicit symlinked output root retains the link and replaces its target tree.

Pugneum assembles all pages, copied assets, and optional feeds in a private sibling
staging directory. The previous site remains untouched until generation succeeds.
Publication moves the previous directory into a temporary backup and moves
staging into its place, restoring the previous tree if publication fails. The
backup is deleted after a successful swap. The operation uses two renames,
so the output path is briefly absent. An interruption between renames may
require restoring the backup by hand. A failed restoration reports its path.
If there was no previous output, a failed build leaves it absent.

Pages, assets and feeds are written directly into private staging. The build
returns the sorted paths in `files`. Only site files go into the published tree.
Private staging and rollback directories are excluded from page and asset scans.

`pugneum --help` (or `-h`) prints usage, and `pugneum --version` (or `-v`)
prints the installed version. Successful compilation is silent except for
warnings. Warnings and errors go to stderr; warnings collected from earlier
files are still emitted if a later file fails. When feeds are configured but
`pugneum-feed` is not installed, the CLI warns, skips feed generation, and
still succeeds.

The CLI uses these exit statuses:

| Status | Meaning |
| ---: | --- |
| `0` | Successful build, help, or version output |
| `1` | Invalid argument, configuration, or input/output boundary |
| `2` | Path not found |
| `3` | Permission denied |
| `4` | A directory was required |
| `5` | A file was required |
| `6` | Pugneum template error |
| `7` | Feed generation error |

### Entries and assets

An optional `exclude` array selects files and directories that should not become
pages. Patterns are relative to `inputDirectory`, use `/` separators, and support
`*` and `?` within a name and `**` as a whole path segment. Each `?` matches
one Unicode code point, so `?.pg` excludes both `a.pg` and `🌱.pg`. A trailing
slash selects only directories. For example, `*/` keeps pages in the root
and skips all subdirectories. Matching a directory excludes its descendants. For example, `"exclude": ["partials/", "drafts/**",
"**/_*"]` keeps fragments and drafts out of the page inventory. Explicit includes
and extends can still load excluded templates. Defaults retain every `.pg` entry;
underscores have no implicit meaning.

An optional `assets` array copies files or directories into the same build:
`"assets": [{"from": "static", "to": "."}, {"from": "styles/main.css",
"to": "assets/main.css"}]`. Sources resolve from the command's working directory.
Destinations are relative to `outputDirectory`, use `/`, and cannot escape it.
File destinations, including feed paths, cannot end in a directory separator.
On POSIX, backslashes and colons are literal destination-name characters.
On Windows, asset destinations reject backslashes, colons and drive-relative
paths. Feed paths accept native directory separators.
Directory mappings preserve their descendant paths; `to: "."` for a file uses
its basename. Configured directory roots may be symlinks, but nested symlinks are
skipped. Copied file bytes are preserved, including binary assets.

Each of `exclude`, `assets`, `watchTargets` and a `warningsAsErrors` code list
accepts at most 1,024 entries. Each exclusion pattern can contain up to
1,024 UTF-16 code units. All asset mappings together can copy up to one
million files. These limits are fixed.

Copied files count toward the shared compilation limits. Deleted source assets
disappear from the next successful build. Destination collisions between current
pages, assets and feeds fail the build. A new build can replace a file with a
folder or a folder with a file.
Asset mappings do not provide ordered overlays or overwrite other current outputs.

### Checking a site

`pugneum --check` compiles every selected page and configured feed into temporary
storage, checks the resulting HTML, and leaves the publication directory
unchanged. The checker stages beside the output so file lookups follow
the publication volume's case and Unicode normalization rules. If the output
parent is missing, it stages in the nearest existing ancestor. If that location
denies writes, the checker uses the system temporary directory and its filename
rules. It collects independent page failures in deterministic path order. Feed
and document checks run after all pages compile successfully.

Document checks cover local `href`, `src`, `poster`, and image/source `srcset`
URLs, HTML fragment targets, explicit form labels, `aria-labelledby`, and
`aria-describedby`. The checker reads the complete output, including HTML from
filters and copied HTML files. Document and fragment checks apply to filenames
ending in `.htm` or `.html`, ignoring case. Other files can satisfy links
without having their contents checked. Only staged pages, feeds and declared assets are available as
link targets; old or hand-added output files cannot satisfy links. Directory URLs
resolve to `index.html`; custom host rewrites are not inferred. Remote URLs are never fetched,
and CSS/JavaScript contents are not crawled. The checker and feed reader use
parse5 to interpret the generated HTML, including implied elements and SVG
and MathML namespaces. Inert HTML `template` contents are skipped.
SVG link checks cover `href` or its `xlink:href` fallback on `a`, `use`,
`image`, `feImage`, `script`, `textPath`, `mpath`, `linearGradient`,
`radialGradient`, `pattern`, `animate`, `animateMotion`, `animateTransform` and
`set`. SVG element references require an ID. Navigation links can also use
named anchors and `#top`.
Both readers use parse5's default scripting mode. They treat `noscript`
fallback markup in the body as text. The generated TOC skips those headings
so its links work with scripting enabled. The compiler still reports missing
image alternatives and duplicate IDs in fallback markup.

An HTML `base` element also affects generated fragment links. On a nested
page, `base(href="/")` sends TOC and footnote links to the site root.
Keep the document's own URL as the base when using those features.

Set `siteUrl` to the public absolute HTTP(S) directory URL of `outputDirectory`,
for example `"siteUrl": "https://example.com/blog/"`. This maps
`output/articles/post.html` to `https://example.com/blog/articles/post.html`.
With `siteUrl: "https://example.com/"`, that URL instead maps to
`output/blog/articles/post.html`. Subdirectories in the input tree become the
same subdirectories in the output tree; `siteUrl` does not move files.
This mapping is shared by link checking, feed generation, and local preview.
An HTML `base` affects document-relative links; a feed's `url` is its home
metadata. Neither changes the output mount. Without
`siteUrl`, only URLs relative to the local site are checked. Fragment checks also
recognize named anchors and the browser's `#top` behavior.

Top-level `extensionless` is a boolean and defaults to `false`. Set
`"extensionless": true` when your host serves `/articles/post` from
`articles/post.html`. Feeds, link checks, and preview then try the exact file,
the directory's `index.html`, and finally the path plus `.html`, in that order.
The fallback also supports dotted slugs such as `release.v2`; URLs ending in `/`
only select a directory index. This option changes lookup only: authored links
and feed entry URLs retain their spelling, and generated filenames still end
in `.html`.

Broken local links and relationships are errors. Duplicate IDs and missing image
alt attributes are warnings. Output diagnostics identify the generated `.html`
file and position; compiler diagnostics retain their template locations.
`"checks": false` disables output inspection while retaining compilation checks.
Individual checks can be disabled with boolean `links`, `references`, `images`,
and `duplicates` fields in a `checks` object. Disabling an output check
preserves the corresponding compiler warnings. Compiler checks inspect
structured tags. Use `--check` to include HTML produced by filters and
copied files. If a compilation limit stops the output checker, only its
fatal error may be available.

`--warnings-as-errors` fails on any warning, including in a normal publishing
build. Use `--warnings-as-errors=IMG_WITHOUT_ALT,DUPLICATE_ID` for selected codes,
or set `warningsAsErrors` in configuration to a boolean or array of codes. The
CLI flag overrides configuration. A warning failure prevents publication.
After publication, `OUTPUT_CLEANUP_FAILED` reports a cleanup problem, such
as failure to remove a backup or close a directory handle. The build remains
`ok: true`, `published: true`, with exit status `0` even with `warningsAsErrors`.
Warnings before publication follow the configured warning policy. This includes
`STAGING_CLEANUP_FAILED` when discarding a staging tree.

`--diagnostics=json` writes one version-2 build-result object to stdout, including
on argument, configuration, or compilation failure. The default `text` format
retains human-readable stderr diagnostics. Check failures use the existing exit
statuses; document validation errors use status `6`.
Feed failures retain the outer `CLI_FEED_ERROR` code and exit status `7`.
Their diagnostic includes a version-2 `cause` record with the originating
code, message, location, and any compilation-limit `details`, so callers can
distinguish feed failures without parsing display text.

### Watch and preview

`pugneum --watch` rebuilds when source, include, asset, or configuration files
change. `pugneum --serve` also serves a local preview at `http://127.0.0.1:3000`;
choose another port with `--port=4000` or let the operating system select one
with `--port=0`. The server listens only on localhost. Stop with Ctrl+C.

Preview mounts the output at the pathname of `siteUrl`: for
`https://example.com/blog/`, its address is `http://127.0.0.1:3000/blog/`.
The default mount is `/`. Paths outside a configured mount return 404;
`/blog` redirects to `/blog/`. Repeated path separators after the configured
mount redirect to the corresponding single separators, so relative links use
the same document URL as feed content and output checks. Separators belonging
to the configured mount remain intact. Page and asset paths use the same mapping as
checks and feeds. Authored absolute production URLs, including an absolute
HTML `<base>`, still point at production; preview does not rewrite them.

The watcher polls file identities, sizes, and timestamps every 250 ms and
debounces edits before a complete build. Each build has fresh caches, diagnostics,
and resource counters. Output, staging, and rollback changes do not trigger rebuilds.
Changes under the input/base directories are observed, including excluded
fragments, as are loaded package dependencies and configured assets. Recursive
scans skip `.git`, `node_modules`, and nested symlinks; an explicitly observed
dependency in a package is still watched. Use `watchTargets` for additional
files or directories, such as custom filter inputs. If a package export points
to a file that does not exist yet, watch its directory to rebuild when the file
appears. For example, set `"watchTargets": ["node_modules/theme/parts"]`.
Restart watch after retargeting an installed package export or its symlink.
Node can keep resolving the previous path until the process restarts.
Paths resolve from the command's working directory.

A failed build leaves the last successfully published pages at their previous
mount and keeps their `extensionless` setting, even if configuration was edited.
A successful rebuild switches the mount and lookup setting
with the output and moves open preview pages to the corresponding new URL,
preserving their relative path, query, and fragment. Preview
pages receive a development-only reload script and an error display; published
HTML is unchanged. Preview shows the first 100 diagnostics. Check the CLI
for the full list if warnings fill that display.
The script uses the `/__pugneum/` endpoints and requires the
page's content security policy to allow same-origin scripts and connections.
These reserved endpoints stay at the local origin root across mount changes.
The server does not list directories or serve dotfiles. Files above 64 MiB are
not served. `--watch --check` checks on save without publishing; `--serve` requires
publication and cannot be combined with `--check`. JSON watch mode writes one
build-result object per line and includes `previewUrl` when serving.

## Link shorthand

The `@()` shorthand generates `<a>` tags inline:

```pugneum
p Visit @(https://example.com our site) for details.
p @(/contact Contact us)
```

```html
<p>Visit <a href="https://example.com">our site</a> for details.</p>
<p><a href="/contact">Contact us</a></p>
```

If no text is provided, the URL is used as literal link text: shorthand-looking
characters inside that fallback label are not parsed as markup. Supplying text
after the URL explicitly opts that label into ordinary inline parsing. The URL
must be nonempty.

In `@()`, `!()` and `?()`, all ordinary spaces after the URL or abbreviation
term separate the two fields. Quoting the first field makes no difference.
For example, `!(/logo.png   Company  name)` produces `alt="Company  name"`.
For leading spaces, write `img(src="/logo.png" alt="   Company")`.

Escape with `\@(` to output a literal `@(`.

## Image shorthand

The `!()` shorthand generates `<img>` tags inline:

```pugneum
p See !(/photo.jpg a lovely photo) below.
p !(/logo.png Logo)(class="logo" loading="lazy")
```

```html
<p>See <img src="/photo.jpg" alt="a lovely photo"> below.</p>
<p><img class="logo" src="/logo.png" alt="Logo" loading="lazy"></p>
```

The image source must be nonempty. If no alt text is provided, an empty
`alt=""` is used (decorative image).
Custom attributes can be appended after the shorthand in parentheses.
Escape with `\!(` to output a literal `!(`.

## Reference links

Define URLs once and reference them throughout the template:

```pugneum
references
  docs https://docs.example.com
  repo https://github.com/example/project

p Read @[docs the documentation] or browse @[repo the source].
p @[docs](class="external" target="_blank")
```

```html
<p>Read <a href="https://docs.example.com">the documentation</a>
   or browse <a href="https://github.com/example/project">the source</a>.</p>
<p><a class="external" href="https://docs.example.com" target="_blank">docs</a></p>
```

Link and image reference names accept Unicode letters (including combining
accents), decimal digits and `-`, `_`, `.`, `/` or `+`. Use the same spelling
and case in the definition and each reference. Names have no escape syntax.

Reference names follow the same spacing rule as immediate links and images.
`@[guide   ]` uses the same default as `@[guide]`. `![logo   Company  name]`
produces `alt="Company  name"`.

Put other punctuation in the label. For example, this link displays `List<T>`.

```pugneum
references
  lista-2 /tipos

p @[lista-2 List<T>]
```

```html
<p><a href="/tipos">List&lt;T&gt;</a></p>
```

If no link text is given, the default text from the definition
is used. If no default text was defined, the reference name is
used. Define default text after the URL:

```pugneum
references
  docs https://docs.com Documentation
```

`@[docs]` renders as "Documentation". Explicit text overrides:
`@[docs click here]` renders as "click here".
References can be defined anywhere in the file, including via `include`.
Custom reference-link attributes cannot set `href`; that value always comes
from the matching reference definition. Conflicts, including case variants
such as `HREF`, are rejected as duplicate attributes.

## Reference images

Like reference links, but for images. Uses `![ref alt]` with URLs from a `references` block:

```pugneum
references
  logo /images/logo.png
  photo /images/sunset.jpg

p Our logo: ![logo Pugneum logo]
p ![photo sunset](loading="lazy" class="hero")
```

```html
<p>Our logo: <img src="/images/logo.png" alt="Pugneum logo"></p>
<p><img class="hero" src="/images/sunset.jpg" alt="sunset" loading="lazy"></p>
```

If no alt text is given, the default text from the definition
is used. If no default text was defined, an empty `alt=""`
is used (decorative image).
Alternative text keeps inline markup literal. Mixin bindings (`#{name}`)
and their escaping work as in immediate-image attributes; an omitted optional
binding omits the `alt` attribute.
Custom attributes can be appended after the shorthand in parentheses.
They cannot set `src` or `alt`, which are owned by reference resolution;
case variants such as `SRC` and `ALT` are rejected as duplicate attributes.
Escape with `\![` to output a literal `![`.

## Strong shorthand

The `*()` shorthand generates `<strong>` tags inline:

```pugneum
p This is *(important) information.
p Nested: *(click @(/url here) now)
```

```html
<p>This is <strong>important</strong> information.</p>
<p>Nested: <strong>click <a href="/url">here</a> now</strong></p>
```

Balanced parentheses in content are handled by depth tracking.
Escape with `\*(` to output a literal `*(`.

## Emphasis shorthand

The `_()` shorthand generates `<em>` tags inline:

```pugneum
p Please use _(caution) here.
p Combined: *(really _(very) important)
```

```html
<p>Please use <em>caution</em> here.</p>
<p>Combined: <strong>really <em>very</em> important</strong></p>
```

Escape with `\_(` to output a literal `_(`.

## Code shorthand

The `` `() `` shorthand generates `<code>` tags inline.
Content is literal — no inner shorthand processing:

```pugneum
p Use `(git status) to check.
p Call `(printf("hello")) carefully.
```

```html
<p>Use <code>git status</code> to check.</p>
<p>Call <code>printf("hello")</code> carefully.</p>
```

Balanced parentheses in code work via depth tracking.
Escape with `` \`( `` to output a literal `` `( ``.

## Del shorthand

The `~()` shorthand generates `<del>` tags for deleted/struck text:

```pugneum
p This feature is ~(deprecated).
```

```html
<p>This feature is <del>deprecated</del>.</p>
```

Escape with `\~(` to output a literal `~(`.

## Ins shorthand

The `&()` shorthand generates `<ins>` tags for inserted text,
complementing `~()` for deletions:

```pugneum
p Returns ~(NULL) &(nullptr) now.
```

```html
<p>Returns <del>NULL</del> <ins>nullptr</ins> now.</p>
```

Escape with `\&(` to output a literal `&(`.

## Abbr shorthand

The `?()` shorthand generates `<abbr>` tags with title expansion:

```pugneum
p The ?(HTML Hypertext Markup Language) standard.
p Uses ?(CSS) for styling.
```

```html
<p>The <abbr title="Hypertext Markup Language">HTML</abbr> standard.</p>
<p>Uses <abbr>CSS</abbr> for styling.</p>
```

The first word is the visible term. Use single or double quotes for a term
with spaces. The term supports inline markup. For example, in
`?("#(i(title="short") HTML)" Hypertext Markup Language)` the quotes around
`short` belong to the italic tag. The rest of the abbreviation is the title
and has no inline markup. Omitting the title generates `<abbr>` without one.
Escape with `\?(` to output a literal `?(`.

## Sup and sub shorthands

`^()` generates `<sup>`, `,()` generates `<sub>`:

```pugneum
p Footnote^(1) and x^(2) + H,(2)O.
```

```html
<p>Footnote<sup>1</sup> and x<sup>2</sup> + H<sub>2</sub>O.</p>
```

Escape with `\^(`, `\,(` to output literal `^(`, `,(`.

## Kbd shorthand

The `%()` shorthand generates `<kbd>` tags for keyboard input:

```pugneum
p Press %(Ctrl+C) to copy.
```

```html
<p>Press <kbd>Ctrl+C</kbd> to copy.</p>
```

Escape with `\%(` to output a literal `%(`.

## Footnotes

Define footnotes in a `footnotes` block and reference them
with `^[name]`. Footnotes are numbered by order of first
appearance and generate bidirectional anchors with DPUB-ARIA
accessibility roles:

```pugneum
p The tricolor algorithm^[gc] is fundamental.

footnotes
  gc Introduced by Dijkstra in 1978.
```

```html
<p>The tricolor algorithm<sup><a href="#footnote-gc"
  id="footnote-reference-gc" role="doc-noteref">[1]</a></sup>
  is fundamental.</p>
<section role="doc-endnotes">
  <ol>
    <li id="footnote-gc" role="doc-endnote">
      Introduced by Dijkstra in 1978.
      <a href="#footnote-reference-gc" role="doc-backlink">↩</a>
    </li>
  </ol>
</section>
```

Multi-line definitions use indented content:

```pugneum
references
  mccarthy https://example.com/mccarthy McCarthy's paper

p Details^[gc-tricolor] and history^[gc-history].

footnotes
  gc-tricolor Short note.
  gc-history
    McCarthy's original Lisp used mark-and-sweep.
    See @[mccarthy] for the original paper.
```

Repeated references show the same number with multiple
back-links. Footnote content supports all inline shorthands. A footnote name is
one or more ASCII letters, digits, hyphens, or underscores; definitions and
references use exactly the same grammar, without surrounding or internal
whitespace.

### Footnotes in HTML templates

A `template` without a `footnotes` block uses the nearest enclosing list.
Here the page gets a shipping note even before the template is inserted.

```pugneum
template#product
  p Delivery^[shipping]
footnotes
  shipping Orders ship on weekdays.
```

The marker counts toward page numbering in first-use order. It links to the
page note. The page omits a backlink to the marker because the browser cannot
follow it into stored content. Ordinary page references still get backlinks.

Put a `footnotes` block inside the template to give it an independent list.
It starts at 1 and can reuse names from the page.

```pugneum
template#product
  p Delivery^[shipping]
  footnotes
    shipping This item ships separately.
```

Each page or HTML template can have one block. A local block owns every
reference in its scope, even if it appears last or is empty. A missing name
raises `PUGNEUM:UNDEFINED_FOOTNOTE`. Neither the page nor sibling templates
can use a template's private definitions. Nested templates follow the same
rule. Generated local IDs have a prefix such as `template-1-`. If you insert
multiple copies of one template, give each copy unique IDs and update its
fragment links to match.

### Literal markers

Pugneum numbers references in `noscript` and `textarea` and generates the
forward link. Endnotes omit backlinks to those markers. Fallback content is
hidden when scripting is enabled, and the anchor markup in a `textarea`
becomes text in the control. Authors who want literal markers
should escape them as `\^[name]` or use `textarea!` for the whole body.
`script.` bodies are already literal and do not participate in footnote resolution.

## Table filter

The `:table` filter generates HTML from pipe-delimited rows. It supports
table attributes, captions, alignment, column groups and sections.
Cells and captions display literal text, including inline shorthands and
HTML. Use ordinary table tags for rich content.

```pugneum
:table(class="data")
  caption System calls
  | Name  | Count | Description     |
  | :---  | ----: | :---:           |
  | read  |   100 | Read from fd    |
  | write |    50 | Write to fd     |
```

Install it with `npm install pugneum-filter-table`. See the table filter package
for full syntax documentation.

## Table of contents

The `toc` keyword generates a table of contents from headings
that have explicit `id` attributes. Headings without IDs are
excluded — you opt in per heading:

```pugneum
h1 My Article

toc

h2#background Background
p Some text.
h3#prior-work Prior work
p More text.
h2#design Design
```

```html
<nav role="doc-toc" aria-label="Table of contents">
  <ol>
    <li><a href="#background">Background</a>
      <ol>
        <li><a href="#prior-work">Prior work</a></li>
      </ol>
    </li>
    <li><a href="#design">Design</a></li>
  </ol>
</nav>
```

Use `toc(class=wide id=contents)` to set attributes on the generated
`nav`. Pugneum supplies `role="doc-toc"` and `aria-label="Table of contents"`.
Both names are reserved, including other capitalizations. For a literal
`toc` element with attributes, write `"toc"(class=wide)`.

The TOC appears where you place `toc`. Headings without an `id` stay
unlisted. Each listed heading must supply a valid target.
Write it as `#id` or `id="..."`.

TOC targets use the reference-name alphabet of Unicode letters (including
combining accents), decimal digits and `-`, `_`, `.`, `/` or `+`. A missing
value, an empty string or a character outside that alphabet raises
`PUGNEUM:INVALID_TOC_ID` at the heading.

For example, `h2(id="café")` links to `#café`. The HTML ID `any:thing`
works on a `div` on any page and on a heading on a page without `toc`.
With `toc`, use a heading ID such as `any-thing` instead.

Avoid using the URL-encoded spelling of a heading ID as a separate target
on the same page. For example, a link to `#café` can land on an element
with `id="caf%C3%A9"` before the browser tries `id="café"`.

The TOC reads the heading's text, including text filters and image alternatives.
A `br` contributes a space. Footnote numbers appear as plain text in the link.
For example, `h2#delivery Delivery^[shipping]` gives `Delivery[1]` when
shipping is the first note. Stored content is omitted.
An empty label falls back to the ID. An HTML filter contributing to a label
raises `PUGNEUM:HTML_FILTER_IN_TOC` at the filter. Use a structured element
such as `span Beta` there. HTML filters still work in unlisted headings and
on pages without a TOC.

The page heading list skips contents of HTML `template` and text-only
elements such as `iframe`, `script`, `style`, `title`, and `textarea`.
HTML `noscript` content
remains in the page but contributes neither headings nor label text to the
TOC. Each HTML `template` has its own heading list. A `toc` inside it includes
only that template's headings, excluding nested templates. An empty local
list produces an `EMPTY_TOC` warning even if the page has headings.

## Template inheritance

Templates can extend a layout and override named blocks.

A layout defines replaceable regions with `block`:

```pugneum
//- layout.pg
doctype html
html
  head
    block title
      title Default Title
  body
    block content
```

A page extends it and fills the blocks:

```pugneum
extends layout.pg

block title
  //- Replace the layout's default title.
  title My Page

block content
  h1 Hello
  p Welcome.
```

Compiling `page.pg` produces:

```html
<!DOCTYPE html>
<html>
  <head>
    <title>My Page</title>
  </head>
  <body>
    <h1>Hello</h1>
    <p>Welcome.</p>
  </body>
</html>
```

Blocks can be appended or prepended instead of replaced:

```pugneum
extends layout.pg

block append title
  meta(name="description" content="My page")

block content
  p Hello
```

`extends` must be the first statement in the file.
Blocks not overridden keep their default content.

## Includes

Insert the contents of another file with `include`:

```pugneum
html
  head
    include partials/head.pg
  body
    h1 My Page
```

An unfiltered `.pg` file is a Pugneum template. Other files supply literal
text. For example, `include example.html` displays the source of that file.
To compose a page from elements, put them in a `.pg` file and include it.
Text input normalizes LF, CRLF and CR line endings to LF. Binary include
filters receive the original bytes.

An included Pugneum template can use `yield` to choose where a block supplied
by the caller is inserted:

```pugneum
//- wrapper.pg
article
  yield
```

```pugneum
include wrapper.pg
  p Included content.
```

Supplying a block to a template with no `yield` is an error. If the included
template has several `yield` sites, each receives an independent copy of the
caller block.

To embed a stylesheet, include it directly inside `style`.

```pugneum
head
  style
    include styles.css
```

Include filters may have only `text` or `html` output types and must return a
string. Chained include filters such as `include:outer:inner file.txt` run from
right to left. If the innermost descriptor declares `binary: true`, it receives
the exact file `Buffer`; every outer filter receives the preceding string
result. Text passes unchanged between `text` filters. It is escaped when
it enters an `html` filter or when the renderer writes ordinary HTML text.
An `html` result supplies trusted markup unless an outer `text` filter
converts it to literal text. Block filters follow the same rules.

Paths starting with `/` are resolved from `basedir`.
Relative paths resolve from the including file's directory. They must remain
inside `basedir` when it is set, or inside the entry file's directory when it
is omitted. The CLI always supplies its input/build boundary. Trusted callers
that intentionally need unrestricted relative paths must opt out explicitly
with `allowUncontainedPathsForTrustedInput: true`.

Include from npm packages with `@`:

```pugneum
include @pugneum-mixins/quote.pg

+quote(https://example.com/quotation)
  | To be or not to be.
  block caption
    +citation
      block attribution
        | Example Author
      block title
        | Example Work
```

Install the package first: `npm install pugneum-mixins`.
The spelling `@pkg/file.pg` addresses an unscoped package; use a doubled prefix
for a scoped package, as in `@@scope/pkg/file.pg` for `@scope/pkg`.
Lookup begins in the including project's `node_modules`. If the package has an
`exports` map, the requested `.pg` subpath must be exported; the package
manifest itself does not need to be exported. The resolved target is contained
to the package root.

## Filters

Filters transform blocks of text within templates.
Apply a filter with `:filtername`:

```pugneum
:highlight.js(language=javascript)
  function hello() {
    console.log('Hello!');
  }
```

Pugneum includes `:text`. The other filters are optional packages.

| Filter | Availability | Description |
|---|---|---|
| `:highlight.js` | `pugneum-filter-highlight.js` | Syntax highlighting via highlight.js |
| `:prismjs` | `pugneum-filter-prismjs` | Syntax highlighting via Prism |
| `:code` | `pugneum-filter-code` | Complete code blocks, source excerpts, captions, and highlighted lines |
| `:table` | `pugneum-filter-table` | Pipe-delimited table syntax |
| `:text` | bundled | Literal text without inline syntax |

Use `:text` for literal HTML, shell, or template examples:

```pugneum
pre
  code
    :text
      <div> & *(literal) #{name}
```

This displays the authored characters as text. Inline shorthands and mixin
interpolation remain literal. Both `include example.html` and
`include:text example.html` display the file's source in ordinary text.

Install the optional filter packages you use, for example:

```shell
npm install pugneum-filter-highlight.js pugneum-filter-prismjs pugneum-filter-table
```

Register custom filters with the `filters` option. Every callback returns a
string. Choose `text` for literal text, `html` for trusted markup.
Filter results are final content. The compiler never parses them as templates.
For example, this block filter inserts a heading.

```js
const pugneum = require('pugneum');
const filters = {
  heading: {type: 'html', filter: () => '<h2>Notes</h2>'},
};
pugneum.render(':heading', {filters}); // '<h2>Notes</h2>'
```

The [code filter](https://github.com/matheusmoreira/pugneum/tree/master/packages/filter/code) adds complete `pre`/`code` wrappers
and theme classes, with optional `title`, `caption`, `lines`, `region`,
`dedent`, and `highlight` options. `include:code` keeps examples synchronized
with source files. Install `pugneum-filter-code`; also install the Prism or
Highlight.js adapter if you specify a language. With no language, code is
escaped as plain text. It requires no browser script.

## Mixins

The optional [mixin library](https://github.com/matheusmoreira/pugneum/tree/master/packages/mixins)
includes code/figure, quotation, disclosure, breadcrumb, and file-tree helpers,
plus `+skip-link` and `+form-field` with rich label, hint, and error slots.
Install `pugneum-mixins` and include the individual `.pg` helpers you use.

Mixins define reusable template fragments with parameters:

```pugneum
mixin button(url text)
  a(href="#{url}" class="btn") #{text}

+button(/home Home)
+button(/about About)
```

```html
<a class="btn" href="/home">Home</a>
<a class="btn" href="/about">About</a>
```

A call expands into a fragment that can contain several elements or plain
text. Apply HTML attributes to an element inside the mixin. A class, ID or
attribute list on the call itself, as in `+button.primary`, `+button#home`
or `+button(/home Home)(class="primary")`, is a syntax error even in an
unused mixin. The first parenthesized list supplies arguments.

Parameter names use ASCII letters, `_`, `-` and `?`. A question mark is
part of the name. Any trailing argument can be omitted. Write a literal
default such as `label='Read more'` in the declaration to supply a fallback.
Without a default, omission produces no text and drops each attribute that
interpolates that parameter, even one with a literal prefix. Pass `""` to
keep the attribute and substitute an empty string.

Inside a mixin, variables can be used in both text content and
attribute values with the `#{name}` syntax; the names refer to the
mixin's arguments. In ordinary text and tag attributes, `#{name}` outside
a mixin is an error. Escape it as `\#{name}` for literal output.
Top-level mixin calls have no enclosing parameter bindings. In a call such
as `+label(#{name})` at the top level, the argument is literally `#{name}`.

Each invocation has only its own parameter bindings: a callee does not
implicitly capture variables from its caller. Forward a value explicitly by
using `#{name}` in a nested call argument:

```pugneum
mixin label(text)
  strong #{text}

mixin button(text)
  button
    +label(#{text})

+button(Save)
```

Call-argument substitution is single-pass. Escape the marker as `\#{name}`
when a nested call should receive the literal text `#{name}`.

Mixins can be called inline within text using `#(+mixin(args))`:

```pugneum
mixin icon(name)
  span(class="icon icon-#{name}" aria-hidden="true")

mixin b(text)
  strong #{text}

p Click the #(+icon(settings)) button to open preferences.
p I am #(+b(very)) #(+b(happy)) today.
```

Mixin call arguments are separated by ASCII spaces or newlines.
Balanced parentheses can be nested inside an unquoted argument that contains
no separator whitespace, for example `+transform(calc(1+2))`. Quote an
argument to preserve whitespace; the outer quotes are removed and a backslash
escapes the next quoted character, as in `+label('Status (ready)')`.

Declarations take effect in source order. A declaration evaluated inside a
mixin invocation may shadow an outer declaration, but that local binding ends
when the invocation returns. Unused-mixin warnings are tracked per declaration,
including same-name redefinitions.
Deferred footnote bodies retain the helper bindings visible where their
definitions are registered, along with any enclosing mixin arguments. A later
same-name declaration does not change an earlier note's helper calls.

The linker allows up to 256 nested mixin calls and 512 levels of active
expansion. Calls, blocks, tags and text count while the linker expands them,
including default blocks that leave no wrapper in the HTML. Siblings reuse
the same depth.

Mixins can also receive block content from the caller:

```pugneum
mixin card(title)
  .card
    h2 #{title}
    .card-body
      block

+card(Welcome)
  p This is the card body content.
```

```html
<div class="card">
  <h2>Welcome</h2>
  <div class="card-body">
    <p>This is the card body content.</p>
  </div>
</div>
```

### Named blocks

When a mixin needs multiple content areas,
named blocks provide multiple slots
that callers fill independently:

```pugneum
mixin quotation(separator=', ')
  figure
    blockquote
      block quote
    figcaption
      block attribution
        | Anonymous
      | #{separator}
      cite
        block title
          | Untitled

+quotation
  block quote
    p To be or not to be.
  block attribution
    | William Shakespeare
  block title
    | Hamlet
```

```html
<figure>
  <blockquote>
    <p>To be or not to be.</p>
  </blockquote>
  <figcaption>
    William Shakespeare, <cite>Hamlet</cite>
  </figcaption>
</figure>
```

A slot name is a single word without whitespace. Each slot can have default content.
Omitted slots use their defaults; the `attribution` and `title` slots above
default to "Anonymous" and "Untitled".

A mixin may use both an unnamed `block` and named blocks.
A bare `block` accepts only unnamed caller content, in any slot order.
Each `block name`, `append name` or `prepend name` must match a `block name`
or `given name` in the mixin being called. An unknown name is a linker error.
To forward a slot, nest the outer mixin's `block name` inside the named
contribution to the inner call.

At the call site, `block name` replaces the slot's default content.
`append name` adds after it and `prepend name` adds before it,
mirroring template inheritance:

```pugneum
mixin nav
  nav
    block links
      a(href="/") Home

+nav
  append links
    a(href="/about") About
```

```html
<nav><a href="/">Home</a><a href="/about">About</a></nav>
```

### Conditional rendering with `given`

`given name` renders its subtree only if the caller provides a block with that
name. Presence is what matters: an explicitly provided but empty `block name`
still counts. This enables wrapper elements that disappear when a slot is
omitted:

```pugneum
mixin quote(source?)
  figure
    blockquote(cite="#{source?}")
      block
    given caption
      figcaption
        block caption

+quote(https://example.com/quotation)
  | Quoted text.
  block caption
    | Example Author, #(cite @(https://example.com/work Example Work))

+quote
  | No attribution needed.
```

```html
<figure><blockquote cite="https://example.com/quotation">Quoted text.</blockquote><figcaption>Example Author, <cite><a href="https://example.com/work">Example Work</a></cite></figcaption></figure>
<figure><blockquote>No attribution needed.</blockquote></figure>
```

The second quote has no `<figcaption>` — `given caption` suppressed
the entire subtree because the caller didn't provide `block caption`.

Use `\given` to create an HTML element named `given`.

## Feeds

Generate Atom and RSS feeds from compiled HTML.
Install the optional feed package:

    npm install pugneum-feed

Add a `feeds` key to `pugneum.json`:

```json
{
  "inputDirectory": "pg",
  "outputDirectory": "site",
  "feeds": {
    "url": "https://example.com",
    "description": "News and articles from the site",
    "atom": "feeds/site.atom.xml",
    "rss": "feeds/site.rss.xml"
  }
}
```

The feed generator reads compiled HTML to extract article metadata. Articles
come from the first link with a nonempty `href` on or inside each outermost
element with a nonempty `data-published-at` on the index page. Put the date
on the article link itself if a card has several links.
Feed title, author, and description are extracted from standard HTML
metadata. The feed and each entry need a nonblank title. A blank article
title falls back to the selected index link's text. Atom entries need an
article author or the feed-level fallback. RSS requires a nonblank index description or
`feeds.description`. Configured `atom` and `rss` names
control both their output paths and public self links. An optional ISO-8601
`buildDate` pins the RSS build time and invalid-publication fallbacks; otherwise
one build-start instant is shared by both formats. Both feeds sort by the
full publication instant. Atom retains fractions beyond milliseconds and
RSS displays whole seconds.

See the `pugneum-feed` package for full configuration.

## Escaping

In ordinary text and `.` blocks other than `script.`, prefix a shorthand
sigil with `\` to output it literally:

| Escape | Output |
|---|---|
| `\@(` | `@(` |
| `\!(` | `!(` |
| `\*(` | `*(` |
| `\_(` | `_(` |
| `` \`( `` | `` `( `` |
| `\~(` | `~(` |
| `\&(` | `&(` |
| `\^(` | `^(` |
| `\%(` | `%(` |
| `\,(` | `,(` |
| `\?(` | `?(` |
| `\@[` | `@[` |
| `\![` | `![` |
| `\^[` | `^[` |
| `\#{` | `#{` |
| `\#(` | `#(` |

Each of `\@[`, `\![` and `\^[` prints two characters and opens no group.
Escape a literal closing delimiter separately. In a link label,
`@[docs \@[example\]]` displays `@[example]`. In bold text,
`*(\@[\)])` displays `@[)]`. The same opener escapes work in reference
image alternative text. Formatting remains literal in that field.

In attribute values, `\#{name}` escapes a complete variable with a valid
name. Invalid markers such as `\#{user2}` retain the backslash in attributes.
In literal code shorthand, `\#{` outputs `#{` without the backslash.

Filter bodies are literal input to the selected filter, rather than Pugneum
text. The lexer passes `\#{` through unchanged there; any further handling is
defined by that filter. Literal `!` blocks and `script.` also preserve these backslashes
unchanged.

Tag names that collide with keywords can be escaped:
`\extends` produces a literal `<extends>` tag.

## Programming interface

```js
const pg = require('pugneum');

const html = pg.render('h1 Hello, world!');
const fileHtml = pg.renderFile('page.pg');
```

`render(source, options)` and `renderFile(filename, options)` synchronously
return an HTML string. `renderFile` decodes the entry file as fatal UTF-8 and
supplies its absolute filename to the compiler. Text sources reject malformed
UTF-8 and ASCII controls other than tab, LF, and CR; invalid input cannot be
silently replaced with U+FFFD or preserve NUL into HTML. Compiler failures use
coded Pugneum errors. The public entry points use `TypeError` for invalid
argument types they check directly. Filters validate their options at the
point of use. An entry-file read retains its Node.js filesystem error.

### Compiler stages

The public stages run in order.

`lex` → `parse` → `load` → `link.assemble` → `filter` → `link.resolve` → `render`

The loader reads dependencies and parses each included or extended template
in its own context. Parsing ends when loading finishes. The linker assembles
the document, filters produce text or HTML, and resolution expands mixins
and resolves references, the table of contents, and footnotes.

Pass each stage the root returned by the previous one. Each document owns
one mutable tree and a map of filenames to source text for diagnostics.
To use the same template in another document, start from source. The loader
can reuse file contents across pages in a build.

When constructing or editing a tree, keep syntax fields on nodes and records
as ordinary own enumerable data properties, just as the parser creates them.
This includes attribute values, source coordinates and `selfClosing`.
Mixin expansion and repeated includes copy these fields.

A fatal error stops the current page. Discard its tree and compile from
source again. The [linker example](https://github.com/matheusmoreira/pugneum/tree/master/packages/linker)
shows how to call the stages directly.

### Options

`build(configuration, options)` synchronously builds a directory using the same
operation as the CLI. `configuration` may be a configuration object or a JSON
filename (default `pugneum.json`). `options.cwd` sets the directory against which
the configuration filename and configured paths resolve, defaulting to the
process working directory. The function never changes the process directory or
prints diagnostics. Each call creates fresh dependency caches, warnings, and
compilation limits.

Its result contains `schemaVersion: 2`, `ok`, `published`, `exitCode`, `files`,
and `diagnostics`; successful results also contain the canonical
`outputDirectory`. `files` lists generated paths relative to that directory.
`siteUrl` contains the normalized public
root when configured, and `extensionless` exposes the boolean lookup setting.
Diagnostics use the versioned JSON records
described below. The result includes configuration, compilation, and publication
failures. When supplied, options must be a non-null, non-array object and
`check` must be a boolean. Violating either rule throws `TypeError`.

Build options also accept `check: true` and `warningsAsErrors` with the same
meaning as the CLI flags. An invalid `warningsAsErrors` policy produces a
configuration diagnostic whether supplied in the configuration or in the
options. Results expose sorted `dependencies` and
`watchDirectories` for build integrations, including observed dependencies on
failed builds. Successful check results have `ok: true` and `published: false`.

`watch(configuration, options)` returns an event emitter with a `ready` promise,
a `build` event carrying each build result, `result` for the latest build,
and an asynchronous `close()` method. Await `ready` for the initial build.
It accepts build options plus `serve`, `port`, `pollInterval` (50–60000 ms), and
`debounce` (0–60000 ms). With `serve: true`, `url` is available when ready and
updates before each `build` event to include the currently served mount.
Watcher/server failures emit `watchError` and stop the watcher; startup failures
also reject `ready`. Compilation failures remain ordinary build results and
the watcher stays active for recovery. The API does not install process signal
handlers or print status; the CLI handles those concerns.

`render` and `renderFile` read each listed option once on entry, including
inherited and non-enumerable settings. Choose the prototype with care because
it can supply file hooks, path permissions and the `warnings` array. Hooks
also receive extra own enumerable settings.

| Option | Default | Description |
| --- | --- | --- |
| `filename` | | Entry source path, used for diagnostics and required by the default resolver for relative includes and extends; `renderFile` sets it automatically |
| `basedir` | Entry file directory for relative paths | Explicit confinement root for absolute and relative filesystem includes/extends; required for absolute paths |
| `allowUncontainedPathsForTrustedInput` | `false` | Explicitly disable the inferred entry-directory boundary for trusted templates and resolver results; cannot be combined with `basedir` |
| `filters` | | Object mapping filter names to filter objects `{type, filter}`, where `type` is `text` or `html` and `filter(input, attrs, context)` returns a string |
| `filterOptions` | | Per-filter options object, keyed by filter name. A malformed options map or per-filter options object raises `PUGNEUM:INVALID_FILTER_OPTIONS` when the filter runs |
| `resolve` | Default filesystem/package resolver | Synchronous hook `(requestedPath, includingFilename, options) => resolvedPath` for dependency resolution |
| `read` | `fs.readFileSync` | Synchronous hook `(resolvedPath, options) => Buffer \| Uint8Array \| string` for dependency reads |
| `canonicalize` | Real path or resolved virtual name | Hook `(resolvedPath, options) => identity` that gives aliases a stable identity for cycle detection |
| `dependencyCache` | | A `Map` of source bytes and decoded text for one immutable build. Each include gets a fresh parse in its own context |
| `maxLoadDepth` | `256` | Maximum chain of template includes and `extends` during loading, from `0` through `256`. Literal and filtered files consume no depth |
| `maxLinkDepth` | `256` | Maximum chain of template includes and `extends` during assembly, from `0` through `256` |
| `compilationLimits` | Generous local-build defaults | Exact non-negative safe-integer overrides for source/dependency/AST/materialization/filter/mixin/diagnostic/feed/output resources |
| `compilationContext` | New context per call | Shared cumulative context returned by `createCompilationContext()`; cannot be combined with `compilationLimits` |
| `warnings` | Automatic stderr emission | Mutable array to collect non-fatal diagnostics. If supplied, the caller owns emission and Pugneum does not write warnings to stderr |

Each filter validates its own option values. If a filter callback throws
an error with a code beginning with `PUGNEUM:`, the compiler preserves
that error. Other callback failures raise `PUGNEUM:FILTER_ERROR` with
the original failure in `cause`.

The loader also checks a 512-edge structural depth limit across files.
Nested markup and template dependencies count together, so a deeply wrapped
include can reach this limit before `maxLoadDepth`. The error is
`PUGNEUM:INVALID_AST`.

Relative filesystem dependencies first resolve from the including file and
must remain within the explicit `basedir` or the inferred entry-file directory.
Only `allowUncontainedPathsForTrustedInput: true` disables that inferred root.
Absolute dependencies require `basedir`. Installed `@`-prefixed library
includes use package resolution and do not require an entry filename; their
targets are confined to the package root.

`pg.createCompilationContext(overrides?)` creates the same budget used by the
CLI. Pass it as `compilationContext` to several `render`/`renderFile` calls to
bound the whole build rather than each page independently.
Successfully read entry bytes and supplied source strings are charged before
decoding or validation, so failed entries retain their input charges. Directory
builds check each entry against the remaining source budget before reading it.
`pg.DEFAULT_COMPILATION_LIMITS` exposes the frozen defaults. The shared context
charges source and generated bytes, dependency edges, AST validation and
traversal, copies of repeated syntax, filter depth/invocations, mixin calls,
diagnostics, feed entries, and final HTML/feed bytes. A limit failure has code
`PUGNEUM:COMPILATION_LIMIT_EXCEEDED` plus `resource`, `attempted`, and `limit`.
Directory builds also charge copied assets to both `sourceBytes` and
`outputBytes`. Output checks charge rendered HTML they re-read to `sourceBytes`
and each checker warning or error to `diagnostics`. See the
[complete resource table](https://github.com/matheusmoreira/pugneum/blob/master/packages/error/README.md#errorcreatecompilationcontextlimits)
for defaults and consumers.

### Diagnostics

Template and compiler failures are thrown with a `PUGNEUM:`-prefixed `code` and
a formatted `message`. When source information is available, diagnostics also
expose `filename`, `line`, `column`, the plain `msg`, and a non-enumerable
`source`. Source-byte failures additionally expose a zero-based `byteOffset`.
Lines and columns are one-based; columns count UTF-16 source units, including
a leading BOM. They are independent of UTF-8 byte offsets and displayed caret
widths, as illustrated in the [diagnostic contract](https://github.com/matheusmoreira/pugneum/blob/master/packages/error/README.md#errorcode-message-options).
Diagnostic JSON uses `schemaVersion: 2` and retains severity, short and display
messages, and location. Compilation-limit errors also retain
`details: {resource, attempted, limit}` in direct serialization, build/check
results, watch events, and CLI JSON. Other diagnostics omit `details`.
JSON omits raw source unless trusted code explicitly calls
`toJSON({includeSource: true})`. Argument checks at the entry point use `TypeError`. Direct entry-file I/O
retains standard Node.js error codes.

Each stage reports its warnings in order, including those collected before a
fatal error. The first fatal error stops that page. Each included file is lexed
and parsed when loaded. Later stages never send a tree back for parsing.
`--check` can continue with independent pages.

When `warnings` is omitted, `render` and `renderFile` collect warnings, remove
duplicates, and print them to stderr automatically. They also print warnings
collected before a later hard failure. Supplying a mutable array transfers
ownership to the caller and keeps the library silent:

```js
const pg = require('pugneum');
const warnings = [];

const html = pg.render('a(href=‘/docs’) Docs', {
  filename: 'page.pg',
  warnings,
});

pg.emitWarnings(warnings);
```

`emitWarnings(warnings)` formats the flat warning records collected by
`render` and `renderFile`, and schema-version-2 warning records from `build`.
It validates
the complete array before writing anything, deduplicates records by `code`,
`filename`, `line`, `column`, and full `msg` (falling back to `message` for
minimal custom records), and writes each distinct
warning to stderr. It removes a leading `PUGNEUM:` from the displayed header,
but does not mutate the records. A record requires non-empty string `code` and
string `message` fields; the full string `msg`, `filename`, `line`, and `column`
are optional. Display clipping does not change warning identity.
For a versioned record, `severity` must be `warning`: `displayMessage` supplies
the located display, `message` supplies the full semantic detail, and
`location` supplies the filename/line/column identity. Both representations
can be mixed in one array. Filter a build's diagnostics to warnings before
passing them to this warning formatter; the CLI formats all severities.

For a multi-page build, `createWarningCollector()` returns a mutable array that
keeps only the first occurrence of each warning identity as records are pushed.
It can be passed as `warnings` and later to `emitWarnings`, avoiding retention
of duplicate formatted diagnostics while preserving first-seen order.

Compiler warnings currently use these codes:

| Code | Meaning |
| --- | --- |
| `PUGNEUM:TYPOGRAPHIC_QUOTE_DELIMITER` | A typographic quote was used literally where an ASCII attribute quote was likely intended |
| `PUGNEUM:DUPLICATE_ID` | Live structured elements use the same string ID more than once |
| `PUGNEUM:IMG_WITHOUT_ALT` | A live structured HTML `img` has no `alt` attribute |
| `PUGNEUM:UNUSED_REFERENCE` | A reference definition is not used |
| `PUGNEUM:UNUSED_FOOTNOTE` | A footnote definition is not referenced |
| `PUGNEUM:EMPTY_TOC` | A `toc` has no eligible headings |
| `PUGNEUM:UNUSED_MIXIN` | An entry-file mixin is never called |

## License

MIT
