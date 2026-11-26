// E6: where declared constraints can be read from, on the baseline and the newest server.
//
//   node experiments/E6/run.mjs        # a few seconds; writes results/results.json and prints a summary
//
// For each engine: which sources exist, what each prints for every table of corpus.mjs, whether
// parse.mjs reads the table definition to the same answer as system.constraints where that exists,
// whether every recognised shape survives a trip through the server, and what an identity with
// fewer privileges sees.

import { deepStrictEqual } from "node:assert";
import { SERVERS, ask, json, run, version, machine, save } from "../lib/ch.mjs";
import { extractConstraints, recognise, print, naiveExtract } from "./parse.mjs";
import { DB, TABLES, MALFORMED, QUIRK, storedName } from "./corpus.mjs";

const same = (a, b) => {
  try {
    deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
};

/** An engine as two functions: a statement that must work, and a query that may fail. */
const overHttp = (server) => ({
  id: server.id,
  exec: (sql) => run(server, sql),
  query: async (sql, options) => {
    const answer = await ask(server, sql, { ...options, format: "JSON" });
    return answer.ok ? { ok: true, data: JSON.parse(answer.text).data } : { ok: false, code: answer.code, error: answer.error };
  },
  version: () => version(server),
});

async function embedded() {
  const { Session } = await import("chdb");
  const session = new Session();
  const query = async (sql) => {
    try {
      return { ok: true, data: JSON.parse(session.query(sql, "JSON") || '{"data":[]}').data };
    } catch (error) {
      const text = String(error.message ?? error);
      return { ok: false, code: Number(/Code: (\d+)/.exec(text)?.[1] ?? NaN), error: text.split("\n")[0].slice(0, 300) };
    }
  };
  return { id: "embedded", exec: async (sql) => void session.query(sql, "Null"), query, version: async () => session.query("SELECT version()", "TabSeparated").trim() };
}

const out = { experiment: "E6", ran: new Date().toISOString().slice(0, 10), machine: machine(), engines: {}, corpus: {}, refusals: [], privileges: {} };

async function measure(engine) {
  const result = { version: await engine.version(), sources: {}, tables: {}, checks: {} };
  await engine.exec(`DROP DATABASE IF EXISTS ${DB}`);
  await engine.exec(`CREATE DATABASE ${DB}`);
  for (const t of TABLES) {
    await engine.exec(t.sql);
    for (const statement of t.after ?? []) await engine.exec(statement);
  }

  // ---- which sources exist ----
  const systemConstraints = await engine.query("SELECT name, type FROM system.columns WHERE database = 'system' AND table = 'constraints' ORDER BY position");
  const hasTable = systemConstraints.ok && systemConstraints.data.length > 0;
  result.sources["system.constraints"] = hasTable ? { exists: true, columns: systemConstraints.data.map((c) => `${c.name} ${c.type}`) } : { exists: false, error: (await engine.query("SELECT * FROM system.constraints LIMIT 1")).error };
  const info = await engine.query("SELECT DISTINCT lower(name) AS name FROM system.tables WHERE lower(database) = 'information_schema' ORDER BY name");
  result.sources.information_schema = { tables: info.ok ? info.data.map((r) => r.name) : [], ...Object.fromEntries(await Promise.all(["table_constraints", "check_constraints"].map(async (name) => [name, (await engine.query(`SELECT * FROM information_schema.${name} LIMIT 1`)).ok]))) };
  const refs = await engine.query(`SELECT count() AS c FROM information_schema.referential_constraints`);
  result.sources.information_schema.referential_constraints_rows = refs.ok ? Number(refs.data[0].c) : null;
  const keyUse = await engine.query(`SELECT count() AS c FROM information_schema.key_column_usage WHERE table_schema = '${DB}'`);
  result.sources.information_schema.key_column_usage_rows_for_corpus = keyUse.ok ? Number(keyUse.data[0].c) : null;
  const tableColumns = await engine.query("SELECT name FROM system.columns WHERE database = 'system' AND table = 'tables' AND name ILIKE '%constraint%'");
  result.sources["system.tables constraint columns"] = tableColumns.ok ? tableColumns.data.map((r) => r.name) : [];

  // ---- every corpus table, from every source ----
  const failures = [];
  let naiveWrong = 0;
  let recognised = 0;
  let keptAsText = 0;
  let roundTrips = 0;
  let sameText = 0;
  for (const t of TABLES) {
    const definition = (await engine.query(`SELECT create_table_query FROM system.tables WHERE database = '${DB}' AND name = '${t.name}'`)).data[0].create_table_query;
    const shown = (await engine.query(`SHOW CREATE TABLE ${DB}.${t.name}`)).data[0].statement;
    const fromDefinition = extractConstraints(definition);
    const fromShow = extractConstraints(shown);
    const fromSystem = hasTable ? (await engine.query(`SELECT name, toString(type) AS type, expression FROM system.constraints WHERE database = '${DB}' AND table = '${t.name}'`)).data : null;
    const entry = { constraints: fromDefinition.map((c) => ({ ...c, shape: recognise(c.expression)?.shape ?? null })), definition_bytes: definition.length, show_create_is_one_line: !shown.includes("\n") };
    result.tables[t.name] = entry;

    // The definition gives the names and kinds the corpus declared, in order.
    if (!same(fromDefinition.map((c) => [c.name, c.type]), t.expect.map(([name, type]) => [storedName(name), type]))) failures.push(`${t.name}: names or kinds differ from what was declared`);
    // SHOW CREATE TABLE and create_table_query parse to the same constraints.
    if (!same(fromShow, fromDefinition)) failures.push(`${t.name}: SHOW CREATE TABLE and create_table_query disagree`);
    // Where the server has the table, it is the oracle: name, kind and expression text, exactly.
    if (fromSystem && !same(fromSystem, fromDefinition)) failures.push(`${t.name}: the parser disagrees with system.constraints`);
    // The control: a regular expression on the same text.
    const naive = naiveExtract(definition);
    if (!same(naive, fromDefinition)) naiveWrong++;
    entry.naive_agrees = same(naive, fromDefinition);

    // Recognition, and a trip through the server for each recognised shape.
    for (const [i, c] of fromDefinition.entries()) {
      const expected = t.expect[i]?.[3] ?? null;
      const shape = recognise(c.expression);
      if ((shape?.shape ?? null) !== expected) failures.push(`${t.name}.${c.name}: recognised as ${shape?.shape ?? "text"}, expected ${expected ?? "text"}: ${c.expression}`);
      if (!shape) {
        keptAsText++;
        continue;
      }
      recognised++;
      if (!same(recognise(print(shape)), shape)) failures.push(`${t.name}.${c.name}: print does not round-trip`);
      if (t.name !== "shapes" && t.name !== "text_comparisons") continue;
      // Give the printed shape back to the server: it must store the text it stored the first time.
      await engine.exec(`DROP TABLE IF EXISTS ${DB}.rt`);
      const columns = definition.slice(definition.indexOf("(") + 1, definition.indexOf(", CONSTRAINT "));
      await engine.exec(`CREATE TABLE ${DB}.rt (${columns}, CONSTRAINT rt ${c.type} ${print(shape)}) ENGINE = Memory`);
      const again = extractConstraints((await engine.query(`SELECT create_table_query FROM system.tables WHERE database = '${DB}' AND name = 'rt'`)).data[0].create_table_query);
      // The same shape must come back. The text need not: the printer puts the column on the left, flattens a
      // nested AND and drops brackets, and the two servers keep different brackets for the same DDL.
      if (again.length === 1 && same(recognise(again[0].expression), shape)) roundTrips++;
      else failures.push(`${t.name}.${c.name}: the server stored ${again[0]?.expression} for ${print(shape)}, which is not the shape of ${c.expression}`);
      if (again[0]?.expression === c.expression) sameText++;
    }
  }
  await engine.exec(`DROP TABLE IF EXISTS ${DB}.rt`);

  // ---- a pair of constraints the server will not hold together ----
  const quirk = await engine.query(QUIRK);
  result.quirk = quirk.ok ? { created: true } : { created: false, code: quirk.code, error: quirk.error };
  await engine.exec(`DROP TABLE IF EXISTS ${DB}.quirk`);

  // ---- every other table the server has: the parser must read each, and agree with the oracle ----
  const all = (await engine.query("SELECT database, name, create_table_query FROM system.tables WHERE create_table_query != ''")).data;
  let read = 0;
  let found = 0;
  for (const t of all) {
    try {
      found += extractConstraints(t.create_table_query).length;
      read++;
    } catch (error) {
      failures.push(`${t.database}.${t.name}: ${error.message}`);
    }
  }
  const total = hasTable ? Number((await engine.query("SELECT count() AS c FROM system.constraints")).data[0].c) : null;
  if (total !== null && total !== found) failures.push(`system.constraints has ${total} rows, the parser found ${found}`);

  result.checks = { failures, tables_in_corpus: TABLES.length, constraints_recognised: recognised, constraints_kept_as_text: keptAsText, server_round_trips: roundTrips, round_trips_with_identical_text: sameText, naive_control_wrong_on_tables: naiveWrong, definitions_read_on_server: read, of: all.length, constraints_found_on_server: found, system_constraints_rows: total };
  return result;
}

async function privileges(server) {
  const names = ["exp_e6_table", "exp_e6_column", "exp_e6_ro", "exp_e6_none", "exp_e6_show", "exp_e6_granted"];
  for (const name of names) await run(server, `DROP USER IF EXISTS ${name}`);
  await run(server, "CREATE USER exp_e6_table");
  await run(server, `GRANT SELECT ON ${DB}.shapes TO exp_e6_table`);
  await run(server, "CREATE USER exp_e6_column");
  await run(server, `GRANT SELECT(venue) ON ${DB}.shapes TO exp_e6_column`);
  await run(server, "CREATE USER exp_e6_ro SETTINGS readonly = 1");
  await run(server, `GRANT SELECT ON ${DB}.shapes TO exp_e6_ro`);
  await run(server, "CREATE USER exp_e6_none");
  await run(server, "CREATE USER exp_e6_show");
  await run(server, `GRANT SHOW TABLES ON ${DB}.shapes TO exp_e6_show`);
  // The table grant, and SELECT on system.constraints itself where the server has it.
  await run(server, "CREATE USER exp_e6_granted");
  await run(server, `GRANT SELECT ON ${DB}.shapes TO exp_e6_granted`);
  const grantable = await ask(server, "GRANT SELECT ON system.constraints TO exp_e6_granted");
  const seen = { "GRANT SELECT ON system.constraints": grantable.ok ? "ok" : `error ${grantable.code}` };
  for (const user of names) {
    const tables = await ask(server, `SELECT count() AS c, any(length(create_table_query)) AS bytes FROM system.tables WHERE database = '${DB}' AND name = 'shapes'`, { user, format: "JSON" });
    const show = await ask(server, `SHOW CREATE TABLE ${DB}.shapes`, { user, format: "JSON" });
    const sys = await ask(server, `SELECT count() AS c FROM system.constraints WHERE database = '${DB}' AND table = 'shapes'`, { user, format: "JSON" });
    const others = await ask(server, `SELECT count() AS c FROM system.tables WHERE database = '${DB}' AND name != 'shapes'`, { user, format: "JSON" });
    const cell = (a, pick) => (a.ok ? pick(JSON.parse(a.text).data) : `error ${a.code}`);
    seen[user] = {
      "system.tables: rows for the table": cell(tables, (d) => Number(d[0].c)),
      "system.tables: create_table_query bytes": cell(tables, (d) => Number(d[0].bytes)),
      "SHOW CREATE TABLE": cell(show, (d) => (d.length === 1 ? "ok" : "empty")),
      "system.constraints: rows for the table": cell(sys, (d) => Number(d[0].c)),
      "system.tables: rows for tables it has no grant on": cell(others, (d) => Number(d[0].c)),
      "system.constraints: rows for tables it has no grant on": cell(await ask(server, `SELECT count() AS c FROM system.constraints WHERE database = '${DB}' AND table != 'shapes'`, { user, format: "JSON" }), (d) => Number(d[0].c)),
      ...(show.ok ? {} : { "SHOW CREATE TABLE error": show.error }),
      ...(sys.ok ? {} : { "system.constraints error": sys.error }),
    };
  }
  for (const name of names) await run(server, `DROP USER IF EXISTS ${name}`);
  return seen;
}

const engines = SERVERS.map(overHttp);
try {
  engines.push(await embedded());
} catch (error) {
  out.engines.embedded = { not_run: String(error.message ?? error).split("\n")[0] };
}

for (const engine of engines) {
  out.engines[engine.id] = await measure(engine);
  const server = SERVERS.find((s) => s.id === engine.id);
  if (server) out.privileges[engine.id] = await privileges(server);
}

// Do the two servers print the same text for the same DDL?
const expressions = (id) => Object.fromEntries(Object.entries(out.engines[id].tables).map(([name, t]) => [name, t.constraints.map((c) => [c.name, c.type, c.expression])]));
out.corpus.baseline_and_newest_print_the_same = same(expressions("baseline"), expressions("newest"));
if (out.engines.embedded?.tables) out.corpus.embedded_and_newest_print_the_same = same(expressions("embedded"), expressions("newest"));
out.corpus.stored = out.engines.baseline.tables;
out.corpus.printed_differently_by_newest = Object.entries(expressions("newest")).flatMap(([table, list]) => list.filter((c, i) => c[2] !== expressions("baseline")[table][i][2]).map((c, i) => ({ table, name: c[0], baseline: expressions("baseline")[table].find((b) => b[0] === c[0])[2], newest: c[2] })));
out.corpus.shapes_agree_across_servers = same(...["baseline", "newest"].map((id) => Object.values(out.engines[id].tables).map((t) => t.constraints.map((c) => recognise(c.expression)))));

// Statements the parser must refuse.
for (const [why, statement] of MALFORMED) {
  let refused = null;
  try {
    extractConstraints(statement);
  } catch (error) {
    refused = error.message;
  }
  out.refusals.push({ why, statement, refused });
}

for (const engine of engines) await engine.exec(`DROP DATABASE IF EXISTS ${DB}`);

// The stored text is the same on every engine (checked above), so it is kept once.
for (const id of Object.keys(out.engines)) if (out.engines[id].tables) out.engines[id].tables = Object.fromEntries(Object.entries(out.engines[id].tables).map(([name, t]) => [name, { constraints: t.constraints.length, naive_agrees: t.naive_agrees, show_create_is_one_line: t.show_create_is_one_line }]));

save(new URL("./results/results.json", import.meta.url).pathname, out);

let bad = 0;
for (const [id, e] of Object.entries(out.engines)) {
  if (!e.checks) continue;
  console.log(`${id} ${e.version}: system.constraints ${e.sources["system.constraints"].exists ? "exists" : "is absent"}; ${e.checks.constraints_recognised} recognised, ${e.checks.constraints_kept_as_text} kept as text, ${e.checks.server_round_trips} server round trips; ${e.checks.definitions_read_on_server}/${e.checks.of} definitions read; control wrong on ${e.checks.naive_control_wrong_on_tables}/${e.checks.tables_in_corpus} tables; ${e.checks.failures.length} failures`);
  for (const f of e.checks.failures) console.log(`  FAIL ${f}`);
  bad += e.checks.failures.length;
}
const notRefused = out.refusals.filter((r) => r.refused === null);
console.log(`${out.refusals.length - notRefused.length}/${out.refusals.length} malformed statements refused; the two servers print the same text: ${out.corpus.baseline_and_newest_print_the_same}`);
for (const r of notRefused) console.log(`  FAIL not refused: ${r.why}`);
process.exitCode = bad + notRefused.length ? 1 : 0;
