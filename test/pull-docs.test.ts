// JSDoc generation in `typesOf()` and `chdf pull --types [--no-docs]` (spec §4.6).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import ts from "ts-floor";
import { ChdfError, catalog } from "../src/index.ts";
import { runCli } from "../src/cli.ts";
import { createModel, rollup } from "../src/model.ts";
import { parseOverlay, snapshotOf, typesOf, type Row } from "../src/pull.ts";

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

test("§4.6 [fixture]: chdf pull --overlay supports core-chdf-overlay/v1 and plain overlays end-to-end with createModel and CORE 0015 guards", async () => {
  const goldenV1 = {
    schema_version: "core-chdf-overlay/v1",
    generated_at: "2026-12-02T00:00:00Z",
    catalog_digest: "sha256:synthetic-core-0015",
    annotations: [
      {
        database: "core",
        table: "loans",
        roles: {
          entityKeys: ["loan_id"],
          eventTime: "as_of",
          measures: [
            ["upb", { kind: "additive", currencyColumn: "ccy", unitMultiplier: 1 }],
            ["coupon_bps", { kind: "nonAdditive", reason: "contractual rate", unit: "bps" }],
          ],
          dimensions: [["ccy", { values: ["USD", "EUR"] }]],
        },
      },
    ],
    semantics: [
      {
        database: "core",
        table: "loans",
        measures: [
          {
            name: "loan_count",
            expr: { kind: "agg", kernel: "count", args: [], options: {}, where: null, distinct: false },
            description: "Total active loans",
          },
        ],
        dimensions: [
          {
            name: "ccy_dim",
            expr: { kind: "col", name: "ccy" },
          },
        ],
      },
    ],
  };

  // parseOverlay validates both core-chdf-overlay/v1 and plain { annotations, semantics } documents, and rejects invalid shapes / raw SQL.
  const parsedV1 = parseOverlay(JSON.stringify(goldenV1));
  assert.equal(parsedV1.annotations?.length, 1);
  assert.equal(parsedV1.semantics?.length, 1);
  const parsedPlain = parseOverlay({ annotations: goldenV1.annotations, semantics: goldenV1.semantics });
  assert.equal(parsedPlain.annotations?.length, 1);
  assert.throws(() => parseOverlay({ schema_version: "core-chdf-overlay/v2" }), (e) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => parseOverlay({ extra: [] }), (e) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(
    () =>
      parseOverlay({
        semantics: [{ database: "core", table: "loans", measures: [{ name: "bad", expr: { kind: "raw", parts: ["1"] } }] }],
      }),
    (e) => e instanceof ChdfError && e.code === "E-IR",
  );

  const dir = mkdtempSync(join(tmpdir(), "chdf-pull-overlay-"));
  const encStr = (s: string): Buffer => {
    const b = Buffer.from(s, "utf8");
    const v: number[] = [];
    let n = b.length;
    while (n >= 0x80) {
      v.push((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    v.push(n);
    return Buffer.concat([Buffer.from(v), b]);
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
        res.end("Code: 497.");
        return;
      }
      if (/SELECT version\(\)/.test(sql)) return send(["v"], [{ v: "26.11.0.0" }]);
      if (/FROM system\.tables/.test(sql)) {
        return send(
          ["database", "name", "engine", "comment", "sorting_key", "primary_key", "partition_key", "sampling_key", "rows", "bytes", "definition"],
          [{
            database: "core",
            name: "loans",
            engine: "MergeTree",
            comment: "Loan tape",
            sorting_key: "loan_id, as_of",
            primary_key: "loan_id",
            partition_key: "",
            sampling_key: "",
            rows: "100",
            bytes: "4096",
            definition: "CREATE TABLE core.loans (`loan_id` String, `as_of` Date, `ccy` String, `upb` Float64, `coupon_bps` Float64) ENGINE = MergeTree ORDER BY (loan_id, as_of)",
          }],
        );
      }
      if (/FROM system\.columns/.test(sql)) {
        return send(
          ["database", "table", "name", "ordinal", "type", "comment", "default_kind", "sorting", "primary", "partition", "sampling", "compressed"],
          [
            { database: "core", table: "loans", name: "loan_id", ordinal: "1", type: "String", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "10" },
            { database: "core", table: "loans", name: "as_of", ordinal: "2", type: "Date", comment: "", default_kind: "", sorting: "1", primary: "0", partition: "0", sampling: "0", compressed: "10" },
            { database: "core", table: "loans", name: "ccy", ordinal: "3", type: "String", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "10" },
            { database: "core", table: "loans", name: "upb", ordinal: "4", type: "Float64", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "10" },
            { database: "core", table: "loans", name: "coupon_bps", ordinal: "5", type: "Float64", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "10" },
          ],
        );
      }
      send(["v"], []);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    const errs: string[] = [];
    const io = { stdout: () => {}, stderr: (s: string) => errs.push(s) };
    const overlayPath = join(dir, "overlay.json");
    const snapOut = join(dir, "catalog.json");
    const typesOut = join(dir, "catalog.d.ts");
    writeFileSync(overlayPath, JSON.stringify(goldenV1, null, 2));

    assert.equal(
      await runCli(["pull", "--url", `http://127.0.0.1:${port}`, "--db", "core", "--overlay", overlayPath, "--out", snapOut, "--types", typesOut], io),
      0,
      errs.join("\n"),
    );
    const snap = JSON.parse(readFileSync(snapOut, "utf8"));
    const dts = readFileSync(typesOut, "utf8");
    assert.match(dts, /readonly measures: "loan_count"/);
    assert.match(dts, /readonly dimensions: "ccy_dim"/);

    const cat = catalog(snap) as any;
    const model = createModel(cat) as any;
    const loans = cat.db.core.loans;
    assert.doesNotThrow(() => model.db.core.loans.summarize({ by: ["ccy_dim"], measures: ["loan_count"] }).sql());
    assert.throws(() => loans.agg((r: any) => ({ s: r.coupon_bps.sum() })), (e) => e instanceof ChdfError && e.code === "E-ROLE");
    assert.throws(() => rollup(loans, { by: ["loan_id"], columns: ["upb"] }), (e) => e instanceof ChdfError && e.code === "E-ROLE");
    assert.doesNotThrow(() => rollup(loans, { by: ["loan_id", "ccy"], columns: ["upb"] }).sql());
    assert.doesNotThrow(() => rollup(loans, { by: ["loan_id"], columns: ["upb"], where: { ccy: "USD" } }).sql());
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L6, L14/observed [fixture]: chdf pull --profile embeds bounded observations, keeps .d.ts and catalogVersion unchanged, and handles 497 honestly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-pull-profile-"));
  const varint = (n: number): Buffer => {
    const out: number[] = [];
    let v = n;
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(v);
    return Buffer.from(out);
  };
  const encStr = (s: string): Buffer => {
    const b = Buffer.from(s, "utf8");
    return Buffer.concat([varint(b.length), b]);
  };
  const u64 = (n: bigint): Buffer => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b;
  };
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const rowBinaryStrings = (cols: readonly string[], rows: readonly Record<string, string>[]): Buffer => {
    const parts: Buffer[] = [varint(cols.length)];
    for (const c of cols) parts.push(encStr(c));
    for (const _ of cols) parts.push(encStr("String"));
    for (const row of rows) for (const c of cols) parts.push(encStr(row[c] ?? ""));
    return Buffer.concat(parts);
  };
  const rowBinaryTyped = (cols: readonly (readonly [string, string])[], cells: readonly Buffer[]): Buffer => {
    const parts: Buffer[] = [varint(cols.length)];
    for (const [name] of cols) parts.push(encStr(name));
    for (const [, type] of cols) parts.push(encStr(type));
    parts.push(...cells);
    return Buffer.concat(parts);
  };

  let denyProbe = false;
  let observedLimitSeen: string | null = null;
  let observedRowCount = 3n;

  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const sql = Buffer.concat(chunks).toString("utf8");
      const sendStrings = (cols: readonly string[], rows: readonly Record<string, string>[]) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(rowBinaryStrings(cols, rows));
      };
      if (/system\.functions/.test(sql) || /system\.aggregate_function_combinators/.test(sql)) {
        res.writeHead(403, { "x-clickhouse-exception-code": "497" });
        res.end("Code: 497.");
        return;
      }
      if (/system\.settings/.test(sql)) {
        if (denyProbe) {
          res.writeHead(403, { "x-clickhouse-exception-code": "497" });
          res.end("Code: 497. DB::Exception: restricted_user: Not enough privileges.");
          return;
        }
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "x-clickhouse-query-id": "probe-1",
          "x-clickhouse-timezone": "UTC",
        });
        res.end(
          rowBinaryTyped(
            [
              ["server_version", "String"],
              ["server_timezone", "String"],
              ["settings_list", "Array(Tuple(String, String, UInt8))"],
            ],
            [encStr("26.11.0.0"), encStr("UTC"), varint(0)],
          ),
        );
        return;
      }
      if (/SELECT version\(\)/.test(sql)) return sendStrings(["v"], [{ v: "26.11.0.0" }]);
      if (/FROM system\.tables/.test(sql)) {
        return sendStrings(
          ["database", "name", "engine", "comment", "sorting_key", "primary_key", "partition_key", "sampling_key", "rows", "bytes", "definition"],
          [
            {
              database: "shop",
              name: "orders",
              engine: "MergeTree",
              comment: "Orders",
              sorting_key: "id",
              primary_key: "id",
              partition_key: "",
              sampling_key: "",
              rows: "3",
              bytes: "512",
              definition: "CREATE TABLE shop.orders (`id` UInt32, `region` LowCardinality(String)) ENGINE = MergeTree ORDER BY id",
            },
            {
              database: "shop",
              name: "secret",
              engine: "MergeTree",
              comment: "",
              sorting_key: "id",
              primary_key: "id",
              partition_key: "",
              sampling_key: "",
              rows: "10",
              bytes: "256",
              definition: "CREATE TABLE shop.secret (`id` UInt32, `note` String) ENGINE = MergeTree ORDER BY id",
            },
          ],
        );
      }
      if (/FROM system\.columns/.test(sql)) {
        return sendStrings(
          ["database", "table", "name", "ordinal", "type", "comment", "default_kind", "sorting", "primary", "partition", "sampling", "compressed"],
          [
            { database: "shop", table: "orders", name: "id", ordinal: "1", type: "UInt32", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "12" },
            { database: "shop", table: "orders", name: "region", ordinal: "2", type: "LowCardinality(String)", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "12" },
            { database: "shop", table: "secret", name: "id", ordinal: "1", type: "UInt32", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "12" },
            { database: "shop", table: "secret", name: "note", ordinal: "2", type: "String", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "12" },
          ],
        );
      }
      if (/FROM\s+`shop`\.`secret`/.test(sql)) {
        res.writeHead(403, { "x-clickhouse-exception-code": "497" });
        res.end("Code: 497. DB::Exception: Not enough privileges for shop.secret.");
        return;
      }
      if (/FROM\s+`shop`\.`orders`/.test(sql)) {
        const m = /LIMIT\s+(\d+)/.exec(sql);
        observedLimitSeen = m ? m[1]! : null;
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "x-clickhouse-summary": JSON.stringify({ read_rows: String(observedRowCount), result_rows: "1" }),
        });
        res.end(
          rowBinaryTyped(
            [
              ["_chdf_rows", "UInt64"],
              ["_chdf_null_0", "UInt64"],
              ["_chdf_dist_0", "UInt64"],
              ["_chdf_vals_0", "Array(UInt32)"],
              ["_chdf_min_0", "Nullable(UInt32)"],
              ["_chdf_max_0", "Nullable(UInt32)"],
              ["_chdf_null_1", "UInt64"],
              ["_chdf_dist_1", "UInt64"],
              ["_chdf_vals_1", "Array(String)"],
              ["_chdf_min_1", "Nullable(String)"],
              ["_chdf_max_1", "Nullable(String)"],
            ],
            [
              u64(observedRowCount),
              u64(0n),
              u64(3n),
              Buffer.concat([varint(3), u32(1), u32(2), u32(3)]),
              Buffer.concat([Buffer.from([0]), u32(1)]),
              Buffer.concat([Buffer.from([0]), u32(3)]),
              u64(0n),
              u64(2n),
              Buffer.concat([varint(2), encStr("EU"), encStr("US")]),
              Buffer.concat([Buffer.from([0]), encStr("EU")]),
              Buffer.concat([Buffer.from([0]), encStr("US")]),
            ],
          ),
        );
        return;
      }
      sendStrings(["v"], []);
    });
  });

  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const snapPlain = join(dir, "plain.json");
    const typesPlain = join(dir, "plain.d.ts");
    const snapProf = join(dir, "profiled.json");
    const typesProf = join(dir, "profiled.d.ts");
    const snapBounded = join(dir, "bounded.json");
    const snapRestricted = join(dir, "restricted.json");

    const plainOut: string[] = [];
    const plainErr: string[] = [];
    assert.equal(
      await runCli(
        ["pull", "--url", baseUrl, "--db", "shop", "--now", "2026-12-04T00:00:00Z", "--out", snapPlain, "--types", typesPlain],
        { stdout: (s) => plainOut.push(s), stderr: (s) => plainErr.push(s) },
      ),
      0,
    );

    const profOut: string[] = [];
    const profErr: string[] = [];
    assert.equal(
      await runCli(
        ["pull", "--url", baseUrl, "--db", "shop", "--user", "analyst", "--now", "2026-12-04T00:00:00Z", "--profile", "--out", snapProf, "--types", typesProf],
        { stdout: (s) => profOut.push(s), stderr: (s) => profErr.push(s) },
      ),
      0,
    );

    const sPlain = JSON.parse(readFileSync(snapPlain, "utf8"));
    const sProf = JSON.parse(readFileSync(snapProf, "utf8"));

    // Observations do not change catalogVersion or generated .d.ts (L14).
    assert.equal(sProf.catalogVersion, sPlain.catalogVersion);
    assert.equal(readFileSync(typesProf, "utf8"), readFileSync(typesPlain, "utf8"));
    assert.equal(sPlain.observations, undefined);
    assert.equal(sProf.observations.length, 2);
    assert.match(profOut.join("\n"), /profiled 2 column\(s\)/);
    assert.match(profErr.join("\n"), /could not profile shop\.secret \(ACCESS_DENIED 497\)/);

    const regionObs = sProf.observations.find((o: { column: string }) => o.column === "region");
    assert.ok(regionObs);
    assert.equal(regionObs.observed.at, "2026-12-04T00:00:00Z");
    assert.equal(regionObs.observed.identity, "basic:analyst");
    assert.equal(regionObs.observed.complete, true);
    assert.deepEqual(regionObs.values, [{ value: "EU" }, { value: "US" }]);
    assert.deepEqual(regionObs.range, { min: "EU", max: "US" });

    // Offline catalog loads profiled observations cleanly and advises on unseen values (L14/observed).
    const cat = catalog(sProf) as any;
    assert.equal(cat.info().tables.find((t: { table: string }) => t.table === "orders").observedAt, "2026-12-04T00:00:00Z");
    const orders = cat.db.shop.orders;
    const regionField = orders.info().fields.find((f: { name: string }) => f.name === "region");
    assert.equal(regionField.domain.list.standing, "observed");
    assert.deepEqual(regionField.domain.list.values, [{ value: "EU" }, { value: "US" }]);
    const adv = orders.filter((r: any) => r.region.eq("APAC")).advise();
    assert.ok(adv.some((a: { code: string }) => a.code === "A-VALUE-OUTSIDE"));

    // --profile-rows bounds the discovery subquery and marks observations incomplete when bound is hit.
    observedRowCount = 50n;
    assert.equal(
      await runCli(
        ["pull", "--url", baseUrl, "--db", "shop", "--now", "2026-12-04T00:00:00Z", "--profile", "--profile-rows", "50", "--out", snapBounded],
        { stdout: () => {}, stderr: () => {} },
      ),
      0,
    );
    assert.equal(observedLimitSeen, "50");
    const sBounded = JSON.parse(readFileSync(snapBounded, "utf8"));
    assert.equal(sBounded.observations[0].observed.complete, false);

    // When system.settings probe fails with 497, completeness stays honestly "unknown" (L6, L14/observed).
    denyProbe = true;
    observedRowCount = 3n;
    const restrictedErr: string[] = [];
    assert.equal(
      await runCli(
        ["pull", "--url", baseUrl, "--db", "shop", "--now", "2026-12-04T00:00:00Z", "--profile", "--out", snapRestricted],
        { stdout: () => {}, stderr: (s) => restrictedErr.push(s) },
      ),
      0,
    );
    const sRestricted = JSON.parse(readFileSync(snapRestricted, "utf8"));
    assert.equal(sRestricted.observations[0].observed.complete, "unknown");
    assert.match(restrictedErr.join("\n"), /ACCESS_DENIED 497/);

    // Invalid flag combinations fail fast with E-TYPE before hitting the server.
    for (const badArgs of [
      ["pull", "--url", baseUrl, "--profile-rows", "100"],
      ["pull", "--url", baseUrl, "--profile", "--profile-rows", "0"],
      ["pull", "--url", baseUrl, "--profile", "--profile-rows", "abc"],
      ["pull", "--url", baseUrl, "--profile", "extra"],
    ]) {
      const errs: string[] = [];
      assert.equal(await runCli(badArgs, { stdout: () => {}, stderr: (s) => errs.push(s) }), 1);
      assert.match(errs.join("\n"), /^E-TYPE:/);
    }
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
