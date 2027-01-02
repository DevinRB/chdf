// Comprehensive end-to-end tests for Wave H6 Issue #811:
// CLI (`src/cli.ts`), `chdf dev` (`src/dev.ts`), and `RAW_WIRE` (`src/wire.ts`) fixes.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { walkArrowStream } from "../src/arrow.ts";
import { connectLocal } from "../src/chdb.ts";
import {
  normalizeEntryHref,
  parseChdbUrl,
  resolveConnectionTarget,
  runCli,
  type CliIo,
} from "../src/cli.ts";
import { createLocalFetchAdapter, normalizeWatchFilename, startDevServer } from "../src/dev.ts";
import { ChdfError } from "../src/errors.ts";
import { fromArrow } from "../src/io.ts";
import { snapshotOf } from "../src/pull.ts";
import { decodeRowBinary } from "../src/rowbinary.ts";
import { createSealedClient } from "../src/sealed.ts";
import { paramText, wireParams } from "../src/wire.ts";
import type { CatalogSnapshot } from "../spec/contracts.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SRC_INDEX = resolve(ROOT, "src/index.ts");

function captureIo(): {
  readonly io: CliIo;
  readonly out: string[];
  readonly err: string[];
  readonly bytes: Uint8Array[];
} {
  const out: string[] = [];
  const err: string[] = [];
  const bytes: Uint8Array[] = [];
  return {
    out,
    err,
    bytes,
    io: {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      stdoutBytes: (b) => bytes.push(b),
    },
  };
}

async function withEnv<T>(patch: Readonly<Record<string, string | undefined>>, fn: () => Promise<T>): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function createSampleParquet(dir: string, filename = "trades.parquet"): Promise<string> {
  const pqPath = join(dir, filename);
  const conn = await connectLocal({ path: ":memory:" });
  try {
    const escapedPath = pqPath.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    await conn.exec(
      `INSERT INTO FUNCTION file('${escapedPath}', 'Parquet') ` +
        `SELECT 'AAPL' AS sym, toInt32(10) AS qty, toFloat64(185.5) AS price ` +
        `UNION ALL SELECT 'MSFT', toInt32(25), toFloat64(420.25) ` +
        `UNION ALL SELECT 'NVDA', toInt32(5), toFloat64(140.0)`,
    );
  } finally {
    await conn.disconnect();
  }
  return pqPath;
}

// ---------------------------------------------------------------------------
// Item 1: `chdf dev` local mode parameter types (`RAW_WIRE` + chdb unescaping)
// ---------------------------------------------------------------------------

test("L8/wire [fixture]: startDevServer local mode executes sealed queries with Date, DateTime, DateTime64, Array, Tuple, Map, Geo, Nullable, and escaped String params", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-params-"));
  try {
    const ddlPath = join(dir, "schema.sql");
    const queriesPath = join(dir, "queries.mjs");
    writeFileSync(
      ddlPath,
      [
        "CREATE DATABASE IF NOT EXISTS p811;",
        "CREATE TABLE p811.one (id UInt8) ENGINE = Memory;",
        "INSERT INTO p811.one VALUES (1);",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      queriesPath,
      `import { param, t, tableRef } from ${JSON.stringify(SRC_INDEX)};
const one = tableRef("p811", "one", { id: t.UInt8 });
export const echoAll = one.select((r) => ({
  id: r.id,
  pDate: param("pDate", t.Date),
  pDate32: param("pDate32", t.Date32),
  pDt: param("pDt", t.DateTime("UTC")),
  pDt64: param("pDt64", t.DateTime64(3, "UTC")),
  pIntArr: param("pIntArr", t.Array(t.Int32)),
  pStrArr: param("pStrArr", t.Array(t.Nullable(t.String))),
  pLitBackN: param("pLitBackN", t.String),
  pEscStr: param("pEscStr", t.String),
}));
`,
      "utf8",
    );

    // 1. Full end-to-end startDevServer -> createSealedHandler -> createLocalFetchAdapter -> chdb
    const handle = await startDevServer({
      port: 0,
      host: "127.0.0.1",
      local: true,
      ddl: ddlPath,
      queries: queriesPath,
      watch: false,
    });
    try {
      const manifest = await (await fetch(`${handle.url}/__chdf/manifest`)).json();
      const client = createSealedClient(manifest, { url: handle.url });
      const tbl = await client.run("echoAll", {
        pDate: "2026-03-15",
        pDate32: "2026-03-15",
        pDt: "2026-03-15T12:34:56Z",
        pDt64: "2026-03-15T12:34:56.789Z",
        pIntArr: [10, 20, 30],
        pStrArr: ["a'b", null, "c\\d", "e\nf", "\\N"],
        pLitBackN: "\\N",
        pEscStr: "line1\nline2\t'q'\\N\\end",
      });

      assert.equal(tbl.numRows, 1);
      const row = tbl.toObjects()[0] as Record<string, unknown>;
      assert.equal(row["id"], 1);
      assert.equal(String(row["pDate"]), "2026-03-15");
      assert.equal(String(row["pDate32"]), "2026-03-15");
      assert.match(String(row["pDt"]), /^2026-03-15T12:34:56/);
      assert.match(String(row["pDt64"]), /^2026-03-15T12:34:56\.789/);
      assert.deepEqual(Array.from(row["pIntArr"] as Iterable<number>), [10, 20, 30]);
      assert.deepEqual(row["pStrArr"], ["a'b", null, "c\\d", "e\nf", "\\N"]);
      assert.equal(row["pLitBackN"], "\\N");
      assert.equal(row["pEscStr"], "line1\nline2\t'q'\\N\\end");
    } finally {
      await handle.close();
    }

    // 2. Direct createLocalFetchAdapter round-trip against real chdb for Tuple, Map, Geo (Point/Ring/Polygon), and Nullable(\N vs \\N)
    const conn = await connectLocal({ path: ":memory:" });
    try {
      const localFetch = createLocalFetchAdapter(conn);
      const wire = wireParams({
        params: [
          { name: "pTup", type: "Tuple(String, Int32)", value: ["it's\\ok\nline2", "42"] },
          {
            name: "pMap",
            type: "Map(String, Int32)",
            value: [
              ["a'k", "7"],
              ["b\\k", "9"],
            ],
          },
          { name: "pPoint", type: "Point", value: ["10.5", "20.25"] },
          {
            name: "pRing",
            type: "Ring",
            value: [
              ["0", "0"],
              ["4", "0"],
              ["4", "4"],
              ["0", "4"],
              ["0", "0"],
            ],
          },
          {
            name: "pPoly",
            type: "Polygon",
            value: [
              [
                ["0", "0"],
                ["4", "0"],
                ["4", "4"],
                ["0", "4"],
                ["0", "0"],
              ],
            ],
          },
          { name: "pNullStr", type: "Nullable(String)", value: null },
          { name: "pLitNull", type: "Nullable(String)", value: "\\N" },
          { name: "pNullInt", type: "Nullable(Int32)", value: null },
          { name: "pIntVal", type: "Nullable(Int32)", value: "17" },
        ],
      });
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(wire)) qs.set(`param_${k}`, paramText(v));
      const sql = [
        "SELECT",
        "  {pTup:Tuple(String, Int32)} AS pTup,",
        "  {pMap:Map(String, Int32)} AS pMap,",
        "  {pPoint:Point} AS pPoint,",
        "  {pRing:Ring} AS pRing,",
        "  {pPoly:Polygon} AS pPoly,",
        "  {pNullStr:Nullable(String)} AS pNullStr,",
        "  {pLitNull:Nullable(String)} AS pLitNull,",
        "  {pNullInt:Nullable(Int32)} AS pNullInt,",
        "  {pIntVal:Nullable(Int32)} AS pIntVal",
        "FORMAT RowBinaryWithNamesAndTypes",
      ].join("\n");
      const resp = await localFetch(`http://chdf-local.invalid/?${qs.toString()}`, {
        method: "POST",
        headers: { "content-type": "text/plain; charset=utf-8" },
        body: sql,
      });
      assert.equal(resp.status, 200, await resp.clone().text());
      const buf = new Uint8Array(await resp.arrayBuffer());
      const decoded = decodeRowBinary(buf, {
        queryId: "h6-811",
        planHash: "h6-811",
        complete: true,
        order: "arbitrary",
        approximate: [],
        cache: "none",
        advice: [],
        ledger: { laws: [], entries: [] },
      });
      assert.equal(decoded.numRows, 1);
      const row = decoded.toObjects()[0] as Record<string, unknown>;
      assert.deepEqual(row["pTup"], ["it's\\ok\nline2", 42]);
      assert.deepEqual(
        row["pMap"] instanceof Map ? Object.fromEntries(row["pMap"]) : row["pMap"],
        { "a'k": 7, "b\\k": 9 },
      );
      assert.deepEqual(row["pPoint"], [10.5, 20.25]);
      assert.deepEqual(row["pRing"], [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
        [0, 0],
      ]);
      assert.deepEqual(row["pPoly"], [
        [
          [0, 0],
          [4, 0],
          [4, 4],
          [0, 4],
          [0, 0],
        ],
      ]);
      assert.equal(row["pNullStr"], null);
      assert.equal(row["pLitNull"], "\\N");
      assert.equal(row["pNullInt"], null);
      assert.equal(row["pIntVal"], 17);
    } finally {
      await conn.disconnect();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 2: `chdf dev` --local / --path precedence over CHDF_URL & contradictions
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: chdf dev --local and --path ignore CHDF_URL, reject --local/--path with --url, and accept CHDF_URL=chdb://", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-local-"));
  let remoteHits = 0;
  const mockRemote = createServer((_req, res) => {
    remoteHits++;
    res.statusCode = 500;
    res.end("remote server must not be contacted");
  });
  await new Promise<void>((r) => mockRemote.listen(0, "127.0.0.1", () => r()));
  const mockPort = (mockRemote.address() as AddressInfo).port;
  const mockUrl = `http://127.0.0.1:${mockPort}`;

  try {
    const ddlPath = join(dir, "ddl.sql");
    writeFileSync(ddlPath, "CREATE DATABASE IF NOT EXISTS loc811; CREATE TABLE loc811.t (x UInt8) ENGINE = Memory; INSERT INTO loc811.t VALUES (7);", "utf8");

    // 1. startDevServer rejects contradictory local+url and path+url
    await assert.rejects(
      () => startDevServer({ local: true, url: mockUrl, port: 0 }),
      (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
    );
    await assert.rejects(
      () => startDevServer({ path: join(dir, "db1"), url: mockUrl, port: 0 }),
      (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
    );

    // 2. CLI `chdf dev --local` ignores CHDF_URL and runs DDL locally
    await withEnv({ CHDF_URL: mockUrl }, async () => {
      const ac = new AbortController();
      const cap = captureIo();
      const p = runCli(["dev", "--local", "--ddl", ddlPath, "--port", "0", "--no-watch"], {
        ...cap.io,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 180);
      assert.equal(await p, 0, cap.err.join("\n"));
      assert.match(cap.out.join("\n"), /mode=local/);
      assert.equal(remoteHits, 0, "CHDF_URL must not be contacted when --local is passed");
    });

    // 3. CLI `chdf dev --path <dir>` ignores CHDF_URL and runs locally
    const dbPath = join(dir, "persisted.chdb");
    await withEnv({ CHDF_URL: mockUrl }, async () => {
      const ac = new AbortController();
      const cap = captureIo();
      const p = runCli(["dev", "--path", dbPath, "--ddl", ddlPath, "--port", "0", "--no-watch"], {
        ...cap.io,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 180);
      assert.equal(await p, 0, cap.err.join("\n"));
      assert.match(cap.out.join("\n"), /mode=local/);
      assert.equal(remoteHits, 0, "CHDF_URL must not be contacted when --path is passed");
    });

    // 4. CLI rejects `--local --url` with E-TYPE
    const badCap = captureIo();
    assert.equal(await runCli(["dev", "--local", "--url", mockUrl, "--port", "0"], badCap.io), 1);
    assert.match(badCap.err.join("\n"), /E-TYPE/);

    // 5. CLI `CHDF_URL=chdb://:memory:` boots in local mode cleanly
    await withEnv({ CHDF_URL: "chdb://:memory:" }, async () => {
      const ac = new AbortController();
      const cap = captureIo();
      const p = runCli(["dev", "--port", "0", "--no-watch"], { ...cap.io, signal: ac.signal });
      setTimeout(() => ac.abort(), 180);
      assert.equal(await p, 0, cap.err.join("\n"));
      assert.match(cap.out.join("\n"), /mode=local/);
    });
  } finally {
    mockRemote.closeAllConnections?.();
    await new Promise<void>((r) => mockRemote.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 3: `chdf dev` selective --ddl / --seed re-execution on hot reload
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: startDevServer skips unchanged --ddl and --seed on --queries hot reload and only re-runs when DDL or seed changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-ddl-reload-"));
  try {
    const ddlPath = join(dir, "schema.sql");
    const seedPath = join(dir, "seed.sql");
    const queriesPath = join(dir, "queries.mjs");

    // Intentionally NO `IF NOT EXISTS` and NO `TRUNCATE`: re-running DDL on query edits would crash!
    writeFileSync(
      ddlPath,
      [
        "CREATE DATABASE IF NOT EXISTS hot811;",
        "CREATE TABLE hot811.items (id UInt32, name String) ENGINE = MergeTree ORDER BY id;",
        "INSERT INTO hot811.items VALUES (1, 'alpha'), (2, 'beta');",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      seedPath,
      "CREATE TABLE hot811.extra (k String) ENGINE = Memory;",
      "utf8",
    );
    writeFileSync(
      queriesPath,
      `import { count, t, tableRef } from ${JSON.stringify(SRC_INDEX)};
const items = tableRef("hot811", "items", { id: t.UInt32, name: t.String });
export const total = items.agg(() => ({ n: count() }));
`,
      "utf8",
    );

    const handle = await startDevServer({
      port: 0,
      host: "127.0.0.1",
      local: true,
      ddl: ddlPath,
      seed: seedPath,
      queries: queriesPath,
      watch: false,
    });
    try {
      const runTotal = async (): Promise<bigint> => {
        const manifest = await (await fetch(`${handle.url}/__chdf/manifest`)).json();
        const client = createSealedClient(manifest, { url: handle.url });
        const tbl = await client.run("total");
        return tbl.col("n").get(0) as bigint;
      };

      assert.equal(await runTotal(), 2n);

      // Edit queries.mjs ONLY -> must NOT re-run DDL (no TABLE_ALREADY_EXISTS) and must NOT duplicate INSERT rows!
      writeFileSync(
        queriesPath,
        `import { count, t, tableRef } from ${JSON.stringify(SRC_INDEX)};
const items = tableRef("hot811", "items", { id: t.UInt32, name: t.String });
export const total = items.agg(() => ({ n: count() }));
export const list = items.sortBy("id");
`,
        "utf8",
      );
      const st1 = await handle.reload();
      assert.equal(st1.ok, true, st1.lastError);
      assert.equal(st1.queries.length, 2);
      assert.equal(await runTotal(), 2n, "query edit must not duplicate seeded rows");

      // Edit seed.sql ONLY -> must NOT re-run DDL (no TABLE_ALREADY_EXISTS), SHOULD create new seeded table
      writeFileSync(
        seedPath,
        "CREATE TABLE hot811.extra (k String) ENGINE = Memory;\nCREATE TABLE hot811.extra2 (v Int32) ENGINE = Memory;",
        "utf8",
      );
      const st2 = await handle.reload();
      assert.equal(st2.ok, true, st2.lastError);
      assert.equal(await runTotal(), 2n);

      // Edit ddl.sql -> SHOULD re-run DDL and insert the third row
      writeFileSync(
        ddlPath,
        [
          "DROP TABLE IF EXISTS hot811.items;",
          "CREATE TABLE hot811.items (id UInt32, name String) ENGINE = MergeTree ORDER BY id;",
          "INSERT INTO hot811.items VALUES (1, 'alpha'), (2, 'beta'), (3, 'gamma');",
        ].join("\n"),
        "utf8",
      );
      const st3 = await handle.reload();
      assert.equal(st3.ok, true, st3.lastError);
      assert.equal(await runTotal(), 3n, "editing DDL file must re-apply DDL");
    } finally {
      await handle.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 4: `runReload()` coalescing/close safety & `server.listen()` leak fix
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: startDevServer coalesces concurrent reload() calls, guards close(), and releases conn on EADDRINUSE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-race-"));
  try {
    const queriesPath = join(dir, "queries.mjs");
    writeFileSync(
      queriesPath,
      `import { t, tableRef } from ${JSON.stringify(SRC_INDEX)};
export const q1 = tableRef("system", "one", { dummy: t.UInt8 });
`,
      "utf8",
    );

    const handle = await startDevServer({
      port: 0,
      host: "127.0.0.1",
      local: true,
      queries: queriesPath,
      watch: false,
    });
    try {
      // Concurrent reloads coalesce cleanly without racing
      const [s1, s2, s3] = await Promise.all([handle.reload(), handle.reload(), handle.reload()]);
      assert.equal(s1.ok, true);
      assert.equal(s2.ok, true);
      assert.equal(s3.ok, true);
      assert.ok(s3.reloadCount >= 2 && s3.reloadCount <= 4);
    } finally {
      await handle.close();
    }

    // Reload after close() does not mutate reloadCount or throw
    const countAfterClose = handle.status().reloadCount;
    const postClose = await handle.reload();
    assert.equal(postClose.reloadCount, countAfterClose);

    // EADDRINUSE rejects cleanly AND disconnects its chdb session so a different persistent path opens cleanly
    const blocker = createServer((_req, res) => res.end("busy"));
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    const occupiedPort = (blocker.address() as AddressInfo).port;
    try {
      const persistPath = join(dir, "eaddrinuse.chdb");
      await assert.rejects(
        () =>
          startDevServer({
            port: occupiedPort,
            host: "127.0.0.1",
            local: true,
            path: persistPath,
            watch: false,
          }),
        (err: unknown) => Boolean(err && typeof err === "object" && (err as { code?: string }).code === "EADDRINUSE"),
      );

      // Opening a DIFFERENT chdb data directory immediately succeeds ONLY if conn.disconnect() ran on EADDRINUSE!
      const otherConn = await connectLocal({ path: join(dir, "other.chdb") });
      await otherConn.disconnect();
    } finally {
      blocker.closeAllConnections?.();
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 5: `parameterOptions` and `export default { q1, q2 }` query maps
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: startDevServer forwards export const parameterOptions and seals export default query maps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-exports-"));
  try {
    const ddlPath = join(dir, "schema.sql");
    const queriesPath = join(dir, "queries.mjs");
    writeFileSync(
      ddlPath,
      [
        "CREATE DATABASE IF NOT EXISTS exp811;",
        "CREATE TABLE exp811.t (region String, v Int32) ENGINE = Memory;",
        "INSERT INTO exp811.t VALUES ('us', 10), ('eu', 20);",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      queriesPath,
      `import { param, t, tableRef } from ${JSON.stringify(SRC_INDEX)};
const tbl = tableRef("exp811", "t", { region: t.String, v: t.Int32 });
export const parameterOptions = {
  byRegion: {
    region: tbl.distinctValues("region"),
  },
};
export default {
  byRegion: tbl.filter((r) => r.region.eq(param("region", t.String))),
  allRows: tbl.sortBy("region"),
};
export const maxVal = tbl.agg((r) => ({ m: r.v.max() }));
`,
      "utf8",
    );

    const handle = await startDevServer({
      port: 0,
      host: "127.0.0.1",
      local: true,
      ddl: ddlPath,
      queries: queriesPath,
      watch: false,
    });
    try {
      const aliases = handle.status().queries.map((q) => q.alias).sort();
      assert.ok(aliases.includes("allRows"), JSON.stringify(aliases));
      assert.ok(aliases.includes("byRegion"), JSON.stringify(aliases));
      assert.ok(aliases.includes("maxVal"), JSON.stringify(aliases));

      const manifest = (await (await fetch(`${handle.url}/__chdf/manifest`)).json()) as {
        queries: readonly { alias: string; parameters: readonly { name: string; options?: string }[] }[];
      };
      const byRegionEntry = manifest.queries.find((q) => q.alias === "byRegion")!;
      const regionParam = byRegionEntry.parameters.find((p) => p.name === "region");
      assert.ok(regionParam?.options, "parameterOptions must attach options hash to byRegion.region");

      const client = createSealedClient(manifest as never, { url: handle.url });
      const okTbl = await client.run("byRegion", { region: "us" });
      assert.equal(okTbl.numRows, 1);
      assert.equal(okTbl.col("v").get(0), 10);

      // Querying sealed parameterOptions endpoint directly returns live option values from chdb
      const optsTbl = await client.options("byRegion", "region");
      const optVals = [...optsTbl.col("value").toArray()].sort();
      assert.deepEqual(optVals, ["eu", "us"]);

      // Named export merged alongside default map also works
      const maxTbl = await client.run("maxVal");
      assert.equal(maxTbl.col("m").get(0), 20);
    } finally {
      await handle.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 6: `--file-format` separation from output `--format` in `query` & `run`
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: --file-format separates input ClickHouse file format from output --format in chdf query and chdf run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-fmt-"));
  try {
    const pqPath = await createSampleParquet(dir, "trades.parquet");
    const customCsvPath = join(dir, "trades.dat");
    writeFileSync(customCsvPath, "sym,qty,price\nAAPL,10,185.5\nMSFT,25,420.25\n", "utf8");

    // 1. chdf query --file trades.parquet --format markdown (auto-infers Parquet input, outputs Markdown)
    const pqMd = captureIo();
    assert.equal(await runCli(["query", "--file", pqPath, "--format", "markdown", "df.sortBy('sym')"], pqMd.io), 0, pqMd.err.join("\n"));
    const mdOut = pqMd.out.join("\n");
    assert.match(mdOut, /\|\s*sym\s*\|\s*qty\s*\|\s*price\s*\|/);
    assert.match(mdOut, /AAPL/);
    assert.match(mdOut, /NVDA/);

    // 2. chdf query --file trades.parquet --format arrow (outputs raw ArrowStream binary)
    const pqArrow = captureIo();
    assert.equal(await runCli(["query", "--file", pqPath, "--format", "arrow", "df.sortBy('sym')"], pqArrow.io), 0, pqArrow.err.join("\n"));
    assert.deepEqual(pqArrow.out, []);
    const arrowBuf = Buffer.concat(pqArrow.bytes.map((b) => Buffer.from(b)));
    assert.equal(walkArrowStream(arrowBuf).end, "eos");
    const decodedQ = fromArrow(arrowBuf);
    assert.equal(decodedQ.numRows, 3);
    assert.deepEqual([...decodedQ.col("sym").toArray()], ["AAPL", "MSFT", "NVDA"]);

    // 3. chdf query --file trades.dat --file-format CSVWithNames --local --format tsv
    const csvTsv = captureIo();
    assert.equal(
      await runCli(["query", "--file", customCsvPath, "--file-format", "CSVWithNames", "--local", "--format", "tsv", "df.sortBy('sym')"], csvTsv.io),
      0,
      csvTsv.err.join("\n"),
    );
    assert.match(csvTsv.out.join("\n"), /^sym\tqty\tprice\nAAPL\t10\t185\.5\nMSFT\t25\t420\.25$/);

    // 4. chdf run <mod> <fn> --file trades.parquet --format arrow AND --format markdown
    const modPath = join(dir, "q.mjs");
    writeFileSync(
      modPath,
      `export const bySym = (df) => df.sortBy("sym");\n`,
      "utf8",
    );
    const runArrow = captureIo();
    assert.equal(await runCli(["run", modPath, "bySym", "--file", pqPath, "--format", "arrow"], runArrow.io), 0, runArrow.err.join("\n"));
    const runBuf = Buffer.concat(runArrow.bytes.map((b) => Buffer.from(b)));
    assert.equal(walkArrowStream(runBuf).end, "eos");
    const decodedRun = fromArrow(runBuf);
    assert.equal(decodedRun.numRows, 3);
    assert.deepEqual([...decodedRun.col("sym").toArray()], ["AAPL", "MSFT", "NVDA"]);

    const runMd = captureIo();
    assert.equal(
      await runCli(["run", modPath, "bySym", "--file", customCsvPath, "--file-format", "CSVWithNames", "--format", "markdown"], runMd.io),
      0,
      runMd.err.join("\n"),
    );
    assert.match(runMd.out.join("\n"), /\|\s*sym\s*\|\s*qty\s*\|\s*price\s*\|/);
    assert.match(runMd.out.join("\n"), /MSFT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 7: `chdf mcp --file <path>` registers and queries the file via chDB
// ---------------------------------------------------------------------------

test("L8 [fixture]: chdf mcp --local --file registers Parquet/CSV files as queryable views in catalog and serves MCP tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-mcp-file-"));
  try {
    const pqPath = await createSampleParquet(dir, "trades.parquet");

    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (c) => chunks.push(String(c)));
    const cap = captureIo();

    const p = runCli(["mcp", "--local", "--file", pqPath, "--allow-safe-plans"], {
      ...cap.io,
      input,
      output,
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tables", arguments: {} } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "describe_table", arguments: { database: "default", table: "trades" } } })}\n`);
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "sample_column_values", arguments: { database: "default", table: "trades", column: "sym", limit: 10 } },
      })}\n`,
    );
    input.end();

    assert.equal(await p, 0, cap.err.join("\n"));
    const responses = chunks
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: number; result?: { isError?: boolean; structuredContent?: Record<string, unknown> } });

    assert.equal(responses.length, 4);
    const listRes = responses[1]!.result!.structuredContent as { count: number; tables: { database: string; table: string }[] };
    assert.ok(listRes.count >= 1, JSON.stringify(listRes));
    assert.ok(listRes.tables.some((tb) => tb.database === "default" && tb.table === "trades"), JSON.stringify(listRes));

    const descRes = responses[2]!.result!.structuredContent as { columns: { name: string }[] };
    assert.deepEqual(
      descRes.columns.map((c) => c.name),
      ["sym", "qty", "price"],
    );

    const sampleRes = responses[3]!.result!.structuredContent as { values: unknown[] };
    assert.equal(responses[3]!.result!.isError, undefined);
    assert.ok(sampleRes.values.length === 3, JSON.stringify(sampleRes));

    // Remote --url + --file is cleanly refused with E-CAPABILITY
    const badMcp = captureIo();
    assert.equal(await runCli(["mcp", "--url", "http://127.0.0.1:8123", "--file", pqPath], badMcp.io), 1);
    assert.match(badMcp.err.join("\n"), /E-CAPABILITY/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 8: Unified `resolveConnectionTarget()`, `CHDF_URL`, and `chdb://`
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: resolveConnectionTarget and parseChdbUrl honor CHDF_URL and chdb:// consistently across query, repl, mcp, pull, doctor, and migrate", async () => {
  // 1. Unit checks for parseChdbUrl & resolveConnectionTarget
  assert.equal(parseChdbUrl("chdb://:memory:"), ":memory:");
  assert.equal(parseChdbUrl("chdb://memory"), ":memory:");
  assert.equal(parseChdbUrl("chdb:///tmp/my.chdb"), "/tmp/my.chdb");
  assert.equal(parseChdbUrl("chdb://./rel.chdb"), "./rel.chdb");
  assert.equal(parseChdbUrl("https://play.clickhouse.com"), undefined);

  assert.deepEqual(resolveConnectionTarget({ local: true }, { CHDF_URL: "https://remote.invalid" }), {
    mode: "local",
    path: ":memory:",
    source: "flag",
    explicit: true,
  });
  assert.deepEqual(resolveConnectionTarget({ path: "/data/x" }, { CHDF_URL: "https://remote.invalid" }), {
    mode: "local",
    path: "/data/x",
    source: "flag",
    explicit: true,
  });
  assert.deepEqual(resolveConnectionTarget({}, { CHDF_URL: "chdb:///tmp/env.chdb" }), {
    mode: "local",
    path: "/tmp/env.chdb",
    url: "chdb:///tmp/env.chdb",
    source: "env",
    explicit: false,
  });
  assert.deepEqual(resolveConnectionTarget({}, { CHDF_URL: "https://remote.invalid" }), {
    mode: "remote",
    path: ":memory:",
    url: "https://remote.invalid",
    source: "env",
    explicit: false,
  });
  assert.deepEqual(resolveConnectionTarget({}, { CHDF_URL: "https://remote.invalid" }, { ignoreEnv: true }), {
    mode: "none",
    path: ":memory:",
    source: "none",
    explicit: false,
  });
  assert.throws(
    () => resolveConnectionTarget({ local: true, url: "https://remote.invalid" }, {}),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () => resolveConnectionTarget({ path: "/data/x", url: "https://remote.invalid" }, {}),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );

  // 2. End-to-end CHDF_URL=chdb://<persisted-path> across query, repl, mcp, pull, migrate
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-chdb-url-"));
  try {
    const dbDir = join(dir, "store.chdb");
    const setupConn = await connectLocal({ path: dbDir });
    try {
      await setupConn.exec("CREATE DATABASE IF NOT EXISTS envdb");
      await setupConn.exec("CREATE TABLE envdb.metrics (k String, v Int32) ENGINE = MergeTree ORDER BY k");
      await setupConn.exec("INSERT INTO envdb.metrics VALUES ('cpu', 42), ('mem', 88)");
    } finally {
      await setupConn.disconnect();
    }

    const chdbUrl = `chdb://${dbDir}`;
    await withEnv({ CHDF_URL: chdbUrl }, async () => {
      // chdf query honors CHDF_URL=chdb://
      const qCap = captureIo();
      assert.equal(await runCli(["query", "--db", "envdb", "--format", "json", "db.envdb.metrics.sortBy('k')"], qCap.io), 0, qCap.err.join("\n"));
      const qRows = JSON.parse(qCap.out.join("\n")) as { k: string; v: number }[];
      assert.deepEqual(qRows, [
        { k: "cpu", v: 42 },
        { k: "mem", v: 88 },
      ]);

      // chdf repl honors CHDF_URL=chdb://
      const replIn = new PassThrough();
      const replOut = new PassThrough();
      const replChunks: string[] = [];
      replOut.on("data", (c) => replChunks.push(String(c)));
      const replCap = captureIo();
      const replP = runCli(["repl", "--db", "envdb"], { ...replCap.io, input: replIn, output: replOut });
      replIn.write(".tables\n.exit\n");
      replIn.end();
      assert.equal(await replP, 0, replCap.err.join("\n"));
      assert.ok(replChunks.join("").includes("envdb.metrics"), replChunks.join(""));

      // chdf mcp honors CHDF_URL=chdb://
      const mcpIn = new PassThrough();
      const mcpOut = new PassThrough();
      const mcpChunks: string[] = [];
      mcpOut.on("data", (c) => mcpChunks.push(String(c)));
      const mcpCap = captureIo();
      const mcpP = runCli(["mcp", "--db", "envdb"], { ...mcpCap.io, input: mcpIn, output: mcpOut });
      mcpIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`);
      mcpIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tables", arguments: {} } })}\n`);
      mcpIn.end();
      assert.equal(await mcpP, 0, mcpCap.err.join("\n"));
      const mcpParsed = mcpChunks.join("").trim().split("\n").map((l) => JSON.parse(l) as { result?: { structuredContent?: { tables: { database: string; table: string }[] } } });
      assert.ok(mcpParsed[1]!.result!.structuredContent!.tables.some((t) => t.database === "envdb" && t.table === "metrics"));

      // chdf pull honors CHDF_URL=chdb://
      const snapOut = join(dir, "pulled.json");
      const pullCap = captureIo();
      assert.equal(await runCli(["pull", "--db", "envdb", "--no-types", "--out", snapOut], pullCap.io), 0, pullCap.err.join("\n"));
      const pulled = JSON.parse(readFileSync(snapOut, "utf8")) as CatalogSnapshot;
      assert.ok(pulled.tables.some((t) => t.database === "envdb" && t.table === "metrics"));

      // chdf migrate accepts chdb:// in --from and --to
      const migCap = captureIo();
      assert.equal(await runCli(["migrate", "--from", chdbUrl, "--to", snapOut, "--db", "envdb", "--json"], migCap.io), 0, migCap.err.join("\n"));
      const migJson = JSON.parse(migCap.out.join("\n")) as { statements: unknown[] };
      assert.equal(migJson.statements.length, 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 9: `chdf query` --now on execution, offline re-attach bound params, bindings
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: chdf query forwards --now into execution, preserves bound params on offline re-attach, and exposes geo/cols/law/dictGet/subquery/externalTable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-query-"));
  try {
    const dbDir = join(dir, "q811.chdb");
    const setup = await connectLocal({ path: dbDir });
    try {
      await setup.exec("CREATE DATABASE IF NOT EXISTS q811");
      await setup.exec("CREATE TABLE q811.events (id UInt32, sym String, ts DateTime64(3, 'UTC')) ENGINE = MergeTree ORDER BY id");
      await setup.exec(
        "INSERT INTO q811.events VALUES " +
          "(1, 'AAPL', '2026-06-15 11:30:00.000'), " +
          "(2, 'MSFT', '2026-06-15 09:00:00.000'), " +
          "(3, 'NVDA', '2026-06-15 11:45:00.000')",
      );
    } finally {
      await setup.disconnect();
    }

    // 1. --now <iso> freezes relative time during execution (not only --format sql)
    const nowCap = captureIo();
    assert.equal(
      await runCli(
        [
          "query",
          "--local",
          "--path",
          dbDir,
          "--db",
          "q811",
          "--now",
          "2026-06-15T12:00:00Z",
          "--format",
          "json",
          "db.q811.events.filter((r) => r.ts.ge(ago('1h'))).sortBy('id')",
        ],
        nowCap.io,
      ),
      0,
      nowCap.err.join("\n"),
    );
    const nowRows = JSON.parse(nowCap.out.join("\n")) as { id: number; sym: string }[];
    assert.deepEqual(
      nowRows.map((r) => r.sym),
      ["AAPL", "NVDA"],
    );

    // 2. Offline tableRef(...) with .bind() re-attaches cleanly preserving bound parameters
    const bindCap = captureIo();
    assert.equal(
      await runCli(
        [
          "query",
          "--local",
          "--path",
          dbDir,
          "--format",
          "json",
          "tableRef('q811', 'events', { id: t.UInt32, sym: t.String }).filter((r) => r.sym.eq(param('s', t.String))).bind({ s: 'MSFT' })",
        ],
        bindCap.io,
      ),
      0,
      bindCap.err.join("\n"),
    );
    const bindRows = JSON.parse(bindCap.out.join("\n")) as { id: number; sym: string }[];
    assert.deepEqual(bindRows, [{ id: 2, sym: "MSFT" }]);

    // 3. Bindings expose geo, cols, law, dictGet, subquery, and externalTable
    const bindingsCap = captureIo();
    assert.equal(
      await runCli(
        [
          "query",
          "--format",
          "json",
          "({ geo: typeof geo, cols: typeof cols, law: typeof law, dictGet: typeof dictGet, subquery: typeof subquery, externalTable: typeof externalTable })",
        ],
        bindingsCap.io,
      ),
      0,
      bindingsCap.err.join("\n"),
    );
    const bindingTypes = JSON.parse(bindingsCap.out.join("\n")) as Record<string, string>;
    assert.deepEqual(bindingTypes, {
      geo: "object",
      cols: "object",
      law: "object",
      dictGet: "function",
      subquery: "function",
      externalTable: "function",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 10: `chdf dev` --snapshot watch, case normalization, multi Set-Cookie, body cap
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: startDevServer hot-reloads --snapshot, normalizes watch paths, preserves multi Set-Cookie in proxy, and returns 413 on oversized bodies", async () => {
  // 1. normalizeWatchFilename platform semantics
  assert.equal(normalizeWatchFilename("Queries.TS", "darwin"), "queries.ts");
  assert.equal(normalizeWatchFilename("dir\\Queries.TS", "win32"), "queries.ts");
  assert.equal(normalizeWatchFilename("Queries.TS", "linux"), "Queries.TS");

  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-dev-p2-"));
  try {
    // 2. --snapshot watch & hot reload + 413 maxBodyBytes enforcement
    const snapPath = join(dir, "catalog.json");
    const queriesPath = join(dir, "queries.mjs");
    const makeSnap = (colName: string): CatalogSnapshot =>
      snapshotOf({
        serverVersion: "26.8.1.1",
        pulledAt: "2026-01-01T00:00:00Z",
        tables: [
          {
            database: "snapdb",
            name: "items",
            engine: "Memory",
            sortingKey: "",
          },
        ],
        columns: [
          {
            database: "snapdb",
            table: "items",
            name: colName,
            type: "String",
            defaultKind: "",
          },
        ],
      });
    writeFileSync(snapPath, JSON.stringify(makeSnap("alpha"), null, 2), "utf8");
    writeFileSync(
      queriesPath,
      `export const q = (cat) => cat.db.snapdb.items;\n`,
      "utf8",
    );

    const localHandle = await startDevServer({
      port: 0,
      host: "127.0.0.1",
      local: true,
      snapshot: snapPath,
      queries: queriesPath,
      watch: true,
      watchDebounceMs: 40,
      maxBodyBytes: 64,
    });
    try {
      const m1 = (await (await fetch(`${localHandle.url}/__chdf/manifest`)).json()) as {
        queries: readonly { alias: string; columns: readonly { name: string }[] }[];
      };
      assert.deepEqual(
        m1.queries.find((q) => q.alias === "q")!.columns.map((c) => c.name),
        ["alpha"],
      );

      // Edit snapshot JSON -> fs.watch automatically reloads & updates sealed schema!
      writeFileSync(snapPath, JSON.stringify(makeSnap("beta"), null, 2), "utf8");
      let sawBeta = false;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const m = (await (await fetch(`${localHandle.url}/__chdf/manifest`)).json()) as {
          queries: readonly { alias: string; columns: readonly { name: string }[] }[];
        };
        if (m.queries.find((q) => q.alias === "q")?.columns.some((c) => c.name === "beta")) {
          sawBeta = true;
          break;
        }
      }
      assert.equal(sawBeta, true, "editing --snapshot file must trigger hot reload");

      // Oversized body with Content-Length -> HTTP 413 E-BUDGET
      const r413 = await fetch(`${localHandle.url}/__chdf/status`, {
        method: "POST",
        body: "x".repeat(200),
      });
      assert.equal(r413.status, 413);
      const j413 = (await r413.json()) as { code: string };
      assert.equal(j413.code, "E-BUDGET");

      // Oversized chunked body without Content-Length -> HTTP 413 E-BUDGET
      const chunkedStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: localHandle.port,
            path: "/__chdf/status",
            method: "POST",
            headers: { "transfer-encoding": "chunked" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on("error", rejectStatus);
        req.write("y".repeat(40));
        req.write("z".repeat(40));
        req.end();
      });
      assert.equal(chunkedStatus, 413);
    } finally {
      await localHandle.close();
    }

    // 3. Proxy mode preserves multiple Set-Cookie headers
    const encStr = (s: string): Buffer => {
      const b = Buffer.from(s, "utf8");
      return Buffer.concat([Buffer.from([b.length]), b]);
    };
    const rowBinaryStr = (cols: readonly string[], rows: readonly Record<string, string>[]): Buffer =>
      Buffer.concat([
        Buffer.from([cols.length]),
        ...cols.map(encStr),
        ...cols.map(() => encStr("String")),
        ...rows.flatMap((r) => cols.map((c) => encStr(r[c] ?? ""))),
      ]);
    const upstream = createServer((req, res) => {
      if (req.url === "/cookies-test") {
        res.statusCode = 200;
        res.setHeader("set-cookie", ["sid=abc; Path=/; HttpOnly", "theme=dark; Path=/"]);
        res.setHeader("content-type", "text/plain");
        res.end("ok");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const sql = Buffer.concat(chunks).toString("utf8");
        const send = (buf: Buffer): void => {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(buf);
        };
        if (/FROM system\.settings/.test(sql)) {
          return send(
            Buffer.concat([
              Buffer.from([3]),
              encStr("server_version"),
              encStr("server_timezone"),
              encStr("settings_list"),
              encStr("String"),
              encStr("String"),
              encStr("Array(Tuple(String, String, UInt8))"),
              encStr("26.11.0.0"),
              encStr("UTC"),
              Buffer.from([0]),
            ]),
          );
        }
        if (/system\.functions|system\.aggregate_function_combinators|system\.dictionaries/.test(sql)) {
          return send(rowBinaryStr(["name"], []));
        }
        if (/SELECT version\(\)/.test(sql)) return send(rowBinaryStr(["v"], [{ v: "26.11.0.0" }]));
        if (/FROM system\.tables/.test(sql)) {
          return send(
            rowBinaryStr(
              ["database", "name", "engine", "comment", "sorting_key", "primary_key", "partition_key", "sampling_key", "rows", "bytes", "definition"],
              [],
            ),
          );
        }
        if (/FROM system\.columns/.test(sql)) {
          return send(
            rowBinaryStr(
              ["database", "table", "name", "ordinal", "type", "comment", "default_kind", "sorting", "primary", "partition", "sampling", "compressed"],
              [],
            ),
          );
        }
        return send(rowBinaryStr(["v"], [{ v: "1" }]));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as AddressInfo).port;
    try {
      const proxyHandle = await startDevServer({
        port: 0,
        host: "127.0.0.1",
        url: `http://127.0.0.1:${upPort}`,
        watch: false,
      });
      try {
        const resp = await fetch(`${proxyHandle.url}/cookies-test`);
        assert.equal(resp.status, 200);
        const cookies = resp.headers.getSetCookie();
        assert.deepEqual(cookies, ["sid=abc; Path=/; HttpOnly", "theme=dark; Path=/"]);
      } finally {
        await proxyHandle.close();
      }
    } finally {
      upstream.closeAllConnections?.();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 11: `chdf incremental` --format feldera --json & --json --out
// ---------------------------------------------------------------------------

test("§3.2, L10 [fixture]: chdf incremental respects --format feldera alongside --json and emits JSON to stdout with --json --out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-inc-"));
  try {
    const modPath = join(dir, "queries.mjs");
    writeFileSync(
      modPath,
      [
        `import { count, t, tableRef } from ${JSON.stringify(SRC_INDEX)};`,
        `const trades = tableRef("mkt", "trades", { sym: t.String, ts: t.DateTime64(3, "UTC"), qty: t.UInt32 }).withRoles({ eventTime: "ts" });`,
        `const quotes = tableRef("mkt", "quotes", { sym: t.String, ts: t.DateTime64(3, "UTC"), bid: t.Float64 }).withRoles({ eventTime: "ts", lateness: "90s" });`,
        `export const joined = trades.join(quotes, { on: "sym", how: "left" });`,
        `export const hourly = trades.groupBy("sym").agg((r) => ({ n: count(), vol: r.qty.sum() }));`,
      ].join("\n"),
      "utf8",
    );

    // 1. --format feldera --json emits JSON wrapping the Feldera SQL program
    const fjCap = captureIo();
    assert.equal(
      await runCli(["incremental", modPath, "joined", "--format", "feldera", "--json", "--view", "joined_live"], fjCap.io),
      0,
      fjCap.err.join("\n"),
    );
    const fj = JSON.parse(fjCap.out.join("\n")) as {
      alias: string;
      format: string;
      viewName: string;
      sql: string;
    };
    assert.equal(fj.alias, "joined");
    assert.equal(fj.format, "feldera");
    assert.equal(fj.viewName, "joined_live");
    assert.ok(fj.sql.includes('CREATE MATERIALIZED VIEW "joined_live"'), fj.sql);

    // 2. --json --out writes rendered JSON file AND prints valid JSON summary to stdout
    const outFile = join(dir, "out/feldera.json");
    const outCap = captureIo();
    assert.equal(
      await runCli(["incremental", modPath, "joined", "--format", "feldera", "--json", "--out", outFile], outCap.io),
      0,
      outCap.err.join("\n"),
    );
    const stdoutJson = JSON.parse(outCap.out.join("\n")) as { ok: boolean; out: string; format: string; count: number; queries: string[] };
    assert.equal(stdoutJson.ok, true);
    assert.equal(stdoutJson.out, resolve(outFile));
    assert.equal(stdoutJson.format, "feldera");
    assert.equal(stdoutJson.count, 1);
    assert.deepEqual(stdoutJson.queries, ["joined"]);
    const diskJson = JSON.parse(readFileSync(outFile, "utf8")) as { format: string; sql: string };
    assert.equal(diskJson.format, "feldera");
    assert.ok(diskJson.sql.includes("CREATE MATERIALIZED VIEW"));

    // 3. Invalid --format combined with --json fails E-TYPE (not silently ignored)
    const badCap = captureIo();
    assert.equal(await runCli(["incremental", modPath, "--format", "bogus", "--json"], badCap.io), 1);
    assert.match(badCap.err.join("\n"), /E-TYPE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 12: Misc CLI edge cases (Windows entry, eval, top --sealed, -p=)
// ---------------------------------------------------------------------------

test("§3.2, L8, L10 [fixture]: CLI normalizes Windows entry hrefs, rejects dead eval --allow-safe-plans and incompatible top --sealed flags, and parses short -flag=value", async () => {
  // 1. Windows drive-letter & percent-encoded colon case normalization
  assert.equal(
    normalizeEntryHref("file:///C:/Users/Dev/chdf/dist/cli.js", "win32"),
    normalizeEntryHref("file:///c%3A/users/dev/chdf/dist/cli.js", "win32"),
  );
  assert.notEqual(
    normalizeEntryHref("file:///Home/Dev/cli.js", "linux"),
    normalizeEntryHref("file:///home/dev/cli.js", "linux"),
  );

  // chdf init starter template uses Windows-safe case-insensitive entry guard
  const dir = mkdtempSync(join(tmpdir(), "chdf-h6-811-misc-"));
  try {
    const initCap = captureIo();
    assert.equal(await runCli(["init", "--dir", join(dir, "app")], initCap.io), 0, initCap.err.join("\n"));
    const starter = readFileSync(join(dir, "app", "chdf.example.ts"), "utf8");
    assert.match(starter, /process\.platform === "win32"/);

    // 2. Dead --allow-safe-plans on chdf eval is rejected with E-TYPE
    const evalCap = captureIo();
    assert.equal(await runCli(["eval", join(dir, "suite.json"), "--allow-safe-plans"], evalCap.io), 1);
    assert.match(evalCap.err.join("\n"), /E-TYPE.*Unknown flag --allow-safe-plans/);

    // 3. chdf top --sealed rejects incompatible --by and --chdf-only cleanly
    const topBy = captureIo();
    assert.equal(await runCli(["top", "--sealed", "--by", "user"], topBy.io), 1);
    assert.match(topBy.err.join("\n"), /E-TYPE.*--sealed.*--by/);

    const topChdf = captureIo();
    assert.equal(await runCli(["top", "--sealed", "--chdf-only"], topChdf.io), 1);
    assert.match(topChdf.err.join("\n"), /E-TYPE.*--sealed.*--chdf-only/);

    // 4. Short flag `=` syntax: `-p=k=v`, `-p=`, `-n=1`
    const modPath = join(dir, "p.mjs");
    writeFileSync(
      modPath,
      `import { param, t, tableRef } from ${JSON.stringify(SRC_INDEX)};
export const q = tableRef("d", "t", { k: t.String }).filter((r) => r.k.eq(param("k", t.String)));
`,
      "utf8",
    );

    const shortEqCap = captureIo();
    assert.equal(await runCli(["run", modPath, "q", "--sql", "-p=k=hello"], shortEqCap.io), 0, shortEqCap.err.join("\n"));
    assert.match(shortEqCap.out.join("\n"), /"k":"hello"/);

    // Empty `-p=` parses cleanly (reaches param parser rather than treating `-p=` as a positional argument)
    const emptyShortCap = captureIo();
    assert.equal(await runCli(["run", modPath, "q", "--sql", "-p="], emptyShortCap.io), 1);
    assert.match(emptyShortCap.err.join("\n"), /E-TYPE.*Invalid --param/);

    // `-n=1` limits rows on chdf query
    const limitShortCap = captureIo();
    assert.equal(
      await runCli(["query", "--format", "json", "-n=1", "fromRows([{ a: 1 }, { a: 2 }, { a: 3 }])"], limitShortCap.io),
      0,
      limitShortCap.err.join("\n"),
    );
    assert.deepEqual(JSON.parse(limitShortCap.out.join("\n")), [{ a: 1 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
