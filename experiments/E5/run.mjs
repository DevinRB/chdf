// E5: does a row-limited subquery stop reading at its limit, and does it need a settings privilege?
//
//   node experiments/E5/run.mjs            # both servers and the embedded engine, about two minutes
//
// Writes results/results.json. report.mjs prints the README's tables from it.
// Rows read are system.query_log.read_rows for a query id set per query, after SYSTEM FLUSH LOGS.
// On the embedded engine, which keeps no query log, they are `statistics.rows_read` of FORMAT JSON.

import { SERVERS, ask, run, rows, measured, version, hasSetting, machine, save } from "../lib/ch.mjs";

const ROWS = 20_000_000;
const PARTS = 8;
const DB = "exp_e5";
const T = `${DB}.trades`;
const DEFAULT_BOUND = 1_000_000;

const CREATE = `CREATE TABLE ${T} (
  sym LowCardinality(String), venue String, ts DateTime64(3, 'UTC'),
  price Float64, qty UInt32, note Nullable(String)
) ENGINE = MergeTree ORDER BY (sym, ts)`;

// Row i of the table. 200 symbols, 8 venues, a tenth of the notes NULL, one row a millisecond.
const FILL = (from, count) => `INSERT INTO ${T}
  SELECT concat('S', leftPad(toString(cityHash64(number) % 200), 3, '0')), concat('V', toString(cityHash64(number, 1) % 8)),
    toDateTime64('2026-01-01 00:00:00', 3, 'UTC') + toIntervalMillisecond(number), (cityHash64(number, 2) % 100000) / 100, number % 1000,
    if(number % 10 = 0, NULL, concat('n', toString(number % 100)))
  FROM numbers(${from}, ${count})
  SETTINGS max_insert_block_size = ${count}, min_insert_block_size_rows = ${count}, min_insert_block_size_bytes = 0, max_block_size = ${count}, max_insert_threads = 1, max_threads = 1`;

// ---- the discovery shapes of spec §4.5 ----------------------------------------
// Each is an outer aggregate over `(SELECT <columns> FROM <table> [WHERE …] LIMIT n)`.
// `seen` is the number of rows the subquery delivered: seen = n is how a read knows it stopped at the bound.
const inner = (columns, n, where = "", order = "") => `(SELECT ${columns} FROM ${T}${where ? ` WHERE ${where}` : ""}${order ? ` ORDER BY ${order}` : ""}${n === null ? "" : ` LIMIT ${n}`})`;

const SHAPES = {
  // values(col): the distinct values of one column.
  values: (n) => `SELECT groupUniqArray(1001)(venue) AS vals, count() AS seen FROM ${inner("venue", n)}`,
  // valueCounts(col): the same with a count each.
  valueCounts: (n) => `SELECT venue, count() AS c, sum(c) OVER () AS seen FROM ${inner("venue", n)} GROUP BY venue ORDER BY c DESC, venue LIMIT 1001`,
  // describe(): range, nulls and an approximate distinct count per column.
  describe: (n) => `SELECT min(price), max(price), min(ts), max(ts), countIf(note IS NULL) AS nulls, uniq(sym) AS d_sym, uniq(note) AS d_note, count() AS seen FROM ${inner("price, ts, note, sym", n)}`,
  // observe([table]): every dimension column of a table in one request.
  observe: (n) => `SELECT groupUniqArray(1001)(sym) AS syms, groupUniqArray(1001)(venue) AS venues, groupUniqArray(1001)(note) AS notes, count() AS seen FROM ${inner("sym, venue, note", n)}`,
};

// A narrowed frame (`frame.filter(…).values(col)`, `frame.last("7d").values(col)`): the criterion is inside the bound.
const NARROWED = {
  "filter passes every row (qty >= 0)": (n) => `SELECT groupUniqArray(1001)(venue) AS vals, count() AS seen FROM ${inner("venue", n, "qty >= 0")}`,
  "filter passes 1 row in 8 (venue = 'V7')": (n) => `SELECT groupUniqArray(1001)(sym) AS vals, count() AS seen FROM ${inner("sym", n, "venue = 'V7'")}`,
  "filter passes 1 row in 1 000 (qty = 7)": (n) => `SELECT groupUniqArray(1001)(venue) AS vals, count() AS seen FROM ${inner("venue", n, "qty = 7")}`,
  "filter passes no row (qty = 4000000000)": (n) => `SELECT groupUniqArray(1001)(venue) AS vals, count() AS seen FROM ${inner("venue", n, "qty = 4000000000")}`,
  "filter on the sorting key (sym = 'S042', 1 in 200)": (n) => `SELECT groupUniqArray(1001)(venue) AS vals, count() AS seen FROM ${inner("venue", n, "sym = 'S042'")}`,
  "filter on the second key column (ts >= the last tenth)": (n) => `SELECT groupUniqArray(1001)(venue) AS vals, count() AS seen FROM ${inner("venue", n, `ts >= toDateTime64('2026-01-01 00:00:00', 3, 'UTC') + toIntervalMillisecond(${ROWS * 0.9})`)}`,
};

// The other place the bound can go: bound the rows scanned, then apply the criterion to those.
const SCAN_BOUND = {
  "bound first, then filter 1 row in 1 000 (qty = 7)": (n) => `SELECT groupUniqArrayIf(1001)(venue, qty = 7) AS vals, countIf(qty = 7) AS matched, count() AS seen FROM ${inner("venue, qty", n)}`,
  "bound first, then filter no row (qty = 4000000000)": (n) => `SELECT groupUniqArrayIf(1001)(venue, qty = 4000000000) AS vals, countIf(qty = 4000000000) AS matched, count() AS seen FROM ${inner("venue, qty", n)}`,
};

// A bound that asks for an order (one answer to O-22 would be "the newest rows first").
const ORDERED = {
  "ordered by the sorting key (sym, ts)": (n) => `SELECT groupUniqArray(1001)(venue) AS vals, count() AS seen FROM ${inner("venue", n, "", "sym, ts")}`,
  "ordered by the sorting key, descending": (n) => `SELECT groupUniqArray(1001)(venue) AS vals, count() AS seen FROM ${inner("venue", n, "", "sym DESC, ts DESC")}`,
  "ordered by time, newest first (not a key prefix)": (n) => `SELECT groupUniqArray(1001)(venue) AS vals, count() AS seen FROM ${inner("venue", n, "", "ts DESC")}`,
};

const seenOf = (text) => {
  const [header, first] = text.split("\n");
  const at = (header ?? "").split("\t").indexOf("seen");
  return at < 0 || !first ? null : Number(first.split("\t")[at]);
};

const out = { experiment: "E5", ran: new Date().toISOString().slice(0, 10), machine: machine(), table: { rows: ROWS, create: CREATE.replace(/\s+/g, " ") }, servers: {}, measurements: [], privileges: [], notes: {} };

/** One measured query, recorded. */
async function record(server, group, shape, n, sql, settings = {}, extra = {}) {
  const m = await measured(server, sql, { settings, tag: "e5", ...(extra.user ? { user: extra.user } : {}) });
  const row = {
    server: server.id, group, shape, bound: n, settings, ...(extra.user ? { user: extra.user } : {}),
    ok: m.ok, code: m.code, error: m.error,
    read_rows: m.log?.read_rows ?? null, read_bytes: m.log?.read_bytes ?? null, selected_rows: m.log?.selected_rows ?? null,
    selected_marks: m.log?.selected_marks ?? null, selected_parts: m.log?.selected_parts ?? null, seen: m.ok ? seenOf(m.text) : null,
  };
  out.measurements.push(row);
  return row;
}

async function load(server) {
  await run(server, `DROP DATABASE IF EXISTS ${DB}`);
  await run(server, `CREATE DATABASE ${DB}`);
  await run(server, CREATE);
  await run(server, `SYSTEM STOP MERGES ${T}`);
  for (let part = 0; part < PARTS; part++) await run(server, FILL((part * ROWS) / PARTS, ROWS / PARTS));
  const [parts] = await rows(server, `SELECT count() AS parts, sum(rows) AS rows, sum(marks) AS marks, sum(bytes_on_disk) AS bytes FROM system.parts WHERE database = '${DB}' AND table = 'trades' AND active`);
  return Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Number(v)]));
}

async function users(server) {
  const names = ["exp_e5_plain", "exp_e5_ro1", "exp_e5_ro2", "exp_e5_const", "exp_e5_capped"];
  for (const name of names) await run(server, `DROP USER IF EXISTS ${name}`);
  await run(server, "CREATE USER exp_e5_plain");
  await run(server, "CREATE USER exp_e5_ro1 SETTINGS readonly = 1");
  await run(server, "CREATE USER exp_e5_ro2 SETTINGS readonly = 2");
  // A profile that forbids changing the read limit and sets none.
  await run(server, "CREATE USER exp_e5_const SETTINGS max_rows_to_read = 0 CONST, read_overflow_mode = 'throw' CONST");
  // A profile whose own read limit is below the table and may not be changed: what `budget: "server"` (§11.1) meets.
  await run(server, `CREATE USER exp_e5_capped SETTINGS max_rows_to_read = ${ROWS / 4} CONST, read_overflow_mode = 'throw' CONST`);
  for (const name of names) await run(server, `GRANT SELECT ON ${DB}.* TO ${name}`);
  return names;
}

for (const server of SERVERS) {
  const v = await version(server);
  process.stderr.write(`${server.id} ${v}: loading ${ROWS} rows\n`);
  const parts = await load(server);
  const analyzer = await hasSetting(server, "enable_analyzer");
  const [threads] = await rows(server, "SELECT value FROM system.settings WHERE name = 'max_threads'");
  out.servers[server.id] = { version: v, parts, max_threads_default: threads.value, has_enable_analyzer: analyzer };

  // 1. Every shape, bounded and unbounded. The unbounded form is the control: it must read the table.
  for (const [shape, sql] of Object.entries(SHAPES)) {
    await record(server, "shape", shape, null, sql(null));
    for (const n of [1_000, 100_000, 1_000_000, 10_000_000]) await record(server, "shape", shape, n, sql(n));
  }

  // 2. What could change where the read stops.
  const variants = [
    { max_threads: 1 }, { max_threads: 4 }, { max_threads: 16 },
    { optimize_read_in_order: 0 }, { optimize_read_in_order: 1 },
    { max_block_size: 8192 }, { max_block_size: 1_048_576 },
    { max_threads: 16, max_block_size: 1_048_576 },
    ...(analyzer ? [{ enable_analyzer: 0 }, { enable_analyzer: 1 }] : []),
  ];
  for (const settings of variants) for (const shape of ["values", "observe"]) await record(server, "setting", shape, DEFAULT_BOUND, SHAPES[shape](DEFAULT_BOUND), settings);
  for (const settings of [{ max_threads: 1 }, { max_threads: 16 }]) await record(server, "setting", "values", 1_000, SHAPES.values(1_000), settings);

  // 3. A criterion inside the bound, and an order inside the bound.
  // The query condition cache remembers which granules a criterion ruled out, so a second run of the same
  // criterion reads less than the first. It is switched off here: the first run is what discovery meets.
  const cold = (await hasSetting(server, "use_query_condition_cache")) ? { use_query_condition_cache: 0 } : {};
  for (const [shape, sql] of Object.entries(NARROWED)) {
    await record(server, "narrowed", shape, null, sql(null), cold);
    await record(server, "narrowed", shape, 100_000, sql(100_000), cold);
  }
  await record(server, "narrowed", "filter passes no row (qty = 4000000000)", 100_000, NARROWED["filter passes no row (qty = 4000000000)"](100_000), { use_query_condition_cache: 1 });
  await record(server, "narrowed", "filter passes no row (qty = 4000000000)", 100_000, NARROWED["filter passes no row (qty = 4000000000)"](100_000), { use_query_condition_cache: 1 });

  for (const [shape, sql] of Object.entries(SCAN_BOUND)) await record(server, "narrowed", shape, 100_000, sql(100_000), cold);

  // 3b. The same query ten times: rows read is not a constant.
  for (const n of [100_000, 1_000_000, 10_000_000]) for (let i = 0; i < 10; i++) await record(server, "spread", "values", n, SHAPES.values(n));
  for (const [shape, sql] of Object.entries(ORDERED)) {
    for (const settings of [{}, { optimize_read_in_order: 0 }]) await record(server, "ordered", shape, 100_000, sql(100_000), settings);
  }

  // 4. With and without max_rows_to_read.
  const limit = DEFAULT_BOUND;
  for (const [form, n] of [["row-limited subquery", limit], ["no row limit", null]]) {
    await record(server, "max_rows_to_read", form, n, SHAPES.values(n));
    await record(server, "max_rows_to_read", form, n, SHAPES.values(n), { max_rows_to_read: limit });
    await record(server, "max_rows_to_read", form, n, SHAPES.values(n), { max_rows_to_read: limit, read_overflow_mode: "break" });
    await record(server, "max_rows_to_read", form, n, SHAPES.values(n), { max_rows_to_read: ROWS / 4 });
    await record(server, "max_rows_to_read", form, n, SHAPES.values(n), { max_rows_to_read: ROWS / 4, read_overflow_mode: "break" });
  }

  // 5. Which forms each identity may run.
  const names = await users(server);
  for (const user of names) {
    const tries = {
      "row-limited subquery, no setting sent": [SHAPES.values(limit), {}],
      "row-limited subquery, max_rows_to_read in the URL": [SHAPES.values(limit), { max_rows_to_read: limit }],
      "row-limited subquery, max_rows_to_read in a SETTINGS clause": [`${SHAPES.values(limit)} SETTINGS max_rows_to_read = ${limit}`, {}],
      "no row limit, max_rows_to_read and read_overflow_mode = 'break' in the URL": [SHAPES.values(null), { max_rows_to_read: limit, read_overflow_mode: "break" }],
      "no row limit, no setting sent (control)": [SHAPES.values(null), {}],
    };
    for (const [form, [sql, settings]] of Object.entries(tries)) {
      // read_rows is read back as the default user: a readonly identity cannot SYSTEM FLUSH LOGS.
      const answer = await ask(server, sql, { settings, user, queryId: `exp-e5-priv-${server.id}-${user}-${out.privileges.length}-${Date.now().toString(36)}` });
      let read = null;
      if (answer.ok) {
        await run(server, "SYSTEM FLUSH LOGS");
        const found = await rows(server, `SELECT read_rows FROM system.query_log WHERE user = '${user}' AND type = 'QueryFinish' AND event_date >= yesterday() ORDER BY event_time_microseconds DESC LIMIT 1`);
        read = Number(found[0]?.read_rows ?? NaN);
      }
      out.privileges.push({ server: server.id, user, form, ok: answer.ok, code: answer.code, error: answer.error, read_rows: read, seen: answer.ok ? seenOf(answer.text) : null });
    }
  }
  // Does the HTTP summary header agree with the query log? It is what a client sees without a log.
  const check = await ask(server, SHAPES.values(limit), { queryId: `exp-e5-summary-${server.id}-${Date.now().toString(36)}` });
  out.servers[server.id].http_summary_read_rows = Number(check.summary?.read_rows ?? NaN);

  for (const name of names) await run(server, `DROP USER IF EXISTS ${name}`);
  await run(server, `DROP DATABASE ${DB}`);
}

// ---- the embedded engine, as a third column -----------------------------------
try {
  const { Session } = await import("chdb");
  const session = new Session();
  const embedded = { id: "embedded" };
  const v = session.query("SELECT version()", "TabSeparated").trim();
  process.stderr.write(`embedded ${v}: loading ${ROWS} rows\n`);
  session.query(`CREATE DATABASE ${DB}`, "Null");
  session.query(CREATE, "Null");
  session.query(`SYSTEM STOP MERGES ${T}`, "Null");
  for (let part = 0; part < PARTS; part++) session.query(FILL((part * ROWS) / PARTS, ROWS / PARTS), "Null");
  const parts = JSON.parse(session.query(`SELECT count() AS parts, sum(rows) AS rows, sum(marks) AS marks FROM system.parts WHERE database = '${DB}' AND table = 'trades' AND active`, "JSON")).data[0];
  out.servers.embedded = { version: v, parts: Object.fromEntries(Object.entries(parts).map(([k, x]) => [k, Number(x)])), rows_read_from: "statistics.rows_read of FORMAT JSON" };
  const one = (group, shape, n, sql, settings = {}) => {
    const clause = Object.keys(settings).length ? ` SETTINGS ${Object.entries(settings).map(([k, x]) => `${k} = ${typeof x === "number" ? x : `'${x}'`}`).join(", ")}` : "";
    let row;
    try {
      const answer = JSON.parse(session.query(sql + clause, "JSON"));
      row = { ok: true, code: null, error: null, read_rows: Number(answer.statistics.rows_read), read_bytes: Number(answer.statistics.bytes_read), seen: answer.data[0]?.seen === undefined ? null : Number(answer.data[0].seen) };
    } catch (error) {
      const text = String(error.message ?? error);
      row = { ok: false, code: Number(/Code: (\d+)/.exec(text)?.[1] ?? NaN), error: text.split("\n")[0].slice(0, 300), read_rows: null, read_bytes: null, seen: null };
    }
    out.measurements.push({ server: embedded.id, group, shape, bound: n, settings, ...row, selected_rows: null, selected_marks: null, selected_parts: null });
  };
  for (const [shape, sql] of Object.entries(SHAPES)) for (const n of [null, 1_000, 100_000, 1_000_000, 10_000_000]) one("shape", shape, n, sql(n));
  for (const settings of [{ max_threads: 1 }, { max_threads: 16 }, { optimize_read_in_order: 0 }]) one("setting", "values", DEFAULT_BOUND, SHAPES.values(DEFAULT_BOUND), settings);
  for (const [shape, sql] of Object.entries(NARROWED)) for (const n of [null, 100_000]) one("narrowed", shape, n, sql(n), { use_query_condition_cache: 0 });
  for (const [shape, sql] of Object.entries(SCAN_BOUND)) one("narrowed", shape, 100_000, sql(100_000), { use_query_condition_cache: 0 });
  for (const n of [100_000, 1_000_000, 10_000_000]) for (let i = 0; i < 10; i++) one("spread", "values", n, SHAPES.values(n));
  for (const [shape, sql] of Object.entries(ORDERED)) for (const settings of [{}, { optimize_read_in_order: 0 }]) one("ordered", shape, 100_000, sql(100_000), settings);
  for (const [form, n] of [["row-limited subquery", DEFAULT_BOUND], ["no row limit", null]]) {
    one("max_rows_to_read", form, n, SHAPES.values(n));
    one("max_rows_to_read", form, n, SHAPES.values(n), { max_rows_to_read: DEFAULT_BOUND });
    one("max_rows_to_read", form, n, SHAPES.values(n), { max_rows_to_read: DEFAULT_BOUND, read_overflow_mode: "break" });
    one("max_rows_to_read", form, n, SHAPES.values(n), { max_rows_to_read: ROWS / 4 });
    one("max_rows_to_read", form, n, SHAPES.values(n), { max_rows_to_read: ROWS / 4, read_overflow_mode: "break" });
  }
  session.query(`DROP DATABASE ${DB}`, "Null");
  session.cleanup?.();
} catch (error) {
  out.notes.embedded = `not run: ${String(error.message ?? error).split("\n")[0]}`;
  process.stderr.write(`embedded: ${out.notes.embedded}\n`);
}

save(new URL("./results/results.json", import.meta.url).pathname, out);
process.stderr.write(`${out.measurements.length} measurements, ${out.privileges.length} privilege checks\n`);
