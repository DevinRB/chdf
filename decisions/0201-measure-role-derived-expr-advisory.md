# Decision 0201: `A-ROLE-DERIVED` Advisory for Single-Measure Derived Expressions in Reductions

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #597 (owner ruling: option `(b) Advise`; builds on decision 0047 point 5, decision 0090, decision 0098, and #389)
- **Authority:** `spec/spec.md` (§8.1, §13), `spec/contracts.ts`, `LAWS.md`

## Context

Decision 0047 point 5 ruled that measure-role `E-ROLE` checks inspect a reduction whose argument is the measure's column and nothing else (extended by `nanToNull()` and casts per #389). `test/roles.test.ts:276` records that ruling: "A value computed from one is a new value, with no role to misuse."

Issue #597 pointed out that common reporting transforms such as `bal.div(1000).sum()` (where `bal` is a `snapshot` with `currencyColumn: "ccy"`), `price.mul(100).sum()`, `price.neg().sum()`, `price.abs().sum()`, `price.round().sum()`, `price.fillNull(0).sum()`, `expr\`sum(price * 100)\``, `max(bal * 1000)`, and windowed `sum(bal / 1000)` bypass the `E-ROLE` guard silently with no advisory.

The repository owner chose **(b) Advise**: keep decision 0047's compile-time ruling intact so no existing chain breaks, and emit a non-fatal advisory when a reduction wraps a single measure column inside a constant-only transform whose bare column would have been refused with `E-ROLE`.

## Decision

1. **Keep `E-ROLE` scope unchanged (decision 0047 point 5, #389):**
   - `E-ROLE` continues to enforce measure kinds (`nonAdditive`, `snapshot`, `ratio`) and companion columns (`currencyColumn`, `unitColumn`, `qualifiedBy`) on the bare measure column, `nanToNull()`, and casts (and additive sum/difference companion checks).
   - Computed columns created by `assign()` still drop the measure role before any downstream reduction.
2. **Add `A-ROLE-DERIVED` advisory code (`spec/contracts.ts`, `spec/spec.md` §8.1 / §13, `spec/data/errors.json`, `spec/data/fixes.json`):**
   - In `src/roles.ts`, export pure `derivedRoleAdvisories()` (invoked by `src/bind.ts` during Pass 1 when advice is enabled for `aggregate` measures and `project` window bodies).
   - Unwrap single-measure derived expressions through:
     - `nanToNull()`, `finiteOrNull()`, `neg()`, `abs()`,
     - `cast`,
     - `round()`, `floor()`, `ceil()` builtins,
     - `fillNull(v)` (1-branch `IS_NULL` `case` whose replacement is constant/`fixed`),
     - binary arithmetic (`+`, `-`, `*`, `/`, `divOrNull`, `divOrZero`, `floordiv`, `mod`, `pow`) and `decimalDiv` where one side is a single-measure expression and the other side contains no column or optional parameter (`fixed()`).
   - Multi-column expressions such as `price.mul(size).sum()` are **not** flagged because both operands depend on columns.
   - When the bare unwrapped column would have violated `E-ROLE` (non-additive `sum`/`mean`/`ewm`/`wavg`, snapshot `sum` outside a single instant, ratio `sum`/`mean`/`ewm`/mis-weighted `wavg`, or missing/unpinned companion columns on non-`count`/`nunique` reductions), emit `A-ROLE-DERIVED` naming the output measure, reduction kernel, underlying column, measure role, and reason.
3. **Document role survival in spec §8.1 and the guide (`spec/data/docs.json`):**
   - State clearly in `spec/spec.md` §8.1 and `verbs.withRoles` that `E-ROLE` guards the bare column, `nanToNull()`, and casts, while single-measure constant-only transforms emit `A-ROLE-DERIVED` (and `assign()` drops roles before downstream reductions).

## Evidence

Verified by unit tests in `test/roles.test.ts` covering `bal.div(1000).sum()` with `currencyColumn`, all forms from #597 (`mul(100)`, `neg()`, `abs()`, `round()`, `fillNull(0)`, formula `sum(price * 100)`, `max(bal * 1000)`, windowed `sum(bal / 1000)`), silence on `price.mul(size).sum()` and post-`assign()` columns, continued `E-ROLE` refusal on bare `bal.sum()`, continued compilation of `bal.mul(2).sum()`, and `test/guide.test.ts` verifying `withRoles` and `A-ROLE-DERIVED`.

## Consequences

- Existing chains that rescale or transform a measure column continue to compile unchanged.
- Accidental aggregation across currencies, snapshot instants, or non-additive measures through constant-only transforms is no longer silent in `advise()` or `ResultMeta.advice`.
- `A-ROLE-DERIVED` increases the documented error/advisory code count from 47 to 48.
