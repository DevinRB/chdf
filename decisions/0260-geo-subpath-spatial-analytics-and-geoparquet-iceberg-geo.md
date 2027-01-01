# 0260: `@chdf/chdf/geo` Subpath, GeoParquet 1.1 Metadata & Pruning, Nested Parquet, and Iceberg v3 Geo

2027-01-01 · accepted · issues #783, #790

**Context.** Following ADR 0258 (native ClickHouse geo types, branded `H3Index`, lossless binary wire codecs, `Column.getBytes()`, version-aware spatial advisories, and closed L9-safe `geo.*` core ops) and ADR 0259 (automated `tsc --emitDeclarationOnly`, type-parity checks, and single-source `spec/data/subpaths.json`):

1. **Parquet binary, nested-type, and GeoParquet 1.0/1.1 gaps (#790):**
   - `src/parquet.ts` passed `utf8: true` to `hyparquet`, corrupting unannotated `BYTE_ARRAY` and `FIXED_LEN_BYTE_ARRAY` payloads (including raw ISO WKB) into `U+FFFD`.
   - `hyparquet`'s default GeoParquet WKB-to-GeoJSON converter remained active, turning WKB bytes into GeoJSON objects that `normalizeParquetValue()` then passed to `JSON.stringify()` (and failing on EWKB).
   - `mapElementDtype()` ignored `parquetSchema(meta)` tree children, collapsing Parquet `LIST`, `MAP`, and `STRUCT` (including GeoParquet 1.1 `bbox` covering structs) into `String` (and throwing on `BigInt` inside `JSON.stringify`).
   - `prepareReadInputs()` stripped `DECIMAL` metadata only at top-level names rather than across entire selected column subtrees.
   - `ParquetFileMetadata` and `ParquetRowGroupMeta` discarded parsed GeoParquet `geo` `key_value_metadata`, column `statistics`, and `geospatial_statistics` (preventing spatial row-group bounding-box pruning).
   - `writeParquet()` stringified raw `Uint8Array` binary columns and nested `Array`/`Map`/`Tuple` columns into `UTF8`.
2. **Iceberg binary & v3 geo gaps (#790):**
   - `src/lake.ts:normalizeIcebergValue()` called lenient `utf8Decoder.decode()` on `Uint8Array` values, destroying `icebird`'s `utf8: false` lossless binary fidelity.
   - `src/iceberg-shared.ts:mapIcebergType()` did not explicitly handle Iceberg v3 `geometry`/`geometry(...)` and `geography`/`geography(...)` type strings.
3. **Higher-level spatial analytics & GIS interoperability (#783):**
   - Spatial workflows (H3/bbox candidate-pruned joins, k-NN, fanout-safe M:N areal crosswalks, spatial econometrics, Getis-Ord hotspots, Web Mercator / MVT vector tile queries, pure-JS WKB/EWKB/WKT/GeoJSON codecs, and Iceberg `bbox` filter pushdown) belong in an opt-in zero-dependency subpath `@chdf/chdf/geo` so core `@chdf/chdf` and `guide.gzip` stay lean and under budget.

**Decision.**

1. **Lossless Parquet binary, recursive nested schema mapping, GeoParquet 1.0/1.1 metadata, & spatial row-group pruning (`src/parquet.ts`, #790):**
   - Replace flat `mapElementDtype()` with recursive `mapTreeDtype(node: SchemaTree)` supporting Parquet `LIST` → `Array`, `MAP` → `Map`, `STRUCT` → named `Tuple` (preserving GeoParquet 1.1 `bbox: Tuple(xmin Float64, ymin Float64, xmax Float64, ymax Float64)`), and `DECIMAL` subtree stripping in `prepareReadInputs()`.
   - Invoke `hyparquet` with `utf8: false` and explicit `parsers` (`stringFromBytes` / `jsonFromBytes` decode UTF-8; `geometryFromBytes` / `geographyFromBytes` pass raw WKB `Uint8Array` through untouched).
   - Remove `utf8Decoder.decode()` from `normalizeParquetValue()` `case "string"` (relying on `src/local.ts:buildColumn()` raw `Uint8Array` storage + `Column.getBytes()`) and normalize `array`, `map`, and `tuple` recursively (handling both JS arrays and struct objects without `JSON.stringify` crashes).
   - Export `ParquetBoundingBox`, `ParquetGeospatialStatistics`, `ParquetColumnStatistics`, `ParquetGeoCoveringBbox`, `ParquetGeoColumnMeta`, and `ParquetGeoMetadata`. Expose `geo?` on `ParquetFileMetadata` and `statistics?` / `geospatialStatistics?` keyed by dot-joined `path_in_schema.join(".")` on `ParquetRowGroupMeta`. Resolve GeoParquet 1.1 `covering.bbox` strictly **by field name** (`xmin`/`ymin`/`xmax`/`ymax`), never struct ordinal position.
   - Add `bbox?: readonly [minLon: number, minLat: number, maxLon: number, maxLat: number]` and `geoColumn?: string` spatial row-group pruning in `readParquet()` / `parquetToLocal()`, supporting antimeridian wraps (`minLon > maxLon`) and skipping HTTP Range fetches for pruned row groups.
   - Update `writeParquet()` to emit raw `Uint8Array` payloads as plain `BYTE_ARRAY` (no `UTF8`, no `GEOMETRY` auto-unconversion of raw WKB bytes), optional `binaryColumns?: readonly string[]`, recursive 3-level `LIST`/`MAP` & `STRUCT` (converting JS tuple arrays to `{ [fieldName]: val }` for `dremel.js`), and optional `geo?: ParquetGeoMetadata` merged into `key_value_metadata`.

2. **Iceberg lossless binary & v3 geo (`src/lake.ts`, `src/iceberg-shared.ts`, #790):**
   - Preserve raw `Uint8Array` payloads in `src/lake.ts:normalizeIcebergValue()` `case "string"` without `utf8Decoder.decode()`.
   - Explicitly recognize Iceberg v3 `geometry`, `geometry(...)`, `geography`, and `geography(...)` in `src/iceberg-shared.ts:mapIcebergType()` as lossless binary `String` storage (`Uint8Array` via `Column.getBytes()` — matching Iceberg v3 ISO WKB representation and `src/local.ts` byte buffers without conflating with ClickHouse's `Variant`-encoded native `Geometry` column layout).

3. **Dedicated `@chdf/chdf/geo` subpath (`src/geo.ts`, #783):**
   - Add the 28th subpath export `./geo` in `package.json`, `spec/data/subpaths.json` (tier `experimental`, isolation `["no-node", "no-arrow", "no-hyparquet"]`), `docs/semver.md`, `src/guide.ts`, and `spec/data/docs.json`.
   - Zero runtime dependencies, 0 B added to core `@chdf/chdf`, pure synchronous codecs (`L10`), and pure L9-safe `geo.*` / core IR plan builders:
     - **Hygiene:** `guardCoords`, `guardH3`, `safeToH3`, `h3Index`.
     - **Candidate-pruned spatial joins & k-NN:** `spatialJoin` (H3 `gridDisk` or bbox prefilter + exact `withinDistance` / `pointInPolygon`, supporting both ClickHouse `Frame` and `LocalFrame`), `nearestNeighbors`.
     - **Fanout-safe areal interpolation:** `geoCrosswalk` (explicit `cardinality: "m:n"` awareness, weighted additive sums, weighted ratios/averages, and role tagging via `withRoles`).
     - **Spatial econometrics & hotspots:** `distanceDecay` (`"exponential" | "power" | "gaussian"`), `idwWeight`, `compWeighting`, `spatialAccessibility`, `weightedCentroid`, `spatialDensity`, `hotspotsGetisOrd` (Getis-Ord G_i* z-score over H3 `gridDisk`).
     - **Web mapping & vector tiles:** `slippyTileBbox`, `lonLatToTile`, `mvtTileQuery` (verified live against ClickHouse `26.8` and `26.12` returning valid MVT protobuf bytes via `Column.getBytes(0)`).
     - **Pure-JS codecs & Iceberg pushdown:** `parseWkb` / `toWkb` (ISO WKB & EWKB `0x20000000` SRID, little- & big-endian, all 7 geometry types), `parseWkt` / `toWkt`, `toGeoJsonGeometry` / `fromGeoJsonGeometry`, and `geoBboxFilter` (returns `IcebergFilter` over `covering.bbox` or `lon`/`lat`, including antimeridian splits).

**Consequences.**
- Core bundle size (`core.gzip`) is unchanged; `guide.gzip` stays within its `64,000 B` ceiling.
- Raw WKB/EWKB/binary bytes, Parquet `STRUCT`/`LIST`/`MAP`, GeoParquet 1.1 named-field `bbox` pruning, Iceberg v3 `geometry`/`geography`, and `Table.toArrow()` / `LocalFrame` round-trip losslessly.
- All `@chdf/chdf/geo` ClickHouse SQL paths (including `mvtTileQuery`, `spatialJoin`, `nearestNeighbors`, `geoCrosswalk`, and `hotspotsGetisOrd`) are verified live against both ClickHouse `26.8` and `latest` (`26.12`) under default and JIT (`min_count_to_compile_expression=0`) settings.
