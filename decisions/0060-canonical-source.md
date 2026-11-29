# 0060: Canonical source

2026-11-29 · accepted · issue #39 (S2) · closes O-24 · the owner's ruling

**Context.**

- Spec §5.4 named `toSource(plan)` and `parseSource(source, options)`: a plan as one canonical chain, read back without `eval`, the text a permalink carries.
- It left O-24 open: the chain grammar, how literals and types are spelt, and where the IR version travels.
- The text is public and frozen with the IR version, so a wrong choice costs every permalink written with it. It was put to the owner before it was built.

**Decision.**

1. *The owner's ruling.* On 2026-11-29 the owner was shown three forms and chose "Fluent chain", the recommended one:
   - verbs chained;
   - expressions as method calls;
   - every literal with its type;
   - one to one with the IR, parsed without eval.

   The other two were a generic `kind(field: value)` form and formulas inside the verbs. The owner then chose "First line of the text" for the IR version, over the permalink around it.
2. *The form.*
   - The first line is `chdf 0.5.0`, then ` grid 1m` where the plan has a grid (`quantize`).
   - Then `scan(database, table)` and the verbs, one a line at the top: `.filter`, `.select` and `.assign` (`name: expr`), `.drop`, `.rename` (`from: to`), `.resample(...)` / `.groupBy(key: expr)` / `.dropNull()` then `.agg(name: expr)` for one aggregate, `.distinct()`, `.sortBy`, `.limit(n, offset: k)`, `.join(plan, on: [...], ...)`, `.asofJoin`, `.union`, `.latestBy`, `.withRoles({...})`, `.expect([...])`.
   - A join's options that are its defaults are left out, so the text says what the plan says and no more.
   - Expressions:
     - Each node is the method that names it, `lhs.add(rhs)`, `arg.isNull()`, `x.sum(minCount: 2).where(p).distinct()`, `count()`, `x.str.lower()`, `fn.round(x, 2:Int64)`, `sql('text', x)`, `(v0) => body`, `case([c, v], else: e)`, `ago(1h)`.
     - What a builder does not write, which only a plan that arrived as data holds, is spelt as the plan holds it: `num.decimalDiv(den, scale: 4, rounding: 'truncate')`.
   - Values:
     - A literal is its canonical text and its type, `10:Float64`, `'SPY':String`, so the text reads without a catalog and gives the plan's own literal.
     - A column is a bare name, or one in backquotes with `` `` `` for one backquote, and `name@left` or `name@right` on a side of a join.
     - A lambda's variable is its bare name, and a column of the same name is then written in backquotes.
     - A parameter is `$name`, with `[]`, `?` and `:Type` as it has them.
     - A duration is `5m`, `1w`, `3mo`, and `ago(0ns)` is now.
     - A sort key is `expr.asc()` or `expr.desc()`, with `.nullsFirst()` where its NULLs come first.
     - Anything else is written as the plan holds it: records `{ k: v }` with their keys sorted, lists, strings in single quotes, numbers, booleans and null.
   - Sorted keys make one text of a plan however it was made. Built and loaded plans hold their keys in different orders, which is how the first version of the round trip failed.
3. *Reading.*
   - `parseSource` reads the text into plain data and hands it to `loadPlan`. Safe mode, the allow-list and the size limits are therefore the loader's, applied to the plan the text spells. A text the loader refuses is refused whatever its spelling, and a malformed text is `E-IR`, with the character where.
   - The reader stops at a nesting four times the loader's depth, plus 16, so it cannot run out of stack. The printer stops at 4 096.
4. *What is still owed.* The spec says the chain grammar is published as EBNF beside the `expr` grammar. Here the grammar is the printer, the reader and the round trip. Publishing it, held to the reader as `spec/expr.ebnf` is held to the formula parser, is #218.

**What is built.**

- `src/source.ts`: the printer and the reader. `src/index.ts` exports both.
- `test/source.test.ts`:
  - The round trip on 300 seeds of generated plans: ordinary, over hostile names and values, and with joins.
  - The round trip on the plan of every member's use (141), on the plans of the permalink corpus that load, and on a plan with a truncating decimal quotient and a list whose entries are parameters.
  - Safe mode refuses, through the text, every plan of the corpus that only safe mode refuses. The allow-list, `maxNodes` and nesting are held, the version is refused by the loader, and the text the owner saw is pinned.
- `test/load.test.ts`: L15's property also reads each generated plan from its source. It checks the same bytes, the same hash, the same text and the same compilation.
- The golden tests:
  - `dogfood/golden/*.sql` show each question as canonical source beside its SQL, a rung-1 question too.
  - In `test/sql.test.ts`, the two first golden tests and the ten chains of the staging table are written as source and compiled from the plan they spell.

  The golden tests that bind parameters or build plans in a loop stay in builder code, as they test the builders.
- `spec/spec.md` §5.4 says decisions 1 to 3, and §16 moves O-24 to the decided list.

**Evidence.** `npm run gates`.

**Cost.** The core is 68.2 kB gzip, re-pinned: canonical source is about 4.8 kB of it. That is 91 % of the 75 kB ceiling with the transport and the results still to come. Spec §3.2 names the relief: canonical source in an entry point of its own. When to take it is the owner's question in #219.
