## Servers

|  | Version | One run of the subplan: rows read | `enable_materialized_cte` | `enable_scalar_subquery_optimization` | `enable_analyzer` |
| :-- | :-- | --: | :-- | :-- | :-- |
| baseline | 26.8.47.5 | 8 000 000 | default 0, Experimental | default 1, Production | default 1, Production |
| newest | 26.11.2.4 | 8 000 000 | default 0, Experimental | default 1, Production | default 1, Obsolete, obsolete |
| embedded | 26.11.1.1 | 8 000 000 | — | — | — |

## How many times the subplan ran: baseline (26.8.47.5)

| Form / settings | once (1) | self-join (2) | three-way join (3) | union all (2) | source and IN (2) | scalar, same text twice (2) | scalar, two different (2) |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| inlined / defaults | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| inlined / enable_analyzer=0 | 1× | 2× | 3× | 2× | 3× | 1× | 2× |
| inlined / enable_analyzer=1 | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE / defaults | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE / enable_analyzer=0 | 1× | 2× | 3× | 2× | 3× | 1× | 2× |
| CTE / enable_analyzer=1 | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, MATERIALIZED / defaults | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, MATERIALIZED / enable_analyzer=0 | 1× | 2× | 3× | 2× | 3× | 1× | 2× |
| CTE, MATERIALIZED / enable_analyzer=1 | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, MATERIALIZED / enable_materialized_cte=1 | 1× | 1× | 1× | 1× | 1× | 1× | 2× |
| CTE, MATERIALIZED / enable_analyzer=0, enable_materialized_cte=1 | 1× | 2× | 3× | 2× | 3× | 1× | 2× |
| CTE, MATERIALIZED / enable_analyzer=1, enable_materialized_cte=1 | 1× | 1× | 1× | 1× | 1× | 1× | 2× |
| inlined / enable_scalar_subquery_optimization=0 | — | — | — | — | — | 1× | 2× |
| CTE / enable_scalar_subquery_optimization=0 | — | — | — | — | — | 1× | 2× |

Runs whose result differs from the first run of the same use: 0 of 88

## How many times the subplan ran: newest (26.11.2.4)

| Form / settings | once (1) | self-join (2) | three-way join (3) | union all (2) | source and IN (2) | scalar, same text twice (2) | scalar, two different (2) |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| inlined / defaults | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| inlined / enable_analyzer=0 | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| inlined / enable_analyzer=1 | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE / defaults | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE / enable_analyzer=0 | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE / enable_analyzer=1 | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, MATERIALIZED / defaults | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, MATERIALIZED / enable_analyzer=0 | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, MATERIALIZED / enable_analyzer=1 | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, MATERIALIZED / enable_materialized_cte=1 | 1× | 1× | 1× | 1× | 1× | 1× | 2× |
| CTE, MATERIALIZED / enable_analyzer=0, enable_materialized_cte=1 | 1× | 1× | 1× | 1× | 1× | 1× | 2× |
| CTE, MATERIALIZED / enable_analyzer=1, enable_materialized_cte=1 | 1× | 1× | 1× | 1× | 1× | 1× | 2× |
| inlined / enable_scalar_subquery_optimization=0 | — | — | — | — | — | 1× | 2× |
| CTE / enable_scalar_subquery_optimization=0 | — | — | — | — | — | 1× | 2× |

Runs whose result differs from the first run of the same use: 0 of 88

## How many times the subplan ran: embedded (26.11.1.1)

| Form / settings | once (1) | self-join (2) | three-way join (3) | union all (2) | source and IN (2) | scalar, same text twice (2) | scalar, two different (2) |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| inlined / defaults | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE / defaults | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, MATERIALIZED / defaults | 1× | 2× | 3× | 2× | 2× | 1× | 2× |
| CTE, MATERIALIZED / enable_materialized_cte=1 | 1× | 1× | 1× | 1× | 1× | 1× | 2× |

Runs whose result differs from the first run of the same use: 0 of 28

## Rows read, defaults and the materialized form


baseline

| Use | Inlined | CTE | CTE, MATERIALIZED, setting off | CTE, MATERIALIZED, `enable_materialized_cte = 1` |
| :-- | --: | --: | --: | --: |
| once | 8 000 000 | 8 000 000 | 8 000 000 | 8 000 000 |
| self-join | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| three-way join | 24 000 000 | 24 000 000 | 24 000 000 | 8 003 000 |
| union all | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| source and IN | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| scalar, same text twice | 8 000 001 | 8 000 001 | 8 000 001 | 8 000 001 |
| scalar, two different | 16 000 001 | 16 000 001 | 16 000 001 | 16 000 001 |

newest

| Use | Inlined | CTE | CTE, MATERIALIZED, setting off | CTE, MATERIALIZED, `enable_materialized_cte = 1` |
| :-- | --: | --: | --: | --: |
| once | 8 000 000 | 8 000 000 | 8 000 000 | 8 000 000 |
| self-join | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| three-way join | 24 000 000 | 24 000 000 | 24 000 000 | 8 003 000 |
| union all | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| source and IN | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| scalar, same text twice | 8 000 001 | 8 000 001 | 8 000 001 | 8 000 001 |
| scalar, two different | 16 000 001 | 16 000 001 | 16 000 001 | 16 000 001 |

embedded

| Use | Inlined | CTE | CTE, MATERIALIZED, setting off | CTE, MATERIALIZED, `enable_materialized_cte = 1` |
| :-- | --: | --: | --: | --: |
| once | 8 000 000 | 8 000 000 | 8 000 000 | 8 000 000 |
| self-join | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| three-way join | 24 000 000 | 24 000 000 | 24 000 000 | 8 003 000 |
| union all | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| source and IN | 16 000 000 | 16 000 000 | 16 000 000 | 8 002 000 |
| scalar, same text twice | 8 000 001 | 8 000 001 | 8 000 001 | 8 000 001 |
| scalar, two different | 16 000 001 | 16 000 001 | 16 000 001 | 16 000 001 |

## Extra stages that are not extra uses

| Server | Shape | Rows read | Times the subplan ran |
| :-- | :-- | --: | --: |
| baseline | wrapped once | 8 000 000 | 1× |
| baseline | wrapped three times | 8 000 000 | 1× |
| baseline | wrapped, with a filter and a projection in between | 8 000 000 | 1× |
| newest | wrapped once | 8 000 000 | 1× |
| newest | wrapped three times | 8 000 000 | 1× |
| newest | wrapped, with a filter and a projection in between | 8 000 000 | 1× |

The compiler's own SQL for filter, aggregate, filter the aggregate, aggregate again:

| Server | SELECTs in the SQL | Rows read | Times the subplan ran |
| :-- | --: | --: | --: |
| baseline | 2 | 8 000 000 | 1× |
| newest | 2 | 8 000 000 | 1× |

```sql
SELECT count() AS `c`, ifNull(sum(_chdf_1.`v`), 0) AS `s` FROM (SELECT _chdf_0.`sym` AS `sym`, ifNull(sum(_chdf_0.`qty`), 0) AS `v`, count() AS `n` FROM `exp_e9`.`trades` AS _chdf_0 WHERE (_chdf_0.`qty` < {_chdf_p0:UInt32}) GROUP BY _chdf_0.`sym`) AS _chdf_1 WHERE (_chdf_1.`n` > {_chdf_p1:UInt64})
```

## Who may turn the setting on


baseline

| Self-join over a MATERIALIZED CTE | `plain` | `ro1` | `ro2` | `profile` |
| :-- | --: | --: | --: | --: |
| no setting sent | 2× | 2× | 2× | 1× |
| enable_materialized_cte = 1 in the URL | 1× | error 164 | 1× | 1× |
| the same in a SETTINGS clause | 1× | error 164 | 1× | 1× |

newest

| Self-join over a MATERIALIZED CTE | `plain` | `ro1` | `ro2` | `profile` |
| :-- | --: | --: | --: | --: |
| no setting sent | 2× | 2× | 2× | 1× |
| enable_materialized_cte = 1 in the URL | 1× | error 164 | 1× | 1× |
| the same in a SETTINGS clause | 1× | error 164 | 1× | 1× |

- baseline 164: Cannot modify 'enable_materialized_cte' setting in readonly mode. (READONLY) (version 26.8.47.5 (official build))
- newest 164: Cannot modify 'enable_materialized_cte' setting in readonly mode. (READONLY) (version 26.11.2.4 (official build))
