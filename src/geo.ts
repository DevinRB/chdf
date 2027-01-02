// High-level spatial analytics, GIS workflows, MVT vector tiles, and pure-JS WKB/EWKB/WKT/GeoJSON codecs
// (`@chdf/chdf/geo`, ADR 0260, #783).
//
// Zero runtime dependencies, zero `node:*`, zero Arrow/Flechette, zero `hyparquet` imports.
// Codecs and Slippy Map math are 100% pure synchronous (`L10`).
// Query builders emit pure core / closed `geo.*` IR (`L9` safe except `mvtTileQuery` which calls
// ClickHouse's `MVTEncode` parametric aggregate via `aggCall`).

import type {
  AnyFrame,
  ColType,
  DynamicSchema,
  Expr,
  Frame,
  GeoGeometryValue,
  GeoKind,
  GeoPoint,
  LocalFrame,
  Measure,
  TBool,
  TFloat,
  TH3Index,
  TStr,
  TypeSpecs,
} from "../spec/contracts.ts";
import { ident } from "./classify.ts";
import { fail } from "./errors.ts";
import {
  Ex,
  ascSpec,
  count as countImpl,
  geo as geoImpl,
  law as lawImpl,
  literal,
  ranking,
  serverCall,
  when as whenImpl,
} from "./expr.ts";
import { Fr } from "./frame.ts";
import { parseTypeSpec } from "./load.ts";
import { ANY, t as tImpl } from "./types.ts";

const t = tImpl as unknown as TypeSpecs;
const lit = literal as unknown as (value: unknown, spec: unknown) => any;
const geo = geoImpl as unknown as typeof import("../spec/contracts.ts").geo;
const law = lawImpl as unknown as typeof import("../spec/contracts.ts").law;
const when = whenImpl as unknown as (cond: unknown, thenVal: unknown, elseVal: unknown) => any;
const count = countImpl as unknown as () => unknown;
const rowNumber = (opts?: unknown): unknown => ranking("rowNumber", opts);
const rank = (opts?: unknown): unknown => ranking("rank", opts);
const asc = ascSpec as unknown as (col: string) => unknown;

type AnyExpr = any;
type DynFrame = Record<string, any>;
type DualFrame = AnyFrame | LocalFrame<any>;

// ---- Shared Constants & Helpers ---------------------------------------------

/** Average H3 hexagon edge length in meters by resolution `0..15`. */
const H3_AVG_EDGE_M: readonly number[] = Object.freeze([
  1_107_712.591, 418_676.005, 158_244.655, 59_810.857, 22_606.379,
  8_544.408, 3_229.482, 1_220.629, 461.354, 174.375, 65.907, 24.910, 9.415,
  3.559, 1.345, 0.509,
]);

/** Conservative minimum-reach ratio vs average H3 edge near icosahedron pentagons (empirically `< 0.805`). */
const H3_PENTAGON_MIN_FACTOR = 0.75;
const MAX_AUTO_KRING = 20;

const MAX_MERCATOR_LAT = 85.05112877980659;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const EARTH_METERS_PER_DEG_LAT = 111_319.490_793;

const isLocalFrameLike = (f: unknown): boolean =>
  f !== null && typeof f === "object" && !(f instanceof Fr) && typeof (f as { collect?: unknown }).collect === "function";

const isExprLike = (v: unknown): boolean =>
  v !== null && typeof v === "object" && ("expr" in v || "node" in v || typeof (v as { eq?: unknown }).eq === "function");

const rowCol = (r: Record<string, AnyExpr>, name: string): AnyExpr =>
  r[name] ?? new Ex(Object.freeze({ kind: "col", name }), "row", ANY);

const sideCol = (r: Record<string, AnyExpr>, name: string, side: "left" | "right"): AnyExpr =>
  r[name] ?? new Ex(Object.freeze({ kind: "col", name, side }), "row", ANY);

function asNumExpr(v: number | AnyExpr, label: string): AnyExpr {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) fail("E-TYPE", `${label} must be a finite number, got ${String(v)}.`);
    return lit(v, t.Float64);
  }
  if (isExprLike(v)) return v;
  fail("E-TYPE", `${label} must be a numeric expression or finite number.`);
}

function chooseH3Res(maxDistanceM: number): number {
  for (let res = H3_AVG_EDGE_M.length - 1; res >= 0; res--) {
    if (H3_AVG_EDGE_M[res]! * H3_PENTAGON_MIN_FACTOR >= maxDistanceM) return res;
  }
  return 0;
}

function chooseKRing(maxDistanceM: number, h3Res: number): number {
  if (!Number.isInteger(h3Res) || h3Res < 0 || h3Res >= H3_AVG_EDGE_M.length) {
    fail("E-VALUE", `spatialJoin() h3Res must be an integer in [0, 15], got ${String(h3Res)}.`);
  }
  const safeEdge = H3_AVG_EDGE_M[h3Res]! * H3_PENTAGON_MIN_FACTOR;
  const required = Math.max(1, Math.ceil(maxDistanceM / safeEdge));
  if (required > MAX_AUTO_KRING) {
    const suggestedRes = chooseH3Res(maxDistanceM);
    fail(
      "E-VALUE",
      `spatialJoin() at h3Res=${h3Res} with maxDistanceM=${maxDistanceM} requires kRing=${required} (exceeds automatic safety limit ${MAX_AUTO_KRING}).`,
      {
        suggestion: `Use a coarser h3Res (e.g. h3Res: ${suggestedRes}), pass an explicit kRing: ${required}, or use strategy: "grid".`,
      },
    );
  }
  return required;
}

function hasCol(frame: DynFrame, col: string): boolean {
  try {
    const info = typeof frame.info === "function" ? frame.info() : undefined;
    if (info && Array.isArray(info.fields)) {
      return info.fields.some((c: { readonly name?: string }) => c.name === col);
    }
  } catch {
    // Untyped frame without static columns; fall through cleanly.
  }
  return false;
}

function makeTempCol(base: string, ...sources: readonly (DynFrame | string | undefined)[]): string {
  const reserved = new Set<string>();
  const frames: DynFrame[] = [];
  for (const s of sources) {
    if (typeof s === "string") reserved.add(s);
    else if (s) frames.push(s);
  }
  let name = base;
  let i = 0;
  while (reserved.has(name) || frames.some((f) => hasCol(f, name))) {
    name = `${base}_${++i}`;
  }
  return name;
}

function suffixCol(name: string, suffix: string, left: DynFrame, knownLeftCols?: readonly string[]): string {
  return hasCol(left, name) || Boolean(knownLeftCols?.includes(name)) ? `${name}${suffix}` : name;
}

// ---- 1. Hygiene & H3 Index Helpers ------------------------------------------

/**
 * Boolean row guard ensuring `(lon, lat)` are both finite and within WGS 84 bounds
 * (`lon ∈ [-180, 180]`, `lat ∈ [-90, 90]`). Always returns non-nullable `Bool` (`NULL` → `false`).
 */
export function guardCoords(lon: AnyExpr, lat: AnyExpr): Expr<TBool, false> {
  const lonF = lon.cast(t.Float64);
  const latF = lat.cast(t.Float64);
  return lonF
    .isFinite()
    .and(latF.isFinite())
    .and(lonF.ge(-180))
    .and(lonF.le(180))
    .and(latF.ge(-90))
    .and(latF.le(90))
    .fillNull(false) as unknown as Expr<TBool, false>;
}

/** Boolean row guard checking `geo.h3IsValid(cell)`. */
export function guardH3(cell: AnyExpr): Expr<TBool, false> {
  return geo.h3IsValid(cell as never) as unknown as Expr<TBool, false>;
}

/**
 * Convert `(lon, lat)` to a branded `Nullable(H3Index)` at resolution `res`,
 * returning `NULL` instead of aborting the query when coordinates are invalid or non-finite.
 */
export function safeToH3(lon: AnyExpr, lat: AnyExpr, res: number | AnyExpr): Expr<TH3Index, true> {
  const valid = guardCoords(lon, lat);
  const resExpr = typeof res === "number" ? lit(res, t.UInt8) : res;
  const h3Expr = geo.toH3(lon as never, lat as never, resExpr as never);
  return when(valid, h3Expr, lit(null, t.Nullable(t.H3Index))) as unknown as Expr<TH3Index, true>;
}

/** Cast a `UInt64`, `bigint`, safe integer `number`, or hex `String` expression/literal into branded `Expr<TH3Index>`. */
export function h3Index(cell: string | bigint | number | AnyExpr): Expr<TH3Index, false> {
  if (typeof cell === "string") {
    return geo.stringToH3(lit(cell, t.String) as never) as unknown as Expr<TH3Index, false>;
  }
  if (typeof cell === "bigint") {
    if (cell < 0n || cell > 0xffff_ffff_ffff_ffffn) {
      fail("E-VALUE", `h3Index() bigint ${cell.toString()} is outside UInt64 range.`);
    }
    return lit(cell, t.H3Index) as unknown as Expr<TH3Index, false>;
  }
  if (typeof cell === "number") {
    if (!Number.isSafeInteger(cell) || cell < 0) {
      fail(
        "E-VALUE",
        `h3Index() numeric literal ${String(cell)} must be a non-negative safe integer; pass a bigint or hex string for 64-bit H3 indices (L5).`,
      );
    }
    return lit(BigInt(cell), t.H3Index) as unknown as Expr<TH3Index, false>;
  }
  const rt = (cell as { readonly rt?: { readonly kind?: string } })?.rt;
  if (rt?.kind === "string") {
    return geo.stringToH3(cell as never) as unknown as Expr<TH3Index, false>;
  }
  if (rt?.kind === "h3") {
    return cell as unknown as Expr<TH3Index, false>;
  }
  return cell.cast(t.H3Index) as unknown as Expr<TH3Index, false>;
}

// ---- 2. Candidate-Pruned Spatial Joins & k-NN -------------------------------

export interface SpatialJoinWithinDistanceOptions {
  readonly mode?: "withinDistance";
  readonly leftLon: string;
  readonly leftLat: string;
  readonly rightLon: string;
  readonly rightLat: string;
  readonly maxDistanceM: number;
  /** H3 indexing resolution for ClickHouse `h3KRing` equi-join prefiltering (auto-chosen when omitted). */
  readonly h3Res?: number;
  /** Override H3 `kRing` radius around each right point. */
  readonly kRing?: number;
  /** Override join pruning strategy (`"h3"` on ClickHouse, `"grid"` on `LocalFrame`). */
  readonly strategy?: "h3" | "grid";
  readonly how?: "inner" | "left";
  readonly suffix?: string;
  readonly distanceCol?: string;
}

export interface SpatialJoinPointInPolygonOptions {
  readonly mode: "pointInPolygon";
  /** Left `Point` column name (alternative to `leftLon`/`leftLat`). */
  readonly leftPoint?: string;
  readonly leftLon?: string;
  readonly leftLat?: string;
  /** Right `Ring`, `Polygon`, or `MultiPolygon` column name. */
  readonly rightPolygon: string;
  /** H3 resolution used to explode `h3PolygonToCells(..., "overlap")` for equi-join prefiltering (default `7`). */
  readonly h3Res?: number;
  readonly how?: "inner" | "left";
  readonly suffix?: string;
}

export type SpatialJoinOptions = SpatialJoinWithinDistanceOptions | SpatialJoinPointInPolygonOptions;

/**
 * Candidate-pruned spatial join supporting both ClickHouse `Frame` (H3 `gridDisk` / `h3PolygonToCells`
 * equi-join prefilter) and `LocalFrame` (latitude-band degree grid prefilter), followed by exact
 * `geo.haversineM()` or `geo.pointInPolygon()` filtering.
 */
export function spatialJoin<L extends DualFrame, R extends DualFrame>(
  left: L,
  right: R,
  options: SpatialJoinOptions,
): L extends LocalFrame<any> ? LocalFrame<DynamicSchema> : Frame<DynamicSchema> {
  const lf = left as unknown as DynFrame;
  const rf = right as unknown as DynFrame;
  const how = options.how ?? "inner";
  const suffix = options.suffix ?? "_r";
  const isLocal = isLocalFrameLike(left) || isLocalFrameLike(right);

  if (options.mode === "pointInPolygon") {
    const hasPt = options.leftPoint !== undefined;
    const hasLonLat = options.leftLon !== undefined && options.leftLat !== undefined;
    if (!hasPt && !hasLonLat) {
      fail("E-TYPE", "spatialJoin(pointInPolygon) requires `leftPoint` or both `leftLon` and `leftLat`.");
    }
    if (isLocal) {
      fail(
        "E-CAPABILITY",
        "spatialJoin(pointInPolygon) uses H3 polygon indexing on ClickHouse; execute against a ClickHouse Connection or filter with geo.pointInPolygon().",
      );
    }
    const h3Res = options.h3Res ?? 7;
    if (!Number.isInteger(h3Res) || h3Res < 0 || h3Res >= H3_AVG_EDGE_M.length) {
      fail("E-VALUE", `spatialJoin(pointInPolygon) h3Res must be an integer in [0, 15], got ${String(options.h3Res)}.`);
    }
    const cellKey = makeTempCol("__chdf_geo_h3", lf, rf, options.leftPoint, options.leftLon, options.leftLat, options.rightPolygon);
    const cellsArr = makeTempCol("__chdf_geo_cells", lf, rf, cellKey, options.leftPoint, options.leftLon, options.leftLat, options.rightPolygon);
    const leftPrep = lf.assign((r: Record<string, AnyExpr>) => {
      const lonExpr = hasPt ? geo.lon(rowCol(r, options.leftPoint!) as never) : rowCol(r, options.leftLon!);
      const latExpr = hasPt ? geo.lat(rowCol(r, options.leftPoint!) as never) : rowCol(r, options.leftLat!);
      return { [cellKey]: geo.toH3(lonExpr as never, latExpr as never, lit(h3Res, t.UInt8) as never) };
    });
    const rightPrep = rf
      .assign((r: Record<string, AnyExpr>) => ({
        [cellsArr]: geo.h3PolygonToCells(rowCol(r, options.rightPolygon) as never, lit(h3Res, t.UInt8) as never, "overlap"),
      }))
      .explode(cellsArr, { as: cellKey })
      .drop(cellsArr);
    const lPtName = hasPt ? options.leftPoint! : undefined;
    const lLonName = hasLonLat ? options.leftLon! : undefined;
    const lLatName = hasLonLat ? options.leftLat! : undefined;
    const joined = leftPrep
      .join(rightPrep, {
        on: [cellKey],
        how,
        suffix,
        expect: "m:m",
        where: (l: Record<string, AnyExpr>, r: Record<string, AnyExpr>) => {
          const ptExpr = lPtName
            ? sideCol(l, lPtName, "left")
            : geo.point(sideCol(l, lLonName!, "left") as never, sideCol(l, lLatName!, "left") as never);
          return geo.pointInPolygon(ptExpr as never, sideCol(r, options.rightPolygon, "right") as never);
        },
      })
      .drop(cellKey);
    return joined as never;
  }

  // mode: "withinDistance"
  const { leftLon, leftLat, rightLon, rightLat, maxDistanceM } = options;
  if (!Number.isFinite(maxDistanceM) || maxDistanceM <= 0) {
    fail("E-TYPE", `spatialJoin() maxDistanceM must be a positive finite number, got ${String(maxDistanceM)}.`);
  }
  const distanceCol = options.distanceCol ?? "distance_m";
  const strategy = options.strategy ?? (isLocal ? "grid" : "h3");
  const knownLeft = [leftLon, leftLat];
  const rLonName = suffixCol(rightLon, suffix, lf, knownLeft);
  const rLatName = suffixCol(rightLat, suffix, lf, knownLeft);

  if (strategy === "h3" && !isLocal) {
    const h3Res = options.h3Res ?? chooseH3Res(maxDistanceM);
    let kRing: number;
    if (options.kRing !== undefined) {
      if (!Number.isInteger(options.kRing) || options.kRing < 0) {
        fail("E-VALUE", `spatialJoin() kRing must be a non-negative integer, got ${String(options.kRing)}.`);
      }
      if (!Number.isInteger(h3Res) || h3Res < 0 || h3Res >= H3_AVG_EDGE_M.length) {
        fail("E-VALUE", `spatialJoin() h3Res must be an integer in [0, 15], got ${String(h3Res)}.`);
      }
      kRing = options.kRing;
    } else {
      kRing = chooseKRing(maxDistanceM, h3Res);
    }
    const cellKey = makeTempCol("__chdf_geo_h3", lf, rf, leftLon, leftLat, rightLon, rightLat, distanceCol);
    const ringArr = makeTempCol("__chdf_geo_ring", lf, rf, cellKey, leftLon, leftLat, rightLon, rightLat, distanceCol);
    const leftPrep = lf.assign((r: Record<string, AnyExpr>) => ({
      [cellKey]: geo.toH3(rowCol(r, leftLon) as never, rowCol(r, leftLat) as never, lit(h3Res, t.UInt8) as never),
    }));
    const rightPrep = rf
      .assign((r: Record<string, AnyExpr>) => ({
        [ringArr]: geo.h3KRing(
          geo.toH3(rowCol(r, rightLon) as never, rowCol(r, rightLat) as never, lit(h3Res, t.UInt8) as never),
          lit(kRing, t.UInt16) as never,
        ),
      }))
      .explode(ringArr, { as: cellKey })
      .drop(ringArr);
    const lLonRef = leftLon;
    const lLatRef = leftLat;
    const rLonRef = suffixCol(rightLon, suffix, leftPrep, knownLeft);
    const rLatRef = suffixCol(rightLat, suffix, leftPrep, knownLeft);
    const joined = leftPrep
      .join(rightPrep, {
        on: [cellKey],
        how,
        suffix,
        expect: "m:m",
        where: (l: Record<string, AnyExpr>, r: Record<string, AnyExpr>) =>
          geo
            .haversineM(
              sideCol(l, lLonRef, "left") as never,
              sideCol(l, lLatRef, "left") as never,
              sideCol(r, rightLon, "right") as never,
              sideCol(r, rightLat, "right") as never,
            )
            .le(maxDistanceM),
      })
      .assign((r: Record<string, AnyExpr>) => ({
        [distanceCol]: geo.haversineM(
          rowCol(r, lLonRef) as never,
          rowCol(r, lLatRef) as never,
          rowCol(r, rLonRef) as never,
          rowCol(r, rLatRef) as never,
        ),
      }))
      .drop(cellKey);
    return joined as never;
  }

  // Portable latitude-band degree grid prefilter (works identically on LocalFrame & ClickHouse).
  // Expanding 3 latitude bands `[b-1, b, b+1]` handles poles and antimeridian with zero false negatives.
  const cellLatDeg = Math.max(1e-6, maxDistanceM / EARTH_METERS_PER_DEG_LAT);
  const bucketKey = makeTempCol("__chdf_geo_latb", lf, rf, leftLon, leftLat, rightLon, rightLat, distanceCol);
  const bandsKey = makeTempCol("__chdf_geo_latbands", lf, rf, bucketKey, leftLon, leftLat, rightLon, rightLat, distanceCol);
  const offsets = lit([-1n, 0n, 1n], t.Array(t.Int64)) as unknown as DynFrame;
  const leftPrep = lf.assign((r: Record<string, AnyExpr>) => ({
    [bucketKey]: rowCol(r, leftLat).cast(t.Float64).div(cellLatDeg).floor().cast(t.Int64),
  }));
  const rightPrep = rf
    .assign((r: Record<string, AnyExpr>) => {
      const b = rowCol(r, rightLat).cast(t.Float64).div(cellLatDeg).floor().cast(t.Int64);
      return { [bandsKey]: offsets.arr.map((d: AnyExpr) => b.add(d)) };
    })
    .explode(bandsKey, { as: bucketKey })
    .drop(bandsKey);
  const joined = leftPrep
    .join(rightPrep, {
      on: [bucketKey],
      how,
      suffix,
      expect: "m:m",
      where: (l: Record<string, AnyExpr>, r: Record<string, AnyExpr>) =>
        geo
          .haversineM(
            sideCol(l, leftLon, "left") as never,
            sideCol(l, leftLat, "left") as never,
            sideCol(r, rightLon, "right") as never,
            sideCol(r, rightLat, "right") as never,
          )
          .le(maxDistanceM),
    })
    .assign((r: Record<string, AnyExpr>) => ({
      [distanceCol]: geo.haversineM(
        rowCol(r, leftLon) as never,
        rowCol(r, leftLat) as never,
        rowCol(r, rLonName) as never,
        rowCol(r, rLatName) as never,
      ),
    }))
    .drop(bucketKey);
  return joined as never;
}

export interface NearestNeighborsOptions extends SpatialJoinWithinDistanceOptions {
  /** Key column(s) identifying each left-hand entity for top-`k` ranking. */
  readonly leftKey: string | readonly string[];
  /** Number of nearest right-hand neighbors to keep per `leftKey` (default `1`). */
  readonly k?: number;
  /** Optional tie-breaker column(s) after `distanceCol`. */
  readonly tieBreak?: readonly string[];
  /** Output 1-based rank column name (default `"nn_rank"`). */
  readonly rankCol?: string;
}

/**
 * Candidate-pruned k-nearest-neighbors join: prunes pairs via `spatialJoin()` then ranks per
 * `leftKey` by ascending `distance_m` using `rowNumber()` and keeps `rank <= k`.
 */
export function nearestNeighbors<L extends DualFrame, R extends DualFrame>(
  left: L,
  right: R,
  options: NearestNeighborsOptions,
): L extends LocalFrame<any> ? LocalFrame<DynamicSchema> : Frame<DynamicSchema> {
  const k = options.k ?? 1;
  if (!Number.isSafeInteger(k) || k < 1) {
    fail("E-TYPE", `nearestNeighbors() k must be a positive integer, got ${String(options.k)}.`);
  }
  const byCols = Array.isArray(options.leftKey) ? [...options.leftKey] : [options.leftKey];
  const distanceCol = options.distanceCol ?? "distance_m";
  const rankCol = options.rankCol ?? "nn_rank";
  const suffix = options.suffix ?? "_r";
  let tieBreak = options.tieBreak;
  let provenUniquePair = false;
  if (!tieBreak) {
    try {
      const rRoles = (right as unknown as DynFrame).roles?.()?.roles;
      const eKeys = rRoles?.uniqueKeys === true && Array.isArray(rRoles.entityKeys) ? rRoles.entityKeys : undefined;
      if (eKeys && eKeys.length > 0) {
        tieBreak = eKeys.map((ek: string) => suffixCol(ek, suffix, left as unknown as DynFrame));
        const lRoles = (left as unknown as DynFrame).roles?.()?.roles;
        const lKeys = lRoles?.uniqueKeys === true && Array.isArray(lRoles.entityKeys) ? lRoles.entityKeys : undefined;
        if (lKeys && lKeys.length > 0 && lKeys.every((lk: string) => byCols.includes(lk))) {
          provenUniquePair = true;
        }
      }
    } catch {
      // Untyped or role-less frame.
    }
  }
  const orderBy = [asc(distanceCol), ...(tieBreak ?? []).map((c) => asc(c))];
  let joined = spatialJoin(left, right, { ...options, distanceCol, suffix }) as unknown as DynFrame;
  const useRowNumber = provenUniquePair && Boolean(tieBreak && tieBreak.length > 0 && typeof joined.expect === "function");
  if (useRowNumber) {
    const uniqCols = [...new Set([...byCols, ...tieBreak!])];
    joined = joined.expect(law.unique(...(uniqCols as [string, ...string[]])), { check: true });
  }
  return joined
    .assign(() => ({
      [rankCol]: (useRowNumber ? rowNumber : rank)({ by: byCols, orderBy }),
    }))
    .filter((r: Record<string, AnyExpr>) => rowCol(r, rankCol).le(k)) as never;
}

// ---- 3. Fanout-Safe Areal Interpolation / Crosswalk -------------------------

export interface GeoCrosswalkOptions {
  /** Join key column matching `source` and `crosswalk`. */
  readonly sourceKey: string;
  /** Output geography key column(s) in `crosswalk`. */
  readonly targetKey: string | readonly string[];
  /** Allocation weight column in `crosswalk` (e.g. area overlap fraction or population share). */
  readonly weightCol: string;
  /** Extensive/additive columns aggregated via `SUM(col * weight)`. */
  readonly additiveCols?: readonly string[];
  /** Intensive/rate columns aggregated via `wavg(col, weight)`. */
  readonly ratioCols?: readonly string[];
  readonly how?: "inner" | "left";
  readonly suffix?: string;
}

/**
 * Fanout-safe M:N geographic crosswalk rollup (Wave F8a ADR 0250 `cardinality: "m:n"`).
 * Allocates `additiveCols` with `SUM(col * weight)` and `ratioCols` with weighted average
 * `wavg(col, weight)`, preserving role metadata (`additive` / `nonAdditive`) downstream.
 */
export function geoCrosswalk<S extends DualFrame, C extends DualFrame>(
  source: S,
  crosswalk: C,
  options: GeoCrosswalkOptions,
): S extends LocalFrame<any> ? LocalFrame<DynamicSchema> : Frame<DynamicSchema> {
  const sf = source as unknown as DynFrame;
  const cf = crosswalk as unknown as DynFrame;
  const targetKeys = Array.isArray(options.targetKey) ? [...options.targetKey] : [options.targetKey];
  const additiveCols = options.additiveCols ?? [];
  const ratioCols = options.ratioCols ?? [];
  const how = options.how ?? "inner";
  const suffix = options.suffix ?? "_xw";
  const wCol = options.weightCol === options.sourceKey
    ? options.weightCol
    : suffixCol(options.weightCol, suffix, sf, [options.sourceKey, ...additiveCols, ...ratioCols]);

  const joined = sf.join(cf, {
    on: [options.sourceKey],
    how,
    suffix,
    expect: "m:m",
  });

  const groupKeys = targetKeys.map((k) =>
    k === options.sourceKey ? k : suffixCol(k, suffix, sf, [options.sourceKey, ...additiveCols, ...ratioCols]),
  );
  const out = joined.groupBy(...groupKeys).agg((r: Record<string, AnyExpr>) => {
    const wExpr = rowCol(r, wCol);
    const outObj: Record<string, unknown> = {
      crosswalk_weight_sum: wExpr.sum(),
      crosswalk_source_count: wExpr.count(),
    };
    for (const col of additiveCols) {
      outObj[col] = rowCol(r, col).mul(wExpr).sum();
    }
    for (const col of ratioCols) {
      outObj[col] = rowCol(r, col).wavg(wExpr);
    }
    return outObj;
  });

  const measures: Record<string, Measure> = {
    crosswalk_weight_sum: { kind: "additive" },
    crosswalk_source_count: { kind: "additive" },
  };
  for (const col of additiveCols) measures[col] = { kind: "additive" };
  for (const col of ratioCols) measures[col] = { kind: "nonAdditive" };

  return (typeof out.withRoles === "function" ? out.withRoles({ measures }) : out) as never;
}

// ---- 4. Spatial Econometrics & Hotspots -------------------------------------

export type DistanceDecayOptions =
  | { readonly kind: "exponential"; readonly scale: number }
  | { readonly kind: "gaussian"; readonly scale: number }
  | { readonly kind: "power"; readonly power?: number; readonly minDistance?: number };

/** Composable distance-decay weight expression (`exponential`, `gaussian`, or `power`). */
export function distanceDecay(distance: AnyExpr, options: DistanceDecayOptions): Expr<TFloat, false> {
  if (options.kind === "exponential") {
    if (!Number.isFinite(options.scale) || options.scale <= 0) {
      fail("E-TYPE", "distanceDecay(exponential) requires a positive finite `scale`.");
    }
    return distance.cast(t.Float64).neg().div(options.scale).exp() as unknown as Expr<TFloat, false>;
  }
  if (options.kind === "gaussian") {
    if (!Number.isFinite(options.scale) || options.scale <= 0) {
      fail("E-TYPE", "distanceDecay(gaussian) requires a positive finite `scale`.");
    }
    const z = distance.cast(t.Float64).div(options.scale);
    return z.mul(z).mul(-0.5).exp() as unknown as Expr<TFloat, false>;
  }
  const power = options.power ?? 2;
  const minDist = options.minDistance ?? 1;
  if (!Number.isFinite(power) || power <= 0) fail("E-TYPE", "distanceDecay(power) requires a positive finite `power`.");
  if (!Number.isFinite(minDist) || minDist <= 0) fail("E-TYPE", "distanceDecay(power) requires a positive finite `minDistance`.");
  const clamped = when(distance.lt(minDist), lit(minDist, t.Float64), distance.cast(t.Float64));
  return clamped.pow(-power) as unknown as Expr<TFloat, false>;
}

/** Inverse-distance weight `1 / max(distance, minDistance)^power` (default `power = 2`, `minDistance = 1`). */
export function idwWeight(
  distance: AnyExpr,
  options: { readonly power?: number; readonly minDistance?: number } = {},
): Expr<TFloat, false> {
  return distanceDecay(distance, {
    kind: "power",
    power: options.power ?? 2,
    minDistance: options.minDistance ?? 1,
  });
}

/** Comparable-sale / spatial similarity weight combining `distanceDecay` with an optional quality multiplier. */
export function compWeighting(
  distance: AnyExpr,
  options: DistanceDecayOptions & { readonly quality?: number | AnyExpr } = { kind: "exponential", scale: 1000 },
): Expr<TFloat, false> {
  const base = distanceDecay(distance, options);
  if (options.quality === undefined) return base;
  return base.mul(asNumExpr(options.quality, "compWeighting().quality")) as unknown as Expr<TFloat, false>;
}

export interface SpatialAccessibilityOptions extends SpatialJoinWithinDistanceOptions {
  /** Key column(s) identifying each origin. */
  readonly originKey: string | readonly string[];
  /** Destination mass / opportunity column (defaults to `1` per destination). */
  readonly massCol?: string;
  /** Decay function applied to `distance_m` (default exponential with `scale = maxDistanceM / 3`). */
  readonly decay?: DistanceDecayOptions;
  readonly outputCol?: string;
}

/** Gravity / cumulative-opportunity accessibility score summed over reachable destinations per origin. */
export function spatialAccessibility<O extends DualFrame, D extends DualFrame>(
  origins: O,
  destinations: D,
  options: SpatialAccessibilityOptions,
): O extends LocalFrame<any> ? LocalFrame<DynamicSchema> : Frame<DynamicSchema> {
  const originKeys = Array.isArray(options.originKey) ? [...options.originKey] : [options.originKey];
  const distanceCol = options.distanceCol ?? "distance_m";
  const outputCol = options.outputCol ?? "accessibility";
  const decay = options.decay ?? { kind: "exponential", scale: options.maxDistanceM / 3 };
  const suffix = options.suffix ?? "_dst";
  const massName = options.massCol
    ? suffixCol(options.massCol, suffix, origins as unknown as DynFrame, [...originKeys, options.leftLon, options.leftLat])
    : undefined;
  const joined = spatialJoin(origins, destinations, { ...options, distanceCol, suffix }) as unknown as DynFrame;
  const out = joined.groupBy(...originKeys).agg((r: Record<string, AnyExpr>) => {
    const distExpr = rowCol(r, distanceCol);
    const w = distanceDecay(distExpr, decay);
    const term = massName ? w.mul(rowCol(r, massName).cast(t.Float64)) : w;
    return {
      [outputCol]: term.sum(),
      reachable_count: distExpr.count(),
    };
  });
  return (
    typeof out.withRoles === "function"
      ? out.withRoles({ measures: { [outputCol]: { kind: "additive" }, reachable_count: { kind: "additive" } } })
      : out
  ) as never;
}

export interface WeightedCentroidOptions {
  readonly lonCol: string;
  readonly latCol: string;
  readonly weightCol: string;
  readonly by?: readonly string[];
}

/** Weighted centroid `(lon, lat)` + `weight_sum` computed with `wavg` (and `Point` column on ClickHouse). */
export function weightedCentroid<F extends DualFrame>(
  frame: F,
  options: WeightedCentroidOptions,
): F extends LocalFrame<any> ? LocalFrame<DynamicSchema> : Frame<DynamicSchema> {
  const f = frame as unknown as DynFrame;
  const grouped = options.by && options.by.length > 0 ? f.groupBy(...options.by) : f;
  const out = grouped.agg((r: Record<string, AnyExpr>) => ({
    lon: rowCol(r, options.lonCol).wavg(rowCol(r, options.weightCol)),
    lat: rowCol(r, options.latCol).wavg(rowCol(r, options.weightCol)),
    weight_sum: rowCol(r, options.weightCol).sum(),
  }));
  return (
    typeof out.withRoles === "function"
      ? out.withRoles({
          measures: {
            lon: { kind: "nonAdditive" },
            lat: { kind: "nonAdditive" },
            weight_sum: { kind: "additive" },
          },
        })
      : out
  ) as never;
}

/** Spatial density expression `countExpr / nullIf(areaM2Expr, 0)` (safe against zero-area polygons). */
export function spatialDensity(countExpr: AnyExpr, areaM2Expr: AnyExpr): Expr<TFloat, true> {
  return countExpr.cast(t.Float64).div(areaM2Expr.cast(t.Float64).nullIf(0)) as unknown as Expr<TFloat, true>;
}

export interface HotspotsGetisOrdOptions {
  /** Branded `H3Index` (or `UInt64`) H3 cell column name. */
  readonly h3Col: string;
  /** Numeric observation value column (pre-aggregated per H3 cell). */
  readonly valueCol: string;
  /** Neighborhood `h3KRing` distance (default `1`). */
  readonly kRing?: number;
  /** Output z-score column name (default `"gi_z"`). */
  readonly zCol?: string;
}

/**
 * Compute Getis-Ord `G_i*` spatial hotspot z-scores over H3 `gridDisk` (`h3KRing`) neighborhoods
 * on ClickHouse. Emits `h3Col`, `value` (or `cell_value` if `h3Col === "value"`), `neighbor_count`,
 * `neighbor_sum`, `gi_z`, and `hotspot_class` (`"hot_99" | "hot_95" | "cold_99" | "cold_95" | "ns"`).
 */
export function hotspotsGetisOrd<F extends Frame<any>>(
  frame: F,
  options: HotspotsGetisOrdOptions,
): Frame<DynamicSchema> {
  const { h3Col, valueCol } = options;
  const kRing = options.kRing ?? 1;
  const zCol = options.zCol ?? "gi_z";
  if (!Number.isSafeInteger(kRing) || kRing < 0 || kRing > 10) {
    fail("E-TYPE", `hotspotsGetisOrd() kRing must be an integer in [0, 10], got ${String(options.kRing)}.`);
  }
  const f = frame as unknown as DynFrame;
  if (isLocalFrameLike(f)) {
    fail("E-CAPABILITY", "hotspotsGetisOrd() uses H3 gridDisk on ClickHouse and is not supported on LocalFrame.");
  }

  const cellValCol = makeTempCol("__chdf_gi_val", f, h3Col, valueCol, zCol);
  const cellValNbCol = `${cellValCol}_nb`;
  const neighborKey = makeTempCol("__chdf_gi_nbr", f, h3Col, valueCol, zCol, cellValCol, cellValNbCol);
  const ringCol = makeTempCol("__chdf_gi_ring", f, h3Col, valueCol, zCol, cellValCol, cellValNbCol, neighborKey);
  const gN = makeTempCol("__chdf_gi_n", f, h3Col, valueCol, zCol, cellValCol);
  const gMean = makeTempCol("__chdf_gi_mean", f, h3Col, valueCol, zCol, cellValCol, gN);
  const gStd = makeTempCol("__chdf_gi_std", f, h3Col, valueCol, zCol, cellValCol, gN, gMean);
  const outValCol = h3Col === "value" || zCol === "value" ? makeTempCol("cell_value", f, h3Col, zCol) : "value";

  // Collapse input to unique (h3Col, cellValCol) pairs so duplicate rows cannot inflate W_i or N.
  const agg = f.groupBy(h3Col).agg((r: Record<string, AnyExpr>) => ({
    [cellValCol]: rowCol(r, valueCol).cast(t.Float64).sum(),
  }));

  const globalStats = agg.agg((r: Record<string, AnyExpr>) => ({
    [gN]: count(),
    [gMean]: rowCol(r, cellValCol).mean(),
    [gStd]: rowCol(r, cellValCol).std({ ddof: 0 }),
  }));

  const expanded = agg
    .assign((r: Record<string, AnyExpr>) => ({
      [ringCol]: geo.h3KRing(rowCol(r, h3Col) as never, lit(kRing, t.UInt16) as never),
    }))
    .explode(ringCol, { as: neighborKey })
    .drop(ringCol);

  const nbStats = expanded
    .join(agg, { on: { [neighborKey]: h3Col }, how: "inner", suffix: "_nb", expect: "m:1" })
    .groupBy(h3Col)
    .agg((r: Record<string, AnyExpr>) => ({
      neighbor_sum: rowCol(r, cellValNbCol).sum(),
      neighbor_count: count(),
      [outValCol]: rowCol(r, cellValCol).any(),
    }));

  const withGlobal = nbStats
    .crossJoin(globalStats)
    .assign((r: Record<string, AnyExpr>) => {
      const n = rowCol(r, gN).cast(t.Float64);
      const w = rowCol(r, "neighbor_count").cast(t.Float64);
      const mean = rowCol(r, gMean).cast(t.Float64);
      const std = rowCol(r, gStd).cast(t.Float64);
      const denomVar = n.mul(w).sub(w.mul(w)).div(n.sub(1).nullIf(0));
      const denom = std.mul(denomVar.sqrt()).nullIf(0);
      const z = rowCol(r, "neighbor_sum").sub(mean.mul(w)).div(denom).fillNull(0);
      return {
        [zCol]: z,
        hotspot_class: when(
          z.ge(2.576),
          lit("hot_99", t.String),
          when(
            z.ge(1.96),
            lit("hot_95", t.String),
            when(
              z.le(-2.576),
              lit("cold_99", t.String),
              when(z.le(-1.96), lit("cold_95", t.String), lit("ns", t.String)),
            ),
          ),
        ),
      };
    })
    .drop(gN, gMean, gStd);

  return withGlobal as Frame<DynamicSchema>;
}

// ---- 5. Web Mapping & Mapbox Vector Tiles (MVT) -----------------------------

/** Pure-JS Slippy Map tile coordinates `(z, x, y)` for `(lon, lat)` at zoom `z` (`L10`). */
export function lonLatToTile(
  lon: number,
  lat: number,
  zoom: number,
): { readonly z: number; readonly x: number; readonly y: number } {
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
    fail("E-VALUE", `lonLatToTile() requires finite lon/lat, got (${String(lon)}, ${String(lat)}).`);
  }
  if (!Number.isInteger(zoom) || zoom < 0 || zoom > 22) {
    fail("E-VALUE", `lonLatToTile() zoom must be an integer in [0, 22], got ${String(zoom)}.`);
  }
  const n = 2 ** zoom;
  const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const latRad = clampedLat * DEG2RAD;
  const x = Math.max(0, Math.min(n - 1, Math.floor(((lon + 180) / 360) * n)));
  const y = Math.max(
    0,
    Math.min(n - 1, Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)),
  );
  return Object.freeze({ z: zoom, x, y });
}

/**
 * Pure-JS geographic bounding box `[minLon, minLat, maxLon, maxLat]` for a Slippy Map tile `(z, x, y)`
 * matching ClickHouse `MVTBoundingBox(z, x, y, margin)` in Web Mercator tile units.
 */
export function slippyTileBbox(
  z: number,
  x: number,
  y: number,
  margin = 0,
): readonly [minLon: number, minLat: number, maxLon: number, maxLat: number] {
  if (!Number.isInteger(z) || z < 0 || z > 22) {
    fail("E-VALUE", `slippyTileBbox() zoom must be an integer in [0, 22], got ${String(z)}.`);
  }
  const n = 2 ** z;
  if (!Number.isInteger(x) || x < 0 || x >= n) {
    fail("E-VALUE", `slippyTileBbox() x must be an integer in [0, ${n - 1}] for z=${z}, got ${String(x)}.`);
  }
  if (!Number.isInteger(y) || y < 0 || y >= n) {
    fail("E-VALUE", `slippyTileBbox() y must be an integer in [0, ${n - 1}] for z=${z}, got ${String(y)}.`);
  }
  if (typeof margin !== "number" || !Number.isFinite(margin) || margin < 0) {
    fail("E-VALUE", `slippyTileBbox() margin must be a finite non-negative number, got ${String(margin)}.`);
  }
  const mercLat = (ty: number): number => Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * RAD2DEG;
  const minLon = ((x - margin) / n) * 360 - 180;
  const maxLon = ((x + 1 + margin) / n) * 360 - 180;
  const maxLat = mercLat(y - margin);
  const minLat = mercLat(y + 1 + margin);
  return Object.freeze([minLon, minLat, maxLon, maxLat] as const);
}

export interface MvtPropertySpec {
  /** Attribute key name emitted inside the MVT layer. */
  readonly name: string;
  /** Source column name on `frame`. */
  readonly col: string;
  /** ClickHouse type text for the named `Tuple(...)` cast required by `MVTEncode` (e.g. `"String"`, `"UInt64"`). */
  readonly typeText: string;
}

export interface MvtTileQueryOptions {
  /** Existing native geo column (`Point`, `LineString`, `Polygon`, `MultiPolygon`, `Geometry`, etc.). */
  readonly geomCol?: string;
  /** Longitude column (paired with `latCol` when `geomCol` is omitted; enables bbox index prefiltering). */
  readonly lonCol?: string;
  /** Latitude column (paired with `lonCol` when `geomCol` is omitted; enables bbox index prefiltering). */
  readonly latCol?: string;
  readonly zoom: number;
  readonly x: number;
  readonly y: number;
  readonly layerName?: string;
  readonly extent?: number;
  readonly buffer?: number;
  readonly clip?: boolean;
  /** Optional feature attributes (named via explicit `Tuple(...)` cast per ClickHouse `MVTEncode` rules). */
  readonly properties?: readonly MvtPropertySpec[];
  /** Apply `slippyTileBbox(z, x, y, buffer/extent)` prefilter when `lonCol`/`latCol` are given (default `true`). */
  readonly filterBbox?: boolean;
}

/**
 * Build a ClickHouse query returning a single-row, single-column `tile: String` containing raw
 * Mapbox Vector Tile protobuf bytes (`await q.collect()` → `table.col("tile").getBytes(0)`).
 * Verified live against ClickHouse `26.8` and `26.12` using `MVTEncode(layer, extent)(MVTEncodeGeom(...)[, props])`.
 */
export function mvtTileQuery<F extends Frame<any>>(
  frame: F,
  options: MvtTileQueryOptions,
): Frame<{ readonly tile: ColType<TStr, false> }> {
  const { zoom, x, y } = options;
  const layerName = options.layerName ?? "layer";
  const extent = options.extent ?? 4096;
  const buffer = options.buffer ?? 64;
  const clip = options.clip ?? true;
  if (!options.geomCol && (!options.lonCol || !options.latCol)) {
    fail("E-TYPE", "mvtTileQuery() requires `geomCol` or both `lonCol` and `latCol`.");
  }
  if (isLocalFrameLike(frame)) {
    fail("E-CAPABILITY", "mvtTileQuery() uses ClickHouse MVTEncode/MVTEncodeGeom and is not supported on LocalFrame.");
  }
  if (!Number.isInteger(extent) || extent <= 0 || extent > 0xffff_ffff) {
    fail("E-VALUE", `mvtTileQuery() extent must be a positive 32-bit integer, got ${String(extent)}.`);
  }
  if (!Number.isInteger(buffer) || buffer < 0 || buffer > 0xffff_ffff) {
    fail("E-VALUE", `mvtTileQuery() buffer must be a non-negative 32-bit integer, got ${String(buffer)}.`);
  }
  if (typeof clip !== "boolean") {
    fail("E-TYPE", `mvtTileQuery() clip must be a boolean, got ${typeof clip}.`);
  }
  // Validate (zoom, x, y, buffer/extent) eagerly via slippyTileBbox.
  const [minLon, minLat, maxLon, maxLat] = slippyTileBbox(zoom, x, y, buffer / extent);

  const props = options.properties ?? [];
  const seenPropNames = new Set<string>();
  const validatedProps: readonly { readonly name: string; readonly col: string; readonly typeText: string }[] = props.map((p) => {
    if (typeof p.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p.name)) {
      fail("E-NAME", `mvtTileQuery() property name ${JSON.stringify(p.name)} must be a valid ASCII identifier (/^[A-Za-z_][A-Za-z0-9_]*$/).`);
    }
    if (seenPropNames.has(p.name)) {
      fail("E-DUPCOL", `mvtTileQuery() duplicate property name ${JSON.stringify(p.name)}.`);
    }
    seenPropNames.add(p.name);
    const parsedType = parseTypeSpec(p.typeText);
    if (!parsedType) {
      fail("E-TYPE", `mvtTileQuery() property ${JSON.stringify(p.name)} has invalid ClickHouse typeText ${JSON.stringify(p.typeText)}.`);
    }
    return { name: p.name, col: p.col, typeText: parsedType.text };
  });

  let f = frame as unknown as DynFrame;
  if (options.lonCol && options.latCol && options.filterBbox !== false) {
    const lonC = options.lonCol;
    const latC = options.latCol;
    f = f.filter((r: Record<string, AnyExpr>) => {
      const lonE = rowCol(r, lonC);
      const latE = rowCol(r, latC);
      const latPred = latE.ge(minLat).and(latE.le(maxLat));
      if (maxLon - minLon >= 360) return latPred;
      if (minLon < -180) {
        return lonE.ge(minLon + 360).or(lonE.le(maxLon)).and(latPred);
      }
      if (maxLon > 180) {
        return lonE.ge(minLon).or(lonE.le(maxLon - 360)).and(latPred);
      }
      return lonE.ge(minLon).and(lonE.le(maxLon)).and(latPred);
    });
  }

  const mvtParams = Object.freeze([lit(layerName, t.String), lit(extent, t.UInt32)]);

  const q = f.agg((r: Record<string, AnyExpr>) => {
    const geomExpr = options.geomCol
      ? rowCol(r, options.geomCol)
      : geo.point(rowCol(r, options.lonCol!) as never, rowCol(r, options.latCol!) as never);
    const enc = geo.mvtEncodeGeom(
      geomExpr as never,
      lit(zoom, t.UInt8) as never,
      lit(x, t.UInt32) as never,
      lit(y, t.UInt32) as never,
      lit(extent, t.UInt32) as never,
      lit(buffer, t.UInt32) as never,
      lit(clip, t.Bool) as never,
    );
    if (validatedProps.length === 0) {
      return { tile: serverCall("MVTEncode", [enc], true, mvtParams).as(t.String) };
    }
    const tupleTypeText = `Tuple(${validatedProps.map((p) => `${ident(p.name)} ${p.typeText}`).join(", ")})`;
    const tupleSpec = parseTypeSpec(tupleTypeText)!;
    const tupleExpr = serverCall(
      "tuple",
      validatedProps.map((p) => rowCol(r, p.col)),
      false,
    ).cast(tupleSpec);
    return { tile: serverCall("MVTEncode", [enc, tupleExpr], true, mvtParams).as(t.String) };
  });

  return q as Frame<{ readonly tile: ColType<TStr, false> }>;
}

// ---- 6. Pure-JS GeoJSON / WKB / EWKB / WKT Codecs (L10) ---------------------

export type GeoJsonPosition = readonly [lon: number, lat: number] | readonly [lon: number, lat: number, z: number];

export type GeoJsonGeometry =
  | { readonly type: "Point"; readonly coordinates: GeoJsonPosition }
  | { readonly type: "MultiPoint"; readonly coordinates: readonly GeoJsonPosition[] }
  | { readonly type: "LineString"; readonly coordinates: readonly GeoJsonPosition[] }
  | { readonly type: "MultiLineString"; readonly coordinates: readonly (readonly GeoJsonPosition[])[] }
  | { readonly type: "Polygon"; readonly coordinates: readonly (readonly GeoJsonPosition[])[] }
  | { readonly type: "MultiPolygon"; readonly coordinates: readonly (readonly (readonly GeoJsonPosition[])[])[] }
  | { readonly type: "GeometryCollection"; readonly geometries: readonly GeoJsonGeometry[] };

export interface ParsedWkb {
  readonly geometry: GeoJsonGeometry;
  readonly srid?: number;
  readonly byteLength: number;
  readonly hasZ: boolean;
  readonly hasM: boolean;
}

const EWKB_Z = 0x8000_0000;
const EWKB_M = 0x4000_0000;
const EWKB_SRID = 0x2000_0000;
const EWKB_RESERVED_MASK = 0x1fff_ff00;
const MAX_GEO_DEPTH = 64;

function readWkbAt(
  view: DataView,
  startOffset: number,
  depth = 0,
): { readonly parsed: ParsedWkb; readonly nextOffset: number } {
  if (depth > MAX_GEO_DEPTH) {
    fail("E-VALUE", `WKB geometry nesting exceeds maximum depth (${MAX_GEO_DEPTH}).`);
  }
  let off = startOffset;
  const need = (n: number): void => {
    if (off + n > view.byteLength) {
      fail("E-STREAM-TRUNCATED", `Truncated WKB buffer: need ${n} bytes at offset ${off} of ${view.byteLength}.`);
    }
  };

  need(5);
  const byteOrder = view.getUint8(off++);
  if (byteOrder !== 0 && byteOrder !== 1) {
    fail("E-VALUE", `Invalid WKB byte order byte: ${byteOrder} (expected 0 or 1).`);
  }
  const le = byteOrder === 1;
  const rawType = view.getUint32(off, le);
  off += 4;

  // Detect PostGIS EWKB flags vs ISO SQL/MM Z/M/ZM offsets (1000/2000/3000).
  const isEwkb = (rawType & (EWKB_Z | EWKB_M | EWKB_SRID)) !== 0;
  let hasZ = false;
  let hasM = false;
  let srid: number | undefined;
  let baseType: number;

  if (isEwkb) {
    if ((rawType & EWKB_RESERVED_MASK) !== 0) {
      fail("E-VALUE", `Invalid EWKB geometry type flags: 0x${rawType.toString(16)}.`);
    }
    hasZ = (rawType & EWKB_Z) !== 0;
    hasM = (rawType & EWKB_M) !== 0;
    baseType = rawType & 0xff;
    if ((rawType & EWKB_SRID) !== 0) {
      need(4);
      srid = view.getUint32(off, le);
      off += 4;
    }
  } else {
    const dimBand = Math.floor(rawType / 1000);
    baseType = rawType % 1000;
    if (dimBand === 1) hasZ = true;
    else if (dimBand === 2) hasM = true;
    else if (dimBand === 3) {
      hasZ = true;
      hasM = true;
    } else if (dimBand > 3) {
      fail("E-VALUE", `Unsupported ISO WKB dimension band ${dimBand} (raw type ${rawType}).`);
    }
  }

  const readCoord = (): GeoJsonPosition => {
    const stride = 2 + (hasZ ? 1 : 0) + (hasM ? 1 : 0);
    need(stride * 8);
    const x = view.getFloat64(off, le);
    const y = view.getFloat64(off + 8, le);
    off += 16;
    if (hasZ) {
      const z = view.getFloat64(off, le);
      off += 8;
      if (hasM) off += 8;
      return Object.freeze([x, y, z] as const);
    }
    if (hasM) off += 8;
    return Object.freeze([x, y] as const);
  };

  const readSeq = (): readonly GeoJsonPosition[] => {
    need(4);
    const count = view.getUint32(off, le);
    off += 4;
    const pts: GeoJsonPosition[] = new Array(count);
    for (let i = 0; i < count; i++) pts[i] = readCoord();
    return Object.freeze(pts);
  };

  let geometry: GeoJsonGeometry;
  switch (baseType) {
    case 1:
      geometry = Object.freeze({ type: "Point" as const, coordinates: readCoord() });
      break;
    case 2:
      geometry = Object.freeze({ type: "LineString" as const, coordinates: readSeq() });
      break;
    case 3: {
      need(4);
      const nRings = view.getUint32(off, le);
      off += 4;
      const rings: (readonly GeoJsonPosition[])[] = new Array(nRings);
      for (let i = 0; i < nRings; i++) rings[i] = readSeq();
      geometry = Object.freeze({ type: "Polygon" as const, coordinates: Object.freeze(rings) });
      break;
    }
    case 4: {
      need(4);
      const nPts = view.getUint32(off, le);
      off += 4;
      const pts: GeoJsonPosition[] = new Array(nPts);
      for (let i = 0; i < nPts; i++) {
        const sub = readWkbAt(view, off, depth + 1);
        off = sub.nextOffset;
        if (sub.parsed.geometry.type !== "Point") {
          fail("E-VALUE", `Expected Point inside MultiPoint WKB, got ${sub.parsed.geometry.type}.`);
        }
        pts[i] = sub.parsed.geometry.coordinates;
      }
      geometry = Object.freeze({ type: "MultiPoint" as const, coordinates: Object.freeze(pts) });
      break;
    }
    case 5: {
      need(4);
      const nLines = view.getUint32(off, le);
      off += 4;
      const lines: (readonly GeoJsonPosition[])[] = new Array(nLines);
      for (let i = 0; i < nLines; i++) {
        const sub = readWkbAt(view, off, depth + 1);
        off = sub.nextOffset;
        if (sub.parsed.geometry.type !== "LineString") {
          fail("E-VALUE", `Expected LineString inside MultiLineString WKB, got ${sub.parsed.geometry.type}.`);
        }
        lines[i] = sub.parsed.geometry.coordinates;
      }
      geometry = Object.freeze({ type: "MultiLineString" as const, coordinates: Object.freeze(lines) });
      break;
    }
    case 6: {
      need(4);
      const nPolys = view.getUint32(off, le);
      off += 4;
      const polys: (readonly (readonly GeoJsonPosition[])[])[] = new Array(nPolys);
      for (let i = 0; i < nPolys; i++) {
        const sub = readWkbAt(view, off, depth + 1);
        off = sub.nextOffset;
        if (sub.parsed.geometry.type !== "Polygon") {
          fail("E-VALUE", `Expected Polygon inside MultiPolygon WKB, got ${sub.parsed.geometry.type}.`);
        }
        polys[i] = sub.parsed.geometry.coordinates;
      }
      geometry = Object.freeze({ type: "MultiPolygon" as const, coordinates: Object.freeze(polys) });
      break;
    }
    case 7: {
      need(4);
      const nGeoms = view.getUint32(off, le);
      off += 4;
      const geoms: GeoJsonGeometry[] = new Array(nGeoms);
      for (let i = 0; i < nGeoms; i++) {
        const sub = readWkbAt(view, off, depth + 1);
        off = sub.nextOffset;
        geoms[i] = sub.parsed.geometry;
      }
      geometry = Object.freeze({ type: "GeometryCollection" as const, geometries: Object.freeze(geoms) });
      break;
    }
    default:
      fail("E-VALUE", `Unsupported WKB geometry type code: ${baseType}.`);
  }

  return {
    parsed: Object.freeze({
      geometry,
      ...(srid !== undefined ? { srid } : {}),
      byteLength: off - startOffset,
      hasZ,
      hasM,
    }),
    nextOffset: off,
  };
}

/**
 * Pure-JS ISO WKB & PostGIS EWKB (`0x20000000` SRID, Z/M/ZM, little- & big-endian) decoder (`L10`).
 * Supports all 7 OGC geometry types (`Point`, `LineString`, `Polygon`, `MultiPoint`, `MultiLineString`,
 * `MultiPolygon`, `GeometryCollection`).
 */
export function parseWkb(bytes: Uint8Array): ParsedWkb {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return readWkbAt(view, 0, 0).parsed;
}

class WkbWriter {
  #chunks: Uint8Array[] = [];
  #total = 0;
  readonly le: boolean;

  constructor(le: boolean) {
    this.le = le;
  }

  u8(v: number): void {
    this.#chunks.push(new Uint8Array([v & 0xff]));
    this.#total += 1;
  }

  u32(v: number): void {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, this.le);
    this.#chunks.push(b);
    this.#total += 4;
  }

  f64(v: number): void {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v, this.le);
    this.#chunks.push(b);
    this.#total += 8;
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.#total);
    let off = 0;
    for (const c of this.#chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }
}

function detectHasZ(g: GeoJsonGeometry): boolean {
  switch (g.type) {
    case "Point": return g.coordinates.length >= 3;
    case "MultiPoint":
    case "LineString": return g.coordinates.some((p) => p.length >= 3);
    case "MultiLineString":
    case "Polygon": return g.coordinates.some((r) => r.some((p) => p.length >= 3));
    case "MultiPolygon": return g.coordinates.some((poly) => poly.some((r) => r.some((p) => p.length >= 3)));
    case "GeometryCollection": return g.geometries.some(detectHasZ);
  }
}

function writeWkbGeom(
  w: WkbWriter,
  g: GeoJsonGeometry,
  hasZ: boolean,
  srid: number | undefined,
  ewkb: boolean,
  depth = 0,
): void {
  if (depth > MAX_GEO_DEPTH) {
    fail("E-VALUE", `WKB geometry nesting exceeds maximum depth (${MAX_GEO_DEPTH}).`);
  }
  const baseCode =
    g.type === "Point" ? 1
      : g.type === "LineString" ? 2
        : g.type === "Polygon" ? 3
          : g.type === "MultiPoint" ? 4
            : g.type === "MultiLineString" ? 5
              : g.type === "MultiPolygon" ? 6
                : 7;
  w.u8(w.le ? 1 : 0);
  if (ewkb) {
    w.u32((baseCode | (srid !== undefined ? EWKB_SRID : 0) | (hasZ ? EWKB_Z : 0)) >>> 0);
    if (srid !== undefined) w.u32(srid);
  } else {
    w.u32(baseCode + (hasZ ? 1000 : 0));
  }

  const writePos = (p: GeoJsonPosition): void => {
    const empty = (p as readonly number[]).length === 0;
    w.f64(empty ? Number.NaN : p[0]);
    w.f64(empty ? Number.NaN : p[1]);
    if (hasZ) w.f64(empty ? Number.NaN : (p[2] ?? 0));
  };
  const writeSeq = (pts: readonly GeoJsonPosition[]): void => {
    w.u32(pts.length);
    for (const p of pts) writePos(p);
  };

  switch (g.type) {
    case "Point":
      writePos(g.coordinates);
      break;
    case "LineString":
      writeSeq(g.coordinates);
      break;
    case "Polygon":
      w.u32(g.coordinates.length);
      for (const ring of g.coordinates) writeSeq(ring);
      break;
    case "MultiPoint":
      w.u32(g.coordinates.length);
      for (const pt of g.coordinates) writeWkbGeom(w, { type: "Point", coordinates: pt }, hasZ, undefined, ewkb, depth + 1);
      break;
    case "MultiLineString":
      w.u32(g.coordinates.length);
      for (const line of g.coordinates) writeWkbGeom(w, { type: "LineString", coordinates: line }, hasZ, undefined, ewkb, depth + 1);
      break;
    case "MultiPolygon":
      w.u32(g.coordinates.length);
      for (const poly of g.coordinates) writeWkbGeom(w, { type: "Polygon", coordinates: poly }, hasZ, undefined, ewkb, depth + 1);
      break;
    case "GeometryCollection":
      w.u32(g.geometries.length);
      for (const sub of g.geometries) writeWkbGeom(w, sub, detectHasZ(sub), undefined, ewkb, depth + 1);
      break;
  }
}

/**
 * Pure-JS ISO WKB / PostGIS EWKB encoder (`L10`).
 * Emits EWKB when `options.srid` is provided, otherwise standard ISO WKB.
 */
export function toWkb(
  geometry: GeoJsonGeometry,
  options: { readonly srid?: number; readonly littleEndian?: boolean } = {},
): Uint8Array {
  if (options.srid !== undefined) {
    if (!Number.isInteger(options.srid) || options.srid < 0 || options.srid > 0xffff_ffff) {
      fail("E-VALUE", `toWkb() srid must be an unsigned 32-bit integer, got ${String(options.srid)}.`);
    }
  }
  const writer = new WkbWriter(options.littleEndian ?? true);
  const ewkb = options.srid !== undefined;
  writeWkbGeom(writer, geometry, detectHasZ(geometry), options.srid, ewkb, 0);
  return writer.finish();
}

/** Pure-JS WKT serializer for all 7 OGC GeoJSON geometry types (`L10`). */
export function toWkt(geom: GeoJsonGeometry): string {
  const fmtPos = (p: GeoJsonPosition): string => (p.length >= 3 ? `${p[0]} ${p[1]} ${p[2]}` : `${p[0]} ${p[1]}`);
  const fmtSeq = (pts: readonly GeoJsonPosition[]): string => `(${pts.map(fmtPos).join(", ")})`;
  const fmtRings = (rings: readonly (readonly GeoJsonPosition[])[]): string => `(${rings.map(fmtSeq).join(", ")})`;
  switch (geom.type) {
    case "Point": {
      const c = geom.coordinates as readonly number[];
      return c.length === 0 || (Number.isNaN(c[0]!) && Number.isNaN(c[1]!))
        ? "POINT EMPTY"
        : `POINT(${fmtPos(geom.coordinates)})`;
    }
    case "MultiPoint":
      return geom.coordinates.length === 0 ? "MULTIPOINT EMPTY" : `MULTIPOINT${fmtSeq(geom.coordinates)}`;
    case "LineString":
      return geom.coordinates.length === 0 ? "LINESTRING EMPTY" : `LINESTRING${fmtSeq(geom.coordinates)}`;
    case "MultiLineString":
      return geom.coordinates.length === 0 ? "MULTILINESTRING EMPTY" : `MULTILINESTRING${fmtRings(geom.coordinates)}`;
    case "Polygon":
      return geom.coordinates.length === 0 ? "POLYGON EMPTY" : `POLYGON${fmtRings(geom.coordinates)}`;
    case "MultiPolygon":
      return geom.coordinates.length === 0
        ? "MULTIPOLYGON EMPTY"
        : `MULTIPOLYGON(${geom.coordinates.map(fmtRings).join(", ")})`;
    case "GeometryCollection":
      return geom.geometries.length === 0
        ? "GEOMETRYCOLLECTION EMPTY"
        : `GEOMETRYCOLLECTION(${geom.geometries.map(toWkt).join(", ")})`;
  }
}

/** Pure-JS WKT / EWKT (`SRID=...;`) parser supporting all 7 OGC geometry types (`L10`). */
export function parseWkt(input: string): GeoJsonGeometry {
  const stripped = input.trim().replace(/^SRID\s*=\s*\d+\s*;\s*/i, "");
  let pos = 0;

  const skipWs = (): void => {
    while (pos < stripped.length && /\s/.test(stripped[pos]!)) pos++;
  };
  const readWord = (): string => {
    skipWs();
    const start = pos;
    while (pos < stripped.length && /[A-Za-z]/.test(stripped[pos]!)) pos++;
    return stripped.slice(start, pos).toUpperCase();
  };
  const readNum = (): number => {
    skipWs();
    const m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(stripped.slice(pos));
    if (!m) fail("E-VALUE", `Invalid WKT number at offset ${pos} in ${JSON.stringify(input)}.`);
    pos += m[0].length;
    return Number(m[0]);
  };
  const expectChar = (ch: string): void => {
    skipWs();
    if (stripped[pos] !== ch) {
      fail("E-VALUE", `Expected ${JSON.stringify(ch)} at offset ${pos} in WKT ${JSON.stringify(input)}.`);
    }
    pos++;
  };
  const tryChar = (ch: string): boolean => {
    skipWs();
    if (stripped[pos] === ch) {
      pos++;
      return true;
    }
    return false;
  };
  const hasNumAhead = (): boolean => {
    skipWs();
    return pos < stripped.length && /[-+.\d]/.test(stripped[pos]!);
  };
  const readPos = (dim: "" | "Z" | "M" | "ZM"): GeoJsonPosition => {
    const x = readNum();
    const y = readNum();
    if (dim === "ZM") {
      const z = readNum();
      readNum(); // drop M measure (matching parseWkb)
      return Object.freeze([x, y, z] as const);
    }
    if (dim === "M") {
      readNum(); // drop M measure (matching parseWkb)
      return Object.freeze([x, y] as const);
    }
    if (dim === "Z") {
      const z = readNum();
      return Object.freeze([x, y, z] as const);
    }
    if (hasNumAhead()) {
      const third = readNum();
      if (hasNumAhead()) readNum(); // 4D unlabeled x y z m -> keep z, drop m
      return Object.freeze([x, y, third] as const);
    }
    return Object.freeze([x, y] as const);
  };
  const readSeq = (dim: "" | "Z" | "M" | "ZM"): readonly GeoJsonPosition[] => {
    expectChar("(");
    const pts: GeoJsonPosition[] = [];
    for (;;) {
      skipWs();
      if (stripped[pos] === "(") {
        pos++;
        pts.push(readPos(dim));
        expectChar(")");
      } else {
        pts.push(readPos(dim));
      }
      if (!tryChar(",")) break;
    }
    expectChar(")");
    return Object.freeze(pts);
  };
  const readRingList = (dim: "" | "Z" | "M" | "ZM"): readonly (readonly GeoJsonPosition[])[] => {
    expectChar("(");
    const rings: (readonly GeoJsonPosition[])[] = [];
    for (;;) {
      rings.push(readSeq(dim));
      if (!tryChar(",")) break;
    }
    expectChar(")");
    return Object.freeze(rings);
  };
  const maybeEmpty = (): boolean => {
    const saved = pos;
    const w = readWord();
    if (w === "EMPTY") return true;
    pos = saved;
    return false;
  };

  const parseGeom = (depth: number): GeoJsonGeometry => {
    if (depth > MAX_GEO_DEPTH) {
      fail("E-VALUE", `WKT geometry nesting exceeds maximum depth (${MAX_GEO_DEPTH}).`);
    }
    const kind = readWord();
    // Parse optional Z/M/ZM dimension modifier.
    const saved = pos;
    const mod = readWord();
    let dim: "" | "Z" | "M" | "ZM" = "";
    if (mod === "Z" || mod === "M" || mod === "ZM") dim = mod;
    else pos = saved;
    switch (kind) {
      case "POINT": {
        if (maybeEmpty()) {
          return Object.freeze({ type: "Point" as const, coordinates: Object.freeze([]) as unknown as GeoJsonPosition });
        }
        expectChar("(");
        const pt = readPos(dim);
        expectChar(")");
        return Object.freeze({ type: "Point" as const, coordinates: pt });
      }
      case "MULTIPOINT":
        if (maybeEmpty()) return Object.freeze({ type: "MultiPoint" as const, coordinates: Object.freeze([]) });
        return Object.freeze({ type: "MultiPoint" as const, coordinates: readSeq(dim) });
      case "LINESTRING":
        if (maybeEmpty()) return Object.freeze({ type: "LineString" as const, coordinates: Object.freeze([]) });
        return Object.freeze({ type: "LineString" as const, coordinates: readSeq(dim) });
      case "MULTILINESTRING":
        if (maybeEmpty()) return Object.freeze({ type: "MultiLineString" as const, coordinates: Object.freeze([]) });
        return Object.freeze({ type: "MultiLineString" as const, coordinates: readRingList(dim) });
      case "POLYGON":
        if (maybeEmpty()) return Object.freeze({ type: "Polygon" as const, coordinates: Object.freeze([]) });
        return Object.freeze({ type: "Polygon" as const, coordinates: readRingList(dim) });
      case "MULTIPOLYGON": {
        if (maybeEmpty()) return Object.freeze({ type: "MultiPolygon" as const, coordinates: Object.freeze([]) });
        expectChar("(");
        const polys: (readonly (readonly GeoJsonPosition[])[])[] = [];
        for (;;) {
          polys.push(readRingList(dim));
          if (!tryChar(",")) break;
        }
        expectChar(")");
        return Object.freeze({ type: "MultiPolygon" as const, coordinates: Object.freeze(polys) });
      }
      case "GEOMETRYCOLLECTION": {
        if (maybeEmpty()) return Object.freeze({ type: "GeometryCollection" as const, geometries: Object.freeze([]) });
        expectChar("(");
        const geoms: GeoJsonGeometry[] = [];
        for (;;) {
          geoms.push(parseGeom(depth + 1));
          if (!tryChar(",")) break;
        }
        expectChar(")");
        return Object.freeze({ type: "GeometryCollection" as const, geometries: Object.freeze(geoms) });
      }
      default:
        fail("E-VALUE", `Unsupported WKT geometry type ${JSON.stringify(kind)} in ${JSON.stringify(input)}.`);
    }
  };

  const result = parseGeom(0);
  skipWs();
  if (pos < stripped.length) {
    fail("E-VALUE", `Unexpected trailing token at offset ${pos} in WKT ${JSON.stringify(input)}.`);
  }
  return result;
}

function closeRing(ring: readonly GeoPoint[]): readonly GeoPoint[] {
  if (ring.length < 3) return ring;
  const first = ring[0]!;
  const last = ring[ring.length - 1]!;
  if (first[0] === last[0] && first[1] === last[1]) return ring;
  return Object.freeze([...ring, first]);
}

/** Convert a ClickHouse native geo tuple/object value (ADR 0258) to a GeoJSON geometry object (`L10`). */
export function toGeoJsonGeometry(value: unknown, kind?: GeoKind): GeoJsonGeometry {
  if (value === null || value === undefined) {
    fail("E-VALUE", "toGeoJsonGeometry() cannot convert null or undefined to a GeoJSON geometry.");
  }
  if (kind === "Geometry" || (typeof value === "object" && !Array.isArray(value) && "type" in value && "coordinates" in value)) {
    const g = value as GeoGeometryValue;
    if (!g || typeof g !== "object" || typeof g.type !== "string" || g.coordinates === undefined) {
      fail("E-VALUE", "toGeoJsonGeometry() expected a Geometry object with { type, coordinates }.");
    }
    return toGeoJsonGeometry(g.coordinates, g.type);
  }
  const effective = kind ?? "Point";
  switch (effective) {
    case "Point":
      return Object.freeze({ type: "Point" as const, coordinates: value as GeoPoint });
    case "Ring":
      return Object.freeze({ type: "Polygon" as const, coordinates: Object.freeze([closeRing(value as readonly GeoPoint[])]) });
    case "LineString":
      return Object.freeze({ type: "LineString" as const, coordinates: value as readonly GeoPoint[] });
    case "MultiPoint":
      return Object.freeze({ type: "MultiPoint" as const, coordinates: value as readonly GeoPoint[] });
    case "MultiLineString":
      return Object.freeze({ type: "MultiLineString" as const, coordinates: value as readonly (readonly GeoPoint[])[] });
    case "Polygon":
      return Object.freeze({
        type: "Polygon" as const,
        coordinates: Object.freeze((value as readonly (readonly GeoPoint[])[]).map(closeRing)),
      });
    case "MultiPolygon":
      return Object.freeze({
        type: "MultiPolygon" as const,
        coordinates: Object.freeze(
          (value as readonly (readonly (readonly GeoPoint[])[])[]).map((poly) => Object.freeze(poly.map(closeRing))),
        ),
      });
  }
}

/** Convert a GeoJSON geometry object to its ClickHouse native geo tuple layout (`L10`). */
export function fromGeoJsonGeometry(
  geom: GeoJsonGeometry,
): { readonly kind: Exclude<GeoKind, "Geometry">; readonly value: unknown } {
  const pt2 = (p: GeoJsonPosition): GeoPoint => Object.freeze([p[0], p[1]] as const);
  const seq2 = (pts: readonly GeoJsonPosition[]): readonly GeoPoint[] => Object.freeze(pts.map(pt2));
  const rings2 = (rs: readonly (readonly GeoJsonPosition[])[]): readonly (readonly GeoPoint[])[] => Object.freeze(rs.map(seq2));
  switch (geom.type) {
    case "Point": return { kind: "Point", value: pt2(geom.coordinates) };
    case "MultiPoint": return { kind: "MultiPoint", value: seq2(geom.coordinates) };
    case "LineString": return { kind: "LineString", value: seq2(geom.coordinates) };
    case "MultiLineString": return { kind: "MultiLineString", value: rings2(geom.coordinates) };
    case "Polygon": return { kind: "Polygon", value: rings2(geom.coordinates) };
    case "MultiPolygon": return { kind: "MultiPolygon", value: Object.freeze(geom.coordinates.map(rings2)) };
    case "GeometryCollection":
      fail("E-CAPABILITY", "ClickHouse native geo columns do not have a GeometryCollection tuple layout; unpack individual geometries.");
  }
}

// ---- 7. Iceberg / Lakehouse Bounding-Box Pushdown ---------------------------

export type GeoBboxIcebergOperator = {
  readonly $gt?: number;
  readonly $gte?: number;
  readonly $lt?: number;
  readonly $lte?: number;
  readonly $eq?: number;
};

export type GeoBboxIcebergFilter = {
  readonly $and?: readonly GeoBboxIcebergFilter[];
  readonly $or?: readonly GeoBboxIcebergFilter[];
  readonly [column: string]: GeoBboxIcebergOperator | readonly GeoBboxIcebergFilter[] | undefined;
};

export type GeoBboxFilterOptions =
  | {
      readonly mode?: "covering";
      readonly bboxColumn?: string;
      readonly fields?: {
        readonly xmin?: string;
        readonly ymin?: string;
        readonly xmax?: string;
        readonly ymax?: string;
      };
    }
  | {
      readonly mode: "points";
      readonly lonColumn: string;
      readonly latColumn: string;
    };

/**
 * Build an `IcebergFilter` (compatible with `@chdf/chdf/lake` `openIcebergTable()` / `adaptiveExecute()`)
 * pushing down a `[minLon, minLat, maxLon, maxLat]` query bounding box over either GeoParquet 1.1
 * `covering.bbox` columns (including stored antimeridian-crossing boxes where `xmin > xmax`) or
 * `lon`/`lat` point columns (automatically splitting antimeridian query wraps where `minLon > maxLon`).
 */
export function geoBboxFilter(
  bbox: readonly [minLon: number, minLat: number, maxLon: number, maxLat: number],
  options: GeoBboxFilterOptions = {},
): GeoBboxIcebergFilter {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  if (![minLon, minLat, maxLon, maxLat].every((n) => typeof n === "number" && Number.isFinite(n))) {
    fail("E-TYPE", "geoBboxFilter() requires four finite numbers [minLon, minLat, maxLon, maxLat].");
  }
  if (minLat > maxLat) {
    fail("E-VALUE", `geoBboxFilter() minLat (${minLat}) must be <= maxLat (${maxLat}).`);
  }
  const crossesAntimeridian = minLon > maxLon;

  if (options.mode === "points") {
    const lonC = options.lonColumn;
    const latC = options.latColumn;
    const latCond: GeoBboxIcebergFilter = { [latC]: { $gte: minLat, $lte: maxLat } };
    if (crossesAntimeridian) {
      return {
        $and: [
          { $or: [{ [lonC]: { $gte: minLon, $lte: 180 } }, { [lonC]: { $gte: -180, $lte: maxLon } }] },
          latCond,
        ],
      };
    }
    return {
      $and: [{ [lonC]: { $gte: minLon, $lte: maxLon } }, latCond],
    };
  }

  const prefix = options.bboxColumn ? `${options.bboxColumn}.` : "bbox.";
  const fMinX = `${prefix}${options.fields?.xmin ?? "xmin"}`;
  const fMinY = `${prefix}${options.fields?.ymin ?? "ymin"}`;
  const fMaxX = `${prefix}${options.fields?.xmax ?? "xmax"}`;
  const fMaxY = `${prefix}${options.fields?.ymax ?? "ymax"}`;
  const latOverlap: readonly GeoBboxIcebergFilter[] = [
    { [fMaxY]: { $gte: minLat } },
    { [fMinY]: { $lte: maxLat } },
  ];
  if (crossesAntimeridian) {
    return {
      $and: [
        {
          $or: [
            { $and: [{ [fMaxX]: { $gte: minLon } }, { [fMinX]: { $lte: 180 } }] },
            { $and: [{ [fMaxX]: { $gte: -180 } }, { [fMinX]: { $lte: maxLon } }] },
            // Stored antimeridian-crossing bboxes (xmin > 0, xmax < 0) always span ±180° and overlap any antimeridian query.
            { $and: [{ [fMinX]: { $gt: 0 } }, { [fMaxX]: { $lt: 0 } }] },
          ],
        },
        ...latOverlap,
      ],
    };
  }
  return {
    $and: [
      {
        $or: [
          { $and: [{ [fMaxX]: { $gte: minLon } }, { [fMinX]: { $lte: maxLon } }] },
          // Stored antimeridian-crossing bbox [xmin, 180] ∪ [-180, xmax] (xmin > 0, xmax < 0) overlapping East or West.
          { $and: [{ [fMinX]: { $gt: 0, $lte: maxLon } }, { [fMaxX]: { $lt: 0 } }] },
          { $and: [{ [fMinX]: { $gt: 0 } }, { [fMaxX]: { $lt: 0, $gte: minLon } }] },
        ],
      },
      ...latOverlap,
    ],
  };
}
