// Fixture database (`market`) and 12 fixed analytical tasks for the M4 Guide Evaluation (#48, O-19).
// An agent given ONLY `guide()` and catalog/table `info()` writes solutions for all 12 tasks;
// `eval.ts` executes them against embedded ClickHouse and compares outputs row-for-row.

import type { AnyFrame, Catalog, CausalCertificate } from "../../spec/contracts.ts";
import { Engine } from "../../dogfood/engine.ts";
import { asc, connect, count, desc, dictGet, param, t } from "../../src/index.ts";

export interface EvalTask {
  readonly id: string;
  readonly title: string;
  readonly capability: string;
  readonly kind: "frame" | "causal";
  readonly prompt: string;
  /** Optional parameter sets to bind and check (for parameterized frames). */
  readonly paramBindings?: readonly Readonly<Record<string, unknown>>[];
}

export const EVAL_TASKS: readonly EvalTask[] = [
  {
    id: "T01",
    title: "Filter, select, sort, limit",
    capability: "filter / select / sortBy / limit",
    kind: "frame",
    prompt:
      "From `market.trades`, return the top 3 `'buy'` trades ordered by `qty` descending, then `ts` ascending. Output columns: `sym`, `px`, `qty`.",
  },
  {
    id: "T02",
    title: "Grouped aggregation, weighted average, rounding",
    capability: "groupBy / agg / count / sum / wavg / round",
    kind: "frame",
    prompt:
      "Group `market.trades` by `sym` and compute: `trades` (row count), `vol` (sum of `qty`), and `vwap` (volume-weighted average of `px` weighted by `qty`, rounded to 2 decimal places). Sort by `sym` ascending.",
  },
  {
    id: "T03",
    title: "Optional parameter + closed Enum filter",
    capability: "param.optional / closed Enum literal",
    kind: "frame",
    prompt:
      "Filter `market.trades` to `side == 'buy'` and an optional String parameter named `sym` (skipped when omitted, matching `sym == param.optional('sym')` when supplied). Select `sym`, `px`, `qty` and sort by `ts` ascending. Return the unbound Frame (do not call `.bind()`).",
    paramBindings: [{}, { sym: "AAPL" }],
  },
  {
    id: "T04",
    title: "Time bucketing with resample + gap fill",
    capability: "withRoles / resample / fill",
    kind: "frame",
    prompt:
      "Filter `market.trades` to `sym == 'AAPL'`, attach `eventTime: 'ts'` role, resample into `'1h'` UTC buckets computing `vol` (sum of `qty`) with missing buckets zero-filled, and select `ts`, `vol` sorted by `ts` ascending.",
  },
  {
    id: "T05",
    title: "Cumulative sum and trailing rolling window",
    capability: "withRoles / cum / roll",
    kind: "frame",
    prompt:
      "On `market.trades` with roles `{ eventTime: 'ts', entityKeys: ['sym'], uniqueOrder: true }`, add `cum_qty` (cumulative sum of `qty` per `sym`) and `roll2_px` (2-row trailing rolling mean of `px` per `sym` with `minPeriods: 1`, rounded to 2 decimals). Select `sym`, `ts`, `cum_qty`, `roll2_px` sorted by `sym` ascending, `ts` ascending.",
  },
  {
    id: "T06",
    title: "Causal certification",
    capability: "checkCausal",
    kind: "causal",
    prompt:
      "Build the same cumulative + trailing rolling frame as T05 (using `withRoles({ eventTime: 'ts', entityKeys: ['sym'], uniqueOrder: true })` and causal `cum` / `roll`) and return the `CausalCertificate` produced by `.checkCausal()`.",
  },
  {
    id: "T07",
    title: "Point-in-time backward as-of join",
    capability: "asofJoin",
    kind: "frame",
    prompt:
      "Join `market.trades` to `market.quotes` using a backward `asofJoin` matching each trade on `sym` to the latest quote with `quotes.ts <= trades.ts`. Select `sym`, `px`, `bid`, `ask` sorted by `sym` ascending, `ts` ascending.",
  },
  {
    id: "T08",
    title: "Top-K per group with limitBy",
    capability: "sortBy / limitBy",
    kind: "frame",
    prompt:
      "Return the single largest trade by `qty` descending (tie-broken by `ts` ascending) for each `sym` using `limitBy`. Select `sym`, `px`, `qty` and sort the final output by `sym` ascending.",
  },
  {
    id: "T09",
    title: "Latest row per entity with latestBy",
    capability: "latestBy",
    kind: "frame",
    prompt:
      "From `market.quotes`, keep only the latest row per `sym` ordered by `ts` ascending using `latestBy`. Select `sym`, `bid`, `ask` sorted by `sym` ascending.",
  },
  {
    id: "T10",
    title: "String and date/time built-ins",
    capability: "str.lower / str.contains / dt.hour",
    kind: "frame",
    prompt:
      "Filter `market.trades` where lowercase `note` contains `'algo'`. Add `sym_lower` (lowercase `sym`) and `hour` (UTC hour of `ts`). Select `sym_lower`, `hour`, `note` sorted by `ts` ascending.",
  },
  {
    id: "T11",
    title: "Typed dictionary lookup with dictGet",
    capability: "dictGet / groupBy / agg",
    kind: "frame",
    prompt:
      "Enrich `market.trades` with `region` looked up from dictionary `'market.venues'` (attribute `'region'`, key `venue_id`) using `dictGet`. Group by `region` computing `trades` (row count) and `vol` (sum of `qty`), sorted by `region` ascending.",
  },
  {
    id: "T12",
    title: "Missing float normalization + valueCounts",
    capability: "nanToNull / notNull / valueCounts",
    kind: "frame",
    prompt:
      "On `market.trades`, convert IEEE `NaN` floats to `NULL` with `nanToNull()`, filter to rows where `fee` is not null, and return `valueCounts('sym')` (default ordering: count descending, then value ascending).",
  },
];

export const MARKET_DDL: readonly string[] = [
  "CREATE DATABASE IF NOT EXISTS market",
  `CREATE TABLE market.venues_src (
    venue_id UInt32,
    name String,
    region String
  ) ENGINE = MergeTree() ORDER BY venue_id`,
  `INSERT INTO market.venues_src VALUES
    (1, 'NASDAQ', 'US'),
    (2, 'XETRA',  'EU'),
    (3, 'TSE',    'APAC')`,
  `CREATE DICTIONARY market.venues (
    venue_id UInt32,
    name String DEFAULT '',
    region String DEFAULT ''
  ) PRIMARY KEY venue_id
    SOURCE(CLICKHOUSE(DB 'market' TABLE 'venues_src'))
    LAYOUT(FLAT())
    LIFETIME(0)`,
  `CREATE TABLE market.trades (
    ts DateTime64(3, 'UTC'),
    sym LowCardinality(String),
    side Enum8('buy' = 1, 'sell' = 2),
    venue_id UInt32,
    px Float64,
    qty UInt64,
    fee Float64,
    note String
  ) ENGINE = MergeTree() ORDER BY (sym, ts)`,
  `INSERT INTO market.trades VALUES
    ('2025-05-01 10:05:00.000', 'AAPL', 'buy',  1, 100.0, 200, 1.5, 'Algo VWAP'),
    ('2025-05-01 10:25:00.000', 'AAPL', 'sell', 1, 102.0, 100, 0.8, 'manual desk'),
    ('2025-05-01 12:10:00.000', 'AAPL', 'buy',  2, 104.0, 300, nan, 'algo momentum'),
    ('2025-05-01 10:15:00.000', 'MSFT', 'buy',  1, 400.0, 150, 1.2, 'manual block'),
    ('2025-05-01 11:05:00.000', 'MSFT', 'buy',  2, 404.0, 250, 2.0, 'ALGO sniper'),
    ('2025-05-01 11:45:00.000', 'MSFT', 'sell', 2, 402.0,  50, 0.5, 'desk rebalance'),
    ('2025-05-01 10:10:00.000', 'NVDA', 'buy',  3, 800.0, 400, 3.0, 'algo twap'),
    ('2025-05-01 11:20:00.000', 'NVDA', 'sell', 3, 820.0, 100, 1.0, 'manual close'),
    ('2025-05-01 12:05:00.000', 'NVDA', 'buy',  1, 810.0, 100, 0.9, 'retail order')`,
  `CREATE TABLE market.quotes (
    ts DateTime64(3, 'UTC'),
    sym LowCardinality(String),
    bid Float64,
    ask Float64
  ) ENGINE = MergeTree() ORDER BY (sym, ts)`,
  `INSERT INTO market.quotes VALUES
    ('2025-05-01 10:00:00.000', 'AAPL',  99.9, 100.1),
    ('2025-05-01 12:00:00.000', 'AAPL', 103.8, 104.2),
    ('2025-05-01 10:00:00.000', 'MSFT', 399.5, 400.5),
    ('2025-05-01 11:00:00.000', 'MSFT', 403.5, 404.5),
    ('2025-05-01 10:00:00.000', 'NVDA', 799.0, 801.0),
    ('2025-05-01 11:15:00.000', 'NVDA', 819.0, 821.0)`,
];

/** Boot an isolated embedded ClickHouse instance loaded with the `market` fixture database. */
export async function bootMarketFixture() {
  const engine = new Engine({ profile: {}, reset: true });
  for (const stmt of MARKET_DDL) engine.exec(stmt);
  const conn = await connect({
    url: "http://embedded.invalid",
    transport: engine.transport(),
    databases: ["market"],
  });
  return { engine, conn };
}

export type EvalSolutions = Record<string, AnyFrame | CausalCertificate>;

/** Reference solutions used to compute expected outputs for all 12 tasks. */
export function referenceSolutions(cat: Catalog): EvalSolutions {
  const trades = cat.db["market"]!["trades"]!;
  const quotes = cat.db["market"]!["quotes"]!;

  const t05 = trades
    .withRoles({ eventTime: "ts", entityKeys: ["sym"], uniqueOrder: true })
    .assign((r) => ({
      cum_qty: r.qty!.sum().cum(),
      roll2_px: r.px!.mean().roll({ rows: 2, minPeriods: 1 }).round(2),
    }))
    .select("sym", "ts", "cum_qty", "roll2_px")
    .sortBy(asc("sym"), asc("ts"));

  return {
    T01: trades
      .filter((r) => r.side!.eq("buy"))
      .sortBy(desc("qty"), asc("ts"))
      .limit(3)
      .select("sym", "px", "qty"),

    T02: trades
      .groupBy("sym")
      .agg((r) => ({
        trades: count(),
        vol: r.qty!.sum(),
        vwap: r.px!.wavg(r.qty!).round(2),
      }))
      .sortBy(asc("sym")),

    T03: trades
      .filter((r) => r.side!.eq("buy").and(r.sym!.eq(param.optional("sym", t.String))))
      .sortBy(asc("ts"))
      .select("sym", "px", "qty"),

    T04: trades
      .filter((r) => r.sym!.eq("AAPL"))
      .withRoles({ eventTime: "ts" })
      .resample("1h", { on: "ts", tz: "UTC", fill: "zero" })
      .agg((r) => ({ vol: r.qty!.sum() }))
      .select("ts", "vol")
      .sortBy(asc("ts")),

    T05: t05,

    T06: t05.checkCausal(),

    T07: trades
      .withRoles({ eventTime: "ts", entityKeys: ["sym"] })
      .asofJoin(quotes.withRoles({ eventTime: "ts", entityKeys: ["sym"] }), {
        on: "sym",
        time: ["ts", "ts"],
        direction: "backward",
        tieBreak: "unique",
      })
      .sortBy(asc("sym"), asc("ts"))
      .select("sym", "px", "bid", "ask"),

    T08: trades
      .sortBy(desc("qty"), asc("ts"))
      .limitBy(1, { by: "sym" })
      .select("sym", "px", "qty")
      .sortBy(asc("sym")),

    T09: quotes
      .latestBy({ key: "sym", orderBy: asc("ts") })
      .select("sym", "bid", "ask")
      .sortBy(asc("sym")),

    T10: trades
      .filter((r) => r.note!.str.lower().str.contains("algo"))
      .assign((r) => ({
        sym_lower: r.sym!.str.lower(),
        hour: r.ts!.dt.hour({ tz: "UTC" }),
      }))
      .sortBy(asc("ts"))
      .select("sym_lower", "hour", "note"),

    T11: trades
      .assign((r) => ({
        region: dictGet("market.venues", "region", r.venue_id!),
      }))
      .groupBy("region")
      .agg((r) => ({
        trades: count(),
        vol: r.qty!.sum(),
      }))
      .sortBy(asc("region")),

    T12: trades
      .nanToNull()
      .filter((r) => r.fee!.notNull())
      .valueCounts("sym"),
  };
}
