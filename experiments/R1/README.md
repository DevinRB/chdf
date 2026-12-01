# R1: Model inference (§8.5 †) against real ClickHouse catalogs

Issue #235 (R1), for decision 0092. Spec §8.5, §4.4, §14.

## Method

`run.ts` connects to live ClickHouse servers (`26.8.51.4` baseline and `26.11.6.4` latest) and evaluates two candidate variants of the three §8.5 † rules (`eventTime`, `entityKeys`, `measure: additive`) against:

1. **All ClickHouse `system` tables** (`141` tables on `26.8.51.4`, `154` tables on `26.11.6.4`; `10` / `9` MergeTree log tables with sorting/partition keys).
2. **16 canonical ClickHouse example & rollup schemas** (`uk_price_paid`, `ontime`, `nyc_taxi`, `github_events`, `clickbench_hits`, `hackernews`, `wikistat`, `noaa`, `otel_traces`, `otel_logs`, `cell_towers`, `partition_only_time`, `rollup_summing_explicit`, `rollup_summing_implicit`, `rollup_simple_agg`, `time_first_key`).
3. **This repository's own `dogfood` tables** (`issues`, `pulls`, `runs`, `laws`, `members`, `Memory` engine).

Variants compared:
- **`strict`**: recognises only bare temporal column identifiers in `sortingKey` (or referenced in `partitionKey` if `sortingKey` has none).
- **`expr-aware`**: recognises unique temporal columns referenced anywhere in `sortingKey` (plain or inside expressions like `toUnixTimestamp(Timestamp)`), deduplicating when the same column appears both wrapped and bare (as in `otel_logs`: `ORDER BY (ServiceName, SeverityText, toUnixTimestamp(TimestampTime), TimestampTime)`), and infers `entityKeys` as the prefix before the first `sortingKey` entry referencing `eventTime` only when every prefix entry is a bare column name.

## Raw results (`results.json`)

| Corpus | Tables | `strict` matches | `expr-aware` matches | False positives |
| :-- | --: | --: | --: | --: |
| `system` tables (`26.8` / `26.11`) | 141 / 154 (10 / 9 keyed) | 100 % conservative (0 inferred) | 100 % conservative (0 inferred) | 0 |
| ClickHouse example & rollup schemas | 16 | 14 / 16 (missed `otel_traces` & `otel_logs` `entityKeys`) | **16 / 16** | 0 |
| Repository `dogfood` tables (`Memory`) | 5 | 5 / 5 (0 inferred) | 5 / 5 (0 inferred) | 0 |

## Key findings

1. **ClickHouse `system.*_log` tables put both `Date` and `DateTime` in `ORDER BY`** (`event_date, event_time`, or `metric, event_date, event_time, key`). Both variants see 2 temporal candidates and infer nothing — avoiding false `entityKeys` that would erroneously include `event_date`.
2. **Real observability schemas wrap timestamps in `ORDER BY` expressions** (`otel_traces`: `ORDER BY (ServiceName, SpanName, toUnixTimestamp(Timestamp), TraceId)`; `otel_logs`: `ORDER BY (ServiceName, SeverityText, toUnixTimestamp(TimestampTime), TimestampTime)`). `expr-aware` recovers both `eventTime` and `entityKeys` cleanly without false positives on `clickbench_hits` (`EventDate` + `EventTime` → 2 candidates → nothing inferred).
3. **`ontime` demonstrates why inferred facts are defaults only, never evidence:** `ORDER BY (Year, Quarter, Month, DayofMonth, FlightDate, Reporting_Airline)` yields `eventTime = FlightDate` and `entityKeys = [Year, Quarter, Month, DayofMonth]`. Because inferred facts never prove uniqueness or causality and are replaced by annotations, this stays safe and transparent in `info()`.
4. **`SummingMergeTree` and `SimpleAggregateFunction(sum, T)`** match cleanly across both `26.8` and `26.11`: explicit column lists (`SummingMergeTree((bytes, requests))`), implicit non-key numeric columns (`SummingMergeTree` without list, excluding `Bool`/`Enum`/`String`/`Date`/`DateTime`), and `SimpleAggregateFunction(sum, T)` on `AggregatingMergeTree` (excluding `max` and `AggregateFunction(uniq, ...)`).
