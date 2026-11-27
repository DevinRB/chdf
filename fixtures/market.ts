// The trade and quote fixture (spec §14): 12 named trades and 2 boundary
// exclusions against a quote table, with the four cases the review added: a
// duplicate (symbol, time, sequence), a sequence above 2^53, sub-millisecond
// timestamps, and a quotient just below a rounding tie.
//
// Times are DateTime64(9, 'UTC') ticks, in nanoseconds. Every one is
// 1791210600000000000 (2026-10-05 14:30:00 UTC) plus an offset, and the
// comments give the offset in seconds. REVIEW.md prints each as a time.
//
// The spec names the fixture and does not list its rows. Every row here was
// chosen for this build; README.md lists the choices.

import { count, t, tableRef, type SchemaSpec } from "../src/index.ts";
import { rows, type DatabaseFixture } from "./shape.ts";

const ns = t.DateTime64(9, "UTC");

export const spec = {
  trades: {
    /** What the row is here for. The key of the table. */
    name: t.String,
    symbol: t.LowCardinality(t.String),
    side: t.Enum("BUY", "SELL"),
    ts: ns,
    /** The exchange's sequence number: the tie-break within one time. */
    seq: t.UInt64,
    price: t.Decimal(18, 4),
    /** Signed: a correction is a negative quantity, and a cancelled fill is zero. */
    qty: t.Int32,
    fee: t.Nullable(t.Float64),
    venue: t.Nullable(t.String),
  },
  quotes: {
    symbol: t.LowCardinality(t.String),
    ts: ns,
    seq: t.UInt64,
    bid: t.Nullable(t.Decimal(18, 4)),
    /** NULL for a one-sided quote. */
    ask: t.Nullable(t.Decimal(18, 4)),
  },
  venues: {
    venue: t.Nullable(t.String),
    country: t.LowCardinality(t.String),
    /** The venue's own fee: the name `fee` is also a column of trades (S9). */
    fee: t.Float64,
  },
} satisfies Record<string, SchemaSpec>;

export const DATABASE = "tq";
export const trades = tableRef(DATABASE, "trades", spec.trades);
export const quotes = tableRef(DATABASE, "quotes", spec.quotes);
export const venues = tableRef(DATABASE, "venues", spec.venues);

// prettier-ignore
const tradeRows = rows(["name", "symbol", "side", "ts", "seq", "price", "qty", "fee", "venue"], [
  // The 12 named trades.                      offset in s
  ["plain",              "SPY", "BUY",  "1791210600500000000", "101", "100.0100", "8",    "0.5",   "NYSE"], // +0.5
  ["exact",              "SPY", "SELL", "1791210601000000000", "102", "100.0200", "3",    null,    "ARCA"], // +1.0
  ["peer",               "SPY", "BUY",  "1791210601000000000", "103", "100.0300", "5",    "0.25",  "NYSE"], // +1.0
  ["sub_ms_before",      "SPY", "BUY",  "1791210602000000499", "104", "100.0300", "0",    "NaN",   null],   // +2.000000499
  ["sub_ms_after",       "SPY", "SELL", "1791210602000000501", "105", "100.0100", "-8",   "0.75",  "ARCA"], // +2.000000501
  ["big_seq",            "SPY", "SELL", "1791210603200000000", "106", "100.0500", "2",    "0.125", "NYSE"], // +3.2
  ["dup_quote",          "SPY", "BUY",  "1791210604100000000", "107", "100.0800", "1",    null,    "DARK"], // +4.1
  ["near_tolerance",     "SPY", "BUY",  "1791210605999999999", "108", "100.0900", "4",    "0.5",   "NYSE"], // +5.999999999
  ["exact_first",        "QQQ", "BUY",  "1791210600500000000", "201", "50.0100",  "10",   "1.5",   "ARCA"], // +0.5
  ["other_symbol",       "QQQ", "SELL", "1791210601000000000", "202", "50.0000",  "7",    null,    "NYSE"], // +1.0
  ["null_venue",         "QQQ", "BUY",  "1791210602000000000", "203", "50.0100",  "6",    "0.25",  null],   // +2.0
  ["late",               "QQQ", "SELL", "1791210610250000000", "204", "50.1000",  "1001", "2",     "ARCA"], // +10.25
  // The 2 boundary exclusions: no quote may be matched to either.
  ["before_first_quote", "QQQ", "BUY",  "1791210600499999999", "200", "50.0000",  "1",    null,    "ARCA"], // +0.499999999
  ["stale",              "SPY", "SELL", "1791210606000000001", "109", "100.1000", "2",    "0.5",   "ARCA"], // +6.000000001
]);

// prettier-ignore
const quoteRows = rows(["symbol", "ts", "seq", "bid", "ask"], [
  ["SPY", "1791210600000000000", "1",                "100.0000", "100.0200"], // +0
  ["SPY", "1791210601000000000", "2",                "100.0100", "100.0300"], // +1.0, superseded within its time
  ["SPY", "1791210601000000000", "3",                "100.0200", "100.0400"], // +1.0, the last of its time
  ["SPY", "1791210602000000500", "4",                "100.0300", null],       // +2.0000005, one-sided
  ["SPY", "1791210603000000000", "9007199254740992", "100.0500", "100.0700"], // +3.0, seq 2^53
  ["SPY", "1791210603000000000", "9007199254740993", "100.0400", "100.0600"], // +3.0, seq 2^53 + 1: the last of its time
  ["SPY", "1791210604000000000", "7",                "100.0600", "100.0800"], // +4.0
  ["SPY", "1791210604000000000", "7",                "100.0700", "100.0900"], // +4.0, the same (symbol, time, sequence) again
  ["QQQ", "1791210600500000000", "1",                "50.0000",  "50.0100"],  // +0.5
  ["QQQ", "1791210610000000000", "2",                "50.1000",  "50.1100"],  // +10.0
]);

// prettier-ignore
const venueRows = rows(["venue", "country", "fee"], [
  ["NYSE", "US", "0.25"],
  ["ARCA", "US", "0.5"],
  ["IEX",  "US", "0"],
  [null,   "ZZ", "9"],
]);

export const market: DatabaseFixture = {
  name: "trades and quotes",
  inputs: {
    database: DATABASE,
    tables: {
      trades: {
        columns: spec.trades,
        rows: tradeRows,
        key: "name",
        why: {
          plain: "A quote half a second earlier and nothing else near it. Its price over its quantity, 100.0100 / 8 = 12.50125, is a rounding tie at four places (S13).",
          exact: "Its time is a quote's time. `allowExact` decides whether that quote or the one before it is matched (S20). Its fee is NULL (S3).",
          peer: "The same symbol and time as `exact`, a later sequence: a tie in the order key that `seq` breaks (S1), and a peer in a time window (S17).",
          sub_ms_before: "One nanosecond before a quote. Truncated to milliseconds it would be at the quote's time. Its quantity is zero (a zero divisor: S13, S14), its fee is NaN, which is a value and not a missing one (S3), and its venue is NULL (S5, S6).",
          sub_ms_after: "One nanosecond after the same quote, which is one-sided: its ask is NULL (S10). Its quantity is negative, so 100.0100 / -8 = -12.50125 is the same tie on the other side of zero (S13).",
          big_seq: "The quotes at the time before it differ only in a sequence above 2^53, where a double cannot tell them apart.",
          dup_quote: "The quotes before it are two rows with one (symbol, time, sequence). Its venue has no row in venues (S8).",
          near_tolerance: "Its quote is 1.999999999 s old: inside a tolerance of 2 s by one tick. The last tick of its one-second bucket (S16).",
          exact_first: "Its time is the time of the first quote of its symbol: with `allowExact: false` there is no quote before it.",
          other_symbol: "At the time of the SPY quotes of +1.0 s. Only a quote of its own symbol may match.",
          null_venue: "Its venue is NULL: a group of its own (S5), and a join key that matches nothing, the NULL row of venues included (S6).",
          late: "Its price over its quantity, 50.1000 / 1001 = 0.05004995…, is just below a rounding tie at four places: rounding twice gives 0.0501, and the answer is 0.0500 (S13).",
          before_first_quote: "Boundary exclusion: one nanosecond before the first quote of its symbol. Nothing may be matched, under either value of `allowExact`.",
          stale: "Boundary exclusion: its quote is 2.000000001 s old, outside a tolerance of 2 s by one tick. The first tick but one of its bucket (S16).",
        },
      },
      quotes: { columns: spec.quotes, rows: quoteRows },
      venues: { columns: spec.venues, rows: venueRows },
    },
  },
  cases: [
    // ---- computed by the build as it is -------------------------------------
    {
      name: "group by venue",
      params: {
        rules: ["S5", "S2"],
        asks: "How many trades, and what total quantity, at each venue?",
        build: () => trades.groupBy("venue").agg((r) => ({ n: count(), qty: r.qty.sum() })).sortBy("venue"),
        waits: null,
        why: "NULL is a venue like any other and forms a group of two trades (S5), which sorts last (S2). The ARCA total carries the negative quantity: 3 - 8 + 2 + 1 + 10 + 1001 = 1009.",
      },
      expected: rows(["venue", "n", "qty"], [
        ["ARCA", "6", "1009"],
        ["DARK", "1", "1"],
        ["NYSE", "5", "26"],
        [null, "2", "6"],
      ]),
    },
    {
      name: "group by venue, dropping NULL",
      params: {
        rules: ["S5"],
        asks: "The same, leaving out the trades with no venue.",
        build: () => trades.groupBy("venue", { dropNull: true }).agg((r) => ({ n: count(), qty: r.qty.sum() })).sortBy("venue"),
        waits: null,
        why: "`dropNull` removes the NULL group and nothing else.",
      },
      expected: rows(["venue", "n", "qty"], [
        ["ARCA", "6", "1009"],
        ["DARK", "1", "1"],
        ["NYSE", "5", "26"],
      ]),
    },
    {
      name: "missing values",
      params: {
        rules: ["S3", "S11"],
        asks: "Per symbol: rows, fees that are present, their sum and mean, and how many venues.",
        build: () =>
          trades
            .groupBy("symbol")
            .agg((r) => ({ rows: count(), fees: r.fee.count(), fee_sum: r.fee.sum(), fee_mean: r.fee.mean(), venues: r.venue.nunique() }))
            .sortBy("symbol"),
        waits: null,
        why: "SPY has nine rows and seven fees: two are NULL and are skipped, one is NaN and is counted, and it makes the sum and the mean NaN (S3). QQQ: 1.5 + 0.25 + 2 = 3.75 over three fees. A NULL venue is not a distinct value (S11). Every fee is a binary fraction, so the float sums are exact in any order.",
      },
      expected: rows(["symbol", "rows", "fees", "fee_sum", "fee_mean", "venues"], [
        ["QQQ", "5", "3", "3.75", "1.25", "2"],
        ["SPY", "9", "7", "NaN", "NaN", "3"],
      ]),
    },
    {
      name: "no rows",
      params: {
        rules: ["S4", "L9"],
        asks: "Every reduction over trades of more than 100 000, of which there are none.",
        build: () =>
          trades
            .filter((r) => r.qty.gt(100000))
            .agg((r) => ({ n: count(), fees: r.fee.count(), venues: r.venue.nunique(), qty: r.qty.sum(), notional: r.price.sum(), fee_mean: r.fee.mean(), lo: r.price.min(), hi: r.qty.max(), mid: r.qty.median() })),
        waits: null,
        under: [{ aggregate_functions_null_for_empty: 0 }, { aggregate_functions_null_for_empty: 1 }],
        why: "Counts and sums of nothing are 0, a decimal sum at its own scale, and everything else is NULL, under both values of the setting that changes what the server answers (S4).",
      },
      expected: rows(["n", "fees", "venues", "qty", "notional", "fee_mean", "lo", "hi", "mid"], [["0", "0", "0", "0", "0.0000", null, null, null, null]]),
    },
    {
      name: "an empty group",
      params: {
        rules: ["S4", "L9"],
        asks: "Per symbol: the trades at DARK, their quantity and their highest price.",
        build: () =>
          trades
            .groupBy("symbol")
            .agg((r) => ({ dark: count().where(r.venue.eq("DARK")), dark_qty: r.qty.sum().where(r.venue.eq("DARK")), dark_top: r.price.max().where(r.venue.eq("DARK")) }))
            .sortBy("symbol"),
        waits: null,
        under: [{ aggregate_functions_null_for_empty: 0 }, { aggregate_functions_null_for_empty: 1 }],
        why: "QQQ has rows and none at DARK: its group is there, with 0, 0 and NULL (S4). A NULL venue is not DARK.",
      },
      expected: rows(["symbol", "dark", "dark_qty", "dark_top"], [
        ["QQQ", "0", "0", null],
        ["SPY", "1", "1", "100.0800"],
      ]),
    },
    {
      name: "sort, NULLs last",
      params: {
        rules: ["S2"],
        asks: "Every trade by venue, descending, and by name within a venue.",
        build: () => trades.select("name", "venue").sortBy({ by: "venue", dir: "desc" }, "name"),
        waits: null,
        why: "NULL venues come last in a descending sort too (S2). Venue alone is not a total order: the name breaks its ties.",
      },
      expected: rows(["name", "venue"], [
        ["big_seq", "NYSE"],
        ["near_tolerance", "NYSE"],
        ["other_symbol", "NYSE"],
        ["peer", "NYSE"],
        ["plain", "NYSE"],
        ["dup_quote", "DARK"],
        ["before_first_quote", "ARCA"],
        ["exact", "ARCA"],
        ["exact_first", "ARCA"],
        ["late", "ARCA"],
        ["stale", "ARCA"],
        ["sub_ms_after", "ARCA"],
        ["null_venue", null],
        ["sub_ms_before", null],
      ]),
    },
    {
      name: "exact statistics",
      params: {
        rules: ["S11"],
        asks: "Per side: trades, the median and lower quartile of quantity, and how many venues.",
        build: () =>
          trades
            .groupBy("side")
            .agg((r) => ({ n: count(), median_qty: r.qty.median(), q25: r.qty.quantile(0.25), venues: r.venue.nunique() }))
            .sortBy("side"),
        waits: null,
        why: "BUY quantities in order are 0 1 1 4 5 6 8 10: the median of eight is (4 + 5) / 2 = 4.5, and the quartile sits at position 1.75, between 1 and 1. SELL: -8 2 2 3 7 1001, median (2 + 3) / 2 = 2.5, quartile at position 1.25 between 2 and 2. R-7 interpolation, exact (S11). BUY venues are NYSE, DARK and ARCA; the NULL one is not counted.",
      },
      expected: rows(["side", "n", "median_qty", "q25", "venues"], [
        ["BUY", "8", "4.5", "1", "3"],
        ["SELL", "6", "2.5", "2", "2"],
      ]),
    },
    {
      name: "a half-open range, to the nanosecond",
      params: {
        rules: ["S15"],
        asks: "The SPY trades from +1 s up to, and not at, +2.000000501 s.",
        build: () =>
          trades
            .filter((r) => [r.symbol.eq("SPY"), r.ts.inRange("2026-10-05T14:30:01Z", "2026-10-05T14:30:02.000000501Z")])
            .select("name")
            .sortBy("name"),
        waits: null,
        why: "`exact` and `peer` are at the lower bound and are in. `sub_ms_after` is at the upper bound and is out; `sub_ms_before`, two nanoseconds earlier, is in (S15). At millisecond precision the last two could not be told apart.",
      },
      expected: rows(["name"], [["exact"], ["peer"], ["sub_ms_before"]]),
    },
    {
      name: "time order, with its tie-break",
      params: {
        rules: ["S1", "L5"],
        asks: "The SPY trades in time order, the sequence number breaking ties.",
        build: () => trades.filter((r) => r.symbol.eq("SPY")).select("name", "ts", "seq").sortBy("ts", "seq"),
        waits: null,
        why: "`exact` and `peer` share a time and `seq` orders them. The two trades a nanosecond either side of +2.0000005 s keep their order, and every tick arrives as written (L5).",
      },
      expected: rows(["name", "ts", "seq"], [
        ["plain", "1791210600500000000", "101"],
        ["exact", "1791210601000000000", "102"],
        ["peer", "1791210601000000000", "103"],
        ["sub_ms_before", "1791210602000000499", "104"],
        ["sub_ms_after", "1791210602000000501", "105"],
        ["big_seq", "1791210603200000000", "106"],
        ["dup_quote", "1791210604100000000", "107"],
        ["near_tolerance", "1791210605999999999", "108"],
        ["stale", "1791210606000000001", "109"],
      ]),
    },
    {
      name: "integer arithmetic",
      params: {
        rules: ["S14", "S24"],
        asks: "For each SPY trade: its quantity, twice it, its negation, its size, and half of it.",
        build: () =>
          trades
            .filter((r) => r.symbol.eq("SPY"))
            .select((r) => ({ name: r.name, qty: r.qty, twice: r.qty.add(r.qty), negated: r.qty.neg(), size: r.qty.abs(), half: r.qty.div(2) }))
            .sortBy("name"),
        waits: null,
        under: [{}, { sql_compatible_division_for_integers: 0 }, { sql_compatible_division_for_integers: 1 }],
        why: "`/` is true division: 1 / 2 is 0.5 and 3 / 2 is 1.5, whatever the session says of integers (S14). The negative and the zero quantity go through every operator.",
      },
      expected: rows(["name", "qty", "twice", "negated", "size", "half"], [
        ["big_seq", "2", "4", "-2", "2", "1"],
        ["dup_quote", "1", "2", "-1", "1", "0.5"],
        ["exact", "3", "6", "-3", "3", "1.5"],
        ["near_tolerance", "4", "8", "-4", "4", "2"],
        ["peer", "5", "10", "-5", "5", "2.5"],
        ["plain", "8", "16", "-8", "8", "4"],
        ["stale", "2", "4", "-2", "2", "1"],
        ["sub_ms_after", "-8", "-16", "8", "8", "-4"],
        ["sub_ms_before", "0", "0", "0", "0", "0"],
      ]),
    },
    {
      name: "a sequence above 2^53",
      params: {
        rules: ["L5", "S23"],
        asks: "The quote whose sequence is 9007199254740993.",
        build: () => quotes.filter((r) => r.seq.eq(9007199254740993n)).select("symbol", "seq", "bid"),
        waits: null,
        why: "2^53 + 1. Through a double it is 2^53, and the filter would find the other quote of that time, whose bid is 100.0500, or both (L5).",
      },
      expected: rows(["symbol", "seq", "bid"], [["SPY", "9007199254740993", "100.0400"]]),
    },
    {
      name: "sequences, exactly",
      params: {
        rules: ["L5", "S11"],
        asks: "The highest quote sequence, and how many distinct ones there are.",
        build: () => quotes.agg((r) => ({ top: r.seq.max(), distinct: r.seq.nunique(), rows: count() })),
        waits: null,
        why: "The sequences are 1 2 3 4 7 7, 2^53 and 2^53 + 1 for SPY and 1 2 for QQQ: seven distinct values in ten rows. Six, if the two above 2^53 were read as doubles.",
      },
      expected: rows(["top", "distinct", "rows"], [["9007199254740993", "7", "10"]]),
    },
    {
      name: "decimal sums",
      params: {
        rules: ["S13", "L5"],
        asks: "Per symbol: the sum of prices, the lowest and the highest.",
        build: () => trades.groupBy("symbol").agg((r) => ({ total: r.price.sum(), lo: r.price.min(), hi: r.price.max() })).sortBy("symbol"),
        waits: null,
        why: "Decimal sums are exact (S13): nine SPY prices are 900 and 0.01 + 0.02 + 0.03 + 0.03 + 0.01 + 0.05 + 0.08 + 0.09 + 0.10 = 0.42. Five QQQ prices are 250 and 0.01 + 0.01 + 0.10 = 0.12. Each keeps its four places.",
      },
      expected: rows(["symbol", "total", "lo", "hi"], [
        ["QQQ", "250.1200", "50.0000", "50.1000"],
        ["SPY", "900.4200", "100.0100", "100.1000"],
      ]),
    },
    {
      name: "the sides, counted",
      params: {
        rules: ["S25"],
        asks: "Each side with its number of trades, most frequent first.",
        build: () => trades.valueCounts("side"),
        waits: null,
        why: "A value list is an ordinary plan (spec §4.4).",
      },
      expected: rows(["value", "count"], [
        ["BUY", "8"],
        ["SELL", "6"],
      ]),
    },
    {
      name: "the venues, listed",
      params: {
        rules: ["S5", "S2"],
        asks: "Each venue once, in order, with no counts.",
        build: () => trades.distinctValues("venue"),
        waits: null,
        why: "NULL is a value of the list, and is last.",
      },
      expected: rows(["value"], [["ARCA"], ["DARK"], ["NYSE"], [null]]),
    },

    // ---- stated by the spec, and waiting for a verb ---------------------------
    {
      name: "as-of join, exact matches allowed",
      params: {
        rules: ["S20", "S8", "S9", "S10", "L9"],
        asks: "For each trade, the latest quote of its symbol at or before it, if that quote is no more than 2 s old.",
        build: () =>
          trades
            .asofJoin(quotes, { on: "symbol", time: ["ts", "ts"], tolerance: "2s", tieBreak: "seq" })
            .select("name", "ts_right", "seq_right", "bid", "ask")
            .sortBy("name"),
        waits: { lowering: "asofJoin()" },
        under: [{ join_use_nulls: 0 }, { join_use_nulls: 1 }],
        why: "The 12 named trades each get one quote and the 2 boundary exclusions get NULLs, under both values of `join_use_nulls` (S8). `exact`, `peer` and `sub_ms_before` get sequence 3 of +1.0 s and not sequence 2 (S20). `sub_ms_after` gets the one-sided quote whole, its NULL ask included (S10). `big_seq` gets sequence 2^53 + 1, the lower bid. `dup_quote` and `near_tolerance` get the greater of the two duplicate rows (S10). `exact_first` gets the quote at its own time. The quote's time and sequence take the suffix, and both times stay (S9).",
        chose: [
          "Of two right rows with one (symbol, time, sequence), the one that is greater in every column is taken. S10 says the selected columns are appended as a last tie-break and that the pick is an argMax; it does not say in which column order. The two rows are ordered the same way in every column, so the order cannot matter here.",
          "A quote exactly 2 s old is in neither table: the spec does not say whether `tolerance` is inclusive. `near_tolerance` and `stale` are one tick either side.",
          "S8 in LAWS.md says a right column is NULL exactly when no right row matched. `sub_ms_after` is matched and its ask is NULL because the quote's ask is NULL, as S10 requires.",
        ],
      },
      expected: rows(["name", "ts_right", "seq_right", "bid", "ask"], [
        ["before_first_quote", null, null, null, null],
        ["big_seq", "1791210603000000000", "9007199254740993", "100.0400", "100.0600"],
        ["dup_quote", "1791210604000000000", "7", "100.0700", "100.0900"],
        ["exact", "1791210601000000000", "3", "100.0200", "100.0400"],
        ["exact_first", "1791210600500000000", "1", "50.0000", "50.0100"],
        ["late", "1791210610000000000", "2", "50.1000", "50.1100"],
        ["near_tolerance", "1791210604000000000", "7", "100.0700", "100.0900"],
        ["null_venue", "1791210600500000000", "1", "50.0000", "50.0100"],
        ["other_symbol", "1791210600500000000", "1", "50.0000", "50.0100"],
        ["peer", "1791210601000000000", "3", "100.0200", "100.0400"],
        ["plain", "1791210600000000000", "1", "100.0000", "100.0200"],
        ["stale", null, null, null, null],
        ["sub_ms_after", "1791210602000000500", "4", "100.0300", null],
        ["sub_ms_before", "1791210601000000000", "3", "100.0200", "100.0400"],
      ]),
    },
    {
      name: "as-of join, strictly before",
      params: {
        rules: ["S20", "S8", "L9"],
        asks: "The same, with a quote at the trade's own time not allowed.",
        build: () =>
          trades
            .asofJoin(quotes, { on: "symbol", time: ["ts", "ts"], tolerance: "2s", tieBreak: "seq", allowExact: false })
            .select("name", "ts_right", "seq_right", "bid", "ask")
            .sortBy("name"),
        waits: { lowering: "asofJoin()" },
        under: [{ join_use_nulls: 0 }, { join_use_nulls: 1 }],
        why: "Three rows differ from the case before. `exact` and `peer` fall back to the quote of +0 s, which is 1 s old. `exact_first` has no earlier quote and is unmatched. Every other trade is strictly after its quote already.",
      },
      expected: rows(["name", "ts_right", "seq_right", "bid", "ask"], [
        ["before_first_quote", null, null, null, null],
        ["big_seq", "1791210603000000000", "9007199254740993", "100.0400", "100.0600"],
        ["dup_quote", "1791210604000000000", "7", "100.0700", "100.0900"],
        ["exact", "1791210600000000000", "1", "100.0000", "100.0200"],
        ["exact_first", null, null, null, null],
        ["late", "1791210610000000000", "2", "50.1000", "50.1100"],
        ["near_tolerance", "1791210604000000000", "7", "100.0700", "100.0900"],
        ["null_venue", "1791210600500000000", "1", "50.0000", "50.0100"],
        ["other_symbol", "1791210600500000000", "1", "50.0000", "50.0100"],
        ["peer", "1791210600000000000", "1", "100.0000", "100.0200"],
        ["plain", "1791210600000000000", "1", "100.0000", "100.0200"],
        ["stale", null, null, null, null],
        ["sub_ms_after", "1791210602000000500", "4", "100.0300", null],
        ["sub_ms_before", "1791210601000000000", "3", "100.0200", "100.0400"],
      ]),
    },
    {
      name: "as-of join, matched trades only",
      params: {
        rules: ["S20", "L9"],
        asks: "The trades that have a quote no more than 2 s old, with its bid.",
        build: () =>
          trades
            .asofJoin(quotes, { on: "symbol", time: ["ts", "ts"], how: "inner", tolerance: "2s", tieBreak: "seq" })
            .select("name", "bid")
            .sortBy("name"),
        waits: { lowering: "asofJoin()" },
        under: [{ join_use_nulls: 0 }, { join_use_nulls: 1 }],
        why: "The 12 named trades, and neither boundary exclusion: `tolerance` removes `stale` after the latest quote is chosen, and `before_first_quote` never had one.",
      },
      expected: rows(["name", "bid"], [
        ["big_seq", "100.0400"],
        ["dup_quote", "100.0700"],
        ["exact", "100.0200"],
        ["exact_first", "50.0000"],
        ["late", "50.1000"],
        ["near_tolerance", "100.0700"],
        ["null_venue", "50.0000"],
        ["other_symbol", "50.0000"],
        ["peer", "100.0200"],
        ["plain", "100.0000"],
        ["sub_ms_after", "100.0300"],
        ["sub_ms_before", "100.0200"],
      ]),
    },
    {
      name: "the latest quote of each symbol",
      params: {
        rules: ["S10"],
        asks: "For each symbol, its last quote by time and sequence, whole.",
        build: () => quotes.latestBy({ key: "symbol", orderBy: ["ts", "seq"] }).sortBy("symbol"),
        waits: { lowering: "latestBy()" },
        why: "Every column comes from one row (S10). SPY's last time and sequence is held by two rows: the pick is still one of them, whole, and the same one every time.",
        chose: ["Of the two SPY rows with one (symbol, time, sequence), the greater in every column is taken, as in the as-of cases."],
      },
      expected: rows(["symbol", "ts", "seq", "bid", "ask"], [
        ["QQQ", "1791210610000000000", "2", "50.1000", "50.1100"],
        ["SPY", "1791210604000000000", "7", "100.0700", "100.0900"],
      ]),
    },
    {
      name: "left join to venues",
      params: {
        rules: ["S6", "S8", "S9", "L9"],
        asks: "Each trade with the country and the fee of its venue.",
        build: () => trades.join(venues, { on: "venue", how: "left" }).select("name", "venue", "country", "fee", "fee_right").sortBy("name"),
        waits: { lowering: "join()" },
        under: [{ join_use_nulls: 0 }, { join_use_nulls: 1 }],
        why: "The two trades with a NULL venue match nothing, and not the NULL row of venues (S6). `dup_quote` is at DARK, which venues does not have. In all three the right columns are NULL, under both values of `join_use_nulls`, and not an empty string or 0 (S8). The key appears once, and the venue's `fee` takes the suffix (S9). A trade's own NULL or NaN fee is untouched.",
      },
      expected: rows(["name", "venue", "country", "fee", "fee_right"], [
        ["before_first_quote", "ARCA", "US", null, "0.5"],
        ["big_seq", "NYSE", "US", "0.125", "0.25"],
        ["dup_quote", "DARK", null, null, null],
        ["exact", "ARCA", "US", null, "0.5"],
        ["exact_first", "ARCA", "US", "1.5", "0.5"],
        ["late", "ARCA", "US", "2", "0.5"],
        ["near_tolerance", "NYSE", "US", "0.5", "0.25"],
        ["null_venue", null, null, "0.25", null],
        ["other_symbol", "NYSE", "US", null, "0.25"],
        ["peer", "NYSE", "US", "0.25", "0.25"],
        ["plain", "NYSE", "US", "0.5", "0.25"],
        ["stale", "ARCA", "US", "0.5", "0.5"],
        ["sub_ms_after", "ARCA", "US", "0.75", "0.5"],
        ["sub_ms_before", null, null, "NaN", null],
      ]),
    },
    {
      name: "decimal quotients",
      params: {
        rules: ["S13"],
        asks: "For each trade, its price divided by its quantity.",
        build: () => trades.select((r) => ({ name: r.name, per_unit: r.price.div(r.qty) })).sortBy("name"),
        waits: { member: "Decimal division (S13)" },
        why: "`plain` is a tie, 12.50125, and rounds away from zero to 12.5013; `sub_ms_after` is the same tie below zero and rounds to -12.5013. `late` is 0.05004995…, just below a tie: 0.0500, where rounding at five places and then at four gives 0.0501. `sub_ms_before` divides by zero and is NULL. `other_symbol` is 7.142857…, 7.1429.",
        chose: ["The quotient of a Decimal(18, 4) and an integer is taken to have the decimal's scale, four places. S13 says the declared scale and does not say whose when the divisor is an integer."],
      },
      expected: rows(["name", "per_unit"], [
        ["before_first_quote", "50.0000"],
        ["big_seq", "50.0250"],
        ["dup_quote", "100.0800"],
        ["exact", "33.3400"],
        ["exact_first", "5.0010"],
        ["late", "0.0500"],
        ["near_tolerance", "25.0225"],
        ["null_venue", "8.3350"],
        ["other_symbol", "7.1429"],
        ["peer", "20.0060"],
        ["plain", "12.5013"],
        ["stale", "50.0500"],
        ["sub_ms_after", "-12.5013"],
        ["sub_ms_before", null],
      ]),
    },
    {
      name: "whole division by zero",
      params: {
        rules: ["S14"],
        asks: "For the trade of zero quantity: seven more than its quantity, divided by its quantity, whole and remainder.",
        build: () =>
          trades
            .filter((r) => r.qty.eq(0))
            .select((r) => ({ name: r.name, whole: r.qty.add(7).floordiv(r.qty.widen()), rest: r.qty.add(7).mod(r.qty.widen()) })),
        waits: { lowering: "mod()" },
        why: "A zero divisor gives NULL, never an exception (S14). An integer's `floordiv` and `mod` take a divisor of the dividend's own type, so the `Int32` quantity is widened beside the `Int64` it divides (decision 0037, row 4). Both build their nodes, and the case waits for the lowering of both.",
      },
      expected: rows(["name", "whole", "rest"], [["sub_ms_before", null, null]]),
    },
    {
      name: "one-second buckets",
      params: {
        rules: ["S16"],
        asks: "Per symbol and second: the trades and their total quantity.",
        build: () =>
          trades
            .resample("1s", { on: "ts", by: ["symbol"] })
            .agg((r) => ({ n: count(), qty: r.qty.sum() }))
            .sortBy("symbol", "ts"),
        waits: { lowering: "resample()" },
        why: "A bucket is left-closed, right-open and labelled by its start (S16). `exact`, `peer` and `other_symbol` are on an edge, at +1.0 s, and belong to the bucket that starts there. `near_tolerance`, at +5.999999999 s, is in the bucket of +5 s and `stale`, two nanoseconds later, in that of +6 s. The SPY bucket of +2 s holds 0 and -8.",
        chose: [
          "With no `fill`, a bucket with no rows is absent: QQQ has no rows for +3 s to +9 s. The spec does not say so in as many words.",
          "The bucket label keeps the precision of the column, nanoseconds.",
        ],
      },
      expected: rows(["symbol", "ts", "n", "qty"], [
        ["QQQ", "1791210600000000000", "2", "11"],
        ["QQQ", "1791210601000000000", "1", "7"],
        ["QQQ", "1791210602000000000", "1", "6"],
        ["QQQ", "1791210610000000000", "1", "1001"],
        ["SPY", "1791210600000000000", "1", "8"],
        ["SPY", "1791210601000000000", "2", "8"],
        ["SPY", "1791210602000000000", "2", "-8"],
        ["SPY", "1791210603000000000", "1", "2"],
        ["SPY", "1791210604000000000", "1", "1"],
        ["SPY", "1791210605000000000", "1", "4"],
        ["SPY", "1791210606000000000", "1", "2"],
      ]),
    },
    {
      name: "a rolling quantity",
      params: {
        rules: ["S17"],
        asks: "For each trade, the total quantity of its symbol over the 1.5 s that end with it.",
        build: () => trades.select((r) => ({ name: r.name, rolled: r.qty.sum().roll({ window: "1500ms", on: "ts", by: "symbol" }) })).sortBy("name"),
        waits: { lowering: "roll()" },
        why: "The window is (t - 1.5 s, t] (S17). `exact` and `peer` share a time and each counts the other: 8 + 3 + 5 = 16. `null_venue` is at +2.0 s and `exact_first` at +0.5 s, exactly 1.5 s earlier, is outside: 7 + 6 = 13. `sub_ms_before` and `sub_ms_after` differ by `sub_ms_after`'s own -8. `near_tolerance` stands alone, and `stale` adds it: 4 + 2 = 6.",
      },
      expected: rows(["name", "rolled"], [
        ["before_first_quote", "1"],
        ["big_seq", "-6"],
        ["dup_quote", "3"],
        ["exact", "16"],
        ["exact_first", "11"],
        ["late", "1001"],
        ["near_tolerance", "4"],
        ["null_venue", "13"],
        ["other_symbol", "18"],
        ["peer", "16"],
        ["plain", "8"],
        ["stale", "6"],
        ["sub_ms_after", "0"],
        ["sub_ms_before", "8"],
      ]),
    },
  ],
};
