# 0179. Scalar & Accessor Ergonomics, `argMax`/`argMin` Sort-Key Specs, `dropMatching`/`renameWith`, Readable `toSource()`, `formula.ts` Parity, and Richer `law.*` / `CHECK` Proofs

- **Status:** Accepted
- **Date:** 2026-12-20
- **Package:** `#539`

## Context

Issue `#539` identifies three daily ergonomics and parity gaps across expressions, formulas, and data-contract proofs:

1. **Scalar, combinator, accessor, and formatting ergonomics:**
   - Safe division (`num.div(den.nullIf(0))`), clamping (`x.clamp(lo, hi)`), and lookup mapping (`code.mapValues({ A: "Alpha", B: "Beta" }, "Other")`) previously required verbose `when(...)` chains or untyped `fn.*` (`TOpaque`) fallbacks.
   - `between()` in `spec/contracts.ts` restricted bounds to literals/placeholders and lacked `{ minExclusive, maxExclusive }`, even though `src/expr.ts` delegates directly to `ge`/`le`.
   - Frequent string, array, map, named-tuple, and JSON operations (`str.extractAll`, `str.replaceOne`, `str.ilike`, `Placeholder` in `str.concat`, `arr.join`, `arr.reverse`, `arr.slice`, `arr.indexOf`, `arr.min`, `arr.max`, `arr.sort({ dir: "desc" })`, `map.at(exprKey)`, `map.values()`, `map.contains(k)`, `map.len()`, `tupleField("name")`, `jsonHas(path)`, `jsonKeys(path?)`) lacked typed accessors.
   - `argMax`/`argMin` accepted only bare expressions in uniform direction, unable to express mixed-direction or explicit-NULL-placement tie-breakers like `r.val.argMax(r.priority.asc(), r.ts.desc())`.
   - Schema-driven column cleanup (`dropMatching`, `renameWith`) had no compile-time desugaring helpers on `Frame` / `LocalFrame`.
   - `toSource()` emitted raw JSON IR blobs for `withRoles`, `expect`, and `window` instead of readable DSL syntax.
2. **`src/formula.ts` parity:**
   - The 8 ranking/ewm kernels (`rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, `nthValue`, `ewm`) and everyday constructs (`if`/`when`, infix `in`/`not in`, infix `between ... and ...`/`not between`, `dictGet`, `ago`, `subquery`, and `.where()`/`.distinct()` combinators) were unavailable inside `expr` / `where` formulas.
3. **Richer `law.*` & `CHECK` recognition:**
   - `law.between` only accepted two-sided JS `number` bounds (excluding `Date`/`Date32`/`DateTime64`/`bigint`/`String` and one-sided bounds), and there was no `law.in(col, values)`.
   - `evidence.ts` only proved `law.notNull(col)` from column nullability, not from upstream `.filter(r.col.notNull())`.
   - `src/pull.ts` `recognise()` skipped common ClickHouse `CHECK` idioms: `startsWith(col, '...')`, `length(col) ...`, `notEmpty(col)`, and `col != ''` length semantics.

## Empirical verification (ClickHouse 26.8.51.4 & 26.11.6.4)

All new lowerings were probed against both local servers under default settings and `min_count_to_compile_expression=0`:

- **`nullIf(x, y)`:** Preserves the left-hand type wrapped in `Nullable(...)` across `Int8..Int256`, `UInt8..UInt256`, `Float32/64`, `Decimal*` (including mixed scales), `String`, `FixedString`, `LowCardinality(String)`, `Enum8/16`, `Bool`, `Date`, `Date32`, `DateTime`, `DateTime64` (mixed precision), `UUID`, `IPv4`, `IPv6`. `nullIf(-0.0, 0.0) -> NULL`, `nullIf(NaN, NaN) -> NaN`, `nullIf(5, NULL) -> 5`.
- **`clamp(x, lo, hi)`:** Native ClickHouse `clamp()` swallows `NaN` (`clamp(NaN, 0, 10) -> 10`) and throws `Code 36` on `lo > hi` or `NaN` bounds; native `greatest(0, least(10, NaN))` also differs between 26.8 (`NaN`) and 26.11 (`10`). Lowering via `letMany` + explicit `isNull`/`isNaN` guards and `if(x > hi, if(hi < lo, lo, hi), if(x < lo, lo, x))` matches `greatest(lo, least(hi, x))` with full NULL/NaN propagation identically on 26.8, 26.11, JIT, `toLocal()`, and `reference.ts`.
- **`multiIf` for `mapValues`:** `multiIf(x = p0, v0, ..., fallback)` evaluates cleanly with nullable inputs and bound parameters (L8) across every scalar type under both servers and JIT; unmatched and `NULL` inputs fall through to `fallback` (or `NULL` when omitted).
- **String/Array/Map/Tuple/JSON lowerings:**
  - `extractAll` rejects `FixedString` unless unwrapped via `substring(x, 1)` (`ctx.text`), and returns non-nullable `Array(String)` (`[]` on `NULL`).
  - `ilike` is Unicode case-insensitive on both 26.8 and 26.11.
  - `replaceOne(s, '', r)` returns `s`; `NULL` in any operand propagates `NULL`.
  - `arrayMin`/`arrayMax` return `Nullable(E)` on `Array(Nullable(E))` (including `NULL` on empty `[]`), skip `NaN` when finite values exist (S3), and return type defaults on empty non-nullable `Array(E)` unless guarded via `if(empty(a), CAST(NULL AS Nullable(E)), toNullable(arrayMin(a)))`.
  - `arrayReverseSort` sorts descending with `NaN` adjacent to `NULL` and `NULL` last, matching S2 (`[inf, 1, -0, 0, -inf, nan, NULL]`).
  - `indexOf` returns 1-based `UInt64` (`0` when absent), matches `-0.0` with `0.0`, never matches `NaN` (S27), and finds `NULL` in `Array(Nullable(T))` when searching `NULL`.
  - `mapContains(m, CAST(NULL, 'Nullable(K)'))` returns `0`; guarding nullable keys with `if(isNull(k), CAST(NULL AS ...), ...)` preserves SQL 3-valued NULL propagation on both `map.at` and `map.contains`.
  - `JSONExtractKeys(j)` directly on native `JSON` returns `[]` on both servers, whereas `JSONExtractKeys(toJSONString(j))` returns the object's keys; `JSONExtractKeys(CAST(NULL, 'Nullable(String)'))` throws `Code 43` on 26.8 unless guarded with `if(isNull(x), CAST([] AS Array(String)), JSONExtractKeys(assumeNotNull(x), ...))`.
  - `tupleElement(col, 'name')` resolves named tuple fields preserving element dtype and nullability.
  - `argMaxOrNull`/`argMinOrNull` over guarded `tuple(...)` with direction-aligned `isNotNull`/`isNull`, `isNaN`/`NOT isNaN`, and `against()` handles mixed directions, `nulls: "first" | "last"`, and `NaN` identically on 26.8 and 26.11.

## Decision

### 1. Scalar, combinator, accessor, `argMax`/`argMin`, column helpers, and readable `toSource()`

- **Built-ins (`Builtin`, `src/builtins.ts`, `spec/contracts.ts`, `spec/spec.md`):**
  - Add 17 closed built-ins (safe in `loadPlan` safe mode, L11, with full `BUILTINS`, `BUILTIN_INFER`, `BUILTIN_BIND`, `BUILTIN_SQL`, `BUILTIN_LOCAL`, and `test/reference.ts` parity):
    - `nullIf` (`CoreOps`: `col.nullIf(sentinel)` -> `Val<K, T, true>`, works at `row`, `agg`, and `scalar` grains; scalar types only).
    - `clamp` (`OrderOps`: `col.clamp(lo, hi)` -> `Val<CombineKind<...>, T, ...>`, works at `row`, `agg`, and `scalar` grains; rejects inverted literal bounds `lo > hi`).
    - `str.extractAll(pattern)` (`Array(String)`, `[]` on `NULL`), `str.replaceOne(find, replacement)`, `str.ilike(pattern)`. Allow `Placeholder<string>` in `str.concat`.
    - `arr.join(separator?)` (`Array(String|Enum|Int|Bool)` -> `String`), `arr.reverse()`, `arr.slice(offset, length?)`, `arr.indexOf(value)` (`UInt64`), `arr.min()` / `arr.max()` (`Nullable(E)` on ordered scalar arrays), and extend `arr.sort(options?: { dir?: "asc" | "desc" })` (`dir: "asc"` omitted in IR to preserve existing `planHash`).
    - `map.values()`, `map.contains(k)`, `map.len()` inside a new `MapAccessors.map` namespace alongside `map.at(key)` (aliasing the core `at` node) and `map.keys()` (aliasing the `keys` built-in). Existing top-level `.at(key)` (now also accepting row expressions and `Placeholder`) and `.keys()` remain 100% backward compatible.
    - `tupleField(field)` on `TupleAccessors` (extending `TTuple<Items, Fields>` and `t.Tuple({ ... })` for named ClickHouse tuples; L8 identifier-validated via `ident()`).
    - `jsonHas(path)` and `jsonKeys(path?)` on `JsonAccessors` (L8 path-validated via `jsonPathName()`).
- **`col.mapValues(record, fallback?)` (`CoreOps`, `src/expr.ts`):**
  - Desugars directly to the core `case` node (`multiIf` with L8 bound parameters) per spec §3.1 rule 7, parsing record keys according to the receiver's scalar `RType` (`int`/`bigint`, `float`, `decimal`, `bool`, `string`, `enum`, `date`, `time`, `uuid`, `ip`), checking closed `Enum` domains (S25) and `NaN` refusal (S27), and coercing record values and optional `fallback` identically to `when()` (returning `NULL` when unmatched if `fallback` is omitted). Works at both `row` and `agg` grains.
- **`between(low, high, options?)` (`OrderOps`, `src/expr.ts`, `src/sql.ts`):**
  - Accept expression bounds (`PeerKind<K>`, `OrderPeer<T>`) and `{ minExclusive?: boolean; maxExclusive?: boolean }`, desugaring to `(minExclusive ? gt : ge)(low).and((maxExclusive ? lt : le)(high))`. Extend `isBetween` in `src/sql.ts` to match `GT` as well as `GTE` so compound receivers evaluate once via `let1` (L13).
- **`argMax`/`argMin` sort-key specs (`CommonKernels`, `src/expr.ts`, `src/load.ts`, `src/bind.ts`, `src/sql.ts`, `src/local.ts`, `src/evidence.ts`, `src/mv.ts`, `test/reference.ts`):**
  - Accept single, array, or variadic `SortKeySpec` arguments (`r.val.argMax(r.priority.asc(), r.ts.desc())`) alongside existing bare-expression forms.
  - Bare-expression calls preserve existing IR (`args: [val, k1, ...]`, `options: {}`) and `planHash`.
  - Calls containing any `SortKeySpec` store normalized `SortKey[]` in `options.orderBy` with `args: [val]` (`KERNELS.argMax = "1+ orderBy"`). For each key, `asc` follows the kernel's natural direction (larger wins `argMax`, smaller wins `argMin`) and `desc` inverts it; finite/±Inf values beat `NaN`; `nulls: "last"` (default) ranks `NULL` least preferred and `nulls: "first"` ranks `NULL` most preferred. Emits `A-NONUNIQUE-ORDER` under S10 when keys do not cover a unique key set.
- **`dropMatching` and `renameWith` (`Frame` & `LocalFrame`, `spec/contracts.ts`, `src/frame.ts`, `src/local.ts`):**
  - Pure compile-time helpers requiring a known schema (`E-TYPE` on dynamic frames) that desugar directly to `drop()` / `rename()` (or no-op when no columns match/change), adding zero new IR nodes. `renameWith` supports callback `(name) => string`, `(pattern: RegExp, replacement: string)`, and statically typed `{ prefix?, suffix?, match? }` forms.
- **Readable canonical source (`src/source.ts`, `spec/source.ebnf`, `spec/source.corpus`):**
  - `toSource()` formats `window` scopes as `.over(...)` / `.cum(...)` / `.roll(...)` (omitting defaults), `withRoles` as named arguments `.withRoles(eventTime: 'ts', tieBreakSeq: 'seq')`, and `expect` as `.expect(law.<kind>(...)[.check() | .assume()], ...)`.
  - `parseSource()` and `spec/source.ebnf` accept both the readable DSL forms and the legacy `.window({...})`, `.withRoles({...})`, `.expect([{...}])` forms for backward compatibility without reserving `law` as a column identifier outside `.expect(...)`.

### 2. `src/formula.ts` parity (`spec/expr.ebnf`, `spec/expr.corpus`, `src/formula.ts`)

- Add the 8 missing §5.3 kernels to `REDUCTIONS` and `spec/expr.ebnf`: `rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, `cumeDist`, `nthValue`, `ewm` (plus all 17 new built-ins and `map.at` / `map.keys`).
- Add call forms `if(cond, then, else?)`, `when(c1, v1, ..., else?)`, `dictGet(dict, attr, key, defaultOrNull?)`, `ago(duration)`, and `subquery(frame)`.
- Add infix comparison forms `x in (v1, v2, ...)`, `x not in (...)`, `x in ${val}`, `x not in ${val}`, `x between lo and hi`, and `x not between lo and hi` without reserving `in` or `between` as bare column identifiers.
- Add `.where(predicate)` and `.distinct()` postfix combinators on reduction calls inside formulas (`sum(x).where(y > 0).distinct()`).

### 3. Richer `law.*` & `CHECK` recognition (`spec/contracts.ts`, `src/expr.ts`, `src/evidence.ts`, `src/load.ts`, `src/bind.ts`, `src/local.ts`, `src/pull.ts`, `src/catalog.ts`, `src/info.ts`, `src/io.ts`)

- **Extended `law.between`:** Support `Date`, `Date32`, `DateTime`, `DateTime64`, `bigint`, `Decimal`, `Float`, `Int`, and `String` bounds (`min?: number | string`, `max?: number | string`, at least one required), plus one-sided bounds via `null`/`undefined` or `{ min?, max?, minExclusive?, maxExclusive? }`.
- **New `law.in(column, values)`:** Asserts every non-NULL value belongs to a closed set of literal values; statically proved from upstream `.filter(r.col.isIn([...]))` / `eq` / `OR` filters or closed `Enum`/`Bool` domains, and enforced at runtime with `{ check: true }` (L8-parameterized) or recorded with `{ assume: true }`.
- **Filter-proved `law.notNull(col)`:** `src/evidence.ts` proves `law.notNull(col)` from upstream `.filter(r.col.notNull())` (and non-NULL-preserving comparisons/matches/`isIn` outside `isNull(col) OR ...`), propagating through projections/renames/inner/semi/anti joins and clearing on outer-join nullable sides and unions where any branch can be NULL.
- **Expanded `src/pull.ts` `recognise()` & `Domain.length`:** Recognise `startsWith(col, '...')` (`startsWithUTF8`), `length(col) <op> n` (`lengthUTF8`, `char_length`, `length(col) BETWEEN a AND b`), `notEmpty(col)`, and `col != ''` (`<> ''`). Derive `domain.pattern` (`^<escaped>`) from `startsWith` and optional `domain.length` (`{ standing: "declared", min?, max?, sources }`) from `length`/`notEmpty`/`!= ''`, surfacing in `info()`, `toJsonSchema()` (`minLength`/`maxLength`), and `A-VALUE-OUTSIDE` advisories. Update the three legacy `length(venue)` `null` expectations in `test/constraints.ts`.

## Consequences

- Every new built-in, accessor, sort-key `argMax`/`argMin`, formula construct, and law compiles cleanly with full ClickHouse `26.8` & `26.11` (default + JIT), `toLocal()`, `toSource()`/`parseSource()`, `loadPlan()` safe mode, and `test/reference.ts` parity.
- Existing `arr.sort()`, `argMax`/`argMin` bare-key plans, `law.between(col, lo, hi)` plans, and legacy canonical sources remain backward compatible with unchanged IR hashes.
- `spec/data/`, `dogfood/golden/`, `spec/expr.ebnf`, `spec/source.ebnf`, and `BUDGETS.md` update in the same PR.

## Owner Fixture Review Sign-Off

On 2026-12-20, `@DevinRB` explicitly approved updating `fixtures/discovery.ts` (`note_short` `length(note) <= 16` now recognised as `true`), `fixtures/discovery.snapshot.json`, `fixtures/REVIEW.md`, and `fixtures/reviewed.json` under decision 0179.
