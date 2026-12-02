// JSDoc generation in `typesOf()` and `chdf pull --types [--no-docs]` (spec §4.6).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import ts from "ts-floor";
import { runCli } from "../src/cli.ts";
import { snapshotOf, typesOf, type Row } from "../src/pull.ts";

const colRow = (
  database: string,
  table: string,
  name: string,
  ordinal: number,
  type: string,
  opts: { comment?: string; defaultKind?: string; sorting?: boolean; primary?: boolean; partition?: boolean } = {},
): Row => ({
  database,
  table,
  name,
  ordinal: String(ordinal),
  type,
  comment: opts.comment ?? "",
  default_kind: opts.defaultKind ?? "",
  sorting: opts.sorting ? "1" : "0",
  primary: opts.primary ? "1" : "0",
  partition: opts.partition ? "1" : "0",
  sampling: "0",
  compressed: "0",
});

const manyEnumMembers = Array.from({ length: 23 }, (_, i) => `'v${i}' = ${i}`).join(", ");
const manyCheckValues = Array.from({ length: 12 }, (_, i) => `'s${i}'`).join(", ");

const demoSnapshot = snapshotOf({
  serverVersion: "26.11.0.0",
  pulledAt: "2026-12-01T00:00:00Z",
  tables: [
    {
      database: "uk",
      name: "uk_price_paid",
      engine: "MergeTree",
      comment: "UK property sales /* with */ comment\nSecond line */ safe",
      sorting_key: "postcode1, postcode2",
      primary_key: "postcode1",
      partition_key: "toYear(date)",
      sampling_key: "",
      rows: "30200000",
      bytes: "400000000",
      definition: `CREATE TABLE uk.uk_price_paid (\`price\` UInt32 DEFAULT 0, \`date\` Date, \`postcode1\` LowCardinality(String), \`postcode2\` LowCardinality(String), \`type\` Enum8('other' = 0, 'terraced' = 1, 'semi-detached' = 2, 'detached' = 3, 'flat' = 4), \`code\` Enum8(${manyEnumMembers}), \`region\` String, \`evil\` Enum8('ok' = 1, 'break */ out' = 2), CONSTRAINT region_ck CHECK region IN (${manyCheckValues})) ENGINE = MergeTree PARTITION BY toYear(date) ORDER BY (postcode1, postcode2)`,
    },
    {
      database: "events",
      name: "hits",
      engine: "SharedMergeTree",
      comment: "",
      sorting_key: "event_time",
      primary_key: "event_time",
      partition_key: "",
      sampling_key: "",
      rows: "11200000000",
      bytes: "900000000000",
      definition: "CREATE TABLE events.hits (`event_time` DateTime, `flag` Bool) ENGINE = SharedMergeTree ORDER BY event_time",
    },
    {
      database: "scratch",
      name: "empty_mem",
      engine: "Memory",
      comment: "",
      sorting_key: "",
      primary_key: "",
      partition_key: "",
      sampling_key: "",
      rows: "0",
      bytes: "0",
      definition: "CREATE TABLE scratch.empty_mem (`n` UInt64) ENGINE = Memory",
    },
  ],
  columns: [
    colRow("uk", "uk_price_paid", "price", 1, "UInt32", { defaultKind: "DEFAULT", comment: "Sale price in GBP (/* gross */)" }),
    colRow("uk", "uk_price_paid", "date", 2, "Date", { partition: true }),
    colRow("uk", "uk_price_paid", "postcode1", 3, "LowCardinality(String)", { sorting: true, primary: true }),
    colRow("uk", "uk_price_paid", "postcode2", 4, "LowCardinality(String)", { sorting: true }),
    colRow("uk", "uk_price_paid", "type", 5, "Enum8('other' = 0, 'terraced' = 1, 'semi-detached' = 2, 'detached' = 3, 'flat' = 4)"),
    colRow("uk", "uk_price_paid", "code", 6, `Enum8(${manyEnumMembers})`),
    colRow("uk", "uk_price_paid", "region", 7, "String"),
    colRow("uk", "uk_price_paid", "evil", 8, "Enum8('ok' = 1, 'break */ out' = 2)", { comment: "Ends with */" }),
    colRow("events", "hits", "event_time", 1, "DateTime", { sorting: true, primary: true }),
    colRow("events", "hits", "flag", 2, "Bool"),
    colRow("scratch", "empty_mem", "n", 1, "UInt64"),
  ],
});

test("§4.6 [fixture]: typesOf with { docs: true } emits rich JSDoc for tables and columns and escapes */ safely", () => {
  const dts = typesOf(demoSnapshot, "Demo", "chdf", { docs: true });

  // Table JSDoc: db.table · engine · human row count, sorting key, partition key, escaped comment.
  assert.match(dts, /`uk\.uk_price_paid` · MergeTree · 30\.2M rows/);
  assert.match(dts, /Sorting key: \(postcode1, postcode2\)/);
  assert.match(dts, /Partition key: toYear\(date\)/);
  assert.match(dts, /UK property sales \/\* with \*\\\/ comment/);
  assert.match(dts, /Second line \*\\\/ safe/);

  // Billions row count formatting & 0-row omission.
  assert.match(dts, /`events\.hits` · SharedMergeTree · 11\.2B rows/);
  assert.match(dts, /\/\*\* `scratch\.empty_mem` · Memory \*\//);
  assert.doesNotMatch(dts, /0 rows/);

  // Column JSDoc: typeText, key tags, defaultKind, closed/suggested domain previews with >8 cap, and comments.
  assert.match(dts, /\/\*\*\n\s+\* `UInt32` · DEFAULT\n\s+\* Sale price in GBP \(\/\* gross \*\\\/\)\n\s+\*\//);
  assert.match(dts, /\/\*\* `Date` · partition key \*\//);
  assert.match(dts, /\/\*\* `LowCardinality\(String\)` · sorting key, primary key \*\//);
  assert.match(dts, /\/\*\* `LowCardinality\(String\)` · sorting key \*\//);
  assert.match(
    dts,
    /\/\*\* `Enum8\('other' = 0, 'terraced' = 1, 'semi-detached' = 2, 'detached' = 3, 'flat' = 4\)` · closed: 'other' \| 'terraced' \| 'semi-detached' \| 'detached' \| 'flat' \*\//,
  );
  assert.match(dts, /closed: 'v0' \| 'v1' \| 'v2' \| 'v3' \| 'v4' \| 'v5' \| 'v6' \| 'v7' \| \.\.\. \(\+15 more\)/);
  assert.match(dts, /suggested: 's0' \| 's1' \| 's2' \| 's3' \| 's4' \| 's5' \| 's6' \| 's7' \| \.\.\. \(\+4 more\)/);
  assert.match(dts, /`Enum8\('ok' = 1, 'break \*\\\/ out' = 2\)` · closed: 'ok' \| 'break \*\\\/ out'/);
  assert.match(dts, /\* Ends with \*\\\//);
});

test("§4.6 [fixture]: generated .d.ts with { docs: true } parses and type-checks cleanly under ts-floor (TypeScript 5.0)", () => {
  const contractsPath = resolve(import.meta.dirname, "../spec/contracts.ts");
  const dts = typesOf(demoSnapshot, "Demo", contractsPath, { docs: true });

  // Syntax check via ts-floor parser.
  const sf = ts.createSourceFile("demo.d.ts", dts, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const parseDiagnostics = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  assert.equal(parseDiagnostics.length, 0, parseDiagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));

  // Semantic check via ts-floor compiler host using spec/contracts.ts directly.
  const virtualFile = resolve(import.meta.dirname, "__virtual_demo_docs__.d.ts");
  const options: ts.CompilerOptions = {
    noEmit: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
  };
  const baseHost = ts.createCompilerHost(options);
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: (f) => f === virtualFile || baseHost.fileExists(f),
    readFile: (f) => (f === virtualFile ? dts : baseHost.readFile(f)),
    getSourceFile: (f, lang, onErr, shouldCreate) =>
      f === virtualFile ? ts.createSourceFile(f, dts, lang, true, ts.ScriptKind.TS) : baseHost.getSourceFile(f, lang, onErr, shouldCreate),
  };
  const program = ts.createProgram([virtualFile], options, host);
  const diags = ts.getPreEmitDiagnostics(program, program.getSourceFile(virtualFile));
  assert.equal(diags.length, 0, diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
});

test("§4.6 [fixture]: default typesOf() without { docs: true } remains unchanged with zero JSDoc blocks", () => {
  const plain = typesOf(demoSnapshot, "Demo", "chdf");
  const explicitFalse = typesOf(demoSnapshot, "Demo", "chdf", { docs: false });
  assert.equal(plain, explicitFalse);
  assert.equal(plain.includes("/**"), false);
  assert.match(plain, /export type Demo = \{\n  uk: \{\n    uk_price_paid: \{\n      readonly price: ColType<TInt<32, false>, false>;/);
});

test("§4.6 [fixture]: chdf pull --types emits JSDoc by default and omits it with --no-docs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-pull-docs-"));
  const encStr = (s: string): Buffer => {
    const b = Buffer.from(s, "utf8");
    const len: number[] = [];
    let n = b.length;
    do { len.push((n & 0x7f) | (n >= 0x80 ? 0x80 : 0)); n >>>= 7; } while (n > 0);
    return Buffer.concat([Buffer.from(len), b]);
  };
  const rowBinary = (cols: readonly string[], rows: readonly Record<string, string>[]): Buffer => {
    const parts: Buffer[] = [Buffer.from([cols.length])];
    for (const c of cols) parts.push(encStr(c));
    for (const _ of cols) parts.push(encStr("String"));
    for (const row of rows) for (const c of cols) parts.push(encStr(row[c] ?? ""));
    return Buffer.concat(parts);
  };
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const sql = Buffer.concat(chunks).toString("utf8");
      const send = (cols: readonly string[], rows: readonly Record<string, string>[]) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(rowBinary(cols, rows));
      };
      if (/system\.settings/.test(sql) || /system\.functions/.test(sql) || /system\.aggregate_function_combinators/.test(sql)) {
        res.writeHead(403, { "x-clickhouse-exception-code": "497" });
        res.end("Code: 497. DB::Exception: restricted_user: Not enough privileges.");
        return;
      }
      if (/SELECT version\(\)/.test(sql)) return send(["v"], [{ v: "26.11.0.0" }]);
      if (/FROM system\.tables/.test(sql)) {
        return send(
          ["database", "name", "engine", "comment", "sorting_key", "primary_key", "partition_key", "sampling_key", "rows", "bytes", "definition"],
          [{
            database: "shop",
            name: "orders",
            engine: "MergeTree",
            comment: "Customer orders",
            sorting_key: "id",
            primary_key: "id",
            partition_key: "",
            sampling_key: "",
            rows: "2500000",
            bytes: "100000",
            definition: "CREATE TABLE shop.orders (`id` UInt32) ENGINE = MergeTree ORDER BY id",
          }],
        );
      }
      if (/FROM system\.columns/.test(sql)) {
        return send(
          ["database", "table", "name", "ordinal", "type", "comment", "default_kind", "sorting", "primary", "partition", "sampling", "compressed"],
          [{
            database: "shop",
            table: "orders",
            name: "id",
            ordinal: "1",
            type: "UInt32",
            comment: "Order ID",
            default_kind: "",
            sorting: "1",
            primary: "1",
            partition: "0",
            sampling: "0",
            compressed: "40",
          }],
        );
      }
      send(["v"], []);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    const io = { stdout: () => {}, stderr: () => {} };
    const snapOut = join(dir, "catalog.json");
    const withDocs = join(dir, "with-docs.d.ts");
    const noDocs = join(dir, "no-docs.d.ts");

    assert.equal(await runCli(["pull", "--url", `http://127.0.0.1:${port}`, "--db", "shop", "--out", snapOut, "--types", withDocs], io), 0);
    const docsText = readFileSync(withDocs, "utf8");
    assert.match(docsText, /`shop\.orders` · MergeTree · 2\.5M rows/);
    assert.match(docsText, /Customer orders/);
    assert.match(docsText, /Order ID/);

    assert.equal(await runCli(["pull", "--url", `http://127.0.0.1:${port}`, "--db", "shop", "--out", snapOut, "--types", noDocs, "--no-docs"], io), 0);
    const plainText = readFileSync(noDocs, "utf8");
    assert.equal(plainText.includes("/**"), false);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
