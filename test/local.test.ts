// toLocal in chdf (§5.7, M5 #49, decision 0097): in-memory subset (`filter`, `select`, `sortBy`, `head`,
// and `groupBy().agg()` with `count`, `sum`, `min`, `max`, `mean`), parity-tested against
// live ClickHouse on S2, S3, S4, S5, S13, S14, and S19, plus E-UNSUPPORTED-LOCAL and E-DETACHED.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUILTIN_LOCAL,
} from "../src/builtins.ts";
import { nodeType } from "../src/expr.ts";
import { fromRows } from "../src/io.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl } from "../src/result.ts";
import {
  ChdfError,
  aggFn,
  ago,
  agoDate,
  all,
  any,
  asc,
  coalesce,
  concat,
  concatWs,
  connect,
  count,
  cumeDist,
  denseRank,
  desc,
  dictGet,
  expr,
  fn,
  greatest,
  law,
  least,
  lit,
  now,
  nthValue,
  ntile,
  param,
  percentRank,
  rank,
  rowNumber,
  sql,
  subquery,
  t,
  tableRef,
  toLocal,
  when,
  where,
  window,
  windowFunnel,
  type DateValue,
  type DecimalValue,
  type InstantValue,
  type Table,
} from "../src/index.ts";
import { type Row as DiffRow } from "../dogfood/engine.ts";
import {
  Lab,
  accepts,
  asofSample,
  compare,
  exprSample,
  limitBySample,
  numericSample,
  orderedRowSample,
  reductionSample,
  reference,
  resampleSample,
  rollTimeSample,
  sample,
  serverText,
  temporalSample,
  unionSample,
} from "./differential.ts";
import { engine } from "./fixture.ts";
import {
  build,
  frameOf,
  generateCase,
  joinCase,
  show,
  tableOf,
  type Case,
  type Step,
  type X,
} from "./generate.ts";
import { parseType as refTypeOf, type Ty, type Value as RefValue } from "./reference.ts";

const db = engine();

function codeOf(run: () => unknown): string {
  try {
    run();
    assert.fail("expected ChdfError");
  } catch (e) {
    assert.ok(e instanceof ChdfError, `expected ChdfError, got ${String(e)}`);
    return e.code;
  }
}

/** Normalize any fetched/local Table into canonical strings per cell for cell-for-cell ClickHouse parity. */
function canonicalRows(table: Table): string[][] {
  const cols = table.columns;
  const out: string[][] = [];
  for (let r = 0; r < table.numRows; r++) {
    const row: string[] = [];
    for (let c = 0; c < cols.length; c++) {
      const v = table.col(cols[c]!.name).get(r);
      if (v === null) row.push("NULL");
      else if (typeof v === "number") row.push(Number.isNaN(v) ? "NaN" : Object.is(v, -0) ? "0" : String(v));
      else if (typeof v === "bigint") row.push(v.toString());
      else if (typeof v === "boolean") row.push(v ? "true" : "false");
      else if (typeof v === "string") row.push(v);
      else if (typeof (v as { toISOString?: () => string }).toISOString === "function") row.push((v as { toISOString: () => string }).toISOString());
      else row.push(String(v));
    }
    out.push(row);
  }
  return out;
}

test("S2, S3, S4, L9 [fixture]: (§5.3, §5.7) toLocal() executes argMax/argMin (single, priority tuple, .where(), NULL/NaN/empty, Array/Map/Decimal/Bool, windows) identically to ClickHouse (#511)", async () => {
  db.exec("DROP TABLE IF EXISTS default.local_argmax_t");
  db.exec(`
    CREATE TABLE default.local_argmax_t (
      grp String,
      series Nullable(String),
      as_of Nullable(Date32),
      ingested DateTime64(3, 'UTC'),
      seq Int32,
      wt Nullable(Float64),
      amt Nullable(Decimal(18, 4)),
      flag Bool,
      tags Array(Int32),
      meta Map(String, Int32)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.local_argmax_t VALUES
      ('g1', 'DGS5',  '2026-01-01', '2026-01-01 00:00:00.000', 1, 1.0,  '4.1000', true,  [1, 2], map('a', 1)),
      ('g1', 'DGS10', '2026-01-02', '2026-01-01 01:00:00.000', 2, 3.0,  '4.2500', false, [3],    map('b', 2)),
      ('g1', 'DGS10', NULL,         '2026-01-01 02:00:00.000', 3, nan,  '4.3500', true,  [4],    map('c', 3)),
      ('g1', NULL,    '2026-01-04', '2026-01-01 03:00:00.000', 4, 2.0,  NULL,     false, [],     map()),
      ('g2', 'DGS10', NULL,         '2026-01-01 00:00:00.000', 5, nan,  '5.0000', true,  [9],    map('z', 9)),
      ('g3', 'DGS5',  NULL,         '2026-01-01 00:00:00.000', 6, NULL, NULL,     false, [],     map())
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  const ref = tableRef("default", "local_argmax_t", {
    grp: t.String,
    series: t.Nullable(t.String),
    as_of: t.Nullable(t.Date32),
    ingested: t.DateTime64(3, "UTC"),
    seq: t.Int32,
    wt: t.Nullable(t.Float64),
    amt: t.Nullable(t.Decimal(18, 4)),
    flag: t.Bool,
    tags: t.Array(t.Int32),
    meta: t.Map(t.String, t.Int32),
  });
  const remote = conn.attach(ref);
  const local = toLocal(await remote.collect());

  const runAgg = (f: typeof remote | typeof local) =>
    (f as typeof remote)
      .groupBy("grp")
      .agg((r) => ({
        by_date: r.amt.argMax(r.as_of),
        min_by_date: r.amt.argMin(r.as_of),
        where_mx: r.amt.argMax(r.ingested).where(r.flag),
        prio_mx: r.amt.argMax([r.series.eq("DGS10"), r.ingested]),
        prio_null_mx: r.amt.argMax([r.as_of, r.seq]),
        prio_null_mn: r.amt.argMin([r.as_of, r.seq]),
        prio_nan_mx: r.amt.argMax([r.wt, r.seq]),
        prio_nan_mn: r.amt.argMin([r.wt, r.seq]),
        all_null_mn: r.amt.argMin([r.as_of, r.seq]).where(r.seq.eq(3)),
        flag_mx: r.flag.argMax(r.ingested),
        tags_empty: r.tags.argMax(r.seq).where(r.seq.gt(99)),
        meta_empty: r.meta.argMin(r.seq).where(r.seq.gt(99)),
      }))
      .sortBy("grp");

  const sqlAgg = await runAgg(remote).collect();
  const locAgg = await runAgg(local).collect();
  assert.deepEqual(canonicalRows(locAgg), canonicalRows(sqlAgg));

  const addWin = <R extends { amt: typeof remote.c.amt; as_of: typeof remote.c.as_of; seq: typeof remote.c.seq; grp: typeof remote.c.grp }>(r: R) => ({
    w_mx: r.amt.argMax([r.as_of, r.seq]).over({ by: r.grp }),
    w_cum: r.amt.argMin(r.seq).cum({ by: r.grp, orderBy: ["seq"] }),
  });
  const winLocal = local.expect(law.unique("grp", "seq"), { assume: true }).assign(addWin).select("seq", "w_mx", "w_cum").sortBy("seq");
  const winRemote = remote.expect(law.unique("grp", "seq"), { assume: true }).assign(addWin).select("seq", "w_mx", "w_cum").sortBy("seq");
  assert.deepEqual(canonicalRows(await winLocal.collect()), canonicalRows(await winRemote.collect()));
});

test("S2, S3, S4, L9 [fixture]: (§5.3, §5.7) toLocal() matches ClickHouse on single-float NaN edge cases, composite Tuple/Array/Map first/last/argMax/argMin, and roll() guards (#521)", async () => {
  db.exec("DROP TABLE IF EXISTS default.local_521_t");
  db.exec(`
    CREATE TABLE default.local_521_t (
      grp String,
      ord Int32,
      ts DateTime64(3, 'UTC'),
      nts Nullable(DateTime64(3, 'UTC')),
      v Nullable(String),
      k32 Float32,
      k64 Float64,
      kn Nullable(Float64),
      arr Array(Int32),
      mp Map(String, Int32),
      tup Tuple(Int32, String)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.local_521_t VALUES
      ('g1', 1, '2026-01-01 00:00:00.000', NULL,                       'a_nan',     nan,  nan,  nan,  [1, 2], map('a', 1), tuple(1, 'x')),
      ('g1', 2, '2026-01-01 01:00:00.000', '2026-01-01 01:00:00.000',  'b_ninf',    -inf, -inf, -inf, [3],    map('b', 2), tuple(2, 'y')),
      ('g2', 1, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000',  'a_pinf',    inf,  inf,  inf,  [4],    map('c', 3), tuple(3, 'z')),
      ('g2', 2, '2026-01-01 01:00:00.000', '2026-01-01 01:00:00.000',  'b_nan',     nan,  nan,  nan,  [5],    map('d', 4), tuple(4, 'w')),
      ('g3', 1, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000',  'only_nan',  -nan, -nan, -nan, [6],    map('e', 5), tuple(5, 'u')),
      ('g4', 1, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000',  'a_nullk',   0,    0,    NULL, [7],    map('f', 6), tuple(6, 't')),
      ('g4', 2, '2026-01-01 01:00:00.000', '2026-01-01 01:00:00.000',  'b_nan',     nan,  nan,  nan,  [8],    map('g', 7), tuple(7, 's')),
      ('g5', 1, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000',  NULL,        nan,  nan,  nan,  [9],    map('h', 8), tuple(8, 'r')),
      ('g5', 2, '2026-01-01 01:00:00.000', '2026-01-01 01:00:00.000',  'ok',        nan,  nan,  nan,  [10],   map('i', 9), tuple(9, 'q')),
      ('g6', 1, '2026-01-01 00:00:00.000', NULL,                       'only_null', 0,    0,    NULL, [11],   map('j', 10), tuple(10, 'p'))
  `);

  const ch = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["default"] });
  try {
    const ref = tableRef("default", "local_521_t", {
      grp: t.String,
      ord: t.Int32,
      ts: t.DateTime64(3, "UTC"),
      nts: t.Nullable(t.DateTime64(3, "UTC")),
      v: t.Nullable(t.String),
      k32: t.Float32,
      k64: t.Float64,
      kn: t.Nullable(t.Float64),
      arr: t.Array(t.Int32),
      mp: t.Map(t.String, t.Int32),
      tup: t.Tuple(t.Int32, t.String),
    });
    const remote = ch.attach(ref).expect(law.unique("grp", "ord"), { assume: true });
    const fetched = await ch.attach(ref).collect();
    const local = toLocal(fetched).expect(law.unique("grp", "ord"), { assume: true });

    const runFloatNan = (f: typeof remote | typeof local) =>
      (f as typeof remote)
        .groupBy("grp")
        .agg((r) => ({
          am64: r.v.argMax(r.k64),
          an64: r.v.argMin(r.k64),
          am32: r.v.argMax(r.k32),
          an32: r.v.argMin(r.k32),
          amn: r.v.argMax(r.kn),
          ann: r.v.argMin(r.kn),
          amn_where: r.v.argMax(r.kn).where(r.ord.ge(1)),
          ann_where: r.v.argMin(r.kn).where(r.ord.ge(1)),
        }))
        .sortBy("grp");

    assert.deepEqual(canonicalRows(await runFloatNan(local).collect()), canonicalRows(await runFloatNan(remote).collect()));

    const runComposites = (f: typeof remote | typeof local) =>
      (f as typeof remote)
        .groupBy("grp")
        .agg((r) => ({
          arr_mx: r.arr.argMax(r.ord),
          arr_empty: r.arr.argMax(r.ord).where(r.ord.gt(99)),
          arr_f_empty: r.arr.first({ orderBy: r.ord }).where(r.ord.gt(99)),
          mp_mn: r.mp.argMin(r.ord),
          mp_empty: r.mp.argMin(r.ord).where(r.ord.gt(99)),
          mp_l_empty: r.mp.last({ orderBy: r.ord }).where(r.ord.gt(99)),
          tup_mx: r.tup.argMax(r.ord),
          tup_empty: r.tup.argMax(r.ord).where(r.ord.gt(99)),
          tup_f_empty: r.tup.first({ orderBy: r.ord }).where(r.ord.gt(99)),
          tup_l_nonempty: r.tup.last({ orderBy: r.ord }),
        }))
        .sortBy("grp");

    const remoteComp = await runComposites(remote).collect();
    const localComp = await runComposites(local).collect();
    assert.equal(remoteComp.meta.schemaDrift, undefined);
    assert.deepEqual(
      localComp.columns.map((c) => [c.name, c.typeText]),
      remoteComp.columns.map((c) => [c.name, c.typeText]),
    );
    assert.deepEqual(canonicalRows(localComp), canonicalRows(remoteComp));

    // Rolling windows over Nullable(Tuple) match ClickHouse (including NULL below minPeriods and NULL time key); Array/Map reject roll() with E-CAPABILITY.
    const rollTup = (f: typeof remote | typeof local) =>
      (f as typeof remote)
        .assign((r) => ({
          w_over: r.tup.argMax(r.ord).over({ by: r.grp }),
          w_cum: r.tup.argMin(r.ord).cum({ by: r.grp, orderBy: ["grp", "ord"] }),
          w_roll_rows: r.tup.argMax(r.ord).roll({ rows: 2, by: r.grp, orderBy: ["grp", "ord"], minPeriods: 2 }),
          w_roll_time: r.tup.argMax(r.ord).roll({ window: "2h", on: r.nts, by: r.grp }),
        }))
        .select("grp", "ord", "w_over", "w_cum", "w_roll_rows", "w_roll_time")
        .sortBy("grp", "ord");

    const rTup = await rollTup(remote).collect();
    const lTup = await rollTup(local).collect();
    assert.equal(rTup.meta.schemaDrift, undefined);
    assert.deepEqual(canonicalRows(lTup), canonicalRows(rTup));

    assert.equal(codeOf(() => remote.assign((r) => ({ bad: r.arr.argMax(r.ord).roll({ rows: 2, by: r.grp, orderBy: ["grp", "ord"] }) })).sql()), "E-CAPABILITY");
    assert.equal(codeOf(() => local.assign((r) => ({ bad: r.arr.argMax(r.ord).roll({ rows: 2, by: r.grp, orderBy: ["grp", "ord"] }) }))), "E-CAPABILITY");
    assert.equal(codeOf(() => remote.assign((r) => ({ bad: r.mp.first({ orderBy: r.ord }).roll({ rows: 2, by: r.grp, orderBy: ["grp", "ord"] }) })).sql()), "E-CAPABILITY");
    assert.equal(codeOf(() => local.assign((r) => ({ bad: r.mp.first({ orderBy: r.ord }).roll({ rows: 2, by: r.grp, orderBy: ["grp", "ord"] }) }))), "E-CAPABILITY");
  } finally {
    await ch.disconnect();
    db.exec("DROP TABLE IF EXISTS default.local_521_t");
  }
});

const tableName = "local_parity_t";
db.exec(`DROP TABLE IF EXISTS default.${tableName}`);
db.exec(`
  CREATE TABLE default.${tableName} (
    id Int32,
    grp Nullable(String),
    fkey Nullable(Float64),
    qty Nullable(Int64),
    val Nullable(Float64),
    amt Nullable(Decimal(18, 2)),
    flag Bool,
    label String
  ) ENGINE = Memory
`);
db.exec(`
  INSERT INTO default.${tableName} VALUES
    (1, 'a',  0.0,                 10,                 1.5,   10.25, true,  'alpha'),
    (2, 'a', -0.0,                 20,                 2.5,   20.50, false, 'Beta'),
    (3, 'a',  NULL,                NULL,               NULL,  NULL,  true,  'élan'),
    (4, 'b',  nan,                 9007199254740993,   nan,   -5.00, true,  'zeta'),
    (5, 'b',  nan,                 9007199254740995,   4.0,   15.00, false, 'alps'),
    (6, NULL, 1.0,                 -30,               -2.5,   0.75,  true,  'Ωmega'),
    (7, NULL, 1.0,                 50,                 inf,   1.25,  false, 'beta'),
    (8, 'c',  2.0,                 NULL,               nan,   NULL,  false, 'gamma')
`);

const remoteSchema = {
  id: t.Int32,
  grp: t.Nullable(t.String),
  fkey: t.Nullable(t.Float64),
  qty: t.Nullable(t.Int64),
  val: t.Nullable(t.Float64),
  amt: t.Nullable(t.Decimal(18, 2)),
  flag: t.Bool,
  label: t.String,
};

const remote = tableRef("default", tableName, remoteSchema);

async function setupConn() {
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  const attached = conn.attach(remote);
  const fetched = await attached.collect();
  return { conn, attached, fetched };
}

test("M5 (#49) §5.7, S2, S19 [fixture]: toLocal filter, select, sortBy (NULL/NaN placement + UTF-8 order), and head match ClickHouse cell-for-cell", async () => {
  const { attached, fetched } = await setupConn();

  // 1. S2 sortBy asc/desc with explicit nulls: "last" and nulls: "first" over Float64 with NaN, Inf, -0, NULL.
  for (const dir of ["asc", "desc"] as const) {
    for (const nulls of ["last", "first"] as const) {
      const sortFn = dir === "asc" ? asc : desc;
      const expected = canonicalRows(await attached.sortBy(sortFn("val", { nulls }), "id").select("id", "val").collect());
      const actual = canonicalRows(toLocal(fetched).sortBy(sortFn("val", { nulls }), "id").select("id", "val").collect());
      assert.deepEqual(actual, expected, `S2 sortBy val ${dir} nulls ${nulls}`);
    }
  }

  // 2. S19 UTF-8 byte order string sorting (ASCII uppercase/lowercase + accented + Greek).
  const expectedUtf8 = canonicalRows(await attached.sortBy("label").select("id", "label").collect());
  const actualUtf8 = canonicalRows(toLocal(fetched).sortBy("label").select("id", "label").collect());
  assert.deepEqual(actualUtf8, expectedUtf8, "S19 UTF-8 byte order");

  // 3. Filter with callback, formula `where`, Kleene 3-valued logic, and `head(n)`.
  const expectedFilt = canonicalRows(
    await attached
      .filter((r) => r.qty.gt(0).or(r.flag.eq(true)))
      .filter(where`not (label = 'alpha')`)
      .sortBy(desc("id"))
      .select("id", "grp", "qty", "amt")
      .head(4),
  );
  const actualFilt = canonicalRows(
    toLocal(fetched)
      .filter((r) => r.qty.gt(0).or(r.flag.eq(true)))
      .filter(where`not (label = 'alpha')`)
      .sortBy(desc("id"))
      .select("id", "grp", "qty", "amt")
      .head(4),
  );
  assert.deepEqual(actualFilt, expectedFilt, "filter + formula + sortBy + select + head");

  // 4. Record shorthand filter + string builtins.
  const expectedRec = canonicalRows(
    await attached.filter({ grp: ["a", "b"] }).filter((r) => r.label.str.lower().str.startsWith("al")).sortBy("id").select("id", "label").collect(),
  );
  const actualRec = canonicalRows(
    toLocal(fetched).filter({ grp: ["a", "b"] }).filter((r) => r.label.str.lower().str.startsWith("al")).sortBy("id").select("id", "label").collect(),
  );
  assert.deepEqual(actualRec, expectedRec, "record filter + string builtins");

  // 5. head(0) returns 0 rows preserving schema.
  const zero = toLocal(fetched).select("id", "label").head(0);
  assert.equal(zero.numRows, 0);
  assert.deepEqual(zero.columns.map((c) => c.name), ["id", "label"]);
});

test("M5 (#49) §5.7, S3, S4, S5, S13, S14 [fixture]: groupBy().agg() with count, sum, min, max, mean matches ClickHouse on NULLs, NaN, -0, Int64 past 2^53, Decimals, and empty tables", async () => {
  const { attached, fetched } = await setupConn();

  // 1. Group by Nullable(String) with count(), col.count(), sum, min, max, mean across Int64 (>2^53), Float64 (NaN/Inf), Decimal, Bool.
  const aggSpec = (r: typeof remote.c) => ({
    rows: count(),
    nonNullVal: r.val.count(),
    sumQty: r.qty.sum(),
    meanQty: r.qty.mean(),
    minVal: r.val.min(),
    maxVal: r.val.max(),
    sumVal: r.val.sum(),
    meanVal: r.val.mean(),
    sumAmt: r.amt.sum(),
    meanAmt: r.amt.mean(),
    sumFlag: r.flag.sum(),
    sumMin2: r.qty.sum({ minCount: 2 }),
  });

  const expectedByGrp = canonicalRows(await attached.groupBy("grp").agg(aggSpec).sortBy(asc("grp", { nulls: "last" })).collect());
  const actualByGrp = canonicalRows(toLocal(fetched).groupBy("grp").agg(aggSpec).sortBy(asc("grp", { nulls: "last" })).collect());
  assert.deepEqual(actualByGrp, expectedByGrp, "groupBy(grp).agg(...) parity");

  // 2. S5: Group by Nullable(Float64) containing 0, -0 (one group!), NaN, NaN (one group!), NULL (one group!).
  const expectedByFkey = canonicalRows(
    await attached.groupBy("fkey").agg((r) => ({ n: count(), ids: r.id.sum(), lo: r.id.min(), hi: r.id.max() })).sortBy(asc("fkey", { nulls: "last" })).collect(),
  );
  const actualByFkey = canonicalRows(
    toLocal(fetched).groupBy("fkey").agg((r) => ({ n: count(), ids: r.id.sum(), lo: r.id.min(), hi: r.id.max() })).sortBy(asc("fkey", { nulls: "last" })).collect(),
  );
  assert.deepEqual(actualByFkey, expectedByFkey, "S5 groupBy float (-0/0, NaN/NaN, NULL)");

  // 3. S4: Empty table (filtered to 0 rows) — grouped produces 0 rows, ungrouped produces 1 row with S4 empty defaults.
  const emptyGrouped = toLocal(fetched).filter((r) => r.id.lt(0)).groupBy("grp").agg((r) => ({ n: count(), s: r.qty.sum(), m: r.qty.mean() })).collect();
  assert.equal(emptyGrouped.numRows, 0);

  const emptyUngroupedExpected = canonicalRows(
    await attached.filter((r) => r.id.lt(0)).agg((r) => ({ n: count(), c: r.qty.count(), s: r.qty.sum(), m: r.qty.mean(), lo: r.qty.min(), hi: r.qty.max() })).collect(),
  );
  const emptyUngroupedActual = canonicalRows(
    toLocal(fetched).filter((r) => r.id.lt(0)).groupBy([]).agg((r) => ({ n: count(), c: r.qty.count(), s: r.qty.sum(), m: r.qty.mean(), lo: r.qty.min(), hi: r.qty.max() })).collect(),
  );
  assert.deepEqual(emptyUngroupedActual, emptyUngroupedExpected, "S4 ungrouped agg over 0 rows");
});

test("M5 (#49) §5.7 [fixture]: operations outside the listed subset throw E-UNSUPPORTED-LOCAL, detached tables throw E-DETACHED, and L1/L2/L10 + Arrow round-trip hold", async () => {
  const { fetched } = await setupConn();
  const lf = toLocal(fetched);

  // L1 & L2: not thenable, frozen, branching does not mutate.
  assert.equal("then" in (lf as unknown as Record<string, unknown>), false);
  assert.ok(Object.isFrozen(lf));
  const branchA = lf.filter((r) => r.id.le(3));
  const branchB = lf.filter((r) => r.id.gt(5));
  assert.equal(branchA.collect().numRows, 3);
  assert.equal(branchB.collect().numRows, 3);
  assert.equal(lf.collect().numRows, 8);

  // Columnar Table output works with toFloat64Array and toArrow().
  const out = lf.select("id", "val", "label").sortBy("id").collect();
  assert.equal(out.meta.order, "total");
  assert.equal(out.col("id").toFloat64Array()[0], 1);
  assert.ok(out.toArrow().byteLength > 0);

  // E-UNSUPPORTED-LOCAL on operations remaining outside the local subset (aggFn, dictGet, collate, sql, fn).
  assert.equal(codeOf(() => lf.groupBy("grp").agg((r) => ({ u: aggFn.uniqExact(r.label) }))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.assign((r) => ({ d: dictGet("d", "a", r.id) }))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.sortBy({ by: "label", collate: "en" } as never)), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.filter((r) => r.id.eq(param("p", t.Int32))).collect()), "E-UNBOUND");
  assert.equal(lf.filter((r) => r.id.eq(param("p", t.Int32))).bind({ p: 1 }).collect().numRows, 1);
  assert.equal(codeOf(() => lf.filter(() => sql`1 = 1` as never)), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.filter((r) => fn.abs!(r.id).as(t.Int32).gt(0))), "E-UNSUPPORTED-LOCAL");

  // E-DETACHED on detached input table (both before toLocal and after toLocal before collect).
  const lfBeforeDetach = toLocal(fetched);
  fetched.detach();
  assert.equal(codeOf(() => toLocal(fetched)), "E-DETACHED");
  assert.equal(codeOf(() => lfBeforeDetach.collect()), "E-DETACHED");
  assert.equal(codeOf(() => lfBeforeDetach.head(2)), "E-DETACHED");
});

test("§5.7, S5, S6, S9 [fixture]: toLocal assign, drop, rename, distinct, limit (offset), join, and leftJoin match ClickHouse cell-for-cell (#357)", async () => {
  const rightTableName = "local_parity_right";
  db.exec(`DROP TABLE IF EXISTS default.${rightTableName}`);
  db.exec(`
    CREATE TABLE default.${rightTableName} (
      rkey Nullable(String),
      score Int32,
      label String
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${rightTableName} VALUES
      ('a',  100, 'alpha_r'),
      ('b',  200, 'beta_r'),
      ('b',  250, 'beta_r2'),
      (NULL, 300, 'null_r'),
      ('z',  999, 'unmatched_r')
  `);

  const rightRef = tableRef("default", rightTableName, {
    rkey: t.Nullable(t.String),
    score: t.Int32,
    label: t.String,
  });

  const { conn, attached, fetched } = await setupConn();
  const rightAttached = conn.attach(rightRef);
  const rightFetched = await rightAttached.collect();

  // 1. assign (new + overwrite), drop, rename, limit with offset
  const remoteTransformed = attached
    .assign((r) => ({
      doubled: r.val.mul(2),
      label: r.label.str.upper(),
    }))
    .drop("amt", "fkey")
    .rename({ label: "upper_label" })
    .sortBy("id")
    .limit(4, { offset: 2 });
  const localTransformed = toLocal(fetched)
    .assign((r) => ({
      doubled: r.val.mul(2),
      label: r.label.str.upper(),
    }))
    .drop("amt", "fkey")
    .rename({ label: "upper_label" })
    .sortBy("id")
    .limit(4, { offset: 2 });
  assert.deepEqual(
    canonicalRows(localTransformed.collect()),
    canonicalRows(await remoteTransformed.collect()),
    "assign + drop + rename + limit(offset)",
  );

  // 2. distinct() preserving S5 (-0/0, NaN/NaN, NULL/NULL collapse)
  const remoteDistinct = attached.select("grp", "fkey").distinct().sortBy("grp", "fkey");
  const localDistinct = toLocal(fetched).select("grp", "fkey").distinct().sortBy("grp", "fkey");
  assert.deepEqual(
    canonicalRows(localDistinct.collect()),
    canonicalRows(await remoteDistinct.collect()),
    "S5 distinct()",
  );

  // 3. inner, left, semi, anti joins with mapped keys, suffix collision handling, and nullsEqual
  for (const how of ["inner", "left"] as const) {
    for (const nullsEqual of [false, true] as const) {
      const remoteJoined = attached
        .select("id", "grp", "label")
        .join(rightAttached, { on: { grp: "rkey" }, how, nullsEqual, suffix: "_r" })
        .sortBy("id", "score");
      const localJoined = toLocal(fetched)
        .select("id", "grp", "label")
        .join(rightFetched, { on: { grp: "rkey" }, how, nullsEqual, suffix: "_r" })
        .sortBy("id", "score");
      assert.deepEqual(
        canonicalRows(localJoined.collect()),
        canonicalRows(await remoteJoined.collect()),
        `S6/S9 join how=${how} nullsEqual=${String(nullsEqual)}`,
      );
    }
  }
  for (const how of ["semi", "anti"] as const) {
    for (const nullsEqual of [false, true] as const) {
      const remoteJoined = attached
        .select("id", "grp", "label")
        .join(rightAttached, { on: { grp: "rkey" }, how, nullsEqual })
        .sortBy("id");
      const localJoined = toLocal(fetched)
        .select("id", "grp", "label")
        .join(rightFetched, { on: { grp: "rkey" }, how, nullsEqual })
        .sortBy("id");
      assert.deepEqual(
        canonicalRows(localJoined.collect()),
        canonicalRows(await remoteJoined.collect()),
        `S6/S9 join how=${how} nullsEqual=${String(nullsEqual)}`,
      );
    }
  }

  // 4. leftJoin sugar accepting another LocalFrame directly
  const rightFilteredLocal = toLocal(rightFetched).filter((r) => r.score.ge(200));
  const remoteLeft = attached
    .select("id", "grp")
    .leftJoin(rightAttached.filter((r) => r.score.ge(200)), { on: { grp: "rkey" } })
    .sortBy("id", "score");
  const localLeft = toLocal(fetched)
    .select("id", "grp")
    .leftJoin(rightFilteredLocal, { on: { grp: "rkey" } })
    .sortBy("id", "score");
  assert.deepEqual(canonicalRows(localLeft.collect()), canonicalRows(await remoteLeft.collect()), "leftJoin with LocalFrame");

  // 5. Validation errors: drop all columns, duplicate rename, unsupported server fn()
  assert.equal(codeOf(() => toLocal(fetched).select("id").drop("id")), "E-TYPE");
  assert.equal(codeOf(() => toLocal(fetched).rename({ id: "grp" })), "E-DUPCOL");
  assert.equal(codeOf(() => toLocal(fetched).assign((r) => ({ bad: fn.abs(r.id) }))), "E-UNSUPPORTED-LOCAL");
});

test("decision 0122 [fixture]: LocalFrame inspect/toString summarizes pipeline lazily and show() prints an aligned table", async () => {
  const { inspect } = await import("node:util");
  const { fromCsv } = await import("../src/io.ts");
  const tbl = fromCsv("symbol,price,qty\nAAPL,185.5,100\nMSFT,420.25,50\nNVDA,130.0,200\n", {
    columns: { symbol: t.String, price: t.Float64, qty: t.Int32 },
  });
  const lf = toLocal(tbl)
    .filter((r) => r.qty.ge(50))
    .sortBy(desc("price"));

  const inspected = inspect(lf);
  assert.match(inspected, /^LocalFrame \(3 cols · 3 source rows · 2 steps\)/);
  assert.ok(inspected.includes("table -> filter -> sortBy"));
  assert.ok(inspected.includes("cols: symbol: String, price: Float64, qty: Int32"));
  assert.equal(String(lf), inspected);

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const shown = lf.show(2);
    assert.equal(shown.numRows, 2);
    assert.equal(shown.col("symbol").get(0), "MSFT");
    assert.equal(shown.col("symbol").get(1), "AAPL");
  } finally {
    console.log = origLog;
  }
  assert.equal(logs.length, 1);
  assert.ok(logs[0]!.includes("symbol") && logs[0]!.includes("MSFT") && logs[0]!.includes("420.25") && logs[0]!.includes("─┼─"));
  assert.ok(!logs[0]!.includes("NVDA"), "show(2) should display only top 2 rows");
});

test("§5.7, decision 0127 [fixture]: toLocal() evaluates core scalar math built-ins (ln, exp, sqrt, erf, erfc) with IEEE 754 precision and NULL propagation", async () => {
  const { fromCsv } = await import("../src/io.ts");
  const tbl = fromCsv("x\n1.0\n0.0\n-1.0\n4.0\n\n", {
    columns: { x: t.Nullable(t.Float64) },
  });
  const res = toLocal(tbl)
    .assign((r) => ({
      l: r.x.ln(),
      e: r.x.exp(),
      sq: r.x.sqrt(),
      ef: r.x.erf(),
      efc: r.x.erfc(),
    }))
    .collect();
  assert.ok(Math.abs((res.col("l").get(0) as number) - 0) < 1e-15);
  assert.ok(Math.abs((res.col("e").get(0) as number) - Math.E) < 1e-15);
  assert.ok(Math.abs((res.col("sq").get(0) as number) - 1) < 1e-15);
  assert.ok(Math.abs((res.col("ef").get(0) as number) - 0.8427007929497149) < 1e-14);
  assert.ok(Math.abs((res.col("efc").get(0) as number) - 0.15729920705028513) < 1e-14);
  assert.equal(res.col("l").get(1), -Infinity);
  assert.ok(Number.isNaN(res.col("l").get(2) as number));
  assert.ok(Number.isNaN(res.col("sq").get(2) as number));
  assert.ok(Math.abs((res.col("efc").get(3) as number) - 1.5417257900280018e-8) < 1e-22);
  assert.equal(res.col("l").get(4), null);
  assert.equal(res.col("efc").get(4), null);
});

test("§5.7, S3, S4, S12, S13, S14, decision 0129 [fixture]: toLocal() round, dt.*, and std/var/cov/corr/wavg match ClickHouse on edge cases", async () => {
  const { fromRows } = await import("../src/io.ts");
  const { attached, fetched } = await setupConn();

  // 1. round() half-to-even parity against ClickHouse across Float64, Int64, Decimal
  const remoteRound = await attached
    .sortBy("id")
    .assign((r) => ({
      r0: r.val.round(0),
      r2: r.val.round(2),
      rn1: r.qty.round(-1),
      ra1: r.amt.round(1),
    }))
    .select("id", "r0", "r2", "rn1", "ra1")
    .collect();
  const localRound = toLocal(fetched)
    .sortBy("id")
    .assign((r) => ({
      r0: r.val.round(0),
      r2: r.val.round(2),
      rn1: r.qty.round(-1),
      ra1: r.amt.round(1),
    }))
    .select("id", "r0", "r2", "rn1", "ra1")
    .collect();
  assert.deepEqual(canonicalRows(localRound), canonicalRows(remoteRound), "round(0, 2, -1) parity");

  // 2. std, var, cov, corr, wavg parity against ClickHouse (including S12 ddof, NULL, NaN, Inf, constant group)
  const statTblName = "local_stat_parity";
  db.exec(`DROP TABLE IF EXISTS default.${statTblName}`);
  db.exec(`
    CREATE TABLE default.${statTblName} (
      g String,
      x Nullable(Float64),
      y Nullable(Float64),
      w Nullable(Float64),
      d Nullable(Decimal(18, 2)),
      dw Nullable(Int64)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${statTblName} VALUES
      ('ok',    1.0,  2.0,  10.0, 10.00, 1),
      ('ok',    2.0,  4.5,  20.0, 20.00, 3),
      ('ok',    4.0,  7.0,  30.0, 30.00, 2),
      ('ok',    NULL, 9.0,  40.0, NULL,  4),
      ('one',   5.0,  3.0,  2.0,  12.50, 2),
      ('const', 7.0,  3.0,  1.0,  7.00,  1),
      ('const', 7.0,  5.0,  3.0,  7.00,  3),
      ('nan',   1.0,  2.0,  1.0,  1.00,  1),
      ('nan',   nan,  3.0,  2.0,  2.00,  2),
      ('zeroW', 10.0, 2.0,  0.0,  10.00, 0),
      ('zeroW', 20.0, 4.0,  0.0,  20.00, 0)
  `);
  const statRef = tableRef("default", statTblName, {
    g: t.String,
    x: t.Nullable(t.Float64),
    y: t.Nullable(t.Float64),
    w: t.Nullable(t.Float64),
    d: t.Nullable(t.Decimal(18, 2)),
    dw: t.Nullable(t.Int64),
  });
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  const statAttached = conn.attach(statRef);
  const statFetched = await statAttached.collect();

  const statSpec = (r: typeof statRef.c) => ({
    s1: r.x.std().round(6),
    s0: r.x.std({ ddof: 0 }).round(6),
    v1: r.x.var().round(6),
    v0: r.x.var({ ddof: 0 }).round(6),
    cv1: r.x.cov(r.y).round(6),
    cv0: r.x.cov(r.y, { ddof: 0 }).round(6),
    cr: r.x.corr(r.y).round(6),
    wa: r.x.wavg(r.w).round(6),
    wd: r.d.wavg(r.dw),
  });
  const remoteStats = await statAttached.groupBy("g").agg(statSpec).sortBy("g").collect();
  const localStats = toLocal(statFetched).groupBy("g").agg(statSpec).sortBy("g").collect();
  assert.deepEqual(canonicalRows(localStats), canonicalRows(remoteStats), "S12/S13/S14 std/var/cov/corr/wavg parity");

  // 3. dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second, dt.diff
  const dtTable = fromRows(
    [
      { d: "2024-03-15", ts: "2024-03-15T14:35:45.000Z", ts2: "2024-03-16T14:35:45.000Z" },
      { d: null, ts: null, ts2: "2024-03-16T14:35:45.000Z" },
    ],
    {
      columns: {
        d: t.Nullable(t.Date32),
        ts: t.Nullable(t.DateTime64(3, "UTC")),
        ts2: t.DateTime64(3, "UTC"),
      },
    },
  );
  const dtOut = toLocal(dtTable)
    .assign((r) => ({
      dy: r.d.dt.year(),
      dm: r.d.dt.month(),
      dd: r.d.dt.day(),
      ty: r.ts.dt.year(),
      tm: r.ts.dt.month(),
      td: r.ts.dt.day(),
      th: r.ts.dt.hour(),
      tmi: r.ts.dt.minute(),
      tse: r.ts.dt.second(),
      nyH: r.ts.dt.hour({ tz: "America/New_York" }),
      diffH: r.ts2.dt.diff(r.ts, "h"),
    }))
    .collect();
  assert.equal(dtOut.col("dy").get(0), 2024);
  assert.equal(dtOut.col("dm").get(0), 3);
  assert.equal(dtOut.col("dd").get(0), 15);
  assert.equal(dtOut.col("ty").get(0), 2024);
  assert.equal(dtOut.col("tm").get(0), 3);
  assert.equal(dtOut.col("td").get(0), 15);
  assert.equal(dtOut.col("th").get(0), 14);
  assert.equal(dtOut.col("tmi").get(0), 35);
  assert.equal(dtOut.col("tse").get(0), 45);
  assert.equal(dtOut.col("nyH").get(0), 10); // EDT (UTC-4) on 2024-03-15
  assert.equal(dtOut.col("diffH").get(0), 24);
  assert.equal(dtOut.col("dy").get(1), null);
  assert.equal(dtOut.col("th").get(1), null);
  assert.equal(dtOut.col("diffH").get(1), null);
});

test("§5.7, L10, decision 0129 [fixture]: LocalFrame.pipe(), untyped(), typed(), info(), and describe() are pure and synchronous", async () => {
  const { inspect } = await import("node:util");
  const { fromRows } = await import("../src/io.ts");
  const tbl = fromRows(
    [
      { sym: "AAPL", px: 100.0, qty: 10 },
      { sym: "AAPL", px: 110.0, qty: 20 },
      { sym: "MSFT", px: Number.NaN, qty: 30 },
      { sym: null, px: null, qty: 40 },
    ],
    { columns: { sym: t.Nullable(t.String), px: t.Nullable(t.Float64), qty: t.Int32 } },
  );
  const lf = toLocal(tbl);

  // untyped() & typed() return the same frozen LocalFrame without mutating
  assert.equal(lf.untyped(), lf);
  assert.equal(lf.typed(), lf);

  // pipe() runs local callbacks cleanly
  const piped = lf.pipe((f) => f.filter((r) => r.qty.ge(20)));
  assert.equal(piped.collect().numRows, 3);
  assert.equal(codeOf(() => lf.pipe("not-a-fn" as never)), "E-TYPE");

  // tap() invokes callback synchronously with exact LocalFrame and returns exact `this` (L1, L10, decision 0133)
  let tappedRef: unknown;
  let tappedCols: readonly string[] = [];
  let tappedRows = 0n;
  const filtered = lf.filter((r) => r.qty.ge(20));
  const afterTap = filtered.tap((f) => {
    tappedRef = f;
    tappedCols = f.info().fields.map((col) => col.name);
    tappedRows = f.describe().rows;
  });
  assert.equal(afterTap, filtered);
  assert.equal(tappedRef, filtered);
  assert.deepEqual(tappedCols, ["sym", "px", "qty"]);
  assert.equal(tappedRows, 3n);
  assert.equal(afterTap.collect().numRows, 3);
  assert.equal(codeOf(() => lf.tap("not-a-fn" as never)), "E-TYPE");
  assert.equal(codeOf(() => (lf as any).tap(() => {}, "extra")), "E-TYPE");

  // info() returns pure synchronous FrameInfo with formatted table
  const info = lf.info();
  assert.ok(Object.isFrozen(info));
  assert.deepEqual(info.fields.map((f) => f.name), ["sym", "px", "qty"]);
  assert.equal(info.fields[0]!.nullable, true);
  assert.equal(info.fields[2]!.nullable, false);
  assert.ok(info.text.includes("sym") && info.text.includes("Float64"));
  assert.equal(inspect(info), info.text);

  // describe() returns pure synchronous Profile (L10: readAt === "", exact distinct)
  const prof = lf.describe({ top: 2 });
  assert.ok(Object.isFrozen(prof));
  assert.equal(prof.rows, 4n);
  assert.equal(prof.readAt, "");
  assert.deepEqual(prof.approximate, []);
  const symStat = prof.columns.find((c) => c.column === "sym")!;
  const pxStat = prof.columns.find((c) => c.column === "px")!;
  const qtyStat = prof.columns.find((c) => c.column === "qty")!;
  assert.equal(symStat.nulls, 1n);
  assert.equal(symStat.distinct.count, 2n);
  assert.equal(symStat.distinct.exact, true);
  assert.equal(symStat.top[0]!.value, "AAPL");
  assert.equal(symStat.top[0]!.count, "2");
  assert.equal(pxStat.nulls, 1n);
  assert.equal(pxStat.nans, 1n);
  assert.equal(pxStat.min, "100");
  assert.equal(pxStat.max, "110");
  assert.equal(qtyStat.nulls, 0n);
  assert.equal(qtyStat.min, "10");
  assert.equal(qtyStat.max, "40");
  assert.equal(qtyStat.mean, 25);
  assert.ok(inspect(prof).includes("4 rows × 3 cols"));

  // describe({ columns }) subset
  const sub = lf.describe({ columns: ["qty"] });
  assert.deepEqual(sub.columns.map((c) => c.column), ["qty"]);
});

test("§5.7, #393 (decision 0129) [fixture]: toLocal(fromRows(...)) executes qf, macro, and futures quant workflows locally with zero network", async () => {
  const [{ fromRows }, { qf }, { macro }, { futures }] = await Promise.all([
    import("../src/io.ts"),
    import("../src/packs/qf.ts"),
    import("../src/packs/macro.ts"),
    import("../src/packs/futures.ts"),
  ]);

  // 1. qf.bsGreeks + qf.withBsGreeks + .round(2)
  const optTbl = fromRows(
    [{ spot: 100, strike: 100, rate: 0.05, vol: 0.2, time: 1.0 }],
    { columns: { spot: t.Float64, strike: t.Float64, rate: t.Float64, vol: t.Float64, time: t.Float64 } },
  );
  const greeksInline = toLocal(optTbl)
    .assign((r) => {
      const g = qf.bsGreeks({ spot: r.spot, strike: r.strike, rate: r.rate, vol: r.vol, time: r.time, kind: "call" });
      return { px: g.price.round(2), delta: g.delta.round(4) };
    })
    .collect();
  assert.equal(greeksInline.col("px").get(0), 10.45);
  assert.equal(greeksInline.col("delta").get(0), 0.6368);

  const greeksPiped = toLocal(optTbl)
    .pipe(qf.withBsGreeks({ spot: "spot", strike: "strike", rate: "rate", vol: "vol", time: "time", kind: "call" }))
    .assign((r) => ({ px2: r.price.round(2), d4: r.delta.round(4) }))
    .collect();
  assert.equal(greeksPiped.col("px2").get(0), 10.45);
  assert.equal(greeksPiped.col("d4").get(0), 0.6368);

  // 2. qf.sharpe & qf.informationRatio inside groupBy().agg() with .round(2)
  const retTbl = fromRows(
    [
      { strat: "A", ret: 0.01, bench: 0.005 },
      { strat: "A", ret: 0.02, bench: 0.01 },
      { strat: "A", ret: -0.005, bench: 0.0 },
      { strat: "A", ret: 0.015, bench: 0.005 },
    ],
    { columns: { strat: t.String, ret: t.Float64, bench: t.Float64 } },
  );
  const perf = toLocal(retTbl)
    .groupBy("strat")
    .agg((r) => ({
      sh: qf.sharpe({ returns: r.ret, annualize: 252 }).round(2),
      ir: qf.informationRatio({ returns: r.ret, benchmark: r.bench, annualize: 252 }).round(2),
    }))
    .collect();
  assert.ok(Number.isFinite(perf.col("sh").get(0) as number) && (perf.col("sh").get(0) as number) > 10);
  assert.ok(Number.isFinite(perf.col("ir").get(0) as number) && (perf.col("ir").get(0) as number) > 10);

  // 3. qf.bondYtm & qf.zSpread (both bond mode and cashFlows mode!) via .pipe()
  const bondTbl = fromRows(
    [{ px: 100.0, cpn: 0.05, mat: 5.0, z0: 0.03 }],
    { columns: { px: t.Float64, cpn: t.Float64, mat: t.Float64, z0: t.Float64 } },
  );
  const ytmOut = toLocal(bondTbl)
    .pipe(qf.bondYtm({ price: "px", couponRate: "cpn", maturity: "mat", face: 100, frequency: 2 }))
    .assign((r) => ({ ytmPct: r.ytm.mul(100).round(2) }))
    .collect();
  assert.equal(ytmOut.col("ytm_converged").get(0), true);
  assert.equal(ytmOut.col("ytmPct").get(0), 5);

  const zsBondOut = toLocal(bondTbl)
    .pipe(qf.zSpread({ price: "px", couponRate: "cpn", maturity: "mat", zeroRate: "z0", face: 100, frequency: 2 }))
    .assign((r) => ({ bps: r.z_spread.mul(10_000).round(2) }))
    .collect();
  assert.equal(zsBondOut.col("z_spread_converged").get(0), true);
  assert.equal(zsBondOut.col("bps").get(0), 200);

  const cfPrice = 5 * Math.exp(-(0.03 + 0.02) * 1) + 105 * Math.exp(-(0.03 + 0.02) * 2);
  const cfTbl = fromRows([{ px: cfPrice }], { columns: { px: t.Float64 } });
  const zsCfOut = toLocal(cfTbl)
    .pipe(
      qf.zSpread({
        price: "px",
        cashFlows: [
          { time: 1, cashFlow: 5, zeroRate: 0.03 },
          { time: 2, cashFlow: 105, zeroRate: 0.03 },
        ],
        compounding: "continuous",
      }),
    )
    .assign((r) => ({ bps: r.z_spread.mul(10_000).round(2) }))
    .collect();
  assert.equal(zsCfOut.col("z_spread_converged").get(0), true);
  assert.equal(zsCfOut.col("bps").get(0), 200);

  // 4. macro.maturityWall (uses partition .over()!) and macro.regimeAttribution via .pipe()
  const debtTbl = fromRows(
    [
      { issuer: "ACME", bucket: "2026", principal: 400, coupon: 0.04 },
      { issuer: "ACME", bucket: "2026", principal: 100, coupon: 0.06 },
      { issuer: "ACME", bucket: "2027", principal: 500, coupon: 0.05 },
    ],
    { columns: { issuer: t.String, bucket: t.String, principal: t.Float64, coupon: t.Float64 } },
  );
  const wall = toLocal(debtTbl)
    .pipe(macro.maturityWall({ bucket: "bucket", principal: "principal", coupon: "coupon", by: "issuer", refiRate: 0.07 }))
    .sortBy("bucket")
    .assign((r) => ({
      share: r.share_of_total.round(2),
      wac: r.weighted_avg_coupon.round(4),
      shock: r.rate_reset_shock.round(2),
    }))
    .collect();
  assert.equal(wall.numRows, 2);
  assert.equal(wall.col("maturing_principal").get(0), 500);
  assert.equal(wall.col("share").get(0), 0.5);
  assert.equal(wall.col("wac").get(0), 0.044);
  assert.equal(wall.col("shock").get(0), 13);

  const regTbl = fromRows(
    [
      { regime: "goldilocks", ret: 0.01 },
      { regime: "goldilocks", ret: 0.02 },
      { regime: "goldilocks", ret: 0.015 },
      { regime: "stagflation", ret: -0.02 },
      { regime: "stagflation", ret: -0.01 },
    ],
    { columns: { regime: t.String, ret: t.Float64 } },
  );
  const regOut = toLocal(regTbl)
    .pipe(macro.regimeAttribution({ regime: "regime", returns: "ret", annualize: 252 }))
    .sortBy("regime")
    .assign((r) => ({ annRet: r.ann_return.round(2), hit: r.hit_rate.round(2) }))
    .collect();
  assert.equal(regOut.numRows, 2);
  assert.equal(regOut.col("regime").get(0), "goldilocks");
  assert.equal(regOut.col("hit").get(0), 1);
  assert.equal(regOut.col("regime").get(1), "stagflation");
  assert.equal(regOut.col("hit").get(1), 0);

  // 5. futures.crackSpread & futures.rollYield + .round(2)
  const futTbl = fromRows(
    [{ crude: 70, rbob: 2.2, ho: 2.4, front: 72, back: 70 }],
    { columns: { crude: t.Float64, rbob: t.Float64, ho: t.Float64, front: t.Float64, back: t.Float64 } },
  );
  const futOut = toLocal(futTbl)
    .assign((r) => {
      const crack = futures.crackSpread({ preset: "3:2:1", crude: r.crude, gasoline: r.rbob, distillate: r.ho });
      const ry = futures.rollYield({ frontPrice: r.front, backPrice: r.back, dt: 1 / 12 });
      return {
        crack: crack.round(2),
        rollYield: ry.annualizedRollYield.round(4),
        regime: ry.regime,
      };
    })
    .collect();
  // (2 * 42 * 2.2 + 1 * 42 * 2.4) / 3 - 70 = (184.8 + 100.8)/3 - 70 = 95.2 - 70 = 25.2
  assert.equal(futOut.col("crack").get(0), 25.2);
  assert.equal(futOut.col("regime").get(0), "backwardation");
  assert.ok((futOut.col("rollYield").get(0) as number) > 0.3);
});

test("§5.7, S13, L5 [fixture]: toLocal() exact BigInt Decimal arithmetic (Decimal32/64/128, int alignment, Arrow round-trip) matches ClickHouse (#377, #415)", async () => {
  const { fromRows, fromArrow } = await import("../src/io.ts");

  // 1. Exact #377 pure-JS reproduction: Float64 -> Decimal(18, 2) cast + Decimal arithmetic.
  const castOut = toLocal(fromRows([{ a: 100.25 }]))
    .assign((r) => ({ d: r.a!.cast(t.Decimal(18, 2)) }))
    .assign((r) => ({
      sum: r.d.add(r.d),
      diff: r.d.sub(r.d),
      prod: r.d.mul(r.d),
      neg: r.d.neg(),
      ab: r.d.neg().abs(),
    }))
    .collect();
  assert.equal(castOut.col("d").get(0)?.toString(), "100.25");
  assert.equal(castOut.col("sum").get(0)?.toString(), "200.50");
  assert.equal(castOut.col("diff").get(0)?.toString(), "0.00");
  assert.equal(castOut.col("prod").get(0)?.toString(), "10050.0625");
  assert.equal(castOut.col("neg").get(0)?.toString(), "-100.25");
  assert.equal(castOut.col("ab").get(0)?.toString(), "100.25");
  // decimalDiv evaluates in toLocal() (parity with ClickHouse), while decimal idiv/mod stay E-UNSUPPORTED-LOCAL.
  const divOut = toLocal(castOut)
    .assign((r) => ({ q: (r as any).d.div((r as any).d), z: (r as any).d.div(0) }))
    .collect();
  assert.equal(divOut.col("q").get(0)?.toString(), "1.00");
  assert.equal(divOut.col("z").get(0), null);
  assert.equal(
    codeOf(() => toLocal(castOut).assign((r) => ({ q: (r as any).d.floordiv((r as any).d) })).collect()),
    "E-UNSUPPORTED-LOCAL",
  );
  assert.equal(
    codeOf(() => toLocal(castOut).assign((r) => ({ m: (r as any).d.mod((r as any).d) })).collect()),
    "E-UNSUPPORTED-LOCAL",
  );

  // 2. ClickHouse parity across Decimal32 (precision <= 9), Decimal64, Decimal128, int alignment, and Arrow round-trip.
  const decTbl = "local_dec_arith_t";
  db.exec(`DROP TABLE IF EXISTS default.${decTbl}`);
  db.exec(`
    CREATE TABLE default.${decTbl} (
      id Int32,
      d32 Decimal(9, 2),
      d64 Nullable(Decimal(18, 2)),
      d128 Decimal(38, 4),
      k Int32
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${decTbl} VALUES
      (1, 1.50,  2.50,  123456789012345678.1234, 3),
      (2, -4.25, 10.00, 0.8766,                  -2),
      (3, 0.00,  NULL,  -5.5000,                 0)
  `);
  const decRef = tableRef("default", decTbl, {
    id: t.Int32,
    d32: t.Decimal(9, 2),
    d64: t.Nullable(t.Decimal(18, 2)),
    d128: t.Decimal(38, 4),
    k: t.Int32,
  });
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  const decAttached = conn.attach(decRef);
  const decFetched = await decAttached.collect();
  const decArrow = fromArrow(decFetched.toArrow());

  const exprs = (r: typeof decRef.c) => ({
    s32: r.d32.add(r.d32),
    m32: r.d32.mul(r.d32),
    subMix: r.d32.sub(r.d64),
    add128: r.d128.add(r.d32),
    mulInt: r.d32.mul(r.k),
    intAddDec: r.k.add(r.d32),
    neg32: r.d32.neg(),
    abs32: r.d32.abs(),
  });
  const expected = canonicalRows(await decAttached.assign(exprs).sortBy("id").collect());
  const actual = canonicalRows(toLocal(decFetched).assign(exprs).sortBy("id").collect());
  const actualArrow = canonicalRows(toLocal(decArrow).assign((r) => exprs(r as unknown as typeof decRef.c)).sortBy("id").collect());
  assert.deepEqual(actual, expected, "Decimal32/64/128 arithmetic parity");
  assert.deepEqual(actualArrow, expected, "Arrow-decoded Decimal arithmetic parity");
  // Specifically assert Decimal(9, 2) 1.50 + 1.50 = 3.00 (not 0.03!).
  const d32Check = toLocal(decFetched).assign((r) => ({ s: r.d32.add(r.d32) })).sortBy("id").collect();
  assert.equal(d32Check.col("s").get(0)?.toString(), "3.00");
});

test("§5.7, L1, L2 [fixture]: toLocal() throws ChdfError(E-NAME) with available columns and nearest() suggestion for missing columns (#411)", async () => {
  const { fromRows } = await import("../src/io.ts");
  const tbl = fromRows(
    [{ svc: "api", latency: 12.5 }],
    { columns: { svc: t.String, latency: t.Float64 } },
  );
  const lf = toLocal(tbl);

  const checkMissing = (run: () => unknown, expectedSuggestion?: string) => {
    try {
      run();
      assert.fail("expected ChdfError(E-NAME)");
    } catch (err) {
      assert.ok(err instanceof ChdfError, `expected ChdfError, got ${String(err)}`);
      assert.equal(err.code, "E-NAME");
      assert.ok(err.message.includes("svc") && err.message.includes("latency"), `message should list columns: ${err.message}`);
      if (expectedSuggestion) assert.ok(err.suggestion?.includes(expectedSuggestion), `expected suggestion ${expectedSuggestion}, got ${String(err.suggestion)}`);
    }
  };

  checkMissing(() => lf.assign((r) => ({ y: (r as any).missing_col.add(1) })));
  checkMissing(() => lf.filter((r) => (r as any).missing_col.eq(1)));
  checkMissing(() => lf.sortBy((r) => (r as any).missing_col));
  checkMissing(() => lf.groupBy("svc").agg((r) => ({ total: (r as any).missing_col.sum() })));
  checkMissing(() => lf.assign((r) => ({ y: (r as any).latncy.add(1) })), "latency");

  // L1: accessing non-string symbols, "then", and "toJSON" on the callback namespace does not throw.
  lf.assign((r) => {
    const anyR = r as any;
    assert.equal(anyR.then, undefined);
    assert.equal(anyR.toJSON, undefined);
    assert.equal(anyR[Symbol.toStringTag], undefined);
    return { x: r.latency.add(1) };
  });

  // A column genuinely named "then" still resolves normally.
  const thenTbl = fromRows([{ then: 7 }], { columns: { then: t.Int32 } });
  const thenOut = toLocal(thenTbl).assign((r) => ({ doubled: (r as any).then.mul(2) })).collect();
  assert.equal(thenOut.col("doubled").get(0), 14n);
});

test("§5.7, S14 [fixture]: toLocal() widens narrow integer arithmetic (Int8..32, UInt8..32) matching ClickHouse (#415)", async () => {
  const intTbl = "local_narrow_int_t";
  db.exec(`DROP TABLE IF EXISTS default.${intTbl}`);
  db.exec(`
    CREATE TABLE default.${intTbl} (
      id Int32,
      i8 Int8,
      u8 UInt8,
      i16 Int16,
      i32 Int32
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${intTbl} VALUES
      (1, 100,  200, 30000, 2000000000),
      (2, -128, 1,   -30000, -2000000000)
  `);
  const intRef = tableRef("default", intTbl, {
    id: t.Int32,
    i8: t.Int8,
    u8: t.UInt8,
    i16: t.Int16,
    i32: t.Int32,
  });
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  const attached = conn.attach(intRef);
  const fetched = await attached.collect();

  const exprs = (r: typeof intRef.c) => ({
    i8Add: r.i8.add(r.i8),
    u8Add: r.u8.add(r.u8),
    u8SubNeg: r.u8.sub(2),
    u8SubPos: r.u8.sub(0),
    i16Add: r.i16.add(r.i16),
    i32Add: r.i32.add(r.i32),
    i32Mul: r.i32.mul(3),
    absI8: r.i8.abs(),
    negU8: r.u8.neg(),
  });
  const expected = canonicalRows(await attached.assign(exprs).sortBy("id").collect());
  const actualTable = toLocal(fetched).assign(exprs).sortBy("id").collect();
  assert.deepEqual(canonicalRows(actualTable), expected, "S14 narrow integer widening parity");
  assert.equal(actualTable.col("i8Add").get(0), 200);
  assert.equal(actualTable.col("u8Add").get(0), 400);
  assert.equal(actualTable.col("u8SubNeg").get(1), -1);
  assert.equal(actualTable.col("u8SubPos").get(0), 200);
  assert.equal(actualTable.col("i32Add").get(0), 4_000_000_000n);
  assert.equal(actualTable.col("absI8").get(1), 128);
  assert.equal(actualTable.col("negU8").get(0), -200);
});

test("§5.7, S5 [fixture]: toLocal() distinct(), groupBy(), over(), and describe() handle Map, Array(Int64), Array(Decimal), and Tuple(Int64, String) without collision or BigInt crash (#415)", async () => {
  const compTbl = "local_composite_keys_t";
  db.exec(`DROP TABLE IF EXISTS default.${compTbl}`);
  db.exec(`
    CREATE TABLE default.${compTbl} (
      id Int32,
      m Map(String, Int64),
      ai Array(Int64),
      ad Array(Decimal(18, 2)),
      tp Tuple(Int64, String),
      v Int32
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${compTbl} VALUES
      (1, map('a', 1), [9007199254740993, 2], [1.50, 2.50], (9007199254740993, 'x'), 10),
      (2, map('b', 2), [9007199254740994, 2], [1.50, 3.00], (9007199254740994, 'x'), 20),
      (3, map('a', 1), [9007199254740993, 2], [1.50, 2.50], (9007199254740993, 'x'), 30)
  `);
  const compRef = tableRef("default", compTbl, {
    id: t.Int32,
    m: t.Map(t.String, t.Int64),
    ai: t.Array(t.Int64),
    ad: t.Array(t.Decimal(18, 2)),
    tp: t.opaque("Tuple(Int64, String)"),
    v: t.Int32,
  });
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  const fetched = await conn.attach(compRef).collect();
  const lf = toLocal(fetched);

  // distinct() must keep 2 distinct rows for Map, Array(Int64), Array(Decimal), and Tuple(Int64, String).
  assert.equal(lf.select("m").distinct().collect().numRows, 2);
  assert.equal(lf.select("ai").distinct().collect().numRows, 2);
  assert.equal(lf.select("ad").distinct().collect().numRows, 2);
  assert.equal(lf.select("tp").distinct().collect().numRows, 2);

  // groupBy() on each composite column produces 2 groups with exact sums (40n and 20n).
  for (const key of ["m", "ai", "ad", "tp"] as const) {
    const grouped = lf.groupBy(key).agg((r) => ({ n: count(), s: r.v.sum() })).sortBy("s").collect();
    assert.equal(grouped.numRows, 2, `groupBy(${key}) count`);
    assert.deepEqual([grouped.col("s").get(0), grouped.col("s").get(1)], [20n, 40n], `groupBy(${key}) sums`);
  }

  // .over({ by }) partitions properly by Map, Array(Int64), and Tuple(Int64, String).
  const windowed = lf
    .assign((r) => ({
      sm: r.v.sum().over({ by: r.m }),
      sai: r.v.sum().over({ by: r.ai }),
      stp: r.v.sum().over({ by: r.tp }),
    }))
    .sortBy("id")
    .collect();
  assert.deepEqual([windowed.col("sm").get(0), windowed.col("sm").get(1), windowed.col("sm").get(2)], [40n, 20n, 40n]);
  assert.deepEqual([windowed.col("sai").get(0), windowed.col("sai").get(1), windowed.col("sai").get(2)], [40n, 20n, 40n]);
  assert.deepEqual([windowed.col("stp").get(0), windowed.col("stp").get(1), windowed.col("stp").get(2)], [40n, 20n, 40n]);

  // describe() must not throw on BigInt/Map/Array/Tuple and reports exact distinct count = 2n.
  const prof = lf.describe({ top: 3 });
  for (const colName of ["m", "ai", "ad", "tp"]) {
    const summary = prof.columns.find((c) => c.column === colName)!;
    assert.equal(summary.distinct.count, 2n, `describe distinct for ${colName}`);
  }
  const mapTop = prof.columns.find((c) => c.column === "m")!.top;
  assert.equal(mapTop.length, 2);
  assert.notEqual(mapTop[0]!.value, "{}");
  assert.notEqual(mapTop[0]!.value, mapTop[1]!.value);
});

test("§5.7, A18 [fixture]: toLocal() cast() validates float->int, scales Decimal, parses Date/DateTime/Bool strings, and formats human strings (#415)", async () => {
  const { fromRows } = await import("../src/io.ts");

  // 1. Float64 NaN / Infinity / fractional -> Int64 throws ChdfError("E-TYPE"), finite integer succeeds.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 3.7]) {
    const tbl = fromRows([{ x: bad }], { columns: { x: t.Float64 } });
    assert.equal(codeOf(() => toLocal(tbl).assign((r) => ({ i: r.x.cast(t.Int64) })).collect()), "E-TYPE", `Float(${bad}) -> Int64`);
  }
  const okInt = toLocal(fromRows([{ x: 42.0, s: "9007199254740993" }], { columns: { x: t.Float64, s: t.String } }))
    .assign((r) => ({ fi: r.x.cast(t.Int64), si: r.s.cast(t.Int64) }))
    .collect();
  assert.equal(okInt.col("fi").get(0), 42n);
  assert.equal(okInt.col("si").get(0), 9007199254740993n);
  assert.equal(codeOf(() => toLocal(fromRows([{ x: 200 }], { columns: { x: t.Int32 } })).assign((r) => ({ i8: r.x.cast(t.Int8) })).collect()), "E-TYPE");

  // 2. Float / Int / Decimal / String -> Decimal(p, s) scaling and truncation.
  const decBase = fromRows(
    [{ f: 100.25, n: 5n, d2: "1.50", d4: "1.2399", s: "-42.5" }],
    { columns: { f: t.Float64, n: t.Int64, d2: t.Decimal(18, 2), d4: t.Decimal(18, 4), s: t.String } },
  );
  const decCasts = toLocal(decBase)
    .assign((r) => ({
      fd: r.f.cast(t.Decimal(18, 2)),
      nd: r.n.cast(t.Decimal(18, 2)),
      up: r.d2.cast(t.Decimal(18, 4)),
      down: r.d4.cast(t.Decimal(18, 2)),
      sd: r.s.cast(t.Decimal(18, 2)),
    }))
    .collect();
  assert.equal(decCasts.col("fd").get(0)?.toString(), "100.25");
  assert.equal(decCasts.col("nd").get(0)?.toString(), "5.00");
  assert.equal(decCasts.col("up").get(0)?.toString(), "1.5000");
  assert.equal(decCasts.col("down").get(0)?.toString(), "1.23");
  assert.equal(decCasts.col("sd").get(0)?.toString(), "-42.50");
  assert.equal(codeOf(() => toLocal(fromRows([{ f: Number.NaN }], { columns: { f: t.Float64 } })).assign((r) => ({ d: r.f.cast(t.Decimal(18, 2)) })).collect()), "E-TYPE");

  // 3. String -> Date / Date32 / DateTime / DateTime64 + invalid strings throw E-TYPE.
  const dtStrs = fromRows(
    [{ d: "2024-01-15", d32: "1960-05-01", ts: "2024-01-15 12:30:45", ts64: "2024-01-15T12:30:45.123Z" }],
    { columns: { d: t.String, d32: t.String, ts: t.String, ts64: t.String } },
  );
  const dtParsed = toLocal(dtStrs)
    .assign((r) => ({
      cd: r.d.cast(t.Date),
      cd32: r.d32.cast(t.Date32),
      cts: r.ts.cast(t.DateTime("UTC")),
      cts64: r.ts64.cast(t.DateTime64(3, "UTC")),
    }))
    .collect();
  assert.equal((dtParsed.col("cd").get(0) as any).toISOString(), "2024-01-15");
  assert.equal((dtParsed.col("cd32").get(0) as any).toISOString(), "1960-05-01");
  assert.equal((dtParsed.col("cts").get(0) as any).toISOString(), "2024-01-15T12:30:45Z");
  assert.equal((dtParsed.col("cts64").get(0) as any).toISOString(), "2024-01-15T12:30:45.123Z");
  assert.equal(codeOf(() => toLocal(fromRows([{ s: "not-a-date" }], { columns: { s: t.String } })).assign((r) => ({ d: r.s.cast(t.Date) })).collect()), "E-TYPE");
  assert.equal(codeOf(() => toLocal(fromRows([{ s: "2024-02-30" }], { columns: { s: t.String } })).assign((r) => ({ d: r.s.cast(t.Date32) })).collect()), "E-TYPE");

  // 4. Decimal / Date / DateTime / DateTime64 -> String formats canonical human strings (not unscaled/day integers).
  const fmtTable = fromRows(
    [{ dec: "1.50", d: "2024-01-15", ts: "2024-01-15T12:30:45Z", ts64: "2024-01-15T12:30:45.123Z" }],
    { columns: { dec: t.Decimal(18, 2), d: t.Date, ts: t.DateTime("UTC"), ts64: t.DateTime64(3, "UTC") } },
  );
  const formatted = toLocal(fmtTable)
    .assign((r) => ({
      sDec: r.dec.cast(t.String),
      sDate: r.d.cast(t.String),
      sTs: r.ts.cast(t.String),
      sTs64: r.ts64.cast(t.String),
    }))
    .collect();
  assert.equal(formatted.col("sDec").get(0), "1.50");
  assert.equal(formatted.col("sDate").get(0), "2024-01-15");
  assert.equal(formatted.col("sTs").get(0), "2024-01-15T12:30:45Z");
  assert.equal(formatted.col("sTs64").get(0), "2024-01-15T12:30:45.123Z");

  // 5. String -> Bool: "false"/"0"/"" -> false, "true"/"1" -> true, invalid -> E-TYPE.
  const boolTbl = fromRows(
    [{ s: "false" }, { s: "0" }, { s: "" }, { s: "true" }, { s: "1" }],
    { columns: { s: t.String } },
  );
  const boolOut = toLocal(boolTbl).assign((r) => ({ b: r.s.cast(t.Bool) })).collect();
  assert.deepEqual(
    Array.from({ length: 5 }, (_, i) => boolOut.col("b").get(i)),
    [false, false, false, true, true],
  );
  assert.equal(codeOf(() => toLocal(fromRows([{ s: "maybe" }], { columns: { s: t.String } })).assign((r) => ({ b: r.s.cast(t.Bool) })).collect()), "E-TYPE");
});

test("§5.7, L5 [fixture]: toLocal() arr.map() and arr.filter() convert elements back to public JS types (number[], DateValue[], DecimalValue[], InstantValue[]) (#415)", async () => {
  const arrTbl = "local_arr_public_t";
  db.exec(`DROP TABLE IF EXISTS default.${arrTbl}`);
  db.exec(`
    CREATE TABLE default.${arrTbl} (
      id Int32,
      a32 Array(Int32),
      a8 Array(Int8),
      ad Array(Date),
      adec Array(Decimal(18, 2)),
      ats Array(DateTime64(3, 'UTC'))
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${arrTbl} VALUES
      (1, [1, 2, 3], [10, 20], ['2024-01-01', '2024-06-15'], [1.50, 2.50], ['2024-01-01 00:00:00.125', '2024-06-15 12:00:00.500'])
  `);
  const arrRef = tableRef("default", arrTbl, {
    id: t.Int32,
    a32: t.Array(t.Int32),
    a8: t.Array(t.Int8),
    ad: t.Array(t.Date),
    adec: t.Array(t.Decimal(18, 2)),
    ats: t.Array(t.DateTime64(3, "UTC")),
  });
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  const fetched = await conn.attach(arrRef).collect();

  const out = toLocal(fetched)
    .assign((r) => ({
      f32: r.a32.arr.filter((x) => x.gt(1)),
      m8: r.a8.arr.map((x) => x.add(5)), // Int8 + Int8 -> Int16 (number[])
      fd: r.ad.arr.filter((x) => x.dt.month().ge(6)),
      mdec: r.adec.arr.map((x) => x.add(1)),
      fdec: r.adec.arr.filter((x) => x.gt(2)),
      fts: r.ats.arr.filter((x) => x.dt.hour().ge(12)),
    }))
    .collect();

  const f32 = out.col("f32").get(0) as unknown[];
  assert.deepEqual(f32, [2, 3]);
  assert.equal(typeof f32[0], "number");

  const m8 = out.col("m8").get(0) as unknown[];
  assert.deepEqual(m8, [15, 25]);
  assert.equal(typeof m8[0], "number");

  const fd = out.col("fd").get(0) as any[];
  assert.equal(fd.length, 1);
  assert.equal(fd[0].toISOString(), "2024-06-15");

  const mdec = out.col("mdec").get(0) as any[];
  assert.deepEqual(mdec.map((d) => d.toString()), ["2.50", "3.50"]);

  const fdec = out.col("fdec").get(0) as any[];
  assert.deepEqual(fdec.map((d) => d.toString()), ["2.50"]);

  const fts = out.col("fts").get(0) as any[];
  assert.equal(fts.length, 1);
  assert.equal(fts[0].toISOString(), "2024-06-15T12:00:00.500Z");
});

test("§5.7, S6 [fixture]: toLocal() leftJoin() preserves non-nullable right Array/Map/Tuple columns with ClickHouse empty defaults (#415)", async () => {
  db.exec("DROP TABLE IF EXISTS default.local_lj_l");
  db.exec("DROP TABLE IF EXISTS default.local_lj_r");
  db.exec("CREATE TABLE default.local_lj_l (k Int32) ENGINE = Memory");
  db.exec("INSERT INTO default.local_lj_l VALUES (1), (2)");
  db.exec(`
    CREATE TABLE default.local_lj_r (
      k Int32,
      a Array(Int32),
      m Map(String, Int32),
      tp Tuple(Int64, String),
      s Int32
    ) ENGINE = Memory
  `);
  db.exec("INSERT INTO default.local_lj_r VALUES (1, [10, 20], map('x', 5), (99, 'hi'), 7)");
  const lRef = tableRef("default", "local_lj_l", { k: t.Int32 });
  const rRef = tableRef("default", "local_lj_r", {
    k: t.Int32,
    a: t.Array(t.Int32),
    m: t.Map(t.String, t.Int32),
    tp: t.Tuple(t.Int64, t.String),
    s: t.Int32,
  });
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  const lTable = await conn.attach(lRef).collect();
  const rTable = await conn.attach(rRef).collect();

  const joined = toLocal(lTable).leftJoin(rTable, { on: "k" }).sortBy("k").collect();
  assert.equal(joined.numRows, 2);
  // Matched row
  assert.deepEqual(joined.col("a").get(0), [10, 20]);
  assert.equal((joined.col("m").get(0) as Map<string, number>).get("x"), 5);
  assert.deepEqual(joined.col("tp").get(0), [99n, "hi"]);
  assert.equal(joined.col("s").get(0), 7);
  // Unmatched row: empty defaults for Array/Map/Tuple, NULL for scalar
  assert.deepEqual(joined.col("a").get(1), []);
  assert.equal((joined.col("m").get(1) as Map<string, number>).size, 0);
  assert.deepEqual(joined.col("tp").get(1), [0n, ""]);
  assert.equal(joined.col("s").get(1), null);

  // Also preserve empty-default check for explicit opaque("Tuple(...)") local tables
  const { fromRows } = await import("../src/io.ts");
  const lOpaque = fromRows([{ k: 1 }, { k: 2 }], { columns: { k: t.Int32 } });
  const rOpaque = fromRows([{ k: 1, tp: [99n, "hi"] }], { columns: { k: t.Int32, tp: t.opaque("Tuple(Int64, String)") } });
  const jOpaque = toLocal(lOpaque).leftJoin(rOpaque, { on: "k" }).sortBy("k").collect();
  assert.deepEqual(jOpaque.col("tp").get(0), [99n, "hi"]);
  assert.deepEqual(jOpaque.col("tp").get(1), [0n, ""]);
});

test("S2, S6, S13, L5, L11 [fixture]: toLocal() handles FixedString cross-type join/compare, IPv4/IPv6/UUID sort/join order, and checked 128-bit Decimal overflow", async () => {
  const { fromRows } = await import("../src/io.ts");

  // 1. FixedString trailing-NUL normalization on cross-type compare and join (#457)
  const fsLeft = fromRows(
    [{ k: "ab\0", v: 1 }, { k: "xyz", v: 2 }],
    { columns: { k: t.FixedString(3), v: t.Int32 } },
  );
  const strRight = fromRows(
    [{ k: "ab", rv: 10 }, { k: "xy", rv: 20 }],
    { columns: { k: t.String, rv: t.Int32 } },
  );
  const fsJoined = toLocal(fsLeft).join(strRight, { on: "k" }).collect();
  assert.equal(fsJoined.numRows, 1);
  assert.equal(fsJoined.col("v").get(0), 1);
  assert.equal(fsJoined.col("rv").get(0), 10);
  const fsCmp = toLocal(fsLeft).assign((r) => ({ eq: r.k.eq("ab"), lt: r.k.lt("ac") })).sortBy("v").collect();
  assert.equal(fsCmp.col("eq").get(0), true);
  assert.equal(fsCmp.col("lt").get(0), true);
  assert.equal(fsCmp.col("eq").get(1), false);

  // 2. IPv4 numeric order, IPv6 128-bit byte order, UUID ClickHouse word order & canonical join keys
  const netRows = fromRows([
    { id: 1, v4: "10.0.0.10", v6: "::ffff:192.0.2.1", u: "01000000-0000-0000-0000-000000000002" },
    { id: 2, v4: "10.0.0.2",  v6: "2001:db8::1",       u: "02000000-0000-0000-0000-000000000001" },
  ], { columns: { id: t.Int32, v4: t.IPv4, v6: t.IPv6, u: t.UUID } });
  assert.deepEqual([...toLocal(netRows).sortBy("v4").collect().rows()].map((r) => r["v4"]), ["10.0.0.2", "10.0.0.10"]);
  assert.deepEqual([...toLocal(netRows).sortBy("v6").collect().rows()].map((r) => r["v6"]), ["::ffff:192.0.2.1", "2001:db8::1"]);
  // ClickHouse UUID orders by low 64 bits before high 64 bits.
  assert.deepEqual([...toLocal(netRows).sortBy("u").collect().rows()].map((r) => r["u"]), [
    "02000000-0000-0000-0000-000000000001",
    "01000000-0000-0000-0000-000000000002",
  ]);
  const v6Long = fromRows([{ k: "2001:0db8:0000:0000:0000:0000:0000:0001", tag: "long" }], { columns: { k: t.IPv6, tag: t.String } });
  const v6Short = fromRows([{ k: "2001:db8::1", hit: 1 }], { columns: { k: t.IPv6, hit: t.Int32 } });
  const netJoined = toLocal(v6Long).join(v6Short, { on: "k" }).collect();
  assert.equal(netJoined.numRows, 1);
  assert.equal(netJoined.col("hit").get(0), 1);

  // 3. Checked 128-bit Decimal overflow throws E-TYPE instead of wrapping modulo 2^128
  const nearMax = "900000000000000000.00000000000000000000";
  const decOver = fromRows([
    { g: "a", d: nearMax, w: "2" },
    { g: "a", d: nearMax, w: "2" },
  ], { columns: { g: t.String, d: t.Decimal(38, 20), w: t.Decimal(38, 0) } });
  assert.equal(codeOf(() => toLocal(decOver).assign((r) => ({ x: r.d.add(r.d) })).collect()), "E-TYPE");
  assert.equal(codeOf(() => toLocal(decOver).assign((r) => ({ x: r.d.neg().sub(r.d) })).collect()), "E-TYPE");
  assert.equal(codeOf(() => toLocal(decOver).assign((r) => ({ x: r.d.mul(r.d) })).collect()), "E-TYPE");
  assert.equal(codeOf(() => toLocal(decOver).groupBy("g").agg((r) => ({ x: r.d.sum() })).collect()), "E-TYPE");
  assert.equal(codeOf(() => toLocal(decOver).groupBy("g").agg((r) => ({ x: r.d.wavg(r.w) })).collect()), "E-TYPE");
});

test("§5.7, S21 [fixture]: toLocal() .over() enforces default support: 'joint' vs 'perLeaf' matching ClickHouse (#415)", async () => {
  const winTbl = "local_s21_over_t";
  db.exec(`DROP TABLE IF EXISTS default.${winTbl}`);
  db.exec(`
    CREATE TABLE default.${winTbl} (
      id Int32,
      g String,
      x Nullable(Float64),
      y Nullable(Float64)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${winTbl} VALUES
      (1, 'a', 10.0, 2.0),
      (2, 'a', 50.0, NULL),
      (3, 'a', NULL, 3.0),
      (4, 'b', 8.0,  4.0),
      (5, 'b', 12.0, 6.0)
  `);
  const winRef = tableRef("default", winTbl, {
    id: t.Int32,
    g: t.String,
    x: t.Nullable(t.Float64),
    y: t.Nullable(t.Float64),
  });
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  const attached = conn.attach(winRef);
  const fetched = await attached.collect();

  const winExprs = (r: typeof winRef.c) => ({
    jointBy: r.x.sum().div(r.y.sum()).over({ by: r.g }),
    sepBy: r.x.sum().div(r.y.sum()).over({ by: r.g, support: "perLeaf" }),
    jointAll: r.x.sum().div(r.y.sum()).over(),
    sepAll: r.x.sum().div(r.y.sum()).over({ support: "perLeaf" }),
  });
  const expected = canonicalRows(await attached.assign(winExprs).sortBy("id").collect());
  const actualTbl = toLocal(fetched).assign(winExprs).sortBy("id").collect();
  assert.deepEqual(canonicalRows(actualTbl), expected, "S21 .over() joint vs perLeaf parity");
  // Group 'a': joint uses only row 1 (10 / 2 = 5); perLeaf uses (10+50)/(2+3) = 12.
  assert.equal(actualTbl.col("jointBy").get(0), 5);
  assert.equal(actualTbl.col("sepBy").get(0), 12);
});

test("§5.7 [fixture]: toLocal() handles invalid dt.* timezone with E-TYPE, post-agg isIn(), and length-prefixed / numeric-normalized join keys (#415)", async () => {
  const { fromRows } = await import("../src/io.ts");

  // 1. Invalid timezone in dt.* throws ChdfError("E-TYPE"), never raw RangeError.
  const tsTbl = fromRows([{ ts: "2024-03-15T12:00:00Z" }], { columns: { ts: t.DateTime64(0, "UTC") } });
  assert.equal(
    codeOf(() => toLocal(tsTbl).assign((r) => ({ y: r.ts.dt.year({ tz: "Mars/Olympus_Mons" }) })).collect()),
    "E-TYPE",
  );

  // 2. Post-agg isIn() in groupBy().agg() matches ClickHouse.
  const { attached, fetched } = await setupConn();
  const aggIn = (r: typeof remote.c) => ({
    cntHit: count().isIn([2, 3]),
    sumHit: r.id.sum().isIn([6, 9]),
  });
  assert.deepEqual(
    canonicalRows(toLocal(fetched).groupBy("grp").agg(aggIn).sortBy(asc("grp", { nulls: "last" })).collect()),
    canonicalRows(await attached.groupBy("grp").agg(aggIn).sortBy(asc("grp", { nulls: "last" })).collect()),
    "post-agg isIn() parity",
  );

  // 3. Composite string join keys with embedded NUL bytes do not collide.
  const leftStr = fromRows(
    [{ a: "x\u0000s:1:y", b: "z", lv: 1 }],
    { columns: { a: t.String, b: t.String, lv: t.Int32 } },
  );
  const rightStr = fromRows(
    [
      { a: "x", b: "y\u0000s:1:z", rv: 100 },
      { a: "x\u0000s:1:y", b: "z", rv: 200 },
    ],
    { columns: { a: t.String, b: t.String, rv: t.Int32 } },
  );
  const strJoined = toLocal(leftStr).join(rightStr, { on: ["a", "b"] }).collect();
  assert.equal(strJoined.numRows, 1);
  assert.equal(strJoined.col("rv").get(0), 200);

  // 4. Numeric join keys normalize Int64(1n) == Float64(1.0) without colliding past 2^53.
  const leftNum = fromRows(
    [
      { k: 1n, lv: "one" },
      { k: 9007199254740993n, lv: "big" },
    ],
    { columns: { k: t.Int64, lv: t.String } },
  );
  const rightNum = fromRows(
    [
      { k: 1.0, rv: "matched_one" },
      { k: 9007199254740992.0, rv: "must_not_match_big" },
    ],
    { columns: { k: t.Float64, rv: t.String } },
  );
  const numJoined = toLocal(leftNum).leftJoin(rightNum, { on: "k" }).sortBy("k").collect();
  assert.equal(numJoined.numRows, 2);
  assert.equal(numJoined.col("rv").get(0), "matched_one");
  assert.equal(numJoined.col("rv").get(1), null);
});

test("§5.4, §5.7, S1, S8 [fixture]: toLocal() evaluates lit(null, type) and formula null/isNull/notNull/fillNull identically to ClickHouse (decision 0136)", async () => {
  const { attached, fetched } = await setupConn();

  const spec = (r: typeof remote.c) => ({
    nInt: lit(null, t.Int64),
    nStr: lit(null, t.String),
    filled: lit(null, t.String).fillNull("fallback"),
    qtyPlusNull: expr`qty + null`,
    valFilled: expr`fillNull(val, 0)`,
  });

  const remoteRows = canonicalRows(
    await attached.filter(where`notNull(grp)`).sortBy("id").assign(spec).select("id", "nInt", "nStr", "filled", "qtyPlusNull", "valFilled").collect(),
  );
  const localRows = canonicalRows(
    toLocal(fetched).filter(where`notNull(grp)`).sortBy("id").assign(spec).select("id", "nInt", "nStr", "filled", "qtyPlusNull", "valFilled").collect(),
  );
  assert.deepEqual(localRows, remoteRows, "lit(null, type) + formula null/notNull/fillNull parity");

  const nullGrpRemote = canonicalRows(
    await attached.filter(where`isNull(grp)`).sortBy("id").select("id", "grp").collect(),
  );
  const nullGrpLocal = canonicalRows(
    toLocal(fetched).filter(where`isNull(grp)`).sortBy("id").select("id", "grp").collect(),
  );
  assert.deepEqual(nullGrpLocal, nullGrpRemote, "where`isNull(grp)` parity");
});

test("§5.1, §5.2, §5.7, S19 [fixture]: toLocal() supports Wave C3 explode(), array builtins, jsonPath(), tupleAt(), windowed filter/sortBy, and refuses collate with E-UNSUPPORTED-LOCAL (decision 0139)", async () => {
  const { fromRows } = await import("../src/io.ts");
  const tbl = fromRows(
    [
      { id: 1, sym: "A", px: 10, nums: [null, 3, 1, null, 3], nested: [[1, 2], [3]], raw: '{"user":{"age":36,"name":"Ada"}}', pair: ["alpha", 10n] },
      { id: 2, sym: "A", px: 30, nums: [], nested: [], raw: '{"user":{"name":"Bob"}}', pair: ["beta", null] },
      { id: 3, sym: "B", px: 20, nums: [5, 2], nested: [[4]], raw: "{}", pair: ["gamma", 30n] },
    ],
    {
      columns: {
        id: t.Int32,
        sym: t.String,
        px: t.Float64,
        nums: t.Array(t.Nullable(t.Int32)),
        nested: t.Array(t.Array(t.Int32)),
        raw: t.String,
        pair: t.Tuple(t.String, t.Nullable(t.Int64)),
      },
    },
  );

  // 1. Array built-ins, jsonPath, tupleAt
  const computed = toLocal(tbl)
    .assign((r) => ({
      hasGt2: r.nums.arr.exists((n) => n.gt(2)),
      allGt0: r.nums.arr.all((n) => n.gt(0)),
      uniq: r.nums.arr.distinct(),
      sorted: r.nums.arr.sort(),
      flat: r.nested.arr.flatten(),
      age: r.raw.jsonPath("user.age", t.Int64),
      name: r.raw.jsonPath("user.name", t.String),
      k: r.pair.tupleAt(1),
      v: r.pair.tupleAt(2),
    }))
    .select("id", "hasGt2", "allGt0", "uniq", "sorted", "flat", "age", "name", "k", "v")
    .sortBy("id")
    .collect();

  assert.deepEqual([...computed.rows()].map((r) => ({ ...r })), [
    { id: 1, hasGt2: true, allGt0: false, uniq: [3, 1], sorted: [1, 3, 3, null, null], flat: [1, 2, 3], age: 36n, name: "Ada", k: "alpha", v: 10n },
    { id: 2, hasGt2: false, allGt0: true, uniq: [], sorted: [], flat: [], age: null, name: "Bob", k: "beta", v: null },
    { id: 3, hasGt2: true, allGt0: true, uniq: [5, 2], sorted: [2, 5], flat: [4], age: null, name: null, k: "gamma", v: 30n },
  ]);

  // 2. LocalFrame.explode() inner and outer
  const innerEx = toLocal(tbl).explode("nums", { as: "n" }).select("id", "n").collect();
  assert.deepEqual([...innerEx.rows()].map((r) => ({ ...r })), [
    { id: 1, n: null },
    { id: 1, n: 3 },
    { id: 1, n: 1 },
    { id: 1, n: null },
    { id: 1, n: 3 },
    { id: 3, n: 5 },
    { id: 3, n: 2 },
  ]);
  const outerEx = toLocal(tbl).explode("nums", { as: "n", outer: true }).select("id", "n").collect();
  assert.equal(outerEx.numRows, 8);
  assert.deepEqual({ ...[...outerEx.rows()][5] }, { id: 2, n: null });

  // 3. Auto-staged windows in local filter() and sortBy()
  const winOut = toLocal(tbl)
    .filter((r) => r.px.eq(r.px.max().over({ by: r.sym })))
    .sortBy((r) => desc(r.px.sum().over({ by: r.sym })))
    .select("id", "sym", "px")
    .collect();
  assert.deepEqual([...winOut.rows()].map((r) => ({ ...r })), [
    { id: 2, sym: "A", px: 30 },
    { id: 3, sym: "B", px: 20 },
  ]);

  // 4. Local sortBy with collate refuses explicitly with E-UNSUPPORTED-LOCAL
  assert.throws(
    () => toLocal(tbl).sortBy({ by: "sym", collate: "en" }).collect(),
    (err: unknown) => err instanceof ChdfError && err.code === "E-UNSUPPORTED-LOCAL",
  );
});

test("§5.7, L8 [fixture]: H2 P1 LocalFrame.explode() rejects duplicate target column with E-DUPCOL and jsonPath() guards Object.prototype keys (#437)", async () => {
  const { fromRows } = await import("../src/io.ts");
  const tbl = fromRows(
    [{ id: 1, sym: "A", tags: ["x", "y"], raw: '{"name":"Ada","nested":{"v":42}}' }],
    { columns: { id: t.Int32, sym: t.String, tags: t.Array(t.String), raw: t.String } },
  );

  // explode() with `as` matching another existing column must throw E-DUPCOL (matching Frame.explode),
  // whereas replacing the source column in place (`as: "tags"` or omitted) succeeds.
  assert.throws(
    () => toLocal(tbl).explode("tags", { as: "sym" }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-DUPCOL",
  );
  const inPlace = toLocal(tbl).explode("tags").select("id", "tags").collect();
  assert.deepEqual([...inPlace.rows()].map((r) => ({ ...r })), [
    { id: 1, tags: "x" },
    { id: 1, tags: "y" },
  ]);

  // jsonPath() must NOT leak Object.prototype properties ("toString", "constructor", "valueOf", "hasOwnProperty").
  const protoProbe = toLocal(tbl)
    .assign((r) => ({
      ts: r.raw.jsonPath("toString", t.String),
      ctor: r.raw.jsonPath("constructor", t.String),
      vo: r.raw.jsonPath("valueOf", t.String),
      nestedProto: r.raw.jsonPath("nested.toString", t.String),
      real: r.raw.jsonPath("nested.v", t.Int64),
    }))
    .select("ts", "ctor", "vo", "nestedProto", "real")
    .collect();
  assert.deepEqual([...protoProbe.rows()].map((r) => ({ ...r })), [
    { ts: null, ctor: null, vo: null, nestedProto: null, real: 42n },
  ]);
});

// ---- differential testing against reference interpreter and ClickHouse --------------------------

const DIFF_CASES = Number(process.env["CHDF_REFERENCE_CASES"] ?? 250);
const DIFF_DB = "ref_local";
const LOCAL_KERNELS = new Set([
  "count", "sum", "min", "max", "mean", "nunique", "quantile", "first", "last",
  "std", "var", "cov", "corr", "wavg",
  "rowNumber", "rank", "denseRank", "ntile", "percentRank", "cumeDist", "nthValue",
]);
const RANKED_LOCAL_KERNELS = new Set(["rowNumber", "rank", "denseRank", "ntile", "percentRank", "cumeDist", "nthValue"]);

function inferLocalKind(node: unknown, colRts: ReadonlyMap<string, string>): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const n = node as { kind?: string; name?: string; type?: string; to?: string; op?: string; lhs?: unknown; rhs?: unknown; arg?: unknown; branches?: readonly (readonly [unknown, unknown])[]; otherwise?: unknown; kernel?: string; args?: readonly unknown[]; body?: unknown };
  const mapped = nodeType.get(node as never);
  if (mapped) return mapped.kind;
  switch (n.kind) {
    case "col":
      return colRts.get(n.name ?? "");
    case "lit": {
      const text = (n.type ?? "").replace(/^Nullable\((.*)\)$/, "$1");
      if (/^Decimal/.test(text)) return "decimal";
      if (/^Float/.test(text)) return "float";
      if (/^U?Int/.test(text)) return "int";
      return undefined;
    }
    case "as":
    case "cast": {
      const t = ((n.kind === "as" ? n.type : n.to) ?? "").replace(/^Nullable\((.*)\)$/, "$1");
      if (/^Decimal/.test(t)) return "decimal";
      if (/^Float/.test(t)) return "float";
      if (/^U?Int/.test(t)) return "int";
      return inferLocalKind(n.arg, colRts);
    }
    case "decimalDiv":
      return "decimal";
    case "unary":
      return inferLocalKind(n.arg, colRts);
    case "bin": {
      const l = inferLocalKind(n.lhs, colRts);
      const r = inferLocalKind(n.rhs, colRts);
      if (l === "float" || r === "float") return "float";
      if (l === "decimal" || r === "decimal") return "decimal";
      return l ?? r;
    }
    case "case": {
      for (const [, th] of n.branches ?? []) {
        const k = inferLocalKind(th, colRts);
        if (k) return k;
      }
      return n.otherwise ? inferLocalKind(n.otherwise, colRts) : undefined;
    }
    default:
      return undefined;
  }
}

function isLocalNode(node: unknown, colRts: ReadonlyMap<string, string>, allowAgg = false, allowWindow = false): boolean {
  if (!node || typeof node !== "object") return false;
  const n = node as {
    kind?: string;
    op?: string;
    name?: string;
    kernel?: string;
    distinct?: boolean;
    scope?: {
      kind?: string;
      by?: readonly unknown[];
      orderBy?: readonly { expr?: unknown; collate?: unknown }[];
      frame?: {
        kind?: string;
        on?: { kind?: string; name?: string };
        orderBy?: readonly { expr?: unknown; collate?: unknown }[];
      };
    };
    options?: { orderBy?: readonly { expr?: unknown; collate?: unknown }[] };
    by?: readonly unknown[];
    orderBy?: readonly { expr?: unknown; collate?: unknown }[];
    arg?: unknown;
    lhs?: unknown;
    rhs?: unknown;
    num?: unknown;
    den?: unknown;
    base?: unknown;
    key?: unknown;
    values?: readonly unknown[];
    branches?: readonly (readonly [unknown, unknown])[];
    otherwise?: unknown;
    body?: unknown;
    args?: readonly unknown[];
    where?: unknown;
  };
  switch (n.kind) {
    case "col":
    case "lit":
    case "var":
      return true;
    case "unary":
    case "as":
    case "cast":
      return isLocalNode(n.arg, colRts, allowAgg, allowWindow);
    case "decimalDiv":
      return isLocalNode(n.num, colRts, allowAgg, allowWindow) && isLocalNode(n.den, colRts, allowAgg, allowWindow);
    case "at":
      return isLocalNode(n.base, colRts, allowAgg, allowWindow) && isLocalNode(n.key, colRts, allowAgg, allowWindow);
    case "in":
      return isLocalNode(n.arg, colRts, allowAgg, allowWindow) && (n.values ?? []).every((v) => isLocalNode(v, colRts, allowAgg, allowWindow));
    case "case":
      return (
        (n.branches ?? []).every(([w, th]) => isLocalNode(w, colRts, allowAgg, allowWindow) && isLocalNode(th, colRts, allowAgg, allowWindow)) &&
        (!n.otherwise || isLocalNode(n.otherwise, colRts, allowAgg, allowWindow))
      );
    case "bin": {
      if (!isLocalNode(n.lhs, colRts, allowAgg, allowWindow) || !isLocalNode(n.rhs, colRts, allowAgg, allowWindow)) return false;
      if (n.op === "INT_DIV_OR_NULL" || n.op === "MOD_OR_NULL") {
        const lkind = inferLocalKind(n.lhs, colRts);
        const rkind = inferLocalKind(n.rhs, colRts);
        if (lkind === "decimal" || rkind === "decimal") return false;
      }
      return true;
    }
    case "lambda":
      return isLocalNode(n.body, colRts, allowAgg, allowWindow);
    case "builtin":
      return (
        Boolean(BUILTIN_LOCAL[n.name as keyof typeof BUILTIN_LOCAL]?.supported) &&
        (n.args ?? []).every((a) => isLocalNode(a, colRts, allowAgg, allowWindow))
      );
    case "shift":
      return (
        allowWindow &&
        (n.orderBy ?? []).length > 0 &&
        (n.orderBy ?? []).every((k) => k.collate === undefined && isLocalNode(k.expr, colRts, false, false)) &&
        (n.by ?? []).every((b) => isLocalNode(b, colRts, false, false)) &&
        isLocalNode(n.arg, colRts, false, true)
      );
    case "window": {
      const sc = n.scope;
      if (!allowWindow || !sc || !(sc.by ?? []).every((b) => isLocalNode(b, colRts, false, false))) return false;
      if (sc.kind === "cum") {
        if (!(sc.orderBy ?? []).length || !(sc.orderBy ?? []).every((k) => k.collate === undefined && isLocalNode(k.expr, colRts, false, false))) return false;
      } else if (sc.kind === "roll") {
        if (sc.frame?.kind === "rows") {
          if (!(sc.frame.orderBy ?? []).length || !(sc.frame.orderBy ?? []).every((k) => k.collate === undefined && isLocalNode(k.expr, colRts, false, false))) return false;
        } else if (sc.frame?.kind === "time") {
          if (!sc.frame.on || (sc.frame.on.kind === "col" && sc.frame.on.name === "") || !isLocalNode(sc.frame.on, colRts, false, false)) return false;
        } else {
          return false;
        }
      } else if (sc.kind !== "over") {
        return false;
      }
      return isLocalNode(n.body, colRts, true, false);
    }
    case "agg": {
      if (!allowAgg || !n.kernel || !LOCAL_KERNELS.has(n.kernel)) return false;
      if (RANKED_LOCAL_KERNELS.has(n.kernel)) {
        if (n.distinct || n.where) return false;
        const ord = n.options?.orderBy ?? [];
        if (!ord.length || !ord.every((k) => k.collate === undefined && isLocalNode(k.expr, colRts, false, false))) return false;
      } else if (n.kernel === "first" || n.kernel === "last") {
        const ord = n.options?.orderBy ?? [];
        if (!ord.length || !ord.every((k) => k.collate === undefined && isLocalNode(k.expr, colRts, false, false))) return false;
      }
      if (!(n.args ?? []).every((a) => isLocalNode(a, colRts, false, false))) return false;
      if (n.where && !isLocalNode(n.where, colRts, false, false)) return false;
      if (n.kernel === "wavg") {
        const argKind = inferLocalKind((n.args ?? [])[0], colRts);
        const wtKind = inferLocalKind((n.args ?? [])[1], colRts);
        if (argKind === "decimal" && wtKind === "float") return false;
      }
      return true;
    }
    default:
      return false;
  }
}

function isLocalJoinKeyType(rt: { kind: string; item?: unknown }): boolean {
  return rt.kind !== "array" && rt.kind !== "map" && rt.kind !== "tuple";
}

function colRtsOf(frame: ReturnType<typeof tableOf>): Map<string, string> {
  return new Map(frame.cols.map((c) => [c.name, c.rt.kind]));
}

function isLocalChain(base: ReturnType<typeof tableOf>, steps: readonly Step[], allowSelectAs = false): boolean {
  let frame = base;
  for (const step of steps) {
    const rts = colRtsOf(frame);
    try {
      switch (step.verb) {
        case "filter":
          if (!step.predicates.every((p) => isLocalNode(build(p, frame.c).node, rts, false, true))) return false;
          frame = frame.filter(...step.predicates.map((p) => (r: Record<string, unknown>) => build(p, r)));
          break;
        case "select":
          frame = frame.select(...step.names);
          break;
        case "selectAs":
          if (!allowSelectAs) return false;
          if (!step.exprs.every(([, x]) => isLocalNode(build(x, frame.c).node, rts, false, true))) return false;
          frame = frame.select((r: Record<string, unknown>) => Object.fromEntries(step.exprs.map(([n, x]) => [n, build(x, r)])));
          break;
        case "assign":
          if (!step.exprs.every(([, x]) => isLocalNode(build(x, frame.c).node, rts, false, true))) return false;
          frame = frame.assign((r: Record<string, unknown>) => Object.fromEntries(step.exprs.map(([n, x]) => [n, build(x, r)])));
          break;
        case "drop":
          frame = frame.drop(...step.names);
          break;
        case "rename":
          frame = frame.rename(Object.fromEntries(step.pairs));
          break;
        case "sortBy":
          for (const k of step.keys) {
            if (typeof k.by !== "string" && !isLocalNode(build(k.by, frame.c).node, rts, false, true)) return false;
          }
          frame = frame.sortBy(
            ...step.keys.map((k) =>
              typeof k.by === "string"
                ? { by: frame.col(k.by), ...(k.dir ? { dir: k.dir } : {}), ...(k.nulls ? { nulls: k.nulls } : {}) }
                : { by: build(k.by, frame.c), ...(k.dir ? { dir: k.dir } : {}), ...(k.nulls ? { nulls: k.nulls } : {}) },
            ),
          );
          break;
        case "limit":
          frame = frame.limit(step.n, { offset: step.offset });
          break;
        case "limitBy":
          frame = frame.limitBy(step.n, { by: step.by, offset: step.offset });
          break;
        case "distinct":
          frame = frame.distinct();
          break;
        case "union": {
          if (!step.others.every((sub) => isLocalChain(base, sub, allowSelectAs))) return false;
          const rest = step.others.map((sub) => applyLocalFrameSteps(base, sub));
          frame = frame.union(...rest);
          break;
        }
        case "latestBy": {
          for (const k of step.orderBy) {
            if (typeof k.by !== "string" && !isLocalNode(build(k.by, frame.c).node, rts, false, false)) return false;
          }
          frame = frame.latestBy({
            key: step.key,
            orderBy: step.orderBy.map((k) =>
              typeof k.by === "string"
                ? { by: frame.col(k.by), ...(k.dir ? { dir: k.dir } : {}), ...(k.nulls ? { nulls: k.nulls } : {}) }
                : { by: build(k.by, frame.c), ...(k.dir ? { dir: k.dir } : {}), ...(k.nulls ? { nulls: k.nulls } : {}) },
            ),
          });
          break;
        }
        case "agg": {
          if (step.dropNull) return false;
          if (!step.measures.every(([, x]) => isLocalNode(build(x, frame.c).node, rts, true, false))) return false;
          const mk = (r: Record<string, unknown>) => Object.fromEntries(step.measures.map(([n, x]) => [n, build(x, r)]));
          frame = step.keys === null ? frame.agg(mk) : frame.groupBy(step.keys).agg(mk);
          break;
        }
        case "join": {
          if (step.where.length > 0 || step.expect !== "m:m") return false;
          if (!isLocalChain(base, step.right, allowSelectAs)) return false;
          const rightFrame = step.right.length ? applyLocalFrameSteps(base, step.right) : base;
          for (const key of step.on) {
            const lc = frame.cols.find((c) => c.name === key);
            const rc = rightFrame.cols.find((c) => c.name === key);
            if (!lc || !rc || !isLocalJoinKeyType(lc.rt) || !isLocalJoinKeyType(rc.rt)) return false;
          }
          const on = step.on.length === 1 ? step.on[0]! : [...step.on];
          frame = frame.join(rightFrame, {
            how: step.how,
            on,
            ...(step.nullsEqual ? { nullsEqual: true } : {}),
            ...(step.suffix !== "_right" ? { suffix: step.suffix } : {}),
          });
          break;
        }
        case "pipe":
          frame = frame.pipe((f) => f);
          break;
        default:
          return false;
      }
    } catch (error) {
      if (error instanceof ChdfError) return false;
      throw error;
    }
  }
  return true;
}

function applyLocalFrameSteps(base: ReturnType<typeof tableOf>, steps: readonly Step[]): ReturnType<typeof tableOf> {
  let frame = base;
  for (const step of steps) {
    if (step.verb === "filter") frame = frame.filter(...step.predicates.map((p) => (r: Record<string, unknown>) => build(p, r)));
    else if (step.verb === "select") frame = frame.select(...step.names);
    else if (step.verb === "assign") frame = frame.assign((r: Record<string, unknown>) => Object.fromEntries(step.exprs.map(([n, x]) => [n, build(x, r)])));
    else if (step.verb === "drop") frame = frame.drop(...step.names);
    else if (step.verb === "rename") frame = frame.rename(Object.fromEntries(step.pairs));
    else if (step.verb === "sortBy") {
      frame = frame.sortBy(
        ...step.keys.map((k) =>
          typeof k.by === "string"
            ? { by: frame.col(k.by), ...(k.dir ? { dir: k.dir } : {}), ...(k.nulls ? { nulls: k.nulls } : {}) }
            : { by: build(k.by, frame.c), ...(k.dir ? { dir: k.dir } : {}), ...(k.nulls ? { nulls: k.nulls } : {}) },
        ),
      );
    } else if (step.verb === "limit") frame = frame.limit(step.n, { offset: step.offset });
    else if (step.verb === "limitBy") frame = frame.limitBy(step.n, { by: step.by, offset: step.offset });
    else if (step.verb === "distinct") frame = frame.distinct();
    else if (step.verb === "union") frame = frame.union(...step.others.map((sub) => applyLocalFrameSteps(base, sub)));
    else if (step.verb === "latestBy") {
      frame = frame.latestBy({
        key: step.key,
        orderBy: step.orderBy.map((k) =>
          typeof k.by === "string"
            ? { by: frame.col(k.by), ...(k.dir ? { dir: k.dir } : {}), ...(k.nulls ? { nulls: k.nulls } : {}) }
            : { by: build(k.by, frame.c), ...(k.dir ? { dir: k.dir } : {}), ...(k.nulls ? { nulls: k.nulls } : {}) },
        ),
      });
    } else if (step.verb === "agg") {
      const mk = (r: Record<string, unknown>) => Object.fromEntries(step.measures.map(([n, x]) => [n, build(x, r)]));
      frame = step.keys === null ? frame.agg(mk) : frame.groupBy(step.keys).agg(mk);
    } else if (step.verb === "join") {
      const rightFrame = applyLocalFrameSteps(base, step.right);
      const on = step.on.length === 1 ? step.on[0]! : [...step.on];
      frame = frame.join(rightFrame, {
        how: step.how,
        on,
        ...(step.nullsEqual ? { nullsEqual: true } : {}),
        ...(step.suffix !== "_right" ? { suffix: step.suffix } : {}),
      });
    } else if (step.verb === "pipe") frame = frame.pipe((f) => f);
  }
  return frame;
}

function applyStepsToLocal(baseTable: Table, steps: readonly Step[]) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let lf: any = toLocal(baseTable).untyped();
  for (const step of steps) {
    switch (step.verb) {
      case "filter":
        lf = lf.filter(...step.predicates.map((p) => (r: Record<string, unknown>) => build(p, r)));
        break;
      case "select":
        lf = lf.select(...step.names);
        break;
      case "drop":
        lf = lf.drop(...step.names);
        break;
      case "rename":
        lf = lf.rename(Object.fromEntries(step.pairs));
        break;
      case "assign":
        lf = lf.assign((r: Record<string, unknown>) => Object.fromEntries(step.exprs.map(([n, x]) => [n, build(x, r)])));
        break;
      case "distinct":
        lf = lf.distinct();
        break;
      case "sortBy":
        lf = lf.sortBy(
          ...step.keys.map((k) => {
            const opts = { ...(k.nulls ? { nulls: k.nulls } : {}) };
            if (typeof k.by === "string") return (k.dir === "desc" ? desc : asc)(k.by, opts);
            return (r: Record<string, unknown>) => ({
              by: build(k.by as X, r),
              ...(k.dir ? { dir: k.dir } : {}),
              ...opts,
            });
          }),
        );
        break;
      case "limit":
        lf = lf.limit(step.n, step.offset ? { offset: step.offset } : undefined);
        break;
      case "limitBy":
        lf = lf.limitBy(step.n, { by: step.by, ...(step.offset ? { offset: step.offset } : {}) });
        break;
      case "union":
        lf = lf.union(...step.others.map((sub) => applyStepsToLocal(baseTable, sub)));
        break;
      case "latestBy":
        lf = lf.latestBy({
          key: step.key,
          orderBy: step.orderBy.map((k) => {
            const opts = { ...(k.nulls ? { nulls: k.nulls } : {}) };
            if (typeof k.by === "string") return (k.dir === "desc" ? desc : asc)(k.by, opts);
            return (r: Record<string, unknown>) => ({
              by: build(k.by as X, r),
              ...(k.dir ? { dir: k.dir } : {}),
              ...opts,
            });
          }),
        });
        break;
      case "agg": {
        const mkAgg = (r: Record<string, unknown>) => Object.fromEntries(step.measures.map(([n, x]) => [n, build(x, r)]));
        lf = step.keys === null ? lf.agg(mkAgg) : lf.groupBy(step.keys).agg(mkAgg);
        break;
      }
      case "join": {
        const rightLf = applyStepsToLocal(baseTable, step.right);
        const on = step.on.length === 1 ? step.on[0]! : step.on;
        lf = lf.join(rightLf, {
          how: step.how,
          on,
          ...(step.nullsEqual ? { nullsEqual: true } : {}),
          ...(step.suffix !== "_right" ? { suffix: step.suffix } : {}),
        });
        break;
      }
      case "pipe":
        lf = lf.pipe((f: unknown) => f);
        break;
      default:
        throw new Error(`Unsupported step in local test runner: ${step.verb}`);
    }
  }
  return lf as ReturnType<typeof toLocal>;
}

function adaptCaseSteps(c: Case): Case | undefined {
  const base = tableOf(c, DIFF_DB);
  let frame = base;
  const out: Step[] = [];
  for (const step of c.steps) {
    try {
      if (step.verb === "selectAs") {
        const existing = new Set(frame.cols.map((col) => col.name));
        const rts = colRtsOf(frame);
        const kept = step.exprs.filter(([name, x]) => !existing.has(name) && isLocalNode(build(x, frame.c).node, rts, false, true));
        if (!kept.length) return undefined;
        const assignStep: Step = { verb: "assign", exprs: kept };
        const selectStep: Step = { verb: "select", names: kept.map(([name]) => name) };
        out.push(assignStep, selectStep);
        frame = frame.assign((r: Record<string, unknown>) => Object.fromEntries(kept.map(([n, x]) => [n, build(x, r)]))).select(...selectStep.names);
      } else {
        if (!isLocalChain(frame, [step], false)) return undefined;
        out.push(step);
        frame = applyLocalFrameSteps(frame, [step]);
      }
    } catch (error) {
      if (error instanceof ChdfError) return undefined;
      throw error;
    }
  }
  const adapted = { ...c, steps: out };
  try {
    frameOf(adapted, DIFF_DB).sql();
  } catch (error) {
    if (error instanceof ChdfError) return undefined;
    throw error;
  }
  return adapted;
}

function toRefValue(v: unknown, ty: Ty): RefValue {
  if (v === null || v === undefined) return null;
  if (ty.kind === "int") return typeof v === "bigint" ? v : BigInt(v as number);
  if (ty.kind === "decimal") return (v as DecimalValue).unscaled;
  if (ty.kind === "date") return BigInt((v as DateValue).days);
  if (ty.kind === "time") return (v as InstantValue).ticks;
  if (ty.kind === "array") return (v as readonly unknown[]).map((el) => toRefValue(el, ty.item!));
  if (ty.kind === "map") {
    return [...(v as ReadonlyMap<unknown, unknown>).entries()].map(
      ([k, val]) => [toRefValue(k, ty.key!), toRefValue(val, ty.item!)] as const,
    );
  }
  return v as RefValue;
}

function cellToDiffText(v: unknown, ty: Ty): string | null {
  if (v === null || v === undefined) return null;
  if (ty.kind === "float") {
    const n = v as number;
    return Number.isNaN(n) ? "nan" : n === Infinity ? "inf" : n === -Infinity ? "-inf" : Object.is(n, -0) ? "-0" : String(n);
  }
  return serverText(toRefValue(v, ty) as Exclude<RefValue, null>, ty);
}

function tableToDiffRows(table: Table, refCols: readonly { readonly name: string; readonly type: string | Ty }[]): DiffRow[] {
  const tys = refCols.map((col) => (typeof col.type === "string" ? refTypeOf(col.type) : col.type));
  const cols = refCols.map((col) => table.col(col.name));
  const out: DiffRow[] = [];
  for (let r = 0; r < table.numRows; r++) {
    const row: DiffRow = {};
    for (let i = 0; i < refCols.length; i++) {
      Object.defineProperty(row, refCols[i]!.name, {
        value: cellToDiffText(cols[i]!.get(r), tys[i]!),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    out.push(row);
  }
  return out;
}

const diffLab = new Lab(db, { database: DIFF_DB });
let diffConnPromise: Promise<Awaited<ReturnType<typeof connect>>> | undefined;
function getDiffConn() {
  return (diffConnPromise ??= connect({ url: "http://127.0.0.1:8123", transport: db.transport() }));
}

async function verifyLocalCase(
  label: string | number,
  c: Case,
  stats?: { compared: number; verbs: Set<string>; builtins: Set<string> },
): Promise<void> {
  diffLab.load(c);
  const conn = await getDiffConn();
  const baseTable = await conn.attach(tableOf(c, DIFF_DB) as never).collect();
  const answer = reference(c);
  const exact = reference(c, undefined, true);
  const targetAnswer = exact.failure ? answer : exact;

  let localTable: Table;
  try {
    localTable = applyStepsToLocal(baseTable, c.steps).collect();
  } catch (err) {
    if (answer.failure && err instanceof ChdfError) return;
    assert.fail(`toLocal() threw unexpectedly on ${label} (${err}):\n${show(c)}`);
  }
  if (answer.failure && !exact.failure) {
    // Under S13, exact answer is also acceptable when overflow only occurs in fixed-width CH intermediate types.
  } else if (answer.failure) {
    assert.fail(`toLocal() succeeded on failing reference case ${label} (${answer.failure.why}):\n${show(c)}`);
  }

  assert.deepEqual(
    localTable.columns.map((col) => col.name),
    targetAnswer.columns.map((col) => col.name),
    `column mismatch on ${label}:\n${show(c)}`,
  );

  const localDiff = compare(tableToDiffRows(localTable, targetAnswer.columns), targetAnswer);
  if (localDiff !== undefined) {
    assert.fail(`toLocal() disagreed with reference on ${label}:\n${show(c)}\n${localDiff}`);
  }

  // Also execute directly via conn.attach(...).collect() on ClickHouse (chdb / HTTP server) and compare row-for-row!
  let serverTable: Table | undefined;
  try {
    serverTable = await conn.attach(frameOf(c, DIFF_DB) as never).collect();
  } catch (err) {
    if (answer.failure) return;
    assert.fail(`ClickHouse .collect() failed on ${label} (${err}):\n${show(c)}`);
  }
  assert.deepEqual(
    serverTable.columns.map((col) => col.name),
    localTable.columns.map((col) => col.name),
    `toLocal vs ClickHouse column mismatch on ${label}:\n${show(c)}`,
  );
  const serverDiff = compare(tableToDiffRows(serverTable, targetAnswer.columns), targetAnswer);
  if (serverDiff !== undefined) {
    assert.fail(`ClickHouse .collect() disagreed with reference on ${label}:\n${show(c)}\n${serverDiff}`);
  }

  if (stats) {
    stats.compared++;
    const walkX = (x: X) => {
      if (x.x === "call") {
        if (x.method in BUILTIN_LOCAL) stats.builtins.add(x.method);
        if (x.method === "over" || x.method === "cum" || x.method === "roll" || x.method === "shift") stats.verbs.add(x.method);
        walkX(x.on);
        for (const a of x.args) if ("x" in a) walkX(a);
      } else if (x.x === "lambda") {
        stats.builtins.add(`arr.${x.op}`);
        walkX(x.on);
        walkX(x.body);
      } else if (x.x === "when") {
        for (const [w, th] of x.branches) {
          walkX(w);
          walkX(th);
        }
        if (x.otherwise) walkX(x.otherwise);
      } else if (x.x === "is") {
        walkX(x.on);
      }
    };
    const recordSteps = (steps: readonly Step[]) => {
      for (const s of steps) {
        stats.verbs.add(s.verb);
        if (s.verb === "agg") {
          if (s.keys !== null) stats.verbs.add("groupBy");
          for (const [, x] of s.measures) walkX(x);
        } else if (s.verb === "assign" || s.verb === "selectAs") {
          for (const [, x] of s.exprs) walkX(x);
        } else if (s.verb === "filter") {
          for (const p of s.predicates) walkX(p);
        } else if (s.verb === "sortBy") {
          for (const k of s.keys) if (typeof k.by !== "string") walkX(k.by);
        } else if (s.verb === "join") {
          stats.verbs.add(`join:${s.how}`);
          recordSteps(s.right);
        } else if (s.verb === "union") {
          for (const sub of s.others) recordSteps(sub);
        }
      }
    };
    recordSteps(c.steps);
  }
}

const UNSUPPORTED_LOCAL_VERBS = new Set(["selectAs", "distinctValues", "valueCounts", "expect", "last", "resample", "asofJoin", "bind", "setRoles"]);
function isLocalXQuick(x: X): boolean {
  if (x.x === "param" || x.x === "ago" || x.x === "now") return false;
  if (x.x === "when") return x.branches.every(([w, th]) => isLocalXQuick(w) && isLocalXQuick(th)) && (!x.otherwise || isLocalXQuick(x.otherwise));
  if (x.x === "lambda") return isLocalXQuick(x.on) && isLocalXQuick(x.body);
  if (x.x === "is") return isLocalXQuick(x.on);
  if (x.x !== "call") return true;
  if (x.method === "ewm") return false;
  if (x.method in BUILTIN_LOCAL && !BUILTIN_LOCAL[x.method as keyof typeof BUILTIN_LOCAL]?.supported) return false;
  return isLocalXQuick(x.on) && x.args.every((a) => !("x" in a) || isLocalXQuick(a));
}
function isLocalStepQuick(step: Step): boolean {
  if (UNSUPPORTED_LOCAL_VERBS.has(step.verb)) return false;
  if (step.verb === "filter") return step.predicates.every(isLocalXQuick);
  if (step.verb === "assign") return step.exprs.every(([, x]) => isLocalXQuick(x));
  if (step.verb === "sortBy") return step.keys.every((k) => typeof k.by === "string" || isLocalXQuick(k.by));
  if (step.verb === "agg") return !step.dropNull && step.measures.every(([, x]) => isLocalXQuick(x));
  if (step.verb === "latestBy") return step.orderBy.every((k) => typeof k.by === "string" || isLocalXQuick(k.by));
  if (step.verb === "union") return step.others.every((sub) => sub.every(isLocalStepQuick));
  return true;
}

test("S2, S3, S4, S5, S12, S13, S14, S19, S21, S27, L11 [property]: toLocal executes generated multi-verb chains identically to the reference interpreter and ClickHouse", async () => {
  const stats = { compared: 0, verbs: new Set<string>(), builtins: new Set<string>() };
  const target = Math.max(100, Math.round(DIFF_CASES * 0.45));
  for (let seed = 1; stats.compared < target && seed <= DIFF_CASES * 3; seed++) {
    const c = generateCase(
      seed,
      { params: false, orders: false, relatives: false },
      (cand) => cand.steps.length > 0 && cand.steps.every(isLocalStepQuick),
    );
    if (!c.steps.length || !isLocalChain(tableOf(c, DIFF_DB), c.steps) || !accepts(c)) continue;
    await verifyLocalCase(`chain#${seed}`, c, stats);
  }
  // Also verify untouched general generated cases whenever their steps land inside toLocal's subset.
  let filteredGeneral = 0;
  for (let seed = 1; seed <= DIFF_CASES; seed++) {
    const c = sample(seed);
    if (!c.steps.length || !isLocalChain(tableOf(c, DIFF_DB), c.steps)) continue;
    filteredGeneral++;
    await verifyLocalCase(`general#${seed}`, c, stats);
  }
  assert.ok(stats.compared >= target, `expected >= ${target} multi-verb chains, ran ${stats.compared}`);
  for (const v of ["filter", "select", "drop", "rename", "assign", "sortBy", "limit", "distinct", "agg", "groupBy", "over"]) {
    assert.ok(stats.verbs.has(v), `missing generated coverage for local verb ${v}: ${[...stats.verbs].join(", ")}`);
  }
  console.log(`toLocal chains compared: ${stats.compared} (${filteredGeneral} untouched general); verbs=${[...stats.verbs].sort().join(",")}`);
});

test("S6, S9, S27, L11 [property]: toLocal executes generated joins (inner, left, full, semi, anti, multi-key, right sub-chains) identically to the reference interpreter and ClickHouse", async () => {
  const stats = { compared: 0, verbs: new Set<string>(), builtins: new Set<string>() };
  const target = Math.max(45, Math.round(DIFF_CASES * 0.2));
  for (let seed = 1; stats.compared < target && seed <= DIFF_CASES * 8; seed++) {
    const raw = joinCase(seed, { params: false, orders: false, relatives: false });
    if (!raw.steps.length) continue;
    // Normalize non-cardinal expect/where on join steps to match LocalJoinOptions if sub-chains are local.
    const normalizedSteps = raw.steps.map((step) =>
      step.verb === "join"
        ? {
            ...step,
            where: [],
            expect: "m:m" as const,
            right: step.right.map((rs) =>
              rs.verb === "join" ? { ...rs, where: [], expect: "m:m" as const } : rs,
            ),
          }
        : step,
    );
    const adapted = adaptCaseSteps({ ...raw, steps: normalizedSteps });
    if (!adapted || !adapted.steps.some((s) => s.verb === "join")) continue;
    if (!accepts(adapted)) continue;
    await verifyLocalCase(`join#${seed}`, adapted, stats);
  }
  assert.ok(stats.compared >= target, `expected >= ${target} local join cases, ran ${stats.compared}`);
  for (const kind of ["join:inner", "join:left", "join:full", "join:semi", "join:anti"]) {
    assert.ok(stats.verbs.has(kind), `missing join kind ${kind}: ${[...stats.verbs].join(", ")}`);
  }
  console.log(`toLocal joins compared: ${stats.compared}; verbs=${[...stats.verbs].sort().join(",")}`);
});

test("S11, S13, S14, S15, S19, L5, L11 [property]: toLocal executes generated Wave H expressions, temporals, windows, shifts, roll/cum, limitBy, union, and latestBy identically to the reference interpreter and ClickHouse", async () => {
  const stats = { compared: 0, verbs: new Set<string>(), builtins: new Set<string>() };
  const sources: readonly [string, (seed: number) => Case | undefined][] = [
    ["expr", exprSample],
    ["temporal", temporalSample],
    ["numeric", numericSample],
    ["reduction", reductionSample],
    ["orderedRow", orderedRowSample],
    ["rollTime", rollTimeSample],
    ["union", unionSample],
    ["limitBy", limitBySample],
  ];
  const perKindTarget = Math.max(15, Math.round(DIFF_CASES * 0.08));
  const counts: Record<string, number> = {
    expr: 0, temporal: 0, numeric: 0, reduction: 0,
    orderedRow: 0, rollTime: 0, union: 0, limitBy: 0,
  };
  for (const [kind, make] of sources) {
    for (let seed = 1; counts[kind]! < perKindTarget && seed <= DIFF_CASES * 3; seed++) {
      const raw = make(seed);
      if (!raw || !raw.steps.length) continue;
      const adapted = adaptCaseSteps(raw);
      if (!adapted || !adapted.steps.length || !accepts(adapted)) continue;
      counts[kind]!++;
      await verifyLocalCase(`${kind}#${seed}`, adapted, stats);
    }
  }
  for (const [kind] of sources) {
    assert.ok(counts[kind]! >= perKindTarget, `too few ${kind} cases: ${counts[kind]}`);
  }
  console.log(`toLocal feature suites compared: ${JSON.stringify(counts)}; builtins=${[...stats.builtins].sort().join(",")}`);
});

test("L11 [property]: toLocal rejects operations outside its subset (fn, aggFn, dictGet) with E-UNSUPPORTED-LOCAL", async () => {
  let rejected = 0;
  for (let seed = 1; rejected < 20 && seed <= DIFF_CASES * 2; seed++) {
    const raw = resampleSample(seed);
    if (!raw || !raw.steps.length) continue;
    diffLab.load(raw);
    const conn = await getDiffConn();
    const baseTable = await conn.attach(tableOf(raw, DIFF_DB) as never).collect();
    const col0 = raw.columns[0]![0];
    assert.throws(
      () => toLocal(baseTable).assign((r) => ({ bad: fn.abs((r as Record<string, any>)[col0]) })),
      (err: unknown) => err instanceof ChdfError && err.code === "E-UNSUPPORTED-LOCAL",
      `expected E-UNSUPPORTED-LOCAL on fn.abs seed ${seed}`,
    );
    rejected++;
  }
  for (let seed = 1; rejected < 40 && seed <= DIFF_CASES * 2; seed++) {
    const raw = asofSample(seed);
    if (!raw || !raw.steps.length) continue;
    diffLab.load(raw);
    const conn = await getDiffConn();
    const baseTable = await conn.attach(tableOf(raw, DIFF_DB) as never).collect();
    const col0 = raw.columns[0]![0];
    assert.throws(
      () => toLocal(baseTable).agg((r) => ({ bad: aggFn.uniqExact((r as Record<string, any>)[col0]) })),
      (err: unknown) => err instanceof ChdfError && err.code === "E-UNSUPPORTED-LOCAL",
      `expected E-UNSUPPORTED-LOCAL on aggFn seed ${seed}`,
    );
    assert.throws(
      () => toLocal(baseTable).assign((r) => ({ bad: dictGet("d", "a", (r as Record<string, any>)[col0]) })),
      (err: unknown) => err instanceof ChdfError && err.code === "E-UNSUPPORTED-LOCAL",
      `expected E-UNSUPPORTED-LOCAL on dictGet seed ${seed}`,
    );
    rejected++;
  }
  assert.ok(rejected >= 30, `expected >= 30 rejected cases, saw ${rejected}`);
});

test("S2, S3, S4, S5, S8, S10, S11, S15 [fixture]: toLocal expanded built-ins, map.at, reductions, windows, verbs, full joins, and composite keys match ClickHouse (O-5)", async () => {
  db.exec("DROP TABLE IF EXISTS local_wh_left");
  db.exec("DROP TABLE IF EXISTS local_wh_right");
  db.exec(`
    CREATE TABLE local_wh_left (
      id UInt8,
      grp String,
      sub String,
      ts DateTime64(3, 'UTC'),
      d Date,
      s Nullable(String),
      fs FixedString(4),
      ip IPv4,
      dec Decimal(9, 2),
      x Nullable(Float64),
      y Nullable(Float64),
      mp Map(String, Int32)
    ) ENGINE = Memory
  `);
  db.exec(`
    CREATE TABLE local_wh_right (
      r_grp String,
      r_sub String,
      big_id UInt128,
      fs2 String,
      ip6 IPv6,
      r_label String
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO local_wh_left VALUES
      (1, 'A', 'x', '2025-03-14 01:15:30.250', '2025-03-14', '  alpha:1  ', 'ab', '192.0.2.1', 10.25, 10.0, 2.0, {'k1': 10, 'k2': 20}),
      (2, 'A', 'x', '2025-03-14 02:30:00.000', '2025-03-15', 'beta:22', 'cd', '192.0.2.2', 20.50, 10.0, NULL, {'k1': 30}),
      (3, 'A', 'y', '2025-03-14 04:00:00.500', '2025-04-02', NULL, 'ef', '192.0.2.3', 40.75, 25.5, 5.0, {}),
      (4, 'B', 'z', '2025-06-01 23:59:59.900', '2025-06-01', 'gamma_3', 'gh', '192.0.2.4', 15.00, 30.0, 6.0, {'k2': 99})
  `);
  db.exec(`
    INSERT INTO local_wh_right VALUES
      ('A', 'x', 20.50, 'ab', '::ffff:192.0.2.1', 'hit_ax'),
      ('C', 'q', 99.00, 'zz', '::1', 'only_right')
  `);

  const conn = await getDiffConn();
  const L = tableRef("default", "local_wh_left", {
    id: t.UInt8, grp: t.String, sub: t.String,
    ts: t.DateTime64(3, "UTC"), d: t.Date,
    s: t.Nullable(t.String), fs: t.FixedString(4), ip: t.IPv4,
    dec: t.Decimal(9, 2), x: t.Nullable(t.Float64), y: t.Nullable(t.Float64),
    mp: t.Map(t.String, t.Int32),
  });
  const R = tableRef("default", "local_wh_right", {
    r_grp: t.String, r_sub: t.String, big_id: t.UInt128,
    fs2: t.String, ip6: t.IPv6, r_label: t.String,
  });

  const leftTbl = await conn.attach(L).collect();
  const rightTbl = await conn.attach(R).collect();

  // 1. All newly supported built-ins + map.at parity against ClickHouse
  const qBuiltins = (f: any) =>
    f
      .assign((r: any) => ({
        liked: r.s.fillNull("").str.like("%:1%"),
        rep: r.s.str.replace(":", "/"),
        tr: r.s.str.trim(),
        trl: r.s.str.trimLeft(),
        trr: r.s.str.trimRight(),
        sp: r.s.str.split(":").arr.len(),
        mt: r.s.str.match("\\d+"),
        ex: r.s.str.extract("([a-z]+)"),
        rr: r.s.str.replaceRegex("[^a-z]", ""),
        rrGrp: r.s.str.replaceRegex("([a-z]+):([0-9]+)", "$1-\\2:\\1"),
        rrFs: r.fs.str.replaceRegex("a", "Z"),
        pl: r.s.str.padLeft(8, "."),
        pr: r.s.str.padRight(8, "."),
        pos: r.s.str.position(":"),
        bl: r.s.bytes.len(),
        bs: r.s.bytes.slice(1, 3),
        flrT: r.ts.dt.floor("1h"),
        flrD: r.d.dt.floorDate("1mo"),
        dow: r.ts.dt.dayOfWeek({ tz: "UTC" }),
        wk: r.ts.dt.week({ tz: "UTC" }),
        qtr: r.ts.dt.quarter({ tz: "UTC" }),
        fmt: r.ts.dt.format("%Y-%m-%d %H:%i", { tz: "UTC" }),
        prs: r.ts.dt.format("%Y-%m-%d %H:%i:%S", { tz: "UTC" }).dt.parse({ tz: "UTC" }),
        mk: r.mp.keys().arr.len(),
        mv: r.mp.at("k1"),
        tPlus: r.ts.plus("2h"),
        tMinus: r.d.minus("1d"),
        numFlr: r.x.floor(),
        numCeil: r.x.ceil(),
        numSign: r.x.sign(),
        numLog2: r.x.log2().round(6),
        numLog10: r.x.log10().round(6),
        coa: coalesce(r.y, r.x, 0),
        gr: greatest(r.x, r.y, 12),
        ls: least(r.x, r.y, 12),
      }))
      .select("id", "liked", "rep", "tr", "trl", "trr", "sp", "mt", "ex", "rr", "rrGrp", "rrFs", "pl", "pr", "pos", "bl", "bs", "flrT", "flrD", "dow", "wk", "qtr", "fmt", "prs", "mk", "mv", "tPlus", "tMinus", "numFlr", "numCeil", "numSign", "numLog2", "numLog10", "coa", "gr", "ls")
      .sortBy("id");
  const serverBuiltins = await conn.attach(qBuiltins(L)).collect();
  const localBuiltins = qBuiltins(toLocal(leftTbl)).collect();
  assert.deepEqual([...localBuiltins.rows()].map((r) => ({ ...r })), [...serverBuiltins.rows()].map((r) => ({ ...r })));

  const LOrd = L.expect(law.unique("id"), { assume: true });
  const localOrd = toLocal(leftTbl).expect(law.unique("id"), { assume: true });

  // 2. Window ranking kernels, shift/diff/pctChange, cum, roll(rows), roll(time) parity
  const qWindows = (f: any) =>
    f
      .assign((r: any) => ({
        rn: rowNumber({ orderBy: ["ts", "id"] }).over({ by: "grp" }),
        rk: rank({ orderBy: ["x", "id"] }).over({ by: "grp" }),
        drk: denseRank({ orderBy: ["x", "id"] }).over({ by: "grp" }),
        nt: ntile(2, { orderBy: ["ts", "id"] }).over({ by: "grp" }),
        pr: percentRank({ orderBy: ["ts", "id"] }).over({ by: "grp" }).round(4),
        cd: cumeDist({ orderBy: ["ts", "id"] }).over({ by: "grp" }).round(4),
        nv2: nthValue(r.x, 2, { orderBy: ["ts", "id"] }).over({ by: "grp" }),
        sh1: r.x.shift(1, { by: "grp", orderBy: ["ts", "id"] }),
        shNeg: r.id.shift(-1, { by: "grp", orderBy: ["ts", "id"] }),
        df: r.x.diff(1, { by: "grp", orderBy: ["ts", "id"] }),
        pc: r.x.pctChange(1, { by: "grp", orderBy: ["ts", "id"] }).round(4),
        cm: r.x.sum().cum({ by: "grp", orderBy: ["ts", "id"] }),
        rlRows: r.x.mean().roll({ rows: 2, orderBy: ["ts", "id"], by: "grp", minPeriods: 2 }),
        rlTime: r.x.sum().roll({ window: "2h", on: "ts", closed: "both", by: "grp", minPeriods: 1 }),
      }))
      .select("id", "rn", "rk", "drk", "nt", "pr", "cd", "nv2", "sh1", "shNeg", "df", "pc", "cm", "rlRows", "rlTime")
      .sortBy("id");
  const serverWin = await conn.attach(qWindows(LOrd)).collect();
  const localWin = qWindows(localOrd).collect();
  assert.deepEqual([...localWin.rows()].map((r) => ({ ...r })), [...serverWin.rows()].map((r) => ({ ...r })));

  // 3. Whole-frame agg(), groupBy().agg() with nunique, median, quantile, first, last, distinct() parity
  const qWhole = (f: any) =>
    f.agg((r: any) => ({
      n: count(),
      uqX: r.x.nunique(),
      sumD: r.x.sum().distinct(),
      med: r.x.median(),
      q75: r.x.quantile(0.75),
      fst: r.s.first({ orderBy: ["ts", "id"] }),
      lst: r.s.last({ orderBy: ["ts", "id"] }),
    }));
  const serverWhole = await conn.attach(qWhole(LOrd)).collect();
  const localWhole = qWhole(localOrd).collect();
  assert.deepEqual([...localWhole.rows()].map((r) => ({ ...r })), [...serverWhole.rows()].map((r) => ({ ...r })));

  // 4. limitBy, latestBy, union, composite join, full join (incl. #485 Decimal+UInt128, IPv4+IPv6, FixedString+String)
  const qLimitBy = (f: any) => f.sortBy("ts", "id").limitBy(1, { by: "grp", offset: 1 }).select("id", "grp");
  assert.deepEqual(
    [...qLimitBy(toLocal(leftTbl)).collect().rows()].map((r) => ({ ...r })),
    [...(await conn.attach(qLimitBy(LOrd)).collect()).rows()].map((r) => ({ ...r })),
  );

  const qLatest = (f: any) => f.latestBy({ key: "grp", orderBy: ["ts", "id"] }).select("id", "grp").sortBy("grp");
  assert.deepEqual(
    [...qLatest(toLocal(leftTbl)).collect().rows()].map((r) => ({ ...r })),
    [...(await conn.attach(qLatest(LOrd)).collect()).rows()].map((r) => ({ ...r })),
  );

  const qUnion = (f: any) => f.select("id", "grp").union(f.select("id", "grp").filter((r: any) => r.grp.eq("A"))).sortBy("id", "grp");
  assert.deepEqual(
    [...qUnion(toLocal(leftTbl)).collect().rows()].map((r) => ({ ...r })),
    [...(await conn.attach(qUnion(L)).collect()).rows()].map((r) => ({ ...r })),
  );

  const qFullComposite = (fl: any, fr: any) =>
    fl.select("id", "grp", "sub").join(fr, { on: { grp: "r_grp", sub: "r_sub" }, how: "full" }).sortBy("id", "grp", "sub");
  assert.deepEqual(
    [...qFullComposite(toLocal(leftTbl), rightTbl).collect().rows()].map((r) => ({ ...r })),
    [...(await conn.attach(qFullComposite(L, R)).collect()).rows()].map((r) => ({ ...r })),
  );

  const qFullMixedTypes = (fl: any, fr: any) =>
    fl.select("id", "dec", "fs", "ip").join(fr.select("big_id", "fs2", "ip6", "r_label"), { on: { fs: "fs2", ip: "ip6" }, how: "full" }).sortBy("id", "r_label");
  assert.deepEqual(
    [...qFullMixedTypes(toLocal(leftTbl), toLocal(rightTbl)).collect().rows()].map((r) => ({ ...r })),
    [...(await conn.attach(qFullMixedTypes(L, R)).collect()).rows()].map((r) => ({ ...r })),
  );

  const qFullDecBig = (fl: any, fr: any) =>
    fl.select("id", "dec").join(fr.select("big_id", "r_label"), { on: { dec: "big_id" }, how: "full" }).sortBy("id", "r_label");
  assert.deepEqual(
    [...qFullDecBig(toLocal(leftTbl), toLocal(rightTbl)).collect().rows()].map((r) => ({ ...r })),
    [...(await conn.attach(qFullDecBig(L, R)).collect()).rows()].map((r) => ({ ...r })),
  );

  // 5. Strict E-ORDER / E-CAPABILITY / E-TYPE / E-UNSUPPORTED-LOCAL rejections
  assert.equal(codeOf(() => toLocal(leftTbl).assign((r) => ({ bad: r.x.shift(1) }))), "E-ORDER");
  assert.equal(codeOf(() => toLocal(leftTbl).assign((r) => ({ bad: r.x.sum().cum() }))), "E-ORDER");
  assert.equal(codeOf(() => toLocal(leftTbl).assign((r) => ({ bad: r.x.sum().roll({ rows: 2 }) }))), "E-ORDER");
  assert.equal(codeOf(() => toLocal(leftTbl).agg((r) => ({ bad: r.s.first() }))), "E-ORDER");
  assert.equal(codeOf(() => toLocal(leftTbl).assign((r) => ({ bad: rowNumber().over() }))), "E-ORDER");
  assert.equal(codeOf(() => toLocal(leftTbl).join(rightTbl, { on: { id: "r_label" } as never })), "E-TYPE");
  assert.equal(codeOf(() => toLocal(leftTbl).agg((r) => ({ bad: aggFn.uniqExact(r.s) }))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => toLocal(leftTbl).assign((r) => ({ bad: dictGet("d", "a", r.id) }))), "E-UNSUPPORTED-LOCAL");
});

test("§5.1, §8.4 [fixture]: toLocal() executes scalar subquery() with server parity and enforces cardinality, mixing, and type bounds (#495)", async () => {
  db.exec("DROP TABLE IF EXISTS local_sub_acct");
  db.exec("DROP TABLE IF EXISTS local_sub_empty");
  db.exec("CREATE TABLE local_sub_acct (account_no String, period UInt32, balance Int64, tags Array(String)) ENGINE = Memory");
  db.exec("CREATE TABLE local_sub_empty (account_no LowCardinality(String), period UInt32, balance Int64) ENGINE = Memory");
  db.exec(`
    INSERT INTO local_sub_acct VALUES
      ('A1', 202501, 100, ['x']),
      ('A1', 202502, 250, ['y']),
      ('A2', 202502, 400, ['z']),
      ('A3', 202501, 150, ['w'])
  `);

  const conn = await getDiffConn();
  const S = tableRef("default", "local_sub_acct", { account_no: t.String, period: t.UInt32, balance: t.Int64, tags: t.Array(t.String) });
  const E = tableRef("default", "local_sub_empty", { account_no: t.LowCardinality(t.String), period: t.UInt32, balance: t.Int64 });
  const localAcct = toLocal(await conn.attach(S).collect());
  const localEmpty = toLocal(await conn.attach(E).collect());

  const runBoth = async (buildQ: (acct: any, empty: any) => any) => {
    const serverRows = [...(await conn.attach(buildQ(S, E)).collect()).rows()].map((r) => ({ ...r }));
    const localRows = [...buildQ(localAcct, localEmpty).collect().rows()].map((r) => ({ ...r }));
    assert.deepEqual(localRows, serverRows);
  };

  // Ungrouped agg(), limit(1) with sortBy, limit(0), and empty-table subquery (NULL).
  await runBoth((acct) =>
    acct
      .filter((r: any) => r.period.eq(subquery(acct.agg((x: any) => ({ m: x.period.max() })))))
      .select("account_no", "period", "balance")
      .sortBy("account_no"),
  );
  await runBoth((acct) =>
    acct
      .filter((r: any) => r.account_no.eq(subquery(acct.sortBy("balance", "account_no").select("account_no").limit(1))))
      .assign((r: any) => ({ top_bal: subquery(acct.sortBy((x: any) => [x.balance.desc(), x.account_no.asc()]).select("balance").limit(1)) }))
      .select("account_no", "balance", "top_bal")
      .sortBy("account_no", "balance"),
  );
  await runBoth((acct, empty) =>
    acct
      .assign(() => ({
        empty_agg: subquery(empty.agg((x: any) => ({ m: x.period.max() }))),
        empty_lc_lim: subquery(empty.select("account_no").limit(1)),
        lim_zero: subquery(acct.select("balance").limit(0)),
      }))
      .select("account_no", "empty_agg", "empty_lc_lim", "lim_zero")
      .sortBy("account_no"),
  );
  await runBoth((acct) =>
    acct
      .assign((r: any) => ({
        above_max_minus: r.balance.sub(subquery(acct.agg((x: any) => ({ m: x.balance.mean() })))),
        win_delta: r.balance.sub(subquery(acct.agg((x: any) => ({ m: x.balance.mean() })))).sum().over({ by: r.period }),
      }))
      .select("account_no", "above_max_minus", "win_delta")
      .sortBy("account_no", "above_max_minus"),
  );
  await runBoth((acct) =>
    acct.agg((r: any) => ({
      gap: r.balance.sub(subquery(acct.agg((x: any) => ({ m: x.balance.min() })))).max(),
    })),
  );

  // Rejections: >1 row / limit(2) (E-LAW), 2-col (E-TYPE), mixed Frame/LocalFrame, non-scalar Array (E-CAPABILITY).
  assert.equal(codeOf(() => localAcct.filter((r: any) => r.period.eq(subquery(localAcct.select("period"))))), "E-LAW");
  assert.equal(codeOf(() => localAcct.filter((r: any) => r.period.eq(subquery(localAcct.sortBy("period").select("period").limit(2))))), "E-LAW");
  assert.equal(codeOf(() => subquery(localAcct.select("account_no", "period") as never)), "E-TYPE");
  assert.equal(codeOf(() => S.filter((r) => r.period.eq(subquery(localAcct.agg((x) => ({ m: x.period.max() })) as any) as any))), "E-TYPE");
  assert.equal(codeOf(() => localAcct.filter((r: any) => r.period.eq(subquery(S.agg((x) => ({ m: x.period.max() })) as never)))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => localAcct.assign(() => ({ arr: subquery(localAcct.select("tags").limit(1)) }))), "E-CAPABILITY");
});

test("S3, S4, S5, S27 [fixture]: toLocal() matches ClickHouse for groupArray, groupUniqArray, stringAgg, any, anyLast, agg-grain subquery(), and isIn(frame) (#531)", async () => {
  db.exec(`DROP TABLE IF EXISTS default.l531_items`);
  db.exec(`DROP TABLE IF EXISTS default.l531_flt`);
  db.exec(`DROP TABLE IF EXISTS default.l531_empty`);
  db.exec(`
    CREATE TABLE default.l531_items (
      id UInt32,
      grp String,
      tag Nullable(String),
      val Nullable(Float64),
      amt Nullable(Int64),
      flag Bool
    ) ENGINE = MergeTree() ORDER BY id
  `);
  db.exec(`CREATE TABLE default.l531_flt (grp Nullable(String), val Nullable(Float64)) ENGINE = Memory`);
  db.exec(`CREATE TABLE default.l531_empty AS default.l531_items`);
  db.exec(`
    INSERT INTO default.l531_items VALUES
      (1, 'A', 'x',   1.0,  10,   true),
      (2, 'A', NULL,  -0.0, 20,   false),
      (3, 'A', 'x',   0.0,  10,   true),
      (4, 'A', 'y',   nan,  NULL, true),
      (5, 'B', NULL,  NULL, NULL, false),
      (6, 'C', '',    nan,  5,    true)
  `);
  db.exec(`INSERT INTO default.l531_flt VALUES ('A', 0.0), (NULL, NULL), ('Z', nan)`);

  const S = tableRef("default", "l531_items", {
    id: t.UInt32,
    grp: t.String,
    tag: t.Nullable(t.String),
    val: t.Nullable(t.Float64),
    amt: t.Nullable(t.Int64),
    flag: t.Bool,
  });
  const SF = tableRef("default", "l531_flt", { grp: t.Nullable(t.String), val: t.Nullable(t.Float64) });
  const SE = tableRef("default", "l531_empty", {
    id: t.UInt32,
    grp: t.String,
    tag: t.Nullable(t.String),
    val: t.Nullable(t.Float64),
    amt: t.Nullable(t.Int64),
    flag: t.Bool,
  });
  const conn = await getDiffConn();
  const L = toLocal(await conn.attach(S).collect());
  const LF = toLocal(await conn.attach(SF).collect());
  const LE = toLocal(await conn.attach(SE).collect());

  const codeOf = (fn: () => unknown): string => {
    try {
      fn();
      return "OK";
    } catch (e) {
      return e instanceof ChdfError ? e.code : String(e);
    }
  };

  // Agg-grain subquery() + groupArray/groupUniqArray/stringAgg/any/anyLast parity.
  const localAgg = L
    .groupBy("grp")
    .agg((r: any) => ({
      tags_w: r.tag.groupArray().where(r.flag.eq(true)),
      tags_uniq: r.tag.groupUniqArray(),
      vals_uniq: r.val.groupUniqArray(),
      tags_csv: r.tag.stringAgg(","),
      tags_csv_u: r.tag.stringAgg("|").distinct(),
      any_tag: r.tag.any(),
      any_last: r.tag.anyLast(),
      delta: r.amt.mean().sub(subquery(L.agg((x) => ({ m: x.amt.mean() })))),
      rev_delta: (subquery(L.agg((x) => ({ m: x.amt.mean() }))) as any).sub(r.amt.mean()),
    }))
    .sortBy("grp")
    .collect();
  const byGrp = new Map([...localAgg.rows()].map((row) => [row.grp, { ...row }]));
  assert.deepEqual(byGrp.get("A")!.tags_w, ["x", "x", "y"]);
  assert.deepEqual(byGrp.get("A")!.tags_uniq, ["x", "y"]);
  assert.deepEqual(byGrp.get("A")!.vals_uniq, [1, 0, NaN]);
  assert.equal(byGrp.get("A")!.tags_csv, "x,x,y");
  assert.equal(byGrp.get("A")!.tags_csv_u, "x|y");
  assert.equal(byGrp.get("A")!.any_tag, "x");
  assert.equal(byGrp.get("A")!.any_last, "y");
  assert.ok(Math.abs((byGrp.get("A")!.delta as number) - (40 / 3 - 11.25)) < 1e-9);
  assert.ok(Math.abs((byGrp.get("A")!.rev_delta as number) - (11.25 - 40 / 3)) < 1e-9);
  assert.deepEqual(byGrp.get("B")!.tags_w, []);
  assert.equal(byGrp.get("B")!.tags_csv, null);
  assert.equal(byGrp.get("B")!.any_tag, null);
  assert.equal(byGrp.get("B")!.any_last, null);
  assert.equal(byGrp.get("C")!.tags_csv, "");

  // Empty table & window parity.
  const emptyRows = LE.agg((r: any) => ({
    ga: r.tag.groupArray(),
    gua: r.tag.groupUniqArray(),
    sa: r.tag.stringAgg(","),
    a1: r.tag.any(),
    a2: r.tag.anyLast(),
  })).collect();
  assert.deepEqual([...emptyRows.rows()].map((r) => ({ ...r })), [{ ga: [], gua: [], sa: null, a1: null, a2: null }]);

  const winLocal = L
    .expect(law.unique("id"), { assume: true })
    .filter((r: any) => r.grp.eq("A"))
    .select((r: any) => ({
      id: r.id,
      ga_cum: r.tag.groupArray().cum({ by: r.grp, orderBy: r.id }),
      gua_cum: r.tag.groupUniqArray().cum({ by: r.grp, orderBy: r.id }),
      sa_roll: r.tag.stringAgg(",").roll({ rows: 2, by: r.grp, orderBy: r.id, minPeriods: 2 }),
    }))
    .sortBy("id")
    .collect();
  const winList = [...winLocal.rows()];
  assert.deepEqual(winList.map((r) => r.ga_cum), [["x"], ["x"], ["x", "x"], ["x", "x", "y"]]);
  assert.deepEqual(winList.map((r) => r.gua_cum), [["x"], ["x"], ["x"], ["x", "y"]]);
  assert.deepEqual(winList.map((r) => r.sa_roll), [null, null, null, "x,y"]);

  // isIn(LocalFrame) parity with ClickHouse server.
  const serverIn = await conn.attach(
    S.select((r) => ({
      id: r.id,
      grp_in: r.grp.isIn(SF.select("grp")),
      grp_or: r.grp.isIn(SF.select("grp")).or(r.grp.eq("C")),
      grp_not: r.grp.isIn(SF.select("grp")).not(),
      val_in: r.val.isIn(SF.select("val")),
      empty_in: r.grp.isIn(SE.select("grp")),
      label: when([[r.grp.isIn(SF.select("grp")), "hit"]], "miss"),
    })).sortBy("id"),
  ).collect();
  const localIn = L.select((r: any) => ({
    id: r.id,
    grp_in: r.grp.isIn(LF.select("grp")),
    grp_or: r.grp.isIn(LF.select("grp")).or(r.grp.eq("C")),
    grp_not: r.grp.isIn(LF.select("grp")).not(),
    val_in: r.val.isIn(LF.select("val")),
    empty_in: r.grp.isIn(LE.select("grp")),
    label: when([[r.grp.isIn(LF.select("grp")), "hit"]], "miss"),
  })).sortBy("id").collect();
  assert.deepEqual(
    [...localIn.rows()].map((r) => ({ ...r })),
    [...serverIn.rows()].map((r) => ({ ...r })),
  );

  // Mixing server Frame into LocalFrame isIn() throws E-UNSUPPORTED-LOCAL, and LocalFrame into server Frame throws E-TYPE.
  assert.equal(codeOf(() => L.filter((r: any) => r.grp.isIn(SF.select("grp") as never))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => S.filter((r) => r.grp.isIn(LF.select("grp") as never))), "E-TYPE");
});

test("O-5 [fixture]: exact quantile/median on Decimal(18, 2), Decimal(18, 8), and Decimal(38, 8) matches ClickHouse across agg, where, distinct, over, cum, roll, and empty/all-NULL groups", async () => {
  db.exec(`DROP TABLE IF EXISTS default.local_dec_quantile`);
  db.exec(`DROP TABLE IF EXISTS default.local_dec_quantile_empty`);
  db.exec(`
    CREATE TABLE default.local_dec_quantile (
      id UInt32,
      grp String,
      ts DateTime('UTC'),
      nav Nullable(Decimal(18, 2)),
      fair_value_usd Decimal(18, 2),
      accuracy_distance Nullable(Decimal(18, 8)),
      wide_dec Decimal(38, 8)
    ) ENGINE = Memory
  `);
  db.exec(`
    CREATE TABLE default.local_dec_quantile_empty (
      id UInt32,
      grp String,
      ts DateTime('UTC'),
      nav Nullable(Decimal(18, 2)),
      fair_value_usd Decimal(18, 2),
      accuracy_distance Nullable(Decimal(18, 8)),
      wide_dec Decimal(38, 8)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.local_dec_quantile VALUES
      (1, 'A', '2026-01-01 00:00:00', 10.25,  100.00, 0.00000001, 0.00000000),
      (2, 'A', '2026-01-02 00:00:00', 10.25,  100.00, 0.00000001, 9007199254740992.00000001),
      (3, 'A', '2026-01-03 00:00:00', 20.50,  200.50, 0.00000003, 9007199254740992.00000002),
      (4, 'A', '2026-01-04 00:00:00', 40.75,  400.75, 0.00000007, 100.00000005),
      (5, 'A', '2026-01-05 00:00:00', NULL,   500.00, NULL,       100.00000005),
      (6, 'B', '2026-01-01 00:00:00', NULL,  -12.50,  NULL,       -5.00000000),
      (7, 'B', '2026-01-02 00:00:00', NULL,   37.50,  NULL,        5.00000000)
  `);

  const conn = await getDiffConn();
  const decSchema = {
    id: t.UInt32,
    grp: t.String,
    ts: t.DateTime("UTC"),
    nav: t.Nullable(t.Decimal(18, 2)),
    fair_value_usd: t.Decimal(18, 2),
    accuracy_distance: t.Nullable(t.Decimal(18, 8)),
    wide_dec: t.Decimal(38, 8),
  };
  const Q = tableRef("default", "local_dec_quantile", decSchema).withRoles({ entityKeys: ["id"], uniqueKeys: true });
  const QE = tableRef("default", "local_dec_quantile_empty", decSchema);
  const localQ = toLocal(await conn.attach(Q).collect());
  const localQE = toLocal(await conn.attach(QE).collect());

  const runBoth = async (buildQ: (frame: any) => any) => {
    const serverRows = [...(await conn.attach(buildQ(Q)).collect()).rows()].map((r) => ({ ...r }));
    const localRows = [...buildQ(localQ).collect().rows()].map((r) => ({ ...r }));
    assert.deepEqual(localRows, serverRows);
  };

  const runEmptyBoth = async (buildQ: (frame: any) => any) => {
    const serverRows = [...(await conn.attach(buildQ(QE)).collect()).rows()].map((r) => ({ ...r }));
    const localRows = [...buildQ(localQE).collect().rows()].map((r) => ({ ...r }));
    assert.deepEqual(localRows, serverRows);
  };

  // Keyless aggregate across Decimal(18, 2), Decimal(18, 8), and Decimal(38, 8).
  await runBoth((f) =>
    f.agg((r: any) => ({
      nav_med: r.nav.median(),
      nav_q25: r.nav.quantile(0.25),
      fv_q95: r.fair_value_usd.quantile(0.95),
      acc_med: r.accuracy_distance.median(),
      acc_q25: r.accuracy_distance.quantile(0.25),
      acc_dist_med: r.accuracy_distance.median().distinct(),
      wide_med: r.wide_dec.median(),
    })),
  );

  // Empty table returns NULL for Decimal quantile/median.
  await runEmptyBoth((f) =>
    f.agg((r: any) => ({
      nav_med: r.nav.median(),
      fv_q25: r.fair_value_usd.quantile(0.25),
      acc_q95: r.accuracy_distance.quantile(0.95),
      wide_med: r.wide_dec.median(),
    })),
  );

  // Grouped aggregate with .where(), .distinct(), false predicate, >2^53 Decimal(38, 8) distinct preservation, and all-NULL group 'B'.
  await runBoth((f) =>
    f
      .groupBy("grp")
      .agg((r: any) => ({
        nav_med: r.nav.median(),
        nav_dist: r.nav.median().distinct(),
        nav_gt15: r.nav.quantile(0.25).where(r.nav.gt(15)),
        nav_none: r.nav.median().where(lit(false, t.Bool)),
        fv_med: r.fair_value_usd.median(),
        acc_q95: r.accuracy_distance.quantile(0.95),
        acc_dist: r.accuracy_distance.quantile(0.25).distinct(),
        wide_dist_med: r.wide_dec.median().where(r.id.le(3)).distinct(),
      }))
      .sortBy("grp"),
  );

  // Windowed quantile / median across .over({ by }), .cum(), .roll({ rows }), and .roll({ window }).
  await runBoth((f) =>
    f
      .assign((r: any) => ({
        win_nav_med: r.nav.median().over({ by: r.grp }),
        win_acc_q25: r.accuracy_distance.quantile(0.25).distinct().over({ by: r.grp }),
        win_fv_q95: r.fair_value_usd.quantile(0.95).where(r.fair_value_usd.gt(0)).over({ by: r.grp }),
        cum_nav_med: r.nav.median().distinct().cum({ by: r.grp, orderBy: r.id }),
        roll_fv_med: r.fair_value_usd.median().roll({ rows: 2, by: r.grp, orderBy: r.id }),
        roll_time_acc: r.accuracy_distance.median().roll({ window: "2d", on: r.ts, by: r.grp }),
      }))
      .select("id", "grp", "win_nav_med", "win_acc_q25", "win_fv_q95", "cum_nav_med", "roll_fv_med", "roll_time_acc")
      .sortBy("id"),
  );
});

test("S15, S16, S25 [fixture]: toLocal() matches ClickHouse for lastDayOfMonth, isEndOfMonth, addMonths, addDays, startOfQuarter (#510)", async () => {
  db.exec("DROP TABLE IF EXISTS local_cal_510");
  db.exec(`CREATE TABLE local_cal_510 (
    id UInt8,
    d Date,
    d32 Date32,
    nd32 Nullable(Date32),
    ts DateTime('UTC'),
    ts_ny DateTime64(3, 'America/New_York'),
    nts64 Nullable(DateTime64(3, 'UTC')),
    n Int32,
    nn Nullable(Int32)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO local_cal_510 VALUES
    (1, '2024-02-29', '1950-02-28', '1950-02-15', '2026-02-28 23:30:00', '2026-03-07 02:30:00.123', '2026-03-01 04:59:59.999', -1, -35),
    (2, '2026-03-31', '2024-03-31', NULL,         '2026-03-01 00:15:00', '2026-10-31 01:30:00.456', NULL,                     0,  1),
    (3, '2149-06-06', '2026-04-30', '2299-12-31', '2026-12-31 12:00:00', '2024-02-28 18:00:00.000', '2024-02-29 23:59:59.000', 3,  NULL)`);

  const conn = await getDiffConn();
  const T = tableRef("default", "local_cal_510", {
    id: t.UInt8,
    d: t.Date,
    d32: t.Date32,
    nd32: t.Nullable(t.Date32),
    ts: t.DateTime("UTC"),
    ts_ny: t.DateTime64(3, "America/New_York"),
    nts64: t.Nullable(t.DateTime64(3, "UTC")),
    n: t.Int32,
    nn: t.Nullable(t.Int32),
  });
  const localT = toLocal(await conn.attach(T).collect());

  const runBoth = async (buildQ: (f: any) => any) => {
    const serverTbl = await conn.attach(buildQ(T)).collect();
    assert.equal(serverTbl.meta.schemaDrift, undefined);
    const localTbl = buildQ(localT).collect();
    assert.deepEqual(canonicalRows(localTbl), canonicalRows(serverTbl));
  };

  await runBoth((f) =>
    f
      .assign((r: any) => ({
        eom_d: r.d.isEndOfMonth(),
        soq_d: r.d.startOfQuarter(),
        ldm_d32: r.d32.lastDayOfMonth(),
        eom_d32: r.d32.isEndOfMonth(),
        soq_d32: r.d32.startOfQuarter(),
        ldm_nd32: r.nd32.lastDayOfMonth(),
        eom_nd32: r.nd32.isEndOfMonth(),
        soq_nd32: r.nd32.startOfQuarter(),
        ldm_ts_ny: r.ts.lastDayOfMonth({ tz: "America/New_York" }),
        eom_ts_ny: r.ts.isEndOfMonth({ tz: "America/New_York" }),
        ldm_nts_ny: r.nts64.lastDayOfMonth({ tz: "America/New_York" }),
        eom_nts_ny: r.nts64.isEndOfMonth({ tz: "America/New_York" }),
        soq_nts_ny: r.nts64.startOfQuarter({ tz: "America/New_York" }),
        am_d32_lit: r.d32.addMonths(-1),
        ad_d32_lit: r.d32.addDays(-35),
        am_d32_col: r.d32.addMonths(r.n),
        ad_d32_null: r.d32.addDays(r.nn),
        am_ny: r.ts_ny.addMonths(r.n),
        ad_ny: r.ts_ny.addDays(1),
        ad_nts: r.nts64.addDays(r.nn),
      }))
      .select(
        "id",
        "eom_d",
        "soq_d",
        "ldm_d32",
        "eom_d32",
        "soq_d32",
        "ldm_nd32",
        "eom_nd32",
        "soq_nd32",
        "ldm_ts_ny",
        "eom_ts_ny",
        "ldm_nts_ny",
        "eom_nts_ny",
        "soq_nts_ny",
        "am_d32_lit",
        "ad_d32_lit",
        "am_d32_col",
        "ad_d32_null",
        "am_ny",
        "ad_ny",
        "ad_nts",
      )
      .sortBy("id"),
  );

  // Filter using isEndOfMonth and addMonths/addDays in toLocal().
  await runBoth((f) =>
    f
      .filter((r: any) => r.d32.isEndOfMonth().and(r.d32.addMonths(-1).ge(lit("1950-01-01", t.Date32))))
      .select("id", "d32")
      .sortBy("id"),
  );
  const paramShift = localT.filter((r: any) => r.d32.addMonths(param("m")).ge(lit("1950-01-01", t.Date32)));
  assert.equal(codeOf(() => paramShift.collect()), "E-UNBOUND");
  assert.deepEqual(
    [...paramShift.bind({ m: -1 }).select("id").sortBy("id").collect().rows()].map((r) => ({ ...r })),
    [...localT.filter((r: any) => r.d32.addMonths(-1).ge(lit("1950-01-01", t.Date32))).select("id").sortBy("id").collect().rows()].map((r) => ({ ...r })),
  );

  // Row 3 has Date('2149-06-06'); check valid-range Date projections match without overflow.
  await runBoth((f) =>
    f
      .filter((r: any) => r.id.le(2))
      .assign((r: any) => ({
        ldm_d: r.d.lastDayOfMonth(),
        am_d: r.d.addMonths(-1),
        ad_d: r.d.addDays(-10),
      }))
      .select("id", "ldm_d", "am_d", "ad_d")
      .sortBy("id"),
  );
});

test("S20, S10, L8 [fixture]: (§5.7, decision 0159) toLocal().asofJoin() matches ClickHouse and reference interpreter across backward/forward, tolerance, tieBreak, validateMatch, and dual-clock recordedAt pair & cutoff", async () => {
  type RefTable = import("./reference.ts").Table;
  const { interpret } = await import("./reference.ts");
  const { canonicalize, wireParams } = await import("../src/index.ts");

  db.exec("DROP TABLE IF EXISTS local_asof_l");
  db.exec("DROP TABLE IF EXISTS local_asof_r");
  db.exec("CREATE TABLE local_asof_l (id UInt32, sym Nullable(String), ts Nullable(DateTime64(3, 'UTC')), l_rec Nullable(DateTime64(3, 'UTC')), px Float64) ENGINE = Memory");
  db.exec("CREATE TABLE local_asof_r (sym Nullable(String), ts DateTime64(6, 'America/New_York'), r_rec Nullable(DateTime64(3, 'UTC')), seq UInt32, ver UInt8, bid Float64, ok Nullable(Int32)) ENGINE = Memory");
  db.exec(`
    INSERT INTO local_asof_l VALUES
      (1, 'SPY', '2026-01-01 00:00:00.000', '2026-01-01 00:05:00.000', 100.0),
      (2, 'SPY', '2026-01-01 00:00:01.000', '2026-01-01 00:10:00.000', 101.0),
      (3, 'SPY', '2026-01-01 00:00:05.000', '2026-01-01 00:20:00.000', 102.0),
      (4, 'SPY', '2026-01-01 00:00:05.000', '2026-01-01 00:00:00.000', 103.0),
      (5, 'SPY', '2026-01-01 00:00:05.000', NULL,                      104.0),
      (6, NULL,  '2026-01-01 00:00:02.000', '2026-01-01 00:20:00.000', 105.0),
      (7, 'SPY', NULL,                      '2026-01-01 00:20:00.000', 106.0)
  `);
  // America/New_York is UTC-5 in Jan: 2025-12-31 19:00:01.000000 NY == 2026-01-01 00:00:01.000000 UTC
  // Same (SPY, 00:00:01) has multiple revisions recorded at 00:05 (ver=1), 00:10 (ver=2), 00:15 (ver=3).
  db.exec(`
    INSERT INTO local_asof_r VALUES
      ('SPY', '2025-12-31 19:00:01.000000', '2026-01-01 00:05:00.000', 1, 1, 200.0, 1),
      ('SPY', '2025-12-31 19:00:01.000000', '2026-01-01 00:10:00.000', 1, 2, 201.0, 0),
      ('SPY', '2025-12-31 19:00:01.000000', '2026-01-01 00:10:00.000', 2, 3, 202.0, 1),
      ('SPY', '2025-12-31 19:00:01.000000', '2026-01-01 00:15:00.000', 3, 4, 203.0, 1),
      ('SPY', '2025-12-31 19:00:03.000000', '2026-01-01 00:15:00.000', 1, 5, 204.0, NULL),
      ('SPY', '2025-12-31 19:00:04.000000', NULL,                      1, 6, 205.0, 1)
  `);

  const conn = await getDiffConn();
  const L = tableRef("default", "local_asof_l", {
    id: t.UInt32,
    sym: t.Nullable(t.String),
    ts: t.Nullable(t.DateTime64(3, "UTC")),
    l_rec: t.Nullable(t.DateTime64(3, "UTC")),
    px: t.Float64,
  });
  const R = tableRef("default", "local_asof_r", {
    sym: t.Nullable(t.String),
    ts: t.DateTime64(6, "America/New_York"),
    r_rec: t.Nullable(t.DateTime64(3, "UTC")),
    seq: t.UInt32,
    ver: t.UInt8,
    bid: t.Float64,
    ok: t.Nullable(t.Int32),
  });
  const lTbl = await conn.attach(L).collect();
  const rTbl = await conn.attach(R).collect();

  const toRefTable = (tbl: Table<any>): RefTable => ({
    columns: tbl.columns.map((c) => ({ name: c.name, type: c.typeText })),
    rows: [...tbl.rows()].map((row) =>
      tbl.columns.map((c) => {
        const v = (row as Record<string, unknown>)[c.name];
        if (v === null) return null;
        if (typeof v === "object" && v !== null && "ticks" in v) return String((v as { ticks: bigint }).ticks);
        return String(v);
      }),
    ),
  });
  const refTables = new Map<string, RefTable>([
    ["default.local_asof_l", toRefTable(lTbl)],
    ["default.local_asof_r", toRefTable(rTbl)],
  ]);

  const checkParity = async (label: string, build: (l: any, r: any) => any) => {
    const serverPlan = build(L, R);
    const serverTbl = await conn.attach(serverPlan).collect();
    const localTbl = build(toLocal(lTbl), rTbl).collect();
    const serverRows = [...serverTbl.rows()].map((row) => ({ ...row }));
    const localRows = [...localTbl.rows()].map((row) => ({ ...row }));
    assert.deepEqual(localRows, serverRows, `${label}: toLocal vs ClickHouse`);
    const compiled = serverPlan.sql();
    const textRows = db.query(compiled.sql, wireParams(compiled));
    const ans = interpret(JSON.parse(canonicalize(serverPlan.toIR())), refTables);
    assert.equal(compare(textRows, ans), undefined, `${label}: ClickHouse vs reference interpreter`);
  };

  // 1. Standard backward + tolerance + multi-col tieBreak + validateMatch (left)
  await checkParity("backward tieBreak + validateMatch", (l, r) =>
    l.asofJoin(r, {
      on: "sym",
      time: ["ts", "ts"],
      tolerance: "4s",
      tieBreak: ["seq", "ver"],
      validateMatch: { valid: (x: any) => x.ok.gt(0), as: "match_status" },
      suffix: "_r",
    }).select("id", "ver", "bid", "match_status").sortBy("id"),
  );

  // 2. Forward + allowExact: false + inner + tolerance
  await checkParity("forward allowExact=false inner", (l, r) =>
    l.asofJoin(r, {
      on: "sym",
      time: ["ts", "ts"],
      how: "inner",
      direction: "forward",
      allowExact: false,
      tolerance: "3s",
      tieBreak: ["ver"],
      suffix: "_r",
    }).select("id", "ver", "bid").sortBy("id"),
  );

  // 3. Dual-clock pair recordedAt (left, right, allowExact: true & false, NULL recordedAt handling)
  await checkParity("pair allowExact=true", (l, r) =>
    l.asofJoin(r, {
      on: "sym",
      time: ["ts", "ts"],
      tieBreak: "seq",
      recordedAt: ["l_rec", "r_rec"],
      validateMatch: { valid: (x: any) => x.ok.gt(0), as: "st" },
      suffix: "_r",
    }).select("id", "ver", "bid", "st").sortBy("id"),
  );

  await checkParity("pair allowExact=false inner", (l, r) =>
    l.asofJoin(r, {
      on: "sym",
      time: ["ts", "ts"],
      how: "inner",
      tieBreak: "seq",
      recordedAt: { left: "l_rec", right: "r_rec", allowExact: false },
      suffix: "_r",
    }).select("id", "ver", "bid").sortBy("id"),
  );

  // 4. Dual-clock cutoff literal with allowExact: true & false
  await checkParity("cutoff allowExact=true", (l, r) =>
    l.asofJoin(r, {
      on: "sym",
      time: ["ts", "ts"],
      tieBreak: "seq",
      recordedAt: { right: "r_rec", cutoff: lit("2026-01-01T00:10:00Z", t.DateTime64(3, "UTC")), allowExact: true },
      suffix: "_r",
    }).select("id", "ver", "bid").sortBy("id"),
  );

  await checkParity("cutoff allowExact=false", (l, r) =>
    l.asofJoin(r, {
      on: "sym",
      time: ["ts", "ts"],
      tieBreak: "seq",
      recordedAt: { right: "r_rec", cutoff: lit("2026-01-01T00:10:00Z", t.DateTime64(3, "UTC")), allowExact: false },
      suffix: "_r",
    }).select("id", "ver", "bid").sortBy("id"),
  );

  // 5. SortKeySpec tieBreak (desc, nulls: "first", multi-key mixed direction, and dual-clock pair recordedAt, #570, decision 0182)
  await checkParity("backward tieBreak desc(seq)", (l, r) =>
    l.asofJoin(r, {
      on: "sym",
      time: ["ts", "ts"],
      tolerance: "4s",
      tieBreak: desc("seq"),
      suffix: "_r",
    }).select("id", "seq", "ver", "bid").sortBy("id"),
  );

  await checkParity("backward tieBreak { by: seq, dir: desc, nulls: first } + asc(ver)", (l, r) =>
    l.asofJoin(r, {
      on: "sym",
      time: ["ts", "ts"],
      tolerance: "4s",
      tieBreak: [{ by: "seq", dir: "desc", nulls: "first" }, asc("ver")],
      suffix: "_r",
    }).select("id", "seq", "ver", "bid").sortBy("id"),
  );

  await checkParity("pair recordedAt + tieBreak desc(seq)", (l, r) =>
    l.asofJoin(r, {
      on: "sym",
      time: ["ts", "ts"],
      tieBreak: desc("seq"),
      recordedAt: ["l_rec", "r_rec"],
      suffix: "_r",
    }).select("id", "seq", "ver", "bid").sortBy("id"),
  );

  // 6. LocalFrame.asofJoin() param() cutoff + rejections: missing column -> E-NAME; collate -> E-UNSUPPORTED-LOCAL; dup tieBreak -> E-DUPCOL
  const loc = toLocal(lTbl);
  const paramCutoff = loc.asofJoin(rTbl, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: { right: "r_rec", cutoff: param("c") }, suffix: "_r" }).select("id", "ver", "bid").sortBy("id");
  assert.equal(codeOf(() => paramCutoff.collect()), "E-UNBOUND");
  assert.deepEqual(
    [...paramCutoff.bind({ c: "2026-01-01T00:10:00Z" }).collect().rows()].map((r) => ({ ...r })),
    [...loc.asofJoin(rTbl, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: { right: "r_rec", cutoff: lit("2026-01-01T00:10:00Z", t.DateTime64(3, "UTC")), allowExact: true }, suffix: "_r" }).select("id", "ver", "bid").sortBy("id").collect().rows()].map((r) => ({ ...r })),
  );
  assert.equal(codeOf(() => loc.asofJoin(rTbl, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: ["missing" as never, "r_rec"] })), "E-NAME");
  assert.equal(codeOf(() => loc.asofJoin(rTbl, { on: "sym", time: ["ts", "ts"], tieBreak: [desc("seq"), "seq"] })), "E-DUPCOL");
  assert.equal(codeOf(() => loc.asofJoin(rTbl, { on: "sym", time: ["ts", "ts"], tieBreak: desc("missing" as never) })), "E-NAME");
  assert.equal(codeOf(() => loc.asofJoin(rTbl, { on: "sym", time: ["ts", "ts"], tieBreak: { by: "sym", dir: "desc", collate: "en" } })), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => loc.asofJoin(rTbl, { on: "sym", time: ["ts", "ts"], tieBreak: { by: "seq", dir: "desc", collate: "en" } })), "E-TYPE");
});

test("§5.7, §8.3, L7 [fixture]: LocalFrame.expect proves filtered domain/regex laws, checks violations at runtime (Float/NaN/Decimal/Int/RE2), ignores NULLs, and tracks ledger (#513)", async () => {
  const tblName = "local_expect_513";
  db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  db.exec(`
    CREATE TABLE default.${tblName} (
      id Int64,
      fund_id String,
      opt_id Nullable(String),
      rate_d Decimal(18, 4),
      spread Nullable(Float64)
    ) ENGINE = MergeTree ORDER BY id
  `);
  db.exec(`
    INSERT INTO default.${tblName} VALUES
      (1, 'fund:alpha-1', 'fund:ok', 0.0850, 0.05),
      (2, 'fund:beta_2', NULL, 103801.6800, NULL),
      (3, 'bad_code', 'bad_opt', 0.2500, nan),
      (4, 'fund:zero', NULL, 0.0000, 0.25)
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["default"] });
  try {
    const rawTbl = await (conn.db as any).default[tblName].collect();
    const lf = toLocal(rawTbl) as any;

    // Causal proves cleanly on non-lookahead local frames and rejects forward lookahead with E-LAW; unproved domain laws fail E-LAW; check+assume fails E-TYPE:
    assert.equal(lf.expect(law.causal()).ledger().laws[0]?.verdict, "proved");
    assert.equal(codeOf(() => lf.expect(law.unique("id"), { assume: true }).assign((r: any) => ({ nxt: r.id.shift(-1, { orderBy: "id" }) })).expect(law.causal())), "E-LAW");
    assert.equal(codeOf(() => lf.expect(law.between("rate_d", 0, 0.25, { minExclusive: true }))), "E-LAW");
    assert.equal(codeOf(() => lf.expect(law.matches("fund_id", "^fund:[a-z0-9_.-]+$"))), "E-LAW");
    assert.equal(codeOf(() => lf.expect(law.between("rate_d", 0, 0.25), { check: true, assume: true })), "E-TYPE");

    // Static proofs via upstream filter / distinct / non-nullable columns pass cleanly without runtime check:
    const proved = lf
      .filter((r: any) => r.id.ge(1).and(r.id.le(10)).and(r.fund_id.matches("^fund:[a-z0-9_.-]+$")))
      .distinct()
      .expect(law.between("id", 1, 10))
      .expect(law.matches("fund_id", "^fund:[a-z0-9_.-]+$"))
      .expect(law.notNull("fund_id"))
      .expect(law.unique("id", "fund_id", "opt_id", "rate_d", "spread"))
      .collect();
    assert.equal(proved.meta.ledger.laws.length, 4);
    assert.ok(proved.meta.ledger.laws.every((l: { verdict: string }) => l.verdict === "proved"));
    assert.deepEqual(proved.meta.ledger.entries, []);

    // { check: true } rejects out-of-range Decimal (103801.6800), inclusive-0 when minExclusive, NaN Float64, and non-matching String:
    assert.equal(codeOf(() => lf.expect(law.between("rate_d", 0, 0.25, { minExclusive: true }), { check: true }).collect()), "E-LAW");
    assert.equal(codeOf(() => lf.filter((r: any) => r.id.ne(2)).expect(law.between("rate_d", 0, 0.25, { minExclusive: true }), { check: true }).collect()), "E-LAW"); // id=4 has 0.0000
    assert.equal(codeOf(() => lf.expect(law.between("spread", 0, 0.25, { minExclusive: true }), { check: true }).collect()), "E-LAW"); // id=3 has NaN
    assert.equal(codeOf(() => lf.expect(law.matches("fund_id", "^fund:[a-z0-9_.-]+$"), { check: true }).collect()), "E-LAW"); // id=3 has bad_code
    assert.equal(codeOf(() => lf.expect(law.notNull("spread"), { check: true }).collect()), "E-LAW"); // id=2 has NULL

    // Filtering out bad rows lets checked laws pass even when Nullable columns hold NULL (NULL is allowed by between/matches!):
    const clean = lf
      .filter((r: any) => r.id.isIn([1, 4]).and(r.fund_id.matches("^fund:[a-z0-9_.-]+$")))
      .filter((r: any) => r.id.eq(1))
      .expect(law.between("rate_d", 0, 0.25, { minExclusive: true }), { check: true })
      .expect(law.between("spread", 0, 0.25, { minExclusive: true }), { check: true })
      .expect(law.matches("opt_id", "^fund:[a-z]+$"), { check: true })
      .expect(law.matches("fund_id", "^fund:[a-z0-9_.-]+$"), { check: true })
      .collect();
    assert.equal(clean.numRows, 1);
    assert.ok(clean.meta.ledger.laws.every((l: { pending?: boolean }) => !l.pending));
    assert.deepEqual(clean.meta.ledger.laws.map((l: { verdict: string }) => l.verdict), ["checked", "checked", "checked", "proved"]);

    // NULL row on Nullable column passes both law.between and law.matches under { check: true }:
    const nullPasses = lf
      .filter((r: any) => r.id.eq(4))
      .assign((r: any) => ({ opt_null: r.opt_id }))
      .expect(law.matches("opt_null", "^never-matches$"), { check: true })
      .expect(law.between("spread", 0, 0.25, { minExclusive: true }), { check: true })
      .collect();
    assert.equal(nullPasses.numRows, 1);

    // { assume: true } records assumed ledger entries without executing row checks:
    const assumed = lf.expect(law.between("rate_d", 0, 0.25, { minExclusive: true }), { assume: true }).collect();
    assert.equal(assumed.numRows, 4);
    assert.equal(assumed.meta.ledger.entries.length, 1);
    assert.equal(assumed.meta.ledger.entries[0]!.verdict, "assumed");
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }
});

test("S15, S16, S27 [fixture]: (#529) toLocal() matches ClickHouse on safe temporal casts across zones/precisions, pre-1970 Date32, NULLs, out-of-range errors, and eager E-CAPABILITY", async () => {
  const tblName = "local_529_casts";
  db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  db.exec(`
    CREATE TABLE default.${tblName} (
      id Int32,
      d Date,
      d32 Date32,
      nd32 Nullable(Date32),
      ts_utc DateTime('UTC'),
      ts_ny DateTime64(3, 'America/New_York'),
      nts_ny Nullable(DateTime64(3, 'America/New_York')),
      ts_p0 DateTime64(0, 'UTC'),
      ts_p6 DateTime64(6, 'Asia/Tokyo'),
      ts_unz DateTime,
      ts64_unz DateTime64(3)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${tblName} VALUES
      (1, '1970-01-01', '1969-12-31', '1900-01-01', '2026-07-01 12:34:56', '2026-03-08 04:30:00.123', '2026-03-07 23:59:59.999', '1970-01-01 00:00:00', '2026-01-01 00:00:00.123456', '2024-02-29 12:00:00', '2024-02-29 12:00:00.500'),
      (2, '2024-02-29', '2107-01-01', NULL,         '1970-01-01 00:00:00', '2026-03-07 23:59:59.999', NULL,                      '2026-06-15 23:59:59', '1969-12-31 23:59:59.123456', '2026-06-01 00:00:00', '2026-06-01 00:00:00.250'),
      (3, '2026-12-31', '2262-01-01', '2026-03-15', '2026-03-08 05:00:00', '1969-12-31 23:59:59.500', '1969-12-31 23:59:59.500', '2026-12-31 23:59:59', '2026-11-01 01:02:03.654321', '2026-12-31 06:07:08', '2026-12-31 06:07:08.999')
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const schema = {
      id: t.Int32,
      d: t.Date,
      d32: t.Date32,
      nd32: t.Nullable(t.Date32),
      ts_utc: t.DateTime("UTC"),
      ts_ny: t.DateTime64(3, "America/New_York"),
      nts_ny: t.Nullable(t.DateTime64(3, "America/New_York")),
      ts_p0: t.DateTime64(0, "UTC"),
      ts_p6: t.DateTime64(6, "Asia/Tokyo"),
      ts_unz: t.DateTime(),
      ts64_unz: t.DateTime64(3),
    };
    const remote = conn.attach(tableRef("default", tblName, schema));
    const base = await remote.sortBy("id").collect();
    const build = (f: typeof remote) =>
      f
        .assign((r) => ({
          d_d32: r.d.cast(t.Date32),
          ts_d32: r.ts_utc.cast(t.Date32),
          tsny_d32: r.ts_ny.cast(t.Date32),
          ntsny_d32: r.nts_ny.cast(t.Date32),
          tsp6_d32: r.ts_p6.cast(t.Date32),
          d_dt_utc: r.d.cast(t.DateTime("UTC")),
          d_dt_ny: r.d.cast(t.DateTime("America/New_York")),
          d_dt64: r.d.cast(t.DateTime64(3, "Asia/Tokyo")),
          d32_dt64: r.d32.cast(t.DateTime64(6, "America/New_York")),
          nd32_dt64: r.nd32.cast(t.DateTime64(3, "UTC")),
          ts_dt64: r.ts_utc.cast(t.DateTime64(3, "America/New_York")),
          tsny_dt64: r.ts_ny.cast(t.DateTime64(6, "UTC")),
          tsp0_dt: r.ts_p0.cast(t.DateTime("America/New_York")),
          nullable_in_range: r.nd32.cast(t.DateTime64(9, "UTC")),
        }))
        .select(
          "id",
          "d_d32",
          "ts_d32",
          "tsny_d32",
          "ntsny_d32",
          "tsp6_d32",
          "d_dt_utc",
          "d_dt_ny",
          "d_dt64",
          "d32_dt64",
          "nd32_dt64",
          "ts_dt64",
          "tsny_dt64",
          "tsp0_dt",
          "nullable_in_range",
        )
        .sortBy("id");
    const srv = await build(remote).collect();
    const loc = (build(toLocal(base) as unknown as typeof remote) as unknown as { collect(): Table }).collect();
    assert.deepEqual(
      loc.columns.map((c) => [c.name, c.typeText]),
      srv.columns.map((c) => [c.name, c.typeText]),
    );
    assert.deepEqual(canonicalRows(loc), canonicalRows(srv));

    // Unzoned DateTime / DateTime64 precision upcasts via fromRows preserve unzoned schema and match ClickHouse values.
    const unzSchema = { id: t.Int32, ts_unz: t.DateTime(), ts64_unz: t.DateTime64(3) };
    const unzSrv = await remote
      .filter((r) => r.id.eq(1))
      .assign((r) => ({
        unz_dt64: r.ts_unz.cast(t.DateTime64(3)),
        unz64_dt64: r.ts64_unz.cast(t.DateTime64(6)),
      }))
      .select("id", "unz_dt64", "unz64_dt64")
      .collect();
    const { fromRows } = await import("../src/io.ts");
    const unzRows = fromRows([{ id: 1, ts_unz: new Date("2024-02-29T12:00:00Z"), ts64_unz: new Date("2024-02-29T12:00:00.500Z") }], { columns: unzSchema });
    const unzLoc = toLocal(unzRows)
      .assign((r) => ({
        unz_dt64: r.ts_unz.cast(t.DateTime64(3)),
        unz64_dt64: r.ts64_unz.cast(t.DateTime64(6)),
      }))
      .select("id", "unz_dt64", "unz64_dt64")
      .collect();
    assert.deepEqual(
      unzLoc.columns.map((c) => [c.name, c.typeText]),
      [
        ["id", "Int32"],
        ["unz_dt64", "DateTime64(3)"],
        ["unz64_dt64", "DateTime64(6)"],
      ],
    );
    assert.deepEqual(canonicalRows(unzLoc), canonicalRows(unzSrv));

    // Empty Nullable table returns 0 rows cleanly on allowed temporal casts, while refused temporal casts fail eagerly with E-CAPABILITY.
    const emptyBase = await remote.filter((r) => r.id.lt(0)).collect();
    const emptyLoc = toLocal(emptyBase) as unknown as typeof remote;
    for (const bad of [
      (r: any) => r.d32.cast(t.Date),
      (r: any) => r.ts_unz.cast(t.Date32),
      (r: any) => r.d.cast(t.DateTime()),
      (r: any) => r.ts_ny.cast(t.DateTime("UTC")),
      (r: any) => r.ts_p6.cast(t.DateTime64(3, "UTC")),
    ]) {
      assert.equal(codeOf(() => emptyLoc.assign((r) => ({ x: bad(r) }))), "E-CAPABILITY");
      assert.equal(codeOf(() => emptyLoc.filter((r) => bad(r).notNull())), "E-CAPABILITY");
      assert.equal(codeOf(() => emptyLoc.sortBy((r) => bad(r))), "E-CAPABILITY");
      assert.equal(codeOf(() => emptyLoc.agg((r) => ({ c: bad(r).count() }))), "E-CAPABILITY");
    }

    // Out-of-range Date -> DateTime (both eastern UTC+ below 1970 and above 2106) and Date32 -> DateTime64(9) throw in both engines.
    const oorTable = `local_529_oor`;
    db.exec(`DROP TABLE IF EXISTS default.${oorTable}`);
    db.exec(`CREATE TABLE default.${oorTable} (d Date, d_early Date, d32 Date32, nd32 Nullable(Date32)) ENGINE = Memory`);
    db.exec(`INSERT INTO default.${oorTable} VALUES ('2140-01-01', '1970-01-01', '2290-01-01', '2290-01-01')`);
    try {
      const oorRemote = conn.attach(tableRef("default", oorTable, { d: t.Date, d_early: t.Date, d32: t.Date32, nd32: t.Nullable(t.Date32) }));
      const oorLocal = toLocal(await oorRemote.collect()) as unknown as typeof oorRemote;
      await assert.rejects(oorRemote.assign((r) => ({ x: r.d.cast(t.DateTime("UTC")) })).select("x").collect());
      assert.equal(codeOf(() => oorLocal.assign((r) => ({ x: r.d.cast(t.DateTime("UTC")) })).select("x").collect()), "E-TYPE");
      await assert.rejects(oorRemote.assign((r) => ({ x: r.d_early.cast(t.DateTime("Asia/Tokyo")) })).select("x").collect());
      assert.equal(codeOf(() => oorLocal.assign((r) => ({ x: r.d_early.cast(t.DateTime("Asia/Tokyo")) })).select("x").collect()), "E-TYPE");
      await assert.rejects(oorRemote.assign((r) => ({ x: r.d32.cast(t.DateTime64(9, "UTC")) })).select("x").collect());
      assert.equal(codeOf(() => oorLocal.assign((r) => ({ x: r.d32.cast(t.DateTime64(9, "UTC")) })).select("x").collect()), "E-TYPE");
      await assert.rejects(oorRemote.assign((r) => ({ x: r.nd32.cast(t.DateTime64(9, "UTC")) })).select("x").collect());
      assert.equal(codeOf(() => oorLocal.assign((r) => ({ x: r.nd32.cast(t.DateTime64(9, "UTC")) })).select("x").collect()), "E-TYPE");
    } finally {
      db.exec(`DROP TABLE IF EXISTS default.${oorTable}`);
    }
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }
});

test("S15, S16, S25 [fixture]: (#529) toLocal() matches ClickHouse for startOfWeek/Month/Year, endOfQuarter/Year, addYears/Weeks, { tz } shifts, and calendar dt.diff", async () => {
  const tblName = "local_529_cal";
  db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  db.exec(`
    CREATE TABLE default.${tblName} (
      id Int32,
      d Date,
      d32 Date32,
      nd32 Nullable(Date32),
      ts_ny DateTime64(3, 'America/New_York'),
      nts_utc Nullable(DateTime64(3, 'UTC')),
      ts_unz DateTime,
      ts64_unz DateTime64(3),
      n Int32,
      nn Nullable(Int32)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${tblName} VALUES
      (1, '1970-01-01', '1969-12-31', '2024-02-29', '2026-03-08 01:30:00.000', '2026-12-31 23:30:00.000', '2026-01-31 12:00:00', '2026-01-01 00:00:00.250', 1, -1),
      (2, '2149-06-06', '2026-04-30', NULL,         '2026-11-01 01:30:00.500', NULL,                      '2024-02-29 23:59:59', '2026-06-30 15:00:00.750', -2, NULL),
      (3, '2026-03-31', '2200-01-15', '1900-01-01', '1969-12-31 23:00:00.000', '2026-01-01 00:00:00.000', '2026-07-15 04:00:00', '2026-07-15 04:00:00.000', 0, 2)
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const schema = {
      id: t.Int32,
      d: t.Date,
      d32: t.Date32,
      nd32: t.Nullable(t.Date32),
      ts_ny: t.DateTime64(3, "America/New_York"),
      nts_utc: t.Nullable(t.DateTime64(3, "UTC")),
      ts_unz: t.DateTime(),
      ts64_unz: t.DateTime64(3),
      n: t.Int32,
      nn: t.Nullable(t.Int32),
    };
    const remote = conn.attach(tableRef("default", tblName, schema));
    const base = await remote.sortBy("id").collect();
    const build = (f: typeof remote) =>
      f
        .filter((r) => r.d32.endOfQuarter().ge(lit("1969-12-31", t.Date32)))
        .assign((r) => ({
          sow_d: r.d.startOfWeek(),
          sow_d32: r.d32.startOfWeek(),
          sow_nd32: r.nd32.startOfWeek(),
          sow_ny: r.ts_ny.startOfWeek(),
          sow_utc: r.ts_ny.startOfWeek({ tz: "UTC" }),
          sow_unz: r.ts_unz.startOfWeek({ tz: "Asia/Tokyo" }),
          som_d: r.d.startOfMonth(),
          som_d32: r.d32.startOfMonth(),
          som_ny: r.ts_ny.startOfMonth(),
          som_nts: r.nts_utc.startOfMonth({ tz: "America/New_York" }),
          soy_d: r.d.startOfYear(),
          soy_d32: r.d32.startOfYear(),
          soy_ny: r.ts_ny.startOfYear(),
          soy_tok: r.nts_utc.startOfYear({ tz: "Asia/Tokyo" }),
          eoq_d: r.d.endOfQuarter(),
          eoq_d32: r.d32.endOfQuarter(),
          eoq_ny: r.ts_ny.endOfQuarter({ tz: "UTC" }),
          eoy_d: r.d.endOfYear(),
          eoy_d32: r.d32.endOfYear(),
          eoy_ny: r.ts_ny.endOfYear({ tz: "America/New_York" }),
          am_unz: r.ts_unz.addMonths(1, { tz: "America/New_York" }),
          ad_unz: r.ts64_unz.addDays(r.n, { tz: "Asia/Tokyo" }),
          am_ovr: r.ts_ny.addMonths(1, { tz: "UTC" }),
          ad_dst: r.ts_ny.addDays(1, { tz: "America/New_York" }),
          ay_d: r.d.addYears(-1),
          ay_nd32: r.nd32.addYears(r.nn),
          ay_ny: r.ts_ny.addYears(1),
          ay_unz: r.ts_unz.addYears(1, { tz: "UTC" }),
          aw_d: r.d.addWeeks(-1),
          aw_d32: r.d32.addWeeks(r.n),
          aw_ny: r.ts_ny.addWeeks(2, { tz: "UTC" }),
          aw_unz: r.ts64_unz.addWeeks(r.nn, { tz: "America/New_York" }),
          diff_d_mo: r.d.dt.diff(r.d32, "mo"),
          diff_d_q: r.d.dt.diff(r.nd32, "q"),
          diff_d_y: r.d32.dt.diff(r.d, "y"),
          diff_ts_mo: r.ts_ny.dt.diff(r.nts_utc, "mo", { tz: "America/New_York" }),
          diff_ts_q: r.nts_utc.dt.diff(r.ts_ny, "q", { tz: "UTC" }),
          diff_unz_y: r.ts_unz.dt.diff(r.ts64_unz, "y", { tz: "Asia/Tokyo" }),
        }))
        .select(
          "id",
          "sow_d",
          "sow_d32",
          "sow_nd32",
          "sow_ny",
          "sow_utc",
          "sow_unz",
          "som_d",
          "som_d32",
          "som_ny",
          "som_nts",
          "soy_d",
          "soy_d32",
          "soy_ny",
          "soy_tok",
          "eoq_d",
          "eoq_d32",
          "eoq_ny",
          "eoy_d",
          "eoy_d32",
          "eoy_ny",
          "am_unz",
          "ad_unz",
          "am_ovr",
          "ad_dst",
          "ay_d",
          "ay_nd32",
          "ay_ny",
          "ay_unz",
          "aw_d",
          "aw_d32",
          "aw_ny",
          "aw_unz",
          "diff_d_mo",
          "diff_d_q",
          "diff_d_y",
          "diff_ts_mo",
          "diff_ts_q",
          "diff_unz_y",
        )
        .sortBy("id");
    const srv = await build(remote).collect();
    const loc = (build(toLocal(base) as unknown as typeof remote) as unknown as { collect(): Table }).collect();
    assert.deepEqual(
      loc.columns.map((c) => [c.name, c.typeText]),
      srv.columns.map((c) => [c.name, c.typeText]),
    );
    assert.deepEqual(canonicalRows(loc), canonicalRows(srv));
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }
});







test("§5.7, S15, A18 [fixture]: toLocal() temporal precision-widening cast() matches ClickHouse across Date, DateTime, DateTime64, Nullable, and Array.map (#525)", async () => {
  const tblName = "local_tcast_525";
  db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  db.exec(`
    CREATE TABLE default.${tblName} (
      id UInt8,
      d Date,
      dt DateTime('UTC'),
      dt3 Nullable(DateTime64(3, 'UTC')),
      arr Array(Nullable(DateTime('UTC')))
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${tblName} VALUES
      (1, '2026-01-15', '2026-01-15 10:20:30', '2026-01-15 10:20:30.456', ['2026-01-15 10:00:00', NULL]),
      (2, '2026-02-01', '2026-02-01 00:00:00', NULL, ['2026-02-01 01:02:03'])
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["default"] });
  try {
    const srv = (conn.db as any).default[tblName];
    const buildCast = (f: any) =>
      f
        .assign((r: any) => ({
          d32: r.d.cast(t.Date32),
          dt3_from_dt: r.dt.cast(t.Nullable(t.DateTime64(3, "UTC"))),
          dt6_from_3: r.dt3.cast(t.DateTime64(6, "UTC")),
          arr6: r.arr.arr.map((x: any) => x.cast(t.DateTime64(3, "UTC"))),
        }))
        .select("id", "d32", "dt3_from_dt", "dt6_from_3", "arr6")
        .sortBy("id");
    const srvTbl = await buildCast(srv).collect();
    const rawTbl = await srv.collect();
    const locTbl = buildCast(toLocal(rawTbl)).collect();

    const fmt = (tbl: any) =>
      [...tbl.rows()].map((row: any) => ({
        id: row["id"],
        d32: row["d32"]?.toISOString() ?? null,
        dt3_from_dt: row["dt3_from_dt"]?.toISOString() ?? null,
        dt6_from_3: row["dt6_from_3"]?.toISOString() ?? null,
        arr6: (row["arr6"] as readonly any[]).map((v) => v?.toISOString() ?? null),
      }));
    assert.deepEqual(fmt(locTbl), fmt(srvTbl));
    assert.equal(locTbl.columns.find((c: { name: string }) => c.name === "dt6_from_3")!.typeText, "Nullable(DateTime64(6, 'UTC'))");
    assert.equal(locTbl.columns.find((c: { name: string }) => c.name === "dt3_from_dt")!.typeText, "Nullable(DateTime64(3, 'UTC'))");
    assert.equal(locTbl.columns.find((c: { name: string }) => c.name === "arr6")!.typeText, "Array(Nullable(DateTime64(3, 'UTC')))");
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }
});

test("L1, L10, L12 [fixture]: LocalFrame.one(), maybeOne(), and scalar({ strict }) enforce exact row cardinality (#534)", async () => {
  const { fromRows } = await import("../src/io.ts");
  const emptyTbl = fromRows([] as { v: number | null; label: string }[], {
    columns: { v: t.Nullable(t.UInt32), label: t.String },
  });
  const emptyLf = toLocal(emptyTbl);
  assert.throws(() => emptyLf.one(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  assert.equal(emptyLf.maybeOne(), undefined);
  assert.throws(() => emptyLf.scalar("v", { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  assert.equal(emptyLf.select("v").scalar(), null);

  const nullOneLf = toLocal(
    fromRows([{ v: null, label: "only" }], {
      columns: { v: t.Nullable(t.UInt32), label: t.String },
    }),
  );
  assert.deepEqual(nullOneLf.one(), { v: null, label: "only" });
  assert.deepEqual(nullOneLf.maybeOne(), { v: null, label: "only" });
  // strict: true distinguishes row-0 NULL from an empty result set.
  assert.equal(nullOneLf.scalar("v", { strict: true }), null);
  assert.equal(nullOneLf.select("v").scalar(undefined, { strict: true }), null);
  assert.equal(nullOneLf.scalar("label", { strict: true }), "only");
  assert.throws(() => nullOneLf.scalar(undefined, { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  const multiLf = toLocal(
    fromRows([{ v: 1 }, { v: 2 }], {
      columns: { v: t.Nullable(t.UInt32) },
    }),
  );
  assert.throws(() => multiLf.one(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  assert.throws(() => multiLf.maybeOne(), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  assert.throws(() => multiLf.scalar("v", { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  assert.throws(() => multiLf.scalar(undefined, { strict: true }), (e: unknown) => e instanceof ChdfError && e.code === "E-LAW");
  // Default scalar() remains backward compatible on >1 rows (reads row 0).
  assert.equal(multiLf.scalar("v"), 1);
  // Filtered down to 1 row succeeds!
  assert.deepEqual(multiLf.filter((r) => r.v.eq(2)).one(), { v: 2 });
  assert.deepEqual(multiLf.filter((r) => r.v.eq(99)).maybeOne(), undefined);
});

function assertCloseTables(remoteTbl: Table, localTbl: Table, label: string, floatTol = 1e-11): void {
  assert.deepEqual(
    localTbl.columns.map((c) => c.name),
    remoteTbl.columns.map((c) => c.name),
    `${label}: column names mismatch`,
  );
  assert.equal(localTbl.numRows, remoteTbl.numRows, `${label}: row count mismatch (${localTbl.numRows} vs ${remoteTbl.numRows})`);
  for (let r = 0; r < remoteTbl.numRows; r++) {
    for (const col of remoteTbl.columns) {
      const rv = remoteTbl.col(col.name).get(r);
      const lv = localTbl.col(col.name).get(r);
      if (rv === null || lv === null) {
        assert.equal(lv, rv, `${label} row ${r} col ${col.name}: NULL mismatch`);
      } else if (typeof rv === "number" && typeof lv === "number") {
        if (Number.isNaN(rv)) assert.ok(Number.isNaN(lv), `${label} row ${r} col ${col.name}: expected NaN, got ${lv}`);
        else if (!Number.isFinite(rv)) assert.equal(lv, rv, `${label} row ${r} col ${col.name}`);
        else assert.ok(Math.abs(lv - rv) <= floatTol * Math.max(1, Math.abs(rv)), `${label} row ${r} col ${col.name}: ${lv} vs ${rv}`);
      } else if (typeof (rv as { toISOString?: () => string }).toISOString === "function") {
        assert.equal(
          (lv as { toISOString?: () => string }).toISOString?.(),
          (rv as { toISOString: () => string }).toISOString(),
          `${label} row ${r} col ${col.name}: temporal mismatch`,
        );
      } else if (typeof (rv as { unscaled?: bigint }).unscaled === "bigint") {
        assert.equal(String(lv), String(rv), `${label} row ${r} col ${col.name}: Decimal mismatch`);
      } else {
        assert.equal(lv, rv, `${label} row ${r} col ${col.name}`);
      }
    }
  }
}

test("S18, L9 [fixture]: toLocal() executes ewm() (rows & time halflife across agg, groupBy, over, cum, roll, nulls, ties, desc, errors) identically to ClickHouse", async () => {
  db.exec("DROP TABLE IF EXISTS default.local_ewm_t");
  db.exec(`
    CREATE TABLE default.local_ewm_t (
      id Int32,
      grp String,
      ts DateTime64(3, 'UTC'),
      dt Date,
      px Nullable(Float64),
      dec Nullable(Decimal(18, 4))
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.local_ewm_t VALUES
      (1, 'g1', '2026-01-01 00:00:00.000', '2026-01-01', 10.0, '10.0000'),
      (2, 'g1', '2026-01-01 00:30:00.000', '2026-01-01', NULL, NULL),
      (3, 'g1', '2026-01-01 01:00:00.000', '2026-01-01', 20.0, '20.0000'),
      (4, 'g1', '2026-01-01 01:00:00.000', '2026-01-01', 30.0, '30.0000'),
      (5, 'g1', '2026-01-01 03:00:00.000', '2026-01-01', 40.0, '40.0000'),
      (6, 'g2', '2026-01-01 00:00:00.000', '2026-01-01', 55.0, '55.0000'),
      (7, 'g3', '2026-01-01 00:00:00.000', '2026-01-01', NULL, NULL)
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const ref = tableRef("default", "local_ewm_t", {
      id: t.Int32,
      grp: t.String,
      ts: t.DateTime64(3, "UTC"),
      dt: t.Date,
      px: t.Nullable(t.Float64),
      dec: t.Nullable(t.Decimal(18, 4)),
    }).expect(law.unique("id"), { assume: true });
    const remote = conn.attach(ref);
    const local = toLocal(await remote.collect());

    const runGb = (f: typeof remote | typeof local) =>
      (f as typeof remote)
        .groupBy("grp")
        .agg((r) => ({
          e_rows: r.px.ewm({ halflife: { rows: 2 }, orderBy: ["ts", "id"] }),
          e_time: r.px.ewm({ halflife: "1h", orderBy: ["ts", "id"] }),
          e_dec: r.dec.ewm({ halflife: { rows: 2 }, orderBy: [desc("ts"), asc("id")] }),
          e_where: r.px.ewm({ halflife: { rows: 2 }, orderBy: ["ts", "id"] }).where(r.id.gt(1)),
        }))
        .sortBy("grp");
    assertCloseTables(await runGb(remote).collect(), runGb(local).collect() as unknown as Table, "ewm groupBy");

    const runAll = (f: typeof remote | typeof local) =>
      (f as typeof remote).agg((r) => ({
        e_rows: r.px.ewm({ halflife: { rows: 3 }, orderBy: ["ts", "id"] }),
        e_time: r.px.ewm({ halflife: "1h", orderBy: ["ts", "id"] }),
      }));
    assertCloseTables(await runAll(remote).collect(), runAll(local).collect() as unknown as Table, "ewm whole-frame");

    const runWins = (f: typeof remote | typeof local) =>
      (f as typeof remote)
        .assign((r) => ({
          e_over: r.px.ewm({ halflife: "1h", orderBy: ["ts", "id"] }).over({ by: "grp" }),
          e_cum: r.px.ewm({ halflife: { rows: 2 }, orderBy: ["ts", "id"] }).cum({ by: "grp", orderBy: ["ts", "id"] }),
          e_roll: r.px.ewm({ halflife: "30m", orderBy: ["ts", "id"] }).roll({ window: "2h", on: "ts", by: "grp" }),
          e_roll_rows: r.px.ewm({ halflife: { rows: 2 }, orderBy: ["ts", "id"] }).roll({ rows: 3, by: "grp", orderBy: ["ts", "id"] }),
        }))
        .select("id", "e_over", "e_cum", "e_roll", "e_roll_rows")
        .sortBy("id");
    assertCloseTables(await runWins(remote).collect(), runWins(local).collect() as unknown as Table, "ewm over/cum/roll");

    assert.equal(codeOf(() => local.agg((r) => ({ bad: r.px.ewm({ halflife: { rows: 2 } } as never) }))), "E-ORDER");
    assert.equal(codeOf(() => local.agg((r) => ({ bad: r.px.ewm({ halflife: "1d", orderBy: "dt" } as never) }))), "E-CAPABILITY");
    assert.equal(codeOf(() => local.agg((r) => ({ bad: r.px.ewm({ halflife: "1h", orderBy: "id" } as never) }))), "E-TYPE");
    assert.equal(codeOf(() => local.agg((r) => ({ bad: (r.grp as never as { ewm(o: unknown): never }).ewm({ halflife: { rows: 2 }, orderBy: "id" }) }))), "E-TYPE");
  } finally {
    await conn.disconnect();
    db.exec("DROP TABLE IF EXISTS default.local_ewm_t");
  }
});

test("§5.7, L2, L9 [fixture]: toLocal() supports computed select() (callback + record + swap + window) and computed groupBy() + { dropNull } identically to ClickHouse", async () => {
  db.exec("DROP TABLE IF EXISTS default.local_comp_sg");
  db.exec(`
    CREATE TABLE default.local_comp_sg (
      id Int32,
      grp String,
      ts DateTime64(3, 'UTC'),
      a Int32,
      b Float64
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.local_comp_sg VALUES
      (1, 'alpha', '2026-01-01 01:00:00.000', 10, 1.5),
      (2, 'alpha', '2026-01-01 12:00:00.000', 20, 2.5),
      (3, 'beta',  '2026-01-02 05:00:00.000', 30, 3.5),
      (4, 'beta',  '2026-01-02 22:00:00.000', 40, 4.5)
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const ref = tableRef("default", "local_comp_sg", {
      id: t.Int32,
      grp: t.String,
      ts: t.DateTime64(3, "UTC"),
      a: t.Int32,
      b: t.Float64,
    }).expect(law.unique("id"), { assume: true });
    const remote = conn.attach(ref);
    const local = toLocal(await remote.collect());

    const runSelectCb = (f: typeof remote | typeof local) =>
      (f as typeof remote)
        .select((r) => ({
          b: r.a.add(100),
          a: r.b.mul(2),
          up: r.grp.str.upper(),
          rn: rowNumber({ orderBy: ["ts", "id"] }).over({ by: "grp" }),
        }))
        .sortBy("up", "rn");
    assert.deepEqual(canonicalRows(runSelectCb(local).collect() as unknown as Table), canonicalRows(await runSelectCb(remote).collect()));

    const runSelectRec = (f: typeof remote | typeof local) =>
      (f as typeof remote)
        .select({ ticker: "grp", orig_id: "id", tag: lit("k", t.String) })
        .sortBy("orig_id");
    assert.deepEqual(canonicalRows(runSelectRec(local).collect() as unknown as Table), canonicalRows(await runSelectRec(remote).collect()));

    const runGb = (dropNull: boolean) => (f: typeof remote | typeof local) =>
      (f as typeof remote)
        .groupBy(
          (r) => ({
            day: r.ts.dt.floor("1d"),
            opt_grp: when([[r.id.mod(2).eq(0), r.grp]], null),
          }),
          { dropNull },
        )
        .agg((r) => ({ n: count(), sum_a: r.a.sum(), sum_b: r.b.sum() }))
        .sortBy("day", { by: "opt_grp", nulls: "last" });
    assert.deepEqual(canonicalRows(runGb(true)(local).collect() as unknown as Table), canonicalRows(await runGb(true)(remote).collect()));
    assert.deepEqual(canonicalRows(runGb(false)(local).collect() as unknown as Table), canonicalRows(await runGb(false)(remote).collect()));
  } finally {
    await conn.disconnect();
    db.exec("DROP TABLE IF EXISTS default.local_comp_sg");
  }
});

test("S16, L9 [fixture]: toLocal() resample() matches ClickHouse across sub-day & calendar steps, tz, label, and all fill modes (none, locf, zero, linear, stalenessCap)", async () => {
  db.exec("DROP TABLE IF EXISTS default.local_res_ts");
  db.exec("DROP TABLE IF EXISTS default.local_res_d");
  db.exec(`
    CREATE TABLE default.local_res_ts (
      sym String,
      ts DateTime64(3, 'UTC'),
      px Float64,
      qty Int32
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.local_res_ts VALUES
      ('A', '2026-01-01 00:10:00.000', 10.0, 1),
      ('A', '2026-01-01 00:40:00.000', 20.0, 2),
      ('A', '2026-01-01 03:15:00.000', 50.0, 4),
      ('B', '2026-01-01 01:05:00.000', 100.0, 5),
      ('B', '2026-01-01 03:55:00.000', 130.0, 7)
  `);
  db.exec(`CREATE TABLE default.local_res_d (sym String, d Date, px Float64) ENGINE = Memory`);
  db.exec(`
    INSERT INTO default.local_res_d VALUES
      ('A', '2026-01-05', 10.0),
      ('A', '2026-03-10', 30.0)
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const tsRef = tableRef("default", "local_res_ts", {
      sym: t.String,
      ts: t.DateTime64(3, "UTC"),
      px: t.Float64,
      qty: t.Int32,
    }).expect(law.unique("sym", "ts"), { assume: true });
    const dRef = tableRef("default", "local_res_d", { sym: t.String, d: t.Date, px: t.Float64 });
    const remoteTs = conn.attach(tsRef);
    const localTs = toLocal(await remoteTs.collect());
    const remoteD = conn.attach(dRef);
    const localD = toLocal(await remoteD.collect());

    const fills: readonly NonNullable<Parameters<typeof tsRef.resample>[1]>["fill"][] = [
      "none",
      "locf",
      "zero",
      "linear",
      { policy: "locf", stalenessCap: "2h" },
      { policy: "linear", stalenessCap: "2h" },
    ];
    for (const label of ["left", "right"] as const) {
      for (const fill of fills) {
        const run = (f: typeof remoteTs | typeof localTs) =>
          (f as typeof remoteTs)
            .resample("1h", { on: "ts", by: ["sym"], label, fill })
            .agg((r) => ({ last_px: r.px.last({ orderBy: "ts" }), sum_qty: r.qty.sum() }))
            .sortBy("sym", "ts");
        assertCloseTables(await run(remoteTs).collect(), run(localTs).collect() as unknown as Table, `resample 1h ${label} ${JSON.stringify(fill)}`);
      }
    }

    const runTz = (f: typeof remoteTs | typeof localTs) =>
      (f as typeof remoteTs)
        .resample("1d", { on: "ts", by: ["sym"], tz: "America/New_York", label: "left", fill: "locf" })
        .agg((r) => ({ max_px: r.px.max() }))
        .sortBy("sym", "ts");
    assertCloseTables(await runTz(remoteTs).collect(), runTz(localTs).collect() as unknown as Table, "resample 1d NY tz locf");

    const runCal = (f: typeof remoteD | typeof localD) =>
      (f as typeof remoteD)
        .resample("1mo", { on: "d", by: ["sym"], tz: "UTC", label: "right", fill: "locf" })
        .agg((r) => ({ min_px: r.px.min() }))
        .sortBy("sym", "d");
    assertCloseTables(await runCal(remoteD).collect(), runCal(localD).collect() as unknown as Table, "resample 1mo Date locf");
  } finally {
    await conn.disconnect();
    db.exec("DROP TABLE IF EXISTS default.local_res_ts");
    db.exec("DROP TABLE IF EXISTS default.local_res_d");
  }
});

test("S3, L9 [fixture]: toLocal() nanToNull(), distinctValues(), valueCounts(), and join/leftJoin({ where }) (§5.7) match ClickHouse cell-for-cell", async () => {
  db.exec("DROP TABLE IF EXISTS default.local_misc_l");
  db.exec("DROP TABLE IF EXISTS default.local_misc_r");
  db.exec(`
    CREATE TABLE default.local_misc_l (
      id Int32,
      k String,
      tag Nullable(String),
      kind Enum8('eq' = 1, 'fi' = 2),
      f64 Float64,
      f32 Nullable(Float32)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.local_misc_l VALUES
      (1, 'k1', 'Alpha',   'eq', 1.5,   2.5),
      (2, 'k1', 'alpha_2', 'fi', nan,   3.5),
      (3, 'k2', 'Beta',    'eq', 4.5,   nan),
      (4, 'k3', NULL,      'fi', -inf,  NULL)
  `);
  db.exec(`
    CREATE TABLE default.local_misc_r (
      rk String,
      min_px Float64,
      active Bool
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.local_misc_r VALUES
      ('k1', 1.0, true),
      ('k1', 5.0, true),
      ('k2', 4.0, false)
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const lRef = tableRef("default", "local_misc_l", {
      id: t.Int32,
      k: t.String,
      tag: t.Nullable(t.String),
      kind: t.Enum("eq", "fi"),
      f64: t.Float64,
      f32: t.Nullable(t.Float32),
    });
    const rRef = tableRef("default", "local_misc_r", {
      rk: t.String,
      min_px: t.Float64,
      active: t.Bool,
    });
    const remL = conn.attach(lRef);
    const locL = toLocal(await remL.collect());
    const rTbl = await conn.attach(rRef).collect();

    assert.deepEqual(
      canonicalRows(locL.nanToNull().sortBy("id").collect()),
      canonicalRows(await remL.nanToNull().sortBy("id").collect()),
    );
    assert.deepEqual(
      canonicalRows(locL.select("id", "k").nanToNull().sortBy("id").collect()),
      canonicalRows(await remL.select("id", "k").nanToNull().sortBy("id").collect()),
    );

    assert.deepEqual(
      canonicalRows(locL.distinctValues("tag", { dropNull: true }).collect()),
      canonicalRows(await remL.distinctValues("tag", { dropNull: true }).collect()),
    );
    assert.deepEqual(
      canonicalRows(locL.distinctValues("tag", { search: "alp", ignoreCase: true }).collect()),
      canonicalRows(await remL.distinctValues("tag", { search: "alp", ignoreCase: true }).collect()),
    );
    assert.deepEqual(
      canonicalRows(locL.distinctValues("kind").collect()),
      canonicalRows(await remL.distinctValues("kind").collect()),
    );

    assert.deepEqual(
      canonicalRows(locL.valueCounts("tag", { order: "count", dropNull: true }).collect()),
      canonicalRows(await remL.valueCounts("tag", { order: "count", dropNull: true }).collect()),
    );
    assert.deepEqual(
      canonicalRows(locL.valueCounts("tag", { order: "value", dropNull: false, search: "a", ignoreCase: true }).collect()),
      canonicalRows(await remL.valueCounts("tag", { order: "value", dropNull: false, search: "a", ignoreCase: true }).collect()),
    );

    for (const how of ["inner", "left", "full"] as const) {
      const chJ = remL
        .join(rRef, {
          on: { k: "rk" },
          how,
          where: (l, r) => l.f64.gt(r.min_px),
          expect: "m:m",
        })
        .sortBy("id", { by: "min_px", nulls: "last" });
      const locJ = locL
        .join(rTbl, {
          on: { k: "rk" },
          how,
          where: (l, r) => l.f64.gt(r.min_px),
        })
        .sortBy("id", { by: "min_px", nulls: "last" });
      assert.deepEqual(canonicalRows(locJ.collect()), canonicalRows(await chJ.collect()), `join ${how} with where`);
    }
    for (const how of ["semi", "anti"] as const) {
      const chJ = remL
        .join(rRef, {
          on: { k: "rk" },
          how,
          where: (l, r) => l.f64.gt(r.min_px),
          expect: "m:m",
        })
        .sortBy("id");
      const locJ = locL
        .join(rTbl, {
          on: { k: "rk" },
          how,
          where: (l, r) => l.f64.gt(r.min_px),
        })
        .sortBy("id");
      assert.deepEqual(canonicalRows(locJ.collect()), canonicalRows(await chJ.collect()), `join ${how} with where`);
    }

    const chLj = remL
      .leftJoin(rRef, { on: { k: "rk" }, where: (l, r) => r.active.and(l.id.ge(1)), expect: "m:m" })
      .sortBy("id", { by: "min_px", nulls: "last" });
    const locLj = locL
      .leftJoin(rTbl, { on: { k: "rk" }, where: (l, r) => r.active.and(l.id.ge(1)) })
      .sortBy("id", { by: "min_px", nulls: "last" });
    assert.deepEqual(canonicalRows(locLj.collect()), canonicalRows(await chLj.collect()), "leftJoin with where");
  } finally {
    await conn.disconnect();
    db.exec("DROP TABLE IF EXISTS default.local_misc_l");
    db.exec("DROP TABLE IF EXISTS default.local_misc_r");
  }
});

test("L9, L10 [fixture]: toLocal() evaluates last() and relativeTime (ago/now/recordedAt cutoff) via explicit { now }, preserves L10 purity, and throws E-PARAM when omitted", async () => {
  const { fromRows } = await import("../src/io.ts");
  db.exec("DROP TABLE IF EXISTS default.local_rel_l");
  db.exec("DROP TABLE IF EXISTS default.local_rel_r");
  db.exec(`
    CREATE TABLE default.local_rel_l (
      id Int32,
      sym String,
      ts DateTime64(3, 'UTC'),
      d Date
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.local_rel_l VALUES
      (1, 'A', '2026-01-10 08:30:00.000', '2026-01-08'),
      (2, 'A', '2026-01-10 10:00:00.000', '2026-01-09'),
      (3, 'A', '2026-01-10 11:30:00.000', '2026-01-10')
  `);
  db.exec(`
    CREATE TABLE default.local_rel_r (
      sym String,
      ts DateTime64(3, 'UTC'),
      r_rec DateTime64(3, 'UTC'),
      seq Int32,
      val Float64
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.local_rel_r VALUES
      ('A', '2026-01-10 08:00:00.000', '2026-01-10 08:30:00.000', 1, 10.0),
      ('A', '2026-01-10 09:00:00.000', '2026-01-10 11:30:00.000', 2, 20.0)
  `);

  const NOW_A = "2026-01-10T12:00:00Z";
  const NOW_B = "2026-01-10T10:30:00Z";
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const lRef = tableRef("default", "local_rel_l", { id: t.Int32, sym: t.String, ts: t.DateTime64(3, "UTC"), d: t.Date });
    const rRef = tableRef("default", "local_rel_r", { sym: t.String, ts: t.DateTime64(3, "UTC"), r_rec: t.DateTime64(3, "UTC"), seq: t.Int32, val: t.Float64 });
    const [lTbl, rTbl] = await Promise.all([conn.attach(lRef).collect(), conn.attach(rRef).collect()]);

    // 1. Compare last(), ago()/now(), and relative recordedAt cutoff against ClickHouse sql({ now })
    const chLastTs = db.run(lRef.last("2h", { on: "ts" }).sortBy("id"), {}, {}, {}, NOW_A);
    const locLastTs = toLocal(lTbl).last("2h", { on: "ts", now: NOW_A }).sortBy("id").collect();
    assert.deepEqual(locLastTs.col("id").toFloat64Array(), Float64Array.from(chLastTs.map((r) => Number(r["id"]))));

    const chLastDate = db.run(lRef.last("1d", { on: "d", tz: "UTC" }).sortBy("id"), {}, {}, {}, NOW_A);
    const locLastDate = toLocal(lTbl, { now: NOW_A }).last("1d", { on: "d", tz: "UTC" }).sortBy("id").collect();
    assert.deepEqual(locLastDate.col("id").toFloat64Array(), Float64Array.from(chLastDate.map((r) => Number(r["id"]))));

    const chRelExpr = db.run(
      lRef.filter((r) => r.ts.ge(ago("2h")).and(r.ts.le(now()))).assign(() => ({ snapshot_ts: now() })).sortBy("id"),
      {},
      {},
      {},
      NOW_A,
    );
    const locRelExpr = toLocal(lTbl)
      .filter((r) => r.ts.ge(ago("2h")).and(r.ts.le(now())))
      .assign(() => ({ snapshot_ts: now() }))
      .sortBy("id")
      .collect({ now: NOW_A });
    assert.equal(locRelExpr.numRows, chRelExpr.length);
    assert.deepEqual(locRelExpr.col("id").toFloat64Array(), Float64Array.from(chRelExpr.map((r) => Number(r["id"]))));
    assert.equal(locRelExpr.col("snapshot_ts").get(0)?.toString(), "2026-01-10T12:00:00.000000000Z");

    const chAsof = db.run(
      lRef.asofJoin(rRef, {
        on: "sym",
        time: ["ts", "ts"],
        tieBreak: "seq",
        recordedAt: { right: "r_rec", cutoff: ago("1h") },
      }).select("id", "val").sortBy("id"),
      {},
      {},
      {},
      NOW_A,
    );
    const locAsof = toLocal(lTbl, { now: NOW_A })
      .asofJoin(rTbl, {
        on: "sym",
        time: ["ts", "ts"],
        tieBreak: "seq",
        recordedAt: { right: "r_rec", cutoff: ago("1h") },
      })
      .select("id", "val")
      .sortBy("id")
      .collect();
    assert.deepEqual(
      Array.from({ length: locAsof.numRows }, (_, i) => locAsof.col("val").get(i)),
      chAsof.map((r) => (r["val"] === null ? null : Number(r["val"]))),
    );

    // 2. Precedence: terminal { now } overrides last({ now }) & toLocal({ now }); last({ now }) overrides toLocal({ now })
    assert.deepEqual(
      toLocal(lTbl, { now: NOW_A }).last("2h", { on: "ts", now: NOW_B }).sortBy("id").collect().col("id").toFloat64Array(),
      new Float64Array([1, 2]),
    );
    assert.deepEqual(
      toLocal(lTbl, { now: NOW_A }).last("2h", { on: "ts", now: NOW_A }).sortBy("id").head(10, { now: NOW_B }).col("id").toFloat64Array(),
      new Float64Array([1, 2]),
    );
    const descProf = toLocal(lTbl, { now: NOW_A }).filter((r) => r.ts.le(now())).describe({ now: NOW_B });
    assert.equal(descProf.rows, 2n);

    // 3. L10 purity: system clock is NEVER accessed
    const OrigDate = globalThis.Date;
    class PoisonDate extends OrigDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) throw new Error("L10 violation: zero-arg Date() called inside toLocal()");
        super(...(args as [string | number]));
      }
      static override now(): number {
        throw new Error("L10 violation: Date.now() called inside toLocal()");
      }
    }
    globalThis.Date = PoisonDate as DateConstructor;
    try {
      const pureRes = toLocal(fromRows([{ ts: "2026-01-10T11:00:00Z", v: 1 }], { columns: { ts: t.DateTime("UTC"), v: t.Int32 } }), { now: NOW_A })
        .last("2h", { on: "ts" })
        .assign(() => ({ mark: now() }))
        .collect();
      assert.equal(pureRes.numRows, 1);
    } finally {
      globalThis.Date = OrigDate;
    }

    // 4. Missing { now } throws E-PARAM; malformed { now } throws E-TYPE
    assert.equal(codeOf(() => toLocal(lTbl).filter((r) => r.ts.ge(ago("1h"))).collect()), "E-PARAM");
    assert.equal(codeOf(() => toLocal(lTbl).assign(() => ({ x: now() })).collect()), "E-PARAM");
    assert.equal(codeOf(() => toLocal(lTbl).last("1h", { on: "ts" }).collect()), "E-PARAM");
    assert.equal(
      codeOf(() =>
        toLocal(lTbl)
          .asofJoin(rTbl, { on: "sym", time: ["ts", "ts"], tieBreak: "seq", recordedAt: { right: "r_rec", cutoff: ago("1h") } })
          .collect(),
      ),
      "E-PARAM",
    );
    assert.equal(codeOf(() => toLocal(lTbl, { now: "2026-01-10" })), "E-TYPE");
    assert.equal(codeOf(() => toLocal(lTbl).collect({ now: 123 as never })), "E-TYPE");
  } finally {
    await conn.disconnect();
    db.exec("DROP TABLE IF EXISTS default.local_rel_l");
    db.exec("DROP TABLE IF EXISTS default.local_rel_r");
  }
});

test("§8.1, S19, L3, L5 [fixture]: toLocal().unbrand() matches ClickHouse and reference interpreter across String, Nullable(String), and FixedString (#530)", async () => {
  type RefTable = import("./reference.ts").Table;
  const { interpret } = await import("./reference.ts");
  const { canonicalize } = await import("../src/index.ts");

  db.exec("DROP TABLE IF EXISTS default.local_unbrand_530");
  db.exec("CREATE TABLE default.local_unbrand_530 (id UInt8, s String, ns Nullable(String), fs FixedString(4)) ENGINE = Memory");
  db.exec("INSERT INTO default.local_unbrand_530 VALUES (1, 'fund:alpha', 'x', 'ab'), (2, 'fund:beta', NULL, 'xy')");

  const conn = await getDiffConn();
  try {
    const T = tableRef("default", "local_unbrand_530", {
      id: t.UInt8,
      s: t.Brand("fund"),
      ns: t.Nullable(t.String),
      fs: t.FixedString(4),
    });
    const base = await conn.attach(T).collect();
    const loc = toLocal(base)
      .assign((r) => ({
        u_s: r.s.unbrand(),
        u_ns: r.ns.unbrand(),
        u_fs: r.fs.unbrand(),
      }))
      .select("id", "u_s", "u_ns", "u_fs")
      .sortBy("id")
      .collect();
    const srv = await conn
      .attach(
        T.select((r) => ({
          id: r.id,
          u_s: r.s.unbrand(),
          u_ns: r.ns.unbrand(),
          u_fs: r.fs.unbrand(),
        })).sortBy("id"),
      )
      .collect();
    assert.deepEqual([...loc.rows()], [...srv.rows()]);
    assert.equal(srv.meta.schemaDrift, undefined);

    const refTables: ReadonlyMap<string, RefTable> = new Map([
      [
        "default.local_unbrand_530",
        {
          columns: base.columns.map((c) => ({ name: c.name, type: c.typeText })),
          rows: [
            ["1", "fund:alpha", "x", "ab\0\0"],
            ["2", "fund:beta", null, "xy\0\0"],
          ],
        },
      ],
    ]);
    const ir = JSON.parse(
      canonicalize(
        T.select((r) => ({
          id: r.id,
          u_s: r.s.unbrand(),
          u_ns: r.ns.unbrand(),
          u_fs: r.fs.unbrand(),
        }))
          .sortBy("id")
          .toIR(),
      ),
    ) as import("../src/index.ts").Plan;
    const refOut = interpret(ir, refTables);
    assert.equal(refOut.failure, undefined);
    assert.deepEqual(refOut.rows, [
      [1n, "fund:alpha", "x", "ab\0\0"],
      [2n, "fund:beta", null, "xy\0\0"],
    ]);
  } finally {
    await conn.disconnect();
    db.exec("DROP TABLE IF EXISTS default.local_unbrand_530");
  }
});

test("S8, S10 [fixture]: toLocal() matches ClickHouse for non-scalar JSON/Array/Map/Tuple outer joins, unionByName(), dedup(), and qualify() (#533, decision 0178)", async () => {
  db.exec("DROP TABLE IF EXISTS default.loc533_l");
  db.exec("DROP TABLE IF EXISTS default.loc533_r");
  db.exec("DROP TABLE IF EXISTS default.loc533_a");
  db.exec("DROP TABLE IF EXISTS default.loc533_b");
  db.exec("CREATE TABLE default.loc533_l (k UInt32, ts DateTime64(3, 'UTC'), lx Int32, ldoc JSON) ENGINE = Memory");
  db.exec("INSERT INTO default.loc533_l VALUES (1, '2026-01-01 00:05:00.000', 10, '{\"l\":1}'), (2, '2026-01-01 00:05:00.000', 20, '{\"l\":2}')");
  db.exec("CREATE TABLE default.loc533_r (k UInt32, ts DateTime64(3, 'UTC'), seq UInt32, rx Int32, tags Array(String), meta Map(String, Int32), pair Tuple(Int32, String), doc JSON) ENGINE = Memory");
  db.exec("INSERT INTO default.loc533_r VALUES (1, '2026-01-01 00:04:00.000', 1, 5, ['a'], map('x', 1), tuple(3, 'hi'), '{\"r\":1}'), (1, '2026-01-01 00:04:00.000', 2, 15, ['b'], map('y', 2), tuple(7, 'ok'), '{\"r\":2}'), (3, '2026-01-01 00:01:00.000', 1, 30, ['c'], map('z', 3), tuple(9, 'go'), '{\"r\":3}')");
  db.exec("CREATE TABLE default.loc533_a (id Int32, s String, arr Array(Int32), only_a UInt16, doc JSON) ENGINE = Memory");
  db.exec("INSERT INTO default.loc533_a VALUES (1, 'hi', [1, 2], 7, '{\"k\":1}')");
  db.exec("CREATE TABLE default.loc533_b (arr Array(Nullable(Int64)), s Nullable(String), id Int64, only_b Tuple(Int32, String)) ENGINE = Memory");
  db.exec("INSERT INTO default.loc533_b VALUES ([10, NULL], NULL, 9007199254740993, tuple(4, 'ok'))");
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const lRef = tableRef("default", "loc533_l", { k: t.UInt32, ts: t.DateTime64(3, "UTC"), lx: t.Int32, ldoc: t.JSON });
    const rRef = tableRef("default", "loc533_r", { k: t.UInt32, ts: t.DateTime64(3, "UTC"), seq: t.UInt32, rx: t.Int32, tags: t.Array(t.String), meta: t.Map(t.String, t.Int32), pair: t.Tuple(t.Int32, t.String), doc: t.JSON });
    const aRef = tableRef("default", "loc533_a", { id: t.Int32, s: t.String, arr: t.Array(t.Int32), only_a: t.UInt16, doc: t.JSON });
    const bRef = tableRef("default", "loc533_b", { arr: t.Array(t.Nullable(t.Int64)), s: t.Nullable(t.String), id: t.Int64, only_b: t.Tuple(t.Int32, t.String) });

    const [lTbl, rTbl, aTbl, bTbl] = await Promise.all([
      conn.attach(lRef).collect(),
      conn.attach(rRef).collect(),
      conn.attach(aRef).collect(),
      conn.attach(bRef).collect(),
    ]);

    // Arrow decoding from embedded ClickHouse preserves Array/Map/Tuple dtypes, while JSON arrives as String
    // (tested separately below via fromRows with explicit t.JSON).
    const rDedupLoc = toLocal(rTbl).sortBy(desc("seq")).dedup("k");
    const lj = toLocal(lTbl).leftJoin(rDedupLoc, { on: "k", suffix: "_r" }).sortBy("k").collect();
    assert.deepEqual(lj.col("tags").get(1), []);
    assert.equal((lj.col("meta").get(1) as Map<string, number>).size, 0);
    assert.deepEqual(lj.col("pair").get(1), [0, ""]);
    assert.equal(lj.col("rx").get(1), null);
    assert.equal(lj.col("tags").info.dtype.kind, "array");
    assert.equal(lj.col("meta").info.dtype.kind, "map");
    assert.equal(lj.col("pair").info.dtype.kind, "tuple");

    const fj = toLocal(lTbl).join(rDedupLoc, { on: "k", how: "full", suffix: "_r" }).sortBy("k").collect();
    assert.equal(fj.numRows, 3);
    assert.deepEqual(fj.col("tags").get(1), []);
    assert.deepEqual(fj.col("pair").get(1), [0, ""]);

    const af = toLocal(lTbl).asofJoin(rTbl, { on: "k", time: ["ts", "ts"], tieBreak: "seq", suffix: "_r" }).sortBy("k").collect();
    assert.deepEqual(af.col("tags").get(1), []);
    assert.deepEqual(af.col("pair").get(0), [7, "ok"]);
    assert.deepEqual(af.col("pair").get(1), [0, ""]);

    // Explicit t.JSON tables keep dtype { kind: "json" } and default to "{}" (non-nullable) on unmatched outer rows.
    const { fromRows } = await import("../src/io.ts");
    const lJson = fromRows(
      [
        { k: 1, ts: "2026-01-01T00:05:00.000Z", ldoc: "{\"l\":1}" },
        { k: 2, ts: "2026-01-01T00:05:00.000Z", ldoc: "{\"l\":2}" },
      ],
      { columns: { k: t.UInt32, ts: t.DateTime64(3, "UTC"), ldoc: t.JSON } },
    );
    const rJson = fromRows(
      [
        { k: 1, ts: "2026-01-01T00:04:00.000Z", seq: 1, doc: "{\"r\":1}" },
        { k: 1, ts: "2026-01-01T00:04:00.000Z", seq: 2, doc: "{\"r\":2}" },
        { k: 3, ts: "2026-01-01T00:01:00.000Z", seq: 1, doc: "{\"r\":3}" },
      ],
      { columns: { k: t.UInt32, ts: t.DateTime64(3, "UTC"), seq: t.UInt32, doc: t.JSON } },
    );
    const rJsonDedup = toLocal(rJson).sortBy(desc("seq")).dedup("k");
    const ljJson = toLocal(lJson).leftJoin(rJsonDedup, { on: "k", suffix: "_r" }).sortBy("k").collect();
    assert.equal(ljJson.col("doc").get(1), "{}");
    assert.equal(ljJson.col("doc").info.dtype.kind, "json");
    const fjJson = toLocal(lJson).join(rJsonDedup, { on: "k", how: "full", suffix: "_r" }).sortBy("k").collect();
    assert.equal(fjJson.col("ldoc").get(2), "{}");
    assert.equal(fjJson.col("doc").get(1), "{}");
    const afJson = toLocal(lJson).asofJoin(rJson, { on: "k", time: ["ts", "ts"], tieBreak: "seq", suffix: "_r" }).sortBy("k").collect();
    assert.equal(afJson.col("doc").get(1), "{}");

    // 2. unionByName() widening, reordering, missing scalar NULL + composite empty defaults, and allowMissing: false
    const uLoc = toLocal(aTbl).unionByName(bTbl).sortBy("id").collect();
    assert.deepEqual(uLoc.col("id").toArray(), [1n, 9007199254740993n]);
    assert.deepEqual(uLoc.col("s").toArray(), ["hi", null]);
    assert.deepEqual(uLoc.col("arr").get(0), [1n, 2n]);
    assert.deepEqual(uLoc.col("arr").get(1), [10n, null]);
    assert.deepEqual(uLoc.col("only_a").toArray(), [7, null]);
    assert.deepEqual(uLoc.col("only_b").get(0), [0, ""]);
    assert.equal(codeOf(() => toLocal(aTbl).unionByName(bTbl, { allowMissing: false })), "E-TYPE");

    const aJson = fromRows([{ id: 1, doc: "{\"k\":1}" }], { columns: { id: t.Int32, doc: t.JSON } });
    const bJson = fromRows([{ id: 2 }], { columns: { id: t.Int64 } });
    const uJson = toLocal(aJson).unionByName(bJson).sortBy("id").collect();
    assert.equal(uJson.col("doc").get(1), "{}");
    assert.equal(uJson.col("doc").info.dtype.kind, "json");

    // 3. qualify() window predicate without leaked columns
    const ql = toLocal(rTbl)
      .expect(law.unique("k", "seq"), { assume: true })
      .qualify((r) => rowNumber({ orderBy: [desc("seq")] }).over({ by: r.k }).eq(1))
      .select("k", "seq", "rx")
      .sortBy("k")
      .collect();
    assert.deepEqual(ql.toObjects(), [{ k: 1, seq: 2, rx: 15 }, { k: 3, seq: 1, rx: 30 }]);
  } finally {
    await conn.disconnect();
    db.exec("DROP TABLE IF EXISTS default.loc533_l");
    db.exec("DROP TABLE IF EXISTS default.loc533_r");
    db.exec("DROP TABLE IF EXISTS default.loc533_a");
    db.exec("DROP TABLE IF EXISTS default.loc533_b");
  }
});

test("L5, L7, S19 [fixture]: toLocal() executes #539 scalar ergonomics, typed accessors, sort-key argMax/argMin, dropMatching/renameWith, and extended laws", async () => {
  const { fromRows } = await import("../src/io.ts");
  const tbl = fromRows(
    [
      {
        id: 1n,
        grp: "G1",
        prio: 2,
        ts: "2026-01-01T00:00:00.000Z",
        d: "2026-01-05",
        num: 10.0,
        den: 2.0,
        lo: 1.0,
        hi: 8.0,
        s: "Hello #12 and #34",
        opt_k: "a",
        tags: ["b", "a", "c"],
        nums: [3, 1, 2],
        empty_nums: [] as number[],
        mp: new Map([["a", 10n], ["b", 20n]]),
        tup: [42n, "ok"],
        doc: '{"user":{"age":30,"name":"Ada"},"extra":1}',
      },
      {
        id: 2n,
        grp: "G1",
        prio: 2,
        ts: "2026-01-02T00:00:00.000Z",
        d: "2026-01-10",
        num: 10.0,
        den: 0.0,
        lo: 0.0,
        hi: 10.0,
        s: "hello world",
        opt_k: null,
        tags: ["x"],
        nums: [5, -1],
        empty_nums: [] as number[],
        mp: new Map([["a", 99n]]),
        tup: [7n, null],
        doc: '{"other":true}',
      },
      {
        id: 3n,
        grp: "G1",
        prio: 1,
        ts: "2026-01-03T00:00:00.000Z",
        d: "2026-01-15",
        num: Number.NaN,
        den: 4.0,
        lo: 0.0,
        hi: 5.0,
        s: "no match",
        opt_k: "missing",
        tags: [] as string[],
        nums: [] as number[],
        empty_nums: [] as number[],
        mp: new Map<string, bigint>(),
        tup: [0n, "z"],
        doc: "{}",
      },
    ],
    {
      columns: {
        id: t.Int64,
        grp: t.String,
        prio: t.Int32,
        ts: t.DateTime64(3, "UTC"),
        d: t.Date,
        num: t.Float64,
        den: t.Float64,
        lo: t.Float64,
        hi: t.Float64,
        s: t.String,
        opt_k: t.Nullable(t.String),
        tags: t.Array(t.String),
        nums: t.Array(t.Int32),
        empty_nums: t.Array(t.Int32),
        mp: t.Map(t.String, t.Int64),
        tup: t.Tuple({ code: t.Int64, label: t.Nullable(t.String) }),
        doc: t.JSON,
      },
    },
  );

  // 1. Scalar ergonomics, between options/exprs, and all new typed accessors
  const res = toLocal(tbl)
    .select((r) => ({
      id: r.id,
      safeDiv: r.num.div(r.den.nullIf(0)),
      clamped: r.num.clamp(r.lo, r.hi),
      mapped: r.grp.mapValues({ G1: "GroupOne" }, "Other"),
      mappedNoFb: r.opt_k.mapValues({ a: 1, missing: 2 }),
      btwExcl: r.num.between(r.lo, r.hi, { minExclusive: true, maxExclusive: true }),
      ilike: r.s.str.ilike("HELLO%"),
      rep1: r.s.str.replaceOne("#", "num-"),
      extAll: r.s.str.extractAll("#([0-9]+)"),
      joined: r.tags.arr.join("|"),
      rev: r.tags.arr.reverse(),
      sliced: r.tags.arr.slice(2, 2),
      idx: r.tags.arr.indexOf("a"),
      amin: r.nums.arr.min(),
      amax: r.nums.arr.max(),
      emin: r.empty_nums.arr.min(),
      sortedDesc: r.nums.arr.sort({ dir: "desc" }),
      matExpr: r.mp.map.at(r.opt_k),
      mkeys: r.mp.map.keys(),
      mvals: r.mp.map.values(),
      mhas: r.mp.map.contains(r.opt_k),
      mlen: r.mp.map.len(),
      tfCode: r.tup.tupleField("code"),
      tfLabel: r.tup.tupleField("label"),
      jhas: r.doc.jsonHas("user.age"),
      jkeysRoot: r.doc.jsonKeys(),
      jkeysUser: r.doc.jsonKeys("user"),
    }))
    .sortBy("id")
    .collect();
  const rows = res.toObjects();
  assert.equal(rows[0]!["safeDiv"], 5);
  assert.equal(rows[1]!["safeDiv"], null);
  assert.ok(Number.isNaN(rows[2]!["safeDiv"] as number));
  assert.equal(rows[0]!["clamped"], 8);
  assert.equal(rows[1]!["clamped"], 10);
  assert.ok(Number.isNaN(rows[2]!["clamped"] as number));
  assert.equal(rows[0]!["mapped"], "GroupOne");
  assert.deepEqual(rows.map((r) => r["mappedNoFb"]), [1, null, 2]);
  assert.deepEqual(rows.map((r) => r["btwExcl"]), [false, false, false]);
  assert.deepEqual(rows.map((r) => r["ilike"]), [true, true, false]);
  assert.equal(rows[0]!["rep1"], "Hello num-12 and #34");
  assert.deepEqual(rows.map((r) => r["extAll"]), [["12", "34"], [], []]);
  assert.deepEqual(rows.map((r) => r["joined"]), ["b|a|c", "x", ""]);
  assert.deepEqual(rows[0]!["rev"], ["c", "a", "b"]);
  assert.deepEqual(rows[0]!["sliced"], ["a", "c"]);
  assert.deepEqual(rows.map((r) => r["idx"]), [2n, 0n, 0n]);
  assert.deepEqual(rows.map((r) => r["amin"]), [1, -1, null]);
  assert.deepEqual(rows.map((r) => r["amax"]), [3, 5, null]);
  assert.deepEqual(rows.map((r) => r["emin"]), [null, null, null]);
  assert.deepEqual(rows[0]!["sortedDesc"], [3, 2, 1]);
  assert.deepEqual(rows.map((r) => r["matExpr"]), [10n, null, null]);
  assert.deepEqual(rows[0]!["mkeys"], ["a", "b"]);
  assert.deepEqual(rows[0]!["mvals"], [10n, 20n]);
  assert.deepEqual(rows.map((r) => r["mhas"]), [true, null, false]);
  assert.deepEqual(rows.map((r) => r["mlen"]), [2n, 1n, 0n]);
  assert.deepEqual(rows.map((r) => r["tfCode"]), [42n, 7n, 0n]);
  assert.deepEqual(rows.map((r) => r["tfLabel"]), ["ok", null, "z"]);
  assert.deepEqual(rows.map((r) => r["jhas"]), [true, false, false]);
  assert.deepEqual(rows[0]!["jkeysRoot"], ["user", "extra"]);
  assert.deepEqual(rows[0]!["jkeysUser"], ["age", "name"]);

  // 2. Sort-key argMax (last row in orderBy) / argMin (first row in orderBy) with mixed directions
  const aggRes = toLocal(tbl)
    .groupBy("grp")
    .agg((r) => ({
      bestMixed: r.id.argMax(r.prio.asc(), r.ts.desc()),
      bestDescAsc: r.id.argMax(r.prio.desc(), r.ts.asc()),
      minAscDesc: r.id.argMin(r.prio.asc(), r.ts.desc()),
      minDescDesc: r.id.argMin(r.prio.desc(), r.ts.desc()),
    }))
    .collect()
    .toObjects()[0]!;
  assert.equal(aggRes["bestMixed"], 1n);
  assert.equal(aggRes["bestDescAsc"], 3n);
  assert.equal(aggRes["minAscDesc"], 3n);
  assert.equal(aggRes["minDescDesc"], 2n);

  // 3. dropMatching & renameWith on LocalFrame
  const dm = toLocal(tbl).select("id", "opt_k", "grp").dropMatching(/^opt_/).renameWith({ prefix: "p_" }).collect();
  assert.deepEqual(dm.columns.map((c) => c.name), ["p_id", "p_grp"]);
  const rwRegex = toLocal(tbl).select("id", "opt_k").renameWith(/^opt_/, "nullable_").collect();
  assert.deepEqual(rwRegex.columns.map((c) => c.name), ["id", "nullable_k"]);
  assert.equal(codeOf(() => toLocal(tbl).select("id").dropMatching(/.*/)), "E-TYPE");
  assert.equal(codeOf(() => toLocal(tbl).select("id", "grp").renameWith(() => "same")), "E-DUPCOL");

  // 4. Extended law.between, law.in, and filter-proved law.notNull on LocalFrame
  const okLaw = toLocal(tbl)
    .expect(law.between("d", "2026-01-01", "2026-01-31"), { check: true })
    .expect(law.between("id", { min: 1n }), { check: true })
    .expect(law.between("grp", { max: "Z" }), { check: true })
    .expect(law.in("grp", ["G1", "G2"]), { check: true })
    .filter((r) => r.opt_k.notNull())
    .expect(law.notNull("opt_k"))
    .collect();
  assert.equal(okLaw.numRows, 2);
  assert.equal(codeOf(() => toLocal(tbl).expect(law.in("grp", ["ONLY_G2"]), { check: true }).collect()), "E-LAW");
  assert.equal(codeOf(() => toLocal(tbl).expect(law.between("d", { min: "2026-01-10" }), { check: true }).collect()), "E-LAW");
});

test("L1 [fixture]: LocalFrame is non-thenable (even with a column named 'then') and groupBy()/resample() stops are non-thenable (decision 0183, #572)", async () => {
  const { fromRows } = await import("../src/io.ts");
  const tbl = fromRows(
    [{ then: 7, ts: new Date("2026-01-05T00:00:00Z"), v: 10 }],
    { columns: { then: t.Int32, ts: t.DateTime64(3, "UTC"), v: t.Int32 } },
  );
  const lf = toLocal(tbl);
  const grouped = lf.groupBy("then");
  const resampled = lf.resample("1d", { on: "ts", tz: "UTC" });
  const derived = lf.filter(lf.c.v.gt(0));

  for (const [label, target] of [
    ["LocalFrame", lf],
    ["derived LocalFrame", derived],
    ["LocalFrame.groupBy", grouped],
    ["LocalFrame.resample", resampled],
  ] as const) {
    assert.equal("then" in target, false, `${label}: 'then' must not exist on frame`);
    assert.equal((target as { then?: unknown }).then, undefined, `${label}: .then must be undefined`);
    assert.equal(await target, target, `${label}: await resolves to itself`);
  }

  // A column genuinely named "then" stays accessible via .c.then and .col("then").
  assert.equal(typeof lf.c.then.mul, "function");
  assert.equal(lf.col("then"), lf.c.then);
  assert.equal(lf.assign({ doubled: lf.c.then.mul(2) }).scalar("doubled", { strict: true }), 14n);
});

test("L2 [fixture]: LocalFrame.c and .col() match Frame.c/.col() with frozen null-prototype namespace, verb reuse, non-identifier names, and E-NAME diagnostics (decision 0183, #572)", async () => {
  const { fromRows } = await import("../src/io.ts");
  const oddRow: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  oddRow["then"] = "t1";
  oddRow["constructor"] = "c1";
  oddRow["__proto__"] = "p1";
  oddRow["c"] = "col_c";
  oddRow["filter"] = 2.5;
  oddRow["join"] = "j1";
  oddRow["http.route"] = "/health";
  oddRow["2024"] = 9;
  const tbl = fromRows([oddRow as never], {
    columns: {
      then: t.String,
      constructor: t.String,
      ["__proto__"]: t.String,
      c: t.String,
      filter: t.Float64,
      join: t.String,
      "http.route": t.String,
      "2024": t.UInt8,
    },
  });
  const lf = toLocal(tbl);

  // L2 invariants on .c: null prototype, frozen, own frozen data properties only, zero symbols, no leaked verbs.
  assert.equal(Object.getPrototypeOf(lf.c), null);
  assert.equal(Object.isFrozen(lf.c), true);
  assert.deepEqual(Object.getOwnPropertySymbols(lf.c), []);
  const descs = Object.getOwnPropertyDescriptors(lf.c);
  for (const [k, d] of Object.entries(descs)) {
    assert.ok("value" in d && !d.get && !d.set && !d.writable && !d.configurable, `L2 data property check for ${k}`);
    assert.ok(Object.isFrozen(d.value), `L2 frozen expression check for ${k}`);
  }
  for (const verb of ["select", "drop", "assign", "semiJoin", "antiJoin", "ledger", "toArrow", "collect", "one", "col"]) {
    assert.equal(verb in lf.c, false, `verb ${verb} must not appear in .c`);
  }

  // Non-identifier & reserved names work via .c and .col() directly outside callbacks.
  assert.equal(lf.col("http.route"), lf.c["http.route"]);
  assert.equal(lf.col("2024"), lf.c["2024"]);
  assert.equal(lf.col("__proto__"), lf.c["__proto__"]);
  assert.equal(lf.filter(lf.col("http.route").eq("/health"), lf.c.filter.gt(1)).scalar("2024", { strict: true }), 9);

  // L2 (#614): .c is a plain frozen null-prototype object (no throwing Proxy), so missing properties are undefined,
  // while .col() and verb callbacks throw E-NAME with nearest suggestion (matching Frame.c/.col(), decision 0110).
  const { types: nodeTypes } = await import("node:util");
  assert.equal(nodeTypes.isProxy(lf.c), false, "LocalFrame.c must not be a Proxy (L2)");
  assert.equal((lf.c as unknown as Record<string, unknown>)["http.rout"], undefined);
  assert.equal((lf.c as unknown as Record<string, unknown>)["toString"], undefined);
  assert.equal((lf.c as unknown as Record<string, unknown>)["valueOf"], undefined);
  assert.equal("http.rout" in lf.c, false);
  assert.equal(codeOf(() => lf.col("http.rout" as never)), "E-NAME");
  assert.equal(codeOf(() => lf.filter((r: any) => r["http.rout"].eq("/health"))), "E-NAME");

  // Schema-preserving verbs reuse the exact same .c object; schema-changing verbs reuse unchanged Ex instances.
  const rightTbl = fromRows([{ c: "col_c" }], { columns: { c: t.String } });
  assert.equal(lf.filter(lf.c.filter.gt(0)).c, lf.c, "filter reuses .c");
  assert.equal(lf.drop().c, lf.c, "0-arg drop reuses .c");
  assert.equal(lf.sortBy("2024").c, lf.c, "sortBy reuses .c");
  assert.equal(lf.limit(1).c, lf.c, "limit reuses .c");
  assert.equal(lf.distinct().c, lf.c, "distinct reuses .c");
  assert.equal(lf.semiJoin(rightTbl, { on: "c" }).c, lf.c, "semiJoin reuses .c");
  assert.equal(lf.antiJoin(rightTbl, { on: "c" }).c, lf.c, "antiJoin reuses .c");

  const assigned = lf.assign({ extra: lf.c["2024"].add(1) });
  assert.notEqual(assigned.c, lf.c, "assign creates new .c");
  assert.equal(assigned.c["http.route"], lf.c["http.route"], "assign shares unchanged Ex");
  assert.equal(lf.drop("join").c["http.route"], lf.c["http.route"], "drop shares unchanged Ex");
});

test("L10 [fixture]: (decision 0183, #572) LocalFrame.ledger() exposes pure pre-execution proved/checked/assumed laws and propagates across joins/unions", async () => {
  const { fromRows } = await import("../src/io.ts");
  const base = toLocal(
    fromRows(
      [
        { id: 1, v: 5, note: null as string | null },
        { id: 2, v: 999, note: "bad" as string | null },
      ],
      { columns: { id: t.Int32, v: t.Int32, note: t.Nullable(t.String) } },
    ),
  );
  const right = toLocal(
    fromRows([{ id: 1, tag: "ok" }], { columns: { id: t.Int32, tag: t.String } }),
  );

  // Empty ledger initially.
  assert.deepEqual(base.ledger(), { laws: [], entries: [] });
  assert.ok(Object.isFrozen(base.ledger()));

  // Pure pre-execution inspection: even a failing { check: true } law does NOT throw in .ledger(), and retains pending: true!
  const checkedViolating = base.expect(law.between("v", 0, 10), { check: true });
  const preLedger = checkedViolating.ledger();
  assert.equal(preLedger.laws.length, 1);
  assert.equal(preLedger.laws[0]!.verdict, "checked");
  assert.equal(preLedger.laws[0]!.pending, true);
  assert.equal("verb" in preLedger.laws[0]!, false, "LawResult must not leak internal verb field");
  assert.deepEqual(preLedger.entries, []);
  // Calling collect() executes the check and throws E-LAW.
  assert.equal(codeOf(() => checkedViolating.collect()), "E-LAW");

  // Clean proved + assumed + checked chain: pre-execution pending: true vs post-execution pending removed.
  const chained = base
    .filter((r) => r.v.ge(0).and(r.v.le(10)))
    .expect(law.between("v", 0, 10))
    .expect(law.notNull("note"), { assume: true })
    .expect(law.between("id", 1, 10), { check: true });
  const before = chained.ledger();
  assert.deepEqual(before.laws.map((l) => [l.verdict, l.pending ?? false]), [
    ["proved", false],
    ["assumed", false],
    ["checked", true],
  ]);
  assert.equal(before.entries.length, 1);
  assert.equal(before.entries[0]!.verdict, "assumed");
  assert.equal(before.entries[0]!.source, "law");

  const collected = chained.collect();
  assert.deepEqual(collected.meta.ledger.laws.map((l) => [l.verdict, l.pending ?? false]), [
    ["proved", false],
    ["assumed", false],
    ["checked", false],
  ]);
  assert.deepEqual(collected.meta.ledger.entries, before.entries);

  // Join / semiJoin / union propagate assumptions from right/other LocalFrames.
  const rightAssumed = right.expect(law.unique("id"), { assume: true });
  const joinedLedger = chained.semiJoin(rightAssumed, { on: "id" }).ledger();
  assert.equal(joinedLedger.entries.length, 2);
  assert.equal(joinedLedger.laws.length, 4);
  const unionedLedger = base.union(base.expect(law.between("v", 0, 10), { assume: true })).ledger();
  assert.equal(unionedLedger.entries.length, 1);
});

test("L4, L10 [fixture]: (decision 0183, #572) LocalFrame.toArrow(options?) encodes ArrowStream IPC matching Frame.toArrow(), honors { now }, and throws E-CAPABILITY without @chdf/chdf/arrow", async () => {
  const { execFileSync } = await import("node:child_process");
  const { fromArrow } = await import("../src/io.ts");
  const tblName = "local_572_arrow";
  db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  db.exec(`
    CREATE TABLE default.${tblName} (
      id Int32,
      sym String,
      px Nullable(Float64),
      ts DateTime64(3, 'UTC')
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${tblName} VALUES
      (1, 'AAPL', 190.5, '2026-01-09 12:00:00.000'),
      (2, 'MSFT', NULL,  '2026-01-01 00:00:00.000'),
      (3, 'GOOG', 175.25,'2026-01-09 23:00:00.000')
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const remote = conn.attach(
      tableRef("default", tblName, {
        id: t.Int32,
        sym: t.String,
        px: t.Nullable(t.Float64),
        ts: t.DateTime64(3, "UTC"),
      }),
    );
    const fetched = await remote.collect();
    const localSorted = toLocal(fetched).filter((r) => r.id.ne(2)).sortBy("id");
    const remoteSorted = remote.filter((r) => r.id.ne(2)).sortBy("id");

    const localBytes = localSorted.toArrow();
    const remoteBytes = await remoteSorted.toArrow();
    assert.ok(localBytes instanceof Uint8Array && localBytes.byteLength > 0);
    assertCloseTables(fromArrow(remoteBytes), fromArrow(localBytes), "toArrow parity with Frame.toArrow()");

    // { now } option evaluates relative time predicates inside toArrow().
    const recent = toLocal(fetched).filter((r) => r.ts.ge(ago("2d"))).sortBy("id");
    assert.equal(codeOf(() => recent.toArrow()), "E-PARAM");
    const recentTbl = fromArrow(recent.toArrow({ now: "2026-01-10T00:00:00Z" }));
    assert.deepEqual(recentTbl.col("id").toArray(), [1, 3]);

    // Unregistered Arrow codec throws E-CAPABILITY cleanly (verified in isolated Node subprocess without src/arrow.ts).
    const probeOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          'import { toLocal } from "./src/local.ts";',
          'import { TableImpl } from "./src/result.ts";',
          'import { ChdfError } from "./src/errors.ts";',
          'const tbl = new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } });',
          'try { toLocal(tbl).toArrow(); process.exit(1); } catch (e) {',
          '  if (!(e instanceof ChdfError) || e.code !== "E-CAPABILITY") { console.error(e); process.exit(2); }',
          '  console.log("NO_ARROW_E_CAPABILITY_OK");',
          '}',
        ].join(" "),
      ],
      { encoding: "utf8" },
    );
    assert.match(probeOut, /NO_ARROW_E_CAPABILITY_OK/);
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }
});

test("S5, S6, S9, L10 [fixture]: (decision 0183, #572) LocalFrame parity for semiJoin(), antiJoin(), 0-arg drop(), groupBy().agg({}), { now } on one()/maybeOne()/scalar(), E-COMBO in agg(), and E-UNSUPPORTED-LOCAL message", async () => {
  const { fromRows } = await import("../src/io.ts");
  const leftName = "local_572_left";
  const rightName = "local_572_right";
  db.exec(`DROP TABLE IF EXISTS default.${leftName}`);
  db.exec(`DROP TABLE IF EXISTS default.${rightName}`);
  db.exec(`
    CREATE TABLE default.${leftName} (
      id Int32,
      k Nullable(String),
      k2 Int32,
      px Float64,
      ts DateTime64(3, 'UTC')
    ) ENGINE = Memory
  `);
  db.exec(`
    CREATE TABLE default.${rightName} (
      rk Nullable(String),
      k2 Int32,
      min_px Float64
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${leftName} VALUES
      (1, 'A', 10, 100.0, '2026-01-09 10:00:00.000'),
      (2, 'A', 20, 50.0,  '2026-01-08 10:00:00.000'),
      (3, 'B', 10, 200.0, '2026-01-05 10:00:00.000'),
      (4, NULL, 10, 10.0, '2026-01-09 18:00:00.000'),
      (5, 'C', 30, 75.0,  '2026-01-01 00:00:00.000')
  `);
  db.exec(`
    INSERT INTO default.${rightName} VALUES
      ('A', 10, 80.0),
      ('A', 10, 90.0),
      ('B', 99, 10.0),
      (NULL, 10, 5.0)
  `);

  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const leftRemote = conn.attach(
      tableRef("default", leftName, {
        id: t.Int32,
        k: t.Nullable(t.String),
        k2: t.Int32,
        px: t.Float64,
        ts: t.DateTime64(3, "UTC"),
      }),
    );
    const rightRemote = conn.attach(
      tableRef("default", rightName, {
        rk: t.Nullable(t.String),
        k2: t.Int32,
        min_px: t.Float64,
      }),
    );
    const leftTbl = await leftRemote.collect();
    const rightTbl = await rightRemote.collect();
    const lf = toLocal(leftTbl);
    const rf = toLocal(rightTbl);

    // 1. semiJoin & antiJoin: mapped keys, composite keys, where, nullsEqual, Table & LocalFrame right inputs, strict options.
    for (const [label, rem, loc] of [
      [
        "semiJoin mapped key + where",
        leftRemote.semiJoin(rightRemote, { on: { k: "rk", k2: "k2" }, where: (l, r) => l.px.gt(r.min_px) }).sortBy("id"),
        lf.semiJoin(rf, { on: { k: "rk", k2: "k2" }, where: (l, r) => l.px.gt(r.min_px) }).sortBy("id"),
      ],
      [
        "antiJoin mapped key + where",
        leftRemote.antiJoin(rightRemote, { on: { k: "rk", k2: "k2" }, where: (l, r) => l.px.gt(r.min_px) }).sortBy("id"),
        lf.antiJoin(rf, { on: { k: "rk", k2: "k2" }, where: (l, r) => l.px.gt(r.min_px) }).sortBy("id"),
      ],
      [
        "semiJoin nullsEqual: true (Table right)",
        leftRemote.semiJoin(rightRemote, { on: { k: "rk" }, nullsEqual: true }).sortBy("id"),
        lf.semiJoin(rightTbl, { on: { k: "rk" }, nullsEqual: true }).sortBy("id"),
      ],
      [
        "antiJoin nullsEqual: false (Table right)",
        leftRemote.antiJoin(rightRemote, { on: { k: "rk" }, nullsEqual: false }).sortBy("id"),
        lf.antiJoin(rightTbl, { on: { k: "rk" }, nullsEqual: false }).sortBy("id"),
      ],
    ] as const) {
      assertCloseTables(await rem.collect(), loc.collect(), label);
    }
    assert.equal(codeOf(() => lf.semiJoin(rf, { on: { k: "rk" }, suffix: "_r" } as never)), "E-TYPE");
    assert.equal(codeOf(() => lf.antiJoin(rf, { on: { k: "rk" }, how: "anti" } as never)), "E-TYPE");

    // 2. 0-arg drop() is a no-op returning this (matching Frame.drop()).
    assert.equal(lf.drop(), lf);
    assertCloseTables(await leftRemote.drop().sortBy("id").collect(), lf.drop().sortBy("id").collect(), "0-arg drop()");

    // 3. groupBy(...).agg({}) returns distinct group keys (matching Frame), while ungrouped agg({}) / groupBy([]).agg({}) throw E-TYPE.
    for (const [label, rem, loc] of [
      [
        "groupBy('k').agg({})",
        leftRemote.groupBy("k").agg({}).sortBy("k"),
        lf.groupBy("k").agg({}).sortBy("k"),
      ],
      [
        "groupBy('k', { dropNull: true }).agg({})",
        leftRemote.groupBy("k", { dropNull: true }).agg({}).sortBy("k"),
        lf.groupBy("k", { dropNull: true }).agg({}).sortBy("k"),
      ],
      [
        "groupBy(['k', 'k2']).agg(() => ({}))",
        leftRemote.groupBy(["k", "k2"]).agg(() => ({})).sortBy("k", "k2"),
        lf.groupBy(["k", "k2"]).agg(() => ({})).sortBy("k", "k2"),
      ],
      [
        "computed groupBy().agg({})",
        leftRemote.groupBy((r) => ({ bucket: r.k2.add(1) })).agg({}).sortBy("bucket"),
        lf.groupBy((r) => ({ bucket: r.k2.add(1) })).agg({}).sortBy("bucket"),
      ],
      [
        "empty input groupBy('k').agg({})",
        leftRemote.filter((r) => r.id.gt(999)).groupBy("k").agg({}).sortBy("k"),
        lf.filter((r) => r.id.gt(999)).groupBy("k").agg({}).sortBy("k"),
      ],
    ] as const) {
      assertCloseTables(await rem.collect(), loc.collect(), label);
    }
    assert.equal(codeOf(() => lf.agg({})), "E-TYPE");
    assert.equal(codeOf(() => lf.groupBy([]).agg({})), "E-TYPE");

    // 4. one({ now }), maybeOne({ now }), and scalar(col?, { now, strict }) support LocalFrameOptions.
    const recentOne = lf.filter((r) => r.ts.ge(ago("12h")));
    assert.equal(codeOf(() => recentOne.one()), "E-PARAM");
    assert.equal(codeOf(() => recentOne.maybeOne()), "E-PARAM");
    assert.equal(codeOf(() => recentOne.scalar("id")), "E-PARAM");
    assert.equal(codeOf(() => recentOne.one({ now: "not-a-timestamp" })), "E-TYPE");
    assert.equal(codeOf(() => recentOne.maybeOne({ now: "not-a-timestamp" })), "E-TYPE");
    assert.equal(codeOf(() => recentOne.scalar("id", { now: "not-a-timestamp" })), "E-TYPE");

    assert.equal(recentOne.one({ now: "2026-01-10T00:00:00Z" }).id, 4);
    assert.equal(recentOne.maybeOne({ now: "2026-01-10T00:00:00Z" })?.id, 4);
    assert.equal(recentOne.maybeOne({ now: "2026-01-12T00:00:00Z" }), undefined);
    assert.equal(recentOne.scalar("id", { now: "2026-01-10T00:00:00Z", strict: true }), 4);
    assert.equal(recentOne.select("id").scalar(undefined, { now: "2026-01-10T00:00:00Z", strict: true }), 4);
    assert.equal(recentOne.select("id").scalar(undefined, { now: "2026-01-12T00:00:00Z" }), null);
    assert.equal(codeOf(() => recentOne.scalar("id", { now: "2026-01-12T00:00:00Z", strict: true })), "E-LAW");
    // Terminal { now } overrides toLocal(..., { now }).
    const overridden = toLocal(leftTbl, { now: "2026-01-12T00:00:00Z" }).filter((r) => r.ts.ge(ago("12h")));
    assert.equal(overridden.maybeOne(), undefined);
    assert.equal(overridden.one({ now: "2026-01-10T00:00:00Z" }).id, 4);
    assert.equal(overridden.scalar("id", { now: "2026-01-10T00:00:00Z", strict: true }), 4);

    // 5. Non-aggregate expression in agg(), groupBy().agg(), and resample().agg() throws E-COMBO (matching Frame).
    assert.equal(codeOf(() => leftRemote.agg((r) => ({ bad: r.px as never }))), "E-COMBO");
    assert.equal(codeOf(() => lf.agg((r) => ({ bad: r.px as never }))), "E-COMBO");
    assert.equal(codeOf(() => lf.groupBy("k").agg((r) => ({ bad: r.px.add(1) as never }))), "E-COMBO");
    assert.equal(codeOf(() => lf.resample("1d", { on: "ts", tz: "UTC" }).agg((r) => ({ bad: r.px as never }))), "E-COMBO");

    // 6. E-UNSUPPORTED-LOCAL diagnostic reports all 101 core built-ins and newly supported methods (no stale "78").
    const unsupportedTbl = fromRows([{ id: 1 }], { columns: { id: t.Int32 } });
    try {
      toLocal(unsupportedTbl).assign((r) => ({ x: fn.abs!(r.id) }));
      assert.fail("expected E-UNSUPPORTED-LOCAL");
    } catch (err) {
      assert.ok(err instanceof ChdfError && err.code === "E-UNSUPPORTED-LOCAL");
      assert.ok(!err.message.includes("78"), `stale 78 count in message: ${err.message}`);
      for (const token of ["all 101 core built-ins", "dropMatching", "renameWith", "dedup", "qualify", "unionByName", "semiJoin", "antiJoin", "ledger", "toArrow", "between/in/matches"]) {
        assert.ok(err.message.includes(token), `expected ${token} in E-UNSUPPORTED-LOCAL message: ${err.message}`);
      }
    }
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${leftName}`);
    db.exec(`DROP TABLE IF EXISTS default.${rightName}`);
  }
});

test("L1, L10 [fixture]: LocalFrame.exists()/count() (with { now } and expect() checks) and Table.toLocal() parity (#575, decision 0186)", () => {
  const tbl = fromRows(
    [
      { id: 1, sym: "AAPL", ts: "2026-01-08T00:00:00Z" },
      { id: 2, sym: "MSFT", ts: "2026-01-09T18:00:00Z" },
      { id: 3, sym: "AAPL", ts: "2026-01-09T23:00:00Z" },
    ],
    { columns: { id: t.Int32, sym: t.String, ts: t.DateTime64(3, "UTC") } },
  );

  // Table.toLocal() matches toLocal(table)
  const lf = tbl.toLocal();
  assert.equal(lf.exists(), true);
  assert.equal(lf.count(), 3n);
  assert.equal(lf.filter((r) => r.sym.eq("AAPL")).exists(), true);
  assert.equal(lf.filter((r) => r.sym.eq("AAPL")).count(), 2n);
  assert.equal(lf.filter((r) => r.sym.eq("NVDA")).exists(), false);
  assert.equal(lf.filter((r) => r.sym.eq("NVDA")).count(), 0n);
  assert.equal(lf.limit(0).exists(), false);
  assert.equal(lf.limit(0).count(), 0n);

  // Relative-time { now } support on exists() and count()
  const recent = lf.filter((r) => r.ts.ge(ago("12h")));
  assert.equal(codeOf(() => recent.exists()), "E-PARAM");
  assert.equal(codeOf(() => recent.count()), "E-PARAM");
  assert.equal(recent.exists({ now: "2026-01-10T00:00:00Z" }), true);
  assert.equal(recent.count({ now: "2026-01-10T00:00:00Z" }), 2n);
  assert.equal(recent.exists({ now: "2026-01-12T00:00:00Z" }), false);
  assert.equal(recent.count({ now: "2026-01-12T00:00:00Z" }), 0n);

  // toLocal({ now }) default anchor can be overridden on terminal
  const anchored = tbl.toLocal({ now: "2026-01-12T00:00:00Z" }).filter((r) => r.ts.ge(ago("12h")));
  assert.equal(anchored.exists(), false);
  assert.equal(anchored.count(), 0n);
  assert.equal(anchored.exists({ now: "2026-01-10T00:00:00Z" }), true);
  assert.equal(anchored.count({ now: "2026-01-10T00:00:00Z" }), 2n);

  // expect() law checks execute on exists() and count()
  const violated = lf.expect(law.unique("sym"), { check: true });
  assert.equal(codeOf(() => violated.exists()), "E-LAW");
  assert.equal(codeOf(() => violated.count()), "E-LAW");
});

test("L2, L8, L10, S2, S4, S5, S8, S16 [fixture]: #569 LocalFrame composition sugar matches ClickHouse across fillNull, dropNull, cast, assignEach, countBy, groupBy, topN, mixed select, selectMatching, ratio-safe withTotals, pivot, and resample E-ROLE (decision 0188)", async () => {
  const tblName = `chdf_local_569_${Date.now().toString(36)}`;
  db.exec(`CREATE TABLE default.${tblName} (
    id UInt32,
    grp String,
    sub Nullable(String),
    status Enum8('open' = 1, 'closed' = 2),
    num Float64,
    den Float64,
    opt_val Nullable(Float64),
    score Int32,
    ts DateTime64(3, 'UTC'),
    yr UInt16
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO default.${tblName} VALUES
    (1, 'A', 'x',  'open',   10.0,  2.0,  1.5, 90, '2026-01-01 01:00:00.000', 2025),
    (2, 'A', 'y',  'closed', 30.0, 10.0, NULL, 80, '2026-01-01 12:00:00.000', 2026),
    (3, 'A', NULL, 'open',   20.0,  8.0,  2.5, 80, '2026-01-02 03:00:00.000', 2026),
    (4, 'B', 'x',  'closed', 40.0,  4.0,  3.0, 90, '2026-01-01 05:00:00.000', 2025),
    (5, 'B', 'z',  'closed', 60.0, 16.0, NULL, 70, '2026-01-02 06:00:00.000', 2026)`);

  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const remote = conn.attach(
      tableRef("default", tblName, {
        id: t.UInt32,
        grp: t.String,
        sub: t.Nullable(t.String),
        status: t.Enum("open", "closed"),
        num: t.Float64,
        den: t.Float64,
        opt_val: t.Nullable(t.Float64),
        score: t.Int32,
        ts: t.DateTime64(3, "UTC"),
        yr: t.UInt16,
      }),
    );
    const fetched = await remote.sortBy("id").collect();
    const lf = toLocal(fetched);

    const pairs = [
      [
        "fillNull record",
        remote.fillNull({ opt_val: 0, sub: "none" }).sortBy("id"),
        lf.fillNull({ opt_val: 0, sub: "none" }).sortBy("id"),
      ],
      [
        "fillNull callback",
        remote.fillNull((r) => ({ opt_val: r.num })).sortBy("id"),
        lf.fillNull((r) => ({ opt_val: r.num })).sortBy("id"),
      ],
      [
        "dropNull named",
        remote.dropNull("opt_val").sortBy("id"),
        lf.dropNull("opt_val").sortBy("id"),
      ],
      [
        "dropNull 0-arg",
        remote.dropNull().sortBy("id"),
        lf.dropNull().sortBy("id"),
      ],
      [
        "cast",
        remote.cast({ score: t.Float64, yr: t.String }).sortBy("id"),
        lf.cast({ score: t.Float64, yr: t.String }).sortBy("id"),
      ],
      [
        "assignEach explicit array",
        remote.assignEach(["num", "den"], (c) => c.mul(2)).sortBy("id"),
        lf.assignEach(["num", "den"], (c) => c.mul(2)).sortBy("id"),
      ],
      [
        "assignEach regex",
        remote.assignEach(/^opt_/, (c) => c.fillNull(-1)).sortBy("id"),
        lf.assignEach(/^opt_/, (c) => c.fillNull(-1)).sortBy("id"),
      ],
      [
        "countBy default",
        remote.countBy("grp"),
        lf.countBy("grp"),
      ],
      [
        "countBy dropNull + custom as",
        remote.countBy("sub", { as: "rows", dropNull: true }),
        lf.countBy("sub", { as: "rows", dropNull: true }),
      ],
      [
        "variadic groupBy + count()",
        remote.groupBy("grp", "status").count("n").sortBy("grp", "status"),
        lf.groupBy("grp", "status").count("n").sortBy("grp", "status"),
      ],
      [
        "mixed groupBy (existing + computed)",
        remote.groupBy("grp", { day: (r) => r.ts.dt.floor("1d") }).agg((r) => ({ s: r.num.sum(), n: count() })).sortBy("grp", "day"),
        lf.groupBy("grp", { day: (r) => r.ts.dt.floor("1d") }).agg((r) => ({ s: r.num.sum(), n: count() })).sortBy("grp", "day"),
      ],
      [
        "topN global no ties",
        remote.topN(2, [desc("score"), "id"]).select("id", "score"),
        lf.topN(2, [desc("score"), "id"]).select("id", "score"),
      ],
      [
        "topN grouped no ties",
        remote.topN(2, [desc("score"), "id"], { by: "grp" }).select("grp", "id", "score").sortBy("grp", "id"),
        lf.topN(2, [desc("score"), "id"], { by: "grp" }).select("grp", "id", "score").sortBy("grp", "id"),
      ],
      [
        "topN grouped with ties",
        remote.topN(2, desc("score"), { by: "grp", ties: true }).select("grp", "id", "score").sortBy("grp", "id"),
        lf.topN(2, desc("score"), { by: "grp", ties: true }).select("grp", "id", "score").sortBy("grp", "id"),
      ],
      [
        "mixed select",
        remote.select("id", "grp", { rate: (r) => r.num.div(r.den).round(2), alias_s: "status", bonus: expr`score + 10` }).sortBy("id"),
        lf.select("id", "grp", { rate: (r) => r.num.div(r.den).round(2), alias_s: "status", bonus: expr`score + 10` }).sortBy("id"),
      ],
      [
        "selectMatching",
        remote.selectMatching(/^(id|grp|status)$/).sortBy("id"),
        lf.selectMatching(/^(id|grp|status)$/).sortBy("id"),
      ],
      [
        "ratio-safe withTotals() after sortBy",
        remote.groupBy("grp").agg((r) => ({ total_num: r.num.sum(), rate: r.num.sum().div(r.den.sum()).round(2), uniq_sub: r.sub.nunique() })).sortBy(desc("total_num")).withTotals(),
        lf.groupBy("grp").agg((r) => ({ total_num: r.num.sum(), rate: r.num.sum().div(r.den.sum()).round(2), uniq_sub: r.sub.nunique() })).sortBy(desc("total_num")).withTotals(),
      ],
      [
        "groupBy().withTotals().count() with dropNull",
        remote.groupBy("sub", { dropNull: true }).count("n").sortBy("sub").withTotals(),
        lf.groupBy("sub", { dropNull: true }).count("n").sortBy("sub").withTotals(),
      ],
      [
        "withTotals() on empty input",
        remote.filter((r) => r.id.gt(999)).groupBy("grp").agg((r) => ({ n: count(), s: r.num.sum() }), { totals: true }),
        lf.filter((r) => r.id.gt(999)).groupBy("grp").agg((r) => ({ n: count(), s: r.num.sum() }), { totals: true }),
      ],
      [
        "withTotals() with __chdf_is_total measure collision",
        remote.groupBy("grp").agg(() => ({ __chdf_is_total: count() })).sortBy("grp").withTotals(),
        lf.groupBy("grp").agg(() => ({ __chdf_is_total: count() })).sortBy("grp").withTotals(),
      ],
      [
        "pivot Enum auto-inferred + sortBy + withTotals",
        remote.pivot({ by: "grp", on: "status", total: true }).sortBy("grp").withTotals(),
        lf.pivot({ by: "grp", on: "status", total: true }).sortBy("grp").withTotals(),
      ],
      [
        "pivot numeric values + composite ratio agg + total",
        remote.pivot({ by: "grp", on: "yr", values: [2025, 2026], agg: (r) => r.num.sum().div(r.den.sum().nullIf(0)).round(2), total: "overall" }).sortBy("grp"),
        lf.pivot({ by: "grp", on: "yr", values: [2025, 2026], agg: (r) => r.num.sum().div(r.den.sum().nullIf(0)).round(2), total: "overall" }).sortBy("grp"),
      ],
      [
        "pivot ungrouped",
        remote.pivot({ on: "status", total: true }),
        lf.pivot({ on: "status", total: true }),
      ],
    ] as const;

    for (const [label, rem, loc] of pairs) {
      assertCloseTables(await rem.collect(), loc.collect(), label);
    }

    // dropNull proves law.notNull in LocalFrame ledger too!
    const provedLocal = lf.dropNull("opt_val").expect(law.notNull("opt_val"));
    assert.equal(provedLocal.ledger().laws[0]?.verdict, "proved");

    // LocalFrame.resample() without { on } throws E-ROLE (local frames carry no eventTime role).
    assert.equal(codeOf(() => lf.resample("1d")), "E-ROLE");
    assert.equal(codeOf(() => lf.resample("1d", { by: "grp" })), "E-ROLE");

    // Error parity on LocalFrame
    assert.equal(codeOf(() => lf.selectMatching(/^zz_nothing$/)), "E-TYPE");
    assert.equal(codeOf(() => lf.withTotals()), "E-TYPE");
    assert.equal(codeOf(() => lf.agg(() => ({ n: count() })).withTotals()), "E-TYPE");
    assert.equal(codeOf(() => lf.pivot({ by: "grp", on: "grp" } as never)), "E-TYPE");
    assert.equal(codeOf(() => lf.pivot({ on: "status", agg: (r) => r.num as never })), "E-COMBO");
    assert.equal(codeOf(() => lf.pivot({ by: "grp", on: "status", total: "open" })), "E-DUPCOL");
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }
});

test("L1, L10 [fixture]: (decision 0191, #577) LocalFrame.expect() supports array and variadic laws with shared options and dynamic law.in()", () => {
  const tbl = fromRows(
    [
      { id: 1, sym: "AAPL", qty: 10 },
      { id: 2, sym: "MSFT", qty: 20 },
      { id: 3, sym: "NVDA", qty: 30 },
    ],
    { columns: { id: t.Int32, sym: t.String, qty: t.Int32 } },
  );
  const lf = tbl.toLocal();
  const allowedSyms: string[] = ["AAPL", "MSFT", "NVDA"];

  // Array and variadic expect() with { check: true } pass when all laws hold and match chained ledger.
  const chained = lf
    .expect(law.unique("id"), { check: true })
    .expect(law.notNull("sym"), { check: true })
    .expect(law.in("sym", allowedSyms), { check: true });
  const arrChecked = lf.expect([law.unique("id"), law.notNull("sym"), law.in("sym", allowedSyms)], { check: true });
  const varChecked = lf.expect(law.unique("id"), law.notNull("sym"), law.in("sym", allowedSyms), { check: true });

  assert.equal(arrChecked.count(), 3n);
  assert.equal(varChecked.count(), 3n);
  assert.deepEqual(arrChecked.ledger(), chained.ledger());
  assert.deepEqual(varChecked.ledger(), chained.ledger());

  // Variadic without options (proved laws) and with { assume: true }.
  const proved = lf.expect(law.notNull("id"), law.notNull("sym"));
  assert.equal(proved.ledger().laws.length, 2);
  assert.equal(proved.ledger().laws.every((l) => l.verdict === "proved"), true);

  const assumed = lf.expect(law.unique("sym"), law.between("qty", 1, 100), { assume: true });
  assert.equal(assumed.ledger().laws.length, 2);
  assert.equal(assumed.ledger().laws.every((l) => l.verdict === "assumed"), true);
  assert.equal(assumed.collect().numRows, 3);

  // Runtime check failure on second law in array / variadic form raises E-LAW.
  const narrowed: string[] = ["AAPL", "MSFT"];
  assert.equal(codeOf(() => lf.expect([law.unique("id"), law.in("sym", narrowed)], { check: true }).collect()), "E-LAW");
  assert.equal(codeOf(() => lf.expect(law.unique("id"), law.in("sym", narrowed), { check: true }).collect()), "E-LAW");

  // Malformed LocalFrame.expect() calls fail with E-TYPE.
  assert.equal(codeOf(() => (lf.expect as any)()), "E-TYPE");
  assert.equal(codeOf(() => lf.expect([])), "E-TYPE");
  assert.equal(codeOf(() => (lf.expect as any)([law.notNull("id")], { assume: true }, "extra")), "E-TYPE");
  assert.equal(codeOf(() => (lf.expect as any)(law.notNull("id"), law.unique("id"), { bad: true })), "E-TYPE");
});

test("L9, L10, S3, S8, S14, S27 [fixture]: (decision 0184, #574) toLocal() parity for 3-arg when, divOrNull/divOrZero/rsub/rdiv, finiteness, tryCast, notIn, eqNullSafe, all/any, concat/concatWs, agoDate, str.icontains/Expr, arr.contains, dt.toUnixTimestamp, endOfMonth/endOfWeek, and widened fillNull", () => {
  const tbl = fromRows(
    [
      {
        id: 1,
        opt_i32: 10,
        big: 100n,
        num: 10.0,
        den: 2.0,
        opt_f: 1.5,
        raw: "42.5",
        s: "Hello World",
        needle: "WORLD",
        opt_s: "a",
        tags: ["alpha", "beta"],
        d: "2026-01-07", // Wednesday
        ts: "2026-01-07T15:30:00.123Z",
      },
      {
        id: 2,
        opt_i32: null,
        big: 200n,
        num: 1.0,
        den: 0.0,
        opt_f: null,
        raw: "NaN",
        s: "ClickHouse",
        needle: "house",
        opt_s: null,
        tags: ["ClickHouse", "sql"],
        d: "1969-12-31", // pre-1970 Wednesday
        ts: "1969-12-31T23:59:59.500Z",
      },
      {
        id: 3,
        opt_i32: null,
        big: 300n,
        num: 0.0,
        den: 0.0,
        opt_f: Number.NaN,
        raw: "bad",
        s: "Alpha",
        needle: "zzz",
        opt_s: "",
        tags: [],
        d: "2024-02-15", // leap year Thursday
        ts: "2024-02-15T00:00:00.000Z",
      },
    ],
    {
      columns: {
        id: t.Int32,
        opt_i32: t.Nullable(t.Int32),
        big: t.Int64,
        num: t.Float64,
        den: t.Float64,
        opt_f: t.Nullable(t.Float64),
        raw: t.String,
        s: t.String,
        needle: t.String,
        opt_s: t.Nullable(t.String),
        tags: t.Array(t.String),
        d: t.Date32,
        ts: t.DateTime64(3, "UTC"),
      },
    },
  );

  const res = tbl
    .toLocal({ now: "2026-01-10T00:00:00Z" })
    .assign((r) => ({
      w3: when(r.id.eq(1), "one", "other"),
      w3_omit: when(r.id.eq(1), "one"),
      d_null: r.num.divOrNull(r.den),
      d_zero: r.num.divOrZero(r.den),
      r_sub: r.id.rsub(10),
      r_div: r.den.rdiv(10),
      fin: r.num.div(r.den).isFinite(),
      inf: r.num.div(r.den).isInfinite(),
      fin_null: r.num.div(r.den).finiteOrNull(),
      opt_fin: r.opt_f.isFinite(),
      tc_f: r.raw.tryCast(t.Float64),
      tc_f_clean: r.raw.tryCast(t.Float64).finiteOrNull(),
      tc_i: r.raw.tryCast(t.Int64),
      tc_b: when(r.id.eq(1), "true", "bad").tryCast(t.Bool),
      eq_ns_null: r.opt_f.eqNullSafe(lit(null, t.Float64)),
      eq_ns_self: r.opt_f.eqNullSafe(r.opt_f),
      not_in: r.id.notIn([2]),
      all_ok: all(r.id.ge(1), undefined, r.id.le(2)),
      any_ok: any(undefined, r.id.eq(2), r.id.eq(3)),
      c_all: concat("#", r.id, ":", r.opt_s),
      c_ws: concatWs("-", r.opt_s, r.s, r.id),
      ic_lit: r.s.str.icontains("WORLD"),
      ic_col: r.s.str.icontains(r.needle),
      has_col: r.tags.arr.contains(r.s),
      eom: r.d.endOfMonth(),
      eow: r.d.endOfWeek(),
      eow_ts: r.ts.dt.endOfWeek({ tz: "UTC" }),
      ux_s: r.ts.dt.toUnixTimestamp(),
      ux_ms: r.ts.dt.toUnixTimestamp("ms"),
      ux_d: r.d.dt.toUnixTimestamp("s"),
      recent: r.d.ge(agoDate("7d", { tz: "UTC" })),
      widen_f: r.opt_i32.fillNull(r.num),
      widen_i64: r.opt_i32.fillNull(r.big),
    }))
    .sortBy("id")
    .collect();

  const rows = [...res.rows()];
  assert.equal(rows.length, 3);
  // Row 1
  assert.equal(rows[0]!["w3"], "one");
  assert.equal(rows[0]!["w3_omit"], "one");
  assert.equal(rows[0]!["d_null"], 5);
  assert.equal(rows[0]!["d_zero"], 5);
  assert.equal(rows[0]!["r_sub"], 9n);
  assert.equal(rows[0]!["r_div"], 5);
  assert.equal(rows[0]!["fin"], true);
  assert.equal(rows[0]!["inf"], false);
  assert.equal(rows[0]!["fin_null"], 5);
  assert.equal(rows[0]!["opt_fin"], true);
  assert.equal(rows[0]!["tc_f"], 42.5);
  assert.equal(rows[0]!["tc_f_clean"], 42.5);
  assert.equal(rows[0]!["tc_i"], null); // 42.5 is not an exact integer
  assert.equal(rows[0]!["tc_b"], true);
  assert.equal(rows[0]!["eq_ns_null"], false);
  assert.equal(rows[0]!["eq_ns_self"], true);
  assert.equal(rows[0]!["not_in"], true);
  assert.equal(rows[0]!["all_ok"], true);
  assert.equal(rows[0]!["any_ok"], false);
  assert.equal(rows[0]!["c_all"], "#1:a");
  assert.equal(rows[0]!["c_ws"], "a-Hello World-1");
  assert.equal(rows[0]!["ic_lit"], true);
  assert.equal(rows[0]!["ic_col"], true);
  assert.equal(rows[0]!["has_col"], false);
  assert.equal(String(rows[0]!["eom"]), "2026-01-31");
  assert.equal(String(rows[0]!["eow"]), "2026-01-11");
  assert.equal(String(rows[0]!["eow_ts"]), "2026-01-11");
  assert.equal(rows[0]!["ux_s"], 1767799800n);
  assert.equal(rows[0]!["ux_ms"], 1767799800123n);
  assert.equal(rows[0]!["ux_d"], 1767744000n);
  assert.equal(rows[0]!["recent"], true);
  assert.equal(rows[0]!["widen_f"], 10);
  assert.equal(rows[0]!["widen_i64"], 10n);

  // Row 2: 1/0 = +Inf, opt_f = null, raw = "NaN", pre-1970 date
  assert.equal(rows[1]!["w3"], "other");
  assert.equal(rows[1]!["w3_omit"], null);
  assert.equal(rows[1]!["d_null"], null);
  assert.equal(rows[1]!["d_zero"], 0);
  assert.equal(rows[1]!["fin"], false);
  assert.equal(rows[1]!["inf"], true);
  assert.equal(rows[1]!["fin_null"], null);
  assert.equal(rows[1]!["opt_fin"], null);
  assert.ok(Number.isNaN(rows[1]!["tc_f"] as number));
  assert.equal(rows[1]!["tc_f_clean"], null);
  assert.equal(rows[1]!["tc_b"], null);
  assert.equal(rows[1]!["eq_ns_null"], true);
  assert.equal(rows[1]!["eq_ns_self"], true); // NULL <=> NULL is true
  assert.equal(rows[1]!["not_in"], false);
  assert.equal(rows[1]!["c_all"], null); // concat propagates NULL
  assert.equal(rows[1]!["c_ws"], "ClickHouse-2"); // concatWs skips NULL
  assert.equal(rows[1]!["ic_col"], true);
  assert.equal(rows[1]!["has_col"], true);
  assert.equal(String(rows[1]!["eom"]), "1969-12-31");
  assert.equal(String(rows[1]!["eow"]), "1970-01-04");
  assert.equal(rows[1]!["ux_ms"], -500n);
  assert.equal(rows[1]!["ux_d"], -86400n);
  assert.equal(rows[1]!["recent"], false);
  assert.equal(rows[1]!["widen_f"], 1);
  assert.equal(rows[1]!["widen_i64"], 200n);

  // Row 3: 0/0 = NaN, opt_f = NaN (NaN <=> NaN is false per S27!), opt_s = "" (preserved by concatWs!)
  assert.equal(rows[2]!["d_null"], null);
  assert.equal(rows[2]!["d_zero"], 0);
  assert.equal(rows[2]!["fin"], false);
  assert.equal(rows[2]!["inf"], false); // NaN is not infinite
  assert.equal(rows[2]!["fin_null"], null);
  assert.equal(rows[2]!["opt_fin"], false);
  assert.equal(rows[2]!["tc_f"], null);
  assert.equal(rows[2]!["eq_ns_null"], false);
  assert.equal(rows[2]!["eq_ns_self"], false); // NaN <=> NaN is false per S27
  assert.equal(rows[2]!["c_ws"], "-Alpha-3"); // empty string "" is kept!
  assert.equal(String(rows[2]!["eom"]), "2024-02-29"); // leap year!
  assert.equal(String(rows[2]!["eow"]), "2024-02-18");

  // Agg-grain 3-arg when(), divOrNull, divOrZero, finiteOrNull in toLocal()
  const aggRes = tbl
    .toLocal()
    .agg((r) => ({
      w: when(count().gt(2), "many", "few"),
      fin: r.num.sum().div(0).finiteOrNull(),
      d_null: r.num.sum().divOrNull(0),
      d_zero: r.num.sum().divOrZero(0),
    }))
    .one();
  assert.equal(aggRes["w"], "many");
  assert.equal(aggRes["fin"], null);
  assert.equal(aggRes["d_null"], null);
  assert.equal(aggRes["d_zero"], 0);
});

test("L8, L9, S6, S8, S9, S17, S20 [fixture]: (decision 0189, #571) toLocal() matches ClickHouse for window(), single-call rankings, lag/lead + default, mapped asofJoin, crossJoin, fullJoin, and inline join select", async () => {
  const tSeries = "local_571_series";
  const tQuotes = "local_571_quotes";
  const tScen = "local_571_scen";
  const tEmpty = "local_571_empty";
  db.exec(`DROP TABLE IF EXISTS default.${tSeries}`);
  db.exec(`DROP TABLE IF EXISTS default.${tQuotes}`);
  db.exec(`DROP TABLE IF EXISTS default.${tScen}`);
  db.exec(`DROP TABLE IF EXISTS default.${tEmpty}`);
  db.exec(`
    CREATE TABLE default.${tSeries} (
      sym String,
      venue String,
      ts DateTime('UTC'),
      seq UInt32,
      px Int32,
      opt_px Nullable(Int32)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${tSeries} VALUES
      ('A', 'X', '2026-01-01 00:00:01', 1, 10, 10),
      ('A', 'X', '2026-01-01 00:00:02', 2, 20, NULL),
      ('A', 'X', '2026-01-01 00:00:03', 3, 30, 30),
      ('B', 'Y', '2026-01-01 00:00:01', 1, 50, NULL),
      ('B', 'Y', '2026-01-01 00:00:02', 2, 50, 60)
  `);
  db.exec(`
    CREATE TABLE default.${tQuotes} (
      ticker String,
      exchange String,
      q_ts DateTime('UTC'),
      q_seq UInt32,
      bid Int32,
      ask Int32
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${tQuotes} VALUES
      ('A', 'X', '2026-01-01 00:00:01', 1, 9,  11),
      ('A', 'X', '2026-01-01 00:00:01', 2, 10, 12),
      ('A', 'X', '2026-01-01 00:00:03', 1, 29, 31),
      ('B', 'Y', '2026-01-01 00:00:02', 1, 49, 51)
  `);
  db.exec(`
    CREATE TABLE default.${tScen} (
      scen String,
      sym String,
      mult Int32,
      note String
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${tScen} VALUES
      ('base', 'A', 1, 'n1'),
      ('stress', 'C', 2, 'n2')
  `);
  db.exec(`
    CREATE TABLE default.${tEmpty} (
      scen String,
      mult Int32
    ) ENGINE = Memory
  `);

  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const sSchema = {
      sym: t.String,
      venue: t.String,
      ts: t.DateTime("UTC"),
      seq: t.UInt32,
      px: t.Int32,
      opt_px: t.Nullable(t.Int32),
    };
    const qSchema = {
      ticker: t.String,
      exchange: t.String,
      q_ts: t.DateTime("UTC"),
      q_seq: t.UInt32,
      bid: t.Int32,
      ask: t.Int32,
    };
    const scSchema = {
      scen: t.String,
      sym: t.String,
      mult: t.Int32,
      note: t.String,
    };
    const eSchema = {
      scen: t.String,
      mult: t.Int32,
    };

    const remSeries = conn.attach(tableRef("default", tSeries, sSchema).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" }));
    const remQuotes = conn.attach(tableRef("default", tQuotes, qSchema).withRoles({ entityKeys: ["ticker", "exchange"], eventTime: "q_ts", tieBreakSeq: "q_seq" }));
    const remScen = conn.attach(tableRef("default", tScen, scSchema));
    const remEmpty = conn.attach(tableRef("default", tEmpty, eSchema));

    const locSeries = toLocal(await remSeries.collect());
    const locQuotes = toLocal(await remQuotes.collect());
    const locScen = toLocal(await remScen.collect());
    const locEmpty = toLocal(await remEmpty.collect());

    const wSym = window({ by: "sym", orderBy: ["ts", "seq"] });
    const wRoll2 = window({ by: "sym", orderBy: ["ts", "seq"], rows: 2, minPeriods: 1 });

    const pairs = [
      [
        "window() + bound/single-call rankings + lag/lead with out-of-bounds default",
        remSeries
          .select((r) => ({
            sym: r.sym,
            seq: r.seq,
            rn: wSym.rowNumber(),
            rk: rank({ by: "sym", orderBy: desc("px") }),
            dr: denseRank({ by: "sym", orderBy: desc("px") }),
            nt: ntile(2, wSym),
            pr: wSym.percentRank().round(4),
            cd: wSym.cumeDist().round(4),
            nv2: nthValue(r.px, 2, wSym),
            sum_over: r.px.sum().over(wSym),
            sum_cum: r.px.sum().cum(wSym),
            sum_roll2: r.px.sum().over(wRoll2),
            lag_px: r.px.lag(1, { ...wSym, default: 99 }),
            lead_px: r.px.lead(1, { ...wSym, default: -1 }),
            lag_opt: r.opt_px.lag(1, { ...wSym, default: 99 }),
            lead_opt: r.opt_px.lead(1, { ...wSym, default: -1 }),
          }))
          .sortBy("sym", "seq"),
        locSeries
          .select((r) => ({
            sym: r.sym,
            seq: r.seq,
            rn: wSym.rowNumber(),
            rk: rank({ by: "sym", orderBy: desc("px") }),
            dr: denseRank({ by: "sym", orderBy: desc("px") }),
            nt: ntile(2, wSym),
            pr: wSym.percentRank().round(4),
            cd: wSym.cumeDist().round(4),
            nv2: nthValue(r.px, 2, wSym),
            sum_over: r.px.sum().over(wSym),
            sum_cum: r.px.sum().cum(wSym),
            sum_roll2: r.px.sum().over(wRoll2),
            lag_px: r.px.lag(1, { ...wSym, default: 99 }),
            lead_px: r.px.lead(1, { ...wSym, default: -1 }),
            lag_opt: r.opt_px.lag(1, { ...wSym, default: 99 }),
            lead_opt: r.opt_px.lead(1, { ...wSym, default: -1 }),
          }))
          .sortBy("sym", "seq"),
      ],
      [
        "asofJoin mapped/mixed keys + inline select",
        remSeries
          .asofJoin(remQuotes, {
            on: [{ sym: "ticker" }, { venue: "exchange" }],
            time: ["ts", "q_ts"],
            tieBreak: "q_seq",
            select: { best_bid: "bid" },
          })
          .select("sym", "seq", "best_bid")
          .sortBy("sym", "seq"),
        locSeries
          .asofJoin(locQuotes, {
            on: [{ sym: "ticker" }, { venue: "exchange" }],
            time: ["ts", "q_ts"],
            tieBreak: "q_seq",
            select: { best_bid: "bid" },
          })
          .select("sym", "seq", "best_bid")
          .sortBy("sym", "seq"),
      ],
      [
        "crossJoin with where + suffix + inline select",
        remSeries
          .filter((r) => r.seq.eq(1))
          .crossJoin(remScen, {
            where: (l, r) => l.sym.ne(r.sym).and(r.note.ne("")),
            suffix: "_sc",
            select: { scenario: "scen", factor: "mult" },
          })
          .select("sym", "scenario", "factor")
          .sortBy("sym", "scenario"),
        locSeries
          .filter((r) => r.seq.eq(1))
          .crossJoin(locScen, {
            where: (l, r) => l.sym.ne(r.sym).and(r.note.ne("")),
            suffix: "_sc",
            select: { scenario: "scen", factor: "mult" },
          })
          .select("sym", "scenario", "factor")
          .sortBy("sym", "scenario"),
      ],
      [
        "crossJoin against empty right table",
        remSeries.crossJoin(remEmpty, { select: ["scen"] }),
        locSeries.crossJoin(locEmpty, { select: ["scen"] }),
      ],
      [
        "fullJoin with inline select",
        remSeries
          .groupBy("sym")
          .agg((r) => ({ max_px: r.px.max() }))
          .fullJoin(remScen, { on: "sym", select: { scenario: "scen" } })
          .sortBy("sym"),
        locSeries
          .groupBy("sym")
          .agg((r) => ({ max_px: r.px.max() }))
          .fullJoin(locScen, { on: "sym", select: { scenario: "scen" } })
          .sortBy("sym"),
      ],
      [
        "leftJoin with inline select + where on non-selected right col",
        remSeries
          .groupBy("sym")
          .agg((r) => ({ max_px: r.px.max() }))
          .leftJoin(remScen, { on: "sym", where: (_l, r) => r.note.eq("n1"), select: ["mult"] })
          .sortBy("sym"),
        locSeries
          .groupBy("sym")
          .agg((r) => ({ max_px: r.px.max() }))
          .leftJoin(locScen, { on: "sym", where: (_l, r) => r.note.eq("n1"), select: ["mult"] })
          .sortBy("sym"),
      ],
    ] as const;

    for (const [label, rem, loc] of pairs) {
      assertCloseTables(await rem.collect(), loc.collect(), label);
    }

    // Verify in-partition NULL preservation explicitly on LocalFrame
    const lagCheck = locSeries
      .filter({ sym: "A" })
      .select((r) => ({ seq: r.seq, lag_opt: r.opt_px.lag(1, { ...wSym, default: 99 }) }))
      .sortBy("seq")
      .collect()
      .toObjects();
    assert.deepEqual(lagCheck, [
      { seq: 1, lag_opt: 99 },
      { seq: 2, lag_opt: 10 },
      { seq: 3, lag_opt: null },
    ]);

    // Error parity on LocalFrame
    assert.equal(codeOf(() => locSeries.crossJoin(locScen, { select: [] })), "E-TYPE");
    assert.equal(codeOf(() => locSeries.leftJoin(locScen, { on: "sym", select: ["nope"] as never })), "E-NAME");
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tSeries}`);
    db.exec(`DROP TABLE IF EXISTS default.${tQuotes}`);
    db.exec(`DROP TABLE IF EXISTS default.${tScen}`);
    db.exec(`DROP TABLE IF EXISTS default.${tEmpty}`);
  }
});

test("L9, L10, S3, S4, S5 [fixture]: (decision 0193, #580) toLocal() matches ClickHouse for centered/forward roll, quantiles, topK, windowFunnel (all 5 modes), unpivot, withRollup/withCube, and pure deterministic sample()", async () => {
  const tEv = "local_580_ev";
  const tUnp = "local_580_unp";
  db.exec(`DROP TABLE IF EXISTS default.${tEv}`);
  db.exec(`DROP TABLE IF EXISTS default.${tUnp}`);
  db.exec(`
    CREATE TABLE default.${tEv} (
      grp String,
      sub String,
      seq UInt32,
      ts Nullable(DateTime64(3, 'UTC')),
      t_int Int64,
      px Nullable(Float64),
      tag Nullable(String),
      c1 Bool,
      c2 Nullable(Bool),
      c3 Bool
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${tEv} VALUES
      ('A', 'x', 1, '2026-01-01 00:00:00.000', 10, 10.0, 'red',  true,  false, false),
      ('A', 'x', 2, '2026-01-01 00:30:00.000', 20, 20.0, 'red',  false, true,  false),
      ('A', 'y', 3, '2026-01-01 01:00:00.000', 20, 30.0, 'blue', true,  true,  false),
      ('A', 'y', 4, '2026-01-01 02:00:00.000', 30, 40.0, NULL,   false, false, true),
      ('A', 'y', 5, NULL,                      40, 50.0, 'red',  true,  true,  true),
      ('B', 'x', 1, '2026-01-01 00:00:00.000',  5, nan,  'green', true,  NULL,  false),
      ('B', 'x', 2, '2026-01-01 00:10:00.000',  7, nan,  'green', false, true,  true),
      ('B', 'y', 3, '2026-01-01 00:10:00.000',  7, nan,  NULL,    true,  false, true),
      ('C', 'z', 1, '2026-01-01 00:00:00.000',  1, NULL, NULL,    false, false, false)
  `);
  db.exec(`
    CREATE TABLE default.${tUnp} (
      id Int32,
      sym String,
      a Int32,
      b Float64,
      c Nullable(Float64)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${tUnp} VALUES
      (1, 'AAPL', 10, 10.5, 11.25),
      (2, 'MSFT', 20, 20.5, NULL)
  `);

  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const evSchema = {
      grp: t.String,
      sub: t.String,
      seq: t.UInt32,
      ts: t.Nullable(t.DateTime64(3, "UTC")),
      t_int: t.Int64,
      px: t.Nullable(t.Float64),
      tag: t.Nullable(t.String),
      c1: t.Bool,
      c2: t.Nullable(t.Bool),
      c3: t.Bool,
    };
    const unpSchema = {
      id: t.Int32,
      sym: t.String,
      a: t.Int32,
      b: t.Float64,
      c: t.Nullable(t.Float64),
    };
    const remEv = conn.attach(tableRef("default", tEv, evSchema)).expect(law.unique("grp", "seq"), { check: true });
    const locEv = toLocal(await remEv.collect()).expect(law.unique("grp", "seq"), { check: true });
    const remUnp = conn.attach(tableRef("default", tUnp, unpSchema));
    const locUnp = toLocal(await remUnp.collect());

    // 1. Centered & forward roll (rows & time, with & without minPeriods, closed: right & both)
    const buildRoll = (f: typeof remEv | typeof locEv) =>
      (f as typeof remEv)
        .select((r) => ({
          grp: r.grp,
          seq: r.seq,
          c_row: r.px.mean().roll({ preceding: 1, following: 1, by: "grp", orderBy: "seq" }),
          f_row: r.px.sum().roll({ preceding: 0, following: 2, by: "grp", orderBy: "seq", minPeriods: 2 }),
          c_time_r: r.px.mean().roll({ preceding: "1h", following: "30m", on: "ts", by: "grp", closed: "right" }),
          c_time_b: r.px.mean().roll({ preceding: "1h", following: "30m", on: "ts", by: "grp", closed: "both", minPeriods: 2 }),
          f_time: r.px.sum().roll({ preceding: "0ns", following: "1h", on: "ts", by: "grp", closed: "both" }),
        }))
        .sortBy("grp", "seq");
    assertCloseTables(await buildRoll(remEv).collect(), buildRoll(locEv).collect() as unknown as Table, "centered/forward roll");

    // 2. quantiles(), topK(), windowFunnel() (all 5 modes + int timestamps + nullable conds + empty/all-NaN)
    const buildAgg = (f: typeof remEv | typeof locEv) =>
      (f as typeof remEv)
        .groupBy("grp")
        .agg((r) => ({
          qs: r.px.quantiles([0.25, 0.5, 0.75]),
          qs_w: r.px.quantiles([0.5]).where(r.seq.gt(1)),
          tk: r.tag.topK(1),
          tk_bool: r.c1.topK(2),
          wf_def: windowFunnel("2h", r.ts, r.c1, r.c2, r.c3),
          wf_dedup: windowFunnel({ window: "2h", on: r.ts, conditions: [r.c1, r.c2, r.c3], mode: "strict_deduplication" }),
          wf_ord: windowFunnel({ window: "2h", on: r.ts, conditions: [r.c1, r.c2, r.c3], mode: "strict_order" }),
          wf_inc: windowFunnel({ window: "2h", on: r.ts, conditions: [r.c1, r.c2, r.c3], mode: "strict_increase" }),
          wf_once: windowFunnel({ window: "2h", on: r.ts, conditions: [r.c1, r.c2, r.c3], mode: "strict_once" }),
          wf_int: windowFunnel({ window: 15, on: r.t_int, conditions: [r.c1, r.c2, r.c3], mode: "strict_once" }),
        }))
        .sortBy("grp");
    assert.deepEqual(
      canonicalRows(buildAgg(locEv).collect() as unknown as Table),
      canonicalRows(await buildAgg(remEv).collect()),
    );

    // 3. unpivot() widening & Nullable parity
    const buildUnp1 = (f: typeof remUnp | typeof locUnp) =>
      (f as typeof remUnp).unpivot({ columns: ["a", "b"] }).sortBy("id", "name");
    assertCloseTables(await buildUnp1(remUnp).collect(), buildUnp1(locUnp).collect() as unknown as Table, "unpivot default");

    const buildUnp2 = (f: typeof remUnp | typeof locUnp) =>
      (f as typeof remUnp).unpivot({ columns: ["a", "c"], nameAs: "metric", valueAs: "val" }).sortBy("id", "metric");
    assertCloseTables(await buildUnp2(remUnp).collect(), buildUnp2(locUnp).collect() as unknown as Table, "unpivot nullable");

    // 4. withRollup() & withCube() (agg + count + empty table)
    const buildRollup = (f: typeof remEv | typeof locEv) =>
      (f as typeof remEv)
        .groupBy("grp", "sub")
        .withRollup()
        .agg((r) => ({ n: count(), sum_seq: r.seq.sum() }))
        .sortBy({ by: "grp", nulls: "last" }, { by: "sub", nulls: "last" });
    assertCloseTables(await buildRollup(remEv).collect(), buildRollup(locEv).collect() as unknown as Table, "withRollup");

    const buildCube = (f: typeof remEv | typeof locEv) =>
      (f as typeof remEv)
        .groupBy("grp", "sub")
        .withCube()
        .count("rows")
        .sortBy({ by: "grp", nulls: "last" }, { by: "sub", nulls: "last" });
    assertCloseTables(await buildCube(remEv).collect(), buildCube(locEv).collect() as unknown as Table, "withCube count");

    const emptyLoc = locEv.filter((r) => r.seq.gt(9999));
    const emptyRem = remEv.filter((r) => r.seq.gt(9999));
    assertCloseTables(
      await emptyRem.groupBy("grp", "sub").withRollup().count().collect(),
      emptyLoc.groupBy("grp", "sub").withRollup().count().collect(),
      "empty withRollup",
    );

    // 5. LocalFrame.sample(): pure (L10), deterministic, complementary offset partition, row-count target
    const sampleSrc = fromRows(
      Array.from({ length: 200 }, (_, i) => ({ id: i + 1, grp: i % 2 === 0 ? "even" : "odd" })),
      { columns: { id: t.UInt32, grp: t.String } },
    );
    const lf = toLocal(sampleSrc);
    const s1 = lf.sample(0.5).collect();
    const s1Again = lf.sample(0.5).collect();
    assert.deepEqual(s1.toObjects(), s1Again.toObjects(), "LocalFrame.sample() is deterministic and pure (L10)");
    const s2 = lf.sample(0.5, { offset: 0.5 }).collect();
    const ids1 = new Set(s1.toObjects().map((r) => r.id));
    const ids2 = new Set(s2.toObjects().map((r) => r.id));
    assert.equal(ids1.size + ids2.size, 200, "sample(0.5) + sample(0.5, { offset: 0.5 }) partition all 200 rows");
    for (const id of ids1) assert.equal(ids2.has(id), false, `disjoint partition id ${id}`);
    assert.equal(lf.sample(1).count(), 200n);
    assert.equal(lf.sample(25).count(), 25n);
    assert.equal(lf.sample(500).count(), 200n);
    assert.equal(codeOf(() => lf.sample(0)), "E-TYPE");
    assert.equal(codeOf(() => lf.sample(0.5, { offset: 1 })), "E-TYPE");
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tEv}`);
    db.exec(`DROP TABLE IF EXISTS default.${tUnp}`);
  }
});

test("§8.3 [fixture]: (decision 0200, #601) LocalFrame failed runtime checks never suggest { check: true } / { assume: true }", () => {
  const lf = toLocal(
    fromRows(
      [
        { id: 1, grp: "a", val: 10, note: "ok" },
        { id: 2, grp: "a", val: 50, note: null },
      ],
      { columns: { id: t.UInt32, grp: t.String, val: t.Int32, note: t.Nullable(t.String) } },
    ),
  );
  const cases: readonly [string, () => unknown, RegExp][] = [
    ["unique", () => lf.expect(law.unique("grp"), { check: true }).collect(), /unique\("grp"\)/],
    ["notNull", () => lf.expect(law.notNull("note"), { check: true }).collect(), /notNull\("note"\)/],
    ["between (low)", () => lf.expect(law.between("val", 20, 100), { check: true }).collect(), /between\("val"/],
    ["between (high)", () => lf.expect(law.between("val", 0, 20), { check: true }).collect(), /between\("val"/],
    ["in", () => lf.expect(law.in("grp", ["b"]), { check: true }).collect(), /in\("grp"/],
    ["matches", () => lf.expect(law.matches("grp", "^z$"), { check: true }).collect(), /matches\("grp"/],
  ];
  for (const [label, run, lawRe] of cases) {
    let caught: unknown;
    try { run(); } catch (err) { caught = err; }
    assert.ok(caught instanceof ChdfError, label);
    assert.equal(caught.code, "E-LAW", label);
    assert.match(caught.message, /Runtime check failed: data violates /, label);
    assert.match(caught.message, lawRe, label);
    assert.doesNotMatch(caught.message, /\{\s*check:\s*true\s*\}/, label);
    assert.doesNotMatch(caught.message, /\{\s*assume:\s*true\s*\}/, label);
    assert.doesNotMatch(caught.suggestion, /\{\s*check:\s*true\s*\}/, label);
    assert.doesNotMatch(caught.suggestion, /\{\s*assume:\s*true\s*\}/, label);
    assert.equal(caught.suggestion, "Correct or filter the rows that violate the law, or remove the claim if it does not hold on this data.", label);
  }

  // Compile-time unproved expect(law.unique(...)) keeps { check: true } and { assume: true } in its suggestion.
  let unproved: unknown;
  try { lf.expect(law.unique("grp")); } catch (err) { unproved = err; }
  assert.ok(unproved instanceof ChdfError && unproved.code === "E-LAW");
  assert.match(unproved.suggestion, /\{\s*check:\s*true\s*\}/);
  assert.match(unproved.suggestion, /\{\s*assume:\s*true\s*\}/);
});

test("S4, L9 [fixture]: (#614) LocalFrame compound aggregates preserve exact server-matching nullability across agg, groupBy, withTotals, pivot, and resample", async () => {
  const tblName = `chdf_local_614_agg_${Date.now().toString(36)}`;
  db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  db.exec(`
    CREATE TABLE default.${tblName} (
      grp String,
      cat String,
      ts DateTime64(3, 'UTC'),
      x Int32,
      nx Nullable(Int32),
      y Float64,
      tup Tuple(Int32, String),
      arr Array(Int32),
      mp Map(String, Int32)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.${tblName} VALUES
      ('a', 'k1', '2026-01-01 00:00:00.000', 10, 5,    2.5, (1, 'one'), [1, 2], map('k', 1)),
      ('a', 'k2', '2026-01-01 01:00:00.000', 20, NULL, 4.5, (2, 'two'), [3],    map('k', 2)),
      ('b', 'k1', '2026-01-01 00:00:00.000', 30, 15,   6.0, (3, 'tri'), [4, 5], map('k', 3))
  `);
  const ch = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["default"] });
  try {
    const ref = tableRef("default", tblName, {
      grp: t.String,
      cat: t.String,
      ts: t.DateTime64(3, "UTC"),
      x: t.Int32,
      nx: t.Nullable(t.Int32),
      y: t.Float64,
      tup: t.Tuple(t.Int32, t.String),
      arr: t.Array(t.Int32),
      mp: t.Map(t.String, t.Int32),
    });
    const remote = ch.attach(ref);
    const fetched = await remote.collect();
    const local = toLocal(fetched);

    const buildMeasures = (r: typeof remote.c) => ({
      c: count(),
      c2: count().mul(2),
      c_if2: count().where(r.x.gt(10)).mul(2),
      s1: r.x.sum().add(1),
      ns1: r.nx.sum().add(1),
      son1: r.x.sumOrNull().add(1),
      m2: r.x.mean().mul(2),
      mf: r.x.mean().fillNull(0),
      mn_mx: r.x.min().add(r.x.max()),
      div: r.x.sum().div(count()),
      div_n: r.x.mean().div(count()),
      divz: r.x.sum().divOrZero(count()),
      divn: r.x.sum().divOrNull(count()),
      fdiv: count().floordiv(2),
      mod: count().mod(2),
      cmp: count().gt(0),
      cmp_null: r.x.mean().gt(0),
      w_nn: when([[count().gt(0), r.x.sum()]], 0),
      w_n: when([[count().gt(0), r.x.sum()]]),
      w_n2: when([[count().gt(0), r.x.mean()]], 0),
      co_nn: coalesce(r.x.mean(), 0),
      gr_nn: greatest(r.x.sum(), 0),
      cast_nn: count().cast(t.Int64),
      tup_when: when([[count().gt(0), r.tup.any()]], r.tup.anyLast()),
      arr_when: when([[count().gt(0), r.x.groupArray()]], r.x.groupUniqArray()),
      mp_when: when([[count().gt(0), r.mp.any()]], r.mp.anyLast()),
      f_c2: expr`count() * 2`,
      f_m2: expr`mean(x) * 2`,
      f_cmp: expr`count() > 0`,
      f_cmp_n: expr`mean(x) > 0`,
    });

    // 1. Whole-frame agg() parity on non-empty and empty inputs (types + values).
    const rAgg = await remote.agg(buildMeasures).collect();
    const lAgg = local.agg(buildMeasures).collect();
    assert.equal(rAgg.meta.schemaDrift, undefined);
    assert.deepEqual(
      lAgg.columns.map((c) => [c.name, c.typeText]),
      rAgg.columns.map((c) => [c.name, c.typeText]),
      "ungrouped agg() column types must match ClickHouse",
    );
    assert.deepEqual(canonicalRows(lAgg), canonicalRows(rAgg));

    const rEmpty = await remote.filter((r) => r.x.gt(999)).agg(buildMeasures).collect();
    const lEmpty = local.filter((r) => r.x.gt(999)).agg(buildMeasures).collect();
    assert.deepEqual(
      lEmpty.columns.map((c) => [c.name, c.typeText]),
      rEmpty.columns.map((c) => [c.name, c.typeText]),
      "empty agg() column types must match ClickHouse",
    );

    // 2. groupBy().agg(), withTotals(), pivot(), and resample().agg() (none & linear fill).
    const rGrp = await remote.groupBy("grp").agg(buildMeasures).sortBy("grp").collect();
    const lGrp = local.groupBy("grp").agg(buildMeasures).sortBy("grp").collect();
    assert.deepEqual(
      lGrp.columns.map((c) => [c.name, c.typeText]),
      rGrp.columns.map((c) => [c.name, c.typeText]),
      "groupBy().agg() column types must match ClickHouse",
    );

    const rTot = await remote.groupBy("grp").withTotals().agg((r) => ({ c2: count().mul(2), m2: r.x.mean().mul(2) })).collect();
    const lTot = local.groupBy("grp").withTotals().agg((r) => ({ c2: count().mul(2), m2: r.x.mean().mul(2) })).collect();
    assert.deepEqual(
      lTot.columns.map((c) => [c.name, c.typeText]),
      rTot.columns.map((c) => [c.name, c.typeText]),
      "withTotals() compound aggregate types must match ClickHouse",
    );

    const lPiv = local.pivot({ by: "grp", on: "cat", values: ["k1", "k2"], agg: () => count().mul(2), total: true }).collect();
    assert.deepEqual(
      lPiv.columns.map((c) => [c.name, c.typeText]),
      [["grp", "String"], ["k1", "UInt64"], ["k2", "UInt64"], ["total", "UInt64"]],
    );

    const rRes = await remote.resample("1h", { on: "ts", by: "grp" }).agg((r) => ({ c2: count().mul(2), m2: r.x.mean().mul(2) })).sortBy("grp", "ts").collect();
    const lRes = local.resample("1h", { on: "ts", by: "grp" }).agg((r) => ({ c2: count().mul(2), m2: r.x.mean().mul(2) })).sortBy("grp", "ts").collect();
    assert.deepEqual(
      lRes.columns.map((c) => [c.name, c.typeText]),
      rRes.columns.map((c) => [c.name, c.typeText]),
      "resample().agg() compound aggregate types must match ClickHouse",
    );

    const rResLin = await remote.resample("1h", { on: "ts", by: "grp", fill: "linear" }).agg((r) => ({ c2: count().mul(2), m2: r.x.mean().mul(2) })).sortBy("grp", "ts").collect();
    const lResLin = local.resample("1h", { on: "ts", by: "grp", fill: "linear" }).agg((r) => ({ c2: count().mul(2), m2: r.x.mean().mul(2) })).sortBy("grp", "ts").collect();
    assert.deepEqual(
      lResLin.columns.map((c) => [c.name, c.typeText]),
      rResLin.columns.map((c) => [c.name, c.typeText]),
      "resample(fill: 'linear').agg() compound aggregate types must match ClickHouse",
    );

    // 3. expect(law.notNull("c2")) is statically proved on non-nullable compound aggregate count().mul(2).
    const proved = local.agg(() => ({ c2: count().mul(2) })).expect(law.notNull("c2"));
    assert.equal(proved.ledger().laws[0]?.verdict, "proved");
    assert.equal(proved.scalar("c2", { strict: true }), 6n);

    // 4. Composite Tuple / JSON non-nullable compound aggregates are never wrapped in Nullable(...).
    const compTbl = fromRows(
      [{ grp: "a", tup: [1, "hi"], j: "{\"k\":1}" }],
      { columns: { grp: t.String, tup: t.Tuple(t.Int32, t.String), j: t.JSON } },
    );
    const compOut = toLocal(compTbl)
      .agg((r) => ({
        tup_nn: r.tup.any().as(t.Tuple(t.Int32, t.String)),
        j_nn: r.j.any().as(t.JSON),
      }))
      .collect();
    assert.deepEqual(
      compOut.columns.map((c) => [c.name, c.typeText]),
      [["tup_nn", "Tuple(Int32, String)"], ["j_nn", "JSON"]],
    );
  } finally {
    await ch.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }
});

test("L6, S11 [fixture]: (#614) LocalFrame tracks meta.approximate across verbs/sources and marks sample() meta.complete false", async () => {
  const src = fromRows(
    Array.from({ length: 40 }, (_, i) => ({
      id: i + 1,
      grp: i % 2 === 0 ? "a" : "b",
      cat: i % 3 === 0 ? "x" : "y",
      ts: new Date(Date.UTC(2026, 0, 1, i % 4, 0, 0)),
      val: (i + 1) * 2.5,
    })),
    { columns: { id: t.UInt32, grp: t.String, cat: t.String, ts: t.DateTime64(3, "UTC"), val: t.Float64 } },
  );
  const lf = toLocal(src);

  // 1. Approximate reductions populate meta.approximate (and exact reductions do not).
  const aggTbl = lf
    .groupBy("grp")
    .agg((r) => ({
      exact_u: r.id.nunique(),
      approx_u: r.id.nunique({ approx: true }),
      approx_q: r.val.quantile(0.5, { approx: true }),
      approx_m: r.val.median({ approx: true }),
      approx_qs: r.val.quantiles([0.25, 0.75], { approx: true }),
      exact_sum: r.val.sum(),
    }))
    .collect();
  assert.deepEqual(aggTbl.meta.approximate, ["approx_u", "approx_q", "approx_m", "approx_qs"]);
  assert.equal(aggTbl.meta.complete, true);

  // 2. toLocal() inherits table.meta.approximate and propagates through assign, rename, select, drop, explode, unpivot, describe.
  const inherited = toLocal(aggTbl);
  assert.deepEqual(inherited.collect().meta.approximate, ["approx_u", "approx_q", "approx_m", "approx_qs"]);
  assert.deepEqual(inherited.describe().meta.approximate, ["approx_u", "approx_q", "approx_m", "approx_qs"]);
  assert.deepEqual(inherited.describe().approximate, []);

  const derived = inherited
    .assign((r) => ({
      derived_u: r.approx_u.mul(2),
      clean_sum: r.exact_sum.add(1),
      approx_m: lit(0, t.Float64), // overwriting an approximate column with an exact expression clears its flag
    }))
    .rename({ approx_q: "q50" })
    .drop("approx_u")
    .explode("approx_qs", { as: "q_elem" })
    .collect();
  assert.deepEqual(derived.meta.approximate, ["q50", "approx_qs", "derived_u", "q_elem"]);

  const unpiv = inherited
    .select("grp", "approx_q", "exact_sum")
    .unpivot({ columns: ["approx_q", "exact_sum"], nameAs: "metric", valueAs: "v" })
    .collect();
  assert.deepEqual(unpiv.meta.approximate, ["v"]);

  // 3. Windowed approximate reductions, resample, pivot, withTotals, join (with suffix), and union preserve meta.approximate.
  const winApprox = lf.assign((r) => ({ wu: r.id.nunique({ approx: true }).over({ by: r.grp }) })).collect();
  assert.deepEqual(winApprox.meta.approximate, ["wu"]);

  const resApprox = lf.resample("1h", { on: "ts", by: "grp" }).agg((r) => ({ q: r.val.median({ approx: true }), n: count() })).collect();
  assert.deepEqual(resApprox.meta.approximate, ["q"]);

  const pivApprox = lf.pivot({ by: "grp", on: "cat", values: ["x", "y"], agg: (r) => r.id.nunique({ approx: true }), total: true }).collect();
  assert.deepEqual(pivApprox.meta.approximate, ["x", "y", "total"]);

  const totApprox = lf.groupBy("grp").withTotals().agg((r) => ({ u: r.id.nunique({ approx: true }), c: count() })).collect();
  assert.deepEqual(totApprox.meta.approximate, ["u"]);

  const leftExact = toLocal(fromRows([{ grp: "a", score: 1.0 as number | null }], { columns: { grp: t.String, score: t.Nullable(t.Float64) } }));
  const rightApprox = lf.groupBy("grp").agg((r) => ({ score: r.val.median({ approx: true }) }));
  const joinedApprox = leftExact.join(rightApprox, { on: "grp", suffix: "_r" }).collect();
  assert.deepEqual(joinedApprox.meta.approximate, ["score_r"]);

  const unionApprox = leftExact.union(rightApprox.select("grp", "score")).collect();
  assert.deepEqual(unionApprox.meta.approximate, ["score"]);

  const unionByNameApprox = toLocal(fromRows([{ grp: "a", score: 1.0 }], { columns: { grp: t.String, score: t.Float64 } }))
    .unionByName(rightApprox)
    .collect();
  assert.deepEqual(unionByNameApprox.meta.approximate, ["score"]);

  // 4. sample() sets meta.complete = false across collect(), head(), describe(), and downstream joins/unions.
  const sFrac = lf.sample(0.5);
  assert.equal(sFrac.collect().meta.complete, false);
  assert.equal(sFrac.describe().complete, false);
  assert.equal(sFrac.describe().meta.complete, false);
  assert.equal(sFrac.head(100).meta.complete, false);
  assert.equal(lf.sample(10).collect().meta.complete, false);
  assert.equal(lf.sample(0.5, { offset: 0.5 }).collect().meta.complete, false);

  const otherComplete = toLocal(fromRows([{ id: 1, tag: "t" }], { columns: { id: t.UInt32, tag: t.String } }));
  assert.equal(otherComplete.join(sFrac, { on: "id" }).collect().meta.complete, false);
  assert.equal(lf.union(sFrac).collect().meta.complete, false);

  // 5. head() marks complete: false + reason: "limit" when truncating, and toLocal() preserves source meta.complete / meta.incomplete.
  const headTrunc = lf.head(5);
  assert.equal(headTrunc.meta.complete, false);
  assert.deepEqual(headTrunc.meta.incomplete, { reason: "limit" });
  const headFull = lf.head(100);
  assert.equal(headFull.meta.complete, true);
  assert.equal(headFull.meta.incomplete, undefined);

  const rewrapped = toLocal(headTrunc).filter((r) => r.id.gt(0)).collect();
  assert.equal(rewrapped.meta.complete, false);
  assert.deepEqual(rewrapped.meta.incomplete, { reason: "limit" });
  assert.equal(toLocal(headTrunc).describe().complete, false);
  assert.deepEqual(toLocal(headTrunc).describe().meta.incomplete, { reason: "limit" });

  // Also preserve complete: "unknown" + incomplete: { reason: "unverified" } from an unverified Table.
  const { TableImpl } = await import("../src/result.ts");
  const unverified = new TableImpl(
    1,
    [{
      info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } },
      length: 1,
      nullCount: 0,
      storage: { kind: "int32", values: new Int32Array([1]) },
      readValue: () => 1,
    }],
    {
      queryId: "q",
      planHash: "h",
      complete: "unknown",
      incomplete: { reason: "unverified" },
      order: "arbitrary",
      approximate: ["n"],
      cache: "none",
      advice: [],
      ledger: { laws: [], entries: [] },
    },
  ) as unknown as Table;
  const unvOut = toLocal(unverified).collect();
  assert.equal(unvOut.meta.complete, "unknown");
  assert.deepEqual(unvOut.meta.incomplete, { reason: "unverified" });
  assert.deepEqual(unvOut.meta.approximate, ["n"]);
  // Sampling an "unknown" table narrows completeness to false.
  const unvSampled = toLocal(unverified).sample(0.5).collect();
  assert.equal(unvSampled.meta.complete, false);
});

test("L2 [fixture]: (#614) LocalFrame.c is a frozen null-prototype plain object while verb callbacks diagnose column typos with E-NAME", async () => {
  const { types: nodeTypes } = await import("node:util");
  const trades = toLocal(
    fromRows(
      [{ symbol: "AAPL", price: 100.5, qty: 10, ts: new Date("2026-01-01T00:00:00Z") }],
      { columns: { symbol: t.String, price: t.Float64, qty: t.UInt32, ts: t.DateTime64(3, "UTC") } },
    ),
  );
  const quotes = toLocal(
    fromRows(
      [{ symbol: "AAPL", bid: 100.0, ask: 101.0, ts: new Date("2026-01-01T00:00:00Z") }],
      { columns: { symbol: t.String, bid: t.Float64, ask: t.Float64, ts: t.DateTime64(3, "UTC") } },
    ),
  );

  // L2: plain frozen null-prototype object, NO Proxy, missing properties return undefined without throwing.
  assert.equal(Object.getPrototypeOf(trades.c), null);
  assert.equal(Object.isFrozen(trades.c), true);
  assert.equal(nodeTypes.isProxy(trades.c), false);
  assert.equal((trades.c as any).nonexistent, undefined);
  assert.equal((trades.c as any).toString, undefined);
  assert.equal((trades.c as any).valueOf, undefined);
  assert.equal("nonexistent" in trades.c, false);
  assert.deepEqual(Object.keys(trades.c), ["symbol", "price", "qty", "ts"]);

  // Verb callbacks still diagnose missing columns with E-NAME, available columns, and nearest() suggestions.
  for (const [label, run, expectedNear] of [
    ["filter", () => trades.filter((r: any) => r.prise.gt(1)), "price"],
    ["select fn", () => trades.select((r: any) => ({ p: r.prise.mul(2) })), "price"],
    ["select rec fn", () => trades.select({ p: (r: any) => r.prise }), "price"],
    ["assign", () => trades.assign((r: any) => ({ v: r.symbl.str.upper() })), "symbol"],
    ["fillNull", () => trades.fillNull((r: any) => ({ price: r.prise.add(1) })), "price"],
    ["sortBy method", () => trades.sortBy((r: any) => r.prise.desc()), "price"],
    ["sortBy bare", () => trades.sortBy((r: any) => r.prise), "price"],
    ["topN", () => trades.topN(1, (r: any) => r.prise), "price"],
    ["groupBy", () => trades.groupBy((r: any) => ({ s: r.symbl })), "symbol"],
    ["agg", () => trades.agg((r: any) => ({ total: r.qyt.sum() })), "qty"],
    ["pivot", () => trades.pivot({ by: "symbol", on: "symbol", values: ["AAPL"], agg: (r: any) => r.qyt.sum() }), "qty"],
    ["resample", () => trades.resample("1h", { on: "ts" }).agg((r: any) => ({ total: r.qyt.sum() })), "qty"],
    ["latestBy", () => trades.latestBy({ key: "symbol", orderBy: ((r: any) => r.prise) as never }), "price"],
    ["join left typo", () => trades.join(quotes, { on: "symbol", where: (l: any, r: any) => l.prise.lt(r.bid) }), "price"],
    ["join right typo", () => trades.join(quotes, { on: "symbol", where: (l: any, r: any) => l.price.lt(r.bdi) }), "bid"],
    ["asofJoin validateMatch", () => trades.asofJoin(quotes, { on: "symbol", time: ["ts", "ts"], tieBreak: "unique", validateMatch: { valid: (r: any) => r.bdi.gt(0), as: "ok" } }), "bid"],
  ] as const) {
    let caught: unknown;
    try { run(); } catch (e) { caught = e; }
    assert.ok(caught instanceof ChdfError, `${label} should throw ChdfError`);
    assert.equal(caught.code, "E-NAME", label);
    assert.ok(caught.suggestion?.includes(`Did you mean ${JSON.stringify(expectedNear)}?`), `${label}: ${caught.suggestion}`);
  }

  // Unrelated TypeErrors rethrow untouched as TypeError (not converted to E-NAME).
  assert.throws(() => trades.filter((r: any) => r.price.gtt(1)), (err: unknown) => err instanceof TypeError && !(err instanceof ChdfError));
  assert.throws(() => trades.filter(() => (undefined as any).foo), (err: unknown) => err instanceof TypeError && !(err instanceof ChdfError));
});

test("S6, S9 [fixture]: (#614) LocalFrame.join({ where }) resolves deferred formulas against the joined (l, r) namespace", async () => {
  const leftName = `chdf_local_614_jl_${Date.now().toString(36)}`;
  const rightName = `chdf_local_614_jr_${Date.now().toString(36)}`;
  db.exec(`DROP TABLE IF EXISTS default.${leftName}`);
  db.exec(`DROP TABLE IF EXISTS default.${rightName}`);
  db.exec(`CREATE TABLE default.${leftName} (id UInt32, sym String, price Float64, l_ts DateTime64(3, 'UTC')) ENGINE = Memory`);
  db.exec(`CREATE TABLE default.${rightName} (sym String, bid Float64, r_date Date) ENGINE = Memory`);
  db.exec(`INSERT INTO default.${leftName} VALUES (1, 'A', 10.0, '2026-01-01 00:00:00.000'), (2, 'A', 25.0, '2026-01-01 01:00:00.000'), (3, 'B', 15.0, '2026-01-01 02:00:00.000')`);
  db.exec(`INSERT INTO default.${rightName} VALUES ('A', 12.0, '2026-01-01'), ('A', 20.0, '2026-01-02'), ('B', 30.0, '2026-01-03')`);

  const ch = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["default"] });
  try {
    const rLeft = ch.attach(tableRef("default", leftName, {
      id: t.UInt32,
      sym: t.String,
      price: t.Float64,
      l_ts: t.DateTime64(3, "UTC"),
    }));
    const rRight = ch.attach(tableRef("default", rightName, {
      sym: t.String,
      bid: t.Float64,
      r_date: t.Date,
    }));
    const lLeft = toLocal(await rLeft.collect());
    const lRight = toLocal(await rRight.collect());

    // 1. Deferred bare-column formula and inline bare-column formula fail with E-NAME ("does not specify left or right side"), matching Frame.join.
    const prebuilt = where`price > 1`;
    for (const [label, run] of [
      ["inline expr", () => lLeft.join(lRight, { on: "sym", where: () => expr`price > 1` })],
      ["inline where", () => lLeft.join(lRight, { on: "sym", where: () => where`price > 1` })],
      ["deferred prebuilt", () => lLeft.join(lRight, { on: "sym", where: () => prebuilt })],
      ["deferred combined", () => lLeft.join(lRight, { on: "sym", where: (l, r) => l.price.gt(r.bid).and(prebuilt) })],
      ["unsided col ref", () => lLeft.join(lRight, { on: "sym", where: () => lLeft.c.price.gt(1) })],
      ["crossJoin deferred", () => lLeft.crossJoin(lRight, { where: () => prebuilt })],
    ] as const) {
      assert.throws(
        run,
        (err: unknown) => err instanceof ChdfError && err.code === "E-NAME" && /does not specify left or right side/.test(err.message),
        label,
      );
    }

    // 2. Interpolated sided formulas (both-side and right-only) execute across join, leftJoin, crossJoin, semiJoin, antiJoin matching ClickHouse.
    const checkParity = async (label: string, run: (l: any, r: any) => any) => {
      const remoteOut = await run(rLeft, rRight).collect();
      const localOut = run(lLeft, lRight).collect();
      assert.deepEqual(canonicalRows(localOut), canonicalRows(remoteOut), label);
    };

    await checkParity("inner join sided where formula", (l, r) =>
      l.join(r, { on: "sym", where: (L: any, R: any) => where`${L.price} > ${R.bid}` }).sortBy("id", "bid"),
    );
    await checkParity("leftJoin right-only where formula", (l, r) =>
      l.leftJoin(r, { on: "sym", where: (_L: any, R: any) => where`${R.bid} >= 20` }).sortBy("id", "bid"),
    );
    await checkParity("crossJoin sided expr formula", (l, r) =>
      l.crossJoin(r, { where: (L: any, R: any) => expr`${L.price} > ${R.bid}` }).sortBy("id", "bid"),
    );
    await checkParity("semiJoin sided where formula", (l, r) =>
      l.semiJoin(r, { on: "sym", where: (L: any, R: any) => where`${L.price} > ${R.bid}` }).sortBy("id"),
    );
    await checkParity("antiJoin sided where formula", (l, r) =>
      l.antiJoin(r, { on: "sym", where: (L: any, R: any) => where`${L.price} > ${R.bid}` }).sortBy("id"),
    );

    // 3. Right-side temporal cast refusal in join({ where }) inspects rightFrame's schema (Date -> unzoned DateTime64 refused per S15).
    assert.throws(
      () => lLeft.join(lRight, { on: "sym", where: (l, r) => l.l_ts.eq(r.r_date.cast(t.DateTime64(3)) as any) }),
      (err: unknown) => err instanceof ChdfError && (err.code === "E-CAPABILITY" || err.code === "E-TYPE"),
    );
  } finally {
    await ch.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${leftName}`);
    db.exec(`DROP TABLE IF EXISTS default.${rightName}`);
  }
});

test("S23, S8 [fixture]: (decision 0203, #611) LocalFrame evaluates ago/agoDate/now beside aggregates and when() with Array literals, null branches, lossless numeric widening, and non-matching isNull nullability", () => {
  const fixedNow = "2026-10-10T12:00:00Z";
  const src = fromRows(
    [
      { grp: "A", flag: true, opt: null, price: 10.5, i32: -5, u32: 10, i64: -100n, u64: 200n, tags: ["x", "y"], ts: "2026-10-08T00:00:00Z", d: "2026-10-08" },
      { grp: "A", flag: false, opt: 7, price: 20.0, i32: 12, u32: 30, i64: 50n, u64: 90n, tags: ["z"], ts: "2026-10-09T00:00:00Z", d: "2026-10-09" },
      { grp: "B", flag: false, opt: null, price: 5.0, i32: 3, u32: 4, i64: 10n, u64: 20n, tags: [], ts: "2026-09-20T00:00:00Z", d: "2026-09-20" },
    ],
    {
      columns: {
        grp: t.String,
        flag: t.Bool,
        opt: t.Nullable(t.Int32),
        price: t.Float64,
        i32: t.Int32,
        u32: t.UInt32,
        i64: t.Int64,
        u64: t.UInt64,
        tags: t.Array(t.String),
        ts: t.DateTime("UTC"),
        d: t.Date,
      },
    },
  );
  const lf = toLocal(src, { now: fixedNow });

  // 1. ago() / agoDate() / now() beside aggregates (both operand orders)
  const aggOut = lf
    .groupBy("grp")
    .agg((r) => ({
      maxTsGtAgo: r.ts.max().gt(ago("7d")),
      agoLtMaxTs: ago("7d").lt(r.ts.max()),
      maxDGtAgoDate: r.d.max().gt(agoDate("7d")),
      agoDateLtMaxD: agoDate("7d").lt(r.d.max()),
      maxTsLtNow: r.ts.max().lt(now()),
      nowGtMaxTs: now().gt(r.ts.max()),
      whenAggNull: when([[r.price.sum().gt(10), null]], r.price.sum()),
    }))
    .sortBy("grp")
    .collect();
  assert.deepEqual(aggOut.toObjects(), [
    { grp: "A", maxTsGtAgo: true, agoLtMaxTs: true, maxDGtAgoDate: true, agoDateLtMaxD: true, maxTsLtNow: true, nowGtMaxTs: true, whenAggNull: null },
    { grp: "B", maxTsGtAgo: false, agoLtMaxTs: false, maxDGtAgoDate: false, agoDateLtMaxD: false, maxTsLtNow: true, nowGtMaxTs: true, whenAggNull: 5 },
  ]);

  // 2. when() with Array literals, null branches (fluent + formula), lossless numeric widening, and isFill nullability fix
  const rowOut = lf
    .select((r) => ({
      arrEmpty: when([[r.flag, r.tags]], []),
      arrLit: when(r.flag, ["a"], ["b"]),
      arrNullElem: when(r.flag, [null, "a"], ["b"]),
      nullBranch: when([[r.flag, null]], r.price),
      nullBranch3: when(r.flag, null, "fallback"),
      nullFormula: expr`if(flag, null, price)`,
      widenI32I64: when(r.flag, r.i32, r.i64),
      widenI32U32: when(r.flag, r.i32, r.u32),
      widenI32F64: when(r.flag, r.i32, r.price),
      widenI64U64: when(r.flag, r.i64, r.u64),
      // isNull(opt) with non-matching otherwise column must remain Nullable(Int32)
      nonFillIsNull: when(r.opt.isNull(), lit(0, t.Int32), r.opt.add(1)),
    }))
    .collect();

  assert.equal(rowOut.columns.find((c) => c.name === "nullBranch")?.typeText, "Nullable(Float64)");
  assert.equal(rowOut.columns.find((c) => c.name === "nullFormula")?.typeText, "Nullable(Float64)");
  assert.equal(rowOut.columns.find((c) => c.name === "widenI32I64")?.typeText, "Int64");
  assert.equal(rowOut.columns.find((c) => c.name === "widenI32U32")?.typeText, "Int64");
  assert.equal(rowOut.columns.find((c) => c.name === "widenI32F64")?.typeText, "Float64");
  assert.equal(rowOut.columns.find((c) => c.name === "widenI64U64")?.typeText, "Int128");
  assert.equal(rowOut.columns.find((c) => c.name === "nonFillIsNull")?.typeText, "Nullable(Int64)");

  assert.deepEqual(rowOut.toObjects(), [
    { arrEmpty: ["x", "y"], arrLit: ["a"], arrNullElem: [null, "a"], nullBranch: null, nullBranch3: null, nullFormula: null, widenI32I64: -5n, widenI32U32: -5n, widenI32F64: -5, widenI64U64: -100n, nonFillIsNull: 0n },
    { arrEmpty: [], arrLit: ["b"], arrNullElem: ["b"], nullBranch: 20, nullBranch3: "fallback", nullFormula: 20, widenI32I64: 50n, widenI32U32: 30n, widenI32F64: 20, widenI64U64: 90n, nonFillIsNull: 8n },
    { arrEmpty: [], arrLit: ["b"], arrNullElem: ["b"], nullBranch: 5, nullBranch3: "fallback", nullFormula: 5, widenI32I64: 10n, widenI32U32: 4n, widenI32F64: 5, widenI64U64: 20n, nonFillIsNull: 0n },
  ]);
});

test("L9, S8, S9, S15 [fixture]: (#613) toLocal() matches ClickHouse for pivot Date values, mapped/same-named join select right keys, and arrayCol filter maps", async () => {
  const suffix = `${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const tOrders = `t613_ord_${suffix}`;
  const tUsers = `t613_usr_${suffix}`;
  const tSame = `t613_same_${suffix}`;
  const tArr = `t613_arr_${suffix}`;

  db.exec(`DROP TABLE IF EXISTS default.${tOrders}`);
  db.exec(`DROP TABLE IF EXISTS default.${tUsers}`);
  db.exec(`DROP TABLE IF EXISTS default.${tSame}`);
  db.exec(`DROP TABLE IF EXISTS default.${tArr}`);

  db.exec(`CREATE TABLE default.${tOrders} (order_id UInt32, user_id UInt32, grp String, d Date, d32 Date32, ts DateTime('UTC'), val Int32) ENGINE = MergeTree ORDER BY order_id`);
  db.exec(`INSERT INTO default.${tOrders} VALUES
    (1, 10, 'g1', '2025-01-01', '1950-06-15', '2025-01-01 12:00:00', 5),
    (2, 10, 'g1', '2025-01-02', '2025-01-01', '2025-01-01 13:00:00', 7),
    (3, 20, 'g2', '2025-01-01', '1950-06-15', '2025-01-01 12:00:00', 11),
    (4, 99, 'g2', '2025-01-02', '2025-01-01', '2025-01-01 13:00:00', 13)`);

  db.exec(`CREATE TABLE default.${tUsers} (id UInt32, name String, r_ts DateTime('UTC'), seq UInt64) ENGINE = MergeTree ORDER BY id`);
  db.exec(`INSERT INTO default.${tUsers} VALUES
    (10, 'Alice', '2025-01-01 11:00:00', 1),
    (20, 'Bob', '2025-01-01 12:00:00', 2),
    (30, 'Carol', '2025-01-01 12:30:00', 3)`);

  db.exec(`CREATE TABLE default.${tSame} (id UInt32, x Int32) ENGINE = MergeTree ORDER BY id`);
  db.exec(`INSERT INTO default.${tSame} VALUES (10, 100), (99, 200)`);

  db.exec(`CREATE TABLE default.${tArr} (id UInt32, tags Array(String), ntags Array(Nullable(String)), ftags Array(Float64)) ENGINE = MergeTree ORDER BY id`);
  db.exec(`INSERT INTO default.${tArr} VALUES
    (1, ['a', 'b'], ['a', NULL], [0.0, 1.5]),
    (2, ['c'], ['c'], [nan]),
    (3, [], [], [-0.0, 1.5]),
    (4, ['b', 'a'], ['a', 'b'], [2.5])`);

  const ch = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const rOrders = ch.attach(tableRef("default", tOrders, {
      order_id: t.UInt32, user_id: t.UInt32, grp: t.String, d: t.Date, d32: t.Date32, ts: t.DateTime("UTC"), val: t.Int32,
    }));
    const rUsers = ch.attach(tableRef("default", tUsers, {
      id: t.UInt32, name: t.String, r_ts: t.DateTime("UTC"), seq: t.UInt64,
    }));
    const rSame = ch.attach(tableRef("default", tSame, { id: t.UInt32, x: t.Int32 }));
    const rArr = ch.attach(tableRef("default", tArr, {
      id: t.UInt32, tags: t.Array(t.String), ntags: t.Array(t.Nullable(t.String)), ftags: t.Array(t.Float64),
    }));

    const lOrders = toLocal(await rOrders.collect());
    const lUsers = toLocal(await rUsers.collect());
    const lSame = toLocal(await rSame.collect());
    const lArr = toLocal(await rArr.collect());

    const checkParity = async (label: string, rem: any, loc: any) => {
      const remoteOut = await rem.collect();
      const localOut = loc.collect();
      assert.deepEqual(
        localOut.columns.map((c: any) => `${c.name}:${c.typeText}`),
        remoteOut.columns.map((c: any) => `${c.name}:${c.typeText}`),
        `${label} schema mismatch`,
      );
      assert.deepEqual(canonicalRows(localOut), canonicalRows(remoteOut), `${label} rows mismatch`);
    };

    // 1. pivot() with UTC midnight Date values on Date, Date32, and DateTime('UTC')
    const d1 = new Date("2025-01-01T00:00:00Z");
    const d2 = new Date("2025-01-02T00:00:00Z");
    const dOld = new Date("1950-06-15T00:00:00Z");
    const dt1 = new Date("2025-01-01T12:00:00Z");
    const dt2 = new Date("2025-01-01T13:00:00Z");

    await checkParity(
      "pivot Date with JS Date values",
      rOrders.pivot({ by: "grp", on: "d", values: [d1, d2], agg: (r) => r.val.sum() }).sortBy("grp"),
      lOrders.pivot({ by: "grp", on: "d", values: [d1, d2], agg: (r) => r.val.sum() }).sortBy("grp"),
    );
    await checkParity(
      "pivot Date32 with pre-1970 JS Date values",
      rOrders.pivot({ by: "grp", on: "d32", values: [dOld, d1], agg: (r) => r.val.sum() }).sortBy("grp"),
      lOrders.pivot({ by: "grp", on: "d32", values: [dOld, d1], agg: (r) => r.val.sum() }).sortBy("grp"),
    );
    await checkParity(
      "pivot DateTime with JS Date values",
      rOrders.pivot({ by: "grp", on: "ts", values: [dt1, dt2], agg: (r) => r.val.sum() }).sortBy("grp"),
      lOrders.pivot({ by: "grp", on: "ts", values: [dt1, dt2], agg: (r) => r.val.sum() }).sortBy("grp"),
    );
    assert.equal(codeOf(() => lOrders.pivot({ by: "grp", on: "d", values: [new Date("2025-01-01T12:30:00Z")] })), "E-TYPE");
    assert.equal(codeOf(() => lOrders.pivot({ by: "grp", on: "d", values: [new Date(NaN)] })), "E-TYPE");

    // 2. Mapped-key & same-named join({ select }) keeping explicitly selected right keys
    await checkParity(
      "mapped inner join select right key",
      rOrders.join(rUsers, { on: { user_id: "id" }, select: ["id", "name"] }).sortBy("order_id"),
      lOrders.join(lUsers, { on: { user_id: "id" }, select: ["id", "name"] }).sortBy("order_id"),
    );
    await checkParity(
      "mapped leftJoin select right key (NULL on unmatched)",
      rOrders.leftJoin(rUsers, { on: { user_id: "id" }, select: ["id", "name"] }).sortBy("order_id"),
      lOrders.leftJoin(lUsers, { on: { user_id: "id" }, select: ["id", "name"] }).sortBy("order_id"),
    );
    await checkParity(
      "mapped fullJoin select right key",
      rOrders.fullJoin(rUsers, { on: { user_id: "id" }, select: ["id", "name"] }).sortBy("user_id", "order_id"),
      lOrders.fullJoin(lUsers, { on: { user_id: "id" }, select: ["id", "name"] }).sortBy("user_id", "order_id"),
    );
    await checkParity(
      "mapped asofJoin select right key",
      rOrders.asofJoin(rUsers, { on: { user_id: "id" }, time: ["ts", "r_ts"], tieBreak: "seq", select: ["id", "name"] }).sortBy("order_id"),
      lOrders.asofJoin(lUsers, { on: { user_id: "id" }, time: ["ts", "r_ts"], tieBreak: "seq", select: ["id", "name"] }).sortBy("order_id"),
    );
    await checkParity(
      "same-named leftJoin select right key gets suffix",
      rSame.leftJoin(rUsers, { on: "id", select: ["id", "name"] }).sortBy("id"),
      lSame.leftJoin(lUsers, { on: "id", select: ["id", "name"] }).sortBy("id"),
    );
    await checkParity(
      "same-named inner join custom suffix select right key",
      rSame.join(rUsers, { on: "id", suffix: "_r", select: ["id", "name"] }).sortBy("id"),
      lSame.join(lUsers, { on: "id", suffix: "_r", select: ["id", "name"] }).sortBy("id"),
    );

    // 3. filter({ arrayCol: [...] }) parity (equality, empty array, list-of-arrays isIn, Nullable elements, -0/0)
    await checkParity(
      "filter({ tags: ['a', 'b'] })",
      rArr.filter({ tags: ["a", "b"] }).sortBy("id"),
      lArr.filter({ tags: ["a", "b"] }).sortBy("id"),
    );
    await checkParity(
      "filter({ tags: [] })",
      rArr.filter({ tags: [] }).sortBy("id"),
      lArr.filter({ tags: [] }).sortBy("id"),
    );
    await checkParity(
      "filter({ tags: [['a', 'b'], ['c']] })",
      rArr.filter({ tags: [["a", "b"], ["c"]] }).sortBy("id"),
      lArr.filter({ tags: [["a", "b"], ["c"]] }).sortBy("id"),
    );
    await checkParity(
      "filter({ ntags: ['a', null] })",
      rArr.filter({ ntags: ["a", null] }).sortBy("id"),
      lArr.filter({ ntags: ["a", null] }).sortBy("id"),
    );
    await checkParity(
      "filter({ ftags: [0.0, 1.5] }) matches -0.0 and 0.0",
      rArr.filter({ ftags: [0, 1.5] }).sortBy("id"),
      lArr.filter({ ftags: [0, 1.5] }).sortBy("id"),
    );
    assert.equal(codeOf(() => lArr.filter({ tags: [1, 2] as never })), "E-TYPE");
  } finally {
    await ch.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tOrders}`);
    db.exec(`DROP TABLE IF EXISTS default.${tUsers}`);
    db.exec(`DROP TABLE IF EXISTS default.${tSame}`);
    db.exec(`DROP TABLE IF EXISTS default.${tArr}`);
  }
});

test("L9, S3 [fixture]: LocalFrame.filter({ col: null }) matches Frame.filter() S3 error and actionable callback hint (#625)", async () => {
  const lf = fromRows(
    [
      { id: 1, note: "ok", "weird col": null },
      { id: 2, note: null, "weird col": "x" },
    ],
    { columns: { id: t.UInt32, note: t.Nullable(t.String), "weird col": t.Nullable(t.String) } },
  ).toLocal();

  assert.throws(
    () => lf.filter({ note: null as never }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.match(err.message, /NULL is tested with isNull\(\), never compared/);
      assert.equal(err.suggestion, "Use a callback predicate: .filter((r) => r.note.isNull()).");
      return true;
    },
  );
  assert.throws(
    () => lf.filter({ "weird col": null as never }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.equal(err.suggestion, 'Use a callback predicate: .filter((r) => r["weird col"].isNull()).');
      return true;
    },
  );
  assert.equal(codeOf(() => lf.filter({ missing: null } as never)), "E-NAME");
  assert.equal((await lf.filter({ note: undefined }).collect()).numRows, 2);
});

test("L5, L10 [fixture]: LocalFrame collected Table supports BigInt-safe toSerializableRows/toJson/toCsv/toNdjson and unified rows() prototypes (#621, decision 0212)", () => {
  const src = fromRows(
    [
      { grp: "A", v: 10 },
      { grp: "A", v: 20 },
      { grp: "B", v: 5 },
    ],
    { columns: { grp: t.String, v: t.Int32 } },
  );
  const summary = toLocal(src)
    .groupBy("grp")
    .agg((r) => ({ n: count(), total: r.v.sum() }))
    .sortBy("grp")
    .collect();

  // count() and sum() return bigint; JSON.stringify(toObjects()) throws, while toSerializableRows()/toJson()/toCsv()/toNdjson() work cleanly.
  assert.throws(() => JSON.stringify(summary.toObjects()), TypeError);
  assert.deepEqual([...summary.rows()], summary.toObjects());
  assert.equal(Object.getPrototypeOf([...summary.rows()][0]), Object.prototype);
  assert.deepEqual(summary.toSerializableRows(), [
    { grp: "A", n: 2, total: 30 },
    { grp: "B", n: 1, total: 5 },
  ]);
  assert.equal(summary.toJson(), '[{"grp":"A","n":2,"total":30},{"grp":"B","n":1,"total":5}]');
  assert.equal(summary.toJson({ bigintAsString: "always" }), '[{"grp":"A","n":"2","total":"30"},{"grp":"B","n":"1","total":"5"}]');
  assert.equal(summary.toCsv(), "grp,n,total\nA,2,30\nB,1,5");
  assert.equal(summary.toNdjson(), '{"grp":"A","n":2,"total":30}\n{"grp":"B","n":1,"total":5}');
});

test("S6, S7, L7, L10 [fixture]: (decision 0214, #620) LocalFrame joins support expect, validate (runtime checks + sample keys + static proof skip), and knownAt/recordedAt later clocks", () => {
  const leftDup = fromRows(
    [
      { id: 1, k: "a", lv: 10 },
      { id: 2, k: "a", lv: 20 },
      { id: 3, k: "b", lv: 30 },
    ],
    { columns: { id: t.Int32, k: t.String, lv: t.Int32 } },
  );
  const leftUniq = fromRows(
    [
      { id: 1, k: "a", lv: 10 },
      { id: 2, k: "b", lv: 20 },
      { id: 3, k: "c", lv: 30 },
    ],
    { columns: { id: t.Int32, k: t.String, lv: t.Int32 } },
  );
  const rightDup = fromRows(
    [
      { k: "a", rid: 100, rv: 1 },
      { k: "a", rid: 101, rv: 2 },
      { k: "b", rid: 102, rv: 3 },
    ],
    { columns: { k: t.String, rid: t.Int32, rv: t.Int32 } },
  );
  const rightUniq = fromRows(
    [
      { k: "a", rid: 100, rv: 1 },
      { k: "b", rid: 102, rv: 3 },
    ],
    { columns: { k: t.String, rid: t.Int32, rv: t.Int32 } },
  );

  // 1. Validated joins succeed when unique side holds, and throw E-LAW with Decision 0200 message + sample key + suggestion on violation.
  const okM1 = toLocal(leftDup).leftJoin(rightUniq, { on: "k", expect: "m:1", validate: true }).sortBy("id").collect();
  assert.equal(okM1.numRows, 3);
  assert.equal(okM1.col("rv").get(0), 1);

  const ok11 = toLocal(leftUniq).join(rightUniq, { on: "k", expect: "1:1", validate: true }).sortBy("id").collect();
  assert.equal(ok11.numRows, 2);

  // 1:m validates ONLY left side (right duplicates are allowed).
  const ok1m = toLocal(leftUniq).join(rightDup, { on: "k", expect: "1:m", validate: true }).sortBy("id", "rid").collect();
  assert.equal(ok1m.numRows, 3);

  // Right-side duplicate failure across join / leftJoin / fullJoin / semiJoin / antiJoin and default expect:"m:m".
  const checkJoinErr = (fnCall: () => unknown, side: "left" | "right", sampleFrag: string) => {
    let caught: unknown;
    try {
      fnCall();
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof ChdfError, "expected ChdfError");
    assert.equal(caught.code, "E-LAW");
    assert.match(caught.message, new RegExp(`the ${side} side of the join`));
    assert.ok(caught.message.includes(`Sample duplicate key: ${sampleFrag}`), caught.message);
    assert.equal(caught.suggestion, "Deduplicate or filter the violating side before joining, or relax the join expect/validate claim.");
  };

  checkJoinErr(() => toLocal(leftDup).join(rightDup, { on: "k", expect: "m:1", validate: true }).collect(), "right", '"a"');
  checkJoinErr(() => toLocal(leftDup).join(rightDup, { on: "k", validate: true }).collect(), "right", '"a"');
  checkJoinErr(() => toLocal(leftDup).leftJoin(rightDup, { on: "k", expect: "m:1", validate: true }).collect(), "right", '"a"');
  checkJoinErr(() => toLocal(leftDup).fullJoin(rightDup, { on: "k", expect: "m:1", validate: true }).collect(), "right", '"a"');
  checkJoinErr(() => toLocal(leftDup).semiJoin(rightDup, { on: "k", expect: "m:1", validate: true }).collect(), "right", '"a"');
  checkJoinErr(() => toLocal(leftDup).antiJoin(rightDup, { on: "k", expect: "m:1", validate: true }).collect(), "right", '"a"');

  // Left-side duplicate failure for 1:m and 1:1.
  checkJoinErr(() => toLocal(leftDup).join(rightDup, { on: "k", expect: "1:m", validate: true }).collect(), "left", '"a"');
  checkJoinErr(() => toLocal(leftDup).join(rightUniq, { on: "k", expect: "1:1", validate: true }).collect(), "left", '"a"');

  // Assumed uniqueness (not proved) STILL runs validation at runtime when validate: true!
  checkJoinErr(
    () => toLocal(leftDup).join(toLocal(rightDup).expect(law.unique("k"), { assume: true }), { on: "k", expect: "m:1", validate: true }).collect(),
    "right",
    '"a"',
  );

  // Statically proved uniqueness (dedup / groupBy / limitBy(1)) satisfies validate: true cleanly without false failures.
  const dedupedRight = toLocal(rightDup).sortBy("rid").dedup("k");
  assert.equal(toLocal(leftDup).join(dedupedRight, { on: "k", expect: "m:1", validate: true }).collect().numRows, 3);
  const groupedRight = toLocal(rightDup).groupBy("k").agg((r) => ({ max_rv: r.rv.max() }));
  assert.equal(toLocal(leftDup).join(groupedRight, { on: "k", expect: "m:1", validate: true }).collect().numRows, 3);
  const limRight = toLocal(rightDup).sortBy("rid").limitBy(1, { by: "k" });
  assert.equal(toLocal(leftDup).join(limRight, { on: "k", expect: "m:1", validate: true }).collect().numRows, 3);

  // Composite & mapped keys + nullsEqual: false vs true.
  const compL = fromRows(
    [
      { a: 1, b: "x" },
      { a: 1, b: "x" },
    ],
    { columns: { a: t.Int32, b: t.String } },
  );
  const compR = fromRows([{ ra: 1, rb: "x", v: 9 }], { columns: { ra: t.Int32, rb: t.String, v: t.Int32 } });
  checkJoinErr(
    () => toLocal(compL).join(compR, { on: { a: "ra", b: "rb" }, expect: "1:1", validate: true }).collect(),
    "left",
    '(1, "x")',
  );

  const nullR = fromRows(
    [
      { k: null, rv: 1 },
      { k: null, rv: 2 },
      { k: "a", rv: 3 },
    ],
    { columns: { k: t.Nullable(t.String), rv: t.Int32 } },
  );
  const nullL = fromRows(
    [
      { id: 1, k: "a" },
      { id: 2, k: null },
    ],
    { columns: { id: t.Int32, k: t.Nullable(t.String) } },
  );
  // nullsEqual: false (default) ignores NULL keys during validation, so duplicate NULLs pass.
  assert.equal(toLocal(nullL).leftJoin(nullR, { on: "k", expect: "m:1", validate: true }).collect().numRows, 2);
  // nullsEqual: true counts NULLs as equal keys, so duplicate NULLs fail with Sample duplicate key: NULL.
  checkJoinErr(
    () => toLocal(nullL).leftJoin(nullR, { on: "k", expect: "m:1", validate: true, nullsEqual: true }).collect(),
    "right",
    "NULL",
  );

  // Ledger & advise() behavior for expect/validate:
  const unvalidatedM1 = toLocal(leftDup).leftJoin(rightUniq, { on: "k", expect: "m:1" });
  assert.ok(unvalidatedM1.ledger().entries.some((e) => e.source === "joinExpect"), "unvalidated m:1 records joinExpect ledger entry");
  assert.equal(unvalidatedM1.advise().some((a) => a.code === "A-FANOUT"), false, "expect m:1 suppresses A-FANOUT");
  const defaultMM = toLocal(leftDup).leftJoin(rightUniq, { on: "k" });
  assert.equal(defaultMM.advise().some((a) => a.code === "A-FANOUT"), true, "default m:m without right uniqueness emits A-FANOUT");
  assert.equal(toLocal(leftDup).leftJoin(rightUniq, { on: "k", validate: true }).advise().some((a) => a.code === "A-FANOUT"), false, "validate: true suppresses A-FANOUT");
  assert.equal(toLocal(leftDup).leftJoin(dedupedRight, { on: "k" }).advise().some((a) => a.code === "A-FANOUT"), false, "proved right dedup suppresses A-FANOUT");

  // 2. knownAt: "later" and recordedAt: "later" on join / leftJoin.
  const clkL = toLocal(
    fromRows(
      [
        { k: "a", lka: "2026-01-01T00:00:00.000Z", lrec: "2026-01-02T00:00:00.000Z" },
        { k: "b", lka: "2026-01-05T00:00:00.000Z", lrec: "2026-01-05T00:00:00.000Z" },
        { k: "c", lka: "2026-01-03T00:00:00.000Z", lrec: "2026-01-03T00:00:00.000Z" },
      ],
      { columns: { k: t.String, lka: t.DateTime64(3, "UTC"), lrec: t.DateTime64(3, "UTC") } },
    ),
  ).withRoles({ knownAt: "lka", recordedAt: "lrec" });
  const clkR = toLocal(
    fromRows(
      [
        { k: "a", rka: "2026-01-04T00:00:00.000Z", rrec: "2026-01-01T00:00:00.000Z", v: 1 },
        { k: "b", rka: "2026-01-02T00:00:00.000Z", rrec: "2026-01-06T00:00:00.000Z", v: 2 },
      ],
      { columns: { k: t.String, rka: t.DateTime64(3, "UTC"), rrec: t.DateTime64(3, "UTC"), v: t.Int32 } },
    ),
  ).withRoles({ knownAt: "rka", recordedAt: "rrec" });

  const laterJoined = clkL.leftJoin(clkR, { on: "k", expect: "1:1", validate: true, knownAt: "later", recordedAt: "later" }).sortBy("k");
  assert.deepEqual(laterJoined.roles().roles.knownAt, { column: "lka" });
  assert.deepEqual(laterJoined.roles().roles.recordedAt, { column: "lrec" });
  const laterRows = laterJoined.collect().toObjects();
  // k="a": max(Jan 1, Jan 4) = Jan 4 for lka; max(Jan 2, Jan 1) = Jan 2 for lrec
  assert.equal((laterRows[0]!.lka as InstantValue).toISOString(), "2026-01-04T00:00:00.000Z");
  assert.equal((laterRows[0]!.lrec as InstantValue).toISOString(), "2026-01-02T00:00:00.000Z");
  // k="b": max(Jan 5, Jan 2) = Jan 5 for lka; max(Jan 5, Jan 6) = Jan 6 for lrec
  assert.equal((laterRows[1]!.lka as InstantValue).toISOString(), "2026-01-05T00:00:00.000Z");
  assert.equal((laterRows[1]!.lrec as InstantValue).toISOString(), "2026-01-06T00:00:00.000Z");
  // k="c" (unmatched left row): keeps left lka/lrec (Jan 3)
  assert.equal((laterRows[2]!.lka as InstantValue).toISOString(), "2026-01-03T00:00:00.000Z");
  assert.equal((laterRows[2]!.lrec as InstantValue).toISOString(), "2026-01-03T00:00:00.000Z");

  // Missing clock role -> E-ROLE; fullJoin rejects knownAt/recordedAt -> E-TYPE.
  assert.equal(codeOf(() => clkL.join(rightUniq, { on: "k", knownAt: "later" })), "E-ROLE");
  assert.equal(codeOf(() => clkL.fullJoin(clkR, { on: "k", knownAt: "later" } as never)), "E-TYPE");
});

test("L10, L12, S1, S17 [fixture]: (decision 0214, #620) LocalFrame.withRoles(), roles(), info(), role defaults, and Table semantic hand-off match Frame", async () => {
  const rowsTbl = fromRows(
    [
      { sym: "AAPL", ts: "2026-01-01T10:00:00.000Z", seq: 1, px: 100.0, qty: 10, side: "buy" },
      { sym: "AAPL", ts: "2026-01-01T10:00:00.000Z", seq: 2, px: 102.0, qty: 20, side: "sell" },
      { sym: "AAPL", ts: "2026-01-01T11:30:00.000Z", seq: 3, px: 105.0, qty: 15, side: "buy" },
      { sym: "MSFT", ts: "2026-01-01T09:00:00.000Z", seq: 1, px: 200.0, qty: 5, side: "buy" },
      { sym: "MSFT", ts: "2026-01-01T11:45:00.000Z", seq: 2, px: 210.0, qty: 8, side: "sell" },
    ],
    {
      columns: {
        sym: t.String,
        ts: t.DateTime64(3, "UTC"),
        seq: t.UInt32,
        px: t.Float64,
        qty: t.Int32,
        side: t.String,
      },
    },
  );

  // Validation errors on withRoles
  assert.equal(codeOf(() => toLocal(rowsTbl).withRoles({ eventTime: "missing" as never })), "E-NAME");
  assert.equal(codeOf(() => toLocal(rowsTbl).withRoles({ tieBreakSeq: "seq" })), "E-TYPE");

  const roled = toLocal(rowsTbl).withRoles({
    eventTime: "ts",
    tieBreakSeq: "seq",
    entityKeys: ["sym"],
    measures: {
      qty: { kind: "additive", unit: "shares" },
      px: { kind: "nonAdditive", reason: "Prices cannot be summed" },
    },
    dimensions: {
      side: { values: ["buy", "sell"] },
    },
    identifiers: {
      sym: "ticker",
    },
  });

  // roles() and info() surface declared metadata
  const rReport = roled.roles();
  assert.equal(rReport.roles.eventTime, "ts");
  assert.equal(rReport.roles.tieBreakSeq, "seq");
  assert.deepEqual(rReport.roles.entityKeys, ["sym"]);
  assert.deepEqual(rReport.dropped, []);

  const info = roled.info();
  const symField = info.fields.find((f) => f.name === "sym")!;
  const sideField = info.fields.find((f) => f.name === "side")!;
  const tsField = info.fields.find((f) => f.name === "ts")!;
  assert.equal(symField.identifierScheme, "ticker");
  assert.ok(tsField.roles.includes("eventTime"));
  assert.equal(sideField.domain.list?.standing, "declared");
  assert.deepEqual(sideField.domain.list?.values.map((v) => v.value), ["buy", "sell"]);

  // Role propagation across rename / select / drop + dropped reporting
  const renamed = roled.rename({ ts: "event_ts", sym: "ticker" });
  assert.equal(renamed.roles().roles.eventTime, "event_ts");
  assert.deepEqual(renamed.roles().roles.entityKeys, ["ticker"]);
  const dropped = roled.select("sym", "qty");
  assert.equal(dropped.roles().roles.eventTime, undefined);
  assert.ok(dropped.roles().dropped.some((d) => d.role === "eventTime"), "dropping eventTime records roles().dropped");

  // Non-additive measure protection (E-ROLE) in both agg() and rolling windows
  assert.equal(codeOf(() => roled.groupBy("sym").agg((r) => ({ bad: r.px.sum() }))), "E-ROLE");
  assert.equal(codeOf(() => roled.assign((r) => ({ bad_roll: r.px.mean().roll({ rows: 2 }) }))), "E-ROLE");
  // Additive measure sums cleanly
  assert.equal(roled.groupBy("sym").agg((r) => ({ total_qty: r.qty.sum() })).sortBy("sym").collect().col("total_qty").get(0), 45n);

  // Role defaults: last(), resample(), shift()/lag()/lead()/diff()/pctChange(), cum(), roll(), first()/last()/ewm(), ranking windows
  const recent = roled.last("1h", { now: "2026-01-01T12:00:00Z" }).sortBy("sym", "seq").collect();
  assert.equal(recent.numRows, 2);

  const resampled = roled.resample("1h", { by: "sym" }).agg((r) => ({ qty_sum: r.qty.sum() })).sortBy("sym", "ts").collect();
  assert.ok(resampled.numRows >= 3);

  const defaulted = roled
    .assign((r) => ({
      prev_px: r.px.shift(1),
      next_px: r.px.lead(1),
      d_px: r.px.diff(1),
      cum_qty: r.qty.sum().cum(),
      roll_qty: r.qty.mean().roll({ rows: 2 }),
      rn: rowNumber().over({ by: "sym" }),
      ewm_qty: r.qty.ewm({ halflife: { rows: 2 } }).over({ by: "sym" }),
    }))
    .sortBy("sym", "seq")
    .collect();
  // AAPL rows: 100, 102, 105 -> prev_px: [null, 100, 102], rn: [1, 2, 3], cum_qty: [10, 30, 45]
  assert.deepEqual(defaulted.col("prev_px").toArray().slice(0, 3), [null, 100, 102]);
  assert.deepEqual(defaulted.col("rn").toArray().slice(0, 3), [1n, 2n, 3n]);
  assert.deepEqual(defaulted.col("cum_qty").toArray().slice(0, 3), [10n, 30n, 45n]);

  // Role-defaulted first/last in groupBy().agg()
  const grpFirstLast = roled
    .groupBy("sym")
    .agg((r) => ({ first_px: r.px.first(), last_px: r.px.last() }))
    .sortBy("sym")
    .collect();
  assert.equal(grpFirstLast.col("first_px").get(0), 100);
  assert.equal(grpFirstLast.col("last_px").get(0), 105);

  // Role-defaulted asofJoin tieBreak from right's tieBreakSeq
  const quotes = toLocal(
    fromRows(
      [
        { sym: "AAPL", ts: "2026-01-01T10:00:00.000Z", seq: 1, bid: 99.0 },
        { sym: "AAPL", ts: "2026-01-01T10:00:00.000Z", seq: 2, bid: 101.5 },
      ],
      { columns: { sym: t.String, ts: t.DateTime64(3, "UTC"), seq: t.UInt32, bid: t.Float64 } },
    ),
  ).withRoles({ eventTime: "ts", tieBreakSeq: "seq", entityKeys: ["sym"] });
  const asofDefault = roled
    .filter({ sym: "AAPL", seq: 1 })
    .asofJoin(quotes, { on: "sym", time: ["ts", "ts"], select: ["bid"] })
    .collect();
  assert.equal(asofDefault.col("bid").get(0), 101.5);

  // Table semantic hand-off: LocalFrame.collect() -> toLocal() AND Frame.collect() -> toLocal() inherit roles & proofs
  const localOut = roled.filter((r) => r.qty.ge(5).and(r.qty.le(100))).collect();
  const reLocal = toLocal(localOut);
  assert.equal(reLocal.roles().roles.eventTime, "ts");
  assert.equal(reLocal.roles().roles.tieBreakSeq, "seq");
  assert.equal(reLocal.expect(law.between("qty", 5, 100)).ledger().laws[0]?.verdict, "proved");
  // Order-sensitive window works immediately on reLocal because eventTime + tieBreakSeq + entityKeys were inherited!
  assert.equal(reLocal.assign(() => ({ rn: rowNumber().over({ by: "sym" }) })).collect().numRows, 5);

  // Server Frame.collect() -> toLocal() hand-off
  const tblName = "local_620_handoff";
  db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  db.exec(`CREATE TABLE default.${tblName} (sym String, ts DateTime64(3, 'UTC'), seq UInt32, qty Int32) ENGINE = Memory`);
  db.exec(`INSERT INTO default.${tblName} VALUES ('AAPL', '2026-01-01 10:00:00.000', 1, 10), ('AAPL', '2026-01-01 10:01:00.000', 2, 20)`);
  const ch = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["default"] });
  try {
    const remoteRoled = tableRef("default", tblName, {
      sym: t.String,
      ts: t.DateTime64(3, "UTC"),
      seq: t.UInt32,
      qty: t.Int32,
    })
      .withRoles({ eventTime: "ts", tieBreakSeq: "seq", entityKeys: ["sym"] })
      .filter((r) => r.qty.ge(1));
    const remoteTbl = await ch.attach(remoteRoled).collect();
    const inherited = toLocal(remoteTbl);
    assert.equal(inherited.roles().roles.eventTime, "ts");
    assert.equal(inherited.roles().roles.tieBreakSeq, "seq");
    assert.equal(inherited.expect(law.between("qty", { min: 1 })).ledger().laws[0]?.verdict, "proved");
    assert.deepEqual(inherited.assign(() => ({ rn: rowNumber().over({ by: "sym" }) })).sortBy("seq").collect().col("rn").toArray(), [1n, 2n]);
  } finally {
    await ch.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }
});

test("S25, S26, L8, L10 [fixture]: (decision 0214, #620) LocalFrame.bind() and param()/param.optional() match ClickHouse across filters, select, assign, agg, joins, subqueries, and errors", async () => {
  const tblName = "local_620_params";
  db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  db.exec(`CREATE TABLE default.${tblName} (id Int32, grp String, name String, amt Float64, status Enum8('open' = 1, 'closed' = 2)) ENGINE = Memory`);
  db.exec(`
    INSERT INTO default.${tblName} VALUES
      (1, 'A', 'alpha_ci',  10.0, 'open'),
      (2, 'A', 'beta_doc',  25.0, 'closed'),
      (3, 'B', 'gamma_ci',  40.0, 'open'),
      (4, 'B', 'delta_ops', 15.0, 'open')
  `);
  const ch = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["default"] });
  try {
    const ref = tableRef("default", tblName, {
      id: t.Int32,
      grp: t.String,
      name: t.String,
      amt: t.Float64,
      status: t.Enum8("open", "closed"),
    });
    const raw = await ch.attach(ref).collect();
    const lf = toLocal(raw);

    // 1. Parity with ClickHouse for scalar params, list isIn params, optional AND/OR/NOT, str.contains/like optional, agg.where + const param
    const buildQuery = (f: any) =>
      f
        .filter((r: any) => [
          r.amt.ge(param("minAmt")),
          r.grp.isIn(param("grps")),
          r.name.str.contains(param.optional("q")),
          r.status.eq(param.optional("st")).or(r.id.eq(param("forceId"))),
          r.name.str.like(param.optional("pat")).not(),
        ])
        .groupBy("grp")
        .agg((r: any) => ({
          n: count(),
          hi_n: count().where(r.amt.ge(param("hiCut"))),
          scaled: r.amt.sum().mul(param("scale", t.Float64)),
        }))
        .sortBy("grp");

    // Case A: optional params omitted
    const bA = { minAmt: 10, grps: ["A", "B"], forceId: 2, hiCut: 20, scale: 2.0 };
    const srvA = await ch.attach(buildQuery(ref).bind(bA)).collect();
    const locA = buildQuery(lf).bind(bA).collect();
    assert.deepEqual(locA.toObjects(), srvA.toObjects());

    // Case B: optional params supplied (including bind BEFORE filter!)
    const bB = { minAmt: 10, grps: ["A", "B"], q: "ci", st: "open", forceId: 99, pat: "%delta%", hiCut: 20, scale: 1.5 };
    const srvB = await ch.attach(buildQuery(ref).bind(bB)).collect();
    const locB = buildQuery(lf.bind(bB)).collect();
    assert.deepEqual(locB.toObjects(), srvB.toObjects());

    // Later bind overrides earlier bind
    const overridden = lf.filter((r) => r.id.eq(param("id"))).bind({ id: 1 }).bind({ id: 3 }).collect();
    assert.deepEqual(overridden.col("id").toArray(), [3]);

    // Join where + subquery + withTotals parameter propagation
    const rightTbl = fromRows([{ grp: "A", cap: 15.0 }, { grp: "B", cap: 35.0 }], { columns: { grp: t.String, cap: t.Float64 } });
    const joinP = lf
      .join(rightTbl, { on: "grp", where: (l, r) => l.amt.ge(r.cap.add(param("pad", t.Float64))) })
      .select("id", "grp")
      .sortBy("id");
    assert.equal(codeOf(() => joinP.collect()), "E-UNBOUND");
    assert.deepEqual(joinP.bind({ pad: 5.0 }).collect().col("id").toArray(), [2, 3]);

    const subP = lf
      .filter((r) => r.amt.gt(subquery(lf.filter((x) => x.grp.eq(param("subGrp"))).agg((x) => ({ m: x.amt.mean() })))))
      .select("id")
      .sortBy("id");
    assert.equal(codeOf(() => subP.collect()), "E-UNBOUND");
    assert.deepEqual(subP.bind({ subGrp: "A" }).collect().col("id").toArray(), [2, 3]);

    const totP = lf
      .filter((r) => r.amt.ge(param("minAmt")))
      .groupBy("grp")
      .agg((r) => ({ total: r.amt.sum() }))
      .withTotals()
      .bind({ minAmt: 20 })
      .collect();
    assert.equal(totP.numRows, 3); // A, B, grand total

    // Error diagnostics: E-UNBOUND, E-PARAM (unknown / optional outside filter), E-TYPE (null / type conflict), E-VALUE (Enum), A-VALUE-OUTSIDE
    assert.equal(codeOf(() => lf.filter((r) => r.id.eq(param("missing"))).collect()), "E-UNBOUND");
    assert.equal(codeOf(() => lf.filter((r) => r.id.eq(param("id"))).bind({ id: 1, extra: 2 }).collect()), "E-PARAM");
    assert.equal(codeOf(() => lf.assign((r) => ({ x: r.id.add(param.optional("bad") as never) })).collect()), "E-PARAM");
    assert.equal(codeOf(() => lf.filter((r) => r.id.eq(param("p"))).bind({ p: null as never }).collect()), "E-TYPE");
    assert.equal(codeOf(() => lf.filter((r) => r.id.eq(param("p")).and(r.name.eq(param("p")))).bind({ p: "x" }).collect()), "E-TYPE");
    assert.equal(codeOf(() => lf.filter((r) => r.status.eq(param("st"))).bind({ st: "invalid_status" }).collect()), "E-VALUE");

    const dimRoled = lf.withRoles({ dimensions: { grp: { values: ["A", "B"] } } });
    const outsideParam = dimRoled.filter((r) => r.grp.eq(param("g"))).bind({ g: "Z" });
    assert.ok(outsideParam.advise().some((a) => a.code === "A-VALUE-OUTSIDE"));
  } finally {
    await ch.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }
});

test("L6, L10, S25, S26 [fixture]: (decision 0214, #620) LocalFrame.values() matches Frame.values() synchronously across counts, order, limit, search, optional param, window, and domains", async () => {
  const tblName = "local_620_values";
  db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  db.exec(`CREATE TABLE default.${tblName} (ts DateTime64(3, 'UTC'), tag Nullable(String), state Enum8('open' = 1, 'closed' = 2)) ENGINE = Memory`);
  db.exec(`
    INSERT INTO default.${tblName} VALUES
      ('2026-01-01 00:00:00.000', 'alpha', 'open'),
      ('2026-01-05 00:00:00.000', 'Beta',  'open'),
      ('2026-01-09 00:00:00.000', 'beta',  'closed'),
      ('2026-01-10 00:00:00.000', 'gamma', 'open'),
      ('2026-01-10 00:00:00.000', 'alpha', 'open'),
      ('2026-01-10 00:00:00.000', NULL,    'closed')
  `);
  const ch = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["default"] });
  try {
    const ref = tableRef("default", tblName, {
      ts: t.DateTime64(3, "UTC"),
      tag: t.Nullable(t.String),
      state: t.Enum8("open", "closed"),
    }).withRoles({ eventTime: "ts", dimensions: { tag: { values: ["alpha", "Beta", "beta", "gamma"] } } });
    const raw = await ch.attach(ref).collect();
    const lf = toLocal(raw);

    // 1. Default counts:true, order:"count" matches ClickHouse Frame.values()
    const srvVals = await ch.attach(ref).values("tag", { scan: "full", dropNull: true });
    const locVals = lf.values("tag", { dropNull: true });
    assert.deepEqual(locVals.values, srvVals.values);
    assert.equal(locVals.complete, true);
    assert.equal(locVals.column, "tag");
    assert.equal(locVals.domain.list?.standing, "declared");
    assert.ok(Object.isFrozen(locVals));
    // Custom inspect works cleanly
    const inspected = (locVals as unknown as Record<symbol, () => string>)[Symbol.for("nodejs.util.inspect.custom")]!();
    assert.ok(inspected.includes("tag"), inspected);

    // 2. Closed Enum domain & order:"value" & counts:false
    const stVals = lf.values("state", { counts: false, order: "value" });
    assert.equal(stVals.domain.list?.standing, "closed");
    assert.deepEqual(stVals.values.map((v) => v.value), ["open", "closed"]);
    assert.equal("count" in stVals.values[0]!, false);
    assert.equal(codeOf(() => lf.values("state", { counts: false, order: "count" } as never)), "E-TYPE");

    // 3. Truncation via limit marks complete: false + meta.incomplete.reason = "limit"
    const cut = lf.values("tag", { dropNull: true, limit: 2 });
    assert.equal(cut.values.length, 2);
    assert.equal(cut.complete, false);
    assert.equal(cut.meta.incomplete?.reason, "limit");

    // 4. Search, match, ignoreCase, and search: param.optional("q")
    const ciSearch = lf.values("tag", { search: "bet", match: "prefix", ignoreCase: true, dropNull: true, order: "value" });
    assert.equal(ciSearch.complete, false);
    assert.deepEqual(ciSearch.values.map((v) => v.value), ["Beta", "beta"]);

    const optOmitted = lf.values("tag", { search: param.optional("q"), dropNull: true });
    assert.equal(optOmitted.complete, true);
    assert.equal(optOmitted.values.length, 4);

    const optBound = lf.bind({ q: "gam" }).values("tag", { search: param.optional("q"), dropNull: true });
    assert.equal(optBound.complete, false);
    assert.deepEqual(optBound.values.map((v) => v.value), ["gamma"]);

    // 5. Windowed values({ window, now }) uses eventTime role and marks complete: false
    const recentVals = lf.values("tag", { window: "2d", now: "2026-01-10T12:00:00Z", dropNull: true, order: "value" });
    assert.equal(recentVals.complete, false);
    assert.deepEqual(recentVals.values.map((v) => v.value), ["alpha", "beta", "gamma"]);
    assert.equal(codeOf(() => toLocal(fromRows([{ s: "a" }], { columns: { s: t.String } })).values("s", { window: "1d", now: "2026-01-10T00:00:00Z" })), "E-ROLE");
  } finally {
    await ch.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }
});

test("L10, L12, S7, S10, S17, S25 [fixture]: (decision 0214, #620) LocalFrame.advise(), checkCausal(), and expect(law.causal()) cover local advisories and temporal causality", () => {
  const baseTbl = fromRows(
    [
      { sym: "AAPL", ts: "2026-01-01T10:00:00.000Z", ka: "2026-01-01T10:01:00.000Z", seq: 1, big: 10n, dec: "1.25", px: 100.0, tag: "known" },
      { sym: "AAPL", ts: "2026-01-01T11:00:00.000Z", ka: "2026-01-01T11:01:00.000Z", seq: 2, big: 20n, dec: "2.50", px: 105.0, tag: "known" },
    ],
    {
      columns: {
        sym: t.String,
        ts: t.DateTime64(3, "UTC"),
        ka: t.DateTime64(3, "UTC"),
        seq: t.UInt32,
        big: t.Int64,
        dec: t.Decimal(18, 2),
        px: t.Float64,
        tag: t.String,
      },
    },
  );
  const base = toLocal(baseTbl).withRoles({
    eventTime: "ts",
    knownAt: "ka",
    tieBreakSeq: "seq",
    entityKeys: ["sym"],
    assumptions: ["synthetic test model"],
    identifiers: { sym: "ticker" },
    dimensions: { tag: { values: ["known", "other"] } },
    measures: { px: { kind: "additive" } },
  });

  // 1. Advisories: A-MODEL-ASSUMPTION, A-ASSUMED-LAG, A-VALUE-OUTSIDE, A-INT-WRAP, A-DECIMAL-SCALE, A-NONCAUSAL, A-ROLE-DERIVED, A-SCHEME-MISMATCH, A-FANOUT, A-NONUNIQUE-ORDER
  const risky = base
    .filter((r) => r.tag.eq("unknown_val"))
    .assign((r) => ({
      wrapped: r.big.add(1n),
      dec_div: r.dec.div(r.dec),
      next_px: r.px.shift(-1),
    }));
  const assumedNonCausal = risky.expect(law.causal(), { assume: true });
  const adv = assumedNonCausal.advise();
  assert.ok(Object.isFrozen(adv));
  assert.equal(Object.prototype.propertyIsEnumerable.call(adv, "text"), false, "advise().text is non-enumerable");
  assert.ok(adv.text.length > 0);
  const codes = new Set(adv.map((a) => a.code));
  assert.ok(codes.has("A-MODEL-ASSUMPTION"), `missing A-MODEL-ASSUMPTION in ${[...codes]}`);
  assert.ok(codes.has("A-VALUE-OUTSIDE"), `missing A-VALUE-OUTSIDE in ${[...codes]}`);
  assert.ok(codes.has("A-INT-WRAP"), `missing A-INT-WRAP in ${[...codes]}`);
  assert.ok(codes.has("A-DECIMAL-SCALE"), `missing A-DECIMAL-SCALE in ${[...codes]}`);
  assert.ok(codes.has("A-NONCAUSAL"), `missing A-NONCAUSAL in ${[...codes]}`);

  const roleDerived = toLocal(baseTbl)
    .withRoles({ measures: { px: { kind: "nonAdditive", reason: "Prices cannot be summed" } } })
    .groupBy("sym")
    .agg((r) => ({ derived_sum: r.px.mul(2).sum() }));
  assert.ok(roleDerived.advise().some((a) => a.code === "A-ROLE-DERIVED"), "expected A-ROLE-DERIVED when aggregating derived expression of nonAdditive measure");

  const lagged = toLocal(baseTbl)
    .withRoles({ eventTime: "ts", tieBreakSeq: "seq", entityKeys: ["sym"], assumedLag: "1m" })
    .expect(law.causal());
  assert.ok(lagged.advise().some((a) => a.code === "A-ASSUMED-LAG"), "expected A-ASSUMED-LAG when causal check uses assumedLag");

  const otherScheme = toLocal(
    fromRows([{ sym: "AAPL", v: 1 }], { columns: { sym: t.String, v: t.Int32 } }),
  ).withRoles({ identifiers: { sym: "cusip" } });
  const joinAdv = new Set(base.join(otherScheme, { on: "sym" }).advise().map((a) => a.code));
  assert.ok(joinAdv.has("A-SCHEME-MISMATCH"), `missing A-SCHEME-MISMATCH in ${[...joinAdv]}`);
  assert.ok(joinAdv.has("A-FANOUT"), `missing A-FANOUT in ${[...joinAdv]}`);

  const nonUniqOrder = toLocal(
    fromRows([{ k: "a", ts: "2026-01-01T00:00:00.000Z", v: 1 }], { columns: { k: t.String, ts: t.DateTime64(3, "UTC"), v: t.Int32 } }),
  ).latestBy({ key: "k", orderBy: "ts" });
  assert.ok(nonUniqOrder.advise().some((a) => a.code === "A-NONUNIQUE-ORDER"));

  // 2. checkCausal() & expect(law.causal())
  const causalPlan = base.assign((r) => ({ prev_px: r.px.shift(1) }));
  const okCert = causalPlan.checkCausal();
  assert.equal(okCert.ok, true);
  assert.deepEqual(okCert.violations, []);
  const provedCausal = causalPlan.expect(law.causal());
  assert.equal(provedCausal.ledger().laws[0]?.verdict, "proved");

  // Forward shift violates causality unless explicitly listed in allowLookahead
  const badCert = risky.checkCausal();
  assert.equal(badCert.ok, false);
  assert.ok(badCert.violations.length >= 1);
  assert.equal(codeOf(() => risky.expect(law.causal())), "E-LAW");

  const allowedCert = risky.checkCausal({ allowLookahead: ["next_px"] });
  assert.equal(allowedCert.ok, true);
  const allowedFrame = risky.expect(law.causal({ allowLookahead: ["next_px"] }));
  assert.ok(allowedFrame.ledger().entries.some((e) => e.verdict === "assumed" && e.what.includes("allowLookahead")));

  // granularity: "sequence" rejects time-range roll({ window })
  const rangeRoll = base.assign((r) => ({ r1h: r.px.mean().roll({ window: "1h", on: "ts", by: "sym" }) }));
  assert.equal(rangeRoll.checkCausal({ granularity: "sequence" }).ok, false);

  // Non-causal equi-join with right knownAt fails checkCausal without asOf guard; bitemporal backward asofJoin passes
  const rightFacts = toLocal(
    fromRows([{ sym: "AAPL", rts: "2026-01-01T09:00:00.000Z", rka: "2026-01-01T09:30:00.000Z", rseq: 1, val: 7 }], {
      columns: { sym: t.String, rts: t.DateTime64(3, "UTC"), rka: t.DateTime64(3, "UTC"), rseq: t.UInt32, val: t.Int32 },
    }),
  ).withRoles({ eventTime: "rts", knownAt: "rka", tieBreakSeq: "rseq", entityKeys: ["sym"] });
  assert.equal(base.leftJoin(rightFacts, { on: "sym", expect: "m:1" }).checkCausal().ok, false);
  const safeAsof = base.asofJoin(rightFacts, { on: "sym", time: ["ka", "rka"], suffix: "_r" });
  assert.equal(safeAsof.checkCausal().ok, true);
  assert.equal(safeAsof.expect(law.causal()).ledger().laws[0]?.verdict, "proved");

  // { assume: true } accepts non-causal plan as assumed in ledger
  assert.equal(assumedNonCausal.ledger().laws[0]?.verdict, "assumed");
});

test("S1, L7 [fixture]: (decision 0214, #620) LocalFrame proof propagation (dedup, limitBy(1), join uniqueness, assign domainProofs) and S1 E-ORDER parity (incl. decision 0073 partial-order rankings)", () => {
  const tbl = fromRows(
    [
      { lid: 1, k: "a", ts: "2026-01-01T00:00:00.000Z", x: 10.0, s: "hi" },
      { lid: 2, k: "a", ts: "2026-01-01T01:00:00.000Z", x: 20.0, s: "yo" },
      { lid: 3, k: "b", ts: "2026-01-01T02:00:00.000Z", x: 30.0, s: null },
    ],
    { columns: { lid: t.Int32, k: t.String, ts: t.DateTime64(3, "UTC"), x: t.Float64, s: t.Nullable(t.String) } },
  );
  const rTbl = fromRows(
    [
      { rid: 10, k: "a", rv: 1 },
      { rid: 11, k: "b", rv: 2 },
    ],
    { columns: { rid: t.Int32, k: t.String, rv: t.Int32 } },
  );
  const lf = toLocal(tbl);
  const rf = toLocal(rTbl);

  // 1. dedup() and limitBy(1) prove uniqueness on their key sets
  const d = lf.sortBy("lid").dedup("k");
  assert.equal(d.expect(law.unique("k")).ledger().laws[0]?.verdict, "proved");
  // Downstream order-sensitive window on "k" succeeds without E-ORDER!
  assert.equal(d.assign(() => ({ rn: rowNumber({ orderBy: "k" }).over() })).collect().numRows, 2);

  const lb1 = lf.sortBy("lid").limitBy(1, { by: "k" });
  assert.equal(lb1.expect(law.unique("k")).ledger().laws[0]?.verdict, "proved");
  assert.equal(lb1.assign(() => ({ rn: rowNumber({ orderBy: "k" }).over() })).collect().numRows, 2);
  // limitBy(2) does NOT prove uniqueness on "k"
  assert.equal(codeOf(() => lf.sortBy("lid").limitBy(2, { by: "k" }).expect(law.unique("k"))), "E-LAW");

  // 2. Join uniqueness preservation & derivation
  const lUniqLid = lf.sortBy("lid").dedup("lid");
  const rUniqK = rf.sortBy("rid").dedup("k");
  const rUniqRid = rf.sortBy("rid").dedup("rid");

  // m:1 (right proved unique on k) preserves left uniqueness on lid
  const m1Joined = lUniqLid.leftJoin(rUniqK, { on: "k", expect: "m:1" });
  assert.equal(m1Joined.expect(law.unique("lid")).ledger().laws[0]?.verdict, "proved");

  // 1:1 inner join preserves left & right uniqueness and derives join-key uniqueness on k
  const oneToOne = d.join(rUniqK, { on: "k", expect: "1:1" });
  assert.equal(oneToOne.expect(law.unique("k")).ledger().laws[0]?.verdict, "proved");

  // 1:m inner join (left proved unique on k, right unique on rid) preserves right uniqueness on rid
  const oneToMany = d.join(rUniqRid, { on: "k", expect: "1:m" });
  assert.equal(oneToMany.expect(law.unique("rid")).ledger().laws[0]?.verdict, "proved");

  // semiJoin / antiJoin preserve left uniqueness even when right has duplicates
  assert.equal(lUniqLid.semiJoin(rf, { on: "k" }).expect(law.unique("lid")).ledger().laws[0]?.verdict, "proved");
  assert.equal(lUniqLid.antiJoin(rf, { on: "k" }).expect(law.unique("lid")).ledger().laws[0]?.verdict, "proved");

  // m:m join without right uniqueness drops left uniqueness
  assert.equal(codeOf(() => lUniqLid.join(rf, { on: "k" }).expect(law.unique("lid"))), "E-LAW");

  // 3. assign() preserves untouched domainProofs and carries proofs onto pass-through aliases (and clears overwritten columns)
  const domAssigned = lf
    .filter((r) => r.x.ge(0).and(r.x.le(100)).and(r.s.notNull()))
    .assign((r) => ({ x2: r.x, s2: r.s, z: r.x.add(1) }));
  assert.equal(domAssigned.expect(law.between("x", 0, 100)).ledger().laws[0]?.verdict, "proved");
  assert.equal(domAssigned.expect(law.between("x2", 0, 100)).ledger().laws[0]?.verdict, "proved");
  assert.equal(domAssigned.expect(law.notNull("s")).ledger().laws[0]?.verdict, "proved");
  assert.equal(domAssigned.expect(law.notNull("s2")).ledger().laws[0]?.verdict, "proved");
  const overwritten = domAssigned.assign((r) => ({ x: r.x.add(1) }));
  assert.equal(codeOf(() => overwritten.expect(law.between("x", 0, 100))), "E-LAW");
  assert.equal(overwritten.expect(law.between("x2", 0, 100)).ledger().laws[0]?.verdict, "proved");

  // 4. S1 E-ORDER parity: all order-sensitive ops fail E-ORDER without unique order coverage, while partial-order rankings (decision 0073) succeed!
  assert.equal(codeOf(() => lf.assign(() => ({ v: rowNumber({ orderBy: "ts" }).over() }))), "E-ORDER");
  assert.equal(codeOf(() => lf.assign(() => ({ v: ntile(2, { orderBy: "ts" }).over() }))), "E-ORDER");
  assert.equal(codeOf(() => lf.assign((r) => ({ v: nthValue(r.x, 1, { orderBy: "ts" }).over() }))), "E-ORDER");
  assert.equal(codeOf(() => lf.agg((r) => ({ v: r.x.first({ orderBy: "ts" }) }))), "E-ORDER");
  assert.equal(codeOf(() => lf.agg((r) => ({ v: r.x.last({ orderBy: "ts" }) }))), "E-ORDER");
  assert.equal(codeOf(() => lf.assign((r) => ({ v: r.x.ewm({ halflife: { rows: 2 }, orderBy: "ts" }).over() }))), "E-ORDER");
  assert.equal(codeOf(() => lf.assign((r) => ({ v: r.x.shift(1, { orderBy: "ts" }) }))), "E-ORDER");
  assert.equal(codeOf(() => lf.assign((r) => ({ v: r.x.lag(1, { orderBy: "ts" }) }))), "E-ORDER");
  assert.equal(codeOf(() => lf.assign((r) => ({ v: r.x.lead(1, { orderBy: "ts" }) }))), "E-ORDER");
  assert.equal(codeOf(() => lf.assign((r) => ({ v: r.x.diff(1, { orderBy: "ts" }) }))), "E-ORDER");
  assert.equal(codeOf(() => lf.assign((r) => ({ v: r.x.pctChange(1, { orderBy: "ts" }) }))), "E-ORDER");
  assert.equal(codeOf(() => lf.assign((r) => ({ v: r.x.sum().cum({ orderBy: "ts" }) }))), "E-ORDER");
  assert.equal(codeOf(() => lf.assign((r) => ({ v: r.x.mean().roll({ rows: 2, orderBy: "ts" }) }))), "E-ORDER");

  // Decision 0073: rank, denseRank, percentRank, cumeDist allow partial order without E-ORDER
  const partialRank = lf
    .assign(() => ({
      rk: rank({ orderBy: "k" }).over(),
      drk: denseRank({ orderBy: "k" }).over(),
      pr: percentRank({ orderBy: "k" }).over(),
      cd: cumeDist({ orderBy: "k" }).over(),
    }))
    .sortBy("lid")
    .collect();
  assert.deepEqual(partialRank.col("rk").toArray(), [1n, 1n, 3n]);
  assert.deepEqual(partialRank.col("drk").toArray(), [1n, 1n, 2n]);

  // With unique key coverage on "lid", all order-sensitive ops succeed cleanly
  const totalOut = lUniqLid
    .assign((r) => ({
      rn: rowNumber({ orderBy: ["ts", "lid"] }).over(),
      nt: ntile(2, { orderBy: ["ts", "lid"] }).over(),
      nv: nthValue(r.x, 1, { orderBy: ["ts", "lid"] }).over(),
      sh: r.x.shift(1, { orderBy: ["ts", "lid"] }),
      cm: r.x.sum().cum({ orderBy: ["ts", "lid"] }),
      rl: r.x.mean().roll({ rows: 2, orderBy: ["ts", "lid"] }),
      ew: r.x.ewm({ halflife: { rows: 2 }, orderBy: ["ts", "lid"] }).over(),
    }))
    .sortBy("lid")
    .collect();
  assert.deepEqual(totalOut.col("rn").toArray(), [1n, 2n, 3n]);
});

test("L9, L12, L15, S1, S25 [fixture]: LocalFrame #623 diagnostics align with Frame across withRoles(), param() search, advise(), and missing-eventTime E-ROLE (#623)", () => {
  const lf = fromRows(
    [
      { id: 1, sym: "AAPL", ts: new Date("2025-01-01T00:00:00Z"), px: 100, ok: true },
      { id: 2, sym: "MSFT", ts: new Date("2025-01-01T01:00:00Z"), px: 200, ok: false },
    ],
    { columns: { id: t.UInt32, sym: t.String, ts: t.DateTime64(3, "UTC"), px: t.Float64, ok: t.Bool } },
  ).toLocal();

  // Item 1: LocalFrame.withRoles({ uniqueKeys: true }) suggests entityKeys (not eventTime), and unknown columns name the column + nearest()
  assert.throws(
    () => lf.withRoles({ uniqueKeys: true }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.match(err.suggestion, /entityKeys/);
      assert.doesNotMatch(err.suggestion, /eventTime/);
      return true;
    },
  );
  assert.throws(
    () => lf.withRoles({ eventTime: "ts1" as never }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-NAME");
      assert.match(err.message, /"ts1"/);
      assert.match(err.message, /Available columns:/);
      assert.match(err.suggestion, /Did you mean "ts"\?/);
      return true;
    },
  );

  // Item 3: distinctValues() / valueCounts() support param(name) & param.optional(name) via #620, so the E-TYPE suggestion is truthful and non-contradictory
  for (const verb of ["distinctValues", "valueCounts"] as const) {
    const req = lf[verb]("sym", { search: param("q") }).bind({ q: "aa" }).collect();
    assert.deepEqual(req.col("value").toArray(), ["AAPL"]);
    const opt = lf[verb]("sym", { search: param.optional("q") }).collect();
    assert.deepEqual(opt.col("value").toArray(), ["AAPL", "MSFT"]);
    assert.throws(
      () => lf[verb]("sym", { search: 123 as never }),
      (err) => {
        assert.ok(err instanceof ChdfError);
        assert.equal(err.code, "E-TYPE");
        assert.match(err.suggestion, /Pass a string, param\(name\), or param\.optional\(name\)/);
        return true;
      },
    );
  }

  // Item 4: LocalFrame.advise() emits tailored A-NONUNIQUE-ORDER messages for unsorted limit() and dedup()
  const limitAdv = lf.limit(1).advise().find((a) => a.code === "A-NONUNIQUE-ORDER");
  assert.ok(limitAdv);
  assert.match(limitAdv.message, /limit\(\) has no preceding sortBy\(\)/);
  assert.match(limitAdv.suggestion ?? "", /\.sortBy\(\.\.\.\)/);
  assert.doesNotMatch(limitAdv.suggestion ?? "", /tieBreakSeq/);

  const dedupAdv = lf.dedup("sym").advise().find((a) => a.code === "A-NONUNIQUE-ORDER");
  assert.ok(dedupAdv);
  assert.match(dedupAdv.message, /dedup\(\) \(limitBy\(1\)\) on "sym" has no preceding sortBy\(\)/);
  assert.match(dedupAdv.suggestion ?? "", /\.sortBy\(\.\.\.\)/);
  assert.match(dedupAdv.suggestion ?? "", /\.latestBy\(/);
  assert.doesNotMatch(dedupAdv.suggestion ?? "", /tieBreakSeq/);

  // Item 5: LocalFrame missing { on } without eventTime throws E-ROLE consistently with withRoles({ eventTime }) suggestion
  for (const [label, run] of [
    ["last()", () => lf.last("1h")],
    ["resample()", () => lf.resample("1h")],
    ["roll({ window })", () => lf.assign((r) => ({ s: r.px.sum().roll({ window: "1h" }) }))],
    ["windowFunnel()", () => lf.agg((r) => ({ wf: windowFunnel({ window: "1h", conditions: [r.ok] }) }))],
    ["values({ window })", () => lf.values("sym", { window: "1h", now: "2025-01-01T02:00:00Z" })],
  ] as const) {
    assert.throws(
      run,
      (err) => {
        assert.ok(err instanceof ChdfError, label);
        assert.equal(err.code, "E-ROLE", label);
        assert.match(err.message, /no eventTime role/, label);
        assert.match(err.suggestion, /withRoles\(\{ eventTime: column \}\)/, label);
        return true;
      },
      label,
    );
  }
});

test("S10, S20 [fixture]: LocalFrame parity and rejections for role-defaulted asofJoin({ time }) & latestBy(), single-string time, and variadic dedup (#627)", () => {
  const mkOrders = () =>
    fromRows(
      [
        { sym: "AAPL", venue: "XNAS", ts: "2026-01-01T10:00:00.000Z", seq: 1n, px: 100.0 },
        { sym: "AAPL", venue: "XNAS", ts: "2026-01-01T10:05:00.000Z", seq: 2n, px: 101.0 },
        { sym: "AAPL", venue: "XNAS", ts: "2026-01-01T10:05:00.000Z", seq: 3n, px: 102.0 },
        { sym: "AAPL", venue: "ARCX", ts: "2026-01-01T10:02:00.000Z", seq: 4n, px: 99.5 },
        { sym: "MSFT", venue: "XNAS", ts: "2026-01-01T10:03:00.000Z", seq: 5n, px: 200.0 },
        { sym: "MSFT", venue: "XNAS", ts: "2026-01-01T10:03:00.000Z", seq: 6n, px: 201.0 },
      ],
      { columns: { sym: t.String, venue: t.String, ts: t.DateTime64(3, "UTC"), seq: t.UInt64, px: t.Float64 } },
    );

  const mkQuotes = () =>
    fromRows(
      [
        { sym: "AAPL", ts: "2026-01-01T09:59:00.000Z", qts: "2026-01-01T09:59:00.000Z", qseq: 10n, bid: 99.0 },
        { sym: "AAPL", ts: "2026-01-01T10:04:00.000Z", qts: "2026-01-01T10:04:00.000Z", qseq: 11n, bid: 100.5 },
        { sym: "AAPL", ts: "2026-01-01T10:04:00.000Z", qts: "2026-01-01T10:04:00.000Z", qseq: 12n, bid: 100.8 },
        { sym: "MSFT", ts: "2026-01-01T10:01:00.000Z", qts: "2026-01-01T10:01:00.000Z", qseq: 20n, bid: 199.0 },
      ],
      { columns: { sym: t.String, ts: t.DateTime64(3, "UTC"), qts: t.DateTime64(3, "UTC"), qseq: t.UInt64, bid: t.Float64 } },
    );

  const orders = toLocal(mkOrders());
  const quotes = toLocal(mkQuotes());
  const roledOrders = orders.withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" });
  const roledQuotes = quotes.withRoles({ entityKeys: ["sym"], eventTime: "qts", tieBreakSeq: "qseq" });

  // 1. Role-defaulted asofJoin({ time }) & single-string time: "ts"
  const asofRoleTime = roledOrders
    .asofJoin(roledQuotes, { on: "sym", select: ["bid"] })
    .select("sym", "seq", "bid")
    .sortBy("seq")
    .collect();
  const asofExplicit = roledOrders
    .asofJoin(roledQuotes, { on: "sym", time: ["ts", "qts"], tieBreak: "qseq", select: ["bid"] })
    .select("sym", "seq", "bid")
    .sortBy("seq")
    .collect();
  assert.deepEqual(asofRoleTime.toObjects(), asofExplicit.toObjects());
  assert.deepEqual(asofRoleTime.col("bid").toArray(), [99.0, 100.8, 100.8, 99.0, 199.0, 199.0]);

  // Omitted options entirely (pure temporal asofJoin with no `on` keys)
  const asofNoOpts = roledOrders.asofJoin(roledQuotes).select("seq", "bid").sortBy("seq").collect();
  const asofNoOptsExp = roledOrders
    .asofJoin(roledQuotes, { time: ["ts", "qts"], tieBreak: "qseq" })
    .select("seq", "bid")
    .sortBy("seq")
    .collect();
  assert.deepEqual(asofNoOpts.toObjects(), asofNoOptsExp.toObjects());

  // Single-string shared time: "ts" (without roles)
  const asofSingleStr = orders
    .asofJoin(quotes, { on: "sym", time: "ts", tieBreak: "qseq", select: ["bid"] })
    .select("sym", "seq", "bid")
    .sortBy("seq")
    .collect();
  assert.deepEqual(asofSingleStr.toObjects(), asofExplicit.toObjects());

  // asofJoin rejections: missing eventTime -> E-ROLE naming which side(s); bad explicit time -> E-TYPE / E-NAME
  assert.throws(
    () => orders.asofJoin(quotes, { on: "sym", tieBreak: "qseq" }),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /neither the left nor the right frame/.test(err.message),
  );
  assert.throws(
    () => orders.asofJoin(roledQuotes, { on: "sym" }),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /the left frame has no eventTime role/.test(err.message),
  );
  assert.throws(
    () => roledOrders.asofJoin(quotes, { on: "sym", tieBreak: "qseq" }),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /the right frame has no eventTime role/.test(err.message),
  );
  assert.equal(codeOf(() => orders.asofJoin(quotes, { on: "sym", time: ["ts"] as never, tieBreak: "qseq" })), "E-TYPE");
  assert.equal(codeOf(() => orders.asofJoin(quotes, { on: "sym", time: "sym" as never, tieBreak: "qseq" })), "E-TYPE");
  assert.equal(codeOf(() => orders.asofJoin(quotes, { on: "sym", time: "qts" as never, tieBreak: "qseq" })), "E-NAME");

  // 2. Role-defaulted latestBy(): 0 args, {}, { key } only, { orderBy } only
  const latestAllRoles = roledOrders.latestBy().select("sym", "seq", "px").sortBy("sym").collect();
  const latestExplicit = roledOrders
    .latestBy({ key: ["sym"], orderBy: ["ts", "seq"] })
    .select("sym", "seq", "px")
    .sortBy("sym")
    .collect();
  assert.deepEqual(latestAllRoles.toObjects(), latestExplicit.toObjects());
  assert.deepEqual(latestAllRoles.toObjects(), [
    { sym: "AAPL", seq: 3n, px: 102.0 },
    { sym: "MSFT", seq: 6n, px: 201.0 },
  ]);
  assert.deepEqual(roledOrders.latestBy({}).select("sym", "seq", "px").sortBy("sym").collect().toObjects(), latestExplicit.toObjects());

  // No A-NONUNIQUE-ORDER when tieBreakSeq is annotated; proves law.unique("sym")
  assert.equal(roledOrders.latestBy().advise().filter((a) => a.code === "A-NONUNIQUE-ORDER").length, 0);
  assert.doesNotThrow(() => roledOrders.latestBy().expect(law.unique("sym")).collect());

  // Only { key } passed -> orderBy defaults from [eventTime, tieBreakSeq]
  const latestKeyOnly = orders
    .withRoles({ eventTime: "ts", tieBreakSeq: "seq" })
    .latestBy({ key: ["sym", "venue"] })
    .select("sym", "venue", "seq", "px")
    .sortBy("sym", "venue")
    .collect();
  assert.deepEqual(latestKeyOnly.toObjects(), [
    { sym: "AAPL", venue: "ARCX", seq: 4n, px: 99.5 },
    { sym: "AAPL", venue: "XNAS", seq: 3n, px: 102.0 },
    { sym: "MSFT", venue: "XNAS", seq: 6n, px: 201.0 },
  ]);

  // Only { orderBy } passed -> key defaults from entityKeys
  const latestOrderOnly = orders
    .withRoles({ entityKeys: ["sym"] })
    .latestBy({ orderBy: [desc("ts"), desc("seq")] })
    .select("sym", "seq", "px")
    .sortBy("sym")
    .collect();
  assert.deepEqual(latestOrderOnly.toObjects(), [
    { sym: "AAPL", seq: 1n, px: 100.0 },
    { sym: "MSFT", seq: 5n, px: 200.0 },
  ]);

  // latestBy rejections: missing entityKeys or eventTime -> E-ROLE; explicit empty -> E-TYPE
  assert.throws(
    () => orders.latestBy(),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /no entityKeys role/.test(err.message),
  );
  assert.throws(
    () => orders.withRoles({ entityKeys: ["sym"] }).latestBy(),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /no eventTime role/.test(err.message),
  );
  assert.throws(
    () => orders.withRoles({ eventTime: "ts" }).latestBy(),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /no entityKeys role/.test(err.message),
  );
  assert.equal(codeOf(() => roledOrders.latestBy({ key: [] })), "E-TYPE");
  assert.equal(codeOf(() => roledOrders.latestBy({ orderBy: [] })), "E-TYPE");

  // 3. Variadic dedup("a", "b", { orderBy, tieBreak })
  const dedupVar = orders
    .dedup("sym", "venue", { orderBy: desc("ts"), tieBreak: desc("seq") })
    .select("sym", "venue", "seq", "px")
    .sortBy("sym", "venue")
    .collect();
  const dedupManual = orders
    .sortBy(desc("ts"), desc("seq"))
    .dedup(["sym", "venue"])
    .select("sym", "venue", "seq", "px")
    .sortBy("sym", "venue")
    .collect();
  assert.deepEqual(dedupVar.toObjects(), dedupManual.toObjects());
  assert.deepEqual(dedupVar.toObjects(), [
    { sym: "AAPL", venue: "ARCX", seq: 4n, px: 99.5 },
    { sym: "AAPL", venue: "XNAS", seq: 3n, px: 102.0 },
    { sym: "MSFT", venue: "XNAS", seq: 6n, px: 201.0 },
  ]);

  // Callback orderBy & tieBreak + array + single key forms + plain variadic after sortBy
  const dedupCb = orders
    .dedup("sym", "venue", { orderBy: (r) => r.ts.desc(), tieBreak: (r) => r.seq.desc() })
    .select("sym", "venue", "seq", "px")
    .sortBy("sym", "venue")
    .collect();
  assert.deepEqual(dedupCb.toObjects(), dedupVar.toObjects());

  const dedupArrOpts = orders
    .dedup(["sym", "venue"], { orderBy: [desc("ts"), desc("seq")] })
    .select("sym", "venue", "seq", "px")
    .sortBy("sym", "venue")
    .collect();
  assert.deepEqual(dedupArrOpts.toObjects(), dedupVar.toObjects());

  const dedupPlainVar = orders
    .sortBy(desc("ts"), desc("seq"))
    .dedup("sym", "venue")
    .select("sym", "venue", "seq", "px")
    .sortBy("sym", "venue")
    .collect();
  assert.deepEqual(dedupPlainVar.toObjects(), dedupVar.toObjects());

  const dedupEmptyOpts = orders
    .sortBy(desc("ts"), desc("seq"))
    .dedup("sym", "venue", {})
    .select("sym", "venue", "seq", "px")
    .sortBy("sym", "venue")
    .collect();
  assert.deepEqual(dedupEmptyOpts.toObjects(), dedupVar.toObjects());

  // Uniqueness proof & advisories parity on LocalFrame.dedup
  assert.doesNotThrow(() =>
    orders.dedup("sym", "venue", { orderBy: desc("ts"), tieBreak: desc("seq") }).expect(law.unique("sym", "venue")).collect(),
  );
  const nonTotalDedup = orders.dedup("sym", "venue", { orderBy: desc("ts") }).advise();
  assert.ok(nonTotalDedup.some((a) => a.code === "A-NONUNIQUE-ORDER"));
  const totalDedup = orders
    .withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" })
    .dedup("sym", "venue", { orderBy: desc("ts"), tieBreak: desc("seq") })
    .advise();
  assert.equal(totalDedup.filter((a) => a.code === "A-NONUNIQUE-ORDER").length, 0);

  // dedup rejections
  assert.equal(codeOf(() => (orders as any).dedup()), "E-TYPE");
  assert.equal(codeOf(() => orders.dedup([])), "E-TYPE");
  assert.equal(codeOf(() => orders.dedup("sym", "sym")), "E-DUPCOL");
  assert.equal(codeOf(() => orders.dedup("sym", { tieBreak: desc("seq") })), "E-TYPE");
  assert.equal(codeOf(() => orders.dedup("sym", { orderBy: [] })), "E-TYPE");
  assert.equal(codeOf(() => orders.dedup("sym", { orderBy: desc("ts"), tieBreak: [] })), "E-TYPE");
  assert.equal(codeOf(() => orders.dedup("sym", { order: desc("ts") } as never)), "E-TYPE");
  assert.equal(codeOf(() => (orders as any).dedup({ orderBy: desc("ts") })), "E-TYPE");
  assert.equal(codeOf(() => (orders as any).dedup("sym", { orderBy: desc("ts") }, "venue")), "E-TYPE");
  assert.equal(codeOf(() => (orders as any).dedup("sym", 123)), "E-TYPE");
  assert.equal(codeOf(() => orders.dedup("missing" as never)), "E-NAME");
  assert.equal(codeOf(() => orders.dedup("sym", { orderBy: "missing" as never })), "E-NAME");
});

test("L1, L2, L5, L10, S1, S23, S25 [fixture]: direct toLocal(rows, schema?, options?), LocalFrame.scalar({ strict }), and shift/lag/lead WindowSpec + { default } + untyped param() + lossless widening (#629, decision 0219)", () => {
  // 1. Direct toLocal(rows) with automatic schema inference across JS primitive, exact, temporal, null, and array values
  const dec1 = new DecimalValueImpl(12345n, 2);
  const dec2 = new DecimalValueImpl(67890n, 2);
  const d1 = new DateValueImpl(20089); // 2025-01-01
  const d2 = new DateValueImpl(20090); // 2025-01-02
  const inst1 = new InstantValueImpl(1_735_689_600_123n, 3, "UTC");
  const inst2 = new InstantValueImpl(1_735_776_000_456n, 3, "UTC");

  const inferred = toLocal([
    {
      i32: 10,
      big: 9_007_199_254_740_993n,
      flt: 1.5,
      str: "alpha",
      ok: true,
      dt: new Date("2025-01-01T00:00:00.000Z"),
      day: d1,
      inst: inst1,
      dec: dec1,
      tags: ["a", "b"],
      opt: null as number | null,
      allNull: null,
    },
    {
      i32: 20,
      big: 9_007_199_254_740_994n,
      flt: 2,
      str: "beta",
      ok: false,
      dt: new Date("2025-01-02T00:00:00.000Z"),
      day: d2,
      inst: inst2,
      dec: dec2,
      tags: ["c"],
      opt: 42,
      allNull: null,
    },
  ]);

  const infoMap = Object.fromEntries(inferred.info().fields.map((c) => [c.name, c.typeText]));
  assert.equal(infoMap["i32"], "Int32");
  assert.equal(infoMap["big"], "Int64");
  assert.equal(infoMap["flt"], "Float64");
  assert.equal(infoMap["str"], "String");
  assert.equal(infoMap["ok"], "Bool");
  assert.equal(infoMap["dt"], "DateTime64(3, 'UTC')");
  assert.equal(infoMap["day"], "Date32");
  assert.equal(infoMap["inst"], "DateTime64(3, 'UTC')");
  assert.equal(infoMap["dec"], "Decimal(38, 2)");
  assert.equal(infoMap["tags"], "Array(String)");
  assert.equal(infoMap["opt"], "Nullable(Int32)");
  assert.equal(infoMap["allNull"], "Nullable(String)");

  // Exact BigInt & Decimal preserved without float precision loss (L5)
  const collected = inferred.sortBy("i32").collect();
  assert.equal(collected.col("big").get(0), 9_007_199_254_740_993n);
  assert.equal(String(collected.col("dec").get(0)), "123.45");
  assert.equal(String(collected.col("day").get(1)), "2025-01-02");
  assert.equal(String(collected.col("inst").get(1)), "2025-01-02T00:00:00.456Z");
  assert.deepEqual(collected.col("tags").get(0), ["a", "b"]);
  assert.equal(collected.col("opt").get(0), null);
  assert.equal(collected.col("opt").get(1), 42);

  // Missing keys on sparse rows become NULL -> Nullable column
  const sparse = toLocal([{ a: 1 }, { a: 2, b: "x" }]);
  assert.equal(sparse.info().fields.find((c) => c.name === "b")?.typeText, "Nullable(String)");
  assert.deepEqual(sparse.sortBy("a").collect().col("b").toArray(), [null, "x"]);

  // 2. Explicit schema, options disambiguation, column literally named "now", and empty-array rules
  const typed = toLocal(
    [
      { id: 1, sym: "AAPL", px: 100, ts: "2026-01-09T12:00:00Z" },
      { id: 2, sym: "MSFT", px: 200.5, ts: "2026-01-01T00:00:00Z" },
    ],
    { id: t.UInt64, sym: t.String, px: t.Float64, ts: t.DateTime64(3, "UTC") },
    { now: "2026-01-10T00:00:00Z" },
  );
  assert.equal(typed.info().fields.find((c) => c.name === "id")?.typeText, "UInt64");
  assert.deepEqual(
    typed.filter((r) => r.ts.ge(ago("2d"))).select("id").collect().col("id").toArray(),
    [1n],
  );

  // toLocal(rows, { now }) (2-arg options) and toLocal(rows, {}) (empty options)
  const inferredWithNow = toLocal(
    [
      { id: 1, ts: new Date("2026-01-09T12:00:00Z") },
      { id: 2, ts: new Date("2026-01-01T00:00:00Z") },
    ],
    { now: "2026-01-10T00:00:00Z" },
  );
  assert.deepEqual(
    inferredWithNow.filter((r) => r.ts.ge(ago("2d"))).select("id").collect().col("id").toArray(),
    [1],
  );
  assert.equal(toLocal([{ x: 7 }], {}).select("x").scalar({ strict: true }), 7);

  // Schema with a column literally named "now" disambiguates cleanly from LocalFrameOptions
  const colNamedNow = toLocal(
    [{ now: "2026-01-05T00:00:00Z", v: 1 }],
    { now: t.DateTime64(3, "UTC"), v: t.Int32 },
  );
  assert.equal(colNamedNow.info().fields.find((c) => c.name === "now")?.typeText, "DateTime64(3, 'UTC')");
  assert.equal(colNamedNow.select("v").scalar({ strict: true }), 1);

  // Empty array: allowed with explicit schema, rejected without schema (E-TYPE)
  const emptyTyped = toLocal([], { id: t.Int32, note: t.Nullable(t.String) });
  assert.equal(emptyTyped.count(), 0n);
  assert.equal(emptyTyped.exists(), false);
  assert.equal(emptyTyped.select("id").scalar(), null);
  assert.equal(codeOf(() => toLocal([])), "E-TYPE");
  assert.equal(codeOf(() => toLocal([{}])), "E-TYPE");

  // Error cases for toLocal(rows, ...) disambiguation & Table 3-arg guard
  assert.equal(codeOf(() => toLocal([{ id: 1 }], { id: t.Int32, now: "2026-01-10T00:00:00Z" } as never)), "E-TYPE");
  assert.equal(codeOf(() => toLocal([{ id: 1 }], { id: t.Int32, bad: "not-a-type" } as never)), "E-TYPE");
  assert.equal(codeOf(() => toLocal([{ id: 1 }], { bogus: 1 } as never)), "E-TYPE");
  assert.equal(codeOf(() => toLocal([{ id: 1 }], 123 as never)), "E-TYPE");
  assert.equal(codeOf(() => toLocal([{ id: 1 }], {} as never, { now: "2026-01-10T00:00:00Z" })), "E-TYPE");
  assert.equal(codeOf(() => toLocal([null as never])), "E-TYPE");
  assert.equal(codeOf(() => (toLocal as (...args: unknown[]) => unknown)(collected, { i32: t.Int32 }, { now: "2026-01-10T00:00:00Z" })), "E-TYPE");
  assert.equal(codeOf(() => (toLocal as (...args: unknown[]) => unknown)(123)), "E-TYPE");

  // 3. LocalFrame.scalar({ strict: true }) without undefined first argument
  const oneRow = toLocal([{ v: 42, lbl: "hit", ts: "2026-01-09T12:00:00Z" }], { v: t.Int32, lbl: t.String, ts: t.DateTime64(3, "UTC") });
  assert.equal(oneRow.select("v").scalar({ strict: true }), 42);
  assert.equal(oneRow.select("v").scalar({ strict: false }), 42);
  assert.equal(oneRow.select("v").scalar({}), 42);
  assert.equal(oneRow.filter((r) => r.ts.ge(ago("2d"))).select("v").scalar({ strict: true, now: "2026-01-10T00:00:00Z" }), 42);
  assert.equal(codeOf(() => oneRow.filter((r) => r.ts.ge(ago("1h"))).select("v").scalar({ strict: true, now: "2026-01-10T00:00:00Z" })), "E-LAW");
  assert.equal(oneRow.filter((r) => r.ts.ge(ago("1h"))).select("v").scalar({ now: "2026-01-10T00:00:00Z" }), null);
  assert.equal(codeOf(() => oneRow.scalar({ strict: true })), "E-TYPE"); // multi-column frame
  assert.equal(codeOf(() => emptyTyped.select("id").scalar({ strict: true })), "E-LAW"); // 0 rows
  assert.equal(codeOf(() => typed.select("id").scalar({ strict: true })), "E-LAW"); // 2 rows
  assert.equal(codeOf(() => (oneRow.select("v") as unknown as { scalar(...args: unknown[]): unknown }).scalar({ strict: true }, { strict: false })), "E-TYPE");
  assert.equal(codeOf(() => (oneRow.select("v") as unknown as { scalar(...args: unknown[]): unknown }).scalar({ bogus: 1 })), "E-TYPE");
  assert.equal(codeOf(() => (oneRow.select("v") as unknown as { scalar(...args: unknown[]): unknown }).scalar(null)), "E-TYPE");
  assert.equal(codeOf(() => (oneRow.select("v") as unknown as { scalar(...args: unknown[]): unknown }).scalar(["v"])), "E-TYPE");

  // 4. LocalFrame shift/lag/lead with WindowSpec + { default }, { window, default }, untyped param(), and lossless numeric widening
  const panel = toLocal(
    [
      { grp: "a", seq: 1, i32: 10, opt_i32: 100 as number | null, i64: 1000n, u64: 5n, f64: 1.5, dec: "10.25" },
      { grp: "a", seq: 2, i32: 20, opt_i32: null as number | null, i64: 2000n, u64: 6n, f64: 2.5, dec: "20.50" },
      { grp: "a", seq: 3, i32: 30, opt_i32: 300 as number | null, i64: 3000n, u64: 7n, f64: 3.5, dec: "30.75" },
      { grp: "b", seq: 1, i32: 40, opt_i32: 400 as number | null, i64: 4000n, u64: 8n, f64: 4.5, dec: "40.00" },
    ],
    {
      grp: t.String,
      seq: t.Int32,
      i32: t.Int32,
      opt_i32: t.Nullable(t.Int32),
      i64: t.Int64,
      u64: t.UInt64,
      f64: t.Float64,
      dec: t.Decimal(18, 2),
    },
  ).expect(law.unique("grp", "seq"), { check: true });
  const wGrp = window({ by: "grp", orderBy: "seq" });
  const shifted = panel
    .assign((r) => ({
      lag_3arg: r.i32.lag(1, wGrp, { default: -1 }),
      lead_win_opt: r.i32.lead(1, { window: wGrp, default: 999 }),
      lag_param: r.i32.lag(1, wGrp, { default: param("p_i32") }),
      lag_opt_param: r.opt_i32.lag(1, wGrp, { default: param("p_opt") }),
      widen_i32_i64: r.i32.lag(1, wGrp, { default: r.i64 }),
      widen_i32_f64: r.i32.shift(1, wGrp, { default: r.f64 }),
      widen_f64_i32: r.f64.lead(1, wGrp, { default: r.i32 }),
      widen_opt_i32_i64: r.opt_i32.lag(1, wGrp, { default: r.i64 }),
      widen_dec_i32: r.dec.lag(1, wGrp, { default: r.i32 }),
      widen_i64_u64: r.i64.lag(1, wGrp, { default: r.u64 }),
    }))
    .bind({ p_i32: -7, p_opt: -99 })
    .sortBy("grp", "seq")
    .collect();

  assert.deepEqual(shifted.col("lag_3arg").toArray(), [-1, 10, 20, -1]);
  assert.deepEqual(shifted.col("lead_win_opt").toArray(), [20, 30, 999, 999]);
  assert.deepEqual(shifted.col("lag_param").toArray(), [-7, 10, 20, -7]);
  // Nullable column preserves in-partition NULL at seq=3 (lag of seq=2's NULL) while filling out-of-bounds edges with -99!
  assert.deepEqual(shifted.col("lag_opt_param").toArray(), [-99, 100, null, -99]);
  assert.deepEqual(shifted.col("widen_i32_i64").toArray(), [1000n, 10n, 20n, 4000n]);
  assert.deepEqual(shifted.col("widen_i32_f64").toArray(), [1.5, 10, 20, 4.5]);
  assert.deepEqual(shifted.col("widen_f64_i32").toArray(), [2.5, 3.5, 30, 40]);
  assert.deepEqual(shifted.col("widen_opt_i32_i64").toArray(), [1000n, 100n, null, 4000n]);
  assert.deepEqual(shifted.col("widen_dec_i32").toArray().map(String), ["10.00", "10.25", "20.50", "40.00"]);
  assert.deepEqual(shifted.col("widen_i64_u64").toArray(), [5n, 1000n, 2000n, 8n]);

  // Unbound required param in shift default throws E-UNBOUND on collect()
  assert.equal(
    codeOf(() => panel.assign((r) => ({ p: r.i32.lag(1, wGrp, { default: param("missing_p") }) })).collect()),
    "E-UNBOUND",
  );
});

test("L4, L5, L10, S3, S5, S15 [fixture]: (#654) LocalFrame topK, groupArray, and groupUniqArray convert elements via fromInternal() across Decimal, Date, Date32, DateTime64, Int32/Int64 and round-trip through ClickHouse, CSV, JSON, and Arrow", async () => {
  const { fromArrow } = await import("../src/io.ts");
  const { buildColumn } = await import("../src/local.ts");
  const { parseDtype } = await import("../src/dtype.ts");

  // 1. Direct ClickHouse parity + toRows / toSerializableRows / toCsv / toArrow round-trip (H-05)
  const tblName = "loc_654_arr_agg";
  db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  db.exec(`
    CREATE TABLE default.${tblName} (
      seq UInt32,
      grp String,
      dec Decimal(10, 2),
      ndec Nullable(Decimal(10, 2)),
      d Date,
      d32 Date32,
      dt DateTime('UTC'),
      ts DateTime64(3, 'UTC'),
      i32 Int32,
      i64 Int64,
      f32 Float32
    ) ENGINE = MergeTree ORDER BY seq
  `);
  db.exec(`
    INSERT INTO default.${tblName} VALUES
      (1, 'A', 1.25,  1.25,  '2025-01-01', '1969-12-31', '2025-01-01 00:00:00', '2025-01-01 00:00:00.125', 10, 9007199254740993, 1.5),
      (2, 'A', 2.50,  NULL,  '2025-01-02', '1969-12-31', '2025-01-01 00:00:00', '2025-01-02 00:00:00.250', 20, 9007199254740993, 2.5),
      (3, 'A', 1.25,  2.50,  '2025-01-01', '2025-01-01', '2025-01-02 00:00:00', '2025-01-01 00:00:00.125', 10, -42,              1.5),
      (4, 'B', -0.50, NULL,  '2025-03-10', '2025-03-10', '2025-03-10 12:30:00', '2025-03-10 12:30:00.500', -7, 0,                -0.0)
  `);

  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["default"] });
  try {
    const ref = tableRef("default", tblName, {
      seq: t.UInt32,
      grp: t.String,
      dec: t.Decimal(10, 2),
      ndec: t.Nullable(t.Decimal(10, 2)),
      d: t.Date,
      d32: t.Date32,
      dt: t.DateTime("UTC"),
      ts: t.DateTime64(3, "UTC"),
      i32: t.Int32,
      i64: t.Int64,
      f32: t.Float32,
    });
    const base = await conn.attach(ref.sortBy("seq")).collect();
    const loc = toLocal(base);

    const srvTbl = await conn
      .attach(
        ref
          .groupBy("grp")
          .agg((r) => ({
            ga_dec: r.dec.groupArray(),
            ga_ndec: r.ndec.groupArray(),
            gua_dec: r.dec.groupUniqArray(),
            tk_dec: r.dec.topK(2),
            ga_d: r.d.groupArray(),
            tk_d32: r.d32.topK(2),
            gua_dt: r.dt.groupUniqArray(),
            ga_ts: r.ts.groupArray(),
            tk_ts: r.ts.topK(1),
            ga_i32: r.i32.groupArray(),
            tk_i32: r.i32.topK(2),
            ga_i64: r.i64.groupArray(),
            tk_i64: r.i64.topK(1),
            gua_f32: r.f32.groupUniqArray(),
          }))
          .sortBy("grp"),
      )
      .collect();
    const locTbl = loc
      .groupBy("grp")
      .agg((r) => ({
        ga_dec: r.dec.groupArray(),
        ga_ndec: r.ndec.groupArray(),
        gua_dec: r.dec.groupUniqArray(),
        tk_dec: r.dec.topK(2),
        ga_d: r.d.groupArray(),
        tk_d32: r.d32.topK(2),
        gua_dt: r.dt.groupUniqArray(),
        ga_ts: r.ts.groupArray(),
        tk_ts: r.ts.topK(1),
        ga_i32: r.i32.groupArray(),
        tk_i32: r.i32.topK(2),
        ga_i64: r.i64.groupArray(),
        tk_i64: r.i64.topK(1),
        gua_f32: r.f32.groupUniqArray(),
      }))
      .sortBy("grp")
      .collect();

    // Runtime cell types match ClickHouse wire representations identically
    const locRowA = locTbl.first()!;
    assert.ok(Array.isArray(locRowA.ga_dec));
    assert.equal(typeof locRowA.ga_dec[0], "object");
    assert.equal(String(locRowA.ga_dec[0]), "1.25");
    assert.equal(locRowA.ga_dec[0]!.unscaled, 125n);
    assert.equal(locRowA.ga_dec[0]!.scale, 2);
    assert.deepEqual(locRowA.ga_dec.map(String), ["1.25", "2.50", "1.25"]);
    assert.deepEqual(locRowA.ga_ndec.map(String), ["1.25", "2.50"]);
    assert.deepEqual(locRowA.tk_dec.map(String), ["1.25", "2.50"]);
    assert.equal(typeof locRowA.ga_d[0], "object");
    assert.equal(locRowA.ga_d[0]!.toISOString(), "2025-01-01");
    assert.deepEqual(locRowA.tk_d32.map((x) => x.toISOString()), ["1969-12-31", "2025-01-01"]);
    assert.equal(locRowA.ga_ts[0]!.toISOString(), "2025-01-01T00:00:00.125Z");
    assert.equal(locRowA.tk_ts[0]!.toISOString(), "2025-01-01T00:00:00.125Z");
    assert.deepEqual(locRowA.ga_i32, [10, 20, 10]);
    assert.equal(typeof locRowA.ga_i32[0], "number");
    assert.deepEqual(locRowA.tk_i32, [10, 20]);
    assert.equal(typeof locRowA.tk_i32[0], "number");
    assert.deepEqual(locRowA.ga_i64, [9_007_199_254_740_993n, 9_007_199_254_740_993n, -42n]);
    assert.deepEqual(locRowA.tk_i64, [9_007_199_254_740_993n]);

    // toSerializableRows() matches ClickHouse server output (never raw scaled ints like [125] or raw epoch days!)
    const locSer = locTbl.toSerializableRows();
    const srvSer = srvTbl.toSerializableRows();
    assert.deepEqual(locSer[0]!["ga_dec"], ["1.25", "2.50", "1.25"]);
    assert.deepEqual(locSer[0]!["tk_dec"], ["1.25", "2.50"]);
    assert.deepEqual(locSer[0]!["ga_d"], ["2025-01-01", "2025-01-02", "2025-01-01"]);
    assert.deepEqual(locSer[0]!["tk_d32"], ["1969-12-31", "2025-01-01"]);
    assert.deepEqual(locSer[0]!["ga_ts"], ["2025-01-01T00:00:00.125Z", "2025-01-02T00:00:00.250Z", "2025-01-01T00:00:00.125Z"]);
    assert.deepEqual(locSer[0]!["ga_i32"], [10, 20, 10]);
    assert.deepEqual(locSer[0]!["ga_i64"], ["9007199254740993", "9007199254740993", -42]);
    // Order-deterministic columns match server identically
    for (const k of ["grp", "ga_dec", "ga_ndec", "ga_d", "ga_ts", "tk_dec", "tk_d32", "tk_ts", "ga_i32", "tk_i32", "ga_i64", "tk_i64"] as const) {
      assert.deepEqual(locSer[0]![k], srvSer[0]![k], `row 0 mismatch on ${k}`);
      assert.deepEqual(locSer[1]![k], srvSer[1]![k], `row 1 mismatch on ${k}`);
    }
    // Set-equality on groupUniqArray columns (ClickHouse hash-table order can vary)
    for (const k of ["gua_dec", "gua_dt", "gua_f32"] as const) {
      assert.deepEqual([...(locSer[0]![k] as unknown[])].sort(), [...(srvSer[0]![k] as unknown[])].sort(), `row 0 set mismatch on ${k}`);
    }

    // toCsv() formats decimals/dates/instants properly
    const csvOut = locTbl.toCsv();
    assert.ok(csvOut.includes('[""1.25"",""2.50"",""1.25""]'), csvOut);
    assert.ok(csvOut.includes('[""2025-01-01"",""2025-01-02"",""2025-01-01""]'), csvOut);
    assert.ok(csvOut.includes('[""2025-01-01T00:00:00.125Z""]'), csvOut);

    // toArrow() encodes cleanly without crashing and round-trips identically through fromArrow()
    const rtArrow = fromArrow(locTbl.toArrow());
    assert.deepEqual(rtArrow.toSerializableRows(), locSer);
    assert.deepEqual((rtArrow.col("ga_dec").get(0) as readonly DecimalValue[]).map(String), ["1.25", "2.50", "1.25"]);
    assert.deepEqual((rtArrow.col("tk_d32").get(0) as readonly DateValue[]).map((x) => x.toISOString()), ["1969-12-31", "2025-01-01"]);
    assert.deepEqual((rtArrow.col("ga_ts").get(0) as readonly InstantValue[]).map((x) => x.toISOString()), [
      "2025-01-01T00:00:00.125Z",
      "2025-01-02T00:00:00.250Z",
      "2025-01-01T00:00:00.125Z",
    ]);

    // Windowed groupArray().cum() + downstream arr.at / explode / arr.sum compose cleanly
    const winTbl = loc
      .expect(law.unique("seq"), { assume: true })
      .filter((r) => r.grp.eq("A"))
      .select((r) => ({
        seq: r.seq,
        cum_dec: r.dec.groupArray().cum({ by: r.grp, orderBy: r.seq }),
      }))
      .assign((r) => ({
        first_dec: r.cum_dec.arr.at(1),
        sum_dec: r.cum_dec.arr.sum(),
      }))
      .sortBy("seq")
      .collect();
    assert.deepEqual(winTbl.toSerializableRows().map((r) => r["cum_dec"]), [
      ["1.25"],
      ["1.25", "2.50"],
      ["1.25", "2.50", "1.25"],
    ]);
    assert.deepEqual(winTbl.col("sum_dec").toArray().map(String), ["1.25", "3.75", "5.00"]);
    assert.deepEqual(fromArrow(winTbl.toArrow()).toSerializableRows(), winTbl.toSerializableRows());
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS default.${tblName}`);
  }

  // 2. M-01 in LocalFrame: buildColumn rejects out-of-range DateTime (never wrapping to 2106) and DateTime64(0) string cast handles pre-1970
  const dtInfo = { name: "ts", typeText: "DateTime('UTC')", dtype: parseDtype("DateTime('UTC')") };
  assert.throws(() => buildColumn(dtInfo, [-1n]), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => buildColumn(dtInfo, [4_294_967_296n]), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  const preCast = toLocal([{ s: "1969-12-31T23:59:59.500Z" }], { s: t.String })
    .assign((r) => ({ ts0: r.s.cast(t.DateTime64(0, "UTC")), ts1: r.s.cast(t.DateTime64(1, "UTC")) }))
    .collect();
  assert.equal(String(preCast.col("ts0").get(0)), "1969-12-31T23:59:59Z");
  assert.equal(String(preCast.col("ts1").get(0)), "1969-12-31T23:59:59.5Z");
});

test("S8, L9, L10 [fixture]: (#657) toLocal() withTotals() supports FixedString and Nullable(FixedString) group keys matching withRollup()/withCube()", () => {
  const fsFrame = toLocal(
    [
      { code: "US\0\0", grp: "A", v: 10n },
      { code: "EU\0\0", grp: "B", v: 20n },
      { code: "US\0\0", grp: "A", v: 5n },
    ],
    { code: t.FixedString(4), grp: t.String, v: t.Int64 },
  );

  // 1. groupBy(FixedString).agg().sortBy().withTotals()
  const tot1 = fsFrame
    .groupBy("code")
    .agg((r) => ({ s: r.v.sum(), n: count() }))
    .sortBy("code")
    .withTotals()
    .collect();
  assert.equal(tot1.columns.find((c) => c.name === "code")?.typeText, "Nullable(FixedString(4))");
  assert.deepEqual(tot1.col("code").toArray(), ["EU\0\0", "US\0\0", null]);
  assert.deepEqual(tot1.col("s").toArray(), [20n, 15n, 35n]);
  assert.deepEqual(tot1.col("n").toArray(), [1n, 2n, 3n]);

  // 2. groupBy(FixedString).withTotals().count()
  const tot2 = fsFrame.groupBy("code").withTotals().count("n").collect();
  assert.equal(tot2.columns.find((c) => c.name === "code")?.typeText, "Nullable(FixedString(4))");
  assert.equal(tot2.numRows, 3);
  assert.equal(tot2.col("code").get(2), null);
  assert.equal(tot2.col("n").get(2), 3n);

  // 3. Nullable(FixedString(4)) with NULL group key (with and without dropNull)
  const nfsFrame = toLocal(
    [
      { code: "US\0\0", v: 10n },
      { code: null, v: 25n },
      { code: "EU\0\0", v: 20n },
    ],
    { code: t.Nullable(t.FixedString(4)), v: t.Int64 },
  );
  const totNull = nfsFrame
    .groupBy("code")
    .agg((r) => ({ s: r.v.sum() }))
    .sortBy("code")
    .withTotals()
    .collect();
  assert.deepEqual(totNull.col("code").toArray(), ["EU\0\0", "US\0\0", null, null]);
  assert.deepEqual(totNull.col("s").toArray(), [20n, 10n, 25n, 55n]);

  const totDropNull = nfsFrame
    .groupBy("code", { dropNull: true })
    .agg((r) => ({ s: r.v.sum() }))
    .sortBy("code")
    .withTotals()
    .collect();
  assert.deepEqual(totDropNull.col("code").toArray(), ["EU\0\0", "US\0\0", null]);
  assert.deepEqual(totDropNull.col("s").toArray(), [20n, 10n, 30n]);

  // 4. Empty FixedString table emits 1 grand-total row with NULL key
  const emptyTot = fsFrame
    .filter((r) => r.v.gt(999n))
    .groupBy("code")
    .agg((r) => ({ s: r.v.sum(), n: count() }))
    .withTotals()
    .collect();
  assert.deepEqual(emptyTot.col("code").toArray(), [null]);
  assert.deepEqual(emptyTot.col("s").toArray(), [0n]);
  assert.deepEqual(emptyTot.col("n").toArray(), [0n]);
});

test("S3, S23, S27, L9 [fixture]: (#658) LocalFrame Tuple(Nullable) eqNullSafe/eq/isIn/law.notNull, composite float -0/NaN, when() composite literals, and keyword-named Tuple", () => {
  const frame = toLocal(
    [
      {
        id: 1,
        nt: [null, "a"],
        nt2: [null, "a"],
        nested: [[null, -0], "a"],
        named: { code: null, tag: "a" },
        af: [-0],
        tf: [-0, "a"],
        tnf: [NaN, "a"],
        mf: new Map([["k", -0]]),
        kw: { Date: "2026-01-01", String: "hello" },
      },
      {
        id: 2,
        nt: [1, "a"],
        nt2: [null, "a"],
        nested: [[1, 0], "a"],
        named: { code: 1, tag: "a" },
        af: [0],
        tf: [0, "a"],
        tnf: [null, "a"],
        mf: new Map([["k", 0]]),
        kw: { Date: "2026-01-02", String: "world" },
      },
      {
        id: 3,
        nt: [1, "b"],
        nt2: [1, "b"],
        nested: [[1, 1], "b"],
        named: { code: 1, tag: "b" },
        af: [1],
        tf: [NaN, "a"],
        tnf: [1, "b"],
        mf: new Map([["k", 1]]),
        kw: { Date: "2026-01-03", String: "ok" },
      },
    ],
    {
      id: t.Int32,
      nt: t.Tuple(t.Nullable(t.Int32), t.String),
      nt2: t.Tuple(t.Nullable(t.Int32), t.String),
      nested: t.Tuple(t.Tuple(t.Nullable(t.Int32), t.Float64), t.String),
      named: t.Tuple({ code: t.Nullable(t.Int32), tag: t.String }),
      af: t.Array(t.Float64),
      tf: t.Tuple(t.Float64, t.String),
      tnf: t.Tuple(t.Nullable(t.Float64), t.String),
      mf: t.Map(t.String, t.Float64),
      kw: t.Tuple({ Date: t.Date, String: t.String }),
    },
  );

  // 1. H-13 + H-17 + M-09 + M-11 evaluation in LocalFrame
  const out = frame
    .select((r) => ({
      id: r.id,
      nt_ns_lit: r.nt.eqNullSafe([null, "a"]),
      nt_ns_col: r.nt.eqNullSafe(r.nt2),
      nt_eq_lit: r.nt.eq([null, "a"]),
      nt_ne_lit: r.nt.ne([null, "a"]),
      nt_in: r.nt.isIn([[null, "a"], [1, "b"]]),
      nt_notin: r.nt.notIn([[null, "a"], [1, "b"]]),
      nt_in_p: r.nt.isIn(param("p_nt")),
      nested_ns: r.nested.eqNullSafe([[null, 0], "a"]),
      tf_eq_self: r.tf.eq(r.tf),
      tf_ns_self: r.tf.eqNullSafe(r.tf),
      tnf_ns_self: r.tnf.eqNullSafe(r.tnf),
      af_in_pos0: r.af.isIn([[0]]),
      af_in_neg0: r.af.isIn([[-0]]),
      tf_in_pos0: r.tf.isIn([[0, "a"]]),
      mf_in_pos0: r.mf.isIn([{ k: 0 }]),
      w_nt: when(r.id.eq(1), r.nt, [9, "other"]),
      w_named: when(r.id.eq(1), r.named, { code: 9, tag: "other" }),
      w_mf: when(r.id.eq(1), r.mf, new Map([["k", 9]])),
      kw_d: r.kw.tupleField("Date"),
      kw_s: r.kw.tupleField("String"),
    }))
    .bind({ p_nt: [[null, "a"], [1, "b"]] as never })
    .expect(law.notNull("nt_ns_lit", "nt_ns_col", "nested_ns", "tf_ns_self", "tnf_ns_self"))
    .sortBy("id")
    .collect();

  assert.deepEqual(out.col("nt_ns_lit").toArray(), [true, false, false]);
  assert.deepEqual(out.col("nt_ns_col").toArray(), [true, false, true]);
  assert.deepEqual(out.col("nt_eq_lit").toArray(), [null, null, false]);
  assert.deepEqual(out.col("nt_ne_lit").toArray(), [null, null, true]);
  assert.deepEqual(out.col("nt_in").toArray(), [null, null, true]);
  assert.deepEqual(out.col("nt_notin").toArray(), [null, null, false]);
  assert.deepEqual(out.col("nt_in_p").toArray(), [null, null, true]);
  assert.deepEqual(out.col("nested_ns").toArray(), [true, false, false]);
  // IEEE 754 NaN != NaN inside Tuple(Float64, String) and Tuple(Nullable(Float64), String) (S27)
  assert.deepEqual(out.col("tf_eq_self").toArray(), [true, true, false]);
  assert.deepEqual(out.col("tf_ns_self").toArray(), [true, true, false]);
  assert.deepEqual(out.col("tnf_ns_self").toArray(), [false, true, true]);
  // Composite -0 matches +0 and +0 matches -0 in isIn (S27)
  assert.deepEqual(out.col("af_in_pos0").toArray(), [true, true, false]);
  assert.deepEqual(out.col("af_in_neg0").toArray(), [true, true, false]);
  assert.deepEqual(out.col("tf_in_pos0").toArray(), [true, true, false]);
  assert.deepEqual(out.col("mf_in_pos0").toArray(), [true, true, false]);
  // M-09 when() composite literal results & M-11 keyword-named tupleField
  assert.deepEqual(out.toSerializableRows().map((r) => r["w_nt"]), [[null, "a"], [9, "other"], [9, "other"]]);
  assert.deepEqual(out.toSerializableRows().map((r) => r["w_named"]), [[null, "a"], [9, "other"], [9, "other"]]);
  assert.deepEqual(out.toSerializableRows().map((r) => r["w_mf"]), [{ k: 0 }, { k: 9 }, { k: 9 }]);
  assert.deepEqual(out.toSerializableRows().map((r) => r["kw_d"]), ["2026-01-01", "2026-01-02", "2026-01-03"]);
  assert.deepEqual(out.col("kw_s").toArray(), ["hello", "world", "ok"]);

  // Nullable(Tuple(Nullable(...))) via any() on empty and non-empty groups
  const emptyAgg = frame.filter((r) => r.id.eq(999)).agg((r) => ({
    ns_lit: r.nt.any().eqNullSafe([null, "a"]),
    ns_null: r.nt.any().eqNullSafe(null),
    ns_self: r.nt.any().eqNullSafe(r.nt2.any()),
  })).expect(law.notNull("ns_lit", "ns_null", "ns_self")).collect();
  assert.deepEqual(emptyAgg.toSerializableRows(), [{ ns_lit: false, ns_null: true, ns_self: true }]);

  // H-13 law.notNull refuses Tuple(Nullable) eq/ne/isIn/notIn in LocalFrame
  for (const make of [
    () => frame.select((r) => ({ x: r.nt.eq([null, "a"]) })).expect(law.notNull("x")).collect(),
    () => frame.select((r) => ({ x: r.nt.isIn([[null, "a"]]) })).expect(law.notNull("x")).collect(),
  ]) {
    assert.throws(make, (err: unknown) => err instanceof ChdfError && err.code === "E-LAW");
  }

  // H-17 bound composite NaN parameters fail with E-TYPE in LocalFrame too (S27)
  assert.throws(
    () => frame.filter((r) => r.af.eq(param("p"))).bind({ p: [NaN] }).collect(),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /isNaN\(\)/.test(err.suggestion),
  );
  assert.throws(
    () => frame.filter((r) => r.af.isIn(param("ps"))).bind({ ps: [[NaN]] as never }).collect(),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /isNaN\(\)/.test(err.suggestion),
  );
});

test("S10, L10 [fixture]: (decision 0225, #673) LocalFrame latestBy() prefers non-NULL over NULL with ClickHouse parity, scalar({ strict: true }) suggests fixes, and values()/describe() populate L10-pure readAt", async () => {
  // 1. latestBy() nullable default parity with embedded ClickHouse (asc, desc, role-default, Float64 NaN/NULL, all-NULL group, explicit { nulls: "last" }).
  db.exec("DROP TABLE IF EXISTS default.l673_latest");
  db.exec(`
    CREATE TABLE default.l673_latest (
      k String,
      ts Nullable(DateTime64(3, 'UTC')),
      score Nullable(Float64),
      seq UInt64,
      tag String
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO default.l673_latest VALUES
      ('a', '2026-01-01 00:00:00.000', 10.0, 1, 'early'),
      ('a', '2026-01-02 00:00:00.000', 20.0, 2, 'latest'),
      ('a', NULL,                      NULL, 3, 'null_row'),
      ('b', NULL,                      nan,  1, 'b_nan'),
      ('b', NULL,                      NULL, 2, 'b_null'),
      ('b', '2026-01-03 00:00:00.000', 5.0,  3, 'b_real'),
      ('c', NULL,                      NULL, 1, 'c_only1'),
      ('c', NULL,                      NULL, 2, 'c_only2')
  `);
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport(), databases: ["default"] });
  try {
    const S = tableRef("default", "l673_latest", {
      k: t.String,
      ts: t.Nullable(t.DateTime64(3, "UTC")),
      score: t.Nullable(t.Float64),
      seq: t.UInt64,
      tag: t.String,
    }).withRoles({ entityKeys: ["k"], eventTime: "ts", tieBreakSeq: "seq" });
    const localRaw = await conn.attach(S).collect();
    const L = toLocal(localRaw).withRoles({ entityKeys: ["k"], eventTime: "ts", tieBreakSeq: "seq" });

    const checkParity = async (label: string, buildQ: (f: any) => any) => {
      const serverTbl = await conn.attach(buildQ(S)).collect();
      const localTbl = buildQ(L).collect();
      assert.deepEqual(canonicalRows(localTbl), canonicalRows(serverTbl), label);
      return localTbl.toObjects();
    };

    const ascRows = await checkParity("asc default", (f) => f.latestBy({ key: "k", orderBy: ["ts", "seq"] }).select("k", "tag").sortBy("k"));
    assert.deepEqual(ascRows, [{ k: "a", tag: "latest" }, { k: "b", tag: "b_real" }, { k: "c", tag: "c_only2" }]);

    const descRows = await checkParity("desc default", (f) => f.latestBy({ key: "k", orderBy: [desc("ts"), "seq"] }).select("k", "tag").sortBy("k"));
    assert.deepEqual(descRows, [{ k: "a", tag: "early" }, { k: "b", tag: "b_real" }, { k: "c", tag: "c_only2" }]);

    const roleRows = await checkParity("role-defaulted latestBy()", (f) => f.latestBy().select("k", "tag").sortBy("k"));
    assert.deepEqual(roleRows, [{ k: "a", tag: "latest" }, { k: "b", tag: "b_real" }, { k: "c", tag: "c_only2" }]);

    // S10 places both NULL and NaN at the nulls side, so finite score 5.0 (b_real) beats both NaN (b_nan) and NULL (b_null) in ClickHouse and LocalFrame.
    const floatRows = await checkParity("Nullable(Float64) NaN vs NULL", (f) => f.latestBy({ key: "k", orderBy: ["score", "seq"] }).select("k", "tag").sortBy("k"));
    assert.deepEqual(floatRows, [{ k: "a", tag: "latest" }, { k: "b", tag: "b_real" }, { k: "c", tag: "c_only2" }]);

    const explicitLastRows = await checkParity("explicit nulls: last", (f) =>
      f.latestBy({ key: "k", orderBy: [{ by: "ts", nulls: "last" }, "seq"] }).select("k", "tag").sortBy("k"),
    );
    assert.deepEqual(explicitLastRows, [{ k: "a", tag: "null_row" }, { k: "b", tag: "b_null" }, { k: "c", tag: "c_only2" }]);

    // 2. LocalFrame.scalar({ strict: true }) E-LAW suggestions for >1 rows and 0 rows.
    assert.throws(
      () => L.select("tag").scalar({ strict: true }),
      (err: unknown) =>
        err instanceof ChdfError &&
        err.code === "E-LAW" &&
        /\.limit\(1\)/.test(err.suggestion) &&
        /agg\(\.\.\.\)/.test(err.suggestion) &&
        /strict: true/.test(err.suggestion),
    );
    assert.throws(
      () => L.filter((r) => r.k.eq("missing")).select("tag").scalar({ strict: true }),
      (err: unknown) =>
        err instanceof ChdfError &&
        err.code === "E-LAW" &&
        /strict: true/.test(err.suggestion),
    );

    // 3. LocalFrame.values() and describe() populate readAt purely from { now } or source.meta.asOf, and stay "" with zero clock calls (L10) when unset.
    const localWithNow = toLocal(localRaw, { now: "2026-05-01T12:00:00Z" });
    assert.equal(localWithNow.values("k").readAt, "2026-05-01T12:00:00.000Z");
    assert.equal(localWithNow.describe().readAt, "2026-05-01T12:00:00.000Z");

    // Per-call { now } overrides toLocal({ now }).
    assert.equal(localWithNow.values("k", { now: "2026-06-02T03:04:05.678Z" }).readAt, "2026-06-02T03:04:05.678Z");
    assert.equal(localWithNow.describe({ now: "2026-06-02T03:04:05.000000123Z" }).readAt, "2026-06-02T03:04:05.000000123Z");

    // Fallback to source.meta.asOf when no { now } is supplied.
    const { TableImpl } = await import("../src/result.ts");
    const withAsOf = new TableImpl(
      1,
      [{ info: { name: "k", typeText: "String", dtype: { kind: "string" } }, length: 1, nullCount: 0, storage: { kind: "utf8", offsets: new Int32Array([0, 1]), bytes: new Uint8Array([97]) }, readValue: () => "a" }],
      { ...localRaw.meta, asOf: "2026-04-10T00:00:00Z" },
    );
    assert.equal(toLocal(withAsOf).values("k").readAt, "2026-04-10T00:00:00Z");
    assert.equal(toLocal(withAsOf).describe().readAt, "2026-04-10T00:00:00Z");

    // Collected Table carries meta.asOf from server execution; pure fromRows() has no asOf -> "" — neither touches wall clock (L10).
    const pureLocal = toLocal([{ k: "x" }], { k: t.String });
    const realNow = Date.now;
    Date.now = () => { throw new Error("L10 violation: clock read"); };
    try {
      assert.equal(L.values("k").readAt, localRaw.meta.asOf);
      assert.equal(L.describe().readAt, localRaw.meta.asOf);
      assert.equal(pureLocal.values("k").readAt, "");
      assert.equal(pureLocal.describe().readAt, "");
      assert.equal(localWithNow.values("k").readAt, "2026-05-01T12:00:00.000Z");
    } finally {
      Date.now = realNow;
    }
  } finally {
    await conn.disconnect();
    db.exec("DROP TABLE IF EXISTS default.l673_latest");
  }
});

test("S8, L9, L10 [fixture]: #659 toLocal() preserves H-18 map.values() Nullable values, H-19 Nullable(Tuple) Array/Map defaults, and M-10 jsonPath(Tuple/Map) on JSON and Nullable(JSON)", () => {
  // H-18: map.values() on Map(String, Nullable(Int32)) preserves Array(Nullable(Int32)) and null values
  const mapRows = toLocal(
    [
      { id: 1, m: new Map<string, number | null>([["a", 10], ["b", null]]) },
      { id: 2, m: new Map<string, number | null>() },
    ],
    { id: t.UInt8, m: t.Map(t.String, t.Nullable(t.Int32)) },
  );
  const mapOut = mapRows.select((r) => ({ id: r.id, vals: r.m.map.values() })).sortBy("id").collect();
  assert.equal(mapOut.columns.find((c) => c.name === "vals")?.typeText, "Array(Nullable(Int32))");
  assert.deepEqual(mapOut.col("vals").toArray(), [[10, null], []]);
  assert.deepEqual(mapOut.toSerializableRows(), [
    { id: 1, vals: [10, null] },
    { id: 2, vals: [] },
  ]);

  // H-19: tupleAt() / tupleField() on Nullable(Tuple(Array, Map, Scalar)) return [] / {} for composites and null for scalars
  const tupRows = toLocal(
    [
      {
        grp: "hit",
        keep: true,
        pos: [[1, 2], new Map([["k", 7]]), 42] as readonly [readonly number[], ReadonlyMap<string, number>, number],
        named: { tags: ["x", "y"], meta: new Map<string, number | null>([["a", 1], ["b", null]]), score: 99 },
      },
      {
        grp: "miss",
        keep: false,
        pos: [[9], new Map([["z", 8]]), 11] as readonly [readonly number[], ReadonlyMap<string, number>, number],
        named: { tags: ["q"], meta: new Map<string, number | null>([["c", 3]]), score: 12 },
      },
    ],
    {
      grp: t.String,
      keep: t.Bool,
      pos: t.Tuple(t.Array(t.Int32), t.Map(t.String, t.Int32), t.Int32),
      named: t.Tuple({ tags: t.Array(t.String), meta: t.Map(t.String, t.Nullable(t.Int32)), score: t.Int32 }),
    },
  );
  const tupOut = tupRows
    .groupBy("grp")
    .agg((r) => ({ p: r.pos.any().where(r.keep), n: r.named.any().where(r.keep) }))
    .select((r) => ({
      grp: r.grp,
      a: r.p.tupleAt(1),
      m: r.p.tupleAt(2),
      s: r.p.tupleAt(3),
      tags: r.n.tupleField("tags"),
      meta: r.n.tupleField("meta"),
      score: r.n.tupleField("score"),
    }))
    .sortBy("grp")
    .collect();
  const colTypeMap = Object.fromEntries(tupOut.columns.map((c) => [c.name, c.typeText]));
  assert.equal(colTypeMap["a"], "Array(Int32)");
  assert.equal(colTypeMap["m"], "Map(String, Int32)");
  assert.equal(colTypeMap["s"], "Nullable(Int32)");
  assert.equal(colTypeMap["tags"], "Array(String)");
  assert.equal(colTypeMap["meta"], "Map(String, Nullable(Int32))");
  assert.equal(colTypeMap["score"], "Nullable(Int32)");
  assert.deepEqual(tupOut.toSerializableRows(), [
    { grp: "hit", a: [1, 2], m: { k: 7 }, s: 42, tags: ["x", "y"], meta: { a: 1, b: null }, score: 99 },
    { grp: "miss", a: [], m: {}, s: null, tags: [], meta: {}, score: null },
  ]);

  // M-10: jsonPath(path, t.Tuple/t.Map) on JSON and Nullable(JSON) (hit, missing path, and NULL outer JSON)
  const jsonRows = toLocal(
    [
      { grp: "a_hit", keep: true, j: { p: { a: 5, b: "ok" }, arr: [7, "hi"], m: { x: 1, y: 2 } } },
      { grp: "b_missing", keep: true, j: { other: 1 } },
      { grp: "c_null", keep: false, j: { p: { a: 9, b: "skip" }, arr: [3, "no"], m: { z: 9 } } },
    ],
    { grp: t.String, keep: t.Bool, j: t.JSON },
  );
  const jsonOut = jsonRows
    .groupBy("grp")
    .agg((r) => ({ nj: r.j.any().where(r.keep) }))
    .select((r) => ({
      grp: r.grp,
      named: r.nj.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String })),
      named_a: r.nj.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String })).tupleField("a"),
      pos: r.nj.jsonPath("arr", t.Tuple(t.Int32, t.String)),
      mp: r.nj.jsonPath("m", t.Map(t.String, t.Int32)),
    }))
    .sortBy("grp")
    .collect();
  assert.deepEqual(jsonOut.toSerializableRows(), [
    { grp: "a_hit", named: [5, "ok"], named_a: 5, pos: [7, "hi"], mp: { x: 1, y: 2 } },
    { grp: "b_missing", named: [0, ""], named_a: 0, pos: [0, ""], mp: {} },
    { grp: "c_null", named: [0, ""], named_a: 0, pos: [0, ""], mp: {} },
  ]);
});

test("L9, L10, S3, S27 [fixture]: (#672, decision 0224) LocalFrame diff/pctChange { window }, isIn([lit(...)]), isIn(emptyFrame) NULL alignment, expect().sample(), and Tuple widening/named reconciliation in when() & unionByName()", () => {
  const frame = toLocal(
    [
      { id: 1, grp: "A", ni: 10, nf: 0.0, fs: "ab\0\0", ip4: "1.2.3.4", dec: "1.50", ts: "2026-06-01T12:00:00.000Z", tup: [1, "x"], ntup: [1, "x"], i128tup: [100n, "p"], arr: [1, 2] },
      { id: 2, grp: "A", ni: null, nf: -0.0, fs: "cd\0\0", ip4: "5.6.7.8", dec: "2.00", ts: "2026-06-01T13:00:00.000Z", tup: [2, "y"], ntup: [2, "y"], i128tup: [200n, "q"], arr: [3, 4] },
      { id: 3, grp: "B", ni: 20, nf: Number.NaN, fs: "efgh", ip4: "9.10.11.12", dec: "3.00", ts: "2026-06-01T14:00:00.000Z", tup: [3, "z"], ntup: [3, "z"], i128tup: [300n, "r"], arr: [1, 2] },
      { id: 4, grp: "B", ni: 30, nf: null, fs: "ab\0\0", ip4: "1.2.3.4", dec: "4.00", ts: "2026-06-01T15:00:00.000Z", tup: [4, "w"], ntup: [4, "w"], i128tup: [400n, "s"], arr: [5] },
    ],
    {
      id: t.Int32,
      grp: t.String,
      ni: t.Nullable(t.Int32),
      nf: t.Nullable(t.Float64),
      fs: t.FixedString(4),
      ip4: t.IPv4,
      dec: t.Decimal(10, 2),
      ts: t.DateTime64(3, "UTC"),
      tup: t.Tuple(t.Int32, t.String),
      ntup: t.Tuple({ a: t.Int32, b: t.String }),
      i128tup: t.Tuple(t.Int128, t.String),
      arr: t.Array(t.Int32),
    },
  );

  // 1. diff/pctChange with { window: w } where w carries support: "perLeaf"
  const wGrp = window({ by: "grp", orderBy: "id", support: "perLeaf" });
  const winRes = frame
    .expect(law.unique("id"), { assume: true })
    .select((r) => ({
      id: r.id,
      d: r.id.diff(1, { window: wGrp }),
      p: r.id.pctChange(1, { window: wGrp }),
    }))
    .sortBy("id")
    .collect();
  assert.deepEqual(winRes.col("d").toArray(), [null, 1n, null, 1n]);
  assert.deepEqual(winRes.col("p").toArray(), [null, 1, null, 1 / 3]);

  // 2. isIn([lit(...)]) & filter map shorthand with [lit([...])]
  const nowIso = "2026-06-01T14:00:00.000Z";
  const litRes = frame
    .select((r) => ({
      id: r.id,
      id_in: r.id.isIn([lit(1, t.Int32), lit(3n, t.Int64)]),
      dec_in: r.dec.isIn([lit(2, t.Int32), lit("1.50", t.Decimal(10, 2))]),
      fs_in: r.fs.isIn([lit("ab", t.String)]),
      ip_in: r.ip4.isIn([lit("::ffff:1.2.3.4", t.IPv6)]),
      nf_zero: r.nf.isIn([lit(0, t.Int32)]),
      tup_null_item: r.tup.isIn([lit([1, "x"], t.Tuple(t.Int32, t.Nullable(t.String))), lit([2, null], t.Tuple(t.Int32, t.Nullable(t.String)))]),
      ts_rel: r.ts.isIn([ago("1h"), now()]),
    }))
    .sortBy("id")
    .collect({ now: nowIso });
  assert.deepEqual(litRes.col("id_in").toArray(), [true, false, true, false]);
  assert.deepEqual(litRes.col("dec_in").toArray(), [true, true, false, false]);
  assert.deepEqual(litRes.col("fs_in").toArray(), [true, false, false, true]);
  assert.deepEqual(litRes.col("ip_in").toArray(), [true, false, false, true]);
  assert.deepEqual(litRes.col("nf_zero").toArray(), [true, true, false, null]);
  assert.deepEqual(litRes.col("tup_null_item").toArray(), [true, null, false, false]);
  assert.deepEqual(litRes.col("ts_rel").toArray(), [false, true, true, false]);
  assert.deepEqual(
    frame.filter({ arr: [lit([1, 2], t.Array(t.Int32))] }).sortBy("id").collect().col("id").toArray(),
    [1, 3],
  );

  // 3. isIn(emptyFrame) & isIn(allNullFrame) align with isIn([]) (NULL -> false, .not() keeps NULL), while non-empty & only-NaN preserve NULL -> null
  const emptySub = frame.filter((r) => r.id.lt(0)).select("id");
  const allNullSub = frame.filter((r) => r.ni.isNull()).select("ni");
  const nonEmptySub = frame.filter((r) => r.id.eq(1)).select("ni");
  const onlyNaNSub = frame.filter((r) => r.nf.isNaN()).select("nf");
  const subRes = frame
    .select((r) => ({
      id: r.id,
      ni_arr: r.ni.isIn([]),
      ni_empty: r.ni.isIn(emptySub),
      ni_allnull: r.ni.isIn(allNullSub),
      ni_nonempty: r.ni.isIn(nonEmptySub),
      ni_empty_not: r.ni.isIn(emptySub).not(),
      nf_onlynan: r.nf.isIn(onlyNaNSub),
    }))
    .sortBy("id")
    .collect();
  assert.deepEqual(subRes.col("ni_arr").toArray(), [false, false, false, false]);
  assert.deepEqual(subRes.col("ni_empty").toArray(), [false, false, false, false]);
  assert.deepEqual(subRes.col("ni_allnull").toArray(), [false, false, false, false]);
  assert.deepEqual(subRes.col("ni_nonempty").toArray(), [true, null, false, false]);
  assert.deepEqual(subRes.col("ni_empty_not").toArray(), [true, true, true, true]);
  // For only-NaN subquery: 0.0 -> false, -0.0 -> false, NaN -> false, NULL -> null (1 non-NULL item exists)
  assert.deepEqual(subRes.col("nf_onlynan").toArray(), [false, false, false, null]);
  assert.deepEqual(
    frame.filter((r) => r.ni.isIn(emptySub).not()).sortBy("id").collect().col("id").toArray(),
    [1, 2, 3, 4],
  );

  // 6. LocalFrame expect().sample() works cleanly
  const sampled = frame.expect(law.notNull("id")).sample(0.5).collect();
  assert.ok(sampled.numRows >= 0 && sampled.numRows <= 4);

  // 7. Tuple widening & named/unnamed reconciliation in when() and unionByName() (including Int128 -> Decimal & FixedString -> String)
  const wRes = frame
    .filter((r) => r.id.le(2))
    .select((r) => ({
      id: r.id,
      mixed: when(r.id.eq(1), r.ntup, lit([99n, null], t.Tuple(t.Int64, t.Nullable(t.String)))),
      same: when(r.id.eq(1), r.ntup, lit({ a: 99n, b: "alt" }, t.Tuple({ a: t.Int64, b: t.String }))),
      diff: when(r.id.eq(1), r.ntup, lit({ x: 99, y: "alt" }, t.Tuple({ x: t.Int32, y: t.String }))),
      i128dec: when(r.id.eq(1), r.i128tup, lit(["12.34", "d"], t.Tuple(t.Decimal(76, 2), t.String))),
    }))
    .sortBy("id")
    .collect();
  assert.equal(wRes.columns.find((c) => c.name === "mixed")?.typeText, "Tuple(Int64, Nullable(String))");
  assert.equal(wRes.columns.find((c) => c.name === "same")?.typeText, "Tuple(a Int64, b String)");
  assert.equal(wRes.columns.find((c) => c.name === "diff")?.typeText, "Tuple(Int32, String)");
  assert.equal(wRes.columns.find((c) => c.name === "i128dec")?.typeText, "Tuple(Decimal(76, 2), String)");
  assert.deepEqual(wRes.col("mixed").toArray(), [[1n, "x"], [99n, null]]);
  assert.deepEqual(wRes.col("same").toArray(), [[1n, "x"], [99n, "alt"]]);
  assert.deepEqual(wRes.col("diff").toArray(), [[1, "x"], [99, "alt"]]);
  assert.deepEqual(wRes.toSerializableRows().map((r) => r["i128dec"]), [["100.00", "p"], ["12.34", "d"]]);

  const uL = frame.filter((r) => r.id.eq(1)).select((r) => ({ id: r.id, pair: r.ntup, fst: lit(["ab", 1], t.Tuple(t.FixedString(4), t.Int32)) }));
  const uR = frame.filter((r) => r.id.eq(2)).select((r) => ({ id: r.id, pair: lit([20n, null], t.Tuple(t.Int64, t.Nullable(t.String))), fst: lit(["xy", 2n], t.Tuple(t.String, t.Int64)) }));
  const uRes = uL.unionByName(uR).sortBy("id").collect();
  assert.equal(uRes.columns.find((c) => c.name === "pair")?.typeText, "Tuple(Int64, Nullable(String))");
  assert.equal(uRes.columns.find((c) => c.name === "fst")?.typeText, "Tuple(String, Int64)");
  assert.deepEqual(uRes.col("pair").toArray(), [[1n, "x"], [20n, null]]);
  assert.deepEqual(uRes.col("fst").toArray(), [["ab", 1n], ["xy", 2n]]);
  // Verify toArrow() succeeds on widened Tuple table
  assert.ok(uRes.toArrow().byteLength > 0);
});

test("L1, L4, L5, L10, S3, S5, S14 [fixture]: vectorized LocalFrame filter and single-key groupBy/agg match row evaluator bit-for-bit across NaN, -0.0, null, Int64 wrap/mean, and detach safety (#713)", async () => {
  const { fromRows } = await import("../src/io.ts");
  const INT64_MAX = (1n << 63n) - 1n;
  const tbl = fromRows(
    [
      { sym: "A", fk: 0, i32: 10, i64: INT64_MAX, f: 1.5 },
      { sym: "A", fk: -0, i32: 20, i64: 2n, f: Number.NaN },
      { sym: "A", fk: Number.NaN, i32: null, i64: null, f: -0 },
      { sym: "B", fk: Number.NaN, i32: -5, i64: 100n, f: Number.NaN },
      { sym: "B", fk: null, i32: null, i64: null, f: null },
      { sym: null, fk: null, i32: 7, i64: -3n, f: 2.5 },
      { sym: "café🚀", fk: 1.25, i32: 3, i64: 1n, f: -4.0 },
    ],
    {
      columns: {
        sym: t.Nullable(t.String),
        fk: t.Nullable(t.Float64),
        i32: t.Nullable(t.Int32),
        i64: t.Nullable(t.Int64),
        f: t.Nullable(t.Float64),
      },
    },
  );

  // 1. Vectorized filter parity (including chained selection vectors, flipped operand, param, NaN, -0.0, null)
  const vecFilt = toLocal(tbl)
    .filter((r) => [r.f.ne(999), r.i32.gt(param("minI32"))])
    .filter((r) => lit(100).gt(r.i32))
    .bind({ minI32: 0 })
    .collect();
  // Compare against non-vectorizable equivalent (r.f.add(0) forces row evaluator fallback)
  const fbFilt = toLocal(tbl)
    .filter((r) => [r.f.add(0).ne(999), r.i32.add(0).gt(param("minI32"))])
    .filter((r) => lit(100).gt(r.i32.add(0)))
    .bind({ minI32: 0 })
    .collect();
  assert.deepEqual(vecFilt.toObjects(), fbFilt.toObjects());

  // NaN equality & inequality parity + -0.0 equality parity
  const neNaN = toLocal(tbl).filter((r) => r.f.ne(1.5)).collect();
  assert.equal(neNaN.numRows, 5); // excludes row 0 (1.5) and row 4 (null); keeps both NaNs, -0, 2.5, -4
  const eqZero = toLocal(tbl).filter((r) => r.fk.eq(0)).collect();
  assert.equal(eqZero.numRows, 2); // matches both +0 and -0

  // 2. Vectorized single-key groupBy/agg parity (UTF-8 short ASCII + multi-byte + null key, Int64 wrap sum vs exact mean)
  const vecAgg = toLocal(tbl)
    .groupBy("sym")
    .agg((r) => ({
      n: count(),
      ni32: r.i32.count(),
      si32: r.i32.sum(),
      mi32: r.i32.mean(),
      si64: r.i64.sum(),
      mi64: r.i64.mean(),
      fsum: r.f.sum(),
      fmin: r.f.min(),
      fmax: r.f.max(),
      fmean: r.f.mean(),
      i64min: r.i64.min(),
      i64max: r.i64.max(),
    }))
    .collect()
    .toObjects();
  const bySym = new Map(vecAgg.map((r) => [r["sym"], r]));
  const gA = bySym.get("A")!;
  assert.equal(gA["n"], 3n);
  assert.equal(gA["ni32"], 2n);
  assert.equal(gA["si32"], 30n);
  assert.equal(gA["mi32"], 15);
  // INT64_MAX + 2 wraps modulo 2^64 to INT64_MIN + 1 in sum() (S14), whereas mean() uses unbounded bigint ratio
  assert.equal(gA["si64"], -(1n << 63n) + 1n);
  assert.equal(gA["mi64"], Number(((1n << 63n) + 1n) / 2n));
  assert.ok(Number.isNaN(gA["fsum"] as number));
  // S3: min/max skip NaN when non-NaN exists
  assert.equal(gA["fmin"], -0);
  assert.equal(gA["fmax"], 1.5);
  assert.ok(Number.isNaN(gA["fmean"] as number));

  const gB = bySym.get("B")!;
  assert.equal(gB["n"], 2n);
  // S3: all non-null values in group B are NaN -> min/max return NaN
  assert.ok(Number.isNaN(gB["fmin"] as number));
  assert.ok(Number.isNaN(gB["fmax"] as number));
  assert.equal(gB["i64min"], 100n);
  assert.equal(gB["i64max"], 100n);
  assert.equal(bySym.get(null)!["si32"], 7n);
  assert.equal(bySym.get("café🚀")!["fmin"], -4);

  // 3. Float64 group key canonicalizes -0 to +0 and merges all NaNs (S5), and dropNull excludes NULL group
  const fkAgg = toLocal(tbl)
    .groupBy("fk", { dropNull: true })
    .agg((r) => ({ n: count(), si32: r.i32.sum() }))
    .collect()
    .toObjects();
  assert.equal(fkAgg.length, 3); // 0 (-0/+0 merged), NaN (both merged), 1.25
  const fkZero = fkAgg.find((r) => r["fk"] === 0)!;
  assert.ok(Object.is(fkZero["fk"], 0));
  assert.equal(fkZero["n"], 2n);
  const fkNaN = fkAgg.find((r) => Number.isNaN(r["fk"] as number))!;
  assert.equal(fkNaN["n"], 2n);

  // 4. Empty table grouped by single key returns 0 rows, and lazy select preserves vectorization
  const emptyTbl = fromRows([], { columns: { sym: t.String, x: t.Float64 } });
  assert.equal(toLocal(emptyTbl).groupBy("sym").agg((r) => ({ n: count(), s: r.x.sum() })).collect().numRows, 0);
  const lazySel = toLocal(tbl).select("sym", "i32").filter((r) => r.i32.ge(7)).groupBy("sym").agg((r) => ({ s: r.i32.sum() })).collect();
  assert.equal(lazySel.numRows, 2);

  // 5. Detach safety: detaching source Table before collect() still throws E-DETACHED (L1, L10)
  const detachable = fromRows([{ k: "x", v: 1 }], { columns: { k: t.String, v: t.Int32 } });
  const lazyFrame = toLocal(detachable).filter((r) => r.v.gt(0));
  detachable.detach();
  assert.throws(
    () => lazyFrame.collect(),
    (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED",
  );
});

