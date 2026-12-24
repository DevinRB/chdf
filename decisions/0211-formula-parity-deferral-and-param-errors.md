# Decision 0211: Formula Parity (`quantiles`, `topK`, `windowFunnel`, `eqNullSafe`/`<=>`, `inRange`, `widen`, Two-Sided `.roll`, Positional `default`, `dt.parse` Options), Standalone Unbound/Role Deferral, and Untyped `param()` `E-PARAM`

- **Date:** 2026-12-24
- **Status:** Accepted
- **Related:** Issue #619, Decision 0059, Decision 0081, Decision 0187, Decision 0189, Decision 0193, Decision 0206
- **Authority:** `LAWS.md` (L8, L9, L10, S1, S3, S11, S14, S15, S23, S25, S26, S27), `spec/contracts.ts`, `spec/expr.ebnf`, `spec/spec.md` (§5.3, §5.4)

## Context

Issue #619 identified three remaining parity gaps between template formulas (``expr`...` `` / ``where`...` ``) and the fluent expression API after decisions 0187, 0189, 0193, and 0206:

1. **Standalone (callback-free) deferral gaps:** `buildFormula()` in `src/formula.ts` only deferred probe errors matching `error.code === "E-TYPE" && /type unknown/.test(error.message)`. Expressions whose unbound probe threw other unknown-type or missing-role errors (e.g., `widen(x)` → `"widen() requires a known numeric type."`, `if(b, x, 0)` / `when(b, x, 0)` → `"unknown type"`, `arr.contains(xs, null)`, `arr.indexOf(xs, null)`, or role/order-dependent expressions) failed eagerly instead of deferring until bound to a frame. In addition, `#ordered()` and `#aggregate()` in `src/frame.ts` indexed `this.c[roleCol]!`, crashing on schemaless frames with declared roles, and `.where()` / `pivot()` did not preserve `OMITTED_ON` on `windowFunnel()` calls relying on the `eventTime` role.
2. **Wave 3/4 helpers & options missing from formulas:** `quantiles`, `topK`, `windowFunnel`, `eqNullSafe` (`<=>`), `inRange`, `widen`, positional two-sided `.roll(preceding, following[, ...])`, positional `default` on `shift`/`lag`/`lead`, and named/options `dt.parse(s, type:, tz:, format:)` were missing or incomplete in `src/formula.ts`, `spec/expr.ebnf`, `spec/expr.corpus`, `spec/contracts.ts`, and `editors/vscode/syntaxes/chdf-formula.tmLanguage.json`.
3. **Untyped `param()` in non-comparison formulas:** In `buildBinaryMethod()`, when an untyped `Placeholder` (`param("k")`) stood on the left of a non-comparison operator (such as ``expr`${param("k")} + x` ``, ``expr`floordiv(${param("k")}, x)` ``, or ``expr`${param("k")} and flag` ``), the builder fell through to `lit(Placeholder, b.rt)`, silently deferring on standalone formulas and throwing `E-TYPE` instead of `E-PARAM` inside frames (and `b and ${param("k")}` threw `E-TYPE` instead of `E-PARAM`).

## Decision

### 1. Generalize standalone unbound/role deferral & preserve role metadata (`src/formula.ts`, `src/frame.ts`, `src/expr.ts`)
- Replace the `/type unknown/` check in `buildFormula()` with `isDeferrableUnboundError(error)`: defer `E-ROLE`, `E-ORDER`, and `E-TYPE` errors caused by untyped probe columns or missing frame roles (`/type unknown|unknown type|requires a known|needs a known|on a dynamic column|has no eventTime role|requires orderBy|requires a time column|requires a timestamp expression/`) while continuing to throw syntax errors, `E-NAME`, `E-COMBO`, `E-PARAM`, and invalid-argument `E-TYPE` errors eagerly.
- Use `this.col(name).node` instead of `this.c[name]!.node` in `Fr.#ordered()`, `Fr.#aggregate()`, and `Fr.latestBy()` so schemaless frames with `withRoles(...)` bind standalone role-dependent formulas (`last(price)`, `shift(x, 1)`, `mean(x).roll(window: '1h')`, `windowFunnel('1h', c1, c2)`) cleanly.
- Preserve `OMITTED_ON` across `Ex.where()`, `restrictAgg()` (`pivot()`), and `Ex.over(windowSpec)` (`withOrder(..., resolveRoles = false)`) so `windowFunnel()` with omitted `on` retains `eventTime` role resolution under `.where()`, `pivot()`, and `.over(${w})`.

### 2. Wave 3/4 formula helpers, reductions, and options parity (`spec/expr.ebnf`, `spec/expr.corpus`, `src/formula.ts`, `spec/contracts.ts`, `spec/spec.md`, `editors/vscode/syntaxes/chdf-formula.tmLanguage.json`)
- **Grammar (`spec/expr.ebnf`):**
  - Add `"<=>"` (null-safe equality) to `comparator` (non-chaining, lowering identically to `eqNullSafe`).
  - Extract `arg-val = "[", ws, [ disjunction, { ws, ",", ws, disjunction }, ws ], "]" | disjunction ;` and allow `arg = arg-key, ws, ":", ws, arg-val | arg-val ;` so positional bracketed lists such as `quantiles(x, [0.5, 0.95])` and `windowFunnel('1h', [c1, c2])` parse cleanly while top-level `[a, b]` and nested `[[a]]` remain syntax errors.
  - Add `"quantiles"`, `"topK"`, and `"windowFunnel"` to `reduction` (and `REDUCTIONS` in `src/formula.ts`, synced in exact order).
  - Add `"eqNullSafe"`, `"inRange"`, and `"widen"` to `other-fn` (and `FORMULA_HELPERS` in `src/formula.ts`, synced in exact order).
- **Builders (`src/formula.ts`):**
  - `quantiles(x, p1, p2, ...)`, `quantiles(x, [p1, p2])`, `quantiles(x, ${[p1, p2]})`, and `quantiles(x, levels: [...], approx: true)` lower to `x.quantiles(levels, opts)`.
  - `topK(x, k[, loadFactor | loadFactor: n | ${opts}])` lowers to `x.topK(k, opts)`.
  - `windowFunnel(window, [ts,] c1, c2, ...[, on: ts][, mode: '...'])`, `windowFunnel(window: ..., on?: ..., conditions: [...], mode?: ...)`, and `windowFunnel(${opts})` lower to `windowFunnel(...)`, automatically disambiguating positional `ts` (`Date`/`DateTime`/`Int`) vs boolean first condition `c1` (`Bool`, defaulting `on` to the frame's `eventTime` role).
  - `eqNullSafe(a, b)` and `a <=> b` lower to `a.eqNullSafe(b)` (including `a <=> null` / `null <=> a` → `a.isNull()` and untyped `param()` on either side).
  - `inRange(ts, from, to)` lowers to half-open `ts.inRange(from, to)` (supporting literals, `ago()`/`agoDate()`/`now()`, `DateValue`/`InstantValue`, and `param()` / `param.optional()`).
  - `widen(x)` lowers to `x.widen()`.
  - `.roll(preceding, following[, orderBy... | on | ${wPart}][, by:, minPeriods:, closed:, support:])` supports two-sided positional row and duration rolling windows (including forward-looking `0` / `'0s'` bounds) alongside existing single-bound `.roll(n)` / `.roll('7d')` and named `preceding:` / `following:`.
  - `shift(x, n, default[, ${w} | by:, orderBy:])`, `lag(...)`, and `lead(...)` accept positional `default` in addition to named `default:`.
  - `dt.parse(s, type: ..., tz: ..., format: ...)` accepts named `type:` (`TypeSpec` or ClickHouse type name string), `tz:`, and `format:`, an interpolated options object (`dt.parse(s, ${{ type: t.Date32, format: '%Y-%m-%d' }})`), or positional `(s[, tz][, format])`.
- **Contracts & IDE sync:** Extend `FormulaRecordInterpolation` in `spec/contracts.ts` with `WindowFunnelOptions`, `dt.parse` options, and `{ loadFactor?: number }` so interpolated option records type-check cleanly; update `editors/vscode/syntaxes/chdf-formula.tmLanguage.json` (and `src/ts-plugin.ts` picks up the expanded `REDUCTIONS`/`FORMULA_HELPERS` automatically).

### 3. Surface `E-PARAM` for untyped `param()` outside comparisons (`src/formula.ts`)
- In `buildBinaryMethod()`, when either operand is an untyped `Placeholder` and `!isCompare`, throw `E-PARAM` (`Parameter "..." requires an explicit type outside comparisons: param(name, type).`, suggestion: `Write param(name, type).`) matching `Ex.#operand()`.
- In `coalesce` / `greatest` / `least` and `??`, when no `Ex` operand is present and a `Placeholder` appears, throw `E-PARAM` with the same suggestion.
- Comparisons (`=`, `!=`, `<=>`, `<`, `<=`, `>`, `>=`, `eqNullSafe`, `in`, `between`, `like`, `ilike`, `inRange`), `fillNull`, `coalesce`/`??` with a typed peer, and `when` with a typed sibling continue to infer parameter types from the paired column (S25).

## Evidence

Verified with EBNF grammar corpus & 3,000-seed randomized property tests (`test/expr.test.ts`), `ts-plugin` and VS Code extension tests, contract type checks, sealed build verification (`node tools/build.ts --verify`), dogfood golden tests, and live ClickHouse `26.8` (`ch268`) and latest (`chnew`) execution tests under default settings and `min_count_to_compile_expression=0`.

## Consequences

- Zero new IR node kinds and zero new error/advisory codes (count remains 48): every added formula construct compiles to the exact same canonical IR and `planHash` as its fluent counterpart, preserving L11 safe-mode round-tripping, `toSource()`/`parseSource()`, and `toLocal()` parity.
- Standalone callback-free formulas work consistently across role-dependent and type-dependent operators without spurious eager crashes, while catching syntax errors, `E-COMBO`, and untyped `param()` misuse (`E-PARAM`) eagerly.
