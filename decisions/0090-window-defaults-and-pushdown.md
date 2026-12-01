# 0090 — Window Default `by`, `E-ROLE` Under Windows, and Pass 2 Widened Scan Pushdown (T3, #231)

- **Status:** Accepted
- **Date:** 2026-12-01
- **Package:** T3 (#231)
- **Spec:** §5.3, §8.1, §8.5, §10, S17, S18, S21, L3

## Context

Issue #231 (`T3` parent closeout) leaves three items after T3a–T3e (#253–#256, #259) landed:
1. **Default `by` on windows (§8.5):** `entityKeys` is "the default `by`" for ordered time-series verbs (`shift`, `diff`, `pctChange`, decision 0086). Issue #231 asks to settle by decision record whether `over()` with no `by` also partitions by `entityKeys` or only ordered windows (`cum`, `roll`) do.
2. **`E-ROLE` under windows (decision 0047):** `admit()` in `src/roles.ts` previously inspected only top-level `agg` nodes of an `aggregate` plan node, allowing snapshot `sum` or ratio `sum`/`mean`/`ewm`/`wavg` inside a window (`over`, `cum`, `roll`) or composite measure expression to compile unchecked.
3. **Pass 2 widened scan predicate pushdown below windows (§10, S18, L3):** previously Pass 2 pushed filters only into joins and as-of joins, never across a windowed projection.

## Decision

1. **Default `by` on ordered windows (`cum`, `roll`), unpartitioned `over()`:**
   - When `by` is omitted on an ordered window — `cum()`, `roll({ rows })`, or `roll({ window })` — the projection writes the frame's `entityKeys` into `scope.by`, matching `shift()`, `diff()`, and `pctChange()` (decision 0086). Passing `by: []` explicitly opts out to an unpartitioned window (`OVER (...)`).
   - `over()` with no `by` stays unpartitioned (`by: []`, `OVER ()`), preserving whole-frame share-of-total idioms (`r.x.div(r.x.sum().over())`) and existing rank semantics (`rank({ orderBy: "px" }).over()`) even on tables that carry `entityKeys`.

2. **`E-ROLE` on every reduction leaf, including windows and composites:**
   - `admit()` in `src/roles.ts` checks every `agg` leaf inside every measure expression of `aggregate` (not only top-level `agg` nodes) and every `agg` leaf inside every `window` expression of `project` (`select`, `assign`).
   - Summing a `snapshot` measure is admitted only at one instant (decision 0057): in `aggregate` when `eventTime` is a group key (and not a bucket), and in `project` only under `over({ by })` when `eventTime` is a column in `scope.by`. Summing a `snapshot` under `cum()`, `roll()`, or `over()` without `eventTime` in `by` is refused with `E-ROLE`.
   - Aggregating a `ratio` measure with `sum`, `mean`, `ewm`, or `wavg` weighted by anything other than its denominator is refused with `E-ROLE` under every window scope as in `aggregate`.

3. **Pass 2 widened scan predicate pushdown below windows:**
   - When a `filter` sits directly above a windowed `project` whose expressions are non-failable (`!failable(e)`), Pass 2 (`src/rewrite.ts`) synthesizes a pushed `filter` directly below `project` while keeping the exact original `filter` above `project` (preserving S18 and L3):
     - **Common partition-key predicates:** any pure, non-failable conjunct without optional parameters, relative times, or opaque nodes whose referenced columns are unchanged pass-through columns present in the non-float `by` intersection of every `window`/`shift` in `project` is pushed below `project`.
     - **Upper time bounds on backward windows:** when every `window`/`shift` in `project` is backward-causal on one common pass-through time column `ts` (`roll({ window, on: ts })`, or `cum`/`roll({ rows })`/`shift(n >= 0)` whose leading order key is `ts ASC NULLS LAST`), literal upper bounds `ts <= T_hi`, `ts < T_hi`, or `ts = T_hi` are pushed below `project` as `ts <= T_hi` / `ts < T_hi`. Requiring `NULLS LAST` ensures NULL timestamps never precede non-NULL rows in row-ordered scopes (S2).
     - **Widened lower time bounds on bounded time windows:** when every `window`/`shift` in `project` is `roll({ window: W_i, on: ts })`, let `maxW = max(W_i)`. For any literal lower bound `ts >= T_lo`, `ts > T_lo`, or `ts = T_lo`, Pass 2 computes `floorDiv(T_lo - maxW, tickNs)` clamped to ClickHouse's valid calendar domain (`Date`, `Date32`, `DateTime`, `DateTime64(p)`) and pushes `ts >= widened` below `project` whenever the widened bound lies within the valid domain.
   - If the node below `project` is a `join` or `asofJoin`, the pushed scan filter cascades through join predicate pushdown in the same Pass 2 traversal.

## Consequences

- `cum()` and `roll()` now honour §8.5 `entityKeys` consistently with `shift()`/`diff()`/`pctChange()`, while `over()` keeps its whole-frame default.
- `E-ROLE` is enforced uniformly across grouped aggregations, composite reductions, and all three window scopes (`over`, `cum`, `roll`), both through the builders and on loaded plans.
- Filters above windowed projections prune partitions and time ranges before ClickHouse evaluates windows without altering post-window semantics (verified by L3 differential testing against `rewrites: false` on embedded, `26.8`, and `26.11`).
