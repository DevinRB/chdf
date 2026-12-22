# 0191. Ergonomic `Roles` input, multi-law `expect()`, dynamic `law.in()`, `tableRef` & `Catalog.table` shorthand, and `.text` summaries on `advise()` / `checkCausal()`

**Status:** Accepted  
**Date:** 2026-12-22  
**Related:** #577, decisions 0047, 0049, 0085, 0099, 0159, 0179, 0182, 0183, 0186  
**Authority:** `spec/spec.md` (§4.1, §8, §8.2, §8.3, §13), `spec/contracts.ts`, `LAWS.md` (L1, L2, L8, L10, L11, L12, L15)

## Context

An everyday-ergonomics audit (Wave 3, Issue #577) identified recurring verbosity and friction across semantic roles, structural law declarations, catalog/offline table references, and static inspection outputs — all solvable cleanly in builder/input normalization and presentation with **zero IR changes**:

1. **Verbose `Roles` input:** Declaring roles in `withRoles()`, `catalog(..., { roles })`, `Catalog.annotate()`, `connect(..., { roles })`, and `ModelOverlay` required canonical IR nanosecond structs (`{ kind: "fixed", ns: "900000000000" }` instead of `"15m"`), nested 2-tuple arrays (`[["qty", { kind: "additive" }]]`, `[["cusip", { scheme: "cusip" }]]`), and `{ column: "ingested_at" }` wrappers for simple `knownAt`/`recordedAt` timestamps.
2. **One-at-a-time `expect()`:** Asserting multiple invariants on a `Frame` or `LocalFrame` required chaining `.expect(law.unique("id")).expect(law.notNull("ts"))` instead of `.expect([law.unique("id"), law.notNull("ts")])` or variadic `.expect(law.unique("id"), law.notNull("ts"))`.
3. **Tuple-cast friction on `law.in()`:** `law.in(col, values)` typed `values` as `readonly [LawInInput, ...LawInInput[]]`, forcing `as const` or non-empty tuple casts on ordinary `string[]` / `number[]` arrays even though runtime validation already rejects empty arrays with `E-TYPE`.
4. **Table reference and catalog lookup verbosity:** `tableRef` required two separate name strings (`tableRef("analytics", "events", cols)`) and chaining `.withRoles(...)` separately rather than supporting `tableRef("analytics.events", cols, { roles })`; meanwhile `Catalog.table(...)` lacked a single-string `"db.table"` shorthand and widened to `TableHandle` even when called with known literal names on a typed `Catalog<C>`.
5. **Inspection ergonomics on `advise()` and `checkCausal()`:** Unlike `frame.info()`, `catalog.info()`, and `conn.doctor()`, neither `frame.advise()` nor `frame.checkCausal()` exposed a human-readable `.text` summary (or Node `util.inspect.custom` printer). In addition, `checkCausal()` silently ignored catalog-inferred `eventTime` roles per §8.5 without hinting that `eventTime` was inferred rather than annotated.

## Decision

All five improvements normalize cleanly into the existing canonical IR and preserve byte-for-byte `toIR()`, `canonicalize()`, `planHash()`, `toSource()`, and compiled SQL identity:

1. **Ergonomic `Roles` input (`ScopedRoles<Col>`, `RoleOverlayInput`):**
   - Keep canonical IR `Roles` and `RoleOverlay` unchanged; `loadPlan()` and `CatalogSnapshot` remain strictly canonical.
   - Add `IdentifierRoleInput = IdentifierRole | string`, `ClockRoleInput<Col>`, `ValidIntervalInput<Col>`, and `RoleOverlayInput` (`{ database, table, roles: ScopedRoles<string> }`) in `spec/contracts.ts`.
   - Extend `ScopedRoles<Col>` to accept:
     - `FixedDurationInput` strings/tuples alongside `FixedDuration` for `assumedLag` and `lateness`, and `DurationInput` alongside `Duration` for `knownAt.offset`, `recordedAt.offset`, and `validInterval.step`;
     - bare column strings `Col` alongside `{ column, offset?, collapsed? }` for `knownAt` and `recordedAt`;
     - plain record maps `{ readonly [K in Col]?: ... }` alongside 2-tuple arrays for `measures`, `dimensions`, and `identifiers`, plus bare scheme strings (`{ cusip: "cusip" }` or `[["cusip", "cusip"]]`) for `identifiers`.
   - Keep `ScopedRoles<Col>` strict so unknown column keys in record maps, tuples, and bare clock strings fail at compile time while preserving `ScopedRoles<never>` assignability for domain-pack role factories and updating `WithRoleHints<S, R>` to extract dimension hints from both tuple arrays and record maps.
   - Normalize ergonomic inputs safely (reading only own data properties with prototype/size guards) inside `readRoles()` and `readOverlays()` before running the canonical `walk()` validator, covering `Frame.withRoles()`, `tableRef(..., { roles })`, `catalog(..., { roles })`, `Catalog.annotate()`, `connect(..., { roles })`, `LocalConnection.annotate()`, `parseOverlay()`, and `createModel()`.
2. **Multi-law `expect()` on `Frame`, `LocalFrame`, and `UnopenedTable`:**
   - Extend `Frame.expect` and `LocalFrame.expect` to accept a single `LawSpec`, a non-empty `readonly LawSpec[]` with optional `ExpectOptions`, or variadic `(law1, law2, ..., options?)` laws.
   - Merge all laws into the same canonical deduplicated, canonically ordered `expect` plan node on `Frame` (and apply sequentially on `LocalFrame`), throwing `E-TYPE` on empty arrays, zero arguments, or unknown option keys. `UnopenedTable` continues trapping `expect()` with `E-UNOPENED`.
3. **Dynamic `law.in(col, values)` arrays:**
   - Widen `law.in` `values` in `spec/contracts.ts` from `readonly [LawInInput, ...LawInInput[]]` to `readonly LawInInput[]`, keeping strict runtime validation for non-empty arrays and valid member values (`E-TYPE`).
4. **`tableRef` shorthand + inline `{ roles }`, and typed `Catalog.table("db.table")`:**
   - Export `QualifiedTableName = \`${string}.${string}\`` and `TableRefOptions<Col> = { readonly roles?: ScopedRoles<Col> }`, supporting both `tableRef("db.table", columns?, options?)` and `tableRef("db", "table", columns?, options?)`. Inline `options.roles` delegates to `.withRoles(options.roles)` (preserving `WithRoleHints` statically and identical `annotate(scan)` IR at runtime).
   - Add single-string `"db.table"` and two-argument `(database, table)` overloads to `Catalog.table` (inherited by `Connection` and `LocalConnection`) using lazy `LookupQualifiedTable<C, Q>` / `LookupCatalogTable<C, D, T>` conditional lookup types that resolve known literal table names to `CatalogTable<C[D][T]>` with O(1) instantiation cost on wide catalogs while falling back to `TableHandle` for dynamic or unopened tables.
5. **Human-readable `.text` summaries on `advise()` and `checkCausal()`:**
   - Export `AdvisoryList = readonly Advisory[] & { readonly text: string }` as the return type of `Frame.advise()`. Attach `.text` as a frozen **non-enumerable** property (alongside `util.inspect.custom`) so `Array.isArray()`, `JSON.stringify()`, and strict `assert.deepEqual(frame.advise(), [])` remain completely unchanged.
   - Add `readonly text: string` (and `util.inspect.custom`) to `CausalCertificate` (matching `FrameInfo`, `CatalogInfo`, and `DoctorReport`).
   - When `checkCausal()` encounters an `eventTime` role that is `inferred` rather than explicitly annotated (and not covered by explicit `asOf`), keep §8.5 semantics unchanged (`inferred` roles never count as assumptions or certify causality) while surfacing a clear hint in `certificate.text` (and parenthetically in "no annotated eventTime" join violations) guiding the caller to declare `.withRoles({ eventTime })` or pass `{ asOf }`.

## Consequences

- Callers write concise, idiomatic `withRoles`, `tableRef`, `Catalog.table`, `expect`, and `law.in` chains while producing byte-identical canonical IR, `planHash`, canonical source, and SQL.
- `loadPlan()` and `CatalogSnapshot` remain strictly canonical with zero IR schema change and zero impact on `chdf/sealed` isolation or `BUDGETS.md` ceilings.
- `frame.advise().text` and `frame.checkCausal().text` provide immediate console/notebook readability and actionable inferred-`eventTime` guidance without altering existing array/JSON serialization or §8.5 causal soundness.
