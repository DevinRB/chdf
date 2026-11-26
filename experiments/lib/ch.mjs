// What the server-behaviour experiments share: one way to ask a ClickHouse server over HTTP,
// one way to read back what the server says a query read, and the machine line for a README.
//
// Experiment code. Nothing in src/ imports it, and it depends on nothing but Node.
//
//   EXP_BASELINE_URL   the baseline server, default http://127.0.0.1:28123
//   EXP_NEWEST_URL     the newest server,   default http://127.0.0.1:28124
//
// Start them as the nightly workflow does (.github/workflows/nightly.yml):
//   docker run -d --name exp-ch263 -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28123:8123 clickhouse/clickhouse-server:26.3
//   docker run -d --name exp-chnew -e CLICKHOUSE_SKIP_USER_SETUP=1 -p 28124:8123 clickhouse/clickhouse-server:latest

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { cpus, totalmem, release } from "node:os";
import { dirname } from "node:path";

export const SERVERS = [
  { id: "baseline", url: process.env.EXP_BASELINE_URL ?? "http://127.0.0.1:28123" },
  { id: "newest", url: process.env.EXP_NEWEST_URL ?? "http://127.0.0.1:28124" },
];

let serial = 0;
/** A query id no other run has used. */
export const newId = (tag) => `exp-${tag}-${process.pid}-${Date.now().toString(36)}-${++serial}`;

/**
 * One statement as a POST: SQL in the body; settings, `param_*` and `query_id` in the URL.
 * Never throws on a server error: the answer says what happened.
 * @returns {Promise<{ ok: boolean, status: number, code: number | null, text: string, error: string | null, summary: Record<string, string> | null }>}
 */
export async function ask(server, sql, { settings = {}, params = {}, user, password = "", queryId, format = "TabSeparatedWithNames" } = {}) {
  const query = [["wait_end_of_query", "1"]];
  if (format) query.push(["default_format", format]);
  if (queryId) query.push(["query_id", queryId]);
  for (const [k, v] of Object.entries(settings)) query.push([k, String(v)]);
  for (const [k, v] of Object.entries(params)) query.push([`param_${k}`, String(v)]);
  const headers = { "content-type": "text/plain; charset=utf-8" };
  if (user) {
    headers["x-clickhouse-user"] = user;
    headers["x-clickhouse-key"] = password;
  }
  const response = await fetch(`${server.url}/?${query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`, { method: "POST", headers, body: sql });
  const text = await response.text();
  const header = response.headers.get("x-clickhouse-exception-code");
  const inBody = /^Code: (\d+)\./.exec(text);
  const code = header ? Number(header) : response.status !== 200 && inBody ? Number(inBody[1]) : null;
  const ok = response.status === 200 && code === null;
  let summary = null;
  try {
    summary = JSON.parse(response.headers.get("x-clickhouse-summary") ?? "null");
  } catch {
    /* not every answer has one */
  }
  return { ok, status: response.status, code, text, error: ok ? null : firstLine(text), summary };
}

/** An exception without its stack and without the version stamp, so two servers' messages compare. */
export const firstLine = (text) =>
  text
    .trim()
    .split("\n")[0]
    .replace(/\s*\(version [^)]*\)\s*$/, "")
    .replace(/^Code: \d+\. DB::Exception: /, "")
    .slice(0, 400);

/** A statement that must succeed. Returns the body. */
export async function run(server, sql, options) {
  const answer = await ask(server, sql, options);
  if (!answer.ok) throw new Error(`${server.id}: ${answer.error}\n  in: ${sql.slice(0, 300)}`);
  return answer.text;
}

/** A result as rows of text cells, keyed by column name. Cells are as TabSeparated escapes them. */
export async function rows(server, sql, options) {
  const [header, ...lines] = (await run(server, sql, options)).replace(/\n$/, "").split("\n");
  if (!header) return [];
  const names = header.split("\t");
  return lines.map((line) => Object.fromEntries(line.split("\t").map((cell, i) => [names[i], cell])));
}

/** A result as rows of exact values: FORMAT JSON, so no text escaping stands between the server and a comparison. 64-bit integers arrive as strings. */
export async function json(server, sql, options) {
  return JSON.parse(await run(server, sql, { ...options, format: "JSON" })).data;
}

export const version = async (server) => (await run(server, "SELECT version()", { format: "TabSeparated" })).trim();

/** Whether the server has a setting of this name. Asked of the server, not of the documentation. */
export const hasSetting = async (server, name) => (await rows(server, `SELECT name FROM system.settings WHERE name = '${name}'`)).length === 1;

const LOG_COLUMNS = `read_rows, read_bytes, result_rows,
  ProfileEvents['SelectedRows'] AS selected_rows, ProfileEvents['SelectedParts'] AS selected_parts,
  ProfileEvents['SelectedMarks'] AS selected_marks, ProfileEvents['SelectedRanges'] AS selected_ranges`;

/**
 * Runs a query under a query id of its own, then reads what the server logged for it.
 * `log` is null when the query failed, and then `error` and `code` say why.
 * Numbers come from system.query_log (type QueryFinish) after SYSTEM FLUSH LOGS, not from the HTTP summary.
 */
export async function measured(server, sql, options = {}) {
  const queryId = newId(options.tag ?? "q");
  const answer = await ask(server, sql, { ...options, queryId });
  if (!answer.ok) return { ok: false, code: answer.code, error: answer.error, log: null, text: answer.text };
  await run(server, "SYSTEM FLUSH LOGS");
  const found = await rows(server, `SELECT ${LOG_COLUMNS} FROM system.query_log WHERE query_id = '${queryId}' AND type = 'QueryFinish' AND event_date >= yesterday()`);
  if (found.length !== 1) throw new Error(`${server.id}: ${found.length} query_log rows for ${queryId}`);
  const log = Object.fromEntries(Object.entries(found[0]).map(([k, v]) => [k, Number(v)]));
  return { ok: true, code: null, error: null, log, text: answer.text };
}

/** The machine, for a README: model, cores, memory, kernel. */
export function machine() {
  let model = cpus()[0]?.model ?? "unknown";
  try {
    model = /model name\s*:\s*(.+)/.exec(readFileSync("/proc/cpuinfo", "utf8"))?.[1] ?? model;
  } catch {
    /* not Linux */
  }
  return { cpu: model, cores: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30), kernel: release(), node: process.version };
}

export function save(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 1) + "\n");
}

/** A Markdown table from rows of cells. `align` is l or r per column. */
export function table(head, body, align = []) {
  const line = (cells) => `| ${cells.join(" | ")} |`;
  return [line(head), line(head.map((_, i) => (align[i] === "r" ? "--:" : ":--"))), ...body.map(line)].join("\n");
}

/** 1234567 as "1 234 567". */
export const n = (value) => (value === null || value === undefined ? "—" : String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " "));
