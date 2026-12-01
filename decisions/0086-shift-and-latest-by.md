# 0086: shift, diff, pctChange, and latestBy (T4)

2026-12-01 · accepted · issue #232 (T4)

**Context.**

- `shift(n, { by, orderBy })` (and `diff`, `pctChange`, which expand into `shift` and arithmetic), and `latestBy({ key, orderBy })` were built as plan nodes and refused by name when compiled (`Compiling shift()`, `Compiling latestBy()`).
- Spec §5.2, §5.3, §8.4, §8.5, S1, and S10 specify their semantics, ordering, uniqueness evidence, and fallback tie-break.
- `fixtures/market.ts` includes an owner-reviewed S10 fixture (`trades and quotes / the latest quote of each symbol`, decision 0044) pinned to take the greater value in every column on ties when `(key, orderBy)` is not declared unique.

**Decision.**

1. **`shift(n, { by, orderBy })`, `diff`, and `pctChange` lowering (S1, S2, S5, §8.5).**
   - Default `orderBy` (`eventTime`, plus `tieBreakSeq` if present, ascending with NULLs last) and default `by` (`entityKeys`, only when `by` is omitted rather than passed as `[]`) are written into the plan node at the projection verb (`select` / `assign`, §8.5). Plans loaded as data without `orderBy` fail `E-ORDER`, as for `first`/`last`/`cum`/`roll`/`rowNumber`.
   - `shift` stands in a projection stage (like `window`, S18); inside `filter`, `sort`, `aggregate`, `join`, `latestBy`, or nested inside another `window`, `shift`, or `agg`, it refuses by name until staged.
   - Non-scalar arguments (`Array`, `Map`, `opaque`) cannot become `Nullable` in ClickHouse past a partition edge and refuse by name (`E-CAPABILITY`), matching `leftJoin` (#194), `when` without `otherwise`, and `resample(stalenessCap)`.
   - `shift(n)` lowers to `lagInFrame(argNull, n, NULL) OVER (PARTITION BY ... ORDER BY ... ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)` for `n >= 0` and `leadInFrame(argNull, -n, NULL) OVER (...)` for `n < 0`, where `argNull` wraps non-nullable values in `toNullable(...)`, `PARTITION BY` uses S5 `identity` keys, and `ORDER BY` uses S2 explicit `ASC/DESC NULLS FIRST/LAST` (supporting mixed directions natively).
   - `diff` and `pctChange` compile directly via their `shift` + arithmetic AST expansions.

2. **`latestBy({ key, orderBy })` lowering (S10, S2, S5, §8.4).**
   - Lowers to a single grouped aggregation wrapped in a tuple projection so `argMax`/`argMin` evaluates once per group regardless of column count (L13):
     `SELECT tupleElement(_chdf_p.`_chdf_lb`, 1) AS `c1`, ... FROM (SELECT argMax|argMin(tuple(c1, c2, ...), tuple(order...)) AS `_chdf_lb` FROM ... GROUP BY identity(key)...) AS _chdf_p`.
   - Every column comes from the single winning row, NULLs and `-0` preserved (`tuple(...)` never skips NULL columns).
   - Ordering uses `argMax` when `orderBy[0].dir === "asc"` and `argMin` when `orderBy[0].dir === "desc"`, comparing keys with S2 NULL/NaN placement and `against()` for mixed directions (refusing non-turnable types against the first direction, as `first`/`last`/`ewm` do, #210).
   - Uniqueness evidence (`picksUnique` in `src/evidence.ts`) checks whether `(key, orderBy)` covers a proved, checked, or assumed unique key set of the input (§8.4). If it relies on a role assumption, `ledger()` records it; if no evidence exists, `advise()` emits `A-NONUNIQUE-ORDER` and the compiler appends all input columns in schema order to the order tuple (`(isNotNull, NOT isNaN, col)` under `argMax`, `(isNull, isNaN, col)` under `argMin`) so ties pick deterministically (non-NULL finite > NaN > NULL, greater under `argMax` matching decision 0044's reviewed fixture).
   - Pass 2 (`src/rewrite.ts`) treats `latestBy` as opaque to live-column pruning so fallback tie-breaks and `key`/`orderBy` columns are preserved.

**Verification.**

- Verified empirically on ClickHouse `26.8.51.4` and `26.11.6.4` across default and `min_count_to_compile_expression=0` profiles, plus multi-profile fixture agreement on `trades and quotes / the latest quote of each symbol` (`S10`).
- Held by differential property testing against `test/reference.ts` (`S1, S10 [property]`), pinned engine fixtures (`S1, S10 [fixture]`), and dogfood `ci-latest` + `ci-trend`.
