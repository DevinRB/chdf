// Tests for @chdf/chdf/seal pure-IR lineageOf(), planDiff(), ClickHouse-native tableDiff(),
// plus live ClickHouse 26.8 LTS vs 26.12 verification for Wave F3 (ADR 0245, #748).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Transport } from "../spec/contracts.ts";
import { decodeArrowStream } from "../src/arrow.ts";
import { connectImpl as connect, connectionSnapshot, connectionTransport, introspectSnapshot } from "../src/connect.ts";
import { defineTable, json } from "../src/ddl.ts";
import { ChdfError, asc, count, desc, param, sql, t, tableRef } from "../src/index.ts";
import { lineageOf, planDiff, synthesizeMv, tableDiff } from "../src/seal.ts";
import { detectFileFormat, fileExpr } from "../src/sources.ts";

function encodeRb(cols: readonly { readonly name: string; readonly typeText: string }[], rows: readonly (readonly (string | bigint)[])[]): Uint8Array {
  const te = new TextEncoder();
  const str = (s: string): Uint8Array => {
    const b = te.encode(s);
    const len: number[] = [];
    let n = b.length;
    do { len.push((n & 0x7f) | (n >= 0x80 ? 0x80 : 0)); n >>>= 7; } while (n > 0);
    const out = new Uint8Array(len.length + b.length);
    out.set(len, 0);
    out.set(b, len.length);
    return out;
  };
  const parts: Uint8Array[] = [new Uint8Array([cols.length])];
  for (const c of cols) parts.push(str(c.name));
  for (const c of cols) parts.push(str(c.typeText));
  for (const row of rows) {
    for (let i = 0; i < cols.length; i++) {
      const v = row[i]!;
      if (cols[i]!.typeText === "UInt64") {
        const b = new Uint8Array(8);
        new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
        parts.push(b);
      } else {
        parts.push(str(String(v)));
      }
    }
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

const trades = tableRef("mkt", "trades", {
  id: t.UInt64,
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  price: t.Float64,
  qty: t.UInt64,
  tags: t.Array(t.String),
});

const quotes = tableRef("mkt", "quotes", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  bid: t.Float64,
  ask: t.Float64,
});

const instruments = tableRef("ref", "instruments", {
  sym: t.String,
  sector: t.String,
});

test("L10 [fixture]: lineageOf() extracts exact tables, column provenance, filters, joins, aggregations, parameters, and planHash", () => {
  const frame = trades
    .filter((r) => r.qty.gt(param("minQty", t.UInt64)))
    .join(instruments, { on: "sym", how: "left" })
    .assign((r) => ({ notional: r.price.mul(r.qty.cast(t.Float64)) }))
    .rename({ notional: "gross_notional" })
    .groupBy((r) => ({ sym: r.sym, sector: r.sector }))
    .agg((r) => ({
      tradeCount: count(),
      totalNotional: r.gross_notional.sum(),
    }))
    .sortBy(desc("totalNotional"));

  const lin = lineageOf(frame);
  assert.equal(lin.planHash, frame.toIR().root ? lineageOf(frame.toIR()).planHash : "");
  assert.equal(lin.planHash, lineageOf(frame.toIR().root).planHash);
  assert.equal(lin.hasRaw, false);
  assert.deepEqual(lin.parameters, ["minQty"]);

  assert.deepEqual(
    lin.tables.map((tb) => [tb.id, tb.kind, tb.columnsRead]),
    [
      ["mkt.trades", "table", ["price", "qty", "sym"]],
      ["ref.instruments", "table", ["sector", "sym"]],
    ],
  );
  assert.equal(lin.filters.length, 1);
  assert.equal(lin.filters[0]!.stage, "filter");
  assert.deepEqual(lin.filters[0]!.columns, [{ source: "mkt.trades", column: "qty" }]);
  assert.equal(lin.joins.length, 1);
  assert.equal(lin.joins[0]!.how, "left");
  assert.deepEqual(lin.joins[0]!.on, ["sym"]);
  assert.equal(lin.aggregations.length, 1);
  assert.deepEqual(lin.aggregations[0]!.groupKeys, ["sym", "sector"]);
  const totalMeasure = lin.aggregations[0]!.measures.find((m) => m.name === "totalNotional")!;
  assert.deepEqual(totalMeasure.kernels, ["sum"]);
  assert.ok(totalMeasure.inputs.some((p) => p.source === "mkt.trades" && p.column === "price"));
  assert.ok(totalMeasure.inputs.some((p) => p.source === "mkt.trades" && p.column === "qty"));
  assert.ok(lin.columns["sector"]!.some((p) => p.source === "ref.instruments" && p.column === "sector"));
  assert.ok(lin.columns["totalNotional"]!.some((p) => p.source === "mkt.trades" && p.column === "price"));

  // Deterministic across repeated calls
  assert.deepEqual(lineageOf(frame), lin);

  // Handles asofJoin, union, explode, raw SQL flag, and invalid input rejection
  const asof = trades.asofJoin(quotes, { on: ["sym"], time: ["ts", "ts"], direction: "backward", tieBreak: "unique" });
  const asofLin = lineageOf(asof);
  assert.equal(asofLin.joins.length, 1);
  assert.equal(asofLin.joins[0]!.kind, "asofJoin");
  assert.deepEqual(asofLin.joins[0]!.time, ["ts", "ts"]);

  const exploded = trades.explode("tags", { as: "tag" });
  assert.ok(lineageOf(exploded).columns["tag"]!.some((p) => p.source === "mkt.trades" && p.column === "tags" && p.transform === "explode"));

  const withRaw = trades.assign(() => ({ raw_col: sql`1 + 1`.as(t.Int64) }));
  assert.equal(lineageOf(withRaw).hasRaw, true);

  assert.throws(
    () => lineageOf(123 as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

test("L10 [fixture]: planDiff() classifies identical, non-breaking, and breaking IR changes accurately", () => {
  const base = trades
    .filter((r) => r.qty.gt(10n))
    .select((r) => ({ id: r.id, sym: r.sym, price: r.price }))
    .sortBy(asc("id"));

  // Identical
  const same = planDiff(base, base);
  assert.equal(same.classification, "identical");
  assert.equal(same.hashChanged, false);
  assert.deepEqual(same.addedColumns, []);
  assert.deepEqual(same.removedColumns, []);
  assert.deepEqual(same.changedTypes, []);
  assert.equal(same.changedOrder, false);

  // Non-breaking: add column, adjust filter, change order
  const evolved = trades
    .filter((r) => r.qty.gt(20n))
    .select((r) => ({ id: r.id, sym: r.sym, price: r.price, qty: r.qty }))
    .sortBy(desc("price"));
  const nb = planDiff(base, evolved);
  assert.equal(nb.classification, "non-breaking");
  assert.equal(nb.hashChanged, true);
  assert.deepEqual(nb.addedColumns, ["qty"]);
  assert.deepEqual(nb.removedColumns, []);
  assert.deepEqual(nb.changedTypes, []);
  assert.ok(nb.changedFilters.length >= 2);
  assert.equal(nb.changedOrder, true);

  // Breaking: removed column
  const dropped = trades
    .filter((r) => r.qty.gt(10n))
    .select((r) => ({ id: r.id, sym: r.sym }))
    .sortBy(asc("id"));
  const brkDrop = planDiff(base, dropped);
  assert.equal(brkDrop.classification, "breaking");
  assert.deepEqual(brkDrop.removedColumns, ["price"]);

  // Breaking: changed column type
  const retyped = trades
    .filter((r) => r.qty.gt(10n))
    .select((r) => ({ id: r.id, sym: r.sym, price: r.price.cast(t.String) }))
    .sortBy(asc("id"));
  const brkType = planDiff(base, retyped);
  assert.equal(brkType.classification, "breaking");
  assert.deepEqual(brkType.changedTypes, [{ column: "price", before: "Float64", after: "String" }]);

  // Changed source & join reported
  const altTrades = tableRef("mkt", "trades_v2", {
    id: t.UInt64,
    sym: t.String,
    price: t.Float64,
    qty: t.UInt64,
  })
    .join(instruments, { on: "sym", how: "left" })
    .select((r) => ({ id: r.id, sym: r.sym, price: r.price }));
  const srcDiff = planDiff(base, altTrades);
  assert.equal(srcDiff.classification, "non-breaking");
  assert.ok(srcDiff.changedSources.includes("- mkt.trades"));
  assert.ok(srcDiff.changedSources.includes("+ mkt.trades_v2"));
  assert.ok(srcDiff.changedSources.includes("+ ref.instruments"));
  assert.equal(srcDiff.changedJoins.length, 1);

  // Works on raw PlanNode IR too
  const rawDiff = planDiff(base.toIR().root, dropped.toIR().root);
  assert.equal(rawDiff.classification, "breaking");
  assert.deepEqual(rawDiff.removedColumns, ["price"]);
});

test("L8, L10 [fixture]: tableDiff() validates identifiers/params and executes parameterized FULL OUTER JOIN + cityHash64(tuple(...)) SQL", async () => {
  const seenSql: { sql: string; params: readonly unknown[] }[] = [];
  const fakeTransport: Transport = {
    kind: "direct",
    async probe() {
      return { serverVersion: "26.12.3.7", features: {} } as never;
    },
    async execute(req) {
      const q = req.query as { readonly sql: string; readonly params: readonly unknown[] };
      seenSql.push({ sql: q.sql, params: q.params });
      const payload = q.sql.includes("LIMIT {_chdf_limit:UInt64}")
        ? encodeRb(
            [
              { name: "_chdf_kind", typeText: "String" },
              { name: "_chdf_hl_s", typeText: "String" },
              { name: "_chdf_hr_s", typeText: "String" },
              { name: "_chdf_k_0", typeText: "UInt64" },
            ],
            [["valueDiff", "111", "222", 7n]],
          )
        : encodeRb(
            [
              { name: "row_count_left", typeText: "String" },
              { name: "row_count_right", typeText: "String" },
              { name: "only_in_left", typeText: "String" },
              { name: "only_in_right", typeText: "String" },
              { name: "value_diffs", typeText: "String" },
            ],
            [["3", "3", "1", "1", "1"]],
          );
      return {
        queryId: req.queryId,
        codec: "row_binary",
        headers: {},
        batches: (async function* () {
          yield payload;
        })(),
      } as never;
    },
  };

  const diff = await tableDiff(fakeTransport, "db.left_t", "db.right_t", {
    keys: ["id"],
    columns: ["sym", "price"],
    sampleLimit: 5,
  });
  assert.equal(diff.equal, false);
  assert.equal(diff.rowCountLeft, 3);
  assert.equal(diff.rowCountRight, 3);
  assert.equal(diff.onlyInLeft, 1);
  assert.equal(diff.onlyInRight, 1);
  assert.equal(diff.valueDiffs, 1);
  assert.match(diff.sql, /FULL OUTER JOIN/);
  assert.match(diff.sql, /cityHash64\(tuple\(`sym`, `price`\)\)/);
  assert.match(diff.sql, /<=>/);
  assert.deepEqual(diff.samples, [{ kind: "valueDiff", keys: { id: 7n }, leftHash: "111", rightHash: "222" }]);
  assert.equal(seenSql.length, 2);
  assert.deepEqual(seenSql[1]!.params, [{ name: "_chdf_limit", type: "UInt64", value: "5" }]);

  // L8: special identifier is safely backtick-quoted; malformed dotted/NUL names throw E-NAME
  const quotedDiff = await tableDiff(fakeTransport, "db.a; DROP TABLE x", "db.b", { keys: ["id"], columns: ["v"] });
  assert.match(quotedDiff.sql, /FROM `db`\.`a; DROP TABLE x`/);
  await assert.rejects(
    () => tableDiff(fakeTransport, "db.a.extra", "db.b", { keys: ["id"], columns: ["v"] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );
  await assert.rejects(
    () => tableDiff(fakeTransport, "db.a\0b", "db.b", { keys: ["id"], columns: ["v"] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );
  await assert.rejects(
    () => tableDiff(fakeTransport, "db.a", "db.b", { keys: [] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  await assert.rejects(
    () => tableDiff(fakeTransport, "db.a", "db.b", { keys: ["id", "id"], columns: ["v"] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-DUPCOL",
  );
  await assert.rejects(
    () => tableDiff(fakeTransport, trades.filter((r) => r.qty.gt(param("minQ", t.UInt64))), trades, { keys: ["id"], columns: ["price"] }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-PARAM",
  );
  await assert.rejects(
    () => tableDiff(fakeTransport, "db.a", "db.b", { keys: ["id"], columns: ["v"], sampleLimit: -1 }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

const CH_URL = process.env["CHDF_ENGINE_URL"];

test("L8, L10 [fixture]: live ClickHouse verification of Wave F3 (Vortex, signatures, opaque Arrow, populateAtomically, JSON(SHARED), tableDiff)", { skip: !CH_URL }, async (ctx) => {
  const url = CH_URL!;
  const dbName = `chdf_f3_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const profileSetting = process.env["CHDF_ENGINE_PROFILE"];
  const extraSettings = profileSetting === "min_count_to_compile_expression=0"
    ? { min_count_to_compile_expression: 0 }
    : undefined;

  const rawHttp = async (query: string, body?: string): Promise<{ status: number; bytes: Uint8Array; text: string }> => {
    const res = await fetch(`${url}/`, { method: "POST", body: body ? `${query}\n${body}` : query });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, bytes, text: new TextDecoder().decode(bytes) };
  };
  const mustExec = async (query: string): Promise<string> => {
    const r = await rawHttp(query);
    assert.equal(r.status, 200, `Query failed (${r.status}): ${query}\n${r.text}`);
    return r.text.trim();
  };

  const version = await mustExec("SELECT version()");
  const hasVortex = (await mustExec("SELECT count() FROM system.formats WHERE name = 'Vortex'")) === "1";
  const hasFnSig = (await mustExec("SELECT count() FROM system.columns WHERE database = 'system' AND table = 'functions' AND name = 'signature'")) === "1";
  const majorMinor = version.split(".").slice(0, 2).map(Number);
  const supportsJsonShared = (majorMinor[0]! > 26) || (majorMinor[0]! === 26 && majorMinor[1]! >= 9);

  await mustExec(`DROP DATABASE IF EXISTS \`${dbName}\``);
  await mustExec(`CREATE DATABASE \`${dbName}\``);
  ctx.after(async () => {
    await rawHttp(`DROP DATABASE IF EXISTS \`${dbName}\``);
  });

  const conn = await connect({ url, database: dbName, ...(extraSettings ? { settings: extraSettings } : {}) });
  try {
    // 1. system.functions.signature probing (populated on 26.11+, graceful fallback on 26.8 LTS)
    const snap = connectionSnapshot(conn);
    assert.ok(snap && snap.functions && snap.functions.scalar.length > 0);
    if (hasFnSig) {
      assert.ok(snap.functions.signatures && Object.keys(snap.functions.signatures).length > 100, `Expected signatures on ClickHouse ${version}`);
    } else {
      assert.equal(snap.functions.signatures, undefined, `Expected graceful fallback on ClickHouse ${version}`);
    }

    // 2. Vortex write & read (when server supports Vortex format)
    if (hasVortex) {
      assert.deepEqual(detectFileFormat("f3_live.vortex"), { format: "Vortex" });
      const desc = fileExpr(`chdf_${dbName}.vortex`);
      assert.equal(desc.format, "Vortex");
      await mustExec(`INSERT INTO FUNCTION ${desc.sql} SELECT number AS id, concat('v', toString(number)) AS label FROM numbers(3) SETTINGS engine_file_truncate_on_insert = 1`);
      const out = await mustExec(`SELECT id, label FROM ${desc.sql} ORDER BY id FORMAT TabSeparated`);
      assert.equal(out, "0\tv0\n1\tv1\n2\tv2");
    }

    // 3. clickhouse.opaque Arrow decode (when server emits clickhouse.opaque metadata)
    if (supportsJsonShared) {
      const arRes = await rawHttp(
        "SELECT sumState(toUInt64(number)) AS s, CAST('{\"a\":1,\"b\":\"hi\"}' AS JSON(SHARED a UInt64, b String)) AS js FROM numbers(2) GROUP BY number SETTINGS output_format_arrow_compression_method = 'none' FORMAT ArrowStream",
      );
      assert.equal(arRes.status, 200, arRes.text);
      const arTbl = decodeArrowStream(arRes.bytes, {
        queryId: "f3-opaque",
        planHash: "f3",
        complete: true,
        order: "arbitrary",
        approximate: [],
        cache: "none",
        advice: [],
        ledger: { laws: [], entries: [] },
      });
      assert.equal(arTbl.numRows, 2);
      assert.equal(arTbl.columns.length, 2);
      assert.deepEqual(arTbl.columns[0]!.dtype, { kind: "opaque", text: "AggregateFunction(sum, UInt64)" });
      assert.deepEqual(arTbl.columns[1]!.dtype, { kind: "opaque", text: "JSON(SHARED a UInt64, b String)" });
    }

    // 4. JSON(SHARED ...) defineTable DDL -> CREATE TABLE -> INSERT -> introspectSnapshot round-trip
    if (supportsJsonShared) {
      const docDef = defineTable({
        database: dbName,
        name: "docs",
        engine: "MergeTree",
        orderBy: ["id"],
        columns: {
          id: t.UInt64,
          payload: json({ maxDynamicPaths: 16, shared: { a: t.UInt64, "meta.tag": t.LowCardinality(t.String) } }),
        },
      });
      await mustExec(docDef.toDDL());
      await mustExec(`INSERT INTO \`${dbName}\`.\`docs\` VALUES (1, '{"a":42,"meta":{"tag":"prod"}}')`);
      const docRow = await mustExec(`SELECT payload.a, payload.meta.tag FROM \`${dbName}\`.\`docs\` WHERE id = 1`);
      assert.equal(docRow, "42\tprod");
      const pulled = await introspectSnapshot(connectionTransport(conn)!, conn.capabilities, [dbName]);
      const pulledCol = pulled.tables.find((tb) => tb.table === "docs")?.columns.find((c) => c.name === "payload");
      assert.equal(pulledCol?.dtype.kind, "json");
      assert.ok(pulledCol?.dtype.kind === "json" && pulledCol.dtype.shared?.some((s) => s.path === "a"));
    }

    // 5. synthesizeMv({ populateAtomically: true }) DDL executes on BOTH 26.8 LTS and 26.12
    await mustExec(`CREATE TABLE \`${dbName}\`.\`mv_src\` (k String, v Int64) ENGINE = MergeTree ORDER BY k`);
    const mvSrcRef = tableRef(dbName, "mv_src", { k: t.String, v: t.Int64 });
    const mvRes = synthesizeMv(mvSrcRef.groupBy((r) => ({ k: r.k })).agg((r) => ({ total: r.v.sum() })), {
      database: dbName,
      tableName: "mv_dst",
      viewName: "mv_view",
      populateAtomically: true,
    });
    assert.match(mvRes.viewDdl, /SETTINGS materialized_views_populate_atomically = 1;$/);
    await mustExec(mvRes.tableDdl);
    await mustExec(mvRes.viewDdl);
    await mustExec(`INSERT INTO \`${dbName}\`.\`mv_src\` VALUES ('a', 10), ('a', 5), ('b', 3)`);
    const mvOut = await mustExec(`SELECT \`k\`, \`total\` FROM (${mvRes.rollupReadSql}) AS \`_q\` ORDER BY \`k\``);
    assert.equal(mvOut, "a\t15\nb\t3");

    // 6. tableDiff() live parity + NULL safety + samples on BOTH 26.8 LTS and 26.12
    await mustExec(`CREATE TABLE \`${dbName}\`.\`td_l\` (k Nullable(UInt64), v Nullable(Int64), s String) ENGINE = MergeTree ORDER BY tuple()`);
    await mustExec(`CREATE TABLE \`${dbName}\`.\`td_r\` (k Nullable(UInt64), v Nullable(Int64), s String) ENGINE = MergeTree ORDER BY tuple()`);
    await mustExec(`INSERT INTO \`${dbName}\`.\`td_l\` VALUES (1, 10, 'same'), (2, NULL, 'null_v'), (3, 30, 'left_only'), (NULL, 99, 'null_k')`);
    await mustExec(`INSERT INTO \`${dbName}\`.\`td_r\` VALUES (1, 10, 'same'), (2, 0, 'null_v'), (4, 40, 'right_only'), (NULL, 99, 'null_k')`);

    const selfDiff = await tableDiff(conn, `${dbName}.td_l`, `${dbName}.td_l`, { keys: ["k"], columns: ["v", "s"] });
    assert.equal(selfDiff.equal, true);
    assert.equal(selfDiff.rowCountLeft, 4);
    assert.equal(selfDiff.valueDiffs, 0);

    const lrDiff = await tableDiff(conn, `${dbName}.td_l`, `${dbName}.td_r`, {
      keys: ["k"],
      columns: ["v", "s"],
      sampleLimit: 10,
    });
    assert.equal(lrDiff.equal, false);
    assert.equal(lrDiff.rowCountLeft, 4);
    assert.equal(lrDiff.rowCountRight, 4);
    assert.equal(lrDiff.onlyInLeft, 1);
    assert.equal(lrDiff.onlyInRight, 1);
    // Key 2 has (NULL, 'null_v') vs (0, 'null_v') — tuple hash MUST detect this!
    assert.equal(lrDiff.valueDiffs, 1);
    assert.equal(lrDiff.samples?.length, 3);
  } finally {
    await conn.disconnect();
  }
});
