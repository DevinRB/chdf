# 0148: Pack Option & Output Naming Conventions

2026-12-13 · accepted · issue #459

**Context.** Wave H (`#459`) cross-pack audit of option names, unit suffixes, output columns, and shared static schema conventions across `@chdf/chdf/packs/*`.

## Decision

Official chdf domain packs (`qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, `ops`) share one naming and typing contract going forward:

1. **Grouping column option — `by`**: Grouping/partitioning dimensions across every pack MUST use `by?: string | readonly string[]` (never `groupBy`).
   - Non-breaking alias added in `qf.stressGrid`: `by` alongside `@deprecated groupBy`.
2. **Window / lookback period count — `minPeriods`**: Minimum observation/window count thresholds MUST use `minPeriods?: number` (never `minObs` or mixed forms).
   - Non-breaking alias added in `macro.regimeAttribution`: `minPeriods` alongside `@deprecated minObs`.
3. **Duration & unit options — `<thing>Unit` + `dayCountBasis`**:
   - Duration unit options MUST be named `<field>Unit` (e.g. `durationUnit`, `ttftUnit`) rather than bare `unit` whenever paired with a column or duration option (`otel.withDurationMs`, `otel.apdex`, `otel.redMetrics`, `otel.sloSummary`, `otel.traceSummary`, `otel.serviceDependencies`, `genai.latencyMetrics`, `genai.agentTraceTree`).
   - Non-breaking alias added in `otel.withDurationMs` and `otel.apdex`: `durationUnit` alongside `@deprecated unit`.
   - Annualization day-count denominators MUST use `dayCountBasis?: number` (never bare `annualize` for numeric day-count bases; `qf` volatility/Sharpe uses `annualize` only where an explicit day count / periods-per-year parameter isn't ambiguous, and `qf.weightedVega` adopts `dayCountBasis`).
   - Non-breaking alias added in `qf.weightedVega`: `dayCountBasis` alongside `@deprecated annualize`.
4. **Alias mutual exclusion (`E-TYPE`)**: When both a canonical option (`by`, `durationUnit`, `dayCountBasis`, `minPeriods`) and its `@deprecated` alias are provided simultaneously, the function MUST fail immediately with `E-TYPE` rather than silently picking one. Deprecated aliases remain supported through `0.x` and will be removed no earlier than `1.0.0`.
5. **Output column naming**: All synthesized columns MUST use `snake_case`, preserve explicit custom input column names passed via `by`, avoid silent overwriting unless `overwrite: true`, and preserve static column types via `AsSchema` / `PackAssign` / `PackAggSchema` / `QuantileCols` / `OptionalBucketCol` (shared via `src/packs/_types.ts`) whenever inputs are statically known, degrading cleanly to `DynamicSchema` on untyped or dynamically-named frames.
6. **Distinct `curveButterfly` semantics**:
   - `qf.curveButterfly` operates on fixed-income yield/tenors inside a yield-curve frame (`bell = 2 * belly - (short + long)` or duration/DV01-weighted wings on `{ date, tenor, rate }`).
   - `futures.curveButterfly` operates on adjacent futures term-structure delivery contracts (`spread = front - 2 * mid + back` or weighted butterfly across 3 contract legs `{ symbol, delivery, price }`).
   Both names are intentional domain terms in their respective namespaces and remain cross-referenced in JSDoc and `spec/data/pack-docs.json`.

## Consequences

- Existing callers using legacy option names (`groupBy`, `unit`, `annualize`, `minObs`) remain 100% compatible without breakage.
- Passing both canonical and deprecated names raises an explicit `E-TYPE` contract error.
- Static schemas across `otel`, `ops`, `analytics`, and `genai` match `qf`, `macro`, and `futures`, enabling compile-time `E-NAME` column checks and editor completions after `.pipe(...)`.
