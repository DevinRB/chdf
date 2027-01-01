# Known Limitations (`E-CAPABILITY` / `notYet()`)

This page tracks every `notYet()` (`E-CAPABILITY`) compile and runtime boundary currently enforced across `src/`.
It is checked automatically by `tools/xref.ts` (`npm run gates -- xref`), so every `notYet()` call site in `src/` must appear here and stale entries fail the gate.

For architectural rationale and milestone decisions, see [`decisions/`](../decisions/) and [`LAWS.md`](../LAWS.md).

---

## Expressions, Built-ins, and Type Casts

### Type casts (`cast`)
- **Refused type casts (`E-CAPABILITY`)** — ClickHouse cannot convert every source/target type pair safely or unambiguously (e.g., unknown `TAny` types, `LowCardinality` / `FixedString` / `SimpleAggregateFunction` wrappers as cast targets, non-scalar casts, `String` to `Date`/`Date32`, `Date32` or `DateTime*` to `Date`, unzoned `DateTime*` to `Date32`, `Date`/`Date32` to unzoned `DateTime*`, zone-stripping casts from zoned timestamps to unzoned timestamps, or lossy `DateTime64` precision downcasts).
  - **Workaround:** Cast to concrete scalar target types with matching timezone tags, or parse string dates explicitly with `dt.parseDate()` / `dt.parseDateTime()`.
  - **Site:** <code>src/bind.ts :: Compiling a cast to ${node.to} from ${arg.rt.text || "an unknown type"}</code>
  - **Site:** <code>src/local.ts :: Compiling a cast to ${toText} from ${fromText}</code>

### Conditionals (`when`)
- **`when()` without `otherwise()` on non-scalar types** — Omitting `otherwise()` turns unmatched rows into `NULL`, and ClickHouse cannot wrap non-scalar values (`Array`, `Map`, `Tuple`, `JSON`) in `Nullable(...)`.
  - **Workaround:** Provide an explicit `.otherwise(...)` branch returning the same non-scalar type (for example `lit([], t.array(...))` or an empty map/default tuple).
  - **Site:** <code>src/bind.ts :: Compiling when() without otherwise for ${made.rt.text || made.rt.kind}</code>

### Collections (`Map` / `Array` indexing)
- **`at()` on `Map` with non-scalar values** — Map lookups that yield `NULL` on missing keys cannot wrap non-scalar map values in `Nullable`.
  - **Workaround:** Store scalar values in the map, or unwrap/serialize nested structures before indexing.
  - **Site:** <code>src/bind.ts :: Compiling at() on Map with non-scalar value ${item.text || item.kind}</code>
- **`arr.at()` on `Array` of non-scalars** — Out-of-bounds array indexing produces `NULL`, which ClickHouse cannot wrap around non-scalar elements.
  - **Workaround:** Guard index bounds explicitly or filter/explode (`Frame.explode()`) scalar fields before indexing.
  - **Site:** <code>src/bind.ts :: Compiling arr.at() on Array of non-scalar ${hay.rt.item!.text || hay.rt.item!.kind}</code>

### Datetime rounding (`dt.floor`)
- **Indivisible sub-day `dt.floor()` steps** — Sub-day `dt.floor()` steps must divide evenly into the column's timestamp tick resolution (`DateTime` 1s or `DateTime64(p)`).
  - **Workaround:** Choose a step aligned to the column's tick unit, or cast to a finer `DateTime64(precision)` first.
  - **Site:** <code>src/bind.ts :: Compiling dt.floor() with step ${step.ns}ns on ${hay.rt.text}</code>

### Decimal arithmetic & weighted averages (`S13`, `S14`)
- **Explicit `decimalDiv` scale mismatch** — Internal IR nodes carrying an explicit `decimalDiv` scale that differs from the operand-implied scale are refused rather than silently truncating or widening precision.
  - **Workaround:** Use the DSL `.div(...)` helper or match the operand scale implied by ClickHouse decimal division rules.
  - **Site:** <code>src/bind.ts :: Compiling decimalDiv with scale ${node.scale} (operands imply scale ${made.node.scale})</code>
- **Integer division (`floordiv`) and modulo (`mod`) on `Decimal`** — `floordiv()` and `mod()` are refused on `Decimal` operands under semantic rule S14.
  - **Workaround:** Divide via `.div()` and apply `floor()` / remainder arithmetic on integer or `Float64` casts (`toFloat()`) when approximate floating-point semantics are acceptable.
  - **Site:** <code>src/bind.ts :: Compiling ${METHOD[node.op]}() of a Decimal</code>
- **`wavg()` of a `Decimal` under `distinct`** — Weighted average (`wavg`) over a `Decimal` column with `{ distinct: true }` is not yet lowered while preserving S13 decimal exactness.
  - **Workaround:** Deduplicate upstream with `.distinct(...)`, or cast the value to `Float64` (`toFloat()`) before `wavg(..., { distinct: true })`.
  - **Site:** <code>src/expr.ts :: wavg of a Decimal under distinct (S13)</code>

### Exponentially weighted moving averages (`ewm`)
- **`ewm()` with time `halflife` over a `Date` column** — Halflife durations in time require sub-day timestamp precision (`DateTime` / `DateTime64`), not whole-day `Date`.
  - **Workaround:** Cast the `Date` column to `DateTime` (`toDateTime()`) or use a tick/row-based halflife.
  - **Site:** <code>src/expr.ts :: ewm() with a halflife in time over a Date</code>
  - **Site:** <code>src/local.ts :: ewm() with a halflife in time over a Date</code>

### Conversion funnels (`windowFunnel`)
- **`windowFunnel()` over 128-bit or 256-bit integer timestamps** — ClickHouse `windowFunnel()` supports `Date`, `Date32`, `DateTime`, `DateTime64`, and up to 64-bit integer timestamps.
  - **Workaround:** Cast the timestamp column to `Int64`, `UInt64`, or `DateTime64` before passing it to `windowFunnel()`.
  - **Site:** <code>src/sql.ts :: Compiling windowFunnel() on ${tsRt.text || tsRt.kind}</code>

---

## Windows, Shifts, Rolling Frames, and Ordering

### Window placement & joint reductions
- **Window or `shift()` outside projection, `filter`, or `sortBy` keys** — Window expressions and `shift()` cannot be evaluated directly inside unsupported clauses (such as `groupBy().agg()` or join keys).
  - **Workaround:** Compute the window or `shift()` in a preceding `.with(...)` stage, then filter, group, or join on the resulting column.
  - **Site:** <code>src/bind.ts :: Compiling a window in ${where}</code>
  - **Site:** <code>src/bind.ts :: Compiling a shift in ${where}</code>
- **Server `aggFn` mixed with another reduction in one joint window** — A custom ClickHouse aggregate (`aggFn`) cannot share the same `joint` window spec alongside another reduction.
  - **Workaround:** Split the `aggFn` call and the other reduction into separate window expressions or separate `.with(...)` stages.
  - **Site:** <code>src/bind.ts :: Compiling a server aggregate alongside another reduction in the same window</code>
- **Window or window-dependent stage over an upstream `sortBy()`** — ClickHouse does not preserve an upstream non-total `sortBy()` ordering across downstream window/filter/sort re-rewrites (`src/sql.ts`, 4 compiler lowering guards).
  - **Workaround:** Apply `.window()` / `.roll()` / `.shift()` before `.sortBy()`, pass explicit `orderBy` inside the window specification, or aggregate/materialize before sorting.
  - **Site:** <code>src/sql.ts :: Compiling a window over rows a sort ordered stages before</code>

### Ordering, `collate`, and mixed sort directions (`S19`)
- **`COLLATE` in `orderBy` for `first` / `last` / `ewm` / `latestBy` / `asofJoin` `tieBreak`** — ClickHouse `argMax`/`argMin` tuple ordering used to lower these operators does not support `COLLATE` (rule S19).
  - **Workaround:** Normalize string casing/collation with a computed expression column (for example `lower()`) before ordering instead of passing `collate`.
  - **Site:** <code>src/bind.ts :: Compiling ${node.kernel}() with collate in orderBy</code>
  - **Site:** <code>src/bind.ts :: Compiling asofJoin() with collate in tieBreak</code>
  - **Site:** <code>src/bind.ts :: Compiling latestBy() with collate in orderBy</code>
- **Mixed sort directions on non-invertible key types** — Tuple ordering reductions (`first`, `last`, `ewm`), `latestBy()`, `asofJoin()` `tieBreak`, and SQL tuple sort keys cannot invert non-numeric/non-invertible keys (such as `String`, `UUID`, `IPv6`, or unknown types) to match opposite directions in one `orderBy`.
  - **Workaround:** Use a uniform sort direction across keys (`asc` or `desc` everywhere), or encode the opposing key into an invertible numeric value first.
  - **Site:** <code>src/bind.ts :: Compiling asofJoin() with mixed sort directions in tieBreak (column of type ${k.by.rt.text || "unknown"} opposes the first key's direction)</code>
  - **Site:** <code>src/bind.ts :: Compiling latestBy() with mixed sort directions in orderBy (column of type ${k.by.rt.text || "unknown"} opposes the first key's direction)</code>
  - **Site:** <code>src/expr.ts :: Compiling ${kernel}() with mixed sort directions (column of type ${by.rt.text || "unknown"} opposes the first key's direction)</code>
  - **Site:** <code>src/sql.ts :: Compiling ${kernel}() over an order whose keys go in both directions, with ${text || "a value of no known type"} against the first key's direction</code>

### Partition shifts & time-based rolling bounds
- **`shift()` on non-scalar columns** — Shifting past the edge of a partition emits `NULL`, which ClickHouse cannot represent for `Array`, `Map`, `Tuple`, or `JSON`.
  - **Workaround:** Extract scalar fields with `.map()` / `tupleAt()` / `jsonPath()` before shifting.
  - **Site:** <code>src/bind.ts :: Compiling shift() on ${arg.rt.text || arg.rt.kind}</code>
- **`nthValue()` on non-scalar columns** — Out-of-bounds `nthValue()` positions return `NULL`, which ClickHouse cannot wrap around `Array`, `Map`, `Tuple`, or `JSON`.
  - **Workaround:** Extract scalar fields before calling `nthValue()`, or aggregate/index scalar elements after extracting.
  - **Site:** <code>src/bind.ts :: Compiling nthValue() on non-scalar ${arg.rt.text || arg.rt.kind}</code>
  - **Site:** <code>src/sql.ts :: Compiling nthValue() on non-scalar ${input.rt.text || input.rt.kind}</code>
- **`roll()` over time wider than `2,147,483,646` ticks** — ClickHouse `RANGE` window frame offsets are bounded by signed 32-bit integer limits (`INT32_MAX - 1`).
  - **Workaround:** Use a shorter rolling window, or coarsen timestamp resolution (`DateTime` / `DateTime64(3)` instead of `DateTime64(9)`) so the window spans fewer ticks.
  - **Site:** <code>src/bind.ts :: Compiling roll() over time with a window wider than 2,147,483,646 ticks of ${on.rt.text || on.rt.kind}</code>
- **`roll()` over non-nullable `Array`, `Map`, or opaque reductions** — Rolling frames emit `NULL` below `minPeriods` or on a `NULL` time key (`S21`), which ClickHouse cannot represent for `Array`, `Map`, or non-nullable opaque types without triggering `Code: 43` on `toNullable(...)` or `Variant(...)`.
  - **Workaround:** Use `.over()` or `.cum()` for non-nullable composite reductions, or extract scalar fields before `.roll()`.
  - **Site:** <code>src/bind.ts :: Compiling roll() on ${bodyEx.rt.text || bodyEx.rt.kind}</code>
  - **Site:** <code>src/local.ts :: Compiling roll() on ${wBase.kind}</code>
  - **Site:** <code>src/sql.ts :: Compiling roll() on ${body.rt.text || body.rt.kind}</code>

### Scalar subqueries (`subquery()`)
- **Non-scalar (`Array`, `Map`, `Tuple`, `JSON`, `opaque`) scalar subqueries** — Empty ClickHouse scalar subqueries wrap their result in `Nullable(...)`, which ClickHouse rejects (`Code: 125` / `Code: 44`) for non-scalar composite and opaque types. Only single scalar column subplans proved to yield at most one row are supported.
  - **Workaround:** For multi-column equality filtering (such as matching `(year, quarter)` against a reference frame), use `.semiJoin(other, { on: ["year", "quarter"] })` instead of a composite tuple scalar subquery.
  - **Site:** <code>src/bind.ts :: Compiling subquery() returning non-scalar ${col.rt.text || col.rt.kind}</code>
  - **Site:** <code>src/local.ts :: Compiling subquery() returning non-scalar ${rt.text || rt.kind}</code>
- **Non-scalar (`Array`, `Map`, `Tuple`, `JSON`, `opaque`) `isIn(frame)` semi-subqueries** — Semi-subquery membership tests require a single scalar column on the subplan (matching `subquery()`).
  - **Workaround:** Extract a scalar key column or use `.semiJoin(other, { on: [...] })` for composite keys.
  - **Site:** <code>src/bind.ts :: Compiling isIn(frame) over non-scalar ${col.rt.text || col.rt.kind}</code>
  - **Site:** <code>src/local.ts :: Compiling isIn(frame) over non-scalar ${rt.text || rt.kind}</code>

---

## Joins and Resampling (`S8`)

### Equi-joins & `asofJoin` key compatibility
- **Incomparable or non-scalar equi-join / `asofJoin` keys** — Joining on `Array`, `Map`, `Tuple`, mixed `Decimal256` scales, `UInt256` vs signed integers, or incompatible type kinds is refused.
  - **Workaround:** Cast both join keys to a common comparable scalar type (or extract a scalar key column) before `.join()` / `.asofJoin()`.
  - **Site:** <code>src/bind.ts :: Compiling a join on the key ${JSON.stringify(key)}, which is ${mine.text === theirs.text ? mine.text : `${mine.text} on the left and ${theirs.text} on the right`}</code>
  - **Site:** <code>src/bind.ts :: Compiling an as-of join on the key ${JSON.stringify(key)}, which is ${mine.text === theirs.text ? mine.text : `${mine.text} on the left and ${theirs.text} on the right`}</code>
- **Incompatible `full` join key types (`fullKeyType`)** — Full outer joins require unifying both keys into one merged type, which fails for `>32`-bit integers with floats, `UInt256` with signed integers, or `Decimal` merges exceeding 76 digits.
  - **Workaround:** Explicitly cast both keys to a shared compatible supertype (such as `Float64` or matching `Decimal` precision) before `.join(..., { how: "full" })`.
  - **Site:** <code>src/bind.ts :: Compiling a full join on the key ${JSON.stringify(key)}, which is ${mine.text} on the left and ${theirs.text} on the right</code>

- **Identifier schemes are advisory, not errors** — Equi-joins, `asofJoin`, `eq`/`ne`/`isIn`, and `union` pairing columns of compatible SQL types with differing declared `identifiers` schemes (or branded vs unbranded outside `concordance: true`) still compile; `advise()` emits `A-SCHEME-MISMATCH` rather than throwing (`§8.1`; use `.unbrand()` to intentionally drop a column's scheme).

### Carrying non-scalar columns across nullable join / resample boundaries (`S8`)
- **Outer joins (`left`, `right`, `full`) and `left` `asofJoin` carrying opaque unmatched columns (`S8`, decision 0178)** — `Array`, `Map`, `Tuple`, and `JSON` columns are allowed on nullable outer-join sides using ClickHouse empty defaults, whereas opaque types have no known empty default or JS value representation for unmatched rows.
  - **Workaround:** Project away opaque columns from the nullable side via `.select(...)` before joining, or use an `inner` join / `asofJoin`.
  - **Site:** <code>src/bind.ts :: Compiling a ${node.how} join that carries ${heldRight.rt.text} from its right side, as the column ${JSON.stringify(heldRight.name)}</code>
  - **Site:** <code>src/bind.ts :: Compiling a full join that carries ${heldLeft.rt.text} from its left side, as the column ${JSON.stringify(heldLeft.name)}</code>
  - **Site:** <code>src/bind.ts :: Compiling a left as-of join that carries ${held.rt.text} from its right side, as the column ${JSON.stringify(held.name)}</code>
- **`resample()` with `stalenessCap` on non-scalar measures** — Values exceeding `stalenessCap` become `NULL`, which ClickHouse cannot apply to `Array`, `Map`, `Tuple`, or `JSON` columns.
  - **Workaround:** Omit `stalenessCap` or restrict resampled measures with `stalenessCap` to scalar columns.
  - **Site:** <code>src/bind.ts :: Compiling resample() with stalenessCap on non-scalar measure ${bad.rt.text || bad.rt.kind} (${JSON.stringify(bad.name)})</code>

---

## Execution Codecs, Arrow, Wire Parameters, and Sealing

### Arrow codec registration (`@chdf/chdf/arrow`)
- **`fromArrow()`, `Frame.toArrow()`, and `Table.toArrow()` without `@chdf/chdf/arrow` imported** — Arrow support lives in the optional `@chdf/chdf/arrow` subpath so the core bundle stays lightweight and dependency-free.
  - **Workaround:** Import `@chdf/chdf/arrow` once at startup before calling `fromArrow()`, `.toArrow()`, or using Arrow result codecs.
  - **Site:** <code>src/io.ts :: fromArrow()</code>
  - **Site:** <code>src/connect.ts :: Frame.toArrow()</code>
  - **Site:** <code>src/result.ts :: Table.toArrow()</code>

### SQL codecs & runtime terminal dispatchers
- **`sql({ codec: "json_compact" })`** — Per decision 0029, JSON is not a supported chdf result codec.
  - **Workaround:** Use the default `row_binary` codec or an Arrow codec (`arrow` / `arrow_stream` with `@chdf/chdf/arrow`).
  - **Site:** <code>src/frame.ts :: sql({ codec: "json_compact" })</code>
- **Calling `Frame` execution terminals (`collect`, `rows`, `stream`, etc.) without a connected executor / unsupported terminal name** — Unbound `Frame` objects or stripped executors do not provide live server execution for unknown or disconnected terminals.
  - **Workaround:** Bind the frame to a `db`/`conn` via `connect()` (or compile via `sql()` / `seal()`) and call supported execution terminals.
  - **Site:** <code>src/frame.ts :: Frame.${name}()</code>
  - **Site:** <code>src/connect.ts :: Frame.${name}()</code>

### Wire parameter binding & sealing
- **`NULL` inside bound `Array(Nullable(Float32 | Float64))` parameters** — Passing `null` inside float array wire parameters is currently refused in the text parameter serializer.
  - **Workaround:** Filter out `null` elements from float arrays or use a sentinel / integer / string parameter list where `NULL` is not required.
  - **Site:** <code>src/wire.ts :: NULL in a list bound as ${type}</code>
- **Sealing guarded optional-parameter disjunctions for `views` or `handlers` targets (decision 0032)** — `seal({ target: "views" | "handlers" })` refuses disjunction predicates guarded by optional runtime parameters whose SQL branch elimination depends on request-time parameter presence.
  - **Workaround:** Supply explicit non-optional filter parameters or target sealed client queries (`target: "client"` / `"mv"` where applicable) instead of parameterized SQL views/handlers.
  - **Site:** <code>src/seal.ts :: Sealing a guarded optional-parameter disjunction (${alias}) for ${options.target} (decision 0032)</code>

---

## Offline Catalog Advisories (`advise()`)

- **Static projection and data-skipping index checks (`A-KEY-FILTER`, `A-WIDE-STRING`)** — `chdf pull` extracts `ProjectionInfo` and `SkipIndexInfo` from `CREATE TABLE` DDL (`system.tables.create_table_query`), and offline `advise()` checks that DDL metadata to suppress `A-KEY-FILTER` (and treat non-aggregate projection reads as key-pruned for `A-WIDE-STRING`) when a filter matches a non-aggregate projection's leading `ORDER BY` column or an eligible skip index (`minmax`, `set`, `bloom_filter`, `ngrambf_v1`, `tokenbf_v1`).
  - **Limitation:** Offline checks inspect DDL metadata only and cannot guarantee that ClickHouse selects a projection or skips granules at execution time; runtime selection depends on ClickHouse server version, part counts, settings (`optimize_use_projections`, `use_skip_indexes`), and predicate selectivity.
  - **Workaround:** On a live connection, call `frame.explain({ indexes: true })` to verify actual server-side primary-key, projection, and skip-index pruning.

---

## Internal Compiler Completeness Guards

The remaining `notYet()` branches are defensive completeness guards in the pass-1 readiness checker and IR switches. In normal usage on documented DSL APIs, all specified contract members are lowerable; hitting these indicates a custom/unrecognized AST/plan node or future IR extension:

- **Unlowered plan readiness catch-all** — Surface guard in pass-1 `compiles()` if an AST node, built-in, or reduction cell carries an unimplemented lowering wait tag.
  - **Workaround:** Inspect `plan.advise()` / `compiles()` diagnostics and rewrite the unlowered step using supported DSL builders.
  - **Site:** <code>src/bind.ts :: Compiling ${waits}</code>
- **Unrecognized built-in, expression IR, source IR, or frame step IR kind** — Switch fallbacks for unknown IR nodes (for example forged/unsupported canonical IR bytes or internal experimental node kinds).
  - **Workaround:** Construct plans with standard `@chdf/chdf` builders and verify canonical plans with `loadPlan()` before compiling.
  - **Site:** <code>src/bind.ts :: Compiling ${node.name}()</code>
  - **Site:** <code>src/bind.ts :: Compiling ${node.kind}</code>
  - **Site:** <code>src/bind.ts :: Compiling ${(node as { kind: string }).kind}()</code>
  - **Site:** <code>src/bind.ts :: Compiling ${node.kind}()</code>

---

## Edge Lakehouse, Receipts, and Incrementalization Boundaries (`fail("E-CAPABILITY")`)

The following runtime boundaries throw `ChdfError("E-CAPABILITY")` directly (not `notYet()`):

- **Pure-JS edge codecs (`@chdf/chdf/lake`, `@chdf/chdf/parquet`, ADR `0255`)** — Raw RFC 1951 deflate (`avro.codec = "deflate"`) and RFC 1952 `GZIP` Parquet pages decode synchronously in pure TypeScript with a `256 MiB` default `maxOutputBytes` zip-bomb guard (`E-VALUE`). `BROTLI` Parquet pages and Avro `snappy`-compressed Iceberg manifests remain refused with `E-CAPABILITY` in the pure-JS edge bundle (escalate to ClickHouse via `adaptiveExecute()`).
- **Cryptographic receipts (`@chdf/chdf/receipt`, ADR `0256`)** — Synchronous `createReceipt()` / `verifyReceipt()` support unsigned and `hmac-sha256` proofs only (L10-pure, explicit `issuedAt`). WebCrypto `ed25519` signing and verification require the async `createReceiptAsync()`, `verifyReceiptAsync()`, or `verifyReceiptChainAsync()` APIs.
- **Feldera / DBSP ANSI/Calcite emitter (`emitFelderaSql()`, `@chdf/chdf/seal`, ADR `0257`)** — Refuses ClickHouse-specific or non-portable constructs (`rawSql`, `dictGet`, `windowFunnel`, opaque `call`/`aggCall`, unbound `param`, `relativeTime`, `sample`, non-`"none"` `resample` fill, `explode`, `unpivot`, collations, non-finite float literals, and unsupported builtins/float predicates) with `E-CAPABILITY` rather than emitting invalid SQL.

