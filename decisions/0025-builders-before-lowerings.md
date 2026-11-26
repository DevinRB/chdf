# 0025: A builder is built when its plan is a permalink; its lowering is a separate thing, and refuses by name until it exists

2026-11-26 · accepted with issue #26 · the points marked **open** are the owner's

**Context.** Issue #26 asks for "the whole builder surface of the contracts, pure and immutable", and for every frame verb and expression operator "that needs no later milestone". The lowerings of most of them belong to later packages: pass 1 (A6), the printer (A8), reductions (A9), numerics (A10), joins (A11), and the time verbs to M2. Until now a member was either compiled or refused where it was called, so "built" in `dogfood/golden/surface.txt` could mean only one thing. With builders ahead of lowerings it needed saying what it means, what a plan may now hold, and what `loadPlan` reads. Writing the builders also met places where the contracts name a member and do not say what plan it makes.

**Decision.**

1. **Built means the builder.** A verb, an operator or a reduction is built when a real call of it, typed by the contracts, returns a frame whose plan loads back from its canonical bytes as the same plan, with the same hash. `dogfood/uses.ts` holds one such call for every built member, and `dogfood/coverage.ts` counts a member of those groups as built only through its use: one that neither refuses by name nor has a use fails the probe, so a stub cannot count. Built does not say that `sql()` can lower the node.
2. **`sql()` refuses what has no lowering, by name, before it prints anything.** `compile` reads the plan once for a node, an operator, a kernel or an option outside what `src/sql.ts` lowers, and raises `E-CAPABILITY: Compiling <verb>() is specified but not implemented yet`. So the questions of `dogfood/queries.ts` that waited for `resample()` and `over()` now wait for `Compiling resample()` and `Compiling over()`, on the same rung.
3. **`loadPlan` reads what the builders write, compiled or not, and nothing else.** A plan a verb can make is a permalink the day the verb exists. The operators, the kernels with their options, and the closed sets of words a plan may hold (the kinds of join, the cardinalities, the fills and the rest) are tables in `src/expr.ts` that the builder is typed by or chooses from and the loader imports. The node kinds are held in both directions by `test/builders.test.ts`: every kind and every field of the loader's table is one some built plan carries, and every built plan loads. The four entries of the malicious-permalink corpus that became plans moved to a list the test holds to the opposite.
4. **One cast compiles: the one `widen()` writes.** `cast(type)` builds the same node as `widen()`. Only a widening was ever pinned on the engine, so any other cast refuses in `sql()` until its lowering is verified.
5. **The reference generator lists them.** `test/reference.test.ts` gained `NOT_COMPILED`, closed three ways: a member there that the generator reaches, that is no longer built, or whose use compiles, fails.
6. **What the contracts leave to the builder, as it was done.** Each of these fixes a spelling in the IR, which is frozen with the IR version, so each is the owner's to overrule before 1.0.
   - `fillNull(v)` is `case [[IS_NULL(x), v]] otherwise x`. The contracts have no node for it, and a plan holds core nodes only (§3.1 rule 7). `when(...)` builds the same node, so the two spell one plan.
   - `diff(n)` is `x - shift(x, n)`.
   - `sumOrNull()` is `sum` with `minCount: 1`, and `median()` is `quantile` at `"0.5"`, as the contracts say.
   - `ddof` is always written (`1` unless stated). `approx` is written only when true, and `minCount` and `orderBy` only when given.
   - `by` and `orderBy` of `shift` and `cum` are required lists in the contracts, and their default is the frame's event time and tie-break, which only roles can give (§8.4). The builder writes the empty list for "not given".
   - `law.causal()` writes `granularity: "time"`: `"sequence"` is described as the stricter option (§8.2), and no default is stated.
   - The laws of an `expect` node are in the order of their canonical text, each once, and an `expect` on an `expect` is one node.
   - In an as-of join the tie-break columns and the columns `valid` reads carry `side: "right"`, as the references a join's `where` is handed carry theirs.
   - `resample().agg()` gives bucket, keys, reductions, in that order, as spec §5.2 says. The contracts' type is an intersection and has no order. The bucket column keeps the server type of `on`, without `Nullable`.
   - `withRoles` checks every column the roles name against the schema, the numerator and denominator of a ratio and the entity key of a snapshot included.
   - Frames joined or united bring their bindings along. One parameter bound to two different values is `E-PARAM`.
   - `join` needs at least one key.
7. **Issue #51.** A record whose prototype is not `Object.prototype` or null is refused with `E-NAME` wherever a verb takes a record: `tableRef`, `assign`, `select`, `agg`, `rename`, `bind`. That is what `{ __proto__: value }` makes when the value is an object, which every expression and type is. `rename({ __proto__: "x" })` and `bind({ __proto__: 1 })`, where the value is not an object, are exactly `{}` to the language and cannot be told apart from it; the contracts name no other input form.

**Not built, and why. Each is open.** A member is here when building it would have meant choosing its meaning.

| Member | Waits for |
| :-- | :-- |
| `Frame.last(back)` | What its filter is. "The last hour" is `t >= now - back` or `t > now - back`, bounded above by now or not: `inRange` is closed below and open above (S15), and a time window is open below and closed above (S17). Without `on` it also needs the event-time role (A7) |
| `Frame.cached(ttl)` | The cache (§11). Its grid is "min(ttl, bucket step) unless `quantize` is given", and `Plan.quantize` absent means no quantisation, so where that minimum is worked out and whether it is written into the plan is not said |
| `roll(...)` | The default of `minPeriods`, which the node requires and nothing states (0 and 1 differ for a window with no non-NULL value), and a time window's default `on`, which is a role (A7) |
| `mod(...)` | O-17: the contracts leave the width of the result open, and a literal beside an integer of unknown width cannot be typed (`x.mod(3).eq(0)`) |
| `pctChange(...)` | Its formula. `x / shift(x) - 1` and `(x - shift(x)) / shift(x)` differ in rounding |
| `.str.*`, `.bytes.*`, `.dt.*`, `.arr.*`, `keys()`, `plus()`, `minus()` | How a built-in function is written in a plan. The contracts have `call` with a server function name and "no lowering decisions" (§3.1 rule 6) at once, and no list of built-in names. `arr.map` also needs a name for the lambda's variable, and rule 5 allows no generated one |
| a sort key's `collate` | A grammar for collation names (L8). `sortBy({ collate })` used to drop it silently, and now refuses by name |
| `resample` on a `Date` | The server type of its bucket, which the contracts give as a time |
| `advise`, `checkCausal`, `roles`, `ledger`, `info`, `rolesOf` | Roles, evidence and the ledger (A7, A14) |
| `expr`, `sql`, `fn`, `aggFn`, `toSource`, `parseSource`, `build.*` | The formula and source packages (S1, S2) and the escape hatches |
| the terminals, `catalog`, `connect`, results, local frames | A5, M1C |

**Evidence.**

- `dogfood/golden/surface.txt`: 97 of 245 built before, 132 after. Frame verbs 21 to 30 of 48, expressions and reductions 33 to 54 of 86, constructors 43 to 48 of 60.
- `test/builders.test.ts`: every plan of `dogfood/uses.ts` (94) and of 18 more that set every option loads as itself in both modes; more than 5 000 forged plans over the new nodes are `E-IR`; 106 refusals with their codes; 17 plans written two or three ways with one set of bytes.
- L1, L2 and L10 over all of it: in Node on every commit, once more with the forbidden globals deleted before the library loads, and in Chromium 158 and Firefox 161 as a recorded run (`experiments/A4/`).
- Size: `BUDGETS.md`. The core is 23 524 B, from 17 714 B. The type cost did not move (267 752 instantiations): the contracts did not change.

**Consequences.**

- A plan can now hold nodes no server has been asked about. Their meaning is the contracts' and the spec's; nothing here pins a lowering, and each lowering still owes its fixture on the engine when it lands (`AGENTS.md`: "an unverified lowering is a hypothesis").
- `surface.txt` no longer says what compiles. The ladder does, question by question. A finer count, such as a third word in `surface.txt` for "built and lowered", would say it member by member; that is a proposal, not something this record does.
- The spellings of point 6 are in permalinks from now on. Changing one is an IR version change (decision 0009).
- The core is at 78 % of its ceiling with 132 of 245 members built and none of the lowerings for what was added. The ceiling was already recorded as unlikely to hold (decision 0010, `BUDGETS.md` "Open"); this makes that more likely, not less.
