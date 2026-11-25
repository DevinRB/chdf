# 0006: Lowerings established on the engine

2026-11-25 · accepted

**Context.** Several rules of spec §7 promise a result whatever the server's settings say. Which SQL keeps each promise is a fact about ClickHouse, found by running it. These were run on ClickHouse 26.11 (embedded) and are pinned by `test/engine.test.ts`.

**Decision.**

| Rule | Lowering | What was observed |
| :-- | :-- | :-- |
| §10, O-3 alias hygiene | Every stage has an alias `_chdf_N`, and every input column is written `_chdf_N.col` | Unqualified, a computed column that reuses an input's name is error 184 or a silently wrong answer, depending on `prefer_column_name_to_alias` and `enable_analyzer`. Qualified, all four combinations agree |
| S4 `sum` over no rows is 0 | `ifNull(sum(x), 0)` | Holds under both values of `aggregate_functions_null_for_empty` |
| S4 other kernels over no rows are NULL | `avgOrNull`, `minOrNull`, `maxOrNull`, `quantileExactInclusiveOrNull` | As above |
| S11 exact by default | `uniqExact`, `quantileExactInclusive` | |
| S3 conditional count | `count().where(c)` is `countIf(c)`; any other `.where(c)` is the kernel over `if(c, x, NULL)` | NULL is skipped, so the condition needs no combinator |
| S14 true division | `toFloat64(a) / toFloat64(b)` | `Float64` under both values of `sql_compatible_division_for_integers` |
| S15 instants | Bound as epoch seconds with a fraction, typed `DateTime64(p, 'UTC')` | The server rejects ISO text with `T` and `Z` in a parameter |
| S26 unset parameter | An unset substitution is error 456 | So an omitted optional parameter must be removed, or carry a presence flag |

**Consequences.** These are claims about one server version. Issue B3 re-runs them on the baseline LTS and the newest release, and issue A9 turns the reduction rows into `reductions.json`, one established cell at a time. O-3 keeps its "confirm on every analyzer in the matrix" until then.
