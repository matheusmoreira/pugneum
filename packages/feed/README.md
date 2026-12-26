# pugneum-feed

Atom and RSS feed generator for pugneum sites.

Reads compiled HTML output and generates standard feed files.
It extracts article metadata from index and article pages,
then serializes it into Atom (RFC 4287) and RSS 2.0 formats.

This is a post-compilation step.
It operates on HTML files, not `.pg` templates.

## Installation

    npm install pugneum-feed

The feed generator requires Node.js 22.13 or newer.

## Configuration

Add a `feeds` key to `pugneum.json`:

```json
{
  "feeds": {
    "url": "https://example.com"
  }
}
```

All `feeds.*` fields are optional. Values are extracted from HTML when the
corresponding JSON property is absent. A property that is present is the
override even when its string is blank, so blank required metadata is rejected
instead of silently falling back to HTML.

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `true` | Toggle feed generation on/off |
| `url` | Effective `<base href>`, or index directory URL | Feed home directory URL (absolute HTTP(S), e.g. `https://example.com/blog/`); does not set the output mount |
| `title` | From `<title>` | Non-empty feed title (required for both formats) |
| `author` | From `<meta name="author">` | Default author for Atom entries; may be omitted when every entry has an article author |
| `description` | From `<meta name="description">` | Feed description (required for RSS) |
| `buildDate` | Build-start instant | Exact ISO-8601 build date/datetime used by RSS and invalid publication fallbacks |
| `index` | `index.html` | Index page to parse |
| `selector` | `article` | Literal tag name for [article content](#article-pages), with the restricted alphabet described below |
| `atom` | `atom.xml` | Atom output filename |
| `rss` | `rss.xml` | RSS output filename |

`index`, `atom`, and `rss` are rooted relative names, not operating-system
paths. `index` is resolved beneath `outputDirectory`; `atom` and `rss` are
resolved beneath `writeDirectory`. Absolute names, `..` escapes, symlinked
components, and non-regular files are rejected. Article `href` values have a
separate URL-to-file mapping; this path rule does not imply that query,
fragment, or percent-encoded URL forms are filesystem names.

When generating feeds, the feed home `url` must be absolute — it must include an HTTP(S) scheme and host
(`https://example.com/`). A path-only or protocol-relative value such as
`/blog/` or `//cdn/` would produce feeds whose identifiers and links are not
absolute, which feed readers cannot resolve, so it is rejected with a
`FEED_INVALID_URL` error. The home is a directory URL and cannot contain
credentials, a query, or a fragment; its pathname is canonicalized with a trailing slash.
It supplies the feed's identifier and home link, independently of the output root.

Set top-level `siteUrl` to the public directory URL of `outputDirectory`, for
example `"siteUrl": "https://example.com/blog/"`. Then an article at
`outputDirectory/articles/post.html` is published at
`https://example.com/blog/articles/post.html`. With `siteUrl` set to
`https://example.com/`, the same public URL requires the physical file
`outputDirectory/blog/articles/post.html` instead. No files are moved by this option.

Without `siteUrl`, the output mount defaults to `/`. Its origin is inferred from
an absolute HTML `<base href>`, then from `feeds.url` if no such base exists;
neither value's pathname becomes a mount. Set `siteUrl` explicitly for subdirectory
deployments. If no absolute public URL can be determined, generation fails.
With `siteUrl` set and `feeds.url` omitted, an absent, empty, or ASCII-whitespace-only
`<base href>` defaults the feed home to the index's public directory.

Configured Atom/RSS output names remain literal filesystem paths, while
URL-delimiter characters in those names are percent-encoded in public self
links beneath `siteUrl`, independently of the feed home and HTML base.
Each configured name controls the corresponding filesystem destination
and advertised Atom/RSS self URL; no serializer or CLI fallback hard-codes the
default names after configuration is resolved.
Repeated native separators and `.` segments are normalized before publication
and URL encoding. On POSIX, a backslash is a literal filename character and is
encoded as `%5C`; on Windows, it separates directories. A trailing separator
does not name a regular output file and is rejected as an invalid option.

The resolved feed title and every resolved entry title must contain non-space
text. The article's HTML `<head><title>` takes precedence. A missing, empty or
whitespace-only article title falls back to the index link text. If both are
blank, generation fails with `FEED_MISSING_ENTRY_TITLE`. Atom entry authors resolve
from the article first and then the feed-level author. Generation fails with a
coded diagnostic if an entry has neither. When every Atom entry supplies its
own author, the feed-level `<author>` may be absent; this also permits a new,
empty feed to omit an author. RSS creators are optional in the format.
Pugneum writes the same resolved author for each entry in both feeds.

The generator writes Atom and RSS separately, in that order. By default each file replaces
its destination only when complete. A standalone RSS write failure can leave a
new Atom file alongside an older RSS file. Pugneum site builds write both files
into staging with `exclusive: true` and publish the site only if the entire build succeeds.

## HTML conventions

### Index page

The index page provides feed metadata via standard HTML elements
and lists articles via elements with a `data-published-at` attribute.
For each outermost nonempty date, the generator uses the first `a` with a
nonempty `href` on or inside that element. An SVG `xlink:href` alone does
not count as an entry link and stays unchanged in article content. It skips entries without a link
and ignores nested dates. If a card has several links, put the date directly
on the article link so a byline cannot become the entry.

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <base href="https://example.com/">
  <title>My Site</title>
  <meta name="author" content="Author Name">
  <meta name="description" content="Site description">
</head>
<body>
  <ul>
    <li data-published-at="2025-01-15">
      <a href="articles/first.html">First Article</a>
    </li>
    <li data-published-at="2025-02-20">
      <a href="articles/second.html">Second Article</a>
    </li>
  </ul>
</body>
</html>
```

`data-published-at` and `feeds.buildDate` accept a real ISO-8601 calendar date
(`YYYY-MM-DD`) or a datetime with hours and minutes, optional seconds (and
fractional seconds), and an optional `Z` or `+HH:MM`/`-HH:MM` offset. Date-only
values mean midnight UTC. Datetimes with no zone also mean UTC, so output is
independent of the build machine's timezone. The UTC year must still be
between 0000 and 9999 after applying the offset.
Invalid or overflowing values (for example `2026-02-30`, an hour of `24`, or a
non-ISO string) use the one feed build timestamp for entry serialization
instead of being normalized to another instant. An invalid configured
`feeds.buildDate` is a `PUGNEUM:FEED_INVALID_BUILD_DATE` error, including while
feeds are disabled. Empty publication attributes are not entries. Valid entries
are ordered by their UTC instant regardless of authored offset; equal instants
retain document order, and invalid values remain stable after valid entries.

Sorting and Atom timestamps preserve fractional seconds beyond milliseconds.
RSS displays whole seconds. The generator captures one build instant before
reading input. If `feeds.buildDate` is present, that exact
normalized instant is used; otherwise the build-start clock is read once. Atom
`updated` is the newest valid authored publication instant, falling back to the
build instant when no valid publication exists (including an empty feed). RSS
`lastBuildDate` is always the build instant. Atom `published`/`updated` and RSS
`pubDate` for an invalid authored publication also use that same build instant.

The index `<html lang>` value is copied to `xml:lang` on the Atom `<feed>` root
and to RSS `<channel><language>`. Both are omitted when the HTML has no language.

Article `href` values resolve against the index's public file URL, honoring its
first effective HTML `<base href>`. Relative, root-relative, and absolute forms
of the same public URL read the same file beneath `outputDirectory`. The mount
prefix is removed and the pathname is percent-decoded for file lookup; query
and fragment remain only in the public entry URL. Parent references such as
`../post.html` follow ordinary URL resolution and must remain inside the mount.
External origins, paths outside the mount, non-local schemes, malformed escapes,
raw backslashes, and encoded native path separators are rejected before article
reads. On POSIX, `%5C` and `%3A` name literal backslashes and colons in filenames;
on Windows, backslashes separate path components and colons cannot name files.
Setting `feeds.url` changes metadata, not this document resolution.

Directory URLs read the directory's `index.html`, including the output root.
A slashless directory link uses the slash-terminated URL as the base for its
article content. Preview and feeds collapse repeated separators after the mount
prefix and use the configured mount pathname for aliases of the output root.
The public entry link preserves its authored pathname, query, and fragment.
A slash after a regular filename
does not select that file. Top-level `extensionless` defaults to `false`.
Set `"extensionless": true` to try the path plus `.html` after an exact file
and directory index are both absent. This also supports dotted slugs such as
`release.v2`. The option changes physical lookup only: entry URLs and authored
links remain extensionless. Directory URLs ending in `/` never use this fallback.
In `pugneum.json`, the same option controls feed generation, link checking, and
preview; enable it when the deployed host serves extensionless HTML URLs.

### Article pages

Each article page provides per-entry metadata via `<meta>` tags.
The generator takes the contents of the first element matching `selector`
(default `article`). A missing match produces an empty entry body.

The selector starts with an ASCII letter. Remaining characters can be ASCII
letters, digits, hyphens, underscores and colons. Matching ignores ASCII
case. A colon is literal and CSS operators have no special meaning. To include
a custom tag such as `x-chart.v2` or `x-café`, wrap it in an `article` and
select the wrapper.

Metadata `name` values are matched ASCII-case-insensitively, as in HTML; when
the same name appears more than once, the first element supplies the value.
`<meta name="keywords">` (a comma-separated list) is emitted as feed
categories: `<category term="...">` in Atom and `<category>` in RSS.

The reader uses parse5 to parse pages and serialize the selected HTML.
This can insert implied elements such as `<tbody>` or change the spelling of
character references. HTML text in `<textarea>` is escaped once. SVG and
MathML CDATA sections contribute their text. When the first text in an HTML
`pre` or `textarea` starts with a visible newline, the serializer adds a newline
immediately after the opening tag. The feed reader consumes it during HTML
parsing, preserving the visible blank lines.

Extraction ignores ordinary HTML `<template>` contents when selecting metadata,
dated entries, entry links, and article bodies. SVG titles are not document
titles. Template markup inside the selected article remains part of its stored
content, with the same URL rewriting as the surrounding article.

Relative URLs in entry content are rewritten to absolute URLs. The article's
first `<base href>` supplies the base when it supports relative URLs. Otherwise,
the base is the document URL served by preview. This keeps root-relative,
document-relative, parent-relative, and query-only `href`/`src`/`poster`/`srcset`
values on `a`/`img`/`source`/`video`/`audio`/`iframe` meaningful in a feed reader.
Use absolute URLs for other elements, such as `track` or an SVG `image`.
Fragment-only, already-absolute, protocol-relative, and explicit-scheme values
are left unchanged.
`srcset` candidate tokenization preserves comma-bearing data URLs and paths,
empty candidates, descriptors, and spacing. Form feeds become ordinary spaces
because XML cannot represent them. The same URL policy applies to each candidate.

```html
<!DOCTYPE html>
<html>
<head>
  <title>First Article</title>
  <meta name="description" content="Summary of the article">
  <meta name="author" content="Author Name">
  <meta name="keywords" content="topic, example">
</head>
<body>
  <article>
    <p>Full article content goes here.</p>
  </article>
</body>
</html>
```

## Programming interface

```js
const generateFeeds = require('pugneum-feed');

generateFeeds({
  outputDirectory: 'site',
  feeds: {
    url: 'https://example.com',
  },
});
```

The CommonJS package exports this one generation function. URL rewriting,
extractors, and individual serializers are implementation details rather than
additional package-root exports.

This reads `site/index.html`, discovers articles,
and writes `site/atom.xml` and `site/rss.xml`.

The top-level options (siblings of `feeds`) are:

| Option | Default | Description |
|--------|---------|-------------|
| `outputDirectory` | — (required) | Directory of compiled HTML to read from |
| `writeDirectory` | `outputDirectory` | Directory to write the feed files to |
| `exclusive` | `false` | Create new files directly in disposable staging. Existing files fail. A failed write may leave partial output. |
| `siteUrl` | Root `/` at the inferred origin | Public HTTP(S) directory URL corresponding to the output root |
| `extensionless` | `false` | Allow `.html` lookup after exact-file and directory-index lookup; keep authored entry URLs |
| `feeds` | `{}` | The `feeds.*` configuration above |
| `compilationLimits` | Pugneum defaults | Per-resource overrides for this feed run |
| `compilationContext` | New local context | Shared build-wide context created by `pugneum-error`; cannot be combined with `compilationLimits` |

`outputDirectory`/`writeDirectory` are top-level options, distinct from the
`feeds.*` keys (which live under the `"feeds"` object in `pugneum.json`).
`writeDirectory` defaults to `outputDirectory`, so feeds are written back into
the directory they were read from unless a separate destination is given; feed
filenames (`atom`/`rss`) are resolved against it.

Option types, filenames, selector and build date are validated before any
input is read, even when `feeds.enabled` is `false`. Validation of the feed
home URL and required metadata occurs after reading the index for enabled
feeds. Text consisting only of whitespace and characters unavailable in XML
counts as blank. `outputDirectory` is a
required non-empty string; `writeDirectory` must be a non-empty string when
provided; `extensionless` must be a boolean; `feeds` must be an object;
`enabled` must be a boolean; and every
other supported `feeds.*` value must be a string. `index`, `atom`, and `rss`
must be non-empty relative filenames that stay below their configured roots
after normalization, and `selector` must follow the [article tag rules](#article-pages). Internal
parent components such as `unused/../index.html` are allowed; terminal
directory components such as `index.html/.` are rejected. Atom and RSS
names must also resolve to different destinations after path normalization.
Neither name may resolve to the output root or serve as the other name's
parent directory; shared parents such as `feeds/atom.xml` and `feeds/rss.xml`
are allowed.
Invalid option types or lexical filenames raise `PUGNEUM:FEED_INVALID_OPTIONS`
before filesystem access. An invalid `feeds.buildDate` raises
`PUGNEUM:FEED_INVALID_BUILD_DATE` at the same point.

Feed generation uses the directory's actual filename rules when comparing
different spellings. A case-sensitive directory can supply distinct
`post.html` and `POST.html` articles, including on Windows. If Atom and RSS
names identify the same output entry, generation rejects the pair before
publishing either feed.

When the input and write directories overlap, neither feed may replace the
index or an article file used to generate it. Once the actual roots and article
files are known, a collision raises `PUGNEUM:FEED_INVALID_OPTIONS` before
publication. This includes directory indexes and HTML files selected by
extensionless lookup. An output also cannot take precedence over a selected
article by creating an exact file or directory index at its public URL. A separate write directory can use the same relative
filename. Resolved metadata failures use `PUGNEUM:FEED_MISSING_TITLE`,
`PUGNEUM:FEED_MISSING_ENTRY_TITLE`, `PUGNEUM:FEED_MISSING_AUTHOR`, or the
existing RSS `PUGNEUM:FEED_MISSING_DESCRIPTION` diagnostic before output setup.

The reader checks a regular file's size against the remaining source budget
before allocating its contents and charges the bytes read. Generation charges
discovered entries before article reads and each Atom/RSS UTF-8 chunk before
writing it. Entries sharing an article path and public URL
apart from its fragment reuse one read and parse; their public identifiers
remain distinct. Paths and query strings retain separate content identities.
Exceeding `sourceBytes`, `feedEntries`, or cumulative
`outputBytes` throws `PUGNEUM:COMPILATION_LIMIT_EXCEEDED` with `resource`,
`attempted`, and `limit`. The default atomic writer discards the incomplete
file. With `exclusive: true` a partial file may remain. Discard the staging
tree after a failure.

## License

MIT
