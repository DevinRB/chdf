# 0076: `toSource()` and `parseSource()` move to `chdf/source`

2026-11-30 · accepted · issue #40 · follows decision 0066

**Context.** Decision 0066 recorded the owner's ruling that `toSource` and `parseSource` leave the core `chdf` entry point for an entry point of their own, freeing bundle headroom before M1C adds the transport (`W1`) and fallback codec/results (`W2`). Issue #40 executes that move, names the entry point, updates §3.2, `BUDGETS.md` and `spec/contracts.ts`, and measures the result.

**Decision.**

1. **The entry point is `chdf/source`.** `package.json` maps `"./source"` to `"./src/source.ts"`. Its two exports are `toSource` and `parseSource`, wrapped in `takes()` and typed by `spec/contracts.ts`. Neither is exported from `chdf` (`src/index.ts`), and `src/index.ts` imports nothing from `src/source.ts`.
2. **Budget row.** `BUDGETS.md` adds `source.gzip` beside `guide.gzip`, measured by the same esbuild minified-gzip method with a ±10 % pin margin and no ceiling. `core.gzip` is re-pinned from `69 893 B` (actually `74 300 B` after ranks #261) to `69 195 B`, reclaiming 5.1 kB gzip under the 100 kB ceiling (decision 0074).
3. **Contracts & spec.** `spec/contracts.ts` documents `toSource` and `parseSource` as exports of `chdf/source` (matching `guide` from decision 0022 and `toLocal`). `spec/spec.md` §3.2 adds the `chdf/source` row and §5.4 notes the entry point.
4. **Invariants preserved.** Round trip (L15), safe-mode limits (L11, L13), the published EBNF grammar (`spec/source.ebnf`, decision 0061), and `dogfood/report.ts` source blocks are unchanged. `dogfood/coverage.ts` registers both in `elsewhere` so core cannot re-export them unnoticed, and `test/source.test.ts` pins the bundle isolation via esbuild's metafile.

**Evidence.**

Measured with `npm run budgets -- --pin` on this branch:

| Entry point | Before (main `38be4c7`) | After (`chdf/source`) | Delta |
| :-- | --: | --: | --: |
| `chdf` (`core.gzip`) | 74 300 B | 69 195 B | −5 105 B (−6.9 %) |
| `chdf/guide` (`guide.gzip`) | 10 677 B | 10 677 B | 0 B |
| `chdf/source` (`source.gzip`) | — | 26 222 B | new standalone entry point (shares `loadPlan` when bundled beside `chdf`) |

- `npm run golden` changed only two lines in `dogfood/golden/surface.txt` (`toSource (chdf/source)`, `parseSource (chdf/source)`).
- `npm run gates` passes all 10 gates locally.

**Consequences.**

- Importers using canonical source import `{ toSource, parseSource } from "chdf/source"`.
- M1B (#40) is complete (5/5), and `chdf` core has 30.8 kB gzip of headroom under its 100 kB ceiling for M1C (`W1`–`W4`).
