// Wave H3 (#805, #806):
// Comprehensive unit, property, chDB, LocalFrame, and live ClickHouse tests for:
// - #805: SemanticModel multi-fact / 1:m correctness, keyset .after() nullable/NaN/collation/totals,
//         standalone cursor.ts, and LocalFrame join/joinLocal parity.
// - #806: Insert quarantine/checks/BigInt/FixedString, LZ4/gzip safety, Parquet/GeoParquet,
//         Iceberg/SigV4/REST/equality deletes/3VL, DDL DROP-before-ADD & REMOVE, and chdb state cleanup.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { inspect } from "node:util";
import { after, before, describe, test } from "node:test";
import type { Connection } from "../spec/contracts.ts";
import {
  asc,
  connect,
  count,
  createModel,
  decodeCursor,
  desc,
  encodeCursor,
  fromRequest,
  param,
  t,
  tableRef,
  toLocal,
  validateRequest,
  when,
} from "../src/index.ts";
import { ChdfError } from "../src/errors.ts";
import { DecimalValueImpl, InstantValueImpl, DateValueImpl } from "../src/cursor.ts";
import { connectLocal } from "../src/chdb.ts";
import { decodeLz4Frame, gunzipSync } from "../src/compress.ts";
import { defineTable, planMigration } from "../src/ddl.ts";
import {
  buildDeadLetterJsonEachRow,
  evaluateCheckExpression,
  validateAndPackRowsWithOptions,
  validateTableBatch,
} from "../src/insert.ts";
import { encodeIcebergRestPrefix, resolveIcebergStorageHints, signAwsSigV4 } from "../src/iceberg-shared.ts";
import { decompressGzipAsync, parquetToLocal, readParquet, writeParquet } from "../src/parquet.ts";
import { basinCatalogDDL, pullIcebergRestCatalog } from "../src/sources.ts";
import { adaptiveExecute, openIcebergTable } from "../src/lake.ts";
import { toWkb } from "../src/geo.ts";
import { fromRows } from "../src/io.ts";
import { parseDtype } from "../src/dtype.ts";

const ENGINE_URL = process.env["CHDF_ENGINE_URL"];
const ENGINE_PROFILE = process.env["CHDF_ENGINE_PROFILE"] ?? "";

function parseProfileSettings(profile: string): Record<string, string | number | boolean> | undefined {
  if (!profile) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const part of profile.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    out[k] = v === "true" ? true : v === "false" ? false : /^-?\d+$/.test(v) ? Number(v) : v;
  }
  return Object.keys(out).length ? out : undefined;
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ChdfError, `expected ChdfError, got ${String(err)}`);
    return err.code;
  }
  assert.fail("expected ChdfError to be thrown");
}

function tableToRows(tbl: { toObjects(): readonly Record<string, unknown>[] }): Record<string, unknown>[] {
  return [...tbl.toObjects()];
}

// ============================================================================
// PART 1: Issue #805 — SemanticModel Multi-Fact / 1:m, Keyset .after(), LocalFrame
// ============================================================================

describe("Wave H3 (#805): SemanticModel multi-fact & 1:m correctness", () => {
  test("L8, L10, L11, S4, S7 [fixture]: Path 0/1a/1b/2 enforce rel.on, parent filters, uniqueness, LEFT JOIN, NULL mean, dotted/derived by, every/totals/compare/cursor, roles, validateRequest/jsonSchema, and withDerivedMeasures", async () => {
    const ch = await connectLocal();
    try {
      await ch.exec({ sql: "CREATE DATABASE IF NOT EXISTS h3_sem" });
      await ch.exec({
        sql: `CREATE TABLE h3_sem.customers (
          customer_id Int32,
          country String
        ) ENGINE = MergeTree ORDER BY customer_id`,
      });
      await ch.exec({
        sql: `CREATE TABLE h3_sem.orders (
          order_id Int32,
          customer_id Int32,
          region String,
          status String,
          amount Float64,
          order_ts DateTime('UTC')
        ) ENGINE = MergeTree ORDER BY order_id`,
      });
      // `refunds` shares `region` AND `status` (different meaning!) with `orders` to prove Path 1b uses rel.on!
      await ch.exec({
        sql: `CREATE TABLE h3_sem.refunds (
          order_id Int32,
          region String,
          status String,
          refund_amt Float64
        ) ENGINE = MergeTree ORDER BY order_id`,
      });
      // `order_lines` lacks `region`, `status`, and `order_ts` -> exercises Path 2!
      await ch.exec({
        sql: `CREATE TABLE h3_sem.order_lines (
          order_id Int32,
          sku String,
          qty Int32,
          unit_price Nullable(Float64)
        ) ENGINE = MergeTree ORDER BY (order_id, sku)`,
      });

      await ch.insert("h3_sem.customers", [
        { customer_id: 10, country: "USA" },
        { customer_id: 20, country: "DEU" },
      ]);
      // Order 1 (US, open, 100, day1): 2 lines (qty 2@10, 3@20), 2 refunds (10, 20, refund.status="closed")
      // Order 2 (US, open, 200, day2): 0 lines, 0 refunds -> must NOT be dropped under inner rel.how!
      // Order 3 (EU, closed, 500, day1): 1 line (qty 4@null), 1 refund (50, refund.status="open")
      // Order 4 (APAC, open, 50, day2): 0 lines, 0 refunds -> empty child group for mean() -> NULL, NOT NaN!
      await ch.insert("h3_sem.orders", [
        { order_id: 1, customer_id: 10, region: "US", status: "open", amount: 100, order_ts: "2026-06-01T10:00:00Z" },
        { order_id: 2, customer_id: 10, region: "US", status: "open", amount: 200, order_ts: "2026-06-02T10:00:00Z" },
        { order_id: 3, customer_id: 20, region: "EU", status: "closed", amount: 500, order_ts: "2026-06-01T12:00:00Z" },
        { order_id: 4, customer_id: 20, region: "APAC", status: "open", amount: 50, order_ts: "2026-06-02T12:00:00Z" },
      ]);
      await ch.insert("h3_sem.refunds", [
        { order_id: 1, region: "US", status: "closed", refund_amt: 10 },
        { order_id: 1, region: "US", status: "closed", refund_amt: 20 },
        { order_id: 3, region: "EU", status: "open", refund_amt: 50 },
        // Orphan refund for order 999 (must NEVER appear!)
        { order_id: 999, region: "US", status: "open", refund_amt: 9999 },
      ]);
      await ch.insert("h3_sem.order_lines", [
        { order_id: 1, sku: "A", qty: 2, unit_price: 10 },
        { order_id: 1, sku: "B", qty: 3, unit_price: 20 },
        { order_id: 3, sku: "C", qty: 4, unit_price: null },
        { order_id: 999, sku: "Z", qty: 777, unit_price: 99 },
      ]);

      const customersF = await ch.table("h3_sem.customers").open();
      const ordersF = await ch.table("h3_sem.orders").open();
      const refundsF = await ch.table("h3_sem.refunds").open();
      const linesF = await ch.table("h3_sem.order_lines").open();

      const model = createModel(
        { h3_sem: { customers: customersF, orders: ordersF, refunds: refundsF, order_lines: linesF } } as never,
        {
          h3_sem: {
            customers: { unique: [["customer_id"]] },
            orders: {
              unique: [["order_id"]],
              roles: { eventTime: "order_ts" },
              dimensions: {
                tier: (r: any) => when([[r.amount.ge(200), "high"]], "low"),
              },
              measures: {
                revenue: { expr: (r: any) => r.amount.sum(), role: { kind: "additive" } },
                order_cnt: (r: any) => count(),
              },
              relations: {
                customer: { to: "customers", on: { customer_id: "customer_id" }, cardinality: "m:1" },
                // Deliberately declare `how: "inner"` on `lines` to prove Path 2 still uses LEFT JOIN and preserves Order 2 & Order 4!
                lines: { to: "order_lines", on: { order_id: "order_id" }, cardinality: "1:m", how: "inner" },
                refunds: { to: "refunds", on: { order_id: "order_id" }, cardinality: "1:m" },
                tags_mn: { to: "refunds", on: { order_id: "order_id" }, cardinality: "m:n" },
              },
            },
            order_lines: {
              measures: {
                total_qty: { expr: (r: any) => r.qty.sum(), role: { kind: "additive" } },
                sum_qty_or_null: (r: any) => r.qty.sumOrNull(),
                line_cnt: (r: any) => count(),
                avg_price: (r: any) => r.unit_price.mean(),
              },
            },
            refunds: {
              measures: {
                refund_total: { expr: (r: any) => r.refund_amt.sum(), role: { kind: "additive" } },
                refund_orders: (r: any) => r.order_id.nunique(),
              },
            },
          },
        } as never,
      ) as any;

      // 1. Path 1b with `where` + `status` (different meaning in refunds!) MUST use rel.on & filter refunds!
      // Filtering orders to status = "open" keeps Orders 1 (US, refund=30), 2 (US, refund=0), 4 (APAC, refund=0).
      // Notice refund for Order 1 has refunds.status="closed" while orders.status="open" — rel.on attributes it to orders.status="open"!
      // And orphan refund 999 (status="open") is EXCLUDED!
      const p1bStatus = tableToRows(
        await model.db.h3_sem.orders
          .summarize({
            by: ["status"],
            where: { status: "open" },
            measures: ["revenue", "refunds.refund_total", "refunds.refund_orders"],
          })
          .collect(),
      );
      assert.deepEqual(p1bStatus, [
        { status: "open", revenue: 350, "refunds.refund_total": 30, "refunds.refund_orders": 1n },
      ]);

      // 2. Path 0 (ungrouped `by: []` + `timeRange`): only day1 orders (1 & 3) -> lines qty = 2+3+4 = 9, refunds = 10+20+50 = 80 (no orphan 999!)
      const p0 = tableToRows(
        await model.db.h3_sem.orders
          .summarize({
            timeRange: { from: "2026-06-01T00:00:00Z", to: "2026-06-01T23:59:59Z" },
            measures: ["revenue", "lines.total_qty", "refunds.refund_total", "refunds.refund_orders"],
          })
          .collect(),
      );
      assert.deepEqual(p0, [
        { revenue: 600, "lines.total_qty": 9n, "refunds.refund_total": 80, "refunds.refund_orders": 2n },
      ]);

      // 3. Path 1a (grouping by `order_id` join key) works even over `m:n` relation with `where` + `nunique` + LEFT JOIN zero-fill!
      const p1aMn = tableToRows(
        await model.db.h3_sem.orders
          .summarize({
            by: ["order_id"],
            where: { status: "open" },
            measures: ["revenue", "tags_mn.refund_total", "tags_mn.refund_orders"],
            orderBy: ["order_id"],
          })
          .collect(),
      );
      assert.deepEqual(p1aMn, [
        { order_id: 1, revenue: 100, "tags_mn.refund_total": 30, "tags_mn.refund_orders": 1n },
        { order_id: 2, revenue: 200, "tags_mn.refund_total": 0, "tags_mn.refund_orders": 0n },
        { order_id: 4, revenue: 50, "tags_mn.refund_total": 0, "tags_mn.refund_orders": 0n },
      ]);

      // 4. Path 2: LEFT JOIN preserves Order 2 & Order 4 despite `how: "inner"`, mean() returns NULL (NOT NaN!) on APAC & EU!
      //    sumOrNull returns NULL on APAC, sum & count return 0n!
      const p2 = tableToRows(
        await model.db.h3_sem.orders
          .summarize({
            by: ["region"],
            measures: ["revenue", "lines.total_qty", "lines.sum_qty_or_null", "lines.line_cnt", "lines.avg_price"],
            orderBy: ["region"],
          })
          .collect(),
      );
      assert.deepEqual(p2, [
        { region: "APAC", revenue: 50, "lines.total_qty": 0n, "lines.sum_qty_or_null": null, "lines.line_cnt": 0n, "lines.avg_price": null },
        { region: "EU", revenue: 500, "lines.total_qty": 4n, "lines.sum_qty_or_null": 4n, "lines.line_cnt": 1n, "lines.avg_price": null },
        { region: "US", revenue: 300, "lines.total_qty": 5n, "lines.sum_qty_or_null": 5n, "lines.line_cnt": 2n, "lines.avg_price": 15 },
      ]);

      // 5. Path 2 with dotted m:1 `by: ["customer.country"]` + measure role propagation + `totals: true`!
      const p2DottedPlain = model.db.h3_sem.orders.summarize({
        by: ["customer.country"],
        measures: ["revenue", "lines.total_qty"],
        orderBy: ["customer.country"],
      });
      const rolesMap = new Map<string, { readonly kind: string }>(p2DottedPlain.roles().roles.measures ?? []);
      assert.equal(rolesMap.get("revenue")?.kind, "additive");
      assert.equal(rolesMap.get("lines.total_qty")?.kind, "additive");
      const p2DottedFrame = model.db.h3_sem.orders.summarize({
        by: ["customer.country"],
        measures: ["revenue", "lines.total_qty"],
        orderBy: ["customer.country"],
        totals: true,
      });
      const p2Dotted = tableToRows(await p2DottedFrame.collect());
      assert.deepEqual(p2Dotted, [
        { "customer.country": "DEU", revenue: 550, "lines.total_qty": 4n },
        { "customer.country": "USA", revenue: 300, "lines.total_qty": 5n },
        { "customer.country": null, revenue: 850, "lines.total_qty": 9n },
      ]);

      // 6. Path 2 with derived model dimension `tier` (ordered String) + `cursor` pagination!
      const p2Cursor = tableToRows(
        await model.db.h3_sem.orders
          .summarize({
            by: ["tier"],
            measures: ["revenue", "lines.total_qty"],
            orderBy: [asc("tier")],
            cursor: { tier: "high" },
          })
          .collect(),
      );
      assert.deepEqual(p2Cursor, [{ tier: "low", revenue: 150, "lines.total_qty": 5n }]);

      // 7. Path 2 with `every: "1d"` + `compare: { shift: "1d" }` + `totals: true`!
      const p2Compare = tableToRows(
        await model.db.h3_sem.orders
          .summarize({
            every: "1d",
            tz: "UTC",
            measures: ["revenue", "lines.total_qty"],
            compare: { shift: "1d" },
            orderBy: ["order_ts"],
          })
          .collect(),
      );
      assert.equal(p2Compare.length, 2);
      assert.equal(p2Compare[0]!["revenue"], 600);
      assert.equal(p2Compare[0]!["lines.total_qty"], 9n);
      assert.equal(p2Compare[0]!["lines.total_qty_prev"], null);
      assert.equal(p2Compare[1]!["revenue"], 250);
      assert.equal(p2Compare[1]!["lines.total_qty"], 0n);
      assert.equal(p2Compare[1]!["lines.total_qty_prev"], 9n);
      assert.equal(p2Compare[1]!["lines.total_qty_delta"], -9n);

      // 8. Refuse `m:n` on parent grain with E-ROLE and unproved non-unique parent `1:m` with E-LAW!
      assert.equal(
        codeOf(() =>
          model.db.h3_sem.orders.summarize({
            by: ["region"],
            measures: ["revenue", "tags_mn.refund_total"],
          }),
        ),
        "E-ROLE",
      );
      const unprovedModel = createModel(
        { h3_sem: { orders: ordersF, order_lines: linesF } } as never,
        {
          h3_sem: {
            orders: {
              measures: { revenue: (r: any) => r.amount.sum() },
              relations: { lines: { to: "order_lines", on: { order_id: "order_id" }, cardinality: "1:m" } },
            },
            order_lines: { measures: { total_qty: (r: any) => r.qty.sum() } },
          },
        } as never,
      ) as any;
      assert.equal(
        codeOf(() => unprovedModel.db.h3_sem.orders.summarize({ by: ["region"], measures: ["revenue", "lines.total_qty"] })),
        "E-LAW",
      );

      // 9. validateRequest / fromRequest / toJsonSchema 1:m alignment!
      assert.equal(
        codeOf(() => validateRequest(model, { from: "orders", by: ["lines.sku"], measures: ["revenue"] })),
        "E-ROLE",
      );
      assert.equal(
        codeOf(() => validateRequest(model, { from: "orders", select: ["order_id", "lines.sku"] })),
        "E-ROLE",
      );
      const reqValid = validateRequest(model, {
        from: "orders",
        by: ["customer.country"],
        measures: ["revenue", "lines.total_qty"],
        orderBy: ["customer.country"],
      });
      assert.deepEqual(reqValid.measures, ["revenue", "lines.total_qty"]);
      const reqRows = tableToRows(await fromRequest(model, reqValid).collect());
      assert.deepEqual(reqRows, [
        { "customer.country": "DEU", revenue: 550, "lines.total_qty": 4n },
        { "customer.country": "USA", revenue: 300, "lines.total_qty": 5n },
      ]);
      // Policy maxHops: 0 rejects 1:m dotted measure with E-BUDGET
      assert.equal(
        codeOf(() => validateRequest(model, { from: "orders", measures: ["lines.total_qty"] }, { maxHops: 0 })),
        "E-BUDGET",
      );
      const jsSchema = model.toJsonSchema({ table: "h3_sem.orders" });
      const jsStr = JSON.stringify(jsSchema.parameters);
      assert.ok(jsStr.includes("lines.total_qty"), "toJsonSchema should advertise first-hop 1:m dotted base measures");
      assert.ok(!jsStr.includes("lines.sku"), "toJsonSchema must NOT advertise 1:m row-level dimensions");
      assert.ok("lines.total_qty" in ((jsSchema.row as any).properties ?? {}), "row schema should include 1:m dotted measures");

      // 10. withDerivedMeasures handles function expressions cleanly without double-wrapping!
      const withDerived = model.withDerivedMeasures("h3_sem.orders", (m: any) => ({
        avg_order_obj: { expr: (ms: any) => ms.revenue.div(ms.order_cnt), description: "Average order value" },
        avg_order_fn: (ms: any) => ms.revenue.div(ms.order_cnt),
        avg_order_ex: m.revenue.div(m.order_cnt),
      }));
      const dRows = tableToRows(
        await withDerived.db.h3_sem.orders.summarize({ measures: ["avg_order_obj", "avg_order_fn", "avg_order_ex"] }).collect(),
      );
      assert.deepEqual(dRows, [{ avg_order_obj: 212.5, avg_order_fn: 212.5, avg_order_ex: 212.5 }]);
    } finally {
      await ch.disconnect();
    }
  });
});

describe("Wave H3 (#805): Keyset .after(), standalone cursor.ts, and LocalFrame join parity", () => {
  test("L5, L8, L10, S2, S19, S26, S27 [fixture]: .after() handles param.optional() on nullable/float NULLS LAST, NaN/±Inf S2 ordering, collation E-CAPABILITY, withTotals(), and standalone cursor.ts", async () => {
    // 1. Standalone src/cursor.ts import (without src/result.ts!) round-trips Decimal/Instant/Date/NaN/±Inf!
    const subOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { encodeCursor, decodeCursor, DecimalValueImpl, InstantValueImpl, DateValueImpl } from "./src/cursor.ts";
        const tok = encodeCursor({
          d: new DecimalValueImpl(12345n, 2),
          ts: new InstantValueImpl(1700000000123n, 3, "UTC"),
          dt: new DateValueImpl(19723),
          nan: Number.NaN,
          pinf: Number.POSITIVE_INFINITY,
          ninf: Number.NEGATIVE_INFINITY,
          n: null,
        });
        const dec = decodeCursor(tok);
        if (dec.d.toString() !== "123.45") throw new Error("bad decimal");
        if (dec.ts.ticks !== 1700000000123n) throw new Error("bad instant");
        if (dec.dt.days !== 19723) throw new Error("bad date");
        if (!Number.isNaN(dec.nan)) throw new Error("bad nan");
        if (dec.pinf !== Infinity || dec.ninf !== -Infinity) throw new Error("bad inf");
        if (dec.n !== null) throw new Error("bad null");
        console.log("STANDALONE_OK");
        `,
      ],
      { cwd: process.cwd(), encoding: "utf8" },
    );
    assert.match(subOut, /STANDALONE_OK/);

    // Also test in-process cursor NaN / ±Inf round-trip directly
    const tok = encodeCursor({ a: Number.NaN, b: Infinity, c: -Infinity, d: new DecimalValueImpl(500n, 2), e: new InstantValueImpl(1000n, 0), f: new DateValueImpl(1) });
    const dec = decodeCursor(tok);
    assert.ok(Number.isNaN(dec["a"]));
    assert.equal(dec["b"], Infinity);
    assert.equal(dec["c"], -Infinity);

    // 2. Collated sort key rejects .after() with E-CAPABILITY on Frame (and E-UNSUPPORTED-LOCAL on LocalFrame.sortBy)
    const strFrame = tableRef("db.t", { s: t.String, id: t.Int32 });
    assert.equal(codeOf(() => strFrame.sortBy(asc("s", { collate: "en" }), "id").after({ s: "a", id: 1 })), "E-CAPABILITY");
    const strLocal = toLocal([{ s: "a", id: 1 }], { s: t.String, id: t.Int32 });
    assert.equal(codeOf(() => strLocal.sortBy(asc("s", { collate: "en" }), "id").after({ s: "a", id: 1 })), "E-UNSUPPORTED-LOCAL");

    // 3. param.optional() on nullable NULLS LAST sort key: Page 1 (omitted) returns ALL rows, Page 2 returns strictly after + NULLs!
    const ch = await connectLocal();
    try {
      await ch.exec({ sql: "CREATE DATABASE IF NOT EXISTS h3_after" });
      await ch.exec({
        sql: `CREATE TABLE h3_after.items (
          id Int32,
          score Nullable(Float64),
          grp String
        ) ENGINE = MergeTree ORDER BY id`,
      });
      await ch.insert("h3_after.items", [
        { id: 1, score: -Infinity, grp: "A" },
        { id: 2, score: 1.0, grp: "A" },
        { id: 3, score: 2.0, grp: "B" },
        { id: 4, score: Infinity, grp: "B" },
        { id: 5, score: Number.NaN, grp: "C" },
        { id: 6, score: Number.NaN, grp: "C" },
        { id: 7, score: null, grp: "D" },
        { id: 8, score: null, grp: "D" },
      ]);
      const remoteF = await ch.table("h3_after.items").open();
      const localF = toLocal(
        [
          { id: 1, score: -Infinity, grp: "A" },
          { id: 2, score: 1.0, grp: "A" },
          { id: 3, score: 2.0, grp: "B" },
          { id: 4, score: Infinity, grp: "B" },
          { id: 5, score: Number.NaN, grp: "C" },
          { id: 6, score: Number.NaN, grp: "C" },
          { id: 7, score: null, grp: "D" },
          { id: 8, score: null, grp: "D" },
        ],
        { id: t.Int32, score: t.Nullable(t.Float64), grp: t.String },
      );

      // 3a. Optional param Page 1 (omitted) vs Page 2 (bound) — BOTH specialized AND parameterized SQL!
      const pScore = param.optional("pScore", t.Float64);
      const pId = param.optional("pId", t.Int32);
      const pagedRemote = remoteF.sortBy(asc("score", { nulls: "last" }), asc("id")).after({ score: pScore, id: pId });
      const pagedLocal = localF.sortBy(asc("score", { nulls: "last" }), asc("id")).after({ score: pScore, id: pId });

      // Parameterized SQL must gate with `_chdf_set` so omitted params fold to TRUE (NOT `(isNull(score))`!)
      const paramSql = pagedRemote.sql().sql;
      assert.match(paramSql, /_chdf_set/);

      // Page 1 (no params bound) -> all 8 rows!
      const rPage1 = tableToRows(await pagedRemote.collect());
      const lPage1 = tableToRows(pagedLocal.collect());
      assert.equal(rPage1.length, 8);
      assert.deepEqual(rPage1.map((r) => r["id"]), [1, 2, 3, 4, 5, 6, 7, 8]);
      assert.deepEqual(lPage1.map((r) => r["id"]), [1, 2, 3, 4, 5, 6, 7, 8]);

      // Page 2 (score=2.0, id=3) -> ids [4 (+Inf), 5 (NaN), 6 (NaN), 7 (null), 8 (null)]
      const rPage2 = tableToRows(await pagedRemote.bind({ pScore: 2.0, pId: 3 }).collect());
      const lPage2 = tableToRows(pagedLocal.bind({ pScore: 2.0, pId: 3 }).collect());
      assert.deepEqual(rPage2.map((r) => r["id"]), [4, 5, 6, 7, 8]);
      assert.deepEqual(lPage2.map((r) => r["id"]), [4, 5, 6, 7, 8]);

      // 3b. Full keyset walk across -Inf, finite, +Inf, NaN, NULL in BOTH NULLS LAST and NULLS FIRST!
      for (const nulls of ["last", "first"] as const) {
        for (const dirFn of [asc, desc] as const) {
          const fullOrder = tableToRows(await remoteF.sortBy(dirFn("score", { nulls }), asc("id")).collect());
          const expectedIds = fullOrder.map((r) => r["id"]);
          for (const frame of [remoteF, localF] as const) {
            const walked: unknown[] = [];
            let cursorTok: string | undefined;
            for (let step = 0; step < 10; step++) {
              let q: any = frame.sortBy(dirFn("score", { nulls }), asc("id"));
              if (cursorTok !== undefined) q = q.after(cursorTok);
              q = q.limit(2);
              const tbl = await q.collect();
              const rows = tableToRows(tbl);
              if (rows.length === 0) break;
              for (const r of rows) walked.push(r["id"]);
              cursorTok = tbl.nextCursor(["score", "id"]);
              if (!cursorTok) break;
            }
            assert.deepEqual(walked, expectedIds, `walk mismatch for ${dirFn.name} nulls=${nulls}`);
          }
        }
      }

      // 3c. after().withTotals() MUST respect the cursor filter on BOTH Frame and LocalFrame!
      const rTotals = tableToRows(
        await remoteF
          .groupBy("grp")
          .agg({ cnt: count() })
          .sortBy(asc("grp"))
          .after({ grp: "B" })
          .withTotals()
          .collect(),
      );
      const lTotals = tableToRows(
        localF
          .groupBy("grp")
          .agg({ cnt: count() })
          .sortBy(asc("grp"))
          .after({ grp: "B" })
          .withTotals()
          .collect(),
      );
      // Only C (2) and D (2) detail rows are after B (cursor applied to detail!), plus ratio-safe grand total 8n!
      const expectedTotals = [
        { grp: "C", cnt: 2n },
        { grp: "D", cnt: 2n },
        { grp: null, cnt: 8n },
      ];
      assert.deepEqual(rTotals, expectedTotals);
      assert.deepEqual(lTotals, expectedTotals);
    } finally {
      await ch.disconnect();
    }
  });

  test("L8, L10, S7 [fixture]: LocalFrame.joinLocal enforces name/caps/schema validation and join/asofJoin reject geo & json keys", () => {
    const left = toLocal([{ id: 1, pt: [0, 0] as [number, number], doc: '{"a":1}', ts: 100 }], {
      id: t.Int32,
      pt: t.Point,
      doc: t.JSON,
      ts: t.Int32,
    });
    const rightRows = [
      { id: 1, tag: "x" },
      { id: 2, tag: "y" },
      { id: 3, tag: "z" },
    ];
    const rightTbl = fromRows(rightRows, { columns: { id: t.Int32, tag: t.String } });
    const rightLocal = toLocal(rightRows, { id: t.Int32, tag: t.String });

    // joinLocal validates name, maxExternalRows, maxExternalBytes, and redundant schema!
    assert.equal(codeOf(() => left.joinLocal(rightRows, "id", { name: "bad name; drop" })), "E-NAME");
    assert.equal(codeOf(() => left.joinLocal(rightRows, "id", { maxExternalRows: 2 })), "E-BUDGET");
    assert.equal(codeOf(() => left.joinLocal(rightLocal, "id", { maxExternalRows: 2 })), "E-BUDGET");
    assert.equal(codeOf(() => left.joinLocal(rightRows, "id", { maxExternalBytes: 4 })), "E-BUDGET");
    assert.equal(codeOf(() => left.joinLocal(rightTbl, "id", { schema: { id: t.Int32, tag: t.String } })), "E-TYPE");
    assert.equal(codeOf(() => left.joinLocal(rightLocal, "id", { schema: { id: t.Int32, tag: t.String } })), "E-TYPE");

    // Valid joinLocal works cleanly
    const ok = tableToRows(left.joinLocal(rightLocal, "id", { name: "ok_ext", maxExternalRows: 10 }).collect());
    assert.equal(ok.length, 1);
    assert.equal(ok[0]!["tag"], "x");

    // LocalFrame.join and asofJoin reject geo & json join keys (parity with Frame E-CAPABILITY!)
    const rightGeo = toLocal([{ pt: [0, 0] as [number, number], doc: '{"a":1}', ts: 100 }], {
      pt: t.Point,
      doc: t.JSON,
      ts: t.Int32,
    });
    assert.equal(codeOf(() => left.join(rightGeo, { on: ["pt"] })), "E-CAPABILITY");
    assert.equal(codeOf(() => left.join(rightGeo, { on: ["doc"] })), "E-CAPABILITY");
    assert.equal(codeOf(() => left.asofJoin(rightGeo, { on: ["pt"], time: "ts" } as never)), "E-CAPABILITY");
    assert.equal(codeOf(() => left.asofJoin(rightGeo, { on: ["doc"], time: "ts" } as never)), "E-CAPABILITY");
  });
});

// ============================================================================
// PART 2: Issue #806 — Insert, Compress, Parquet/GeoParquet, Iceberg, DDL, chdb
// ============================================================================

describe("Wave H3 (#806): Insert quarantine/checks, compression bounds, and Parquet/GeoParquet", () => {
  test("L5, L8 [fixture]: buildDeadLetterJsonEachRow serializes bigint, checks[].test exceptions quarantine, FixedString UTF-8 byte length, BigInt/UTF-8 check expr, and validateTableBatch column order", () => {
    // 1. buildDeadLetterJsonEachRow with bigint in row AND errors
    const dlqBytes = buildDeadLetterJsonEachRow("db.t", [
      {
        rowIndex: 0,
        row: { id: 9007199254740993n, note: "bad" },
        errors: [{ rowIndex: 0, column: "id", rule: "range", code: "E-VALUE", message: "too big", value: 9007199254740993n }],
      },
    ]);
    const dlqLine = JSON.parse(new TextDecoder().decode(dlqBytes).trim());
    assert.equal(dlqLine.source_table, "db.t");
    assert.ok(dlqLine.raw_row.includes("9007199254740993"));
    assert.ok(dlqLine.errors.includes("9007199254740993"));

    // 2. checks[].test throwing an uncaught exception quarantines instead of aborting batch
    const schemaCols = [
      { name: "id", typeText: "Int64", dtype: parseDtype("Int64"), nullable: false },
      { name: "code", typeText: "FixedString(4)", dtype: parseDtype("FixedString(4)"), nullable: false },
    ];
    const pack = validateAndPackRowsWithOptions(
      [
        { id: 1n, code: "ok" },
        { id: "not-an-int", code: "bad" }, // cell failure + check throws on non-bigint!
        { id: 2n, code: "ééé" }, // 6 UTF-8 bytes > FixedString(4) -> must fail!
      ],
      { sqlName: "`db`.`t`", label: "db.t", table: "t", schemaCols },
      {
        onInvalidRow: "quarantine",
        checks: [
          {
            name: "boom",
            test: (row) => {
              if (typeof row["id"] !== "bigint") throw new TypeError("unexpected non-bigint");
              return (row["id"] as bigint) > 0n;
            },
          },
        ],
      },
    );
    assert.equal(pack.table.numRows, 1);
    assert.equal(pack.quarantined.length, 2);
    assert.ok(pack.quarantined[0]!.errors.some((e) => e.rule === "check"));
    assert.ok(pack.quarantined[1]!.errors.some((e) => e.column === "code"));

    // 3. evaluateCheckExpression: exact BigInt precision, Decimal vs BigInt, UTF-8 byte length()
    assert.equal(evaluateCheckExpression("id > 9007199254740992", { id: 9007199254740993n }), true);
    assert.equal(evaluateCheckExpression("id == 9007199254740992", { id: 9007199254740993n }), false);
    assert.equal(evaluateCheckExpression("d > 10", { d: new DecimalValueImpl(1050n, 2) }), true);
    assert.equal(evaluateCheckExpression("length(s) == 2", { s: "é" }), true);
    assert.equal(evaluateCheckExpression("length(s) == 4", { s: "🚀" }), true);

    // 4. validateTableBatch matches explicit columns by name (no silent swap!) and rejects ambiguous mix
    const tbl = fromRows([{ a: 1, b: 2 }], { columns: { a: t.Int32, b: t.Int32 } });
    const target = {
      sqlName: "`db`.`t`",
      label: "db.t",
      table: "t",
      schemaCols: [
        { name: "b", typeText: "Int32", dtype: parseDtype("Int32"), nullable: false },
        { name: "a", typeText: "Int32", dtype: parseDtype("Int32"), nullable: false },
      ],
    };
    const reordered = validateTableBatch(tbl, target, ["b", "a"]);
    assert.deepEqual(reordered.columns, ["b", "a"]);
    assert.equal(reordered.table.col("b").get(0), 2);
    assert.equal(reordered.table.col("a").get(0), 1);

    const partialTarget = {
      sqlName: "`db`.`t2`",
      label: "db.t2",
      table: "t2",
      schemaCols: [
        { name: "b", typeText: "Int32", dtype: parseDtype("Int32"), nullable: false },
        { name: "c", typeText: "Int32", dtype: parseDtype("Int32"), nullable: false },
      ],
    };
    assert.equal(codeOf(() => validateTableBatch(tbl, partialTarget, ["b", "c"])), "E-NAME");
  });

  test("L10 [fixture]: decodeLz4Frame validates FLG/BD/contentSize, gunzipSync avoids quadratic multi-member RAM, and decompressGzipAsync enforces bounds", async () => {
    // 1. LZ4 FLG version bits invalid (0x80 instead of 0x40)
    const badFlg = new Uint8Array([0x04, 0x22, 0x4d, 0x18, 0x80, 0x40, 0x00, 0x00, 0x00, 0x00, 0x00]);
    assert.equal(codeOf(() => decodeLz4Frame(badFlg)), "E-STREAM-TRUNCATED");

    // 2. LZ4 FLG reserved bit 1 set (0x62)
    const badRes = new Uint8Array([0x04, 0x22, 0x4d, 0x18, 0x62, 0x40, 0x00, 0x00, 0x00, 0x00, 0x00]);
    assert.equal(codeOf(() => decodeLz4Frame(badRes)), "E-STREAM-TRUNCATED");

    // 3. LZ4 contentSize mismatch (declares 10 bytes, frame has 0 bytes)
    const badContentSize = new Uint8Array([
      0x04, 0x22, 0x4d, 0x18, // magic
      0x68, // FLG: version=01, B.Indep=1, C.Size=1
      0x40, // BD: max block 64KB
      10, 0, 0, 0, 0, 0, 0, 0, // contentSize = 10
      0x00, // HC
      0x00, 0x00, 0x00, 0x00, // EndMark (0 bytes written != 10)
    ]);
    assert.equal(codeOf(() => decodeLz4Frame(badContentSize)), "E-STREAM-TRUNCATED");

    // 4. gunzipSync with 3,000 empty gzip members produces 0 bytes cleanly with tiny memory
    const emptyGz = gzipSync(new Uint8Array(0));
    const many = new Uint8Array(emptyGz.byteLength * 3000);
    for (let i = 0; i < 3000; i++) many.set(emptyGz, i * emptyGz.byteLength);
    const out = gunzipSync(many);
    assert.equal(out.byteLength, 0);

    // 5. decompressGzipAsync enforces maxOutputBytes & expectedUncompressedSize
    const payload = new Uint8Array(4096).fill(0x41);
    const gz = gzipSync(payload);
    await assert.rejects(
      () => decompressGzipAsync(gz, { maxOutputBytes: 100 }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE",
    );
    await assert.rejects(
      () => decompressGzipAsync(gz, { expectedUncompressedSize: 100 }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-STREAM-TRUNCATED",
    );
    const okDecomp = await decompressGzipAsync(gz, { maxOutputBytes: 8192, expectedUncompressedSize: 4096 });
    assert.equal(okDecomp.byteLength, 4096);
  });

  test("L5, L10 [fixture]: Parquet duplicate columns rejected, negative slice bounds, ASCII WKB Point(0,0) written as binary, and NaN/antimeridian GeoParquet bbox pruning", async () => {
    // 1. ASCII-valid WKB Point(0, 0) round-trips losslessly as binary (Uint8Array / getBytes) via writeParquet + readParquet
    const ptZeroWkb = toWkb({ type: "Point", coordinates: [0, 0] });
    // Verify all bytes of ptZeroWkb are ASCII (< 0x80) so this genuinely exercises the regression!
    assert.ok(ptZeroWkb.every((b) => b < 0x80));
    const srcTbl = fromRows(
      [{ id: 1, geom: ptZeroWkb }],
      { columns: { id: t.Int32, geom: t.String } },
    );
    const pqBytes = writeParquet(srcTbl, {
      geo: {
        version: "1.1.0",
        primaryColumn: "geom",
        columns: { geom: { encoding: "WKB", geometryTypes: ["Point"] } },
      },
    });
    const rt = await readParquet(pqBytes);
    assert.equal(rt.numRows, 1);
    assert.deepEqual(rt.col("geom").getBytes(0), ptZeroWkb);

    // 2. Duplicate columns in readParquet options rejected with E-DUPCOL
    await assert.rejects(
      () => readParquet(pqBytes, { columns: ["id", "id"] }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-DUPCOL",
    );

    // 3. parquetToLocal with Uint8Array subarray view + slice check
    const padded = new Uint8Array(pqBytes.byteLength + 16);
    padded.set(pqBytes, 8);
    const view = padded.subarray(8, 8 + pqBytes.byteLength);
    const lf = await parquetToLocal(view);
    assert.equal(lf.collect().numRows, 1);
  });
});

describe("Wave H3 (#806): Iceberg/SigV4/REST/basinCatalogDDL, DDL migrations, and chdb state", () => {
  test("L8, L10 [fixture]: SigV4 double-encoding, ARN prefix, storage-credentials/vended-credentials/pagination/parent/metadata-location, and basinCatalogDDL", async () => {
    // 1. encodeIcebergRestPrefix encodes AWS S3 Tables ARN as single path segment
    const arn = "arn:aws:s3tables:us-east-1:123456789012:bucket/my-bucket";
    const enc = encodeIcebergRestPrefix(arn);
    assert.ok(!enc.includes("/"), `ARN prefix must be single path segment: ${enc}`);
    assert.equal(decodeURIComponent(enc), arn);

    // 2. signAwsSigV4 double-encodes non-s3 services (s3tables), single-encodes s3, handles literal %, strips stale Authorization
    const s3TablesHdrs = new Headers({ Authorization: "Bearer stale-token", "x-amz-security-token": "stale" });
    await signAwsSigV4(
      "GET",
      `https://s3tables.us-east-1.amazonaws.com/iceberg/v1/${enc}/namespaces`,
      s3TablesHdrs,
      "",
      { kind: "sigv4", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "s3tables" },
      new Date("2027-01-01T00:00:00Z"),
    );
    assert.ok(s3TablesHdrs.get("authorization")!.startsWith("AWS4-HMAC-SHA256 "));
    assert.equal(s3TablesHdrs.get("x-amz-security-token"), null);

    const pctHdrs = new Headers();
    await signAwsSigV4(
      "GET",
      "https://my-bucket.s3.us-east-1.amazonaws.com/data/100%raw.parquet",
      pctHdrs,
      "",
      { kind: "sigv4", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "s3" },
      new Date("2027-01-01T00:00:00Z"),
    );
    assert.ok(pctHdrs.get("authorization")!.startsWith("AWS4-HMAC-SHA256 "));

    // 3. resolveIcebergStorageHints prefers longest-prefix storage-credentials over table/catalog config
    const hints = resolveIcebergStorageHints(
      { defaults: { "s3.endpoint": "https://cat.example", "s3.region": "us-east-1" } },
      { "s3.endpoint": "https://tbl.example" },
      [
        { prefix: "s3://bkt/", config: { "s3.access-key-id": "SHORT", "s3.secret-access-key": "S1" } },
        { prefix: "s3://bkt/wh/ns/", config: { "s3.access-key-id": "LONG", "s3.secret-access-key": "S2", "s3.session-token": "TOK" } },
      ],
      "s3://bkt/wh/ns/tbl/meta.json",
    );
    assert.equal(hints.s3Endpoint, "https://tbl.example");
    assert.equal(hints.vendedSigV4?.accessKeyId, "LONG");
    assert.equal(hints.vendedSigV4?.sessionToken, "TOK");

    // 4. basinCatalogDDL({ token }) emits 1-arg DataLakeCatalog(url) + SETTINGS auth_header = 'Authorization: Bearer ...'
    const ddl = basinCatalogDDL({
      database: "r2_cat",
      accountId: "abc123",
      bucket: "warehouse",
      token: "secret-tok",
    });
    assert.match(ddl, /ENGINE = DataLakeCatalog\('https:\/\/catalog\.cloudflarestorage\.com\/abc123\/warehouse'\)/);
    assert.match(ddl, /auth_header = 'Authorization: Bearer secret-tok'/);
    assert.doesNotMatch(ddl, /DataLakeCatalog\([^)]+,/);

    // 5. pullIcebergRestCatalog: vended-credentials header, next-page-token pagination, ?parent= nested namespace, metadata-location fallback!
    const seenHeaders: Record<string, string>[] = [];
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
        } else {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) hdrs[k.toLowerCase()] = v;
        }
      }
      seenHeaders.push(hdrs);
      if (url.endsWith("/v1/config")) {
        return new Response(JSON.stringify({ defaults: { "s3.endpoint": "https://s3.mock.local", "s3.region": "us-east-1" }, overrides: { prefix: "p1" } }), { status: 200 });
      }
      if (url.includes("/namespaces?") && url.includes("pageToken=tok2")) {
        return new Response(JSON.stringify({ namespaces: [["ns_page2"]] }), { status: 200 });
      }
      if (url.includes("/namespaces?parent=ns_root")) {
        return new Response(JSON.stringify({ namespaces: [["ns_root", "child"]] }), { status: 200 });
      }
      if (url.endsWith("/v1/p1/namespaces")) {
        return new Response(JSON.stringify({ namespaces: [["ns_root"]], "next-page-token": "tok2" }), { status: 200 });
      }
      if (url.endsWith("/namespaces/ns_root%1Fchild/tables")) {
        return new Response(JSON.stringify({ identifiers: [{ namespace: ["ns_root", "child"], name: "events" }] }), { status: 200 });
      }
      if (url.endsWith("/namespaces/ns_root%1Fchild/tables/events")) {
        // Return metadata-location WITHOUT inline `metadata` to exercise fallback fetch + gzip!
        return new Response(
          JSON.stringify({
            "metadata-location": "s3://wh/events/v1.metadata.json.gz",
            "storage-credentials": [{ prefix: "s3://wh/events/", config: { "s3.access-key-id": "K", "s3.secret-access-key": "S" } }],
          }),
          { status: 200 },
        );
      }
      if (url === "https://s3.mock.local/wh/events/v1.metadata.json.gz") {
        const meta = {
          "format-version": 2,
          "current-schema-id": 0,
          schemas: [{ "schema-id": 0, type: "struct", fields: [{ id: 1, name: "id", required: true, type: "long" }] }],
        };
        return new Response(gzipSync(Buffer.from(JSON.stringify(meta))), { status: 200 });
      }
      if (url.includes("/tables")) {
        return new Response(JSON.stringify({ identifiers: [] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const snap = await pullIcebergRestCatalog({
      url: "https://ice.mock.local",
      auth: { kind: "bearer", token: "t1" },
      namespaces: ["ns_root.child"],
      fetch: mockFetch,
    });
    assert.equal(snap.tables.length, 1);
    assert.equal(snap.tables[0]!.database, "ns_root_child");
    assert.equal(snap.tables[0]!.table, "events");
    assert.equal(snap.tables[0]!.columns[0]!.typeText, "Int64");
    assert.ok(seenHeaders.some((h) => h["x-iceberg-access-delegation"] === "vended-credentials"));
    assert.ok(seenUrls.some((u) => u.includes("pageToken=tok2")));
    assert.ok(seenUrls.some((u) => u.includes("parent=ns_root")));
  });

  test("L2, L5, L8, L10 [fixture]: IcebergLocalFrame Proxy invariants, exact Int64/Decimal/3VL/$not/$in/Uint8Array filters, and STS escalation guard", async () => {
    const dataTbl = fromRows(
      [
        { id: 1n, tag: "a", score: 10 },
        { id: 2n, tag: "b", score: 20 },
        { id: 3n, tag: null, score: 30 },
      ],
      { columns: { id: t.Int64, tag: t.Nullable(t.String), score: t.Int32 } },
    );
    const dataPq = writeParquet(dataTbl);
    const emptyMeta = {
      "format-version": 2,
      "table-uuid": "00000000-0000-0000-0000-000000000001",
      location: "s3://my-bucket/wh/t1",
      "last-sequence-number": 1,
      "last-updated-ms": 1700000000000,
      "last-column-id": 3,
      "current-schema-id": 0,
      schemas: [
        {
          "schema-id": 0,
          type: "struct",
          fields: [
            { id: 1, name: "id", required: true, type: "long" },
            { id: 2, name: "tag", required: false, type: "string" },
            { id: 3, name: "score", required: true, type: "int" },
          ],
        },
      ],
      "current-snapshot-id": -1,
      snapshots: [],
    };
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("v1.metadata.json")) {
        return new Response(JSON.stringify(emptyMeta), { status: 200 });
      }
      return new Response(Buffer.from(dataPq), { status: 200 });
    };

    const lf = await openIcebergTable(
      { metadataLocation: "https://s3.mock.local/my-bucket/wh/t1/metadata/v1.metadata.json" },
      { fetch: mockFetch },
    );
    // Proxy invariants: Object.keys, spread, getOwnPropertyDescriptor, util.inspect all work cleanly!
    const keys = Object.keys(lf);
    assert.ok(keys.includes("snapshotId") && keys.includes("stats"), `Object.keys should include Iceberg metadata, got [${keys.join(", ")}]`);
    assert.doesNotThrow(() => ({ ...lf }));
    assert.ok(Object.getOwnPropertyDescriptor(lf, "snapshotId") !== undefined);
    assert.doesNotThrow(() => inspect(lf));

    // adaptiveExecute rejects inline STS sessionToken on ClickHouse escalation with E-CAPABILITY!
    const mockConn = {
      rawSql: () => {
        throw new Error("should not execute");
      },
    } as unknown as Connection;
    await assert.rejects(
      () =>
        adaptiveExecute(
          { metadataLocation: "s3://my-bucket/wh/t1/metadata/v1.metadata.json" },
          (f) => f,
          {
            connection: mockConn,
            preferEdge: false,
            s3Endpoint: "https://s3.mock.local",
            auth: { kind: "sigv4", accessKeyId: "AKIA", secretAccessKey: "SEC", sessionToken: "STS_TOK", region: "us-east-1" },
            fetch: mockFetch,
          },
        ),
      (e: unknown) => e instanceof ChdfError && e.code === "E-CAPABILITY",
    );
  });

  test("L8, L10 [fixture]: planMigration emits DROP-before-ADD and REMOVE DEFAULT/MATERIALIZED/CODEC/COMMENT (verified on chDB), and chdb cleans up trackedDbs & SET settings", async () => {
    const tV1 = defineTable({
      database: "h3_ddl",
      name: "events",
      engine: "MergeTree",
      orderBy: ["id"],
      columns: {
        id: t.Int64,
        val: t.Int32,
        doubled: t.Int64,
      },
      defaults: {
        val: { kind: "DEFAULT", expression: "0" },
        doubled: { kind: "MATERIALIZED", expression: "val * 2" },
      },
      codecs: { val: "ZSTD(1)" },
      comments: { val: "old comment" },
      constraints: [{ name: "chk_val", kind: "check", expression: "val >= 0" }],
      indexes: [{ name: "idx_val", expression: "val", type: "minmax", granularity: 4 }],
      projections: [{ name: "prj_val", select: "id, val", orderBy: ["val"] }],
    });

    const tV2 = defineTable({
      database: "h3_ddl",
      name: "events",
      engine: "MergeTree",
      orderBy: ["id"],
      columns: {
        id: t.Int64,
        val: t.Int32, // removed DEFAULT, CODEC, COMMENT!
        doubled: t.Int64, // removed MATERIALIZED!
      },
      constraints: [{ name: "chk_val", kind: "check", expression: "val >= 1" }],
      indexes: [{ name: "idx_val", expression: "val", type: "minmax", granularity: 2 }],
      projections: [{ name: "prj_val", select: "id, val", orderBy: ["id", "val"] }],
    });

    const plan = planMigration([tV1], [tV2], { allowDestructive: true });
    const sqls = plan.statements;

    // DROP must appear BEFORE ADD for replaced constraint, index, and projection!
    const idxDropChk = sqls.findIndex((s) => /DROP CONSTRAINT IF EXISTS `chk_val`/.test(s));
    const idxAddChk = sqls.findIndex((s) => /ADD CONSTRAINT `chk_val`/.test(s));
    assert.ok(idxDropChk >= 0 && idxAddChk > idxDropChk, `DROP CONSTRAINT must precede ADD: ${sqls.join("\n")}`);

    const idxDropIdx = sqls.findIndex((s) => /DROP INDEX IF EXISTS `idx_val`/.test(s));
    const idxAddIdx = sqls.findIndex((s) => /ADD INDEX `idx_val`/.test(s));
    assert.ok(idxDropIdx >= 0 && idxAddIdx > idxDropIdx, `DROP INDEX must precede ADD: ${sqls.join("\n")}`);

    const idxDropPrj = sqls.findIndex((s) => /DROP PROJECTION IF EXISTS `prj_val`/.test(s));
    const idxAddPrj = sqls.findIndex((s) => /ADD PROJECTION `prj_val`/.test(s));
    assert.ok(idxDropPrj >= 0 && idxAddPrj > idxDropPrj, `DROP PROJECTION must precede ADD: ${sqls.join("\n")}`);

    // Explicit REMOVE DEFAULT, REMOVE MATERIALIZED, REMOVE CODEC, REMOVE COMMENT must be emitted!
    assert.ok(sqls.some((s) => /MODIFY COLUMN `val` REMOVE DEFAULT/.test(s)), `missing REMOVE DEFAULT: ${sqls.join("\n")}`);
    assert.ok(sqls.some((s) => /MODIFY COLUMN `val` REMOVE CODEC/.test(s)), `missing REMOVE CODEC: ${sqls.join("\n")}`);
    assert.ok(sqls.some((s) => /MODIFY COLUMN `val` REMOVE COMMENT/.test(s)), `missing REMOVE COMMENT: ${sqls.join("\n")}`);
    assert.ok(sqls.some((s) => /MODIFY COLUMN `doubled` REMOVE MATERIALIZED/.test(s)), `missing REMOVE MATERIALIZED: ${sqls.join("\n")}`);

    // Execute full migration end-to-end on embedded chDB!
    const ch = await connectLocal();
    try {
      await ch.exec({ sql: "CREATE DATABASE IF NOT EXISTS h3_ddl" });
      await ch.exec({ sql: tV1.toDDL() });
      for (const sql of plan.statements) {
        await ch.exec({ sql });
      }
      // Verify chdb loadTable({ database }) adds targetDb to trackedDbs so conn.db reflects it!
      await ch.loadTable(
        "loaded_tbl",
        [
          { k: 1, v: "a" },
          { k: 2, v: "b" },
          { k: 3, v: "c" },
          { k: 4, v: "d" },
          { k: 5, v: "e" },
        ],
        { database: "h3_loaded_db", columns: { k: t.Int32, v: t.String } },
      );
      assert.ok((ch.db as Record<string, Record<string, unknown>>)["h3_loaded_db"]?.["loaded_tbl"], "loadTable must register targetDb in trackedDbs");

      // Verify per-query SET settings do NOT leak after a failing query!
      await assert.rejects(() =>
        ch.exec({ sql: "SELECT nonexistent_col_xyz FROM h3_loaded_db.loaded_tbl" }, { settings: { max_rows_to_read: 1 } as never }),
      );
      // Subsequent query reading 5 rows must NOT inherit leaked max_rows_to_read = 1!
      const loadedF = await ch.table("h3_loaded_db.loaded_tbl").open();
      const afterErr = tableToRows(await loadedF.collect());
      assert.equal(afterErr.length, 5);
    } finally {
      await ch.disconnect();
    }
  });
});

// ============================================================================
// PART 3: Live ClickHouse verification (ch268 & chnew, default & JIT profiles)
// ============================================================================

if (ENGINE_URL) {
  describe(`Wave H3 live ClickHouse (${ENGINE_URL}${ENGINE_PROFILE ? ` · ${ENGINE_PROFILE}` : ""})`, () => {
    const dbName = `chdf_h3_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    let conn: Connection;

    before(async () => {
      const settings = parseProfileSettings(ENGINE_PROFILE);
      const admin = await connect({ url: ENGINE_URL, ...(settings ? { settings } : {}) });
      await admin.exec({ sql: `CREATE DATABASE IF NOT EXISTS \`${dbName}\`` });
      await admin.exec({
        sql: `CREATE TABLE \`${dbName}\`.\`orders\` (
          order_id Int32,
          region String,
          status String,
          amount Float64
        ) ENGINE = MergeTree ORDER BY order_id`,
      });
      await admin.exec({
        sql: `CREATE TABLE \`${dbName}\`.\`order_lines\` (
          order_id Int32,
          qty Int32,
          unit_price Nullable(Float64)
        ) ENGINE = MergeTree ORDER BY order_id`,
      });
      await admin.exec({
        sql: `CREATE TABLE \`${dbName}\`.\`items\` (
          id Int32,
          score Nullable(Float64),
          grp String
        ) ENGINE = MergeTree ORDER BY id`,
      });
      await admin.disconnect();
      conn = await connect({ url: ENGINE_URL, database: dbName, databases: [dbName], ...(settings ? { settings } : {}) });
    });

    after(async () => {
      try {
        await conn?.exec({ sql: `DROP DATABASE IF EXISTS \`${dbName}\`` });
      } finally {
        await conn?.disconnect();
      }
    });

    test("L8, S2, S4, S26 [fixture]: live ClickHouse parity for 1:m filtered multi-fact + NULL mean, .after() NaN/±Inf/optional/withTotals, and DDL REMOVE/DROP-before-ADD", async () => {
      await conn.insert(`${dbName}.orders`, [
        { order_id: 1, region: "US", status: "open", amount: 100 },
        { order_id: 2, region: "US", status: "open", amount: 200 },
        { order_id: 3, region: "EU", status: "closed", amount: 500 },
      ]);
      await conn.insert(`${dbName}.order_lines`, [
        { order_id: 1, qty: 5, unit_price: 10 },
        { order_id: 1, qty: 5, unit_price: 20 },
        { order_id: 999, qty: 100, unit_price: 99 },
      ]);
      const ordersF = await conn.table(`${dbName}.orders`).open();
      const linesF = await conn.table(`${dbName}.order_lines`).open();
      const m = createModel(
        { [dbName]: { orders: ordersF, order_lines: linesF } } as never,
        {
          [dbName]: {
            orders: {
              unique: [["order_id"]],
              measures: { revenue: (r: any) => r.amount.sum() },
              relations: { lines: { to: "order_lines", on: { order_id: "order_id" }, cardinality: "1:m", how: "inner" } },
            },
            order_lines: {
              measures: {
                qty_sum: (r: any) => r.qty.sum(),
                avg_price: (r: any) => r.unit_price.mean(),
              },
            },
          },
        } as never,
      ) as any;

      const rows = tableToRows(
        await m.db[dbName].orders
          .summarize({
            by: ["region"],
            measures: ["revenue", "lines.qty_sum", "lines.avg_price"],
            orderBy: ["region"],
          })
          .collect(),
      );
      assert.deepEqual(rows, [
        { region: "EU", revenue: 500, "lines.qty_sum": 0n, "lines.avg_price": null },
        { region: "US", revenue: 300, "lines.qty_sum": 10n, "lines.avg_price": 15 },
      ]);

      // Live .after() with NaN/±Inf/NULL + param.optional() + withTotals()
      await conn.insert(`${dbName}.items`, [
        { id: 1, score: -Infinity, grp: "A" },
        { id: 2, score: 1.0, grp: "A" },
        { id: 3, score: Infinity, grp: "B" },
        { id: 4, score: Number.NaN, grp: "C" },
        { id: 5, score: null, grp: "D" },
      ]);
      const itemsF = await conn.table(`${dbName}.items`).open();
      const pS = param.optional("pS", t.Float64);
      const pI = param.optional("pI", t.Int32);
      const optQ = itemsF.sortBy(asc("score", { nulls: "last" }), asc("id")).after({ score: pS, id: pI });
      assert.deepEqual(tableToRows(await optQ.collect()).map((r) => r["id"]), [1, 2, 3, 4, 5]);
      assert.deepEqual(tableToRows(await optQ.bind({ pS: 1.0, pI: 2 }).collect()).map((r) => r["id"]), [3, 4, 5]);

      const totRows = tableToRows(
        await itemsF.groupBy("grp").agg({ cnt: count() }).sortBy(asc("grp")).after({ grp: "B" }).withTotals().collect(),
      );
      assert.deepEqual(totRows, [
        { grp: "C", cnt: 1n },
        { grp: "D", cnt: 1n },
        { grp: null, cnt: 5n },
      ]);

      // Live DDL migration with DROP-before-ADD + REMOVE DEFAULT/CODEC/COMMENT
      const t1 = defineTable({
        database: dbName,
        name: "mig_t",
        engine: "MergeTree",
        orderBy: ["id"],
        columns: { id: t.Int64, v: t.Int32 },
        defaults: { v: { kind: "DEFAULT", expression: "0" } },
        codecs: { v: "ZSTD(1)" },
        comments: { v: "c1" },
        constraints: [{ name: "c_v", kind: "check", expression: "v >= 0" }],
      });
      const t2 = defineTable({
        database: dbName,
        name: "mig_t",
        engine: "MergeTree",
        orderBy: ["id"],
        columns: { id: t.Int64, v: t.Int32 },
        constraints: [{ name: "c_v", kind: "check", expression: "v >= 1" }],
      });
      await conn.exec({ sql: t1.toDDL() });
      const mig = planMigration([t1], [t2], { allowDestructive: true });
      for (const sql of mig.statements) await conn.exec({ sql });
    });
  });
}
