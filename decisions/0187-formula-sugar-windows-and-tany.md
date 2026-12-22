# 0187. Formula DSL parity, SQL infix sugar, in-formula window scopes, and `TAny` default typing

**Status:** Accepted  
**Date:** 2026-12-22  
**Related:** #576, decisions 0059, 0081, 0107, 0119, 0136, 0179, 0182, 0184

## Context

Even after decisions 0081, 0136, 0179, and 0184 expanded the `expr` / `where` formula DSL, real queries in `dogfood/queries.ts` and interactive ClickHouse exploration still dropped out of templates into verbose fluent callbacks for five recurring reasons:

1. **Missing built-in & operator parity:** Core fluent operators (`abs()`, `floordiv()`, `isNaN()`, `nanToNull()`, `isFinite()`, `isInfinite()`, `finiteOrNull()`, `divOrNull()`, `divOrZero()`, `cast()`, `concat()`, `concatWs()`, `agoDate()`, `endOfMonth()`, `dt.endOfMonth()`, `dt.endOfWeek()`, `mapValues()`) were unavailable or inconsistent inside `expr` / `where`. For example, `dogfood/queries.ts` (`slowest`) had to write `r.slowest_s.floordiv(60)` right beside ``expr`slowest_s % 60` ``.
2. **Missing SQL-familiar infix operators & friction:** Users naturally write SQL predicates and null-handling idioms (`x is null`, `x is not null`, `title like 'spec:%'`, `title ilike '%bug%'`, `title not like '...'`, `title not ilike '...'`, `fee ?? 0`, `not(a = 1)`), and typos like `<>` failed with generic syntax errors instead of a targeted `"Use '!=' instead of '<>'"` suggestion matching `==`.
3. **No in-formula window scopes or sequential operators:** Partitioned shares (``expr`rev / sum(rev).over(region)` ``), top-N qualification (``where`rowNumber(desc(score)).over(team) <= 3` ``), running sums (``expr`sum(rev).cum(ts)` ``), rolling averages (``expr`mean(px).roll(3, ts)` ``), and lag/diff/returns (`shift`, `diff`, `pctChange`) could not be expressed inline inside formulas.
4. **Overly restrictive untyped `expr` static type (`TOpaque`):** Untyped ``expr`price * qty` `` returned `FormulaExpr<TOpaque, boolean>`, blocking fluent chaining such as ``expr`price * qty`.gt(100) ``, ``expr`price * qty`.sum() ``, ``expr`price * qty`.round(2) ``, or downstream column ops on untyped formula columns even though `expr` formulas produce ordinary non-opaque core IR nodes that Pass 1 type-checks strictly offline. Additionally, `WhereInterpolation` / `FormulaInterpolation` rejected interpolated `TypeSpec` (`${t.Float64}`), `SortKeySpec` (`${desc("score")}`), and options/mapping records (`${{ rows: 3 }}`, `${{ BUY: 1 }}`).
5. **IDE & syntax drift:** `src/ts-plugin.ts` flagged windowed reductions inside `where` templates as invalid aggregate reductions, lacked a `<>` → `!=` Quick Fix, and `editors/vscode/syntaxes/chdf-formula.tmLanguage.json` lagged behind the formula function/operator surface.

## Decision

### 1. Built-in & helper parity (`spec/expr.ebnf`, `src/formula.ts`)
- Add formula helpers (`other-fn` in `spec/expr.ebnf`, exported `FORMULA_HELPERS` in `src/formula.ts`) delegating directly to the canonical fluent builders (zero new IR nodes):
  - Math / division / float guards: `abs(x)`, `floordiv(a, b)`, `divOrNull(a, b)`, `divOrZero(a, b)`, `isNaN(x)`, `nanToNull(x)`, `isFinite(x)`, `isInfinite(x)`, `finiteOrNull(x)` (with full S23 left/right literal and typed-`null` inference on binary helpers).
  - Conversions: `cast(x, type)` and `tryCast(x, type)` (plus `jsonPath(j, path, type)`) accept either an interpolated `TypeSpec` (`${t.Float64}`) or a validated ClickHouse type name string (`'Float64'`, `'Int64'`, `'Decimal(18, 4)'`, `'DateTime64(3, ''UTC'')'`), parsed via `parseTypeSpec()` in `src/load.ts` without touching `spec/expr.ebnf` ambiguity.
  - Strings, temporal, and mapping: `concat(...)`, `concatWs(sep, ...)` (sharing auto-coercing scalar lowering with `str.concatWs`), `agoDate(back[, tz])`, `endOfMonth(x[, tz])`, `dt.endOfMonth(x[, tz])`, `dt.endOfWeek(x[, tz])` (alongside existing `endOfWeek`, `dt.toUnixTimestamp`, `str.icontains`, and column-expression `str.*` needles), and `mapValues(col, ${record}[, fallback])`.
  - Sequential & sort-key helpers: `shift(x[, n][, by: ..., orderBy: ... | ${opts}])`, `diff(...)`, `pctChange(...)`, and sort-key modifiers `asc(x[, 'first'|'last'])` / `desc(x[, 'first'|'last'])` (usable inside `orderBy`, ranking, `first`/`last`/`ewm`, and `argMax`/`argMin`, rejected with `E-TYPE` if used as value expressions).

### 2. SQL infix operators, `not(...)`, and `<>` guidance (`spec/expr.ebnf`, `src/formula.ts`)
- **`is null` / `is not null`** and **`[not] like` / `[not] ilike`** in `comparison` (non-chaining, lowercase to match existing `and`/`or`/`not`/`in`/`between` rules):
  - `x is null` lowers to `x.isNull()`; `x is not null` lowers to `x.notNull()`.
  - `x like pat` / `x ilike pat` lower to `x.str.like(pat)` / `x.str.ilike(pat)` (accepting literals, parameters, and `String` column expressions); `not like` / `not ilike` negate the result.
  - `is`, `like`, and `ilike` remain contextual (NOT reserved keywords in `keyword`), so columns named `is`, `like`, or `ilike` stay valid identifiers (just like `in` and `between`).
- **Null-coalescing `??`:** Added as `coalescing = sum, { ws, "??", ws, sum } ;` sitting strictly between `comparison` and `sum` (precedence low → high: `or`, `and`, `not`, comparisons, `??`, `+ -`, `* / %`, unary `-`, `^`). This lets both `price * qty ?? 0` → `(price * qty) ?? 0` and `score ?? 0 >= 50` → `(score ?? 0) >= 50` work naturally without parentheses. Chained `a ?? b ?? 0` flattens directly to `coalesce(a, b, 0)`.
- **`not(...)` without mandatory space:** `negation = "not", ( sep, negation | "(", ws, disjunction, ws, ")" ) | comparison ;`, allowing `not(a = 1)`, `not(a) and b`, and `not(not(a))` while keeping `not a` and `not in` / `not between` / `not like` / `not ilike` unambiguous.
- **`<>` suggestion:** `parseFormula()` rejects `<>` with `"Use '!=' instead of '<>'"` (matching `==` → `=`), and `src/ts-plugin.ts` provides a `Cmd+.` Quick Fix replacing `<>` with `!=`.

### 3. In-formula window scopes & named/list arguments (`spec/expr.ebnf`, `src/formula.ts`, `src/expr.ts`)
- Extend `call` and `primary` with an optional single postfix `window-scope`:
  ```ebnf
  window-scope = ws, ".", ws, ( "over" | "cum" | "roll" ), ws, "(", arg-list, ")" ;
  arg-list     = ws, [ arg, { ws, ",", ws, arg }, ws ] ;
  arg-key      = name - keyword ;
  arg          = arg-key, ws, ":", ws, ( disjunction | "[", ws, [ disjunction, { ws, ",", ws, disjunction }, ws ], "]" )
               | disjunction ;
  ```
- Allowed on reduction calls (after optional `.where(...)`/`.distinct()` combinators), parenthesized composite reductions (e.g. `(sum(price * qty) / sum(qty)).over(region)`), and interpolated reductions (`${agg}.over(region)`). Disallows chained scopes (`.over().over()`) and post-scope reduction combinators (`.over().where()`) directly in the grammar.
- Argument forms lower directly to the canonical `window` IR node (zero new IR nodes):
  - `.over()`: whole frame; `.over(k1, k2)`: `by: [k1, k2]`; `.over(by: ..., orderBy: ..., support: ...)` or `.over(${opts})`. Passing `orderBy` to `.over(...)` attaches it to an ordered/ranking kernel (`rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, `nthValue`, `first`, `last`, `ewm`) via `withKernelOrder()` (rejecting `orderBy` on unordered reductions like `sum()` with a suggestion to use `.cum()`).
  - `.cum()`: role defaults; `.cum(o1, o2)`: `orderBy: [o1, o2]` (preserving `OMITTED_BY` so `entityKeys` still applies unless `by: []` is written); `.cum(by: ..., orderBy: ..., support: ...)` or `.cum(${opts})`.
  - `.roll(n[, o1, ...])`: row-based `{ rows: n, orderBy }` (or role default `orderBy`); `.roll('7d'[, on])`: time-based `{ window: '7d', on }` (or role default `eventTime`); `.roll(rows:/window:/on:/orderBy:/by:/closed:/minPeriods:/support:)` or `.roll(${opts})`.
  - Named arguments also work on reductions with options (`rowNumber(orderBy: score)`, `first(px, orderBy: desc(ts))`, `std(x, ddof: 0)`, `sum(x, minCount: 2)`, `quantile(x, 0.95, approx: true)`, `ewm(x, halflife: '5d', orderBy: ts)`).
- `hasReduction()` treats `.over()`/`.cum()`/`.roll()` targets as `"row"` grain, so windowed predicates such as ``where`rowNumber(desc(score)).over(team) <= 3` `` and ``where`rev > mean(rev).over(region)` `` work cleanly in `.qualify()` / `.filter()` on both ClickHouse and `toLocal()`.

### 4. Untyped `expr` default typing (`TOpaque` → `TAny`) & interpolation widening (`spec/contracts.ts`, `src/expr.ts`)
- Change `FormulaExpr<T extends ValidType = TAny, N extends boolean = boolean>`, the untyped `expr(...)` overload return type, and `PredicateValue` from `TOpaque` to `TAny`.
  - Unlike `fn.*` / `aggFn.*` / `sql` (genuinely opaque server escape hatches that keep `TOpaque` and require `.as(type)`), `expr` builds safe core AST nodes that Pass 1 type-checks completely offline against the catalog schema.
  - Switching untyped `expr` to `TAny` enables fluent chaining (``expr`price * qty`.gt(100) ``, ``expr`price * qty`.sum() ``, ``expr`price * qty`.round(2) ``, ``expr`price * qty`.add(1) ``, ``expr`price * qty`.cast(t.Float64) ``) and downstream column operations without `expr<TFloat>` annotations.
  - Explicitly typed numeric formulas such as ``expr<TFloat>`px + 1` `` remain rejected in `filter()`.
  - Remove the obsolete `@ts-expect-error` in `spec/contracts.test-d.ts` (and pinned entry in `spec/rejections.txt`) that previously enforced `TOpaque` on untyped `expr` (`unknownFormula.sum()`).
- Widen `WhereInterpolation` (and transitively `FormulaInterpolation`) to accept `TypeSpec<ValidType, boolean>`, `SortKeySpec<any>`, and branded-out options/mapping records (`OverOptions | CumOptions | RollOptions | PartitionOrder | DictGetOptions | Record<string, Interpolation | Placeholder>`) while continuing to reject `AggValue` in `where` templates.
- Forward deferred formula binders across accessor namespaces (`str`, `bytes`, `dt`, `arr`, `map`), `jsonPath`/`jsonHas`/`jsonKeys`, `tupleAt`/`tupleField`, and calendar methods on `Ex` so any fluent chain over an untyped deferred `expr` resolves cleanly when bound to a frame.

### 5. IDE, TextMate grammar, docs, and dogfood sync
- Sync `src/ts-plugin.ts` (completions from `FORMULA_HELPERS`, windowed-reduction awareness in `where` diagnostics, `<>` → `!=` Quick Fix, named/list AST traversal, semantic tokens) and `editors/vscode/syntaxes/chdf-formula.tmLanguage.json`.
- Simplify `slowest` in `dogfood/queries.ts` to use ``expr`floordiv(slowest_s, 60)` `` and add a dedicated `formula-sugar-windows` question exercising the full #576 feature set.

## Consequences

- Zero new IR nodes: every new formula construct lowers to existing canonical IR nodes, preserving L11 safe-mode round-tripping, `toSource()`/`parseSource()`, `toLocal()` parity, and identical `planHash` with fluent chains.
- `spec/expr.ebnf` and `src/formula.ts` remain 100% equivalent across the expanded `spec/expr.corpus` and 3,000-seed randomized token property test.
- Verified on both ClickHouse `26.8` and `26.12` (default and `min_count_to_compile_expression=0`).
