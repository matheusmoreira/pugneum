# AGENTS.md

Repository guidance for coding and review agents.

## Working agreement

- Treat the checked-out product branch as the source of truth.
- Keep plans, review ledgers, prompts, and other private working artifacts in the registered orphan `ai` worktree; never merge that branch into product history.
- Preserve unrelated worktree changes, stage explicit paths only, and never push without explicit permission.
- Prefer small, focused implementation commits after the relevant tests and formatting checks pass.

## Project

Pugneum is a static HTML template engine forked from Pug. All dynamic/JavaScript features have been removed — templates are pure structure, never code. This is a core design principle: never propose conditionals, loops, expressions, or anything requiring runtime evaluation. New syntax must desugar to existing HTML primitives.

## Commands

```bash
npm install              # Install all workspace dependencies
npm test                 # Run all tests (node:test across all packages)
npm run test:update-snapshots  # Regenerate all snapshot files after intentional output changes
npm run format           # Format all JS files with prettier
npm run prettier:check   # Check formatting without writing

# Run a single package's tests
node --experimental-test-snapshots --test packages/lexer/test/index.test.js

# Run all tests in one package
node --experimental-test-snapshots --test 'packages/renderer/test/*.test.js'
```

## Architecture

npm workspaces monorepo. The compilation pipeline is a strict linear sequence — each stage takes an AST (or tokens) and returns a transformed version:

```
source string
  → lexer      emits tokens and preserves authored inline-source spans
  → parser     interprets inline syntax and builds the AST
  → loader     resolves file dependencies (include/extends), recursively lexing+parsing them
  → linker.assemble  assembles inheritance, includes, and named blocks
  → filterer         applies filters (highlight.js, prismjs, table, etc.) with typed dispatch
  → linker.resolve   expands mixins and resolves references, footnotes, and table of contents
  → renderer   generates HTML string from final AST
```

Orchestrated in `packages/pugneum/lib/compile.js`: the shared entry compiler runs the entire pipeline for strings, files, and directory builds. `packages/pugneum/index.js` exposes the public render functions, `createWarningCollector`, and `emitWarnings`. Warning deduplication uses the private `warningKey` helper. Stages consume the input tree once. Only the entry compiler and loader parse source. Discard failed trees and rebuild from input.

Cross-cutting packages:
- **walker** — depth-first AST traversal with before/after hooks, used by loader, linker, and filterer
- **error** — error factory attaching source context (±3 lines) and location info, used throughout

Filter plugins (`packages/filter/`) are dynamically loaded by naming convention (`pugneum-filter-*`). Every filter must declare `exports.type` as one of:
- `text` — literal `Text`, escaped when passed into an HTML filter or rendered in ordinary HTML text
- `html` — trusted `Html` output, passed through as-is (used by prismjs, highlight.js, code and table)

All callbacks return strings. Block and include filters use the same two types. The table filter escapes literal cells and emits HTML.

## Testing

Uses Node.js native test runner (`node:test`) with `node:assert/strict`. No external test framework.

**Shared test cases** live in `/test-cases/` — `.pg` input files shared across package tests. Some have paired `.html` files for expected output.

**Snapshot testing** via `t.assert.snapshot()` — most packages snapshot their output (tokens, AST, HTML). Snapshot files are `*.test.js.snapshot` alongside test files.

**Error tests** — packages have `test/errors/*.pg` files that are snapshot-tested for expected error codes, messages, and locations.

**Renderer tests** build AST nodes directly with helper functions rather than running the full pipeline.

## Code Style

Prettier with: `singleQuote: true`, `bracketSpacing: false`, `trailingComma: 'all'`. Repository tools use Node.js >=22.13.0 and npm 10.9.9. CommonJS (`require`/`exports`).

## Template Syntax (unique to pugneum)

Beyond standard Pug syntax, pugneum adds:

### Inline shorthands

Pugneum's inline shorthands use three delimiter types, each signaling when content is resolved:

- `()` — self-contained / immediate, expanded by the parser
- `[]` — reference / deferred: content is a name resolved by the linker against a `references` block
- `{}` — substitution / binding: variable name resolved from mixin scope in link.resolve

Self-contained shorthands (`sigil(content)`):
- `@(url text)` — inline link → `<a href="url">text</a>`
- `!(src alt)` — inline image → `<img src="src" alt="alt">`; supports extra attributes via `!(src alt)(attrs)`
- `*(text)` — inline strong → `<strong>text</strong>`
- `_(text)` — inline emphasis → `<em>text</em>`
- `~(text)` — inline del → `<del>text</del>`
- `&(text)` — inline ins → `<ins>text</ins>`
- `^(text)` — inline sup → `<sup>text</sup>`
- `%(text)` — inline kbd → `<kbd>text</kbd>`
- `,(text)` — inline sub → `<sub>text</sub>`
- `` `(code) `` — inline code → `<code>code</code>`; content is literal (no inner shorthand processing)
- `?(abbr expansion)` — inline abbr → `<abbr title="expansion">abbr</abbr>`; without expansion: `<abbr>abbr</abbr>`
- `#(tag text)` — inline tag interpolation → `<tag>text</tag>`
- `#(+mixin(args))` — inline mixin call

Reference shorthands (`sigil[name content]`):
- `@[ref text]` — reference link (URL defined in `references` block)
- `![ref alt]` — reference image (URL defined in `references` block); supports extra attributes via `![ref alt](attrs)`
- `^[name]` — footnote reference (content defined in `footnotes` block); generates numbered markers with DPUB-ARIA roles. Backlinks require a live marker in the same scope as the list

Substitution:
- `#{var}` — variable interpolation in text and attributes (mixin arguments only); names match `[a-zA-Z_?-]`

Shorthands nest: `*(strongly _(emphasized `(code)))` works. Balanced parentheses in content are handled by depth tracking. Escaped sigils (`\*(`, `\_(`, etc.) produce literal text.

### Other syntax
- `mixin name(first second?)` — `?` is part of the name, referenced as `#{second?}`. Trailing arguments can be omitted.
- Named mixin blocks — `block name` inside a mixin defines a named slot; callers fill slots with `block name`, `append name`, or `prepend name`; a mixin may combine an unnamed `block` with named blocks, in which case caller content not inside a named block fills the unnamed slot
- `given name` — inside a mixin, renders its subtree only if the caller names the block `name` (presence; an empty `block name` still fires it, yielding an empty wrapper); enables structural conditional rendering without expressions (wrapper elements absent when the slot is never named)
- `toc` — generates navigation for eligible headings with IDs. Labels include the displayed footnote numbers. `toc(class=wide)` adds attributes to the generated navigation, with `role` and `aria-label` reserved
