# 0089: As-of joins (J2: `asofJoin`, S20, S10, S8)

2026-12-01 · accepted with issue #233 (J2)

**Context.** `Frame.asofJoin(right, { on, time, how, direction, allowExact, tolerance, tieBreak, validateMatch, suffix })` builds its plan and schema, and three owner-reviewed cases in `fixtures/market.ts` wait on `asofJoin()`. Spec §7 (S20) requires:
- exactly one time inequality (`direction`: `"backward"` or `"forward"`, `allowExact`: `true` or `false`);
- equality keys compared as `eq` compares them (S6, S27, `joinKeys`);
- right-side de-duplication per `(on..., rightTime)` via `argMax`/`argMin` over `tuple(...)` by `tieBreak` (with deterministic fallback tie-break and `A-NONUNIQUE-ORDER` when uniqueness is not established, S10; skipped when `tieBreak: "unique"`);
- `tolerance` applied after the match and pushed into the right scan when the left side has static time bounds;
- `validateMatch` classifying each row as `Enum8('valid' = 1, 'invalid' = 2, 'unmatched' = 3)` after selecting the winning right row and checking `tolerance`;
- identical results across both `join_use_nulls` settings and every `join_algorithm` (`JOIN_SETTINGS`, issue #233).

**Empirical findings (ClickHouse `26.8.51.4` and `26.11.6.4`).**
- Native ClickHouse `ASOF JOIN` fails with `Code: 48 NOT_IMPLEMENTED` under `join_algorithm = 'partial_merge'`, `'grace_hash'`, and `'full_sorting_merge'`, and fails without equi-join keys (`on: []`) under `hash` (`ASOF join with hash algorithm needs at least one equi-join column`).
- A `UNION ALL` + window `argMaxIf` / `argMinIf` lowering over `Array(Tuple(...))` payloads runs identically across ClickHouse `26.8` and `26.11` under all six `join_algorithm` values, both `join_use_nulls` values, `aggregate_functions_null_for_empty = 1`, `enable_nullable_tuple_type = 1`, `min_count_to_compile_expression = 0`, and empty `on: []`. Packing each side's payload as a 1-element `Array(Tuple(...))` (`[tuple(...)]` on its own branch, `[]` on the opposite branch) avoids dummy-value synthesis for non-zero-numbered `Enum8`/`Enum16`, `Decimal`, `LowCardinality`, `Nullable`, `Array`, `Map`, and `Opaque` columns, and keeps `argMaxIf`/`argMinIf` non-Nullable even when `aggregate_functions_null_for_empty = 1`.

**Decision.**
1. **Right-side S10 de-duplication.** Filter out right rows where `rTime` or any mapped equality key `K_i^R` is `NULL` (including `NaN` or void values from `joinKeys`, which can never match any left row under S6/S27). When `tieBreak` is a `SortKey[]` list, group the right side by `(K_0^R, ..., r_ts_ns)` and select the winning row whole via `argMax(tuple(...), tuple(...))` (or `argMin` when `tieBreak[0].dir === "desc"`), appending all right columns in schema order as deterministic fallback tie-break when `(on, rTime, tieBreak)` lacks uniqueness evidence (`A-NONUNIQUE-ORDER`, S10). When `tieBreak === "unique"`, skip `GROUP BY` (ledger already records `tieBreak: "unique"`).
2. **Exact nanosecond timeline (`Int128`).** Both time columns are converted to exact `Int128` nanoseconds since the Unix epoch (`Date`/`Date32` via `toInt128(toInt32(toDate32(x))) * 86400000000000`, `DateTime` via `toInt128(toInt64(x)) * 1000000000`, `DateTime64(p)` via `toInt128(reinterpretAsInt64(x)) * 10^(9 - p)`), supporting mixed precisions, mixed timezones, `Date` beside `Date32`, pre-1970 timestamps, and overflow-free `tolerance` subtraction.
3. **`UNION ALL` + window matching.** Combine left (`_chdf_s = 1`, `_chdf_ok = toUInt8(isNotNull(l_t) AND isNotNull(K_i^L) ...)`, `[tuple(left_cols)]`, `[]`) and right (`_chdf_s = 0`, `0`, `[]`, `[tuple(r_ts_ns, [r_valid], right_cols...)]`) with `UNION ALL`, wrapping `hasFloat` tuple elements with `materialize(...)` (#181) and `uint8Bool` elements with `toBool(...)` (#78). Compute:
   - `direction === "backward"`: `argMaxIf(_chdf_rv, _chdf_t, _chdf_s = 0) OVER (PARTITION BY K... ORDER BY _chdf_t ASC, _chdf_s <ASC if allowExact else DESC> ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`
   - `direction === "forward"`: `argMinIf(_chdf_rv, _chdf_t, _chdf_s = 0) OVER (PARTITION BY K... ORDER BY _chdf_t DESC, _chdf_s <ASC if allowExact else DESC> ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`
4. **`tolerance` (inclusive) and scan pushdown.** Post-match eligibility requires `_chdf_ok = 1 AND notEmpty(_chdf_mr)` and, when `tolerance !== null`, `(_chdf_t - tupleElement(_chdf_mr[1], 1)) <= tol_ns` (`backward`) or `(tupleElement(_chdf_mr[1], 1) - _chdf_t) <= tol_ns` (`forward`). When rewrites are enabled and `left` carries static/literal time bounds on `lTime`, widened bounds (`[lo - tol, hi]` for `backward`, `[lo, hi + tol]` for `forward`, clamped to the right column's representable range) are pushed into the right stage's `WHERE` clause as parameterized predicates on `rTime`.
5. **`validateMatch` and `how`.** `valid` is evaluated on the winning right row and carried in `_chdf_rv`. After filtering to `_chdf_s = 1`:
   - `how === "left"` preserves every left row, projecting `if(matched, toNullable(r_col), NULL)` (or `r_col` if already Nullable) for each right column, and refusing non-nullable `Array`/`Map`/`Opaque` right columns by name (consistent with `join()`, #194).
   - `how === "inner"` filters `WHERE _chdf_s = 1 AND matched` and projects `tupleElement(_chdf_mr[1], i)` directly, preserving non-Nullable right column types.
   - `validateMatch` projects `if(matched, if(r_valid = 1, {valid:Enum8}, {invalid:Enum8}), {unmatched:Enum8})` (parameterized per L8).

**Consequences.**
- `asofJoin()` compiles and passes all 3 owner-reviewed S20 fixtures in `fixtures/market.ts`, checking `S20` in `LAWS.md`.
- `Frame.asofJoin` leaves `NOT_COMPILED` in `test/reference.test.ts` and `NOT_LOWERED` in `test/roles.test.ts`.
- `dogfood/queries.ts` adds a native question using `asofJoin()`.
