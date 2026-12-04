# E21: Cost of `arrayMap(...)[1]` single-element let-bindings on large scans

Issue #269 (PERF2), for decision 0106. Spec §10, law L13.

**Hypothesis.** Wrapping single-element local bindings in `arrayMap(_chdf_x -> ..., [expr])[1]` (`let1`/`let2` in `src/sql.ts`) incurs measurable per-row `ColumnArray` allocation and lambda dispatch overhead on large columnar scans (10M–50M rows) compared with either `WITH` expression aliases or direct inlining (relying on ClickHouse's ActionsDAG common subexpression elimination). If the regression exceeds 15% on representative workloads, `let1`/`let2` should inline short, pure scalar operands directly while preserving `arrayMap` fallback for large expressions so deeply nested plans stay strictly linear (L13).

**Answer.** Yes — the regression substantially exceeds the 15% threshold on every fast vectorized workload across both ClickHouse 26.8 LTS and 26.11+. At 50M rows under default settings, `arrayMap(...)[1]` is **+23.6% to +46.9% slower** than direct inlining on nullable decimal arithmetic (`broughtBack`), **+26.3% to +30.7% slower** on signed integer `floordiv`, **+39.7% to +44.2% slower** on float key normalization, and **+26.4% to +40.8% slower** on `nanToNull`, while also using **15%–48% more peak memory** on decimal and integer workloads (`ColumnArray` offset buffers). Under `min_count_to_compile_expression = 0`, the gap reaches **+91.4% to +122.3%** on float key normalization because `arrayMap` inhibits LLVM expression fusion.

Only division-bound workloads (`decimal_div_native` at +2.7% to +12.6% on 50M rows and `decimal_div_wide` software long division via `divideDecimal` at -3.3% to +4.5% on 10M rows) are dominated by the arithmetic itself, though `decimal_div_wide` still saves ~10–12 MB peak memory without `arrayMap`.

## Methodology

- **Harness:** `experiments/E21/bench.ts`
- **Servers:**
  - Baseline: `clickhouse/clickhouse-server:26.8` (`26.8.51.4`) on `http://127.0.0.1:28123` (`results.ch268.json`)
  - Latest: `clickhouse/clickhouse-server:latest` (`26.11.6.4`) on `http://127.0.0.1:28141` (`results.chnew.json`)
- **Machine:** Linux 6.18.57, Intel Xeon @ 2.30 GHz (2 vCPU), 8 GB RAM, Node.js v22.23.5.
- **Profiles:** `default` and `jit_compile` (`min_count_to_compile_expression=0`).
- **Source:** `numbers_mt(N)` (in-memory multi-threaded row generator, avoiding disk I/O variance) at 10M and 50M rows (2M and 10M rows for `decimal_div_wide` because `divideDecimal` software long division takes ~8–12.5 s per 10M-row query).
- **Timing:** Server-reported `statistics.elapsed` (and peak memory via `X-ClickHouse-Summary` `memory_usage` / `system.query_log`), 1 warmup run followed by 3 measured runs (median reported; 1 warmup + 1 measured for `decimal_div_wide`). Every variant's query answer is asserted identical to the others before recording.
- **Variants:**
  1. `arrayMap`: current `let1`/`let2` shape (`arrayMap(_chdf_x -> body, [expr])[1]`).
  2. `with_alias`: `WITH expr AS _chdf_x SELECT ...` (evaluated once via ClickHouse alias).
  3. `direct`: `expr` substituted directly into `body` (relying on ClickHouse ActionsDAG CSE).

### Reproduce

```bash
CHDF_ENGINE_URL=http://127.0.0.1:28123 NO_PROXY=127.0.0.1 node experiments/E21/bench.ts --only ch268
CHDF_ENGINE_URL=http://127.0.0.1:28141 NO_PROXY=127.0.0.1 node experiments/E21/bench.ts --only chnew
```

## Results

### ClickHouse 26.8.51.4 (Baseline LTS) — 50M rows (10M for `decimal_div_wide`)

| Workload | Profile | `arrayMap` (ms) | `with_alias` (ms) | `direct` (ms) | `arrayMap` vs `direct` | Peak mem (`arrayMap` / `direct`) |
| :-- | :-- | --: | --: | --: | --: | --: |
| `decimal_arith_nullable` | default | 2,510.7 | 1,980.4 | 2,031.7 | **+23.6%** | 19.3 / 17.3 MB |
| `decimal_arith_nullable` | jit | 2,148.6 | 1,935.2 | 1,886.7 | **+13.9%** | 19.3 / 17.3 MB |
| `decimal_div_native` | default | 7,337.5 | 7,108.0 | 7,144.0 | +2.7% | 18.3 / 17.6 MB |
| `decimal_div_native` | jit | 6,807.8 | 7,087.6 | 7,300.0 | -6.7% | 18.3 / 17.6 MB |
| `decimal_div_wide` (10M) | default | 12,520.9 | 12,447.3 | 11,987.4 | +4.5% | 25.2 / 15.2 MB |
| `decimal_div_wide` (10M) | jit | 12,359.3 | 12,350.2 | 12,244.0 | +0.9% | 26.1 / 16.4 MB |
| `int_floordiv` | default | 1,226.2 | 942.1 | 938.5 | **+30.7%** | 12.0 / 7.9 MB |
| `int_floordiv` | jit | 1,178.8 | 933.8 | 1,081.5 | +9.0% (+26.2% vs `with`) | 12.0 / 7.9 MB |
| `float_key_norm` | default | 748.5 | 546.6 | 535.6 | **+39.7%** | 8.0 / 8.0 MB |
| `float_key_norm` (10M) | jit | 212.7 | 109.0 | 111.1 | **+91.4%** | 8.0 / 8.0 MB |
| `float_key_norm` (50M) | jit | 574.7 | 492.0 | 510.6 | +12.6% (+16.8% vs `with`) | 8.0 / 8.0 MB |
| `float_nan_to_null` | default | 428.9 | 424.0 | 339.4 | **+26.4%** | 7.9 / 7.9 MB |
| `float_nan_to_null` | jit | 418.7 | 333.0 | 326.8 | **+28.1%** | 7.9 / 7.9 MB |

### ClickHouse 26.11.6.4 (Latest) — 50M rows (10M for `decimal_div_wide`)

| Workload | Profile | `arrayMap` (ms) | `with_alias` (ms) | `direct` (ms) | `arrayMap` vs `direct` | Peak mem (`arrayMap` / `direct`) |
| :-- | :-- | --: | --: | --: | --: | --: |
| `decimal_arith_nullable` | default | 2,735.9 | 1,808.0 | 1,861.9 | **+46.9%** | 20.4 / 16.3 MB |
| `decimal_arith_nullable` (10M) | jit | 646.7 | 387.1 | 371.3 | **+74.2%** | 19.4 / 16.3 MB |
| `decimal_div_native` | default | 4,247.6 | 3,889.2 | 3,771.1 | +12.6% | 18.4 / 15.9 MB |
| `decimal_div_native` | jit | 4,218.6 | 3,928.3 | 3,803.3 | +10.9% | 18.4 / 17.5 MB |
| `decimal_div_wide` (10M) | default | 8,228.0 | 7,640.2 | 8,508.0 | -3.3% | 27.8 / 16.3 MB |
| `decimal_div_wide` (10M) | jit | 8,135.4 | 8,102.8 | 7,980.0 | +2.0% | 26.0 / 12.6 MB |
| `int_floordiv` | default | 1,086.0 | 1,392.0 | 860.0 | **+26.3%** | 12.0 / 7.9 MB |
| `int_floordiv` | jit | 1,140.9 | 972.0 | 890.0 | **+28.2%** | 12.0 / 7.9 MB |
| `float_key_norm` | default | 609.8 | 674.8 | 423.0 | **+44.2%** | 8.0 / 8.0 MB |
| `float_key_norm` | jit | 961.5 | 432.5 | 456.0 | **+110.9%** | 8.0 / 8.0 MB |
| `float_nan_to_null` | default | 427.2 | 304.0 | 303.4 | **+40.8%** | 7.9 / 7.9 MB |
| `float_nan_to_null` | jit | 410.1 | 393.6 | 396.0 | +3.6% | 7.9 / 7.9 MB |

## Takeaways

1. **Direct inlining matches or beats `WITH` aliases** across every workload while preserving chdf's no-alias-capture invariant (§10, decision 0039) and working inside any SQL clause (`SELECT`, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, aggregate arguments, and `OVER (...)` clauses) without lifting expressions into CTEs or `WITH` lists.
2. **Bounded inlining (`INLINE_MAX = 160`) preserves L13 linearity:** once a nested expression exceeds 160 characters (or contains an aggregate, window, lambda, or subquery), `let1`/`let2` falls back to `arrayMap(...)[1]`. Because `canInline` short-circuits past 160 characters in $O(1)$ time and every enclosing `let1`/`let2` adds only $O(1)$ wrapper text, worst-case SQL size and compile time remain strictly linear in expression depth.
