// Offline runnable example: Cryptographic Analytical Receipts (@chdf/chdf/receipt, ADR 0256)
// and Role-Aware Incrementalization / Feldera DBSP SQL (@chdf/chdf/seal, ADR 0257).
//
// Zero runtime dependencies, zero network access, zero ClickHouse server required.

import { count, t, tableRef } from "@chdf/chdf";
import {
  createReceiptLedger,
  verifyReceiptChain,
  verifyReceiptChainAsync,
} from "@chdf/chdf/receipt";
import { emitFelderaSql, planIncrementalization } from "@chdf/chdf/seal";

// 1. Define typed tables with an event-time clock role for automatic LATENESS inference.
const trades = tableRef("trading", "trades", {
  symbol: t.String,
  ts: t.DateTime64(3, "UTC"),
  price: t.Float64,
  qty: t.UInt32,
}).withRoles({ eventTime: "ts" });

const refPrices = tableRef("trading", "ref_prices", {
  symbol: t.String,
  ref_price: t.Float64,
});

// Simple single-source aggregation -> ClickHouse incremental AggregatingMergeTree MV.
const hourlyVolume = trades
  .groupBy("symbol")
  .agg((r) => ({ trades: count(), qty: r.qty.sum() }));

// Stateful join -> Feldera/DBSP ANSI/Calcite materialized view with LATENESS.
const livePnl = trades
  .leftJoin(refPrices, { on: "symbol" })
  .groupBy("symbol")
  .agg((r) => ({
    trades: count(),
    notional: r.price.mul(r.qty).sum(),
    last_ref: r.ref_price.max(),
  }));

const chPlan = planIncrementalization(hourlyVolume, {
  database: "trading",
  tableName: "hourly_volume_state",
  viewName: "hourly_volume_mv",
});
const dbspPlan = planIncrementalization(livePnl, {
  viewName: "live_pnl",
  lateness: "5 MINUTE",
});
const feldera = emitFelderaSql(livePnl, {
  viewName: "live_pnl",
  lateness: "5 MINUTE",
  connectors: {
    "trading.trades": {
      name: "kafka_input",
      config: { topic: "trades" },
    },
  },
});

console.log(`Simple agg route: ${chPlan.route}`);
console.log(`Stateful join route: ${dbspPlan.route} (inferred lateness: ${dbspPlan.inferredLateness.intervalSql})`);
console.log(`Feldera DDL preview:\n${feldera.sql}\n`);

// 2. Hash-chained HMAC-SHA256 receipts (synchronous, L10-pure with explicit issuedAt).
const hmacKey = "example-hmac-secret-do-not-use-in-prod";
const hmacLedger = createReceiptLedger({ algorithm: "hmac-sha256", key: hmacKey, keyId: "demo-hmac-1" });
hmacLedger.append({
  decision: "ALLOW",
  tool: "query_semantic_model",
  issuedAt: "2027-01-01T00:00:00.000Z",
  payload: { route: chPlan.route, planHash: chPlan.planHash },
});
hmacLedger.append({
  decision: "REFUSE",
  tool: "run_sealed_query",
  issuedAt: "2027-01-01T00:01:00.000Z",
  payload: { reason: "POLICY_MAX_SCAN_ROWS" },
});
const hmacCheck = verifyReceiptChain(hmacLedger.list(), {
  key: hmacKey,
  keyId: "demo-hmac-1",
  requireSignature: true,
  requireMonotonicTime: true,
});
console.log(`HMAC receipt chain ok=${String(hmacCheck.ok)} count=${hmacCheck.count} ndjsonLines=${hmacLedger.toNdjson().trimEnd().split("\n").filter(Boolean).length}`);

// 3. Asymmetric WebCrypto Ed25519 receipt chain (zero Node crypto imports).
const kp = (await globalThis.crypto.subtle.generateKey(
  { name: "Ed25519" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const edLedger = createReceiptLedger({
  algorithm: "ed25519",
  privateKey: kp.privateKey,
  publicKey: kp.publicKey,
  keyId: "demo-ed25519-1",
});
await edLedger.appendAsync({
  decision: "ALLOW",
  tool: "chdf_app_drilldown",
  issuedAt: "2027-01-01T00:02:00.000Z",
  payload: { route: dbspPlan.route, viewName: feldera.viewName },
});
const edCheck = await verifyReceiptChainAsync(edLedger.list(), {
  publicKey: kp.publicKey,
  keyId: "demo-ed25519-1",
  requireSignature: true,
});
console.log(`Ed25519 receipt chain ok=${String(edCheck.ok)} head=${edCheck.headHash.slice(0, 12)}...`);
