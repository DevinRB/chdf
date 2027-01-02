// Tests for Wave F8b (#754, ADR 0251):
//   - @chdf/chdf/ossie: bidirectional Apache Ossie / OSI converter (`fromOssie`, `toOssie`)
//   - @chdf/chdf/contracts: ODCS v3.2 converter (`fromOdcs`, `toOdcs`) and single-SELECT
//     vectorized data checks (`compileDataChecks`, `runDataChecks`)
//
// Live ClickHouse tests run when CHDF_ENGINE_URL is set (verified against ch268 26.8.51.4
// and chnew 26.12.3.7 under default and min_count_to_compile_expression=0 profiles).

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  ChdfError,
  catalog,
  connect,
  count,
  createModel,
  param,
  t,
  tableRef,
  type CatalogSnapshot,
  type Connection,
} from "../src/index.ts";
import { defineTable, snapshotFromTables } from "../src/ddl.ts";
import {
  fromOssie,
  toOssie,
  type OssieDocument,
  type OssieEnvelope,
} from "../src/ossie.ts";
import {
  compileDataChecks,
  fromOdcs,
  runDataChecks,
  toOdcs,
  type DataCheck,
  type OdcsDocument,
} from "../src/contracts-odcs.ts";

// ---- Fixtures ----------------------------------------------------------------------------------

function makeSalesTables() {
  const orders = defineTable({
    database: "sales",
    name: "orders",
    engine: "MergeTree",
    orderBy: ["order_id"],
    primaryKey: ["order_id"],
    columns: {
      order_id: t.UInt64,
      customer_id: t.UInt64,
      ordered_at: t.DateTime64(3, "UTC"),
      status: t.Enum("pending", "paid", "cancelled"),
      amount: t.Float64,
      discount: t.Nullable(t.Float64),
      qty: t.UInt32,
      balance: t.Float64,
      code: t.String,
    },
    comments: {
      order_id: "Unique order ID",
      amount: "Gross order amount",
    },
    roles: {
      eventTime: "ordered_at",
      entityKeys: ["order_id"],
    },
  });
  const customers = defineTable({
    database: "sales",
    name: "customers",
    engine: "MergeTree",
    orderBy: ["customer_id"],
    primaryKey: ["customer_id"],
    columns: {
      customer_id: t.UInt64,
      region: t.String,
      updated_at: t.DateTime64(3, "UTC"),
    },
    roles: {
      eventTime: "updated_at",
      entityKeys: ["customer_id"],
    },
  });
  return { orders, customers, snapshot: snapshotFromTables([orders, customers], { serverVersion: "26.8.51.4" }) };
}

function makeSalesSnapshot(): CatalogSnapshot {
  return makeSalesTables().snapshot;
}

// ---- @chdf/chdf/ossie Tests --------------------------------------------------------------------

describe("@chdf/chdf/ossie (Apache Ossie / OSI)", () => {
  test("L10 [fixture]: toOssie() and fromOssie() round-trip SemanticModel with measures, roles, time dims, and relations", () => {
    const { orders, customers } = makeSalesTables();
    const model = createModel({ sales: { orders, customers } }, {
      sales: {
        orders: {
          unique: [["order_id"]],
          dimensions: {
            status: { expr: "status", description: "Order lifecycle status" },
            ordered_at: { expr: "ordered_at", description: "Timestamp of order placement" },
          },
          measures: (r) => ({
            total_amount: {
              expr: r.amount.sum(),
              description: "Total gross revenue",
              unit: "USD",
              role: { kind: "additive", unit: "USD", currency: "USD" },
            },
            ending_balance: {
              expr: r.balance.last(),
              description: "Last recorded balance",
              role: { kind: "snapshot", entityKey: ["customer_id"], unit: "USD" },
            },
            unit_price: {
              expr: r.amount.sum().div(r.qty.sum()),
              description: "Weighted average unit price",
              role: { kind: "ratio", numerator: "amount", denominator: "qty", scale: 1 },
            },
            order_score: {
              expr: r.amount.max(),
              description: "Non-additive max score",
              role: { kind: "nonAdditive", reason: "peak value cannot be summed" },
            },
            orders_count: {
              expr: count(),
              description: "Order row count",
            },
            avg_order_value: {
              kind: "derived",
              expr: (m) => (m as Record<string, any>).total_amount.div((m as Record<string, any>).orders_count),
              description: "Average order value",
              unit: "USD",
            },
          }),
          relations: {
            customer: {
              kind: "equi",
              to: { database: "sales", table: "customers" },
              on: { customer_id: "customer_id" },
              expect: "m:1",
              how: "left",
            },
          },
        },
        customers: {
          unique: [["customer_id"]],
          dimensions: {
            region: "region",
          },
        },
      },
    });

    const doc = toOssie(model, {
      name: "sales_analytics",
      description: "Core sales semantic model",
      aiContext: { instructions: "Prefer total_amount for revenue questions." },
    }) as OssieDocument;

    assert.equal(doc.version, "0.2.0");
    assert.equal(doc.name, "sales_analytics");
    assert.equal(doc.datasets.length, 2);
    const ordersDs = doc.datasets.find((d) => d.name === "orders")!;
    assert.equal(ordersDs.source, "sales.orders");
    assert.deepEqual(ordersDs.primary_key, ["order_id"]);
    assert.ok(ordersDs.fields.some((f) => f.name === "ordered_at" && f.dimension?.is_time === true));
    assert.ok(ordersDs.metrics?.some((m) => m.name === "total_amount" && m.aggregation === "additive" && m.currency === "USD"));
    assert.ok(ordersDs.metrics?.some((m) => m.name === "ending_balance" && m.aggregation === "semi_additive" && m.entity_key?.[0] === "customer_id"));
    assert.ok(ordersDs.metrics?.some((m) => m.name === "unit_price" && m.aggregation === "ratio" && m.numerator === "amount" && m.denominator === "qty"));
    assert.ok(ordersDs.metrics?.some((m) => m.name === "order_score" && m.aggregation === "non_additive" && m.reason === "peak value cannot be summed"));
    assert.ok(ordersDs.metrics?.some((m) => m.name === "avg_order_value" && m.aggregation === "derived"));
    assert.equal(doc.relationships?.length, 1);
    assert.equal(doc.relationships?.[0]?.cardinality, "many_to_one");

    // Round-trip back into createModel() via imported.overlay (pure synchronous, L10).
    const imported = fromOssie(doc);
    assert.equal("then" in (imported as object), false);
    assert.equal(imported.name, "sales_analytics");
    assert.equal(imported.datasets.length, 2);
    assert.equal(imported.relationships.length, 1);
    assert.equal(imported.warnings.length, 0);
    assert.equal(imported.overlay.length, 2);

    const importedOrders = imported.datasets.find((d) => d.name === "orders")!;
    assert.equal(importedOrders.timeDimensions.some((f) => f.name === "ordered_at"), true);
    assert.equal(importedOrders.roles?.eventTime, "ordered_at");
    assert.equal(importedOrders.measures.find((m) => m.name === "total_amount")?.role?.kind, "additive");
    assert.equal(importedOrders.measures.find((m) => m.name === "ending_balance")?.role?.kind, "snapshot");
    assert.equal(importedOrders.measures.find((m) => m.name === "unit_price")?.role?.kind, "ratio");
    assert.equal(importedOrders.measures.find((m) => m.name === "order_score")?.role?.kind, "nonAdditive");
    assert.equal(importedOrders.measures.find((m) => m.name === "avg_order_value")?.kind, "derived");

    // Confirm overlay loads directly into a new chdf catalog & model.
    const baseSnap = makeSalesSnapshot();
    const overlaidSnap: CatalogSnapshot = {
      ...baseSnap,
      tables: baseSnap.tables.map((tbl) => {
        const ov = imported.overlay.find((o) => o.database === tbl.database && o.table === tbl.table);
        return ov
          ? {
              ...tbl,
              ...(ov.measures !== undefined ? { measures: ov.measures } : {}),
              ...(ov.dimensions !== undefined ? { dimensions: ov.dimensions } : {}),
              ...(ov.relations !== undefined ? { relations: ov.relations } : {}),
              ...(ov.unique !== undefined ? { unique: ov.unique } : {}),
              ...(ov.roles !== undefined
                ? { roles: { ...tbl.roles, annotated: { ...(tbl.roles.annotated ?? {}), ...ov.roles } } }
                : {}),
            }
          : tbl;
      }),
    };
    const rebuilt = createModel(catalog(overlaidSnap));
    assert.ok(rebuilt.db["sales"]!["orders"]!.measures.includes("total_amount"));
    assert.ok(rebuilt.db["sales"]!["orders"]!.measures.includes("avg_order_value"));
    assert.ok(rebuilt.db["sales"]!["orders"]!.relations.includes("customer"));
    const sql = rebuilt.db["sales"]!["orders"]!.summarize({ by: ["status"], measures: ["total_amount"] }).sql().sql;
    assert.match(sql, /SUM\(/i);
  });

  test("L10 [fixture]: v0.1 envelope layout, modelName selection, and portable vendor-neutral import without chdf extensions", () => {
    const env = toOssie(
      [{ database: "analytics", table: "events", roles: { eventTime: "ts" } }],
      { layout: "v0.1", name: "m1", includeChdfExtensions: false },
    ) as OssieEnvelope;
    assert.equal(env.version, "0.1.1");
    assert.equal(env.semantic_model.length, 1);
    assert.equal(fromOssie(env).datasets[0]!.database, "analytics");

    // Multi-model envelope requires options.modelName.
    const multi: OssieEnvelope = {
      version: "0.1.1",
      semantic_model: [
        env.semantic_model[0]!,
        { version: "0.1.1", name: "m2", datasets: [{ name: "users", source: "core.users", fields: [{ name: "id", expression: { sql: "id" } }] }] },
      ],
    };
    assert.throws(() => fromOssie(multi), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.equal(fromOssie(multi, { modelName: "m2" }).datasets[0]!.table, "users");

    // Pure external Ossie document (Snowflake/dbt style, zero chdf extensions).
    const external: OssieDocument = {
      version: "0.2.0",
      name: "ext_sales",
      datasets: [
        {
          name: "orders",
          source: "warehouse.mart.orders",
          primary_key: ["order_id"],
          fields: [
            { name: "order_id", expression: { sql: "order_id" }, datatype: "INT64" },
            { name: "order_date", expression: { sql: "order_date" }, datatype: "DATE", dimension: { is_time: true } },
            { name: "region", expression: { sql: "region" }, datatype: "STRING" },
          ],
          metrics: [
            { name: "revenue", expression: { sql: "SUM(amount)" }, aggregation: "additive", currency: "USD", filters: ["status = 'paid'"] },
            { name: "buyers", expression: { sql: "COUNT(DISTINCT customer_id)" }, aggregation: "non_additive" },
          ],
        },
        {
          name: "customers",
          source: "mart.customers",
          fields: [{ name: "id", expression: { sql: "id" } }],
        },
      ],
      relationships: [
        { name: "cust", from: "orders", to: "customers", from_columns: ["customer_id"], to_columns: ["id"], cardinality: "many_to_one" },
      ],
    };
    const res = fromOssie(external);
    assert.equal(res.datasets[0]!.database, "mart");
    assert.equal(res.datasets[0]!.table, "orders");
    assert.equal(res.datasets[0]!.roles?.eventTime, "order_date");
    assert.deepEqual(res.datasets[0]!.measures[0]!.filters, ["status = 'paid'"]);
    assert.deepEqual(res.datasets[0]!.measures[0]!.irExpr, { kind: "agg", kernel: "sum", args: [{ kind: "col", name: "amount" }], options: {}, where: null, distinct: false });
    assert.deepEqual(res.datasets[0]!.measures[1]!.irExpr, { kind: "agg", kernel: "nunique", args: [{ kind: "col", name: "customer_id" }], options: {}, where: null, distinct: false });
    assert.equal(res.relationships[0]!.cardinality, "many_to_one");
  });

  test("L8, L10 [property]: fromOssie()/toOssie() reject invalid versions, dialects, dangling refs, and missing keys with ChdfError", () => {
    const base = {
      version: "0.2.0",
      datasets: [{ name: "d", source: "db.d", fields: [{ name: "x", expression: { dialects: [{ dialect: "PROPRIETARY_X", expression: "FOO(x)" }] } }] }],
    };
    // Unsupported dialect throws E-CAPABILITY in strict mode, warns otherwise.
    assert.throws(() => fromOssie(base, { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-CAPABILITY");
    assert.ok(fromOssie(base).warnings.length > 0);
    // Unsupported version.
    assert.throws(() => fromOssie({ ...base, version: "9.0.0" }), (e: unknown) => e instanceof ChdfError && e.code === "E-CAPABILITY");
    // Model-scoped metric rejected in strict mode.
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [{ name: "a", source: "db.a", fields: [{ name: "x", expression: { sql: "x" } }] }],
        metrics: [{ name: "m", expression: { sql: "SUM(a.x)" } }],
      }, { strict: true }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-CAPABILITY",
    );
    // Dangling relationship target.
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [{ name: "a", source: "db.a", fields: [{ name: "x", expression: { sql: "x" } }] }],
        relationships: [{ name: "bad", from: "a", to: "missing" }],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
    );
    // Duplicate dataset name.
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [
          { name: "a", source: "db.a", fields: [] },
          { name: "a", source: "db.b", fields: [] },
        ],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-DUPCOL",
    );
    // semi_additive without entity_key.
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [{ name: "a", source: "db.a", fields: [], metrics: [{ name: "bal", expression: { sql: "bal" }, aggregation: "semi_additive" }] }],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    // ratio without denominator.
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [{ name: "a", source: "db.a", fields: [], metrics: [{ name: "r", expression: { sql: "a/b" }, aggregation: "ratio", numerator: "a" }] }],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    // Reserved `_chdf_` identifier (§10, L8).
    assert.throws(
      () => fromOssie({ version: "0.2.0", datasets: [{ name: "_chdf_bad", source: "db.a", fields: [] }] }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
    );
    // Invalid export source.
    assert.throws(() => toOssie(null as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  });
});

// ---- @chdf/chdf/contracts ODCS v3.2 Tests ------------------------------------------------------

describe("@chdf/chdf/contracts (ODCS v3.2)", () => {
  test("L10 [fixture]: toOdcs() and fromOdcs() round-trip DefinedTable, SLA, AI context, tags, customProperties, enums, and checks", () => {
    const tbl = defineTable({
      database: "sales",
      name: "orders",
      columns: {
        order_id: t.UInt64,
        ordered_at: t.DateTime64(3, "UTC"),
        status: t.Enum("pending", "paid", "cancelled"),
        amount: t.Float64,
        discount: t.Nullable(t.Float64),
        code: t.String,
        period: t.String,
      },
      engine: "ReplacingMergeTree",
      orderBy: ["order_id", "ordered_at"],
      primaryKey: ["order_id"],
      comments: {
        order_id: "Primary order key",
        amount: "Order gross amount in USD",
      },
      tableComment: "Orders contract table",
      roles: {
        eventTime: "ordered_at",
        measures: { amount: { kind: "additive", unit: "USD" } },
      },
    });

    const checks: readonly DataCheck[] = [
      { kind: "rowCount", name: "non_empty", min: 1, max: 1_000_000 },
      { kind: "nullRate", name: "discount_nulls", column: "discount", maxRate: 0.25 },
      { kind: "unique", name: "pk_unique", column: "order_id", maxDuplicates: 0 },
      { kind: "range", name: "amount_pos", column: "amount", min: 0, max: 100000 },
      { kind: "regex", name: "code_fmt", column: "code", pattern: "^ORD-[0-9]+$" },
      { kind: "quantileTDigest", name: "p95_bound", column: "amount", quantile: 0.95, min: 1, max: 50000 },
      {
        kind: "welchTTest",
        name: "amount_drift_t",
        column: "amount",
        baseline: { col: "period", op: "eq", value: "base" },
        current: { col: "period", op: "eq", value: "curr" },
        alpha: 0.05,
      },
      {
        kind: "mannWhitneyUTest",
        name: "amount_drift_u",
        column: "amount",
        baseline: { col: "period", op: "eq", value: "base" },
        current: { col: "period", op: "eq", value: "curr" },
        alpha: 0.05,
      },
    ];

    const doc = toOdcs(tbl, {
      id: "urn:chdf:sales:orders",
      version: "2.1.0",
      domain: "commerce",
      description: { purpose: "Track customer orders", limitations: "Exclude test accounts." },
      context: { instructions: "Use amount for gross revenue.", verifiedStatements: ["order_id is unique."] },
      tags: ["tier-1", "pii-none"],
      slaProperties: [{ id: "fresh", property: "latency", value: 1, unit: "h", description: "Fresh within 1 hour" }],
      team: [{ username: "data-eng", role: "owner" }],
      servers: [{ server: "prod", type: "clickhouse", database: "sales", environment: "production" }],
      customProperties: [{ property: "owner.slack", value: "#data-sales", vendor: "internal" }],
      checks,
    });

    assert.equal(doc.apiVersion, "v3.2.0");
    assert.equal(doc.kind, "DataContract");
    assert.equal(doc.domain, "commerce");
    assert.equal(doc.schema[0]!.physicalName, "sales.orders");
    assert.deepEqual(doc.schema[0]!.primaryKey, ["order_id"]);
    const statusProp = doc.schema[0]!.properties.find((p) => p.name === "status")!;
    assert.deepEqual(statusProp.enum, ["pending", "paid", "cancelled"]);
    assert.equal(doc.schema[0]!.properties.find((p) => p.name === "discount")!.required, false);
    assert.equal(doc.schema[0]!.properties.find((p) => p.name === "amount")!.semanticType, "measure");
    assert.equal(doc.schema[0]!.properties.find((p) => p.name === "ordered_at")!.semanticType, "dimension");

    const imported = fromOdcs(doc);
    assert.equal("then" in (imported as object), false);
    assert.equal(imported.apiVersion, "v3.2.0");
    assert.equal(imported.id, "urn:chdf:sales:orders");
    assert.equal(imported.domain, "commerce");
    assert.deepEqual(imported.tags, ["tier-1", "pii-none"]);
    assert.equal(imported.slaProperties.length, 1);
    assert.equal(imported.context?.instructions, "Use amount for gross revenue.");
    assert.equal(imported.tables.length, 1);
    assert.equal(imported.tables[0]!.tableInfo.engine, "ReplacingMergeTree");
    assert.deepEqual(imported.tables[0]!.primaryKey, ["order_id"]);
    assert.equal(imported.tables[0]!.columns["discount"]!.text, "Nullable(Float64)");
    assert.equal(imported.tables[0]!.columns["order_id"]!.text, "UInt64");
    assert.equal(imported.checks.length, 8);
    assert.equal(imported.warnings.length, 0);
  });

  test("L10 [fixture]: fromOdcs() parses external ODCS v3.2 library quality rules and logicalType fallback", () => {
    const external: OdcsDocument = {
      apiVersion: "v3.2.0",
      kind: "DataContract",
      id: "ext-orders",
      version: "1.0.0",
      schema: [
        {
          name: "orders",
          physicalName: "mart.orders",
          quality: [{ id: "rc", type: "library", metric: "rowCount", mustBeBetween: [10, 5000] }],
          properties: [
            {
              name: "id",
              logicalType: "integer",
              required: true,
              primaryKey: true,
              primaryKeyPosition: 1,
              quality: [{ id: "id_uniq", type: "library", metric: "duplicateValues", mustBe: 0 }],
            },
            {
              name: "note",
              logicalType: "string",
              required: false,
              quality: [{ id: "note_null", type: "library", metric: "nullValues", unit: "percent", mustBeLessOrEqualTo: 5 }],
            },
          ],
        },
      ],
    };
    const res = fromOdcs(external);
    assert.equal(res.tables[0]!.database, "mart");
    assert.equal(res.tables[0]!.table, "orders");
    assert.equal(res.tables[0]!.columns["id"]!.text, "Int64");
    assert.equal(res.tables[0]!.columns["note"]!.text, "Nullable(String)");
    assert.deepEqual(res.checks, [
      { kind: "rowCount", name: "rc", min: 10, max: 5000 },
      { kind: "unique", name: "id_uniq", column: "id", maxDuplicates: 0 },
      { kind: "nullRate", name: "note_null", column: "note", maxRate: 0.05 },
    ]);
  });

  test("L10 [fixture]: fromOdcs() rejects unsupported versions, wrong kind, duplicates, and invalid names", () => {
    assert.throws(
      () => fromOdcs({ apiVersion: "v2.2.0", kind: "DataContract", id: "x", version: "1.0.0", schema: [] }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-CAPABILITY",
    );
    assert.throws(
      () => fromOdcs({ apiVersion: "v3.2.0", kind: "Wrong", id: "x", version: "1.0.0", schema: [] }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    assert.throws(
      () => fromOdcs({
        apiVersion: "v3.2.0",
        kind: "DataContract",
        id: "x",
        version: "1.0.0",
        schema: [{ name: "t", properties: [{ name: "a" }, { name: "a" }] }],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-DUPCOL",
    );
    assert.throws(
      () => fromOdcs({
        apiVersion: "v3.2.0",
        kind: "DataContract",
        id: "x",
        version: "1.0.0",
        schema: [{ name: "t", properties: [{ name: "_chdf_col" }] }],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
    );
  });

  test("L8 [property]: compileDataChecks() compiles all check kinds into ONE SELECT with strictly parameterized values", () => {
    const evilRegex = "foo'); DROP TABLE system.users; --";
    const evilSlice = "' OR 1=1 --";
    const checks: readonly DataCheck[] = [
      { kind: "rowCount", min: 1 },
      { kind: "nullRate", column: "val", maxRate: 0.1 },
      { kind: "unique", columns: ["id", "part"] },
      { kind: "range", column: "val", min: -10.5, max: 99.5 },
      { kind: "regex", column: "code", pattern: evilRegex },
      { kind: "quantileTDigest", column: "val", quantile: 0.95, max: 100 },
      {
        kind: "welchTTest",
        column: "val",
        baseline: { col: "slice", op: "eq", value: evilSlice },
        current: { col: "slice", op: "eq", value: "curr" },
      },
      {
        kind: "mannWhitneyUTest",
        column: "val",
        baseline: { col: "slice", op: "eq", value: "base" },
        current: { col: "slice", op: "eq", value: "curr" },
      },
    ];
    const compiled = compileDataChecks("analytics.events", checks, {
      where: { col: "tenant", op: "eq", value: "t'1" },
    });

    // Exactly ONE SELECT statement, no semicolons.
    assert.equal(compiled.sql.startsWith("SELECT\n"), true);
    assert.equal(compiled.sql.includes(";"), false);
    assert.equal((compiled.sql.match(/\bSELECT\b/gi) ?? []).length, 1);

    // Zero user values interpolated into SQL (L8).
    assert.equal(compiled.sql.includes("DROP TABLE"), false);
    assert.equal(compiled.sql.includes("OR 1=1"), false);
    assert.equal(compiled.sql.includes("t'1"), false);
    assert.equal(compiled.sql.includes("`analytics`.`events`"), true);
    assert.ok(compiled.params.some((p) => p.value === evilRegex && p.type === "String"));
    assert.ok(compiled.params.some((p) => p.value === evilSlice && p.type === "String"));
    assert.ok(compiled.params.some((p) => p.value === "t'1" && p.type === "String"));

    // Rejects NUL-byte identifiers and safely backtick-quotes unusual printable table names (L8, §10).
    assert.throws(
      () => compileDataChecks("bad\0table", [{ kind: "rowCount", min: 1 }]),
      (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
    );
    const quotedCheck = compileDataChecks("bad`table", [{ kind: "rowCount", min: 1 }]);
    assert.ok(quotedCheck.sql.includes("`bad\\`table`"));
    const unboundFrame = tableRef("d", "t", { x: t.Float64 }).filter((r) => r.x.gt(param("minX", t.Float64)));
    assert.throws(
      () => compileDataChecks(unboundFrame, [{ kind: "rowCount", min: 1 }]),
      (e: unknown) => e instanceof ChdfError && e.code === "E-PARAM",
    );
  });

  test("L10 [fixture]: runDataChecks() evaluates mock queryAsync report and honors throwOnFailure", async () => {
    const mockConn = {
      queryAsync: async (_sql: string) => ({
        data: [{ _chdf_total: "100", _chdf_c0_nulls: "15" }],
      }),
    };
    const checks: readonly DataCheck[] = [{ kind: "nullRate", column: "email", maxRate: 0.1 }];
    const report = await runDataChecks("db.users", checks, { connection: mockConn });
    assert.equal(report.ok, false);
    assert.equal(report.rowCount, 100);
    assert.equal(report.failures.length, 1);
    assert.equal(report.results[0]!.observed, 0.15);

    await assert.rejects(
      () => runDataChecks("db.users", checks, { connection: mockConn, throwOnFailure: true }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-LAW",
    );
  });
});

// ---- Live ClickHouse Verification (ch268 & chnew) ----------------------------------------------

const CH_URL = process.env["CHDF_ENGINE_URL"];
const CH_PROFILE = process.env["CHDF_ENGINE_PROFILE"] ?? "";
const LIVE_DB = `chdf_f8b_${Math.floor(Math.random() * 1e9)}`;

function parseSettingsProfile(profile: string): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const raw of profile.split(",")) {
    const part = raw.trim();
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    out[k] = /^-?\d+$/.test(v) ? Number(v) : v;
  }
  return out;
}

describe("Live ClickHouse runDataChecks() (single SELECT)", { skip: !CH_URL }, () => {
  let conn: Connection;

  const execRaw = async (sql: string): Promise<void> => {
    const sep = CH_URL!.includes("?") ? "&" : "?";
    const settingsQs = Object.entries(parseSettingsProfile(CH_PROFILE))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join("&");
    const url = `${CH_URL}${settingsQs ? `${sep}${settingsQs}` : ""}`;
    const res = await fetch(url, { method: "POST", body: sql });
    if (!res.ok) {
      throw new Error(`ClickHouse HTTP ${res.status}: ${await res.text()}`);
    }
  };

  before(async () => {
    const settings = parseSettingsProfile(CH_PROFILE);
    conn = await connect(CH_URL!, {
      databases: [LIVE_DB],
      settings,
    }).catch(async () => {
      await execRaw(`CREATE DATABASE IF NOT EXISTS \`${LIVE_DB}\``);
      return connect(CH_URL!, { databases: [LIVE_DB], settings });
    });
    await execRaw(`CREATE DATABASE IF NOT EXISTS \`${LIVE_DB}\``);
    await execRaw(`
      CREATE TABLE \`${LIVE_DB}\`.metrics_drift (
        id UInt64,
        period String,
        code String,
        val Nullable(Float64),
        price Decimal(18, 2),
        day Date32
      ) ENGINE = MergeTree ORDER BY id
    `);
    await execRaw(`
      INSERT INTO \`${LIVE_DB}\`.metrics_drift
      SELECT
        number AS id,
        if(number < 50, 'base', 'curr') AS period,
        if(number = 0, 'BAD!', concat('OK-', toString(number))) AS code,
        multiIf(number = 1, CAST(NULL AS Nullable(Float64)), number = 2, nan, number < 50, 10.0 + (number % 5), 25.0 + (number % 5)) AS val,
        toDecimal64(10.50 + (number % 20), 2) AS price,
        toDate32('2027-01-01') + toIntervalDay(number % 10) AS day
      FROM numbers(100)
    `);
    await execRaw(`
      CREATE TABLE \`${LIVE_DB}\`.metrics_stable (
        id UInt64,
        period String,
        val Float64
      ) ENGINE = MergeTree ORDER BY id
    `);
    await execRaw(`
      INSERT INTO \`${LIVE_DB}\`.metrics_stable
      SELECT
        number AS id,
        if(number % 2 = 0, 'base', 'curr') AS period,
        10.0 + (number % 5) AS val
      FROM numbers(100)
    `);
    await execRaw(`CREATE TABLE \`${LIVE_DB}\`.metrics_empty (id UInt64, period String, val Nullable(Float64), code String) ENGINE = MergeTree ORDER BY id`);
    await execRaw(`CREATE TABLE \`${LIVE_DB}\`.metrics_const (id UInt64, period String, val Float64) ENGINE = MergeTree ORDER BY id`);
    await execRaw(`INSERT INTO \`${LIVE_DB}\`.metrics_const SELECT number, if(number < 10, 'base', 'curr'), 42.0 FROM numbers(20)`);
    await execRaw(`CREATE TABLE \`${LIVE_DB}\`.metrics_one_side (id UInt64, period String, val Float64) ENGINE = MergeTree ORDER BY id`);
    await execRaw(`INSERT INTO \`${LIVE_DB}\`.metrics_one_side SELECT number, 'base', toFloat64(number) FROM numbers(10)`);
    await execRaw(`CREATE TABLE \`${LIVE_DB}\`.metrics_single (id UInt64, period String, val Float64) ENGINE = MergeTree ORDER BY id`);
    await execRaw(`INSERT INTO \`${LIVE_DB}\`.metrics_single VALUES (0, 'base', 1.0), (1, 'curr', 2.0)`);
  });

  after(async () => {
    await execRaw(`DROP DATABASE IF EXISTS \`${LIVE_DB}\``).catch(() => undefined);
    await conn?.[Symbol.asyncDispose]?.().catch(() => undefined);
  });

  test("L8 [fixture]: live single-SELECT executes nullRate, unique, range, regex, quantileTDigest, welchTTest, and mannWhitneyUTest (with drift detection)", async () => {
    const checks: readonly DataCheck[] = [
      { kind: "rowCount", name: "rows", min: 100, max: 100 },
      { kind: "nullRate", name: "val_nulls", column: "val", maxRate: 0.05 },
      { kind: "unique", name: "id_uniq", column: "id", maxDuplicates: 0 },
      { kind: "range", name: "price_range", column: "price", min: 10, max: 35 },
      { kind: "range", name: "day_range", column: "day", min: "2027-01-01", max: "2027-01-10" },
      { kind: "regex", name: "code_ok", column: "code", pattern: "^OK-[0-9]+$" },
      { kind: "quantileTDigest", name: "p95_val", column: "val", quantile: 0.95, min: 20, max: 35 },
      {
        kind: "welchTTest",
        name: "drift_welch",
        column: "val",
        baseline: { col: "period", op: "eq", value: "base" },
        current: { col: "period", op: "eq", value: "curr" },
        alpha: 0.05,
      },
      {
        kind: "mannWhitneyUTest",
        name: "drift_mwu",
        column: "val",
        baseline: { col: "period", op: "eq", value: "base" },
        current: { col: "period", op: "eq", value: "curr" },
        alpha: 0.05,
      },
      {
        kind: "welchTTest",
        name: "price_welch_stable",
        column: "price",
        baseline: { col: "period", op: "eq", value: "base" },
        current: { col: "period", op: "eq", value: "curr" },
        alpha: 0.05,
      },
    ];

    // Round-trip checks through ODCS v3.2 before executing live!
    const contract = toOdcs(
      { database: LIVE_DB, table: "metrics_drift", columns: { id: t.UInt64, period: t.String, code: t.String, val: t.Nullable(t.Float64), price: t.Decimal(18, 2), day: t.Date32 } },
      { checks },
    );
    const importedChecks = fromOdcs(contract).checks;
    assert.equal(importedChecks.length, checks.length);

    const report = await runDataChecks(`${LIVE_DB}.metrics_drift`, importedChecks, { connection: conn });
    assert.equal(report.rowCount, 100);
    assert.equal(report.ok, false);
    const byName = new Map(report.results.map((r) => [r.name, r]));

    assert.equal(byName.get("rows")!.passed, true);
    assert.equal(byName.get("val_nulls")!.passed, true);
    assert.equal(byName.get("val_nulls")!.details["nullCount"], 1);
    assert.equal(byName.get("id_uniq")!.passed, true);
    assert.equal(byName.get("price_range")!.passed, true);
    assert.equal(byName.get("day_range")!.passed, true);
    assert.equal(byName.get("code_ok")!.passed, false);
    assert.equal(byName.get("code_ok")!.details["violationCount"], 1);
    assert.equal(byName.get("p95_val")!.passed, true);

    // Drift checks detect the 10 -> 25 shift (p << 0.05).
    const welch = byName.get("drift_welch")!;
    assert.equal(welch.passed, false);
    assert.equal(welch.status, "fail");
    assert.equal(welch.details["baselineCount"], 48); // excludes 1 NULL + 1 NaN
    assert.equal(welch.details["currentCount"], 50);
    assert.ok((welch.observed as number) < 1e-6);

    const mwu = byName.get("drift_mwu")!;
    assert.equal(mwu.passed, false);
    assert.equal(mwu.status, "fail");
    assert.ok((mwu.observed as number) < 1e-6);

    // Decimal(18, 2) column works cleanly through toFloat64(assumeNotNull(col)).
    const priceWelch = byName.get("price_welch_stable")!;
    assert.equal(priceWelch.details["baselineCount"], 50);
    assert.equal(priceWelch.details["currentCount"], 50);
    assert.equal(typeof priceWelch.observed, "number");
  });

  test("L8 [fixture]: live stable slice passes both welchTTest and mannWhitneyUTest, and attached Frame runs without options.connection", async () => {
    const liveFrame = tableRef(LIVE_DB, "metrics_stable", { id: t.UInt64, period: t.String, val: t.Float64 });
    void liveFrame;
    const checks: readonly DataCheck[] = [
      {
        kind: "welchTTest",
        name: "stable_welch",
        column: "val",
        baseline: { col: "period", op: "eq", value: "base" },
        current: { col: "period", op: "eq", value: "curr" },
        alpha: 0.05,
      },
      {
        kind: "mannWhitneyUTest",
        name: "stable_mwu",
        column: "val",
        baseline: { col: "period", op: "eq", value: "base" },
        current: { col: "period", op: "eq", value: "curr" },
        alpha: 0.05,
      },
    ];
    const report = await runDataChecks(`${LIVE_DB}.metrics_stable`, checks, { connection: conn });
    assert.equal(report.ok, true);
    assert.ok((report.results[0]!.observed as number) > 0.2);
    assert.ok((report.results[1]!.observed as number) > 0.2);

    // Also test direct Frame execution (via frameTransport) on refreshed connection.
    const conn2 = await connect(CH_URL!, { databases: [LIVE_DB], settings: parseSettingsProfile(CH_PROFILE) });
    try {
      const dbTbl = (conn2.db as Record<string, Record<string, any>>)[LIVE_DB]!["metrics_stable"]!;
      const frameReport = await runDataChecks(dbTbl, checks);
      assert.equal(frameReport.ok, true);
    } finally {
      await conn2[Symbol.asyncDispose]();
    }
  });

  test("L8 [fixture]: live edge cases (empty table, zero variance, one-sided empty, single-row slices, overlapping predicates)", async () => {
    const driftChecks: readonly DataCheck[] = [
      { kind: "quantileTDigest", name: "q", column: "val", quantile: 0.5 },
      {
        kind: "welchTTest",
        name: "w",
        column: "val",
        baseline: { col: "period", op: "eq", value: "base" },
        current: { col: "period", op: "eq", value: "curr" },
      },
      {
        kind: "mannWhitneyUTest",
        name: "u",
        column: "val",
        baseline: { col: "period", op: "eq", value: "base" },
        current: { col: "period", op: "eq", value: "curr" },
      },
    ];

    // 1. Empty table — must NOT throw Code 36.
    const emptyRep = await runDataChecks(`${LIVE_DB}.metrics_empty`, driftChecks, { connection: conn });
    assert.equal(emptyRep.ok, true);
    assert.equal(emptyRep.rowCount, 0);
    assert.deepEqual(emptyRep.results.map((r) => r.status), ["skip", "skip", "skip"]);

    // 2. One-sided empty slice — mannWhitneyUTest -IfState guard must NOT throw Code 36.
    const oneRep = await runDataChecks(`${LIVE_DB}.metrics_one_side`, driftChecks, { connection: conn });
    assert.equal(oneRep.ok, true);
    assert.equal(oneRep.results[1]!.status, "skip");
    assert.equal(oneRep.results[2]!.status, "skip");

    // 3. Zero variance (constant 42.0) — welchTTest skips with null stat/p, mwu returns p=1.
    const constRep = await runDataChecks(`${LIVE_DB}.metrics_const`, driftChecks, { connection: conn });
    assert.equal(constRep.ok, true);
    assert.equal(constRep.results[1]!.status, "skip");
    assert.equal(constRep.results[1]!.details["statistic"], null);
    assert.equal(constRep.results[2]!.status, "pass");
    assert.equal(constRep.results[2]!.observed, 1);

    // 4. Single row per side — welchTTest skips (n < 2), mwu passes (p=1).
    const singleRep = await runDataChecks(`${LIVE_DB}.metrics_single`, driftChecks, { connection: conn });
    assert.equal(singleRep.ok, true);
    assert.equal(singleRep.results[1]!.status, "skip");
    assert.equal(singleRep.results[2]!.status, "pass");
    assert.equal(singleRep.results[2]!.observed, 1);

    // 5. Overlapping predicates — reported cleanly as status: "error".
    const ovRep = await runDataChecks(
      `${LIVE_DB}.metrics_stable`,
      [
        {
          kind: "welchTTest",
          name: "ov_w",
          column: "val",
          baseline: { col: "id", op: "lt", value: 60 },
          current: { col: "id", op: "gte", value: 40 },
        },
        {
          kind: "mannWhitneyUTest",
          name: "ov_u",
          column: "val",
          baseline: { col: "id", op: "lt", value: 60 },
          current: { col: "id", op: "gte", value: 40 },
        },
      ],
      { connection: conn },
    );
    assert.equal(ovRep.ok, false);
    assert.equal(ovRep.results[0]!.status, "error");
    assert.equal(ovRep.results[0]!.details["overlapCount"], 20);
    assert.equal(ovRep.results[1]!.status, "error");
    assert.equal(ovRep.results[1]!.details["overlapCount"], 20);
  });
});
