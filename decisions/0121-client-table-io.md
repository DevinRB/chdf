# Decision 0121: Pure client-side & browser Table I/O (`@chdf/chdf/io`)

- **Date:** 2026-12-07
- **Status:** Accepted
- **Issues:** #362

## Context

In browser, edge, and serverless runtimes without a ClickHouse server or native `chdb` binary, users still have local files (CSV, TSV, JSON, NDJSON, Arrow IPC streams) and in-memory JS row arrays that they want to inspect, slice, filter, aggregate, and join with `toLocal()` or export from query results.

Previously, building an immutable `Table` required executing a query against ClickHouse or hand-constructing internal `TableImpl` structures.

## Decision

1. **Subpath export `@chdf/chdf/io` (`src/io.ts`)** — zero new runtime dependencies, browser and Node compatible, 100% pure & synchronous (L10):
   - **Readers → `Table`:**
     - `fromArrow(bytes)` — decodes Arrow IPC streams (`ArrowStream`) via `@chdf/chdf/arrow` into an immutable `Table`, round-tripping `table.toArrow()`.
     - `fromRows(rows, columns?)` — builds an immutable `Table` from JS row objects with either an explicit `SchemaSpec` (`t.*`, yielding `Table<SchemaOfSpec<Spec>>`) or automatic ClickHouse type inference.
     - `fromCsv(text, opts?)` and `fromTsv(text, opts?)` — full RFC-4180 CSV/TSV parser supporting quoted fields, embedded newlines, escaped quotes, UTF-8 BOM, configurable delimiter/header/NULL tokens, explicit `SchemaSpec`, or automatic type inference (keeping leading-zero codes as `String`).
     - `fromJson(textOrRows, opts?)` and `fromNdjson(text, opts?)` — parses JSON arrays or newline-delimited JSON into immutable `Table`s.
   - **Writers ← `Table`:**
     - `toCsv(table, opts?)`, `toTsv(table, opts?)`, `toJson(table, opts?)`, `toNdjson(table, opts?)` — lossless text/JSON serialization preserving `DecimalValue`, `InstantValue`, `DateValue`, and wide `bigint` values without IEEE-754 float precision loss (L5).
2. **Core and `chdf/sealed` isolation:** `@chdf/chdf/io` is a separate subpath export; `dist/index.js` adds zero bytes and `dist/sealed.js` remains compiler-free and Arrow-free.
3. **Playground SPA integration (`demo/`):** Expose all `@chdf/chdf/io` functions in the Monaco sandbox, `window.chdf`, and add local file import (file picker + drag-and-drop for `.csv`, `.tsv`, `.json`, `.ndjson`, `.jsonl`, `.arrow`) plus CSV/JSON result download directly in the Results toolbar.

## Consequences

- Browser and Node users can load local files into `chdf` `Table`s, slice/join/aggregate them with `toLocal()`, and export results to CSV/TSV/JSON/NDJSON/Arrow with zero server infrastructure and zero new runtime dependencies.
- `package.json` keeps `dependencies: {}` and adds `"./io"` alongside `"./arrow"`, `"./chdb"`, `"./sources"`, etc.
