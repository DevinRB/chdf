# 0093: `limitBy` (V1) and `how: "full"` outer joins (J4)

2026-12-01 · accepted · packages V1 (#243) and J4 (#244) · implements decision 0065 (O-26)

## Context

Decision 0065 (O-26) accepted two M2 additions that require new IR/contract surface:
1. **V1 (`#243`):** top-N per group as a frame verb `limitBy(n, { by, offset? })`, lowered to ClickHouse `LIMIT n [OFFSET m] BY ...`.
2. **J4 (`#244`):** full outer joins as `how: "full"` on `join()`, with S8 sentinels on both sides.

## Decisions

### 1. `limitBy(n, { by, offset? })` (V1, `#243`)

- **IR & contracts:** `PlanNode` adds `{ kind: "limitBy", source, n, offset, by }` where `by` is a non-empty list of column names (`readonly Ident[]`). `Frame<S>` adds `limitBy(n, { by, offset? }): Frame<S>`, preserving the frame's schema and frozen `c` namespace (§5.1). Canonical source (`spec/source.ebnf`) spells it `.limitBy(n, by: ['a', 'b'])` (plus `, offset: m` when `offset > 0`).
- **Lowering & S5:** Lowers to `ORDER BY ... LIMIT n [OFFSET m] BY <keys>` after any stage `ORDER BY` and before any stage `LIMIT`. Float `by` keys are normalized with the S5 `identity()` expression so `-0.0` and `0.0`, and all `NaN`s, group together (verified on ClickHouse 26.8 and 26.11, where raw `LIMIT n BY float_col` separates `+0.0` and `-0.0`). `NULL` keys natively form one group on both servers. A subsequent verb that cannot share the stage closes it via `#closeKeepingOrder` (decision 0091) so the frame's order is preserved.
- **Order, uniqueness & advisories (§8.1, §8.4, S1):**
  - Roles follow `limit`: clocks and measures are kept except `appendOnly` and `lateness`, which are dropped because newly arriving rows can displace kept rows.
  - `limitBy` keeps the input frame's order (`totalOrder` and `orderCols`). When `n <= 1`, each group of `by` emits at most one row, so `limitBy` proves uniqueness on `by` (`verdict: "proved"`).
  - `limitBy` needs a total order within each `by` group (an upstream `sortBy` whose columns together with `by` cover a unique key set under §8.4). Otherwise `advise()` emits `A-NONUNIQUE-ORDER`, just as `limit` on a frame without a total order does.

### 2. Full outer joins `how: "full"` (J4, `#244`)

- **Contracts & key merging (S9):** `JoinHow` and `PlanNode` (`kind: "join"`) add `"full"`. In `Joined<L, R, On, "full", RS>`:
  - Non-key left columns and non-key right columns (suffixed on collision) all become nullable (`ColType<..., true>`), because unmatched rows on either side fill the opposite side with `NULL`.
  - Merged key columns take the left side's value when a left row is present and the right side's otherwise. Their nullability is `Or<L[K]["nullable"], R[RK]["nullable"]>` and their type is the exact lossless common type (`fullKeyType`): identical types stay unchanged, integers widen via `intCast`, floats widen to `Float64`, `Date`+`Date32` widens to `Date32`, times widen to `DateTime64(maxPrecision, tz)`, decimals of ≤38 digits widen to a decimal covering both scales and integer digits, `Enum`+`String` widens to `String`, `Decimal`+`Int` widens to a covering decimal, and ≤32-bit integers beside floats widen to `Float64`. Pairs with no lossless common ClickHouse column (such as 64-bit integer beside float) refuse at compile time with guidance to cast one side before the join.
- **Lowering across all `JOIN_SETTINGS` (S6, S8, L13):** Lowers as a CTE-bound (`WITH _chdf_flN AS (...), _chdf_frN AS (...)`, emitting each input once so nested full joins stay L13-linear) two-branch `UNION ALL` using only `ALL LEFT JOIN` with S8 `_chdf_seen` sentinels — avoiding `FULL JOIN` completely so it executes identically under every `join_algorithm` (`hash`, `parallel_hash`, `partial_merge`, `full_sorting_merge`, `grace_hash`, `auto`) and both values of `join_use_nulls`:
  - Branch 1: `left ALL LEFT JOIN right_filtered` (left-only `where` as an extra join key beside `_chdf_seen`, right-only `where` filtering the right match input), projecting merged keys from left, nullable left columns, and `if(_chdf_seen = 1, toNullable(rcol), NULL)` right columns.
  - Branch 2: `right ALL LEFT JOIN DISTINCT(left_filtered_keys) WHERE NOT ifNull(l._chdf_seen = 1, 0)` (right-only `where` as an extra join key beside `_chdf_seen`, left-only `where` filtering the left key set), projecting merged keys from right, `CAST(NULL AS Nullable(...))` for left non-key columns, and nullable right columns.
  - Float outputs are wrapped in `materialize(...)` across the `UNION ALL` (#181) and `uint8Bool` columns in `toBool(...)` (#78).
  - Pass 2 (`pushIntoJoin`) never pushes predicates below a `full` join.
  - As with `left` joins (#194), carrying non-nullable-incapable `Array`/`Map`/`Tuple` columns on either non-key side refuses by name until #194 is resolved.
- **Roles, uniqueness & advisories (§8.1, §8.4, S7):**
  - Order is dropped. `appendOnly`, `lateness`, `tieBreakSeq`, and `uniqueOrder` are dropped.
  - Left-side clocks (`entityKeys`, `eventTime`, `validInterval`, `knownAt`, `assumedLag`) are kept only when every column they name is a join key and both sides agree on the role; otherwise dropped. `join({ knownAt: "later" })` remains restricted to `inner` and `left` joins (`E-ROLE`).
  - Measures and dimensions on non-key columns of each side are kept (dropping `additive` on any side whose rows can repeat), and on join keys only when both sides agree.
  - Uniqueness evidence survives only for subsets of `on` that both sides prove/check/assume unique on `on` (at the weakest strength) when either `nullsEqual` is true or at least one side is non-nullable on those keys.
  - `A-FANOUT` fires on `full` joins under the same right-side uniqueness rule as `inner` and `left` joins.

## Consequences

- `spec/contracts.ts`, `spec/spec.md`, `spec/source.ebnf`, and `spec/data/*.json` are updated to include `limitBy` and `how: "full"`.
- Both features are verified by the reference interpreter, generator, L12 role property test, ClickHouse 26.8 & 26.11 under all `JOIN_SETTINGS` / expression-compilation profiles, and new dogfood questions (`newest-pull-per-issue`, `issue-pull-coverage`).
