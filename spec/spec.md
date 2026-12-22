# `chdf` — Architecture & Specification

*A typed, self-describing analytical workspace over ClickHouse for JavaScript and TypeScript.*

**Status:** v0.5 implementation baseline, adopted 2026-11-25 (decision 0001). Amendments are made exclusively via decision records in `decisions/` and are marked inline where they apply. This document incorporates the review of Draft v0.4 (`docs/history/v0.4-review.md`).

**Lineage:** Quarry v0, followed by chframe v0.1 through v0.5. The project was renamed `chdf` when this repository was created (decision 0002); archived documents retain the older name. Appendix A summarizes changes across versions, and Appendix B lists contract changes.

**Companions:** `spec/contracts.ts` defines the public TypeScript types for this specification, and `spec/contracts.test-d.ts` verifies those types against the examples here. Both compile under `--strict` on TypeScript 5.0 through 7.0. Active work is tracked in repository issues and milestones; `docs/history/implementation-plan.md` records the initial plan.

**Names:** The project, npm package, and CLI binary are all named `chdf` (decision 0002). `chdf` is also the conventional variable name for a connection in application code and interactive consoles.

**Ideas adopted from Bend 2** are summarized in Appendix C.

**Server baseline:** ClickHouse 26.8 LTS (decision 0020) running the default (new) analyzer. The legacy analyzer (`enable_analyzer=0`), removed in 26.9+/26.11, is not supported (decision 0075). `chdf` targets ClickHouse 26.8 and newer and is not tested on older versions (the latest release at the time of writing is 26.11). Any feature added after the baseline uses a capability probe and fallback (§9.1).

**Conventions.** MUST, SHOULD, and MAY are normative. Three markers classify statements:
- **[LAW]** An invariant enforced by tests. Violating it is a bug regardless of other benefits.
- **[HYP]** A target metric or mechanism to be confirmed or revised by measurement at the named milestone.
- **[OPEN]** An unresolved design question tracked in §16.

---

## 1. Intent

`chdf` turns a ClickHouse database into a typed, self-describing analytical workspace for JavaScript and TypeScript. It introspects the existing server catalog to build a **data model** covering tables, columns, types, keys, comments, known column values, and semantic column roles. Editors, consoles, UI controls, and AI agents all work from the same metadata without duplicating schema definitions. Each analysis is a single fluent chain that compiles to one ClickHouse `SELECT` statement and returns exact columnar data along with metadata describing how far the result can be trusted.

**Five commitments.** Each commitment is enforced by specific sections and test suites in this specification.

| Commitment | What it means | Enforced by |
| :-- | :-- | :-- |
| **Ergonomic** | One chain per question. Names, labels, and parameter types come from the data model, enabling autocompletion instead of memorization. Errors identify the offending verb and suggest a fix. | I1, L1, L2; §4.4, §5, §13; TypeScript and Completion suites |
| **Performant** | One `SELECT` per chain, executed on the server. Only referenced columns are read, scans run under configured bounds, and the Arrow codec exposes results as zero-copy typed-array views. Extra requests occur only when explicitly requested. Budgets are measured, not assumed. | I4–I6, L13; §3.2, §9–§11; M0 measurements |
| **Auto-populated data model** | Types, value lists, dimensions, measures, and clocks are derived from the catalog using explicit rules. Information absent from the schema is annotated once. Every inferred or observed fact declares its trust level. | I1, L12, L14; §4, §8; Discovery suite |
| **Analytics** | Grouping, resampling, rolling and cumulative windows, as-of joins, and composable reductions, with end-to-end exact numerics and one unambiguous definition per operation. | I2, I3, L3–L7; §5–§7; Semantics and Differential suites |
| **Systemized insight** | Every analysis is a portable artifact rather than ephemeral session state: a plan with a deterministic hash that prints as readable source, checks offline in CI, provides a cost estimate, shares as a permalink, and seals into a parameterized endpoint. Every result reports its completeness, exactness, ordering, as-of timestamp, and a ledger of assumptions. | I2, I3, L6, L11, L15; §3.1, §8.3, §12.2, §13; law suite |

**Target users**
- Analysts exploring data in a browser console or Node REPL.
- Application developers embedding queries in single-page web apps.
- Publishers shipping public static pages backed by ClickHouse.
- Automated or AI agents composing verified analytical pipelines under explicit invariants and cost bounds.

**Design intents**

| | Intent | Meaning |
| :-- | :-- | :-- |
| I1 | Discoverable | The schema is the interface. Tables, columns, types, comments, keys, and known values autocomplete in editors and consoles and populate UI controls without triggering side effects (§4). |
| I2 | No silent wrong answers | Any behavior that could silently diverge from user expectations is either a compile error, an explicit option, or a flag on the result. |
| I3 | One plan, one meaning | A chain's result equals applying its verbs in sequence. Optimizations, codecs, caches, and server profiles never alter results. |
| I4 | Honest about the wire | Rely only on capabilities browsers actually provide, verified by runtime probing rather than assumptions. |
| I5 | Safe on shared clusters | Enforce bounded query cost by default, with least privilege and minimal data disclosure in public deployments. |
| I6 | Small trusted core | Keep the core kernel minimal; build everything else as optional modules on the public contract. |

These intents restate Quarry v0's design principles (dropped in v0.2 and restored in v0.3). The five commitments state the goals; the six intents define the engineering discipline that meets them.

**Schema first.** I1 comes first deliberately. A user new to a database should reach a correct first query quickly, because most early errors stem from data misunderstandings: a misspelled label, the wrong column, or a filter that misses the sorting key. §4 surfaces data-model facts directly where those mistakes happen, and L14 defines the trust level of each fact.

**Vocabulary.** Verb and reduction names follow dataframe conventions analysts already know, so chains read closely to the analytical question. Whenever a familiar idiom conflicts with exactness or ClickHouse semantics, `chdf` preserves exactness and documents the difference (§7).

**Non-goals for 1.0**
- Drop-in compatibility with another dataframe library. The vocabulary is borrowed, while the semantics belong to `chdf` (§7): there is no row index, no in-place mutation, and no implicit row order.
- Writes or DDL execution. `chdf seal` emits DDL files for administrators to apply; the runtime never executes DDL or writes.
- A general client-side SQL engine, or semantic parity with engines other than ClickHouse.
- Replacing SQL. Raw SQL escape hatches (§5.5) are a first-class feature.
- Domain-specific research libraries inside core.
- A compiler implementation in any language other than TypeScript.

---

## 2. Laws

Each law specifies its required evidence level (§14): *property* tests check generated inputs with shrinking, while *fixture* tests check pinned cases. No law may rely on human review alone.

| | Law | Evidence and test |
| :-- | :-- | :-- |
| L1 | **Explicit execution.** A `Frame` is not thenable. Only named terminals perform I/O. | *Fixture.* `await frame` resolves to the frame with zero requests. Tables containing a column named `then` work normally. |
| L2 | **Pure namespaces.** Catalog and column namespaces are frozen, null-prototype objects containing own data properties only. No verb, accessor, or pack name shares a namespace with column names. | *Fixture.* Side-effect-free evaluation of every completion path in Chrome, Firefox, and Node. Tables with columns named `constructor`, `__proto__`, `then`, `ts`, `c`, `filter`, `http.route`, and `2024` work and survive a JSON plan round trip. |
| L3 | **Verb order is meaning.** A chain's result equals applying its verbs in order to the logical table. Compiler rewrites preserve results. | *Property.* Optimized SQL compared against unoptimized SQL on generated plans and every fixture. |
| L4 | **Codec transparency.** The same plan yields equal `Table` values under every codec. Two tables are equal when they have the same column names, order, and type strings, the same row count, and equal values at every cell via `get` (floats compared exactly, with NaN equal to NaN). Internal storage layout and `transport` may differ. | *Property.* Generated results and every fixture compared across codecs. |
| L5 | **Lossless numerics.** No non-float value ever passes through an IEEE 754 double. | *Fixture.* Boundary values for every type in §6.3 checked across every codec. |
| L6 | **Completeness is reported.** Every `Table` carries `meta.complete`, which is `true` only when the server could not have truncated the result silently. | *Fixture.* Settings profile matrix with each overflow mode set to `break`. |
| L7 | **Order-dependent operations require a total order** (§8.4), or compilation fails. | *Fixture.* Compile-error test cases. |
| L8 | **Parameters, never splices.** Values reach the server as bound parameters. Identifiers come from the catalog or match the identifier grammar and are quoted. Raw SQL exists only inside explicitly marked nodes. | *Property.* Injection fuzzing over values, identifiers, and parameter type strings; round-trip testing of the parameter encoder. |
| L9 | **Setting independence.** Query semantics do not depend on session settings the client cannot control. | *Fixture.* Every fixture re-run across all settings profiles in §14. |
| L10 | **Pure builders, offline compilation.** Every public function that does not return a Promise is pure: no network, clock, randomness, or storage access (§3.4). `tableRef` plus `.sql()` and `.toIR()` require nothing else. | *Fixture.* Test suite runs with `fetch`, `Date.now`, `Math.random`, timers, and storage removed. |
| L11 | **Explicit authority.** Any plan loaded from outside the running program is untrusted data: it is validated against the closed node set, never auto-executed, and stripped of raw-SQL nodes in safe mode. | *Fixture.* Malicious permalink tests: forged types, forged hashes, unknown function names, and raw SQL. |
| L12 | **Roles are closed under the algebra.** Every verb defines the roles of its output. Any input role a verb cannot preserve is dropped and reported. | *Property.* Every verb tested over generated role sets. |
| L13 | **Bounded compilation.** Compilation runs a fixed sequence of passes with no fixpoint loop. Every iterating plan construct has an explicit bound, and `loadPlan` rejects plans exceeding node or depth limits. | *Property.* Compile time scales linearly in nodes times live frame width on generated plans (decision 0102). *Fixture.* Oversized plans are rejected. |
| L14 | **Known values are checked; observed values are labeled.** A literal or bound value outside a closed domain fails compilation. Every value list and summary records its standing, completeness, read timestamp, and identity. Observed values never reject a query or enter a plan, result schema, or manifest. | *Property.* Generated domains and literals: closed domains reject, while declared and observed lists advise. *Fixture.* Stale snapshots, row-bounded lists, and distinct identities under row policies. |
| L15 | **Compilation is a pure function.** The output of `sql()` depends solely on the plan, the catalog facts the plan references, the bindings, the capability set, the codec, `now`, and the compiler version—never on construction order, object identity, locale, time zone, or wall clock. Equal inputs produce byte-identical `sql`, `wireSql`, `params`, and `settings`. | *Property.* Equivalent plans built via different construction paths and compiled in separate processes. *Fixture.* Golden SQL files. |
| L16 | **Wire and IR versions frozen at 1.0.** Serialized `CatalogSnapshot` (`snapshotVersion: "1.0"`), `Plan` (`irVersion: "1.0.0"`), `SealManifest` (`sealVersion: "1.0"`), and `EndpointSpec` (`schemaVersion: "1.0"`) formats are frozen with backward-compatible migration from `0.5` (§12.4). | *Fixture.* Version freeze and `0.5`-to-`1.0` migration tests across snapshots, plans, manifests, and endpoint specs. |
| L17 | **SemVer and deprecation policy published.** [`docs/semver.md`](../docs/semver.md) is published and linked from `README.md`, `CHANGELOG.md`, and §12.4, classifying all 17 `package.json` exports as stable or experimental alongside non-semver-breaking compiler outputs, support windows, and deprecation rules. | *Fixture.* Policy coverage check matching all `package.json` exports, exclusions, support windows, and documentation links. |
| L18 | **Security and support policy active.** `SECURITY.md` defines active supported versions, private vulnerability reporting, response SLAs, and documented `L8`/`L11` deployment security boundaries. | *Fixture.* Policy completeness check on `SECURITY.md` and security test suite coverage. |
| L19 | **Documentation site and per-error-code URLs live.** The VitePress documentation site builds cleanly with generated API reference and stable per-error-code URLs covering every code in `spec/data/errors.json`. | *Fixture.* Clean VitePress build and generated URL check across every `ErrorCode` and `AdvisoryCode`. |
| L20 | **Release CI E2E, packaging, and conformance gates active.** CI workflows enforce offline Playground E2E, VS Code `.vsix` packaging, cross-OS packed-tarball smoke checks across all 17 subpath exports and CLI, and release-tag conformance verification. | *Fixture.* Workflow and packaging smoke verification across `.github/workflows/ci.yml` and `.github/workflows/release.yml`. |

---

## 3. Architecture

### 3.1 Three artifacts

| Artifact | Description | Portable to |
| :-- | :-- | :-- |
| `Plan` | Versioned JSON over a closed set of AST nodes. Used for editing, permalinks, and sealing. | `chdf` implementations |
| `CompiledQuery` | `{ sql, wireSql, codec, params, unbound, relative, settings, schema?, opaque, map, checks, ledger, asOf?, planHash, irVersion, compilerVersion }`. Each entry in `params` is `{ name, type, value }` with `value` in canonical text; wire escaping occurs in the transport. Unresolved relative times record the target type to bind them as. | Any ClickHouse client, including chDB in Python |
| `Table` | Immutable columnar result plus `meta` (§13). | Application / UI code |

`CompiledQuery` is the interchange format for *executing* a query outside `chdf`. `Plan` is not intended as a cross-language compilation interchange format, because maintaining a second compiler in another language would introduce drift.

**Canonical `Plan` format.** Plans serialize as UTF-8 JSON with a semantic `irVersion` (`N.N.N`). Unknown node kinds, malformed versions, or newer major `irVersion` values are rejected with `E-IR` (minor/patch differences within the same major load and preserve their version under `planHash`). `loadPlan` enforces structural bounds by default—`maxNodes` 10,000 (counting every plan node, expression node, law, role declaration, and name entry in a list such as `drop`, `rename`, join keys, or law columns) and `maxDepth` 256 (longest counted path from root)—with no separate byte cap (single-pass linear walk, L13); compilation also rejects built expression trees nested beyond 512 levels with `E-IR` rather than overflowing the call stack (decision 0116). Eight canonicalization rules apply:

1. **Structure only.** Output schemas, expression types, derived roles, and hashes are recomputed from the plan and catalog. They are never stored in a plan and never trusted from an incoming plan (L11). Author *declarations* are structural and are stored as nodes (see below).
2. **Order lives in arrays.** Projections, group keys, measures, and sort keys are stored as arrays of `[name, expr]` pairs. JSON objects hold unordered maps only, with keys sorted in UTF-16 code-unit order (decision 0116). This avoids JavaScript's integer-key enumeration quirk, which would otherwise reorder a column named `2024`.
3. **Exact values are tagged strings.** 64-bit integers, decimals, timestamps, NaN, and infinities serialize as tagged strings, because `JSON.stringify` throws on `bigint` and converts NaN to `null`.
4. **One canonical spelling per value.** Durations normalize to a single representation so `"5m"`, `[5, "minute"]`, and `"300s"` hash identically. Enums normalize to ClickHouse's canonical printed form: `Enum8` or `Enum16` with labels sorted by numeric code, each code unique and within width. `t.Enum(...)`, `t.Enum8(...)`, and `t.Enum16(...)` accept either variadic labels (numbered `1..n`) or a `{ [label]: code }` record sorted by ascending integer code; the alias `Enum(…)` is never stored in a plan (decisions 0033, 0108).
5. **No generated identifiers.** Node identity is strictly structural, so building the same chain twice yields the same hash. Lambda parameters are named by de Bruijn depth: `v` followed by the number of enclosing lambda variables already in scope (an outermost lambda uses `v0`, a nested lambda uses `v1`, and sibling lambdas start from the same index). Because these names follow directly from AST structure, `loadPlan` requires exact matching names and rejects out-of-scope variables.
6. **No lowering decisions.** SQL clause placement, join sentinel injection, codec wrappers, and `FINAL` resolution belong strictly to the compiler.
7. **Core nodes only.** Sugar verbs (`last`, `valueCounts`, `distinctValues`, `nanToNull`, `agg`, `leftJoin`, `semiJoin`, `antiJoin`), ergonomic shorthand (record-shorthand `filter`, direct-record `select`/`assign`/`agg`/`groupBy`, mapped-key `on`, `asc`/`desc` sort helpers, and `sortBy` callbacks), and packs (§5.6) expand immediately when called, before a plan is constructed. Core includes a `lambda` expression node so iterative solvers can expand to `arrayFold` and `arr.map`/`arr.filter` can accept functions.
8. **Every string reaching SQL text is classified.** Strings are either identifiers (quoted), function names (validated against the server's function list or a safe-mode allow-list), type strings (validated against the type grammar), or raw `sql` fragments (which only trusted plans may contain and which are emitted verbatim, §5.5). All other strings travel as bound parameters (L8). Built-ins are named using `chdf`'s closed vocabulary (§5.1) and never appear directly in SQL; the SQL printer maps each built-in and kernel to the appropriate server function.

**What a plan contains vs. what lives outside it.** A plan contains everything that can change a query's result, verification verdict, or compile error—and nothing else.
- *Inside the plan:* verbs, expressions, and the three compiler-acted declarations: stated types (`.as(type)` as an `as` node), stated roles (`withRoles` as an `annotate` node), and stated laws (`expect` as an `expect` node). Because each declaration applies at a specific point in the chain, it is represented as a plan node rather than a top-level field. Every downstream consumer must satisfy the laws embedded in the plan before compiling (§8.3).
- *Outside the plan:* parameter bindings (`bind`) and execution options (`cached` TTL, budgets, codec). These accompany a frame, sealed entry, or cache key (§11.2). Note that `quantize` *is* stored in the plan because it changes which rows a relative time filter selects.
- *Erased at runtime:* static-only TypeScript annotations (`typed<S>()`, `untyped()`, and type arguments to `connect`, `catalog`, `view`, and `query`). They cannot alter query behavior and therefore do not appear in the ledger (§5.6, §17).
- *Never stored:* derived metadata (rule 1).

Consequently, any given plan compiles identically wherever it is loaded (I3).

**`planHash`** is a Merkle hash computed lazily per node from its canonical fields and child hashes, then cached on the node in memory for its lifetime (decision 0009). This yields three properties:
- Appending a verb hashes only one new node rather than re-serializing the entire chain.
- Identical subplans are detected by hash, so a repeated subplan is type-checked once and emitted once as a CTE. Note that this saves compilation work and SQL size, not server I/O: measurements on ClickHouse 26.8 and 26.11 (experiment E9, decision 0019) confirm that ClickHouse executes a subplan once per reference whether written as a `WITH` CTE or repeated inline, so self-joining a subplan scans its underlying tables twice. Only `MATERIALIZED` CTEs under an experimental, default-off server setting execute once, and `chdf` does not rely on that setting.
- Derived schemas, roles, and SQL fragments can be memoized per node.

`planHash` is always computed locally (never trusted from an incoming plan) and is not a standalone cache key (§11.2). Four details are fixed so that all implementations agree:
- **Synchronous.** `sql()` cannot be async (L10), ruling out Web Crypto's asynchronous digest API.
- **128-bit MurmurHash3.** For IR version 0.5, each node is hashed with MurmurHash3 x86 128-bit (seed 0), formatted as 32 lowercase hex digits representing its 16 output bytes in order. A node's input bytes are its canonical JSON with each child replaced by that child's hash; a plan's hash applies the same function to the canonical plan with `root` replaced by the root node's hash.
- **Computed lazily on demand, never during chain construction.** Benchmarks in Node and Chromium on 10-, 100-, and 1,000-node plans (experiment E7, decision 0009) measured 1.5 µs for 10 nodes and 0.12 ms for 1,000 nodes, with zero collisions across two million generated plans at 128 or 64 bits. However, serializing a single node to canonical bytes takes ~5 µs—more than the 2–4 µs cost of constructing the verb node itself. Therefore, chain construction performs zero hashing; the first `sql()` call hashes each node once, and subsequent verbs hash only the newly added node.
- **A fingerprint, not a proof of equality.** Whenever a hash collision could change query results (such as subplan deduplication or cache lookups), canonical forms are also compared directly (I2).

For sealing, `seal` addresses queries using SHA-256 over the exact query payload executed by the server (§12.2).

**Determinism (L15).** Compiled output is a pure function of the plan, the referenced catalog facts, bindings, capability set, codec, `now`, and compiler version. Equal inputs always produce byte-identical SQL. Because the catalog is an input—the same plan over a column with a different type compiles differently—cache keys include `catalogVersion` and sealed hashes cover the compiled SQL (§11.2, §12.2).

### 3.2 Packages

`chdf` ships as a single scoped npm package (`@chdf/chdf`, decision 0101) with five published subpath entry points (decisions 0003, 0097): `@chdf/chdf`, `@chdf/chdf/sealed`, `@chdf/chdf/arrow`, `@chdf/chdf/seal`, and `@chdf/chdf/guide`. Pure folded modules exported from `@chdf/chdf` (semantic model, local execution, canonical source, `ts`, and `exact`) remain tree-shakeable when unused, while `@chdf/chdf` automatically registers the `ArrowStream` + LZ4 codec via `@chdf/chdf/arrow`. Each browser-facing entry point is bundled and measured independently with its own size budget. `BUDGETS.md` at the repository root is the single source of truth for measured numbers enforced by CI gates (decision 0010). Exceeding a ceiling requires an explicit decision record.

| Tier | Entry point | Contents | Budget (gzip) |
| :-- | :-- | :-- | :-- |
| Core | `@chdf/chdf` | Full everyday toolkit: builders, `tableRef`, `expr` parser, types, `Plan`, compiler, static advisor (`advise()`), cost guards, catalog, probe, `fetch` transport, RowBinary fallback codec, automatic `ArrowStream` + LZ4 codec registration (`@chdf/chdf/arrow`), declarative semantic model (`createModel`, `summarize`, `rollup`, `validateRequest`, `safeValidateRequest`, `fromRequest`, `semanticOverlay`), local execution (`toLocal`), canonical source (`toSource`, `parseSource`), time-series helpers (`ts`), and exact integer statistics (`exact`). Zero runtime dependencies; pure folded modules remain tree-shakeable when unused (decisions 0097, 0112, 0192). | 512 KB ceiling (`core.gzip.max`, raised from 256 KB by owner ruling in decision 0145 to retain `toLocal`/`model`/`source` in core without breaking subpath splits; previously raised from 30 KB across decisions 0032, 0043, 0056, 0074, 0084, 0095, and 0105, and consolidated under decision 0097). Both full `core.gzip` and realistic tree-shaken `core.typical.gzip` are tracked with ±10% pins in `BUDGETS.md` by the `size` gate. |
| Core | `@chdf/chdf/sealed` | Compiler-free, Arrow-free browser runtime (`verifyManifest`, `bindSealedParams`, `createEndpointTransport`, `createSealedClient`). Not imported by `@chdf/chdf`, and imports zero compiler or Arrow/Flechette code (decisions 0083, 0097). | Measured standalone (decision 0083). Tracked in `BUDGETS.md` by the `size` gate. |
| Core | `@chdf/chdf/arrow` | Standalone `ArrowStream` codec and framing utilities: IPC framing verification (§9.4), Flechette decode and encode (`Table.toArrow`, `Frame.toArrow`), per-batch UTF-8 string decoding (§9.3), and built-in LZ4 Frame decompression. Auto-registered by `@chdf/chdf`; retained as a standalone entry point so `@chdf/chdf/sealed` apps can opt into `ArrowStream` without pulling the compiler (decisions 0011, 0029, 0078, 0097). | Measured standalone (initially 26.9 kB in decision 0078). Tracked in `BUDGETS.md` by the `size` gate. |
| Core | `@chdf/chdf/seal` and the `chdf` CLI | Build-time sealer (`seal`, `pruneHashes`, `synthesizeMv`; zero `node:*` in `@chdf/chdf/seal`) and CLI tool (`pull`, `info`, `describe`, `seal`, `check`, `doctor`, `guide`). Not imported by `@chdf/chdf` or `@chdf/chdf/sealed` (decisions 0083, 0112, 0143). | Build-time tooling (+0 B in core/sealed). |
| Core | `@chdf/chdf/guide` | `guide()`, `help()`, `functionDocs()`, `lookupDoc()`, `searchDocs()`, and the `spec/data/` files they render from (§14, decisions 0022, 0100). Imports nothing from `@chdf/chdf`, and `@chdf/chdf` imports nothing from it; core bundles only error fix strings (`fixes.json`, decision 0022). | 64 KB ceiling (`guide.gzip.max`, O-19, raised from 35 KB in decision 0162; previously set in decision 0112) and ±10% pin tracked in `BUDGETS.md` by the `size` gate. |
| Pack | `@chdf/chdf/packs/qf` | Quantitative finance pack: symbolic differentiation, Black-Scholes pricing and first- and second-order analytical Greeks, linear-AST Newton-Raphson root solver and implied volatility with structured diagnostics, term-structure and event-variance extraction, surface normalization and options P&L decomposition, causal volatility regime and range-vol diagnostics, volatility drag and Kelly sizing, fixed-income pricing/YTM/duration/convexity/curve/carry analytics, credit triangle/CDS basis/DTS/Z-spread/Merton structural credit models, and causal risk-parity/rolling-beta/portfolio ratio transforms. Expands eagerly to core nodes with 0 B overhead in `@chdf/chdf` and `@chdf/chdf/sealed` (decisions 0113, 0115, 0124). | Optional subpath pack (0 B core overhead). |
| Pack | `@chdf/chdf/packs/otel` | OpenTelemetry pack over standard ClickHouse trace and log schemas: role presets, duration normalization, span filters (root, error, slow top-K), time-bucketed RED metrics, Apdex and SLO error-budget burn summaries, trace rollups, service dependency graphs, log severity summaries, and trace-log correlation. Expands strictly to pure core nodes with zero escape hatches and 0 B overhead in `@chdf/chdf` and `@chdf/chdf/sealed` (decision 0114). | Optional subpath pack (0 B core overhead). |
| Pack | `@chdf/chdf/packs/macro` | Macro-fundamentals, regimes, and debt-cycle pack: bitemporal point-in-time vintage alignment, vintage and balance-sheet role presets, causal macro surprises and 4-quadrant growth × inflation regimes with regime return attribution, sovereign/corporate debt dynamics, amortizing BIS DSR, maturity walls, and credit fundamentals, plus Fisher/breakeven/forward inflation, CME FedWatch implied moves, real FX/PPP, and FX carry. Expands strictly to pure core nodes with zero escape hatches and 0 B overhead in `@chdf/chdf` and `@chdf/chdf/sealed` (decision 0125). | Optional subpath pack (0 B core overhead). |
| Pack | `@chdf/chdf/packs/futures` | Multi-expiry futures curves, commodity spreads, CME rates/Treasury basis, and positioning pack: roll and convenience yield, calendar spreads and curve butterflies, causal continuous futures return stitching, return decomposition, and explicitly non-causal backward Panama display adjustment; CME crack, soybean crush, oilshare, cattle crush, spark, and dark spreads; SOFR futures, Treasury delivery basis, and deterministic Cheapest-to-Deliver (CTD) selection; physical basis, causal seasonal z-scores, and CFTC COT positioning index. Expands strictly to pure core nodes with zero escape hatches and 0 B overhead in `@chdf/chdf` and `@chdf/chdf/sealed` (decision 0126). | Optional subpath pack (0 B core overhead). |
| Deferred | `geo`, `graph`, `sim`, DuckDB-WASM, rollup routing | Out of scope for 1.0. (The three-pack financial analytics suite specified in [`spec/financial-packs.md`](financial-packs.md), decision 0123, ships across `@chdf/chdf/packs/qf` [decision 0124], `@chdf/chdf/packs/macro` [decision 0125], and `@chdf/chdf/packs/futures` [decision 0126]. The interactive zero-`eval` Safe-Mode console and `#plan=` permalink explorer ship in `demo/`, decision 0112.) | |

**The `chdf` CLI**

| Command | Action |
| :-- | :-- |
| `chdf pull` | Writes a catalog snapshot and generated `.d.ts` types (§4.6). `--profile` adds observed values for dimension columns (§4.5). |
| `chdf info [table]` | Prints `info()` output: all tables in a database, or one table's columns with types, roles, domains, and comments (§4.4). Metadata-only. |
| `chdf describe <table>` | Prints `describe()` statistics for a table using one bounded scan (§4.5). |
| `chdf check` | Compiles every exported frame offline. Fails on errors and prints advisories plus the assumption ledger (§8.3). `--run` also executes runtime checks against a server. |
| `chdf seal` | Emits a sealed manifest and server artifacts (§12.2). |
| `chdf doctor` | Prints the capability probe table for a connection (§9.1). |
| `chdf guide` | Prints the full DSL reference for the installed version: verbs, option shapes, rules, and error codes with fixes. Verified complete in a single AI context read (`experiments/M4-guide-eval/`, O-19, decision 0112). `guide()` from `@chdf/chdf/guide` returns the same text programmatically. |

**npm packaging.** The package is published as `@chdf/chdf` with CLI binary `chdf` (decision 0101), so both `npx @chdf/chdf <command>` (without installing) and `npx chdf <command>` (inside a project) work directly.

### 3.3 Runtimes

| Runtime | Supported | Notes |
| :-- | :-- | :-- |
| A web page bundling `chdf`, and its DevTools console | Yes | Subject to CORS. Autocompletion relies on side-effect-free evaluation. |
| Node 22+, Deno, Bun (scripts and REPL) | Yes | No CORS or OPFS. Node 20 reached end of life in April 2026. |
| DevTools console of an arbitrary third-party page | No | The host page's Content Security Policy may block module imports. |

Static typing requires TypeScript 5.0 or newer (set by `const` type parameters). Plain JavaScript callers need no TypeScript compiler.

### 3.4 Effects

Every public API is pure except for the effects listed below (L10).

| Effect | Performed by | Controlled by |
| :-- | :-- | :-- |
| Network | `connect`, `open`, `observe`, `schema`, `estimate`, `explain`, `values`, `describe`, and terminals | Every call returns a Promise and routes through `Transport`, which `mock` replaces in tests |
| Clock | Resolving relative times at execution | `sql({ now })` accepts the reference timestamp explicitly (leaving relative times unresolved when omitted). Terminals read the clock once and report `meta.asOf` |
| Storage | Persistent cache | Disabled unless explicitly opted in (§11.2) |
| Output | `show`, `doctor`, `guide` | Each also returns the rendered output |
| Threads and timers | Decompression workers; progress polling | §9.6, §9.7 |

### 3.5 Trusted base

All safety and correctness guarantees rest on the following trusted components:
- **The compiler kernel.** Plan validation, the type table, the SQL printer (including identifier quoting and parameter encoding), and the transport projection. This kernel is kept small, and every compiled query passes through it.
- **Untrusted components outside the kernel.** Sugar verbs and packs expand to core nodes before a plan exists, and optimizer rewrites transform plans. The kernel validates every incoming plan and re-validates it after the rewrite pass (§10).
- **The ClickHouse server,** behaving as verified by the conformance suite on supported versions (§14).
- **The Arrow decoder and JavaScript runtime.**
- **Explicit declarations.** Annotated roles and all other entries recorded in the ledger (§8.3).

Explicitly outside all guarantees: bit-identical floating-point results, ClickHouse server bugs, and behavior inside opaque nodes.

---

## 4. Catalog and discovery

The catalog is the entry point for users and the foundation of `chdf`'s ergonomics (I1). Before any query is written, it answers three questions: what tables and columns exist, what each column means, and what values each column can hold. Those facts power editor autocompletion, type checking, and UI controls (§4.4). Combined with the semantic roles in §8, they form the **data model**: populated automatically from ClickHouse via the inference rules in §8.5, extended via annotations where the database schema is silent, and inspected via `info()`.

### 4.1 Scope and introspection

**Scope.** `connect({ databases })` configures the eager scope: all tables in those databases load their column schemas at connection time. When omitted, the eager scope includes every non-system database visible to the current user, up to a configurable size budget **[HYP M0]**.

Tables outside the eager scope are exposed as name-only handles. Calling `await table.open()` loads the table's columns and returns a full frame. Before `open()` completes, the handle's `c` namespace is empty and calling any verb throws `E-UNOPENED`. Tables loaded from a `chdf pull` snapshot are always open. Rejected `open()` promises are cleared from the memoization cache so transient network errors do not permanently poison the handle.

**Introspection.** Loading the eager scope executes two metadata queries (`system.tables` including `create_table_query`, and `system.columns`), plus two server-wide metadata queries (`system.functions` and `system.aggregate_function_combinators`) used to validate `fn.*` and `aggFn.*` (§5.5). All introspection reads metadata only and never scans table data.

| Metadata | Source | Used for |
| :-- | :-- | :-- |
| Tables: engine, sorting, primary, partition, and sampling keys, comment, row and byte totals | `system.tables` | `info()`, static advisor, cost hints |
| Columns: type, comment, default kind, key flags, compressed size, statistics types | `system.columns` | Types, editor hover text, domains, cost hints |
| Constraints: `CHECK` and `ASSUME` expressions | Table DDL in `system.tables` (`create_table_query`), on all servers and identities; `system.constraints` is not queried (decision 0030, closing O-21). Experiment E6 (decision 0017) confirmed that on both 26.8 and 26.11, querying `system.constraints` requires a separate `SELECT ON system.constraints` grant, whereas `create_table_query` requires no extra grant and returns identical constraints (55 of 55). Constraints referencing columns unreadable to the current identity are omitted (§4.2). | Declared domains (§4.2) |
| Dictionaries: keys, attributes, comment | Dictionary DDL in `system.tables` (`create_table_query`, engine `Dictionary`), on all servers and identities; `system.dictionaries` is not queried (decision 0033). Column definitions provide declared types, `PRIMARY KEY` identifies keys, and remaining columns are attributes—except the two bounds in a `RANGE(MIN … MAX …)` clause, which specify key validity rather than keys or attributes. Experiment E12 confirmed that `system.dictionaries` requires a separate grant refused to public identities on play.clickhouse.com and ClickHouse Cloud (error 497), whereas `create_table_query` is readable; furthermore, `system.dictionaries` and `system.columns` both widen a flat dictionary's `UInt8` key to `UInt64`. Dictionaries whose DDL is not visible to the identity are omitted. | Labels (§4.3) |
| Projections and skipping indices: `PROJECTION` (`name`, `orderBy`, `groupBy`) and `INDEX` (`name`, `expression`, `type`, `granularity`) | Table DDL in `system.tables` (`create_table_query`), on all servers and identities (revisiting decision 0028 point 11). Clauses referencing columns unreadable to the current identity are omitted (§4.2). | Static advisor (`A-KEY-FILTER`, `A-WIDE-STRING`), `.d.ts` JSDoc |
| Views and Refreshable Materialized Views (`isView`, `viewKind`, `viewMeta`, `rmvSourceView`) | View/MV/RMV DDL in `system.tables` (`create_table_query`), with zero extra system-table grants (decision 0160). Empty/withheld DDLs retain `isView` and `viewKind` from `engine` while omitting `viewMeta`. | `info()` lineage, `.d.ts` JSDoc |

Skipping indices (`SkipIndexInfo`) and projections (`ProjectionInfo`) are extracted from table DDL during `chdf pull` and stored on `TableInfo` (`projections`, `skipIndexes`) when present, so offline `advise()` respects them without extra system-table grants; offline checks inspect DDL metadata only while runtime selection depends on server version and settings (`explain({ indexes: true })`). For `View`, `ParameterizedView`, `MaterializedView`, `LiveView`, and `WindowView` entries, `chdf pull` and live introspection set `isView: true` and `viewKind` (`"view"`, `"materialized"`, `"refreshable"`, `"live"`, `"window"`) and parse `viewMeta` (`target`, `FROM`/`JOIN` `sources` excluding CTEs and `ARRAY JOIN` columns, incremental `POPULATE`, and `REFRESH EVERY|AFTER` cadence, `OFFSET`, `EMPTY`, `RANDOMIZE FOR`, `DEPENDS ON`, `APPEND`) purely from `create_table_query`; any RMV with `refresh` and `target` also attaches `rmvSourceView` onto the matching target storage table (`MergeTree`, etc.), with any `OFFSET` included in `RmvSourceInfo.cadence` (decision 0166). Tables with no columns listed in `system.columns` (such as columnless views) are excluded from `CatalogSnapshot.tables` because a frame cannot select from them, though columnless RMV definitions are still scanned before filtering so their target storage table keeps `rmvSourceView` (decision 0160); anonymous `.inner` / `.tmp.inner` storage tables created automatically by materialized views are also excluded (decision 0033).

**Namespaces (L2).** Tables live at `chdf.db.<database>.<table>`, or via `chdf.table("database.table")` / `chdf.table(database, table)` (preserving static table types when literal names match a typed catalog, decision 0191). Columns whose names are not valid JavaScript identifiers are accessed via bracket notation (`frame.c["http.route"]`) or `frame.col("http.route")`.

**Offline mode.** `catalog(snapshot)` constructs the exact same namespaces from a `chdf pull` snapshot with no network connection or I/O (L10). Like a plan, a snapshot is untrusted external data: unsupported snapshot versions fail immediately with `E-IR`, and snapshots exceeding the size limit (1,000,000 total entries or nesting depth > 256) fail with `E-CATALOG-SIZE`. Columns whose ClickHouse type string cannot be parsed by the type grammar load as `Opaque` using their raw type text while the rest of the snapshot succeeds (decision 0033). Offline `tableRef` accepts either `(database, table, columns?, options?)` or single-string `"database.table"` shorthand (`tableRef("analytics.events", columns?, { roles })`, decision 0191), applying inline `roles` via `withRoles()`. Frames created from an offline catalog or `tableRef` support compilation, checking, and sealing offline; calling a terminal throws `E-OFFLINE`. Use `chdf.attach(frame)` to bind an offline frame to a live connection, or `chdf.frame(plan)` for a validated plan (§12.3). This allows a single module of frame definitions to be checked in CI, sealed at build time, and executed in an application. A `Connection` is a `Catalog` with an attached transport.

### 4.2 Domains

A column's **domain** describes the values it is known to contain. A domain may include a value list, a range, or both, and each part carries a **standing** indicating how strongly it can be trusted.

| Standing | Source | Literal outside domain | In TypeScript |
| :-- | :-- | :-- | :-- |
| closed | Column type (`Enum8`/`Enum16` labels, `Bool`) | Compile error `E-VALUE`, suggesting nearest label (S25) | Closed string/boolean union |
| declared | Recognized `CHECK` constraint or user-annotated list (§4.3) | Advisory `A-VALUE-OUTSIDE` | Suggestion union (`TStr<Hint>`) |
| observed | Sampled from table data (§4.5) | Advisory `A-VALUE-OUTSIDE` (only if the observation was complete) | Suggestion union (`TStr<Hint>`) |
| open | No constraint beyond the base type | — | Base type |

**Only types close a domain.** ClickHouse checks `CHECK` constraints only on insert—not against existing rows—and never enforces `ASSUME` constraints at all (`chdf` displays `ASSUME` constraints for visibility but never relies on them). Observed lists capture a single point-in-time read. Consequently, none of these sources may reject a query.

**Closed-domain validation is enforced by `chdf`.** ClickHouse validates enum literals in comparisons only when `validate_enum_literals_in_operators` is enabled (off by default). `chdf` enforces closed domains at compile time and enables that setting whenever the server allows changing it.

**Constraints are matched by AST shape, not free-form parsing.** Eight `CHECK` constraint shapes produce a declared domain (decision 0179): `col IN (literals)`, a comparison between a column and a literal (`minExclusive`/`maxExclusive` preserved for strict `>`/`<` on continuous numeric/decimal types; `col != ''` narrows `Domain.length.min` to `1`), `col BETWEEN a AND b`, `match(col, 'pattern')` (recording `Domain.pattern` and inferring single-prefix identifier schemes, §8.5), `startsWith(col, 'prefix')` / `startsWithUTF8(col, 'prefix')` (recording an anchored regex in `Domain.pattern`), `length(col)` / `lengthUTF8(col)` / `char_length(col)` comparisons and `BETWEEN` (recording `Domain.length`), `notEmpty(col)` (recording `Domain.length.min >= 1`), and an `AND` combining those shapes. Declared or inferred identifier schemes carry nominal TypeScript brands on `TStr<Hint, Brand>` (bridged via `concordance: true` or cleared explicitly with `.unbrand()`, while `.cast(t.String)` preserves runtime scheme tracking for `A-SCHEME-MISMATCH`). All other constraint expressions are retained as text and shown by `info()`. Only `CHECK` constraints matching one of these shapes are marked `recognised`; `ASSUME` constraints are never recognized regardless of shape and declare no domain (decision 0033).

**Shape matching never compares raw expression text** (decision 0030, closing O-21). Constraints come from ClickHouse's stored table DDL (§4.1), which normalizes syntax across versions (`BETWEEN` is rewritten into two comparisons, reducing four source shapes to three stored shapes, and parenthesization varies—26.3 printed 2 of 55 test constraints differently from 26.8 and 26.11). Therefore, nothing in `chdf` depends on text equality between constraint expressions.

**Constraints referencing unreadable columns are dropped.** A constraint is exposed and used as a declared domain only when every column it mentions is visible in `system.columns` for the current identity. Experiment E6 (and decision 0030) observed that when an identity has column-level `SELECT` grants, ClickHouse 26.8 still returns the full `create_table_query` (including constraints on ungranted columns), whereas 26.11 returns an empty DDL string. To prevent leaking metadata on 26.8, both `chdf pull` and `connect()` filter out any constraint referencing an unreadable column. On 26.11, such an identity sees no constraints on that table because the server omits the DDL altogether.

**Types and observed values remain strictly separate.** Server types, plans, result schemas, and sealed manifests never embed observed values (L14). A string column's *static* TypeScript type may carry autocomplete suggestions (`TStr<"NYSE" | "ARCA">`), which suggest those labels while still accepting any string. `TEnum` is always closed.

**Semi-structured keys.** For `Map` and `JSON` columns, observations collect distinct keys or paths using the same mechanism and standing rules.

### 4.3 Dimensions

A **dimension** is a column commonly used for filtering and grouping. Because it is a role (§8), it propagates automatically through chains.

Inference order:
1. Columns typed as `Enum`, `Bool`, or `LowCardinality(...)`, indicating the table author expects repeated categorical values.
2. Columns where a loaded observation found at most 1,000 distinct values **[HYP M3]**.

Annotations supply metadata the ClickHouse schema cannot express:
- explicitly marking or unmarking a column as a dimension;
- declaring an expected list of values;
- mapping coded values to human-readable labels via a ClickHouse dictionary and attribute.

Because ClickHouse has no foreign keys, mapping a code column to a dictionary always requires an annotation. Dictionary lookups are represented by the typed core `dictGet` AST node (decision 0111, O-20): `dictGet(dictionary, attribute, key, options?)` is allowed in `loadPlan` safe mode (L11), carries zero `opaque` ledger entries, is transparent to causality and column pruning, and validates `dictionary`, `attribute`, key arity/types, and optional `default` offline against `CatalogSnapshot.dictionaries` without `.as(type)`.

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

When `frame.withRoles({ dimensions: [...] })` declares inline string `values` on a `TStr` column in TypeScript (via `as const` or a tuple literal), the returned `Frame` statically narrows that column's suggestion union (`TStr<"new" | "filled" | "cancelled">`), enabling editor autocompletion and `.is.<label>` immediately on offline frames. In `chdf pull` snapshots and generated `.d.ts` files, annotated dimension `values` lists also populate declared domains and suggestion unions on integer columns (bits <= 32, canonicalized to the column width and signedness, decision 0166). Because dimension annotations never change query results, they are not recorded in the assumption ledger (§8.3).

**Declarative semantic model.** A table in a `CatalogSnapshot` may also define optional `measures` (`NamedMeasure`, including pre-aggregation `"base"` reductions, cross-relation formulas over declared relations, post-aggregation `"derived"` measure-over-measure formulas with statically typed sibling accessors, and optional `role` annotations), derived `dimensions` (`NamedDimension`, stored as validated closed IR expression trees with raw SQL rejected per L8 and L11, authored via callbacks, column/relation paths, or `{ expr, description }` descriptors), declared `m:1`, `1:1`, or `asof` `relations` (`TableRelation`, decisions 0082, 0131), and schema-constrained `unique` key declarations (decisions 0137, 0192). `chdf` exports `createModel()` (inferring `Sem`, `measureTypes`, and `dimensionTypes` directly from inline overlays and supporting `createModel(model, overlay)` extension), `summarize()`, role-driven `rollup()`, `validateRequest()`, non-throwing multi-error `safeValidateRequest()`, `fromRequest()`, and `semanticOverlay()` (folded into core in decision 0097; extended in decision 0192). `SemanticModel` also provides `model.safeValidateRequest()` and pure `model.toJsonSchema(options?)`. Every declarative request expands into core plan nodes (§3.1 rule 7):
- `SemanticTable.select()` performs typed detail / drill-through projections over base columns, derived dimensions, and declared relation paths while rejecting non-unique equi-join targets with `E-LAW` (§8.4, decision 0192);
- `summarize()` (directly or as a statically typed pipeable pack function) resolves derived dimensions, cross-relation measures, derived measure dependency graphs (refusing cycles with `E-TYPE`), and declared relations (including dual-clock `recordedAt` cutoffs on as-of relations, decision 0176) while rejecting any equi-join target that lacks §8.4 uniqueness evidence (`E-LAW`), preserves static measure/dimension/relation return types in `SummarizedSchema`, propagates measure roles onto output frames, and supports post-aggregation `having`, `timeRange`, keyset `cursor` pagination, ratio-safe `totals` via `union()`, and time-bucketed period-over-period `compare`;
- `rollup()` (directly or as a statically typed pipeable pack function preserving `RollupSchema`) re-aggregates `additive`, `ratio` (via numerator/denominator sums or `wavg`, never averaging ratios), and `snapshot` measures according to their §8.1 roles (throwing `E-ROLE` on unroled columns or cross-entity snapshot sums);
- `validateRequest()`, `safeValidateRequest()`, and `fromRequest()` validate untrusted JSON `AnalyticalRequest` payloads (including governed detail / drill-through `select` projections, nested `and`/`or`/`not` filter trees, `{ col: value | values | null }` equality-map `where` shorthand normalized to canonical `WhereExpr[]`, `notIn`/`icontains`/`matches`/`like`/`ilike`, `having`, `timeRange`, dual-clock `recordedAt`, `cursor`, `totals`, and `compare`) against column dtypes, selected output columns, and an optional `RequestPolicy` enforcing allow-lists, split filter/group permissions, mandatory server-injected `requiredFilters` (RLS), `requireTimeRange`/`maxWindow`, and `maxGroupBy`/`maxHops`/`maxWhereClauses` caps (L8, L11; decisions 0137, 0176, 0192). `safeValidateRequest()` returns a frozen `{ ok: true, value }` or `{ ok: false, errors }` collecting all independent validation issues in one pass.

### 4.4 Where the catalog shows up

**In editors.** `chdf pull` generates `.d.ts` catalog types (single file via `--types` or per-database modules via `--types-dir`) so table and column names autocomplete. Closed domains become enforced TypeScript unions; declared and observed lists become suggestion unions. Column hover tooltips display the ClickHouse type, comment, roles, key flags, and domain.

**In interactive consoles.** Column namespaces are plain frozen objects (L2), so autocompletion works without TypeScript types. Typing `r.side.is.` lists labels from closed domains and loaded value lists. Three console limitations belong to the runtimes rather than `chdf` (E1, decision 0013): Firefox caps displayed completions at 1,500 names until a prefix is typed; no console autocompletes numeric property names like `2024` (use `frame.col`); and Node's REPL only completes after a dot, so dotted names like `http.route` must be entered explicitly.

**In application code.** Six APIs expose catalog and value information, ordered by cost:

| Call | Returns | Cost |
| :-- | :-- | :-- |
| `chdf.info()` | Every table (engine, keys, row/byte totals, comment, projections, skip indexes, concordance/identifier schemes, and view/RMV lineage/cadence when present) and every dictionary | None (metadata in memory) |
| `frame.info()` | Per-column entry (type, roles, identifier scheme, domain, comment, key flags, source catalog column), `concordance`, and `sources` (each scanned catalog relation's engine, projections, skip indexes, view kind/metadata, and `rmvSourceView` when known) | None (metadata in memory) |
| `frame.distinctValues(column, options)` | Frame with one row per distinct value (`value`), sorted by value, exposing no row counts | None (lazy verb) |
| `frame.valueCounts(column, options)` | Frame with one row per distinct value and its frequency (`value`, `count`), most frequent first | None (lazy verb) |
| `frame.values(column, options)` | UI-ready list of values with optional labels and counts (`counts: true` by default; `false` omits counts), plus completeness flag | One bounded query |
| `frame.describe(options)` | Per-column summary: NULL count, NaN count, distinct count, min, max, and top frequent values | One bounded query |

`info()` works on any frame. Columns passed through unchanged preserve their domain, comment, and origin (§8.1). Computed columns have only the domain of their output type. Right-side columns of a left join retain their catalog domain, comment, and origin because every non-NULL cell comes from that catalog column. A column preserves its catalog type string only while its type remains unchanged.

**Autofill is compiled as a plan.** `valueCounts` expands to `groupBy`, `count`, and `sortBy`; `distinctValues` expands to `groupBy` (or `DISTINCT`) and `sortBy` with no count column. When the column's dimension role declares `labels: { dictionary, attribute }`, `values()` hydrates `ValueItem.label` via the core `dictGet` node with `orNull: true` over the bounded result (omitting `label` when absent or `NULL`, decision 0111). The `search` option injects a filter beforehand comparing column text against the search text (lowercased on both sides unless `ignoreCase` is false) using `str.startsWith` or `str.contains` (§5.1). Enum columns match by label text, and NULL values are excluded by search. Because autofill queries are ordinary plans, they go through normal compilation, cost estimation, caching, sealing, and row policies. Calling `values()` on a filtered frame returns only values present in the filtered subset—ideal for dependent filter controls.

```ts
const day = trades.filter((r) => r.symbol.eq("SPY")).last("1d");
const venues = await day.values("venue", { limit: 50 }); // venues that traded SPY today
const publicSymbols = await trades.values("symbol", { search: "AA", counts: false }); // typeahead without volume disclosure
venues.complete; // true | false | "unknown" (L6)
```

**In form controls.** An untyped `param(name)` inherits the type and domain of the column it is compared against (S25), including inside `between` and `inRange`, avoiding duplicated schema definitions. Optional form fields use `param.optional(name)`: omitting the value removes the enclosing criterion rather than passing NULL (S26).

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

This metadata lets a UI render controls automatically without table-specific code: a closed domain renders a select dropdown, a dimension renders a typeahead backed by `values()` or `distinctValues()`, and a time column renders a range picker. `chdf/console` implements these controls; core reports the metadata and performs no rendering.

### 4.5 Cost, freshness and identity

Because discovery queries scan data on shared clusters, all discovery reads are bounded and explicitly labeled (I2, I5, L14):

- **Metadata before data.** Closed and declared domains come strictly from metadata. Base-table min/max/count queries avoid filters and groupings so ClickHouse can satisfy them from column statistics where available **[HYP M3]**.
- **Bounded reads.** `values`, `describe`, and `observe` scan at most `budget.discoveryRows` rows (10 million by default **[HYP M3]**) via a row-limited subquery. Measurements on ClickHouse 26.8 and 26.11 (experiment E5, decision 0016) confirmed that the subquery emits exactly the bound and stops reading shortly afterward (overshooting by ~250k rows at 4 threads and ~1M at 16 threads) without sending any session settings—so it works under `readonly = 1`, `readonly = 2`, and profiles locking `max_rows_to_read`. Note that the limit bounds rows *output* by the subquery, not rows scanned, so putting a filter or sort inside the limit could scan the whole table. Hitting the bound returns `complete: false` rather than throwing: an explicitly partial list is useful, whereas a silently truncated list is not.
- **Server caps can still reject bounded reads** (decision 0030). If the server profile's `max_rows_to_read` is below `budget.discoveryRows` plus the thread overshoot (including when equal to `budget.discoveryRows`, per E5), ClickHouse rejects the query with error 158. Because `chdf` never sends `max_rows_to_read` on discovery queries, this raises `E-SERVER` with the server's error message rather than returning a partial list.
- **On filtered frames, the row bound wraps the table before filters** (decision 0030). A discovery query on a filtered frame takes the first `budget.discoveryRows` rows from the base table and then applies the frame's filters to that sample. This guarantees bounded scan cost regardless of filter selectivity (putting a selective filter inside the limit caused ClickHouse to scan all 20M rows in E5, decision 0016). Whenever the bound is reached, `complete` is `false`, and the result reflects only the scanned sample—a selective filter may return empty even if matching rows exist past the bound.
- **Bounded reads are biased; `window` opts into recency** (decision 0111, O-22). By default, the scanned rows are whichever blocks the server reads first (keeping behavior uniform across static, historical, and non-time-leading tables). Passing the opt-in `window` option (`values("symbol", { window: "7d" })`, `describe({ window: "7d" })`) narrows the frame via `last(window)` on its `eventTime` role *before* applying the discovery row cap (failing with `E-TYPE` if the frame has no `eventTime` role or `window` is not a fixed duration), enabling MergeTree partition and sorting-key pruning while honestly marking `complete: false` (L6) and stamping `meta.asOf`. To obtain a complete value list for a filtered window, narrow the frame explicitly and opt into a full scan: `frame.last("7d").values("symbol", { scan: "full" })`, which runs under the standard query cost guard (§11.1).
- **Approximations are flagged.** `describe` uses approximate distinct counts by default and marks them as approximate; pass `exact: true` for exact counts (S11).
- **Provenance stamping.** Every observed result records its standing, completeness, read timestamp, and executing identity. Because row policies vary by user, observed lists are never shared across identities (§11.2).
- **Explicit observation by default.** `await chdf.observe([tables])` profiles dimension columns on the named tables (one bounded query per table) and returns a new connection containing the observations. `chdf pull --profile` performs the same profiling at build time and embeds the results in the snapshot, eliminating runtime discovery overhead on page load.
- **Opt-in automatic observation.** `connect({ observe: "auto" })` profiles tables in the eager scope during `connect()` and lazy tables during `open()`, keeping namespaces immutable once built (L2). It profiles at most `budget.discoveryTables` tables in catalog order (20 by default **[HYP M3]**), skips tables already profiled in a snapshot, and never fails `connect()` on individual table errors (failed tables remain unobserved, visible via `info()`). Auto-observation is intended for consoles and internal tools; public web pages should ship a profiled snapshot instead so visitors do not trigger discovery scans. It is a no-op under the `endpoint` transport.
- **Staleness.** Observations are excluded from `catalogVersion`, so new data values never invalidate plan hashes or cache keys. If a closed domain in a snapshot becomes stale, `E-VALUE` cites the snapshot's `pulledAt` date (without reading the wall clock, L10), and any query result whose returned Enum definition differs from the catalog sets `meta.schemaDrift` (§6.2).

### 4.6 Views, versions and `chdf pull`

**Parameterized views** do not expose column schemas in `system.columns`. Declare them explicitly with `chdf.view("name", { params })`; `chdf` derives their schema via `DESCRIBE` using sample parameter values or from a `seal` manifest.

**`catalogVersion`** (called `schemaHash` in v0.2) is a hash of all visible `(database, table, column, type)` tuples. Because Enum labels are part of the column type, adding a label changes `catalogVersion`. It is computed using the `planHash` algorithm (decision 0009) over the tuples in snapshot order (`chdf pull` sorts them deterministically so repeated pulls agree) and is included in every cache key. `catalog()` recomputes and verifies `catalogVersion`, rejecting tampered or mismatched snapshots (decision 0033).

**`chdf pull`** writes a JSON catalog snapshot and corresponding `.d.ts` type definitions (`TTuple`, `TJson`, `TInt` hints, etc.) for offline use with `catalog(snapshot)` (§4.1). Role annotations (§4.3) passed at pull time are embedded in the snapshot as annotated roles so generated `.d.ts` files include declared value hints (decision 0033). Passing `--table <pat1,pat2>` and `--exclude <pat1,pat2>` filters pulled tables by comma-separated bare names, `db.table` pairs, or `*` glob wildcards using parameterized metadata queries (L8), inferring databases from qualified `--table` patterns when `--db` is omitted while retaining RMV target cross-linking for included tables (decision 0166). Passing `--overlay <path>` (accepting a `core-chdf-overlay/v1` envelope or plain `{ annotations, semantics }` JSON) applies role annotations and semantic table definitions (`measures`, `dimensions`, `relations`) at pull time so both snapshots and `.d.ts` definitions carry model metadata (decisions 0082, 0098). Passing `--profile` includes observed values (collected with bounded concurrency while preserving catalog table order). Public-page snapshots omit observations and comments unless explicitly allow-listed (§12.2).

Two compile-time type-checking costs are tracked:
- **Wide-catalog type-check cost:** A benchmark program containing a 1,600-column table, a 300-table catalog, and five 200-value suggestion unions type-checks in under 1 second on TypeScript 7.0 and ~2 seconds on TypeScript 5.0. The `type cost` gate pins the compiler's instantiation count in `BUDGETS.md` (decision 0010).
- **Suggestion union size limit:** Capped at 200 values per column **[HYP M1]** (primarily for editor ergonomics; 3,200 values adds only 16% more type instantiations than 200).

---

## 5. Language

### 5.1 Frames and column references

A `Frame` consists of an immutable plan node and its schema. If attached to a live connection, that association is stored in a module-private `WeakMap`.

**Zero-allocation namespace reuse.** Schema-preserving verbs (`filter`, `sortBy`, `limit`, `last`, `distinct`, `cached`, `bind`, `expect`) reuse their input frame's frozen `c` object directly rather than allocating new column expressions. Verbs that add, drop, rename, retype, or narrow hint unions allocate one new frozen namespace (L2) and construct expressions only for modified columns, sharing all unchanged column expressions with the input frame. This is sound because column expressions carry no lineage (see below). Benchmarks across Node, Chromium, and Firefox at 50, 400, and 1,600 columns (E1, decision 0013) measured ≤1 µs for schema-preserving verbs at any width, and linear cost for schema-changing verbs (25–48 µs at 400 columns; 155–226 µs at 1,600 columns—about 5% of total compile time). In Node, `assign` on a 400-column frame allocates 54 objects (64 kB), only one of which is an expression. Getters and `Proxy` were rejected after benchmarking: getters were 2.6–6.6× slower to construct, and no console autocompletes a `Proxy`.

**Column references resolve by name in the frame where they are used.** `trades.c.price` represents "the column named `price`" plus a static type hint. Reusing that reference in a downstream frame works as long as that frame has a compatible `price` column; otherwise compilation fails with `E-NAME` and closest-match suggestions. Column references carry no lineage—roles, domains, and origins are computed verb by verb from the plan (§8.1).

Callback parameters (`(r) => ...`) pass the frame's current `c` namespace, guaranteeing schema alignment; callbacks are recommended after any schema-changing verb. In joins, callbacks receive `(l, r)` where references from `l` and `r` record their input side. `frame.c` itself stays frozen plain data with no proxy or getter (L2); if a callback throws a JavaScript type error (such as `r.prise.gt(1)` in plain JavaScript), the verb diagnoses whether a missing column was read on a row namespace and rethrows `E-NAME` listing the frame's columns and nearest suggestion (decision 0110).

Typed accessors live on *expressions*, never on namespaces: `.is`, `.values`, `.str`, `.bytes`, `.dt`, `.arr`.

**Built-ins.** Built-in operations consist of a closed set of 101 names (`Builtin` in `spec/contracts.ts`): `.str.*`, `.bytes.*`, `.dt.*`, `.arr.*`, `.map.*`, `.jsonPath()`/`.jsonHas()`/`.jsonKeys()`, `.tupleAt()`/`.tupleField()`, map `.keys()`, string `.unbrand()`, date/time `.plus()`/`.minus()`/`.lastDayOfMonth()`/`.endOfMonth()`/`.isEndOfMonth()`/`.addMonths()`/`.addDays()`/`.addYears()`/`.addWeeks()`/`.startOfWeek()`/`.endOfWeek()`/`.startOfMonth()`/`.startOfQuarter()`/`.startOfYear()`/`.endOfQuarter()`/`.endOfYear()`, general `coalesce()`/`greatest()`/`least()`/`nullIf()`/`clamp()`/`tryCast()`, and numeric `.round()`, `.floor()`, `.ceil()`, `.sign()`, `.ln()`, `.log2()`, `.log10()`, `.exp()`, `.sqrt()`, `.erf()`, `.erfc()`. Each compiles to a `builtin` plan node identified by its `chdf` name—never by a ClickHouse SQL function name (§3.1 rule 6).
- **Plan representation:** `args` holds the receiver followed by value/expression arguments in call order. Plain JavaScript arguments become typed literals (`Int64` for starts, lengths, offsets, and indices; `String` for needles, prefixes, suffixes, replacements, padding strings, patterns, formats, and `str.concat`/`str.concatWs` string parts; element type for `arr.contains` per S23; widened common numeric/scalar type for `coalesce`/`greatest`/`least`). `str.contains`, `str.icontains`, `str.startsWith`, `str.endsWith`, `str.like`, `str.ilike`, `str.match`, and `str.replaceRegex` accept string literals, `String` parameters (`param()` / `param.optional()`, decision 0110), or `Expr<TStr, boolean>` expressions (decision 0184); `str.split`, `str.extract`, `str.extractAll`, and `dt.format` accept literals or `String` parameters (constant patterns/separators per ClickHouse). `addMonths`, `addDays`, `addYears`, and `addWeeks` accept integer literals, integer/untyped parameters (inferred as `Int64`), or ≤64-bit integer row expressions, and `distinctValues`/`valueCounts` `search` options lower into `str.contains` or `str.startsWith` with a `String` parameter (optionally wrapped in `str.lower()`, §4.4). Non-expression configuration (step and `tz` for `dt.floor`, step for `dt.floorDate`, `tz` for date parts/`dt.format`/`dt.parse`/timestamp calendar helpers, `format` for `dt.parse`, duration for `plus`/`minus`, `unit` for `dt.diff`/`dt.toUnixTimestamp`, `decimals` for `round`, `path` and `type` for `jsonPath`, `type` for `tryCast`, and 1-based `index`/`field` for `tupleAt`/`tupleField`) is stored in `options`.
- **Validation:** `loadPlan` enforces the fixed argument shapes emitted by builders; receiver- and value-dependent checks (such as `arr.contains` element type, `start >= 1`, `length >= 0`, `padLeft`/`padRight` non-negative length, `decimals` in `[-30, 30]`, L8 path grammar on `jsonPath`, scalar `type` on `tryCast`, and 1-based bounds on `tupleAt`) run at plan compile. Unexpected arguments or options fail with `E-TYPE` rather than being silently ignored. `functions.json` enumerates every built-in signature by receiver type (§14).

Semantics of each built-in group:
- **Strings and bytes:** `unbrand()` explicitly erases any declared identifier scheme brand (type-checking as plain `TStr` while lowering as a zero-overhead identity in SQL and `toLocal()`, §8.1). `str.len` counts UTF-8 characters and `bytes.len` counts bytes. `str.lower` and `str.upper` perform Unicode case folding beyond ASCII (e.g., final sigma `ς`, and `İ` mapping to two characters in lowercase). `str.concat(first, ...rest)` and top-level `concat(...parts)` (which auto-coerces scalar literals/expressions via `.cast(t.String)`, decision 0184) join strings via ClickHouse `concat(...)`, returning `NULL` if any operand is `NULL` (decision 0107). Top-level `concatWs(sep, ...parts)` (`"str.concatWs"`, decision 0184) joins non-`NULL` auto-coerced scalar parts using a constant separator (`string` or `String` parameter) via `arrayStringConcat`, skipping `NULL` parts while keeping empty strings (`""` when all parts are `NULL`). `str.replace(find, replacement)` replaces all occurrences (`replaceAll`, returning input unchanged on empty `find`); `str.replaceOne(find, replacement)` replaces the first occurrence; `str.trim()`, `str.trimLeft()`, `str.trimRight()` trim ASCII whitespace; `str.split(sep)` splits via `splitByString`; `str.match(pattern)` tests RE2 regex match; `str.extract(pattern)` extracts capture group 1 (or whole match when ungrouped, empty string on miss); `str.extractAll(pattern)` extracts all matches as `Array(String)`; `str.replaceRegex(pattern, replacement)` replaces every RE2 regex match via `replaceRegexpAll` (supporting `\0`–`\9` backreferences and `\\`, returning input unchanged on empty `pattern`); `str.padLeft(length, pad?)` and `str.padRight(length, pad?)` pad by UTF-8 code points (`leftPadUTF8`/`rightPadUTF8`, default `" "`); `str.position(needle)` returns 1-based UTF-8 match index or `0` (`positionUTF8`). `FixedString` values are processed as-is, including trailing padding.
- **Slicing:** `str.slice(start, length?)` slices by character; `bytes.slice` slices by byte (which may split multi-byte UTF-8 sequences). Indices are 1-based (matching `arr.at`): `start` must be ≥ 1 and `length` ≥ 0, otherwise `E-TYPE` at plan compile.
- **Substring matching:** `str.contains`, `str.icontains` (case-insensitive UTF-8 substring via `positionCaseInsensitiveUTF8`, decision 0184), `str.startsWith`, and `str.endsWith` match literal substrings (not patterns). `str.like` and `str.ilike` map to SQL `LIKE`/`ILIKE` (`%` and `_`). All accept a string literal, a `String` parameter (`param()` / `param.optional()`, S25, S26, decision 0110), or a string expression `Expr<TStr, boolean>` (decision 0184).
- **Date/time extraction, flooring, formatting, parsing, epoch conversion, and differences on timestamps:** `dt.year`, `dt.month`, `dt.day`, `dt.hour`, `dt.dayOfWeek` (`1` = Monday to `7` = Sunday), `dt.week` (ISO week `1–53`), and `dt.quarter` (`1–4`) require either an explicit `tz` option or a zoned timestamp column (otherwise `E-TYPE`). `dt.minute` and `dt.second` use the column's zone or default to UTC. `dt.floor` returns the bucket start timestamp; steps of one day or coarser require an explicit or column time zone (S15). `dt.format(fmt, { tz? })` formats dates or timestamps (`formatDateTime` in C format codes). `dt.parse(opts?)` parses date/time strings safely into `Nullable(DateTime64(3, tz))` via `parseDateTime64BestEffortOrNull` (or `parseDateTime64OrNull` when `{ format }` is given). `dt.toUnixTimestamp(unit?)` (decision 0184) converts `DateTime`/`DateTime64` to signed `Int64` Unix epoch ticks in `"s"` (default), `"ms"`, `"us"`, or `"ns"` across the full `1900–2299` range (preserving negative pre-1970 timestamps). `dt.diff(other, unit, { tz? })` returns the signed elapsed difference `this - other` as `Float64`: fixed `TimeDiffUnit`s (`"ns"` to `"w"`, decision 0107) compute exact `Int128` tick subtraction (`reinterpretAsInt64` for `DateTime64`, `Int64` seconds for `DateTime`) so all 1900–2299 values across precisions 0–9 stay overflow-free and timezone-independent (rejecting `{ tz }`); calendar units (`"mo"`, `"q"`, `"y"`) lower to `toFloat64(dateDiff('month'|'quarter'|'year', other, this, tz))` in `opts.tz` or matching non-empty column zones (different or missing zones without `opts.tz` fail with `E-TYPE` per S15).
- **Date/time operations on `Date`/`Date32`:** `dt.year`, `dt.month`, `dt.day`, `dt.dayOfWeek`, `dt.week`, and `dt.quarter` read the calendar date and reject `tz` (`E-TYPE`). `dt.floorDate(step)` truncates `Date`/`Date32` to calendar `1d`, `1w`, `1mo`, `1q`, or `1y` buckets (anchored at `1970-01-01`) while preserving `Date`/`Date32` type (`E-TYPE` on timestamp inputs or `tz`). `dt.hour`, `dt.minute`, and `dt.second` are `E-TYPE` because dates have no time of day. `dt.diff(other, unit)` accepts `"d"`, `"w"`, `"mo"`, `"q"`, or `"y"` (rejecting `tz`) and returns `Float64` calendar difference. A `Date` represents 00:00 in `tz` (UTC by default, decision 0069). `last` on a `Date` accepts `tz` (§11.3). `dt.floor` and `resample` on a `Date` follow the same rule (decision 0085): calendar and whole-day steps floor calendar dates from `1970-01-01` to the start instant of that date in `tz` (UTC by default), returning `DateTime64(0, tz)` (or the step's precision for sub-second steps).
- **Numeric, finiteness, safe division, safe casting, and general operators:** `floor`, `ceil`, `sign`, `log2`, `log10` preserve integer/decimal/float types for `floor`/`ceil`, return `Int8` (or `Decimal`-compatible `Int8`) for `sign`, and return `Float64` for `log2`/`log10`. `NumericOps` (`Expr` and `Agg` grains, decision 0184) also provides `rsub(lhs)` (`lhs - x`), `rdiv(lhs)` (`lhs / x`), `divOrNull(den)` (returning `NULL` on zero divisor, `NULL` operand, or non-finite float quotient), and `divOrZero(den)` (returning non-nullable `0` whenever `divOrNull(den)` would return `NULL`). `FloatOps` (`Expr` and `Agg` grains, decision 0184) provides `isFinite()`, `isInfinite()`, and `finiteOrNull()` (mapping `±Inf` and `NaN` to SQL `NULL`). `CoreOps` provides `tryCast(type)` (safe scalar conversion returning `Nullable(T)` on malformed/out-of-range inputs per S8; rejects non-scalar targets), `notIn(values)` (`isIn(values).not()`), `eqNullSafe(other)` (non-nullable null-safe equality where `NULL <=> NULL` is `true` and non-nulls follow S27), enum-key-constrained `mapValues(record, fallback?)`, and `fillNull(fallback)` accepting untyped `Placeholder` and lossless numeric width widening (decision 0184). `coalesce(a, b, ...rest)`, `greatest(a, b, ...rest)`, and `least(a, b, ...rest)` accept literals, untyped `Placeholder`, and peer expressions (including `subquery()`). Top-level `when()` supports both pairs `when([[c, v]], else?)` and 3-arg `when(c, thenVal, elseVal?)` at row and `Agg` grains with exact non-nullability (decisions 0182, 0184); `all(...preds)` and `any(...preds)` combine boolean predicates skipping `undefined` (`true`/`false` when empty).
- **Arrays, maps, JSON, and tuples:** `arr.at(index)` accepts a literal integer, `Placeholder`, or integer row expression (decisions 0128, 0182); it is 1-based from the start, negative from the end, and returns NULL out of bounds (including index 0 or NULL index). `arr.contains(value)` accepts literals, `Placeholder`, or matching element expressions (decision 0184) and lowers to `has(...)`. `arr.map`, `arr.filter`, `arr.exists`, and `arr.all` accept a function represented as a `lambda` node (§3.1 rule 5; `arr.exists` lowers to `arrayExists` and returns `false` on empty arrays; `arr.all` lowers to `arrayAll` and returns `true` on empty arrays, decision 0139). `arr.distinct()` (`arrayDistinct`, dropping `NULL` elements and returning `Array(T)` with non-nullable items), `arr.sort()` (`arraySort`), and `arr.flatten()` (`arrayFlatten` on `Array(Array(T))`) transform arrays without lambdas. `arr.sum()` sums numeric or `Bool` array elements (returning `0` on empty arrays, ignoring `NULL` elements, widened identically to `.sum()`, decision 0128). `lit(values, t.Array(t.Float64))` builds a typed constant array literal parameterized via ClickHouse array parameters (L8, decision 0128). `keys()` returns a map's keys in map order. `jsonPath(path, type)` validates `path` against `/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/` (L8), extracting typed subcolumns from native `JSON` (`accurateCastOrNull(col.\`a\`.\`b\`, 'Nullable(T)')` for scalars) or JSON-encoded `String` columns (`JSONExtract(col, {p0:String}, ..., 'Nullable(T)')`), returning `NULL` on missing paths or scalar type mismatches. `tupleAt(index)` performs 1-based positional lookup (`tupleElement(col, index)`) with compile-time bounds checking against the tuple's element count and exact element dtype preservation (decision 0139).
- **Date/time arithmetic & calendar period helpers:** `plus` and `minus` shift a date or timestamp via `plus(..., toInterval*)`/`minus(..., toInterval*)` (so ClickHouse preserves primary-key granule pruning when no `toDateTime64` precision wrapper is needed) by either a fixed duration (widening precision if needed, e.g., `DateTime` + 5 ms yields `DateTime64(3)` in the same zone) or a calendar duration evaluated in the column's time zone (calendar durations on a zoneless timestamp fail with `E-TYPE`). On a `Date`/`Date32`, whole-day or calendar durations return the same type using ClickHouse's calendar clamping; sub-day durations fail with `E-TYPE`. `addMonths(n, opts?)`, `addDays(n, opts?)`, `addYears(n, opts?)`, and `addWeeks(n, opts?)` (decisions 0157, 0171) shift by `n` months, days, years, or weeks (`Int64`/≤64-bit integer literals, `param()`, or integer expressions; wider integers fail with `E-TYPE`), preserving receiver type and propagating `Nullable` when either operand is `Nullable`; on `Date`/`Date32` no options are allowed (`E-TYPE`), while on timestamps `opts.tz` overrides an unzoned or zoned column (evaluated in `toTimeZone` and restored to the receiver type/zone) and unzoned timestamps without `opts.tz` fail with `E-TYPE` per S15 so `session_timezone` is never consulted. `lastDayOfMonth(opts?)` (aliased as `endOfMonth(opts?)` / `dt.endOfMonth(opts?)`), `isEndOfMonth(opts?)`, `startOfWeek(opts?)`, `endOfWeek(opts?)` (aliased as `dt.endOfWeek(opts?)`, ISO Sunday `Date32`, decision 0184), `startOfMonth(opts?)`, `startOfQuarter(opts?)`, `startOfYear(opts?)`, `endOfQuarter(opts?)`, and `endOfYear(opts?)` operate on `Date`/`Date32` (no options allowed) and `DateTime`/`DateTime64` (evaluated in `opts.tz` or column zone; `E-TYPE` if unzoned per S15). On `Date`, `lastDayOfMonth`, `startOfMonth`, `startOfQuarter`, and `startOfYear` lower to `toLastDayOfMonth`/`toStartOfMonth`/`toStartOfQuarter`/`toStartOfYear` preserving `Date`; `startOfWeek`, `endOfWeek`, `endOfQuarter`, and `endOfYear` promote `Date` to `Date32` via `makeDate32`/`addDays`/`toDayOfWeek` so `1970-01-01` ISO Monday (`1969-12-29`) and `2149-06-06` week/year/quarter ends never clamp or wrap. On `Date32` and timestamps (via `toDate32(x, tz)`), period boundaries compute exact `Date32` values using `makeDate32`, `addDays`, `toYear`, `toMonth`, `toDayOfMonth`, `toDayOfWeek`, and `intDiv` across the full `1900–2299` range without ClickHouse's `Date` `1970-01-01` clamping (while `startOfQuarter` lowers to `dateTrunc('quarter', ...)` preserving ClickHouse primary-key monotonicity, decision 0173). `isEndOfMonth` lowers to `toDayOfMonth(addDays(toDate32(...), 1)) = 1` returning `Bool`, avoiding pre-1970 clamping, `2149-06-06` wrapping, and DST midnight drift.
- **Rounding:** `round(decimals?)` is available on both row expressions and aggregate reductions (`NumericOps`). `decimals` defaults to `0` (omitted from `options` when `0`) and must be an integer in `[-30, 30]`; negative values round left of the decimal point. It uses uniform half-to-even (banker's) tie breaking via ClickHouse `roundBankers`, preserving the receiver's numeric type and nullability (decision 0107).
- **Scalar math:** `ln()`, `exp()`, `sqrt()`, `erf()`, and `erfc()` are available on both row expressions and aggregate reductions (`NumericOps`, decision 0127). Each lowers to its native ClickHouse function (`log`, `exp`, `sqrt`, `erf`, `erfc`), returns `Float64` (preserving receiver nullability) for every numeric input type, follows IEEE 754 domain semantics (`ln(0) = -Infinity`, `ln(x < 0) = NaN`, `sqrt(x < 0) = NaN`, `NULL` propagates), is non-opaque in `checkCausal()`, and is permitted in `loadPlan({ mode: "safe" })` without `allowFunctions`.

To call a ClickHouse function outside this built-in list, use `fn.<name>` (§5.5), which emits a `call` node.

**Scalar subqueries & semi-subqueries.** `subquery(frame)` embeds an uncorrelated single-column subplan (`Val<"scalar", T, true>`) wherever a scalar row or aggregate-stage expression is accepted (e.g., `r.period.eq(subquery(latest))`, or `r.amount.mean().sub(subquery(latest))` inside `agg()`; decision 0177), preserving primary-key pruning on the outer scan. The subplan must project a single scalar column (`E-TYPE` otherwise; non-scalar `Array`/`Map`/`Tuple`/`JSON`/`opaque` outputs fail with `E-CAPABILITY`) and must be statically proved to return at most one row (`agg()` without group keys, `limit(0|1)`, or proved unique keys pinned by constant `eq` filters; otherwise `E-LAW`). Empty subqueries evaluate to `NULL` across all scalar types (`CAST(... AS Nullable(...))`). For multi-row membership tests inside `OR`, `NOT`, or `when()`, `col.isIn(frame)` (typed `SingleColFrame`) emits an uncorrelated semi-subquery (`inSubquery`) over the non-`NULL` values returned by `frame` (invariant to `transform_null_in`, L9; float `-0.0`/`+0.0` collapse per S5 and `NaN` never matches per S27; `NULL` on the left yields `NULL`); multi-column key filters use `semiJoin(right, { on: [...] })`.

```ts
import { connect, tableRef, ts } from "@chdf/chdf";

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

Each verb is defined by four properties: output schema, effect on row order, effect on roles (§8), and effect on SQL staging (§10). Staging effects are not yet tabulated in `verbs.json` (`staging` remains `null` for all rows).

| Verb | Schema | Order | Notes |
| :-- | :-- | :-- | :-- |
| `filter` | same | kept | Variadic predicates are combined with AND. Window predicates auto-stage into an inner projection (decision 0139). |
| `select`, `drop`, `rename` | subset / renamed | kept | |
| `selectMatching` | subset | kept | Sugar for `select()` picking every column matching a `RegExp` or predicate `(name) => boolean` (`E-TYPE` if none match; requires a known schema, decision 0188). |
| `dropMatching` | subset | kept | Sugar for `drop()` removing every column matching a `RegExp` or predicate `(name) => boolean` (no-op if none match; requires a known schema, decision 0179). |
| `renameWith` | renamed | kept | Sugar for `rename()` transforming column names via callback `(name) => string`, `(RegExp, replacement)`, or `{ prefix?, suffix?, match? }` (no-op if unchanged; requires a known schema, decision 0179). |
| `assign` | adds or replaces | kept | Replacing an existing column drops that column's role. |
| `assignEach` | replaces selected columns | kept | Sugar for `assign()` applying `(col, name) => expr` across a column-name list, `RegExp`, or predicate (decision 0188). |
| `fillNull` | narrows filled columns | kept | Sugar for `assign()` replacing SQL `NULL`s across columns via `{ [col]: fallback }` or callback, narrowing non-null fallbacks statically (decision 0188). |
| `dropNull` | narrows dropped-null columns | kept | Sugar for `filter(col.notNull())` over named columns (or all nullable columns with 0 args on a known schema), proving `law.notNull` and narrowing nullability statically (decision 0188). |
| `cast` | updates cast column types | kept | Sugar for `assign()` casting one or more columns via `{ [col]: TypeSpec }` (decision 0188). |
| `explode` | replaces or adds element column | none | Expands an `Array(T)` column into one row per element (`ARRAY JOIN`; `{ outer: true }` preserves empty arrays with `NULL` for scalar elements regardless of `join_use_nulls`, L9, decision 0139). |
| `sortBy` | same | total if keys are unique | S2. Window sort keys auto-stage into an inner projection (decision 0139). ClickHouse sorts UUIDs by their second 8 bytes first, so time-prefixed UUIDs do not sort chronologically. |
| `limit` | same | kept | On an unordered frame, the result is arbitrary and raises `A-NONUNIQUE-ORDER`. The terminal `head(n)` lowers to `limit(n)` with a truncation probe (§9.5). |
| `limitBy` | same | kept | First `n` rows of each `by` group in the frame's order (`LIMIT n BY`, O-26, decision 0093). NULL keys form one group (S5). Requires a total order within `by` or raises `A-NONUNIQUE-ORDER`; proves uniqueness on `by` when `n` is 1. |
| `topN` | same | kept | Sugar for `sortBy().limit(n)` / `sortBy().limitBy(n, { by })`, or `qualify(rank({ orderBy }).over(...).le(n))` when `{ ties: true }` (decision 0188). |
| `last` | same | kept | Shorthand for filtering the event-time column against a relative time (§11.3). |
| `distinct` | same | none | |
| `distinctValues` | `value` | total by `value` | One row per distinct value of a column, without counts. NULL is included unless `dropNull` is set (S5). (§4.4, §12.2) |
| `valueCounts` | `value`, `count` | total: count, then value | Like pandas `value_counts`: one row per distinct value with its row count. Expands to `groupBy`, `count`, and `sortBy`. NULL is included (S5). (§4.4) |
| `countBy` | keys + count | descending count, then scalar keys (when `sort: true`) | Sugar for `groupBy(keys, { dropNull }).count(as)` with optional descending sort (defaults `{ as: "count", sort: true, dropNull: false }`, decision 0188). |
| `nanToNull` | float columns become nullable | kept | Converts NaN to NULL in every float column for pandas-style missing values in one call (S3). |
| `groupBy().agg()` | keys + reductions | none | S4, S5 |
| `agg` | reductions | one row | Treats the whole frame as one group, equivalent to `groupBy` with no keys (S4). |
| `withTotals` | scalar keys become nullable | detail rows, then grand total | Ratio-safe grand-total row via pure `union()` re-evaluating reductions ungrouped over pre-agg input (on `Grouped` or directly after a grouped frame, decision 0188). |
| `pivot` | `by` keys + pivoted columns (+ optional `total`) | none | Sugar for `groupBy(by).agg(...)` using conditional `.where(r[on].eq(val))` reductions (auto-inferring `values` for closed `Enum`; `agg` defaults to `count()`, decision 0188). |
| `resample().agg()` | bucket + keys + reductions | none | S16. Omitting `{ on }` resolves from the frame's `eventTime` role (`E-ROLE` if absent, decision 0188). |
| `join`, `asofJoin` | merged | none | S6–S9, S20 |
| `union` | same | none | Input schemas must match in column names, types, and nullability. |
| `unionByName` | merged & widened | none | Schema-widening `UNION ALL` aligning columns by name in first-seen order (`allowMissing` defaults to `true`, decision 0178). |
| `dedup` | same | kept | Sugar for `limitBy(1, { by: keys })`: one whole row per key without mandatory `latestBy` `orderBy` (S10, decision 0178). |
| `qualify` | same | kept | Sugar for `filter(...predicates)` filtering on window (or mixed row/window) predicates via hidden-column auto-staging (decisions 0139, 0178). |
| `latestBy` | same | none | S10 |
| `pipe(fn)` | whatever `fn` returns | — | Extension point for reusable transforms (§5.6). |
| `final` | same | none | Applies ClickHouse `FINAL` to a direct table scan (ReplacingMergeTree deduplication; `E-TYPE` after other verbs, decision 0136). |
| `tap` | same | kept | Calls `fn(frame)` synchronously for inspection and returns `frame` unchanged (L1, L10, decision 0133). |
| `untyped`, `typed` | dynamic / as stated | kept | Toggles static schema typing for generic code. Has no effect on the plan. |

**Ergonomic shorthand (decisions 0080, 0188, §3.1 rule 7).** All shorthands expand immediately to core plan nodes when called:
- `filter({ col: value, col2: [a, b] })` accepts scalar literals, untyped placeholders (`param` / `param.optional`), and literal arrays with static column and domain autocompletion, expanding to ANDed `eq` and `isIn` predicates; `undefined` entries are skipped.
- `select("a", "b", { alias: "col", computed: (r) => ... })` mixes bare column names and `{ alias: "col" | expr | ((r) => expr) }` records inline; `assign`, `agg`, `groupBy`, and `resample().agg()` also accept direct record objects without a `() =>` wrapper.
- `groupBy("a", "b")`, `groupBy("a", { day: (r) => r.ts.dt.floor("1d") })`, and `groupBy((r) => ({ ... }))` pass bare and computed key expressions directly into the core `aggregate` node; `.count(as?)` desugars to `.agg({ [as]: count() })`, and `.withTotals()` / `.agg(build, { totals: true })` append a ratio-safe grand-total row.
- `fillNull`, `dropNull`, `cast`, `assignEach`, `selectMatching`, `topN`, `countBy`, `withTotals`, and `pivot` expand eagerly to core `project`, `filter`, `sort`, `limit`/`limitBy`, `aggregate`, and `union` nodes with zero new IR.
- `join` accepts mapped keys `on: { leftKey: "rightKey" }` and mixed key arrays `on: ["sym", { venue: "exchange" }]`: left key names are kept, right keys merge and drop, and colliding non-key right columns receive `suffix` (S9). `leftJoin`, `fullJoin`, `semiJoin`, and `antiJoin` expand to `join` with `how: "left"`, `"full"`, `"semi"`, and `"anti"`; `crossJoin(right, { where?, suffix?, select? })` compiles to a native `CROSS JOIN` (`how: "cross"`, `on: []`). `join`, `leftJoin`, `fullJoin`, `asofJoin`, and `crossJoin` accept optional inline `{ select }` (`readonly string[]` or `{ alias: "col" }`) to narrow and alias right-side columns without manually wrapping `right.select(...)` (preserving join/time/tieBreak/clock keys transparently, decision 0189).
- `asofJoin` accepts mapped/mixed `on` keys matching `join`, and defaults omitted `tieBreak` from the right frame's annotated `tieBreakSeq` role (or `"unique"` when annotated `uniqueOrder` / `uniqueKeys` covers `(on, time)` or `on`, throwing `E-TYPE` if no qualifying role exists, decision 0189).
- `r.col.asc()` / `r.col.desc()` (`SortOps`) and `asc("col")` / `desc("col")` construct `SortKeySpec` values accepted by `sortBy`, `topN`, and `orderBy`; `sortBy` and `topN` also accept callbacks `(r) => ...`.

**Declarations** (plan nodes, §3.1): `expect` (§8.3), `withRoles` (§4.3, §8), and `.as(type)` on an expression (§5.5).

**Execution options** (stored outside the plan, §3.1): `cached`, `bind`.

**Terminals:** `collect()`, `head(n)`, `one()`, `maybeOne()`, `scalar()`, `exists()`, `count()`, `stream()`, `show(n)`, `toArrow()`.

**Offline inspection / compilation (no network):** `sql()`, `insertInto(target, options?)` (compile-only L8/L10 `INSERT INTO <target> (<columns>) SELECT ...`, validating `TableRef` column names and types against the target schema), `toIR()`, `advise()`, `checkCausal()`, `roles()`, `ledger()`, `info()` (§4.4).

**Online metadata inspection (one metadata request):** `schema()`, `estimate()`, `explain()` (ClickHouse `EXPLAIN`).

**Discovery (one bounded scan):** `values()`, `describe()` (§4.4, §4.5). Named after pandas' `info()` and `describe()`: structural metadata from the first, data statistics from the second.

**Additional frame sources:** `tableRef` and `catalog(snapshot)` offline (§4.1), `chdf.frame(plan)` for a validated plan, `chdf.view`, `chdf.query`, and `chdf.inline(rows, schema?)` (which binds a small client-side table as query parameters).

### 5.3 Reductions

A reduction combines a kernel, optional combinators, and an optional window scope:
- **Kernels:** `count`, `sum`, `mean`, `min`, `max`, `nunique`, `std`, `var`, `cov`, `corr`, `quantile`, `wavg`, `first`, `last`, `argMax`, `argMin`, `ewm`, `rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, `nthValue`, `groupArray`, `groupUniqArray`, `stringAgg`, `any`, `anyLast`.
- **Combinators:** `.where(pred)`, `.distinct()`.
- **Scopes:** `none` (no scope, inside `.agg(...)`), `roll.time` and `roll.rows` (`.roll(...)` over elapsed time or over a count of rows), `cum` (`.cum(...)`), `over` (`.over(...)`).

**General reduction semantics.** Unless a specific rule in §7 overrides it, a reduction returns NULL when given too few non-NULL inputs (S4: zero inputs; S12: fewer than `ddof + 1` inputs) and otherwise returns the IEEE 754 result of its formula (decision 0041):
- **`wavg(w)`** computes $\sum x w / \sum w$ using true division (S14) over rows where both $x$ and $w$ are non-NULL (S21), evaluated in `Float64` (including for integer inputs, per owner ruling in decision 0041; S11, §17). If weights sum to zero, it returns ±Inf (matching the numerator's sign) or NaN (if the numerator is also zero). For exact integer sums, write `x.widen().mul(w.widen()).sum().div(w.widen().sum())` or use `exact.wavg` from `chdf` (§3.2, §17).
- **`argMax(by)` and `argMin(by)`** return the value of the receiver at the row maximizing or minimizing `by` (a single comparable scalar expression, a non-empty priority tuple of comparable expressions, or sort-key specifications via `.asc()` / `.desc()` / `.nullsFirst()`, S3/S4; decisions 0158, 0163, 0179). Rows where the receiver (or a bare single `by` key) is NULL are skipped; `NaN` in the receiver is kept, while inside `by` finite/non-NULL values beat `NaN` and `NULL` (`finite/non-NULL > NaN > NULL` for `argMax`, inverse for `argMin`, or per-key `asc`/`desc` and `nullsFirst` when sort-key specs are given, where `asc` follows the kernel's natural direction and `desc` inverts it), matching ClickHouse `argMaxOrNull` / `argMinOrNull` and `argMaxOrNullIf` / `argMinOrNullIf` under `.where()`. Like `first` and `last`, `Array` and `Map` outputs stay non-nullable (`[]`/`{}` on empty), while `Tuple`, `JSON`, and scalars become `Nullable(...)` (`null` on empty); `.roll()` over `Array`, `Map`, or non-nullable opaque reductions fails with `E-CAPABILITY` (use `.over()` or `.cum()`). When the partition, pinned columns, and column-backed `by` keys do not cover a unique key set (S10), `advise()` raises `A-NONUNIQUE-ORDER` and annotated uniqueness roles record in `ledger()`. Applying `.distinct()` fails with `E-COMBO`.
- **`groupArray()` and `groupUniqArray()`** collect non-NULL values into a non-nullable `Array(T)` (`[]` on empty/all-NULL; outer `Nullable` stripped from the element type, decision 0177). `.where()` uses `groupArrayIf` / `groupUniqArrayIf`. `groupUniqArray()` and `groupArray().distinct()` deduplicate under S5 equality (`-0.0` collapses into `0.0`, all `NaN`s into one `NaN`). `groupUniqArray().distinct()` fails with `E-COMBO`. Both support `none`, `cum`, and `over`; `.roll()` fails with `E-CAPABILITY` (non-nullable `Array`). Element order follows ClickHouse execution order.
- **`stringAgg(sep)`** concatenates non-NULL `String`/`Enum` values with the parameterized string separator `sep`, returning `Nullable(String)` (`NULL` on empty or all-NULL groups, preserving S4; `""` for a single empty string; decision 0177). `.where()` uses `groupArrayIf`; `.distinct()` uses `groupUniqArray` under S5 equality. Supported in all five scopes (`none`, `roll.time`, `roll.rows`, `cum`, `over`).
- **`any()` and `anyLast()`** are unordered pick reductions lowering to ClickHouse `anyOrNull` / `anyLastOrNull` (and their `If` combinator variants under `.where()`, decision 0177). They skip NULLs, return `AggNull<T>` (`[]` for `Array`, `{}` for `Map`, `NULL` otherwise), reject `.distinct()` with `E-COMBO`, and reject `.roll()` on `Array`/`Map`/non-nullable opaque with `E-CAPABILITY`. When the input is not statically proved to have at most one row per partition/group (S10), `advise()` raises `A-NONUNIQUE-ORDER`.
- **`.distinct()`** applies the reduction to distinct non-NULL argument values (or argument tuples) under S5 equality, evaluated after `.where`. Under `.distinct()`, `sum({ minCount: k })` counts distinct values; `min`, `max`, and `nunique` are unaffected; and `count()` (which has no argument) fails with `E-COMBO`.

**Ordered reductions (`first`, `last`, `ewm`).**
- `first` and `last` return the first and last non-NULL values in the reduction's order (NaN counts as a value, S3; no non-NULL rows returns NULL, S4).
- `ewm({ halflife })` computes $\sum w_i x_i / \sum w_i$ in `Float64` over non-NULL values, with $w_i = 2^{-d_i / h}$:
  - For a row-count halflife, $d_i$ is the number of non-NULL rows following row $i$ in the order.
  - For a time-duration halflife, $d_i$ is the elapsed time from row $i$ to the last non-NULL row, measured on the first order key (which must be a timestamp; rows with NULL timestamps are skipped).
  - With no non-NULL rows, `ewm` returns NULL (S4).
- **Ordering rules:** Ordered reductions require an `orderBy` that is total within each group (S1). If `orderBy` is omitted when building via a fluent verb, the verb fills in the frame's `eventTime` and `tieBreakSeq` roles (ascending, NULLs last, §8.5); if the frame has no `eventTime`, compilation fails with `E-ORDER`. External plans loaded via `loadPlan` with no explicit order also fail with `E-ORDER`, because roles never synthesize SQL implicitly. Mixed ascending/descending order keys are supported by inverting keys whose direction opposes the primary key while preserving S2 NULL and NaN placement (decision 0067); however, opposing-direction `String`, `UUID`, or `IPv6` keys and time-based halflives on `Date` columns fail with `E-CAPABILITY`. Applying `.distinct()` to `first`, `last`, or `ewm` fails with `E-COMBO` because a distinct value may appear in multiple positions (decision 0058).

**Time windows (`roll.time`).** A time-based rolling window operates over a single time column `on`, defaulting to the frame's `eventTime` role (written into the plan by the enclosing projection verb, decision 0090). Window lengths must be fixed elapsed durations (up to weeks). Calendar units (months, quarters, years) are disallowed because SQL `RANGE` frames cannot represent variable-length intervals; calendar-shaped windows belong in packs backed by a calendar table.

**Matrix-driven validity (`reductions.json`).** Every `(kernel, combinator, scope)` cell is recorded in the normative matrix `reductions.json` as `ok`, `error(code)`, or `needs(capability)`. Cells are empirically verified against reference ClickHouse servers via `tools/reductions.ts` and the reference interpreter. Compiler pass 1 accepts a reduction only when its cell is `ok` (decision 0041); invalid combinations fail with `E-COMBO`.

**Composite reductions.** Applying a window scope to an expression built from multiple reductions distributes that scope to every leaf reduction on one shared window and defines a single joint sample (S21):

```ts
const beta = (ret, mkt) => ret.cov(mkt).div(mkt.var());

frame.assign((r) => ({
  beta63: beta(r.ret, r.mkt_ret)
    .roll({ window: "63d", on: "ts", by: "symbol", minPeriods: 40 }),
}));
// support: "joint" by default: cov and var both see only rows where ret and mkt_ret are present
```

Mixing scoped and unscoped reductions in the same expression fails with `E-COMBO`.

**Window placement and defaults.**
- A window expression is a row expression inside `select` or `assign`, evaluated over the output of the preceding stage: any prior `filter`, `groupBy`, `distinct`, or `limit` restricts the window's input, while a subsequent `filter` restricts only its output (S18). Compiler pass 2 may push a downstream filter below a window solely as a widened scan predicate while retaining the exact filter above it (§10, decision 0090).
- Windowed reductions enforce the same `E-ROLE` measure checks as grouped aggregations (e.g., summing a snapshot is allowed only under `over({ by })` when `eventTime` is in `by`, decision 0090).
- `over({ by })` partitions by `by` (unpartitioned when omitted), grouping NULL keys together and normalizing float keys per S5.
- `cum({ by, orderBy })` computes a running frame from the start of each partition through the current row using a `ROWS` frame (equivalent to `RANGE` because the order must be total within the partition, S1), with S2 NULL/NaN placement (decision 0071).
- `roll({ rows, orderBy })` covers the current row and the preceding `rows − 1` rows in order, returning NULL whenever fewer than `minPeriods` rows exist in the joint sample within that frame, regardless of `support` (S21, decision 0072).
- Ordered windows (`cum` and `roll`) default `by` to the frame's `entityKeys` when omitted (`by: []` opts out). Omitted `orderBy` on `cum`, row-based `roll`, or windowed `first`/`last`/`ewm` defaults to the frame's `eventTime` and `tieBreakSeq`, written into the plan by the projection (§8.5, decision 0090).
- Placing a window directly inside a filter, sort key, aggregation key/measure, join condition, or nested inside another window fails with `E-CAPABILITY` (assign it to a column in a prior step first, decision 0070).

**Ranking & window functions.** `rowNumber()`, `rank()`, `denseRank()`, `ntile(n)`, `percentRank()`, `cumeDist()`, and `nthValue(expr, n)` are valid only under `over(...)` with no combinators (otherwise `E-COMBO`, decisions 0065, 0150). Passing `{ by, orderBy? }` or a partition `WindowSpec` directly to any ranking constructor evaluates `.over(...)` in a single call and returns a row expression (`Expr`, decision 0189). If `orderBy` is omitted, the projection fills in the frame's `eventTime` and `tieBreakSeq` (§8.5). `rowNumber` (`UInt64`), `ntile(n)` (`UInt64`, requires integer `n >= 1`), and `nthValue(expr, n)` (`Nullable(T)` over `ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING`, scalar-only) depend on tie-breaking order when rows tie (`S1`). `rank`, `denseRank` (`UInt64`), `percentRank` (`Float64` in `[0, 1]`), and `cumeDist` (`Float64` in `(0, 1]`) are tie-invariant (decision 0073). Sort placement follows S2 and tie equality follows S5.

**Reusable `window()` specs and `lag`/`lead` + `default` (decision 0189).** `window({ by?, orderBy?, rows?, window?, on?, closed?, minPeriods?, support? })` returns a frozen `WindowSpec` accepted by `.over(w)`, `.cum(w)`, `.roll(w)`, `.shift`/`.lag`/`.lead`/`.diff`/`.pctChange`, and object spread `{ ...w, ... }`, with bound ranking helpers `w.rowNumber()`, `w.rank()`, `w.denseRank()`, `w.ntile(n)`, `w.percentRank()`, `w.cumeDist()`, and `w.nthValue(expr, n)` (when `w` carries `rows` or `window`, `.over(w)` delegates to `.roll(w)`; for partition specs, `.over(w)` propagates `w.orderBy` into ordered/ranking kernels whose own `orderBy` was omitted). `col.lag(n?, opts?)` (causal backward shift, default `n = 1`, `n >= 0`, alias for `shift(n, opts)`) and `col.lead(n?, opts?)` (forward lookahead shift, default `n = 1`, `n >= 0`, alias for `shift(-n, opts)`, flagged by `checkCausal()`) share `shift`'s optional `{ default }` fill option: `default` fills only out-of-bounds partition edges while preserving actual in-partition `NULL` values (narrowing nullability when both receiver and `default` are non-nullable).

**Window `minPeriods` and `pctChange`.** `minPeriods` defaults to `0` and is always stored explicitly in the plan node: a window with zero matching rows follows S4 (`sum` and `count` return 0; all other kernels return NULL). `pctChange(n)` expands to `(x - prev) / prev` (where `prev` is `shift(n)`) returning `Float64`, so integer differences remain exact and only the final division rounds. For decimal inputs, `x - prev` is computed exactly and both sides are cast to `Float64` before dividing, since decimal division would otherwise remain decimal (S13). Like `fillNull` and `diff`, `pctChange` expands to existing core nodes.

### 5.4 `expr`

`expr` is a tagged template literal that parses a formula into the same expression AST produced by fluent methods (decisions 0059, 0081, 0187). Untyped `expr` defaults to `FormulaExpr<TAny, boolean>` so downstream fluent operators (`.gt()`, `.sum()`, `.round()`, `.add()`, `.cast()`, etc.) chain cleanly without explicit `expr<TFloat>` annotations while Pass 1 continues to type-check strictly offline; explicit `expr<T>` pins the static result type. `where` uses the same grammar with static type `Expr<TBool, boolean>`, allowing direct use in `filter()`, `qualify()`, reduction `.where()`, and `when()` without `expr<TBool>` or a callback wrapper; at runtime `where` rejects unwindowed reductions (`E-COMBO`) and non-boolean expressions (`E-TYPE`), while allowing windowed predicates such as ``where`rowNumber(desc(score)).over(team) <= 3` ``.

Formula rules:
- **Column identifiers:** Bare identifiers (non-keywords) or double-quoted names (escaping `"` as `""`) resolve as column references (§5.1).
  - Inside a verb callback, identifiers bind immediately against that frame's typed columns, so adjacent literals inherit the column's type (S23); unknown columns fail with `E-NAME`.
  - Outside a callback, formulas parse immediately and bind lazily when passed to a verb (including after composing through boolean, arithmetic, reduction, window, accessor, `as`, `when`, sort-key, or formula combinators). On a schemaless frame, a literal paired with an untyped column still fails with `E-TYPE` (S23).
  - Inside a join condition, bare column names are ambiguous and fail with `E-NAME`; interpolate side-qualified references (`${l.col}`, `${r.col}`) instead.
- **Interpolations:** Interpolated JavaScript values become bound parameters; interpolated `Expr` trees (including reductions in `expr`) splice directly into the AST; interpolated `TypeSpec` values (`${t.Float64}`), `SortKeySpec` values (`${desc("score")}`), single-column frames (`in`/`subquery`), and plain options/mapping records (`mapValues`, `dictGet`, `.over()`/`.cum()`/`.roll()`, `shift`/`diff`/`pctChange`) pass directly to their builders. Values follow the same literal-typing rules as fluent methods, so ``expr`x + ${1}` `` is identical to `x.add(1)`.
- **Literals:** Numbers, single-quoted strings (`''` escapes `'`), `true`, `false`, and `null` (decision 0136). Numbers preserve exact decimal text beside decimal columns (except scientific notation) and parse as `bigint` past $2^{53}$. A leading minus produces a negative literal. A literal on the left of a binary operator inherits the type of the right operand (S23); two literals paired together each take their default type, as in `fn` arguments (§5.5). `null` inherits the scalar type of a peer column in arithmetic/boolean operators (S23); comparisons with `null` fail with `E-TYPE` (test with `x is null` / `x is not null` or `isNull(x)` / `notNull(x)`), and standalone `null` requires `lit(null, type)`.
- **Function calls:** Resolve against all 101 built-ins (including `str.icontains`, `str.concatWs`, `dt.toUnixTimestamp`, `endOfWeek`, `tryCast`, `nullIf`, `clamp`, `tupleField`, `jsonHas`, `jsonKeys`, `str.ilike`/`replaceOne`/`extractAll`, `arr.join`/`reverse`/`slice`/`indexOf`/`min`/`max`/`sort`, `map.values`/`contains`/`len`), formula helpers (`map.at`, `map.keys`, `dt.endOfMonth`, `dt.endOfWeek`, `endOfMonth`, `now`, `ago`, `agoDate`, `dictGet`, `subquery`, `if`, `when`, `fillNull`, `isNull`, `notNull`, `abs`, `floordiv`, `divOrNull`, `divOrZero`, `isNaN`, `nanToNull`, `isFinite`, `isInfinite`, `finiteOrNull`, `cast`, `concat`, `concatWs`, `mapValues`, `shift`, `diff`, `pctChange`, `asc`, `desc`), all §5.3 reductions (`count`, `sum`, `sumOrNull`, `mean`, `min`, `max`, `nunique`, `quantile`, `median`, `std`, `var`, `cov`, `corr`, `wavg`, `first`, `last`, `argMax`, `argMin`, `groupArray`, `groupUniqArray`, `stringAgg`, `any`, `anyLast`, `rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, `nthValue`, `ewm`), or `fn.<name>` (§5.5). Unrecognized names fail with `E-NAME`. Built-ins take their receiver as the first argument and optional `tz` last (e.g., `str.lower(name)`, `dt.year(ts, 'UTC')`, `dt.format(ts, '%Y-%m-%d', 'UTC')`, `dt.diff(now(), ts, 'h')`, `dt.toUnixTimestamp(ts, 'ms')`, `endOfMonth(ts, 'UTC')`, `round(mean(price), 2)`, `ln(price)`, `concat('#', id)`, `coalesce(a, b, 0)`). `cast(x, type)` and `tryCast(x, type)` accept either an interpolated `TypeSpec` (`${t.Float64}`) or a ClickHouse type name string (`'Float64'`, `'Decimal(18, 4)'`). `mapValues(col, ${record}[, fallback])` lowers identically to `col.mapValues(record, fallback)`. `shift(x[, n][, by: ..., orderBy: ...])`, `diff(...)`, and `pctChange(...)` lower to sequential `shift` IR nodes. Because reduction and helper names are not keywords, columns with those names remain usable when not called as functions. `arr.map`, `arr.filter`, `arr.exists`, and `arr.all` require lambda functions and are rejected in formulas (`E-TYPE`).
- **Combinators & in-formula window scopes:** Reduction calls support postfix `.where(pred)` and `.distinct()` combinators (decision 0179), and reduction calls, parenthesized composite reductions, or interpolated reductions support a single postfix window scope `.over(...)`, `.cum(...)`, or `.roll(...)` (decision 0187). Calls and window scopes accept positional arguments, named options (`key: value` or `key: [v1, v2]`, including `by: []` to opt out of `entityKeys`), or an interpolated fluent options object (`${{ rows: 3, orderBy: "ts" }}`). Examples: ``expr`rev / sum(rev).over(region)` ``, ``where`rowNumber(desc(score)).over(team) <= 3` ``, ``where`rowNumber().over(by: team, orderBy: desc(score)) <= 3` ``, ``expr`sum(rev).cum(ts)` ``, ``expr`mean(px).roll(3, ts)` ``, ``expr`mean(px).roll('7d', ts, by: sym, minPeriods: 1)` ``. Every in-formula window lowers to the exact canonical `window` IR node produced by fluent builders.
- **Operator precedence (lowest to highest):** `or`, `and`, `not` (accepting `not a` and `not(a = 1)` without requiring a space before `(`), comparisons (`=`, `!=`, `<`, `<=`, `>`, `>=`, `is [not] null`, `[not] like`, `[not] ilike`, `[not] in (...)`, `[not] between a and b`, non-chaining; `==` and `<>` fail with `=` / `!=` suggestions), `??` (null-coalescing, lowering identically to `coalesce(...)`), `+ -`, `* / %`, unary `-`, `^` (right-associative). Each operator lowers to its fluent method equivalent (`/` follows S13 and S14). Contextual operator words (`is`, `like`, `ilike`, `in`, `between`) are not reserved keywords, so columns with those names remain usable. Keywords must be separated by whitespace (except `not(...)`).

Formulas have no assignment, general property-access, or statement syntax (only `.where(...)`/`.distinct()` combinators on reduction calls and `.over(...)`/`.cum(...)`/`.roll(...)` window scopes). The grammar is formally published in `spec/expr.ebnf` alongside its parser corpus `spec/expr.corpus`, and the parser and grammar agree on every corpus case. Syntax errors throw `E-TYPE` with the offending character offset.

**Canonical source.** `toSource(plan)` formats any `Plan` as a canonical fluent chain, and `parseSource(source, options)` parses that text back into the exact same `Plan` without `eval` (exported from `chdf`, §3.2, decisions 0066, 0076, 0097). Permalinks carry canonical source instead of raw JSON so both humans and AI models can read them directly. The grammar is published in `spec/source.ebnf` with corpus `spec/source.corpus` and is frozen per IR version; `parseSource` and the grammar agree across the corpus and mutated `toSource` outputs (decision 0061). Fixtures and golden tests are authored in canonical source (built in M1B, §15).

Format rules (chosen by the owner in decision 0060, O-24, refined in decision 0179):
- **Header and chain:** Starts with `chdf` and the IR version (`chdf 0.5.0`), optionally followed by the quantization grid (`chdf 0.5.0 grid 1m`), then `scan(database, table)` (or `scan(database, table, final: true)`) and one verb per line (`.filter(...)`, `.select(name: expr)`, `.groupBy(key: expr).agg(name: expr)`, `.sortBy(expr.desc())`, `.limit(10, offset: 5)`, `.join(plan, on: ['k'])`, `.withRoles(eventTime: 'ts', tieBreakSeq: 'seq')`, `.expect(law.unique('id'), law.notNull('price').check())`).
- **Expressions:** Method-call syntax with one call per AST node (`price.mul(qty).gt(10:Float64)`), including readable window scopes (`.over(...)`, `.cum(...)`, `.roll(...)`). `parseSource` also retains backward compatibility for legacy `.withRoles({ ... })`, `.expect([{ ... }])`, and `.window({ ... })` forms.
- **Typed literals:** Every literal carries its explicit type (`10:Float64`, `'SPY':String`, `null:Nullable(Int64)`), making source self-contained without a catalog.
- **Identifiers and parameters:** Columns are bare identifiers or backtick-quoted names, with `@left`/`@right` side qualifiers inside joins (`price@left`). Parameters use `$name`, with `[]` for arrays, `?` for optional parameters, and `:Type` when explicitly typed.
- **Durations, sort keys, and records:** Durations print as shorthand (`5m`), sort keys as `expr.asc()` / `expr.desc()` (plus `.nullsFirst()` when applicable), strings in single quotes, lists as `[a, b]`, and option records as `{ k: v }` with sorted keys.
- **Validation:** `parseSource` passes its output through `loadPlan`, enforcing all plan limits, safe-mode restrictions, and semantic checks (`E-IR` with location). Syntactically valid source such as `limit(-1)` or an untyped literal is still rejected by `loadPlan`: the grammar defines syntax, while `loadPlan` enforces structural validity.

### 5.5 Escape hatches

- **`fn.<name>(...args)`** invokes any ClickHouse scalar function, and **`aggFn.<name>(...args)`** (or **`aggFn.<name>.with(...params)(...args)`** for parametric aggregates, decision 0136) invokes any ClickHouse aggregate function. Arguments may be expressions or parameters. Return types come from the type table if known, or from the server via `schema()` (§6.2).
- **`sql`** is a tagged template creating a raw SQL fragment whose interpolations become bound parameters or spliced expressions. ``chdf.query(sql`SELECT ...`)`` creates a frame source whose schema is discovered via `DESCRIBE`.

Rules for escape hatches (decision 0055):
- **Arguments:** Expressions become AST nodes. Plain JavaScript values become typed parameters (`Int64` for safe integers, `Float64` for other numbers, `Int64`/`UInt64`/`Int256` for `bigint`, `String`, `Bool`, and `DateTime64(3, 'UTC')` for `Date`). Parameters must be explicitly typed (`param(name, type)`) because no peer column is available to infer from (S25). Use `lit(null, type)` for NULL.
- **Grain:** A `fn` call or `sql` fragment is a reduction if it contains reduction arguments, and a row expression otherwise; mixing row and reduction expressions fails with `E-COMBO`. An `aggFn` call takes row expressions and produces a reduction. A raw fragment containing SQL aggregate text (such as ``sql`sum(${x})` ``) is still treated as a row expression—use `aggFn` for server aggregates.
- **Offline typing:** Because the offline type table does not model arbitrary server functions, `fn`, `aggFn`, and `sql` outputs are untyped (`Opaque`) offline: they may be selected, grouped by, and tested for NULL, but other operators require `.as(type)` (`E-TYPE`).
- **Function name validation:** At plan compile, function names are verified against the catalog snapshot's server function list: unknown names fail with `E-NAME`, and calling a scalar with `aggFn` or an aggregate with `fn` fails with `E-TYPE` (preventing accidental implicit aggregation). Aggregate names include base aggregates plus valid ClickHouse combinator suffixes (`sumIf`, `uniqStateIf`). Frames whose catalog lacks a function list (such as `tableRef`) reject `fn`/`aggFn` unless the plan was loaded in safe mode with the function listed in `allowFunctions`. Matching is exact (case-sensitive).
- **Raw SQL emission:** Fragments emit verbatim wrapped in parentheses, with each interpolated expression wrapped in its own parentheses so precedence cannot leak. Fragments must not reference bare column names directly; interpolate column expressions instead so stage aliasing applies.
- **Parametric aggregates (decision 0136):** `aggFn.<name>.with(...params)(...args)` populates `aggCall.params` with constant literal or typed parameter nodes (rejecting empty `.with()`, columns, reductions, or windows with `E-TYPE`/`E-COMBO`), emitting ClickHouse's `fn(p1, ...)(a1, ...)` syntax with L8-parameterized parameter values. Scalar `call` nodes still reject non-empty `params`.

All escape-hatch outputs are marked **opaque**: roles are dropped (L12), `checkCausal` reports the node, column pruning does not inspect inside it, and safe mode and `seal` reject it unless explicitly allow-listed.

`.as(type)` declares the type of an opaque expression without emitting a SQL cast. It is stored in the plan as an `as` node (so compilation is identical everywhere) and recorded as an assumption in the ledger (§8.3).

### 5.6 Extension contract

Packs are modules of pure functions following one of three patterns:
- Frame transforms: `(options) => (frame) => Frame`, composed via `frame.pipe(ts.ohlcv({ ... }))`.
- Expression builders: `(...exprs) => Expr`, composed inline such as `qf.bsPrice({ spot: r.spot, ... })`.
- Optional role overlays (§8). Pack-defined custom advisories are not part of 1.0.

Packs MUST NOT monkey-patch prototypes, add properties to column namespaces, or rely on global TypeScript module augmentation. They build solely on the public `Builders` API and role API. Custom reductions outside the core kernel set are expressed either as composites of core kernels or via `aggFn`.

**Static typing for packs.** Because column operators depend conditionally on `DType` and `Frame<S>` is invariant in `S`, TypeScript cannot resolve column operators inside schema-generic functions. Generic helpers follow a single pattern: convert to dynamic typing with `frame.untyped()`, build transformations using column name strings, and restore the computed output type with `.typed<Out>()`. Two safeguards keep this sound:
1. **Computed output types:** Core exports schema-level type helpers (`PreserveCol`, `SumCol`, `MeanCol`, `FloatCol`, `CountCol`, `NumericKey`, `TemporalKey`) so packs derive exact output schemas from input schemas (for instance, `ts.ohlcv(...)` keeps `TDecimal` distinct from `TFloat` and promotes `UInt32` sums to `UInt64`).
2. **Static-only erasure:** `typed<Out>()` is erased at runtime and cannot affect generated SQL; runtime types come from the catalog, and the result schema returned by ClickHouse is authoritative (§6.2). Therefore `typed()` is not a ledger entry. Incorrect `Out` declarations are caught as type bugs by the TypeScript test suite, which checks each pack's declared schema against compiled examples (§14).

Functions accepting any frame take `AnyFrame`, which exposes all schema-independent inspection, binding, and terminal methods (`sql`, `toIR`, `advise`, `checkCausal`, `bind`, `cached`, `collect`, `head`, `show`, `one`, `maybeOne`, `scalar`, `stream`, `toArrow`, returning `AnyTable`). `FrameFn` defaults to dynamic frames (`frame.untyped().pipe(fn)`).

**Packs expand eagerly to core nodes.** Resulting `Plan` objects contain only core nodes, so permalinks, sealed manifests, and downstream consumers never require the originating pack to be installed.

Iterative pack algorithms MUST return structured diagnostics (for example, `{ value, residual, converged }`), never a bare scalar.

### 5.7 Local execution

`toLocal(table, options?)` (also callable as `table.toLocal(options?)`, exported from `chdf`, §3.2, decisions 0097, 0118, 0122, 0129, 0133, 0139, 0151, 0158, 0159, 0168, 0169, 0171, 0172, 0173, 0177, 0178, 0179, 0183, 0184, 0186, 0188, 0189) executes a fixed, parity-tested subset of verbs in memory over an already fetched `Table`: `.c`/`.col()`, `filter`, `qualify`, `select` (column names, alias/callback records, mixed items, and computed projections), `selectMatching`, `drop`, `dropMatching`, `rename`, `renameWith`, `assign`, `assignEach`, `fillNull`, `dropNull`, `cast`, `explode`, `distinct`, `distinctValues`, `valueCounts`, `countBy`, `nanToNull`, `sortBy`, `limit` (with optional `offset`), `limitBy`, `topN`, `dedup`, `last` (with optional `{ now }`), `head`, `show`, `one`, `maybeOne`, `scalar`, `exists`, `count`, `toArrow`, `union`, `unionByName`, `latestBy`, `pipe`, `tap`, `untyped`, `typed`, `info`, `ledger`, `describe`, `expect` (`law.unique`, `law.notNull`, `law.between`, `law.in`, `law.matches` checked over local rows; `law.causal` throws `E-UNSUPPORTED-LOCAL`), whole-frame `agg()`, `groupBy()` (variadic/mixed column names, computed key records/callbacks, and `{ dropNull }`)`.agg()`/`.count()`/`.withTotals()`, `withTotals()`, `pivot()`, `resample(every, options?).agg()` (`tz`, `label: "left" | "right"`, and `"none"` / `"locf"` / `"zero"` / `"linear"` fills with optional `stalenessCap`; throws `E-ROLE` when `on` is omitted), `window()` specs, `.over()` (including `rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, `nthValue` and single-call `{ by, orderBy }` / bound `w.*` rankings), `shift`/`lag`/`lead` (including out-of-bounds `{ default }`) / `diff` / `pctChange`, `.cum()`, and `.roll()` (`rows` and `time` frames) with `count`, `sum`, `min`, `max`, `mean`, `nunique`, `median`, `quantile`, `first`, `last`, `argMax`, `argMin`, `groupArray`, `groupUniqArray`, `stringAgg`, `any`, `anyLast`, `std`, `var`, `cov`, `corr`, `wavg`, `ewm` (row and time halflife), and `.distinct()`/`.where()`, all `101` core catalog built-ins (including `unbrand`, `nullIf`, `clamp`, `tryCast`, `str.*`, `bytes.*`, `dt.*`, `arr.*`, `map.*`, `jsonPath`, `jsonHas`, `jsonKeys`, `tupleAt`, `tupleField`, `keys`, `plus`/`minus`, calendar/period-end date helpers, numeric rounding/sign/logs, `coalesce`, `greatest`, `least`), `Map` indexing (`at`), `relativeTime` (`ago()`, `agoDate()`, `now()`, and calendar-date `last()`) evaluated against an explicit deterministic ISO UTC `{ now }` supplied on `toLocal(table, options?)`, `last()`, `head()`, `show()`, `one()`, `maybeOne()`, `scalar()`, `exists()`, `count()`, `describe()`, `collect()`, or `toArrow()` (never touching the system clock, L10; throws `E-PARAM` if omitted), `join`/`leftJoin`/`fullJoin`/`crossJoin`/`semiJoin`/`antiJoin` (`inner`, `left`, `full`, `semi`, `anti`, `cross` over single, composite, mapped, or mixed scalar equi-join keys, optional `where` predicates, and inline `{ select }`), and `asofJoin` (mapped/mixed `on` keys, inline `{ select }`, backward/forward, exact/strict, tolerance, tieBreak, `validateMatch`, and `recordedAt` cutoff/pair guards including relative cutoffs when `{ now }` is supplied). `final`, `expect(law.causal())`, `aggFn`, custom server `fn`/`dictGet`, `sortBy` with `collate`, server `Frame` subqueries (including `isIn(frame)`), `param()` bindings, decimal `floordiv`/`mod`, and server-only pack operations such as `analytics.funnel` remain server-only and throw `E-UNSUPPORTED-LOCAL`. Every supported operation is parity-tested against ClickHouse on the fixture suite. `toLocal()` is not intended as a general local SQL engine.

---

## 6. Types

### 6.1 The client lattice and two-stage checking

The client models a closed type subset: `Bool`; `Int8`–`Int256` and `UInt8`–`UInt256`; `Float32`/`Float64`; `Decimal(P, S)`; `String`/`FixedString`; `Date`/`Date32`; `DateTime(tz)`/`DateTime64(p, tz)` (precision 0–9); `Enum8`/`Enum16`; `UUID`; `IPv4`/`IPv6`; `JSON` (supporting typed subcolumn extraction via `jsonPath(path, type)`, existence checks via `jsonHas(path)`, and key listing via `jsonKeys(path?)`, decisions 0139, 0179); and the wrappers `Nullable`, `LowCardinality` (over any ClickHouse-supported base type, not only strings), `SimpleAggregateFunction(f, T)` (unwrapped to `T` for client operators, parameters, and static types while preserving `typeText`, decision 0110), `Array`, `Map`, and `Tuple(...items)` / named `Tuple({ field: type, ... })` (supporting 1-based positional extraction via `tupleAt(index)` and named extraction via `tupleField(name)`, decisions 0139, 0179). ClickHouse aggregate-state columns (such as `AggregateFunction`) stay opaque.

Every other type is `Opaque(typeString)`. An opaque column can be selected, passed to `fn.*`, and transported as text (§9.3). Its client-side operators are those every type has: `eq`, `eqNullSafe`, `ne`, `isIn`, `notIn`, `isNull`, `notNull`, `fillNull`, `nullIf`, `mapValues`, `coalesce`, `cast`, `tryCast`, `as`, `asc`, `desc`, `shift`, `lag`, `lead`, `jsonPath`, `jsonHas`, and `jsonKeys`, plus the reductions `count`, `nunique`, `first`, `last`, `argMax`, `argMin`, `groupArray`, `groupUniqArray`, `any`, and `anyLast`.

Server types never include observed values. Static TypeScript types for string columns may carry autocomplete hints (`TStr<Hint>`), which suggest values in editors without restricting runtime values (§4.2).

**Static TypeScript checks vs. synchronous plan-compile checks.** Because TypeScript's `number` type does not distinguish integers from floats, validation is divided cleanly across two offline stages:
- **Static TypeScript checks (`tsc`):** column existence; per-`DType` operator availability; closed `TEnum` labels; `u64`/`i64` mixed-sign arithmetic (`TInvalid`); incompatible comparison/range pairs (decimal vs. float, `Date` vs. `DateTime` via `Peer` and `TimeBoundExpr`, S27); ordering comparisons (`lt`–`ge`) on a string against an Enum (S2); reduction vs. row-expression placement; and `Placeholder` placement.
- **Synchronous plan-compile checks (`.sql()`, `.toIR()`, pure and offline):**
  - fractional or out-of-range JavaScript `number` literals paired with `TInt` or `TDecimal` (`E-TYPE`, S23);
  - timestamp and decimal string formatting (`E-TYPE`, S15, S23);
  - `reductions.json` kernel/combinator/scope matrix validation (`E-COMBO`);
  - total-order requirements (`E-ORDER`), role rules (`E-ROLE`), missing column references (`E-NAME`, §5.1), and output name collisions after `rename`, `assign`, `agg`, or joins (`E-DUPCOL`);
  - parameter consistency, placement, and bindings (`E-PARAM`, `E-TYPE`, S25, S26);
  - literal or bound NaN in comparisons, `between`, or `isIn` (`E-TYPE`, suggesting `isNaN()`, S27);
  - `Date` vs. `DateTime` as the `time` pair of `asofJoin` (which TypeScript types only as column names; `E-TYPE`, S27);
  - incompatible divisor types for integer `floordiv` and `mod` (`E-TYPE`, S14);
  - decimal results whose scale exceeds their precision, and float weights paired with decimal values in `wavg` (`E-TYPE`, S13);
  - invalid slice bounds (`start < 1` or `length < 0`) and invalid `.dt`/`plus`/`minus` calls on `Date` or zoneless timestamps (`E-TYPE`, §5.1);
  - non-timestamp or expression `on` targets in time windows (`E-TYPE`, S17);
  - all type checks on dynamic (`untyped`) frames, including decimal-vs-float and `Date`-vs-`DateTime` pairs (`E-TYPE`, S27).

Both stages are equally normative. Every synchronous plan-compile check is covered by the negative compile test suite (§14).

**Type rules are verified against ClickHouse.** For every operator and type pair in the lattice, the conformance suite compares `chdf`'s inferred type against ClickHouse's `DESCRIBE` output. Any mismatch is a bug in the client type table.

### 6.2 Three levels of schema knowledge

| Level | Source | Cost |
| :-- | :-- | :-- |
| Offline | Catalog or `tableRef` schema plus client type rules. `sql().schema` is populated when every node is typed, and omitted (with opaque nodes listed) otherwise. | None |
| Online | `await frame.schema()` runs `DESCRIBE (query)`, cached by `planHash`. | One metadata request |
| Result | The schema returned with the query result is authoritative. Any mismatch against the offline schema sets `meta.schemaDrift`. | None |

Offline schemas (`sql().schema` and frame schemas) strip the `LowCardinality` and `SimpleAggregateFunction` storage wrappers from type strings and `dtype` objects. ClickHouse inserts and strips `LowCardinality` automatically during expression evaluation (for example, comparing a `LowCardinality(String)` column returns `LowCardinality(UInt8)`), and evaluates operations on `SimpleAggregateFunction(f, T)` as plain `T`. Result schemas preserve the server's exact type strings, while `meta.schemaDrift` compares offline and result schemas with `LowCardinality` and `SimpleAggregateFunction` stripped from both so storage wrappers alone never trigger drift (decision 0110). `sql().schema` was deferred until comparison return types matched ClickHouse (issue #78, decision 0032).

Any operation whose SQL lowering depends on an unknown offline type (such as decimal division, `nanToNull()`, or a time window) fails with `E-TYPE`. The compiler never guesses.

### 6.3 JavaScript representations (L5)

| ClickHouse | JavaScript | Column storage |
| :-- | :-- | :-- |
| integers up to 32 bits, floats | `number` | typed array |
| `String`, `FixedString` | `string` | offsets and byte buffer, decoded on access |
| `Int64`, `UInt64` | `bigint` | `BigInt64Array` / `BigUint64Array` |
| wider integers (`Int128`–`UInt256`) | `bigint` | limb array (`wide`) |
| `Decimal(P, S)` | `DecimalValue` (`{ unscaled: bigint, scale }`, `toNumber()`, `toFixed(digits?)`, `toJSON()`) | `Int32Array` / `BigInt64Array` up to 64 bits; little-endian `BigUint64Array` limb array (`wide`) wider than 64 bits (decision 0104) |
| `UUID`, `IPv6` | `string` | little-endian `BigUint64Array` limb array (`wide`, 16 B per row), formatted lazily on access (decision 0104) |
| `DateTime64(p, tz)` | `InstantValue` (`{ ticks: bigint, precision, tz, epochMs }`, `toDate()`, `toISOString()`, `toJSON()`) | `BigInt64Array` plus metadata |
| `Date`, `Date32` | `DateValue` (`{ days, epochMs }`, `toDate()`, `toISOString()`, `toJSON()`) | typed array |
| `Enum`, `LowCardinality(String)` | `string` | dictionary codes when available |
| opaque | `string` (documented text form) | `ResultColumn.transport` set |

Exact representations do not automatically satisfy charting libraries that require `Float64Array` or plain JSON-serializable objects. `Column` provides `toFloat64Array({ allowPrecisionLoss })` (throws `E-CODEC-LOSSY` past $2^{53}$ unless `allowPrecisionLoss: true`), `toArray()`, and `[Symbol.iterator]()`; `Table` and `AnyTable` provide `col(name)`, `rows()`, `[Symbol.iterator]()`, `toObjects()`, `toArrays()`, `toMarkdown({ maxRows? })`, and `toString({ maxRows?, maxColWidth? })`.

---

## 7. Semantics contract

Every semantic rule is verified by owner-reviewed fixtures, the TypeScript reference interpreter (`test/reference.ts`), and the 24-cell ClickHouse server conformance matrix (`tools/conformance.ts`, §14; decision 0145).

**Pandas-inspired, not pandas-compatible.** `chdf` borrows pandas' verb names and chaining ergonomics. Whenever pandas conventions conflict with exactness or ClickHouse execution semantics, `chdf` preserves exactness and documents conceptual differences from pandas in the third column (no live pandas CI parity script is run).

| | Rule | pandas |
| :-- | :-- | :-- |
| S1 | **Row order.** Tables have no inherent row order. `first`, `last`, `shift`, `diff`, `pctChange`, row-based `roll`, `cum`, `ewm`, and `rowNumber` require an order that is total within each partition (§8.4): either an `orderBy` that (together with partition keys) covers a key set with uniqueness evidence, or the frame's annotated `eventTime` and `tieBreakSeq`. Otherwise compilation fails with `E-ORDER`. | Positional order is implicit. |
| S2 | **Sorting.** `sortBy` emits explicit NULL placement, defaulting to NULLs last in both directions. NaN sorts adjacent to NULL on the side nearer finite values (after finite values and before NULL when NULLs are last; after NULL and before finite values when NULLs are first, in both directions). Enums sort by their numeric label codes (declaration order when unnumbered). `UUID`, `IPv4`, and `IPv6` use ClickHouse's total sort order: IP addresses by numeric value, and UUIDs by their second 8 bytes then first 8 bytes (not lexicographical text order). These orders apply in `sortBy`, `orderBy`, tie-breaks (S1), `distinctValues`, and `valueCounts`. Ordering operators (`lt`, `le`, `gt`, `ge`, `between`, `min`, `max`) on `Enum`, `UUID`, `IPv4`, or `IPv6`—as well as ordering comparisons between a `String` and an `Enum` (where ClickHouse orders column values by text but parameters by Enum code)—fail with `E-TYPE`. `Enum` equality against `String` compares by label. Unsorted results report `meta.order = "arbitrary"`. | Same default NULL placement. |
| S3 | **Missing values.** NULL is the only missing-value marker; float NaN is a numeric value. Reductions skip NULL. `min`, `max`, `quantile`, and `median` also ignore NaN (returning NaN only if no non-NaN value exists). All other reductions treat NaN as a numeric value: `sum`, `mean`, `wavg`, and statistical kernels propagate NaN; `count` and `nunique` count NaN; and `first`/`last` return NaN if it appears at that position. `0` and `-0` are equal, and which sign a reduction returns is unspecified. `isNull()` and `isNaN()` are distinct. `.nanToNull()` converts NaN to NULL on a single column or (as a frame verb) across all float columns. `r.x.count()` counts non-NULL values; the standalone function `count()` counts rows (avoiding method collisions on column namespaces per L2). | Conflates NaN and missing values in float columns. |
| S4 | **Empty reductions.** Over zero rows, `count`, `nunique`, and `sum` return `0`. `sumOrNull()` returns NULL, and `sum({ minCount: k })` returns NULL below `k` values (NULL rather than NaN because integer and decimal sums cannot hold NaN, S3). All other kernels return NULL. Lowerings are independent of `aggregate_functions_null_for_empty` and input nullability. | Same. |
| S5 | **Group keys.** NULL is a valid group key and forms its own group (`{ dropNull: true }` filters NULL keys first). Across `groupBy`, `distinct`, `nunique`, `.distinct()`, `distinctValues`, and `valueCounts`, all NaN bit patterns collapse to one key and `-0` collapses to `0`. Because ClickHouse groups floats by raw bits, float keys lower to `if(isNaN(x), nan, x + 0)` (wrapped in `toFloat32` for `Float32`, preserving type and nullability). This normalization applies to scalar float keys only—floats nested inside `Array`, `Map`, or `Tuple` keys remain compared by raw bits (§17). | Drops NULL keys by default. |
| S6 | **Join keys.** NULL matches nothing by default. `nullsEqual: true` emits null-safe join equality where the server supports it in `JOIN ON`, and fails with `E-CAPABILITY` otherwise. | NULL keys match each other. |
| S7 | **Join cardinality.** `expect` accepts `"1:1" \| "m:1" \| "1:m" \| "m:m"` (default `"m:m"`). An inner, left, or full join whose right side lacks uniqueness evidence for its join keys (§8.4) raises advisory `A-FANOUT`; `semi` and `anti` joins never duplicate rows and never trigger `A-FANOUT`. `validate: true` runs a duplicate-count check before execution at stated cost. `ANY` join strictness is never emitted implicitly. | `validate=` |
| S8 | **Outer-join NULLs.** Right inputs of `left` and `asofJoin` carry `toUInt8(1) AS _chdf_seen`; `full` joins carry `_chdf_seen` on both sides via a `left` join `UNION ALL` right `anti` join (decision 0093). Scalar columns project as `if(_chdf_seen = 1, col, NULL)` (`Nullable(T)`). Non-scalar composite columns (`Array`, `Map`, `Tuple`, `JSON`) stay non-nullable and project as `if(ifNull(_chdf_seen = 1, 0), assumeNotNull(col), defaultValueOfTypeName('<type>'))`, yielding `[]`, `{}`, elementwise tuple defaults, and `{}` identically under both values of `join_use_nulls` and every `join_algorithm` (decision 0178; `opaque` columns remain rejected with `E-CAPABILITY`). | — |
| S9 | **Output names.** Same-named join keys merge into a single output column (rename beforehand if names differ, or use mapped-key `on`). Other duplicate column names receive `suffix` on the right side (default `"_right"`). Any remaining collision fails with `E-DUPCOL`. In a `full` join, merged key columns take the left value when a left row matched and the right value otherwise (common lossless type, nullable if either side is), and non-key columns from both sides become nullable. An `asofJoin` keeps both time columns. | Adds `_x` and `_y`. |
| S10 | **Row selection.** `latestBy` and ASOF right-side deduplication lower to `argMax(tuple(cols), tuple(order))`, ensuring every output column comes from the same row (including NULLs). The order must be total within each group. If uniqueness is not declared, the compiler appends the selected columns as a deterministic fallback tie-break and raises `A-NONUNIQUE-ORDER`. | — |
| S11 | **Exactness.** Operations are exact by default (no sketches or sampling). Reductions returning `Float64` compute in `Float64` from `Float64`-converted inputs, except where a rule requires an exact intermediate sum (integer `mean`, S14; decision 0041). `nunique` lowers to `uniqExact`, using `uniqExactIf(x, x IS NOT NULL)` for bare nullable stage inputs because ClickHouse 26.8 rewrites single-key subquery `uniqExact` into a row count that counts the NULL group (decision 0040); normalized float keys (S5) and `.where(...)` inputs already mask appropriately and keep `uniqExact`. `quantile(p)` lowers to `quantileExactInclusive` (R-7, returning `Float64`), converting `Decimal` inputs via `toFloat64` (and deduplicating `Decimal` before conversion for `.distinct()`, closing O-5, decision 0139). Approximate variants require opt-in and set `ResultColumn.approximate`. | Linear interpolation. |
| S12 | **Variance.** Sample statistics (`ddof: 1`) are the default, lowered to ClickHouse's numerically stable `Float64` variants (S11). `var`, `std`, and `cov` return NULL below `ddof + 1` values (pairs for `cov`), and `corr` returns NULL below two pairs. Otherwise they follow IEEE 754 arithmetic: NaN inputs yield NaN; infinite inputs yield NaN for `var`, `std`, `corr`, and single-pair `cov`, whereas multi-pair `cov` with infinities yields NaN or ±Inf depending on row evaluation order (§17); zero variance in `corr` yields `0/0` (NaN). Two-argument kernels operate over rows where both inputs are non-NULL (S21, decision 0041). | Same. |
| S13 | **Decimal arithmetic.** **Add, subtract, multiply:** `+`, `-`, and `*` with a decimal operand and no float return a decimal that is either exact or fails with a ClickHouse overflow error (`E-SERVER`). An integer paired with a decimal acts as a scale-0 decimal. Result precision is 38 digits—or 76 digits when an operand exceeds 128 bits (`Decimal` > 38 digits or 256-bit integer). Result scale is `max(s1, s2)` for `+`/`-` and `s1 + s2` for `*`; if scale exceeds precision, compilation fails with `E-TYPE` suggesting `widen()`. Operands widen first to a bit width that cannot overflow during intermediate arithmetic (128 bits when both are ≤ 64 bits; 256 bits otherwise), and 38-digit results cast back via a checked conversion that throws on overflow (avoiding ClickHouse's silent wrap on `Decimal128` multiplication and rescaling). Results are exact across the full signed 128-bit range `[-2^127, 2^127 - 1]` units of scale; with an operand > 128 bits, no wider decimal type exists, so operations can wrap or fail (§17). `widen()` promotes a decimal to the next tier's maximum precision (18, 38, or 76 digits) keeping its scale. **Division:** `/` with a decimal and no float returns a nullable decimal with addition precision and the dividend's scale (or the divisor's scale when the dividend is an integer), rounded half away from zero, returning NULL on a zero divisor, and exact or failing on overflow. External plans may specify truncation instead; remainder-aware division rounding modes beyond half-away and truncation are dropped for 1.0 because guard-digit lowering implements only those two modes (callers needing half-to-even rounding use `.round()`, O-14, decisions 0107, 0149). Lowering computes one guard digit (scaling the dividend to $\max(\text{result scale} + 1, \text{divisor scale})$ because ClickHouse's native `/` truncates and rejects dividends with smaller scale than divisors), using `nullIf(divisor, 0)` when the widened dividend fits 128/256 bits and `divideDecimal` otherwise (which can fail near 76 digits, §17). **NULL operands:** A NULL operand always yields NULL regardless of garbage stored underneath in a `Nullable` buffer: checked narrowing casts substitute `0` when the result is NULL, >128-bit arithmetic substitutes `0` for both operands when either is NULL, and `divideDecimal` receives `0 / 1` whenever either operand is NULL or the divisor is zero (since `divideDecimal` throws on both zero and NULL divisors; decision 0045, experiment E20). **Aggregations:** `sum` of a decimal up to 38 digits is exact or throws `E-SERVER`: ≤18-digit columns use ClickHouse's native 38-digit sum, while 19–38-digit columns use `toDecimal128(sum(toDecimal256(x, S)), S)` (exact across signed 128-bit range, which allows up to 39 decimal digits before failing). Columns > 38 digits have no wider accumulator and can wrap silently (§17). `mean` and `wavg` of decimals remain decimal: `mean` divides exact sum by non-NULL count at the column's scale (NULL on empty, S4, never overflowing for ≤38-digit columns); `wavg` of a decimal weighted by a decimal or integer divides the exact sum of exact products by the exact sum of weights over rows where both are present (NULL when empty or when weights sum to zero; float weights fail with `E-TYPE` suggesting a cast; `.distinct()` on decimal `wavg` is not yet lowered; integer/float values weighted by decimals return `Float64`, S11). Statistical kernels return `Float64`. | Floats. Note: if a checked decimal expression appears in a join condition or post-join filter reading one side, ClickHouse may evaluate it before the join and throw an overflow error on a row the join would discard (decision 0064). |
| S14 | **Integer and float arithmetic.** `/` always returns `Float64`, lowered so `sql_compatible_division_for_integers` cannot alter it; use `.floordiv()` for integer division. `floordiv(a, b)` returns the largest integer $\le a / b$ (rounding toward $-\infty$), and `mod(a, b)` returns $a - b \cdot \text{floordiv}(a, b)$ (taking the divisor's sign). Both return NULL on a zero divisor or when the quotient overflows the result type (e.g., the smallest value of a signed integer divided by −1). For integers, both return the dividend's type and require a divisor of that exact type or a fitting literal (S23); mismatched integer widths/signs, floats, or decimals fail with `E-TYPE` suggesting `cast` or `widen`. For floats, both return the dividend's type (`Float64` intermediate, cast back for `Float32`), accept any numeric divisor, return NULL on zero divisor, and overflow to ±Inf like `/`. Integer lowerings adjust ClickHouse's truncating `intDivOrNull`/`moduloOrNull` whenever the remainder is non-zero with the opposite sign of the divisor, then cast back to the dividend's type. Decimal `floordiv`/`mod` are not yet lowered (decision 0045). Mixing signed and unsigned ≥64-bit operands fails statically with `E-TYPE` (`TInvalid`) suggesting a cast. 64-bit `+`, `-`, `*` and integer `sum` follow ClickHouse's native wrapping 64-bit integer arithmetic and raise `A-INT-WRAP` rather than emitting implicit overflow checks; callers requiring overflow-safe arithmetic opt in via `.widen()`, `exact.*` (decision 0043), or `Decimal` (S13) (O-6, decision 0149). Integer `mean` returns `Float64` without wrapping: 8/16-bit inputs sum directly (cannot wrap below $2^{48}$ rows), 32/64-bit inputs widen to `Int128`/`UInt128`, 128-bit inputs widen to `Int256`/`UInt256`, and 256-bit inputs average in `Float64` (`avgOrNull(toFloat64(x))`, avoiding wrap at the cost of float precision, §17); empty inputs return NULL (S4). | Similar integer wrap, less visible. |
| S15 | **Time zones and ranges.** Temporal literals bind as typed UTC parameters. A string paired with a `DateTime` column must include a time-zone designator (`Z` or numeric offset), and a string paired with a `Date` column must be a calendar date; anything else fails with `E-TYPE` at plan compile so zoneless timestamps are never interpreted in server or browser local time. `inRange(from, to)` matches $\text{from} \le t < \text{to}$ and accepts literals, `param()` placeholders, or temporal expressions such as `ago(...)`. Day-or-coarser bucketing requires an explicit `tz` option or a column time zone. Server-local time is never used. | Naive timestamps by default. |
| S16 | **Buckets.** Time buckets are left-closed, right-open, and left-labelled at every granularity, anchored at the epoch in the bucket time zone. `label: "right"` is supported. Output carries `validInterval = [start, start + step)`. | Right-labels month, quarter, year, and week. |
| S17 | **Rolling windows.** Time-based rolling windows cover $(t - w, t]$, lowered to numeric `RANGE` frames. All rows sharing the same timestamp (peers) are included. Row-exact frames require `rows:` and a total order. Below `minPeriods`, results are NULL (`minPeriods` defaults to 0, §5.3). Tick-scaled offsets on `DateTime64` are **[HYP M1]**. | Same closedness. |
| S18 | **Filter and window order.** A `filter` before a window restricts the window's input rows. A `filter` after a window restricts only the output; the compiler may push a widened copy of the predicate below the window to prune scans, while keeping the exact filter above it. Nothing else widens a scan. | Same. |
| S19 | **Strings.** `.str.*` operations are UTF-8 aware; `.bytes.*` operations are bytewise. Comparison and sorting are bytewise unless `collate` is specified. Sort-key `collate` validates collation names against `[A-Za-z][A-Za-z0-9_]*` (L8), requires a `String` sort key (`E-TYPE` otherwise), and emits `COLLATE '<name>'` after direction and `NULLS` placement (decision 0139). | Code points. |
| S20 | **ASOF joins.** Requires exactly one inequality condition. The right side is deduplicated per `(keys, time)` using `tieBreakSeq` (required unless uniqueness is declared, S10). `tolerance` is applied post-match and also pushed into the right-side scan. `allowExact` chooses between `<` and `<=`. `validateMatch` classifies each row as `valid \| invalid \| unmatched` after selecting the latest observable match. | `merge_asof` |
| S21 | **Composite reductions.** Applying one window scope to a composite of reductions defines a single joint sample: rows where every referenced input is non-NULL (`support: "joint"`). Passing `support: "perLeaf"` evaluates each leaf independently. `minPeriods` counts rows in the joint sample. | Per-function. |
| S22 | **Completeness.** See L6 and §9.5. | — |
| S23 | **Literal operands.** A JavaScript `number` paired with an integer column must be a safe integer within that column's range (checked synchronously at `.sql()`). Paired with a decimal column, the operand must be a safe integer, a `bigint`, or decimal text. The literal inherits the column's type, so `x.add(1)` has the same type as `x.add(x)`. Out-of-range values or fractional JS `number` literals paired with integer or decimal columns throw `E-TYPE` at plan compile; use `lit(value, type)` or cast the column explicitly. | Promotes silently. |
| S24 | **Integer results.** Integer arithmetic follows ClickHouse promotion rules: up to 32 bits, the result promotes to the next width above the wider operand (so `Int32 + Int32` returns `Int64`). Results of 64 bits or wider arrive as JavaScript `bigint` (L5), as do `count` and integer `sum`. | Fixed-width `int64`. |
| S25 | **Values outside a domain.** Comparing a column against a value outside its closed domain fails with `E-VALUE` (for both literals and bound parameters). Values outside a declared list—or an observed list that was complete when read—compile with advisory `A-VALUE-OUTSIDE` (§4.2). **Untyped parameter inference:** An untyped `param()` inherits the column's type (with `Nullable`, `LowCardinality`, and `SimpleAggregateFunction` stripped) and domain across `eq`, `ne`, `lt`, `le`, `gt`, `ge`, `between`, and `inRange`, or `Array(T)` in `isIn`. For timestamp columns, the inferred parameter type is always UTC at the column's precision (`DateTime('UTC')` or `DateTime64(p, 'UTC')`), matching S15's UTC wire format; relative times always type as `DateTime64(9, 'UTC')` (§11.3, decision 0068). Using one untyped parameter against two columns of different types fails with `E-TYPE` (timestamps of identical precision count as one type). A `param` in `str.contains`, `str.startsWith`, `str.endsWith`, `str.like`, or the `search` option of `distinctValues`, `valueCounts`, or `values` is always `String` with no domain (decision 0110). | Silently returns zero rows. |
| S26 | **Optional parameters.** Parameters are required unless created with `param.optional(name, type?)`. An optional parameter is *omitted* when bound to `undefined` or left unbound when a terminal or sealed call runs. `null` is never an omission—it means SQL NULL (test with `.isNull()`). **Criterion removal:** A predicate is a boolean tree of `and`, `or`, and `not` over atomic criteria (`between(a, b)` and `inRange(a, b)` decompose into two ANDed bound criteria). Any criterion referencing an omitted parameter is removed: `and`/`or` drop that operand, `not` is dropped if its child is removed, and an empty filter is dropped entirely. Thus `x.eq(p)` and `x.eq(p).not()` both pass all rows when `p` is omitted, `x.eq(p).or(y.eq(5))` simplifies to `y.eq(5)`, and single-bound ranges keep the remaining bound. The same rule applies to reduction `.where(...)`, join `where`, and `search` options. **Validation (`E-PARAM` / `E-TYPE` / `E-UNBOUND`):** Using an optional parameter outside a removable criterion (e.g., in `select`, `assign`, or `sortBy`) fails with `E-PARAM`. `E-PARAM` also rejects conflicting uses of the same name (required vs. optional, scalar vs. array, typed parameter marked as list, conflicting bindings across joined frames) and binding an unused parameter name (catching typos). Binding a list to a scalar parameter or vice versa fails with `E-TYPE`. Re-binding a parameter on the same frame overwrites the earlier binding. Leaving a required parameter unbound at execution fails with `E-UNBOUND`. SQL lowering is specified in §10. | Filter logic written in host code. |
| S27 | **Comparisons and lists.** **NaN:** Comparisons with NaN follow IEEE 754 (`eq`, `lt`, `le`, `gt`, `ge`, and `between` are false; `ne` is true). Any literal or bound NaN visible to `chdf` in a comparison, `between` bound, or `isIn` list fails with `E-TYPE` suggesting `isNaN()` (enforced by builders, `bind()`, compiler pass 1, and the sealed runtime). **`isIn`:** Equivalent to an `or` of `eq` over its elements: NaN matches nothing, an empty list matches nothing (including NULL, so `isIn([]).not()` keeps all rows), and `0` matches both `+0` and `-0`. Empty literal lists emit as an empty compiler-owned array parameter (§10 pass 3) rather than bare `false`. Float lists containing zero automatically include both `0` and `-0` (in literal SQL and in `bind()`). For nullable operands, bound or empty array `isIn` lowers to `(((x IN {l:Array(T)}) OR (isNull(x) AND NULL)) AND materialize(notEmpty({l:Array(T)})))`, and non-empty literal lists lower to `((x IN (…)) OR (isNull(x) AND NULL))` (wrapping compound `x` in `arrayMap` per L13 to avoid duplicating `x`, preserving `NULL` under `transform_null_in = 1`, and avoiding constant-folding bugs in `GROUP BY`; decisions 0040, 0098); non-nullable operands emit `(x IN {l:Array(T)})`. In external plans containing non-literal float `isIn` entries, non-literal entries lower to binary parenthesized `OR` chains of `eq` (preventing ClickHouse's 3-way `OR`-to-`IN` rewrite, #130). **Cross-type comparisons:** Arrays compare if their elements do, and maps if their keys and values do. Decimal vs. float fails with `E-TYPE` (cast one side); both compare with integers. Decimal vs. integer lowers via `Int256` floor/ceil comparisons after widening the decimal to 76 digits ($d < i \iff \lfloor d \rfloor < i$, $d \le i \iff \lceil d \rceil \le i$, $d = i$ combining both), ensuring exact results where ClickHouse's native rescaling overflows or answers wrongly on 26.8 (#160, decision 0045). Mixed-scale decimals up to 38 digits compare in 76 digits (preventing 128-bit rescaling overflow); decimals > 38 digits compare using ClickHouse's native rules (§17). Two `Enum`s with differing labels/codes compare by label (`toString(a) = toString(b)`); `Enum` vs. `FixedString` trims trailing NUL bytes; `IPv4` vs. `IPv6` uses RFC 4291 IPv4-mapped IPv6 (`::ffff:a.b.c.d`, decision 0094). `Date`/`Date32` vs. `DateTime`/`DateTime64` fails with `E-TYPE` across comparisons, `between`, `inRange`, `isIn`, join keys, and `asofJoin` time pairs (cast one side with an explicit time zone, lowering via range-guarded `toDateTime` or `toDateTime64(toDate32(d), p, 'zone')`, decision 0171); safe temporal casts also allow `Date` and zoned `DateTime`/`DateTime64` to `Date32` (`toDate32`), `DateTime` / precision-preserving `DateTime64(p1)` to `DateTime64(p2)` (`p2 >= p1`), and `DateTime64(0)` to `DateTime` (with `throwIf` bounds checks on `DateTime` `[1970, 2106]` and `DateTime64(9)` `<= 2262-04-11 23:47:16.854775807`), while `Date32` or timestamps to `Date`, `Date32` to `DateTime`, unzoned timestamps to `Date32`, dates to unzoned timestamps, zone-stripping timestamp casts, and lossy `DateTime64` precision downcasts fail compilation and `toLocal()` with `E-CAPABILITY`; relative times (`ago()`, `last()`) are instants and are likewise rejected against `Date` unless zoned via `tz` (§11.3). | `==` with NaN is false; `isin` matches NaN and equates `+0` and `-0`. `String` vs. `FixedString` and differing `FixedString` widths compare with trailing NUL bytes trimmed across `eq`, `isIn`, joins, and sorting (decisions 0063, 0094); literals paired with `FixedString` inherit its type and NUL padding (S25). |

---

## 8. Roles

Roles describe what a column *means*—which clock it represents or what kind of quantity it measures.

| Role | Meaning |
| :-- | :-- |
| `entityKeys` | Columns identifying an entity or series (formerly `partitionKeys` in v0.2, renamed to avoid confusion with SQL `PARTITION BY`). |
| `eventTime`, `tieBreakSeq` | When an event occurred, and its tie-breaking sequence within equal timestamps. |
| `validInterval` | The half-open interval $[start, end)$ a row covers. |
| `knownAt` | Timestamp when the row became observable (business-knowledge clock). |
| `recordedAt` | Timestamp when the row was recorded or ingested in storage (system-recording clock). |
| `measure` | Quantity kind: `additive`, `ratio(numerator, denominator)`, `snapshot`, or `nonAdditive`, with optional `unit`, `currency`, `currencyColumn`, `unitColumn`, `qualifiedBy`, and `unitMultiplier`. |
| `dimension` | Categorical column used for filtering and grouping, optionally carrying declared values and a dictionary label source (§4.3). |
| `identifiers` | Numbering `scheme` per identifier column; warns with `A-SCHEME-MISMATCH` on conflicting joins, equality checks, or unions (§8.1). |
| `unit`, `currency` | Scale and currency metadata. |
| `assumedLag` | Fixed publication delay substituting for a missing `knownAt`. Always recorded as an assumption. |
| `lateness`, `appendOnly` | Bounds on how long after `eventTime` rows may still arrive or mutate (used by §11 caching). |
| `uniqueOrder` | Declares that `(entityKeys, eventTime)` uniquely identify a row when no `tieBreakSeq` column exists. An annotated `tieBreakSeq` declares uniqueness for all three together (§8.4). |
| `uniqueKeys` | Declares that `entityKeys` alone uniquely identify a row, independent of `eventTime` (§8.4, decision 0108). |

**Inferred vs. annotated standing.** Roles inferred from column types, sorting keys, and table engines (§8.5) provide ergonomic defaults and are tagged `inferred`. Only roles explicitly annotated via `chdf.annotate`, `frame.withRoles`, or an imported overlay count as causal assumptions in `checkCausal` or as uniqueness evidence (§8.4).

**Ergonomic input normalization (decision 0191).** Role declarations passed to `frame.withRoles()`, `tableRef(..., { roles })`, `catalog(..., { roles })`, `Catalog.annotate()`, `connect(..., { roles })`, and `ModelOverlay` accept `FixedDurationInput`/`DurationInput` strings and tuples alongside canonical duration objects, bare column strings for `knownAt`/`recordedAt`, and plain record maps alongside 2-tuple arrays for `measures`, `dimensions`, and `identifiers` (including bare scheme strings for `identifiers`). All ergonomic forms normalize into identical canonical IR `Roles`, preserving canonical plan bytes and `planHash` (while `loadPlan()` and `CatalogSnapshot` remain strictly canonical).

### 8.1 Propagation (L12)

| Verb | Clocks | Measures |
| :-- | :-- | :-- |
| `filter`, `qualify`, `dropNull`, `sortBy`, `last`, `nanToNull` | Kept. | Kept. |
| `select`, `selectMatching` | Kept for retained columns. Roles tied to `eventTime` are dropped if `eventTime` is dropped. | Kept for retained columns. `additive ± additive` stays additive, as in `assign`. |
| `limit`, `limitBy`, `dedup` | Kept, except `appendOnly` and `lateness`. | Kept. |
| `topN` | Kept, except `appendOnly` and `lateness` when `ties` is false (matching `sortBy` + `limit`/`limitBy`); kept when `ties: true` (matching `qualify`). | Kept. |
| `distinct` | Kept. | Kept, except additive measures: each output row represents all equal input rows, so sums are no longer additive. |
| `drop`, `rename`, `dropMatching`, `renameWith` | Kept for retained columns (under the new name after `rename`). Dropping a role column drops that role—and any roles tied to `eventTime` if `eventTime` is dropped—and reports the drop. | Same. |
| `assign`, `assignEach`, `fillNull`, `cast` | Kept. New columns have no role unless annotated. Replacing a role column drops its role, along with any roles tied to `eventTime` if `eventTime` is replaced. | `additive ± additive` stays additive. A ratio is recognized only when a `ratio` measure is explicitly annotated with its numerator and denominator columns. |
| `explode` | Kept, except `tieBreakSeq`, `uniqueOrder`, and `uniqueKeys` (dropped because exploding can duplicate rows); replacing a role column drops its role. | Kept, except additive measures (dropped because exploding can duplicate rows) and any measure on a replaced column. |
| `groupBy().agg()`, `agg`, `countBy`, `pivot` | Kept when every column the role names is a group key. `eventTime`, `knownAt`, and `recordedAt` are also preserved on an output computed as the `max` of that column. Roles tied to `eventTime` are kept only when `eventTime` is a group key; `appendOnly` is always dropped. All other clocks are dropped. | `sum` of an additive measure stays additive. A snapshot allows `first`, `last`, `argMax`, `argMin`, and `mean` (remaining a snapshot when its entity key is in the group keys) and allows `sum` only at a single instant when `eventTime` is a group key (producing an unroled output); summing a snapshot otherwise fails with `E-ROLE`. A ratio must aggregate its numerator and denominator separately: `sum`, `mean`, and `ewm` fail with `E-ROLE`, as does `wavg` unless weighted by its denominator. |
| `withTotals` | Group-key clocks are dropped (null-filled in the grand-total row); clocks agreed by both detail and grand-total branches (such as `max(eventTime)`/`max(knownAt)`/`max(recordedAt)`) are kept, matching `union`. | Kept where detail and grand-total branches agree, matching `union`. |
| `resample().agg()` | `eventTime` becomes the bucket label, with `validInterval = [start, start + step)`. **`knownAt` becomes the maximum member `knownAt`, or the bucket end if none exists.** Existing `recordedAt` follows `groupBy().agg()`. | Same as `groupBy().agg()`. |
| `distinctValues`, `valueCounts` | Roles that reference only the target column are kept on `value`, matching the underlying `select` plus `distinct` or aggregation (§3.1). All other clocks are dropped. | `value` keeps its dimension role and drops any measure role; `count` has no roles. |
| `join` | Takes the left side's clocks, except: `tieBreakSeq`, `uniqueOrder`, and `uniqueKeys` are dropped if the join can duplicate left rows; `lateness` is dropped; and `appendOnly` is dropped unless the join is `inner` or `semi` and both sides are `appendOnly`. When both sides have `knownAt` (or `assumedLag`) or `recordedAt`, a joined row's clock is the later of the two, which neither column holds alone, so that clock is dropped—except for an `anti` join (which has no matching right rows) and an `inner` or `left` join with `knownAt: "later"` or `recordedAt: "later"` (which writes the later timestamp into the left column). A `full` join keeps a clock only when all its columns are join keys and both sides agree, and always drops `tieBreakSeq`, `uniqueOrder`, `uniqueKeys`, `appendOnly`, and `lateness`. `knownAt` and `recordedAt` stay `collapsed` if either side's is. | Keeps each side's measures (using the join's output names on the right side, S9), except additive measures from any side whose rows the join can duplicate. Merged join keys keep the left side's measures in `inner`, `left`, `semi`, and `anti` joins, and only agreed measures in a `full` join. |
| `asofJoin` | Takes the left side's clocks, except `appendOnly` and `lateness`; `knownAt` follows the `join` rules unless a backward `asofJoin` compares both sides' direct `knownAt` columns via `time` with no right `assumedLag`, and `recordedAt` follows the `join` rules unless `recordedAt` pairs both sides' direct `recordedAt` columns (or backward `time` compares them); in both cases the left clock survives without dropping. `knownAt` and `recordedAt` stay `collapsed` if either side's is. | Same as `join`: right-side rows can be duplicated, but left-side rows cannot. |
| `latestBy`, `final`, `FINAL` | Kept, except `appendOnly` and `lateness`. `knownAt` and `recordedAt` are marked `collapsed` unless preceded by an upper-bound filter on that clock. | Kept. |
| `union`, `unionByName` | Kept where all inputs agree, except `tieBreakSeq`, `uniqueOrder`, and `uniqueKeys`. `knownAt` and `recordedAt` are marked `collapsed` if any input's is. | Kept where all inputs agree. |
| `pipe(fn)` | Same as the verbs executed inside `fn`: `pipe(fn)` is equivalent to `fn(frame)`. | Same. |
| `fn.*`, `sql` | Dropped for their outputs. | Dropped. |
| `withRoles` | Declared roles replace earlier ones from this point onward and count as annotated. Changing `eventTime` drops roles tied to the previous `eventTime` unless re-declared; changing `entityKeys` drops row-uniqueness roles tied to the previous `entityKeys` unless re-declared. | Same, replaced per column. |
| `expect`, `cached`, `bind`, `tap`, `untyped`, `typed` | Unchanged. | Unchanged. |

This table summarizes `spec/data/verbs.json`, which is the normative table tested by the L12 property suite (§14). The cross-verb rules shared across rows are specified below (decision 0047):

- **Column lifetime and role survival.** A role survives only while all columns it references survive (`entityKeys` drops as a whole if any key column is dropped; a `ratio` drops if either numerator or denominator is dropped; a `snapshot` drops if any column of its entity key is dropped; and any measure drops if any of its `currencyColumn`, `unitColumn`, or `qualifiedBy` companion columns is dropped).
  - Through `select`, an input column survives if projected directly without transformation, keeping its original name if present or else the first alias projecting it.
  - Through `assign`, a column survives unless overwritten by a different expression.
  - Wrapping a column in `.nanToNull()` preserves column identity for all role checks (projection, assignment, aggregation input, and `wavg` weights).
  - Adding or subtracting two additive measures with matching `unit`, `currency`, `unitMultiplier`, and companion columns produces an additive measure in both `select` and `assign`.
  - In `groupBy().agg()`, a bare-column group key preserves its clock, `entityKeys`, and `dimension` roles under the key's output name, but drops measure roles (measures belong on reductions).
- **Identifier schemes and concordance (`identifiers`, `concordance`, decisions 0154, 0161, 0173).** Joins, `=`/`!=`/`isIn` comparisons, and unions preserve `identifiers` only along surviving bare columns (unwrapping `cast` and `nanToNull`, while stopping at explicit `.unbrand()`). `advise()` emits `A-SCHEME-MISMATCH` whenever differing identifier schemes meet or a branded column meets an unbranded column in a join, `=`/`!=`/`isIn` comparison, or `union`, unless either side is marked `concordance: true` (or `.unbrand()` was applied). `concordance` survives `filter`, `select`, `drop`, `rename`, `assign`, `semi`/`anti` joins, and `union` (when all branches declare it), and is dropped on non-semi/anti joins and aggregations.
- **Non-additive measures and companion qualifiers (CORE 0015, decision 0098).** A `nonAdditive` measure (`reason?`) rejects `sum`, `mean`, `ewm`, and `wavg` with `E-ROLE` (and `rollup()` rejects it with `E-ROLE`), while allowing `min`, `max`, `count`, `nunique`, `first`, and `last`; `distinct` and joins preserve it. When a measure declares `currencyColumn`, `unitColumn`, or `qualifiedBy`, any value aggregation (`groupBy().agg()`, `agg()`, `resample().agg()`, `rollup()`, or a window `over`/`cum`/`roll`) requires every declared companion column to be either in the grouping/partition keys or pinned to a single constant value (`eq` to a literal or required parameter under `and`) by an upstream filter; otherwise compilation fails with `E-ROLE`. Companion columns that were pinned rather than grouped are omitted from the aggregated output measure.

- **Roles tied to `eventTime`.** `tieBreakSeq`, `assumedLag`, `lateness`, and `uniqueOrder` depend on `eventTime` and are dropped whenever `eventTime` is dropped. Through `groupBy().agg()`, they survive only when `eventTime` is a group key (`max(eventTime)` marks when a group completed, not the timestamp of individual input rows). Reassigning `eventTime` via `withRoles` drops roles tied to the previous `eventTime` unless re-declared. Declaring any `eventTime`-dependent role without an `eventTime` fails with `E-TYPE`.

- **Row duplication and uniqueness.** `tieBreakSeq`, `uniqueOrder`, and `uniqueKeys` assert row uniqueness (§8.4), and an additive measure assumes each source row is counted once:
  - `uniqueKeys` depends on `entityKeys` (and does not require `eventTime`); declaring `uniqueKeys` without `entityKeys` fails with `E-TYPE`.
  - A `join` can duplicate left-side rows unless it is `semi`/`anti`, expects `1:1`/`m:1`, or has uniqueness evidence on its right join keys (§8.4); it can duplicate right-side rows unless it expects `1:1`/`1:m`.
  - An `asofJoin` matches each left row at most once, but can duplicate right rows across multiple left rows.
  - Whenever a side's rows can be duplicated, its additive measures are dropped (and for the left side, `tieBreakSeq`, `uniqueOrder`, and `uniqueKeys` are also dropped).
  - `union` keeps each input row once, so it preserves agreed measures while dropping `tieBreakSeq`, `uniqueOrder`, and `uniqueKeys` (since different inputs may contain duplicate rows).
  - `distinct` collapses equal rows, so it preserves uniqueness roles while dropping additive measures.
  - `tieBreakSeq`, `uniqueOrder`, and `uniqueKeys` also drop when `entityKeys` are dropped or changed via `withRoles` without re-declaring them.

- **`appendOnly` and `lateness`.**
  - `appendOnly` guarantees that once a row appears in the result at some instant, it is never mutated or deleted as later rows arrive. It is preserved by `filter`, `select`, `drop`, `rename`, `assign`, `sortBy`, `distinct`, `union` (if all inputs are `appendOnly`), and `inner`/`semi` joins (if both sides are `appendOnly`). It is dropped by `limit`, `limitBy`, aggregations, `latestBy`, `left`/`anti`/`full` joins, and `asofJoin`.
  - `lateness` bounds how long after `eventTime` rows for that timestamp may still arrive or change. It is dropped by `limit`, `limitBy`, `latestBy`, and all joins (where late data can alter output for arbitrary timestamps). Aggregations preserve `lateness` only when `eventTime` is a group key.

- **Bitemporal clocks (`knownAt`, `recordedAt`, and `assumedLag`).** A joined row reflects both sides' knowledge and recording clocks once both matching rows exist. Therefore, when both sides have `knownAt`/`assumedLag`, or both sides have `recordedAt`, the left side's corresponding clock is dropped—except:
  - `anti` joins keep the left clock because output rows have no right-side match.
  - `inner` and `left` joins with `knownAt: "later"` or `recordedAt: "later"` write the later of the two timestamps into the left column (keeping the left timestamp for unmatched `left` join rows) and retain that role on the left column (decisions 0057, 0159). Both columns must have compatible date or time types (same kind, same timezone when zoned, widening `Date`/`Date32` to `Date32`, `DateTime`/`DateTime64` to `DateTime64` at the wider precision, and `Nullable` when either side is nullable; ADR 0167), and the later of a timestamp and NULL is NULL (not ClickHouse's `greatest`, which ignores NULL). Using `"later"` on `semi`/`anti`/`full` joins, on a side lacking that clock, with a bucket `offset`, or across incompatible kinds or mismatched timezones fails with `E-ROLE` or `E-TYPE` (decision 0062). Right-side clocks are always dropped.
  - Backward `asofJoin` preserves left `knownAt` when `time` compares both sides' direct `knownAt` columns and the right side carries no `assumedLag`; `asofJoin` preserves left `recordedAt` when `recordedAt` pairs both sides' direct `recordedAt` columns (via `[left, right]`, `{ left, right }`, or backward `time`) enforcing `right.recordedAt <= left.recordedAt` across un-offset columns. When both inputs already share the same `knownAt`/`recordedAt`, `collapsed` propagates if either side was collapsed (ADR 0167).

- **Bounding `knownAt` and `recordedAt` before `latestBy` or `FINAL`.** A prior `filter` bounds a clock if any top-level ANDed criterion restricts its column via `<=`, `<`, or `=` (in either operand order) against a constant value (a literal, required parameter, or relative time; `last` on that clock column qualifies), including across safe temporal precision/nullability casts. Upper-bounded columns propagate across schema-preserving verbs (`filter`, `select`, `assign`, `drop`, `rename`, `groupBy`, `asofJoin`, `inner` `join`, and matching branches of `union`), so declaring `knownAt` or `recordedAt` after filtering via `withRoles()` still qualifies before `latestBy` (ADR 0167). Column-to-column comparisons, optional parameters (S26), and criteria under `or`/`not` do not qualify. Once `latestBy` runs without a qualifying bound—or on any `union`/`join` with a collapsed input, or a table declared `collapsed`—that clock stays `collapsed` regardless of downstream filters or annotations.

- **Standing propagation.** Preserved roles retain their `inferred` or `annotated` standing (§8). Combined roles (additive sum/difference, agreed `union` roles, and aggregate `measures`/`dimensions` sets) are marked `inferred` only when every constituent role is inferred (`roles().inferred`).

- **Drop reporting.** `roles().dropped` lists every role dropped along the chain: role name, column name (the dropped column if multi-column), 0-based verb index (matching the source map, §10), and a plain-text reason. Join chains follow the left input and union chains follow the first input; drops on right/secondary inputs appear on those frames' own `roles()`. Unadopted right-side join clocks and key roles are reported as dropped at the join. Replacing or retracting a role via `withRoles` (passing `false`, `{ enabled: false }` for dimensions, or `{ kind: "none" }` for measures) is an explicit declaration, not a drop; clearing a measure role via `{ kind: "none" }` leaves the column unroled so exploratory or diagnostic aggregations can bypass `E-ROLE` guards and records an `assumed` entry in `ledger()` (decision 0099).

- **`resample` roles (M2, L12/time, decision 0085).** `resample(every, { on, label }).agg(...)` produces schema `[on, ...by, ...measures]` without extra columns. `eventTime` becomes `on` and `validInterval` becomes `{ column: on, step: every, label }` (representing `[on, on + every)` if left-labelled or `[on - every, on)` if right-labelled), both annotated.
  - If the input had a `knownAt` column, it survives only if projected as a group key or as an unfiltered `max(knownAt)` measure (preserving any `offset` and `collapsed`), and drops otherwise. If the input had `recordedAt`, it survives similarly as a group key or `max(recordedAt)`, and drops otherwise.
  - If the input had `assumedLag`, it drops along with other roles tied to the old `eventTime`.
  - If the input had neither `knownAt` nor `assumedLag`, `knownAt` defaults to the bucket end: `{ column: on }` when right-labelled, or `{ column: on, offset: every }` when left-labelled (preserving `collapsed` if folded).
  - Downstream verbs (`select`, `rename`, `drop`, `assign`, `groupBy`, `union`, `withRoles`) propagate `validInterval.column` and clock `.offset` alongside the clock column. A `filter` or `last` bounds a clock only when `offset` is absent, and `join({ knownAt: "later" })` / `join({ recordedAt: "later" })` fail with `E-ROLE` if either side has an `offset`.

- **Dimensions and domains.** Columns passed through unchanged preserve their `dimension` role, domain, comment, and catalog origin (`rename` keeps them under the new name; `distinctValues`/`valueCounts` keep them on `value`; `groupBy` keeps them on bare group keys). Overwriting a column in `assign` resets its domain to its output type and clears its origin. `union` preserves closed domains (guaranteed by type) and preserves declared/observed domains only when both inputs share the same catalog origin. Outer joins add NULL to the domains of newly nullable columns. Outputs of `fn.*` and `sql` have open domains.

- **Identifier schemes (`identifiers`).** Declaring `[col, { scheme }]` names the numbering system a column holds (or `{ enabled: false }` in `withRoles` to retract an earlier declaration). An identifier scheme passes through `select`, unchanged `assign`, `rename`, `drop` (for retained columns), `nanToNull`, `cast`, and pass-through `groupBy` group keys, and drops with a `RoleDrop` when dropped, excluded by aggregation, overwritten by `.unbrand()`, or overwritten by arithmetic, string, or other computed transforms. `join` and `asofJoin` carry left and right schemes under output names, dropping a join key's scheme with a `RoleDrop` when both sides declare differing schemes (`full` join requires both sides to match on join keys); `union` retains a scheme only when all inputs declare the same scheme on that column. Comparing two column expressions with `eq`, `ne`, or `isIn` (unwrapping `cast` and `nanToNull`, stopping at `.unbrand()`), joining or asof-joining on keys, or unioning columns whose declared identifier schemes differ—or pairing a branded column with an unbranded column outside a `concordance: true` frame—raises `A-SCHEME-MISMATCH` in `advise()` (silent when intentionally cleared via `.unbrand()` or `{ enabled: false }`).

### 8.2 `checkCausal`

`checkCausal(frame, { asOf, recordedAsOf, granularity, vintagePolicy, allowLookahead })` returns `{ ok, granularity, assumptions, violations, opaque, text }` (decision 0191). Causality checking is opt-in: look-ahead queries (`shift(-1)`, forward `asofJoin`, whole-sample `over()`) always compile and run normally unless `expect(law.causal())` is asserted. Relative to declared roles, `checkCausal` verifies:
- no window frame looks ahead past the current row, and no ordered kernel reads forward;
- every joined input with `knownAt` satisfies $\text{right.knownAt} \le \text{left.asOf}$;
- under dual-clock `vintagePolicy: "strict"` (default when `recordedAt` is annotated, decision 0159), every joined input or deduplication (`latestBy`, `FINAL`) carrying annotated `recordedAt` also satisfies $\text{right.recordedAt} \le \text{left.recordedAsOf}$ (where `recordedAsOf` defaults to left's annotated `recordedAt` else `asOf`, or via `asofJoin({ recordedAt })` cutoff/pair guard or an upper-bound filter on `recordedAt`). Passing `vintagePolicy: "allowBackfill"` keeps `knownAt <= asOf` strictly enforced while permitting historical backfills with later `recordedAt`, recorded in `assumptions` and `ledger()`;
- every deduplication (`latestBy`, `FINAL`) is bounded by `asOf`;
- resampled buckets used as join or as-of keys join on bucket end or `knownAt`, not on bucket start label;
- no whole-sample aggregate feeds a row-level output—except same-timestamp cross-sectional `.over({ by })` windows (aggregates or ranking kernels `rank`/`denseRank`/`rowNumber` with any `orderBy`) whose `by` includes the frame's annotated `eventTime`, `knownAt`, or explicit `asOf` column under `granularity: "time"`, since every row in each partition shares the exact same timestamp and reads zero future rows (decision 0127);
- under `granularity: "sequence"`, time-range frames and same-timestamp cross-sectional `.over({ by })` aggregates or peer-grouping ranks are rejected in favor of row frames or `rowNumber()` over a total order, because they read same-timestamp peers (S17).

**Intentional look-ahead overrides (`allowLookahead`, decision 0099).** For hindsight, oracle, or counterfactual analysis (*"if I had known tomorrow's price, what would I have done differently?"*), callers can pass `allowLookahead: [...]` listing output columns that are explicitly permitted to depend on future rows:
- Forward taint tracking follows look-ahead origins from column expressions (`select`, `assign`, `agg` measures) and left-row-preserving joins (`left` `asofJoin` and `left` `m:1`/`1:1` `join`) through downstream expressions, renames, unions, and aggregations.
- Any output column in `allowLookahead` is exempted from look-ahead violations (and recorded in `assumptions`); intermediate tainted columns that feed only exempted outputs and are later dropped cause no violation.
- Any non-exempt output column that reads a look-ahead column is still reported as a violation. Row-selecting or partitioning operations—`filter`, `groupBy` keys, `resample` buckets, `latestBy`, `distinct`, `limit`/`limitBy` after sorting on a tainted column, and row-filtering or duplicating joins—affect all columns and cannot be exempted by column-level `allowLookahead` (use `expect(law.causal(), { assume: true })` for whole-frame hindsight overrides, or omit `law.causal()`).
- Opaque nodes (`fn.*`, `aggFn.*`, `sql`, `view`, `rawQuery`) remain listed in `opaque` regardless of `allowLookahead`.

`checkCausal` checks consistency against declared roles; it cannot verify whether those declarations are true of the underlying data, and it lists every opaque node it could not inspect. When an `eventTime` role is only `inferred` (not explicitly annotated via `withRoles` or covered by `asOf`), `checkCausal` continues to ignore it per §8.5 and includes an actionable hint in `.text` (and in missing-`eventTime` join violation messages, decision 0191).

### 8.3 Laws on frames and the ledger

Users can assert invariants on a frame, and the compiler tracks how strongly each invariant is backed:

| Law | Proved when | Runtime check |
| :-- | :-- | :-- |
| `law.unique(...keys)` | Keys cover the group keys of an underlying aggregation, `distinctValues`, `valueCounts`, `latestBy`, `limitBy(1, ...)`, or `distinct`, and no subsequent verb can duplicate rows | Duplicate-row count query |
| `law.notNull(...columns)` | Static column types are non-nullable or an upstream `filter()` statically enforces non-NULLness (`col.notNull()`, non-NULL comparisons/matches/`isIn`, decision 0179) | NULL-count query |
| `law.between(col, min, max, opts?)` | An upstream `filter()` statically narrows `col` within the numeric, bigint, decimal, `Date`/`Date32`, `DateTime`/`DateTime64`, or `String` bounds (including one-sided `min`-only / `max`-only bounds and `minExclusive`/`maxExclusive`); `CHECK` constraints are never proved | Parameterized range-violation count query (excludes NULL, fails on NaN) |
| `law.in(col, values)` | Static closed domain (`Enum`, `Bool`) or an upstream `filter()` statically narrows `col` to a subset of `values` (`values` accepts any non-empty `readonly LawInInput[]`, validated at runtime); `CHECK` constraints are never proved (decisions 0179, 0191) | Parameterized membership-violation count query (excludes NULL, fails on NaN) |
| `law.matches(col, pattern)` | An upstream `filter()` statically enforces `col.matches(pattern)` (or `str.match`); `CHECK` constraints are never proved | Parameterized RE2 match-violation count query (excludes NULL) |
| `law.causal(options?)` | `checkCausal(options)` passes (§8.2); when `allowLookahead` is non-empty or `vintagePolicy` is `"allowBackfill"`, those assumptions are also recorded as `assumed` ledger entries (decisions 0099, 0159) | — |

`frame.expect(law, options?)`, `frame.expect([law1, law2, ...], options?)`, and variadic `frame.expect(law1, law2, ..., options?)` (decision 0191) embed a single canonical `expect` node at that point in the plan (§3.1) (and `LocalFrame.expect` evaluates non-causal laws in memory). Shared and sealed plans retain it, downstream consumers must satisfy it, and subsequent verbs can rely on it (for example, asserting uniqueness mid-chain satisfies `E-ORDER` for a later window, §8.4):
- Default mode requires the law to be **proved** at compile time, or compilation fails with `E-LAW`.
- `{ check: true }` defers verification to one extra query at execution time, throwing `E-LAW` if the data violates the law.
- `{ assume: true }` records the law as **assumed** with no verification.

Every unproven reliance is recorded in a single **ledger**, readable offline via `frame.ledger()` and on results via `meta.ledger`:

| Verdict | Recorded entries |
| :-- | :-- |
| assumed | Annotated roles, retracted measure roles (`kind: "none"`), `assumedLag`, `vintagePolicy` (`"allowBackfill"`), `uniqueOrder`, `uniqueKeys`, `tieBreak: "unique"`, join `expect` without `validate`, `.as(type)`, `allowLookahead` exemptions on `law.causal()`, explicit modeling `assumptions` (`source: "model"`), and assumed laws |
| opaque | Every `fn`, `aggFn`, and `sql` node |
| checked | Laws and join validations verified by a runtime query on this execution |

An empty ledger means every guarantee in this specification holds without unverified assumptions. Static `typed<S>()` assertions are erased at runtime and never appear in the ledger (§3.1, §5.6).

### 8.4 Uniqueness evidence and total order

Four semantic rules (S1, S7, S10, S20) and law L7 share one definition of uniqueness evidence and total order.

**Uniqueness evidence.** A key set is considered *unique* on a frame if backed by one of the following verdicts (recorded in the ledger):

| Verdict | Source |
| :-- | :-- |
| proved | Keys cover the group keys of an underlying aggregation, `distinctValues`, `valueCounts`, `latestBy`, `limitBy(1, ...)`, or `distinct` (and ungrouped `agg()` or `limit(0|1)` proves the empty key set `[]`, backing scalar `subquery()`), and no later verb can duplicate rows (same proof rule as `law.unique`, §8.3). |
| checked | `expect(law.unique(...), { check: true })`; or join `validate: true` (for the right side's keys). |
| assumed | `expect(law.unique(...), { assume: true })`; annotated `tieBreakSeq` (for `(entityKeys, eventTime, tieBreakSeq)`); annotated `uniqueOrder` (for `(entityKeys, eventTime)`); annotated `uniqueKeys` (for `entityKeys`); `tieBreak: "unique"` on `asofJoin` (for join keys and time); or join `expect` of `1:1` or `m:1` (for the right side's keys). |

Inferred roles never qualify as uniqueness evidence (§8.5).

**Propagation through joins.** A join preserves left-side unique key sets whenever it cannot duplicate left rows: `semi`/`anti` joins, joins expecting `1:1`/`m:1`, joins with `validate: true` on the right side, and joins whose keys cover a unique key set on the right side (proved, checked, or assumed, including annotated roles). Under `nullsEqual: true`, NULL keys match each other, so only algebraically *proved* key sets count (since `groupBy`/`distinct` treat NULL as a single key per S5). Preserved uniqueness takes the weaker verdict of the two sides (for example, a left proved set joined against right assumed uniqueness becomes `assumed`, recording the right role in the ledger).

**Total order.** An order is *total* within a partition if the partition keys and order keys together cover a unique key set. This single definition governs L7, S1, S10, S20, and right-side uniqueness in S7.

**When uniqueness evidence is absent:**
- Order-dependent expressions fail with `E-ORDER` (S1).
- Row picks (`latestBy`, ASOF deduplication) append a deterministic fallback tie-break and raise `A-NONUNIQUE-ORDER` (S10); `argMax`/`argMin` record role assumptions when proved and raise `A-NONUNIQUE-ORDER` without altering SQL when unproved (decision 0163).
- Inner, left, and full joins raise `A-FANOUT` (S7).

### 8.5 Model inference

The catalog populates initial data-model facts via a closed set of deterministic rules so all implementations infer the same model and the Discovery suite can verify it (§14). Every inferred fact is marked `inferred` and supplies ergonomic defaults only—it never constitutes evidence for total order, `law.unique`, or `checkCausal`. These rules were validated against real catalogs and finalized in decision 0092 (`experiments/R1/`).

| Fact | Inferred from | Used for |
| :-- | :-- | :-- |
| closed domain | `Enum8`/`Enum16` labels, `Bool` (§4.2) | `E-VALUE`, UI controls |
| declared domain | Recognized `CHECK` constraint (§4.2) | `A-VALUE-OUTSIDE`, UI controls |
| `dimension` | Type is `Enum`, `Bool`, or `LowCardinality(...)`; or a loaded observation found ≤ 1,000 distinct values (§4.3) | UI controls, `observe`, `describe` |
| `eventTime` | The sole `Date`, `Date32`, `DateTime`, or `DateTime64` column referenced by the sorting key (bare or inside an expression); if none, the sole one referenced by the partition key. If two or more candidates exist, nothing is inferred. | Default `on` for `last` and `roll`; default `orderBy` |
| `entityKeys` | All sorting-key columns strictly preceding the first sorting-key entry that references `eventTime`, provided the list is non-empty and every entry is a plain column name | Default `by` for ordered windows (`cum`, `roll`) and `shift`/`diff`/`pctChange` (decision 0090) |
| `measure: additive` | Columns summed by `SummingMergeTree` (its explicit column list, or all non-key numeric columns if unspecified); `SimpleAggregateFunction(sum, T)` columns; sign column (`sign`) of `CollapsingMergeTree(sign)` / `VersionedCollapsingMergeTree(sign, ver)` (including `Replicated*` and `Shared*` variants, decision 0176) | `E-ROLE` checks, UI controls |
| `recordedAt` / `tieBreakSeq` | Version column (`ver`) of `ReplacingMergeTree(ver)` / `VersionedCollapsingMergeTree(sign, ver)` (including `Replicated*` and `Shared*` variants, decision 0176): temporal `ver` infers `recordedAt`; numeric `ver` infers `tieBreakSeq` when `eventTime` is present and distinct. Inferred facts remain defaults only and never count as causal or uniqueness evidence. | Default recording clock / tie-break metadata |
| `identifiers` | Single-prefix `CHECK match(col, '^prefix:...')` pattern (§4.2) -> `{ scheme: 'prefix' }` when unannotated; non-prefixed/general identifier schemes and `concordance` remain human declarations | Nominal branding, `A-SCHEME-MISMATCH` |
| `uniqueOrder`, `uniqueKeys`, `knownAt`, `validInterval`, `assumedLag`, `lateness`, `appendOnly`, `nonAdditive`, `ratio`, `snapshot`, `concordance` | Never inferred. Each is a semantic claim about the data that only a human author can make. | — |
| labels | Never inferred (ClickHouse has no foreign keys, §4.3) | — |

Any rule with multiple ambiguous candidates infers nothing. Whenever a verb fills a default option from an inferred role, the chosen column is written explicitly into the plan node. `info()` lists every inferred fact with its source (`FrameInfo.inferred` and `text`), and explicit annotations override inferred facts of the same kind.

---

## 9. Wire and transport

`Transport` is an interface with four implementations. Every layer above it operates offline against a catalog snapshot.

| Transport | Credential held by | Use |
| :-- | :-- | :-- |
| `direct` | Browser / client | Interactive consoles, internal tools, authenticated apps |
| `endpoint` | Browser / client (sealed queries only) | Public web pages (§12.2) |
| `gateway` | Application proxy | Multi-tenant deployments, billed compute, workloads quotas cannot safely bound |
| `mock` | None | Automated tests |

The remainder of this section specifies the `direct` transport.

### 9.1 Capability probe

At `connect()`, one batched metadata query (cached per endpoint and identity) probes:
- server version and time zone;
- for every setting `chdf` may want to adjust, its current value and whether this identity is permitted to change it;
- the mode and limit of every overflow setting (§9.5);
- availability of feature-gating ClickHouse functions;
- whether response headers are exposed to this browser origin (CORS);
- whether the deployment has multiple replicas.

**Probe observable behavior, not version numbers,** wherever possible.

| Capability | Probe | Fallback when absent |
| :-- | :-- | :-- |
| Framed responses | `framing_output_format` exists and is changeable | Exception tag scanning and polling |
| Exception tag | Exception tag header is present and readable | Structural block matching (§9.4) |
| Buffered row count | Summary header is present and readable | Row-count verification is skipped (§9.4 rule 7) |
| Uncompressed Arrow over HTTP compression | Both settings are changeable | Server default compression plus lazy decompression plug-in |
| Dictionary-encoded `LowCardinality` | Setting is changeable | Plain string columns |
| Overflow modes set to `throw` | Each setting is changeable | `meta.complete = "unknown"` whenever a finite limit could trigger |
| Server read-row guard | `max_rows_to_read` and `read_overflow_mode` are changeable | Pre-flight `EXPLAIN ESTIMATE` required (§11.1) |
| Server query cache | `use_query_cache` is changeable | Client-side cache only |
| Cancel on disconnect | Setting is enabled or changeable | Send `KILL QUERY` if permitted; otherwise report that the query may still be running |
| Null-safe join equality | Server support | `E-CAPABILITY` for `nullsEqual` |

`chdf.doctor()` prints this probe table for the active connection, including the reason for each fallback and the server profile settings that would unlock each capability. Overflow modes are reported individually rather than as a single boolean.

Two ClickHouse error-formatting settings (studied in E3) are omitted from the table because `chdf`'s failure detection does not depend on them (decision 0029): `http_write_exception_in_output_format` affects JSON formats only (never used for results, §9.3), and `send_progress_in_http_headers` causes buffered failures to return HTTP 200 with an exception-code header, which §9.4 inspects on every HTTP status regardless.

**Self-managed `readonly` levels (E4, decision 0103).** Measured across all 42 probed `system.settings` rows on ClickHouse `26.8.51.4` and `26.11.6.4`, `system.settings.readonly` matched live HTTP and SQL `SETTINGS` mutation acceptance with zero discrepancies: under `readonly = 0` and `readonly = 2`, all 42 settings report `readonly = 0` and accept overrides (with DDL blocked under `readonly = 2`); under `readonly = 1`, all 42 report `readonly = 1` and reject non-default overrides with `Code: 164 (READONLY)`. Across all three levels, `query_id`, typed `param_*` bindings, and `EXPLAIN ESTIMATE` succeed. Buffering is reported in `system.settings` as `http_wait_end_of_query` (not `wait_end_of_query`), while the HTTP query-string alias `wait_end_of_query=1` is accepted and buffers responses across all three levels on self-managed servers; `chdf` probes `http_wait_end_of_query` (falling back to `wait_end_of_query`) and sends `wait_end_of_query=1` when changeable so restricted ClickHouse Cloud profiles enforcing `Code: 164` remain safe. ClickHouse Cloud-specific profile overrides are tracked separately in #264 (decision 0075).

### 9.2 Requests

- **HTTP framing:** Requests use `POST` with SQL in the request body. `query_id`, settings, and `param_*` travel in the query string unless the encoded URL would exceed 4,096 bytes (verified against ClickHouse 26.8 and 26.11 in E10, decision 0104; safely below the 8 KB URL ceiling of common proxies and CDNs) or `paramsInBody: true` is set with bound parameters (§12.6, decision 0147), in which case everything (except a lightweight hoisted `query_id` parameter) moves into a multipart form body.
- **Parameter encoding:** Values are first encoded in ClickHouse's escaped text format (escaping backslash, tab, newline, carriage return, and NUL; encoding NULL as `\N` and escaping literal `\N` strings so they are not parsed as NULL), then percent-encoded. Elements inside `Array`, `Tuple`, and `Map` parameters are quoted internally prior to outer escaping.
- **Type validation:** Parameter type strings are validated against the type grammar before emitting `{name:Type}` placeholders (L8).
- **Transport hygiene:** Credentials travel in HTTP headers only; `redirect: "error"` is enforced (with an Edge/Workers `redirect: "manual"` fallback when `fetch` throws a redirect `TypeError`, still explicitly rejecting any `3xx` or `"opaqueredirect"` response with `E-NETWORK`); base URLs that already contain a query string are rejected.
- **Compression:** `chdf` does not set `Accept-Encoding` (forbidden in browsers) and instead enables server-side HTTP compression when changeable.
- **Timestamp validation:** Bound timestamps undergo a calendar round-trip check before transmission.
- **Traceability & request metadata (decisions 0134, 0146, 0169):** `log_comment` records `chdf:<planHash>` (appending optional `logComment` attribution as `chdf:<planHash> <logComment>`) when changeable, linking client plans to server query-log entries. Callers may supply `ExecOptions.queryId` (`[A-Za-z0-9._-]{1,120}`, retaining `-r<n>` retry suffixes) and W3C Trace Context `ExecOptions.traceparent` (`00-<32hex>-<16hex>-<2hex>` with non-zero trace and parent IDs, forwarded as the HTTP `traceparent` header to populate `system.opentelemetry_span_log`); neither `queryId` nor `traceparent` fragments `CacheKey` or in-flight deduplication. `ConnectOptions.database` sets the default database via the HTTP `database` query parameter and `X-ClickHouse-Database` header while `settings.database` remains blocked. Custom HTTP `headers` are validated against CRLF injection and merged underneath auth and `content-type` headers. Custom ClickHouse `settings` (probed alongside built-in settings on `connect()`) are gated strictly by the probed `changeable` map—except validated HTTP protocol/session parameters (`session_id`, `session_check`, `session_timeout`, `quota_key`, `role`), which are passed even when absent from `system.settings`—so `readonly = 1` profiles never fail with `Code: 164 (READONLY)` (L9), and included in `CacheKey.settings`.
- **Custom fetch, traceparent hook, & lifecycle observability (decisions 0146, 0174):** `ConnectOptions.fetch` overrides global `fetch` for direct HTTP requests (supporting `undici` pooling, mTLS/custom CAs, proxies, and HTTP instrumentation). `ConnectOptions.traceparent` accepts a default lowercase W3C Trace Context string or `() => string | undefined` factory invoked per async query attempt and validated via L8 (overridable by `ExecOptions.traceparent`). `ConnectOptions.onEvent` receives structured `QueryEvent` records (`"start" | "attempt" | "retry" | "headers" | "end" | "error" | "warning"`) carrying `queryId`, `planHash`, optional `operation`, `cache`, `codec`, 1-based `attempt`, `elapsedMs`, `headersMs`, `bodyMs`, `decodeMs`, `bytes`, `rows`, parsed `X-ClickHouse-Summary` `summary`, `httpStatus`, `delayMs`, `message`, and `error`. Query events fire on async executions (including `values()`/`describe()` cache hits and runtime `check` queries, excluding normal initial `connect()` probing/introspection except configuration warnings such as `{ token }` + `cache: { persistent: true }` without `cache.identity`), and synchronous observer exceptions are caught and ignored.
- **Bounded retries, `retryOn`, buffered mid-body retries & 401 token refresh (decisions 0134, 0146, 0174):** Idempotent read-only `probe()` and `execute()` requests retry transient pre-header failures (network/fetch errors, per-attempt `headerTimeout` expiries while total `timeout` permits, and HTTP `429`/`502`/`503`/`504`) as well as mid-body `E-STREAM-TRUNCATED` failures on idempotent buffered (`small: true` and `probe()`) queries with bounded exponential backoff and full jitter (`retry`, default `{ maxAttempts: 3, baseDelayMs: 150, maxDelayMs: 2000 }`, optionally gated by `retryOn(error, attempt)` and overridable per query via `ExecOptions.retry`; pass `false` to disable), respecting `Retry-After` headers clamped to `maxDelayMs` and waking immediately on `AbortSignal`. When `{ auth: { token } }` is configured, an HTTP `401` triggers **at most one** immediate retry invoking `token({ forceRefresh: true })` (never retrying static `basic`/`headers` credentials or looping on a second `401`). Token providers SHOULD implement single-flight deduplication so concurrent `401` responses share one upstream token refresh. Requests never retry unbuffered/non-`small` queries after response headers are accepted, or on `400`/`403`/`404`/`500`, ClickHouse SQL/budget/auth exceptions, or aborts.
- **Negotiated Arrow wire compression (decision 0174):** `ConnectOptions.arrowCompression` (`"auto" | "zstd" | "lz4" | "none"`, default `"none"`) negotiates `output_format_arrow_compression_method` against the server's `system.settings` mutability (`"lz4"` maps to ClickHouse wire value `"lz4_frame"` and `"zstd"` maps to `"zstd"`; `"auto"` prefers `"zstd"`, then `"lz4"`, then `"none"` when Arrow codec compression is available and the setting is changeable, while respecting locked `readonly = 1` server compression values).

### 9.3 Codecs and the transport projection

**Arrow (`FORMAT ArrowStream`)** is the primary data codec. Importing `chdf` registers `chdf/arrow` automatically (decision 0097); `chdf/sealed` stays Arrow-free by default and opts into `ArrowStream` by importing `chdf/arrow`. When changeable, `chdf` disables Arrow-internal compression, enables HTTP-level compression, and requests dictionary output for `LowCardinality` columns. Otherwise `chdf` accepts server defaults and decodes LZ4-compressed batches with its built-in LZ4 Frame decoder.

`chdf/arrow` uses Flechette (decision 0029), whose reader is one-fifth the bundle size of `apache-arrow` and decodes 2–3× faster (E2). `chdf/arrow` adds two features Flechette omits: explicit IPC stream end-of-stream framing verification (§9.4 rule 6), and per-batch UTF-8 string decoding (decoding an entire batch in one call and slicing substrings, yielding a 2.4–2.9× speedup in Chromium, E2).

**RowBinary (`RowBinaryWithNamesAndTypes`)** is the fallback codec (decision 0029, closing O-2). It handles metadata requests, `chdf/sealed` apps that omit `chdf/arrow`, and servers whose Arrow compression cannot be changed to a supported codec, with its 1.5 kB gzip decoder built into core and `chdf/sealed`. JSON is not a supported result codec. Benchmarks (E2, decision 0011) showed that RowBinary carries every type in the table below losslessly without casts (unlike JSON, which requires casting 64-bit integers and decimals), reads $10^6$ mixed rows in 40% of JSON's time and one-seventh of its peak Node memory from half the payload size, and avoids JSON settings that turn server exceptions into data rows (E3). Fallback RowBinary responses are always buffered rather than streamed (§9.4 rule 7).

**Transport projection** is the final compiler pass (§10) and the only place generated SQL may differ across codecs (`sql()` exposes both semantic `sql` and codec-specific `wireSql`). Without JSON, no numeric casts are needed; the pass only casts opaque types to a documented text form across all codecs. Under RowBinary, plans with no opaque columns have `wireSql === sql`.

| Type | Arrow | RowBinary |
| :-- | :-- | :-- |
| integers up to 32 bits | native | native |
| floats | native | native |
| `Int64`, `UInt64`, wider integers | native where supported by Arrow | native |
| `Decimal` | native | native scaled integer |
| `DateTime64` | native | native ticks |
| opaque types | cast to documented text form | cast to documented text form |

Experiment E2 (decision 0011) verified all 41 types in the RowBinary column losslessly on ClickHouse 26.11 without casts. `row_binary` is verified cell-for-cell against Arrow under L4's differential suite (§14). The `json_compact` literal remains in `Codec` temporarily until the compiler stops referencing it, but no transport requests it and L4 excludes it (decision 0029).

### 9.4 Failure detection

All transport failures surface as structured `ChdfError` instances carrying `code`, optional `httpStatus`, and `retryable` metadata (decision 0134): `AbortSignal` cancellations and latest-wins slot supersessions throw `E-ABORTED` (`retryable: false`); pre-header network failures and `headerTimeout` / total `timeout` expiries throw `E-NETWORK` (`retryable: true`). A response is accepted as valid only if it passes all seven rules below in order (decision 0029):

1. **Rejected body read:** If reading the response body throws (connection reset, incomplete chunked transfer, decompression failure), the query fails with `E-STREAM-TRUNCATED` (`retryable: true`)—unless aborted by the caller (`E-ABORTED`), or unless bytes already received contain a ClickHouse exception identified by rule 3, 4, or 5, in which case it throws `E-SERVER`.
2. **Idle timeout:** If no response bytes arrive for 30 seconds (configurable via connection `idleTimeout`), the request aborts and throws `E-STREAM-TRUNCATED` (`retryable: true`). The timer starts after response headers arrive and resets on each chunk; pre-header wait and total wall-clock caps are configured via optional `headerTimeout` and `timeout` (`E-NETWORK`), alongside query budgets and `AbortSignal`.
3. **HTTP status and exception-code header:** Any status $\ge 400$, or the presence of an exception-code header on *any* status (including HTTP 200), throws `E-SERVER` with `httpStatus` (when $\ge 400$) and `retryable` (`true` for HTTP `429`/`502`/`503`/`504`, `false` for `400`/`401`/`403`/`404`/`500` and ClickHouse SQL/auth/readonly/memory/budget errors). The error code is read from the header if readable, or parsed from the body (without assuming the body starts with exception text, since compressed responses may prefix data before appending the exception).
4. **Framed protocol:** An `exception` packet throws `E-SERVER`. Successful streams must terminate with a final `progress` packet whose row count matches rows received; otherwise `E-STREAM-TRUNCATED`.
5. **Tag mode:** Scans the stream for ClickHouse's exception block and verifies its length line (using the tag header if readable, or structural matching otherwise). Any detected block throws `E-SERVER` with its code and message.
6. **Format-level framing:** Streams that do not terminate cleanly according to their format throw `E-STREAM-TRUNCATED`. For `ArrowStream`, `chdf` walks IPC message boundaries directly and requires the end-of-stream marker as the final payload bytes (neither Flechette nor `apache-arrow` verifies this marker, causing silent truncation on mid-stream cuts in E2). For RowBinary, cuts mid-row fail here while cuts between rows are caught by rule 7.
7. **Buffered responses and RowBinary row-count verification:** Small terminals (`scalar`, small `head`, metadata) and all RowBinary results send `wait_end_of_query=1` whenever `http_wait_end_of_query` (or fallback `wait_end_of_query`) is changeable (E4, decision 0103; omitting it on locked profiles keeps restricted ClickHouse Cloud profiles safe). ClickHouse buffers the complete response before sending headers, ensuring server errors return proper HTTP error statuses (rule 3) and accurate `result_rows` summary headers. RowBinary and naturally completed `stream()` reads verify received rows against `result_rows` when buffered or positive and readable (throwing `E-STREAM-TRUNCATED` on mismatch); if unbuffered with pre-body `result_rows = 0` or if CORS blocks the summary header (§9.1), this count comparison is skipped.

**Arrow end-of-stream marker limitations** (decision 0029, closing O-10). Over HTTP, failed ClickHouse queries never emit the Arrow EOS marker (E3: 86 of 86 failures across 26.8 and 26.11), so its absence reliably signals failure. However, its presence alone is not proof of completeness: embedded ClickHouse file output can emit the marker on failure (E2), and queries truncated by `break` overflow modes can carry it (E3, handled by §9.5). Conversely, on 26.8 a query cut by `max_execution_time` with `break` omits the marker despite reporting success (26.11 emits it), so rule 6 safely throws `E-STREAM-TRUNCATED`.

**Streaming support.** Only Arrow responses (raw or framed) stream incrementally. Fallback RowBinary results are always buffered by the server via `wait_end_of_query=1`, so `stream()` yields RowBinary batches only after query completion (E3 measured ~0.2 s header latency for 73 MB buffered vs. milliseconds streamed). This satisfies §15's "restrict streaming" contingency.

**Out of scope: in-transit corruption.** Detecting bit flips or dropped/duplicated messages in transit is the responsibility of TLS, not application framing. A flipped bit preserving framing and row count—or a dropped/duplicated Arrow IPC message on an unbuffered stream—passes rules 1–7 (E3 over plaintext HTTP: 29–50 cells per codec). HTTP gzip checksums are verified by Node but not by Chromium. TLS protects end-to-end integrity except across TLS-terminating proxies.

**Known Node.js runtime bug.** Node's built-in `fetch` (undici 6.29.1 in Node 22.23.5) crashes with an uncaught internal assertion error when a 4–5 MB gzip response terminates mid-stream (E3: 6 of 6 cases). Library code cannot catch this; Chromium cleanly rejects the stream read.

The wire conformance suite injects mid-stream faults across every tier and asserts that every covered fault is caught, while explicitly categorizing the in-transit corruption cases above as accepted (§14).

**M0 failure-injection summary** (E3, decision 0015, ClickHouse 26.8 and 26.11). When ClickHouse fails after sending rows, it returns HTTP 200 without an exception header, appends the exception block, and drops the final HTTP chunk (causing `fetch` to reject in Node and Chromium and leaving `ArrowStream` without its EOS marker). Framed mode ends cleanly with an `exception` packet, and `wait_end_of_query=1` returns a true HTTP error. Running the original pre-decision-0029 steps against 4,438 injected faults revealed missing coverage for rejected reads, stalled streams, and RowBinary row-boundary cuts—directly motivating rules 1, 2, and 7.

### 9.5 Completeness (L6)

`meta.complete` reports:
- `false` when the `LIMIT n + 1` truncation sentinel row was returned;
- `"unknown"` when any finite server overflow mode that `chdf` could not override to `throw` is configured to return partial results (result, read, leaf read, timeout, group-by including `any`, sort, join, distinct, set, or transfer);
- `true` otherwise.

`show()` highlights any non-`true` completeness value prominently.

The `LIMIT n + 1` sentinel is added only by the `head` and `collect({ maxRows })` terminals—never by `sql()`—so external clients executing a `CompiledQuery` receive exact plan rows.

### 9.6 Progress and cancellation

| Tier | Source | Label shown |
| :-- | :-- | :-- |
| Framed | `progress` packets in the response stream | "server" |
| Polled | `system.processes` queried by `query_id` across replicas where permitted | "polled" |
| Client | Elapsed wall time and rows received | "client" |

Because framed mode base64-encodes binary payloads, it is intended for interactive queries with modest result sizes; bulk `stream()` and `toArrow()` use raw `ArrowStream`. Experiment E10 (decision 0104, closing O-9) measured the crossover at **~1 MB raw payload (~50,000 rows)**: up to 122 KB (5,000 rows), framing adds ≤3 ms while delivering in-band progress and exception packets; from 1.2 MB upward, base64 framing adds +33–34% wire bytes and increases total transfer+decode time by 1.5–2.8×.

Passing an `AbortSignal`, superseding a latest-wins slot, hitting a timeout, or breaking early out of `stream()` aborts the HTTP request and cancels any open stream reader (decision 0134). When `cancel_http_readonly_queries_on_client_close` is changeable, `chdf` enables it (`cancel: "on-disconnect"`). When `capabilities.cancel === "kill-query"`, `chdf` issues a best-effort parameterized `KILL QUERY WHERE query_id = {qid:String} ASYNC` (L8) on abort.

### 9.7 Scheduling and threads

- A connection executes at most 4 concurrent queries **[HYP]**, deduplicates in-flight requests sharing a cache key (§11.2), and supports named latest-wins request slots.
- Worker thread offloading is chosen by codec rather than payload size. Uncompressed Arrow is framed and opened on the calling thread because Arrow decoding creates zero-copy views ($10^6$ rows × 16 columns open in 4–11 ms, decision 0011; materializing JS strings happens lazily on access). Decompression runs in a worker thread. RowBinary decodes in a single linear pass; worker offloading for large RowBinary payloads is undecided.
- Result buffers follow single-ownership move semantics: tables on one thread share buffers read-only, while `table.detach()` transfers buffer ownership to the caller without copying and invalidates the table (any subsequent access throws `E-DETACHED`).

---

## 10. Compiler

Compilation runs five fixed passes in sequence (L13):

1. **Bind and type.** Resolves identifiers against the catalog; applies parameter bindings (removing criteria that reference omitted optional parameters per S26, and converting relative times into parameters—bound if `now` is given, or listed in `relative` otherwise per §11.3); infers untyped `param` types and domains from paired columns (S25); validates literals (S23); runs type inference, `reductions.json` checks, total-order verification (L7, §8.4), role propagation (L12), and law evaluation (§8.3). Pass 1 only binds constructs with implemented lowerings; a plan combining an unimplemented node with another error reports `E-CAPABILITY` until all lowerings are implemented.

2. **Result-preserving rewrites (L3).** Prunes unreferenced columns (`SELECT *` is never emitted); pushes eligible predicates into join inputs and (as widened scan predicates only, S18) below windows; lowers filter-only joins to semi-joins.
   - A filter predicate above a join that references only one side pushes into that side (into the left side for any join kind, and into the right side of an inner join using the right side's original names; right-side predicates above a left join stay above because unmatched rows become NULL).
   - Predicates that can throw overflow errors (S13) push down only when every row evaluated below would also be evaluated above (for instance, into the left side of a left join, which preserves all left rows).
   - Rewritten nodes retain source-map pointers to their original plan positions.

3. **Lowering.** Translates plan nodes into setting-independent ClickHouse SQL (reductions, decimal promotion, join sentinels, ASOF deduplication, shared named windows, and optional-parameter presence flags):
   - **No dropped arguments & linear text size (L13):** Lowerings never discard arguments even when Pass 1 knows the result statically. Operators that read an operand more than once wrap it in `arrayMap((_chdf_x, _chdf_y) -> …, [a], [b])[1]` so each subexpression emits once and nested expressions grow linearly. Multi-aggregate decimal reductions (`mean`, `wavg`) repeat their argument within Pass 4's staging bound. Internal guard disjunctions emit `or(…)`, reserving infix `OR` and `AND` for user predicates and presence flags.
   - **Typed numeric constants:** Constants whose type matters (decimal scales, integer fallback `0`/`1`) emit as `toUInt8(n)` rather than bare literals (leaving bare literals only where types do not matter, such as `nullIf`, `round` digits, indices, float math, and post-aggregation defaults). This prevents a legacy-analyzer quirk where bare literals in aggregate arguments or `GROUP BY` keys inherit conflicting signed types from `WHERE` parameters (decision 0045, experiment E20).
   - **Null tests & empty `isIn` lists:** `isNull()` on a known non-nullable scalar emits `(toNullable(x) IS NULL)` (`notNull()` negates it), whereas nullable, unknown-type, array, map, and tuple expressions emit `(x IS NULL)`. Empty literal `isIn([])` lists emit as a compiler-generated empty array parameter `{_chdf_pN:Array(T)}` using the same form as bound lists (S27)—never bare `false` (empty lists on untyped arguments throw `E-INTERNAL`). These avoid constant-folding and `compile_expressions` bugs in ClickHouse 26.8 (decision 0040, experiment E18).
   - **Enum comparison literals & shared literal parameters:** Equal compiler-generated literal parameters of the same type and canonical value share a single `_chdf_pN` slot within a compiled query, deterministically numbered by first appearance (L15). Enum literals inside `=`, `!=`, and `IN` comparisons (and empty `IN` lists against an Enum column) emit as `String` (or `Array(String)`) parameters instead of repeating the full `Enum8`/`Enum16` type list—measured to keep identical MergeTree primary-key index pruning on ClickHouse 26.8 and 26.11—while projections, `fillNull`, `when`, `arr.contains`, and user `param()` slots retain their typed `Enum` parameter so result types never widen to `String` (decision 0110).
   - **Dictionary lookups (`dictGet`, decision 0111):** Resolved dictionary (`database.name`) and attribute names emit as bound `{_chdf_pN:String}` parameters (L8, L9) into `dictGet`, `dictGetOrNull` (`orNull: true`), or `dictGetOrDefault` (`default`), with multi-key lookups wrapped in `tuple(...)`. Whenever any key expression is nullable, lowering guards it with `if(isNull(...), CAST(NULL, 'Nullable(T)'), ...)` (using single-evaluation `arrayMap` for non-trivial expressions per L13) and passes `assumeNotNull(...)` into the dictionary call, avoiding ClickHouse Code 349 (cannot insert NULL in ordinary column) on 26.8 `dictGetOrNull` and on 26.8/26.11 composite nullable keys.
   - **Optional-parameter presence flags (S26):** Criteria referencing unbound optional parameters emit behind per-parameter `{_chdf_set_p:UInt8}` flags so ClickHouse performs identical omission and partition pruning using four exact patterns (decisions 0030, 0032):
     - In an AND context (top-level `filter`, reduction `.where`, join `where`), a criterion emits `(flag = 0 OR <criterion>)`; in an OR context, `(flag = 1 AND <criterion>)`. Multi-parameter criteria nest both flags.
     - An `or` in an AND context whose operands can *all* be omitted emits `(<all omitted> OR (<the or>))` (e.g., `((a = 0 AND b = 0) OR (…))`), with each operand emitted in OR context.
     - An `and` in an OR context whose operands can *all* be omitted emits `(<at least one present> AND (<the and>))` (e.g., `((a = 1 OR b = 1) AND (…))`), with each operand emitted in AND context.
     - **No flag is ever emitted inside `NOT`.** De Morgan's laws push `not` down onto criteria (`(flag = 0 OR (NOT <criterion>))` in AND context; `(flag = 1 AND (NOT <criterion>))` in OR context), because ClickHouse fails to prune primary-key marks through `NOT (1 AND <criterion>)` (experiment E14). `not` over criteria without optional parameters emits directly.
   - **Flag defaults & empirical verification:** Callers always bind each presence flag and a type-appropriate zero value for omitted parameters (`0`, `false`, `""`, nil UUID, `0.0.0.0`, `::`, `[]`, `1970-01-01`, epoch instant, or lowest-numbered Enum label), because ClickHouse rejects unset `{param}` placeholders (`UNKNOWN_QUERY_PARAMETER`). Live terminals never need flags because Pass 1 strips unbound optional parameters directly. Experiments E8, E12, and E14 (decisions 0018, 0030, 0032) verified exact mark/granule pruning on 26.8, 26.11, and ClickHouse Cloud (note that ClickHouse's `optimize_redundant_comparisons` cannot collapse paired comparisons hidden behind flags, #136). Guarded forms are finalized for `direct`; `seal` rejects guarded predicates on `views`/`handlers` until measured there (§12.2), and `endpoints` / `createSealedHandler()` emit and execute single-route presence flags while hosted ClickHouse Cloud managed Query Endpoint probes continue additively in #264 (O-23, decisions 0075, 0149).

4. **Staging.** Combines verbs into the fewest `SELECT` stages SQL evaluation order permits (`WHERE` → `GROUP BY` → `HAVING` → projection → `DISTINCT` → `ORDER BY` → `LIMIT`). A verb merges into the current stage if SQL evaluates it strictly after everything already in that stage; otherwise the stage closes and a new outer `SELECT` wraps it:
   - `filter` merges into a stage with no `DISTINCT` or `LIMIT` (in `WHERE` before grouping, or `HAVING` after grouping)—except after an ungrouped `agg()`, where it opens a new stage to prevent ClickHouse 26.8 from mis-evaluating constant `HAVING` filters before empty aggregation (experiment E16).
   - Projections (`select`, `assign`, `drop`, `rename`) merge into any stage without `DISTINCT` (including after `ORDER BY` or `LIMIT`), except after an ungrouped `agg()` where at least one raw reduction measure must remain projected so the stage stays an aggregation (§17).
   - `groupBy().agg()` / `agg()` and `distinct` merge only into stages without existing `GROUP BY`, `DISTINCT`, `ORDER BY`, or `LIMIT`.
   - `sortBy` merges into stages without `LIMIT` (replacing any earlier sort whose tie order is unobservable, S1–S2), and merges after `DISTINCT` only when all outputs are scalars (preventing ClickHouse from altering float-container distinct equality under `ORDER BY`, S5).
   - `limit` merges into stages without an existing `LIMIT`.
   - When an order-preserving verb (`filter`, `select`, `assign`, `drop`, `rename`, `limit`, or a window projection) opens a new stage above a stage with `ORDER BY`, the sort keys propagate as hidden columns and re-emit as the outer stage's `ORDER BY`, preserving §5.2 ordering across stage boundaries (decision 0091). Pinned in `test/engine.test.ts` on a 4-part `MergeTree` table (4,000 rows sorted by hash key) under single-threaded and 8-thread execution across both baseline and latest servers (#161, decision 0114).
   - Stages also split whenever required by alias hygiene (below), windows over windows, filters on window results, or joins after aggregation.

5. **Transport projection** (§9.3).

**Kernel verification.** Everything outside the kernel is untrusted (§3.5). The kernel validates every plan entering compilation (after sugar and pack expansion) and re-validates it after Pass 2. Post-Pass-2 verification confirms that output schema, roles, parameters, and the ledger remain identical (ignoring verb index shifts caused by rewrites). Any discrepancy or invalid rewritten plan throws `E-INTERNAL` (a compiler bug, never a user error). Source-map entries always reference the original plan positions, and `planHash` and the ledger reflect the plan as written. `sql({ rewrites: false })` skips Pass 2 only (preserving bindings, omissions, and relative times); `verify: "differential"` runs both to test L3.

**Alias hygiene.** ClickHouse substitutes output aliases for identically named input columns across query clauses, with subtle variations across analyzer modes and `prefer_column_name_to_alias`. To prevent output aliases from ever shadowing input columns (O-3, closed by decisions 0039 and 0042):
- **Never reference output aliases within a stage.** Every column reference in `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, and other projection outputs refers exclusively to stage-alias-qualified input columns, inlining any expression computed in the same stage. Output aliases serve solely as output names.
- **Internal names for inner stages.** Any stage read by an outer stage names its outputs positionally (`_chdf_a0` in one stage, `_chdf_b0` in the next); only the outermost `SELECT` emits user-visible column names.
- **Shadowing guard on leaf stages.** On a single stage reading a base table directly, a computed output may reuse an input column's name that another clause in the same stage reads only if the computed output's own SQL reads that input column; otherwise the compiler opens a new stage with internal input names (preventing legacy-analyzer error 47, experiment E15). Similarly, if a base table declares any column whose name is not a plain identifier `[A-Za-z_][A-Za-z0-9_]*` or matches `NULL`, `true`, `false`, `nan`, or `inf` (case-insensitively), the scan isolates into its own inner stage mapping columns to internal names (preventing constant-filter name collisions, experiment E16).
- **Bounded inlining (L13).** Input columns always inline. Computed expressions inline only while their fully expanded form has ≤ 16 AST nodes (preventing exponential SQL growth, including S5 float wrappers which reference their argument 3 times). Columns referencing optional parameters behind presence flags are never inlined into expressions that could place them under `NOT` (Pass 3). Whenever inlining is disallowed, the stage closes and the outer stage references the column by its internal alias. `GROUP BY` and `ORDER BY` keys never emit bare integer literals (which ClickHouse interprets as positional column indices).

These rules rest on two invariants verified across both analyzers and both values of `prefer_column_name_to_alias` on 26.8, 26.11, and embedded ClickHouse (decision 0039, experiment E15): qualified input columns are never captured by same-named output aliases, and input columns are never hidden when every same-named output reads them (or nothing else reads them). Gating fixtures in `test/engine.test.ts` include:
- `filter(price > 10).assign({ price: price * 2 })`
- `agg({ qty: qty.sum(), px: price.wavg(qty) })`

**Reserved names.** All compiler-generated identifiers start with `_chdf_` (internal stage aliases, `_chdf_seen` sentinels, presence flags, relative-time parameters, and `_chdf_x`/`_chdf_y` lambda variables). Any user-written column, alias, or parameter starting with `_chdf_` fails with `E-NAME`, preventing collisions even on dynamic (`untyped`) frames.

**Source map.** Every character of `sql` (not `wireSql`) maps back to a plan node via `sql().map`. Each entry gives a JSON path from `root` to a plan or expression node, the 0-based verb index (scan = 0), and a half-open character range in `sql`. Entries are strictly nested or disjoint: the innermost entry at any character identifies the originating predicate, projection output, sort key, limit, scan, or inlined definition. Server exceptions carrying a character offset map directly back to the responsible verb.

---

## 11. Cost guard and cache

### 11.1 Cost guard

- **`advise()`** performs offline static linting: missing filters on leading sorting-key columns, sorting keys wrapped in non-monotonic functions, unbounded string scans, exact distinct/quantile over large row estimates, unfiltered right join inputs, `FINAL` on large tables, S7 join fan-out, repeated CTE/self-join scans (`A-CTE-RESCAN`), large/unpartitioned `ewm` (`A-EWM-LARGE`), and redundant `LowCardinality` key comparisons (`A-LC-REDUNDANT-KEY`).
- **Guard modes (`budget.guardMode`):**
  - `"auto"` (default): uses the server-side row guard when the capability probe confirms `max_rows_to_read` and `read_overflow_mode = 'throw'` are changeable, and falls back to `"preflight"` otherwise.
  - `"preflight"`: runs `EXPLAIN ESTIMATE` on the compiled query *with its parameters* (unless a cached estimate exists for the same plan and parameter bucket). If estimated rows exceed `budget.maxScanRows`, throws `E-BUDGET` naming the helpful sorting-key columns.
  - `"server"`: skips pre-flight queries, sets `max_rows_to_read = budget.maxScanRows` when changeable (saving a round trip on interactive queries), and relies on the server profile otherwise. Offline `advise()` enriches any server read-limit exception **[HYP M3]**.
- **Scope of estimates:** Estimates cover rows scanned from MergeTree tables. Join fan-out, sort memory, and aggregation size are bounded by server overflow settings rather than `EXPLAIN ESTIMATE`.
- **Advisory vs. hard enforcement:** Client cost guards are a safety courtesy; hard enforcement belongs to the ClickHouse server profile (read, timeout, and result limits set to `throw`).
- **Unestimatable sources** obey `budget.onUnknown: "allow" | "confirm" | "deny"`.
- **Discovery bounds:** `values`, `describe`, and `observe` enforce `budget.discoveryRows` and report completeness (§4.5); passing `scan: "full"` puts them under the regular cost guard. Automatic observation additionally caps at `budget.discoveryTables` tables.
- **Console pruning view:** Uses `EXPLAIN indexes = 1`. From ClickHouse 25.9 onward, its output is accurate only with `use_query_condition_cache = 0` and `use_skip_indexes_on_data_read = 0`; when those settings cannot be changed, the console states this limitation.

### 11.2 Cache tiers

| Tier | Default | Notes |
| :-- | :-- | :-- |
| In-flight deduplication | On | Shares concurrent identical requests |
| In-memory LRU (byte-bounded) | On | Per connection |
| Persistent (OPFS) | **Off** | Persists results locally; opt-in only, cleared on `disconnect()` and identity changes (`{ token }` auth requires explicit `cache.identity` to persist across reloads, and omits OPFS with an explicit `onEvent` / `doctor()` warning otherwise; decisions 0141, 0174) |
| Server query cache | Via `.cached(ttl)` | Per server process and per user; cache hits vary across replicas |

**Cache key:** Includes `planHash`, bound parameter values, endpoint URL, user identity, canonicalized custom HTTP headers, `catalogVersion`, result-affecting settings, and compiler version. Different identities never share cache entries. `planHash` alone is insufficient because inline tables and bound parameters live outside the plan.

Discovery queries (`values`, `describe`) use the same cache tiers and key structure, guaranteeing that users under different row policies never see each other's value lists. Schema (`schema()`) and preflight `estimate` metadata use bounded per-connection LRU+TTL caches (256 entries; 5m schema / 60s estimate TTLs). Both `Connection` and `SealedClient` expose `cache` (`CacheHandle`: `stats()`, `invalidate(predicate?)`, `clear()`) and honor per-query `ExecOptions.cache` (`"default" | "bypass" | "refresh" | false`), while detaching any cached `Table` immediately subtracts its byte footprint from the in-memory cache (decision 0174).

### 11.3 Time quantisation

Relative time filters (`last("1h")`, `ago("1h")`, `agoDate("7d", { tz? })`, `now()`) remain symbolic plan nodes resolved to bound parameters at compile or execution time. Compiled SQL never calls ClickHouse's server-side `now()`, keeping permalinks and sealed queries genuinely relative:

- **Generated parameters:** Relative timestamps emit as compiler-owned parameters: `_chdf_now` for zero offset (`now()`), and `_chdf_ago0`, `_chdf_ago1`, … for each distinct duration in first-encounter order. All bind as `DateTime64(9, 'UTC')` regardless of the compared column's precision or zone (S15), preserving nanosecond accuracy without rounding while keeping primary-key pruning intact (decision 0068). Relative durations must be fixed time lengths (never calendar months or years), so time zones never affect them.
- **Resolution:** `sql({ now })` accepts an instant with a zone designator (S15), snaps it to the plan's quantization grid (if any), and binds every relative parameter as `now - duration` (populating `params`, emptying `relative`, and setting `asOf` in UTC `Z` format). When `now` is omitted, unresolved relative parameters are listed in `relative` with their name, type, and offset duration so an external runner can bind them on the same grid. Resolving a timestamp prior to 1677 (below `DateTime64` range) throws `E-TYPE`.
- **On `Date` columns:** `last(d, { on, tz })` on a `Date` selects calendar dates whose start instant (00:00 in `tz`, UTC by default, decision 0069) falls in `[now − d, now)`. It lowers to comparisons against two date-typed relative parameters (`date` in the plan)—the earliest date in `tz` starting at or after each bound—preserving sorting-key pruning. Passing `tz` to `last()` on a timestamp column throws `E-TYPE` because instants are zone-independent.
- **Cache quantization grid:** With `.cached(ttl)`, `now` snaps downward to multiples of $\min(\text{ttl}, \text{bucket step})$ from the Unix epoch unless an explicit `quantize` grid is provided. The grid is computed when finalizing the plan (`toIR()`, `sql()`, or a terminal) and stored in `Plan.quantize` (explicit `quantize`, else `min(ttl, outermost fixed resample step)`, else `ttl`), so plans with equal hashes always select identical rows. Uncached frames perform no quantization.
- **`last(back)` expansion:** Expands to `inRange(ago(back), now())` ($\text{now} - \text{back} \le t < \text{now}$, S15, S26) with no dedicated plan node (`ago()` rejects zero duration; use `now()` directly for zero offset, decision 0107). Canonical source writes zero-offset relative times as `now()` (or `now(date: '...')` for relative dates). Half-open bounds align cleanly with left-closed buckets (S16): `last("1d")` with `resample("1h")` yields 24 complete buckets, and results as of $T$ exclude rows stamped at or after $T$. Omitting `on` uses the frame's `eventTime` role (failing with `E-TYPE` if absent, §8.5).
- `meta.asOf` records the resolved timestamp used for execution.

### 11.4 Partial reuse by time bucket

Splitting a time-range query across cached time buckets is permitted only when the plan is **bucket-decomposable**:
- the root is a `resample` aggregation or a row-wise filter/projection;
- no downstream operator crosses bucket boundaries (no windows, global aggregates, `limit`, top-N, or cross-bucket `distinct`);
- cache buckets are an integer multiple of the resample step, aligned in the same time zone.

A time bucket is treated as **closed** (immutably cacheable) only when the source table is annotated `appendOnly` and $\text{now} - \text{bucketEnd} \ge \text{lateness}$. Deduplicating engines, mutable tables, and unannotated tables receive whole-result TTL caching only.

---

## 12. Security

### 12.1 Threat model

| Deployment | Who holds credentials | Security boundary |
| :-- | :-- | :-- |
| Console or internal tool | The end user | User's own ClickHouse grants and quotas |
| Authenticated app | Each user (short-lived token) | Row policies, grants, quotas, and read-only profile |
| Public web page | Anyone on the internet | Strictly what ClickHouse enforces for that public identity |
| Any deployment behind a gateway | Application proxy | Proxy enforcement plus backing ClickHouse profile |

Two principles govern all deployments:
- **Any credential shipped to a browser is public.** On a public page, ClickHouse itself must restrict that credential so every query it can legally execute is safe.
- **Scope and shape are separate controls.** Grants, views, and row policies restrict *which rows* are accessible; quotas and limits bound *compute cost*; only a shape-locked endpoint accepting parameters (not arbitrary SQL) restricts *what computations* can run.

### 12.2 `chdf seal`

`seal` evaluates exported parameterized frames and factory functions (`(cat: Catalog) => Frame`) at build time against a catalog snapshot (§4.1), emitting a client manifest and server deployment artifacts. Query modules export `export const queries` (preferred), a default plain object, or top-level named `Frame` / `(cat: Catalog) => Frame` exports, alongside an optional `export const parameterOptions: ParameterOptions` mapping each query alias and parameter name to a `SealableQuery` (compiled under alias "<query>__options__<param>"; decision 0112, O-25).

| Target | Locks | Intended use |
| :-- | :-- | :-- |
| `endpoints` (ClickHouse Cloud query endpoints) | Query shape | Public web pages |
| `handlers` (`predefined_query_handler`) | Query shape (provided the default dynamic HTTP handler is disabled on that listener) | Self-managed public pages |
| `views` (parameterized views with definer security) | Row/table scope only | Authenticated apps |
| `direct` (settings profile and quota) | Neither | Local development and internal tools (`seal` warns on public origins) |
| `mv` (`AggregatingMergeTree` + `MATERIALIZED VIEW` DDL) | Offline pre-aggregation DDL | Build-time administrator-applied rollup tables (`mv.sql`, `mv-reads.sql`, `mv-catalog.json`; §12.5, decision 0143) |

Requirements:
- **`views`:** Emits `SQL SECURITY DEFINER` parameterized views, grants the reader `SELECT` exclusively on those views, and pairs them with a restrictive `readonly = 1` profile and quota. Verified on ClickHouse 26.8 and 26.11 (`test/security.test.ts`, O-4, decision 0112); documentation explicitly warns that readers can still run arbitrary SQL over the views.
- **`handlers`:** Documents the port-wide impact of disabling ClickHouse's default dynamic HTTP handlers.
- **`direct`:** Verifies server prerequisites for `changeable_in_readonly` and warns when missing.
- **Manifest minimization:** Contains only parameter names, types, `required` and `many` flags, result column names and types, `planHash`, `compilerVersion`, and optional `searchParam` on options entries (plus SQL text only for `direct`, where the client sends SQL). Column comments, key flags, sampled values, and observed lists are excluded unless explicitly allow-listed.
- **Typed parameters and sealed options queries:** Closed domains travel inside Enum type strings and are validated by `chdf/sealed` before sending and by ClickHouse on execution. Observed value lists never enter a manifest; instead, authors export a `distinctValues` or `valueCounts` frame (or catalog factory) in `parameterOptions` and `seal` records its hash on the parent parameter's `options` field. When an options query filters via `{ search: param(...) }`, `seal` auto-detects the search parameter name and records `searchParam` on the options entry in `SealManifest` (verified by `verifyManifest` against that entry's declared parameters, O-25, decision 0112). Options lists are thus shape-locked, bounded, and subject to row policies just like primary queries.
- **Count-free public options by default:** While any value list discloses which values exist, `valueCounts` also discloses row frequencies/volumes. When sealing for `endpoints` or `handlers`, if a parameter's options query includes a `count` column, `seal` warns recommending `distinctValues` unless explicitly acknowledged. Parameters absent from `ParameterOptions` emit no warning.
- **Single-route optional parameters:** Sealed queries embed presence flags (S26, §10), serving every combination of omitted optional parameters through a single route while preserving index pruning on `handlers`, `views`, and `direct` (verified on 26.8 and 26.11 in decision 0018; finalized in decision 0030). Predicates requiring flag guards (§10) are finalized for `direct` only; `seal` rejects them on `views` and `handlers` until empirically verified there (decision 0032), while `endpoints` emits single-route presence flags for `createSealedHandler()` and hosted ClickHouse Cloud managed Query Endpoint probes continue additively in #264 (O-23, decisions 0075, 0149).
- **Content-addressed sealed hashes and multi-target builds:** Each sealed query is addressed by the SHA-256 of the exact server payload: compiled SQL, parameter names/types/flags, and result-affecting settings. Any change affecting server execution (plan edit, compiler change, new Enum label, wider decimal) produces a new hash. Routes use `/q/<hash>` and views use `q_<hash>`, with the manifest mapping export names to hashes alongside `planHash` and `compilerVersion`. Deployments are purely additive—pages built against older manifests keep working, responses cache safely by hash, and rollbacks simply restore the previous manifest. `chdf seal --prune` identifies hashes unreferenced by active manifests. Passing `targets` (or multiple targets on `target`, e.g. `chdf seal --target endpoints,mv`) compiles each target into `SealOutput.outputs` and merges non-colliding artifacts while preserving the primary non-`mv` query manifest at top level; whenever `"endpoints"` is sealed, `SealOutput.endpoints` exposes the parsed, frozen `EndpointSpec[]` directly (decision 0185). Both `chdf/seal` and `chdf/sealed` share pure TypeScript FIPS 180-4 SHA-256 with zero `node:*` imports (decisions 0135, 0170). `chdf/seal` also exports `sealedTypesOf()` (`chdf seal --types <file.d.ts>`) to generate typed parameter, row, and `options()` declarations for `createSealedClient<M>()`.
- **Governance audit stripping (`--strip-governance`):** By default `seal()` embeds each query's static `governance` block (`ledger`, `causal`, `advisories`, `roles`, decision 0131) inside `manifest.json`, and `createSealedClient()` surfaces `entry.governance.ledger` on `Table.meta.ledger`. Pass `stripGovernance: true` (`chdf seal --strip-governance`) to keep browser manifests lean while emitting the full per-alias governance audit map in `SealOutput.governance` / sibling `governance.json` (decision 0135).
- **Sealed runtime protocol parity (`chdf/sealed`, decisions 0135, 0170, 0174, 0185):** `createEndpointTransport()` and `createSealedClient()` omit `wait_end_of_query=1` by default on `views` and `direct` targets so ClickHouse Cloud and strict `readonly = 1` profiles never fail with `Code: 164 (READONLY)` (pass `waitEndOfQuery: true` to opt into server buffering). Clients expose `SealedClient.one()`, `SealedClient.maybeOne()`, `SealedClient.scalar()` (with typed row/column inference and strict single-row checks matching `Frame`), `SealedClient.stream()` (chunked Arrow streaming or buffered RowBinary fallback), and `SealedClient.cache` (`CacheHandle`: `stats()`, `invalidate(predicate?)`, `clear()`), honor `method` (`"POST"`, `"GET"`, or `"auto"` for URL-length-bounded GET routes) and per-query `ExecOptions.cache` / `ExecOptions.retry`, scope in-memory cache keys by endpoint URL, client headers, and auth identity, subtract detached table bytes immediately, forward sanitized `ExecOptions.logComment` attribution, switch automatically to `multipart/form-data` when parameter URLs exceed 4 KB, scan response bodies for mid-stream exception blocks (§9.4 rule 5), parse `X-ClickHouse-Summary` into `Table.meta.stats` and verify `result_rows`, enforce post-header `idleTimeout` (and deprecated `idleTimeoutMs`), `headerTimeout`, total `timeout`, and bounded retries (`retry`, including mid-body `E-STREAM-TRUNCATED` retries on buffered `small: true` requests, decisions 0134, 0174, 0185), honor `entry.cacheTtlSeconds` in a bounded in-memory LRU cache (`meta.cache = "memory"` unless `cache: false`), and negotiate `ArrowStream` automatically when `@chdf/chdf/arrow` is registered (`arrow !== false`).
- **Zero-dependency Web-Fetch gateway (`createSealedHandler`, decisions 0135, 0141, 0147, 0165, 0170, 0185):** `chdf/sealed` exports `createSealedHandler(endpoints, options)` returning a standard `(request: Request) => Promise<Response>` handler (compiler-free, Arrow-free, Node-free — compatible with Next.js App Router, Hono, Cloudflare Workers, Deno, Bun, Fastify, and Node HTTP). It verifies each `EndpointSpec`'s SHA-256 hash on startup (L8, L11), matches `GET`/`POST` routes (with optional `basePath`), optionally handles CORS preflight and response headers via `cors` (`CorsOptions`), emits `x-chdf-endpoint` and `x-chdf-hash` headers on matched endpoints, invokes optional `authorize(request, endpoint)` inside a `try`/`catch` guard to deny (`Response`), inject authoritative non-spoofable server parameters (validated separately so server defects return HTTP `500` `E-INTERNAL` without echoing secret values), or map thrown/rejected errors via `onError` to sanitized JSON responses (`500`, or `401`/`403` when the error carries an explicit safe `httpStatus`/`status`, never leaking error messages or stack traces), caps POST bodies at `maxBodyBytes` (default 1 MiB, returning `413` `E-BUDGET`) and rejects unknown POST `Content-Type` with `415`, re-validates all client parameters via `bindSealedParams` before contacting ClickHouse (`400` JSON on invalid input), negotiates `ArrowStream` or `RowBinaryWithNamesAndTypes` via `Accept` or `format`, gates handler-injected `cancel_http_readonly_queries_on_client_close=1` and structured JSON `log_comment` attribution (`{ chdf: "sealed", endpoint, hash, tenant? }`, plus safe caller `logComment`) safely for `readonly = 1` profiles (`readonlyProfile?: boolean`; omitted upfront when `readonlyProfile: true`, strict when `false`, and automatically cached/retried without rejected settings on ClickHouse `Code: 164 (READONLY)` when omitted) without leaking secrets/PII, issues a best-effort L8-parameterized `KILL QUERY` when `request.signal` aborts or an upstream timeout fires, enforces optional `timeout`, `headerTimeout` (`504` `E-TIMEOUT`), and `idleTimeout` (`FixedDurationInput`, retaining deprecated `timeoutMs`/`headerTimeoutMs`/`idleTimeoutMs` aliases), blocks upstream redirects even when `redirect: "error"` falls back to `redirect: "manual"`, invokes `onRequest` / `onResponse` / `onError` audit hooks (`SealedHandlerAuditEvent`, isolating callback errors), emits `Cache-Control: no-store` for `POST` and unbuffered (`!waitEndOfQuery` without `cacheableGet`) responses or caches safely via `cacheableGet` (`"buffer"`/`true` checking mid-stream exception blocks under `readonly = 1` before HTTP `200`, or `"wait"` enabling `wait_end_of_query=1`), emits `private, max-age=<ttl>` with `Vary: Authorization, Cookie` whenever `authorize` or `Authorization`/`Cookie` headers are present (and `public, max-age=<ttl>` only on uncredentialed buffered `GET` responses with `cacheTtlSeconds > 0`), sanitizes upstream ClickHouse/network errors by default (`exposeUpstreamErrors: false`, mapping upstream `401`/`403` to `502` and forwarding numeric `X-ClickHouse-Exception-Code` and `X-ClickHouse-Query-Id`), and streams upstream OK responses without buffering when `cacheableGet` buffering is inactive.

### 12.3 Other controls

- **Untrusted external plans (L11):** Permalinks decode, validate against the `Plan` schema, display for inspection, and execute only on explicit user action. `chdf.frame(plan)` is the sole constructor turning a validated plan into a frame and performs no I/O. Raw SQL nodes are rejected in safe mode.
- **Console modes:** `safe` (default for embedded pages) parses only canonical chains and `expr` formulas with no `eval`. `js` mode is intended for local development only.
- **Persistent cache:** Opt-in only (§11.2).
- **CORS:** Authenticated apps SHOULD restrict allowed origins to their own origin rather than `*` (`CorsOptions` rejects `credentials: true` with `origin: "*"` synchronously).
- **Authentication:** HTTP Basic auth and `X-ClickHouse-User` / `X-ClickHouse-Key` headers are supported everywhere. Bearer tokens are opt-in via `{ auth: { token } }` for ClickHouse Cloud or JWT-configured deployments that accept them; self-managed ClickHouse refuses Bearer by default (HTTP 403 / Code 516, E10, decision 0104). On HTTP `401`, `{ auth: { token } }` retries at most once with `{ forceRefresh: true }` (decision 0146; providers SHOULD deduplicate concurrent refreshes in-flight), while static `basic`/`headers` credentials never retry on `401`. Live Cloud JWT token testing continues in #264.

### 12.4 Wire stability, SemVer tiers, and detached manifest signing (decisions 0142, 0149)

Serialized wire artifacts carry explicit version markers and forward-compatibility rules ahead of `1.0.0` (with [`docs/semver.md`](../docs/semver.md) governing the `1.0` stability contract under `L17`):

| Artifact | Version field | Stability & compatibility rule |
| :-- | :-- | :-- |
| `CatalogSnapshot` | `snapshotVersion` (`"0.5"`, freezing at `"1.0"` in M6) | Content-addressed by `catalogVersion`; `catalog()` rejects unrecognized versions (`E-IR`). Additive optional fields preserve snapshot compatibility. |
| `Plan` | `irVersion` (`"0.5.0"`, freezing at `"1.0.0"` in M6) | Semantic version (`N.N.N`); `loadPlan()` accepts same-major minor/patch revisions and rejects newer major versions (`E-IR`). |
| `SealManifest` | `sealVersion` (`"1.0"`) | Frozen at `"1.0"` for `seal()`. `migrateManifest()` and `verifyManifest()` accept legacy `"0.5"` manifests seamlessly, normalizing them to frozen v1.0 shape with `migratedFrom: "0.5"`; unsupported or future versions (e.g. `"0.4"`, `"2.0"`, missing, non-string) fail with `E-MANIFEST`. |
| `EndpointSpec` | `schemaVersion` (optional `"1.0"`) | Content-addressed per route by SHA-256 `hash`; `createSealedHandler()` accepts omitted, `"1.0"`, or legacy `"0.5"` (normalized to `"1.0"` with `migratedFrom: "0.5"`) `schemaVersion` and rejects unsupported versions with `E-MANIFEST`. |

- **SemVer stability tiers & exclusions ([`docs/semver.md`](../docs/semver.md), decision 0149):**
  - **Stable at 1.0:** `@chdf/chdf`, `chdf/sealed`, `chdf/seal`, `chdf/arrow`, `chdf/guide`, `chdf/guide/packs`, `chdf/io`, the `chdf` CLI (flags, exit codes, `--json` output, and `chdf pull --types` `.d.ts` shape), public `spec/contracts.ts` types, and `ErrorCode` / `AdvisoryCode` identifiers.
  - **Experimental (`0.x`-style at 1.0):** all 7 domain packs (`packs/qf`, `packs/macro`, `packs/futures`, `packs/otel`, `packs/analytics`, `packs/genai`, `packs/ops`), `chdf/chdb`, `chdf/sources`, and `chdf/ts-plugin`.
  - **Not SemVer-breaking:** exact formatted SQL text (`sql` / `wireSql`), internal `_chdf_*` aliases, `planHash` across IR/compiler revisions, `compilerVersion`-pinned sealed route/view SHA-256 hashes (upgraded additively by re-sealing with `chdf seal`, `migrateManifest()`, and `chdf seal --prune`), and human-readable prose.
  - **Support windows & deprecation:** Node `>= 22.18`, TypeScript `>= 5.0` through current TS 7 native (`tsgo`), and ClickHouse `26.8 LTS` + latest; deprecations use `@deprecated` JSDoc plus a runtime or advisory notice and retain compatibility for at least one minor release pre-1.0 / on experimental subpaths or one major release post-1.0 for stable surfaces.

- **Detached manifest signing (`ManifestSignature`):** `chdf/sealed` exports `canonicalManifestPayload()`, `signManifest()`, `verifyManifestSignature()`, `signManifestAsync()`, and `verifyManifestSignatureAsync()` (zero `node:*` imports, compiler-free, Arrow-free, L10-pure).
  - **Canonical payload:** `canonicalManifestPayload()` produces a deterministic domain-separated UTF-8 string (`chdf-manifest-v1\n` for `SealManifest` covering `sealVersion`, `target`, optional `generatedAt`/`migratedFrom`, and `queries` sorted by `(hash, alias)`; `chdf-endpoints-v1\n` for `EndpointSpec[]` sorted by `(hash, route)`), with all nested object keys sorted lexicographically. When `keyId` is present, it is authenticated in the signing envelope and checked on verification.
  - **Synchronous HMAC-SHA256:** `signManifest()` and `verifyManifestSignature()` use pure-TS RFC 2104 HMAC-SHA256 with constant-time digest comparison. `seal(..., { signKey, signKeyId })` emits `SealOutput.signature`, and `chdf seal --sign-key-env <VAR> [--sign-key-id <id>]` reads the secret from the environment (never argv) and writes sibling `manifest.sig`.
  - **Asynchronous WebCrypto Ed25519:** `signManifestAsync()` and `verifyManifestSignatureAsync()` return `Promise`s supporting both WebCrypto `Ed25519` (`CryptoKey`, PEM/base64/hex/raw public keys) and `hmac-sha256` without violating L10 on synchronous APIs; `chdf seal --sign-ed25519-env <VAR>` / `--sign-algorithm ed25519` signs detached artifacts offline via WebCrypto Ed25519.
  - **Load-time and lazy runtime enforcement:** `verifyManifest(raw, { signature, verifyKey, keyId })` verifies HMAC signatures synchronously at load time, while `createEndpointTransport()`, `createSealedClient()`, and `createSealedHandler()` authenticate the manifest or endpoint list synchronously when `verifyKey` is supplied or lazily once via WebCrypto `Ed25519` before dispatching the first query or serving the first request when `publicKey` is supplied (preserving L10 constructor purity), failing closed with `E-MANIFEST` on missing, malformed, wrong-`keyId`, or mismatched signatures.

### 12.5 Offline materialized view synthesis (`synthesizeMv` and `--target mv`, decision 0143)

`@chdf/chdf/seal` exports `synthesizeMv(frame, options?)` and `seal(queries, { target: "mv", mvDatabase? })` (exposed in the CLI as `chdf seal <module> --target mv [--mv-db <db>]`). Both are 100% L10-pure and zero-`node:*`, and emit static administrator-applied DDL only—`chdf` never executes DDL at runtime (`SECURITY.md`):

- **Supported shapes:** Single-table `scan` (non-`final()`) followed by optional static row transforms (`filter`, `assign`, `select`, `drop`, `rename`), a single aggregation (`groupBy().agg()`, keyless `agg()`, or `resample({ fill: "none" }).agg()`), and optional post-aggregation derived expressions (`assign`, `select`, `drop`, `rename`, `filter`, `sortBy`, `limit`), including `createModel().summarize()` ratio-safe derived measures (`revenue / qty`). Joins, `asofJoin`, `union`, `explode`, `final()`, windows (`over`/`cum`/`roll`/`shift`), `distinct`, `limitBy`, `latestBy`, `resample` with `fill !== "none"`, raw SQL, relative time (`ago`/`now`/`last`), and query parameters (`param(...)`, bound or unbound) are rejected with `E-CAPABILITY`.
- **Mergeable reductions & L9/S4 parity:** Decomposes leaf reductions (`count`, `count().where(...)`, `sum`, `sumOrNull`, `sum({ minCount })`, `min`, `max`, `mean`, `nunique`, `wavg`, `quantile`, `median`, `var`, `std`, `cov`, `corr`) into ClickHouse `AggregateFunction(...)` state columns (`*State` in `CREATE MATERIALIZED VIEW ... TO ... AS SELECT ...`) and L9-normalized `*Merge` expressions in `rollupReadSql`, preserving exact S4 empty-group, S5 float-key, S12 `ddof`, and S13 exact decimal semantics across multi-batch inserts. Keyless aggregations emit `ORDER BY tuple()`, and nullable `ORDER BY` keys automatically emit `SETTINGS allow_nullable_key = 1`.
- **L8 safety & administrator artifacts:** Every database, table, view, cluster (`onCluster`), and column identifier is strictly validated and backtick-quoted via `quote()`; `partitionBy` accepts only group key names or allow-listed pure time-partitioning functions over a group key. `seal({ target: "mv" })` emits `artifacts["mv.sql"]` (with commented backfill SQL), `artifacts["mv-reads.sql"]`, and `artifacts["mv-catalog.json"]` (a valid `CatalogSnapshot` of the synthesized `AggregatingMergeTree` `TableInfo` descriptors), alongside a standard frozen v1.0 `manifest.json` (`target: "direct"`) carrying each query's verified `rollupReadSql` and optional `governance.json` / `manifest.sig`.

### 12.6 Secrets hygiene, CLI credentials, and embedded `chdb` execution (decision 0147)

- **CLI credential hygiene:** Remote CLI subcommands accept `--password-stdin` and `--token-stdin` as well as `CHDF_PASSWORD` and `CHDF_TOKEN` environment variables. Passing `--password` or `--token` directly on `argv` emits an immediate warning on `stderr` because command-line arguments are exposed in process listings; supplying both inline and stdin forms fails with `E-TYPE`.
- **Parameters in multipart request bodies (`paramsInBody`):** Setting `paramsInBody: true` on `ConnectOptions`, `EndpointTransportOptions`, or `SealedClientOptions` forces `multipart/form-data` whenever bound parameters are present so `param_*` entries stay out of URL query strings and HTTP proxy/load-balancer access logs.
- **Source credential advisory:** Table-function builders in `chdf/sources` expose `SourceDescriptor.displaySql` with redacted secrets and attach a `SourceDescriptor.advisory` warning whenever inline secrets (`accessKeyId`, `secretAccessKey`, `password`, or sensitive HTTP `headers`) are supplied instead of a ClickHouse `namedCollection`.
- **Embedded `chdb` async/parameterized execution:** `createChdbTransport().exec(statement, params?)` uses `queryAsync` and `queryBindAsync` (`{ format: "Null" }`) for non-blocking, L8-parameterized DDL/DML without interpolating parameter values into SQL, while `execute()` uses `queryStream` / `queryStreamBind` for incremental `ArrowStream` batch streaming when supported by the installed `chdb` session.

---

## 13. Errors and result metadata

**Errors** include an error code, the offending verb's 0-based position in the chain, the offending expression formatted as text, and a suggested fix whenever available.

| Code | Raised when | Fix |
| :-- | :-- | :-- |
| `E-NAME` | Unknown column, table, or database, or a user-provided name using the reserved prefix (§10) | Use a column present in the frame or a table present in the catalog, and leave the \_chdf\_ prefix to the compiler. |
| `E-DUPCOL` | Duplicate output column name | Give each output column a unique name by renaming one or setting a join suffix. |
| `E-TYPE` | Type error, including S23 non-integer JavaScript number literals at plan compile | Pass a value the target type can represent exactly, or cast one side so the types match. |
| `E-COMBO` | Invalid reduction or scope combination | Use reductions only where reductions are expected and row expressions elsewhere; inside a row expression, attach a window scope to the reduction. |
| `E-ORDER` | Missing or non-total order for an order-dependent operation | Provide an order that is total within each partition: an orderBy ending in a unique key, or annotated eventTime and tieBreakSeq roles. |
| `E-ROLE` | Invalid aggregation or misuse of a measure or clock role | Aggregate the column according to its measure role: sum additive measures, take first, last, or mean of snapshots, and aggregate a ratio's numerator and denominator separately. |
| `E-LAW` | A stated law cannot be proved and is neither checked nor assumed, or failed its runtime check | Provide evidence that proves the law, or pass { check: true } or { assume: true } to expect(). |
| `E-VALUE` | A literal or bound parameter outside a closed domain (S25) | Use one of the values allowed by the column's type. |
| `E-CAPABILITY` | The server or build does not support a required feature | Use a server or engine that supports this feature, or rewrite the query without it. |
| `E-UNSUPPORTED-LOCAL` | Operation outside the supported local execution subset (§5.7) | Run this query on the server: local execution covers .c/.col(), filter, qualify, select (names, alias/callback records, mixed, computed), selectMatching, drop, dropMatching, rename, renameWith, assign, assignEach, fillNull, dropNull, cast, explode, distinct, distinctValues, valueCounts, countBy, nanToNull, sortBy, limit, limitBy, topN, dedup, last, head, show, one, maybeOne, scalar, exists, count, toArrow, union, unionByName, latestBy, pipe, tap, untyped, typed, info, ledger, describe, expect (unique/notNull/between/in/matches), agg, groupBy (variadic/mixed/computed/dropNull).agg()/count()/withTotals(), withTotals, pivot, resample().agg(), ewm, window()/over/cum/roll/shift/lag/lead windows, all 101 core built-ins, map.at, relativeTime (with explicit { now }), join/leftJoin/fullJoin/crossJoin/semiJoin/antiJoin (inner, left, full, semi, anti, cross, where, inline select), and asofJoin. |
| `E-UNBOUND` | A required parameter has no bound value at execution (S26) | Bind every required parameter with bind() before calling a terminal. |
| `E-PARAM` | A parameter used inconsistently, an optional parameter outside a removable criterion, or a binding for an unused parameter name (S26) | Use each parameter consistently, place optional parameters only inside filter criteria, and bind only names the plan uses. |
| `E-OFFLINE` | A terminal called on a frame with no connection (§4.1) | Attach the frame to a connection, or compile it with sql() and run the SQL with any ClickHouse client. |
| `E-UNOPENED` | Use of a name-only table before calling `open()` (§4.1) | Await open() on the table first, or include it in the connection's eager scope. |
| `E-BUDGET` | Query exceeds configured scan or row guard limits (§11.1) | Filter on the leading sorting-key columns, or raise the budget for this query. |
| `E-CATALOG-SIZE` | Catalog or eager scope exceeds configured size limits | Reduce the catalog size by loading fewer tables in the eager scope or fewer databases in the snapshot. |
| `E-SERVER` | Server exception, mapped to a plan node | Inspect the server's error message and the mapped verb; use the query ID to look up the run in the server's query log. |
| `E-STREAM-TRUNCATED` | Transport stream ended early or failed framing checks (§9.4) | Retry the query: the response ended early, and chdf never returns a partial stream as a complete result. |
| `E-NETWORK` | Network request failed or timed out before a complete response arrived (§9.4) | Check connectivity and retry; transient network and timeout errors carry retryable = true. |
| `E-TIMEOUT` | Gateway or upstream timeout exceeded configured limit (§9.4, §12.2) | Retry the query or raise timeoutMs, headerTimeoutMs, or idleTimeoutMs on the transport or sealed handler. |
| `E-ABORTED` | Query was cancelled via AbortSignal or superseded by a newer slot request (§9.6, §9.7) | Ignore expected cancellations or pass a fresh AbortSignal to run the query again. |
| `E-CODEC-LOSSY` | `toFloat64Array` precision loss above 2^53 without opt-in | Read the column in its exact representation, or pass allowPrecisionLoss to accept rounding above 2^53. |
| `E-DETACHED` | Use of a table whose buffers have been detached | Use the buffers returned by detach(), or run the query again. |
| `E-IR` | Invalid, oversized, or unsupported plan, or a catalog snapshot this version cannot read | Load a supported plan or catalog snapshot: plans must use known nodes only and stay within size limits. |
| `E-MANIFEST` | Unsupported manifest or endpoint schema version, or missing, malformed, or invalid detached manifest signature (§12.4) | Re-seal with a supported manifest version ("1.0" or legacy "0.5") and supply the matching detached signature, key, and keyId. |
| `E-INTERNAL` | The kernel rejected a compiler pass's output (compiler bug) | Report this bug with the plan from toIR(): this is a defect in chdf, not in your query. |

Advisories use `A-` codes and never throw. `frame.advise()` returns a frozen `AdvisoryList` (`readonly Advisory[]`) with a non-enumerable human-readable `.text` summary (preserving `Array.isArray`, JSON serialization, and element equality, decision 0191).

| Code | Raised when | Fix |
| :-- | :-- | :-- |
| `A-KEY-FILTER` | No filter on the leading sorting-key columns | Filter on the leading sorting-key columns so the server can skip granules. |
| `A-KEY-WRAPPED` | A sorting-key column wrapped in a non-monotonic function | Compare the sorting-key column directly against a range instead of wrapping it in a function. |
| `A-WIDE-STRING` | An unbounded string scan | Narrow the scan with a filter on a key column. |
| `A-EXACT-LARGE` | An exact distinct count or quantile over a large estimated row count | Pass approx if an approximate result is acceptable, or filter the data first. |
| `A-RIGHT-UNFILTERED` | An unfiltered right-hand join input | Filter the right-hand input before joining. |
| `A-FINAL-LARGE` | `FINAL` on a large table | Filter on the sorting key first so FINAL reads fewer rows. |
| `A-FANOUT` | An inner, left, or full join whose right side lacks uniqueness evidence for its join keys (S7, §8.4) | Declare the join's expected cardinality with expect, or provide uniqueness evidence for the right side's join keys. |
| `A-INT-WRAP` | 64-bit integer arithmetic or integer sum that can wrap (S14) | Call widen() on an operand to promote it before the operation. |
| `A-NONUNIQUE-ORDER` | A row pick made deterministic by a fallback tie-break (S10), an `argMax`/`argMin` tie key without uniqueness evidence (S10), or a `limit` or `limitBy` without a total order (S1, §8.4) | Declare a tieBreakSeq or uniqueOrder role, or end the order with a unique column. |
| `A-ASSUMED-LAG` | A causal check that relies on an assumed publication lag (§8.2) | Annotate a knownAt column instead of relying on an assumed lag, or accept the listed assumption. |
| `A-VALUE-OUTSIDE` | A literal or bound parameter outside a declared domain (list, range, or pattern) or complete observed list (S25) | Check the value against the column's known values, or refresh the list if the data has changed. |
| `A-CTE-RESCAN` | A repeated subplan or self-join that ClickHouse executes more than once without CTE materialization (E9, §3.1) | Filter before the join or union, or materialize an expensive shared subplan on the server; ClickHouse evaluates each CTE reference separately. |
| `A-EWM-LARGE` | `ewm` over an unpartitioned or large group where memory scales linearly with group size (§17) | Partition ewm by an entity key or filter to a smaller window; ewm buffers and sorts every row of its group. |
| `A-LC-REDUNDANT-KEY` | `eq` combined with another comparison on the same `LowCardinality` primary or sorting-key column (§17) | Remove the redundant comparison or keep only the equality; ClickHouse wraps the equality in a CAST that bypasses primary-key index pruning. |
| `A-MODEL-ASSUMPTION` | A financial pack or plan annotation recorded an explicit modeling assumption (`withRoles({ assumptions })`, §8.3) | Review the modeling assumption in ledger() / advise(), or switch to an exact method before production deployment. |
| `A-NONCAUSAL` | A plan carries an explicit non-causal display adjustment or an assumed causality override with look-ahead violations (§8.2) | Use a causal transform for backtests or trading signals, or inspect checkCausal() for look-ahead violations. |
| `A-SCHEME-MISMATCH` | A join key, comparison (eq/ne/isIn), or union pairs differing identifier schemes or a branded column with an unbranded column outside a concordance (§8.1) | Join or compare matching identifier schemes, call unbrand() for intentional unbranded comparisons, bridge through a concordance table (concordance: true), or re-declare with withRoles(). |
| `A-VIEW-SCAN` | Query scans a ClickHouse View or stacked View whose defining query executes at read time without a primary key (§13) | Query the underlying MergeTree/materialized target table directly, or materialize the view (e.g. via a Refreshable Materialized View) before running recurring scans. |

**`Table.meta` fields:** `queryId`, `planHash`, `complete`, `incomplete`, `order`, `approximate`, `asOf`, `cache` (which cache tier answered), `schemaDrift`, `ledger`, `advice`, `cancelled`, and `stats` (when provided by the server). Read row and byte counts are optional because browsers may not have CORS access to summary headers.

---

## 14. Conformance

Every requirement in this specification is backed by executable test suites.

**Server settings matrix.** Tested on both the baseline LTS (26.8) and the latest ClickHouse release across these settings profiles: `join_use_nulls` (0, 1); `aggregate_functions_null_for_empty` (0, 1); `prefer_column_name_to_alias` (0, 1); `readonly` (0, 1, 2); `enable_nullable_tuple_type` and `sql_compatible_division_for_integers` (0, 1 where supported); `compatibility` (`25.5`, decision 0117); and each overflow mode set to `break`.

| Suite | Coverage |
| :-- | :-- |
| Golden SQL | Every verb compiles to reviewed, deterministic SQL, parameters, and settings |
| Determinism | Equivalent plans built through different code paths and compiled in separate processes yield byte-identical output (L15) |
| Semantics | Every semantic rule (S1–S27) checked against pinned expected values across the 24-cell server conformance matrix (`tools/conformance.ts`, L9) |
| Differential | Optimized vs. unoptimized SQL (L3); codec vs. codec (L4) |
| Types | Compares client-inferred expression types against ClickHouse `DESCRIBE` |
| Plan-compile negatives | Tests every offline check that TypeScript cannot enforce statically, asserting exact error codes: literal ranges/precision, timestamp/decimal strings, duplicate/unknown names, cross-frame references, parameter conflicts, reduction matrix errors, and order/role violations (§6.1) |
| Property-based | Compares random generated pipelines against the TypeScript reference interpreter (`test/reference.ts`), shrinking failures to minimal plans |
| Source round trip | Verifies `parseSource(toSource(plan))` equals `plan` across generated plans |
| TypeScript | Positive and negative type assertions (including `withRoles` hint narrowing and `inRange` placeholders) on both oldest (5.0) and newest (7.0) supported TypeScript versions; rejection audit verifying each `@ts-expect-error` fails for its intended reason; pack schema checks; wide-catalog type-check cost |
| Oracles | Pure-`BigInt` reference implementations for decimal and ASOF fixtures (test-only, never shipped) |
| Wire | Parameter round-trip fuzzing; mid-stream failure injection across all tiers; readable and unreadable CORS header scenarios |
| Completion | Side-effect-free autocompletion in Chrome, Firefox, and Node, plus zero-allocation `frame.c` reuse across schema-preserving verbs (L2) |
| Discovery | Fixture database containing an `Enum`, `LowCardinality`, recognized and unrecognized `CHECK` constraints, `ASSUME`, a dictionary, and a row policy—verifying declared domains, bounded vs. complete value lists, `distinctValues` vs. `valueCounts`, `counts: false`, identity isolation, and stale snapshots (L14, S25) |
| Security | Attempts ad-hoc SQL under each seal target's credentials; verifies count-disclosure warnings; injection fuzzing (L8); malicious permalink tests (L11) |
| Cross-reference | Verifies every section, law, rule, open question, error code, and backticked identifier in this specification resolves consistently across contracts, normative data files, and tests |

**Change governance**
- `LAWS.md` defines L1–L15 and S1–S27 as quantified invariants, and `fixtures/` stores human-reviewed expected results. Humans own both: weakening a law or modifying expected fixture values requires human review.
- Anyone—including AI agents—may write implementation code and tests. When a check fails, fix the code, never the law or fixture.
- The `laws` gate runs the test suite and audits each law against its required evidence level (`proof`, `property`, `fixture`, or `review`). Tests declare covered IDs and evidence in their names (`L1 [fixture]: …`, `S3, S11 [fixture]: …`, `L15 [property]: …`). CI fails if any required law lacks passing evidence or if a pinned law regresses.
- Five normative JSON files live under `spec/data/`: `reductions.json` (§5.3), `verbs.json` (§5.2, §8.1), `types.json` (§6.1), `functions.json` (§5.1), and `errors.json` (§13), along with generated slices (`cells.json`, `fixes.json`, `rules.json`, `signatures.json`). Tests iterate over them and `chdf guide` renders directly from them. Conformance runs update `reductions.json`, `types.json`, and `functions.json`; human review governs `verbs.json` and `errors.json`.
- **[OPEN]** questions require a dated decision record approved by a human; agents stop and propose rather than deciding unilaterally. **[HYP]** targets are replaced by measured figures at their designated milestone.
- `AGENTS.md` summarizes this workflow for day-to-day development; `docs/history/implementation-plan.md` preserves the original protocol.

**Fixture rules**
- Fixtures are defined and versioned in the repository.
- Floating-point assertions use explicit tolerances; no law guarantees bit-identical floats (§17).
- Expected values are human-reviewed pinned literals. Oracles cross-check against those literals and never auto-generate them.
- The reference trade-and-quote fixture contains 12 named trades plus 2 boundary exclusions, tested under both values of `allowExact` and `join_use_nulls`.
- Four edge cases are explicitly pinned beyond v0.2's lab: duplicate `(symbol, time, sequence)`, sequence numbers above $2^{53}$, sub-millisecond timestamps, and decimal quotients just below a rounding tie.

---

## 15. Roadmap

Milestones are ordered by technical risk so fundamental assumptions are validated first. `docs/history/implementation-plan.md` decomposes each milestone into work packages, acceptance criteria, and dependencies.

**M0 — Spike.** Produces a verified capability matrix and measured budgets before building full features.

| Hypothesis | Contingency if false |
| :-- | :-- |
| **Namespace completion:** Frozen own-property namespaces autocomplete side-effect-free across Node, Chrome, and Firefox at realistic catalog sizes, reusing `frame.c` on schema-preserving verbs. **Result (E1, decision 0013): Confirmed** (within two console limits). Across 50–1,600 columns and 300–3,000 tables on Node 22, Chromium 158, and Firefox 161, completion took ≤26 ms median with zero getters, traps, requests, or allocations. Known console limits: Firefox caps displayed names at 1,500 until a prefix is typed, and no console completes numeric property names. | Scoped catalogs or pure getters (O-1). **Not needed:** getters were slower and `Proxy` breaks completion everywhere. Eager catalogs cost 0.3–0.6 µs and ~220 B per column (§4.1). |
| **Arrow throughput:** Arrow decodes at least $3\times$ faster than JSON on benchmark datasets. **Result (decision 0011): Confirmed.** Opening columnar views was 200–500× faster; materializing all JS values was 3.5–4.4× faster in Node and 1.6–2.3× in Chromium with stock Flechette, rising to 3.7–6.5× in both with per-batch string decoding. RowBinary performed within 1.6× of Arrow in either direction. | Make Arrow optional and default to RowBinary. |
| **RowBinary fallback:** A `RowBinaryWithNamesAndTypes` decoder fits under 4 KB gzip and eliminates the JSON transport projection (O-2). **Result (decision 0011): Confirmed** at 1.5 kB gzip with zero casts across all §9.3 types. **Adopted (decision 0029):** RowBinary is the fallback codec and JSON is dropped as a result codec. | Keep JSON plus its transport projection. **Not needed.** |
| **Mid-stream failure detection:** Every injected mid-stream failure is detected across all tiers. **Result (E3, decision 0015): Falsified under original §9.4 rules.** Across 4,438 injected faults on 26.8 and 26.11 (Node and Chromium), original steps caught 2,845; `fetch` rejections caught 594; 232 were benign; 270 stalled indefinitely; 6 hit Node's undici gzip assertion; and 491 passed as complete (row-boundary cuts on RowBinary/JSON, dropped/duplicated chunks, and bit flips). **Fixed in decision 0029:** §9.4 now mandates rejected-read handling, idle timeouts, framed `progress` row counts, and buffered `wait_end_of_query=1` row-count checks for RowBinary (explicitly leaving framing-preserving bit flips to TLS). | Buffer small results and restrict streaming. **Adopted (decision 0029):** streaming is restricted to Arrow; RowBinary is always buffered with row-count checks. |
| **Readonly privileges:** Settings changeable under each `readonly` level match §9.1 on ClickHouse Cloud and self-managed servers. | Update the capability probe table. |
| **Bounded discovery:** A row-limited subquery halts reading near its limit without requiring settings privileges. **Result (E5, decision 0016): Confirmed for unfiltered scans** on 26.8 and 26.11 (10M limit scanned 10.04–10.24M of 20M rows across all `readonly` profiles), but **falsified** when filters or sorts sit inside the limit. **Adopted (decision 0030):** apply the row bound to the base table before frame filters; server `max_rows_to_read` caps below bound+overshoot surface as `E-SERVER` (§4.5). | Use `max_rows_to_read` where changeable, else require `scan: "full"`. **Not taken (decision 0016):** `chdf` never sets `max_rows_to_read` on discovery queries. |
| **Constraint introspection:** `system.constraints` exists on the baseline. **Result (E6, decision 0017): Exists on 26.8 and 26.11, but requires a separate `SELECT` grant** (error 497 for table-only identities), whereas `create_table_query` carries all constraints with no extra grant. | Parse constraints from table DDL or drop declared ranges (O-21). **Adopted (decision 0030):** parse constraints from `create_table_query` everywhere; never query `system.constraints`. |
| **Eager Merkle hashing:** Synchronous 128-bit node hashing adds negligible cost during chain building. **Result (E7, decision 0009): Falsified as stated**—hashing itself is fast, but canonical JSON serialization costs ~5 µs/node vs. 2–4 µs to construct the verb node. | Hash lazily at `sql()`, keeping structural equality checks for subplans. **Adopted (§3.1):** hashes compute on first demand and memoize per node. |
| **Shared column expressions:** Sharing unchanged column expressions keeps schema-changing verbs on 400-column tables to one namespace allocation (§5.1). **Result (E1, decision 0013): Confirmed.** `assign` on 400 columns allocates one namespace and one expression (54 objects total, 34–48 µs; linear ~7 µs and 13–16 kB per 100 columns in Node) after removing 870 redundant per-column objects from `src/frame.ts`. | Pure getters (O-1). **Not taken:** getters were 2.6–6.6× slower. |
| **Optional-parameter presence flags:** ClickHouse rejects unset parameters on every seal target and constant-folds presence flags before primary-key pruning (O-23). **Result (E8, decision 0018): Confirmed** on 26.8 and 26.11 for `direct`, `views`, and `handlers` (4 of 980 marks read identically to specialized SQL; error 456 on unset parameters). **Adopted:** two criterion forms for `direct`, `views`, and `handlers` (decision 0030), guarded boolean forms for `direct` (decision 0032, E12/E14), and single-route presence flags for `endpoints` / `createSealedHandler()` with hosted Cloud managed Query Endpoint probes tracked additively in #264 (decisions 0075, 0149). | Emit one sealed route per optional-parameter combination. **Not needed** for `direct`, `views`, `handlers`, and self-managed `endpoints`. |
| **CTE deduplication:** Emitting a shared subplan once avoids scanning it twice. **Result (E9, decision 0019): Falsified** on 26.8 and 26.11—a CTE referenced twice reads 16M rows from an 8M-row table, identical to duplicating the SQL. | Document that subplan deduplication saves typing and SQL size, not server I/O (§3.1), and advise via `A-CTE-RESCAN`. **Adopted.** |

**M1 — Core semantics.**
- *M1A (Fluent AST & Kernel):* Typed builder surface (`Frame` verbs and expression types), type lattice, semantic rules (including S25/S26 and `inRange` expressions/placeholders), compiler, alias hygiene (O-3), `tableRef`, offline `catalog` with `attach` and `frame(plan)`, kernel verification, assumption ledger (`expect`, `annotate`, `as`), uniqueness evidence (§8.4), `LAWS.md` gate, normative `spec/data/` files (§14), declared domains, `withRoles` hint narrowing, `info()`, `distinctValues`, `valueCounts`, and the semantics, differential, type, determinism, and negative-compile suites.
- *M1B (Formula and canonical source):* `expr` parser and corpus; canonical source (`toSource`, `parseSource`, `source.ebnf`, round-trip suite) so fixtures and goldens can be authored in canonical source; core bundle measurement (later consolidated back into `chdf` under decision 0097).
- *M1C (Wire and results):* `connect`, capability probe, `direct` and `mock` transports, wire parameter encoding, failure detection, RowBinary fallback codec and `chdf/arrow`, `Table`, and terminals with the truncation probe.
- *Exit:* All fixtures pass across the server matrix via `chdf`'s own transport; bundle and compile-time budgets locked from measurement.

**M2 — Time and joins.** `resample`, `roll`, `asofJoin` with audit, role propagation, model inference (§8.5), `checkCausal`, and `ts` time-series helpers with schema helpers (`PreserveCol`, `SumCol`, `MeanCol`).

**M3 — Guards and cache.** Static advisor, cost guard (`auto`, `preflight`, `server`), completeness reporting, in-memory and server caches, and bounded discovery (`values` with `counts: false`, `describe`, `observe`, auto-observation, `chdf pull --profile`).

**M4 — Console and sealing.** Safe-mode console and permalinks; UI controls driven by `info()` and unbound parameters (including optional filters and time ranges); sealed options queries with frequency-disclosure warnings; `chdf check` and `chdf guide`; `chdf seal` for `endpoints`, `handlers`, and `views`.

**M5 — By demand.** `chdf/packs/qf`, `otel`, `toLocal`, and persistent OPFS cache.

**M6 — 1.0 release readiness.**
- *Frozen 1.0 wire and IR versions (`L16`):* Freeze `CatalogSnapshot` (`snapshotVersion: "1.0"` with `"0.5"` migration) and `Plan` (`irVersion: "1.0.0"`) alongside already-frozen `SealManifest` (`sealVersion: "1.0"`) and `EndpointSpec` (`schemaVersion: "1.0"`, decision 0142).
- *SemVer & deprecation policy (`L17`):* Publish [`docs/semver.md`](../docs/semver.md) (linked from `README.md`, `CHANGELOG.md`, and §12.4) designating `@chdf/chdf`, `chdf/sealed`, `chdf/seal`, `chdf/arrow`, `chdf/guide`, `chdf/guide/packs`, `chdf/io`, the `chdf` CLI, `spec/contracts.ts`, and `ErrorCode`/`AdvisoryCode` codes as stable at `1.0.0`, while keeping all 7 domain packs (`packs/*`), `chdf/chdb`, `chdf/sources`, and `chdf/ts-plugin` `0.x`-style experimental; explicitly exclude formatted SQL text, `planHash` across compiler/IR upgrades, and `compilerVersion`-pinned sealed hashes; establish `Node >= 22.18`, `TypeScript >= 5.0` through current TS 7 native (`tsgo`), and ClickHouse `26.8 LTS` + latest support windows plus `@deprecated` JSDoc/notice removal windows (decision 0149).
- *Security & support policy (`L18`):* Active `SECURITY.md` with supported versions, private reporting, response SLAs, and documented `L8`/`L11` deployment security boundaries.
- *Documentation site & adoption onboarding (`L19`):* Live VitePress documentation site with generated API reference and stable per-error-code URLs (`spec/data/errors.json`), 5-minute `README.md` quickstart against `play.clickhouse.com` (with optional `chdf init`), `examples/` type-checked in CI, and `docs/ide.md` `ts-plugin` / `tsgo` support matrix.
- *Release CI, E2E & packaging gates (`L20`):* CI enforcing offline Playground E2E, VS Code `.vsix` packaging & verification, cross-OS packed-tarball smoke tests across all 17 subpath exports and CLI, and release-tag conformance verification.
- *Exit:* All `M6` laws (`L16`–`L20`) and all prior `M0`–`M5` laws (`L1`–`L15`, `S1`–`S27`) pass at their required evidence levels (`node tools/laws.ts --at M6` reports 0 missing), all overdue §16 open questions are resolved, and `v1.0.0` closes M6 via a closure decision record updating `Last milestone closed: M6.` in `LAWS.md`.

---

## 16. Open questions

| | Question | Decide at |
| :-- | :-- | :-- |
| O-1 | Does reusing frozen `frame.c` across schema-preserving verbs keep eager allocation fast enough on 400-column tables, or do schema-changing verbs still need pure getters? Experiment E1 and decision 0013 recommend closing with reuse (getters were slower); awaiting human sign-off. | M0 |

**Decided**
- *O-12, 2026-11-24.* `sum` over zero rows returns `0` by default; `sumOrNull()` returns NULL (S4).
- *O-13, 2026-11-24.* NaN is a numeric value, not a missing marker; frame-level `nanToNull()` converts all float columns at once (S3).
- *O-16, 2026-11-24.* Literal typing is strict across all column types (S23), rejecting fractional or out-of-range JS numbers synchronously at plan compile.
- *Framing, 2026-11-24.* `chdf` is pandas-inspired, not pandas-compatible (§7).
- *Schema first, 2026-11-24.* Autofill of dimensions, enums, and constrained domains is a first-class requirement (I1, L14, §4).
- *Observation, 2026-11-24.* Loading observed values is explicit by default; `connect({ observe: "auto" })` is opt-in (§4.5).
- *Time range parameters, 2026-11-25 (v0.4).* `inRange(from, to)` accepts literals, `param()` placeholders, and temporal row expressions such as `ago(...)` (S15, S25).
- *Optional filter parameters, 2026-11-25 (v0.4).* `param.optional(name)` explicitly marks optional filter parameters (`required: false`) and treats `undefined` as criterion omission, keeping SQL NULL strictly separate (S26).
- *Count-free public options, 2026-11-25 (v0.4).* `distinctValues()` and `values(col, { counts: false })` list values without exposing row frequencies (§4.4, §12.2).
- *Static hint narrowing on `withRoles`, 2026-11-25 (v0.4).* Inline string `values` declared on `TStr` columns via `withRoles` statically narrow `TStr<Hint>` (§4.3).
- *Guard mode names, 2026-11-25 (v0.5).* Guard modes are `"auto"`, `"preflight"`, and `"server"`, matching v0.4 contracts and tests (§11.1).
- *O-2, 2026-11-26 (decision 0029).* Fallback codec is `RowBinaryWithNamesAndTypes`; JSON is not a result codec (§9.3).
- *O-3, 2026-11-27 (decisions 0039 and 0042).* Alias hygiene: never reference output aliases inside a stage; qualify all input columns by stage alias, inline bounded computed expressions, and give inner-stage outputs internal names (§10). Verified on embedded ClickHouse, 26.8 (both analyzers and both values of `prefer_column_name_to_alias`), and 26.11.
- *O-4, 2026-12-05 (decision 0112).* Retained `views` seal target: parameterized views accept `SQL SECURITY DEFINER` on both ClickHouse 26.8 and 26.11 under least-privilege `readonly = 1` + `GRANT SELECT` on the view exclusively (`test/security.test.ts`), keeping the documented scope-only caveat (§12.2).
- *O-5, 2026-12-10 (decision 0139).* Exact quantiles of `Decimal` columns lower to `quantileExactInclusiveOrNull(p)(toFloat64(x))` (deduplicating `Decimal` before conversion for `.distinct()`), returning `Nullable(Float64)` matching S11 and the reference interpreter.
- *O-6, 2026-12-13 (decision 0149).* 64-bit integer `+`, `-`, `*` and integer `sum` keep ClickHouse's native wrapping 64-bit semantics paired with static advisory `A-INT-WRAP` (S14); callers needing overflow-free arithmetic opt in via `.widen()`, `exact.*` (decision 0043), or exact `Decimal` arithmetic (S13, decision 0045).
- *O-7, 2026-12-03 (decision 0104).* HTTP Basic and `X-ClickHouse-User`/`X-ClickHouse-Key` work everywhere; `Authorization: Bearer` is opt-in via `{ auth: { token } }` for ClickHouse Cloud or JWT-configured deployments (self-managed ClickHouse 26.8 and 26.11 refuse Bearer with HTTP 403 / Code 516, E10; live Cloud JWT probe continues in #264).
- *O-8, 2026-11-28 (decision 0055).* `fn` keeps its contract index signature and validates function names at plan compile against the catalog snapshot's server function list.
- *O-9, 2026-12-03 (decision 0104).* Framed `JSONEachPacketBase64` crossover is ~1 MB raw payload (~50,000 rows, E10): interactive terminals may use framed mode when supported, while bulk `stream()` and `toArrow()` use raw `ArrowStream`.
- *O-10, 2026-11-26 (decision 0029).* The Arrow end-of-stream marker is necessary but not sufficient; `chdf` walks IPC framing explicitly (§9.4).
- *O-11, 2026-12-03 (decision 0102).* Closed as "No": ClickHouse 26.8 and 26.11 both reject SQL:2011 `EXCLUDE` frame clauses (`Code: 62`) and multi-column `ORDER BY` on `RANGE OFFSET` windows (`Code: 36`). `roll({ window })` stays on native peer-inclusive `RANGE` frames (S17) with no array-collecting or self-join emulation; callers requiring strict sequence-level causality use `rows:` frames or `asofJoin`, enforced by `checkCausal({ granularity: "sequence" })`.
- *O-14, 2026-12-13 (decision 0149).* Remainder-aware decimal division rounding modes beyond `"half_away_from_zero"` and `"truncate"` (`DecimalRounding`, S13, decision 0045) are dropped for 1.0 because guard-digit lowering cannot implement half-even or floor; callers needing half-to-even (banker's) rounding on `Decimal` values use `.round()` (`roundBankers()`, decision 0107).
- *O-15, 2026-12-03 (decision 0104).* Contiguous little-endian `BigUint64Array` limb arrays (`wide`) store >64-bit integers, >64-bit decimals, `UUID`, and `IPv6` with lazy scalar materialization on access (0 ms zero-copy ingest, 4–29× lower memory than eager boxing, E10); `FixedString(N)` uses flat `utf8` offsets and bytes (§6.3).
- *O-18, 2026-12-13 (decision 0149).* Formal machine-checked prover integration (`proof` evidence) is deferred as non-blocking post-1.0 research; canonical serialization, wire parameter encoding (`L8/wire`), and S13 decimal arithmetic are verified by property-based fuzzing, the pure-`BigInt` reference oracle (`test/reference.ts`), and the 22-cell multi-server conformance matrix (`tools/conformance.ts`), keeping `proof` reserved in `LAWS.md`.
- *O-19, 2026-12-05 (decisions 0112, 0162).* `chdf guide` stays complete in one pass inside standalone `@chdf/chdf/guide` (`0 B` core overhead), achieving 12/12 (100%) single-pass blind agent completion at ~13.3k tokens (`experiments/M4-guide-eval/`), with an enforced `guide.gzip.max` ceiling of 64 KB (raised from 35 KB in decision 0162) in `BUDGETS.md` (§3.2).
- *O-20, 2026-12-04 (decision 0111).* Dictionary lookups are a typed core AST node (`dictGet`), safe in `loadPlan` safe mode (L11), non-opaque to roles and causality, validated offline against `CatalogSnapshot.dictionaries` without `.as(type)`, and used by `values()` to hydrate `ValueItem.label` when a dimension declares `labels: { dictionary, attribute }` (§4.3, §4.4, §10).
- *O-21, 2026-11-26 (decision 0030).* Constraints are extracted from `create_table_query` on every server and identity (never `system.constraints`), matched by AST shape across the four §4.2 shapes rather than text equality, and dropped whenever any referenced column is unreadable (§4.1, §4.2).
- *O-22, 2026-12-04 (decision 0111).* Bounded discovery keeps the uniform first-blocks row cap (`budget.discoveryRows`) as the default, and adds an opt-in `window` option (`FixedDurationInput`) on `values()` and `describe()` that narrows via `last(window)` on the frame's `eventTime` role before applying the row cap, honestly reporting `complete: false` (L6, §4.5).
- *O-23, 2026-12-13 (decisions 0030, 0032, 0075, 0149).* On `direct`, `views`, `handlers`, and self-managed `endpoints` (`createSealedHandler()` + `bindSealedParams()`), optional parameters seal into a single route behind `UInt8` presence flags (§10, §12.2; guarded disjunctions finalized for `direct` and `endpoints` and rejected on `views`/`handlers` until measured there). Verification of hosted ClickHouse Cloud managed Query Endpoint URLs continues as an additive Cloud probe in `#264` per decision 0075.
- *O-24, 2026-11-29 (decision 0060).* Canonical source uses a fluent chain with explicitly typed literals (`10:Float64`) and an IR version header (`chdf 0.5.0`, §5.4).
- *O-25, 2026-12-05 (decision 0112).* Sealable modules export `export const queries`, a default object, or named `Frame | ((cat: Catalog) => Frame)` exports alongside optional `export const parameterOptions: ParameterOptions` accepting `SealableQuery` factories; `seal()` auto-detects `{ search: param(...) }` in `distinctValues`/`valueCounts` options queries and records `searchParam` on the sealed options entry in `SealManifest` (verified by `verifyManifest`, §12.2).
- *O-26, 2026-11-29 (decision 0065).* New analytical AST nodes for M2: `limitBy(n, { by })` (`LIMIT n BY`), window ranking kernels `rowNumber`/`rank`/`denseRank` under `over`, and `how: "full"` join with S8 sentinels on both sides. `how: "right"` is omitted (use `left` with swapped inputs), and random sampling stays in raw `sql()` because its output is non-deterministic.
- *O-27, 2026-12-04 (decision 0111).* Result-level operational SLAs (`complete`, `exact`, freshness bounds) stay outside `Plan` and `frame.expect(law.*)` so `planHash` and caches never fragment (§3.1) and `law.*` stays strictly relational/data-level; fail-closed assertions via `ExecOptions` or a pure post-result helper over `Table` remain recorded as future possibilities to revisit if demand arises.
- *O-17, 2026-11-27 (decisions 0026 and 0037).* `neg` of an unsigned integer widens to the next signed integer width (decision 0026); integer `floordiv`/`mod` return the dividend's type and require a matching divisor type (S14); `plus`/`minus` on `Date` return `Date` (§5.1).
- *Presence flags for arbitrary predicates, 2026-11-27 (decision 0032, superseding decisions 0030 and 0031).* All-optional `or` inside `and`, and all-optional `and` inside `or`, emit flag-only guards; `not` pushes down onto criteria so no flag ever sits under `NOT`. Finalized for `direct`; `views` and `handlers` reject guarded predicates in `seal` until measured there (§10, §12.2).
- *Bounded discovery, 2026-11-26 (decision 0030).* On filtered frames, the discovery row bound wraps the table before filters; server caps below bound+overshoot fail with `E-SERVER` (§4.5). O-22 was closed in decision 0111.

**Adopted with the baseline.** Proposed in v0.5 and adopted in decision 0001 (rationale in `docs/history/v0.4-review.md` §6; any item can be reopened via an issue and decision record):
- *P-1, positioning.* Five commitments lead §1; pandas vocabulary framing lives in §5 and §7.
- *P-2, optional parameters.* Omission strips criteria from `and`/`or`/`not`; range bounds are independent; typed optional parameters are non-nullable; invalid usage throws `E-PARAM` (S26).
- *P-3, declarations as AST nodes.* `as`, `annotate`, and `expect` are plan nodes; `Plan.require` is removed (§3.1).
- *P-4, `typed` is static-only.* Erased at runtime and excluded from the ledger (§5.6, §8.3).
- *P-5, sealed hash.* Computed over the exact server execution payload, with `planHash` stored alongside it (§12.2).
- *P-6, offline catalog.* `catalog(snapshot)`, `attach`, `frame(plan)`, and `E-OFFLINE`; `Connection` extends `Catalog` (§4.1).
- *P-7, uniqueness evidence.* Unified definition across L7, S1, S7, S10, and S20; annotated `tieBreakSeq` counts as assumed uniqueness (§8.4).
- *P-8, model inference.* Closed deterministic inference table (§8.5).
- *P-9, L15.* Deterministic compilation as a pure function (§2).
- *P-10, `planHash`.* Synchronous 128-bit fingerprint (§3.1).
- *P-11, `agg`.* Whole-frame aggregation verb (§5.2).
- *P-12, static tightenings.* `select` and laws require non-empty column lists; `expect` takes `check` or `assume`; `values` without counts sorts by value; `Nullable(Nullable)` is statically rejected (contracts).
- *P-13, normative data files.* `verbs.json`, `types.json`, and `errors.json` alongside `reductions.json` (§14).
- *P-14, canonical source in M1B.* Implemented ahead of the console so fixtures can use canonical source (§5.4, §15).
- *P-15, reserved prefix.* `_chdf_` (§10).
- *P-16, literal formats.* Timestamp strings require a zone designator (S15); `search` parameters are always `String` (S25).

---

## 17. Known limits

A consolidated checklist of limitations to review before relying on query results.

**Type checking & compilation**
- Static type rules are provisional until verified against `DESCRIBE` on each target ClickHouse version (§6.1).
- Fractional or out-of-range JavaScript `number` literals paired with `TInt` or `TDecimal` cannot be caught by `tsc` alone and fail synchronously at `.sql()` / `.toIR()` (§6.1, S23).
- Dynamic (`untyped`) frames are checked at plan compile rather than statically by TypeScript.
- Column references resolve by name; reusing a reference on a frame lacking that column passes `tsc` and fails at plan compile with `E-NAME` (§5.1).
- `typed<S>()` and explicit type arguments on `connect`, `catalog`, `view`, and `query` are erased at runtime; an incorrect annotation produces misleading TypeScript types, not wrong SQL, and the returned result schema remains authoritative (§6.2).
- Inside schema-generic TypeScript code, per-`DType` operators do not resolve statically; use `untyped()` and `typed<Out>()` (§5.6).
- Dynamic property access (`r.level`, unlisted `fn.*` server names, untyped `chdf.db`) uses index signatures, requiring `!` or `col(name)` under `noUncheckedIndexedAccess` unless generated catalog types or curated `KnownScalarFn`/`KnownAggFn` names are used.
- Static value suggestions (`TStr<Hint>` and `TInt<W, Signed, Hint>`) are supported on string and `<= 32`-bit integer columns (decision 0119); other types discover values at runtime.
- `checkCausal` and frame laws evaluate against declared roles and assumptions—wrong annotations produce wrong certificates.
- Opaque nodes (`fn.*`, `aggFn.*`, `sql`) disable column pruning, role propagation, and causal checking for anything flowing through them.
- All guarantees apply only to `chdf`'s contract on tested ClickHouse versions; server bugs, untested versions, and items still open in §16 fall outside them. Any formal proof verifies `chdf`'s model of ClickHouse, not the server implementation itself.

**Floating-point & statistical precision**
- Floating-point arithmetic is approximate, and parallel aggregation can alter the least-significant bits of float sums between runs.
- Whether a reduction returns `+0` or `-0` is unspecified (`min` and `max` return whichever zero is encountered first, S3).
- `mean` of 256-bit integers averages in `Float64` (`avgOrNull(toFloat64(x))`)—avoiding overflow at the cost of floating-point precision (S14).
- For integer `mean`, ClickHouse converts the exact intermediate sum to `Float64` before dividing by count (S14). Above $2^{64}$, double rounding can shift the result by 1 ULP (for example, the mean of `UInt64` $2^{64}-1$ and $2050$ returns $2^{63}$ instead of $2^{63}+2048$; experiment E19).
- Reductions returning `Float64` convert inputs to `Float64` before aggregating (S11, owner ruling in decision 0043). Integers above $2^{53}$ and high-precision decimals round prior to aggregation (for example, `median(Int64 max, Int64 min)` yields `0` instead of `-0.5`, matching numpy 2.5 and pandas 3.0; experiment E19). For full precision on ≤64-bit integers, use `exact` (`exact.wavg`, `exact.var`, `exact.std`, `exact.cov` exported from `chdf`, §3.2).
- `wavg` multiplies and sums in `Float64` (§5.3, owner ruling in decision 0041), avoiding integer wrap but losing precision past $2^{53}$ (for instance, weights $-(2^{63}-1)$ and $2^{63}-2$ both round to $\pm 2^{63}$ and cancel; experiment E19). Exact 256-bit integer `wavg` costs 3–4× longer over 50M rows; users needing exact integer weights can write `x.widen().mul(w.widen()).sum().div(w.widen().sum())` (2× cost up to 128-bit sums, 4–6× widened twice—note differing NULL-weight and empty-row semantics) or use `exact.wavg` from `chdf` (§3.2).
- `var`, `std`, `cov`, and `corr` use ClickHouse's `Float64` algorithms (S12), which lose precision on tightly clustered large values (e.g., `Int32` values near $2^{31}-1$ lose digits beyond 7 places in E19; `exact.var`, `exact.std`, and `exact.cov` keep full integer precision, §3.2). Intermediate overflow yields NaN or ±Inf depending on evaluation order (and underflow of tiny deviation products in `corr` can yield ±Inf); infinite inputs yield NaN for `var`/`std`/`corr` and NaN or ±Inf for multi-pair `cov` (decision 0041).
- `ewm` buffers and sorts all values and order positions in each group in memory, scaling linearly with group size (§5.3; `first` and `last` retain only one row). Its `Float64` weight $2^{-d/h}$ underflows to `0` below $\approx 2^{-1074}$, turning a distant infinite value into `0 * Inf = NaN`.
- Float `mod` evaluates $a - b \lfloor a / b \rfloor$ in `Float64` (S14), losing precision when $\lfloor a / b \rfloor > 2^{53}$ (e.g., `1e300 mod 1001` does not match exact integer modulo).

**Decimal arithmetic & overflow**
- `sum` of a decimal wider than 38 digits can silently wrap past 76 digits (S13).
- Decimal arithmetic involving an operand > 128 bits (`Decimal` > 38 digits or 256-bit integer) runs in 256 bits with no wider type available, so overflow may wrap or throw depending on ClickHouse version and operation (E20). A `UInt256` $\ge 2^{255}$ exceeds signed 256-bit decimal range (wrapping on 26.8 and failing on newer servers). `widen()` caps at 76 digits.
- Decimal division that may exceed 256 bits—including `mean` of decimals > 18 digits and all decimal `wavg`—uses ClickHouse's `divideDecimal` (S13). Near the 76-digit limit (76-digit divisors or dividend $-2^{255}$), `divideDecimal` can return an inaccurate quotient, and it throws overflow if the guard-digit intermediate exceeds 76 digits even when the final quotient would fit (E20).
- Mixed-scale comparisons involving a decimal > 38 digits use ClickHouse's native 256-bit rescaling, which can answer wrongly on 26.8 (or with `decimal_check_overflow = 0`) and fail on newer servers when rescaling overflows (S27, E20).
- Checked decimal overflows (S13) can fail a query even on rows discarded by another filter, join, reduction `.where`, or `limit`, because ClickHouse may reorder predicate and expression evaluation (decisions 0064, E20). This always raises an error rather than returning wrong rows. NULL operands never trigger spurious overflow (S13).

**ClickHouse SQL & comparison edge cases**
- Three join key pairs are permanently rejected at compile time with `E-CAPABILITY` (decision 0094): mixed-scale >38-digit decimals (`Decimal256`), `UInt256` paired with signed integers, and composite keys (`Array`, `Map`, `Tuple`, which ClickHouse joins by raw memory bits, violating S27). Cast or join on scalar keys instead.
- S5 float normalization applies to top-level float keys only: floats nested inside `Array`, `Map`, or `Tuple` keys in `groupBy`, `distinct`, or `nunique` remain grouped by raw bits (distinguishing `-0` from `0` and different NaN payloads).
- Executing raw `IN` lists directly against ClickHouse without `chdf` loses S27's signed-zero and NaN protections. ClickHouse also rewrites flat chains of ≥3 equalities into `IN`, which separates `0` from `-0`; `chdf` prevents this by parenthesizing binary `OR` trees, though hand-written SQL remains vulnerable (S27).
- ClickHouse's `optimize_redundant_comparisons` pass (default on in 26.11) can drop primary-key pruning on `LowCardinality` columns with implied bounds (`key = a AND key <= b`, flagged by `advise()` with `A-LC-REDUNDANT-KEY`), and cannot collapse redundant comparisons hidden behind optional-parameter presence flags—potentially scanning more granules while returning identical results (§10). On ClickHouse builds prior to `26.11.1.1609` (`ClickHouse/ClickHouse#129880`), `optimize_redundant_comparisons` can also fold unsatisfiable compound comparisons directly over reductions (such as `sum(x) > 7 AND sum(x) < 0`) to a constant, eliminating every aggregate function from `SELECT` so a keyless query stops aggregating and returns `N` rows instead of `1` (`0` on empty tables); `chdf` isolates compound-only keyless `agg()` measures into a two-stage query to guarantee single-row semantics across all supported engines including `chdb` (§10, #159).
- Legacy-analyzer constant-filter name collision on ClickHouse 26.8 (`enable_analyzer=0`, #162): columns literally named `0`, `_CAST(0, 'UInt8')`, or `CAST(false, 'Bool')` can collide with constant-folded filters. Declared columns isolate into a stage (§10), producing either a ClickHouse type error (59/386) or correct results; however, an *undeclared* column named `0` in a query referencing zero table columns under a false constant filter can return wrong counts on 26.8 with the legacy analyzer (note decision 0075 dropped legacy-analyzer support).

**Catalog, security, wire & local execution**
- Only column types close a domain; constraints, annotations, and observed lists advise and never reject (§4.2).
- Observed value lists reflect a single bounded scan for one identity and may omit values (§4.5).
- ClickHouse lacks foreign keys; dictionary label annotations are human-supplied and unverified.
- Any credential shipped to a browser is public; `chdf` restricts access only through ClickHouse's server-side enforcement (§12).
- Cross-origin web pages without exposed response headers degrade progress reporting and buffered row-count verification (§9).
- Fallback RowBinary responses are always buffered by the server and do not stream incrementally (§9.4).
- In-transit corruption preserving framing and row counts is not detected at the codec layer and relies on TLS (§9.4).
- Node's built-in `fetch` (undici) can crash with an uncaught internal error on mid-stream truncated 4–5 MB gzip responses (§9.4).
- `toLocal()` supports only a listed parity-tested subset of operations (no server-only functions/expressions such as `aggFn`, `final`, `law.causal()`, or `analytics.funnel` offline, and `relativeTime` expressions require an explicit deterministic `{ now }` per L10), and `chdf` executes no runtime writes (compile-only `frame.insertInto()` returns a parameterized `CompiledQuery` without executing I/O).

---

## Appendix A — Lineage Summary (v0.2 $\to$ v0.5)

| Area | v0.2 | v0.3 | v0.4 | v0.5 |
| :-- | :-- | :-- | :-- | :-- |
| Positioning | pandas-like | pandas-inspired, schema first | Same | Five commitments lead §1; pandas vocabulary moves to §5 and §7 |
| Execution & Namespaces | L1, L2 with pack keys on records | Pack keys removed; `.pipe()` | Zero-allocation `frame.c` reuse on schema-preserving verbs | Unchanged column expressions shared between frames; offline `catalog(snapshot)`, `attach`, `frame(plan)` |
| Plan | — | Derived-free canonical plan, Merkle hash | Laws in `Plan.require`; `.as` and `withRoles` outside the plan | Declarations are AST nodes: `as`, `annotate`, `expect`; hash is synchronous and a fingerprint; L15 |
| Discovery & Domains | `hydrateEnums`; observed values inside `ChDtype` | Domains with standing (`closed`, `declared`, `observed`); `info`, `valueCounts`, `values`, `describe`, `observe` | Adds `distinctValues` verb and `counts: false` on `values()` to avoid frequency leaks; static `TStr<Hint>` narrowing on `withRoles` | Deterministic model inference rules (§8.5); `search` parameter always `String` |
| Parameters | Typed `param(name, type)` only | Untyped `param(name)` inferred from paired column (S25); `SealedEntryBase.required` unplumbed | `inRange` accepts `param()` and `ago()`; `param.optional()` plumbs `required: false` end-to-end (S26) | Omission removes criteria, range bounds are independent, `E-PARAM`; sealed once with presence flags |
| Order and uniqueness | Implicit | L7, S1, S10, S20 stated separately | Same | Unified definition of uniqueness evidence and total order (§8.4) |
| Packs | Baked into core AST | Pure functions via `.pipe()`; `untyped()` / `typed()` | Adds schema-derivation helpers (`PreserveCol`, `SumCol`, `MeanCol`, `FloatCol`, `CountCol`) | Single generic pattern (`untyped()` in, `typed<Out>()` out); `typed` is static-only; `AnyFrame` |
| Cost guard | Cached by plan shape only | Parameter-aware `EXPLAIN ESTIMATE` | Adds `guardMode` (`"auto"`, `"preflight"`, `"server"`) | Specification aligned with contracts |
| Sealing | — | Hash-addressed routes and views | Count-free options | Hash covers exact server payload; `planHash` recorded alongside |
| Core bundle | Hard 22 KB gate with solvers + parser | Solvers moved to `qf`; 22 KB `[HYP M1]` | M1A/M1B split; 22–30 KB `[HYP M1]` | Consolidated to 5 entry points (`chdf`, `chdf/sealed`, `chdf/arrow`, `chdf/seal`, `chdf/guide`, decision 0097); ceiling updated per `BUDGETS.md` |

---

## Appendix B — Contract Changes

### B.1 From v0.4 to v0.5

Applied in `spec/contracts.ts`. The first two rows fixed compilation defects in the v0.4 contracts and tests.

| Contract | v0.4 | v0.5 | Rationale |
| :-- | :-- | :-- | :-- |
| `Frame.rename` | Return type violated `Schema` constraint | Wrapped in `AsSchema<...>` | Fixed type-check failure on all compilers |
| `AnyFrame`; `Builders`, `ParameterOptions`, `FixtureLab`, `FrameFn` | Accepted `Frame<Schema>`, to which concrete frames were unassignable | Accept `AnyFrame`; `FrameFn` defaults to dynamic schema | `Frame<S>` is invariant in `S` (§5.6) |
| `Catalog`, `catalog()`, `Connection.attach`, `Catalog.frame`, `AnyConnection` | No offline entry point or path from `Plan` / offline frame to execution | Added; `Connection extends Catalog` | L10, L11, §4.1 |
| `PlanNode`, `ExprNode`, `Plan` | `Plan.require`; no AST nodes for `.as` or `withRoles` | Added `expect`, `annotate`, and `as` nodes; removed `require` | Plans store everything affecting results or verdicts (§3.1) |
| `LedgerSource` | Included `typed` | Removed | `typed<S>()` is erased at runtime (§5.6) |
| `ParamBuilder.optional(name, type)` | `Expr<T, true>` | `Expr<T, N>` | Omission removes criteria; never NULL (S26) |
| `ErrorCode` | `E-UNBOUND` covered both offline frames and parameters | Added `E-OFFLINE` and `E-PARAM` | One clear meaning per code (§13) |
| `ValuesOptions` | Allowed `counts: false` with `order: "count"` | Discriminated union: without counts, order is by value | Enforced statically at low cost |
| `law.unique`, `law.notNull`, `Frame.select`, `ExpectOptions`, `t.Nullable` | Allowed empty lists, `check` + `assume` together, and `Nullable(Nullable)` | Rejected statically | Enforced statically at low cost |
| `Frame.agg` | Whole-frame aggregation required `groupBy([])` | Added `agg()` | §5.2 |
| `CompiledQuery.relative` | `{ name, back }` | Added `type` | Enables external clients to bind relative parameters (§3.1) |
| `SealedEntryBase` | `hash` over plan and compiler version | `hash` over server execution payload; added `planHash` | Enables additive deploys (§12.2) |
| `Roles.uniqueOrder`, `planHash`, `Frame.typed`, `Frame.bind` | — | Clarified doc comments | §8.4, §3.1, §5.6, S26 |
| `snapshotVersion`, `sealVersion` | `"0.4"` | `"0.5"` | Version bump |

### B.2 From v0.3 to v0.4

As shipped in `Chframe_V0_4_Contracts.ts` (correcting four inaccurate rows from the original v0.4 appendix):

| Contract | v0.3 | v0.4 | Rationale |
| :-- | :-- | :-- | :-- |
| `TimeAccessors.inRange` | `(from: string \| Date, to: string \| Date)` | Accepts `Lit<T> \| Placeholder<string> \| TimeBoundExpr` | Supports parameterized ranges (`param("from")`) and relative windows (`ago("24h")`, S15, S25) |
| `Placeholder` & `param` | `Placeholder<Name>`, always required | `Placeholder<Name, Required extends boolean = boolean>`; adds `param.optional(...)`, `optional?: true` on `param` nodes, and `ParamInfo.required` | Connects `SealedEntryBase.parameters[].required` and defines optional filter parameters (S26) |
| `Frame.distinctValues` & `ValuesOptions.counts` | Only `valueCounts` (always emitted `count`) | Adds `distinctValues(col, opts)` returning `Frame<{ value }>` and `ValuesOptions.counts` | Prevents volume/frequency disclosure on public sealed pages and avoids unnecessary count state (§4.4, §12.2) |
| `Frame.withRoles` | Returned `Frame<S>` unchanged | `withRoles<const R extends ScopedRoles<keyof S & string>>(roles: R): Frame<WithRoleHints<S, R>>` | Inline string dimension `values` statically narrow `TStr<Hint>` for editor autocompletion (§4.3) |
| `Frame.bind` | Accepted scalar JS primitives and `null` | Also accepts arrays, and `undefined` to omit optional parameters (S26) | Clean execution of optional form filters |
| `QueryBudget.guardMode` | Implicit pre-flight `EXPLAIN ESTIMATE` | `"auto" \| "preflight" \| "server"` | Eliminates 1 RTT on Cloud when server read limits are changeable (§11.1) |
| `Codec` | No RowBinary | Added `"row_binary"` | Enabled M0 benchmarking (§9.3, O-2) |
| Pack type helpers | Only `untyped()` / `typed<Out>()` | Exported `PreserveCol`, `SumCol`, `MeanCol`, `FloatCol`, `CountCol`, `NumericKey` | Enables packs like `ts.ohlcv` to derive exact output types (§5.6) |

---

## Appendix C — Adopted from Bend 2

Bend 2 is a proof-checked programming language designed for AI-assisted engineering. `chdf` adopts its verification discipline rather than its implementation technology.

| Bend 2 | `chdf` | Reference |
| :-- | :-- | :-- |
| Humans author laws; agents write proofs and cannot ship without them | Humans own `LAWS.md` and `fixtures/`; agents may write implementation and tests | §14 |
| Breaking a law fails verification | `expect(law)` must be proved, or explicitly checked or assumed | §8.3 |
| Unchecked escapes are explicitly marked (`@unsafe`) | A single ledger records every assumption and opaque node | §8.3 |
| A small kernel re-checks larger untrusted passes | The compiler kernel validates plans before and after untrusted passes | §3.5, §10 |
| Explicit documentation of trust boundaries | Trusted-base statement, per-law evidence levels, and consolidated known limits | §2, §3.5, §17 |
| Effects are explicit in types and enumerated | Closed effect list; every non-Promise API is pure, and `now` is an explicit argument | §3.4, L10 |
| Recursion terminates unless explicitly marked | Fixed pass count with bounded AST constructs and plan size limits | L13 |
| Content-addressed packages | Plans use Merkle hashes; sealed queries are addressed by SHA-256 | §3.1, §12.2 |
| Affine single-ownership values | Result buffers have a single owner and move across threads without copying | §9.7 |
| `bend guide` prints the full language for agents | `chdf guide` plus canonical source syntax for plans | §3.2, §5.4 |