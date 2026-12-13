// Compile-time error verb/path attribution and E-SERVER offset mapping via CompiledQuery.map (#457, spec §10).

import assert from "node:assert/strict";
import { test } from "node:test";
import { connectLocal } from "../src/chdb.ts";
import { buildConnection } from "../src/connect.ts";
import { mapServerErrorLocation } from "../src/http-wire.ts";
import { defaultCapabilities } from "../src/probe.ts";
import { createDirectTransport, verifyResponsePayload } from "../src/transport.ts";
import {
  ChdfError,
  catalog,
  connect,
  count,
  fn,
  law,
  lit,
  loadPlan,
  param,
  sql,
  t,
  tableRef,
  type CompiledQuery,
  type Transport,
  type TransportRequest,
} from "../src/index.ts";
import { trades } from "./fixture.ts";
import { snapshotOf, table } from "./snapshots.ts";

function catchChdfError(run: () => unknown): ChdfError {
  try {
    run();
  } catch (err) {
    assert.ok(err instanceof ChdfError, `expected ChdfError, got ${err}`);
    return err;
  }
  assert.fail("expected function to throw ChdfError");
}

async function catchChdfErrorAsync(run: () => Promise<unknown>): Promise<ChdfError> {
  try {
    await run();
  } catch (err) {
    assert.ok(err instanceof ChdfError, `expected ChdfError, got ${err}`);
    return err;
  }
  assert.fail("expected async function to throw ChdfError");
}

const enc = new TextEncoder();

test("L13 [fixture]: §10 builder-time errors attach exact verb index and root path without changing error messages", () => {
  const u = trades as any;
  const right = tableRef("market", "ref", { symbol: t.String, tag: t.String, ts: t.DateTime64(3, "UTC") });
  const other = tableRef("market", "other", { a: t.Int64 });

  const filterErr = catchChdfError(() => u.filter((r: any) => r.no_such_col.eq(1)));
  assert.equal(filterErr.code, "E-NAME");
  assert.equal(filterErr.verb, 1);
  assert.deepEqual(filterErr.path, ["root"]);
  assert.match(filterErr.message, /^E-NAME: There is no column "no_such_col" in filter\(\)/);
  assert.doesNotMatch(filterErr.message, /\bverb\b|\bpath\b/);

  const assignErr = catchChdfError(() => trades.filter((r) => r.qty.gt(0)).assign((r: any) => ({ bad: r.missing.add(1) })));
  assert.equal(assignErr.code, "E-NAME");
  assert.equal(assignErr.verb, 2);
  assert.deepEqual(assignErr.path, ["root"]);

  const f2 = trades.filter((r) => r.qty.gt(0)) as any;
  assert.equal(catchChdfError(() => u.select("symbol", "missing")).verb, 1);
  assert.equal(catchChdfError(() => f2.drop("missing")).verb, 2);
  assert.equal(catchChdfError(() => f2.rename({ missing: "x" })).verb, 2);
  assert.equal(catchChdfError(() => f2.valueCounts("missing")).verb, 2);
  assert.equal(catchChdfError(() => f2.distinctValues("missing")).verb, 2);
  assert.equal(catchChdfError(() => f2.sortBy("missing")).verb, 2);
  assert.equal(catchChdfError(() => u.groupBy("missing").agg(() => ({ n: count() }))).verb, 1);
  assert.equal(catchChdfError(() => u.agg((r: any) => ({ bad: r.price }))).verb, 1);
  assert.equal(catchChdfError(() => u.resample("1h", { on: "missing" }).agg(() => ({ n: count() }))).verb, 1);
  assert.equal(catchChdfError(() => u.join(right, { on: ["missing"] })).verb, 1);
  assert.equal(catchChdfError(() => u.leftJoin(right, { on: ["missing"] })).verb, 1);
  assert.equal(catchChdfError(() => u.semiJoin(right, { on: ["missing"] })).verb, 1);
  assert.equal(catchChdfError(() => u.antiJoin(right, { on: ["missing"] })).verb, 1);
  assert.equal(catchChdfError(() => u.asofJoin(right, { on: ["symbol"], time: ["ts", "missing"] })).verb, 1);
  assert.equal(catchChdfError(() => f2.union(other)).verb, 2);
  assert.equal(catchChdfError(() => u.latestBy({ key: ["missing"], orderBy: ["ts"] })).verb, 1);
  assert.equal(catchChdfError(() => trades.explode("symbol" as never)).verb, 1);
  assert.equal(catchChdfError(() => f2.final()).verb, 2);
  assert.equal(catchChdfError(() => trades.tap("nope" as never)).verb, 1);
  assert.equal(catchChdfError(() => u.withRoles({ eventTime: "missing" })).verb, 1);
  assert.equal(catchChdfError(() => trades.join(right, { on: ["symbol"], knownAt: "later" })).verb, 1);

  const expectFirstErr = catchChdfError(() => u.expect(law.unique("missing" as any)));
  assert.equal(expectFirstErr.verb, 1);
  assert.deepEqual(expectFirstErr.path, ["root"]);

  const expectStackedErr = catchChdfError(() => u.expect(law.notNull("symbol")).expect(law.unique("missing" as any)));
  assert.equal(expectStackedErr.verb, 1);
  assert.deepEqual(expectStackedErr.path, ["root"]);

  const limitErr = catchChdfError(() => trades.limit(-1));
  assert.equal(limitErr.verb, 1);
  assert.deepEqual(limitErr.path, ["root"]);

  const limitByErr = catchChdfError(() => u.limitBy(1, { by: ["missing"] }));
  assert.equal(limitByErr.verb, 1);
  assert.deepEqual(limitByErr.path, ["root"]);
});

test("S1, L13 [fixture]: §10 deferred proof refusals (E-LAW, E-ORDER) attach verb and NodePath on ledger(), sql(), and right-side joins", () => {
  const unproved = trades.filter((r) => r.qty.gt(0)).expect(law.unique("symbol"));
  const ledgerErr = catchChdfError(() => unproved.ledger());
  assert.equal(ledgerErr.code, "E-LAW");
  assert.equal(ledgerErr.verb, 2);
  assert.deepEqual(ledgerErr.path, ["root"]);
  const sqlErr = catchChdfError(() => unproved.sql());
  assert.equal(sqlErr.code, "E-LAW");
  assert.equal(sqlErr.verb, 2);
  assert.deepEqual(sqlErr.path, ["root"]);

  const missingOrder = trades.agg((r) => ({ firstPx: r.price.first() })).filter((r) => r.firstPx.gt(0));
  const orderLedgerErr = catchChdfError(() => missingOrder.ledger());
  assert.equal(orderLedgerErr.code, "E-ORDER");
  assert.equal(orderLedgerErr.verb, 1);
  assert.deepEqual(orderLedgerErr.path, ["root", "source"]);
  const orderSqlErr = catchChdfError(() => missingOrder.sql());
  assert.equal(orderSqlErr.code, "E-ORDER");
  assert.equal(orderSqlErr.verb, 1);
  assert.deepEqual(orderSqlErr.path, ["root", "source"]);

  const right = tableRef("market", "ref", { symbol: t.String, px: t.Float64 }).expect(law.unique("symbol"));
  const joined = trades.join(right, { on: ["symbol"] });
  const joinLedgerErr = catchChdfError(() => joined.ledger());
  assert.equal(joinLedgerErr.code, "E-LAW");
  assert.equal(joinLedgerErr.verb, 1);
  assert.deepEqual(joinLedgerErr.path, ["root", "right"]);
  const joinSqlErr = catchChdfError(() => joined.sql());
  assert.equal(joinSqlErr.code, "E-LAW");
  assert.equal(joinSqlErr.verb, 1);
  assert.deepEqual(joinSqlErr.path, ["root", "right"]);
});

test("L13 [fixture]: §10 loadPlan/compile errors attach exact verb and AST NodePath across bind, compiles, placesWindows, param checks, and sql staging", () => {
  const snap = snapshotOf([
    table("market", "trades", [
      ["symbol", "LowCardinality(String)"],
      ["side", "Enum8('BUY' = 1, 'SELL' = 2)"],
      ["ts", "DateTime64(3, 'UTC')"],
      ["price", "Float64"],
      ["qty", "UInt32"],
      ["fee", "Nullable(Float64)"],
      ["venue", "Nullable(String)"],
    ]),
    table("market", "ref", [
      ["symbol", "String"],
      ["qty", "UInt32"],
    ]),
  ]);
  const cat = catalog(snap);
  const right = tableRef("market", "ref", { symbol: t.String, qty: t.UInt32 });

  // 1. Nested expression column error inside join right-side assign
  const joinPlan = structuredClone(
    trades
      .join(right.assign((r) => ({ doubled: r.qty.add(lit(1, t.UInt32)) })), { on: ["symbol"] })
      .toIR(),
  ) as any;
  joinPlan.root.right.exprs[0][1].lhs.name = "missing_right_col";
  const rightAssignErr = catchChdfError(() => cat.frame(loadPlan(joinPlan, { mode: "safe" })).sql());
  assert.equal(rightAssignErr.code, "E-NAME");
  assert.equal(rightAssignErr.verb, 1);
  assert.deepEqual(rightAssignErr.path, ["root", "right", "exprs", 0, 1, "lhs"]);

  // 2. Unknown table schema (scan verb = 0)
  const missingTblPlan = structuredClone(trades.filter((r) => r.qty.gt(0)).toIR()) as any;
  missingTblPlan.root.source.table = "ghost";
  const scanErr = catchChdfError(() => cat.frame(loadPlan(missingTblPlan, { mode: "safe" })).sql());
  assert.equal(scanErr.code, "E-NAME");
  assert.equal(scanErr.verb, 0);
  assert.deepEqual(scanErr.path, ["root", "source"]);

  // 3. Nested E-TYPE cast/comparison failure inside filter predicate
  const badPredPlan = structuredClone(
    trades.filter((r) => r.symbol.eq("SPY")).assign((r) => ({ q: r.qty })).toIR(),
  ) as any;
  badPredPlan.root.source.predicates[0] = { kind: "bin", op: "EQ", lhs: { kind: "col", name: "symbol" }, rhs: { kind: "lit", type: "Int64", value: "1" } };
  const predTypeErr = catchChdfError(() => cat.frame(loadPlan(badPredPlan, { mode: "safe" })).sql());
  assert.equal(predTypeErr.code, "E-TYPE");
  assert.equal(predTypeErr.verb, 1);
  assert.deepEqual(predTypeErr.path, ["root", "source", "predicates", 0]);

  // 4. Parameter conflict across verbs (#use)
  const conflictParamErr = catchChdfError(() =>
    trades
      .filter((r) => r.symbol.eq(param("shared")))
      .assign((r) => ({ flag: r.qty.eq(param("shared")) }))
      .sql(),
  );
  assert.equal(conflictParamErr.code, "E-TYPE");
  assert.equal(conflictParamErr.verb, 2);
  assert.deepEqual(conflictParamErr.path, ["root", "exprs", 0, 1, "rhs"]);

  // 5. bind() null / non-array list / NaN parameter validation attaches first use verb & path
  const nullParamErr = catchChdfError(() =>
    trades.assign((r) => ({ flag: r.symbol.eq(param("s")) })).bind({ s: null }).sql(),
  );
  assert.equal(nullParamErr.code, "E-TYPE");
  assert.equal(nullParamErr.verb, 1);
  assert.deepEqual(nullParamErr.path, ["root", "exprs", 0, 1, "rhs"]);

  const listParamErr = catchChdfError(() =>
    trades.filter((r) => r.symbol.isIn(param("syms"))).bind({ syms: "SPY" }).sql(),
  );
  assert.equal(listParamErr.code, "E-TYPE");
  assert.equal(listParamErr.verb, 1);
  assert.deepEqual(listParamErr.path, ["root", "predicates", 0, "values", 0]);

  const nanParamErr = catchChdfError(() =>
    trades.filter((r) => r.price.gt(param("p"))).bind({ p: Number.NaN }).sql(),
  );
  assert.equal(nanParamErr.code, "E-TYPE");
  assert.equal(nanParamErr.verb, 1);
  assert.deepEqual(nanParamErr.path, ["root", "predicates", 0, "rhs"]);

  // 6. placesWindows() E-CAPABILITY on window in aggregation measure (via loadPlan)
  const validWindowPlan = trades.assign((r) => ({ s: r.qty.sum().over() })).toIR() as any;
  const badWindowAgg = structuredClone(trades.groupBy("symbol").agg(() => ({ n: count() })).toIR()) as any;
  badWindowAgg.root.measures[0][1] = structuredClone(validWindowPlan.root.exprs[0][1]);
  const winPlaceErr = catchChdfError(() => cat.frame(loadPlan(badWindowAgg, { mode: "safe" })).sql());
  assert.equal(winPlaceErr.code, "E-CAPABILITY");
  assert.equal(winPlaceErr.verb, 1);
  assert.deepEqual(winPlaceErr.path, ["root", "measures", 0, 1]);

  // 7. compiles() E-COMBO inside union inputs[1]
  const unionErrPlan = structuredClone(
    trades
      .groupBy("symbol")
      .agg((r) => ({ m: r.price.mean() }))
      .union(trades.groupBy("symbol").agg((r) => ({ m: r.price.first({ orderBy: ["ts"] }) })))
      .toIR(),
  ) as any;
  unionErrPlan.root.inputs[1].measures[0][1].distinct = true;
  const compilesComboErr = catchChdfError(() => cat.frame(loadPlan(unionErrPlan, { mode: "safe" })).sql());
  assert.equal(compilesComboErr.code, "E-COMBO");
  assert.equal(compilesComboErr.verb, 1);
  assert.deepEqual(compilesComboErr.path, ["root", "inputs", 1, "measures", 0, 1]);

  // 8. Aggregate measure E-CAPABILITY with exact verb and nested path
  const mixedOrderErr = catchChdfError(() =>
    trades
      .expect(law.unique("symbol", "ts"), { assume: true })
      .agg((r) => ({ f: r.price.first({ orderBy: ["ts", { by: "symbol", dir: "desc" }] }) }))
      .sql(),
  );
  assert.equal(mixedOrderErr.code, "E-CAPABILITY");
  assert.equal(mixedOrderErr.verb, 2);
  assert.deepEqual(mixedOrderErr.path, ["root", "measures", 0, 1]);
});

test("L8 [fixture]: §10 mapServerErrorLocation handles position, at-position, dual-position 26.11, line/col, wireSql wrappers, and unique token fallbacks", () => {
  // Opaque sql`...` without .as(...) wraps sql in SELECT toString(...) FROM (<sql>) AS _chdf_w
  const compiled = trades
    .filter((r) => r.qty.gt(1))
    .assign((r) => ({ bad: sql`1 + * ${r.price}` }))
    .sql();
  const rawIdx = compiled.sql.indexOf("1 + *");
  assert.ok(rawIdx > 0, compiled.sql);
  const targetEntry = compiled.map.find(
    (e) => e.verb === 2 && e.range[0] <= rawIdx && rawIdx < e.range[1] && e.path[e.path.length - 1] === 1,
  );
  assert.ok(targetEntry, "expected source map entry inside assign expression");

  // 1-based position inside SQL
  const pos1 = rawIdx + 5;
  const hit1 = mapServerErrorLocation(`Syntax error: failed at position ${pos1} (*): expected one of ...`, {
    sql: compiled.sql,
    map: compiled.map,
  });
  assert.equal(hit1?.verb, 2);
  assert.deepEqual(hit1?.path, targetEntry.path);

  // "at position N" variant
  const hitAt = mapServerErrorLocation(`Unexpected token (at position ${pos1})`, {
    sql: compiled.sql,
    map: compiled.map,
  });
  assert.equal(hitAt?.verb, 2);
  assert.deepEqual(hitAt?.path, targetEntry.path);

  // wireSql wrapper shift (SELECT toString(_chdf_w.`bad`) ... FROM (<sql>) AS _chdf_w FORMAT ArrowStream)
  const shift = compiled.wireSql.indexOf(compiled.sql);
  assert.ok(shift > 0, `expected wrapper around sql in wireSql: ${compiled.wireSql}`);
  const wirePos1 = rawIdx + 5 + shift;
  const hitWire = mapServerErrorLocation(
    `Syntax error: failed at position ${wirePos1} (*)`,
    compiled,
    `${compiled.wireSql}\nFORMAT ArrowStream`,
  );
  assert.equal(hitWire?.verb, 2);
  assert.deepEqual(hitWire?.path, targetEntry.path);

  // ClickHouse 26.11 dual position (first points past inner SQL to FORMAT/FROM, second points inside SQL)
  const pastEndPos = compiled.wireSql.length + 50;
  const hitDual = mapServerErrorLocation(
    `Syntax error: failed at position ${pastEndPos} (FORMAT): Unmatched parentheses: '(' at position ${wirePos1} is never closed`,
    compiled,
    `${compiled.wireSql}\nFORMAT ArrowStream`,
  );
  assert.equal(hitDual?.verb, 2);
  assert.deepEqual(hitDual?.path, targetEntry.path);

  // Multiline line L, col C when position N is absent
  const multiSql = `SELECT 1 AS a\nFROM market.trades\nWHERE ${"1 + *"}`;
  const multiQuery: CompiledQuery = {
    ...(compiled as unknown as CompiledQuery),
    sql: multiSql,
    wireSql: `${multiSql}\nFORMAT RowBinaryWithNamesAndTypes`,
    map: [
      { path: ["root", "source"], verb: 0, range: [0, 31] },
      { path: ["root", "predicates", 0], verb: 1, range: [32, multiSql.length] },
    ],
  };
  const hitLineCol = mapServerErrorLocation("Syntax error (line 3, col 11)", multiQuery, multiQuery.wireSql);
  assert.equal(hitLineCol?.verb, 1);
  assert.deepEqual(hitLineCol?.path, ["root", "predicates", 0]);

  // Unique token fallback for Code 46 (UNKNOWN_FUNCTION)
  const fnQuery = trades
    .filter((r) => r.qty.gt(0))
    .assign((r) => ({ bad: sql`missing_udf(${r.qty})` }))
    .sql();
  const fnHit = mapServerErrorLocation("Function with name `missing_udf` does not exist. In scope ...", fnQuery);
  assert.equal(fnHit?.verb, 2);
  assert.ok(fnHit?.path?.[0] === "root" && fnHit.path.includes("exprs"));

  // Ambiguous token across two verbs does NOT guess
  const ambigQuery = trades
    .filter((r) => sql`dup_fn(${r.qty})`.as(t.Int64).eq(1))
    .assign((r) => ({ y: sql`dup_fn(${r.qty})` }))
    .sql();
  const ambigHit = mapServerErrorLocation("Function with name `dup_fn` does not exist. In scope ...", ambigQuery);
  assert.equal(ambigHit, undefined);
});

test("L8 [fixture]: §10 httpTransport and connect() attach E-SERVER verb/path across HTTP 400, mid-stream __exception__, framed packets, mock Transport, describe(), and budget enrichment", async () => {
  const compiled = trades
    .filter((r) => r.qty.gt(1))
    .assign((r) => ({ bad: sql`1 + * ${r.price}` }))
    .sql();
  const rawIdx = compiled.sql.indexOf("1 + *");
  const shift = compiled.wireSql.indexOf(compiled.sql);
  assert.ok(shift > 0);
  const pos1 = rawIdx + 5 + shift;

  // 1. HTTP 400 buffered error via createDirectTransport
  const tr400 = createDirectTransport({
    url: "http://mock.invalid:8123",
    fetch: async () =>
      new Response(`Code: 62. DB::Exception: Syntax error: failed at position ${pos1} (*). (SYNTAX_ERROR)`, {
        status: 400,
        headers: { "x-clickhouse-exception-code": "62" },
      }),
  });
  const err400 = await catchChdfErrorAsync(() =>
    tr400.execute({ queryId: "q400", query: compiled as unknown as CompiledQuery, small: true }),
  );
  assert.equal(err400.code, "E-SERVER");
  assert.equal(err400.verb, 2);
  assert.ok(err400.path && err400.path[0] === "root" && err400.path.includes("exprs"));

  // 2a. HTTP 200 buffered mid-stream __exception__ tag block (verifyResponsePayload)
  const tag = "ERRTAG01";
  const excText = `Code: 62. DB::Exception: Syntax error: failed at position ${pos1} (*). (SYNTAX_ERROR)\n`;
  const blockBody = `\r\n__exception__\r\n${tag}\r\n${excText}${excText.length} ${tag}\r\n__exception__\r\n`;
  const trStreamBuffered = createDirectTransport({
    url: "http://mock.invalid:8123",
    fetch: async () =>
      new Response(blockBody, { status: 200, headers: { "x-clickhouse-exception-tag": tag } }),
  });
  const errBufferedBlock = await catchChdfErrorAsync(() =>
    trStreamBuffered.execute({ queryId: "qStreamBuf", query: compiled as unknown as CompiledQuery, small: false }),
  );
  assert.equal(errBufferedBlock.code, "E-SERVER");
  assert.equal(errBufferedBlock.verb, 2);
  assert.ok(errBufferedBlock.path?.includes("exprs"));

  // 2b. HTTP 200 streaming (ArrowStream) mid-stream __exception__ tag block (streamBatches)
  const trStreamRaw = createDirectTransport({
    url: "http://mock.invalid:8123",
    fetch: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode(blockBody));
            controller.close();
          },
        }),
        { status: 200, headers: { "x-clickhouse-exception-tag": tag } },
      ),
  });
  const arrowQuery: CompiledQuery = { ...(compiled as unknown as CompiledQuery), codec: "arrow_uncompressed" };
  const resStream = await trStreamRaw.execute({ queryId: "qStreamRaw", query: arrowQuery, small: false });
  const errStream = await catchChdfErrorAsync(async () => {
    for await (const _chunk of resStream.batches) {
      // consume stream
    }
  });
  assert.equal(errStream.code, "E-SERVER");
  assert.equal(errStream.verb, 2);
  assert.ok(errStream.path?.includes("exprs"));

  // 3. Framed JSONEachPacketBase64 exception packet via verifyResponsePayload
  const framedLine = JSON.stringify({ packet: "exception", exception: `Code: 62. DB::Exception: Syntax error: failed at position ${pos1} (*).` }) + "\n";
  const errFramed = catchChdfError(() =>
    verifyResponsePayload({
      status: 200,
      exceptionCodeHeader: null,
      exceptionTagHeader: null,
      summaryHeader: null,
      body: enc.encode(framedLine),
      codec: "row_binary",
      framed: true,
      queryId: "qFramed",
      mapTarget: { query: compiled as unknown as CompiledQuery, executedSql: compiled.wireSql },
    }),
  );
  assert.equal(errFramed.code, "E-SERVER");
  assert.equal(errFramed.verb, 2);
  assert.ok(errFramed.path?.includes("exprs"));

  // 4. Custom mock Transport via connect(): collect(), stream(), scalar(), describe(), and budget enrichment
  const snap = snapshotOf([
    table("market", "trades", [
      ["symbol", "LowCardinality(String)"],
      ["side", "Enum8('BUY' = 1, 'SELL' = 2)"],
      ["ts", "DateTime64(3, 'UTC')"],
      ["price", "Float64"],
      ["qty", "UInt32"],
      ["fee", "Nullable(Float64)"],
      ["venue", "Nullable(String)"],
    ]),
  ]);

  let mode: "position" | "budget_no_pos" | "budget_pos" | "describe" = "position";
  const mockTransport: Transport = {
    kind: "mock",
    async probe() {
      return { capabilities: defaultCapabilities() };
    },
    async execute(req: TransportRequest) {
      const q = req.query as CompiledQuery;
      const sqlIdx = q.sql.indexOf("1 + *");
      const wShift = Math.max(0, q.wireSql.indexOf(q.sql));
      const p1 = (sqlIdx >= 0 ? sqlIdx : Math.floor(q.sql.length / 2)) + 1 + wShift;
      if (mode === "budget_no_pos") {
        throw new ChdfError("E-SERVER", "Too many rows", { server: { code: 158, message: "Too many rows", queryId: req.queryId } });
      }
      if (mode === "budget_pos") {
        throw new ChdfError("E-SERVER", `Limit exceeded at position ${p1}`, {
          server: { code: 158, message: `Limit exceeded at position ${p1}`, queryId: req.queryId },
          verb: 2,
          path: ["root", "exprs", 0, 1],
        });
      }
      throw new ChdfError("E-SERVER", `Syntax error: failed at position ${p1} (*)`, {
        server: { code: 62, message: `Syntax error: failed at position ${p1} (*)`, queryId: req.queryId },
      });
    },
  };

  const conn = buildConnection(snap, (await mockTransport.probe()).capabilities, mockTransport);
  const baseFrame = conn.attach(trades).filter((r) => r.qty.gt(1)).assign((r) => ({ bad: sql`1 + * ${r.price}` }));

  mode = "position";
  const collectErr = await catchChdfErrorAsync(() => baseFrame.collect());
  assert.equal(collectErr.verb, 2);
  assert.ok(collectErr.path?.includes("exprs"));

  const streamErr = await catchChdfErrorAsync(async () => {
    for await (const _b of baseFrame.stream()) {
      // iterate
    }
  });
  assert.equal(streamErr.verb, 2);
  assert.ok(streamErr.path?.includes("exprs"));

  const scalarFrame = baseFrame.select("bad");
  const scalarErr = await catchChdfErrorAsync(() => scalarFrame.scalar());
  assert.equal(scalarErr.verb, 2);
  assert.ok(scalarErr.path?.includes("exprs"));

  mode = "describe";
  const descErr = await catchChdfErrorAsync(() => baseFrame.describe({ scan: "full" }));
  assert.equal(descErr.verb, 2);
  assert.ok(descErr.path?.includes("exprs"));

  mode = "budget_no_pos";
  const budgetNoPosErr = await catchChdfErrorAsync(() => baseFrame.collect());
  assert.equal(budgetNoPosErr.verb, undefined);
  assert.equal(budgetNoPosErr.path, undefined);

  mode = "budget_pos";
  const budgetPosErr = await catchChdfErrorAsync(() => baseFrame.collect());
  assert.equal(budgetPosErr.verb, 2);
  assert.deepEqual(budgetPosErr.path, ["root", "exprs", 0, 1]);
  await conn.disconnect();
});

test("L8 [fixture]: §10 embedded chdb maps offline fn E-NAME and real ClickHouse Code 46 (UNKNOWN_FUNCTION) / Code 62 (SYNTAX_ERROR) to verb and path", async () => {
  const conn = await connectLocal();
  try {
    const base = conn.inline([{ k: "A", v: 10 }, { k: "B", v: 20 }], { k: t.String, v: t.Int64 });

    // 1. Offline catalog function check (E-NAME) gets exact verb & AST path
    const unknownFnFrame = base.filter((r) => r.v.gt(0)).assign((r) => ({ y: (fn as any).chdf_missing_udf_99(r.v) }));
    const offlineFnErr = await catchChdfErrorAsync(() => unknownFnFrame.collect());
    assert.equal(offlineFnErr.code, "E-NAME");
    assert.equal(offlineFnErr.verb, 2);
    assert.ok(offlineFnErr.path && offlineFnErr.path[0] === "root" && offlineFnErr.path.includes("exprs"), String(offlineFnErr.path));

    // 2. Real ClickHouse Code 46 (UNKNOWN_FUNCTION) in verb 2 via opaque sql``
    const serverFnFrame = base.filter((r) => r.v.gt(0)).assign((r) => ({ y: sql`chdf_missing_udf_99(${r.v})` }));
    const fnErr = await catchChdfErrorAsync(() => serverFnFrame.collect());
    assert.equal(fnErr.code, "E-SERVER");
    assert.equal(fnErr.server?.code, 46);
    assert.equal(fnErr.verb, 2);
    assert.ok(fnErr.path && fnErr.path[0] === "root" && fnErr.path.includes("exprs"), String(fnErr.path));

    // 3. Real ClickHouse Code 62 (SYNTAX_ERROR with position N) in verb 2
    const syntaxFrame = base.filter((r) => r.v.gt(0)).assign((r) => ({ y: sql`1 + * ${r.v}` }));
    const synErr = await catchChdfErrorAsync(() => syntaxFrame.collect());
    assert.equal(synErr.code, "E-SERVER");
    assert.equal(synErr.server?.code, 62);
    assert.equal(synErr.verb, 2);
    assert.ok(synErr.path && synErr.path[0] === "root" && synErr.path.includes("exprs"), String(synErr.path));

    // 4. Real ClickHouse Code 62 inside right side of a join
    const right = conn.inline([{ k: "A", w: 5 }], { k: t.String, w: t.Int64 }).assign((r) => ({ bad: sql`1 + * ${r.w}` }));
    const joinSynErr = await catchChdfErrorAsync(() => base.join(right, { on: ["k"] }).collect());
    assert.equal(joinSynErr.code, "E-SERVER");
    assert.equal(joinSynErr.server?.code, 62);
    assert.equal(joinSynErr.verb, 1);
    assert.equal(joinSynErr.path?.[0], "root");
    assert.equal(joinSynErr.path?.[1], "right");
  } finally {
    await conn.disconnect();
  }
});

if (process.env.CHDF_ENGINE_URL) {
  test("L8 [fixture]: §10 live ClickHouse HTTP server maps Code 62 SYNTAX_ERROR (with opaque wireSql wrapper), Code 46 UNKNOWN_FUNCTION, and Code 47 UNKNOWN_IDENTIFIER to verb and path", async () => {
    const live = await connect({ url: process.env.CHDF_ENGINE_URL! });
    try {
      const inlineFrame = live.inline([{ k: "A", v: 10 }], { k: t.String, v: t.Int64 });

      const syntaxFrame = inlineFrame
        .filter((r) => r.v.gt(0))
        .assign((r) => ({ y: sql`1 + * ${r.v}` }));
      const synErr = await catchChdfErrorAsync(() => syntaxFrame.collect());
      assert.equal(synErr.code, "E-SERVER");
      assert.equal(synErr.server?.code, 62);
      assert.equal(synErr.verb, 2);
      assert.ok(synErr.path && synErr.path[0] === "root" && synErr.path.includes("exprs"), `unexpected path: ${JSON.stringify(synErr.path)}`);

      const fnFrame = inlineFrame
        .filter((r) => r.v.gt(0))
        .assign((r) => ({ y: sql`chdf_live_missing_udf(${r.v})` }));
      const fnErr = await catchChdfErrorAsync(() => fnFrame.collect());
      assert.equal(fnErr.code, "E-SERVER");
      assert.equal(fnErr.server?.code, 46);
      assert.equal(fnErr.verb, 2);
      assert.ok(fnErr.path && fnErr.path[0] === "root" && fnErr.path.includes("exprs"), `unexpected path: ${JSON.stringify(fnErr.path)}`);

      const rawIdErr = await catchChdfErrorAsync(() =>
        inlineFrame.filter((r) => r.v.gt(0)).assign(() => ({ y: sql`no_such_live_col_xyz` })).collect(),
      );
      assert.equal(rawIdErr.code, "E-SERVER");
      assert.equal(rawIdErr.server?.code, 47);
      assert.equal(rawIdErr.verb, 2);
      assert.ok(rawIdErr.path && rawIdErr.path[0] === "root" && rawIdErr.path.includes("exprs"), `unexpected path: ${JSON.stringify(rawIdErr.path)}`);
    } finally {
      await live.disconnect();
    }
  });
}
