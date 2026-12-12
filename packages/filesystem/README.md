# pugneum-filesystem

Rooted file reads and transactional publication for Pugneum packages.

```js
const rootedFilesystem = require('pugneum-filesystem');

const files = rootedFilesystem('site');
const index = files.readFile('index.html', 'utf8');
files.ensureDirectory('feeds/archive');
files.writeFileAtomic('atom.xml', xml, 'utf8');
files.writeFilesTransaction([
  {path: 'atom.xml', data: atomXml, options: 'utf8'},
  {path: 'rss.xml', data: rssXml, options: 'utf8'},
  {path: 'obsolete.xml', remove: true},
]);
```

The returned frozen object exposes:

- `root`, the canonical configured root for diagnostics only;
- `readFile(relative, options)`, which returns the same values as
  `fs.readFileSync`. An object option may additionally contain a non-negative
  safe-integer `maxBytes` limit, which is removed before forwarding the other
  options to Node;
- `statFile(relative, options)`, which returns the verified regular file's
  `fs.Stats` without reading its content; `options.maxBytes` optionally applies
  the same metadata size preflight as `readFile`;
- `ensureDirectory(relative)`, which creates checked descendant directories;
- `assertWritableFile(relative)`, which validates a destination without
  publishing; and
- `writeFileAtomic(relative, data, options)`, which publishes one regular file;
  and
- `writeFilesTransaction(files)`, which stages and publishes a set of distinct
  regular-file writes and removals with rollback on failure; and
- `prepareDirectoryReplacement(destination)`, which snapshots an existing or
  absent directory destination and returns a one-use publication function.

The module also exports `ERROR_CODES` and `RootedFilesystemError`. Callers
should route failures by the stable codes `PATH_ESCAPE`, `NOT_REGULAR_FILE`,
`NOT_DIRECTORY`, `LIMIT_EXCEEDED`, and `WRITE_FAILED`; error-message text and the canonical
`root` string are not containment APIs. Transaction write/commit failures use
`WRITE_FAILED` and expose the affected requested path as `error.path`.

The configured root is a trusted boundary and may itself be a symlink. Its
canonical identity is recorded and verified for every operation. Requested
paths are relative names and must be strict descendants of that root; absolute
paths are rejected even when they spell an in-root file. Reads and writes
reject lexical escapes, symlink components, and non-regular leaf entries. The
read and write operations do not create missing parent directories
automatically.

`readFile` records the expected file identity, opens with `O_NOFOLLOW` and
`O_NONBLOCK` where available, verifies the opened descriptor with `fstat`, and
reads from that descriptor. Nonblocking open prevents a regular file swapped
to a FIFO from hanging before the descriptor type check. On systems exposing
descriptors through `/proc/self/fd` or `/dev/fd`, the opened object's canonical
location must still be inside the root. `ensureDirectory` creates descendant
directories one component at a time through the same checked parent boundary.
When `maxBytes` is present, the already-verified regular-file size is checked
before reading. The descriptor is then read in bounded chunks, with one extra
byte used to detect excess even if the file grows or reports a zero size.
Decoding happens only after the byte limit is satisfied. An oversized file
throws `LIMIT_EXCEEDED` with the metadata size or observed byte count in `size`,
plus `maxBytes` and the requested `path`.

`statFile` uses the same path, root-identity and opened-descriptor checks as
`readFile`. Its metadata is a snapshot, not a guarantee about future reads.

`writeFileAtomic` opens an exclusive temporary regular file in the destination
directory, writes and syncs it, atomically renames it over the final name, and
syncs the containing directory where the platform permits directory handles.
Existing symlinks and non-regular destinations are rejected. Replacing an
existing hard-linked file changes only the destination name; it does not
truncate the other link's inode. `assertWritableFile` performs the same static
destination checks without publishing.

`writeFilesTransaction` validates every distinct destination before creating a
temporary file, then writes and syncs all temporary siblings before changing a
final name or removing an existing one. Existing destinations are preserved
with private same-directory rollback links. If a later rename or removal
fails, already-published fresh files are removed and replaced/removed prior
files are restored before the error returns. The first successful directory
sync is the commit point. Cleanup is retried after that point, and a cleanup or
handle-close error cannot turn a durable publication into a reported failure
that no longer has a complete prior set to restore. Known temporary and
rollback names are cleaned up on both success and failure. A write record
supplies `path`, `options`, and either whole-file `data` or an iterable of
`chunks`; a removal record supplies `path` and `remove: true`. Removing an
already absent path is a checked no-op. Chunk iterables are consumed one file
at a time, allowing large outputs to be staged without retaining every
complete document in memory.

A batch must have distinct destinations even when every removal is absent.
On Linux, a single absent removal or a set of unambiguously different absent
paths needs no staging write. If the names could coincide under case folding
or Unicode normalization (for example, `Post.html` and `post.html`), preflight
checks the destination volume. This can require creating a private temporary
directory under their nearest existing parent. If that parent denies the
probe, the batch fails
with `FILESYSTEM_WRITE_FAILED` before consuming any chunks. This can also
happen on a case-sensitive volume.

DOS short names can depend on the other entries in their directory. When a
prospective short name could alias another destination, preflight briefly creates
empty directories at the proposed spellings in the checked parent. It verifies
their identities and removes them before consuming chunks. Existing regular files
retain their contents throughout this check.

For a wholly disposable output directory, prepare its replacement before building:

```js
const parent = rootedFilesystem('build');
const publish = parent.prepareDirectoryReplacement('site');
// Populate and finish writing build/staged-site using the usual rooted APIs.
const {directory, cleanupError} = publish('staged-site');
```

The staging and destination paths must name distinct sibling directories inside
the root. Their parent must already exist. Preparation does not change the
destination. Publication rechecks the parent and the destination identity, moves
the old tree into a private backup, and moves staging into its place. Every old
entry is replaced, including files absent from the new tree. Staging is consumed
on success; the destination retains its previous basic permission bits, or uses
ordinary directory creation permissions when first created. Symlink entries cannot
serve as the staging or destination directory; a configured symlinked root follows
the ordinary root policy above. The returned `directory` is the canonical path
of the published tree, including the volume's spelling of a newly created name.
For an ancestor that grants traversal permission but denies listing, its native
realpath spelling is retained.

Failure before commit restores the previous tree and staging where possible.
An unrecoverable rollback throws `WRITE_FAILED`, names the retained previous tree
in its message, and exposes its `recoveryPath`. If housekeeping also fails before
commit, the publication error carries `cleanupError`. Its `artifactPath` names
a backup directory that could not be removed. After commit, backup cleanup or
handle-close failures return a `cleanupError` instead of reporting publication as
failed. The caller should surface that error as a housekeeping warning.

This is a rollback-protected pair of renames, not an atomic directory exchange.
There is a brief interval when the destination pathname is absent. An interrupted
process or system crash can leave the private backup requiring recovery; this API
does not provide crash recovery. Stage on the destination's filesystem and finish
writing staged content before publication.

## Concurrency and platform boundary

Linux and other systems with a descriptor pathname namespace resolve temporary
and final names through a held parent-directory descriptor. This keeps
publication tied to the directory that was checked. Node does not expose a
portable `openat`/`renameat` API, and Windows does not expose a pathname for an
open directory handle through `node:fs`. On those platforms the fallback
rechecks canonical parent identity immediately before publication. It rejects
static links and ordinary replacements, but it cannot promise protection from
an attacker continuously swapping ancestor directories during the operation.
Callers needing that hostile-concurrent-mutation guarantee must isolate the
build root with operating-system permissions or a sandbox.

Each final rename is atomic. No portable filesystem primitive swaps multiple
independent names at the same instant, so a reader racing a successful
multi-file commit can observe the short transition between renames. The
transaction guarantee is that a failed call restores the prior complete set
(or removes every fresh destination); it never returns with a knowingly mixed
set. An unrecoverable rollback failure is reported as `WRITE_FAILED`, retains
any surviving rollback link for manual recovery, and names the affected path.

Regular hard links are allowed for reads because a filesystem inode has no
portable canonical "original pathname." The configured root and permission to
create entries inside it are therefore part of the trust boundary. Atomic
publication is safe for a hard-linked destination: renaming replaces only the
destination name and never truncates the inode referenced by its other names.

## Public URL mapping

`require('pugneum-filesystem/site-mapping')` creates a pure mapping between an
output directory and its public HTTP(S) directory URL:

```js
const createSiteMapping = require('pugneum-filesystem/site-mapping');
const site = createSiteMapping('https://example.com/blog/');
site.url('articles/post.html'); // URL: https://example.com/blog/articles/post.html
site.path('https://example.com/blog/articles/post.html?q#id'); // articles/post.html
```

The frozen mapping exposes normalized `href` and `pathname` strings. `url` accepts
a relative native filesystem path and returns a fresh URL with literal filename
segments encoded. `path` accepts an absolute URL and returns a decoded native
relative path, or `null` for another origin or a path outside the mount. The root
itself maps to an empty string. Query and fragment do not affect file lookup.
Equivalent percent encodings match; malformed escapes, encoded native path
separators, and NUL throw. On POSIX, backslashes and colons are literal filename
characters and round-trip as `%5C` and `%3A`. On Windows, backslashes separate
native path components; encoded backslashes and colons cannot name output files.
Directory URLs cannot contain credentials, query, or fragment. This helper does
no IO; use the rooted APIs to verify containment and file type.

`site.locate(absoluteUrl)` returns `null` outside the mount, or a record with
the same native `path`, the resolved authored `href`, and
`documentUrl(directory = false)`. This method returns a fresh URL describing
the served document: repeated separators after the mount collapse, directory
indexes receive a trailing slash, and root aliases use the configured mount.
Query, fragment, and ordinary percent-encoded segment spellings are retained.
Pass the selected candidate's `directory` flag after checking the filesystem.

### Published file lookup

`require('pugneum-filesystem/site-mapping').fileCandidates(filename, extensionless = false)`
returns ordered `{path, directory}` candidates for a native relative path already
produced by `site.path`. A slashless path tries the exact file, then its
`index.html`, then (only with `extensionless: true`) the path plus `.html`.
The fallback also supports dotted slugs such as `release.v2`. Empty paths and
paths ending in the native separator only select their `index.html`.
`directory` identifies an index selected through a directory URL; consumers use
it for slash redirects and relative content URL resolution. This helper does no
IO and does not change authored URLs. Callers verify regular files and stop on
errors other than missing files or incompatible file types.

### Document bases

`require('pugneum-filesystem/site-mapping').resolveDocumentBase(baseHref, documentUrl)`
returns `{url, authored}`. A usable authored base resolves against the document
URL and sets `authored` to `true`; absent, empty, ASCII-whitespace-only, malformed, or opaque bases fall back
to the document URL with `authored: false`. The flag lets metadata consumers
default to the document's directory when an authored base cannot be used.

## License

MIT
