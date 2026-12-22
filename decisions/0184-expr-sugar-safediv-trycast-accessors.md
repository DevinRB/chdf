# 0184. High-leverage expression sugar, safe division, finiteness guards, `tryCast`, top-level combinators, and accessor/typing parity

**Status:** Accepted  
**Date:** 2026-12-22  
**Related:** #574, decisions 0037, 0069, 0080, 0081, 0107, 0110, 0140, 0171, 0179, 0182

## Context

Auditing domain packs (`src/packs/qf/`, `src/packs/genai.ts`, `src/packs/ops.ts`) and `dogfood/queries.ts` surfaced recurring ergonomic workarounds across expression building:

1. **Verbose single-branch conditionals:** Single-branch `if/else` expressions required `when([[cond, thenVal]], elseVal)` at both row and aggregate grains.
2. **Boilerplate safe division and reversed operands:** Guarded division repeated `num.div(den.nullIf(0))` (still allowing `±Inf`/`NaN` on float overflow/underflow) or nested `when(...)`, and writing `100 - x` or `1 / x` required `lit(100, t.Float64).sub(x)` / `lit(1, t.Float64).div(x)`.
3. **Ad-hoc finiteness checks:** `src/packs/qf/helpers.ts` (`aggGuard`) encoded aggregate finiteness via `c.cast(t.Float64).sub(0.5).sqrt().mul(0).add(e).add(e.mul(0)).nanToNull()`, `src/packs/qf/portfolio.ts` repeated `x.mul(0).eq(0)`, and `src/packs/genai.ts` repeated `fltRaw.sub(fltRaw).eq(0)` because `FloatOps` offered only `isNaN()` and `nanToNull()`.
4. **No safe scalar parse/cast:** `src/packs/genai.ts` (`withGenAiAttrs`) wrapped OTel `Map(String, String)` values inside synthetic JSON (`'{"v":' + raw + '}'`) + `jsonPath("v", t.Float64)` to parse malformed/overflowing strings without throwing ClickHouse errors.
5. **Missing core predicates and top-level helpers:** Negating membership required `.isIn(...).not()`, null-safe equality required manual `eq`/`isNull` expansion, variadic boolean composition with optional clauses had no `all(...)`/`any(...)` helpers, string assembly lacked `concat(...)`/`concatWs(sep, ...)` auto-coercing scalar operands, and `src/packs/ops.ts` relied on an internal `relativeDate` helper unavailable publicly.
6. **Accessor & typing gaps:** `arr.contains` rejected `param()` and `Expr` values; `str.*` predicates lacked case-insensitive `str.icontains` and expression needles; temporal accessors lacked `dt.toUnixTimestamp(unit?)`, `endOfMonth()`, and `endOfWeek()` (plus `dt.endOfMonth()` / `dt.endOfWeek()`); `TEnum<L>.mapValues(record)` accepted arbitrary string keys instead of constraining keys to `L`; `fillNull`/`coalesce`/`greatest`/`least` rejected untyped `Placeholder`; and `fillNull` rejected lossless numeric width widening (e.g., `Nullable(Int32).fillNull(r.f64)`).

## Decision

### 1. Three-argument `when(cond, thenVal, elseVal?)` (no separate `iff` export)
- Add 3-argument overloads directly to `when()` in `spec/contracts.ts` and `src/expr.ts` for both row (`Expr`) and aggregate (`Agg`) grains, expanding directly to the canonical `case` AST node (identical to `when([[cond, thenVal]], elseVal)`).
- Preserve exact non-nullability (decision 0182): return `N = false` when both `thenVal` and `elseVal` are non-null, and `N = true` when `elseVal` is omitted, `null`, or nullable.
- Do not introduce a separate `iff` export so there is one canonical conditional builder.

### 2. `NumericOps`: `divOrNull`, `divOrZero`, `rsub`, `rdiv`
- Expose on `NumericOps<K, T, N>` (serving both `Expr` and `Agg` grains) and expand eagerly to canonical IR nodes:
  - `rsub(lhs)` expands to `lhs - x` (`lhs.sub(this)`).
  - `rdiv(lhs)` expands to `lhs / x` (`lhs.div(this)`).
  - `divOrNull(den)`: for decimal division (`this.div(den)` already returns `Nullable(Decimal)` with `NULL` on zero divisor per S13/S14), returns `this.div(den)`. For float/integer division, expands to `this.div(den).finiteOrNull()`, returning `Nullable(Float64)` where zero divisor, `NULL` operand, or non-finite float quotient (`±Inf`, `NaN`) yields SQL `NULL`.
  - `divOrZero(den)`: expands to `this.divOrNull(den).fillNull(0)`, returning non-nullable `Float64` (or non-nullable `Decimal`) with `0` whenever `divOrNull(den)` would produce `NULL` (zero divisor, `NULL` operand, or non-finite float quotient).

### 3. `FloatOps`: `isFinite`, `isInfinite`, `finiteOrNull`
- Add three unary IR operators (`IS_FINITE`, `IS_INFINITE`, `FINITE_OR_NULL`) on `FloatOps<K, T, N>` (available on both `Expr` and `Agg` grains), modeled end-to-end across Pass 1 (`bind.ts`), SQL (`sql.ts`), `toLocal()` (`local.ts`), `createModel()` (`model.ts`), canonical source (`source.ts` / `source.ebnf`), and the reference interpreter (`test/reference.ts`).
- Verified against ClickHouse `26.8` and `26.12` (both default and `min_count_to_compile_expression=0`):
  - `isFinite()` lowers to `isFinite(x)` (returning `Bool` with receiver nullability `N`: `NULL` for `NULL`, `false` for `±Inf`/`NaN`, `true` for finite floats).
  - `isInfinite()` lowers to `isInfinite(x)` (returning `Bool` with receiver nullability `N`: `NULL` for `NULL`, `true` for `±Inf`, `false` for finite floats and `NaN`).
  - `finiteOrNull()` lowers to `if(isFinite(x), x, CAST(NULL, 'Nullable(Float64|Float32)'))` (via single-evaluation `let1` when non-trivial), returning `Val<K, T, true>` where finite values pass through and `NULL`, `NaN`, and `±Inf` become SQL `NULL`.

### 4. `CoreOps`: `tryCast`, `notIn`, `eqNullSafe`
- **`tryCast(type)`** (built-in `"tryCast"`, option `type` — scalar targets only per S8, `ScalarCastType`):
  - Always returns `Val<K, U, true>` (`Nullable(U)`). Rejects composite targets (`Array`, `Map`, `Tuple`, `JSON`, `Opaque`) at compile time (`ScalarCastType`) and runtime (`E-TYPE`, S8).
  - Verified against ClickHouse `26.8` and `26.12` (default and JIT):
    - `accurateCastOrNull('nan'|'NaN'|'inf'|'-inf', 'Float64')` returns IEEE `NaN`/`±Inf` (preserving S3; chain `.finiteOrNull()` when non-finite floats must also become `NULL`).
    - `accurateCastOrNull(' 42 ', 'Float64'|'Int64')` and `accurateCastOrNull(100.5, 'Int64')` return `NULL` (strict parsing, exact integer conversion).
    - ClickHouse `26.8` quirks guarded explicitly in `BUILTIN_SQL["tryCast"]` (using inner `if(cond, nn, safeDefault)` so vectorized/JIT branches never throw):
      - `String` → `Date`/`Date32`: validated ISO `YYYY-MM-DD` regex + `parseDateTime64BestEffortOrNull` / calendar range check (`1970-01-01..2149-06-06` for `Date`, `1900-01-01..2299-12-31` for `Date32`), preventing ClickHouse `Date` clamping or integer-seconds misinterpretation.
      - Numeric → `Date`/`Date32`: explicit epoch-day range check before `toDate`/`toDate32` (preventing ClickHouse `accurateCastOrNull(70000, 'Date')` Unix-seconds wrap).
      - `String` → `DateTime`/`DateTime64`: explicit pre-1970 / post-2106 range check on `DateTime` (preventing `accurateCastOrNull` clamping `1960-01-01` to `1970-01-01`).
      - `String`/`Int` → `Enum8`/`Enum16`: explicit member `multiIf` mapping (avoiding ClickHouse 26.8 error 691 on `accurateCastOrNull(..., 'Enum...')`).
      - `String` → `Bool`: case-insensitive `'true'`/`'1'`/`'false'`/`'0'` mapping (`NULL` on empty or other strings).
    - Full parity in `toLocal()` and `test/reference.ts`.
- **`notIn(values)`:** Expands directly to `this.isIn(values).not()` (accepting literal arrays, `SingleColFrame`, and typed/untyped `Placeholder` matching `isIn`, preserving SQL three-valued `NULL` semantics and `param.optional()` omission).
- **`eqNullSafe(other)`:** Binary IR op `EQ_NULL_SAFE` returning non-nullable `Val<CombineKind<K, K2>, TBool, false>`.
  - Two `NULL`s compare `true`; `NULL` vs. non-`NULL` compares `false`; non-`NULL` values follow S27 `eq` semantics (`NaN` is never equal to `NaN`, `-0.0 = +0.0`, decimals compare by value).
  - Lowered via S27 `eqSql` + `ifNull(..., 0)` (with `let2` single-evaluation when both operands are nullable: `if(isNull(a), isNull(b), ifNull(eqSql(a, b), 0))`) rather than ClickHouse `<=>` / `isNotDistinctFrom`, guaranteeing invariant S27 float/NaN/Enum semantics and immunity to `join_use_nulls` and JIT compilation across ClickHouse 26.8 and 26.12.
  - Participates in `A-SCHEME-MISMATCH` identifier-scheme checks alongside `eq`/`ne`/`isIn`.

### 5. Top-level helpers (`src/index.ts`, `spec/contracts.ts`)
- **`all(...preds)` / `any(...preds)`:** Variadic logical `AND`/`OR` combinators over boolean expressions (`Expr` or `Agg` grain) that skip `undefined` entries cleanly. Empty or all-`undefined` calls return `lit(true, t.Bool)` for `all()` and `lit(false, t.Bool)` for `any()` (logical identities for `AND` and `OR`).
- **`concat(...parts)`:** Auto-coerces scalar literals, `Placeholder`, `null`, and scalar expressions (`String`, numbers, `Bool`, temporal, `Enum`, `UUID`, `IP`, `Decimal`) to `String` via `.cast(t.String)` and lowers to `"str.concat"` (`concat(...)`). Propagates `NULL` if any part is `NULL` (both row and `Agg` grains).
- **`concatWs(sep, ...parts)`** (built-in `"str.concatWs"`): Joins non-`NULL` scalar parts with constant `sep` (`string` literal or `String` `Placeholder`) via `arrayStringConcat(arrayFilter(x -> isNotNull(x), [p1, ...]), sep)` (ClickHouse `arrayStringConcat` requires a constant separator). Skips `NULL` parts while preserving `""` empty strings, returning non-nullable `String` (`""` when all parts are `NULL`).
- **`agoDate(back, { tz? })`:** Publicly exports calendar-date relative time (`relativeTime` with `dateTz`, returning `Expr<TDate, false>` as `Date32` in `tz`, default `"UTC"`), resolved from `{ now }` at compile/execution time (L10 pure).

### 6. Accessor & typing parity
- **`arr.contains(value)`:** Accepts `Placeholder<string>` (inferred as element type, S25) and `Expr<ElemPeer, boolean>` in addition to literals. Both SQL (`has(...)`) and `toLocal()` match ClickHouse `has()` semantics (`NaN` matches `NaN`, `NULL` matches `NULL` in `Array(Nullable(T))`, `-0.0` matches `0.0`).
- **`str.icontains` and `Expr<TStr>` needles:**
  - Add built-in `"str.icontains"` lowering to `positionCaseInsensitiveUTF8(s, needle) > 0` (supporting literal, `Placeholder`, and `Expr<TStr, boolean>`, preserving receiver/needle nullability).
  - Accept `Expr<TStr, boolean>` in `str.contains`, `str.icontains`, `str.startsWith`, `str.endsWith`, `str.like`, `str.ilike`, `str.match`, `str.replaceRegex`, and `matches`.
  - Keep `str.split`, `str.extract`, and `str.extractAll` constant-needle/pattern only (`string | Placeholder<string>`), matching ClickHouse's `splitByString`/`extract`/`extractAll` requirement for constant separators/patterns (rejecting non-constant expressions cleanly with `E-TYPE`).
- **Temporal accessors:**
  - `dt.toUnixTimestamp(unit?: "s" | "ms" | "us" | "ns")` (built-in `"dt.toUnixTimestamp"`, default `"s"`): returns `Int64` (preserving receiver nullability) on `DateTime`/`DateTime64`, using exact `Int64`/`Int128` tick arithmetic for full `1900–2299` pre-1970 and sub-second precision without `UInt32` clamping.
  - `endOfMonth(opts?)` / `dt.endOfMonth(opts?)` (alias to `"lastDayOfMonth"` built-in) and `endOfWeek(opts?)` / `dt.endOfWeek(opts?)` (built-in `"endOfWeek"`, ISO Sunday `Date32`, matching `startOfWeek`'s ISO Monday convention) on `TimeAccessors`, `DateAccessors`, and `DynamicAccessors`.
- **Enum-constrained `mapValues`:** Constrain `MapValuesRecord<T, V>` to `Readonly<Partial<Record<L, V>>>` when `T` is `TEnum<L>` (catching typos in enum labels at compile time), falling back to `Readonly<Record<string, V>>` for non-enum, `TAny`, and dynamic columns.
- **`Placeholder` & numeric widening in `fillNull` / `coalesce` / `greatest` / `least`:**
  - Accept untyped `Placeholder<string>` in `fillNull`, `coalesce`, `greatest`, and `least` (both fluent methods and top-level helpers), inferring parameter type from peer operands (S25).
  - Allow lossless numeric width widening in `fillNull` (e.g., `Nullable(Int32).fillNull(r.f64)` → `Float64`, `Nullable(UInt16).fillNull(r.i64)` → `Int64`, `Nullable(Int64).fillNull(r.u64)` → `Int128`) via `commonBuiltInType` (`fullKeyType`) and explicit `CAST` in SQL, while rejecting lossy `Int64`/`Float` and `Decimal`/`Float` combinations (S13).

### 7. Pack refactors & dogfood
- Refactored `src/packs/qf/helpers.ts` (`aggGuard`) to `when(cond, expr, null).finiteOrNull()` and `src/packs/qf/portfolio.ts` to `.isFinite()` + 3-arg `when()`.
- Refactored `src/packs/genai.ts` (`withGenAiAttrs`) to `.str.trim()`, `.tryCast(t.Float64).finiteOrNull()`, `.tryCast(t.Int64)`, and 3-arg `when()`, removing the 19-line JSON-wrapping workaround.
- Added a dogfood question exercising all new capabilities in `dogfood/queries.ts`.

## Consequences

- Built-in catalog grows from `96` to `101` (`str.icontains`, `str.concatWs`, `dt.toUnixTimestamp`, `endOfWeek`, `tryCast`); all `101` are supported in `toLocal()`, `createModel()`, `toSource()`/`parseSource()`, `expr` formulas, and ClickHouse `26.8` & `26.12` (default and JIT).
- Pack code eliminates every ad-hoc finiteness and JSON-cast hack while preserving 100% behavioral parity and safe-mode round-tripping.
- Bundle size and TypeScript instantiation budgets remain well within existing ceilings in `BUDGETS.md` without raising any `*.max` limit.
