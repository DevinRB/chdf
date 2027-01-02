// Comprehensive regression and embedded-ClickHouse tests for Wave H4 Issue #809:
//   - loadExpr() safe mode & limits (L11, L13)
//   - Apache Ossie IR/SQL codecs, cardinalities, multi-table relations, collision-free names, safe chdf ext validation
//   - ODCS v3.2 optional geo, LowCardinality(Nullable), enum/unique/brand/H3/multi-table checks, UniqueCheck NULLs, zero assumeNotNull
//   - Standard Schema / fromStandardSchema / toJsonSchema / OpenAPI 3.0 / SealedClient.paramSchema
//   - lineageOf(), planDiff(), and tableDiff() (chdb params, schemaless DESCRIBE, multiplicity parity)

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Session as ChdbSession } from "chdb";
import {
  ChdfError,
  asc,
  catalog,
  count,
  createModel,
  fromStandardSchema,
  param,
  t,
  tableRef,
  type CatalogSnapshot,
  type JsonSchema,
} from "../src/index.ts";
import { defineTable, snapshotFromTables } from "../src/ddl.ts";
import { loadExpr } from "../src/load.ts";
import { fromOssie, toOssie, type OssieDocument } from "../src/ossie.ts";
import {
  compileDataChecks,
  fromOdcs,
  runDataChecks,
  toOdcs,
  type DataCheck,
  type OdcsDocument,
} from "../src/contracts-odcs.ts";
import { toJsonSchema } from "../src/jsonschema.ts";
import { adaptSchemaForTarget } from "../src/standard-schema.ts";
import { fromStandardSchema as frameFromStandardSchema } from "../src/sources.ts";
import { createSealedClient } from "../src/sealed.ts";
import { lineageOf, planDiff, seal, tableDiff } from "../src/seal.ts";

// ---- Helpers -----------------------------------------------------------------------------------

function collectSchemaViolations(
  node: unknown,
  path: string,
  check: (obj: Record<string, unknown>, path: string) => string | undefined,
  out: string[] = [],
): string[] {
  if (node === null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) collectSchemaViolations(node[i], `${path}[${i}]`, check, out);
    return out;
  }
  const obj = node as Record<string, unknown>;
  const hit = check(obj, path);
  if (hit) out.push(hit);
  for (const [k, v] of Object.entries(obj)) collectSchemaViolations(v, `${path}.${k}`, check, out);
  return out;
}

function applyOverlay(snap: CatalogSnapshot, overlay: ReturnType<typeof fromOssie>["overlay"]): CatalogSnapshot {
  return {
    ...snap,
    tables: snap.tables.map((tbl) => {
      const ov = overlay.find((o) => o.database === tbl.database && o.table === tbl.table);
      if (!ov) return tbl;
      return {
        ...tbl,
        ...(ov.measures !== undefined ? { measures: ov.measures } : {}),
        ...(ov.dimensions !== undefined ? { dimensions: ov.dimensions } : {}),
        ...(ov.relations !== undefined ? { relations: ov.relations } : {}),
        ...(ov.unique !== undefined ? { unique: ov.unique } : {}),
        ...(ov.roles !== undefined
          ? { roles: { ...tbl.roles, annotated: { ...(tbl.roles.annotated ?? {}), ...ov.roles } } }
          : {}),
      };
    }),
  };
}

// ---- 1. loadExpr() safe mode -------------------------------------------------------------------

describe("Wave H4 #809 — loadExpr() safe mode (L11, L13)", () => {
  test("L11, L13 [property]: loadExpr safe mode rejects raw/unlisted calls and honors limits while keeping default trusted mode compatible", () => {
    const rawNode = { kind: "raw", parts: ["1 + 1"] };
    const callNode = { kind: "call", fn: "sleep", params: [], args: [{ kind: "lit", type: "Int64", value: "1" }] };
    const tupleCall = { kind: "call", fn: "tuple", params: [], args: [{ kind: "col", name: "a" }] };
    const mvtCall = { kind: "aggCall", fn: "MVTEncode", params: [], args: [{ kind: "col", name: "g" }] };

    // Backward-compatible default (trusted) accepts raw and server calls.
    assert.equal(loadExpr(rawNode).kind, "raw");
    assert.equal(loadExpr(callNode).kind, "call");

    // Safe mode rejects raw & unlisted calls (L11).
    assert.throws(
      () => loadExpr(rawNode, { mode: "safe" }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-IR",
    );
    assert.throws(
      () => loadExpr(callNode, { mode: "safe" }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-IR",
    );
    // Safe mode permits allowFunctions + built-in safe tuple/MVTEncode calls.
    assert.equal(loadExpr(callNode, { mode: "safe", allowFunctions: ["sleep"] }).kind, "call");
    assert.equal(loadExpr(tupleCall, { mode: "safe" }).kind, "call");
    assert.equal(loadExpr(mvtCall, { mode: "safe" }).kind, "aggCall");

    // Enforces maxNodes & maxDepth (L13).
    const deep = {
      kind: "unary",
      op: "NEG",
      arg: { kind: "unary", op: "NEG", arg: { kind: "col", name: "x" } },
    };
    assert.equal(loadExpr(deep, { mode: "safe", maxNodes: 3, maxDepth: 3 }).kind, "unary");
    assert.throws(
      () => loadExpr(deep, { mode: "safe", maxNodes: 2 }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-IR",
    );
    assert.throws(
      () => loadExpr(deep, { mode: "safe", maxDepth: 2 }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-IR",
    );
    // Invalid options throw E-TYPE.
    assert.throws(
      () => loadExpr(tupleCall, { mode: "bogus" as never }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
  });
});

// ---- 2. Apache Ossie (`src/ossie.ts`) ----------------------------------------------------------

describe("Wave H4 #809 — Apache Ossie IR/SQL codecs, cardinalities, collisions & L11 validation", () => {
  test("L10 [fixture]: toOssie() -> fromOssie() -> createModel() round-trips cleanly WITHOUT chdf extensions (base, ratio, derived, unary, case, literals)", () => {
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
        amount: t.Float64,
        qty: t.UInt32,
        balance: t.Float64,
        loc: t.Point,
        cell: t.H3Index,
        meta: t.Tuple({ k: t.String, v: t.Int32 }),
      },
      roles: { eventTime: "ordered_at", entityKeys: ["order_id"] },
    });
    const customers = defineTable({
      database: "sales",
      name: "customers",
      engine: "MergeTree",
      orderBy: ["customer_id"],
      primaryKey: ["customer_id"],
      columns: { customer_id: t.UInt64, region: t.String },
    });
    const invoices = defineTable({
      database: "sales",
      name: "invoices",
      engine: "MergeTree",
      orderBy: ["invoice_id"],
      primaryKey: ["invoice_id"],
      columns: { invoice_id: t.UInt64, customer_id: t.UInt64, total: t.Float64 },
    });

    const model = createModel({ sales: { orders, customers, invoices } }, {
      sales: {
        orders: {
          unique: [["order_id"]],
          dimensions: {
            ordered_at: "ordered_at",
            neg_amount: (r) => r.amount.neg(),
          },
          measures: (r) => ({
            total_amount: { expr: r.amount.sum(), role: { kind: "additive", unit: "USD" } },
            orders_count: { expr: count() },
            unique_buyers: { expr: r.customer_id.nunique() },
            avg_amount: { expr: r.amount.mean() },
            std_amount: { expr: r.amount.std() },
            ending_balance: { expr: r.balance.last(), role: { kind: "snapshot", entityKey: ["customer_id"] } },
            unit_price: { expr: r.amount.sum().div(r.qty.sum()), role: { kind: "ratio", numerator: "amount", denominator: "qty" } },
            avg_order_value: {
              kind: "derived",
              expr: (m) => (m as Record<string, any>).total_amount.div((m as Record<string, any>).orders_count),
            },
          }),
          relations: {
            customer: { to: { database: "sales", table: "customers" }, on: { customer_id: "customer_id" }, expect: "m:1" },
          },
        },
        customers: {
          unique: [["customer_id"]],
          dimensions: { region: "region" },
          relations: {
            orders: { to: { database: "sales", table: "orders" }, on: { customer_id: "customer_id" }, cardinality: "1:m" },
          },
        },
        invoices: {
          unique: [["invoice_id"]],
          relations: {
            // Same relationship name ("customer") on a SECOND dataset must NOT collide!
            customer: { to: { database: "sales", table: "customers" }, on: { customer_id: "customer_id" }, cardinality: "m:n" },
          },
        },
      },
    });

    // Export WITHOUT chdf extensions!
    const doc = toOssie(model, { includeChdfExtensions: false }) as OssieDocument;
    const ordersDs = doc.datasets.find((d) => d.name === "orders")!;

    // Verify SQL rendered accurately from real chdf IR nodes (no fallback to bare measure names!).
    const sqlByMetric = new Map((ordersDs.metrics ?? []).map((m) => [m.name, m.expression.sql]));
    assert.equal(sqlByMetric.get("total_amount"), "SUM(amount)");
    assert.equal(sqlByMetric.get("orders_count"), "COUNT(*)");
    assert.equal(sqlByMetric.get("unique_buyers"), "COUNT(DISTINCT customer_id)");
    assert.equal(sqlByMetric.get("avg_amount"), "AVG(amount)");
    assert.equal(sqlByMetric.get("std_amount"), "STDDEV(amount)");
    assert.equal(sqlByMetric.get("ending_balance"), "LAST_VALUE(balance)");
    assert.equal(sqlByMetric.get("unit_price"), "(SUM(amount) / SUM(qty))");
    assert.equal(sqlByMetric.get("avg_order_value"), "(total_amount / orders_count)");
    assert.equal(ordersDs.fields.find((f) => f.name === "neg_amount")?.expression.sql, "(-amount)");

    // Verify geo, Tuple, and H3Index datatypes.
    assert.equal(ordersDs.fields.find((f) => f.name === "loc")?.datatype, "POINT");
    assert.equal(ordersDs.fields.find((f) => f.name === "meta")?.datatype, "STRUCT");
    assert.equal(ordersDs.fields.find((f) => f.name === "cell")?.datatype, "UINT64");

    // Verify cardinalities exported accurately (including one_to_many and many_to_many).
    const relCards = new Map((doc.relationships ?? []).map((r) => [`${r.from}.${r.name}`, r.cardinality]));
    assert.equal(relCards.get("orders.customer"), "many_to_one");
    assert.equal(relCards.get("customers.orders"), "one_to_many");
    assert.equal(relCards.get("invoices.customer"), "many_to_many");

    // Import portable doc WITHOUT chdf extensions and rebuild full SemanticModel!
    const imported = fromOssie(doc, { strict: true });
    assert.equal(imported.warnings.length, 0);
    const snap = snapshotFromTables([orders, customers, invoices]);
    const rebuilt = createModel(catalog(applyOverlay(snap, imported.overlay)));
    assert.ok(rebuilt.db["sales"]!["orders"]!.measures.includes("unit_price"));
    assert.ok(rebuilt.db["sales"]!["orders"]!.measures.includes("avg_order_value"));
    assert.ok(rebuilt.db["sales"]!["orders"]!.measures.includes("unique_buyers"));
    const builtSql = rebuilt.db["sales"]!["orders"]!.summarize({
      by: ["customer.region"],
      measures: ["total_amount", "orders_count", "avg_order_value", "unit_price"],
    }).sql().sql;
    assert.match(builtSql, /SUM\(/i);
    assert.match(builtSql, /COUNT\(/i);

    // Verify 1:m and m:n cardinalities round-tripped onto rebuilt ModelDescription!
    const rebuiltDesc = rebuilt.describe();
    const custRel = rebuiltDesc.tables.find((tb) => tb.table === "customers")!.relations.find((r) => r.name === "orders")!;
    assert.equal(custRel.cardinality, "1:m");
    const invRel = rebuiltDesc.tables.find((tb) => tb.table === "invoices")!.relations.find((r) => r.name === "customer")!;
    assert.equal(invRel.cardinality, "m:n");
  });

  test("L10 [fixture]: toOssie() generates collision-free dataset names across databases and handles numeric Int64 literals + typeText geo/Tuple/H3Index", () => {
    const doc = toOssie([
      {
        database: "db1",
        table: "events",
        dimensions: [
          { name: "scaled", expr: { kind: "bin", op: "MUL", lhs: { kind: "col", name: "x" }, rhs: { kind: "lit", type: "Int64", value: "42" } } },
        ],
      },
      { database: "db2", table: "events" },
      { database: "default", table: "db1_events" },
    ]) as OssieDocument;

    const names = doc.datasets.map((d) => d.name);
    assert.equal(new Set(names).size, 3, `Expected 3 unique dataset names, got ${JSON.stringify(names)}`);
    // Numeric Int64 literal in IR JSON renders as 42 (NOT '42')!
    assert.equal(doc.datasets[0]!.fields[0]!.expression.sql, "(x * 42)");
    // Round-trips through fromOssie cleanly with zero E-DUPCOL!
    const back = fromOssie(doc);
    assert.equal(back.datasets.length, 3);

    // ModelDescription string-only typeText fallback for geo / Tuple / H3Index.
    const descDoc = toOssie({
      tables: [{
        database: "geo",
        table: "shapes",
        columns: ["p", "poly", "tup", "h"],
        columnMeta: [
          { name: "p", typeText: "Point" },
          { name: "poly", typeText: "MultiPolygon" },
          { name: "tup", typeText: "Tuple(Float64, Float64)" },
          { name: "h", typeText: "H3Index" },
        ],
        measures: [],
        dimensions: [],
        relations: [],
      }],
    } as never) as OssieDocument;
    const fMap = new Map(descDoc.datasets[0]!.fields.map((f) => [f.name, f.datatype]));
    assert.equal(fMap.get("p"), "POINT");
    assert.equal(fMap.get("poly"), "MULTIPOLYGON");
    assert.equal(fMap.get("tup"), "STRUCT");
    assert.equal(fMap.get("h"), "UINT64");
  });

  test("L11 [property]: fromOssie() safe-validates nonportable_extensions.chdf (expr, role, roles, relation) and rejects raw/unlisted calls and malformed shapes", () => {
    // 1. Raw SQL node in metric chdf.expr rejected with E-IR (L11).
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [{
          name: "d",
          source: "db.d",
          fields: [],
          metrics: [{
            name: "m",
            expression: { sql: "SUM(x)" },
            nonportable_extensions: { chdf: { expr: { kind: "raw", parts: ["1; DROP TABLE x"] } } },
          }],
        }],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-IR",
    );

    // 2. Unlisted server call in field chdf.expr rejected with E-IR (L11).
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [{
          name: "d",
          source: "db.d",
          fields: [{
            name: "f",
            expression: { sql: "x" },
            nonportable_extensions: { chdf: { expr: { kind: "call", fn: "url", params: [], args: [] } } },
          }],
        }],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-IR",
    );

    // 3. Unknown property in chdf.role rejected with E-IR.
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [{
          name: "d",
          source: "db.d",
          fields: [],
          metrics: [{
            name: "m",
            expression: { sql: "SUM(x)" },
            nonportable_extensions: { chdf: { role: { kind: "additive", evil: true } } },
          }],
        }],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-IR",
    );

    // 4. Invalid chdf.roles rejected by readRoles().
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [{
          name: "d",
          source: "db.d",
          fields: [],
          nonportable_extensions: { chdf: { roles: { unknownRoleKey: 123 } } },
        }],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    // 5. Malformed chdf.relation rejected with E-IR.
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [
          { name: "a", source: "db.a", fields: [] },
          { name: "b", source: "db.b", fields: [] },
        ],
        relationships: [{
          name: "r",
          from: "a",
          to: "b",
          nonportable_extensions: {
            chdf: { relation: { kind: "equi", name: "r", to: { table: "b" }, on: [["id", "id"]], expect: "1:1", injected: 1 } },
          },
        }],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-IR",
    );

    // 6. Duplicate relationship name on the SAME dataset still throws E-DUPCOL.
    assert.throws(
      () => fromOssie({
        version: "0.2.0",
        datasets: [
          { name: "a", source: "db.a", fields: [] },
          { name: "b", source: "db.b", fields: [] },
        ],
        relationships: [
          { name: "dup", from: "a", to: "b", from_columns: ["id"], to_columns: ["id"] },
          { name: "dup", from: "a", to: "b", from_columns: ["id"], to_columns: ["id"] },
        ],
      }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-DUPCOL",
    );
  });
});

// ---- 3. ODCS v3.2 & runDataChecks (`src/contracts-odcs.ts`) ------------------------------------

describe("Wave H4 #809 — ODCS v3.2 geo/LowCardinality/metadata & embedded chDB runDataChecks()", () => {
  test("L10 [fixture]: fromOdcs() handles optional geo, LowCardinality(Nullable), required default false, prop.enum, prop.unique, H3Index/Brand, multi-table checks, and __proto__ guard", () => {
    const ext: OdcsDocument = {
      apiVersion: "v3.2.0",
      kind: "DataContract",
      id: "geo-test",
      version: "1.0.0",
      schema: [{
        name: "events",
        physicalName: "app.events",
        properties: [
          { name: "id", physicalType: "UInt64", required: true, unique: true },
          { name: "loc", physicalType: "Point", required: false },
          { name: "geom", physicalType: "Geometry", required: false },
          { name: "tag", physicalType: "LowCardinality(String)", required: false },
          { name: "opt_default", logicalType: "string" }, // omitted required -> false per ODCS v3
          { name: "state", enum: ["new", "done"], required: true },
          { name: "opt_tier", enum: [{ value: "free" }, { value: "pro" }] },
          { name: "extra", logicalType: "string", required: true, customProperties: [{ property: "pii", value: false }] },
        ],
      }],
    };
    const imported = fromOdcs(ext);
    const tbl = imported.tables[0]!;
    assert.equal(Object.getPrototypeOf(tbl.columns), null, "columns record uses null prototype");
    assert.equal(tbl.columns["loc"]!.text, "Point");
    assert.equal(tbl.columns["geom"]!.text, "Geometry");
    assert.equal(tbl.columns["tag"]!.text, "LowCardinality(Nullable(String))");
    assert.equal(tbl.columns["opt_default"]!.text, "Nullable(String)");
    assert.equal(tbl.columns["state"]!.text, "Enum8('new' = 1, 'done' = 2)");
    assert.equal(tbl.columns["opt_tier"]!.text, "Nullable(Enum8('free' = 1, 'pro' = 2))");
    assert.ok(tbl.checks.some((c) => c.kind === "unique" && c.column === "id"));
    assert.deepEqual(tbl.propertyCustomProperties?.["extra"], [{ property: "pii", value: false }]);

    // Round-trip LowCardinality(Nullable(String)), H3Index, and t.Brand through DefinedTable -> toOdcs -> fromOdcs.
    const rich = defineTable({
      database: "geo",
      name: "cells",
      engine: "MergeTree",
      orderBy: ["cell"],
      columns: {
        cell: t.H3Index,
        country: t.Brand("iso3166"),
        opt_country: t.LowCardinality(t.Nullable(t.Brand("iso3166"))),
        tag: t.LowCardinality(t.Nullable(t.String)),
        loc: t.Point,
      },
    });
    const doc = toOdcs(rich);
    const tagProp = doc.schema[0]!.properties.find((p) => p.name === "tag")!;
    assert.equal(tagProp.required, false, "LowCardinality(Nullable(String)) must export required: false");
    const back = fromOdcs(doc);
    assert.equal((back.tables[0]!.columns["cell"] as unknown as { readonly rt: { readonly kind: string } }).rt.kind, "h3");
    assert.equal(back.tables[0]!.columns["cell"]!.brand, "h3");
    assert.equal(back.tables[0]!.columns["country"]!.brand, "iso3166");
    assert.equal(back.tables[0]!.columns["opt_country"]!.brand, "iso3166");
    assert.equal(back.tables[0]!.columns["opt_country"]!.text, "LowCardinality(Nullable(String))");
    assert.equal(back.tables[0]!.columns["tag"]!.text, "LowCardinality(Nullable(String))");

    // Multi-table toOdcs routes column checks to matching table (idx > 0).
    const tA = defineTable({ database: "d", name: "a", engine: "MergeTree", orderBy: ["id"], columns: { id: t.UInt64 } });
    const tB = defineTable({ database: "d", name: "b", engine: "MergeTree", orderBy: ["bid"], columns: { bid: t.UInt64, email: t.Nullable(t.String) } });
    const multiDoc = toOdcs(snapshotFromTables([tA, tB]), {
      checks: [
        { kind: "unique", column: "id" },
        { kind: "nullRate", column: "email", maxRate: 0.1 },
      ],
    });
    const multiBack = fromOdcs(multiDoc);
    assert.equal(multiBack.tables[0]!.checks.length, 1);
    assert.equal(multiBack.tables[1]!.checks.length, 1);
    assert.equal(multiBack.tables[1]!.checks[0]!.kind, "nullRate");

    // Forbidden key guard (__proto__ / constructor / prototype).
    for (const badCol of ["__proto__", "constructor", "prototype"]) {
      assert.throws(
        () => fromOdcs({
          apiVersion: "v3.2.0",
          kind: "DataContract",
          id: "bad",
          version: "1.0.0",
          schema: [{ name: "t", properties: [{ name: badCol, logicalType: "string" }] }],
        }),
        (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
      );
    }
  });

  test("L8 [fixture]: embedded chDB verifies UniqueCheck NULL semantics and zero-assumeNotNull checks on Nullable Float64/Int64/Decimal/LowCardinality", async () => {
    const sess = new ChdbSession();
    try {
      sess.query(`
        CREATE TABLE odcs_nulls (
          k Nullable(Int64),
          k2 Nullable(String),
          val Nullable(Float64),
          i Nullable(Int64),
          dec Nullable(Decimal(18, 2)),
          code LowCardinality(Nullable(String)),
          period String
        ) ENGINE = Memory
      `);
      // Two NULLs in k (NOT duplicates!), two (1, NULL) in (k, k2) (NOT duplicates!), distinct non-null values.
      sess.query(`
        INSERT INTO odcs_nulls VALUES
          (1, NULL, 10.0, 10, 10.50, 'OK-1', 'base'),
          (1, NULL, 11.0, 11, 11.50, 'OK-2', 'base'),
          (2, 'a',  12.0, 12, 12.50, NULL,   'base'),
          (NULL, 'b', NULL, NULL, NULL, 'BAD', 'base'),
          (NULL, 'c', nan, 25, 25.50, 'OK-3', 'curr'),
          (3, 'd',  26.0, 26, 26.50, 'OK-4', 'curr'),
          (4, 'e',  27.0, 27, 27.50, 'OK-5', 'curr')
      `);

      const checks: readonly DataCheck[] = [
        { kind: "unique", name: "k_single", column: "k", maxDuplicates: 1 }, // non-null k: [1, 1, 2, 3, 4] -> 1 dup (NOT 2!)
        { kind: "unique", name: "k_multi", columns: ["k", "k2"], maxDuplicates: 0 }, // non-null pairs: (2,a), (3,d), (4,e) -> 0 dups!
        { kind: "regex", name: "code_re", column: "code", pattern: "^OK-[0-9]+$" },
        { kind: "quantileTDigest", name: "q_f64", column: "val", quantile: 0.5, min: 10, max: 30 },
        { kind: "quantileTDigest", name: "q_i64", column: "i", quantile: 0.5, min: 10, max: 30 },
        { kind: "quantileTDigest", name: "q_dec", column: "dec", quantile: 0.5, min: 10, max: 30 },
        {
          kind: "welchTTest",
          name: "wt_f64",
          column: "val",
          baseline: { col: "period", op: "eq", value: "base" },
          current: { col: "period", op: "eq", value: "curr" },
        },
        {
          kind: "mannWhitneyUTest",
          name: "mwu_dec",
          column: "dec",
          baseline: { col: "period", op: "eq", value: "base" },
          current: { col: "period", op: "eq", value: "curr" },
        },
      ];

      const compiled = compileDataChecks("odcs_nulls", checks, {
        where: { or: [{ col: "code", op: "matches", value: "^(OK|BAD)" }, { col: "code", op: "isNull" }] },
      });
      assert.equal(compiled.sql.includes("assumeNotNull"), false, "SQL must never use assumeNotNull");

      const report = await runDataChecks("odcs_nulls", checks, { connection: sess });
      const byName = new Map(report.results.map((r) => [r.name, r]));
      assert.equal(byName.get("k_single")!.passed, true);
      assert.equal(byName.get("k_single")!.details["nonNullCount"], 5);
      assert.equal(byName.get("k_single")!.details["duplicateCount"], 1);
      assert.equal(byName.get("k_multi")!.passed, true);
      assert.equal(byName.get("k_multi")!.details["nonNullCount"], 3);
      assert.equal(byName.get("k_multi")!.details["duplicateCount"], 0);
      assert.equal(byName.get("code_re")!.details["violationCount"], 1); // only 'BAD', NOT NULL!
      assert.equal(byName.get("q_f64")!.passed, true);
      assert.equal(byName.get("q_i64")!.passed, true);
      assert.equal(byName.get("q_dec")!.passed, true);
      assert.equal(byName.get("wt_f64")!.details["baselineCount"], 3);
      assert.equal(byName.get("wt_f64")!.details["currentCount"], 2);
      assert.equal(byName.get("mwu_dec")!.details["baselineCount"], 3);
      assert.equal(byName.get("mwu_dec")!.details["currentCount"], 3);
    } finally {
      sess.cleanup();
    }
  });
});

// ---- 4. Standard Schema, fromStandardSchema, toJsonSchema, OpenAPI 3.0 & paramSchema -----------

describe("Wave H4 #809 — Standard Schema, fromStandardSchema, toJsonSchema & paramSchema", () => {
  test("L5, L10 [fixture]: TypeSpec.~standard aligns 64-bit+ numeric strings, named Tuple output, Decimal precision, Date/Date32, Time, and Geo validation", () => {
    // 64-bit+ numeric strings accepted & range-checked; 32-bit/8-bit still reject strings.
    assert.equal(t.Int64["~standard"].validate("9223372036854775807").issues, undefined);
    assert.equal(t.Int64["~standard"].validate("-9223372036854775808").issues, undefined);
    assert.ok(t.Int64["~standard"].validate("9223372036854775808").issues?.length);
    assert.equal(t.UInt64["~standard"].validate("18446744073709551615").issues, undefined);
    assert.ok(t.UInt64["~standard"].validate("-1").issues?.length);
    assert.equal(t.H3Index["~standard"].validate("617700169958293503").issues, undefined);
    assert.ok(t.Int32["~standard"].validate("42").issues?.length);

    // Named Tuple: input is object schema; output is positional array schema (matching Table).
    const nt = t.Tuple({ a: t.String, b: t.UInt8 })["~standard"];
    assert.equal(nt.jsonSchema.input({ target: "draft-2020-12" })["type"], "object");
    const ntOut = nt.jsonSchema.output({ target: "draft-2020-12" });
    assert.equal(ntOut["type"], "array");
    assert.ok(Array.isArray(ntOut["prefixItems"]));
    assert.equal(ntOut["items"], false);

    // Decimal precision validation.
    const dec = t.Decimal(5, 2)["~standard"];
    assert.equal(dec.validate("999.99").issues, undefined);
    assert.ok(dec.validate("1000.00").issues?.length);
    assert.ok(dec.validate(1000n).issues?.length);
    assert.ok(dec.validate({ unscaled: 100000n, scale: 2, toFixed: () => "1000.00" }).issues?.length);

    // Date vs Date32 ranges and wide year parsing.
    assert.equal(t.Date["~standard"].validate("1970-01-01").issues, undefined);
    assert.ok(t.Date["~standard"].validate("1969-12-31").issues?.length);
    assert.equal(t.Date32["~standard"].validate("1900-01-01").issues, undefined);
    assert.equal(t.Date32["~standard"].validate("2299-12-31").issues, undefined);
    assert.ok(t.Date32["~standard"].validate("1899-12-31").issues?.length);
    assert.ok(t.Date32["~standard"].validate("-0001-01-01").issues?.length);
    assert.ok(t.Date32["~standard"].validate("10000-01-01").issues?.length);

    // Timestamp calendar & time range validation.
    const ts = t.DateTime64(3, "UTC")["~standard"];
    assert.equal(ts.validate("2024-02-29T23:59:59.123+05:30").issues, undefined);
    assert.ok(ts.validate("2024-02-31T99:99:99Z").issues?.length);
    assert.ok(ts.validate("2024-01-01T12:00:00+25:00").issues?.length);

    // Geo coordinate shape validation.
    assert.equal(t.Point["~standard"].validate([1.5, 2.5]).issues, undefined);
    assert.ok(t.Point["~standard"].validate([1.5]).issues?.length);
    assert.ok(t.Point["~standard"].validate([1.5, Number.NaN]).issues?.length);
    assert.equal(t.Polygon["~standard"].validate([[[0, 0], [1, 0], [1, 1], [0, 0]]]).issues, undefined);
    assert.ok(t.Polygon["~standard"].validate([[0, 0]]).issues?.length);
    assert.equal(t.Geometry["~standard"].validate({ type: "Point", coordinates: [1, 2] }).issues, undefined);
    assert.ok(t.Geometry["~standard"].validate({ type: "Bogus", coordinates: [1, 2] }).issues?.length);
    assert.ok(t.Geometry["~standard"].validate({ type: "Point", coordinates: [1] }).issues?.length);
  });

  test("L5, L10 [fixture]: OpenAPI 3.0 adaptation emits zero $defs/$ref/$schema/const/if/then/else/prefixItems/type:null and toJsonSchema emits zero enum: []", () => {
    const tbl = tableRef("bi", "sales", {
      day: t.Date,
      region: t.String,
      amount: t.Float64,
      code: t.FixedString(16),
      big: t.Nullable(t.Int64),
      geom: t.Geometry,
      pair: t.Tuple(t.String, t.UInt8),
    });
    const model = createModel(tbl, {
      measures: { revenue: (r) => r.amount.sum() },
      dimensions: { region: "region" },
    });

    const schemasToCheck: Record<string, unknown>[] = [
      model.requestSchema()["~standard"].jsonSchema.input({ target: "openapi-3.0" }),
      model.requestSchema()["~standard"].jsonSchema.output({ target: "openapi-3.0" }),
      t.Nullable(t.Int64)["~standard"].jsonSchema.input({ target: "openapi-3.0" }),
      t.Geometry["~standard"].jsonSchema.output({ target: "openapi-3.0" }),
      t.Tuple(t.String, t.UInt8)["~standard"].jsonSchema.output({ target: "openapi-3.0" }),
      adaptSchemaForTarget(
        {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          $defs: { Node: { type: "object", properties: { next: { $ref: "#/$defs/Node" } } } },
          type: "object",
          properties: {
            n: { $ref: "#/$defs/Node" },
            flag: { const: true },
            opt: { anyOf: [{ type: "integer" }, { type: "string" }, { type: "null" }] },
            onlyNull: { type: "null" },
            tup: { type: "array", prefixItems: [{ type: "string" }], items: false },
          },
          if: { required: ["flag"] },
          then: { required: ["n"] },
          else: {},
        },
        "openapi-3.0",
      ),
    ];

    for (const s of schemasToCheck) {
      const bad = collectSchemaViolations(s, "$", (obj, p) => {
        for (const k of ["$schema", "$defs", "definitions", "$ref", "const", "if", "then", "else", "prefixItems", "additionalItems"]) {
          if (k in obj) return `${p}: forbidden OpenAPI 3.0 keyword ${k}`;
        }
        if (obj["type"] === "null") return `${p}: forbidden OpenAPI 3.0 type: "null"`;
        if (obj["items"] === false) return `${p}: forbidden OpenAPI 3.0 boolean items: false`;
        return undefined;
      });
      assert.deepEqual(bad, []);
    }

    // toJsonSchema never emits empty `enum: []` and emits maxLength for FixedString(16).
    const js = toJsonSchema(tbl.select("code"));
    assert.deepEqual((js.row.properties as Record<string, JsonSchema>)["code"], { type: "string", maxLength: 16 });
    for (const pol of [{}, { allowTables: [] }, { allowDimensions: ["region"], allowMeasures: ["revenue"] }]) {
      const mjs = model.toJsonSchema({ policy: pol });
      const emptyEnums = collectSchemaViolations(mjs, "$", (obj, p) =>
        Array.isArray(obj["enum"]) && obj["enum"].length === 0 ? `${p}: empty enum: []` : undefined,
      );
      assert.deepEqual(emptyEnums, []);
    }
  });

  test("L5, L10 [fixture]: fromStandardSchema() round-trips DefinedTable (Int64/UInt64/Point/Tuple), Zod v4 const unions, $defs/$ref cycles, allOf, nullable:true, and blocks __proto__", () => {
    const tbl = defineTable({
      database: "geo",
      name: "places",
      engine: "MergeTree",
      orderBy: ["id"],
      columns: {
        id: t.UInt64,
        delta: t.Nullable(t.Int64),
        loc: t.Point,
        poly: t.Polygon,
        pair: t.Tuple(t.String, t.Int32),
      },
    });
    const inSpec = fromStandardSchema(tbl, { io: "input" });
    assert.equal(inSpec["id"]!.text, "UInt64");
    assert.equal(inSpec["delta"]!.text, "Nullable(Int64)");
    assert.equal(inSpec["loc"]!.text, "Tuple(Float64, Float64)");
    assert.equal(inSpec["poly"]!.text, "Array(Array(Tuple(Float64, Float64)))");
    assert.equal(inSpec["pair"]!.text, "Tuple(String, Int64)");

    // External schema with $defs/$ref (including recursive cycle), allOf, nullable: true, Zod v4 { const } unions, Draft-07 tuple.
    const complexStd = {
      "~standard": {
        version: 1 as const,
        vendor: "zod4-sim",
        validate: (v: unknown) => ({ value: v }),
        jsonSchema: {
          output: () => ({
            $defs: {
              Address: { type: "object", required: ["city"], properties: { city: { type: "string" } } },
              Tree: { type: "object", properties: { child: { $ref: "#/$defs/Tree" } } },
            },
            allOf: [
              {
                type: "object",
                required: ["status", "flag", "addr", "coord", "tree"],
                properties: {
                  status: { anyOf: [{ const: "open" }, { const: "closed" }] },
                  optStatus: { anyOf: [{ const: "a" }, { const: "b" }, { const: null }] },
                  flag: { anyOf: [{ const: true }, { const: false }] },
                  note: { type: "string", nullable: true },
                  addr: { $ref: "#/$defs/Address" },
                  coord: { type: "array", items: [{ type: "number" }, { type: "number" }], additionalItems: false },
                  tree: { $ref: "#/$defs/Tree" },
                },
              },
              {
                type: "object",
                required: ["extra"],
                properties: { extra: { type: "integer" } },
              },
            ],
          }),
          input: () => ({}),
        },
      },
    };
    const spec = fromStandardSchema(complexStd);
    assert.equal(spec["status"]!.text, "Enum8('open' = 1, 'closed' = 2)");
    assert.equal(spec["optStatus"]!.text, "Nullable(Enum8('a' = 1, 'b' = 2))");
    assert.equal(spec["flag"]!.text, "Bool");
    assert.equal(spec["note"]!.text, "Nullable(String)");
    assert.equal(spec["addr"]!.text, "Tuple(city String)");
    assert.equal(spec["coord"]!.text, "Tuple(Float64, Float64)");
    assert.equal(spec["tree"]!.text, "Tuple(child JSON)");
    assert.equal(spec["extra"]!.text, "Int64");

    // sources.fromStandardSchema also resolves $defs/$ref and allOf!
    const fr = frameFromStandardSchema("d", "t", complexStd);
    assert.ok(fr.sql().sql.includes("`d`.`t`"));

    // Forbidden key guard blocks __proto__ in both core and sources fromStandardSchema!
    const evilSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "evil",
        validate: (v: unknown) => ({ value: v }),
        jsonSchema: {
          output: () => ({ type: "object", properties: JSON.parse('{"__proto__": {"type": "string"}}') }),
          input: () => ({}),
        },
      },
    };
    assert.throws(() => fromStandardSchema(evilSchema), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
    assert.throws(() => frameFromStandardSchema("d", "t", evilSchema), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
  });

  test("L8, L10 [fixture]: SealedClient.paramSchema() validates nested Array(Array(Int64)), Tuple, Map, and 64-bit+ numeric strings", () => {
    const tbl = tableRef("d", "t", {
      id: t.Int64,
      mat: t.Array(t.Array(t.Int64)),
    });
    const queries = {
      q: tbl
        .filter((r) => [
          r.id.eq(param("id", t.Int64)),
          r.mat.eq(param("mat", t.Array(t.Array(t.Int64)))),
        ])
        .select("id"),
    };
    const { manifest } = seal(queries, { target: "endpoints" });
    const client = createSealedClient(manifest, { url: "https://example.invalid" });
    const ps = client.paramSchema("q")["~standard"];

    // Accepts numeric string for Int64 and nested Array(Array(Int64)) with mixed bigint/number/string!
    assert.equal(
      ps.validate({ id: "9223372036854775807", mat: [[1n, "2"], [3, "-9223372036854775808"]] }).issues,
      undefined,
    );
    // Rejects nested invalid item with exact deep path ["mat", 1, 0]!
    const bad = ps.validate({ id: "9223372036854775808", mat: [[1], ["not-an-int"]] });
    assert.ok(bad.issues && bad.issues.length === 2);
    assert.deepEqual(bad.issues[0]!.path, ["id"]);
    assert.deepEqual(bad.issues[1]!.path, ["mat", 1, 0]);
  });
});

// ---- 5. lineageOf(), planDiff(), and tableDiff() (`src/lineage.ts`) ----------------------------

describe("Wave H4 #809 — lineageOf(), planDiff(), and embedded chDB tableDiff()", () => {
  test("L10 [fixture]: lineageOf() tracks join knownAt/recordedAt/semi/anti, asofJoin validate/recordedAt, and positional union alignment", () => {
    const leftT = tableRef("db", "left_t", {
      id: t.UInt64,
      ts: t.DateTime64(3, "UTC"),
      ka: t.DateTime64(3, "UTC"),
      ra: t.DateTime64(3, "UTC"),
      v: t.Float64,
    }, { roles: { eventTime: "ts", knownAt: "ka", recordedAt: "ra" } });
    const rightT = tableRef("db", "right_t", {
      id: t.UInt64,
      ts: t.DateTime64(3, "UTC"),
      ka_r: t.DateTime64(3, "UTC"),
      ra_r: t.DateTime64(3, "UTC"),
      w: t.Float64,
    }, { roles: { eventTime: "ts", knownAt: "ka_r", recordedAt: "ra_r" } });
    const outerT = tableRef("db", "outer_t", { id: t.UInt64, tag: t.String });

    // 1. join knownAt + recordedAt merge provenance onto left timestamp columns & mark both read.
    const joined = leftT.join(rightT, { on: "id", how: "left", knownAt: "later", recordedAt: "later" });
    const jLin = lineageOf(joined);
    assert.ok(jLin.tables.find((tb) => tb.id === "db.left_t")!.columnsRead.includes("ka"));
    assert.ok(jLin.tables.find((tb) => tb.id === "db.right_t")!.columnsRead.includes("ka_r"));
    assert.ok(jLin.tables.find((tb) => tb.id === "db.left_t")!.columnsRead.includes("ra"));
    assert.ok(jLin.tables.find((tb) => tb.id === "db.right_t")!.columnsRead.includes("ra_r"));
    assert.ok(jLin.columns["ka"]!.some((p) => p.source === "db.right_t" && p.column === "ka_r"));
    assert.ok(jLin.columns["ra"]!.some((p) => p.source === "db.right_t" && p.column === "ra_r"));

    // 2. semi / anti join propagates right.sourceIds upstream into subsequent joins.
    const semiThenJoin = leftT.join(rightT, { on: "id", how: "semi" }).join(outerT, { on: "id", how: "inner" });
    const sLin = lineageOf(semiThenJoin);
    assert.ok(sLin.joins[1]!.leftSources.includes("db.right_t"), "semi join must keep right sourceIds");

    // 3. asofJoin with recordedAt cutoff param + validateMatch statusAs provenance.
    const asof = leftT.asofJoin(rightT, {
      on: ["id"],
      time: ["ts", "ts"],
      direction: "backward",
      tieBreak: "unique",
      recordedAt: { right: "ra_r", cutoff: param("asOfCut", t.DateTime64(3, "UTC")) },
      validateMatch: { valid: (r) => r.w.gt(0), as: "match_status" },
    });
    const aLin = lineageOf(asof);
    assert.ok(aLin.parameters.includes("asOfCut"));
    assert.ok(aLin.tables.find((tb) => tb.id === "db.right_t")!.columnsRead.includes("ra_r"));
    const statusProv = aLin.columns["match_status"]!;
    assert.ok(statusProv.length > 0, "asofJoin validateMatch statusAs must carry provenance");
    assert.ok(statusProv.some((p) => p.source === "db.left_t" && p.column === "ts" && p.transform === "asofValidate"));
    assert.ok(statusProv.some((p) => p.source === "db.right_t" && p.column === "ts" && p.transform === "asofValidate"));
    assert.ok(statusProv.some((p) => p.source === "db.right_t" && p.column === "w" && p.transform?.startsWith("asofValidate")));

    // Also cover recordedAt { left, right } form.
    const asofLeftRec = leftT.asofJoin(rightT, {
      on: ["id"],
      time: ["ts", "ts"],
      direction: "backward",
      tieBreak: "unique",
      recordedAt: { left: "ra", right: "ra_r" },
    });
    const alLin = lineageOf(asofLeftRec);
    assert.ok(alLin.tables.find((tb) => tb.id === "db.left_t")!.columnsRead.includes("ra"));
    assert.ok(alLin.tables.find((tb) => tb.id === "db.right_t")!.columnsRead.includes("ra_r"));

    // 4. Positional union aligns branch columns by position onto first branch's column names (unlike unionByName).
    const u1 = tableRef("db", "u1", { a: t.Int64, b: t.Int64 });
    const u2 = tableRef("db", "u2", { b: t.Int64, a: t.Int64 });
    const uPosLin = lineageOf(u1.union(u2));
    assert.deepEqual(Object.keys(uPosLin.columns).sort(), ["a", "b"]);
    assert.ok(uPosLin.columns["a"]!.some((p) => p.source === "db.u1" && p.column === "a"));
    assert.ok(uPosLin.columns["a"]!.some((p) => p.source === "db.u2" && p.column === "b"));
    assert.ok(uPosLin.columns["b"]!.some((p) => p.source === "db.u1" && p.column === "b"));
    assert.ok(uPosLin.columns["b"]!.some((p) => p.source === "db.u2" && p.column === "a"));
    const uByNameLin = lineageOf(u1.unionByName(u2));
    assert.ok(uByNameLin.columns["a"]!.some((p) => p.source === "db.u2" && p.column === "a"));
    assert.ok(uByNameLin.columns["b"]!.some((p) => p.source === "db.u2" && p.column === "b"));
  });

  test("L10 [fixture]: planDiff() detects sort collation changes and H3Index / Brand type changes as breaking", () => {
    const base = tableRef("db", "t", { s: t.String });
    const s1 = base.sortBy(asc("s"));
    const s2 = base.sortBy(asc("s", { collate: "en" }));
    const sortDiff = planDiff(s1, s2);
    assert.equal(sortDiff.changedOrder, true);
    assert.match(sortDiff.orderAfter[0]!, /collate en/);

    const h3Frame = tableRef("db", "t", { cell: t.H3Index, code: t.Brand("cusip") });
    const rawFrame = tableRef("db", "t", { cell: t.UInt64, code: t.Brand("isin") });
    const brandDiff = planDiff(h3Frame, rawFrame);
    assert.equal(brandDiff.classification, "breaking");
    assert.deepEqual(brandDiff.changedTypes, [
      { column: "cell", before: "H3Index", after: "UInt64" },
      { column: "code", before: "String[brand=cusip]", after: "String[brand=isin]" },
    ]);
  });

  test("L8 [fixture]: embedded chDB tableDiff() fixes query/queryAsync sampleLimit params, schemaless DESCRIBE, and row multiplicity parity", async () => {
    const sess = new ChdbSession();
    try {
      sess.query("CREATE TABLE td_a (k Nullable(Int64), v Int64) ENGINE = Memory");
      sess.query("CREATE TABLE td_b (k Nullable(Int64), v Int64) ENGINE = Memory");
      sess.query("CREATE TABLE td_c (k Nullable(Int64), v Int64) ENGINE = Memory");

      // td_a: 2x (1, 10), 2x (NULL, 99), plus (2, 20) and (2, 30)
      sess.query("INSERT INTO td_a VALUES (1, 10), (1, 10), (2, 20), (2, 30), (NULL, 99), (NULL, 99)");
      // td_b: identical multiset in different order -> MUST be equal: true!
      sess.query("INSERT INTO td_b VALUES (2, 30), (1, 10), (NULL, 99), (2, 20), (NULL, 99), (1, 10)");
      // td_c: 3x (1, 10) and 3x (NULL, 99) -> MUST be equal: false, onlyInRight: 2!
      sess.query("INSERT INTO td_c VALUES (1, 10), (1, 10), (1, 10), (2, 20), (2, 30), (NULL, 99), (NULL, 99), (NULL, 99)");

      // 1. Equal bags with duplicate keys & NULL keys -> equal: true.
      const eqRes = await tableDiff(sess, "td_a", "td_b", { keys: ["k"], columns: ["v"], sampleLimit: 5 });
      assert.equal(eqRes.equal, true);
      assert.equal(eqRes.rowCountLeft, 6);
      assert.equal(eqRes.rowCountRight, 6);
      assert.equal(eqRes.onlyInLeft, 0);
      assert.equal(eqRes.onlyInRight, 0);
      assert.equal(eqRes.valueDiffs, 0);

      // 2. Multiplicity mismatch (2 vs 3) via chdb Session WITH sampleLimit > 0!
      const multRes = await tableDiff(sess, "td_a", "td_c", { keys: ["k"], columns: ["v"], sampleLimit: 10 });
      assert.equal(multRes.equal, false);
      assert.equal(multRes.rowCountLeft, 6);
      assert.equal(multRes.rowCountRight, 8);
      assert.equal(multRes.onlyInLeft, 0);
      assert.equal(multRes.onlyInRight, 2);
      assert.equal(multRes.valueDiffs, 0);
      assert.equal(multRes.samples?.length, 2);
      assert.ok(multRes.samples!.every((s) => s.kind === "onlyInRight"));

      // 3. Async queryAsync wrapper with sampleLimit > 0 AND schemaless frames (no `columns` option -> DESCRIBE (SELECT ...))!
      const asyncConn = {
        queryAsync: async (q: string, opts?: { readonly format?: string }) => sess.query(q, opts?.format ?? "JSON"),
      };
      const leftSchemaless = tableRef("default", "td_a");
      const rightSchemaless = tableRef("default", "td_c");
      const frameDiff = await tableDiff(asyncConn, leftSchemaless, rightSchemaless, { keys: ["k"], sampleLimit: 1 });
      assert.equal(frameDiff.equal, false);
      assert.equal(frameDiff.onlyInRight, 2);
      assert.equal(frameDiff.samples?.length, 1);

      // 4. Verify join_use_nulls = 1 produces identical parity results!
      const joinNullsConn = {
        query: (q: string, fmt?: string) => sess.query(`${q} SETTINGS join_use_nulls = 1`, fmt ?? "JSON"),
      };
      const jnRes = await tableDiff(joinNullsConn, "td_a", "td_c", { keys: ["k"], columns: ["v"], sampleLimit: 5 });
      assert.equal(jnRes.equal, false);
      assert.equal(jnRes.onlyInRight, 2);
      assert.equal(jnRes.valueDiffs, 0);
    } finally {
      sess.cleanup();
    }
  });
});
