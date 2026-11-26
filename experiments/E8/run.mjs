// E8: does the server reject an unset substitution on every seal target, and does it fold a constant
// presence flag before it analyses the primary key?
//
//   node experiments/E8/run.mjs        # about a minute; writes results/results.json
//
// The `handlers` target needs handlers.xml installed on each server first (see that file).
// Index use is measured twice for every query: the PrimaryKey line of EXPLAIN indexes = 1, and
// read_rows and SelectedMarks of system.query_log for a query id set per request.

import { mkdirSync, writeFileSync } from "node:fs";
import { SERVERS, ask, run, rows, measured, version, hasSetting, machine, newId, firstLine } from "../lib/ch.mjs";

const DB = "exp_e8";
const T = `${DB}.trades`;
const ROWS = 8_000_000;
const PARTS = 4;
const FLAG = "_chdf_set_sym";

const CREATE = `CREATE TABLE ${T} (sym String, ts DateTime64(3, 'UTC'), qty UInt32, venue String) ENGINE = MergeTree ORDER BY (sym, ts)`;
// 1 000 symbols of 8 000 rows each, one row a millisecond.
const FILL = (from, count) => `INSERT INTO ${T}
  SELECT concat('S', leftPad(toString(cityHash64(number) % 1000), 4, '0')), toDateTime64('2026-01-01 00:00:00', 3, 'UTC') + toIntervalMillisecond(number), number % 1000, concat('V', toString(number % 8))
  FROM numbers(${from}, ${count})
  SETTINGS max_insert_block_size = ${count}, min_insert_block_size_rows = ${count}, min_insert_block_size_bytes = 0, max_block_size = ${count}, max_insert_threads = 1, max_threads = 1`;

const SELECT = (where) => `SELECT sum(qty) AS s, count() AS c FROM ${T}${where ? ` WHERE ${where}` : ""}`;
const SYM = "S0042";
const CRITERION = "sym = {sym:String}";
const f8 = `{${FLAG}:UInt8}`;
const fb = `{${FLAG}:Bool}`;

// ---- the forms -----------------------------------------------------------------
// `where` is the predicate; `flag` says how the flag's two values are sent.
const UINT = { 1: "1", 0: "0" };
const BOOL = { 1: "true", 0: "false" };
const FORMS = [
  // Beside an `and`: true when the parameter is omitted.
  { id: "and/spec", context: "and", label: `(${f8} = 0 OR ${CRITERION})`, where: `(${f8} = 0 OR ${CRITERION})`, flag: UINT, note: "the form of spec §10" },
  { id: "and/flag-right", context: "and", label: `(0 = ${f8} OR ${CRITERION})`, where: `(0 = ${f8} OR ${CRITERION})`, flag: UINT },
  { id: "and/criterion-first", context: "and", label: `(${CRITERION} OR ${f8} = 0)`, where: `(${CRITERION} OR ${f8} = 0)`, flag: UINT },
  { id: "and/not", context: "and", label: `(NOT ${f8} OR ${CRITERION})`, where: `(NOT ${f8} OR ${CRITERION})`, flag: UINT },
  { id: "and/bool-false", context: "and", label: `(${fb} = false OR ${CRITERION})`, where: `(${fb} = false OR ${CRITERION})`, flag: BOOL },
  { id: "and/bool-not", context: "and", label: `(NOT ${fb} OR ${CRITERION})`, where: `(NOT ${fb} OR ${CRITERION})`, flag: BOOL },
  { id: "and/if", context: "and", label: `if(${f8}, ${CRITERION}, 1)`, where: `if(${f8}, ${CRITERION}, 1)`, flag: UINT },
  { id: "and/if-eq", context: "and", label: `if(${f8} = 1, ${CRITERION}, true)`, where: `if(${f8} = 1, ${CRITERION}, true)`, flag: UINT },
  { id: "and/beside", context: "and", label: `(${f8} = 0 OR ${CRITERION}) AND qty >= 0`, where: `(${f8} = 0 OR ${CRITERION}) AND qty >= 0`, flag: UINT, note: "with a second criterion that is not on the key" },
  // The control: a flag the server cannot fold. If the measurement can see anything, it sees this one lose the index.
  { id: "and/control", context: "and", label: `(materialize(${f8}) = 0 OR ${CRITERION})`, where: `(materialize(${f8}) = 0 OR ${CRITERION})`, flag: UINT, note: "control: not a constant" },
  // Beside an `or`: false when the parameter is omitted.
  { id: "or/spec", context: "or", label: `(${f8} = 1 AND ${CRITERION})`, where: `(${f8} = 1 AND ${CRITERION})`, flag: UINT, note: "the form of spec §10" },
  { id: "or/beside", context: "or-beside", label: `sym = 'S0007' OR (${f8} = 1 AND ${CRITERION})`, where: `sym = 'S0007' OR (${f8} = 1 AND ${CRITERION})`, flag: UINT, note: "with a second criterion on the key" },
  { id: "or/control", context: "or", label: `(materialize(${f8}) = 1 AND ${CRITERION})`, where: `(materialize(${f8}) = 1 AND ${CRITERION})`, flag: UINT, note: "control: not a constant" },
];
// What each context means once the compiler has removed, or kept, the criterion (the specialised form).
const SPECIALISED = {
  and: { 1: CRITERION, 0: "" },
  or: { 1: CRITERION, 0: "0" },
  "or-beside": { 1: `sym = 'S0007' OR ${CRITERION}`, 0: "sym = 'S0007'" },
};

// Two optional parameters on the two key columns, and a list.
const FROM = "2026-01-01 02:00:00.000";
const TWO = `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})`;
const LIST = `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})`;

const explainLine = (text) => {
  const at = text.indexOf("PrimaryKey");
  if (at < 0) return { used: false, parts: null, granules: null, condition: null };
  const block = text.slice(at);
  const parts = /Parts: (\d+)\/(\d+)/.exec(block);
  const granules = /Granules: (\d+)\/(\d+)/.exec(block);
  return { used: true, parts: parts ? `${parts[1]}/${parts[2]}` : null, granules: granules ? `${granules[1]}/${granules[2]}` : null, condition: /Condition: (.*)/.exec(block)?.[1]?.trim().slice(0, 200) ?? null };
};

const out = { experiment: "E8", ran: new Date().toISOString().slice(0, 10), machine: machine(), table: { rows: ROWS, create: CREATE }, servers: {}, index: [], targets: [], rejections: [] };

let cold = {};
const sameIndex = (a, b) => a.ok && b.ok && a.marks === b.marks && a.read_rows === b.read_rows && (a.explain?.granules ?? null) === (b.explain?.granules ?? null);

/** One query, measured both ways. */
async function probe(server, sql, params, profile) {
  const settings = { ...cold, ...profile };
  const m = await measured(server, sql, { params, settings, tag: "e8" });
  if (!m.ok) return { ok: false, code: m.code, error: m.error };
  const plan = await ask(server, `EXPLAIN indexes = 1 ${sql}`, { params, settings, format: "TabSeparatedRaw" });
  const [, s, c] = /^(\S+)\t(\S+)$/m.exec(m.text.split("\n")[1] ?? "") ?? [];
  return { ok: true, read_rows: m.log.read_rows, marks: m.log.selected_marks, parts: m.log.selected_parts, result: `${s}/${c}`, explain: plan.ok ? explainLine(plan.text) : { error: plan.error } };
}

async function load(server) {
  await run(server, `DROP DATABASE IF EXISTS ${DB}`);
  await run(server, `CREATE DATABASE ${DB}`);
  await run(server, CREATE);
  await run(server, `SYSTEM STOP MERGES ${T}`);
  for (let part = 0; part < PARTS; part++) await run(server, FILL((part * ROWS) / PARTS, ROWS / PARTS));
  const [parts] = await rows(server, `SELECT count() AS parts, sum(rows) AS rows, sum(marks) AS marks FROM system.parts WHERE database = '${DB}' AND table = 'trades' AND active`);
  return Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Number(v)]));
}

/** A request to a path of its own (a predefined handler), measured from the query log. */
async function viaHandler(server, path, params) {
  const queryId = newId("e8h");
  const query = [["query_id", queryId], ...Object.entries(cold), ...Object.entries(params).map(([k, v]) => [`param_${k}`, v])];
  const response = await fetch(`${server.url}${path}?${query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`, { method: "POST", body: "" });
  const text = await response.text();
  const code = Number(response.headers.get("x-clickhouse-exception-code") ?? /^Code: (\d+)\./.exec(text)?.[1] ?? NaN);
  if (response.status !== 200 || !Number.isNaN(code)) return { ok: false, status: response.status, code: Number.isNaN(code) ? null : code, error: firstLine(text) };
  await run(server, "SYSTEM FLUSH LOGS");
  const [log] = await rows(server, `SELECT read_rows, ProfileEvents['SelectedMarks'] AS marks FROM system.query_log WHERE query_id = '${queryId}' AND type = 'QueryFinish' AND event_date >= yesterday()`);
  return { ok: true, read_rows: Number(log.read_rows), marks: Number(log.marks), result: text.trim().replace("\t", "/") };
}

for (const server of SERVERS) {
  const v = await version(server);
  process.stderr.write(`${server.id} ${v}\n`);
  const parts = await load(server);
  const analyzer = await hasSetting(server, "enable_analyzer");
  out.servers[server.id] = { version: v, parts, has_enable_analyzer: analyzer };
  // The query condition cache remembers which granules a predicate ruled out, so the second run of a
  // predicate selects fewer marks than the first whether or not anything was folded. It is off throughout.
  cold = (await hasSetting(server, "use_query_condition_cache")) ? { use_query_condition_cache: 0 } : {};
  out.servers[server.id].every_query_ran_with = cold;
  const profiles = [{}, ...(analyzer ? [{ enable_analyzer: 0 }, { enable_analyzer: 1 }] : [])];

  // ---- the index half: every form against its specialised form ----
  for (const settings of profiles) {
    for (const form of FORMS) {
      for (const set of [1, 0]) {
        const params = { [FLAG]: form.flag[set], sym: set ? SYM : "" };
        const flagged = await probe(server, SELECT(form.where), params, settings);
        const special = await probe(server, SELECT(SPECIALISED[form.context][set]), set ? { sym: SYM } : {}, settings);
        out.index.push({ server: server.id, settings, form: form.id, label: form.label, note: form.note ?? null, set, flagged, specialised: special, same_marks: sameIndex(flagged, special), same_result: flagged.ok && special.ok && flagged.result === special.result });
      }
    }
    // Two optional parameters, every combination.
    for (const [a, b] of [[1, 1], [1, 0], [0, 1], [0, 0]]) {
      const params = { _chdf_set_sym: a, sym: a ? SYM : "", _chdf_set_from: b, from: b ? FROM : "1970-01-01 00:00:00.000" };
      const flagged = await probe(server, SELECT(TWO), params, settings);
      const where = [a ? "sym = {sym:String}" : "", b ? "ts >= {from:DateTime64(3, 'UTC')}" : ""].filter(Boolean).join(" AND ");
      const special = await probe(server, SELECT(where), { ...(a ? { sym: SYM } : {}), ...(b ? { from: FROM } : {}) }, settings);
      out.index.push({ server: server.id, settings, form: "two", label: TWO, note: `sym ${a ? "set" : "omitted"}, from ${b ? "set" : "omitted"}`, set: `${a}${b}`, flagged, specialised: special, same_marks: sameIndex(flagged, special), same_result: flagged.ok && special.ok && flagged.result === special.result });
    }
    // A list parameter; its zero value is the empty list.
    for (const set of [1, 0]) {
      const flagged = await probe(server, SELECT(LIST), { _chdf_set_syms: set, syms: set ? "['S0042','S0500','S0999']" : "[]" }, settings);
      const special = await probe(server, SELECT(set ? "sym IN {syms:Array(String)}" : ""), set ? { syms: "['S0042','S0500','S0999']" } : {}, settings);
      out.index.push({ server: server.id, settings, form: "list", label: LIST, note: null, set, flagged, specialised: special, same_marks: sameIndex(flagged, special), same_result: flagged.ok && special.ok && flagged.result === special.result });
    }
  }

  // ---- the same form on each seal target ----
  await run(server, `CREATE VIEW ${DB}.q_flagged AS ${SELECT(`(${f8} = 0 OR ${CRITERION})`)}`);
  await run(server, `CREATE VIEW ${DB}.q_present AS ${SELECT(CRITERION)}`);
  await run(server, `CREATE VIEW ${DB}.q_absent AS ${SELECT("")}`);
  const direct = async (where, params) => {
    const p = await probe(server, SELECT(where), params, {});
    return p.ok ? { ok: true, read_rows: p.read_rows, marks: p.marks, result: p.result } : p;
  };
  const view = async (call) => {
    const p = await probe(server, `SELECT * FROM ${DB}.${call}`, {}, {});
    return p.ok ? { ok: true, read_rows: p.read_rows, marks: p.marks, result: p.result } : p;
  };
  const targets = {
    direct: {
      "flagged, set": () => direct(`(${f8} = 0 OR ${CRITERION})`, { [FLAG]: 1, sym: SYM }),
      "specialised, set": () => direct(CRITERION, { sym: SYM }),
      "flagged, omitted": () => direct(`(${f8} = 0 OR ${CRITERION})`, { [FLAG]: 0, sym: "" }),
      "specialised, omitted": () => direct("", {}),
    },
    views: {
      "flagged, set": () => view(`q_flagged(${FLAG} = 1, sym = '${SYM}')`),
      "specialised, set": () => view(`q_present(sym = '${SYM}')`),
      "flagged, omitted": () => view(`q_flagged(${FLAG} = 0, sym = '')`),
      "specialised, omitted": () => view("q_absent"),
    },
    handlers: {
      "flagged, set": () => viaHandler(server, "/q/flagged", { [FLAG]: 1, sym: SYM }),
      "specialised, set": () => viaHandler(server, "/q/present", { sym: SYM }),
      "flagged, omitted": () => viaHandler(server, "/q/flagged", { [FLAG]: 0, sym: "" }),
      "specialised, omitted": () => viaHandler(server, "/q/absent", {}),
    },
  };
  for (const [target, cases] of Object.entries(targets)) for (const [name, go] of Object.entries(cases)) out.targets.push({ server: server.id, target, case: name, ...(await go()) });

  // ---- the rejection half: an unset substitution on each target ----
  const reject = async (target, what, go) => {
    const a = await go();
    out.rejections.push({ server: server.id, target, what, rejected: !a.ok, code: a.code ?? null, error: a.error ?? null, ...(a.ok ? { answered: (a.text ?? a.result ?? "").trim().slice(0, 80) } : {}) });
  };
  const flaggedSql = SELECT(`(${f8} = 0 OR ${CRITERION})`);
  await reject("direct", "a query with one substitution, nothing sent", () => ask(server, "SELECT {x:UInt8} AS x"));
  await reject("direct", "specialised form, value not sent", () => ask(server, SELECT(CRITERION)));
  await reject("direct", "flagged form, flag 0, value not sent", () => ask(server, flaggedSql, { params: { [FLAG]: 0 } }));
  await reject("direct", "flagged form, flag not sent, value sent", () => ask(server, flaggedSql, { params: { sym: SYM } }));
  await reject("direct", "flagged form, nothing sent", () => ask(server, flaggedSql));
  await reject("direct", "flagged form, flag 0, value sent as the empty string (accepted: the control)", () => ask(server, flaggedSql, { params: { [FLAG]: 0, sym: "" } }));
  await reject("direct", "flagged form under EXPLAIN, flag 0, value not sent", () => ask(server, `EXPLAIN ${flaggedSql}`, { params: { [FLAG]: 0 } }));
  await reject("views", "flagged view, flag 0, value not given", () => ask(server, `SELECT * FROM ${DB}.q_flagged(${FLAG} = 0)`));
  await reject("views", "flagged view, flag not given, value given", () => ask(server, `SELECT * FROM ${DB}.q_flagged(sym = '${SYM}')`));
  await reject("views", "flagged view, no arguments", () => ask(server, `SELECT * FROM ${DB}.q_flagged`));
  await reject("views", "specialised view, no arguments", () => ask(server, `SELECT * FROM ${DB}.q_present`));
  await reject("views", "flagged view, flag 0, value given as the empty string (accepted: the control)", () => ask(server, `SELECT * FROM ${DB}.q_flagged(${FLAG} = 0, sym = '')`));
  await reject("handlers", "flagged handler, flag 0, value not sent", () => viaHandler(server, "/q/flagged", { [FLAG]: 0 }));
  await reject("handlers", "flagged handler, flag not sent, value sent", () => viaHandler(server, "/q/flagged", { sym: SYM }));
  await reject("handlers", "flagged handler, nothing sent", () => viaHandler(server, "/q/flagged", {}));
  await reject("handlers", "specialised handler, nothing sent", () => viaHandler(server, "/q/present", {}));
  await reject("handlers", "flagged handler, flag 0, value sent as the empty string (accepted: the control)", () => viaHandler(server, "/q/flagged", { [FLAG]: 0, sym: "" }));

  await run(server, `DROP DATABASE ${DB}`);
}

// ---- the embedded engine: the index half, default settings ---------------------
try {
  const { Session } = await import("chdb");
  const session = new Session();
  const v = session.query("SELECT version()", "TabSeparated").trim();
  process.stderr.write(`embedded ${v}\n`);
  session.query(`CREATE DATABASE ${DB}`, "Null");
  session.query(CREATE, "Null");
  session.query(`SYSTEM STOP MERGES ${T}`, "Null");
  for (let part = 0; part < PARTS; part++) session.query(FILL((part * ROWS) / PARTS, ROWS / PARTS), "Null");
  out.servers.embedded = { version: v, rows_read_from: "statistics.rows_read of FORMAT JSON; marks from EXPLAIN indexes = 1" };
  const probeEmbedded = (sql, params) => {
    try {
      const answer = JSON.parse(session.queryBind(sql, params, "JSON"));
      const plan = explainLine(session.queryBind(`EXPLAIN indexes = 1 ${sql}`, params, "TabSeparatedRaw"));
      return { ok: true, read_rows: Number(answer.statistics.rows_read), marks: plan.granules ? Number(plan.granules.split("/")[0]) : null, result: `${answer.data[0].s}/${answer.data[0].c}`, explain: plan };
    } catch (error) {
      const text = String(error.message ?? error);
      return { ok: false, code: Number(/Code: (\d+)/.exec(text)?.[1] ?? NaN), error: text.split("\n")[0].slice(0, 300) };
    }
  };
  for (const form of FORMS) {
    for (const set of [1, 0]) {
      const flagged = probeEmbedded(SELECT(form.where), { [FLAG]: form.flag === BOOL ? Boolean(set) : set, sym: set ? SYM : "" });
      const special = probeEmbedded(SELECT(SPECIALISED[form.context][set]), set ? { sym: SYM } : {});
      out.index.push({ server: "embedded", settings: {}, form: form.id, label: form.label, note: form.note ?? null, set, flagged, specialised: special, same_marks: flagged.ok && special.ok && flagged.read_rows === special.read_rows, same_result: flagged.ok && special.ok && flagged.result === special.result });
    }
  }
  const unset = probeEmbedded("SELECT {x:UInt8} AS s, 1 AS c", {});
  out.rejections.push({ server: "embedded", target: "direct", what: "a query with one substitution, nothing bound", rejected: !unset.ok, code: unset.code ?? null, error: unset.error ?? null });
  session.query(`DROP DATABASE ${DB}`, "Null");
} catch (error) {
  out.servers.embedded = { not_run: String(error.message ?? error).split("\n")[0] };
  process.stderr.write(`embedded: ${out.servers.embedded.not_run}\n`);
}

// One measurement a line, the form's text kept once: the file stays small enough to read.
out.forms = Object.fromEntries(out.index.map((x) => [x.form, x.label]));
const slim = (p) => (p.ok ? { read_rows: p.read_rows, marks: p.marks, result: p.result, key: p.explain?.used ? `${p.explain.condition} ${p.explain.granules}` : null } : { code: p.code, error: p.error });
out.index = out.index.map(({ label, flagged, specialised, ...x }) => ({ ...x, flagged: slim(flagged), specialised: slim(specialised) }));
const lines = (value) => (Array.isArray(value) ? `[\n${value.map((x) => `  ${JSON.stringify(x)}`).join(",\n")}\n ]` : JSON.stringify(value));
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(new URL("./results/results.json", import.meta.url), `{\n${Object.entries(out).map(([k, v]) => ` ${JSON.stringify(k)}: ${lines(v)}`).join(",\n")}\n}\n`);
process.stderr.write(`${out.index.length} index comparisons, ${out.targets.length} target runs, ${out.rejections.length} rejection checks\n`);
