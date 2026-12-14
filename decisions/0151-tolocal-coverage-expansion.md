# 0151: Wave H `toLocal()` Coverage Expansion and Reference Parity

- **Date:** 2026-12-13
- **Status:** Adopted
- **Issues:** Closes `#459`
- **Evidence:** `spec/contracts.ts`, `spec/spec.md` (§5.7, §17), `src/builtins.ts`, `src/local.ts`, `test/builtins.test.ts`, `test/local.test.ts`, `test/builders.test.ts`, `test/reference.ts`, `dogfood/golden/surface.txt`, `npm run gates`

## Context

Prior to this change, `toLocal()` supported only 34 / 65 built-ins, 10 basic aggregation kernels (without `distinct()`, `nunique`, `quantile`/`median`, `first`, or `last`), partition `.over()` windows without ranking kernels (`rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, `nthValue`), no `shift`/`diff`/`pctChange`/`cum`/`roll` windows, no `map.at()`, and lacked `agg()`, `limitBy()`, `union()`, `latestBy()`, `"full"` joins, and full `comparable()`/`fullKeyType()` multi-column join checks. Differential tests in `test/local.test.ts` therefore had to skip large portions of the generated plan suite.

## Decisions

1. **Built-in parity (65 / 65 `BUILTIN_CATALOG` entries supported in `toLocal()`):**
   - Implement all remaining 31 built-ins in `BUILTIN_LOCAL` (`src/builtins.ts`) with exact parity against `test/reference.ts` and ClickHouse:
     - **Strings:** `str.like` (SQL `%` / `_` / `\`), `str.replace` (`replaceAll`), `str.trim`, `str.trimLeft`, `str.trimRight`, `str.split` (returning `[]` on `NULL` receiver without short-circuiting), `str.match`, `str.extract`, `str.padLeft`, `str.padRight`, `str.position`.
     - **Bytes:** `bytes.len`, `bytes.slice`.
     - **Dates/Timestamps:** `dt.floor` (both fixed and calendar steps on `Date`/`Date32`/`DateTime`/`DateTime64`, with timezone support and `Date` divisibility rules), `dt.floorDate`, `dt.dayOfWeek`, `dt.week`, `dt.quarter`, `dt.format`, `dt.parse` (returning `Nullable(...)` parsed values or `null` on failure).
     - **Collections & Time arithmetic:** `keys` on `Map` (plus `at()` on `Map` expressions in `src/local.ts`), `plus` / `minus`.
     - **Math & Null/Extremum:** `floor`, `ceil`, `sign`, `log2`, `log10`, variadic `coalesce` (handling `NULL` first argument cleanly via `fullKeyType` / `commonBuiltInBase`), variadic `greatest`, and variadic `least` (`NULL` and `NaN` propagation).
2. **Reductions, `distinct()`, and window scopes (`src/local.ts`):**
   - Enable `distinct` combinator on non-ranking local reductions alongside `nunique`, `median`, `quantile` (R-7 linear interpolation, exact distinct deduplication before float coercion per S11/O-5), `first`, and `last` (enforcing `E-ORDER` when `orderBy` is empty, skipping `NULL`, keeping `NaN`).
   - Support all 7 ranking kernels (`rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, `nthValue`) inside `.over()` partitions.
   - Support `shift()` (and `diff()` / `pctChange()` which desugar to `shift`), `.cum({ by, orderBy, support })`, and `.roll({ rows, orderBy } | { window, on, closed }, { by, minPeriods, support })`, including nested expressions evaluated post-order so composite expressions referencing shifts/windows compute deterministically.
3. **`LocalFrame` verbs & join semantics (`spec/contracts.ts`, `src/local.ts`):**
   - Add `agg(build)` (whole-frame aggregation), `limitBy(n, { by, offset })`, `union(...others)`, and `latestBy({ key, orderBy })` (with S10 fallback total tie-break across row columns) to `LocalFrame`.
   - Extend `LocalJoinOptions` and `LocalFrame.join()` to accept `how: "full"`, merge left/right scalar keys via `fullKeyType()` (refusing incompatible pairs cleanly with `E-CAPABILITY`), enforce `comparable()` (`E-TYPE`) and scalar-key restrictions (`E-CAPABILITY` for `Array`/`Map`/`Tuple`) across multi-column composite join keys (`on: [...]` or `{ l1: "r1", l2: "r2" }`), and emit nullable unmatched rows on both sides.
4. **Remaining local boundaries:**
   - Server-only capabilities (`resample`, `asofJoin`, `final`, `ewm`, `fn.*`, `aggFn.*`, `dictGet`, `last(back)`, `valueCounts`, `distinctValues`, `nanToNull`, raw SQL fragments) remain out of scope for `toLocal()` and fail with `E-UNSUPPORTED-LOCAL`.

## Consequences

- `toLocal()` executes `65 / 65` catalog built-ins, `21 / 22` kernels (all except `ewm`), `shift`, `cum`, `roll`, `agg`, `limitBy`, `union`, `latestBy`, `map.at`, and `"full"` multi-key joins offline with deterministic reference and server parity.
- `LocalFrame` surface grows by 4 contract members (`394` -> `398` built members in `dogfood/golden/surface.txt`).
- Differential property suites in `test/local.test.ts` expand directly over these previously skipped operations and are verified against `chdb` and live ClickHouse `26.8` / `26.11`.
