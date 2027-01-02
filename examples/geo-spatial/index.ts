import { geo, lit, t, tableRef, toLocal } from "@chdf/chdf";
import {
  distanceDecay,
  geoBboxFilter,
  geoCrosswalk,
  guardCoords,
  parseWkb,
  parseWkt,
  safeToH3,
  spatialJoin,
  toWkb,
  toWkt,
} from "@chdf/chdf/geo";
import { readParquet, readParquetMetadata, writeParquet } from "@chdf/chdf/parquet";

// 1. Core Geo types (t.Point, t.Polygon, t.H3Index) & geo.* SQL compilation (100% offline)
const sites = tableRef("analytics", "sites", {
  id: t.String,
  lon: t.Float64,
  lat: t.Float64,
  loc: t.Point,
  zone: t.Polygon,
  h3_cell: t.H3Index,
});

const geoQuery = sites
  .filter((r) => guardCoords(r.lon, r.lat))
  .select((r) => ({
    id: r.id,
    h3: safeToH3(r.lon, r.lat, 7),
    inside: geo.pointInPolygon(r.loc, r.zone),
    children_count: geo.h3Children(r.h3_cell, 8).arr.len(),
    dist_m: geo.haversineM(r.lon, r.lat, -122.4194, 37.7749),
    decay_w: distanceDecay(geo.haversineM(r.lon, r.lat, -122.4194, 37.7749), {
      kind: "exponential",
      scale: 5000,
    }),
  }));
console.log(geoQuery.sql().format());

// 2. Local spatial join & fanout-safe M:N geoCrosswalk (0 server, 0 Wasm)
const pickups = toLocal([
  { id: "p1", lon: -122.4194, lat: 37.7749 },
  { id: "p2", lon: -122.4089, lat: 37.7855 },
]);
const hubs = toLocal([
  { hub_id: "sf_civic", lon: -122.4192, lat: 37.7793 },
  { hub_id: "sf_soma", lon: -122.4058, lat: 37.7813 },
]);
const matched = spatialJoin(pickups, hubs, {
  leftLon: "lon",
  leftLat: "lat",
  rightLon: "lon",
  rightLat: "lat",
  maxDistanceM: 1200,
  suffix: "_hub",
}).collect();
console.log(`spatialJoin matched ${matched.numRows} row(s)`);

const crosswalked = geoCrosswalk(
  toLocal([{ tract: "t1", pop: 1000, rate: 0.2 }]),
  toLocal([
    { tract: "t1", zip: "94103", w: 0.6 },
    { tract: "t1", zip: "94107", w: 0.4 },
  ]),
  { sourceKey: "tract", targetKey: "zip", weightCol: "w", additiveCols: ["pop"], ratioCols: ["rate"] },
)
  .sortBy("zip")
  .collect();
crosswalked.show();

// 3. Pure-JS WKB/EWKB/WKT codecs + GeoParquet 1.1 bbox metadata & row-group pruning
const pt = { type: "Point" as const, coordinates: [-122.4194, 37.7749] as const };
const ewkb = toWkb(pt, { srid: 4326 });
const decodedWkb = parseWkb(ewkb);
const decodedWkt = parseWkt(toWkt(pt));
console.log(`WKB SRID=${decodedWkb.srid}, WKT type=${decodedWkt.type}`);

const pqBytes = writeParquet(
  [
    {
      id: 1,
      city: "San Francisco",
      geometry: ewkb,
      bbox: { xmin: -122.5, ymin: 37.7, xmax: -122.4, ymax: 37.8 },
    },
    {
      id: 2,
      city: "New York",
      geometry: toWkb({ type: "Point" as const, coordinates: [-74.006, 40.7128] as const }, { srid: 4326 }),
      bbox: { xmin: -74.1, ymin: 40.6, xmax: -73.9, ymax: 40.8 },
    },
  ],
  {
    rowGroupSize: 1,
    binaryColumns: ["geometry"],
    geo: {
      version: "1.1.0",
      primaryColumn: "geometry",
      columns: {
        geometry: {
          encoding: "WKB",
          geometryTypes: ["Point"],
          covering: {
            bbox: {
              xmin: ["bbox", "xmin"],
              ymin: ["bbox", "ymin"],
              xmax: ["bbox", "xmax"],
              ymax: ["bbox", "ymax"],
            },
          },
        },
      },
    },
  },
);

const pqMeta = await readParquetMetadata(pqBytes);
const pruned = await readParquet(pqBytes, {
  bbox: [-122.6, 37.6, -122.3, 37.9],
});
console.log(`GeoParquet version=${pqMeta.geo?.version}, pruned rows=${pruned.numRows}`);
console.log(JSON.stringify(geoBboxFilter([-122.6, 37.6, -122.3, 37.9], { bboxColumn: "bbox" })));
void lit;
