import assert from "node:assert/strict";
import test from "node:test";
import { count, desc, t, toLocal } from "../src/index.ts";
import {
  fromArrow,
  fromCsv,
  fromJson,
  fromNdjson,
  fromRows,
  fromTsv,
  toCsv,
  toJson,
  toNdjson,
  toTsv,
} from "../src/io.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl } from "../src/result.ts";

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
