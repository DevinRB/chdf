# 0123: Financial Packs Specification & Phased Roadmap (`qf`, `macro`, `futures`)

2026-12-08 · accepted

## Context

`@chdf/chdf/packs/qf` (decisions 0113, 0115) established the optional subpath pack pattern: pure, eager expansion to core `chdf` IR nodes with `0 B` overhead in `@chdf/chdf` and `@chdf/chdf/sealed`, zero runtime dependencies, linear-AST root solving (`L13`), and causal proof checking (`S1`, `S17`). Expanding financial coverage across macro-fundamentals, debt cycles, fixed income, credit, and commodities/futures requires clear pack boundaries by data shape so each pack stays cohesive, tree-shakeable, and aligned with `chdf`'s role and causality invariants.

## Decisions

1. **Companion specification (`spec/financial-packs.md`):** Document the normative formulas, causal/role invariants, out-of-SQL boundaries, phased execution plan, and primary citations (macro/debt-cycle research, CME Group rates & commodities methodologies, BIS/IMF/Fed/FRBNY/NBER papers) in `spec/financial-packs.md`, cross-referenced from `spec/spec.md` §3.2.
2. **Three-pack architecture by data shape:**
   - **Phase 1 — Extend `@chdf/chdf/packs/qf`:** Fixed-income pricing, YTM (`solveRoot`), duration/DV01/convexity (`diff`), curve spreads/carry-rolldown, credit triangle, CDS basis, DTS, Z-spread, Merton structural credit, and causal risk-targeted portfolio / rolling-beta / Sortino / Calmar / IR primitives.
   - **Phase 2 — New `@chdf/chdf/packs/macro` pack:** Bitemporal point-in-time vintage alignment (`vintageAsOf`), growth × inflation surprise & 4-quadrant regimes, debt dynamics ($r - g$ snowball), amortizing DSR, maturity wall, corporate credit fundamentals, Fisher/breakeven/forward inflation, FOMC policy-move odds, FX carry/PPP, and snapshot/flow/ratio role presets.
   - **Phase 3 — New `@chdf/chdf/packs/futures` pack:** Multi-expiry futures curves (roll yield, convenience yield, calendar/butterfly spreads), causal continuous return stitching & attribution, CME commodity product spreads (crack, soybean crush/oilshare, cattle crush, spark/dark), CME SOFR & Treasury futures basis/IRR/CTD, physical basis, causal seasonality, and CFTC COT positioning index.
3. **Out-of-SQL boundary:** Large-$N$ covariance QP/ERC optimization, state-space Kalman term-premium estimation, and irregular variable-schedule curve bootstraps remain outside in-SQL lowering; packs compute sufficient statistics in ClickHouse for `toLocal()` or external solvers.

## Consequences

- `spec/financial-packs.md` is added and cross-referenced in `spec/spec.md` §3.2.
- Phases 1, 2, and 3 will each ship as dedicated PRs with their own decision records (`0124`, `0125`, `0126`), ClickHouse-verified test suites, packaging verification (`test/pack.test.ts`), and `0 B` core bundle impact.
