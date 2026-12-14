# 0150: Wave H Built-ins, Window Kernels, Compile-Only `insertInto()`, and `#485` Full-Join Decimal Fix

- **Date:** 2026-12-13
- **Status:** Adopted (owner ruling on `#464`)
- **Issues:** Closes `#464`, Closes `#485`, Refs `#459`
- **Evidence:** `spec/contracts.ts`, `spec/spec.md` (§5.1, §5.2, §5.3, §5.4, §15, §17), `spec/expr.ebnf`, `spec/source.ebnf`, `spec/data/`, `tools/reductions.ts`, `test/engine.test.ts`, `test/reference.test.ts`, `test/source.test.ts`, `test/data.test.ts`, `test/guide.test.ts`, `test/reductions.test.ts`, `npm run gates`

## Context

1. **`#464` (Write path decision):** Owner ruled (2026-12-13) to add compile-only `frame.insertInto(target, opts?)` returning a parameterized `CompiledQuery`, keeping `chdf` strictly read-only at runtime and L10-pure without adding execution writes.
2. **`#459` (Wave H expressiveness):** Common ClickHouse string, date/timestamp, numeric/null/extremum built-ins and SQL standard analytical window kernels (`ntile`, `percentRank`, `cumeDist`, `nthValue`) previously required `fn.*` / `sql` escape hatches, sacrificing static typing, `loadPlan({ mode: "safe" })`, causal analysis, and local/reference parity.
3. **`#485` (`full` join Decimal + 128-bit integer widening):** `#castFullKey()` in `src/sql.ts` emitted `CAST(val AS Decimal(76, s))` for merged `FULL JOIN` keys; ClickHouse 26.8 and 26.11 reject `CAST(UInt128/Int128 AS Decimal(76, s))` with Code 70 (`CANNOT_CONVERT_TYPE`), whereas `toDecimal32`/`64`/`128`/`256` succeeds losslessly.

## Decisions

### 1. Fix `#485` (`#castFullKey` Decimal conversion)
In `src/sql.ts`, `#castFullKey()` lowers target `Decimal(P, S)` keys via `toDecimal32`/`toDecimal64`/`toDecimal128`/`toDecimal256(val, scale)` (`toDecimal${magnitude(baseTo) + 1}`) rather than `CAST(... AS Decimal(P, S))`, wrapping in `toNullable(...)` when widening a non-nullable source into a nullable merged key.

### 2. Curated Built-ins (`Builtin`, `src/builtins.ts`, `spec/contracts.ts`, `spec/spec.md`)
Add `24` built-in operations to `Builtin` (all deterministic, non-opaque, allowed in `loadPlan({ mode: "safe" })`, and supported in `expr` formulas and canonical source):
- **Strings (`StringAccessors<N>.str`):**
  - `replace(find, rep)` -> `replaceAll(text, find, rep)` returning `TStr` (null-propagating across arguments).
  - `trim()`, `trimLeft()`, `trimRight()` -> `trimBoth(text)`, `trimLeft(text)`, `trimRight(text)` returning `TStr` (trimming ASCII space `' '` `0x20`, matching ClickHouse).
  - `split(sep)` -> `splitByString(sep, text)` returning non-nullable `TArray<TStr, false>` (guarded with `if(isNull(x), CAST([] AS Array(String)), ...)` when `x` is nullable so SQL NULL produces `[]` rather than `['']`; `sep` must be a string literal or `String` parameter per ClickHouse constant-separator requirement).
  - `match(pattern)` -> `match(text, pattern)` returning `TBool` (`uint8Bool: true`; constant string literal or `String` parameter; dot matches `\n` per ClickHouse RE2).
  - `extract(pattern)` -> `extract(text, pattern)` returning `TStr` (`""` when no match; constant string literal or `String` parameter).
  - `padLeft(length, pad?)`, `padRight(length, pad?)` -> `leftPadUTF8` / `rightPadUTF8` returning `TStr` (`length >= 0` safe integer literal, default `pad = " "`, truncates to `length` if longer).
  - `position(needle)` -> `positionUTF8(text, needle)` returning `TInt<64, false>` (`UInt64`, 1-based UTF-8 character index or `0` when absent; null-propagating across receiver and needle).
- **Dates / Timestamps (`TimeAccessors.dt`, `DateAccessors.dt`, `StringAccessors.dt`, `DynamicAccessors.dt`):**
  - `dayOfWeek(options?)` -> `toDayOfWeek(x[, tz])` returning `TInt<8, false>` (`1 = Monday .. 7 = Sunday`).
  - `week(options?)` -> `toISOWeek(x[, tz])` returning `TInt<8, false>` (`1..53`).
  - `quarter(options?)` -> `toQuarter(x[, tz])` returning `TInt<8, false>` (`1..4`).
  - `floorDate(every)` on `Date` / `Date32` -> returns `TDate` (preserving `Date` or `Date32` without widening to `DateTime64`, anchored at `1970-01-01` per S16; accepts whole-day `"1d"`, `"1w"`, ... or calendar `"1mo"`, `"1q"`, `"1y"`, ... steps and rejects sub-day steps and `tz` with `E-TYPE`, leaving existing `dt.floor()` unchanged for backwards compatibility).
  - `format(pattern, options?)` -> `formatDateTime(x, pattern[, tz])` returning `TStr` (zoned timestamps require `tz` or column zone; `Date`/`Date32` reject `tz`).
  - `parse(options?)` on `TStr` (`StringAccessors.dt.parse`) -> safe nullable parser returning `Nullable(DateTime64(3, 'UTC'))` by default or `Nullable(U)` for `{ type?: t.Date | t.Date32 | t.DateTime(...) | t.DateTime64(...), tz?: TzName, format?: string }` via `parseDateTime64BestEffortOrNull` / `parseDateTimeBestEffortOrNull` / `parseDateTime64OrNull` / `parseDateTimeOrNull` (+ `toDate`/`toDate32` for `Date` targets).
- **Numeric / General (`NumericOps`, `CoreOps`, `OrderOps`, and top-level constructors):**
  - `floor()`, `ceil()` (`NumericOps`) -> ClickHouse `floor(x)`, `ceil(x)` preserving exact numeric type and nullability on both row expressions and aggregates.
  - `sign()` (`NumericOps`) -> ClickHouse `sign(x)` returning `TInt<8, true>` (`Int8`), preserving nullability.
  - `log2()`, `log10()` (`NumericOps`) -> `log2(x)`, `log10(x)` returning `Float64` (`Float32` widened to `Float64`), preserving nullability and IEEE 754 semantics.
  - `coalesce(a, b, ...)` (method on `CoreOps` and top-level variadic constructor) -> ClickHouse `coalesce(...)`, nullable iff all operands can be NULL; unifies compatible peer types via `fullKeyType()` (e.g. `Int32` + `Int64` -> `Int64`) rather than emitting ClickHouse `Variant`.
  - `greatest(a, b, ...)`, `least(a, b, ...)` (methods on `OrderOps` and top-level variadic constructors) -> ClickHouse `greatest(...)` / `least(...)` guarded against `NULL` (`if(anyNull, NULL, ...)` independent of `least_greatest_legacy_null_behavior`) and float `NaN` (`if(anyNaN, nan, ...)` ensuring deterministic 26.8/26.11 agreement).

### 3. Analytical Window Kernels (`Kernel`, `ntile`, `percentRank`, `cumeDist`, `nthValue`)
Add four window kernels to `Kernel` (exported as top-level constructors from `chdf` and verified in `spec/data/reductions.json` across all 5 scopes):
- `ntile(n, options?)` -> `ntile(n) OVER (...)` (`UInt64`, requires integer `n >= 1`, `E-TYPE` otherwise).
- `percentRank(options?)` -> `percent_rank() OVER (...)` (`Float64` in `[0, 1]`, `0` on 1-row partitions).
- `cumeDist(options?)` -> `cume_dist() OVER (...)` (`Float64` in `(0, 1]`, `1` on 1-row partitions).
- `nthValue(expr, n, options?)` -> `nth_value(toNullable(arg), n) OVER (... ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)` returning `Nullable(T)` (`NULL` when `n > partitionSize` or the `n`-th row is `NULL`; non-scalar `Array`/`Map`/`Tuple` throws `E-CAPABILITY` since ClickHouse forbids `Nullable` containers).
- All four are window-only under `over()` without `where()` or `distinct()` (`E-COMBO` elsewhere), fill omitted `orderBy` from `eventTime`/`tieBreakSeq` (§8.5; `rowNumber`/`ntile`/`nthValue` require total order per S1), and count as full-partition non-causal in `checkCausal()` when not partitioned on time.

### 4. Compile-Only `frame.insertInto(target, options?)` (`#464`)
Add `insertInto(target: InsertIntoTarget, options?: InsertIntoOptions): CompiledQuery` to `Frame<S>` and `AnyFrame` (plus `UnopenedTable` error stub):
- Pure and L10-compliant (`chdf` executes zero writes).
- `target` accepts either a base `Frame` table reference (`tableRef(...)` or `catalog(...).db.table` with `node.kind === "scan"`; rejects derived/transformed frames with `E-TYPE`) or `{ readonly database?: string; readonly table: string }`.
- Validates identifiers via L8 `quote()` escaping; validates column names (`E-NAME`) and type/nullability compatibility (`E-TYPE`, disallowing nullable source into non-nullable target or mismatched base types) whenever the target has a declared schema.
- `options?: { readonly columns?: readonly string[]; readonly codec?: Codec; readonly now?: string; readonly rewrites?: boolean; readonly settings?: { readonly [name: string]: string | number | boolean } }` supports target column subsetting/reordering (`columns` length must match projected frame width, no duplicates), query settings formatting (`L8` setting name check), parameter binding/shifting source map ranges cleanly over `INSERT INTO <target> (<cols>) <SELECT ...>`, and `wireSql = sql`.

## Consequences

- `Builtin` expands from 41 to 65 entries; `Kernel` expands from 18 to 22 entries (`440` cells in `spec/data/reductions.json`).
- All generated tables (`spec/data/*.json`), grammars (`spec/expr.ebnf`, `spec/source.ebnf`), golden snapshots (`dogfood/golden/surface.txt`), and contract counts in `README.md`, `AGENTS.md`, `BUDGETS.md`, and tests update consistently within the `guide.gzip <= 35 000 B` ceiling.
- `chdf` runtime remains strictly read-only (`spec/spec.md` §17 updated to reflect compile-only `insertInto()`).
