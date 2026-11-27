// E12: what the two hosted services answer. Read-only, and light: constants, EXPLAIN, metadata, a few bounded reads.
//
//   NODE_USE_ENV_PROXY=1 node experiments/E12/run.mjs      servers, semantics, settings, data, floats
//   NODE_USE_ENV_PROXY=1 node experiments/E12/run.mjs flags                               in another hour
//   NODE_USE_ENV_PROXY=1 node experiments/E12/run.mjs named                               one statement to each service
//
// The Cloud service allows 60 statements an hour from one address, and the two commands above together send it
// more than that. Each section prints what it sent. Each writes results/<section>.json, and report.mjs makes
// the tables. The sections that need chdf's own code (the pull, the embedded engine) are in chdf.ts.

import { save } from "../lib/ch.mjs";
import { HOSTED, answer, ask, batch, keyUse, rowsOf, sent } from "./hosted.mjs";
import { PROBES } from "./probes.mjs";

const out = (name) => new URL(`./results/${name}.json`, import.meta.url).pathname;
const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const one = async (server, sql, options) => (await answer(server, sql, options)).rows?.[0] ?? null;
const lean = (server) => server.hourly < 1000;
const NOT_SYSTEM = "database NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')";

// ---- the servers ---------------------------------------------------------------------------------------------

async function servers() {
  const found = {};
  for (const server of HOSTED) {
    // One statement, sent with enable_analyzer = 0 in the URL: the last column says what the server made of that.
    found[server.id] = {
      url: server.url,
      user: server.user,
      ...(await one(
        server,
        `SELECT version() AS version, timezone() AS timezone, getSetting('readonly') AS readonly, getSetting('compatibility') AS compatibility, getSetting('cloud_mode') AS cloud_mode,
           getSetting('max_rows_to_read') AS max_rows_to_read, getSetting('read_overflow_mode') AS read_overflow_mode, getSetting('max_result_rows') AS max_result_rows, getSetting('max_execution_time') AS max_execution_time,
           (SELECT count() FROM system.tables WHERE ${NOT_SYSTEM}) AS tables,
           (SELECT uniqExact(database) FROM system.tables WHERE ${NOT_SYSTEM}) AS databases,
           (SELECT countIf(engine LIKE 'Shared%') FROM system.tables WHERE ${NOT_SYSTEM}) AS shared_engine_tables,
           (SELECT countIf(engine LIKE 'Replicated%') FROM system.tables WHERE ${NOT_SYSTEM}) AS replicated_engine_tables,
           (SELECT toString(sum(total_rows)) FROM system.tables WHERE ${NOT_SYSTEM}) AS rows,
           (SELECT toString(max(total_rows)) FROM system.tables WHERE ${NOT_SYSTEM}) AS largest_table_rows,
           (SELECT count() FROM system.columns WHERE ${NOT_SYSTEM}) AS columns,
           (SELECT uniqExact(type) FROM system.columns WHERE ${NOT_SYSTEM}) AS distinct_types,
           (SELECT max(max_queries) FROM system.quota_usage) AS quota_statements_an_hour,
           (SELECT is_obsolete FROM system.settings WHERE name = 'enable_analyzer') AS analyzer_setting_is_obsolete,
           (SELECT substring(description, 1, 62) FROM system.settings WHERE name = 'enable_analyzer') AS analyzer_setting_says,
           getSetting('enable_analyzer') AS analyzer_after_asking_for_0`,
        { settings: { enable_analyzer: 0 } },
      )),
    };
  }
  save(out("servers"), { ranAt: stamp(), servers: found });
}

// ---- the probes ----------------------------------------------------------------------------------------------

async function semantics() {
  const answers = Object.fromEntries(PROBES.map((probe) => [probe.id, {}]));
  for (const server of HOSTED) {
    const alone = PROBES.filter((probe) => probe.raises || probe.sets || probe.alone);
    const together = PROBES.filter((probe) => !probe.raises && !probe.sets && !probe.alone);
    for (let at = 0; at < together.length; at += 20) {
      const group = together.slice(at, at + 20);
      const got = await batch(server, group);
      // A batch is refused whole when one probe in it is: then each is asked alone, so the one that failed is seen.
      for (const probe of group) answers[probe.id][server.id] = got ? got[probe.id] : await answer(server, probe.sql, { params: probe.params ?? {} });
    }
    for (const probe of alone) {
      if (probe.sets && server.id === "play") continue; // readonly = 1: a setting cannot be changed
      answers[probe.id][server.id] = await answer(server, probe.sql, { params: probe.params ?? {} });
    }
  }
  save(out("semantics"), { ranAt: stamp(), probes: PROBES.map((probe) => ({ id: probe.id, issue: probe.issue, row: probe.row, title: probe.title, sql: probe.sql, params: probe.params ?? {}, raises: probe.raises === true, answers: answers[probe.id] })) });
}

// ---- presence flags (#125 row 1, O-23) ------------------------------------------------------------------
//
// The same currency-pair table is on both services: 11.58 billion rows, ordered by (base, quote, datetime),
// and nobody writes to it, so two statements see the same parts. Nothing is read: EXPLAIN indexes = 1 says
// what the primary key would select. An EXPLAIN cannot stand in a subquery for these identities (it needs
// CREATE TEMPORARY TABLE), so each form is a statement of its own.

const FOREX = { play: "blogs.forex", cloud: "forex.forex_v2" };
const [FA, FB] = ["{_chdf_set_a:UInt8}", "{_chdf_set_b:UInt8}"];
const SET_A = { _chdf_set_a: 1, a: "EUR" };
const NO_A = { _chdf_set_a: 0, a: "" };
const FORMS = [
  // The specialised queries: what a compiler would write if it knew which parameters were given.
  { id: "specialised: base = a", where: "base = {a:String}", params: { a: "EUR" } },
  { id: "specialised: base = b", where: "base = {b:String}", params: { b: "GBP" } },
  { id: "specialised: base = a OR base = b", where: "(base = {a:String} OR base = {b:String})", params: { a: "EUR", b: "GBP" } },
  { id: "specialised: quote = b", where: "quote = {b:String}", params: { b: "USD" } },
  { id: "specialised: base = a AND quote = b", where: "(base = {a:String} AND quote = {b:String})", params: { a: "EUR", b: "USD" } },
  // The two forms of spec §10.
  { id: "beside an and, set", where: `(${FA} = 0 OR base = {a:String})`, params: SET_A, like: "specialised: base = a" },
  { id: "beside an and, omitted", where: `(${FA} = 0 OR base = {a:String})`, params: NO_A, like: "everything" },
  { id: "beside an or, set", where: `(${FA} = 1 AND base = {a:String})`, params: SET_A, like: "specialised: base = a" },
  { id: "beside an or, omitted", where: `(${FA} = 1 AND base = {a:String})`, params: NO_A, like: "nothing" },
  // The control: the conditional form decision 0018 set aside. It gives the right rows and the key gets nothing.
  { id: "control: if(flag = 1, criterion, true)", where: `if(${FA} = 1, base = {a:String}, true)`, params: SET_A },
  // The guard on the flags alone, before an or whose every operand may go (decision 0031, point 5).
  ...[[1, 1, "specialised: base = a OR base = b"], [1, 0, "specialised: base = a"], [0, 1, "specialised: base = b"], [0, 0, "everything"]].map(([a, b, like]) => ({
    id: `guard before an or (${a}, ${b})`,
    where: `((${FA} = 0 AND ${FB} = 0) OR ((${FA} = 1 AND base = {a:String}) OR (${FB} = 1 AND base = {b:String})))`,
    params: { _chdf_set_a: a, a: a ? "EUR" : "", _chdf_set_b: b, b: b ? "GBP" : "" },
    like,
  })),
  // And its mirror, before an and whose every operand may go.
  ...[[1, 1, "specialised: base = a AND quote = b"], [1, 0, "specialised: base = a"], [0, 1, "specialised: quote = b"], [0, 0, "nothing"]].map(([a, b, like]) => ({
    id: `guard before an and (${a}, ${b})`,
    where: `((${FA} = 1 OR ${FB} = 1) AND ((${FA} = 0 OR base = {a:String}) AND (${FB} = 0 OR quote = {b:String})))`,
    params: { _chdf_set_a: a, a: a ? "EUR" : "", _chdf_set_b: b, b: b ? "USD" : "" },
    like,
  })),
];

// The key of the forex tables is a LowCardinality(String). On play one more table is asked, whose key is a plain
// String, with three forms: the conditional form gives the key its condition there, and not on the LowCardinality key.
const STRING_KEY = { play: { table: "default.dns", sum: "length(domain)", column: "domain", value: "clickhouse.com." } };

async function flags() {
  const found = {};
  for (const server of HOSTED) {
    const table = FOREX[server.id];
    const shape = await one(server, `SELECT engine, toString(total_rows) AS rows, sorting_key FROM system.tables WHERE concat(database, '.', name) = '${table}'`);
    const forms = [];
    for (const form of FORMS) {
      const got = await ask(server, `EXPLAIN indexes = 1 SELECT sum(bid) FROM ${table} WHERE ${form.where}`, { params: form.params, format: "TabSeparatedRaw" });
      forms.push({ id: form.id, where: form.where, params: form.params, like: form.like ?? null, ...(got.ok ? keyUse(got.text) : { code: got.code, error: got.error }) });
    }
    // An unset substitution is refused even when its flag says the criterion is omitted.
    const unset = await ask(server, `EXPLAIN indexes = 1 SELECT sum(bid) FROM ${table} WHERE (${FA} = 0 OR base = {a:String})`, { params: { _chdf_set_a: 0 } });
    found[server.id] = { table, ...shape, forms, unsetSubstitution: unset.ok ? "accepted" : { code: unset.code, error: unset.error } };
    const other = STRING_KEY[server.id];
    if (!other) continue;
    const plain = [];
    for (const [id, where] of [["specialised", `${other.column} = {a:String}`], ["beside an and, set", `(${FA} = 0 OR ${other.column} = {a:String})`], ["control: if(flag = 1, criterion, true)", `if(${FA} = 1, ${other.column} = {a:String}, true)`]]) {
      const got = await ask(server, `EXPLAIN indexes = 1 SELECT sum(${other.sum}) FROM ${other.table} WHERE ${where}`, { params: { _chdf_set_a: 1, a: other.value }, format: "TabSeparatedRaw" });
      plain.push({ id, where, ...(got.ok ? keyUse(got.text) : { code: got.code, error: got.error }) });
    }
    found[server.id].stringKey = { table: other.table, key: `${other.column} String`, forms: plain };
  }
  save(out("flags"), { ranAt: stamp(), servers: found });
}

// ---- what each identity may change, and what a browser may read (#15, #21) --------------------------------

const SETTINGS = [
  // What the transport would like to set (spec §9.1 to §9.5).
  "enable_http_compression", "output_format_arrow_compression_method", "output_format_arrow_low_cardinality_as_dictionary", "cancel_http_readonly_queries_on_client_close",
  "log_comment", "use_query_cache", "send_progress_in_http_headers", "http_write_exception_in_output_format",
  "max_result_rows", "result_overflow_mode", "max_rows_to_read", "read_overflow_mode", "max_execution_time", "timeout_overflow_mode",
  "max_rows_to_group_by", "group_by_overflow_mode", "max_rows_to_sort", "sort_overflow_mode", "max_rows_in_join", "join_overflow_mode",
  "max_rows_in_distinct", "distinct_overflow_mode", "max_rows_in_set", "set_overflow_mode", "max_rows_to_transfer", "transfer_overflow_mode",
  // What can change an answer: the settings matrix of L9, and what this run met.
  "aggregate_functions_null_for_empty", "join_use_nulls", "prefer_column_name_to_alias", "sql_compatible_division_for_integers", "enable_analyzer", "transform_null_in",
  "session_timezone", "date_time_input_format", "optimize_min_equality_disjunction_chain_length", "decimal_check_overflow", "cast_keep_nullable",
  "validate_enum_literals_in_operators", "enable_nullable_tuple_type", "precise_float_parsing", "compatibility", "readonly",
];
/** On a service with a small quota only these are tried; for the rest `system.settings.readonly` is the answer. */
const TRIED_WHERE_LEAN = ["max_result_rows", "read_overflow_mode", "use_query_cache", "join_use_nulls"];
const WORDS = { output_format_arrow_compression_method: ["none", "lz4_frame"], session_timezone: ["Asia/Tokyo", "UTC"], date_time_input_format: ["basic", "best_effort"], log_comment: ["chdf", "x"], compatibility: ["24.8", "25.5"] };
/** A value other than the one the setting has: asking for the value it already has is accepted under every readonly level, and shows nothing. */
function another(name, current) {
  if (WORDS[name]) return WORDS[name].find((word) => word !== current);
  if (name.endsWith("_overflow_mode")) return current === "throw" ? "break" : "throw";
  if (current === "0") return "1";
  if (current === "1") return "0";
  return /^\d+$/.test(current) ? String(Math.floor(Number(current) / 2)) : "1";
}

async function settings() {
  const found = {};
  for (const server of HOSTED) {
    const known = new Map(rowsOf((await ask(server, `SELECT name, value, changed, readonly, min, max, is_obsolete, (SELECT countIf(readonly = 0) FROM system.settings) AS changeable, (SELECT count() FROM system.settings) AS of_all FROM system.settings WHERE name IN (${SETTINGS.map((name) => `'${name}'`).join(", ")})`)).text).map((row) => [row.name, row]));
    const hosts = new Set();
    const rows = [];
    for (const name of SETTINGS) {
      const has = known.get(name);
      if (!has) rows.push({ name, value: null, result: "no such setting" });
      else if (lean(server) && !TRIED_WHERE_LEAN.includes(name)) rows.push({ name, value: has.value, max: has.max, readonly: has.readonly, is_obsolete: has.is_obsolete, result: has.readonly === "0" ? "may change (not tried)" : "may not (not tried)" });
      else {
        const asked = another(name, has.value);
        const tried = await ask(server, "SELECT hostName() AS host", { settings: { [name]: asked }, format: "TabSeparated" });
        if (tried.ok) hosts.add(tried.text.trim());
        // Accepted and unchanged is what an obsolete setting does: the server takes the request and ignores it.
        rows.push({ name, value: has.value, max: has.max, readonly: has.readonly, is_obsolete: has.is_obsolete, asked, result: !tried.ok ? `refused ${tried.code}` : has.is_obsolete === "1" ? "accepted and ignored" : "accepted" });
      }
    }
    // A request of its own, on a connection of its own: what a page of another origin would send, and what comes back.
    const response = async (body, headers = {}, query = "") => {
      sent[server.id]++;
      const got = await fetch(`${server.url}/?default_format=TabSeparated&wait_end_of_query=1${query}`, { method: "POST", headers: { origin: "https://example.org", connection: "close", ...headers }, body });
      return { status: got.status, headers: Object.fromEntries([...got.headers].filter(([name]) => /^(x-clickhouse|access-control|content-encoding)/.test(name)).map(([name, value]) => [name, /query-id|exception-tag|summary/.test(name) ? "(present)" : value.slice(0, 300)])), body: (await got.text()).trim().replace(/\s*\(version [^)]*\)\s*$/, "").slice(0, 200) };
    };
    const me = { "x-clickhouse-user": server.user, "x-clickhouse-key": "" };
    const preflight = await fetch(`${server.url}/`, { method: "OPTIONS", headers: { origin: "https://example.org", "access-control-request-method": "POST", "access-control-request-headers": "x-clickhouse-user,x-clickhouse-key,content-type" } });
    const any = [...known.values()][0];
    // The query cache alone is one of the rows above; here it is asked for with the overflow modes it insists on.
    // The statement is a constant: the cache refuses a function that is not deterministic, which hostName() is not.
    const cached = await response("SELECT 1", me, "&use_query_cache=1&read_overflow_mode=throw&result_overflow_mode=throw");
    const success = await response("SELECT hostName()", me);
    if (success.status === 200) hosts.add(success.body);
    const named = rows.filter((row) => row.result === "accepted" || row.result === "accepted and ignored").length + (success.status === 200 ? 1 : 0);
    found[server.id] = {
      changeable: { changeable: any.changeable, settings: any.of_all },
      rows,
      queryCacheWithThrowModes: cached.status === 200 ? "accepted" : `refused ${cached.headers["x-clickhouse-exception-code"] ?? cached.status}`,
      failure: await response("SELECT throwIf(1, 'E12')", me),
      success: { status: success.status, headers: success.headers },
      preflight: { status: preflight.status, headers: Object.fromEntries([...preflight.headers].filter(([name]) => /^access-control/.test(name))) },
      // A service with more than one replica can answer from more than one host. One kept-alive connection stays on one.
      hostsSeen: hosts.size,
      requestsThatNamedTheirHost: named,
      replicasByClusterFunction: await (async () => { const got = await ask(server, "SELECT count() FROM clusterAllReplicas('default', system.one)"); return got.ok ? got.text.trim().split("\n")[1] : `refused ${got.code}`; })(),
      bearer: await (async () => { const got = await response("SELECT 1", { authorization: "Bearer not-a-token" }); return { status: got.status, says: got.body }; })(),
    };
  }
  save(out("settings"), { ranAt: stamp(), triedWhereTheQuotaIsSmall: TRIED_WHERE_LEAN, servers: found });
}

// ---- on the example data itself (#110 mean-overflow, #114 pctChange) ---------------------------------------

async function data() {
  const cloud = HOSTED.find((server) => server.id === "cloud");
  const found = {};

  // 1. The mean of a millisecond timestamp. `t` is UInt64; the sum of 13.7 million of them passes 2^64.
  // The same statement four times: a sum in floats depends on the order the rows are added in, and a sum in integers does not.
  const symbols = "sym IN ('NVDA', 'TSLA', 'AAPL')";
  const runs = [];
  for (let round = 0; round < 4; round++) {
    runs.push(await one(cloud, `SELECT count() AS trades, min(t) AS first_t, max(t) AS last_t, toString(avgOrNull(t)) AS mean_as_lowered, toString(avgOrNull(toFloat64(t))) AS mean_through_float, toString(avgOrNull(toUInt128(t))) AS mean_over_wide_sum, toString(sum(toUInt128(t))) AS exact_sum, toString(sum(t)) AS sum_in_64_bits FROM stockhouse.trades WHERE ${symbols}`));
  }
  found.mean = { table: "stockhouse.trades", where: symbols, runs };

  // What each form costs where nothing is read from disk: 100 million generated integers, the fastest run by the server's clock.
  // The services are shared and a single run can be twice the next one: seven runs on play, and two where the quota is small.
  const timed = async (server, sql) => {
    const times = [];
    for (let round = 0; round < (lean(server) ? 2 : 7); round++) times.push(Number((await ask(server, sql)).summary?.elapsed_ns) / 1e6);
    return { fastest: Math.round(Math.min(...times)), runs: times.map(Math.round) };
  };
  found.meanCost = {};
  for (const [name, expr] of [["as lowered", "avgOrNull(number)"], ["through Float64", "avgOrNull(toFloat64(number))"], ["over a 128-bit sum", "avgOrNull(toUInt128(number))"]]) {
    found.meanCost[name] = {};
    for (const server of HOSTED) found.meanCost[name][server.id] = await timed(server, `SELECT ${expr} FROM numbers(100000000)`);
  }

  // 2. The two formulas of pctChange, on one hour of real prices in trade order.
  const [from, to] = [Date.UTC(2026, 10, 25, 15), Date.UTC(2026, 10, 25, 16)];
  const window = "PARTITION BY sym ORDER BY t ASC, q ASC, i ASC";
  found.pctChange = (
    await answer(
      cloud,
      `WITH pairs AS (
         SELECT sym, p, lagInFrame(p) OVER (${window} ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS prev, row_number() OVER (${window}) AS rn
         FROM stockhouse.trades WHERE sym IN ('NVDA', 'SPY') AND (t - (t % 60000)) >= {from:UInt64} AND (t - (t % 60000)) < {to:UInt64}
       )
       SELECT sym, count() AS pairs, countIf(p != prev) AS price_moved,
         countIf(p / prev - 1 != (p - prev) / prev) AS formulas_differ,
         countIf(p >= prev / 2 AND p <= prev * 2) AS within_a_factor_of_two,
         max(if(p != prev, abs((p / prev - 1) - ((p - prev) / prev)) / abs((p - prev) / prev), 0)) AS largest_relative_difference,
         quantileExact(0.5)(if(p != prev, abs((p / prev - 1) - ((p - prev) / prev)) / abs((p - prev) / prev), NULL)) AS median_relative_difference,
         max(abs((p - prev) / prev)) AS largest_change
       FROM pairs WHERE rn > 1 GROUP BY sym ORDER BY sym`,
      { params: { from, to } },
    )
  ).rows;
  found.pctChangeWindow = { from: new Date(from).toISOString(), to: new Date(to).toISOString(), order: "t, q, i within a symbol" };
  save(out("data"), { ranAt: stamp(), ...found });
}

// ---- L8 under another compatibility: does a float sent as text still arrive as itself? ---------------------
//
// Decision 0023 sends a float as its shortest decimal text, because 26.8 and later read that text exactly.
// A server pinned to an older `compatibility` holds `precise_float_parsing` at 0, so the question is asked again here.

async function floats() {
  // A fixed generator, so the values are the same on every run: the edges, then evenly drawn bit patterns.
  let state = 0x9e3779b97f4a7c15n;
  const next = () => {
    state ^= (state << 13n) & 0xffffffffffffffffn;
    state ^= state >> 7n;
    state ^= (state << 17n) & 0xffffffffffffffffn;
    return state;
  };
  const view = new DataView(new ArrayBuffer(8));
  const values = ["5e-324", "1e-7", "2.2250738585072014e-308", "1.7976931348623157e308", "0.1", "1e21", "123456789012345680000", "9007199254740993"];
  while (values.length < 600) {
    view.setBigUint64(0, next());
    if (Number.isFinite(view.getFloat64(0))) values.push(String(view.getFloat64(0)));
  }
  const bitsOf = (text) => {
    view.setFloat64(0, Number(text));
    return view.getBigUint64(0).toString(16).toUpperCase().padStart(16, "0");
  };
  const found = {};
  for (const server of HOSTED) {
    let wrong = 0;
    let setting = null;
    const examples = [];
    for (let at = 0; at < values.length; at += 300) {
      const group = values.slice(at, at + 300);
      const got = await one(server, "SELECT arrayStringConcat(arrayMap(x -> hex(reinterpretAsUInt64(x)), {l:Array(Float64)}), ',') AS bits, getSetting('precise_float_parsing') AS setting", { params: { l: `[${group.join(",")}]` } });
      setting = got.setting;
      got.bits.split(",").forEach((bits, i) => {
        if (bits.padStart(16, "0") === bitsOf(group[i])) return;
        wrong++;
        if (examples.length < 5) examples.push({ sent: group[i], arrived: bits });
      });
    }
    found[server.id] = { precise_float_parsing: setting, sent: values.length, arrivedAsAnotherValue: wrong, examples };
  }
  save(out("floats"), { ranAt: stamp(), servers: found });
}

// ---- named: what the first write-up said and no kept result carried --------------------------------------------
// An audit of the kept results found a setting, some names and a definition that the README and the issue
// comments spoke of from memory of exploratory statements. One statement to each service asks for them by name.

async function named() {
  const found = {};
  for (const server of HOSTED) {
    found[server.id] = await one(
      server,
      `SELECT
         (SELECT count() FROM system.settings WHERE name = 'to_start_of_interval_preserves_argument_type') AS month_bucket_setting_is_listed,
         (SELECT any(value) FROM system.settings WHERE name = 'to_start_of_interval_preserves_argument_type') AS month_bucket_setting,
         (SELECT any(toString(changed)) FROM system.settings WHERE name = 'to_start_of_interval_preserves_argument_type') AS month_bucket_setting_changed,
         toTypeName(toStartOfInterval(toDateTime('2026-03-04 05:06:07', 'UTC'), INTERVAL 1 MONTH, 'UTC')) AS month_bucket_type,
         (SELECT countIf(position(name, '.') > 0) FROM system.tables WHERE ${NOT_SYSTEM}) AS tables_with_a_dot_in_the_name,
         (SELECT uniqExactIf(database, position(database, '.') > 0) FROM system.tables WHERE ${NOT_SYSTEM}) AS databases_with_a_dot_in_the_name,
         (SELECT arrayStringConcat(arraySort(groupArray(5)(concat(engine, ': ', replaceRegexpAll(name, '[0-9a-f]{8}-[0-9a-f-]{27}', '<uuid>')))), ' | ') FROM system.tables WHERE ${NOT_SYSTEM} AND position(name, '.') > 0) AS those_tables,
         (SELECT count() FROM system.columns WHERE ${NOT_SYSTEM} AND position(name, '.') > 0) AS columns_with_a_dot_in_the_name,
         (SELECT countIf(type LIKE 'Array(%') FROM system.columns WHERE ${NOT_SYSTEM} AND position(name, '.') > 0) AS of_those_arrays,
         (SELECT uniqExact(database, table, substring(name, 1, position(name, '.') - 1)) FROM system.columns WHERE ${NOT_SYSTEM} AND position(name, '.') > 0) AS prefixes_they_share,
         (SELECT arrayStringConcat(arraySort(groupUniqArray(8)(replaceRegexpAll(type, '\\(.*', ''))), ' | ') FROM system.columns WHERE ${NOT_SYSTEM} AND position(name, '.') > 0 AND type NOT LIKE 'Array(%') AS types_of_the_rest,
         (SELECT any(sorting_key) FROM system.tables WHERE database = 'stockhouse' AND name = 'trades') AS sorting_key_of_stockhouse_trades,
         (SELECT any(engine) FROM system.tables WHERE database = 'stackoverflow' AND name = 'search_stackoverflow') AS engine_of_the_table_with_no_column,
         (SELECT any(toString(position(create_table_query, '{text:String}') > 0)) FROM system.tables WHERE database = 'stackoverflow' AND name = 'search_stackoverflow') AS its_definition_takes_a_parameter,
         (SELECT count() FROM system.columns WHERE database = 'stackoverflow' AND table = 'search_stackoverflow') AS columns_listed_for_it,
         (SELECT arrayStringConcat(arraySort(groupArray(concat(database, '.', table, '.', name, ' ', type))), ', ') FROM system.columns
            WHERE (database, table, name) IN (('blogs', 'forex', 'base'), ('blogs', 'forex', 'quote'), ('forex', 'forex_v2', 'base'), ('forex', 'forex_v2', 'quote'), ('default', 'dns', 'domain'))) AS key_columns_of_the_flag_tables`,
    );
  }
  save(out("named"), { ranAt: stamp(), servers: found });
}

const SECTIONS = { servers, semantics, settings, data, floats, flags, named };
const asked = process.argv.slice(2);
for (const name of asked.length ? asked : Object.keys(SECTIONS).filter((section) => section !== "flags" && section !== "named")) {
  if (!SECTIONS[name]) throw new Error(`no section ${name}: ${Object.keys(SECTIONS).join(", ")}`);
  const before = { ...sent };
  await SECTIONS[name]();
  console.log(`${name}: ${HOSTED.map((server) => `${sent[server.id] - before[server.id]} statements to ${server.id}`).join(", ")}`);
}
console.log(`in all: ${HOSTED.map((server) => `${sent[server.id]} to ${server.id} (${server.hourly} an hour allowed)`).join(", ")}`);
