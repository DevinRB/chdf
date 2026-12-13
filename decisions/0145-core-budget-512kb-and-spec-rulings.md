# 0145: Owner Rulings — 512 KB Core Ceiling, `core.typical.gzip`, Strike Pandas Parity Claim, and Beta Release Policy (Wave F1)

- **Date:** 2026-12-13
- **Status:** Adopted (owner rulings)
- **Issues:** Closes #461, #463, #466
- **Evidence:** `BUDGETS.md`, `tools/budgets.ts`, `test/budgets.test.ts`, `spec/spec.md` (§3.2, §7, §14), `README.md`, `.github/workflows/release.yml`, `test/reference.ts`, `tools/conformance.ts`, `node tools/build.ts --verify`, `npm run gates`.

## Context

Three owner rulings were needed ahead of Wave F (`#457`) and continued `0.3.0-beta.*` releases:

1. **Core bundle ceiling vs. subpath split (`#463`):** Full `core.gzip` (`src/index.ts`) reached 249,392 B against the 256,000 B `core.gzip.max` ceiling after six prior ceiling raises. Splitting folded helpers (`toLocal` −21.3 kB, `model` −19.2 kB, `source` −6.6 kB) back out of core would break imports introduced in decision 0097, even though downstream bundlers already tree-shake unused folded modules down to ~194.7 kB gzip for typical application imports.
2. **Unimplemented pandas-parity claim (`#466`):** `spec/spec.md` §7 (line 648) and §14 (line 1232) claimed a "CI pandas parity script" checking the §7 pandas comparison column against live pandas. No such script exists under `tools/`, `test/`, or `.github/workflows/`; actual behavioral verification is carried out by owner-reviewed fixtures, the TypeScript reference interpreter (`test/reference.ts`), and the 24-cell ClickHouse server conformance matrix (`tools/conformance.ts`). Because the spec outranks the implementation (`AGENTS.md`), the claim had to be struck by decision record.
3. **npm dist-tag and release cadence (`#461`):** `release.yml` publishes prereleases (`0.3.0-beta.0`, etc.) under `latest` while no stable `X.Y.Z` release exists. Cutting `0.3.0` stable or moving prereleases off `latest` required an explicit owner ruling.

## Decisions

1. **Raise `core.gzip.max` to `512 000 B` and track `core.typical.gzip` (`#463`):**
   - Raise `core.gzip.max` in `BUDGETS.md` and `spec/spec.md` §3.2 from `256 000 B` to `512 000 B`. Keep `toLocal`, `model`, and `source` exported from `@chdf/chdf` (no breaking subpath splits).
   - Add `bundleCoreTypical()` in `tools/budgets.ts` and a `core.typical.gzip` budget row (`±10%` margin) in `BUDGETS.md` bundling `export { tableRef, connect, t, fn, aggFn, count } from "./src/index.ts"` to measure and guard real tree-shaken application footprint honestly.
   - Update `README.md` to report both the full bundle size (~249.4 kB) and the typical tree-shaken core size (~194.7 kB).

2. **Strike the CI pandas-parity script claim from `spec/spec.md` (`#466`):**
   - Remove the unimplemented "CI pandas parity script" claim from `spec/spec.md` §7 and the `pandas parity` row from `spec/spec.md` §14.
   - Document in §7 and §14 that behavioral and differential verification is carried by owner-reviewed fixtures (`fixtures/`), the TypeScript reference interpreter (`test/reference.ts`), and the 24-cell ClickHouse server conformance matrix (`tools/conformance.ts`), while keeping the §7 third column strictly as conceptual documentation for readers familiar with pandas.

3. **Keep npm on beta prereleases (`#461`):**
   - Retain the current `.github/workflows/release.yml` policy unchanged (pre-1.0 beta prereleases continue advancing `latest` until a stable release exists; no stable `0.3.0` cut yet).

## Consequences

- `core.gzip.max` (`512 000 B`) provides headroom for Wave F compiler improvements without breaking `@chdf/chdf` imports, while `core.typical.gzip` (`194 678 B` ±10%) prevents accidental tree-shaking regressions for typical consumers.
- `spec/spec.md` (§3.2, §7, §14) matches actual verified CI suites with zero unimplemented parity claims.
- `.github/workflows/release.yml` requires zero changes and continues shipping `0.3.0-beta.*` prereleases.
- Closes #461, #463, and #466.
