// Wave F8a tests (ADR 0250, #753): Pydantic-style insert quarantine/DLQ/aliases/CHECK,
// static cols.* selectors, Malloy nest(), Databricks-style fanout-safe 1:m/multi-fact CTEs,
// and Kysely-style Connection plugins (camelCasePlugin, tenantRlsPlugin).

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import {
  ChdfError,
  camelCasePlugin,
  canonicalize,
  cols,
  connect,
  createModel,
  loadPlan,
  parseSource,
  t,
  tableRef,
  tenantRlsPlugin,
  toLocal,
  toSource,
  type Connection,
} from "../src/index.ts";
import { versionOf } from "../src/catalog.ts";
import { defineTable } from "../src/ddl.ts";
import { evaluateCheckExpression, resolveInsertTarget, validateAndPackRowsWithOptions } from "../src/insert.ts";
import { parseDtype } from "../src/dtype.ts";
import { InstantValueImpl } from "../src/result.ts";

const ENGINE_URL = process.env["CHDF_ENGINE_URL"];
const ENGINE_PROFILE = process.env["CHDF_ENGINE_PROFILE"];

function parseProfileSettings(profile?: string): Record<string, string | number> | undefined {
  if (!profile) return undefined;
  const out: Record<string, string | number> = {};
  for (const part of profile.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    out[k] = /^-?\d+$/.test(v) ? Number(v) : v;
  }
  return Object.keys(out).length ? out : undefined;
}

function tableToRows(tbl: {
  readonly numRows: number;
  readonly columns: readonly { readonly name: string }[];
  col(name: string): { get(i: number): unknown };
}): Record<string, unknown>[] {
  const handles = tbl.columns.map((c) => [c.name, tbl.col(c.name)] as const);
  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < tbl.numRows; r++) {
    const obj: Record<string, unknown> = {};
    for (const [name, col] of handles) obj[name] = col.get(r);
    rows.push(obj);
  }
  return rows;
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return "no error";
  } catch (err) {
    return err instanceof ChdfError ? err.code : `other:${String(err)}`;
  }
}

// ---- 1. Pydantic-style insert validation, quarantine, DLQ, aliases, CHECK, InstantValue ----

describe("Wave F8a: evolved conn.insert() validation & quarantine", () => {
  const targetSchema = [
    { name: "id", typeText: "Int32", dtype: parseDtype("Int32") },
    { name: "amount", typeText: "Float64", dtype: parseDtype("Float64") },
    { name: "active", typeText: "Bool", dtype: parseDtype("Bool") },
    { name: "side", typeText: "Enum8('buy' = 1, 'sell' = 2)", dtype: parseDtype("Enum8('buy' = 1, 'sell' = 2)") },
    { name: "ts", typeText: "DateTime64(3, 'UTC')", dtype: parseDtype("DateTime64(3, 'UTC')") },
    { name: "note", typeText: "Nullable(String)", dtype: parseDtype("Nullable(String)") },
  ] as const;

  const baseTarget = {
    database: "app",
    table: "orders",
    label: "app.orders",
    sqlName: "`app`.`orders`",
    schemaCols: targetSchema,
    constraints: [{ name: "pos_amount", kind: "check" as const, expression: "amount > 0 AND side IN ('buy', 'sell')" }],
  };

  test("L8, L10 [fixture]: strict mode rejects mismatched types, lossy coercions, and lossy InstantValue precision truncation", () => {
    // Lossy InstantValue precision (nanoseconds/microseconds -> millis with non-zero fractional tail) rejected in strict.
    const lossyInstant = new InstantValueImpl(1_700_000_000_123_456n, 6, "UTC");
    const losslessInstant = new InstantValueImpl(1_700_000_000_123_000n, 6, "UTC");

    assert.throws(
      () => validateAndPackRowsWithOptions(
        [{ id: 1, amount: 10, active: true, side: "buy", ts: lossyInstant, note: null }],
        baseTarget,
        { validate: "strict", onInvalidRow: "throw" },
      ),
      (err: unknown) => err instanceof ChdfError && err.code === "E-VALUE" && err.issues?.[0]?.rule === "precision",
    );

    // Lossless scaling (trailing zeros) passes in strict mode.
    const ok = validateAndPackRowsWithOptions(
      [{ id: 1, amount: 10, active: true, side: "buy", ts: losslessInstant, note: null }],
      baseTarget,
      { validate: "strict", onInvalidRow: "throw" },
    );
    assert.equal(ok.validCount, 1);

    // Mismatched string->int, string->bool rejected in strict mode.
    assert.throws(
      () => validateAndPackRowsWithOptions(
        [{ id: "42", amount: "12.5", active: "true", side: "bad", ts: lossyInstant, note: null }],
        baseTarget,
        { validate: "strict", onInvalidRow: "throw" },
      ),
      (err: unknown) => {
        if (!(err instanceof ChdfError) || !err.issues) return false;
        // Multi-cell error collection reports ALL 5 failing cells at once!
        assert.equal(err.issues.length, 5);
        assert.deepEqual(
          err.issues.map((i) => i.column).sort(),
          ["active", "amount", "id", "side", "ts"],
        );
        return true;
      },
    );
  });

  test("L10 [fixture]: lax mode performs safe documented coercions while still rejecting out-of-range/invalid enums", () => {
    const lossyInstant = new InstantValueImpl(1_700_000_000_123_456n, 6, "UTC");
    const packed = validateAndPackRowsWithOptions(
      [{ id: "42", amount: "19.25", active: "yes", side: "buy", ts: lossyInstant, note: "ok" }],
      baseTarget,
      { validate: "lax", onInvalidRow: "throw" },
    );
    assert.equal(packed.validCount, 1);
    assert.equal(packed.table.col("id").get(0), 42);
    assert.equal(packed.table.col("amount").get(0), 19.25);
    assert.equal(packed.table.col("active").get(0), true);

    // Invalid enum still fails even in lax mode.
    assert.equal(
      codeOf(() =>
        validateAndPackRowsWithOptions(
          [{ id: "42", amount: "19.25", active: 1, side: "short", ts: lossyInstant, note: null }],
          baseTarget,
          { validate: "lax", onInvalidRow: "throw" },
        ),
      ),
      "E-VALUE",
    );
  });

  test("L10 [fixture]: aliases, alias collision detection, pure-JS CHECK evaluator, skip, and quarantine modes work accurately", () => {
    // Pure-JS CHECK evaluator supports common ClickHouse expressions with zero eval().
    assert.equal(evaluateCheckExpression("amount > 0 AND side IN ('buy', 'sell')", { amount: 5, side: "buy" }), true);
    assert.equal(evaluateCheckExpression("amount > 0 AND side IN ('buy', 'sell')", { amount: -1, side: "buy" }), false);
    assert.equal(evaluateCheckExpression("qty BETWEEN 1 AND 100 AND notEmpty(sku)", { qty: 10, sku: "A1" }), true);
    assert.equal(evaluateCheckExpression("qty BETWEEN 1 AND 100 AND notEmpty(sku)", { qty: 10, sku: "" }), false);
    assert.equal(evaluateCheckExpression("note IS NULL OR length(note) <= 4", { note: "hi" }), true);
    assert.equal(evaluateCheckExpression("note IS NULL OR length(note) <= 4", { note: "toolong" }), false);
    // Unsupported function gracefully returns undefined (never false-positive).
    assert.equal(evaluateCheckExpression("customServerFn(amount) = 1", { amount: 5 }), undefined);

    // Quarantine routes invalid rows cleanly while keeping valid rows.
    const qRes = validateAndPackRowsWithOptions(
      [
        { order_id: 1, amt: 50, active: true, side: "buy", ts: "2026-01-01T00:00:00.000Z", note: "good" },
        { order_id: 2, amt: -5, active: true, side: "buy", ts: "2026-01-01T00:00:00.000Z", note: "neg" }, // fails CHECK
        { order_id: 3, id: 99, amt: 10, active: true, side: "sell", ts: "2026-01-01T00:00:00.000Z", note: null }, // alias collision
      ],
      baseTarget,
      {
        aliases: { order_id: "id", amt: "amount" },
        onInvalidRow: "quarantine",
      },
    );
    assert.equal(qRes.validCount, 1);
    assert.equal(qRes.quarantined.length, 2);
    assert.equal(qRes.quarantined[0]!.rowIndex, 1);
    assert.equal(qRes.quarantined[0]!.errors[0]!.rule, "check");
    assert.equal(qRes.quarantined[1]!.rowIndex, 2);
    assert.equal(qRes.quarantined[1]!.errors[0]!.rule, "dupcol");

    // Skip drops invalid rows without populating quarantined list.
    const sRes = validateAndPackRowsWithOptions(
      [
        { id: 1, amount: 10, active: true, side: "buy", ts: "2026-01-01T00:00:00.000Z", note: null },
        { id: "bad", amount: -1, active: false, side: "buy", ts: "2026-01-01T00:00:00.000Z", note: null },
      ],
      baseTarget,
      { onInvalidRow: "skip" },
    );
    assert.equal(sRes.validCount, 1);
    assert.equal(sRes.skippedCount, 1);
    assert.equal(sRes.quarantined.length, 0);
    assert.ok(sRes.errors.length >= 2); // both id type AND CHECK amount > 0

    // defineTable() constraints flow into resolveInsertTarget without importing ddl.ts from insert.ts.
    const dt = defineTable({
      database: "app",
      name: "checked_orders",
      columns: { id: t.Int32, amount: t.Float64 },
      orderBy: "id",
      constraints: [{ name: "amt_pos", expression: "amount > 0" }],
    });
    const resolved = resolveInsertTarget(dt, "app", () => undefined);
    assert.equal(resolved.constraints?.length, 1);
    assert.equal(resolved.constraints?.[0]?.name, "amt_pos");
  });
});

// ---- 2. Static composable cols.* selectors ----

describe("Wave F8a: static cols.* column selectors", () => {
  const frame = tableRef("analytics.metrics", {
    ts: t.DateTime64(3, "UTC"),
    region: t.String,
    rev_gross: t.Float64,
    rev_net: t.Float64,
    qty_int: t.Int32,
    note_raw: t.String,
  }).withRoles({
    eventTime: "ts",
    dimensions: [["region", {}]],
    measures: [["rev_gross", { kind: "additive" }], ["rev_net", { kind: "additive" }]],
  });

  test("L1, L2, L10, L15 [fixture]: cols.* selectors are frozen/non-thenable, composable, and desugar to core IR nodes", () => {
    const sel = cols.numeric().exclude("qty_int");
    assert.equal((sel as { then?: unknown }).then, undefined);
    assert.ok(Object.isFrozen(sel));

    assert.deepEqual(
      frame.select(cols.all()).info().fields.map((c) => c.name),
      ["ts", "region", "rev_gross", "rev_net", "qty_int", "note_raw"],
    );
    assert.deepEqual(
      frame.select(cols.numeric()).info().fields.map((c) => c.name),
      ["rev_gross", "rev_net", "qty_int"],
    );
    assert.deepEqual(
      frame.select(cols.numeric().exclude("qty_int")).info().fields.map((c) => c.name),
      ["rev_gross", "rev_net"],
    );
    assert.deepEqual(
      frame.select(cols.string()).info().fields.map((c) => c.name),
      ["region", "note_raw"],
    );
    assert.deepEqual(
      frame.select(cols.temporal()).info().fields.map((c) => c.name),
      ["ts"],
    );
    assert.deepEqual(
      frame.select(cols.measures()).info().fields.map((c) => c.name),
      ["rev_gross", "rev_net"],
    );
    assert.deepEqual(
      frame.select(cols.dimensions()).info().fields.map((c) => c.name),
      ["region"],
    );
    assert.deepEqual(
      frame.select(cols.byType("int", t.DateTime64(3, "UTC"))).info().fields.map((c) => c.name),
      ["ts", "qty_int"],
    );
    assert.deepEqual(
      frame.select(cols.prefix("rev_").or(cols.suffix("_raw"))).info().fields.map((c) => c.name),
      ["rev_gross", "rev_net", "note_raw"],
    );
    assert.deepEqual(
      frame.select(cols.matching(/^rev_/).and(cols.exclude("rev_net"))).info().fields.map((c) => c.name),
      ["rev_gross"],
    );

    // drop(), assignEach(), groupBy() all work seamlessly with cols.*
    assert.deepEqual(
      frame.drop(cols.suffix("_raw"), cols.temporal()).info().fields.map((c) => c.name),
      ["region", "rev_gross", "rev_net", "qty_int"],
    );
    const doubled = frame.assignEach(cols.prefix("rev_"), (c) => c.mul(2));
    assert.match(doubled.sql().sql, /\* \{_chdf_p0:Float64\}/);
    assert.equal(doubled.sql().params[0]?.value, "2");
    const grouped = frame.groupBy(cols.dimensions()).agg((r) => ({ total: r.rev_net.sum() }));
    assert.match(grouped.sql().sql, /GROUP BY/i);

    // Desugars completely to core IR nodes — round-trips cleanly through canonicalize/loadPlan safe mode and toSource/parseSource.
    const ir = frame.select(cols.numeric()).toIR();
    const loaded = loadPlan(canonicalize(ir), { mode: "safe" });
    assert.equal(loaded.root.kind, "project");
    const src = toSource(ir);
    assert.deepEqual(parseSource(src, { mode: "safe" }), loaded);

    // toLocal() parity with cols.*
    const lf = toLocal(
      [
        { grp: "a", rev_a: 10, rev_b: 2, tag_raw: "x" },
        { grp: "a", rev_a: 20, rev_b: 3, tag_raw: "y" },
      ],
      { grp: t.String, rev_a: t.Int32, rev_b: t.Int32, tag_raw: t.String },
    );
    assert.deepEqual(lf.select(cols.prefix("rev_")).collect().columns.map((c) => c.name), ["rev_a", "rev_b"]);
    assert.deepEqual(lf.drop(cols.suffix("_raw")).collect().columns.map((c) => c.name), ["grp", "rev_a", "rev_b"]);
    assert.equal(lf.assignEach(cols.numeric(), (c) => c.mul(10)).groupBy("grp").agg((r) => ({ s: r.rev_a!.sum() })).scalar("s"), 300n);
  });
});

// ---- 3. Malloy-style nest() ----

describe("Wave F8a: Malloy-style nest()", () => {
  const orders = tableRef("sales.orders", {
    cust: t.String,
    sku: t.String,
    qty: t.Int32,
    note: t.Nullable(t.String),
  });

  test("L11, L15 [fixture]: nest() compiles to single-SELECT groupArray(accurateCast(tuple(...))) and round-trips safe loadPlan & canonical source", () => {
    const q = orders.nest("lines", {
      by: ["cust"],
      select: ["sku", "qty", "note"],
      where: (r) => r.qty.gt(0),
      agg: (r) => ({ total_qty: r.qty.sum() }),
    });
    const compiled = q.sql();
    assert.equal((compiled.sql.match(/\bSELECT\b/gi) ?? []).length, 1, `expected single SELECT: ${compiled.sql}`);
    assert.match(compiled.sql, /groupArrayIf\(accurateCast\(tuple\(/);
    assert.match(compiled.sql, /Tuple\(sku String, qty Int32, note Nullable\(String\)\)/);

    // Zero new IR node kinds — safe mode loadPlan() and toSource()/parseSource() round-trip automatically!
    const ir = q.toIR();
    const bytes = canonicalize(ir);
    const reloaded = loadPlan(bytes, { mode: "safe" });
    assert.deepEqual(reloaded, ir);
    const src = toSource(ir);
    assert.deepEqual(parseSource(src, { mode: "safe" }), ir);

    // toLocal() parity with where, distinct, and sibling agg!
    const lf = toLocal(
      [
        { cust: "alice", sku: "A", qty: 2, note: "ok" },
        { cust: "alice", sku: "A", qty: 2, note: "ok" },
        { cust: "alice", sku: "B", qty: 0, note: null },
        { cust: "bob", sku: "C", qty: 5, note: null },
      ],
      { cust: t.String, sku: t.String, qty: t.Int32, note: t.Nullable(t.String) },
    );
    const nestedRows = tableToRows(
      lf.nest("lines", {
        by: ["cust"],
        select: ["sku", "qty", "note"],
        where: (r) => r.qty.gt(0),
        distinct: true,
        agg: (r) => ({ total_qty: r.qty.sum() }),
      }).sortBy("cust").collect(),
    );
    assert.deepEqual(nestedRows, [
      { cust: "alice", total_qty: 4n, lines: [["A", 2, "ok"]] },
      { cust: "bob", total_qty: 5n, lines: [["C", 5, null]] },
    ]);
  });
});

// ---- 4. Databricks-style cardinality & fanout-safe multi-fact / 1:m CTE lowering ----

describe("Wave F8a: Databricks-style cardinality & fanout-safe 1:m / multi-fact CTEs", () => {
  const ordersF = tableRef("sales.orders", {
    order_id: t.Int32,
    region: t.String,
    amount: t.Float64,
  });
  const linesF = tableRef("sales.order_lines", {
    order_id: t.Int32,
    qty: t.Int32,
  });
  const refundsF = tableRef("sales.refunds", {
    order_id: t.Int32,
    region: t.String,
    refund_amt: t.Float64,
  });

  const model = createModel(
    { sales: { orders: ordersF, order_lines: linesF, refunds: refundsF } },
    {
      sales: {
        orders: {
          unique: [["order_id"]],
          measures: { revenue: (r) => r.amount.sum() },
          relations: {
            lines: { to: "order_lines", on: { order_id: "order_id" }, cardinality: "1:m" },
            refunds: { to: "refunds", on: { order_id: "order_id" }, cardinality: "1:m" },
          },
        },
        order_lines: {
          measures: {
            total_qty: (r) => r.qty.sum(),
            uniq_qty: (r) => r.qty.nunique(),
          },
        },
        refunds: {
          measures: {
            total_refund: (r) => r.refund_amt.sum(),
            refund_orders: (r) => r.order_id.nunique(),
          },
        },
      },
    },
  );

  test("L8, L10, L11 [fixture]: model preserves cardinality in describe/toOverlay, guards row-level fanout, and pre-aggregates 1:m & multi-fact branches", () => {
    const desc = model.describe();
    const ordersDesc = desc.tables.find((tb) => tb.table === "orders")!;
    assert.equal(ordersDesc.relations.find((r) => r.name === "lines")?.cardinality, "1:m");
    const overlay = model.toOverlay().find((o) => o.table === "orders")!;
    assert.equal((overlay.relations?.[0] as { cardinality?: string }).cardinality, "1:m");

    // Key-aligned 1:m + multi-fact (lines lacks `region`, refunds has `region`) lowers via pre-aggregated subqueries!
    const q = model.db.sales.orders.summarize({
      by: ["region"],
      measures: ["revenue", "lines.total_qty", "refunds.total_refund"] as never,
    });
    const compiled = q.sql();
    assert.ok((compiled.sql.match(/GROUP BY/gi) ?? []).length >= 3, `expected pre-aggregated subqueries: ${compiled.sql}`);
    assert.deepEqual(loadPlan(canonicalize(q.toIR()), { mode: "safe" }), q.toIR());

    // Conformed-dim multi-fact (orders & refunds share `region`) supports non-additive nunique too!
    const conformed = model.db.sales.orders.summarize({
      by: ["region"],
      measures: ["revenue", "refunds.refund_orders"] as never,
    });
    assert.ok((conformed.sql().sql.match(/GROUP BY/gi) ?? []).length >= 2);

    // Row-level expansion over 1:m is refused with E-ROLE.
    assert.equal(codeOf(() => model.db.sales.orders.select("order_id", "lines.qty" as never)), "E-ROLE");

    // Non-decomposable aggregate across coarser parent grain fails loudly with E-ROLE.
    assert.equal(
      codeOf(() =>
        model.db.sales.orders.summarize({
          by: ["region"],
          measures: ["revenue", "lines.uniq_qty"] as never,
        }),
      ),
      "E-ROLE",
    );
  });
});

// ---- 5. Kysely-style Connection.withPlugin (camelCasePlugin, tenantRlsPlugin) ----

describe("Wave F8a: Kysely-style Connection.withPlugin()", () => {
  test("L2, L8, L10 [fixture]: camelCasePlugin and tenantRlsPlugin enforce hooks, L8 parameterization, immutability, and bypass refusal", async () => {
    const mockTables = [
      {
        database: "app",
        table: "tenant_orders",
        engine: "MergeTree",
        sortingKey: ["tenant_id", "order_id"],
        primaryKey: ["tenant_id", "order_id"],
        columns: [
          { name: "tenant_id", position: 1, typeText: "String", dtype: parseDtype("String"), keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: {} },
          { name: "order_id", position: 2, typeText: "Int32", dtype: parseDtype("Int32"), keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: {} },
          { name: "total_amount", position: 3, typeText: "Float64", dtype: parseDtype("Float64"), keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: {} },
        ],
        constraints: [],
        roles: { inferred: {}, annotated: {} },
      },
      {
        database: "app",
        table: "global_config",
        engine: "MergeTree",
        sortingKey: ["k"],
        primaryKey: ["k"],
        columns: [
          { name: "k", position: 1, typeText: "String", dtype: parseDtype("String"), keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: {} },
        ],
        constraints: [],
        roles: { inferred: {}, annotated: {} },
      },
    ];
    const snap = {
      snapshotVersion: "0.5" as const,
      serverVersion: "26.8.51.4",
      pulledAt: "2027-01-01T00:00:00Z",
      catalogVersion: versionOf(mockTables as never),
      tables: mockTables,
      dictionaries: [],
    };

    const seenSql: { sql: string; params: readonly unknown[] }[] = [];
    const transport = {
      kind: "mock" as const,
      probe: async () => ({
        capabilities: {
          serverVersion: "26.8.51.4",
          serverTimeZone: "UTC",
          multiReplica: false,
          headersReadable: false,
          framedResponses: false,
          exceptionTag: false,
          codec: "row_binary" as const,
          dictionaryEncoding: false,
          httpCompression: false,
          serverQueryCache: false,
          nullSafeJoin: true,
          cancel: "none" as const,
          overflow: [],
          settings: [],
        },
        catalog: snap,
      }),
      execute: async (req: { query: { sql: string; params: readonly unknown[] } }) => {
        seenSql.push({ sql: req.query.sql, params: req.query.params });
        // Encode an empty RowBinaryWithNamesAndTypes response with 0 rows.
        const encoder = new TextEncoder();
        const nameBytes = encoder.encode("total_amount");
        const typeBytes = encoder.encode("Float64");
        const buf = new Uint8Array(1 + 1 + nameBytes.length + 1 + typeBytes.length);
        buf[0] = 1; // 1 column
        buf[1] = nameBytes.length;
        buf.set(nameBytes, 2);
        buf[2 + nameBytes.length] = typeBytes.length;
        buf.set(typeBytes, 3 + nameBytes.length);
        return {
          codec: "row_binary" as const,
          batches: (async function* () { yield buf; })(),
        };
      },
    };

    const baseConn = await connect({ url: "mock://test", transport: transport as never, snapshot: snap as never });
    const afterEvents: string[] = [];
    const rlsConn = baseConn
      .withPlugin(tenantRlsPlugin({ column: "tenant_id", value: "acme", exemptTables: ["app.global_config"] }))
      .withPlugin(camelCasePlugin())
      .withPlugin({
        name: "audit",
        afterQuery: (ev) => afterEvents.push(ev.sql),
      });

    // Even when .select("total_amount") drops tenant_id before collect(), RLS wraps leaf scan with L8 param!
    const tbl = await (await rlsConn.table("app.tenant_orders").open()).select("total_amount").collect();
    assert.deepEqual(tbl.columns.map((c) => c.name), ["totalAmount"]);
    assert.equal(seenSql.length, 1);
    assert.match(seenSql[0]!.sql, /`tenant_id` = \{_chdf_rls_tenant_id:String\}/);
    assert.deepEqual(seenSql[0]!.params, [{ name: "_chdf_rls_tenant_id", type: "String", value: "acme" }]);
    assert.equal(afterEvents.length, 1);

    // Base connection remains completely unaffected (L2 immutability).
    await (await baseConn.table("app.tenant_orders").open()).select("total_amount").collect();
    assert.doesNotMatch(seenSql[1]!.sql, /_chdf_rls_tenant_id/);

    // Attempted override of reserved RLS parameter fails with E-PARAM.
    const rlsOrders = await rlsConn.table("app.tenant_orders").open();
    await assert.rejects(
      () => rlsOrders.bind({ _chdf_rls_tenant_id: "evil" } as never).collect(),
      (err: unknown) => err instanceof ChdfError && err.code === "E-PARAM",
    );

    // Missing tenant column (non-exempt) fails with E-ROLE.
    const strictRls = baseConn.withPlugin(tenantRlsPlugin({ column: "tenant_id", value: "acme" }));
    const strictConfig = await strictRls.table("app.global_config").open();
    await assert.rejects(
      () => strictConfig.collect(),
      (err: unknown) => err instanceof ChdfError && err.code === "E-ROLE",
    );
  });
});

// ---- 6. Live ClickHouse verification (ch268 & chnew, default & JIT profiles) ----

if (ENGINE_URL) {
  describe(`Wave F8a live ClickHouse (${ENGINE_URL}${ENGINE_PROFILE ? ` · ${ENGINE_PROFILE}` : ""})`, () => {
    const dbName = `chdf_f8a_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    let conn: Connection;

    before(async () => {
      const settings = parseProfileSettings(ENGINE_PROFILE);
      const admin = await connect({ url: ENGINE_URL, ...(settings ? { settings } : {}) });
      await admin.exec({ sql: `CREATE DATABASE IF NOT EXISTS \`${dbName}\`` });
      await admin.exec({
        sql: `CREATE TABLE \`${dbName}\`.\`orders\` (
          order_id Int32,
          tenant_id String,
          region String,
          order_amount Float64,
          order_ts DateTime64(3, 'UTC')
        ) ENGINE = MergeTree ORDER BY (tenant_id, order_id)`,
      });
      await admin.exec({
        sql: `CREATE TABLE \`${dbName}\`.\`order_lines\` (
          order_id Int32,
          sku String,
          qty Int32,
          note Nullable(String)
        ) ENGINE = MergeTree ORDER BY (order_id, sku)`,
      });
      await admin.exec({
        sql: `CREATE TABLE \`${dbName}\`.\`refunds\` (
          order_id Int32,
          region String,
          refund_amt Float64
        ) ENGINE = MergeTree ORDER BY (order_id)`,
      });
      await admin.exec({
        sql: `CREATE TABLE \`${dbName}\`.\`dlq_orders\` (
          source_table String,
          row_index UInt64,
          raw_row String,
          errors String
        ) ENGINE = MergeTree ORDER BY (source_table, row_index)`,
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

    test("L8, L9 [fixture]: live quarantine insert -> DLQ table + camelCasePlugin + tenantRlsPlugin isolation", async () => {
      const handlerSeen: unknown[] = [];
      const ins = await conn.insert(
        `${dbName}.orders`,
        [
          { id: 1, tenant_id: "acme", region: "US", order_amount: 100, order_ts: "2026-06-01T00:00:00.000Z" },
          { id: 2, tenant_id: "acme", region: "US", order_amount: 200, order_ts: "2026-06-01T01:00:00.000Z" },
          { id: 3, tenant_id: "beta", region: "EU", order_amount: 500, order_ts: "2026-06-01T02:00:00.000Z" },
          { id: 4, tenant_id: "acme", region: "US", order_amount: -50, order_ts: "2026-06-01T03:00:00.000Z" }, // fails CHECK
          { id: "nope", tenant_id: "acme", region: "US", order_amount: 10, order_ts: "2026-06-01T04:00:00.000Z" }, // fails type
        ] as never,
        {
          aliases: { id: "order_id" },
          onInvalidRow: "quarantine",
          checks: [{ name: "pos_amt", expression: "order_amount > 0" }],
          deadLetter: {
            table: `${dbName}.dlq_orders`,
            handler: (rows) => { handlerSeen.push(...rows); },
          },
        },
      );
      assert.equal(ins.rowsWritten, 3n);
      assert.equal(ins.rowsQuarantined, 2n);
      assert.equal(handlerSeen.length, 2);

      const dlqRows = tableToRows(await (await conn.table(`${dbName}.dlq_orders`).open()).sortBy("row_index").collect());
      assert.equal(dlqRows.length, 2);
      assert.equal(dlqRows[0]!["source_table"], `${dbName}.orders`);
      assert.equal(dlqRows[0]!["row_index"], 3n);
      assert.equal(dlqRows[1]!["row_index"], 4n);

      // camelCasePlugin + tenantRlsPlugin live query & insert!
      const acmeApi = conn
        .withPlugin(tenantRlsPlugin({ column: "tenant_id", value: "acme" }))
        .withPlugin(camelCasePlugin());

      // Insert with camelCase keys and omitted tenantId -> auto-injected and snake_case mapped!
      await acmeApi.insert(`${dbName}.orders`, [
        { orderId: 10, region: "EU", orderAmount: 50, orderTs: "2026-06-02T00:00:00.000Z" },
      ] as never);

      // Attempt to insert row for another tenant fails with E-ROLE!
      await assert.rejects(
        () => acmeApi.insert(`${dbName}.orders`, [{ orderId: 11, tenantId: "beta", region: "EU", orderAmount: 25, orderTs: "2026-06-02T00:00:00.000Z" }] as never),
        (err: unknown) => err instanceof ChdfError && err.code === "E-ROLE",
      );

      const acmeRows = tableToRows(
        await (await acmeApi.table(`${dbName}.orders`).open()).select("order_id", "order_amount").sortBy("order_id").collect(),
      );
      assert.deepEqual(acmeRows, [
        { orderId: 1, orderAmount: 100 },
        { orderId: 2, orderAmount: 200 },
        { orderId: 10, orderAmount: 50 },
      ]);
    });

    test("L9 [fixture]: live Malloy nest() matches toLocal() cell-for-cell in a single SELECT", async () => {
      const seedLines = [
        { order_id: 1, sku: "A", qty: 2, note: "fragile" },
        { order_id: 1, sku: "B", qty: 3, note: null },
        { order_id: 2, sku: "C", qty: 5, note: "gift" },
        { order_id: 2, sku: "D", qty: 0, note: null },
      ];
      await conn.insert(`${dbName}.order_lines`, seedLines);

      const linesFrame = await conn.table(`${dbName}.order_lines`).open();
      const remoteFrame = linesFrame.nest("items", {
        by: ["order_id"],
        select: ["sku", "qty", "note"],
        where: (r: any) => r.qty.gt(0),
        agg: (r: any) => ({ total_qty: r.qty.sum() }),
      } as never).sortBy("order_id");

      assert.equal((remoteFrame.sql().sql.match(/\bSELECT\b/gi) ?? []).length, 1);
      const remoteRows = tableToRows(await remoteFrame.collect());
      const localRows = tableToRows(
        toLocal(seedLines, { order_id: t.Int32, sku: t.String, qty: t.Int32, note: t.Nullable(t.String) })
          .nest("items", {
            by: ["order_id"],
            select: ["sku", "qty", "note"],
            where: (r) => r.qty.gt(0),
            agg: (r) => ({ total_qty: r.qty.sum() }),
          })
          .sortBy("order_id")
          .collect(),
      );

      // Sort inner tuples deterministically since groupArray order follows parallel scan order.
      const norm = (rows: Record<string, unknown>[]) =>
        rows.map((r) => ({
          ...r,
          items: [...(r["items"] as unknown[][])].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        }));
      assert.deepEqual(norm(remoteRows), norm(localRows));
    });

    test("L9 [fixture]: live fanout-safe 1:m & multi-fact pre-aggregated CTE lowering matches exact ground truth without fanout", async () => {
      // Seeded orders:
      //   order 1 (US, acme, 100): 2 order_lines (qty 2, 3 -> sum 5) AND 2 refunds (10, 20 -> sum 30)
      //   order 2 (US, acme, 200): 2 order_lines (qty 5, 0 -> sum 5) AND 0 refunds
      //   order 3 (EU, beta, 500): 0 order_lines AND 0 refunds
      //   order 10 (EU, acme, 50): 0 order_lines AND 1 refund (5)
      // Naive join would multiply order 1's amount 4x (400 instead of 100)!
      await conn.insert(`${dbName}.refunds`, [
        { order_id: 1, region: "US", refund_amt: 10 },
        { order_id: 1, region: "US", refund_amt: 20 },
        { order_id: 10, region: "EU", refund_amt: 5 },
      ]);

      const ordersTbl = await conn.table(`${dbName}.orders`).open();
      const linesTbl = await conn.table(`${dbName}.order_lines`).open();
      const refundsTbl = await conn.table(`${dbName}.refunds`).open();
      const model = createModel(
        {
          [dbName]: {
            orders: ordersTbl,
            order_lines: linesTbl,
            refunds: refundsTbl,
          },
        } as never,
        {
          [dbName]: {
            orders: {
              unique: [["order_id"]],
              measures: { revenue: (r: any) => r.order_amount.sum() },
              relations: {
                lines: { to: "order_lines", on: { order_id: "order_id" }, cardinality: "1:m" },
                refunds: { to: "refunds", on: { order_id: "order_id" }, cardinality: "1:m" },
              },
            },
            order_lines: {
              measures: { line_qty: (r: any) => r.qty.sum() },
            },
            refunds: {
              measures: {
                refund_total: (r: any) => r.refund_amt.sum(),
                refund_orders: (r: any) => r.order_id.nunique(),
              },
            },
          },
        } as never,
      ) as any;

      // Path 2 (key-aligned 1:m + multi-fact):
      //   EU (orders 3, 10): revenue = 500 + 50 = 550, line_qty = 0n (ClickHouse sum() over empty match), refund_total = 5
      //   US (orders 1, 2):  revenue = 100 + 200 = 300, line_qty = 5 + 5 = 10, refund_total = 30
      const res = tableToRows(
        await model.db[dbName].orders.summarize({
          by: ["region"],
          measures: ["revenue", "lines.line_qty", "refunds.refund_total"],
          orderBy: ["region"],
        }).collect(),
      );
      assert.deepEqual(res, [
        { region: "EU", revenue: 550, "lines.line_qty": 0n, "refunds.refund_total": 5 },
        { region: "US", revenue: 300, "lines.line_qty": 10n, "refunds.refund_total": 30 },
      ]);

      // Path 1 (conformed-dim multi-fact with non-additive nunique on refunds):
      const conformed = tableToRows(
        await model.db[dbName].orders.summarize({
          by: ["region"],
          measures: ["revenue", "refunds.refund_total", "refunds.refund_orders"],
          orderBy: ["region"],
        }).collect(),
      );
      assert.deepEqual(conformed, [
        { region: "EU", revenue: 550, "refunds.refund_total": 5, "refunds.refund_orders": 1n },
        { region: "US", revenue: 300, "refunds.refund_total": 30, "refunds.refund_orders": 1n },
      ]);
    });
  });
}
