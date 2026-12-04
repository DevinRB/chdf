// Experiment E10 (#21): Measure O-7 (bearer tokens), O-9 (framed vs raw transfer + URL multipart threshold),
// and O-15 (wide limb arrays vs boxed bigint / eager string materialization).
//
// Usage:
//   node --expose-gc experiments/E10/bench.ts --ch268 http://127.0.0.1:28123 --chnew http://127.0.0.1:28141

import { writeFileSync } from "node:fs";
import { cpus, hostname, platform, release, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import "../../src/arrow.ts";
import { decodeArrowStream, encodeArrowStream } from "../../src/arrow.ts";
import { formatIpv6Bytes, formatUuidBytes } from "../../src/dtype.ts";
import { DecimalValueImpl, readWide } from "../../src/result.ts";
import { decodeRowBinary } from "../../src/rowbinary.ts";
import { encodeHttpRequest, MULTIPART_THRESHOLD } from "../../src/wire.ts";

function arg(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const servers = [
  { name: "ch268", url: arg("--ch268", "http://127.0.0.1:28123") },
  { name: "chnew", url: arg("--chnew", "http://127.0.0.1:28141") },
] as const;

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

const round2 = (x: number): number => Math.round(x * 100) / 100;

const DUMMY_META = {
  queryId: "e10",
  planHash: "",
  complete: true as const,
  order: "arbitrary" as const,
  approximate: [] as readonly string[],
  cache: "none" as const,
  advice: [] as readonly never[],
  ledger: { laws: [] as readonly never[], entries: [] as readonly never[] },
};

// ---- Part 1: O-7 Bearer token probe on self-managed servers -----------------

async function probeAuth(baseUrl: string) {
  const versionRes = await fetch(baseUrl, { method: "POST", body: "SELECT version()" });
  const serverVersion = (await versionRes.text()).trim();

  const probe = async (label: string, headers: Record<string, string>) => {
    const res = await fetch(baseUrl, { method: "POST", body: "SELECT 1", headers });
    const text = (await res.text()).trim();
    const codeMatch = /Code:\s*(\d+)/.exec(text);
    return {
      scheme: label,
      status: res.status,
      errorCode: codeMatch ? Number(codeMatch[1]) : null,
      snippet: text.slice(0, 140),
    };
  };

  return {
    serverVersion,
    checks: [
      await probe("basic", { Authorization: `Basic ${Buffer.from("default:").toString("base64")}` }),
      await probe("x-clickhouse-headers", { "X-ClickHouse-User": "default", "X-ClickHouse-Key": "" }),
      await probe("bearer-dummy-jwt", { Authorization: "Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJkZW1vIn0." }),
      await probe("bearer-opaque", { Authorization: "Bearer not-a-jwt-token" }),
    ],
  };
}

// ---- Part 2: O-9 Framed vs Raw transfer & URL multipart threshold -----------

function unframeJsonBase64(bytes: Uint8Array): { readonly payload: Uint8Array; readonly dataPackets: number; readonly progressPackets: number } {
  const text = new TextDecoder().decode(bytes);
  const chunks: Uint8Array[] = [];
  let totalLen = 0;
  let dataPackets = 0;
  let progressPackets = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const pkt = JSON.parse(line) as { data?: string; progress?: unknown; exception?: string };
    if (pkt.exception) throw new Error(`Framed exception: ${pkt.exception}`);
    if (typeof pkt.data === "string") {
      dataPackets++;
      const buf = Buffer.from(pkt.data, "base64");
      chunks.push(buf);
      totalLen += buf.byteLength;
    } else if (pkt.progress) {
      progressPackets++;
    }
  }
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { payload: out, dataPackets, progressPackets };
}

async function benchTransfer(baseUrl: string) {
  const sizes = [100, 5_000, 50_000, 250_000, 1_000_000] as const;
  const runs = 3;
  const results: unknown[] = [];

  for (const n of sizes) {
    const baseSql =
      `SELECT number AS id, toFloat64(number) * 0.25 AS price, toInt32(number % 1000) AS qty, ` +
      `toLowCardinality(concat('SYM_', toString(number % 128))) AS symbol FROM numbers(${n})`;

    const modes = [
      {
        mode: "arrow_raw",
        sql: `${baseSql} FORMAT ArrowStream`,
        params: { output_format_arrow_compression_method: "none", output_format_arrow_low_cardinality_as_dictionary: "1" },
      },
      {
        mode: "arrow_framed",
        sql: `${baseSql} FORMAT ArrowStream`,
        params: {
          output_format_arrow_compression_method: "none",
          output_format_arrow_low_cardinality_as_dictionary: "1",
          framing_output_format: "JSONEachPacketBase64",
        },
      },
      {
        mode: "rowbinary_raw",
        sql: `${baseSql} FORMAT RowBinaryWithNamesAndTypes`,
        params: { wait_end_of_query: "1" },
      },
    ] as const;

    const rowResult: Record<string, unknown> = { rows: n };
    for (const m of modes) {
      const fetchTimes: number[] = [];
      const unframeTimes: number[] = [];
      const decodeTimes: number[] = [];
      const totalTimes: number[] = [];
      let wireBytes = 0;
      let payloadBytes = 0;
      let dataPackets = 0;
      let progressPackets = 0;

      // One warmup for JIT stability on smallest/largest cases
      for (let r = 0; r <= runs; r++) {
        const u = new URL(baseUrl);
        for (const [k, v] of Object.entries(m.params)) u.searchParams.set(k, v);
        const t0 = performance.now();
        const res = await fetch(u, { method: "POST", body: m.sql });
        if (res.status !== 200) throw new Error(`${m.mode} (${n}) failed HTTP ${res.status}: ${await res.text()}`);
        const raw = new Uint8Array(await res.arrayBuffer());
        const t1 = performance.now();

        let payload: Uint8Array = raw;
        if (m.mode === "arrow_framed") {
          const unf = unframeJsonBase64(raw);
          payload = unf.payload;
          dataPackets = unf.dataPackets;
          progressPackets = unf.progressPackets;
        }
        const t2 = performance.now();

        const tbl = m.mode === "rowbinary_raw" ? decodeRowBinary(payload, DUMMY_META) : decodeArrowStream(payload, DUMMY_META);
        if (tbl.numRows !== n) throw new Error(`Expected ${n} rows, got ${tbl.numRows}`);
        const t3 = performance.now();

        if (r === 0) continue; // discard warmup
        wireBytes = raw.byteLength;
        payloadBytes = payload.byteLength;
        fetchTimes.push(t1 - t0);
        unframeTimes.push(t2 - t1);
        decodeTimes.push(t3 - t2);
        totalTimes.push(t3 - t0);
      }

      rowResult[m.mode] = {
        wireBytes,
        payloadBytes,
        fetchMs: round2(median(fetchTimes)),
        unframeMs: round2(median(unframeTimes)),
        decodeMs: round2(median(decodeTimes)),
        totalMs: round2(median(totalTimes)),
        ...(m.mode === "arrow_framed" ? { dataPackets, progressPackets } : {}),
      };
    }

    const rawM = rowResult["arrow_raw"] as { wireBytes: number; totalMs: number };
    const framedM = rowResult["arrow_framed"] as { wireBytes: number; totalMs: number };
    rowResult["framedVsRawWireRatio"] = round2(framedM.wireBytes / rawM.wireBytes);
    rowResult["framedVsRawTimeRatio"] = round2(framedM.totalMs / rawM.totalMs);
    rowResult["framedExtraMs"] = round2(framedM.totalMs - rawM.totalMs);
    results.push(rowResult);
  }
  return results;
}

async function benchMultipart(baseUrl: string) {
  const base = new URL(baseUrl);
  const itemCounts = [50, 400, 600, 5_000] as const;
  const checks: unknown[] = [];
  for (const count of itemCounts) {
    const list = Array.from({ length: count }, (_, i) => `item_${String(i).padStart(5, "0")}`);
    const req = await encodeHttpRequest({
      baseUrl: base,
      sql: "SELECT length({items:Array(String)}) AS n FORMAT TabSeparated",
      params: { items: list },
      queryId: `e10-mp-${count}-${Date.now()}`,
      settings: { wait_end_of_query: "1" },
    });
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: req.redirect });
    const body = (await res.text()).trim();
    checks.push({
      items: count,
      multipart: req.multipart,
      urlLength: req.url.length,
      threshold: MULTIPART_THRESHOLD,
      status: res.status,
      returnedCount: Number(body),
      ok: res.status === 200 && Number(body) === count,
    });
  }
  return checks;
}

// ---- Part 3: O-15 Limb arrays vs boxed bigint / eager string ----------------

function maybeGc(): void {
  if (typeof globalThis.gc === "function") globalThis.gc();
}

function benchWideStorage() {
  const sizes = [100_000, 1_000_000] as const;
  const runs = 5;
  const out: Record<string, unknown> = {};

  for (const n of sizes) {
    // 1. Decimal(38, 10) (128-bit, 2 limbs)
    const raw128 = new Uint8Array(n * 16);
    const dv128 = new DataView(raw128.buffer);
    for (let i = 0; i < n; i++) {
      dv128.setBigUint64(i * 16, BigInt(i) * 1_000_000_000n + 123456789n, true);
      dv128.setBigUint64(i * 16 + 8, i % 7 === 0 ? 0xffffffffffffffffn : 0n, true);
    }

    const limbBuild128: number[] = [];
    const limbSample128: number[] = [];
    const limbFullScan128: number[] = [];
    const boxedBuild128: number[] = [];
    const boxedSample128: number[] = [];
    const boxedFullScan128: number[] = [];

    let limbMemBytes128 = 0;
    let boxedMemBytes128 = 0;

    for (let r = 0; r <= runs; r++) {
      maybeGc();
      const m0 = process.memoryUsage().heapUsed;
      const t0 = performance.now();
      // Zero-copy BigUint64Array view over the aligned wire buffer
      const limbs = new BigUint64Array(raw128.buffer, raw128.byteOffset, n * 2);
      const t1 = performance.now();
      let acc = 0n;
      const step = Math.max(1, Math.floor(n / 10_000));
      for (let i = 0; i < n; i += step) acc ^= readWide(limbs, i, 2, true);
      const t2 = performance.now();
      let full = 0n;
      for (let i = 0; i < n; i++) full ^= readWide(limbs, i, 2, true);
      const t3 = performance.now();
      const m1 = process.memoryUsage().heapUsed;
      if (acc === 999999999999n && full === 999999999999n) console.log("");

      if (r > 0) {
        limbBuild128.push(t1 - t0);
        limbSample128.push(t2 - t1);
        limbFullScan128.push(t3 - t2);
        limbMemBytes128 = Math.max(0, m1 - m0) + limbs.byteLength;
      }

      maybeGc();
      const bm0 = process.memoryUsage().heapUsed;
      const bt0 = performance.now();
      const boxed = new Array<DecimalValueImpl>(n);
      const view = new BigUint64Array(raw128.buffer, raw128.byteOffset, n * 2);
      for (let i = 0; i < n; i++) {
        boxed[i] = new DecimalValueImpl(readWide(view, i, 2, true), 10);
      }
      const bt1 = performance.now();
      const bm1 = process.memoryUsage().heapUsed;
      let bacc = 0n;
      for (let i = 0; i < n; i += step) bacc ^= boxed[i]!.unscaled;
      const bt2 = performance.now();
      let bfull = 0n;
      for (let i = 0; i < n; i++) bfull ^= boxed[i]!.unscaled;
      const bt3 = performance.now();
      if (bacc === 999999999999n && bfull === 999999999999n) console.log("");

      if (r > 0) {
        boxedBuild128.push(bt1 - bt0);
        boxedSample128.push(bt2 - bt1);
        boxedFullScan128.push(bt3 - bt2);
        boxedMemBytes128 = bm1 - bm0;
      }
    }

    // 2. Decimal(76, 20) (256-bit, 4 limbs)
    const raw256 = new Uint8Array(n * 32);
    const dv256 = new DataView(raw256.buffer);
    for (let i = 0; i < n; i++) {
      dv256.setBigUint64(i * 32, BigInt(i) * 999999n + 42n, true);
      dv256.setBigUint64(i * 32 + 8, BigInt(i), true);
      dv256.setBigUint64(i * 32 + 16, 1n, true);
      dv256.setBigUint64(i * 32 + 24, 0n, true);
    }
    const limbBuild256: number[] = [];
    const limbSample256: number[] = [];
    const boxedBuild256: number[] = [];
    const boxedSample256: number[] = [];
    let boxedMemBytes256 = 0;

    for (let r = 0; r <= runs; r++) {
      const t0 = performance.now();
      const limbs = new BigUint64Array(raw256.buffer, raw256.byteOffset, n * 4);
      const t1 = performance.now();
      const step = Math.max(1, Math.floor(n / 10_000));
      let acc = 0n;
      for (let i = 0; i < n; i += step) acc ^= readWide(limbs, i, 4, true);
      const t2 = performance.now();
      if (acc === 999999999999n) console.log("");
      if (r > 0) {
        limbBuild256.push(t1 - t0);
        limbSample256.push(t2 - t1);
      }

      maybeGc();
      const bm0 = process.memoryUsage().heapUsed;
      const bt0 = performance.now();
      const boxed = new Array<bigint>(n);
      for (let i = 0; i < n; i++) boxed[i] = readWide(limbs, i, 4, true);
      const bt1 = performance.now();
      const bm1 = process.memoryUsage().heapUsed;
      let bacc = 0n;
      for (let i = 0; i < n; i += step) bacc ^= boxed[i]!;
      const bt2 = performance.now();
      if (bacc === 999999999999n) console.log("");
      if (r > 0) {
        boxedBuild256.push(bt1 - bt0);
        boxedSample256.push(bt2 - bt1);
        boxedMemBytes256 = bm1 - bm0;
      }
    }

    // 3. UUID & IPv6 fixed-width 16-byte buffer (lazy format) vs eager string[]
    const raw16 = new Uint8Array(n * 16);
    for (let i = 0; i < raw16.length; i++) raw16[i] = (i * 31 + 7) & 0xff;
    const uuidLazyBuild: number[] = [];
    const uuidLazySample: number[] = [];
    const uuidEagerBuild: number[] = [];
    let uuidEagerMem = 0;
    const ipv6EagerBuild: number[] = [];
    let ipv6EagerMem = 0;

    for (let r = 0; r <= runs; r++) {
      const t0 = performance.now();
      const limbs = new BigUint64Array(raw16.buffer, raw16.byteOffset, n * 2);
      const t1 = performance.now();
      const step = Math.max(1, Math.floor(n / 10_000));
      let lenSum = 0;
      for (let i = 0; i < n; i += step) lenSum += formatUuidBytes(raw16, i * 16).length;
      const t2 = performance.now();
      if (limbs.length < 0 || lenSum < 0) console.log("");
      if (r > 0) {
        uuidLazyBuild.push(t1 - t0);
        uuidLazySample.push(t2 - t1);
      }

      maybeGc();
      const um0 = process.memoryUsage().heapUsed;
      const ut0 = performance.now();
      const uuids = new Array<string>(n);
      for (let i = 0; i < n; i++) uuids[i] = formatUuidBytes(raw16, i * 16);
      const ut1 = performance.now();
      const um1 = process.memoryUsage().heapUsed;
      if (uuids.length < 0) console.log("");
      if (r > 0) {
        uuidEagerBuild.push(ut1 - ut0);
        uuidEagerMem = um1 - um0;
      }

      maybeGc();
      const im0 = process.memoryUsage().heapUsed;
      const it0 = performance.now();
      const ips = new Array<string>(n);
      for (let i = 0; i < n; i++) ips[i] = formatIpv6Bytes(raw16, i * 16);
      const it1 = performance.now();
      const im1 = process.memoryUsage().heapUsed;
      if (ips.length < 0) console.log("");
      if (r > 0) {
        ipv6EagerBuild.push(it1 - it0);
        ipv6EagerMem = im1 - im0;
      }
    }

    // Also measure Arrow round-trip encode time for 100k wide Decimal(38, 10) rows using chdf's actual encodeArrowStream
    let arrowEncodeMs: number | null = null;
    if (n === 100_000) {
      const rbHeader = Buffer.concat([
        Buffer.from([1]), // 1 column
        Buffer.from([1, 0x64]), // "d"
        Buffer.from([15]),
        Buffer.from("Decimal(38, 10)"),
        raw128,
      ]);
      const tbl = decodeRowBinary(rbHeader, DUMMY_META);
      const etimes: number[] = [];
      for (let r = 0; r <= 3; r++) {
        const et0 = performance.now();
        const ipc = encodeArrowStream(tbl);
        const et1 = performance.now();
        if (ipc.byteLength < raw128.byteLength) throw new Error("unexpected ipc size");
        if (r > 0) etimes.push(et1 - et0);
      }
      arrowEncodeMs = round2(median(etimes));
    }

    out[`rows_${n}`] = {
      decimal128: {
        limbBytes: n * 16,
        limbViewMs: round2(median(limbBuild128)),
        limbSample10kMs: round2(median(limbSample128)),
        limbFullScanMs: round2(median(limbFullScan128)),
        limbHeapDeltaMB: round2(limbMemBytes128 / 1024 / 1024),
        boxedBuildMs: round2(median(boxedBuild128)),
        boxedSample10kMs: round2(median(boxedSample128)),
        boxedFullScanMs: round2(median(boxedFullScan128)),
        boxedHeapDeltaMB: round2(boxedMemBytes128 / 1024 / 1024),
        ...(arrowEncodeMs !== null ? { chdfArrowEncodeMs: arrowEncodeMs } : {}),
      },
      decimal256: {
        limbBytes: n * 32,
        limbViewMs: round2(median(limbBuild256)),
        limbSample10kMs: round2(median(limbSample256)),
        boxedBuildMs: round2(median(boxedBuild256)),
        boxedSample10kMs: round2(median(boxedSample256)),
        boxedHeapDeltaMB: round2(boxedMemBytes256 / 1024 / 1024),
      },
      fixed16Binary: {
        rawBytes: n * 16,
        lazyViewMs: round2(median(uuidLazyBuild)),
        uuidLazySample10kMs: round2(median(uuidLazySample)),
        uuidEagerBuildMs: round2(median(uuidEagerBuild)),
        uuidEagerHeapDeltaMB: round2(uuidEagerMem / 1024 / 1024),
        ipv6EagerBuildMs: round2(median(ipv6EagerBuild)),
        ipv6EagerHeapDeltaMB: round2(ipv6EagerMem / 1024 / 1024),
      },
    };
  }
  return out;
}

// ---- Execute all three parts ------------------------------------------------

const serverResults: Record<string, unknown> = {};
for (const s of servers) {
  console.log(`Benchmarking ${s.name} (${s.url})...`);
  const auth = await probeAuth(s.url);
  const transfer = await benchTransfer(s.url);
  const multipart = await benchMultipart(s.url);
  serverResults[s.name] = { ...auth, transfer, multipart };
}

console.log("Benchmarking O-15 wide storage...");
const wideStorage = benchWideStorage();

const output = {
  measuredAt: new Date().toISOString(),
  machine: {
    platform: `${platform()} ${release()}`,
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memoryGB: Math.round(totalmem() / 1024 ** 3),
    node: process.version,
    host: hostname(),
  },
  servers: serverResults,
  wideStorage,
};

const outPath = resolve(import.meta.dirname, "results.json");
writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(`Wrote ${outPath}`);
