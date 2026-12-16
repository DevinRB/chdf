# 0161: Nominal Entity-ID Branding, Concordance Bridges, and Column Domain/Regex Contracts

- **Date:** 2026-12-16
- **Status:** Adopted
- **Issues:** Closes `#513` (extends ADR `0154`)
- **Evidence:** `spec/contracts.ts`, `spec/contracts.test-d.ts`, `spec/spec.md` (§4.2, §8.1, §8.3, §8.5, §13), `spec/data/errors.json`, `spec/data/docs.json`, `src/types.ts`, `src/pull.ts`, `src/catalog.ts`, `src/infer.ts`, `src/info.ts`, `src/roles.ts`, `src/load.ts`, `src/expr.ts`, `src/evidence.ts`, `src/frame.ts`, `src/sql.ts`, `src/bind.ts`, `src/local.ts`, `dogfood/queries.ts`, `npm run gates`

## Context

Financial and entity-linked ClickHouse schemas routinely distinguish multiple logically distinct string identifiers (e.g., `fund_pretium_id` vs `entity_pretium_id` vs raw external codes `fund_code`) and constrain rates/codes via ClickHouse `CHECK` expressions such as `CHECK match(fund_pretium_id, '^fund:[a-z0-9_.-]+$')` and `CHECK all_in_rate_decimal > 0 AND all_in_rate_decimal <= 0.25`.

Previously:
1. All `String` columns shared identical static TypeScript types (`TStr<Hint>`), so joining or comparing `fund_pretium_id` with `entity_pretium_id` or raw `fund_code` passed `tsc` silently.
2. ADR `0154` kept `A-SCHEME-MISMATCH` silent whenever one side lacked a declared identifier scheme, missing accidental joins/comparisons between branded IDs and unbranded raw columns, and provided no bridge exemption for identity concordance tables.
3. Strict numeric bounds (`>` / `<`) on `Float`/`Decimal` `CHECK` constraints were dropped by `beside()`, `match(col, 'regex')` `CHECK` constraints were unrecognized, `A-VALUE-OUTSIDE` only inspected `domain.list`, and `expect()` / `law.*` had no range or regex contracts.

## Decisions

1. **Nominal entity-ID branding on `TStr<Hint, Brand>` (`spec/contracts.ts`, `src/types.ts`, `src/pull.ts`, `src/frame.ts`):**
   - Extend `TStr<Hint extends string = string, Brand extends string = "">` with a phantom `readonly brand: Brand`. Default `""` keeps all existing unbranded `TStr` / `TStr<Hint>` columns unchanged; `"*"` represents a concordance bridge string compatible with any branded or unbranded string; named schemes (e.g. `"fund_pretium_id"`) reject equality/membership (`eq`, `ne`, `isIn`, `join`, `leftJoin`, `semiJoin`, `antiJoin`, `asofJoin`) against differently branded OR unbranded (`""`) columns at TypeScript compile time.
   - Add `t.Brand(scheme)` (`TypeSpecs.Brand`) for manual schemas and emit `TStr<Hint, Brand>` in `chdf pull` `typesOf()` for declared or inferred identifier schemes (and `"*"` for `concordance: true` tables). Calling `.cast(t.String)` explicitly unbrands back to `TStr`.
   - `withRoles({ identifiers })` preserves existing TypeScript type stability (`spec/contracts.test-d.ts`), whereas `withRoles({ concordance: true })` narrows unbranded `""` `TStr` columns to `"*"`.

2. **Concordance opt-out and strengthened `A-SCHEME-MISMATCH` (`spec/contracts.ts`, `src/roles.ts`, `src/load.ts`, `src/bind.ts`, `src/infer.ts`):**
   - Add `Roles.concordance?: boolean` (validated by `loadPlan` and `withRoles`, persisted by `roles.ts` across row-preserving verbs and `semi`/`anti` joins, dropped on non-semi/anti joins and aggregations, and kept on `union` iff all inputs have `concordance: true`).
   - Evolve ADR `0154`: `A-SCHEME-MISMATCH` now fires in `advise()` not only when two differing declared schemes meet in joins or `=`/`!=` column comparisons, but also when a branded column directly joins or compares against an unbranded column (`undefined`), unless either side carries `concordance: true`.
   - Recognize `CHECK match(col, 'pattern')` in `src/pull.ts` as `Domain.pattern` (`{ standing: "declared", regex, sources }`) and infer single-prefix identifier schemes (`^\^([A-Za-z][A-Za-z0-9_-]*):`) into `roles.inferred.identifiers` in `src/infer.ts` (explicit annotations override).

3. **Exclusive range bounds, regex domain checks, `col.matches()`, `law.between`, `law.matches`, and `LocalFrame.expect` (`spec/contracts.ts`, `src/pull.ts`, `src/expr.ts`, `src/evidence.ts`, `src/bind.ts`, `src/local.ts`):**
   - Extend `Domain.range` with optional `minExclusive` / `maxExclusive` so strict bounds (`>` / `<`) on `Float`/`Decimal`/`DateTime` are retained without mutating integer/date `beside()` stepping.
   - Extend `A-VALUE-OUTSIDE` in `src/bind.ts` (`advise()`) to validate literals and bound parameters against `domain.range` (respecting `minExclusive`/`maxExclusive`) and `domain.pattern` (safely catching RE2-only syntax via `compileSafeRegex`).
   - Add `StringAccessors.matches(pattern)` delegating directly to `"str.match"` (zero new IR nodes), and add `law.between(column, min, max, options?)` and `law.matches(column, pattern)` across `Frame.expect` and `LocalFrame.expect`:
     - Proven statically only by upstream `filter()` steps in `src/evidence.ts` (never by unverified ClickHouse `CHECK` constraints, §4.2).
     - Enforced at runtime under `{ check: true }` via L8-parameterized ClickHouse check queries (`src/bind.ts`) and exact in-memory checks (`src/local.ts`, including `NaN` rejection on floats and `NULL` exclusion).

## Consequences

- Entity-ID mixups (`fund_pretium_id` vs `entity_pretium_id` or raw codes) fail immediately in TypeScript when typed via `t.Brand(...)` or `typesOf()`, and emit `A-SCHEME-MISMATCH` at `advise()` time unless routed through a declared `concordance: true` bridge.
- Existing ADR `0154` tests in `test/advisories.test.ts` that previously asserted branded-vs-unbranded comparisons stayed silent are updated to reflect the stronger safety check and verify `concordance: true` suppression.
- `LocalFrame.expect` brings parity with `Frame.expect` for `unique`, `notNull`, `between`, and `matches` laws (`law.causal` remains server-catalog-only with `E-UNSUPPORTED-LOCAL`).
