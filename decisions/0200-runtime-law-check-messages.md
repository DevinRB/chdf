# Decision 0200: Runtime Law Check and Join Validation Failure Messages

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #601, Decision 0194
- **Authority:** `spec/contracts.ts` (`CompiledQuery["checks"]`), `spec/spec.md` (S7, §8.3, §8.4, §13), `LAWS.md`

## Context

Issue #601 found two defects in `E-LAW` errors raised when a runtime law check fails:

1. `runChecks` in `src/connect.ts` (two sites) and `case "expect"` in `src/local.ts` (seven sites) called `fail("E-LAW", ...)` without an explicit `suggestion`. As a result, `ChdfError` fell back to the default `E-LAW` fix in `spec/data/fixes.json`:
   `"Provide evidence that proves the law, or pass { check: true } or { assume: true } to expect()."`
   That advice fits an unproved law at compile time, not a law that was just checked against the data and found false — following `{ assume: true }` would hide the violating rows.
2. `CompiledCheck` / `CompiledQuery["checks"]` carried only `{ law, sql, params }`, so `runChecks` could not distinguish a `join(..., { validate: true })` check from an `expect(..., { check: true })` check, nor name which side of the join had duplicate keys.

## Decision

1. **Optional `join` metadata on compiled checks (`spec/contracts.ts`, `src/sql.ts`, `src/bind.ts`):**
   Add an optional `readonly join?: { readonly side: "left" | "right"; readonly keys: readonly string[] }` property to `PendingCheckSpec`, `CompiledCheck`, and `CompiledQuery["checks"][number]`.
   - `src/bind.ts` populates `join: Object.freeze({ side, keys: Object.freeze([...node.on]) })` for both `validatesLeft` and `validatesRight` checks emitted by `join(..., { validate: true })`.
   - `compileChecks` carries `...(spec.join ? { join: spec.join } : {})` onto each frozen `CompiledCheck` so non-join `expect` checks remain unchanged in shape.
2. **Accurate runtime check failure messages and suggestions (`src/connect.ts`, `src/local.ts`):**
   - When `chk.join` is present, `runChecks` throws `E-LAW` with:
     - message: `Runtime check failed: the <side> side of the join on <keys> has duplicate keys (violates <law>).`
     - suggestion: `Deduplicate or filter the violating side before joining, or relax the join expect/validate claim.`
   - When `chk.join` is absent (`expect(..., { check: true })`), `runChecks` and `LocalFrame`'s `case "expect"` throw `E-LAW` with:
     - message: `Runtime check failed: data violates <law>.`
     - suggestion: `Correct or filter the rows that violate the law, or remove the claim if it does not hold on this data.`
3. **Keep default `E-LAW` fix unchanged (`spec/data/errors.json`, `spec/data/fixes.json`):**
   Compile-time refusals for unproved `expect(law)` calls continue to use the standard suggestion mentioning `{ check: true }` and `{ assume: true }`.

## Evidence

Verified by unit tests in `test/join.test.ts`, `test/terminals.test.ts`, and `test/local.test.ts`, plus live execution tests in `test/engine.test.ts` against ClickHouse 26.8 (`:28123`) and 26.12 (`:28141`) under default and JIT (`min_count_to_compile_expression=0`) settings.

## Consequences

- Failed runtime checks on both connections and `LocalFrame` no longer tell callers to pass `{ check: true }` or `{ assume: true }`.
- Failed `join(..., { validate: true })` checks identify the join, its normalized key column(s), and which side (`left` or `right`) contains duplicate keys.
- `CompiledQuery["checks"]` gains an optional `join` field on join-validation entries; existing `expect` check entries are unchanged.
