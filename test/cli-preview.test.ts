// Tests for CLI `chdf head` and `chdf run` pretty-printed table previews (decision 0122).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runCli, type CliIo } from "../src/cli.ts";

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

test("decision 0122 [fixture]: chdf head pretty-prints local file rows with --limit, --columns, --json, --csv, and --ndjson", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-cli-head-"));
  try {
    const csvPath = join(dir, "trades.csv");
    writeFileSync(
      csvPath,
      "symbol,price,qty\nAAPL,185.5,100\nMSFT,420.25,50\nNVDA,130.0,200\n",
      "utf8",
    );

    const pretty = captureIo();
    assert.equal(await runCli(["head", "--file", csvPath, "--limit", "2", "--columns", "symbol,price"], pretty.io), 0, pretty.err.join("\n"));
    const tableText = pretty.out.join("\n");
    assert.ok(tableText.includes("symbol") && tableText.includes("price"), tableText);
    assert.ok(!tableText.includes("qty"), "expected --columns to omit qty");
    assert.ok(tableText.includes("─┼─") && tableText.includes("2 rows × 2 cols"), tableText);

    const asJson = captureIo();
    assert.equal(await runCli(["head", "--file", csvPath, "--limit", "2", "--json"], asJson.io), 0, asJson.err.join("\n"));
    const parsed = JSON.parse(asJson.out.join("\n")) as { symbol: string; price: number }[];
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]!.symbol, "AAPL");

    const asCsv = captureIo();
    assert.equal(await runCli(["head", "--file", csvPath, "--limit", "2", "--csv"], asCsv.io), 0, asCsv.err.join("\n"));
    assert.match(asCsv.out.join("\n"), /^symbol,price,qty\nAAPL,185\.5,100\n/);

    const asNdjson = captureIo();
    assert.equal(await runCli(["head", "--file", csvPath, "--limit", "2", "--ndjson"], asNdjson.io), 0, asNdjson.err.join("\n"));
    assert.equal(asNdjson.out.join("\n").trim().split("\n").length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision 0122 [fixture]: chdf run executes and pretty-prints exported Table, LocalFrame, and Frame (via --local and --param)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-cli-run-"));
  try {
    const csvPath = join(dir, "ticks.csv");
    writeFileSync(csvPath, "sym,px,qty\nAAPL,100,10\nMSFT,200,5\nNVDA,300,20\n", "utf8");

    const indexPath = resolve(ROOT, "src/index.ts").replace(/\\/g, "/");
    const ioPath = resolve(ROOT, "src/io.ts").replace(/\\/g, "/");
    const chdbPath = resolve(ROOT, "src/chdb.ts").replace(/\\/g, "/");
    const sourcesPath = resolve(ROOT, "src/sources.ts").replace(/\\/g, "/");
    const modPath = join(dir, "queries.ts");

    writeFileSync(
      modPath,
      [
        `import { desc, param, t, toLocal } from ${JSON.stringify(indexPath)};`,
        `import { fromCsv } from ${JSON.stringify(ioPath)};`,
        `import { connectLocal } from ${JSON.stringify(chdbPath)};`,
        `import { fileExpr, openSource } from ${JSON.stringify(sourcesPath)};`,
        `export const rawTable = fromCsv("sym,px,qty\\nAAPL,100,10\\nMSFT,200,5\\nNVDA,300,20\\n");`,
        `export const topLocal = toLocal(rawTable).filter((r) => r.px.ge(150)).sortBy(desc("px"));`,
        `const conn = await connectLocal();`,
        `const src = await openSource(conn, fileExpr(${JSON.stringify(csvPath)}));`,
        `export const highPx = src.filter((r) => r.px.ge(param("minPx", t.Float64))).sortBy(desc("px"));`,
      ].join("\n"),
      "utf8",
    );

    // 1. Exported Table with --limit
    const rTable = captureIo();
    assert.equal(await runCli(["run", modPath, "rawTable", "--limit", "2"], rTable.io), 0, rTable.err.join("\n"));
    assert.ok(rTable.out.join("\n").includes("2 rows × 3 cols") && rTable.out.join("\n").includes("AAPL"));

    // 2. Exported LocalFrame (zero server)
    const rLocal = captureIo();
    assert.equal(await runCli(["run", modPath, "topLocal", "--json"], rLocal.io), 0, rLocal.err.join("\n"));
    const localRows = JSON.parse(rLocal.out.join("\n")) as { sym: string; px: number }[];
    assert.deepEqual(
      localRows.map((r) => r.sym),
      ["NVDA", "MSFT"],
    );

    // 3. Exported Frame with --param
    const rFrame = captureIo();
    assert.equal(await runCli(["run", modPath, "highPx", "--param", "minPx=150", "--limit", "5"], rFrame.io), 0, rFrame.err.join("\n"));
    const frameOut = rFrame.out.join("\n");
    assert.ok(frameOut.includes("NVDA") && frameOut.includes("MSFT") && !frameOut.includes("AAPL"), frameOut);

    // 4. Detached Frame without connection fails cleanly with E-DETACHED guidance
    const detachedMod = join(dir, "detached.ts");
    writeFileSync(
      detachedMod,
      [
        `import { t, tableRef } from ${JSON.stringify(indexPath)};`,
        `export const q = tableRef("db", "t", { id: t.Int32 }).limit(5);`,
      ].join("\n"),
      "utf8",
    );
    const rDet = captureIo();
    const prevUrl = process.env["CHDF_URL"];
    delete process.env["CHDF_URL"];
    try {
      assert.equal(await runCli(["run", detachedMod], rDet.io), 1);
      assert.match(rDet.err.join("\n"), /E-OFFLINE.*--url/i);
    } finally {
      if (prevUrl !== undefined) process.env["CHDF_URL"] = prevUrl;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision 0136 [fixture]: CLI rejects unknown flags with spelling suggestions, supports --version/-v and per-subcommand --help/-h", async () => {
  // 1. --version and -v exit 0 with semver banner
  const vLong = captureIo();
  assert.equal(await runCli(["--version"], vLong.io), 0, vLong.err.join("\n"));
  assert.match(vLong.out.join("\n").trim(), /^chdf \d+\.\d+\.\d+/);
  const vShort = captureIo();
  assert.equal(await runCli(["-v"], vShort.io), 0, vShort.err.join("\n"));
  assert.equal(vShort.out.join("\n"), vLong.out.join("\n"));

  // 2. Per-subcommand --help and -h exit 0 with subcommand-specific usage
  for (const cmd of ["pull", "seal", "check", "info", "describe", "head", "run"]) {
    const hLong = captureIo();
    assert.equal(await runCli([cmd, "--help"], hLong.io), 0, `${cmd} --help failed: ${hLong.err.join("\n")}`);
    assert.ok(hLong.out.join("\n").includes(`chdf ${cmd}`), `missing usage for ${cmd}`);
    const hShort = captureIo();
    assert.equal(await runCli([cmd, "-h"], hShort.io), 0, `${cmd} -h failed: ${hShort.err.join("\n")}`);
    assert.equal(hShort.out.join("\n"), hLong.out.join("\n"));
  }

  // 3. Unknown flags fail with E-TYPE and closest-flag suggestion
  const typo = captureIo();
  assert.equal(await runCli(["head", "--file", "a.csv", "--limti", "5"], typo.io), 1);
  assert.match(typo.err.join("\n"), /E-TYPE.*--limti/);
  assert.match(typo.err.join("\n"), /--limit/);

  const wrongSub = captureIo();
  assert.equal(await runCli(["check", "q.ts", "--csv"], wrongSub.io), 1);
  assert.match(wrongSub.err.join("\n"), /E-TYPE.*--csv/);

  const badShort = captureIo();
  assert.equal(await runCli(["run", "q.ts", "-z"], badShort.io), 1);
  assert.match(badShort.err.join("\n"), /E-TYPE.*-z/);
});

test("decision 0136 [fixture]: chdf run supports async factories, --sql/--dry-run, --now, --file, chdf check --json, and wrapped module import errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-cli-b3-"));
  try {
    const csvPath = join(dir, "ticks.csv");
    writeFileSync(csvPath, "sym,px,qty\nAAPL,100,10\nMSFT,200,5\nNVDA,300,20\n", "utf8");

    const indexPath = resolve(ROOT, "src/index.ts").replace(/\\/g, "/");
    const modPath = join(dir, "factory.ts");
    writeFileSync(
      modPath,
      [
        `import { ago, desc, param, t, tableRef } from ${JSON.stringify(indexPath)};`,
        `const base = tableRef("market", "ticks", { sym: t.String, px: t.Float64, ts: t.DateTime64(3, "UTC") });`,
        `export const recent = base.filter((r) => [r.px.ge(param("minPx", t.Float64)), r.ts.ge(ago("1h"))]).sortBy(desc("px"));`,
        `export default async (conn: any) => {`,
        `  await Promise.resolve();`,
        `  return conn.db.default.file_ticks.filter((r: any) => r.px.ge(150)).sortBy(desc("px"));`,
        `};`,
      ].join("\n"),
      "utf8",
    );

    // 1. run --sql / --dry-run compiles Frame without executing (even offline!) and respects --now
    const rSql = captureIo();
    const prevUrl = process.env["CHDF_URL"];
    delete process.env["CHDF_URL"];
    try {
      assert.equal(
        await runCli(["run", modPath, "recent", "--sql", "--param", "minPx=150", "--now", "2026-10-05T14:30:00.000Z"], rSql.io),
        0,
        rSql.err.join("\n"),
      );
      const sqlText = rSql.out.join("\n");
      assert.match(sqlText, /SELECT .*FROM `market`\.`ticks`/s);
      assert.match(sqlText, /\{minPx:Float64\}/);
      assert.match(sqlText, /"minPx":"150"/);
      assert.match(sqlText, /1791207000000/);

      const rDryJson = captureIo();
      assert.equal(
        await runCli(["run", modPath, "recent", "--dry-run", "--json", "--param", "minPx=150", "--now", "2026-10-05T14:30:00.000Z"], rDryJson.io),
        0,
        rDryJson.err.join("\n"),
      );
      const dryPayload = JSON.parse(rDryJson.out.join("\n")) as { sql: string; params: readonly { name: string; type: string; value: string }[] };
      assert.match(dryPayload.sql, /SELECT /);
      assert.ok(dryPayload.params.some((p) => p.value === "150"));
    } finally {
      if (prevUrl !== undefined) process.env["CHDF_URL"] = prevUrl;
    }

    // 2. run --file <csv> runs an async default factory against the opened file table
    const fileMod = join(dir, "file-factory.ts");
    writeFileSync(
      fileMod,
      [
        `import { desc } from ${JSON.stringify(indexPath)};`,
        `export default async (conn: any) => {`,
        `  await Promise.resolve();`,
        `  const tbl = conn.table ?? conn;`,
        `  return tbl.filter((r: any) => r.px.ge(150)).sortBy(desc("px"));`,
        `};`,
      ].join("\n"),
      "utf8",
    );
    const rFile = captureIo();
    assert.equal(await runCli(["run", fileMod, "--file", csvPath, "--json"], rFile.io), 0, rFile.err.join("\n"));
    const fileRows = JSON.parse(rFile.out.join("\n")) as { sym: string; px: number }[];
    assert.deepEqual(
      fileRows.map((r) => r.sym),
      ["NVDA", "MSFT"],
    );

    // 3. chdf check --json emits structured JSON for both passing and failing query files
    const checkOkMod = join(dir, "check-ok.ts");
    writeFileSync(
      checkOkMod,
      [
        `import { t, tableRef } from ${JSON.stringify(indexPath)};`,
        `export const okQuery = tableRef("market", "t", { sym: t.String, px: t.Float64 }).filter((r) => r.px.gt(0));`,
      ].join("\n"),
      "utf8",
    );
    const cOk = captureIo();
    assert.equal(await runCli(["check", checkOkMod, "--json"], cOk.io), 0, cOk.err.join("\n"));
    const okJson = JSON.parse(cOk.out.join("\n")) as { ok: number; failed: number; queries: { alias: string; ok: boolean; planHash: string }[] };
    assert.equal(okJson.ok, 1);
    assert.equal(okJson.failed, 0);
    assert.equal(okJson.queries[0]!.alias, "okQuery");
    assert.equal(okJson.queries[0]!.ok, true);
    assert.equal(okJson.queries[0]!.planHash.length, 32);

    const checkFailMod = join(dir, "check-fail.ts");
    writeFileSync(
      checkFailMod,
      [
        `import { t, tableRef } from ${JSON.stringify(indexPath)};`,
        `export const nonCausal = tableRef("market", "t", { sym: t.String, ts: t.DateTime64(3, "UTC"), px: t.Float64 }).withRoles({ entityKeys: ["sym"], eventTime: "ts" }).assign((r) => ({ avgPx: r.px.mean().over({ by: "sym" }) }));`,
      ].join("\n"),
      "utf8",
    );
    const cFail = captureIo();
    assert.equal(await runCli(["check", checkFailMod, "--require-causal", "--json"], cFail.io), 1);
    const failJson = JSON.parse(cFail.out.join("\n")) as { ok: number; failed: number; queries: { alias: string; ok: boolean; code?: string }[] };
    assert.equal(failJson.ok, 0);
    assert.equal(failJson.failed, 1);
    assert.equal(failJson.queries[0]!.ok, false);
    assert.equal(failJson.queries[0]!.code, "E-LAW");

    // 4. Missing import / broken TS file yields E-TYPE with actionable guidance
    const brokenMod = join(dir, "broken.ts");
    writeFileSync(brokenMod, `import { missing } from "./does-not-exist";\nexport const q = missing;\n`, "utf8");
    const rBroken = captureIo();
    assert.equal(await runCli(["check", brokenMod], rBroken.io), 1);
    assert.match(rBroken.err.join("\n"), /E-TYPE.*could not load/i);
    assert.match(rBroken.err.join("\n"), /\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision 0140 (#424) [fixture]: chdf top and chdf audit support --help, strict flag validation, and live --local chdb diagnostics", async () => {
  // 1. Per-subcommand --help / -h and unknown-flag rejection
  for (const cmd of ["top", "audit"]) {
    const h = captureIo();
    assert.equal(await runCli([cmd, "--help"], h.io), 0, h.err.join("\n"));
    assert.ok(h.out.join("\n").includes(`chdf ${cmd}`), `expected usage for ${cmd}`);
  }
  const badTopFlag = captureIo();
  assert.equal(await runCli(["top", "--local", "--chdf-onli"], badTopFlag.io), 1);
  assert.match(badTopFlag.err.join("\n"), /E-TYPE.*--chdf-onli/);
  assert.match(badTopFlag.err.join("\n"), /--chdf-only/);

  const badAuditFlag = captureIo();
  assert.equal(await runCli(["audit", "--local", "--warn-part", "50"], badAuditFlag.io), 1);
  assert.match(badAuditFlag.err.join("\n"), /E-TYPE.*--warn-part/);
  assert.match(badAuditFlag.err.join("\n"), /--warn-parts/);

  // 2. Seed a persistent chdb directory in an isolated subprocess (chdb allows 1 active data dir per process)
  //    with real MergeTree parts + a query_log table, then run `chdf audit` and `chdf top` end-to-end.
  const dir = mkdtempSync(join(tmpdir(), "chdf-cli-ops-"));
  const dbPath = join(dir, "chdb_data");
  try {
    const { spawnSync } = await import("node:child_process");
    const chdbModUrl = new URL("../src/chdb.ts", import.meta.url).href;
    const cliEntry = resolve(ROOT, "src/cli.ts");
    const seedScript = `
      const { createChdbTransport } = await import(${JSON.stringify(chdbModUrl)});
      const tr = createChdbTransport({ path: ${JSON.stringify(dbPath)} });
      try {
        await tr.exec("CREATE DATABASE IF NOT EXISTS ops_cli");
        await tr.exec("CREATE TABLE ops_cli.events (id UInt64, msg String) ENGINE = MergeTree ORDER BY id");
        await tr.exec("INSERT INTO ops_cli.events VALUES (1, 'a'), (2, 'b')");
        await tr.exec("INSERT INTO ops_cli.events VALUES (3, 'c')");
        await tr.exec(\`CREATE TABLE ops_cli.query_log (
          type String,
          event_time DateTime('UTC'),
          query_id String,
          normalized_query_hash UInt64,
          query_duration_ms UInt64,
          read_rows UInt64,
          read_bytes UInt64,
          result_rows UInt64,
          memory_usage UInt64,
          user String,
          log_comment String,
          exception_code Int32,
          query String
        ) ENGINE = MergeTree ORDER BY event_time\`);
        await tr.exec(\`INSERT INTO ops_cli.query_log VALUES
          ('QueryFinish', now() - INTERVAL 5 MINUTE, 'q1', 101, 2500, 100000, 8000000, 10, 50000000, 'alice', 'chdf:11111111111111111111111111111111', 0, 'SELECT 1'),
          ('QueryFinish', now() - INTERVAL 3 MINUTE, 'q2', 202, 400,  20000,  1600000, 5,  10000000, 'bob',   'adhoc', 0, 'SELECT 2')\`);
      } finally {
        await tr.close();
      }
    `;
    const seeded = spawnSync(process.execPath, ["--input-type=module", "-e", seedScript], { encoding: "utf8" });
    assert.equal(seeded.status, 0, seeded.stderr);

    const runSub = (args: readonly string[]) =>
      spawnSync(process.execPath, [cliEntry, ...args], { cwd: ROOT, encoding: "utf8" });

    // chdf audit --local --path <dbPath> --database ops_cli --warn-parts 1 (text + --json)
    const auditText = runSub(["audit", "--local", "--path", dbPath, "--database", "ops_cli", "--warn-parts", "1", "--limit", "10"]);
    assert.equal(auditText.status, 0, auditText.stderr);
    assert.ok(auditText.stdout.includes("Part Health") && auditText.stdout.includes("ops_cli") && auditText.stdout.includes("events"), auditText.stdout);
    assert.ok(auditText.stdout.includes("Stuck Mutations"), auditText.stdout);

    const auditJson = runSub(["audit", "--local", "--path", dbPath, "--database", "ops_cli", "--warn-parts", "1", "--json"]);
    assert.equal(auditJson.status, 0, auditJson.stderr);
    const auditPayload = JSON.parse(auditJson.stdout) as {
      parts: { database: string; table: string; active_parts: number; part_explosion_warning: boolean }[];
      mutations: unknown[];
      warnings: { warnParts: number; partExplosionTables: number; stuckMutations: number };
    };
    assert.ok(auditPayload.parts.some((p) => p.table === "events" && p.part_explosion_warning === true));
    assert.equal(auditPayload.warnings.warnParts, 1);
    assert.ok(auditPayload.warnings.partExplosionTables >= 1);

    // chdf top --local --path <dbPath> --table ops_cli.query_log --window 1h --by chdf --chdf-only --json
    const topJson = runSub([
      "top", "--local", "--path", dbPath, "--table", "ops_cli.query_log", "--window", "1h", "--by", "chdf", "--chdf-only", "--limit", "5", "--json",
    ]);
    assert.equal(topJson.status, 0, topJson.stderr);
    const topRows = JSON.parse(topJson.stdout) as { chdf_plan_hash: string; executions: number; total_duration_ms: number }[];
    assert.equal(topRows.length, 1);
    assert.equal(topRows[0]!.chdf_plan_hash, "11111111111111111111111111111111");
    assert.equal(topRows[0]!.executions, 1);
    assert.equal(topRows[0]!.total_duration_ms, 2500);

    const topPretty = runSub(["top", "--local", "--path", dbPath, "--table", "ops_cli.query_log", "--window", "1h", "--by", "user"]);
    assert.equal(topPretty.status, 0, topPretty.stderr);
    assert.ok(topPretty.stdout.includes("alice") && topPretty.stdout.includes("bob"), topPretty.stdout);

    // chdf top --local against empty memory chdb without system.query_log fails cleanly with E-NAME guidance
    const missingLog = runSub(["top", "--local"]);
    assert.equal(missingLog.status, 1);
    assert.match(missingLog.stderr, /E-NAME.*system\.query_log/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H3 P1 [fixture]: CLI coerces --bool=true/false, rejects missing flag values, supports export default frame in check/seal, honors --now on pre-attached frames, and resolves unqualified chdf top --table in default db", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-cli-h3-"));
  try {
    const csvPath = join(dir, "ticks.csv");
    writeFileSync(csvPath, "sym,px\nAAPL,100\nMSFT,200\n", "utf8");
    const indexPath = resolve(ROOT, "src/index.ts").replace(/\\/g, "/");
    const chdbPath = resolve(ROOT, "src/chdb.ts").replace(/\\/g, "/");

    // 1. Boolean flag coercion (--json=true, --json=false, --json=invalid)
    const boolTrue = captureIo();
    assert.equal(await runCli(["head", "--file", csvPath, "--json=true"], boolTrue.io), 0, boolTrue.err.join("\n"));
    assert.equal((JSON.parse(boolTrue.out.join("\n")) as unknown[]).length, 2);

    const boolFalse = captureIo();
    assert.equal(await runCli(["head", "--file", csvPath, "--json=false"], boolFalse.io), 0, boolFalse.err.join("\n"));
    assert.ok(boolFalse.out.join("\n").includes("─┼─"), "--json=false must emit pretty table, not JSON");

    const boolInvalid = captureIo();
    assert.equal(await runCli(["head", "--file", csvPath, "--json=invalid"], boolInvalid.io), 1);
    assert.match(boolInvalid.err.join("\n"), /E-TYPE.*--json/);

    // 2. Missing value on non-boolean value flags and --param (at end or followed by another --flag)
    for (const [argv, flag] of [
      [["head", "--file", csvPath, "--limit"], "--limit"],
      [["head", "--file", "--json"], "--file"],
      [["run", "q.ts", "--param"], "--param"],
      [["run", "q.ts", "--param", "--json"], "--param"],
    ] as const) {
      const io = captureIo();
      assert.equal(await runCli(argv, io.io), 1, `expected failure for ${argv.join(" ")}`);
      assert.match(io.err.join("\n"), new RegExp(`E-TYPE.*${flag} requires a value`));
    }

    // 3. Single `export default frame` in `chdf check` and `chdf seal`
    const defMod = join(dir, "default-frame.ts");
    writeFileSync(
      defMod,
      [
        `import { t, tableRef } from ${JSON.stringify(indexPath)};`,
        `export default tableRef("market", "ticks", { sym: t.String, px: t.Float64 }).filter((r) => r.px.gt(0));`,
      ].join("\n"),
      "utf8",
    );
    const chk = captureIo();
    assert.equal(await runCli(["check", defMod, "--json"], chk.io), 0, chk.err.join("\n"));
    const chkJson = JSON.parse(chk.out.join("\n")) as { ok: number; failed: number; queries: { alias: string; ok: boolean }[] };
    assert.equal(chkJson.ok, 1);
    assert.equal(chkJson.failed, 0);
    assert.equal(chkJson.queries[0]!.alias, "default");

    const sealOut = join(dir, "sealed");
    const sl = captureIo();
    assert.equal(await runCli(["seal", defMod, "--target", "direct", "--out", sealOut], sl.io), 0, sl.err.join("\n"));
    assert.match(sl.out.join("\n"), /Sealed 1 query\(ies\) \[direct\]/);

    // 4. Honor --now <iso> on a pre-attached Frame in `chdf run` (live embedded chdb!)
    const sourcesPath = resolve(ROOT, "src/sources.ts").replace(/\\/g, "/");
    const tsCsv = join(dir, "events_h3.csv");
    writeFileSync(tsCsv, "id,ts\nearly,2026-10-05 11:30:00\nlate,2026-10-05 14:00:00\n", "utf8");
    const preAttachedMod = join(dir, "pre-attached.ts");
    writeFileSync(
      preAttachedMod,
      [
        `import { ago, asc, now, t } from ${JSON.stringify(indexPath)};`,
        `import { connectLocal } from ${JSON.stringify(chdbPath)};`,
        `import { fileExpr, openSource } from ${JSON.stringify(sourcesPath)};`,
        `const conn = await connectLocal();`,
        `const src = await openSource(conn, fileExpr(${JSON.stringify(tsCsv)}));`,
        `export default src.assign((r) => ({ tsUtc: r.ts.cast(t.DateTime("UTC")) })).filter((r) => [r.tsUtc.ge(ago("1h")), r.tsUtc.le(now())]).sortBy(asc("id"));`,
      ].join("\n"),
      "utf8",
    );
    // Run in subprocess so chdb session is clean and isolated
    const { spawnSync } = await import("node:child_process");
    const cliEntry = resolve(ROOT, "src/cli.ts");
    const runSub = (args: readonly string[]) =>
      spawnSync(process.execPath, [cliEntry, ...args], { cwd: ROOT, encoding: "utf8" });

    const rLate = runSub(["run", preAttachedMod, "--now", "2026-10-05T14:30:00Z", "--json"]);
    assert.equal(rLate.status, 0, rLate.stderr);
    const lateRows = JSON.parse(rLate.stdout) as { id: string }[];
    assert.deepEqual(
      lateRows.map((r) => r.id),
      ["late"],
      "pre-attached frame must honor --now 14:30Z",
    );

    const rEarly = runSub(["run", preAttachedMod, "--now", "2026-10-05T12:00:00Z", "--json"]);
    assert.equal(rEarly.status, 0, rEarly.stderr);
    const earlyRows = JSON.parse(rEarly.stdout) as { id: string }[];
    assert.deepEqual(
      earlyRows.map((r) => r.id),
      ["early"],
      "pre-attached frame must honor --now 12:00Z",
    );

    // 5. `chdf top --table <unqualified>` resolves table in currentDatabase() (`default`), not hardcoded `system`
    const dbPath = join(dir, "chdb_top_default");
    const chdbModUrl = new URL("../src/chdb.ts", import.meta.url).href;
    const seedDefault = `
      const { createChdbTransport } = await import(${JSON.stringify(chdbModUrl)});
      const tr = createChdbTransport({ path: ${JSON.stringify(dbPath)} });
      try {
        await tr.exec(\`CREATE TABLE default.my_qlog (
          type String,
          event_time DateTime('UTC'),
          query_id String,
          normalized_query_hash UInt64,
          query_duration_ms UInt64,
          read_rows UInt64,
          read_bytes UInt64,
          result_rows UInt64,
          memory_usage UInt64,
          user String,
          log_comment String,
          exception_code Int32,
          query String
        ) ENGINE = MergeTree ORDER BY event_time\`);
        await tr.exec(\`INSERT INTO default.my_qlog VALUES
          ('QueryFinish', now() - INTERVAL 2 MINUTE, 'q1', 777, 1234, 5000, 40000, 10, 1000000, 'alice', 'chdf:cli req=9', 0, 'SELECT 1')\`);
      } finally {
        await tr.close();
      }
    `;
    const seeded = spawnSync(process.execPath, ["--input-type=module", "-e", seedDefault], { encoding: "utf8" });
    assert.equal(seeded.status, 0, seeded.stderr);

    const topUnqual = runSub(["top", "--local", "--path", dbPath, "--table", "my_qlog", "--window", "1h", "--by", "chdf", "--json"]);
    assert.equal(topUnqual.status, 0, topUnqual.stderr);
    const topRows = JSON.parse(topUnqual.stdout) as { chdf_plan_hash: string; executions: number }[];
    assert.equal(topRows.length, 1);
    assert.equal(topRows[0]!.chdf_plan_hash, "cli");
    assert.equal(topRows[0]!.executions, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("§12.4, L10 [fixture]: chdf seal --sign-key-env and --sign-key-id write manifest.sig and verify end-to-end (decision 0142)", async () => {
  const { readFileSync } = await import("node:fs");
  const { verifyManifest } = await import("../src/sealed.ts");
  const dir = mkdtempSync(join(tmpdir(), "chdf-cli-seal-sign-"));
  const prevKey = process.env["CHDF_SIGN_KEY"];
  try {
    const indexPath = resolve(ROOT, "src/index.ts").replace(/\\/g, "/");
    const modPath = join(dir, "queries.ts");
    const outDir = join(dir, "sealed");
    writeFileSync(
      modPath,
      [
        `import { param, t, tableRef } from ${JSON.stringify(indexPath)};`,
        `const orders = tableRef("shop", "orders", { id: t.UInt32, tenant: t.String });`,
        `export const queries = { by_tenant: orders.filter((r) => r.tenant.eq(param("tenant"))).select("id") };`,
      ].join("\n"),
      "utf8",
    );

    // 1. Missing env var fails with E-TYPE and exit code 1.
    delete process.env["CHDF_SIGN_KEY"];
    const missingEnv = captureIo();
    assert.equal(await runCli(["seal", modPath, "--target", "endpoints", "--out", outDir, "--sign-key-env", "CHDF_SIGN_KEY"], missingEnv.io), 1);
    assert.match(missingEnv.err.join("\n"), /E-TYPE.*CHDF_SIGN_KEY.*unset or empty/);

    // 2. --sign-key-id without --sign-key-env fails with E-TYPE.
    const missingFlag = captureIo();
    assert.equal(await runCli(["seal", modPath, "--target", "endpoints", "--out", outDir, "--sign-key-id", "prod-2026"], missingFlag.io), 1);
    assert.match(missingFlag.err.join("\n"), /E-TYPE.*--sign-key-env/);

    // 3. Valid --sign-key-env + --sign-key-id emits manifest.json (sealVersion 1.0) and manifest.sig.
    process.env["CHDF_SIGN_KEY"] = "ci-hmac-secret-2026";
    const okRun = captureIo();
    assert.equal(
      await runCli(
        ["seal", modPath, "--target", "endpoints", "--out", outDir, "--sign-key-env", "CHDF_SIGN_KEY", "--sign-key-id", "prod-2026"],
        okRun.io,
      ),
      0,
      okRun.err.join("\n"),
    );
    assert.match(okRun.out.join("\n"), /manifest\.sig/);
    const manifestJson = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"));
    const sigText = readFileSync(join(outDir, "manifest.sig"), "utf8");
    const sigObj = JSON.parse(sigText) as { alg: string; keyId: string; sig: string };
    assert.equal(manifestJson.sealVersion, "1.0");
    assert.equal(sigObj.alg, "hmac-sha256");
    assert.equal(sigObj.keyId, "prod-2026");

    const verified = verifyManifest(manifestJson, {
      signature: sigText,
      verifyKey: "ci-hmac-secret-2026",
      keyId: "prod-2026",
    });
    assert.equal(verified.sealVersion, "1.0");
    assert.equal(verified.queries.length, 1);
  } finally {
    if (prevKey === undefined) delete process.env["CHDF_SIGN_KEY"];
    else process.env["CHDF_SIGN_KEY"] = prevKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L8 [fixture]: Wave G2 CLI supports --password-stdin, --token-stdin, and env vars while warning on argv credentials (§12.6)", async () => {
  const { createServer } = await import("node:http");

  const enc = new TextEncoder();
  const rbStr = (s: string): number[] => {
    const b = [...enc.encode(s)];
    return [b.length, ...b];
  };
  const probePayload = new Uint8Array([
    3,
    ...rbStr("server_version"), ...rbStr("server_timezone"), ...rbStr("settings_list"),
    ...rbStr("String"), ...rbStr("String"), ...rbStr("Array(Tuple(String, String, UInt8))"),
    ...rbStr("26.8.1.1"), ...rbStr("UTC"), 0,
  ]);

  const seenAuthHeaders: string[] = [];
  const server = createServer((req, res) => {
    seenAuthHeaders.push(req.headers["authorization"] ?? "");
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(Buffer.from(probePayload));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = `http://127.0.0.1:${addr.port}`;

  const prevUser = process.env["CHDF_USER"];
  const prevPass = process.env["CHDF_PASSWORD"];
  const prevTok = process.env["CHDF_TOKEN"];
  try {
    delete process.env["CHDF_USER"];
    delete process.env["CHDF_PASSWORD"];
    delete process.env["CHDF_TOKEN"];

    // 1. --password-stdin reads secret cleanly with zero argv stderr warning.
    const pwStdin = captureIo();
    pwStdin.io.readStdin = async () => "p@ss-from-stdin\n";
    assert.equal(await runCli(["doctor", "--url", url, "--user", "alice", "--password-stdin"], pwStdin.io), 0, pwStdin.err.join("\n"));
    assert.equal(pwStdin.err.length, 0);
    assert.equal(seenAuthHeaders.at(-1), `Basic ${Buffer.from("alice:p@ss-from-stdin").toString("base64")}`);

    // 2. --token-stdin sends Bearer token cleanly with zero stderr warning.
    const tokStdin = captureIo();
    tokStdin.io.readStdin = () => "jwt-token-stdin\r\n";
    assert.equal(await runCli(["doctor", "--url", url, "--token-stdin"], tokStdin.io), 0, tokStdin.err.join("\n"));
    assert.equal(tokStdin.err.length, 0);
    assert.equal(seenAuthHeaders.at(-1), "Bearer jwt-token-stdin");

    // 3. CHDF_PASSWORD and CHDF_TOKEN env vars work without argv warnings.
    process.env["CHDF_USER"] = "env_user";
    process.env["CHDF_PASSWORD"] = "env_pass";
    const envPw = captureIo();
    assert.equal(await runCli(["doctor", "--url", url], envPw.io), 0, envPw.err.join("\n"));
    assert.equal(envPw.err.length, 0);
    assert.equal(seenAuthHeaders.at(-1), `Basic ${Buffer.from("env_user:env_pass").toString("base64")}`);

    process.env["CHDF_TOKEN"] = "env_bearer";
    const envTok = captureIo();
    assert.equal(await runCli(["doctor", "--url", url], envTok.io), 0, envTok.err.join("\n"));
    assert.equal(envTok.err.length, 0);
    assert.equal(seenAuthHeaders.at(-1), "Bearer env_bearer");
    delete process.env["CHDF_USER"];
    delete process.env["CHDF_PASSWORD"];
    delete process.env["CHDF_TOKEN"];

    // 4. --password / --token on argv emit stderr warning while still functioning.
    const warnPw = captureIo();
    assert.equal(await runCli(["doctor", "--url", url, "--user", "bob", "--password", "argv_pw"], warnPw.io), 0);
    assert.match(warnPw.err.join("\n"), /--password.*--password-stdin.*CHDF_PASSWORD/);

    const warnTok = captureIo();
    assert.equal(await runCli(["doctor", "--url", url, "--token", "argv_tok"], warnTok.io), 0);
    assert.match(warnTok.err.join("\n"), /--token.*--token-stdin.*CHDF_TOKEN/);

    // 5. Invalid combinations & empty --token-stdin reject with E-TYPE.
    const conflictPw = captureIo();
    conflictPw.io.readStdin = () => "x";
    assert.equal(await runCli(["doctor", "--url", url, "--user", "u", "--password", "a", "--password-stdin"], conflictPw.io), 1);
    assert.match(conflictPw.err.join("\n"), /E-TYPE.*Cannot combine --password and --password-stdin/);

    const emptyTok = captureIo();
    emptyTok.io.readStdin = () => "\n";
    assert.equal(await runCli(["doctor", "--url", url, "--token-stdin"], emptyTok.io), 1);
    assert.match(emptyTok.err.join("\n"), /E-TYPE.*empty token/);

    const missingUser = captureIo();
    missingUser.io.readStdin = () => "pw";
    assert.equal(await runCli(["doctor", "--url", url, "--password-stdin"], missingUser.io), 1);
    assert.match(missingUser.err.join("\n"), /E-TYPE.*--user/);
  } finally {
    if (prevUser === undefined) delete process.env["CHDF_USER"]; else process.env["CHDF_USER"] = prevUser;
    if (prevPass === undefined) delete process.env["CHDF_PASSWORD"]; else process.env["CHDF_PASSWORD"] = prevPass;
    if (prevTok === undefined) delete process.env["CHDF_TOKEN"]; else process.env["CHDF_TOKEN"] = prevTok;
    await new Promise<void>((r) => server.close(() => r()));
  }
});

