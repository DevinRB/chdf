# Decision 0198: `A-ROLLUP-DROPPED` Advisory and Measure-Role Guidance for `rollup()`

- **Date:** 2026-12-23
- **Status:** Accepted
- **Related:** Issue #599
- **Authority:** `spec/spec.md` (§4.3, §8.1, §13), `spec/contracts.ts`, `LAWS.md`

## Context

Issue #599 found three ergonomics and spec-alignment defects when rolling up summaries:

1. `rollup()` carries up only columns that have a measure role. `summarize()` stamps a measure role only when the source column or model measure declares one, and plain `count()` gets none. Calling `rollup()` on a summary without explicit `columns` silently dropped unroled numeric columns (such as `orders` from `count()` or `revenue` from `sum(unannotated)`) with no error and no advisory.
2. When no column in the frame carried a measure role, `rollup()` threw `E-ROLE` with the suggestion `"Declare measure roles with withRoles({ measures }) or catalog annotations, or use summarize()."` — misleading when the input frame came from `summarize()`, and without naming the columns lacking a role.
3. The guide entries for `summarize` and `rollup` did not state when a measure produced by `summarize()` carries a role or that `count()` gets none.

Raising `E-ROLE` on omitted numeric columns would break legitimate rollups on raw tables where some numeric columns (IDs, codes, flags, or unroled attributes) are intentionally not measures.

## Decision

1. **Add `A-ROLLUP-DROPPED` advisory code (`spec/contracts.ts`, `spec/spec.md` §13, `spec/data/errors.json`, `spec/data/fixes.json`):**
   - When `rollup()` is called without explicit `columns`, compute numeric columns (`int`, `float`, `decimal`) in the input frame that are not in `by`, not the rollup time column (`spec.on ?? roles.eventTime`), have no measure role in `roles.measures`, and do not carry a non-measure role (`eventTime`, `tieBreakSeq`, `validInterval`, `knownAt`, `recordedAt`, `entityKeys`, active `dimensions`, or active `identifiers`).
   - Attach the frozen list of omitted column names to the returned plan node via a `WeakMap<object, readonly string[]>` (`ROLLUP_OMITTED` in `src/sql.ts`, matching the `SOURCE_SETTINGS` / `UNSAFE_STATIC_KEY_NODES` pattern).
   - During Pass 1 binding (`src/bind.ts`) with advice enabled, emit `A-ROLLUP-DROPPED` once per plan node naming the omitted columns, so it surfaces in `rollup(...).advise()`, chained calls such as `rollup(...).sortBy(...).advise()`, and `collect().meta.advice`.
   - When `columns` is supplied explicitly, do not emit `A-ROLLUP-DROPPED` (explicitly naming an unroled column already throws `E-ROLE`).
2. **Improve the no-roles `E-ROLE` message (`src/model.ts`):**
   - List the input frame's columns lacking a measure role (excluding `by`, time column, and non-measure role columns, falling back to non-key columns without a measure role if empty).
   - Change the suggestion to `"Declare measure roles with withRoles({ measures }) or catalog annotations."` (removing `"or use summarize()"`).
3. **Clarify role propagation in spec and guide (`spec/spec.md` §4.3 / §8.1, `spec/data/docs.json`):**
   - State that `summarize()` stamps a measure role only when the source column or model measure declares one (plain `count()` gets none), and that `rollup()` carries up only columns with a measure role and advises `A-ROLLUP-DROPPED` on omitted numeric columns.

## Evidence

Verified by unit tests in `test/model.test.ts` (exact #599 reproduction, chained `sortBy().advise()`, exclusion of `by`/time/measure/non-measure-role columns, explicit `columns` suppression, no-roles error wording, and `collect().meta.advice`) and `test/guide.test.ts` (`summarize` / `rollup` docs and code counts), plus `spec`/`data`/`docs` gate checks.

## Consequences

- `rollup()` remains non-breaking for raw tables and existing queries that intentionally leave some numeric columns unroled, while surfacing silent omissions via `A-ROLLUP-DROPPED`.
- `A-ROLLUP-DROPPED` increases the documented error/advisory code count from 45 to 46.
- Whether `count()` should receive an automatic `additive` role from `summarize()` remains a separate decision because it would change the output columns of existing rollups.
