# 0099: Column-scoped `allowLookahead` override and measure role retraction (`kind: "none"`)

2026-12-02 · accepted

## Context

`chdf` catches look-ahead leakage (`checkCausal()`, `law.causal()`) and measure-aggregation errors (`E-ROLE` on `snapshot`, `ratio`, `nonAdditive`, and companion-qualified measures) before queries return plausible wrong numbers. However, analysts legitimately perform hindsight, oracle, and counterfactual studies (*"if I had known tomorrow's price, what would I have done differently?"*) or diagnostic measure checks where specific overrides are intentional:

1. **Column-scoped look-ahead (`§8.2`, `§8.3`):** Look-ahead queries already compile and execute freely when `law.causal()` is not asserted, and `expect(law.causal(), { assume: true })` provides a whole-frame override. Neither lets an analyst build a unified backtest/counterfactual frame containing both causal decision features (`ma5`, `signal`) and intentional hindsight/target columns (`nextPrice`, `bestFuture`, `regret`) while still proving that causal features, filters, group keys, and row-filtering joins never accidentally depend on future data.
2. **Measure role retraction (`§8`, `§8.1`):** `withRoles()` already supports retracting boolean roles (`appendOnly: false`, `uniqueOrder: false`) and dimension roles (`{ enabled: false }`), but `Measure` has no retraction variant. Overriding a catalog or overlay measure guard (`snapshot`, `ratio`, `nonAdditive`, or companion-qualified `additive`) for a one-off diagnostic query required either falsely declaring `{ kind: "additive" }` or rewriting the expression.

## Decisions

### 1. `allowLookahead` on `checkCausal()` and `law.causal()` with forward taint propagation

- Add optional `readonly allowLookahead?: readonly Col[]` to `CausalCheckOptions<Col extends string = string>` (and narrow `asOf?: Col` on `Frame<S>.checkCausal`), `law.causal()`, and the `causal` variant of `Law` (`readonly allowLookahead?: readonly Ident[]`).
- **Canonical IR (L15, §3.1 rule 4):** `allowLookahead` is omitted from `Law` when empty, and stored sorted ascending without duplicates when non-empty. `loadPlan()` rejects empty, unsorted, or duplicate `allowLookahead` arrays. `Frame.expect()` and `Frame.checkCausal()` verify every named column exists on the frame (`E-NAME`) with no duplicates (`E-DUPCOL`).
- **Forward taint propagation (`src/causal.ts`):**
  - Look-ahead expressions in `project` (`assign`/`select`) and `aggregate` measures (`shift(-k)`, descending or non-time ordered windows/shifts/ranks, whole-partition `over()`, and sequence-granularity time-range `roll({ window })`) taint their output column instead of failing immediately.
  - Left-row-preserving joins (`asofJoin({ how: "left" })` and `join({ how: "left" })` where right-side keys are unique / validated) taint their added right columns for Check 1 (forward `asofJoin`), Check 2 (unbounded right `knownAt`/`assumedLag`), Check 4 (right left-labelled bucket key), and Check 5 (whole-sample right aggregate), leaving left-side columns clean. Row-filtering or duplicating joins (`inner`, `full`, `semi`, `anti`, non-unique `left` joins) remain whole-frame violations.
  - Taint propagates through downstream expressions (`project`, `rename`, `aggregate` measures including `.where()`, `join`/`asofJoin` outputs, `union`). Dropping an intermediate tainted column that never fed a non-exempt output or row-selecting operator leaves no violation.
  - Row-selecting and partitioning operators cannot be exempted by column-level `allowLookahead`: `filter`, `groupBy` keys, `resample` buckets, `latestBy`, `distinct`, `limit`/`limitBy` after sorting by a tainted column, and non-left-preserving join keys/predicates emit violations immediately (requiring whole-frame `expect(law.causal(), { assume: true })` or omitting `law.causal()`).
  - Opaque nodes (`fn.*`, `aggFn.*`, `sql`, `view`, `rawQuery`) remain reported in `opaque[]` regardless of `allowLookahead`.
  - At the root, any tainted output column not in `allowLookahead` produces a `CausalFinding`; exempted columns produce no violation and are recorded in `certificate.assumptions` as `allowLookahead: [...]`.
- **Ledger auditing (`§8.3`):** When `expect(law.causal({ allowLookahead }))` passes with non-empty `allowLookahead`, the law verdict is `proved` (for all non-exempt columns and row inclusion) and `ledger().entries` records an explicit `assumed` entry (`source: "law"`) naming the exempted columns so hindsight overrides are always visible in `frame.ledger()` and `meta.ledger`.

### 2. Measure role retraction (`{ kind: "none" }`)

- Add `{ readonly kind: "none" }` to `Measure` in `spec/contracts.ts` and `src/load.ts`.
- In `src/roles.ts` `declare()`, `{ kind: "none" }` removes any existing measure role on that column without recording a role drop (mirroring `{ enabled: false }` on `Dimension`), so active `roles().roles.measures` never contains `kind: "none"`.
- In `src/catalog.ts`, `inferred` roles continue to reject any measure whose `kind !== "additive"`, including `"none"`.
- In `src/evidence.ts`, an `annotate` node carrying `{ kind: "none" }` records an `assumed` ledger entry (`source: "role"`) noting that the measure role was explicitly cleared.

## Consequences

- Analysts can compute causal features and hindsight/oracle/counterfactual columns in the same frame, proving non-leakage into decision columns while auditing every exempted column in `assumptions` and `ledger()`.
- Existing `checkCausal()` and `law.causal()` behavior without `allowLookahead` is unchanged (identical findings, paths, verbs, and reasons).
- Existing `E-ROLE` error messages and active `Measure` kinds (`additive`, `ratio`, `snapshot`, `nonAdditive`) remain unchanged.
