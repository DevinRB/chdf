// Tests for @chdf/chdf/sources schema hydration exports (Wave B2, issue #707, ADR 0232):
// typesOf, typesDirOf, moduleOf, fromDdl, and dependency-free fromStandardSchema.

import assert from "node:assert/strict";
import { test } from "node:test";
import { catalog, ChdfError, t } from "../src/index.ts";
import {
  catalogTable,
  fromDdl,
  fromStandardSchema,
  moduleOf,
  s3Tables,
  typesDirOf,
  typesOf,
} from "../src/sources.ts";

test("L10 [fixture]: (§4.6) @chdf/chdf/sources exports typesOf, typesDirOf, moduleOf, and fromDdl with options and legacy overloads", () => {
  const snap = fromDdl(
    `
      CREATE TABLE shop.orders (
        id UInt64,
        status Enum8('paid' = 1, 'refunded' = 2),
        total Decimal(12, 2)
      ) ENGINE = MergeTree ORDER BY id;
      CREATE DICTIONARY shop.currencies (
        code FixedString(3),
        rate Float64
      ) PRIMARY KEY code SOURCE(NULL()) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(0);
    `,
    { pulledAt: "2026-12-31T00:00:00Z" },
  );
  catalog(snap);

  // Options overload (default typeName "Chdf", contracts "@chdf/chdf", docs true)
  const dtsDefault = typesOf(snap);
  assert.match(dtsDefault, /import type \{ .* \} from "@chdf\/chdf";/);
  assert.match(dtsDefault, /export type Chdf =/);
  assert.match(dtsDefault, /export type ChdfDictionaries =/);
  assert.match(dtsDefault, /`shop\.orders` · MergeTree/);
  assert.match(dtsDefault, /Sorting key: \(id\)/);

  // Options overload with custom typeName/contracts/docs:false
  const dtsCustom = typesOf(snap, { typeName: "Shop", contracts: "my-chdf", docs: false });
  assert.match(dtsCustom, /from "my-chdf";/);
  assert.match(dtsCustom, /export type Shop =/);
  assert.doesNotMatch(dtsCustom, /\/\*\*/);

  // Legacy 3-arg positional overload keeps docs default false
  const dtsLegacy = typesOf(snap, "LegacyShop", "@chdf/chdf");
  assert.match(dtsLegacy, /export type LegacyShop =/);
  assert.doesNotMatch(dtsLegacy, /\/\*\*/);

  // typesDirOf options overload + legacy overload
  const files = typesDirOf(snap, { typeName: "DirShop", contracts: "@chdf/chdf" });
  assert.ok(files["shop.d.ts"]);
  assert.ok(files["index.d.ts"]);
  assert.match(files["shop.d.ts"]!, /export type DirShop_shopDictionaries =/);
  assert.match(files["index.d.ts"]!, /export type DirShopDictionaries =/);
  const legacyFiles = typesDirOf(snap, "DirLegacy", "@chdf/chdf");
  assert.match(legacyFiles["index.d.ts"]!, /export type DirLegacy =/);

  // moduleOf single self-contained module
  const mod = moduleOf(snap, { typeName: "ShopCatalog", contracts: "@chdf/chdf" });
  assert.match(mod, /export const snapshot: CatalogSnapshot =/);
  assert.match(mod, /export const db: Catalog<ShopCatalog>\["db"\] =/);
  assert.match(mod, /export function connectCatalog\(/);
  assert.match(mod, /export type ShopCatalogDictionaries =/);
});

test("L10 [fixture]: (§4.6) fromStandardSchema converts Standard JSON Schema v1, plain JSON Schema, Zod-like, and Valibot-like schemas into typed Frames without runtime Zod", () => {
  // 1. Standard JSON Schema v1 (`~standard.jsonSchema.output` / `input`)
  const stdSchema = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (v: unknown) => ({ value: v }),
      jsonSchema: {
        output: () => ({
          type: "object",
          required: ["id", "created_at", "status"],
          properties: {
            id: { type: "string", format: "uuid" },
            created_at: { type: "string", format: "date-time" },
            event_date: { type: "string", format: "date" },
            status: { enum: ["open", "closed"] },
            amount: { anyOf: [{ type: "number" }, { type: "null" }] },
            retries: { type: ["integer", "null"] },
            active: { type: "boolean" },
            tags: { type: "array", items: { type: "string" } },
            labels: { type: "object", additionalProperties: { type: "string" } },
            meta: {
              type: "object",
              required: ["source"],
              properties: { source: { type: "string" }, rank: { type: "integer" } },
            },
          },
        }),
        input: () => ({
          type: "object",
          required: ["raw_id"],
          properties: { raw_id: { type: "string" } },
        }),
      },
    },
  };
  const stdFrame = fromStandardSchema("analytics", "tickets", stdSchema, {
    roles: { eventTime: "created_at" },
  });
  const byName = new Map(stdFrame.info().fields.map((f) => [f.name, f]));
  assert.equal(byName.get("id")?.typeText, "UUID");
  assert.equal(byName.get("created_at")?.typeText, "DateTime64(3, 'UTC')");
  assert.equal(byName.get("event_date")?.typeText, "Nullable(Date32)");
  assert.equal(byName.get("status")?.typeText, "Enum8('open' = 1, 'closed' = 2)");
  assert.equal(byName.get("amount")?.typeText, "Nullable(Float64)");
  assert.equal(byName.get("retries")?.typeText, "Nullable(Int64)");
  assert.equal(byName.get("active")?.typeText, "Nullable(Bool)");
  assert.equal(byName.get("tags")?.typeText, "Array(String)");
  assert.equal(byName.get("labels")?.typeText, "Map(String, String)");
  assert.match(byName.get("meta")?.typeText ?? "", /^Tuple\(/);
  assert.ok(stdFrame.info().fields.find((f) => f.name === "created_at")?.roles.includes("eventTime"));
  assert.match(stdFrame.sql().sql, /FROM `analytics`\.`tickets`/);

  // `io: "input"` and `objectsAsJson: true`
  const inputFrame = fromStandardSchema("analytics", "tickets_in", stdSchema, { io: "input" });
  assert.deepEqual(inputFrame.info().fields.map((f) => f.name), ["raw_id"]);
  const jsonObjFrame = fromStandardSchema("analytics", "tickets_json", {
    type: "object",
    required: ["meta"],
    properties: { meta: { type: "object", properties: { a: { type: "string" } } } },
  }, { objectsAsJson: true });
  assert.equal(jsonObjFrame.info().fields[0]?.typeText, "JSON");

  // 2. Zod v3-like object schema (no runtime Zod dependency)
  const zodV3Like = {
    _def: {
      typeName: "ZodObject",
      shape: () => ({
        user_id: { _def: { typeName: "ZodString", checks: [{ kind: "uuid" }] } },
        age: { _def: { typeName: "ZodOptional", innerType: { _def: { typeName: "ZodNumber", checks: [{ kind: "int" }] } } } },
        score: { _def: { typeName: "ZodNumber", checks: [] } },
        role: { _def: { typeName: "ZodEnum", values: ["admin", "viewer"] } },
        tags: { _def: { typeName: "ZodArray", type: { _def: { typeName: "ZodString", checks: [] } } } },
      }),
    },
  };
  const z3Fields = new Map(fromStandardSchema("app", "users", zodV3Like).info().fields.map((f) => [f.name, f.typeText]));
  assert.equal(z3Fields.get("user_id"), "UUID");
  assert.equal(z3Fields.get("age"), "Nullable(Int64)");
  assert.equal(z3Fields.get("score"), "Float64");
  assert.equal(z3Fields.get("role"), "Enum8('admin' = 1, 'viewer' = 2)");
  assert.equal(z3Fields.get("tags"), "Array(String)");

  // 3. Zod v4-like object schema (`_zod.def`)
  const zodV4Like = {
    _zod: {
      def: {
        type: "object",
        shape: {
          order_id: { _zod: { def: { type: "bigint" } } },
          paid: { _zod: { def: { type: "nullable", innerType: { _zod: { def: { type: "boolean" } } } } } },
          items: { _zod: { def: { type: "record", valueType: { _zod: { def: { type: "number" } } } } } },
        },
      },
    },
  };
  const z4Fields = new Map(fromStandardSchema("app", "orders", zodV4Like).info().fields.map((f) => [f.name, f.typeText]));
  assert.equal(z4Fields.get("order_id"), "Int64");
  assert.equal(z4Fields.get("paid"), "Nullable(Bool)");
  assert.equal(z4Fields.get("items"), "Map(String, Float64)");

  // 4. Valibot-like object schema (`type: "object"`, `entries`)
  const valibotLike = {
    type: "object",
    entries: {
      id: { type: "pipe", pipe: [{ type: "string" }, { type: "uuid" }] },
      kind: { type: "picklist", options: ["a", "b"] },
      note: { type: "nullish", wrapped: { type: "string" } },
      created: { type: "date" },
      counts: { type: "array", item: { type: "pipe", pipe: [{ type: "number" }, { type: "integer" }] } },
    },
  };
  const vFields = new Map(fromStandardSchema("app", "val", valibotLike).info().fields.map((f) => [f.name, f.typeText]));
  assert.equal(vFields.get("id"), "UUID");
  assert.equal(vFields.get("kind"), "Enum8('a' = 1, 'b' = 2)");
  assert.equal(vFields.get("note"), "Nullable(String)");
  assert.equal(vFields.get("created"), "DateTime64(3, 'UTC')");
  assert.equal(vFields.get("counts"), "Array(Int64)");

  // 5. Unintrospectable Standard Schema v1 object fails cleanly with E-TYPE
  assert.throws(
    () =>
      fromStandardSchema("app", "opaque", {
        "~standard": { version: 1, vendor: "opaque", validate: (v: unknown) => ({ value: v }) },
      }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /jsonSchema/i.test(err.suggestion ?? ""),
  );
});

test("L8, L10 [fixture]: #785 s3Tables() and catalogTable() hoist timeTravel and partitionPruning settings in both 2-part and 3-part modes", () => {
  const cols = { id: t.Int32, region: t.String };

  const fSnap = s3Tables({
    database: "ice_db",
    namespace: "analytics",
    table: "sales",
    columns: cols,
    partitionPruning: true,
    timeTravel: { snapshotId: 9007199254740993n },
  }).select("id");
  assert.deepEqual(fSnap.sql().settings, [
    ["iceberg_snapshot_id", "9007199254740993"],
    ["use_iceberg_partition_pruning", "1"],
  ]);
  assert.match(fSnap.sql().sql, /`ice_db`\.`analytics\.sales`/);

  const fTs = catalogTable({
    database: "ice_db",
    namespace: "analytics",
    table: "sales",
    columns: cols,
    enableTableNamespaces: true,
    timeTravel: { timestampMs: new Date("2026-12-01T00:00:00.000Z") },
  }).select("id");
  assert.deepEqual(fTs.sql().settings, [["iceberg_timestamp_ms", "1796083200000"]]);
  assert.match(fTs.sql().sql, /`ice_db`\.`analytics`\.`sales`/);

  // Default s3Tables() without timeTravel/partitionPruning emits no extra settings.
  const fPlain = s3Tables({ database: "ice_db", namespace: "analytics", table: "sales", columns: cols }).select("id");
  assert.deepEqual(fPlain.sql().settings, []);

  // Rejects mutually exclusive or invalid timeTravel payloads.
  assert.throws(
    () =>
      s3Tables({
        database: "ice_db",
        namespace: "analytics",
        table: "sales",
        timeTravel: { snapshotId: "123", timestampMs: 1000 } as never,
      }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () =>
      s3Tables({
        database: "ice_db",
        namespace: "analytics",
        table: "sales",
        timeTravel: { snapshotId: "123; DROP TABLE x" },
      }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
});

