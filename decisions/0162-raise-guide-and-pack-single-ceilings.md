# 0162: Owner Ruling — Raise `guide.gzip.max` to 64 KB and `packs.qf.single.gzip.max` to 40 KB

- **Date:** 2026-12-16
- **Status:** Adopted (owner ruling)
- **Evidence:** `BUDGETS.md`, `spec/spec.md` (§3.2, O-19), `test/budgets.test.ts`, esbuild metafile bundle breakdown at `1657601`, `npm run gates`.

## Context

Following the landing of `#510`–`#514` (`423 / 423` built contract members), two hard ceilings in `BUDGETS.md` had almost zero remaining headroom despite healthy tree-shaking and concise reference payloads:

1. **`guide.gzip.max` (`34,569 B` measured vs. `35,000 B` ceiling — `431 B` remaining):**
   - `@chdf/chdf/guide` bundles eight structured reference payloads (`spec/data/docs.json` 47.1 KB raw, `types.json` 23.3 KB, `signatures.json` 12.6 KB, `src/guide.ts` 11.9 KB, `verbs.json` 11.2 KB, `functions.json` 11.0 KB, `rules.json` 10.0 KB, `errors.json` 8.9 KB). Domain-pack documentation was already split into lazy pack modules in decision 0139.
   - Each new built-in, reduction kernel, or advisory legitimately adds ~100–250 B gzipped. `guide()` currently renders ~77.7 KB (~19.4k tokens), leaving wide margin for single-pass AI context reads.
2. **`packs.qf.single.gzip.max` (`24,970 B` measured vs. `25,000 B` ceiling — `30 B` remaining):**
   - Esbuild metafile analysis of `export { sharpe } from "./src/packs/qf.ts"` (`75,993 B` minified / `24,970 B` gzip) shows all `src/packs/*` modules combined account for only **1,356 B raw (~500 B gzip)** — tree-shaking drops >98% of the `57,315 B` full `packs/qf` bundle.
   - **98.2%** of `packs.qf.single.gzip` is the shared core expression/type/value runtime (`src/expr.ts` 42.8 KB, `src/types.ts` 10.0 KB, `src/value.ts` 8.3 KB, `spec/data/fixes.json` 5.0 KB, `src/builtins.ts` 3.2 KB) transitively imported by any single pack helper. Normal core expression/built-in additions pushed this metric to the 25 KB ceiling without any pack tree-shaking regression.

## Decision

1. **Raise `guide.gzip.max` from `35 000 B` to `64 000 B` (64 KB)** in `BUDGETS.md` and `spec/spec.md` (§3.2, O-19).
   - Provides ~29.4 KB headroom aligned with power-of-two KB sizing (`core.gzip.max` = 512 KB) while keeping `guide()` comfortably within a single AI context read (~<35k tokens).
   - `guide.gzip` retains its `±10%` pinned margin gate to catch accidental per-PR bloat.
2. **Raise `packs.qf.single.gzip.max` from `25 000 B` to `40 000 B` (40 KB)** in `BUDGETS.md`.
   - Gives ~15.0 KB headroom for core `expr`/`builtins` additions while staying well below the full `packs.qf.gzip` bundle (`57,315 B`), so any broken `/* @__PURE__ */` annotation that defeats pack tree-shaking still trips both the `±10%` pin and the hard 40 KB ceiling.
3. Update ceiling assertions in `test/budgets.test.ts` to match the new adopted ceilings (`64_000` and `40_000`).

## Consequences

- `size` gate continues enforcing both hard ceilings and `±10%` per-PR drift pins across `@chdf/chdf/guide` and `@chdf/chdf/packs/qf` tree-shaking without artificial friction on future core features.
- No runtime code, public contracts, or SQL lowerings change.
