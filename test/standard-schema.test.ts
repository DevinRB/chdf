// Wave F1 unit tests (#746, ADR 0243): Standard Schema v1.1 on TypeSpec, DefinedTable,
// SealedClient.paramSchema(), SemanticModel.requestSchema(), and fromStandardSchema(),
// plus DefinedTable .columns / $infer* / InsertRowOf defaults and typed React sealed adapters.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  createModel,
  fromStandardSchema,
  t,
  tableRef,
  type ColType,
  type InferSealedQueries,
  type SealedClient,
  type TInt,
  type Table,
} from "../src/index.ts";
import { defineTable } from "../src/ddl.ts";
import { fromRows } from "../src/io.ts";
import {
  createSealedResource,
  sealedInfiniteQueryOptions,
  sealedQueryKey,
  sealedQueryOptions,
} from "../src/react.ts";
import { createSealedClient } from "../src/sealed.ts";
import { seal } from "../src/seal.ts";
import { count, param } from "../src/index.ts";

test("L10 [fixture]: (#746) src/standard-schema.ts and src/from-standard-schema.ts have zero compiler, Arrow, or node:* imports", () => {
  const stripTypeImports = (src: string): string => src.replace(/^import\s+type\b[\s\S]*?;$/gm, "");
  const stdSrc = stripTypeImports(readFileSync(resolve("src/standard-schema.ts"), "utf8"));
  assert.doesNotMatch(stdSrc, /from\s+["']node:/);
  assert.doesNotMatch(stdSrc, /from\s+["']\.\/(sql|expr|bind|frame|load|catalog|arrow|local|model|types|sources)\.ts["']/);

  const fromSrc = stripTypeImports(readFileSync(resolve("src/from-standard-schema.ts"), "utf8"));
  assert.doesNotMatch(fromSrc, /from\s+["']node:/);
  assert.doesNotMatch(fromSrc, /from\s+["']\.\/(sql|expr|bind|frame|load|catalog|arrow|local|model|sources)\.ts["']/);
});

test("L5, L10 [fixture]: (#746) TypeSpec.~standard validates ClickHouse types synchronously and emits Standard JSON Schema v1", () => {
  const u8 = t.UInt8["~standard"];
  assert.equal(u8.version, 1);
  assert.equal(u8.vendor, "chdf");
  assert.equal(u8, t.UInt8["~standard"], "cached per TypeSpec instance");
  assert.equal(Object.keys(t.UInt8).includes("~standard"), false, "~standard stays non-enumerable like toString");

  assert.deepEqual(u8.validate(42), { value: 42 });
  assert.ok(u8.validate(256).issues?.length);
  assert.ok(u8.validate(-1).issues?.length);
  assert.ok(u8.validate(null).issues?.length);
  assert.ok(u8.validate("42").issues?.length);
  assert.deepEqual(u8.jsonSchema.input({ target: "draft-2020-12" }), { type: "integer", minimum: 0, maximum: 255 });

  const optStr = t.Nullable(t.FixedString(4))["~standard"];
  assert.deepEqual(optStr.validate(null), { value: null });
  assert.deepEqual(optStr.validate("abcd"), { value: "abcd" });
  assert.ok(optStr.validate("abcde").issues?.length);
  assert.deepEqual(optStr.jsonSchema.output({ target: "draft-2020-12" }), {
    anyOf: [{ type: "string", maxLength: 4 }, { type: "null" }],
  });
  assert.deepEqual(optStr.jsonSchema.output({ target: "openapi-3.0" }), {
    type: "string",
    maxLength: 4,
    nullable: true,
  });

  const i64 = t.Int64["~standard"];
  assert.deepEqual(i64.validate(9007199254740993n), { value: 9007199254740993n });
  assert.ok(i64.validate(1.5).issues?.length);
  assert.ok("anyOf" in i64.jsonSchema.input({ target: "draft-2020-12" }));
  assert.deepEqual(i64.jsonSchema.output({ target: "draft-2020-12" }), { type: "string", pattern: "^-?\\d+$" });

  const status = t.Enum("open", "closed")["~standard"];
  assert.deepEqual(status.validate("open"), { value: "open" });
  assert.ok(status.validate("pending").issues?.length);
  assert.deepEqual(status.jsonSchema.output({ target: "draft-2020-12" }), { type: "string", enum: ["open", "closed"] });

  const d = t.Date32["~standard"];
  assert.deepEqual(d.validate("2026-05-01"), { value: "2026-05-01" });
  assert.ok(d.validate("2026-02-30").issues?.length);
  assert.ok(d.validate(new Date("2026-05-01T12:00:00Z")).issues?.length);
  assert.deepEqual(d.validate(new Date("2026-05-01T00:00:00Z")).issues, undefined);

  const ts = t.DateTime64(3, "UTC")["~standard"];
  assert.deepEqual(ts.validate("2026-05-01T12:34:56.789Z").issues, undefined);
  assert.ok(ts.validate("2026-05-01 12:34:56").issues?.length);

  const uuid = t.UUID["~standard"];
  assert.deepEqual(uuid.validate("550e8400-e29b-41d4-a716-446655440000").issues, undefined);
  assert.ok(uuid.validate("not-a-uuid").issues?.length);

  const ip4 = t.IPv4["~standard"];
  assert.deepEqual(ip4.validate("192.0.2.1").issues, undefined);
  assert.ok(ip4.validate("999.0.0.1").issues?.length);

  const ip6 = t.IPv6["~standard"];
  assert.deepEqual(ip6.validate("2001:db8::1").issues, undefined);
  assert.ok(ip6.validate("bad::ip::addr").issues?.length);

  const dec = t.Decimal(10, 2)["~standard"];
  assert.deepEqual(dec.validate("123.45"), { value: "123.45" });
  assert.ok(dec.validate("123.456").issues?.length);

  const arr = t.Array(t.UInt16)["~standard"];
  assert.deepEqual(arr.validate([1, 2]), { value: [1, 2] });
  const arrBad = arr.validate([1, 70000]);
  assert.equal(arrBad.issues?.[0]?.path?.[0], 1);

  const map = t.Map(t.String, t.Int32)["~standard"];
  assert.deepEqual(map.validate({ a: 1 }).issues, undefined);
  assert.deepEqual(map.validate(new Map([["a", 1]])).issues, undefined);
  assert.equal(map.validate({ a: "oops" }).issues?.[0]?.path?.[0], "a");

  const posTup = t.Tuple(t.String, t.UInt8)["~standard"];
  assert.deepEqual(posTup.validate(["x", 1]).issues, undefined);
  assert.ok(posTup.validate(["x"]).issues?.length);
  assert.ok("prefixItems" in posTup.jsonSchema.output({ target: "draft-2020-12" }));
  assert.ok(Array.isArray(posTup.jsonSchema.output({ target: "draft-07" })["items"]));

  const namedTup = t.Tuple({ a: t.String, b: t.UInt8 })["~standard"];
  assert.deepEqual(namedTup.validate({ a: "x", b: 1 }).issues, undefined);
  assert.equal(namedTup.validate({ a: "x" }).issues?.[0]?.path?.[0], "b");

  assert.throws(() => u8.jsonSchema.input({ target: "unknown-target" }), { code: "E-TYPE" });
});

test("L5, L10 [fixture]: (#746) DefinedTable exposes frozen .columns, cached ~standard validating rows, and read/insert JSON Schemas", () => {
  const orders = defineTable({
    database: "shop",
    name: "orders",
    columns: {
      id: t.UInt64,
      tenant: t.String,
      note: t.Nullable(t.String),
      created_at: t.DateTime64(3, "UTC"),
      day: t.Date,
      tag: t.String,
    },
    orderBy: "id",
    defaults: {
      created_at: "now64(3)",
      day: { kind: "MATERIALIZED", expression: "toDate(created_at)" },
      tag: { kind: "ALIAS", expression: "upper(tenant)" },
    },
  });

  assert.equal(Object.isFrozen(orders.columns), true);
  assert.equal(orders.columns.id, t.UInt64);
  assert.equal(orders.columns.tenant, t.String);
  assert.equal(orders["~standard"], orders["~standard"], "cached ~standard object");

  // Insert shape: omitting DEFAULT/MATERIALIZED/ALIAS/nullable columns passes; missing required fails.
  assert.deepEqual(orders["~standard"].validate({ id: 1n, tenant: "acme" }).issues, undefined);
  // Insert shape: passing nullable and DEFAULT columns validates cleanly.
  assert.deepEqual(
    orders["~standard"].validate({
      id: 1n,
      tenant: "acme",
      note: null,
      created_at: "2026-05-01T00:00:00.000Z",
    }).issues,
    undefined,
  );
  // MATERIALIZED and ALIAS columns are rejected on validate() (matching jsonSchema.input & $inferInsert).
  const badReadonly = orders["~standard"].validate({
    id: 1n,
    tenant: "acme",
    day: "2026-05-01",
    tag: "ACME",
  });
  assert.ok(badReadonly.issues && badReadonly.issues.length === 2);
  assert.ok(badReadonly.issues.some((i) => i.path?.[0] === "day"));
  assert.ok(badReadonly.issues.some((i) => i.path?.[0] === "tag"));

  // Missing required column + invalid field + unknown key all collected.
  const bad = orders["~standard"].validate({ id: "bad", extra: 1 });
  assert.ok(bad.issues && bad.issues.length >= 3);
  assert.ok(bad.issues.some((i) => i.path?.[0] === "tenant"));
  assert.ok(bad.issues.some((i) => i.path?.[0] === "id"));
  assert.ok(bad.issues.some((i) => i.path?.[0] === "extra"));

  const insertSchema = orders["~standard"].jsonSchema.input({ target: "draft-2020-12" }) as {
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: boolean;
  };
  assert.deepEqual(Object.keys(insertSchema.properties).sort(), ["created_at", "id", "note", "tenant"]);
  assert.deepEqual(insertSchema.required.sort(), ["id", "tenant"]);
  assert.equal(insertSchema.additionalProperties, false);

  const rowSchema = orders["~standard"].jsonSchema.output({ target: "draft-2020-12" }) as {
    properties: Record<string, unknown>;
    required: string[];
  };
  assert.deepEqual(Object.keys(rowSchema.properties).sort(), ["created_at", "day", "id", "note", "tag", "tenant"]);
  assert.deepEqual(rowSchema.required.sort(), ["created_at", "day", "id", "note", "tag", "tenant"]);

  // Phantom type inference checks on DefinedTable
  type OrderRow = typeof orders.$inferRow;
  type OrderInsert = typeof orders.$inferInsert;
  type OrderWire = typeof orders.$inferWire;
  const _sampleRow: OrderRow = {
    id: 1n,
    tenant: "acme",
    note: null,
    created_at: null as never,
    day: null as never,
    tag: "ACME",
  };
  const _sampleInsert: OrderInsert = { id: 1n, tenant: "acme" };
  const _sampleWire: OrderWire = {
    id: "1",
    tenant: "acme",
    note: null,
    created_at: "2026-05-01T00:00:00.000Z",
    day: "2026-05-01",
    tag: "ACME",
  };
  // @ts-expect-error MATERIALIZED column excluded from $inferInsert
  const _badInsertMat: OrderInsert = { id: 1n, tenant: "acme", day: null as never };
  // @ts-expect-error ALIAS column excluded from $inferInsert
  const _badInsertAlias: OrderInsert = { id: 1n, tenant: "acme", tag: "ACME" };
  void _sampleRow;
  void _sampleInsert;
  void _sampleWire;
  void _badInsertMat;
  void _badInsertAlias;

  // Round-trip through fromStandardSchema(defTbl) (UInt64 encodes as decimal string on the JSON wire)
  const roundTripped = fromStandardSchema(orders);
  assert.equal(Object.isFrozen(roundTripped), true);
  assert.equal(roundTripped.id.text, "String");
  assert.equal(roundTripped.tenant.text, "String");
  assert.equal(roundTripped.day.text, "Date32");
  assert.equal(roundTripped.note.text, "Nullable(String)");

  const inputRoundTripped = fromStandardSchema(orders, { io: "input" });
  assert.equal("day" in inputRoundTripped, false, "MATERIALIZED excluded from input schema");
  assert.equal("tag" in inputRoundTripped, false, "ALIAS excluded from input schema");
  assert.equal(inputRoundTripped.created_at.text, "Nullable(DateTime64(3, 'UTC'))");
});

test("L5, L10 [fixture]: (#746) fromStandardSchema() converts external StandardJSONSchemaV1 and rejects missing jsonSchema", () => {
  const std = {
    "~standard": {
      version: 1 as const,
      vendor: "custom",
      validate: (v: unknown) => ({ value: v as { id: string; score: number; status: "ok" | "err"; note?: string | null } }),
      jsonSchema: {
        input: () => ({
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        }),
        output: () => ({
          type: "object",
          required: ["id", "score", "status"],
          properties: {
            id: { type: "string", format: "uuid" },
            score: { type: "number" },
            status: { enum: ["ok", "err"] },
            note: { anyOf: [{ type: "string" }, { type: "null" }] },
            meta: { type: "object", required: ["k"], properties: { k: { type: "string" } } },
          },
        }),
      },
    },
  };
  const spec = fromStandardSchema(std);
  assert.equal(spec["id"]?.text, "UUID");
  assert.equal(spec["score"]?.text, "Float64");
  assert.equal(spec["status"]?.text, "Enum8('ok' = 1, 'err' = 2)");
  assert.equal(spec["note"]?.text, "Nullable(String)");
  assert.equal(spec["meta"]?.text, "Tuple(k String)");

  const jsonMeta = fromStandardSchema(std, { objectsAsJson: true });
  assert.equal(jsonMeta["meta"]?.text, "JSON");

  assert.throws(
    () =>
      fromStandardSchema({
        "~standard": { version: 1, vendor: "no-js", validate: (v: unknown) => ({ value: v }) },
      } as never),
    { code: "E-TYPE" },
  );
  assert.throws(() => fromStandardSchema(null as never), { code: "E-TYPE" });
});

test("L8, L10 [fixture]: (#746) SealedClient.paramSchema() validates client params, hides serverOnly, and emits JSON Schema", () => {
  const orders = tableRef("shop", "orders", {
    id: t.UInt64,
    tenant: t.String,
    env: t.Enum("prod", "dev"),
    limit_n: t.UInt16,
  });
  const queries = {
    list: orders
      .filter((r) => [r.tenant.eq(param("tenant")), r.env.eq(param("env")), r.limit_n.le(param.optional("maxN"))])
      .select("id", "env"),
    ping: orders.select("id").limit(1),
  };
  const { manifest } = seal(queries, { target: "endpoints", serverParams: ["tenant"] });
  const client = createSealedClient<InferSealedQueries<typeof queries>>(manifest, {
    url: "https://example.invalid",
  });

  const ps = client.paramSchema("list");
  assert.equal(ps, client.paramSchema("list"), "cached per query hash");
  assert.equal(ps["~standard"].version, 1);
  assert.equal(ps["~standard"].vendor, "chdf");

  // Valid params (excluding serverOnly `tenant`)
  assert.deepEqual(ps["~standard"].validate({ env: "prod" }), { value: { env: "prod" } });
  assert.deepEqual(ps["~standard"].validate({ env: "dev", maxN: 100 }), { value: { env: "dev", maxN: 100 } });

  // Closed Enum violation, serverOnly param attempt, and unknown key all reported cleanly.
  const bad = ps["~standard"].validate({ tenant: "evil", env: "staging", extra: true });
  assert.ok(bad.issues && bad.issues.length === 3);
  assert.ok(bad.issues.some((i) => i.path?.[0] === "tenant"));
  assert.ok(bad.issues.some((i) => i.path?.[0] === "env"));
  assert.ok(bad.issues.some((i) => i.path?.[0] === "extra"));

  // Missing required param when passing undefined
  const missing = ps["~standard"].validate(undefined);
  assert.equal(missing.issues?.[0]?.path?.[0], "env");

  const jsIn = ps["~standard"].jsonSchema.input({ target: "draft-2020-12" }) as {
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: boolean;
  };
  assert.deepEqual(Object.keys(jsIn.properties).sort(), ["env", "maxN"]);
  assert.deepEqual(jsIn.required, ["env"]);
  assert.equal(jsIn.additionalProperties, false);

  const pingPs = client.paramSchema("ping");
  assert.deepEqual(pingPs["~standard"].validate(undefined), { value: {} });
  assert.throws(() => client.paramSchema("doesNotExist" as never), { code: "E-NAME" });
});

test("L8, L10, L11 [fixture]: (#746) SemanticModel.requestSchema() validates AnalyticalRequest under policy and adapts OpenAPI 3.0", () => {
  const sales = tableRef("bi", "sales", {
    region: t.String,
    amount: t.Float64,
  });
  const model = createModel(sales, {
    measures: { revenue: (r) => r.amount.sum(), rows: count() },
    dimensions: { region: "region" },
  });
  const policy = { allowTables: ["default.table"], allowMeasures: ["revenue"] };
  const schema = model.requestSchema(policy);
  assert.equal(schema["~standard"].version, 1);
  assert.equal(schema["~standard"].vendor, "chdf");

  const ok = schema["~standard"].validate({
    from: "default.table",
    by: ["region"],
    measures: ["revenue"],
  });
  assert.equal(ok.issues, undefined);
  assert.ok(ok.value);

  const bad = schema["~standard"].validate({
    from: "default.table",
    measures: ["rows", "nope"],
  });
  assert.ok(bad.issues && bad.issues.length >= 2);
  assert.ok(bad.issues.some((i) => i.path?.[0] === "measures"));

  const js2020 = schema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  assert.equal(js2020["type"], "object");
  const oas = schema["~standard"].jsonSchema.output({ target: "openapi-3.0" });
  assert.equal("$schema" in oas, false);
  assert.throws(() => schema["~standard"].jsonSchema.input({ target: "bad" }), { code: "E-TYPE" });
});

test("L10 [fixture]: (#746) Typed SealedClient<M> works seamlessly with React sealed adapters at runtime", async () => {
  type EventRow = {
    readonly ts: ColType<TInt<64, true>, false>;
    readonly id: ColType<TInt<64, true>, false>;
  };
  const page = fromRows(
    [{ ts: 100n, id: 1n }],
    { columns: { ts: t.Int64, id: t.Int64 } },
  ) as unknown as Table<EventRow>;
  type M = {
    readonly ping: {
      readonly params: Readonly<Record<string, never>>;
      readonly row: EventRow;
    };
    readonly events: {
      readonly params: { readonly tenant: string; readonly after_id?: bigint };
      readonly row: EventRow;
    };
  };
  const fakeClient = {
    manifest: {} as never,
    queries: {},
    cache: {} as never,
    call: () => ({}) as never,
    run: async () => page,
    one: async () => ({}) as never,
    maybeOne: async () => undefined,
    scalar: async () => null,
    stream: async function* () { yield page; },
    options: async () => page,
    paramSchema: () => ({}) as never,
    [Symbol.asyncDispose]: async () => {},
  } as unknown as SealedClient<M>;

  const qk = sealedQueryKey<M["events"]["params"]>("events", { tenant: "acme" });
  assert.deepEqual(qk, ["chdf", "sealed", "events", { tenant: "acme" }]);
  const pingOpts = sealedQueryOptions(fakeClient, "ping");
  assert.equal((await pingOpts.queryFn()).numRows, 1);

  const evOpts = sealedQueryOptions(fakeClient, "events", { tenant: "acme" });
  assert.equal((await evOpts.queryFn()).numRows, 1);

  const inf = sealedInfiniteQueryOptions(fakeClient, "events", {
    params: { tenant: "acme" },
    cursorKeys: ["ts", "id"],
    mapCursorParams: (cursor) => (cursor ? { after_id: 2n } : undefined),
  });
  const first = await inf.queryFn({ pageParam: null });
  assert.equal(typeof inf.getNextPageParam(first), "string");

  const res = createSealedResource(fakeClient, "ping");
  assert.equal((await res.preload()).numRows, 1);
  assert.equal(res.read().numRows, 1);

  // @ts-expect-error required params omitted on typed SealedClient
  sealedQueryOptions(fakeClient, "events");
  // @ts-expect-error invalid cursorKey rejected on typed SealedClient
  sealedInfiniteQueryOptions(fakeClient, "events", { params: { tenant: "acme" }, cursorKeys: ["missing"], mapCursorParams: () => undefined });
  // @ts-expect-error required params omitted on createSealedResource
  createSealedResource(fakeClient, "events");
});
