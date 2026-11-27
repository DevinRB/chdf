// The two public example-data services of ClickHouse, and one way to ask them.
//
//   play    https://play.clickhouse.com               user explorer   the newest release, readonly = 1
//   cloud   https://sql-clickhouse.clickhouse.com     user demo       ClickHouse Cloud (SharedMergeTree), readonly = 0 under constraints
//
// Both take an empty password, and both are shared. Every statement here is a constant, an EXPLAIN, a read
// of metadata, or a bounded read, and nothing is created on either.
//
// Each has a quota by the hour and by the address a request comes from (`SELECT * FROM system.quota_usage`):
// play allows 3 000 statements, the Cloud service 60. So the Cloud service is asked as little as will answer
// the question: probes travel many to a statement (`batch`), and a section says how many statements it sends
// (`sent`). run.mjs and chdf.ts together send it more than 60, so they are run in two different hours: see the README.
//
// Behind a proxy, Node's fetch needs NODE_USE_ENV_PROXY=1.

import { ask as post } from "../lib/ch.mjs";

/** `E12_ONLY=play` asks one of them, to try a change without spending the other's quota. */
export const HOSTED = [
  { id: "play", url: process.env.E12_PLAY_URL ?? "https://play.clickhouse.com", user: "explorer", hourly: 3000 },
  { id: "cloud", url: process.env.E12_CLOUD_URL ?? "https://sql-clickhouse.clickhouse.com", user: "demo", hourly: 60 },
].filter((server) => !process.env.E12_ONLY || server.id === process.env.E12_ONLY);

/** Statements sent so far, by server: what a run costs of each quota. */
export const sent = { play: 0, cloud: 0 };

/**
 * One statement, as the server's own user. Never throws on a server error. A request whose pooled connection
 * was closed under it is sent once more: every statement here only reads.
 */
export async function ask(server, sql, options = {}) {
  sent[server.id]++;
  try {
    return await post(server, sql, { ...options, user: server.user });
  } catch {
    sent[server.id]++;
    return post(server, sql, { ...options, user: server.user });
  }
}

const UNESCAPED = { "\\": "\\", t: "\t", n: "\n", r: "\r", 0: "\0", "'": "'", b: "\b", f: "\f" };
/** One cell of a tab-separated answer, as the value it stands for: NULL is \N, and a quote or a backslash is escaped. */
const unescape = (cell) => (cell === "\\N" ? null : cell.replace(/\\([\\tnr0'bf])/g, (_, c) => UNESCAPED[c]));

/** A TabSeparatedWithNames answer as rows of text cells. */
export function rowsOf(text) {
  const [header, ...lines] = text.replace(/\n$/, "").split("\n");
  if (!header) return [];
  const names = header.split("\t");
  return lines.map((line) => Object.fromEntries(line.split("\t").map((cell, i) => [names[i], unescape(cell)])));
}

/** What a probe gave on one server: its rows, or the server's code and message. */
export async function answer(server, sql, options = {}) {
  const got = await ask(server, sql, options);
  return got.ok ? { rows: rowsOf(got.text) } : { code: got.code, error: got.error };
}

/**
 * Many probes in one statement: each is a subquery whose row is written as `name=value` pairs (TSKV), and
 * the statement is their UNION ALL. A parameter is renamed after its probe, since two probes may use one name
 * for two types. Returns the answers by probe id, or null when the statement as a whole was refused, which
 * one failing probe is enough for: the caller then asks them one by one.
 */
export async function batch(server, probes) {
  const params = {};
  const parts = probes.map((probe, i) => {
    const sql = probe.sql.replace(/\{([A-Za-z_][A-Za-z0-9_]*):/g, (_, name) => `{b${i}_${name}:`);
    for (const [name, value] of Object.entries(probe.params ?? {})) params[`b${i}_${name}`] = value;
    return `SELECT ${i} AS probe, formatRowNoNewline('TSKV', *) AS answer FROM (${sql})`;
  });
  const got = await ask(server, parts.join("\nUNION ALL\n"), { params });
  if (!got.ok) return null;
  const answers = Object.fromEntries(probes.map((probe) => [probe.id, { rows: [] }]));
  for (const row of rowsOf(got.text)) {
    const pairs = row.answer.split("\t").map((pair) => [pair.slice(0, pair.indexOf("=")), unescape(pair.slice(pair.indexOf("=") + 1))]);
    answers[probes[Number(row.probe)].id].rows.push(Object.fromEntries(pairs));
  }
  return answers;
}

/** What the primary key selected, from `EXPLAIN indexes = 1`: the condition, and parts and granules as selected/all. */
export function keyUse(explain) {
  const at = explain.indexOf("PrimaryKey");
  if (at < 0) return { condition: /ReadFromMergeTree/.test(explain) ? "no index step: the filter is a constant" : "no table read", parts: null, granules: null };
  const part = explain.slice(at);
  return { condition: /Condition: (.*)/.exec(part)?.[1] ?? null, parts: /Parts: (\S+)/.exec(part)?.[1] ?? null, granules: /Granules: (\S+)/.exec(part)?.[1] ?? null };
}
