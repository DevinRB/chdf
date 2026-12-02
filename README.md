# chdf

Typed data models, analytics and checked insight over ClickHouse. You write one fluent chain in TypeScript or JavaScript, and it compiles to one `SELECT`.

**Status: private and pre-release.** The specification is settled (v0.5), the compiler is a walking skeleton, and nothing is published. The issue labelled `status` says exactly how much is built, and is written by chdf itself.

## What it commits to

| | |
| :-- | :-- |
| **Ergonomic** | Columns complete as you type. A misspelt name, a value outside a column's domain and a reduction in the wrong place are errors before any query runs, each with a code and a fix |
| **Performant** | One chain is one `SELECT`. Nothing runs until you ask. The core has no dependencies and a size budget checked on every commit |
| **An auto-populated data model** | The ClickHouse catalog becomes typed tables: column types, sort keys, declared and observed domains, roles. You do not write a schema by hand |
| **Analytics** | Grouping, reductions, windows, time buckets and as-of joins with stated semantics for NULL, empty groups, order and time, the same under every server setting |
| **Systemized insight** | A query carries what it knows and what was checked: the plan, its hash, the laws it met, the ones it could not prove. The same chain runs from a notebook, a dashboard or a sealed endpoint |

## An example

This runs today.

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

`sql()` is pure: it returns the text and the parameters, and touches nothing.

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

What to notice:

- **Every value is a parameter and every name is quoted.** Nothing a user typed is in the SQL text.
- **`symbols` was optional and omitted, so its criterion is gone.** Bound to `["SPY"]`, the same chain adds ``AND (_chdf_0.`symbol` IN {symbols:Array(String)})``.
- **The parameters took their types from the columns beside them.** `from` is a `DateTime64(3, 'UTC')` because `ts` is.
- **A sum over no rows is 0 and a division is a true division**, whatever the server's settings say.
- **Mistakes are caught when the chain is built**, and what is built and cannot be compiled yet says so by name:

  ```
  E-VALUE: "HOLD" is not a label of the column: BUY, SELL (S25).
  E-NAME: There is no column "prise". Did you mean "price"?
  E-CAPABILITY: Compiling a join on the key "tags", which is Array(String) is specified but not implemented yet.
  ```

The line breaks in the SQL above are added for reading. `sql()` returns one line.

## How it is built

By agents, in the open (soon), against a specification that cannot move by accident.

- [`spec/`](spec/) holds the specification, the contracts that are the public types, and type tests that run on TypeScript 5.0 and the current release.
- [`LAWS.md`](LAWS.md) holds what must always be true, and the check for each.
- [`decisions/`](decisions/) holds why things are the way they are.
- [`AGENTS.md`](AGENTS.md) is the whole process, for people and agents alike.
- [`dogfood/`](dogfood/) is the project using itself: its issues, pull requests and CI runs are chdf tables, and its status report is a set of chdf queries run on an embedded ClickHouse.

```
npm ci
npm run gates     # every check, four to six minutes
npm run status    # the dogfood report, on a fixture
```

Node 22.18 or later. Tests run against ClickHouse in-process through the [`chdb`](https://www.npmjs.com/package/chdb) package, a development dependency whose name resembles this one by coincidence.

## Interactive Playground SPA

Try `chdf` locally in a browser with full TypeScript autocomplete (powered by `chdf pull` declarations), an 8-step interactive walkthrough (**Explore & Research → Declarative → Stamp & Publish**), and live execution against the public [ClickHouse Playground](https://clickhouse.com/docs/get-started/sample-datasets/playground) (`uk_price_paid` 30.2M rows, `github_events` 11.2B rows, `stock` 14.9M rows, `hackernews` 37.2M rows) — or point it at your own local ClickHouse server:

```bash
npm run build
npm --prefix demo ci
npm run demo            # builds demo/dist/ and serves http://127.0.0.1:4173 (add -- --open to launch browser)
```

`demo/dist/` uses relative (`./`) asset paths and requires no backend, so the same static output works with `npx serve demo/dist`, on GitHub Pages (see [`.github/workflows/pages.yml`](.github/workflows/pages.yml)), or via `node demo/build.ts --standalone`.

## Which servers

The engine tests, the dogfood tests, the type table and the differential test of the compiler against the reference interpreter run on every commit against the embedded engine, and each night over HTTP against server containers at the baseline LTS and the newest release, once under each settings profile the tests name ([`nightly.yml`](.github/workflows/nightly.yml), specification §14). This table is generated from the matrix that ran, and a test fails when the two disagree. A cell says what was run, not what is promised, and a profile no run has reached yet says "not run".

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

## Licence

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

## Not yet

No package is published, and the repository is private. There is no telemetry, and there will not be.

chdf is not affiliated with ClickHouse, Inc.
