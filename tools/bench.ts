// Pure offline micro-benchmark suite for @chdf/chdf (G5, #458):
//   - Query compile latency (cold vs memoized Frame.sql() on README, wide-200, qf, analytics)
//   - ArrowStream one-shot + 64 KiB streaming chunk decode throughput (MB/s)
//   - RowBinaryWithNamesAndTypes decode throughput (MB/s)
//   - @chdf/chdf/io fromRows() and fromCsv() throughput (MB/s & rows/s)
//
// Usage:
//   npm run bench
//   npm run bench -- --json

import { performance } from "node:perf_hooks";
import { count, law, param, t, tableRef, type CompiledQuery, type ResultMeta } from "../src/index.ts";
import { arrowCodec } from "../src/arrow.ts";
import { decodeRowBinary } from "../src/rowbinary.ts";
import * as io from "../src/io.ts";
import * as qf from "../src/packs/qf.ts";
import * as analytics from "../src/packs/analytics.ts";

interface BenchRow {
  readonly name: string;
  readonly category: "compile" | "decode" | "io";
  readonly samples: number;
  readonly opsPerSample: number;
  readonly bytesPerOp?: number;
  readonly rowsPerOp?: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly opsPerSec: number;
  readonly mbPerSec?: number;
  readonly rowsPerSec?: number;
}

const jsonMode = process.argv.includes("--json");
const quickMode = process.argv.includes("--quick");

const META: ResultMeta = Object.freeze({
  queryId: "bench-q",
  planHash: "bench-h",
  complete: true,
  order: "arbitrary",
  approximate: Object.freeze([]),
  cache: "none",
  advice: Object.freeze([]),
  ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
});

function quantile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

let benchSink = 0;

function measure(
  name: string,
  category: BenchRow["category"],
  warmup: number,
  samples: number,
  opsPerSample: number,
  fn: (sampleIdx: number, opIdx: number) => number,
  extra?: { readonly bytesPerOp?: number; readonly rowsPerOp?: number },
): BenchRow {
  for (let w = 0; w < warmup; w++) {
    for (let o = 0; o < opsPerSample; o++) benchSink += fn(-1 - w, o);
  }
  const perOpMs: number[] = [];
  for (let s = 0; s < samples; s++) {
    const t0 = performance.now();
    for (let o = 0; o < opsPerSample; o++) benchSink += fn(s, o);
    const dt = performance.now() - t0;
    perOpMs.push(dt / opsPerSample);
  }
  perOpMs.sort((a, b) => a - b);
  const medianMs = quantile(perOpMs, 0.5);
  const p95Ms = quantile(perOpMs, 0.95);
  const opsPerSec = medianMs > 0 ? 1000 / medianMs : 0;
  const mbPerSec = extra?.bytesPerOp !== undefined && medianMs > 0 ? (extra.bytesPerOp / 1e6) / (medianMs / 1000) : undefined;
  const rowsPerSec = extra?.rowsPerOp !== undefined && medianMs > 0 ? extra.rowsPerOp / (medianMs / 1000) : undefined;
  return {
    name,
    category,
    samples,
    opsPerSample,
    ...(extra?.bytesPerOp !== undefined ? { bytesPerOp: extra.bytesPerOp } : {}),
    ...(extra?.rowsPerOp !== undefined ? { rowsPerOp: extra.rowsPerOp } : {}),
    medianMs,
    p95Ms,
    opsPerSec,
    ...(mbPerSec !== undefined ? { mbPerSec } : {}),
    ...(rowsPerSec !== undefined ? { rowsPerSec } : {}),
  };
}

// ---- Frame builders ---------------------------------------------------------

function makeReadmeTemplate() {
  const trades = tableRef("market", "trades", {
    symbol: t.LowCardinality(t.String),
    side: t.Enum("BUY", "SELL"),
    ts: t.DateTime64(3, "UTC"),
    price: t.Float64,
    qty: t.UInt32,
  });
  return trades
    .filter((r) => [
      r.side.is.BUY,
      r.ts.inRange(param("from"), param("to")),
      r.symbol.isIn(param.optional("symbols")),
    ])
    .groupBy("symbol")
    .agg((r) => ({
      trades: count(),
      volume: r.qty.sum(),
      vwap: r.price.mul(r.qty).sum().div(r.qty.sum()),
    }));
}

function makeReadmeFrame() {
  return makeReadmeTemplate().bind({ from: "2026-10-05T00:00:00Z", to: "2026-10-06T00:00:00Z", symbols: undefined });
}

function makeWide200Frame() {
  const extra: Record<string, typeof t.Float64 | typeof t.Int64> = {};
  for (let i = 7; i < 197; i++) extra[`c${i}`] = i % 2 === 0 ? t.Float64 : t.Int64;
  const wide = tableRef("bench", "wide200", {
    id: t.Int64,
    ts: t.DateTime64(3, "UTC"),
    sym: t.String,
    c0: t.Float64,
    c1: t.Int64,
    c2: t.Float64,
    c3: t.Int64,
    c4: t.Float64,
    c5: t.Int64,
    c6: t.Float64,
    ...extra,
  });
  return wide
    .filter((r) => [r.id.gt(0), r.c0.gt(0)])
    .assign((r) => ({
      spread: r.c0.sub(r.c2),
      ratio: r.c4.div(r.c6.add(1)),
      scaled: r.c1.mul(2),
    }))
    .sortBy((r) => [r.ts.asc(), r.id.asc()])
    .limit(100);
}

function makeQfFrame() {
  const bars = tableRef("mkt", "bars", {
    symbol: t.LowCardinality(t.String),
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    ret: t.Float64,
  });
  return bars
    .expect(law.unique("symbol", "ts"), { assume: true })
    .pipe(qf.realizedVol({ price: "px", by: ["symbol"], orderBy: "ts", rows: 20 }))
    .groupBy("symbol")
    .agg((r) => ({
      sharpe: qf.sharpe({ returns: r.ret }),
      max_vol: r.realized_vol.max(),
      n: count(),
    }));
}

function makeAnalyticsFrame() {
  const events = tableRef("app", "events", {
    user_id: t.String,
    timestamp: t.DateTime64(3, "UTC"),
    plan: t.LowCardinality(t.String),
  });
  return events.pipe(analytics.dauMau({ entity: "user_id", time: "timestamp", by: ["plan"] }));
}

interface CompileBenchFrame {
  sql(options?: { readonly codec?: string; readonly now?: string }): CompiledQuery;
}

function runCompileBench(
  label: string,
  factory: () => CompileBenchFrame,
  coldSamples: number,
  warmSamples: number,
): readonly BenchRow[] {
  const warmOps = quickMode ? 1000 : 10_000;
  // Pre-build independent frames outside timer so cold measures Frame.sql() rather than builder construction.
  const totalCold = coldSamples + 3;
  const frames: CompileBenchFrame[] = [];
  for (let i = 0; i < totalCold; i++) frames.push(factory());
  let idx = 0;
  const cold = measure(`${label} (cold)`, "compile", 3, coldSamples, 1, () => {
    const q = frames[idx++]!.sql({ codec: "arrow_uncompressed" });
    return q.sql.length;
  });
  const warmFrame = factory();
  warmFrame.sql({ codec: "arrow_uncompressed" });
  const warm = measure(`${label} (memoized)`, "compile", 3, warmSamples, warmOps, () => {
    const q = warmFrame.sql({ codec: "arrow_uncompressed" });
    return q.sql.length;
  });
  return [cold, warm];
}

// ---- Synthetic dataset + RowBinary encoder ----------------------------------

function buildSampleDataset(rowCount: number) {
  const symbols = ["SPY", "QQQ", "IWM", "TLT", "GLD", "NVDA", "AAPL", "MSFT"] as const;
  const colsSpec = {
    id: t.Int64,
    ts: t.DateTime64(3, "UTC"),
    symbol: t.String,
    price: t.Float64,
    qty: t.Int32,
  } as const;
  const baseMs = Date.UTC(2026, 9, 5, 12, 0, 0);
  const rows: { id: bigint; ts: string; symbol: string; price: number; qty: number }[] = new Array(rowCount);
  const csvLines: string[] = ["id,ts,symbol,price,qty"];
  for (let i = 0; i < rowCount; i++) {
    const id = BigInt(i + 1);
    const tsIso = new Date(baseMs + i * 10).toISOString();
    const symbol = symbols[i % symbols.length]!;
    const price = 100 + ((i * 73) % 5000) / 100;
    const qty = 10 + (i % 900);
    rows[i] = { id, ts: tsIso, symbol, price, qty };
    csvLines.push(`${id},${tsIso},${symbol},${price},${qty}`);
  }
  const csvText = csvLines.join("\n") + "\n";
  const table = io.fromRows(rows, { columns: colsSpec });
  const arrowBytes = arrowCodec.encode(table);
  const rbBytes = encodeRowBinarySample(rows, baseMs);
  return { colsSpec, rows, csvText, arrowBytes, rbBytes };
}

function encodeVarUint(n: number, out: number[]): void {
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function encodeRowBinarySample(
  rows: readonly { id: bigint; symbol: string; price: number; qty: number }[],
  baseMs: number,
): Uint8Array {
  const enc = new TextEncoder();
  const header: number[] = [];
  const pushStr = (s: string) => {
    const b = enc.encode(s);
    encodeVarUint(b.length, header);
    for (let i = 0; i < b.length; i++) header.push(b[i]!);
  };
  encodeVarUint(5, header);
  pushStr("id");
  pushStr("ts");
  pushStr("symbol");
  pushStr("price");
  pushStr("qty");
  pushStr("Int64");
  pushStr("DateTime64(3, 'UTC')");
  pushStr("String");
  pushStr("Float64");
  pushStr("Int32");

  // Conservative upper bound: 8 + 8 + 1 + 4 + 8 + 4 = 33 bytes per row + header
  const buf = new Uint8Array(header.length + rows.length * 36);
  buf.set(header, 0);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = header.length;
  const baseTicks = BigInt(baseMs);
  const symBytes = rows.length ? new Map<string, Uint8Array>() : new Map<string, Uint8Array>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    dv.setBigInt64(pos, r.id, true);
    pos += 8;
    dv.setBigInt64(pos, baseTicks + BigInt(i * 10), true);
    pos += 8;
    let sb = symBytes.get(r.symbol);
    if (!sb) {
      sb = enc.encode(r.symbol);
      symBytes.set(r.symbol, sb);
    }
    buf[pos++] = sb.length; // all sample symbols < 128 bytes
    buf.set(sb, pos);
    pos += sb.length;
    dv.setFloat64(pos, r.price, true);
    pos += 8;
    dv.setInt32(pos, r.qty, true);
    pos += 4;
  }
  return buf.subarray(0, pos);
}

// ---- Runner -----------------------------------------------------------------

function formatResults(results: readonly BenchRow[]): string {
  const fmtMs = (ms: number): string => (ms < 1 ? `${(ms * 1000).toFixed(1)} us` : ms < 10 ? `${ms.toFixed(2)} ms` : `${ms.toFixed(1)} ms`);
  const fmtOps = (ops: number): string => (ops >= 1e6 ? `${(ops / 1e6).toFixed(2)} M/s` : ops >= 1e3 ? `${(ops / 1e3).toFixed(1)} k/s` : `${ops.toFixed(1)} /s`);
  const fmtThroughput = (r: BenchRow): string => {
    const parts: string[] = [];
    if (r.mbPerSec !== undefined) parts.push(`${r.mbPerSec.toFixed(1)} MB/s`);
    if (r.rowsPerSec !== undefined) parts.push(`${(r.rowsPerSec / 1e3).toFixed(0)} k rows/s`);
    return parts.join(" · ") || fmtOps(r.opsPerSec);
  };

  const rows = results.map((r) => [
    r.name,
    fmtMs(r.medianMs),
    fmtMs(r.p95Ms),
    fmtThroughput(r),
    `${r.samples}x${r.opsPerSample}`,
  ]);
  const headers = ["Benchmark", "Median", "P95", "Throughput", "Samples"];
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  const align = (cells: readonly string[]) =>
    cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  ");
  const sep = widths.map((w) => "-".repeat(w)).join("  ");
  return [align(headers), sep, ...rows.map(align)].join("\n");
}

const decodeRows = quickMode ? 10_000 : 40_000;
const ioRows = quickMode ? 5_000 : 10_000;

const decodeData = buildSampleDataset(decodeRows);
const ioData = buildSampleDataset(ioRows);

const arrowChunks64k: Uint8Array[] = [];
for (let off = 0; off < decodeData.arrowBytes.byteLength; off += 65_536) {
  arrowChunks64k.push(decodeData.arrowBytes.subarray(off, Math.min(off + 65_536, decodeData.arrowBytes.byteLength)));
}

const readmeTemplate = makeReadmeTemplate();
const readmeBindSets = [
  { from: "2026-10-05T00:00:00Z", to: "2026-10-06T00:00:00Z", symbols: undefined },
  { from: "2026-10-07T00:00:00Z", to: "2026-10-08T00:00:00Z", symbols: undefined },
  { from: "2026-10-09T00:00:00Z", to: "2026-10-10T00:00:00Z", symbols: ["SPY", "QQQ"] },
  { from: "2026-10-11T00:00:00Z", to: "2026-10-12T00:00:00Z", symbols: ["NVDA", "AAPL", "MSFT"] },
];
// Warm both optional-presence variants (omitted vs bound).
readmeTemplate.bind(readmeBindSets[0]!).sql({ codec: "arrow_uncompressed" });
readmeTemplate.bind(readmeBindSets[2]!).sql({ codec: "arrow_uncompressed" });

const results: BenchRow[] = [
  ...runCompileBench("compile/readme", makeReadmeFrame, quickMode ? 12 : 30, 15),
  measure(
    "Compile parameterized template (.bind per call)",
    "compile",
    3,
    15,
    quickMode ? 500 : 2_000,
    (_s, op) => readmeTemplate.bind(readmeBindSets[op & 3]!).sql({ codec: "arrow_uncompressed" }).sql.length,
  ),
  ...runCompileBench("compile/wide-200", makeWide200Frame, quickMode ? 8 : 20, 15),
  ...runCompileBench("compile/pack-qf", makeQfFrame, quickMode ? 10 : 25, 15),
  ...runCompileBench("compile/pack-analytics", makeAnalyticsFrame, quickMode ? 10 : 25, 15),

  measure(
    "decode/arrow-oneshot",
    "decode",
    3,
    quickMode ? 8 : 15,
    quickMode ? 4 : 10,
    () => arrowCodec.decode(decodeData.arrowBytes, META).numRows,
    { bytesPerOp: decodeData.arrowBytes.byteLength, rowsPerOp: decodeRows },
  ),
  measure(
    "decode/arrow-stream-64k",
    "decode",
    3,
    quickMode ? 10 : 20,
    1,
    () => {
      const dec = arrowCodec.createBatchDecoder!(META);
      let rows = 0;
      for (let i = 0; i < arrowChunks64k.length; i++) {
        for (const tbl of dec.push(arrowChunks64k[i]!)) rows += tbl.numRows;
      }
      dec.finish();
      return rows;
    },
    { bytesPerOp: decodeData.arrowBytes.byteLength, rowsPerOp: decodeRows },
  ),
  measure(
    "decode/rowbinary",
    "decode",
    3,
    quickMode ? 10 : 20,
    1,
    () => decodeRowBinary(decodeData.rbBytes, META).numRows,
    { bytesPerOp: decodeData.rbBytes.byteLength, rowsPerOp: decodeRows },
  ),
  measure(
    "io/fromRows",
    "io",
    2,
    quickMode ? 8 : 15,
    1,
    () => io.fromRows(ioData.rows, { columns: ioData.colsSpec }).numRows,
    { rowsPerOp: ioRows },
  ),
  measure(
    "io/fromCsv",
    "io",
    2,
    quickMode ? 8 : 15,
    1,
    () => io.fromCsv(ioData.csvText, { columns: ioData.colsSpec }).numRows,
    { bytesPerOp: Buffer.byteLength(ioData.csvText), rowsPerOp: ioRows },
  ),
];

if (benchSink === Number.NEGATIVE_INFINITY) console.log(benchSink);

if (jsonMode) {
  console.log(
    JSON.stringify(
      {
        runtime: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
        },
        results,
      },
      null,
      2,
    ),
  );
} else {
  console.log(`chdf benchmarks (Node ${process.version}, ${process.platform}/${process.arch})\n`);
  console.log(formatResults(results));
}
