# 0061: The grammar of canonical source

2026-11-29 · accepted · issue #218 (S2b) · follows 0060

**Context.**

- Spec §5.4 says the chain grammar of canonical source is published as EBNF beside the `expr` grammar and frozen with the IR version.
- S2 (#39, decision 0060) built `toSource` and `parseSource` and held them to each other. It did not publish the grammar.
- So the language was defined by a reader, `src/source.ts`. That reader was more lenient than its own printer in places: it ignored arguments it did not need, `scan(a, b, c)`, `distinct(x)`, `x.asc(1)`, `ago(1h, 2h)`, `limit(10, 20)`, and it took an `else:` or a `params:` anywhere in its call.

**Decision.**

1. *The grammar.*
   - `spec/source.ebnf` is ISO 14977 EBNF, written as `spec/expr.ebnf` is written: the header, a plan as a table and its verbs, a value as an operand and the methods called on it, typed literals, columns, parameters, lambdas, calls, records, lists, types and durations.
   - It says what is syntax: which verbs take values and which take `name: value`, that a grouping is finished by `agg`, that only a reduction takes `.where()` and `.distinct()`, and that only a sort key takes `.nullsFirst()`.
   - It leaves the rest to the loader: what an operator may be applied to, a negative limit, a literal without its type, a call off the allow-list. A text the grammar reads can still be refused, as the plan it spells would be.
2. *The reader reads what the grammar reads.* Where it was more lenient, it now refuses the text, `E-IR` with where:
   - `scan` takes two names;
   - `distinct()` and `dropNull()` take nothing, and neither do `.asc()`, `.desc()`, `.nullsFirst()`, `.nullsLast()` and a reduction's `.distinct()`;
   - an operator, `.where()`, `.at()`, `.window()`, `.withRoles()`, `.expect()` and `ago()` take one value;
   - `.decimalDiv()` and `.shift()` take a value, then named options;
   - `limit` takes a number, then `offset:`;
   - `case(...)` has its `else:`, and `fn.name(...)` its `params:`, last.

   `toSource` writes none of what is now refused, so no text it wrote is lost.
3. *How the two are held to each other.* `test/ebnf.ts` runs both grammars, and `test/source.test.ts` holds the reader to this one:
   - the grammar reads every text `toSource` writes: on generated plans, over hostile names and values and with joins, on every member's use, and on the plans of the permalink corpus that load;
   - on every text of `spec/source.corpus`, the grammar and the reader agree with the mark (+ read, − refused);
   - on 4,000 texts made by cutting, adding and copying a few characters or tokens of those texts, they agree with each other. Run by hand on 30,000 such texts, they disagreed on one: a grid with no space before `scan`. The grammar now needs that space, as the reader does.
4. *The lock.* `spec/source.ebnf` is protected as `spec/expr.ebnf` is: changing it needs a decision record.

**Consequences.**

- §5.4 names `spec/source.ebnf` and its corpus, and says that the grammar spells a plan while the loader says what a plan may be.
- A change to the source form is a change to the grammar, the reader, the printer and the corpus together. The gate sees the grammar change and asks for its record.
