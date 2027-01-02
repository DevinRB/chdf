# 0263: Geo & Binary Wire Codecs, H3Index Brand Preservation, Formula `geo.*`, and Safe-Mode `MVTEncode`

Date: 2027-01-02
Status: Accepted
Issues: #802, #803, #804

## Context

The post-Wave G4 comprehensive audit of chdf's binary/geo wire codecs (`#802`), core geo/H3 IR and `LocalFrame` engine (`#803`), and `@chdf/chdf/geo` spatial analytics subpath (`#804`) uncovered several structural gaps:

1. **Lossless binary (`Uint8Array` / WKB) & geo wire codecs (#802):**
   - `encodeFromValues()` (`src/arrow.ts`) and `validateAndPackRowsWithOptions()` (`src/insert.ts`) coerced `Uint8Array` values through `encodeUtf8(String(v))` (turning 21-byte WKB buffers into ASCII CSV bytes) across ArrowStream `conn.insert()` and nested `Array(String)`/`Map`/`Tuple` in `Table.toArrow()`.
   - `toJsonCell()` (`src/insert.ts`) and `formatInlineCell()` (`src/connect.ts`) decoded `Uint8Array` via lossy `TextDecoder`, emitted GeoJSON objects rejected by ClickHouse `JSONEachRow` for `Geometry`, formatted `Point`..`MultiPolygon` as flat arrays instead of tuples in `inline()`, and quoted `t.H3Index` as strings.
   - Embedded `chdb` (`src/chdb.ts`, `src/external.ts`) does not accept raw `RowBinary` in `session.insert()`, skipped recursing `needsRowBinaryExternal` into nested composites, ignored `part.format === "RowBinary"` in `tryBuildArrowColumns`, and omitted `geo`/`h3`/binary `Uint8Array` support in `loadTable()`.
   - `src/arrow.ts` masked schema drift when matching any Arrow `Union` against `Geometry`, lacked `Type.Union` slicing in `sliceFlBatch`, and lacked bounds checks on Dense Union offsets. `src/rowbinary.ts:readJsonNode` omitted `case "geo"`, `src/sources.ts:specFromDtype` omitted `case "geo"`, `src/rows.ts` failed CSV/TSV `Geometry` round-trips, and `src/result.ts` checked `storage.kind === "utf8"` before `base.kind === "string"` in `Column.getBytes()`.

2. **`t.H3Index` brand preservation, geo literals, `JSON(SHARED)`, `geo.*` null safety, and `LocalFrame` / `cols` / `formula` parity (#803):**
   - Because `t.H3Index.text === "UInt64"` while `t.H3Index.rt.kind === "h3"`, round-tripping through IR `typeText` (`cast`, `as`, `lit`, `param`, `loadPlan`, `toSource`/`parseSource`), `catalog()` (`scheme: "h3"`), and `toLocal()` erased the `"h3"` brand and emitted confusing `UInt64 is not comparable with UInt64` errors.
   - Geo literals failed in `loadPlan()` and corrupted in `LocalFrame` (`fromLiteral`).
   - Dotted backticked paths in `JSON(SHARED \`meta.tag\` String)` failed `typeText()`, `specOfText()`, and `parseSource()`.
   - `geo.*` array-returning H3 functions (`h3KRing`, `h3ToBoundary`, `h3Children`, `h3Line`) crashed ClickHouse with Code 117 (`Invalid H3 cell index: 0`) on `Nullable(H3Index)` inputs (including `safeToH3()`), while non-nullable geo constructors (`point`, `h3ToGeo`, `geohashDecode`, `readWkt*`, `readWkb*`, `mvtBbox`, `mvtEncodeGeom`) crashed ClickHouse with Code 349 or injected `null` into non-nullable `Point` in `LocalFrame`.
   - `A-GEO-VERSION-BUG` for `aggFn.groupPolygonUnion` was unreachable inside `if (node.kind === "call")`.
   - `cols.byType()` omitted `"geo"` and `"h3"` from `ColTypeKind` and ignored nullability on `TypeSpec` inputs.
   - `formula.ts` lacked `geo.*` calls and `H3Index` casts, and `emitGeoSql("toH3")` duplicated its coordinate subexpressions.

3. **`@chdf/chdf/geo` spatial analytics, MVT, and WKT/WKB/GeoJSON codecs (#804):**
   - `spatialJoin()` over-estimated H3 ring reach near icosahedron pentagons and silently capped `kRing` at 20; `h3Index(r.hex)` read `cell.expr?.rt` instead of `cell.rt` and accepted unsafe JS numbers; `spatialAccessibility()` and `geoCrosswalk()` counted unmatched left-join rows as `1n`; `mvtTileQuery()` failed on `tableRef()` and `loadPlan({ mode: "safe" })` because `MVTEncode` was not safe-listed; `slippyTileBbox()` used linear degree margins instead of Web Mercator tile units; `parseWkt()`, `parseWkb()`/`toWkb()`, `toGeoJsonGeometry()`, `guardCoords()`, `nearestNeighbors()`, `hotspotsGetisOrd()`, and `geoBboxFilter()` had edge-case correctness and compliance defects.

## Decision

1. **`ColTypeKind` extension (`spec/contracts.ts`):**
   - Add `"geo" | "h3"` to `ColTypeKind` so `cols.byType("geo")`, `cols.byType("h3")`, and `cols.byType(t.Nullable(t.Int64))` work statically and at runtime, with `TypeSpec` selectors matching exact `nullable` state.

2. **Formula `geo.*` calls (`spec/expr.ebnf`, `src/formula.ts`):**
   - Extend `call` in `spec/expr.ebnf` with `| "geo.", name, ws, "(", arg-list, ")"`, validated in `src/formula.ts` against `GEO_OP_NAMES` and lowered to closed `geo.*` IR nodes.

3. **Backticked dotted paths inside `type` (`spec/source.ebnf`, `src/classify.ts`, `src/load.ts`, `src/source.ts`):**
   - Extend `typebody` in `spec/source.ebnf` to allow `backquoted` segments, and allow backticked dotted identifier segments (`` `a.b` ``) inside parentheses in `typeText()`, `specOfText()`, and `source.ts:type()` so `JSON(SHARED \`meta.tag\` String)` round-trips cleanly.

4. **IR & source preservation of `H3Index` (`src/types.ts`, `src/expr.ts`, `src/load.ts`, `src/bind.ts`, `src/sql.ts`, `src/catalog.ts`, `src/rows.ts`, `src/local.ts`, `src/value.ts`):**
   - Serialize `t.H3Index` (and nested `Nullable(H3Index)` / `Array(H3Index)` / `Map` / `Tuple`) using `"H3Index"` in IR `cast`, `as`, `lit`, `param`, canonical source, and diagnostics, while lowering `H3Index` to ClickHouse `UInt64` in SQL emission, wire parameter slots, DDL, and `parseDtype`.
   - Upgrade `UInt64` columns declared with identifier scheme `"h3"` in `catalog()` (including role overlays) and `toLocal()` / `fromRows()` to `kind: "h3"`.

5. **Safe-mode & offline `MVTEncode` (`src/classify.ts`, `src/load.ts`, `src/geo.ts`):**
   - Allow pure ClickHouse aggregate `MVTEncode` in `checkFunction()` and `loadPlan({ mode: "safe" })` alongside `tuple()` (ADR 0250), so `mvtTileQuery()` operates cleanly on `tableRef()` and safe-mode plans without adding a new aggregate IR node variant.

6. **Consistent `geo.*` Nullable semantics (`src/geo-ops.ts`, `src/expr.ts`, `src/bind.ts`, `src/sql.ts`, `src/local.ts`):**
   - Guard Nullable H3 arguments on array-returning H3 ops (`h3KRing`, `h3ToBoundary`, `h3Children`, `h3Line`) using a valid resolution-0 sentinel H3 cell inside vectorized ClickHouse `if(...)` expressions so `NULL` / `0` rows deterministically return `[]` rather than aborting with Code 117.
   - Refuse Nullable arguments on non-nullable native geo constructors (`point`, `h3ToGeo`, `geohashDecode`, `readWkt*`, `readWkb*`, `mvtBbox`, `mvtEncodeGeom`) at build and bind time with an actionable `E-TYPE` error, matching ClickHouse 26.8/26.12 and `LocalFrame` non-nullable `TGeo` contracts.
   - Allow `TGeo<"Ring">` in `geo.h3PolygonToCells()` (`spec/contracts.ts`, `src/geo-ops.ts`), matching ClickHouse's `h3PolygonToCellsWithContainment` behavior and `spatialJoin({ mode: "pointInPolygon" })`.
   - Lower `geo.toH3()` via single-evaluation `arrayMap` so coordinate expressions are evaluated once per row.

## Consequences

- Binary `Uint8Array` (including raw ISO/EWKB payloads) and all 8 native ClickHouse geo types round-trip losslessly across ArrowStream, RowBinary, `conn.insert()`, `conn.inline()`, `chdb` external tables / `loadTable()`, `fromCsv()`/`fromTsv()`, `openSource()`, and `LocalFrame`.
- `t.H3Index` retains nominal brand isolation across every IR, source, catalog, and local round-trip with clear `"H3Index"` diagnostics.
- `mvtTileQuery()` works identically on `tableRef()`, catalog frames, and L11 safe-mode plans, and `spatialJoin()` eliminates false negatives near H3 pentagons.
- No budget ceilings change (`core.gzip.max`, `guide.gzip.max`, `packs.qf.single.gzip.max` remain unchanged).
