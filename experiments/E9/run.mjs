// E9: is a subplan that is written once executed once?
//
//   node experiments/E9/run.mjs        # about two minutes; writes results/results.json
//
// One aggregating subplan over an 8-million-row table is used once (the control), then twice or three
// times in each way a plan can use it twice, written each way SQL allows: the text repeated, a CTE,
// and a CTE marked MATERIALIZED. How often the subplan ran is rows selected from the table divided by
// the rows one run selects, from system.query_log for a query id set per request.

import { mkdirSync, writeFileSync } from "node:fs";
import { SERVERS, ask, run, rows, measured, version, hasSetting, machine } from "../lib/ch.mjs";
import { count, tableRef, t, wireParams } from "../../src/index.ts";
import { paramText } from "../../dogfood/engine.ts";

const DB = "exp_e9";
const T = `${DB}.trades`;
const ROWS = 8_000_000;
const PARTS = 4;

const CREATE = `CREATE TABLE ${T} (sym String, ts DateTime64(3, 'UTC'), qty UInt32, venue String) ENGINE = MergeTree ORDER BY (sym, ts)`;
const FILL = (from, n) => `INSERT INTO ${T}
  SELECT concat('S', leftPad(toString(cityHash64(number) % 1000), 4, '0')), toDateTime64('2026-01-01 00:00:00', 3, 'UTC') + toIntervalMillisecond(number), number % 1000, concat('V', toString(number % 8))
  FROM numbers(${from}, ${n})
  SETTINGS max_insert_block_size = ${n}, min_insert_block_size_rows = ${n}, min_insert_block_size_bytes = 0, max_block_size = ${n}, max_insert_threads = 1, max_threads = 1`;

// The subplan: every row of the table read, 1 000 rows out.
const S = `SELECT sym, sum(qty) AS v, count() AS n FROM ${T} WHERE qty < 500 GROUP BY sym`;

// Each use takes the text that stands for the subplan: `(S)` inlined, or the CTE's name.
const USES = {
  once: { uses: 1, sql: (s) => `SELECT count() AS c, sum(v) AS s FROM ${s} AS a` },
  "self-join": { uses: 2, sql: (s) => `SELECT count() AS c, sum(a.v + b.v) AS s FROM ${s} AS a INNER JOIN ${s} AS b ON a.sym = b.sym` },
  "three-way join": { uses: 3, sql: (s) => `SELECT count() AS c, sum(a.v + b.v + c.v) AS s FROM ${s} AS a INNER JOIN ${s} AS b ON a.sym = b.sym INNER JOIN ${s} AS c ON a.sym = c.sym` },
  "union all": { uses: 2, sql: (s) => `SELECT count() AS c, sum(v) AS s FROM (SELECT sym, v FROM ${s} AS a UNION ALL SELECT sym, v FROM ${s} AS b) AS u` },
  "source and IN": { uses: 2, sql: (s) => `SELECT count() AS c, sum(v) AS s FROM ${s} AS a WHERE sym IN (SELECT sym FROM ${s} AS b WHERE n > 0)` },
  "scalar, same text twice": { uses: 2, sql: (s) => `SELECT (SELECT max(v) FROM ${s} AS a) AS c, (SELECT max(v) FROM ${s} AS a) AS s` },
  "scalar, two different": { uses: 2, sql: (s) => `SELECT (SELECT max(v) FROM ${s} AS a) AS c, (SELECT min(v) FROM ${s} AS b) AS s` },
};
const FORMS = {
  inlined: (use) => use.sql(`(${S})`),
  CTE: (use) => `WITH s AS (${S}) ${use.sql("s")}`,
  "CTE, MATERIALIZED": (use) => `WITH s AS MATERIALIZED (${S}) ${use.sql("s")}`,
};

// Extra stages that are not extra uses: the subplan wrapped in pass-through SELECTs (what issue #52 is about).
const NESTED = {
  "wrapped once": `SELECT count() AS c, sum(v) AS s FROM (SELECT sym, v, n FROM (${S}) AS a) AS b`,
  "wrapped three times": `SELECT count() AS c, sum(v) AS s FROM (SELECT sym, v FROM (SELECT sym, v, n FROM (SELECT sym, v, n FROM (${S}) AS a) AS b) AS c) AS d`,
  "wrapped, with a filter and a projection in between": `SELECT count() AS c, sum(w) AS s FROM (SELECT sym, v + 0 AS w FROM (SELECT sym, v, n FROM (${S}) AS a WHERE n > 0) AS b) AS c`,
};

const out = { experiment: "E9", ran: new Date().toISOString().slice(0, 10), machine: machine(), table: { rows: ROWS, create: CREATE, subplan: S }, servers: {}, runs: [], nested: [], compiled: [], identities: [] };

const settingsText = (s) => Object.entries(s).map(([k, v]) => `${k}=${v}`).join(", ") || "defaults";

for (const server of SERVERS) {
  const v = await version(server);
  process.stderr.write(`${server.id} ${v}\n`);
  await run(server, `DROP DATABASE IF EXISTS ${DB}`);
  await run(server, `CREATE DATABASE ${DB}`);
  await run(server, CREATE);
  await run(server, `SYSTEM STOP MERGES ${T}`);
  for (let part = 0; part < PARTS; part++) await run(server, FILL((part * ROWS) / PARTS, ROWS / PARTS));

  // What the server says it has, not what the documentation says.
  const known = await rows(server, "SELECT name, value, tier, readonly, is_obsolete FROM system.settings WHERE name IN ('enable_materialized_cte', 'enable_analyzer', 'enable_scalar_subquery_optimization', 'enable_global_with_statement', 'use_query_condition_cache', 'use_query_cache')");
  const cold = (await hasSetting(server, "use_query_condition_cache")) ? { use_query_condition_cache: 0 } : {};
  out.servers[server.id] = { version: v, settings: Object.fromEntries(known.map((k) => [k.name, { default: k.value, tier: k.tier, obsolete: k.is_obsolete === "1" }])), every_query_ran_with: cold };
  const has = (name) => known.some((k) => k.name === name);

  const one = async (sql, settings, extra = {}) => {
    const m = await measured(server, sql, { settings: { ...cold, ...settings }, tag: "e9", ...extra });
    return m.ok ? { ok: true, read_rows: m.log.read_rows, selected_rows: m.log.selected_rows, selected_marks: m.log.selected_marks, result: m.text.split("\n")[1] ?? "" } : { ok: false, code: m.code, error: m.error };
  };

  // The unit: what one run of the subplan selects from the table.
  const unit = await one(FORMS.inlined(USES.once), {});
  out.servers[server.id].one_run = unit;

  const profiles = [{}, ...(has("enable_analyzer") ? [{ enable_analyzer: 0 }, { enable_analyzer: 1 }] : [])];
  const materialized = has("enable_materialized_cte") ? profiles.map((p) => ({ ...p, enable_materialized_cte: 1 })) : [];
  for (const [useName, use] of Object.entries(USES)) {
    for (const [formName, form] of Object.entries(FORMS)) {
      const list = formName === "CTE, MATERIALIZED" ? [...profiles, ...materialized] : profiles;
      for (const settings of list) {
        const r = await one(form(use), settings);
        out.runs.push({ server: server.id, use: useName, uses: use.uses, form: formName, settings: settingsText(settings), ...r, times: r.ok ? Math.round((r.selected_rows / unit.selected_rows) * 100) / 100 : null });
      }
    }
    // The scalar cache has a setting of its own.
    if (useName.startsWith("scalar") && has("enable_scalar_subquery_optimization")) {
      for (const formName of ["inlined", "CTE"]) {
        const r = await one(FORMS[formName](use), { enable_scalar_subquery_optimization: 0 });
        out.runs.push({ server: server.id, use: useName, uses: use.uses, form: formName, settings: "enable_scalar_subquery_optimization=0", ...r, times: r.ok ? Math.round((r.selected_rows / unit.selected_rows) * 100) / 100 : null });
      }
    }
  }

  // Extra stages that are not extra uses.
  for (const [name, sql] of Object.entries(NESTED)) {
    const r = await one(sql, {});
    out.nested.push({ server: server.id, shape: name, ...r, times: r.ok ? Math.round((r.selected_rows / unit.selected_rows) * 100) / 100 : null });
  }

  // What the compiler itself emits for a chain that needs stages: aggregate, filter the aggregate, aggregate again.
  const trades = tableRef(DB, "trades", { sym: t.String, ts: t.DateTime64(3, "UTC"), qty: t.UInt32, venue: t.String });
  const frame = trades
    .filter((r) => r.qty.lt(500))
    .groupBy("sym")
    .agg((r) => ({ v: r.qty.sum(), n: count() }))
    .filter((r) => r.n.gt(0))
    .agg((r) => ({ c: count(), s: r.v.sum() }));
  const compiled = frame.sql();
  const params = Object.fromEntries(Object.entries(wireParams(compiled)).map(([k, value]) => [k, paramText(value)]));
  const r = await one(compiled.sql, {}, { params });
  out.compiled.push({ server: server.id, sql: compiled.sql, selects: (compiled.sql.match(/\bSELECT\b/g) ?? []).length, ...r, times: r.ok ? Math.round((r.selected_rows / unit.selected_rows) * 100) / 100 : null });

  // Who may turn the setting on.
  if (has("enable_materialized_cte")) {
    const names = ["exp_e9_plain", "exp_e9_ro1", "exp_e9_ro2", "exp_e9_profile"];
    for (const name of names) await run(server, `DROP USER IF EXISTS ${name}`);
    await run(server, "CREATE USER exp_e9_plain");
    await run(server, "CREATE USER exp_e9_ro1 SETTINGS readonly = 1");
    await run(server, "CREATE USER exp_e9_ro2 SETTINGS readonly = 2");
    // An administrator turned it on in the profile; the user itself may change nothing.
    await run(server, "CREATE USER exp_e9_profile SETTINGS enable_materialized_cte = 1, readonly = 1");
    for (const name of names) await run(server, `GRANT SELECT ON ${DB}.* TO ${name}`);
    const sql = FORMS["CTE, MATERIALIZED"](USES["self-join"]);
    for (const user of names) {
      for (const [how, settings, text] of [["no setting sent", {}, sql], ["enable_materialized_cte = 1 in the URL", { enable_materialized_cte: 1 }, sql], ["the same in a SETTINGS clause", {}, `${sql} SETTINGS enable_materialized_cte = 1`]]) {
        const answer = await ask(server, text, { settings: { ...(user === "exp_e9_ro1" || user === "exp_e9_profile" ? {} : cold), ...settings }, user });
        let times = null;
        if (answer.ok) {
          await run(server, "SYSTEM FLUSH LOGS");
          const [log] = await rows(server, `SELECT ProfileEvents['SelectedRows'] AS selected FROM system.query_log WHERE user = '${user}' AND type = 'QueryFinish' AND event_date >= yesterday() ORDER BY event_time_microseconds DESC LIMIT 1`);
          times = Math.round((Number(log.selected) / unit.selected_rows) * 100) / 100;
        }
        out.identities.push({ server: server.id, user, how, ok: answer.ok, code: answer.code, error: answer.error, times });
      }
    }
    for (const name of names) await run(server, `DROP USER IF EXISTS ${name}`);
  }
  await run(server, `DROP DATABASE ${DB}`);
}

// ---- the embedded engine: rows read only, default settings ---------------------
try {
  const { Session } = await import("chdb");
  const session = new Session();
  const v = session.query("SELECT version()", "TabSeparated").trim();
  process.stderr.write(`embedded ${v}\n`);
  session.query(`CREATE DATABASE ${DB}`, "Null");
  session.query(CREATE, "Null");
  session.query(`SYSTEM STOP MERGES ${T}`, "Null");
  for (let part = 0; part < PARTS; part++) session.query(FILL((part * ROWS) / PARTS, ROWS / PARTS), "Null");
  const one = (sql, settings = {}) => {
    const clause = Object.keys(settings).length ? ` SETTINGS ${Object.entries(settings).map(([k, x]) => `${k} = ${x}`).join(", ")}` : "";
    try {
      const answer = JSON.parse(session.query(sql + clause, "JSON"));
      return { ok: true, read_rows: Number(answer.statistics.rows_read), result: `${answer.data[0].c}\t${answer.data[0].s}` };
    } catch (error) {
      const text = String(error.message ?? error);
      return { ok: false, code: Number(/Code: (\d+)/.exec(text)?.[1] ?? NaN), error: text.split("\n")[0].slice(0, 300) };
    }
  };
  const unit = one(FORMS.inlined(USES.once));
  out.servers.embedded = { version: v, one_run: unit, times_from: "statistics.rows_read of FORMAT JSON, which also counts rows read back from a materialized result" };
  for (const [useName, use] of Object.entries(USES)) {
    for (const [formName, form] of Object.entries(FORMS)) {
      for (const settings of formName === "CTE, MATERIALIZED" ? [{}, { enable_materialized_cte: 1 }] : [{}]) {
        const r = one(form(use), settings);
        out.runs.push({ server: "embedded", use: useName, uses: use.uses, form: formName, settings: settingsText(settings), ...r, selected_rows: null, selected_marks: null, times: r.ok ? Math.round((r.read_rows / unit.read_rows) * 100) / 100 : null });
      }
    }
  }
  session.query(`DROP DATABASE ${DB}`, "Null");
} catch (error) {
  out.servers.embedded = { not_run: String(error.message ?? error).split("\n")[0] };
  process.stderr.write(`embedded: ${out.servers.embedded.not_run}\n`);
}

// One measurement a line.
const lines = (value) => (Array.isArray(value) ? `[\n${value.map((x) => `  ${JSON.stringify(x)}`).join(",\n")}\n ]` : JSON.stringify(value));
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(new URL("./results/results.json", import.meta.url), `{\n${Object.entries(out).map(([k, x]) => ` ${JSON.stringify(k)}: ${lines(x)}`).join(",\n")}\n}\n`);
process.stderr.write(`${out.runs.length} runs, ${out.nested.length} nested, ${out.compiled.length} compiled, ${out.identities.length} identity checks\n`);
