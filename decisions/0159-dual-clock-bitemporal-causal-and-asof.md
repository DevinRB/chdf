# 0159: Dual-Clock Bitemporal Support (`knownAt` + `recordedAt`) in `checkCausal()`, `asofJoin()`, `join()`, and `toLocal()`

- **Date:** 2026-12-16
- **Status:** Adopted
- **Issues:** Closes `#512`
- **Evidence:** `spec/contracts.ts`, `spec/spec.md` (§5.7, §8, §8.1, §8.2, §8.3, §17), `src/roles.ts`, `src/causal.ts`, `src/evidence.ts`, `src/frame.ts`, `src/load.ts`, `src/bind.ts`, `src/sql.ts`, `src/local.ts`, `src/rewrite.ts`, `src/info.ts`, `test/causal.test.ts`, `test/roles.test.ts`, `test/engine.test.ts`, `test/local.test.ts`, `test/reference.ts`, ClickHouse `26.8.51.4`, `26.11.6.4`, and `chdb`

## Context

In institutional bitemporal ClickHouse tables, rows carry two orthogonal audit clocks alongside `eventTime` (`as_of_date`):
- `knownAt` (`knowable_at`): business-knowledge clock — when the underlying fact became knowable in the domain.
- `recordedAt` (`recorded_at` / `ingested_at`): system-recording clock — when the row landed in storage.

Modeling only `knownAt` left historical snapshot backfills ambiguous: either pipelines missed recording-time look-ahead/restatements under point-in-time replay, or applying a naive `ingested_at` filter dropped backfilled historical rows whose `knowable_at` preceded `as_of_date`.

## Decisions

1. **`Roles.recordedAt` and L12 Propagation (`spec/contracts.ts`, `src/roles.ts`, `src/info.ts`, `src/frame.ts`, `src/sql.ts`):**
   - Extend `Roles` with `recordedAt?: { column: string; offset?: Duration; collapsed?: true }` (never auto-inferred, matching `knownAt`) and add `"recordedAt"` to `FieldRole` (`rolesOf()`).
   - Propagate `recordedAt` independently and symmetrically with `knownAt` across every verb in `src/roles.ts` with independent boundedness (`boundedRecorded`) and folding (`foldedRecorded`) tracking; `resample()` retains an existing `recordedAt` only when projected as a group key or unfiltered `max(recordedAt)` and never synthesizes a synthetic recording clock.
   - Add `recordedAt?: "later"` to `LeftJoinOptions` / `JoinOptions` and `recordedAt?: readonly [Ident, Ident]` to `PlanNode` `"join"`, writing the later non-NULL timestamp into the left side's `recordedAt` column for `inner` / `left` joins (keeping the left timestamp on unmatched `left` rows) while preserving the role.

2. **Dual-Clock `checkCausal()` and `law.causal()` (`spec/contracts.ts`, `src/causal.ts`, `src/evidence.ts`, `src/load.ts`, `src/seal.ts`, `src/expr.ts`):**
   - Extend `CausalCheckOptions`, `law.causal()`, and `Law` (`kind: "causal"`) with optional `recordedAsOf?: Col` and `vintagePolicy?: "strict" | "allowBackfill"` (default `"strict"`, canonically omitted in IR/hashes).
   - Under `"strict"`, joins and `latestBy()` / `FINAL` / `withRoles({ collapsed: true })` verify BOTH clocks when `recordedAt` is annotated: business knowledge `right.knownAt <= left.asOf` AND system recording `right.recordedAt <= left.recordedAsOf` (where `left.recordedAsOf` defaults to `recordedAsOf`, else left's annotated `recordedAt`, else `left.asOf`, or a static upper-bound filter / `asofJoin` recording cutoff). Single-clock plans with no `recordedAt` role behave identically to before.
   - Under `"allowBackfill"`, business knowledge `knownAt <= asOf` remains strictly enforced (never permitting domain look-ahead), `recordedAt` is permitted to exceed `asOf`, and an audited assumption is recorded both in `CausalCertificate.assumptions` and in `frame.ledger().entries` (`verdict: "assumed"`, `source: "vintagePolicy"` — added to `LedgerSource`).

3. **Dual-Clock `asofJoin()` and `toLocal()` Parity (`spec/contracts.ts`, `src/frame.ts`, `src/bind.ts`, `src/sql.ts`, `src/local.ts`, `src/rewrite.ts`, `test/reference.ts`):**
   - Extend `AsofOptions` and `PlanNode` `"asofJoin"` with `recordedAt`: either a fixed/parameterized right cutoff `{ right, cutoff, allowExact? }` or a column pair `[leftRecordedAt, rightRecordedAt]` / `{ left, right, allowExact? }`.
   - Cutoff mode pushes `right[rRec] <= cutoff` (or `<` when `allowExact: false`) directly into the right input before the join, preserving ClickHouse's native `ASOF JOIN` fast path and partition pruning.
   - Column-pair mode `[lRec, rRec]` lowers in ClickHouse to a row-numbered left stage (`row_number() OVER ()`) joined (`ALL LEFT JOIN` / `ALL INNER JOIN`) on `on` keys with `GROUP BY _chdf_lid` + `argMaxIf`/`argMinIf` selecting the winning candidate matching both the business `time` inequality and `r[rRec] <= l[lRec]` BEFORE tie-breaking (S10) and post-match `tolerance` / `validateMatch` — supporting bitemporal SCD-2 revisions at identical `(on, time)` across all `join_algorithm`, `join_use_nulls`, `aggregate_functions_null_for_empty`, and JIT compilation settings on ClickHouse `26.8` and `26.11`.
   - Implement `asofJoin()` (including dual-clock `recordedAt` cutoff/pair guards) on `LocalFrame` / `toLocal()` with exact parity against `test/reference.ts` and ClickHouse.

## Consequences

- Existing single-clock plans keep byte-identical IR, `planHash`, and SQL.
- Institutional bitemporal joins, point-in-time checks, and audited backfill workflows certify cleanly offline via `checkCausal()`, `law.causal()`, `seal()`, and `ledger()`.
- `LocalFrame` grows by 1 member (`400` -> `401` built contract members in `dogfood/golden/surface.txt`).
