// The small trade table every engine test reads. Values are chosen so that each
// rule under test has a row that would expose a wrong lowering.
//
// It stays as it is: the engine tests assert against these four rows. The fixtures
// of spec §14 are in fixtures/, and test/fixtures.test.ts checks them.

import { Engine } from "../dogfood/engine.ts";
import { t, tableRef } from "../src/index.ts";

export const trades = tableRef("market", "trades", {
  symbol: t.LowCardinality(t.String),
  side: t.Enum("BUY", "SELL"),
  ts: t.DateTime64(3, "UTC"),
  price: t.Float64,
  qty: t.UInt32,
  fee: t.Nullable(t.Float64),
  venue: t.Nullable(t.String),
});

export function engine(): Engine {
  const db = new Engine();
  db.create("market");
  db.exec(`CREATE TABLE market.trades (
    symbol LowCardinality(String), side Enum8('BUY' = 1, 'SELL' = 2), ts DateTime64(3, 'UTC'),
    price Float64, qty UInt32, fee Nullable(Float64), venue Nullable(String)) ENGINE = Memory`);
  db.exec(`INSERT INTO market.trades VALUES
    ('SPY', 'BUY',  '2026-10-05 14:30:00.000', 10, 5, NULL, 'NYSE'),
    ('SPY', 'SELL', '2026-10-05 14:31:00.000', 20, 1, 0.5,  'ARCA'),
    ('QQQ', 'BUY',  '2026-10-05 14:32:00.000', 30, 2, NULL, NULL),
    ('QQQ', 'BUY',  '2026-10-05 14:33:00.500', 40, 3, 0.25, NULL)`);
  return db;
}
