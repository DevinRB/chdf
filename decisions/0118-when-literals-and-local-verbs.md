# 0118 — Bare JavaScript literals in `when()` and expanded `toLocal()` verbs

**Status:** Accepted
**Date:** 2026-12-07
**Issues:** #356, #357

## Context

Two recurring friction items surfaced during real-world authoring and dogfooding:

1. **`when()` branch boilerplate (#356):** Writing conditional labels such as `when([[r.state.eq("open"), "active"]], "done")` failed with `E-TYPE` because `when()` accepted bare JavaScript literals only in `otherwise`, forcing `lit("active", t.String)` in every branch (even though `docs.json` examples naturally wrote bare string outcomes).
2. **Narrow local execution & terse cross-frame `E-NAME` diagnostics (#357):**
   - When a column reference from frame A was reused on frame B with no close typo match, `E-NAME` reported only that the column did not exist without showing available columns or noting cross-frame misuse.
   - `toLocal(table)` supported only `filter`, `select`, `sortBy`, `head`, and `groupBy().agg()`, forcing a server round-trip even for simple in-memory `assign`, `drop`, `rename`, `distinct`, `limit` (with `offset`), or `join`/`leftJoin` over already-fetched tables.

## Decision

1. **Allow bare JavaScript literal outcomes in `when()` branches and `otherwise`:**
   - When at least one branch or `otherwise` is a typed row `Expr<T>`, bare JS literal outcomes inherit that peer's exact type (`S23`, validated via `lit(value, peerRt)`).
   - When all outcomes are bare JS literals (with optional `null` / omitted `otherwise`), `when()` infers a single homogeneous type matching static and runtime JavaScript representations (`L5`):
     - `string` → `String` (`TStr`)
     - `boolean` → `Bool` (`TBool`)
     - `number` → `Float64` (`TFloat`)
     - `bigint` → `Int64` (`TInt<64, true>`, widening to `UInt64`/`Int256` if outside signed 64-bit range)
     - `Date` → `DateTime64(3, 'UTC')` (`TTime`)
   - Mixed incompatible bare literals (e.g., `string` paired with `number`) and all-null outcomes remain `E-TYPE`. Callers needing exact narrower integer or decimal widths continue to use `lit(value, type)`.
   - All outcomes still lower to standard `case` + typed `lit` IR nodes (zero new IR node kinds, zero change to `canonicalize` / `toSource`).
2. **Improve cross-frame `E-NAME` suggestions in `src/bind.ts`:**
   - Include a compact preview of available columns on the frame alongside `nearest()` matches, and hint about using the frame's callback parameter when no close column name matches.
3. **Expand `LocalFrame<S>` in `spec/contracts.ts`, `spec/spec.md` §5.7 & §13, and `src/local.ts`:**
   - Add `assign`, `drop`, `rename`, `distinct`, `limit(n, { offset })`, `join` (`"inner" | "left" | "semi" | "anti"`), and `leftJoin` with ClickHouse S5/S6/S9 parity, and keep the §13 `E-UNSUPPORTED-LOCAL` fix copy in sync.

## Consequences

- `when([[r.state.eq("open"), "active"]], "done")` works out of the box with exact static inference and zero SQL change.
- `LocalFrame` covers the everyday client-side table manipulation pipeline (`filter`, `assign`, `select`, `drop`, `rename`, `distinct`, `sortBy`, `limit`, `head`, `groupBy().agg()`, `join`, `leftJoin`) while remaining pure, synchronous (`L10`), zero-dependency, and parity-tested against ClickHouse.
- `dogfood/golden/surface.txt` gains the 7 new `LocalFrame.*` methods (all `built`).
