// toLocal in chdf (§5.7, M5 #49, decision 0097): in-memory subset (`filter`, `select`, `sortBy`, `head`,
// and `groupBy().agg()` with `count`, `sum`, `min`, `max`, `mean`), parity-tested against
// live ClickHouse on S2, S3, S4, S5, S13, S14, and S19, plus E-UNSUPPORTED-LOCAL and E-DETACHED.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ChdfError,
  asc,
  connect,
  count,
  desc,
  fn,
  param,
  sql,
  t,
  tableRef,
  toLocal,
  where,
  type Table,
} from "../src/index.ts";
import { engine } from "./fixture.ts";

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

  // E-UNSUPPORTED-LOCAL on every non-listed reduction kernel, distinct(), computed select, raw/fn/param/window.
  assert.equal(codeOf(() => lf.groupBy("grp").agg((r) => ({ m: r.val.median() }))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.groupBy("grp").agg((r) => ({ q: r.val.quantile(0.9) }))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.groupBy("grp").agg((r) => ({ v: r.val.var() }))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.groupBy("grp").agg((r) => ({ s: r.val.std() }))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.groupBy("grp").agg((r) => ({ u: r.label.nunique() }))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.groupBy("grp").agg((r) => ({ s: r.qty.sum().distinct() }))), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.select(((r: any) => ({ x: r.id })) as never)), "E-UNSUPPORTED-LOCAL");
  assert.equal(codeOf(() => lf.filter((r) => r.id.eq(param("p", t.Int32)))), "E-UNSUPPORTED-LOCAL");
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

  // 5. Validation errors: drop all columns, duplicate rename, unsupported full join
  assert.equal(codeOf(() => toLocal(fetched).select("id").drop("id")), "E-TYPE");
  assert.equal(codeOf(() => toLocal(fetched).rename({ id: "grp" })), "E-DUPCOL");
  assert.equal(codeOf(() => toLocal(fetched).join(rightFetched, { on: { grp: "rkey" }, how: "full" as never })), "E-UNSUPPORTED-LOCAL");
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


