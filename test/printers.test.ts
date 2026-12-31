// Console printers, Table/Frame/Expr/Compiled util.inspect formatting, and offset-preserving ClickHouse SQL pretty-printer.

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import type { ResultColumn, ResultMeta } from "../spec/contracts.ts";
import { ChdfError, count, law, param, t, tableRef } from "../src/index.ts";
import {
  INSPECT,
  compactTypeLabel,
  formatCell,
  formatCompiledSummary,
  formatExprSummary,
  formatFrameSummary,
  formatHumanBytes,
  formatHumanCount,
  formatSql,
  formatSqlWithMap,
  formatTablePreview,
} from "../src/format.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl, TableImpl, type ColumnInit } from "../src/result.ts";

const stripWs = (s: string): string => s.replace(/\s+/g, "");

function baseMeta(patch: Partial<ResultMeta> = {}): ResultMeta {
  return {
    queryId: "q-test",
    planHash: "0123456789abcdef0123456789abcdef",
    complete: true,
    order: "total",
    approximate: [],
    cache: "none",
    advice: [],
    ledger: { laws: [], entries: [] },
    ...patch,
  };
}

function makeSampleTable(metaPatch: Partial<ResultMeta> = {}, rowCount = 3): TableImpl {
  const towns = Array.from({ length: rowCount }, (_, i) => (i === 0 ? "LONDON" : i === 1 ? "MANCHESTER" : `TOWN_${i}`));
  const sales = BigUint64Array.from({ length: rowCount }, (_, i) => BigInt((rowCount - i) * 1000));
  const prices = Float64Array.from({ length: rowCount }, (_, i) => 250000.5 + i * 1000);
  const dates = Array.from({ length: rowCount }, (_, i) => new DateValueImpl(19723 + i));
  const decimals = Array.from({ length: rowCount }, (_, i) => (i === 1 ? null : new DecimalValueImpl(BigInt(12345 + i), 2)));

  const col = (info: ResultColumn, storage: ColumnInit["storage"], readValue: (r: number) => unknown, nullCount = 0): ColumnInit => ({
    info,
    length: rowCount,
    nullCount,
    storage,
    readValue,
  });

  const inits: ColumnInit[] = [
    col(
      { name: "town", typeText: "LowCardinality(String)", dtype: { kind: "lowCardinality", inner: { kind: "string" } } },
      { kind: "nested" },
      (r) => towns[r]!,
    ),
    col(
      { name: "sales", typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false } },
      { kind: "uint64", values: sales },
      (r) => sales[r]!,
    ),
    col(
      { name: "avg_price", typeText: "Nullable(Float64)", dtype: { kind: "nullable", inner: { kind: "float", bits: 64 } } },
      { kind: "float64", values: prices },
      (r) => prices[r]!,
    ),
    col(
      { name: "last_date", typeText: "Date", dtype: { kind: "date", wide: false } },
      { kind: "nested" },
      (r) => dates[r]!,
    ),
    col(
      { name: "fee", typeText: "Nullable(Decimal(10, 2))", dtype: { kind: "nullable", inner: { kind: "decimal", precision: 10, scale: 2 } } },
      { kind: "nested" },
      (r) => decimals[r]!,
      rowCount > 1 ? 1 : 0,
    ),
  ];

  return new TableImpl(rowCount, inits, baseMeta(metaPatch));
}

// ---- 1. Human counts, byte sizes, and cell values ---------------------------

test("formatHumanCount and formatHumanBytes format small, large, negative, and bigint values cleanly", () => {
  assert.equal(formatHumanCount(0), "0");
  assert.equal(formatHumanCount(5), "5");
  assert.equal(formatHumanCount(999), "999");
  assert.equal(formatHumanCount(1_000), "1K");
  assert.equal(formatHumanCount(164_800), "164.8K");
  assert.equal(formatHumanCount(30_200_000), "30.2M");
  assert.equal(formatHumanCount(11_200_000_000n), "11.2B");
  assert.equal(formatHumanCount(-1_500n), "-1.5K");
  assert.equal(formatHumanCount(999_990), "1M");

  assert.equal(formatHumanBytes(0), "0 B");
  assert.equal(formatHumanBytes(512n), "512 B");
  assert.equal(formatHumanBytes(1_843), "1.8 KB");
  assert.equal(formatHumanBytes(211n * 1024n * 1024n), "211 MB");
  assert.equal(formatHumanBytes(2n * 1024n * 1024n * 1024n), "2 GB");
});

test("formatCell formats all ClickHouse scalar and nested JS values cleanly", () => {
  assert.equal(formatCell(null), "NULL");
  assert.equal(formatCell(undefined), "NULL");
  assert.equal(formatCell("hello\nworld\t!"), "hello\\nworld\\t!");
  assert.equal(formatCell(true), "true");
  assert.equal(formatCell(42n), "42");
  assert.equal(formatCell(-0), "-0");
  assert.equal(formatCell(Number.NaN), "NaN");
  assert.equal(formatCell(new DecimalValueImpl(-12345n, 2)), "-123.45");
  assert.equal(formatCell(new DateValueImpl(19723)), "2024-01-01");
  assert.equal(formatCell(new InstantValueImpl(1_700_000_000_123n, 3, "UTC")), "2023-11-14T22:13:20.123Z");
  assert.equal(formatCell(new Uint8Array([0xde, 0xad, 0xbe, 0xef])), "0xdeadbeef");
  assert.equal(formatCell(new Uint8Array(20).fill(0xab)), "0xabababababababababababababababab… (20 B)");
  assert.equal(formatCell([1, 2n, "a", null]), '[1, 2, "a", NULL]');
  assert.equal(formatCell(new Map<unknown, unknown>([["k", 10n]])), '{"k": 10}');
  assert.equal(formatCell({ a: 1n, b: "x" }), '{a: 1, b: "x"}');
});

// ---- 2. util.inspect() & toString() on value objects, Table, Frame, Expr, Compiled ----

test("util.inspect() and toString() on DecimalValueImpl, DateValueImpl, and InstantValueImpl", () => {
  const dec = new DecimalValueImpl(12345n, 2);
  const dt = new DateValueImpl(19723);
  const ts = new InstantValueImpl(1_700_000_000_000n, 3, "UTC");

  assert.equal(inspect(dec), "Decimal(123.45)");
  assert.equal(dec.toString(), "123.45");

  assert.equal(inspect(dt), "Date(2024-01-01)");
  assert.equal(dt.toString(), "2024-01-01");
  assert.throws(() => (dt as unknown as { toString(x: number): string }).toString(1), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  assert.equal(inspect(ts), "Instant(2023-11-14T22:13:20.000Z)");
  assert.equal(ts.toString(), "2023-11-14T22:13:20.000Z");
  assert.throws(() => (ts as unknown as { toString(x: number): string }).toString(1), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("util.inspect(), toString(), and formatTablePreview on TableImpl (complete, incomplete, overflow, empty, truncated, detached)", () => {
  const tbl = makeSampleTable({
    stats: {
      source: "server",
      elapsedMs: 24.6,
      rowsRead: 30_200_000n,
      bytesRead: 211n * 1024n * 1024n,
    },
  }, 3);

  const rendered = inspect(tbl);
  assert.equal(rendered, tbl.toString());
  assert.ok(rendered.includes("LowCardinality(String)"), rendered);
  assert.ok(rendered.includes("UInt64"), rendered);
  assert.ok(rendered.includes("Nullable(Float64)"), rendered);
  assert.ok(rendered.includes("─┼─"), rendered);
  assert.ok(rendered.includes(" │ "), rendered);
  assert.ok(rendered.includes("2024-01-01"), rendered);
  assert.ok(rendered.includes("123.45"), rendered);
  assert.ok(rendered.includes("NULL"), rendered);
  assert.ok(!rendered.includes("WARNING:"), rendered);
  assert.ok(rendered.endsWith("3 rows × 5 cols · complete · 24.6 ms · 30.2M rows read (211 MB)"), rendered);

  // Right-alignment check: numeric sales values are right-padded (leading spaces), text town is left-aligned (trailing spaces).
  const lines = rendered.split("\n");
  const row0Cells = lines[3]!.split(" │ ");
  assert.match(row0Cells[0]!, /^LONDON\s+$/);
  assert.match(row0Cells[1]!, /^\s+3000$/);

  // Incomplete (limit) banner matches exact contract for test/terminals.test.ts.
  const limTbl = makeSampleTable({ complete: false, incomplete: { reason: "limit" } }, 2);
  assert.match(formatTablePreview(limTbl), /^WARNING: INCOMPLETE RESULT — truncated at 2 rows \(more rows exist; reason: limit\)\./);

  // Unknown overflow banner matches exact contract for test/terminals.test.ts.
  const ovTbl = makeSampleTable({ complete: "unknown", incomplete: { reason: "overflow", modes: ["result", "read"] } }, 2);
  assert.match(formatTablePreview(ovTbl), /^WARNING: COMPLETENESS UNKNOWN — server overflow mode\(s\) \[result, read\] may have truncated this result\./);

  // Empty table displays (0 rows).
  const emptyTbl = makeSampleTable({}, 0);
  const emptyText = formatTablePreview(emptyTbl);
  assert.ok(emptyText.includes("(0 rows)"), emptyText);
  assert.ok(emptyText.includes("0 rows × 5 cols · complete"), emptyText);

  // More than maxRows displays … +K more rows.
  const manyTbl = makeSampleTable({}, 15);
  const preview10 = inspect(manyTbl);
  assert.ok(preview10.includes("… +5 more rows"), preview10);

  // Long cell truncation with ellipsis.
  const longTbl = new TableImpl(
    1,
    [{
      info: { name: "msg", typeText: "String", dtype: { kind: "string" } },
      length: 1,
      nullCount: 0,
      storage: { kind: "nested" },
      readValue: () => "a".repeat(80),
    }],
    baseMeta(),
  );
  const trunc = formatTablePreview(longTbl, { maxColWidth: 16 });
  assert.ok(trunc.includes(`${"a".repeat(15)}…`), trunc);

  // Strict 0-arg toString check, and detached table inspect does not crash.
  assert.throws(() => (tbl as unknown as { toString(x: number): string }).toString(1), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  tbl.detach();
  assert.equal(inspect(tbl), "Table (detached)");
  assert.equal(tbl.toString(), "Table (detached)");
});

test("util.inspect() on Fr and Ex produces compact, human-legible summaries without violating L1/L2", () => {
  const uk = tableRef("default", "uk_price_paid", {
    town: t.LowCardinality(t.String),
    price: t.UInt32,
    type: t.Enum("other", "detached", "semi-detached"),
    date: t.Date,
  });

  const chain = uk
    .filter((r) => r.price.gt(100_000))
    .groupBy("town")
    .agg((r) => ({
      sales: count(),
      avg_price: r.price.mean(),
      max_price: r.price.max(),
    }))
    .sortBy("town")
    .limit(5);

  const frameText = inspect(chain);
  assert.equal(frameText, formatFrameSummary(chain as never));
  assert.match(frameText, /^Frame \(4 cols · total order\)/);
  assert.ok(frameText.includes("default.uk_price_paid -> filter -> groupBy(town) -> agg -> sortBy -> limit(5)"), frameText);
  assert.ok(frameText.includes("town: String"), frameText);
  assert.ok(frameText.includes("sales: UInt64"), frameText);
  assert.ok(frameText.includes("avg_price: Nullable(Float64)"), frameText);

  // L1 & L2 hygiene: no `then`, no enumerable INSPECT, namespace untouched.
  assert.equal("then" in chain, false);
  assert.equal(Object.keys(chain).includes(String(INSPECT)), false);
  assert.equal(Object.getOwnPropertySymbols(chain.c).length, 0);

  // Expr inspection.
  assert.equal(inspect(uk.c.price), "Expr<UInt32 | row>");
  assert.equal(inspect(uk.c.price.mean()), "Expr<Nullable(Float64) | agg>");
  assert.equal(formatExprSummary(uk.c.town as never), "Expr<String | row>");
});

test("util.inspect() on CompiledQuery pretty-prints SQL and Params while leaving compiled.sql byte-identical", () => {
  const uk = tableRef("default", "uk_price_paid", {
    town: t.LowCardinality(t.String),
    price: t.UInt32,
    type: t.Enum("other", "detached", "semi-detached"),
  });

  const q = uk
    .filter((r) => [r.price.gt(100_000), r.type.eq("semi-detached")])
    .groupBy("town")
    .agg((r) => ({ sales: count(), avg_price: r.price.mean() }))
    .sortBy("town")
    .limit(5);

  const compiled = q.sql();
  // compiled.sql itself MUST remain single-line and untouched (L4 / golden stability).
  assert.equal(compiled.sql.includes("\n"), false, `compiled.sql must not be altered: ${compiled.sql}`);
  assert.match(compiled.sql, /^SELECT _chdf_0\.`town` AS `town`, count\(\) AS `sales`/);

  const inspected = inspect(compiled);
  assert.equal(inspected, formatCompiledSummary(compiled));
  assert.ok(inspected.includes("\nFROM `default`.`uk_price_paid` AS _chdf_0"), inspected);
  assert.ok(inspected.includes("\n  AND ("), inspected);
  assert.ok(inspected.includes("\nParams:\n"), inspected);
  assert.ok(inspected.includes("_chdf_p0 (UInt32)"), inspected);
  assert.ok(inspected.includes("semi-detached"), inspected);
  // INSPECT is non-enumerable on Compiled.
  assert.equal(Object.prototype.propertyIsEnumerable.call(compiled, INSPECT), false);

  // Query with no params omits Params: section; query with unbound param shows Unbound:.
  const noParams = uk.select("town").sql();
  assert.equal(inspect(noParams).includes("Params:"), false);

  const withUnbound = uk.filter((r) => r.town.eq(param("t"))).sql();
  assert.ok(inspect(withUnbound).includes("Unbound: t (String)"), inspect(withUnbound));
});

// ---- 3. Offset-preserving ClickHouse SQL pretty-printer ---------------------

function assertValidRemap<M extends { readonly start: number; readonly end: number }>(
  originalSql: string,
  entries: readonly M[],
  label: string,
): { readonly sql: string; readonly map: readonly M[] } {
  const res = formatSqlWithMap(originalSql, entries);
  assert.equal(res.map.length, entries.length, label);
  for (let i = 0; i < entries.length; i++) {
    const orig = entries[i]!;
    const mapped = res.map[i]!;
    assert.ok(Number.isInteger(mapped.start) && Number.isInteger(mapped.end), `${label}[${i}]: non-integer offsets`);
    assert.ok(mapped.start >= 0 && mapped.start <= mapped.end && mapped.end <= res.sql.length, `${label}[${i}]: out-of-bounds [${mapped.start}, ${mapped.end}) for len ${res.sql.length}`);
    const origTokens = stripWs(originalSql.slice(orig.start, orig.end));
    const mappedTokens = stripWs(res.sql.slice(mapped.start, mapped.end));
    assert.equal(mappedTokens, origTokens, `${label}[${i}]: token mismatch\norig: ${JSON.stringify(originalSql.slice(orig.start, orig.end))}\nmapped: ${JSON.stringify(res.sql.slice(mapped.start, mapped.end))}`);
  }
  return res;
}

test("formatSqlWithMap formats simple, grouped, subquery, JOIN, window OVER, strings, and Enum8 placeholders while accurately remapping all spans", () => {
  // 1. Simple query (<=2 SELECT items, <=88 chars -> SELECT stays single-line, clauses break).
  const simpleSql = "SELECT `town`, count() AS `n` FROM `default`.`uk` WHERE (`price` > {_chdf_p0:UInt32}) LIMIT 5 OFFSET 10 SETTINGS max_rows_to_read = 1000";
  const simpleOut = formatSql(simpleSql);
  assert.equal(
    simpleOut,
    [
      "SELECT `town`, count() AS `n`",
      "FROM `default`.`uk`",
      "WHERE (`price` > {_chdf_p0:UInt32})",
      "LIMIT 5",
      "OFFSET 10",
      "SETTINGS max_rows_to_read = 1000",
    ].join("\n"),
  );

  // 2. Enum8 placeholder with nested parens, commas, quotes, and `=` inside `{param:Type}`, plus WHERE AND & BETWEEN.
  const enumSql =
    "SELECT `town`, `type`, count() AS `n` FROM `default`.`uk` " +
    "WHERE (`price` BETWEEN 100 AND 500) AND (`type` = {_chdf_p1:Enum8('other' = 0, 'semi-detached' = 2)}) AND (`note` != 'SELECT FROM WHERE AND it\\'s ''ok''') " +
    "GROUP BY `town`, `type` HAVING count() > 5 AND max(`price`) < 900 ORDER BY `n` DESC LIMIT 20";

  const paramTok = "{_chdf_p1:Enum8('other' = 0, 'semi-detached' = 2)}";
  const strTok = "'SELECT FROM WHERE AND it\\'s ''ok'''";
  const spans = [
    { id: "param", start: enumSql.indexOf(paramTok), end: enumSql.indexOf(paramTok) + paramTok.length },
    { id: "str", start: enumSql.indexOf(strTok), end: enumSql.indexOf(strTok) + strTok.length },
    { id: "where", start: enumSql.indexOf("WHERE "), end: enumSql.indexOf(" GROUP BY") },
    { id: "having", start: enumSql.indexOf("HAVING "), end: enumSql.indexOf(" ORDER BY") },
  ];
  const enumRes = assertValidRemap(enumSql, spans, "enum-and-strings");
  assert.ok(enumRes.sql.includes("SELECT\n  `town`,\n  `type`,\n  count() AS `n`\nFROM"), enumRes.sql);
  assert.ok(enumRes.sql.includes("WHERE (`price` BETWEEN 100 AND 500)\n  AND (`type` = {_chdf_p1:Enum8('other' = 0, 'semi-detached' = 2)})\n  AND (`note` != 'SELECT FROM WHERE AND it\\'s ''ok''')"), enumRes.sql);
  assert.ok(enumRes.sql.includes("HAVING count() > 5\n  AND max(`price`) < 900"), enumRes.sql);
  assert.equal(enumRes.map[0]!.id, "param");
  assert.equal(enumRes.sql.slice(enumRes.map[0]!.start, enumRes.map[0]!.end), paramTok);
  assert.equal(enumRes.sql.slice(enumRes.map[1]!.start, enumRes.map[1]!.end), strTok);

  // 3. Window OVER (...) keeps ORDER BY and BETWEEN ... AND ... intact inside OVER parens.
  const winSql =
    "SELECT `id`, avgOrNull(`x`) OVER (PARTITION BY `grp` ORDER BY `ts` ASC NULLS LAST ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) AS `ma3` FROM `t` ORDER BY `id` ASC";
  const overStart = winSql.indexOf("OVER (");
  const overEnd = winSql.indexOf(") AS `ma3`") + 1;
  const winRes = assertValidRemap(winSql, [{ tag: "over", start: overStart, end: overEnd }], "window-over");
  const mappedOver = winRes.sql.slice(winRes.map[0]!.start, winRes.map[0]!.end);
  assert.equal(mappedOver.includes("\n"), false, `OVER (...) must stay inline: ${mappedOver}`);
  assert.equal(mappedOver, "OVER (PARTITION BY `grp` ORDER BY `ts` ASC NULLS LAST ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)");

  // 4. Real compiled chdf queries with full source map remapping: grouped, subquery, JOIN, window, UNION ALL!
  const left = tableRef("db", "orders", {
    id: t.UInt32,
    sym: t.Enum("AAPL", "MSFT", "GOOG"),
    qty: t.Int64,
    price: t.Float64,
  });
  const right = tableRef("db", "ref", {
    sym: t.Enum("AAPL", "MSFT", "GOOG"),
    sector: t.String,
  });

  const queries = [
    ["grouped", left.filter((r) => [r.qty.gt(10), r.sym.eq("AAPL")]).groupBy("sym").agg((r) => ({ n: count(), total: r.qty.sum(), avg: r.price.mean() })).sortBy("sym").limit(5)],
    ["subquery-window", left.expect(law.unique("id"), { assume: true }).assign((r) => ({ running: r.qty.sum().cum({ by: "sym", orderBy: "id" }) })).sortBy("id").limit(10)],
    ["left-join", left.filter((r) => r.qty.gt(0)).leftJoin(right, { on: "sym" }).sortBy("id").limit(5)],
    ["union-all", left.select("id", "sym").union(left.filter((r) => r.qty.gt(5)).select("id", "sym"))],
  ] as const;

  for (const [name, frame] of queries) {
    const compiled = frame.sql();
    const mapEntries = compiled.map.map((e) => ({ ...e, start: e.range[0], end: e.range[1] }));
    const res = assertValidRemap(compiled.sql, mapEntries, name);
    assert.ok(res.sql.includes("\n"), `${name} should be multi-line:\n${res.sql}`);
    if (name === "subquery-window") assert.ok(res.sql.includes("FROM (\n  SELECT"), res.sql);
    if (name === "left-join") assert.ok(res.sql.includes("\nALL LEFT JOIN ("), res.sql);
    if (name === "union-all") assert.match(res.sql, /\n\s*UNION ALL\n/);
  }

  // 5. Edge cases: empty/whitespace SQL, zero-width & out-of-bounds/NaN spans never produce NaN or inverted offsets.
  const emptyRes = formatSqlWithMap("   ", [{ start: 0, end: 3 }]);
  assert.equal(emptyRes.sql, "");
  assert.deepEqual(emptyRes.map, [{ start: 0, end: 0 }]);

  const weirdRes = formatSqlWithMap("SELECT 1", [
    { start: Number.NaN, end: 5 },
    { start: 50, end: 2 },
    { start: 3, end: 3 },
  ]);
  for (const m of weirdRes.map) {
    assert.ok(Number.isInteger(m.start) && Number.isInteger(m.end));
    assert.ok(m.start >= 0 && m.start <= m.end && m.end <= weirdRes.sql.length);
  }
});

test("formatSqlWithMap handles WITH CTEs, JOIN variants, comments, and every compiling dogfood query source map", async () => {
  const cteSql =
    "WITH a AS (SELECT `x`, `y` FROM `t1` WHERE `x` > 0), b AS (SELECT `x`, `z` FROM `t2`) " +
    "SELECT a.`x`, a.`y`, b.`z` /* keep comment */ FROM a LEFT SEMI JOIN b ON (a.`x` = b.`x`) CROSS JOIN `t3`";
  const cteOut = formatSql(cteSql);
  assert.ok(cteOut.includes("WITH a AS (\n  SELECT `x`, `y`\n  FROM `t1`\n  WHERE `x` > 0\n),\nb AS (\n  SELECT `x`, `z`\n  FROM `t2`\n)\nSELECT\n  a.`x`,\n  a.`y`,\n  b.`z` /* keep comment */\nFROM a\nLEFT SEMI JOIN b ON (a.`x` = b.`x`)\nCROSS JOIN `t3`"), cteOut);

  const lineCommentSql = "SELECT 1 -- trailing\nFROM `t`";
  const lcRes = assertValidRemap(lineCommentSql, [{ start: lineCommentSql.indexOf("--"), end: lineCommentSql.indexOf("\n") }], "line-comment");
  assert.equal(lcRes.sql, "SELECT 1 -- trailing\nFROM `t`");

  // Run every compiling dogfood query through formatSqlWithMap and verify every source map entry!
  const { questions } = await import("../dogfood/queries.ts");
  let verified = 0;
  for (const q of questions) {
    let compiled;
    try {
      compiled = q.frame().sql();
    } catch {
      continue;
    }
    const entries = compiled.map.map((e) => ({ ...e, start: e.range[0], end: e.range[1] }));
    const res = assertValidRemap(compiled.sql, entries, `dogfood:${q.id}`);
    assert.ok(res.sql.includes("\n"), `dogfood:${q.id} should format onto multiple lines`);
    verified++;
  }
  assert.ok(verified >= 15, `expected >= 15 verified dogfood queries, got ${verified}`);
});

test("compactTypeLabel compacts closed Enum8/Enum16 definitions across Table, Frame, Expr, and Compiled previews", () => {
  // 1. Direct compactTypeLabel coverage: Enum8, Enum16, escaped quotes, punctuation, wrappers, and decoys.
  const ghEvents = [
    "CommitCommentEvent", "CreateEvent", "DeleteEvent", "ForkEvent", "GollumEvent",
    "IssueCommentEvent", "IssuesEvent", "MemberEvent", "PublicEvent", "PullRequestEvent",
    "PullRequestReviewCommentEvent", "PushEvent", "ReleaseEvent", "SponsorshipEvent",
    "WatchEvent", "GistEvent", "FollowEvent",
  ] as const;
  const enum17Text = `Enum8(${ghEvents.map((e, i) => `'${e}' = ${i + 1}`).join(", ")})`;
  const enum12Text = `Enum16(${Array.from({ length: 12 }, (_, i) => `'v${i + 1}' = ${i - 5}`).join(", ")})`;
  const enum5Text = "Enum8('a' = 1, 'b' = 2, 'c' = 3, 'd' = 4, 'e' = 5)";
  const enumEscaped = "Enum8('' = 0, 'it\\'s' = 1, 'a''b' = 2, 'x, y = (3)' = 3, 'dir\\\\' = 4)";

  assert.equal(compactTypeLabel(enum17Text), "Enum8(17)");
  assert.equal(compactTypeLabel(enumEscaped), "Enum8(5)");
  assert.equal(compactTypeLabel(`Nullable(${enum5Text})`), "Nullable(Enum8(5))");
  assert.equal(compactTypeLabel(`LowCardinality(Nullable(${enum12Text}))`), "LowCardinality(Nullable(Enum16(12)))");
  assert.equal(compactTypeLabel(`Array(${enum5Text})`), "Array(Enum8(5))");
  assert.equal(compactTypeLabel(`Map(String, Array(Nullable(${enum5Text})))`), "Map(String, Array(Nullable(Enum8(5))))");
  assert.equal(compactTypeLabel(`Tuple(${enum5Text}, ${enum12Text})`), "Tuple(Enum8(5), Enum16(12))");

  // Already-compact, non-enum, quoted identifiers, and malformed inputs stay untouched.
  assert.equal(compactTypeLabel("Enum8(5)"), "Enum8(5)");
  assert.equal(compactTypeLabel("Enum8()"), "Enum8()");
  assert.equal(compactTypeLabel("Enum8('unterminated"), "Enum8('unterminated");
  assert.equal(compactTypeLabel("String"), "String");
  assert.equal(compactTypeLabel("DateTime('UTC')"), "DateTime('UTC')");
  assert.equal(compactTypeLabel("MyEnum8('a' = 1, 'b' = 2)"), "MyEnum8('a' = 1, 'b' = 2)");
  assert.equal(compactTypeLabel("Tuple(`Enum8('a' = 1)` String)"), "Tuple(`Enum8('a' = 1)` String)");

  // 2. formatTablePreview compacts Enum8/Enum16 column types instead of bloating or truncating mid-variant.
  const enumMembers5 = [
    ["a", 1], ["b", 2], ["c", 3], ["d", 4], ["e", 5],
  ] as const;
  const enumMembers12 = Array.from({ length: 12 }, (_, i) => [`v${i + 1}`, i - 5] as const);
  const tbl = new TableImpl(
    1,
    [
      {
        info: {
          name: "event_type",
          typeText: enum17Text,
          dtype: { kind: "enum", bits: 8, members: ghEvents.map((e, i) => [e, i + 1] as const) },
        },
        length: 1,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: () => "WatchEvent",
      },
      {
        info: {
          name: "opt_tag",
          typeText: `Nullable(${enum5Text})`,
          dtype: { kind: "nullable", inner: { kind: "enum", bits: 8, members: enumMembers5 } },
        },
        length: 1,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: () => "a",
      },
      {
        info: {
          name: "lc_code",
          typeText: `LowCardinality(Nullable(${enum12Text}))`,
          dtype: { kind: "lowCardinality", inner: { kind: "nullable", inner: { kind: "enum", bits: 16, members: enumMembers12 } } },
        },
        length: 1,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: () => "v1",
      },
      {
        info: {
          name: "tags",
          typeText: `Array(${enum5Text})`,
          dtype: { kind: "array", item: { kind: "enum", bits: 8, members: enumMembers5 } },
        },
        length: 1,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: () => ["a", "b"],
      },
    ],
    baseMeta(),
  );

  const tableText = formatTablePreview(tbl);
  const typeLine = tableText.split("\n")[1]!;
  assert.ok(typeLine.includes("Enum8(17)"), tableText);
  assert.ok(typeLine.includes("Nullable(Enum8(5))"), tableText);
  assert.ok(typeLine.includes("LowCardinality(Nullable(Enum16(12)))"), tableText);
  assert.ok(typeLine.includes("Array(Enum8(5))"), tableText);
  assert.equal(typeLine.includes("CommitCommentEvent"), false, tableText);

  // 3. formatFrameSummary, formatExprSummary, and formatCompiledSummary compact Enum8 labels too.
  const gh = tableRef("default", "github_events", {
    event_type: t.Enum(...ghEvents),
    opt_tag: t.Nullable(t.Enum("a", "b", "c", "d", "e")),
    tags: t.Array(t.Enum("a", "b", "c", "d", "e")),
    repo_name: t.LowCardinality(t.String),
  });

  const frameText = formatFrameSummary(gh as never);
  assert.ok(frameText.includes("event_type: Enum8(17)"), frameText);
  assert.ok(frameText.includes("opt_tag: Nullable(Enum8(5))"), frameText);
  assert.ok(frameText.includes("tags: Array(Enum8(5))"), frameText);
  assert.equal(frameText.includes("CommitCommentEvent"), false, frameText);

  assert.equal(formatExprSummary(gh.c.event_type as never), "Expr<Enum8(17) | row>");
  assert.equal(formatExprSummary(gh.c.opt_tag as never), "Expr<Nullable(Enum8(5)) | row>");
  assert.equal(formatExprSummary(gh.c.tags as never), "Expr<Array(Enum8(5)) | row>");

  const compiled = gh.filter((r) => [r.event_type.eq("WatchEvent"), r.event_type.ne(param("ev"))]).select((r) => ({ fallback: r.opt_tag.fillNull("a") })).sql();
  const compiledText = formatCompiledSummary(compiled);
  assert.ok(compiledText.includes('_chdf_p0 (String) = "WatchEvent"'), compiledText);
  assert.ok(compiledText.includes('_chdf_p1 (Enum8(5)) = "a"'), compiledText);
  assert.ok(compiledText.includes("Unbound: ev (Enum8(17))"), compiledText);
});

test("formatSqlWithMap wraps multi-key and long single-expression GROUP BY / ORDER BY and long wrapped WHERE/HAVING with exact span remapping", () => {
  // 1. Short 1-item and 2-item GROUP BY / ORDER BY stay single-line (boundary checks: <= 88 single, <= 78 multi).
  const col79 = "`" + "x".repeat(77) + "`"; // 79 chars -> "GROUP BY " + 79 = 88 chars (stays single-line)
  const col80 = "`" + "x".repeat(78) + "`"; // 80 chars -> "GROUP BY " + 80 = 89 chars (breaks)
  assert.equal(formatSql(`SELECT 1 FROM t GROUP BY ${col79}`), `SELECT 1\nFROM t\nGROUP BY ${col79}`);
  assert.equal(formatSql(`SELECT 1 FROM t GROUP BY ${col80}`), `SELECT 1\nFROM t\nGROUP BY\n  ${col80}`);

  const a33 = "`" + "a".repeat(31) + "`"; // 33 chars
  const b34 = "`" + "b".repeat(32) + "`"; // 34 chars -> "GROUP BY " (9) + 33 + ", " (2) + 34 = 78 (stays single-line)
  const b35 = "`" + "b".repeat(33) + "`"; // 35 chars -> 79 chars (breaks)
  assert.equal(formatSql(`SELECT 1 FROM t GROUP BY ${a33}, ${b34}`), `SELECT 1\nFROM t\nGROUP BY ${a33}, ${b34}`);
  assert.equal(formatSql(`SELECT 1 FROM t GROUP BY ${a33}, ${b35}`), `SELECT 1\nFROM t\nGROUP BY\n  ${a33},\n  ${b35}`);

  // 2. 3+ items always break onto indented lines (both GROUP BY and 4-column ORDER BY, including nested subquery indent).
  const multiSql =
    "SELECT `a`, `b`, `c`, `d` FROM (SELECT `a`, `b`, `c`, `d` FROM `t` GROUP BY `a`, `b`, `c` ORDER BY `a` ASC, `b` DESC, `c` ASC, `d` DESC) " +
    "ORDER BY `a` ASC, `b` DESC, `c` ASC, `d` DESC";
  const multiSpans = [
    { id: "innerGroup", start: multiSql.indexOf("GROUP BY"), end: multiSql.indexOf(" ORDER BY `a` ASC, `b` DESC, `c` ASC, `d` DESC)") },
    { id: "outerOrder", start: multiSql.lastIndexOf("ORDER BY"), end: multiSql.length },
  ];
  const multiRes = assertValidRemap(multiSql, multiSpans, "multi-group-order");
  assert.ok(multiRes.sql.includes("  GROUP BY\n    `a`,\n    `b`,\n    `c`\n  ORDER BY\n    `a` ASC,\n    `b` DESC,\n    `c` ASC,\n    `d` DESC\n)"), multiRes.sql);
  assert.ok(multiRes.sql.endsWith("\nORDER BY\n  `a` ASC,\n  `b` DESC,\n  `c` ASC,\n  `d` DESC"), multiRes.sql);

  // 3. Realistic ClickHouse Lesson 4 resample("1y") + 17-variant Enum8 query (single long GROUP BY & ORDER BY) + multi-key resample.
  const gh = tableRef("default", "github_events", {
    event_type: t.Enum(
      "CommitCommentEvent", "CreateEvent", "DeleteEvent", "ForkEvent", "GollumEvent",
      "IssueCommentEvent", "IssuesEvent", "MemberEvent", "PublicEvent", "PullRequestEvent",
      "PullRequestReviewCommentEvent", "PushEvent", "ReleaseEvent", "SponsorshipEvent",
      "WatchEvent", "GistEvent", "FollowEvent",
    ),
    repo_name: t.LowCardinality(t.String),
    created_at: t.DateTime("UTC"),
    actor_login: t.LowCardinality(t.String),
  });

  const lesson4 = gh
    .filter((r) => r.event_type.eq("WatchEvent"), (r) => r.repo_name.eq("ClickHouse/ClickHouse"))
    .resample("1y", { on: "created_at", tz: "UTC" })
    .agg(() => ({ stars: count() }))
    .sortBy("created_at")
    .sql();

  const l4Entries = lesson4.map.map((e) => ({ ...e, start: e.range[0], end: e.range[1] }));
  const l4Res = assertValidRemap(lesson4.sql, l4Entries, "lesson4-resample-1y");
  assert.ok(l4Res.sql.includes("\nGROUP BY\n  toDateTime(addMonths("), l4Res.sql);
  assert.ok(l4Res.sql.includes("\nORDER BY\n  toDateTime(addMonths("), l4Res.sql);
  assert.ok(l4Res.sql.endsWith("ASC NULLS LAST"), l4Res.sql);

  const multiResample = gh
    .filter((r) => [r.event_type.eq("WatchEvent"), r.repo_name.eq("ClickHouse/ClickHouse")])
    .resample("1y", { on: "created_at", tz: "UTC", by: ["repo_name", "actor_login"] })
    .agg(() => ({ stars: count() }))
    .sortBy("repo_name", "actor_login", "created_at")
    .sql();

  const mrEntries = multiResample.map.map((e) => ({ ...e, start: e.range[0], end: e.range[1] }));
  const mrRes = assertValidRemap(multiResample.sql, mrEntries, "multi-key-resample-1y");
  assert.ok(mrRes.sql.includes("\nGROUP BY\n  toDateTime(addMonths("), mrRes.sql);
  assert.ok(mrRes.sql.includes(",\n  _chdf_0.`repo_name`,\n  _chdf_0.`actor_login`\nORDER BY\n  _chdf_0.`repo_name` ASC NULLS LAST,\n  _chdf_0.`actor_login` ASC NULLS LAST,\n  toDateTime(addMonths("), mrRes.sql);

  // 4. Long outer-parenthesized WHERE / HAVING `((...) AND (...))` wraps at depth-1 AND, while short / BETWEEN / OR stay inline.
  const wrappedWhereSql =
    "SELECT `id` FROM `runs` WHERE ((`created_at` >= {_chdf_ago0:DateTime64(9, 'UTC')}) AND (`created_at` < {_chdf_now:DateTime64(9, 'UTC')})) " +
    "HAVING ((count() > {_chdf_p0:UInt64}) AND (ifNull(sum(`duration_s`), 0) > {_chdf_p1:UInt64}))";
  const wwRes = assertValidRemap(
    wrappedWhereSql,
    [
      { id: "where", start: wrappedWhereSql.indexOf("WHERE"), end: wrappedWhereSql.indexOf(" HAVING") },
      { id: "having", start: wrappedWhereSql.indexOf("HAVING"), end: wrappedWhereSql.length },
    ],
    "wrapped-where-having",
  );
  assert.ok(wwRes.sql.includes("WHERE ((`created_at` >= {_chdf_ago0:DateTime64(9, 'UTC')})\n  AND (`created_at` < {_chdf_now:DateTime64(9, 'UTC')}))"), wwRes.sql);
  assert.ok(wwRes.sql.includes("HAVING ((count() > {_chdf_p0:UInt64})\n  AND (ifNull(sum(`duration_s`), 0) > {_chdf_p1:UInt64}))"), wwRes.sql);

  // Short wrapped AND, wrapped BETWEEN, and mixed OR do not spuriously split.
  assert.equal(formatSql("SELECT 1 FROM t WHERE ((a = 1) AND (b = 2))"), "SELECT 1\nFROM t\nWHERE ((a = 1) AND (b = 2))");
  const longBetween = "SELECT 1 FROM t WHERE (`very_long_metric_column_name` BETWEEN 100000000000000 AND 999999999999999)";
  assert.equal(formatSql(longBetween).includes("\n  AND"), false);
  const longMixedOr = "SELECT 1 FROM t WHERE (`first_long_column` = 1 AND `second_long_column` = 2 OR `third_long_column` = 3)";
  assert.equal(formatSql(longMixedOr).includes("\n  AND"), false);
});

test("util.inspect() formats FrameInfo, CatalogInfo, DoctorReport, Catalog, Connection, UnopenedTable, Column, Estimate, ValueList, and Profile cleanly", async () => {
  const { catalog, connect, when } = await import("../src/index.ts");
  const { PROBE_SQL, buildDoctorReport, defaultCapabilities } = await import("../src/probe.ts");
  const { formatEstimate, formatProfile, formatValueList } = await import("../src/format.ts");
  const { syncMockConnection } = await import("../src/connect.ts");
  const { snapshot } = await import("../dogfood/uses.ts");

  // 1. FrameInfo, CatalogInfo, Catalog, DoctorReport
  const cat = catalog(snapshot);
  assert.match(inspect(cat), /^Catalog\(1 table · 1 dict · /);
  const cInfo = cat.info();
  assert.equal(inspect(cInfo), cInfo.text);
  assert.equal(Object.keys(cInfo).includes(String(INSPECT)), false);
  const fInfo = cat.db["probe"]!["listed"]!.info();
  assert.equal(inspect(fInfo), fInfo.text);
  const doc = buildDoctorReport(defaultCapabilities());
  assert.equal(inspect(doc), doc.text);

  // 2. Connection & UnopenedTable
  const conn = syncMockConnection(snapshot);
  assert.match(inspect(conn), /^Connection\(ClickHouse 26\.11\.0\.0 · 1 table · /);
  const unopened = conn.table("other_db", "events");
  assert.equal(inspect(unopened), "TableHandle(other_db.events · unopened — call .open())");

  // 3. Column preview (and detached safety)
  const tbl = makeSampleTable({}, 12);
  const col = tbl.col("town" as never);
  const colText = inspect(col);
  assert.match(colText, /^Column<town: LowCardinality\(String\)> \(12 rows\) \[LONDON, /);
  assert.ok(colText.includes("… +4"), colText);
  tbl.detach();
  assert.equal(inspect(col), "Column<town: LowCardinality(String)> (detached)");

  // 4. Estimate, ValueList, Profile formatters
  const estStr = formatEstimate({ rows: 30_212_555n, marks: 3_689n, parts: 1, unknown: [] });
  assert.equal(estStr, "Estimate: ~30.2M rows · 3.7K marks · 1 part");
  const estUnknown = formatEstimate({ rows: 0n, marks: 0n, parts: 0, unknown: ["default.view"] });
  assert.ok(estUnknown.includes("(unestimated: default.view)"), estUnknown);

  const valStr = formatValueList({
    column: "type",
    values: [{ value: "terraced", count: 3051908n }, { value: "flat", label: "Flat / Apt", count: 1745224n }],
    complete: true,
    meta: baseMeta(),
  });
  assert.ok(valStr.includes("Values(type)") && valStr.includes("3,051,908") && valStr.includes("Flat / Apt") && valStr.includes("2 values · complete"), valStr);

  const profStr = formatProfile({
    rows: 10_000_000n,
    columns: [
      {
        column: "price",
        typeText: "UInt32",
        nulls: 0n,
        distinct: { count: 132_900n, exact: false },
        min: "1",
        max: "594300000",
        mean: 225400,
        top: [{ value: "250000", count: "99800" }],
      },
    ],
    complete: false,
    meta: baseMeta(),
  });
  assert.ok(profStr.includes("price") && profStr.includes("~132.9K") && profStr.includes("1..594300000 μ=225400") && profStr.includes("10M rows × 1 col · sampled"), profStr);

  // 5. Option typo nearest-match suggestions, when() bare literals (#356), and cross-frame E-NAME hints (#357)
  const f = tableRef("default", "t", { n: t.UInt32, b: t.Bool });
  assert.throws(
    () => f.limit(10, { ofset: 5 } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && e.suggestion.includes('Did you mean "offset"'),
  );
  assert.throws(
    () => connect({ url: "http://127.0.0.1:8123", databeses: ["default"] } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && e.suggestion.includes('Did you mean "databases"'),
  );
  // Homogeneous bare JS literals work directly in when() (#356).
  assert.ok(f.select((r) => ({ s: when([[r.b, "yes"]], "no") })).sql().sql.includes("multiIf"));
  assert.ok(f.select((r) => ({ v: when([[r.b, r.n]], 0) })).sql().sql.includes("multiIf"));
  // Mixed incompatible bare JS literals still fail with an actionable E-TYPE suggestion.
  assert.throws(
    () => f.select((r) => ({ s: when([[r.b, "yes"], [r.b.not(), 42 as never]]) })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && e.suggestion.includes("lit(value, type)"),
  );
  // Cross-frame column reuse reports available columns and callback guidance (#357).
  const other = tableRef("default", "other", { totally_different_col: t.String });
  assert.throws(
    () => f.select(() => ({ bad: other.c.totally_different_col })).sql(),
    (e: unknown) =>
      e instanceof ChdfError &&
      e.code === "E-NAME" &&
      e.suggestion.includes("Available columns: n, b") &&
      e.suggestion.includes("another frame"),
  );

  // 6. PROBE_SQL queries system.settings at top level, never inside a scalar subquery (E4-cloud, #264).
  assert.ok(!/\(\s*SELECT\b[\s\S]*FROM\s+system\.settings\b/i.test(PROBE_SQL), "PROBE_SQL must not wrap system.settings in a scalar subquery");
  assert.match(PROBE_SQL, /FROM system\.settings WHERE name IN \(/);
});

test("L5, L10 [fixture]: Table.toMarkdown() and Table.toString(options) format GFM tables, truncate cleanly, and enforce detached & option bounds (#534)", () => {
  const mdTbl = new TableImpl(
    3,
    [
      {
        info: { name: "id", typeText: "UInt32", dtype: { kind: "int", bits: 32, signed: false } },
        length: 3,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => [10, 20, 30][i]!,
      },
      {
        info: { name: "note", typeText: "Nullable(String)", dtype: { kind: "nullable", inner: { kind: "string" } } },
        length: 3,
        nullCount: 1,
        storage: { kind: "nested" },
        readValue: (i) => ["a | b", "line1\nline2", null][i] ?? null,
      },
      {
        info: { name: "price", typeText: "Decimal(10, 2)", dtype: { kind: "decimal", precision: 10, scale: 2 } },
        length: 3,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: (i) => new DecimalValueImpl(BigInt([1234, -50, 99][i]!), 2),
      },
    ],
    baseMeta(),
  );

  const mdFull = mdTbl.toMarkdown();
  const lines = mdFull.split("\n");
  assert.equal(lines[0], "| id | note | price |");
  assert.equal(lines[1], "| --- | --- | --- |");
  assert.equal(lines[2], "| 10 | a \\| b | 12.34 |");
  assert.equal(lines[3], "| 20 | line1\\nline2 | -0.50 |");
  assert.equal(lines[4], "| 30 | NULL | 0.99 |");

  const mdTrunc = mdTbl.toMarkdown({ maxRows: 1 });
  assert.match(mdTrunc, /_… and 2 more rows \(3 total\)\._$/);

  const zeroMd = new TableImpl(
    0,
    [
      {
        info: { name: "k", typeText: "String", dtype: { kind: "string" } },
        length: 0,
        nullCount: 0,
        storage: { kind: "nested" },
        readValue: () => "",
      },
    ],
    baseMeta(),
  ).toMarkdown();
  assert.equal(zeroMd, "| k |\n| --- |");

  // Table.toString({ maxRows, maxColWidth }) honors formatting options.
  const strCustom = mdTbl.toString({ maxRows: 1, maxColWidth: 8 });
  assert.ok(strCustom.includes("… +2 more rows"), strCustom);

  // Invalid options fail immediately with E-TYPE.
  assert.throws(() => mdTbl.toMarkdown({ maxRows: -1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => mdTbl.toMarkdown({ maxRows: 1.5 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => mdTbl.toString({ maxColWidth: 0 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // Detached table: toMarkdown() throws E-DETACHED while toString() returns "Table (detached)".
  mdTbl.detach();
  assert.throws(() => mdTbl.toMarkdown(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.equal(mdTbl.toString({ maxRows: 1 }), "Table (detached)");
});

test("L8, L10 [fixture]: (ADR 0233, #708) formatSql options, CompiledQuery.format/toString, Frame/TypeSpec/ChDtype toString, Deno/Jupyter hooks, Table.toHtml/show/tail, and LocalFrame.tail", async () => {
  const { formatSql, lit, tableRef, t, toLocal } = await import("../src/index.ts");
  const { DENO_INSPECT, JUPYTER_DISPLAY } = await import("../src/format.ts");
  const { parseDtype } = await import("../src/dtype.ts");
  const { fromRows } = await import("../src/io.ts");

  // 1. formatSql() options (indent & display-only inlineParams)
  const raw = "SELECT `id`, `name`, `price` FROM `shop`.`orders` WHERE `price` > {p0:Float64} AND `name` = {p1:String}";
  assert.match(formatSql(raw, { indent: 4 }), /SELECT\n {4}`id`,/);
  const inlined = formatSql(raw, {
    inlineParams: true,
    params: [
      { name: "p0", type: "Float64", value: "42.5" },
      { name: "p1", type: "String", value: "O'Brien\\x" },
    ],
  });
  assert.ok(inlined.includes("42.5"), inlined);
  assert.ok(inlined.includes("'O\\'Brien\\\\x'"), inlined);
  assert.equal(inlined.includes("{p0:Float64}"), false);
  // Display-only: hostile value never breaks out of quotes and invalid indent rejects E-TYPE
  assert.ok(formatSql("SELECT {x:String}", { inlineParams: true, params: [{ name: "x", type: "String", value: "' OR 1=1 --" }] }).includes("'\\' OR 1=1 --'"));
  assert.throws(() => formatSql("SELECT 1", { indent: -1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // 2. CompiledQuery.format() / toString(), Frame.toString(), TypeSpec.toString(), ChDtype.toString()
  const orders = tableRef("shop", "orders", { id: t.UInt32, name: t.String, price: t.Float64 });
  const q = orders.filter((r) => r.price.gt(lit(10))).select("id", "name", "price");
  const compiled = q.sql();
  assert.equal(compiled.toString(), compiled.sql);
  assert.equal(String(compiled), compiled.sql);
  assert.equal(compiled.format(), formatSql(compiled.sql));
  assert.match(compiled.format({ indent: 4 }), /\n {4}/);
  assert.equal(compiled.format({ inlineParams: true }).includes("10"), true);
  assert.equal(compiled.sql.includes("{"), true, "wire SQL remains parameterized (L8)");
  assert.equal(Object.keys(compiled).includes("format"), false);
  assert.equal(Object.keys(compiled).includes("toString"), false);
  assert.throws(() => compiled.format({ bad: true } as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  assert.equal(q.toString(), inspect(q));
  assert.equal(t.Int64.toString(), "Int64");
  assert.equal(String(t.Nullable(t.LowCardinality(t.String))), "Nullable(LowCardinality(String))");
  assert.equal(t.Decimal(18, 4).toString(), "Decimal(18, 4)");
  assert.equal(Object.keys(t.Int64).includes("toString"), false);
  const parsed = parseDtype("Nullable(Array(UInt32))");
  assert.equal(parsed.toString(), "Nullable(Array(UInt32))");
  assert.equal(String(parsed), "Nullable(Array(UInt32))");
  assert.equal(Object.keys(parsed).includes("toString"), false);

  // 3. Deno.customInspect and Jupyter.display hooks
  const tbl = fromRows([
    { id: 1, label: "<b>alpha</b>" },
    { id: 2, label: "beta & gamma" },
    { id: 3, label: "delta" },
  ]);
  const lf = toLocal(tbl);
  for (const val of [q, compiled, q.c.price, tbl, tbl.col("id"), lf, q.info(), q.advise(), q.checkCausal()]) {
    const rec = val as unknown as Record<symbol, () => unknown>;
    assert.equal(typeof rec[DENO_INSPECT], "function");
    assert.equal(typeof rec[JUPYTER_DISPLAY], "function");
    assert.equal(rec[DENO_INSPECT]!(), rec[INSPECT]!());
    const bundle = rec[JUPYTER_DISPLAY]!() as Record<string, string>;
    assert.equal(typeof bundle["text/plain"], "string");
    assert.equal(typeof bundle["text/html"], "string");
  }

  // 4. Table.toHtml() escapes XSS, Table.show() prints & returns this, Table.tail() & LocalFrame.tail()
  const html = tbl.toHtml({ maxRows: 2 });
  assert.ok(html.includes("&lt;b&gt;alpha&lt;/b&gt;"), html);
  assert.ok(html.includes("beta &amp; gamma"), html);
  assert.equal(html.includes("<b>alpha</b>"), false);
  assert.ok(html.includes("+1 more row"), html);
  assert.equal((tbl as unknown as Record<symbol, () => Record<string, string>>)[JUPYTER_DISPLAY]!()["text/html"]!.includes("<table"), true);

  const logged: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => logged.push(args.join(" "));
  try {
    const returned = tbl.show({ maxRows: 2 });
    assert.equal(returned, tbl);
  } finally {
    console.log = origLog;
  }
  assert.ok(logged[0]?.includes("alpha") && logged[0]?.includes("+1 more row"));

  const tTail = tbl.tail(2);
  assert.deepEqual(tTail.toObjects().map((r) => r.id), [2, 3]);
  assert.equal(tTail.meta.complete, false);
  assert.deepEqual(tbl.tail(10).toObjects().map((r) => r.id), [1, 2, 3]);
  assert.equal(tbl.tail(0).numRows, 0);
  assert.throws(() => tbl.tail(-1), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  const lfTail = lf.tail(2);
  assert.deepEqual(lfTail.toObjects().map((r) => r.id), [2, 3]);
  assert.equal(lfTail.meta.complete, false);
  assert.deepEqual(lf.tail(0).numRows, 0);
  assert.throws(() => lf.tail(-1), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // Detached guards
  tbl.detach();
  assert.throws(() => tbl.tail(1), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => tbl.toHtml(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
  assert.throws(() => tbl.show(), (e: unknown) => e instanceof ChdfError && e.code === "E-DETACHED");
});



