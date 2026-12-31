// Tests for `chdf init` scaffolding and enriched per-subcommand `--help` examples (spec §3.2, §4.6, #460).

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import ts from "ts-floor";
import { createChdbTransport } from "../src/chdb.ts";
import { formatCatalogInfoText, parseParamEntries, runCli, type CliIo } from "../src/cli.ts";
import { catalog, semanticOverlay, t, tableRef } from "../src/index.ts";
import { buildPullQueries, compileTableFilter, globToLikePattern, parseTablePatterns, snapshotOf } from "../src/pull.ts";
import type { CatalogSnapshot } from "../spec/contracts.ts";

const ROOT = resolve(import.meta.dirname, "..");

function captureIo(): { readonly io: CliIo; readonly out: string[]; readonly err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
    },
  };
}

function typecheckScaffold(dir: string): readonly ts.Diagnostic[] {
  const tsconfigPath = join(dir, "tsconfig.json");
  const rawConfig = JSON.parse(readFileSync(tsconfigPath, "utf8")) as {
    readonly compilerOptions: Record<string, unknown>;
    readonly include: readonly string[];
  };
  const parsed = ts.convertCompilerOptionsFromJson(
    {
      ...rawConfig.compilerOptions,
      baseUrl: dir,
      paths: { "@chdf/chdf": [resolve(ROOT, "src/index.ts")] },
    },
    dir,
  );
  assert.deepEqual(parsed.errors, []);
  const exampleFile = join(dir, "chdf.example.ts");
  const catalogFile = join(dir, "catalog.ts");
  const program = ts.createProgram([exampleFile, catalogFile], {
    ...parsed.options,
    skipLibCheck: true,
    typeRoots: [resolve(ROOT, "node_modules/@types")],
    types: ["node"],
  });
  return [
    ...ts.getPreEmitDiagnostics(program, program.getSourceFile(catalogFile)),
    ...ts.getPreEmitDiagnostics(program, program.getSourceFile(exampleFile)),
  ];
}

test("§3.2, §4.6 [fixture]: chdf init scaffolds catalog.ts, chdf.example.ts, and tsconfig.json offline", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-init-"));
  const targetDir = join(work, "starter");
  try {
    const res = captureIo();
    const code = await runCli(["init", "--dir", targetDir, "--now", "2026-12-13T00:00:00Z"], res.io);
    assert.equal(code, 0, res.err.join("\n"));
    const stdout = res.out.join("\n");
    assert.match(stdout, /Initialized chdf starter project/);
    assert.match(stdout, /wrote catalog\.ts/);
    assert.match(stdout, /wrote chdf\.example\.ts/);
    assert.match(stdout, /wrote tsconfig\.json/);
    assert.equal(existsSync(join(targetDir, "catalog.json")), false);
    assert.equal(existsSync(join(targetDir, "catalog.d.ts")), false);
    assert.equal(existsSync(join(targetDir, "tsconfig.chdf.json")), false);

    // 1. catalog.ts is a self-contained module exporting Chdf, snapshot, db, and connectCatalog()
    const catalogTs = readFileSync(join(targetDir, "catalog.ts"), "utf8");
    assert.match(catalogTs, /export type Chdf =/);
    assert.match(catalogTs, /uk_price_paid:/);
    assert.match(catalogTs, /readonly town:/);
    assert.match(catalogTs, /readonly price:/);
    assert.match(catalogTs, /"pulledAt": "2026-12-13T00:00:00Z"/);
    assert.match(catalogTs, /export const snapshot: CatalogSnapshot =/);
    assert.match(catalogTs, /export const db: Catalog<Chdf>\["db"\] =/);
    assert.match(catalogTs, /export function connectCatalog\(/);

    // 2. tsconfig.json enables strict mode and wires @chdf/chdf/ts-plugin
    const tsconfig = JSON.parse(readFileSync(join(targetDir, "tsconfig.json"), "utf8")) as {
      readonly compilerOptions: {
        readonly strict: boolean;
        readonly plugins: readonly { readonly name: string }[];
      };
      readonly include: readonly string[];
    };
    assert.equal(tsconfig.compilerOptions.strict, true);
    assert.equal(tsconfig.compilerOptions.plugins[0]!.name, "@chdf/chdf/ts-plugin");
    assert.deepEqual(tsconfig.include, ["./chdf.example.ts", "./catalog.ts"]);

    // 3. chdf.example.ts imports catalog.ts, demonstrates .sql().format() and .show(), type-checks, and compiles via chdf check
    const exampleSrc = readFileSync(join(targetDir, "chdf.example.ts"), "utf8");
    assert.match(exampleSrc, /from "\.\/catalog\.ts"/);
    assert.match(exampleSrc, /https:\/\/play\.clickhouse\.com/);
    assert.match(exampleSrc, /connectCatalog\(/);
    assert.match(exampleSrc, /\.sql\(\)\.format\(\)/);
    assert.match(exampleSrc, /table\.show\(\)/);

    const diags = typecheckScaffold(targetDir).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    assert.deepEqual(diags, [], `Expected starter project to type-check without errors:\n${diags.join("\n")}`);

    const indexSpec = JSON.stringify(resolve(ROOT, "src/index.ts").replace(/\\/g, "/"));
    const checkDir = join(work, "check-copy");
    mkdirSync(checkDir, { recursive: true });
    writeFileSync(join(checkDir, "catalog.ts"), catalogTs.replaceAll('"@chdf/chdf"', indexSpec), "utf8");
    const checkCopy = join(checkDir, "chdf.example.ts");
    writeFileSync(checkCopy, exampleSrc.replaceAll('"@chdf/chdf"', indexSpec), "utf8");
    const checkRes = captureIo();
    assert.equal(await runCli(["check", checkCopy, "--json"], checkRes.io), 0, checkRes.err.join("\n"));
    const checkJson = JSON.parse(checkRes.out.join("\n")) as { readonly ok: number; readonly failed: number; readonly queries: readonly { readonly alias: string }[] };
    assert.equal(checkJson.ok, 1);
    assert.equal(checkJson.failed, 0);
    assert.equal(checkJson.queries[0]!.alias, "topTowns");

    // 4. Positional directory + custom --url and --type-name work cleanly offline with scoped npx @chdf/chdf next steps
    const customDir = join(work, "custom");
    const customRes = captureIo();
    assert.equal(
      await runCli(["init", customDir, "--url", "https://analytics.example.com:8443/", "--type-name", "Warehouse"], customRes.io),
      0,
      customRes.err.join("\n"),
    );
    const customCatalog = readFileSync(join(customDir, "catalog.ts"), "utf8");
    assert.match(customCatalog, /export type Warehouse =/);
    assert.match(customCatalog, /Promise<Connection<Warehouse>>/);
    const customExample = readFileSync(join(customDir, "chdf.example.ts"), "utf8");
    assert.match(customExample, /https:\/\/analytics\.example\.com:8443/);
    assert.match(customExample, /connectCatalog\(/);
    assert.match(customRes.out.join("\n"), /npx @chdf\/chdf pull --url https:\/\/analytics\.example\.com:8443 --module catalog\.ts --type-name Warehouse/);
    assert.match(customRes.out.join("\n"), /npx @chdf\/chdf check /);

    // 5. Invalid --type-name fails cleanly with E-TYPE
    const badType = captureIo();
    assert.equal(await runCli(["init", "--dir", join(work, "bad"), "--type-name", "not-valid"], badType.io), 1);
    assert.match(badType.err.join("\n"), /E-TYPE.*--type-name/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("§3.2 [fixture]: chdf init preserves existing tsconfig.json, refuses to overwrite catalog.ts unless --force, and --dry-run writes nothing", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-init-guard-"));
  const targetDir = join(work, "proj");
  const untouchedDir = join(work, "preview");
  try {
    // 1. --dry-run on non-existent target dir previews planned files without creating dir or files
    const dryRes = captureIo();
    assert.equal(await runCli(["init", "--dir", untouchedDir, "--dry-run"], dryRes.io), 0, dryRes.err.join("\n"));
    const dryOut = dryRes.out.join("\n");
    assert.match(dryOut, /Dry run \(no files written\)/);
    assert.match(dryOut, /create\s+.*catalog\.ts/);
    assert.match(dryOut, /create\s+.*chdf\.example\.ts/);
    assert.match(dryOut, /create\s+.*tsconfig\.json/);
    assert.equal(existsSync(untouchedDir), false, "--dry-run must not create directories or files");

    // 2. Existing tsconfig.json alone is skipped/preserved (not overwritten or rejected)
    const existingTsconfig = '{\n  "compilerOptions": { "strict": true, "customFlag": true }\n}\n';
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "tsconfig.json"), existingTsconfig, "utf8");

    const withTsconfig = captureIo();
    assert.equal(await runCli(["init", "--dir", targetDir], withTsconfig.io), 0, withTsconfig.err.join("\n"));
    assert.match(withTsconfig.out.join("\n"), /skipped tsconfig\.json \(already exists\)/);
    assert.equal(readFileSync(join(targetDir, "tsconfig.json"), "utf8"), existingTsconfig);
    assert.equal(existsSync(join(targetDir, "catalog.ts")), true);
    assert.equal(existsSync(join(targetDir, "chdf.example.ts")), true);

    // 3. Existing catalog.ts refuses without overwriting unless --force
    rmSync(join(targetDir, "chdf.example.ts"));
    writeFileSync(join(targetDir, "catalog.ts"), "// keep me\n", "utf8");

    const blocked = captureIo();
    assert.equal(await runCli(["init", "--dir", targetDir], blocked.io), 1);
    assert.match(blocked.err.join("\n"), /E-TYPE.*Refusing to overwrite.*catalog\.ts/);
    assert.match(blocked.err.join("\n"), /--force/);
    assert.equal(readFileSync(join(targetDir, "catalog.ts"), "utf8"), "// keep me\n");
    assert.equal(existsSync(join(targetDir, "chdf.example.ts")), false);

    // 4. --dry-run also reports collision unless --force
    const dryBlocked = captureIo();
    assert.equal(await runCli(["init", "--dir", targetDir, "--dry-run"], dryBlocked.io), 1);
    assert.match(dryBlocked.err.join("\n"), /Refusing to overwrite.*catalog\.ts/);

    // 5. --dry-run with --force previews overwrite for catalog.ts and skip for tsconfig.json
    const dryForce = captureIo();
    assert.equal(await runCli(["init", "--dir", targetDir, "--force", "--dry-run"], dryForce.io), 0, dryForce.err.join("\n"));
    assert.match(dryForce.out.join("\n"), /overwrite\s+.*catalog\.ts/);
    assert.match(dryForce.out.join("\n"), /create\s+.*chdf\.example\.ts/);
    assert.match(dryForce.out.join("\n"), /skip\s+.*tsconfig\.json/);
    assert.equal(readFileSync(join(targetDir, "catalog.ts"), "utf8"), "// keep me\n");

    // 6. --force overwrites catalog.ts and chdf.example.ts while still preserving existing tsconfig.json
    const forced = captureIo();
    assert.equal(await runCli(["init", "--dir", targetDir, "--force", "--url", "http://127.0.0.1:8123"], forced.io), 0, forced.err.join("\n"));
    assert.match(readFileSync(join(targetDir, "chdf.example.ts"), "utf8"), /http:\/\/127\.0\.0\.1:8123/);
    assert.notEqual(readFileSync(join(targetDir, "catalog.ts"), "utf8"), "// keep me\n");
    assert.equal(readFileSync(join(targetDir, "tsconfig.json"), "utf8"), existingTsconfig);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("§3.2 [fixture]: primary docs, site generator, demo, and CLI contain zero unscoped npx chdf invocations", async () => {
  const { readdirSync } = await import("node:fs");
  const docsFiles = readdirSync(join(ROOT, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => join("docs", name));
  const targets = [
    "README.md",
    "site/generate.ts",
    ...docsFiles,
    "examples/grafana-and-dbt/README.md",
    "demo/src/app.ts",
    "src/cli.ts",
  ];
  const unscoped = /\bnpx\s+(?:--\S+\s+)?chdf\b/g;
  const hits: string[] = [];
  for (const rel of targets) {
    const text = readFileSync(join(ROOT, rel), "utf8");
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (unscoped.test(lines[i]!)) {
        hits.push(`${rel}:${i + 1}: ${lines[i]!.trim()}`);
      }
      unscoped.lastIndex = 0;
    }
  }
  assert.deepEqual(hits, [], `Found unscoped npx chdf invocations:\n${hits.join("\n")}`);
});

test("§3.2 [fixture]: chdf <subcommand> --help/-h prints descriptions and usage examples for all 12 subcommands", async () => {
  const allCommands = ["init", "pull", "seal", "check", "doctor", "info", "describe", "head", "run", "top", "audit", "guide"] as const;

  // 1. Top-level --help lists init and every subcommand
  const topHelp = captureIo();
  assert.equal(await runCli(["--help"], topHelp.io), 0, topHelp.err.join("\n"));
  const topOut = topHelp.out.join("\n");
  for (const cmd of allCommands) {
    assert.match(topOut, new RegExp(`\\b${cmd}\\b`), `top-level --help must mention ${cmd}`);
  }

  // 2. Every subcommand --help and -h prints Usage, a description, and an Examples block
  for (const cmd of allCommands) {
    const hLong = captureIo();
    assert.equal(await runCli([cmd, "--help"], hLong.io), 0, `${cmd} --help failed: ${hLong.err.join("\n")}`);
    const text = hLong.out.join("\n");
    assert.ok(text.includes(`Usage: chdf ${cmd}`), `missing Usage header for ${cmd}`);
    assert.ok(text.includes("\nExamples:\n"), `missing Examples section for ${cmd}`);
    assert.ok(new RegExp(`Examples:\\n[\\s\\S]*  chdf ${cmd}\\b`).test(text), `missing example invocation for ${cmd}`);
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    assert.ok(lines.length >= 4, `expected enriched multi-line description + examples for ${cmd}`);

    const hShort = captureIo();
    assert.equal(await runCli([cmd, "-h"], hShort.io), 0, `${cmd} -h failed: ${hShort.err.join("\n")}`);
    assert.equal(hShort.out.join("\n"), text);
  }

  // 3. Unknown flag on chdf init fails with E-TYPE
  const badInit = captureIo();
  assert.equal(await runCli(["init", "--forse"], badInit.io), 1);
  assert.match(badInit.err.join("\n"), /E-TYPE.*--forse/);
  assert.match(badInit.err.join("\n"), /--force/);
});

test("§4.1, §4.4 [fixture]: chdf info formats View and RMV lineage in both text and JSON modes", async () => {
  const { versionOf } = await import("../src/catalog.ts");
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-rmv-"));
  try {
    const cols = [
      {
        name: "id",
        position: 1,
        typeText: "UInt64",
        dtype: { kind: "int" as const, bits: 64 as const, signed: false },
        keys: { sorting: true, primary: true, partition: false, sampling: false },
        domain: {},
      },
    ];
    const tables = [
      {
        database: "dw",
        table: "v_events",
        engine: "View",
        sortingKey: [],
        primaryKey: [],
        columns: cols,
        constraints: [],
        roles: { inferred: {}, annotated: {} },
        isView: true,
        viewKind: "view" as const,
        viewMeta: { sources: [{ database: "dw", table: "raw_events" }] },
      },
      {
        database: "dw",
        table: "rmv_dst",
        engine: "MergeTree",
        sortingKey: ["id"],
        primaryKey: ["id"],
        columns: cols,
        constraints: [],
        roles: { inferred: {}, annotated: {} },
        rmvSourceView: {
          database: "dw",
          view: "rmv_hourly",
          cadence: "EVERY 1 HOUR",
          append: true,
          sources: [{ database: "dw", table: "v_events" }],
        },
      },
    ];
    const snap: CatalogSnapshot = {
      snapshotVersion: "0.5",
      serverVersion: "26.11.6.4",
      pulledAt: "2026-12-16T00:00:00Z",
      catalogVersion: versionOf(tables),
      tables,
      dictionaries: [],
    };
    const snapPath = join(work, "catalog.json");
    writeFileSync(snapPath, JSON.stringify(snap), "utf8");

    const catText = captureIo();
    assert.equal(await runCli(["info", "--snapshot", snapPath], catText.io), 0, catText.err.join("\n"));
    const catOut = catText.out.join("\n");
    assert.match(catOut, /views & rmvs:/);
    assert.match(catOut, /dw\.v_events: view/);
    assert.match(catOut, /dw\.rmv_dst: populated by RMV dw\.rmv_hourly \(EVERY 1 HOUR, APPEND\)/);

    const frameText = captureIo();
    assert.equal(await runCli(["info", "dw.rmv_dst", "--snapshot", snapPath], frameText.io), 0, frameText.err.join("\n"));
    assert.match(frameText.out.join("\n"), /sources:\n  dw\.rmv_dst \(MergeTree; populated by RMV dw\.rmv_hourly \(EVERY 1 HOUR, APPEND\)\)/);

    const frameJson = captureIo();
    assert.equal(await runCli(["info", "dw.v_events", "--snapshot", snapPath, "--json"], frameJson.io), 0, frameJson.err.join("\n"));
    const parsed = JSON.parse(frameJson.out.join("\n")) as { readonly sources?: readonly { readonly table: string; readonly viewKind?: string }[] };
    assert.deepEqual(parsed.sources, [{ database: "dw", table: "v_events", engine: "View", isView: true, viewKind: "view" }]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("§4.1, §4.6, L8, L10 [fixture]: pull table-filter helpers parse bare/db.table/glob patterns and build L8 parameterized SQL", () => {
  const pats = parseTablePatterns("events, analytics.metrics, concept__*, *_tmp", "--table");
  assert.deepEqual(pats, [
    { table: "events" },
    { database: "analytics", table: "metrics" },
    { table: "concept__*" },
    { table: "*_tmp" },
  ]);
  assert.equal(globToLikePattern("concept__*"), "concept\\_\\_%");
  assert.equal(globToLikePattern("100%_a\\b*"), "100\\%\\_a\\\\b%");

  const match = compileTableFilter({
    include: parseTablePatterns("concept__*,analytics.metrics", "--table"),
    exclude: parseTablePatterns("*_tmp,analytics.legacy_*", "--exclude"),
  });
  assert.equal(match("default", "concept__codes"), true);
  assert.equal(match("default", "conceptXXcodes"), false);
  assert.equal(match("default", "concept__tmp"), false);
  assert.equal(match("analytics", "metrics"), true);
  assert.equal(match("default", "metrics"), false);
  assert.equal(match("analytics", "legacy_metrics"), false);

  const q = buildPullQueries(["default", "analytics"], {
    include: parseTablePatterns("concept__*,analytics.metrics", "--table"),
    exclude: parseTablePatterns("*_tmp", "--exclude"),
  });
  assert.match(q.tables.sql, /AND \(engine = 'MaterializedView' OR \(/);
  assert.match(q.columns.sql, /name LIKE|table LIKE/);
  assert.ok(!q.tables.sql.includes("concept__"));
  assert.ok(!q.columns.sql.includes("_tmp"));
  assert.ok(q.tables.params.some((p) => p.value === "concept\\_\\_%"));
  assert.ok(q.columns.params.some((p) => p.value === "%\\_tmp"));

  assert.throws(() => parseTablePatterns(" , ", "--table"), /requires at least one/);
  assert.throws(() => parseTablePatterns(".foo", "--exclude"), /Invalid --exclude pattern/);
});

test("§4.1, §4.6, L8 [fixture]: chdf pull --table and --exclude filter local chdb tables, infer qualified DBs, preserve RMV cross-links, and filter overlays", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-pull-"));
  const transport = createChdbTransport();
  const db1 = "cli_526_app";
  const db2 = "cli_526_analytics";
  try {
    await transport.exec(`CREATE DATABASE IF NOT EXISTS ${db1}`);
    await transport.exec(`CREATE DATABASE IF NOT EXISTS ${db2}`);
    await transport.exec(`CREATE TABLE ${db1}.concept__codes (id UInt32, code String) ENGINE = MergeTree ORDER BY id`);
    await transport.exec(`CREATE TABLE ${db1}.concept__tmp (id UInt32) ENGINE = MergeTree ORDER BY id`);
    await transport.exec(`CREATE TABLE ${db1}.conceptXXwrong (id UInt32) ENGINE = MergeTree ORDER BY id`);
    await transport.exec(`CREATE TABLE ${db1}.rmv_dst (id UInt32) ENGINE = MergeTree ORDER BY id`);
    await transport.exec(`CREATE MATERIALIZED VIEW ${db1}.rmv_hidden REFRESH EVERY 1 HOUR OFFSET 5 MINUTE TO ${db1}.rmv_dst EMPTY AS SELECT id FROM ${db1}.concept__codes`);
    await transport.exec(`CREATE TABLE ${db2}.metrics (id UInt32, tag LowCardinality(String)) ENGINE = MergeTree ORDER BY id`);
    await transport.exec(`CREATE TABLE ${db2}.metrics_tmp (id UInt32) ENGINE = MergeTree ORDER BY id`);
    await transport.exec(`INSERT INTO ${db1}.concept__codes VALUES (1, 'ok')`);

    const overlayPath = join(work, "overlay.json");
    writeFileSync(
      overlayPath,
      JSON.stringify({
        annotations: [
          { database: db1, table: "concept__codes", roles: { dimensions: [["code", { values: ["ok", "skip"] }]] } },
          { database: db1, table: "concept__tmp", roles: { dimensions: [["id", { values: ["1"] }]] } },
        ],
      }),
      "utf8",
    );

    const out1 = join(work, "snap1.json");
    const types1 = join(work, "types1.d.ts");
    const io1 = captureIo();
    const rc1 = await runCli(
      ["pull", "--local", "--db", db1, "--table", "concept__*,rmv_dst", "--exclude", "*_tmp", "--overlay", overlayPath, "--profile", "--out", out1, "--types", types1],
      io1.io,
    );
    assert.equal(rc1, 0, io1.err.join("\n"));
    const snap1 = JSON.parse(readFileSync(out1, "utf8")) as CatalogSnapshot;
    assert.deepEqual(
      snap1.tables.map((tb) => tb.table).sort(),
      ["concept__codes", "rmv_dst"],
    );
    // Excluded RMV still cross-links rmvSourceView onto included target rmv_dst.
    const dst = snap1.tables.find((tb) => tb.table === "rmv_dst")!;
    assert.deepEqual(dst.rmvSourceView, {
      database: db1,
      view: "rmv_hidden",
      cadence: "EVERY 1 HOUR OFFSET 5 MINUTE",
      sources: [{ database: db1, table: "concept__codes" }],
    });
    assert.ok((snap1.observations?.length ?? 0) > 0);
    catalog(snap1);

    // Qualified db.table patterns infer databases cleanly even without --db.
    const out2 = join(work, "snap2.json");
    const io2 = captureIo();
    const rc2 = await runCli(
      ["pull", "--local", "--table", `${db2}.metrics*,${db1}.concept__codes`, "--exclude", "*_tmp", "--out", out2],
      io2.io,
    );
    assert.equal(rc2, 0, io2.err.join("\n"));
    const snap2 = JSON.parse(readFileSync(out2, "utf8")) as CatalogSnapshot;
    assert.deepEqual(
      snap2.tables.map((tb) => `${tb.database}.${tb.table}`).sort(),
      [`${db2}.metrics`, `${db1}.concept__codes`],
    );

    // Invalid combinations reject cleanly with E-TYPE.
    const badIo = captureIo();
    const rcBad = await runCli(["pull", "--file", join(work, "x.parquet"), "--exclude", "foo"], badIo.io);
    assert.equal(rcBad, 1);
    assert.match(badIo.err.join("\n"), /E-TYPE.*--exclude applies to server\/local pulls, not --file/);
  } finally {
    await transport.exec(`DROP DATABASE IF EXISTS ${db1}`);
    await transport.exec(`DROP DATABASE IF EXISTS ${db2}`);
    await transport.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test("§4.6 [fixture]: chdf pull --profile executes bounded concurrent table observations (<= 4 in-flight) in deterministic catalog order", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-prof-"));
  const encVarUint = (n: number): Buffer => {
    const out: number[] = [];
    let v = n;
    do { out.push((v & 0x7f) | (v >= 0x80 ? 0x80 : 0)); v >>>= 7; } while (v > 0);
    return Buffer.from(out);
  };
  const encStr = (s: string): Buffer => {
    const b = Buffer.from(s, "utf8");
    return Buffer.concat([encVarUint(b.length), b]);
  };
  const encU64 = (n: bigint): Buffer => {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(n, 0);
    return b;
  };
  const rowBinaryStr = (cols: readonly string[], rows: readonly Record<string, string>[]): Buffer => {
    const parts: Buffer[] = [Buffer.from([cols.length])];
    for (const c of cols) parts.push(encStr(c));
    for (const _ of cols) parts.push(encStr("String"));
    for (const row of rows) for (const c of cols) parts.push(encStr(row[c] ?? ""));
    return Buffer.concat(parts);
  };
  const rowBinaryObserve = (distinctCount: number): Buffer => {
    const vals = Array.from({ length: distinctCount }, (_, i) => `v_${i}`);
    return Buffer.concat([
      Buffer.from([4]),
      encStr("_chdf_rows"), encStr("_chdf_null_0"), encStr("_chdf_dist_0"), encStr("_chdf_vals_0"),
      encStr("UInt64"), encStr("UInt64"), encStr("UInt64"), encStr("Array(String)"),
      encU64(BigInt(distinctCount)), encU64(0n), encU64(BigInt(distinctCount)),
      encVarUint(vals.length),
      ...vals.map((v) => encStr(v)),
    ]);
  };

  const tableNames = Array.from({ length: 10 }, (_, i) => `t${String(i).padStart(2, "0")}`);
  let inFlight = 0;
  let maxInFlight = 0;

  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const sql = Buffer.concat(chunks).toString("utf8");
      const send = (buf: Buffer) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(buf);
      };
      if (/system\.settings/.test(sql) || /system\.functions/.test(sql) || /system\.aggregate_function_combinators/.test(sql)) {
        res.writeHead(403, { "x-clickhouse-exception-code": "497" });
        res.end("Code: 497. DB::Exception: restricted_user: Not enough privileges.");
        return;
      }
      if (/SELECT version\(\)/.test(sql)) return send(rowBinaryStr(["v"], [{ v: "26.11.0.0" }]));
      if (/FROM system\.tables/.test(sql)) {
        return send(
          rowBinaryStr(
            ["database", "name", "engine", "comment", "sorting_key", "primary_key", "partition_key", "sampling_key", "rows", "bytes", "definition"],
            tableNames.map((name) => ({
              database: "shop",
              name,
              engine: "MergeTree",
              comment: "",
              sorting_key: "tag",
              primary_key: "tag",
              partition_key: "",
              sampling_key: "",
              rows: "10",
              bytes: "100",
              definition: `CREATE TABLE shop.${name} (\`tag\` String) ENGINE = MergeTree ORDER BY tag`,
            })),
          ),
        );
      }
      if (/FROM system\.columns/.test(sql)) {
        return send(
          rowBinaryStr(
            ["database", "table", "name", "ordinal", "type", "comment", "default_kind", "sorting", "primary", "partition", "sampling", "compressed"],
            tableNames.map((name) => ({
              database: "shop",
              table: name,
              name: "tag",
              ordinal: "1",
              type: "String",
              comment: "",
              default_kind: "",
              sorting: "1",
              primary: "1",
              partition: "0",
              sampling: "0",
              compressed: "10",
            })),
          ),
        );
      }
      const obsMatch = /`shop`\.`([^`]+)`/.exec(sql);
      if (obsMatch && /_chdf_rows/.test(sql)) {
        const tbl = obsMatch[1]!;
        const idx = tableNames.indexOf(tbl);
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        setTimeout(() => {
          inFlight--;
          if (tbl === "t09") {
            res.writeHead(403, { "x-clickhouse-exception-code": "497" });
            res.end("Code: 497. DB::Exception: restricted_user: Not enough privileges.");
            return;
          }
          send(rowBinaryObserve(idx + 1));
        }, 30);
        return;
      }
      send(rowBinaryStr(["v"], []));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    const outPath = join(work, "catalog.json");
    const io = captureIo();
    const rc = await runCli(["pull", "--url", `http://127.0.0.1:${port}`, "--db", "shop", "--profile", "--out", outPath], io.io);
    assert.equal(rc, 0, io.err.join("\n"));
    assert.ok(maxInFlight > 1 && maxInFlight <= 4, `expected 1 < maxInFlight <= 4, got ${maxInFlight}`);
    const snap = JSON.parse(readFileSync(outPath, "utf8")) as CatalogSnapshot;
    assert.deepEqual(
      snap.observations?.map((o) => [o.table, o.distinct?.count]),
      tableNames.slice(0, 9).map((t, i) => [t, String(i + 1)]),
    );
    assert.match(io.err.join("\n"), /could not profile shop\.t09 \(ACCESS_DENIED 497\)/);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(work, { recursive: true, force: true });
  }
});

test("issue #535: chdf seal CLI supports --types/--type-name/--contracts/--no-docs, --sign-ed25519-env, and comma-separated multi-target --target", async () => {
  const { verifyManifestSignatureAsync } = await import("../src/sealed.ts");
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-535-"));
  const prevEnv = process.env["CHDF_TEST_ED25519_KEY"];
  try {
    const qFile = join(work, "queries.mjs");
    const indexPath = join(ROOT, "src/index.ts");
    writeFileSync(
      qFile,
      [
        `import { count, t, tableRef } from ${JSON.stringify(indexPath)};`,
        `const orders = tableRef("shop", "orders", { sym: t.String, qty: t.Int64 });`,
        `export const queries = {`,
        `  bySym: orders.groupBy("sym").agg((r) => ({ rows: count(), totalQty: r.qty.sum() })),`,
        `};`,
      ].join("\n"),
      "utf8",
    );

    const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
    const pemPriv = `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`;
    process.env["CHDF_TEST_ED25519_KEY"] = pemPriv;

    const outDir = join(work, "out");
    const typesOut = join(work, "types", "sealed.d.ts");
    const io = captureIo();
    const rc = await runCli(
      [
        "seal",
        qFile,
        "--target",
        "endpoints,mv",
        "--mv-db",
        "rollups",
        "--out",
        outDir,
        "--types",
        typesOut,
        "--type-name",
        "ShopSealed",
        "--contracts",
        "@chdf/chdf",
        "--no-docs",
        "--sign-ed25519-env",
        "CHDF_TEST_ED25519_KEY",
        "--sign-key-id",
        "cli-ed1",
      ],
      io.io,
    );
    assert.equal(rc, 0, io.err.join("\n"));

    // Primary manifest stays endpoints (never clobbered by mv), per-target manifests & signatures exist, and merged artifacts written.
    const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")) as { target: string };
    const epManifest = JSON.parse(readFileSync(join(outDir, "manifest.endpoints.json"), "utf8")) as { target: string };
    const mvManifest = JSON.parse(readFileSync(join(outDir, "manifest.mv.json"), "utf8")) as { target: string };
    assert.equal(manifest.target, "endpoints");
    assert.equal(epManifest.target, "endpoints");
    assert.equal(mvManifest.target, "direct");
    assert.ok(existsSync(join(outDir, "endpoints.json")));
    assert.ok(existsSync(join(outDir, "mv.sql")));
    assert.ok(existsSync(join(outDir, "mv-reads.sql")));
    assert.ok(existsSync(join(outDir, "mv-catalog.json")));

    const sig = JSON.parse(readFileSync(join(outDir, "manifest.sig"), "utf8"));
    const mvSig = JSON.parse(readFileSync(join(outDir, "manifest.mv.sig"), "utf8"));
    assert.equal(sig.alg, "ed25519");
    assert.equal(sig.keyId, "cli-ed1");
    assert.equal(await verifyManifestSignatureAsync(manifest as never, sig, { publicKey: kp.publicKey, keyId: "cli-ed1" }), true);
    assert.equal(await verifyManifestSignatureAsync(mvManifest as never, mvSig, { publicKey: kp.publicKey, keyId: "cli-ed1" }), true);

    const dtsText = readFileSync(typesOut, "utf8");
    assert.match(dtsText, /export type ShopSealed =/);
    assert.match(dtsText, /from "@chdf\/chdf"/);
    assert.ok(!dtsText.includes("/**"));

    // Flag conflicts reject cleanly with non-zero exit code.
    const badIo = captureIo();
    const badRc = await runCli(
      ["seal", qFile, "--target", "endpoints", "--sign-ed25519-env", "CHDF_TEST_ED25519_KEY", "--sign-algorithm", "hmac-sha256"],
      badIo.io,
    );
    assert.notEqual(badRc, 0);
  } finally {
    if (prevEnv === undefined) delete process.env["CHDF_TEST_ED25519_KEY"];
    else process.env["CHDF_TEST_ED25519_KEY"] = prevEnv;
    rmSync(work, { recursive: true, force: true });
  }
});

test("L8, L10 [fixture]: (§3.2, §4.6) CLI diff, pull --check/--types-dir, explain, consistent --json + error envelopes, Int64/leading-zero params, unbounded CSV/NDJSON run, and unopened info cols (#538)", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-538-"));
  try {
    // 1. parseParamEntries preserves >53-bit Int64 as BigInt, leading-zero strings, and respects target param types
    const parsedUntyped = parseParamEntries([
      "big=9007199254740993",
      "negBig=-9007199254740995",
      "zip=02139",
      "small=42",
      "ratio=3.14",
      "flag=true",
    ]);
    assert.equal(parsedUntyped["big"], 9007199254740993n);
    assert.equal(parsedUntyped["negBig"], -9007199254740995n);
    assert.equal(parsedUntyped["zip"], "02139");
    assert.equal(parsedUntyped["small"], 42);
    assert.equal(parsedUntyped["ratio"], 3.14);
    assert.equal(parsedUntyped["flag"], true);

    const parsedTyped = parseParamEntries(
      ["id=42", "code=42", "zip=02139", "bigIds=[9007199254740993,9007199254740994]"],
      [
        { name: "id" as never, type: "Int64" as never, required: true, many: false },
        { name: "code" as never, type: "String" as never, required: true, many: false },
        { name: "zip" as never, type: "String" as never, required: true, many: false },
        { name: "bigIds" as never, type: "Array(Int64)" as never, required: true, many: true },
      ],
    );
    assert.equal(parsedTyped["id"], 42n);
    assert.equal(parsedTyped["code"], "42");
    assert.equal(parsedTyped["zip"], "02139");
    assert.deepEqual(parsedTyped["bigIds"], [9007199254740993n, 9007199254740994n]);

    // 2. formatCatalogInfoText prints "-" (never "undefined") for unopened tables
    const infoTxt = formatCatalogInfoText(
      {
        tables: [
          { database: "big", table: "unopened", engine: "MergeTree", sortingKey: ["id"], opened: false },
          { database: "big", table: "opened", engine: "MergeTree", sortingKey: ["id"], columns: 4, opened: true },
        ],
        dictionaries: [],
        text: "",
      },
      0,
    );
    assert.ok(!infoTxt.includes("undefined"), `unexpected "undefined" in:\n${infoTxt}`);
    assert.match(infoTxt, /big\.unopened\s+MergeTree\s+-\s+id/);

    // 3. Consistent --json across init, guide, doctor, seal + JSON stderr error envelope
    const initDir = join(work, "init-json");
    const initIo = captureIo();
    assert.equal(await runCli(["init", "--dir", initDir, "--dry-run", "--json"], initIo.io), 0, initIo.err.join("\n"));
    const initJson = JSON.parse(initIo.out.join("\n"));
    assert.equal(initJson.ok, true);
    assert.equal(initJson.dryRun, true);
    assert.ok(Array.isArray(initJson.files) && initJson.files.length >= 3);

    const guideIo = captureIo();
    assert.equal(await runCli(["guide", "--search", "asof", "--json"], guideIo.io), 0, guideIo.err.join("\n"));
    const guideJson = JSON.parse(guideIo.out.join("\n"));
    assert.equal(guideJson.query, "asof");
    assert.ok(Array.isArray(guideJson.matches) && guideJson.matches.length > 0);

    const docIo = captureIo();
    assert.equal(await runCli(["doctor", "--local", "--json"], docIo.io), 0, docIo.err.join("\n"));
    const docJson = JSON.parse(docIo.out.join("\n"));
    assert.ok(typeof docJson.capabilities?.serverVersion === "string");
    assert.ok(typeof docJson.text === "string");

    const errIo = captureIo();
    assert.equal(await runCli(["unknown-cmd", "--json"], errIo.io), 1);
    const errJson = JSON.parse(errIo.err.join("\n"));
    assert.equal(errJson.ok, false);
    assert.equal(errJson.error.code, "E-TYPE");

    // 4. chdf diff <a.json> <b.json> (identical, non-breaking vs --fail-on-diff, breaking, --json)
    const csvA = join(work, "a.csv");
    const csvB = join(work, "b.csv");
    const csvC = join(work, "c.csv");
    writeFileSync(csvA, "id,name\n1,alice\n2,bob\n", "utf8");
    writeFileSync(csvB, "id,name,extra\n1,alice,x\n2,bob,y\n", "utf8");
    writeFileSync(csvC, "id\n1\n2\n", "utf8");

    const snapAPath = join(work, "snap-a.json");
    const snapBPath = join(work, "snap-b.json");
    const snapCPath = join(work, "snap-c.json");
    const typesDir = join(work, "types-dir");

    const pullAIo = captureIo();
    assert.equal(
      await runCli(["pull", "--file", csvA, "--table", "users", "--out", snapAPath, "--types-dir", typesDir, "--json"], pullAIo.io),
      0,
      pullAIo.err.join("\n"),
    );
    const pullAJson = JSON.parse(pullAIo.out.join("\n"));
    assert.equal(pullAJson.ok, true);
    assert.ok(existsSync(join(typesDir, "local.d.ts")));
    assert.ok(existsSync(join(typesDir, "index.d.ts")));

    // pull --check: matching -> exit 0; drifted -> exit 1 without overwriting baseline!
    const baselineContent = readFileSync(snapAPath, "utf8");
    const checkOkIo = captureIo();
    assert.equal(
      await runCli(["pull", "--file", csvA, "--table", "users", "--out", snapAPath, "--check", "--json"], checkOkIo.io),
      0,
      checkOkIo.err.join("\n"),
    );
    assert.equal(JSON.parse(checkOkIo.out.join("\n")).ok, true);

    const checkDriftIo = captureIo();
    assert.equal(
      await runCli(["pull", "--file", csvB, "--table", "users", "--out", snapAPath, "--check", "--json"], checkDriftIo.io),
      1,
    );
    const checkDriftJson = JSON.parse(checkDriftIo.out.join("\n"));
    assert.equal(checkDriftJson.ok, false);
    assert.equal(checkDriftJson.diff.hasDiff, true);
    assert.equal(readFileSync(snapAPath, "utf8"), baselineContent, "pull --check must never overwrite --out");

    // Pull snapB and snapC for diff tests
    assert.equal(await runCli(["pull", "--file", csvB, "--table", "users", "--out", snapBPath], captureIo().io), 0);
    assert.equal(await runCli(["pull", "--file", csvC, "--table", "users", "--out", snapCPath], captureIo().io), 0);

    // Non-breaking additive diff: exit 0 normally, exit 1 with --fail-on-diff
    const diffAddIo = captureIo();
    assert.equal(await runCli(["diff", snapAPath, snapBPath, "--json"], diffAddIo.io), 0);
    const diffAddJson = JSON.parse(diffAddIo.out.join("\n"));
    assert.equal(diffAddJson.hasDiff, true);
    assert.equal(diffAddJson.hasBreaking, false);

    const diffFailIo = captureIo();
    assert.equal(await runCli(["diff", snapAPath, snapBPath, "--fail-on-diff"], diffFailIo.io), 1);

    // Breaking diff (removed column `name`): exit 1
    const diffBreakIo = captureIo();
    assert.equal(await runCli(["diff", snapAPath, snapCPath, "--json"], diffBreakIo.io), 1);
    assert.equal(JSON.parse(diffBreakIo.out.join("\n")).hasBreaking, true);

    // 5. chdf run --csv / --ndjson returns all >20 rows when --limit is omitted, respects explicit --limit, and binds Int64/leading-zero params
    const bigCsv = join(work, "big.csv");
    const csvRows = ["id,zip"];
    for (let i = 1; i <= 25; i++) csvRows.push(`${i},02139`);
    writeFileSync(bigCsv, `${csvRows.join("\n")}\n`, "utf8");

    const qMod = join(work, "q538.mjs");
    const indexPath = join(ROOT, "src/index.ts");
    writeFileSync(
      qMod,
      [
        `import { param, t, tableRef } from ${JSON.stringify(indexPath)};`,
        `export const allRows = (f) => f;`,
        `export const byParams = tableRef("shop", "orders", { id: t.Int64, zip: t.String }).filter((r) => r.id.eq(param("id")).and(r.zip.eq(param("zip"))));`,
      ].join("\n"),
      "utf8",
    );

    const runCsvIo = captureIo();
    assert.equal(await runCli(["run", qMod, "allRows", "--file", bigCsv, "--csv"], runCsvIo.io), 0, runCsvIo.err.join("\n"));
    const csvOutLines = runCsvIo.out.join("\n").trim().split(/\r?\n/);
    assert.equal(csvOutLines.length, 26, "CSV output without --limit must include header + all 25 rows (not capped at 20)");

    const runNdjsonIo = captureIo();
    assert.equal(await runCli(["run", qMod, "allRows", "--file", bigCsv, "--ndjson"], runNdjsonIo.io), 0, runNdjsonIo.err.join("\n"));
    assert.equal(runNdjsonIo.out.join("\n").trim().split(/\r?\n/).length, 25, "NDJSON without --limit must emit all 25 rows");

    const runCsvLimitedIo = captureIo();
    assert.equal(await runCli(["run", qMod, "allRows", "--file", bigCsv, "--csv", "--limit", "5"], runCsvLimitedIo.io), 0, runCsvLimitedIo.err.join("\n"));
    assert.equal(runCsvLimitedIo.out.join("\n").trim().split(/\r?\n/).length, 6, "explicit --limit 5 must cap CSV to header + 5 rows");

    const runParamIo = captureIo();
    assert.equal(
      await runCli(["run", qMod, "byParams", "--sql", "--json", "--param", "id=9007199254740993", "--param", "zip=02139"], runParamIo.io),
      0,
      runParamIo.err.join("\n"),
    );
    const runParamJson = JSON.parse(runParamIo.out.join("\n"));
    assert.equal(runParamJson.params.find((p: any) => p.name === "id")?.value, "9007199254740993");
    assert.equal(runParamJson.params.find((p: any) => p.name === "zip")?.value, "02139");

    // 6. chdf seal --json
    const sealMod = join(work, "seal538.mjs");
    writeFileSync(
      sealMod,
      [
        `import { param, t, tableRef } from ${JSON.stringify(indexPath)};`,
        `export const byParams = tableRef("shop", "orders", { id: t.Int64, zip: t.String }).filter((r) => r.id.eq(param("id")).and(r.zip.eq(param("zip"))));`,
      ].join("\n"),
      "utf8",
    );
    const sealOut = join(work, "sealed-json");
    const sealIo = captureIo();
    assert.equal(await runCli(["seal", sealMod, "--target", "endpoints", "--out", sealOut, "--json"], sealIo.io), 0, sealIo.err.join("\n"));
    const sealJson = JSON.parse(sealIo.out.join("\n"));
    assert.equal(sealJson.ok, true);
    assert.deepEqual(sealJson.targets, ["endpoints"]);
    assert.ok(sealJson.files.some((f: string) => f.endsWith("manifest.json")));

    // 7. chdf explain (plan, pipeline, ast, syntax, estimate, --json, and invalid --indexes combo)
    const expPlanIo = captureIo();
    assert.equal(await runCli(["explain", qMod, "allRows", "--file", bigCsv, "--json"], expPlanIo.io), 0, expPlanIo.err.join("\n"));
    const expPlanJson = JSON.parse(expPlanIo.out.join("\n"));
    assert.equal(expPlanJson.mode, "plan");
    assert.ok(expPlanJson.output.length > 0);

    const expPipeIo = captureIo();
    assert.equal(await runCli(["explain", qMod, "allRows", "--file", bigCsv, "--mode", "pipeline", "--json"], expPipeIo.io), 0, expPipeIo.err.join("\n"));
    assert.equal(JSON.parse(expPipeIo.out.join("\n")).mode, "pipeline");

    const expSyntaxIo = captureIo();
    assert.equal(await runCli(["explain", qMod, "allRows", "--file", bigCsv, "--mode", "syntax"], expSyntaxIo.io), 0, expSyntaxIo.err.join("\n"));
    assert.match(expSyntaxIo.out.join("\n"), /SELECT/i);

    const expBadIo = captureIo();
    assert.equal(await runCli(["explain", qMod, "allRows", "--file", bigCsv, "--mode", "ast", "--indexes", "--json"], expBadIo.io), 1);
    assert.equal(JSON.parse(expBadIo.err.join("\n")).error.code, "E-TYPE");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("decision 0185 (#579) [fixture]: CLI auto-discovers ./catalog.json, honors CHDF_SNAPSHOT & CHDF_DATABASE, unifies pull --type-name to Chdf, exempts run --json from 20-row limit, and supports short flags", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-579-"));
  const origCwd = process.cwd();
  const prevSnap = process.env["CHDF_SNAPSHOT"];
  const prevDb = process.env["CHDF_DATABASE"];
  const prevUrl = process.env["CHDF_URL"];
  try {
    delete process.env["CHDF_SNAPSHOT"];
    delete process.env["CHDF_DATABASE"];
    delete process.env["CHDF_URL"];

    // 1. 25-row CSV fixture for --json no-truncation + short flags + unified pull --type-name
    const bigCsv = join(work, "big.csv");
    const rows = ["id,zip"];
    for (let i = 1; i <= 25; i++) rows.push(`${i},02139`);
    writeFileSync(bigCsv, `${rows.join("\n")}\n`, "utf8");

    const indexPath = join(ROOT, "src/index.ts");
    const qMod = join(work, "q579.mjs");
    writeFileSync(
      qMod,
      [
        `import { param, t, tableRef } from ${JSON.stringify(indexPath)};`,
        `export const allRows = (f) => f;`,
        `export const byParams = tableRef("shop", "orders", { id: t.Int64, zip: t.String }).filter((r) => r.id.eq(param("id")).and(r.zip.eq(param("zip"))));`,
      ].join("\n"),
      "utf8",
    );

    // chdf run --json / -j returns ALL 25 rows when --limit is omitted, and respects --limit / -n when given
    const runJsonAll = captureIo();
    assert.equal(await runCli(["run", qMod, "allRows", "-f", bigCsv, "-j"], runJsonAll.io), 0, runJsonAll.err.join("\n"));
    assert.equal(JSON.parse(runJsonAll.out.join("\n")).length, 25, "chdf run --json without --limit must return all 25 rows");

    const runJsonLim = captureIo();
    assert.equal(await runCli(["run", qMod, "allRows", "-f", bigCsv, "-j", "-n", "5"], runJsonLim.io), 0, runJsonLim.err.join("\n"));
    assert.equal(JSON.parse(runJsonLim.out.join("\n")).length, 5, "chdf run -j -n 5 must cap at 5 rows");

    // Short flags -p (repeatable), -j, -f, -n, -o work across subcommands
    const runShortParam = captureIo();
    assert.equal(
      await runCli(["run", qMod, "byParams", "--sql", "-j", "-p", "id=9007199254740993", "-p", "zip=02139"], runShortParam.io),
      0,
      runShortParam.err.join("\n"),
    );
    const paramPayload = JSON.parse(runShortParam.out.join("\n"));
    assert.equal(paramPayload.params.find((p: any) => p.name === "id")?.value, "9007199254740993");
    assert.equal(paramPayload.params.find((p: any) => p.name === "zip")?.value, "02139");

    const headShort = captureIo();
    assert.equal(await runCli(["head", "-f", bigCsv, "-n", "3", "-j"], headShort.io), 0, headShort.err.join("\n"));
    assert.equal(JSON.parse(headShort.out.join("\n")).length, 3);

    // Unknown short flags, clustered short flags, disallowed short flags, and missing short flag values are rejected strictly
    const badShort = captureIo();
    assert.equal(await runCli(["run", qMod, "-z", "-j"], badShort.io), 1);
    assert.equal(JSON.parse(badShort.err.join("\n")).error.code, "E-TYPE", "-j must emit JSON error envelope for unknown short flag");

    const badCluster = captureIo();
    assert.equal(await runCli(["run", qMod, "-jf", bigCsv], badCluster.io), 1);
    assert.match(badCluster.err.join("\n"), /E-TYPE.*-jf/);

    const badMissingVal = captureIo();
    assert.equal(await runCli(["run", qMod, "-n", "-j"], badMissingVal.io), 1);
    assert.match(badMissingVal.err.join("\n"), /E-TYPE.*--limit requires a value/);

    const badSubcmdFlag = captureIo();
    assert.equal(await runCli(["check", qMod, "-f", bigCsv], badSubcmdFlag.io), 1);
    assert.match(badSubcmdFlag.err.join("\n"), /E-TYPE.*--file/);

    // 2. Unified default --type-name "Chdf" on chdf pull + identifier validation + CHDF_DATABASE on pull --file
    const pulledSnap = join(work, "pulled.json");
    const pulledDts = join(work, "pulled.d.ts");
    process.env["CHDF_DATABASE"] = "warehouse";
    const pullIo = captureIo();
    assert.equal(
      await runCli(["pull", "-f", bigCsv, "-o", pulledSnap, "--types", pulledDts, "-j"], pullIo.io),
      0,
      pullIo.err.join("\n"),
    );
    delete process.env["CHDF_DATABASE"];
    assert.match(readFileSync(pulledDts, "utf8"), /export type Chdf =/, "chdf pull --types must default to type name Chdf");
    const pulledObj = JSON.parse(readFileSync(pulledSnap, "utf8")) as CatalogSnapshot;
    assert.equal(pulledObj.tables[0]?.database, "warehouse", "chdf pull --file must honor CHDF_DATABASE");

    const badPullType = captureIo();
    assert.equal(
      await runCli(["pull", "-f", bigCsv, "-o", join(work, "bad.json"), "--type-name", "bad-name"], badPullType.io),
      1,
    );
    assert.match(badPullType.err.join("\n"), /E-TYPE.*--type-name/);

    // 3. Auto-discover ./catalog.json + CHDF_SNAPSHOT + CHDF_DATABASE across info, check, seal, and run --sql
    const projectDir = join(work, "proj");
    const otherDir = join(work, "other");
    const multiDbSnap = snapshotOf({
      serverVersion: "26.8.1",
      pulledAt: "2026-10-05T00:00:00Z",
      tables: [
        {
          database: "analytics",
          name: "metrics",
          engine: "MergeTree",
          sorting_key: "ts",
          primary_key: "ts",
          partition_key: "",
          sampling_key: "",
          definition: "",
        },
        {
          database: "warehouse",
          name: "metrics",
          engine: "MergeTree",
          sorting_key: "id",
          primary_key: "id",
          partition_key: "",
          sampling_key: "",
          definition: "",
        },
      ],
      columns: [
        { database: "analytics", table: "metrics", name: "ts", ordinal: "1", type: "DateTime('UTC')", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0" },
        { database: "analytics", table: "metrics", name: "val", ordinal: "2", type: "Float64", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
        { database: "warehouse", table: "metrics", name: "id", ordinal: "1", type: "UInt64", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0" },
        { database: "warehouse", table: "metrics", name: "score", ordinal: "2", type: "Int32", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
      ],
      stats: false,
    });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    const autoSnapPath = join(projectDir, "catalog.json");
    writeFileSync(autoSnapPath, `${JSON.stringify(multiDbSnap, null, 2)}\n`, "utf8");

    const factoryMod = join(projectDir, "factory.mjs");
    writeFileSync(
      factoryMod,
      `export const topMetrics = (c) => c.db.analytics.metrics.select("ts", "val").limit(5);\n`,
      "utf8",
    );

    process.chdir(projectDir);

    // Zero-flag info auto-discovers ./catalog.json
    const autoInfo = captureIo();
    assert.equal(await runCli(["info", "-j"], autoInfo.io), 0, autoInfo.err.join("\n"));
    assert.equal(JSON.parse(autoInfo.out.join("\n")).tables.length, 2);

    // CHDF_DATABASE disambiguates unqualified table lookup in info
    process.env["CHDF_DATABASE"] = "warehouse";
    const dbInfo = captureIo();
    assert.equal(await runCli(["info", "metrics", "-j"], dbInfo.io), 0, dbInfo.err.join("\n"));
    const dbInfoJson = JSON.parse(dbInfo.out.join("\n"));
    assert.deepEqual(
      dbInfoJson.fields.map((c: any) => c.name),
      ["id", "score"],
    );
    delete process.env["CHDF_DATABASE"];

    // Explicit -f is NOT hijacked by ./catalog.json
    const fileInfo = captureIo();
    assert.equal(await runCli(["info", "-f", bigCsv, "-j"], fileInfo.io), 0, fileInfo.err.join("\n"));
    assert.deepEqual(
      JSON.parse(fileInfo.out.join("\n")).fields.map((c: any) => c.name),
      ["id", "zip"],
    );

    // check, seal, and run --sql auto-discover ./catalog.json for factory query modules
    const autoCheck = captureIo();
    assert.equal(await runCli(["check", factoryMod, "-j"], autoCheck.io), 0, autoCheck.err.join("\n"));
    assert.equal(JSON.parse(autoCheck.out.join("\n")).ok, 1);

    const autoSealOut = join(work, "sealed-auto");
    const autoSeal = captureIo();
    assert.equal(
      await runCli(["seal", factoryMod, "--target", "endpoints", "-o", autoSealOut, "-j"], autoSeal.io),
      0,
      autoSeal.err.join("\n"),
    );
    assert.equal(JSON.parse(autoSeal.out.join("\n")).catalogVersion, multiDbSnap.catalogVersion);

    const autoRunSql = captureIo();
    assert.equal(await runCli(["run", factoryMod, "--sql"], autoRunSql.io), 0, autoRunSql.err.join("\n"));
    assert.match(autoRunSql.out.join("\n"), /FROM `analytics`\.`metrics`/);

    // CHDF_SNAPSHOT works from a directory with NO ./catalog.json
    process.chdir(otherDir);
    process.env["CHDF_SNAPSHOT"] = autoSnapPath;

    const envInfo = captureIo();
    assert.equal(await runCli(["info", "-j"], envInfo.io), 0, envInfo.err.join("\n"));
    assert.equal(JSON.parse(envInfo.out.join("\n")).tables.length, 2);

    const envCheck = captureIo();
    assert.equal(await runCli(["check", factoryMod, "-j"], envCheck.io), 0, envCheck.err.join("\n"));
    assert.equal(JSON.parse(envCheck.out.join("\n")).ok, 1);

    const envRunSql = captureIo();
    assert.equal(await runCli(["run", factoryMod, "--sql"], envRunSql.io), 0, envRunSql.err.join("\n"));
    assert.match(envRunSql.out.join("\n"), /FROM `analytics`\.`metrics`/);
  } finally {
    process.chdir(origCwd);
    if (prevSnap === undefined) delete process.env["CHDF_SNAPSHOT"];
    else process.env["CHDF_SNAPSHOT"] = prevSnap;
    if (prevDb === undefined) delete process.env["CHDF_DATABASE"];
    else process.env["CHDF_DATABASE"] = prevDb;
    if (prevUrl === undefined) delete process.env["CHDF_URL"];
    else process.env["CHDF_URL"] = prevUrl;
    rmSync(work, { recursive: true, force: true });
  }
});

test("L8, L10, L11 [fixture]: chdf seal writes endpoints.sig for --sign-key-env and --sign-ed25519-env across single-target and multi-target builds (#616)", async () => {
  const { createSealedHandler, verifyManifestSignature, verifyManifestSignatureAsync } = await import("../src/sealed.ts");
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-616-"));
  const prevHmac = process.env["CHDF_TEST_616_HMAC"];
  const prevEd = process.env["CHDF_TEST_616_ED"];
  try {
    const indexUrl = new URL("../src/index.ts", import.meta.url).href;
    const qFile = join(work, "queries.ts");
    writeFileSync(
      qFile,
      [
        `import { tableRef, t, param, count } from ${JSON.stringify(indexUrl)};`,
        `const docs = tableRef("app", "docs", { id: t.UInt32, format: t.String });`,
        `export const byFormat = docs.filter((r) => r.format.eq(param("format"))).select("id", "format");`,
        `export const totals = docs.groupBy("format").agg(() => ({ n: count() }));`,
      ].join("\n"),
      "utf8",
    );

    process.env["CHDF_TEST_616_HMAC"] = "cli-616-hmac-secret";
    const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
    process.env["CHDF_TEST_616_ED"] = `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`;

    // 1. Single-target --target endpoints --sign-key-env writes both manifest.sig and endpoints.sig, and endpoints.sig verifies in createSealedHandler.
    const hmacSingleDir = join(work, "hmac-single");
    const io1 = captureIo();
    assert.equal(
      await runCli(
        ["seal", qFile, "--target", "endpoints", "--out", hmacSingleDir, "--sign-key-env", "CHDF_TEST_616_HMAC", "--sign-key-id", "hk1", "--json"],
        io1.io,
      ),
      0,
      io1.err.join("\n"),
    );
    const json1 = JSON.parse(io1.out.join("\n")) as { files: string[] };
    assert.ok(json1.files.some((p) => p.endsWith("endpoints.sig")));
    const epJson1 = readFileSync(join(hmacSingleDir, "endpoints.json"), "utf8");
    const epSig1 = readFileSync(join(hmacSingleDir, "endpoints.sig"), "utf8");
    const manSig1 = readFileSync(join(hmacSingleDir, "manifest.sig"), "utf8");
    assert.notEqual(epSig1, manSig1, "endpoints.sig signs chdf-endpoints-v1, distinct from manifest.sig");
    assert.equal(verifyManifestSignature(JSON.parse(epJson1), epSig1, { key: "cli-616-hmac-secret", keyId: "hk1" }), true);
    const h1 = createSealedHandler(epJson1, {
      url: "https://ch.invalid",
      signature: epSig1,
      verifyKey: "cli-616-hmac-secret",
      keyId: "hk1",
      fetch: (async () => new Response(new Uint8Array([0]), { status: 200 })) as typeof globalThis.fetch,
    });
    const epRoute1 = (JSON.parse(epJson1) as { alias: string; route: string }[]).find((e) => e.alias === "byFormat")!.route;
    assert.equal((await h1(new Request(`https://gw.example${epRoute1}?format=pdf`))).status, 200);

    // 2. Multi-target --target handlers,endpoints --sign-key-env writes endpoints.sig even when endpoints is not first target.
    const hmacMultiDir = join(work, "hmac-multi");
    const io2 = captureIo();
    assert.equal(
      await runCli(
        ["seal", qFile, "--target", "handlers,endpoints", "--out", hmacMultiDir, "--sign-key-env", "CHDF_TEST_616_HMAC", "--sign-key-id", "hk2"],
        io2.io,
      ),
      0,
      io2.err.join("\n"),
    );
    assert.ok(existsSync(join(hmacMultiDir, "endpoints.sig")));
    const epJson2 = readFileSync(join(hmacMultiDir, "endpoints.json"), "utf8");
    const epSig2 = readFileSync(join(hmacMultiDir, "endpoints.sig"), "utf8");
    assert.equal(verifyManifestSignature(JSON.parse(epJson2), epSig2, { key: "cli-616-hmac-secret", keyId: "hk2" }), true);

    // 3. Multi-target --target handlers,endpoints --sign-ed25519-env writes Ed25519 endpoints.sig verified by createSealedHandler.
    const edMultiDir = join(work, "ed-multi");
    const io3 = captureIo();
    assert.equal(
      await runCli(
        ["seal", qFile, "--target", "handlers,endpoints", "--out", edMultiDir, "--sign-ed25519-env", "CHDF_TEST_616_ED", "--sign-key-id", "edk1"],
        io3.io,
      ),
      0,
      io3.err.join("\n"),
    );
    assert.ok(existsSync(join(edMultiDir, "endpoints.sig")));
    const epJson3 = readFileSync(join(edMultiDir, "endpoints.json"), "utf8");
    const epSig3 = readFileSync(join(edMultiDir, "endpoints.sig"), "utf8");
    const parsedEpSig3 = JSON.parse(epSig3) as { alg: string; keyId: string };
    assert.equal(parsedEpSig3.alg, "ed25519");
    assert.equal(parsedEpSig3.keyId, "edk1");
    assert.equal(await verifyManifestSignatureAsync(JSON.parse(epJson3), epSig3, { publicKey: kp.publicKey, keyId: "edk1" }), true);
    const hEd = createSealedHandler(epJson3, {
      url: "https://ch.invalid",
      signature: epSig3,
      publicKey: kp.publicKey,
      keyId: "edk1",
      fetch: (async () => new Response(new Uint8Array([0]), { status: 200 })) as typeof globalThis.fetch,
    });
    assert.equal((await hEd(new Request(`https://gw.example${epRoute1}?format=pdf`))).status, 200);

    // 4. Non-endpoints target (--target handlers) must NOT write endpoints.sig.
    const handlersOnlyDir = join(work, "handlers-only");
    const io4 = captureIo();
    assert.equal(
      await runCli(
        ["seal", qFile, "--target", "handlers", "--out", handlersOnlyDir, "--sign-key-env", "CHDF_TEST_616_HMAC"],
        io4.io,
      ),
      0,
      io4.err.join("\n"),
    );
    assert.ok(existsSync(join(handlersOnlyDir, "manifest.sig")));
    assert.equal(existsSync(join(handlersOnlyDir, "endpoints.sig")), false);
  } finally {
    if (prevHmac === undefined) delete process.env["CHDF_TEST_616_HMAC"];
    else process.env["CHDF_TEST_616_HMAC"] = prevHmac;
    if (prevEd === undefined) delete process.env["CHDF_TEST_616_ED"];
    else process.env["CHDF_TEST_616_ED"] = prevEd;
    rmSync(work, { recursive: true, force: true });
  }
});

test("L8, L11, L15 [fixture]: (#618) chdf check --require-causal forwards recordedAsOf and vintagePolicy, and chdf explain pipeline/ast/syntax handles optional params, settings, single-open --local, and probe cleanup", async () => {
  const { spawnSync } = await import("node:child_process");
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-618-"));
  const indexPath = join(ROOT, "src/index.ts").replace(/\\/g, "/");
  const sourcesPath = join(ROOT, "src/sources.ts").replace(/\\/g, "/");
  const cliEntry = join(ROOT, "src/cli.ts");
  try {
    // 1. chdf check --require-causal forwards recordedAsOf AND vintagePolicy consistently with chdf seal --require-causal
    const causalMod = join(work, "causal-618.ts");
    writeFileSync(
      causalMod,
      [
        `import { law, t, tableRef } from ${JSON.stringify(indexPath)};`,
        `const left = tableRef("mkt", "orders", { sym: t.String, ts: t.DateTime64(3, "UTC"), decision_rec: t.DateTime64(3, "UTC"), px: t.Float64 }).withRoles({ entityKeys: ["sym"], eventTime: "ts" });`,
        `const right = tableRef("mkt", "vintages", { sym: t.String, ts: t.DateTime64(3, "UTC"), known_at: t.DateTime64(3, "UTC"), r_rec: t.DateTime64(3, "UTC"), val: t.Float64 }).withRoles({ entityKeys: ["sym"], eventTime: "ts", knownAt: "known_at", recordedAt: "r_rec" });`,
        // Passes strict causal check ONLY when recordedAsOf: "decision_rec" is forwarded!
        `export const withRecordedAsOf = left.asofJoin(right, { on: "sym", time: ["ts", "known_at"], recordedAt: ["decision_rec", "r_rec"], tieBreak: "unique" }).expect(law.causal({ recordedAsOf: "decision_rec" }));`,
        // Passes causal check ONLY when vintagePolicy: "allowBackfill" is forwarded!
        `export const withAllowBackfill = left.asofJoin(right, { on: "sym", time: ["ts", "known_at"], tieBreak: "unique" }).expect(law.causal({ vintagePolicy: "allowBackfill" }));`,
      ].join("\n"),
      "utf8",
    );

    const checkIo = captureIo();
    assert.equal(await runCli(["check", causalMod, "--require-causal", "--json"], checkIo.io), 0, checkIo.err.join("\n"));
    const checkPayload = JSON.parse(checkIo.out.join("\n")) as { ok: number; failed: number; queries: { alias: string; ok: boolean }[] };
    assert.equal(checkPayload.ok, 2);
    assert.equal(checkPayload.failed, 0);

    // Confirm parity with chdf seal --require-causal
    const sealOut = join(work, "sealed-causal");
    const sealIo = captureIo();
    assert.equal(
      await runCli(["seal", causalMod, "--target", "direct", "--out", sealOut, "--require-causal", "--json"], sealIo.io),
      0,
      sealIo.err.join("\n"),
    );
    assert.equal(JSON.parse(sealIo.out.join("\n")).queries, 2);

    // 2. chdf explain --mode pipeline|ast|syntax supports unbound param.optional() and rejects missing required param with E-UNBOUND
    const csvPath = join(work, "items.csv");
    writeFileSync(csvPath, "id,label\n1,a\n2,b\n3,c\n", "utf8");
    const optMod = join(work, "opt-explain.ts");
    writeFileSync(
      optMod,
      [
        `import { param, t } from ${JSON.stringify(indexPath)};`,
        `export const withOptional = (f: any) => f.filter((r: any) => r.id.gt(param.optional("minId", t.Int64)));`,
        `export const withRequired = (f: any) => f.filter((r: any) => r.id.gt(param("reqId", t.Int64)));`,
      ].join("\n"),
      "utf8",
    );

    for (const mode of ["pipeline", "ast", "syntax"] as const) {
      const io = captureIo();
      assert.equal(
        await runCli(["explain", optMod, "withOptional", "--file", csvPath, "--mode", mode, "--json"], io.io),
        0,
        `explain --mode ${mode} with unbound optional param failed: ${io.err.join("\n")}`,
      );
      const parsed = JSON.parse(io.out.join("\n")) as { mode: string; sql: string; output: string };
      assert.equal(parsed.mode, mode);
      assert.ok(parsed.output.length > 0, `expected non-empty output for --mode ${mode}`);
      assert.ok(!parsed.sql.includes("_chdf_has_minId"), `unbound optional param should be omitted in --mode ${mode}`);
    }

    // Binding the optional param explicitly via --param includes it in EXPLAIN
    const boundOptIo = captureIo();
    assert.equal(
      await runCli(["explain", optMod, "withOptional", "--file", csvPath, "--mode", "syntax", "--param", "minId=2", "--json"], boundOptIo.io),
      0,
      boundOptIo.err.join("\n"),
    );
    assert.ok(JSON.parse(boundOptIo.out.join("\n")).sql.includes("{minId:Int64}"));

    // Missing required parameter fails with E-UNBOUND
    const missingReqIo = captureIo();
    assert.equal(await runCli(["explain", optMod, "withRequired", "--file", csvPath, "--mode", "pipeline", "--json"], missingReqIo.io), 1);
    assert.equal(JSON.parse(missingReqIo.err.join("\n")).error.code, "E-UNBOUND");

    // 3. chdf explain --mode pipeline|ast|syntax forwards compiled.settings to ClickHouse
    const enc = new TextEncoder();
    const rbStr = (s: string): number[] => {
      const b = [...enc.encode(s)];
      return [b.length, ...b];
    };
    const explainPayload = new Uint8Array([
      1,
      ...rbStr("explain"),
      ...rbStr("String"),
      ...rbStr("Expression (Projection)"),
    ]);
    const seenUrls: string[] = [];
    const seenBodies: string[] = [];
    const server = createServer((req, res) => {
      seenUrls.push(req.url ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seenBodies.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from(explainPayload));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const mockUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const settingsMod = join(work, "settings-explain.ts");
      writeFileSync(
        settingsMod,
        [
          `import { t } from ${JSON.stringify(indexPath)};`,
          `import { icebergS3 } from ${JSON.stringify(sourcesPath)};`,
          `export const q = icebergS3({ namedCollection: "lake_nc", timeTravel: { snapshotId: "42" }, columns: { id: t.Int32 } });`,
        ].join("\n"),
        "utf8",
      );
      for (const mode of ["pipeline", "ast", "syntax"] as const) {
        const io = captureIo();
        assert.equal(
          await runCli(["explain", settingsMod, "--url", mockUrl, "--mode", mode], io.io),
          0,
          io.err.join("\n"),
        );
        assert.match(seenUrls.at(-1) ?? "", /iceberg_snapshot_id=42/, `expected compiled.settings forwarded on --mode ${mode}`);
        assert.match(seenUrls.at(-1) ?? "", /use_iceberg_partition_pruning=1/, `expected partition pruning setting forwarded on --mode ${mode}`);
        assert.match(seenBodies.at(-1) ?? "", new RegExp(`^EXPLAIN ${mode.toUpperCase()} `));
        if (mode === "ast") {
          assert.match(seenUrls.at(-1) ?? "", /default_format=RowBinaryWithNamesAndTypes/);
          assert.ok(!/\bFORMAT\s+\w+\s*$/i.test(seenBodies.at(-1) ?? ""), "EXPLAIN AST body must not end with FORMAT clause");
        }
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }

    // 4. chdf explain --mode pipeline|ast|syntax --local --path <persistDir> with factory opens chDB ONCE (no double-open lock crash)
    const dbPath = join(work, "chdb_explain_618");
    const chdbModUrl = new URL("../src/chdb.ts", import.meta.url).href;
    const seedScript = `
      const { connectLocal } = await import(${JSON.stringify(chdbModUrl)});
      const c = await connectLocal({ path: ${JSON.stringify(dbPath)}, database: "exp_618" });
      try {
        await c.exec("CREATE TABLE events (id UInt64, msg String) ENGINE = MergeTree ORDER BY id");
        await c.exec("INSERT INTO events VALUES (1, 'hello'), (2, 'world')");
      } finally {
        await c.disconnect();
      }
    `;
    const seeded = spawnSync(process.execPath, ["--input-type=module", "-e", seedScript], { encoding: "utf8" });
    assert.equal(seeded.status, 0, seeded.stderr);

    const localFactoryMod = join(work, "local-factory-explain.ts");
    writeFileSync(
      localFactoryMod,
      [
        `import { param, t } from ${JSON.stringify(indexPath)};`,
        `export default (conn: any) => conn.db.exp_618.events.filter((r: any) => r.id.gt(param.optional("minId", t.UInt64)));`,
      ].join("\n"),
      "utf8",
    );
    for (const mode of ["pipeline", "ast", "syntax"] as const) {
      const res = spawnSync(
        process.execPath,
        [cliEntry, "explain", localFactoryMod, "--local", "--path", dbPath, "--db", "exp_618", "--mode", mode, "--json"],
        { cwd: ROOT, encoding: "utf8" },
      );
      assert.equal(res.status, 0, `explain --local --path --mode ${mode} failed: ${res.stderr}`);
      const payload = JSON.parse(res.stdout) as { mode: string; output: string };
      assert.equal(payload.mode, mode);
      assert.ok(payload.output.length > 0);
    }

    // 5. Failing probe() in snapshot connection closes transport cleanly without leaking temp dirs
    const badSnapPath = join(work, "snap-618.json");
    writeFileSync(
      badSnapPath,
      JSON.stringify(
        snapshotOf({
          serverVersion: "26.8.1.1",
          pulledAt: "2026-01-01T00:00:00Z",
          tables: [{ database: "d", name: "t", engine: "Memory", create_table_query: "", sorting_key: "", partition_key: "", primary_key: "", total_rows: "0", total_bytes: "0" }],
          columns: [{ database: "d", table: "t", name: "id", type: "Int32", position: "1", default_kind: "", default_expression: "", comment: "" }],
        }),
      ),
      "utf8",
    );
    const failServer = createServer((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("Code: 999. DB::Exception: synthetic probe failure");
    });
    await new Promise<void>((r) => failServer.listen(0, "127.0.0.1", () => r()));
    const failAddr = failServer.address();
    assert.ok(failAddr && typeof failAddr !== "string");
    try {
      const failMod = join(work, "fail-probe-explain.ts");
      writeFileSync(failMod, `export default (conn: any) => conn.db.d.t;\n`, "utf8");
      const failIo = captureIo();
      assert.equal(
        await runCli(["explain", failMod, "--snapshot", badSnapPath, "--url", `http://127.0.0.1:${failAddr.port}`, "--mode", "plan"], failIo.io),
        1,
      );
      assert.match(failIo.err.join("\n"), /synthetic probe failure|E-SERVER|E-NETWORK/);
    } finally {
      await new Promise<void>((r) => failServer.close(() => r()));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("§4.1, §12.2, L8 [fixture]: chdf seal --allow-unsafe-static-keys & multi-target --prune, chdf pull repeated --db/--table/--exclude, raw semanticOverlay(), and --file flags (#626, decision 0217)", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-626-cli-"));
  const indexPath = resolve(ROOT, "src/index.ts");
  const sourcesPath = resolve(ROOT, "src/sources.ts");
  try {
    // 1. chdf seal --allow-unsafe-static-keys
    const s3Mod = join(work, "s3-static.ts");
    writeFileSync(
      s3Mod,
      [
        `import { t } from ${JSON.stringify(indexPath)};`,
        `import { s3 } from ${JSON.stringify(sourcesPath)};`,
        `export const q = s3({ url: "https://bucket.s3.amazonaws.com/data.parquet", auth: { kind: "staticKeys", accessKeyId: "AKIA_TEST", secretAccessKey: "SECRET_TEST" }, columns: { id: t.UInt64 } });`,
      ].join("\n"),
      "utf8",
    );
    const failSeal = captureIo();
    assert.equal(await runCli(["seal", s3Mod, "--target", "endpoints", "--allow-raw", "--out", join(work, "s3-fail")], failSeal.io), 1);
    assert.match(failSeal.err.join("\n"), /allowUnsafeStaticKeys|static/i);

    const okSeal = captureIo();
    assert.equal(
      await runCli(
        ["seal", s3Mod, "--target", "endpoints", "--allow-raw", "--allow-unsafe-static-keys", "--out", join(work, "s3-ok"), "--json"],
        okSeal.io,
      ),
      0,
      okSeal.err.join("\n"),
    );
    assert.equal((JSON.parse(okSeal.out.join("\n")) as { ok: boolean }).ok, true);

    // 2. chdf seal --target endpoints,mv --prune retains hashes from ALL generated targets (not just output.manifest)
    const mvMod = join(work, "agg-q.ts");
    writeFileSync(
      mvMod,
      [
        `import { count, t, tableRef } from ${JSON.stringify(indexPath)};`,
        `const events = tableRef("analytics", "events", { tenant: t.String, amount: t.Float64 });`,
        `export const byTenant = events.groupBy("tenant").agg((r) => ({ n: count(), total: r.amount.sum() }));`,
      ].join("\n"),
      "utf8",
    );
    const multiOut = join(work, "multi-seal");
    const firstMulti = captureIo();
    assert.equal(
      await runCli(["seal", mvMod, "--target", "endpoints,mv", "--mv-db", "chdf_mv", "--out", multiOut, "--json"], firstMulti.io),
      0,
      firstMulti.err.join("\n"),
    );
    const epManifest = JSON.parse(readFileSync(join(multiOut, "manifest.endpoints.json"), "utf8")) as { queries: { hash: string }[] };
    const mvManifest = JSON.parse(readFileSync(join(multiOut, "manifest.mv.json"), "utf8")) as { queries: { hash: string }[] };
    const epHash = epManifest.queries[0]!.hash;
    const mvHash = mvManifest.queries[0]!.hash;
    assert.notEqual(epHash, mvHash, "endpoints and mv manifests must have distinct hashes so multi-target --prune is genuinely tested");

    const deployedPath = join(work, "deployed.json");
    const deadHash = "dead000000000000000000000000000000000000000000000000000000000000";
    writeFileSync(deployedPath, JSON.stringify([epHash, mvHash, deadHash]), "utf8");
    const pruneIo = captureIo();
    assert.equal(
      await runCli(
        ["seal", mvMod, "--target", "endpoints,mv", "--mv-db", "chdf_mv", "--out", multiOut, "--prune", deployedPath, "--json"],
        pruneIo.io,
      ),
      0,
      pruneIo.err.join("\n"),
    );
    const pruneRes = JSON.parse(pruneIo.out.join("\n")) as { pruned: string[] };
    assert.deepEqual(pruneRes.pruned, [deadHash], "multi-target --prune must keep hashes from both endpoints and mv manifests");

    // 3. chdf pull merges repeated --db, --table, --exclude and accepts raw semanticOverlay() array
    const chdbDir = join(work, "chdb_pull_626");
    const tr = createChdbTransport({ path: chdbDir });
    try {
      await tr.exec("CREATE DATABASE IF NOT EXISTS db_a626");
      await tr.exec("CREATE DATABASE IF NOT EXISTS db_b626");
      await tr.exec("CREATE TABLE db_a626.orders (id UInt64, amount Float64) ENGINE = MergeTree ORDER BY id");
      await tr.exec("CREATE TABLE db_a626.orders_tmp (id UInt64) ENGINE = MergeTree ORDER BY id");
      await tr.exec("CREATE TABLE db_b626.metrics (id UInt64, val Float64) ENGINE = MergeTree ORDER BY id");
      await tr.exec("CREATE TABLE db_b626.metrics_bak (id UInt64) ENGINE = MergeTree ORDER BY id");
    } finally {
      await tr.close();
    }

    const rawOverlayPath = join(work, "raw-overlay.json");
    const ordersRef = tableRef("db_a626", "orders", { id: t.UInt64, amount: t.Float64 });
    const rawOverlayArr = semanticOverlay(
      { db_a626: { orders: ordersRef } },
      {
        db_a626: {
          orders: {
            roles: { entityKeys: ["id"] },
            measures: { total_amount: (r) => r.amount.sum() },
          },
        },
      },
    );
    writeFileSync(rawOverlayPath, JSON.stringify(rawOverlayArr), "utf8");
    const pulledPath = join(work, "pulled-multi.json");
    const pullIo = captureIo();
    assert.equal(
      await runCli(
        [
          "pull",
          "--local",
          "--path",
          chdbDir,
          "--db",
          "db_a626",
          "--db",
          "db_b626",
          "--table",
          "orders*",
          "--table",
          "metrics*",
          "--exclude",
          "*_tmp",
          "--exclude",
          "*_bak",
          "--overlay",
          rawOverlayPath,
          "--out",
          pulledPath,
        ],
        pullIo.io,
      ),
      0,
      pullIo.err.join("\n"),
    );
    const pulledSnap = JSON.parse(readFileSync(pulledPath, "utf8")) as CatalogSnapshot;
    assert.deepEqual(
      pulledSnap.tables.map((tb) => `${tb.database}.${tb.table}`).sort(),
      ["db_a626.orders", "db_b626.metrics"],
    );
    const ordersInfo = pulledSnap.tables.find((tb) => tb.table === "orders")!;
    assert.deepEqual(ordersInfo.roles.annotated.entityKeys, ["id"]);
    assert.equal(ordersInfo.measures?.[0]?.name, "total_amount");

    // 4. chdf pull --file rejects silently-ignored flags and applies --overlay cleanly
    const csvPath = join(work, "sales.csv");
    writeFileSync(csvPath, "id,amount\n1,10.5\n2,20.0\n", "utf8");

    for (const badArgs of [
      ["pull", "--file", csvPath, "--profile"],
      ["pull", "--file", csvPath, "--profile-rows", "100"],
      ["pull", "--file", csvPath, "--no-stats"],
      ["pull", "--file", csvPath, "--db", "d1", "--db", "d2"],
      ["pull", "--file", csvPath, "--table", "t1", "--table", "t2"],
    ]) {
      const badIo = captureIo();
      assert.equal(await runCli(badArgs, badIo.io), 1, `expected failure for ${badArgs.join(" ")}`);
      assert.match(badIo.err.join("\n"), /E-TYPE/);
    }

    const fileOverlayPath = join(work, "file-overlay.json");
    const salesRef = tableRef("files", "sales", { id: t.Int64, amount: t.Float64 });
    const fileOverlayArr = semanticOverlay(
      { files: { sales: salesRef } },
      {
        files: {
          sales: {
            roles: { entityKeys: ["id"] },
            measures: { revenue: (r) => r.amount.sum() },
          },
        },
      },
    );
    writeFileSync(fileOverlayPath, JSON.stringify(fileOverlayArr), "utf8");
    const fileSnapPath = join(work, "file-snap.json");
    const fileIo = captureIo();
    assert.equal(
      await runCli(
        ["pull", "--file", csvPath, "--db", "files", "--table", "sales", "--overlay", fileOverlayPath, "--out", fileSnapPath],
        fileIo.io,
      ),
      0,
      fileIo.err.join("\n"),
    );
    const fileSnap = JSON.parse(readFileSync(fileSnapPath, "utf8")) as CatalogSnapshot;
    assert.equal(fileSnap.tables.length, 1);
    assert.deepEqual(fileSnap.tables[0]!.roles.annotated.entityKeys, ["id"]);
    assert.equal(fileSnap.tables[0]!.measures?.[0]?.name, "revenue");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("L5, L8, L10, L11, S15 [fixture]: (#667) CLI fixes for --now agoDate (H-31), explain clock params (H-32), check --require-causal parity (H-33), parseParamEntries (M-22), reserved --type-name (M-25), pull --check overlay drift (M-26), --prune E-TYPE (L-09), and --columns/format/--target flags (L-10)", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-667-"));
  const indexPath = resolve(ROOT, "src/index.ts");
  const chdbPath = resolve(ROOT, "src/chdb.ts");
  const sourcesPath = resolve(ROOT, "src/sources.ts");
  let liveModConn: { disconnect(): Promise<void> } | undefined;
  try {
    // --- 1. H-31: chdf run --now and chdf explain --now on connected frames using agoDate() ---
    const datesCsv = join(work, "dates.csv");
    writeFileSync(
      datesCsv,
      [
        "id,day_str,ts_str",
        "1,2025-01-01,2025-01-01 12:00:00",
        "2,2025-01-02,2025-01-02 12:00:00",
        "3,2025-01-03,2025-01-03 12:00:00",
        "4,2025-01-04,2025-01-04 12:00:00",
      ].join("\n") + "\n",
      "utf8",
    );
    const agoDateMod = join(work, "agodate-connected.ts");
    writeFileSync(
      agoDateMod,
      [
        `import { agoDate, ago, now, t } from ${JSON.stringify(indexPath)};`,
        `import { connectLocal } from ${JSON.stringify(chdbPath)};`,
        `import { fileExpr, openSource } from ${JSON.stringify(sourcesPath)};`,
        `export const _conn = await connectLocal();`,
        `const src = await openSource(_conn, fileExpr(${JSON.stringify(datesCsv)}));`,
        `const typed = src.select((r) => ({ id: r.id, d: r.day_str.cast(t.Date32), ts: r.ts_str.cast(t.DateTime("UTC")) }));`,
        `export const utcCut = typed.filter((r) => r.d.ge(agoDate("7d", { tz: "UTC" }))).select("id").sortBy("id");`,
        `export const nyCut = typed.filter((r) => r.d.ge(agoDate("7d", { tz: "America/New_York" }))).select("id").sortBy("id");`,
        `export const withAgo = typed.filter((r) => r.ts.ge(ago("7d"))).select("id");`,
        `export const withNow = typed.filter((r) => r.ts.le(now())).select("id");`,
      ].join("\n"),
      "utf8",
    );
    // Keep reference to disconnect cleanly in finally
    const loadedAgoMod = (await import(agoDateMod)) as { _conn: { disconnect(): Promise<void> } };
    liveModConn = loadedAgoMod._conn;

    // 2025-01-10T00:00:00Z minus 7d = 2025-01-03T00:00:00Z -> exact UTC midnight -> Date32 "2025-01-03" -> ids 3, 4
    const runUtcIo = captureIo();
    assert.equal(
      await runCli(["run", agoDateMod, "utcCut", "--now", "2025-01-10T00:00:00Z", "--json"], runUtcIo.io),
      0,
      runUtcIo.err.join("\n"),
    );
    assert.deepEqual(JSON.parse(runUtcIo.out.join("\n")).map((r: { id: number }) => r.id), [3, 4]);

    // 2025-01-10T05:00:00Z is 2025-01-10 00:00:00 EST -> minus 7d = 2025-01-03 00:00:00 EST -> Date32 "2025-01-03" -> ids 3, 4
    const runNyExactIo = captureIo();
    assert.equal(
      await runCli(["run", agoDateMod, "nyCut", "--now", "2025-01-10T05:00:00Z", "--json"], runNyExactIo.io),
      0,
      runNyExactIo.err.join("\n"),
    );
    assert.deepEqual(JSON.parse(runNyExactIo.out.join("\n")).map((r: { id: number }) => r.id), [3, 4]);

    // 2025-01-10T05:00:01Z is 1s past EST midnight -> next NY date after 2025-01-03 00:00:00 -> Date32 "2025-01-04" -> id 4
    const runNyAfterIo = captureIo();
    assert.equal(
      await runCli(["run", agoDateMod, "nyCut", "--now", "2025-01-10T05:00:01Z", "--json"], runNyAfterIo.io),
      0,
      runNyAfterIo.err.join("\n"),
    );
    assert.deepEqual(JSON.parse(runNyAfterIo.out.join("\n")).map((r: { id: number }) => r.id), [4]);

    // chdf explain --now on connected agoDate() frame across plan, pipeline, ast, syntax
    for (const mode of ["plan", "pipeline", "ast", "syntax"] as const) {
      const expNowIo = captureIo();
      assert.equal(
        await runCli(["explain", agoDateMod, "utcCut", "--now", "2025-01-10T00:00:00Z", "--mode", mode, "--json"], expNowIo.io),
        0,
        `explain --now --mode ${mode} failed: ${expNowIo.err.join("\n")}`,
      );
      assert.ok(JSON.parse(expNowIo.out.join("\n")).output.length > 0);
    }

    // --- 2. H-32: chdf explain --mode pipeline|ast|syntax WITHOUT --now on ago()/now()/agoDate() ---
    for (const exportName of ["withAgo", "withNow", "utcCut"] as const) {
      for (const mode of ["pipeline", "ast", "syntax"] as const) {
        const expNoNowIo = captureIo();
        assert.equal(
          await runCli(["explain", agoDateMod, exportName, "--mode", mode, "--json"], expNoNowIo.io),
          0,
          `explain ${exportName} --mode ${mode} without --now failed: ${expNoNowIo.err.join("\n")}`,
        );
        const parsed = JSON.parse(expNoNowIo.out.join("\n")) as { mode: string; output: string };
        assert.equal(parsed.mode, mode);
        assert.ok(parsed.output.length > 0);
      }
    }

    // --- 3. H-33: chdf check --require-causal parity with chdf seal --require-causal ---
    const causalParityMod = join(work, "causal-parity.ts");
    writeFileSync(
      causalParityMod,
      [
        `import { law, t, tableRef, window } from ${JSON.stringify(indexPath)};`,
        `const bars = tableRef("mkt", "bars", { sym: t.String, ts: t.DateTime("UTC"), rec_at: t.DateTime("UTC"), px: t.Float64 })`,
        `  .withRoles({ eventTime: "ts", entityKeys: ["sym"] })`,
        `  .expect(law.unique("sym", "ts"), { assume: true });`,
        `// First causal law on base frame (strict, no allowLookahead); then label stage adds future_px and records second causal law with allowLookahead -> MUST PASS in both check and seal!`,
        `export const lastLawWins = bars`,
        `  .expect(law.causal({ granularity: "time" }))`,
        `  .assign((r) => ({ future_px: r.px.lead(1, window({ by: "sym", orderBy: "ts" })) }))`,
        `  .expect(law.causal({ granularity: "time", allowLookahead: ["future_px"] }));`,
        `// Causal law lists allowLookahead and recordedAsOf columns that are later dropped -> MUST PASS without E-NAME in both check and seal!`,
        `export const droppedCols = bars`,
        `  .assign((r) => ({ future_px: r.px.lead(1, window({ by: "sym", orderBy: "ts" })) }))`,
        `  .expect(law.causal({ granularity: "time", allowLookahead: ["future_px"], recordedAsOf: "rec_at" }))`,
        `  .select("sym", "ts", "px");`,
      ].join("\n"),
      "utf8",
    );
    const checkParityIo = captureIo();
    assert.equal(
      await runCli(["check", causalParityMod, "--require-causal", "--json"], checkParityIo.io),
      0,
      [...checkParityIo.out, ...checkParityIo.err].join("\n"),
    );
    const checkParityJson = JSON.parse(checkParityIo.out.join("\n")) as { ok: number; failed: number };
    assert.equal(checkParityJson.ok, 2);
    assert.equal(checkParityJson.failed, 0);

    const sealParityIo = captureIo();
    assert.equal(
      await runCli(["seal", causalParityMod, "--target", "direct", "--out", join(work, "seal-parity"), "--require-causal", "--json"], sealParityIo.io),
      0,
      [...sealParityIo.out, ...sealParityIo.err].join("\n"),
    );

    // Reverse: earlier causal law allowed future_px, later stage adds unallowed future_px2 -> BOTH check and seal must FAIL!
    const causalStricterLastMod = join(work, "causal-stricter-last.ts");
    writeFileSync(
      causalStricterLastMod,
      [
        `import { law, t, tableRef, window } from ${JSON.stringify(indexPath)};`,
        `const bars = tableRef("mkt", "bars", { sym: t.String, ts: t.DateTime("UTC"), px: t.Float64 })`,
        `  .withRoles({ eventTime: "ts", entityKeys: ["sym"] })`,
        `  .expect(law.unique("sym", "ts"), { assume: true });`,
        `export const stricterLast = bars`,
        `  .assign((r) => ({ future_px: r.px.lead(1, window({ by: "sym", orderBy: "ts" })) }))`,
        `  .expect(law.causal({ granularity: "time", allowLookahead: ["future_px"] }))`,
        `  .assign((r) => ({ future_px2: r.px.lead(2, window({ by: "sym", orderBy: "ts" })) }));`,
      ].join("\n"),
      "utf8",
    );
    const checkFailIo = captureIo();
    assert.equal(await runCli(["check", causalStricterLastMod, "--require-causal", "--json"], checkFailIo.io), 1);
    assert.equal(JSON.parse(checkFailIo.out.join("\n")).queries[0].code, "E-LAW");
    const sealFailIo = captureIo();
    assert.equal(await runCli(["seal", causalStricterLastMod, "--target", "direct", "--out", join(work, "seal-fail-causal"), "--require-causal", "--json"], sealFailIo.io), 1);
    assert.equal(JSON.parse(sealFailIo.err.join("\n")).error.code, "E-LAW");

    // --- 4. M-22: parseParamEntries() >2^53 nullable Int64/UInt64 arrays, duplicate --param rejection, float NaN/Infinity ---
    const parsedM22 = parseParamEntries(
      [
        "i64=[9007199254740993, null, -9007199254740995]",
        "u64=[18446744073709551615, null]",
        "nested=[[9007199254740993, null], [1]]",
        'strs=["null", null, "a,b"]',
        "fNan=NaN",
        "fInf=Infinity",
        "fNegInf=-Infinity",
        "fLowNan=nan",
        "fLowInf=-inf",
        "fArr=[1.5, NaN, Infinity, -Infinity, null]",
      ],
      [
        { name: "i64" as never, type: "Array(Nullable(Int64))" as never, required: true, many: false },
        { name: "u64" as never, type: "Array(Nullable(UInt64))" as never, required: true, many: false },
        { name: "nested" as never, type: "Array(Array(Nullable(Int64)))" as never, required: true, many: false },
        { name: "strs" as never, type: "Array(Nullable(String))" as never, required: true, many: false },
        { name: "fNan" as never, type: "Float64" as never, required: true, many: false },
        { name: "fInf" as never, type: "Float64" as never, required: true, many: false },
        { name: "fNegInf" as never, type: "Float32" as never, required: true, many: false },
        { name: "fLowNan" as never, type: "Float64" as never, required: true, many: false },
        { name: "fLowInf" as never, type: "Float64" as never, required: true, many: false },
        { name: "fArr" as never, type: "Array(Nullable(Float64))" as never, required: true, many: false },
      ],
    );
    assert.deepEqual(parsedM22["i64"], [9007199254740993n, null, -9007199254740995n]);
    assert.deepEqual(parsedM22["u64"], [18446744073709551615n, null]);
    assert.deepEqual(parsedM22["nested"], [[9007199254740993n, null], [1n]]);
    assert.deepEqual(parsedM22["strs"], ["null", null, "a,b"]);
    assert.ok(Number.isNaN(parsedM22["fNan"]));
    assert.equal(parsedM22["fInf"], Infinity);
    assert.equal(parsedM22["fNegInf"], -Infinity);
    assert.ok(Number.isNaN(parsedM22["fLowNan"]));
    assert.equal(parsedM22["fLowInf"], -Infinity);
    const fArr = parsedM22["fArr"] as (number | null)[];
    assert.equal(fArr[0], 1.5);
    assert.ok(Number.isNaN(fArr[1]));
    assert.equal(fArr[2], Infinity);
    assert.equal(fArr[3], -Infinity);
    assert.equal(fArr[4], null);

    // Untyped nullable >2^53 array and special floats
    const untypedM22 = parseParamEntries(["big=[9007199254740993, null]", "n=NaN", "p=Infinity", "m=-Infinity"]);
    assert.deepEqual(untypedM22["big"], [9007199254740993n, null]);
    assert.ok(Number.isNaN(untypedM22["n"]));
    assert.equal(untypedM22["p"], Infinity);
    assert.equal(untypedM22["m"], -Infinity);

    // Duplicate --param key rejected with E-TYPE
    assert.throws(
      () => parseParamEntries(["x=1", "x=2"]),
      (err: unknown) => err instanceof Error && /Duplicate --param "x"/.test(err.message),
    );

    const paramMod = join(work, "params-m22.ts");
    writeFileSync(
      paramMod,
      [
        `import { param, t, tableRef } from ${JSON.stringify(indexPath)};`,
        `const tbl = tableRef("d", "t", { f: t.Float64, ids: t.Array(t.Nullable(t.Int64)) });`,
        `export const q = tbl`,
        `  .filter((r) => [r.f.ge(param("g")), r.ids.eq(param("ids"))])`,
        `  .select((r) => ({ v: r.f.add(param("f", t.Float64)) }));`,
      ].join("\n"),
      "utf8",
    );
    const dupParamIo = captureIo();
    assert.equal(
      await runCli(["run", paramMod, "q", "--sql", "--param", "f=1.5", "--param", "f=2.5", "--json"], dupParamIo.io),
      1,
    );
    assert.equal(JSON.parse(dupParamIo.err.join("\n")).error.code, "E-TYPE");

    const floatNanCliIo = captureIo();
    assert.equal(
      await runCli(["run", paramMod, "q", "--sql", "--param", "f=NaN", "--param", "g=-Infinity", "--param", "ids=[9007199254740993,null]", "--json"], floatNanCliIo.io),
      0,
      floatNanCliIo.err.join("\n"),
    );
    const floatNanParams = JSON.parse(floatNanCliIo.out.join("\n")).params as { name: string; value: unknown }[];
    assert.equal(floatNanParams.find((p) => p.name === "f")?.value, "NaN");
    assert.equal(floatNanParams.find((p) => p.name === "g")?.value, "-Infinity");
    assert.deepEqual(floatNanParams.find((p) => p.name === "ids")?.value, ["9007199254740993", null]);

    // --- 5. M-25: chdf init / pull / seal --type-name reject reserved TS keywords ---
    const initBadDir = join(work, "init-bad-kw");
    const initKwIo = captureIo();
    assert.equal(await runCli(["init", "--dir", initBadDir, "--type-name", "class", "--json"], initKwIo.io), 1);
    assert.equal(JSON.parse(initKwIo.err.join("\n")).error.code, "E-TYPE");
    assert.equal(existsSync(initBadDir), false, "failed chdf init --type-name must not scaffold files");

    for (const kw of ["class", "default", "type", "interface", "enum", "function", "return", "import", "export", "bigint"]) {
      const pullKwIo = captureIo();
      assert.equal(
        await runCli(["pull", "--file", datesCsv, "--out", join(work, `kw-${kw}.json`), "--types", join(work, `kw-${kw}.d.ts`), "--type-name", kw, "--json"], pullKwIo.io),
        1,
        `chdf pull --type-name ${kw} must fail`,
      );
      assert.equal(JSON.parse(pullKwIo.err.join("\n")).error.code, "E-TYPE");
      assert.equal(existsSync(join(work, `kw-${kw}.d.ts`)), false);
    }

    const sealKwIo = captureIo();
    assert.equal(
      await runCli(["seal", paramMod, "--target", "endpoints", "--out", join(work, "seal-kw"), "--type-name", "class", "--json"], sealKwIo.io),
      1,
    );
    assert.equal(JSON.parse(sealKwIo.err.join("\n")).error.code, "E-TYPE");

    // --- 6. M-26 via CLI: chdf pull --check catches overlay drift ---
    const overlayCsv = join(work, "ov.csv");
    writeFileSync(overlayCsv, "id,amount\n1,10.5\n2,20.5\n", "utf8");
    const ovRef = tableRef("ovdb", "ov", { id: t.Int64, amount: t.Float64 });
    const ov1Path = join(work, "ov1.json");
    const ov2Path = join(work, "ov2.json");
    writeFileSync(ov1Path, JSON.stringify(semanticOverlay({ ovdb: { ov: ovRef } }, { ovdb: { ov: { measures: { m1: (r) => r.amount.sum() } } } })), "utf8");
    writeFileSync(ov2Path, JSON.stringify(semanticOverlay({ ovdb: { ov: ovRef } }, { ovdb: { ov: { measures: { m1: (r) => r.amount.sum(), m2: (r) => r.amount.mean() } } } })), "utf8");
    const ovSnapPath = join(work, "ov-snap.json");
    assert.equal(
      await runCli(["pull", "--file", overlayCsv, "--db", "ovdb", "--table", "ov", "--overlay", ov1Path, "--out", ovSnapPath], captureIo().io),
      0,
    );
    const ovCheckSame = captureIo();
    assert.equal(
      await runCli(["pull", "--file", overlayCsv, "--db", "ovdb", "--table", "ov", "--overlay", ov1Path, "--out", ovSnapPath, "--check", "--json"], ovCheckSame.io),
      0,
      ovCheckSame.err.join("\n"),
    );
    const ovCheckDrift = captureIo();
    assert.equal(
      await runCli(["pull", "--file", overlayCsv, "--db", "ovdb", "--table", "ov", "--overlay", ov2Path, "--out", ovSnapPath, "--check", "--json"], ovCheckDrift.io),
      1,
    );
    const ovDriftJson = JSON.parse(ovCheckDrift.out.join("\n"));
    assert.equal(ovDriftJson.ok, false);
    assert.deepEqual(ovDriftJson.diff.changedTables[0].overlaysChanged, { measures: true });

    // --- 7. L-09 via CLI: chdf seal --prune rejects non-array / non-string JSON cleanly with E-TYPE ---
    const badPruneObj = join(work, "bad-prune-obj.json");
    writeFileSync(badPruneObj, JSON.stringify({ hashes: [] }), "utf8");
    const badPruneIo1 = captureIo();
    assert.equal(
      await runCli(["seal", paramMod, "--target", "endpoints", "--out", join(work, "seal-prune1"), "--prune", badPruneObj, "--json"], badPruneIo1.io),
      1,
    );
    assert.equal(JSON.parse(badPruneIo1.err.join("\n")).error.code, "E-TYPE");

    const badPruneElem = join(work, "bad-prune-elem.json");
    writeFileSync(badPruneElem, JSON.stringify([123]), "utf8");
    const badPruneIo2 = captureIo();
    assert.equal(
      await runCli(["seal", paramMod, "--target", "endpoints", "--out", join(work, "seal-prune2"), "--prune", badPruneElem, "--json"], badPruneIo2.io),
      1,
    );
    assert.equal(JSON.parse(badPruneIo2.err.join("\n")).error.code, "E-TYPE");

    // --- 8. L-10: repeated --columns, conflicting --json/--csv/--ndjson, duplicate --target ---
    const colsCsv = join(work, "cols.csv");
    writeFileSync(colsCsv, "a,b,c\n1,10,100\n2,20,200\n", "utf8");

    const headColsIo = captureIo();
    assert.equal(
      await runCli(["head", "--file", colsCsv, "--columns", "a", "--columns", "b", "--json"], headColsIo.io),
      0,
      headColsIo.err.join("\n"),
    );
    const headRows = JSON.parse(headColsIo.out.join("\n")) as Record<string, unknown>[];
    assert.deepEqual(Object.keys(headRows[0]!), ["a", "b"]);

    const descColsIo = captureIo();
    assert.equal(
      await runCli(["describe", "--file", colsCsv, "--columns", "a", "--columns", "b", "--json"], descColsIo.io),
      0,
      descColsIo.err.join("\n"),
    );
    const descCols = (JSON.parse(descColsIo.out.join("\n")) as { columns: { column: string }[] }).columns.map((c) => c.column);
    assert.deepEqual(descCols, ["a", "b"]);

    for (const conflictArgs of [
      ["head", "--file", colsCsv, "--json", "--csv"],
      ["head", "--file", colsCsv, "--csv", "--ndjson"],
      ["head", "--file", colsCsv, "-j", "--ndjson"],
      ["run", paramMod, "q", "--json", "--csv"],
    ]) {
      const confIo = captureIo();
      assert.equal(await runCli(conflictArgs, confIo.io), 1, `conflicting format flags must fail: ${conflictArgs.join(" ")}`);
      const combined = [...confIo.out, ...confIo.err].join("\n");
      assert.match(combined, /E-TYPE/);
      assert.match(combined, /mutually exclusive/);
    }

    const dupTgtSingleDir = join(work, "seal-dup-single");
    const dupTgtSingleIo = captureIo();
    assert.equal(
      await runCli(["seal", paramMod, "--target", "endpoints", "--target", "endpoints", "--out", dupTgtSingleDir, "--json"], dupTgtSingleIo.io),
      0,
      dupTgtSingleIo.err.join("\n"),
    );
    const dupSingleJson = JSON.parse(dupTgtSingleIo.out.join("\n")) as { targets: string[] };
    assert.deepEqual(dupSingleJson.targets, ["endpoints"]);
    assert.equal(existsSync(join(dupTgtSingleDir, "manifest.endpoints.json")), false, "deduplicated single target must not enter multi-target mode");

    const dupTgtMultiDir = join(work, "seal-dup-multi");
    const dupTgtMultiIo = captureIo();
    assert.equal(
      await runCli(["seal", paramMod, "--target", "endpoints,views,endpoints", "--out", dupTgtMultiDir, "--json"], dupTgtMultiIo.io),
      0,
      dupTgtMultiIo.err.join("\n"),
    );
    assert.deepEqual(JSON.parse(dupTgtMultiIo.out.join("\n")).targets, ["endpoints", "views"]);
  } finally {
    if (liveModConn) await liveModConn.disconnect().catch(() => {});
    rmSync(work, { recursive: true, force: true });
  }
});

test("§12.2, §12.5, L8, L11 [fixture]: #675 (decision 0227) CLI seal --server-param, safe namedCollection without --allow-raw, negotiated handlers, selective endpoints,mv, and additive Enum diff exit code", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-675-"));
  try {
    const idxEntry = join(ROOT, "src/index.ts");
    const srcEntry = join(ROOT, "src/sources.ts");

    // 1. --server-param stamps serverOnly in manifest/endpoints and strips from --types
    const tenantMod = join(work, "tenant-queries.ts");
    writeFileSync(
      tenantMod,
      [
        `import { param, t, tableRef } from ${JSON.stringify(idxEntry)};`,
        `const ev = tableRef("app", "events", { id: t.UInt32, tenant: t.String, status: t.String });`,
        `export const byStatus = ev.filter((r) => [r.tenant.eq(param("tenant")), r.status.eq(param("status"))]).select("id");`,
      ].join("\n"),
      "utf8",
    );
    const tenantOut = join(work, "out-tenant");
    const tenantDts = join(tenantOut, "queries.d.ts");
    const tenantIo = captureIo();
    assert.equal(
      await runCli(
        ["seal", tenantMod, "--target", "endpoints", "--server-param", "tenant", "--types", tenantDts, "--out", tenantOut, "--json"],
        tenantIo.io,
      ),
      0,
      tenantIo.err.join("\n"),
    );
    const tenantManifest = JSON.parse(readFileSync(join(tenantOut, "manifest.json"), "utf8")) as {
      queries: { parameters: { name: string; serverOnly?: true }[] }[];
    };
    assert.equal(tenantManifest.queries[0]!.parameters.find((p) => p.name === "tenant")?.serverOnly, true);
    const dtsText = readFileSync(tenantDts, "utf8");
    assert.match(dtsText, /readonly status: string;/);
    assert.doesNotMatch(dtsText, /\btenant\b/);

    // 2. Credential-safe namedCollection seals cleanly without --allow-raw
    const safeSrcMod = join(work, "safe-source.ts");
    writeFileSync(
      safeSrcMod,
      [
        `import { t } from ${JSON.stringify(idxEntry)};`,
        `import { s3 } from ${JSON.stringify(srcEntry)};`,
        `export const lake = s3({ namedCollection: "lake_nc", columns: { id: t.UInt32 } }).select("id");`,
      ].join("\n"),
      "utf8",
    );
    const safeOut = join(work, "out-safe");
    const safeIo = captureIo();
    assert.equal(await runCli(["seal", safeSrcMod, "--target", "endpoints", "--out", safeOut, "--json"], safeIo.io), 0, safeIo.err.join("\n"));

    // 3. --target handlers --format negotiated emits two Accept-negotiated <rule> blocks
    const negOut = join(work, "out-neg");
    const negIo = captureIo();
    assert.equal(
      await runCli(["seal", safeSrcMod, "--target", "handlers", "--format", "negotiated", "--out", negOut, "--json"], negIo.io),
      0,
      negIo.err.join("\n"),
    );
    const handlersXml = readFileSync(join(negOut, "handlers.xml"), "utf8");
    assert.equal((handlersXml.match(/<rule>/g) ?? []).length, 2);
    assert.match(handlersXml, /<Accept>regex:\(\?i\)\.\*application\/vnd\\\.apache\\\.arrow\\\.stream\.\*<\/Accept>/);
    assert.match(handlersXml, /FORMAT ArrowStream/);
    assert.match(handlersXml, /FORMAT RowBinaryWithNamesAndTypes/);

    // 4. --target endpoints,mv skips MV-ineligible exports and reports skipped.mv in --json
    const mixedMod = join(work, "mixed-mv.ts");
    writeFileSync(
      mixedMod,
      [
        `import { count, param, t, tableRef } from ${JSON.stringify(idxEntry)};`,
        `const ev = tableRef("app", "events", { tenant: t.String, v: t.Float64 });`,
        `export const rollup = ev.groupBy("tenant").agg((r) => ({ total: r.v.sum(), n: count() })).sortBy("tenant");`,
        `export const filtered = ev.filter((r) => r.tenant.eq(param("tenant"))).select("v");`,
      ].join("\n"),
      "utf8",
    );
    const mixedOut = join(work, "out-mixed");
    const mixedIo = captureIo();
    assert.equal(
      await runCli(["seal", mixedMod, "--target", "endpoints,mv", "--out", mixedOut, "--json"], mixedIo.io),
      0,
      mixedIo.err.join("\n"),
    );
    const mixedJson = JSON.parse(mixedIo.out.join("\n")) as {
      ok: boolean;
      warnings: string[];
      skipped?: { mv?: { alias: string; reason: string }[] };
    };
    assert.equal(mixedJson.ok, true);
    assert.equal(mixedJson.skipped?.mv?.length, 1);
    assert.equal(mixedJson.skipped!.mv![0]!.alias, "filtered");
    assert.ok(existsSync(join(mixedOut, "endpoints.json")));
    assert.ok(existsSync(join(mixedOut, "mv.sql")));

    // 5. chdf diff exits 0 on additive Enum8 addition (and 1 with --fail-on-diff), exits 1 on breaking Enum8 removal
    const mkEnumFile = (name: string, colType: string) => {
      const snap = snapshotOf({
        serverVersion: "26.8.1",
        pulledAt: "2026-12-20T00:00:00Z",
        tables: [
          {
            database: "app",
            name: "orders",
            engine: "MergeTree",
            comment: "",
            sorting_key: "id",
            primary_key: "id",
            partition_key: "",
            sampling_key: "",
            rows: "0",
            bytes: "0",
            definition: `CREATE TABLE app.orders (id UInt64, status ${colType}) ENGINE = MergeTree ORDER BY id`,
          },
        ],
        columns: [
          { database: "app", table: "orders", name: "id", ordinal: "1", type: "UInt64", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "0" },
          { database: "app", table: "orders", name: "status", ordinal: "2", type: colType, comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        ],
        stats: false,
      });
      const p = join(work, name);
      writeFileSync(p, JSON.stringify(snap), "utf8");
      return p;
    };
    const snapA = mkEnumFile("enum-a.json", "Enum8('open' = 1, 'closed' = 2)");
    const snapBAdd = mkEnumFile("enum-b-add.json", "Enum8('open' = 1, 'closed' = 2, 'pending' = 3)");
    const snapBRem = mkEnumFile("enum-b-rem.json", "Enum8('open' = 1)");

    const diffAddIo = captureIo();
    assert.equal(await runCli(["diff", snapA, snapBAdd], diffAddIo.io), 0);
    assert.doesNotMatch(diffAddIo.out.join("\n"), /\[BREAKING\]/);

    const diffAddStrictIo = captureIo();
    assert.equal(await runCli(["diff", snapA, snapBAdd, "--fail-on-diff"], diffAddStrictIo.io), 1);

    const diffRemIo = captureIo();
    assert.equal(await runCli(["diff", snapA, snapBRem], diffRemIo.io), 1);
    assert.match(diffRemIo.out.join("\n"), /\[BREAKING\]/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("§4.1, §4.6, L8, L10 [fixture]: (Wave B2 #707) chdf pull emits .d.ts by default, supports --no-types/--module/--merge/--watch/--ddl, preserves pulledAt, handles remote flags, and falls back to pure-TS --file inference", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-b2-"));
  try {
    // 1. Offline --ddl emits catalog.json AND catalog.d.ts by default (with dictionary declarations)
    const ddlPath = join(work, "schema.sql");
    writeFileSync(
      ddlPath,
      [
        "CREATE TABLE app.events (id UInt64, kind Enum8('a' = 1, 'b' = 2)) ENGINE = MergeTree ORDER BY id;",
        "CREATE DICTIONARY app.labels (id UInt8, label String) PRIMARY KEY id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0);",
      ].join("\n"),
      "utf8",
    );
    const outJson = join(work, "catalog.json");
    const defaultDts = join(work, "catalog.d.ts");
    const io1 = captureIo();
    assert.equal(await runCli(["pull", "--ddl", ddlPath, "--out", outJson], io1.io), 0, io1.err.join("\n"));
    assert.ok(existsSync(outJson));
    assert.ok(existsSync(defaultDts), "chdf pull must emit <out-stem>.d.ts by default");
    const dtsText = readFileSync(defaultDts, "utf8");
    assert.match(dtsText, /export type Chdf =/);
    assert.match(dtsText, /export type ChdfDictionaries =/);

    // 2. Stable pulledAt preserved when canonical schema content is unchanged (even without --now)
    const firstSnap = JSON.parse(readFileSync(outJson, "utf8")) as CatalogSnapshot;
    const pinnedSnap: CatalogSnapshot = { ...firstSnap, pulledAt: "2025-01-01T00:00:00Z" };
    writeFileSync(outJson, `${JSON.stringify(pinnedSnap, null, 2)}\n`, "utf8");
    const io2 = captureIo();
    assert.equal(await runCli(["pull", "--ddl", ddlPath, "--out", outJson, "--json"], io2.io), 0, io2.err.join("\n"));
    const res2 = JSON.parse(io2.out.join("\n")) as { ok: boolean; unchanged: boolean };
    assert.equal(res2.ok, true);
    assert.equal(res2.unchanged, true);
    const afterSnap = JSON.parse(readFileSync(outJson, "utf8")) as CatalogSnapshot;
    assert.equal(afterSnap.pulledAt, "2025-01-01T00:00:00Z", "unchanged pull must preserve existing pulledAt");

    // 3. --no-types skips .d.ts emission; --types + --no-types fails with E-TYPE
    const noTypesOut = join(work, "notypes.json");
    const ioNoTypes = captureIo();
    assert.equal(await runCli(["pull", "--ddl", ddlPath, "--out", noTypesOut, "--no-types"], ioNoTypes.io), 0, ioNoTypes.err.join("\n"));
    assert.ok(existsSync(noTypesOut));
    assert.equal(existsSync(join(work, "notypes.d.ts")), false);
    const badConflict = captureIo();
    assert.equal(await runCli(["pull", "--ddl", ddlPath, "--types", join(work, "x.d.ts"), "--no-types"], badConflict.io), 1);
    assert.match(badConflict.err.join("\n"), /E-TYPE/);

    // 4. --module without --out writes ONLY the self-contained catalog.ts module and passes strict TS check
    const modDir = join(work, "mod");
    const modPath = join(modDir, "catalog.ts");
    const ioMod = captureIo();
    assert.equal(await runCli(["pull", "--ddl", ddlPath, "--module", modPath, "--type-name", "AppCatalog"], ioMod.io), 0, ioMod.err.join("\n"));
    assert.ok(existsSync(modPath));
    assert.equal(existsSync(join(modDir, "catalog.json")), false);
    assert.equal(existsSync(join(modDir, "catalog.d.ts")), false);
    const modSrc = readFileSync(modPath, "utf8");
    assert.match(modSrc, /export type AppCatalog =/);
    assert.match(modSrc, /export type AppCatalogDictionaries =/);
    assert.match(modSrc, /export const snapshot: CatalogSnapshot =/);
    assert.match(modSrc, /export const db: Catalog<AppCatalog>\["db"\] =/);
    assert.match(modSrc, /export function connectCatalog\(/);

    const tsOpts = ts.convertCompilerOptionsFromJson(
      {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        baseUrl: modDir,
        paths: { "@chdf/chdf": [resolve(ROOT, "src/index.ts")] },
      },
      modDir,
    );
    const prog = ts.createProgram([modPath], {
      ...tsOpts.options,
      skipLibCheck: true,
      typeRoots: [resolve(ROOT, "node_modules/@types")],
      types: ["node"],
    });
    const diags = ts.getPreEmitDiagnostics(prog, prog.getSourceFile(modPath)).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    assert.deepEqual(diags, [], `Generated catalog.ts failed strict TS check:\n${diags.join("\n")}`);

    // 5. --merge preserves unrelated databases/tables
    const ddl2 = join(work, "schema2.sql");
    writeFileSync(ddl2, "CREATE TABLE billing.invoices (inv_id UInt64, total Float64) ENGINE = MergeTree ORDER BY inv_id;", "utf8");
    const ioMerge = captureIo();
    assert.equal(await runCli(["pull", "--ddl", ddl2, "--out", outJson, "--merge"], ioMerge.io), 0, ioMerge.err.join("\n"));
    const mergedSnap = JSON.parse(readFileSync(outJson, "utf8")) as CatalogSnapshot;
    assert.deepEqual(
      mergedSnap.tables.map((tb) => `${tb.database}.${tb.table}`),
      ["app.events", "billing.invoices"],
    );
    assert.equal(mergedSnap.dictionaries.length, 1);

    // 6. --watch polls --ddl, picks up edits, and stops cleanly on AbortSignal
    const watchDdl = join(work, "watch.sql");
    const watchOut = join(work, "watch.json");
    writeFileSync(watchDdl, "CREATE TABLE w.items (id UInt64) ENGINE = MergeTree ORDER BY id;", "utf8");
    const ac = new AbortController();
    const watchOutLines: string[] = [];
    const watchIo: CliIo = {
      signal: ac.signal,
      stdout: (line) => {
        watchOutLines.push(line);
        if (watchOutLines.length === 1) {
          writeFileSync(watchDdl, "CREATE TABLE w.items (id UInt64, qty Int32) ENGINE = MergeTree ORDER BY id;", "utf8");
        } else {
          ac.abort();
        }
      },
      stderr: () => {},
    };
    const watchTimer = setTimeout(() => ac.abort(), 3000);
    try {
      const watchRc = await runCli(["pull", "--ddl", watchDdl, "--out", watchOut, "--watch", "20"], watchIo);
      assert.equal(watchRc, 0);
    } finally {
      clearTimeout(watchTimer);
    }
    const watchedSnap = JSON.parse(readFileSync(watchOut, "utf8")) as CatalogSnapshot;
    assert.deepEqual(watchedSnap.tables[0]!.columns.map((c) => c.name), ["id", "qty"]);

    // 7. Pure-TS --file fallback (disableChdb: true) for CSV, TSV, JSON, JSONL, Arrow; Parquet errors with actionable hint
    const csvFile = join(work, "trades.csv");
    const tsvFile = join(work, "regions.tsv");
    const jsonFile = join(work, "rows.json");
    const jsonlFile = join(work, "events.jsonl");
    const arrowFile = join(work, "frame.arrow");
    const parquetFile = join(work, "trades.parquet");
    writeFileSync(csvFile, "id,symbol,price\n1,AAPL,185.5\n2,MSFT,420.0\n", "utf8");
    writeFileSync(tsvFile, "code\tlabel\nUS\tUnited States\nGB\tUnited Kingdom\n", "utf8");
    writeFileSync(jsonFile, JSON.stringify([{ id: 1, ok: true }, { id: 2, ok: false }]), "utf8");
    writeFileSync(jsonlFile, '{"id":1,"msg":"hi"}\n{"id":2,"msg":"bye"}\n', "utf8");
    writeFileSync(parquetFile, "PAR1", "utf8");

    const { fromCsv } = await import("../src/io.ts");
    const arrowBytes = fromCsv("id,val\n1,10.5\n2,20.0\n").toArrow();
    writeFileSync(arrowFile, arrowBytes);

    for (const [srcFile, expectedCols] of [
      [csvFile, ["id", "symbol", "price"]],
      [tsvFile, ["code", "label"]],
      [jsonFile, ["id", "ok"]],
      [jsonlFile, ["id", "msg"]],
      [arrowFile, ["id", "val"]],
    ] as const) {
      const targetOut = `${srcFile}.catalog.json`;
      const fbIo = captureIo();
      const rc = await runCli(["pull", "--file", srcFile, "--out", targetOut], { ...fbIo.io, disableChdb: true });
      assert.equal(rc, 0, `${srcFile} fallback failed: ${fbIo.err.join("\n")}`);
      const fbSnap = JSON.parse(readFileSync(targetOut, "utf8")) as CatalogSnapshot;
      assert.deepEqual(fbSnap.tables[0]!.columns.map((c) => c.name), expectedCols);
      assert.ok(existsSync(targetOut.replace(/\.json$/, ".d.ts")));
    }

    const pqIo = captureIo();
    assert.equal(await runCli(["pull", "--file", parquetFile, "--out", join(work, "pq.json")], { ...pqIo.io, disableChdb: true }), 1);
    assert.match(pqIo.err.join("\n"), /E-CAPABILITY.*chdb.*--url/s);

    // 8. Remote source flags route DESCRIBE SQL safely via --url mock server (L8) & reject conflicting combos
    const encStr = (s: string) => {
      const b = Buffer.from(s, "utf8");
      return Buffer.concat([Buffer.from([b.length]), b]);
    };
    const seenSql: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        seenSql.push(body);
        res.writeHead(200, { "content-type": "application/octet-stream" });
        if (/SELECT version\(\)/i.test(body)) {
          // PROBE_SQL: v String, tz String, settings Array(Tuple(String, String, UInt8))
          res.end(
            Buffer.concat([
              Buffer.from([3]),
              encStr("v"), encStr("tz"), encStr("settings"),
              encStr("String"), encStr("String"), encStr("Array(Tuple(String, String, UInt8))"),
              encStr("26.8.1"), encStr("UTC"), Buffer.from([0]),
            ]),
          );
          return;
        }
        if (/FROM system\.tables/i.test(body)) {
          res.end(
            Buffer.concat([
              Buffer.from([11]),
              ...["database", "name", "engine", "comment", "sorting_key", "primary_key", "partition_key", "sampling_key", "rows", "bytes", "definition"].map(encStr),
              ...Array.from({ length: 11 }, () => encStr("String")),
            ]),
          );
          return;
        }
        if (/FROM system\.columns/i.test(body)) {
          res.end(
            Buffer.concat([
              Buffer.from([12]),
              ...["database", "table", "name", "ordinal", "type", "comment", "default_kind", "sorting", "primary", "partition", "sampling", "compressed"].map(encStr),
              ...Array.from({ length: 12 }, () => encStr("String")),
            ]),
          );
          return;
        }
        if (/DESCRIBE/i.test(body)) {
          res.end(
            Buffer.concat([
              Buffer.from([2]),
              encStr("name"), encStr("type"),
              encStr("String"), encStr("String"),
              encStr("id"), encStr("UInt64"),
            ]),
          );
          return;
        }
        // system.functions / system.aggregate_function_combinators / fallback
        res.end(
          Buffer.concat([
            Buffer.from([1]),
            encStr("name"),
            encStr("String"),
          ]),
        );
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const mockUrl = `http://127.0.0.1:${port}`;
      const cases: readonly (readonly [string[], RegExp])[] = [
        [["--s3", "s3://my-bucket/events/part'0.parquet", "--nosign"], /s3\('s3:\/\/my-bucket\/events\/part\\'0\.parquet', NOSIGN, 'Parquet'\)/],
        [["--r2", "r2://acct123/my-bucket/data/*.parquet", "--named-collection", "r2_creds"], /s3\(r2_creds, url = 'https:\/\/acct123\.r2\.cloudflarestorage\.com\/my-bucket\/data\/\*\.parquet'\)/],
        [["--gcs", "gs://my-gcs/events.parquet", "--nosign"], /s3\('https:\/\/storage\.googleapis\.com\/my-gcs\/events\.parquet', NOSIGN, 'Parquet'\)/],
        [["--iceberg", "https://lake.example/warehouse/orders", "--nosign"], /iceberg\('https:\/\/lake\.example\/warehouse\/orders', NOSIGN\)/],
        [["--delta-lake", "https://lake.example/delta/orders", "--nosign"], /deltaLake\('https:\/\/lake\.example\/delta\/orders', NOSIGN\)/],
        [["--source-url", "https://example.com/data.csv"], /url\('https:\/\/example\.com\/data\.csv', 'CSVWithNames'\)/],
      ];
      for (const [srcArgs, sqlPat] of cases) {
        seenSql.length = 0;
        const outFile = join(work, `remote-${srcArgs[0]!.slice(2)}.json`);
        const rIo = captureIo();
        const rc = await runCli(["pull", ...srcArgs, "--url", mockUrl, "--out", outFile], rIo.io);
        assert.equal(rc, 0, `${srcArgs.join(" ")} failed: ${rIo.err.join("\n")}`);
        const descSql = seenSql.find((s) => /DESCRIBE/i.test(s)) ?? "";
        assert.match(descSql, sqlPat, `unexpected DESCRIBE SQL for ${srcArgs.join(" ")}: ${descSql}`);
        const rSnap = JSON.parse(readFileSync(outFile, "utf8")) as CatalogSnapshot;
        assert.equal(rSnap.tables[0]?.columns[0]?.name, "id");
        assert.ok(existsSync(outFile.replace(/\.json$/, ".d.ts")));
      }
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }

    // Verify mutually exclusive remote flags reject cleanly with E-TYPE
    const multiRemote = captureIo();
    assert.equal(await runCli(["pull", "--s3", "s3://b/a.parquet", "--gcs", "gs://b/a.parquet"], multiRemote.io), 1);
    assert.match(multiRemote.err.join("\n"), /E-TYPE.*multiple remote source flags/);
    const conflictAuth = captureIo();
    assert.equal(await runCli(["pull", "--s3", "s3://b/a.parquet", "--named-collection", "nc", "--nosign"], conflictAuth.io), 1);
    assert.match(conflictAuth.err.join("\n"), /E-TYPE.*--named-collection/);
    const ddlWithUrl = captureIo();
    assert.equal(await runCli(["pull", "--ddl", ddlPath, "--url", "http://127.0.0.1:8123"], ddlWithUrl.io), 1);
    assert.match(ddlWithUrl.err.join("\n"), /E-TYPE.*--ddl/);

    // Verify help text advertises all new Wave B2 flags
    const helpIo = captureIo();
    assert.equal(await runCli(["pull", "--help"], helpIo.io), 0);
    const helpText = helpIo.out.join("\n");
    for (const flag of ["--no-types", "--module", "--merge", "--watch", "--ddl", "--s3", "--r2", "--gcs", "--iceberg", "--delta-lake", "--source-url"]) {
      assert.ok(helpText.includes(flag), `chdf pull --help missing ${flag}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("L8, L10 [fixture]: (ADR 0233, #708) chdf query executes expressions/files/catalogs in all formats and chdf repl runs interactively", async () => {
  const { PassThrough } = await import("node:stream");
  const work = mkdtempSync(join(tmpdir(), "chdf-cli-b3-"));
  try {
    const csvPath = join(work, "sales.csv");
    writeFileSync(csvPath, "region,amount\nUS,100\nEU,50\nUS,200\n", "utf8");

    // 1. chdf query against --file with table/markdown/csv/json formats
    const mdIo = captureIo();
    assert.equal(
      await runCli(["query", "--file", csvPath, "--format", "markdown", "df.filter(col('region').eq(lit('US')))"], mdIo.io),
      0,
      mdIo.err.join("\n"),
    );
    assert.ok(mdIo.out.join("\n").includes("| region | amount |"), mdIo.out.join("\n"));
    assert.ok(mdIo.out.join("\n").includes("| US | 100 |"), mdIo.out.join("\n"));

    const jsonIo = captureIo();
    assert.equal(
      await runCli(["query", "--file", csvPath, "--format", "json", "df.filter(col('region').eq(lit('EU')))"], jsonIo.io),
      0,
      jsonIo.err.join("\n"),
    );
    assert.deepEqual(JSON.parse(jsonIo.out.join("\n")), [{ region: "EU", amount: 50 }]);

    const csvOutIo = captureIo();
    assert.equal(
      await runCli(["query", "--file", csvPath, "--format", "csv", "fromRows([{ a: 1, b: 'x' }, { a: 2, b: 'y' }])"], csvOutIo.io),
      0,
      csvOutIo.err.join("\n"),
    );
    assert.equal(csvOutIo.out.join("\n"), "a,b\n1,x\n2,y");

    // 2. chdf query against --catalog with --format sql
    const sqlIo = captureIo();
    assert.equal(
      await runCli(["query", "--catalog", "dogfood/catalog.json", "--format", "sql", "db.chdf.runs.filter(col('duration_s').gt(lit(60))).limit(5)"], sqlIo.io),
      0,
      sqlIo.err.join("\n"),
    );
    const sqlOut = sqlIo.out.join("\n");
    assert.ok(sqlOut.includes("SELECT") && sqlOut.includes("\nFROM `chdf`.`runs`") && sqlOut.includes("LIMIT 5"), sqlOut);

    // 3. chdf query rejects invalid --format cleanly
    const badFmt = captureIo();
    assert.equal(await runCli(["query", "--format", "xml", "fromRows([{ a: 1 }])"], badFmt.io), 1);
    assert.match(badFmt.err.join("\n"), /E-TYPE.*--format/);

    // 4. chdf repl interactive session with preloaded bindings, persistence, .help, .tables, .sql, and .exit
    const inp = new PassThrough();
    const outChunks: string[] = [];
    const out = new PassThrough();
    out.on("data", (c) => outChunks.push(c.toString("utf8")));
    const errLines: string[] = [];
    const replPromise = runCli(["repl", "--catalog", "dogfood/catalog.json"], {
      stdout: (t) => outChunks.push(`${t}\n`),
      stderr: (t) => errLines.push(t),
      input: inp,
      output: out,
    });
    inp.write(".help\n");
    inp.write(".tables\n");
    inp.write("const x = fromRows([{ k: 'a', v: 10 }, { k: 'b', v: 20 }])\n");
    inp.write("toLocal(x).tail(1)\n");
    inp.write(".sql db.chdf.runs.limit(3)\n");
    inp.write("formatSql('SELECT 1 FROM t WHERE a = 1 AND b = 2')\n");
    inp.write(".exit\n");
    inp.end();
    assert.equal(await replPromise, 0, errLines.join("\n"));
    const transcript = outChunks.join("");
    assert.ok(transcript.includes("Preloaded: t, col, lit, param"), transcript);
    assert.ok(transcript.includes("chdf.runs"), transcript);
    // Isolate output from `toLocal(x).tail(1)` (after the `const x = ...` echo, which shows both 10 and 20).
    const firstTableEnd = transcript.indexOf("20");
    const tailSection = transcript.slice(transcript.indexOf("20", firstTableEnd + 2) - 40);
    assert.ok(tailSection.includes("20") && !tailSection.includes("10"), tailSection);
    assert.ok(transcript.includes("SELECT") && transcript.includes("LIMIT 3"), transcript);
    assert.ok(transcript.includes("WHERE a = 1\n  AND b = 2"), transcript);
    assert.deepEqual(errLines, []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});






