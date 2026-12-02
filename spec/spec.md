# `chdf` — Architecture & Specification

*A typed, self-describing analytical workspace over ClickHouse, for JavaScript and TypeScript.*

**Status:** v0.5, the implementation baseline, adopted 2026-11-25 (decision 0001). It is amended only by decision records in `decisions/`, and each amendment is marked where it applies. It incorporates the review of Draft v0.4 (`docs/history/v0.4-review.md`).

**Lineage:** Quarry v0, then chframe v0.1 to v0.5. The project was renamed chdf when its repository was created (decision 0002); earlier documents keep the old name. Appendix A lists what changed across versions. Appendix B lists changes to the contracts.

**Companions:** `spec/contracts.ts` holds the types this document describes, and `spec/contracts.test-d.ts` checks them against the examples here. Both compile under `--strict` on TypeScript 5.0 through 7.0. The plan is the repository's issues and milestones; `docs/history/implementation-plan.md` is where it started.

**Names:** the project, its package and its command-line tool are all `chdf` (decision 0002). It is also the conventional name of a connection in code and in a console.

**Ideas taken from Bend 2** are listed in Appendix C.

**Server baseline:** ClickHouse 26.8, an LTS release (decision 0020), running the default (new) analyzer (decision 0075: the legacy analyzer, `enable_analyzer=0`, removed in 26.9+/26.11, is not supported). chdf is developed for 26.8 and newer and is not tested below it; the newest release at the time of writing is 26.11. Anything newer than the baseline has a probe and a fallback (§9.1).

**Conventions.** MUST, SHOULD and MAY are normative. Three markers classify statements:
- **[LAW]** a property with a test. Violating it is a bug whatever else is gained.
- **[HYP]** a number or mechanism that is a target until the named milestone measures it.
- **[OPEN]** undecided, listed in §16.

---

## 1. Intent

chdf turns a ClickHouse database into a typed, self-describing analytical workspace for JavaScript and TypeScript. It reads the catalog that already exists and builds a **data model** from it: tables, columns, types, keys, comments, the values a column can hold and the role each column plays. An editor, a console, a page's controls and an agent then work from the same facts, and nobody types the schema a second time. An analysis is one fluent chain that compiles to one ClickHouse `SELECT` and returns exact columnar data, together with a statement of how far the result can be trusted.

**Five commitments.** Each is held to account by a named part of this document.

| Commitment | What it means here | Held to account by |
| :-- | :-- | :-- |
| **Ergonomic** | One chain per question. Names, labels and parameter types come from the data model, so they complete instead of being recalled. An error names the verb that caused it and suggests the fix. | I1, L1, L2; §4.4, §5, §13; the TypeScript and Completion suites |
| **Performant** | One `SELECT` per chain, with the work done by the server. Only referenced columns are read, every scan runs under a bound, and with the Arrow codec results arrive as typed arrays that are viewed, not copied. Every extra request is one the user asked for. Budgets are measured, not asserted. | I4–I6, L13; §3.2, §9–§11; the M0 measurements |
| **Auto-populated data model** | Types, value lists, dimensions, measures and clocks are derived from the catalog by stated rules. What the schema cannot say is annotated once. Every inferred or observed fact says how far it can be trusted. | I1, L12, L14; §4, §8; the Discovery suite |
| **Analytics** | Grouping, resampling, rolling and cumulative windows, as-of joins and composable reductions, with exact numerics end to end and one stated meaning per operation. | I2, I3, L3–L7; §5–§7; the Semantics and Differential suites |
| **Systemized insight** | An analysis is an artifact, not a session: a plan with a stable hash that reads as source, checks offline in CI, has a cost estimate, travels as a link and seals into a parameterised endpoint. Every result carries its completeness, exactness, order, as-of instant and a ledger of what was assumed. | I2, I3, L6, L11, L15; §3.1, §8.3, §12.2, §13; the law suite |

**Users**
- An analyst exploring data in a console or REPL.
- An application developer embedding queries in a single-page app.
- A publisher shipping a public static page backed by ClickHouse.
- An automated or AI agent composing verified analytical pipelines under explicit laws and cost bounds.

**Intents**

| | Intent | Meaning |
| :-- | :-- | :-- |
| I1 | Discoverable | The schema is the interface. Tables, columns, types, comments, keys and known values complete in an editor and a console and fill a page's controls, without running code that has side effects (§4). |
| I2 | No silent wrong answers | Every place a result could differ from what the user expects is a compile error, an explicit option, or a flag on the result. |
| I3 | One plan, one meaning | A chain means what its verbs say, in order. Optimisation, codec, cache and server profile never change the result. |
| I4 | Honest about the wire | Only what a browser can actually do, probed instead of assumed. |
| I5 | Safe on shared clusters | Bounded cost by default; least authority and minimal data disclosure in public deployments. |
| I6 | Small trusted core | Everything else is optional and built on the public contract. |

These restate Quarry v0's design principles, which v0.2 had dropped and v0.3 restored. The commitments are what the intents are for; the intents are how the commitments are kept.

**Schema first.** I1 comes first on purpose. A person new to a database should reach a correct first query quickly, and most early mistakes are about the data: a misspelt label, the wrong column, a filter that misses the sorting key. §4 puts what the data model knows where those mistakes are made, and L14 says how far each piece can be trusted.

**Vocabulary.** Verb and reduction names follow the dataframe conventions analysts already use, so a chain reads the way the question was asked. Where a familiar idiom conflicts with exact results or with what the server does, chdf keeps exactness and states the difference (§7).

**Non-goals for 1.0**
- Compatibility with another dataframe library. The vocabulary is borrowed and the semantics are chdf's (§7): there is no index, no in-place mutation and no implicit row order.
- Writes or DDL. `chdf seal` emits DDL files for an administrator to apply; the runtime never executes them.
- A full client-side SQL engine, or semantic parity with any engine other than ClickHouse.
- Replacing SQL. The escape hatch (§5.5) is a first-class feature.
- Domain research libraries in core.
- A compiler in any language other than TypeScript.

---

## 2. Laws

Each test is labelled with the strength of its evidence (§14): *property* means checked over generated inputs, *fixture* over pinned cases. No law rests on review alone.

| | Law | Evidence and test |
| :-- | :-- | :-- |
| L1 | **Explicit execution.** A `Frame` is not thenable. Only named terminals perform I/O. | *Fixture.* `await frame` yields the frame with zero requests. A table with a `then` column works. |
| L2 | **Pure namespaces.** Catalog and column namespaces are frozen, null-prototype objects holding own data properties only. No verb, accessor or pack name shares a namespace with column names. | *Fixture.* Side-effect-free evaluation of every completion path in Chrome, Firefox and Node. A table with columns `constructor`, `__proto__`, `then`, `ts`, `c`, `filter`, `http.route`, `2024`, which also survives a plan round trip through JSON. |
| L3 | **Verb order is meaning.** A chain's result equals applying its verbs in order to the logical table. Compiler rewrites are result-preserving. | *Property.* Optimised against unoptimised SQL on generated plans and on every fixture. |
| L4 | **Codec transparency.** The same plan yields equal `Table` values under every codec. Two tables are equal when their columns agree in name, order and type text, their row counts agree, and every cell agrees through `get`, with floats compared exactly and NaN equal to NaN. Storage kinds and `transport` may differ. | *Property.* Generated results and every fixture, across codecs. |
| L5 | **Lossless numerics.** No value passes through an IEEE double unless its type is a float. | *Fixture.* Boundary values for each type in §6.3 on each codec. |
| L6 | **Completeness is reported.** Every `Table` carries `meta.complete`, which is `true` only if the server could not have truncated silently. | *Fixture.* Profile matrix with each overflow mode set to `break`. |
| L7 | **Order-dependent operations need a total order** (§8.4), or they do not compile. | *Fixture.* Compile-error cases. |
| L8 | **Parameters, never splices.** Values reach the server as bound parameters. Identifiers come from the catalog or pass the identifier grammar and are quoted. Raw SQL exists only in marked nodes. | *Property.* Injection fuzz over values, identifiers and parameter type strings; round trip of the parameter encoder. |
| L9 | **Setting independence.** Result semantics do not depend on session settings the client cannot control. | *Fixture.* Every fixture re-run under each profile in §14. |
| L10 | **Pure builders, offline compile.** Everything that does not return a Promise is pure: no network, clock, randomness or storage (§3.4). `tableRef` plus `.sql()` and `.toIR()` need nothing else. | *Fixture.* Suite runs with `fetch`, `Date.now`, `Math.random`, timers and storage removed. |
| L11 | **Authority is explicit.** A plan that arrives from outside the running program is data: validated, never auto-executed, and stripped of raw-SQL nodes in safe mode. | *Fixture.* Malicious permalinks: forged types, a forged hash, unknown function names, raw SQL. |
| L12 | **Roles are closed under the algebra.** Every verb defines the roles of its output. A role a verb cannot preserve is dropped and reported. | *Property.* Every verb over generated role sets. |
| L13 | **Bounded.** Compiling is a fixed sequence of passes with no fixpoint loop. Every plan construct that iterates carries an explicit bound, and `loadPlan` rejects a plan over a node or depth limit. | *Property.* Compile time grows linearly on generated plans. *Fixture.* Oversized plans. |
| L14 | **Known values are checked; discovered values are labelled.** A literal or bound value outside a closed domain does not compile. Every value list and summary carries its standing, its completeness, when it was read and as whom. Nothing observed ever rejects a query, or enters a plan, a result schema or a manifest. | *Property.* Generated domains and literals: closed rejects, declared and observed advise. *Fixture.* A stale snapshot; a list cut by the row bound; two identities under a row policy. |
| L15 | **Compiling is a function.** The output of `sql()` is determined by the plan, the catalog facts the plan touches, the bindings, the capability set, the codec, `now` and the compiler version, and by nothing else: not construction order, object identity, locale, time zone or clock. Equal inputs give byte-identical `sql`, `wireSql`, `params` and `settings`. | *Property.* Generated plans built by different construction paths and compiled in separate processes. *Fixture.* Golden SQL. |

---

## 3. Architecture

### 3.1 Three artifacts

| Artifact | What it is | Portable to |
| :-- | :-- | :-- |
| `Plan` | Versioned JSON over a closed set of nodes. Used for editing, permalinks and sealing. | chdf implementations |
| `CompiledQuery` | `{ sql, wireSql, codec, params, unbound, relative, settings, schema?, opaque, map, checks, ledger, asOf?, planHash, irVersion, compilerVersion }`. `params` are `{ name, type, value }` with `value` in canonical text; wire escaping happens in the transport. A relative time left unresolved names the type to bind it as. | Any ClickHouse client, including chDB in Python |
| `Table` | Immutable columnar result plus `meta` (§13). | The page |

`CompiledQuery` is the interchange format for *running* a query elsewhere. `Plan` is not: a second compiler in another language would drift.

**Canonical `Plan` form.** UTF-8 JSON with an `irVersion` field. An unknown node or a newer major `irVersion` is rejected with `E-IR`. Eight rules govern it:

1. **Structure only.** Output schemas, expression types, derived roles and hashes are computed from the plan and the catalog. They are never stored in a plan and never trusted from one (L11). What an author *declares* is structure, and is stored (below).
2. **Order lives in arrays.** Projections, group keys, measures and sort keys are arrays of `[name, expr]` pairs. Objects hold unordered maps only, with keys sorted. JavaScript enumerates integer-like keys first, so a column named `2024` would otherwise move.
3. **Exact values are tagged strings:** 64-bit integers, decimals, timestamps, NaN and the infinities. `JSON.stringify` throws on a `bigint` and turns NaN into `null`.
4. **One spelling per value.** Durations normalise to one form, so `"5m"`, `[5, "minute"]` and `"300s"` hash alike. An Enum has one spelling, the one the server prints: `Enum8` or `Enum16` with its labels in the order of their numbers, each number once and within the width, however it is numbered. The alias `Enum(…)` is not a type a plan holds (decision 0033).
5. **No generated identifiers.** Node identity is structural, so the same chain built twice hashes the same. A lambda's variable is named by its level, `v` and the number of lambda variables already in scope where it is bound: the parameter of an outermost lambda is `v0`, a lambda inside it goes on counting, and two lambdas side by side each start from the same number. A name that follows from the structure is not a generated one, and `loadPlan` reads a lambda with exactly those names and a variable only where one of them is in scope.
6. **No lowering decisions.** Clause placement, sentinel injection, codec wrappers and `FINAL` resolution belong to the compiler.
7. **Core nodes only.** Sugar verbs (`last`, `valueCounts`, `distinctValues`, `nanToNull`, `agg`, `leftJoin`, `semiJoin`, `antiJoin`), ergonomic shorthand (record-shorthand `filter`, direct-record `select`/`assign`/`agg`/`groupBy`, mapped-key `on`, `asc`/`desc` sort helpers and `sortBy` callbacks) and packs (§5.6) expand when called, before a plan exists. Core includes a `lambda` expression, so an iterative solver expands to `arrayFold`, and `arr.map` and `arr.filter` take a function.
8. **Every string that reaches SQL text is classified:** identifier (quoted), function name (checked against the server's list, or an allow-list in safe mode), type string (checked against the type grammar), or the text of a `sql` fragment, which is the program's own, only a trusted plan holds, and is written as it is (§5.5). Everything else is a bound value (L8). A built-in is named by chdf's own name, from a closed list (§5.1), and that name never reaches SQL text: the printer owns the server function, as it does a kernel's.

**What a plan holds, and what it leaves out.** A plan holds everything that can change a result, a verdict or an error, and nothing else.
- *In the plan:* verbs, expressions, and the three declarations the compiler acts on. A stated type (`.as(type)`) is an `as` node, stated roles (`withRoles`) an `annotate` node, and stated laws (`expect`) an `expect` node. A declaration is about the frame at the point where it is made, so each is a node and none is a field of the plan. Every consumer must meet the laws a plan carries before compiling (§8.3).
- *Beside the plan:* bindings (`bind`) and execution options (the TTL of `cached`, budgets, the codec). They travel with a frame, a sealed entry or a cache key (§11.2). `quantize` is in the plan because it changes which rows a relative time selects.
- *Nowhere at run time:* static-only assertions. `typed<S>()`, `untyped()` and the type arguments of `connect`, `catalog`, `view` and `query` exist for the TypeScript checker and are erased. They cannot change a query, so they are not ledger entries (§5.6, §17).
- *Never stored:* anything derived (rule 1).

The same plan therefore compiles the same wherever it is loaded, which is what I3 asks.

**`planHash`** is a Merkle hash. Each node's hash is computed from its own canonical fields and its children's hashes, when it is first asked for, and is then kept with the node in memory for as long as the node lives (decision 0009). Three things follow:
- Adding a verb costs one hash, not a re-serialisation of the chain.
- Equal subplans are recognised by hash, so a subplan used twice is typed once and emitted once. That saves typing and SQL text, not work. Measured on 26.8 and 26.11 (experiment E9, decision 0019): the server runs a subplan once for each place it is used, whether it is written as a `WITH` name or repeated, so a self-join of a subplan reads its tables twice. Only a CTE marked `MATERIALIZED`, under a server setting that is experimental and off by default, runs once, and chdf does not rely on it.
- Derived schemas, roles and SQL fragments are memoised per node.

The hash is computed locally, never read from a received plan, and is not a cache key by itself (§11.2). Four properties are fixed here, because `sql()` returns it and two implementations must agree:
- It is **synchronous**. `sql()` may not await (L10), which rules out the browser's built-in digest.
- It is **128 bits over each node's canonical bytes**, by a function fixed per IR version. For IR version 0.5 the function is MurmurHash3 x86 128-bit with seed 0, written as the 32 lower-case hex digits of its sixteen output bytes in order. A node's bytes are its canonical JSON with each child node replaced by that child's hash, and a plan's hash is the same function over the canonical plan with `root` replaced by the root's hash.
- It is **computed when asked for, never while a chain is built.** Measured in Node and Chromium on plans of 10, 100 and 1 000 nodes (experiment E7, decision 0009): the function takes 1.5 µs over the bytes of a 10-node plan and 0.12 ms over those of a 1 000-node plan, and two million distinct generated plans gave no collision at 128 or at 64 bits. Hashing one node costs about 5 µs all told, most of it spent producing the canonical bytes, which is more than the 2 to 4 µs of the verb that made the node. So building a chain hashes nothing; the first `sql()` on a chain hashes each node once; and one more verb on a chain already hashed costs one node.
- It is a **fingerprint, not proof of equality**. Where a wrong match would change a result, in merging two subplans and in a cache lookup, the canonical forms are compared as well (I2).

`seal` addresses a query by a SHA-256 of what the server runs (§12.2).

**Determinism (L15).** A compiled query is a function of the plan, the catalog facts the plan touches, the bindings, the capability set, the codec, `now` and the compiler version. The same inputs produce byte-identical SQL. The catalog is one of them: the same plan over a column of a different type is a different query, which is why a cache key carries `catalogVersion` and a sealed hash covers the SQL (§11.2, §12.2).

### 3.2 Packages

One package, `chdf`, with one entry point per row (decision 0003). An entry point is imported and tree-shaken on its own, so each has its own budget. Budgets are targets re-set from measurement at the milestone that first builds the entry point. What has been measured, and what the gates hold on every commit, is in `BUDGETS.md` at the root of the repository, which is the only place those numbers live (decision 0010). A miss forces an explicit scope or split decision (for example, moving `parseSource`/`toSource` out of the core entry point into one of their own if core exceeds its target at M1).

| Tier | Entry point | Contents | Budget (gzip) |
| :-- | :-- | :-- | :-- |
| Core | `chdf` | Builders, `tableRef`, `expr` parser, types, `Plan`, compiler, catalog, probe, `fetch` transport, fallback codec. No dependencies. | 130 KB ceiling **[HYP M1]**, raised from 30 to 40 by decision 0032, to 60 by the owner in decision 0043, to 75 by the owner in decision 0056, to 100 by the owner in decision 0074 and to 130 by the owner in decision 0084, and set from measurement again by the record that closes M1A and at M1B, which measures the complete core; either may split the entry point instead. Measured at M0 (decision 0010): 22.3 KB with 96 of its 238 members built. The `size` gate holds the current figure, which is in `BUDGETS.md` |
| Core | `chdf/guide` | `guide()`, and the data files it is rendered from (§14). Imports nothing from `chdf`, and `chdf` imports nothing from it: the core carries each code's fix and no other part of those files (decision 0022). | 8.7 kB measured (decision 0022). The `size` gate holds the current figure, which is in `BUDGETS.md` |
| Core | `chdf/source` | `toSource()` and `parseSource()` (§5.4). `chdf` imports nothing from it (decisions 0066, 0076). | 26.2 kB measured standalone (decision 0076). The `size` gate holds the current figure, which is in `BUDGETS.md` |
| Core | `chdf/arrow` | The ArrowStream framing check (§9.4), Flechette decode and encode (`Table.toArrow`, `Frame.toArrow`), strings decoded per batch (§9.3), built-in LZ4 Frame decompression. `chdf` imports nothing from it (decisions 0011, 0029, 0078). | 26.9 kB measured standalone (decision 0078). The `size` gate holds the current figure, which is in `BUDGETS.md` |
| Core | `chdf/model` | Declarative semantic model over a catalog: named measures, derived dimensions, declared m:1 relations, `summarize()`, role-driven `rollup()`, and validated JSON requests (`fromRequest()`, `validateRequest()`). `chdf` imports nothing from it (decision 0082). | Measured standalone (decision 0082). The `size` gate holds the current figure, which is in `BUDGETS.md` |
| Core | `chdf/packs/ts` | Time-series functions and static schema helpers (§5.6). | 2–4 KB **[HYP]** |
| Core | `chdf/advise` | Static advisor and cost guard, loaded lazily. | **[HYP M3]** |
| Next | `chdf/console` | Custom element, safe evaluator, grid, and filter controls drawn from `info()` and unbound parameters (§4.4). | **[HYP M4]** |
| Next | `chdf/sealed`, `chdf/seal`, the `chdf` command | Compiler-free runtime (`verifyManifest`, `bindSealedParams`, `createEndpointTransport`, `createSealedClient`); build-time sealer (`seal`, `pruneHashes`); the command-line tool (`pull`, `seal`, `check`, `doctor`). `chdf` imports nothing from them, and `chdf/sealed` imports zero compiler bytes (decision 0083). | Measured standalone (decision 0083). The `size` gate holds the current figure, which is in `BUDGETS.md` |
| Next | `chdf/packs/qf`, `otel` | Quantitative finance (including symbolic differentiation and root solver) and OpenTelemetry packs. | |
| Next | `chdf/packs/exact` | Exact `var`, `std`, `cov` and `wavg` of integers of up to 64 bits, as functions that expand to core nodes. The core computes these in `Float64` (S11, §17); this is the optional import for whoever needs every digit, at two to six times the time (decision 0043). | Not set |
| Next | `chdf/local` | A listed subset of verbs over a fetched `Table` (§5.7). | |
| Deferred | `macro`, `geo`, `graph`, `sim`, DuckDB-WASM, rollup routing | Not on the 1.0 path. | |

**The `chdf` command**

| Command | Does |
| :-- | :-- |
| `chdf pull` | Writes a catalog snapshot and its types (§4.6). `--profile` adds observed values for dimension columns (§4.5). |
| `chdf info [table]` | Prints what `info()` returns: the tables of a database, or one table's columns with their types, roles, domains and comments (§4.4). Reads metadata only. |
| `chdf describe <table>` | Prints `describe()` for a table: one bounded read (§4.5). |
| `chdf check` | Compiles every exported frame offline. Fails on errors; prints advisories and the ledger (§8.3). `--run` executes the run-time checks against a server. |
| `chdf seal` | Emits a manifest and server artifacts (§12.2). |
| `chdf doctor` | Prints the capability table for a connection (§9.1). |
| `chdf guide` | Prints the whole DSL for the installed version: verbs, rules, and error codes with their fixes. Sized for a person or a model to read in one pass **[HYP M4]**. `guide()`, the export of `chdf/guide`, returns the same text in a console. |

**The name on npm.** The package and its binary are both `chdf`, so `npx chdf <command>` runs the tool without installing it.

### 3.3 Runtimes

| Runtime | Supported | Notes |
| :-- | :-- | :-- |
| A page that ships chdf, and its DevTools console | Yes | CORS applies. Completion relies on side-effect-free evaluation. |
| Node 22+, Deno, Bun (scripts and REPL) | Yes | No CORS, no OPFS. Node 20 left support in April 2026. |
| The console of an arbitrary third-party page | No | That page's content security policy may forbid loading a module. |

The static types need TypeScript 5.0 or later, which `const` type parameters set as the floor. JavaScript callers need no compiler.

### 3.4 Effects

Everything is pure except this list (L10).

| Effect | Performed by | Controlled by |
| :-- | :-- | :-- |
| Network | `connect`, `open`, `observe`, `schema`, `estimate`, `explain`, `values`, `describe` and the terminals | Each returns a Promise and goes through `Transport`, which `mock` replaces |
| Clock | Resolving relative times at execution | `sql({ now })` takes the instant as an argument, and without it relative times stay unresolved. A terminal reads the clock once and reports `meta.asOf` |
| Storage | The persistent cache | Off unless enabled (§11.2) |
| Output | `show`, `doctor`, `guide` | Each also returns what it prints |
| Threads and timers | Decompression workers; progress polling | §9.6, §9.7 |

### 3.5 Trusted base

What the laws rest on, stated once.
- **The kernel.** Plan validation, the type table, the SQL printer with its quoting and parameter encoding, and the transport projection. It is kept small, and every query passes through it.
- **The rest is untrusted.** Sugar verbs and packs expand into core nodes before a plan exists, and rewrites transform a plan. The kernel validates every plan it is given and validates it again after the rewrite pass (§10).
- **The server,** behaving as the conformance suite observed on the tested versions (§14).
- **The Arrow decoder and the JavaScript runtime.**
- **Declarations.** Annotated roles and everything else in the ledger (§8.3).

Outside every law: bit-identical floats, server defects, and what happens inside an opaque node.

---

## 4. Catalog and discovery

The catalog is what a user meets first and what chdf leans on most (I1). Before any query is written it answers three questions: what is here, what does each column mean, and what values can it hold. Those answers feed the editor, the checker and the page (§4.4). Together with the roles of §8 they are the **data model**: populated from the server by the rules of §8.5, completed by annotation where the schema is silent, and read through `info()`.

### 4.1 Scope and introspection

**Scope.** `connect({ databases })` sets the eager scope: tables in it get their columns at connect. Without it the eager scope is every non-system database visible to the identity, up to a size budget **[HYP M0]**.

Tables outside the eager scope are name-only handles. `await table.open()` reads that table's columns and returns the full frame. Until then the handle's `c` is empty and its verbs throw `E-UNOPENED`. A table described by a `chdf pull` snapshot is always open. The memoised promise is cleared on rejection, so one network failure does not poison later calls.

**Introspection.** Two metadata statements read the eager scope: one of `system.tables`, with each definition, and one of `system.columns`. Two more read the server's functions, which belong to no database: `system.functions` and `system.aggregate_function_combinators`, against which `fn.*` and `aggFn.*` are checked (§5.5). All of it is metadata: none of it scans data.

| Read | From | Used for |
| :-- | :-- | :-- |
| Tables: engine, sorting, primary, partition and sampling keys, comment, row and byte totals | `system.tables` | `info()`, the advisor, cost hints |
| Columns: type, comment, default kind, key flags, compressed size, statistics types | `system.columns` | Types, hover text, domains, cost hints |
| Constraints: `CHECK` and `ASSUME` expressions | The table's definition in `system.tables` (`create_table_query`), on every server and for every identity; `system.constraints` is not read (decision 0030, which closed O-21). Measured (experiment E6, decision 0017): 26.8 and 26.11 both have `system.constraints`, and on both reading it needs `SELECT ON system.constraints`, which `SELECT` on the user's own table does not give. The definition carries every constraint on both and needs no grant beyond the table's, and the constraints read out of it are those of the system table, 55 of 55. A constraint that names a column the identity cannot read is left out (§4.2) | Declared domains (§4.2) |
| Dictionaries: keys, attributes, comment | The dictionary's definition in `system.tables` (`create_table_query`, engine `Dictionary`), on every server and for every identity; `system.dictionaries` is not read (decision 0033). The column list gives each name its declared type, `PRIMARY KEY` names the keys, and the rest are attributes, apart from the two columns a `RANGE(MIN … MAX …)` clause names, which bound each key's validity and which the server gives neither as keys nor as attributes. Measured (experiment E12): reading `system.dictionaries` needs a grant of its own, which the public identities of play.clickhouse.com and of a ClickHouse Cloud service are refused (error 497), while the same identity reads every dictionary's definition; and `system.dictionaries` and `system.columns` both give the key of a flat dictionary declared `UInt8` as `UInt64`. A dictionary whose definition the identity is not shown is left out | Labels (§4.3) |

Skipping indices and projections are read on demand by the advisor. A table for which `system.columns` lists no column, such as a view whose definition takes a parameter, is not in the catalog: a frame could select nothing from it. Nor is the storage a materialized view makes for itself, which no one named (decision 0033).

**Namespaces (L2).** `chdf.db.<database>.<table>`. Names that are not identifiers are reached as `frame.c["http.route"]` or `frame.col("http.route")`.

**Offline.** `catalog(snapshot)` builds the same namespaces from a `chdf pull` snapshot, with no connection and no request (L10). A snapshot is data from outside the program and is read as a plan is: one this version cannot read is refused whole with `E-IR`, and one past the size limit, 1 000 000 entries counted together or a nesting deeper than 256, with `E-CATALOG-SIZE`. A column whose type the type grammar does not read is opaque by its text, and the rest of the snapshot loads (decision 0033). Frames built from it, or from `tableRef`, compile, check and seal offline, and a terminal on one is `E-OFFLINE`. `chdf.attach(frame)` binds such a frame to a live connection, and `chdf.frame(plan)` does the same for a validated plan (§12.3). One module of frames can therefore be checked in CI, sealed at build time and run in an app. A `Connection` is a `Catalog` with a transport.

### 4.2 Domains

A column's **domain** is what is known about the values it can hold. It has up to two parts, a list of values and a range, and each part has a **standing** that says how far to trust it.

| Standing | Source | A literal outside it | In TypeScript |
| :-- | :-- | :-- | :-- |
| closed | The type: `Enum8`/`Enum16` labels, `Bool` | `E-VALUE` at compile, with the nearest label suggested (S25) | A closed union |
| declared | A recognised `CHECK` constraint; a list a person annotates (§4.3) | Advisory `A-VALUE-OUTSIDE` | A union that suggests (`TStr<Hint>`) |
| observed | Read from the data (§4.5) | Advisory `A-VALUE-OUTSIDE`, only if the list was complete when read | A union that suggests (`TStr<Hint>`) |
| open | Nothing beyond the type | — | The base type |

**Only a type closes a domain.** A `CHECK` constraint is verified on insert and not against rows stored before it was added. An `ASSUME` constraint is not enforced at all, so chdf shows it and never relies on it. An observed list is a fact about one read. None of these may reject a query.

**The closed check is chdf's job.** The server validates an Enum literal in a comparison only under `validate_enum_literals_in_operators`, which is off by default. chdf checks at build time, and turns the setting on when it is changeable.

**Constraints are recognised, not parsed.** Four shapes become a declared domain: `col IN (literals)`, a comparison of a column with a literal, `col BETWEEN a AND b`, and an `AND` of those. Any other expression is kept as text and shown by `info()`. A constraint is `recognised` when it is a `CHECK` of one of the four shapes, and an `ASSUME` never is, whatever its shape: it declares nothing (decision 0033).

**Recognition is by shape, never by comparing expression text** (decision 0030, which closed O-21). The expression is read as the server stores it, out of the table's definition (§4.1), and a server does not store what was written: `BETWEEN` is stored as two comparisons, so the four shapes are three as stored, and one release brackets an expression that another does not (26.3 printed 2 of 55 differently from 26.8 and 26.11). Two texts of one constraint are therefore not expected to be equal, and nothing in chdf compares them.

**A declared domain whose column the identity cannot read is dropped.** A constraint is shown, and declares a domain, only when the identity can read every column it names; the columns an identity can read are the ones `system.columns` lists for it. Measured (E6, and again for decision 0030): to an identity granted `SELECT` on some columns of a table, 26.8 gives the whole definition, constraints on the other columns included, and 26.11 gives an empty one; both list only the granted columns. chdf does not pass on what 26.8 gives: `chdf pull` and `connect()` keep a constraint only when every column it names is one they read for that table. On 26.11 such an identity is shown no constraint of that table, the ones on its own columns included, because the server gives it none.

**Types and observed values stay apart.** A server type never carries observed values, and neither does a plan, a result schema or a manifest (L14). The *static* type of a string column may carry suggestions: `TStr<"NYSE" | "ARCA">` completes those two values and accepts any string. `TEnum` is always closed.

**Semi-structured keys.** For `Map` and `JSON` columns the observed part is a list of keys or paths, read the same way and with the same standing.

### 4.3 Dimensions

A **dimension** is a column people filter and group by. It is a role (§8), so it follows a column through a chain.

Inferred, in this order:
1. The type is an `Enum`, a `Bool` or a `LowCardinality(...)`, which is the table author's own statement that values repeat.
2. A loaded observation found at most 1 000 distinct values **[HYP M3]**.

Annotated, for what a schema cannot say:
- that a column is, or is not, a dimension;
- a declared list of values;
- where labels come from when the stored value is a code: a dictionary and one of its attributes.

ClickHouse has no foreign keys, so the link from a code column to its dictionary is always an annotation. How the lookup is written in a plan is **[OPEN O-20]**.

```ts
const annotated = chdf.annotate([{
  database: "market",
  table: "trades",
  roles: {
    dimensions: [
      ["venue_id", { labels: { dictionary: "ref.venues", attribute: "name" } }],
      ["status", { values: ["new", "filled", "cancelled"] }],
    ],
  },
}]);
```

When `frame.withRoles({ dimensions: [...] })` declares inline string `values` on a `TStr` column in TypeScript (`as const` or tuple literal), the returned `Frame` statically narrows that column's hint union (`TStr<"new" | "filled" | "cancelled">`), enabling editor completion and `.is.<label>` immediately on offline frames. A dimension annotation changes no query result, so it is never a ledger entry (§8.3).

**Declarative semantic model (`chdf/model`).** A table in a `CatalogSnapshot` may also carry optional `measures` (`NamedMeasure`), derived `dimensions` (`NamedDimension`) stored as validated closed IR expression trees (L8, L11; raw SQL fragments refused), and declared `m:1` or `1:1` `relations` (`TableRelation`, decision 0082). `chdf/model` exposes `createModel()`, `summarize()`, role-driven `rollup()`, `validateRequest()`, `fromRequest()`, and `semanticOverlay()`. Every declarative request expands to core plan nodes (§3.1 rule 7): `summarize()` resolves derived dimensions and declared relations, refusing any join whose target lacks §8.4 uniqueness evidence (`E-LAW`); `rollup()` re-aggregates `additive`, `ratio` (via numerator/denominator sums or `wavg`, never averaging a ratio), and `snapshot` measures by their §8.1 roles (`E-ROLE` on unroled columns or cross-entity snapshots); and `fromRequest()` validates untrusted JSON `AnalyticalRequest` objects against the model and an optional `RequestPolicy` (L8, L11).

### 4.4 Where the catalog shows up

**In the editor.** `chdf pull` writes the catalog's types. Every table and column name completes. A closed domain is a union the compiler enforces; a declared or observed list is a union that suggests. A column's hover text is its server type, comment, roles, key flags and domain.

**In a console.** Column namespaces are plain frozen objects (L2), so completion needs no types. `r.side.is.` lists the labels of a closed domain and of any loaded list. Three limits belong to the consoles and not to the namespace (E1, decision 0013): Firefox offers at most 1 500 names until a prefix is typed; no console offers a name that is an integer, such as `2024`, which is reached with `frame.col`; and Node's REPL completes after a dot only, so `http.route` is typed in full there.

**In code.** Six calls, in order of cost.

| Call | Returns | Cost |
| :-- | :-- | :-- |
| `chdf.info()` | Every table with its engine, keys, row and byte totals and comment, and every dictionary | none |
| `frame.info()` | One entry per column: type, roles, domain, comment, key flags, and the catalog column it came from | none |
| `frame.distinctValues(column, options)` | A frame with one row per distinct value (`value`), ordered by value: no counts computed or disclosed | none: it is a verb |
| `frame.valueCounts(column, options)` | A frame with one row per value and its count (`value`, `count`), most frequent first | none: it is a verb |
| `frame.values(column, options)` | What a control needs: each value with optional label and count (`counts: true` by default, `false` to omit counts), and whether the list is complete | one bounded request |
| `frame.describe(options)` | Per column: NULLs, NaNs, distinct count, minimum, maximum and the most frequent values | one bounded request |

`info()` works on any frame. A column that passes through a chain unchanged keeps its domain, comment and origin (§8.1). A computed column has the domain of its type. A column from the right side of a left join keeps them too: it holds the catalog column's values, or NULL where no row met it. Its type text is the catalog's only while its type is the catalog's.

**Autofill is a plan.** `valueCounts` expands to a grouping, a count and a sort; `distinctValues` expands to a grouping (or `DISTINCT`) and a sort with no count column. A `search` is a filter before them: the column's text, in lower case on both sides unless `ignoreCase` is false, begins with the search's text, or contains it (`str.startsWith`, `str.contains`, §5.1). An Enum's text is its label. NULL has no text, so a search leaves it out. A value list is therefore compiled, estimated, cached, sealed and bound by row policies like any other query. On a filtered frame it lists the values that remain, which is what a dependent control needs.

```ts
const day = trades.filter((r) => r.symbol.eq("SPY")).last("1d");
const venues = await day.values("venue", { limit: 50 }); // venues that traded SPY today
const publicSymbols = await trades.values("symbol", { search: "AA", counts: false }); // typeahead without volume disclosure
venues.complete; // true | false | "unknown" (L6)
```

**In forms.** A parameter written without a type takes the type and the domain of the column it is compared with (S25), including inside `between` and `inRange`, so a query never repeats what the schema says. A control that may be left blank uses `param.optional(name)`: when it is omitted, the criterion that mentions it is removed (S26).

```ts
const q = trades.filter((r) => [
  r.side.eq(param("side")),
  r.venue.isIn(param.optional("venues")),
  r.ts.inRange(param("from"), param("to")),
]);
q.sql().unbound;
// side:   Enum8('BUY' = 1, 'SELL' = 2); required: true; closed list: BUY, SELL
// venues: Array(String); required: false; many: true; compared with market.trades.venue
// from:   DateTime64(3, 'UTC'); required: true; compared with market.trades.ts
// to:     DateTime64(3, 'UTC'); required: true; compared with market.trades.ts
```

That is enough for a page to draw each control with no code about the data: a closed list becomes a select, a dimension a typeahead backed by `values()` or `distinctValues()`, a time column a range picker. `chdf/console` does this. Core reports the facts and draws nothing.

### 4.5 Cost, freshness and identity

Discovery reads data on a shared cluster, so it is bounded and labelled (I2, I5, L14).
- **Free first.** Closed and declared domains come from metadata. A range on a base table is asked for as `min`, `max` and `count` with no filter and no grouping, the form the server can answer from column statistics where they exist **[HYP M3]**.
- **Bounded reads.** `values`, `describe` and `observe` read at most `budget.discoveryRows` rows, 10 million by default **[HYP M3]**, through a row-limited subquery. Measured on 26.8 and 26.11 (experiment E5, decision 0016): the subquery delivers exactly the bound and the server stops reading a few blocks later, within about a quarter of a million rows of the bound at four threads and within a million at sixteen; the query sends no setting, so it runs under `readonly = 1`, `readonly = 2` and a profile that forbids changing `max_rows_to_read`. The bound counts rows the subquery delivers, not rows read: a criterion or an order inside it can read the whole table before the bound is met. A read that stops at the bound returns `complete: false`. Reaching the bound is not an error: a partial list that says so is useful, and a silent one is not.
- **A bounded read can fail** (decision 0030). Under a server profile whose own cap on rows read (`max_rows_to_read`) is below the bound plus the overshoot, the server refuses the read with error 158. A cap equal to the bound is such a cap, because of the overshoot (E5: error 158 on 26.8 and 26.11). chdf never sends that setting on a discovery read, so the cap is the server's. The read then throws `E-SERVER` with the server's code and message, which names the cap; nothing is returned as a partial list.
- **On a narrowed frame the bound comes first, then the criteria** (decision 0030). The row bound is applied to the table, under the frame's criteria: a discovery read on a filtered frame looks at the first `budget.discoveryRows` rows the table delivers and applies the frame's criteria to those. The cost promise therefore holds whatever the criterion: at most the bound is read, give or take the measured overshoot. The answer is `complete: false` whenever the bound was reached, and it is then an answer about the rows that were looked at only: a selective criterion can find nothing although rows that pass it exist beyond the bound. The other order, the criteria inside the bound, was measured and is not used: with a selective criterion, or an order that is not the sorting key, inside the bound, the server read all 20 million rows of the table to deliver the bound (E5, decision 0016).
- **A bounded read is biased.** The rows are whichever the server reaches first **[OPEN O-22]**. Narrowing the frame does not move the bound, as the rule above says, so a list that is complete for a period needs the whole read as well: `frame.last("7d").values("symbol", { scan: "full" })`. `scan: "full"` reads everything under the ordinary cost guard (§11.1).
- **Approximations are flagged.** `describe` counts distinct values approximately and says so. `exact: true` asks for exact counts (S11).
- **Every observed answer is stamped** with its standing, its completeness, the time it was read and the identity that read it. Row policies make a value list true for that identity only, so two identities never share one (§11.2).
- **Loading observations is explicit by default.** `await chdf.observe([tables])` reads the dimension columns of the named tables, one bounded request per table, and returns a connection whose catalog includes what it found. `chdf pull --profile` does the same at build time and writes the result into the snapshot, so a page pays nothing at load.
- **`connect({ observe: "auto" })` loads them without being asked.** The same read runs inside `connect()` for tables in the eager scope and inside `open()` for the rest, so namespaces are still built once (L2). It covers at most `budget.discoveryTables` tables in catalog order, 20 by default **[HYP M3]**, and skips any table a snapshot already profiled. It never fails the connection: a table it could not read is left unobserved, and `info()` shows which tables have observations. It suits a console or an intranet tool. A public page should ship a profiled snapshot instead, because every visitor would trigger the reads. Under the `endpoint` transport, which runs sealed queries only, it has no effect.
- **Staleness.** Observations do not enter `catalogVersion`, so a new value changes no plan hash and no cache key. A closed domain can go stale too: when a label is missing from a snapshot, `E-VALUE` names the snapshot's date, the day of its `pulledAt`, so no clock is read (L10), and a result whose Enum type differs from the catalog's sets `meta.schemaDrift` (§6.2).

### 4.6 Views, versions and `chdf pull`

**Parameterized views** have no schema in `system.columns`. They are declared: `chdf.view("name", { params })`, with the schema taken from `DESCRIBE` using sample parameter values, or from a `seal` manifest.

**`catalogVersion`** (`schemaHash` in v0.2) is a hash of the visible `(database, table, column, type)` tuples. Enum labels are part of a type, so a new label changes it. It is part of every cache key. It is the plan hash function (decision 0009) over those tuples in the order the snapshot has them, and `chdf pull` orders them, so two pulls of one model agree. `catalog()` computes it again and refuses a snapshot whose version is another (decision 0033).

**`chdf pull`** writes a catalog snapshot and `.d.ts`. `catalog(snapshot)` loads the snapshot offline (§4.1). Annotations (§4.3) are given at pull time and written into the snapshot as annotated roles, so the `.d.ts` can carry a declared list (decision 0033). `--profile` adds observations. A snapshot built for a public page omits observations and comments unless allow-listed (§12.2). Two costs are gated. The first is type-check cost on a large catalog: a 1 600-column table, a 300-table catalog and five 200-value suggestion lists check in under a second on the current compiler and in about two on TypeScript 5.0, and the `type cost` gate holds the compiler's instantiation count for that program at the number in `BUDGETS.md` (decision 0010). The second is the size of a suggestion union, 200 values **[HYP M1]**. Compile time does not set that limit: 3 200 values a column cost 16 % more instantiations than 200.

---

## 5. Language

### 5.1 Frames and column references

A `Frame` is an immutable plan node plus its schema. Its connection, if any, lives in a module-private `WeakMap`.

**Zero-allocation namespace reuse.** Schema-preserving verbs (`filter`, `sortBy`, `limit`, `last`, `distinct`, `cached`, `bind`, `expect`) reuse their input frame's frozen `c` object directly rather than re-allocating column expressions on every step. A verb that adds, drops, renames, re-types or narrows a hint union builds one new frozen namespace (L2) and allocates only the expressions of the columns it changes: every other column expression is shared with the input frame, which is sound because a reference carries no lineage (below). Measured in Node, Chromium and Firefox at 50, 400 and 1 600 columns, for the verbs that are built (E1, decision 0013): a schema-preserving verb costs about 1 µs or less at any width; a schema-changing verb is linear in the width, 25 to 48 µs on 400 columns and 155 to 226 µs on 1 600, which is about a twentieth of compiling the chain it belongs to. In Node, `assign` on 400 columns allocates 54 objects and 64 kB, of which one object is an expression. Getters and a Proxy were measured as alternatives and neither is used: getters cost 2.6 to 6.6 times as much to build, and no console completes a Proxy.

**Column references resolve by name in the frame where they are used.** `trades.c.price` is a reference to "the column called `price`", with a type hint. Using it in a later frame is valid if that frame has a compatible `price`; otherwise `E-NAME` with suggestions. References carry no lineage: roles, domains and origins are derived from the plan, verb by verb (§8.1).

Callback records are the frame's `c` at that point in the chain, so they are always schema-correct. They are the recommended form after any verb that changes the schema. In joins the callback receives `(l, r)`. References taken from `l` and `r` carry their side.

Accessors hang off *expressions*, never off namespaces: `.is`, `.values`, `.str`, `.bytes`, `.dt`, `.arr`.

**Built-ins.** `.str.*`, `.bytes.*`, `.dt.*` and `.arr.*`, a map's `keys()` and the `plus()` and `minus()` of a date or a time are the built-ins: a closed list of 25 names (contracts: `Builtin`), each a `builtin` node of the plan named by chdf's name, never by the server function that lowers it (§3.1 rule 6). The node's `args` hold the receiver, then every argument that is a value or an expression, in the order written; a JavaScript value is a literal, so a start, a length and an index are `Int64`, a needle, a prefix, a suffix and a pattern are `String`, and the value of `arr.contains` has the element's type (S23). The needle of `str.contains` and the prefix of `str.startsWith` are also what the `search` of `distinctValues` and `valueCounts` writes there (§4.4): a `String` parameter, or the `str.lower()` of it or of a literal. Its `options` hold what is not an expression: the step and the zone of `dt.floor`, the zone of a part of a date, and the length of `plus` and `minus`. `loadPlan` reads an argument only in the shape a builder writes it, a literal of the type above where that type is fixed; what depends on the receiver or on the value (the element's type for `arr.contains`, a start of 1 or more, a length of 0 or more) is checked at plan compile. An argument or an option a built-in does not take is `E-TYPE`, never dropped. `functions.json` lists each with its receivers, arguments, options and result type, one row for each signature (§14): a `Date` offers `.dt.year()`, `.dt.month()`, `.dt.day()` and `.dt.floor()` and no zone, and its `plus()` and `minus()` give a `Date`, so the static types refuse what the next lines make `E-TYPE` on one. What each means:
- `str.len` counts characters and `bytes.len` bytes. `str.lower` and `str.upper` work by character, beyond ASCII, as Unicode maps each: a final sigma is `ς`, and `İ` is two characters in lower case. A `FixedString` is read as its text, padding and all.
- `str.slice(start, length?)` is by character and `bytes.slice` by byte, which can cut a character. Positions count from 1, as `arr.at` does: `start` is 1 or more and `length` 0 or more, and anything else is `E-TYPE` at plan compile.
- `str.contains`, `str.startsWith` and `str.endsWith` look for a substring, case kept: as text, never as a pattern. `str.like` is the server's `LIKE`: `%`, and `_` for one character.
- On a time, `dt.year`, `dt.month`, `dt.day` and `dt.hour` are read in `tz`, else in the column's zone; with neither they are `E-TYPE`. `dt.minute` and `dt.second` are read in the column's zone, else UTC. `dt.floor` is the first instant of the bucket, as a time, and a step of a day or more needs a zone as a bucket does (S15).
- On a `Date`, `dt.year`, `dt.month` and `dt.day` read the calendar date and take no zone: a `tz` given is `E-TYPE`. `dt.hour`, `dt.minute` and `dt.second` are `E-TYPE`: a date has no time of day. A date stands for the instant it begins at: 00:00 in a zone, UTC unless one is given (decision 0069). `last` on a `Date` takes the zone as `tz` (§11.3). `dt.floor` and `resample` on a `Date` follow the same rule (decision 0085): calendar and whole-day steps floor calendar dates from `1970-01-01` to the first instant of that date in `tz` (`UTC` unless given), as a `DateTime64(0, tz)` (or the step's precision for sub-second steps).
- `arr.at` counts from 1, and from the end below 0, and is NULL out of range, 0 included. `arr.contains` compares by `eq`. `arr.map` and `arr.filter` take a function of the element, which the plan holds as a `lambda` (§3.1 rule 5). `keys()` gives the keys of a map, in its order.
- `plus` and `minus` move a time by a fixed length, in a type fine enough to hold it (a `DateTime` plus 5 ms is a `DateTime64(3)` in the same zone), or by a calendar length counted in the column's zone; on a column with no zone a calendar length is `E-TYPE`. On a `Date`, a whole number of days or a calendar length gives a `Date`, by the server's rule: the day is kept, or the last day of the month where there is no such day. Any other length is `E-TYPE`.

`fn.<name>` (§5.5) reaches a server function chdf does not list, as a `call`.

```ts
import { connect, tableRef } from "chdf";
import * as ts from "chdf/packs/ts";

const chdf = await connect({ url, auth });
const trades = chdf.db.market.trades; // or tableRef("market", "trades", schema), offline

const bars = trades
  .filter((r) => [
    r.symbol.eq("SPY"),
    r.side.is.BUY,
    r.ts.inRange("2026-10-05T14:30:00Z", "2026-10-05T14:40:00Z"),
  ])
  .resample("5m", { on: "ts", by: ["symbol"], tz: "UTC" })
  .agg((r) => ({ volume: r.qty.sum(), vwap: r.price.wavg(r.qty) }))
  .sortBy("symbol", "ts");

bars.sql(); // synchronous CompiledQuery, no network
const tb = await bars.head(20); // compiles LIMIT 21 to detect truncation
```

### 5.2 Verbs and terminals

Each verb is specified by four things: output schema, effect on row order, effect on roles (§8), and effect on SQL staging (§10). No table states the staging effect yet: `verbs.json` leaves it empty for every verb until the staging pass is built.

| Verb | Schema | Order | Notes |
| :-- | :-- | :-- | :-- |
| `filter` | same | kept | Variadic predicates are ANDed. |
| `select`, `drop`, `rename` | subset / renamed | kept | |
| `assign` | adds or replaces | kept | Replacing a column removes that column's role. |
| `sortBy` | same | total if keys are unique | S2. A UUID sorts by its second half first, so one that begins with its time does not sort by time. |
| `limit` | same | kept | On an unordered frame the result is arbitrary and flagged (`A-NONUNIQUE-ORDER`). The terminal `head(n)` is `limit(n)` with a truncation probe (§9.5). |
| `limitBy` | same | kept | First `n` rows of each group of `by` in the frame's order (`LIMIT n BY`, O-26, decision 0093). NULL keys group as one (S5). Needs a total order within `by` or raises `A-NONUNIQUE-ORDER`; proves uniqueness on `by` when `n` is 1. |
| `last` | same | kept | Sugar for a filter on the event-time column against a relative time (§11.3). |
| `distinct` | same | none | |
| `distinctValues` | `value` | total by `value` | One row per distinct value of a column, without counts. NULL is a value unless `dropNull` (S5). §4.4, §12.2 |
| `valueCounts` | `value`, `count` | total: count, then value | pandas' `value_counts`: one row per value of a column with its row count. Expands to `groupBy`, `count` and `sortBy`. NULL is a value (S5). §4.4 |
| `nanToNull` | float columns become nullable | kept | Converts NaN to NULL in every float column: pandas-style missing values in one call (S3). |
| `groupBy().agg()` | keys + reductions | none | S4, S5 |
| `agg` | reductions | one row | The whole frame as one group: `groupBy` with no keys (S4). |
| `resample().agg()` | bucket + keys + reductions | none | S16 |
| `join`, `asofJoin` | merged | none | S6–S9, S20 |
| `union` | same | none | Schemas must match by name and type. |
| `latestBy` | same | none | S10 |
| `pipe(fn)` | whatever `fn` returns | — | The extension point (§5.6). |
| `untyped`, `typed` | dynamic / as stated | kept | Switch the static schema off and on, for generic code. No effect on the plan. |

**Ergonomic shorthand (decision 0080, §3.1 rule 7).** All expand to core plan nodes when called:
- `filter({ col: value, col2: [a, b] })` accepts scalar literals, untyped placeholders (`param` / `param.optional`) and literal arrays with static column and closed/hint domain completion, expanding to `eq` and `isIn` ANDed; entries with value `undefined` are skipped.
- `select({ alias: "col" })` projects and renames inline (accepting column names or row expressions) without a callback; `assign`, `agg`, `groupBy` and `resample().agg()` also accept direct records without a `() =>` wrapper.
- `groupBy((r) => ({ ... }))` accepts computed key expressions directly into the core `aggregate` node.
- `join` accepts mapped keys `on: { leftKey: "rightKey" }`: left key names are kept, right keys merge and drop, and colliding non-key right columns take `suffix` (S9); `leftJoin`, `semiJoin` and `antiJoin` expand to `join` with `how: "left"`, `"semi"` and `"anti"`.
- `r.col.asc()` / `r.col.desc()` (`SortOps`) and `asc("col")` / `desc("col")` construct `SortKeySpec` values accepted in `sortBy` and `orderBy`; `sortBy` also accepts callbacks `(r) => ...`.

**Declarations** (plan nodes, §3.1): `expect` (§8.3), `withRoles` (§4.3, §8), and `.as(type)` on an expression (§5.5).

**Execution options** (beside the plan, §3.1): `cached`, `bind`.

**Terminals:** `collect()`, `head(n)`, `scalar()`, `stream()`, `show(n)`, `toArrow()`.

**Inspection, no network:** `sql()`, `toIR()`, `advise()`, `checkCausal()`, `roles()`, `ledger()`, `info()` (§4.4).

**Inspection, one metadata request:** `schema()`, `estimate()`, `explain()` (the server's `EXPLAIN`).

**Discovery, one bounded request:** `values()`, `describe()` (§4.4, §4.5). pandas' `info()` and `describe()` lend their names: structure from the first, statistics from the second.

**Sources besides a live catalog:** `tableRef` and `catalog(snapshot)` offline (§4.1), `chdf.frame(plan)` for a validated plan, `chdf.view`, `chdf.query`, and `chdf.inline(rows, schema)`, which binds a small client-side table as parameters.

### 5.3 Reductions

A reduction is a kernel, optional combinators and an optional scope.
- **Kernels:** `count`, `sum`, `mean`, `min`, `max`, `nunique`, `std`, `var`, `cov`, `corr`, `quantile`, `wavg`, `first`, `last`, `ewm`, `rowNumber`, `rank`, `denseRank`.
- **Combinators:** `.where(pred)`, `.distinct()`.
- **Scopes:** `none` (no scope, inside `.agg(...)`), `roll.time` and `roll.rows` (`.roll(...)` over elapsed time or over a count of rows), `cum` (`.cum(...)`), `over` (`.over(...)`).

What a kernel is where a rule does not say: a reduction is NULL where it has too few values to be defined (S4: none; S12: fewer than ddof + 1), and otherwise what its formula gives in IEEE arithmetic (decision 0041). `wavg(w)` is $\sum x w / \sum w$ as a true division (S14) over the rows where both are present (S21), computed in `Float64` from the values as `Float64`, an integer too (S11, §17): weights that sum to zero give ±inf by the sign of the numerator, or NaN where it is zero too. That is the fast form, and the owner's ruling (decision 0041). The quotient of the exact sums of two integer columns is written out, `x.widen().mul(w.widen()).sum().div(w.widen().sum())`, at about twice the time (§17). `.distinct()` is the reduction over the distinct values of its argument, or the distinct tuples of its arguments, under S5's equality, after `.where`; `sum({ minCount: k })` under it counts distinct values, `min`, `max` and `nunique` are what they are without it, and `count()`, which has no argument, refuses it (`E-COMBO`).

`first` and `last` are the value of the first and the last row in the reduction's order whose value is not NULL: NaN is a value (S3), and with no such row they are NULL (S4). `ewm({ halflife })` is $\sum w_i x_i / \sum w_i$ over the rows whose value is present, in `Float64` from the values as `Float64`, with $w_i = 2^{-d_i / h}$: for a halflife in rows $d_i$ is the number of those rows after row $i$ in the order, and for a halflife in time it is the time from row $i$ to the last of them, measured on the first key of the order, which is a time; a row whose time is NULL is skipped. With no row it is NULL (S4). The order is the reduction's `orderBy`, total within its group (S1). Where none is given, the verb that takes the reduction writes the frame's event time and tie-break into the plan when it is called, ascending with NULLs last (§8.5); with no event time there is no order, `E-ORDER`. A plan that arrived as data and names no order is `E-ORDER` too: a role writes no SQL, so the frame's roles do not supply one. An order's keys may go both ways: a key against the first key's direction is turned over by a function of its type, which keeps its NULLs and NaNs where S2 places them (decision 0067). A text, a `UUID` or an IPv6 against the first key's direction, and a halflife in time on a `Date`, refuse by name. Under `.distinct()` each of the three is `E-COMBO`, since a distinct value stands in many rows and has no one place in an order (decision 0058).

A time window runs over one time column, `on`, which defaults to the event-time role. A window is written before it meets the frame whose role that is, so the verb that takes it writes the column in; until the windows are lowered (M2), `roll` over time refuses by name without `on`. Its length is elapsed time in fixed units, up to weeks. Months, quarters and years are not window lengths, because a `RANGE` frame cannot express them. Calendar-shaped windows come from a pack with a calendar table.

**Validity is data, not a claim.** Each kernel declares whether it needs an order, has a mergeable state, and may be used in a window. The normative artifact is a matrix, `reductions.json`, with one cell per `(kernel, combinator, scope)`: `ok`, `error(code)` or `needs(capability)`. Cells are established by executing against the reference servers: `tools/reductions.ts` runs the SQL chdf writes for each cell against the reference interpreter, and a cell it does not establish stays unknown, saying what it waits for. Pass 1 compiles a reduction only where its cell is `ok` (decision 0041). An invalid combination is `E-COMBO`.

**Composites.** A scope applied to an expression over several reductions distributes to every leaf on one shared window, and defines one sample (S21):

```ts
const beta = (ret, mkt) => ret.cov(mkt).div(mkt.var());

frame.assign((r) => ({
  beta63: beta(r.ret, r.mkt_ret)
    .roll({ window: "63d", on: "ts", by: "symbol", minPeriods: 40 }),
}));
// support: "joint" by default: cov and var both see only rows where ret and mkt_ret are present
```

Mixing scoped and unscoped leaves in one expression is `E-COMBO`.

**Where a window stands.** A window is a row expression of a projection, `select` or `assign`, and is evaluated over the rows of its stage: a filter, a grouping, a distinct or a limit before it is its input, and a filter after it restricts its output (S18). Pass 2 may push a filter below a window only as a widened scan predicate while keeping the exact filter above it (§10, decision 0090). Each reduction under a window is its kernel, as in an aggregation, made a window function, and is held to `E-ROLE` just as an aggregation is (snapshot `sum` admitted only under `over({ by })` with `eventTime` in `by`; decision 0090); `over({ by })` is its partition (unpartitioned when `by` is omitted), a NULL key one partition and a float key by what it means (S5). `cum({ by, orderBy })` is the same partition and, for each row, its rows from the first in the order to the row itself: a frame of rows, which is a frame of values because the order is total within the partition (S1), its keys placed as S2 places them (decision 0071). `roll({ rows, orderBy })` is the row and the `rows − 1` rows before it in that order, and below `minPeriods` rows of the joint sample in that frame it is NULL, whatever the support (S21, decision 0072). Ordered windows (`cum` and `roll`) given no `by` take the frame's `entityKeys` (with `by: []` opting out), and a first, last or ewm under a window given no order, and a `cum` or a window of rows given none, take the frame's event time and tie-break, written by the projection (§8.5, decision 0090). A window in a filter, a sort key, a key or a measure of an aggregation, a join's condition, or inside another window refuses by name until it is staged: assign it first (decision 0070).

**Ranks.** `rowNumber()`, `rank()` and `denseRank()` are a row's place in the order of its partition, from 1, as a `UInt64`, and are kernels only under `over` (decision 0065): without a scope, under another, or with a combinator they are `E-COMBO`. Each takes an `orderBy`, or the frame's event time and tie-break, written by the projection (§8.5). `rowNumber` numbers the rows one by one, so its order must be total within the partition (S1). `rank` gives the rows that tie in the order the place of the first of them, and `denseRank` one more than the number of distinct places before them; neither depends on how tied rows are taken, so their order need not be total (decision 0073). Keys are placed as S2 places them, and two keys tie where S5 makes them one value.

**Window sizes and changes.** `minPeriods` is 0 when it is not given, and the node always writes it: a window is a set of rows, and a reduction over it gives what S4 gives over those rows, so `sum` and `count` over a window with no value are 0 and the others NULL. `pctChange(n)` is $(x - \text{prev}) / \text{prev}$, where `prev` is `shift(n)`, as a `Float64`: the difference is exact where $x - \text{prev}$ is, so the quotient rounds once. For a decimal the node will be the difference, taken exactly, divided with each side cast to `Float64` first, because a decimal quotient would be a decimal (S13); decimal subtraction waits for S13's arithmetic, so until it is built `pctChange` of a decimal refuses by name. Like `fillNull` and `diff`, it is written with the nodes there are.

### 5.4 `expr`

`expr` is a tagged template that parses a formula into the same expression tree the fluent methods build (decisions 0059, 0081). `where` is the predicate-typed form of the same grammar: its static type is `Expr<TBool, boolean>`, so it stands directly in `filter()`, `.where()` on a reduction, and `when()` without `expr<TBool>` or a callback wrapper; at run time it refuses reductions (`E-COMBO`) and non-boolean expressions (`E-TYPE`).
- Bare identifiers are column references by name (§5.1): a word that is no keyword, or any name in double quotes, with `""` for one quote.
  - Written in a verb's callback, a name is that frame's column, with its type, so a literal beside it takes that type (S23). A name the frame lacks is `E-NAME`.
  - Written outside a callback, a formula is parsed immediately and bound against a frame's typed columns when a verb receives it (or when composed through boolean, reduction, `as`, `when`, sort-key, or formula combinators and then passed to a verb). On a schemaless frame, or if an unsupported fluent method is called on an unbound literal-bearing formula outside a frame, a literal beside a column of unknown type is still `E-TYPE` (S23).
  - In a join's condition a name says no side, and is `E-NAME`: interpolate the column from its side.
- Interpolated JavaScript values become bound parameters. Interpolated expressions (including reductions in `expr`) splice in as trees. A value is given to its method as a JavaScript value is, so `x + ${1}` is `x.add(1)`.
- Literals are numbers, strings in single quotes with `''` for one quote, `true` and `false`. A number is given to its method as written: as its exact text beside a decimal, except as an exponent, and as a `bigint` past $2^{53}$. A minus before a number makes it a negative number. A value on the left of an operator takes the type of the expression on its right (S23), and two values each take their own type, as the arguments of `fn` do (§5.5). `null` waits for `lit(null, type)`.
- Function calls resolve against the built-in list, the §5.3 reductions (`count`, `sum`, `sumOrNull`, `mean`, `min`, `max`, `nunique`, `quantile`, `median`, `std`, `var`, `cov`, `corr`, `wavg`, `first`, `last`), or `fn.<name>` (§5.5). Anything else is `E-NAME`. A built-in takes its receiver first, and its zone last where it takes one: `str.lower(name)`, `dt.year(ts, 'UTC')`. A reduction call delegates to its fluent method, obeying S3, S4, S11–S14, `E-COMBO` and `E-ROLE` (`expr\`sum(price * qty) / sum(qty)\``, `expr\`quantile(price, 0.95)\``, `expr\`count()\``); `std`, `var` and `cov` take an optional trailing `ddof` argument (`0` or `1`). Because reduction names are not keywords, columns with those names remain valid identifiers when not called. `arr.map` and `arr.filter` take a function, which a formula does not write (`E-TYPE`).
- Precedence, low to high: `or`, `and`, `not`, comparisons, `+ -`, `* / %`, unary minus, `^` (right-associative). Each operator is the method it stands for. The comparisons are `=`, `!=`, `<`, `<=`, `>` and `>=`, and do not chain. A keyword stands between spaces.
- `/` follows S13 and S14.

There is no assignment, member access or statement syntax. The grammar is published as EBNF, `spec/expr.ebnf`, with the parser's test corpus, `spec/expr.corpus`. On every text of the corpus the parser and the grammar agree. A formula the grammar does not read is `E-TYPE`, and the error says at which character.

**Canonical source.** `toSource(plan)` prints a plan as one canonical chain, and `parseSource(source, options)` parses that text back to the same plan without `eval`; both are exported from `chdf/source` (§3.2, decisions 0066 and 0076). A permalink carries this text, which a person or a model can read, instead of JSON. The chain grammar is published as EBNF beside the `expr` grammar, `spec/source.ebnf`, with the reader's test corpus, `spec/source.corpus`, and frozen with the IR version. The grammar reads every text `toSource` writes, and on every text of the corpus, and on texts made by changing texts `toSource` writes, the grammar and `parseSource` agree (decision 0061). Fixtures and golden tests are written in this form, so it is built at M1B, before the console (§15).

The owner chose its form (decision 0060, O-24):
- *A fluent chain.* The first line is `chdf` and the IR version, `chdf 0.5.0`. The plan's grid, where it has one, follows: `chdf 0.5.0 grid 1m`. Then `scan(database, table)` and one verb a line: `.filter(...)`, `.select(name: expr)`, `.groupBy(key: expr).agg(name: expr)`, `.sortBy(expr.desc())`, `.limit(10, offset: 5)`, `.join(plan, on: ['k'])`.
- *Expressions are method calls*, one for each node of the plan, as the fluent methods name them: `price.mul(qty).gt(10:Float64)`.
- *Every literal carries its type*, `10:Float64` and `'SPY':String`, so the text reads without a catalog.
- *Names.* A column is a bare name, or one in backquotes, and `price@left` on a side of a join. A parameter is `$name`, with `[]` for a list, `?` where it may be omitted, and `:Type` where it has one.
- *Durations and the rest.* A duration is `5m`, and a sort key `expr.asc()` with `.nullsFirst()` where its NULLs come first. Everything else is written as the plan holds it, in records `{ k: v }` with sorted keys and lists `[a, b]`, strings in single quotes.
- *Reading it.* What `parseSource` reads is handed to `loadPlan`, so it is refused, safe mode and limits included, as that plan would be: `E-IR`, with where. A text the grammar reads can still be the loader's to refuse, such as `limit(-1)` or a literal without its type: the grammar says how a plan is spelt, and the loader what a plan may be.

### 5.5 Escape hatches

- **`fn.<name>(...args)`** calls any scalar function the server lists, and **`aggFn.<name>(...args)`** any aggregate. Arguments are expressions or parameters. The return type comes from the type table if known, else from the server (§6.2).
- **`sql`** is a tagged template producing a raw fragment. Interpolations become parameters or spliced expressions. ``chdf.query(sql`SELECT ...`)`` is a frame source whose schema comes from `DESCRIBE`.

What each takes and gives (decision 0055):

- **Arguments.** An expression is a node. A plain value is a literal of its own type, so it travels as a parameter: an integer `Int64`, any other number `Float64`, a `bigint` `Int64`, else `UInt64`, else `Int256`, a string `String`, a boolean `Bool`, a `Date` `DateTime64(3, 'UTC')`. A parameter needs a type of its own, `param(name, type)`: nothing beside it gives one (S25). `null` waits for `lit(null, type)`.
- **Grain.** A call or a fragment is a reduction where what it holds is, and else a row expression; it may not hold both (`E-COMBO`). An aggregate holds row expressions and is a reduction. A fragment whose own text reduces, such as ``sql`sum(${x})` ``, is still a row expression: a server aggregate is called with `aggFn`.
- **Type.** The type table knows no server function yet, so what a call or a fragment gives has no type offline: it can be selected, grouped by and tested for NULL, and takes no other operator until `.as(type)` states one (`E-TYPE`).
- **The name.** A call is held at plan compile to the list of functions of the server that the catalog snapshot of the plan's tables was pulled from: a name it does not list is `E-NAME`, a scalar called with `aggFn` or an aggregate with `fn` is `E-TYPE`, since an aggregate in a row expression would make the whole query an aggregation. An aggregate is one the server lists, or one followed by combinators the server lists (`sumIf`, `uniqStateIf`). A frame whose tables are in no such list, a `tableRef` among them, compiles no call, unless the plan was read in safe mode with the name in `allowFunctions`, which is then the check. Names are matched as written.
- **The text.** A fragment's text is written as it is, the whole in parentheses and each interpolation in parentheses of its own, so a fragment is one operand. Its text names no column: a column goes in as an interpolation, since the stage it is read in names it.
- **Parameters of a call.** `params`, the parameters of a parametric aggregate such as `quantile(0.5)(x)`, are empty: no builder writes them yet, and `loadPlan` refuses a call that has some.

Both mark their output **opaque**: roles are dropped (L12), `checkCausal` reports the node, pruning does not look inside it, and safe mode and `seal` refuse it unless allow-listed.

`.as(type)` states the type of an opaque expression without converting it. The statement is part of the plan, an `as` node, so the plan compiles the same wherever it is loaded, and it is a ledger entry (§8.3).

### 5.6 Extension contract

A pack is a module of pure functions:
- `(options) => (frame) => Frame`, used as `frame.pipe(ts.ohlcv({ ... }))`
- `(...exprs) => Expr`, used as `qf.bsPrice({ spot: r.spot, ... })`
- optional role overlays (§8). Pack-defined advisories are not part of 1.0.

Packs MUST NOT patch prototypes, add keys to column namespaces, or rely on type augmentation. They build on the public constructors (`Builders`) for plan and expression nodes and on the role API. A reduction outside the kernel set is either a composite of core kernels or a server aggregate called through `aggFn`.

**Static typing for packs.** The operators of a column are a conditional type of its `DType`, so inside code that is generic in the schema they do not resolve, and `Frame<S>` is invariant in `S`. Generic code therefore has one shape: take the frame as `frame.untyped()`, build with column names as strings, and state the result with `.typed<Out>()`. Two things keep that honest.
1. **`Out` is computed, not guessed.** Core exports the schema-level helpers a pack needs to derive its output schema from its input: `PreserveCol`, `SumCol`, `MeanCol`, `FloatCol`, `CountCol`, `NumericKey` and `TemporalKey`. `ts.ohlcv({ on: "ts", every: "5m", price: "price", size: "qty" })` then keeps `TDecimal` apart from `TFloat` and widens `UInt32` to `UInt64` in its declared type.
2. **`typed` is static only.** It is erased, so it cannot change the query: run-time types come from the catalog, and the schema that arrives with the data is authoritative (§6.2). It is therefore not a ledger entry. A pack whose declared `Out` is wrong has a type bug, and the TypeScript suite catches it by asserting each pack's declared schema against a compiled example (§14).

A function that accepts any frame takes `AnyFrame`, which exposes every schema-independent inspection, binding and terminal method (`sql`, `toIR`, `advise`, `checkCausal`, `bind`, `cached`, `collect`, `head`, `show`, `stream`, `toArrow`, returning `AnyTable`). The default `FrameFn` is the dynamic shape: `frame.untyped().pipe(fn)`.

**Packs expand to core nodes when called.** A `Plan` therefore contains only core nodes, and permalinks, sealed manifests and other consumers never depend on a pack being present.

Anything iterative MUST return its diagnostics. A root solver returns `{ value, residual, converged }`, never a bare number.

### 5.7 Local execution

`chdf/local` runs a *listed* subset of verbs over a fetched `Table`: `filter`, `select`, `sortBy`, `head`, and `groupBy().agg()` with `count`, `sum`, `min`, `max`, `mean`. Each is parity-tested against the server on the fixtures. Anything else is `E-UNSUPPORTED-LOCAL`. It is not a second backend for arbitrary plans.

---

## 6. Types

### 6.1 The client lattice and two-stage checking

The client models a closed subset: `Bool`; `Int8`–`Int256` and `UInt8`–`UInt256`; `Float32`/`Float64`; `Decimal(P, S)`; `String`/`FixedString`; `Date`/`Date32`; `DateTime(tz)`/`DateTime64(p, tz)` at any precision from 0 to 9; `Enum8`/`Enum16`; `UUID`; `IPv4`/`IPv6`; and the wrappers `Nullable`, `LowCardinality` (over any type the server allows, not only strings), `Array` and `Map`. A `Tuple` is parsed and transported, and to the client it is opaque: it has the operators every type has, which the next paragraph lists, and no others.

Every other type is `Opaque(typeString)`. An opaque column can be selected, passed to `fn.*` and transported as text (§9.3). Its client-side operators are those every type has: `eq`, `ne`, `isIn`, `isNull`, `notNull`, `fillNull`, `cast`, `as`, `asc`, `desc` and `shift`, and the reductions `count`, `nunique`, `first` and `last`.

A server type never carries observed values. The static type of a string column may carry suggestions (`TStr<Hint>`), which complete in an editor and constrain nothing (§4.2).

**Static TypeScript errors versus synchronous plan-compile errors.** Because TypeScript's `number` type encompasses both integers and floats, checks are split cleanly across two offline stages:
- **Static TypeScript checks (`tsc`):** column existence, operator availability per `DType`, closed `TEnum` labels, `u64`/`i64` mixed-sign arithmetic (`TInvalid`), a decimal beside a float and a `Date` beside a `DateTime` in a comparison or as an endpoint of `inRange` (`Peer`, `TimeBoundExpr`; S27), an Enum as the operand of a string's `lt` to `ge` (S2), reduction versus row-expression placement, `asofJoin` required `tieBreak`, and `Placeholder` placement.
- **Synchronous plan-compile checks (`.sql()`, `.toIR()`, pure and offline):** fractional or out-of-range JS `number` literals passed to `TInt` or `TDecimal` (S23 -> `E-TYPE`), the format of timestamp and decimal text (`E-TYPE`; S15, S23), `reductions.json` cell combinations (`E-COMBO`), total-order verification (`E-ORDER`), role violations (`E-ROLE`), a column reference used in a frame that lacks the column (`E-NAME`, §5.1), names that collide after `rename`, `assign`, `agg` or a join (`E-DUPCOL`), parameter consistency and placement (`E-PARAM`, `E-TYPE`; S25, S26), a NaN written or bound as an operand of a comparison, a bound of `between` or an entry of an `isIn` list (`E-TYPE`, with the fix `isNaN()`; S27), a `Date` beside a `DateTime` as the `time` pair of `asofJoin`, which the static types leave as two column names (`E-TYPE`; S27), the divisor of `floordiv` and `mod` beside an integer dividend (`E-TYPE`, S14), a decimal result with more places than digits and a float weight beside a decimal value in `wavg` (`E-TYPE`, S13), the limits of a slice and what `.dt`, `plus` and `minus` take on a `Date` or on a time with no zone (`E-TYPE`, §5.1), the `on` of a time window, which the static types take as any column reference, given as a column that is not a time or as an expression (`E-TYPE`, S17), and everything on a dynamic frame, a decimal beside a float and a `Date` beside a `DateTime` among it (`E-TYPE`; S27).

The second list is as normative as the first. Each entry has a case in the plan-compile negative suite (§14), because the static types cannot hold it.

**The rules are tested, not trusted.** For every operator and type pair in the lattice, the conformance suite compares the client's inferred type with the server's `DESCRIBE`. A divergence is a bug in the client table.

### 6.2 Three levels of schema knowledge

| Level | Source | Cost |
| :-- | :-- | :-- |
| Offline | Catalog or `tableRef` schema plus client rules. `sql().schema` is present when every node is typed, otherwise absent with the opaque nodes listed. | none |
| Online | `await frame.schema()` runs `DESCRIBE (query)`, cached by `planHash`. | one metadata request |
| Result | The schema that arrives with the data is authoritative. A mismatch with the offline schema sets `meta.schemaDrift`. | none |

A schema chdf derives offline, `sql().schema` and a frame's own, names each type without `LowCardinality`, and its `dtype` has no such wrapper: the server adds and drops that encoding by itself (a comparison on a `LowCardinality(String)` column comes back `LowCardinality(UInt8)`), and deriving where it survives would be a second type table. The schema that arrives with a result keeps the server's text, and `meta.schemaDrift` compares the two with `LowCardinality` taken out of both, so the wrapper alone is never drift. `sql().schema` is not emitted until a comparison is typed as the server types it (issue #78; decision 0032).

An operation whose lowering depends on a type that is unknown offline, such as decimal division, `nanToNull()` or a time window, is `E-TYPE`. The compiler never guesses.

### 6.3 JavaScript representations (L5)

| ClickHouse | JavaScript | Column storage |
| :-- | :-- | :-- |
| integers up to 32 bits, floats | `number` | typed array |
| `String`, `FixedString` | `string` | offsets and bytes, decoded on access |
| `Int64`, `UInt64` | `bigint` | `BigInt64Array` / `BigUint64Array` |
| wider integers | `bigint` | limb array (`wide`) |
| `Decimal(P, S)` | `{ unscaled: bigint, scale }` | scaled vector; wider than 64 bits **[OPEN O-15]** |
| `DateTime64(p, tz)` | `{ ticks: bigint, precision, tz }` | `BigInt64Array` plus metadata |
| `Date`, `Date32` | day number plus ISO accessor | typed array |
| `Enum`, `LowCardinality(String)` | `string` | dictionary codes when available |
| opaque | `string` (documented text form) | `ResultColumn.transport` set |

Exact types cost chart interop, since most libraries want `Float64Array`. Conversion is explicit and checked: `col.toFloat64Array({ allowPrecisionLoss })` throws `E-CODEC-LOSSY` past $2^{53}$ unless opted in.

---

## 7. Semantics contract

Each rule has fixtures, and a pandas snippet in CI that keeps the third column honest.

**Pandas-inspired, not pandas-compatible.** chdf borrows pandas' names and the shape of its chains. Where pandas' behaviour conflicts with exact results or with what the server does, chdf keeps exactness, and the third column says what differs.

| | Rule | pandas |
| :-- | :-- | :-- |
| S1 | **Row order.** Tables have no order. `first`, `last`, `shift`, `diff`, `pctChange`, `roll` over rows, `cum`, `ewm` and `rowNumber` need an order that is total within the partition (§8.4): an `orderBy` that, with the partition keys, covers a key set with uniqueness evidence, or the frame's annotated `eventTime` with `tieBreakSeq`. Otherwise `E-ORDER`. | Positional order is implicit. |
| S2 | **Sorting.** `sortBy` emits explicit NULL placement, last by default in both directions. NaN stands beside NULL, nearer the values: after every other value and before NULL when nulls are last, after NULL and before every other value when nulls are first, in both directions. An Enum sorts by the numbers of its labels, which for an Enum written without numbers is the order of declaration. A UUID, an IPv4 and an IPv6 sort as the server sorts them, which is a total order: an address by its number, and a UUID by its second eight bytes, then its first eight, which is not the order of its text. These are their orders under `sortBy`, as a key of `orderBy` or a tie-break (S1), and in what `distinctValues` and `valueCounts` return. `lt`, `le`, `gt`, `ge`, `between`, `min` and `max` on an Enum, a UUID or an address are `E-TYPE`, as the contracts have it, and so are `lt`, `le`, `gt`, `ge` and `between` with an Enum on the other side: beside a string the server orders a column by its text and a parameter by the Enum's numbers. An Enum still equals a string by its label. An unsorted result has `meta.order = "arbitrary"`. | Same default. |
| S3 | **Missing values.** NULL is the only missing marker. Float NaN is a value: reductions skip NULL. `min`, `max`, `quantile` and `median` are taken over the values that are not NaN, and are NaN when there is nothing else. Every other reduction takes NaN as the value it is: `sum`, `mean`, `wavg` and the statistical kernels are NaN, `count` and `nunique` count it, and `first` and `last` return it where it stands. 0 and −0 are equal, and which of the two a reduction returns is not specified. `isNull()` and `isNaN()` are distinct. `.nanToNull()` converts at the boundary, on one column or, as a frame verb, on every float column. `r.x.count()` counts non-NULL values; the free function `count()` counts rows, since a method on the column record would break L2. | Conflated in float columns. |
| S4 | **Empty reductions.** `count` and `nunique` give 0. `sum` gives 0. `sumOrNull()` gives NULL for no values, and `sum({ minCount: k })` gives NULL below `k`. The empty result is NULL, not NaN, because an integer or decimal sum cannot hold NaN (S3). All others give NULL. Lowerings do not depend on `aggregate_functions_null_for_empty` or on input nullability. | Same. |
| S5 | **Group keys.** NULL is a key value and forms a group. `{ dropNull: true }` filters first. As a group key, under `distinct`, in `nunique` and in a reduction under `.distinct()`, every NaN is one value, as every NULL is one group, and −0 is 0; `distinctValues` and `valueCounts` are those verbs and follow. The server keeps a float key by its bits, and the bits of NaN depend on the machine and the function, so a float key is written `if(isNaN(x), nan, x + 0)`, inside `toFloat32` for a `Float32`, which keeps the type and `Nullable`. The rule reaches a float key and not a float inside one: an array, a map or a tuple that is a key, under `distinct` or in `nunique`, is kept by its bits (§17). | Drops NULL keys by default. |
| S6 | **Join keys.** NULL matches nothing. `nullsEqual: true` uses null-safe equality where the server supports it in `JOIN ON`, else `E-CAPABILITY`. | NULL keys match each other. |
| S7 | **Join cardinality.** `expect: "1:1" \| "m:1" \| "1:m" \| "m:m"`, default `"m:m"` with advisory `A-FANOUT` when an inner, left or full join's keys have no uniqueness evidence on its right side (§8.4); a `semi` or `anti` join repeats no row and is not advised. `validate: true` runs a duplicate count first, at stated cost. `ANY` strictness is never emitted implicitly. | `validate=` |
| S8 | **Outer-join NULLs.** Right inputs of left and ASOF joins carry `toUInt8(1) AS _chdf_seen`; right columns are projected as `if(_chdf_seen = 1, col, NULL)`. A full outer join (`how: "full"`) carries `_chdf_seen` on both sides via a left-join and right-anti-join `UNION ALL` (decision 0093). One path for both values of `join_use_nulls` and every `join_algorithm`. | — |
| S9 | **Output names.** Join keys are same-named columns and merge; rename first if the names differ. Other duplicate names take `suffix` on the right side, default `"_right"`. A collision that survives is `E-DUPCOL`. In `how: "full"`, a key column takes the left value when a left row is present and the right value otherwise (common lossless type, nullable if either is), and non-key columns of both sides become nullable. An as-of join keeps both time columns. | Adds `_x`, `_y`. |
| S10 | **Row selection.** `latestBy` and ASOF right-side de-duplication lower to `argMax(tuple(cols), tuple(order))`, so every attribute comes from one row, NULLs included. The order must be total within the group. Where uniqueness is not declared, the compiler appends the selected columns as a last tie-break, so the pick is at least deterministic, and raises `A-NONUNIQUE-ORDER`. | — |
| S11 | **Exactness.** Exact by default, which means no sketch and no sampling: a reduction whose result is a `Float64` computes in `Float64`, from its values as `Float64`, except where a rule says it sums exactly (the mean of integers, S14) (decision 0041). `nunique` is `uniqExact`, and of a column that can be NULL, written as an input column of its stage, `uniqExactIf(x, x IS NOT NULL)`, because 26.8 rewrites `uniqExact` of a subquery's only key to a count of its rows, which counts the NULL group (decision 0040); a float, which is already its S5 key, and an argument with `where`, which is already `if(…, x, NULL)`, stay `uniqExact`; `quantile(p)` is `quantileExactInclusive` (R-7, returns `Float64`). Approximate variants are opt-in and set `ResultColumn.approximate`. Exact quantiles of `Decimal` are **[OPEN O-5]**. | Linear interpolation. |
| S12 | **Variance.** Sample (`ddof: 1`) by default, through the numerically stable variants, which compute in `Float64` from the values as `Float64` (S11). `var`, `std` and `cov` are NULL below ddof + 1 values, pairs for `cov`, and `corr` below two pairs; otherwise they are what the formula gives in IEEE arithmetic: NaN where a value is NaN; NaN where a value is infinite too, for `var`, `std` and `corr` and for a `cov` of one pair, while a `cov` of more pairs with an infinity among them is NaN or an infinity by the order in which the server meets the rows (§17); and `corr` of a side that does not vary is 0/0, NaN. A kernel of two arguments takes the rows where both are present (S21) (decision 0041). | Same. |
| S13 | **Decimal arithmetic.** $+$, $-$ and $\times$ with a decimal on either side and no float give a decimal: exact, or the query fails with the server's overflow error, which chdf reports as `E-SERVER`. An integer beside a decimal is a decimal of no places. The result has 38 digits, or 76 where an operand has more than 128 bits (a decimal of more than 38 digits, an integer of 256 bits), and the places of the operand with more for a sum and a difference, of both together for a product; a result with more places than digits is `E-TYPE` at plan compile, with the fix `widen()`. Each operand is first a decimal of a width the operation cannot leave: 128 bits where both have at most 64, and otherwise 256, from which a result of 38 digits is brought back by a conversion that fails where it does not fit (the server's own product of two decimals of 38 digits wraps with no error, and its sum of two of different places wraps where one is rescaled). So the result is exact as far as the 128 bits of a `Decimal(38, S)` hold, from $-2^{127}$ to $2^{127} - 1$ units of its scale; with an operand of more than 128 bits there is nothing above, and it can wrap or fail (§17). `widen()` of a decimal is the next size at its widest precision, 18, 38 or 76 digits, with the same places. `/` with a decimal on either side and no float is a decimal that can be NULL, with the digits of a sum and the places of the dividend, or of the divisor where the dividend is an integer: rounded half away from zero, NULL on a zero divisor, and exact or the query fails as a sum is. A plan that arrived as data may say truncation instead; the builders write no other rounding, and the guard-digit lowering is wrong for half-even and floor **[OPEN O-14]**. The quotient is computed with one guard digit: the dividend is given the places of the result and one more, or the divisor's where those are more, since the server's own quotient has the places of its dividend, truncates, and refuses a dividend of fewer places than its divisor. Where the types say the dividend with its places added fits 128 bits, or 256, the server divides it over `nullIf(divisor, 0)`, which gives NULL and divides nothing; where they do not, `divideDecimal` does, which carries any dividend and fails where the quotient with its guard digit passes 76 digits (§17). **A NULL operand gives NULL, whatever is stored under the NULL.** A `Nullable` column keeps a value under each NULL (`nullIf` and `if` leave one there, and a table stores it), and the server computes over it before it puts the NULL back: a conversion that fails past its bits would fail the query for a row whose answer is NULL. So what is brought back to fewer bits is 0 where the result is NULL, arithmetic with an operand of more than 128 bits takes 0 for both operands there, and `divideDecimal` is given 0 over 1 wherever there is no quotient, a zero divisor included, since it fails on a zero and on a NULL divisor alike (decision 0045, experiment E20). The `sum` of a decimal is exact, or the query fails with the server's overflow error, which chdf reports as `E-SERVER`, for an input of up to 38 digits: one of up to 18 digits is summed as the server sums it, in 38 digits, which no table can fill; one of 19 to 38 digits is summed in 76 and brought back, `toDecimal128(sum(toDecimal256(x, S)), S)`, where the server's own sum would wrap. Brought back, it is exact as far as the 128 bits of a `Decimal(38, S)` hold, from $-2^{127}$ to $2^{127} - 1$ units of its scale, which is a little past 38 digits, so a result can show 39 digits; past that the query fails. An input wider than 38 digits has nothing above it: its sum can leave 76 digits and wrap, with no error (§17). `mean` and `wavg` of decimals stay decimal. `mean` is the exact sum over the count of the values, as a decimal quotient with the column's places and the digits of its sum, NULL over no value (S4); of a column of up to 38 digits it does not fail, since the sum is carried in 38 digits for a column of up to 18, which no table can fill, and in 76 for a wider one. `wavg` of a decimal by a decimal or an integer is the exact sum of the exact products over the exact sum of the weights, over the rows where both are present, as a decimal quotient with the value's places: NULL where there is no such row and where the weights sum to zero, which is a zero divisor, and each product exact or the query fails, as a product is. A float weight beside a decimal value is `E-TYPE` at plan compile, with the fix to cast one side; under `.distinct()` it has no lowering yet, and an integer or a float weighted by a decimal is a `Float64` (S11). Statistical kernels return `Float64`. | Floats. Where such an expression is a condition of a join, or a filter right after one, and reads one side, a server may test it on every row of that side before the join, so the query may fail on a row the join removes: the failure is the overflow error, and the plan's own rows would not have met it (decision 0064). |
| S14 | **Integer and float arithmetic.** `/` returns `Float64`, lowered so that `sql_compatible_division_for_integers` cannot change it; `.floordiv()` is explicit. `floordiv(a, b)` is the largest whole number not above $a / b$: it rounds toward minus infinity. `mod(a, b)` is what it leaves, $a - b \cdot \text{floordiv}(a, b)$, so it has the sign of the divisor. Both give NULL on a zero divisor instead of throwing, and where the quotient leaves the type: the smallest value of a signed type by −1. For an integer both have the type of the dividend, and the divisor is a literal, which takes that type (S23), or an expression of that same type; another integer type, a float or a decimal beside an integer dividend is `E-TYPE`, with the fix `cast` or `widen`. For a float or a decimal the result has the dividend's type, and a float takes any number as its divisor. For a float, `floordiv` is $\lfloor a / b \rfloor$ and `mod` is $a - b \lfloor a / b \rfloor$, as a float, NULL on a zero divisor: both operands are a `Float64` first, and a `Float32` dividend gets its width back. A float's quotient does not leave its type: past the type's range it is an infinity, as a division's is. For an integer they are the server's `intDivOrNull` and `moduloOrNull`, which round toward zero and are NULL on a zero divisor and where the quotient leaves the type, with the quotient one less, and the remainder the divisor more, where the remainder is not zero and has not the divisor's sign; the result is converted to the dividend's type, which the server's remainder is wider than. Of a decimal neither has a lowering yet (decision 0045). Mixing signed and unsigned 64-bit operands is `E-TYPE` statically (`TInvalid`) with a suggested cast. 64-bit $+, -, \times$ and integer `sum` can wrap on the server: advisory `A-INT-WRAP`, and `.widen()` promotes. Checked arithmetic is **[OPEN O-6]**. `mean` of integers is the exact sum divided by the count, as a `Float64`, and does not wrap: it is `avgOrNull(toInt128(x))`, or `toUInt128`, for an input of 32 or 64 bits, and `toInt256` or `toUInt256` for one of 128 bits; an input of 8 or 16 bits is summed as it is, since its 64-bit sum cannot wrap below $2^{48}$ rows. Over no value it is NULL (S4). An input of 256 bits has nothing wider: its mean is taken over the values as `Float64`, `avgOrNull(toFloat64(x))`, which cannot wrap and is not exact (§17). | Similar wrap, less visible. |
| S15 | **Time zones and ranges.** Literals bind as typed UTC parameters. A string beside a `DateTime` column must be an instant with a zone designator (`Z` or an offset), and a string beside a `Date` column a calendar date; anything else is `E-TYPE` at plan compile, so a zoneless timestamp is never read in server or browser local time. `inRange(from, to)` covers $\text{from} \le t < \text{to}$ and accepts literals, `param()` placeholders, or temporal expressions such as `ago(...)`. Day-or-coarser bucketing needs an explicit `tz` or a column time zone. Server-local time is never used. | Naive by default. |
| S16 | **Buckets.** Left-closed, right-open, left-labelled at every grain, with the epoch in the bucket time zone as origin. `label: "right"` is available. Output carries `validInterval = [start, start + step)`. | Right-labels month, quarter, year, week. |
| S17 | **Rolling windows.** Time windows cover $(t - w, t]$, lowered to a numeric `RANGE` frame. Every row sharing the order value is in the frame: peers are always included. A row-exact frame needs `rows:` and a total order. `minPeriods` gives NULL below the count, and is 0 when not given (§5.3). Tick-scaled offsets on `DateTime64` are **[HYP M1]**. | Same closedness. |
| S18 | **Filter and window order.** A `filter` before a window restricts the window's input. A `filter` after it restricts output only; the compiler may push it below the window as a widened scan predicate. Nothing else widens a scan. | Same. |
| S19 | **Strings.** `.str.*` is UTF-8 aware; byte operations are under `.bytes.*`. Comparison and sorting are bytewise unless `collate` is given. A sort key's `collate` refuses by name until this rule's fixture is built; a collation name is then a word, `[A-Za-z][A-Za-z0-9_]*`. | Code points. |
| S20 | **ASOF joins.** Exactly one inequality. The right side is de-duplicated per `(keys, time)` by `tieBreakSeq`, which is required unless uniqueness is declared (S10). `tolerance` is a post-match filter also pushed into the right scan. `allowExact` chooses $<$ or $\le$. `validateMatch` classifies `valid \| invalid \| unmatched` after selecting the latest observable row. | `merge_asof` |
| S21 | **Composite reductions.** One scope over a composite defines one sample: rows where every referenced input is non-NULL (`support: "joint"`). `"perLeaf"` evaluates leaves independently. `minPeriods` counts the joint sample. | Per-function. |
| S22 | **Completeness.** See L6 and §9.5. | — |
| S23 | **Literal operands.** A JavaScript `number` beside an integer column must be a safe integer within the column's range (checked at plan compile, `.sql()`); beside a decimal column it must be a safe integer, a `bigint` or decimal text. The literal takes the column's type, so `x.add(1)` has the type of `x.add(x)`. A value that does not fit, or a fractional JS `number` beside an integer or decimal, throws `E-TYPE` at plan compile; write `lit(value, type)` or cast the column. | Promotes silently. |
| S24 | **Integer results.** Integer arithmetic follows the server's promotion: up to 32 bits the result is the next size after the wider operand. `Int32 + Int32` is therefore `Int64` and arrives as a `bigint` (L5), as do `count` and integer `sum`. | Fixed-width `int64`. |
| S25 | **Values outside a domain.** Comparing a column with a value its type cannot hold is `E-VALUE`. A value outside a declared list, or outside an observed list that was complete when read, raises `A-VALUE-OUTSIDE` and compiles (§4.2). A `param` written without a type takes the type and the domain of the column beside it, with `Nullable` and `LowCardinality` removed (in `eq`, `ne`, `lt`, `le`, `gt`, `ge`, `between`, `inRange`); in `isIn` it is an `Array` of that type. For an instant that type is the column's precision in UTC, `DateTime('UTC')` or `DateTime64(p, 'UTC')`, whatever zone the column names, or none: an instant has no zone, it is sent as text in UTC (S15), and that is the type `params` and `unbound` report and the SQL names, for a literal and a parameter of either kind alike. A relative time is `DateTime64(9, 'UTC')` beside any column (§11.3, decision 0068). Beside two columns of different types it is `E-TYPE`; two time columns of one precision are one type here. The `search` option of `distinctValues`, `valueCounts` and `values` matches text, so a `param` there is always a `String` with no domain. Binding a value outside a closed domain is `E-VALUE`. | Returns no rows, silently. |
| S26 | **Optional parameters.** Every `param` is required unless created with `param.optional(name, type?)`. An optional parameter is *omitted* when it is bound to `undefined`, or still unbound when a terminal or a sealed call runs. `null` is never an omission: it is SQL NULL, and NULL is tested with `.isNull()`. **An omitted parameter removes the criterion that mentions it.** A predicate is a tree of `and`, `or` and `not` over criteria. A criterion is any other boolean expression, usually one comparison, and `between(a, b)` and `inRange(a, b)` are two criteria joined by `and`, one per bound. A criterion that mentions an omitted parameter anywhere inside it is removed from the tree: an `and` or an `or` loses that operand, a `not` whose operand is removed goes with it, and a filter left with nothing is dropped. So `x.eq(p)` and `x.eq(p).not()` both let every row through, `x.eq(p).or(y.eq(5))` becomes `y.eq(5)`, and a range with one bound omitted keeps the other. The same holds for the predicate of `.where(...)` on a reduction and for a join's `where`; a `search` option is dropped when its parameter is omitted. Anywhere else (an assigned or selected expression, a sort key) an optional parameter is `E-PARAM`: there is no criterion to remove. `E-PARAM` also covers one name used as both required and optional or as both a value and a list, a typed parameter marked as a list, and a `bind` of a name the plan does not use, so a misspelt name cannot silently drop a filter. A list bound where one value belongs, or one value where a list belongs, is `E-TYPE`: it is not a value of the parameter's type. A name bound twice on one frame keeps the later value, since a second `bind` is a correction; two frames that meet in a join with two values for one name are `E-PARAM`. An unbound required parameter at execution is `E-UNBOUND`. Lowering is in §10. | Filter logic written in host code. |
| S27 | **Comparisons and lists.** Comparisons with NaN follow IEEE 754: `eq` is false, NaN against NaN included; `ne` is true; `lt`, `le`, `gt`, `ge` and `between` are false. A NaN that chdf can see, as a literal or a bound value that is an operand of a comparison, a bound of `between` or an entry of an `isIn` list, is `E-TYPE` at plan compile with the fix `isNaN()`: such a comparison is false for every row, or true for every row under `ne`. The builders refuse it, `bind()` refuses a bound one, pass 1 refuses one in a plan that arrived as data, and the sealed runtime refuses one when it is built. `isIn` is the `or` of `eq` over its list. So NaN is in no list; the empty list holds nothing, NULL included, whether it was written or bound, and `isIn([]).not()` keeps every row, and a written one is sent as a bound one is, a parameter of the printer's own, empty (§10, pass 3), which as a key is no position; and a zero in the list is both zeros. A zero in a list beside a float is sent as both zeros: the printer writes the other zero after it in a written list, and `bind()` adds it to a bound one, which `params` shows as it is sent. A bound list beside a value that can be NULL is written `((x IN {l:Array(T)}) AND materialize(notEmpty({l:Array(T)})))`: `materialize` makes the emptiness of the list a column of every row, so the server folds none of it, and the value is written once. It is false for every row when the list is empty and `x IN l` otherwise. `(notEmpty(l) AND (x IN l))`, which the server folds when the list is empty, is refused as a key of `GROUP BY` by 26.8 with the analyzer off (error 215), and a guard that writes the value twice doubles the text of a list test nested in another (L13; decision 0040). Beside a value that cannot be NULL it is written `(x IN {l:Array(T)})`. Beside a float, an entry of a list that is not a literal, which only a plan that arrived as data holds (a parameter, bound or left for later, or another expression), is written as an equality with the value, joined to the rest by `or`, each `or` of two operands in parentheses, since the server rewrites a flat chain of three equalities into `IN` (#130); the literal entries stay in `IN` with their second zero. Beside any other type such a list is written as `IN`. Two arrays compare when what they hold compares, and two maps when their keys and their values do, so the two pairs above are refused inside them too. A decimal and a float do not compare with each other: `E-TYPE`, with the fix to cast one side. A decimal compares with an integer, and so does a float. A decimal beside an integer is compared by its whole parts, taken as `Int256` after the decimal is one of 76 digits: $d < i$ is $\lfloor d \rfloor < i$, $d \le i$ is $\lceil d \rceil \le i$, and $d = i$ is both equalities at once. That is exact for every integer type on every server, where the server's own comparison brings the integer to the decimal's scale in the decimal's width and, where it does not fit, fails, or on 26.8 answers wrongly (#160, decision 0045). Two decimals of different places, each of at most 38 digits, are compared as decimals of 76 digits, since in 128 bits 26.8 answers wrongly where the rescaled side leaves them, and so does every server with `decimal_check_overflow` off; one of more than 38 digits beside a decimal of other places is compared as the server compares them (§17). Two `Enum`s with different labels or numbers compare by label (`toString(a) = toString(b)`), and an `Enum` beside a `FixedString` compares with trailing zero bytes left off; an `IPv4` beside an `IPv6` compares by RFC 4291 IPv4-mapped IPv6 (`::ffff:a.b.c.d`) (decision 0094). A `Date` or `Date32` and a `DateTime` or `DateTime64` do not compare with each other, in `eq` to `ge`, `between`, `inRange` and `isIn`, or as the keys of a join or the `time` pair of an as-of join: `E-TYPE`, with the fix to cast one side in a stated zone. A relative time (`ago()`, and `last()`, which is made of it) is an instant, so it is refused beside a `Date` as well. An untyped parameter beside a `Date` column is a `Date` (S25), and a literal there a calendar date (S15). When a cast from a `Date` to a zoned time is built, its lowering is `toDateTime(d, 'zone')`. | `==` with NaN is false; `isin` finds NaN, and tells no zero from the other. A `String` beside a `FixedString`, and two `FixedString`s of other widths, compare as the server compares them: the shorter padded with zero bytes, which is the two compared with their trailing zero bytes left off, in `eq`, `isIn`, joins and order alike (decisions 0063, 0094); a literal beside a `FixedString` takes its type and is padded the same way (S25). |

---

## 8. Roles

Roles describe what a column *means*: which clock it is, what kind of quantity it measures.

| Role | Meaning |
| :-- | :-- |
| `entityKeys` | Columns identifying a series (v0.2's `partitionKeys`, renamed because it is not `PARTITION BY`). |
| `eventTime`, `tieBreakSeq` | When something happened, and its order within equal times. |
| `validInterval` | The $[start, end)$ a row describes. |
| `knownAt` | When the row became observable. |
| `measure` | `additive`, `ratio(numerator, denominator)` or `snapshot`. |
| `dimension` | A column people filter and group by, with an optional declared list of values and a source of labels (§4.3). |
| `unit`, `currency` | Scale metadata. |
| `assumedLag` | A fixed publication lag standing in for a missing `knownAt`. Always listed as an assumption. |
| `lateness`, `appendOnly` | How long after `eventTime` rows may still arrive or change (used by §11). |
| `uniqueOrder` | Declares that entity keys and event time identify a row where there is no tie-break column. An annotated `tieBreakSeq` states the same of the three together (§8.4). |

**Inferred and annotated roles differ in standing.** Roles inferred from types, sorting keys and engines (§8.5) set convenient defaults and are marked `inferred`. Only roles annotated through `chdf.annotate`, `frame.withRoles` or an imported overlay count as assumptions in `checkCausal`, and only they are evidence (§8.4).

### 8.1 Propagation (L12)

| Verb | Clocks | Measures |
| :-- | :-- | :-- |
| `filter`, `sortBy`, `last`, `nanToNull` | Kept. | Kept. |
| `select` | Kept for columns that remain. What is about the event time goes with it. | Kept for columns that remain. `additive ± additive` stays additive, as in `assign`. |
| `limit`, `limitBy` | Kept, but for `appendOnly` and `lateness`. | Kept. |
| `distinct` | Kept. | Kept, but for an additive measure: a row of the result stands for every row equal to it, so the column no longer adds up. |
| `drop`, `rename` | Kept for columns that remain, under the new name after `rename`. Dropping a role column drops the role, and what is about the event time with it, and reports it. | Same. |
| `assign` | Kept. A new column has no role unless declared. Replacing a role column drops the role, and what is about the event time with it. | `additive ± additive` stays additive. A ratio is recognised only where a `ratio` measure is annotated with its numerator and denominator columns. |
| `groupBy().agg()`, `agg` | Kept where every column it names is a group key. `eventTime` and `knownAt` are also kept as the output that is the `max` of their column. What is about the event time is kept only where the event time is a group key, and `appendOnly` never. Otherwise dropped. | `sum` of additive stays additive. A snapshot admits `first`, `last` and `mean`, each a snapshot still where its entity key is among the group keys, and `sum` only at one instant, with the event time a group key, which carries no role; its `sum` elsewhere is `E-ROLE`. A ratio must aggregate numerator and denominator separately: its `sum`, `mean` and `ewm` are `E-ROLE`, and its `wavg` unless weighted by its denominator. |
| `resample().agg()` | `eventTime` becomes the bucket label, with `validInterval = [start, start + step)`. **`knownAt` becomes the maximum member `knownAt`, or the bucket end if there is none.** | As for `groupBy().agg()`. |
| `distinctValues`, `valueCounts` | What names the column alone is kept on `value`, as the `select` and the `distinct` or the aggregation they expand to keep it (§3.1). The rest is dropped. | `value` keeps a dimension role and no measure; `count` has none. |
| `join` | The left side's, but for `tieBreakSeq` and `uniqueOrder` where the join can repeat a left row, for `lateness`, and for `appendOnly` unless the join is `inner` or `semi` and both sides have it. With `knownAt` on both sides, or the `assumedLag` that stands in for it, the row is known at the later of the two, which is a column of neither: the role is dropped, but by an `anti` join, whose rows have nothing beside them, and by an `inner` or `left` join with `knownAt: "later"`, which writes the later of the two into the left side's column. A `full` join keeps a clock only where every column it names is a join key and both sides agree, and drops `tieBreakSeq`, `uniqueOrder`, `appendOnly` and `lateness`. `knownAt` is `collapsed` where either side's is. | Each side's, the right side's under the names the join gives its columns (S9), but for an additive measure of a side whose rows the join can repeat. A key of an `inner`, `left`, `semi` or `anti` join has the left side's alone; of a `full` join, only where both sides agree. |
| `asofJoin` | The left side's, but for `appendOnly` and `lateness`; `knownAt` as for `join`. | As for `join`: it can repeat a row of its right side, and not one of its left. |
| `latestBy`, `FINAL` | Kept, but for `appendOnly` and `lateness`. `knownAt` is marked `collapsed` unless a filter `knownAt <= asOf` precedes it. | Kept. |
| `union` | Kept where every input agrees, but for `tieBreakSeq` and `uniqueOrder`. `knownAt` is `collapsed` where any input's is. | Kept where every input agrees. |
| `pipe(fn)` | The effect of the verbs inside `fn`: `pipe(fn)` is `fn(frame)`. | Same. |
| `fn.*`, `sql` | Dropped for their outputs. | Dropped. |
| `withRoles` | The roles it names replace any earlier ones from this point on, and count as annotated. What was declared of an earlier event time goes unless it is said again, and so does what told apart the rows of earlier entity keys. | Same, a measure by its column. |
| `expect`, `cached`, `bind`, `untyped`, `typed` | Unchanged. | Unchanged. |

This table is a summary. The normative form is `verbs.json`, with one row per verb giving its schema, order, role and staging effect, which the L12 property test iterates over (§14). Each row is true of its verb alone. What the rows have in common is said here, once (decision 0047).

**When a role lives.** A role names columns, and lives while every one of them remains: `entityKeys` goes whole when one key goes, a ratio with its numerator or its denominator, a snapshot with a column of its entity key. A column remains through `select` where an output is that column and nothing else, under that output's name: its own name where an output has it, and else the first such output. Through `assign` it remains unless it is given a value other than its own. A column with NaN made NULL is the column still, wherever a role is concerned: as an output, as a value assigned, and as what a reduction is of or is weighted by. A sum or a difference of additive measures of one unit and one currency is an additive measure, in `select` as in `assign`. In an aggregation a group key that is a column and nothing else is that column, under the key's name: it keeps a clock, the entity keys and a dimension, and no measure, which only a reduction carries.

**Roles about the event time.** `tieBreakSeq`, `assumedLag`, `lateness` and `uniqueOrder` are about the event time, and go when it goes. Through an aggregation they are kept only where the event time is a group key: the `max` of the event time is when a group had all happened, not the time of each of its rows. `withRoles` that names another event time drops what was declared of the earlier one and is not said again. What is about the event time cannot be declared where there is none (`E-TYPE`).

**A row that can be there twice.** `tieBreakSeq` and `uniqueOrder` say that rows can be told apart (§8.4), and an additive measure that each row counts once. A `join` can repeat a row of its left side unless it is `semi` or `anti`, expects `1:1` or `m:1`, or its keys have uniqueness evidence on its right side (§8.4), and a row of its right side unless it expects `1:1` or `1:m`. An as-of join gives a left row one match at most, and a right row to any number of left rows. Where the rows of a side can repeat, its additive measures go, and for the left side `tieBreakSeq` and `uniqueOrder` with them. A `union` has each row of each input once: it keeps a measure its inputs agree on, and drops what tells rows apart, since two inputs can hold the same row. `distinct` leaves one row for all that are equal: it keeps what tells rows apart, and an additive measure goes. `tieBreakSeq` and `uniqueOrder` also go when the entity keys go, and when `withRoles` names other entity keys and does not say them again.

**`appendOnly` and `lateness`.** `appendOnly` says that rows are only ever added: evaluated at one instant, a row that is in the result stays in it as it is, whatever arrives. The verbs that never change or remove a row keep it: `filter`, `select`, `drop`, `rename`, `assign`, `sortBy`, `distinct`, a `union` of inputs that all have it, and an `inner` or a `semi` join of two sides that both have it. `limit`, an aggregation, `latestBy`, a `left` or an `anti` join and an as-of join drop it. `lateness` says that the rows of an event time stop arriving and changing a given time after it. It goes where a row that arrives can add, change or remove a row of any event time: through `limit`, `latestBy` and every join. An aggregation keeps it where the event time is a group key, as it keeps whatever else is about the event time: a group changes only while rows of its event time arrive.

**When a row is known.** `knownAt` says it, and `assumedLag` stands in for it where no column does. A joined row is known when both its halves are, and a row of a `semi` join when a match is. So where both sides say when their rows are known, the left side's `knownAt` or `assumedLag` is not kept: the later of the two is a column of neither. An `inner` or a `left` join may say so itself, `knownAt: "later"`: it names the two columns in the plan and writes the later of them into the left side's, a left row that met nothing keeping its own, and the role stays on that column (decision 0057). The two are of one type, `NULL` or not alike, so the left side's column keeps its type; the later of an instant and `NULL` is `NULL`, since a row is not known before both halves are, whatever the server's `greatest` does with `NULL`. A `semi` or an `anti` join, a side with no `knownAt` (an `assumedLag` says no instant) and two columns of different types are refused, `E-ROLE` or `E-TYPE` (decision 0062). The SQL rests on the plan alone, as always: a role writes none. An `anti` join's rows have nothing beside them, and keep theirs. What the right side says is its own clock, and dropped either way.

**A filter that holds `knownAt`.** A filter precedes `latestBy` in the sense of the table when one of its criteria, under any number of `and`, holds the `knownAt` column at or below a value that is the same for every row and is always there: a literal, a required parameter or a relative time, as `<=`, `<` or `=`, written either way round. `last` on that column is such a filter. A bound that names a column, a parameter that may be omitted (S26), and a criterion under `or` or `not` hold nothing. Nor does a filter on a column that is not `knownAt` when it filters: the role is declared before the filter that holds it. The fold is the frame's: `latestBy` folds the revisions of a frame whether or not it has a `knownAt` then, a `union` and a join are folded where any input is, and a table declared `collapsed` is folded from its scan. On a folded frame every `knownAt` reads `collapsed`, whatever is filtered or declared later.

**Standing.** A role a verb keeps is inferred or annotated as it was (§8). A role made of several rests on inference only where each of them does, which is what `roles().inferred` lists: a sum or a difference of measures, a role the inputs of a `union` agree on, and `measures` and `dimensions` as a whole.

**What a drop says.** `roles()` lists every role a verb on the way could not keep: the role, its column where it names one (of several, the one that went), the position on the chain of the verb that dropped it, the scan being 0 as in the source map (§10), and a reason in words. The chain of a join is its left side's and that of a union its first input's: what the right side or another input dropped on its own chain is what that frame's `roles()` lists. What a join does not take from its right side is dropped at the join: its clocks, and what it said of a key. A role that a declaration replaces or retracts is not dropped. `withRoles` retracts a role it names `false`, and a dimension it names with `enabled: false`.

**`resample` roles (M2, L12/time, decision 0085).** `resample(every, { on, label }).agg(...)` keeps its schema `[on, ...by, ...measures]` without adding extra columns. `eventTime` becomes `on` and `validInterval` becomes `{ column: on, step: every, label }` (describing `[on, on + every)` when left-labelled and `[on - every, on)` when right-labelled), both annotated. Where the input had a `knownAt` column, it is kept as a group key or as the output that is its `max` (with no `where`, preserving any `offset` and `collapsed`) and dropped otherwise; where the input had `assumedLag`, it is dropped with the roles about the old event time. Where the input had neither `knownAt` nor `assumedLag`, `knownAt` becomes the bucket end: `{ column: on }` when right-labelled, or `{ column: on, offset: every }` when left-labelled (preserving `collapsed` if folded). Downstream, `select`, `rename`, `drop`, `assign`, `groupBy`, `union` and `withRoles` carry `validInterval`'s column and `knownAt.offset` beside `knownAt.column`; a `filter` or `last` bounds `knownAt` only when `offset` is absent, and `join({ knownAt: "later" })` refuses `E-ROLE` when either side's `knownAt` carries an `offset`.

**Dimensions and domains.** A column that a verb passes through unchanged keeps its dimension role, domain, comment and origin, and `rename` keeps them under the new name. `distinctValues` and `valueCounts` keep them on `value`. A group key keeps them. An `assign` with a new expression gives the column the domain of its type and no origin. `union` keeps a closed domain, which the type guarantees, and keeps a declared or observed one only when both inputs share the origin. An outer join adds NULL to the domain of each column it makes nullable. Outputs of `fn.*` and `sql` have open domains.

### 8.2 `checkCausal`

`checkCausal(frame, { asOf, granularity })` returns `{ ok, assumptions, violations, opaque }`. It checks, relative to the declared roles:
- no window frame extends past the current row, and no ordered kernel reads forward;
- every joined input with `knownAt` satisfies $\text{right.knownAt} \le \text{left.asOf}$;
- every de-duplication is bounded by `asOf`;
- a bucket used as a join or as-of key is keyed on its end or its `knownAt`, not its label;
- no whole-sample aggregate feeds a row-level output;
- with `granularity: "sequence"`, time-range frames are rejected in favour of row frames on a total order, because range frames include peers (S17).

It is a check against declarations. It says nothing about whether the declarations are true of the data, and it lists every opaque node it could not see into.

### 8.3 Laws on frames and the ledger

A user can state a law about a frame, and the compiler says how strongly it holds.

| Law | Proved when | Checked by |
| :-- | :-- | :-- |
| `law.unique(...keys)` | The keys cover the group keys of an aggregation, `distinctValues`, `valueCounts`, `latestBy` or `distinct` beneath, and no later verb can duplicate rows | A duplicate count |
| `law.notNull(...columns)` | The static types say so | A NULL count |
| `law.causal()` | `checkCausal` passes (§8.2) | — |

`frame.expect(law)` states the law about the frame it is called on and adds an `expect` node to the plan (§3.1). A shared or sealed plan keeps it, every consumer must meet it, and the verbs that follow build on it: a uniqueness law stated mid-chain is evidence for an order-dependent verb later in the chain (§8.4).
- By default the law must be **proved** at compile, or it is `E-LAW`.
- `{ check: true }` lets it be **checked** instead: one extra query at execution, which throws `E-LAW` if the data breaks the law.
- `{ assume: true }` records it as **assumed**. Nothing verifies it.

Everything the compiler relied on without proof goes into one **ledger**, available from `frame.ledger()` before execution and from `meta.ledger` after.

| Verdict | Entries |
| :-- | :-- |
| assumed | Annotated roles, `assumedLag`, `uniqueOrder`, `tieBreak: "unique"`, a join's `expect` without `validate`, `.as(type)`, and assumed laws |
| opaque | Every `fn`, `aggFn` and `sql` node |
| checked | Laws and join validations that a query verified on this run |

An empty ledger means every guarantee in this document applies to the result as stated. `typed<S>()` is not an entry: it is erased and cannot change a result (§3.1, §5.6).

### 8.4 Uniqueness evidence and total order

Four rules and one law turn on whether rows can be told apart. They share one definition.

**Uniqueness evidence.** A key set is *unique* on a frame when one of these holds, and the ledger records which.

| Verdict | Source |
| :-- | :-- |
| proved | The key set covers the group keys of an aggregation, `distinctValues`, `valueCounts`, `latestBy` or `distinct` beneath, and no later verb can duplicate rows. This is the proof rule of `law.unique` (§8.3). |
| checked | `expect(law.unique(...), { check: true })`; a join's `validate: true`, for its right side. |
| assumed | `expect(law.unique(...), { assume: true })`. An annotated `tieBreakSeq`, for entity keys, event time and tie-break together. `uniqueOrder`, for entity keys and event time. `tieBreak: "unique"` on an as-of join, for its keys and time. A join's `expect` of `1:1` or `m:1`, for the right side's keys. |

An inferred role is never evidence (§8.5).

**Through a join.** A join keeps the key sets of its left side where it repeats no row of that side: a `semi` or an `anti` join; one that expects `1:1` or `m:1`; one that validates its right side's keys, whatever it expects; and one whose keys cover a key set that is unique on its right side, with what that side proves, checks or assumes, its annotated roles included. With `nullsEqual` every NULL key meets every other, and only a set the algebra proves counts, since it takes NULL as one value (S5). Each set is kept as surely as the weaker of the two: a set proved on the left beside keys the right side's roles assume is assumed, and the ledger records the role.

**Total order.** An order is *total* within a partition when the partition keys and the order keys together cover a unique key set. That is what "total" means in L7, S1, S10 and S20, and what "uniqueness evidence" means for the right side of a join in S7.

**When evidence is missing.**
- An order-dependent expression is `E-ORDER` (S1).
- A row pick (`latestBy`, as-of de-duplication) is made deterministic by the fallback tie-break and raises `A-NONUNIQUE-ORDER` (S10).
- An inner or left join raises `A-FANOUT` (S7).

### 8.5 Model inference

The data model is populated from the catalog by a closed table of rules, so two implementations infer the same model and the Discovery suite can test it (§14). An inferred fact is marked `inferred` and sets defaults only. It is never evidence: it cannot make an order total, prove a law or satisfy `checkCausal`. The rules below were tested against real catalogs and settled in decision 0092 (`experiments/R1/`).

| Fact | Inferred from | Used for |
| :-- | :-- | :-- |
| closed domain | `Enum8`/`Enum16` labels, `Bool` (§4.2) | `E-VALUE`, controls |
| declared domain | A recognised `CHECK` constraint (§4.2) | `A-VALUE-OUTSIDE`, controls |
| `dimension` | The type is an `Enum`, a `Bool` or a `LowCardinality(...)`; or a loaded observation found at most 1 000 distinct values (§4.3) | Controls, `observe`, `describe` |
| `eventTime` | The unique `Date`, `Date32`, `DateTime` or `DateTime64` column referenced by the sorting key (bare or inside a sorting-key expression). If the sorting key references none, the unique one referenced by the partition key. With two or more candidates, none. | The default `on` of `last` and `roll`; the default `orderBy` |
| `entityKeys` | The sorting-key columns strictly preceding the first sorting-key entry that references `eventTime`, when non-empty and every preceding entry is a plain column name | The default `by` of ordered windows (`cum`, `roll`) and `shift`/`diff`/`pctChange` (decision 0090) |
| `measure: additive` | Columns a `SummingMergeTree` sums (its explicit column list, or all non-key numeric columns when none is given); `SimpleAggregateFunction(sum, T)` columns | `E-ROLE` checks, controls |
| `tieBreakSeq`, `uniqueOrder`, `knownAt`, `validInterval`, `assumedLag`, `lateness`, `appendOnly`, ratio and snapshot measures | Never inferred. Each is a claim about the data that only a person can make. | — |
| labels | Never inferred: ClickHouse has no foreign keys (§4.3) | — |

A rule that finds no single answer infers nothing. A default taken from an inferred role is written into the plan when the verb is called, so the plan says which column it used. `info()` shows every inferred fact with its source (`FrameInfo.inferred` and `text`), and an annotation replaces an inferred fact of the same kind.

---

## 9. Wire and transport

`Transport` is an interface with four implementations. Everything above it runs offline against a catalog snapshot.

| Transport | Credential held by | Use |
| :-- | :-- | :-- |
| `direct` | The page | Consoles, intranet tools, authenticated apps |
| `endpoint` | The page, for sealed queries only | Public pages (§12.2) |
| `gateway` | Your proxy | Multi-tenant data, paid compute, anything a quota cannot make safe |
| `mock` | — | Tests |

The rest of this section describes `direct`.

### 9.1 Capability probe

One batched metadata request at `connect()`, cached per endpoint and identity, records:
- server version and time zone;
- for every setting chdf would like to set, its value and whether this identity may change it;
- the value and limit of every overflow mode (§9.5);
- presence of the functions that gate features;
- whether response headers are readable from this origin;
- whether the service has more than one replica.

**Probe behaviour, not version numbers,** wherever the behaviour is observable.

| Capability | Probe | When absent |
| :-- | :-- | :-- |
| Framed responses | `framing_output_format` exists and is changeable | Tag scanning and polling |
| Exception tag | Tag header present and readable | Structural detection (§9.4) |
| Row count of a buffered result | Summary header present and readable | The count is not compared (§9.4 rule 7) |
| Uncompressed Arrow over HTTP compression | Both settings changeable | Server default compression plus a lazy codec plug-in |
| Dictionary-encoded `LowCardinality` | Setting changeable | Plain strings |
| Overflow modes set to `throw` | Each changeable | `meta.complete = "unknown"` where a limit could bind |
| Server read-row guard | `max_rows_to_read` and `read_overflow_mode` changeable | Pre-flight `EXPLAIN ESTIMATE` required (§11.1) |
| Server query cache | `use_query_cache` changeable | Client cache only |
| Cancel on disconnect | Setting on or changeable | `KILL QUERY` if permitted, else report the query may still run |
| Null-safe join equality | Server support | `E-CAPABILITY` for `nullsEqual` |

`chdf.doctor()` prints this table for the current connection, with the reason for each fallback and the profile statements that would close each gap. Overflow modes are reported one by one, not as a single flag.

Two server settings change what a failed response looks like (E3) and have no row, because nothing chdf does depends on their value (decision 0029). `http_write_exception_in_output_format` changes JSON output only, and no result travels as JSON (§9.3). `send_progress_in_http_headers` makes a buffered failure an HTTP 200 that carries the exception-code header, and §9.4 reads that header on every status, whatever the setting.

### 9.2 Requests

- `POST`, SQL in the body. `query_id`, settings and `param_*` go in the URL, or everything goes in a multipart form body when the encoded URL would pass a threshold **[HYP M0]**. Large `IN` lists take the multipart path.
- **Parameter encoding.** A value is first written in ClickHouse's escaped text form (backslash, tab, newline, carriage return and NUL escaped; NULL as `\N`; a literal backslash-N string escaped so it is not read as NULL), then percent-encoded. Elements of `Array`, `Tuple` and `Map` parameters are quoted inside the composite before the outer escaping.
- Parameter *type strings* are validated against the type grammar before they are written into `{name:Type}` (L8).
- Credentials travel in headers only. `redirect: "error"`. A base URL that already carries a query string is rejected.
- chdf does not set `Accept-Encoding`; browsers forbid it. It enables HTTP compression on the server when that setting is changeable.
- Bound timestamps pass a calendar round-trip check before sending.
- `log_comment` carries the `planHash` when changeable, so a query can be found in the server's log.

### 9.3 Codecs and the transport projection

**Arrow** is the default for data: `FORMAT ArrowStream`. Preferred settings, when changeable, are no Arrow-level compression with HTTP compression on, and dictionary output for `LowCardinality`. Otherwise chdf accepts the server defaults and loads a decompression plug-in.

The Arrow library is Flechette (decision 0029): its reader is a fifth the size of apache-arrow's and reads values out two to three times faster (E2). Around it `chdf/arrow` does two things the library does not. It checks the stream's framing itself (§9.4 rule 6). And it decodes strings per batch: when a string column is read, the strings of a batch are decoded by one decoder call and sliced, not by one call per string, which in Chromium makes reading every value out 2.4 to 2.9 times faster (E2).

**The fallback codec is RowBinary** (decision 0029, which closed O-2). `RowBinaryWithNamesAndTypes` serves metadata requests, and data when `chdf/arrow` is not loaded. Its decoder is in the core. JSON is not a result codec of chdf. Measured (E2, decision 0011): RowBinary carries every type of the table below exactly with no cast, where JSON needs a cast to keep 64-bit integers and decimals exact; reading every value of $10^6$ mixed-type rows takes two fifths of JSON's time and a seventh of its peak memory in Node, from a payload half the size; and the decoder is 1.5 kB gzip. Under JSON a server setting can also turn a failure into a row that reads as data (E3). A result in the fallback codec is sent buffered and does not stream (§9.4 rule 7).

**The transport projection** is the last compiler stage (§10). It is the only place SQL may differ by codec, and `sql()` returns both `sql` (semantic) and `wireSql` (as sent). With JSON gone, the casts it made to keep exact types exact are gone too. What stays is the stage, for opaque types: they are cast to a documented text form under every codec. Under RowBinary every other type travels as itself, so for a plan with no opaque column `wireSql` is `sql`.

| Type | Arrow | RowBinary |
| :-- | :-- | :-- |
| integers up to 32 bits | native | native |
| floats | native | native |
| `Int64`, `UInt64`, wider integers | native where Arrow has the type | native |
| `Decimal` | native | native, as a scaled integer |
| `DateTime64` | native | native, as ticks |
| opaque types | cast to a documented text form | same |

Confirmed on ClickHouse 26.11 (E2, decision 0011): every type in the RowBinary column arrives exact with no cast, 41 types checked against the engine. `row_binary` is inside L4's matrix: the differential suite (§14) holds it to the Arrow codecs, cell for cell. `json_compact` is still a member of `Codec` and names no result codec: no transport asks for a result in it and L4's matrix does not include it. The member stays only until the compiler stops reporting it (decision 0029).

### 9.4 Failure detection

A response is a result only when no rule below fails it. In order (decision 0029):

1. **A rejected read is a truncated stream.** If reading the body rejects, the response has failed, whatever bytes arrived: the connection was closed or reset, the chunked body was not terminated, or decompression failed. The result is `E-STREAM-TRUNCATED`, unless the bytes that did arrive carry the server's exception and rule 3, 4 or 5 names it, and then it is `E-SERVER`.
2. **An idle timeout.** If no byte of the body arrives for 30 seconds, the read fails with `E-STREAM-TRUNCATED` and the request is aborted. The clock starts when the response's headers have arrived and starts again at every chunk; the time before the headers is the query's running time, which the budget and the caller's signal bound, not this rule. 30 seconds is the default, and `idleTimeout` in the connection's options sets it per connection.
3. **The status and the exception-code header.** A status $\ge 400$ is the server's failure, and so is an exception-code header on any status, HTTP 200 included: `E-SERVER`. The code comes from the header if readable, else from the exception text in the body. The body is not assumed to begin with that text: under HTTP compression an error body can be compressed rows followed by the bare exception text.
4. **Framed tier.** An `exception` packet is the server's failure. A stream that succeeds ends with its final `progress` packet, and the row count in that packet equals the rows received. A stream that ends without that packet, or with another count, is `E-STREAM-TRUNCATED`.
5. **Tag mode.** Scan the stream for the exception block and verify its length line. The tag comes from the header; when headers are unreadable, match the block's structure. A block found is the server's failure, with its message and code.
6. **Structural.** A stream that does not end as its format requires is `E-STREAM-TRUNCATED`. For Arrow, chdf walks the IPC messages of the stream itself and requires the end-of-stream marker at a message boundary, as the last bytes of the payload. Neither Arrow library checks the marker, and both return fewer rows with no error when a stream is cut between two messages (E2). RowBinary has no end marker: a cut inside a row fails here, and a cut between two rows does not, which is what rule 7 is for.
7. **Buffered responses, and the row count of the fallback codec.** Small terminals (`scalar`, small `head`, metadata) and every result in the fallback codec set `wait_end_of_query=1`, a URL parameter that a `readonly = 1` identity may send. The server then holds the result until the query has ended, so a failed query arrives as a real HTTP error (rule 3), and the summary header carries the result's row count, `result_rows`, which is right only under this buffering. The rows received in the fallback codec must equal it; if they do not, the result is `E-STREAM-TRUNCATED`. Where the summary header cannot be read (§9.1) the count is not compared.

**The Arrow marker is necessary and not sufficient** (decision 0029, which closed O-10). Over HTTP a failed query leaves no marker (E3: 86 of 86 failed responses on 26.8 and 26.11), so its absence is a sound sign of failure. Its presence is not proof of success, and rule 6 is never the only evidence that a query succeeded: the embedded engine, writing a file, closed the stream of a failed query with the marker (E2), and a result the server cut short under an overflow mode of `break` can carry it (E3), which is §9.5's business. One case runs the other way. On 26.8 a result cut by `max_execution_time` with overflow mode `break` has no marker although the server reports success; 26.11 writes it. There rule 6 raises `E-STREAM-TRUNCATED` on what the server calls a complete response.

**What streams.** Arrow streams, raw or framed. A result in the fallback codec does not: the server holds all of it before the first byte, and `stream()` yields its batches only after the query has ended. E3 measured about 0.2 s to the response headers for a 73 MB result, against milliseconds when streamed. This is what "restrict streaming" in §15 came to: streaming is restricted to Arrow.

**Not detected: damage in transit.** Integrity in transit is the job of the transport security, not of this procedure. A flipped bit that keeps the framing and the row count passes every rule above (E3, over plain HTTP: 29 to 50 such cells per codec), and so does a whole message removed from or repeated in a streamed Arrow result, which has no row count to compare. HTTP compression is not a checksum: Node verifies gzip's and Chromium does not. TLS was not measured. It is expected to make these faults impossible for anything that does not terminate it; an intermediary that does terminate it is the proxy of E3.

**A known limit of the runtime.** Node's `fetch` (undici 6.29.1, in Node 22.23.5) fails an internal assertion, as an uncaught exception, on a gzip response of 4 to 5 MB that is closed halfway (E3: 6 of 6 cells). No library code can catch it; a process with no handler for uncaught exceptions ends. Chromium rejects the same read.

The suite injects failures at chosen stream positions on every tier and requires each one that the rules cover to be detected (§14). The faults under "Not detected" are in the suite as what they are: accepted.

**Measured at M0** (E3, decision 0015), on 26.8 and 26.11. After a failure that follows the first row the server answers HTTP 200 with no exception-code header, appends the exception block, and closes the chunked body without its terminating chunk, so `fetch` rejects the read in Node and in Chromium; an `ArrowStream` is left without its end-of-stream marker. Under framing the last packet is `exception` and the body ends correctly. Under `wait_end_of_query=1` the failure is a real HTTP error. The steps as they stood before decision 0029 were run against 4 438 injected failures and did not catch them all (§15): they did not say that a rejected read is a failure, they had no clock for a stream that stalls, and they could not tell that a row format, which has no end marker, is whole. Rules 1, 2 and 7 are the answers.

### 9.5 Completeness (L6)

`meta.complete` is:
- `false` when the `LIMIT n + 1` sentinel row came back;
- `"unknown"` when any overflow mode the client could not override is set to return partial results and has a finite limit: result, read, leaf read, timeout, group-by (including `any`), sort, join, distinct, set, transfer;
- `true` otherwise.

`show()` prints anything other than `true` prominently.

The sentinel row is added by the terminals `head` and `collect({ maxRows })`. `sql()` never contains it, so a `CompiledQuery` run by another client returns exactly the rows of its plan.

### 9.6 Progress and cancellation

| Tier | Source | Label shown |
| :-- | :-- | :-- |
| Framed | `progress` packets in the response | "server" |
| Polled | `system.processes` by `query_id`, across replicas where granted | "polled" |
| Client | Elapsed time and rows received | "client" |

Framed responses base64-encode binary payloads, so they suit interactive terminals with modest results. Bulk `stream()` and `toArrow()` use raw ArrowStream. The crossover is **[OPEN O-9]**.

An `AbortSignal` aborts the request. Server-side cancellation then depends on the probed capability, and the result says which happened.

### 9.7 Scheduling and threads

- A connection runs at most 4 queries at once **[HYP]**, de-duplicates in-flight requests with the same cache key (§11.2), and supports named latest-wins slots.
- Thread placement is chosen by codec, not payload size. Uncompressed Arrow is framed and decoded on the calling thread, since decoding is view creation: $10^6$ rows of 16 columns open in 4 to 11 ms (decision 0011). Reading every string out as a JS string is separate work, and costs about the same under every codec. Decompression runs in a worker. A RowBinary result is decoded in one pass over its rows; whether a large one is decoded in a worker, as large JSON parsing was to be, is not decided.
- A result buffer has one owner. Tables on one thread share buffers read-only. Crossing a thread moves them and never copies: `table.detach()` hands the buffers to the caller and invalidates the table, after which any use is `E-DETACHED`.

---

## 10. Compiler

Five passes.
1. **Bind and type.** Resolve names against the catalog. Apply bindings: remove each criterion that mentions an omitted optional parameter (S26), and turn relative times into parameters, bound when an instant is given and listed in `relative` when not (§11.3). Infer untyped `param` types and domains from peer columns (S25), validate literals (S23), apply the type rules, check the reduction matrix and the order requirements (L7, §8.4), propagate roles (L12) and evaluate stated laws (§8.3). Pass 1 binds only what has a lowering: a plan that holds both a node with none and a plan error is `E-CAPABILITY`, which ends by itself when the last lowering lands.
2. **Result-preserving rewrites (L3).** Prune columns (`SELECT *` is never emitted). Push predicates into join inputs, and through windows only as S18 allows. Lower filter-only joins to semi-joins. A predicate of a filter that reads a join, and reads only the columns of one side, moves into that side: into the left side for every kind of join, and into the right side of an inner join, read there by the right side's own names; a left row that met nothing has NULL on the right, so in a left join a predicate on the right side stays. One that can make the query fail (S13) moves only where every row it would meet there meets it as written: into the left side of a left join, which keeps every left row. A rewrite gives a plan made of the nodes it did not touch and nodes it made, each of which records where in the plan as written it stands.
3. **Lowering.** Reductions to setting-independent aggregate forms, decimal promotion, join sentinels, ASOF de-duplication, shared named windows, and presence flags. A lowering never drops its argument, even where pass 1 knows the answer. The lowering of an operator that reads an operand more than once hands it to a function of its own, `arrayMap((_chdf_x, _chdf_y) -> …, [a], [b])[1]`, so that each operand is written once and the text of an operator nested in itself grows by a constant (L13). A reduction that reads its argument in more than one aggregate, as the `mean` and the `wavg` of a decimal do, writes it in each, within the bound of pass 4. A guard such a lowering writes is the function `or(…)`, and the operators ` OR ` and ` AND ` in the SQL are a plan's own `or` and `and` and the presence flags. A constant a lowering writes where its type matters, the scale of a conversion or a 0 or 1 that stands in for an integer, is `toUInt8(n)`. A bare number is left where its type decides nothing, which is beside a comparison (`nullIf` is one), as the digits of `round`, as an index, and added to or multiplied by a float; and in what is computed after the aggregation, such as the 0 that a sum over no rows is, which the server below does not reach. The reason is 26.8 without the analyzer (decision 0045, experiment E20): there a literal in an aggregate's argument or in a grouping key is bound to the constant of the same text that the `WHERE` left behind, and a parameter of a signed type leaves a signed one, so after a filter by such a parameter sent as 2 a bare scale of 2 is refused (error 43), and a bare 0 beside an unsigned integer makes a value that a `sum` reads as another number. `isNull()` of an argument whose type is known, cannot hold NULL and is a scalar (an integer, a float, a decimal, a Bool, a string, an Enum, a date, a time, a UUID or an address), a column or any expression, is `(toNullable(x) IS NULL)`, and `notNull()` of one is `NOT` of that. Every other null test is `(x IS NULL)` as before: of an argument that can be NULL, of one whose type is not known, and of an array, a map or a tuple, which the server does not compile and which was right compiled at first sight in the position that fails for a number (experiment E18); an array and a map cannot be made `Nullable` at all. The empty written list is a parameter of the printer's own, `{_chdf_pN:Array(T)}` with `T` the argument's type without `Nullable`, sent empty: it is written as a bound list beside that argument would be (S27), `(x IN {…})`, or `((x IN {…}) AND materialize(notEmpty({…})))` where `x` can be NULL, so a bare `false` is written nowhere. An empty list beside an argument whose type the printer does not know is a defect (`E-INTERNAL`); the builders give every argument of `isIn` a type. The reasons, all on 26.8 without the analyzer (decision 0040, experiment E18): it folds `x IS NULL` of what cannot hold NULL to a constant though the text names a column, and once it has compiled the expression, which it does when it has met it three times (`compile_expressions`), it fails where that text stands twice in one `SELECT` (error 44); it loses a bare `false` beside a filter that folds (error 47); and a statement whose every test of a column is a constant may name none of the table's columns, which it answers wrongly (§17). A bare literal is also a position as a key. A criterion that mentions an optional parameter still unbound is emitted behind a flag per parameter, `{_chdf_set_p:UInt8}`, so that the server makes the same removal. A predicate stands in one of two places: beside an `and`, where what has gone must read true, or beside an `or`, where it must read false. The predicates of a filter, the `where` of a reduction and the `where` of a join are beside an `and`. There are four spellings, and chdf writes no other (decisions 0030 and 0032):
   - a criterion beside an `and` is `(flag = 0 OR <criterion>)`, and beside an `or` it is `(flag = 1 AND <criterion>)`. One that mentions two such parameters is behind both flags, the form inside itself;
   - an `or` whose every operand may go, where it stands beside an `and`, is `(<every one has gone> OR (<the or>))`, as in `((a = 0 AND b = 0) OR (…))`. Inside it each operand has the form it has beside an `or`;
   - an `and` whose every operand may go, where it stands beside an `or`, is `(<some one is left> AND (<the and>))`, as in `((a = 1 OR b = 1) AND (…))`. Inside it each operand has the form it has beside an `and`.

   The guard is a condition on the flags alone. A criterion behind two flags has gone when either is 0, and an operand that is itself an `and`, `or` or `not` has gone when every criterion in it has; a flag is named once. An `or` beside an `or`, an `and` beside an `and`, and an operator with an operand that cannot go already read as they should, and take no guard. **No flag is written under a `not`.** A `not` over a predicate that mentions such a parameter is written on its criteria, `(flag = 0 OR (NOT <criterion>))` beside an `and` and `(flag = 1 AND (NOT <criterion>))` beside an `or`, and under it an `and` is the `or` of its negated operands and an `or` the `and` of them, which says the same of every row, NULL included. The server does not read the key through `NOT (1 AND <criterion>)`, which is what a flag under a `not` folds to (experiment E14). A `not` over a predicate with no such parameter is written as it stands.

   The caller sends each flag, and for an omitted parameter also the zero of its type, because the server rejects a query with an unset substitution (`UNKNOWN_QUERY_PARAMETER`): 0, `false`, the empty string, the nil UUID, `0.0.0.0`, `::`, the empty list, 1970-01-01, and for an instant the first instant of the epoch. An Enum has no zero and sends its first label, which is the one with the lowest number. A terminal never needs the flags: in pass 1 it omits every optional parameter still unbound. Measured on 26.8 and 26.11 (experiment E8, decision 0018): with either form of a criterion the server selects exactly the marks and reads exactly the rows of the query with the criterion kept or removed, on 26.8 with the analyzer on and off and on 26.11 where it cannot be turned off, as a direct query, through a parameterized view and through a predefined handler, and each of the three refuses an unset substitution even when its flag is 0. The guards and the `not` were measured on the newest release, on ClickHouse Cloud and on the embedded engine (experiments E12 and E14, decision 0032): every combination of flags selects the granules of the query a compiler would have written knowing which parameters were given. `test/engine.test.ts` holds that on every commit, with the analyzer on and off, on a `String` key and a `LowCardinality` one, and the conformance matrix holds it each night on the 26.8 baseline and the newest release (§14). It holds of the specialised query as it is written. Where the server rewrites that query because two comparisons on one column stand side by side (`optimize_redundant_comparisons`, which drops a redundant one and folds an empty range), it does not see the pair behind flags, and the flagged query can read more; the test compares the two with that pass off (issue #136). Other spellings of the flag are not equivalent: `if(flag = 1, criterion, true)` does not fold on 26.8 with the analyzer off. The two forms of a criterion are decided for `direct`, `views` and `handlers` (decision 0030, which closed O-23 for those three). The guards are decided for `direct` (decision 0032): through a parameterized view they were measured on the embedded engine alone, and through a predefined handler not at all, so until they are measured there as E8 measured the two forms, a seal for `views` or `handlers` refuses a predicate that needs a guard, by name (§12.2). ClickHouse Cloud query endpoints were not measured, and for `endpoints` the question stays **[OPEN O-23]**.
4. **Staging.** Emit the fewest `SELECT` stages SQL allows. A stage is one `SELECT` with these slots, in the order SQL evaluates them: `WHERE`, `GROUP BY`, `HAVING`, the projection, `DISTINCT`, `ORDER BY`, `LIMIT`. A verb joins the stage it follows when SQL evaluates what it adds after everything the stage already holds; otherwise the stage is closed and a new one reads it. So a filter joins a stage that has no `DISTINCT` and no `LIMIT`, in `WHERE` before a grouping and in `HAVING` after one, but after a grouping with no key it opens a stage, because 26.8 without the analyzer moves a `HAVING` that names no reduction in front of the aggregation, where no rows still make one row (experiment E16); a projection (`select`, `assign`, `drop`, `rename`) joins a stage that has no `DISTINCT`, after a sort or a limit too, and after a grouping with no key only while some output is a reduction as a measure wrote it, moved or renamed but not inside another expression, without which the stage would no longer aggregate (an expression over reductions is not enough: the server may fold it to a constant, §17); an aggregation joins a stage that has no grouping, no `DISTINCT`, no `ORDER BY` and no `LIMIT`; `distinct` joins a stage that has no `DISTINCT`, no `ORDER BY` and no `LIMIT`; a sort joins a stage that has no `LIMIT`, and one that holds `DISTINCT` only when every output of the stage is a scalar, because beside `ORDER BY` a server may tell the rows of `DISTINCT` apart by comparing them where `DISTINCT` alone tells them by their bits, which for an array or a map that holds a float is another answer (S5); it replaces a sort already there, whose order among ties cannot show (S1, S2); a limit joins a stage that has no `LIMIT`. When an order-preserving verb (`filter`, `select`, `assign`, `drop`, `rename`, `limit`, or a window projection) closes a stage that holds `ORDER BY`, the sort keys leave that stage as hidden columns and become the outer stage's `ORDER BY`, so SQL guarantees §5.2's order preservation across stage boundaries (decisions/0091). A stage is also closed where a verb would write again a column that may not be written again (alias hygiene, below). The nodes not yet lowered will add a stage where SQL requires one: a window over a window, a filter on a window result, fill and interpolation, a join after aggregation.
5. **Transport projection** (§9.3).

**Kernel check.** Everything outside the kernel is untrusted (§3.5). The kernel validates the plan it is given, which is what sugar verbs and packs produced, and validates it again after pass 2. After pass 2 it also confirms what a result-preserving rewrite cannot change: the output schema, the roles, the parameters and the ledger, each apart from the positions of verbs on the chain, which a rewrite moves. A difference is `E-INTERNAL`, a compiler defect and never a user error, and so is a plan from pass 2 that the kernel refuses. The source map speaks of the plan as written: a predicate pass 2 moved maps to its filter, at that filter's position, and `planHash` and the ledger are the plan's as written. `sql({ rewrites: false })` skips pass 2 and nothing else, so bindings, omissions and relative times resolve the same way in both forms, and `verify: "differential"` runs both and compares the results, which is how L3 is tested.

**Alias hygiene.** ClickHouse substitutes an alias for a same-named column throughout a query by default, and does it differently under each analyzer and under `prefer_column_name_to_alias`. Within one stage, no output alias may therefore capture a reference meant for an input column. So no reference inside a stage is by an output alias. Every reference in `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY` and inside another output is an expression over the stage's input columns, each qualified by the stage's alias, and a column the stage computed (an assigned expression, a group key, a reduction) is written again as that expression where it is used. An output alias is only a name on the way out. A stage that another stage reads names its outputs with internal names, by position, `_chdf_a0` in one stage and `_chdf_b0` in the stage that reads it, and the reader refers to those; only the outermost projection gives the user's names. So no alias has the name of a column of its own stage's input, except in a stage that reads a table and is read by none, where no reference is by an alias. There one more rule holds: a computed column (an expression, or one moved or renamed under the name) takes the name of an input column of its stage that something else in the stage reads (`WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, any other output, an input column moved under another name included) only if its own expression reads that column. What is read is what the SQL reads, after what the printer drops and folds. Otherwise the verb that would give it the name, or that makes it computed (the S5 key `distinct` writes over a moved column), does not join, and opens a stage where every input has an internal name. Under the old analyzer such an alias can hide the column from the table, and what reads it after finds nothing (error 47, experiment E15). And a table is read in the stage that uses it only if every column the frame declares for it has a name no expression can have: an identifier, `[A-Za-z_][A-Za-z0-9_]*`, that is not NULL, true, false, nan or inf in any case. Otherwise the scan is a stage of its own that only moves its columns to internal names, and no verb joins it: under the old analyzer a filter that folds to a constant is named by its text (`0`, `false`) and a column of that name is taken for it (experiment E16).

Writing again is bounded, so that the SQL stays linear in the plan (L13). An input column is always written where it is used. A computed column is written again only while its expression, with everything it uses written out, has at most 16 expression nodes. The S5 key writes a float three times, so a computed float past the bound is not wrapped in it in place. A column that mentions a parameter behind a presence flag is only ever moved: used inside any other expression or clause it could stand under a `not` (pass 3). A verb that would write a column where it may not be written closes the stage, and the next stage reads the column by name. Naming a column in a projection moves it and is not writing it again. A key of `GROUP BY` or `ORDER BY` is never a bare literal, which the server reads as the position of an output.

What this rests on is two claims. A column qualified by its stage's alias is never captured by an output alias of the same name, in any clause. And a column is never lost from its table where the only outputs named after it read it themselves, or where nothing else reads it. The rule above is wider than what fails on purpose: what fails depends on the order in which the old analyzer walks a statement (a read in `WHERE`, in `ORDER BY` or by an output before the alias is right there), and the two claims hold in every position experiment E15 tried. Fixtures in `test/engine.test.ts` hold them, each compared with the same plan staged with every verb in a stage of its own, where nothing is referred to but by a qualified name, under both values of `prefer_column_name_to_alias` and both analyzers where the server has both. Among them are the two that gate it:
- `filter(price > 10).assign({ price: price * 2 })`
- `agg({ qty: qty.sum(), px: price.wavg(qty) })`

It was measured on the embedded engine, where only the new analyzer runs, and on the 26.8 baseline with the analyzer on and off (decision 0039). There the one-stage form was right in every fixture but one, a computed output named after an input column that only a reduction after it read, which the rule above now splits; and the earlier staging, whose inner stages named their outputs after the user's columns, was wrong under the old analyzer with `prefer_column_name_to_alias = 1`: the server moved an outer predicate into the inner `SELECT`, where an output named after one of that stage's input columns read as the input column again. The conformance matrix has since run the internal names on 26.8 with the analyzer on and off, under both values of `prefer_column_name_to_alias`, and on the newest release, and every fixture is right in one stage and staged apart (decision 0039). The owner closed O-3 with this answer (decision 0042).

**Reserved names.** Every name the compiler generates begins with `_chdf_`: stage-internal aliases, the `_chdf_seen` sentinel, presence flags, relative-time parameters, and the two variables of a function a lowering writes (`_chdf_x`, `_chdf_y`). A column, alias or parameter name a user writes with that prefix is `E-NAME`. That keeps a generated name from capturing a user's on a dynamic frame, where the compiler cannot see the columns.

**Source map.** Every SQL fragment maps to a plan node. `sql().map` relates chain and SQL: each entry is a path from the plan's `root` to a plan node or to an expression node inside one, in the convention of the paths `loadPlan` reads, the position on the chain of the plan node the path belongs to, the scan being 0, and a half-open range of characters of `sql`. Every character of `sql` is in some entry, and two entries are nested or disjoint. The innermost entry at a character names what asked for that text: a predicate its filter, an output its projection or aggregation, a sort key its sort, the limit its limit, the table its scan, and an expression written again where it is used the node that defined it, inside the entry of the verb that uses it. The words and aliases of a stage map to a verb of that stage. The ranges are of `sql`, not `wireSql`. A server error with a position is reported against the verb that produced it.

---

## 11. Cost guard and cache

### 11.1 Cost guard

- **`advise()`** is a static lint: missing filter on leading sorting-key columns, a key column wrapped in a non-monotonic function, an unbounded string scan, exact distinct or quantile over a large estimate, an unfiltered right join input, `FINAL` on a large table, and S7's fan-out warning.
- **Guard modes (`budget.guardMode`).**
  - `"auto"`, the default: uses the server guard when the capability probe confirms that `max_rows_to_read` and `read_overflow_mode = 'throw'` can be set per query, and pre-flight otherwise.
  - `"preflight"`: always runs `EXPLAIN ESTIMATE` on the compiled query *with its parameters*, unless an estimate is cached for the same plan and parameter bucket. If estimated rows exceed `budget.maxScanRows` it throws `E-BUDGET`, naming the sorting-key predicate that would help.
  - `"server"`: never pre-flights. It sets `max_rows_to_read = budget.maxScanRows` on the query where it can, which saves a round trip on interactive queries, and otherwise relies on the server profile. `advise()` runs offline to enrich a server read-limit exception **[HYP M3]**.
- **What the estimate covers.** Rows read from MergeTree tables. Join fan-out, sort and aggregation size are bounded by the server limits chdf requests, not by the estimate.
- **The guard is a courtesy.** Enforcement is the server profile: read, time and result limits set to throw.
- **Sources with no estimate** follow `budget.onUnknown: "allow" | "confirm" | "deny"`.
- **Discovery has its own bound.** `values`, `describe` and `observe` read at most `budget.discoveryRows` and report whether they stopped there (§4.5). `scan: "full"` puts them under the ordinary guard. Automatic observation also stops at `budget.discoveryTables` tables.
- **The console's pruning view** uses `EXPLAIN indexes = 1`. From 25.9 its output is meaningful only with `use_query_condition_cache = 0` and `use_skip_indexes_on_data_read = 0`; when those cannot be set, the view says so.

### 11.2 Cache tiers

| Tier | Default | Notes |
| :-- | :-- | :-- |
| In-flight de-duplication | on | |
| In-memory LRU, bounded by bytes | on | |
| Persistent (OPFS) | **off** | Stores results at rest. Opt-in, cleared on `disconnect()` and on identity change. |
| Server query cache | via `.cached(ttl)` | One cache per server process and per user: hits vary by replica. |

**Cache key:** plan hash, parameter values, endpoint, identity, `catalogVersion`, result-affecting settings and compiler version. Two identities never share an entry. The plan hash alone is not a key: an inline table and a bound parameter live outside the plan.

Value lists and summaries are ordinary results: same tiers, same key. Because the key includes the identity, users under different row policies never see each other's lists.

### 11.3 Time quantisation

Relative times such as `last("1h")` and `ago("1h")` are plan nodes, resolved to bound parameters at execution. Emitted SQL contains no `now()`, and a permalink or sealed query for "the last hour" stays relative.
- **The parameters.** Each relative time is a parameter of the printer's own: `_chdf_now` for now, and `_chdf_ago0`, `_chdf_ago1` and so on for each other length, numbered in the order the plan first meets them, one for every node of that length. Each is typed `DateTime64(9, 'UTC')`, whatever the column beside it, and sent as text in UTC (S15): nanoseconds, so that no length and no instant given is rounded, and the server compares it with a time of any precision exactly and reads the key (decision 0068). `ago()` is that type wherever it stands. A length is fixed, never a month or a year, so no zone enters a relative time.
- **Resolving them.** `sql({ now })` takes an instant with a zone designator, as a literal beside a time is (S15), snaps it to the plan's grid, and binds each parameter to it minus its length: they are in `params`, `relative` is empty, and `asOf` is the instant as text in UTC with `Z`, its fraction only where it has one. Without `now` they are listed in `relative`, each with its name, its type and its length, for whoever runs the query to bind on the same grid. A relative time before 1677, the first instant the type holds, is `E-TYPE` where it is resolved.
- **On a `Date`.** `last(d, { on, tz })` on a `Date` keeps the dates that begin in `[now − d, now)`, a date beginning at 00:00 in `tz`, UTC unless given (decision 0069). It compares the column with two relative times written as dates (`date` in the plan): the first date in that zone that begins at or after each, so the key is read. On a time, `tz` is `E-TYPE`: an instant has no zone to begin in.
- With `.cached(ttl)`, "now" snaps to a grid of $\min(\text{ttl}, \text{bucket step})$ unless `quantize` is given. The grid is worked out where the plan is finished (`toIR()`, `sql()`, a terminal) and written into `Plan.quantize`: the `quantize` given, or else the smaller of the ttl and the fixed step of the outermost `resample`, or else the ttl. So a plan as data carries the grid it was made with, and two plans with one hash select the same rows. To snap is to take the last instant of the grid at or before now, the grid counted from the epoch.
- Without caching there is no quantisation.
- `last(back)` is the filter $\text{now} - \text{back} \le t < \text{now}$: the two criteria `inRange` writes (S15, S26), with a relative time on each side, so a plan holds no node for it. The upper bound is a relative time of no length, which is now; `ago()` refuses a length of zero, as every length a user writes does. It is half-open because buckets are closed on the left (S16): `last("1d")` under `resample("1h")` is 24 whole buckets. A result as of T holds no row stamped after T. Without `on` it takes the column of the event-time role and writes it into the plan (§8.5); with no event time it is `E-TYPE`. On a `Date`, it takes `tz` (UTC by default, decision 0069).
- `meta.asOf` reports the instant used.

### 11.4 Partial reuse by time bucket

Splitting a range into cached buckets is allowed only when the plan is **bucket-decomposable**:
- the root is a `resample` aggregation, or a row-wise filter and projection;
- nothing above it crosses buckets: no window, global aggregate, `limit`, top-N or cross-bucket `distinct`;
- cache buckets are a multiple of the step and aligned in the same time zone.

A bucket counts as **closed** only when the table is annotated `appendOnly` and $\text{now} - \text{bucketEnd} \ge \text{lateness}$. Tables with de-duplicating engines, mutations or no annotation get TTL caching of whole results only.

---

## 12. Security

### 12.1 Threat model

| Deployment | Who holds the credential | What bounds the damage |
| :-- | :-- | :-- |
| Console or intranet tool | The user | Their own grants and quotas |
| Authenticated app | Each user, short-lived | Row policies, grants, quotas, read-only profile |
| Public page | Everyone | Only what the server enforces for that identity |
| Any of the above through a gateway | Your proxy | Whatever the proxy enforces, plus the server profile behind it |

Two statements govern the rest:
- **A credential shipped to a browser is public.** On a public page the server must make every query that credential can run acceptable.
- **Scope and shape are different controls.** Grants, views and row policies bound which rows are reachable. Quotas and limits bound cost. Only an endpoint that accepts parameters and no SQL bounds the shape of the computation.

### 12.2 `chdf seal`

`seal` evaluates exported frame functions with `param()` placeholders at build time, against a catalog snapshot (§4.1), and emits a manifest plus server artifacts. What an exported function receives, and how its options queries are named, is **[OPEN O-25]**.

| Target | Locks | Use |
| :-- | :-- | :-- |
| `endpoints` (ClickHouse Cloud query endpoints) | Shape | Public pages |
| `handlers` (`predefined_query_handler`) | Shape, provided the default dynamic handler is unreachable for that listener | Public pages, self-managed |
| `views` (parameterized views with definer security) | Scope only | Authenticated apps |
| `direct` (settings profile and quota) | Neither | Development and intranet; `seal` warns on a public origin |

Requirements:
- `views` emits definer-security views, grants the reader `SELECT` on those views only, and always pairs them with a restrictive profile and a quota. Its documentation states that the reader can still compose SQL over the views. Whether parameterized views accept the clause is **[OPEN O-4]**; if not, the target is dropped.
- `handlers` documents the port-wide consequence of removing the default handlers.
- `direct` checks the server prerequisite for `changeable_in_readonly` and reports when it is missing.
- The manifest holds parameter names, types, `required` and `many` flags, result column names and types, the plan hash and the compiler version. It holds SQL text only for `direct`, where the client must send it. It holds no column comments, key flags, sampled values or observed lists unless allow-listed.
- **A parameter carries its type; its options are a query.** Enum labels are part of the type text, so a closed domain travels with the parameter, and a bound value outside it is refused by `chdf/sealed` before sending and by the server's own type after. A list of observed values is never written into a manifest. Where a page needs one, the author exports a `distinctValues` or `valueCounts` frame and names it as that parameter's options, and `seal` records its hash on the parameter. The list is then shape-locked, bounded, and subject to the endpoint identity's row policies like any other sealed query.
- **Count-free options by default on public targets.** A value list discloses which values exist, and a `valueCounts` frame additionally discloses how common each value is (volume/frequency distribution). When `seal` targets `endpoints` or `handlers` and a parameter's options query exposes a `count` column, `seal` emits a warning recommending `distinctValues` unless explicitly acknowledged. Nothing is emitted for a parameter not listed in `ParameterOptions`.
- **An optional parameter is sealed once.** The server holds the form with a presence flag (S26, §10), so one route serves every combination of omitted parameters. It keeps index pruning on `handlers`, `views` and `direct`, measured on 26.8 and 26.11 (decision 0018), and for those three targets presence flags are the decided form (decision 0030). A predicate that needs a guard on the flags (§10: an `or` whose every operand may be omitted, beside an `and`, or such an `and` beside an `or`) is decided for `direct` alone: `seal` refuses it by name for `views` and `handlers` until the guard is measured through each (decision 0032). For `endpoints` it is not measured, and what `seal` does there is **[OPEN O-23]**.
- **A sealed query is addressed by a hash of what the server runs.** The hash is SHA-256 over the compiled SQL, the parameter names, types and flags, and the result-affecting settings. Whatever changes what the server would execute changes the hash: a different plan, a compiler release that emits different SQL, or a catalog change that alters a lowering or a parameter type, such as a new Enum label or a wider decimal. A route is `/q/<hash>` and a view is `q_<hash>`; the manifest maps each export name to a hash and records the plan hash and the compiler version beside it. A deploy therefore only adds hashes, so a page built against an older manifest keeps working, a response can be cached under its hash, and a rollback is the previous manifest. `chdf seal --prune` lists hashes that no manifest references.

### 12.3 Other controls

- **Plans from outside (L11).** A permalink is decoded, validated against the `Plan` schema, shown, and run only on a user action. `chdf.frame(plan)` is the one way a loaded plan becomes a frame, and it executes nothing. Raw-SQL nodes are refused in safe mode.
- **Console modes.** `safe`, the default on embedded pages, parses only chains and `expr` formulas, with no `eval`. `js` is for local use.
- **Persistent cache** is opt-in (§11.2).
- **CORS.** An authenticated app SHOULD allow its own origin, not `*`.
- **Authentication.** Basic auth and the `X-ClickHouse-User` / `X-ClickHouse-Key` headers everywhere. Bearer tokens only where the deployment supports them **[OPEN O-7]**.

---

## 13. Errors and result metadata

**Errors** carry a code, the verb's position in the chain, the offending expression rendered as text, and a suggestion where one exists.

| Code | Raised when | Fix |
| :-- | :-- | :-- |
| `E-NAME` | Unknown column, table or database, or a user-written name with the reserved prefix (§10) | Use a column the frame has or a table the catalog has, and leave the \_chdf\_ prefix to the compiler. |
| `E-DUPCOL` | Duplicate output column name | Give each output column its own name: rename one, or set the join's suffix. |
| `E-TYPE` | Typing error, including S23 non-integer JS number literals at plan compile | Pass a value the type can hold exactly, or cast one side so that the types agree. |
| `E-COMBO` | Invalid reduction or scope combination | Put a reduction where a reduction is expected and a row expression elsewhere; inside a row expression a reduction needs a scope. |
| `E-ORDER` | Missing or non-total order where an order-dependent operation requires one | Give the operation an order that is total within its partition: an orderBy that ends in a unique key, or annotated eventTime and tieBreakSeq roles. |
| `E-ROLE` | Measure or clock role misuse | Aggregate the column as its measure allows: sum an additive, take first, last or mean of a snapshot, and aggregate a ratio's numerator and denominator separately. |
| `E-LAW` | A stated law is not proved and may not be checked or assumed, or a run-time check found it broken | Supply the evidence that proves the law, or say in expect() that it is to be checked or assumed. |
| `E-VALUE` | A literal or a bound parameter outside a closed domain (S25) | Use one of the values the column's type lists. |
| `E-CAPABILITY` | Server or build lacks a required feature | Use a server or an engine that has the feature, or a form of the query that does not need it. |
| `E-UNSUPPORTED-LOCAL` | Operation outside the listed local execution subset (§5.7) | Run it on the server: local execution covers filter, select, sortBy, head, and groupBy().agg() with count, sum, min, max and mean. |
| `E-UNBOUND` | A required parameter with no value at execution (S26) | Bind every required parameter with bind() before the terminal. |
| `E-PARAM` | A parameter used inconsistently, an optional parameter where nothing can be omitted, or a binding for a name the plan does not use (S26) | Use a parameter one way throughout, keep an optional one inside a filter criterion, and bind only names the plan uses. |
| `E-OFFLINE` | A terminal on a frame with no connection (§4.1) | Attach the frame to a connection, or compile it with sql() and run the result with any ClickHouse client. |
| `E-UNOPENED` | Any use of a name-only table before `open()` (§4.1) | Await open() on the table first, or put it in the connection's eager scope. |
| `E-BUDGET` | Query exceeds configured scan or row guard limits (§11.1) | Filter on the leading sorting-key columns, or raise the budget for this query. |
| `E-CATALOG-SIZE` | Catalog or eager scope exceeds configured size limits | Load less: fewer tables in the eager scope, or fewer databases in the snapshot. |
| `E-SERVER` | Server exception, mapped to a plan node | Read the server's message and the verb it is mapped to; the query id finds the run in the server's query log. |
| `E-STREAM-TRUNCATED` | Transport stream ended early or failed integrity framing (§9.4) | Run the query again: the response ended early, and a partial result is never returned as a whole one. |
| `E-CODEC-LOSSY` | `toFloat64Array` precision loss above 2^53 without opt-in | Read the column in its exact form, or pass allowPrecisionLoss to accept rounding above 2^53. |
| `E-DETACHED` | Use of a table whose buffers were handed away | Use the buffers that detach() returned, or run the query again. |
| `E-IR` | Invalid, oversized or unsupported plan; a catalog snapshot this version cannot read | Load a plan or a catalog snapshot that this version can read: for a plan, known nodes only and within the size limits. |
| `E-INTERNAL` | The kernel rejected a pass's output: a compiler defect | Report it with the plan from toIR(): this is a defect in chdf, not in the chain. |

Advisories use `A-` codes and never throw.

| Code | Raised when | Fix |
| :-- | :-- | :-- |
| `A-KEY-FILTER` | No filter on the leading sorting-key columns | Filter on the leading sorting-key columns, so the server can skip data. |
| `A-KEY-WRAPPED` | A sorting-key column wrapped in a non-monotonic function | Compare the key column itself with a range, not a function of it. |
| `A-WIDE-STRING` | An unbounded string scan | Bound the scan with a filter on a key column. |
| `A-EXACT-LARGE` | An exact distinct or quantile over a large estimate | Set approx if an approximate answer will do, or filter first. |
| `A-RIGHT-UNFILTERED` | An unfiltered right join input | Filter the right input before the join. |
| `A-FINAL-LARGE` | `FINAL` on a large table | Filter on the sorting key first, so FINAL reads less. |
| `A-FANOUT` | An inner, left or full join whose right side has no uniqueness evidence for its keys (S7, §8.4) | State the join's cardinality with expect, or give the right side's keys uniqueness evidence. |
| `A-INT-WRAP` | 64-bit arithmetic or an integer sum that can wrap (S14) | Call widen() on an operand to promote it before the arithmetic. |
| `A-NONUNIQUE-ORDER` | A row pick made deterministic by a fallback tie-break (S10), or a `limit` or `limitBy` without a total order (S1, §8.4) | Declare a tieBreakSeq or uniqueOrder role, or end the order in a unique column. |
| `A-ASSUMED-LAG` | A causal result that rests on an assumed publication lag (§8.2) | Annotate a knownAt column in place of the assumed lag, or accept the assumption as listed. |
| `A-VALUE-OUTSIDE` | A literal outside a declared list, or outside an observed list that was complete (S25) | Check the value against the column's list, or refresh the list if the data has changed. |
| `A-CTE-RESCAN` | A repeated subplan or self-join that ClickHouse executes more than once without CTE materialization (E9, §3.1) | Filter before the join or union, or materialize an expensive shared subplan on the server; ClickHouse evaluates each CTE reference separately. |
| `A-EWM-LARGE` | `ewm` over an unpartitioned or large group where memory scales linearly with group size (§17) | Partition `ewm` by an entity key or filter to a smaller window; `ewm` buffers and sorts every row of its group. |

**`Table.meta`:** `queryId`, `planHash`, `complete`, `incomplete`, `order`, `approximate`, `asOf`, `cache` (which tier answered), `schemaDrift`, `ledger`, `advice`, `cancelled`, and `stats` when the server provided them. Rows and bytes read are optional because a browser cannot always obtain them.

---

## 14. Conformance

The claims in this document are executable.

**Server matrix.** The baseline LTS and the newest release, each under these profiles: `join_use_nulls` 0 and 1; `aggregate_functions_null_for_empty` 0 and 1; `prefer_column_name_to_alias` 0 and 1; `readonly` 0, 1 and 2; `enable_nullable_tuple_type` and `sql_compatible_division_for_integers` 0 and 1 where they exist; each overflow mode set to `break`.

| Suite | Checks |
| :-- | :-- |
| Golden SQL | Each verb compiles to reviewed, deterministic SQL, parameters and settings |
| Determinism | The same plan, built by different construction paths and compiled in separate processes, yields identical bytes (L15) |
| Semantics | Every S-rule (S1–S27) against expected values, across the matrix (L9) |
| pandas parity | The pandas column of §7, run with pandas |
| Differential | Optimised against unoptimised SQL (L3); codec against codec (L4) |
| Types | Client-inferred type against `DESCRIBE` |
| Plan-compile negatives | Every check the static types cannot make, each with its code: value-level literals, timestamp and decimal text, duplicate and unknown names, cross-frame references, parameter consistency and placement, reduction cells, order and role errors (§6.1) |
| Property-based | Random pipelines against a small reference interpreter, shrunk to a minimal failing plan |
| Source round trip | `parseSource(toSource(plan))` equals `plan` on generated plans |
| TypeScript | Type assertions and rejections at marked positions (including `withRoles` hint narrowing and `inRange` placeholders), on the oldest and the newest supported compiler; an audit that each rejection fails for its stated reason; each pack's declared schema against a compiled example; type-check cost on a large catalog |
| Oracles | Pure-`BigInt` reference implementations for decimal and ASOF fixtures. Test artifacts, not shipped. |
| Wire | Parameter round-trip fuzz; failure injection at stream positions; headers readable and unreadable |
| Completion | Side-effect-free evaluation in Chrome, Firefox and Node, plus zero-allocation `frame.c` identity across schema-preserving verbs (L2) |
| Discovery | A fixture database with an `Enum`, a `LowCardinality` column, a recognised and an unrecognised `CHECK`, an `ASSUME`, a dictionary and a row policy. Checks declared domains, bounded and complete value lists, `distinctValues` vs `valueCounts`, `counts: false`, two identities, and a stale snapshot (L14, S25) |
| Security | Each seal target's credential attempts ad-hoc SQL, with the expected outcome per target; public count-disclosure warning check; injection fuzz (L8); malicious permalinks (L11) |
| Cross-reference | Every section, law, rule, question, code and identifier this document names resolves in the contracts and the tests, and the reverse |

**Who may change what**
- `LAWS.md` holds L1–L15 and the S-rules as quantified statements. `fixtures/` holds the pinned expected values. People own both: a change to either needs a human reviewer.
- Code and checks may be written by anyone, an agent included. When a check fails, the code changes, never the law or the fixture.
- The law suite runs every law's check and prints its evidence level: *proof*, *property*, *fixture* or *review*. A test declares the laws and rules it covers and the evidence it gives in its name, as `L1 [fixture]: …`, `S3, S11 [fixture]: …` or `L15 [property]: …`, and the suite counts a test only at the level its name declares. CI fails when a law has no check or its evidence level drops.
- The normative data files are `reductions.json`, `verbs.json`, `types.json`, `functions.json` and `errors.json`: the reduction matrix (§5.3), each verb's schema, order, role and staging effect (§5.2, §8.1), the operator and promotion table (§6.1), each built-in's receivers, arguments, options and result type (§5.1), and each code with its meaning and fix (§13). Tests iterate over them and `chdf guide` is generated from them. A cell changes only with the evidence its file names: a conformance run for `reductions.json`, `types.json` and `functions.json`, a human reviewer for `verbs.json` and `errors.json`.
- An **[OPEN]** question is decided by a person, in a dated decision record. An agent that reaches one stops and proposes; it does not choose. A **[HYP]** is settled by the measurement its milestone names, and the number in this document is then replaced by the measured one.
- The repository's `AGENTS.md` says the same in a few lines: run `chdf guide`, do not edit laws or fixtures, stop at an open question, run the law suite before committing. `docs/history/implementation-plan.md` holds the full protocol.

**Fixture rules**
- Fixtures live in the repository and are defined there.
- Float results are compared with a stated tolerance. No law promises bit-identical floats (§17).
- Expected values are pinned literals, reviewed by a person. An oracle is a second implementation checked against the same literals; it never generates them.
- The trade and quote fixture is the reference case: 12 named trades plus 2 boundary exclusions, run under both values of `allowExact` and of `join_use_nulls`.
- Four cases pinned in addition to v0.2's lab: a duplicate `(symbol, time, sequence)`, a sequence above $2^{53}$, sub-millisecond timestamps, and a quotient just below a rounding tie.

---

## 15. Roadmap

Milestones are ordered by risk. The first answers questions. `docs/history/implementation-plan.md` breaks each into work packages with inputs, acceptance tests and dependencies.

**M0 — Spike.** Output is a filled-in capability table and measured budgets, not features.

| Hypothesis | If false |
| :-- | :-- |
| Frozen own-property namespaces complete without side effects in three runtimes at realistic catalog sizes, with `frame.c` reused across schema-preserving verbs. **Measured, and true within two limits of the consoles** (E1, decision 0013): at 50, 400 and 1 600 columns and at 300 and 3 000 tables, the completers of Node's REPL, of Chrome DevTools (its protocol calls, against Chromium 158 and Node 22) and of Firefox 161 list the names in a median of at most 26 ms a question, and no getter, trap or request runs and nothing is built or changed. Firefox offers at most 1 500 names until a prefix is typed, and no console offers a name that is an integer. A person typing in either browser's console window was not observed, and `db` was built in the experiment, as §4.1 describes it, because the library has no catalog yet | Scoped catalogs, or pure getters (O-1). **Neither is needed.** Getters complete the same and cost more; a Proxy is completed by no console. What an eager catalog costs is by the column: 0.3 to 0.6 µs and about 220 B each (§4.1) |
| Arrow decodes at least $3\times$ faster than JSON on a stated device and dataset. **Measured (decision 0011):** to open the columns, 200 to 500 times faster. To read every value out as a JS value, 3.5 to 4.4 times in Node and 1.6 to 2.3 times in Chromium with Flechette as shipped; 3.7 to 6.5 times in both when strings are decoded per batch. RowBinary reads values out within 1.6 times of Arrow, in either direction | Arrow becomes optional; RowBinary becomes the default |
| A `RowBinaryWithNamesAndTypes` decoder fits $< 4$ KB gzipped and removes the JSON data transport projection (O-2). **Measured (decision 0011):** true. 1.5 kB, and no cast for any type in §9.3's table. **Taken** (decision 0029): RowBinary is the fallback codec, and JSON is not a result codec | Keep JSON plus the transport projection. **Not needed** |
| Every injected mid-stream failure is detected on every tier. **Measured, and false as §9.4 is written** (E3, decision 0015): on 26.8 and 26.11, read with `fetch` in Node and in Chromium, of 4 438 injected failures the steps of §9.4 caught 2 845, `fetch` rejecting the read caught 594 more, 232 damaged nothing, 270 stalled without end, 6 ended the Node process inside `fetch`, and 491 were accepted as a complete result. A failure the server reports was caught in every tier and codec except JSON under `http_write_exception_in_output_format = 1`. What was accepted: a RowBinary or JSON response that an intermediary cut on a row boundary and ended correctly (never Arrow, which has its marker), a piece missing or repeated on a boundary, and a flipped bit. **§9.4 has been rewritten** by decision 0029: a rejected read and a stalled stream are failures, a framed stream must end in its `progress` packet with the right row count, and the fallback codec is sent buffered with its row count checked. A flipped bit that keeps the framing and the count is still not detected, and §9.4 says so | Buffer small results; restrict streaming. Small results are buffered already (§9.4 step 5) and there every server failure was a real HTTP error. A row count closes 254 of the 491, and buffered and framed responses carry one; plain streaming does not. **Taken** (decision 0029): streaming is restricted to Arrow |
| The settings each `readonly` level can change match §9.1 on Cloud and self-managed | Revise the probe table |
| A row-limited subquery stops reading at its limit, with no settings privilege. **Measured (E5, decision 0016):** true on 26.8 and 26.11 for a read with no criterion: a bound of 10 million read 10.04 to 10.24 million of 20 million rows, under every `readonly` level and settings constraint tried. Not true of rows read when a criterion or an order is inside the bound. **Decided** (decision 0030): on a narrowed frame the bound is applied to the table and the criteria to the rows it delivers, and a bounded read under a server cap below the bound plus the overshoot fails with `E-SERVER` (§4.5) | Bound discovery with `max_rows_to_read` where changeable; elsewhere it needs `scan: "full"`. **Not taken** (decision 0016): chdf never sends that setting on a discovery read |
| `system.constraints` exists on the baseline. **Measured (E6, decision 0017):** true on 26.8, as on 26.11, and on both it is behind a grant of its own: an identity with only `SELECT` on its table is refused (error 497). The table definition carries the constraints on both | Read constraints from the table definition, or drop declared ranges (O-21). **Taken** (decision 0030): constraints are read from the table definition on every server, and `system.constraints` is not used |
| A synchronous 128-bit hash of canonical node bytes adds no measurable cost to building a chain. **Measured, and false as worded** (E7, decision 0009): the function is not the cost, but a node's canonical bytes are, at about 5 µs a node against 2 to 4 µs for the verb | Hash lazily at `sql()`, and keep structural comparison for subplans. **Taken:** hashes are computed when first asked for and kept per node (§3.1) |
| Sharing unchanged column expressions between frames keeps a schema-changing verb on a 400-column table to one namespace allocation (§5.1). **Measured, and true** (E1, decision 0013): `assign` on 400 columns builds one namespace and one expression, 54 objects in all, in 34 to 48 µs; the namespace is linear in the width, about 7 µs and 13 to 16 kB per 100 columns in Node, half of which is hash tables outgrown while it is filled. The experiment removed two to three objects per column from `src/frame.ts` that were neither: 870 objects before | Pure getters (O-1). **Not taken:** measured at 2.6 to 6.6 times the cost of the shared namespace |
| The server rejects an unset substitution on every seal target, and folds a constant presence flag before index analysis (O-23). **Measured (E8, decision 0018):** true on 26.8 and 26.11 for `direct`, `views` and `handlers`: 4 of 980 marks, flagged and specialised alike, and error 456 for an unset substitution. `endpoints` was not measured. **Decided for those three** (decision 0030): presence flags, in the two forms of a criterion §10 names. **For `direct`** (decision 0032, experiments E12 and E14): the two guards on the flags as well, which say every predicate; `endpoints` stays open | One sealed variant per combination of optional parameters, up to a stated bound. **Not needed** on `direct`, `views` and `handlers`; undecided for `endpoints` |
| A subplan emitted once is executed once by the server. **Measured, and false** (E9, decision 0019): on 26.8 and 26.11 a CTE used twice reads 16 million rows of an 8-million-row table, as the same text written twice does | Recognising equal subplans saves typing and SQL text, not work, and §3.1 says so. **Taken** |

**M1 — Core semantics.**
- *M1A (Fluent AST & Kernel):* The typed builder surface (`Frame` verbs and expression types), types, S-rules (including S25/S26 and `inRange` expressions/placeholders), compiler, alias hygiene (O-3), `tableRef`, the offline `catalog` with `attach` and `frame(plan)`, the kernel check, the ledger with `expect`, `annotate` and `as` nodes, uniqueness evidence (§8.4), the law file, and the semantics, differential, type, determinism and plan-compile negative suites. Declared domains, `withRoles` static hint narrowing, `info()`, `distinctValues`, `valueCounts`. The normative data files (§14).
- *M1B (Formula and source):* The `expr` parser and corpus; canonical source (`toSource`, `parseSource`, the chain grammar, the round-trip suite), after which fixtures and golden tests are written as source; core bundle measurement (moving `parseSource`/`toSource` to a package of their own if `chdf` exceeds budget).
- *M1C (Wire and results):* `connect`, the capability probe, the `direct` and `mock` transports, parameter encoding on the wire, failure detection, the fallback codec and `chdf/arrow`, `Table`, and the terminals with the truncation probe. No earlier milestone built these: M0 only measures them and M3 only guards them.
- *Exit:* all fixtures pass across the matrix, through the product's own transport; the core bundle budget and a compile-time budget for a reference chain are locked from measurement.

**M2 — Time and joins.** `resample`, `roll`, ASOF with audit, roles, model inference (§8.5), `checkCausal`, the `ts` pack with its schema helpers (`PreserveCol`, `SumCol`, `MeanCol`).

**M3 — Guards and cache.** Advisor, cost guard (`auto`, `preflight` and `server` modes), completeness reporting, in-memory and server caches. Bounded discovery: `values` (with `counts: false`), `describe`, `observe`, automatic observation and `chdf pull --profile`.

**M4 — Console and sealing.** Safe-mode console and permalinks; controls drawn from `info()` and unbound parameters (including optional filters and time ranges); sealed options queries with public frequency-disclosure warnings; `chdf check` and `chdf guide`; `chdf seal` for `endpoints` and `handlers`, then `views`.

**M5 — By demand.** `qf`, `otel`, the local subset, persistent cache.

---

## 16. Open questions

| | Question | Decide at |
| :-- | :-- | :-- |
| O-1 | Does reusing frozen `frame.c` across schema-preserving verbs keep eager allocation fast enough on 400-column tables, or do schema-changing verbs still need pure getters? E1 measured it and decision 0013 proposes the answer: reuse is enough, and getters are slower than what they would replace. It waits for a person to close it. | M0 |
| O-4 | Do parameterized views accept definer security on target versions? | M4 |
| O-5 | Exact quantiles of `Decimal` columns. | M1 |
| O-6 | Checked 64-bit arithmetic. | M1 |
| O-7 | Which deployments accept bearer tokens. | M0 |
| O-8 | The `fn` namespace: a generated static list, or built at connect? A static list also lets `fn.<name>` type-check under `noUncheckedIndexedAccess`, which an index signature does not. **Closed by decision 0055:** neither. The namespace keeps the contracts' index signature, and is checked rather than typed: against the server's list in the catalog snapshot at plan compile. | M1 |
| O-9 | When framing's base64 cost is worth paying. | M0 |
| O-11 | Can a time window that excludes later same-timestamp rows be expressed without switching to a `rows:` frame? | M2 |
| O-14 | Rounding modes beyond half-away and truncation need a remainder-aware division. Specify them or drop them. | M1 |
| O-15 | Storage for decimals wider than 64 bits: limb arrays or boxed `bigint`. Storage for `UUID`, `IPv6` and `FixedString`, which are fixed-width binary on the wire. | M0 |
| O-18 | Which pure kernel functions get a machine-checked proof, and in which tool. Candidates: canonical form, the parameter encoder's round trip, the rounding lemma behind S13. | After M1 |
| O-19 | Can `chdf guide` be complete and still fit one reading by a model? | M4 |
| O-20 | Dictionary lookups: a typed core node, or `fn.dictGet` with a stated type? Labels in `values()` need one of them. | M3 |
| O-22 | A bounded discovery read is biased towards the rows the server reaches first. Is a time-bounded default better where an event-time role exists? | M3 |
| O-23 | On ClickHouse Cloud query endpoints (the `endpoints` seal target) only: does a query endpoint pass a `UInt8` flag and a typed parameter to the server as the HTTP interface does, and refuse an unset one? The server's half is measured on a ClickHouse Cloud service over its HTTP interface (experiment E12, decision 0032): it folds both forms and both guards before it reads the key, and refuses an unset substitution while its flag is 0 (error 456). What is left needs an endpoint in someone's organisation. If an endpoint does not pass them, optional parameters on sorting keys warn or emit distinct endpoint variants in `seal` there. Decided for `direct`, `views` and `handlers` (decisions 0030 and 0032, under "Decided" below). | M1 |
| O-25 | The sealable module: what an exported frame function receives, how options queries are named, and which of an options query's parameters is the search text. | M4 |
| O-27 | Laws about a result as well as about a frame: complete, exact, no older than a bound. They need no extra query. | M3 |

**Decided**
- *O-12, 2026-11-24.* `sum` of no rows is 0 by default. `sumOrNull()` returns NULL instead (S4).
- *O-13, 2026-11-24.* NaN is a value, not a missing marker. Frame-level `nanToNull()` converts every float column at once (S3).
- *O-16, 2026-11-24.* Literals are strict for every column type (S23), checked synchronously at plan compile for fractional/out-of-range JS numbers.
- *Framing, 2026-11-24.* The project is pandas-inspired, not pandas-compatible (§7).
- *Schema first, 2026-11-24.* Autofill of dimensions, enums and constrained values is a first-order requirement (I1, L14, §4).
- *Observation, 2026-11-24.* Loading observed values is explicit by default; `connect({ observe: "auto" })` is the opt-in (§4.5).
- *Time range parameters, 2026-11-25 (v0.4).* `inRange(from, to)` accepts literals, `param()` placeholders and temporal row expressions (`ago(...)`) (S15, S25).
- *Optional filter parameters, 2026-11-25 (v0.4).* `param.optional(name)` explicitly marks optional filter parameters (`required: false`) and binds `undefined` as predicate omission, keeping SQL `NULL` strictly separate (S26).
- *Count-free public options, 2026-11-25 (v0.4).* `distinctValues()` and `values(col, { counts: false })` list values without frequency disclosure (§4.4, §12.2).
- *Static hint narrowing on `withRoles`, 2026-11-25 (v0.4).* Inline string `values` declared on `TStr` columns via `withRoles` narrow `TStr<Hint>` statically (§4.3).
- *Guard mode names, 2026-11-25 (v0.5).* `"auto"`, `"preflight"` and `"server"`, as the v0.4 contracts and tests already had them (§11.1).
- *O-2, 2026-11-26 (decision 0029).* The fallback codec is `RowBinaryWithNamesAndTypes`. JSON is not a result codec (§9.3).
- *O-3, 2026-11-27 (decisions 0039 and 0042).* Alias hygiene. No reference inside a stage is by an output alias: every input column is qualified by its stage's alias, a computed column is written again where it is used, and a stage that another reads names its outputs with internal names (§10). Measured on the embedded engine, on the 26.8 baseline with the analyzer on and off under both values of `prefer_column_name_to_alias`, and on the newest release.
- *O-10, 2026-11-26 (decision 0029).* The Arrow end-of-stream marker is necessary and not sufficient. chdf checks it by walking the stream's framing; its absence is a failure, and its presence proves nothing (§9.4).
- *O-21, 2026-11-26 (decision 0030).* Constraints are read from the table's definition on every server and for every identity; `system.constraints` is not used. They are recognised by shape, never by comparing expression text, and the shapes are the four of §4.2. A declared domain whose column the identity cannot read is dropped (§4.1, §4.2).
- *O-24, 2026-11-29 (decision 0060).* Canonical source is a fluent chain with every literal typed, `10:Float64`, and the IR version travels on its first line, `chdf 0.5.0` (§5.4). The owner chose both.
- *O-26, 2026-11-29 (decision 0065).* Analytics that need a new node: top-N per group is a verb, `limitBy(n, { by })`, written `LIMIT n BY`; `rowNumber`, `rank` and `denseRank` are window kernels under `over` (T3); `how: "full"` is a join, with the S8 sentinel on both sides. `how: "right"` is not added: it is `left` with the sides swapped. Sampling is left to `sql()`: its rows are not a function of the plan alone. Each is a package of M2, and enters the contracts and the tables with it.
- *O-17, 2026-11-27 (decisions 0026 and 0037).* `neg` of an unsigned integer is signed and one size up (decision 0026). `floordiv` and `mod` of an integer have the dividend's type and take a divisor of that type (S14), and `plus` and `minus` of a `Date` give a `Date` (§5.1).
- *O-23, in part, 2026-11-26 (decision 0030).* On `direct`, `views` and `handlers` an optional parameter is sealed once, behind a presence flag, and chdf emits only the two forms §10 names. For `endpoints` the question is still open, and O-23 stays in the table above with that scope (§10, §12.2).
- *Presence flags for every predicate, 2026-11-27 (decision 0032, which replaces "the two forms and no other" of decision 0030 and the refusal of decision 0031).* An `or` whose every operand may be omitted, beside an `and`, and such an `and` beside an `or`, each take a guard on the flags alone; a `not` is written on the criterion, so that no flag stands under one. Four spellings, and no other. Decided for `direct`; a seal for `views` or `handlers` refuses a predicate that needs a guard until it is measured there (§10, §12.2). O-23 is narrowed to what a query endpoint passes on.
- *Bounded discovery, 2026-11-26 (decision 0030).* On a narrowed frame the row bound is applied to the table and the frame's criteria to the rows it delivers; and a bounded read can fail, with `E-SERVER`, under a server profile whose cap on rows read is below the bound plus the overshoot (§4.5). O-22 is not decided by this.

**Adopted with the baseline.** Proposed in v0.5 and adopted by decision 0001. The review gives the reason for each (`docs/history/v0.4-review.md` §6). Any of them can be reopened by an issue and a new decision record.
- *P-1, positioning.* §1 leads with five commitments. "Pandas-inspired" describes the vocabulary and lives in §5 and §7.
- *P-2, optional parameters.* Omission removes the criterion from its `and`, `or` or `not`; range bounds are independent; a typed optional parameter is not nullable; `E-PARAM` (S26).
- *P-3, declarations are nodes.* `as`, `annotate` and `expect` are in the plan; `Plan.require` is gone (§3.1).
- *P-4, `typed` is static only.* Erased, and not a ledger entry (§5.6, §8.3).
- *P-5, sealed hash.* Over what the server runs, with the plan hash recorded beside it (§12.2).
- *P-6, offline catalog.* `catalog(snapshot)`, `attach`, `frame(plan)`, `E-OFFLINE`; a `Connection` is a `Catalog` (§4.1).
- *P-7, uniqueness evidence.* One definition for L7, S1, S7, S10 and S20; an annotated `tieBreakSeq` counts as assumed uniqueness (§8.4).
- *P-8, model inference.* A closed table of rules; those marked † are hypotheses (§8.5).
- *P-9, L15.* Compiling is a function (§2).
- *P-10, `planHash`.* Synchronous, 128 bits, a fingerprint (§3.1).
- *P-11, `agg`.* A whole-frame reduction as a verb (§5.2).
- *P-12, static tightenings.* `select` and laws need a name; `expect` takes `check` or `assume`; `values` without counts orders by value; no `Nullable(Nullable)` (contracts).
- *P-13, normative data files.* `verbs.json`, `types.json` and `errors.json` beside `reductions.json` (§14).
- *P-14, canonical source at M1B.* Built before the console, so fixtures can be written in it (§5.4, §15).
- *P-15, reserved prefix.* `_chdf_` (§10).
- *P-16, literal text.* A timestamp string carries a zone designator (S15); a `search` parameter is a `String` (S25).

---

## 17. Known limits

A flat list, to read before trusting a result.
- The static types are provisional until each server version has been checked against `DESCRIBE` (§6.1).
- Fractional JS `number` literals passed to `TInt` or `TDecimal` cannot be rejected by `tsc` alone and are caught synchronously at plan compile (`.sql()` / `.toIR()`) (§6.1, S23).
- Every guarantee is about chdf's contract on the tested server versions. A server defect or an untested version is outside it.
- Floats are not exact. Parallel aggregation can change the last bits of a float sum between runs.
- A condition of a join, or a filter right after one, that reads one side can be tested on every row of that side before the join, and so can fail with an overflow (S13) on a row the join removes: a query can fail where the rows it would give have no value that overflows (decision 0064).
- Which zero a reduction returns, 0 or −0, is not specified: the two are equal, and `min` and `max` return the one they met first (S3).
- The mean of integers of 256 bits is taken over the values as `Float64`: it cannot wrap, and it is not exact (S14).
- The exact sum of a `mean` of integers is made a `Float64` by the server before it is divided by the count (S14). Past $2^{64}$ the servers round an integer twice on the way, so the result can be one unit in the last place from the exact sum rounded once: the mean of the `UInt64` values $2^{64}-1$ and 2050 is $2^{63}$ on every engine, where $(2^{64}+2049)/2$ rounded once is $2^{63}+2048$ (experiment E19).
- A reduction whose result is a `Float64` computes from its values as `Float64` (S11): an integer past $2^{53}$, or a decimal with more significant digits than a `Float64` holds, is rounded before it is counted. Measured on every engine (experiment E19): the median of `Int64` 9223372036854775807 and −9223372036854775808 is 0 where −0.5 is exact; the median of $2^{53}+1$ and $2^{53}+3$ is $2^{53}$, and their sample variance 8, where $2^{53}+2$ and 2 are exact; the sample variance of the `Decimal(38, 10)` values $10^{27}+0.1$ and $10^{27}+0.3$ is 0 where 0.02 is exact. numpy 2.5 and pandas 3.0 give the same variance and the same median at the ends of `Int64`, and $2^{53}+2$ for that median. This is the rule, by the owner's ruling (decision 0043). Exact forms for integers are an optional import, `chdf/packs/exact`, which is not built yet (§3.2).
- `wavg` multiplies and sums in `Float64` (§5.3): each value and each weight is a `Float64` before it is multiplied, so it cannot wrap, and past $2^{53}$ it is not the quotient of the exact sums. Measured on every engine (experiment E19): 7 and 3 weighted by $-(2^{63}-1)$ and $2^{63}-2$ are −inf, where the exact sums give $2^{65}-1$, because each weight is $2^{63}$ as a `Float64` and the two cancel; 1 and 0 weighted by $2^{53}+1$ and 1 are 1, where the quotient is 0.9999999999999999. A sum of many products is rounded as it grows, by the order of addition, as a `sum` of floats is. Under `.distinct()` the pairs are told apart as the integers they are. `wavg` stays so by the owner's ruling (decision 0041), because exact sums cost more: built in, for two integers of up to 64 bits summed in 256 bits, three to four times the time over fifty million rows (experiment E19). Who needs them writes the formula out. `x.widen().mul(w.widen()).sum().div(w.widen().sum())` is the quotient of the exact sums at about twice the time: one `widen()` holds any product of two 64-bit values, and their sum as far as 128 bits go, past which it wraps (S14); widened twice it holds every such sum, at four to six times the time. Written out it is not `wavg` in two ways: a weight whose value is NULL still counts unless both sums take the same `.where`, and over no rows it is NaN. `chdf/packs/exact` will carry the form (§3.2).
- `var`, `std`, `cov` and `corr` compute in `Float64` by the server's algorithm (S12), which takes each deviation from a mean that is itself a `Float64`. So values far from zero and close to each other lose digits: the population variance of the `Int32` values 2147483647, 2147483647 and 2147483646 is 2/9, and every engine gives 0.22222224871317545, right to seven places (experiment E19). The exact forms of `chdf/packs/exact` keep every digit of an integer column (§3.2). Where a deviation, a product of two deviations or a sum of them passes the largest `Float64`, the algorithm overflows on the way, and the result is NaN or an infinity by the order it meets the values, not the exact value rounded: no law promises one of them. Where a product of two deviations is too small for a `Float64`, it is lost: the correlation of 0 and 5e-324 with −2.25 and −7.75 is −1, and every engine gives −inf. An infinity among the values does the same to `cov`, which is NaN or an infinity by that order; `var`, `std` and `corr` are NaN there (decision 0041).
- `ewm` gathers the values of its group with their places in the order, and sorts them, so what it holds is as large as its group (§5.3). A `first` or a `last` holds one row.
- A weight of `ewm` is $2^{-d/h}$ in `Float64`, which is 0 below about $2^{-1074}$: an infinite value that far from the last row is NaN, where its weight held exactly would leave the infinity (§5.3).
- The sum of a decimal wider than 38 digits can leave 76 digits and wrap, with no error (S13).
- Decimal arithmetic with an operand of more than 128 bits, a decimal of more than 38 digits or an integer of 256 bits, is computed in 256 bits, and nothing is above them (S13). A sum, a difference or a product that leaves them wraps with no error or fails with the overflow error, by the server and the operation: measured on every engine (experiment E20). A `UInt256` of $2^{255}$ or more is itself past what a decimal of 256 bits holds: beside a decimal, 26.8 wraps it and the newer servers fail. `widen()` reaches 76 digits and no further.
- A decimal quotient whose types say it may pass 256 bits is computed by the server's `divideDecimal` (S13): one whose operands or places are that wide, the `mean` of a decimal of more than 18 digits, and every `wavg` of a decimal, since their sums are typed 76 digits. `divideDecimal` is right as far as 76 digits go and not at their end (experiment E20): with a divisor of 76 digits, or the dividend $-2^{255}$, it can give a wrong quotient, on every engine; and it fails with the overflow error where the quotient with its guard digit passes 76 digits, though the quotient alone would fit.
- A decimal of more than 38 digits beside a decimal of other places is compared as the server compares them (S27): it brings the side of fewer places to the other's in 256 bits, and where that leaves them 26.8 answers wrongly under its defaults, and the newer servers fail, or answer wrongly with `decimal_check_overflow` off (experiment E20).
- Three join key pairs are permanently refused at compile time with `E-CAPABILITY` (decision 0094): mixed-scale decimals of more than 38 digits (`Decimal256`), `UInt256` beside a signed integer (no ClickHouse integer type holds both), and composite (`Array`, `Map`, `Tuple`) keys (the server joins them by raw bits, separating `0.0` from `-0.0` and equating `NaN` with `NaN`). Cast or join on scalar keys instead.
- An overflow fails the query even where the row that overflows is one the plan removes (S13). "Exact, or the query fails" is by a conversion that fails, and the server may compute an expression for a row before a filter, a reduction's `where` or a limit discards it. Measured on every engine (experiment E20, `removed.ts`): a product past 128 bits in a row that one filter removes fails a second filter that reads the product, over a MergeTree table under the defaults, where the server orders the conditions itself; under `short_circuit_function_evaluation = 'disable'` a reduction's `where` does not keep its argument from being computed for the rows it removes; and under `query_plan_merge_expressions = 0` a projection after a limit is computed for the rows before it. An error, never a wrong row. A NULL operand is not such a row: it gives NULL whatever is stored under it (S13).
- The `mod` of a float is $a - b \lfloor a / b \rfloor$ computed in `Float64` (S14). Where the whole quotient is past $2^{53}$ the product is not exact, and the remainder is what the multiplication lost: `1e300` mod 1001 is not the remainder of the integer $10^{300}$.
- A float inside an array, a map or a tuple that is a key, under `distinct` or in `nunique`, is kept by its bits: two NaNs of other bits are two values there, and −0 is not 0. S5's rule reaches a float key and not inside one.
- A caller that sends a list to the server itself, with no chdf in the path, gets the server's `IN`, which finds a NaN by its bits and tells 0 from −0 (S27).
- The server rewrites a flat chain of three or more equalities on one column into `IN`, which tells 0 from −0, so `a = -0. OR a = 1 OR a = 2` misses a 0. chdf writes every `or` as two operands in parentheses, which the server does not rewrite, so a compiled query is not affected; SQL written by hand is (S27).
- The server's pass on redundant comparisons (`optimize_redundant_comparisons`, on by default from 26.11) can lose the primary key of a `LowCardinality` column when one comparison on it implies another (`key = a AND key <= b`), and then reads every granule. It also does not see a comparison behind a presence flag, so a query that carries flags can read more than the same query written without them, and still be right (§10).
- On 26.8 with the analyzer off, a filter that folds to false is named by the text the server gives the constant, and a column of that name is taken for it (#162). Two cases, measured on port 28125 (26.8.49.6):
  - A column the frame declares, named as such a text: `0`, `_CAST(0, 'UInt8')`, `CAST(false, 'Bool')`. Its table is read by a stage of its own (§10), and the old analyzer carries the constant filter into that stage too. Where the column's type cannot stand for the constant the query fails with the server's error, 59 ("Invalid type for filter in WHERE", for a column `0` of `DateTime('UTC')`, `Nullable(UInt256)`, `Decimal(38, 10)` or `String`) or 386 (for `_CAST(0, 'UInt8')`); where it can (`0` of `UInt8`) the rows are right, because the outer filter stays. An error, never a wrong row.
  - A column the frame does not declare, named `0`, in a statement that names none of the table's columns, under a filter that names none and is false: the rows where `0` is not zero are counted. These are wrong rows. Since decision 0040 a null test and the empty list keep their argument, so a filter that tests a column names it. A statement still names no column where the plan's own filter names none: a comparison of two literals the user wrote, `count()` under it, or under it beside a criterion that is removed because its parameter was omitted (S26), or with the columns standing only in outputs that nothing reads, which the printer drops. Each counts 2 where 0 is due on that table, measured on port 28125.
- `checkCausal` and every law on a frame are relative to declarations. A wrong role gives a wrong certificate.
- An opaque node switches off pruning, role propagation and causal checking for whatever flows through it.
- A dynamic frame is checked at plan compile, not by TypeScript.
- A column reference is a name. Used in a frame that lacks the column, it passes the TypeScript checker and fails at plan compile with `E-NAME` (§5.1).
- `typed<S>()` and the type arguments of `connect`, `catalog`, `view` and `query` are erased. A wrong one gives wrong static types, not a wrong query; the schema that arrives with the data is authoritative (§6.2).
- Inside code that is generic in the schema, column operators are not available statically. Such code works on `untyped()` (§5.6).
- Dynamic access (`r.level`, `fn.sigmoid`, an untyped `chdf.db`) is an index signature, so under `noUncheckedIndexedAccess` each access needs `!` or `col(name)`. Generated catalog types avoid this.
- Only a type closes a domain. Constraints, annotations and observed lists advise and never reject (§4.2).
- An observed list is true of one read by one identity. A bounded read can miss values, and says so (§4.5).
- ClickHouse has no foreign keys. The link from a code to its labels is an annotation, and a wrong one gives wrong labels.
- Static suggestions (`TStr<Hint>`) exist for string columns only. Other types get their values at run time.
- A proof, where one exists, is about chdf's model of the server, not the server.
- A credential in a browser is public. chdf narrows what it can do only through what the server enforces (§12).
- The `direct` transport and every terminal are M1C work. Until then `sql()` compiles and any ClickHouse client runs the result.
- A cross-origin page may not see response headers, and then progress and some failure detail degrade (§9).
- A result in the fallback codec does not stream: the server holds it until the query has ended (§9.4).
- Damage in transit that keeps a response's framing and its row count is not detected by chdf. That is the transport security's job (§9.4).
- Node's `fetch` can end the process on one kind of broken compressed response, where no library code can catch it (§9.4).
- The local subset (`chdf/local`) is intentionally small (no windows, resamples or ASOF joins offline), and there are no writes.
- Whatever §16 still lists as open.

---

## Appendix A — Lineage Summary (v0.2 $\to$ v0.5)

| Area | v0.2 | v0.3 | v0.4 | v0.5 |
| :-- | :-- | :-- | :-- | :-- |
| Positioning | pandas-like | pandas-inspired, schema first | Same | Five commitments lead §1; pandas wording moves to §5 and §7 |
| Execution & Namespaces | L1, L2 with pack keys on records | Pack keys removed; `.pipe()` | Zero-allocation `frame.c` reuse on schema-preserving verbs | Unchanged column expressions shared between frames; offline `catalog(snapshot)`, `attach`, `frame(plan)` |
| Plan | — | Derived-free canonical plan, Merkle hash | Laws in `Plan.require`; `.as` and `withRoles` outside the plan | Declarations are nodes: `as`, `annotate`, `expect`; hash is synchronous and a fingerprint; L15 |
| Discovery & Domains | `hydrateEnums`; observed values inside `ChDtype` | Domains with standing (`closed`, `declared`, `observed`); `info`, `valueCounts`, `values`, `describe`, `observe` | Adds `distinctValues` verb and `counts: false` on `values()` to avoid frequency leaks; static `TStr<Hint>` narrowing on `withRoles` | Model inference rules stated (§8.5); a `search` parameter is text |
| Parameters | Typed `param(name, type)` only | Untyped `param(name)` inferred from comparison column (S25); `SealedEntryBase.required` unplumbed | `inRange` accepts `param()` and `ago()`; `param.optional()` plumbs `required: false` end-to-end (S26) | Omission removes the criterion, range bounds are independent, `E-PARAM`; sealed once with presence flags |
| Order and uniqueness | Implicit | L7, S1, S10, S20 each in their own words | Same | One definition of uniqueness evidence and total order (§8.4) |
| Packs | Baked into core AST | Pure functions via `.pipe()`; `untyped()` / `typed()` | Adds schema-derivation helpers (`PreserveCol`, `SumCol`, `MeanCol`, `FloatCol`, `CountCol`) | One generic shape: `untyped()` in, `typed<Out>()` out; `typed` is static only; `AnyFrame` |
| Cost guard | Cached by plan shape only | Parameter-aware `EXPLAIN ESTIMATE` | Adds `guardMode` (`"auto"`, `"preflight"`, `"server"`) | Document aligned with the contracts |
| Sealing | — | Hash-addressed routes and views | Count-free options | Hash covers what the server runs; plan hash recorded beside it |
| Core bundle | Hard 22 KB gate with solvers + parser | Solvers moved to `qf`; 22 KB `[HYP M1]` | M1A/M1B split; 22–30 KB `[HYP M1]` | Canonical source built at M1B |

---

## Appendix B — Contract Changes

### B.1 From v0.4 to v0.5

Applied in `contracts.ts`. The first two rows are defects: the v0.4 file and its tests did not compile.

| Contract | v0.4 | v0.5 | Why |
| :-- | :-- | :-- | :-- |
| `Frame.rename` | Return type failed its `Schema` constraint | Wrapped in `AsSchema<...>` | The file did not type-check on any compiler |
| `AnyFrame`; `Builders`, `ParameterOptions`, `FixtureLab`, `FrameFn` | Took `Frame<Schema>`, to which no frame is assignable | Take `AnyFrame`; `FrameFn` defaults to the dynamic schema | `Frame<S>` is invariant in `S` (§5.6) |
| `Catalog`, `catalog()`, `Connection.attach`, `Catalog.frame`, `AnyConnection` | No offline entry point, and no path from a `Plan` or an offline frame to execution | Added; `Connection extends Catalog` | L10, L11, §4.1 |
| `PlanNode`, `ExprNode`, `Plan` | `Plan.require`; no node for `.as` or `withRoles` | `expect`, `annotate` and `as` nodes; `require` removed | A plan holds what changes a result or a verdict (§3.1) |
| `LedgerSource` | Included `typed` | Removed | `typed<S>()` is erased (§5.6) |
| `ParamBuilder.optional(name, type)` | `Expr<T, true>` | `Expr<T, N>` | Omission removes a criterion; it is never NULL (S26) |
| `ErrorCode` | `E-UNBOUND` covered offline frames and parameters | Adds `E-OFFLINE` and `E-PARAM` | One meaning per code (§13) |
| `ValuesOptions` | `counts: false` with `order: "count"` accepted | A union: without counts, the order is by value | Static where it is cheap |
| `law.unique`, `law.notNull`, `Frame.select`, `ExpectOptions`, `t.Nullable` | Accepted no names, `check` with `assume`, and `Nullable(Nullable)` | Rejected statically | Same |
| `Frame.agg` | A whole-frame reduction only as `groupBy([])` | Added | §5.2 |
| `CompiledQuery.relative` | `{ name, back }` | Adds `type` | Another client can bind it (§3.1) |
| `SealedEntryBase` | `hash` over the plan and compiler version | `hash` over what the server runs; adds `planHash` | Additive deploys (§12.2) |
| `Roles.uniqueOrder`, `planHash`, `Frame.typed`, `Frame.bind` | — | Doc comments restated | §8.4, §3.1, §5.6, S26 |
| `snapshotVersion`, `sealVersion` | `"0.4"` | `"0.5"` | |

### B.2 From v0.3 to v0.4

As shipped in `Chframe_V0_4_Contracts.ts`. Four rows of the v0.4 appendix described shapes the file did not have; they are corrected here.

| Contract | v0.3 | v0.4 | Why |
| :-- | :-- | :-- | :-- |
| `TimeAccessors.inRange` | `(from: string \| Date, to: string \| Date)` | Accepts `Lit<T> \| Placeholder<string> \| TimeBoundExpr` | Time-range forms (`param("from")`) and relative windows (`ago("24h")`) are essential (S15, S25) |
| `Placeholder` & `param` | `Placeholder<Name>`; always required | `Placeholder<Name, Required extends boolean = boolean>`; adds `param.optional(...)`; the `param` node gains `optional?: true` and `ParamInfo` gains `required: boolean` | Connects `SealedEntryBase.parameters[].required` and defines optional parameters (S26) |
| `Frame.distinctValues` & `ValuesOptions.counts` | Only `valueCounts` (always emits `count`) | Adds `distinctValues(col, opts)` returning `Frame<{ value }>`, and `counts` on `ValuesOptions` | Prevents trade/row volume disclosure on public sealed pages and skips count state when unneeded (§4.4, §12.2) |
| `Frame.withRoles` | Returns `Frame<S>` unchanged | `withRoles<const R extends ScopedRoles<keyof S & string>>(roles: R): Frame<WithRoleHints<S, R>>` | Inline declared string dimension `values` statically narrow `TStr<Hint>` in the editor (§4.3) |
| `Frame.bind` | Accepts scalar JS primitives and `null` | Also accepts arrays, and `undefined` to omit optional parameters (S26) | Clean local execution of optional form filters |
| `QueryBudget.guardMode` | Implicit pre-flight `EXPLAIN ESTIMATE` | `"auto" \| "preflight" \| "server"` | Saves 1 RTT on Cloud when server read limits are probed changeable (§11.1) |
| `Codec` | No RowBinary | Adds `"row_binary"` | M0 can measure it (§9.3, O-2) |
| Pack type helpers | Only `untyped()` / `typed<Out>()` | Exports `PreserveCol`, `SumCol`, `MeanCol`, `FloatCol`, `CountCol`, `NumericKey` | Lets packs like `ts.ohlcv` declare exact output types (§5.6) |

---

## Appendix C — Adopted from Bend 2

Bend 2 is a proof-checked language aimed at code written by AI agents. chdf takes its discipline, not its technology.

| Bend 2 | chdf | Where |
| :-- | :-- | :-- |
| A person writes the laws; the agent writes the proofs, and cannot ship without them | People own `LAWS.md` and the fixtures; code and checks may come from an agent | §14 |
| A change that breaks a law fails to check | `expect(law)` must be proved, or explicitly checked or assumed | §8.3 |
| Escapes from a check are marked in the source (`@unsafe`) | One ledger lists every assumption and every opaque node | §8.3 |
| A small kernel re-checks what the larger checker accepted | The kernel validates what untrusted passes emit | §3.5, §10 |
| Candid notes on what is and is not trusted | A trusted-base statement, evidence levels per law, and a flat list of limits | §2, §3.5, §17 |
| Effects appear in types, and the available ones are listed | A closed effect list; everything without a Promise is pure, and the clock is an argument | §3.4, L10 |
| Recursion must terminate unless marked | Passes are fixed in number and every iterating construct is bounded | L13 |
| A hub package is identified by its hash | Plans are Merkle-hashed; sealed queries are addressed by hash | §3.1, §12.2 |
| Values are affine: one owner, no sharing | Result buffers have one owner and move between threads | §9.7 |
| `bend guide` prints the whole language for an agent | `chdf guide`, and a canonical source form for plans | §3.2, §5.4 |