# 0059: The expr formula

2026-11-29 · accepted · issue #38 (S1)

**Context.**

- Spec §5.4 named `expr`, a tagged template that parses a formula into the tree the fluent methods build. It gave the precedence, said that names are columns, interpolated values parameters and calls built-ins or `fn`, and that the grammar is published as EBNF with a corpus.
- It did not say:
  - how a name gets the type a literal beside it needs (S23);
  - how literals, comparisons and keywords are spelt;
  - how a built-in is called without member access;
  - which code a malformed formula raises.
- The contracts give `expr<T = TOpaque>(strings, ...values): Expr<T>`, with nothing about a frame.

**Decision.**

1. *A name is typed by the callback it is written in.*
   - Spec §5.1 says a reference resolves by name in the frame where it is used. A literal beside a column takes the column's type (S23), and a plan holds a literal with its type, so a formula needs that type when it is built.
   - Every verb that takes a callback now calls it with that frame's names in scope. In a callback, a bare name is the frame's column, with its type, so `expr\`price * 2\`` written there is `r.price.mul(2)`. A name the frame lacks is `E-NAME`, with the nearest.
   - Outside a callback a name is a column by name with no type yet. Pass 1 types it, as it types any reference, and a literal beside it is `E-TYPE`.
   - In a join's condition, which has two frames, a name says no side, and is `E-NAME` with the fix to interpolate it.
   - The scope is a stack pushed and popped around each callback, as the variables of a lambda already are (§3.1 rule 5). Building stays a pure function of what is called (L10).
   - Rejected: a node in the plan that holds the formula's text, which no longer "builds the same tree", and a deferred expression resolved by each verb, which every method of an expression would have to carry.
2. *Values.*
   - An interpolated value is given to its method as a JavaScript value is: `x + ${1}` is `x.add(1)`. So it reaches the server as a parameter (L8), as every literal does.
   - A number written in the formula is given as its text beside a decimal, so `amount * 1.0001` is exact as S23 allows. It is a `bigint` past 2^53, and otherwise a number.
   - An exponent is a number of its own, as `pow` takes one (S14), and never the base's type.
   - A minus before a number makes a negative number, as `x.add(-1)` writes it.
   - A value on the left of an operator takes the type of the expression on its right, the literal the method makes on the right (S23).
   - A parameter with no type on the left of a comparison is written the other way round, so that it takes the column's type (S25).
   - Two values each take their own type, by the rule `fn`'s arguments follow (decision 0055).
   - `null` waits for `lit(null, type)`, as it does everywhere.
3. *Spelling.*
   - Strings take single quotes, `''` for one quote. Names take double quotes, `""` for one. Booleans are `true` and `false`.
   - The comparisons are `=`, `!=`, `<`, `<=`, `>` and `>=`, and they do not chain.
   - The keywords are `and`, `or`, `not`, `true`, `false` and `null`, in lower case. A keyword stands between spaces: `not` takes a space after it, `and` and `or` one on each side.

   The space rule is what lets a tokenizer that reads the longest word and the published grammar read the same texts. Without it the grammar reads `a andy` as `a and y`.
4. *Calls.*
   - A built-in takes its receiver first, `str.lower(name)`. Its zone, where it takes one, comes last, `dt.year(ts, 'UTC')`.
   - A server function is `fn.<name>(...)`.
   - Anything else is `E-NAME`, which suggests calling the method on the formula, `expr\`x\`.sum()`. That covers a reduction, `isNull`, `abs` and the other methods that are not built-ins, which the spec does not list for formulas.
   - `arr.map` and `arr.filter` take a function, which a formula does not write: `E-TYPE`.
5. *Errors.* A formula the grammar does not read is `E-TYPE`, and the message gives the character where. §13 has no code for a malformed text. A formula is written in a program, as a call of a method is, and a wrong call there is `E-TYPE`. A formula nested deeper than `MAX_DEPTH` (256), the deepest plan `loadPlan` reads by default, is `E-TYPE` too, which keeps the parser's recursion bounded (L13).
6. *The grammar is locked.*
   - `spec/expr.ebnf` is ISO 14977 EBNF. `test/ebnf.ts` runs it: a recognizer that gives every place a match can end, so a choice is a union. `spec/expr.corpus` holds 205 texts, marked as read or not.
   - The spec lock now protects the grammar as it protects the spec. AGENTS.md says so.

**What is built.**

- `src/formula.ts`:
  - the tokenizer and the recursive-descent parser (`parseFormula`, not public);
  - `formula`, which builds with the fluent methods;
  - `within`, the scope of a callback.
- `src/frame.ts` calls every callback within its names. `src/index.ts` exports `expr`.
- `spec/expr.ebnf` and `spec/expr.corpus`. §5.4 says decisions 1 to 6.
- `test/expr.test.ts`:
  - The grammar and the parser read each text of the corpus as it is marked, and agree on 3 000 texts drawn from a soup of its tokens.
  - The grammar's built-ins are the contracts' `Builtin`.
  - Twenty-seven formulas build their fluent forms' trees.
  - The scope of a name, every refusal with its message, and L8.
- `test/generate.ts`: now and then an expression is written as a formula and read by `expr`, from a stream of its own.
  - Operators become text, built-ins calls, columns names, and plain values literals where the formula spells them exactly. Anything else is interpolated.
  - Each such formula is held to its fluent form's tree. One that differs, or is refused where its fluent form is not, fails whatever test drew it.
  - This found the exponent of point 2: `"amount" ^ 3` over a decimal.
- `dogfood/queries.ts`: the seconds of `slowest` are `expr\`slowest_s % 60\``. `dogfood/uses.ts` has a use of `expr`.

**Evidence.** `npm run gates`. The generated formulas run through every property that draws cases: the differential runs, L3, L8, L13, L15 and the source map.

**Consequences.**

- A formula's static type is `TOpaque` unless given, as the contracts say. So a formula in a filter is written `expr<TBool>\`...\``. That is friction, recorded as an issue.
- Canonical source, `toSource` and `parseSource` (#39), is the other half of M1B. Its chain grammar will stand beside this one, and a formula is how it will write an expression.
