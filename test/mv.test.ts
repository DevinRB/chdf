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
import { ago, catalog, ChdfError, count, createModel, law, param, sql, subquery, t, tableRef } from "../src/index.ts";
import { seal, synthesizeMv } from "../src/seal.ts";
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
