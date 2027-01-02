// Closed, L9/safe-mode compliant geospatial & Uber H3 IR ops, SQL lowering, and local evaluation (ADR 0258, #782).
// Every coordinate helper takes canonical `(lon, lat)` order and lowers safely across ClickHouse versions.

import type { GeoKind, GeoOp, H3ContainmentMode } from "../spec/contracts.ts";
import { fail } from "./errors.ts";
import { BOOL, FLOAT, arrayOf, t, type RType } from "./types.ts";

export type { GeoOp };

export const GEO_OP_NAMES: readonly GeoOp[] = [
  "point", "lon", "lat",
  "toH3", "h3IsValid", "h3Res", "h3Parent", "h3Children", "h3KRing",
  "h3Distance", "h3AreaM2", "h3ToGeo", "h3ToBoundary", "h3IsPentagon",
  "h3Line", "h3PointDistM", "h3ToString", "stringToH3", "h3PolygonToCells",
  "geohashEncode", "geohashDecode", "geohashesInBox",
  "distanceM", "greatCircleM", "greatCircleAngle", "haversineM",
  "pointInPolygon", "polygonAreaCartesian", "polygonsIntersectionCartesian", "polygonsUnionCartesian",
  "wkb", "wkt",
  "readWktPoint", "readWktRing", "readWktLineString", "readWktPolygon", "readWktMultiPolygon",
  "readWkbPoint", "readWkbRing", "readWkbLineString", "readWkbPolygon", "readWkbMultiPolygon",
  "mvtBbox", "mvtEncodeGeom",
];

const GEO_OP_SET = /* @__PURE__ */ new Set<string>(GEO_OP_NAMES);
export const isGeoOp = (name: string): name is GeoOp => GEO_OP_SET.has(name);

export const H3_CONTAINMENT_CODES: Readonly<Record<H3ContainmentMode, number>> = /* @__PURE__ */ Object.freeze({
  center: 0,
  full: 1,
  overlap: 2,
  overlap_bbox: 3,
});

export type GeoArgKind = "num" | "int" | "h3" | "str" | "bool" | "point" | "poly" | "ringOrPoly" | "geo";

export interface GeoOpSpec {
  readonly minArgs: number;
  readonly maxArgs: number;
  readonly argKinds: readonly GeoArgKind[];
  readonly ret: RType;
  readonly uint8Bool?: true;
}

const POINT_RT = t.Point.rt;
const RING_RT = t.Ring.rt;
const LINESTRING_RT = t.LineString.rt;
const POLYGON_RT = t.Polygon.rt;
const MULTIPOLYGON_RT = t.MultiPolygon.rt;
const GEOMETRY_RT = t.Geometry.rt;
const H3_RT = t.H3Index.rt;
const H3_ARR_RT = /* @__PURE__ */ arrayOf(H3_RT);
const STR_RT = t.String.rt;
const STR_ARR_RT = /* @__PURE__ */ arrayOf(STR_RT);
const UINT8_RT = t.UInt8.rt;
const INT64_RT = t.Int64.rt;

export const GEO_OPS: Readonly<Record<GeoOp, GeoOpSpec>> = /* @__PURE__ */ Object.freeze({
  point: { minArgs: 2, maxArgs: 2, argKinds: ["num", "num"], ret: POINT_RT },
  lon: { minArgs: 1, maxArgs: 1, argKinds: ["point"], ret: FLOAT },
  lat: { minArgs: 1, maxArgs: 1, argKinds: ["point"], ret: FLOAT },
  toH3: { minArgs: 3, maxArgs: 3, argKinds: ["num", "num", "int"], ret: H3_RT },
  h3IsValid: { minArgs: 1, maxArgs: 1, argKinds: ["h3"], ret: BOOL, uint8Bool: true },
  h3Res: { minArgs: 1, maxArgs: 1, argKinds: ["h3"], ret: UINT8_RT },
  h3Parent: { minArgs: 2, maxArgs: 2, argKinds: ["h3", "int"], ret: H3_RT },
  h3Children: { minArgs: 2, maxArgs: 2, argKinds: ["h3", "int"], ret: H3_ARR_RT },
  h3KRing: { minArgs: 2, maxArgs: 2, argKinds: ["h3", "int"], ret: H3_ARR_RT },
  h3Distance: { minArgs: 2, maxArgs: 2, argKinds: ["h3", "h3"], ret: INT64_RT },
  h3AreaM2: { minArgs: 1, maxArgs: 1, argKinds: ["h3"], ret: FLOAT },
  h3ToGeo: { minArgs: 1, maxArgs: 1, argKinds: ["h3"], ret: POINT_RT },
  h3ToBoundary: { minArgs: 1, maxArgs: 1, argKinds: ["h3"], ret: RING_RT },
  h3IsPentagon: { minArgs: 1, maxArgs: 1, argKinds: ["h3"], ret: BOOL, uint8Bool: true },
  h3Line: { minArgs: 2, maxArgs: 2, argKinds: ["h3", "h3"], ret: H3_ARR_RT },
  h3PointDistM: { minArgs: 4, maxArgs: 4, argKinds: ["num", "num", "num", "num"], ret: FLOAT },
  h3ToString: { minArgs: 1, maxArgs: 1, argKinds: ["h3"], ret: STR_RT },
  stringToH3: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: H3_RT },
  h3PolygonToCells: { minArgs: 2, maxArgs: 3, argKinds: ["ringOrPoly", "int", "int"], ret: H3_ARR_RT },
  geohashEncode: { minArgs: 2, maxArgs: 3, argKinds: ["num", "num", "int"], ret: STR_RT },
  geohashDecode: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: POINT_RT },
  geohashesInBox: { minArgs: 5, maxArgs: 5, argKinds: ["num", "num", "num", "num", "int"], ret: STR_ARR_RT },
  distanceM: { minArgs: 4, maxArgs: 4, argKinds: ["num", "num", "num", "num"], ret: FLOAT },
  greatCircleM: { minArgs: 4, maxArgs: 4, argKinds: ["num", "num", "num", "num"], ret: FLOAT },
  greatCircleAngle: { minArgs: 4, maxArgs: 4, argKinds: ["num", "num", "num", "num"], ret: FLOAT },
  haversineM: { minArgs: 4, maxArgs: 4, argKinds: ["num", "num", "num", "num"], ret: FLOAT },
  pointInPolygon: { minArgs: 2, maxArgs: 2, argKinds: ["point", "ringOrPoly"], ret: BOOL, uint8Bool: true },
  polygonAreaCartesian: { minArgs: 1, maxArgs: 1, argKinds: ["ringOrPoly"], ret: FLOAT },
  polygonsIntersectionCartesian: { minArgs: 2, maxArgs: 2, argKinds: ["poly", "poly"], ret: MULTIPOLYGON_RT },
  polygonsUnionCartesian: { minArgs: 2, maxArgs: 2, argKinds: ["poly", "poly"], ret: MULTIPOLYGON_RT },
  wkb: { minArgs: 1, maxArgs: 1, argKinds: ["geo"], ret: STR_RT },
  wkt: { minArgs: 1, maxArgs: 1, argKinds: ["geo"], ret: STR_RT },
  readWktPoint: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: POINT_RT },
  readWktRing: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: RING_RT },
  readWktLineString: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: LINESTRING_RT },
  readWktPolygon: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: POLYGON_RT },
  readWktMultiPolygon: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: MULTIPOLYGON_RT },
  readWkbPoint: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: POINT_RT },
  readWkbRing: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: RING_RT },
  readWkbLineString: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: LINESTRING_RT },
  readWkbPolygon: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: POLYGON_RT },
  readWkbMultiPolygon: { minArgs: 1, maxArgs: 1, argKinds: ["str"], ret: MULTIPOLYGON_RT },
  mvtBbox: { minArgs: 3, maxArgs: 3, argKinds: ["int", "int", "int"], ret: POLYGON_RT },
  mvtEncodeGeom: { minArgs: 4, maxArgs: 7, argKinds: ["geo", "int", "int", "int", "int", "int", "bool"], ret: GEOMETRY_RT },
});

/** Validate a bound argument `RType` against an expected `GeoArgKind` (returns error string or undefined). */
export function checkGeoArgRt(rt: RType, expected: GeoArgKind): string | undefined {
  if (rt.kind === "any") return undefined;
  switch (expected) {
    case "num":
      return rt.kind === "int" || rt.kind === "float" || rt.kind === "decimal" ? undefined : `expected numeric expression, got ${rt.text || rt.kind}`;
    case "int":
      return rt.kind === "int" ? undefined : `expected integer expression, got ${rt.text || rt.kind}`;
    case "h3":
      return rt.kind === "h3" || (rt.kind === "int" && rt.bits === 64 && !rt.signed)
        ? undefined
        : `expected H3Index (or UInt64), got ${rt.text || rt.kind}`;
    case "str":
      return rt.kind === "string" || rt.kind === "enum" ? undefined : `expected String expression, got ${rt.text || rt.kind}`;
    case "bool":
      return rt.kind === "bool" ? undefined : `expected Bool expression, got ${rt.text || rt.kind}`;
    case "point":
      return rt.kind === "geo" && rt.geo === "Point" ? undefined : `expected Point expression, got ${rt.text || rt.kind}`;
    case "poly":
      return rt.kind === "geo" && (rt.geo === "Polygon" || rt.geo === "MultiPolygon")
        ? undefined
        : `expected Polygon or MultiPolygon expression, got ${rt.text || rt.kind}`;
    case "ringOrPoly":
      return rt.kind === "geo" && (rt.geo === "Ring" || rt.geo === "Polygon" || rt.geo === "MultiPolygon")
        ? undefined
        : `expected Ring, Polygon, or MultiPolygon expression, got ${rt.text || rt.kind}`;
    case "geo":
      return rt.kind === "geo" ? undefined : `expected native geo expression, got ${rt.text || rt.kind}`;
  }
}

/** True for geo ops whose ClickHouse return type is a non-nullable native geo value (`Point`, `Polygon`, etc.). */
export const geoRejectsNullable = (op: GeoOp): boolean => GEO_OPS[op].ret.kind === "geo" && op !== "h3ToBoundary";

/** Valid resolution-0 H3 cell (`geoToH3(0.0, 0.0, 0)`) used inside vectorized ClickHouse `if(...)` guards to prevent Code 117 on NULL/0 rows. */
const H3_GUARD_SENTINEL = "578536630256664575";

/** Emit verified ClickHouse SQL for a closed `{ kind: "geo" }` IR node (L9 & JIT-safe across 26.8 & 26.12). */
export function emitGeoSql<F>(
  op: GeoOp,
  args: readonly F[],
  nullableArgs?: readonly boolean[],
): { readonly sql: readonly (string | F)[]; readonly uint8Bool?: true } {
  const [a0, a1, a2, a3, a4, a5, a6] = args;
  const anyNull = Boolean(nullableArgs?.some(Boolean));
  switch (op) {
    case "point":
      return { sql: ["CAST((toFloat64(", a0!, "), toFloat64(", a1!, ")) AS Point)"] };
    case "lon":
      return { sql: ["tupleElement(", a0!, ", 1)"] };
    case "lat":
      return { sql: ["tupleElement(", a0!, ", 2)"] };
    case "toH3":
      return {
        sql: [
          "arrayMap(_chdf_p -> if(getSetting('geotoh3_argument_order') = 'lon_lat', geoToH3(_chdf_p.1, _chdf_p.2, _chdf_p.3), geoToH3(_chdf_p.2, _chdf_p.1, _chdf_p.3)), [(toFloat64(",
          a0!,
          "), toFloat64(",
          a1!,
          "), toUInt8(",
          a2!,
          "))])[1]",
        ],
      };
    case "h3IsValid":
      return { sql: ["h3IsValid(toUInt64(", a0!, "))"], uint8Bool: true };
    case "h3Res":
      return { sql: ["h3GetResolution(toUInt64(", a0!, "))"] };
    case "h3Parent":
      return { sql: ["h3ToParent(toUInt64(", a0!, "), toUInt8(", a1!, "))"] };
    case "h3Children":
      if (anyNull) {
        return {
          sql: [
            "arrayMap((_chdf_h, _chdf_r) -> if(isNull(_chdf_h) OR isNull(_chdf_r) OR _chdf_h = 0, CAST([] AS Array(UInt64)), h3ToChildren(if(isNull(_chdf_h) OR _chdf_h = 0, toUInt64(",
            H3_GUARD_SENTINEL,
            "), assumeNotNull(_chdf_h)), toUInt8(if(isNull(_chdf_r), 0, assumeNotNull(_chdf_r))))), [toUInt64(",
            a0!,
            ")], [",
            a1!,
            "])[1]",
          ],
        };
      }
      return { sql: ["h3ToChildren(toUInt64(", a0!, "), toUInt8(", a1!, "))"] };
    case "h3KRing":
      if (anyNull) {
        return {
          sql: [
            "arrayMap((_chdf_h, _chdf_k) -> if(isNull(_chdf_h) OR isNull(_chdf_k) OR _chdf_h = 0, CAST([] AS Array(UInt64)), h3kRing(if(isNull(_chdf_h) OR _chdf_h = 0, toUInt64(",
            H3_GUARD_SENTINEL,
            "), assumeNotNull(_chdf_h)), toUInt16(if(isNull(_chdf_k), 0, assumeNotNull(_chdf_k))))), [toUInt64(",
            a0!,
            ")], [",
            a1!,
            "])[1]",
          ],
        };
      }
      return { sql: ["h3kRing(toUInt64(", a0!, "), toUInt16(", a1!, "))"] };
    case "h3Distance":
      return { sql: ["h3Distance(toUInt64(", a0!, "), toUInt64(", a1!, "))"] };
    case "h3AreaM2":
      return { sql: ["h3CellAreaM2(toUInt64(", a0!, "))"] };
    case "h3ToGeo":
      return {
        sql: [
          "CAST(arrayMap(_chdf_g -> if(getSetting('h3togeo_lon_lat_result_order'), (_chdf_g.1, _chdf_g.2), (_chdf_g.2, _chdf_g.1)), ",
          "[h3ToGeo(toUInt64(", a0!, "))])[1] AS Point)",
        ],
      };
    case "h3ToBoundary":
      if (anyNull) {
        return {
          sql: [
            "arrayMap(_chdf_h -> if(isNull(_chdf_h) OR _chdf_h = 0, CAST([] AS Ring), flipCoordinates(CAST(h3ToGeoBoundary(if(isNull(_chdf_h) OR _chdf_h = 0, toUInt64(",
            H3_GUARD_SENTINEL,
            "), assumeNotNull(_chdf_h))) AS Ring))), [toUInt64(",
            a0!,
            ")])[1]",
          ],
        };
      }
      return { sql: ["flipCoordinates(CAST(h3ToGeoBoundary(toUInt64(", a0!, ")) AS Ring))"] };
    case "h3IsPentagon":
      return { sql: ["h3IsPentagon(toUInt64(", a0!, "))"], uint8Bool: true };
    case "h3Line":
      if (anyNull) {
        return {
          sql: [
            "arrayMap((_chdf_a, _chdf_b) -> if(isNull(_chdf_a) OR isNull(_chdf_b) OR _chdf_a = 0 OR _chdf_b = 0, CAST([] AS Array(UInt64)), h3Line(if(isNull(_chdf_a) OR _chdf_a = 0, toUInt64(",
            H3_GUARD_SENTINEL,
            "), assumeNotNull(_chdf_a)), if(isNull(_chdf_b) OR _chdf_b = 0, toUInt64(",
            H3_GUARD_SENTINEL,
            "), assumeNotNull(_chdf_b)))), [toUInt64(",
            a0!,
            ")], [toUInt64(",
            a1!,
            ")])[1]",
          ],
        };
      }
      return { sql: ["h3Line(toUInt64(", a0!, "), toUInt64(", a1!, "))"] };
    case "h3PointDistM":
      return { sql: ["h3PointDistM(toFloat64(", a1!, "), toFloat64(", a0!, "), toFloat64(", a3!, "), toFloat64(", a2!, "))"] };
    case "h3ToString":
      return { sql: ["h3ToString(toUInt64(", a0!, "))"] };
    case "stringToH3":
      return { sql: ["stringToH3(", a0!, ")"] };
    case "h3PolygonToCells":
      return {
        sql: a2 !== undefined
          ? ["h3PolygonToCellsWithContainment(", a0!, ", toUInt8(", a1!, "), toUInt32(", a2, "))"]
          : ["h3PolygonToCellsWithContainment(", a0!, ", toUInt8(", a1!, "), toUInt32(0))"],
      };
    case "geohashEncode":
      return {
        sql: a2 !== undefined
          ? ["geohashEncode(toFloat64(", a0!, "), toFloat64(", a1!, "), toUInt8(", a2, "))"]
          : ["geohashEncode(toFloat64(", a0!, "), toFloat64(", a1!, "))"],
      };
    case "geohashDecode":
      return { sql: ["CAST(geohashDecode(", a0!, ") AS Point)"] };
    case "geohashesInBox":
      return {
        sql: [
          "geohashesInBox(toFloat64(", a0!, "), toFloat64(", a1!, "), toFloat64(", a2!, "), toFloat64(", a3!, "), toUInt8(", a4!, "))",
        ],
      };
    case "distanceM":
      return { sql: ["geoDistance(toFloat64(", a0!, "), toFloat64(", a1!, "), toFloat64(", a2!, "), toFloat64(", a3!, "))"] };
    case "greatCircleM":
      return { sql: ["greatCircleDistance(toFloat64(", a0!, "), toFloat64(", a1!, "), toFloat64(", a2!, "), toFloat64(", a3!, "))"] };
    case "greatCircleAngle":
      return { sql: ["greatCircleAngle(toFloat64(", a0!, "), toFloat64(", a1!, "), toFloat64(", a2!, "), toFloat64(", a3!, "))"] };
    case "haversineM":
      return {
        sql: [
          "(2.0 * 6371007.180918475 * asin(arrayMap(_chdf_h -> if(_chdf_h > 1.0, 1.0, _chdf_h), [sqrt(pow(sin(radians(toFloat64(", a3!, ") - toFloat64(", a1!, ")) / 2.0), 2) + ",
          "cos(radians(toFloat64(", a1!, "))) * cos(radians(toFloat64(", a3!, "))) * pow(sin(radians(toFloat64(", a2!, ") - toFloat64(", a0!, ")) / 2.0), 2))])[1]))",
        ],
      };
    case "pointInPolygon":
      return { sql: ["pointInPolygon(", a0!, ", ", a1!, ")"], uint8Bool: true };
    case "polygonAreaCartesian":
      return { sql: ["polygonAreaCartesian(", a0!, ")"] };
    case "polygonsIntersectionCartesian":
      return { sql: ["polygonsIntersectionCartesian(", a0!, ", ", a1!, ")"] };
    case "polygonsUnionCartesian":
      return { sql: ["polygonsUnionCartesian(", a0!, ", ", a1!, ")"] };
    case "wkb":
      return { sql: ["wkb(", a0!, ")"] };
    case "wkt":
      return { sql: ["wkt(", a0!, ")"] };
    case "readWktPoint":
      return { sql: ["readWKTPoint(", a0!, ")"] };
    case "readWktRing":
      return { sql: ["readWKTRing(", a0!, ")"] };
    case "readWktLineString":
      return { sql: ["readWKTLineString(", a0!, ")"] };
    case "readWktPolygon":
      return { sql: ["readWKTPolygon(", a0!, ")"] };
    case "readWktMultiPolygon":
      return { sql: ["readWKTMultiPolygon(", a0!, ")"] };
    case "readWkbPoint":
      return { sql: ["readWKBPoint(", a0!, ")"] };
    case "readWkbRing":
      return { sql: ["readWKBRing(", a0!, ")"] };
    case "readWkbLineString":
      return { sql: ["readWKBLineString(", a0!, ")"] };
    case "readWkbPolygon":
      return { sql: ["readWKBPolygon(", a0!, ")"] };
    case "readWkbMultiPolygon":
      return { sql: ["readWKBMultiPolygon(", a0!, ")"] };
    case "mvtBbox":
      return {
        sql: [
          "CAST(arrayMap(_chdf_b -> [[(_chdf_b.1, _chdf_b.2), (_chdf_b.3, _chdf_b.2), (_chdf_b.3, _chdf_b.4), (_chdf_b.1, _chdf_b.4), (_chdf_b.1, _chdf_b.2)]], ",
          "[MVTBoundingBox(toUInt8(", a0!, "), toUInt32(", a1!, "), toUInt32(", a2!, "))])[1] AS Polygon)",
        ],
      };
    case "mvtEncodeGeom": {
      const parts: (string | F)[] = ["MVTEncodeGeom(", a0!, ", toUInt8(", a1!, "), toUInt32(", a2!, "), toUInt32(", a3!, ")"];
      if (a4 !== undefined) parts.push(", toUInt32(", a4, ")");
      if (a5 !== undefined) parts.push(", toUInt32(", a5, ")");
      if (a6 !== undefined) parts.push(", toBool(", a6, ")");
      parts.push(")");
      return { sql: parts };
    }
  }
}

// ---- Pure-JS local execution for portable geo ops (L10) ---------------------

const WGS84_AUTHALIC_R = 6_371_007.180_918_475;
const WGS84_A = 6_378_137.0;
const WGS84_F = 1 / 298.257_223_563;
const WGS84_B = WGS84_A * (1 - WGS84_F);
const DEG2RAD = Math.PI / 180;
const GEOHASH_ALPHABET = "0123456789bcdefghjkmnpqrstuvwxyz";

function toNum(v: unknown): number {
  return typeof v === "bigint" ? Number(v) : Number(v);
}

function haversineRad(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLon = (lon2 - lon1) * DEG2RAD;
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLon / 2);
  const a = s1 * s1 + Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * s2 * s2;
  return 2 * Math.asin(Math.min(1, Math.sqrt(Math.max(0, a))));
}

/** WGS-84 ellipsoidal geodesic distance in meters (Vincenty inverse, matching ClickHouse `geoDistance`). */
function vincentyWgs84M(lon1: number, lat1: number, lon2: number, lat2: number): number {
  if (lon1 === lon2 && lat1 === lat2) return 0;
  const phi1 = lat1 * DEG2RAD;
  const phi2 = lat2 * DEG2RAD;
  const L = (lon2 - lon1) * DEG2RAD;
  const U1 = Math.atan((1 - WGS84_F) * Math.tan(phi1));
  const U2 = Math.atan((1 - WGS84_F) * Math.tan(phi2));
  const sinU1 = Math.sin(U1), cosU1 = Math.cos(U1);
  const sinU2 = Math.sin(U2), cosU2 = Math.cos(U2);
  let lambda = L;
  let sinSigma = 0, cosSigma = 0, sigma = 0, cosSqAlpha = 0, cos2SigmaM = 0;
  let converged = false;
  for (let iter = 0; iter < 100; iter++) {
    const sinLambda = Math.sin(lambda), cosLambda = Math.cos(lambda);
    const t1 = cosU2 * sinLambda;
    const t2 = cosU1 * sinU2 - sinU1 * cosU2 * cosLambda;
    sinSigma = Math.sqrt(t1 * t1 + t2 * t2);
    if (sinSigma === 0) return 0;
    cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLambda;
    sigma = Math.atan2(sinSigma, cosSigma);
    const sinAlpha = (cosU1 * cosU2 * sinLambda) / sinSigma;
    cosSqAlpha = 1 - sinAlpha * sinAlpha;
    cos2SigmaM = cosSqAlpha !== 0 ? cosSigma - (2 * sinU1 * sinU2) / cosSqAlpha : 0;
    const C = (WGS84_F / 16) * cosSqAlpha * (4 + WGS84_F * (4 - 3 * cosSqAlpha));
    const prev = lambda;
    lambda =
      L +
      (1 - C) *
        WGS84_F *
        sinAlpha *
        (sigma + C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));
    if (Math.abs(lambda - prev) < 1e-12) {
      converged = true;
      break;
    }
  }
  if (!converged) return WGS84_AUTHALIC_R * haversineRad(lon1, lat1, lon2, lat2);
  const uSq = (cosSqAlpha * (WGS84_A * WGS84_A - WGS84_B * WGS84_B)) / (WGS84_B * WGS84_B);
  const A = 1 + (uSq / 16384) * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
  const B = (uSq / 1024) * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));
  const deltaSigma =
    B *
    sinSigma *
    (cos2SigmaM +
      (B / 4) *
        (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) -
          (B / 6) * cos2SigmaM * (-3 + 4 * sinSigma * sinSigma) * (-3 + 4 * cos2SigmaM * cos2SigmaM)));
  return WGS84_B * A * (sigma - deltaSigma);
}

function pointInRingLocal(px: number, py: number, ring: readonly (readonly [number, number])[]): boolean {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i]![0], yi = ring[i]![1];
    const xj = ring[j]![0], yj = ring[j]![1];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInPolyLocal(px: number, py: number, poly: readonly (readonly (readonly [number, number])[])[]): boolean {
  if (poly.length === 0 || !pointInRingLocal(px, py, poly[0]!)) return false;
  for (let h = 1; h < poly.length; h++) {
    if (pointInRingLocal(px, py, poly[h]!)) return false;
  }
  return true;
}

function ringAreaLocal(ring: readonly (readonly [number, number])[]): number {
  let sum = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = ring[i]!;
    const [x2, y2] = ring[(i + 1) % n]!;
    sum += (x2 - x1) * (y1 + y2);
  }
  return sum / 2;
}

function polyAreaLocal(poly: readonly (readonly (readonly [number, number])[])[]): number {
  let area = 0;
  for (let h = 0; h < poly.length; h++) area += ringAreaLocal(poly[h]!);
  return area;
}

function isPointTuple(x: unknown): x is readonly [number, number] {
  return Array.isArray(x) && x.length === 2 && typeof x[0] === "number" && typeof x[1] === "number";
}

function encodeGeohashLocal(lon: number, lat: number, precision: number): string {
  const rawPrec = Math.trunc(precision);
  const prec = rawPrec <= 0 ? 12 : Math.min(12, rawPrec);
  let minLon = -180, maxLon = 180, minLat = -90, maxLat = 90;
  let isLon = true, bit = 0, ch = 0, out = "";
  while (out.length < prec) {
    if (isLon) {
      const mid = (minLon + maxLon) / 2;
      if (lon >= mid) { ch |= 1 << (4 - bit); minLon = mid; } else maxLon = mid;
    } else {
      const mid = (minLat + maxLat) / 2;
      if (lat >= mid) { ch |= 1 << (4 - bit); minLat = mid; } else maxLat = mid;
    }
    isLon = !isLon;
    if (++bit === 5) {
      out += GEOHASH_ALPHABET[ch]!;
      bit = 0;
      ch = 0;
    }
  }
  return out;
}

function decodeGeohashLocal(hash: string): readonly [number, number] {
  let minLon = -180, maxLon = 180, minLat = -90, maxLat = 90;
  let isLon = true;
  for (let i = 0; i < hash.length; i++) {
    const idx = GEOHASH_ALPHABET.indexOf(hash[i]!);
    if (idx < 0) break;
    for (let mask = 16; mask > 0; mask >>= 1) {
      if (isLon) {
        const mid = (minLon + maxLon) / 2;
        if (idx & mask) minLon = mid; else maxLon = mid;
      } else {
        const mid = (minLat + maxLat) / 2;
        if (idx & mask) minLat = mid; else maxLat = mid;
      }
      isLon = !isLon;
    }
  }
  return Object.freeze([(minLon + maxLon) / 2, (minLat + maxLat) / 2] as const);
}

function formatWktLocal(geo: GeoKind, v: unknown): string | null {
  const fmtPt = (p: readonly [number, number]): string => `${p[0]} ${p[1]}`;
  const fmtRing = (r: readonly (readonly [number, number])[]): string => `(${r.map(fmtPt).join(",")})`;
  const fmtPoly = (p: readonly (readonly (readonly [number, number])[])[]): string => `(${p.map(fmtRing).join(",")})`;
  if (geo === "Geometry") {
    if (v === null || v === undefined) return null;
    const g = v as { readonly type: Exclude<GeoKind, "Geometry">; readonly coordinates: unknown };
    return formatWktLocal(g.type, g.coordinates);
  }
  switch (geo) {
    case "Point": return `POINT(${fmtPt(v as readonly [number, number])})`;
    case "Ring": {
      const r = v as readonly (readonly [number, number])[];
      return r.length === 0 ? "POLYGON()" : `POLYGON(${fmtRing(r)})`;
    }
    case "LineString": {
      const ls = v as readonly (readonly [number, number])[];
      return ls.length === 0 ? "LINESTRING()" : `LINESTRING${fmtRing(ls)}`;
    }
    case "MultiPoint": {
      const mp = v as readonly (readonly [number, number])[];
      return mp.length === 0 ? "MULTIPOINT()" : `MULTIPOINT${fmtRing(mp)}`;
    }
    case "MultiLineString": {
      const mls = v as readonly (readonly (readonly [number, number])[])[];
      return mls.length === 0 || mls.every((l) => l.length === 0) ? "MULTILINESTRING()" : `MULTILINESTRING${fmtPoly(mls)}`;
    }
    case "Polygon": {
      const poly = v as readonly (readonly (readonly [number, number])[])[];
      return poly.length === 0 || poly.every((r) => r.length === 0) ? "POLYGON()" : `POLYGON${fmtPoly(poly)}`;
    }
    case "MultiPolygon": {
      const mp = v as readonly (readonly (readonly (readonly [number, number])[])[])[];
      return mp.length === 0 ? "MULTIPOLYGON()" : `MULTIPOLYGON(${mp.map(fmtPoly).join(",")})`;
    }
  }
}

/** Evaluate portable `geo.*` ops locally in `LocalFrame`; throws `E-UNSUPPORTED-LOCAL` for H3/Boost/WKB/MVT ops. */
export function evalGeoLocal(op: GeoOp, args: readonly unknown[], argGeoKinds?: readonly (GeoKind | undefined)[]): unknown {
  if (args.some((v) => v === null || v === undefined)) return null;
  switch (op) {
    case "point":
      return Object.freeze([toNum(args[0]), toNum(args[1])] as const);
    case "lon":
      return (args[0] as readonly [number, number])[0];
    case "lat":
      return (args[0] as readonly [number, number])[1];
    case "distanceM":
      return vincentyWgs84M(toNum(args[0]), toNum(args[1]), toNum(args[2]), toNum(args[3]));
    case "haversineM":
    case "greatCircleM":
      return WGS84_AUTHALIC_R * haversineRad(toNum(args[0]), toNum(args[1]), toNum(args[2]), toNum(args[3]));
    case "greatCircleAngle":
      return haversineRad(toNum(args[0]), toNum(args[1]), toNum(args[2]), toNum(args[3])) / DEG2RAD;
    case "pointInPolygon": {
      const [px, py] = args[0] as readonly [number, number];
      const poly = args[1] as readonly unknown[];
      if (poly.length === 0) return false;
      if (isPointTuple(poly[0])) return pointInRingLocal(px, py, poly as readonly (readonly [number, number])[]);
      if (Array.isArray(poly[0]) && poly[0].length > 0 && isPointTuple(poly[0][0])) {
        return pointInPolyLocal(px, py, poly as readonly (readonly (readonly [number, number])[])[]);
      }
      return (poly as readonly (readonly (readonly (readonly [number, number])[])[])[]).some((p) => pointInPolyLocal(px, py, p));
    }
    case "polygonAreaCartesian": {
      const poly = args[0] as readonly unknown[];
      if (poly.length === 0) return 0;
      if (isPointTuple(poly[0])) return ringAreaLocal(poly as readonly (readonly [number, number])[]);
      if (Array.isArray(poly[0]) && poly[0].length > 0 && isPointTuple(poly[0][0])) {
        return polyAreaLocal(poly as readonly (readonly (readonly [number, number])[])[]);
      }
      return (poly as readonly (readonly (readonly (readonly [number, number])[])[])[]).reduce((acc, p) => acc + polyAreaLocal(p), 0);
    }
    case "geohashEncode":
      return encodeGeohashLocal(toNum(args[0]), toNum(args[1]), args[2] !== undefined ? toNum(args[2]) : 12);
    case "geohashDecode":
      return decodeGeohashLocal(String(args[0]));
    case "wkt":
      return formatWktLocal(argGeoKinds?.[0] ?? "Point", args[0]);
    case "readWktPoint": {
      const m = /^\s*POINT\s*\(\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*\)\s*$/i.exec(String(args[0]));
      if (!m) fail("E-VALUE", `readWktPoint(): invalid WKT Point ${JSON.stringify(args[0])}.`);
      return Object.freeze([Number(m[1]), Number(m[2])] as const);
    }
    default:
      fail("E-UNSUPPORTED-LOCAL", `geo.${op}() requires ClickHouse server execution and is not supported in LocalFrame.`, {
        suggestion: "Run this plan against a ClickHouse Connection, or use portable geo ops (point, lon, lat, distanceM, haversineM, pointInPolygon, polygonAreaCartesian, geohashEncode, geohashDecode).",
      });
  }
}
