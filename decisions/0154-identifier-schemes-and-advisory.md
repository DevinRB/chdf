# 0154: Identifier Numbering Schemes and A-SCHEME-MISMATCH Advisory

- **Date:** 2026-12-15
- **Status:** Adopted
- **Issues:** Closes `#496`
- **Evidence:** `spec/contracts.ts`, `spec/spec.md` (§8, §8.1, §8.5, §13), `spec/data/errors.json`, `docs/limitations.md`, `src/load.ts`, `src/roles.ts`, `src/bind.ts`, `dogfood/queries.ts`, `test/roles.test.ts`, `test/advisories.test.ts`, `test/data.test.ts`, `test/m6.test.ts`, `npm run gates`

## Context

Tables frequently carry multiple identifier columns with the same physical ClickHouse type (e.g., `String` or `UInt64`) drawn from distinct numbering systems (`account_no` vs `supplier_ref` vs legacy IDs). Previously, `Roles` modeled `entityKeys` without identifying which numbering scheme each key belonged to, so accidental joins, equality comparisons, or unions across incompatible identifier schemes compiled silently with zero warnings.

## Decisions

1. **Extend `Roles` and `ScopedRoles` with optional `identifiers` (`spec/contracts.ts`):**
   - Add `export type IdentifierRole = { readonly scheme: string } | { readonly enabled: false };`
   - Add `readonly identifiers?: readonly (readonly [column: string, identifier: IdentifierRole])[];` to `Roles`, and add `col`-scoped `identifiers` alongside `dimensions` on `ScopedRoles<Col>`.
   - Validate in `src/load.ts` (`ROLE` and `apart()`) so `scheme` must be a non-empty UTF-8 string, `{ enabled: false }` and `{ scheme }` form an exact union, and duplicate column entries in `identifiers` fail (`withRoles`, `chdf pull --overlay`, `catalog({ roles })`, and `loadPlan`).
   - Like `tieBreakSeq` and `uniqueKeys`, identifier schemes are semantic human declarations and are never inferred from schemas (§8.5).

2. **Propagate `identifiers` across plan verbs (`src/roles.ts`):**
   - `select`, unchanged `assign`, `rename`, `drop`, and `nanToNull` preserve `identifiers` using `columnOf(expr, "any")` so `cast()` and `nanToNull()` carry schemes cleanly while arithmetic, string, or other computed transforms drop the column's scheme with a `RoleDrop`.
   - `groupBy().agg()` retains schemes on pass-through group keys and drops ungrouped columns with a `RoleDrop`.
   - `join` and `asofJoin` carry left and right non-key schemes under output names (`suffix`), dropping both sides' scheme on a join key with a `RoleDrop` when both sides declare differing schemes (`full` join keeps a key scheme only when both sides declare matching schemes); Pass 2 `canSemi` guards against rewriting `inner` joins whose right input declares `identifiers`.
   - `union` keeps a column's scheme only when every branch declares the exact same scheme on that column, dropping otherwise with a `RoleDrop`.

3. **Emit advisory `A-SCHEME-MISMATCH` (`spec/contracts.ts`, `spec/spec.md` §13, `spec/data/errors.json`, `src/bind.ts`):**
   - Add `"A-SCHEME-MISMATCH"` to `AdvisoryCode`, spec §13, and `spec/data/errors.json`.
   - Emit `A-SCHEME-MISMATCH` in `advise()` (never throwing compile errors and leaving compiled SQL/params unchanged, in line with "Only types close a domain") on:
     1. `join` / `asofJoin` equi-keys (`node.on`) whose left and right columns declare differing schemes,
     2. `EQ` / `NEQ` comparisons between two column expressions (unwrapping `cast` and `NAN_TO_NULL`, including single-frame expressions and cross-side `join.where`) whose declared schemes differ, and
     3. `union` aligned columns whose branches declare differing schemes.
   - Remain silent whenever either side has no declared scheme or retracted its scheme via `{ enabled: false }`.

## Consequences

- Joins, comparisons, and unions mixing incompatible declared identifier schemes surface `A-SCHEME-MISMATCH` offline via `advise()`, `chdf check`, and `SealManifest.governance.advisories`, without affecting SQL generation or breaking unannotated frames.
- Documentation site error generation builds `/errors/A-SCHEME-MISMATCH` cleanly alongside the other 42 error and advisory codes.
