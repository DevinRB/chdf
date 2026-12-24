# Decision 0206: Exact `Table` Value Round-Tripping (`DateValue`, `InstantValue`, `DecimalValue`) and `WindowSpec` Formula Interpolation

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #612, Decision 0187, Decision 0189, Decision 0193
- **Authority:** `LAWS.md` (L5, L8, L10, S15, S23, S27), `spec/contracts.ts`, `spec/expr.ebnf`, `spec/spec.md` (§5.4, §6.3)

## Context

Issue #612 reported two interoperability gaps verified live on `main`:

1. **Exact `Table` value round-tripping:** Values decoded from a `Table` (`DateValue`, `InstantValue`, `DecimalValue`) failed with `E-TYPE` when passed back into column comparisons (`.eq()`, `.lt()`, `.between()`), `filter({ col: val })`, `inRange()`, `isIn()`, `lit()`, `when()`, `bind()`, `LocalFrame`, or `chdf/sealed` parameters. `canonical()` in `src/value.ts` (and `canonicalScalar()` in `src/sealed.ts`) accepted only strings, numbers, bigints, and JavaScript `Date` objects, forcing callers to manually unwrap `.toISOString()` / `.toString()` and losing compile-time support in `Lit<T>` and `BindValue`.
2. **`WindowSpec` interpolation in ``expr`...` `` and ``where`...` ``:** Passing a reusable `window({ by, orderBy, ... })` spec into ``expr`sum(price).over(${w})` `` threw `E-TYPE: Partition key 1 of .over expects expressions or plain JavaScript values, not object.` because `WindowSpecImpl` has a custom prototype (so `isPlainOptions()` rejected it), `WindowSpec` was missing from `FormulaInterpolation` / `WhereInterpolation`, and `lag()`/`lead()` were absent from `FORMULA_HELPERS` and `spec/expr.ebnf`.

## Decision

1. **Unwrap `DateValue`, `InstantValue`, and `DecimalValue` losslessly with strict S15/S23/S27 enforcement (`src/dtype.ts`, `src/value.ts`, `src/sealed.ts`, `src/expr.ts`, `spec/contracts.ts`, `spec/spec.md`):**
   - Place pure, zero-dependency helpers (`formatDecimal`, `isDecimalValue`, `isDateValue`, `isInstantValue`, `scaleInstantTicksExact`) in leaf module `src/dtype.ts`, keeping `chdf/sealed` isolated from the compiler and avoiding bundle bloat.
   - `canonical()` (and `canonicalScalar()` in `src/sealed.ts`):
     - `DateValue` -> exact integer `days` validated against `Date` (`0..65535`) or `Date32` (`-25567..120529`) bounds; refused on `DateTime`/`DateTime64` columns (S15/S27: a calendar date carries no time zone).
     - `InstantValue` -> exact integer `ticks` rescaled losslessly from `value.precision` to target precision (`0..9`), refusing any non-zero truncated sub-ticks (`E-TYPE`, S15) and enforcing `DateTime` / `DateTime64(p)` range bounds; refused on `Date`/`Date32` columns (S15/S27).
     - `DecimalValue` -> exact decimal text formatted from `(unscaled, scale)` without passing through a float (L5), stripping trailing fractional zeros before checking target `Decimal(P, S)` scale and precision bounds (S23), and emitting canonical spelling.
   - Split `TDate` and `TTime` branches in `Lit<T>` so `DateValue` is accepted only for `TDate` (and `TAny`), `InstantValue` only for `TTime` (and `TAny`), and `DecimalValue` for `TDecimal` (and `TAny`). Add `DateValue | InstantValue | DecimalValue` to `BindValue`, `Interpolation`, `WhereInterpolation` arrays, `when()` / `mapValues()` / `concat()` / `dictGet()` / `law.between()` / `law.in()` / `DynamicAccessors.inRange()` / `Connection.view()` input types, and update `interpolated()`, `whenLiteralType()`, `inRange()`, `dt.diff()`, `coerceConcatPart()`, `law.between()`, `law.in()`, `pivot()`, `viewArgNode()`, and `parseInstantNs()` accordingly.

2. **Support `WindowSpec` interpolation and `lag`/`lead` helpers in ``expr`...` `` and ``where`...` `` (`src/formula.ts`, `src/expr.ts`, `spec/contracts.ts`, `spec/expr.ebnf`, `spec/spec.md`):**
   - Add `WindowSpec` to `WhereInterpolation` (inherited by `FormulaInterpolation`) and allow `{ ...w, default }` options records in `FormulaRecordInterpolation`.
   - Add `"lag"` and `"lead"` immediately after `"shift"` in `spec/expr.ebnf` (`other-fn`) and `FORMULA_HELPERS` in `src/formula.ts`, supporting optional `default:` named options on `shift`/`lag`/`lead`.
   - Recognize `isWindowSpec(v)` in `src/formula.ts` for `.over(${w})`, `.cum(${w})`, `.roll(${w})` (plus `.roll(n, ${w})` / `.roll('7d', ${w})` / `.roll(${w}, minPeriods: k)`), `shift`/`lag`/`lead`/`diff`/`pctChange` (both 2-arg and 3-arg forms, plus optional `default:`), and single-call ranking functions (`rowNumber(${w})`, `rank(${w})`, `denseRank(${w})`, `ntile(n, ${w})`, `percentRank(${w})`, `cumeDist(${w})`, `nthValue(x, n, ${w})`), delegating directly to the fluent builders (`target.over(w)`, `target.cum(w)`, `target.roll(w)`, `target.lag(n, w)`, etc.) after resolving any deferred column expressions inside `w`.
   - Recognize windowed ranking calls with `${w}` in `hasReduction()` so `where\`rowNumber(${w}) <= 3\`` works in `.qualify()` / `.filter()`.

## Evidence

Verified with unit, formula/EBNF corpus, contract type (`contracts (current)` and `contracts (floor)`), sealed isolation (`node tools/build.ts --verify`), dogfood, and live ClickHouse 26.8 and 26.12 engine tests under default settings and `min_count_to_compile_expression=0`.

## Consequences

- Collected `Table` rows (`DateValue`, `InstantValue`, `DecimalValue`) round-trip cleanly into subsequent filters, `lit()`, `when()`, `bind()`, `LocalFrame`, and `chdf/sealed` calls at both runtime and TypeScript compile time while preserving L5/S15/S23/S27 exactness and safety.
- Reusable `window(...)` specs compose identically in fluent chains and ``expr`...` `` / ``where`...` `` formulas with zero new IR node kinds.
