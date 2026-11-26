# 0013: Namespaces stay frozen objects of own data properties, and verbs keep sharing expressions

2026-11-26 · accepted · issue #12

**Context.** Law L2 makes a catalog or column namespace a frozen, null-prototype object of own data properties. Spec §5.1 added, as a hypothesis for M0, that a schema-preserving verb reuses its input's `c` and that a schema-changing verb builds one new namespace and only the expressions it changes. §15 carried two hypotheses on it: that such namespaces "complete without side effects in three runtimes at realistic catalog sizes", and that sharing "keeps a schema-changing verb on a 400-column table to one namespace allocation", each with "scoped catalogs, or pure getters" as the branch if false. O-1 asked whether reuse is fast enough on 400 columns or whether getters are still needed. `src/frame.ts` already built namespaces this way; nothing was measured. Experiment E1 measured it at 50, 400 and 1 600 columns and at 300 and 3 000 tables, against three alternatives: rebuilding every expression, getters, and a Proxy.

**Decision.**

1. **L2 stands as written.** Namespaces are frozen, null-prototype objects of own data properties. Neither getters nor a Proxy replaces them.
2. **Verbs keep sharing.** A schema-preserving verb passes its input's `c` on. A schema-changing verb builds one namespace and reuses the expression of every column it did not change.
3. **`src/frame.ts` changed in three places**, each measured: `namespace()` counts instead of iterating, `assign` and `rename` keep the column records they did not change, and a duplicate name is found in the namespace as it is filled, not in a `Set` built to look for it. Behaviour is unchanged.
4. **Both hypotheses of §15 are true as far as they were measured,** and the spec now says what was measured, with two limits of the consoles themselves (below).
5. **O-1, proposed for the owner to confirm:** reuse is fast enough, and schema-changing verbs do not need getters. Getters were measured, and they are slower than what they would replace. The row in §16 says so and stays until a person closes it.

**Evidence.** `experiments/E1/README.md` has the method, the machine, every number and the scripts. Node 22.23.5, headless Chromium 158 and headless Firefox 161 on a shared four-core cloud container under load from other jobs; medians of nine rounds; allocation in Node only.

| | Node | Chromium | Firefox |
| :-- | --: | --: | --: |
| A schema-preserving verb, at 50, 400 or 1 600 columns | 0.1 to 0.8 µs | 0.1 to 0.6 µs | 0.2 to 1.1 µs |
| … which allocates | 4 to 12 objects, 0.3 to 0.8 kB | | |
| `assign` of one column on 400 / 1 600 columns | 45 / 195 µs | 34 / 166 µs | 48 / 226 µs |
| … which builds | 1 expression, 1 namespace: 54 / 66 objects, 64 / 245 kB | | |
| … before this experiment's change, on 400 | 63 µs, 870 objects, 126 kB | | |
| The namespace alone after such a verb, 400 columns: shared | 27 µs | 22 µs | 34 µs |
| … every expression rebuilt | 48 µs | 53 µs | 96 µs |
| … getters | 148 µs | 145 µs | 91 µs |
| … a Proxy, no column read / three read | 1 / 27 µs | 0.8 / 17 µs | 1.9 / 19 µs |
| One column read: data property / getter / Proxy | 12 / 20 / 51 ns | 10 / 21 / 43 ns | 23 / 60 / 113 ns |
| `sql()` on a ten-verb chain over 400 columns, for scale | 894 µs | 733 µs | 819 µs |
| `db` of 3 000 tables, every table a frame of 20 / 100 columns | 36 / 177 ms, 14 / 64 MB | 18 / 119 ms | 31 / 118 ms |
| `db` of 3 000 name-only handles | 1.1 ms, 0.5 MB | 0.7 ms | 1.1 ms |

Completion, by each runtime's own completer:

| | Node's REPL | Chrome DevTools | Firefox |
| :-- | :-- | :-- | :-- |
| How it was reached | `REPLServer.completer`, and once by keystrokes | The console's CDP calls, transcribed from the front end's source, against Chromium and against Node | The web console actor's `autocomplete` request |
| `c.` at 50 / 400 / 1 600 columns, names offered | all / all / all | all / all / all | all / all / 1 499 of 1 598 |
| `db.<database>.` at 300 / 3 000 tables | all / all | all / all | all / 1 500 of 3 000 |
| The same with a prefix typed | every match | every match | every match |
| `c[`, which reaches `http.route` | not completed | all but `2024` | all but `2024`, to 1 500 |
| Slowest median, one question | 2 ms | 26 ms | 15 ms |
| Getters, traps, requests, expressions built, namespace changed | none | none | none |
| The same question of getters | listed, none called | listed, none called | listed, none called |
| … of a frozen Proxy | nothing offered; three traps ran | nothing offered | nothing offered; one trap ran |
| … of a Proxy that lists its names, and so is not frozen | offered; three traps ran | nothing offered | offered; one trap ran |

- *Why not getters.* They complete exactly as data properties do: all three completers list an accessor without calling it. They lose on cost. A function object per column costs more than the expression it defers: after a verb, 2.6 to 6.6 times the shared namespace, with 1.7 times the bytes, and every later read 1.6 to 2.6 times slower.
- *Why not a Proxy.* It is the cheapest thing a verb can build, and no console can complete it. A Proxy over a frozen target may not report a key the target lacks, so a frozen one has no names; one that has names is not frozen, DevTools looks through it to its empty target, and Node and Firefox run its traps to make the list. That is page code running during completion, which is what L2 exists to prevent.
- *Why sharing.* It halves the namespace's cost against rebuilding, and takes its objects from 813 to 13 on 400 columns.
- *Why the cost is acceptable.* A schema-changing verb on 400 columns is about a twentieth of compiling the chain it belongs to. A wide table is made slow by `sql()`, not by its namespace.
- *The instruments were checked.* Reading one column of each lazy namespace on purpose moved every counter by one, in every runtime.

**Consequences.**

- A4 builds `c` and `db` as L2 says, without a fallback to design.
- **Firefox offers at most 1 500 names until a prefix is typed.** A table past 1 500 columns, or a database past 1 500 tables, completes in Firefox once a character is typed. The limit is Firefox's and would apply to any design. Splitting `db` by database, as §4.1 already does, is what keeps most lists under it.
- **A name that is an integer, such as `2024`, is offered by no console,** and enumerates before every other name whatever its position. It is reached as `c["2024"]` or `frame.col("2024")`. Column order is `frame.cols`, never the key order of `c`.
- **Node's REPL completes after a dot only.** A name that is not an identifier is typed in full there.
- **An eager catalog costs by the column:** 0.3 to 0.6 µs and about 220 B each. The size budget of the eager scope (§4.1, still a hypothesis) is therefore a number of columns, not of tables. 60 000 columns are 18 to 36 ms and 14 MB; 300 000 are 0.12 to 0.18 s and 64 MB. This record does not set the budget.
- Half of the bytes a new namespace allocates are hash tables that V8 outgrows while the properties are added. Nothing in JavaScript sizes an object in advance, and cloning the old namespace with a spread was measured at 2.6 to 3.2 times slower. This is the floor for the design.
- Node's REPL prints a namespace in full: 94 ms and a wall of text for a database of 3 000 tables. Completion is not what is slow in a console; echoing a namespace is. That is for the console work at M4.

**What was not measured, and would reopen this.**

- A person typing in DevTools or in the Firefox console. Each console's protocol was driven, not its window, so what is drawn and how the list narrows were not seen. For Chrome the calls were transcribed by hand from the front end's source as of 2026-11-26.
- Google Chrome itself, Safari, and any phone. One x64 container, Chromium 158 and Firefox 161.
- `db` as the library builds it. There is no catalog in `src/` yet: the frames were the library's, the object holding them was built in the experiment as §4.1 describes it.
- Verbs that are not built: `join`, `last`, `cached`, `expect`, and `withRoles`, which narrows a hint union.
- A table wide enough, or a session long enough, for 250 kB per schema-changing verb to matter to the garbage collector.
- An editor. TypeScript's completion after `f.c.` was called directly: every column offered, 29 ms a keystroke at 1 600 columns on 7.0.2 and 53 ms on 5.0.4. What a wide catalog costs to type-check is E11.
