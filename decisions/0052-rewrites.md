# 0052: Pass 2 and the kernel check

2026-11-29 · accepted with issue #35 (A12)

**Context.** §10 orders five passes. The second, result-preserving rewrites (L3), was empty: `compile()` printed what pass 1 bound. §3.5 makes rewrites untrusted and the kernel their check: the kernel binds the plan again after pass 2 and confirms what no result-preserving rewrite can change. A12's acceptance: optimised and unoptimised SQL return equal results on generated plans, and a deliberately wrong rewrite is caught as `E-INTERNAL`. Joins landed in decision 0050, so the rewrite §10 names first, pushing predicates into join inputs, has something to work on.

**Decision.**

1. *Pass 2 rewrites the plan, between pass 1 and the printer* (`src/rewrite.ts`). The plan it gives is made of the nodes it did not touch and nodes it made, never edited in place. It walks a chain as a loop from its scan up (L13), and the right side of a join as a chain of its own, as pass 1 and the printer do.
2. *One rule so far: push predicates into join inputs.* A predicate of a filter that reads a join, and reads only one side's columns, moves into that side.
   - Into the left side, for every kind of join. The join leaves a left row's columns as they are, so the rows the predicate removes after the join are those that come from the left rows it removes before.
   - Into the right side of an inner join, read there by the right side's own names (S9 undone).
   - In a left join, a predicate on the right side stays. A left row that met nothing has NULL there, and moving the predicate would bring that row back.
   - A predicate that can make the query fail moves only into the left side of a left join, which keeps every left row. Only decimal arithmetic can (S13: exact, or the query fails). Elsewhere it would meet rows the join removes and could fail on one of them.

   Column pruning is already met where §10 asks for it: the printer never writes `SELECT *`. Lowering filter-only joins to semi joins is result-preserving only where the right side's keys are unique, and waits for a use. Pushing through windows waits for windows.
3. *The source map speaks of the plan as written.* A node a rule moved records where in the plan as written it stands: the filter it stands for, and the place of each child it holds that is not its own place and key. A node that only holds a rewritten child is where it was and records nothing, so a path is made only for what a rule moved (L13). The printer numbers and maps every node by that record: a predicate moved into the left side maps to its filter, at the filter's position. `planHash` and the ledger are the plan's as written.
4. *The kernel check* (§10, amended). After pass 2 the kernel binds the plan pass 2 gave, as pass 1 bound the one it was given. It confirms the schema (names, types, nullability), the parameters (bound, unbound, omitted, flagged), the roles (the roles, what rests on inference, and each drop) and the ledger (each law and entry). Positions on the chain are not compared, since a rewrite moves verbs; what each drop or entry says is. A difference is `E-INTERNAL`. So is any refusal on the way: pass 2 reads only parts of a plan pass 1 bound, and what it made, so whatever refuses there is a refusal of what it made.
5. *`sql({ rewrites: false })` skips pass 2 and nothing else*, as the contracts say. A value other than true or false is `E-TYPE`. `verify: "differential"` is an option of execution (`ExecOptions`), which belongs to the terminals (W4, #44).
6. *A seam for the tests alone.* `testing.rules` in `src/rewrite.ts` replaces the rules for a test. It is not exported from the entry point, so it is no public surface. Three deliberately wrong rules are kept in `test/differential.ts`, each for something one check must catch:

   | Wrong rule | What it changes | Caught by |
   | :-- | :-- | :-- |
   | A predicate on the right side moved into the right side of a left join | Only the rows | The differential run (L3) |
   | The same, with the join made inner | The schema: the right side's columns are no longer nullable | The kernel's check |
   | A predicate on the right side moved to the left side | Nothing that binds | The kernel's check |

**Evidence.**

- `L3 [property]` in `test/reference.test.ts` compiles each rewritten generated plan with and without pass 2, and holds both forms to the reference interpreter: 87 of 160 join cases were rewritten, and both forms agree on every one. The rule that changes only the rows is found at join seed 8, within the 1000 seeds the test allows. The generator draws a filter after a join half the time, with predicates on the left side, the right side or both, from a stream of its own so that the joins each seed drew before are unchanged.
- Running 1000 join seeds found a defect, now fixed. A predicate moved into the right side was copied under its right-side names without the types its builder recorded, and the printer wrote the conversion of a modulo as `to(`.
- `test/rewrite.test.ts` holds:
  - where each predicate goes for each kind of join;
  - the left side of a left join for a predicate that can fail, and nowhere else for one;
  - the source map of moved predicates, the plan's hash and its ledger;
  - `E-TYPE` for a `rewrites` that is not a boolean;
  - `E-INTERNAL` from each wrong rule the kernel must catch;
  - the kernel's comparison of the schema, the roles, the parameters and the ledger, and that it ignores positions.
- The source-map property holds the generated joins in their rewritten form.

**Consequences.** L3 is checked. The dogfood question `in-review` filters after a join, as the question reads: pass 2 moves the milestone into the issues and the state into the pull requests. More rules go through the same kernel and the same property test. What would reopen this: a rule that moves a verb other than a filter, whose position the source map would have to record the same way; or pruning the columns of a join's sides, which this record leaves to the server.
