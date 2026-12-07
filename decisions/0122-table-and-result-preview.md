# Decision 0122: Table and result preview across console, CLI, and VS Code

**Status:** adopted (2026-12-07).

## Context

`chdf` already pretty-prints fetched `Table`, `Column`, `Profile`, `ValueList`, `Estimate`, `Frame`, and compiled SQL objects in Node/browser consoles (`src/format.ts`) and prints aligned schema/profile tables in `chdf info` / `chdf describe` (`src/cli.ts`). Three practical preview gaps remained:

1. **Console / REPL (`LocalFrame`):** Unlike `Frame` (`[INSPECT]` summary + `frame.show(n)`), `LocalFrame` had no custom Node `util.inspect` / `toString()` summary and no `show(n?)` terminal, requiring callers to materialize `.collect()` before pretty-printing.
2. **CLI (`chdf head`, `chdf run`):** The CLI could inspect schemas (`chdf info`) and profiles (`chdf describe`) for ClickHouse tables and local files, but had no command to pretty-print sample rows from a table, local file, or exported query module directly in the terminal.
3. **VS Code extension (`editors/vscode/`):** The companion extension previewed compiled SQL, bound parameters, and advisories offline (`chdf.previewSql`), but had no opt-in way to execute a query (`LocalFrame`, `Table`, local `chdb`, or configured ClickHouse URL) and inspect result rows side-by-side in the webview.

## Decision

1. **Add `LocalFrame.show(n?: number): Table<S>` and console inspection (`[INSPECT]`, `toString()`).**
   - `LocalFrame.show(n?: number)` executes `head(n ?? 20)`, logs `formatTablePreview(table, { maxRows: table.numRows })` to `console.log`, and returns the `Table<S>` synchronously — mirroring `Frame.show(n)` (§9.5) while remaining pure of network, clock, randomness, and storage (L10).
   - `LocalFrame` implements `[Symbol.for("nodejs.util.inspect.custom")]()` and `toString()` to display a compact summary (column count, source row count, lazy pipeline steps, and column types) without executing the pipeline eagerly.
2. **Add `chdf head` and `chdf run` CLI subcommands (`src/cli.ts`).**
   - `chdf head` fetches and pretty-prints up to `--limit <n>` (default `20`) rows from a ClickHouse table (`--url` / `--local`) or local file (`--file`) using `formatTablePreview`, with `--columns`, `--max-width`, `--json`, `--csv`, and `--ndjson` output modes.
   - `chdf run <module> [exportName]` loads a `.ts` / `.js` module and pretty-prints an exported `Table`, `LocalFrame`, or `Frame` (supporting attached frames, `--url`, `--local`, `--snapshot`, `--param k=v`, `--limit`, `--json`, `--csv`, `--ndjson`).
3. **Add opt-in `chdf.previewRows` (CodeLens, command, and webview action) to `editors/vscode/`.**
   - Offline `Preview SQL` remains strictly pure and never executes queries.
   - Explicit `Preview Rows` (`chdf.previewRows`, CodeLens `Preview Rows`, or webview button) runs `.head(limit)` in an isolated Node subprocess for exported `Table`, `LocalFrame`, attached `Frame`, or detached `Frame` (via `chdf.previewUrl` / `CHDF_URL` or embedded `chdb`), rendering an aligned HTML result table with ClickHouse types, completeness banners, scan telemetry, and collapsible SQL/parameters/advisories.

## Consequences

- `spec/contracts.ts` gains one method on `LocalFrame` (`show(n?: number): Table<S>`), bringing total specified contract members from `323` to `324`, and `E-UNSUPPORTED-LOCAL` fix text (`spec/spec.md` §13, `spec/data/errors.json`, `spec/data/fixes.json`, `src/local.ts`) lists `show` alongside `head`.
- Zero new runtime dependencies are added to `@chdf/chdf`.
- All three surfaces (`console`, `cli`, `editors/vscode`) share consistent, completeness-aware tabular previews without weakening explicit execution (L1) or synchronous purity (L10).
