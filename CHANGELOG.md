# Changelog

All notable changes to `chdf` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) — see [`docs/semver.md`](docs/semver.md) for 1.0 stability tiers, exclusions, support windows, and deprecation policy.

## [Unreleased]

## [0.5.0-beta.0] — 2027-01-01

### Added

- **Guardrailed AI & MCP server (`@chdf/chdf/mcp`, `chdf mcp`, `#714`, `#742`, [`decisions/0237`](decisions/0237-guardrailed-mcp-server-and-llm-tools.md), [`decisions/0242`](decisions/0242-widen-catalog-and-connection-variance.md)):**
  - Zero-dependency, runtime-neutral MCP JSON-RPC 2.0 server (`createMcpServer`, `serveMcpStdio`, `createMcpHandler`) and multi-provider LLM function-calling adapters (`toLlmTools`, `executeLlmToolCall` for OpenAI, Anthropic, and Gemini).
  - Exposes `chdf://catalog/schema`, `chdf://guide/summary`, `chdf://models/<name>`, and `chdf://manifest/queries` resources alongside guardrailed tools enforcing `maxScanRows`/`maxScanBytes`, `maxRows`, `requireCausal`, `redactColumns`, `RequestPolicy`, `authorize()`, and disabled-by-default `query_safe_plan` (`allowSafePlans: false`).
- **Typed writes, refreshable MVs & partition backfills (`#715`, [`decisions/0238`](decisions/0238-typed-inserts-exec-refreshable-mv-and-backfill.md)):**
  - Added `Connection.insert()` (L8-quoted, chunked, typed `RowBinary` / `JSONEachRow` writes), `Connection.exec()` (for `CompiledQuery`, `Frame.insertInto()`, and `ExecStatement` with automatic affected-table cache invalidation), `synthesizeMv({ mode: "refreshable", refresh })` (`REFRESH EVERY|AFTER`, `OFFSET`, `RANDOMIZE`, `DEPENDS ON`, `APPEND`, `EMPTY`, `SETTINGS`), and `synthesizeBackfill()` (`insertSelect` and `replacePartition` modes).
- **Schema-as-code DDL, migrations & catalog seeding (`@chdf/chdf/ddl`, `chdf migrate`, `chdf seed`, `#716`, `#734`, [`decisions/0239`](decisions/0239-schema-as-code-ddl-migrations-and-seeding.md), [`decisions/0241`](decisions/0241-declaration-parity-local-seed-and-guide-integration.md)):**
  - Zero-dependency `defineTable()`, `snapshotFromTables()`, L8-quoted `planMigration()` (gating destructive drops behind `--allow-destructive`), Cloud-to-local engine mapping (`mapToLocalEngine()`, `snapshotToDdl()`), `seedCatalog()`, `executeDdlStatements()`, and `localConn.seedCatalog(snapshot, options?)` refreshing `ch.db` in place.
- **Sealed JSON/NDJSON REST, incremental streaming, keyset cursors, `@chdf/chdf/react` & 9 domain pack macros (`#717`, `#734`, `#735`, [`decisions/0240`](decisions/0240-sealed-rest-streaming-cursors-react-and-packs.md), [`decisions/0241`](decisions/0241-declaration-parity-local-seed-and-guide-integration.md)):**
  - Content-negotiated JSON (`application/json`) and NDJSON (`application/x-ndjson`) REST responses with `Vary: Accept` on `createSealedHandler()` and `createSealedClient()`.
  - Incremental `RowBinary` streaming (`streamRows()` / `streamBatches()`) without whole-response buffering.
  - S2-aware keyset cursor pagination via `Frame.after(cursor)` / `LocalFrame.after(cursor)`, `encodeCursor()` / `decodeCursor()`, and `Table.nextCursor(keys)`.
  - Zero-dependency `@chdf/chdf/react` (~`4.9 kB` gzipped) exporting `sealedQueryKey`, `sealedQueryOptions`, `sealedInfiniteQueryOptions`, and `createSealedResource` for TanStack Query v5, SWR, and React 19 `use()`.
  - 9 new dual-mode safe-IR pack transforms (`ops.replicaHealth`, `ops.diskCacheHealth`, `ops.dictionaryHealth`, `otel.counterRate`, `otel.histogramQuantiles`, `genai.retrievalMetrics`, `genai.conversationSummary`, `analytics.userPaths`, `analytics.cohortLtv` — `63 → 72` transforms across 7 packs) plus static `EntityKeysOfFrame<F>` / `SingleEntityKeyOfFrame<F>` propagation across role-defaulted pack transforms (`#735`).
- **Zero-ceremony auto-hydration & daily DSL/CLI ergonomics (`638 → 678` contract members, `17 → 20` subpaths, `#672`–`#676`, `#706`–`#709`, [`decisions/0224`](decisions/0224-dsl-expr-frame-ergonomics.md)–[`decisions/0233`](decisions/0233-dsl-repl-notebook-cli-ergonomics.md)):**
  - Static TypeScript schema inference for `fromRows()`, `fromCsv()`, `fromTsv()`, `fromJson()`, `fromNdjson()`, `toLocal()`, and `fromArrow({ columns })`.
  - Single-file self-contained `catalog.ts` generation via `chdf pull --module catalog.ts` (`moduleOf()`, `typesOf()`, `typesDirOf()`), offline DDL & Standard Schema hydration (`fromDdl()`, `fromStandardSchema()`, `chdf pull --ddl`), `ch.file()` auto-DESCRIBE, and `chdf init` scaffolding `catalog.ts` + `chdf.example.ts` + `tsconfig.json`.
  - `compiled.format()` / `formatSql()`, custom Node/Deno/Jupyter pretty-inspection, `chdf query <expr|module>`, interactive `chdf repl`, `Frame.tail()`, `Expr.pctOfTotal()`, `Frame.assertUnique()`, and curried multi-frame packs.
- **Documentation, Playground, IDE & agent hooks (`#736`, `#737`, `#744`):**
  - Published `llms.txt` & `llms-full.txt` alongside 5 new VitePress narrative guides (Auto-Hydration, Guardrailed AI & MCP, Writes & Refreshable MVs, Schema-as-Code DDL, Sealed REST/Streaming/React), modernized `examples/`, and 3 new CI-checked examples (`mcp-analytics-agent`, `ddl-and-writes`, `react-sealed-cursors`).
  - Expanded Interactive Playground to **30 standalone recipes** with browser-safe Wave B–D globals (`formatSql`, `encodeCursor`/`decodeCursor`, `fromDdl`, `fromStandardSchema`, `defineTable`, `planMigration`, `snapshotToDdl`, `synthesizeBackfill`, `createMcpServer`, `toLlmTools`, and `@chdf/chdf/react`) and refreshed UI cheat-sheet palette.
  - Added isolated non-exported top-level `const` preview execution (`Preview SQL` / `Preview Rows`), `catalog.ts` workspace activation, and Wave D4 pack detection in `editors/vscode/`.

### Performance

- **Core headroom & lazy pull chunk (`#710`, [`decisions/0234`](decisions/0234-connect-pull-decoupling-and-bundle-headroom.md)):** Decoupled `src/pull-runtime.ts` and split `error-fixes.json`/`advisory-fixes.json`, preserving every hard ceiling in `BUDGETS.md` (`core.gzip` < `512 kB`, `packs.qf.single.gzip` `38.5 kB` < `40 kB`).
- **Compiler, I/O, LocalFrame & TypeScript throughput (`#711`, `#713`, [`decisions/0236`](decisions/0236-io-local-throughput-and-nominal-expr-hovers.md)):** Plan-template `.bind()` compilation cache (`3.59 ms → 21.7 µs`, **165× faster**), `instantTicks()` (~**4× faster**), steady-state `fromRows()` (**4.0×**, `1.09M rows/s`) & `fromCsv()` (**2.85×**, `527k rows/s`), vectorized `LocalFrame` 50k `filter.groupBy.agg` (**24.5× faster**, `510 ms → 20.8 ms`), and nominal `Row*Expr`/`Agg*Expr` sub-interfaces cutting wide-catalog TS 7.0 instantiations by `-13.1%` (`788k → 685k`) and `spec/` instantiations by `-31%`.
- **ClickHouse SQL index pruning (`#712`, [`decisions/0235`](decisions/0235-indexed-nullable-isin-and-monotonic-resample.md)):** Indexed `Nullable` `isIn(subquery)` (`Granules: 100/100 → 1/100` on `MergeTree ORDER BY`), monotonic `resample()` bucket expressions, and single-scan `WITH FILL` (`ReadFromMergeTree=1` + `AggregatingInOrderTransform=true`).

### Changed

- **Widened `Catalog` / `Connection` variance (`#742`, [`decisions/0242`](decisions/0242-widen-catalog-and-connection-variance.md)):** Widened accepting `Catalog` and `Connection` positions (`AnyConnection`, `SealOptions.catalog`, `MvSynthesisOptions.catalog`, `SealableQuery`, `semanticOverlay`, `McpServerOptions.conn` / `.catalog`) to `<any, any>` / `<C, any>` so typed-semantics catalogs pass without casts.
- **Intrinsic additive roles (`#704`, [`decisions/0230`](decisions/0230-intrinsic-rollup-additivity-and-totals-advisories.md)):** Non-distinct `count()` and plain numeric `sum()` synthesize inferred additive roles while preserving qualifiers and safety drops (`withTotals`, `distinct`, duplicating joins).

### Fixed

- **Pre-0.5 audit & Wave A–E hardening (`#652`–`#670`, `#702`, `#703`, `#705`, `#734`):**
  - Preserved `Nullable(Tuple/JSON)` in `union()` & `specOf`, serialized JSON in `toArrow()`, bounded sliced UTF-8 decoding (`#702`); fixed `gwCache` `Vary`/auth isolation and `basePath` `E-TYPE` error code (`#703`); fixed `resolveDdlRunner()` HTTP `Connection.exec()` dispatch and `Frame.after()` crash/verb-index drift after `join()` (`#734`); enforced strict TS 5.0 & TS 7.0 `dist/*.d.ts` parity in `verifyDist()`.
  - Eliminated published `dist/packs/*.js` tree-shaking leaks (`#668`), closed `checkCausal()` soundness bypasses on `dedup`/`limitBy`/lossy casts (`#662`), fixed `RequestPolicy`/`toJsonSchema`/`replayNode` (`#664`), `synthesizeMv()` DDL soundness (`#666`), `RowBinary` negotiation for Arrow-free sealed clients (`#665`), native JSON wireSql/RowBinary/UTF-8 exceptions (`#652`), Arrow `LowCardinality(UUID)`/sliced List decoding (`#653`), `LocalFrame` `topK`/`groupArray`/pre-1970 timestamps (`#654`), source virtual columns (`#655`), empty MergeTree estimates & OPFS cache races (`#656`), schemaless compiler edge cases (`#657`–`#660`), window roles in `filter`/`sortBy` (`#661`), advisor/ledger proofs (`#663`), CLI flags (`#667`), pack correctness (`#669`), and Playground/Monaco sync (`#670`, `#705`).

## [0.4.0-beta.1] — 2026-12-26

### Added

- **DSL, IR, expression & formula parity (`515 → 638` contract members, `31 → 44` verbs, `96 → 101` closed built-ins, `44 → 48` error/advisory codes):**
  - **Frame composition & reshape sugar (`#569`, `#580`, `#627`):** `fillNull()`, static non-null narrowing `dropNull()`, `cast()`, `assignEach()`, `countBy()` / `Grouped.count()`, variadic `groupBy()` & `dedup("a", "b", { orderBy, tieBreak })`, `topN()`, mixed `select()`/`selectMatching()`, `withTotals()`, `withRollup()`, `withCube()`, `pivot()`, `unpivot()`, `sample()`, role-defaulted `resample({ on })`, `latestBy()`, and `asofJoin({ time })` (plus single-string `time: "ts"`).
  - **Window, join & reduction ergonomics (`#571`, `#580`, `#629`):** Reusable `window()` specs, single-call ranking kernels (`rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, `nthValue`), `lag()`/`lead()`/`shift()` with `WindowSpec` + `{ default }` (supporting untyped `param()` and lossless numeric widening), centered/forward `roll({ preceding, following })`, typed `quantiles()`, `topK()`, `windowFunnel()`, mapped & role-defaulted `asofJoin()`, `crossJoin()`, `fullJoin()`, and inline join `{ select }`.
  - **Expression & constant composite literals (`#570`, `#574`, `#596`, `#630`):** 3-arg & Agg-grain `when()` with exact nullability, `divOrNull`/`divOrZero`, `isFinite`/`finiteOrNull`, `tryCast`, `eqNullSafe`, `all`/`any`, `notIn`, `concat`/`concatWs`, `rsub`/`rdiv`, literals & constants beside aggregates (`LitExpr`/`PeerArgMap`) and bare booleans in `and()`/`or()`, and L8-parameterized constant `Tuple`, `Map`, and nested `Array` literals in `lit()`.
  - **Formula parity (`#576`, `#612`, `#619`):** SQL infix `is [not] null` & `[not] like`/`[not] ilike`, `??` nullish coalescing, `cast()`, `not(...)`, `abs`/`floordiv`/`isNaN`/`nanToNull`, in-formula `.over()`/`.cum()`/`.roll(preceding, following)` & interpolated `WindowSpec`, `quantiles`/`topK`/`windowFunnel`/`lag`/`lead`/`eqNullSafe`/`inRange`/`widen`/`dt.parse({ type, tz, format })`, standalone unbound/role deferral, and `TAny` default typing.
- **Dual-mode domain packs (`#573`, `#626`, `#628`):**
  - All **62** single-frame transforms across all 8 domain packs (`ts`, `qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, `ops`) now support both direct `pack.fn(frame, opts?)` and piped `frame.pipe(pack.fn(opts?))` calling on `Frame` and `LocalFrame`, preserving `DynamicSchema` and full static output typing.
  - `ts.ohlcv({ on, every, price })` defaults `orderBy` to `on` (plus `tieBreakSeq` if declared); `genai.latencyMetrics()` and `genai.evalSummary()` accept optional `{ model }`.
- **Roles, laws, advisories & semantic layer (`#577`, `#578`, `#597`, `#599`, `#600`, `#625`):**
  - Ergonomic `Roles` input (string durations, record maps, bare `knownAt`/`recordedAt`), multi-law `expect([...])`, dynamic `law.in` arrays, `tableRef`/`Catalog.table` role shorthand, and `.text` summaries on `advise()`/`checkCausal()`.
  - Added `A-ROLLUP-DROPPED` (`#599`), `A-DECIMAL-SCALE` (`#600`), and `A-ROLE-DERIVED` (`#597`) advisories.
  - Semantic model authoring (`createModel(source, overlay)` inferring `Sem`, typed derived measures, static `SummarizedSchema`, `SemanticTable.select()`, `safeValidateRequest()`, filter shorthand) and richer `toJsonSchema()` (multi-hop `maxHops`, recursive `$defs`, `compare`/`rollup` columns, per-table `allOf`, self-referential relations, native `col.str.icontains()`/`ilike()`).
- **Local execution, Table serialization, execution ergonomics & MV synthesis (`#572`, `#575`, `#579`, `#620`, `#621`, `#626`, `#629`, `#630`):**
  - Direct `toLocal(rows, schema?, options?)`, `Table.toSerializableRows()`, `toJson()`, `toCsv()`, `toNdjson()` (zero-dep, sealed-isolated), `Frame.exists()`/`count()`, options-first `scalar({ strict: true })` with narrowed non-`undefined` return types, `Symbol.asyncDispose`, inline terminal/SQL params, `connect(url)`/`connectFromEnv()` (with `CHDF_SNAPSHOT` and comma-separated `CHDF_DATABASE`), static token auth, and `LocalConnection` openers (`.r2()`, `.url()`, `.postgres()`, `.mysql()`, `.iceberg()`, `.icebergS3()`, `.deltaLake()`).
  - Full `LocalFrame` parity (`withRoles`/`roles`, `values`, `bind`/`param()`, `advise`, `checkCausal`, `semiJoin`/`antiJoin`, `expect`/`validate` on joins, `LocalProof` & S1 `E-ORDER`, `toArrow`, `.ledger()`).
  - Expanded [`synthesizeMv()`](src/mv.ts) (`#630`, [`decisions/0221`](decisions/0221-mv-kernels-partitions-and-composite-lit.md)) with 8 new native `-State`/`-Merge` kernels (`quantiles`, `topK`, `groupArray`, `groupUniqArray`, `stringAgg`, `any`, `anyLast`, `windowFunnel`) and L8-validated timezone-aware & tuple `partitionBy` expressions.
  - CLI & sealing DX: `./catalog.json` auto-discovery, short flags, `SealOutput.endpoints` & detached `endpointsSignature` / `endpoints.sig`, `chdf seal --allow-unsafe-static-keys`, multi-target `--prune`, repeated `--db`/`--table`/`--exclude`/`--target` flag merging, and `chdf pull --overlay` accepting raw `TableSemanticsOverlay[]` arrays from `semanticOverlay()`.

### Changed

- **Honest sealed completeness (`L6`, `#595`, [`decisions/0195`](decisions/0195-sealed-completeness-and-approximate.md)):** `createSealedClient().run()` and `stream()` now report `meta.complete: "unknown"` with `meta.incomplete: { reason: "unverified" }` by default because a sealed client cannot observe the server login's overflow modes. Callers whose server profile enforces `result_overflow_mode = 'throw'`, `read_overflow_mode = 'throw'`, and `timeout_overflow_mode = 'throw'` can opt in with `createSealedClient(manifest, { ..., assumeThrowOverflow: true })` to receive `meta.complete: true`.
- **Manifest `sealVersion: "1.1"` for approximate columns (`#595`, [`decisions/0195`](decisions/0195-sealed-completeness-and-approximate.md)):** `seal()` now emits optional `approximate` column lists on manifest entries when non-empty and bumps `sealVersion` to `"1.1"` whenever any entry carries `approximate` (keeping `"1.0"` otherwise for full backward compatibility with deployed v1.0 clients). `createSealedClient()` propagates `entry.approximate` to `meta.approximate` on `run()` and `stream()`. Update deployed clients before sealing queries with approximate reductions.
- **Unified `Frame.show()` default & row prototypes (`#621`, `#626`):** `Frame.show()` now defaults to 20 rows (matching `LocalFrame.show()`, CLI, and Playground), and `Table.rows()` / `toObjects()` / `first()` consistently yield plain `{}` objects (`Object.defineProperty` isolating `"__proto__"`).
- **Standardized missing `eventTime` error code (`#623`, [`decisions/0215`](decisions/0215-error-message-polish-and-eventtime-role-code.md)):** Missing `eventTime` roles now consistently throw `E-ROLE` across `resample`, `last`, `roll({ window })`, `windowFunnel`, `summarize`, `values({ window })`, `latestBy`, and `asofJoin`.
- **Playground SPA synced with core (`#626`, [`decisions/0217`](decisions/0217-sync-packs-cli-seal-env-sources-playground.md)):** Removed the forked browser `seal()` copy in `demo/src/sandbox.ts` in favor of re-exporting core `src/seal.ts`, synced Monaco globals/types and offline terminal captures (`one`/`maybeOne`/`count`/`exists`/`show(20)`).

### Fixed

- **Compiler, execution & local bugs (`#594`, `#601`, `#611`–`#618`):**
  - Join `validate: true` checks the exact side(s) named by `expect` (`#594`) with accurate runtime check suggestions (`#601`); mapped `join({ select })` preserves right keys (`#613`); `join({ where })` supports joined-scope deferred formulas (`#614`).
  - Enforced `E-ORDER` & ledger recording on `ntile`/`percentRank`/`cumeDist`/`nthValue` (`#611`), exact `DateValue`/`InstantValue`/`DecimalValue` round-tripping across compiler & `chdf/sealed` (`#612`), `tableRef({ roles }).final()`/`insertInto()` unwrapping (`#613`), `pivot()` UTC midnight `Date` & `dictGet` (`#613`), `filter({ arrayCol })` & schemaless `inRange("YYYY-MM-DD")` (`#613`), and `LocalFrame` compound-agg nullability / L6 `meta.approximate` / L2 frozen `.c` (`#614`).
  - Fixed probe row budgets (`head`/`one`/`maybeOne`/`scalar({ strict: true })`), `source.settings` forwarding, `.cached()` on all terminals, and abort-safe ref-counted `Scheduler` dedup (`#615`).
  - Hardened `createSealedHandler` against `format`/`query_id` param collisions and unbounded `cacheableGet` buffering (`maxResponseBytes`), looped `seal()` `nowName`, excluded internal `__options__` aliases from `sealedTypesOf()`, and added `result_overflow_mode = 'throw'` to recommended `CREATE SETTINGS PROFILE` SQL (`#595`, `#616`, `#626`).
  - Fixed `summarize({ where })` combinator crashes, `rollup()` `wherePinsEt`/aliased `by`/single-element `IN` replay, and `Decimal` `compare` `_pct` truncation to `Float64` (`#617`).
  - Fixed `connectLocal()` database creation, `loadTable()` target database, in-place `refresh()` preserving cache/options, CLI `check --require-causal` & `explain --mode`, `otel.apdex()` S4 `null` on empty input, and `toNdjson()` `"__proto__"` preservation (`#618`).
- **Advisor, errors & documentation accuracy (`#598`, `#622`, `#623`, `#624`):**
  - Fixed `advise()` blind spots and false positives (`A-EWM-LARGE`/`A-EXACT-LARGE` recursive walk, `withTotals()` `A-CTE-RESCAN`, capped `head`/`limit` `A-KEY-FILTER`, monotonic widening casts + `eqNullSafe`/`inSubquery` key pruning, left-side `A-FANOUT`) (`#624`).
  - Fixed contradictory error messages/suggestions across roles, composite literals, `LocalFrame.distinctValues`, unsorted `limit`/`dedup`, `Date` precision-0 comparisons, and `isIn([param(...)])` (`#623`).
  - Fixed `docs.json` / `guide()` / `lookupDoc()` drift (including `head`/`show`/`semanticOverlay`/`seal`/`chdb`/`toLocal`), documented all missing subpath exports, and verified every `docs.json` example compiles offline (`#598`, `#622`).

## [0.4.0-beta.0] — 2026-12-21

### Added

- **Expressiveness, built-ins, reductions & formula parity (`358 → 515` contract members, `96` closed built-ins, `31` verbs, `44` error/advisory codes):**
  - Centralized built-in registry (`src/builtins.ts`), Wave H built-ins & window kernels, typed `str.replaceRegex` ([`decisions/0150`](decisions/0150-wave-h-builtins-and-insert-into.md), [`decisions/0153`](decisions/0153-str-replace-regex.md)), and compile-only `insertInto()`.
  - Typed uncorrelated scalar `subquery()` usable inside `filter()`, `agg()`, and `col.isIn(frame)` ([`decisions/0155`](decisions/0155-scalar-subquery.md), [`decisions/0177`](decisions/0177-group-array-mv-argmax-subquery.md)).
  - Typed collection & pick reductions (`groupArray`, `groupUniqArray`, `stringAgg`, `any`, `anyLast`), composable `argMax`/`argMin` with `.where()` and sort keys, plus `synthesizeMv()` support for `argMax`/`argMin`/`first`/`last` ([`decisions/0158`](decisions/0158-typed-argmax-argmin-reducers.md), [`decisions/0177`](decisions/0177-group-array-mv-argmax-subquery.md)).
  - Non-scalar `Array`/`Map`/`Tuple`/`JSON` outer joins (`left`, `right`, `full`, and `left asofJoin`) via ClickHouse empty defaults (`S8`), schema-widening `unionByName()`, `dedup()`, and `qualify()` ([`decisions/0178`](decisions/0178-nonscalar-outer-joins-unionbyname-dedup-qualify.md)).
  - Scalar ergonomics (`nullIf`, `clamp`, `mapValues`, `between` expression bounds & exclusive options, 17 new `str`/`arr`/`map`/`tupleField`/`jsonHas`/`jsonKeys` built-ins), `dropMatching`/`renameWith`, readable `toSource()`, full `formula.ts` parity (`if`/`when`/`in`/`between`/`dictGet`/`ago`/`subquery`/`.where()`/`.distinct()`), extended `law.between`/`law.in`, filter-proved `law.notNull`, and expanded `CHECK` recognition ([`decisions/0179`](decisions/0179-scalar-ergonomics-formula-parity-law-proofs.md)).
  - Calendar & period-end date primitives, safe temporal casts (`DateTime` → `Date32`, precision upcasts), and `{ tz }` on `addMonths`/`addDays` ([`decisions/0157`](decisions/0157-calendar-period-end-date-primitives.md), [`decisions/0171`](decisions/0171-temporal-casts-tz-and-calendar-primitives.md)).
  - Exact `Decimal(P,S)` quantiles/median (O-5) and View vs. Refreshable Materialized View (RMV) catalog metadata ([`decisions/0160`](decisions/0160-view-and-rmv-catalog-metadata.md)).
- **Roles, branding, causality, and static advisor intelligence:**
  - Identifier numbering schemes (`A-SCHEME-MISMATCH` across joins, `eq`/`ne`/`isIn`, and `union`), nominal entity-ID branding with explicit `expr.unbrand()`, column domain/regex contracts, `PROJECTION`/`INDEX` extraction in `chdf pull` (`A-KEY-FILTER`), `A-VIEW-SCAN`, view `.final()` guard, and monotonic key pruning fixes ([`decisions/0152`](decisions/0152-projections-and-skip-indexes-in-snapshots.md), [`decisions/0154`](decisions/0154-identifier-schemes-and-advisory.md), [`decisions/0161`](decisions/0161-entity-id-branding-and-domain-contracts.md), [`decisions/0173`](decisions/0173-unbrand-view-scan-and-pruning-advice.md)).
  - Dual-clock bitemporal support (`knowable_at` + `recorded_at`/`ingested_at`) in `checkCausal()` and `asofJoin()` ([`decisions/0159`](decisions/0159-dual-clock-bitemporal-causal-and-asof.md), [`decisions/0167`](decisions/0167-causal-roles-bitemporal-seams.md)).
  - `A-INT-WRAP`, `A-EXACT-LARGE`, `A-WIDE-STRING`, and `A-RIGHT-UNFILTERED` advisories.
- **Object storage & data lake sources (`@chdf/chdf/sources`):**
  - Added L8-safe `r2`, `s3Tables`, `icebergS3`, and `catalogTable` builders, S3 virtual columns, static seal key validation, and [`docs/object-storage-and-iceberg.md`](docs/object-storage-and-iceberg.md) ([`decisions/0180`](decisions/0180-object-storage-sources-and-seal-static-keys.md)).
- **Runtime, caching, transport, sealed gateway & local analytics:**
  - Typed `createSealedClient<Manifest>()` (`chdf seal --types`), built-in opt-in `cors` & cacheable `GET`, Ed25519 runtime verification, multi-target `seal()`, and `chdf seal` / `createSealedHandler()` hardening ([`decisions/0147`](decisions/0147-sealed-hardening-secrets-hygiene-and-chdb-async.md), [`decisions/0170`](decisions/0170-sealed-typed-client-cors-ed25519-multitarget.md)).
  - `CacheHandle` stats/invalidation/bypass, bounded schema/estimate caches, rich `QueryEvent` & OTel `traceparent` hook, custom `fetch`, Cloud JWT 401 refresh, buffered stream retry, client-side `maxResultBytes`/`maxResultRows`, and Arrow LZ4/Zstd negotiation ([`decisions/0146`](decisions/0146-runtime-observability-fetch-and-jwt-refresh.md), [`decisions/0174`](decisions/0174-cache-telemetry-retry-arrow-compression.md)).
  - `Table`/`Value` JS interop (`toNumber`/`toDate`/`toJSON`/`toObjects`/`toMarkdown`/`one`/`maybeOne`/`AnyTable.col`), `connectLocal().exec()` & isolated `:memory:`, HTTP default database/session parity, and `toLocal()` differential parity across built-ins, windows, full joins, and all 7 domain packs ([`decisions/0151`](decisions/0151-tolocal-coverage-expansion.md), [`decisions/0169`](decisions/0169-table-chdb-connect-io-ergonomics.md), [`decisions/0172`](decisions/0172-tolocal-parity-and-packs-local-execution.md)).
  - Deterministic `toJsonSchema()` for query parameters and rows in `@chdf/chdf/io` and semantic layer (`matches`/`like`/`ilike`/drill-through/`recordedAt`) ([`decisions/0176`](decisions/0176-model-cli-info-ide-dx.md)).
- **Domain packs (`qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, `ops`):**
  - `@__PURE__` tree-shaking annotations and per-pack size budgets ([`decisions/0144`](decisions/0144-pack-treeshaking-budgets-and-wk-geojson-stub.md)), naming conventions ([`decisions/0148`](decisions/0148-pack-naming-conventions.md)), modularized `src/packs/qf.ts`, aligned `qf` metric conventions & reference oracles, static output schemas, and Wave H fidelity updates across `otel`, `ops`, `analytics`, and `genai`.
  - `qf` portfolio analytics (`rollingSharpe`, `exposure`, Brinson attribution), `macro` dual-clock & `periodEndSnapshot`, `ops.refreshableViewHealth()`, pack optimizations using `argMin`/`str.extract`/`.over()`, and uniform measure roles (`#537`).
- **CLI, docs site, Playground, IDE & release readiness (M6 prep):**
  - Added `chdf init`, `chdf diff`, `chdf explain`, `--json` outputs, Int64 params, rich `info()` metadata, and `chdf pull --table`/`--exclude` ([`decisions/0166`](decisions/0166-pull-table-filter-tuple-json-and-rmv-clauses.md), [`decisions/0176`](decisions/0176-model-cli-info-ide-dx.md)).
  - Launched VitePress docs site (`site/`, generated API/pack/error pages, CI-typechecked `examples/`, `docs/semver.md`, `docs/ide.md`, `docs/limitations.md`, `tools/check-links.ts`), unified Tufte design system across Docs & Playground, and Cloud/Bitemporal & Raw SQL Migration cookbooks ([`decisions/0149`](decisions/0149-m6-1-0-scope-semver-and-open-questions.md)).
  - Upgraded Interactive Playground to **23 standalone recipes** (S3/R2/S3 Tables/Iceberg & enriched bitemporal finance showcase), `#code=`/`#lesson=` shareable permalinks (preserving `#plan=` Safe Mode `L11` isolation), Share/Explain/Download `.sql`, Local DB **Test Connection**, and `ChdfError.verb` highlighting.

### Changed

- Raised `core.gzip.max` to `512 kB` (adding `core.typical.gzip` tree-shaken tracking), `guide.gzip.max` to `64 kB`, and `packs.qf.single.gzip.max` to `40 kB` ([`decisions/0145`](decisions/0145-core-budget-512kb-and-spec-rulings.md), [`decisions/0162`](decisions/0162-raise-guide-and-pack-single-ceilings.md)); struck unimplemented pandas-parity claim from `spec/spec.md`.
- Added `"default"` condition to all ESM exports for direct Node `>= 22.18` CommonJS `require("@chdf/chdf")` compatibility (`#499`).
- Updated devDependencies (`typescript` `7.0.2` → `7.1.2`, `@types/node` `26.6.11` → `26.6.12`, Demo `@fontsource/*` patches) and upgraded GitHub Pages deployment actions to Node 24 (`#544`, `#545`, `#566`).
- Switched `nightly.yml` and `release.yml` to `mirror.gcr.io` + 2-container profile loop with distroless ClickHouse `26.12+` `/ping` health checks and per-branch concurrency (`#528`, `#559`).

### Fixed

- Isolated compound-only keyless `agg()` measures into two stages (`#159`, [`decisions/0156`](decisions/0156-keyless-aggregate-fold-isolation.md)).
- Aligned single-float `argMax`/`argMin` NaN handling, composite nullability, and S10 tie-break audit (`#521`, [`decisions/0163`](decisions/0163-argmax-argmin-nan-composite-s10.md)).
- Made `createModel()` `replayNode()` exhaustive across `Builtin`, `Kernel`, `ExprNode`, and `subquery()` (`#522`).
- Gated `readonly=1` settings and isolated `authorize()` errors in `createSealedHandler()` (`#523`, [`decisions/0165`](decisions/0165-sealed-handler-readonly-and-auth-error-handling.md)).
- Fixed `Column.toFloat64Array()` dictionary `LowCardinality` numerics and high-scale `Decimal` lossy checks (`#524`), plus replaced `O(N^2)` streaming Arrow chunk joins and per-batch dictionary re-decoding (`#453`).
- Preserved pre-filter bounds, dual-clock ASOF roles, safe temporal casts, and mixed-precision later clocks (`#525`, [`decisions/0167`](decisions/0167-causal-roles-bitemporal-seams.md)).
- Fixed `chdf pull --table`/`--exclude`, Tuple/JSON/Decimal aliases, integer hints, RMV clauses, and `O(T+C)` catalog scaling (`#526`, [`decisions/0166`](decisions/0166-pull-table-filter-tuple-json-and-rmv-clauses.md)).
- Fixed missing Playground exports, stale `dist/.d.ts`, provenance/explode formatting, and docs/spec drift (`#527`, [`decisions/0168`](decisions/0168-demo-exports-provenance-and-docs-sync.md)).
- Generated `>= 96`-bit `query_id` via `getRandomValues()` and ignored client `query_id` in sealed handlers (`#452`); guarded `qf` ratios against zero variance and non-finite outputs (`#470`); fixed `fullJoin` `Decimal` + 128/256-bit integer `CAST` overflow (`#485`); attached `ChdfError` `verb`/`path` and mapped `E-SERVER` offsets.

## [0.3.0-beta.0] — 2026-12-10

### Added

- **Transport, streaming & cache resilience** ([`decisions/0134`](decisions/0134-transport-streaming-and-cache-resilience.md)):
  - Bounded exponential-backoff + full-jitter retries (`retry?: boolean | RetryOptions`) on transient pre-header network errors and HTTP `429`/`502`/`503`/`504` responses (respecting `Retry-After` and `AbortSignal`), plus `headerTimeout`, total `timeout`, custom `logComment`, custom `headers`, and probed `changeable` per-query `settings`.
  - Structured `ChdfError` wrapping (`E-NETWORK`, `E-ABORTED`, `httpStatus`, `retryable`), early-`break` stream reader cancellation, row-count verification and progress forwarding in `stream()`, automatic `cancel_http_readonly_queries_on_client_close=1` when changeable, and L8-parameterized `KILL QUERY` server-side cancellation fallback (`cancel: "kill-query"`).
  - Cross-reload OPFS cache size hydration and oldest-first `maxBytes` eviction.
- **Sealed production parity & zero-dependency Web-Fetch gateway** ([`decisions/0135`](decisions/0135-sealed-parity-and-fetch-gateway.md)):
  - `createSealedHandler(endpoints, options)` in `@chdf/chdf/sealed`: zero-dependency Web-Fetch gateway for `chdf seal --target endpoints` supporting GET/POST JSON/urlencoded/multipart, `basePath`, `authorize()` server-side tenant parameter binding, `ArrowStream` negotiation, `Cache-Control` / `Vary`, `maxBodyBytes` DoS cap, and sanitized upstream errors.
  - Full transport parity across `createEndpointTransport()` / `createSealedClient()` (`waitEndOfQuery: false` default for ClickHouse Cloud / strict `readonly=1` profiles, >4 KB `multipart/form-data` fallback, mid-stream `__exception__` detection, `X-ClickHouse-Summary` stats & row-count checks, `cacheTtlSeconds` client LRU, `governance.ledger` propagation, and `ArrowStream` opt-in).
  - `chdf seal --strip-governance` for slim browser manifests with sibling `governance.json`, and zero-`node:*` pure-TS SHA-256 in `@chdf/chdf/seal`.
- **Core DSL, compiler idioms, Zstd ArrowStream & CLI ergonomics** ([`decisions/0136`](decisions/0136-null-literals-parametric-aggfn-final-and-cli.md), [`decisions/0139`](decisions/0139-compiler-idioms-zstd-and-guide-packs.md)):
  - Typed scalar NULL literals (`lit(null, type)`), `null` / `isNull()` / `notNull()` / `fillNull()` in `expr`/`where` formulas, parametric `aggFn.<name>.with(...params)(...args)`, `Frame.final()` (`FINAL` on direct table scans with `A-FINAL-LARGE`), and proved-unique native ClickHouse `ASOF JOIN` fast path (`351 / 351` contract members at Wave C; expanded to `358 / 358` in Wave D below).
  - Higher-order array built-ins (`arr.exists`, `arr.all`, `arr.distinct`, `arr.sort`, `arr.flatten`), `Frame.explode()` (`ARRAY JOIN` / `LEFT ARRAY JOIN`), ClickHouse `t.JSON` (`jsonPath()`) and `t.Tuple(...)` (`tupleAt()`), `QUALIFY`-style window predicates and sort keys in `filter()` / `sortBy()`, exact `Decimal` quantiles/median (O-5), and sort-key `collate` (S19).
  - Pure-TS bounds-checked Zstd `ArrowStream` decompression in `@chdf/chdf/arrow` (alongside LZ4).
  - Modularized `@chdf/chdf/guide/packs` subpath (~`7.3 kB` gz) keeping standalone `@chdf/chdf/guide` lean (~`30.2 kB` gz, well under the `35 kB` ceiling) while registering all 7 optional pack doc catalogs into `guide()`, `help()`, and `searchDocs()`.
  - Strict CLI flag validation, `--version`, per-subcommand `--help`, async `run` factories, `--sql`/`--dry-run`/`--now`/`--file` on `chdf run`, `--json` on `chdf check`, and neutral edge/browser runtime verification in `tools/build.ts --verify`.
- **Semantic Layer v2 & Safe Agentic BI** ([`decisions/0137`](decisions/0137-semantic-layer-v2-and-agentic-bi.md)):
  - Relation-spanning measures/dimensions, post-aggregation composite measures, static output typing on `SemanticTable.summarize()`, `having`, keyset `cursor` pagination, ratio-safe `totals`, and period-over-period `compare`.
  - Multi-tenant `RequestPolicy` hardening in `validateRequest()` / `fromRequest()`: non-overridable server-side `requiredFilters` RLS, split `allowFilterDimensions` / `allowGroupDimensions`, `requireTimeRange` / `maxWindow`, boolean `and`/`or`/`not` filter groups, `notIn` / `icontains`, and upfront filter-value / complexity-cap validation.
- **New domain analytics packs & operational CLI** ([`decisions/0138`](decisions/0138-pack-analytics.md), [`decisions/0140`](decisions/0140-packs-genai-and-ops.md)):
  - **`@chdf/chdf/packs/analytics`**: `eventRoles`, `windowFunnel`-backed `funnel`, N-period cohort `retention`, causal `sessionize`, `dauMau` stickiness, causal `attribution`, and two-sample proportion/Welch `abTest`.
  - **`@chdf/chdf/packs/genai`**: `genaiRoles`, `withGenAiAttrs`, `tokenUsage`, causal `costAttribution` via `asofJoin`, `latencyMetrics` (TTFT/TPS), `evalSummary`, and `agentTraceTree`.
  - **`@chdf/chdf/packs/ops` + `chdf top` / `chdf audit`**: `queryLogSummary`, `slowQueries`, `fullScanQueries`, `partHealth`, `columnCompression`, `stuckMutations`, and `activeMerges`, wired directly into `chdf top` and `chdf audit` CLI commands (0 B core overhead across all 3 packs; 18 Playground recipes).
- **Wire & manifest v1.0 freeze, cryptographic signing, offline MV synthesis & Marketplace readiness (Wave D, [`decisions/0142`](decisions/0142-wire-v1-and-manifest-signing.md), [`decisions/0143`](decisions/0143-offline-materialized-view-synthesis.md))**:
  - Frozen `sealVersion: "1.0"` manifest contract with backward-compatible `migrateManifest()` (`"0.5"` → `"1.0"`), structured `E-MANIFEST` error code, zero-dependency pure-TS RFC 2104 HMAC-SHA256 & WebCrypto Ed25519 detached manifest signing (`signManifest`, `verifyManifest`, `chdf seal --sign-key-env` writing `manifest.sig`), and `verifySignature` / `publicKey` verification in `createSealedClient()` / `createSealedHandler()`.
  - Offline ClickHouse `AggregatingMergeTree` + `MATERIALIZED VIEW` + `-Merge` query DDL synthesis via `synthesizeMv()` in `@chdf/chdf/seal`, `seal({ target: "mv" })`, and `chdf seal --target mv [--mv-db <db>]` (`358 / 358` contract members built; +0 B in core/sealed).
  - VS Code Marketplace & OpenVSX readiness (`editors/vscode/`): 128×128 `icon.png`, `CHANGELOG.md`, complete Marketplace metadata (`galleryBanner`, `homepage`, `bugs`, `qna`), 100% offline bundled `chdf.guide` (core + all 7 domain packs without `npx`), lexer-aware `formatSql()` in SQL Preview, and secret-gated `VSCE_PAT`/`OVSX_PAT` publish steps in `.github/workflows/release.yml`.

### Fixed

- **Security, transport & gateway hardening (H1, [`decisions/0141`](decisions/0141-post-wave-c-security-and-transport-hardening.md))**:
  - Closed cross-tenant CDN/browser cache leaks in `createSealedHandler()` (`no-store` on `POST` and unbuffered responses; `private` + `Vary: Authorization, Cookie` on credentialed/authorized `GET`s), added `maxBodyBytes` (1 MiB default, HTTP `413`), HTTP `415` on unknown `Content-Type`, default upstream error sanitization (`exposeUpstreamErrors: false`), and isolated `authorize()` `serverParams` validation.
  - Partitioned in-memory/dedup cache keys by per-request `headers` and required explicit `cache.identity` for persistent OPFS caching with bearer `{ token }` auth; fixed `Array(DateTime)` wire decoding, unbuffered multi-block `E-STREAM-TRUNCATED` false positives, `onProgress` error propagation, `PersistentCache` `set()`/`clear()` races, `readonly` probe gating, and L9 compiler setting precedence.
- **Semantic Layer v2, Arrow/Zstd/LZ4, compiler & `toLocal()` hardening (H2)**:
  - Enforced non-overridable `requiredFilters` RLS across all request paths, bounded Zstd/LZ4 decompression output sizes against OOM bombs, and hardened compiler and `toLocal()` edge cases.
- **Domain pack & CLI hardening (H3)**:
  - Hardened edge cases across `@chdf/chdf/packs/analytics`, `@chdf/chdf/packs/genai`, and `@chdf/chdf/packs/ops` (NULL handling, division guards, role preservation, and `system.*` filters) and tightened CLI flag parsing.
- **Guide, IDE, Playground & docs polish (H4)**:
  - Added unloaded-pack `help()` hints in `@chdf/chdf/guide`, documented `createSealedHandler` / sealed runtime helpers / Semantic Layer v2 / `lit(null, type)` / `t.JSON` / `t.Tuple` / parametric `aggFn.*.with()` in `docs.json` & `signatures.json`.
  - Updated `@chdf/chdf/ts-plugin`, TextMate formula grammar, VS Code extension (`CHDF_CHAIN_HINT`, `formatPreviewSql` for `ARRAY JOIN`, mtime-aware `editors/vscode/build.ts`, `chdf.nodePath` docs), and Playground (`TJson`/`TTuple` hover formatting, `BytesAccessors`/`JsonAccessors`/`TupleAccessors`, `guide/packs.d.ts`, `semanticOverlay`/`createSealedHandler` wiring).

## [0.2.0-beta.2] — 2026-12-09

### Added

- **Financial analytics packs suite** ([`spec/financial-packs.md`](spec/financial-packs.md), [`decisions/0123`](decisions/0123-financial-packs-spec-and-roadmap.md)–[`0126`](decisions/0126-pack-futures.md), [`0130`](decisions/0130-financial-packs-api-and-math-fidelity.md), [`0132`](decisions/0132-multi-asset-portfolio-risk-and-fx.md)):
  - **`@chdf/chdf/packs/macro`**: Point-in-time vintage alignment (`asOfVintage`, `macroRoles`, `balanceSheetRoles`), macro surprises & 4-quadrant growth/inflation regime classification (`macroSurprise`, `regimeQuadrant`, `withRegime`, `regimeStats`), debt dynamics & BIS debt-service ratios (`debtDynamics`, `bisDsr`, `maturityWall`, `creditFundamentals`), real yields & breakeven inflation (`realYield`, `breakevenInflation`, `termPremium`), CME FedWatch implied rate probabilities (`fedWatchImplied`), FX carry & conversion (`fxCarry`, `convertCurrency`).
  - **`@chdf/chdf/packs/futures`**: Multi-expiry term-structure & convenience yield (`termStructure`, `rollYield`, `convenienceYield`), causal continuous returns (`continuousReturns` with strict NULL-bar preservation) and Panama display shift (`panamaShift`), CME commodity spreads (`crackSpread`, `soybeanCrush`, `oilshare`, `cattleCrush`, `sparkSpread`, `darkSpread`, `calendarSpread`), SOFR futures & Treasury basis / CTD analytics (`sofrImpliedRate`, `treasuryBasis`, `ctdRank`), seasonal z-scores (`seasonalZscore`), and CFTC COT positioning index (`cotIndex`).
  - **`@chdf/chdf/packs/qf` fixed-income, credit, and portfolio extensions**: Bond pricing, Macaulay/modified duration, DV01, convexity, and staged Newton-Raphson YTM (`bondPrice`, `bondDuration`, `bondYtm`) & O(iters) array-backed Z-spread (`zSpread`), staged `withBsGreeks` with `nullOnNonConverged`, credit triangle / Merton default probability & asset-vol inversion (`creditTriangle`, `mertonPd`, `mertonInvert`), risk-parity & vol-target portfolio construction (`volTargetWeights`, `riskParityWeights`, `portfolioReturns`), institutional tail-risk metrics (`historicalVar`, `cvar`, `cagr`), and scenario stress grids (`stressGrid`).
- **Core DSL & ClickHouse compiler upgrades** ([`decisions/0127`](decisions/0127-core-scalar-math-and-causal-cross-section.md), [`0128`](decisions/0128-core-array-sum-literals-and-qf-solvers.md), [`0133`](decisions/0133-frame-tap-and-multipack-demo.md)):
  - Pure scalar math built-ins (`ln`, `exp`, `sqrt`, `erf`, `erfc`), typed array literals (`lit([...], t.Array(...))`), `arr.sum()`, and dynamic `arr.at(index)` — zero raw SQL `fn.*` escapes across all financial packs.
  - Pure `.tap(fn)` on `Frame` and `LocalFrame` for non-intrusive pipeline inspection, logging, and diagnostics (`337 / 337` contract members built).
  - Causal same-timestamp `.over({ by })` cross-sectional window support in `checkCausal()` / `law.causal()` (enabling risk-parity & cross-sectional z-scores without false look-ahead violations).
  - Cascading post-pipe filter pushdown, static `A-KEY-FILTER` / `A-KEY-WRAPPED` primary-key index advisories, and native ClickHouse `ASOF JOIN` fast path when sort/direction semantics align.
- **Institutional governance, models, guide & local analytics** ([`decisions/0129`](decisions/0129-guide-packs-and-local-quant.md), [`0131`](decisions/0131-governance-provenance-and-model-extensions.md)):
  - `A-MODEL-ASSUMPTION` and `A-NONCAUSAL` advisories, `SealManifest.governance` metadata, and strict `--require-causal`, `--no-assumptions`, and `--fail-on-advisory` gates in `seal()`, `chdf check`, and `chdf seal`.
  - Single-date cross-entity `snapshot` `rollup()`, plus `roles` overlays and `asof` relations in `createModel()`.
  - Full `@chdf/chdf/guide` index covering all 90+ optional pack exports (`qf`, `macro`, `futures`, `otel`, `ts`, `exact`), static schema preservation across `pipe()` helpers, and auto-emitted JSDoc `.d.ts` declarations for every pack.
  - Upgraded in-memory `LocalFrame` (`toLocal()`) with quant math, window/rolling, and `nanToNull()` parity.
- **Interactive Playground & VS Code extension**:
  - Expanded 11-step interactive Playground walkthrough (live at `https://devinrb.github.io/chdf/`) with guided `qf`, `macro`, `futures`, `otel`, and multi-pack lessons plus 14 standalone recipes.
  - Attached `chdf-vscode-0.2.0-beta.2.vsix` to this GitHub Release.

### Fixed

- Unwrapped `cast()` nodes inside `E-ROLE` additivity/companion checks, enforced pack column-role guards, and preserved `Decimal` precision across pack transforms.
- Isolated `NaN` in rolling windows, preserved `NULL` bars in `continuousReturns()`, and eliminated silent `NULL -> 0` coercions across packs.
- Harmonized cross-pack option names, units, and fixed-income / CME futures math conventions, and preserved uniqueness proofs through `groupBy` / pinned filters and unique-partition `first()` / `last()`.

## [0.2.0-beta.1] — 2026-12-07

### Added

- **Table & result previews across console, CLI, and VS Code** ([`decisions/0122-table-and-result-preview.md`](decisions/0122-table-and-result-preview.md)):
  - `LocalFrame.show(n?)` plus Node `util.inspect.custom` / `toString()` pipeline & schema summaries matching `Frame` (`324 / 324` v0.5 contract members built).
  - CLI commands `chdf head` (pretty-print sample rows from ClickHouse tables, local `chdb`, or local files) and `chdf run <module> [export]` (execute and pretty-print exported `Frame`, `LocalFrame`, or `Table` objects with `--param`, `--limit`, `--json`, `--csv`, and `--ndjson`).
  - VS Code extension `chdf: Preview Result Rows` command, **Preview Rows** CodeLens, and interactive webview toolbar rendering sticky-header HTML result tables with ClickHouse types, completeness warnings, scan telemetry, and collapsible SQL details (attached as `chdf-vscode-0.2.0-beta.1.vsix` to this GitHub Release).

## [0.2.0-beta.0] — 2026-12-07

### Added

- **Local analytics & data sources**
  - `@chdf/chdf/chdb`: embedded in-process ClickHouse transport (`createChdbTransport`, `connectLocal`) via optional peer dependency `chdb` for zero-server local analytics in Node and CLI ([`decisions/0120-chdb-and-sources.md`](decisions/0120-chdb-and-sources.md)).
  - `@chdf/chdf/sources`: L8-safe, schema-discovering builders for local files and federated databases (`file`, `url`, `s3`, `sqlite`, `postgres`, `mysql`, `iceberg`, `deltaLake`, `snapshotFromSource`) with automatic format/compression inference, named-collection support, and secret redaction ([`decisions/0120-chdb-and-sources.md`](decisions/0120-chdb-and-sources.md)).
  - `@chdf/chdf/io`: pure, synchronous (`L10`) client-side and browser Table I/O (`fromCsv`, `fromTsv`, `fromJson`, `fromNdjson`, `fromRows`, `fromArrow`, `toCsv`, `toTsv`, `toJson`, `toNdjson`) feeding directly into `toLocal()` with lossless `Decimal`/`Instant`/`Date`/`bigint` serialization ([`decisions/0121-client-table-io.md`](decisions/0121-client-table-io.md)).
- **IDE & autocomplete ergonomics**
  - `@chdf/chdf/ts-plugin`: dual ESM/CJS TypeScript Language Service plugin providing schema-card `Frame`/`LocalFrame` hovers + `chdf/guide` summaries, ``expr``/``where`` completions (including callback-free `groupBy().agg()`, `resample().agg()`, and 2-arg join `where`), formula hover docs, Go-to-Definition, `Cmd+.` Quick Fixes, 2020 semantic token highlighting, opt-in schema-diff inlay hints (`inlayHints: true`), and project-relative live-reloading `catalog.json` `fn.*`/`aggFn.*` IntelliSense ([`decisions/0119-pull-metadata-and-ts-plugin.md`](decisions/0119-pull-metadata-and-ts-plugin.md)).
  - Zero-config VS Code / OpenVSX companion extension (`editors/vscode/`, attached as `chdf-vscode-0.2.0-beta.0.vsix` to this GitHub Release) with `contributes.typescriptServerPlugins`, TextMate ``expr``/``where`` injection grammar (also working under TS 7 `tsgo`), live side-by-side SQL Preview webview & CodeLens, `catalog.json` status bar, and `chdf pull` / `doctor` / `guide` commands.
  - Enriched `chdf pull` `.d.ts` output with JSDoc metadata, declared numeric/code value hints (`SuggestNum`), opt-in `{ observed: true }` / `{ functions: true }`, and curated `KnownScalarFn` / `KnownAggFn` types.
- **Core DSL, domain packs & CLI**
  - All `323 / 323` v0.5 contract members built across milestones M0–M5 (`Last milestone closed: M5` in `LAWS.md`).
  - Bare JavaScript literal outcomes in `when()` branches and fallback, improved cross-frame `E-NAME` diagnostics, and expanded `LocalFrame` (`toLocal()`) verbs: `assign`, `drop`, `rename`, `distinct`, `limit(n, { offset })`, `join` (`inner`/`left`/`semi`/`anti`), and `leftJoin` ([`decisions/0118-when-literals-and-local-verbs.md`](decisions/0118-when-literals-and-local-verbs.md)).
  - `dictGet()` core AST node with offline validation and `values()` dictionary label hydration, plus opt-in `{ window }` bounds on `values()` and `describe()` ([`decisions/0111-m3-decisions-and-closure.md`](decisions/0111-m3-decisions-and-closure.md)).
  - Domain analytics packs `@chdf/chdf/packs/qf` (quantitative finance & volatility analytics) and `@chdf/chdf/packs/otel` (OpenTelemetry traces, logs, and metrics), plus persistent OPFS cache support.
  - CLI commands `chdf info` and `chdf describe`, `chdf pull --profile` bounded observation embedding, and `--local` / `--file` zero-server support across `pull`, `info`, `describe`, and `doctor`.
- **Interactive Playground**
  - Client-side local file import (drag-and-drop and **Open File…** for `.csv`, `.tsv`, `.json`, `.ndjson`, `.jsonl`, and `.arrow` straight into `toLocal()`), **CSV** / **JSON** download export in Results, and `@chdf/chdf/io` helpers pre-bound in Monaco and `window.chdf`.

## [0.1.0-beta.1] — 2026-12-02

### Changed

- Automated npm release publishing via GitHub Actions OIDC Trusted Publishing with provenance attestation ([`.github/workflows/release.yml`](.github/workflows/release.yml)).
- Beta releases now continue advancing the npm `latest` dist-tag until a stable `0.1.0` release is published (once `latest` points at a stable version without `-`, future prereleases automatically publish under `--tag beta`).

## [0.1.0-beta.0] — 2026-12-02

### Added

- **Core compiler and typed query DSL (`@chdf/chdf`)**
  - All 308 / 308 contract members from [`spec/contracts.ts`](spec/contracts.ts) implemented with zero runtime dependencies across 5 consolidated entry points ([`decisions/0097-consolidate-entry-points.md`](decisions/0097-consolidate-entry-points.md), [`decisions/0101-scoped-npm-package-name.md`](decisions/0101-scoped-npm-package-name.md)): `192.0 kB` gzipped full (tree-shakeable for minimal consumers) against the `256 kB` ceiling in [`BUDGETS.md`](BUDGETS.md).
  - Fluent immutable `Frame` chains compiling to a single ClickHouse `SELECT`: `filter`, `select`, `assign`, `drop`, `rename`, `sort`, `limit`, `distinct`, `groupBy`/`agg`, `resample`, `latestBy`, `limitBy`, `union`, `join` (`inner`, `left`, `full`, `semi`, `anti`), `asofJoin`, window functions (`over`, `shift`, `diff`, `cum`, `roll`, `rowNumber`, `rank`, `denseRank`), `when`, `ago`, typed `param()` / `param.optional()`, `fn.*` / `aggFn.*`, `expr` / `where` formulas, and `build.*` pack constructors.
  - Pure compilation (`sql()`, `toIR()`, `canonicalize()`, `planHash()`, `loadPlan()`, `rolesOf()`, `advise()`, `info()`, `ledger()`, `checkCausal()`) with deterministic single-line SQL output (L15) and human-readable Node console formatters for compiled queries, frames, and tables.
  - Folded everyday toolkit exported directly from `@chdf/chdf` (pure and tree-shakeable when unused): declarative semantic models (`createModel`, `summarize`, `rollup`, `validateRequest`, `fromRequest`, `semanticOverlay`) with `NoInfer` overlay typing, ratio-safe roll-ups, and role provenance; in-memory `LocalFrame` (`toLocal`) for client-side filtering, sorting, and aggregation; canonical source text serializer and parser (`toSource`, `parseSource`); time-series helpers (`ts`: `ohlcv`, `rollingStats`, `returns`, `zscore`, `vwap`, `lagFeatures`); and exact `Int256` statistics (`exact`: `wavg`, `var`, `std`, `cov`) for integer columns up to 64 bits.
  - Live execution client (`connect()`) with automatic `ArrowStream` + LZ4 codec registration out of the box, bounded in-memory result caching, request concurrency controls, and lossless decoding for integers, decimals, `Date32`, and sub-millisecond timestamps (L5).
- **Dedicated subpath entry points**
  - `@chdf/chdf/sealed` (`19.6 kB` gzipped): compiler-free, Arrow-free browser runtime (`verifyManifest`, `bindSealedParams`, `createEndpointTransport`, `createSealedClient`) with pure-TS FIPS 180-4 SHA-256 `direct` manifest verification and zero SQL, compiler, or Arrow/Flechette code in browser bundles.
  - `@chdf/chdf/arrow` (`29.9 kB` gzipped): standalone `ArrowStream` codec via `@uwdata/flechette` with framing validation, batched UTF-8 decoding, and pure-JS bounds-checked LZ4 Frame decompression (auto-registered by `@chdf/chdf`; retained standalone so `@chdf/chdf/sealed` apps can opt into Arrow without pulling the compiler).
  - `@chdf/chdf/seal` (Node build-time): `seal()` and `pruneHashes()` generating SHA-256 content-addressed manifests and server artifacts (`handlers`, `endpoints`, `views`, `direct`).
  - `@chdf/chdf/guide` (`25.2 kB` gzipped): programmatic DSL reference (`guide()`) rendered from normative [`spec/data/`](spec/data/) tables, plus optional plain-English function explanations, examples, and search helpers (`functionDocs`, `lookupDoc`, `searchDocs`, `help`) kept at zero byte cost in core `@chdf/chdf` ([`decisions/0100-guide-function-explanations.md`](decisions/0100-guide-function-explanations.md)).
- **Command-line interface (`chdf`)**
  - `chdf pull`: reads ClickHouse system catalogs into a deterministic `catalog.json` snapshot and JSDoc-annotated `.d.ts` declarations, with optional `--overlay <overlay.json>` role/semantic enrichment.
  - `chdf check`: compiles every exported query offline against a catalog snapshot, reporting plan hashes, unbound parameters, and advisories.
  - `chdf seal`: seals query modules into `manifest.json` and target artifacts (`handlers.xml`, `endpoints.json`, `views.sql`, or `direct.sql`), with `--prune` support.
  - `chdf doctor`: probes server version, settings, and codecs and prints a capability report.
  - `chdf guide`: prints the DSL reference (`chdf guide`), explains any function (`chdf guide wavg`), or searches functions by plain-English description (`chdf guide --search rolling`).
- **Discovery, scan budgets, causal checks, and semantic guarantees**
  - Closed `Enum` and declared-constraint domains, `values()` / `describe()` / `observe()` bounded discovery, and `connect({ observe: "auto" })`.
  - Pre-flight scan budgets via `EXPLAIN ESTIMATE` (`E-BUDGET`) before touching MergeTree data parts, with per-query overrides via `budget` or `skipEstimate`.
  - Static advisor rules (`A-FANOUT`, `A-NONUNIQUE-ORDER`, `A-CTE-RESCAN`, `A-EWM-LARGE`, `A-LC-REDUNDANT-KEY`, `A-ASSUMED-LAG`), role propagation (`L12`), CORE 0015 `nonAdditive` and companion-column (`currencyColumn`, `unitColumn`, `qualifiedBy`, `unitMultiplier`) measure guards with explicit `{ kind: "none" }` retraction in `withRoles()`, `expect(law.*)` proof ledgers, and `checkCausal()` / `law.causal()` look-ahead leakage checks with column-scoped `allowLookahead` overrides and forward taint propagation ([`decisions/0099-causal-allow-lookahead-and-measure-override.md`](decisions/0099-causal-allow-lookahead-and-measure-override.md)).
- **Verification and interactive Playground SPA**
  - 47 of 48 laws and semantic rules pinned in [`tools/laws-checked.txt`](tools/laws-checked.txt), with setting independence (`L9`) verified nightly across a 22-cell conformance matrix covering ClickHouse 26.8 LTS and 26.11 under 11 settings profiles ([`nightly.yml`](.github/workflows/nightly.yml)).
  - Plain-English error, advisory, ledger, and role-drop diagnostics.
  - Static interactive ClickHouse Playground SPA ([`demo/README.md`](demo/README.md), live at `https://devinrb.github.io/chdf/`) with Monaco TypeScript autocomplete, human-first hover explanations, an `Available ⌘K` searchable API browser, an 8-step lifecycle walkthrough, live ClickHouse Playground execution, an interactive browser DevTools Console REPL (`db`, `conn`, `help()`, `guide()`), offline snapshot mode, and local ClickHouse `/ch-proxy` support.

### Known boundaries

> **Note:** This list records the historical boundaries at `0.1.0-beta.0`. For the current, gate-checked inventory of every `notYet()` (`E-CAPABILITY`) limit and workaround, see [`docs/limitations.md`](docs/limitations.md).

The following specified features currently throw `E-CAPABILITY` or remain deferred:

- `lit(null, type)` and `null` literals inside `expr` / `where` formula strings.
- Carrying non-scalar columns (`Array`, `Map`, `Tuple`) from the nullable side of an outer join or left as-of join (ClickHouse cannot wrap non-scalar types in `Nullable`, S8).
- Sort keys with an explicit `collate` option.
- Exact quantiles over `Decimal` columns (`approx: true` is supported).
- Zstd `ArrowStream` decompression and LZ4 `ArrowStream` encoding in `@chdf/chdf/arrow` (uncompressed and LZ4 Frame decoding are supported).
- Specification CLI subcommands `chdf info` and `chdf describe` (shipped in `0.2.0-beta.0`), as well as earlier optional entry points `@chdf/chdf/advise` and `@chdf/chdf/console` (folded into core and `demo/` per decision 0112).
