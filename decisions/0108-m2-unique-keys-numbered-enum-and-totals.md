# 0108: M2 ergonomics — `Roles.uniqueKeys`, numbered `t.Enum` / `t.Enum8` / `t.Enum16`, and `laws` total row

- **Date:** 2026-12-04
- **Status:** Adopted
- **Issues:** #195 (`Roles.uniqueKeys` and `closing` join simplification), #211 (numbered `t.Enum` / `t.Enum8` / `t.Enum16`), #73 (`laws` total row via `union`)
- **Evidence:** ClickHouse `26.8.51.4` and `26.11.6.4` `Enum8`/`Enum16` canonicalization probes; `dogfood/tables.ts`, `dogfood/model.ts`, `dogfood/queries.ts`, `test/roles.test.ts`, `test/evidence.test.ts`, `test/engine.test.ts`, `test/dogfood.test.ts`

## Context

Dogfooding and M2 fixture development identified the final three M2 friction issues:

1. **#195 (`Roles.uniqueKeys`):** Tables whose `entityKeys` uniquely identify each row on their own (such as `chdf.issues` and `chdf.pulls` keyed by `number`) had no role to declare that uniqueness: `uniqueOrder` asserts uniqueness only of `(entityKeys, eventTime)` together. As a result, joins on `number` received `A-FANOUT` unless callers restated `expect: "m:1"` or added a manual `unique: ["number"]` workaround in `dogfood/model.ts`. Meanwhile, SYN1 (decision 0080) already shipped mapped-key joins (`on: { closes: "number" }`), so adding `uniqueKeys` completes #195 end to end.
2. **#211 (Numbered `t.Enum`, `t.Enum8`, `t.Enum16`):** `t.Enum(...labels)` numbered labels sequentially `1..n`, making hand-written `tableRef` schemas unable to match ClickHouse server enums with custom or negative numeric codes (such as `Enum8('b' = 1, 'a' = 2, 'c' = -3)` in `test/engine.test.ts` A17) or explicit `Enum16` width.
3. **#73 (`laws` total row):** The `laws` dogfood question reported per-milestone law counts without an overall total row. Now that `union()` (J3, #234) is built, `laws` can return the overall `"Total"` row directly from chdf.

## Findings

Probing ClickHouse `26.8.51.4` and `26.11.6.4` confirmed that `toTypeName(CAST('a', 'Enum8(\'b\' = 1, \'a\' = 2, \'c\' = -3)'))` canonicalizes members in ascending numeric code order (`Enum8('c' = -3, 'b' = 1, 'a' = 2)`), matching `spec/spec.md` §3.1 rule 4 and decision 0033 (`enumOf`). Sorting record entries by ascending integer code guarantees that `t.Enum({ b: 1, a: 2, c: -3 })` and `t.Enum({ c: -3, b: 1, a: 2 })` emit identical ClickHouse type text, IR, and `planHash` (L15).

## Decision

1. **`Roles.uniqueKeys?: boolean` and `LedgerSource` `"uniqueKeys"` (#195):**
   - Add `readonly uniqueKeys?: boolean` to `Roles` (`spec/contracts.ts`) and `"uniqueKeys"` to `LedgerSource`.
   - Declares that `entityKeys` alone uniquely identify a row (independent of `eventTime`). Declaring `uniqueKeys` without `entityKeys` fails with `E-TYPE`, and `uniqueKeys` is never inferred (§8.5).
   - Propagation (L12, §8.1): survives any verb that retains all `entityKeys` columns and cannot duplicate rows (including `filter`, `select`, `drop`, `rename`, `assign`, `sortBy`, `limit`, `limitBy`, `distinct`, `latestBy`, `groupBy().agg()` when all `entityKeys` are group keys, `semi`/`anti`/`asofJoin`, and `inner`/`left` joins whose right side has uniqueness evidence or `1:1`/`m:1`). Drops when `entityKeys` are dropped or reassigned via `withRoles` without re-declaring `uniqueKeys`, on row-duplicating joins, on `full` joins, and on `union`.
   - Uniqueness evidence (§8.4): when both `entityKeys` and `uniqueKeys: true` are annotated, `declared()` emits assumed uniqueness evidence on `entityKeys` with `source: "uniqueKeys"`, satisfying join fan-out checks (eliminating `A-FANOUT` and `createModel()`'s manual `unique` workaround), `latestBy` / `asofJoin` tie-breaking, `limitBy` total order, and `E-ORDER` checks.
   - Apply `uniqueKeys: true` to `issues` and `pulls` in `dogfood/tables.ts`, simplify `dogfood/model.ts` to `createModel(model)`, and simplify `closing` in `dogfood/queries.ts` to use mapped-key `on: { closes: "number" }` without left-side renaming or `expect: "m:1"` (projecting scalar columns on `issues` per decision 0051 / #194).
2. **Numbered `t.Enum`, `t.Enum8`, and `t.Enum16` (#211):**
   - Overload `TypeSpecs.Enum` to accept either variadic string labels (`t.Enum("a", "b")`) or a label-to-integer map (`t.Enum({ b: 1, a: 2, c: -3 })`, selecting `Enum8` if every code is in `[-128, 127]` and `Enum16` if in `[-32768, 32767]`).
   - Add `TypeSpecs.Enum8` and `TypeSpecs.Enum16` accepting either variadic labels or a `{ [label]: number }` map, enforcing 8-bit (`[-128, 127]`) or 16-bit (`[-32768, 32767]`) bounds respectively.
   - Validate non-empty members, string labels, integer codes in width range, and distinct numeric codes (`E-TYPE` otherwise); canonicalize by sorting entries in ascending numeric code order (`Enum8('c' = -3, 'b' = 1, 'a' = 2)`).
   - Update `test/engine.test.ts` A17 `orderedTable` to declare `t.Enum({ b: 1, a: 2, c: -3 })`.
3. **`laws` total row via `union()` (#73):**
   - Update the `laws` question in `dogfood/queries.ts` to union the per-milestone summary with a keyless total summary carrying `"Total"` and sort deterministically via an explicit sort key so `"Total"` always renders last.

## Consequences

- `Roles`, `LedgerSource`, `TypeSpecs`, `spec/spec.md`, `spec/data/verbs.json`, `spec/data/signatures.json`, `dogfood/catalog.json`, `dogfood/catalog.d.ts`, and `dogfood/golden/` update in the same PR.
- Closes #73, #195, and #211.
