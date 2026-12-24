# Decision 0194: Join `validate: true` Checks the Side(s) Named by `expect`

- **Date:** 2026-12-23
- **Status:** Accepted
- **Related:** Issue #594
- **Authority:** `spec/spec.md` (S7, §8.1, §8.4), `LAWS.md`

## Context

Issue #594 found that `join(..., { expect, validate: true })` always emitted a single uniqueness check on the right side regardless of `expect`, while `src/evidence.ts` suppressed the `joinExpect` assumption whenever `validate` was set and `src/roles.ts` kept left/right additive roles based on `expect`. As a result:

1. A false `expect: "1:1", validate: true` join passed whenever the right side was unique, even when the left side had duplicate keys, inflating totals on right-side additive measures with an empty ledger.
2. A true `expect: "1:m", validate: true` join was erroneously refused with `E-LAW` because the right side (expected to have multiple rows per key) was checked instead of the left side.
3. Four call sites treated `node.validate` unconditionally as "the right side is unique" (`src/frame.ts`, `src/causal.ts`, `src/evidence.ts`, and `src/bind.ts`).
4. `spec/spec.md` contradicted itself between S7 (referencing pandas' `validate=`) and §8.4 ("for the right side's keys").

## Decision

Check the side(s) that `expect` claims are unique when `validate: true`:

| `expect` | Runtime uniqueness check(s) |
| :-- | :-- |
| `"m:1"`, `"m:m"` (default) | right side |
| `"1:m"` | left side |
| `"1:1"` | both left and right sides |

Specifically:

1. **Pending checks & `A-FANOUT` (`src/bind.ts`):** Define `validatesLeft = node.validate && (node.expect === "1:1" || node.expect === "1:m")` and `validatesRight = node.validate && node.expect !== "1:m"`. Push uniqueness checks for `node.left` when `validatesLeft` and for `node.right` when `validatesRight` (using `node.on`, which already matches both sides' names after mapped-key renaming in `src/frame.ts`). Suppress `A-FANOUT` only when `validatesRight` (so `expect: "1:m", validate: true` still emits `A-FANOUT` unless the right side otherwise has uniqueness evidence).
2. **Right-side uniqueness sites:** Exclude `node.expect === "1:m"` from treating `node.validate` as right-side uniqueness in `src/frame.ts` (`once` for role propagation), `src/causal.ts` (`once` for left-row-preserving taint scoping), `src/evidence.ts` (`once()` checked strength), and `src/bind.ts` (`canSemi` rewrite).
3. **Full-join left-side uniqueness (`src/evidence.ts`):** Give `lStated` `"checked"` strength when `node.validate` is true for `"1:1"` or `"1:m"` (instead of always `"assumed"`).
4. **Spec alignment (`spec/spec.md`):** Align S7 and §8.4 so both state that `validate: true` checks the right side for `"m:1"`/`"m:m"`, the left side for `"1:m"`, and both sides for `"1:1"`.

## Evidence

Verified by unit tests in `test/join.test.ts` and `test/evidence.test.ts` (offline SQL checks, `A-FANOUT`, roles, ledger, and full-join/canSemi behavior) and live execution tests in `test/engine.test.ts` against ClickHouse 26.8 (`:28123`) and 26.12 (`:28141`) under default and JIT (`min_count_to_compile_expression=0`) settings.

## Consequences

- False `1:1` and `1:m` claims with `validate: true` are now refused with `E-LAW` before execution.
- True `1:m` joins with `validate: true` now execute, emit `A-FANOUT` when the right side lacks uniqueness evidence, keep right-side additive roles, and drop left-side additive roles.
- Validated `1:1` joins now run two check queries (one per side) instead of one; `m:1` and `m:m` behavior is unchanged.
