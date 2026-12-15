# 0153: Typed RE2 Regex Replacement (`str.replaceRegex`)

- **Date:** 2026-12-15
- **Status:** Adopted
- **Issues:** Closes `#459`
- **Evidence:** `spec/contracts.ts`, `spec/spec.md` (§5.1, §5.2, §5.7), `spec/expr.ebnf`, `spec/data/functions.json`, `src/builtins.ts`, `src/expr.ts`, `src/load.ts`, `test/engine.test.ts`, `test/builtins.test.ts`, `test/local.test.ts`, `test/reference.ts`, `dogfood/queries.ts`, ClickHouse `26.8.51.4` and `26.11.6.4`

## Context

`chdf` provides literal string replacement (`str.replace`) and RE2 regex testing/extraction (`str.match`, `str.extract`), but lacked a typed RE2 regex replacement built-in. Users normalizing strings (for example `display_name.str.upper().str.replaceRegex("[^A-Z0-9]", "")` in `#459`) had to drop into opaque `fn.replaceRegexpAll(...)` escape hatches, losing `toLocal()`, reference-interpreter, `loadPlan(..., { mode: "safe" })`, and `seal(..., { requireCausal: true, noAssumptions: true })` support.

Empirical probes against ClickHouse `26.8.51.4` and `26.11.6.4` established exact `replaceRegexpAll` semantics (identical across both versions):

1. Empty `pattern` (`""`) returns the input string unchanged without validating replacement group escapes.
2. Replacement templates use RE2/ClickHouse backslash substitutions (`\0` = full match, `\1`..`\9` = capture groups with unmatched optional groups yielding `""`, `\10` = `\1` followed by `"0"`, `\\` = literal `\`, trailing `\` = literal `\`, other `\x` = `x`); JavaScript `$&`/`$1`/`$$` syntax is literal.
3. Invalid regexes or out-of-range group substitutions (`\k` exceeding capturing group count when `pattern !== ""`) fail with `Code: 36` (`BAD_ARGUMENTS`) even when no match occurs.
4. Matching follows ClickHouse RE2 (`dot_nl` / UTF-8 code points, equivalent to JS `/.../gsu`) and processes `FixedString` columns via `ctx.text` (`substring(..., 1)`), preserving trailing NUL bytes.
5. `NULL` in haystack, pattern, or replacement propagates `NULL` (`Nullable(String)`).

## Decisions

1. **Contract & Grammar (`spec/contracts.ts`, `spec/spec.md`, `spec/expr.ebnf`):**
   - Add `"str.replaceRegex"` to `Builtin` (bringing the closed built-in set from `65` to `66`, and implemented contract members from `398` to `399`).
   - Add `StringAccessors.str.replaceRegex(pattern: string | Placeholder<string>, replacement: string | Placeholder<string>): Expr<TStr, N>`, matching `str.match` and `str.extract` in accepting string literals or `Placeholder<string>` parameters while keeping column expressions out of regex patterns/replacements in safe mode (`strParam` in `src/load.ts`).
2. **SQL Lowering, Local Execution, and Reference Oracle (`src/builtins.ts`, `test/reference.ts`):**
   - Lower `"str.replaceRegex"` to `replaceRegexpAll(ctx.text, pat.sql, rep.sql)` with `nullable(t.String.rt, ctx.hay.rt.nullable || pat.rt.nullable || rep.rt.nullable)`.
   - Implement matching empty-pattern, `/.../gsu`, capture-group validation, and ClickHouse replacement-escape semantics in `BUILTIN_LOCAL` (`toLocal()`) and `test/reference.ts` (raising `E-TYPE` in `toLocal()` and `Failure(36, ...)` in the reference oracle on invalid patterns or out-of-range group substitutions).
   - Keep `str.replaceRegex` non-opaque so `seal(..., { noAssumptions: true, requireCausal: true })` and `loadPlan({ mode: "safe" })` accept it natively.

## Consequences

- `display_name.str.upper().str.replaceRegex("[^A-Z0-9]", "")` compiles to `replaceRegexpAll(upperUTF8(display_name), '[^A-Z0-9]', '')` with full parameter binding, `toLocal()`, `toSource()`/`parseSource()`, `expr` formula, `chdf/guide`, and safe-mode/sealed support.
- All 66 / 66 built-ins remain parity-tested across ClickHouse 26.8, ClickHouse 26.11, `toLocal()`, and `test/reference.ts`.
