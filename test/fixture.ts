// The small trade table every engine test reads. Values are chosen so that each
// rule under test has a row that would expose a wrong lowering.
//
// It stays as it is: the engine tests assert against these four rows. The fixtures
// of spec §14 are in fixtures/, and test/fixtures.test.ts checks them.

import { Engine } from "../dogfood/engine.ts";
import { t, tableRef } from "../src/index.ts";

/** The two tables in `database`: what the engine tests read in `market`, and the reference test in a database of its own. */
export function tablesIn(database: string) {
  return { trades: tradesIn(database), wide: wideIn(database) };
}

const tradesIn = (database: string) => tableRef(database, "trades", {
  symbol: t.LowCardinality(t.String),
  side: t.Enum("BUY", "SELL"),
  ts: t.DateTime64(3, "UTC"),
  price: t.Float64,
  qty: t.UInt32,
  fee: t.Nullable(t.Float64),
  venue: t.Nullable(t.String),
});
export const trades = tradesIn("market");

/**
 * Integers of 64 bits and more beside floats, for the conversions of decisions/0026. Row 1 holds the largest value of
 * each unsigned type, the first past each signed range, and powers of two a Float64 holds exactly; row 2 holds the NULLs.
 */
const wideIn = (database: string) => tableRef(database, "wide", {
  k: t.UInt8,
  u64: t.UInt64,
  u64n: t.Nullable(t.UInt64),
  u128: t.UInt128,
  u128n: t.Nullable(t.UInt128),
  i128: t.Int128,
  u256: t.UInt256,
  i256n: t.Nullable(t.Int256),
  f32: t.Float32,
  f64: t.Float64,
  f64n: t.Nullable(t.Float64),
  e: t.UInt128,
  e_n: t.Nullable(t.Int256),
});
export const wide = wideIn("market");

/**
 * An engine with the two tables loaded in `database`. Each file that loads them uses a database of its own: a cell of the
 * conformance matrix runs its files at once on one server (tools/conformance.ts).
 */
export function engine(database = "market"): Engine {
  const db = new Engine();
  db.create(database);
  db.exec(`CREATE TABLE ${database}.trades (
    symbol LowCardinality(String), side Enum8('BUY' = 1, 'SELL' = 2), ts DateTime64(3, 'UTC'),
    price Float64, qty UInt32, fee Nullable(Float64), venue Nullable(String)) ENGINE = Memory`);
  db.exec(`INSERT INTO ${database}.trades VALUES
    ('SPY', 'BUY',  '2026-10-05 14:30:00.000', 10, 5, NULL, 'NYSE'),
    ('SPY', 'SELL', '2026-10-05 14:31:00.000', 20, 1, 0.5,  'ARCA'),
    ('QQQ', 'BUY',  '2026-10-05 14:32:00.000', 30, 2, NULL, NULL),
    ('QQQ', 'BUY',  '2026-10-05 14:33:00.500', 40, 3, 0.25, NULL)`);
  db.exec(`CREATE TABLE ${database}.wide (
    k UInt8, u64 UInt64, u64n Nullable(UInt64), u128 UInt128, u128n Nullable(UInt128), i128 Int128, u256 UInt256, i256n Nullable(Int256),
    f32 Float32, f64 Float64, f64n Nullable(Float64), e UInt128, e_n Nullable(Int256)) ENGINE = Memory`);
  // u64 and u128 are 2^64 - 1 and 2^128 - 1, u64n and u128n are 2^63 and 2^127, i128 is 2^100 and u256 is 2^200.
  db.exec(`INSERT INTO ${database}.wide VALUES
    (1, 18446744073709551615, 9223372036854775808, 340282366920938463463374607431768211455, 170141183460469231731687303715884105728,
     1267650600228229401496703205376, 1606938044258990275541962092341162602522202993782792835301376, -3, 0.5, 2.5, 1.5, 3, 2),
    (2, 0, NULL, 1, NULL, -7, 10, NULL, -2, 0.25, NULL, 2, NULL)`);
  return db;
}
