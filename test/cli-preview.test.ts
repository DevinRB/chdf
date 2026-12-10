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
