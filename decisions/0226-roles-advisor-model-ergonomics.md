# Decision 0226: Roles, Advisor, and `SemanticModel` Ergonomics (`safeValidateRequest`, Lossless Temporal Cast Roles, Composite `advise()` Attribution, Upstream `RoleDrop` Causes, `SemanticTable.select` Options & `ModelDescription` Metadata)

- **Date:** 2026-12-27
- **Status:** Accepted
- **Related:** Issue #674, decisions 0047, 0137, 0167, 0176, 0191, 0192, 0214, 0215
- **Authority:** `spec/spec.md` (§4.3, §8.1, §8.4, §13), `spec/contracts.ts`, `LAWS.md` (S1, S3, S10, L8, L10, L11, L12, L13)

## Context

The v0.4.0-beta.1 comprehensive audit (Tier-2 items #15–#19, issue #674) identified five ergonomic rough edges spanning request validation diagnostics, temporal role propagation, multi-branch static advisories, role/order failure diagnostics, and semantic model drill-through/introspection:

1. **Noisy `safeValidateRequest()` diagnostics (#15):** `ValidationIssue.message` copied `ChdfError.message`, which already embeds both `"${code}: "` and the `suggestion` string, duplicating `issue.code` and `issue.suggestion`. Worse, `E-IR` errors inside `validateRequest()` / `safeValidateRequest()` / `fromRequest()` fell back to the generic `E-IR` catalog/plan boilerplate (`"Load a supported plan or catalog snapshot: plans must use known nodes only and stay within size limits."`), and several `RequestPolicy` `E-BUDGET` rejections fell back to scan-budget advice instead of policy-specific fixes.
2. **Clock roles dropped by lossless temporal `cast()` (#16):** Casting a temporal column to a wider lossless temporal representation (such as `Date -> Date32`, `DateTime -> DateTime64(3)`, widening `DateTime64` precision, adding `Nullable(...)`, or wrapping/unwrapping `LowCardinality(...)`) preserves temporal ordering and exact instant values—and `src/causal.ts` already recognized these conversions via `safeTemporalCastChain`—yet `src/roles.ts` and `src/evidence.ts` treated every `cast` as an arbitrary replacement, dropping `eventTime`, `knownAt`, `recordedAt`, `tieBreakSeq`, `uniqueOrder`, `validInterval`, `assumedLag`, `lateness`, and ordering uniqueness evidence.
3. **Unattributed and duplicated advisories on composite plans (#17):** On multi-branch plans (`join`, `asofJoin`, `union`, `semiJoin`, `antiJoin`, `crossJoin`, subqueries), `frame.advise()` omitted branch paths on advisories and relied on pointer-identity `WeakSet` deduplication, leaving users unable to tell which branch (`left`, `right`, `inputs[i]`, subquery `plan`) triggered an advisory and letting shared subplans emit duplicate advisories—especially after `loadPlan(q.toIR())` deserialization (L12).
4. **Hidden upstream `RoleDrop` causes on `E-ROLE` and `E-ORDER` (#18):** `frame.roles().dropped` already tracks every role dropped earlier in a chain (role name, column, 0-based verb index, and reason), but downstream verbs failing with `E-ROLE` (missing `eventTime`, `knownAt`, `recordedAt`, `entityKeys`, or `measures`) or `E-ORDER` (lost `tieBreakSeq` / `uniqueOrder` / `uniqueKeys` / `eventTime`) did not surface the matching upstream `RoleDrop`, forcing callers to inspect `.roles().dropped` separately to learn why a previously declared role disappeared.
5. **Limited `SemanticTable.select()` ergonomics and incomplete `ModelDescription` metadata (#19):**
   - `SemanticTable.select()` lacked inline `{ where, recordedAt, orderBy, limit }` options (requiring callers to manually filter/sort/limit or fall back to untyped JSON `request()`), and lacked array-form `select(["a", "b"], opts?)`.
   - `model.describe()` exposed `typeText` and flat `FieldRole[]` names on `columnMeta`, but omitted parsed `ChDtype` (`dtype`), structured `Measure` roles (`measureRole`), table-level `Roles` (`roles`), and `typeText`/`dtype`/`nullable` on declared `measures[]` and `dimensions[]`.

## Decision

1. **Clean `safeValidateRequest()` / `validateRequest()` / `fromRequest()` messages (`src/errors.ts`, `src/model.ts`, `spec/contracts.ts`, `spec/spec.md`):**
   - Preserve the unformatted error detail and explicit-suggestion flag as non-enumerable symbols on `ChdfError` (`errorDetail(err)`, `hasExplicitSuggestion(err)`), leaving `ChdfError.message`, `code`, `suggestion`, and JSON/wire serialization unchanged.
   - In `validateRequestCore()`, replace default `E-IR` snapshot boilerplate with the request-specific suggestion `"Check the AnalyticalRequest fields against model.describe() or model.toJsonSchema()."` consistently across `safeValidateRequest()`, `validateRequest()`, and `fromRequest()`, and attach explicit policy-specific suggestions to `E-BUDGET` rejections (`maxHops`, `maxGroupBy`, `maxWhereClauses`, `requireTimeRange`, `maxWindow`).
   - Populate `ValidationIssue.message` from `errorDetail(err)` so `issue.code`, `issue.message`, and `issue.suggestion` are cleanly separated without redundant prefixes or duplicated suggestion text.

2. **Lossless temporal `cast()` preservation for clock and ordering roles (`src/roles.ts`, `src/evidence.ts`, `src/frame.ts`, `src/local.ts`, `src/causal.ts`, `spec/spec.md`):**
   - Align `src/roles.ts` and `src/evidence.ts` with the exact lossless temporal cast rules in `safeTemporalCastChain`: a `cast` (or chained `cast` + `nanToNull`) preserves `eventTime`, `knownAt`, `recordedAt`, `tieBreakSeq`, `uniqueOrder`, `validInterval`, `assumedLag`, `lateness`, pinned/bounded tracking, and uniqueness/order-injectivity evidence across `select`, `assign`, `cast`, `groupBy().agg()`, and `latestBy` when it is strictly lossless and order-preserving:
     - `Date -> Date32` (or same date kind),
     - `DateTime -> DateTime64(p)` or `DateTime64(p1) -> DateTime64(p2)` with `p2 >= p1` (any compatible/matching timezone; adding or changing timezone on instant-preserving `DateTime`/`DateTime64` keeps exact instant ordering),
     - wrapping non-`Nullable` in `Nullable(...)` or wrapping/unwrapping `LowCardinality(...)` over a lossless inner temporal type.
   - Lossy casts (`DateTime64 -> DateTime`, `DateTime64(6) -> DateTime64(3)`, `Date32 -> Date`, `DateTime* -> Date*`, `Date* -> DateTime*`, `Nullable -> non-Nullable`, or casting to non-temporal types such as `String`/`Int64`) continue to drop clock roles and uniqueness evidence with a `RoleDrop`.
   - Maintain full L11/L12 parity across `Frame`, `loadPlan(q.toIR())`, `LocalFrame`, and `checkCausal()`.

3. **Deduplicated, branch-attributed `advise()` on composite plans (`src/bind.ts`, `src/format.ts`, `src/local.ts`, `spec/contracts.ts`, `spec/spec.md`):**
   - Compute O(N) bottom-up structural plan fingerprints (L13) across plans and nested expression subqueries (`subquery`, `inSubquery`) on both the server binder (`src/bind.ts`) and local engine (`src/local.ts`), eliminating pointer-identity `WeakSet` divergence between live DAGs and JSON-deserialized `loadPlan(q.toIR())` plans (L12).
   - Attach `Advisory.path?: NodePath` whenever an advisory originates inside a composite multi-branch subtree (`left`, `right`, `inputs[i]`, or subquery `plan`—keeping `path` omitted on linear single-branch plans and transparent across synthetic `withTotals()` unions so existing single-branch behavior is unchanged).
   - Format non-empty branch paths in `AdvisoryList.text` (e.g., `[A-KEY-FILTER] (right) ...` or `[A-RIGHT-UNFILTERED] (left.right) ...`).
   - Deduplicate advisories structurally: identical advisories originating from the same structural subplan at the same branch path (or repeated across synthetic `withTotals()` branches or shared CTE/subplan references) collapse deterministically while keeping distinct advisories from distinct branches separately attributed.

4. **Upstream `RoleDrop` causes in `E-ROLE` and `E-ORDER` diagnostics (`src/roles.ts`, `src/evidence.ts`, `src/expr.ts`, `src/frame.ts`, `src/local.ts`, `src/model.ts`, `spec/spec.md`):**
   - Add `findRoleDrop()` / `roleDropNote()` helpers that look up the most recent matching `RoleDrop` entry from `roles().dropped` (by role kind and optional column name).
   - Append concise parenthetical cause context (e.g. `(eventTime "ts" was dropped at verb 1: "ts" is dropped)`) to `E-ROLE` errors (missing `eventTime`, `knownAt`, `recordedAt`, `entityKeys`, `measures`, or snapshot `sum`) and `E-ORDER` errors (missing total order after dropping `eventTime`, `tieBreakSeq`, `uniqueOrder`, or `uniqueKeys`) across `Frame`, `LocalFrame`, `SemanticModel`, and expression order checks. When a role was never declared, messages remain unchanged.

5. **`SemanticTable.select()` options and enriched `ModelDescription` (`spec/contracts.ts`, `spec/spec.md`, `src/model.ts`, `src/jsonschema.ts`, `spec/contracts.test-d.ts`):**
   - Export `SemanticSelectOptions<S, DT, RCols>` with optional `{ where?, recordedAt?, orderBy?, limit? }` and extend `SemanticTable.select()` across all four call forms:
     - `select(names: readonly [K, ...K[]], options?)`
     - `select(...names: readonly [K, ...K[]])` and `select(...args: readonly [K, ...K[], SemanticSelectOptions<S, DT, RCols>])`
     - `select(spec: SemanticSelectRecord, options?)`
     - `select(fn: (r: SemanticRowOf) => R, options?)`
   - Dotted relation paths and derived dimensions referenced inside `options.where` (supporting `WhereExpr`, plain equality maps with S3 `null` refusal, row expressions, deferred `where\`...\``, and callbacks `(r) => ...`) trigger automatic `expandRelations(..., options.recordedAt)` pre-projection; `options.orderBy` and `options.limit` apply post-projection, matching `fromRequest({ select, where, recordedAt, orderBy, limit })` and desugaring purely into core `PlanNode`s.
   - Extend `ModelColumnDescription` with optional `dtype?: ChDtype` and `measureRole?: Measure`, extend `ModelDescription` table entries with optional `roles?: Roles` (when non-empty), and extend `measures[]` and `dimensions[]` entries with optional `typeText?: string`, `dtype?: ChDtype`, and `nullable?: boolean` (deeply frozen). Update `src/jsonschema.ts` fallback scope collection to read `table.roles?.eventTime` and `columnMeta[].measureRole` when WeakMap hints are absent (e.g., JSON-cloned descriptions).

## Evidence

- Unit, property, L12 plan-reload parity, and `LocalFrame` parity tests in `test/roles.test.ts`, `test/causal.test.ts`, `test/advisories.test.ts`, `test/evidence.test.ts`, and `test/model.test.ts`.
- Static contract positive and negative (`@ts-expect-error`) type tests in `spec/contracts.test-d.ts`.
- Cross-reference validation (`node tools/xref.ts`) and spec-lock check (`test/speclock.test.ts`).

## Consequences

- Zero new `PlanNode` kinds, zero `source.ebnf` grammar changes, zero runtime dependencies, and unchanged error/advisory code count (48).
- All existing callers of `safeValidateRequest`, `advise()`, `SemanticTable.select()`, and `model.describe()` remain source- and wire-compatible; `SemanticSelectOptions` is re-exported publicly from `src/index.ts`.
- Adding overloads to `SemanticTable.select` may shift the compiler diagnostic code on invalid `SemanticTable.select()` calls in `spec/rejections.txt` from `TS2345` to `TS2769` (re-pinned via `npm run golden`).
