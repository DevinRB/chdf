/**
 * chdf — Type tests for the contracts (spec v0.5)
 *
 * Compile-only. Run with `tsc -p spec` on the oldest and the newest supported
 * compiler (TypeScript 5.0 and current); `npm run gates` does both.
 *
 * Every `@ts-expect-error` line is a case the contracts must reject. If the
 * contracts stop rejecting one, the compiler reports the unused directive.
 * A directive covers the next line only, so it sits directly above the line
 * that carries the error, and that line holds one statement.
 */

import {
  aggFn,
  ago,
  agoDate,
  all,
  any,
  asc,
  build,
  canonicalize,
  canonicalManifestPayload,
  catalog,
  coalesce,
  concat,
  concatWs,
  connect,
  connectFromEnv,
  count,
  createModel,
  createSealedClient,
  createSealedHandler,
  cumeDist,
  denseRank,
  desc,
  dictGet,
  expr,
  fn,
  formatSql,
  fromRequest,
  fromStandardSchema,
  geo,
  greatest,
  law,
  least,
  lit,
  loadPlan,
  migrateManifest,
  now,
  nthValue,
  ntile,
  param,
  parseSource,
  percentRank,
  planHash,
  rank,
  rollup,
  rowNumber,
  safeValidateRequest,
  seal,
  sealedTypesOf,
  semanticOverlay,
  signManifest,
  signManifestAsync,
  sql,
  subquery,
  summarize,
  synthesizeMv,
  t,
  tableRef,
  toLocal,
  toSource,
  ts,
  validateRequest,
  verifyManifest,
  verifyManifestSignature,
  verifyManifestSignatureAsync,
  when,
  where,
  window,
  windowFunnel,
  type Agg,
  type WindowSpec,
  type AnalyticalRequest,
  type MvSynthesisOptions,
  type MvSynthesisResult,
  type Roles,
  type Advisory,
  type AdvisoryList,
  type AnyConnection,
  type AnyFrame,
  type AnyTable,
  type Auth,
  type BindValue,
  type CacheHandle,
  type CacheInvalidationFilter,
  type CacheStats,
  type Catalog as ContractCatalog,
  type CatalogSnapshot,
  type CatalogTable,
  type CausalCertificate,
  type CausalCheckOptions,
  type ChdfError,
  type DelimitedHeaderSchema,
  type DelimitedWriteOptions,
  type JsonWriteOptions,
  type RoleOverlayInput,
  type ScopedRoles,
  type SerializableRowsOptions,
  type TableHandle,
  type ChDtype,
  type ColType,
  type Column,
  type CompiledQuery,
  type DynamicSchema,
  type Connection,
  type ConnectOptions,
  type CountCol,
  type DateValue,
  type DecimalValue,
  type ValidType,
  type ErrorCode,
  type ExecOptions,
  type Expr,
  type FieldRole,
  type RetryOptions,
  type ExprNode,
  type FloatCol,
  type FormatSqlOptions,
  type FormulaExpr,
  type Frame,
  type FrameFn,
  type FrameInfo,
  type FrameRoles,
  type FrameSourceInfo,
  type GuardMode,
  type InferredInlineCol,
  type InferredInlineSchema,
  type InferSealedQueries,
  type InsertIntoOptions,
  type InsertIntoTarget,
  type InsertRowOf,
  type InstantValue,
  type InvalidVal,
  type StandardJSONSchemaV1,
  type StandardSchemaV1,
  type TypeSpec,
  type WireRowOf,
  type Js,
  type Ledger,
  type LedgerSource,
  type LegacyEndpointSpec,
  type LegacySealManifest,
  type Lit,
  type LitExpr,
  type LocalFrame,
  type LocalValuesOptions,
  type ManifestSignature,
  type MeanCol,
  type Measure,
  type ModelColumnDescription,
  type ModelDescription,
  type NumericKey,
  type OptionalPlaceholder,
  type ParameterOptions,
  type Placeholder,
  type Plan,
  type PlanNode,
  type PreserveCol,
  type ProjectionInfo,
  type QueryEvent,
  type QueryEventType,
  type JsonSchema,
  type QueryJsonSchema,
  type QueryOperation,
  type QuerySummary,
  type RefreshMeta,
  type RequestPolicy,
  type RmvSourceInfo,
  type SafeValidateResult,
  type SkipIndexInfo,
  type TableInfo,
  type TableName,
  type TableSummary,
  type Schema,
  type SealedAuthorizeResult,
  type SealedCall,
  type SealedClient,
  type SealedClientOptions,
  type SealedHandlerAuditEvent,
  type SealedHandlerOptions,
  type EndpointTransportOptions,
  type SemanticModel,
  type SemanticSelectOptions,
  type TableSemanticsOverlay,
  type SealableQuery,
  type SealManifest,
  type SealManifestInput,
  type SealOptions,
  type SealTargetOutput,
  type Simplify,
  type SumCol,
  type Table,
  type TAny,
  type TArray,
  type TBool,
  type TDate,
  type TDecimal,
  type TEnum,
  type TemporalKey,
  type TFloat,
  type AdvisoryCode,
  type CatalogInfo,
  type DictionaryInfo,
  type GeoGeometryValue,
  type GeoPoint,
  type GeoPolygon,
  type TGeo,
  type TH3Index,
  type TInt,
  type TimeDiffUnit,
  type TJson,
  type TMap,
  type TOpaque,
  type TransportRequest,
  type TStr,
  type TTime,
  type TTuple,
  type TypeText,
  type UnionByName,
  type Val,
  type ValidatedAnalyticalRequest,
  type ValidationIssue,
  type ValueList,
  type ViewKind,
  type ViewMeta,
  type WhereEqualityMap,
} from "./contracts";

type Equal<A, B> =
  (<X>() => X extends A ? 1 : 2) extends (<X>() => X extends B ? 1 : 2)
    ? true
    : false;

declare function assert<T extends true>(): void;

// ---------------------------------------------------------------------------
// Offline tables with static schemas (L10)
// ---------------------------------------------------------------------------

const trades = tableRef("market", "trades", {
  symbol: t.LowCardinality(t.String),
  ts: t.DateTime64(3, "UTC"),
  seq: t.UInt64,
  side: t.Enum("BUY", "SELL"),
  venue: t.LowCardinality(t.String),
  price: t.Decimal(18, 4),
  qty: t.UInt32,
  fee: t.Nullable(t.Float64),
});

const quotes = tableRef("market", "quotes", {
  symbol: t.LowCardinality(t.String),
  available_at: t.DateTime64(3, "UTC"),
  sequence: t.UInt64,
  quote_id: t.String,
  bid: t.Nullable(t.Decimal(18, 4)),
  ask: t.Nullable(t.Decimal(18, 4)),
});

// ---------------------------------------------------------------------------
// The spec's first example (§5.1)
// ---------------------------------------------------------------------------

const bars = trades
  .filter((r) => [
    r.symbol.eq("SPY"),
    r.side.is.BUY,
    r.ts.inRange("2026-10-05T14:30:00Z", "2026-10-05T14:40:00Z"),
  ])
  .resample("5m", { on: "ts", by: ["symbol"], tz: "UTC" })
  .agg((r) => ({
    volume: r.qty.sum(),
    vwap: r.price.wavg(r.qty),
  }))
  .sortBy("symbol", "ts");

type Bars = typeof bars extends Frame<infer S> ? S : never;

assert<
  Equal<
    Bars,
    {
      readonly symbol: ColType<TStr, false>;
      readonly ts: ColType<TTime, false>;
      readonly volume: ColType<TInt<64, false>, false>; // sum of UInt32 is UInt64, and 0 for no rows (S4)
      readonly vwap: ColType<TDecimal, true>; // stays decimal (S13), NULL for no rows
    }
  >
>();

async function terminals() {
  // L1: awaiting a frame yields the frame, not a result.
  const same = await bars;
  assert<Equal<typeof same, typeof bars>>();

  const tb = await bars.head(20);
  const volume = tb.col("volume").get(0);
  const vwap = tb.col("vwap").get(0);
  const ts = tb.col("ts").get(0);
  assert<Equal<typeof volume, bigint>>(); // L5: UInt64 is a bigint
  assert<Equal<typeof vwap, DecimalValue | null>>();
  assert<Equal<typeof ts, InstantValue>>();
  assert<Equal<typeof tb.meta.complete, true | false | "unknown">>(); // L6

  // @ts-expect-error unknown column
  tb.col("vwop");

  const local = toLocal(tb).filter((r) => r.symbol.eq("SPY")).head(5);
  assert<Equal<typeof local, Table<Bars>>>();
}

// ---------------------------------------------------------------------------
// Integer promotion and lossless numerics (S14, L5)
// ---------------------------------------------------------------------------

const ints = tableRef("x", "ints", {
  i8: t.Int8,
  u8: t.UInt8,
  i16: t.Int16,
  i32: t.Int32,
  u32: t.UInt32,
  i64: t.Int64,
  u64: t.UInt64,
  f: t.Float64,
  d: t.Decimal(18, 4),
});

const n = ints.c;
assert<Equal<typeof n.i8, Expr<TInt<8, true>, false>>>();

const a1 = n.u8.add(n.i16);    // next size after the wider operand, signed if either is
const a2 = n.i32.add(n.i32);   // 32 bits promotes to 64
const a3 = n.i32.add(1);       // a literal takes the column's type (S23)
const a4 = n.u32.sub(n.u32);   // subtraction is always signed
const a5 = n.i64.mul(n.i8);    // from 64 bits the wider operand wins
const a6 = n.i32.div(n.i32);   // true division
const a7 = n.d.div(n.i32);     // decimal division, NULL on a zero divisor
const a8 = n.d.mul(n.f);       // a float beside a decimal gives a float
const a9 = n.u8.neg();
const a10 = n.i32.floordiv(2);
const a11 = n.u64.add(n.i64);  // not representable

assert<Equal<typeof a1, Expr<TInt<32, true>, false>>>();
assert<Equal<typeof a2, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof a3, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof a4, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof a5, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof a6, Expr<TFloat, false>>>();
assert<Equal<typeof a7, Expr<TDecimal, true>>>();
assert<Equal<typeof a8, Expr<TFloat, false>>>();
assert<Equal<typeof a9, Expr<TInt<16, true>, false>>>();
assert<Equal<typeof a10, Expr<TInt<32, true>, true>>>();
assert<Equal<typeof a11 extends InvalidVal ? true : false, true>>();

// floordiv and mod keep the dividend's type, NULL on a zero divisor; an integer takes a divisor of its own type,
// and a float or a decimal any number (O-17, decisions/0037).
const m1 = n.i32.mod(3);
const m2 = n.u8.mod(n.u8);
const m3 = n.f.mod(n.i32);
const m4 = n.i64.floordiv(n.i64);
const m5 = n.d.floordiv(n.i8);
assert<Equal<typeof m1, Expr<TInt<32, true>, true>>>();
assert<Equal<typeof m2, Expr<TInt<8, false>, true>>>();
assert<Equal<typeof m3, Expr<TFloat, true>>>();
assert<Equal<typeof m4, Expr<TInt<64, true>, true>>>();
assert<Equal<typeof m5, Expr<TDecimal, true>>>();
// @ts-expect-error an integer's mod takes a divisor of its own type, not another width
n.i32.mod(n.i64);
// @ts-expect-error an integer's floordiv takes a divisor of its own type, not another sign
n.u32.floordiv(n.i32);
// @ts-expect-error an integer's mod takes no float divisor
n.i64.mod(n.f);
// @ts-expect-error an integer's floordiv takes no decimal divisor
n.i8.floordiv(n.d);

// plus and minus: a Date gives a Date, a time a time (decisions/0037, row 6d).
const calendar = tableRef("x", "calendar", { d: t.Date, at: t.DateTime("UTC") });
const moved1 = calendar.c.d.plus("3d");
const moved2 = calendar.c.d.minus("1mo");
const moved3 = calendar.c.at.plus("5ms");
assert<Equal<typeof moved1, Expr<TDate, false>>>();
assert<Equal<typeof moved2, Expr<TDate, false>>>();
assert<Equal<typeof moved3, Expr<TTime, false>>>();
// @ts-expect-error a Date moved by a length is a Date, not a time
const moved4: Expr<TTime, false> = calendar.c.d.plus("1d");
// A Date's parts read the calendar date: no zone and no time of day (decisions/0037, row 6c). A time's take a zone.
const part1 = calendar.c.d.dt.year();
const part2 = calendar.c.at.dt.hour({ tz: "Asia/Kolkata" });
assert<Equal<typeof part1, Expr<TInt<16, false>, false>>>();
assert<Equal<typeof part2, Expr<TInt<8, false>, false>>>();
// @ts-expect-error a Date has no time of day
calendar.c.d.dt.hour();
// @ts-expect-error a Date's year takes no time zone
calendar.c.d.dt.year({ tz: "UTC" });
// @ts-expect-error a Date has no minute
calendar.c.d.dt.minute();

// A statically invalid value has no operators, and no verb accepts it.
// @ts-expect-error invalid value has no operators
a11.add(1);
// @ts-expect-error verbs reject invalid values
ints.assign(() => ({ bad: a11 }));

// pow is a float, NULL when the base or the exponent is; a JavaScript number is never NULL (decisions/0026).
// The same record holds the other cells it ruled on: a wide integer beside a float, and neg of UInt64 and UInt128.
const powers = tableRef("x", "powers", {
  a: t.Int32,
  an: t.Nullable(t.Int32),
  u64: t.UInt64,
  w: t.UInt128,
  wn: t.Nullable(t.Int256),
  f: t.Float32,
});
const p = powers.c;
const p1 = p.a.pow(2);
const p2 = p.a.pow(p.f);
const p3 = p.a.pow(p.an);      // a NULL exponent gives NULL
const p4 = p.an.pow(p.a);
const p5 = p.an.pow(2);
const p6 = p.w.pow(p.wn);      // 128 bits or more, on either side
const p7 = p.f.pow(p.w);
const p8 = p.w.add(p.f);       // a float beside any integer gives a float
const p9 = p.f.mul(p.wn);
const p10 = p.u64.neg();       // one size up, so that it cannot wrap
const p11 = p.w.neg();

assert<Equal<typeof p1, Expr<TFloat, false>>>();
assert<Equal<typeof p2, Expr<TFloat, false>>>();
assert<Equal<typeof p3, Expr<TFloat, true>>>();
assert<Equal<typeof p4, Expr<TFloat, true>>>();
assert<Equal<typeof p5, Expr<TFloat, true>>>();
assert<Equal<typeof p6, Expr<TFloat, true>>>();
assert<Equal<typeof p7, Expr<TFloat, false>>>();
assert<Equal<typeof p8, Expr<TFloat, false>>>();
assert<Equal<typeof p9, Expr<TFloat, true>>>();
assert<Equal<typeof p10, Expr<TInt<128, true>, false>>>();
assert<Equal<typeof p11, Expr<TInt<256, true>, false>>>();

// Reductions: static nullability follows S4.
const s1 = n.i8.sum();
const s2 = n.i8.sum({ minCount: 1 });
const s2b = n.d.sumOrNull();
const s3 = n.i32.mean();
const s4 = n.d.mean();
const s5 = n.f.quantile(0.5);
const s6 = n.i32.count();

assert<Equal<typeof s1, Agg<TInt<64, true>, false>>>();
assert<Equal<typeof s2, Agg<TInt<64, true>, true>>>();
assert<Equal<typeof s2b, Agg<TDecimal, true>>>();
assert<Equal<typeof s3, Agg<TFloat, true>>>();
assert<Equal<typeof s4, Agg<TDecimal, true>>>();
assert<Equal<typeof s5, Agg<TFloat, true>>>();
assert<Equal<typeof s6, Agg<TInt<64, false>, false>>>();

// Frame-level conversion: float columns become nullable, nothing else changes (S3).
const cleaned = ints.nanToNull();
type Cleaned = typeof cleaned extends Frame<infer S> ? S : never;
assert<Equal<Cleaned["f"], ColType<TFloat, true>>>();
assert<Equal<Cleaned["i32"], ColType<TInt<32, true>, false>>>();
assert<Equal<Cleaned["d"], ColType<TDecimal, false>>>();

// Float-only operators exist only on floats.
n.f.nanToNull();
// @ts-expect-error nanToNull is float-only
n.i32.nanToNull();

// @ts-expect-error a string is not a numeric literal
n.i32.add("1");
// Decimal text is the exact way to write a fractional decimal literal.
n.d.mul("0.5");

// ---------------------------------------------------------------------------
// Composite reductions and scopes (§5.3, S21)
// ---------------------------------------------------------------------------

const returns = tableRef("research", "returns", {
  symbol: t.String,
  ts: t.DateTime64(3, "UTC"),
  ret: t.Nullable(t.Float64),
  mkt_ret: t.Float64,
});

const beta = (ret: Expr<TFloat, boolean>, mkt: Expr<TFloat, boolean>) =>
  ret.cov(mkt).div(mkt.var());

const withBeta = returns.assign((r) => ({
  beta63: beta(r.ret, r.mkt_ret).roll({ window: "63d", on: "ts", by: "symbol", minPeriods: 40 }),
  beta_itd: beta(r.ret, r.mkt_ret).cum({ by: "symbol", orderBy: "ts" }),
}));

type WithBeta = typeof withBeta extends Frame<infer S> ? S : never;
assert<Equal<WithBeta["beta63"], ColType<TFloat, true>>>();
assert<Equal<WithBeta["beta_itd"], ColType<TFloat, true>>>();

// A calendar unit is not a window length (§5.3).
// @ts-expect-error calendar duration rejected for rolling window
returns.c.ret.mean().roll({ window: "3mo" });
// A scope applies to a reduction, not to a row expression.
// @ts-expect-error row expression has no roll()
returns.c.ret.roll({ window: "63d" });
// A reduction is not a predicate, and a row expression is not a measure.
// @ts-expect-error reduction is not a predicate
returns.filter((r) => r.ret.mean());
// @ts-expect-error row expression is not an aggregate measure
returns.groupBy("symbol").agg((r) => ({ x: r.ret }));

// ---------------------------------------------------------------------------
// Predicates, enums, names
// ---------------------------------------------------------------------------

trades.filter(trades.c.side.is.SELL, trades.c.qty.gt(100));
trades.filter((r) => r.venue.eq("NYSE").and(r.fee.isNull()));

// @ts-expect-error a number is not a predicate
trades.filter((r) => r.qty);
// @ts-expect-error not a declared label
trades.c.side.is.HOLD;
// @ts-expect-error not a declared label
trades.c.side.eq("HOLD");
// @ts-expect-error unknown column
trades.select("symbol", "prise");
// @ts-expect-error L2: the column record has no methods of its own
trades.groupBy("symbol").agg((r) => ({ n: r.count() }));
// @ts-expect-error string accessors are not on numbers
trades.c.qty.str;

const renamed = trades.rename({ qty: "size" }).drop("fee", "venue");
type RenamedS = typeof renamed extends Frame<infer S> ? S : never;
assert<Equal<"size" extends keyof RenamedS ? true : false, true>>();
assert<Equal<"qty" extends keyof RenamedS ? true : false, false>>();
assert<Equal<"fee" extends keyof RenamedS ? true : false, false>>();

const notional = trades
  .assign((r) => ({ notional: r.price.mul(r.qty) }))
  .select("symbol", "notional");
type Notional = typeof notional extends Frame<infer S> ? S : never;
assert<
  Equal<
    Notional,
    {
      readonly symbol: ColType<TStr, false>;
      readonly notional: ColType<TDecimal, false>;
    }
  >
>();

// ---------------------------------------------------------------------------
// Joins (S6–S9, S20)
// ---------------------------------------------------------------------------

const refs = tableRef("market", "refs", {
  symbol: t.String,
  venue: t.String,
  lot: t.UInt16,
});

const joined = trades.join(refs, { on: "symbol", how: "left", expect: "m:1" });
type JoinedS = typeof joined extends Frame<infer S> ? S : never;
assert<Equal<JoinedS["venue"], ColType<TStr, false>>>();             // the left side keeps its names
assert<Equal<JoinedS["venue_right"], ColType<TStr, true>>>();        // a collision takes the suffix; a left join makes it nullable
assert<Equal<JoinedS["lot"], ColType<TInt<16, false>, true>>>();

const semi = trades.join(refs, { on: "symbol", how: "semi" });
assert<Equal<typeof semi, typeof trades>>();

// V1: limitBy preserves schema and checks column names.
const top2PerSym = trades.sortBy("ts", "seq").limitBy(2, { by: "symbol", offset: 1 });
assert<Equal<typeof top2PerSym, typeof trades>>();
const top1Multi = trades.sortBy("ts", "seq").limitBy(1, { by: ["symbol", "venue"] });
assert<Equal<typeof top1Multi, typeof trades>>();
// @ts-expect-error unknown by column in limitBy
trades.limitBy(1, { by: "nope" });

// J4: how: "full" merges keys with lossless widening and makes non-key columns nullable on both sides.
const fullRight = tableRef("market", "full_right", {
  symbol: t.Nullable(t.String),
  venue: t.String,
  lot: t.UInt16,
  qty: t.Int64,
});
const fullJoined = trades.join(fullRight, { on: ["symbol", "qty"], how: "full" });
type FullJoinedS = typeof fullJoined extends Frame<infer S> ? S : never;
assert<Equal<FullJoinedS["symbol"], ColType<TStr, true>>>();           // non-nullable left + nullable right -> nullable merged key
assert<Equal<FullJoinedS["qty"], ColType<TInt<64, true>, false>>>();   // UInt32 + Int64 -> Int64, both non-nullable -> non-nullable merged key
assert<Equal<FullJoinedS["venue"], ColType<TStr, true>>>();            // non-key left column becomes nullable
assert<Equal<FullJoinedS["venue_right"], ColType<TStr, true>>>();      // collision takes suffix and becomes nullable
assert<Equal<FullJoinedS["lot"], ColType<TInt<16, false>, true>>>();   // non-key right column becomes nullable

// @ts-expect-error the key must exist on both sides
trades.join(refs, { on: "qty" });

const matched = trades.asofJoin(quotes, {
  on: "symbol",
  time: ["ts", "available_at"],
  tolerance: "2s",
  allowExact: true,
  tieBreak: "sequence",
  validateMatch: {
    valid: (q) => q.bid.gt(0).and(q.ask.ge(q.bid)),
    as: "quote_status",
  },
});

type Matched = typeof matched extends Frame<infer S> ? S : never;
assert<Equal<Matched["quote_status"], ColType<TEnum<"valid" | "invalid" | "unmatched">, false>>>();
assert<Equal<Matched["bid"], ColType<TDecimal, true>>>();
assert<Equal<Matched["available_at"], ColType<TTime, true>>>(); // the right-hand time stays, for age and audit

// ADR 0189 (#571): tieBreak may be omitted to default from right frame's tieBreakSeq/uniqueOrder/uniqueKeys roles (E-TYPE at runtime if absent).
trades.asofJoin(quotes, { on: "symbol", time: ["ts", "available_at"] });
// @ts-expect-error unknown right tieBreak column is rejected statically
trades.asofJoin(quotes, { on: "symbol", time: ["ts", "available_at"], tieBreak: "no_such_col" });

// ---------------------------------------------------------------------------
// Dynamic schemas, escape hatches, relative time, parameters
// ---------------------------------------------------------------------------

const untyped = tableRef("logs", "events")
  .filter((r) => r.level.eq("error").and(r.ts.gt(ago("1h"))))
  .assign((r) => ({ route: r.attrs.at("http.route"), score: fn.sigmoid(r.x).as(t.Float64) }))
  .groupBy("route")
  .agg((r) => ({ n: count(), seen: r.route.count(), p95: r.duration.quantile(0.95) }));
untyped.sql();
untyped.sql({ codec: "row_binary" });

const sealed = trades.filter((r) => r.symbol.eq(param("sym", t.String))).last("1h");
assert<Equal<typeof sealed, typeof trades>>();

const formula = expr<TDecimal>`price * qty / ${100}`;
formula.sum();
const unknownFormula = expr`price * qty`;
// Untyped expr defaults to TAny (decision 0187) so fluent operators chain cleanly while Pass 1 type-checks strictly offline.
unknownFormula.sum();
unknownFormula.gt(0);
unknownFormula.round(2);
unknownFormula.add(1);
unknownFormula.cast(t.Float64);

// ---------------------------------------------------------------------------
// Packs are functions (§5.6) + v0.4 pack schema helpers
// ---------------------------------------------------------------------------

// Generic code works on the untyped view, with column names as strings.
const positive = (column: string) => <S extends Schema>(frame: Frame<S>) =>
  frame.untyped().filter((r) => r[column]!.gt(0)).typed<S>();

const piped = trades.pipe(positive("qty"));
assert<Equal<typeof piped, typeof trades>>();

// v0.4: Typed schema-transforming pack using PreserveCol, SumCol, MeanCol, FloatCol, CountCol.
declare function ohlcv<
  S extends Schema,
  On extends TemporalKey<S>,
  Price extends NumericKey<S>,
  Size extends NumericKey<S>,
  const By extends keyof S & string = never,
>(options: {
  readonly on: On;
  readonly every: "1m" | "5m" | "1h" | "1d";
  readonly by?: readonly By[];
  readonly price: Price;
  readonly size: Size;
  readonly tz?: string;
}): (
  frame: Frame<S>,
) => Frame<
  Simplify<
    Pick<S, By> & {
      readonly [P in On]: ColType<TTime, false>;
    } & {
      readonly open: PreserveCol<S, Price, true>;
      readonly high: PreserveCol<S, Price, true>;
      readonly low: PreserveCol<S, Price, true>;
      readonly close: PreserveCol<S, Price, true>;
      readonly volume: SumCol<S, Size>;
      readonly vwap: MeanCol<S, Price>;
      readonly vol: FloatCol<S, Price>;
      readonly trades: CountCol;
    }
  >
>;

const ohlcvBars = trades.pipe(
  ohlcv({ on: "ts", every: "5m", by: ["symbol"], price: "price", size: "qty", tz: "UTC" }),
);
type OhlcvBars = typeof ohlcvBars extends Frame<infer S> ? S : never;
assert<Equal<OhlcvBars["open"], ColType<TDecimal, true>>>();
assert<Equal<OhlcvBars["volume"], ColType<TInt<64, false>, false>>>();
assert<Equal<OhlcvBars["vwap"], ColType<TDecimal, true>>>();
assert<Equal<OhlcvBars["vol"], ColType<TFloat, true>>>();
assert<Equal<OhlcvBars["trades"], ColType<TInt<64, false>, false>>>();

// @ts-expect-error symbol is not a numeric column
trades.pipe(ohlcv({ on: "ts", every: "5m", price: "symbol", size: "qty" }));

// ---------------------------------------------------------------------------
// Plans and manifests (§3.1, §12.2)
// ---------------------------------------------------------------------------

// L11: hand-written JSON is not a plan. It has to pass `loadPlan`, which brands its strings.
const forged: Plan = {
  irVersion: "0.5.0",
  // @ts-expect-error unbranded JSON is not a Plan
  root: { kind: "scan", database: "market", table: "trades", final: false },
};

const plan = trades.toIR();
// @ts-expect-error a plan has no hash to trust
plan.planHash;

// §12.2: only the `direct` target carries SQL in its manifest.
type EntryOf<Target extends SealManifest["target"]> =
  Extract<SealManifest, { readonly target: Target }>["queries"][number];

assert<Equal<"sql" extends keyof EntryOf<"endpoints"> ? true : false, false>>();
assert<Equal<"sql" extends keyof EntryOf<"handlers"> ? true : false, false>>();
assert<Equal<"sql" extends keyof EntryOf<"views"> ? true : false, false>>();
assert<Equal<"sql" extends keyof EntryOf<"direct"> ? true : false, true>>();
assert<Equal<"comment" extends keyof EntryOf<"endpoints">["columns"][number] ? true : false, false>>();

declare const brandedParam: EntryOf<"endpoints">["parameters"][number];
const manifest: SealManifest = {
  sealVersion: "1.0",
  target: "endpoints",
  queries: [
    {
      hash: "9f2c41d07a",
      planHash: "51d0c2aa7e",
      alias: "bars",
      compilerVersion: "0.5.0",
      parameters: [brandedParam],
      columns: [{ name: "symbol", type: "String" }],
      route: "/q/bars",
    },
  ],
};

// Legacy v0.5 manifests are accepted via LegacySealManifest / SealManifestInput and normalized to v1.0.
const legacyManifest: LegacySealManifest = {
  sealVersion: "0.5",
  target: "endpoints",
  queries: manifest.queries,
};
const anyManifestInput: SealManifestInput = legacyManifest;
const migratedManifest: SealManifest = migrateManifest(anyManifestInput);
const payloadStr: string = canonicalManifestPayload(migratedManifest);
const hmacSig: ManifestSignature = signManifest(migratedManifest, { key: "secret", keyId: "k1" });
const syncVerified: boolean = verifyManifestSignature(migratedManifest, hmacSig, { key: "secret", keyId: "k1" });
const verifiedWithSig: SealManifest = verifyManifest(legacyManifest, { signature: hmacSig, verifyKey: "secret", keyId: "k1" });
const sealedClientFromLegacy = createSealedClient(legacyManifest, { url: "https://ch.invalid", signature: hmacSig, verifyKey: "secret" });
declare const edKey: CryptoKey;
const asyncSig: Promise<ManifestSignature> = signManifestAsync(migratedManifest, { alg: "ed25519", privateKey: edKey, keyId: "ed1" });
const asyncOk: Promise<boolean> = verifyManifestSignatureAsync(migratedManifest, hmacSig, { publicKey: edKey, keyId: "ed1" });
const asyncOkHex: Promise<boolean> = verifyManifestSignatureAsync(migratedManifest, hmacSig, { publicKey: "deadbeef".repeat(8), keyId: "ed1" });
void asyncOkHex;
const signedSeal = seal({ bars }, { target: "endpoints", signKey: "secret", signKeyId: "k1" });
assert<Equal<typeof signedSeal.signature, ManifestSignature | undefined>>();
assert<Equal<typeof signedSeal.endpointsSignature, ManifestSignature | undefined>>();
assert<Equal<"E-MANIFEST" extends ErrorCode ? true : false, true>>();
const mvOpts: MvSynthesisOptions = { database: "rollups", partitionBy: "toYYYYMM(ts)", orderBy: ["symbol", "ts"], onCluster: "prod" };
const mvOut: MvSynthesisResult = synthesizeMv(bars, mvOpts);
const mvSeal = seal({ bars }, { target: "mv", mvDatabase: "rollups", signKey: "secret" });
assert<Equal<typeof mvSeal.artifacts, Readonly<Record<string, string>> | undefined>>();
const multiSeal = seal({ bars }, { targets: ["endpoints", "mv"], mvDatabase: "rollups" });
const mvFromMulti: SealTargetOutput | undefined = multiSeal.outputs?.mv;
assert<Equal<typeof multiSeal.outputs extends Partial<Record<import("./contracts").SealTarget, infer O>> | undefined ? (O extends SealTargetOutput ? O["endpointsSignature"] : never) : never, ManifestSignature | undefined>>();
const generatedDts: string = sealedTypesOf(migratedManifest, "DemoSealed", "@chdf/chdf", { docs: true });
const corsHandler = createSealedHandler(
  [{ hash: "9f2c41d07a", alias: "bars", route: "/q/bars", format: "RowBinaryWithNamesAndTypes", sql: "SELECT 1", parameters: [], settings: [], schemaVersion: "0.5" }] satisfies readonly LegacyEndpointSpec[],
  {
    url: "https://ch.invalid",
    cors: { origin: ["https://app.example.com"], credentials: true, exposeHeaders: ["x-req-id"] },
    cacheableGet: "buffer",
    maxResponseBytes: 8 * 1024 * 1024,
    publicKey: new Uint8Array(32),
    signature: hmacSig,
  },
);
type SampleSealedManifest = {
  readonly bySymbol: {
    readonly params: { readonly side: "buy" | "sell"; readonly minVol?: number | bigint | undefined };
    readonly row: { readonly symbol: ColType<TStr, false>; readonly qty: ColType<TInt<64, true>, true> };
    readonly options: {
      readonly side: {
        readonly params: { readonly search?: string | undefined };
        readonly row: { readonly value: ColType<TStr, false> };
      };
    };
  };
  readonly totals: {
    readonly params: Readonly<Record<string, never>>;
    readonly row: { readonly n: ColType<TInt<64, false>, false> };
  };
};
const typedClient = createSealedClient<SampleSealedManifest>(manifest, {
  url: "https://gw.example.com",
  method: "auto",
  idleTimeout: "15s",
  headerTimeout: "3s",
  timeout: "10s",
  publicKey: "BASE64PUBKEY",
  signature: hmacSig,
});
const typedRun = typedClient.run("bySymbol", { side: "buy" });
assert<Equal<typeof typedRun, Promise<Table<{ readonly symbol: ColType<TStr, false>; readonly qty: ColType<TInt<64, true>, true> }>>>>();
const typedOne = typedClient.one("bySymbol", { side: "buy", minVol: undefined });
assert<Equal<typeof typedOne, Promise<{ readonly symbol: string; readonly qty: bigint | null }>>>();
const typedMaybeOne = typedClient.maybeOne("totals");
assert<Equal<typeof typedMaybeOne, Promise<{ readonly n: bigint } | undefined>>>();
const typedScalarSingle = typedClient.scalar("totals");
assert<Equal<typeof typedScalarSingle, Promise<bigint | null>>>();
const typedScalarCol = typedClient.scalar("bySymbol", { side: "sell" }, { column: "symbol", strict: true });
assert<Equal<typeof typedScalarCol, Promise<string>>>();
const typedScalarNullable = typedClient.scalar("bySymbol", { side: "sell" }, { column: "qty" });
assert<Equal<typeof typedScalarNullable, Promise<bigint | null>>>();
const typedScalarNullableStrict = typedClient.scalar("bySymbol", { side: "sell" }, { column: "qty", strict: true });
assert<Equal<typeof typedScalarNullableStrict, Promise<bigint | null>>>();
const typedScalarOptStrict = typedClient.scalar("totals", { strict: true });
assert<Equal<typeof typedScalarOptStrict, Promise<bigint>>>();
const typedScalarOptNonStrict = typedClient.scalar("totals", { strict: false });
assert<Equal<typeof typedScalarOptNonStrict, Promise<bigint | null>>>();
const typedScalarColFirst = typedClient.scalar("totals", "n");
assert<Equal<typeof typedScalarColFirst, Promise<bigint | null>>>();
const typedScalarColFirstStrict = typedClient.scalar("totals", "n", { strict: true });
assert<Equal<typeof typedScalarColFirstStrict, Promise<bigint>>>();
const typedScalarThreeArgStrict = typedClient.scalar("totals", undefined, { strict: true });
assert<Equal<typeof typedScalarThreeArgStrict, Promise<bigint>>>();
const serverParamSeal = seal({ bars }, { target: "endpoints", serverParams: ["tenant"] });
const mvSkipped: readonly { readonly alias: string; readonly reason: string }[] | undefined = mvFromMulti?.skipped;
const authResultObj: SealedAuthorizeResult = { params: { tenant: "acme" }, vary: ["X-API-Key"], cache: "private" };
const tenantHandler = createSealedHandler(serverParamSeal.endpoints ?? [], {
  url: "https://ch.internal.invalid",
  cache: { maxEntries: 32, maxBytes: 4_194_304 },
  authorize: () => authResultObj,
});
const nullableArrBind: BindValue = ["a", null, "b"];
const nullableNumArrBind: BindValue = [1, 2n, null];
type NullableArraySealedManifest = {
  readonly byNullableTags: {
    readonly params: {
      readonly tags: readonly (string | null)[];
      readonly ids?: readonly (number | bigint | null)[] | undefined;
    };
    readonly row: { readonly n: ColType<TInt<64, false>, false> };
  };
};
const nullableArrayClient = createSealedClient<NullableArraySealedManifest>(manifest, { url: "https://gw.example.com" });
const nullableArrayRun = nullableArrayClient.run("byNullableTags", { tags: ["vip", null], ids: [1, 2n, null] });
assert<Equal<typeof nullableArrayRun, Promise<Table<{ readonly n: ColType<TInt<64, false>, false> }>>>>();
const typedHandlerUnifiedTimeouts = createSealedHandler(signedSeal.endpoints ?? [], {
  url: "https://ch.internal.invalid",
  timeout: "10s",
  headerTimeout: "3s",
  idleTimeout: "15s",
  maxResponseBytes: 4_194_304,
  signature: signedSeal.endpointsSignature,
  verifyKey: "secret",
});
assert<Equal<typeof mvSeal.endpoints, readonly import("./contracts").EndpointSpec[] | undefined>>();
const typedStream = typedClient.stream("totals");
assert<Equal<typeof typedStream, AsyncIterable<Table<{ readonly n: ColType<TInt<64, false>, false> }>>>>();
const typedOpts = typedClient.options("bySymbol", "side", { search: "b" });
assert<Equal<typeof typedOpts, Promise<Table<{ readonly value: ColType<TStr, false> }>>>>();
const typedOptsNoParams = typedClient.options("bySymbol", "side");
void [payloadStr, syncVerified, verifiedWithSig, sealedClientFromLegacy, asyncSig, asyncOk, mvOut, mvSeal, mvFromMulti, mvSkipped, generatedDts, corsHandler, tenantHandler, nullableArrBind, nullableNumArrBind, nullableArrayRun, typedRun, typedOne, typedMaybeOne, typedScalarSingle, typedScalarCol, typedScalarNullable, typedScalarNullableStrict, typedScalarOptStrict, typedScalarOptNonStrict, typedScalarColFirst, typedScalarColFirstStrict, typedScalarThreeArgStrict, typedHandlerUnifiedTimeouts, typedStream, typedOpts, typedOptsNoParams];

// @ts-expect-error maxResponseBytes must be a number
createSealedHandler([], { url: "https://ch.internal.invalid", maxResponseBytes: "16mb" });

// @ts-expect-error wrong sealed query alias on typed SealedClient
typedClient.run("missingAlias", {});

// @ts-expect-error missing required parameter `side` on typed SealedClient.run
typedClient.run("bySymbol", { minVol: 10 });

// @ts-expect-error required params cannot be omitted on typed SealedClient.run
typedClient.run("bySymbol");

// @ts-expect-error required params cannot be omitted on typed SealedClient.one
typedClient.one("bySymbol");

// @ts-expect-error unknown column name on typed SealedClient.scalar
typedClient.scalar("bySymbol", { side: "buy" }, { column: "nope" });

// @ts-expect-error required params cannot be skipped via options-first SealedClient.scalar
typedClient.scalar("bySymbol", { strict: true });

// @ts-expect-error required params cannot be skipped via column-first SealedClient.scalar
typedClient.scalar("bySymbol", "symbol", { strict: true });

// @ts-expect-error unknown column name on column-first SealedClient.scalar
typedClient.scalar("totals", "missing", { strict: true });

// @ts-expect-error authorize().cache only accepts "private" or "no-store"
const badAuthResult: SealedAuthorizeResult = { cache: "public" };
void badAuthResult;

// @ts-expect-error invalid Enum literal on typed SealedClient.stream
typedClient.stream("bySymbol", { side: "hold" });

// @ts-expect-error unknown parameter name on typed SealedClient.options
typedClient.options("bySymbol", "minVol");

// @ts-expect-error query without declared options rejected by typed SealedClient.options
typedClient.options("totals", "x");

// @ts-expect-error a v0.4 manifest is rejected by the v1.0 contracts
const staleManifest: SealManifest = { sealVersion: "0.4", target: "endpoints", queries: [] };

// @ts-expect-error a future v2.0 manifest is rejected by the v1.0 contracts
const futureManifest: SealManifestInput = { sealVersion: "2.0", target: "endpoints", queries: [] };
void [staleManifest, futureManifest];

declare const snapshot: CatalogSnapshot;
assert<Equal<typeof snapshot.snapshotVersion, "0.5">>();

// ---------------------------------------------------------------------------
// Laws on frames and the ledger (§8.3)
// ---------------------------------------------------------------------------

const guarded = bars
  .expect(law.unique("symbol", "ts"))                 // proved: these are the bucket and its key
  .expect(law.notNull("vwap"), { check: true })       // nullable statically, so checked at run time
  .expect(law.causal(), { assume: true })             // recorded in the ledger, unverified
  .expect(law.causal({ allowLookahead: ["vwap"] }));  // column-scoped hindsight exemption

assert<Equal<typeof guarded, typeof bars>>();
const verdicts = guarded.ledger().laws.map((l) => l.verdict);
assert<Equal<typeof verdicts, ("proved" | "checked" | "assumed" | "opaque")[]>>();
guarded.sql({ now: "2026-10-05T14:40:00Z", rewrites: false }).checks;
bars.checkCausal({ asOf: "ts", allowLookahead: ["vwap"] });
bars.withRoles({ measures: [["vwap", { kind: "none" }]] });

// @ts-expect-error a law may only name columns the frame has
bars.expect(law.unique("symbol", "tz"));

// @ts-expect-error allowLookahead on law.causal may only name columns the frame has
bars.expect(law.causal({ allowLookahead: ["no_such_col"] }));

// @ts-expect-error allowLookahead on checkCausal may only name columns the frame has
bars.checkCausal({ allowLookahead: ["no_such_col"] });

async function ownership() {
  const tb = await bars.collect({ verify: "differential" });
  const buffers = tb.detach(); // the table is now invalid; the buffers can move to another thread
  assert<Equal<typeof buffers, readonly ArrayBuffer[]>>();
  assert<Equal<typeof tb.meta.ledger.entries, readonly import("./contracts").LedgerEntry[]>>();
}

// ---------------------------------------------------------------------------
// Typed catalogs, as `chdf pull` generates them
// ---------------------------------------------------------------------------

type Catalog = {
  market: {
    trades: {
      readonly symbol: ColType<TStr, false>;
      readonly ok: ColType<TBool, false>;
    };
  };
};

async function typedCatalog() {
  const chdf = await connect<Catalog>({
    url: "https://ch.example",
    auth: { headers: { user: "reader", key: "…" } },
  });
  const hits = chdf.db.market.trades.filter((r) => r.ok.and(r.symbol.str.startsWith("S")));
  assert<Equal<typeof hits extends Frame<infer S> ? S : never, Catalog["market"]["trades"]>>();
  // @ts-expect-error unknown table
  chdf.db.market.quotes;

  const first = await hits.scalar("symbol");
  assert<Equal<typeof first, string | null>>();
}

// ---------------------------------------------------------------------------
// Schema first: domains, dimensions and autofill (§4, L14, S25)
// ---------------------------------------------------------------------------

const orders = tableRef("market", "orders", {
  symbol: t.LowCardinality(t.Hint("AAPL", "MSFT")), // a String with suggested values
  side: t.Enum("BUY", "SELL"),                       // a closed domain
  ts: t.DateTime64(3, "UTC"),
  venue_id: t.UInt16,
  px: t.Float64,
  note: t.Nullable(t.String),
});

type Orders = typeof orders extends Frame<infer S> ? S : never;
assert<Equal<Orders["symbol"], ColType<TStr<"AAPL" | "MSFT">, false>>>();

// Only a type closes a domain (§4.2): an Enum is a closed union, a hint is a union that suggests.
assert<Equal<Lit<TEnum<"BUY" | "SELL">>, "BUY" | "SELL">>();
assert<Equal<Lit<TStr<"AAPL" | "MSFT">>, "AAPL" | "MSFT" | (string & {})>>();
assert<Equal<Lit<TStr>, string>>();

orders.filter((r) => r.symbol.eq("AAPL")); // suggested
orders.filter((r) => r.symbol.eq("TSLA")); // not suggested, and still accepted
orders.filter((r) => r.symbol.eq(r.note)); // comparable with a plain string column
orders.c.symbol.str.startsWith("A");       // still a string, with string operators
orders.c.symbol.is.AAPL;                   // known values complete in a console too

// @ts-expect-error `.is` lists known values only
orders.c.symbol.is.TSLA;
// @ts-expect-error a plain string column has no list to complete
orders.c.note.is;
// @ts-expect-error a closed domain rejects an unknown label, in a list as well (S25)
orders.filter((r) => r.side.isIn(["BUY", "HOLD"]));

// `valueCounts` is a verb: the value list is an ordinary frame (§4.4).
const bySide = orders.valueCounts("side");
type BySide = typeof bySide extends Frame<infer S> ? S : never;
assert<
  Equal<
    BySide,
    {
      readonly value: ColType<TEnum<"BUY" | "SELL">, false>;
      readonly count: ColType<TInt<64, false>, false>;
    }
  >
>();

const topVenues = orders.filter((r) => r.px.gt(0)).valueCounts("venue_id").sortBy("value").limit(20);
topVenues.sql();

// @ts-expect-error unknown column
orders.valueCounts("venue");

// v0.4: `distinctValues` is count-free, for public sealed option lists (§4.4, §12.2).
const distinctSymbols = orders.distinctValues("symbol", { search: param("q") }).limit(50);
type DistinctSymbols = typeof distinctSymbols extends Frame<infer S> ? S : never;
assert<
  Equal<
    DistinctSymbols,
    { readonly value: ColType<TStr<"AAPL" | "MSFT">, false> }
  >
>();
// @ts-expect-error unknown column
orders.distinctValues("sym");
// @ts-expect-error `order` belongs to valueCounts, not distinctValues
orders.distinctValues("symbol", { order: "count" });

// `info()` is pure: every column with its roles and domain.
const fields = orders.info().fields;
type ListDomain = NonNullable<(typeof fields)[number]["domain"]["list"]>;
type RangeDomain = NonNullable<(typeof fields)[number]["domain"]["range"]>;
assert<Equal<ListDomain["standing"], "closed" | "declared" | "observed">>();
assert<Equal<RangeDomain["standing"], "declared" | "observed">>(); // a range is never closed

async function discovery() {
  const sides = await orders.values("side");
  assert<Equal<typeof sides.values[number]["value"], "BUY" | "SELL">>();
  assert<Equal<typeof sides.complete, true | false | "unknown">>(); // L14: a list says whether it is complete

  // On a filtered frame, the values that remain: what a dependent control needs.
  const notes = await orders
    .filter((r) => r.side.is.BUY)
    .values("note", { search: "late", match: "contains", limit: 20 });
  assert<Equal<typeof notes.values[number]["value"], string | null>>();
  assert<Equal<typeof notes.values[number]["count"], bigint | undefined>>();

  // v0.4: count-free discovery read for public pages or large scans.
  const symbols = await orders.values("symbol", { counts: false, scan: "full" });
  assert<Equal<typeof symbols.values[number]["value"], "AAPL" | "MSFT" | (string & {})>>();

  // @ts-expect-error unknown column
  await orders.values("nope");

  const summary = await orders.describe({ columns: ["px", "note"], exact: true });
  assert<Equal<typeof summary.columns[number]["column"], "px" | "note">>();
  assert<Equal<typeof summary.complete, true | false | "unknown">>();
  assert<Equal<typeof summary.rows, bigint>>();

  // @ts-expect-error unknown column
  await orders.describe({ columns: ["pz"] });
}

// ---------------------------------------------------------------------------
// Parameters, optional filter parameters (S25, S26), and temporal `inRange`
// ---------------------------------------------------------------------------

// A parameter without a type takes the type and domain of the column beside it (S25).
const form = orders.filter((r) => [
  r.side.eq(param("side")),
  r.venue_id.isIn(param("venues")),
  r.px.between(param("lo"), param("hi")),
  r.ts.inRange(param("from"), param("to")),
]);
assert<Equal<typeof form, typeof orders>>();
const controls = form.sql().unbound;
assert<Equal<typeof controls[number]["many"], boolean>>();
assert<Equal<typeof controls[number]["required"], boolean>>();

// Optional parameters (S26): omitting one removes each criterion that mentions it.
const pReq = param("side");
const pOpt = param.optional("side");
assert<Equal<typeof pReq, Placeholder<"side", true>>>();
assert<Equal<typeof pOpt, OptionalPlaceholder<"side">>>();

const optForm = orders
  .filter((r) => [
    r.side.eq(param.optional("side")),
    r.venue_id.isIn(param.optional("venues")),
    r.ts.inRange(param.optional("from"), param("to")),
  ])
  .bind({
    side: undefined,
    venues: [1, 2],
    from: undefined,
    to: "2026-10-05T14:40:00Z",
  });
assert<Equal<typeof optForm, typeof orders>>();

// v0.4: `inRange` accepts relative time expressions (`ago`) and temporal columns.
const recentWindow = trades.c.ts.inRange(ago("7d"), ago("1h"));
assert<Equal<typeof recentWindow, Expr<TBool, false>>>();

const nullableTimes = tableRef("market", "events", {
  ts: t.DateTime64(3, "UTC"),
  cutoff: t.Nullable(t.DateTime64(3, "UTC")),
});
const nullableRange = nullableTimes.c.ts.inRange(ago("1d"), nullableTimes.c.cutoff);
assert<Equal<typeof nullableRange, Expr<TBool, true>>>();

// @ts-expect-error number is not a valid temporal bound for inRange
trades.c.ts.inRange(123, "2026-10-05T14:40:00Z");
// @ts-expect-error decimal column is not a temporal bound for inRange
trades.c.ts.inRange(trades.c.price, ago("1h"));

orders.assign((r) => ({ scaled: r.px.mul(param("k", t.Float64)) }));
// A typed optional parameter is never NULL: omission removes the criterion, so it keeps its type's nullability.
const optScaled = param.optional("k", t.Float64);
assert<Equal<typeof optScaled, LitExpr<TFloat, false>>>();
const optScaledExpr: Expr<TFloat, false> = optScaled;
void optScaledExpr;

// @ts-expect-error outside a comparison a parameter needs a type
orders.assign((r) => ({ scaled: r.px.mul(param("k")) }));
// @ts-expect-error optional untyped parameter is also rejected in arithmetic
orders.assign((r) => ({ scaled: r.px.mul(param.optional("k")) }));

// ---------------------------------------------------------------------------
// v0.4: Static `withRoles` hint narrowing (§4.3)
// ---------------------------------------------------------------------------

// Before `withRoles`, `trades.c.venue` is a plain string with no `.is` accessor.
// @ts-expect-error plain string column has no known labels
trades.c.venue.is;

const annotatedTrades = trades.withRoles({
  dimensions: [
    ["venue", { values: ["NYSE", "NASDAQ", "ARCA"] }],
    ["symbol", { labels: { dictionary: "ref.symbols", attribute: "name" } }],
  ],
});

type AnnotatedTrades = typeof annotatedTrades extends Frame<infer S> ? S : never;
assert<Equal<AnnotatedTrades["venue"], ColType<TStr<"NYSE" | "NASDAQ" | "ARCA">, false>>>();
assert<Equal<AnnotatedTrades["symbol"], ColType<TStr, false>>>(); // labels alone do not invent a hint list
annotatedTrades.c.venue.is.NYSE;
annotatedTrades.c.venue.str.startsWith("N");
annotatedTrades.filter((r) => r.venue.eq("BATS")); // suggestions never reject other strings

// @ts-expect-error `.is` lists declared values only
annotatedTrades.c.venue.is.BATS;
// @ts-expect-error dimension column must exist on the frame
trades.withRoles({ dimensions: [["unknown_col", { values: ["A"] }]] });
// @ts-expect-error a label source names a dictionary and one of its attributes
orders.withRoles({ dimensions: [["venue_id", { labels: { dictionary: "ref.venues" } }]] });

// ---------------------------------------------------------------------------
// Cost guard mode (§11.1) and sealed parameter options (§12.2)
// ---------------------------------------------------------------------------

async function guardModes() {
  const mode: GuardMode = "auto";
  await trades.head(10, { budget: { maxScanRows: 1_000_000, guardMode: mode } });
  await connect({ url: "https://ch.example", budget: { guardMode: "preflight" } });
  // The idle timeout of §9.4 is a fixed length, per connection.
  await connect({ url: "https://ch.example", idleTimeout: "30s" });
  await connect({ url: "https://ch.example", idleTimeout: [2, "minute"] });
  // @ts-expect-error invalid guardMode
  await trades.head(10, { budget: { guardMode: "never" } });
}

type SealedParam = EntryOf<"endpoints">["parameters"][number];
assert<Equal<SealedParam["options"], string | undefined>>();
assert<Equal<SealedParam["many"], true | undefined>>();
assert<Equal<SealedParam["required"], boolean>>();

const symbolOptions = orders.distinctValues("symbol", { search: param("q") }).limit(50);
const options: ParameterOptions = { form: { symbol: symbolOptions } };

// The spec's own examples (§4.3–§4.5), against the trades table above.
async function specExamples() {
  const chdf = await connect({ url: "https://ch.example" });
  const withLabels = chdf.annotate([
    {
      database: "market",
      table: "trades",
      roles: {
        dimensions: [
          ["venue_id", { labels: { dictionary: "ref.venues", attribute: "name" } }],
          ["status", { values: ["new", "filled", "cancelled"] }],
        ],
      },
    },
  ]);
  assert<Equal<typeof withLabels, typeof chdf>>();

  const day = trades.filter((r) => r.symbol.eq("SPY")).last("1d");
  const venues = await day.values("venue", { limit: 50 });
  const hits = await trades.values("symbol", { search: "AA" });
  assert<Equal<typeof venues.complete, true | false | "unknown">>();
  assert<Equal<typeof hits.values[number]["value"], string>>();
  await trades.last("7d").values("symbol");

  const q = trades.filter((r) => [r.side.eq(param("side")), r.venue.isIn(param("venues"))]);
  const unbound = q.sql().unbound;
  assert<Equal<typeof unbound[number]["name"], import("./contracts").ParamName>>();
}

async function catalogDiscovery() {
  const chdf = await connect({ url: "https://ch.example" });
  const tables = chdf.info().tables; // what is here, from metadata alone
  assert<Equal<typeof tables[number]["opened"], boolean>>();

  const seen = await chdf.observe([chdf.db.market.trades]); // a table handle names itself
  assert<Equal<typeof seen, typeof chdf>>();
  // @ts-expect-error a table is named by database and table
  await chdf.observe(["market.trades"]);

  // Loading observed values is explicit by default; "auto" is the opt-in (§4.5).
  const auto = await connect({
    url: "https://ch.example",
    observe: "auto",
    budget: { discoveryTables: 5 },
  });
  assert<Equal<typeof auto, typeof chdf>>();
  assert<Equal<typeof auto.info, () => import("./contracts").CatalogInfo>>();
  // @ts-expect-error the modes are "explicit" and "auto"
  await connect({ url: "https://ch.example", observe: true });
}

// ---------------------------------------------------------------------------
// v0.5: optional parameters inside criteria (S26)
// ---------------------------------------------------------------------------

const fx = param.optional("fx", t.Float64);
const optional26 = orders
  .filter((r) => [
    r.side.isIn(param.optional("excluded")).not(),              // a negated criterion goes with its `not`
    r.px.mul(fx).gt(100).or(r.side.is.BUY),                     // omitted, the `or` keeps its other operand
    r.ts.inRange(param.optional("from"), param.optional("to")), // each bound is a criterion of its own
  ])
  .groupBy("symbol")
  .agg((r) => ({ buys: r.px.sum().where(r.side.eq(param.optional("side"))) }))
  .bind({ excluded: undefined, fx: 1.1, from: undefined });
type Optional26 = typeof optional26 extends Frame<infer S> ? S : never;
assert<Equal<Optional26["buys"], ColType<TFloat, false>>>();
assert<Equal<CompiledQuery["unbound"][number]["required"], boolean>>();
assert<Equal<CompiledQuery["relative"][number]["type"], TypeText>>(); // a relative time says what to bind it as

// ---------------------------------------------------------------------------
// v0.5: whole-frame reduction, and verbs the v0.4 suite never called
// ---------------------------------------------------------------------------

const totals = trades.agg((r) => ({
  n: count(),
  volume: r.qty.sum(),
  last_px: r.price.last({ orderBy: ["ts", "seq"] }),
}));
type Totals = typeof totals extends Frame<infer S> ? S : never;
assert<
  Equal<
    Totals,
    {
      readonly n: ColType<TInt<64, false>, false>;
      readonly volume: ColType<TInt<64, false>, false>;
      readonly last_px: ColType<TDecimal, true>;
    }
  >
>();

const stacked = trades.union(trades.filter((r) => r.qty.gt(100))).distinct().cached("1m");
assert<Equal<typeof stacked, typeof trades>>();
const latest = trades.latestBy({ key: "symbol", orderBy: ["ts", "seq"] });
assert<Equal<typeof latest, typeof trades>>();
const share = trades.assign((r) => ({ share: r.qty.div(r.qty.sum().over({ by: "symbol" })) }));
type Share = typeof share extends Frame<infer S> ? S : never;
assert<Equal<Share["share"], ColType<TFloat, false>>>();

// @ts-expect-error union needs the same schema
trades.union(orders);
// @ts-expect-error select needs at least one name
trades.select();
// @ts-expect-error a law names at least one column
law.unique();
// @ts-expect-error a law is checked or assumed, not both
trades.expect(law.unique("symbol", "ts", "seq"), { check: true, assume: true });
// @ts-expect-error without counts there is nothing to order by but the value
orders.values("px", { counts: false, order: "count" });
// @ts-expect-error the server has no Nullable(Nullable(T))
t.Nullable(t.Nullable(t.String));

// A law stated mid-chain is evidence for what follows (§8.4): here, a total order for `shift`.
const lagged = trades
  .expect(law.unique("symbol", "ts", "seq"), { assume: true })
  .assign((r) => ({ prev: r.price.shift(1, { by: "symbol", orderBy: ["ts", "seq"] }) }));
type Lagged = typeof lagged extends Frame<infer S> ? S : never;
assert<Equal<Lagged["prev"], ColType<TDecimal, true>>>();

// ---------------------------------------------------------------------------
// v0.5: the free constructors (§5.3–§5.5)
// ---------------------------------------------------------------------------

const tiered = trades.assign((r) => ({
  rate: when([[r.qty.gt(1000), lit("0.0010", t.Decimal(18, 4))]], lit("0.0025", t.Decimal(18, 4))),
  raw: sql`${r.price} * ${2}`,
}));
type Tiered = typeof tiered extends Frame<infer S> ? S : never;
assert<Equal<Tiered["rate"], ColType<TDecimal, false>>>();
assert<Equal<Tiered["raw"], ColType<TOpaque, boolean>>>(); // opaque until `.as(type)`

const sketches = trades.groupBy("symbol").agg((r) => ({ u: aggFn.uniqCombined(r.symbol) }));
type Sketches = typeof sketches extends Frame<infer S> ? S : never;
assert<Equal<Sketches["u"], ColType<TOpaque, true>>>();

// ---------------------------------------------------------------------------
// v0.5: more of what the static types must reject
// ---------------------------------------------------------------------------

// @ts-expect-error a reduction and a row expression do not mix
trades.groupBy("symbol").agg((r) => ({ x: r.qty.sum().add(r.qty) }));
// @ts-expect-error a reduction is not a row expression: it needs a scope
trades.assign((r) => ({ x: r.qty.sum() }));
// @ts-expect-error a windowed reduction is a row expression, not a measure
trades.groupBy("symbol").agg((r) => ({ x: r.qty.sum().roll({ window: "1h" }) }));
// @ts-expect-error a reduction has no reduction of its own
trades.c.price.sum().sum();
// @ts-expect-error an Enum has no order
trades.c.side.gt("BUY");
// @ts-expect-error NULL is tested with isNull(), never compared
trades.c.fee.eq(null);
// @ts-expect-error a number is not comparable with a string
trades.c.qty.eq(trades.c.symbol);
// @ts-expect-error a placeholder is not a predicate
trades.filter(param("p"));
// Decision 0184: fillNull accepts untyped Placeholder (inferred from receiver type), still rejects incompatible types
const fillParamOk = trades.c.fee.fillNull(param("p"));
assert<Equal<typeof fillParamOk, Expr<TFloat, false>>>();
// @ts-expect-error fillNull rejects incompatible string literal on float column
trades.c.fee.fillNull("bad");
// @ts-expect-error there is no outer join
trades.join(quotes, { on: "symbol", how: "outer" });
// @ts-expect-error a bucket runs over a time column
trades.resample("5m", { on: "symbol" });

// S27: a decimal and a float do not compare, nor a Date and a DateTime: one side is cast. An integer compares with either number.
// @ts-expect-error a decimal does not compare with a float
trades.c.price.eq(trades.c.fee);
// @ts-expect-error a float does not compare with a decimal
trades.c.fee.lt(trades.c.price);
const numbersCompare = [trades.c.qty.ge(trades.c.fee), trades.c.price.le(trades.c.qty), trades.c.fee.eq(trades.c.qty)] as const;
assert<Equal<typeof numbersCompare, readonly [Expr<TBool, true>, Expr<TBool, false>, Expr<TBool, true>]>>();
// S2: an Enum has no order to compare by, on either side; it still equals a string by its label (decision 0036).
// @ts-expect-error a string is not ordered against an Enum
trades.c.symbol.lt(trades.c.side);
// @ts-expect-error a string is not ordered against an Enum, at or above
trades.c.venue.ge(trades.c.side);
const enumEquals = [trades.c.symbol.eq(trades.c.side), trades.c.side.ne(trades.c.venue), trades.c.symbol.lt(trades.c.venue)] as const;
assert<Equal<typeof enumEquals, readonly [Expr<TBool, false>, Expr<TBool, false>, Expr<TBool, false>]>>();
const days = tableRef("market", "days", { day: t.Date, day32: t.Date32, at: t.DateTime("UTC") });
// @ts-expect-error a Date does not compare with a DateTime
days.c.day.eq(days.c.at);
// @ts-expect-error a DateTime does not compare with a Date
days.c.at.ge(days.c.day32);
// @ts-expect-error a relative time is an instant, and no endpoint of a range over a Date
days.c.day.inRange(ago("7d"), "2026-10-05");
// @ts-expect-error a Date is no endpoint of a range over a DateTime
days.c.at.inRange(days.c.day, ago("1h"));
const sameKind = [days.c.day.eq(days.c.day32), days.c.day.inRange(days.c.day32, "2026-10-05"), days.c.at.inRange(ago("7d"), days.c.at)] as const;
assert<Equal<typeof sameKind, readonly [Expr<TBool, false>, Expr<TBool, false>, Expr<TBool, false>]>>();

// ---------------------------------------------------------------------------
// v0.5: what a plan holds (§3.1), and the codes that changed (§13)
// ---------------------------------------------------------------------------

// Stated laws, roles and types are nodes; nothing about them sits beside the root.
assert<Equal<"require" extends keyof Plan ? true : false, false>>();
assert<Equal<"expect" | "annotate" extends PlanNode["kind"] ? true : false, true>>();
assert<Equal<"as" extends ExprNode["kind"] ? true : false, true>>();
// `typed<S>()` is erased, so it is not a ledger entry; `.as(type)` is one.
assert<Equal<"typed" extends LedgerSource ? true : false, false>>();
assert<Equal<"as" extends LedgerSource ? true : false, true>>();
assert<Equal<"E-OFFLINE" | "E-PARAM" | "E-UNBOUND" extends ErrorCode ? true : false, true>>();

const roundTrip = parseSource(toSource(plan), { mode: "safe" });
assert<Equal<typeof roundTrip, Plan>>();
const loaded = loadPlan(JSON.parse(canonicalize(plan)) as unknown, { mode: "safe", maxNodes: 500, maxDepth: 50 });
const loadedHash = planHash(loaded);
assert<Equal<typeof loadedHash, string>>();

// ---------------------------------------------------------------------------
// v0.5: any frame, packs and builders (§5.6)
// ---------------------------------------------------------------------------

// A frame is invariant in its schema, so "a frame" is an `AnyFrame`.
const anyFrames: readonly AnyFrame[] = [trades, bars, untyped, orders];
const firstCompiled: CompiledQuery = anyFrames[0]!.bind({ k: "v" }).cached("30s").sql();
const firstCausal = anyFrames[0]!.checkCausal();
assert<Equal<typeof firstCompiled, CompiledQuery>>();
assert<Equal<typeof firstCausal, CausalCertificate>>();
const firstCollected: Promise<AnyTable> = anyFrames[0]!.collect();
void firstCollected;
const barsNode = build.planOf(bars);
const rebuilt = build.frame<Bars>(barsNode, bars);
assert<Equal<typeof rebuilt, typeof bars>>();

// The default pack shape is dynamic: in through `untyped()`, out through `typed<Out>()`.
declare const dynamicPack: FrameFn;
const viaPack = trades.untyped().pipe(dynamicPack).typed<Bars>();
assert<Equal<typeof viaPack, typeof bars>>();

// ---------------------------------------------------------------------------
// v0.5: the offline catalog, and binding a frame to a connection (§4.1)
// ---------------------------------------------------------------------------

async function offlineCatalog() {
  const model = catalog<Catalog>(snapshot); // no connection, no request (L10)
  const hits = model.db.market.trades.filter((r) => r.ok).select("symbol");
  hits.sql();
  const withRoles = model.annotate([]);
  assert<Equal<typeof withRoles, typeof model>>();
  // @ts-expect-error unknown table
  model.db.market.quotes;

  const chdf = await connect<Catalog>({ url: "https://ch.example", snapshot });
  const live = chdf.attach(hits); // the same frame, bound to a connection
  assert<Equal<typeof live, typeof hits>>();
  const offlineBars = chdf.attach(bars); // a `tableRef` frame runs once attached
  assert<Equal<typeof offlineBars, typeof bars>>();

  const fromLink = chdf.frame(parseSource("…", { mode: "safe" })); // a permalink becomes a frame only here (L11)
  assert<Equal<typeof fromLink, Frame>>();

  const dynamic = await connect({ url: "https://ch.example" });
  const consoles: readonly AnyConnection[] = [chdf, dynamic]; // a typed connection is an `AnyConnection`
  return [live, offlineBars, fromLink, consoles];
}

// ---------------------------------------------------------------------------
// SYN1 (decision 0080): Ibis+ chain ergonomics
// ---------------------------------------------------------------------------

const syn1Filtered = orders.filter({ symbol: "AAPL", side: ["BUY", "SELL"], px: param("p") });
assert<Equal<typeof syn1Filtered, typeof orders>>();
// @ts-expect-error closed enum domain rejected in filter record
orders.filter({ side: "HOLD" });
// @ts-expect-error unknown column rejected in filter record
orders.filter({ bogus: 1 });
// @ts-expect-error raw non-boolean Expr rejected in filter
orders.filter(orders.c.px);

const syn1Selected = orders.select({ sym: "symbol", p: "px", doubled: orders.c.px.mul(2) });
assert<Equal<typeof syn1Selected.c.sym, typeof orders.c.symbol>>();
assert<Equal<typeof syn1Selected.c.p, typeof orders.c.px>>();
// @ts-expect-error unknown source column in select record
orders.select({ sym: "nope" });

const syn1Assigned = orders.assign({ one: lit(1, t.Int32) });
assert<Equal<typeof syn1Assigned.c.one, Expr<TInt<32, true>, false>>>();

const syn1Agg = orders.agg({ n: count() });
assert<Equal<typeof syn1Agg.c.n, Expr<TInt<64, false>, false>>>();

const syn1Grouped = orders
  .groupBy((r) => ({ day: r.ts.dt.floor("1d", { tz: "UTC" }), sym: r.symbol }))
  .agg({ n: count() });
assert<Equal<typeof syn1Grouped.c.day, Expr<TTime, false>>>();
assert<Equal<typeof syn1Grouped.c.sym, typeof orders.c.symbol>>();
assert<Equal<typeof syn1Grouped.c.n, Expr<TInt<64, false>, false>>>();

const syn1Sorted = orders
  .sortBy(desc("px", { nulls: "first" }), asc("symbol"))
  .sortBy((r) => [r.ts.desc(), r.px.asc()]);
assert<Equal<typeof syn1Sorted, typeof orders>>();
// @ts-expect-error unknown column rejected in desc() passed to sortBy
orders.sortBy(desc("nope"));
// @ts-expect-error reduction has no desc()
orders.c.px.sum().desc();

const refMap = tableRef("market", "ref_map", { ticker: t.String, sector: t.String, px: t.Float64 });
const syn1Left = orders.leftJoin(refMap, { on: { symbol: "ticker" }, expect: "m:1" });
assert<Equal<typeof syn1Left.c.sector, Expr<TStr, true>>>();
assert<Equal<typeof syn1Left.c.px_right, Expr<TFloat, true>>>();
const syn1Semi = orders.semiJoin(refMap, { on: { symbol: "ticker" } });
assert<Equal<typeof syn1Semi, typeof orders>>();
const syn1Anti = orders.antiJoin(refMap, { on: { symbol: "ticker" } });
assert<Equal<typeof syn1Anti, typeof orders>>();
// @ts-expect-error unknown right key in mapped join
orders.leftJoin(refMap, { on: { symbol: "nope" } });
// @ts-expect-error how is not an option of leftJoin
orders.leftJoin(refMap, { on: { symbol: "ticker" }, how: "inner" });
// @ts-expect-error suffix is not an option of semiJoin
orders.semiJoin(refMap, { on: { symbol: "ticker" }, suffix: "_r" });

const syn1 = [syn1Filtered, syn1Selected, syn1Assigned, syn1Agg, syn1Grouped, syn1Sorted, syn1Left, syn1Semi, syn1Anti];

// ---------------------------------------------------------------------------
// SYN2: Predicate-typed where`...` and reductions inside expr in .agg() (decision 0081)
// ---------------------------------------------------------------------------

const syn2Pred = where`px > 100 and side = 'BUY'`;
assert<Equal<typeof syn2Pred, Expr<TBool, boolean>>>();

const syn2Filtered = orders
  .filter(where`px > 100 and side = 'BUY'`)
  .filter([where`px > 100`, where`symbol = ${param("sym")}`])
  .filter(expr`px > 100 and side = 'BUY'`)
  .filter(() => expr`px > 100`)
  .filter(where`px > 100`.and(where`side = 'BUY'`).not());
assert<Equal<typeof syn2Filtered, typeof orders>>();

// @ts-expect-error explicitly numeric expr formula rejected in filter
orders.filter(expr<TFloat>`px + 1`);
// @ts-expect-error fn opaque call rejected in filter
orders.filter(fn.isFinite!(orders.c.px));
// @ts-expect-error reduction cannot be interpolated into where formula
where`px > ${orders.c.px.sum()}`;

const syn2Agg = orders
  .groupBy("symbol")
  .agg({
    vwap: expr`sum(px * px) / sum(px)`,
    capRate: expr<TFloat>`sum(px) / count()`,
    big: count().where(where`px > 100`),
    bigShare: expr<TFloat>`${count().where(where`px > 100`)} / count()`,
  });
assert<Equal<typeof syn2Agg.c.vwap, Expr<TAny, boolean>>>();
assert<Equal<typeof syn2Agg.c.capRate, Expr<TFloat, boolean>>>();
assert<Equal<typeof syn2Agg.c.big, Expr<TInt<64, false>, false>>>();
assert<Equal<typeof syn2Agg.c.bigShare, Expr<TFloat, boolean>>>();

const syn2When = orders.assign({
  tier: when([[where`px > 100`, lit("hi", t.String)]], "lo"),
});
assert<Equal<typeof syn2When.c.tier, Expr<TStr, false>>>();

const syn2 = [syn2Pred, syn2Filtered, syn2Agg, syn2When];

// ---------------------------------------------------------------------------
// SYN3: Declarative semantic model, summarize(), rollup(), validated JSON requests (decision 0082)
// ---------------------------------------------------------------------------

type Syn3Catalog = {
  market: {
    orders: typeof orders extends Frame<infer S> ? S : never;
    ref_map: typeof refMap extends Frame<infer S> ? S : never;
  };
};
type Syn3Semantics = {
  market: {
    orders: {
      readonly measures: "trades" | "notional" | "vwap";
      readonly dimensions: "day";
      readonly relations: { readonly ref: "market.ref_map" };
    };
  };
};

const syn3Cat = catalog<Syn3Catalog>(snapshot);
const syn3Model = createModel<Syn3Catalog, Syn3Semantics>(syn3Cat, {
  market: {
    orders: {
      measures: (r) => ({ trades: count(), notional: r.px.sum() }),
      dimensions: (r) => ({ day: r.ts.dt.floor("1d", { tz: "UTC" }) }),
      relations: { ref: { to: { table: "ref_map" }, on: { symbol: "ticker" }, expect: "m:1" } },
    },
    ref_map: { unique: ["ticker"] },
  },
});
assert<Equal<typeof syn3Model, SemanticModel<Syn3Catalog, Syn3Semantics>>>();

const syn3Sum1 = syn3Model.db.market.orders.summarize({
  by: ["symbol", "day", "ref.sector"],
  measures: ["trades", "vwap"],
  where: { side: "BUY" },
  orderBy: desc("trades"),
  limit: 20,
});
const syn3Sum2 = summarize(orders, { by: "symbol", measures: { n: count() } });
const syn3Piped = orders.pipe(summarize({ by: "symbol", measures: { n: count() } }));
const syn3Roll1 = syn3Model.db.market.orders.rollup({ by: "symbol", columns: ["px"] });
const syn3Roll2 = rollup(orders, { by: "symbol" });
const syn3RollPiped = orders.pipe(rollup({ by: "symbol" }));

const syn3Policy: RequestPolicy = {
  allowTables: ["market.orders"],
  allowMeasures: ["trades", "vwap"],
  allowDimensions: ["symbol", "day", "ref.sector"],
  allowRelations: ["ref"],
  maxLimit: 100,
};
const syn3Validated: AnalyticalRequest = validateRequest(syn3Model, { from: "orders", by: ["symbol"], measures: ["trades"] }, syn3Policy);
const syn3FromReq = fromRequest(syn3Model, syn3Validated, syn3Policy);
const syn3Desc: ModelDescription = syn3Model.describe();
const syn3Overlay: readonly TableSemanticsOverlay[] = semanticOverlay(syn3Cat, {
  market: { orders: { measures: { trades: count() } } },
});
const syn3NoOverlay = createModel(syn3Cat);
assert<Equal<typeof syn3NoOverlay, SemanticModel<Syn3Catalog>>>();
const syn3CallbackFree = createModel(syn3Cat, {
  market: { orders: { measures: { n: count() }, dimensions: { s: orders.c.side } } },
});
const syn3CallbackFreeSum = syn3CallbackFree.db.market.orders.summarize({ by: "s", measures: ["n"] });
assert<Equal<typeof syn3CallbackFreeSum, Frame<{ readonly s: ColType<TEnum<"BUY" | "SELL">, false>; readonly n: ColType<TInt<64, false>, false> }>>>();
// @ts-expect-error inline createModel() infers measure names and rejects typos without explicit Sem (#578, decision 0192)
syn3CallbackFree.db.market.orders.summarize({ measures: ["n_typo"] });

// @ts-expect-error unknown declared measure rejected on typed SemanticTable
syn3Model.db.market.orders.summarize({ measures: ["nope"] });
// @ts-expect-error relation expect cannot be fan-out m:m
createModel(syn3Cat, { market: { orders: { relations: { bad: { to: { table: "ref_map" }, on: "symbol", expect: "m:m" } } } } });
// @ts-expect-error unknown column rejected in rollup() columns
syn3Model.db.market.orders.rollup({ columns: ["nope"] });
// @ts-expect-error NoInfer prevents overlay from widening catalog to accept unknown table (#312)
createModel(syn3Cat, { market: { bogus: { measures: { n: count() } } } });
// @ts-expect-error NoInfer prevents semanticOverlay from widening catalog (#312)
semanticOverlay(syn3Cat, { market: { bogus: { measures: { n: count() } } } });

const core0015Roles: Roles = {
  measures: [
    ["px", { kind: "nonAdditive", reason: "yield", unit: "bps", currency: "USD", currencyColumn: "side", unitColumn: "symbol", qualifiedBy: ["symbol"], unitMultiplier: 100 }],
    ["qty", { kind: "snapshot", entityKey: ["symbol"], currency: "USD", currencyColumn: "side", qualifiedBy: ["symbol"], unitMultiplier: 1 }],
  ],
};

// Wave C1 (decision 0137): static return schema preservation on summarize(), cross-relation & derived measures, having, nested WhereExpr, RLS RequestPolicy, cursor, totals, compare
const c1StaticFilter = syn3Sum1.filter((r) => [r.symbol.eq("AAPL"), r.trades.gt(10), r["ref.sector"].eq("Tech")]);
const c1StaticAssign = syn3Sum1.assign((r) => ({ spread: r.vwap.sub(100) }));
const c1StaticSort = syn3Sum1.sortBy("symbol", desc("trades"));
const c1StandaloneStatic = syn3Sum2.filter((r) => [r.symbol.eq("AAPL"), r.n.gt(0)]);
// @ts-expect-error unknown column rejected on statically narrowed summarize() output
syn3Sum1.filter((r) => r.nonexistent.eq(1));

const dynCols: string[] = ["symbol"];
const c1DynamicFallback = syn3Model.db.market.orders.summarize({ by: dynCols, measures: ["trades"] });
assert<Equal<typeof c1DynamicFallback, Frame<Schema>>>();

const c1ModelV2 = createModel<Syn3Catalog, Syn3Semantics>(syn3Cat, {
  market: {
    orders: {
      relations: { ref: { to: { table: "ref_map" }, on: { symbol: "ticker" }, expect: "m:1" } },
      dimensions: (r) => ({ sector: r["ref.sector"] }),
      measures: (r) => ({
        trades: { expr: count(), description: "Trade count", role: { kind: "additive" } },
        notional: r.px.mul(r["ref.mult"]).sum(),
        vwap: { kind: "derived", expr: (m) => m.notional.div(m.trades) },
      }),
    },
    ref_map: { unique: ["ticker"] },
  },
});
const c1Features = c1ModelV2.db.market.orders.summarize({
  by: ["symbol"],
  measures: ["trades", "vwap"],
  having: [{ or: [{ col: "trades", op: "gt", value: 5 }, { not: { col: "vwap", op: "lt", value: 10 } }] }],
  timeRange: { from: "2026-01-01", to: "2026-01-07" },
  every: "1d",
  on: "ts",
  compare: { shift: "7d", suffix: "_prev" },
  orderBy: [desc("trades"), "symbol"],
  cursor: { trades: 100, symbol: "AAPL" },
  totals: true,
  limit: 25,
});
const c1PolicyV2: RequestPolicy = {
  allowTables: ["market.orders"],
  allowMeasures: ["trades", "vwap"],
  allowFilterDimensions: ["symbol", "side"],
  allowGroupDimensions: ["symbol"],
  allowRelations: ["ref"],
  requiredFilters: [{ col: "side", op: "notIn", values: ["TEST"] }],
  requireTimeRange: true,
  maxWindow: "30d",
  maxGroupBy: 3,
  maxHops: 2,
  maxWhereClauses: 10,
  maxLimit: 100,
};
const c1ReqV2: AnalyticalRequest = validateRequest(
  c1ModelV2,
  {
    from: "orders",
    by: ["symbol"],
    measures: ["trades", "vwap"],
    where: [{ or: [{ col: "symbol", op: "icontains", value: "aa" }, { col: "side", op: "notIn", values: ["CANCEL"] }] }],
    having: [{ col: "trades", op: "gte", value: 2 }],
    timeRange: { from: "2026-01-01", to: "2026-01-07" },
    orderBy: [{ by: "trades", dir: "desc" }],
    cursor: { trades: 50 },
    totals: true,
  },
  c1PolicyV2,
);

const syn3 = [
  syn3Model,
  syn3Sum1,
  syn3Sum2,
  syn3Piped,
  syn3Roll1,
  syn3Roll2,
  syn3RollPiped,
  syn3Validated,
  syn3FromReq,
  syn3Desc,
  syn3Overlay,
  syn3CallbackFree,
  core0015Roles,
  c1StaticFilter,
  c1StaticAssign,
  c1StaticSort,
  c1StandaloneStatic,
  c1DynamicFallback,
  c1ModelV2,
  c1Features,
  c1PolicyV2,
  c1ReqV2,
];

// ---------------------------------------------------------------------------
// M2 expression ergonomics (decision 0107): now(), dt.diff(), round(), str.concat()
// ---------------------------------------------------------------------------

const m2Events = tableRef("market", "events", {
  id: t.UInt32,
  name: t.String,
  tag: t.Nullable(t.String),
  px: t.Decimal(18, 4),
  fee: t.Nullable(t.Float64),
  ts: t.DateTime64(3, "UTC"),
  closed_at: t.Nullable(t.DateTime("UTC")),
  d: t.Date,
  d_end: t.Nullable(t.Date32),
});

const m2Now = now();
assert<Equal<typeof m2Now, LitExpr<TTime, false>>>();
const m2NowExpr: Expr<TTime, false> = m2Now;
void m2NowExpr;
const m2Unit: TimeDiffUnit = "h";

const m2Rounded = m2Events.select((r) => ({
  id0: r.id.round(),
  idNeg: r.id.round(-1),
  px2: r.px.round(2),
  fee1: r.fee.round(1),
  // @ts-expect-error round is only on numeric expressions
  badStr: r.name.round(),
}));
assert<Equal<typeof m2Rounded.c.id0, Expr<TInt<32, false>, false>>>();
assert<Equal<typeof m2Rounded.c.idNeg, Expr<TInt<32, false>, false>>>();
assert<Equal<typeof m2Rounded.c.px2, Expr<TDecimal, false>>>();
assert<Equal<typeof m2Rounded.c.fee1, Expr<TFloat, true>>>();

const m2RoundedAgg = m2Events.agg((r) => ({
  avgFee: r.fee.mean().round(2),
  avgPx: r.px.mean().round(2),
  maxId: r.id.max().round(-1),
}));
assert<Equal<typeof m2RoundedAgg.c.avgFee, Expr<TFloat, true>>>();
assert<Equal<typeof m2RoundedAgg.c.avgPx, Expr<TDecimal, true>>>();
assert<Equal<typeof m2RoundedAgg.c.maxId, Expr<TInt<32, false>, true>>>();

const m2Concat = m2Events.select((r) => ({
  plain: r.name.str.concat("-", "ok"),
  prefixed: lit("#", t.String).str.concat(r.id.cast(t.String)),
  withNull: r.name.str.concat(":", r.tag),
  onNull: r.tag.str.concat("!"),
  // @ts-expect-error str.concat requires at least one part
  empty: r.name.str.concat(),
  // @ts-expect-error str.concat rejects numeric parts
  badPart: r.name.str.concat(r.id),
}));
assert<Equal<typeof m2Concat.c.plain, Expr<TStr, false>>>();
assert<Equal<typeof m2Concat.c.prefixed, Expr<TStr, false>>>();
assert<Equal<typeof m2Concat.c.withNull, Expr<TStr, true>>>();
assert<Equal<typeof m2Concat.c.onNull, Expr<TStr, true>>>();

const m2Diff = m2Events.select((r) => ({
  ageH: now().dt.diff(r.ts, m2Unit),
  ageLit: r.ts.dt.diff("2026-01-01T00:00:00Z", "s"),
  ageParam: r.ts.dt.diff(param("since"), "ms"),
  closedH: r.closed_at.dt.diff(r.ts, "h"),
  days: r.d.dt.diff("2026-01-01", "d"),
  weeks: r.d_end.dt.diff(r.d, "w"),
  // @ts-expect-error DateAccessors.dt.diff does not accept sub-day units
  badDateUnit: r.d.dt.diff("2026-01-01", "h"),
  // @ts-expect-error TimeAccessors.dt.diff rejects Date expressions
  badMixed1: r.ts.dt.diff(r.d, "d"),
  // @ts-expect-error DateAccessors.dt.diff rejects Time expressions
  badMixed2: r.d.dt.diff(r.ts, "d"),
  // @ts-expect-error unknown time diff unit rejected
  badUnit: r.ts.dt.diff(now(), "bad"),
  diffCalendarMo: r.ts.dt.diff(now(), "mo", { tz: "UTC" }),
  diffCalendarQ: r.ts.dt.diff(now(), "q"),
  diffCalendarY: r.ts.dt.diff(now(), "y", { tz: "America/New_York" }),
  // @ts-expect-error fixed time diff unit rejects tz option
  badFixedDiffTz: r.ts.dt.diff(now(), "h", { tz: "UTC" }),
  dateDiffMo: r.d.dt.diff(lit("2026-01-01", t.Date), "mo"),
  dateDiffQ: r.d.dt.diff(lit("2026-01-01", t.Date), "q"),
  dateDiffY: r.d.dt.diff(lit("2026-01-01", t.Date), "y"),
  // @ts-expect-error date diff rejects tz option
  badDateDiffTz: r.d.dt.diff(lit("2026-01-01", t.Date), "mo", { tz: "UTC" }),
  addMonthsTz: r.ts.addMonths(1, { tz: "UTC" }),
  addDaysTz: r.ts.addDays(2, { tz: "America/New_York" }),
  addYearsTs: r.ts.addYears(1, { tz: "UTC" }),
  addWeeksTs: r.ts.addWeeks(2),
  startOfWeekTs: r.ts.startOfWeek({ tz: "UTC" }),
  startOfMonthTs: r.ts.startOfMonth(),
  startOfYearTs: r.ts.startOfYear({ tz: "America/New_York" }),
  endOfQuarterTs: r.ts.endOfQuarter(),
  endOfYearTs: r.ts.endOfYear({ tz: "UTC" }),
  addYearsDate: r.d.addYears(1),
  addWeeksDate: r.d.addWeeks(2),
  startOfWeekDate: r.d.startOfWeek(),
  startOfMonthDate: r.d.startOfMonth(),
  startOfYearDate: r.d.startOfYear(),
  endOfQuarterDate: r.d.endOfQuarter(),
  endOfYearDate: r.d.endOfYear(),
  // @ts-expect-error Date addMonths rejects tz option
  badDateAddMonthsTz: r.d.addMonths(1, { tz: "UTC" }),
  // @ts-expect-error Date addDays rejects tz option
  badDateAddDaysTz: r.d.addDays(1, { tz: "UTC" }),
  // @ts-expect-error Date addYears rejects tz option
  badDateAddYearsTz: r.d.addYears(1, { tz: "UTC" }),
  // @ts-expect-error Date startOfWeek rejects tz option
  badDateStartOfWeekTz: r.d.startOfWeek({ tz: "UTC" }),
  // @ts-expect-error Date endOfYear rejects tz option
  badDateEndOfYearTz: r.d.endOfYear({ tz: "UTC" }),
}));
assert<Equal<typeof m2Diff.c.ageH, Expr<TFloat, false>>>();
assert<Equal<typeof m2Diff.c.ageLit, Expr<TFloat, false>>>();
assert<Equal<typeof m2Diff.c.ageParam, Expr<TFloat, false>>>();
assert<Equal<typeof m2Diff.c.closedH, Expr<TFloat, true>>>();
assert<Equal<typeof m2Diff.c.days, Expr<TFloat, false>>>();
assert<Equal<typeof m2Diff.c.weeks, Expr<TFloat, true>>>();

// ---- M2 ergonomics batch 2: Roles.uniqueKeys (#195) & numbered t.Enum/Enum8/Enum16 (#211, decision 0108) ----

assert<Equal<"uniqueKeys" extends LedgerSource ? true : false, true>>();
assert<Equal<"model" extends LedgerSource ? true : false, true>>();
const keyedTbl = tableRef("m", "items", {
  id: t.UInt32,
  eAuto: t.Enum({ b: 1, a: 2, c: -3 }),
  e8Seq: t.Enum8("x", "y"),
  e8Map: t.Enum8({ low: -128, high: 127 }),
  e16Seq: t.Enum16("p", "q"),
  e16Map: t.Enum16({ min: -32768, max: 32767 }),
}).withRoles({ entityKeys: ["id"], uniqueKeys: true, assumptions: ["test: model assumption"] });
type KeyedTbl = typeof keyedTbl extends Frame<infer S> ? S : never;
assert<Equal<KeyedTbl["eAuto"], ColType<TEnum<"a" | "b" | "c">, false>>>();
assert<Equal<KeyedTbl["e8Seq"], ColType<TEnum<"x" | "y">, false>>>();
assert<Equal<KeyedTbl["e8Map"], ColType<TEnum<"low" | "high">, false>>>();
assert<Equal<KeyedTbl["e16Seq"], ColType<TEnum<"p" | "q">, false>>>();
assert<Equal<KeyedTbl["e16Map"], ColType<TEnum<"min" | "max">, false>>>();
keyedTbl.filter((r) => [r.eAuto.is.c, r.e8Map.eq("low"), r.e16Map.isIn(["min", "max"])]);
// @ts-expect-error numbered Enum still closes its domain against unknown labels
keyedTbl.filter((r) => r.eAuto.eq("d"));
// @ts-expect-error Enum record values must be numbers
t.Enum({ a: "1" });
// @ts-expect-error uniqueKeys must be a boolean
keyedTbl.withRoles({ uniqueKeys: "yes" });

// M3 ergonomics (decision 0110): parameterized str.* matchers (#155) and SimpleAggregateFunction ChDtype (#131).
const m3StrParams = orders.filter((r) => [
  r.symbol.str.contains(param("q")),
  r.symbol.str.startsWith(param.optional("pre")),
  r.symbol.str.endsWith(param("suf")),
  r.symbol.str.like(param.optional("pat")),
]);
assert<Equal<typeof m3StrParams, typeof orders>>();
// @ts-expect-error numeric literal rejected by str.contains
orders.filter((r) => r.symbol.str.contains(123));
// Decision 0184: str.like accepts Expr<TStr>, while str.split stays constant-only
const m3LikeExpr = orders.filter((r) => r.symbol.str.like(r.symbol));
assert<Equal<typeof m3LikeExpr, typeof orders>>();
// @ts-expect-error column expression rejected by str.split (ClickHouse splitByString requires constant separator)
orders.select((r) => ({ parts: r.symbol.str.split(r.symbol) }));
const m3SafDtype: ChDtype = { kind: "simpleAggregateFunction", fn: "sum", inner: { kind: "int", bits: 64, signed: false } };

// M3 owner rulings (decision 0111): core typed dictGet (O-20) and values/describe opt-in window (O-22).
const m3DictFrame = orders.assign((r) => ({
  venueOpaque: dictGet("ref.venues", "name", r.venue_id),
  venueStr: dictGet<TStr, false>("ref.venues", "name", r.venue_id, { default: "UNKNOWN" }).str.upper(),
  venueNull: dictGet("ref.venues", "name", r.venue_id, { orNull: true }),
  composite: dictGet("ref.rates", "rate", [r.symbol, r.venue_id], { default: param("fallback") }),
}));
type M3Dict = typeof m3DictFrame extends Frame<infer S> ? S : never;
assert<Equal<M3Dict["venueOpaque"], ColType<TOpaque, boolean>>>();
assert<Equal<M3Dict["venueStr"], ColType<TStr, false>>>();
// @ts-expect-error dictGet rejects combining orNull and default
dictGet("ref.venues", "name", orders.c.venue_id, { orNull: true, default: "x" });
// @ts-expect-error dictGet requires at least one key in a composite tuple
dictGet("ref.venues", "name", []);

async function m3WindowDiscovery() {
  const wVals = await orders.values("symbol", { window: "7d", limit: 20 });
  assert<Equal<typeof wVals.values[number]["label"], string | undefined>>();
  await orders.values("symbol", { window: [24, "hour"] });
  const wDesc = await orders.describe({ window: "7d", columns: ["px"] });
  assert<Equal<typeof wDesc.columns[number]["column"], "px">>();
  // @ts-expect-error values({ window }) requires a fixed duration, not a calendar duration
  await orders.values("symbol", { window: "1mo" });
  // @ts-expect-error describe({ window }) requires a fixed duration, not a calendar duration
  await orders.describe({ window: "1mo" });
}

// Decision 0118 (#356, #357): bare JS literals in when() and expanded LocalFrame verbs.
const whenBare = trades.assign((r) => ({
  tier: when([[r.qty.gt(100), "large"], [r.qty.gt(10), "mid"]], "small"),
  flag: when([[r.qty.gt(0), true]], false),
  score: when([[r.qty.gt(0), 1.5]], 0),
  big: when([[r.qty.gt(0), 10n]], 0n),
  mixed: when([[r.qty.gt(0), r.qty]], 0),
  mixedFirstLit: when([[r.qty.eq(0), 0]], r.qty),
}));
type WhenBareS = typeof whenBare extends Frame<infer S> ? S : never;
assert<Equal<WhenBareS["tier"], ColType<TStr, false>>>();
assert<Equal<WhenBareS["flag"], ColType<TBool, false>>>();
assert<Equal<WhenBareS["score"], ColType<TFloat, false>>>();
assert<Equal<WhenBareS["big"], ColType<TInt<64, true>, false>>>();
assert<Equal<WhenBareS["mixed"], ColType<TInt<32, false>, false>>>();
assert<Equal<WhenBareS["mixedFirstLit"], ColType<TInt<32, false>, false>>>();
// @ts-expect-error when() rejects mixed incompatible bare JS literals
when([[trades.c.qty.gt(0), "yes"], [trades.c.qty.eq(0), 42]]);

declare const localTblA: Table<{ readonly id: ColType<TInt<32, true>, false>; readonly px: ColType<TFloat, false>; readonly tag: ColType<TStr, false> }>;
declare const localTblB: Table<{ readonly bid: ColType<TInt<32, true>, false>; readonly tag: ColType<TStr, false>; readonly score: ColType<TInt<32, true>, false> }>;
const localExpanded = toLocal(localTblA)
  .assign((r) => ({ twice: r.px.mul(2) }))
  .drop("px")
  .rename({ tag: "label" })
  .distinct()
  .leftJoin(localTblB, { on: { id: "bid" }, suffix: "_b" })
  .limit(5, { offset: 1 })
  .collect();
type LocalExpS = typeof localExpanded extends Table<infer S> ? S : never;
assert<Equal<LocalExpS["twice"], ColType<TFloat, false>>>();
assert<Equal<LocalExpS["label"], ColType<TStr, false>>>();
assert<Equal<LocalExpS["score"], ColType<TInt<32, true>, true>>>();
// @ts-expect-error LocalFrame.drop rejects unknown column name
toLocal(localTblA).drop("nope");

const localWaveH = toLocal(localTblA)
  .union(localTblA)
  .limitBy(2, { by: "tag", offset: 0 })
  .latestBy({ key: "tag", orderBy: ["id"] })
  .join(localTblB, { on: { id: "bid" }, how: "full", suffix: "_b" })
  .agg((r) => ({ n: count(), med: r.px.median(), uniqTag: r.tag.nunique() }))
  .collect();
type LocalWaveHS = typeof localWaveH extends Table<infer S> ? S : never;
assert<Equal<LocalWaveHS["n"], ColType<TInt<64, false>, false>>>();
assert<Equal<LocalWaveHS["med"], ColType<TFloat, true>>>();
assert<Equal<LocalWaveHS["uniqTag"], ColType<TInt<64, false>, false>>>();
const localFullCols = toLocal(localTblA).join(localTblB, { on: { id: "bid" }, how: "full" }).collect();
type LocalFullS = typeof localFullCols extends Table<infer S> ? S : never;
assert<Equal<LocalFullS["px"], ColType<TFloat, true>>>();
assert<Equal<LocalFullS["score"], ColType<TInt<32, true>, true>>>();
// @ts-expect-error LocalFrame.limitBy rejects unknown by column
toLocal(localTblA).limitBy(1, { by: "nope" });

// Decision 0119 (#358): TInt numeric suggestions (SuggestNum) + curated fn/aggFn autocomplete.
declare const httpFrame: Frame<{
  readonly status: ColType<TInt<16, false, 200 | 404 | 500>, false>;
  readonly path: ColType<TStr, false>;
}>;
const httpFiltered = httpFrame.filter((r) => [
  r.status.eq(200),
  r.status.eq(201), // unlisted number still accepted (soft suggestion)
  r.status.isIn([200, 404, 503]),
]);
const fnCurated = httpFrame.select((r) => ({
  h: fn.cityHash64(r.path).as(t.UInt64),
  custom: fn.myCustomServerFn!(r.path).as(t.String),
}));
const aggCurated = httpFrame.agg((r) => ({
  top: aggFn.argMax(r.path, r.status).as(t.String),
}));
assert<Equal<typeof httpFiltered, typeof httpFrame>>();

// Decision 0131 (#396): governance provenance, SealedGovernance, strict seal flags, model roles & asof relations.
assert<"A-MODEL-ASSUMPTION" extends import("./contracts").AdvisoryCode ? true : false>();
assert<"A-NONCAUSAL" extends import("./contracts").AdvisoryCode ? true : false>();
assert<"A-SCHEME-MISMATCH" extends import("./contracts").AdvisoryCode ? true : false>();
const idRoleScheme: import("./contracts").IdentifierRole = { scheme: "account" };
const idRoleOff: import("./contracts").IdentifierRole = { enabled: false };
const rolesWithIds: import("./contracts").Roles = { identifiers: [["account_no", idRoleScheme], ["legacy_id", idRoleOff]] };
const idFramed = httpFrame.withRoles({ identifiers: [["path", { scheme: "route" }]] });
assert<Equal<typeof idFramed, typeof httpFrame>>();
const govSealOpts: import("./contracts").SealOptions = {
  target: "handlers",
  requireCausal: true,
  noAssumptions: true,
  failOnAdvisory: true,
};
type ManifestGov = import("./contracts").SealManifest["queries"][number]["governance"];
assert<Equal<ManifestGov, import("./contracts").SealedGovernance | undefined>>();
const asofRel: import("./contracts").AsofRelationDef = {
  kind: "asof",
  to: { table: "fx_rates" },
  on: ["ccy"],
  time: ["date", "rate_date"],
  direction: "backward",
  tolerance: "7d",
  allowExact: true,
};
const m2Ergonomics = [m2Now, m2Rounded, m2RoundedAgg, m2Concat, m2Diff, keyedTbl, m3StrParams, m3SafDtype, m3DictFrame, m3WindowDiscovery, whenBare, localExpanded, httpFiltered, fnCurated, aggCurated, rolesWithIds, idFramed, govSealOpts, asofRel];

// Frame.tap / LocalFrame.tap preserve receiver type and receive exact frame type (decision 0133)
const tappedFrame = trades.tap((f) => {
  assert<Equal<typeof f, typeof trades>>();
  f.info();
  f.roles();
  f.checkCausal();
});
assert<Equal<typeof tappedFrame, typeof trades>>();

declare const localTapTable: Table<{ readonly symbol: ColType<TStr, false>; readonly price: ColType<TFloat, false> }>;
const localTapInit = toLocal(localTapTable);
const tappedLocal = localTapInit.tap((f) => {
  assert<Equal<typeof f, typeof localTapInit>>();
  f.info();
  f.describe();
});
assert<Equal<typeof tappedLocal, typeof localTapInit>>();

// Wave B1 (decision 0134): Transport resilience options & structured ChdfError metadata
assert<Equal<"E-NETWORK" | "E-ABORTED" extends ErrorCode ? true : false, true>>();
declare const b1Err: ChdfError;
assert<Equal<typeof b1Err.httpStatus, number | undefined>>();
assert<Equal<typeof b1Err.retryable, boolean | undefined>>();
const b1Retry: RetryOptions = { maxAttempts: 3, baseDelayMs: 150, maxDelayMs: 2_000 };
const b1Connect: ConnectOptions = {
  url: "https://ch.example",
  retry: b1Retry,
  headerTimeout: "10s",
  timeout: "60s",
  logComment: "tenant=acme",
  headers: { "X-Tenant-Id": "acme" },
  settings: { max_threads: 4, use_query_cache: true },
  cache: { memoryBytes: 1_000_000, persistent: true, identity: "user-123" },
};
const b1Exec: ExecOptions = {
  headerTimeout: "5s",
  timeout: "30s",
  logComment: "trace=123",
  headers: { "X-Request-Id": "123" },
  settings: { max_threads: 2 },
};

// Wave B2 (decision 0135): Sealed parity options, stripGovernance, EndpointSpec & Web-Fetch createSealedHandler
const b2EndpointOpts: import("./contracts").EndpointTransportOptions = {
  manifest: {} as import("./contracts").SealManifest,
  url: "https://ch.example",
  waitEndOfQuery: false,
  headerTimeout: "5s",
  timeout: "30s",
  retry: b1Retry,
  headers: { "X-Trace-Id": "abc" },
  arrow: true,
};
const b2ClientOpts: import("./contracts").SealedClientOptions = {
  url: "https://ch.example",
  waitEndOfQuery: false,
  retry: false,
  cache: { maxEntries: 32, maxBytes: 4_000_000 },
  arrow: true,
};
const b2SealOpts: import("./contracts").SealOptions = {
  target: "endpoints",
  format: "negotiated",
  stripGovernance: true,
};
declare const b2SealOut: import("./contracts").SealOutput;
assert<Equal<typeof b2SealOut.governance, Readonly<Record<string, import("./contracts").SealedGovernance>> | undefined>>();
declare const b2Specs: readonly import("./contracts").EndpointSpec[];
const b2HandlerOpts: import("./contracts").SealedHandlerOptions = {
  url: "https://ch.example",
  basePath: "/api/chdf",
  waitEndOfQuery: false,
  arrow: true,
  maxBodyBytes: 512_000,
  exposeUpstreamErrors: false,
  authorize: async (_req, ep) => {
    const alias: string = ep.alias;
    return alias ? { tenant: "acme" } : new Response("denied", { status: 403 });
  },
};
const b2Handler = createSealedHandler(b2Specs, b2HandlerOpts);
assert<Equal<typeof b2Handler, (request: Request) => Promise<Response>>>();

// ---------------------------------------------------------------------------
// Wave B3 (#420, decision 0136): lit(null, type), aggFn.*.with(), Frame.final()
// ---------------------------------------------------------------------------

const b3NullInt = lit(null, t.Int64);
const b3NullNullable = lit(null, t.Nullable(t.String));
const b3NonNull = lit(5, t.Int64);
assert<Equal<typeof b3NullInt, LitExpr<TInt<64, true>, true>>>();
assert<Equal<typeof b3NullNullable, LitExpr<TStr, true>>>();
assert<Equal<typeof b3NonNull, LitExpr<TInt<64, true>, false>>>();
const b3AsExpr: Expr<TInt<64, true>, false> = b3NonNull;
void b3AsExpr;

const b3ParamAgg = aggFn.topK.with(3)(trades.c.symbol);
const b3MultiParamAgg = aggFn.quantiles.with(0.5, 0.95)(trades.c.price);
assert<Equal<typeof b3ParamAgg, Agg<TOpaque, true>>>();
assert<Equal<typeof b3MultiParamAgg, Agg<TOpaque, true>>>();

const b3Final = trades.final();
assert<Equal<typeof b3Final, typeof trades>>();

// ---- Wave C3: array builtins, explode, t.JSON/jsonPath, t.Tuple/tupleAt, collate (decision 0139) ----

const c3Tbl = tableRef("market", "c3_types", {
  sym: t.String,
  tags: t.Array(t.Nullable(t.String)),
  matrix: t.Array(t.Array(t.Int32)),
  payload: t.JSON,
  rawJson: t.String,
  pair: t.Tuple(t.String, t.Nullable(t.Int64)),
});

const c3ArrExists = c3Tbl.c.tags.arr.exists((s) => s.notNull());
const c3ArrAll = c3Tbl.c.tags.arr.all((s) => s.notNull());
const c3ArrDistinct = c3Tbl.c.tags.arr.distinct();
const c3ArrSort = c3Tbl.c.tags.arr.sort();
const c3ArrFlatten = c3Tbl.c.matrix.arr.flatten();
assert<Equal<typeof c3ArrExists, Expr<TBool, false>>>();
assert<Equal<typeof c3ArrAll, Expr<TBool, false>>>();
assert<Equal<typeof c3ArrDistinct, Expr<TArray<TStr, false>, false>>>();
assert<Equal<typeof c3ArrSort, Expr<TArray<TStr, true>, false>>>();
assert<Equal<typeof c3ArrFlatten, Expr<TArray<TInt<32, true>, false>, false>>>();

const c3ExplodeReplace = c3Tbl.explode("tags");
const c3ExplodeAs = c3Tbl.explode("matrix", { as: "row" });
const c3ExplodeOuter = c3Tbl.explode("matrix", { as: "row", outer: true });
assert<Equal<typeof c3ExplodeReplace.c.tags, Expr<TStr, true>>>();
assert<Equal<typeof c3ExplodeAs.c.row, Expr<TArray<TInt<32, true>, false>, false>>>();
assert<Equal<typeof c3ExplodeOuter.c.row, Expr<TArray<TInt<32, true>, false>, false>>>();

const c3JsonInt = c3Tbl.c.payload.jsonPath("user.age", t.Int64);
const c3JsonArr = c3Tbl.c.payload.jsonPath("user.tags", t.Array(t.String));
const c3RawJsonStr = c3Tbl.c.rawJson.jsonPath("user.name", t.String);
assert<Equal<typeof c3JsonInt, Expr<TInt<64, true>, true>>>();
assert<Equal<typeof c3JsonArr, Expr<TArray<TStr, false>, false>>>();
assert<Equal<typeof c3RawJsonStr, Expr<TStr, true>>>();

const c3Tup1 = c3Tbl.c.pair.tupleAt(1);
const c3Tup2 = c3Tbl.c.pair.tupleAt(2);
assert<Equal<typeof c3Tup1, Expr<TStr, false>>>();
assert<Equal<typeof c3Tup2, Expr<TInt<64, true>, true>>>();
// @ts-expect-error tupleAt is 1-based; index 0 is out of bounds
c3Tbl.c.pair.tupleAt(0);
// @ts-expect-error tupleAt rejects index past tuple length
c3Tbl.c.pair.tupleAt(3);

const c3Collate = c3Tbl.sortBy({ by: "sym", dir: "asc", nulls: "last", collate: "en" });
assert<Equal<typeof c3Collate, typeof c3Tbl>>();

const g1ZeroArgAuth: Auth = { token: () => "tok" };
const g1RefreshAuth: Auth = { token: async ({ forceRefresh } = {}) => (forceRefresh ? "fresh" : "cached") };
const g1Events: QueryEvent[] = [];
const g1ConnectOpts: ConnectOptions = {
  url: "https://ch.example.com:8443",
  auth: g1RefreshAuth,
  fetch: globalThis.fetch,
  onEvent: (ev: QueryEvent) => {
    g1Events.push(ev);
  },
};
const g1ExecOpts: ExecOptions = {
  queryId: "req-123",
  traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
};
const g1Req: TransportRequest = {
  queryId: "req-123",
  query: null as unknown as SealedCall,
  small: true,
  traceparent: g1ExecOpts.traceparent,
};

// Wave G2: E-TIMEOUT, paramsInBody, and createSealedHandler hardening hooks
assert<Equal<"E-TIMEOUT" extends ErrorCode ? true : false, true>>();
const g2AuditEvents: SealedHandlerAuditEvent[] = [];
const g2ConnectOpts: ConnectOptions = {
  url: "https://ch.example.com:8443",
  paramsInBody: true,
};
const g2EndpointOpts: EndpointTransportOptions = {
  manifest: null as unknown as SealManifestInput,
  url: "https://sealed.example.com",
  paramsInBody: true,
};
const g2ClientOpts: SealedClientOptions = {
  url: "https://sealed.example.com",
  paramsInBody: true,
};
const g2HandlerOpts: SealedHandlerOptions = {
  url: "https://ch.example.com:8443",
  readonlyProfile: true,
  timeoutMs: 10_000,
  headerTimeoutMs: 2_000,
  idleTimeoutMs: 5_000,
  logComment: (_req, ep, sp) => ({ tenant: sp?.["tenant"] ?? "anon", route: ep.route }),
  onRequest: (ev) => { g2AuditEvents.push(ev); },
  onResponse: (ev) => { g2AuditEvents.push(ev); },
  onError: (ev) => { g2AuditEvents.push(ev); },
};

// ---- Wave H: built-ins, window kernels, compile-only insertInto (#459, #464) ----

const hTbl = tableRef("market", "h_events", {
  s: t.String,
  ns: t.Nullable(t.String),
  i: t.Int32,
  ni: t.Nullable(t.Int32),
  f: t.Float64,
  nf: t.Nullable(t.Float64),
  dec: t.Decimal(18, 2),
  d: t.Date,
  ts: t.DateTime64(3, "UTC"),
  b: t.Bool,
});
const hOutTbl = tableRef("market", "h_out", { s: t.String, i: t.Int32 });

const hWaveBuiltins = hTbl.select((r) => ({
  rep: r.s.str.replace("a", "b"),
  repNull: r.s.str.replace(r.ns, "b"),
  tr: r.s.str.trim(),
  trl: r.s.str.trimLeft(),
  trr: r.s.str.trimRight(),
  sp: r.ns.str.split(","),
  mt: r.s.str.match("^a"),
  ex: r.s.str.extract("(a+)"),
  rr: r.s.str.replaceRegex("[^A-Z0-9]", ""),
  rrParam: r.s.str.replaceRegex(param("pat"), param("rep")),
  rrNull: r.ns.str.replaceRegex("a+", "b"),
  pl: r.s.str.padLeft(5, "0"),
  pr: r.s.str.padRight(5),
  pos: r.s.str.position("a"),
  posNull: r.s.str.position(r.ns),
  fl: r.f.floor(),
  flDec: r.dec.floor(),
  cl: r.i.ceil(),
  sg: r.f.sign(),
  l2: r.i.log2(),
  l10: r.f.log10(),
  c1: coalesce(r.nf, r.f, 0),
  c2: coalesce(r.nf, r.nf),
  c3: r.ni.coalesce(r.i, 0),
  g1: greatest(r.f, r.i, 1),
  l1: r.f.least(r.nf, 0),
  dowDate: r.d.dt.dayOfWeek(),
  wkDate: r.d.dt.week(),
  qDate: r.d.dt.quarter(),
  fdDate: r.d.dt.floorDate("1mo"),
  fmtDate: r.d.dt.format("%Y-%m-%d"),
  dowTs: r.ts.dt.dayOfWeek({ tz: "UTC" }),
  wkTs: r.ts.dt.week(),
  qTs: r.ts.dt.quarter(),
  fmtTs: r.ts.dt.format("%Y-%m-%d", { tz: "UTC" }),
  pDefault: r.s.dt.parse({ tz: "UTC" }),
  pDate: r.s.dt.parse({ format: "%Y-%m-%d", type: t.Date }),
  ldmDate: r.d.lastDayOfMonth(),
  eomDate: r.d.isEndOfMonth(),
  amDate: r.d.addMonths(-1),
  adDate: r.d.addDays(r.i),
  amNull: r.d.addMonths(r.ni),
  soqDate: r.d.startOfQuarter(),
  ldmTs: r.ts.lastDayOfMonth({ tz: "UTC" }),
  eomTs: r.ts.isEndOfMonth(),
  amTs: r.ts.addMonths(param("m")),
  adTs: r.ts.addDays(param("d", t.Int64)),
  soqTs: r.ts.startOfQuarter({ tz: "America/New_York" }),
}));
assert<Equal<typeof hWaveBuiltins.c.rep, Expr<TStr, false>>>();
assert<Equal<typeof hWaveBuiltins.c.repNull, Expr<TStr, true>>>();
assert<Equal<typeof hWaveBuiltins.c.rr, Expr<TStr, false>>>();
assert<Equal<typeof hWaveBuiltins.c.rrParam, Expr<TStr, false>>>();
assert<Equal<typeof hWaveBuiltins.c.rrNull, Expr<TStr, true>>>();
assert<Equal<typeof hWaveBuiltins.c.sp, Expr<TArray<TStr, false>, false>>>();
assert<Equal<typeof hWaveBuiltins.c.mt, Expr<TBool, false>>>();
assert<Equal<typeof hWaveBuiltins.c.pos, Expr<TInt<64, false>, false>>>();
assert<Equal<typeof hWaveBuiltins.c.posNull, Expr<TInt<64, false>, true>>>();
assert<Equal<typeof hWaveBuiltins.c.fl, Expr<TFloat, false>>>();
assert<Equal<typeof hWaveBuiltins.c.flDec, Expr<TDecimal, false>>>();
assert<Equal<typeof hWaveBuiltins.c.cl, Expr<TInt<32, true>, false>>>();
assert<Equal<typeof hWaveBuiltins.c.sg, Expr<TInt<8, true>, false>>>();
assert<Equal<typeof hWaveBuiltins.c.l2, Expr<TFloat, false>>>();
assert<Equal<typeof hWaveBuiltins.c.c1, Expr<TFloat, false>>>();
assert<Equal<typeof hWaveBuiltins.c.c2, Expr<TFloat, true>>>();
assert<Equal<typeof hWaveBuiltins.c.c3, Expr<TInt<32, true>, false>>>();
assert<Equal<typeof hWaveBuiltins.c.g1, Expr<TFloat, false>>>();
assert<Equal<typeof hWaveBuiltins.c.l1, Expr<TFloat, true>>>();
assert<Equal<typeof hWaveBuiltins.c.dowDate, Expr<TInt<8, false>, false>>>();
assert<Equal<typeof hWaveBuiltins.c.fdDate, Expr<TDate, false>>>();
assert<Equal<typeof hWaveBuiltins.c.pDefault, Expr<TTime, true>>>();
assert<Equal<typeof hWaveBuiltins.c.pDate, Expr<TDate, true>>>();
assert<Equal<typeof hWaveBuiltins.c.ldmDate, Expr<TDate, false>>>();
assert<Equal<typeof hWaveBuiltins.c.eomDate, Expr<TBool, false>>>();
assert<Equal<typeof hWaveBuiltins.c.amDate, Expr<TDate, false>>>();
assert<Equal<typeof hWaveBuiltins.c.adDate, Expr<TDate, false>>>();
assert<Equal<typeof hWaveBuiltins.c.amNull, Expr<TDate, true>>>();
assert<Equal<typeof hWaveBuiltins.c.soqDate, Expr<TDate, false>>>();
assert<Equal<typeof hWaveBuiltins.c.ldmTs, Expr<TDate, false>>>();
assert<Equal<typeof hWaveBuiltins.c.eomTs, Expr<TBool, false>>>();
assert<Equal<typeof hWaveBuiltins.c.amTs, Expr<TTime, false>>>();
assert<Equal<typeof hWaveBuiltins.c.adTs, Expr<TTime, false>>>();
assert<Equal<typeof hWaveBuiltins.c.soqTs, Expr<TDate, false>>>();

// @ts-expect-error floorDate is only defined on Date/Date32 columns
hTbl.c.ts.dt.floorDate("1d");
// @ts-expect-error Date.dt.dayOfWeek rejects tz option
hTbl.c.d.dt.dayOfWeek({ tz: "UTC" });
// @ts-expect-error Date.dt.format rejects tz option
hTbl.c.d.dt.format("%Y-%m-%d", { tz: "UTC" });
// @ts-expect-error Date.lastDayOfMonth rejects tz option
hTbl.c.d.lastDayOfMonth({ tz: "UTC" });
// @ts-expect-error Date.isEndOfMonth rejects tz option
hTbl.c.d.isEndOfMonth({ tz: "UTC" });
// @ts-expect-error Date.startOfQuarter rejects tz option
hTbl.c.d.startOfQuarter({ tz: "UTC" });
// @ts-expect-error addMonths rejects string offset
hTbl.c.d.addMonths("1");
// @ts-expect-error addDays rejects Float64 expression offset
hTbl.c.d.addDays(hTbl.c.f);
// @ts-expect-error String does not offer numeric floor()
hTbl.c.s.floor();
// @ts-expect-error coalesce rejects incompatible fallback type
hTbl.c.i.coalesce("wrong");
// Decision 0184: replaceRegex accepts Expr<TStr> pattern, while str.extract stays constant-only
const hReplaceRegexExpr = hTbl.c.s.str.replaceRegex(hTbl.c.s, "");
assert<Equal<typeof hReplaceRegexExpr, Expr<TStr, false>>>();
// @ts-expect-error str.extract rejects column expression as pattern
hTbl.c.s.str.extract(hTbl.c.s);
// @ts-expect-error replaceRegex rejects numeric replacement
hTbl.c.s.str.replaceRegex("a", 1);

const hWaveWindows = hTbl.select((r) => ({
  q4: ntile(4, { orderBy: "f" }).over({ by: r.s }),
  pr: percentRank({ orderBy: "f" }).over({ by: r.s }),
  cd: cumeDist({ orderBy: "f" }).over({ by: r.s }),
  nv: nthValue(r.s, 2, { orderBy: "ts" }).over({ by: r.s }),
}));
assert<Equal<typeof hWaveWindows.c.q4, Expr<TInt<64, false>, false>>>();
assert<Equal<typeof hWaveWindows.c.pr, Expr<TFloat, false>>>();
assert<Equal<typeof hWaveWindows.c.cd, Expr<TFloat, false>>>();
assert<Equal<typeof hWaveWindows.c.nv, Expr<TStr, true>>>();

// @ts-expect-error ntile must be scoped with .over() before projection
hTbl.select(() => ({ bad: ntile(4) }));
// @ts-expect-error nthValue must be scoped with .over() before projection
hTbl.select((r) => ({ bad: nthValue(r.s, 2) }));

const hInsertTarget1: InsertIntoTarget = hOutTbl;
const hInsertTarget2: InsertIntoTarget = { database: "market", table: "h_out" };
const hInsertOpts: InsertIntoOptions = { columns: ["s", "i"], settings: { max_execution_time: 10 } };
const hWaveInsertInto: CompiledQuery = hTbl.select("s", "i").insertInto(hInsertTarget1, hInsertOpts);
const hWaveInsertInto2: CompiledQuery = hTbl.select("s", "i").insertInto(hInsertTarget2);
// @ts-expect-error insertInto requires a TableRef/Frame or { database?, table }, never a raw string
hTbl.select("s", "i").insertInto("market.h_out");

declare const projMeta: ProjectionInfo;
declare const skipMeta: SkipIndexInfo;
declare const tblMeta: TableInfo;
assert<Equal<typeof tblMeta.projections, readonly ProjectionInfo[] | undefined>>();
assert<Equal<typeof tblMeta.skipIndexes, readonly SkipIndexInfo[] | undefined>>();
assert<Equal<typeof projMeta.orderBy, readonly string[]>>();
assert<Equal<typeof skipMeta.granularity, number | undefined>>();

declare const tblSummaryMeta: TableSummary;
declare const frameInfoMeta: FrameInfo;
declare const frameSrcMeta: FrameSourceInfo;
declare const viewMetaVal: ViewMeta;
declare const refreshMetaVal: RefreshMeta;
declare const rmvSrcMeta: RmvSourceInfo;
assert<Equal<ViewKind, "view" | "materialized" | "refreshable" | "live" | "window">>();
assert<Equal<typeof tblMeta.isView, boolean | undefined>>();
assert<Equal<typeof tblMeta.viewKind, ViewKind | undefined>>();
assert<Equal<typeof tblMeta.viewMeta, ViewMeta | undefined>>();
assert<Equal<typeof tblMeta.rmvSourceView, RmvSourceInfo | undefined>>();
assert<Equal<typeof tblSummaryMeta.isView, boolean | undefined>>();
assert<Equal<typeof tblSummaryMeta.viewKind, ViewKind | undefined>>();
assert<Equal<typeof tblSummaryMeta.rmvSourceView, RmvSourceInfo | undefined>>();
assert<Equal<typeof frameInfoMeta.sources, readonly FrameSourceInfo[] | undefined>>();
assert<Equal<typeof frameSrcMeta.database, string>>();
assert<Equal<typeof frameSrcMeta.table, string>>();
assert<Equal<typeof frameSrcMeta.engine, string>>();
assert<Equal<typeof frameSrcMeta.isView, boolean | undefined>>();
assert<Equal<typeof frameSrcMeta.viewKind, ViewKind | undefined>>();
assert<Equal<typeof frameSrcMeta.rmvSourceView, RmvSourceInfo | undefined>>();
assert<Equal<typeof viewMetaVal.target, TableName | undefined>>();
assert<Equal<typeof viewMetaVal.sources, readonly TableName[] | undefined>>();
assert<Equal<typeof viewMetaVal.parameters, readonly (readonly [name: string, typeText: string])[] | undefined>>();
assert<Equal<typeof viewMetaVal.refresh, RefreshMeta | undefined>>();
assert<Equal<typeof viewMetaVal.populate, boolean | undefined>>();
assert<Equal<typeof refreshMetaVal.mode, "every" | "after">>();
assert<Equal<typeof refreshMetaVal.interval, string>>();
assert<Equal<typeof refreshMetaVal.offset, string | undefined>>();
assert<Equal<typeof refreshMetaVal.empty, boolean | undefined>>();
assert<Equal<typeof refreshMetaVal.append, boolean | undefined>>();
assert<Equal<typeof refreshMetaVal.randomize, string | undefined>>();
assert<Equal<typeof refreshMetaVal.dependsOn, readonly TableName[] | undefined>>();
declare const jsonDtypeCheck: ChDtype;
const jsonDtypeOnly: Extract<ChDtype, { readonly kind: "json" }> = { kind: "json" };
const jsonDtypeParam: Extract<ChDtype, { readonly kind: "json" }> = { kind: "json", text: "JSON(a Int64)" };
assert<Equal<typeof jsonDtypeOnly.text, string | undefined>>();
assert<Equal<typeof jsonDtypeParam, { readonly kind: "json"; readonly text?: string; readonly shared?: readonly { readonly path: string; readonly dtype: ChDtype }[] }>>();
assert<Equal<Extract<typeof jsonDtypeCheck, { readonly kind: "json" }>["kind"], "json">>();
declare const pullTupleCol: Expr<TTuple<readonly [ColType<TInt<8, false>, false>, ColType<TStr, false>]>, false>;
const pullTupleFirst = pullTupleCol.tupleAt(1);
const pullTupleSecond = pullTupleCol.tupleAt(2);
assert<Equal<typeof pullTupleFirst, Expr<TInt<8, false>, false>>>();
assert<Equal<typeof pullTupleSecond, Expr<TStr, false>>>();
declare const pullJsonCol: Expr<TJson, false>;
const pullJsonField = pullJsonCol.jsonPath("$.x", t.String);
assert<Equal<typeof pullJsonField, Expr<TStr, true>>>();
assert<Equal<typeof rmvSrcMeta.database, string>>();
assert<Equal<typeof rmvSrcMeta.view, string>>();
assert<Equal<typeof rmvSrcMeta.cadence, string | undefined>>();
assert<Equal<typeof rmvSrcMeta.append, boolean | undefined>>();
assert<Equal<typeof rmvSrcMeta.sources, readonly TableName[] | undefined>>();

const hDecMed = hTbl.c.dec.median();
const hDecQ = hTbl.c.dec.quantile(0.25);
const hDecQDist = hTbl.c.dec.quantile(0.25).distinct();
const hDecAgg = hTbl.agg((r) => ({ m: r.dec.median(), q: r.dec.quantile(0.25).distinct() }));
assert<Equal<typeof hDecMed, Agg<TFloat, true>>>();
assert<Equal<typeof hDecQ, Agg<TFloat, true>>>();
assert<Equal<typeof hDecQDist, Agg<TFloat, true>>>();
assert<Equal<typeof hDecAgg.c.m, Expr<TFloat, true>>>();
assert<Equal<typeof hDecAgg.c.q, Expr<TFloat, true>>>();

declare const hSubLocalTable: Table<{ readonly s: ColType<TStr, false> }>;
const hSubMax = subquery(hTbl.agg((r) => ({ s: r.s.max() })));
const hSubLim = subquery(hTbl.select("s").limit(1));
const hSubLocal = subquery(toLocal(hSubLocalTable).select("s").limit(1));
assert<Equal<typeof hSubMax, Val<"scalar", TStr, true>>>();
assert<Equal<typeof hSubLim, Val<"scalar", TStr, true>>>();
assert<Equal<typeof hSubLocal, Val<"scalar", TStr, true>>>();
const hSubNum = subquery(hTbl.agg((r) => ({ m: r.f.mean() })));
const hSubAgg = hTbl.agg((r) => ({
  d1: r.f.mean().sub(hSubNum),
  d2: hSubNum.sub(r.f.mean()),
  d3: r.f.mean().sub(hSubNum.coalesce(0)),
}));
assert<Equal<typeof hSubAgg.c.d1, Expr<TFloat, true>>>();
assert<Equal<typeof hSubAgg.c.d2, Expr<TFloat, true>>>();
assert<Equal<typeof hSubAgg.c.d3, Expr<TFloat, true>>>();
hTbl.agg((r) => ({
  // @ts-expect-error cannot mix row column with agg reduction
  bad: r.f.mean().sub(r.f),
}));
// @ts-expect-error subquery requires a single-column frame
subquery(hTbl.select("s", "f"));

// ---------------------------------------------------------------------------
// v0.5: Dual-clock bitemporal (recordedAt / vintagePolicy / recordedAsOf)
// ---------------------------------------------------------------------------

assert<Equal<"recordedAt" extends FieldRole ? true : false, true>>();
assert<Equal<"vintagePolicy" extends LedgerSource ? true : false, true>>();
assert<Equal<NonNullable<Roles["recordedAt"]>, { readonly column: string; readonly offset?: import("./contracts").Duration; readonly collapsed?: true }>>();
assert<Equal<NonNullable<CausalCheckOptions<"ts" | "rec_at">["vintagePolicy"]>, "strict" | "allowBackfill">>();
assert<Equal<NonNullable<CausalCheckOptions<"ts" | "rec_at">["recordedAsOf"]>, "ts" | "rec_at">>();

function dualClockContracts() {
  const obs = tableRef("market", "dc_obs", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    rec: t.DateTime64(3, "UTC"),
    decision_rec: t.DateTime64(3, "UTC"),
    px: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    knownAt: { column: "ts" },
    recordedAt: { column: "rec" },
  });

  const rev = tableRef("market", "dc_rev", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    rrec: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    bid: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    tieBreakSeq: "seq",
    knownAt: { column: "ts" },
    recordedAt: { column: "rrec" },
  });

  const cStrict = obs.checkCausal({ asOf: "ts", recordedAsOf: "decision_rec", vintagePolicy: "strict" });
  const cBackfill = obs.checkCausal({ asOf: "ts", vintagePolicy: "allowBackfill" });
  const cLaw = obs
    .expect(law.causal({ granularity: "time", recordedAsOf: "decision_rec", vintagePolicy: "allowBackfill" }))
    .ledger().laws[0]!;
  assert<Equal<typeof cStrict, CausalCertificate>>();
  assert<Equal<typeof cBackfill, CausalCertificate>>();
  void cLaw;

  // @ts-expect-error unknown recordedAsOf column
  obs.checkCausal({ recordedAsOf: "no_such_col" });
  // @ts-expect-error invalid vintagePolicy value
  obs.checkCausal({ vintagePolicy: "lax" });
  // @ts-expect-error invalid law.causal vintagePolicy
  law.causal({ vintagePolicy: "lax" });
  // @ts-expect-error recordedAt column must be a string
  obs.withRoles({ recordedAt: { column: 123 } });

  const jRec = obs.join(rev, { on: ["sym", "ts"], knownAt: "later", recordedAt: "later", suffix: "_r" });
  const ljRec = obs.leftJoin(rev, { on: "sym", knownAt: "later", recordedAt: "later", suffix: "_r" });
  // @ts-expect-error recordedAt join option only accepts "later"
  obs.join(rev, { on: "sym", recordedAt: "earlier" });
  // @ts-expect-error semiJoin does not accept recordedAt: "later"
  obs.semiJoin(rev, { on: "sym", recordedAt: "later" });

  const asofPair = obs.asofJoin(rev, {
    on: "sym",
    time: ["ts", "ts"],
    tieBreak: "seq",
    recordedAt: ["rec", "rrec"],
    suffix: "_r",
  });
  const asofPairObj = obs.asofJoin(rev, {
    on: "sym",
    time: ["ts", "ts"],
    tieBreak: "seq",
    recordedAt: { left: "rec", right: "rrec", allowExact: false },
    suffix: "_r",
  });
  const asofCutoffLit = obs.asofJoin(rev, {
    on: "sym",
    time: ["ts", "ts"],
    tieBreak: "seq",
    recordedAt: { right: "rrec", cutoff: lit("2026-10-05T14:00:00Z", t.DateTime64(3, "UTC")), allowExact: true },
    suffix: "_r",
  });
  const asofCutoffParam = obs.asofJoin(rev, {
    on: "sym",
    time: ["ts", "ts"],
    tieBreak: "seq",
    recordedAt: { right: "rrec", cutoff: param("rec_cutoff"), allowExact: false },
    suffix: "_r",
  });

  // @ts-expect-error invalid left recordedAt column in asofJoin tuple
  obs.asofJoin(rev, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: ["missing_rec", "rrec"] });
  // @ts-expect-error invalid right recordedAt column in asofJoin cutoff
  obs.asofJoin(rev, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: { right: "missing_rec", cutoff: ago("1h") } });
  // @ts-expect-error invalid cutoff expression type in asofJoin recordedAt
  obs.asofJoin(rev, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: { right: "rrec", cutoff: 123 } });

  // LocalFrame.asofJoin carries schema & MatchStatus column statically
  type ObsRow = { readonly sym: ColType<TStr, false>; readonly ts: ColType<TTime, false>; readonly rec: ColType<TTime, false>; readonly px: ColType<TFloat, false> };
  type RevRow = { readonly sym: ColType<TStr, false>; readonly ts: ColType<TTime, false>; readonly rrec: ColType<TTime, false>; readonly bid: ColType<TFloat, false> };
  const locAsof = (null as unknown as LocalFrame<ObsRow>).asofJoin(null as unknown as Table<RevRow>, {
    on: "sym",
    time: ["ts", "ts"],
    tieBreak: "unique",
    recordedAt: ["rec", "rrec"],
    validateMatch: { valid: (r) => r.bid.gt(0), as: "match_status" },
    suffix: "_r",
  });
  type LocAsofSchema = typeof locAsof extends LocalFrame<infer S> ? S : never;
  assert<Equal<LocAsofSchema["match_status"]["nullable"], false>>();
  assert<Equal<LocAsofSchema["bid"]["nullable"], true>>();

  return { jRec, ljRec, asofPair, asofPairObj, asofCutoffLit, asofCutoffParam };
}

// ---- #513: Nominal entity-ID branding, concordance bridging, col.matches(), and domain/regex laws ----
const brandFundTbl = tableRef("fin", "funds", {
  fund_pretium_id: t.Brand("fund_pretium_id"),
  rate: t.Float64,
  ts: t.DateTime("UTC"),
});
const brandOtherFundTbl = tableRef("fin", "fund_metrics", {
  fund_pretium_id: t.Brand("fund_pretium_id"),
  nav: t.Float64,
});
const brandEntityTbl = tableRef("fin", "entities", {
  entity_pretium_id: t.Brand("entity_pretium_id"),
  ts: t.DateTime("UTC"),
});
const brandRawTbl = tableRef("fin", "raw_funds", {
  fund_code: t.String,
  ts: t.DateTime("UTC"),
});
declare const brandBridgeTbl: Frame<{
  readonly canonical_id: ColType<TStr<string, "*">, false>;
  readonly fund_pretium_id: ColType<TStr<string, "fund_pretium_id">, false>;
}>;
declare const brandLocalTbl: Table<{
  readonly fund_pretium_id: ColType<TStr<string, "fund_pretium_id">, false>;
  readonly rate: ColType<TFloat, false>;
}>;

const bSameEq = brandFundTbl.c.fund_pretium_id.eq(brandOtherFundTbl.c.fund_pretium_id);
const bSameIn = brandFundTbl.c.fund_pretium_id.isIn(["fund:alpha_1", "fund:beta_2"]);
const bJoinSame = brandFundTbl.join(brandOtherFundTbl, { on: "fund_pretium_id" });
const bJoinStar = brandFundTbl.leftJoin(brandBridgeTbl, { on: { fund_pretium_id: "canonical_id" } });
const bJoinConc = brandFundTbl.join(brandRawTbl.withRoles({ concordance: true }), { on: { fund_pretium_id: "fund_code" } });
const bCastEq = brandFundTbl.c.fund_pretium_id.cast(t.String).eq(brandRawTbl.c.fund_code);
const bMatchExpr = brandFundTbl.c.fund_pretium_id.matches("^fund:[a-z0-9_.-]+$");
const bLawFrame = brandFundTbl
  .expect(law.between("rate", 0, 0.25, { minExclusive: true }), { check: true })
  .expect(law.matches("fund_pretium_id", "^fund:[a-z0-9_.-]+$"), { assume: true });
const bLawLocal = toLocal(brandLocalTbl)
  .expect(law.between("rate", 0, 0.25, { minExclusive: true }), { check: true })
  .expect(law.matches("fund_pretium_id", "^fund:[a-z0-9_.-]+$"), { assume: true });

assert<Equal<typeof bMatchExpr, Expr<TBool, false>>>();
assert<Equal<typeof bSameEq, Expr<TBool, false>>>();
assert<Equal<typeof bSameIn, Expr<TBool, false>>>();
assert<Equal<typeof bCastEq, Expr<TBool, false>>>();

// @ts-expect-error cannot compare differing nominal entity-ID brands
brandFundTbl.c.fund_pretium_id.eq(brandEntityTbl.c.entity_pretium_id);
// @ts-expect-error cannot test inequality across differing nominal entity-ID brands
brandFundTbl.c.fund_pretium_id.ne(brandEntityTbl.c.entity_pretium_id);
// @ts-expect-error cannot compare branded entity ID directly with unbranded String column
brandFundTbl.c.fund_pretium_id.eq(brandRawTbl.c.fund_code);
// @ts-expect-error cannot test inequality between branded entity ID and unbranded String column
brandFundTbl.c.fund_pretium_id.ne(brandRawTbl.c.fund_code);
// @ts-expect-error isIn on branded String rejects non-string values
brandFundTbl.c.fund_pretium_id.isIn([123]);
// @ts-expect-error cannot join differing nominal entity-ID brands
brandFundTbl.join(brandEntityTbl, { on: { fund_pretium_id: "entity_pretium_id" } });
// @ts-expect-error cannot semiJoin differing nominal entity-ID brands
brandFundTbl.semiJoin(brandEntityTbl, { on: { fund_pretium_id: "entity_pretium_id" } });
// @ts-expect-error cannot join branded entity ID directly to unbranded String column without concordance
brandFundTbl.join(brandRawTbl, { on: { fund_pretium_id: "fund_code" } });
// @ts-expect-error cannot antiJoin branded entity ID to unbranded String column without concordance
brandFundTbl.antiJoin(brandRawTbl, { on: { fund_pretium_id: "fund_code" } });
// @ts-expect-error cannot asofJoin differing nominal entity-ID brands
brandFundTbl.asofJoin(brandEntityTbl, { on: { fund_pretium_id: "entity_pretium_id" }, time: ["ts", "ts"], tieBreak: "unique" });
// @ts-expect-error LocalFrame.asofJoin rejects differing nominal entity-ID brands
(null as unknown as LocalFrame<{ readonly fund_pretium_id: ColType<TStr<string, "fund_pretium_id">, false>; readonly ts: ColType<TTime, false> }>).asofJoin(brandEntityTbl, { on: { fund_pretium_id: "entity_pretium_id" }, time: ["ts", "ts"], tieBreak: "unique" });
// @ts-expect-error law.between requires a string column name
law.between(123, 0, 1);
// @ts-expect-error law.matches requires a string regex pattern
law.matches("fund_pretium_id", 123);

const argMaxTbl = tableRef("market", "arg_max_t", {
  id: t.UInt64,
  series: t.String,
  b: t.Bool,
  dt: t.DateTime64(3, "UTC"),
  d: t.Date32,
  en: t.Enum("A", "B"),
  uid: t.UUID,
  ip: t.IPv4,
  rate: t.Decimal(18, 4),
  arr: t.Array(t.Int32),
  mp: t.Map(t.String, t.Int32),
  js: t.JSON,
  tup: t.Tuple(t.Int32, t.String),
});
const argMaxAgg = argMaxTbl.groupBy("id").agg((r) => ({
  latestRate: r.rate.argMax(r.dt),
  filteredRate: r.rate.argMax(r.d).where(r.rate.gt(0)),
  priorityRate: r.rate.argMax([r.series.eq("DGS10"), r.dt]),
  minByUuid: r.b.argMin([r.en, r.uid, r.ip]),
  latestArr: r.arr.argMax(r.dt),
  minMap: r.mp.argMin(r.dt),
  firstArr: r.arr.first({ orderBy: r.dt }),
  lastMap: r.mp.last({ orderBy: r.dt }),
  latestTup: r.tup.argMax(r.dt),
  firstJson: r.js.first({ orderBy: r.dt }),
}));
const argMaxWin = argMaxTbl.assign((r) => ({
  winRate: r.rate.argMax(r.dt).over({ by: "series" }),
}));
assert<Equal<typeof argMaxAgg.c.latestRate, Expr<TDecimal, true>>>();
assert<Equal<typeof argMaxAgg.c.filteredRate, Expr<TDecimal, true>>>();
assert<Equal<typeof argMaxAgg.c.priorityRate, Expr<TDecimal, true>>>();
assert<Equal<typeof argMaxAgg.c.minByUuid, Expr<TBool, true>>>();
assert<Equal<typeof argMaxAgg.c.latestArr, Expr<TArray<TInt<32, true>, false>, false>>>();
assert<Equal<typeof argMaxAgg.c.minMap, Expr<TMap<TStr, TInt<32, true>>, false>>>();
assert<Equal<typeof argMaxAgg.c.firstArr, Expr<TArray<TInt<32, true>, false>, false>>>();
assert<Equal<typeof argMaxAgg.c.lastMap, Expr<TMap<TStr, TInt<32, true>>, false>>>();
assert<Equal<typeof argMaxAgg.c.latestTup, Expr<TTuple<readonly [ColType<TInt<32, true>, false>, ColType<TStr, false>]>, true>>>();
assert<Equal<typeof argMaxAgg.c.firstJson, Expr<TJson, true>>>();
assert<Equal<typeof argMaxWin.c.winRate, Expr<TDecimal, true>>>();

const argMaxDyn = argMaxTbl.untyped().agg((r) => ({ v: r.rate.argMax([r.series.eq("DGS10"), r.dt]) }));
const argMaxDynOut = argMaxDyn.select((r) => ({ ok: r.v.gt(0) }));
void argMaxDynOut;

// @ts-expect-error argMax requires at least one key
argMaxTbl.c.rate.argMax([]);
// @ts-expect-error argMax rejects Array expression as `by` key
argMaxTbl.c.rate.argMax(argMaxTbl.c.arr);
// @ts-expect-error argMax rejects Map expression as `by` key in tuple
argMaxTbl.c.rate.argMax([argMaxTbl.c.dt, argMaxTbl.c.mp]);
// @ts-expect-error argMax rejects JSON expression as `by` key
argMaxTbl.c.rate.argMax(argMaxTbl.c.js);
// @ts-expect-error argMin rejects Tuple column expression as `by` key
argMaxTbl.c.rate.argMin(argMaxTbl.c.tup);
// @ts-expect-error argMax rejects agg expression as `by` key
argMaxTbl.c.rate.argMax(argMaxTbl.c.dt.max());

// ---- #534: Value / Column / Table / Frame / LocalFrame / ConnectOptions ergonomics (decision 0169) ----
const ergonomics534 = (
  dec: DecimalValue,
  inst: InstantValue,
  dt: DateValue,
  tbl: Table<{ id: ColType<TInt<64, false>, false>; price: ColType<TDecimal, true> }>,
  fr: Frame<{ id: ColType<TInt<64, false>, false>; price: ColType<TDecimal, true> }>,
  lf: LocalFrame<{ id: ColType<TInt<64, false>, false>; price: ColType<TDecimal, true> }>,
) => {
  const num: number = dec.toNumber();
  const fixed: string = dec.toFixed(2);
  const fixedDefault: string = dec.toFixed();
  const decJson: string = dec.toJSON();
  // @ts-expect-error toFixed takes optional numeric digits
  dec.toFixed("2");

  const instMs: number = inst.epochMs;
  const instDate: Date = inst.toDate();
  const instJson: string = inst.toJSON();
  const dtMs: number = dt.epochMs;
  const dtDate: Date = dt.toDate();
  const dtJson: string = dt.toJSON();

  const priceCol: Column<ColType<TDecimal, true>> = tbl.col("price");
  const priceArr: (DecimalValue | null)[] = priceCol.toArray();
  for (const item of priceCol) {
    const _v: DecimalValue | null = item;
    void _v;
  }

  for (const r of tbl) {
    const _id: bigint = r.id;
    void _id;
  }
  const objs: { readonly id: bigint; readonly price: DecimalValue | null }[] = tbl.toObjects();
  const arrs: unknown[][] = tbl.toArrays();
  const md: string = tbl.toMarkdown({ maxRows: 10 });
  const str: string = tbl.toString({ maxRows: 5, maxColWidth: 20 });

  const anyTbl: AnyTable = tbl;
  const anyCol: Column<ColType<ValidType, boolean>> = anyTbl.col("price");
  const anyObjs: Record<string, unknown>[] = anyTbl.toObjects();
  const anyMd: string = anyTbl.toMarkdown();
  const anyStr: string = anyTbl.toString({ maxRows: 3 });

  const pOne: Promise<{ readonly id: bigint; readonly price: DecimalValue | null }> = fr.one();
  const pMaybe: Promise<{ readonly id: bigint; readonly price: DecimalValue | null } | undefined> = fr.maybeOne();
  const pStrictScalar: Promise<bigint | null> = fr.scalar("id", { strict: true });

  const anyFr: AnyFrame = fr;
  const pAnyOne: Promise<Readonly<Record<string, unknown>>> = anyFr.one();
  const pAnyMaybe: Promise<Readonly<Record<string, unknown>> | undefined> = anyFr.maybeOne();
  const pAnyScalar: Promise<unknown> = anyFr.scalar("id", { strict: true });

  const lOne: { readonly id: bigint; readonly price: DecimalValue | null } = lf.one();
  const lMaybe: { readonly id: bigint; readonly price: DecimalValue | null } | undefined = lf.maybeOne();
  const lScalar: bigint | null = lf.scalar("id", { strict: true });

  const connDbOpts: ConnectOptions = { url: "https://ch.example", database: "analytics", settings: { session_id: "s1", role: "reader" } };
  // @ts-expect-error ConnectOptions.database must be a string
  const badDbOpts: ConnectOptions = { url: "https://ch.example", database: 123 };
  void badDbOpts;

  return {
    num, fixed, fixedDefault, decJson,
    instMs, instDate, instJson, dtMs, dtDate, dtJson,
    priceArr, objs, arrs, md, str, anyCol, anyObjs, anyMd, anyStr,
    pOne, pMaybe, pStrictScalar, pAnyOne, pAnyMaybe, pAnyScalar,
    lOne, lMaybe, lScalar, connDbOpts,
  };
};

const bUnbrandEq = brandFundTbl.c.fund_pretium_id.unbrand().eq(brandRawTbl.c.fund_code);
const unbrandSame = brandFundTbl
  .filter((r) => r.fund_pretium_id.unbrand().eq("raw"))
  .assign((r) => ({ plain_id: r.fund_pretium_id.unbrand(), dyn_id: brandFundTbl.untyped().col("fund_pretium_id").unbrand() }));
type UnbrandSchema = typeof unbrandSame extends Frame<infer S> ? S : never;
assert<Equal<typeof bUnbrandEq, Expr<TBool, false>>>();
assert<Equal<UnbrandSchema["plain_id"], ColType<TStr, false>>>();
assert<Equal<UnbrandSchema["dyn_id"], ColType<TStr, boolean>>>();
// @ts-expect-error unbrand() is only defined on string expressions
brandFundTbl.select((r) => ({ bad: r.ts.unbrand() }));

export {
  b1Connect,
  b1Exec,
  b2EndpointOpts,
  b2ClientOpts,
  b2SealOpts,
  b2HandlerOpts,
  b2Handler,
  b3NullInt,
  b3NullNullable,
  b3NonNull,
  b3ParamAgg,
  b3MultiParamAgg,
  b3Final,
  c3ArrExists,
  c3ArrAll,
  c3ArrDistinct,
  c3ArrSort,
  c3ArrFlatten,
  c3ExplodeReplace,
  c3ExplodeAs,
  c3ExplodeOuter,
  c3JsonInt,
  c3JsonArr,
  c3RawJsonStr,
  c3Tup1,
  c3Tup2,
  c3Collate,
  g1ZeroArgAuth,
  g1RefreshAuth,
  g1ConnectOpts,
  g1ExecOpts,
  g1Req,
  g2ConnectOpts,
  g2EndpointOpts,
  g2ClientOpts,
  g2HandlerOpts,
  forged,
  staleManifest,
  manifest,
  optional26,
  totals,
  stacked,
  latest,
  share,
  lagged,
  tiered,
  sketches,
  roundTrip,
  loadedHash,
  anyFrames,
  rebuilt,
  viaPack,
  offlineCatalog,
  terminals,
  typedCatalog,
  ownership,
  guarded,
  bars,
  ohlcvBars,
  withBeta,
  matched,
  untyped,
  sealed,
  piped,
  discovery,
  catalogDiscovery,
  specExamples,
  guardModes,
  form,
  optForm,
  annotatedTrades,
  options,
  topVenues,
  distinctSymbols,
  syn1,
  syn2,
  syn3,
  m2Ergonomics,
  tappedFrame,
  tappedLocal,
  hWaveBuiltins,
  hWaveWindows,
  hWaveInsertInto,
  hWaveInsertInto2,
  hSubMax,
  hSubLim,
  hSubLocal,
  hDecMed,
  hDecQ,
  hDecQDist,
  hDecAgg,
  dualClockContracts,
  bJoinSame,
  bJoinStar,
  bJoinConc,
  bLawFrame,
  bLawLocal,
  argMaxAgg,
  argMaxDyn,
  ergonomics534,
  bUnbrandEq,
  unbrandSame,
};

// ---- #532: LocalFrame parity closure (select computed/record, groupBy computed/dropNull, resample, nanToNull, distinctValues, valueCounts, last, join where, now) ----
declare const localParityTbl: Table<{
  readonly id: ColType<TInt<64, true>, false>;
  readonly sym: ColType<TStr, false>;
  readonly px: ColType<TFloat, true>;
  readonly ts: ColType<TTime, false>;
}>;
declare const localParityRightTbl: Table<{
  readonly sym: ColType<TStr, false>;
  readonly bid: ColType<TFloat, false>;
}>;
const lpBase = toLocal(localParityTbl, { now: "2026-01-10T00:00:00Z" });
const lpSelCb = lpBase.select((r) => ({ sym: r.sym, px2: r.px.mul(2) }));
const lpSelRec = lpBase.select({ ticker: "sym", price: "px" });
const lpGbComp = lpBase.groupBy((r) => ({ day: r.ts.dt.floor("1d") }), { dropNull: true }).agg((r) => ({
  ewmPx: r.px.ewm({ halflife: "1h", orderBy: "ts" }),
}));
const lpResample = lpBase.resample("1h", { on: "ts", by: ["sym"], label: "right", fill: "linear" }).agg((r) => ({
  meanPx: r.px.mean(),
}));
const lpResampleCap = lpBase.resample("1d", { on: "ts", fill: { policy: "locf", stalenessCap: "2d" } }).agg((r) => ({
  lastPx: r.px.last({ orderBy: "ts" }),
}));
const lpNan = lpBase.nanToNull();
const lpDv = lpBase.distinctValues("sym", { dropNull: true, search: "S" });
const lpVc = lpBase.valueCounts("sym", { order: "value", dropNull: true });
const lpLast = lpBase.last("1d", { on: "ts", now: "2026-01-10T00:00:00Z" });
const lpJoinWhere = lpBase.leftJoin(localParityRightTbl, {
  on: "sym",
  where: (l, r) => l.px.gt(r.bid),
});
const lpNowCollect = lpLast.collect({ now: "2026-01-10T00:00:00Z" });
const lpNowHead = lpLast.head(5, { now: "2026-01-10T00:00:00Z" });
const lpNowShow = lpLast.show(5, { now: "2026-01-10T00:00:00Z" });
const lpNowDesc = lpLast.describe({ now: "2026-01-10T00:00:00Z" });
assert<Equal<typeof lpSelCb extends LocalFrame<infer S> ? keyof S : never, "sym" | "px2">>();
assert<Equal<typeof lpSelRec extends LocalFrame<infer S> ? keyof S : never, "ticker" | "price">>();
assert<Equal<typeof lpGbComp extends LocalFrame<infer S> ? keyof S : never, "day" | "ewmPx">>();
assert<Equal<typeof lpResample extends LocalFrame<infer S> ? keyof S : never, "sym" | "ts" | "meanPx">>();
assert<Equal<typeof lpResampleCap extends LocalFrame<infer S> ? keyof S : never, "ts" | "lastPx">>();
assert<Equal<typeof lpJoinWhere extends LocalFrame<infer S> ? S["bid"]["nullable"] : never, true>>();
void lpNan;
void lpDv;
void lpVc;
void lpNowCollect;
void lpNowHead;
void lpNowShow;
void lpNowDesc;

// ---- Issue #536: cache control, rich QueryEvent, OTel traceparent, retryOn, Arrow compression ----

const c536Conn = null as unknown as Connection;
const c536Stats: CacheStats = c536Conn.cache.stats();
const c536InvCount: number = c536Conn.cache.invalidate({ planHash: "abc", alias: "db.t" });
c536Conn.cache.clear();

const c536Sealed = null as unknown as SealedClient;
const c536SealedCache: CacheHandle = c536Sealed.cache;
const c536SealedInv: number = c536SealedCache.invalidate({ alias: "q" });

const c536ExecBypass: ExecOptions = {
  cache: "bypass",
  retry: {
    maxAttempts: 2,
    retryOn: (err, attempt) => err.code === "E-STREAM-TRUNCATED" && attempt < 2,
  },
};
const c536ExecRefresh: ExecOptions = { cache: "refresh", retry: false };
const c536ExecFalse: ExecOptions = { cache: false, retry: true };
// @ts-expect-error invalid cache mode
const c536BadCache: ExecOptions = { cache: "always" };

const c536ConnectOpts: ConnectOptions = {
  url: "https://ch.example.com:8443",
  traceparent: () => "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
  arrowCompression: "auto",
};
// @ts-expect-error invalid arrowCompression method
const c536BadComp: ConnectOptions = { url: "https://ch.example.com:8443", arrowCompression: "gzip" };

const c536EventOp: QueryOperation = "check";
const c536Event: QueryEvent = {
  type: "end",
  queryId: "q-1",
  operation: c536EventOp,
  cache: "memory",
  codec: "arrow_zstd_worker",
  elapsedMs: 12,
  headersMs: 3,
  bodyMs: 5,
  decodeMs: 4,
};
const c536WarnType: QueryEventType = "warning";
const c536WarnEvent: QueryEvent = {
  type: c536WarnType,
  queryId: "",
  elapsedMs: 0,
  message: "OPFS disabled",
};

const c536Filter: CacheInvalidationFilter = { planHash: "p1" };

// Issue #533: non-scalar outer joins keep nullable: false; unionByName widens & fills; dedup/qualify preserve schema.
type Left533 = {
  readonly k: ColType<TInt<32, false>, false>;
  readonly x: ColType<TInt<32, true>, false>;
};
type Right533 = {
  readonly k: ColType<TInt<32, false>, false>;
  readonly rx: ColType<TInt<32, true>, false>;
  readonly tags: ColType<TArray<TStr, false>, false>;
  readonly meta: ColType<TMap<TStr, TInt<32, true>>, false>;
  readonly pair: ColType<TTuple<readonly [ColType<TInt<32, true>, false>, ColType<TStr, false>]>, false>;
  readonly doc: ColType<TJson, false>;
};
const l533 = null as unknown as Frame<Left533>;
const r533 = null as unknown as Frame<Right533>;
const j533 = l533.leftJoin(r533, { on: "k" });
type J533 = typeof j533 extends Frame<infer S> ? S : never;
assert<Equal<J533["rx"], ColType<TInt<32, true>, true>>>();
assert<Equal<J533["tags"], ColType<TArray<TStr, false>, false>>>();
assert<Equal<J533["meta"], ColType<TMap<TStr, TInt<32, true>>, false>>>();
assert<Equal<J533["pair"], ColType<TTuple<readonly [ColType<TInt<32, true>, false>, ColType<TStr, false>]>, false>>>();
assert<Equal<J533["doc"], ColType<TJson, false>>>();

type U533A = {
  readonly id: ColType<TInt<32, true>, false>;
  readonly s: ColType<TStr, false>;
  readonly tags: ColType<TArray<TStr, false>, false>;
};
type U533B = {
  readonly s: ColType<TStr, true>;
  readonly id: ColType<TInt<64, true>, false>;
  readonly extra: ColType<TInt<16, false>, false>;
};
const u533 = (null as unknown as Frame<U533A>).unionByName(null as unknown as Frame<U533B>);
type U533 = typeof u533 extends Frame<infer S> ? S : never;
assert<Equal<U533["id"], ColType<TInt<64, true>, false>>>();
assert<Equal<U533["s"], ColType<TStr, true>>>();
assert<Equal<U533["tags"], ColType<TArray<TStr, false>, false>>>();
assert<Equal<U533["extra"], ColType<TInt<16, false>, true>>>();

const d533 = l533.dedup("k").qualify((row) => row.x.gt(0));
assert<Equal<typeof d533, Frame<Left533>>>();

const loc533 = (null as unknown as LocalFrame<U533A>)
  .unionByName(null as unknown as LocalFrame<U533B>)
  .dedup("id")
  .qualify((row) => row.id.gt(0));
type Loc533 = typeof loc533 extends LocalFrame<infer S> ? S : never;
assert<Equal<Loc533["extra"], ColType<TInt<16, false>, true>>>();

// Issue #539 (decision 0179): scalar niceties, typed accessors, named Tuples, sort-key argMax/argMin,
// dropMatching/renameWith, FormulaExpr window scopes, and extended law.between / law.in.
const tbl539 = tableRef("erg", "items", {
  id: t.UInt32,
  code: t.String,
  opt_code: t.Nullable(t.String),
  val: t.Float64,
  lo: t.Float64,
  hi: t.Float64,
  opt_val: t.Nullable(t.Float64),
  tags: t.Array(t.String),
  nums: t.Array(t.Int32),
  nested: t.Array(t.Array(t.Int32)),
  meta: t.Map(t.String, t.Int64),
  doc: t.JSON,
  rec: t.Tuple({ a: t.Int64, b: t.Nullable(t.String) }),
  pos: t.Tuple(t.Int64, t.String),
  d: t.Date,
  ts: t.DateTime64(3, "UTC"),
  big: t.Int64,
  e: t.Enum("A", "B"),
});

const q539 = tbl539.select((r) => ({
  ni: r.val.nullIf(0),
  niNull: r.opt_val.nullIf(0),
  cl: r.val.clamp(r.lo, r.hi),
  clLit: r.val.clamp(0, 100),
  mvStr: r.code.mapValues({ a: "alpha", b: "beta" }, "other"),
  mvNoFb: r.code.mapValues({ a: 1, b: 2 }),
  mvEnum: r.e.mapValues({ A: 1, B: 2 }, 0),
  btwExpr: r.val.between(r.lo, r.hi, { minExclusive: true, maxExclusive: true }),
  il: r.code.str.ilike("a%"),
  ro: r.code.str.replaceOne("a", "b"),
  ea: r.code.str.extractAll("([0-9]+)"),
  catParam: r.code.str.concat("-", param("suf", t.String)),
  aj: r.tags.arr.join(", "),
  ajNum: r.nums.arr.join(","),
  ar: r.nums.arr.reverse(),
  as: r.nums.arr.slice(1, 2),
  ai: r.nums.arr.indexOf(5),
  amin: r.nums.arr.min(),
  amax: r.nums.arr.max(),
  asort: r.nums.arr.sort({ dir: "desc" }),
  matExpr: r.meta.at(r.code),
  matNs: r.meta.map.at(r.opt_code),
  mkeys: r.meta.map.keys(),
  mvals: r.meta.map.values(),
  mhas: r.meta.map.contains(r.code),
  mhasNull: r.meta.map.contains(r.opt_code),
  mlen: r.meta.map.len(),
  tfA: r.rec.tupleField("a"),
  tfB: r.rec.tupleField("b"),
  jhas: r.doc.jsonHas("a.b"),
  jkeys: r.doc.jsonKeys("a"),
  jkeysRoot: r.doc.jsonKeys(),
}));
type Q539 = typeof q539 extends Frame<infer S> ? S : never;
assert<Equal<Q539["ni"], ColType<TFloat, true>>>();
assert<Equal<Q539["niNull"], ColType<TFloat, true>>>();
assert<Equal<Q539["cl"], ColType<TFloat, false>>>();
assert<Equal<Q539["clLit"], ColType<TFloat, false>>>();
assert<Equal<Q539["mvStr"], ColType<TStr, false>>>();
assert<Equal<Q539["mvNoFb"], ColType<TFloat, true>>>();
assert<Equal<Q539["mvEnum"], ColType<TFloat, false>>>();
assert<Equal<Q539["btwExpr"], ColType<TBool, false>>>();
assert<Equal<Q539["il"], ColType<TBool, false>>>();
assert<Equal<Q539["ro"], ColType<TStr, false>>>();
assert<Equal<Q539["ea"], ColType<TArray<TStr, false>, false>>>();
assert<Equal<Q539["catParam"], ColType<TStr, false>>>();
assert<Equal<Q539["aj"], ColType<TStr, false>>>();
assert<Equal<Q539["ajNum"], ColType<TStr, false>>>();
assert<Equal<Q539["ar"], ColType<TArray<TInt<32, true>, false>, false>>>();
assert<Equal<Q539["as"], ColType<TArray<TInt<32, true>, false>, false>>>();
assert<Equal<Q539["ai"], ColType<TInt<64, false>, false>>>();
assert<Equal<Q539["amin"], ColType<TInt<32, true>, true>>>();
assert<Equal<Q539["amax"], ColType<TInt<32, true>, true>>>();
assert<Equal<Q539["asort"], ColType<TArray<TInt<32, true>, false>, false>>>();
assert<Equal<Q539["matExpr"], ColType<TInt<64, true>, true>>>();
assert<Equal<Q539["matNs"], ColType<TInt<64, true>, true>>>();
assert<Equal<Q539["mkeys"], ColType<TArray<TStr, false>, false>>>();
assert<Equal<Q539["mvals"], ColType<TArray<TInt<64, true>, false>, false>>>();
assert<Equal<Q539["mhas"], ColType<TBool, false>>>();
assert<Equal<Q539["mhasNull"], ColType<TBool, true>>>();
assert<Equal<Q539["mlen"], ColType<TInt<64, false>, false>>>();
assert<Equal<Q539["tfA"], ColType<TInt<64, true>, false>>>();
assert<Equal<Q539["tfB"], ColType<TStr, true>>>();
assert<Equal<Q539["jhas"], ColType<TBool, false>>>();
assert<Equal<Q539["jkeys"], ColType<TArray<TStr, false>, false>>>();
assert<Equal<Q539["jkeysRoot"], ColType<TArray<TStr, false>, false>>>();

// @ts-expect-error arr.join rejects nested non-scalar arrays
tbl539.select((r) => ({ bad: r.nested.arr.join(",") }));
// @ts-expect-error tupleField rejects unknown field name on named Tuple
tbl539.select((r) => ({ bad: r.rec.tupleField("missing") }));
// @ts-expect-error tupleField unavailable on positional Tuple
tbl539.select((r) => ({ bad: r.pos.tupleField("a") }));
// @ts-expect-error variadic argMax requires sort-key specs, not bare expressions
tbl539.agg((r) => ({ bad: r.val.argMax(r.id, r.ts) }));

// Sort-key argMax/argMin & FormulaExpr window scopes
const agg539 = tbl539.groupBy("code").agg((r) => ({
  best: r.val.argMax(r.id.asc(), r.ts.desc()),
  worst: r.val.argMin([r.val.desc({ nulls: "first" }), r.id.asc()]),
}));
type Agg539 = typeof agg539 extends Frame<infer S> ? S : never;
assert<Equal<Agg539["best"], ColType<TFloat, true>>>();
assert<Equal<Agg539["worst"], ColType<TFloat, true>>>();

const win539 = tbl539.assign({ rn: expr`rowNumber(id)`.over({ by: "code" }) });

// dropMatching & renameWith static prefix/suffix typing
const pre539 = tbl539.select("id", "code").renameWith({ prefix: "p_" });
type Pre539 = typeof pre539 extends Frame<infer S> ? S : never;
assert<Equal<Pre539["p_id"], ColType<TInt<32, false>, false>>>();
assert<Equal<Pre539["p_code"], ColType<TStr, false>>>();
const suf539 = tbl539.select("id", "code").renameWith({ suffix: "_s" });
type Suf539 = typeof suf539 extends Frame<infer S> ? S : never;
assert<Equal<Suf539["id_s"], ColType<TInt<32, false>, false>>>();
const dm539 = tbl539.dropMatching(/^opt_/);

// Extended law.between (Date/DateTime/bigint/String + one-sided) & law.in
const law539 = tbl539
  .expect(law.between("d", "2020-01-01", "2026-12-31"), { check: true })
  .expect(law.between("ts", { min: new Date("2025-01-01T00:00:00Z"), minExclusive: true }), { check: true })
  .expect(law.between("big", { max: 100n }), { check: true })
  .expect(law.between("code", { min: "A", max: "Z" }), { check: true })
  .expect(law.in("code", ["x", "y"]), { check: true })
  .expect(law.in("big", [1n, 2n]), { check: true });
// @ts-expect-error law.between requires at least one of min or max
law.between("val", {});

// ---- #572: LocalFrame parity closure (semiJoin, antiJoin, .c/.col(), .ledger(), then?: never, .toArrow(), 0-arg drop, groupBy().agg({}), { now } on one/maybeOne/scalar; decision 0183) ----
const lf572Semi = lpBase.semiJoin(localParityRightTbl, { on: "sym", where: (l, r) => l.px.gt(r.bid), nullsEqual: false });
const lf572Anti = lpBase.antiJoin(localParityRightTbl, { on: "sym" });
assert<Equal<typeof lf572Semi extends LocalFrame<infer S> ? keyof S : never, "id" | "sym" | "px" | "ts">>();
assert<Equal<typeof lf572Anti extends LocalFrame<infer S> ? keyof S : never, "id" | "sym" | "px" | "ts">>();
// @ts-expect-error LocalFrame.semiJoin does not accept suffix
lpBase.semiJoin(localParityRightTbl, { on: "sym", suffix: "_r" });
// @ts-expect-error LocalFrame.antiJoin rejects differing nominal entity-ID brands
(null as unknown as LocalFrame<{ readonly fund_pretium_id: ColType<TStr<string, "fund_pretium_id">, false> }>).antiJoin(brandEntityTbl, { on: { fund_pretium_id: "entity_pretium_id" } });

const lf572ColProp = lpBase.c.sym;
const lf572ColFn = lpBase.col("sym");
assert<Equal<typeof lf572ColProp, typeof lf572ColFn>>();
// @ts-expect-error LocalFrame.col rejects unknown column name
lpBase.col("nope");

const lf572Ledger: Ledger = lpBase.ledger();
const lf572Then: undefined = lpBase.then;
const lf572Arrow: Uint8Array = lpBase.toArrow({ now: "2026-01-10T00:00:00Z" });
const lf572Drop0 = lpBase.drop();
assert<Equal<typeof lf572Drop0 extends LocalFrame<infer S> ? keyof S : never, "id" | "sym" | "px" | "ts">>();
const lf572GbEmpty = lpBase.groupBy("sym").agg({});
assert<Equal<typeof lf572GbEmpty extends LocalFrame<infer S> ? keyof S : never, "sym">>();
const lf572One = lpBase.one({ now: "2026-01-10T00:00:00Z" });
const lf572MaybeOne = lpBase.maybeOne({ now: "2026-01-10T00:00:00Z" });
const lf572ScalarNow: bigint | null = lpBase.scalar("id", { strict: true, now: "2026-01-10T00:00:00Z" });

// ---- Issue #575 / decision 0186: asyncDispose, inline params, connect/Auth/connectFromEnv, exists/count, Table accessors & toLocal, CatalogSnapshotInput, inline typing ----
const dx575Exists: Promise<boolean> = trades.exists({ params: { sym: "AAPL" } });
const dx575Count: Promise<bigint> = trades.count({ params: { sym: "AAPL" } });
const dx575SqlParams = trades.sql({ params: { sym: "AAPL" } });
const dx575LfExists: boolean = lpBase.exists({ now: "2026-01-10T00:00:00Z" });
const dx575LfCount: bigint = lpBase.count({ now: "2026-01-10T00:00:00Z" });
const dx575Empty: boolean = localParityTbl.isEmpty;
const dx575At = localParityTbl.at(-1);
const dx575First = localParityTbl.first();
const dx575Last = localParityTbl.last();
const dx575One = localParityTbl.one();
const dx575MaybeOne = localParityTbl.maybeOne();
const dx575Mapped: string[] = localParityTbl.map((r, i) => `${i}:${r.sym}`);
const dx575Filtered = localParityTbl.filter((r) => r.sym === "AAPL");
const dx575Local: LocalFrame<{
  readonly id: ColType<TInt<64, true>, false>;
  readonly sym: ColType<TStr, false>;
  readonly px: ColType<TFloat, true>;
  readonly ts: ColType<TTime, false>;
}> = localParityTbl.toLocal({ now: "2026-01-10T00:00:00Z" });
const dx575TableUpcast: Table<Schema> = localParityTbl;
const dx575AnyTableUpcast: AnyTable = localParityTbl;
const dx575ConnShort = connect("https://ch.example", { auth: { user: "u", password: "p" } });
const dx575ConnStaticTok = connect("https://ch.example", { auth: { token: "static-jwt" } });
const dx575ConnEnv = connectFromEnv({ database: "analytics" });
const dx575ConnDispose: Promise<void> = c536Conn[Symbol.asyncDispose]();
const dx575SealedDispose: Promise<void> = (null as unknown as SealedClient)[Symbol.asyncDispose]();
const dx575JsonSnap = {
  snapshotVersion: "0.5",
  serverVersion: "26.8.1",
  pulledAt: "2026-01-01T00:00:00Z",
  catalogVersion: "abc",
  tables: [],
  dictionaries: [],
};
const dx575CatFromJson = catalog(dx575JsonSnap);
const dx575ConnFromJson = connect("https://ch.example", { snapshot: dx575JsonSnap });
const dx575InlineTyped = c536Conn.inline(
  [{ id: 1, sym: "AAPL", note: null }, { id: 2, sym: "MSFT" }],
  { id: t.Int32, sym: t.String, note: t.Nullable(t.String) },
);
const dx575InlineInferred = c536Conn.inline([{ sym: "AAPL", ok: true, id: 1n }]);
assert<Equal<typeof dx575InlineInferred extends Frame<infer S> ? keyof S : never, "sym" | "ok" | "id">>();
// @ts-expect-error Connection.inline rejects wrong cell value type for declared column spec
c536Conn.inline([{ id: "not-a-number", sym: "AAPL" }], { id: t.Int32, sym: t.String });

// ---------------------------------------------------------------------------
// Issue #570 (decision 0182): when() Agg-grain & exact non-nullability,
// AnyTable in toLocal, SemanticTable in summarize/rollup, strict ScopedRoles,
// and builder/contract parity (ResampleOptions.by, unionByName, arr.at/slice,
// coalesce/greatest/least PeerKind, asofJoin.tieBreak SortKeySpec).
// ---------------------------------------------------------------------------

// 1. when() exact nullability at row and Agg grain
const scalarNum570 = subquery(trades.agg((r) => ({ m: r.price.mean() })));
const scalarFlag570 = subquery(trades.agg((r) => ({ ok: r.qty.sum().gt(0) })));
const whenRow570 = trades.assign((r) => ({
  litNonNull: when([[r.qty.gt(10), "hi"]], "lo"),
  litOmitted: when([[r.qty.gt(10), "hi"]]),
  litNullElse: when([[r.qty.gt(10), "hi"]], null),
  exprNonNull: when([[r.qty.gt(10), r.qty]], 0),
  exprOmitted: when([[r.qty.gt(10), r.qty]]),
  exprNullBranch: when([[r.qty.gt(10), r.fee]], 0),
  exprNullElse: when([[r.qty.gt(10), lit(1, t.Float64)]], r.fee),
  exprBothNonNull: when([[r.qty.gt(10), r.qty]], r.qty),
  litFirstNonNull: when([[r.qty.gt(10), 0]], r.qty),
  litFirstNullElse: when([[r.qty.gt(10), 0]], r.fee),
  scalarOutcome: when([[r.qty.gt(10), scalarNum570]], 0),
}));
type WhenRow570 = typeof whenRow570 extends Frame<infer S> ? S : never;
assert<Equal<WhenRow570["litNonNull"], ColType<TStr, false>>>();
assert<Equal<WhenRow570["litOmitted"], ColType<TStr, true>>>();
assert<Equal<WhenRow570["litNullElse"], ColType<TStr, true>>>();
assert<Equal<WhenRow570["exprNonNull"], ColType<TInt<32, false>, false>>>();
assert<Equal<WhenRow570["exprOmitted"], ColType<TInt<32, false>, true>>>();
assert<Equal<WhenRow570["exprNullBranch"], ColType<TFloat, true>>>();
assert<Equal<WhenRow570["exprNullElse"], ColType<TFloat, true>>>();
assert<Equal<WhenRow570["exprBothNonNull"], ColType<TInt<32, false>, false>>>();
assert<Equal<WhenRow570["litFirstNonNull"], ColType<TInt<32, false>, false>>>();
assert<Equal<WhenRow570["litFirstNullElse"], ColType<TFloat, true>>>();
assert<Equal<WhenRow570["scalarOutcome"], ColType<TDecimal, true>>>();

const whenAgg570 = trades.groupBy("symbol").agg((r) => ({
  aggLitNonNull: when([[r.qty.sum().gt(100), "heavy"], [r.qty.sum().gt(10), "mid"]], "light"),
  aggLitOmitted: when([[r.qty.sum().gt(100), "heavy"]]),
  aggLitNull: when([[r.qty.sum().gt(100), true]], null),
  aggLitNum: when([[r.qty.sum().gt(100), 1.5]], 0),
  aggLitBig: when([[r.qty.sum().gt(100), 10n]], 0n),
  aggExprNonNull: when([[r.qty.sum().gt(100), r.qty.sum()]], 0),
  aggExprOmitted: when([[r.qty.sum().gt(100), r.qty.sum()]]),
  aggExprNullable: when([[r.qty.sum().gt(100), r.fee.mean()]], 0),
  aggLitFirstNonNull: when([[r.qty.sum().eq(0), 0]], r.qty.sum()),
  aggScalarCond: when([[scalarFlag570, r.qty.sum()]], 0),
  aggScalarVal: when([[r.qty.sum().gt(0), scalarNum570]], r.price.mean()),
}));
type WhenAgg570 = typeof whenAgg570 extends Frame<infer S> ? S : never;
assert<Equal<WhenAgg570["aggLitNonNull"], ColType<TStr, false>>>();
assert<Equal<WhenAgg570["aggLitOmitted"], ColType<TStr, true>>>();
assert<Equal<WhenAgg570["aggLitNull"], ColType<TBool, true>>>();
assert<Equal<WhenAgg570["aggLitNum"], ColType<TFloat, false>>>();
assert<Equal<WhenAgg570["aggLitBig"], ColType<TInt<64, true>, false>>>();
assert<Equal<WhenAgg570["aggExprNonNull"], ColType<TInt<64, false>, false>>>();
assert<Equal<WhenAgg570["aggExprOmitted"], ColType<TInt<64, false>, true>>>();
assert<Equal<WhenAgg570["aggExprNullable"], ColType<TFloat, true>>>();
assert<Equal<WhenAgg570["aggLitFirstNonNull"], ColType<TInt<64, false>, false>>>();
assert<Equal<WhenAgg570["aggScalarCond"], ColType<TInt<64, false>, false>>>();
assert<Equal<WhenAgg570["aggScalarVal"], ColType<TDecimal, true>>>();

// @ts-expect-error when() rejects mixing row condition with aggregate outcome
when([[trades.c.qty.gt(0), trades.c.qty.sum()]], 0);
// @ts-expect-error when() rejects mixing aggregate condition with row outcome
when([[trades.c.qty.sum().gt(0), trades.c.qty]], 0);

// 2. toLocal() accepts AnyTable alongside Table<S>
declare const anyTbl570: AnyTable;
const localAny570 = toLocal(anyTbl570);
assert<Equal<typeof localAny570, LocalFrame<DynamicSchema>>>();

// 3. summarize() and rollup() accept SemanticTable directly
const sumSem570 = summarize(syn3Model.db.market.orders, { by: "symbol", measures: ["trades"] });
assert<Equal<typeof sumSem570.c.symbol, Expr<TStr<"AAPL" | "MSFT">, false>>>();
const rollSem570 = rollup(syn3Model.db.market.orders, { by: "symbol", columns: ["px"] });
const rollSem570Default = rollup(syn3Model.db.market.orders);
// @ts-expect-error summarize(semanticTable, spec) rejects unknown declared measure
summarize(syn3Model.db.market.orders, { measures: ["nope"] });
// @ts-expect-error rollup(semanticTable, spec) rejects unknown column
rollup(syn3Model.db.market.orders, { columns: ["nope"] });

// 4. Strict ScopedRoles<Col> constrains all column references to Col
const strictRoles570 = trades.withRoles({
  eventTime: "ts",
  entityKeys: ["symbol"],
  tieBreakSeq: "seq",
  validInterval: ["ts", "ts"],
  knownAt: { column: "ts" },
  recordedAt: { column: "ts" },
  measures: [
    ["qty", { kind: "additive", currencyColumn: "venue", qualifiedBy: ["symbol"] }],
    ["price", { kind: "ratio", numerator: "fee", denominator: "qty" }],
    ["fee", { kind: "snapshot", entityKey: ["symbol"] }],
  ],
  dimensions: [["venue", { values: ["XNAS"] }]],
  identifiers: [["symbol", { scheme: "ticker" }]],
});
// @ts-expect-error ScopedRoles rejects unknown eventTime column
trades.withRoles({ eventTime: "missing_ts" });
// @ts-expect-error ScopedRoles rejects unknown entityKeys column
trades.withRoles({ entityKeys: ["missing_key"] });
// @ts-expect-error ScopedRoles rejects unknown knownAt column
trades.withRoles({ knownAt: { column: "missing_ka" } });
// @ts-expect-error ScopedRoles rejects unknown recordedAt column
trades.withRoles({ recordedAt: { column: "missing_rec" } });
// @ts-expect-error ScopedRoles rejects unknown measures column
trades.withRoles({ measures: [["missing_col", { kind: "additive" }]] });
// @ts-expect-error ScopedRoles rejects unknown ratio denominator column
trades.withRoles({ measures: [["price", { kind: "ratio", numerator: "fee", denominator: "missing_den" }]] });

// 5. Builder / contract parity fixes
// 5a. ResampleOptions.by single column key on Frame and LocalFrame
const resampleSingle570 = trades.resample("5m", { on: "ts", by: "symbol", tz: "UTC" }).agg((r) => ({ n: count(), v: r.qty.sum() }));
type ResampleSingle570 = typeof resampleSingle570 extends Frame<infer S> ? S : never;
assert<Equal<ResampleSingle570["symbol"], ColType<TStr, false>>>();
const localResampleSingle570 = lpBase.resample("1h", { on: "ts", by: "sym" }).agg((r) => ({ v: r.px.mean() }));
// @ts-expect-error ResampleOptions.by rejects unknown single column key
trades.resample("5m", { on: "ts", by: "missing_by", tz: "UTC" });

// 5b. unionByName variadic overload with trailing UnionByNameOptions
const u570Frame = (null as unknown as Frame<U533A>).unionByName(
  null as unknown as Frame<U533B>,
  null as unknown as Frame<U533A>,
  { allowMissing: false },
);
const u570Local = (null as unknown as LocalFrame<U533A>).unionByName(
  null as unknown as LocalFrame<U533B>,
  null as unknown as Table<U533A>,
  { allowMissing: false },
);

// 5c. arr.at and arr.slice accept Placeholder<string>
const arrParam570 = tbl539.select((r) => ({
  el: r.nums.arr.at(param("idx")),
  sl: r.nums.arr.slice(param("off"), param("len")),
}));
type ArrParam570 = typeof arrParam570 extends Frame<infer S> ? S : never;
assert<Equal<ArrParam570["el"], ColType<TInt<32, true>, true>>>();
assert<Equal<ArrParam570["sl"], ColType<TArray<TInt<32, true>, false>, false>>>();

// 5d. CoreOps.coalesce and OrderOps.greatest/least (and free forms) accept scalar subquery()
const subF570 = subquery(tbl539.agg((r) => ({ m: r.val.mean() })));
const peer570 = tbl539.select((r) => ({
  cMethod: r.opt_val.coalesce(subF570, 0),
  cScalarRecv: subF570.coalesce(r.val),
  gMethod: r.val.greatest(subF570),
  lMethod: r.val.least(subF570),
  cFree: coalesce(r.opt_val, subF570, 0),
  gFree: greatest(r.val, subF570),
  lFree: least(r.val, subF570),
}));
const peerAgg570 = tbl539.groupBy("code").agg((r) => ({
  cAgg: r.val.mean().coalesce(subF570, 0),
  gAgg: r.val.mean().greatest(subF570),
  lAgg: r.val.mean().least(subF570),
}));
type Peer570 = typeof peer570 extends Frame<infer S> ? S : never;
assert<Equal<Peer570["cMethod"], ColType<TFloat, false>>>();
assert<Equal<Peer570["cScalarRecv"], ColType<TFloat, false>>>();
assert<Equal<Peer570["gMethod"], ColType<TFloat, true>>>();
assert<Equal<Peer570["lMethod"], ColType<TFloat, true>>>();

// 5e. asofJoin.tieBreak accepts SortKeySpec<keyof R & string>
const asofSort570 = trades.asofJoin(quotes, {
  on: "symbol",
  time: ["ts", "available_at"],
  tieBreak: desc("sequence"),
});
const asofSortMulti570 = trades.asofJoin(quotes, {
  on: "symbol",
  time: ["ts", "available_at"],
  tieBreak: [{ by: "sequence", dir: "desc", nulls: "first" }, asc("quote_id")],
});
// @ts-expect-error asofJoin.tieBreak SortKeySpec rejects unknown right-side column
trades.asofJoin(quotes, { on: "symbol", time: ["ts", "available_at"], tieBreak: desc("missing_col") });

// ---- #569: Frame & LocalFrame composition sugar + role-defaulted resample.on (decision 0188) ----
const tbl569 = tableRef("fin", "items569", {
  id: t.UInt32,
  code: t.String,
  status: t.Enum("open", "closed"),
  val: t.Float64,
  opt_num: t.Nullable(t.Float64),
  opt_str: t.Nullable(t.String),
  ts: t.DateTime64(3, "UTC"),
});
declare const local569Tbl: Table<{
  readonly id: ColType<TInt<32, false>, false>;
  readonly code: ColType<TStr, false>;
  readonly status: ColType<TEnum<"open" | "closed">, false>;
  readonly val: ColType<TFloat, false>;
  readonly opt_num: ColType<TFloat, true>;
  readonly opt_str: ColType<TStr, true>;
  readonly ts: ColType<TTime, false>;
}>;
const lf569 = toLocal(local569Tbl);

// 1. fillNull narrows non-null fallbacks statically and preserves nullable fallbacks
const f569Fill = tbl569.fillNull({ opt_num: 0, opt_str: "none" });
type S569Fill = typeof f569Fill extends Frame<infer S> ? S : never;
assert<Equal<S569Fill["opt_num"], ColType<TFloat, false>>>();
assert<Equal<S569Fill["opt_str"], ColType<TStr, false>>>();
assert<Equal<S569Fill["id"], ColType<TInt<32, false>, false>>>();
const f569FillCb = tbl569.fillNull((r) => ({ opt_num: r.val, opt_str: r.opt_str }));
type S569FillCb = typeof f569FillCb extends Frame<infer S> ? S : never;
assert<Equal<S569FillCb["opt_num"], ColType<TFloat, false>>>();
assert<Equal<S569FillCb["opt_str"], ColType<TStr, true>>>();
const lf569Fill = lf569.fillNull({ opt_num: 0 });
type LS569Fill = typeof lf569Fill extends LocalFrame<infer S> ? S : never;
assert<Equal<LS569Fill["opt_num"], ColType<TFloat, false>>>();
assert<Equal<LS569Fill["opt_str"], ColType<TStr, true>>>();
// @ts-expect-error fillNull rejects mismatched fallback type
tbl569.fillNull({ opt_num: "bad" });
// @ts-expect-error fillNull rejects unknown column
tbl569.fillNull({ missing: 0 });

// 2. dropNull narrows specified columns or all nullable columns (0-arg)
const f569DropNamed = tbl569.dropNull("opt_num");
type S569DropNamed = typeof f569DropNamed extends Frame<infer S> ? S : never;
assert<Equal<S569DropNamed["opt_num"], ColType<TFloat, false>>>();
assert<Equal<S569DropNamed["opt_str"], ColType<TStr, true>>>();
const f569DropAll = tbl569.dropNull();
type S569DropAll = typeof f569DropAll extends Frame<infer S> ? S : never;
assert<Equal<S569DropAll["opt_num"], ColType<TFloat, false>>>();
assert<Equal<S569DropAll["opt_str"], ColType<TStr, false>>>();
const lf569DropAll = lf569.dropNull();
type LS569DropAll = typeof lf569DropAll extends LocalFrame<infer S> ? S : never;
assert<Equal<LS569DropAll["opt_num"], ColType<TFloat, false>>>();
assert<Equal<LS569DropAll["opt_str"], ColType<TStr, false>>>();
// @ts-expect-error dropNull rejects unknown column
tbl569.dropNull("missing");

// 3. cast updates column types cleanly while preserving nullability
const f569Cast = tbl569.cast({ id: t.Float64, opt_num: t.String, code: t.Nullable(t.String) });
type S569Cast = typeof f569Cast extends Frame<infer S> ? S : never;
assert<Equal<S569Cast["id"], ColType<TFloat, false>>>();
assert<Equal<S569Cast["opt_num"], ColType<TStr, true>>>();
assert<Equal<S569Cast["code"], ColType<TStr, true>>>();
const lf569Cast = lf569.cast({ id: t.Int64 });
type LS569Cast = typeof lf569Cast extends LocalFrame<infer S> ? S : never;
assert<Equal<LS569Cast["id"], ColType<TInt<64, true>, false>>>();
// @ts-expect-error cast rejects unknown column
tbl569.cast({ nope: t.String });
// @ts-expect-error cast rejects raw string instead of TypeSpec
tbl569.cast({ id: "Float64" });

// 4. assignEach preserves exact types on explicit column list and widens to DynamicSchema on RegExp/predicate
const f569Each = tbl569.assignEach(["id", "val"], (c) => c.cast(t.Float64));
type S569Each = typeof f569Each extends Frame<infer S> ? S : never;
assert<Equal<S569Each["id"], ColType<TFloat, false>>>();
assert<Equal<S569Each["val"], ColType<TFloat, false>>>();
assert<Equal<S569Each["code"], ColType<TStr, false>>>();
const f569EachRe = tbl569.assignEach(/^opt_/, (c) => c.cast(t.String));
assert<Equal<typeof f569EachRe, typeof dm539>>();
const lf569Each = lf569.assignEach(["id"], (c) => c.cast(t.Float64));
type LS569Each = typeof lf569Each extends LocalFrame<infer S> ? S : never;
assert<Equal<LS569Each["id"], ColType<TFloat, false>>>();
// @ts-expect-error assignEach rejects unknown column in list
tbl569.assignEach(["nope"], (c) => c);

// 5. countBy, Grouped.count, and variadic/mixed groupBy
const f569GbCount = tbl569.groupBy("code").count();
type S569GbCount = typeof f569GbCount extends Frame<infer S> ? S : never;
assert<Equal<S569GbCount["code"], ColType<TStr, false>>>();
assert<Equal<S569GbCount["count"], ColType<TInt<64, false>, false>>>();
const f569CountBy = tbl569.countBy("code", "status", { as: "rows", sort: true, dropNull: true });
type S569CountBy = typeof f569CountBy extends Frame<infer S> ? S : never;
assert<Equal<S569CountBy["code"], ColType<TStr, false>>>();
assert<Equal<S569CountBy["status"], ColType<TEnum<"open" | "closed">, false>>>();
assert<Equal<S569CountBy["rows"], ColType<TInt<64, false>, false>>>();
const f569MixedGb = tbl569
  .groupBy("code", { day: (r) => r.ts.dt.floor("1d") }, { dropNull: true })
  .agg((r) => ({ total: r.val.sum() }));
type S569MixedGb = typeof f569MixedGb extends Frame<infer S> ? S : never;
assert<Equal<S569MixedGb["code"], ColType<TStr, false>>>();
assert<Equal<S569MixedGb["day"], ColType<TTime, false>>>();
assert<Equal<S569MixedGb["total"], ColType<TFloat, false>>>();
const lf569MixedGb = lf569.groupBy("code", { day: (r) => r.ts.dt.floor("1d") }).count("n");
type LS569MixedGb = typeof lf569MixedGb extends LocalFrame<infer S> ? S : never;
assert<Equal<LS569MixedGb["day"], ColType<TTime, false>>>();
assert<Equal<LS569MixedGb["n"], ColType<TInt<64, false>, false>>>();
// @ts-expect-error variadic groupBy rejects unknown column
tbl569.groupBy("code", "nope");
// @ts-expect-error countBy rejects unknown column
tbl569.countBy("nope");

// 6. topN preserves schema
const f569Top = tbl569.topN(3, [{ by: "val", dir: "desc" }, "id"], { by: "code", ties: true });
assert<Equal<typeof f569Top, typeof tbl569>>();
const lf569Top = lf569.topN(3, "val", { by: ["code"], ties: false });
assert<Equal<typeof lf569Top, typeof lf569>>();
// @ts-expect-error topN rejects unknown by column
tbl569.topN(3, "val", { by: "nope" });

// 7. Mixed select & selectMatching
const f569MixSel = tbl569.select("id", "code", { doubled: (r) => r.val.mul(2), alias_s: "status", f: expr`val + 1` });
type S569MixSel = typeof f569MixSel extends Frame<infer S> ? S : never;
assert<Equal<S569MixSel["id"], ColType<TInt<32, false>, false>>>();
assert<Equal<S569MixSel["code"], ColType<TStr, false>>>();
assert<Equal<S569MixSel["doubled"], ColType<TFloat, false>>>();
assert<Equal<S569MixSel["alias_s"], ColType<TEnum<"open" | "closed">, false>>>();
const f569SelMatch = tbl569.selectMatching(/^opt_/);
assert<Equal<typeof f569SelMatch, typeof dm539>>();
const lf569MixSel = lf569.select("id", { doubled: (r) => r.val.mul(2) });
type LS569MixSel = typeof lf569MixSel extends LocalFrame<infer S> ? S : never;
assert<Equal<LS569MixSel["doubled"], ColType<TFloat, false>>>();
const lf569SelMatch = lf569.selectMatching((name) => name.startsWith("opt_"));
assert<Equal<typeof lf569SelMatch, ReturnType<typeof lf569.dropMatching>>>();
// @ts-expect-error mixed select rejects unknown bare column
tbl569.select("id", "nope", { x: (r) => r.val });
// @ts-expect-error top-level select callback does not accept trailing args
tbl569.select((r) => ({ id: r.id }), "code");

// 8. withTotals & pivot (Enum auto-inferred + explicit values + total)
const f569Tot1 = tbl569.groupBy("code").withTotals().agg((r) => ({ s: r.val.sum() }));
type S569Tot1 = typeof f569Tot1 extends Frame<infer S> ? S : never;
assert<Equal<S569Tot1["code"], ColType<TStr, true>>>();
assert<Equal<S569Tot1["s"], ColType<TFloat, false>>>();
const f569Tot2 = tbl569.groupBy("code").agg((r) => ({ s: r.val.sum() }), { totals: true });
type S569Tot2 = typeof f569Tot2 extends Frame<infer S> ? S : never;
assert<Equal<S569Tot2["code"], ColType<TStr, true>>>();
assert<Equal<S569Tot2["s"], ColType<TFloat, false>>>();
const f569Tot3 = tbl569.groupBy("code").agg((r) => ({ s: r.val.sum() })).withTotals();
type S569Tot3 = typeof f569Tot3 extends Frame<infer S> ? S : never;
assert<Equal<S569Tot3["code"], ColType<TStr, true>>>();
const lf569Tot = lf569.groupBy("code").withTotals().count("rows");
type LS569Tot = typeof lf569Tot extends LocalFrame<infer S> ? S : never;
assert<Equal<LS569Tot["code"], ColType<TStr, true>>>();
assert<Equal<LS569Tot["rows"], ColType<TInt<64, false>, false>>>();

const f569PivEnum = tbl569.pivot({ by: "code", on: "status", total: "total" });
type S569PivEnum = typeof f569PivEnum extends Frame<infer S> ? S : never;
assert<Equal<S569PivEnum["code"], ColType<TStr, false>>>();
assert<Equal<S569PivEnum["open"], ColType<TInt<64, false>, false>>>();
assert<Equal<S569PivEnum["closed"], ColType<TInt<64, false>, false>>>();
assert<Equal<S569PivEnum["total"], ColType<TInt<64, false>, false>>>();
const f569PivExplicit = tbl569.pivot({ by: "status", on: "code", values: ["a", "b"], agg: (r) => r.val.sum(), total: true });
type S569PivExplicit = typeof f569PivExplicit extends Frame<infer S> ? S : never;
assert<Equal<S569PivExplicit["a"], ColType<TFloat, false>>>();
assert<Equal<S569PivExplicit["b"], ColType<TFloat, false>>>();
assert<Equal<S569PivExplicit["total"], ColType<TFloat, false>>>();
const lf569Piv = lf569.pivot({ by: "code", on: "status", total: true });
type LS569Piv = typeof lf569Piv extends LocalFrame<infer S> ? S : never;
assert<Equal<LS569Piv["open"], ColType<TInt<64, false>, false>>>();
assert<Equal<LS569Piv["closed"], ColType<TInt<64, false>, false>>>();
// @ts-expect-error pivot on non-Enum requires explicit values
tbl569.pivot({ by: "status", on: "code" });

// 9. Role-defaulted resample.on (optional options and optional on)
const f569ResDef = tbl569.withRoles({ eventTime: "ts" }).resample("1d").agg((r) => ({ s: r.val.sum() }));
const f569ResBy = tbl569.withRoles({ eventTime: "ts" }).resample("1d", { by: "code" }).agg((r) => ({ s: r.val.sum() }));
const lf569ResDef = lf569.resample("1d").agg((r) => ({ s: r.val.sum() }));

// ---------------------------------------------------------------------------
// Issue #577 (decision 0191): Ergonomic roles, multi-law expect, dynamic
// law.in, tableRef/Catalog.table shorthand, and .text summaries
// ---------------------------------------------------------------------------

// 1. Ergonomic withRoles: string/tuple durations, bare clock strings, record maps, and WithRoleHints narrowing.
const roles577 = trades.withRoles({
  eventTime: "ts",
  knownAt: "ts",
  recordedAt: { column: "ts", offset: "1m" },
  assumedLag: "15m",
  lateness: [30, "second"],
  validInterval: { column: "ts", step: "5m", label: "left" },
  measures: {
    qty: { kind: "additive", unit: "shares" },
    price: { kind: "nonAdditive", reason: "unit price" },
  },
  dimensions: {
    venue: { values: ["NYSE", "NASDAQ", "ARCA"] },
    symbol: { labels: { dictionary: "ref.symbols", attribute: "name" } },
  },
  identifiers: {
    symbol: "ticker",
    venue: { scheme: "mic" },
  },
});
type Roles577Schema = typeof roles577 extends Frame<infer S> ? S : never;
assert<Equal<Roles577Schema["venue"], ColType<TStr<"NYSE" | "NASDAQ" | "ARCA">, false>>>();
assert<Equal<Roles577Schema["symbol"], ColType<TStr, false>>>();
roles577.c.venue.is.NYSE;
// @ts-expect-error record-map dimension hints reject undeclared `.is` labels
roles577.c.venue.is.BATS;

// ScopedRoles<never> remains assignable for domain-pack presets.
const preset577: ScopedRoles<never> = { appendOnly: true, concordance: true };
const rolesPreset577 = trades.withRoles(preset577);

// Strict ScopedRoles key checking on record maps, bare clocks, and durations.
// @ts-expect-error typo in single-key measures record map
trades.withRoles({ measures: { missing_col: { kind: "additive" } } });
// @ts-expect-error typo in mixed valid + invalid measures record map
trades.withRoles({ measures: { qty: { kind: "additive" }, missing_col: { kind: "additive" } } });
// @ts-expect-error typo in dimensions record map
trades.withRoles({ dimensions: { venue: { values: ["NYSE"] }, missing_dim: {} } });
// @ts-expect-error typo in identifiers record map
trades.withRoles({ identifiers: { symbol: "ticker", missing_id: "cusip" } });
// @ts-expect-error typo in bare knownAt column string
trades.withRoles({ knownAt: "missing_ts" });
// @ts-expect-error typo in bare recordedAt column string
trades.withRoles({ recordedAt: "missing_ts" });
// @ts-expect-error calendar duration rejected for assumedLag (must be fixed)
trades.withRoles({ assumedLag: "1mo" });
// @ts-expect-error calendar duration rejected for lateness (must be fixed)
trades.withRoles({ lateness: "1y" });

// 2. Multi-law expect() (array + variadic + trailing ExpectOptions) on Frame and LocalFrame.
const allowedVenues577: string[] = ["NYSE", "NASDAQ"];
const allowedQtys577: number[] = [1, 10, 100];
const expectArr577 = trades.expect([law.unique("symbol", "ts"), law.notNull("qty")]);
const expectArrOpts577 = trades.expect([law.in("venue", allowedVenues577), law.in("qty", allowedQtys577)], { check: true });
const expectVar577 = trades.expect(law.unique("symbol", "ts"), law.notNull("qty"), law.in("venue", allowedVenues577));
const expectVarOpts577 = trades.expect(law.unique("symbol", "ts"), law.notNull("qty"), { assume: true });
assert<Equal<typeof expectArr577, typeof trades>>();
assert<Equal<typeof expectArrOpts577, typeof trades>>();
assert<Equal<typeof expectVar577, typeof trades>>();
assert<Equal<typeof expectVarOpts577, typeof trades>>();

// @ts-expect-error unknown column inside array expect()
trades.expect([law.unique("symbol"), law.notNull("missing_col")]);
// @ts-expect-error unknown column inside variadic expect()
trades.expect(law.unique("symbol"), law.notNull("missing_col"));
// @ts-expect-error invalid element type in law.in()
law.in("venue", [null]);

const localTrades577 = null as unknown as LocalFrame<typeof trades extends Frame<infer S> ? S : never>;
const lfExpectArr577 = localTrades577.expect([law.unique("symbol", "ts"), law.notNull("qty")], { check: true });
const lfExpectVar577 = localTrades577.expect(law.unique("symbol", "ts"), law.in("venue", allowedVenues577), { assume: true });
assert<Equal<typeof lfExpectArr577, typeof localTrades577>>();
assert<Equal<typeof lfExpectVar577, typeof localTrades577>>();
// @ts-expect-error unknown column inside LocalFrame variadic expect()
localTrades577.expect(law.unique("symbol"), law.notNull("missing_col"));

// 3. tableRef("db.table", cols?, opts?) & inline { roles } + Catalog.table("db.table") static typing.
const refShort577 = tableRef(
  "market.trades",
  {
    symbol: t.LowCardinality(t.String),
    ts: t.DateTime64(3, "UTC"),
    venue: t.String,
    qty: t.UInt32,
  },
  {
    roles: {
      eventTime: "ts",
      knownAt: "ts",
      assumedLag: "5m",
      dimensions: { venue: { values: ["NYSE", "ARCA"] } },
      identifiers: { symbol: "ticker" },
    },
  },
);
type RefShort577Schema = typeof refShort577 extends Frame<infer S> ? S : never;
assert<Equal<RefShort577Schema["venue"], ColType<TStr<"NYSE" | "ARCA">, false>>>();
refShort577.c.venue.is.NYSE;

const refLong577 = tableRef(
  "market",
  "trades",
  { ts: t.DateTime64(3, "UTC"), venue: t.String },
  { roles: { eventTime: "ts", dimensions: { venue: { values: ["NYSE"] } } } },
);
type RefLong577Schema = typeof refLong577 extends Frame<infer S> ? S : never;
assert<Equal<RefLong577Schema["venue"], ColType<TStr<"NYSE">, false>>>();

const refDyn577 = tableRef("market.trades");
const refDynRoles577 = tableRef("market.trades", { roles: { appendOnly: true } });
assert<Equal<typeof refDyn577, Frame<DynamicSchema>>>();
assert<Equal<typeof refDynRoles577, Frame<DynamicSchema>>>();

// @ts-expect-error single-string tableRef requires a dot ("db.table")
tableRef("trades");
// @ts-expect-error unknown column in inline tableRef("db.table", cols, { roles })
tableRef("market.trades", { ts: t.DateTime64(3, "UTC") }, { roles: { eventTime: "missing_ts" } });
// @ts-expect-error unknown column in inline tableRef("db", "table", cols, { roles })
tableRef("market", "trades", { ts: t.DateTime64(3, "UTC") }, { roles: { knownAt: "missing_ts" } });

type TradesSchema577 = typeof trades extends Frame<infer S> ? S : never;
type QuotesSchema577 = typeof quotes extends Frame<infer S> ? S : never;
type CatSchema577 = { readonly market: { readonly trades: TradesSchema577; readonly quotes: QuotesSchema577 } };
declare const snap577: CatalogSnapshot;
const overlay577: readonly RoleOverlayInput[] = [
  {
    database: "market",
    table: "trades",
    roles: {
      eventTime: "ts",
      knownAt: "ts",
      assumedLag: "10m",
      measures: { qty: { kind: "additive" } },
      identifiers: { symbol: "ticker" },
    },
  },
];
const cat577 = catalog<CatSchema577>(snap577, { roles: overlay577 }).annotate(overlay577);
const catTableShort577 = cat577.table("market.trades");
const catTableTwoArg577 = cat577.table("market", "quotes");
const catTableUnknown577 = cat577.table("market.unknown");
const dynName577: string = "market.trades";
const catTableDyn577 = cat577.table(dynName577 as `${string}.${string}`);
assert<Equal<typeof catTableShort577, CatalogTable<TradesSchema577>>>();
assert<Equal<typeof catTableTwoArg577, CatalogTable<QuotesSchema577>>>();
assert<Equal<typeof catTableUnknown577, TableHandle>>();
assert<Equal<typeof catTableDyn577, TableHandle>>();
catTableShort577.c.side.is.BUY;
catTableTwoArg577.c.bid;

declare const conn577: Connection<CatSchema577>;
const connTableShort577 = conn577.table("market.trades");
assert<Equal<typeof connTableShort577, CatalogTable<TradesSchema577>>>();

const connRoles577 = connect<CatSchema577>("http://localhost:8123", { roles: overlay577 });

// 4. .text summaries on advise() and checkCausal().
const adv577 = trades.advise();
const advAsArr577: readonly Advisory[] = adv577;
assert<Equal<typeof adv577, AdvisoryList>>();
assert<Equal<typeof adv577.text, string>>();
const causal577 = trades.checkCausal();
assert<Equal<typeof causal577, CausalCertificate>>();
assert<Equal<typeof causal577.text, string>>();

// ---- #574 (decision 0184): Expression sugar, safe division, finiteness, tryCast, combinators, and accessors ----
const tbl574 = tableRef("sugar", "t574", {
  id: t.Int32,
  opt_i32: t.Nullable(t.Int32),
  big: t.Int64,
  u64: t.UInt64,
  px: t.Float64,
  opt_px: t.Nullable(t.Float64),
  dec: t.Decimal(18, 4),
  s: t.String,
  opt_s: t.Nullable(t.String),
  side: t.Enum("BUY", "SELL"),
  ts: t.DateTime64(3, "UTC"),
  d: t.Date,
  flag: t.Bool,
  tags: t.Array(t.String),
  nums: t.Array(t.Int32),
});

// 1. 3-arg when(cond, thenVal, elseVal?) on Expr and Agg with exact non-nullability
const when3Expr574 = tbl574.select((r) => ({
  litBoth: when(r.flag, "yes", "no"),
  litOmit: when(r.flag, "yes"),
  litNull: when(r.flag, "yes", null),
  exprNonNull: when(r.flag, r.px, r.id.cast(t.Float64)),
  exprNullBranch: when(r.flag, r.opt_px, r.px),
  exprNullElse: when(r.flag, r.px, null),
  exprOmitElse: when(r.flag, r.px),
}));
type When3Expr574 = typeof when3Expr574 extends Frame<infer S> ? S : never;
assert<Equal<When3Expr574["litBoth"], ColType<TStr, false>>>();
assert<Equal<When3Expr574["litOmit"], ColType<TStr, true>>>();
assert<Equal<When3Expr574["litNull"], ColType<TStr, true>>>();
assert<Equal<When3Expr574["exprNonNull"], ColType<TFloat, false>>>();
assert<Equal<When3Expr574["exprNullBranch"], ColType<TFloat, true>>>();
assert<Equal<When3Expr574["exprNullElse"], ColType<TFloat, true>>>();
assert<Equal<When3Expr574["exprOmitElse"], ColType<TFloat, true>>>();

const when3Agg574 = tbl574.groupBy("side").agg((r) => ({
  litBoth: when(count().gt(0), "some", "none"),
  litOmit: when(count().gt(0), "some"),
  exprNonNull: when(count().gt(0), count(), 0n),
  exprNullElse: when(count().gt(0), r.px.mean(), null),
  exprOmitElse: when(count().gt(0), r.px.mean()),
}));
type When3Agg574 = typeof when3Agg574 extends Frame<infer S> ? S : never;
assert<Equal<When3Agg574["litBoth"], ColType<TStr, false>>>();
assert<Equal<When3Agg574["litOmit"], ColType<TStr, true>>>();
assert<Equal<When3Agg574["exprNonNull"], ColType<TInt<64, false>, false>>>();
assert<Equal<When3Agg574["exprNullElse"], ColType<TFloat, true>>>();
assert<Equal<When3Agg574["exprOmitElse"], ColType<TFloat, true>>>();

// @ts-expect-error 3-arg when rejects mixing row condition with Agg outcome
tbl574.groupBy("side").agg((r) => ({ bad: when(r.flag, count(), 0) }));
// @ts-expect-error 3-arg when rejects mixing Agg condition with row outcome
tbl574.groupBy("side").agg((r) => ({ bad: when(count().gt(0), r.px, 0) }));

// 2. NumericOps: divOrNull, divOrZero, rsub, rdiv + FloatOps: isFinite, isInfinite, finiteOrNull (Expr & Agg)
const numFloat574 = tbl574.select((r) => ({
  dNullF: r.px.divOrNull(r.id),
  dNullD: r.dec.divOrNull(2),
  dZeroF: r.opt_px.divOrZero(r.id),
  dZeroD: r.dec.divOrZero(2),
  rs: r.id.rsub(100),
  rd: r.id.rdiv(1),
  fin: r.px.isFinite(),
  finOpt: r.opt_px.isFinite(),
  inf: r.px.isInfinite(),
  finOrNull: r.px.finiteOrNull(),
}));
type NumFloat574 = typeof numFloat574 extends Frame<infer S> ? S : never;
assert<Equal<NumFloat574["dNullF"], ColType<TFloat, true>>>();
assert<Equal<NumFloat574["dNullD"], ColType<TDecimal, true>>>();
assert<Equal<NumFloat574["dZeroF"], ColType<TFloat, false>>>();
assert<Equal<NumFloat574["dZeroD"], ColType<TDecimal, false>>>();
assert<Equal<NumFloat574["rd"], ColType<TFloat, false>>>();
assert<Equal<NumFloat574["fin"], ColType<TBool, false>>>();
assert<Equal<NumFloat574["finOpt"], ColType<TBool, true>>>();
assert<Equal<NumFloat574["inf"], ColType<TBool, false>>>();
assert<Equal<NumFloat574["finOrNull"], ColType<TFloat, true>>>();

const numFloatAgg574 = tbl574.groupBy("side").agg((r) => ({
  dNull: r.px.sum().divOrNull(count()),
  dZero: r.px.sum().divOrZero(count()),
  rs: r.px.mean().rsub(1),
  rd: r.px.mean().rdiv(1),
  fin: r.px.mean().isFinite(),
  inf: r.px.mean().isInfinite(),
  finOrNull: r.px.mean().finiteOrNull(),
}));
type NumFloatAgg574 = typeof numFloatAgg574 extends Frame<infer S> ? S : never;
assert<Equal<NumFloatAgg574["dNull"], ColType<TFloat, true>>>();
assert<Equal<NumFloatAgg574["dZero"], ColType<TFloat, false>>>();
assert<Equal<NumFloatAgg574["fin"], ColType<TBool, true>>>();
assert<Equal<NumFloatAgg574["inf"], ColType<TBool, true>>>();
assert<Equal<NumFloatAgg574["finOrNull"], ColType<TFloat, true>>>();

// @ts-expect-error FloatOps.isFinite is not offered on Int32
tbl574.c.id.isFinite();
// @ts-expect-error FloatOps.finiteOrNull is not offered on String
tbl574.c.s.finiteOrNull();

// 3. CoreOps: tryCast, notIn, eqNullSafe + Enum-constrained mapValues + widened fillNull + Placeholder
const core574 = tbl574.select((r) => ({
  tcF: r.s.tryCast(t.Float64),
  tcI: r.s.tryCast(t.Int64),
  tcE: r.s.tryCast(t.Enum("A", "B")),
  niArr: r.side.notIn(["SELL"]),
  niParam: r.side.notIn(param("excluded")),
  niFrame: r.s.notIn(tbl574.select("s")),
  eqNS: r.opt_s.eqNullSafe(r.s),
  eqNSLit: r.opt_px.eqNullSafe(0),
  enumMap: r.side.mapValues({ BUY: 1, SELL: -1 }, 0),
  enumBig: r.side.mapValues({ BUY: 1n, SELL: -1n }, 0n),
  enumPartial: r.side.mapValues({ BUY: "buy" }),
  widenF: r.opt_i32.fillNull(r.px),
  widenI64: r.opt_i32.fillNull(r.big),
  widenI128: r.opt_i32.cast(t.Nullable(t.Int64)).fillNull(r.u64),
  fillParam: r.opt_i32.fillNull(param("def")),
  coalParam: coalesce(r.opt_px, param("p1"), 0),
  greatParam: greatest(r.px, param("p2")),
  leastParam: least(r.px, param("p3")),
}));
type Core574 = typeof core574 extends Frame<infer S> ? S : never;
assert<Equal<Core574["tcF"], ColType<TFloat, true>>>();
assert<Equal<Core574["tcI"], ColType<TInt<64, true>, true>>>();
assert<Equal<Core574["tcE"], ColType<TEnum<"A" | "B">, true>>>();
assert<Equal<Core574["niArr"], ColType<TBool, false>>>();
assert<Equal<Core574["eqNS"], ColType<TBool, false>>>();
assert<Equal<Core574["eqNSLit"], ColType<TBool, false>>>();
assert<Equal<Core574["enumMap"], ColType<TFloat, false>>>();
assert<Equal<Core574["enumBig"], ColType<TInt<64, true>, false>>>();
assert<Equal<Core574["enumPartial"], ColType<TStr, true>>>();
assert<Equal<Core574["widenF"], ColType<TFloat, false>>>();
assert<Equal<Core574["widenI64"], ColType<TInt<64, true>, false>>>();
assert<Equal<Core574["widenI128"], ColType<TInt<128, true>, false>>>();
assert<Equal<Core574["fillParam"], ColType<TInt<32, true>, false>>>();
assert<Equal<Core574["coalParam"], ColType<TFloat, false>>>();

// @ts-expect-error tryCast rejects non-scalar Array target (S8)
tbl574.c.s.tryCast(t.Array(t.String));
// @ts-expect-error tryCast rejects non-scalar Map target (S8)
tbl574.c.s.tryCast(t.Map(t.String, t.Int64));
// @ts-expect-error tryCast rejects non-scalar JSON target (S8)
tbl574.c.s.tryCast(t.JSON);
// @ts-expect-error Enum mapValues rejects unknown enum label key
tbl574.c.side.mapValues({ BUY: 1, HOLD: 0 }, 0);
// @ts-expect-error fillNull rejects lossy Float64 beside Int64
tbl574.c.opt_px.fillNull(tbl574.c.big);
// @ts-expect-error fillNull rejects Float64 beside Decimal (S13)
tbl574.c.opt_px.fillNull(tbl574.c.dec);

// 4. Top-level helpers (all, any, concat, concatWs, agoDate) & accessors (arr.contains, str.icontains/Expr, dt.*)
const helpers574 = tbl574
  .filter((r) =>
    all(
      any(r.flag, r.d.ge(agoDate("7d", { tz: "UTC" })), undefined),
      r.tags.arr.contains(param("tag")),
      r.tags.arr.contains(r.s),
      r.s.str.icontains("abc"),
      r.s.str.contains(r.opt_s),
      r.s.str.icontains(r.s),
      r.s.str.startsWith(r.s),
      r.s.str.endsWith(r.s),
      r.s.str.ilike(r.s),
      r.s.str.match(r.s),
      undefined,
    ),
  )
  .select((r) => ({
    c1: concat("#", r.id, r.s),
    cNull: concat(r.opt_s, "-", r.id),
    cw: concatWs("-", r.opt_s, r.s, r.id),
    cwParam: concatWs(param("sep"), r.s, r.id),
    eomD: r.d.endOfMonth(),
    eomDt: r.d.dt.endOfMonth(),
    eowD: r.d.endOfWeek(),
    eowDt: r.d.dt.endOfWeek(),
    eomTs: r.ts.endOfMonth({ tz: "UTC" }),
    eowTs: r.ts.dt.endOfWeek({ tz: "UTC" }),
    uxS: r.ts.dt.toUnixTimestamp(),
    uxMs: r.ts.dt.toUnixTimestamp("ms"),
    uxNs: r.ts.dt.toUnixTimestamp("ns"),
    allEmpty: all(undefined),
    anyEmpty: any(undefined),
  }));
type Helpers574 = typeof helpers574 extends Frame<infer S> ? S : never;
assert<Equal<Helpers574["c1"], ColType<TStr, false>>>();
assert<Equal<Helpers574["cNull"], ColType<TStr, true>>>();
assert<Equal<Helpers574["cw"], ColType<TStr, false>>>();
assert<Equal<Helpers574["eowD"], ColType<TDate, false>>>();
assert<Equal<Helpers574["eomTs"], ColType<TDate, false>>>();
assert<Equal<Helpers574["uxMs"], ColType<TInt<64, true>, false>>>();
assert<Equal<Helpers574["allEmpty"], ColType<TBool, false>>>();
assert<Equal<Helpers574["anyEmpty"], ColType<TBool, false>>>();

// @ts-expect-error dt.toUnixTimestamp rejects invalid unit
tbl574.c.ts.dt.toUnixTimestamp("d");
// @ts-expect-error concatWs rejects non-constant expression separator
concatWs(tbl574.c.s, tbl574.c.s);
// @ts-expect-error arr.contains rejects incompatible element expression
tbl574.c.tags.arr.contains(tbl574.c.id);
// @ts-expect-error DateAccessors.endOfWeek rejects tz option
tbl574.c.d.endOfWeek({ tz: "UTC" });

// ---------------------------------------------------------------------------
// Issue #571 (decision 0189): Window & Join Ergonomics
// ---------------------------------------------------------------------------

// 1. Reusable window() spec helper + bound rankings + single-call rankings
const w571Part = window({ by: "symbol", orderBy: ["ts", "seq"] });
const w571RollRows = window({ by: "symbol", orderBy: ["ts", "seq"], rows: 5, minPeriods: 2 });
const w571RollTime = window({ by: "symbol", window: "5m", on: "ts" });
assert<Equal<typeof w571Part, WindowSpec<"partition">>>();
assert<Equal<typeof w571RollRows, WindowSpec<"roll">>>();
assert<Equal<typeof w571RollTime, WindowSpec<"roll">>>();
// @ts-expect-error calendar duration rejected in window({ window })
window({ window: "1mo" });

const f571Win = trades.assign((r) => ({
  sumOver: r.qty.sum().over(w571Part),
  sumCum: r.qty.sum().cum(w571Part),
  meanRoll1: r.qty.mean().roll(w571RollRows),
  meanRoll2: r.qty.mean().over(w571RollRows),
  meanTime: r.qty.mean().over(w571RollTime),
  wRn: w571Part.rowNumber(),
  wRk: w571Part.rank(),
  wDr: w571Part.denseRank(),
  wNt: w571Part.ntile(4),
  wPr: w571Part.percentRank(),
  wCd: w571Part.cumeDist(),
  wNv: w571Part.nthValue(r.price, 2),
  // Single-call rankings with { by, orderBy } or WindowSpec directly return Expr
  scRn: rowNumber({ by: "symbol", orderBy: ["ts", "seq"] }),
  scRk: rank({ by: "symbol", orderBy: desc("qty") }),
  scDr: denseRank({ by: "symbol", orderBy: "qty" }),
  scNt: ntile(4, { by: "symbol", orderBy: "qty" }),
  scPr: percentRank({ by: "symbol", orderBy: "qty" }),
  scCd: cumeDist({ by: "symbol", orderBy: "qty" }),
  scNv: nthValue(r.price, 2, { by: "symbol", orderBy: "ts" }),
  scSpecRk: rank(w571Part),
  scSpecNt: ntile(4, w571Part),
  scSpecNv: nthValue(r.price, 1, w571Part),
  // Zero-by rankings still return Agg and compose with .over(...)
  aggRkOver: rank({ orderBy: "qty" }).over(w571Part),
}));
type S571Win = typeof f571Win extends Frame<infer S> ? S : never;
assert<Equal<S571Win["wRn"], ColType<TInt<64, false>, false>>>();
assert<Equal<S571Win["scRn"], ColType<TInt<64, false>, false>>>();
assert<Equal<S571Win["scPr"], ColType<TFloat, false>>>();
assert<Equal<S571Win["scNv"], ColType<TDecimal, true>>>();
// Zero-by ranking without .over() is still an Agg, rejected directly in assign()
// @ts-expect-error Agg cannot be assigned directly without .over()
trades.assign(() => ({ bad: rank({ orderBy: "qty" }) }));

// 2. lag / lead aliases + out-of-bounds default option + WindowSpec spread
const f571Shift = trades.assign((r) => ({
  lagNoDef: r.qty.lag(1, w571Part),
  lagWithDef: r.qty.lag(1, { ...w571Part, default: 0 }),
  leadWithDef: r.qty.lead(1, { by: "symbol", orderBy: "ts", default: 0 }),
  shiftWithDef: r.qty.shift(1, { by: "symbol", orderBy: "ts", default: 0 }),
  lagNullCol: r.fee.lag(1, { ...w571Part, default: 0 }),
  lagNullDef: r.qty.lag(1, { by: "symbol", orderBy: "ts", default: null }),
  lagDefault1: r.qty.lag(),
  leadDefault1: r.qty.lead(),
  diffWithSpec: r.qty.diff(1, w571Part),
  pctWithSpec: r.price.pctChange(1, w571Part),
}));
type S571Shift = typeof f571Shift extends Frame<infer S> ? S : never;
assert<Equal<S571Shift["lagNoDef"], ColType<TInt<32, false>, true>>>();
assert<Equal<S571Shift["lagWithDef"], ColType<TInt<32, false>, false>>>();
assert<Equal<S571Shift["leadWithDef"], ColType<TInt<32, false>, false>>>();
assert<Equal<S571Shift["shiftWithDef"], ColType<TInt<32, false>, false>>>();
assert<Equal<S571Shift["lagNullCol"], ColType<TFloat, true>>>();
assert<Equal<S571Shift["lagNullDef"], ColType<TInt<32, false>, true>>>();
// @ts-expect-error wrong default type on numeric lag
trades.c.qty.lag(1, { default: "bad" });

// 3. asofJoin mapped & mixed keys + role-defaulted tieBreak + inline { select }
const quotes571 = tableRef("market", "quotes_571", {
  ticker: t.String,
  exchange: t.String,
  available_at: t.DateTime64(3, "UTC"),
  bid: t.Decimal(18, 4),
  ask: t.Decimal(18, 4),
  seq_q: t.UInt64,
});
const f571AsofMapped = trades.asofJoin(quotes571, {
  on: { symbol: "ticker" },
  time: ["ts", "available_at"],
  select: ["bid"],
});
type S571AsofMapped = typeof f571AsofMapped extends Frame<infer S> ? S : never;
assert<Equal<S571AsofMapped["symbol"], ColType<TStr, false>>>();
assert<Equal<S571AsofMapped["bid"], ColType<TDecimal, true>>>();
assert<Equal<"ask" extends keyof S571AsofMapped ? true : false, false>>();
assert<Equal<"ticker" extends keyof S571AsofMapped ? true : false, false>>();

const f571AsofMixed = trades.asofJoin(quotes571, {
  on: [{ symbol: "ticker" }, { venue: "exchange" }],
  time: ["ts", "available_at"],
  tieBreak: "seq_q",
  select: { best_bid: "bid" },
});
type S571AsofMixed = typeof f571AsofMixed extends Frame<infer S> ? S : never;
assert<Equal<S571AsofMixed["best_bid"], ColType<TDecimal, true>>>();
assert<Equal<"bid" extends keyof S571AsofMixed ? true : false, false>>();

// 4. fullJoin, crossJoin, and inline { select } across Frame & LocalFrame
const f571LeftSel = trades.leftJoin(refs, { on: "symbol", select: ["lot"] });
type S571LeftSel = typeof f571LeftSel extends Frame<infer S> ? S : never;
assert<Equal<S571LeftSel["lot"], ColType<TInt<16, false>, true>>>();
assert<Equal<"venue_right" extends keyof S571LeftSel ? true : false, false>>();

const f571Full = trades.fullJoin(refs, { on: "symbol", select: { ref_lot: "lot" } });
type S571Full = typeof f571Full extends Frame<infer S> ? S : never;
assert<Equal<S571Full["symbol"], ColType<TStr, false>>>();
assert<Equal<S571Full["venue"], ColType<TStr, true>>>();
assert<Equal<S571Full["ref_lot"], ColType<TInt<16, false>, true>>>();
assert<Equal<"venue_right" extends keyof S571Full ? true : false, false>>();

const f571Cross = trades.crossJoin(refs, {
  where: (l, r) => l.symbol.ne(r.symbol),
  suffix: "_r",
  select: { ref_venue: "venue" },
});
type S571Cross = typeof f571Cross extends Frame<infer S> ? S : never;
assert<Equal<S571Cross["symbol"], ColType<TStr, false>>>();
assert<Equal<S571Cross["ref_venue"], ColType<TStr, false>>>();
assert<Equal<"lot" extends keyof S571Cross ? true : false, false>>();

// @ts-expect-error inline join select rejects unknown right column
trades.leftJoin(refs, { on: "symbol", select: ["nope"] });
// @ts-expect-error inline crossJoin select rejects unknown right column
trades.crossJoin(refs, { select: { bad: "nope" } });

const lf571Right = toLocal(null as unknown as Table<{ readonly code: ColType<TStr, false>; readonly label: ColType<TStr, false>; readonly weight: ColType<TFloat, false> }>);
const lf571Full = lf569.fullJoin(lf571Right, { on: "code", select: { lbl: "label" } });
type LS571Full = typeof lf571Full extends LocalFrame<infer S> ? S : never;
assert<Equal<LS571Full["lbl"], ColType<TStr, true>>>();
assert<Equal<"weight" extends keyof LS571Full ? true : false, false>>();
const lf571Cross = lf569.crossJoin(lf571Right, { where: (l, r) => l.code.ne(r.code), select: ["weight"] });
type LS571Cross = typeof lf571Cross extends LocalFrame<infer S> ? S : never;
assert<Equal<LS571Cross["weight"], ColType<TFloat, false>>>();
assert<Equal<"label" extends keyof LS571Cross ? true : false, false>>();

export {
  c536Stats,
  c536InvCount,
  c536SealedCache,
  c536SealedInv,
  c536ExecBypass,
  c536ExecRefresh,
  c536ExecFalse,
  c536BadCache,
  c536ConnectOpts,
  c536BadComp,
  c536Event,
  c536WarnEvent,
  c536Filter,
  j533,
  u533,
  d533,
  loc533,
  q539,
  agg539,
  win539,
  pre539,
  suf539,
  dm539,
  law539,
  lf572Semi,
  lf572Anti,
  lf572ColProp,
  lf572ColFn,
  lf572Ledger,
  lf572Then,
  lf572Arrow,
  lf572Drop0,
  lf572GbEmpty,
  lf572One,
  lf572MaybeOne,
  lf572ScalarNow,
  dx575Exists,
  dx575Count,
  dx575SqlParams,
  dx575LfExists,
  dx575LfCount,
  dx575Empty,
  dx575At,
  dx575First,
  dx575Last,
  dx575One,
  dx575MaybeOne,
  dx575Mapped,
  dx575Filtered,
  dx575Local,
  dx575TableUpcast,
  dx575AnyTableUpcast,
  dx575ConnShort,
  dx575ConnStaticTok,
  dx575ConnEnv,
  dx575ConnDispose,
  dx575SealedDispose,
  dx575CatFromJson,
  dx575ConnFromJson,
  dx575InlineTyped,
  dx575InlineInferred,
  whenRow570,
  whenAgg570,
  localAny570,
  sumSem570,
  rollSem570,
  rollSem570Default,
  strictRoles570,
  resampleSingle570,
  localResampleSingle570,
  u570Frame,
  u570Local,
  arrParam570,
  peer570,
  peerAgg570,
  asofSort570,
  asofSortMulti570,
  f569Fill,
  f569FillCb,
  lf569Fill,
  f569DropNamed,
  f569DropAll,
  lf569DropAll,
  f569Cast,
  lf569Cast,
  f569Each,
  f569EachRe,
  lf569Each,
  f569GbCount,
  f569CountBy,
  f569MixedGb,
  lf569MixedGb,
  f569Top,
  lf569Top,
  f569MixSel,
  f569SelMatch,
  lf569MixSel,
  lf569SelMatch,
  f569Tot1,
  f569Tot2,
  f569Tot3,
  lf569Tot,
  f569PivEnum,
  f569PivExplicit,
  lf569Piv,
  f569ResDef,
  f569ResBy,
  lf569ResDef,
  roles577,
  rolesPreset577,
  expectArr577,
  expectArrOpts577,
  expectVar577,
  expectVarOpts577,
  lfExpectArr577,
  lfExpectVar577,
  refShort577,
  refLong577,
  refDyn577,
  refDynRoles577,
  catTableShort577,
  catTableTwoArg577,
  catTableUnknown577,
  catTableDyn577,
  connTableShort577,
  connRoles577,
  advAsArr577,
  causal577,
  when3Expr574,
  when3Agg574,
  numFloat574,
  numFloatAgg574,
  core574,
  helpers574,
  f571Win,
  f571Shift,
  f571AsofMapped,
  f571AsofMixed,
  f571LeftSel,
  f571Full,
  f571Cross,
  lf571Full,
  lf571Cross,
};

// ---------------------------------------------------------------------------
// Issue #578 (decision 0192): Semantic Model Authoring & Request Ergonomics
// ---------------------------------------------------------------------------

// 1. Inline createModel(source, overlay) infers Sem, measureTypes, dimensionTypes, and relations directly
const dx578Base = createModel(syn3Cat, {
  market: {
    ref_map: { unique: ["ticker"] },
    orders: {
      unique: ["symbol", "ts"],
      dimensions: {
        day: { expr: (r) => r.ts.dt.floor("1d", { tz: "UTC" }), description: "UTC order day" },
        side_col: "side",
      },
      relations: {
        ref: { to: "market.ref_map", on: { symbol: "ticker" }, expect: "m:1" },
      },
      measures: (r) => ({
        trades: count(),
        total_px: r.px.sum(),
      }),
    },
  },
});

// 1b. Inline createModel(frameMap, overlay) also infers Sem without explicit type parameters
const dx578FrameMap = createModel(
  { market: { orders, ref_map: refMap } },
  {
    market: {
      orders: {
        measures: { trades: count() },
      },
    },
  },
);
const dx578FrameMapSum = dx578FrameMap.db.market.orders.summarize({ measures: ["trades"] });
assert<Equal<typeof dx578FrameMapSum, Frame<{ readonly trades: ColType<TInt<64, false>, false> }>>>();
// @ts-expect-error frame-map inline createModel() rejects unknown measure names
dx578FrameMap.db.market.orders.summarize({ measures: ["trades_typo"] });

// 2. Layered createModel(baseModel, overlay) preserves base Sem and statically types derived measure callbacks `m`
const dx578Model = createModel(dx578Base, {
  market: {
    orders: {
      measures: {
        avg_px: {
          kind: "derived",
          expr: (m) => m.total_px.cast(t.Float64).div(m.trades.cast(t.Float64)),
        },
      },
    },
  },
});

// @ts-expect-error derived measure callback catches misspelled sibling measure on layered model
createModel(dx578Base, { market: { orders: { measures: { bad: { kind: "derived", expr: (m) => m.trades_typo.div(1) } } } } });
// @ts-expect-error derived measure callback catches misspelled sibling measure on explicit Sem model
createModel<Syn3Catalog, Syn3Semantics>(syn3Cat, { market: { orders: { measures: { bad: { kind: "derived", expr: (m) => m.trades_typo.div(1) } } } } });
// @ts-expect-error TableSemanticDef.unique constrains column names to keyof S & string
createModel(syn3Cat, { market: { ref_map: { unique: ["not_a_col"] } } });
// @ts-expect-error inline createModel() catches misspelled measure name on summarize()
dx578Model.db.market.orders.summarize({ measures: ["avg_px_typo"] });

// 3. Static SummarizedSchema preserves measureTypes, dimensionTypes, and OuterCol relation types
const dx578Sum = dx578Model.db.market.orders.summarize({
  by: ["day", "side_col", "ref.sector"],
  measures: ["trades", "avg_px"],
});
assert<Equal<typeof dx578Sum.c.trades, Expr<TInt<64, false>, false>>>();
assert<Equal<typeof dx578Sum.c.avg_px, Expr<TFloat, false>>>();
assert<Equal<typeof dx578Sum.c.day, Expr<TTime, false>>>();
assert<Equal<typeof dx578Sum.c.side_col, Expr<TEnum<"BUY" | "SELL">, false>>>();
assert<Equal<typeof dx578Sum.c["ref.sector"], Expr<TStr, true>>>();
const dx578SumFill = dx578Sum.select((r) => ({ sec: r["ref.sector"].fillNull("unknown"), trades: r.trades }));

// 4. Curried summarize(spec) and rollup(spec) preserve static Frame schemas inside .pipe()
const dx578CurriedSum = orders.pipe(summarize({ by: "symbol", measures: { n: count() } }));
assert<Equal<typeof dx578CurriedSum, Frame<{ readonly symbol: ColType<TStr<"AAPL" | "MSFT">, false>; readonly n: ColType<TInt<64, false>, false> }>>>();
// @ts-expect-error curried summarize() output rejects unknown columns
dx578CurriedSum.select("nonexistent");

const dx578CurriedRoll = orders.pipe(rollup({ by: "symbol", columns: ["px"] }));
assert<Equal<typeof dx578CurriedRoll, Frame<{ readonly symbol: ColType<TStr<"AAPL" | "MSFT">, false>; readonly px: ColType<TAny, boolean> }>>>();
// @ts-expect-error curried rollup() output rejects unlisted columns
dx578CurriedRoll.select("qty");

// 5. SemanticTable.select() typed drill-through (variadic, alias record, row callback) with relation expansion
const dx578SelVar = dx578Model.db.market.orders.select("symbol", "day", "ref.sector");
assert<Equal<typeof dx578SelVar.c.symbol, Expr<TStr<"AAPL" | "MSFT">, false>>>();
assert<Equal<typeof dx578SelVar.c.day, Expr<TTime, false>>>();
assert<Equal<typeof dx578SelVar.c["ref.sector"], Expr<TStr, true>>>();
const dx578SelRec = dx578Model.db.market.orders.select({ sym: "symbol", sector: "ref.sector", d: "day" });
assert<Equal<typeof dx578SelRec.c.sym, Expr<TStr<"AAPL" | "MSFT">, false>>>();
assert<Equal<typeof dx578SelRec.c.sector, Expr<TStr, true>>>();
const dx578SelCb = dx578Model.db.market.orders.select((r) => ({
  sym: r.symbol,
  sec: r["ref.sector"].fillNull("none"),
  day: r.day,
}));
assert<Equal<typeof dx578SelCb.c.sec, Expr<TStr, false>>>();
// @ts-expect-error SemanticTable.select() rejects unknown column/dimension/relation path
dx578Model.db.market.orders.select("symbol", "ref.bogus");

// 6. model.toJsonSchema(), safeValidateRequest(), and AnalyticalRequest.where equality-map shorthand
const dx578Schema: QueryJsonSchema = dx578Model.toJsonSchema({ table: "market.orders" });
const dx578WhereMap: WhereEqualityMap = { symbol: "AAPL", side: ["buy", "sell"], "ref.sector": null };
const dx578Req: AnalyticalRequest = {
  from: "market.orders",
  where: dx578WhereMap,
  by: ["symbol"],
  measures: ["trades"],
};
const dx578Safe1: SafeValidateResult = safeValidateRequest(dx578Model, dx578Req);
const dx578Safe2: SafeValidateResult = dx578Model.safeValidateRequest(dx578Req);
if (dx578Safe1.ok) {
  const _v: ValidatedAnalyticalRequest = dx578Safe1.value;
  void _v;
} else {
  const _e: readonly ValidationIssue[] = dx578Safe1.errors;
  void _e;
}

// ---- #576: Formula DSL parity, SQL sugar, in-formula windows, and TAny default typing (decision 0187) ----
const f576Untyped = expr`price * qty`;
assert<Equal<typeof f576Untyped, FormulaExpr<TAny, boolean>>>();
const f576Chained = orders
  .filter(f576Untyped.gt(100))
  .assign({
    rounded: expr`px * 2`.round(2),
    shifted: expr`px * 2`.add(1).cast(t.Float64),
    tried: expr`tryCast(symbol, ${t.Float64})`,
    casted: expr`cast(px, ${t.Int64})`,
    mapped: expr`mapValues(side, ${{ BUY: 1, SELL: -1 }}, 0)`,
    share: expr`px / sum(px).over(symbol)`.round(4),
    ranked: expr`rowNumber(${desc("px")}).over(${{ by: "symbol" }})`,
    rolling: expr`mean(px).roll(${{ rows: 3, orderBy: "ts" }})`,
    lowered: expr`symbol`.str.lower(),
  })
  .qualify(where`rowNumber(${desc("px")}).over(symbol) <= 3 and title not ilike '%draft%'`);
const f576Agg = orders.groupBy("symbol").agg({
  s: expr`px * 2`.sum(),
  m: expr`px ?? 0`.mean(),
});
assert<Equal<typeof f576Agg.c.s, Expr<TAny, false>>>();
assert<Equal<typeof f576Agg.c.m, Expr<TAny, true>>>();
// @ts-expect-error AggValue is still rejected in where templates after widening WhereInterpolation
where`px > ${orders.c.px.mean()}`;

// ---------------------------------------------------------------------------
// Wave 4 (#580, decision 0193): centered/forward roll, sample, quantiles, topK, windowFunnel, unpivot, withRollup/withCube
// ---------------------------------------------------------------------------
const w580Tbl = tableRef("fin", "w580", {
  sym: t.String,
  venue: t.String,
  ts: t.DateTime64(3, "UTC"),
  id: t.UInt64,
  px: t.Float64,
  bid: t.Int32,
  ask: t.Nullable(t.Float64),
  flag: t.Bool,
});

// 1. Centered & forward roll() + reusable window() specs
const w580CenteredRows = w580Tbl.assign((r) => ({
  ma_c: r.px.mean().roll({ preceding: 2, following: 2, by: "sym", orderBy: ["ts", "id"] }),
  ma_f: r.px.mean().roll({ preceding: 0, following: 3, by: "sym", orderBy: ["ts", "id"] }),
  ma_t: r.px.mean().roll({ preceding: "1h", following: "30m", on: "ts", by: "sym" }),
  ma_w: r.px.mean().roll(window({ preceding: 1, following: 1, by: "sym", orderBy: ["ts", "id"] })),
}));
assert<Equal<typeof w580CenteredRows.c.ma_c, Expr<TFloat, true>>>();
assert<Equal<typeof w580CenteredRows.c.ma_t, Expr<TFloat, true>>>();

// 2. Frame.sample()
const w580Sampled = w580Tbl.sample(0.1, { offset: 0.2 });
assert<Equal<typeof w580Sampled, typeof w580Tbl>>();
const w580SampleRows = w580Tbl.sample(10000);
assert<Equal<typeof w580SampleRows, typeof w580Tbl>>();

// 3. quantiles(), topK(), windowFunnel()
const w580Agg = w580Tbl.groupBy("sym").agg((r) => ({
  qs: r.px.quantiles([0.5, 0.9, 0.99]),
  qsa: r.px.quantiles([0.5], { approx: true }),
  tk: r.venue.topK(3, { loadFactor: 5 }),
  tkNull: r.ask.topK(2),
  wf1: windowFunnel("1h", r.ts, r.flag, r.px.gt(0)),
  wf2: windowFunnel({ window: 100, on: r.id, conditions: [r.flag, r.px.gt(0)], mode: "strict_once" }),
  wf3: windowFunnel({ window: "1h", conditions: [r.flag] }),
}));
assert<Equal<typeof w580Agg.c.qs, Expr<TArray<TFloat, false>, false>>>();
assert<Equal<typeof w580Agg.c.tk, Expr<TArray<TStr, false>, false>>>();
assert<Equal<typeof w580Agg.c.tkNull, Expr<TArray<TFloat, false>, false>>>();
assert<Equal<typeof w580Agg.c.wf1, Expr<TInt<8, false>, false>>>();
assert<Equal<typeof w580Agg.c.wf2, Expr<TInt<8, false>, false>>>();

// @ts-expect-error quantiles is numeric-only
w580Tbl.c.sym.quantiles([0.5]);

// 4. Frame.unpivot() static output schema + defaults
const w580UnpivDefault = w580Tbl.unpivot({ columns: ["px", "bid"] });
assert<Equal<typeof w580UnpivDefault.c.name, Expr<TStr, false>>>();
assert<Equal<typeof w580UnpivDefault.c.value, Expr<TFloat, false>>>();
assert<Equal<typeof w580UnpivDefault.c.sym, Expr<TStr, false>>>();
// @ts-expect-error unpivoted column is removed from output schema
w580UnpivDefault.c.px;

const w580UnpivCustom = w580Tbl.unpivot({ columns: ["px", "ask"], nameAs: "field", valueAs: "val" });
assert<Equal<typeof w580UnpivCustom.c.field, Expr<TStr, false>>>();
assert<Equal<typeof w580UnpivCustom.c.val, Expr<TFloat, true>>>();
// @ts-expect-error unknown column in unpivot columns rejected
w580Tbl.unpivot({ columns: ["px", "nope"] });

// 5. Grouped.withRollup() & Grouped.withCube() null-fill group keys statically
const w580Rollup = w580Tbl.groupBy("sym", "venue").withRollup().agg((r) => ({ n: count(), total: r.px.sum() }));
assert<Equal<typeof w580Rollup.c.sym, Expr<TStr, true>>>();
assert<Equal<typeof w580Rollup.c.venue, Expr<TStr, true>>>();
assert<Equal<typeof w580Rollup.c.n, Expr<TInt<64, false>, false>>>();
assert<Equal<typeof w580Rollup.c.total, Expr<TFloat, false>>>();

const w580CubeCount = w580Tbl.groupBy("sym", "venue").withCube().count("rows");
assert<Equal<typeof w580CubeCount.c.sym, Expr<TStr, true>>>();
assert<Equal<typeof w580CubeCount.c.venue, Expr<TStr, true>>>();
assert<Equal<typeof w580CubeCount.c.rows, Expr<TInt<64, false>, false>>>();

// 6. LocalFrame / LocalGrouped Wave 4 parity
declare const w580LocalTbl: Table<typeof w580Tbl extends Frame<infer S> ? S : never>;
const w580Local = toLocal(w580LocalTbl);
const w580LocalSample = w580Local.sample(0.5, { offset: 0.25 });
assert<Equal<typeof w580LocalSample, typeof w580Local>>();
const w580LocalUnpiv = w580Local.unpivot({ columns: ["px", "ask"], nameAs: "metric", valueAs: "val" });
assert<Equal<typeof w580LocalUnpiv.c.metric, Expr<TStr, false>>>();
assert<Equal<typeof w580LocalUnpiv.c.val, Expr<TFloat, true>>>();
const w580LocalRollup = w580Local.groupBy("sym", "venue").withRollup().agg((r) => ({ n: count() }));
assert<Equal<typeof w580LocalRollup.c.sym, Expr<TStr, true>>>();
const w580LocalCube = w580Local.groupBy("sym", "venue").withCube().count();
assert<Equal<typeof w580LocalCube.c.venue, Expr<TStr, true>>>();

// ---------------------------------------------------------------------------
// ADR 0190 (#573): DynamicSchema preservation across verbs, dynamic string[] args, and ts pack `on` aliases
// ---------------------------------------------------------------------------

declare const dyn573: Frame<DynamicSchema>;
declare const dyn573Right: Frame<DynamicSchema>;
declare const dyn573Local: LocalFrame<DynamicSchema>;
declare const dyn573Cols: readonly string[];

const d573Assign = dyn573.assign((r) => ({ x: r["a"]!.add(1) }));
assert<Equal<typeof d573Assign, Frame<DynamicSchema>>>();
const d573Drop = dyn573.drop(...dyn573Cols);
assert<Equal<typeof d573Drop, Frame<DynamicSchema>>>();
const d573Select = dyn573.select(...dyn573Cols);
assert<Equal<typeof d573Select, Frame<DynamicSchema>>>();
const d573SelectCb = dyn573.select((r) => ({ x: r["a"]! }));
assert<Equal<typeof d573SelectCb, Frame<DynamicSchema>>>();
const d573Rename = dyn573.rename({ a: "b" });
assert<Equal<typeof d573Rename, Frame<DynamicSchema>>>();
const d573RenameWith = dyn573.renameWith({ prefix: "p_" });
assert<Equal<typeof d573RenameWith, Frame<DynamicSchema>>>();
const d573Roles = dyn573.withRoles({ eventTime: "ts", entityKeys: ["sym"] });
assert<Equal<typeof d573Roles, Frame<DynamicSchema>>>();
const d573Fill = dyn573.fillNull({ a: 0 });
assert<Equal<typeof d573Fill, Frame<DynamicSchema>>>();
const d573DropNull = dyn573.dropNull("a");
assert<Equal<typeof d573DropNull, Frame<DynamicSchema>>>();
const d573Cast = dyn573.cast({ a: t.Float64 });
assert<Equal<typeof d573Cast, Frame<DynamicSchema>>>();
const d573AssignEach = dyn573.assignEach(dyn573Cols, (c) => c.cast(t.Float64));
assert<Equal<typeof d573AssignEach, Frame<DynamicSchema>>>();
const d573GroupAgg = dyn573.groupBy(dyn573Cols).agg({ n: count() });
assert<Equal<typeof d573GroupAgg, Frame<DynamicSchema>>>();
const d573GroupCnt = dyn573.groupBy(dyn573Cols).count();
assert<Equal<typeof d573GroupCnt, Frame<DynamicSchema>>>();
const d573GroupRollup = dyn573.groupBy(dyn573Cols).withRollup().agg({ n: count() });
assert<Equal<typeof d573GroupRollup, Frame<DynamicSchema>>>();
const d573GroupCube = dyn573.groupBy(dyn573Cols).withCube().count();
assert<Equal<typeof d573GroupCube, Frame<DynamicSchema>>>();
const d573Agg = dyn573.agg({ n: count() });
assert<Equal<typeof d573Agg, Frame<DynamicSchema>>>();
const d573WithTotals = d573GroupAgg.withTotals();
assert<Equal<typeof d573WithTotals, Frame<DynamicSchema>>>();
const d573Resample = dyn573.resample("1h", { on: "ts" }).agg({ n: count() });
assert<Equal<typeof d573Resample, Frame<DynamicSchema>>>();
const d573Explode = dyn573.explode("arr", { outer: true });
assert<Equal<typeof d573Explode, Frame<DynamicSchema>>>();
const d573Unpivot = dyn573.unpivot({ columns: dyn573Cols, nameAs: "metric", valueAs: "val" });
assert<Equal<typeof d573Unpivot, Frame<DynamicSchema>>>();
const d573Join = dyn573.join(dyn573Right, { on: "id" });
assert<Equal<typeof d573Join, Frame<DynamicSchema>>>();
const d573LeftJoinConcrete = dyn573.leftJoin(orders, { on: "symbol" });
assert<Equal<typeof d573LeftJoinConcrete, Frame<DynamicSchema>>>();
const d573FullJoin = dyn573.fullJoin(dyn573Right, { on: "id" });
assert<Equal<typeof d573FullJoin, Frame<DynamicSchema>>>();
const d573CrossJoin = dyn573.crossJoin(dyn573Right);
assert<Equal<typeof d573CrossJoin, Frame<DynamicSchema>>>();
const d573Asof = dyn573.asofJoin(dyn573Right, { on: "id", time: ["ts", "ts"] });
assert<Equal<typeof d573Asof, Frame<DynamicSchema>>>();
const d573Union = dyn573.unionByName(orders);
assert<Equal<typeof d573Union, Frame<DynamicSchema>>>();

const l573Chain = dyn573Local
  .assign((r) => ({ x: r["a"]!.add(1) }))
  .drop(...dyn573Cols)
  .select(...dyn573Cols)
  .unpivot({ columns: dyn573Cols })
  .groupBy(dyn573Cols)
  .withRollup()
  .agg({ n: count() });
assert<Equal<typeof l573Chain, LocalFrame<DynamicSchema>>>();

// ts pack: optional `on` on ts.ohlcv (role-defaulted) and `on` alias on rolling/returns/zscore/lagFeatures
const ts573Ohlcv = orders.pipe(ts.ohlcv({ every: "1h", price: "px" }));
const ts573Ret = orders.pipe(ts.returns({ value: "px", on: "ts", by: "symbol" }));
const ts573Roll = orders.pipe(ts.rollingStats({ value: "px", rows: 5, on: "ts", by: "symbol" }));
const ts573Z = orders.pipe(ts.zscore({ value: "px", rows: 5, on: "ts", by: "symbol" }));
const ts573Lag = orders.pipe(ts.lagFeatures({ value: "px", lags: [1, 2], on: "ts", by: "symbol" }));

export {
  syn3NoOverlay,
  syn3CallbackFreeSum,
  dx578FrameMapSum,
  dx578SumFill,
  dx578CurriedSum,
  dx578CurriedRoll,
  dx578SelVar,
  dx578SelRec,
  dx578SelCb,
  dx578Schema,
  dx578Safe1,
  dx578Safe2,
  f576Chained,
  f576Agg,
  w580CenteredRows,
  w580Sampled,
  w580SampleRows,
  w580Agg,
  w580UnpivDefault,
  w580UnpivCustom,
  w580Rollup,
  w580CubeCount,
  w580LocalSample,
  w580LocalUnpiv,
  w580LocalRollup,
  w580LocalCube,
  d573Assign,
  d573Drop,
  d573Select,
  d573SelectCb,
  d573Rename,
  d573RenameWith,
  d573Roles,
  d573Fill,
  d573DropNull,
  d573Cast,
  d573AssignEach,
  d573GroupAgg,
  d573GroupCnt,
  d573GroupRollup,
  d573GroupCube,
  d573Agg,
  d573WithTotals,
  d573Resample,
  d573Explode,
  d573Unpivot,
  d573Join,
  d573LeftJoinConcrete,
  d573FullJoin,
  d573CrossJoin,
  d573Asof,
  d573Union,
  l573Chain,
  ts573Ohlcv,
  ts573Ret,
  ts573Roll,
  ts573Z,
  ts573Lag,
};

// ---------------------------------------------------------------------------
// Decision 0202 (#596 follow-up): LitExpr & BoolOps boolean overloads
// ---------------------------------------------------------------------------

const d202Agg = trades.groupBy("symbol").agg((r) => ({
  oneMinusRatio: lit(1, t.Float64).sub(r.fee.sum().div(r.qty.sum())),
  twoTimesCount: lit(2, t.UInt64).mul(count()),
  litLtSum: lit(1, t.Float64).lt(r.fee.sum()),
  aggAndTrue: r.qty.sum().gt(0).and(true),
  aggOrFalse: r.qty.sum().gt(0).or(false),
  trueAndAgg: lit(true, t.Bool).and(r.qty.sum().gt(0)),
}));
assert<Equal<typeof d202Agg.c.oneMinusRatio, Expr<TFloat, false>>>();
assert<Equal<typeof d202Agg.c.litLtSum, Expr<TBool, false>>>();
assert<Equal<typeof d202Agg.c.aggAndTrue, Expr<TBool, false>>>();
assert<Equal<typeof d202Agg.c.aggOrFalse, Expr<TBool, false>>>();
assert<Equal<typeof d202Agg.c.trueAndAgg, Expr<TBool, false>>>();

const d202Filter = trades.filter((r) => r.qty.gt(1).and(true).or(false));
assert<Equal<typeof d202Filter, typeof trades>>();

// Ternary combining a row column and lit() collapses cleanly to Expr<T, N> so .add() works without casts.
const d202TernaryFlag = Math.random() > 0.5;
const d202Ternary = trades.assign((r) => {
  const lhs = d202TernaryFlag ? r.fee.fillNull(0) : lit(0, t.Float64);
  const rhs = d202TernaryFlag ? r.qty.cast(t.Float64) : lit(0, t.Float64);
  return { sumPair: lhs.add(rhs) };
});
assert<Equal<typeof d202Ternary.c.sumPair, Expr<TFloat, false>>>();

// Mixing a row column with an agg remains a static error, and an agg built from lit().sub(agg) is refused in assign/filter.
// @ts-expect-error cannot mix row expression with aggregate reduction
trades.groupBy("symbol").agg((r) => ({ badRowAgg: r.qty.mul(r.qty.sum()) }));
// @ts-expect-error aggregate produced by lit().sub(agg) is not a row expression
trades.assign((r) => ({ badAssignAgg: lit(1, t.Float64).sub(r.fee.sum()) }));
// @ts-expect-error aggregate boolean produced by lit().lt(agg) is not a row filter predicate
trades.filter((r) => lit(1, t.Float64).lt(r.fee.sum()));

export { d202Agg, d202Filter, d202Ternary };

// ---------------------------------------------------------------------------
// Decision 0205 (#617): RollupSpec aliased `by` records & RollupSchema typing
// ---------------------------------------------------------------------------

const d205Snap = tableRef("fin", "positions", {
  asof: t.Date,
  entity: t.String,
  ccy: t.String,
  balance: t.Decimal(18, 2),
}).withRoles({
  eventTime: "asof",
  measures: [["balance", { kind: "snapshot", entityKey: ["entity"], currencyColumn: "ccy" }]],
});
const d205Rolled = rollup(d205Snap, {
  by: [{ report_date: d205Snap.c.asof }, { currency: d205Snap.c.ccy }],
  columns: ["balance"],
});
assert<Equal<typeof d205Rolled.c.report_date, Expr<TDate, false>>>();
assert<Equal<typeof d205Rolled.c.currency, Expr<TStr, false>>>();

export { d205Rolled };

// ---------------------------------------------------------------------------
// Decision 0203 (#611): param/ago/agoDate/now LitExpr beside aggregates & when()
// ---------------------------------------------------------------------------

const d203Tbl = tableRef("analytics", "orders_611", {
  id: t.UInt32,
  flag: t.Bool,
  flag2: t.Bool,
  price: t.Float64,
  i32: t.Int32,
  u32: t.UInt32,
  i64: t.Int64,
  u64: t.UInt64,
  dec: t.Decimal(18, 4),
  ts: t.DateTime("UTC"),
  d: t.Date,
  tags: t.Array(t.String),
  optTags: t.Array(t.Nullable(t.String)),
});
const d203Dyn = d203Tbl.untyped();

// 1. Typed param(), param.optional(), ago(), agoDate(), now() return LitExpr (strict subtype of Expr)
const d203Param = param("rate", t.Float64);
const d203Ago = ago("7d");
const d203AgoDate = agoDate("7d");
const d203Now = now();
assert<Equal<typeof d203Param, LitExpr<TFloat, false>>>();
assert<Equal<typeof d203Ago, LitExpr<TTime, false>>>();
assert<Equal<typeof d203AgoDate, LitExpr<TDate, false>>>();
assert<Equal<typeof d203Now, LitExpr<TTime, false>>>();

// Both agg.op(const) and const.op(agg), plus Agg-grain when() with typed params
const d203Agg = d203Tbl.groupBy("flag").agg((r) => ({
  aggMulParam: r.price.sum().mul(param("rate", t.Float64)),
  paramMulAgg: param("rate", t.Float64).mul(r.price.sum()),
  maxTsGtAgo: r.ts.max().gt(ago("7d")),
  agoLtMaxTs: ago("7d").lt(r.ts.max()),
  maxDGtAgoDate: r.d.max().gt(agoDate("7d")),
  agoDateLtMaxD: agoDate("7d").lt(r.d.max()),
  maxTsLtNow: r.ts.max().lt(now()),
  nowGtMaxTs: now().gt(r.ts.max()),
  whenAggParam: when([[r.price.sum().gt(param("min", t.Float64)), r.price.sum()]], param("fallback", t.Float64)),
  whenAggParam3: when(r.price.sum().gt(param("min", t.Float64)), r.price.sum(), param("fallback", t.Float64)),
  whenAggNullBranch: when([[r.price.sum().gt(0), null]], r.price.sum()),
}));
assert<Equal<typeof d203Agg.c.aggMulParam, Expr<TFloat, false>>>();
assert<Equal<typeof d203Agg.c.paramMulAgg, Expr<TFloat, false>>>();
assert<Equal<typeof d203Agg.c.maxTsGtAgo, Expr<TBool, true>>>();
assert<Equal<typeof d203Agg.c.agoLtMaxTs, Expr<TBool, true>>>();
assert<Equal<typeof d203Agg.c.maxDGtAgoDate, Expr<TBool, true>>>();
assert<Equal<typeof d203Agg.c.agoDateLtMaxD, Expr<TBool, true>>>();
assert<Equal<typeof d203Agg.c.maxTsLtNow, Expr<TBool, true>>>();
assert<Equal<typeof d203Agg.c.nowGtMaxTs, Expr<TBool, true>>>();
assert<Equal<typeof d203Agg.c.whenAggParam, Expr<TFloat, false>>>();
assert<Equal<typeof d203Agg.c.whenAggParam3, Expr<TFloat, false>>>();
assert<Equal<typeof d203Agg.c.whenAggNullBranch, Expr<TFloat, true>>>();

// Ternaries combining a row column with param()/ago()/now() collapse cleanly to Expr<T, N>.
const d203Flag = Math.random() > 0.5;
const d203Ternary = d203Tbl.assign((r) => {
  const numExpr = d203Flag ? r.price : param("fallback", t.Float64);
  const tsExpr = d203Flag ? r.ts : ago("7d");
  return {
    scaled: numExpr.add(1),
    recent: tsExpr.lt(now()),
  };
});
assert<Equal<typeof d203Ternary.c.scaled, Expr<TFloat, false>>>();
assert<Equal<typeof d203Ternary.c.recent, Expr<TBool, false>>>();

// 2. when() fixes: Array literals, null non-otherwise branches, TAny reconciliation, untyped param(), lossless numeric widening
const d203When = d203Tbl.select((r) => ({
  arrColEmpty: when([[r.flag, r.tags]], []),
  arrColEmpty3: when(r.flag, r.tags, []),
  arrLitBoth: when(r.flag, ["a"], ["b"]),
  arrLitEmptyElse: when(r.flag, ["a"], []),
  arrLitEmptyThen: when(r.flag, [], ["b"]),
  arrLitNullableElem: when(r.flag, [null, "a"], ["b"]),
  arrColOptNullElem: when(r.flag, r.optTags, [null, "x"]),
  nullBranchPairs: when([[r.flag, null]], r.price),
  nullBranch3: when(r.flag, null, r.price),
  nullBranchLit3: when(r.flag, null, "fallback"),
  nullFirstThenExpr: when([[r.flag, null], [r.flag2, r.price]]),
  paramThen: when(r.flag, param("a"), r.price),
  paramElse: when(r.flag, r.price, param("b")),
  paramPairs: when([[r.flag, param("a")], [r.flag2, r.price]], param("b")),
  widenI32I64: when(r.flag, r.i32, r.i64),
  widenI32U32: when(r.flag, r.i32, r.u32),
  widenI32F64: when(r.flag, r.i32, r.price),
  widenI64U64: when(r.flag, r.i64, r.u64),
  widenDecI32: when(r.flag, r.dec, r.i32),
  widenMultiSignedUnsigned: when([[r.flag, r.u32], [r.flag2, r.i32]], r.i32),
  anyFirst: when(r.flag, d203Dyn.c.dyn, lit(0, t.Float64)),
  anySecond: when(r.flag, lit(0, t.Float64), d203Dyn.c.dyn),
}));
assert<Equal<typeof d203When.c.arrColEmpty, Expr<TArray<TStr, false>, false>>>();
assert<Equal<typeof d203When.c.arrColEmpty3, Expr<TArray<TStr, false>, false>>>();
assert<Equal<typeof d203When.c.arrLitBoth, Expr<TArray<TStr, false>, false>>>();
assert<Equal<typeof d203When.c.arrLitEmptyElse, Expr<TArray<TStr, false>, false>>>();
assert<Equal<typeof d203When.c.arrLitEmptyThen, Expr<TArray<TStr, false>, false>>>();
assert<Equal<typeof d203When.c.arrLitNullableElem, Expr<TArray<TStr, true>, false>>>();
assert<Equal<typeof d203When.c.arrColOptNullElem, Expr<TArray<TStr, true>, false>>>();
assert<Equal<typeof d203When.c.nullBranchPairs, Expr<TFloat, true>>>();
assert<Equal<typeof d203When.c.nullBranch3, Expr<TFloat, true>>>();
assert<Equal<typeof d203When.c.nullBranchLit3, Expr<TStr, true>>>();
assert<Equal<typeof d203When.c.nullFirstThenExpr, Expr<TFloat, true>>>();
assert<Equal<typeof d203When.c.paramThen, Expr<TFloat, false>>>();
assert<Equal<typeof d203When.c.paramElse, Expr<TFloat, false>>>();
assert<Equal<typeof d203When.c.paramPairs, Expr<TFloat, false>>>();
assert<Equal<typeof d203When.c.widenI32I64, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof d203When.c.widenI32U32, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof d203When.c.widenI32F64, Expr<TFloat, false>>>();
assert<Equal<typeof d203When.c.widenI64U64, Expr<TInt<128, true>, false>>>();
assert<Equal<typeof d203When.c.widenDecI32, Expr<TDecimal, false>>>();
assert<Equal<typeof d203When.c.widenMultiSignedUnsigned, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof d203When.c.anyFirst, Expr<TFloat, true>>>();
assert<Equal<typeof d203When.c.anySecond, Expr<TFloat, true>>>();

// Negative static checks for Decision 0203 (#611)
// @ts-expect-error cannot multiply aggregate by a bare row column
d203Tbl.groupBy("flag").agg((r) => ({ bad: r.price.sum().mul(r.price) }));
// @ts-expect-error standalone typed param is not an aggregate measure
d203Tbl.agg(() => ({ bad: param("p", t.Float64) }));
// @ts-expect-error standalone ago() is not an aggregate measure
d203Tbl.agg(() => ({ bad: ago("7d") }));
// @ts-expect-error all-null when() has no value type
when(d203Tbl.c.flag, null, null);
// @ts-expect-error all-null pairs when() has no value type
when([[d203Tbl.c.flag, null]], null);
// @ts-expect-error untyped params without a typed sibling have no value type
when(d203Tbl.c.flag, param("a"), param("b"));
// @ts-expect-error lossy numeric widening Int64 + Float64 is rejected in when()
when(d203Tbl.c.flag, d203Tbl.c.i64, d203Tbl.c.price);
// @ts-expect-error lossy numeric widening Decimal + Float64 is rejected in when()
when(d203Tbl.c.flag, d203Tbl.c.dec, d203Tbl.c.price);
// @ts-expect-error empty array literals without a typed sibling have no element type
when(d203Tbl.c.flag, [], []);

export { d203Agg, d203Ternary, d203When };

// ---------------------------------------------------------------------------
// Decision 0209 (#613): JoinRightSide explicit right keys, Array filter shorthand,
// pivot Date values, tableRef({ roles }).final()/insertInto(), schemaless inRange
// ---------------------------------------------------------------------------

const d209Left = tableRef("d209.orders", {
  order_id: t.UInt32,
  user_id: t.UInt32,
  ts: t.DateTime64(3, "UTC"),
  d: t.Date,
  tags: t.Array(t.String),
}, { roles: { eventTime: "ts" } });
const d209Right = tableRef("d209.users", {
  id: t.UInt32,
  name: t.String,
  r_ts: t.DateTime64(3, "UTC"),
  seq: t.UInt64,
});

// 1. tableRef({ roles }).final() & insertInto(tableRef({ roles }))
const d209Final = d209Left.final();
assert<Equal<typeof d209Final, typeof d209Left>>();
const d209Ins = d209Left.insertInto(d209Left);
assert<Equal<typeof d209Ins, CompiledQuery>>();

// 2. pivot() with Date values on Date column and aggregate-grain dictGet()
const d209Piv = d209Left.pivot({ by: "user_id", on: "d", values: [new Date("2025-01-01T00:00:00Z")] });
assert<Equal<typeof d209Piv.c.user_id, Expr<TInt<32, false>, false>>>();
const d209DictPiv = d209Left.pivot({
  by: "user_id",
  on: "d",
  values: ["2025-01-01"],
  agg: (r) => dictGet<TStr>("d209.labels", "name", r.order_id.argMax(r.ts), { default: "none" }),
});
assert<Equal<typeof d209DictPiv.c["2025-01-01"], Expr<TStr, boolean>>>();

// 3. Mapped-key & same-named join({ select }) keeping explicitly selected right keys
const d209Inner = d209Left.join(d209Right, { on: { user_id: "id" }, select: ["id", "name"] });
type D209Inner = typeof d209Inner extends Frame<infer S> ? S : never;
assert<Equal<D209Inner["id"], ColType<TInt<32, false>, false>>>();
assert<Equal<D209Inner["name"], ColType<TStr, false>>>();

const d209LeftJ = d209Left.leftJoin(d209Right, { on: { user_id: "id" }, select: ["id", "name"] });
type D209LeftJ = typeof d209LeftJ extends Frame<infer S> ? S : never;
assert<Equal<D209LeftJ["id"], ColType<TInt<32, false>, true>>>();
assert<Equal<D209LeftJ["name"], ColType<TStr, true>>>();

const d209SingleSel = d209Left.leftJoin(d209Right, { on: { user_id: "id" }, select: "id" });
type D209SingleSel = typeof d209SingleSel extends Frame<infer S> ? S : never;
assert<Equal<D209SingleSel["id"], ColType<TInt<32, false>, true>>>();

const d209Full = d209Left.fullJoin(d209Right, { on: { user_id: "id" }, select: { id: "id", user_name: "name" } });
type D209Full = typeof d209Full extends Frame<infer S> ? S : never;
assert<Equal<D209Full["id"], ColType<TInt<32, false>, true>>>();
assert<Equal<D209Full["user_name"], ColType<TStr, true>>>();

const d209SameLeft = tableRef("d209.l", { id: t.UInt32, x: t.Int32 });
const d209SameJoin = d209SameLeft.leftJoin(d209Right, { on: "id", select: ["id", "name"] });
type D209SameJoin = typeof d209SameJoin extends Frame<infer S> ? S : never;
assert<Equal<D209SameJoin["id"], ColType<TInt<32, false>, false>>>();
assert<Equal<D209SameJoin["id_right"], ColType<TInt<32, false>, true>>>();
assert<Equal<D209SameJoin["name"], ColType<TStr, true>>>();

const d209SameCustom = d209SameLeft.join(d209Right, { on: "id", suffix: "_r", select: ["id", "name"] });
type D209SameCustom = typeof d209SameCustom extends Frame<infer S> ? S : never;
assert<Equal<D209SameCustom["id_r"], ColType<TInt<32, false>, false>>>();

const d209Asof = d209Left.asofJoin(d209Right, { on: { user_id: "id" }, time: ["ts", "r_ts"], tieBreak: "seq", select: ["id", "name"] });
type D209Asof = typeof d209Asof extends Frame<infer S> ? S : never;
assert<Equal<D209Asof["id"], ColType<TInt<32, false>, true>>>();

// LocalFrame parity for mapped-key select keeping right key
const d209LocLeft = toLocal(null as unknown as Table<{ readonly user_id: ColType<TInt<32, false>, false>; readonly tags: ColType<TArray<TStr, false>, false> }>);
const d209LocRight = toLocal(null as unknown as Table<{ readonly id: ColType<TInt<32, false>, false>; readonly name: ColType<TStr, false> }>);
const d209LocJoin = d209LocLeft.leftJoin(d209LocRight, { on: { user_id: "id" }, select: ["id", "name"] });
type D209LocJoin = typeof d209LocJoin extends LocalFrame<infer S> ? S : never;
assert<Equal<D209LocJoin["id"], ColType<TInt<32, false>, true>>>();
assert<Equal<D209LocJoin["name"], ColType<TStr, true>>>();

// 4. FilterRecord on Array(String) column (single array equality and list-of-arrays isIn)
const d209ArrEq = d209Left.filter({ tags: ["a", "b"] });
const d209ArrIn = d209Left.filter({ tags: [["a", "b"], ["c"]] });
const d209LocArrEq = d209LocLeft.filter({ tags: ["a", "b"] });
const d209LocArrIn = d209LocLeft.filter({ tags: [["a", "b"], ["c"]] });

// 5. Schemaless inRange with calendar dates
const d209Dyn = tableRef("d209.dyn");
const d209DynRange = d209Dyn.filter(d209Dyn.col("d").inRange("2025-01-01", "2025-02-01"));

// ---- Decision 0216 (#625): JsonSchemaObject recursive $defs/definitions and allOf/if/then keywords ----
const d216Schema: QueryJsonSchema = dx578Model.toJsonSchema({ draft: "2020-12" });
const d216Defs: Readonly<Record<string, JsonSchema>> | undefined = d216Schema.parameters.$defs;
const d216Draft07Defs: Readonly<Record<string, JsonSchema>> | undefined = d216Schema.parameters.definitions;
const d216AllOf: readonly JsonSchema[] | undefined = d216Schema.parameters.allOf;
const d216Branch: JsonSchema = {
  if: { properties: { from: { const: "market.orders" } }, required: ["from"] },
  then: { properties: { where: { type: "array", items: { $ref: "#/$defs/WhereExpr" } } } },
};

export {
  d209Final, d209Ins, d209Piv, d209DictPiv, d209Inner, d209LeftJ, d209SingleSel, d209Full,
  d209SameJoin, d209SameCustom, d209Asof, d209LocJoin,
  d209ArrEq, d209ArrIn, d209LocArrEq, d209LocArrIn, d209DynRange,
  d216Schema, d216Defs, d216Draft07Defs, d216AllOf, d216Branch,
};

// ---------------------------------------------------------------------------
// Decision 0206 (#612): Table value round-tripping & WindowSpec interpolation
// ---------------------------------------------------------------------------

const d206Tbl = tableRef("fin", "ledger_612", {
  id: t.Int64,
  dept: t.String,
  flag: t.Bool,
  d: t.Date,
  d32: t.Date32,
  ts: t.DateTime64(6, "UTC"),
  amt: t.Decimal(18, 4),
});
const d206Date = null as unknown as DateValue;
const d206Inst = null as unknown as InstantValue;
const d206Dec = null as unknown as DecimalValue;

assert<Equal<DateValue extends Lit<TDate> ? true : false, true>>();
assert<Equal<InstantValue extends Lit<TTime> ? true : false, true>>();
assert<Equal<DecimalValue extends Lit<TDecimal> ? true : false, true>>();
assert<Equal<DateValue extends BindValue ? true : false, true>>();
assert<Equal<InstantValue extends BindValue ? true : false, true>>();
assert<Equal<DecimalValue extends BindValue ? true : false, true>>();

const d206Filtered = d206Tbl
  .filter((r) => [
    r.d.eq(d206Date),
    r.d32.inRange(d206Date, d206Date),
    r.d.isIn([d206Date]),
    r.ts.eq(d206Inst),
    r.ts.inRange(d206Inst, d206Inst),
    r.ts.isIn([d206Inst]),
    r.amt.eq(d206Dec),
    r.amt.between(d206Dec, d206Dec),
    r.amt.isIn([d206Dec]),
    r.amt.add(d206Dec).gt(d206Dec),
  ])
  .filter({ d: d206Date, ts: d206Inst, amt: d206Dec })
  .filter({ d: [d206Date], ts: [d206Inst], amt: [d206Dec] })
  .filter((r) => [r.d.eq(param("d")), r.ts.eq(param("ts")), r.amt.eq(param("amt")), r.d.isIn(param("ds"))])
  .bind({ d: d206Date, ts: d206Inst, amt: d206Dec, ds: [d206Date] })
  .expect(law.between("d", d206Date, d206Date), law.between("ts", d206Inst, d206Inst), law.in("amt", [d206Dec]));

const d206Lits = d206Tbl.assign((r) => ({
  ld: lit(d206Date, t.Date),
  ld32: lit(d206Date, t.Date32),
  lts: lit(d206Inst, t.DateTime64(6, "UTC")),
  lamt: lit(d206Dec, t.Decimal(18, 4)),
  wd: when([[r.flag, d206Date]], d206Date),
  wts: when(r.flag, d206Inst, d206Inst),
  wamt: when([[r.flag, d206Dec]], d206Dec),
  wmix: when([[r.flag, r.amt]], d206Dec),
  label: concat(d206Date, "-", d206Inst, "-", d206Dec),
}));
assert<Equal<typeof d206Lits.c.ld, Expr<TDate, false>>>();
assert<Equal<typeof d206Lits.c.lts, Expr<TTime, false>>>();
assert<Equal<typeof d206Lits.c.lamt, Expr<TDecimal, false>>>();
assert<Equal<typeof d206Lits.c.wd, Expr<TDate, false>>>();
assert<Equal<typeof d206Lits.c.wts, Expr<TTime, false>>>();
assert<Equal<typeof d206Lits.c.wamt, Expr<TDecimal, false>>>();
assert<Equal<typeof d206Lits.c.wmix, Expr<TDecimal, false>>>();

const d206DynRange = d206Tbl.untyped().filter((r) => [r.d.inRange(d206Date, d206Date), r.ts.inRange(d206Inst, d206Inst)]);

// Cross-kind Table value mismatches remain compile-time errors (S15, S27)
// @ts-expect-error InstantValue cannot be compared to a Date column
d206Tbl.c.d.eq(d206Inst);
// @ts-expect-error DateValue cannot be compared to a DateTime column
d206Tbl.c.ts.eq(d206Date);
// @ts-expect-error DecimalValue cannot be compared to an Int64 column
d206Tbl.c.id.eq(d206Dec);
// @ts-expect-error DateValue cannot be passed to lit(..., t.DateTime64)
lit(d206Date, t.DateTime64(6, "UTC"));
// @ts-expect-error InstantValue cannot be passed to lit(..., t.Date)
lit(d206Inst, t.Date);
// @ts-expect-error DecimalValue cannot be passed to lit(..., t.Float64)
lit(d206Dec, t.Float64);

// WindowSpec interpolation in expr`` and where``
const d206WPart = window({ by: "dept", orderBy: ["ts", "id"] });
const d206WRoll = window({ by: "dept", rows: 3, orderBy: ["ts", "id"] });
const d206FormulaWin = d206Tbl
  .assign({
    s_over: expr`sum(amt).over(${d206WPart})`,
    s_over_roll: expr`sum(amt).over(${d206WRoll})`,
    s_cum: expr`sum(amt).cum(${d206WPart})`,
    m_roll: expr`mean(amt).roll(${d206WRoll})`,
    p_shift: expr`shift(amt, 1, ${d206WPart})`,
    p_lag: expr`lag(amt, 1, ${d206WPart})`,
    p_lead: expr`lead(amt, 1, ${d206WPart})`,
    p_lag_def: expr`lag(amt, 1, ${{ ...d206WPart, default: d206Dec }})`,
    rn: expr`rowNumber(${d206WPart})`,
    val_eq: expr`d = ${d206Date} and ts = ${d206Inst} and amt = ${d206Dec}`,
  })
  .qualify(where`rowNumber().over(${d206WPart}) <= 3 and rowNumber(${d206WPart}) <= 3 and d in ${[d206Date]}`);

export { d206Filtered, d206Lits, d206DynRange, d206FormulaWin };

// ---- Issue #621 / decision 0212: Table & AnyTable serialization methods ----
declare const tbl621: Table<{
  readonly id: ColType<TInt<64, false>, false>;
  readonly px: ColType<TDecimal, true>;
  readonly tag: ColType<TStr, false>;
}>;
declare const anyTbl621: AnyTable;

const srOpts621: SerializableRowsOptions = { bigintAsString: "always" };
const jsonOpts621: JsonWriteOptions = { pretty: 2, bigintAsString: "unsafe" };
const csvOpts621: DelimitedWriteOptions = { delimiter: ";", header: false, nullText: "NULL", lineEnding: "\r\n" };

const serRows621: Record<string, unknown>[] = tbl621.toSerializableRows();
const serRowsReadonly621: readonly Record<string, unknown>[] = tbl621.toSerializableRows(srOpts621);
const json621: string = tbl621.toJson();
const jsonPretty621: string = tbl621.toJson(jsonOpts621);
const jsonBoolPretty621: string = tbl621.toJson({ pretty: true });
const csv621: string = tbl621.toCsv();
const csvCustom621: string = tbl621.toCsv(csvOpts621);
const ndjson621: string = tbl621.toNdjson();
const ndjsonAlways621: string = tbl621.toNdjson({ bigintAsString: "always" });

const anySerRows621: readonly Record<string, unknown>[] = anyTbl621.toSerializableRows();
const anyJson621: string = anyTbl621.toJson({ pretty: true });
const anyCsv621: string = anyTbl621.toCsv({ header: false });
const anyNdjson621: string = anyTbl621.toNdjson({ bigintAsString: "unsafe" });

// @ts-expect-error Table.toSerializableRows rejects invalid bigintAsString mode
tbl621.toSerializableRows({ bigintAsString: "never" });
// @ts-expect-error Table.toCsv rejects invalid lineEnding value
tbl621.toCsv({ lineEnding: "\r" });

export {
  anyCsv621,
  anyJson621,
  anyNdjson621,
  anySerRows621,
  csv621,
  csvCustom621,
  json621,
  jsonBoolPretty621,
  jsonPretty621,
  ndjson621,
  ndjsonAlways621,
  serRows621,
  serRowsReadonly621,
};

// ---- #620 / decision 0214: LocalFrame parity (join expect/validate/clocks, withRoles/roles, bind, advise, checkCausal, values) ----
const d214Left = toLocal(null as unknown as Table<{
  readonly id: ColType<TInt<32, false>, false>;
  readonly sym: ColType<TStr, false>;
  readonly ts: ColType<TTime, false>;
  readonly ka: ColType<TTime, false>;
  readonly side: ColType<TStr, false>;
}>);
const d214Right = toLocal(null as unknown as Table<{
  readonly id: ColType<TInt<32, false>, false>;
  readonly sym: ColType<TStr, false>;
  readonly rka: ColType<TTime, false>;
  readonly score: ColType<TFloat, false>;
}>);

// Join expect / validate / knownAt / recordedAt on LocalFrame
const d214Inner = d214Left.join(d214Right, { on: "id", expect: "1:1", validate: true, knownAt: "later", recordedAt: "later" });
const d214LeftJ = d214Left.leftJoin(d214Right, { on: "id", expect: "m:1", validate: true, knownAt: "later", recordedAt: "later" });
const d214FullJ = d214Left.fullJoin(d214Right, { on: "id", expect: "1:1", validate: true });
const d214SemiJ = d214Left.semiJoin(d214Right, { on: "id", expect: "m:1", validate: true });
const d214AntiJ = d214Left.antiJoin(d214Right, { on: "id", expect: "m:1", validate: true });
// @ts-expect-error fullJoin does not accept knownAt: "later"
d214Left.fullJoin(d214Right, { on: "id", knownAt: "later" });
// @ts-expect-error semiJoin does not accept knownAt: "later"
d214Left.semiJoin(d214Right, { on: "id", knownAt: "later" });
// @ts-expect-error antiJoin does not accept recordedAt: "later"
d214Left.antiJoin(d214Right, { on: "id", recordedAt: "later" });

// withRoles() narrows dimension string hints; unknown column rejected
const d214Roled = d214Left.withRoles({
  eventTime: "ts",
  knownAt: "ka",
  entityKeys: ["sym"],
  dimensions: { side: { values: ["buy", "sell"] } },
});
type D214RoledS = typeof d214Roled extends LocalFrame<infer S> ? S : never;
assert<Equal<D214RoledS["side"], ColType<TStr<"buy" | "sell">, false>>>();
// @ts-expect-error withRoles rejects unknown column name
d214Left.withRoles({ eventTime: "missing_col" });

// roles(), bind(), advise(), checkCausal(), values()
const d214Roles: FrameRoles = d214Roled.roles();
const d214Bound = d214Roled.bind({ p: 1, q: "x" });
assert<Equal<typeof d214Bound, typeof d214Roled>>();
const d214Adv: AdvisoryList = d214Roled.advise();
const d214Cert: CausalCertificate = d214Roled.checkCausal({ asOf: "ka", granularity: "time", allowLookahead: ["side"] });
// @ts-expect-error checkCausal rejects unknown asOf column
d214Roled.checkCausal({ asOf: "missing_col" });

const d214ValOpts: LocalValuesOptions = { counts: true, order: "count", limit: 20, window: "7d", now: "2026-01-01T00:00:00Z" };
const d214Vals = d214Roled.values("sym", d214ValOpts);
assert<Equal<typeof d214Vals, ValueList<string>>>();
const d214ValsHint = d214Roled.values("side", d214ValOpts);
assert<Equal<typeof d214ValsHint, ValueList<"buy" | "sell" | (string & {})>>>();
const d214ValsNoCounts = d214Roled.values("id", { counts: false, order: "value" });
assert<Equal<typeof d214ValsNoCounts, ValueList<number>>>();
// @ts-expect-error values({ counts: false }) rejects order: "count"
d214Roled.values("side", { counts: false, order: "count" });
// @ts-expect-error values rejects unknown column name
d214Roled.values("missing_col");

export {
  d214Inner, d214LeftJ, d214FullJ, d214SemiJ, d214AntiJ,
  d214Roled, d214Roles, d214Bound, d214Adv, d214Cert,
  d214Vals, d214ValsHint, d214ValsNoCounts,
};

// ---------------------------------------------------------------------------
// Decision 0211 (#619): Formula parity helpers, reductions, and options records
// ---------------------------------------------------------------------------
const d211Tbl = tableRef("d211.events", {
  id: t.UInt32,
  dept: t.String,
  ts: t.DateTime64(3, "UTC"),
  d: t.Date32,
  price: t.Float64,
  qty: t.Int64,
  fee: t.Nullable(t.Float64),
  raw_dt: t.String,
  ev: t.String,
  active: t.Bool,
}, { roles: { eventTime: "ts", tieBreakSeq: "id", entityKeys: ["dept"], uniqueOrder: true } });

const d211WPart = window({ by: "dept", orderBy: ["ts", "id"] });
const d211Assigned = d211Tbl.assign({
  widened_qty: expr`widen(qty)`,
  eq_ns: expr`eqNullSafe(fee, price) and fee <=> null`,
  parsed_named: expr`dt.parse(raw_dt, type: 'Date32', format: '%Y-%m-%d')`,
  parsed_obj: expr`dt.parse(raw_dt, ${{ type: t.Date32, format: "%Y-%m-%d" }})`,
  roll_center: expr`mean(price).roll(1, 1, ${d211WPart})`,
  roll_time_center: expr`mean(price).roll('1h', '30m', by: dept, on: ts)`,
  shift_pos_def: expr`shift(price, 1, 0, ${d211WPart})`,
  lag_pos_def: expr`lag(price, 1, 0)`,
  lead_pos_def: expr`lead(price, 1, 0)`,
});
const d211Agg = d211Tbl.groupBy("dept").agg({
  qs: expr`quantiles(price, [0.5, 0.95], approx: true)`,
  qs_arr: expr`quantiles(price, ${[0.5, 0.95]})`,
  tk: expr`topK(ev, 3, ${{ loadFactor: 5 }})`,
  wf: expr`windowFunnel(${{ window: "1h", on: "ts", conditions: [d211Tbl.c.active], mode: "strict_order" }})`,
  last_p: expr`last(price)`,
});
const d211Filtered = d211Tbl.filter(where`inRange(ts, ${param.optional("from")}, ${param.optional("to")}) and fee <=> ${param("f")}`);

export { d211Assigned, d211Agg, d211Filtered };

// ---------------------------------------------------------------------------
// Decision 0218 (#627): Role-defaulted asofJoin({ time }) & latestBy(), single-string time, variadic dedup
// ---------------------------------------------------------------------------
const d218Left = tableRef("d218.orders", {
  sym: t.String,
  venue: t.String,
  ts: t.DateTime64(3, "UTC"),
  id: t.UInt64,
  px: t.Float64,
}, { roles: { entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "id" } });

const d218Right = tableRef("d218.quotes", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  qts: t.DateTime64(3, "UTC"),
  seq: t.UInt64,
  bid: t.Float64,
}, { roles: { entityKeys: ["sym"], eventTime: "qts", tieBreakSeq: "seq" } });

const d218NoSharedTime = tableRef("d218.quotes_only_qts", {
  sym: t.String,
  qts: t.DateTime64(3, "UTC"),
  seq: t.UInt64,
  bid: t.Float64,
});

// 1. asofJoin: omitted options, omitted time (role-defaulted), single-string shared time, tuple time
const d218AsofNoOpts = d218Left.asofJoin(d218Right);
const d218AsofRoleTime = d218Left.asofJoin(d218Right, { on: "sym", select: ["bid"] });
const d218AsofStrTime = d218Left.asofJoin(d218Right, { on: "sym", time: "ts", tieBreak: "seq" });
const d218AsofTupleTime = d218Left.asofJoin(d218Right, { on: "sym", time: ["ts", "qts"] });
assert<Equal<typeof d218AsofRoleTime, Frame<{
  readonly sym: ColType<TStr, false>;
  readonly venue: ColType<TStr, false>;
  readonly ts: ColType<TTime, false>;
  readonly id: ColType<TInt<64, false>, false>;
  readonly px: ColType<TFloat, false>;
  readonly bid: ColType<TFloat, true>;
}>>>();
// @ts-expect-error asofJoin single-string time rejects column missing on right side
d218Left.asofJoin(d218NoSharedTime, { on: "sym", time: "ts", tieBreak: "seq" });
// @ts-expect-error asofJoin single-string time rejects non-temporal column
d218Left.asofJoin(d218Right, { on: "sym", time: "sym", tieBreak: "seq" });

// 2. latestBy: 0 args, { key } only, { orderBy } only, { key, orderBy }
const d218Latest0 = d218Left.latestBy();
const d218LatestEmpty = d218Left.latestBy({});
const d218LatestKeyOnly = d218Left.latestBy({ key: "sym" });
const d218LatestOrderOnly = d218Left.latestBy({ orderBy: [desc("ts"), desc("id")] });
const d218LatestBoth = d218Left.latestBy({ key: ["sym", "venue"], orderBy: "ts" });
assert<Equal<typeof d218Latest0, typeof d218Left>>();
assert<Equal<typeof d218LatestEmpty, typeof d218Left>>();
assert<Equal<typeof d218LatestKeyOnly, typeof d218Left>>();
assert<Equal<typeof d218LatestOrderOnly, typeof d218Left>>();
assert<Equal<typeof d218LatestBoth, typeof d218Left>>();
// @ts-expect-error latestBy rejects unknown key column
d218Left.latestBy({ key: "missing_col" });

// 3. dedup: single, array, variadic, and trailing { orderBy, tieBreak } (names, SortKeySpec, callback)
const d218Dedup1 = d218Left.dedup("sym");
const d218DedupArr = d218Left.dedup(["sym", "venue"]);
const d218DedupVar = d218Left.dedup("sym", "venue");
const d218DedupVar3 = d218Left.dedup("sym", "venue", "ts");
const d218DedupOpts1 = d218Left.dedup("sym", { orderBy: desc("ts") });
const d218DedupOptsArr = d218Left.dedup(["sym", "venue"], { orderBy: desc("ts"), tieBreak: desc("id") });
const d218DedupOptsVar = d218Left.dedup("sym", "venue", { orderBy: (r) => [r.ts.desc(), r.id.desc()] });
const d218DedupOptsVarCb = d218Left.dedup("sym", "venue", { orderBy: desc("ts"), tieBreak: (r) => r.id.desc() });
assert<Equal<typeof d218Dedup1, typeof d218Left>>();
assert<Equal<typeof d218DedupArr, typeof d218Left>>();
assert<Equal<typeof d218DedupVar, typeof d218Left>>();
assert<Equal<typeof d218DedupVar3, typeof d218Left>>();
assert<Equal<typeof d218DedupOpts1, typeof d218Left>>();
assert<Equal<typeof d218DedupOptsArr, typeof d218Left>>();
assert<Equal<typeof d218DedupOptsVar, typeof d218Left>>();
assert<Equal<typeof d218DedupOptsVarCb, typeof d218Left>>();
// @ts-expect-error dedup rejects unknown variadic key column
d218Left.dedup("sym", "missing_col");
// @ts-expect-error dedup rejects unknown column in orderBy
d218Left.dedup("sym", "venue", { orderBy: desc("missing_col") });
// @ts-expect-error dedup rejects unknown trailing option key
d218Left.dedup("sym", { orderBy: "ts", badOpt: true });

// 4. LocalFrame & DynamicSchema parity
type D218LRow = {
  readonly sym: ColType<TStr, false>;
  readonly venue: ColType<TStr, false>;
  readonly ts: ColType<TTime, false>;
  readonly id: ColType<TInt<64, false>, false>;
};
type D218RRow = {
  readonly sym: ColType<TStr, false>;
  readonly ts: ColType<TTime, false>;
  readonly seq: ColType<TInt<64, false>, false>;
  readonly bid: ColType<TFloat, false>;
};
const d218LocL = null as unknown as LocalFrame<D218LRow>;
const d218LocR = null as unknown as LocalFrame<D218RRow>;
const d218LocAsof0 = d218LocL.asofJoin(d218LocR);
const d218LocAsofStr = d218LocL.asofJoin(d218LocR, { on: "sym", time: "ts", select: ["bid"] });
const d218LocLatest = d218LocL.latestBy().latestBy({ key: "sym" }).latestBy({ orderBy: "ts" });
const d218LocDedup = d218LocL.dedup("sym", "venue", { orderBy: desc("ts"), tieBreak: desc("id") });
assert<Equal<typeof d218LocLatest, LocalFrame<D218LRow>>>();
assert<Equal<typeof d218LocDedup, LocalFrame<D218LRow>>>();
// @ts-expect-error LocalFrame.dedup rejects unknown variadic key column
d218LocL.dedup("sym", "missing_col");

const d218Dyn = tableRef("d218.dyn");
const d218DynR = tableRef("d218.dyn_r");
const d218DynChain = d218Dyn
  .asofJoin(d218DynR, { on: "sym", time: "ts", tieBreak: "seq" })
  .latestBy()
  .dedup("sym", "venue", { orderBy: desc("ts"), tieBreak: desc("seq") });
assert<Equal<typeof d218DynChain, Frame<DynamicSchema>>>();

export {
  d218AsofNoOpts, d218AsofRoleTime, d218AsofStrTime, d218AsofTupleTime,
  d218Latest0, d218LatestEmpty, d218LatestKeyOnly, d218LatestOrderOnly, d218LatestBoth,
  d218Dedup1, d218DedupArr, d218DedupVar, d218DedupVar3,
  d218DedupOpts1, d218DedupOptsArr, d218DedupOptsVar, d218DedupOptsVarCb,
  d218LocAsof0, d218LocAsofStr, d218LocLatest, d218LocDedup, d218DynChain,
};

// ---------------------------------------------------------------------------
// Decision 0220 (#628): Dual-mode ts.* transforms on Frame and LocalFrame
// ---------------------------------------------------------------------------
const d220Local = toLocal(null as unknown as Table<{
  readonly ts: ColType<TTime, false>;
  readonly dept: ColType<TStr, false>;
  readonly price: ColType<TFloat, false>;
  readonly qty: ColType<TInt<64, true>, false>;
}>);

const d220Ohlcv = ts.ohlcv(d211Tbl, { on: "ts", every: "1h", price: "price", size: "qty", by: "dept" });
const d220OhlcvPipe = d211Tbl.pipe(ts.ohlcv({ on: "ts", every: "1h", price: "price", size: "qty", by: "dept" }));
assert<Equal<typeof d220Ohlcv, typeof d220OhlcvPipe>>();
const d220OhlcvLoc = ts.ohlcv(d220Local, { on: "ts", every: "1h", price: "price", size: "qty", by: "dept" });
assert<Equal<typeof d220OhlcvLoc, LocalFrame<typeof d220Ohlcv extends Frame<infer S> ? S : never>>>();

const d220Roll = ts.rollingStats(d211Tbl, { value: "price", rows: 5, on: "ts", by: "dept" });
const d220RollPipe = d211Tbl.pipe(ts.rollingStats({ value: "price", rows: 5, on: "ts", by: "dept" }));
assert<Equal<typeof d220Roll, typeof d220RollPipe>>();
const d220RollLoc = ts.rollingStats(d220Local, { value: "price", rows: 5, on: "ts", by: "dept" });
assert<Equal<typeof d220RollLoc, LocalFrame<typeof d220RollLoc extends LocalFrame<infer S> ? S : never>>>();
type D220RollLocS = typeof d220RollLoc extends LocalFrame<infer S> ? S : never;
assert<Equal<D220RollLocS["price_mean"], ColType<TFloat, true>>>();

const d220Ret = ts.returns(d211Tbl, { value: "price", on: "ts", by: "dept", kind: "simple" });
const d220RetPipe = d211Tbl.pipe(ts.returns({ value: "price", on: "ts", by: "dept", kind: "simple" }));
assert<Equal<typeof d220Ret, typeof d220RetPipe>>();
const d220RetLoc = ts.returns(d220Local, { value: "price", on: "ts", by: "dept", kind: "simple" });
type D220RetLocS = typeof d220RetLoc extends LocalFrame<infer S> ? S : never;
assert<Equal<D220RetLocS["price_ret"], ColType<TFloat, true>>>();

const d220Z = ts.zscore(d211Tbl, { value: "price", rows: 5, on: "ts", by: "dept" });
const d220ZPipe = d211Tbl.pipe(ts.zscore({ value: "price", rows: 5, on: "ts", by: "dept" }));
assert<Equal<typeof d220Z, typeof d220ZPipe>>();
const d220ZLoc = ts.zscore(d220Local, { value: "price", rows: 5, on: "ts", by: "dept" });
type D220ZLocS = typeof d220ZLoc extends LocalFrame<infer S> ? S : never;
assert<Equal<D220ZLocS["price_zscore"], ColType<TFloat, true>>>();

const d220Vwap = ts.vwap(d211Tbl, { price: "price", size: "qty", rows: 5, on: "ts", by: "dept" });
const d220VwapPipe = d211Tbl.pipe(ts.vwap({ price: "price", size: "qty", rows: 5, on: "ts", by: "dept" }));
assert<Equal<typeof d220Vwap, typeof d220VwapPipe>>();
const d220VwapLoc = ts.vwap(d220Local, { price: "price", size: "qty", rows: 5, on: "ts", by: "dept" });
type D220VwapLocS = typeof d220VwapLoc extends LocalFrame<infer S> ? S : never;
assert<Equal<D220VwapLocS["vwap"], ColType<TFloat, true>>>();

const d220Lag = ts.lagFeatures(d211Tbl, { value: "price", lags: [1, 2], on: "ts", by: "dept" });
const d220LagPipe = d211Tbl.pipe(ts.lagFeatures({ value: "price", lags: [1, 2], on: "ts", by: "dept" }));
assert<Equal<typeof d220Lag, typeof d220LagPipe>>();
const d220LagLoc = ts.lagFeatures(d220Local, { value: "price", lags: [1, 2], on: "ts", by: "dept" });
type D220LagLocS = typeof d220LagLoc extends LocalFrame<infer S> ? S : never;
assert<Equal<D220LagLocS["price_lag1"], ColType<TFloat, true>>>();
assert<Equal<D220LagLocS["price_lag2"], ColType<TFloat, true>>>();

// @ts-expect-error direct ts.ohlcv rejects unknown price column
ts.ohlcv(d211Tbl, { on: "ts", every: "1h", price: "missing_col" });
// @ts-expect-error direct ts.returns rejects missing required options
ts.returns(d211Tbl);
// @ts-expect-error direct ts.vwap on LocalFrame rejects unknown size column
ts.vwap(d220Local, { price: "price", size: "missing_col", rows: 5, on: "ts" });

export {
  d220Ohlcv, d220OhlcvLoc,
  d220Roll, d220RollLoc,
  d220Ret, d220RetLoc,
  d220Z, d220ZLoc,
  d220Vwap, d220VwapLoc,
  d220Lag, d220LagLoc,
};

// ---------------------------------------------------------------------------
// Decision 0219 (#629): Direct toLocal(rows), scalar({ strict: true }), and
// shift/lag/lead WindowSpec + { default } + untyped param() + lossless widening
// ---------------------------------------------------------------------------
const d219Inferred = toLocal([
  {
    sym: "AAPL",
    ok: true,
    id: 1n,
    px: 190.5,
    ts: new Date("2026-01-01T00:00:00Z"),
    day: null as DateValue | null,
    inst: null as InstantValue | null,
    amt: null as DecimalValue | null,
    empty: null,
  },
]);
type D219InferredSchema = typeof d219Inferred extends LocalFrame<infer S> ? S : never;
assert<Equal<D219InferredSchema["sym"], ColType<TStr, false>>>();
assert<Equal<D219InferredSchema["ok"], ColType<TBool, false>>>();
assert<Equal<D219InferredSchema["id"], ColType<TInt<64, true>, false>>>();
assert<Equal<D219InferredSchema["ts"], ColType<TTime, false>>>();
assert<Equal<D219InferredSchema["day"], ColType<TDate, true>>>();
assert<Equal<D219InferredSchema["inst"], ColType<TTime, true>>>();
assert<Equal<D219InferredSchema["amt"], ColType<TDecimal, true>>>();
assert<Equal<D219InferredSchema["empty"], ColType<TStr, true>>>();

const d219RowsWithOpts = toLocal([{ sym: "AAPL", px: 100 }], { now: "2026-01-10T00:00:00Z" });
const d219RowsWithEmptyOpts = toLocal([{ sym: "AAPL", px: 100 }], {});
type D219EmptyOptsSchema = typeof d219RowsWithEmptyOpts extends LocalFrame<infer S> ? S : never;
assert<Equal<D219EmptyOptsSchema["sym"], ColType<TStr, false>>>();

const d219Typed = toLocal(
  [{ id: 1, sym: "AAPL", px: 190.5, now: "2026-01-01T00:00:00Z" }],
  { id: t.Int32, sym: t.String, px: t.Float64, now: t.DateTime64(3, "UTC") },
  { now: "2026-01-10T00:00:00Z" },
);
type D219TypedSchema = typeof d219Typed extends LocalFrame<infer S> ? S : never;
assert<Equal<D219TypedSchema["id"], ColType<TInt<32, true>, false>>>();
assert<Equal<D219TypedSchema["px"], ColType<TFloat, false>>>();
assert<Equal<D219TypedSchema["now"], ColType<TTime, false>>>();

const d219ColNamedNow = toLocal(
  [{ now: "2026-01-01T00:00:00Z" }],
  { now: t.DateTime64(3, "UTC") },
);
type D219ColNamedNowSchema = typeof d219ColNamedNow extends LocalFrame<infer S> ? S : never;
assert<Equal<D219ColNamedNowSchema["now"], ColType<TTime, false>>>();

const d219EmptyTyped = toLocal([], { id: t.Int64, note: t.Nullable(t.String) });
type D219EmptyTypedSchema = typeof d219EmptyTyped extends LocalFrame<infer S> ? S : never;
assert<Equal<D219EmptyTypedSchema["id"], ColType<TInt<64, true>, false>>>();
assert<Equal<D219EmptyTypedSchema["note"], ColType<TStr, true>>>();

const d219DynRows: readonly Record<string, unknown>[] = [{ a: 1 }];
const d219Dyn = toLocal(d219DynRows);
const d219DynTyped = toLocal(d219DynRows, { a: t.Int32 });
type D219DynTypedSchema = typeof d219DynTyped extends LocalFrame<infer S> ? S : never;
assert<Equal<D219DynTypedSchema["a"], ColType<TInt<32, true>, false>>>();

// 2. Options-first scalar({ strict: true }) on Frame, AnyFrame, and LocalFrame
const d219OneCol = trades.agg(() => ({ n: count() }));
const d219OneColNull = trades.agg((r) => ({ avg: r.price.mean() }));
const d219StrictN: Promise<bigint> = d219OneCol.scalar({ strict: true });
assert<Equal<typeof d219StrictN, Promise<bigint>>>();
const d219LooseN: Promise<bigint | null> = d219OneCol.scalar({ strict: false });
assert<Equal<typeof d219LooseN, Promise<bigint | null>>>();
const d219TimeoutN: Promise<bigint | null> = d219OneCol.scalar({ timeout: "5s" });
const d219StrictTimeoutN: Promise<bigint> = d219OneCol.scalar({ strict: true, timeout: "5s" });
const d219StrictNullCol: Promise<DecimalValue | null> = d219OneColNull.scalar({ strict: true });
assert<Equal<typeof d219StrictNullCol, Promise<DecimalValue | null>>>();
const d219ColStrict: Promise<bigint> = d219OneCol.scalar("n", { strict: true });
assert<Equal<typeof d219ColStrict, Promise<bigint>>>();
const d219UndefStrict: Promise<bigint> = d219OneCol.scalar(undefined, { strict: true });
assert<Equal<typeof d219UndefStrict, Promise<bigint>>>();
const d219AnyFrame: AnyFrame = d219OneCol;
const d219AnyStrict: Promise<unknown> = d219AnyFrame.scalar({ strict: true });

const d219LocalOne = d219Typed.select("id");
const d219LocalNull = d219EmptyTyped.select("note");
const d219LfStrict: number = d219LocalOne.scalar({ strict: true });
assert<Equal<typeof d219LfStrict, number>>();
const d219LfStrictNow: number = d219LocalOne.scalar({ strict: true, now: "2026-01-10T00:00:00Z" });
const d219LfLoose: number | null = d219LocalOne.scalar({ strict: false });
assert<Equal<typeof d219LfLoose, number | null>>();
const d219LfNullStrict: string | null = d219LocalNull.scalar({ strict: true });
assert<Equal<typeof d219LfNullStrict, string | null>>();
// @ts-expect-error scalar() rejects two options objects
d219OneCol.scalar({ strict: true }, { strict: true });
// @ts-expect-error LocalFrame.scalar() rejects two options objects
d219LocalOne.scalar({ strict: true }, { now: "2026-01-10T00:00:00Z" });
// @ts-expect-error unknown column name rejected in scalar(col, { strict: true })
d219OneCol.scalar("missing", { strict: true });

// 3. shift/lag/lead with WindowSpec + { default }, { window, default }, untyped param(), and lossless numeric widening
const d219NumTbl = tableRef("d219.nums", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  seq: t.UInt64,
  i32: t.Int32,
  opt_i32: t.Nullable(t.Int32),
  i64: t.Int64,
  u64: t.UInt64,
  f64: t.Float64,
  opt_f64: t.Nullable(t.Float64),
  dec: t.Decimal(18, 4),
});
const d219WPart = window({ by: "sym", orderBy: ["ts", "seq"] });
const d219WRoll = window({ by: "sym", orderBy: ["ts", "seq"], rows: 3 });

const d219Shifted = d219NumTbl.assign((r) => ({
  s3Arg: r.i32.shift(1, d219WPart, { default: 0 }),
  lag3Arg: r.i32.lag(1, d219WPart, { default: 0 }),
  lead3Arg: r.i32.lead(1, d219WPart, { default: 0 }),
  lagWinOpt: r.i32.lag(1, { window: d219WPart, default: 0 }),
  leadWinOpt: r.i32.lead(1, { window: d219WPart, default: 0 }),
  shiftParam: r.i32.shift(1, d219WPart, { default: param("d_i32") }),
  lagNullParam: r.opt_i32.lag(1, d219WPart, { default: param("d_opt") }),
  widenI32I64: r.i32.lag(1, d219WPart, { default: r.i64 }),
  widenI32F64: r.i32.shift(1, d219WPart, { default: r.f64 }),
  widenF64I32: r.f64.lead(1, d219WPart, { default: r.i32 }),
  widenI64U64: r.i64.lag(1, d219WPart, { default: r.u64 }),
  widenDecI32: r.dec.lag(1, d219WPart, { default: r.i32 }),
  widenOptI32I64: r.opt_i32.lag(1, d219WPart, { default: r.i64 }),
  widenI32OptF64: r.i32.lag(1, d219WPart, { default: r.opt_f64 }),
  formula3Arg: expr`lag(i32, 1, ${d219WPart}, ${{ default: param("f_p") }})`,
  formulaWinOpt: expr`lead(f64, 1, ${{ window: d219WPart, default: 0 }})`,
}));
type S219Shift = typeof d219Shifted extends Frame<infer S> ? S : never;
assert<Equal<S219Shift["s3Arg"], ColType<TInt<32, true>, false>>>();
assert<Equal<S219Shift["lag3Arg"], ColType<TInt<32, true>, false>>>();
assert<Equal<S219Shift["lead3Arg"], ColType<TInt<32, true>, false>>>();
assert<Equal<S219Shift["lagWinOpt"], ColType<TInt<32, true>, false>>>();
assert<Equal<S219Shift["shiftParam"], ColType<TInt<32, true>, false>>>();
assert<Equal<S219Shift["lagNullParam"], ColType<TInt<32, true>, true>>>();
assert<Equal<S219Shift["widenI32I64"], ColType<TInt<64, true>, false>>>();
assert<Equal<S219Shift["widenI32F64"], ColType<TFloat, false>>>();
assert<Equal<S219Shift["widenF64I32"], ColType<TFloat, false>>>();
assert<Equal<S219Shift["widenI64U64"], ColType<TInt<128, true>, false>>>();
assert<Equal<S219Shift["widenDecI32"], ColType<TDecimal, false>>>();
assert<Equal<S219Shift["widenOptI32I64"], ColType<TInt<64, true>, true>>>();
assert<Equal<S219Shift["widenI32OptF64"], ColType<TFloat, true>>>();

// Negative static checks for decision 0219 shift/lag/lead
// @ts-expect-error rolling WindowSpec rejected in 3-arg shift()
d219NumTbl.c.i32.shift(1, d219WRoll, { default: 0 });
// @ts-expect-error rolling WindowSpec rejected in { window, default }
d219NumTbl.c.i32.lag(1, { window: d219WRoll, default: 0 });
// @ts-expect-error combining { window } with { by } rejected statically
d219NumTbl.c.i32.lag(1, { window: d219WPart, by: "sym", default: 0 });
// @ts-expect-error 3rd argument accepts only { default }, not { by }
d219NumTbl.c.i32.lag(1, d219WPart, { by: "sym" });
// @ts-expect-error lossy Int64 + Float64 widening rejected in shift default
d219NumTbl.c.i64.lag(1, d219WPart, { default: d219NumTbl.c.f64 });
// @ts-expect-error lossy Decimal + Float64 widening rejected in shift default
d219NumTbl.c.dec.lag(1, d219WPart, { default: d219NumTbl.c.f64 });
// @ts-expect-error string default rejected on numeric column in 3-arg lag
d219NumTbl.c.i32.lag(1, d219WPart, { default: "bad" });

export {
  d219Inferred, d219RowsWithOpts, d219RowsWithEmptyOpts, d219Typed, d219ColNamedNow,
  d219EmptyTyped, d219Dyn, d219DynTyped, d219StrictN, d219LooseN, d219TimeoutN,
  d219StrictTimeoutN, d219StrictNullCol, d219ColStrict, d219UndefStrict, d219AnyStrict,
  d219LfStrict, d219LfStrictNow, d219LfLoose, d219LfNullStrict, d219Shifted,
};

// ---------------------------------------------------------------------------
// Decision 0221 (#630): Expanded synthesizeMv() partitionBy & composite lit()
// ---------------------------------------------------------------------------
const d221MvTzOpts: MvSynthesisOptions = { partitionBy: "toYYYYMM(ts, 'UTC')", orderBy: ["symbol", "ts"] };
const d221MvTupleArrOpts: MvSynthesisOptions = { partitionBy: ["toYYYYMM(ts, 'UTC')", "symbol"] };
const d221MvTupleStrOpts: MvSynthesisOptions = { partitionBy: "tuple(toDate(ts, 'America/New_York'), symbol)" };
const d221MvRes: MvSynthesisResult = synthesizeMv(bars, d221MvTupleArrOpts);

const d221PosTup = lit([1, "a"], t.Tuple(t.Int64, t.String));
const d221NullTup = lit([1, null], t.Tuple(t.Int64, t.Nullable(t.String)));
const d221NamedTupObj = lit({ id: 1, name: "a" }, t.Tuple({ id: t.Int64, name: t.String }));
const d221NamedTupArr = lit([1, "a"], t.Tuple({ id: t.Int64, name: t.String }));
const d221MapObj = lit({ a: 1, b: 2 }, t.Map(t.String, t.Int64));
const d221MapEmpty = lit({}, t.Map(t.String, t.Int64));
const d221MapJs = lit(new Map<number, string>([[1, "x"], [2, "y"]]), t.Map(t.Int64, t.String));
const d221NestedArr = lit([[1, 2], [3]], t.Array(t.Array(t.Int64)));
const d221ArrTup = lit([[1, "a"], [2, "b"]], t.Array(t.Tuple(t.Int64, t.String)));
const d221ArrMap = lit([{ a: 1 }, {}], t.Array(t.Map(t.String, t.Int64)));

assert<Equal<typeof d221PosTup extends Expr<infer T, infer N> ? [T, N] : never, [TTuple<readonly [ColType<TInt<64, true>, false>, ColType<TStr, false>]>, false]>>();
assert<Equal<typeof d221MapObj extends Expr<infer T, infer N> ? [T, N] : never, [TMap<TStr, TInt<64, true>>, false]>>();
assert<Equal<typeof d221NestedArr extends Expr<infer T, infer N> ? [T, N] : never, [TArray<TArray<TInt<64, true>, false>, false>, false]>>();

const d221TupAt = d221PosTup.tupleAt(2);
const d221TupField = d221NamedTupObj.tupleField("name");
const d221MapLookup = d221MapObj.at("a");
const d221MapContains = d221MapObj.map.contains("a");
const d221Flat = d221NestedArr.arr.flatten();
const d221Inner = d221NestedArr.arr.at(1);
assert<Equal<typeof d221TupAt, Expr<TStr, false>>>();
assert<Equal<typeof d221TupField, Expr<TStr, false>>>();
assert<Equal<typeof d221MapLookup, Expr<TInt<64, true>, true>>>();
assert<Equal<typeof d221MapContains, Expr<TBool, false>>>();
assert<Equal<typeof d221Flat, Expr<TArray<TInt<64, true>, false>, false>>>();
assert<Equal<typeof d221Inner, Expr<TArray<TInt<64, true>, false>, false>>>();

// @ts-expect-error plain object is rejected for non-string Map key type Int64
lit({ a: "x" }, t.Map(t.Int64, t.String));
// @ts-expect-error wrong element type in positional Tuple literal
lit(["bad", "a"], t.Tuple(t.Int64, t.String));
// @ts-expect-error wrong arity in positional Tuple literal
lit([1], t.Tuple(t.Int64, t.String));
// @ts-expect-error missing field in named Tuple literal
lit({ id: 1 }, t.Tuple({ id: t.Int64, name: t.String }));

export {
  d221MvTzOpts, d221MvTupleArrOpts, d221MvTupleStrOpts, d221MvRes,
  d221PosTup, d221NullTup, d221NamedTupObj, d221NamedTupArr,
  d221MapObj, d221MapEmpty, d221MapJs, d221NestedArr, d221ArrTup, d221ArrMap,
};

// ---------------------------------------------------------------------------
// Decision 0226 (#674): SemanticTable.select() options & enriched ModelDescription
// ---------------------------------------------------------------------------
const d226SelArrOpts = dx578Model.db.market.orders.select(["symbol", "day", "ref.sector"], {
  where: { "ref.sector": "Tech" },
  recordedAt: "2026-01-01T00:00:00Z",
  orderBy: [{ by: "symbol", dir: "asc" }],
  limit: 10,
});
assert<Equal<typeof d226SelArrOpts.c.symbol, Expr<TStr<"AAPL" | "MSFT">, false>>>();
assert<Equal<typeof d226SelArrOpts.c.day, Expr<TTime, false>>>();
assert<Equal<typeof d226SelArrOpts.c["ref.sector"], Expr<TStr, true>>>();

const d226SelVarOpts = dx578Model.db.market.orders.select("symbol", "ref.sector", {
  where: (r) => r.px.gt(10).and(r["ref.sector"].fillNull("").ne("")),
  orderBy: { by: "symbol", dir: "desc" },
  limit: 5,
});
assert<Equal<typeof d226SelVarOpts.c.symbol, Expr<TStr<"AAPL" | "MSFT">, false>>>();
assert<Equal<typeof d226SelVarOpts.c["ref.sector"], Expr<TStr, true>>>();

const d226SelRecOpts = dx578Model.db.market.orders.select(
  { sym: "symbol", sector: "ref.sector" },
  {
    where: [{ col: "ref.sector", op: "eq", value: "Tech" }, where`px > ${10}`],
    orderBy: "sym",
    limit: 3,
  },
);
assert<Equal<typeof d226SelRecOpts.c.sym, Expr<TStr<"AAPL" | "MSFT">, false>>>();
assert<Equal<typeof d226SelRecOpts.c.sector, Expr<TStr, true>>>();

const d226SelCbOpts = dx578Model.db.market.orders.select(
  (r) => ({ sym: r.symbol, sec: r["ref.sector"].fillNull("none") }),
  {
    where: (r) => [r.px.gt(0), r.side.eq("BUY")],
    recordedAt: { ref: "2026-01-01T00:00:00Z" },
    orderBy: (r) => ({ by: r["sym"]!, dir: "desc" }),
    limit: 20,
  },
);
assert<Equal<typeof d226SelCbOpts.c.sec, Expr<TStr, false>>>();

const d226Desc: ModelDescription = dx578Model.describe();
const d226Table = d226Desc.tables[0]!;
const d226TableRoles: Roles | undefined = d226Table.roles;
const d226ColMeta: ModelColumnDescription | undefined = d226Table.columnMeta?.[0];
const d226ColDtype: ChDtype | undefined = d226ColMeta?.dtype;
const d226ColMeasureRole: Measure | undefined = d226ColMeta?.measureRole;
const d226Meas = d226Table.measures[0]!;
const d226MeasType: string | undefined = d226Meas.typeText;
const d226MeasDtype: ChDtype | undefined = d226Meas.dtype;
const d226MeasNull: boolean | undefined = d226Meas.nullable;
const d226Dim = d226Table.dimensions[0]!;
const d226DimType: string | undefined = d226Dim.typeText;
const d226DimDtype: ChDtype | undefined = d226Dim.dtype;
const d226DimNull: boolean | undefined = d226Dim.nullable;
const d226SelOpts: SemanticSelectOptions = { where: { symbol: "AAPL" }, orderBy: "symbol", limit: 5 };

// @ts-expect-error SemanticTable.select() array form rejects unknown option keys
dx578Model.db.market.orders.select(["symbol"], { bogus: 1 });
// @ts-expect-error SemanticTable.select() variadic form rejects unknown option keys
dx578Model.db.market.orders.select("symbol", "ref.sector", { bogus: 1 });
// @ts-expect-error SemanticTable.select() array form rejects unknown column/relation path
dx578Model.db.market.orders.select(["symbol", "ref.bogus"], { limit: 5 });
// @ts-expect-error SemanticTable.select() rejects non-numeric limit option
dx578Model.db.market.orders.select({ sym: "symbol" }, { limit: "five" });

export {
  d226SelArrOpts, d226SelVarOpts, d226SelRecOpts, d226SelCbOpts,
  d226Desc, d226TableRoles, d226ColMeta, d226ColDtype, d226ColMeasureRole,
  d226MeasType, d226MeasDtype, d226MeasNull, d226DimType, d226DimDtype, d226DimNull,
  d226SelOpts,
};

// ---------------------------------------------------------------------------
// Decision 0225 (#673): Connection.database, unqualified Connection.table(),
// and zero-copy Table.slice() / Table.head()
// ---------------------------------------------------------------------------
const d225Db = conn577.database;
assert<Equal<typeof d225Db, string | undefined>>();
declare const d225AnyConn: AnyConnection;
const d225AnyDb = d225AnyConn.database;
assert<Equal<typeof d225AnyDb, string | undefined>>();

const d225ConnUnqual = conn577.table("orders");
const d225ConnQual = conn577.table("market.trades");
const d225ConnTwoArg = conn577.table("market", "quotes");
const d225DynStr: string = "orders";
const d225ConnDyn = conn577.table(d225DynStr);
assert<Equal<typeof d225ConnUnqual, TableHandle>>();
assert<Equal<typeof d225ConnQual, CatalogTable<TradesSchema577>>>();
assert<Equal<typeof d225ConnTwoArg, CatalogTable<QuotesSchema577>>>();
assert<Equal<typeof d225ConnDyn, TableHandle>>();

// @ts-expect-error offline Catalog.table() still requires a database-qualified name
cat577.table("orders");
// @ts-expect-error Connection.database is readonly
conn577.database = "other";

const d225Slice0 = localTblA.slice();
const d225Slice1 = localTblA.slice(1);
const d225Slice2 = localTblA.slice(1, -1);
const d225Head0 = localTblA.head();
const d225Head5 = localTblA.head(5);
assert<Equal<typeof d225Slice0, typeof localTblA>>();
assert<Equal<typeof d225Slice1, typeof localTblA>>();
assert<Equal<typeof d225Slice2, typeof localTblA>>();
assert<Equal<typeof d225Head0, typeof localTblA>>();
assert<Equal<typeof d225Head5, typeof localTblA>>();

const d225Upcast: AnyTable = d225Slice2;
const d225AnySlice = anyTbl621.slice(0, 2);
const d225AnyHead = anyTbl621.head(3);
assert<Equal<typeof d225AnySlice, AnyTable>>();
assert<Equal<typeof d225AnyHead, AnyTable>>();

// @ts-expect-error Table.slice() rejects non-numeric start
localTblA.slice("0");
// @ts-expect-error Table.head() rejects non-numeric count
localTblA.head("5");
// @ts-expect-error AnyTable.slice() rejects non-numeric end
anyTbl621.slice(0, "2");
// @ts-expect-error AnyTable.head() rejects non-numeric count
anyTbl621.head("5");

export {
  d225Db, d225AnyDb, d225ConnUnqual, d225ConnQual, d225ConnTwoArg, d225ConnDyn,
  d225Slice0, d225Slice1, d225Slice2, d225Head0, d225Head5, d225Upcast, d225AnySlice, d225AnyHead,
};

// ---------------------------------------------------------------------------
// Decision 0222 (#659): H-18 map.values(), H-19 Nullable(Tuple) tupleAt/tupleField,
// M-10 jsonPath(Tuple), and M-14 contracts alignment
// ---------------------------------------------------------------------------

// H-18: TMap preserves value nullability across Js, Lit, TypeSpecs.Map, and map.values()
const d222MapTbl = tableRef("db", "m222", {
  mNull: t.Map(t.String, t.Nullable(t.Int32)),
  mPlain: t.Map(t.String, t.Int32),
});
assert<Equal<typeof d222MapTbl.c.mNull, Expr<TMap<TStr, TInt<32, true>, true>, false>>>();
assert<Equal<typeof d222MapTbl.c.mPlain, Expr<TMap<TStr, TInt<32, true>, false>, false>>>();
assert<Equal<typeof d222MapTbl.c.mPlain, Expr<TMap<TStr, TInt<32, true>>, false>>>();
assert<Equal<Js<TMap<TStr, TInt<32, true>, true>>, ReadonlyMap<string, number | null>>>();
assert<Equal<Js<TMap<TStr, TInt<32, true>>>, ReadonlyMap<string, number>>>();
const d222ValsNull = d222MapTbl.c.mNull.map.values();
const d222ValsPlain = d222MapTbl.c.mPlain.map.values();
assert<Equal<typeof d222ValsNull, Expr<TArray<TInt<32, true>, true>, false>>>();
assert<Equal<typeof d222ValsPlain, Expr<TArray<TInt<32, true>, false>, false>>>();
const d222LitNullMap = lit({ a: 1, b: null }, t.Map(t.String, t.Nullable(t.Int32)));
assert<Equal<typeof d222LitNullMap, LitExpr<TMap<TStr, TInt<32, true>, true>, false>>>();
// @ts-expect-error non-nullable Map literal rejects null values (H-18)
lit({ a: null }, t.Map(t.String, t.Int32));

// H-19: tupleAt() / tupleField() on Nullable(Tuple(...)) keep Array/Map non-nullable, scalar nullable
const d222TupTbl = tableRef("db", "tp222", {
  grp: t.String,
  tup: t.Tuple(t.Array(t.Int32), t.Map(t.String, t.Int32), t.Int32),
  ntup: t.Tuple({ tags: t.Array(t.String), meta: t.Map(t.String, t.Nullable(t.Int32)), score: t.Int32 }),
});
const d222NullTupF = d222TupTbl.groupBy("grp").agg((r) => ({ p: r.tup.any(), n: r.ntup.any() }));
const d222P1 = d222NullTupF.c.p.tupleAt(1);
const d222P2 = d222NullTupF.c.p.tupleAt(2);
const d222P3 = d222NullTupF.c.p.tupleAt(3);
const d222N1 = d222NullTupF.c.n.tupleField("tags");
const d222N2 = d222NullTupF.c.n.tupleField("meta");
const d222N3 = d222NullTupF.c.n.tupleField("score");
assert<Equal<typeof d222P1, Expr<TArray<TInt<32, true>, false>, false>>>();
assert<Equal<typeof d222P2, Expr<TMap<TStr, TInt<32, true>, false>, false>>>();
assert<Equal<typeof d222P3, Expr<TInt<32, true>, true>>>();
assert<Equal<typeof d222N1, Expr<TArray<TStr, false>, false>>>();
assert<Equal<typeof d222N2, Expr<TMap<TStr, TInt<32, true>, true>, false>>>();
assert<Equal<typeof d222N3, Expr<TInt<32, true>, true>>>();

// M-10: jsonPath(path, t.Tuple(...)) on JSON and Nullable(JSON)
const d222JsonTbl = tableRef("db", "js222", { j: t.JSON, nj: t.Nullable(t.JSON) });
const d222JTup = d222JsonTbl.c.j.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String }));
const d222NJTup = d222JsonTbl.c.nj.jsonPath("p", t.Tuple(t.Int32, t.String));
assert<Equal<typeof d222JTup, Expr<TTuple<readonly ColType[], { readonly a: ColType<TInt<32, true>, false>; readonly b: ColType<TStr, false> }>, false>>>();
assert<Equal<typeof d222NJTup, Expr<TTuple<readonly [ColType<TInt<32, true>, false>, ColType<TStr, false>]>, false>>>();

// M-14(a): coalesce / greatest / least / clamp preserve numeric widening
const d222NumTbl = tableRef("db", "n222", {
  i32: t.Int32,
  ni32: t.Nullable(t.Int32),
  u32: t.UInt32,
  i64: t.Int64,
  f64: t.Float64,
  s: t.String,
  ts: t.DateTime64(3, "UTC"),
  arr: t.Array(t.Int32),
  op: t.opaque("Point"),
});
const d222CoalWiden = d222NumTbl.c.ni32.coalesce(d222NumTbl.c.i64);
const d222CoalFree = coalesce(d222NumTbl.c.ni32, d222NumTbl.c.f64);
const d222GreatWiden = d222NumTbl.c.i32.greatest(d222NumTbl.c.i64);
const d222GreatSign = greatest(d222NumTbl.c.u32, d222NumTbl.c.i32);
const d222LeastFloat = least(d222NumTbl.c.i32, d222NumTbl.c.f64);
const d222ClampWiden = d222NumTbl.c.i32.clamp(0, d222NumTbl.c.i64);
assert<Equal<typeof d222CoalWiden, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof d222CoalFree, Expr<TFloat, false>>>();
assert<Equal<typeof d222GreatWiden, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof d222GreatSign, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof d222LeastFloat, Expr<TFloat, false>>>();
assert<Equal<typeof d222ClampWiden, Expr<TInt<64, true>, false>>>();

// M-14(b): FormulaExpr exposes .where() and .distinct()
const d222FormWhere = expr`sum(i32)`.where(d222NumTbl.c.i32.gt(0));
const d222FormDist = expr`count(i32)`.distinct().where(d222NumTbl.c.i32.gt(0));
const d222FormOver = expr`sum(i32)`.where(d222NumTbl.c.i32.gt(0)).over();
assert<Equal<typeof d222FormWhere, Agg<TAny, boolean>>>();
assert<Equal<typeof d222FormDist, Agg<TAny, boolean>>>();
assert<Equal<typeof d222FormOver, Expr<TAny, boolean>>>();

// M-14(c): Frame.withTotals() and LocalFrame.withTotals() keep non-nullable aggregates non-nullable
const d222TotAgg = tbl569.groupBy("code").agg((r) => ({ s: r.val.sum() })).withTotals();
type S222TotAgg = typeof d222TotAgg extends Frame<infer S> ? S : never;
assert<Equal<S222TotAgg["code"], ColType<TStr, true>>>();
assert<Equal<S222TotAgg["s"], ColType<TFloat, false>>>();
const d222TotSorted = tbl569.groupBy("code").agg((r) => ({ s: r.val.sum() })).sortBy("code").withTotals();
type S222TotSorted = typeof d222TotSorted extends Frame<infer S> ? S : never;
assert<Equal<S222TotSorted["code"], ColType<TStr, true>>>();
assert<Equal<S222TotSorted["s"], ColType<TFloat, false>>>();
const d222TotCnt = tbl569.countBy("code").withTotals();
type S222TotCnt = typeof d222TotCnt extends Frame<infer S> ? S : never;
assert<Equal<S222TotCnt["code"], ColType<TStr, true>>>();
assert<Equal<S222TotCnt["count"], ColType<TInt<64, false>, false>>>();
const d222TotVc = tbl569.valueCounts("code").withTotals();
type S222TotVc = typeof d222TotVc extends Frame<infer S> ? S : never;
assert<Equal<S222TotVc["value"], ColType<TStr, true>>>();
assert<Equal<S222TotVc["count"], ColType<TInt<64, false>, false>>>();
const d222TotPiv = tbl569.pivot({ by: "code", on: "status", total: true }).sortBy("code").withTotals();
type S222TotPiv = typeof d222TotPiv extends Frame<infer S> ? S : never;
assert<Equal<S222TotPiv["code"], ColType<TStr, true>>>();
assert<Equal<S222TotPiv["open"], ColType<TInt<64, false>, false>>>();
assert<Equal<S222TotPiv["total"], ColType<TInt<64, false>, false>>>();
const d222LocTot = lf569.groupBy("code").agg((r) => ({ s: r.val.sum() })).sortBy("code").withTotals();
type LS222LocTot = typeof d222LocTot extends LocalFrame<infer S> ? S : never;
assert<Equal<LS222LocTot["code"], ColType<TStr, true>>>();
assert<Equal<LS222LocTot["s"], ColType<TFloat, false>>>();

// M-14(d): lit(null, nonScalar) rejected statically; scalar NULL still allowed
const d222NullScalar = lit(null, t.Int32);
assert<Equal<typeof d222NullScalar, LitExpr<TInt<32, true>, true>>>();
// @ts-expect-error lit(null, Array) rejected statically (M-14d)
lit(null, t.Array(t.Int32));
// @ts-expect-error lit(null, Map) rejected statically (M-14d)
lit(null, t.Map(t.String, t.Int32));
// @ts-expect-error lit(null, Tuple) rejected statically (M-14d)
lit(null, t.Tuple(t.Int32, t.String));
// @ts-expect-error lit(null, JSON) rejected statically (M-14d)
lit(null, t.JSON);
// @ts-expect-error lit(null, opaque) rejected statically (M-14d)
lit(null, t.opaque("Point"));

// M-14(e): nullIf / mapValues restricted to scalar types via CoreOps scalar `this` constraint
const d222ScalarNullIf = d222NumTbl.c.i32.nullIf(0);
const d222ScalarMapVals = d222NumTbl.c.s.mapValues({ a: "A" }, "other");
assert<Equal<typeof d222ScalarNullIf, Expr<TInt<32, true>, true>>>();
assert<Equal<typeof d222ScalarMapVals, Expr<TStr, false>>>();
// @ts-expect-error Array receiver rejected by nullIf (M-14e)
d222NumTbl.c.arr.nullIf([1]);
// @ts-expect-error Array receiver rejected by mapValues (M-14e)
d222NumTbl.c.arr.mapValues({ a: "b" });
// @ts-expect-error Map receiver rejected by nullIf (M-14e)
d222MapTbl.c.mPlain.nullIf({});
// @ts-expect-error Tuple receiver rejected by nullIf (M-14e)
d222TupTbl.c.tup.nullIf([[1], {}, 1]);
// @ts-expect-error JSON receiver rejected by nullIf (M-14e)
d222JsonTbl.c.j.nullIf("{}");
// @ts-expect-error Opaque receiver rejected by nullIf (M-14e)
d222NumTbl.c.op.nullIf("0");
// @ts-expect-error Opaque receiver rejected by mapValues (M-14e)
d222NumTbl.c.op.mapValues({ a: "b" });

// M-14(f): param.optional() rejected in non-predicate value positions, allowed in predicates
// @ts-expect-error param.optional rejected in fillNull (M-14f)
d222NumTbl.c.ni32.fillNull(param.optional("d"));
// @ts-expect-error param.optional rejected in coalesce (M-14f)
d222NumTbl.c.ni32.coalesce(param.optional("d"));
// @ts-expect-error param.optional rejected in nullIf (M-14f)
d222NumTbl.c.i32.nullIf(param.optional("d"));
// @ts-expect-error param.optional rejected in clamp (M-14f)
d222NumTbl.c.i32.clamp(param.optional("lo"), 10);
// @ts-expect-error param.optional rejected in greatest (M-14f)
greatest(d222NumTbl.c.i32, param.optional("x"));
// @ts-expect-error param.optional rejected in least (M-14f)
least(d222NumTbl.c.i32, param.optional("x"));
// @ts-expect-error param.optional rejected in concat (M-14f)
concat(d222NumTbl.c.s, param.optional("x"));
// @ts-expect-error param.optional rejected in str.replace (M-14f)
d222NumTbl.c.s.str.replace(param.optional("a"), "b");
// @ts-expect-error param.optional rejected in map.at (M-14f)
d222MapTbl.c.mPlain.at(param.optional("k"));
// @ts-expect-error param.optional rejected in arr.at (M-14f)
d222NumTbl.c.arr.arr.at(param.optional("i"));
// @ts-expect-error param.optional rejected in shift default (M-14f)
d222NumTbl.c.i32.shift(1, { orderBy: "ts", default: param.optional("d") });
// @ts-expect-error param.optional rejected in asofJoin recordedAt cutoff (M-14f)
d222NumTbl.asofJoin(d222NumTbl, { time: "ts", recordedAt: { right: "ts", cutoff: param.optional("c") } });
// Positive: required param() works in those positions, and param.optional() works in predicates
const d222ReqFill = d222NumTbl.c.ni32.fillNull(param("d"));
const d222OptPreds = d222NumTbl.filter((r) => [
  r.i32.eq(param.optional("x")),
  r.i32.isIn(param.optional("xs")),
  r.ts.inRange(param.optional("from"), param.optional("to")),
  r.s.str.contains(param.optional("q")),
  r.arr.arr.contains(param.optional("el")),
]);
const d222OptMapContains = d222MapTbl.filter((r) => r.mPlain.map.contains(param.optional("k")));

// M-14(g): BindValue accepts nested 2D/3D arrays and nullable array elements (#652)
const d222Bind2d: BindValue = [[1, 2], [3]];
const d222Bind3d: BindValue = [[["a", null]], []];
const d222BindNullArr: BindValue = [1, null, 3];
const d222BoundFrame = d222NumTbl.bind({ m2d: d222Bind2d, m3d: d222Bind3d, narr: d222BindNullArr });

export {
  d222MapTbl, d222ValsNull, d222ValsPlain, d222LitNullMap,
  d222TupTbl, d222NullTupF, d222P1, d222P2, d222P3, d222N1, d222N2, d222N3,
  d222JsonTbl, d222JTup, d222NJTup,
  d222NumTbl, d222CoalWiden, d222CoalFree, d222GreatWiden, d222GreatSign, d222LeastFloat, d222ClampWiden,
  d222FormWhere, d222FormDist, d222FormOver,
  d222TotAgg, d222TotSorted, d222TotCnt, d222TotVc, d222TotPiv, d222LocTot,
  d222NullScalar, d222ScalarNullIf, d222ScalarMapVals,
  d222ReqFill, d222OptPreds, d222OptMapContains,
  d222Bind2d, d222Bind3d, d222BindNullArr, d222BoundFrame,
};

// ---------------------------------------------------------------------------
// Decision 0224 (#672): Wave 6-A DSL, expression & frame ergonomics
// ---------------------------------------------------------------------------
const d224Tbl = tableRef("m", "d224", {
  i32: t.Int32,
  ni: t.Nullable(t.Int32),
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  ntup: t.Tuple({ a: t.Int32, b: t.String }),
  ptup: t.Tuple(t.Int32, t.String),
});
const d224WPart = window({ by: "sym", orderBy: "ts", support: "perLeaf" });
const d224WRoll = window({ by: "sym", orderBy: "ts", rows: 3 });

// 1. diff() and pctChange() accept { window: WindowSpec<"partition"> }
const d224DiffWin = d224Tbl.c.i32.diff(1, { window: d224WPart });
const d224PctWin = d224Tbl.c.i32.pctChange(1, { window: d224WPart });
assert<Equal<typeof d224DiffWin, Expr<TInt<64, true>, true>>>();
assert<Equal<typeof d224PctWin, Expr<TFloat, true>>>();
// @ts-expect-error rolling WindowSpec rejected in diff({ window })
d224Tbl.c.i32.diff(1, { window: d224WRoll });
// @ts-expect-error rolling WindowSpec rejected in pctChange({ window })
d224Tbl.c.i32.pctChange(1, { window: d224WRoll });
// @ts-expect-error combining { window } with { by } rejected in diff()
d224Tbl.c.i32.diff(1, { window: d224WPart, by: "sym" });
// @ts-expect-error diff() does not accept { default }
d224Tbl.c.i32.diff(1, { window: d224WPart, default: 0 });

// 2. isIn([lit(...)]) / notIn([lit(...)]) / filter({ col: [lit(...)] })
const d224InLit = d224Tbl.c.i32.isIn([lit(1, t.Int32), lit(2n, t.Int64), 3]);
const d224NotInLit = d224Tbl.c.i32.notIn([lit(1, t.Int32)]);
const d224NiInLit = d224Tbl.c.ni.isIn([lit(1, t.Int32)]);
const d224TsInRel = d224Tbl.c.ts.isIn([ago("1h"), now()]);
const d224FilterLit = d224Tbl.filter({ i32: [lit(1, t.Int32), 2], sym: lit("AAPL", t.String) });
assert<Equal<typeof d224InLit, Expr<TBool, false>>>();
assert<Equal<typeof d224NotInLit, Expr<TBool, false>>>();
assert<Equal<typeof d224NiInLit, Expr<TBool, true>>>();
assert<Equal<typeof d224TsInRel, Expr<TBool, false>>>();
assert<Equal<typeof d224FilterLit, typeof d224Tbl>>();
// @ts-expect-error nullable lit(null, ...) rejected inside isIn([...])
d224Tbl.c.i32.isIn([lit(null, t.Int32)]);
// @ts-expect-error incompatible LitExpr dtype rejected inside isIn([...])
d224Tbl.c.i32.isIn([lit("bad", t.String)]);
// @ts-expect-error non-constant column Expr rejected inside isIn([...])
d224Tbl.c.i32.isIn([d224Tbl.c.i32]);
// @ts-expect-error non-constant column Expr rejected inside notIn([...])
d224Tbl.c.i32.notIn([d224Tbl.c.i32]);

// 4. insertInto({ params })
const d224InsOpts: InsertIntoOptions = { params: { minId: 1, sym: "AAPL", opt: undefined }, settings: { max_threads: 2 } };
const d224InsRes: CompiledQuery = d224Tbl.insertInto({ database: "m", table: "out" }, { params: { minId: 1 } });

// 7. Recursive Tuple widening in unionByName() and named/unnamed reconciliation in when()
const d224U1 = d224Tbl.select((r) => ({ p: r.ptup }));
const d224U2 = d224Tbl.select(() => ({ p: lit([2n, null], t.Tuple(t.Int64, t.Nullable(t.String))) }));
const d224U12 = d224U1.unionByName(d224U2);
const d224U12El1 = d224U12.c.p.tupleAt(1);
const d224U12El2 = d224U12.c.p.tupleAt(2);
assert<Equal<typeof d224U12El1, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof d224U12El2, Expr<TStr, true>>>();

const d224N1 = d224Tbl.select((r) => ({ p: r.ntup }));
const d224N2 = d224Tbl.select(() => ({ p: lit({ a: 2n, b: null }, t.Tuple({ a: t.Int64, b: t.Nullable(t.String) })) }));
const d224N12 = d224N1.unionByName(d224N2);
const d224N12A = d224N12.c.p.tupleField("a");
const d224N12B = d224N12.c.p.tupleField("b");
assert<Equal<typeof d224N12A, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof d224N12B, Expr<TStr, true>>>();

const d224MixedU = d224N1.unionByName(d224U2);
// @ts-expect-error named + unnamed Tuple union drops field names
d224MixedU.c.p.tupleField("a");

const d224WPos = when(d224Tbl.c.i32.eq(1), d224Tbl.c.ptup, lit([2n, null], t.Tuple(t.Int64, t.Nullable(t.String))));
const d224WPos1 = d224WPos.tupleAt(1);
const d224WPos2 = d224WPos.tupleAt(2);
assert<Equal<typeof d224WPos1, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof d224WPos2, Expr<TStr, true>>>();

const d224WSame = when(d224Tbl.c.i32.eq(1), d224Tbl.c.ntup, lit({ a: 2n, b: null }, t.Tuple({ a: t.Int64, b: t.Nullable(t.String) })));
const d224WSameA = d224WSame.tupleField("a");
const d224WSameB = d224WSame.tupleField("b");
assert<Equal<typeof d224WSameA, Expr<TInt<64, true>, false>>>();
assert<Equal<typeof d224WSameB, Expr<TStr, true>>>();

const d224WMixed = when(d224Tbl.c.i32.eq(1), d224Tbl.c.ntup, lit([2n, null], t.Tuple(t.Int64, t.Nullable(t.String))));
// @ts-expect-error named + unnamed Tuple branches in when() drop field names
d224WMixed.tupleField("a");

// ---------------------------------------------------------------------------
// Decision 0231 (#706): Static data auto-hydration (InferredInlineCol,
// InferredInlineSchema union keys, 1-level Array/Map, TJson, DelimitedHeaderSchema)
// ---------------------------------------------------------------------------
assert<Equal<InferredInlineCol<any>, ColType<TAny, boolean>>>();
assert<Equal<InferredInlineCol<unknown>, ColType<TAny, boolean>>>();
assert<Equal<InferredInlineCol<never>, ColType<TStr, true>>>();
assert<Equal<InferredInlineCol<null>, ColType<TStr, true>>>();
assert<Equal<InferredInlineCol<undefined>, ColType<TStr, true>>>();
assert<Equal<InferredInlineCol<number>, ColType<TFloat, false>>>();
assert<Equal<InferredInlineCol<number | null>, ColType<TFloat, true>>>();
assert<Equal<InferredInlineCol<number | undefined>, ColType<TFloat, true>>>();
assert<Equal<InferredInlineCol<string[]>, ColType<TArray<TStr, false>, false>>>();
assert<Equal<InferredInlineCol<readonly []>, ColType<TArray<TStr, false>, false>>>();
assert<Equal<InferredInlineCol<(number | null)[]>, ColType<TArray<TFloat, true>, false>>>();
assert<Equal<InferredInlineCol<number[][]>, ColType<TArray<TAny, false>, false>>>();
assert<Equal<InferredInlineCol<unknown[]>, ColType<TArray<TAny, true>, false>>>();
assert<Equal<InferredInlineCol<Map<string, number>>, ColType<TMap<TStr, TFloat, false>, false>>>();
assert<Equal<InferredInlineCol<ReadonlyMap<bigint, DecimalValue | null>>, ColType<TMap<TInt<64, true>, TDecimal, true>, false>>>();
assert<Equal<InferredInlineCol<ReadonlyMap<string, number[]>>, ColType<TMap<TStr, TAny, false>, false>>>();
assert<Equal<InferredInlineCol<{ a: number; b: string }>, ColType<TJson, false>>>();
assert<Equal<InferredInlineCol<{ a: number } | undefined>, ColType<TJson, true>>>();
assert<Equal<InferredInlineCol<Date>, ColType<TTime, false>>>();
assert<Equal<InferredInlineCol<string | number>, ColType<TAny, boolean>>>();
assert<Equal<InferredInlineCol<Uint8Array>, ColType<TAny, boolean>>>();

type D231UnionSchema = InferredInlineSchema<{ id: number; tag: string } | { id: number; note: string }>;
assert<Equal<D231UnionSchema["id"], ColType<TFloat, false>>>();
assert<Equal<D231UnionSchema["tag"], ColType<TStr, true>>>();
assert<Equal<D231UnionSchema["note"], ColType<TStr, true>>>();
assert<Equal<InferredInlineSchema<Record<string, unknown>>, DynamicSchema>>();
assert<Equal<InferredInlineSchema<never>, DynamicSchema>>();

const d231Local = toLocal([{ price: 185.5, qty: 10, tags: ["a"] }]);
const d231LocalOut = d231Local.assign((r) => ({ notional: r.price.mul(r.qty), nTags: r.tags.arr.len() }));
type D231LocalSchema = typeof d231LocalOut extends LocalFrame<infer S> ? S : never;
assert<Equal<D231LocalSchema["price"], ColType<TFloat, false>>>();
assert<Equal<D231LocalSchema["qty"], ColType<TFloat, false>>>();
assert<Equal<D231LocalSchema["tags"], ColType<TArray<TStr, false>, false>>>();
assert<Equal<D231LocalSchema["notional"], ColType<TFloat, false>>>();
assert<Equal<D231LocalSchema["nTags"], ColType<TInt<64, false>, false>>>();

// DelimitedHeaderSchema literal parsing, CRLF/LF/BOM, 32-col bound, and fallbacks
type D231Csv = DelimitedHeaderSchema<"type,sales\ndetached,250">;
assert<Equal<keyof D231Csv, "type" | "sales">>();
assert<Equal<D231Csv["sales"], ColType<TAny, boolean>>>();
type D231Tsv = DelimitedHeaderSchema<"\uFEFFsym\tpx\r\nAAPL\t190.5", "\t">;
assert<Equal<keyof D231Tsv, "sym" | "px">>();
type D231Single = DelimitedHeaderSchema<"id\n1">;
assert<Equal<keyof D231Single, "id">>();
type D231MixedEol = DelimitedHeaderSchema<"a,b\n1,2\r\n3,4">;
assert<Equal<keyof D231MixedEol, "a" | "b">>();
type D231Cols32 = DelimitedHeaderSchema<"c1,c2,c3,c4,c5,c6,c7,c8,c9,c10,c11,c12,c13,c14,c15,c16,c17,c18,c19,c20,c21,c22,c23,c24,c25,c26,c27,c28,c29,c30,c31,c32\n1">;
assert<Equal<keyof D231Cols32, "c1" | "c2" | "c3" | "c4" | "c5" | "c6" | "c7" | "c8" | "c9" | "c10" | "c11" | "c12" | "c13" | "c14" | "c15" | "c16" | "c17" | "c18" | "c19" | "c20" | "c21" | "c22" | "c23" | "c24" | "c25" | "c26" | "c27" | "c28" | "c29" | "c30" | "c31" | "c32">>();
type D231Cols33 = DelimitedHeaderSchema<"c1,c2,c3,c4,c5,c6,c7,c8,c9,c10,c11,c12,c13,c14,c15,c16,c17,c18,c19,c20,c21,c22,c23,c24,c25,c26,c27,c28,c29,c30,c31,c32,c33\n1">;
assert<Equal<D231Cols33, DynamicSchema>>();
assert<Equal<DelimitedHeaderSchema<string>, DynamicSchema>>();
assert<Equal<DelimitedHeaderSchema<"a,b\n1,2" | "c,d\n3,4">, DynamicSchema>>();
assert<Equal<DelimitedHeaderSchema<'"a,b",c\n1,2'>, DynamicSchema>>();
assert<Equal<DelimitedHeaderSchema<"a, b\n1,2">, DynamicSchema>>();
assert<Equal<DelimitedHeaderSchema<",b\n1,2">, DynamicSchema>>();
assert<Equal<DelimitedHeaderSchema<"a,a\n1,2">, DynamicSchema>>();
assert<Equal<DelimitedHeaderSchema<"">, DynamicSchema>>();

// Decision 0229 (#702): commutative Nullable(Tuple) and Nullable(JSON) unionByName nullability (Array/Map stay non-nullable)
type D229NonNull = {
  readonly ptup: ColType<TTuple<readonly [ColType<TInt<32, true>, false>, ColType<TStr, false>]>, false>;
  readonly ntup: ColType<TTuple<readonly [ColType<TInt<32, true>, false>, ColType<TStr, false>], { readonly a: ColType<TInt<32, true>, false>; readonly b: ColType<TStr, false> }>, false>;
  readonly j: ColType<TJson, false>;
  readonly arr: ColType<TArray<TInt<32, true>, false>, false>;
  readonly mp: ColType<TMap<TStr, TInt<32, true>, false>, false>;
};
type D229Null = {
  readonly ptup: ColType<TTuple<readonly [ColType<TInt<64, true>, false>, ColType<TStr, false>]>, true>;
  readonly ntup: ColType<TTuple<readonly [ColType<TInt<32, true>, false>, ColType<TStr, false>], { readonly a: ColType<TInt<32, true>, false>; readonly b: ColType<TStr, false> }>, true>;
  readonly j: ColType<TJson, true>;
  readonly arr: ColType<TArray<TInt<32, true>, false>, true>;
  readonly mp: ColType<TMap<TStr, TInt<32, true>, false>, true>;
};
type D229AB = UnionByName<D229NonNull, D229Null>;
type D229BA = UnionByName<D229Null, D229NonNull>;
assert<Equal<D229AB["ptup"]["nullable"], true>>();
assert<Equal<D229BA["ptup"]["nullable"], true>>();
assert<Equal<D229AB["ntup"]["nullable"], true>>();
assert<Equal<D229BA["ntup"]["nullable"], true>>();
assert<Equal<D229AB["j"], ColType<TJson, true>>>();
assert<Equal<D229BA["j"], ColType<TJson, true>>>();
assert<Equal<D229AB["arr"]["nullable"], false>>();
assert<Equal<D229BA["arr"]["nullable"], false>>();
assert<Equal<D229AB["mp"]["nullable"], false>>();
assert<Equal<D229BA["mp"]["nullable"], false>>();
assert<Equal<UnionByName<D229NonNull, D229NonNull>["ptup"]["nullable"], false>>();
assert<Equal<UnionByName<D229NonNull, D229NonNull>["j"], ColType<TJson, false>>>();

export {
  d224DiffWin, d224PctWin, d224InLit, d224NotInLit, d224NiInLit, d224TsInRel, d224FilterLit,
  d224InsOpts, d224InsRes, d224U12El1, d224U12El2, d224N12A, d224N12B, d224MixedU,
  d224WPos1, d224WPos2, d224WSameA, d224WSameB, d224WMixed,
  d231Local, d231LocalOut,
};

// ---------------------------------------------------------------------------
// Decision 0233 (#708): Wave B3 DSL, REPL, notebook, and CLI ergonomics
// ---------------------------------------------------------------------------
const d233FmtOpts: FormatSqlOptions = { indent: 4, inlineParams: true, params: [] };
const d233FmtOut: string = formatSql("SELECT 1", d233FmtOpts);
const d233Orders = tableRef("shop", "orders", {
  id: t.UInt32,
  sym: t.String,
  amt: t.Float64,
  ts: t.DateTime64(3, "UTC"),
}, { roles: { entityKeys: ["sym"], eventTime: "ts" } });
const d233Compiled = d233Orders.sql();
const d233CompiledFmt: string = d233Compiled.format({ indent: 4, inlineParams: true });
const d233CompiledStr: string = d233Compiled.toString();
const d233FrameStr: string = d233Orders.toString();
const d233SpecStr: string = t.Int64.toString();

// Phantom entityKeys role hint propagates through row-preserving verbs
const d233Filtered = d233Orders.filter((r) => r.amt.gt(0)).assign((r) => ({ twice: r.amt.mul(2) }));
type D233EK = typeof d233Filtered extends Frame<infer _S, infer _GK, infer EK> ? EK : never;
assert<Equal<D233EK, "sym">>();

// Catalog<C, Sem> preserves entityKeys on table frames
type D233Cat = { readonly shop: { readonly orders: { readonly id: ColType<TInt<32, false>, false>; readonly sym: ColType<TStr, false>; readonly amt: ColType<TFloat, false> } } };
type D233Sem = { readonly shop: { readonly orders: { readonly entityKeys: "sym" } } };
declare const d233Cat: ReturnType<typeof catalog<D233Cat, D233Sem>>;
type D233CatEK = typeof d233Cat.db.shop.orders extends Frame<infer _S, infer _GK, infer EK> ? EK : never;
assert<Equal<D233CatEK, "sym">>();

// 1-arg lit() overloads infer unambiguous scalar types; ambiguous values are rejected
declare const d233DateVal: DateValue;
declare const d233InstVal: InstantValue;
declare const d233DecVal: DecimalValue;
const d233LitS = lit("hi");
const d233LitB = lit(true);
const d233LitI = lit(42n);
const d233LitF = lit(3.5);
const d233LitD = lit(new Date());
const d233LitDV = lit(d233DateVal);
const d233LitIV = lit(d233InstVal);
const d233LitDec = lit(d233DecVal);
assert<Equal<typeof d233LitS, LitExpr<TStr, false>>>();
assert<Equal<typeof d233LitB, LitExpr<TBool, false>>>();
assert<Equal<typeof d233LitI, LitExpr<TInt<64, true>, false>>>();
assert<Equal<typeof d233LitF, LitExpr<TFloat, false>>>();
assert<Equal<typeof d233LitD, LitExpr<TTime, false>>>();
assert<Equal<typeof d233LitDV, LitExpr<TDate, false>>>();
assert<Equal<typeof d233LitIV, LitExpr<TTime, false>>>();
assert<Equal<typeof d233LitDec, LitExpr<TDecimal, false>>>();
// @ts-expect-error 1-arg lit(null) rejected statically (ADR 0233, S23)
lit(null);
// @ts-expect-error 1-arg lit([1, 2]) rejected statically (ADR 0233, S23)
lit([1, 2]);

// Single-table createModel(frame, tableDef) and model.withDerivedMeasures()
const d233Model = createModel(d233Orders, {
  measures: {
    revenue: (r) => r.amt.sum(),
    orders: count(),
  },
}).withDerivedMeasures("table", (m) => ({
  aov: m.revenue.div(m.orders),
}));
const d233ModelQ = d233Model.db.default.table.summarize({ measures: ["revenue", "orders", "aov"] });
const d233ModelSel = d233ModelQ.sql();

// Table.tail/show/toHtml and LocalFrame.tail
declare const d233Table: Table<{ readonly id: ColType<TInt<32, false>, false> }>;
const d233Tail: Table<{ readonly id: ColType<TInt<32, false>, false> }> = d233Table.tail(5);
const d233Shown: Table<{ readonly id: ColType<TInt<32, false>, false> }> = d233Table.show({ maxRows: 5, showTypes: true, maxColWidth: 32 });
const d233Html: string = d233Table.toHtml({ maxRows: 5, showTypes: true, maxColWidth: 32 });
const d233LfTail: Table<{ readonly price: ColType<TFloat, false>; readonly qty: ColType<TFloat, false>; readonly tags: ColType<TArray<TStr, false>, false> }> = d231Local.tail(5);

// ---- ADR 0242 (#742): Accepting Catalog / Connection positions accept narrowed Sem ---------
type D242Cat = {
  readonly shop: {
    readonly orders: {
      readonly id: ColType<TInt<32, false>, false>;
      readonly sym: ColType<TStr, false>;
      readonly amt: ColType<TFloat, false>;
    };
  };
};
type D242Sem = {
  readonly shop: {
    readonly orders: {
      readonly entityKeys: "sym";
      readonly measures: "rev";
      readonly measureTypes: { readonly rev: ColType<TFloat, false> };
    };
  };
};
interface D242SemIface {
  readonly shop: {
    readonly orders: {
      readonly entityKeys: "sym";
      readonly measures: "rev";
    };
  };
}
declare const d242Cat: ContractCatalog<D242Cat, D242Sem>;
declare const d242CatIface: ContractCatalog<D242Cat, D242SemIface>;
declare const d242Conn: Connection<D242Cat, D242Sem>;
declare const d242ConnIface: Connection<D242Cat, D242SemIface>;

const d242AnyConn: AnyConnection = d242Conn;
const d242AnyConnIface: AnyConnection = d242ConnIface;
const d242SealOpts: SealOptions = { target: "endpoints", catalog: d242Cat };
const d242SealOptsIface: SealOptions = { target: "endpoints", catalog: d242CatIface };
const d242MvOpts: MvSynthesisOptions = { catalog: d242Cat, orderBy: ["sym"] };
const d242MvOptsIface: MvSynthesisOptions = { catalog: d242CatIface, orderBy: ["sym"] };
const d242SealFactory: SealableQuery = (cat: ContractCatalog<D242Cat, D242Sem>) => cat.db.shop.orders;
const d242SealFactoryIface: SealableQuery = (cat: ContractCatalog<D242Cat, D242SemIface>) => cat.db.shop.orders;
const d242SealFactoryUnannotated: SealableQuery = (cat) => cat.db.shop.orders.filter((r) => r.sym.eq("AAPL"));
const d242Sealed = seal({ bySym: d242SealFactory, dynamic: d242SealFactoryUnannotated }, { target: "endpoints", catalog: d242Cat });
const d242Mv = synthesizeMv(d242Cat.db.shop.orders.groupBy("sym").agg((r) => ({ total: r.amt.sum() })), { catalog: d242Cat });
const d242Overlay = semanticOverlay(d242Cat, { shop: { orders: { measures: { total: (r) => r.amt.sum() } } } });
const d242OverlayIface = semanticOverlay(d242CatIface, { shop: { orders: { measures: { total: (r) => r.amt.sum() } } } });
const d242OverlayConn = semanticOverlay(d242Conn, { shop: { orders: { measures: { total: (r) => r.amt.sum() } } } });

export {
  d233FmtOut, d233CompiledFmt, d233CompiledStr, d233FrameStr, d233SpecStr,
  d233Filtered, d233LitS, d233LitB, d233LitI, d233LitF, d233LitD, d233LitDV, d233LitIV, d233LitDec,
  d233Model, d233ModelSel, d233Tail, d233Shown, d233Html, d233LfTail,
  d242AnyConn, d242AnyConnIface, d242SealOpts, d242SealOptsIface, d242MvOpts, d242MvOptsIface,
  d242SealFactory, d242SealFactoryIface, d242SealFactoryUnannotated, d242Sealed, d242Mv, d242Overlay, d242OverlayIface, d242OverlayConn,
};

// ---- ADR 0243 (#746): InferSealedQueries, paramSchema, InsertRowOf defaults, WireRowOf, Standard Schema v1.1 ----

const f1Orders = tableRef("shop", "orders", {
  id: t.UInt64,
  sym: t.String,
  note: t.Nullable(t.String),
  created_at: t.DateTime64(3, "UTC"),
  day: t.Date,
  total: t.Float64,
});
const f1Queries = {
  ordersBySym: f1Orders.select("id", "sym", "total"),
  factory: (cat: ContractCatalog<D242Cat, D242Sem>) => cat.db.shop.orders.select("id", "amt"),
  typedSpec: {
    params: { tenant: "" as string, limit: 10 as number | undefined },
    row: { id: null as unknown as ColType<TInt<64, false>, false> },
  },
};
type F1Map = InferSealedQueries<typeof f1Queries>;
declare const f1Client: ReturnType<typeof createSealedClient<F1Map>>;
const f1Rows = f1Client.run("ordersBySym");
type F1RowSchema = typeof f1Rows extends Promise<Table<infer S>> ? S : never;
assert<Equal<F1RowSchema["id"], ColType<TInt<64, false>, false>>>();
assert<Equal<F1RowSchema["sym"], ColType<TStr, false>>>();
const f1FactoryRows = f1Client.run("factory");
type F1FactorySchema = typeof f1FactoryRows extends Promise<Table<infer S>> ? S : never;
assert<Equal<F1FactorySchema["amt"], ColType<TFloat, false>>>();

// SealedClient.paramSchema conforms to StandardJSONSchemaV1
const f1ParamSchema = f1Client.paramSchema("typedSpec");
const f1ParamStd: StandardJSONSchemaV1<F1Map["typedSpec"]["params"], F1Map["typedSpec"]["params"]> = f1ParamSchema;
const f1ParamRes = f1ParamSchema["~standard"].validate({ tenant: "acme" });
if (!f1ParamRes.issues) {
  const _t: string = f1ParamRes.value.tenant;
  void _t;
}
// @ts-expect-error unknown query alias rejected on paramSchema
f1Client.paramSchema("missing_query");

// TypeSpec.~standard conforms to StandardSchemaV1 / StandardJSONSchemaV1
const f1IntStd: StandardJSONSchemaV1 = t.Int32;
const f1U64Res = t.UInt64["~standard"].validate(42n);
if (!f1U64Res.issues) {
  assert<Equal<typeof f1U64Res.value, bigint>>();
}

// SemanticModel.requestSchema conforms to StandardJSONSchemaV1
const f1ReqSchema = dx578Model.requestSchema({ allowTables: ["market.orders"] });
const f1ReqStd: StandardJSONSchemaV1<AnalyticalRequest, any> = f1ReqSchema;

// InsertRowOf default metadata (via second arg D and via per-column defaultKind) + WireRowOf
type F1BaseSchema = {
  readonly id: ColType<TInt<64, false>, false>;
  readonly sym: ColType<TStr, false>;
  readonly note: ColType<TStr, true>;
  readonly created_at: ColType<TTime, false>;
  readonly day: ColType<TDate, false>;
  readonly tag: ColType<TStr, false>;
};
type F1Defaults = {
  readonly created_at: "now64(3)";
  readonly day: { readonly kind: "MATERIALIZED"; readonly expression: "toDate(created_at)" };
  readonly tag: { readonly kind: "ALIAS"; readonly expression: "upper(sym)" };
};
type F1Ins = InsertRowOf<F1BaseSchema, F1Defaults>;
const f1InsOk: F1Ins = { id: 1n, sym: "AAPL" };
const f1InsWithOpt: F1Ins = { id: 1n, sym: "AAPL", note: null, created_at: null as unknown as InstantValue };
// @ts-expect-error missing required non-default column sym
const f1InsBadMissing: F1Ins = { id: 1n };
// @ts-expect-error MATERIALIZED column excluded from InsertRowOf
const f1InsBadMat: F1Ins = { id: 1n, sym: "AAPL", day: null as unknown as DateValue };
// @ts-expect-error ALIAS column excluded from InsertRowOf
const f1InsBadAlias: F1Ins = { id: 1n, sym: "AAPL", tag: "AAPL" };

// Backwards-compatible 1-arg InsertRowOf<S>
type F1PlainIns = InsertRowOf<{ readonly id: ColType<TInt<32, false>, false>; readonly opt: ColType<TStr, true> }>;
const f1PlainOk: F1PlainIns = { id: 1 };

// Per-column defaultKind metadata directly on schema column
type F1ColMetaIns = InsertRowOf<{
  readonly id: ColType<TInt<32, false>, false>;
  readonly ts: ColType<TTime, false> & { readonly defaultKind: "DEFAULT" };
  readonly calc: ColType<TInt<32, false>, false> & { readonly defaultKind: "ALIAS" };
}>;
const f1ColMetaOk: F1ColMetaIns = { id: 7 };

// WireRowOf maps 64-bit ints, dates, and instants to string
type F1Wire = WireRowOf<F1BaseSchema>;
assert<Equal<F1Wire["id"], string>>();
assert<Equal<F1Wire["sym"], string>>();
assert<Equal<F1Wire["note"], string | null>>();
assert<Equal<F1Wire["created_at"], string>>();
assert<Equal<F1Wire["day"], string>>();

// fromStandardSchema(schema) infers typed SchemaSpec from StandardJSONSchemaV1
declare const f1ExtStd: StandardJSONSchemaV1<
  { readonly id: string; readonly count: number },
  { readonly id: string; readonly score: number; readonly status: "ok" | "err"; readonly note?: string | null }
>;
const f1FromStd = fromStandardSchema(f1ExtStd);
assert<Equal<typeof f1FromStd.id, TypeSpec<TStr, false>>>();
assert<Equal<typeof f1FromStd.score, TypeSpec<TFloat, false>>>();
assert<Equal<typeof f1FromStd.status, TypeSpec<TEnum<"ok" | "err">, false>>>();
assert<Equal<typeof f1FromStd.note, TypeSpec<TStr, true>>>();
const f1FromStdIn = fromStandardSchema(f1ExtStd, { io: "input" });
assert<Equal<typeof f1FromStdIn.count, TypeSpec<TFloat, false>>>();

// Verify StandardSchemaV1 compatibility
const f1BaseStd: StandardSchemaV1 = f1ParamSchema;

export {
  f1Rows, f1FactoryRows, f1ParamStd, f1IntStd, f1ReqStd, f1InsOk, f1InsWithOpt, f1InsBadMissing, f1InsBadMat, f1InsBadAlias,
  f1PlainOk, f1ColMetaOk, f1FromStd, f1FromStdIn, f1BaseStd,
};

// ---------------------------------------------------------------------------
// Decision 0258 (#782, #788, #789): Native Geo types, TH3Index, geo.*,
// Column.getBytes/toBytes, DictionaryInfo.layout/range, CatalogInfo.serverVersion
// ---------------------------------------------------------------------------

const d258Places = tableRef("geo", "places", {
  id: t.UInt64,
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
  h3Opt: t.Nullable(t.H3Index),
  wkbCol: t.String,
});

const d258Zones = tableRef("geo", "zones", {
  h3: t.H3Index,
  zoneId: t.UInt64,
  poly: t.Polygon,
});

// Geo JS value shapes
assert<Equal<Js<TGeo<"Point">>, GeoPoint>>();
assert<Equal<Js<TGeo<"Polygon">>, GeoPolygon>>();
assert<Equal<Js<TGeo<"Geometry">>, GeoGeometryValue | null>>();
assert<Equal<Js<TH3Index>, bigint>>();

// ClickHouse forbids Nullable(Point..Geometry)
// @ts-expect-error Nullable(Point) is forbidden in ClickHouse
const d258BadNullablePoint = t.Nullable(t.Point);
// @ts-expect-error Nullable(Polygon) is forbidden in ClickHouse
const d258BadNullablePoly = t.Nullable(t.Polygon);
// @ts-expect-error Nullable(Geometry) is forbidden in ClickHouse
const d258BadNullableGeom = t.Nullable(t.Geometry);

// TH3Index prevents accidental arithmetic, sum/mean, and mixing with plain UInt64
const d258H3BadAdd = d258Places.select((r) => ({
  // @ts-expect-error TH3Index does not expose numeric add()
  bad: r.h3.add(1),
}));
const d258H3BadSum = d258Places.agg((r) => ({
  // @ts-expect-error TH3Index does not expose numeric sum()
  bad: r.h3.sum(),
}));
const d258H3BadEqU64 = d258Places.filter((r) =>
  // @ts-expect-error TH3Index cannot compare directly with plain UInt64
  r.h3.eq(r.id),
);

// TH3Index permits eq/lt/groupBy/join with TH3Index and explicit cast to/from UInt64
const d258H3Valid = d258Places
  .join(d258Zones, { on: "h3" })
  .filter((r) => r.h3.eq(geo.toH3(r.lon, r.lat, 7)))
  .select((r) => ({
    h3: r.h3,
    asU64: r.h3.cast(t.UInt64),
    fromU64: r.id.cast(t.H3Index),
    pt: geo.point(r.lon, r.lat),
    lon: geo.lon(r.pt),
    lat: geo.lat(r.pt),
    parent: geo.h3Parent(r.h3, 5),
    children: geo.h3Children(r.h3, 8),
    kring: geo.h3KRing(r.h3, 1),
    centroid: geo.h3ToGeo(r.h3),
    boundary: geo.h3ToBoundary(r.h3),
    cells: geo.h3PolygonToCells(r.poly, 7, "overlap"),
    dist: geo.haversineM(r.lon, r.lat, -122.4, 37.8),
    inside: geo.pointInPolygon(r.pt, r.poly),
    rawWkb: geo.wkb(r.pt),
    tileBox: geo.mvtBbox(12, 655, 1583),
    tileGeom: geo.mvtEncodeGeom(r.pt, 12, 655, 1583, 4096, 64, true),
  }));

assert<Equal<typeof d258H3Valid.c.h3, Expr<TH3Index, false>>>();
assert<Equal<typeof d258H3Valid.c.asU64, Expr<TInt<64, false>, false>>>();
assert<Equal<typeof d258H3Valid.c.fromU64, Expr<TH3Index, false>>>();
assert<Equal<typeof d258H3Valid.c.pt, Expr<TGeo<"Point">, false>>>();
assert<Equal<typeof d258H3Valid.c.lon, Expr<TFloat, false>>>();
assert<Equal<typeof d258H3Valid.c.centroid, Expr<TGeo<"Point">, false>>>();
assert<Equal<typeof d258H3Valid.c.boundary, Expr<TGeo<"Ring">, false>>>();
assert<Equal<typeof d258H3Valid.c.cells, Expr<TArray<TH3Index, false>, false>>>();
assert<Equal<typeof d258H3Valid.c.tileBox, Expr<TGeo<"Polygon">, false>>>();
assert<Equal<typeof d258H3Valid.c.tileGeom, Expr<TGeo<"Geometry">, false>>>();

// Mismatched geo geometry kind rejected at compile time
const d258BadGeoKind = d258Places.select((r) => ({
  // @ts-expect-error geo.lon expects Point, not Polygon
  badLon: geo.lon(r.poly),
  // @ts-expect-error geo.h3PolygonToCells expects Polygon | MultiPolygon, not Point
  badPoly: geo.h3PolygonToCells(r.pt, 7),
}));

// Column.getBytes() / toBytes() typing
declare const d258Col: Column<ColType<TStr, false>>;
const d258Bytes: Uint8Array | null = d258Col.getBytes(0);
const d258AllBytes: (Uint8Array | null)[] = d258Col.toBytes();

// DictionaryInfo.layout/range, CatalogInfo.serverVersion, and AdvisoryCode A-GEO-COORD-ORDER / A-GEO-VERSION-BUG
const d258Dict: DictionaryInfo = {
  database: "geo",
  name: "zones_poly",
  keys: [["area", "Polygon"]],
  attributes: [["zone_id", "UInt32"]],
  layout: "POLYGON",
  range: ["valid_from", "valid_to"],
};
declare const d258CatInfo: CatalogInfo;
const d258ServerVer: string | undefined = d258CatInfo.serverVersion;
const d258Adv1: AdvisoryCode = "A-GEO-COORD-ORDER";
const d258Adv2: AdvisoryCode = "A-GEO-VERSION-BUG";

export {
  d258Places, d258Zones, d258BadNullablePoint, d258BadNullablePoly, d258BadNullableGeom,
  d258H3BadAdd, d258H3BadSum, d258H3BadEqU64, d258H3Valid, d258BadGeoKind,
  d258Bytes, d258AllBytes, d258Dict, d258ServerVer, d258Adv1, d258Adv2,
};





