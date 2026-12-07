// Experiment E4 (#15): Probe every setting chdf reads or sends under readonly = 0, 1, and 2
// on self-managed ClickHouse 26.8 LTS and latest (26.11), comparing `system.settings.readonly`
// against live HTTP parameter acceptance.
//
// Usage:
//   node experiments/E4/probe.ts --url http://127.0.0.1:28123 --name ch268
//   node experiments/E4/probe.ts --url http://127.0.0.1:28141 --name chnew
//
// Expects users `e4_ro0` (readonly=0), `e4_ro1` (readonly=1), and `e4_ro2` (readonly=2)
// with empty password (see `experiments/E4/users.xml`).

import { writeFileSync } from "node:fs";
import { cpus, hostname, platform, release, totalmem } from "node:os";
import { resolve } from "node:path";
import { PROBED_SETTINGS } from "../../src/probe.ts";

/** Extra HTTP query-string parameters / settings chdf sends or aliases beyond PROBED_SETTINGS. */
const EXTRA_PROBED: readonly string[] = [
  "http_wait_end_of_query",
  "send_progress_in_http_headers",
  "http_write_exception_in_output_format",
  "readonly",
];

/** Safe probe values for live HTTP test of each setting. */
const TEST_VALUE: Readonly<Record<string, string>> = {
  framing_output_format: "JSONEachPacketBase64",
  output_format_arrow_compression_method: "none",
  output_format_arrow_low_cardinality_as_dictionary: "1",
  enable_http_compression: "1",
  use_query_cache: "1",
  cancel_http_readonly_queries_on_client_close: "1",
  log_comment: "chdf:e4probe",
  wait_end_of_query: "1",
  http_wait_end_of_query: "1",
  join_use_nulls: "1",
  use_query_condition_cache: "1",
  use_skip_indexes_on_data_read: "1",
  send_progress_in_http_headers: "1",
  http_write_exception_in_output_format: "1",
  result_overflow_mode: "throw",
  read_overflow_mode: "throw",
  read_overflow_mode_leaf: "throw",
  timeout_overflow_mode: "throw",
  group_by_overflow_mode: "throw",
  sort_overflow_mode: "throw",
  join_overflow_mode: "throw",
  distinct_overflow_mode: "throw",
  set_overflow_mode: "throw",
  transfer_overflow_mode: "throw",
  max_result_rows: "100000",
  max_result_bytes: "100000000",
  max_rows_to_read: "100000",
  max_bytes_to_read: "100000000",
  max_rows_to_read_leaf: "100000",
  max_bytes_to_read_leaf: "100000000",
  max_execution_time: "30",
  max_rows_to_group_by: "100000",
  max_bytes_before_external_group_by: "100000000",
  max_rows_to_sort: "100000",
  max_bytes_to_sort: "100000000",
  max_rows_in_join: "100000",
  max_bytes_in_join: "100000000",
  max_rows_in_distinct: "100000",
  max_bytes_in_distinct: "100000000",
  max_rows_in_set: "100000",
  max_bytes_in_set: "100000000",
  max_rows_to_transfer: "100000",
  max_bytes_to_transfer: "100000000",
};

const ALL_SETTINGS = [...new Set([...PROBED_SETTINGS, ...EXTRA_PROBED])].sort();

interface HttpReply {
  readonly status: number;
  readonly code: number | null;
  readonly text: string;
}

async function query(baseUrl: string, user: string, sql: string, params: Record<string, string> = {}): Promise<HttpReply> {
  const u = new URL(baseUrl);
  if (!("query_id" in params)) u.searchParams.set("query_id", `e4-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const auth = `Basic ${Buffer.from(`${user}:`).toString("base64")}`;
  const res = await fetch(u, { method: "POST", body: sql, headers: { Authorization: auth }, redirect: "manual" });
  const text = (await res.text()).trim();
  const codeMatch = /Code:\s*(\d+)/.exec(text);
  return { status: res.status, code: codeMatch ? Number(codeMatch[1]) : null, text };
}

function arg(flag: string): string {
  const i = process.argv.indexOf(flag);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`Missing ${flag}`);
  return process.argv[i + 1]!;
}

function optArg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : undefined;
}

const baseUrl = arg("--url");
const name = arg("--name");
const singleUser = optArg("--user");
const probeUser = singleUser ?? "e4_ro0";

const versionReply = await query(baseUrl, probeUser, "SELECT version()");
if (versionReply.status !== 200) throw new Error(`Failed version probe: ${versionReply.text}`);
const serverVersion = versionReply.text;

const users: readonly { readonly level: number; readonly user: string }[] = singleUser
  ? [
      {
        level: Number((await query(baseUrl, singleUser, "SELECT value FROM system.settings WHERE name = 'readonly'")).text || "1"),
        user: singleUser,
      },
    ]
  : [
      { level: 0, user: "e4_ro0" },
      { level: 1, user: "e4_ro1" },
      { level: 2, user: "e4_ro2" },
    ];

const profiles: Record<string, unknown> = {};

for (const { level, user } of users) {
  const inList = ALL_SETTINGS.map((s) => `'${s}'`).join(", ");
  const sysReply = await query(
    baseUrl,
    user,
    `SELECT name, value, toUInt8(readonly) AS ro FROM system.settings WHERE name IN (${inList}) ORDER BY name FORMAT JSONEachRow`,
  );
  if (sysReply.status !== 200) throw new Error(`system.settings failed for ${user}: ${sysReply.text}`);
  const sysMap = new Map<string, { value: string; ro: number }>();
  for (const line of sysReply.text.split("\n").filter(Boolean)) {
    const row = JSON.parse(line) as { name: string; value: string; ro: number };
    sysMap.set(row.name, { value: row.value, ro: row.ro });
  }

  const perSetting: Record<
    string,
    {
      readonly inSystemSettings: boolean;
      readonly defaultValue: string | null;
      readonly systemReadonlyFlag: number | null;
      readonly urlAccepted: boolean;
      readonly urlErrorCode: number | null;
      readonly sqlAccepted: boolean;
      readonly sqlErrorCode: number | null;
    }
  > = {};

  const mutateVal = (setting: string, current: string | null): string => {
    const base = TEST_VALUE[setting] ?? "1";
    if (current === null || current !== base) return base;
    if (base === "1") return "0";
    if (base === "0") return "1";
    if (base === "throw") return "break";
    return `${base}_alt`;
  };

  for (const setting of ALL_SETTINGS) {
    if (setting === "readonly") continue;
    const meta = sysMap.get(setting);
    const val = mutateVal(setting, meta?.value ?? null);
    const urlRes = await query(baseUrl, user, "SELECT 1", { [setting]: val });
    const sqlVal = /^\d+$/.test(val) ? val : `'${val}'`;
    const sqlRes = await query(baseUrl, user, `SELECT 1 SETTINGS ${setting} = ${sqlVal}`);
    perSetting[setting] = {
      inSystemSettings: meta !== undefined,
      defaultValue: meta?.value ?? null,
      systemReadonlyFlag: meta?.ro ?? null,
      urlAccepted: urlRes.status === 200,
      urlErrorCode: urlRes.status === 200 ? null : urlRes.code ?? urlRes.status,
      sqlAccepted: sqlRes.status === 200,
      sqlErrorCode: sqlRes.status === 200 ? null : sqlRes.code ?? sqlRes.status,
    };
  }

  // Also test query_id, typed query parameters, EXPLAIN ESTIMATE, DDL, KILL QUERY, scalar-subquery context reset, and multi-block buffering.
  const queryIdRes = await query(baseUrl, user, "SELECT 1", { query_id: `e4-ro${level}-${Date.now()}` });
  const paramRes = await query(baseUrl, user, "SELECT {x:Int32}", { param_x: "42" });
  const explainRes = await query(baseUrl, user, "EXPLAIN ESTIMATE SELECT count() FROM system.one");
  const ddlRes = await query(baseUrl, user, "CREATE TABLE IF NOT EXISTS _e4_should_fail (x UInt8) ENGINE = Memory");
  if (ddlRes.status === 200 && !singleUser) await query(baseUrl, "e4_ro0", "DROP TABLE IF EXISTS _e4_should_fail");
  const killRes = await query(baseUrl, user, "KILL QUERY WHERE query_id = 'e4-nonexistent-probe' SYNC");
  const subqRes = await query(
    baseUrl,
    user,
    "SELECT (SELECT value FROM system.settings WHERE name = 'max_result_rows') AS subq_rows, (SELECT value FROM system.settings WHERE name = 'max_result_bytes') AS subq_bytes FORMAT JSONEachRow",
  );
  const topRes = await query(
    baseUrl,
    user,
    "SELECT groupArray((name, value)) AS vals FROM system.settings WHERE name IN ('max_result_rows', 'max_result_bytes') FORMAT JSONEachRow",
  );

  const buffering: Record<string, { readonly status: number; readonly summaryResultRows: string | null; readonly errorCode: number | null }> = {};
  for (const [label, extra] of [
    ["unbuffered", {}],
    ["wait_end_of_query=1", { wait_end_of_query: "1" }],
    ["http_wait_end_of_query=1", { http_wait_end_of_query: "1" }],
  ] as const) {
    const u = new URL(baseUrl);
    u.searchParams.set("query_id", `e4-buf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
    u.searchParams.set("default_format", "RowBinaryWithNamesAndTypes");
    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
    const auth = `Basic ${Buffer.from(`${user}:`).toString("base64")}`;
    const res = await fetch(u, {
      method: "POST",
      body: "SELECT toString(number) || repeat('a', 64) AS s FROM numbers(500000)",
      headers: { Authorization: auth },
      redirect: "manual",
    });
    const sumHdr = res.headers.get("x-clickhouse-summary");
    const excHdr = res.headers.get("x-clickhouse-exception-code");
    await res.arrayBuffer();
    buffering[label] = {
      status: res.status,
      summaryResultRows: sumHdr ? (JSON.parse(sumHdr) as { result_rows?: string }).result_rows ?? null : null,
      errorCode: excHdr ? Number(excHdr) : null,
    };
  }

  profiles[`readonly=${level}`] = {
    user,
    queryIdAccepted: queryIdRes.status === 200,
    queryParamAccepted: paramRes.status === 200,
    explainEstimateAccepted: explainRes.status === 200,
    ddlAllowed: ddlRes.status === 200,
    ddlErrorCode: ddlRes.status === 200 ? null : ddlRes.code ?? ddlRes.status,
    killQueryErrorCode: killRes.status === 200 ? null : killRes.code ?? killRes.status,
    scalarSubqueryResultLimits: subqRes.status === 200 ? JSON.parse(subqRes.text) : subqRes.text,
    topLevelResultLimits: topRes.status === 200 ? Object.fromEntries((JSON.parse(topRes.text) as { vals: [string, string][] }).vals) : topRes.text,
    buffering500kRows: buffering,
    settings: perSetting,
  };
}

const out = {
  measuredAt: new Date().toISOString(),
  serverName: name,
  serverVersion,
  machine: {
    platform: `${platform()} ${release()}`,
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memoryGB: Math.round(totalmem() / 1024 ** 3),
    node: process.version,
    host: hostname(),
  },
  profiles,
};

const outPath = resolve(import.meta.dirname, `results.${name}.json`);
writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`, "utf8");
console.log(`Wrote ${outPath} (ClickHouse ${serverVersion})`);
