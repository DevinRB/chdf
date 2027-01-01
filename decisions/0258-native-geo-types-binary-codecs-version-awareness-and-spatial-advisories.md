# 0258: Native Geo Types, Branded H3Index, Lossless Binary Codecs, Version-Aware Advisories & L9-Safe `geo.*`

2027-01-01 · accepted · issues #782, #788, #789

**Context.** ClickHouse natively ships eight geospatial types (`Point`, `Ring`, `LineString`, `MultiPoint`, `MultiLineString`, `Polygon`, `MultiPolygon`, `Geometry`), Uber H3 functions, geohash, spherical/Cartesian geometry functions, WKB/WKT codecs, and MVT tile encoding. Prior to this decision:
1. All eight ClickHouse geo types parsed as `opaque`, causing `RowBinary` decoding (`src/rowbinary.ts`) to interpret IEEE-754 coordinate tuples and `Geometry` `Variant` tags as LEB128 string lengths (corrupting or truncating data) and `ArrowStream` (`src/arrow.ts`) to emit spurious `schemaDrift` or throw `E-CAPABILITY` on Dense Unions (`Type.Union` = `14`).
2. `Column.get(row)` always decoded `String`/`FixedString` bytes via `TextDecoder`, corrupting arbitrary binary payloads (`wkb()`, `MVTEncode()`, Parquet `BYTE_ARRAY`, Iceberg `binary`) into `U+FFFD`; `LocalFrame`, `rowsToTable()`, and `externalTable()` lacked raw `Uint8Array` preservation; and `Table.slice()` failed to rebase empty UTF-8 slice offsets.
3. ClickHouse geo functions suffer from subtle `(lat, lon)` vs `(lon, lat)` argument-order reversals (`geoToH3` setting `geotoh3_argument_order` flips between `26.8` and `26.12`, `h3PointDistM` takes `(lat, lon)` opposite `geoDistance`, `h3ToGeoBoundary` returns `(lat, lon)` regardless of `h3togeo_lon_lat_result_order`) and version-specific bugs in ClickHouse `26.2–26.10` (`POLYGON` dictionary Boost rescaling bug, `h3PolygonToCells` regression).
4. `CatalogSnapshot.serverVersion` was discarded at catalog construction, `DictionaryInfo` discarded `LAYOUT(...)` and `RANGE(MIN a MAX b)`, and lazy `UnopenedTable` materialization dropped cross-database dictionaries.

**Decision.**

1. **Compiler server-version & dictionary metadata propagation (#789):**
   - Extend `DictionaryInfo` (and `CatalogSnapshotLike`) with optional `layout?: string` (normalized uppercase, e.g. `"POLYGON"`, `"FLAT"`, `"HASHED"`, `"RANGE_HASHED"`, `"IP_TRIE"`) and `range?: readonly [min: string, max: string]`, extracted directly from `CREATE DICTIONARY` definitions in `src/pull.ts:dictionaryOf()` (preserving ADR 0033 `system.tables` grant safety without querying `system.dictionaries`).
   - Extend `CatalogInfo` with optional `serverVersion?: string`.
   - Add `ParsedServerVersion`, `parseClickHouseVersion()`, `versionAtLeast()`, and L2-safe `catalogServerVersion = new WeakMap<object, ParsedServerVersion>()` in `src/classify.ts` (treating synthetic sentinels like `"offline-ddl"` as `undefined`). Propagate through `src/catalog.ts`, `src/connect.ts` (merging `curSnapshot.dictionaries` during lazy `UnopenedTable` opening), `src/info.ts`, and `src/bind.ts`.

2. **First-class ClickHouse Geo types & branded `H3Index` (#782):**
   - Add `GeoKind = "Point" | "Ring" | "LineString" | "MultiPoint" | "MultiLineString" | "Polygon" | "MultiPolygon" | "Geometry"` and `{ readonly kind: "geo"; readonly geo: GeoKind }` to `ChDtype`.
   - Add exactly two new `ValidType` members to keep TypeScript type-check instantiations within budget:
     - `TGeo<G extends GeoKind = GeoKind>` (`{ readonly t: "geo"; readonly geo: G }`), with `t.Point`, `t.Ring`, `t.LineString`, `t.MultiPoint`, `t.MultiLineString`, `t.Polygon`, `t.MultiPolygon`, and `t.Geometry`. ClickHouse forbids `Nullable(Point..Geometry)` (represented at runtime and statically by excluding `TGeo` from `ScalarCastType`); `Geometry` carries ClickHouse's native Variant `NULL` (`255` in RowBinary, `Type.Null` branch in Arrow Dense Union) and decodes to frozen `{ type: Exclude<GeoKind, "Geometry">, coordinates }` or `null`.
     - `TH3Index` (`{ readonly t: "h3" }`), with `t.H3Index` (`text: "UInt64"`, runtime identifier brand `"h3"`). Outside `NumT`/`NumLike`, preventing accidental arithmetic, `sum()`, `mean()`, or mixing with plain integers/row counts while permitting `eq`/`ne`/`isIn`/`lt`–`ge`/`groupBy`/`join`/`sortBy`/`t.Nullable(t.H3Index)` and explicit `cast(t.UInt64)`/`cast(t.H3Index)`.

3. **Lossless wire codecs, zero-copy `Column.getBytes()`, & binary safety (#788):**
   - Decode all eight ClickHouse geo types losslessly with exact L4/L5 parity across both `RowBinaryWithNamesAndTypes` (including `Geometry` Variant discriminator table `0: LineString, 1: MultiLineString, 2: MultiPolygon, 3: Point, 4: Polygon, 5: Ring, 6: MultiPoint, 255: NULL`) and `ArrowStream` (including Dense/Sparse `Type.Union` typeId `14` and `ARROW:extension:name` GeoArrow metadata).
   - Add zero-copy `Column.getBytes(row): Uint8Array | null` and `Column.toBytes(): (Uint8Array | null)[]` to `Column<C>` backed directly by untouched `utf8` / `dictionary(utf8)` byte buffers without UTF-8 replacement (`U+FFFD`).
   - Preserve raw `Uint8Array` in `LocalFrame` `buildColumn()` and `rowsToTable()`; emit Arrow `Type.Binary` when `Table.toArrow()` encounters non-UTF-8 byte buffers and emit GeoArrow extension metadata on geo columns; fix `Table.slice()` empty-slice UTF-8 offset rebasing; encode `externalTable()`/`joinLocal()` in `RowBinary` whenever a `Table` column holds non-UTF-8 binary bytes.

4. **Closed L9-safe core `geo.*` expression namespace & advisories (#782):**
   - Introduce closed safe-mode IR expression node `{ kind: "geo", op: GeoOp, args: readonly Node[] }` (canonical source spelling `geo('<op>', ...)` in `spec/source.ebnf` so `geo` remains non-reserved as a column name), exported from core as `geo` with **zero** additions to `Builtin` / `spec/data/functions.json` (preserving `guide.gzip <= 64 kB`).
   - Standardize all `geo.*` builders on canonical `(lon, lat)` order and lower version-sensitively:
     - `geo.toH3(lon, lat, res)` lowers through `getSetting('geotoh3_argument_order')` so identical SQL executes identically across ClickHouse `26.8` (`lat_lon`) and `26.12` (`lon_lat`).
     - `geo.h3ToGeo(cell)` lowers through `getSetting('h3togeo_lon_lat_result_order')` to canonical `(lon, lat)::Point`; `geo.h3ToBoundary(cell)` lowers via `flipCoordinates(h3ToGeoBoundary(cell)::Ring)`.
     - `geo.h3PointDistM(lon1, lat1, lon2, lat2)` swaps arguments to ClickHouse's `(lat, lon)` order.
     - `geo.h3PolygonToCells(poly, res, mode?)` lowers to `h3PolygonToCellsWithContainment(...)`, avoiding ClickHouse `26.10`'s `h3PolygonToCells` regression.
     - `geo.haversineM(lon1, lat1, lon2, lat2)` provides exact WGS 84 authalic spherical haversine distance in meters (avoiding ClickHouse `greatCircleDistance`'s ~0.24–0.3% mid-latitude tangent-plane approximation error).
   - Add two `AdvisoryCode` values to `spec/contracts.ts`, `spec/spec.md`, and `spec/data/errors.json` (`51 → 53` total codes):
     - `A-GEO-COORD-ORDER`: emitted when raw `fn.geoToH3`, `fn.geoDistance`, `fn.greatCircleDistance`, `fn.pointInPolygon`, `fn.h3PointDistM`, `fn.h3ToGeo`, or `fn.h3ToGeoBoundary` is used instead of canonical `(lon, lat)` `geo.*`.
     - `A-GEO-VERSION-BUG`: emitted using `catalogServerVersion` when `dictGet` targets a `POLYGON*` layout dictionary or calls `fn.h3PolygonToCells` on ClickHouse `26.2–26.10`, or calls ClickHouse `26.11+`-only geo functions (`lengthSpheroid`, `exteriorRing`, `groupPolygonUnion`) on servers `< 26.11`.

**Consequences.**
- Zero runtime dependencies added; `core.gzip`, `guide.gzip`, and `types.current.instantiations` stay within all pinned ceilings.
- All eight ClickHouse geo types, `Geometry` Variants, `Column.getBytes()`, binary `externalTable()`, and `geo.*` lowerings verified live against both ClickHouse `26.8` and `latest` (`26.12`) under default, JIT (`min_count_to_compile_expression=0`), and flipped `geotoh3_argument_order` / `h3togeo_lon_lat_result_order` settings.
- Higher-level spatial analytics, fanout-safe crosswalks, MVT tile queries, and GeoParquet/Iceberg v3 geo support follow in dedicated subpath `@chdf/chdf/geo` (ADR 0259, #783, #790).
