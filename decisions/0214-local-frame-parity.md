# Decision 0214: Close `LocalFrame` vs `Frame` Parity Gaps (Join `expect`/`validate`, Roles, Proofs, `bind`/`param`, `values`, `advise`, `checkCausal`, S1 `E-ORDER`)

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #620, Decisions 0183, 0188, 0189, 0194, 0200, 0201
- **Authority:** `spec/contracts.ts` (`LocalFrame`, `LocalFilterJoinOptions`, `LocalFullJoinOptions`, `LocalLeftJoinOptions`, `LocalJoinOptions`, `LocalValuesOptions`), `spec/spec.md` (S1, S7, S25, S26, §4.4, §5.7, §8.1–§8.4, §13), `LAWS.md` (L1, L2, L7, L10, L12)

## Context

Issue #620 identified a set of parity gaps between `LocalFrame` (`src/local.ts`) and `Frame` (`src/frame.ts`):

1. `LocalFrame.join()` / `leftJoin()` / `fullJoin()` / `semiJoin()` / `antiJoin()` rejected `expect` and `validate` (and `knownAt: "later"` / `recordedAt: "later"` on inner/left joins).
2. `LocalFrame` lacked `withRoles()`, `roles()`, `values()`, `bind()`/`param()` (including `param.optional()`), `advise()`, and `checkCausal()` (as well as `law.causal()` in `expect()`).
3. `LocalFrame`'s ad-hoc `LocalProof` did not record uniqueness on `dedup()` / `limitBy(1)`, unconditionally wiped `unique` across non-filtering joins (and did not distinguish `proved`/`checked`/`assumed` strength), dropped `domainProofs` on `assign()` pass-through aliases, and only checked for empty `orderBy` rather than full S1 total-order `E-ORDER` coverage.
4. `Table` values collected from a `Frame` or `LocalFrame` dropped semantic roles and uniqueness/domain proofs upon `toLocal(table)`, forcing callers (and packs) to re-declare roles after materialization.

## Decision

Unify `LocalFrame`'s semantic tracking with `Frame` by backing `LocalFrameImpl` with a shadow `PlanNode` tree, `Facts` (`src/roles.ts`), `Proof` (`src/evidence.ts`), and `#bindings`, while keeping `LocalFrame` pure, synchronous, and zero-dependency (L10):

1. **Join cardinality, validation, and clocks (`spec/contracts.ts`, `src/local.ts`, `src/evidence.ts`):**
   - Add `expect?: JoinCardinality` and `validate?: boolean` to `LocalFilterJoinOptions` (inherited by `LocalFullJoinOptions`, `LocalLeftJoinOptions`, and `LocalJoinOptions`) and `knownAt?: "later"` / `recordedAt?: "later"` to `LocalLeftJoinOptions` / `LocalJoinOptions`, matching `Frame`'s option hierarchy.
   - Enforce `validate: true` at local execution time on the side(s) named by `expect` (right for `"m:1"`/`"m:m"`, left for `"1:m"`, both for `"1:1"`, per decision 0194), honoring `nullsEqual` (ignoring NULL keys when `nullsEqual: false`), skipping redundant scans when statically `proved`, and throwing `E-LAW` with decision 0200's message, sample duplicate key, and suggestion.
   - Preserve and derive `unique` key sets across `dedup()` / `limitBy(1)` and joins via `src/evidence.ts` (including right-side uniqueness preservation on `inner` joins when the left side is unique on join keys, and key uniqueness on `1:1` inner/left/full joins when duplicate NULLs cannot arise).
2. **Missing `LocalFrame` methods (`spec/contracts.ts`, `src/local.ts`, `src/info.ts`):**
   - **`withRoles(roles)` & `roles()`:** Validate via `readRoles()`/`named()`/`incoherent()`, narrow `TStr<Hint>` statically (`WithRoleHints<S, R>`) and at runtime, propagate roles through every verb via `src/roles.ts`'s `step()`, surface roles/domains in `info()`, and drive role defaults (`eventTime`, `tieBreakSeq`, `entityKeys`) in `last()`, `resample()`, `asofJoin()`, `shift()`/`lag()`/`lead()`/`diff()`/`pctChange()`, `cum()`, `roll()`, `first()`, `last()`, `ewm()`, ranking windows, and `windowFunnel()`.
   - **`values(column, options?)`:** Pure synchronous discovery matching `Frame.values()` (`LocalValuesOptions`: `search`, `match`, `ignoreCase`, `dropNull`, `counts`, `order`, `limit`, `window`, `now`), returning a frozen `ValueList` formatted by `formatValueList`.
   - **`bind(values)` & `param()` / `param.optional()`:** Full S25/S26 parameter inference, consistency, domain validation, unknown-parameter `E-PARAM`, missing-required `E-UNBOUND`, and optional-predicate omission across `filter`, `qualify`, `select`, `assign`, `sortBy`, `groupBy`, `agg`, `resample`, `join`/`asofJoin`, `distinctValues`/`valueCounts`/`values`, and subqueries.
   - **`advise()` & `checkCausal(options?)`:** Pure synchronous `AdvisoryList` covering all local-applicable advisories (`A-FANOUT`, `A-NONUNIQUE-ORDER`, `A-ROLE-DERIVED`, `A-MODEL-ASSUMPTION`, `A-NONCAUSAL`, `A-ASSUMED-LAG`, `A-SCHEME-MISMATCH`, `A-DECIMAL-SCALE`, `A-INT-WRAP`, `A-VALUE-OUTSIDE`) and `CausalCertificate` via `checkCausalPlan()` (also enabling `expect(law.causal())` on `LocalFrame`).
3. **S1 `E-ORDER`, `assign()` domain proofs, and `Table` semantic hand-off (`src/local.ts`, `src/semantics.ts`, `src/connect.ts`, `src/packs/_cols.ts`):**
   - Enforce S1 total-order `E-ORDER` via `prove()` consistently with `Frame` on order-sensitive operations (`rowNumber`, `ntile`, `nthValue`, `first`, `last`, `ewm`, `shift`/`lag`/`lead`/`diff`/`pctChange`, `cum`, row-based `roll`), while allowing partial order on `rank`/`denseRank`/`percentRank`/`cumeDist` (decisions 0073, 0150, 0203).
   - Preserve `domainProofs` on `assign()` pass-through aliases and untouched columns via `src/evidence.ts`.
   - Register internal `TableSemantics` (`WeakMap<Table, { facts, proof }>`) when `Frame.collect()` / `LocalFrame.collect()` materializes a `Table`, so `toLocal(table)` inherits the source frame's roles, uniqueness sets, and domain proofs without altering `Table`'s public shape.
   - Update `src/packs/_cols.ts`'s `serverOnly` guard from checking missing `.roles()` to checking missing `.sql()`, since `LocalFrame` now implements `.roles()`.

## Consequences

- `LocalFrame` achieves full semantic parity with `Frame` for joins, roles, proofs, parameters, value discovery, advisories, causality checking, and S1 total-order enforcement while remaining 100% pure and synchronous (L10).
- `LocalFrame` gains 6 contract members (`bind`, `withRoles`, `roles`, `advise`, `checkCausal`, `values`), updating `dogfood/golden/surface.txt` from 632 to 638 built members.
- No new error or advisory codes are added (count remains 48) and no ceiling in `BUDGETS.md` is raised.
