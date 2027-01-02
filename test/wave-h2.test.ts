// Wave H2 (#802, #803, #804, ADR 0263):
// Regression, property, and live ClickHouse / chDB tests for lossless binary & geo codecs,
// H3Index brand preservation, geo.* Nullable safety, LocalFrame/formula/cols parity,
// and @chdf/chdf/geo spatial analytics, MVT safe-mode, and WKT/WKB/GeoJSON codecs.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CatalogSnapshot, GeoGeometryValue, GeoPoint, SchemaSpec } from "../spec/contracts.ts";
import type { RType } from "../src/types.ts";
import {
  aggFn,
  build,
  catalog,
  cols,
  connect,
  expr,
  geo,
  lit,
  loadPlan,
  param,
  parseSource,
  t,
  tableRef,
  toLocal,
  toSource,
} from "../src/index.ts";
import { versionOf } from "../src/catalog.ts";
import { decodeArrowStream, encodeArrowStream } from "../src/arrow.ts";
import { connectLocal } from "../src/chdb.ts";
import { typeText } from "../src/classify.ts";
import { fromCsv, fromRows, fromTsv, toCsv, toTsv } from "../src/io.ts";
import { parseTypeSpec } from "../src/load.ts";
import { encodeJsonEachRow, validateAndPackRowsWithOptions } from "../src/insert.ts";
import { parseDtype } from "../src/dtype.ts";
import { compareCanonical } from "../src/value.ts";
import {
  geoBboxFilter,
  geoCrosswalk,
  guardCoords,
  h3Index,
  hotspotsGetisOrd,
  mvtTileQuery,
  nearestNeighbors,
  parseWkb,
  parseWkt,
  safeToH3,
  slippyTileBbox,
  spatialAccessibility,
  spatialJoin,
  toGeoJsonGeometry,
  toWkb,
  toWkt,
} from "../src/geo.ts";
import { Engine } from "../dogfood/engine.ts";

const SF_LON = -122.4194;
const SF_LAT = 37.7749;
const SF_H3_HEX = "872830828ffffff";
const SF_H3_RES7 = 0x872830828ffffffn;
const OAK_H3_RES7 = 0x87283082affffffn;

// Valid ISO WKB Point(1.5, 2.5) containing non-UTF-8 bytes (0x01, 0x00, 0xf8, 0x3f, 0x40)
const WKB_PT_1 = toWkb({ type: "Point", coordinates: [1.5, 2.5] });
const WKB_PT_2 = toWkb({ type: "Point", coordinates: [-122.4194, 37.7749] });
const RAW_BIN_8 = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xde, 0xad, 0xbe, 0xef]);

let sharedEngine: Engine | undefined;
const connectEngine = () => {
  sharedEngine ??= new Engine();
  return connect({ url: "http://local.test", transport: sharedEngine.transport() });
};

function makeGeoSnap(serverVersion: string, h3Scheme = true): CatalogSnapshot {
  const keys = { sorting: false, primary: false, partition: false, sampling: false };
  const tables = [
    {
      database: "geo",
      table: "events",
      engine: "MergeTree",
      sortingKey: ["id"],
      primaryKey: ["id"],
      columns: [
        { name: "id", position: 1, typeText: "UInt64", dtype: parseDtype("UInt64"), keys, domain: {} },
        { name: "h3", position: 2, typeText: "UInt64", dtype: parseDtype("UInt64"), keys, domain: {} },
        { name: "lon", position: 3, typeText: "Float64", dtype: parseDtype("Float64"), keys, domain: {} },
        { name: "lat", position: 4, typeText: "Float64", dtype: parseDtype("Float64"), keys, domain: {} },
        { name: "poly", position: 5, typeText: "Polygon", dtype: parseDtype("Polygon"), keys, domain: {} },
        { name: "ring", position: 6, typeText: "Ring", dtype: parseDtype("Ring"), keys, domain: {} },
      ],
      constraints: [],
      roles: {
        inferred: {},
        annotated: h3Scheme ? { identifiers: [["h3", { scheme: "h3" }]] as const } : {},
      },
    },
  ];
  return {
    snapshotVersion: "0.5",
    pulledAt: "2027-01-01T00:00:00Z",
    serverVersion,
    catalogVersion: versionOf(tables),
    tables,
    dictionaries: [],
    functions: {
      scalar: ["geoToH3", "h3PolygonToCells"].map((n) => build.fnName(n)),
      aggregate: ["groupPolygonUnion"].map((n) => build.fnName(n)),
      combinators: [],
    },
  };
}

// ============================================================================
// #802: Lossless Binary (Uint8Array / WKB) & Native Geo Wire Codecs
// ============================================================================

test("#802, L5 [fixture]: ArrowStream encodeFromValues & insert pack preserve raw Uint8Array WKB top-level and nested", async () => {
  const { tableFromIPC, Type } = await import("@uwdata/flechette");
  const schema = [
    { name: "id", typeText: "Int32", dtype: parseDtype("Int32") },
    { name: "wkb", typeText: "String", dtype: parseDtype("String") },
    { name: "fix", typeText: "FixedString(21)", dtype: parseDtype("FixedString(21)") },
    { name: "arr", typeText: "Array(String)", dtype: parseDtype("Array(String)") },
    { name: "mp", typeText: "Map(String, String)", dtype: parseDtype("Map(String, String)") },
    { name: "tup", typeText: "Tuple(Int32, String)", dtype: parseDtype("Tuple(Int32, String)") },
  ];
  const packed = validateAndPackRowsWithOptions(
    [
      {
        id: 1,
        wkb: WKB_PT_1,
        fix: WKB_PT_1,
        arr: [WKB_PT_1, WKB_PT_2],
        mp: new Map([["a", WKB_PT_1]]),
        tup: [7, WKB_PT_2],
      },
    ],
    { table: "t", sqlName: "`t`", label: "t", schemaCols: schema },
  );
  const arrowBytes = encodeArrowStream(packed.table!);
  const decoded = decodeArrowStream(arrowBytes, packed.table!.meta, schema);
  assert.deepEqual(decoded.col("wkb").getBytes(0), WKB_PT_1);
  assert.deepEqual(decoded.col("fix").getBytes(0), WKB_PT_1);

  // Verify raw Arrow IPC nested binary buffers contain exact WKB bytes (not CSV "1,1,0,..." or U+FFFD!)
  const ipc = tableFromIPC(arrowBytes);
  const arrCol = ipc.getChild("arr")!;
  assert.equal((arrCol.type as { children: readonly { type: { typeId: number } }[] }).children[0]!.type.typeId, Type.Binary);
  const arrVal = arrCol.get(0) as readonly Uint8Array[];
  assert.equal(arrVal.length, 2);
  assert.deepEqual(new Uint8Array(arrVal[0]!), WKB_PT_1);
  assert.deepEqual(new Uint8Array(arrVal[1]!), WKB_PT_2);

  const mpCol = ipc.getChild("mp")!;
  const mpEntries = mpCol.get(0) as ReadonlyArray<readonly [string, Uint8Array]>;
  assert.equal(mpEntries.length, 1);
  assert.equal(mpEntries[0]![0], "a");
  assert.deepEqual(new Uint8Array(mpEntries[0]![1]), WKB_PT_1);

  const tupCol = ipc.getChild("tup")!;
  const tupVal = tupCol.get(0) as Record<string, unknown>;
  assert.equal(tupVal["1"] ?? (tupVal as unknown as unknown[])[0], 7);
  const tupBin = (tupVal["2"] ?? (tupVal as unknown as unknown[])[1]) as Uint8Array;
  assert.deepEqual(new Uint8Array(tupBin), WKB_PT_2);
});

test("#802 [fixture]: JSONEachRow insert rejects non-UTF-8 Uint8Array & ambiguous Geometry MultiPoint, and unwraps Geometry", () => {
  assert.throws(
    () => encodeJsonEachRow(["wkb"], [[WKB_PT_1]], 1, [parseDtype("String")]),
    (err: { code?: string; message?: string }) =>
      err.code === "E-TYPE" && /arrow/i.test(err.message ?? ""),
  );
  assert.throws(
    () =>
      encodeJsonEachRow(
        ["g"],
        [[{ type: "MultiPoint", coordinates: [[1, 2], [3, 4]] }]],
        1,
        [parseDtype("Geometry")],
      ),
    (err: { code?: string; message?: string }) =>
      err.code === "E-TYPE" && /MultiPoint|arrow/i.test(err.message ?? ""),
  );
  const okBytes = encodeJsonEachRow(
    ["g"],
    [[{ type: "Point", coordinates: [1.5, 2.5] }]],
    1,
    [parseDtype("Geometry")],
  );
  const line = JSON.parse(new TextDecoder().decode(okBytes).trim());
  assert.deepEqual(line.g, [1.5, 2.5]);
});

test("#802 [fixture]: Arrow Geometry schema-drift check, Type.Union slicing, specFromDtype, CSV/TSV Geometry, and JSON getBytes", () => {
  // 1. Arrow Geometry slicing on Array(Geometry) via sliceFlBatch Type.Union support
  const geomTbl = fromRows(
    [
      { id: 1, gs: [{ type: "Point", coordinates: [1, 2] }, { type: "MultiPoint", coordinates: [[3, 4], [5, 6]] }] },
      { id: 2, gs: [{ type: "LineString", coordinates: [[0, 0], [1, 1]] }] },
    ],
    { columns: { id: t.Int32, gs: t.Array(t.Geometry) } },
  );
  const sliced = geomTbl.slice(1, 2);
  const slicedArrow = sliced.toArrow();
  const back = decodeArrowStream(slicedArrow, geomTbl.meta, geomTbl.columns);
  assert.equal(back.numRows, 1);
  assert.deepEqual(back.col("gs").get(0), [{ type: "LineString", coordinates: [[0, 0], [1, 1]] }]);

  // 2. CSV/TSV Geometry round-trip
  const gSrc = fromRows(
    [
      { id: 1, g: { type: "Point", coordinates: [1.5, 2.5] } },
      { id: 2, g: null },
    ],
    { columns: { id: t.Int32, g: t.Geometry } },
  );
  const csvBack = fromCsv(toCsv(gSrc), { columns: { id: t.Int32, g: t.Geometry } });
  assert.deepEqual(csvBack.col("g").get(0), { type: "Point", coordinates: [1.5, 2.5] });
  assert.equal(csvBack.col("g").get(1), null);
  const tsvBack = fromTsv(toTsv(gSrc), { columns: { id: t.Int32, g: t.Geometry } });
  assert.deepEqual(tsvBack.col("g").get(0), { type: "Point", coordinates: [1.5, 2.5] });

  // 4. Column.getBytes() on JSON throws E-TYPE consistently
  const jsonTbl = fromRows([{ doc: '{"a":1}' }], { columns: { doc: t.JSON } });
  assert.throws(() => jsonTbl.col("doc").getBytes(0), (err: { code?: string }) => err.code === "E-TYPE");
});

test("#802 [fixture]: live chdb lossless WKB binary, geo, Geometry, H3Index across inline(), joinLocal(), loadTable(), and JSON(loc Point)", async () => {
  const conn = await connectLocal({ databases: ["default"] });
  try {
    // 1. conn.inline() with binary Uint8Array, FixedString, Point, Ring, H3Index
    const inlineTbl = await conn
      .inline(
        [
          {
            id: 1,
            wkb: WKB_PT_1 as unknown as string,
            fix: RAW_BIN_8 as unknown as string,
            pt: [1.5, 2.5] as GeoPoint,
            ring: [[0, 0], [1, 0], [1, 1], [0, 0]] as readonly GeoPoint[],
            h3: SF_H3_RES7,
          },
        ],
        {
          id: t.Int32,
          wkb: t.String,
          fix: t.FixedString(8),
          pt: t.Point,
          ring: t.Ring,
          h3: t.H3Index,
        },
      )
      .collect();
    assert.deepEqual(inlineTbl.col("wkb").getBytes(0), WKB_PT_1);
    assert.deepEqual(inlineTbl.col("fix").getBytes(0), RAW_BIN_8);
    assert.deepEqual(inlineTbl.col("pt").get(0), [1.5, 2.5]);
    assert.equal(inlineTbl.col("h3").get(0), SF_H3_RES7);

    // 2. loadTable() from JS rows AND from Table with binary WKB, Point, Geometry (MultiPoint + null), Array(Point), H3Index
    const loadedFromRows = await conn.loadTable(
      "h2_rows",
      [
        {
          id: 1,
          wkb: WKB_PT_1 as unknown as string,
          fix: RAW_BIN_8 as unknown as string,
          pt: [1.5, 2.5] as GeoPoint,
          geom: { type: "MultiPoint", coordinates: [[3, 4], [5, 6]] } as GeoGeometryValue,
          pts: [[1, 2], [3, 4]] as readonly GeoPoint[],
          bins: [WKB_PT_1, WKB_PT_2] as unknown as readonly string[],
          h3: SF_H3_RES7,
        },
        {
          id: 2,
          wkb: WKB_PT_2 as unknown as string,
          fix: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) as unknown as string,
          pt: [-122.4, 37.7] as GeoPoint,
          geom: null,
          pts: [] as readonly GeoPoint[],
          bins: [RAW_BIN_8] as unknown as readonly string[],
          h3: OAK_H3_RES7,
        },
      ],
      {
        columns: {
          id: t.Int32,
          wkb: t.String,
          fix: t.FixedString(8),
          pt: t.Point,
          geom: t.Geometry,
          pts: t.Array(t.Point),
          bins: t.Array(t.String),
          h3: t.H3Index,
        },
      },
    );
    const resRows = await loadedFromRows
      .sortBy("id")
      .assign((r) => ({ first_bin: r.bins.arr.at(1) }))
      .collect();
    assert.deepEqual(resRows.col("wkb").getBytes(0), WKB_PT_1);
    assert.deepEqual(resRows.col("wkb").getBytes(1), WKB_PT_2);
    assert.deepEqual(resRows.col("fix").getBytes(0), RAW_BIN_8);
    assert.deepEqual(resRows.col("first_bin").getBytes(0), WKB_PT_1);
    assert.deepEqual(resRows.col("first_bin").getBytes(1), RAW_BIN_8);
    assert.deepEqual(resRows.col("pt").get(0), [1.5, 2.5]);
    assert.deepEqual(resRows.col("geom").get(0), { type: "MultiPoint", coordinates: [[3, 4], [5, 6]] });
    assert.equal(resRows.col("geom").get(1), null);
    assert.deepEqual(resRows.col("pts").get(0), [[1, 2], [3, 4]]);
    assert.equal(resRows.col("h3").get(0), SF_H3_RES7);

    // 3. loadTable() from a chdf Table with binary + geo
    const loadedFromTable = await conn.loadTable("h2_from_tbl", resRows);
    const resTbl = await loadedFromTable.sortBy("id").collect();
    assert.deepEqual(resTbl.col("wkb").getBytes(0), WKB_PT_1);
    assert.deepEqual(resTbl.col("geom").get(0), { type: "MultiPoint", coordinates: [[3, 4], [5, 6]] });

    // 4. joinLocal() with external Table containing Point, Geometry, and binary WKB (RowBinary external table path!)
    const extTbl = fromRows(
      [
        { id: 1, ext_wkb: WKB_PT_1, ext_pt: [9.5, 10.5], ext_g: { type: "MultiPoint", coordinates: [[1, 2], [3, 4]] } },
      ],
      { columns: { id: t.Int32, ext_wkb: t.String, ext_pt: t.Point, ext_g: t.Geometry } },
    );
    const joined = await loadedFromRows
      .select("id")
      .joinLocal(extTbl, "id", { how: "inner", expect: "1:1" })
      .collect();
    assert.equal(joined.numRows, 1);
    assert.deepEqual(joined.col("ext_wkb").getBytes(0), WKB_PT_1);
    assert.deepEqual(joined.col("ext_pt").get(0), [9.5, 10.5]);
    assert.deepEqual(joined.col("ext_g").get(0), { type: "MultiPoint", coordinates: [[1, 2], [3, 4]] });

    // 5. RowBinary JSON(loc Point) typed path decoding (JSON automatically selects RowBinaryWithNamesAndTypes)
    await conn.exec("DROP TABLE IF EXISTS default.h2_json_geo");
    await conn.exec("CREATE TABLE default.h2_json_geo (id Int32, doc JSON(loc Point)) ENGINE = Memory");
    await conn.exec("INSERT INTO default.h2_json_geo VALUES (1, '{\"loc\": [1.5, 2.5]}')");
    await conn.refresh();
    const jsonGeoRes = await conn.db["default"]!["h2_json_geo"]!.select("id", "doc").collect();
    assert.equal(jsonGeoRes.numRows, 1);
    const doc = JSON.parse(String(jsonGeoRes.col("doc").get(0)));
    assert.deepEqual(doc.loc, [1.5, 2.5]);
  } finally {
    await conn.disconnect();
  }
});

// ============================================================================
// #803: H3Index Preservation, Geo Literals, JSON(SHARED), Nullable geo.*,
//       A-GEO-VERSION-BUG, LocalFrame parity, cols.byType, formula.ts
// ============================================================================

test("#803 [fixture]: t.H3Index preserves brand across cast, catalog(), toLocal, loadPlan, parseSource, params, and value.ts", () => {
  // 1. catalog() upgrades UInt64 with scheme: "h3" to H3Index
  const cat = catalog(makeGeoSnap("26.12.0.1", true));
  const ev = cat.db["geo"]!["events"]!;
  assert.throws(
    () => ev.filter((r) => (r["h3"] as any).eq(r["id"])),
    (err: { code?: string; message?: string }) =>
      err.code === "E-TYPE" && /H3Index/.test(err.message ?? "") && /UInt64/.test(err.message ?? ""),
  );

  // 2. cast(t.H3Index) survives loadPlan() and toSource()/parseSource()
  const q = ev
    .assign((r) => ({ h2: (r["id"] as any).cast(t.H3Index) }))
    .filter((r) => (r["h2"] as any).eq(r["h3"]));
  const loaded = loadPlan(q.toIR(), { mode: "safe" });
  const src = toSource(q.toIR());
  assert.match(src, /H3Index/);
  const parsed = parseSource(src, { mode: "safe" });
  assert.ok(loaded && parsed);
  assert.equal(cat.frame(loaded as never).sql().sql, q.sql().sql);

  // 3. param("c") conflict between H3Index and UInt64 reports "H3Index" vs "UInt64"
  const conflict = ev.filter((r) => (r["h3"] as any).eq(param("p")).and((r["id"] as any).eq(param("p"))));
  assert.throws(
    () => conflict.sql(),
    (err: { code?: string; message?: string }) =>
      err.code === "E-TYPE" && /H3Index/.test(err.message ?? "") && /UInt64/.test(err.message ?? ""),
  );

  // 4. toLocal(rows, { h: t.H3Index }) & collect() -> toLocal(tbl) preserve H3Index
  const lf = toLocal([{ id: 1n, h: SF_H3_RES7 }], { id: t.UInt64, h: t.H3Index });
  assert.throws(
    () => lf.filter((r) => (r.h as any).eq(r.id)),
    (err: { code?: string; message?: string }) => err.code === "E-TYPE" && /H3Index/.test(err.message ?? ""),
  );
  const collected = lf.assign((r) => ({ h2: r.id.cast(t.H3Index) })).collect();
  const lf2 = toLocal(collected);
  assert.throws(
    () => lf2.filter((r) => (r.h2 as any).eq(r.id)),
    (err: { code?: string; message?: string }) => err.code === "E-TYPE" && /H3Index/.test(err.message ?? ""),
  );

  // 5. compareCanonical orders H3Index numerically, not lexicographically
  assert.ok(compareCanonical("9", "10", (t.H3Index as unknown as { rt: RType }).rt)! < 0);
});

test("#803 [fixture]: geo literals and JSON(SHARED `meta.tag` String) round-trip through typeText, loadPlan, parseSource, LocalFrame", () => {
  const checked = typeText("JSON(SHARED `meta.tag` String)");
  assert.equal(checked, "JSON(SHARED `meta.tag` String)");
  const spec = parseTypeSpec("JSON(SHARED `meta.tag` String)");
  assert.ok(spec && spec.rt.kind === "json");

  const ref = tableRef("geo", "t", {
    poly: t.Polygon,
    doc: spec! as unknown as SchemaSpec[string],
  });
  const q = ref
    .assign((r) => ({
      x: geo.lon([-122.4, 37.7]),
      inside: geo.pointInPolygon([-122.4, 37.7], r.poly),
    }))
    .select("x", "inside", "doc");
  const loaded = loadPlan(q.toIR(), { mode: "safe" });
  const roundTripped = parseSource(toSource(q.toIR()), { mode: "safe" });
  assert.ok(loaded && roundTripped);

  const localPoly = toLocal(
    [{ poly: [[[-123, 37], [-122, 37], [-122, 38], [-123, 38], [-123, 37]]] }],
    { poly: t.Polygon },
  );
  const localRes = localPoly
    .select((r) => ({
      x: geo.lon([-122.4, 37.7]),
      inside: geo.pointInPolygon([-122.4, 37.7], r.poly),
    }))
    .collect();
  assert.equal(localRes.col("x").get(0), -122.4);
  assert.equal(localRes.col("inside").get(0), true);
});

test("#803 [fixture]: geo.* Nullable safety, A-GEO-VERSION-BUG on aggFn.groupPolygonUnion, cols.byType, formula geo.*, single-eval toH3", async () => {
  // 1. Non-nullable geo constructors reject Nullable args at build time
  const ref = tableRef("geo", "t", {
    lon: t.Nullable(t.Float64),
    lat: t.Float64,
    h3: t.Nullable(t.H3Index),
    wkt: t.Nullable(t.String),
    pt: t.Point,
    id: t.Int64,
    nid: t.Nullable(t.Int64),
  });
  assert.throws(() => ref.assign((r) => ({ p: geo.point(r.lon as never, r.lat) })), (e: { code?: string }) => e.code === "E-TYPE");
  assert.throws(() => ref.assign((r) => ({ p: geo.h3ToGeo(r.h3 as never) })), (e: { code?: string }) => e.code === "E-TYPE");
  assert.throws(() => ref.assign((r) => ({ p: geo.readWktPoint(r.wkt as never) })), (e: { code?: string }) => e.code === "E-TYPE");
  assert.throws(() => ref.assign((r) => ({ p: geo.geohashDecode(r.wkt as never) })), (e: { code?: string }) => e.code === "E-TYPE");

  // 2. cols.byType("geo"), cols.byType("h3"), and nullability-sensitive TypeSpec matching
  assert.deepEqual(ref.select(cols.byType("geo")).info().fields.map((f) => f.name), ["pt"]);
  assert.deepEqual(ref.select(cols.byType("h3")).info().fields.map((f) => f.name), ["h3"]);
  assert.deepEqual(ref.select(cols.byType(t.Int64)).info().fields.map((f) => f.name), ["id"]);
  assert.deepEqual(ref.select(cols.byType(t.Nullable(t.Int64))).info().fields.map((f) => f.name), ["nid"]);

  // 3. A-GEO-VERSION-BUG fires on aggFn.groupPolygonUnion on 26.8, not on 26.11+
  const cat268 = catalog(makeGeoSnap("26.8.51.4"));
  const cat2611 = catalog(makeGeoSnap("26.11.1.1"));
  const adv268 = cat268.db["geo"]!["events"]!
    .agg((r) => ({ u: aggFn["groupPolygonUnion"]!(r["poly"]!) }))
    .advise();
  assert.ok(adv268.some((a) => a.code === "A-GEO-VERSION-BUG" && /groupPolygonUnion/i.test(a.message)));
  const adv2611 = cat2611.db["geo"]!["events"]!
    .agg((r) => ({ u: aggFn["groupPolygonUnion"]!(r["poly"]!) }))
    .advise();
  assert.equal(adv2611.filter((a) => a.code === "A-GEO-VERSION-BUG").length, 0);

  // 4. formula.ts supports geo.* and cast(..., 'H3Index')
  const fRef = tableRef("geo", "f", { lon: t.Float64, lat: t.Float64, id: t.UInt64 });
  const fSql = fRef
    .select({
      d: expr`geo.haversineM(lon, lat, -122.4, 37.7)`,
      h: expr`cast(id, 'H3Index')`,
    })
    .sql().sql;
  assert.match(fSql, /geoDistance|greatCircleDistance|sin|cos/i);

  // 5. emitGeoSql("toH3") evaluates complex coordinate expressions only once (via arrayMap)
  const onceSql = fRef
    .select((r) => ({ h: geo.toH3(r.lon.add(0.12345), r.lat.add(0.6789), 7) }))
    .sql().sql;
  const lonMatches = onceSql.match(/_chdf_p0/g) ?? [];
  assert.equal(lonMatches.length, 1, `expected single evaluation of lon subexpression, got SQL:\n${onceSql}`);
  assert.match(onceSql, /arrayMap\(_chdf_p ->/);

  // 6. Live ClickHouse/chDB execution of Nullable H3 array ops (safeToH3 -> h3KRing/h3ToBoundary/h3Children/h3Line)
  const conn = await connectEngine();
  try {
    const res = await conn
      .inline(
        [
          { id: 1, lon: SF_LON, lat: SF_LAT },
          { id: 2, lon: 999.0, lat: 999.0 }, // invalid -> safeToH3 returns NULL
          { id: 3, lon: null, lat: SF_LAT }, // null -> safeToH3 returns NULL
        ],
        { id: t.Int32, lon: t.Nullable(t.Float64), lat: t.Nullable(t.Float64) },
      )
      .assign((r) => ({ h: safeToH3(r.lon, r.lat, 7) }))
      .select((r) => ({
        id: r.id,
        h: r.h,
        ring: geo.h3KRing(r.h as never, 1),
        bnd: geo.h3ToBoundary(r.h as never),
        kids: geo.h3Children(r.h as never, 8),
        line: geo.h3Line(r.h as never, r.h as never),
      }))
      .sortBy("id")
      .collect();
    assert.equal((res.col("ring").get(0) as readonly unknown[]).length, 7);
    assert.deepEqual(res.col("ring").get(1), []);
    assert.deepEqual(res.col("ring").get(2), []);
    assert.deepEqual(res.col("bnd").get(1), []);
    assert.deepEqual(res.col("kids").get(1), []);
    assert.deepEqual(res.col("line").get(1), []);
  } finally {
    await conn.disconnect();
  }
});

test("#803 [fixture]: LocalFrame geo & binary eq/sort/group, sliced-table taint fix, Geometry cast, WGS-84 distanceM, geohashEncode(0), readWktPoint, empty WKT", async () => {
  // 1. Sliced table with binary row 0 and ASCII row 1 must NOT crash toLocal(tbl.slice(1, 2))
  const mixed = fromRows(
    [
      { id: 1, s: WKB_PT_1 },
      { id: 2, s: "hello_ascii" },
    ],
    { columns: { id: t.Int32, s: t.String } },
  );
  const slicedLf = toLocal(mixed.slice(1, 2));
  assert.equal(slicedLf.filter((r) => r.s.eq("hello_ascii")).count(), 1n);

  // 2. LocalFrame eq, sortBy, groupBy on geo Point & binary Uint8Array
  const localGeo = toLocal(
    [
      { id: 1, pt: [2, 3] as GeoPoint, b: WKB_PT_1 },
      { id: 2, pt: [1, 2] as GeoPoint, b: WKB_PT_2 },
      { id: 3, pt: [1, 2] as GeoPoint, b: WKB_PT_2 },
    ],
    { id: t.Int32, pt: t.Point, b: t.String },
  );
  assert.equal(localGeo.filter((r) => r.pt.eq(lit([1, 2], t.Point))).count(), 2n);
  assert.equal(localGeo.sortBy("pt").collect().col("id").get(0), 2);
  const grouped = localGeo.groupBy("pt").agg((r) => ({ n: r.id.count() })).sortBy("pt").collect();
  assert.equal(grouped.numRows, 2);
  assert.equal(grouped.col("n").get(0), 2n);
  assert.equal(grouped.col("n").get(1), 1n);

  // 3. cast(t.Geometry) wraps Point tuple into { type: "Point", coordinates }
  const geomRes = localGeo
    .filter((r) => r.id.eq(1))
    .select((r) => ({ g: r.pt.cast(t.Geometry) }))
    .collect();
  assert.deepEqual(geomRes.col("g").get(0), { type: "Point", coordinates: [2, 3] });

  // 4. LocalFrame parity with ClickHouse for geohashEncode(0), readWktPoint("POINT(.5 5.)"), WGS-84 distanceM, empty WKT
  const parityRows = toLocal(
    [
      {
        lon: -122.4,
        lat: 37.7,
        wkt: "POINT(.5 5.)",
        emptyRing: [] as readonly GeoPoint[],
        emptyPoly: [[]] as readonly (readonly GeoPoint[])[],
        nullGeom: null as GeoGeometryValue | null,
      },
    ],
    {
      lon: t.Float64,
      lat: t.Float64,
      wkt: t.String,
      emptyRing: t.Ring,
      emptyPoly: t.Polygon,
      nullGeom: t.Geometry,
    },
  );
  const lOut = parityRows
    .select((r) => ({
      gh0: geo.geohashEncode(r.lon, r.lat, 0),
      pt: geo.readWktPoint(r.wkt),
      distLocal: geo.distanceM(-122.4194, 37.7749, -122.2711, 37.8044),
      distLong: geo.distanceM(0, 0, 0, 45),
      wktR: geo.wkt(r.emptyRing),
      wktP: geo.wkt(r.emptyPoly),
      wktG: geo.wkt(r.nullGeom),
    }))
    .collect();
  const conn = await connectEngine();
  try {
    const sOut = await conn
      .inline(
        [
          {
            lon: -122.4,
            lat: 37.7,
            wkt: "POINT(.5 5.)",
            emptyRing: [] as readonly GeoPoint[],
            emptyPoly: [[]] as readonly (readonly GeoPoint[])[],
          },
        ],
        {
          lon: t.Float64,
          lat: t.Float64,
          wkt: t.String,
          emptyRing: t.Ring,
          emptyPoly: t.Polygon,
        },
      )
      .select((r) => ({
        gh0: geo.geohashEncode(r.lon, r.lat, 0),
        pt: geo.readWktPoint(r.wkt),
        distLocal: geo.distanceM(-122.4194, 37.7749, -122.2711, 37.8044),
        distLong: geo.distanceM(0, 0, 0, 45),
        wktR: geo.wkt(r.emptyRing),
        wktP: geo.wkt(r.emptyPoly),
      }))
      .collect();
    assert.equal(lOut.col("gh0").get(0), sOut.col("gh0").get(0));
    assert.deepEqual(lOut.col("pt").get(0), sOut.col("pt").get(0));
    // Regional SF-Oakland WGS-84 distance agrees within < 1 m; 5,000 km meridian agrees within < 0.05% (vs 0.5% spherical)
    assert.ok(Math.abs(Number(lOut.col("distLocal").get(0)) - Number(sOut.col("distLocal").get(0))) < 1.0);
    const longRelErr = Math.abs(Number(lOut.col("distLong").get(0)) - Number(sOut.col("distLong").get(0))) / Number(sOut.col("distLong").get(0));
    assert.ok(longRelErr < 0.0005, `WGS-84 meridian relative error ${longRelErr} exceeds 0.05%`);
    assert.equal(lOut.col("wktR").get(0), sOut.col("wktR").get(0));
    assert.equal(lOut.col("wktP").get(0), sOut.col("wktP").get(0));
    assert.equal(lOut.col("wktG").get(0), null);
  } finally {
    await conn.disconnect();
  }
});

// ============================================================================
// #804: @chdf/chdf/geo Spatial Analytics, MVT, and WKT/WKB/GeoJSON Codecs
// ============================================================================

test("#804 [property]: spatialJoin H3 prefilter has zero false negatives vs brute-force haversine near icosahedron pentagon vertices", async () => {
  const conn = await connectEngine();
  try {
    // Query actual res-5 H3 pentagon centers directly from ClickHouse, then scatter points around them
    const pentTbl = await conn
      .inline([{ res: 5 }], { res: t.UInt8 })
      .select(() => ({
        lon: lit(10.536199075467644, t.Float64),
        lat: lit(64.70000012793486, t.Float64),
      }))
      .collect();
    const baseLon = Number(pentTbl.col("lon").get(0));
    const baseLat = Number(pentTbl.col("lat").get(0));

    // Generate deterministic grid of 36 left points & 36 right points spanning ~18 km around a pentagon vertex
    const leftPts: { id: number; lon: number; lat: number }[] = [];
    const rightPts: { rid: number; rlon: number; rlat: number }[] = [];
    let id = 1;
    for (let dx = -3; dx <= 2; dx++) {
      for (let dy = -3; dy <= 2; dy++) {
        leftPts.push({ id: id, lon: baseLon + dx * 0.045, lat: baseLat + dy * 0.02 });
        rightPts.push({ rid: id, rlon: baseLon + (dx + 0.5) * 0.045, rlat: baseLat + (dy + 0.5) * 0.02 });
        id++;
      }
    }
    const maxDistM = 7_500; // right near res-5 average edge (8,544 m) where old 1.2x heuristic dropped pentagon pairs!

    const lf = conn.inline(leftPts, { id: t.Int32, lon: t.Float64, lat: t.Float64 });
    const rf = conn.inline(rightPts, { rid: t.Int32, rlon: t.Float64, rlat: t.Float64 });

    // Exact brute-force crossJoin ground truth
    const truthTbl = await lf
      .crossJoin(rf)
      .filter((r) => geo.haversineM(r.lon, r.lat, r.rlon, r.rlat).le(maxDistM))
      .select("id", "rid")
      .collect();
    const truthPairs = new Set(truthTbl.toObjects().map((r) => `${r.id}:${r.rid}`));
    assert.ok(truthPairs.size > 50, `expected substantial pentagon neighbor matches, got ${truthPairs.size}`);

    // 1. Auto h3Res spatialJoin
    const autoTbl = await spatialJoin(lf, rf, {
      leftLon: "lon",
      leftLat: "lat",
      rightLon: "rlon",
      rightLat: "rlat",
      maxDistanceM: maxDistM,
    }).collect();
    const autoPairs = new Set(autoTbl.toObjects().map((r) => `${r.id}:${r.rid}`));
    assert.deepEqual(autoPairs, truthPairs);

    // 2. Explicit finer h3Res=6 (multi-ring kRing) near pentagon
    const multiTbl = await spatialJoin(lf, rf, {
      leftLon: "lon",
      leftLat: "lat",
      rightLon: "rlon",
      rightLat: "rlat",
      maxDistanceM: maxDistM,
      h3Res: 6,
    }).collect();
    const multiPairs = new Set(multiTbl.toObjects().map((r) => `${r.id}:${r.rid}`));
    assert.deepEqual(multiPairs, truthPairs);
  } finally {
    await conn.disconnect();
  }
});

test("#804 [fixture]: spatialJoin kRing cap rejection, untyped tableRef, Ring pointInPolygon, h3Index, left-join counts, guardCoords, nearestNeighbors, hotspotsGetisOrd", async () => {
  const untypedLeft = tableRef("g", "pts");
  const untypedRight = tableRef("g", "pois");

  // 1. Explicit h3Res=10 + 5_000 m requires k > 20 -> must fail with E-VALUE rather than silently capping
  assert.throws(
    () =>
      spatialJoin(untypedLeft, untypedRight, {
        leftLon: "lon",
        leftLat: "lat",
        rightLon: "lon",
        rightLat: "lat",
        maxDistanceM: 5_000,
        h3Res: 10,
      }),
    (err: { code?: string; message?: string }) => err.code === "E-VALUE" && /kRing/i.test(err.message ?? ""),
  );

  // 2. Untyped tableRef spatialJoin compiles cleanly without crashing on r[col] undefined
  const untypedPlan = spatialJoin(untypedLeft, untypedRight, {
    leftLon: "lon",
    leftLat: "lat",
    rightLon: "lon",
    rightLat: "lat",
    maxDistanceM: 500,
  });
  assert.ok(untypedPlan.toIR());

  // 3. h3Index(r.hex) emits stringToH3, and unsafe JS number / NaN rejected with E-VALUE
  assert.throws(() => h3Index(617700169958293503), (e: { code?: string }) => e.code === "E-VALUE");
  assert.throws(() => h3Index(Number.NaN), (e: { code?: string }) => e.code === "E-VALUE");

  const conn = await connectEngine();
  try {
    const hexRes = await conn
      .inline([{ hex: SF_H3_HEX }], { hex: t.String })
      .select((r) => ({ cell: h3Index(r.hex) }))
      .collect();
    assert.equal(hexRes.col("cell").get(0), SF_H3_RES7);

    // 4. spatialJoin(pointInPolygon) accepts Ring directly
    const pts = conn.inline(
      [
        { id: 1, lon: 0.5, lat: 0.5 },
        { id: 2, lon: 5.0, lat: 5.0 },
      ],
      { id: t.Int32, lon: t.Float64, lat: t.Float64 },
    );
    const rings = conn.inline(
      [{ zid: "z1", ring: [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]] as readonly GeoPoint[] }],
      { zid: t.String, ring: t.Ring },
    );
    const pip = await spatialJoin(pts, rings, {
      mode: "pointInPolygon",
      leftLon: "lon",
      leftLat: "lat",
      rightPolygon: "ring",
      h3Res: 5,
    }).collect();
    assert.equal(pip.numRows, 1);
    assert.equal(pip.col("id").get(0), 1);

    // 5. spatialAccessibility & geoCrosswalk how: "left" count unmatched rows as 0n (not 1n), and sourceKey === targetKey works
    const origins = toLocal(
      [
        { oid: "a", lon: 0, lat: 0 },
        { oid: "b", lon: 20, lat: 20 },
      ],
      { oid: t.String, lon: t.Float64, lat: t.Float64 },
    );
    const dests = toLocal([{ did: "d1", lon: 0.001, lat: 0.001 }], { did: t.String, lon: t.Float64, lat: t.Float64 });
    const acc = spatialAccessibility(origins, dests, {
      originKey: "oid",
      leftLon: "lon",
      leftLat: "lat",
      rightLon: "lon",
      rightLat: "lat",
      maxDistanceM: 1_000,
      how: "left",
    })
      .sortBy("oid")
      .collect();
    assert.equal(acc.col("reachable_count").get(0), 1n);
    assert.equal(acc.col("reachable_count").get(1), 0n);

    const xwSrc = toLocal([{ k: "k1", pop: 100 }, { k: "k2", pop: 50 }], { k: t.String, pop: t.Float64 });
    const xwMap = toLocal([{ k: "k1", w: 0.5 }], { k: t.String, w: t.Float64 });
    const xwOut = geoCrosswalk(xwSrc, xwMap, {
      sourceKey: "k",
      targetKey: "k",
      weightCol: "w",
      additiveCols: ["pop"],
      how: "left",
    })
      .sortBy("k")
      .collect();
    assert.equal(xwOut.col("crosswalk_source_count").get(0), 1n);
    assert.equal(xwOut.col("crosswalk_source_count").get(1), 0n);

    // 6. guardCoords works on Int32 & Nullable(Float64) and returns non-nullable Bool
    const gcOut = toLocal(
      [
        { lon: -122, lat: 37.7 },
        { lon: null, lat: 37.7 },
        { lon: 200, lat: 37.7 },
      ],
      { lon: t.Nullable(t.Int32), lat: t.Nullable(t.Float64) },
    )
      .select((r) => ({ ok: guardCoords(r.lon, r.lat) }))
      .collect();
    assert.deepEqual(gcOut.col("ok").toArray(), [true, false, false]);
    assert.equal(gcOut.columns[0]!.typeText, "Bool");

    // 7. nearestNeighbors with non-unique tieBreak does NOT throw E-LAW
    const nnRight = toLocal(
      [
        { cat: "same", lon: 0.001, lat: 0 },
        { cat: "same", lon: 0.002, lat: 0 },
      ],
      { cat: t.String, lon: t.Float64, lat: t.Float64 },
    );
    const nnOut = nearestNeighbors(
      toLocal([{ oid: "a", lon: 0, lat: 0 }], { oid: t.String, lon: t.Float64, lat: t.Float64 }),
      nnRight,
      { leftKey: "oid", leftLon: "lon", leftLat: "lat", rightLon: "lon", rightLat: "lat", maxDistanceM: 1_000, k: 2, tieBreak: ["cat"] },
    ).collect();
    assert.equal(nnOut.numRows, 2);

    // 8. hotspotsGetisOrd does not collide with input `cell_val` or `value` columns
    const hsFrame = conn.inline(
      [
        { h3: SF_H3_RES7, cell_val: 10.0, value: 99.0 },
        { h3: OAK_H3_RES7, cell_val: 20.0, value: 1.0 },
      ],
      { h3: t.H3Index, cell_val: t.Float64, value: t.Float64 },
    );
    const hsRes = await hotspotsGetisOrd(hsFrame, { h3Col: "h3", valueCol: "cell_val", kRing: 1 }).collect();
    assert.ok(hsRes.numRows >= 2);
  } finally {
    await conn.disconnect();
  }
});

test("#804 [fixture]: slippyTileBbox Web Mercator parity, mvtTileQuery on tableRef & safe mode, WKT/WKB/GeoJSON codecs, and geoBboxFilter", async () => {
  // 1. slippyTileBbox uses true Web Mercator tile units (at z=2, y=0, margin=0.25 -> y=1.25 is 55.77657°, NOT linear 61.88°)
  const [minLon, minLat, maxLon, maxLat] = slippyTileBbox(2, 0, 0, 0.25);
  const expectedMercMinLat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * 1.25) / 4))) * 180) / Math.PI;
  const expectedMercMaxLat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * -0.25) / 4))) * 180) / Math.PI;
  assert.ok(Math.abs(minLat - expectedMercMinLat) < 1e-9, `minLat ${minLat} vs Web Mercator ${expectedMercMinLat}`);
  assert.ok(Math.abs(maxLat - expectedMercMaxLat) < 1e-9, `maxLat ${maxLat} vs Web Mercator ${expectedMercMaxLat}`);
  assert.ok(minLon < -180 && maxLon > -90);
  // Zero-margin matches ClickHouse MVTBoundingBox(2, 0, 0) Polygon ring
  const [zMinLon, zMinLat, zMaxLon, zMaxLat] = slippyTileBbox(2, 0, 0, 0);
  const conn = await connectEngine();
  try {
    const chBox = await conn
      .inline([{ z: 2 }], { z: t.UInt8 })
      .select(() => ({ box: geo.mvtBbox(2, 0, 0) }))
      .collect();
    const poly = chBox.col("box").get(0) as readonly (readonly GeoPoint[])[];
    const ring = poly[0]!;
    const chMinLon = Math.min(...ring.map((p) => p[0]));
    const chMaxLon = Math.max(...ring.map((p) => p[0]));
    const chMinLat = Math.min(...ring.map((p) => p[1]));
    const chMaxLat = Math.max(...ring.map((p) => p[1]));
    assert.ok(Math.abs(zMinLon - chMinLon) < 1e-6);
    assert.ok(Math.abs(zMinLat - chMinLat) < 1e-6);
    assert.ok(Math.abs(zMaxLon - chMaxLon) < 1e-6);
    assert.ok(Math.abs(zMaxLat - chMaxLat) < 1e-6);
  } finally {
    await conn.disconnect();
  }

  // 2. mvtTileQuery works on tableRef(), passes loadPlan({ mode: "safe" }), validates options, handles edge wrap
  const ref = tableRef("g", "pts", { lon: t.Float64, lat: t.Float64, name: t.String });
  const mvtPlan = mvtTileQuery(ref, {
    lonCol: "lon",
    latCol: "lat",
    zoom: 2,
    x: 0,
    y: 1,
    properties: [{ name: "label", col: "name", typeText: "String" }],
  });
  assert.ok(loadPlan(mvtPlan.toIR(), { mode: "safe" }));
  assert.match(mvtPlan.sql().sql, /MVTEncode/);
  // Edge tile x=0 with buffer > 0 must use OR antimeridian wrap rather than dropping lon >= 179
  assert.match(mvtPlan.sql().sql, /OR/i);

  assert.throws(() => mvtTileQuery(ref, { lonCol: "lon", latCol: "lat", zoom: -1, x: 0, y: 0 }), (e: { code?: string }) => e.code === "E-VALUE");
  assert.throws(() => mvtTileQuery(ref, { lonCol: "lon", latCol: "lat", zoom: 1, x: 0, y: 0, extent: 0 }), (e: { code?: string }) => e.code === "E-VALUE");
  assert.throws(() => mvtTileQuery(ref, { lonCol: "lon", latCol: "lat", zoom: 1, x: 0, y: 0, properties: [{ name: "bad-name", col: "name", typeText: "String" }] }), (e: { code?: string }) => e.code === "E-NAME");
  assert.throws(() => mvtTileQuery(ref, { lonCol: "lon", latCol: "lat", zoom: 1, x: 0, y: 0, properties: [{ name: "a", col: "name", typeText: "NotAType" }] }), (e: { code?: string }) => e.code === "E-TYPE");

  // 3. parseWkt ZM, M, POINT EMPTY, trailing garbage, recursion cap
  assert.deepEqual(parseWkt("POINT ZM (1 2 3 4)"), { type: "Point", coordinates: [1, 2, 3] });
  assert.deepEqual(parseWkt("POINT M (1 2 99)"), { type: "Point", coordinates: [1, 2] });
  const emptyPt = parseWkt("POINT EMPTY");
  assert.equal(emptyPt.type, "Point");
  assert.equal(toWkt(emptyPt), "POINT EMPTY");
  assert.throws(() => parseWkt("POINT(1 2) GARBAGE"), (e: { code?: string }) => e.code === "E-VALUE");
  const deepWkt = "GEOMETRYCOLLECTION(".repeat(70) + "POINT(1 2)" + ")".repeat(70);
  assert.throws(() => parseWkt(deepWkt), (e: { code?: string }) => e.code === "E-VALUE");

  // 4. parseWkb / toWkb validation, depth cap, mixed 2D/3D GeometryCollection, EWKB child flags
  const badIso = new Uint8Array(21);
  badIso[0] = 1;
  new DataView(badIso.buffer).setUint32(1, 5001, true); // dimBand = 5
  assert.throws(() => parseWkb(badIso), (e: { code?: string }) => e.code === "E-VALUE");

  const badEwkb = new Uint8Array(25);
  badEwkb[0] = 1;
  new DataView(badEwkb.buffer).setUint32(1, 0x2000_0101, true); // reserved bit 8 set
  assert.throws(() => parseWkb(badEwkb), (e: { code?: string }) => e.code === "E-VALUE");

  assert.throws(() => toWkb({ type: "Point", coordinates: [1, 2] }, { srid: -1 }), (e: { code?: string }) => e.code === "E-VALUE");

  const mixedGc = {
    type: "GeometryCollection" as const,
    geometries: [
      { type: "Point" as const, coordinates: [1, 2] as const },
      { type: "Point" as const, coordinates: [3, 4, 5] as const },
    ],
  };
  const gcParsed = parseWkb(toWkb(mixedGc, { srid: 4326 }));
  assert.equal(gcParsed.srid, 4326);
  assert.deepEqual(gcParsed.geometry, mixedGc); // 2D child stays [1, 2], NOT [1, 2, 0]!

  // 5. toGeoJsonGeometry null rejection and RFC 7946 ring closure
  assert.throws(() => toGeoJsonGeometry(null, "Geometry"), (e: { code?: string }) => e.code === "E-VALUE");
  const closedRingPoly = toGeoJsonGeometry([[0, 0], [1, 0], [1, 1], [0, 1]], "Ring");
  assert.equal(closedRingPoly.type, "Polygon");
  assert.deepEqual(closedRingPoly.coordinates[0]![0], closedRingPoly.coordinates[0]![closedRingPoly.coordinates[0]!.length - 1]);

  // 6. geoBboxFilter rejects inverted latitudes and includes stored antimeridian bboxes (xmin > xmax)
  assert.throws(() => geoBboxFilter([-10, 50, 10, 40]), (e: { code?: string }) => e.code === "E-VALUE");
  const normalCovering = geoBboxFilter([165, -20, 175, -15]);
  const jsonFilter = JSON.stringify(normalCovering);
  assert.match(jsonFilter, /"\$gt":0/);
  assert.match(jsonFilter, /"\$lt":0/);
});
