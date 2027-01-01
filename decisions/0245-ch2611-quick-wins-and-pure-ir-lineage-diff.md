# 0245: ClickHouse 26.8–26.11 quick wins and pure-IR lineage/diffing (`@chdf/chdf/seal`)

2027-01-01 · accepted · issue #748

**Context.** Live verification against both the baseline LTS container (`ch268`, ClickHouse `26.8.51.4`) and the latest release container (`chnew`, ClickHouse `26.12.3.7`) established exact availability and syntax across five ClickHouse 26.8–26.11 capabilities, alongside demand for pure-IR governance and parity-diffing helpers without growing `core.gzip` (pinned at `498,511 B` against the `512,000 B` ceiling):

| Capability | ClickHouse `26.8.51.4` | ClickHouse `26.12.3.7` |
| :-- | :-- | :-- |
| `Vortex` format (`system.formats`) | absent | present (`is_input = 1`, `is_output = 1`); `file('….vortex', 'Vortex')` write/read succeeds |
| `Arrow` `clickhouse.opaque` extension metadata | absent (`meta: null`; `JSON` Arrow output throws `NOT_IMPLEMENTED`) | emitted on `Binary` (`ARROW:extension:name = 'clickhouse.opaque'`, `ARROW:extension:metadata = '<ClickHouse type>'`, including `AggregateFunction(...)`, `JSON`, `JSON(SHARED …)`) |
| `system.functions.signature` | absent (`Code: 47 UNKNOWN_IDENTIFIER`) | present (`String`; 1,603/2,069 functions non-empty, 87,889 total bytes) |
| `materialized_views_populate_atomically` setting | present (default `1`); valid on `CREATE MATERIALIZED VIEW`, rejected on `INSERT INTO` (`Code: 115`) | present (default `1`); valid on `CREATE MATERIALIZED VIEW`, rejected on `INSERT INTO` (`Code: 115`) |
| `JSON(SHARED …)` typed paths | syntax error (`Code: 62`) | supported; `CREATE TABLE` normalizes dotted paths with backticks (e.g. ``JSON(max_dynamic_paths=16, SHARED a UInt64, `meta.tag` LowCardinality(String))``) |

**Decision.**

1. **Object storage `Vortex` format (`src/sources.ts`):** Add `"Vortex"` to `ObjectFormat` and `".vortex": "Vortex"` to `FORMAT_EXT` in `detectFileFormat()`. Zero impact on `core.gzip`.
2. **Arrow IPC File & `clickhouse.opaque` (`src/arrow.ts`, `src/codec.ts`, `tools/build.ts`):**
   - Export `decodeArrowFile` (already implemented for `arrowCodec.decodeFile`), add and export `encodeArrowFile` via shared `encodeArrowIpc(table, "stream" | "file")` using Flechette's `{ format: "file" }`, and add and export `readArrowFileMeta(bytes)` to inspect Arrow IPC File footer/schema metadata without decoding row payloads. Add optional `encodeFile?` on `ArrowCodec`.
   - Recognize `ARROW:extension:name === "clickhouse.opaque"` in `resolveField()` without throwing or dropping columns, preserving `ARROW:extension:metadata` as `{ kind: "opaque", text }` (wrapped in `Nullable(...)` when nullable). Because ClickHouse 26.12 writes binary ClickHouse serialization inside `clickhouse.opaque` for `JSON` and `AggregateFunction`, columns stay typed as `opaque` rather than pretending the payload bytes are UTF-8 JSON text.
3. **Graceful `system.functions.signature` probing (`spec/contracts.ts`, `src/pull.ts`, `src/catalog.ts`, `src/connect.ts`, `src/cli.ts`, `tools/pull.ts`):**
   - Add optional `readonly signatures?: Readonly<Record<string, string>>` to `ServerFunctions` and `CatalogSnapshotLike.functions`, and validate it in `src/catalog.ts`.
   - Keep `STATEMENTS.functions` unchanged for backwards compatibility and add `FUNCTIONS_WITH_SIGNATURE_SQL` selecting `name, toString(is_aggregate) AS aggregate, signature`. Live callers probe `FUNCTIONS_WITH_SIGNATURE_SQL` first and fall back to `STATEMENTS.functions` on `Code: 47` / `UNKNOWN_IDENTIFIER` / missing `signature` column (checking code `47` before HTTP `404` since ClickHouse returns HTTP `404` for `UNKNOWN_IDENTIFIER`).
   - `snapshotOf()` attaches `functions.signatures` only when at least one non-empty `signature` string is returned, keeping all existing snapshots and committed goldens byte-for-byte unchanged. `typesOf()` emits `readonly signatures` inside `<Name>Functions` only when `{ functions: true }` is requested and `signatures` is non-empty.
4. **Atomic MV population setting (`spec/contracts.ts`, `src/mv.ts`):**
   - Add optional `readonly populateAtomically?: boolean` to `MvSynthesisOptions`. When `true`, emit `SETTINGS materialized_views_populate_atomically = 1` on incremental `CREATE MATERIALIZED VIEW ... TO ... AS ...` DDL and include `materialized_views_populate_atomically = 1` in the `SETTINGS` clause on refreshable MV DDL.
   - Do **not** emit `materialized_views_populate_atomically = 1` on `INSERT INTO ...` backfill statements, because both ClickHouse `26.8.51.4` and `26.12.3.7` reject it there with `Code: 115 UNKNOWN_SETTING`.
5. **Typed `JSON(SHARED ...)` columns (`spec/contracts.ts`, `src/dtype.ts`, `src/types.ts`, `src/catalog.ts`, `src/pull.ts`, `src/ddl.ts`, `tools/build.ts`):**
   - Extend `ChDtype`'s `json` variant with optional `readonly shared?: readonly { readonly path: string; readonly dtype: ChDtype }[]`.
   - Update `parseDtype()` to parse `SHARED <path> <type>` entries (including ClickHouse's backtick-quoted dotted paths and leading options like `max_dynamic_paths=16`) while preserving exact `text`, and update `formatDtype()` to emit canonical `JSON(SHARED ...)` when `text` is absent.
   - Add pure L8-validated `json(options?)` (`JsonTypeOptions`) in `src/types.ts` and re-export it from `@chdf/chdf/ddl` (`src/ddl.ts`, `dist/ddl.d.ts`) so `defineTable()` supports typed `JSON(SHARED ...)` columns with zero `core.gzip` growth for the helper.
6. **Pure-IR governance & diffing (`src/lineage.ts`, exported from `@chdf/chdf/seal`):**
   - Add `lineageOf(frameOrIr)`: pure, synchronous (L10) static pass over `PlanNode` IR returning `planHash`, deduplicated sorted `tables`, column-level provenance (`output -> [{ source, column, transform? }]`), `filters`, `joins`, `aggregations`, `hasRaw`, and `parameters`.
   - Add `planDiff(before, after)`: pure structural diff over two `Frame | Plan | PlanNode` inputs classifying changes as `"identical" | "non-breaking" | "breaking"` (`"breaking"` on removed columns or changed column types; `"non-breaking"` on additive columns, filter/join/order/source edits) with detailed lists and `summary`.
   - Add `tableDiff(conn, left, right, { keys, columns?, sampleLimit?, signal? })`: executes a ClickHouse-native `FULL OUTER JOIN` using `<=>` null-safe key matching, explicit presence flags (`coalesce(_chdf_l, 0)` / `coalesce(_chdf_r, 0)`), and `cityHash64(tuple(...))` (avoiding NULL propagation of bare `cityHash64(nullableCol)` verified live on both servers) to return `{ equal, onlyInLeft, onlyInRight, valueDiffs, rowCountLeft, rowCountRight, sql, samples? }` with strict L8 identifier quoting and parameterized `LIMIT {_chdf_limit:UInt64}`.
   - Export `lineageOf`, `planDiff`, `tableDiff`, and their types exclusively via `src/seal.ts` (`@chdf/chdf/seal`, 0 B added to `core.gzip`, zero `node:*` built-ins, zero Arrow/Flechette imports).

**Evidence.** Verified live against both ClickHouse `26.8.51.4` (`127.0.0.1:28123`) and `26.12.3.7` (`127.0.0.1:28141`) under default settings and `min_count_to_compile_expression=0`, plus unit/contract tests, `node tools/build.ts --verify`, `npm run budgets`, and targeted gates.

**Consequences.** Existing snapshots, goldens, `t.JSON`, and `core.gzip` remain backwards-compatible and within ceilings. Projects on ClickHouse 26.11+/26.12+ gain first-class `Vortex`, `clickhouse.opaque`, `system.functions.signature`, and `JSON(SHARED ...)` support while 26.8 LTS degrades gracefully. Reopen if ClickHouse introduces a JSON Arrow logical extension (instead of `clickhouse.opaque`) or changes `JSON(SHARED ...)` canonical printing.
