# Decision 0215: Polish Contradictory Error Messages and Standardize Missing `eventTime` Clock-Role Refusals to `E-ROLE`

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #623, decision 0047, decision 0085, decision 0097, decision 0107, decision 0191, decision 0193, decision 0214
- **Authority:** `spec/spec.md` (§8.1, §8.4, §8.5, §11.3, §13), `LAWS.md` (S1, S15, S23, S25, S26)

## Context

Issue #623 identified eight contradictory, inaccurate, or unhelpful error messages and advisory suggestions across the builder, literal validator, local execution engine, compiler advisor, and semantic model layers:

1. **`withRoles({ uniqueKeys: true })` without `entityKeys` and missing role columns (`src/frame.ts`, `src/local.ts`, `src/catalog.ts`):** `incoherent()` already explained that `uniqueKeys` requires `entityKeys`, yet `Frame.withRoles()`, `LocalFrame.withRoles()`, and `catalog.annotate()` hardcoded `suggestion: "Declare an eventTime role alongside it."`. In addition, unknown role column references lacked available-column context and `nearest()` suggestions on catalog overlays.
2. **Composite and opaque literals (`src/value.ts`, `src/expr.ts`):** `canonical()` fell through to its `default` branch for `Map`, `Tuple`, `JSON`, and `opaque` types, blaming missing frame schema (`Give the frame a schema with tableRef(database, table, columns).`) even when the caller explicitly passed a full type spec such as `lit({ a: 1 }, t.Map(t.String, t.Int64))`.
3. **`LocalFrame.distinctValues()` / `valueCounts()` search hints (`src/local.ts`):** Previously `#searched()` threw `E-UNSUPPORTED-LOCAL` for `param()` placeholders and immediately afterward told callers passing non-string search values to `"Pass a string, param(name), or param.optional(name)."` — a direct self-contradiction. Decision 0214 (#620) subsequently added full `param()` / `param.optional()` support to `LocalFrame` (including `#searched()`), resolving the contradiction directly so the `E-TYPE` suggestion matches supported behavior.
4. **Unsorted `limit()` and `dedup()` `A-NONUNIQUE-ORDER` advisories (`src/bind.ts`, `src/local.ts`):** Unsorted `tbl.limit(5)` and `tbl.dedup("id")` emitted generic messages referencing `limitBy()` and suggested `tieBreakSeq` / `uniqueOrder` roles rather than calling `.sortBy(...)` (or `.topN(...)` / `.latestBy(...)`).
5. **Inconsistent error codes for missing `eventTime` clock role (`src/frame.ts`, `src/expr.ts`, `src/local.ts`, `src/model.ts`, `spec/spec.md` §11.3):** When `{ on }` was omitted and no `eventTime` role was present, `resample()` threw `E-ROLE`, whereas `last()`, time-based `roll({ window })`, `windowFunnel()`, `summarize({ timeRange | every })`, `AnalyticalRequest.timeRange`, and `values({ window })` threw `E-TYPE` (and `LocalFrame` time-based `roll({ window })` threw `E-ORDER`).
6. **Precision-excess timestamp literals (`src/value.ts`):** `r.ts.ge(new Date())` against precision-0 `DateTime` (and sub-precision `InstantValue` / ISO strings) failed with `... has more precision than DateTime` with no actionable suggestion to use `now()`, truncate milliseconds, or cast to `DateTime64`.
7. **`isIn([param("a")])` literal parse errors (`src/expr.ts`):** Passing a `Placeholder` or typed `param()` inside the array argument of `isIn([...])` fell into scalar literal validation (`is not a string` / `is not a safe integer`) instead of explaining how to pass a list parameter.
8. **Relation validation and flat `ModelOverlay` misuse (`src/model.ts`):** `normalizeRelation()` did not call `given()` on equi relations (silently dropping unknown keys or as-of options passed without `kind: "asof"`), and passing a flat overlay (`{ orders: { measures: ... } }`, `{ measures: ... }`, or `{ "db.orders": { ... } }`) or bare `Frame` / flat `{ table: Frame }` source to `createModel()` / `semanticOverlay()` produced misleading `ModelOverlay.orders.measures takes no option ...` errors.

## Decision

1. **Standardize missing `eventTime` clock-role refusals (when `{ on }` is omitted) to `E-ROLE` (`spec/spec.md` §11.3):**
   - `Frame.last()`, `Frame.resample()`, time-based `roll({ window })`, `windowFunnel()`, `summarize({ timeRange | every })`, `AnalyticalRequest.timeRange`, `values({ window })`, and their `LocalFrame` equivalents all fail with **`E-ROLE`** when `{ on }` is omitted and no `eventTime` role is declared, with consistent suggestion `Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).`.
   - Order-dependent operations (`first()`, `last()` aggregate, `ewm()`, `cum()`, `roll({ rows })`, `shift()`) continue to fail with **`E-ORDER`** when `orderBy` is omitted without `eventTime` (S1, L7).
   - No new error or advisory codes are added (total remains 48).
2. **Polish all seven remaining error and advisory sites:**
   - Suggest `entityKeys` for `uniqueKeys: true` without `entityKeys`, and include the missing column name, available columns, and `nearest()` hint in `Frame.withRoles()`, `LocalFrame.withRoles()`, and `catalog.annotate()`.
   - Distinguish nested `Array`, composite (`Map`, `Tuple`, `JSON`), `opaque`, and untyped (`any`) literal refusals in `canonical()`, passing `"lit()"` context from `literal()`.
   - Verify `LocalFrame.distinctValues()` / `valueCounts()` accept `param(name)` and `param.optional(name)` (via decision 0214) with no contradictory `E-UNSUPPORTED-LOCAL` vs. `E-TYPE` messaging.
   - Tailor `A-NONUNIQUE-ORDER` messages and suggestions in both `src/bind.ts` and `src/local.ts` for unsorted vs. non-totally-ordered `limit()`, `dedup()` (`limitBy(1)`), and `limitBy()`.
   - Add concrete truncation / `now()` / `DateTime64` suggestions for precision-excess `Date`, `InstantValue`, and ISO timestamp literals in `instantTicks()`.
   - Reject `Placeholder` and typed `param()` elements inside `isIn([...])` with `E-PARAM` suggesting `.isIn(param("xs"))`.
   - Enforce `given()` on both equi and as-of relations in `normalizeRelation()` (with a dedicated hint when as-of options are supplied without `kind: "asof"`), and detect bare `Frame`, flat source maps, and flat/dotted `ModelOverlay` shapes in `buildInternals()`.

## Evidence

Verified by unit tests across `test/builders.test.ts`, `test/expr.test.ts`, `test/value.test.ts`, `test/local.test.ts`, `test/bind.test.ts`, `test/advisories.test.ts`, `test/model.test.ts`, `test/roles.test.ts`, `test/evidence.test.ts`, `test/dogfood.test.ts`, `node tools/build.ts --verify`, and gates (`spec lock`, `size`, `type cost`, `xref`, `contracts (current)`, `rejections`, `typecheck`).

## Consequences

- Missing `eventTime` clock-role errors are now uniformly `E-ROLE` across `last()`, `resample()`, time-based `roll({ window })`, `windowFunnel()`, `summarize()`, `AnalyticalRequest`, `values({ window })`, and `LocalFrame`, matching `spec/spec.md` §11.3 and §13.
- Callers hitting any of the eight error or advisory sites receive accurate, non-contradictory diagnostics with directly actionable fixes across both `Frame` and `LocalFrame`.
