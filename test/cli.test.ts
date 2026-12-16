// Tests for `chdf init` scaffolding and enriched per-subcommand `--help` examples (spec §3.2, §4.6, #460).

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import ts from "ts-floor";
import { runCli, type CliIo } from "../src/cli.ts";
import { catalog } from "../src/index.ts";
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
  const tsconfigPath = join(dir, "tsconfig.chdf.json");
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
  const typesFile = join(dir, "catalog.d.ts");
  const program = ts.createProgram([exampleFile, typesFile], {
    ...parsed.options,
    skipLibCheck: true,
    typeRoots: [resolve(ROOT, "node_modules/@types")],
    types: ["node"],
  });
  return ts.getPreEmitDiagnostics(program, program.getSourceFile(exampleFile));
}

test("§3.2, §4.6 [fixture]: chdf init scaffolds catalog.json, catalog.d.ts, chdf.example.ts, and tsconfig.chdf.json offline", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-init-"));
  const targetDir = join(work, "starter");
  try {
    const res = captureIo();
    const code = await runCli(["init", "--dir", targetDir, "--now", "2026-12-13T00:00:00Z"], res.io);
    assert.equal(code, 0, res.err.join("\n"));
    const stdout = res.out.join("\n");
    assert.match(stdout, /Initialized chdf starter project/);
    assert.match(stdout, /wrote catalog\.json/);
    assert.match(stdout, /wrote catalog\.d\.ts/);
    assert.match(stdout, /wrote chdf\.example\.ts/);
    assert.match(stdout, /wrote tsconfig\.chdf\.json/);

    // 1. catalog.json is a valid CatalogSnapshot accepted synchronously by catalog()
    const snapshot = JSON.parse(readFileSync(join(targetDir, "catalog.json"), "utf8")) as CatalogSnapshot;
    assert.equal(snapshot.pulledAt, "2026-12-13T00:00:00Z");
    assert.equal(snapshot.tables.length, 1);
    assert.equal(snapshot.tables[0]!.database, "default");
    assert.equal(snapshot.tables[0]!.table, "uk_price_paid");
    const cat = catalog(snapshot);
    assert.ok(cat.info().tables.some((tb) => tb.table === "uk_price_paid"));

    // 2. catalog.d.ts declares Chdf with uk_price_paid column types
    const dts = readFileSync(join(targetDir, "catalog.d.ts"), "utf8");
    assert.match(dts, /export type Chdf =/);
    assert.match(dts, /uk_price_paid:/);
    assert.match(dts, /readonly town:/);
    assert.match(dts, /readonly price:/);

    // 3. tsconfig.chdf.json wires @chdf/chdf/ts-plugin
    const tsconfig = JSON.parse(readFileSync(join(targetDir, "tsconfig.chdf.json"), "utf8")) as {
      readonly compilerOptions: { readonly plugins: readonly { readonly name: string; readonly catalog: string }[] };
      readonly include: readonly string[];
    };
    assert.equal(tsconfig.compilerOptions.plugins[0]!.name, "@chdf/chdf/ts-plugin");
    assert.equal(tsconfig.compilerOptions.plugins[0]!.catalog, "./catalog.json");
    assert.deepEqual(tsconfig.include, ["./chdf.example.ts", "./catalog.d.ts"]);

    // 4. chdf.example.ts has complete imports, type-checks against src/index.ts + catalog.d.ts, and compiles via chdf check
    const exampleSrc = readFileSync(join(targetDir, "chdf.example.ts"), "utf8");
    assert.match(exampleSrc, /https:\/\/play\.clickhouse\.com/);
    assert.match(exampleSrc, /connect<Chdf>/);
    assert.match(exampleSrc, /catalog<Chdf>/);
    assert.match(exampleSrc, /\.collect\(\)/);

    const diags = typecheckScaffold(targetDir).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    assert.deepEqual(diags, [], `Expected starter project to type-check without errors:\n${diags.join("\n")}`);

    const checkCopy = join(targetDir, "chdf.check.ts");
    writeFileSync(
      checkCopy,
      exampleSrc.replaceAll('"@chdf/chdf"', JSON.stringify(resolve(ROOT, "src/index.ts").replace(/\\/g, "/"))),
      "utf8",
    );
    const checkRes = captureIo();
    assert.equal(await runCli(["check", checkCopy, "--json"], checkRes.io), 0, checkRes.err.join("\n"));
    const checkJson = JSON.parse(checkRes.out.join("\n")) as { readonly ok: number; readonly failed: number; readonly queries: readonly { readonly alias: string }[] };
    assert.equal(checkJson.ok, 1);
    assert.equal(checkJson.failed, 0);
    assert.equal(checkJson.queries[0]!.alias, "topTowns");

    // 5. Positional directory + custom --url and --type-name work cleanly offline
    const customDir = join(work, "custom");
    const customRes = captureIo();
    assert.equal(
      await runCli(["init", customDir, "--url", "https://analytics.example.com:8443/", "--type-name", "Warehouse"], customRes.io),
      0,
      customRes.err.join("\n"),
    );
    assert.match(readFileSync(join(customDir, "catalog.d.ts"), "utf8"), /export type Warehouse =/);
    const customExample = readFileSync(join(customDir, "chdf.example.ts"), "utf8");
    assert.match(customExample, /https:\/\/analytics\.example\.com:8443/);
    assert.match(customExample, /connect<Warehouse>/);
    assert.match(customRes.out.join("\n"), /npx chdf pull --url https:\/\/analytics\.example\.com:8443/);

    // 6. Invalid --type-name fails cleanly with E-TYPE
    const badType = captureIo();
    assert.equal(await runCli(["init", "--dir", join(work, "bad"), "--type-name", "not-valid"], badType.io), 1);
    assert.match(badType.err.join("\n"), /E-TYPE.*--type-name/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("§3.2 [fixture]: chdf init refuses to overwrite existing files unless --force, and --dry-run writes nothing", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-init-guard-"));
  const targetDir = join(work, "proj");
  const untouchedDir = join(work, "preview");
  try {
    // 1. --dry-run on non-existent target dir previews planned files without creating dir or files
    const dryRes = captureIo();
    assert.equal(await runCli(["init", "--dir", untouchedDir, "--dry-run"], dryRes.io), 0, dryRes.err.join("\n"));
    const dryOut = dryRes.out.join("\n");
    assert.match(dryOut, /Dry run \(no files written\)/);
    assert.match(dryOut, /create\s+.*catalog\.json/);
    assert.match(dryOut, /create\s+.*chdf\.example\.ts/);
    assert.equal(existsSync(untouchedDir), false, "--dry-run must not create directories or files");

    // 2. Partial collision refuses without overwriting or creating remaining files
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "catalog.json"), '{"keep":true}\n', "utf8");

    const blocked = captureIo();
    assert.equal(await runCli(["init", "--dir", targetDir], blocked.io), 1);
    assert.match(blocked.err.join("\n"), /E-TYPE.*Refusing to overwrite.*catalog\.json/);
    assert.match(blocked.err.join("\n"), /--force/);
    assert.equal(readFileSync(join(targetDir, "catalog.json"), "utf8"), '{"keep":true}\n');
    assert.equal(existsSync(join(targetDir, "chdf.example.ts")), false);

    // 3. --dry-run also reports collision unless --force
    const dryBlocked = captureIo();
    assert.equal(await runCli(["init", "--dir", targetDir, "--dry-run"], dryBlocked.io), 1);
    assert.match(dryBlocked.err.join("\n"), /Refusing to overwrite.*catalog\.json/);

    // 4. --dry-run with --force previews overwrite without modifying catalog.json
    const dryForce = captureIo();
    assert.equal(await runCli(["init", "--dir", targetDir, "--force", "--dry-run"], dryForce.io), 0, dryForce.err.join("\n"));
    assert.match(dryForce.out.join("\n"), /overwrite\s+.*catalog\.json/);
    assert.match(dryForce.out.join("\n"), /create\s+.*chdf\.example\.ts/);
    assert.equal(readFileSync(join(targetDir, "catalog.json"), "utf8"), '{"keep":true}\n');

    // 5. --force overwrites existing files cleanly
    const forced = captureIo();
    assert.equal(await runCli(["init", "--dir", targetDir, "--force", "--url", "http://127.0.0.1:8123"], forced.io), 0, forced.err.join("\n"));
    assert.match(readFileSync(join(targetDir, "chdf.example.ts"), "utf8"), /http:\/\/127\.0\.0\.1:8123/);
    assert.notEqual(readFileSync(join(targetDir, "catalog.json"), "utf8"), '{"keep":true}\n');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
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
