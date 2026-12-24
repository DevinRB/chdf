# Decision 0218: Role-Defaulted `asofJoin({ time })` & `latestBy()`, Single-String `asofJoin({ time })`, and Variadic `dedup("a", "b", { orderBy, tieBreak })`

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #627, decisions 0080, 0093, 0178, 0182, 0188, 0189, 0214, 0215
- **Authority:** `spec/spec.md` (§5.2, §8.4, §8.5, §13), `spec/contracts.ts`, `LAWS.md` (S1, S10, S20, L8, L10, L16)

## Context

Time-series joins and row-level deduplication pipelines across `Frame<S>` and `LocalFrame<S>` still carried three repetitive boilerplate patterns even after decision 0188 (variadic `select`/`groupBy`/`countBy`) and decision 0189 (role-defaulted `asofJoin.tieBreak` and mapped `on` keys):

1. **Redundant `time: [left, right]` in `asofJoin()`:** Even when both frames already declare `eventTime` roles (annotated or inferred, §8.5), or share the exact same time column name `"ts"`, callers had to repeat `time: ["ts", "ts"]` on every `asofJoin()` call.
2. **Redundant `{ key, orderBy }` in `latestBy()`:** Frames that already carry `entityKeys` and `eventTime` (plus optional `tieBreakSeq`) still forced callers to spell out `.latestBy({ key: ["sym"], orderBy: ["ts", "seq"] })` instead of `.latestBy()`, `.latestBy({ key })`, or `.latestBy({ orderBy })`.
3. **Two-step `.sortBy(...).dedup([...])` boilerplate:** Unlike `select`, `groupBy`, and `countBy`, `dedup()` accepted only a single string or array (`dedup("a")` / `dedup(["a", "b"])`) and had no inline ordering option, forcing `.sortBy(desc("ts"), desc("id")).dedup(["a", "b"])` for deterministic row deduplication.

All three ergonomics improvements desugar eagerly into existing canonical IR nodes (`asofJoin`, `latestBy`, `sort` + `limitBy(1)`) on both `Frame<S>` and `LocalFrame<S>` with zero new `PlanNode` kinds, zero `spec/source.ebnf` changes, zero new error codes (total remains 48), and 100% backward compatibility for serialized plans (`irVersion: "1.0.0"`, L16).

## Decision

1. **Role-defaulted `asofJoin({ time })`, single-string `time: "col"`, and optional `options` (`src/frame.ts`, `src/local.ts`, `spec/contracts.ts`):**
   - Widen `AsofOptions.time` to optional `readonly time?: (TemporalKey<L> & TemporalKey<R>) | readonly [left: TemporalKey<L>, right: TemporalKey<R>]`, and make `options` optional on `Frame.asofJoin(right, options?)` and `LocalFrame.asofJoin(right, options?)` (supporting pure temporal as-of joins with no `on` keys when both sides declare `eventTime` and the right side supplies `tieBreakSeq` / covering `uniqueOrder` / `uniqueKeys`).
   - **Resolution order:**
     - If `options?.time` is omitted (`undefined`): default left time from `this.roles().eventTime` and right time from `right.roles().eventTime` (annotated or inferred, §8.5). If either side lacks an `eventTime` role, fail with **`E-ROLE`** (aligning with decision 0215's missing-`eventTime` `E-ROLE` standardization, replacing the prior `E-TYPE` refusal on omitted `time`), naming which side(s) lack `eventTime` and suggesting `time: "col"`, `time: [leftCol, rightCol]`, or `withRoles({ eventTime })`.
     - If `options.time` is a single string `"ts"`: desugar to `["ts", "ts"]`, validating existence on both sides (`E-NAME`) and comparable date/time types per S20/S27 (`E-TYPE`).
     - If `options.time` is a 2-element array `[leftCol, rightCol]`: keep existing behavior unchanged.
     - Any other explicit `time` value (such as `[]`, `["ts"]`, 3-tuples, or non-strings/non-arrays) fails with **`E-TYPE`**.
   - Resolved `[leftCol, rightCol]` is written explicitly into the canonical `asofJoin` `PlanNode` before mapped-key renaming and inline `{ select }` projection, keeping `toIR()`, `toSource()`, `parseSource()`, `loadPlan()`, `roles()`, `checkCausal()`, and SQL lowering identical to explicit tuple calls.

2. **Role-defaulted `latestBy(options?)` (`src/frame.ts`, `src/local.ts`, `spec/contracts.ts`):**
   - Make `options`, `options.key`, and `options.orderBy` optional on both `Frame.latestBy` and `LocalFrame.latestBy` (`latestBy()`, `latestBy({ key })`, `latestBy({ orderBy })`, `latestBy({ key, orderBy })`).
   - When `key` is omitted (`undefined`): default from `this.roles().entityKeys` (annotated or inferred, §8.5). If absent or empty, fail with **`E-ROLE`** suggesting `{ key }` or `withRoles({ entityKeys: [...] })`. Explicit `key: []` continues to fail with **`E-TYPE`**.
   - When `orderBy` is omitted (`undefined`): default from `[eventTime, tieBreakSeq]` ascending with NULLs last (`tieBreakSeq` appended when present and distinct from `eventTime`). If `eventTime` is absent, fail with **`E-ROLE`** suggesting `{ orderBy }` or `withRoles({ eventTime: column })`. Explicit `orderBy: []` continues to fail with **`E-TYPE`**.
   - Resolved `key` and `orderBy` are written explicitly into the canonical `latestBy` `PlanNode`, preserving all S10 uniqueness-proof, fallback tie-break, `A-NONUNIQUE-ORDER`, `ledger()`, and `checkCausal()` semantics (inferred roles provide defaults only and never fabricate uniqueness or causal evidence, §8.5).

3. **Variadic `dedup("a", "b", { orderBy?, tieBreak? })` (`src/frame.ts`, `src/local.ts`, `spec/contracts.ts`):**
   - Export `DedupOptions<S>` with optional `{ orderBy?: TopNOrder<S>; tieBreak?: TopNOrder<S> }` and add variadic overloads on both `Frame.dedup` and `LocalFrame.dedup`:
     - `dedup(keys: K | readonly K[], options?: DedupOptions<S>)`
     - `dedup(...keys: readonly [K, K, ...K[]])`
     - `dedup(...args: readonly [K, K, ...K[], DedupOptions<S>])`
   - Remove `dedup: 1` from `strict()` prototype tables (matching rest-parameter verbs `countBy`, `groupBy`, `unionByName`, `expect`) and validate trailing plain options strictly via `given(last, "dedup", "orderBy", "tieBreak")` (trailing `undefined` is ignored; unknown option keys fail with `E-TYPE` and nearest-key suggestions; empty `{}` acts as plain `dedup(keys)`).
   - **Ordering semantics:**
     - `dedup` keeps the **first** row per key group (`LIMIT 1 BY`, S10). Because silently guessing sort direction or discarding an upstream `.sortBy(...)` would produce wrong queries, passing `{ tieBreak }` without `{ orderBy }` fails explicitly with **`E-TYPE`** (`dedup({ tieBreak }) requires orderBy.`).
     - When `orderBy` is provided (column name, `SortKeySpec`, expression, array, or `(r) => ...` callback), `dedup` validates non-empty `orderBy` (and non-empty `tieBreak` when provided), expands both, and desugars directly to `this.sortBy(...orderItems, ...tieBreakItems).limitBy(1, { by: names })` on both `Frame` and `LocalFrame`.
     - When neither `orderBy` nor `tieBreak` is provided, `dedup` desugars directly to `this.limitBy(1, { by: names })`, preserving any upstream `.sortBy(...)`.
     - Invalid shapes (0 args, empty keys `[]`, non-string keys, options-only call, options before trailing keys, mixed array + variadic string, empty `orderBy: []` / `tieBreak: []`) fail with **`E-TYPE`**; duplicate keys fail with **`E-DUPCOL`**; unknown columns fail with **`E-NAME`**; aggregate expressions in `orderBy`/`tieBreak` fail with **`E-COMBO`**.

## Evidence

- Unit, round-trip (`canonicalize`, `toSource`/`parseSource`, `loadPlan`), role-propagation, `advise()`, `ledger()`, `checkCausal()`, `law.unique`, and rejection tests in `test/builders.test.ts` and `test/local.test.ts`.
- Static contract positive and negative (`@ts-expect-error`) tests across TypeScript 5.0 (`ts-floor`) and TypeScript 7.0 (`contracts (current)`) in `spec/contracts.test-d.ts` and `spec/rejections.txt`.
- Dogfood query exercising all three sugars in `dogfood/queries.ts` and pinned golden SQL in `dogfood/golden/`.
- Live ClickHouse verification against both `26.8.51.4` and `26.12.3.7` under default settings and `min_count_to_compile_expression=0`, matching `toLocal()` row-for-row.

## Consequences

- Zero new `PlanNode` kinds, zero `source.ebnf` grammar changes, zero runtime dependencies, and unchanged error/advisory code count (48).
- Existing callers of `asofJoin`, `latestBy`, and `dedup` remain 100% source- and wire-compatible; the only error-code change is `asofJoin()` with omitted `time` and missing `eventTime` role moving from `E-TYPE` to `E-ROLE` (matching decision 0215).
- `spec/spec.md`, `spec/contracts.ts`, `spec/contracts.test-d.ts`, `spec/rejections.txt`, `spec/data/{verbs,signatures,docs}.json`, `src/frame.ts`, `src/local.ts`, `dogfood/queries.ts`, and `dogfood/golden/` update together in this PR.
