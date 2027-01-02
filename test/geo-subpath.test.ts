// Wave G3 (ADR 0260, #783):
// `@chdf/chdf/geo` pure-JS WKB/EWKB/WKT/GeoJSON codecs, Slippy Map math, geoBboxFilter,
// LocalFrame & ClickHouse spatialJoin / nearestNeighbors / geoCrosswalk / econometrics /
// Getis-Ord G_i* hotspots / MVT vector tile protobuf queries, and L9 safe-mode checks.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ChdfError,
  build,
  catalog,
  connect,
  loadPlan,
  t,
  tableRef,
  toLocal,
} from "../src/index.ts";
import { versionOf } from "../src/catalog.ts";
import {
  compWeighting,
  distanceDecay,
  fromGeoJsonGeometry,
  geoBboxFilter,
  geoCrosswalk,
  guardCoords,
  guardH3,
  h3Index,
  hotspotsGetisOrd,
  idwWeight,
  lonLatToTile,
  mvtTileQuery,
  nearestNeighbors,
  parseWkb,
  parseWkt,
  safeToH3,
  slippyTileBbox,
  spatialAccessibility,
  spatialDensity,
  spatialJoin,
  toGeoJsonGeometry,
  toWkb,
  toWkt,
  weightedCentroid,
  type GeoJsonGeometry,
} from "../src/geo.ts";
import { Engine } from "../dogfood/engine.ts";

const SF_LON = -122.4194;
const SF_LAT = 37.7749;
const SF_H3_HEX = "872830828ffffff";
const SF_H3_BIGINT = 608692970719281151n;

const SAMPLE_GEOMS: readonly GeoJsonGeometry[] = [
  { type: "Point", coordinates: [-122.4194, 37.7749] },
  { type: "LineString", coordinates: [[-122.5, 37.7], [-122.4, 37.8]] },
  {
    type: "Polygon",
    coordinates: [
      [[-122.5, 37.7], [-122.3, 37.7], [-122.3, 37.85], [-122.5, 37.85], [-122.5, 37.7]],
      [[-122.45, 37.74], [-122.38, 37.74], [-122.38, 37.80], [-122.45, 37.80], [-122.45, 37.74]],
    ],
  },
  { type: "MultiPoint", coordinates: [[-122.4, 37.7], [-122.3, 37.8]] },
  {
    type: "MultiLineString",
    coordinates: [
      [[-122.5, 37.7], [-122.4, 37.8]],
      [[-122.3, 37.7], [-122.2, 37.8]],
    ],
  },
  {
    type: "MultiPolygon",
    coordinates: [
      [[[-122.5, 37.7], [-122.3, 37.7], [-122.3, 37.85], [-122.5, 37.85], [-122.5, 37.7]]],
    ],
  },
  {
    type: "GeometryCollection",
    geometries: [
      { type: "Point", coordinates: [-122.4, 37.7] },
      { type: "LineString", coordinates: [[0, 0], [1, 1]] },
    ],
  },
];

test("L10 [fixture]: (#783) pure-JS WKB/EWKB (LE/BE, Z/M/ZM, SRID), WKT/EWKT, GeoJSON, Slippy Map, and geoBboxFilter codecs", () => {
  for (const g of SAMPLE_GEOMS) {
    // ISO WKB little-endian & big-endian round-trips
    const le = toWkb(g, { littleEndian: true });
    const parsedLe = parseWkb(le);
    assert.deepEqual(parsedLe.geometry, g);
    assert.equal(parsedLe.byteLength, le.byteLength);
    assert.equal(parsedLe.srid, undefined);

    const be = toWkb(g, { littleEndian: false });
    const parsedBe = parseWkb(be);
    assert.deepEqual(parsedBe.geometry, g);
    assert.equal(parsedBe.byteLength, be.byteLength);

    // PostGIS EWKB with SRID=4326
    const ewkb = toWkb(g, { srid: 4326, littleEndian: true });
    const parsedEwkb = parseWkb(ewkb);
    assert.deepEqual(parsedEwkb.geometry, g);
    assert.equal(parsedEwkb.srid, 4326);

    // WKT & EWKT round-trips
    const wkt = toWkt(g);
    assert.deepEqual(parseWkt(wkt), g);
    assert.deepEqual(parseWkt(`SRID=4326;${wkt}`), g);

    // GeoJSON <-> ClickHouse native geo tuple (all except GeometryCollection)
    if (g.type !== "GeometryCollection") {
      const ch = fromGeoJsonGeometry(g);
      assert.deepEqual(toGeoJsonGeometry(ch.value, ch.kind), g);
    } else {
      assert.throws(() => fromGeoJsonGeometry(g), (e: unknown) => e instanceof ChdfError && e.code === "E-CAPABILITY");
    }
  }

  // ISO WKB Point Z (1001) & EWKB Point ZM (0xC0000001 | 0x20000000)
  const ptZ: GeoJsonGeometry = { type: "Point", coordinates: [10, 20, 30] };
  const parsedZ = parseWkb(toWkb(ptZ));
  assert.equal(parsedZ.hasZ, true);
  assert.deepEqual(parsedZ.geometry, ptZ);

  const zmBuf = new ArrayBuffer(1 + 4 + 4 + 32);
  const zmv = new DataView(zmBuf);
  zmv.setUint8(0, 1);
  zmv.setUint32(1, 0x8000_0000 | 0x4000_0000 | 0x2000_0000 | 1, true);
  zmv.setUint32(5, 4326, true);
  zmv.setFloat64(9, 1, true);
  zmv.setFloat64(17, 2, true);
  zmv.setFloat64(25, 3, true);
  zmv.setFloat64(33, 4, true);
  const parsedZm = parseWkb(new Uint8Array(zmBuf));
  assert.equal(parsedZm.srid, 4326);
  assert.equal(parsedZm.hasZ, true);
  assert.equal(parsedZm.hasM, true);
  assert.deepEqual(parsedZm.geometry, { type: "Point", coordinates: [1, 2, 3] });

  // WKT EMPTY variants
  assert.deepEqual(parseWkt("POINT (1 2)"), { type: "Point", coordinates: [1, 2] });
  assert.deepEqual(parseWkt("MULTIPOINT EMPTY"), { type: "MultiPoint", coordinates: [] });
  assert.deepEqual(parseWkt("LINESTRING EMPTY"), { type: "LineString", coordinates: [] });
  assert.deepEqual(parseWkt("POLYGON EMPTY"), { type: "Polygon", coordinates: [] });
  assert.deepEqual(parseWkt("MULTIPOLYGON EMPTY"), { type: "MultiPolygon", coordinates: [] });
  assert.deepEqual(parseWkt("GEOMETRYCOLLECTION EMPTY"), { type: "GeometryCollection", geometries: [] });

  // Truncated WKB throws E-STREAM-TRUNCATED
  assert.throws(
    () => parseWkb(new Uint8Array([1, 1, 0, 0, 0, 1, 2])),
    (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
  );

  // Slippy Map math matches ClickHouse MVTBoundingBox(12, 655, 1583)
  const tile = lonLatToTile(SF_LON, SF_LAT, 12);
  assert.deepEqual(tile, { z: 12, x: 655, y: 1583 });
  const [minLon, minLat, maxLon, maxLat] = slippyTileBbox(12, 655, 1583);
  assert.ok(Math.abs(minLon - -122.431640625) < 1e-9);
  assert.ok(Math.abs(minLat - 37.71859032558815) < 1e-9);
  assert.ok(maxLon > minLon && maxLat > minLat);
  const expanded = slippyTileBbox(12, 655, 1583, 64 / 4096);
  assert.ok(expanded[0] < minLon && expanded[1] < minLat && expanded[2] > maxLon && expanded[3] > maxLat);

  // geoBboxFilter covering & points + antimeridian split (including stored antimeridian bboxes)
  const covStd = geoBboxFilter([-123, 37, -122, 38]);
  assert.ok(Array.isArray(covStd.$and) && covStd.$and.length === 3 && "$or" in covStd.$and[0]!);
  const covAm = geoBboxFilter([170, -20, -170, 20]);
  assert.ok(Array.isArray(covAm.$and) && "$or" in covAm.$and[0]!);
  const ptsAm = geoBboxFilter([170, -20, -170, 20], { mode: "points", lonColumn: "lon", latColumn: "lat" });
  assert.ok(Array.isArray(ptsAm.$and) && "$or" in ptsAm.$and[0]!);
});

test("L9, L10 [fixture]: (#783) LocalFrame execution of spatialJoin, nearestNeighbors, geoCrosswalk, econometrics, guardCoords, and safe-mode IR check", () => {
  const sites = toLocal([
    { site_id: "s1", lon: -122.4194, lat: 37.7749 },
    { site_id: "s2", lon: 179.99, lat: 0.0 },
    { site_id: "bad", lon: 999, lat: 37.7 },
  ]);
  const guardedFrame = sites.filter((r) => guardCoords(r.lon, r.lat));
  const guarded = guardedFrame.collect();
  assert.deepEqual(guarded.col("site_id").toArray(), ["s1", "s2"]);

  const hubs = toLocal([
    { hub_id: "h_sf_near", lon: -122.41, lat: 37.775, jobs: 100 },
    { hub_id: "h_sf_far", lon: -122.40, lat: 37.78, jobs: 50 },
    { hub_id: "h_fiji", lon: -179.99, lat: 0.0, jobs: 25 },
  ]);

  // withinDistance (inner + antimeridian crossing!)
  const sj = spatialJoin(guardedFrame, hubs, {
    leftLon: "lon",
    leftLat: "lat",
    rightLon: "lon",
    rightLat: "lat",
    maxDistanceM: 5_000,
    suffix: "_h",
  }).collect();
  const pairs = [...sj.rows()].map((r) => `${r.site_id}:${r.hub_id}`).sort();
  assert.deepEqual(pairs, ["s1:h_sf_far", "s1:h_sf_near", "s2:h_fiji"]);

  // nearestNeighbors k=1
  const nn1 = nearestNeighbors(guardedFrame, hubs, {
    leftKey: "site_id",
    k: 1,
    leftLon: "lon",
    leftLat: "lat",
    rightLon: "lon",
    rightLat: "lat",
    maxDistanceM: 5_000,
    suffix: "_h",
    tieBreak: ["hub_id"],
  }).collect();
  const nnPairs = [...nn1.rows()].map((r) => `${r.site_id}:${r.hub_id}`).sort();
  assert.deepEqual(nnPairs, ["s1:h_sf_near", "s2:h_fiji"]);

  // left join preserves unmatched origin when maxDistanceM is small
  const leftOnly = toLocal([{ site_id: "iso", lon: 0, lat: 0 }]);
  const sjLeft = spatialJoin(leftOnly, hubs, {
    leftLon: "lon",
    leftLat: "lat",
    rightLon: "lon",
    rightLat: "lat",
    maxDistanceM: 500,
    how: "left",
    suffix: "_h",
  }).collect();
  assert.equal(sjLeft.numRows, 1);
  assert.equal(sjLeft.col("hub_id").get(0), null);

  // Fanout-safe M:N geoCrosswalk (additive SUM(pop * w) vs intensive wavg(rate, w) + roles)
  const tracts = toLocal([
    { tract: "t1", pop: 1000, rate: 0.1 },
    { tract: "t2", pop: 2000, rate: 0.4 },
  ]);
  const xwalk = toLocal([
    { tract: "t1", zip: "z1", w: 0.6 },
    { tract: "t1", zip: "z2", w: 0.4 },
    { tract: "t2", zip: "z1", w: 0.25 },
  ]);
  const cwFrame = geoCrosswalk(tracts, xwalk, {
    sourceKey: "tract",
    targetKey: "zip",
    weightCol: "w",
    additiveCols: ["pop"],
    ratioCols: ["rate"],
  });
  const cwRoles = new Map(cwFrame.roles().roles.measures as readonly (readonly [string, { readonly kind: string }])[]);
  assert.equal(cwRoles.get("pop")?.kind, "additive");
  assert.equal(cwRoles.get("rate")?.kind, "nonAdditive");
  const cw = cwFrame.sortBy("zip").collect();
  assert.equal(cw.col("zip").get(0), "z1");
  assert.ok(Math.abs(Number(cw.col("pop").get(0)) - 1100) < 1e-9);
  // weighted avg of rate for z1: (0.1*0.6 + 0.4*0.25) / (0.6 + 0.25) = 0.16 / 0.85
  assert.ok(Math.abs(Number(cw.col("rate").get(0)) - 0.16 / 0.85) < 1e-9);
  assert.ok(Math.abs(Number(cw.col("pop").get(1)) - 400) < 1e-9);

  // Spatial econometrics expressions on LocalFrame
  const metrics = toLocal([{ dist: 100, cnt: 10, area: 250 }, { dist: 0, cnt: 5, area: 0 }])
    .select({
      exp_d: (r) => distanceDecay(r.dist, { kind: "exponential", scale: 100 }),
      gauss_d: (r) => distanceDecay(r.dist, { kind: "gaussian", scale: 100 }),
      pow_d: (r) => distanceDecay(r.dist, { kind: "power", power: 2, minDistance: 10 }),
      idw: (r) => idwWeight(r.dist, { power: 2, minDistance: 10 }),
      comp: (r) => compWeighting(r.dist, { kind: "exponential", scale: 100, quality: 2 }),
      dens: (r) => spatialDensity(r.cnt, r.area),
    })
    .collect();
  assert.ok(Math.abs(metrics.col("exp_d").get(0) - Math.exp(-1)) < 1e-9);
  assert.ok(Math.abs(metrics.col("gauss_d").get(0) - Math.exp(-0.5)) < 1e-9);
  assert.ok(Math.abs(metrics.col("pow_d").get(0) - 0.0001) < 1e-12);
  assert.ok(Math.abs(metrics.col("idw").get(1) - 0.01) < 1e-12);
  assert.ok(Math.abs(metrics.col("comp").get(0) - 2 * Math.exp(-1)) < 1e-9);
  assert.equal(metrics.col("dens").get(0), 0.04);
  assert.equal(metrics.col("dens").get(1), null);

  // Accessibility & weightedCentroid
  const acc = spatialAccessibility(toLocal([{ site_id: "s1", lon: -122.4194, lat: 37.7749 }]), hubs, {
    originKey: "site_id",
    leftLon: "lon",
    leftLat: "lat",
    rightLon: "lon",
    rightLat: "lat",
    maxDistanceM: 5_000,
    massCol: "jobs",
    suffix: "_h",
  }).collect();
  assert.equal(acc.numRows, 1);
  assert.equal(acc.col("reachable_count").get(0), 2n);
  assert.ok(Number(acc.col("accessibility").get(0)) > 0);

  const wc = weightedCentroid(hubs, { lonCol: "lon", latCol: "lat", weightCol: "jobs" }).collect();
  assert.equal(wc.numRows, 1);
  assert.equal(wc.col("weight_sum").get(0), 175n);

  // Verify safe-mode IR acceptance (L9) for every non-MVT ClickHouse plan built by @chdf/chdf/geo
  const ptsRef = tableRef("g", "pts", { id: t.UInt32, lon: t.Float64, lat: t.Float64, pt: t.Point, h3: t.H3Index, v: t.Float64 });
  const polysRef = tableRef("g", "polys", { pid: t.UInt32, poly: t.Polygon });
  const xwRef = tableRef("g", "xw", { id: t.UInt32, zip: t.String, w: t.Float64 });
  const safePlans = [
    ptsRef.filter((r) => guardCoords(r.lon, r.lat).and(guardH3(r.h3))),
    ptsRef.assign((r) => ({ h3_s: safeToH3(r.lon, r.lat, 7), h3_c: h3Index(SF_H3_HEX) })),
    spatialJoin(ptsRef, ptsRef, { leftLon: "lon", leftLat: "lat", rightLon: "lon", rightLat: "lat", maxDistanceM: 2_000 }),
    spatialJoin(ptsRef, polysRef, { mode: "pointInPolygon", leftPoint: "pt", rightPolygon: "poly", h3Res: 7 }),
    nearestNeighbors(ptsRef, ptsRef, { leftKey: "id", k: 2, leftLon: "lon", leftLat: "lat", rightLon: "lon", rightLat: "lat", maxDistanceM: 2_000 }),
    geoCrosswalk(ptsRef, xwRef, { sourceKey: "id", targetKey: "zip", weightCol: "w", additiveCols: ["v"] }),
    hotspotsGetisOrd(ptsRef, { h3Col: "h3", valueCol: "v", kRing: 1 }),
  ];
  for (const plan of safePlans) {
    assert.ok(loadPlan(plan.toIR(), { mode: "safe" }));
  }
});

const db = new Engine();
const GEO_SUB_DB = "chdf_geo_sub_test";

function ensureSubpathFixture(): void {
  db.create(GEO_SUB_DB);
  db.exec(`DROP TABLE IF EXISTS ${GEO_SUB_DB}.places`);
  db.exec(`DROP TABLE IF EXISTS ${GEO_SUB_DB}.zones`);
  db.exec(`DROP TABLE IF EXISTS ${GEO_SUB_DB}.cells`);
  db.exec(`DROP TABLE IF EXISTS ${GEO_SUB_DB}.xwalk`);
  db.exec(`
    CREATE TABLE ${GEO_SUB_DB}.places (
      id UInt32,
      name String,
      lon Float64,
      lat Float64,
      pt Point,
      val Float64
    ) ENGINE = MergeTree ORDER BY id
  `);
  db.exec(`
    INSERT INTO ${GEO_SUB_DB}.places VALUES
      (1, 'sf_center', -122.4194, 37.7749, (-122.4194, 37.7749), 100.0),
      (2, 'sf_near',   -122.4100, 37.7755, (-122.4100, 37.7755), 80.0),
      (3, 'nyc',       -74.0060,  40.7128, (-74.0060, 40.7128),  10.0),
      (4, 'bad_coord', 999.0,     37.7749, (0.0, 0.0),           1.0)
  `);
  db.exec(`
    CREATE TABLE ${GEO_SUB_DB}.zones (
      zone_id String,
      poly Polygon
    ) ENGINE = MergeTree ORDER BY zone_id
  `);
  db.exec(`
    INSERT INTO ${GEO_SUB_DB}.zones VALUES
      ('sf_box', [[(-122.5, 37.7), (-122.3, 37.7), (-122.3, 37.85), (-122.5, 37.85), (-122.5, 37.7)]])
  `);
  db.exec(`
    CREATE TABLE ${GEO_SUB_DB}.xwalk (
      id UInt32,
      zip String,
      w Float64
    ) ENGINE = MergeTree ORDER BY (id, zip)
  `);
  db.exec(`
    INSERT INTO ${GEO_SUB_DB}.xwalk VALUES
      (1, '94103', 0.6),
      (1, '94107', 0.4),
      (2, '94103', 0.5)
  `);
  // Seed a clear spatial hotspot cluster around SF_H3_BIGINT plus cool surrounding cells.
  db.exec(`
    CREATE TABLE ${GEO_SUB_DB}.cells (
      h3 UInt64,
      metric Float64
    ) ENGINE = MergeTree ORDER BY h3
  `);
  db.exec(`
    INSERT INTO ${GEO_SUB_DB}.cells
    SELECT
      arrayJoin(h3kRing(toUInt64(${SF_H3_BIGINT}), toUInt16(2))) AS h3,
      if(h3Distance(toUInt64(${SF_H3_BIGINT}), h3) <= 1, 100.0, 1.0) AS metric
  `);
}

test("L4, L5, L9 [fixture]: (#783) live ClickHouse @chdf/chdf/geo hygiene, H3 spatialJoin, pointInPolygon, nearestNeighbors, geoCrosswalk, hotspotsGetisOrd, and mvtTileQuery protobuf", async () => {
  ensureSubpathFixture();
  const places = tableRef(GEO_SUB_DB, "places", {
    id: t.UInt32,
    name: t.String,
    lon: t.Float64,
    lat: t.Float64,
    pt: t.Point,
    val: t.Float64,
  });
  const zones = tableRef(GEO_SUB_DB, "zones", {
    zone_id: t.String,
    poly: t.Polygon,
  });
  const xwalk = tableRef(GEO_SUB_DB, "xwalk", {
    id: t.UInt32,
    zip: t.String,
    w: t.Float64,
  });
  const cells = tableRef(GEO_SUB_DB, "cells", {
    h3: t.H3Index,
    metric: t.Float64,
  });

  const conn = await connect({ url: "http://local.test", transport: db.transport(), database: GEO_SUB_DB });
  try {
    // 1. safeToH3 returns NULL for invalid coords without aborting query + h3Index cast
    const hygiene = await conn
      .attach(
        places
          .assign((r) => ({
            safe_h3: safeToH3(r.lon, r.lat, 7),
            hex_h3: h3Index(SF_H3_HEX),
            valid_hex: guardH3(h3Index(SF_H3_HEX)),
          }))
          .sortBy("id"),
      )
      .collect();
    assert.equal(hygiene.col("safe_h3").get(0), SF_H3_BIGINT);
    assert.equal(hygiene.col("safe_h3").get(3), null);
    assert.equal(hygiene.col("hex_h3").get(0), SF_H3_BIGINT);
    assert.equal(hygiene.col("valid_hex").get(0), true);

    // 2. H3 withinDistance spatialJoin (valid rows only)
    const validPlaces = places.filter((r) => guardCoords(r.lon, r.lat)).withRoles({ entityKeys: ["id"], uniqueKeys: true });
    const sj = await conn
      .attach(
        spatialJoin(validPlaces, validPlaces, {
          leftLon: "lon",
          leftLat: "lat",
          rightLon: "lon",
          rightLat: "lat",
          maxDistanceM: 2_000,
          suffix: "_r",
        }).sortBy("id", "id_r"),
      )
      .collect();
    const pairs = [...sj.rows()].map((r) => `${r.id}:${r.id_r}`);
    assert.deepEqual(pairs, ["1:1", "1:2", "2:1", "2:2", "3:3"]);

    // 3. H3 pointInPolygon spatialJoin
    const pip = await conn
      .attach(
        spatialJoin(validPlaces, zones, {
          mode: "pointInPolygon",
          leftPoint: "pt",
          rightPolygon: "poly",
          h3Res: 7,
        }).sortBy("id"),
      )
      .collect();
    assert.deepEqual(pip.col("id").toArray(), [1, 2]);

    // 4. nearestNeighbors k=1 (auto-inherits right uniqueKeys -> id_r, or explicit tieBreak)
    const nn = await conn
      .attach(
        nearestNeighbors(validPlaces, validPlaces, {
          leftKey: "id",
          k: 1,
          leftLon: "lon",
          leftLat: "lat",
          rightLon: "lon",
          rightLat: "lat",
          maxDistanceM: 2_000,
          suffix: "_r",
          tieBreak: ["id_r"],
        }).sortBy("id"),
      )
      .collect();
    assert.deepEqual([...nn.rows()].map((r) => `${r.id}:${r.id_r}`), ["1:1", "2:2", "3:3"]);

    // 5. Fanout-safe geoCrosswalk
    const cw = await conn
      .attach(
        geoCrosswalk(validPlaces, xwalk, {
          sourceKey: "id",
          targetKey: "zip",
          weightCol: "w",
          additiveCols: ["val"],
        }).sortBy("zip"),
      )
      .collect();
    assert.deepEqual(cw.col("zip").toArray(), ["94103", "94107"]);
    assert.ok(Math.abs(Number(cw.col("val").get(0)) - 100) < 1e-9); // 100*0.6 + 80*0.5
    assert.ok(Math.abs(Number(cw.col("val").get(1)) - 40) < 1e-9);

    // 6. Getis-Ord G_i* hotspot cluster detection
    const hotspots = await conn
      .attach(hotspotsGetisOrd(cells, { h3Col: "h3", valueCol: "metric", kRing: 1 }))
      .collect();
    assert.ok(hotspots.numRows > 10);
    const center = [...hotspots.rows()].find((r) => r.h3 === SF_H3_BIGINT);
    assert.ok(center, "expected focal cell in hotspot output");
    assert.ok(Number(center["gi_z"]) > 1.96, `expected focal cell gi_z > 1.96, got ${String(center["gi_z"])}`);
    assert.ok(center["hotspot_class"] === "hot_95" || center["hotspot_class"] === "hot_99");

    // 7. mvtTileQuery (bare + named properties) returning valid MVT protobuf bytes
    // aggFn.MVTEncode validates against the catalog's server function list (§3.1 rule 8).
    const mvtTables = [
      {
        database: GEO_SUB_DB,
        table: "places",
        engine: "MergeTree",
        sortingKey: ["id"],
        primaryKey: ["id"],
        columns: [
          { name: "id", position: 1, typeText: "UInt32", dtype: { kind: "int" as const, bits: 32 as const, signed: false }, keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: {} },
          { name: "name", position: 2, typeText: "String", dtype: { kind: "string" as const }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
          { name: "lon", position: 3, typeText: "Float64", dtype: { kind: "float" as const, bits: 64 as const }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
          { name: "lat", position: 4, typeText: "Float64", dtype: { kind: "float" as const, bits: 64 as const }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
          { name: "pt", position: 5, typeText: "Point", dtype: { kind: "geo" as const, geo: "Point" as const }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
          { name: "val", position: 6, typeText: "Float64", dtype: { kind: "float" as const, bits: 64 as const }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
        ],
        constraints: [],
        roles: { inferred: {}, annotated: {} },
      },
    ];
    const mvtCat = catalog({
      snapshotVersion: "0.5",
      serverVersion: "26.8.51.4",
      pulledAt: "2027-01-01T00:00:00Z",
      catalogVersion: versionOf(mvtTables),
      tables: mvtTables,
      dictionaries: [],
      functions: { scalar: [], aggregate: [build.fnName("MVTEncode")], combinators: [] },
    }) as unknown as { table(name: string): typeof places };
    const mvtPlaces = mvtCat.table(`${GEO_SUB_DB}.places`).filter((r) => guardCoords(r.lon, r.lat));

    const mvtBare = await conn
      .attach(
        mvtTileQuery(mvtPlaces, {
          lonCol: "lon",
          latCol: "lat",
          zoom: 12,
          x: 655,
          y: 1583,
          layerName: "places",
        }),
      )
      .collect();
    const bareBytes = mvtBare.col("tile").getBytes(0);
    assert.ok(bareBytes instanceof Uint8Array && bareBytes.byteLength > 10);
    assert.equal(bareBytes[0], 0x1a, "MVT protobuf layer field 3 length-delimited tag must be 0x1a");
    assert.ok(new TextDecoder("ascii").decode(bareBytes).includes("places"), "MVT bytes must contain layer name");

    const mvtProps = await conn
      .attach(
        mvtTileQuery(mvtPlaces, {
          lonCol: "lon",
          latCol: "lat",
          zoom: 12,
          x: 655,
          y: 1583,
          layerName: "places_props",
          properties: [
            { name: "id", col: "id", typeText: "UInt32" },
            { name: "name", col: "name", typeText: "String" },
          ],
        }),
      )
      .collect();
    const propBytes = mvtProps.col("tile").getBytes(0);
    assert.ok(propBytes instanceof Uint8Array && propBytes.byteLength > bareBytes.byteLength);
    assert.equal(propBytes[0], 0x1a);
    const asciiProps = new TextDecoder("latin1").decode(propBytes);
    assert.ok(asciiProps.includes("places_props"));
    assert.ok(asciiProps.includes("sf_center"));
    assert.ok(!asciiProps.includes("nyc"), "out-of-tile point must be filtered/clipped");
  } finally {
    await conn.disconnect();
  }
});
