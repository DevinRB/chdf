# Decision 0183: `LocalFrame` Parity Closure with `Frame` (`semiJoin`, `antiJoin`, `.c`/`.col()`, `.ledger()`, `then?: never`, `.toArrow()`, 0-arg `drop()`, `groupBy().agg({})`, `{ now }` on Single-Row Terminals, and `E-COMBO`)

- **Date:** 2026-12-22
- **Status:** Accepted
- **Related:** Issue #572, Decisions 0080, 0097, 0118, 0129, 0151, 0169, 0172, 0178, 0179
- **Authority:** `spec/spec.md` (§5.7, §13), `spec/contracts.ts`, `LAWS.md` (L1, L2, L4, L10)

## Context

An audit of `LocalFrame` (`spec/contracts.ts`, `src/local.ts`) against `Frame` (`spec/contracts.ts`, `src/frame.ts`) surfaced a set of API-surface and behavioral parity defects that broke drop-in reuse of frame pipelines between ClickHouse `Frame` and in-memory `toLocal()` execution:

1. **Missing `LocalFrame` members:**
   - `semiJoin(right, options)` and `antiJoin(right, options)` were missing even though `LocalFrame.join()` already implemented `how: "semi" | "anti"`.
   - `.c` and `.col(name)` were missing, preventing direct column access (for example `lf.filter(lf.c.x.gt(0))` or `lf.col("http.route")`) outside callbacks.
   - `.ledger()` was missing, preventing pure pre-execution inspection of proved/checked/assumed laws and ledger entries (matching `Frame.ledger()`).
   - `readonly then?: never` (the L1 static non-thenability guard on `Frame` and `AnyFrame`) was missing from `LocalFrame`.
   - `.toArrow(options?)` was missing, preventing direct ArrowStream IPC encoding from a `LocalFrame` matching `Frame.toArrow()`.
2. **Behavioral and option divergences:**
   - `LocalFrame.drop()` with 0 arguments threw `E-TYPE` (and `spec/contracts.ts` required `[K, ...K[]]`), whereas `Frame.drop()` is a no-op returning `this`.
   - `LocalFrame.groupBy(...).agg({})` threw `E-TYPE`, whereas `Frame.groupBy(...).agg({})` returns distinct group keys (with ungrouped `agg({})` / `groupBy([]).agg({})` still failing with `E-TYPE`).
   - `LocalFrame.one()`, `maybeOne()`, and `scalar()` did not accept `LocalFrameOptions` (`{ now? }`), unlike `collect()`, `head()`, `show()`, and `describe()`, making relative-time chains (`ago()` / `now()` / `last()`) fail with `E-PARAM` unless `{ now }` was supplied upfront on `toLocal()`.
   - Passing a non-aggregate expression inside `LocalFrame.agg()`, `groupBy().agg()`, or `resample().agg()` threw `E-TYPE` instead of `E-COMBO` (matching `Frame`).
   - `src/local.ts` still reported `"all 78 core built-ins"` and omitted newer local capabilities (`dropMatching`, `renameWith`, `law.in`, `one`/`maybeOne`/`scalar`/`toArrow`, `.c`/`.col()`, `.ledger()`, `semiJoin`/`antiJoin`) in `E-UNSUPPORTED-LOCAL` diagnostics and docstrings.

## Decision

1. **Extend `LocalFrame` contracts (`spec/contracts.ts`, `spec/spec.md` §5.7):**
   - Introduce `LocalFilterJoinOptions<L, R, On>` (`on`, `where`, `nullsEqual`, without `suffix`) and have `LocalLeftJoinOptions` extend it.
   - Add `readonly then?: never`, `readonly c: RowOf<S>`, `col(name)`, `semiJoin(right, options)`, `antiJoin(right, options)`, `ledger()`, and `toArrow(options?)` to `LocalFrame<S>`.
   - Relax `LocalFrame.drop` from `readonly [K, ...K[]]` to `readonly K[]` and default `K = never` on both `Frame.drop` and `LocalFrame.drop` so 0-arg `drop()` statically preserves schema `S` matching its runtime no-op.
   - Accept optional `LocalFrameOptions` (`{ now? }`) on `LocalFrame.one(options?)`, `LocalFrame.maybeOne(options?)`, and `LocalFrame.scalar(column?, options?: LocalFrameOptions & { readonly strict?: boolean })`, preserving the exact `(column?, options?)` parameter order of `Frame.scalar` and existing `LocalFrame.scalar` callers.

2. **Align `LocalFrame` runtime behavior with `Frame` (`src/local.ts`):**
   - Expose `.c` as the frozen, null-prototype column proxy (complying with L2: own frozen data properties only, zero symbols, no verb/accessor properties, reused across schema-preserving verbs including `semiJoin`/`antiJoin`, and sharing unchanged column expressions across schema-changing verbs) and implement `.col(name)` via `#has(name)`.
   - Implement `semiJoin()` and `antiJoin()` delegating to `#applyJoin(..., "semi" | "anti")` with strict option validation (`on`, `where`, `nullsEqual` — rejecting `suffix` and `how` with `E-TYPE`).
   - Implement pure synchronous `.ledger()` returning the pre-execution `Ledger` (preserving `pending: true` for `{ check: true }` laws and omitting internal `verb` from `LawResult`, matching `Frame.ledger()`), while keeping `#resolvedLedger()` for post-execution `meta.ledger` (stripping `pending` after checks run) and propagating right-hand / union proofs cleanly.
   - Implement `.toArrow(options?)` materializing via `_run(nowNs)` / `buildTable(...)` and delegating to `Table.toArrow()`, throwing `E-CAPABILITY` cleanly when `@chdf/chdf/arrow` is not registered.
   - Make 0-arg `LocalFrame.drop()` return `this`; allow `groupBy(...).agg({})` with at least one key to return distinct keys (keeping ungrouped `agg({})` / `groupBy([]).agg({})` as `E-TYPE`); accept `{ now? }` on `one()`, `maybeOne()`, and `scalar()`; throw `E-COMBO` for non-aggregate expressions in `agg()`, `groupBy().agg()`, and `resample().agg()`; and update `E-UNSUPPORTED-LOCAL` and documentation strings to report all `96` core built-ins and the full supported local surface.

## Consequences

- Pipelines written against `Frame` execute identically on `LocalFrame` across `semiJoin`/`antiJoin`, `.c`/`.col()`, `.ledger()`, `.toArrow()`, 0-arg `drop()`, `groupBy().agg({})`, single-row terminals with `{ now }`, and `E-COMBO` aggregate-grain errors, while preserving L1, L2, L4, and L10.
- The contract surface grows by 6 members (`515` -> `521` built members in `dogfood/golden/surface.txt`).
