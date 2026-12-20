# 0173: Explicit `.unbrand()`, `A-SCHEME-MISMATCH` Completeness, `A-VIEW-SCAN`, `.final()` View Guard, and Key-Pruning Advisory Accuracy

- **Date:** 2026-12-17
- **Status:** Adopted
- **Issues:** Closes `#530`
- **Evidence:** `spec/contracts.ts`, `spec/spec.md` (§5.1, §5.4, §5.7, §8.1, §13), `spec/expr.ebnf`, `spec/source.ebnf`, `spec/data/errors.json`, `spec/data/fixes.json`, `spec/data/functions.json`, `spec/data/docs.json`, `src/builtins.ts`, `src/sql.ts`, `src/expr.ts`, `src/frame.ts`, `src/bind.ts`, `src/model.ts`, `test/reference.ts`, `test/advisories.test.ts`, `test/builtins.test.ts`, `test/bind.test.ts`, `test/roles.test.ts`, `test/engine.test.ts`, `test/local.test.ts`, `test/model.test.ts`, `test/data.test.ts`, `EXPLAIN indexes = 1` empirical verification on ClickHouse `26.8.51.4` (`ch268`) and `26.11.6.4` (`chnew`)

## Context

Real-world adoption against large ClickHouse schemas and financial tables (#513, #514, #530) exposed three related ergonomics and accuracy gaps in `chdf`:

1. **Nominal ID branding escape hatch & `A-SCHEME-MISMATCH` blind spots:** `expr.cast(t.String)` erased `Brand` in TypeScript, yet `src/roles.ts` (`columnOf`) and `src/bind.ts` (`#schemeTarget`) unwrap `cast` nodes and still emit `A-SCHEME-MISMATCH`. Users had no explicit per-expression way to drop an identifier scheme without disabling checking for an entire frame (`concordance: true`). Meanwhile, `Binder`'s `case "in"` did not inspect `#schemeTarget`, and `case "union"` ignored branded-vs-unbranded unions (`schemes.size === 1`) when another branch lacked a scheme.
2. **View / stacked View / RMV catalog metadata unused by `advise()` and `.final()`:** `pull` / `connect` already captured `isView`, `viewKind`, `viewMeta` (`sources`, `target`, `refresh`), and `rmvSourceView` (decisions 0160, 0166), yet `advise()` neither ran Pass 2 for plain `View` / `ParameterizedView` scans (`node.kind === "view"` or `desc.isView`) nor warned about stacked views (risking ClickHouse `Code: 572` / full upstream scans) or surfaced materialized/RMV target tables from the catalog. Meanwhile, `Frame.final()` permitted calling `.final()` on catalog tables with `isView === true`, which fails on ClickHouse views/MVs (`Code: 181` on MaterializedView) or produces non-deduplicated semantics.
3. **Primary-key pruning advisory & SQL lowering accuracy:**
   - `keyColOf()` (`src/bind.ts`) extracted single-column references unconditionally from `ORDER BY` expressions such as `sipHash64(user_id)`, assuming range predicates or wrapped predicates on `user_id` behave monotonically like a direct sort key.
   - Testing `EXPLAIN indexes = 1` on both ClickHouse `26.8.51.4` and `26.11.6.4` showed that `addDays(col, n)`, `addSeconds(col, n)`, `subtractSeconds(col, n)`, `addMonths(col, n)`, and the `addMonths(toDate32(toInt32(0)), ...)` lowering used by `startOfQuarter` on `Date32`/`DateTime`/`DateTime64` all report `Condition: true` and read every granule (`125/125`). By contrast, ClickHouse marks `plus(col, toInterval...)`, `minus(col, toInterval...)`, `toStartOfQuarter(Date)`, and `dateTrunc('quarter', d32)` (including `dateTrunc('quarter', toDate32(dt, tz))`) as monotonic even with query parameters, pruning granules (`14/25`, `107/125`, `114/125`) identically to range predicates while preserving identical values, types, pre-1970 `Date32` range, DST arithmetic, and nullability.

## Decisions

1. **Add built-in `unbrand()` (`spec/contracts.ts`, `src/builtins.ts`, `src/expr.ts`, `src/model.ts`, `test/reference.ts`):**
   - Add `"unbrand"` to `Builtin` and `unbrand(): Expr<TStr, N>` to `StringAccessors<N>` (inherited by `DynamicAccessors`). Returning `TStr` (`Brand = ""`, not `never`) ensures `.unbrand()` interoperates cleanly with `BrandPeer` in comparisons, `coalesce`, and `when`.
   - Lower `"unbrand"` as a zero-overhead identity in ClickHouse SQL (`ctx.hay`), `toLocal()` (`recv`), `infer` (`recv`), and `test/reference.ts` (`hay`), with `keyEffect: "monotonic"` so unbranding a sorting-key column never triggers a false `A-KEY-WRAPPED`.
   - Keep `columnOf()` (`src/roles.ts`) and `#schemeTarget()` (`src/bind.ts`) unwrapping only `NAN_TO_NULL` and `cast`, so `unbrand()` stops identifier scheme propagation and suppresses `A-SCHEME-MISMATCH`, while accidental `.cast(t.String)` keeps emitting `A-SCHEME-MISMATCH`. Update the `A-SCHEME-MISMATCH` fix text to mention `.unbrand()`.
   - Add `.unbrand()` to `spec/expr.ebnf`, `spec/source.ebnf`, `spec/data/docs.json`, `spec/data/functions.json`, and `dogfood/uses.ts` (`426` contract members).

2. **Close `A-SCHEME-MISMATCH` blind spots in `isIn()` and `union()` (`src/bind.ts`):**
   - In `case "in"`, compare `#schemeTarget(node.arg)` against `#schemeTarget(value)` for each entry in `node.values` (handling IR plans with column/cast expressions while remaining silent on plain literals/params and `.unbrand()`), deduplicated via `#seenSchemeMismatch`.
   - In `case "union"`, inspect all non-`concordance` branches per output column: emit `A-SCHEME-MISMATCH` both when `schemes.size > 1` (conflicting declared schemes) and when `schemes.size === 1 && hasUnbranded` (branded branch aligned with an unbranded branch outside a `concordance: true` table).

3. **Add `A-VIEW-SCAN` advisory and reject `.final()` on views (`spec/contracts.ts`, `src/frame.ts`, `src/bind.ts`, `spec/data/errors.json`):**
   - Add `"A-VIEW-SCAN"` to `AdvisoryCode` (`44` total error/advisory codes), `spec/spec.md` §13, `spec/data/errors.json`, and `spec/data/fixes.json`.
   - Trigger Pass 2 (`needsPass2Advice`) whenever a plan scans a catalog view (`desc.isView`) or parameterized view (`node.kind === "view"`).
   - In `adviseScansAndJoins`, emit `A-VIEW-SCAN` when scanning a plain `View` (`viewKind === "view"` or unannotated `isView`) or parameterized `view(...)`, identifying stacked views (`viewMeta.sources` containing upstream catalog views, noting ClickHouse `Code: 572` / full upstream scan risk) and surfacing matching materialized/RMV target tables (`rmvSourceView` or `MaterializedView`/`Refreshable` `viewMeta.target` matching the view or its sources) in `suggestion`. Never emit `A-VIEW-SCAN` on normal non-view storage tables populated by an RMV.
   - Reject `.final()` with `E-TYPE` in both `Frame.final()` (`src/frame.ts`) and `Binder` `case "scan"` (`src/bind.ts`) whenever `described` reports `isView === true`, while preserving `.final()` on MergeTree-family tables and unannotated `tableRef` scans.

4. **Fix `keyColOf()`, monotonic pruning lowerings, and `keyEffect` (`src/bind.ts`, `src/builtins.ts`, `src/sql.ts`):**
   - In `keyColOf()` (`src/bind.ts`), reject non-monotonic hash, checksum, modulo, and negated sorting-key/index expressions (`sipHash*`, `cityHash64`, `xxHash*`, `farmHash*`, `MD4`, `MD5`, `halfMD5`, `SHA*`, `BLAKE3`, `keccak256`, `murmurHash*`, `CRC*`, `intHash*`, `wyHash64`, `metroHash64`, `javaHash*`, `hiveHash`, `URLHash`, `*ConsistentHash`, `modulo*`, `positiveModulo`, non-bucket `%`, unary `-`).
   - Update `BUILTIN_SQL["startOfQuarter"]` (`src/builtins.ts`) on `Date32` / `DateTime` / `DateTime64` from `addMonths(toDate32(0), ...)` to `dateTrunc('quarter', d32)` (keeping `toStartOfQuarter(hay.sql)` on `Date`), update `BUILTIN_SQL["addDays"]` (`src/builtins.ts`) from `addDays(hay, offset)` to `plus(hay, toIntervalDay(offset))`, and update `#shiftTime` (`src/sql.ts`) for `plus`/`minus` from `addDays`/`addMonths`/`add*Seconds`/`subtract*Seconds` to `plus`/`minus(..., toInterval*(...))`. Keep `addMonths` untouched (already verified non-monotonic per `test/bind.test.ts`).
   - Mark `unbrand`, `plus`, `minus`, `addDays`, and `startOfQuarter` with `keyEffect: "monotonic"` in `BUILTINS` (`src/builtins.ts`), and require multi-argument monotonic built-ins in `isMonotonicKey` / `skipIndexPrunes` (`src/bind.ts`) to have column-free offset arguments (`!exprHasAnyCol`) so `r.d.addDays(r.n)` still emits `A-KEY-WRAPPED` while `r.d.addDays(-35)` prunes without warnings.

## Consequences

- Callers have an explicit, zero-runtime-cost `.unbrand()` method for intentional cross-scheme comparisons and unions, while `isIn()` and branded-vs-unbranded `union()` receive complete `A-SCHEME-MISMATCH` diagnostics.
- View scans and stacked views surface actionable `A-VIEW-SCAN` advisories pointing to catalog RMV/materialized targets when present, RMV target storage tables stay warning-free, and `.final()` on views fails early with `E-TYPE` before reaching ClickHouse.
- Every built-in marked `keyEffect: "monotonic"` (`dt.floor`, `dt.floorDate`, `dt.year`, `unbrand`, `plus`, `minus`, `addDays`, `startOfQuarter`) actually prunes primary-key granules on ClickHouse `26.8` and `26.11` (`EXPLAIN indexes = 1`), and hash/modulo sorting keys no longer emit false pruning assumptions.
