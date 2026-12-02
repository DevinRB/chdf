# 0095: PERF3 advisories (`A-CTE-RESCAN`, `A-EWM-LARGE`) and core bundle ceiling (#270)

2026-12-01 · accepted · issue #270 (PERF3)

## Context

ClickHouse exhibits two well-known execution cost traps documented in the specification:

1. **Duplicate CTE scans (E9, §3.1):** ClickHouse does not materialize common table expressions automatically. When a query references the same subplan twice or joins a table to itself, ClickHouse scans and evaluates each branch separately (experiment E9 measured 16M rows read on an 8M-row table for a CTE referenced twice).
2. **`ewm` memory scaling (§17):** `ewm` lowers by gathering every value in a group together with its order position and sorting them in memory (`groupArray`), so state memory scales linearly with group size. Unpartitioned `ewm` buffers the entire input into a single group, and partitioned `ewm` over large catalog tables risks OOM when groups are wide.

Separately, the core bundle reached 129.9 kB against the 130 000 B `core.gzip.max` ceiling set in decision 0084. On 2026-12-01, the owner authorized raising `core.gzip.max` to 256 000 B (256 kB) to accommodate remaining core advisories and `Connection.observe()` (#47) without artificial code-golfing.

## Decisions

### 1. New advisory codes (§13, `spec/contracts.ts`, `spec/data/errors.json`)
Add two advisory codes to `AdvisoryCode`, §13 of `spec/spec.md`, and `spec/data/errors.json`:

- **`A-CTE-RESCAN`:** raised by `advise()` when a plan contains:
  1. a repeated non-trivial subplan (`kind !== "scan"`) referenced two or more times across branches (`join`, `asofJoin`, or `union`), reported once per maximal shared subplan; or
  2. a self-join (`join` or `asofJoin` whose left and right inputs read at least one common leaf table) not already explained by a shared subplan between the two sides.
  Distinctly filtered branches of a `union` over the same base table do **not** trigger `A-CTE-RESCAN`, as scanning separate partitions for a `UNION ALL` is intentional and carries no shared subplan.

- **`A-EWM-LARGE`:** raised by `advise()` when a plan uses `ewm` in:
  1. an unpartitioned aggregation (`keys.length === 0 && bucket === null`) or unpartitioned window (`by.length === 0`); or
  2. a partitioned aggregation or window whose input has a known catalog row estimate (`TableInfo.rows`) strictly greater than `100_000` rows (capped by any intervening `limit(n)`).

Both checks run in a single linear O(N) pass over the `PlanNode` tree (L13) only when `advise()` is invoked, never throw, and never alter compiled SQL or `planHash`.

### 2. Core bundle ceiling (`BUDGETS.md`)
Per the owner's ruling on 2026-12-01, raise `core.gzip.max` in `BUDGETS.md` from `130 000 B` to `256 000 B`.

## Consequences

- `spec/contracts.ts`, `spec/spec.md`, `spec/data/errors.json`, and `spec/data/fixes.json` list 35 codes (22 `E-*`, 13 `A-*`).
- `chdf/guide` renders both new advisory codes automatically from `spec/data/errors.json`.
- `BUDGETS.md` holds `core.gzip.max` at `256 000 B` while continuing to track `core.gzip` with a 10 % drift margin.
