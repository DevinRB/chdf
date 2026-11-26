## Servers

|  | Version | Parts | Rows | Marks | `max_threads` |
| :-- | :-- | --: | --: | --: | :-- |
| baseline | 26.8.47.5 | 8 | 20 000 000 | 2 456 | auto(4) |
| newest | 26.11.2.4 | 8 | 20 000 000 | 2 456 | auto(4) |
| embedded | 26.11.1.1 | 8 | 20 000 000 | 2 456 | — |

## Every shape, by bound

| Shape | Bound | Settings | baseline: rows read | newest: rows read | embedded: rows read | Rows delivered |
| :-- | --: | :-- | --: | --: | --: | --: |
| values | none | defaults | 20 000 000 | 20 000 000 | 20 000 000 | 20 000 000 |
| values | 1 000 | defaults | 2 000 | 2 000 | 2 000 | 1 000 |
| values | 100 000 | defaults | 327 045 | 261 636 | 261 636 | 100 000 |
| values | 1 000 000 | defaults | 1 113 477 | 1 047 687 | 1 047 687 | 1 000 000 |
| values | 10 000 000 | defaults | 10 110 284 | 10 045 256 | 10 176 455 | 10 000 000 |
| valueCounts | none | defaults | 20 000 000 | 20 000 000 | 20 000 000 | 20 000 000 |
| valueCounts | 1 000 | defaults | 2 000 | 2 000 | 2 000 | 1 000 |
| valueCounts | 100 000 | defaults | 261 636 | 327 045 | 261 636 | 100 000 |
| valueCounts | 1 000 000 | defaults | 1 178 505 | 1 178 886 | 1 178 505 | 1 000 000 |
| valueCounts | 10 000 000 | defaults | 10 176 074 | 10 176 455 | 10 241 864 | 10 000 000 |
| describe | none | defaults | 20 000 000 | 20 000 000 | 20 000 000 | 20 000 000 |
| describe | 1 000 | defaults | 2 000 | 2 000 | 2 000 | 1 000 |
| describe | 100 000 | defaults | 229 376 | 229 376 | 196 608 | 100 000 |
| describe | 1 000 000 | defaults | 1 081 344 | 1 114 112 | 1 114 112 | 1 000 000 |
| describe | 10 000 000 | defaults | 10 036 640 | 10 079 040 | 10 111 808 | 10 000 000 |
| observe | none | defaults | 20 000 000 | 20 000 000 | 20 000 000 | 20 000 000 |
| observe | 1 000 | defaults | 2 000 | 2 000 | 2 000 | 1 000 |
| observe | 100 000 | defaults | 163 840 | 204 800 | 245 760 | 100 000 |
| observe | 1 000 000 | defaults | 1 155 072 | 1 114 112 | 1 032 192 | 1 000 000 |
| observe | 10 000 000 | defaults | 10 095 424 | 10 054 464 | 10 013 504 | 10 000 000 |

## Settings that could move the stopping point

| Shape | Bound | Settings | baseline: rows read | newest: rows read | embedded: rows read | Rows delivered |
| :-- | --: | :-- | --: | --: | --: | --: |
| values | 1 000 000 | max_threads=1 | 1 111 953 | 1 111 953 | 1 111 953 | 1 000 000 |
| observe | 1 000 000 | max_threads=1 | 1 064 960 | 1 064 960 | — | 1 000 000 |
| values | 1 000 000 | max_threads=4 | 1 178 505 | 1 112 715 | — | 1 000 000 |
| observe | 1 000 000 | max_threads=4 | 1 064 960 | 1 105 920 | — | 1 000 000 |
| values | 1 000 000 | max_threads=16 | 1 635 987 | 1 439 379 | 1 569 816 | 1 000 000 |
| observe | 1 000 000 | max_threads=16 | 1 245 184 | 1 220 608 | — | 1 000 000 |
| values | 1 000 000 | optimize_read_in_order=0 | 1 112 715 | 1 112 715 | 1 178 505 | 1 000 000 |
| observe | 1 000 000 | optimize_read_in_order=0 | 1 073 152 | 1 073 152 | — | 1 000 000 |
| values | 1 000 000 | optimize_read_in_order=1 | 1 113 096 | 1 178 505 | — | 1 000 000 |
| observe | 1 000 000 | optimize_read_in_order=1 | 1 122 304 | 1 155 072 | — | 1 000 000 |
| values | 1 000 000 | max_block_size=8192 | 1 015 808 | 1 007 616 | — | 1 000 000 |
| observe | 1 000 000 | max_block_size=8192 | 1 015 808 | 1 024 000 | — | 1 000 000 |
| values | 1 000 000 | max_block_size=1048576 | 1 179 648 | 1 179 648 | — | 1 000 000 |
| observe | 1 000 000 | max_block_size=1048576 | 1 064 960 | 1 064 960 | — | 1 000 000 |
| values | 1 000 000 | max_threads=16, max_block_size=1048576 | 1 179 648 | 1 179 648 | — | 1 000 000 |
| observe | 1 000 000 | max_threads=16, max_block_size=1048576 | 1 064 960 | 1 064 960 | — | 1 000 000 |
| values | 1 000 000 | enable_analyzer=0 | 1 243 914 | 1 244 295 | — | 1 000 000 |
| observe | 1 000 000 | enable_analyzer=0 | 1 081 344 | 1 040 384 | — | 1 000 000 |
| values | 1 000 000 | enable_analyzer=1 | 1 113 096 | 1 113 096 | — | 1 000 000 |
| observe | 1 000 000 | enable_analyzer=1 | 1 114 112 | 1 073 152 | — | 1 000 000 |
| values | 1 000 | max_threads=1 | 2 000 | 2 000 | — | 1 000 |
| values | 1 000 | max_threads=16 | 2 000 | 2 000 | — | 1 000 |

## A criterion inside the bound

| Criterion | Bound | Settings | baseline: rows read | newest: rows read | embedded: rows read | Rows delivered |
| :-- | --: | :-- | --: | --: | --: | --: |
| filter passes every row (qty >= 0) | none | use_query_condition_cache=0 | 20 000 000 | 20 000 000 | 20 000 000 | 20 000 000 |
| filter passes every row (qty >= 0) | 100 000 | use_query_condition_cache=0 | 327 045 | 261 636 | 261 636 | 100 000 |
| filter passes 1 row in 8 (venue = 'V7') | none | use_query_condition_cache=0 | 20 000 000 | 20 000 000 | 20 000 000 | 2 502 744 |
| filter passes 1 row in 8 (venue = 'V7') | 100 000 | use_query_condition_cache=0 | 1 047 687 | 981 897 | 1 047 306 | 100 000 |
| filter passes 1 row in 1 000 (qty = 7) | none | use_query_condition_cache=0 | 20 000 000 | 20 000 000 | 20 000 000 | 20 000 |
| filter passes 1 row in 1 000 (qty = 7) | 100 000 | use_query_condition_cache=0 | 20 000 000 | 20 000 000 | 20 000 000 | 20 000 |
| filter passes no row (qty = 4000000000) | none | use_query_condition_cache=0 | 0 | 0 | 20 000 000 | 0 |
| filter passes no row (qty = 4000000000) | 100 000 | use_query_condition_cache=0 | 0 | 0 | 20 000 000 | 0 |
| filter on the sorting key (sym = 'S042', 1 in 200) | none | use_query_condition_cache=0 | 139 264 | 139 264 | 139 264 | 100 387 |
| filter on the sorting key (sym = 'S042', 1 in 200) | 100 000 | use_query_condition_cache=0 | 139 264 | 139 264 | 139 264 | 100 000 |
| filter on the second key column (ts >= the last tenth) | none | use_query_condition_cache=0 | 2 500 000 | 2 500 000 | 13 911 456 | 2 000 000 |
| filter on the second key column (ts >= the last tenth) | 100 000 | use_query_condition_cache=0 | 327 426 | 294 912 | 4 980 482 | 100 000 |
| filter passes no row (qty = 4000000000) | 100 000 | use_query_condition_cache=1 | 0 | 0 | — | 0 |
| bound first, then filter 1 row in 1 000 (qty = 7) | 100 000 | use_query_condition_cache=0 | 327 045 | 327 045 | 327 045 | 100 000 |
| bound first, then filter no row (qty = 4000000000) | 100 000 | use_query_condition_cache=0 | 327 045 | 327 045 | 261 636 | 100 000 |

## The same query ten times

| Bound | baseline: least / median / most | newest: least / median / most | embedded: least / median / most | Most, over the bound |
| --: | --: | --: | --: | --: |
| 100 000 | 261 636 / 261 636 / 327 045 | 261 636 / 261 636 / 327 045 | 261 636 / 261 636 / 327 045 | 227 045 (3.27×) |
| 1 000 000 | 1 047 687 / 1 113 477 / 1 244 295 | 1 047 306 / 1 113 096 / 1 244 295 | 1 047 306 / 1 113 477 / 1 244 295 | 244 295 (1.24×) |
| 10 000 000 | 10 045 637 / 10 120 551 / 10 241 864 | 10 045 256 / 10 110 665 / 10 176 455 | 10 035 370 / 10 110 665 / 10 176 455 | 241 864 (1.02×) |

Most rows read by any unfiltered bounded read, any shape, server and setting:

| Bound | Most rows read | Over the bound | Where |
| --: | --: | --: | :-- |
| 1 000 | 2 000 | 1 000 | baseline, values, defaults |
| 100 000 | 327 045 | 227 045 | baseline, values, defaults |
| 1 000 000 | 1 635 987 | 635 987 | baseline, values, max_threads=16 |
| 10 000 000 | 10 241 864 | 241 864 | baseline, values, defaults |

Bounded reads that delivered a row count other than the bound: 0 of 185

## An order inside the bound

| Order | Bound | Settings | baseline: rows read | newest: rows read | embedded: rows read | Rows delivered |
| :-- | --: | :-- | --: | --: | --: | --: |
| ordered by the sorting key (sym, ts) | 100 000 | defaults | 786 432 | 786 432 | 786 432 | 100 000 |
| ordered by the sorting key (sym, ts) | 100 000 | optimize_read_in_order=0 | 20 000 000 | 20 000 000 | 20 000 000 | 100 000 |
| ordered by the sorting key, descending | 100 000 | defaults | 470 272 | 666 880 | 666 880 | 100 000 |
| ordered by the sorting key, descending | 100 000 | optimize_read_in_order=0 | 20 000 000 | 20 000 000 | 20 000 000 | 100 000 |
| ordered by time, newest first (not a key prefix) | 100 000 | defaults | 20 000 000 | 20 000 000 | 20 000 000 | 100 000 |
| ordered by time, newest first (not a key prefix) | 100 000 | optimize_read_in_order=0 | 20 000 000 | 20 000 000 | 20 000 000 | 100 000 |

## With and without max_rows_to_read

| Form | Bound | Settings | baseline: rows read | newest: rows read | embedded: rows read | Rows delivered |
| :-- | --: | :-- | --: | --: | --: | --: |
| row-limited subquery | 1 000 000 | defaults | 1 178 505 | 1 112 715 | 1 178 886 | 1 000 000 |
| row-limited subquery | 1 000 000 | max_rows_to_read=1000000 | error 158 | error 158 | error 158 | — |
| row-limited subquery | 1 000 000 | max_rows_to_read=1000000, read_overflow_mode=break | 1 178 886 | 1 113 096 | 1 047 687 | 1 000 000 |
| row-limited subquery | 1 000 000 | max_rows_to_read=5000000 | 1 113 096 | 1 113 477 | 1 113 096 | 1 000 000 |
| row-limited subquery | 1 000 000 | max_rows_to_read=5000000, read_overflow_mode=break | 1 113 477 | 1 113 096 | 1 243 914 | 1 000 000 |
| no row limit | none | defaults | 20 000 000 | 20 000 000 | 20 000 000 | 20 000 000 |
| no row limit | none | max_rows_to_read=1000000 | error 158 | error 158 | error 158 | — |
| no row limit | none | max_rows_to_read=1000000, read_overflow_mode=break | 1 244 295 | 1 113 477 | 1 113 477 | 1 244 295 |
| no row limit | none | max_rows_to_read=5000000 | error 158 | error 158 | error 158 | — |
| no row limit | none | max_rows_to_read=5000000, read_overflow_mode=break | 5 176 455 | 5 176 455 | 5 241 864 | 5 176 455 |

## Errors seen

- baseline 158: Limit for rows (controlled by 'max_rows_to_read' setting) exceeded, max rows: 5.00 million, current rows: 7.50 million. (TOO_MANY_ROWS) (version 26.8.47.5 (official build))
- newest 158: Limit for rows (controlled by 'max_rows_to_read' setting) exceeded, max rows: 5.00 million, current rows: 10.00 million. (TOO_MANY_ROWS) (version 26.11.2.4 (official build))
- embedded 158: Query failed: Code: 158. DB::Exception: Limit for rows (controlled by 'max_rows_to_read' setting) exceeded, max rows: 5.00 million, current rows: 7.50 million. (TOO_MANY_ROWS)
- baseline 164: Cannot modify 'max_rows_to_read' setting in readonly mode. (READONLY) (version 26.8.47.5 (official build))
- baseline 452: Setting max_rows_to_read should not be changed. (SETTING_CONSTRAINT_VIOLATION) (version 26.8.47.5 (official build))
- newest 164: Cannot modify 'max_rows_to_read' setting in readonly mode. (READONLY) (version 26.11.2.4 (official build))
- newest 452: Setting max_rows_to_read should not be changed. (SETTING_CONSTRAINT_VIOLATION) (version 26.11.2.4 (official build))

## Which identity may run which form


baseline (26.8.47.5)

| Form | `plain` | `ro1` | `ro2` | `const` | `capped` |
| :-- | --: | --: | --: | --: | --: |
| row-limited subquery, no setting sent | 1 178 886 | 1 178 505 | 1 112 715 | 1 178 886 | 1 244 295 |
| row-limited subquery, max_rows_to_read in the URL | error 158 | error 164 | error 158 | error 452 | error 452 |
| row-limited subquery, max_rows_to_read in a SETTINGS clause | error 158 | error 164 | error 158 | error 452 | error 452 |
| no row limit, max_rows_to_read and read_overflow_mode = 'break' in the URL | 1 243 914 | error 164 | 1 113 477 | error 452 | error 452 |
| no row limit, no setting sent (control) | 20 000 000 | 20 000 000 | 20 000 000 | 20 000 000 | error 158 |

newest (26.11.2.4)

| Form | `plain` | `ro1` | `ro2` | `const` | `capped` |
| :-- | --: | --: | --: | --: | --: |
| row-limited subquery, no setting sent | 1 178 505 | 1 047 687 | 1 178 886 | 1 178 124 | 1 113 096 |
| row-limited subquery, max_rows_to_read in the URL | error 158 | error 164 | error 158 | error 452 | error 452 |
| row-limited subquery, max_rows_to_read in a SETTINGS clause | error 158 | error 164 | error 158 | error 452 | error 452 |
| no row limit, max_rows_to_read and read_overflow_mode = 'break' in the URL | 1 178 505 | error 164 | 1 178 505 | error 452 | error 452 |
| no row limit, no setting sent (control) | 20 000 000 | 20 000 000 | 20 000 000 | 20 000 000 | error 158 |

HTTP summary header read_rows for values at 1 000 000: baseline 1 178 886, newest 1 178 886
