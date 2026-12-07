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
