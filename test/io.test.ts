import assert from "node:assert/strict";
import test from "node:test";
import type { CompiledQuery, EndpointSpec, ResultColumn } from "../spec/contracts.ts";
import { parseDtype } from "../src/dtype.ts";
import { ChdfError } from "../src/errors.ts";
import { count, createModel, desc, law, param, t, tableRef, toLocal } from "../src/index.ts";
import {
  fromArrow,
  fromCsv,
  fromJson,
  fromNdjson,
  fromRows,
  fromTsv,
  toCsv,
  toJson,
  toJsonSchema,
  toMarkdown,
  toNdjson,
  toSerializableRows,
  toTsv,
  type JsonSchema,
} from "../src/io.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl, TableImpl } from "../src/result.ts";
import { seal } from "../src/seal.ts";

test("decision 0121, L5, L10 [fixture]: fromCsv/toCsv and fromTsv/toTsv handle RFC-4180 quoting, BOM, NULL vs empty string, leading-zero codes, and exact round-trips (#362)", () => {
  const csv = [
    "\uFEFFid,zip,note,price,active,day,ts",
    '1,00123,"hello, ""world""",12.5,true,2026-01-15,2026-01-15T10:30:00.125Z',
    '2,04567,"line1\nline2",19.75,false,2026-02-20,2026-02-20T08:00:00Z',
    '3,00000,"",NULL,,\\N,',
    '9007199254740993,99999,,0.25,true,2026-03-01,2026-03-01T12:00:00.000Z',
  ].join("\r\n");

  const table = fromCsv(csv);
  assert.equal(table.numRows, 4);
  assert.deepEqual(
    table.columns.map((c) => [c.name, c.typeText]),
    [
      ["id", "Int64"],
      ["zip", "String"],
      ["note", "Nullable(String)"],
      ["price", "Nullable(Float64)"],
      ["active", "Nullable(Bool)"],
      ["day", "Nullable(Date32)"],
      ["ts", "Nullable(DateTime64(3, 'UTC'))"],
    ],
  );

  const rows = [...table.rows()];
  assert.equal(rows[0]!["id"], 1n);
  assert.equal(rows[0]!["zip"], "00123");
  assert.equal(rows[0]!["note"], 'hello, "world"');
  assert.equal(rows[0]!["price"], 12.5);
  assert.equal(rows[0]!["active"], true);
  assert.equal(String(rows[0]!["day"]), "2026-01-15");
  assert.equal(String(rows[0]!["ts"]), "2026-01-15T10:30:00.125Z");

  assert.equal(rows[1]!["note"], "line1\nline2");
  assert.equal(rows[2]!["note"], "");
  assert.equal(rows[2]!["price"], null);
  assert.equal(rows[2]!["active"], null);
  assert.equal(rows[2]!["day"], null);
  assert.equal(rows[2]!["ts"], null);
  assert.equal(rows[3]!["id"], 9_007_199_254_740_993n);
  assert.equal(rows[3]!["note"], null);

  // Round-trip CSV preserves null vs empty string, wide Int64, quotes, newlines, dates, timestamps
  const csvOut = toCsv(table);
  const rt = fromCsv(csvOut);
  assert.equal(rt.numRows, 4);
  const rtRows = [...rt.rows()];
  assert.equal(rtRows[0]!["note"], 'hello, "world"');
  assert.equal(rtRows[1]!["note"], "line1\nline2");
  assert.equal(rtRows[2]!["note"], "");
  assert.equal(rtRows[3]!["note"], null);
  assert.equal(rtRows[3]!["id"], 9_007_199_254_740_993n);
  assert.equal(String(rtRows[0]!["day"]), "2026-01-15");
  assert.equal(String(rtRows[0]!["ts"]), "2026-01-15T10:30:00.125Z");

  // Headerless and custom header options
  const noHdr = fromCsv("10,alpha\n20,beta", { header: false });
  assert.deepEqual(noHdr.columns.map((c) => c.name), ["c1", "c2"]);
  assert.equal(noHdr.col("c1").get(1), 20);

  const customHdr = fromCsv("10,alpha\n20,beta", { header: ["qty", "label"] });
  assert.deepEqual(customHdr.columns.map((c) => c.name), ["qty", "label"]);
  assert.equal(customHdr.col("label").get(0), "alpha");

  // TSV round-trip
  const tsv = toTsv(table);
  const rtTsv = fromTsv(tsv);
  assert.equal(rtTsv.numRows, 4);
  assert.equal(rtTsv.col("note").get(0), 'hello, "world"');
  assert.equal(rtTsv.col("note").get(2), "");
  assert.equal(rtTsv.col("note").get(3), null);

  // Malformed unclosed quote fails cleanly with E-TYPE
  assert.throws(() => fromCsv('a,b\n1,"unclosed'), /E-TYPE|unclosed quoted field/);
});

test("decision 0121, L5, L10 [fixture]: fromRows, fromJson, fromNdjson, toJson, toNdjson, and fromArrow round-trip exact types without float loss (#362)", () => {
  const explicit = fromRows(
    [
      {
        id: 9_007_199_254_740_995n,
        amount: new DecimalValueImpl(123456789012345n, 4),
        day: new DateValueImpl(20468),
        at: new InstantValueImpl(1_768_473_000_125n, 3, "UTC"),
        tag: "open",
        note: null,
      },
      {
        id: -42n,
        amount: "0.0050",
        day: "2026-01-16",
        at: "2026-01-16T00:00:00.500Z",
        tag: "closed",
        note: "settled",
      },
    ],
    {
      columns: {
        id: t.Int64,
        amount: t.Decimal(18, 4),
        day: t.Date32,
        at: t.DateTime64(3, "UTC"),
        tag: t.Enum("open", "closed"),
        note: t.Nullable(t.String),
      },
    },
  );

  assert.equal(explicit.numRows, 2);
  assert.equal(explicit.col("id").get(0), 9_007_199_254_740_995n);
  assert.equal(String(explicit.col("amount").get(0)), "12345678901.2345");
  assert.equal(String(explicit.col("amount").get(1)), "0.0050");
  assert.equal(String(explicit.col("day").get(1)), "2026-01-16");
  assert.equal(String(explicit.col("at").get(1)), "2026-01-16T00:00:00.500Z");
  assert.equal(explicit.col("note").get(0), null);
  assert.equal(explicit.col("note").get(1), "settled");

  // Lossless JSON & NDJSON serialization (unsafe bigint -> string, safe bigint -> number unless always)
  const jsonText = toJson(explicit, { pretty: true });
  const parsedJson = JSON.parse(jsonText) as Record<string, unknown>[];
  assert.equal(parsedJson[0]!["id"], "9007199254740995");
  assert.equal(parsedJson[1]!["id"], -42);
  assert.equal(parsedJson[0]!["amount"], "12345678901.2345");

  const alwaysBigintJson = JSON.parse(toJson(explicit, { bigintAsString: "always" })) as Record<string, unknown>[];
  assert.equal(alwaysBigintJson[1]!["id"], "-42");

  const fromJsonBack = fromJson(jsonText, {
    columns: {
      id: t.Int64,
      amount: t.Decimal(18, 4),
      day: t.Date32,
      at: t.DateTime64(3, "UTC"),
      tag: t.Enum("open", "closed"),
      note: t.Nullable(t.String),
    },
  });
  assert.equal(fromJsonBack.col("id").get(0), 9_007_199_254_740_995n);
  assert.equal(String(fromJsonBack.col("amount").get(0)), "12345678901.2345");
  assert.equal(fromJsonBack.col("note").get(0), null);

  // NDJSON round-trip
  const ndjson = toNdjson(explicit);
  assert.equal(ndjson.split("\n").length, 2);
  const fromNd = fromNdjson(ndjson);
  assert.equal(fromNd.numRows, 2);
  assert.equal(fromNd.col("tag").get(1), "closed");

  // Arrow IPC stream round-trip (`fromArrow(table.toArrow())`)
  const arrowBytes = explicit.toArrow();
  assert.ok(arrowBytes instanceof Uint8Array && arrowBytes.byteLength > 0);
  const fromArrowBack = fromArrow(arrowBytes);
  assert.equal(fromArrowBack.numRows, 2);
  assert.equal(fromArrowBack.col("id").get(0), 9_007_199_254_740_995n);
  assert.equal(String(fromArrowBack.col("amount").get(0)), "12345678901.2345");
  assert.equal(String(fromArrowBack.col("day").get(1)), "2026-01-16");
  assert.equal(String(fromArrowBack.col("at").get(1)), "2026-01-16T00:00:00.500Z");
  assert.equal(fromArrowBack.col("note").get(0), null);
  assert.equal(fromArrowBack.col("note").get(1), "settled");

  // Strict validation on explicit schemas
  assert.throws(
    () => fromRows([{ id: null }], { columns: { id: t.Int32 } }),
    /non-nullable/,
  );
  assert.throws(
    () => fromRows([{ id: 300 }], { columns: { id: t.UInt8 } }),
    /out of range/,
  );
  assert.throws(
    () => fromJson('{"not":"an array"}'),
    /JSON array/,
  );
  assert.throws(
    () => fromArrow(new Uint8Array([1, 2, 3, 4])),
    /E-STREAM-TRUNCATED|invalid IPC framing/,
  );
});

test("decision 0121, L10 [fixture]: @chdf/chdf/io tables feed directly into toLocal() filter, assign, leftJoin, groupBy, sortBy, and limit (#362)", () => {
  const trades = fromCsv(
    [
      "sym,px,qty",
      "AAPL,190.5,10",
      "AAPL,191.0,20",
      "MSFT,420.0,5",
      "NVDA,135.0,40",
    ].join("\n"),
    { columns: { sym: t.String, px: t.Float64, qty: t.Int32 } },
  );
  const sectors = fromNdjson(
    [
      '{"sym":"AAPL","sector":"Hardware"}',
      '{"sym":"MSFT","sector":"Cloud"}',
      '{"sym":"NVDA","sector":"Semiconductors"}',
    ].join("\n"),
    { columns: { sym: t.String, sector: t.String } },
  );

  const summary = toLocal(trades)
    .assign((r) => ({ notional: r.px.mul(r.qty) }))
    .leftJoin(toLocal(sectors), { on: ["sym"] })
    .groupBy("sector")
    .agg((r) => ({
      n: count(),
      total: r.notional.sum(),
    }))
    .sortBy(desc("total"))
    .limit(2)
    .collect();

  assert.equal(summary.numRows, 2);
  const out = [...summary.rows()];
  assert.equal(out[0]!["sector"], "Hardware");
  assert.equal(out[0]!["n"], 2n);
  assert.equal(out[0]!["total"], 190.5 * 10 + 191.0 * 20);
  assert.equal(out[1]!["sector"], "Semiconductors");
  assert.equal(out[1]!["total"], 135.0 * 40);

  // Export local pipeline result back to CSV
  const exported = toCsv(summary);
  assert.equal(exported.split("\n")[0], "sector,n,total");
  assert.ok(exported.includes("Hardware,2,5725"));
});

test("decision 0121, L5, L10 (#417) [fixture]: io infers Array(T), JSON-serializes objects, coerces Array/Map recursively, round-trips CSV NULL tokens & 1-col trailing nulls, coerces scientific decimals, and decodes Arrow IPC File", async () => {
  // 1. Homogeneous JS arrays infer Array(T) / Array(Nullable(T)), and plain objects serialize via JSON.stringify (never "[object Object]")
  const inferred = fromJson(
    JSON.stringify([
      { nums: [1, 2], maybeNums: [1, null], meta: { a: 1, b: "x" } },
      { nums: [3], maybeNums: [2], meta: { c: true } },
    ]),
  );
  assert.deepEqual(
    inferred.columns.map((c) => [c.name, c.typeText]),
    [
      ["nums", "Array(Int32)"],
      ["maybeNums", "Array(Nullable(Int32))"],
      ["meta", "String"],
    ],
  );
  assert.deepEqual(inferred.col("nums").get(0), [1, 2]);
  assert.deepEqual(inferred.col("maybeNums").get(0), [1, null]);
  assert.equal(inferred.col("meta").get(0), '{"a":1,"b":"x"}');
  assert.equal(inferred.col("meta").get(1), '{"c":true}');
  // Works directly with toLocal() array helpers and toArrow()
  const { expr } = await import("../src/index.ts");
  const localLens = toLocal(inferred).assign({ len: expr`arr.len(nums)` }).collect();
  assert.deepEqual([...localLens.rows()].map((r) => r["len"]), [2n, 1n]);
  const rtArrow = fromArrow(inferred.toArrow());
  assert.deepEqual(rtArrow.col("nums").get(0), [1, 2]);

  // 2. Explicit t.Array(...) and t.Map(...) recursive coercion from JS rows AND CSV JSON strings
  const csvNested = 'id,tags,attrs\n1,"[10, 20]","{""a"":100,""b"":200}"\n2,"[30]","{""c"":300}"';
  const parsedNested = fromCsv(csvNested, {
    columns: { id: t.Int32, tags: t.Array(t.Int32), attrs: t.Map(t.String, t.Int64) },
  });
  assert.deepEqual(parsedNested.col("tags").get(0), [10, 20]);
  const m0 = parsedNested.col("attrs").get(0) as Map<string, bigint>;
  assert.ok(m0 instanceof Map);
  assert.equal(m0.get("a"), 100n);
  assert.equal(m0.get("b"), 200n);
  const rtNestedArrow = fromArrow(parsedNested.toArrow());
  assert.deepEqual(rtNestedArrow.col("tags").get(0), [10, 20]);
  assert.equal((rtNestedArrow.col("attrs").get(0) as Map<string, bigint>).get("a"), 100n);

  // 3. toCsv() -> fromCsv() round-trip quotes literal NULL/null/\N tokens and preserves trailing null rows on 1-column CSV
  const oneCol = fromRows([{ s: "NULL" }, { s: "null" }, { s: "\\N" }, { s: null }]);
  const oneColCsv = toCsv(oneCol);
  const oneColRt = fromCsv(oneColCsv);
  assert.equal(oneColRt.numRows, 4);
  assert.deepEqual([...oneColRt.rows()].map((r) => r["s"]), ["NULL", "null", "\\N", null]);

  const oneColEmptyAndNull = fromRows([{ s: "" }, { s: null }]);
  const oneColEmptyRt = fromCsv(toCsv(oneColEmptyAndNull));
  assert.equal(oneColEmptyRt.numRows, 2);
  assert.deepEqual([...oneColEmptyRt.rows()].map((r) => r["s"]), ["", null]);

  // 4. Scientific-notation Decimal coercion (1e-7, 1e21, -2.5e-4) and DecimalValueImpl
  const sciDecimals = fromRows(
    [
      { small: 1e-7, huge: 1e21, exactVal: new DecimalValueImpl(12345n, 2) },
      { small: -2.5e-4, huge: "1e20", exactVal: "0.50" },
    ],
    {
      columns: {
        small: t.Decimal(18, 8),
        huge: t.Decimal(38, 2),
        exactVal: t.Decimal(10, 2),
      },
    },
  );
  assert.equal(String(sciDecimals.col("small").get(0)), "0.00000010");
  assert.equal(String(sciDecimals.col("small").get(1)), "-0.00025000");
  assert.equal(String(sciDecimals.col("huge").get(0)), "1000000000000000000000.00");
  assert.equal(String(sciDecimals.col("huge").get(1)), "100000000000000000000.00");
  assert.equal(String(sciDecimals.col("exactVal").get(0)), "123.45");

  // 5. Arrow IPC File (ARROW1 magic header, .arrow / .feather) decoding & truncated file error
  const { tableFromIPC, tableToIPC } = await import("@uwdata/flechette");
  const sample = fromRows([{ id: 1, name: "alpha" }, { id: 2, name: "beta" }]);
  const flTable = tableFromIPC(sample.toArrow(), { useBigInt: true, useDecimalInt: true, useDate: false });
  const ipcFileBytes = tableToIPC(flTable, { format: "file" });
  assert.ok(ipcFileBytes && new TextDecoder().decode(ipcFileBytes.subarray(0, 6)) === "ARROW1");
  const decodedFile = fromArrow(ipcFileBytes);
  assert.equal(decodedFile.numRows, 2);
  assert.equal(decodedFile.col("id").get(0), 1);
  assert.equal(decodedFile.col("name").get(1), "beta");

  // Truncated ARROW1 file reports clear Arrow IPC file error (not cryptic "byte 0")
  const truncatedFile = ipcFileBytes.subarray(0, 12);
  assert.throws(
    () => fromArrow(truncatedFile),
    /E-STREAM-TRUNCATED|Arrow IPC file/i,
  );
});

function validateSchemaValue(
  schema: JsonSchema,
  value: unknown,
  draft: "2020-12" | "draft-07",
  path = "$",
  root: JsonSchema = schema,
): string | undefined {
  if (schema.$ref !== undefined) {
    const prefix = draft === "2020-12" ? "#/$defs/" : "#/definitions/";
    if (!schema.$ref.startsWith(prefix)) {
      return `${path}: unsupported $ref ${JSON.stringify(schema.$ref)} for ${draft}`;
    }
    const name = schema.$ref.slice(prefix.length);
    const defs = draft === "2020-12" ? root.$defs : root.definitions;
    const target = defs?.[name];
    if (!target) return `${path}: unresolved $ref ${JSON.stringify(schema.$ref)}`;
    return validateSchemaValue(target, value, draft, path, root);
  }
  if (schema.allOf !== undefined) {
    for (let i = 0; i < schema.allOf.length; i++) {
      const err = validateSchemaValue(schema.allOf[i]!, value, draft, path, root);
      if (err) return err;
    }
  }
  if (schema.if !== undefined) {
    const matchesIf = validateSchemaValue(schema.if, value, draft, path, root) === undefined;
    if (matchesIf && schema.then !== undefined) {
      const err = validateSchemaValue(schema.then, value, draft, path, root);
      if (err) return err;
    } else if (!matchesIf && schema.else !== undefined) {
      const err = validateSchemaValue(schema.else, value, draft, path, root);
      if (err) return err;
    }
  }
  if (schema.oneOf !== undefined) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      if (validateSchemaValue(branch, value, draft, path, root) === undefined) matches++;
    }
    if (matches !== 1) return `${path}: expected exactly 1 oneOf match, got ${matches}`;
  }
  if (schema.anyOf !== undefined) {
    for (const branch of schema.anyOf) {
      if (validateSchemaValue(branch, value, draft, path, root) === undefined) return undefined;
    }
    return `${path}: value did not match anyOf`;
  }
  if ("const" in schema && schema.const !== undefined && value !== schema.const) {
    return `${path}: value ${JSON.stringify(value)} !== const ${JSON.stringify(schema.const)}`;
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    return `${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`;
  }
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matchesType = allowed.some((kind) => {
      if (kind === "null") return value === null;
      if (kind === "boolean") return typeof value === "boolean";
      if (kind === "string") return typeof value === "string";
      if (kind === "number") return typeof value === "number" && Number.isFinite(value);
      if (kind === "integer") return typeof value === "number" && Number.isInteger(value);
      if (kind === "array") return Array.isArray(value);
      if (kind === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
      return false;
    });
    if (!matchesType) return `${path}: expected type ${JSON.stringify(schema.type)}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`;
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path}: ${value} < minimum ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path}: ${value} > maximum ${schema.maximum}`;
  }
  if (typeof value === "string") {
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      return `${path}: string ${JSON.stringify(value)} failed pattern ${schema.pattern}`;
    }
    if (schema.format === "date" && !/^-?\d{4,6}-\d{2}-\d{2}$/.test(value)) {
      return `${path}: invalid date format ${JSON.stringify(value)}`;
    }
    if (schema.format === "date-time" && !/^-?\d{4,6}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
      return `${path}: invalid date-time format ${JSON.stringify(value)}`;
    }
    if (schema.format === "uuid" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      return `${path}: invalid uuid format ${JSON.stringify(value)}`;
    }
    if (schema.format === "ipv4" && !/^(?:25[0-5]|2[0-4]\d|1?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|1?\d\d?)){3}$/.test(value)) {
      return `${path}: invalid ipv4 format ${JSON.stringify(value)}`;
    }
    if (schema.format === "ipv6" && !value.includes(":")) {
      return `${path}: invalid ipv6 format ${JSON.stringify(value)}`;
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path}: length ${value.length} < minItems ${schema.minItems}`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path}: length ${value.length} > maxItems ${schema.maxItems}`;
    if (draft === "2020-12" && schema.prefixItems) {
      for (let i = 0; i < schema.prefixItems.length; i++) {
        const err = validateSchemaValue(schema.prefixItems[i]!, value[i], draft, `${path}[${i}]`, root);
        if (err) return err;
      }
      if (schema.items === false && value.length > schema.prefixItems.length) {
        return `${path}: extra tuple items disallowed`;
      }
    } else if (draft === "draft-07" && Array.isArray(schema.items)) {
      for (let i = 0; i < schema.items.length; i++) {
        const err = validateSchemaValue(schema.items[i]!, value[i], draft, `${path}[${i}]`, root);
        if (err) return err;
      }
      if (schema.additionalItems === false && value.length > schema.items.length) {
        return `${path}: extra tuple items disallowed`;
      }
    } else if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as JsonSchema;
      for (let i = 0; i < value.length; i++) {
        const err = validateSchemaValue(itemSchema, value[i], draft, `${path}[${i}]`, root);
        if (err) return err;
      }
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (schema.maxProperties !== undefined && Object.keys(obj).length > schema.maxProperties) {
      return `${path}: ${Object.keys(obj).length} properties > maxProperties ${schema.maxProperties}`;
    }
    if (schema.required) {
      for (const req of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(obj, req)) return `${path}: missing required key ${req}`;
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      const propSchema = schema.properties && Object.prototype.hasOwnProperty.call(schema.properties, k) ? schema.properties[k] : undefined;
      if (propSchema) {
        const err = validateSchemaValue(propSchema, v, draft, `${path}.${k}`, root);
        if (err) return err;
      } else if (schema.additionalProperties === false) {
        return `${path}: unexpected additional property ${k}`;
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        const err = validateSchemaValue(schema.additionalProperties, v, draft, `${path}.${k}`, root);
        if (err) return err;
      }
    }
  }
  return undefined;
}

function assertDeepFrozen(value: unknown, path = "$"): void {
  if (value !== null && typeof value === "object") {
    assert.ok(Object.isFrozen(value), `Expected frozen object/array at ${path}`);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) assertDeepFrozen(value[i], `${path}[${i}]`);
    } else {
      for (const [k, v] of Object.entries(value)) assertDeepFrozen(v, `${path}.${k}`);
    }
  }
}

test("L5, L10 [fixture]: toJsonSchema supports CompiledQuery, SealedEntry, EndpointSpec, domains, drafts, and rejects bad inputs (#498)", () => {
  const orders = tableRef("shop", "orders", {
    order_id: t.UInt64,
    side: t.Enum("BUY", "SELL"),
    active: t.Bool,
    symbol: t.LowCardinality(t.String),
    qty: t.UInt32,
    total: t.Decimal(18, 4),
    note: t.Nullable(t.String),
    placed_at: t.DateTime64(3, "UTC"),
  });
  const q = orders
    .filter((r) => [
      r.side.eq(param("side")),
      r.active.eq(param("active")),
      r.symbol.isIn(param("symbols")),
      r.qty.ge(param.optional("minQty")),
      r.total.ge(param("minTotal")),
    ])
    .select("order_id", "side", "symbol", "qty", "total", "note", "placed_at");

  // 1. Untyped CompiledQuery from .sql()
  const compiled = q.sql();
  const fromCompiled = toJsonSchema(compiled);
  assert.equal(fromCompiled.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.deepEqual(Object.keys(fromCompiled.parameters.properties!), ["side", "active", "symbols", "minQty", "minTotal"]);
  assert.deepEqual(fromCompiled.parameters.required, ["side", "active", "symbols", "minTotal"]);
  assert.equal(fromCompiled.parameters.additionalProperties, false);
  assert.deepEqual(fromCompiled.parameters.properties!["side"], { type: "string", enum: ["BUY", "SELL"] });
  assert.deepEqual(fromCompiled.parameters.properties!["active"], { type: "boolean", enum: [true, false] });
  assert.deepEqual(fromCompiled.parameters.properties!["symbols"], { type: "array", items: { type: "string" } });
  assert.deepEqual(fromCompiled.parameters.properties!["minQty"], { type: "integer", minimum: 0, maximum: 4294967295 });
  assert.deepEqual(fromCompiled.parameters.properties!["minTotal"], { type: "string", pattern: "^-?\\d+(?:\\.\\d{1,4})?$" });
  assert.deepEqual(fromCompiled.row, { type: "object", additionalProperties: true });

  // 2. SealedEntry across targets (endpoints, views, direct) & EndpointSpec
  const sealedEndpoints = seal({ q }, { target: "endpoints" });
  const sealedViews = seal({ q }, { target: "views" });
  const sealedDirect = seal({ q }, { target: "direct" });
  const fromRoute = toJsonSchema(sealedEndpoints.manifest.queries[0]!);
  const fromView = toJsonSchema(sealedViews.manifest.queries[0]!);
  const fromDirect = toJsonSchema(sealedDirect.manifest.queries[0]!);
  assert.equal(JSON.stringify(fromRoute), JSON.stringify(fromView));
  assert.equal(JSON.stringify(fromRoute), JSON.stringify(fromDirect));
  assert.deepEqual(fromRoute.row.required, ["order_id", "side", "symbol", "qty", "total", "note", "placed_at"]);
  assert.deepEqual(fromRoute.row.properties!["order_id"], {
    anyOf: [
      { type: "integer", minimum: 0, maximum: 9007199254740991 },
      { type: "string", pattern: "^\\d+$" },
    ],
  });
  assert.deepEqual(fromRoute.row.properties!["note"], {
    anyOf: [{ type: "string" }, { type: "null" }],
  });
  assert.equal(fromRoute.row.additionalProperties, false);

  const parsedArtifact = JSON.parse(sealedEndpoints.serverArtifact) as readonly EndpointSpec[];
  const fromEndpointSpec = toJsonSchema(parsedArtifact[0]!, { additionalProperties: true });
  assert.equal(fromEndpointSpec.parameters.additionalProperties, true);
  assert.deepEqual(fromEndpointSpec.row, { type: "object", additionalProperties: true });

  // 3. CompiledQuery with explicit schema and ParamInfo domains (closed -> enum, declared -> examples never enum, observed -> omitted)
  const enrichedCompiled: CompiledQuery = {
    ...compiled,
    unbound: [
      {
        name: "venue",
        type: "String",
        required: true,
        many: false,
        domain: {
          list: {
            standing: "closed",
            sources: ["constraint"],
            values: [{ value: "NYSE" }, { value: "NASDAQ" }],
          },
        },
      },
      {
        name: "sector",
        type: "Array(String)",
        required: false,
        many: true,
        domain: {
          list: {
            standing: "declared",
            sources: ["annotation"],
            values: [{ value: "TECH" }, { value: "FIN" }],
          },
        },
      },
      {
        name: "bucket",
        type: "UInt16",
        required: true,
        many: false,
        domain: {
          range: {
            standing: "declared",
            min: "1",
            max: "100",
          },
        },
      },
      {
        name: "observedOnly",
        type: "String",
        required: false,
        many: false,
        domain: {
          list: {
            standing: "observed",
            sources: ["observation"],
            values: [{ value: "SECRET_VAL" }],
          },
        },
      },
    ] as unknown as CompiledQuery["unbound"],
    schema: [
      { name: "order_id", typeText: "UInt64", dtype: parseDtype("UInt64") },
      { name: "extra_note", typeText: "String", nullable: true },
      { name: "opaque_expr" },
    ] as unknown as readonly ResultColumn[],
  };
  const enriched = toJsonSchema(enrichedCompiled, { bigintAsString: "always" });
  assert.deepEqual(enriched.parameters.properties!["venue"], { type: "string", enum: ["NYSE", "NASDAQ"] });
  assert.deepEqual(enriched.parameters.properties!["sector"], {
    type: "array",
    items: { type: "string", examples: ["TECH", "FIN"] },
  });
  assert.equal("enum" in (enriched.parameters.properties!["sector"]!.items as JsonSchema), false);
  assert.deepEqual(enriched.parameters.properties!["bucket"], {
    type: "integer",
    minimum: 0,
    maximum: 65535,
    examples: [1, 100],
  });
  assert.deepEqual(enriched.parameters.properties!["observedOnly"], { type: "string" });
  assert.deepEqual(enriched.row.properties!["order_id"], { type: "string", pattern: "^\\d+$" });
  assert.deepEqual(enriched.row.properties!["extra_note"], { anyOf: [{ type: "string" }, { type: "null" }] });
  assert.deepEqual(enriched.row.properties!["opaque_expr"], {});

  // 4. Rejections
  assert.throws(() => toJsonSchema(null as never), (e) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => toJsonSchema([] as never), (e) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => toJsonSchema({} as never), (e) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => toJsonSchema(compiled, { draft: "draft-04" as never }), (e) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => toJsonSchema(compiled, { bigintAsString: "never" as never }), (e) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => toJsonSchema(compiled, { additionalProperties: "no" as never }), (e) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("L5, L10 [fixture]: toJsonSchema maps every ClickHouse type and draft-07 vs 2020-12 tuples accurately (#498)", () => {
  const col = (name: string, typeText: string): ResultColumn => ({ name, typeText, dtype: parseDtype(typeText) });
  const columns: readonly ResultColumn[] = [
    col("i8", "Int8"),
    col("u8", "UInt8"),
    col("i16", "Int16"),
    col("u16", "UInt16"),
    col("i32", "Int32"),
    col("u32", "UInt32"),
    col("i64", "Int64"),
    col("u128", "UInt128"),
    col("i256", "Int256"),
    col("f32", "Float32"),
    col("dec0", "Decimal(10, 0)"),
    col("dec4", "Decimal64(4)"),
    col("d16", "Date"),
    col("d32", "Date32"),
    col("dt", "DateTime('UTC')"),
    col("uid", "UUID"),
    col("v4", "IPv4"),
    col("v6", "IPv6"),
    col("fs", "FixedString(8)"),
    col("saf", "SimpleAggregateFunction(max, Nullable(UInt64))"),
    col("arr", "Array(Int16)"),
    col("kv", "Map(String, Float64)"),
    col("posTuple", "Tuple(UInt32, String)"),
    col("namedTuple", "Tuple(id UInt16, tag Nullable(String))"),
    col("doc", "JSON"),
  ];
  const baseQuery: CompiledQuery = {
    ...tableRef("demo", "t", { k: t.String }).select("k").sql(),
    unbound: [
      { name: "p64", type: "Int64", required: true, many: false },
      { name: "pu256", type: "UInt256", required: true, many: false },
      { name: "pDay", type: "Date32", required: false, many: false },
      { name: "pUuid", type: "UUID", required: true, many: false },
      { name: "pIp4", type: "IPv4", required: false, many: false },
      { name: "pIp6", type: "IPv6", required: false, many: false },
    ] as unknown as CompiledQuery["unbound"],
    schema: columns,
  };

  const s2020 = toJsonSchema(baseQuery, { draft: "2020-12", bigintAsString: "unsafe" });
  const s07 = toJsonSchema(baseQuery, { draft: "draft-07", bigintAsString: "always" });

  assert.equal(s2020.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(s07.$schema, "http://json-schema.org/draft-07/schema#");

  assert.deepEqual(s2020.parameters.properties!["p64"], { type: "string", pattern: "^-?\\d+$" });
  assert.deepEqual(s2020.parameters.properties!["pu256"], { type: "string", pattern: "^\\d+$" });
  assert.deepEqual(s2020.parameters.properties!["pDay"], { type: "string", pattern: "^-?\\d{4,6}-\\d{2}-\\d{2}$", format: "date" });
  assert.deepEqual(s2020.parameters.properties!["pUuid"], { type: "string", format: "uuid" });
  assert.deepEqual(s2020.parameters.properties!["pIp4"], { type: "string", format: "ipv4" });
  assert.deepEqual(s2020.parameters.properties!["pIp6"], { type: "string", format: "ipv6" });

  assert.deepEqual(s2020.row.properties!["i8"], { type: "integer", minimum: -128, maximum: 127 });
  assert.deepEqual(s2020.row.properties!["u8"], { type: "integer", minimum: 0, maximum: 255 });
  assert.deepEqual(s2020.row.properties!["i16"], { type: "integer", minimum: -32768, maximum: 32767 });
  assert.deepEqual(s2020.row.properties!["u16"], { type: "integer", minimum: 0, maximum: 65535 });
  assert.deepEqual(s2020.row.properties!["i32"], { type: "integer", minimum: -2147483648, maximum: 2147483647 });
  assert.deepEqual(s2020.row.properties!["u32"], { type: "integer", minimum: 0, maximum: 4294967295 });
  assert.deepEqual(s2020.row.properties!["dec0"], { type: "string", pattern: "^-?\\d+$" });
  assert.deepEqual(s2020.row.properties!["dec4"], { type: "string", pattern: "^-?\\d+(?:\\.\\d{1,4})?$" });
  assert.deepEqual(s2020.row.properties!["d16"], { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", format: "date" });
  assert.deepEqual(s2020.row.properties!["dt"], { type: "string", format: "date-time" });
  assert.deepEqual(s2020.row.properties!["fs"], { type: "string", maxLength: 8 });
  assert.deepEqual(s2020.row.properties!["arr"], { type: "array", items: { type: "integer", minimum: -32768, maximum: 32767 } });
  assert.deepEqual(s2020.row.properties!["kv"], { type: "object", additionalProperties: { type: "number" } });
  assert.deepEqual(s2020.row.properties!["doc"], { type: "object" });

  // Named Tuple produces fixed-length tuple schema matching toJsonFriendly array serialization
  assert.deepEqual(s2020.row.properties!["namedTuple"], {
    type: "array",
    prefixItems: [
      { type: "integer", minimum: 0, maximum: 65535 },
      { anyOf: [{ type: "string" }, { type: "null" }] },
    ],
    items: false,
    minItems: 2,
    maxItems: 2,
  });
  assert.deepEqual(s07.row.properties!["namedTuple"], {
    type: "array",
    items: [
      { type: "integer", minimum: 0, maximum: 65535 },
      { anyOf: [{ type: "string" }, { type: "null" }] },
    ],
    additionalItems: false,
    minItems: 2,
    maxItems: 2,
  });
  assert.deepEqual(s07.row.properties!["saf"], {
    anyOf: [{ type: "string", pattern: "^\\d+$" }, { type: "null" }],
  });
  assert.deepEqual(s2020.row.properties!["saf"], {
    anyOf: [
      { type: "integer", minimum: 0, maximum: 9007199254740991 },
      { type: "string", pattern: "^\\d+$" },
      { type: "null" },
    ],
  });
});

test("L5, L10 [property]: toJsonSchema outputs are deeply frozen, byte-deterministic, and validate real toJson(table) rows (#498)", () => {
  const colSpecs = {
    i32: t.Int32,
    i64: t.Int64,
    u64: t.UInt64,
    dec: t.Decimal(18, 4),
    flag: t.Bool,
    label: t.LowCardinality(t.String),
    side: t.Enum("BUY", "SELL"),
    day: t.Date,
    ts: t.DateTime64(3, "UTC"),
    id: t.UUID,
    ip4: t.IPv4,
    ip6: t.IPv6,
    note: t.Nullable(t.String),
    tags: t.Array(t.UInt16),
    kv: t.Map(t.String, t.Int64),
    pair: t.Tuple(t.UInt32, t.Nullable(t.String)),
    namedPair: t.Tuple(t.UInt16, t.String),
  } as const;

  const baseFrame = tableRef("demo", "events", colSpecs);
  const query = baseFrame.filter((r) => [
    r.side.eq(param("side")),
    r.i64.ge(param("minId")),
    r.label.isIn(param.optional("labels")),
  ]);
  const sealed = seal({ query }, { target: "endpoints" }).manifest.queries[0]!;
  // Inject a named Tuple column alongside sealed output to exercise exact named-Tuple JSON output.
  const entryWithNamedTuple = {
    ...sealed,
    columns: sealed.columns.map((c) => (c.name === "namedPair" ? { name: "namedPair", type: "Tuple(code UInt16, tag String)" } : c)),
  };

  const rowsInput = [
    {
      i32: -42,
      i64: 123n,
      u64: 9_007_199_254_740_993n,
      dec: new DecimalValueImpl(123450n, 4),
      flag: true,
      label: "alpha",
      side: "BUY",
      day: new DateValueImpl(20454),
      ts: new InstantValueImpl(1_767_225_600_125n, 3),
      id: "550e8400-e29b-41d4-a716-446655440000",
      ip4: "192.0.2.1",
      ip6: "2001:db8::1",
      note: null,
      tags: [1, 200],
      kv: new Map<string, bigint>([["safe", 42n], ["wide", 9_007_199_254_740_999n]]),
      pair: [7, "ok"],
      namedPair: [99, "tag-a"],
    },
    {
      i32: 2_147_483_647,
      i64: -9_007_199_254_740_999n,
      u64: 0n,
      dec: new DecimalValueImpl(-50000n, 4),
      flag: false,
      label: "beta",
      side: "SELL",
      day: new DateValueImpl(20455),
      ts: new InstantValueImpl(1_767_225_601_000n, 3),
      id: "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
      ip4: "10.0.0.1",
      ip6: "::1",
      note: "memo",
      tags: [],
      kv: new Map<string, bigint>(),
      pair: [0, null],
      namedPair: [1, "tag-b"],
    },
  ];
  const table = fromRows(rowsInput, { columns: colSpecs });
  assert.ok(table instanceof TableImpl);

  for (const draft of ["2020-12", "draft-07"] as const) {
    for (const bigintAsString of ["unsafe", "always"] as const) {
      const a = toJsonSchema(entryWithNamedTuple, { draft, bigintAsString });
      const b = toJsonSchema(entryWithNamedTuple, { draft, bigintAsString });
      assertDeepFrozen(a);
      assert.equal(JSON.stringify(a), JSON.stringify(b), `byte determinism failed for ${draft}/${bigintAsString}`);

      const jsonRows = JSON.parse(toJson(table, { bigintAsString })) as Record<string, unknown>[];
      assert.equal(jsonRows.length, 2);
      for (let i = 0; i < jsonRows.length; i++) {
        const err = validateSchemaValue(a.row, jsonRows[i], draft, `row[${i}]`);
        assert.equal(err, undefined, `${draft}/${bigintAsString}: ${err}`);
      }

      // Valid parameters validate cleanly against parameters schema
      const validParams = { side: "BUY", minId: "9007199254740993" };
      assert.equal(validateSchemaValue(a.parameters, validParams, draft, "params"), undefined);
      assert.ok(validateSchemaValue(a.parameters, { side: "HOLD", minId: "1" }, draft) !== undefined);
      assert.ok(validateSchemaValue(a.parameters, { side: "BUY", minId: 1 }, draft) !== undefined);
      assert.ok(validateSchemaValue(a.parameters, { side: "BUY", minId: "1", extra: true }, draft) !== undefined);

      // Invalid rows must be rejected
      const missingCol = { ...jsonRows[0] };
      delete missingCol["label"];
      assert.ok(validateSchemaValue(a.row, missingCol, draft) !== undefined);
      assert.ok(validateSchemaValue(a.row, { ...jsonRows[0], extraCol: 1 }, draft) !== undefined);
      assert.ok(validateSchemaValue(a.row, { ...jsonRows[0], namedPair: [1] }, draft) !== undefined);
      assert.ok(validateSchemaValue(a.row, { ...jsonRows[0], namedPair: { code: 1, tag: "a" } }, draft) !== undefined);
      if (bigintAsString === "always") {
        assert.ok(validateSchemaValue(a.row, { ...jsonRows[0], i64: 123 }, draft) !== undefined);
      }
    }
  }
});

test("L5, L10 [fixture]: toSerializableRows(), toMarkdown(), and toJsonSchema() domain.pattern emission (#534)", () => {
  const tblCols = {
    big: t.Int64,
    dec: t.Decimal(10, 2),
    day: t.Date,
    ts: t.DateTime64(3, "UTC"),
    note: t.Nullable(t.String),
  };
  const tbl = new TableImpl<import("../spec/contracts.ts").SchemaOfSpec<typeof tblCols>>(
    2,
    [
      {
        info: { name: "big", typeText: "Int64", dtype: { kind: "int", bits: 64, signed: true } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => [42n, 9_007_199_254_740_993n][i]!,
      },
      {
        info: { name: "dec", typeText: "Decimal(10, 2)", dtype: { kind: "decimal", precision: 10, scale: 2 } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => new DecimalValueImpl([1234n, -50n][i]!, 2),
      },
      {
        info: { name: "day", typeText: "Date", dtype: { kind: "date", wide: false } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => new DateValueImpl([20_000, 20_001][i]!),
      },
      {
        info: { name: "ts", typeText: "DateTime64(3, 'UTC')", dtype: { kind: "datetime64", precision: 3, timezone: "UTC" } },
        length: 2,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => new InstantValueImpl([1_700_000_000_125n, 1_700_000_001_000n][i]!, 3, "UTC"),
      },
      {
        info: { name: "note", typeText: "Nullable(String)", dtype: { kind: "nullable", inner: { kind: "string" } } },
        length: 2,
        nullCount: 1,
        storage: { kind: "nested" },
        readValue: (i) => ["ok", null][i] ?? null,
      },
    ],
    {
      queryId: "q-io-534",
      planHash: "0".repeat(32),
      complete: true,
      order: "total",
      approximate: [],
      cache: "none",
      advice: [],
      ledger: { laws: [], entries: [] },
    },
  );

  // 1. toSerializableRows handles safe vs always bigintAsString, wrappers, and Response.json round-trip.
  const rowsDefault = toSerializableRows(tbl);
  assert.equal(rowsDefault.length, 2);
  assert.equal(rowsDefault[0]!.big, 42);
  assert.equal(rowsDefault[1]!.big, "9007199254740993");
  assert.equal(rowsDefault[0]!.dec, "12.34");
  assert.equal(rowsDefault[0]!.day, "2024-10-04");
  assert.equal(rowsDefault[0]!.ts, "2023-11-14T22:13:20.125Z");
  assert.equal(rowsDefault[1]!.note, null);
  assert.doesNotThrow(() => JSON.stringify(rowsDefault));

  const rowsAlways = toSerializableRows(tbl, { bigintAsString: "always" });
  assert.equal(rowsAlways[0]!.big, "42");
  assert.equal(rowsAlways[1]!.big, "9007199254740993");

  // 2. toMarkdown delegates to table.toMarkdown() and rejects non-table inputs.
  const md = toMarkdown(tbl, { maxRows: 1 });
  assert.ok(md.startsWith("| big | dec | day | ts | note |\n"), md);
  assert.match(md, /_… and 1 more row \(2 total\)\._$/);
  assert.throws(() => toMarkdown({} as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => toSerializableRows({} as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  tbl.detach();
  assert.throws(() => toSerializableRows(tbl), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => toMarkdown(tbl), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");

  // 3. toJsonSchema emits JSON Schema `pattern` from domain.pattern?.regex on scalar, nullable, and parameter schemas.
  const baseCompiled = tableRef("app", "accounts", { code: t.String })
    .filter((r) => r.code.eq(param("code_p", t.String)))
    .sql();
  const compiledWithDomains: CompiledQuery = {
    ...baseCompiled,
    unbound: [
      {
        name: "code_p",
        type: "String",
        required: true,
        many: false,
        domain: {
          list: { standing: "declared", sources: ["annotation"], values: [{ value: "USD" }] },
          pattern: { regex: "^[A-Z]{3}$", standing: "declared", sources: ["constraint"] },
        },
      },
      {
        name: "opt_p",
        type: "Nullable(String)",
        required: false,
        many: false,
        domain: { pattern: { regex: "^[0-9]+$", standing: "declared", sources: ["constraint"] } },
      },
    ] as unknown as CompiledQuery["unbound"],
    schema: [
      {
        name: "code",
        typeText: "String",
        dtype: { kind: "string" },
        domain: { pattern: { regex: "^[A-Z]{3}$", standing: "declared", sources: ["constraint"] } },
      },
      {
        name: "opt_code",
        typeText: "Nullable(String)",
        dtype: { kind: "nullable", inner: { kind: "string" } },
        domain: { pattern: { regex: "^[0-9]+$", standing: "declared", sources: ["constraint"] } },
      },
    ] as unknown as readonly ResultColumn[],
  };
  const schema = toJsonSchema(compiledWithDomains);
  const codeParamProp = (schema.parameters.properties as Record<string, JsonSchema>)["code_p"]!;
  assert.equal(codeParamProp.pattern, "^[A-Z]{3}$");
  assert.deepEqual(codeParamProp.examples, ["USD"]);
  const optParamProp = (schema.parameters.properties as Record<string, JsonSchema>)["opt_p"]!;
  assert.ok(Array.isArray(optParamProp.anyOf));
  assert.equal((optParamProp.anyOf![0] as JsonSchema).pattern, "^[0-9]+$");
  assert.equal((schema.row.properties as Record<string, JsonSchema>)["code"]!.pattern, "^[A-Z]{3}$");
  const optProp = (schema.row.properties as Record<string, JsonSchema>)["opt_code"]!;
  assert.ok(Array.isArray(optProp.anyOf));
  assert.equal((optProp.anyOf![0] as JsonSchema).pattern, "^[0-9]+$");

  // Sealed query with assumed matches() law converts cleanly via toJsonSchema().
  const ref = tableRef("app", "accounts", { code: t.String }).expect(law.matches("code", "^[A-Z]{3}$"), { assume: true });
  const sealed = seal({ q: ref.filter((r) => r.code.eq(param("code_p", t.String))) }, { target: "endpoints" });
  const sealedSchema = toJsonSchema(sealed.manifest.queries[0]!);
  assert.equal((sealedSchema.parameters.properties as Record<string, JsonSchema>)["code_p"]!.type, "string");
});

test("L5, L10 [fixture]: (§4.3) toJsonSchema accepts Frame, Table, and SemanticModel with RequestPolicy allow-lists (#538)", () => {
  // 1. Frame -> both parameters AND output row schema (preserving field domains!)
  const orders = tableRef("shop", "orders", {
    id: t.UInt64,
    status: t.Enum("open", "closed"),
    region: t.String,
    amount: t.Float64,
  });
  const frame = orders
    .filter((r) => r.region.eq(param("reg", t.String)))
    .select("id", "status", "amount");
  const fromFrame = toJsonSchema(frame);
  assertDeepFrozen(fromFrame);
  assert.deepEqual(fromFrame.parameters.required, ["reg"]);
  assert.deepEqual((fromFrame.parameters.properties as Record<string, JsonSchema>)["reg"], { type: "string" });
  assert.deepEqual(fromFrame.row.required, ["id", "status", "amount"]);
  assert.deepEqual((fromFrame.row.properties as Record<string, JsonSchema>)["status"], { type: "string", enum: ["open", "closed"] });

  // 2. Materialized Table -> empty parameter schema + typed row schema
  const tbl = fromRows(
    [{ id: 1n, label: "alpha", active: true }],
    { columns: { id: t.Int64, label: t.String, active: t.Bool } },
  );
  const fromTable = toJsonSchema(tbl);
  assertDeepFrozen(fromTable);
  assert.deepEqual(fromTable.parameters.properties, {});
  assert.deepEqual(fromTable.row.required, ["id", "label", "active"]);
  assert.deepEqual((fromTable.row.properties as Record<string, JsonSchema>)["label"], { type: "string" });
  assert.deepEqual((fromTable.row.properties as Record<string, JsonSchema>)["active"], { type: "boolean" });

  // 3. SemanticModel -> OpenAI/MCP-ready AnalyticalRequest schema + output row schema, constrained by RequestPolicy
  const customers = tableRef("shop", "customers", { cid: t.UInt32, tier: t.String });
  const model = createModel(
    { shop: { orders, customers } },
    {
      shop: {
        orders: {
          dimensions: (r) => ({ reg_lo: r.region.str.lower() }),
          measures: (r) => ({
            order_count: count(),
            revenue: r.amount.sum(),
          }),
        },
        customers: {
          measures: () => ({ cust_count: count() }),
        },
      },
    },
  );

  const unrestricted = toJsonSchema(model);
  assertDeepFrozen(unrestricted);
  const uProps = unrestricted.parameters.properties as Record<string, JsonSchema>;
  assert.deepEqual(unrestricted.parameters.required, ["from"]);
  assert.deepEqual(uProps["from"]!.enum, ["shop.orders", "shop.customers"]);
  assert.ok(Array.isArray(((uProps["measures"]!.items as JsonSchema).enum)));
  assert.ok(((uProps["measures"]!.items as JsonSchema).enum as readonly string[]).includes("revenue"));
  assert.ok(Array.isArray(((uProps["select"]!.items as JsonSchema).enum)));
  assert.ok(Array.isArray(unrestricted.row.anyOf) && unrestricted.row.anyOf.length === 2);

  const scoped = toJsonSchema(model, {
    table: "shop.orders",
    policy: {
      allowTables: ["shop.orders"],
      allowMeasures: ["revenue"],
      allowDimensions: ["status", "reg_lo"],
      maxLimit: 100,
      maxGroupBy: 3,
      requireTimeRange: false,
    },
  });
  const sProps = scoped.parameters.properties as Record<string, JsonSchema>;
  assert.deepEqual(sProps["from"]!.enum, ["shop.orders"]);
  assert.deepEqual((sProps["measures"]!.items as JsonSchema).enum, ["revenue"]);
  assert.deepEqual((sProps["by"]!.items as JsonSchema).enum, ["status", "reg_lo"]);
  assert.deepEqual((sProps["select"]!.items as JsonSchema).enum, ["status", "reg_lo"]);
  assert.equal(sProps["limit"]!.maximum, 100);
  assert.equal(sProps["by"]!.maxItems, 3);
  assert.ok((scoped.row.properties as Record<string, JsonSchema>)["status"]);
  assert.ok((scoped.row.properties as Record<string, JsonSchema>)["revenue"]);

  // Unknown table option rejects cleanly
  assert.throws(() => toJsonSchema(model, { table: "shop.missing" }), (e) => e instanceof ChdfError && e.code === "E-NAME");

  // 4. ADR 0192 (#578): model.toJsonSchema() parity with toJsonSchema(model) & equality-map where shorthand schema
  assert.deepEqual(model.toJsonSchema(), unrestricted);
  const policyWithWhereCap = {
    allowTables: ["shop.orders"],
    allowMeasures: ["revenue"],
    allowFilterDimensions: ["status", "reg_lo"],
    maxWhereClauses: 4,
  } as const;
  const scopedMethod = model.toJsonSchema({ table: "shop.orders", policy: policyWithWhereCap });
  const scopedStandalone = toJsonSchema(model, { table: "shop.orders", policy: policyWithWhereCap });
  assert.deepEqual(scopedMethod, scopedStandalone);
  assertDeepFrozen(scopedMethod);
  const whereProp = (scopedMethod.parameters.properties as Record<string, JsonSchema>)["where"]!;
  assert.ok(Array.isArray(whereProp.anyOf) && whereProp.anyOf.length === 2, "where schema should accept array OR equality map via anyOf");
  const [arrBranch, mapBranch] = whereProp.anyOf as readonly JsonSchema[];
  assert.equal(arrBranch!.type, "array");
  assert.equal(arrBranch!.maxItems, 4);
  assert.equal(mapBranch!.type, "object");
  assert.equal(mapBranch!.additionalProperties, false);
  assert.equal(mapBranch!.maxProperties, 4);
  assert.deepEqual(Object.keys((mapBranch!.properties as Record<string, JsonSchema>) ?? {}).sort(), ["reg_lo", "status"]);
});

test("L5, L10 [fixture]: fromRows() infers static keyof Row column names without explicit columns and works with Table accessors & toLocal() (#575, decision 0186)", () => {
  interface TradeRow {
    readonly sym: string;
    readonly qty: number;
    readonly px: number;
  }
  const rows: readonly TradeRow[] = [
    { sym: "AAPL", qty: 100, px: 185.5 },
    { sym: "MSFT", qty: 50, px: 420.0 },
  ];
  const tbl = fromRows(rows);
  // Compile-time key inference lets tbl.col("sym") and tbl.toLocal().select("sym", "px") type-check directly.
  assert.deepEqual(tbl.col("sym").toArray(), ["AAPL", "MSFT"]);
  assert.deepEqual(tbl.col("qty").toArray(), [100, 50]);
  assert.equal(tbl.isEmpty, false);
  assert.deepEqual(tbl.first(), { sym: "AAPL", qty: 100, px: 185.5 });
  assert.deepEqual(tbl.at(-1), { sym: "MSFT", qty: 50, px: 420.0 });
  assert.deepEqual(tbl.map((r) => r.sym), ["AAPL", "MSFT"]);
  assert.deepEqual(
    tbl.toLocal().select("sym", "px").collect().toObjects(),
    [
      { sym: "AAPL", px: 185.5 },
      { sym: "MSFT", px: 420.0 },
    ],
  );
  // Empty rows still produce a valid empty DynamicSchema table.
  const empty = fromRows([]);
  assert.equal(empty.isEmpty, true);
  assert.equal(empty.first(), undefined);
});

test("L5, L10 [fixture]: (decision 0182, #570) toCsv, toTsv, and toNdjson accept AnyTable alongside Table<S>", () => {
  const typedTbl = fromRows(
    [
      { id: 1n, tag: "alpha", note: null },
      { id: 9_007_199_254_740_993n, tag: "beta", note: "ok" },
    ],
    { columns: { id: t.Int64, tag: t.String, note: t.Nullable(t.String) } },
  );
  const anyTbl: import("../spec/contracts.ts").AnyTable = typedTbl;
  assert.equal(toCsv(anyTbl), toCsv(typedTbl));
  assert.equal(toTsv(anyTbl), toTsv(typedTbl));
  assert.equal(toNdjson(anyTbl), toNdjson(typedTbl));
  assert.equal(toJson(anyTbl), toJson(typedTbl));
  assert.equal(toMarkdown(anyTbl), toMarkdown(typedTbl));
  assert.equal(toLocal(anyTbl).filter((r) => r["tag"]!.eq("beta")).collect().numRows, 1);
});

test("L5, L10 [fixture]: (#618) toNdjson, toJson, toSerializableRows, toCsv, and fromRows preserve __proto__ columns and Map keys", () => {
  // 1. toNdjson preserves own "__proto__" column without mutating prototype
  const single = fromRows([{ ["__proto__"]: "oops", x: 1 }]);
  const ndjson = toNdjson(single);
  assert.equal(ndjson, '{"__proto__":"oops","x":1}');
  assert.equal(toJson(single), '[{"__proto__":"oops","x":1}]');

  const serialRows = toSerializableRows(single);
  assert.equal(Object.hasOwn(serialRows[0]!, "__proto__"), true);
  assert.equal(serialRows[0]!["__proto__"], "oops");
  assert.equal(Object.getPrototypeOf(serialRows[0]!), Object.prototype);

  // Round-trip through fromNdjson preserves "__proto__" value
  const parsed = fromNdjson(ndjson);
  assert.deepEqual(parsed.columns.map((c) => c.name), ["__proto__", "x"]);
  assert.equal(parsed.col("__proto__").get(0), "oops");
  assert.equal(parsed.col("x").get(0), 1);

  // 2. fromRows treats missing "__proto__" / "constructor" on later rows as null (not Object.prototype / Object)
  const sparse = fromRows([{ ["__proto__"]: "oops", ["constructor"]: "val", x: 1 }, { x: 2 }]);
  assert.deepEqual(sparse.col("__proto__").toArray(), ["oops", null]);
  assert.deepEqual(sparse.col("constructor").toArray(), ["val", null]);
  assert.equal(
    toNdjson(sparse),
    '{"__proto__":"oops","constructor":"val","x":1}\n{"__proto__":null,"constructor":null,"x":2}',
  );

  // 3. Map column containing "__proto__" key preserves "__proto__" in toJson, toNdjson, toSerializableRows, and toCsv
  const mapTbl = fromRows(
    [{ m: new Map<string, string>([["__proto__", "trap"], ["ok", "yes"]]) }],
    { columns: { m: t.Map(t.String, t.String) } },
  );
  assert.equal(toNdjson(mapTbl), '{"m":{"__proto__":"trap","ok":"yes"}}');
  assert.equal(toJson(mapTbl), '[{"m":{"__proto__":"trap","ok":"yes"}}]');
  const mapRow = toSerializableRows(mapTbl)[0]!["m"] as Record<string, unknown>;
  assert.equal(Object.hasOwn(mapRow, "__proto__"), true);
  assert.equal(mapRow["__proto__"], "trap");
  assert.ok(toCsv(mapTbl).includes('"__proto__""'));
});

test("L2, L5, L10, L11 [fixture]: SemanticModel.toJsonSchema() honors maxHops, recursive $defs/definitions, compare/rollup columns, per-table scoping, and date+date-time recordedAt (#625, decision 0216)", () => {
  const countries = tableRef("corp", "countries", { code: t.String, continent: t.String });
  const orgs = tableRef("corp", "orgs", { org_id: t.UInt32, tier: t.String, country_code: t.String });
  const employees = tableRef("corp", "employees", {
    emp_id: t.UInt32,
    name: t.String,
    manager_id: t.Nullable(t.UInt32),
    org_id: t.UInt32,
  });
  const sales = tableRef("corp", "sales", {
    sale_id: t.UInt32,
    day: t.Date,
    emp_id: t.UInt32,
    region: t.String,
    amount: t.Float64,
    qty: t.UInt32,
  }).withRoles({
    eventTime: "day",
    measures: [
      ["amount", { kind: "additive" }],
      ["qty", { kind: "additive" }],
    ],
  });

  const model = createModel(
    { corp: { countries, orgs, employees, sales } },
    {
      corp: {
        countries: { unique: ["code"] },
        orgs: {
          unique: ["org_id"],
          relations: {
            country: { to: "countries", on: { country_code: "code" }, expect: "m:1" },
          },
        },
        employees: {
          unique: ["emp_id"],
          relations: {
            manager: { to: "employees", on: { manager_id: "emp_id" }, expect: "m:1" },
            org: { to: "orgs", on: "org_id", expect: "m:1" },
          },
          measures: () => ({ headcount: count() }),
        },
        sales: {
          relations: {
            rep: { to: "employees", on: "emp_id", expect: "m:1" },
          },
          measures: (r) => ({
            revenue: r.amount.sum(),
            order_count: count(),
          }),
        },
      },
    },
  );

  // 1. Multi-hop maxHops traversal (0, 1, 2, 3) + cumulative allowRelations + self-referential cycle safety
  const hops0 = model.toJsonSchema({ table: "corp.sales", policy: { maxHops: 0 } });
  const hops1 = model.toJsonSchema({ table: "corp.sales", policy: { maxHops: 1 } });
  const hops2 = model.toJsonSchema({ table: "corp.sales", policy: { maxHops: 2 } });
  const hops3 = model.toJsonSchema({ table: "corp.sales", policy: { maxHops: 3 } });
  const byEnum = (s: ReturnType<typeof toJsonSchema>): readonly string[] =>
    ((s.parameters.properties as Record<string, JsonSchema>)["by"]!.items as JsonSchema).enum as readonly string[];

  assert.ok(!byEnum(hops0).some((c) => c.includes(".")), "maxHops=0 must exclude all relation paths");
  assert.ok(byEnum(hops1).includes("rep.name") && !byEnum(hops1).includes("rep.org.tier"));
  assert.ok(byEnum(hops2).includes("rep.org.tier") && byEnum(hops2).includes("rep.manager.name") && !byEnum(hops2).includes("rep.org.country.continent"));
  assert.ok(byEnum(hops3).includes("rep.org.country.continent") && byEnum(hops3).includes("rep.manager.manager.name"));

  // Self-referential employees.manager bounded cleanly by maxHops
  const empHops2 = model.toJsonSchema({ table: "corp.employees", policy: { maxHops: 2 } });
  assert.ok(byEnum(empHops2).includes("manager.name"));
  assert.ok(byEnum(empHops2).includes("manager.manager.name"));
  assert.ok(!byEnum(empHops2).includes("manager.manager.manager.name"));

  // Cumulative allowRelations path enforcement matches validateRequest()
  const relScoped = model.toJsonSchema({
    table: "corp.sales",
    policy: { allowRelations: ["rep", "rep.org"], maxHops: 3 },
  });
  assert.ok(byEnum(relScoped).includes("rep.name"));
  assert.ok(byEnum(relScoped).includes("rep.org.tier"));
  assert.ok(!byEnum(relScoped).includes("rep.manager.name"), "disallowed relation rep.manager must be excluded");
  assert.ok(!byEnum(relScoped).includes("rep.org.country.continent"), "disallowed hop rep.org.country must be excluded");

  // Negative maxHops rejects cleanly
  assert.throws(() => model.toJsonSchema({ policy: { maxHops: -1 } }), (e) => e instanceof ChdfError && e.code === "E-IR");

  // 2. Recursive $defs (2020-12) and definitions (draft-07), compare & rollup columns, per-table scoping, recordedAt date + date-time
  for (const draft of ["2020-12", "draft-07"] as const) {
    const full = model.toJsonSchema({ draft });
    assertDeepFrozen(full);
    assert.equal(JSON.stringify(full), JSON.stringify(toJsonSchema(model, { draft })));

    const defsObj = draft === "2020-12" ? full.parameters.$defs : full.parameters.definitions;
    assert.ok(defsObj && defsObj["WhereExpr"] && defsObj["HavingExpr"], `${draft} must emit recursive WhereExpr & HavingExpr defs`);
    assert.ok(Array.isArray(full.parameters.allOf) && full.parameters.allOf.length === 4, "multi-table model must emit per-table allOf if/then rules");

    // 2a. Arbitrary-depth nested boolean filter tree (depth 3: and -> or -> not -> and -> leaf) validates cleanly
    const deepValidReq = {
      from: "corp.sales",
      by: ["region", "rep.org.tier"],
      every: "1d",
      measures: ["revenue"],
      compare: { shift: "7d" },
      recordedAt: "2026-01-15",
      where: [
        {
          and: [
            {
              or: [
                { not: { and: [{ col: "region", op: "eq", value: "US" }, { col: "rep.org.country.continent", op: "ne", value: "EU" }] } },
                { col: "rep.name", op: "icontains", value: "alice" },
              ],
            },
          ],
        },
      ],
      having: [
        {
          or: [
            { and: [{ col: "revenue_delta", op: "gt", value: 10 }, { not: { col: "revenue_pct", op: "lt", value: 0.05 } }] },
            { col: "region", op: "eq", value: "APAC" },
          ],
        },
      ],
      orderBy: [{ by: "revenue_prev", dir: "desc" }, "revenue_delta", "revenue_pct"],
    };
    assert.equal(validateSchemaValue(full.parameters, deepValidReq, draft), undefined);

    // 2b. Compare output row validates against full.row
    assert.equal(
      validateSchemaValue(full.row, { day: "2026-01-15", region: "US", revenue: 150, revenue_prev: 100, revenue_delta: 50, revenue_pct: 0.5 }, draft),
      undefined,
    );

    // 2c. Rollup columns come from columnMeta measure roles (amount, qty), NOT declared measures (revenue, order_count)
    assert.equal(validateSchemaValue(full.parameters, { from: "corp.sales", rollup: ["amount", "qty"], orderBy: ["amount_delta"] }, draft), undefined);
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.sales", rollup: ["revenue"] }, draft) !== undefined,
      "rollup column enum must not accept declared model measures lacking columnMeta measure role",
    );
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.employees", rollup: ["amount"] }, draft) !== undefined,
      "employees has no measure-role columns so rollup list must reject sales column",
    );

    // 2d. Per-table scoping rejects cross-table measures, by, select, where (array & map), having, and orderBy
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.sales", measures: ["headcount"] }, draft) !== undefined,
      "sales must reject employees measure headcount",
    );
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.employees", measures: ["revenue"] }, draft) !== undefined,
      "employees must reject sales measure revenue",
    );
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.countries", measures: ["headcount"] }, draft) !== undefined,
      "countries has 0 declared measures and must reject measures from other tables",
    );
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.employees", by: ["region"] }, draft) !== undefined,
      "employees must reject sales-only column region in by",
    );
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.employees", where: { region: "US" } }, draft) !== undefined,
      "employees must reject sales-only column region in equality-map where",
    );
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.employees", where: [{ and: [{ col: "region", op: "eq", value: "US" }] }] }, draft) !== undefined,
      "employees must reject sales-only column region inside nested WhereExpr",
    );
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.employees", having: [{ col: "revenue_delta", op: "gt", value: 0 }] }, draft) !== undefined,
      "employees must reject sales compare column in having",
    );
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.employees", orderBy: ["revenue_prev"] }, draft) !== undefined,
      "employees must reject sales compare column in orderBy",
    );

    // 2e. recordedAt accepts ISO calendar date, ISO date-time, and mixed per-relation map; rejects bogus strings
    assert.equal(validateSchemaValue(full.parameters, { from: "corp.sales", measures: ["revenue"], recordedAt: "2026-01-15" }, draft), undefined);
    assert.equal(validateSchemaValue(full.parameters, { from: "corp.sales", measures: ["revenue"], recordedAt: "2026-01-15T12:30:00Z" }, draft), undefined);
    assert.equal(
      validateSchemaValue(full.parameters, { from: "corp.sales", measures: ["revenue"], recordedAt: { rep: "2026-01-15", fx: "2026-01-15T00:00:00Z" } }, draft),
      undefined,
    );
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.sales", measures: ["revenue"], recordedAt: "not-a-date" }, draft) !== undefined,
    );
    assert.ok(
      validateSchemaValue(full.parameters, { from: "corp.sales", measures: ["revenue"], recordedAt: { rep: "not-a-date" } }, draft) !== undefined,
    );
  }
});

test("L5, L10 [fixture]: Table.toSerializableRows, toJson, toCsv, toNdjson match standalone io writers across Table, AnyTable, empty tables, and __proto__ (#621, decision 0212)", () => {
  const typed = fromRows(
    [
      { id: 1n, big: 9_007_199_254_740_993n, note: "a,b", ["__proto__"]: "p0" },
      { id: 2n, big: -42n, note: null, ["__proto__"]: "p1" },
    ],
    { columns: { id: t.Int64, big: t.Int64, note: t.Nullable(t.String), ["__proto__"]: t.String } },
  );
  const anyTbl: import("../spec/contracts.ts").AnyTable = typed;

  assert.deepEqual(typed.toSerializableRows(), toSerializableRows(typed));
  assert.deepEqual(typed.toSerializableRows({ bigintAsString: "always" }), toSerializableRows(typed, { bigintAsString: "always" }));
  assert.equal(typed.toJson(), toJson(typed));
  assert.equal(typed.toJson({ pretty: true, bigintAsString: "always" }), toJson(typed, { pretty: true, bigintAsString: "always" }));
  assert.equal(typed.toCsv(), toCsv(typed));
  assert.equal(typed.toCsv({ delimiter: ";", header: false, nullText: "NULL", lineEnding: "\r\n" }), toCsv(typed, { delimiter: ";", header: false, nullText: "NULL", lineEnding: "\r\n" }));
  assert.equal(typed.toNdjson(), toNdjson(typed));
  assert.equal(typed.toNdjson({ bigintAsString: "always" }), toNdjson(typed, { bigintAsString: "always" }));

  // AnyTable methods match identically
  assert.deepEqual(anyTbl.toSerializableRows(), toSerializableRows(anyTbl));
  assert.equal(anyTbl.toJson({ pretty: 2 }), toJson(anyTbl, { pretty: 2 }));
  assert.equal(anyTbl.toCsv(), toCsv(anyTbl));
  assert.equal(anyTbl.toNdjson(), toNdjson(anyTbl));

  // Unified plain-object prototype on rows() matches toObjects()
  assert.deepEqual([...typed.rows()], typed.toObjects());
  assert.equal(Object.getPrototypeOf([...typed.rows()][0]), Object.prototype);

  // Empty tables
  const empty = fromRows([], { columns: { id: t.Int64, name: t.String } });
  assert.deepEqual(empty.toSerializableRows(), []);
  assert.equal(empty.toJson(), "[]");
  assert.equal(empty.toNdjson(), "");
  assert.equal(empty.toCsv(), "id,name");
  assert.equal(empty.toCsv({ header: false }), "");
});

test("L4, L5 [fixture]: fromRows/fromCsv/fromJson/fromNdjson round-trip IPv4, IPv6, Enum8/16, FixedString(N), Nullable, and LowCardinality through toArrow()/fromArrow() (#653)", () => {
  const schema = {
    ip4: t.IPv4,
    ip6: t.IPv6,
    e8: t.Enum8("a", "b"),
    e16: t.Enum16({ neg: -500, pos: 500 }),
    fs: t.FixedString(4),
    lc_ip4: t.LowCardinality(t.IPv4),
    lc_nip4: t.LowCardinality(t.Nullable(t.IPv4)),
    n_fs: t.Nullable(t.FixedString(4)),
  } as const;

  const rows = [
    { ip4: "127.0.0.1", ip6: "2001:db8::1", e8: "a", e16: "neg", fs: "a", lc_ip4: "127.0.0.1", lc_nip4: null, n_fs: null },
    { ip4: "10.0.0.2", ip6: "::ffff:192.0.2.1", e8: "b", e16: "pos", fs: "bc", lc_ip4: "10.0.0.2", lc_nip4: "192.168.0.1", n_fs: "xy" },
  ];

  for (const [label, tbl] of [
    ["fromRows", fromRows(rows, { columns: schema })],
    ["fromJson", fromJson(JSON.stringify(rows), { columns: schema })],
    ["fromNdjson", fromNdjson(rows.map((r) => JSON.stringify(r)).join("\n"), { columns: schema })],
    ["fromCsv", fromCsv("ip4,ip6,e8,e16,fs,lc_ip4,lc_nip4,n_fs\n127.0.0.1,2001:db8::1,a,neg,a,127.0.0.1,,\n10.0.0.2,::ffff:192.0.2.1,b,pos,bc,10.0.0.2,192.168.0.1,xy", { columns: schema })],
  ] as const) {
    const rt = fromArrow(tbl.toArrow());
    assert.deepEqual(rt.col("ip4").toArray(), ["127.0.0.1", "10.0.0.2"], `${label} ip4`);
    assert.deepEqual(rt.col("ip6").toArray(), ["2001:db8::1", "::ffff:192.0.2.1"], `${label} ip6`);
    assert.deepEqual(rt.col("e8").toArray(), ["a", "b"], `${label} e8`);
    assert.deepEqual(rt.col("e16").toArray(), ["neg", "pos"], `${label} e16`);
    assert.deepEqual(rt.col("fs").toArray(), ["a\0\0\0", "bc\0\0"], `${label} fs`);
    assert.deepEqual(rt.col("lc_ip4").toArray(), ["127.0.0.1", "10.0.0.2"], `${label} lc_ip4`);
    assert.deepEqual(rt.col("lc_nip4").toArray(), [null, "192.168.0.1"], `${label} lc_nip4`);
    assert.deepEqual(rt.col("n_fs").toArray(), [null, "xy\0\0"], `${label} n_fs`);
  }
});

test("L5, L10, S15 [fixture]: (#654 M-01) pre-1970 DateTime64 uses floor division and out-of-range DateTime rejects with E-TYPE instead of wrapping to 2106", () => {
  // 1. DateTime64(0) and DateTime64(1) floor pre-1970 sub-second instants (never jumping into 1970-01-01)
  const preTbl = fromRows(
    [
      {
        s0: "1969-12-31T23:59:59.500Z",
        d0: new Date("1969-12-31T23:59:59.500Z"),
        i0: new InstantValueImpl(-500n, 3, "UTC"),
        off0: "1970-01-01T00:30:00.500+01:00",
        s1: "1969-12-31T23:59:59.499Z",
      },
      {
        s0: "1969-12-31T23:59:59.000Z",
        d0: new Date("1969-12-31T23:59:59.000Z"),
        i0: new InstantValueImpl(-1000n, 3, "UTC"),
        off0: "1969-12-31T23:59:59.999Z",
        s1: "1969-12-31T23:59:59.500Z",
      },
    ],
    {
      columns: {
        s0: t.DateTime64(0, "UTC"),
        d0: t.DateTime64(0, "UTC"),
        i0: t.DateTime64(0, "UTC"),
        off0: t.DateTime64(0, "UTC"),
        s1: t.DateTime64(1, "UTC"),
      },
    },
  );
  assert.equal(String(preTbl.col("s0").get(0)), "1969-12-31T23:59:59Z");
  assert.equal(String(preTbl.col("d0").get(0)), "1969-12-31T23:59:59Z");
  assert.equal(String(preTbl.col("i0").get(0)), "1969-12-31T23:59:59Z");
  assert.equal(String(preTbl.col("off0").get(0)), "1969-12-31T23:30:00Z");
  assert.equal(String(preTbl.col("s1").get(0)), "1969-12-31T23:59:59.4Z");
  assert.equal(String(preTbl.col("s0").get(1)), "1969-12-31T23:59:59Z");
  assert.equal(String(preTbl.col("d0").get(1)), "1969-12-31T23:59:59Z");
  assert.equal(String(preTbl.col("i0").get(1)), "1969-12-31T23:59:59Z");
  assert.equal(String(preTbl.col("off0").get(1)), "1969-12-31T23:59:59Z");
  assert.equal(String(preTbl.col("s1").get(1)), "1969-12-31T23:59:59.5Z");

  // 2. DateTime accepts exact uint32 boundaries [1970-01-01T00:00:00Z .. 2106-02-07T06:28:15Z] and rejects outside with E-TYPE
  const bounds = fromRows(
    [{ ts: "1970-01-01T00:00:00Z" }, { ts: "2106-02-07T06:28:15Z" }],
    { columns: { ts: t.DateTime("UTC") } },
  );
  assert.deepEqual(bounds.col("ts").toArray().map(String), ["1970-01-01T00:00:00Z", "2106-02-07T06:28:15Z"]);

  for (const bad of [
    "1969-12-31T23:59:59Z",
    "1969-12-31T23:59:59.500Z",
    "1970-01-01T00:30:00.500+01:00",
    new Date("1969-12-31T23:59:59.500Z"),
    new InstantValueImpl(-500n, 3, "UTC"),
    -1n,
    -1,
    "2106-02-07T06:28:16Z",
    4_294_967_296n,
  ]) {
    assert.throws(
      () => fromRows([{ ts: bad }], { columns: { ts: t.DateTime("UTC") } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
      `DateTime must reject out-of-range value ${String(bad)}`,
    );
  }
});

test("L4, L5, L10, S23 [fixture]: (#654 M-02) coerceValue recursively coerces unnamed & named Tuples, validates FixedString/UUID/IPv4/IPv6, and accepts leading-dot decimals", () => {
  // 1. Recursive Tuple coercion (positional array, named object, CSV JSON string) + lossless Arrow round-trip
  const tupSchema = {
    pos: t.Tuple(t.Date, t.Date32, t.Decimal(10, 2), t.DateTime64(3, "UTC"), t.Int64),
    named: t.Tuple({
      day: t.Date32,
      price: t.Decimal(10, 2),
      at: t.DateTime64(3, "UTC"),
      note: t.Nullable(t.String),
    }),
  };
  const tupTbl = fromRows(
    [
      {
        pos: ["2025-06-15", "1969-12-31", ".5", "2025-06-15T12:30:00.250Z", "9007199254740993"],
        named: { day: "2025-06-15", price: "-.25", at: new Date("2025-06-15T12:30:00.250Z"), note: "ok" },
      },
      {
        pos: [new Date("2026-01-02T00:00:00Z"), "2026-01-02", "+.5", "2026-01-02T00:00:00.000Z", -7],
        named: ["2026-01-02", "5.", "2026-01-02T00:00:00.000Z", null],
      },
    ],
    { columns: tupSchema },
  );

  const pos0 = tupTbl.col("pos").get(0) as readonly unknown[];
  assert.ok(Object.isFrozen(pos0));
  assert.equal(String(pos0[0]), "2025-06-15");
  assert.equal(String(pos0[1]), "1969-12-31");
  assert.equal(String(pos0[2]), "0.50");
  assert.equal(String(pos0[3]), "2025-06-15T12:30:00.250Z");
  assert.equal(pos0[4], 9_007_199_254_740_993n);

  const named0 = tupTbl.col("named").get(0) as readonly unknown[];
  assert.equal(String(named0[0]), "2025-06-15");
  assert.equal(String(named0[1]), "-0.25");
  assert.equal(String(named0[2]), "2025-06-15T12:30:00.250Z");
  assert.equal(named0[3], "ok");

  // Arrow round-trip preserves exact tuple dates/decimals/instants (never silently turning dates into 1970-01-01!)
  const rtTup = fromArrow(tupTbl.toArrow());
  assert.deepEqual(rtTup.toSerializableRows(), tupTbl.toSerializableRows());
  assert.equal(String((rtTup.col("pos").get(0) as readonly unknown[])[0]), "2025-06-15");
  assert.equal(String((rtTup.col("named").get(0) as readonly unknown[])[0]), "2025-06-15");
  assert.equal(String((rtTup.col("named").get(0) as readonly unknown[])[1]), "-0.25");

  // Tuple from CSV JSON string (positional array and named object)
  const csvTup = fromCsv(
    'p,n\n"[""2025-06-15"","".5""]","{""day"":""2025-06-15"",""amt"":""-.5""}"',
    { columns: { p: t.Tuple(t.Date, t.Decimal(10, 2)), n: t.Tuple({ day: t.Date32, amt: t.Decimal(10, 2) }) } },
  );
  assert.equal(String((csvTup.col("p").get(0) as readonly unknown[])[0]), "2025-06-15");
  assert.equal(String((csvTup.col("p").get(0) as readonly unknown[])[1]), "0.50");
  assert.equal(String((csvTup.col("n").get(0) as readonly unknown[])[1]), "-0.50");

  // Tuple rejections
  assert.throws(() => fromRows([{ p: [1] }], { columns: { p: t.Tuple(t.Int32, t.String) } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ p: { a: 1, b: "x" } }], { columns: { p: t.Tuple(t.Int32, t.String) } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ p: { a: 1, extra: 2 } }], { columns: { p: t.Tuple({ a: t.Int32 }) } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ p: { a: 1 } }], { columns: { p: t.Tuple({ a: t.Int32, b: t.String }) } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ p: ["not-a-date", "1.00"] }], { columns: { p: t.Tuple(t.Date, t.Decimal(10, 2)) } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // 2. FixedString(N), UUID, IPv4, IPv6 validation & canonicalization
  const netTbl = fromRows(
    [
      {
        fs: "ab",
        nfs: "éé",
        u: "550E8400-E29B-41D4-A716-446655440000",
        v4: "192.0.2.1",
        v6: "2001:0db8:0000:0000:0000:0000:0000:0001",
      },
      {
        fs: "abcd",
        nfs: null,
        u: "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
        v4: "0.0.0.0",
        v6: "::ffff:192.0.2.1",
      },
    ],
    {
      columns: {
        fs: t.FixedString(4),
        nfs: t.Nullable(t.FixedString(4)),
        u: t.UUID,
        v4: t.IPv4,
        v6: t.IPv6,
      },
    },
  );
  assert.equal(netTbl.col("fs").get(0), "ab\0\0");
  assert.equal(netTbl.col("nfs").get(0), "éé");
  assert.equal(netTbl.col("nfs").get(1), null);
  assert.equal(netTbl.col("u").get(0), "550e8400-e29b-41d4-a716-446655440000");
  assert.equal(netTbl.col("v6").get(0), "2001:db8::1");
  assert.equal(netTbl.col("v6").get(1), "::ffff:192.0.2.1");
  const rtNet = fromArrow(netTbl.toArrow());
  assert.deepEqual(rtNet.col("fs").toArray(), ["ab\0\0", "abcd"]);
  assert.deepEqual(rtNet.col("nfs").toArray(), ["éé", null]);
  assert.deepEqual(rtNet.col("u").toArray(), ["550e8400-e29b-41d4-a716-446655440000", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"]);
  assert.deepEqual(rtNet.col("v4").toArray(), ["192.0.2.1", "0.0.0.0"]);
  assert.deepEqual(rtNet.col("v6").toArray(), ["2001:db8::1", "::ffff:192.0.2.1"]);

  assert.throws(() => fromRows([{ fs: "abcde" }], { columns: { fs: t.FixedString(4) } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ fs: "ééé" }], { columns: { fs: t.FixedString(4) } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ fs: 123 }], { columns: { fs: t.FixedString(4) } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ u: "not-a-uuid" }], { columns: { u: t.UUID } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ u: 42 }], { columns: { u: t.UUID } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ v4: "256.0.0.1" }], { columns: { v4: t.IPv4 } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ v4: "01.2.3.4" }], { columns: { v4: t.IPv4 } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ v4: "1.2.3" }], { columns: { v4: t.IPv4 } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ v6: "not-ipv6" }], { columns: { v6: t.IPv6 } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ v6: "2001:db8:::1" }], { columns: { v6: t.IPv6 } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => fromRows([{ v6: "192.0.2.1" }], { columns: { v6: t.IPv6 } }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // 3. Leading-dot, trailing-dot, and scientific decimal strings
  const decTbl = fromRows(
    [
      { d: ".5" },
      { d: "-.5" },
      { d: "+.25" },
      { d: ".5e2" },
      { d: "5." },
      { d: "-.0" },
    ],
    { columns: { d: t.Decimal(10, 2) } },
  );
  assert.deepEqual(decTbl.col("d").toArray().map(String), ["0.50", "-0.50", "0.25", "50.00", "5.00", "0.00"]);
  for (const bad of [".", "-.", "+.", ".125", "-.e2"]) {
    assert.throws(
      () => fromRows([{ d: bad }], { columns: { d: t.Decimal(10, 2) } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
      `Decimal(10, 2) must reject ${JSON.stringify(bad)}`,
    );
  }
});

test("L5, L10 [fixture]: (#654 M-07) fromCsv/toCsv fix trim around quoted fields, trailing blank lines, nullText quoting, and non-finite floats inside nested cells", () => {
  // 1. { trim: true } handles leading & trailing whitespace around quoted fields while preserving inner spaces
  const trimmed = fromCsv(
    '  "col a"  ,  col b  \n  "hello"  ,  "world, ""2"""  \n  "  keep  "  ,  ""  \n  unquoted  ,  NULL  ',
    { trim: true },
  );
  assert.deepEqual(trimmed.columns.map((c) => c.name), ["col a", "col b"]);
  assert.equal(trimmed.numRows, 3);
  assert.deepEqual(trimmed.col("col a").toArray(), ["hello", "  keep  ", "unquoted"]);
  assert.deepEqual(trimmed.col("col b").toArray(), ['world, "2"', "", null]);

  // TSV with { trim: true } trims spaces outside quotes without consuming tab delimiters
  const trimmedTsv = fromTsv('a\tb\n  "hi\tthere"  \t  42  ', { trim: true });
  assert.equal(trimmedTsv.col("a").get(0), "hi\tthere");
  assert.equal(trimmedTsv.col("b").get(0), 42);

  // Trailing non-whitespace junk after closing quote still rejects cleanly under { trim: true }
  assert.throws(
    () => fromCsv('a,b\n  "hello" junk , 1', { trim: true }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // 2. Trailing blank lines never emit phantom null rows on multi-column or all-blank CSVs
  for (const input of [
    "a,b\n1,2\n\n",
    "a,b\n1,2\r\n\r\n\r\n",
    "a,b\n1,2\n\n\n",
  ]) {
    const t2 = fromCsv(input);
    assert.equal(t2.numRows, 1, `trailing blank lines emitted phantom rows for ${JSON.stringify(input)}`);
    assert.deepEqual(t2.columns.map((c) => c.typeText), ["Int32", "Int32"]);
    assert.deepEqual(t2.toObjects(), [{ a: 1, b: 2 }]);
  }
  assert.equal(fromCsv("a,b\n1,2\n   \n", { trim: true }).numRows, 1);
  assert.equal(fromCsv("a,b\n\n").numRows, 0);
  assert.equal(fromCsv("1,2\n3,4\n\n", { header: false }).numRows, 2);
  assert.equal(fromCsv("\n\n").numRows, 0);

  // Explicit multi-column all-null row (with delimiter) is still preserved
  const explicitNullRow = fromCsv("a,b\n1,2\n,\n");
  assert.equal(explicitNullRow.numRows, 2);
  assert.deepEqual(explicitNullRow.toObjects(), [{ a: 1, b: 2 }, { a: null, b: null }]);

  // 3. nullText containing delimiter, quote, or newline is RFC-4180 quoted in toCsv()/toTsv()
  const nullTbl = fromRows(
    [{ a: 1, b: null, c: 2 }],
    { columns: { a: t.Int32, b: t.Nullable(t.String), c: t.Int32 } },
  );
  const commaNullCsv = toCsv(nullTbl, { nullText: "N,A" });
  assert.equal(commaNullCsv, 'a,b,c\n1,"N,A",2');
  const commaParsed = fromCsv(commaNullCsv);
  assert.equal(commaParsed.columns.length, 3);
  assert.equal(commaParsed.numRows, 1);
  assert.equal(commaParsed.col("b").get(0), "N,A");

  const quoteNullCsv = toCsv(nullTbl, { nullText: 'N"A' });
  assert.equal(quoteNullCsv, 'a,b,c\n1,"N""A",2');
  assert.equal(fromCsv(quoteNullCsv).col("b").get(0), 'N"A');

  const nlNullCsv = toCsv(nullTbl, { nullText: "N\nA" });
  assert.equal(nlNullCsv, 'a,b,c\n1,"N\nA",2');
  assert.equal(fromCsv(nlNullCsv).numRows, 1);
  assert.equal(fromCsv(nlNullCsv).col("b").get(0), "N\nA");

  const tabNullTsv = toTsv(nullTbl, { nullText: "N\tA" });
  assert.equal(tabNullTsv, 'a\tb\tc\n1\t"N\tA"\t2');
  assert.equal(fromTsv(tabNullTsv).col("b").get(0), "N\tA");

  // 4. toCsv() preserves NaN / Infinity / -Infinity inside Array(Float64), Array(Nullable(Float64)), Tuple, and Map
  const nfTbl = fromRows(
    [
      {
        arr: [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
        narr: [1.5, null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
        tup: [Number.NaN, Number.NEGATIVE_INFINITY],
        mp: new Map<string, number>([["a", Number.NaN], ["b", Number.POSITIVE_INFINITY]]),
      },
    ],
    {
      columns: {
        arr: t.Array(t.Float64),
        narr: t.Array(t.Nullable(t.Float64)),
        tup: t.Tuple(t.Float64, t.Float64),
        mp: t.Map(t.String, t.Float64),
      },
    },
  );
  const nfCsv = toCsv(nfTbl);
  assert.ok(nfCsv.includes('[1.5,""NaN"",""Infinity"",""-Infinity""]'), nfCsv);
  assert.ok(nfCsv.includes('[1.5,null,""NaN"",""Infinity"",""-Infinity""]'), nfCsv);
  const nfRt = fromCsv(nfCsv, {
    columns: {
      arr: t.Array(t.Float64),
      narr: t.Array(t.Nullable(t.Float64)),
      tup: t.Tuple(t.Float64, t.Float64),
      mp: t.Map(t.String, t.Float64),
    },
  });
  const rtArr = nfRt.col("arr").get(0) as readonly number[];
  assert.equal(rtArr[0], 1.5);
  assert.ok(Number.isNaN(rtArr[1]));
  assert.equal(rtArr[2], Number.POSITIVE_INFINITY);
  assert.equal(rtArr[3], Number.NEGATIVE_INFINITY);
  const rtNArr = nfRt.col("narr").get(0) as readonly (number | null)[];
  assert.equal(rtNArr[1], null);
  assert.ok(Number.isNaN(rtNArr[2]));
  const rtTup = nfRt.col("tup").get(0) as readonly number[];
  assert.ok(Number.isNaN(rtTup[0]));
  assert.equal(rtTup[1], Number.NEGATIVE_INFINITY);
  const rtMap = nfRt.col("mp").get(0) as Map<string, number>;
  assert.ok(Number.isNaN(rtMap.get("a")));
  assert.equal(rtMap.get("b"), Number.POSITIVE_INFINITY);
});

test("L5, L10, S15 [fixture]: (#654 L-02) inferColumnType preserves unzoned InstantValue, resolves mixed timezones deterministically, widens mixed-scale Decimals, and infers JS Maps", () => {
  // 1. Unzoned InstantValue does NOT invent 'UTC'; homogeneous timezone is preserved; mixed timezones resolve deterministically to unzoned
  const instTbl = fromRows([
    {
      unzoned: new InstantValueImpl(1_735_689_600_123n, 3),
      ny: new InstantValueImpl(1_735_689_600_123n, 3, "America/New_York"),
      mixedAB: new InstantValueImpl(1_735_689_600_123n, 3, "America/New_York"),
      mixedBA: new InstantValueImpl(1_735_689_600_123n, 3, "Europe/London"),
      mixedUnz: new InstantValueImpl(1_735_689_600_123n, 3, "America/New_York"),
      jsDate: new Date("2025-01-01T00:00:00.000Z"),
    },
    {
      unzoned: new InstantValueImpl(1_735_776_000_000_000n, 6),
      ny: new InstantValueImpl(1_735_776_000_000_000n, 6, "America/New_York"),
      mixedAB: new InstantValueImpl(1_735_776_000_000n, 3, "Europe/London"),
      mixedBA: new InstantValueImpl(1_735_776_000_000n, 3, "America/New_York"),
      mixedUnz: new InstantValueImpl(1_735_776_000_000n, 3),
      jsDate: new Date("2025-01-02T00:00:00.000Z"),
    },
  ]);
  const typesByCol = Object.fromEntries(instTbl.columns.map((c) => [c.name, c.typeText]));
  assert.equal(typesByCol["unzoned"], "DateTime64(6)");
  assert.equal((instTbl.col("unzoned").get(0) as { readonly tz?: string }).tz, undefined);
  assert.equal(typesByCol["ny"], "DateTime64(6, 'America/New_York')");
  assert.equal(typesByCol["mixedAB"], "DateTime64(3)");
  assert.equal(typesByCol["mixedBA"], "DateTime64(3)");
  assert.equal(typesByCol["mixedUnz"], "DateTime64(3)");
  assert.equal(typesByCol["jsDate"], "DateTime64(3, 'UTC')");

  // Unzoned vs zoned CSV timestamps
  const csvTs = fromCsv("zoned,naive\n2026-01-15T10:30:00.125Z,2026-01-15 10:30:00");
  assert.deepEqual(csvTs.columns.map((c) => [c.name, c.typeText]), [
    ["zoned", "DateTime64(3, 'UTC')"],
    ["naive", "DateTime64(0)"],
  ]);

  // 2. Mixed-scale DecimalValues widen cleanly to Decimal(38, S) / Decimal(76, S), falling back to String only if > 76 digits
  const decInf = fromRows([
    {
      d38: new DecimalValueImpl(125n, 2),
      d76: new DecimalValueImpl(10n ** 37n, 0),
      tooWide: new DecimalValueImpl(10n ** 60n, 0),
    },
    {
      d38: new DecimalValueImpl(12345n, 4),
      d76: new DecimalValueImpl(5n, 2),
      tooWide: new DecimalValueImpl(1n, 20),
    },
  ]);
  assert.deepEqual(decInf.columns.map((c) => [c.name, c.typeText]), [
    ["d38", "Decimal(38, 4)"],
    ["d76", "Decimal(76, 2)"],
    ["tooWide", "String"],
  ]);
  assert.deepEqual(decInf.col("d38").toArray().map(String), ["1.2500", "1.2345"]);
  assert.equal(String(decInf.col("d76").get(1)), "0.05");

  // 3. JS Maps infer Map(K, V), round-trip through Arrow & toLocal, and degrade gracefully for invalid keys / nullable Maps
  const mapInf = fromRows([
    {
      strInt: new Map<string, number>([["a", 1], ["b", 2]]),
      bigDec: new Map<bigint, DecimalValueImpl | null>([[1n, new DecimalValueImpl(125n, 2)], [2n, null]]),
      empty: new Map<string, string>(),
      nestedArr: new Map<string, number[]>([["x", [1, 2]]]),
      badKey: new Map<number, string>([[1.5, "x"]]),
      nullableMap: new Map<string, number>([["a", 1]]),
    },
    {
      strInt: new Map<string, number>([["c", 3]]),
      bigDec: new Map<bigint, DecimalValueImpl | null>([[3n, new DecimalValueImpl(50n, 4)]]),
      empty: new Map<string, string>(),
      nestedArr: new Map<string, number[]>([["y", [3]]]),
      badKey: new Map<number, string>([[2.5, "y"]]),
      nullableMap: null,
    },
  ]);
  assert.deepEqual(mapInf.columns.map((c) => [c.name, c.typeText]), [
    ["strInt", "Map(String, Int32)"],
    ["bigDec", "Map(Int64, Nullable(Decimal(38, 4)))"],
    ["empty", "Map(String, String)"],
    ["nestedArr", "Map(String, Array(Int32))"],
    ["badKey", "String"],
    ["nullableMap", "Nullable(String)"],
  ]);
  const m0 = mapInf.col("strInt").get(0) as Map<string, number>;
  assert.ok(m0 instanceof Map);
  assert.equal(m0.get("a"), 1);
  assert.equal(m0.get("b"), 2);
  const rtMapArrow = fromArrow(mapInf.toArrow());
  assert.equal((rtMapArrow.col("strInt").get(0) as Map<string, number>).get("b"), 2);
  assert.equal(String((rtMapArrow.col("bigDec").get(0) as Map<bigint, DecimalValueImpl | null>).get(1n)), "1.2500");
  assert.equal(toLocal(mapInf).select((r) => ({ v: r.strInt.map.at("a") })).collect().col("v").get(0), 1);
});

test("L2, L5, L10, L11 [fixture]: (#664 H-27) SemanticModel.toJsonSchema() fixes empty allow-lists, custom compare.suffix, eventTime exclusion, rel.col rows, exact Array/Bool/Date measure dtypes, totals nullability, cross-field constraints, and negative policy caps", () => {
  const orgs = tableRef("w3d", "orgs", {
    org_id: t.UInt32,
    tier: t.String,
    active: t.Bool,
  });
  const reps = tableRef("w3d", "reps", {
    rep_id: t.UInt32,
    name: t.String,
    org_id: t.UInt32,
  });
  const sales = tableRef("w3d", "sales", {
    sale_id: t.UInt32,
    day: t.Date,
    updated_at: t.DateTime64(3, "UTC"),
    rep_id: t.UInt32,
    region: t.String,
    tag: t.String,
    tags: t.Array(t.String),
    is_vip: t.Bool,
    amount: t.Float64,
    qty: t.UInt32,
    unit_price: t.Float64,
  }).withRoles({
    eventTime: "day",
    measures: [
      ["amount", { kind: "additive" }],
      ["qty", { kind: "additive" }],
      ["unit_price", { kind: "nonAdditive", reason: "price" }],
    ],
  });

  const model = createModel(
    { w3d: { orgs, reps, sales } },
    {
      w3d: {
        orgs: {
          unique: ["org_id"],
          dimensions: { tier_up: (r) => r.tier.str.upper() },
        },
        reps: {
          unique: ["rep_id"],
          relations: {
            org: { to: "orgs", on: "org_id", expect: "m:1" },
          },
        },
        sales: {
          relations: {
            rep: { to: "reps", on: "rep_id", expect: "m:1" },
          },
          measures: {
            revenue: (r) => r.amount.sum(),
            order_count: () => count(),
            tags_agg: (r) => r.tag.groupArray(),
            has_vip: (r) => r.is_vip.any(),
            latest_day: (r) => r.day.max(),
            is_big: { kind: "derived", expr: (m: any) => m.revenue.gt(100) },
          },
        },
      },
    },
  );

  for (const draft of ["2020-12", "draft-07"] as const) {
    // 1. Empty allowTables: [] and empty allowedTimeCols: [] NEVER drop `enum` into unconstrained string.
    const emptyTables = model.toJsonSchema({ draft, policy: { allowTables: [] } });
    assertDeepFrozen(emptyTables);
    assert.deepEqual(emptyTables, toJsonSchema(model, { draft, policy: { allowTables: [] } }));
    const fromSchema = (emptyTables.parameters.properties as Record<string, JsonSchema>)["from"]!;
    assert.equal(fromSchema.enum, undefined, "never emit invalid empty enum: []");
    assert.equal(fromSchema.minLength, 1);
    assert.equal(fromSchema.maxLength, 0);
    assert.ok(
      validateSchemaValue(emptyTables.parameters, { from: "w3d.sales", measures: ["revenue"] }, draft) !== undefined,
      "empty allowTables must reject every from table",
    );

    const noTimeAllowed = model.toJsonSchema({
      draft,
      table: "w3d.sales",
      policy: { allowDimensions: ["region"], allowMeasures: ["revenue"] },
    });
    const onSchema = (noTimeAllowed.parameters.properties as Record<string, JsonSchema>)["on"]!;
    assert.equal(onSchema.enum, undefined, "never emit invalid empty enum: []");
    assert.equal(onSchema.minLength, 1);
    assert.equal(onSchema.maxLength, 0);
    assert.ok(
      validateSchemaValue(
        noTimeAllowed.parameters,
        { from: "w3d.sales", on: "day", every: "1d", measures: ["revenue"] },
        draft,
      ) !== undefined,
      "excluded time column in `on` must be rejected",
    );
    assert.ok(
      validateSchemaValue(
        noTimeAllowed.parameters,
        { from: "w3d.sales", on: "anything_random", every: "1d", measures: ["revenue"] },
        draft,
      ) !== undefined,
      "empty allowedTimeCols must not accept arbitrary strings in `on`",
    );

    // 3. eventTime excluded from allowDimensions is STILL allowed in orderBy and row.properties when bucketing via every!
    assert.equal(
      validateSchemaValue(
        noTimeAllowed.parameters,
        { from: "w3d.sales", every: "1d", by: ["region"], measures: ["revenue"], orderBy: ["day"] },
        draft,
      ),
      undefined,
    );
    assert.equal(
      validateSchemaValue(noTimeAllowed.row, { day: "2026-01-15T00:00:00Z", region: "US", revenue: 150 }, draft),
      undefined,
    );

    // 2. Custom compare.suffix accepted in parameters (having & orderBy) and output row, rejected without compare.suffix!
    const full = model.toJsonSchema({ draft });
    assert.deepEqual(full, toJsonSchema(model, { draft }));
    assert.equal(
      validateSchemaValue(
        full.parameters,
        {
          from: "w3d.sales",
          every: "1d",
          measures: ["revenue"],
          compare: { shift: "7d", suffix: "_ly" },
          having: [{ col: "revenue_ly", op: "gt", value: 10 }],
          orderBy: [{ by: "revenue_ly", dir: "desc" }, "revenue_delta", "revenue_pct"],
        },
        draft,
      ),
      undefined,
    );
    assert.ok(
      validateSchemaValue(
        full.parameters,
        { from: "w3d.sales", every: "1d", measures: ["revenue"], orderBy: ["revenue_ly"] },
        draft,
      ) !== undefined,
      "custom suffix column must be rejected when compare.suffix is not passed",
    );
    assert.ok(
      validateSchemaValue(
        full.parameters,
        {
          from: "w3d.sales",
          every: "1d",
          measures: ["revenue"],
          compare: { shift: "7d", suffix: "_ly" },
          orderBy: ["bogus_ly"],
        },
        draft,
      ) !== undefined,
      "custom suffix pattern must reject unknown measure prefixes",
    );
    assert.equal(
      validateSchemaValue(
        full.row,
        { day: "2026-01-15T00:00:00Z", revenue: 150, revenue_ly: 100, revenue_delta: 50, revenue_pct: 0.5 },
        draft,
      ),
      undefined,
    );

    // 4. Cross-relation `rel.col` and `rel.dim` present in row.properties (respecting maxHops & allowRelations).
    const salesSchema = model.toJsonSchema({ draft, table: "w3d.sales" });
    const sRowProps = salesSchema.row.properties as Record<string, JsonSchema>;
    assert.ok(sRowProps["rep.name"], "1-hop rel.col must appear in row.properties");
    assert.ok(sRowProps["rep.org.tier"], "2-hop rel.col must appear in row.properties");
    assert.ok(sRowProps["rep.org.tier_up"], "2-hop related derived dim must appear in row.properties");
    assert.equal(
      validateSchemaValue(
        salesSchema.row,
        { region: "US", "rep.name": "Alice", "rep.org.tier": "Enterprise", "rep.org.tier_up": "ENTERPRISE", revenue: 250 },
        draft,
      ),
      undefined,
    );
    assert.equal(
      validateSchemaValue(salesSchema.row, { region: "US", "rep.name": null, "rep.org.tier": null, revenue: 50 }, draft),
      undefined,
    );
    // Detail-only policy with maxHops=1 has strict additionalProperties: false and includes rep.name while excluding rep.org.tier!
    const detailHops1 = model.toJsonSchema({
      draft,
      table: "w3d.sales",
      policy: { allowMeasures: [], maxHops: 1 },
    });
    assert.equal(detailHops1.row.additionalProperties, false);
    assert.equal(validateSchemaValue(detailHops1.row, { region: "US", "rep.name": "Alice" }, draft), undefined);
    assert.ok(validateSchemaValue(detailHops1.row, { region: "US", "rep.org.tier": "Enterprise" }, draft) !== undefined);

    // 5. Exact Array, Bool, Date, and UInt64 measure dtypes (not generic number | string | null).
    assert.deepEqual(sRowProps["tags_agg"], { type: "array", items: { type: "string" } });
    assert.deepEqual(sRowProps["tags_agg_prev"], { type: "array", items: { type: "string" } });
    assert.equal(sRowProps["tags_agg_delta"], undefined, "Array measure must not emit _delta");
    assert.equal(sRowProps["tags_agg_pct"], undefined, "Array measure must not emit _pct");
    assert.deepEqual(sRowProps["is_big"], { type: "boolean" });
    assert.deepEqual(sRowProps["is_big_prev"], { anyOf: [{ type: "boolean" }, { type: "null" }] });
    assert.equal(sRowProps["is_big_delta"], undefined, "Bool measure must not emit _delta");
    assert.deepEqual(sRowProps["has_vip"], { anyOf: [{ type: "boolean" }, { type: "null" }] });
    assert.equal(
      validateSchemaValue(
        salesSchema.row,
        {
          region: "US",
          tags_agg: ["vip", "rush"],
          is_big: true,
          has_vip: true,
          latest_day: "2026-01-15",
          order_count: 3,
          order_count_delta: -2,
        },
        draft,
      ),
      undefined,
    );
    assert.ok(validateSchemaValue(salesSchema.row, { tags_agg: 123 }, draft) !== undefined, "Array measure must reject number");
    assert.ok(validateSchemaValue(salesSchema.row, { is_big: "yes" }, draft) !== undefined, "Bool measure must reject string");
    // nonAdditive unit_price excluded from rollup column enum!
    const rollupAnyOf = (salesSchema.parameters.properties as Record<string, JsonSchema>)["rollup"]!.anyOf!;
    const rollupItemsEnum = (rollupAnyOf[1]!.items as JsonSchema).enum as readonly string[];
    assert.ok(rollupItemsEnum.includes("amount") && rollupItemsEnum.includes("qty") && !rollupItemsEnum.includes("unit_price"));

    // 6. totals: true makes scalar group keys nullable in row.properties while keeping non-scalar Array non-nullable.
    assert.equal(validateSchemaValue(salesSchema.row, { day: null, region: null, revenue: 300 }, draft), undefined);
    assert.ok(validateSchemaValue(salesSchema.row, { tags: null }, draft) !== undefined, "non-scalar Array key stays non-nullable");
    // Detail-only schema (totals impossible) keeps non-nullable region strictly non-nullable.
    assert.ok(validateSchemaValue(detailHops1.row, { region: null }, draft) !== undefined);

    // 7. Cross-field constraints (mode exclusivity, compare->every, cursor->orderBy & !offset, offset->limit, maxGroupBy+every, split on).
    assert.ok(validateSchemaValue(salesSchema.parameters, { from: "w3d.sales" }, draft) !== undefined, "missing mode rejected");
    assert.ok(
      validateSchemaValue(salesSchema.parameters, { from: "w3d.sales", measures: ["revenue"], select: ["region"] }, draft) !== undefined,
      "measures + select rejected",
    );
    assert.ok(
      validateSchemaValue(salesSchema.parameters, { from: "w3d.sales", measures: ["revenue"], rollup: true }, draft) !== undefined,
      "measures + rollup:true rejected",
    );
    assert.equal(
      validateSchemaValue(salesSchema.parameters, { from: "w3d.sales", measures: ["revenue"], rollup: false }, draft),
      undefined,
    );
    assert.ok(
      validateSchemaValue(salesSchema.parameters, { from: "w3d.sales", select: ["region"], by: ["region"] }, draft) !== undefined,
      "select + by rejected",
    );
    assert.ok(
      validateSchemaValue(salesSchema.parameters, { from: "w3d.sales", select: ["region"], totals: true }, draft) !== undefined,
      "select + totals rejected",
    );
    assert.ok(
      validateSchemaValue(salesSchema.parameters, { from: "w3d.sales", measures: ["revenue"], compare: { shift: "7d" } }, draft) !== undefined,
      "compare without every rejected",
    );
    assert.ok(
      validateSchemaValue(salesSchema.parameters, { from: "w3d.sales", measures: ["revenue"], cursor: { revenue: 10 } }, draft) !== undefined,
      "cursor without orderBy rejected",
    );
    assert.ok(
      validateSchemaValue(
        salesSchema.parameters,
        { from: "w3d.sales", measures: ["revenue"], orderBy: [], cursor: {} },
        draft,
      ) !== undefined,
      "cursor with empty orderBy rejected",
    );
    assert.ok(
      validateSchemaValue(
        salesSchema.parameters,
        { from: "w3d.sales", measures: ["revenue"], orderBy: ["revenue"], cursor: { revenue: 10 }, offset: 5, limit: 10 },
        draft,
      ) !== undefined,
      "cursor + offset rejected",
    );
    assert.ok(
      validateSchemaValue(salesSchema.parameters, { from: "w3d.sales", measures: ["revenue"], offset: 5 }, draft) !== undefined,
      "offset without limit rejected when policy.maxLimit is unset",
    );
    assert.equal(
      validateSchemaValue(salesSchema.parameters, { from: "w3d.sales", measures: ["revenue"], offset: 5, limit: 10 }, draft),
      undefined,
    );

    // offset without limit IS allowed when policy.maxLimit is configured; maxGroupBy accounts for every (+1).
    const cappedSchema = model.toJsonSchema({
      draft,
      table: "w3d.sales",
      policy: {
        maxLimit: 50,
        maxGroupBy: 2,
        allowGroupDimensions: ["day", "region"],
        allowFilterDimensions: ["updated_at", "region"],
      },
    });
    assert.equal(
      validateSchemaValue(cappedSchema.parameters, { from: "w3d.sales", measures: ["revenue"], offset: 5 }, draft),
      undefined,
    );
    assert.ok(
      validateSchemaValue(
        cappedSchema.parameters,
        { from: "w3d.sales", by: ["region", "day"], every: "1d", measures: ["revenue"] },
        draft,
      ) !== undefined,
      "by(2) + every(1) exceeds maxGroupBy=2",
    );
    assert.equal(
      validateSchemaValue(
        cappedSchema.parameters,
        { from: "w3d.sales", by: ["region"], every: "1d", on: "day", measures: ["revenue"] },
        draft,
      ),
      undefined,
    );
    assert.ok(
      validateSchemaValue(
        cappedSchema.parameters,
        { from: "w3d.sales", every: "1d", on: "updated_at", measures: ["revenue"] },
        draft,
      ) !== undefined,
      "split allowGroupDimensions rejects filter-only updated_at on every",
    );
    assert.ok(
      validateSchemaValue(
        cappedSchema.parameters,
        { from: "w3d.sales", last: "7d", on: "day", measures: ["revenue"] },
        draft,
      ) !== undefined,
      "split allowFilterDimensions rejects group-only day on last",
    );
    assert.equal(
      validateSchemaValue(
        cappedSchema.parameters,
        { from: "w3d.sales", last: "7d", on: "updated_at", measures: ["revenue"] },
        draft,
      ),
      undefined,
    );
  }

  // Negative or non-integer policy caps throw E-IR instead of emitting invalid maxItems: -1 / maximum: -1.
  for (const badPolicy of [
    { maxHops: -1 },
    { maxGroupBy: -1 },
    { maxWhereClauses: -1 },
    { maxLimit: -1 },
    { maxGroupBy: 1.5 },
    { maxLimit: Number.NaN },
  ] as const) {
    assert.throws(
      () => model.toJsonSchema({ policy: badPolicy }),
      (e) => e instanceof ChdfError && e.code === "E-IR",
      `expected E-IR for ${JSON.stringify(badPolicy)}`,
    );
  }
});

test("L10 [fixture]: (decision 0225, #673) fromRows(), fromJson(), and fromNdjson() validate options and reject misplaced bare schemas, unknown keys, and excess arguments with E-TYPE", () => {
  const sample = [{ id: 1, name: "a" }];
  const sampleJson = JSON.stringify(sample);
  const sampleNdjson = JSON.stringify(sample[0]);

  // 1. Misplaced bare schema object `{ id: t.Int64 }` fails eagerly with E-TYPE suggesting `{ columns: ... }`.
  for (const [label, run] of [
    ["fromRows", () => fromRows(sample, { id: t.Int64, name: t.String } as never)],
    ["fromJson", () => fromJson(sampleJson, { id: t.Int64, name: t.String } as never)],
    ["fromNdjson", () => fromNdjson(sampleNdjson, { id: t.Int64, name: t.String } as never)],
  ] as const) {
    assert.throws(
      run,
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /\{ columns:/.test(e.suggestion),
      `${label} bare schema`,
    );
  }

  // 2. Misplaced TypeSpec under `{ columns: t.Int64 }` fails cleanly with E-TYPE.
  assert.throws(
    () => fromRows(sample, { columns: t.Int64 } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /columns/.test(e.message),
  );

  // 3. Unknown option keys / typos fail via given() naming "columns".
  for (const badOpts of [
    { column: { id: t.Int64 } },
    { schema: { id: t.Int64 } },
    { columns: { id: t.Int64 }, extra: true },
  ]) {
    assert.throws(
      () => fromRows(sample, badOpts as never),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /columns/.test(e.message),
      `fromRows(${JSON.stringify(badOpts)})`,
    );
    assert.throws(
      () => fromJson(sampleJson, badOpts as never),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    assert.throws(
      () => fromNdjson(sampleNdjson, badOpts as never),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
  }

  // 4. Non-plain-object options and non-plain-object `{ columns }` fail with E-TYPE.
  for (const bad of [null, [], "bad", 123, new Date()]) {
    assert.throws(() => fromRows(sample, bad as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => fromRows(sample, { columns: bad } as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  }

  // 5. Excess arguments rejected with E-TYPE.
  assert.throws(() => (fromRows as any)(sample, { columns: { id: t.Int32, name: t.String } }, "extra"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (fromJson as any)(sampleJson, {}, "extra"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (fromNdjson as any)(sampleNdjson, {}, "extra"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // 6. Valid invocations remain intact (including empty rows without options, `{}` options, and explicit `{ columns }`).
  assert.equal(fromRows([]).numRows, 0);
  assert.equal(fromRows(sample, {}).numRows, 1);
  assert.equal(fromRows(sample, { columns: { id: t.Int64, name: t.String } }).col("id").get(0), 1n);
  assert.equal(fromJson(sampleJson, { columns: { id: t.Int64, name: t.String } }).col("id").get(0), 1n);
  assert.equal(fromNdjson(sampleNdjson, { columns: { id: t.Int64, name: t.String } }).col("id").get(0), 1n);
});

test("L4, L5, L6, L10 [fixture]: (decision 0225, #673) Table.slice() and Table.head() are zero-copy across typed/utf8/dict/aligned-bitpacked columns, handle unaligned bitpacks, maintain L6 meta & independent detach(), and round-trip through Arrow/Local/IO", () => {
  const schema = {
    id: t.Int32,
    big: t.Int64,
    px: t.Float64,
    w128: t.Int128,
    dec: t.Decimal(18, 2),
    flag: t.Bool,
    opt_i: t.Nullable(t.Int32),
    opt_f: t.Nullable(t.Float64),
    txt: t.String,
    lc: t.LowCardinality(t.String),
    fs: t.FixedString(4),
    uid: t.UUID,
    ip6: t.IPv6,
    arr: t.Array(t.Int32),
    mp: t.Map(t.String, t.Int32),
    tup: t.Tuple(t.Int32, t.String),
  } as const;

  const rawRows = Array.from({ length: 16 }, (_, i) => ({
    id: i,
    big: BigInt(i) * 1_000_000_000_000n,
    px: i * 1.5,
    w128: BigInt(i) * (1n << 70n),
    dec: `${i}.25`,
    flag: i % 3 === 0,
    opt_i: i % 4 === 1 ? null : i * 10,
    opt_f: i % 5 === 2 ? null : i + 0.5,
    txt: `row_${i}`,
    lc: i % 2 === 0 ? "even" : "odd",
    fs: `f${String(i).padStart(2, "0")}`,
    uid: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
    ip6: `2001:db8::${(i + 1).toString(16)}`,
    arr: [i, i + 1],
    mp: new Map([["k", i]]),
    tup: [i, `t${i}`] as const,
  }));

  const tbl = fromRows(rawRows, { columns: schema });
  assert.equal(tbl.numRows, 16);
  assert.equal(tbl.meta.complete, true);

  // 1. Byte-aligned slice(8, 16) shares exact ArrayBuffer across every buffer-backed storage kind (including bool & validity!).
  const aligned = tbl.slice(8, 16);
  assert.equal(aligned.numRows, 8);
  assert.equal(aligned.meta.complete, false);
  assert.deepEqual(aligned.meta.incomplete, { reason: "limit" });
  assert.equal((aligned.col("id").storage as { values: Int32Array }).values.buffer, (tbl.col("id").storage as { values: Int32Array }).values.buffer);
  assert.equal((aligned.col("big").storage as { values: BigInt64Array }).values.buffer, (tbl.col("big").storage as { values: BigInt64Array }).values.buffer);
  assert.equal((aligned.col("px").storage as { values: Float64Array }).values.buffer, (tbl.col("px").storage as { values: Float64Array }).values.buffer);
  assert.equal((aligned.col("w128").storage as { limbs: BigUint64Array }).limbs.buffer, (tbl.col("w128").storage as { limbs: BigUint64Array }).limbs.buffer);
  assert.equal((aligned.col("txt").storage as { offsets: Int32Array; bytes: Uint8Array }).offsets.buffer, (tbl.col("txt").storage as { offsets: Int32Array; bytes: Uint8Array }).offsets.buffer);
  assert.equal((aligned.col("txt").storage as { offsets: Int32Array; bytes: Uint8Array }).bytes.buffer, (tbl.col("txt").storage as { offsets: Int32Array; bytes: Uint8Array }).bytes.buffer);
  assert.equal((aligned.col("flag").storage as { bits: Uint8Array }).bits.buffer, (tbl.col("flag").storage as { bits: Uint8Array }).bits.buffer);
  assert.equal(aligned.col("opt_i").validity?.buffer, tbl.col("opt_i").validity?.buffer);
  assert.deepEqual(aligned.toObjects(), tbl.toObjects().slice(8, 16));

  // Dictionary-encoded column storage slices `codes` zero-copy and round-trips through ArrowStream.
  const dictOffsets = new Int32Array([0, 4, 7]);
  const dictBytes = new TextEncoder().encode("evenodd");
  const dictCodes = new Int32Array([0, 1, 0, 1, 0, 1]);
  const dictTbl = new TableImpl(
    6,
    [{
      info: { name: "lc", typeText: "LowCardinality(String)", dtype: { kind: "lowCardinality", inner: { kind: "string" } } },
      length: 6,
      nullCount: 0,
      storage: { kind: "dictionary", codes: dictCodes, dictionary: { kind: "utf8", offsets: dictOffsets, bytes: dictBytes } },
      readValue: (r: number) => (dictCodes[r] === 0 ? "even" : "odd"),
    }],
    tbl.meta,
  );
  const dictSlice = dictTbl.slice(2, 5);
  assert.equal(dictSlice.col("lc").storage.kind, "dictionary");
  assert.equal((dictSlice.col("lc").storage as { codes: Int32Array }).codes.buffer, dictCodes.buffer);
  assert.deepEqual(dictSlice.col("lc").toArray(), ["even", "odd", "even"]);
  assert.deepEqual(fromArrow(dictSlice.toArrow()).col("lc").toArray(), ["even", "odd", "even"]);

  // 2. Non-byte-aligned bitpacked slice(3, 12): typed arrays remain zero-copy while bitpacked bool & validity match exact bit positions & toFloat64Array().
  const unaligned = tbl.slice(3, 12);
  assert.equal(unaligned.numRows, 9);
  assert.equal((unaligned.col("id").storage as { values: Int32Array }).values.buffer, (tbl.col("id").storage as { values: Int32Array }).values.buffer);
  assert.equal((unaligned.col("txt").storage as { bytes: Uint8Array }).bytes.buffer, (tbl.col("txt").storage as { bytes: Uint8Array }).bytes.buffer);
  assert.deepEqual(unaligned.col("flag").toArray(), tbl.col("flag").toArray().slice(3, 12));
  assert.deepEqual(unaligned.col("opt_i").toArray(), tbl.col("opt_i").toArray().slice(3, 12));
  assert.deepEqual(unaligned.col("opt_f").toArray(), tbl.col("opt_f").toArray().slice(3, 12));
  assert.equal(unaligned.col("opt_i").nullCount, tbl.col("opt_i").toArray().slice(3, 12).filter((v) => v === null).length);
  assert.deepEqual([...unaligned.col("opt_f").toFloat64Array()], [...tbl.col("opt_f").toFloat64Array().subarray(3, 12)]);
  assert.deepEqual(unaligned.toObjects(), tbl.toObjects().slice(3, 12));

  // 3. ArrowStream round-trip on non-zero-start slice preserves all 16 column types (utf8 offset rebase, FixedString, UUID, IPv6, LowCardinality, Bool, Nullable, Array, Map, Tuple).
  const rt = fromArrow(unaligned.toArrow());
  assert.equal(rt.numRows, 9);
  assert.deepEqual(rt.toSerializableRows(), unaligned.toSerializableRows());

  // 4. LocalFrame, CSV, JSON, NDJSON, toArrays, and chained slices match identically.
  assert.deepEqual(
    unaligned.toLocal().select("id", "txt", "flag", "opt_i").collect().toObjects(),
    tbl.toLocal().select("id", "txt", "flag", "opt_i").collect().toObjects().slice(3, 12),
  );
  assert.equal(unaligned.toLocal().filter((r) => r.id.ge(10)).collect().numRows, 2);
  assert.equal(JSON.parse(unaligned.toJson()).length, 9);
  assert.equal(unaligned.toNdjson().split("\n").length, 9);
  assert.equal(unaligned.toCsv().split("\n").length, 10);
  assert.equal(unaligned.toArrays().length, 9);

  // Chained slice().slice().head()
  const chained = tbl.slice(2, 14).slice(3, -2).head(3);
  assert.deepEqual(chained.col("id").toArray(), [5, 6, 7]);
  assert.deepEqual(chained.col("txt").toArray(), ["row_5", "row_6", "row_7"]);
  assert.deepEqual(chained.col("flag").toArray(), tbl.col("flag").toArray().slice(5, 8));
  assert.deepEqual(chained.col("opt_i").toArray(), tbl.col("opt_i").toArray().slice(5, 8));

  // 5. Negative indices, clamping, empty slices, head() defaults & L6 metadata.
  assert.deepEqual(tbl.slice(-3).col("id").toArray(), [13, 14, 15]);
  assert.deepEqual(tbl.slice(-5, -2).col("id").toArray(), [11, 12, 13]);
  assert.deepEqual(tbl.slice(5, 2).col("id").toArray(), []);
  assert.equal(tbl.slice(5, 2).isEmpty, true);
  assert.equal(tbl.slice(5, 2).meta.complete, false);
  assert.deepEqual(tbl.slice(100, 200).col("id").toArray(), []);
  assert.deepEqual(tbl.head().col("id").toArray(), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(tbl.head(0).numRows, 0);
  assert.equal(tbl.head(0).meta.complete, false);

  // Full-span slice & oversized head() preserve meta.complete === true.
  assert.equal(tbl.slice().meta.complete, true);
  assert.equal(tbl.slice(0, 16).meta.complete, true);
  assert.equal(tbl.slice(-99, 99).meta.complete, true);
  assert.equal(tbl.head(99).meta.complete, true);

  // Slicing an already-incomplete table preserves its original incomplete reason.
  const preIncomplete = new TableImpl(
    tbl.numRows,
    tbl.columns.map((c) => ({
      info: c,
      length: tbl.numRows,
      nullCount: tbl.col(c.name as never).nullCount,
      storage: tbl.col(c.name as never).storage,
      ...(tbl.col(c.name as never).validity ? { validity: tbl.col(c.name as never).validity } : {}),
      readValue: (r: number) => tbl.col(c.name as never).get(r),
    })),
    { ...tbl.meta, complete: false, incomplete: { reason: "unverified" } },
  );
  assert.deepEqual(preIncomplete.head(2).meta.incomplete, { reason: "unverified" });

  // 6. Independent detach() lifecycle: detaching parent keeps child readable (and clones detached buffers when shared); detaching child keeps parent readable.
  const srcA = fromRows([{ id: 1 }, { id: 2 }, { id: 3 }], { columns: { id: t.Int32 } });
  const viewA = srcA.slice(1, 3);
  const viewB = srcA.head(2);
  const parentBuf = (srcA.col("id").storage as { values: Int32Array }).values.buffer as ArrayBuffer;
  const detachedFromParent = srcA.detach();
  assert.equal(detachedFromParent.includes(parentBuf), false, "detaching shared parent must return cloned buffers so sibling views stay intact");
  assert.throws(() => srcA.numRows, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.deepEqual(viewA.col("id").toArray(), [2, 3]);
  assert.deepEqual(viewB.col("id").toArray(), [1, 2]);
  viewA.detach();
  assert.throws(() => viewA.col("id"), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.deepEqual(viewB.col("id").toArray(), [1, 2]);
  const lastDetached = viewB.detach();
  assert.equal(lastDetached.includes(parentBuf), true, "detaching final live view transfers original underlying buffer");
  assert.throws(() => viewB.slice(0, 1), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");

  // 7. Validation errors (E-TYPE) on bad bounds, negative head(), and excess arguments.
  for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY, "1", null, {}]) {
    assert.throws(() => tbl.slice(bad as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => tbl.slice(0, bad as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => tbl.head(bad as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  }
  assert.throws(() => tbl.head(-1), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (tbl.slice as any)(0, 1, 2), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (tbl.head as any)(1, 2), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("L4, L5, L10 [fixture]: (decision 0231, #706) fromRows, fromJson object arrays, literal fromCsv/fromTsv headers, and fromArrow({ columns }) preserve static types and validate runtime schemas", async () => {
  type Eq<A, B> = (<X>() => X extends A ? 1 : 2) extends (<X>() => X extends B ? 1 : 2) ? true : false;
  const assertType = <T extends true>(): void => { void (0 as unknown as T); };

  // 1. fromRows() static auto-hydration: number -> TFloat, 1-level Array/Map, plain object -> TJson, union/optional keys -> nullable
  const inferredRows = fromRows([
    {
      sym: "AAPL",
      price: 185.5,
      qty: 10,
      ok: true,
      big: 9_007_199_254_740_993n,
      tags: ["tech", "mega"],
      scores: new Map<string, number>([["q1", 1.5]]),
      meta: { exchange: "NASDAQ" },
      at: new Date("2026-01-15T10:00:00Z"),
      note: "open",
    },
    {
      sym: "MSFT",
      price: 420.25,
      qty: 5,
      ok: false,
      big: 42n,
      tags: ["cloud"],
      scores: new Map<string, number>([["q1", 2.5]]),
      meta: { exchange: "NASDAQ" },
      at: new Date("2026-01-16T10:00:00Z"),
      extra: true,
    },
  ]);
  assertType<Eq<ReturnType<ReturnType<typeof inferredRows.col<"price">>["get"]>, number>>();
  assertType<Eq<ReturnType<ReturnType<typeof inferredRows.col<"qty">>["get"]>, number>>();
  assertType<Eq<ReturnType<ReturnType<typeof inferredRows.col<"tags">>["get"]>, readonly string[]>>();
  assertType<Eq<ReturnType<ReturnType<typeof inferredRows.col<"scores">>["get"]>, ReadonlyMap<string, number>>>();
  assertType<Eq<ReturnType<ReturnType<typeof inferredRows.col<"meta">>["get"]>, string>>();
  assertType<Eq<ReturnType<ReturnType<typeof inferredRows.col<"note">>["get"]>, string | null>>();
  assertType<Eq<ReturnType<ReturnType<typeof inferredRows.col<"extra">>["get"]>, boolean | null>>();
  assert.equal(inferredRows.numRows, 2);
  assert.equal(inferredRows.col("price").get(0), 185.5);
  assert.deepEqual(inferredRows.col("tags").get(0), ["tech", "mega"]);
  assert.equal(inferredRows.col("scores").get(0).get("q1"), 1.5);
  assert.equal(inferredRows.col("meta").get(0), '{"exchange":"NASDAQ"}');
  assert.equal(inferredRows.col("note").get(1), null);
  assert.equal(inferredRows.col("extra").get(0), null);
  assert.equal(inferredRows.col("extra").get(1), true);
  // Typed arithmetic & array ops flow directly into toLocal()
  const notionals = toLocal(inferredRows)
    .assign((r) => ({ notional: r.price.mul(r.qty), tagCount: r.tags.arr.len() }))
    .collect();
  assert.deepEqual(notionals.col("notional").toArray(), [1855, 2101.25]);
  assert.deepEqual(notionals.col("tagCount").toArray(), [2n, 1n]);

  assert.throws(() => {
    // @ts-expect-error unknown column rejected on fromRows inferred schema
    inferredRows.col("does_not_exist");
  }, (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");

  // 2. fromJson(rows) shares InferredInlineSchema and bypasses JSON round-trip (preserving bigint, Date, Map)
  const jsonRows = fromJson([
    { id: 9_007_199_254_740_995n, px: 12.5, ts: new Date("2026-01-15T00:00:00Z"), kv: new Map([["a", 1.25]]) },
  ]);
  assertType<Eq<ReturnType<ReturnType<typeof jsonRows.col<"id">>["get"]>, bigint>>();
  assertType<Eq<ReturnType<ReturnType<typeof jsonRows.col<"px">>["get"]>, number>>();
  assertType<Eq<ReturnType<ReturnType<typeof jsonRows.col<"kv">>["get"]>, ReadonlyMap<string, number>>>();
  assert.equal(jsonRows.col("id").get(0), 9_007_199_254_740_995n);
  assert.equal(jsonRows.col("kv").get(0).get("a"), 1.25);
  assert.ok(jsonRows.col("ts").get(0) !== null);

  assert.throws(() => {
    // @ts-expect-error unknown column rejected on fromJson object-array inferred schema
    jsonRows.col("missing_key");
  }, (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");

  // String JSON input still falls back to DynamicSchema (unknown columns allowed dynamically)
  const jsonStrTbl = fromJson('[{"a":1}]');
  assert.equal(jsonStrTbl.col("a").get(0), 1);

  // 3. Literal fromCsv / fromTsv header extraction and safe DynamicSchema fallbacks
  const csvLit = fromCsv("type,sales\ndetached,250\nsemi,100");
  assertType<Eq<Parameters<typeof csvLit.col>[0], "type" | "sales">>();
  assert.deepEqual(toLocal(csvLit).filter((r) => r.sales.gt(150)).collect().col("type").toArray(), ["detached"]);
  assert.throws(() => {
    // @ts-expect-error unknown column rejected on literal fromCsv header schema
    csvLit.col("nope");
  }, (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");

  const tsvLit = fromTsv("\uFEFFsym\tpx\r\nAAPL\t190.5\nMSFT\t420.0");
  assertType<Eq<Parameters<typeof tsvLit.col>[0], "sym" | "px">>();
  assert.equal(tsvLit.col("sym").get(0), "AAPL");
  assert.throws(() => {
    // @ts-expect-error unknown column rejected on literal fromTsv header schema
    tsvLit.col("missing");
  }, (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");

  // Fallbacks stay DynamicSchema (accept any string column key)
  const widened: string = "a,b\n1,2";
  const csvWidened = fromCsv(widened);
  assertType<Eq<Parameters<typeof csvWidened.col>[0], string>>();
  const csvQuoted = fromCsv('"a,b",c\n1,2');
  assertType<Eq<Parameters<typeof csvQuoted.col>[0], string>>();
  const csvNoHeader = fromCsv("1,2\n3,4", { header: false });
  assertType<Eq<Parameters<typeof csvNoHeader.col>[0], string>>();
  const csvCustomHeader = fromCsv("1,2\n3,4", { header: ["x", "y"] });
  assertType<Eq<Parameters<typeof csvCustomHeader.col>[0], string>>();
  const csvSemi = fromCsv("a;b\n1;2", { delimiter: ";" });
  assertType<Eq<Parameters<typeof csvSemi.col>[0], string>>();
  const csvDup = fromCsv("a,a\n1,2");
  assertType<Eq<Parameters<typeof csvDup.col>[0], string>>();
  assert.deepEqual(csvDup.columns.map((c) => c.name), ["a", "a_2"]);

  // 4. fromArrow(bytes, { columns }) validates, reconciles ClickHouse types, projects/reorders zero-copy, and reports E-NAME / E-TYPE
  const srcArrowTbl = fromRows(
    [
      {
        extra: "drop-me",
        tag: "open",
        day: "2026-01-15",
        id: 9_007_199_254_740_995n,
        lc: "hot",
        note: null,
      },
      {
        extra: "drop-me-2",
        tag: "closed",
        day: "2026-01-16",
        id: -42n,
        lc: "cold",
        note: "settled",
      },
    ],
    {
      columns: {
        extra: t.String,
        tag: t.Enum("open", "closed"),
        day: t.Date32,
        id: t.Int64,
        lc: t.LowCardinality(t.String),
        note: t.Nullable(t.String),
      },
    },
  );
  const streamBytes = srcArrowTbl.toArrow();
  const typedArrow = fromArrow(streamBytes, {
    columns: {
      id: t.Int64,
      tag: t.Enum("open", "closed"),
      day: t.Date32,
      lc: t.LowCardinality(t.String),
      note: t.Nullable(t.String),
    },
  });
  assertType<Eq<ReturnType<ReturnType<typeof typedArrow.col<"id">>["get"]>, bigint>>();
  assertType<Eq<ReturnType<ReturnType<typeof typedArrow.col<"tag">>["get"]>, "open" | "closed">>();
  assertType<Eq<ReturnType<ReturnType<typeof typedArrow.col<"note">>["get"]>, string | null>>();
  assert.deepEqual(typedArrow.columns.map((c) => c.name), ["id", "tag", "day", "lc", "note"]);
  assert.equal(typedArrow.col("id").get(0), 9_007_199_254_740_995n);
  assert.equal(typedArrow.col("tag").get(1), "closed");
  assert.equal(String(typedArrow.col("day").get(0)), "2026-01-15");
  assert.equal(typedArrow.col("lc").get(0), "hot");
  assert.equal(typedArrow.col("note").get(0), null);
  assert.equal(typedArrow.col("note").get(1), "settled");
  assert.equal(typedArrow.meta.schemaDrift, undefined);
  assert.throws(() => {
    // @ts-expect-error projected-out extra column is absent from typedArrow schema
    typedArrow.col("extra");
  }, (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");

  // Projected table detaches cleanly
  const detachedBufs = typedArrow.detach();
  assert.ok(detachedBufs.length > 0);
  assert.throws(() => typedArrow.numRows, (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");

  // Empty options object behaves like 1-arg fromArrow
  assert.equal(fromArrow(streamBytes, {}).numRows, 2);

  // Arrow IPC File (.arrow / ARROW1) with { columns }
  const { tableFromIPC, tableToIPC } = await import("@uwdata/flechette");
  const flTable = tableFromIPC(streamBytes, { useBigInt: true, useDecimalInt: true, useDate: false });
  const ipcFileBytes = tableToIPC(flTable, { format: "file" });
  assert.ok(ipcFileBytes);
  const typedFile = fromArrow(ipcFileBytes, { columns: { id: t.Int64, tag: t.Enum("open", "closed") } });
  assert.deepEqual(typedFile.columns.map((c) => c.name), ["id", "tag"]);
  assert.equal(typedFile.col("id").get(1), -42n);

  // E-NAME on missing column
  assert.throws(
    () => fromArrow(streamBytes, { columns: { id: t.Int64, missing_col: t.String } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME" && /missing_col/.test(e.message),
  );
  // E-TYPE on incompatible dtype & nullability mismatch
  assert.throws(
    () => fromArrow(streamBytes, { columns: { id: t.Int32 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /schema mismatch/.test(e.message),
  );
  assert.throws(
    () => fromArrow(streamBytes, { columns: { note: t.String } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /Nullable\(String\)/.test(e.message),
  );
  assert.throws(
    () => fromArrow(streamBytes, { columns: { id: t.Nullable(t.Int64) } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /schema mismatch/.test(e.message),
  );
  // E-TYPE on bare schema, non-object columns, unknown option key, empty columns, and excess args
  assert.throws(
    () => fromArrow(streamBytes, { id: t.Int64 } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => fromArrow(streamBytes, { columns: t.Int64 } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => fromArrow(streamBytes, { columns: {} } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => fromArrow(streamBytes, { bogus: true } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => (fromArrow as any)(streamBytes, {}, "extra"),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

test("L4, L5, L10 [fixture]: fromRows explicit-schema fast path, ASCII ISO-8601 parsing, batched UTF-8 buildColumn, and zero-ParsedCell CSV/TSV scanner preserve exact parity (#713)", () => {
  // 1. Explicit-schema fromRows ignores extra keys, validates non-plain rows, and handles missing/__proto__ safely
  const extraKeyTbl = fromRows(
    [
      { id: 1, extra: "drop", ts: "2024-02-29T23:59:59.125Z", d: "2024-02-29", s: "hi" },
      { id: 2, bonus: 99, ts: "1969-12-31T23:59:59.500Z", d: "2000-02-29", s: "café 🚀" },
      { id: 3, ts: "2026-06-15 08:30:00.123456789Z", d: "2026-06-15", s: "" },
      { id: 4, ts: "2026-06-15T10:30:00+02:00", d: "2026-06-15", s: "a".repeat(200) },
      { id: 5, ts: "2026-06-15T06:00:00-02:30", d: "2026-06-15", s: "ok" },
    ],
    {
      columns: {
        id: t.Int32,
        ts: t.DateTime64(9, "UTC"),
        d: t.Date32,
        s: t.String,
        missing: t.Nullable(t.String),
      },
    },
  );
  assert.equal(extraKeyTbl.numRows, 5);
  assert.deepEqual(extraKeyTbl.columns.map((c) => c.name), ["id", "ts", "d", "s", "missing"]);
  assert.equal(String(extraKeyTbl.col("ts").get(0)), "2024-02-29T23:59:59.125000000Z");
  assert.equal(String(extraKeyTbl.col("ts").get(1)), "1969-12-31T23:59:59.500000000Z");
  assert.equal(String(extraKeyTbl.col("ts").get(2)), "2026-06-15T08:30:00.123456789Z");
  assert.equal(String(extraKeyTbl.col("ts").get(3)), "2026-06-15T08:30:00.000000000Z");
  assert.equal(String(extraKeyTbl.col("ts").get(4)), "2026-06-15T08:30:00.000000000Z");
  assert.equal(String(extraKeyTbl.col("d").get(0)), "2024-02-29");
  assert.equal(String(extraKeyTbl.col("d").get(1)), "2000-02-29");
  assert.equal(extraKeyTbl.col("s").get(1), "café 🚀");
  assert.equal(extraKeyTbl.col("s").get(2), "");
  assert.equal(extraKeyTbl.col("s").get(3), "a".repeat(200));
  assert.equal(extraKeyTbl.col("missing").get(0), null);

  for (const badTs of [
    "2026-02-29T00:00:00Z",
    "2026-01-01T24:00:00Z",
    "2026-01-01T00:60:00Z",
    "2026-01-01T00:00:00.Z",
    "2026-01-01T00:00:00.1234567890Z",
    "2026-01-01X00:00:00Z",
  ]) {
    assert.throws(
      () => fromRows([{ ts: badTs }], { columns: { ts: t.DateTime64(3, "UTC") } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
  }
  assert.throws(
    () => fromRows([{ d: "2026-02-29" }], { columns: { d: t.Date32 } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  const negYear = fromRows([{ d: "-0001-12-31", ts: "-0001-12-31T00:00:00Z" }], {
    columns: { d: t.Date32, ts: t.DateTime64(0, "UTC") },
  });
  assert.equal(negYear.numRows, 1);
  assert.ok((negYear.col("d").get(0) as DateValueImpl).days < 0);

  for (const badRow of [null, 42, "str", [1]]) {
    assert.throws(
      () => fromRows([badRow as never], { columns: { id: t.Int32 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
  }

  const utf8Rows = Array.from({ length: 160 }, (_, i) => ({
    s: i % 10 === 0 ? null : i % 3 === 0 ? `row-${i}-é-🚀` : `ascii-${i}-payload`,
    fs: i % 5 === 0 ? "ab" : "é!",
  }));
  const utf8Tbl = fromRows(utf8Rows, {
    columns: { s: t.Nullable(t.String), fs: t.FixedString(4) },
  });
  assert.equal(utf8Tbl.numRows, 160);
  assert.equal(utf8Tbl.col("s").get(0), null);
  assert.equal(utf8Tbl.col("s").get(3), "row-3-é-🚀");
  assert.equal(utf8Tbl.col("s").get(157), "ascii-157-payload");
  assert.equal(utf8Tbl.col("fs").get(0), "ab\0\0");
  assert.equal(utf8Tbl.col("fs").get(1), "é!\0");

  // 2. Zero-ParsedCell CSV/TSV scanner + single-pass untyped inference cache
  const csvAllTypes = [
    "b,i32,i64,f64,d,dt,s",
    "true,1,9007199254740993,1.5,2026-01-01,2026-01-01T12:00:00.5Z,\"he\"\"llo\"",
    "",
    "false,-42,-9007199254740995,2e3,2026-01-02,2026-01-02T12:00:00.125Z,\"\"",
    "NULL, ,\\N,3.25,,2026-01-03T00:00:00Z,NULL",
    "",
    "",
  ].join("\n");
  const inferred = fromCsv(csvAllTypes, { trim: true });
  assert.equal(inferred.numRows, 4);
  assert.deepEqual(
    inferred.columns.map((c) => [c.name, c.typeText]),
    [
      ["b", "Nullable(Bool)"],
      ["i32", "Nullable(Int32)"],
      ["i64", "Nullable(Int64)"],
      ["f64", "Nullable(Float64)"],
      ["d", "Nullable(Date32)"],
      ["dt", "Nullable(DateTime64(3, 'UTC'))"],
      ["s", "Nullable(String)"],
    ],
  );
  assert.equal(inferred.col("b").get(0), true);
  assert.equal(inferred.col("b").get(1), null);
  assert.equal(inferred.col("b").get(2), false);
  assert.equal(inferred.col("i32").get(3), null);
  assert.equal(inferred.col("i64").get(0), 9_007_199_254_740_993n);
  assert.equal(inferred.col("i64").get(2), -9_007_199_254_740_995n);
  assert.equal(inferred.col("f64").get(2), 2000);
  assert.equal(String(inferred.col("dt").get(0)), "2026-01-01T12:00:00.500Z");
  assert.equal(String(inferred.col("dt").get(2)), "2026-01-02T12:00:00.125Z");
  assert.equal(inferred.col("s").get(0), 'he"llo');
  assert.equal(inferred.col("s").get(2), "");
  assert.equal(inferred.col("s").get(3), null);

  const explicitCsv = fromCsv("id,extra,val\n1,ignored,10.5\n2,ignored,20.5\n\n\n", {
    columns: { id: t.Int32, val: t.Float64, absent: t.Nullable(t.String) },
  });
  assert.equal(explicitCsv.numRows, 2);
  assert.deepEqual(explicitCsv.columns.map((c) => c.name), ["id", "val", "absent"]);
  assert.equal(explicitCsv.col("val").get(1), 20.5);
  assert.equal(explicitCsv.col("absent").get(0), null);

  assert.throws(
    () => fromCsv("id\n1\n", { columns: { id: t.Int32, req: t.String } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  const noNulls = fromCsv("a,b\n1,\n2,NA\n", { nullValues: ["NA"] });
  assert.equal(noNulls.col("b").get(0), "");
  assert.equal(noNulls.col("b").get(1), null);
  const keepEmpty = fromCsv("a\n\nfoo\n", { nullValues: [] });
  assert.equal(keepEmpty.numRows, 2);
  assert.equal(keepEmpty.col("a").get(0), "");

  const dup = fromCsv("x,x,x\n1,2,3");
  assert.deepEqual(dup.columns.map((c) => c.name), ["x", "x_2", "x_3"]);
  const trailingDelim = fromCsv("a,b\n1,");
  assert.equal(trailingDelim.numRows, 1);
  assert.equal(trailingDelim.col("b").get(0), null);
  const jagged = fromCsv("1,2\n3,4,5\n6", { header: false });
  assert.equal(jagged.numRows, 3);
  assert.deepEqual(jagged.columns.map((c) => c.name), ["c1", "c2", "c3"]);
  assert.equal(jagged.col("c3").get(0), null);
  assert.equal(jagged.col("c3").get(1), 5);
  assert.equal(jagged.col("c2").get(2), null);
  assert.throws(
    () => fromCsv('a,b\n"ok"bad,2'),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /unexpected character/.test(e.message),
  );
  assert.equal(fromCsv("\n\n\n", { columns: { id: t.Int32 } }).numRows, 0);
  const oneColTrailing = fromCsv("k\nv1\n\n");
  assert.equal(oneColTrailing.numRows, 2);
  assert.equal(oneColTrailing.col("k").get(1), null);
});



