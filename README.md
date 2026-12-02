# chdf

Typed data models, analytics, and checked insight over ClickHouse. One fluent chain in TypeScript or JavaScript compiles to one `SELECT`, carries its own proof ledger, and runs unchanged across ClickHouse settings profiles.

`0.1.0-beta.0` · pre-release (not yet published) · zero runtime dependencies · Node 22.18+ and browsers

## Example

This chain compiles as written:

```ts
import { count, param, t, tableRef } from "chdf";

const trades = tableRef("market", "trades", {
  symbol: t.LowCardinality(t.String),
  side: t.Enum("BUY", "SELL"),
  ts: t.DateTime64(3, "UTC"),
  price: t.Float64,
  qty: t.UInt32,
});

const bought = trades
  .filter((r) => [
    r.side.is.BUY,
    r.ts.inRange(param("from"), param("to")),
    r.symbol.isIn(param.optional("symbols")),
  ])
  .groupBy("symbol")
  .agg((r) => ({
    trades: count(),
    volume: r.qty.sum(),
    vwap: r.price.mul(r.qty).sum().div(r.qty.sum()),
  }));

bought.bind({ from: "2026-10-05T00:00:00Z", to: "2026-10-06T00:00:00Z", symbols: undefined }).sql();
```

`sql()` is pure: it performs no network or I/O calls, returns a single deterministic line in `.sql` alongside bound parameters (L15), and pretty-prints with bound parameters when inspected in Node's console.

```sql
SELECT _chdf_0.`symbol` AS `symbol`,
       count() AS `trades`,
       ifNull(sum(_chdf_0.`qty`), 0) AS `volume`,
       (toFloat64(ifNull(sum((_chdf_0.`price` * _chdf_0.`qty`)), 0)) / toFloat64(ifNull(sum(_chdf_0.`qty`), 0))) AS `vwap`
FROM `market`.`trades` AS _chdf_0
WHERE (_chdf_0.`side` = {_chdf_p0:Enum8('BUY' = 1, 'SELL' = 2)})
  AND ((_chdf_0.`ts` >= {from:DateTime64(3, 'UTC')}) AND (_chdf_0.`ts` < {to:DateTime64(3, 'UTC')}))
GROUP BY _chdf_0.`symbol`
```

What the compiler guarantees here:

- **Bound values, quoted identifiers (L8).** User input never enters SQL text.
- **Optional predicates disappear cleanly (S26).** `symbols: undefined` drops the `IN` predicate; binding `["SPY"]` emits ``AND (_chdf_0.`symbol` IN {symbols:Array(String)})``.
- **Parameter types come from the columns they meet (S25).** `from` and `to` inherit `DateTime64(3, 'UTC')` from `ts`.
- **Stable numeric semantics (S4, S14).** Empty sums return `0` and division is floating-point division regardless of server session settings.
- **Structured errors before any query runs.** Invalid values, misspelled columns, and unsupported operations fail at build or compile time with an error code and suggested fix:

  ```
  E-VALUE: "HOLD" is not a label of the column: BUY, SELL (S25).
  E-NAME: There is no column "prise". Did you mean "price"?
  E-CAPABILITY: Compiling a join on the key "tags", which is Array(String) is specified but not implemented yet.
  ```

Line breaks in the SQL above are for reading; `compiled.sql` is a single canonical line.

## What sets chdf apart

- **Schema from the server, not hand-written models.** `chdf pull` reads `system.tables`, `system.columns`, and table constraints directly from ClickHouse and writes a verified catalog snapshot alongside JSDoc-annotated TypeScript declarations. Column types, sorting keys, semantic roles, and closed `Enum` domains stay coupled to the database rather than copied by hand.
- **Pre-flight scan budgets and setting independence.** Before data parts are opened on multi-billion-row MergeTree tables, `EXPLAIN ESTIMATE` checks estimated rows and bytes against the configured budget and stops unbounded scans with `E-BUDGET`. Every lowered `SELECT` produces identical NULL, empty-group, ordering, and division results across ClickHouse settings profiles (L9).
- **Compile-time proofs and causal analysis.** `expect(law.unique(...))`, `checkCausal()`, and role provenance (L12) catch non-deterministic ordering (`E-ORDER`), silent join fan-out (`A-FANOUT`), look-ahead leakage (`shift(-1)`), and invalid ratio roll-ups (`sum(a) / sum(b)` rather than averaging averages). Every proved law and unproved assumption is recorded in `ledger()`.
- **Columnar Arrow streaming and client-side slicing.** `chdf/arrow` decodes ClickHouse `ArrowStream` responses (uncompressed or LZ4-compressed) into typed columnar tables with lossless integers and decimals (L5). For small result sets, `chdf/local` filters, sorts, and aggregates rows in memory with zero network round trips.
- **Exploration to sealed production in one system.** Start with ad-hoc chains in a REPL or notebook, promote shared dimensions and metrics into a semantic model with `chdf/model`, and freeze reviewed queries at build time with `chdf seal`. Browser bundles then import only `chdf/sealed` (~18.3 kB gzipped), executing content-addressed routes or views with zero SQL and no compiler on the client.

## Entry points and CLI

All 294 / 294 contract members are built with zero runtime dependencies in the core entry point. Gzipped sizes below match the pinned budgets in [`BUDGETS.md`](BUDGETS.md).

| Entry point | Purpose | Gzipped |
| :-- | :-- | --: |
| `chdf` | Core typed query DSL, SQL compiler, catalog loader, `connect()`, causal checks, and query ledger | 140.4 kB |
| `chdf/sealed` | Compiler-free client runtime for sealed manifests, parameter binding, and endpoint transport | 18.3 kB |
| `chdf/arrow` | Native `ArrowStream` codec (`@uwdata/flechette`), framing validation, and pure-JS LZ4 Frame decompression | 29.8 kB |
| `chdf/model` | Declarative semantic models (`createModel`, `summarize`, `rollup`, `validateRequest`, `fromRequest`, `semanticOverlay`) | 31.7 kB |
| `chdf/local` | In-memory `LocalFrame` (`toLocal`) for client-side filtering, sorting, and aggregation | 31.0 kB |
| `chdf/seal` | Build-time sealing (`seal`, `pruneHashes`) emitting manifests and server artifacts (`handlers`, `endpoints`, `views`, `direct`) | Node only |
| `chdf/source` | Canonical source text serializer and parser (`toSource`, `parseSource`) | 29.6 kB |
| `chdf/guide` | Programmatic DSL reference (`guide()`) rendered from normative [`spec/data/`](spec/data/) tables | 14.9 kB |
| `chdf/packs/ts` | Time-series pack (`ohlcv`, `rollingStats`, `returns`, `zscore`, `vwap`, `lagFeatures`) | 1.2 kB\* |
| `chdf/packs/exact` | Exact `Int256` statistics (`wavg`, `var`, `std`, `cov`) for integer columns up to 64 bits | 0.9 kB\* |

\*Pack sizes are measured with `chdf` externalized.

Implemented CLI commands (`src/cli.ts`, shipped as `chdf`):

| Command | Purpose |
| :-- | :-- |
| `chdf pull --url <url>` | Pull a ClickHouse catalog snapshot (`catalog.json`) and optional TypeScript declarations (`--types catalog.d.ts`) |
| `chdf check <module>` | Compile every exported query offline against an optional `--snapshot`, printing plan hashes, unbound parameters, and advisories |
| `chdf seal <module> --target <target>` | Freeze queries into `manifest.json` and server artifacts (`handlers.xml`, `endpoints.json`, `views.sql`, or `direct.sql`), with optional `--prune` |
| `chdf doctor --url <url>` | Probe a ClickHouse server and print its version, settings, and capability report |

## Interactive Playground

Run the local browser playground with Monaco TypeScript autocomplete (backed by `chdf pull` declarations), an 8-step lifecycle walkthrough (**Explore & Research → Declarative → Stamp & Publish**), and live execution against the public [ClickHouse Playground](https://clickhouse.com/docs/get-started/sample-datasets/playground) (`uk_price_paid` 30.2M rows, `github_events` 11.2B rows, `stock` 14.9M rows, `hackernews` 37.2M rows):

```bash
npm run build
npm --prefix demo ci
npm run demo
```

The Playground also supports an offline snapshot mode with zero external network traffic and a local ClickHouse mode routed through `/ch-proxy`. `demo/dist/` uses relative (`./`) asset paths and requires no backend, so the same static output works with `npx serve demo/dist`, on GitHub Pages ([`.github/workflows/pages.yml`](.github/workflows/pages.yml)), or as a single file via `node demo/build.ts --standalone`. See [`demo/README.md`](demo/README.md) for flags and Playwright end-to-end checks.

## Server compatibility

Engine tests, dogfood queries, the type table, and differential tests comparing the compiler against a reference interpreter run on every commit using embedded ClickHouse, and nightly over HTTP against baseline LTS and latest ClickHouse server containers under each settings profile ([`nightly.yml`](.github/workflows/nightly.yml), spec §14). The table below is generated from the recorded matrix and verified by tests; cells report observed results ("not run" means that profile has not been executed yet).

<!-- support: generated from test/support.json by `npm run support`. Do not edit by hand. -->
| Settings profile | Embedded (chdb)<br>26.11.1.1 | 26.8 LTS (baseline)<br>26.8.52.10 | Newest release<br>26.11.7.10 |
| :-- | :-- | :-- | :-- |
| server defaults | pass | pass | pass |
| `aggregate_functions_null_for_empty=0` | not run | pass | pass |
| `aggregate_functions_null_for_empty=1` | not run | pass | pass |
| `prefer_column_name_to_alias=0` | not run | pass | pass |
| `prefer_column_name_to_alias=1` | not run | pass | pass |
| `sql_compatible_division_for_integers=0` | not run | no such setting | pass |
| `sql_compatible_division_for_integers=1` | not run | no such setting | pass |
| `join_use_nulls=0` | not run | pass | pass |
| `join_use_nulls=1` | not run | pass | pass |
| `min_count_to_compile_expression=0` | not run | pass | pass |
| `min_count_to_compile_expression=0,min_count_to_compile_aggregate_expression=0` | not run | pass | pass |

- **Embedded (chdb)**: run on every commit, by `npm run gates`.
- **26.8 LTS (baseline)**: run on 2026-12-02 [by the nightly workflow](https://github.com/DevinRB/chdf/actions/runs/46775197963).
- **Newest release**: run on 2026-12-02 [by the nightly workflow](https://github.com/DevinRB/chdf/actions/runs/46775197963).
<!-- /support -->

## Development

Developed against a locked specification (v0.5) where specification changes require an architecture decision record:

- [`spec/`](spec/) — specification, public TypeScript contracts, grammars, normative data tables, and contract type tests checked on TypeScript 5.0 and 7.0.
- [`LAWS.md`](LAWS.md) — invariants and semantic rules paired with required test evidence.
- [`BUDGETS.md`](BUDGETS.md) — enforced gzipped bundle sizes and wide-catalog type-check budgets.
- [`decisions/`](decisions/) — architecture decision records.
- [`AGENTS.md`](AGENTS.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md) — development loop, rules, and pull-request checks.
- [`CHANGELOG.md`](CHANGELOG.md) and [`SECURITY.md`](SECURITY.md) — pre-release history, known boundaries, and deployment security model.
- [`dogfood/`](dogfood/) — project tracking tables modeled and queried in `chdf` to generate the `status` report.

```bash
npm ci
npm run gates     # run all checks (4–6 minutes)
npm run status    # render the dogfood report against the fixture
```

Requires Node 22.18 or later. Local tests run against ClickHouse in-process via the [`chdb`](https://www.npmjs.com/package/chdb) dev dependency (the naming similarity is coincidental).

## License

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

## Availability and privacy

Pre-release: the repository is currently private and no package is published yet. `chdf` collects no telemetry.

`chdf` is not affiliated with ClickHouse, Inc.
