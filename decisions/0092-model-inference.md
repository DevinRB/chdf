# 0092 — Model inference (§8.5 †) and inferred-fact provenance on `info()` (#235)

Date: 2026-12-01
Issue: #235 (R1)
Experiment: `experiments/R1/`

## Decision

The three M2 hypothesis rules marked `†` in `spec/spec.md` §8.5 were tested against live ClickHouse `26.8.51.4` and `26.11.6.4` catalogs (141/154 `system` tables, 16 canonical ClickHouse example & rollup schemas, and the 5 `dogfood` tables). All three rules are **kept with two empirical refinements**, and the `†` / `[HYP M2]` markers are closed:

1. **`eventTime`:** The unique `Date`, `Date32`, `DateTime` or `DateTime64` column referenced by the sorting key (either as a bare column or inside a sorting-key expression such as `toUnixTimestamp(Timestamp)` — deduplicated when the same column appears more than once). If the sorting key references no temporal column, the unique temporal column referenced by the partition key. With zero or two or more distinct candidates (for example `system.*_log` tables ordered by `(event_date, event_time)`, `nyc_taxi`, or `clickbench_hits`), infer nothing.
2. **`entityKeys`:** The sorting-key columns strictly preceding the first sorting-key entry that references `eventTime`, when non-empty and every preceding entry is a plain column name (never a function or hash expression such as `intHash32(UserID)`). When `eventTime` came from the partition key or stands first in the sorting key, infer nothing.
3. **`measure: additive`:**
   - For `SummingMergeTree`, `ReplicatedSummingMergeTree`, or `SharedSummingMergeTree`: the explicit columns listed in the engine's parameter list if given, otherwise every numeric (`Int*`, `UInt*`, `Float*`, `Decimal*`) column not in the sorting or primary key (never `Bool`, `Enum`, `String`, `Date`, `DateTime`, `UUID`, `IPv*`).
   - On any engine: every column whose type is `SimpleAggregateFunction(sum, T)`.

Both `chdf pull` (`src/pull.ts`) and live `connect()` introspection (`src/connect.ts`) run the exact same pure inference table (`src/infer.ts`), so offline snapshots and live connections infer identical models.

### Provenance on `info()`

Add `InferredFact` and `readonly inferred: readonly InferredFact[]` to `FrameInfo` in `spec/contracts.ts`:

```ts
export interface InferredFact {
  readonly fact: "eventTime" | "entityKeys" | "measure" | "dimension";
  readonly columns: readonly string[];
  readonly source: string;
}
```

- `frame.info().inferred` lists every inferred role currently in effect on the frame together with the catalog rule that produced it (e.g. `"sortingKey"`, `"partitionKey"`, `"sortingKey prefix before eventTime"`, `"SummingMergeTree"`, `"SimpleAggregateFunction(sum)"`, `"type: Enum"`, `"type: LowCardinality"`, `"type: Bool"`).
- When an annotation (`catalog(snapshot, { roles })` or `.withRoles(...)`) replaces an inferred fact of the same kind, it leaves `info().inferred`.
- `info().text` appends an `inferred:` section whenever `info().inferred` is non-empty.
- Inferred facts remain defaults only — never evidence for total order, laws, or `checkCausal()`.
