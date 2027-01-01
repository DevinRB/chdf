// Wave D2 (ADR 0143, #445): Offline AggregatingMergeTree & MATERIALIZED VIEW DDL synthesis
// (`synthesizeMv`, `seal({ target: "mv" })`, `chdf seal --target mv`).
// Verifies every synthesized DDL and rollup read query end-to-end against real embedded ClickHouse (`chdb`)
// across multi-batch inserts asserting bit-for-bit parity with raw `Frame.sql()`.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { Engine } from "../dogfood/engine.ts";
import { runCli } from "../src/cli.ts";
import { ago, catalog, ChdfError, count, createModel, desc, law, lit, param, rowNumber, sql, subquery, t, tableRef, windowFunnel } from "../src/index.ts";
import { seal, sealedTypesOf, synthesizeBackfill, synthesizeMv } from "../src/seal.ts";
import { verifyManifest, verifyManifestSignature } from "../src/sealed.ts";

function refusal(fn: () => unknown): ChdfError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ChdfError, String(err));
    return err;
  }
  assert.fail("Expected ChdfError");
}

const db = new Engine();

/** Run raw compiled query (using bound params) and compare bit-for-bit against MV rollupReadSql on `chdb`. */
function runRaw(eng: Engine, frame: { sql(): { readonly sql: string; readonly params: readonly { readonly name: string; readonly value: unknown }[] } }): Record<string, string | null>[] {
  const c = frame.sql();
  const params: Record<string, string> = {};
  for (const p of c.params) {
    params[p.name] = Array.isArray(p.value) ? `[${p.value.map((v) => String(v)).join(",")}]` : String(p.value);
  }
  return eng.query(c.sql, params);
}

test("§12.5, L8, L9, S4, S5, S11, S12, S13 [fixture]: synthesizeMv achieves bit-for-bit parity with raw Frame.sql() across multi-batch inserts for all mergeable reductions on chdb", () => {
  const dbName = "mv_all_aggs";
  db.create(dbName);
  db.exec(`CREATE TABLE ${dbName}.trades (
    sym LowCardinality(String),
    side Enum8('BUY' = 1, 'SELL' = 2),
    ts DateTime64(3, 'UTC'),
    price Float64,
    qty UInt32,
    fee Nullable(Float64),
    notional Decimal(10, 2),
    venue Nullable(String)
  ) ENGINE = MergeTree ORDER BY (sym, ts)`);

  const trades = tableRef(dbName, "trades", {
    sym: t.LowCardinality(t.String),
    side: t.Enum("BUY", "SELL"),
    ts: t.DateTime64(3, "UTC"),
    price: t.Float64,
    qty: t.UInt32,
    fee: t.Nullable(t.Float64),
    notional: t.Decimal(10, 2),
    venue: t.Nullable(t.String),
  });

  const q = trades
    .groupBy("sym")
    .agg((r) => ({
      n_all: count(),
      n_buys: count().where(r.side.eq("BUY")),
      n_fee: r.fee.count(),
      sum_qty: r.qty.sum(),
      sum_fee: r.fee.sum(),
      sum_fee_or_null: r.fee.sumOrNull(),
      sum_fee_min2: r.fee.sum({ minCount: 2 }),
      sum_dec: r.notional.sum(),
      min_px: r.price.min(),
      max_px: r.price.max(),
      min_venue: r.venue.min(),
      mean_px: r.price.mean(),
      mean_qty: r.qty.mean(),
      mean_dec: r.notional.mean(),
      uniq_venue: r.venue.nunique(),
      uniq_venue_approx: r.venue.nunique({ approx: true }),
      wavg_px: r.price.wavg(r.qty),
      wavg_dec: r.notional.wavg(r.qty),
      p50: r.price.median(),
      p95: r.price.quantile(0.95),
      p50_approx: r.price.median({ approx: true }),
      var_pop: r.price.var({ ddof: 0 }),
      var_samp: r.price.var({ ddof: 1 }),
      std_pop: r.price.std({ ddof: 0 }),
      std_samp: r.price.std({ ddof: 1 }),
      cov_pop: r.price.cov(r.qty, { ddof: 0 }),
      cov_samp: r.price.cov(r.qty, { ddof: 1 }),
      corr_px_qty: r.price.corr(r.qty),
    }))
    .sortBy("sym");

  const mv = synthesizeMv(q);
  assert.equal(mv.source.database, dbName);
  assert.equal(mv.source.table, "trades");
  assert.equal(mv.target.database, dbName);
  assert.match(mv.tableDdl, /ENGINE = AggregatingMergeTree\(\)/);
  assert.match(mv.viewDdl, /CREATE MATERIALIZED VIEW IF NOT EXISTS/);
  assert.match(mv.ddl, /-- INSERT INTO/);
  assert.ok(mv.columns.some((c) => c.role === "key" && c.name === "sym"));
  assert.ok(mv.columns.some((c) => c.role === "state" && c.stateType.startsWith("AggregateFunction(")));

  // Apply administrator DDL on chdb.
  db.exec(mv.tableDdl);
  db.exec(mv.viewDdl);

  // Insert 3 separate batches to force multi-part AggregatingMergeTree state merging!
  db.exec(`INSERT INTO ${dbName}.trades VALUES
    ('SPY', 'BUY',  '2026-10-05 14:00:00.000', 100.0, 10, NULL,  1000.00, 'NYSE'),
    ('QQQ', 'SELL', '2026-10-05 14:01:00.000', 200.0, 5,  0.50,  1000.00, NULL)`);
  db.exec(`INSERT INTO ${dbName}.trades VALUES
    ('SPY', 'SELL', '2026-10-05 14:05:00.000', 104.0, 20, 1.25,  2080.00, 'ARCA'),
    ('QQQ', 'BUY',  '2026-10-05 14:06:00.000', 210.0, 15, NULL,  3150.00, 'NSDQ')`);
  db.exec(`INSERT INTO ${dbName}.trades VALUES
    ('SPY', 'BUY',  '2026-10-05 14:10:00.000', 108.0, 30, 2.50,  3240.00, 'NYSE'),
    ('IWM', 'BUY',  '2026-10-05 14:11:00.000', 50.0,  2,  NULL,  100.00,  NULL)`);

  const expected = runRaw(db, q);
  const actual = db.query(mv.rollupReadSql);

  assert.equal(actual.length, 3);
  assert.deepEqual(actual, expected);
  // Spot-check single-row group IWM: ddof=1 var/std/cov/corr -> NULL, ddof=0 -> 0, sumOrNull/sum_min2 -> NULL, sum_fee -> 0.
  const iwm = actual.find((r) => r["sym"] === "IWM")!;
  assert.equal(iwm["sum_fee"], "0");
  assert.equal(iwm["sum_fee_or_null"], null);
  assert.equal(iwm["sum_fee_min2"], null);
  assert.equal(iwm["var_samp"], null);
  assert.equal(iwm["std_samp"], null);
  assert.equal(iwm["cov_samp"], null);
  assert.equal(iwm["corr_px_qty"], null);
  assert.equal(iwm["var_pop"], "0");
  assert.equal(iwm["std_pop"], "0");
  assert.equal(iwm["cov_pop"], "0");
});

test("§12.5, S15, S16, L9 [fixture]: resample({ fill: 'none' }).agg() synthesizes an AggregatingMergeTree MV with exact multi-batch parity on chdb", () => {
  const dbName = "mv_resample";
  db.create(dbName);
  db.exec(`CREATE TABLE ${dbName}.ticks (
    sym String,
    ts DateTime64(3, 'UTC'),
    px Float64,
    qty UInt32
  ) ENGINE = MergeTree ORDER BY (sym, ts)`);

  const ticks = tableRef(dbName, "ticks", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    qty: t.UInt32,
  });

  const q = ticks
    .resample("1h", { on: "ts", by: ["sym"] })
    .agg((r) => ({
      n: count(),
      vol: r.qty.sum(),
      vwap: r.px.wavg(r.qty),
      hi: r.px.max(),
      lo: r.px.min(),
    }))
    .sortBy("sym", "ts");

  const mv = synthesizeMv(q, { partitionBy: "toYYYYMM(ts)", orderBy: ["sym", "ts"] });
  assert.match(mv.tableDdl, /PARTITION BY toYYYYMM\(`ts`\)/);
  assert.match(mv.tableDdl, /ORDER BY \(`sym`, `ts`\)/);
  db.exec(mv.tableDdl);
  db.exec(mv.viewDdl);

  // Batch 1 & Batch 2 both hit the same 14:00 hour bucket and a second 15:00 bucket.
  db.exec(`INSERT INTO ${dbName}.ticks VALUES
    ('SPY', '2026-10-05 14:05:00.000', 500.0, 10),
    ('SPY', '2026-10-05 15:10:00.000', 505.0, 20),
    ('QQQ', '2026-10-05 14:20:00.000', 400.0, 5)`);
  db.exec(`INSERT INTO ${dbName}.ticks VALUES
    ('SPY', '2026-10-05 14:45:00.000', 504.0, 30),
    ('QQQ', '2026-10-05 14:55:00.000', 410.0, 15)`);

  assert.deepEqual(db.query(mv.rollupReadSql), runRaw(db, q));
});

test("§12.5, §4.3, L9 [fixture]: createModel().summarize() with ratio-safe derived measures and inline composite measures achieve exact multi-batch parity on chdb", () => {
  const dbName = "mv_semantic";
  db.create(dbName);
  db.exec(`CREATE TABLE ${dbName}.orders (
    region String,
    status Enum8('OK' = 1, 'CANCELLED' = 2),
    rev Float64,
    qty UInt32,
    cost Float64
  ) ENGINE = MergeTree ORDER BY region`);

  const orders = tableRef(dbName, "orders", {
    region: t.String,
    status: t.Enum("OK", "CANCELLED"),
    rev: t.Float64,
    qty: t.UInt32,
    cost: t.Float64,
  });

  const model = createModel(
    {
      db: { [dbName]: { orders } },
      table: () => orders,
      catalogVersion: "mv-test",
    } as never,
    {
      [dbName]: {
        orders: {
          measures: (r: any) => ({
            revenue: r.rev.sum(),
            units: r.qty.sum(),
            avg_price: { kind: "derived" as const, expr: (m: any) => m.revenue.div(m.units) },
          }),
        },
      },
    },
  );

  // 1. Semantic summarize() with ratio-safe derived measure avg_price = revenue / units + static filter.
  const qSem = model.db[dbName]!["orders"]!.summarize({
    by: ["region"],
    measures: ["revenue", "units", "avg_price"],
    where: (r: any) => r.status.eq("OK"),
    orderBy: ["region"],
  });
  const mvSem = synthesizeMv(qSem);
  db.exec(mvSem.tableDdl);
  db.exec(mvSem.viewDdl);

  // 2. Inline composite measure directly inside .agg({ avg_px: rev.sum() / qty.sum(), margin: (rev.sum() - cost.sum()) / rev.sum() }).
  const qComp = orders
    .filter((r) => [r.status.eq("OK"), r.qty.gt(0)])
    .groupBy("region")
    .agg((r) => ({
      avg_px: r.rev.sum().div(r.qty.sum()),
      margin: r.rev.sum().sub(r.cost.sum()).div(r.rev.sum()),
      n: count(),
    }))
    .sortBy("region");
  const mvComp = synthesizeMv(qComp);
  db.exec(mvComp.tableDdl);
  db.exec(mvComp.viewDdl);

  // Multi-batch inserts where ratio of sums != avg of batch ratios!
  db.exec(`INSERT INTO ${dbName}.orders VALUES
    ('US', 'OK',        100.0, 1,  40.0),
    ('US', 'CANCELLED', 999.0, 9,  10.0),
    ('EU', 'OK',        200.0, 4,  80.0)`);
  db.exec(`INSERT INTO ${dbName}.orders VALUES
    ('US', 'OK',        300.0, 9,  120.0),
    ('EU', 'OK',        400.0, 6,  160.0)`);

  const actualSem = db.query(mvSem.rollupReadSql);
  const expectedSem = runRaw(db, qSem);
  assert.deepEqual(actualSem, expectedSem);
  // US: (100+300)/(1+9) = 40 (NOT (100/1 + 300/9)/2 = 66.67!).
  assert.equal(actualSem.find((r) => r["region"] === "US")!["avg_price"], "40");

  assert.deepEqual(db.query(mvComp.rollupReadSql), runRaw(db, qComp));
});

test("§12.5, S4, L9 [fixture]: keyless agg() (ORDER BY tuple()), nullable group keys (allow_nullable_key = 1), backfillSql, and catalog TableInfo descriptor work end-to-end on chdb", () => {
  const dbName = "mv_special";
  db.create(dbName);
  db.exec(`CREATE TABLE ${dbName}.events (
    bucket Nullable(String),
    x Float64,
    y Nullable(Int32)
  ) ENGINE = MergeTree ORDER BY tuple()`);

  const events = tableRef(dbName, "events", {
    bucket: t.Nullable(t.String),
    x: t.Float64,
    y: t.Nullable(t.Int32),
  });

  // 1. Keyless agg(): ORDER BY tuple() — verify empty-table S4/L9 parity AND populated parity!
  const qKeyless = events.agg((r) => ({
    n: count(),
    sx: r.x.sum(),
    sy: r.y.sum(),
    sy_null: r.y.sumOrNull(),
    mx: r.x.mean(),
    lo: r.x.min(),
  }));
  const mvKeyless = synthesizeMv(qKeyless);
  assert.match(mvKeyless.tableDdl, /ORDER BY tuple\(\)/);
  assert.doesNotMatch(mvKeyless.tableDdl, /allow_nullable_key/);
  db.exec(mvKeyless.tableDdl);
  db.exec(mvKeyless.viewDdl);

  // Empty source table: S4/L9 exact parity!
  assert.deepEqual(db.query(mvKeyless.rollupReadSql), runRaw(db, qKeyless));
  assert.deepEqual(db.query(mvKeyless.rollupReadSql), [{ n: "0", sx: "0", sy: "0", sy_null: null, mx: null, lo: null }]);

  // Insert batch 1 BEFORE creating the nullable-key MV so we also test historical backfillSql!
  db.exec(`INSERT INTO ${dbName}.events VALUES ('A', 10.0, 2), (NULL, 20.0, NULL)`);
  db.exec(`INSERT INTO ${dbName}.events VALUES ('A', 30.0, 4), (NULL, 40.0, 6)`);
  assert.deepEqual(db.query(mvKeyless.rollupReadSql), runRaw(db, qKeyless));

  // 2. Nullable group key with automatic SETTINGS allow_nullable_key = 1 + backfillSql + live incremental insert!
  const qNullKey = events
    .groupBy("bucket")
    .agg((r) => ({ n: count(), sx: r.x.sum(), sy: r.y.sum() }))
    .sortBy("bucket");
  const mvNullKey = synthesizeMv(qNullKey, { onCluster: "prod_cluster" });
  assert.match(mvNullKey.tableDdl, /ON CLUSTER `prod_cluster`/);
  assert.match(mvNullKey.viewDdl, /ON CLUSTER `prod_cluster`/);
  assert.match(mvNullKey.tableDdl, /SETTINGS allow_nullable_key = 1/);

  // Re-synthesize without ON CLUSTER for local chdb execution and test backfill + incremental insert.
  const mvNullLocal = synthesizeMv(qNullKey);
  db.exec(mvNullLocal.tableDdl);
  db.exec(mvNullLocal.viewDdl);
  // Backfill pre-existing rows using backfillSql, then insert a new live batch.
  db.exec(mvNullLocal.backfillSql);
  db.exec(`INSERT INTO ${dbName}.events VALUES ('B', 5.0, 1), (NULL, 15.0, 3)`);

  assert.deepEqual(db.query(mvNullLocal.rollupReadSql), runRaw(db, qNullKey));

  // 3. Verify mv.tableSpec loads cleanly into catalog()!
  const snap = {
    snapshotVersion: "0.5" as const,
    serverVersion: "chdf-mv-synthesis",
    pulledAt: "2026-12-11T00:00:00Z",
    catalogVersion: "",
    tables: [mvNullLocal.tableSpec],
    dictionaries: [],
  };
  // Use seal({ target: "mv" }) to inspect the complete CatalogSnapshot too.
  const sealed = seal({ null_key: qNullKey }, { target: "mv" });
  const mvSnap = JSON.parse(sealed.artifacts!["mv-catalog.json"]!);
  const cat = catalog(mvSnap) as { db: Record<string, Record<string, unknown>> };
  assert.ok(cat.db[dbName]?.[mvNullLocal.target.table]);
  assert.equal(mvNullLocal.tableSpec.engine, "AggregatingMergeTree");
  assert.deepEqual(mvNullLocal.tableSpec.sortingKey, ["bucket"]);
  void snap;
});

test("§12.5, L8 [fixture]: synthesizeMv refuses unsupported plan shapes, parameters, windows, raw SQL, and invalid options with E-CAPABILITY / E-TYPE", () => {
  const a = tableRef("db", "a", { id: t.UInt32, ts: t.DateTime64(3, "UTC"), x: t.Float64, tags: t.Array(t.String) });
  const b = tableRef("db", "b", { id: t.UInt32, ts: t.DateTime64(3, "UTC"), y: t.Float64 });

  // Unsupported plan shapes -> E-CAPABILITY
  assert.equal(refusal(() => synthesizeMv(a.select("id", "x"))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.join(b, { on: "id" }).groupBy("id").agg((r) => ({ s: r.x.sum() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.asofJoin(b, { on: "id", time: ["ts", "ts"], tieBreak: "unique" }).groupBy("id").agg((r) => ({ s: r.x.sum() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.select("id", "x").union(b.select({ id: b.c.id, x: b.c.y })).groupBy("id").agg((r) => ({ s: r.x.sum() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.explode("tags", { as: "tag" }).groupBy("tag").agg(() => ({ n: count() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.final().groupBy("id").agg((r) => ({ s: r.x.sum() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.groupBy("id").agg((r) => ({ s: r.x.sum() })).distinct())).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.groupBy("id").agg((r) => ({ s: r.x.sum() })).limitBy(1, { by: "id" }))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.latestBy({ key: "id", orderBy: "ts" }).agg(() => ({ n: count() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.resample("1h", { on: "ts", fill: "zero" }).agg((r) => ({ s: r.x.sum() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.resample("1h", { on: "ts", fill: "locf" }).agg((r) => ({ s: r.x.sum() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.resample("1h", { on: "ts", fill: "linear" }).agg((r) => ({ s: r.x.sum() })))).code, "E-CAPABILITY");

  // Windows & order-dependent reductions -> E-CAPABILITY
  assert.equal(refusal(() => synthesizeMv(a.assign((r) => ({ s: r.x.sum().over({ by: "id" }) })).groupBy("id").agg((r) => ({ m: r.s.max() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.assign((r) => ({ p: r.x.shift(1, { by: "id", orderBy: "ts" }) })).groupBy("id").agg((r) => ({ m: r.p.max() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.groupBy("id").agg((r) => ({ e: r.x.ewm({ halflife: "1h", orderBy: "ts" }) })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.filter((r) => r.id.isIn(a.select("id"))).groupBy("id").agg(() => ({ n: count() })))).code, "E-CAPABILITY");

  // Unbound param, bound param, relativeTime, raw SQL -> E-CAPABILITY
  assert.equal(refusal(() => synthesizeMv(a.filter((r) => r.x.gt(param("min_x"))).groupBy("id").agg(() => ({ n: count() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.filter((r) => r.x.gt(param("min_x"))).bind({ min_x: 5 }).groupBy("id").agg(() => ({ n: count() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.filter((r) => r.ts.ge(ago("1d"))).groupBy("id").agg(() => ({ n: count() })))).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(a.filter((r) => sql`${r.x} > 0`.as(t.Bool)).groupBy("id").agg(() => ({ n: count() })))).code, "E-CAPABILITY");

  // Invalid orderBy / partitionBy / unknown option -> E-TYPE
  const validAgg = a.groupBy("id").agg((r) => ({ s: r.x.sum() }));
  assert.equal(refusal(() => synthesizeMv(validAgg, { orderBy: ["not_a_key"] })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(validAgg, { orderBy: ["id", "id"] })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(validAgg, { partitionBy: "not_a_key" })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(validAgg, { partitionBy: "id; DROP TABLE a" })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(validAgg, { partitionBy: "toYYYYMM(not_a_key)" })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(validAgg, { bogus: true } as never)).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv("not-a-frame" as never)).code, "E-TYPE");
});

test("§12.5, §12.4, L8, L10 [fixture]: seal({ target: 'mv' }) and chdf seal --target mv emit mv.sql, mv-reads.sql, mv-catalog.json, manifest.json, and manifest.sig verified on chdb", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-seal-mv-"));
  const prevSecret = process.env["CHDF_MV_TEST_SIGN_KEY"];
  process.env["CHDF_MV_TEST_SIGN_KEY"] = "mv-sign-secret-key";
  try {
    const modPath = join(dir, "rollups.mjs");
    writeFileSync(
      modPath,
      [
        `import { tableRef, t, count } from ${JSON.stringify(join(process.cwd(), "src/index.ts"))};`,
        `const sales = tableRef("mv_cli_src", "sales", { store: t.String, ts: t.DateTime64(3, "UTC"), amount: t.Float64, qty: t.UInt32 });`,
        `export const queries = {`,
        `  by_store: sales.groupBy("store").agg((r) => ({ n: count(), rev: r.amount.sum(), units: r.qty.sum() })).assign((r) => ({ avg_px: r.rev.div(r.units) })).sortBy("store"),`,
        `  hourly: sales.resample("1h", { on: "ts", by: "store" }).agg((r) => ({ n: count(), rev: r.amount.sum() })).sortBy("store", "ts"),`,
        `};`,
      ].join("\n"),
      "utf8",
    );

    const outDir = join(dir, "out");
    const logs: string[] = [];
    const errs: string[] = [];
    const code = await runCli(
      [
        "seal",
        modPath,
        "--target",
        "mv",
        "--mv-db",
        "mv_cli_rollups",
        "--out",
        outDir,
        "--strip-governance",
        "--sign-key-env",
        "CHDF_MV_TEST_SIGN_KEY",
        "--sign-key-id",
        "mv-k1",
      ],
      { stdout: (s) => logs.push(s), stderr: (s) => errs.push(s) },
    );
    assert.equal(code, 0, errs.join("\n"));
    assert.equal(errs.length, 0);

    const mvSql = readFileSync(join(outDir, "mv.sql"), "utf8");
    const mvReadsSql = readFileSync(join(outDir, "mv-reads.sql"), "utf8");
    const mvCatalogRaw = JSON.parse(readFileSync(join(outDir, "mv-catalog.json"), "utf8"));
    const manifestRaw = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"));
    const sigRaw = JSON.parse(readFileSync(join(outDir, "manifest.sig"), "utf8"));
    const govRaw = JSON.parse(readFileSync(join(outDir, "governance.json"), "utf8"));

    assert.match(mvSql, /CREATE DATABASE IF NOT EXISTS `mv_cli_rollups`/);
    assert.match(mvSql, /ENGINE = AggregatingMergeTree\(\)/);
    assert.match(mvSql, /CREATE MATERIALIZED VIEW IF NOT EXISTS `mv_cli_rollups`\./);
    assert.match(mvReadsSql, /FROM `mv_cli_rollups`\./);
    assert.ok(govRaw["by_store"] && govRaw["hourly"]);

    // Verify manifest & detached signature via compiler-free chdf/sealed!
    const verified = verifyManifest(manifestRaw, { signature: sigRaw, verifyKey: "mv-sign-secret-key", keyId: "mv-k1" });
    assert.equal(verified.sealVersion, "1.0");
    assert.equal(verified.queries.length, 2);
    assert.equal(verifyManifestSignature(verified, sigRaw, { key: "mv-sign-secret-key", keyId: "mv-k1" }), true);

    // Verify mv-catalog.json loads into catalog() cleanly!
    const mvCat = catalog(mvCatalogRaw) as { db: Record<string, Record<string, unknown>> };
    assert.equal(Object.keys(mvCat.db["mv_cli_rollups"]!).length, 2);

    // Execute the emitted mv.sql DDL on embedded ClickHouse and verify manifest entry SQL matches raw queries!
      db.create("mv_cli_src");
    db.exec(`CREATE TABLE mv_cli_src.sales (store String, ts DateTime64(3, 'UTC'), amount Float64, qty UInt32) ENGINE = MergeTree ORDER BY (store, ts)`);

    // Apply every non-comment statement in mv.sql!
    const uncommented = mvSql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    for (const stmt of uncommented.split(";").map((s) => s.trim()).filter(Boolean)) {
      db.exec(stmt);
    }

    db.exec(`INSERT INTO mv_cli_src.sales VALUES ('NYC', '2026-10-05 14:10:00.000', 100.0, 2), ('LA', '2026-10-05 14:20:00.000', 50.0, 1)`);
    db.exec(`INSERT INTO mv_cli_src.sales VALUES ('NYC', '2026-10-05 14:40:00.000', 200.0, 8), ('LA', '2026-10-05 15:05:00.000', 150.0, 3)`);

    const byStoreEntry = verified.queries.find((q) => q.alias === "by_store")!;
    assert.ok("sql" in byStoreEntry);
    const byStoreRows = db.query(byStoreEntry.sql);
    assert.deepEqual(byStoreRows, [
      { store: "LA", n: "2", rev: "200", units: "4", avg_px: "50" },
      { store: "NYC", n: "2", rev: "300", units: "10", avg_px: "30" },
    ]);

    // Verify hourly resample entry also matches raw query on chdb!
    const hourlyEntry = verified.queries.find((q) => q.alias === "hourly")!;
    assert.ok("sql" in hourlyEntry);
    const hourlyRows = db.query(hourlyEntry.sql);
    assert.equal(hourlyRows.length, 3);
  } finally {
    if (prevSecret === undefined) delete process.env["CHDF_MV_TEST_SIGN_KEY"];
    else process.env["CHDF_MV_TEST_SIGN_KEY"] = prevSecret;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("§12.5, L8, L9 [fixture]: post-agg HAVING + limit, dropNullKeys, derived-only summarize, hostile L8 identifiers, and governance flags on target: 'mv'", () => {
  const dbName = "mv_extra";
  db.create(dbName);
  db.exec(`CREATE TABLE ${dbName}.\`raw.events\` (
    \`user.id\` Nullable(String),
    val Float64,
    cnt UInt32
  ) ENGINE = MergeTree ORDER BY tuple()`);

  const ev = tableRef(dbName, "raw.events", {
    "user.id": t.Nullable(t.String),
    val: t.Float64,
    cnt: t.UInt32,
  });

  const q = ev
    .groupBy("user.id", { dropNull: true })
    .agg((r) => ({ total_val: r.val.sum(), total_cnt: r.cnt.sum(), n: count() }))
    .assign((r) => ({ avg_val: r.total_val.div(r.total_cnt) }))
    .filter((r) => r.n.ge(2))
    .select("user.id", "avg_val")
    .sortBy("user.id")
    .limit(5);

  const mv = synthesizeMv(q, { tableName: "roll`up.tgt", viewName: "roll`up.mv" });
  assert.match(mv.tableDdl, /`roll\\`up\.tgt`/);
  assert.match(mv.viewDdl, /`roll\\`up\.mv`/);
  assert.doesNotMatch(mv.tableDdl, /allow_nullable_key/);

  db.exec(mv.tableDdl);
  db.exec(mv.viewDdl);
  db.exec(`INSERT INTO ${dbName}.\`raw.events\` VALUES ('u1', 10, 2), (NULL, 99, 1), ('u2', 50, 5)`);
  db.exec(`INSERT INTO ${dbName}.\`raw.events\` VALUES ('u1', 30, 6), ('u3', 10, 1), ('u3', 20, 2)`);

  assert.deepEqual(db.query(mv.rollupReadSql), runRaw(db, q));

  // Governance flags (`noAssumptions`, `requireCausal`) enforce cleanly with target: "mv".
  const assumed = ev
    .withRoles({ assumptions: ["custom: approximate feed"] })
    .groupBy("user.id", { dropNull: true })
    .agg((r) => ({ s: r.val.sum() }));
  assert.equal(refusal(() => seal({ assumed }, { target: "mv", noAssumptions: true })).code, "E-LAW");
  assert.equal(seal({ assumed }, { target: "mv" }).manifest.queries.length, 1);
});

test("§3.2, L10 [fixture]: src/mv.ts is isolated to chdf/seal (+0 B in core and sealed, zero node:* in seal)", async () => {
  for (const [entry, forbidden] of [
    ["src/index.ts", "src/mv.ts"],
    ["src/sealed.ts", "src/mv.ts"],
  ] as const) {
    const res = await build({
      entryPoints: [entry],
      bundle: true,
      format: "esm",
      target: "es2022",
      platform: "neutral",
      mainFields: ["module", "main"],
      minify: true,
      metafile: true,
      write: false,
    });
    const inputs = Object.keys(res.metafile.outputs[Object.keys(res.metafile.outputs)[0]!]!.inputs);
    assert.ok(!inputs.includes(forbidden), `${entry} must not import ${forbidden}`);
  }

  const sealRes = await build({
    entryPoints: ["src/seal.ts"],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    minify: true,
    metafile: true,
    write: false,
    external: ["node:*"],
  });
  const sealOut = sealRes.metafile.outputs[Object.keys(sealRes.metafile.outputs)[0]!]!;
  const nodeImports = sealOut.imports.filter((i) => i.path.startsWith("node:"));
  assert.equal(nodeImports.length, 0, `src/seal.ts must not import node:*: ${nodeImports.map((i) => i.path).join(", ")}`);
});

test("§5.1, §12.5 [fixture]: synthesizeMv rejects scalar subquery() with E-CAPABILITY (#495)", () => {
  const tbl = tableRef("mkt", "mv_sub_t", { k: t.String, p: t.UInt32, v: t.Int64 });
  const q = tbl
    .filter((r) => r.p.eq(subquery(tbl.agg((x) => ({ m: x.p.max() })))))
    .groupBy("k", { dropNull: true })
    .agg((r) => ({ s: r.v.sum() }));
  assert.equal(refusal(() => synthesizeMv(q)).code, "E-CAPABILITY");
});

test("S1, S2, S3, S4, S5, L8, L10 [fixture]: synthesizeMv lowers argMax, argMin, first, and last to AggregatingMergeTree State/Merge DDL with multi-batch parity (§5.3, §12.5, #531)", () => {
  const mvDb = "mv_arg_531";
  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
  db.create(mvDb);
  db.exec(`
    CREATE TABLE ${mvDb}.events (
      k String,
      ts DateTime64(3, 'UTC'),
      seq UInt32,
      flag Bool,
      score Nullable(Float64),
      v Nullable(Int64),
      dec Decimal(18, 2),
      tags Array(String),
      meta Map(String, Int64),
      status Enum8('ok' = 1, 'err' = 2)
    ) ENGINE = MergeTree() ORDER BY (k, ts, seq)
  `);
  const tbl = tableRef(mvDb, "events", {
    k: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt32,
    flag: t.Bool,
    score: t.Nullable(t.Float64),
    v: t.Nullable(t.Int64),
    dec: t.Decimal(18, 2),
    tags: t.Array(t.String),
    meta: t.Map(t.String, t.Int64),
    status: t.Enum8({ ok: 1, err: 2 }),
  }).expect(law.unique("k", "ts", "seq"), { assume: true });

  // 1. Grouped argMax/argMin/first/last across scalar, Nullable, Bool, Decimal, Enum, Array, Map, float NaN keys, priority tuples, mixed asc/desc, and .where().
  const q = tbl
    .groupBy("k", { dropNull: true })
    .agg((r) => ({
      latest_v: r.v.argMax([r.ts, r.seq]),
      earliest_v: r.v.argMin([r.ts, r.seq]),
      latest_score_v: r.v.argMax(r.score),
      earliest_score_v: r.v.argMin(r.score),
      pref_v: r.v.argMax([r.flag, r.ts, r.seq]),
      pref_pos_v: r.v.argMax([r.v.gt(0), r.ts, r.seq]).where(r.flag.eq(true)),
      latest_pos_bool: r.v.gt(0).argMax([r.ts, r.seq]),
      latest_dec: r.dec.argMax([r.ts, r.seq]),
      latest_status: r.status.argMax([r.ts, r.seq]),
      latest_tags: r.tags.argMax([r.ts, r.seq]).where(r.flag.eq(true)),
      latest_meta: r.meta.argMax([r.ts, r.seq]).where(r.flag.eq(true)),
      first_v: r.v.first({ orderBy: [{ by: r.score, nulls: "first" }, { by: r.ts, dir: "asc" }, { by: r.seq, dir: "desc" }] }),
      last_v: r.v.last({ orderBy: [{ by: r.ts, dir: "desc" }, { by: r.seq, dir: "asc" }] }),
      first_tags_f: r.tags.first({ orderBy: [r.ts, r.seq] }).where(r.flag.eq(true)),
    }))
    .sortBy("k");

  const mv = synthesizeMv(q, { database: mvDb, tableName: "events_mv_tgt", viewName: "events_mv" });
  assert.match(mv.tableDdl, /AggregateFunction\(argMaxOrNull,/);
  assert.match(mv.tableDdl, /AggregateFunction\(argMinOrNull,/);
  assert.match(mv.tableDdl, /AggregateFunction\(argMaxOrNullIf,/);
  assert.match(mv.viewDdl, /argMaxOrNullState\(/);
  assert.match(mv.rollupReadSql, /argMaxOrNullMerge\(/);

  db.exec(mv.tableDdl);
  db.exec(mv.viewDdl);

  // Multi-batch inserts to force separate AggregatingMergeTree parts merged at read time.
  db.exec(`
    INSERT INTO ${mvDb}.events VALUES
      ('A', '2026-01-01 00:00:00.000', 1, true,  1.5,  10, 10.25, ['x'], {'a': 1}, 'ok'),
      ('A', '2026-01-01 00:00:01.000', 2, false, nan,  20, 20.50, ['y'], {'b': 2}, 'err'),
      ('B', '2026-01-01 00:00:00.000', 1, false, NULL, NULL, 0.00, [], {}, 'ok')
  `);
  db.exec(`
    INSERT INTO ${mvDb}.events VALUES
      ('A', '2026-01-01 00:00:02.000', 3, true,  -2.0, NULL, 30.75, ['z'], {'c': 3}, 'ok'),
      ('A', '2026-01-01 00:00:02.000', 4, false, NULL, 40, 40.00, ['w'], {'d': 4}, 'err'),
      ('C', '2026-01-01 00:00:00.000', 1, true,  nan,  50, 50.00, ['c'], {'c': 5}, 'ok')
  `);

  assert.deepEqual(db.query(mv.rollupReadSql), runRaw(db, q));

  // 2. Keyless empty-table argMax/argMin/first/last check (S4).
  db.exec(`CREATE TABLE ${mvDb}.events_empty AS ${mvDb}.events`);
  const emptyTbl = tableRef(mvDb, "events_empty", {
    k: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt32,
    flag: t.Bool,
    score: t.Nullable(t.Float64),
    v: t.Nullable(t.Int64),
    dec: t.Decimal(18, 2),
    tags: t.Array(t.String),
    meta: t.Map(t.String, t.Int64),
    status: t.Enum8({ ok: 1, err: 2 }),
  });
  const qEmpty = emptyTbl.agg((r) => ({
    mx: r.v.argMax(r.ts),
    mn: r.v.argMin(r.ts),
    tg: r.tags.argMax(r.ts),
    mp: r.meta.argMin(r.ts),
  }));
  const mvEmpty = synthesizeMv(qEmpty, { database: mvDb, tableName: "empty_mv_tgt", viewName: "empty_mv" });
  db.exec(mvEmpty.tableDdl);
  db.exec(mvEmpty.viewDdl);
  assert.deepEqual(db.query(mvEmpty.rollupReadSql), runRaw(db, qEmpty));
  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
});

test("S4, S5, S11, L8, L9, L10 [fixture]: synthesizeMv lowers quantiles, topK, groupArray, groupUniqArray, stringAgg, any, anyLast, and windowFunnel with multi-batch and empty-table parity (#630)", () => {
  const mvDb = "mv_kernels_630";
  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
  db.create(mvDb);
  db.exec(`
    CREATE TABLE ${mvDb}.events (
      grp String,
      ts DateTime64(3, 'UTC'),
      ts0 DateTime('UTC'),
      dt Date,
      dt32 Date32,
      seq Int64,
      useq UInt32,
      nts Nullable(DateTime64(3, 'UTC')),
      x Int32,
      nx Nullable(Int32),
      f Float32,
      d Decimal(10, 2),
      b Bool,
      nb Nullable(Bool),
      tag Nullable(String),
      step Enum8('view' = 1, 'cart' = 2, 'buy' = 3),
      code FixedString(4),
      arr Array(Int32),
      meta Map(String, Int64),
      pair Tuple(Int64, String)
    ) ENGINE = MergeTree ORDER BY (grp, ts)
  `);

  const schema = {
    grp: t.String,
    ts: t.DateTime64(3, "UTC"),
    ts0: t.DateTime("UTC"),
    dt: t.Date,
    dt32: t.Date32,
    seq: t.Int64,
    useq: t.UInt32,
    nts: t.Nullable(t.DateTime64(3, "UTC")),
    x: t.Int32,
    nx: t.Nullable(t.Int32),
    f: t.Float32,
    d: t.Decimal(10, 2),
    b: t.Bool,
    nb: t.Nullable(t.Bool),
    tag: t.Nullable(t.String),
    step: t.Enum8({ view: 1, cart: 2, buy: 3 }),
    code: t.FixedString(4),
    arr: t.Array(t.Int32),
    meta: t.Map(t.String, t.Int64),
    pair: t.Tuple(t.Int64, t.String),
  };
  const ev = tableRef(mvDb, "events", schema);
  const advSep = "'; --\\";

  const q = ev
    .groupBy("grp")
    .agg((r) => ({
      q_exact: r.x.quantiles([0.25, 0.5, 0.75]),
      q_approx: r.d.quantiles([0.5, 0.9], { approx: true }),
      q_null_f: r.nx.quantiles([0.5]).where(r.b.eq(true)),
      tk_tag: r.tag.topK(2),
      tk_lf: r.f.topK(2, { loadFactor: 5 }),
      tk_bool_f: r.x.gt(10).topK(2).where(r.b.eq(true)),
      ga_x: r.x.groupArray(),
      ga_nx_f: r.nx.groupArray().where(r.b.eq(true)),
      ga_distinct: r.tag.groupArray().distinct(),
      gua_f: r.f.groupUniqArray(),
      gua_bool_f: r.b.groupUniqArray().where(r.x.gt(5)),
      sa_tag: r.tag.stringAgg(","),
      sa_distinct: r.tag.stringAgg(advSep).distinct(),
      sa_enum_f: r.step.stringAgg("|").where(r.b.eq(true)),
      sa_fixed: r.code.stringAgg("-"),
      any_nx: r.nx.any(),
      any_bool_f: r.x.gt(10).any().where(r.b.eq(true)),
      any_arr: r.arr.any(),
      any_meta: r.meta.any(),
      any_pair: r.pair.any(),
      anyl_tag_f: r.tag.anyLast().where(r.b.eq(true)),
      wf_dt64: windowFunnel("1h", r.ts, r.step.eq("view"), r.step.eq("cart"), r.step.eq("buy")),
      wf_mode: windowFunnel({ window: "1h", on: r.ts, conditions: [r.step.eq("view"), r.step.eq("buy")], mode: "strict_order" }),
      wf_dt0_f: windowFunnel("1h", r.ts0, r.step.eq("view"), r.step.eq("cart")).where(r.b.eq(true)),
      wf_date: windowFunnel("2d", r.dt, r.step.eq("view"), r.step.eq("buy")),
      wf_date32: windowFunnel("2d", r.dt32, r.step.eq("view"), r.step.eq("buy")),
      wf_seq: windowFunnel(10, r.seq, r.step.eq("view"), r.step.eq("cart")),
      wf_useq: windowFunnel(10, r.useq, r.step.eq("view"), r.step.eq("cart")),
      wf_nts: windowFunnel("1h", r.nts, r.step.eq("view"), r.nb),
    }))
    .sortBy("grp");

  const mv = synthesizeMv(q, { database: mvDb, tableName: "events_mv_tgt", viewName: "events_mv" });
  assert.match(mv.tableDdl, /AggregateFunction\(quantilesExactInclusive\(0\.25, 0\.5, 0\.75\), Int32\)/);
  assert.match(mv.tableDdl, /AggregateFunction\(topK\(2, 5\), Float32\)/);
  assert.match(mv.tableDdl, /AggregateFunction\(groupArray,/);
  assert.match(mv.tableDdl, /AggregateFunction\(groupUniqArray,/);
  assert.match(mv.tableDdl, /AggregateFunction\(anyOrNull,/);
  assert.match(mv.tableDdl, /AggregateFunction\(anyLastOrNullIf,/);
  assert.match(mv.tableDdl, /AggregateFunction\(windowFunnel\(3600000, 'strict_order'\), UInt64, UInt8, UInt8\)/);

  db.exec(mv.tableDdl);
  db.exec(mv.viewDdl);

  // Batch 1 & Batch 2 force multi-part state merging!
  db.exec(`INSERT INTO ${mvDb}.events VALUES
    ('A', '2026-03-01 10:00:00.000', '2026-03-01 10:00:00', '2026-03-01', '2026-03-01', 1, 1, '2026-03-01 10:00:00.000', 10, 100, -0.0, 10.50, true,  false, 'x', 'view', 'aaaa', [1, 2], {'k': 1}, (1, 'p')),
    ('A', '2026-03-01 10:15:00.000', '2026-03-01 10:15:00', '2026-03-01', '2026-03-01', 5, 5, NULL,                      20, NULL, 0.0,  20.50, true,  true,  'x', 'cart', 'bbbb', [3],    {'m': 2}, (2, 'q')),
    ('B', '2026-03-01 12:00:00.000', '2026-03-01 12:00:00', '2026-03-01', '2026-03-01', 2, 2, '2026-03-01 12:00:00.000', 3,  NULL, 2.5,  5.00,  false, NULL,  NULL, 'view', 'cccc', [],     {},       (0, ''))`);
  db.exec(`INSERT INTO ${mvDb}.events VALUES
    ('A', '2026-03-01 10:30:00.000', '2026-03-01 10:30:00', '2026-03-02', '2026-03-02', 9, 9, '2026-03-01 10:30:00.000', 30, 300, 1.5,  30.00, true,  true,  'y', 'buy',  'dddd', [4],    {'n': 3}, (3, 'r')),
    ('C', '2026-03-01 14:00:00.000', '2026-03-01 14:00:00', '2026-03-01', '2026-03-01', 1, 1, '2026-03-01 14:00:00.000', 50, 500, 5.0,  50.00, false, false, 'z', 'buy',  'eeee', [9],    {'z': 9}, (9, 'z'))`);

  const actual = db.query(mv.rollupReadSql);
  const expected = runRaw(db, q);
  assert.equal(actual.length, 3);
  // Deterministic columns match bit-for-bit; order-insensitive array aggregates compared as sorted multisets.
  const deterministicCols = [
    "grp", "q_exact", "q_approx", "q_null_f", "tk_bool_f",
    "wf_dt64", "wf_mode", "wf_dt0_f", "wf_date", "wf_date32", "wf_seq", "wf_useq", "wf_nts",
  ] as const;
  const unorderedArrCols = ["ga_x", "ga_nx_f", "ga_distinct", "gua_f", "gua_bool_f"] as const;
  const sortArrText = (v: unknown): string[] => {
    const s = String(v);
    assert.ok(s.startsWith("[") && s.endsWith("]"), `expected array text, got ${s}`);
    const body = s.slice(1, -1).trim();
    return body ? body.split(",").map((x) => x.trim()).sort() : [];
  };
  for (let i = 0; i < expected.length; i++) {
    for (const col of deterministicCols) {
      assert.equal(actual[i]![col], expected[i]![col], `row ${i} col ${col}`);
    }
    for (const col of unorderedArrCols) {
      assert.deepEqual(sortArrText(actual[i]![col]), sortArrText(expected[i]![col]), `row ${i} col ${col}`);
    }
  }
  // Group B has no b=true rows and all-NULL tag/nx: S4 empty-group checks!
  const grpB = actual.find((r) => r["grp"] === "B")!;
  assert.equal(grpB["q_null_f"], "[]");
  assert.equal(grpB["tk_tag"], "[]");
  assert.equal(grpB["ga_nx_f"], "[]");
  assert.equal(grpB["sa_tag"], null);
  assert.equal(grpB["sa_enum_f"], null);
  assert.equal(grpB["any_nx"], null);
  assert.equal(grpB["any_bool_f"], null);
  assert.equal(grpB["anyl_tag_f"], null);
  assert.equal(grpB["wf_dt0_f"], "0");
  // Group A: stringAgg distinct contains both 'x' and 'y' joined by advSep; any_arr/meta/pair non-null.
  const grpA = actual.find((r) => r["grp"] === "A")!;
  assert.deepEqual(String(grpA["sa_distinct"]).split(advSep).sort(), ["x", "y"]);
  assert.equal(grpA["wf_dt64"], "3");
  assert.equal(grpA["wf_mode"], "1"); // strict_order rejects intervening 'cart' row between 'view' and 'buy' (matches raw Frame.sql())
  assert.equal(grpA["wf_nts"], "2");

  // Keyless empty-table S4 parity for all 8 kernels!
  db.exec(`CREATE TABLE ${mvDb}.events_empty AS ${mvDb}.events`);
  const emptyEv = tableRef(mvDb, "events_empty", schema);
  const qEmpty = emptyEv.agg((r) => ({
    qs: r.x.quantiles([0.5, 0.9]),
    tk: r.tag.topK(3),
    ga: r.x.groupArray(),
    gua: r.f.groupUniqArray(),
    sa: r.tag.stringAgg(","),
    an: r.nx.any(),
    al: r.tag.anyLast(),
    an_arr: r.arr.any(),
    an_map: r.meta.any(),
    wf: windowFunnel("1h", r.ts, r.step.eq("view"), r.step.eq("buy")),
  }));
  const mvEmpty = synthesizeMv(qEmpty, { database: mvDb, tableName: "empty_630_tgt", viewName: "empty_630_mv" });
  db.exec(mvEmpty.tableDdl);
  db.exec(mvEmpty.viewDdl);
  assert.deepEqual(db.query(mvEmpty.rollupReadSql), runRaw(db, qEmpty));
  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
});

test("L8, L9, L10 [fixture]: synthesizeMv supports timezone-aware and tuple partitionBy expressions and rejects unsafe inputs (#630)", () => {
  const mvDb = "mv_part_630";
  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
  db.create(mvDb);
  db.exec(`CREATE TABLE ${mvDb}.metrics (
    tenant String,
    ts DateTime64(3, 'UTC'),
    val Float64
  ) ENGINE = MergeTree ORDER BY (tenant, ts)`);

  const metrics = tableRef(mvDb, "metrics", {
    tenant: t.String,
    ts: t.DateTime64(3, "UTC"),
    val: t.Float64,
  });

  const q = metrics
    .resample("1h", { on: "ts", by: ["tenant"] })
    .agg((r) => ({
      n: count(),
      total: r.val.sum(),
      qs: r.val.quantiles([0.5, 0.9]),
    }))
    .sortBy("tenant", "ts");

  // 0. Regression: resample({ by }) without trailing sortBy() still resolves concrete group key types.
  const qNoSort = metrics.resample("1h", { on: "ts", by: ["tenant"] }).agg((r) => ({ n: count(), total: r.val.sum() }));
  assert.match(synthesizeMv(qNoSort, { database: mvDb, tableName: "m_nosort_tgt", viewName: "m_nosort_mv", partitionBy: ["toYYYYMM(ts, 'UTC')", "tenant"] }).tableDdl, /PARTITION BY tuple\(toYYYYMM\(`ts`, 'UTC'\), `tenant`\)/);

  // 1. Timezone-aware single partition expression
  const mvTz = synthesizeMv(q, { database: mvDb, tableName: "m_tz_tgt", viewName: "m_tz_mv", partitionBy: "toYYYYMM(ts, 'UTC')" });
  assert.match(mvTz.tableDdl, /PARTITION BY toYYYYMM\(`ts`, 'UTC'\)/);
  assert.equal(mvTz.tableSpec.partitionKey, "toYYYYMM(`ts`, 'UTC')");
  assert.equal(mvTz.tableSpec.columns.find((c) => c.name === "ts")!.keys.partition, true);
  assert.equal(mvTz.tableSpec.columns.find((c) => c.name === "tenant")!.keys.partition, false);

  // 2. Tuple partition expression (array form with timezone) + live chdb execution!
  const mvTupleArr = synthesizeMv(q, {
    database: mvDb,
    tableName: "m_tup_arr_tgt",
    viewName: "m_tup_arr_mv",
    partitionBy: ["toDate(ts, 'America/New_York')", "tenant"],
    orderBy: ["tenant", "ts"],
  });
  assert.match(mvTupleArr.tableDdl, /PARTITION BY tuple\(toDate\(`ts`, 'America\/New_York'\), `tenant`\)/);
  assert.equal(mvTupleArr.tableSpec.columns.find((c) => c.name === "ts")!.keys.partition, true);
  assert.equal(mvTupleArr.tableSpec.columns.find((c) => c.name === "tenant")!.keys.partition, true);

  // 3. Tuple partition expression (string tuple(...) form and parenthesized form) + toStartOfWeek with mode & tz!
  const mvTupleStr = synthesizeMv(q, {
    database: mvDb,
    tableName: "m_tup_str_tgt",
    viewName: "m_tup_str_mv",
    partitionBy: "tuple(toStartOfMonth(ts, 'UTC'), tenant)",
  });
  assert.match(mvTupleStr.tableDdl, /PARTITION BY tuple\(toStartOfMonth\(`ts`, 'UTC'\), `tenant`\)/);

  const mvWeek = synthesizeMv(q, {
    database: mvDb,
    tableName: "m_week_tgt",
    viewName: "m_week_mv",
    partitionBy: "(toStartOfWeek(ts, 1, 'UTC'), tenant)",
  });
  assert.match(mvWeek.tableDdl, /PARTITION BY tuple\(toStartOfWeek\(`ts`, 1, 'UTC'\), `tenant`\)/);

  // Execute tuple + tz MVs on chdb and verify multi-batch parity!
  for (const mv of [mvTz, mvTupleArr, mvTupleStr, mvWeek]) {
    db.exec(mv.tableDdl);
    db.exec(mv.viewDdl);
  }
  db.exec(`INSERT INTO ${mvDb}.metrics VALUES
    ('acme', '2026-06-15 01:10:00.000', 10.0),
    ('beta', '2026-06-15 01:20:00.000', 20.0)`);
  db.exec(`INSERT INTO ${mvDb}.metrics VALUES
    ('acme', '2026-06-15 01:40:00.000', 30.0),
    ('acme', '2026-06-15 02:10:00.000', 40.0)`);

  const expected = runRaw(db, q);
  for (const mv of [mvTz, mvTupleArr, mvTupleStr, mvWeek]) {
    assert.deepEqual(db.query(mv.rollupReadSql), expected);
  }

  // Also verify composite lit() inside a pre-filter is L8-inlined cleanly in MV DDL!
  const qWithCompLit = metrics
    .filter((r) => lit({ acme: 1, beta: 1 }, t.Map(t.String, t.Int64)).map.contains(r.tenant))
    .groupBy("tenant")
    .agg((r) => ({ total: r.val.sum() }))
    .sortBy("tenant");
  const mvCompLit = synthesizeMv(qWithCompLit, { database: mvDb, tableName: "m_lit_tgt", viewName: "m_lit_mv" });
  db.exec(mvCompLit.tableDdl);
  db.exec(mvCompLit.viewDdl);
  db.exec(mvCompLit.backfillSql);
  assert.deepEqual(db.query(mvCompLit.rollupReadSql), runRaw(db, qWithCompLit));

  // L8 safety: reject every unsafe / unknown / injection partitionBy payload with E-TYPE!
  for (const bad of [
    "",
    "   ",
    [],
    [""],
    "unknown_col",
    "toYYYYMM(unknown_col, 'UTC')",
    "toYYYYMM(ts, 'UTC''; DROP TABLE metrics --')",
    "toYYYYMM(ts, 'UTC\\'; --')",
    "toYYYYMM(ts, \"UTC\")",
    "toYYYYMM(ts, 'bad tz!')",
    "toYYYYMM(ts, 'UTC', 'extra')",
    "evilFn(ts, 'UTC')",
    "toStartOfWeek(ts, 'UTC')",
    "toStartOfWeek(ts, 99, 'UTC')",
    "tuple()",
    "tuple(toYYYYMM(ts), unknown_col)",
    "tuple(toYYYYMM(ts), tenant; DROP TABLE metrics)",
    "tuple(toYYYYMM(ts), tuple(tenant))",
    "tuple(toYYYYMM(ts, 'UTC'), tenant) -- trailing",
    "toYYYYMM(ts) + toYYYYMM(ts)",
    ["toYYYYMM(ts)", "unknown_col"],
    ["toYYYYMM(ts)", "tuple(tenant)"],
    ["toYYYYMM(ts, 'bad tz!')"],
  ] as const) {
    assert.equal(refusal(() => synthesizeMv(q, { partitionBy: bad as never })).code, "E-TYPE", `expected E-TYPE for ${JSON.stringify(bad)}`);
  }

  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
});

test("§12.5, L8, L9, S4, S13 [fixture]: synthesizeMv lowers Decimal.wavg() with nullable value/weight, .where() filters, and Decimal/wide-int weights with multi-batch and empty-table parity (#666)", () => {
  const mvDb = "mv_wavg_666";
  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
  db.create(mvDb);
  db.exec(`
    CREATE TABLE ${mvDb}.wavg_t (
      k String,
      d10 Decimal(10, 2),
      nd10 Nullable(Decimal(10, 2)),
      d38 Decimal(38, 2),
      d76 Decimal(76, 2),
      wu32 UInt32,
      nwu32 Nullable(UInt32),
      wi64 Int64,
      wi128 Int128,
      nwu256 Nullable(UInt256),
      wd10 Decimal(10, 2),
      nwd10 Nullable(Decimal(10, 2)),
      wd10_4 Decimal(10, 4),
      wd10_0 Decimal(10, 0),
      wd38 Decimal(38, 2),
      wd76 Decimal(76, 2),
      f64 Float64,
      flag Bool,
      nflag Nullable(Bool)
    ) ENGINE = MergeTree ORDER BY k
  `);

  const schema = {
    k: t.String,
    d10: t.Decimal(10, 2),
    nd10: t.Nullable(t.Decimal(10, 2)),
    d38: t.Decimal(38, 2),
    d76: t.Decimal(76, 2),
    wu32: t.UInt32,
    nwu32: t.Nullable(t.UInt32),
    wi64: t.Int64,
    wi128: t.Int128,
    nwu256: t.Nullable(t.UInt256),
    wd10: t.Decimal(10, 2),
    nwd10: t.Nullable(t.Decimal(10, 2)),
    wd10_4: t.Decimal(10, 4),
    wd10_0: t.Decimal(10, 0),
    wd38: t.Decimal(38, 2),
    wd76: t.Decimal(76, 2),
    f64: t.Float64,
    flag: t.Bool,
    nflag: t.Nullable(t.Bool),
  };
  const tbl = tableRef(mvDb, "wavg_t", schema);

  const q = tbl
    .groupBy("k")
    .agg((r) => ({
      dec_u32: r.d10.wavg(r.wu32),
      dec_nu32: r.d10.wavg(r.nwu32),
      ndec_u32: r.nd10.wavg(r.wu32),
      ndec_nu32: r.nd10.wavg(r.nwu32),
      dec_u32_f: r.d10.wavg(r.wu32).where(r.flag),
      dec_nu32_nf: r.d10.wavg(r.nwu32).where(r.nflag),
      ndec_nu32_nf: r.nd10.wavg(r.nwu32).where(r.nflag),
      dec_cancel: r.d10.wavg(r.wi64),
      dec_i128: r.d10.wavg(r.wi128),
      dec_nu256_f: r.d10.wavg(r.nwu256).where(r.flag),
      dec_wd10: r.d10.wavg(r.wd10),
      dec_nwd10: r.d10.wavg(r.nwd10),
      ndec_nwd10: r.nd10.wavg(r.nwd10),
      dec_wd10_f: r.d10.wavg(r.wd10).where(r.flag),
      dec_nwd10_nf: r.d10.wavg(r.nwd10).where(r.nflag),
      dec_wd10_4: r.d10.wavg(r.wd10_4),
      dec_wd10_0: r.d10.wavg(r.wd10_0),
      dec38_wd38_f: r.d38.wavg(r.wd38).where(r.flag),
      dec76_wd76: r.d76.wavg(r.wd76),
      flt_nu32_f: r.f64.wavg(r.nwu32).where(r.flag),
    }))
    .sortBy("k");

  const mv = synthesizeMv(q, { database: mvDb, tableName: "wavg_mv_tgt", viewName: "wavg_mv" });
  db.exec(mv.tableDdl);
  db.exec(mv.viewDdl);

  // Batch 1 & Batch 2: half-away-from-zero (.005 / -.005), NULLs, zero/canceling weights,
  // filtered-out rows with huge Decimal(38, 2) values that would overflow if not masked before mul.
  db.exec(`INSERT INTO ${mvDb}.wavg_t VALUES
    ('A',  1.00, 1.00, 10.00, 1.00, 1, 1,  5, 1, 2, 1.50, 1.50, 1.5000, 2, 2.00, 1.50, 10.0, true,  true),
    ('A',  1.01, NULL, 100000000000000000000000000000.00, 1.01, 1, NULL, -5, 1, NULL, 1.50, NULL, 1.5000, 2, 100000000000000000000000000000.00, 1.50, 20.0, false, NULL),
    ('B', -1.00, -1.00, -1.00, -1.00, 1, 1, 10, 1, 1, 2.25, 2.25, 0.2500, 3, 2.25, 2.25, 5.0, false, false),
    ('Z', 10.00, 10.00, 10.00, 10.00, 0, 0, 0, 0, 0, 0.00, 0.00, 0.0000, 0, 0.00, 0.00, 10.0, true, true)`);
  db.exec(`INSERT INTO ${mvDb}.wavg_t VALUES
    ('A',  2.50, 2.50, 20.00, 2.50, 3, 3, 0, 3, 5, 2.50, 2.50, 2.5000, 4, 3.00, 2.50, 30.0, true,  true),
    ('B', -1.01, -1.01, -1.01, -1.01, 1, 1, -10, 1, 1, 2.25, 2.25, 0.2500, 3, 2.25, 2.25, 15.0, false, false),
    ('N',  5.00, NULL, 5.00, 5.00, 1, NULL, 1, 1, NULL, 1.00, NULL, 1.0000, 1, 1.00, 1.00, 1.0, true, true)`);

  const expected = runRaw(db, q);
  const actual = db.query(mv.rollupReadSql);
  assert.deepEqual(actual, expected);
  // Spot-check S4/S13 edge groups: B has all flag=false and canceling wi64 (+10 + -10 = 0), Z has 0 weights, N has all-NULL nullable cols.
  const grpB = actual.find((r) => r["k"] === "B")!;
  assert.equal(grpB["dec_u32_f"], null);
  assert.equal(grpB["dec_wd10_f"], null);
  assert.equal(grpB["dec_cancel"], null);
  assert.equal(grpB["dec_wd10"], "-1.01"); // half-away-from-zero: -1.005 -> -1.01
  const grpZ = actual.find((r) => r["k"] === "Z")!;
  assert.equal(grpZ["dec_wd10"], null);
  assert.equal(grpZ["dec_u32"], null);
  const grpN = actual.find((r) => r["k"] === "N")!;
  assert.equal(grpN["dec_nu32"], null);
  assert.equal(grpN["dec_nwd10"], null);

  // Post-agg assign & inline composite measure over Decimal.wavg(Nullable Decimal).where()
  const qPost = tbl
    .groupBy("k")
    .agg((r) => ({
      w: r.d10.wavg(r.nwd10).where(r.flag),
      spread: r.d10.wavg(r.wd10).sub(r.d10.wavg(r.nwd10).where(r.flag)),
    }))
    .assign((r) => ({ w2: r.w.mul(2) }))
    .sortBy("k");
  const mvPost = synthesizeMv(qPost, { database: mvDb, tableName: "wavg_post_tgt", viewName: "wavg_post_mv" });
  db.exec(mvPost.tableDdl);
  db.exec(mvPost.viewDdl);
  db.exec(mvPost.backfillSql);
  assert.deepEqual(db.query(mvPost.rollupReadSql), runRaw(db, qPost));

  // Keyless empty-table S4 parity
  db.exec(`CREATE TABLE ${mvDb}.wavg_empty AS ${mvDb}.wavg_t`);
  const emptyTbl = tableRef(mvDb, "wavg_empty", schema);
  const qEmpty = emptyTbl.agg((r) => ({
    a: r.d10.wavg(r.nwu32),
    b: r.d10.wavg(r.wd10),
    c: r.d10.wavg(r.nwd10).where(r.flag),
    d: r.d76.wavg(r.wd76),
  }));
  const mvEmpty = synthesizeMv(qEmpty, { database: mvDb, tableName: "wavg_empty_tgt", viewName: "wavg_empty_mv" });
  db.exec(mvEmpty.tableDdl);
  db.exec(mvEmpty.viewDdl);
  assert.deepEqual(db.query(mvEmpty.rollupReadSql), runRaw(db, qEmpty));

  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
});

test("§12.5, L8, L9 [fixture]: synthesizeMv({ orderBy }) rejects strict subsets of group keys and [] with E-IR while permitting full permutations and keyless [] (#666)", () => {
  const mvDb = "mv_ord_666";
  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
  db.create(mvDb);
  db.exec(`CREATE TABLE ${mvDb}.events (a String, b String, ts DateTime64(3, 'UTC'), v Int64) ENGINE = MergeTree ORDER BY (a, ts)`);

  const ev = tableRef(mvDb, "events", { a: t.String, b: t.String, ts: t.DateTime64(3, "UTC"), v: t.Int64 });
  const qGrouped = ev.groupBy("a", "b").agg((r) => ({ s: r.v.sum(), n: count() })).sortBy("a", "b");
  const qResampled = ev.resample("1h", { on: "ts", by: ["a"] }).agg((r) => ({ s: r.v.sum() })).sortBy("a", "ts");
  const qKeyless = ev.agg((r) => ({ s: r.v.sum(), n: count() }));

  // Strict subsets & empty orderBy when group keys are non-empty -> E-IR + suggestion
  for (const [label, frame, badOrder] of [
    ["grouped []", qGrouped, []],
    ["grouped subset ['a']", qGrouped, ["a"]],
    ["grouped subset ['b']", qGrouped, ["b"]],
    ["resampled []", qResampled, []],
    ["resampled subset ['ts']", qResampled, ["ts"]],
    ["resampled subset ['a']", qResampled, ["a"]],
  ] as const) {
    const err = refusal(() => synthesizeMv(frame, { orderBy: badOrder }));
    assert.equal(err.code, "E-IR", `expected E-IR for ${label}`);
    assert.ok(err.suggestion && err.suggestion.length > 0, `expected suggestion for ${label}`);
  }

  // Unknown key and duplicate key remain E-TYPE
  assert.equal(refusal(() => synthesizeMv(qGrouped, { orderBy: ["a", "b", "unknown"] })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(qGrouped, { orderBy: ["a", "a"] })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(qKeyless, { orderBy: ["a"] })).code, "E-TYPE");

  // Full permutation of group keys & keyless orderBy: [] succeed and execute cleanly on chdb!
  const mvPerm = synthesizeMv(qGrouped, { database: mvDb, tableName: "ord_perm_tgt", viewName: "ord_perm_mv", orderBy: ["b", "a"] });
  assert.match(mvPerm.tableDdl, /ORDER BY \(`b`, `a`\)/);
  const mvKeyless = synthesizeMv(qKeyless, { database: mvDb, tableName: "ord_kl_tgt", viewName: "ord_kl_mv", orderBy: [] });
  assert.match(mvKeyless.tableDdl, /ORDER BY tuple\(\)/);

  db.exec(mvPerm.tableDdl);
  db.exec(mvPerm.viewDdl);
  db.exec(mvKeyless.tableDdl);
  db.exec(mvKeyless.viewDdl);
  db.exec(`INSERT INTO ${mvDb}.events VALUES ('x', '1', '2026-01-01 00:00:00.000', 10), ('y', '2', '2026-01-01 01:00:00.000', 20)`);
  db.exec(`INSERT INTO ${mvDb}.events VALUES ('x', '1', '2026-01-01 02:00:00.000', 30)`);
  assert.deepEqual(db.query(mvPerm.rollupReadSql), runRaw(db, qGrouped));
  assert.deepEqual(db.query(mvKeyless.rollupReadSql), runRaw(db, qKeyless));

  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
});

test("§12.5, L8, L9 [fixture]: synthesizeMv({ partitionBy }) validates temporal column types for date/time partitioning functions and allows valid temporal + nullable partitions (#666)", () => {
  const mvDb = "mv_part_666";
  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
  db.create(mvDb);
  db.exec(`CREATE TABLE ${mvDb}.metrics (
    s String,
    ns Nullable(String),
    lcs LowCardinality(String),
    i Int32,
    f Float64,
    d Date,
    d32 Date32,
    nd Nullable(Date),
    ts DateTime64(3, 'UTC'),
    v Int64
  ) ENGINE = MergeTree ORDER BY (s, ts)`);

  const metrics = tableRef(mvDb, "metrics", {
    s: t.String,
    ns: t.Nullable(t.String),
    lcs: t.LowCardinality(t.String),
    i: t.Int32,
    f: t.Float64,
    d: t.Date,
    d32: t.Date32,
    nd: t.Nullable(t.Date),
    ts: t.DateTime64(3, "UTC"),
    v: t.Int64,
  });

  const qAll = metrics
    .groupBy("s", "ns", "lcs", "i", "f", "d", "d32", "nd", "ts")
    .agg((r) => ({ total: r.v.sum(), n: count() }))
    .sortBy("s", "d", "ts");

  // Non-temporal columns in date/time partition functions, toStartOfHour on Date/Date32, and tz arg on Date/Date32 -> E-TYPE + suggestion
  for (const bad of [
    "toYYYYMM(s)",
    "toYYYYMM(i)",
    "toYYYYMM(ns)",
    "toYYYYMM(lcs)",
    "toYYYYMMDD(s)",
    "toYear(i)",
    "toMonth(f)",
    "toDate(s)",
    "toDate(i)",
    "toStartOfMonth(s)",
    "toStartOfYear(i)",
    "toStartOfDay(s)",
    "toStartOfHour(s)",
    "toStartOfWeek(s)",
    "toStartOfWeek(s, 1)",
    "toStartOfWeek(s, 1, 'UTC')",
    "toStartOfHour(d)",
    "toStartOfHour(d32)",
    "toStartOfWeek(d, 1, 'UTC')",
    "toStartOfMonth(d, 'UTC')",
    "toStartOfYear(d32, 'UTC')",
    "tuple(toYYYYMM(s), ts)",
    ["toYYYYMM(ts)", "toYear(i)"],
  ] as const) {
    const err = refusal(() => synthesizeMv(qAll, { partitionBy: bad }));
    assert.equal(err.code, "E-TYPE", `expected E-TYPE for ${JSON.stringify(bad)}`);
    assert.ok(err.suggestion && err.suggestion.length > 0, `expected suggestion for ${JSON.stringify(bad)}`);
  }

  // Valid temporal partitions (Date, Date32, Nullable(Date), DateTime64) and direct non-temporal group key execute cleanly on chdb!
  const qLive = metrics.groupBy("s", "d", "nd", "ts").agg((r) => ({ total: r.v.sum() })).sortBy("s", "d", "nd", "ts");
  const mvs = [
    synthesizeMv(qLive, { database: mvDb, tableName: "p1_tgt", viewName: "p1_mv", partitionBy: "toYYYYMM(d)" }),
    synthesizeMv(qLive, { database: mvDb, tableName: "p2_tgt", viewName: "p2_mv", partitionBy: "toYYYYMM(nd)" }),
    synthesizeMv(qLive, { database: mvDb, tableName: "p3_tgt", viewName: "p3_mv", partitionBy: ["toStartOfWeek(d, 1)", "toStartOfHour(ts, 'UTC')"] }),
    synthesizeMv(qLive, { database: mvDb, tableName: "p4_tgt", viewName: "p4_mv", partitionBy: "s" }),
  ];
  for (const mv of mvs) {
    assert.match(mv.tableDdl, /SETTINGS allow_nullable_key = 1/);
    db.exec(mv.tableDdl);
    db.exec(mv.viewDdl);
  }
  db.exec(`INSERT INTO ${mvDb}.metrics VALUES
    ('acme', NULL, 'a', 1, 1.0, '2026-01-15', '2026-01-15', NULL, '2026-01-15 10:00:00.000', 5),
    ('acme', 'x',  'a', 2, 2.0, '2026-01-15', '2026-01-15', '2026-02-01', '2026-01-15 11:00:00.000', 7)`);
  db.exec(`INSERT INTO ${mvDb}.metrics VALUES
    ('acme', NULL, 'a', 3, 3.0, '2026-01-15', '2026-01-15', NULL, '2026-01-15 10:00:00.000', 3)`);

  const expected = runRaw(db, qLive);
  for (const mv of mvs) {
    assert.deepEqual(db.query(mv.rollupReadSql), expected);
  }

  db.exec(`DROP DATABASE IF EXISTS ${mvDb}`);
});

test("§12.2, §12.5, L10 [fixture]: seal({ target: 'mv' }) preserves cacheTtlSeconds from .cached() in single- and multi-target manifests (#666)", () => {
  const ev = tableRef("app", "events", { k: t.String, ts: t.DateTime64(3, "UTC"), v: t.Float64 });
  const qCached = ev.groupBy("k").agg((r) => ({ s: r.v.sum() })).cached("5m");
  const qQuant = ev.groupBy("k").agg((r) => ({ s: r.v.sum(), n: count() })).cached("5m", { quantize: "30s" });
  const qResample = ev.resample("1m", { on: "ts", by: "k" }).agg((r) => ({ s: r.v.sum() })).cached("5m");
  const qPlain = ev.groupBy("k").agg((r) => ({ s: r.v.sum(), m: r.v.max() }));

  const sealed = seal({ qCached, qQuant, qResample, qPlain }, { target: "mv" });
  const verified = verifyManifest(sealed.manifest);
  const byAlias = new Map(verified.queries.map((q) => [q.alias, q]));
  assert.equal(byAlias.get("qCached")!.cacheTtlSeconds, 300);
  assert.equal(byAlias.get("qQuant")!.cacheTtlSeconds, 30);
  assert.equal(byAlias.get("qResample")!.cacheTtlSeconds, 60);
  assert.equal("cacheTtlSeconds" in byAlias.get("qPlain")!, false);

  const dts = sealedTypesOf(verified, "MvManifest", "@chdf/chdf", { docs: true });
  assert.match(dts, /ttl 300s/);
  assert.match(dts, /ttl 30s/);
  assert.match(dts, /ttl 60s/);

  // Multi-target seal({ targets: ["endpoints", "mv"] }) preserves identical cacheTtlSeconds on both outputs
  const multi = seal({ qCached }, { targets: ["endpoints", "mv"] });
  assert.equal(multi.outputs!.mv!.manifest.queries[0]!.cacheTtlSeconds, 300);
  assert.equal(multi.outputs!.endpoints!.manifest.queries[0]!.cacheTtlSeconds, 300);
});

test("§12.2, §12.5, L10, L11 [fixture]: #675 (decision 0227) multi-target seal({ targets: ['endpoints', 'mv'] }) skips MV-ineligible exports with warnings & metadata while keeping single-target mv and 0-eligible modules strict", () => {
  const ev = tableRef("app", "events", {
    tenant: t.String,
    ts: t.DateTime64(3, "UTC"),
    v: t.Float64,
    note: t.String,
  });
  const dailyTotals = ev.groupBy("tenant").agg((r) => ({ total: r.v.sum(), n: count() })).sortBy("tenant");
  const byParam = ev.filter((r) => r.tenant.eq(param("tenant"))).select("ts", "v", "note");
  const rawDetail = ev.filter((r) => r.v.gt(0)).sortBy("ts").limit(10);

  // 1. Mixed module with targets: ["endpoints", "mv"] seals all 3 endpoints and synthesizes MV for dailyTotals while recording skipped metadata + warnings
  const mixed = seal(
    { dailyTotals, byParam, rawDetail },
    {
      targets: ["endpoints", "mv"],
      mvDatabase: "rollups",
      serverParams: ["tenant"],
    },
  );
  assert.equal(mixed.manifest.queries.length, 3);
  assert.equal(mixed.outputs!.endpoints!.manifest.queries.length, 3);
  assert.equal(mixed.outputs!.endpoints!.skipped, undefined);
  assert.equal(mixed.outputs!.endpoints!.manifest.queries.find((q) => q.alias === "byParam")?.parameters[0]?.serverOnly, true);
  assert.equal(mixed.outputs!.mv!.manifest.queries.length, 1);
  assert.equal(mixed.outputs!.mv!.manifest.queries[0]!.alias, "dailyTotals");
  assert.equal(mixed.outputs!.mv!.skipped?.length, 2);
  assert.deepEqual(
    mixed.outputs!.mv!.skipped!.map((s) => s.alias).sort(),
    ["byParam", "rawDetail"],
  );
  for (const s of mixed.outputs!.mv!.skipped!) {
    assert.ok(s.reason.length > 0, `expected non-empty skip reason for ${s.alias}`);
    assert.ok(
      mixed.warnings.some((w) => w.includes(s.alias) && w.includes("Skipped MV synthesis")),
      `expected warning mentioning skipped alias ${s.alias}`,
    );
  }
  assert.ok(mixed.artifacts?.["endpoints.json"]);
  assert.ok(mixed.artifacts?.["mv.sql"]?.includes("CREATE MATERIALIZED VIEW"));
  assert.ok(mixed.artifacts?.["mv-reads.sql"]);
  assert.ok(mixed.artifacts?.["mv-catalog.json"]);

  // 2. Reversed target order ["mv", "endpoints"] preserves primary endpoints manifest while skipping MV-ineligible exports cleanly
  const reversed = seal({ dailyTotals, byParam, rawDetail }, { targets: ["mv", "endpoints"], mvDatabase: "rollups" });
  assert.equal(reversed.manifest.queries.length, 3);
  assert.equal(reversed.outputs!.mv!.manifest.queries.length, 1);
  assert.equal(reversed.outputs!.mv!.skipped?.length, 2);
  assert.equal(reversed.outputs!.endpoints!.manifest.queries.length, 3);

  // 3. Multi-target with 0 MV-eligible exports still fails with E-CAPABILITY
  const zeroEligibleErr = refusal(() => seal({ byParam, rawDetail }, { targets: ["endpoints", "mv"] }));
  assert.equal(zeroEligibleErr.code, "E-CAPABILITY");
  assert.match(zeroEligibleErr.message, /found no MV-eligible queries/i);

  // 4. Single-target target: "mv" remains strict and fails with E-CAPABILITY on non-MV exports
  const singleMvErr = refusal(() => seal({ dailyTotals, byParam }, { target: "mv" }));
  assert.equal(singleMvErr.code, "E-CAPABILITY");

  // 5. Non-eligibility fatal errors (e.g. raw SQL without allowRaw) STILL fail multi-target sealing
  const withRaw = ev.assign(() => ({ x: sql`1 + 1`.as(t.Int32) })).select("tenant", "x");
  assert.equal(refusal(() => seal({ dailyTotals, withRaw }, { targets: ["endpoints", "mv"] })).code, "E-IR");
});

test("L8, L10, L11 [fixture]: #715 synthesizeMv({ mode: 'refreshable' }) synthesizes RMV DDL for joins, asofJoin, windows, latestBy, qualify, and domain packs with strict clause validation", async () => {
  const { qf } = await import("../src/packs/qf.ts");
  const { rollYield } = await import("../src/packs/futures.ts");
  const { redMetrics } = await import("../src/packs/otel.ts");
  const { tokenUsage } = await import("../src/packs/genai.ts");
  const { retention } = await import("../src/packs/analytics.ts");

  const orders = tableRef("rmv_db", "orders", {
    id: t.Int32,
    user_id: t.Int32,
    ts: t.DateTime64(3, "UTC"),
    amount: t.Float64,
  });
  const users = tableRef("rmv_db", "users", {
    user_id: t.Int32,
    tier: t.String,
  });
  const quotes = tableRef("rmv_db", "quotes", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    bid: t.Float64,
  });
  const bars = tableRef("rmv_db", "bars", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    close: t.Float64,
  });
  const spans = tableRef("rmv_db", "spans", {
    service: t.String,
    ts: t.DateTime64(3, "UTC"),
    dur_ms: t.Float64,
    status: t.String,
  });
  const llm = tableRef("rmv_db", "llm", {
    model: t.String,
    prompt_tokens: t.UInt64,
    completion_tokens: t.UInt64,
  });
  const curve = tableRef("rmv_db", "curve", {
    root: t.String,
    ts: t.DateTime64(3, "UTC"),
    front_px: t.Float64,
    back_px: t.Float64,
    dte_gap: t.Float64,
  });
  const events = tableRef("rmv_db", "events", {
    user_id: t.Int32,
    ts: t.DateTime64(3, "UTC"),
    ev: t.String,
  });

  // 1. Multi-table join + window + qualify + full RMV options
  const joined = orders
    .join(users, { on: ["user_id"] })
    .expect(law.unique("id"), { assume: true })
    .assign((r) => ({
      rn: rowNumber({ orderBy: [desc(r.ts), desc(r.id)] }).over({ by: r.tier }),
    }))
    .qualify((r) => r.rn.eq(1))
    .select("id", "tier", "amount", "ts");

  const rmv = synthesizeMv(joined, {
    mode: "refreshable",
    database: "rollups",
    tableName: "top_order_by_tier",
    viewName: "top_order_by_tier_rmv",
    orderBy: ["tier", "id"],
    partitionBy: "toYYYYMM(ts, 'UTC')",
    onCluster: "analytics_cluster",
    refresh: {
      every: "5 minute",
      offset: "30 second",
      randomize: "10 second",
      dependsOn: ["rmv_db.orders", "users"],
      settings: { refresh_retries: 2, refresh_retry_initial_backoff_ms: 500 },
      append: true,
      empty: true,
    },
  });
  assert.equal(rmv.mode, "refreshable");
  assert.equal(rmv.tableSpec.engine, "MergeTree");
  assert.ok(rmv.readFrame, "expected typed readFrame on refreshable MV result");
  assert.ok(rmv.tableDdl.includes("ENGINE = MergeTree()"));
  assert.ok(rmv.tableDdl.includes("PARTITION BY toYYYYMM(`ts`, 'UTC')"));
  assert.ok(rmv.tableDdl.includes("ORDER BY (`tier`, `id`)"));
  assert.ok(rmv.tableDdl.includes("ON CLUSTER `analytics_cluster`"));
  assert.ok(rmv.viewDdl.includes("REFRESH EVERY 5 MINUTE OFFSET 30 SECOND"));
  assert.ok(rmv.viewDdl.includes("RANDOMIZE FOR 10 SECOND"));
  assert.ok(rmv.viewDdl.includes("DEPENDS ON `rmv_db`.`orders`, `rollups`.`users`"));
  assert.ok(rmv.viewDdl.includes("SETTINGS refresh_retries = 2, refresh_retry_initial_backoff_ms = 500"));
  assert.ok(rmv.viewDdl.includes("APPEND"));
  assert.ok(rmv.viewDdl.includes("TO `rollups`.`top_order_by_tier`\nEMPTY"));
  assert.equal(rmv.rollupReadSql, "SELECT `id`, `tier`, `amount`, `ts` FROM `rollups`.`top_order_by_tier`");
  assert.equal(rmv.readFrame!.sql().sql, "SELECT _chdf_0.`id` AS `id`, _chdf_0.`tier` AS `tier`, _chdf_0.`amount` AS `amount`, _chdf_0.`ts` AS `ts` FROM `rollups`.`top_order_by_tier` AS _chdf_0");

  // 2. REFRESH AFTER syntax
  const rmvAfter = synthesizeMv(orders.latestBy({ key: "user_id", orderBy: ["ts", "id"] }), {
    mode: "refreshable",
    refresh: { after: "1 hour", empty: true },
  });
  assert.ok(rmvAfter.viewDdl.includes("REFRESH AFTER 1 HOUR"));

  // 3. asofJoin + bound param inlining + domain packs (qf, futures, otel, genai, analytics)
  const asof = orders
    .filter((r) => r.amount.gt(param("minAmt", t.Float64)))
    .bind({ minAmt: 10 })
    .asofJoin(quotes, { on: [], time: "ts", tieBreak: "bid" });
  const rmvAsof = synthesizeMv(asof, { mode: "refreshable", refresh: { every: "1 HOUR" } });
  assert.ok(rmvAsof.viewDdl.includes("CAST('10' AS Float64)"));

  for (const [name, f] of [
    ["qf.drawdown", qf.drawdown(bars.expect(law.unique("sym", "ts"), { assume: true }), { value: "close", on: "ts", by: "sym" })],
    ["futures.rollYield", curve.assign((r) => ({ ry: rollYield({ frontPrice: r.front_px, backPrice: r.back_px, dt: r.dte_gap }).annualizedRollYield }))],
    ["otel.redMetrics", redMetrics(spans, { time: "ts", service: "service", duration: "dur_ms", durationUnit: "ms", status: "status" })],
    ["genai.tokenUsage", tokenUsage(llm, { model: "model", inputTokens: "prompt_tokens", outputTokens: "completion_tokens" })],
    ["analytics.retention", retention(events, { periods: 2, entity: "user_id", on: "ts", event: "ev", startEvent: "signup", returnEvent: "active" })],
  ] as const) {
    const out = synthesizeMv(f as never, { mode: "refreshable", refresh: { every: "10 MINUTE" } });
    assert.equal(out.mode, "refreshable", name);
    assert.ok(out.viewDdl.includes("REFRESH EVERY 10 MINUTE"), name);
  }

  // 4. Validation refusals: EVERY+AFTER, neither, offset with AFTER, hostile interval, unbound param, raw SQL, refresh on incremental.
  assert.equal(refusal(() => synthesizeMv(orders, { mode: "refreshable", refresh: { every: "1 HOUR", after: "5 MINUTE" } })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(orders, { mode: "refreshable", refresh: {} })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(orders, { mode: "refreshable", refresh: { after: "1 HOUR", offset: "5 MINUTE" } })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(orders, { mode: "refreshable", refresh: { every: "1 HOUR; DROP TABLE x" } })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeMv(orders.filter((r) => r.amount.gt(param("x", t.Float64))), { mode: "refreshable", refresh: { every: "1 HOUR" } })).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(orders.assign(() => ({ z: sql`1 + 1`.as(t.Int32) })), { mode: "refreshable", refresh: { every: "1 HOUR" } })).code, "E-CAPABILITY");
  assert.equal(refusal(() => synthesizeMv(orders.groupBy("user_id").agg((r) => ({ s: r.amount.sum() })), { refresh: { every: "1 HOUR" } })).code, "E-TYPE");
});

test("L8, L10 [fixture]: #715 synthesizeBackfill() emits deterministic L8-parameterized insert & atomic replacePartition plans and rejects hostile IDs", () => {
  const src = tableRef("raw", "events", {
    d: t.Date,
    sym: t.String,
    v: t.Int64,
  });

  // 1. mode: "insert" with partitionBy + Date/numeric values
  const insPlan = synthesizeBackfill(src, "mart.events_daily", {
    partitionColumn: "d",
    partitionBy: "toYYYYMM(d)",
    partitions: [202601, 202602],
    settings: { max_insert_threads: 2 },
  });
  assert.equal(insPlan.mode, "insert");
  assert.equal(insPlan.steps.length, 2);
  assert.ok(insPlan.steps[0]!.sql.includes("INSERT INTO `mart`.`events_daily` (`d`, `sym`, `v`)"));
  assert.ok(insPlan.steps[0]!.sql.includes("toYYYYMM(`_chdf_bf`.`d`) = {bf_0:UInt32}"));
  assert.ok(insPlan.steps[0]!.sql.includes("SETTINGS max_insert_threads = 2"));
  assert.deepEqual(insPlan.steps[0]!.params, { bf_0: 202601 });
  assert.deepEqual(insPlan.steps[1]!.params, { bf_0: 202602 });

  // 2. Range slices with { id, from, to }
  const rangePlan = synthesizeBackfill(src, { database: "mart", table: "events_daily" }, {
    partitionColumn: "d",
    partitions: [
      { id: "2026-01", from: "2026-01-01", to: "2026-02-01" },
      { id: "2026-02", from: "2026-02-01", to: "2026-03-01" },
    ],
  });
  assert.ok(rangePlan.steps[0]!.sql.includes("{bf_from:Date}") && rangePlan.steps[0]!.sql.includes("{bf_to:Date}"));
  assert.deepEqual(rangePlan.steps[0]!.params, { bf_from: "2026-01-01", bf_to: "2026-02-01" });

  // 3. mode: "replacePartition" emits DROP / CREATE / INSERT / ALTER TABLE REPLACE PARTITION / DROP
  const rpPlan = synthesizeBackfill(src, "mart.events_daily", {
    partitionColumn: "d",
    partitionBy: "toYYYYMM(d)",
    mode: "replacePartition",
    stagingDatabase: "tmp_stg",
    stagingTablePrefix: "ev_stg",
    partitions: [202601],
  });
  assert.equal(rpPlan.steps[0]!.statements.length, 5);
  assert.ok(rpPlan.steps[0]!.statements[0]!.sql.includes("DROP TABLE IF EXISTS `tmp_stg`.`ev_stg_202601`"));
  assert.ok(rpPlan.steps[0]!.statements[1]!.sql.includes("CREATE TABLE `tmp_stg`.`ev_stg_202601` AS `mart`.`events_daily`"));
  assert.ok(rpPlan.steps[0]!.statements[2]!.sql.includes("INSERT INTO `tmp_stg`.`ev_stg_202601`"));
  assert.equal(rpPlan.steps[0]!.statements[3]!.sql, "ALTER TABLE `mart`.`events_daily` REPLACE PARTITION 202601 FROM `tmp_stg`.`ev_stg_202601`");
  assert.ok(rpPlan.steps[0]!.statements[4]!.sql.includes("DROP TABLE IF EXISTS `tmp_stg`.`ev_stg_202601`"));

  // 4. Rejections: empty partitions, duplicate IDs, missing partitionColumn, hostile REPLACE PARTITION id, unbound params
  assert.equal(refusal(() => synthesizeBackfill(src, "mart.t", { partitionColumn: "d", partitions: [] })).code, "E-TYPE");
  assert.equal(refusal(() => synthesizeBackfill(src, "mart.t", { partitionColumn: "d", partitions: ["2026-01-01", "2026-01-01"] })).code, "E-VALUE");
  assert.equal(refusal(() => synthesizeBackfill(src, "mart.t", { partitionColumn: "missing", partitions: ["2026-01-01"] })).code, "E-NAME");
  assert.equal(refusal(() => synthesizeBackfill(src, "mart.t", { partitionColumn: "d", mode: "replacePartition", partitions: [{ id: "202601; DROP TABLE x", from: "2026-01-01" }] })).code, "E-VALUE");
  assert.equal(refusal(() => synthesizeBackfill(src.filter((r) => r.v.gt(param("minV", t.Int64))), "mart.t", { partitionColumn: "d", partitions: ["2026-01-01"] })).code, "E-UNBOUND");
});

test("§12.5, L8, L10 [fixture]: synthesizeMv({ populateAtomically }) emits materialized_views_populate_atomically = 1 on MV DDL only (ADR 0245)", () => {
  const src = tableRef("analytics", "events", {
    d: t.Date,
    tenant: t.String,
    v: t.Int64,
  });
  const agg = src.groupBy((r) => ({ d: r.d, tenant: r.tenant })).agg((r) => ({ total: r.v.sum() }));

  // Default / false omits setting
  const plain = synthesizeMv(agg);
  assert.doesNotMatch(plain.viewDdl, /materialized_views_populate_atomically/);
  const off = synthesizeMv(agg, { populateAtomically: false });
  assert.doesNotMatch(off.viewDdl, /materialized_views_populate_atomically/);

  // Incremental MV with populateAtomically: true appends SETTINGS clause on CREATE MATERIALIZED VIEW (not INSERT backfill)
  const incAtomic = synthesizeMv(agg, { populateAtomically: true });
  assert.match(incAtomic.viewDdl, /\nSETTINGS materialized_views_populate_atomically = 1;$/);
  assert.doesNotMatch(incAtomic.backfillSql, /materialized_views_populate_atomically/);

  // Refreshable MV merges materialized_views_populate_atomically = 1 into SETTINGS
  const rmvAtomic = synthesizeMv(agg, {
    mode: "refreshable",
    refresh: { every: "1 HOUR", settings: { refresh_retries: 3 } },
    populateAtomically: true,
  });
  assert.match(rmvAtomic.viewDdl, /SETTINGS .*materialized_views_populate_atomically = 1/);
  assert.match(rmvAtomic.viewDdl, /SETTINGS .*refresh_retries = 3/);
  assert.doesNotMatch(rmvAtomic.backfillSql, /materialized_views_populate_atomically/);

  // Reject non-boolean populateAtomically
  assert.equal(refusal(() => synthesizeMv(agg, { populateAtomically: "yes" as unknown as boolean })).code, "E-TYPE");
});




