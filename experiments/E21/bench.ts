// Experiment E21 (#269, PERF2): Benchmark arrayMap(...)[1] (let1/let2 in src/sql.ts)
// vs WITH aliases and direct expressions on 10M and 50M rows across ClickHouse 26.8 LTS
// and latest (26.11), under default settings and JIT expression compilation.
//
// Usage:
//   node experiments/E21/bench.ts --ch268 http://127.0.0.1:28123 --chnew http://127.0.0.1:28141

import { writeFileSync } from "node:fs";
import { cpus, hostname, platform, release, totalmem } from "node:os";
import { resolve } from "node:path";

function arg(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const only = arg("--only", "");
const servers = (
  [
    { name: "ch268", url: arg("--ch268", "http://127.0.0.1:28123") },
    { name: "chnew", url: arg("--chnew", "http://127.0.0.1:28141") },
  ] as const
).filter((s) => !only || s.name === only);

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const round2 = (x: number): number => Math.round(x * 100) / 100;

interface Variant {
  readonly id: "arrayMap" | "with_alias" | "direct";
  readonly sql: (n: number) => string;
}

interface Workload {
  readonly name: string;
  readonly description: string;
  readonly rowCounts: readonly number[];
  readonly runs: number;
  readonly variants: readonly Variant[];
}

// Every workload aggregates via sum()/count() so result transfer is 1 scalar row (~10 bytes)
// and ClickHouse's X-ClickHouse-Summary.elapsed_ns isolates server execution & SIMD throughput.
// Input columns are materialized from numbers_mt(N) inside a subquery so expressions operate on
// real typed columns (not constants) with zero disk-cache variance.
const WORKLOADS: readonly Workload[] = [
  {
    name: "decimal_arith_nullable",
    description: "Nullable Decimal(38,6) + Decimal(38,6) checked back to Decimal128 (broughtBack / let1 on compound expr)",
    rowCounts: [10_000_000, 50_000_000],
    runs: 3,
    variants: [
      {
        id: "arrayMap",
        sql: (n) =>
          `SELECT count(v), sum(toDecimal256(v, 6)) FROM (` +
          `SELECT arrayMap(_chdf_x -> if(isNull(_chdf_x), NULL, toDecimal128(ifNull(_chdf_x, toDecimal256(0, toUInt8(6))), toUInt8(6))), [(toDecimal256(a, toUInt8(6)) + toDecimal256(b, toUInt8(6)))])[1] AS v ` +
          `FROM (SELECT if(number % 16 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128(number % 100000, 6)) AS a, if(number % 17 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128((number % 99991) + 1, 6)) AS b FROM numbers_mt(${n})))`,
      },
      {
        id: "with_alias",
        sql: (n) =>
          `SELECT count(v), sum(toDecimal256(v, 6)) FROM (` +
          `WITH (toDecimal256(a, toUInt8(6)) + toDecimal256(b, toUInt8(6))) AS _chdf_w0 ` +
          `SELECT if(isNull(_chdf_w0), NULL, toDecimal128(ifNull(_chdf_w0, toDecimal256(0, toUInt8(6))), toUInt8(6))) AS v ` +
          `FROM (SELECT if(number % 16 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128(number % 100000, 6)) AS a, if(number % 17 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128((number % 99991) + 1, 6)) AS b FROM numbers_mt(${n})))`,
      },
      {
        id: "direct",
        sql: (n) =>
          `SELECT count(v), sum(toDecimal256(v, 6)) FROM (` +
          `SELECT if(isNull(toDecimal256(a, toUInt8(6)) + toDecimal256(b, toUInt8(6))), NULL, toDecimal128(ifNull(toDecimal256(a, toUInt8(6)) + toDecimal256(b, toUInt8(6)), toDecimal256(0, toUInt8(6))), toUInt8(6))) AS v ` +
          `FROM (SELECT if(number % 16 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128(number % 100000, 6)) AS a, if(number % 17 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128((number % 99991) + 1, 6)) AS b FROM numbers_mt(${n})))`,
      },
    ],
  },
  {
    name: "decimal_div_native",
    description: "Nullable Decimal(18,4) / Decimal(18,4) native 256-bit division checked back to Decimal128 (broughtBack / let1)",
    rowCounts: [10_000_000, 50_000_000],
    runs: 3,
    variants: [
      {
        id: "arrayMap",
        sql: (n) =>
          `SELECT count(v), sum(toDecimal256(v, 4)) FROM (` +
          `SELECT arrayMap(_chdf_x -> if(isNull(_chdf_x), NULL, toDecimal128(ifNull(_chdf_x, toDecimal256(0, toUInt8(5))), toUInt8(4))), [round((toDecimal256(a, toUInt8(5)) / nullIf(toDecimal256(b, toUInt8(4)), 0)), 4)])[1] AS v ` +
          `FROM (SELECT if(number % 16 = 0, CAST(NULL AS Nullable(Decimal(18, 4))), toDecimal64((number % 100000) + 1, 4)) AS a, if(number % 17 = 0, CAST(NULL AS Nullable(Decimal(18, 4))), toDecimal64(number % 97, 4)) AS b FROM numbers_mt(${n})))`,
      },
      {
        id: "with_alias",
        sql: (n) =>
          `SELECT count(v), sum(toDecimal256(v, 4)) FROM (` +
          `WITH round((toDecimal256(a, toUInt8(5)) / nullIf(toDecimal256(b, toUInt8(4)), 0)), 4) AS _chdf_w0 ` +
          `SELECT if(isNull(_chdf_w0), NULL, toDecimal128(ifNull(_chdf_w0, toDecimal256(0, toUInt8(5))), toUInt8(4))) AS v ` +
          `FROM (SELECT if(number % 16 = 0, CAST(NULL AS Nullable(Decimal(18, 4))), toDecimal64((number % 100000) + 1, 4)) AS a, if(number % 17 = 0, CAST(NULL AS Nullable(Decimal(18, 4))), toDecimal64(number % 97, 4)) AS b FROM numbers_mt(${n})))`,
      },
      {
        id: "direct",
        sql: (n) =>
          `SELECT count(v), sum(toDecimal256(v, 4)) FROM (` +
          `SELECT if(isNull(round((toDecimal256(a, toUInt8(5)) / nullIf(toDecimal256(b, toUInt8(4)), 0)), 4)), NULL, toDecimal128(ifNull(round((toDecimal256(a, toUInt8(5)) / nullIf(toDecimal256(b, toUInt8(4)), 0)), 4), toDecimal256(0, toUInt8(5))), toUInt8(4))) AS v ` +
          `FROM (SELECT if(number % 16 = 0, CAST(NULL AS Nullable(Decimal(18, 4))), toDecimal64((number % 100000) + 1, 4)) AS a, if(number % 17 = 0, CAST(NULL AS Nullable(Decimal(18, 4))), toDecimal64(number % 97, 4)) AS b FROM numbers_mt(${n})))`,
      },
    ],
  },
  {
    name: "decimal_div_wide",
    description: "Nullable Decimal(38,6) / Decimal(38,6) via divideDecimal (let2 on column leaves; software long division)",
    rowCounts: [2_000_000, 10_000_000],
    runs: 1,
    variants: [
      {
        id: "arrayMap",
        sql: (n) =>
          `SELECT count(v), sum(toDecimal256(v, 6)) FROM (` +
          `SELECT arrayMap((_chdf_x, _chdf_y) -> if(or(isNull(_chdf_x), isNull(_chdf_y), _chdf_y = 0), NULL, toDecimal128(round(divideDecimal(if(or(isNull(_chdf_x), isNull(_chdf_y), _chdf_y = 0), toDecimal128(0, toUInt8(6)), _chdf_x), if(or(isNull(_chdf_x), isNull(_chdf_y), _chdf_y = 0), toDecimal128(1, toUInt8(6)), _chdf_y), toUInt8(7)), 6), toUInt8(6))), [a], [b])[1] AS v ` +
          `FROM (SELECT if(number % 16 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128((number % 100000) + 1, 6)) AS a, if(number % 17 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128(number % 97, 6)) AS b FROM numbers_mt(${n})))`,
      },
      {
        id: "with_alias",
        sql: (n) =>
          `SELECT count(v), sum(toDecimal256(v, 6)) FROM (` +
          `WITH a AS _chdf_w0, b AS _chdf_w1 ` +
          `SELECT if(or(isNull(_chdf_w0), isNull(_chdf_w1), _chdf_w1 = 0), NULL, toDecimal128(round(divideDecimal(if(or(isNull(_chdf_w0), isNull(_chdf_w1), _chdf_w1 = 0), toDecimal128(0, toUInt8(6)), _chdf_w0), if(or(isNull(_chdf_w0), isNull(_chdf_w1), _chdf_w1 = 0), toDecimal128(1, toUInt8(6)), _chdf_w1), toUInt8(7)), 6), toUInt8(6))) AS v ` +
          `FROM (SELECT if(number % 16 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128((number % 100000) + 1, 6)) AS a, if(number % 17 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128(number % 97, 6)) AS b FROM numbers_mt(${n})))`,
      },
      {
        id: "direct",
        sql: (n) =>
          `SELECT count(v), sum(toDecimal256(v, 6)) FROM (` +
          `SELECT if(or(isNull(a), isNull(b), b = 0), NULL, toDecimal128(round(divideDecimal(if(or(isNull(a), isNull(b), b = 0), toDecimal128(0, toUInt8(6)), a), if(or(isNull(a), isNull(b), b = 0), toDecimal128(1, toUInt8(6)), b), toUInt8(7)), 6), toUInt8(6))) AS v ` +
          `FROM (SELECT if(number % 16 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128((number % 100000) + 1, 6)) AS a, if(number % 17 = 0, CAST(NULL AS Nullable(Decimal(38, 6))), toDecimal128(number % 97, 6)) AS b FROM numbers_mt(${n})))`,
      },
    ],
  },
  {
    name: "int_floordiv",
    description: "Signed Int64 floored division (whole / let2 on column leaves)",
    rowCounts: [10_000_000, 50_000_000],
    runs: 3,
    variants: [
      {
        id: "arrayMap",
        sql: (n) =>
          `SELECT count(v), sum(v) FROM (` +
          `SELECT arrayMap((_chdf_x, _chdf_y) -> toInt64(intDivOrNull(_chdf_x, _chdf_y) - (sign(moduloOrZero(_chdf_x, _chdf_y)) * sign(_chdf_y) < 0)), [a], [b])[1] AS v ` +
          `FROM (SELECT toInt64(number) - 5000000 AS a, toInt64((number % 19) - 9) AS b FROM numbers_mt(${n})))`,
      },
      {
        id: "with_alias",
        sql: (n) =>
          `SELECT count(v), sum(v) FROM (` +
          `WITH a AS _chdf_w0, b AS _chdf_w1 ` +
          `SELECT toInt64(intDivOrNull(_chdf_w0, _chdf_w1) - (sign(moduloOrZero(_chdf_w0, _chdf_w1)) * sign(_chdf_w1) < 0)) AS v ` +
          `FROM (SELECT toInt64(number) - 5000000 AS a, toInt64((number % 19) - 9) AS b FROM numbers_mt(${n})))`,
      },
      {
        id: "direct",
        sql: (n) =>
          `SELECT count(v), sum(v) FROM (` +
          `SELECT toInt64(intDivOrNull(a, b) - (sign(moduloOrZero(a, b)) * sign(b) < 0)) AS v ` +
          `FROM (SELECT toInt64(number) - 5000000 AS a, toInt64((number % 19) - 9) AS b FROM numbers_mt(${n})))`,
      },
    ],
  },
  {
    name: "float_key_norm",
    description: "Float64 group-key NaN/-0 normalization on compound expression (let1 vs WITH vs direct)",
    rowCounts: [10_000_000, 50_000_000],
    runs: 3,
    variants: [
      {
        id: "arrayMap",
        sql: (n) =>
          `SELECT count(), sum(k) FROM (` +
          `SELECT arrayMap(_chdf_x -> if(isNaN(_chdf_x), nan, _chdf_x + 0), [(f * 1.5 - 0.5)])[1] AS k ` +
          `FROM (SELECT if(number % 64 = 0, nan, if(number % 64 = 1, -0.0, toFloat64(number % 1024))) AS f FROM numbers_mt(${n})) ` +
          `GROUP BY k)`,
      },
      {
        id: "with_alias",
        sql: (n) =>
          `SELECT count(), sum(k) FROM (` +
          `WITH (f * 1.5 - 0.5) AS _chdf_w0 ` +
          `SELECT if(isNaN(_chdf_w0), nan, _chdf_w0 + 0) AS k ` +
          `FROM (SELECT if(number % 64 = 0, nan, if(number % 64 = 1, -0.0, toFloat64(number % 1024))) AS f FROM numbers_mt(${n})) ` +
          `GROUP BY k)`,
      },
      {
        id: "direct",
        sql: (n) =>
          `SELECT count(), sum(k) FROM (` +
          `SELECT if(isNaN(f * 1.5 - 0.5), nan, (f * 1.5 - 0.5) + 0) AS k ` +
          `FROM (SELECT if(number % 64 = 0, nan, if(number % 64 = 1, -0.0, toFloat64(number % 1024))) AS f FROM numbers_mt(${n})) ` +
          `GROUP BY k)`,
      },
    ],
  },
  {
    name: "float_nan_to_null",
    description: "Float64 nanToNull on compound expression (let1 vs WITH vs direct)",
    rowCounts: [10_000_000, 50_000_000],
    runs: 3,
    variants: [
      {
        id: "arrayMap",
        sql: (n) =>
          `SELECT count(v), sum(v) FROM (` +
          `SELECT arrayMap(_chdf_x -> if(isNaN(_chdf_x), NULL, toNullable(_chdf_x)), [(f * 1.5 - 0.5)])[1] AS v ` +
          `FROM (SELECT if(number % 32 = 0, nan, toFloat64(number % 10000)) AS f FROM numbers_mt(${n})))`,
      },
      {
        id: "with_alias",
        sql: (n) =>
          `SELECT count(v), sum(v) FROM (` +
          `WITH (f * 1.5 - 0.5) AS _chdf_w0 ` +
          `SELECT if(isNaN(_chdf_w0), NULL, toNullable(_chdf_w0)) AS v ` +
          `FROM (SELECT if(number % 32 = 0, nan, toFloat64(number % 10000)) AS f FROM numbers_mt(${n})))`,
      },
      {
        id: "direct",
        sql: (n) =>
          `SELECT count(v), sum(v) FROM (` +
          `SELECT if(isNaN(f * 1.5 - 0.5), NULL, toNullable(f * 1.5 - 0.5)) AS v ` +
          `FROM (SELECT if(number % 32 = 0, nan, toFloat64(number % 10000)) AS f FROM numbers_mt(${n})))`,
      },
    ],
  },
];

async function runQuery(baseUrl: string, sql: string, settings: Record<string, string>) {
  const u = new URL(baseUrl);
  u.searchParams.set("default_format", "TabSeparated");
  for (const [k, v] of Object.entries(settings)) u.searchParams.set(k, v);
  const res = await fetch(u, { method: "POST", body: sql });
  const text = (await res.text()).trim();
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${text}\nSQL: ${sql}`);
  const sumHdr = res.headers.get("x-clickhouse-summary");
  const sum = sumHdr ? (JSON.parse(sumHdr) as { elapsed_ns?: string; memory_usage?: string }) : {};
  return {
    answer: text,
    elapsedMs: Number(sum.elapsed_ns ?? "0") / 1e6,
    memoryMB: Number(sum.memory_usage ?? "0") / 1024 / 1024,
  };
}

const PROFILES: readonly { readonly name: string; readonly settings: Record<string, string> }[] = [
  { name: "default", settings: {} },
  { name: "jit_compile", settings: { min_count_to_compile_expression: "0" } },
];

const serverResults: Record<string, unknown> = {};

for (const s of servers) {
  const versionRes = await runQuery(s.url, "SELECT version()", {});
  console.log(`\n=== ${s.name} (ClickHouse ${versionRes.answer}) ===`);
  const profileOut: Record<string, unknown> = {};

  for (const prof of PROFILES) {
    const workloadOut: Record<string, unknown> = {};
    for (const w of WORKLOADS) {
      const sizeOut: Record<string, unknown> = {};
      for (const n of w.rowCounts) {
        const variantStats: Record<string, { readonly medianMs: number; readonly runsMs: readonly number[]; readonly memoryMB: number }> = {};
        let expectedAnswer: string | null = null;

        for (const v of w.variants) {
          const sql = v.sql(n);
          const times: number[] = [];
          let mem = 0;
          for (let r = 0; r <= w.runs; r++) {
            const reply = await runQuery(s.url, sql, prof.settings);
            if (expectedAnswer === null) expectedAnswer = reply.answer;
            else if (reply.answer !== expectedAnswer) {
              throw new Error(`Answer mismatch on ${s.name} ${w.name} ${n} ${v.id}: got ${reply.answer}, expected ${expectedAnswer}`);
            }
            if (r > 0) {
              times.push(round2(reply.elapsedMs));
              mem = Math.max(mem, reply.memoryMB);
            }
          }
          variantStats[v.id] = { medianMs: round2(median(times)), runsMs: times, memoryMB: round2(mem) };
        }

        const am = variantStats["arrayMap"]!.medianMs;
        const wa = variantStats["with_alias"]!.medianMs;
        const dr = variantStats["direct"]!.medianMs;
        const overheadVsWithPct = round2(((am - wa) / wa) * 100);
        const overheadVsDirectPct = round2(((am - dr) / dr) * 100);
        console.log(
          `[${prof.name}] ${w.name.padEnd(23)} ${(n / 1e6).toFixed(0).padStart(2)}M | arrayMap=${am.toFixed(1)}ms  with=${wa.toFixed(1)}ms (${overheadVsWithPct >= 0 ? "+" : ""}${overheadVsWithPct}%)  direct=${dr.toFixed(1)}ms (${overheadVsDirectPct >= 0 ? "+" : ""}${overheadVsDirectPct}%)`,
        );
        sizeOut[`rows_${n}`] = {
          answer: expectedAnswer,
          variants: variantStats,
          arrayMapVsWithPct: overheadVsWithPct,
          arrayMapVsDirectPct: overheadVsDirectPct,
        };
      }
      workloadOut[w.name] = { description: w.description, ...sizeOut };
    }
    profileOut[prof.name] = workloadOut;
  }

  serverResults[s.name] = {
    serverVersion: versionRes.answer,
    profiles: profileOut,
  };
}

const out = {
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
};

const outFile = only ? `results.${only}.json` : "results.json";
const outPath = resolve(import.meta.dirname, outFile);
writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`, "utf8");
console.log(`\nWrote ${outPath}`);
