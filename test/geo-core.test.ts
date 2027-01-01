// Wave G2 (ADR 0258, #782, #788, #789):
// Native ClickHouse Geo types, branded H3Index, lossless RowBinary/ArrowStream codecs,
// zero-copy Column.getBytes()/toBytes(), binary externalTable(), closed L9-safe geo.*,
// serverVersion + DictionaryInfo.layout/range propagation, and A-GEO-COORD-ORDER / A-GEO-VERSION-BUG.

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  CatalogSnapshot,
  GeoGeometryValue,
  GeoPoint,
  ResultColumn,
  ResultMeta,
  Transport,
  TransportRequest,
} from "../spec/contracts.ts";
import { decodeArrowStream } from "../src/arrow.ts";
import { versionOf } from "../src/catalog.ts";
import { parseClickHouseVersion, versionAtLeast } from "../src/classify.ts";
import { formatDtype, parseDtype } from "../src/dtype.ts";
import {
  ChdfError,
  build,
  canonicalize,
  catalog,
  connect,
  dictGet,
  fn,
  geo,
  lit,
  loadPlan,
  parseSource,
  planHash,
  t,
  tableRef,
  toLocal,
  toSource,
  wireParams,
} from "../src/index.ts";
import { fromArrow, fromRows } from "../src/io.ts";
import { snapshotOf as pullSnapshotOf, typesOf as pullTypesOf } from "../src/pull.ts";
import { decodeRowBinary, encodeRowBinary } from "../src/rowbinary.ts";
import { Engine } from "../dogfood/engine.ts";

const META: ResultMeta = {
  queryId: "geo-core-test",
  planHash: "geo-core-plan",
  complete: true,
  order: "arbitrary",
  approximate: [],
  cache: "none",
  advice: [],
  ledger: { laws: [], entries: [] },
};

const SF_LON = -122.4194;
const SF_LAT = 37.7749;
const SF_H3_RES7 = 608692970719281151n;
const OAK_LON = -122.2712;
const OAK_LAT = 37.8044;

const SAMPLE_RING: readonly GeoPoint[] = [
  [-122.5, 37.7],
  [-122.5, 37.85],
  [-122.3, 37.85],
  [-122.3, 37.7],
  [-122.5, 37.7],
];

const SAMPLE_HOLE: readonly GeoPoint[] = [
  [-122.45, 37.74],
  [-122.38, 37.74],
  [-122.38, 37.80],
  [-122.45, 37.80],
  [-122.45, 37.74],
];

const SAMPLE_POLY = [SAMPLE_RING, SAMPLE_HOLE] as const;
const SAMPLE_MPOLY = [SAMPLE_POLY] as const;

const RAW_NON_UTF8 = new Uint8Array([0x01, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe, 0x80, 0x00, 0xc0, 0xaf]);
const RAW_WKB_SF_POINT = (() => {
  const buf = new ArrayBuffer(21);
  const view = new DataView(buf);
  view.setUint8(0, 1); // little-endian NDR
  view.setUint32(1, 1, true); // Point
  view.setFloat64(5, SF_LON, true);
  view.setFloat64(13, SF_LAT, true);
  return new Uint8Array(buf);
})();

function makeGeoSnapshot(serverVersion: string | undefined): CatalogSnapshot {
  const keys = { sorting: false, primary: false, partition: false, sampling: false };
  const tables = [
    {
      database: "geo",
      table: "events",
      engine: "MergeTree",
      sortingKey: ["id"],
      primaryKey: ["id"],
      columns: [
        { name: "id", position: 1, typeText: "UInt64", dtype: { kind: "int" as const, bits: 64 as const, signed: false }, keys, domain: {} },
        { name: "lon", position: 2, typeText: "Float64", dtype: { kind: "float" as const, bits: 64 as const }, keys, domain: {} },
        { name: "lat", position: 3, typeText: "Float64", dtype: { kind: "float" as const, bits: 64 as const }, keys, domain: {} },
        { name: "pt", position: 4, typeText: "Point", dtype: { kind: "geo" as const, geo: "Point" as const }, keys, domain: {} },
        { name: "poly", position: 5, typeText: "Polygon", dtype: { kind: "geo" as const, geo: "Polygon" as const }, keys, domain: {} },
        { name: "h3", position: 6, typeText: "UInt64", dtype: { kind: "int" as const, bits: 64 as const, signed: false }, keys, domain: {} },
      ],
      constraints: [],
      roles: { inferred: {}, annotated: {} },
    },
  ];
  return {
    snapshotVersion: "0.5",
    serverVersion: serverVersion ?? "",
    pulledAt: "2027-01-01T00:00:00Z",
    catalogVersion: versionOf(tables),
    tables,
    dictionaries: [
      {
        database: "geo",
        name: "zones_poly",
        keys: [["area", "Polygon"]],
        attributes: [["zone_id", "UInt32"]],
        layout: "POLYGON",
      },
      {
        database: "geo",
        name: "rates_range",
        keys: [["code", "String"]],
        attributes: [["rate", "Float64"]],
        layout: "RANGE_HASHED",
        range: ["valid_from", "valid_to"],
      },
    ],
    functions: {
      scalar: [
        "geoToH3",
        "geoDistance",
        "greatCircleDistance",
        "pointInPolygon",
        "h3PointDistM",
        "h3ToGeo",
        "h3ToGeoBoundary",
        "h3PolygonToCells",
        "lengthSpheroid",
        "exteriorRing",
        "groupPolygonUnion",
      ].map((n) => build.fnName(n)),
      aggregate: ["groupPolygonUnion"].map((n) => build.fnName(n)),
      combinators: [],
    },
  };
}

// ============================================================================
// 1. #789: Server version & dictionary metadata propagation
// ============================================================================

test("#789 [fixture]: parseClickHouseVersion and versionAtLeast handle real versions and synthetic sentinels", () => {
  assert.deepEqual(parseClickHouseVersion("26.8.51.4"), { major: 26, minor: 8, patch: 51, build: 4, raw: "26.8.51.4" });
  assert.deepEqual(parseClickHouseVersion("26.12.3.7-alpine"), { major: 26, minor: 12, patch: 3, build: 7, raw: "26.12.3.7-alpine" });
  assert.equal(parseClickHouseVersion("offline-ddl"), undefined);
  assert.equal(parseClickHouseVersion("unknown"), undefined);
  assert.equal(parseClickHouseVersion(""), undefined);
  assert.equal(parseClickHouseVersion(undefined), undefined);

  const v268 = parseClickHouseVersion("26.8.51.4")!;
  const v2610 = parseClickHouseVersion("26.10.0.1")!;
  const v2611 = parseClickHouseVersion("26.11.1.1")!;
  assert.equal(versionAtLeast(v268, 26, 2), true);
  assert.equal(versionAtLeast(v268, 26, 11), false);
  assert.equal(versionAtLeast(v2610, 26, 11), false);
  assert.equal(versionAtLeast(v2611, 26, 11), true);
});

test("#789 [fixture]: pull.snapshotOf extracts DictionaryInfo layout and range; pull.typesOf emits TGeo and TH3Index", () => {
  const pulled = pullSnapshotOf({
    serverVersion: "26.8.51.4",
    pulledAt: "2027-01-01T00:00:00Z",
    tables: [
      { database: "geo", name: "shapes", engine: "MergeTree", sorting_key: "id", primary_key: "id", partition_key: "", sampling_key: "", definition: "" },
      {
        database: "geo",
        name: "zones_poly",
        engine: "Dictionary",
        sorting_key: "",
        primary_key: "",
        partition_key: "",
        sampling_key: "",
        definition:
          "CREATE DICTIONARY geo.zones_poly (`area` Polygon, `zone_id` UInt32) PRIMARY KEY area SOURCE(CLICKHOUSE(TABLE 'z')) LIFETIME(MIN 0 MAX 60) LAYOUT(POLYGON(store_polygon_key_column 1))",
      },
      {
        database: "geo",
        name: "rates_range",
        engine: "Dictionary",
        sorting_key: "",
        primary_key: "",
        partition_key: "",
        sampling_key: "",
        definition:
          "CREATE DICTIONARY geo.rates_range (`id` UInt64, `valid_from` Date, `valid_to` Date, `rate` Float64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'r')) LIFETIME(0) LAYOUT(RANGE_HASHED()) RANGE(MIN valid_from MAX valid_to)",
      },
    ],
    columns: [
      { database: "geo", table: "shapes", name: "id", ordinal: "1", type: "UInt64", default_kind: "", default_expression: "", sorting: "1", primary: "1", partition: "0", sampling: "0", comment: "" },
      { database: "geo", table: "shapes", name: "pt", ordinal: "2", type: "Point", default_kind: "", default_expression: "", sorting: "0", primary: "0", partition: "0", sampling: "0", comment: "" },
      { database: "geo", table: "shapes", name: "poly", ordinal: "3", type: "Polygon", default_kind: "", default_expression: "", sorting: "0", primary: "0", partition: "0", sampling: "0", comment: "" },
      { database: "geo", table: "shapes", name: "geom", ordinal: "4", type: "Geometry", default_kind: "", default_expression: "", sorting: "0", primary: "0", partition: "0", sampling: "0", comment: "" },
      { database: "geo", table: "shapes", name: "h3", ordinal: "5", type: "UInt64", default_kind: "", default_expression: "", sorting: "0", primary: "0", partition: "0", sampling: "0", comment: "" },
    ],
    functions: [],
  });

  assert.equal(pulled.serverVersion, "26.8.51.4");
  assert.equal(pulled.dictionaries?.length, 2);
  assert.equal(pulled.dictionaries?.[0]?.layout, "POLYGON");
  assert.equal(pulled.dictionaries?.[0]?.range, undefined);
  assert.equal(pulled.dictionaries?.[1]?.layout, "RANGE_HASHED");
  assert.deepEqual(pulled.dictionaries?.[1]?.range, ["valid_from", "valid_to"]);

  const cols = pulled.tables[0]!.columns;
  assert.deepEqual(cols[1]!.dtype, { kind: "geo", geo: "Point" });
  assert.deepEqual(cols[2]!.dtype, { kind: "geo", geo: "Polygon" });
  assert.deepEqual(cols[3]!.dtype, { kind: "geo", geo: "Geometry" });

  // Annotate h3 with scheme "h3" so pull.typesOf emits TH3Index
  const withH3Scheme: CatalogSnapshot = {
    ...pulled,
    tables: [
      {
        ...pulled.tables[0]!,
        roles: { inferred: {}, annotated: { identifiers: [["h3", { scheme: "h3" }]] } },
      },
    ],
  };
  const dts = pullTypesOf(withH3Scheme);
  assert.match(dts, /readonly pt: ColType<TGeo<"Point">, false>/);
  assert.match(dts, /readonly poly: ColType<TGeo<"Polygon">, false>/);
  assert.match(dts, /readonly geom: ColType<TGeo<"Geometry">, false>/);
  assert.match(dts, /readonly h3: ColType<TH3Index, false>/);
  assert.match(dts, /Dictionary \(POLYGON\)/);
  assert.match(dts, /Dictionary \(RANGE_HASHED\).*range: valid_from\.\.valid_to/);
});

test("#789 [fixture]: Catalog.info exposes serverVersion and annotate() preserves version and dictionary metadata", () => {
  const snap = makeGeoSnapshot("26.8.51.4");
  const cat = catalog(snap);
  assert.equal(cat.info().serverVersion, "26.8.51.4");
  assert.equal(cat.info().dictionaries[0]?.layout, "POLYGON");
  assert.deepEqual(cat.info().dictionaries[1]?.range, ["valid_from", "valid_to"]);

  const annotated = cat.annotate([{ database: "geo", table: "events", roles: { entityKeys: ["id"], uniqueKeys: true } }]);
  assert.equal(annotated.info().serverVersion, "26.8.51.4");
  assert.equal(annotated.info().dictionaries[0]?.layout, "POLYGON");

  const snapOffline = makeGeoSnapshot("offline-ddl");
  assert.equal(catalog(snapOffline).info().serverVersion, "offline-ddl");
});

// ============================================================================
// 2. #782: Native Geo types, branded TH3Index, A-GEO-* advisories, source/IR, toLocal()
// ============================================================================

test("#782 [fixture]: parseDtype/formatDtype round-trip all 8 ClickHouse geo types and reject Nullable(geo)", () => {
  const kinds = ["Point", "Ring", "LineString", "MultiPoint", "MultiLineString", "Polygon", "MultiPolygon", "Geometry"] as const;
  for (const kind of kinds) {
    const parsed = parseDtype(kind);
    assert.deepEqual(parsed, { kind: "geo", geo: kind });
    assert.equal(formatDtype(parsed), kind);
  }
  assert.equal(formatDtype(parseDtype("Array(Point)")), "Array(Point)");
  assert.equal(formatDtype(parseDtype("Tuple(Point, Float64)")), "Tuple(Point, Float64)");
  assert.equal(formatDtype(parseDtype("Map(String, Polygon)")), "Map(String, Polygon)");

  assert.throws(() => (t.Nullable as (x: unknown) => unknown)(t.Point), /E-TYPE/);
  assert.throws(() => (t.Nullable as (x: unknown) => unknown)(t.Polygon), /E-TYPE/);
  assert.throws(() => (t.Nullable as (x: unknown) => unknown)(t.Geometry), /E-TYPE/);
  assert.throws(() => lit({ type: "Point", coordinates: [0, 0] } as never, t.Geometry as never), /E-TYPE/);
});

test("#782 [fixture]: TH3Index enforces brand isolation from plain UInt64 across eq, joins, unions, and casts", () => {
  const left = tableRef("geo", "left_t", { id: t.UInt64, h3: t.H3Index, h3_opt: t.Nullable(t.H3Index), v: t.Float64 });
  const right = tableRef("geo", "right_t", { id: t.UInt64, h3: t.H3Index, label: t.String });
  const wrongRight = tableRef("geo", "wrong_t", { h3: t.UInt64, label: t.String });

  // Plain UInt64 cannot compare or join directly with TH3Index
  assert.throws(() => left.filter((r) => (r.h3 as unknown as { eq(x: unknown): unknown }).eq(r.id) as never), /E-TYPE/);
  assert.throws(() => (left as unknown as { join(r: unknown, o: unknown): { sql(): unknown } }).join(wrongRight, { on: "h3" }).sql(), /E-TYPE|E-CAPABILITY/);
  assert.throws(() => (left.select("h3") as unknown as { union(r: unknown): { sql(): unknown } }).union(wrongRight.select("h3")).sql(), /E-TYPE|E-CAPABILITY/);

  // TH3Index joins with TH3Index, compares with lit(..., t.H3Index), and casts cleanly to/from UInt64
  const ok = left
    .join(right, { on: "h3" })
    .filter((r) => r.h3.eq(lit(SF_H3_RES7, t.H3Index)))
    .select((r) => ({
      h3: r.h3,
      raw: r.h3.cast(t.UInt64),
      rebranded: r.id.cast(t.H3Index),
    }));
  const compiled = ok.sql();
  assert.match(compiled.sql, /`geo`\.`right_t`/);
  assert.equal(wireParams(compiled)["_chdf_p0"], String(SF_H3_RES7));
});

test("#782, #789 [fixture]: A-GEO-COORD-ORDER and A-GEO-VERSION-BUG advisories fire accurately by server version", () => {
  const cat268 = catalog(makeGeoSnapshot("26.8.51.4"));
  const cat2611 = catalog(makeGeoSnapshot("26.11.1.1"));

  // Raw fn.geoToH3 / fn.h3PointDistM emit A-GEO-COORD-ORDER; canonical geo.toH3 / geo.h3PointDistM do not
  const rawCoordAdvice = cat268.db["geo"]!["events"]!
    .select((r) => ({ h: fn["geoToH3"]!(r["lon"]!, r["lat"]!, 7), d: fn["h3PointDistM"]!(r["lat"]!, r["lon"]!, 37.8, -122.4) }))
    .advise();
  assert.ok(rawCoordAdvice.filter((a) => a.code === "A-GEO-COORD-ORDER").length >= 2);

  const safeGeoAdvice = cat268.db["geo"]!["events"]!
    .select((r) => ({
      h: geo.toH3(r["lon"] as never, r["lat"] as never, 7),
      d: geo.h3PointDistM(r["lon"] as never, r["lat"] as never, OAK_LON, OAK_LAT),
      cells: geo.h3PolygonToCells(r["poly"] as never, 7, "overlap"),
    }))
    .advise();
  assert.equal(safeGeoAdvice.filter((a) => a.code === "A-GEO-COORD-ORDER").length, 0);
  assert.equal(safeGeoAdvice.filter((a) => a.code === "A-GEO-VERSION-BUG").length, 0);

  // POLYGON dictionary dictGet emits A-GEO-VERSION-BUG on 26.8, but not on 26.11+
  const polyDict268 = cat268.db["geo"]!["events"]!
    .select((r) => ({ z: dictGet("geo.zones_poly", "zone_id", r["pt"] as never) }))
    .advise();
  assert.ok(polyDict268.some((a) => a.code === "A-GEO-VERSION-BUG" && /POLYGON/i.test(a.message)));

  const polyDict2611 = cat2611.db["geo"]!["events"]!
    .select((r) => ({ z: dictGet("geo.zones_poly", "zone_id", r["pt"] as never) }))
    .advise();
  assert.equal(polyDict2611.filter((a) => a.code === "A-GEO-VERSION-BUG").length, 0);

  // Raw fn.h3PolygonToCells and 26.11+-only geo functions emit A-GEO-VERSION-BUG on 26.8, not on 26.11+
  const verBug268 = cat268.db["geo"]!["events"]!
    .select((r) => ({
      cells: fn["h3PolygonToCells"]!(r["poly"]!, 7),
      ext: fn["exteriorRing"]!(r["poly"]!),
    }))
    .advise();
  assert.equal(verBug268.filter((a) => a.code === "A-GEO-VERSION-BUG").length, 2);

  const verBug2611 = cat2611.db["geo"]!["events"]!
    .select((r) => ({
      cells: fn["h3PolygonToCells"]!(r["poly"]!, 7),
      ext: fn["exteriorRing"]!(r["poly"]!),
    }))
    .advise();
  assert.equal(verBug2611.filter((a) => a.code === "A-GEO-VERSION-BUG").length, 0);
});

test("#782, L11 [fixture]: geo.* plans round-trip through canonicalize, loadPlan safe mode, and toSource/parseSource without reserving `geo`", () => {
  const tbl = tableRef("geo", "tracks", {
    geo: t.Int32, // proves `geo` remains non-reserved as a column identifier
    lon: t.Float64,
    lat: t.Float64,
    poly: t.Polygon,
  });
  const frame = tbl
    .filter((r) => r.geo.gt(0))
    .select((r) => ({
      geo: r.geo,
      pt: geo.point(r.lon, r.lat),
      h3: geo.toH3(r.lon, r.lat, 7),
      cells: geo.h3PolygonToCells(r.poly, 7, "overlap"),
      dist: geo.haversineM(r.lon, r.lat, OAK_LON, OAK_LAT),
      mvt: geo.mvtEncodeGeom(geo.point(r.lon, r.lat), 12, 655, 1583, 4096, 64, true),
    }));

  const plan = frame.toIR();
  const bytes = canonicalize(plan);
  // Safe mode accepts closed `geo` IR nodes without needing allowFunctions!
  const reloaded = loadPlan(bytes, { mode: "safe" });
  assert.equal(canonicalize(reloaded), bytes);
  assert.equal(planHash(reloaded), planHash(plan));

  const src = toSource(plan);
  assert.match(src, /geo\('toH3'/);
  assert.match(src, /geo\('mvtEncodeGeom'/);
  const parsed = parseSource(src, { mode: "safe" });
  assert.equal(canonicalize(parsed), bytes);
  assert.equal(planHash(parsed), planHash(plan));
});

test("#782 [fixture]: toLocal() evaluates portable geo.* operations in pure JS and rejects server-only H3 ops with E-UNSUPPORTED-LOCAL", () => {
  const local = toLocal(
    [
      { id: 1, lon: SF_LON, lat: SF_LAT, poly: SAMPLE_POLY, mpoly: SAMPLE_MPOLY },
      { id: 2, lon: -122.41, lat: 37.77, poly: SAMPLE_POLY, mpoly: SAMPLE_MPOLY }, // inside hole!
      { id: 3, lon: -122.48, lat: 37.72, poly: SAMPLE_POLY, mpoly: SAMPLE_MPOLY }, // inside outer ring, outside hole!
    ],
    { id: t.Int32, lon: t.Float64, lat: t.Float64, poly: t.Polygon, mpoly: t.MultiPolygon },
  );

  const out = local
    .select((r) => ({
      id: r.id,
      pt: geo.point(r.lon, r.lat),
      lon: geo.lon(geo.point(r.lon, r.lat)),
      lat: geo.lat(geo.point(r.lon, r.lat)),
      hav: geo.haversineM(r.lon, r.lat, OAK_LON, OAK_LAT),
      inPoly: geo.pointInPolygon(geo.point(r.lon, r.lat), r.poly),
      inMPoly: geo.pointInPolygon(geo.point(r.lon, r.lat), r.mpoly),
      area: geo.polygonAreaCartesian(r.poly),
      gh: geo.geohashEncode(r.lon, r.lat, 7),
      ghPt: geo.geohashDecode(geo.geohashEncode(r.lon, r.lat, 7)),
      wkt: geo.wkt(geo.point(r.lon, r.lat)),
      fromWkt: geo.readWktPoint(geo.wkt(geo.point(r.lon, r.lat))),
    }))
    .collect();

  assert.equal(out.numRows, 3);
  assert.deepEqual(out.col("pt").get(0), [SF_LON, SF_LAT]);
  assert.equal(out.col("lon").get(0), SF_LON);
  assert.equal(out.col("lat").get(0), SF_LAT);
  // SF to Oakland ~13.4 km
  const hav0 = out.col("hav").get(0);
  assert.ok(hav0 > 13_000 && hav0 < 14_000, `expected ~13.4km, got ${hav0}`);
  // Row 1 is inside hole -> false; row 2 is inside outer ring outside hole -> true
  assert.equal(out.col("inPoly").get(1), false);
  assert.equal(out.col("inPoly").get(2), true);
  assert.equal(out.col("inMPoly").get(1), false);
  assert.equal(out.col("inMPoly").get(2), true);
  // Outer ring area 0.2 * 0.15 = 0.03 minus hole 0.07 * 0.06 = 0.0042 => 0.0258
  assert.ok(Math.abs(out.col("area").get(0) - 0.0258) < 1e-9);
  assert.equal(out.col("gh").get(0), "9q8yyk8");
  const decPt = out.col("ghPt").get(0);
  assert.ok(Math.abs(decPt[0] - SF_LON) < 0.002 && Math.abs(decPt[1] - SF_LAT) < 0.002);
  assert.equal(out.col("wkt").get(0), `POINT(${SF_LON} ${SF_LAT})`);
  assert.deepEqual(out.col("fromWkt").get(0), [SF_LON, SF_LAT]);

  // H3 ops are server-only and throw E-UNSUPPORTED-LOCAL locally
  assert.throws(() => local.select((r) => ({ h: geo.toH3(r.lon, r.lat, 7) })).collect(), (err: unknown) => {
    return err instanceof ChdfError && err.code === "E-UNSUPPORTED-LOCAL";
  });
});

// ============================================================================
// 3. #788: Lossless Column.getBytes()/toBytes(), RowBinary/Arrow round-trips,
//    Table.slice() empty UTF-8 fix, GeoArrow metadata, and binary externalTable()
// ============================================================================

test("#788, L5 [fixture]: lossless Uint8Array preservation across rowsToTable, toLocal, Column.getBytes/toBytes, Table.slice, RowBinary, and ArrowStream", () => {
  const tbl = fromRows(
    [
      { id: 1, raw: RAW_NON_UTF8, opt: RAW_WKB_SF_POINT, pt: [SF_LON, SF_LAT] as GeoPoint },
      { id: 2, raw: new Uint8Array([0x00, 0x80, 0xff]), opt: null, pt: [OAK_LON, OAK_LAT] as GeoPoint },
    ],
    { columns: { id: t.Int32, raw: t.String, opt: t.Nullable(t.String), pt: t.Point } },
  );

  // Zero-copy lossless bytes without U+FFFD corruption
  assert.deepEqual(tbl.col("raw").getBytes(0), RAW_NON_UTF8);
  assert.deepEqual(tbl.col("raw").getBytes(1), new Uint8Array([0x00, 0x80, 0xff]));
  assert.deepEqual(tbl.col("opt").getBytes(0), RAW_WKB_SF_POINT);
  assert.equal(tbl.col("opt").getBytes(1), null);
  assert.equal(tbl.col("raw").toBytes().length, 2);
  assert.throws(() => tbl.col("id").getBytes(0), /E-TYPE/);
  assert.throws(() => tbl.col("pt").getBytes(0), /E-TYPE/);

  // Table.slice() empty UTF-8 slice rebase bug fix + non-empty slice parity
  const emptySlice = tbl.slice(0, 0);
  assert.equal(emptySlice.numRows, 0);
  assert.deepEqual(emptySlice.col("raw").toBytes(), []);
  const midEmpty = tbl.slice(1, 1);
  assert.equal(midEmpty.numRows, 0);
  const secondOnly = tbl.slice(1, 2);
  assert.deepEqual(secondOnly.col("raw").getBytes(0), new Uint8Array([0x00, 0x80, 0xff]));

  // LocalFrame preserves Uint8Array verbatim through filter/select
  const localOut = toLocal(tbl).filter((r) => r.id.eq(1)).collect();
  assert.deepEqual(localOut.col("raw").getBytes(0), RAW_NON_UTF8);
  assert.deepEqual(localOut.col("opt").getBytes(0), RAW_WKB_SF_POINT);

  // RowBinary encode -> decode round-trip preserves exact bytes and Point
  const rbBytes = encodeRowBinary(tbl, { withNamesAndTypes: true });
  const expectedCols: readonly ResultColumn[] = tbl.columns;
  const rbDecoded = decodeRowBinary(rbBytes, META, expectedCols);
  assert.deepEqual(rbDecoded.col("raw").getBytes(0), RAW_NON_UTF8);
  assert.deepEqual(rbDecoded.col("opt").getBytes(0), RAW_WKB_SF_POINT);
  assert.equal(rbDecoded.col("opt").getBytes(1), null);
  assert.deepEqual(rbDecoded.col("pt").get(0), [SF_LON, SF_LAT]);

  // Arrow tableToArrow -> decodeArrowStream + fromArrow round-trip preserves binary (Type.Binary) & GeoArrow Point
  const arrowBytes = tbl.toArrow();
  const arrowDecoded = decodeArrowStream(arrowBytes, META, expectedCols);
  assert.deepEqual(arrowDecoded.col("raw").getBytes(0), RAW_NON_UTF8);
  assert.deepEqual(arrowDecoded.col("opt").getBytes(0), RAW_WKB_SF_POINT);
  assert.equal(arrowDecoded.col("opt").getBytes(1), null);
  assert.deepEqual(arrowDecoded.col("pt").get(0), [SF_LON, SF_LAT]);
  assert.equal(arrowDecoded.meta.schemaDrift, undefined);

  const arrowBack = fromArrow(arrowBytes);
  assert.deepEqual(arrowBack.col("raw").getBytes(0), RAW_NON_UTF8);
  // GeoArrow ARROW:extension:name metadata preserved Point dtype even without expected columns!
  assert.equal(arrowBack.col("pt").info.typeText, "Point");
  assert.deepEqual(arrowBack.col("pt").get(0), [SF_LON, SF_LAT]);
});

test("#788, L4, L5 [fixture]: RowBinary and ArrowStream round-trip all 8 geo types including Geometry Variant NULL", () => {
  const geomPt: GeoGeometryValue = { type: "Point", coordinates: [SF_LON, SF_LAT] };
  const geomPoly: GeoGeometryValue = { type: "Polygon", coordinates: SAMPLE_POLY };
  const tbl = fromRows(
    [
      {
        pt: [SF_LON, SF_LAT] as GeoPoint,
        ring: SAMPLE_RING,
        line: [[-122.4, 37.7], [-122.3, 37.8]] as readonly GeoPoint[],
        mpts: [[SF_LON, SF_LAT], [OAK_LON, OAK_LAT]] as readonly GeoPoint[],
        mlines: [[[-122.4, 37.7], [-122.3, 37.8]]] as readonly (readonly GeoPoint[])[],
        poly: SAMPLE_POLY,
        mpoly: SAMPLE_MPOLY,
        geom: geomPt,
      },
      {
        pt: [OAK_LON, OAK_LAT] as GeoPoint,
        ring: SAMPLE_RING,
        line: [[0, 0], [1, 1]] as readonly GeoPoint[],
        mpts: [[0, 0]] as readonly GeoPoint[],
        mlines: [] as readonly (readonly GeoPoint[])[],
        poly: [SAMPLE_RING],
        mpoly: [] as readonly (readonly (readonly GeoPoint[])[])[],
        geom: null,
      },
      {
        pt: [0, 0] as GeoPoint,
        ring: SAMPLE_RING,
        line: [[1, 2]] as readonly GeoPoint[],
        mpts: [] as readonly GeoPoint[],
        mlines: [[[0, 0], [2, 2]]] as readonly (readonly GeoPoint[])[],
        poly: SAMPLE_POLY,
        mpoly: SAMPLE_MPOLY,
        geom: geomPoly,
      },
    ],
    {
      columns: {
        pt: t.Point,
        ring: t.Ring,
        line: t.LineString,
        mpts: t.MultiPoint,
        mlines: t.MultiLineString,
        poly: t.Polygon,
        mpoly: t.MultiPolygon,
        geom: t.Geometry,
      },
    },
  );

  const expected = tbl.columns;
  const rb = decodeRowBinary(encodeRowBinary(tbl, { withNamesAndTypes: true }), META, expected);
  const ar = decodeArrowStream(tbl.toArrow(), META, expected);
  assert.equal(ar.meta.schemaDrift, undefined);

  for (const name of ["pt", "ring", "line", "mpts", "mlines", "poly", "mpoly", "geom"] as const) {
    for (let i = 0; i < tbl.numRows; i++) {
      assert.deepEqual(rb.col(name).get(i), tbl.col(name).get(i), `RowBinary ${name}[${i}]`);
      assert.deepEqual(ar.col(name).get(i), tbl.col(name).get(i), `ArrowStream ${name}[${i}]`);
    }
  }
});

test("#788 [fixture]: joinLocal() automatically switches externalTables format to RowBinary for non-UTF-8 bytes and geo columns", () => {
  const base = tableRef("geo", "base", { id: t.Int32 });
  const utf8Tbl = fromRows([{ id: 1, s: "hello" }], { columns: { id: t.Int32, s: t.String } });
  const utf8Part = base.joinLocal(utf8Tbl, "id").sql().externalTables![0]!;
  assert.equal(utf8Part.format, "JSONEachRow");

  const binTbl = fromRows([{ id: 1, wkb: RAW_NON_UTF8 }], { columns: { id: t.Int32, wkb: t.String } });
  const binPart = base.joinLocal(binTbl, "id").sql().externalTables![0]!;
  assert.equal(binPart.format, "RowBinary");
  assert.ok(binPart.body instanceof Uint8Array);

  const geoTbl = fromRows([{ id: 1, pt: [SF_LON, SF_LAT] as GeoPoint }], { columns: { id: t.Int32, pt: t.Point } });
  const geoPart = base.joinLocal(geoTbl, "id").sql().externalTables![0]!;
  assert.equal(geoPart.format, "RowBinary");
  assert.ok(geoPart.body instanceof Uint8Array);
});

// ============================================================================
// 4. Live ClickHouse verification (embedded chDB & live ch268 / chnew via Engine)
// ============================================================================

const db = new Engine();
const GEO_DB = "geo_core_live";

function transportWithCodec(
  codec: "row_binary" | "arrow_uncompressed",
  extraSettings: readonly (readonly [string, string])[] = [],
  recordedCodecs?: string[],
): Transport {
  const base = db.transport();
  return Object.freeze({
    kind: base.kind,
    probe: async (sig?: AbortSignal) => {
      const res = await base.probe(sig);
      return {
        ...res,
        capabilities: {
          ...res.capabilities,
          arrowStream: codec === "arrow_uncompressed",
        },
      };
    },
    execute: (req: TransportRequest) => {
      if (!("sql" in req.query)) return base.execute(req);
      // Internal metadata introspection queries pass small: true and expect RowBinaryWithNamesAndTypes.
      if (req.small) return base.execute(req);
      recordedCodecs?.push(codec);
      const settings = extraSettings.length > 0 ? [...req.query.settings, ...extraSettings] : req.query.settings;
      return base.execute({
        ...req,
        query: { ...req.query, codec, settings },
      });
    },
  });
}

function ensureGeoFixture(): void {
  db.create(GEO_DB);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${GEO_DB}.shapes (
      id UInt32,
      lon Float64,
      lat Float64,
      pt Point,
      ring Ring,
      line LineString,
      mpts MultiPoint,
      mlines MultiLineString,
      poly Polygon,
      mpoly MultiPolygon,
      geom Geometry,
      h3 UInt64,
      raw_bin String,
      raw_opt Nullable(String),
      raw_lc LowCardinality(String),
      raw_fixed FixedString(4)
    ) ENGINE = Memory
  `);
  const existing = Number(db.query(`SELECT count() AS n FROM ${GEO_DB}.shapes`)[0]?.["n"] ?? "0");
  if (existing > 0) return;
  db.exec(`
    INSERT INTO ${GEO_DB}.shapes VALUES
    (
      1,
      ${SF_LON},
      ${SF_LAT},
      (${SF_LON}, ${SF_LAT}),
      [(-122.5, 37.7), (-122.3, 37.7), (-122.3, 37.85), (-122.5, 37.85), (-122.5, 37.7)],
      [(-122.4194, 37.7749), (-122.2712, 37.8044)],
      [(-122.4194, 37.7749), (-122.2712, 37.8044)],
      [[(-122.4, 37.7), (-122.3, 37.8)]],
      [[(-122.5, 37.7), (-122.3, 37.7), (-122.3, 37.85), (-122.5, 37.85), (-122.5, 37.7)]],
      [[[(-122.5, 37.7), (-122.3, 37.7), (-122.3, 37.85), (-122.5, 37.85), (-122.5, 37.7)]]],
      CAST((${SF_LON}, ${SF_LAT})::Point AS Geometry),
      ${SF_H3_RES7},
      unhex('0101000000FFFE8000C0AF'),
      unhex('0101000000FFFE8000'),
      unhex('01FFFE80'),
      unhex('01FF0080')
    ),
    (
      2,
      ${OAK_LON},
      ${OAK_LAT},
      (${OAK_LON}, ${OAK_LAT}),
      [(-122.5, 37.7), (-122.3, 37.7), (-122.3, 37.85), (-122.5, 37.85), (-122.5, 37.7)],
      [(0.0, 0.0), (1.0, 1.0)],
      [(0.0, 0.0)],
      [],
      [[(-122.5, 37.7), (-122.3, 37.7), (-122.3, 37.85), (-122.5, 37.85), (-122.5, 37.7)]],
      [],
      NULL,
      ${SF_H3_RES7},
      unhex('0080FF'),
      NULL,
      unhex('01FFFE80'),
      unhex('DEADBEEF')
    )
  `);
}

function shapesFrame() {
  return tableRef(GEO_DB, "shapes", {
    id: t.UInt32,
    lon: t.Float64,
    lat: t.Float64,
    pt: t.Point,
    ring: t.Ring,
    line: t.LineString,
    mpts: t.MultiPoint,
    mlines: t.MultiLineString,
    poly: t.Polygon,
    mpoly: t.MultiPolygon,
    geom: t.Geometry,
    h3: t.H3Index,
    raw_bin: t.String,
    raw_opt: t.Nullable(t.String),
    raw_lc: t.LowCardinality(t.String),
    raw_fixed: t.FixedString(4),
  });
}

test("#788, L4, L5 [fixture]: live ClickHouse RowBinary and ArrowStream decode all 8 geo types and raw non-UTF-8 bytes identically", async () => {
  ensureGeoFixture();
  const base = shapesFrame().sortBy("id");
  const seenCodecs: string[] = [];
  const rbConn = await connect({
    url: "http://local.test",
    transport: transportWithCodec("row_binary", [], seenCodecs),
    database: GEO_DB,
  });
  const arConn = await connect({
    url: "http://local.test",
    transport: transportWithCodec("arrow_uncompressed", [], seenCodecs),
    database: GEO_DB,
  });
  try {
    const rb = await rbConn.attach(base).collect();
    const ar = await arConn.attach(base).collect();
    assert.deepEqual(seenCodecs, ["row_binary", "arrow_uncompressed"]);
    assert.equal(rb.numRows, 2);
    assert.equal(ar.numRows, 2);
    assert.equal(rb.meta.schemaDrift, undefined);
    assert.equal(ar.meta.schemaDrift, undefined);

    for (const colName of ["pt", "ring", "line", "mpts", "mlines", "poly", "mpoly", "geom", "h3"] as const) {
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(ar.col(colName).get(i), rb.col(colName).get(i), `RowBinary vs ArrowStream ${colName}[${i}]`);
      }
    }
    assert.deepEqual(rb.col("pt").get(0), [SF_LON, SF_LAT]);
    assert.deepEqual(rb.col("geom").get(0), { type: "Point", coordinates: [SF_LON, SF_LAT] });
    assert.equal(rb.col("geom").get(1), null);
    assert.equal(rb.col("h3").get(0), SF_H3_RES7);

    // Exact non-UTF-8 binary bytes across String, Nullable(String), LowCardinality(String), FixedString(4)
    for (const tbl of [rb, ar]) {
      assert.deepEqual(tbl.col("raw_bin").getBytes(0), RAW_NON_UTF8);
      assert.deepEqual(tbl.col("raw_bin").getBytes(1), new Uint8Array([0x00, 0x80, 0xff]));
      assert.deepEqual(tbl.col("raw_opt").getBytes(0), new Uint8Array([0x01, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe, 0x80, 0x00]));
      assert.equal(tbl.col("raw_opt").getBytes(1), null);
      assert.deepEqual(tbl.col("raw_lc").getBytes(0), new Uint8Array([0x01, 0xff, 0xfe, 0x80]));
      assert.deepEqual(tbl.col("raw_fixed").getBytes(0), new Uint8Array([0x01, 0xff, 0x00, 0x80]));
      assert.deepEqual(tbl.col("raw_fixed").getBytes(1), new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    }
  } finally {
    await rbConn.disconnect();
    await arConn.disconnect();
  }
});

test("#782, L9 [fixture]: geo.toH3, geo.h3ToGeo, geo.h3ToBoundary, and H3/geohash/WKB/MVT lowerings execute identically across flipped ClickHouse geo settings", async () => {
  ensureGeoFixture();
  const q = shapesFrame()
    .filter((r) => r.id.eq(1))
    .select((r) => ({
      pt: geo.point(r.lon, r.lat),
      lon: geo.lon(r.pt),
      lat: geo.lat(r.pt),
      h3: geo.toH3(r.lon, r.lat, 7),
      valid: geo.h3IsValid(r.h3),
      res: geo.h3Res(r.h3),
      parent: geo.h3Parent(r.h3, 5),
      children: geo.h3Children(r.h3, 8),
      kring: geo.h3KRing(r.h3, 1),
      h3dist: geo.h3Distance(r.h3, r.h3),
      area: geo.h3AreaM2(r.h3),
      centroid: geo.h3ToGeo(r.h3),
      boundary: geo.h3ToBoundary(r.h3),
      pent: geo.h3IsPentagon(r.h3),
      line: geo.h3Line(r.h3, r.h3),
      pdist: geo.h3PointDistM(r.lon, r.lat, OAK_LON, OAK_LAT),
      h3str: geo.h3ToString(r.h3),
      h3back: geo.stringToH3(geo.h3ToString(r.h3)),
      polyCells: geo.h3PolygonToCells(r.poly, 6, "center"),
      gh: geo.geohashEncode(r.lon, r.lat, 7),
      ghDec: geo.geohashDecode(geo.geohashEncode(r.lon, r.lat, 7)),
      ghBox: geo.geohashesInBox(-122.45, 37.75, -122.40, 37.80, 5),
      distM: geo.distanceM(r.lon, r.lat, OAK_LON, OAK_LAT),
      gcM: geo.greatCircleM(r.lon, r.lat, OAK_LON, OAK_LAT),
      gcA: geo.greatCircleAngle(r.lon, r.lat, OAK_LON, OAK_LAT),
      havM: geo.haversineM(r.lon, r.lat, OAK_LON, OAK_LAT),
      inPoly: geo.pointInPolygon(r.pt, r.poly),
      polyArea: geo.polygonAreaCartesian(r.poly),
      polyInter: geo.polygonsIntersectionCartesian(r.poly, r.poly),
      polyUnion: geo.polygonsUnionCartesian(r.poly, r.poly),
      wktText: geo.wkt(r.pt),
      wkbBytes: geo.wkb(r.pt),
      wktBack: geo.readWktPoint(geo.wkt(r.pt)),
      wkbBack: geo.readWkbPoint(geo.wkb(r.pt)),
      bbox: geo.mvtBbox(12, 655, 1583),
      mvtGeom: geo.mvtEncodeGeom(r.pt, 12, 655, 1583, 4096, 64, true),
    }));

  // Verify L9 invariance across BOTH values of geotoh3_argument_order and h3togeo_lon_lat_result_order!
  for (const [argOrder, resultOrder] of [
    ["lat_lon", "0"],
    ["lon_lat", "1"],
  ] as const) {
    const conn = await connect({
      url: "http://local.test",
      transport: transportWithCodec("row_binary", [
        ["geotoh3_argument_order", argOrder],
        ["h3togeo_lon_lat_result_order", resultOrder],
      ]),
      database: GEO_DB,
    });
    try {
      const tbl = await conn.attach(q).collect();
      assert.equal(tbl.numRows, 1);
      assert.equal(tbl.col("h3").get(0), SF_H3_RES7, `toH3 invariant under ${argOrder}/${resultOrder}`);
      assert.equal(tbl.col("valid").get(0), true);
      assert.equal(tbl.col("res").get(0), 7);
      assert.equal(tbl.col("children").get(0).length, 7);
      assert.equal(tbl.col("kring").get(0).length, 7);
      assert.equal(tbl.col("h3dist").get(0), 0n);
      assert.ok(tbl.col("area").get(0) > 4_000_000 && tbl.col("area").get(0) < 6_000_000);

      // Centroid & boundary ALWAYS canonical (lon, lat) regardless of h3togeo_lon_lat_result_order!
      const centroid = tbl.col("centroid").get(0);
      assert.ok(centroid[0] < -122 && centroid[0] > -123, `centroid lon=${centroid[0]} under ${argOrder}/${resultOrder}`);
      assert.ok(centroid[1] > 37 && centroid[1] < 38, `centroid lat=${centroid[1]} under ${argOrder}/${resultOrder}`);
      const boundary = tbl.col("boundary").get(0);
      assert.ok(boundary.length >= 6);
      for (const [blon, blat] of boundary) {
        assert.ok(blon < -122 && blon > -123, `boundary lon=${blon}`);
        assert.ok(blat > 37 && blat < 38, `boundary lat=${blat}`);
      }

      assert.equal(tbl.col("pent").get(0), false);
      assert.deepEqual(tbl.col("line").get(0), [SF_H3_RES7]);
      assert.ok(tbl.col("pdist").get(0) > 13_000 && tbl.col("pdist").get(0) < 14_000);
      assert.equal(tbl.col("h3back").get(0), SF_H3_RES7);
      assert.ok(tbl.col("polyCells").get(0).length > 0);
      assert.equal(tbl.col("gh").get(0), "9q8yyk8");
      const ghDec = tbl.col("ghDec").get(0);
      assert.ok(Math.abs(ghDec[0] - SF_LON) < 0.002 && Math.abs(ghDec[1] - SF_LAT) < 0.002);
      assert.ok(tbl.col("ghBox").get(0).length > 0);
      assert.ok(tbl.col("distM").get(0) > 13_000 && tbl.col("distM").get(0) < 14_000);
      assert.ok(tbl.col("gcM").get(0) > 13_000 && tbl.col("gcM").get(0) < 14_000);
      assert.ok(tbl.col("gcA").get(0) > 0.1 && tbl.col("gcA").get(0) < 0.2);
      assert.ok(tbl.col("havM").get(0) > 13_000 && tbl.col("havM").get(0) < 14_000);
      assert.equal(tbl.col("inPoly").get(0), true);
      assert.ok(Math.abs(tbl.col("polyArea").get(0) + 0.03) < 1e-6);
      assert.ok(tbl.col("polyInter").get(0).length > 0);
      assert.ok(tbl.col("polyUnion").get(0).length > 0);
      assert.match(tbl.col("wktText").get(0), /^POINT\(/);
      const wktBack = tbl.col("wktBack").get(0);
      assert.ok(Math.abs(wktBack[0] - SF_LON) < 1e-3 && Math.abs(wktBack[1] - SF_LAT) < 1e-3, `wktBack=${wktBack}`);
      assert.deepEqual(tbl.col("wkbBack").get(0), [SF_LON, SF_LAT]);

      // Exact ISO WKB bytes read via Column.getBytes()!
      const wkb = tbl.col("wkbBytes").getBytes(0);
      assert.ok(wkb instanceof Uint8Array && wkb.byteLength === 21);
      const dv = new DataView(wkb.buffer, wkb.byteOffset, wkb.byteLength);
      assert.equal(dv.getUint8(0), 1);
      assert.equal(dv.getUint32(1, true), 1);
      assert.ok(Math.abs(dv.getFloat64(5, true) - SF_LON) < 1e-9);
      assert.ok(Math.abs(dv.getFloat64(13, true) - SF_LAT) < 1e-9);

      // MVTBoundingBox -> Polygon and MVTEncodeGeom -> Geometry Variant
      const bbox = tbl.col("bbox").get(0);
      assert.equal(bbox.length, 1);
      assert.equal(bbox[0]!.length, 5);
      const mvtGeom = tbl.col("mvtGeom").get(0);
      assert.ok(mvtGeom !== null && mvtGeom.type === "Point");
    } finally {
      await conn.disconnect();
    }
  }
});

test("#788 [fixture]: live ClickHouse joinLocal() sends non-UTF-8 WKB bytes and Point columns losslessly via RowBinary external tables", async (tCtx) => {
  // Multipart HTTP external tables require an HTTP server (CHDF_ENGINE_URL); embedded chDB does not support HTTP multipart upload.
  if (!db.target.url) {
    tCtx.skip("HTTP multipart external table test runs when CHDF_ENGINE_URL is set");
    return;
  }
  ensureGeoFixture();
  const localTbl = fromRows(
    [{ id: 1, local_wkb: RAW_WKB_SF_POINT, local_pt: [SF_LON, SF_LAT] as GeoPoint }],
    { columns: { id: t.UInt32, local_wkb: t.String, local_pt: t.Point } },
  );
  const conn = await connect({ url: "http://local.test", transport: transportWithCodec("row_binary"), database: GEO_DB });
  try {
    const joined = await conn
      .attach(shapesFrame().joinLocal(localTbl, "id", { how: "inner" }).select("id", "local_wkb", "local_pt"))
      .collect();
    assert.equal(joined.numRows, 1);
    assert.deepEqual(joined.col("local_wkb").getBytes(0), RAW_WKB_SF_POINT);
    assert.deepEqual(joined.col("local_pt").get(0), [SF_LON, SF_LAT]);
  } finally {
    await conn.disconnect();
  }
});
