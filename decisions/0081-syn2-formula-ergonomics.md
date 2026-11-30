# 0081: SYN2 — Formula `expr` ergonomics: predicate `where` and reductions inside `expr`

2026-11-30 · accepted · issues #266, #216 (SYN2)

**Context.**

- Decision 0059 built `expr` as a tagged template returning `Expr<TOpaque, boolean>` unless given an explicit type parameter (`expr<TBool>\`...\``), resolving bare column names only inside a verb's callback, and disallowing reduction calls inside formulas.
- Issue #216 recorded the immediate friction: writing a filter formula required `expr<TBool>\`...\`` and a `() =>` callback wrapper even when the verb already expects a predicate.
- With SYN1 (decision 0080) adding callback-free record overloads on `filter`, `select`, `assign`, `groupBy`, and `agg`, financial and real-estate aggregate formulas such as `sum(price * qty) / sum(qty)` and `sum(noi) / sum(valuation)` still required fluent method chains or `() =>` callbacks because bare column names beside literals threw `E-TYPE` outside a callback and reductions were `E-NAME` inside `expr`.
- Spec §3.1 rule 7 states that every ergonomic form expands to existing core plan nodes so `toIR()`, `canonicalize()`, `planHash()`, and `toSource()` stay unchanged.

**Decision.**

1. *Predicate-typed `where` tagged template.*
   - Export `where` from `chdf` with the same formula grammar as `expr` and static return type `Expr<TBool, boolean>`.
   - Because `Expr<TBool, boolean>` is a `BoolValue`, `where\`...\`` works directly in `filter()`, `.where()` on reductions, `when()`, and boolean combinators (`.and()`, `.or()`, `.not()`) without `expr<TBool>` or a callback wrapper.
   - At runtime, `where\`...\`` rejects reductions (`E-COMBO`) and non-boolean expressions (`E-TYPE`).
2. *`FormulaExpr<T, N>` for `expr` in filters and aggregations.*
   - `expr<T = TOpaque, N = boolean>` returns `FormulaExpr<T, N>` (`Expr<T, N> & { readonly [formulaTag]: true }`).
   - `Predicate<S>` accepts `FormulaExpr<TOpaque, boolean>` (untyped `expr\`...\``) as well as `BoolValue`, closing #216 while still rejecting explicitly non-boolean formulas (`expr<TFloat>\`...\``), `fn.*` opaque calls, and non-boolean columns (`r.price`).
   - `AggRecord` accepts `FormulaExpr<ValidType, boolean>` alongside `AggValue`, so `expr\`sum(price * qty) / sum(qty)\`` and `expr<TFloat>\`sum(noi) / sum(valuation)\`` work directly in `.agg()` while row columns (`r.ret`) and windowed reductions (`r.qty.sum().roll(...)`) remain statically rejected, and `expr\`price * qty\`.sum()` remains rejected until a numeric type is given.
   - `expr` accepts `AggValue` and `Placeholder` interpolations in addition to `Interpolation`; `where` accepts `Placeholder` interpolations in addition to `Interpolation`.
3. *Deferred frame-scoped binding for formulas written outside a callback.*
   - A formula is still parsed eagerly (`parseFormula`), so syntax errors, unknown calls, depth overflow, and literal-only errors fail at the call site.
   - Inside a callback (`scope` active), binding is eager and unchanged.
   - Outside a callback (`scope === undefined`), when a formula references bare column names or deferred interpolations:
     - if it builds with untyped columns (`price * qty > fee`, `sum(price * qty) / sum(qty)`), it returns that expression and attaches a pure deferred binder so any frame verb re-binds it against that frame's typed columns (checking names and typing literals by S23);
     - if it needs column types to type a literal (`where\`price > 100 and side = 'BUY'\``, `expr\`sum(noi) / sum(valuation) * 100\``, `expr\`price * 2\``), it returns a deferred expression whose pure binder resolves against the frame's columns when passed to a frame verb (`filter`, `select`, `assign`, `groupBy`, `agg`, `sortBy`, or combined through `not`, `and`, `or`, `where`, `distinct`, `as`, `over`, `cum`, `roll`, `asc`, `desc`, `when`, or another formula interpolation).
   - Passing an unbound literal-bearing formula to a schemaless dynamic frame or calling an unsupported fluent method on it outside a frame still raises `E-TYPE` (S23). Deferred binders hold only immutable parsed trees and values (L10) and expand before plan construction so plans and hashes match the fluent forms (§3.1 rule 7).
4. *Reductions inside `expr`.*
   - `spec/expr.ebnf` adds a `reduction` production alongside `builtin` and `fn.<name>`:
     `count`, `sum`, `sumOrNull`, `mean`, `min`, `max`, `nunique`, `quantile`, `median`, `std`, `var`, `cov`, `corr`, `wavg`, `first`, `last`.
   - Because reduction names are not keywords, columns with those names remain valid identifiers when not followed by `(`.
   - Each reduction call delegates directly to its fluent builder (`count()`, `x.count()`, `x.sum()`, `x.quantile(p)`, `x.std({ ddof })`, `x.wavg(w)`, `x.first()`, `x.last()`, etc.), so S3, S4, S11–S14, `E-COMBO` (mixing row and reduction, nesting reductions, using a reduction in a row verb or a row expression in `.agg()`), and `E-ROLE` apply identically.

**Consequences.**

- `spec/spec.md` §5.4, `spec/contracts.ts`, `spec/expr.ebnf`, and `spec/expr.corpus` are updated together.
- Zero new IR node kinds; `canonicalize`, `planHash`, `toSource`, and `parseSource` are unchanged.
- `dogfood/queries.ts` adopts `where\`...\`` and reduction `expr` formulas across existing questions with unchanged SQL, plus a new `ci-rates` question exercising composite reduction ratios in `expr`.
