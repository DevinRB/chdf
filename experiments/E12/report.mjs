// results/*.json as tables: results/tables.md. Run after run.mjs and chdf.ts.
//
//   node experiments/E12/report.mjs

import { readFileSync, writeFileSync } from "node:fs";
import { n, table } from "../lib/ch.mjs";

const read = (name) => JSON.parse(readFileSync(new URL(`./results/${name}.json`, import.meta.url), "utf8"));
const [servers, semantics, embedded, flags, settings, data, floats, catalog, compatibility] = ["servers", "semantics", "embedded", "flags", "settings", "data", "floats", "catalog", "compatibility"].map(read);

const code = (text) => `\`${String(text).replace(/\|/g, "\\|")}\``;
const cell = (text) => String(text).replace(/\|/g, "\\|").replace(/\n/g, " ");
const lines = [];
const say = (...text) => lines.push(...text, "");

say("# E12: the raw tables", `Written by \`report.mjs\` from \`results/*.json\`. The reading of them is in \`../README.md\`.`);

// ---- the servers ---------------------------------------------------------------------------------------------

const where = { play: "play.clickhouse.com", cloud: "sql-clickhouse.clickhouse.com", embedded: "embedded (chdb)" };
say("## The servers", `Asked ${servers.ranAt}.`);
const each = (of) => [...Object.values(servers.servers).map(of)];
say(
  table(
    ["", ...Object.keys(servers.servers).map((id) => where[id]), where.embedded],
    [
      ["version", ...each((s) => s.version), embedded.version],
      ["user", ...each((s) => code(s.user)), "—"],
      ["statements an hour, by the address they come from", ...each((s) => n(s.quota_statements_an_hour)), "—"],
      ["`readonly`", ...each((s) => s.readonly), "0"],
      ["`compatibility`", ...each((s) => (s.compatibility ? code(s.compatibility) : "not set")), "not set"],
      ["`cloud_mode`, and table engines", ...each((s) => `${s.cloud_mode}; ${Number(s.shared_engine_tables) ? `${s.shared_engine_tables} \`Shared*\` tables` : `${s.replicated_engine_tables} \`Replicated*\` tables`}`), "—"],
      ["databases, tables, columns", ...each((s) => `${s.databases}, ${s.tables}, ${n(s.columns)}`), "—"],
      ["distinct column types", ...each((s) => s.distinct_types), "—"],
      ["rows in all tables", ...each((s) => n(s.rows)), "—"],
      ["largest table, rows", ...each((s) => n(s.largest_table_rows)), "—"],
      ["`max_rows_to_read`, and what happens past it", ...each((s) => `${n(s.max_rows_to_read)}, \`${s.read_overflow_mode}\``), "—"],
      ["`max_result_rows`", ...each((s) => n(s.max_result_rows)), "—"],
      ["`enable_analyzer`", ...each((s) => `${s.analyzer_setting_says} Asked for 0, it is \`${s.analyzer_after_asking_for_0}\``), "obsolete as well"],
    ],
  ),
);

// ---- the probes ----------------------------------------------------------------------------------------------

const shown = (answer) => {
  if (!answer) return "not asked: the statement changes a setting, and `readonly = 1` forbids that";
  if (answer.error) return `**error ${answer.code}**: ${cell(answer.error.slice(0, 150))}`;
  return answer.rows.map((row) => Object.entries(row).map(([name, value]) => `${name} ${code(value === null ? "NULL" : value)}`).join(", ")).join(" / ");
};
const local = new Map(embedded.probes.map((probe) => [probe.id, probe.answer]));
const TYPES = ["Int8", "Int16", "Int32", "Int64", "Int128", "Int256", "UInt8", "UInt16", "UInt32", "UInt64", "UInt128", "UInt256"];

say("## The probes", `${semantics.probes.length} statements, each a constant or a \`values()\` table, asked ${semantics.ranAt} of both services and ${embedded.ranAt} of the embedded engine. A statement that changes a setting is not asked of play.`);
let disagreements = 0;
const unexpected = [];
for (const issue of [...new Set(semantics.probes.map((probe) => probe.issue))]) {
  say(`### For #${issue}`);
  for (const probe of semantics.probes.filter((p) => p.issue === issue)) {
    const answers = { ...probe.answers, embedded: local.get(probe.id) };
    const texts = Object.entries(answers).map(([id, answer]) => [id, JSON.stringify(answer.rows ?? answer.code)]);
    const same = new Set(texts.map(([, text]) => text)).size === 1;
    if (!same) disagreements++;
    say(`**${probe.row}: ${cell(probe.title)}** (\`${probe.id}\`)`);
    if (probe.raises !== Object.values(answers).some((answer) => answer.error)) unexpected.push(probe.id);
    if (probe.id === "mod-types") {
      const row = answers.play.rows[0];
      say(`The same on ${same ? "all three" : "not all"} servers. Rows are the dividend, columns the divisor.`);
      say(table(["%", ...TYPES], TYPES.map((a) => [a, ...TYPES.map((b) => row[`${a} % ${b}`])])));
      continue;
    }
    say("```sql", probe.sql, "```");
    if (Object.keys(probe.params).length) say(`Parameters: ${Object.entries(probe.params).map(([name, value]) => `${name} = ${code(value)}`).join(", ")}`);
    if (same) say(`${Object.keys(answers).length === 3 ? "All three servers" : `Cloud and embedded`}: ${shown(Object.values(answers)[0])}`);
    else say(...Object.entries(answers).map(([id, answer]) => `- ${where[id]}: ${shown(answer)}`));
  }
}
say(`Statements whose answers differ between servers: ${disagreements}. Statements refused that were expected to answer, or answered that were expected to be refused: ${unexpected.length ? unexpected.join(", ") : "none"}.`);

// ---- presence flags ------------------------------------------------------------------------------------------

say("## Presence flags and the guard on the flags alone (#125 row 1, O-23)", `Asked ${flags.ranAt}. \`EXPLAIN indexes = 1 SELECT sum(bid) FROM <table> WHERE <form>\`: nothing is read. The table is the same currency-pair data on both services, ${n(Object.values(flags.servers)[0].rows)} rows ordered by \`(${Object.values(flags.servers)[0].sorting_key})\`. Granules are selected/all.`);
const ids = Object.keys(servers.servers);
say(
  table(
    ["Form", ...ids.flatMap((id) => [`${where[id]}: granules`, "condition the key was given"]), "Must equal"],
    flags.servers[ids[0]].forms.map((form, i) => [
      cell(form.id),
      ...ids.flatMap((id) => {
        const found = flags.servers[id].forms[i];
        return [found.granules ?? "none read", code(found.condition ?? found.error)];
      }),
      form.like ?? "—",
    ]),
  ),
);
say(...ids.map((id) => `- ${where[id]}, \`${flags.servers[id].table}\` (\`${flags.servers[id].engine}\`). A substitution left unset while its flag is 0: ${flags.servers[id].unsetSubstitution === "accepted" ? "accepted" : `error ${flags.servers[id].unsetSubstitution.code}, "${cell(flags.servers[id].unsetSubstitution.error.split(" (")[0])}"`}.`));
for (const id of ids) {
  const plain = flags.servers[id].stringKey;
  if (!plain) continue;
  say(`The key of those tables is a \`LowCardinality(String)\`. On ${where[id]} the conditional form was asked again on \`${plain.table}\`, whose key is \`${plain.key}\`:`);
  say(table(["Form", "Granules", "Condition the key was given"], plain.forms.map((form) => [cell(form.id), form.granules ?? "none read", code(form.condition ?? form.error)])));
}
// The check a reader would make by eye, made here: every form that names what it must equal does.
const broken = [];
for (const id of ids) {
  const by = new Map(flags.servers[id].forms.map((form) => [form.id, form]));
  const all = by.get("beside an and, omitted").granules;
  for (const form of flags.servers[id].forms) {
    if (!form.like) continue;
    const want = form.like === "everything" ? all : form.like === "nothing" ? null : by.get(form.like).granules;
    if (form.granules !== want) broken.push(`${id}: ${form.id} selected ${form.granules}, not ${want}`);
  }
}
say(broken.length ? `**Not equal:** ${broken.join("; ")}` : `Every form that names what it must equal selects exactly those granules, on both services (${flags.servers[ids[0]].forms.filter((form) => form.like).length} forms each).`);

// ---- settings ------------------------------------------------------------------------------------------------

say("## What each identity may change (#15), and what a browser may read", `Asked ${settings.ranAt}. A setting that was tried was asked for a value other than the one it has. The Cloud service allows 60 statements an hour, so there only ${settings.triedWhereTheQuotaIsSmall.map(code).join(", ")} were tried, and for the rest the answer is the \`readonly\` column of \`system.settings\`, which the tried ones agree with.`);
const names = settings.servers.play.rows.map((row) => row.name);
say(
  table(
    ["Setting", ...ids.flatMap((id) => [`${where[id]}: value`, "a change is"])],
    names.map((name) => [code(name), ...ids.flatMap((id) => { const row = settings.servers[id].rows.find((r) => r.name === name); return [row.value === null ? "—" : code(row.value === "" ? "''" : row.value) + (row.max && row.max !== "\\N" && row.max !== null ? ` (max ${n(row.max)})` : ""), row.result]; })]),
  ),
);
say(
  table(
    ["", ...ids.map((id) => where[id])],
    [
      ["settings this identity may change, of all", ...ids.map((id) => `${n(settings.servers[id].changeable.changeable)} of ${n(settings.servers[id].changeable.settings)}`)],
      ["`use_query_cache` with every overflow mode at `throw`", ...ids.map((id) => settings.servers[id].queryCacheWithThrowModes)],
      ["headers a page of another origin may read", ...ids.map((id) => cell(settings.servers[id].success.headers["access-control-expose-headers"] ?? "none"))],
      ["`access-control-allow-origin`", ...ids.map((id) => code(settings.servers[id].success.headers["access-control-allow-origin"] ?? "none"))],
      ["a failed query under `wait_end_of_query=1`", ...ids.map((id) => `HTTP ${settings.servers[id].failure.status}, exception code ${settings.servers[id].failure.headers["x-clickhouse-exception-code"] ?? "absent"}, tag ${settings.servers[id].failure.headers["x-clickhouse-exception-tag"] ?? "absent"}`)],
      ["response compression, unasked", ...ids.map((id) => code(settings.servers[id].success.headers["content-encoding"] ?? "none"))],
      ["`Authorization: Bearer` with a token that is none", ...ids.map((id) => `HTTP ${settings.servers[id].bearer.status}: ${cell(settings.servers[id].bearer.says.replace(/^Code: \d+\. DB::Exception: /, ""))}`)],
      ["hosts that answered, of the requests that asked", ...ids.map((id) => `${settings.servers[id].hostsSeen} of ${settings.servers[id].requestsThatNamedTheirHost}`)],
      ["`clusterAllReplicas`", ...ids.map((id) => settings.servers[id].replicasByClusterFunction)],
    ],
  ),
);

// ---- on the data ---------------------------------------------------------------------------------------------

const mean = data.mean.runs[0];
const sum = BigInt(mean.exact_sum);
const rows = BigInt(mean.trades);
const exact = `${sum / rows}.${String(((sum % rows) * 10n ** 6n) / rows).padStart(6, "0")}`;
const day = (ms) => new Date(Number(ms)).toISOString().slice(0, 10);
const seen = (name) => [...new Set(data.mean.runs.map((run) => run[name]))];
say("## The mean of a timestamp on the hosted trades table (#110, `mean-overflow`)", `Asked ${data.ranAt} of \`${data.mean.table}\` on the Cloud service, \`WHERE ${data.mean.where}\`: ${n(mean.trades)} rows, the same in each of ${data.mean.runs.length} runs of one statement (${seen("exact_sum").length === 1 && seen("trades").length === 1 ? "the exact sum did not move" : "**the table changed between runs**"}). \`t\` is a \`UInt64\` of milliseconds.`);
say(
  table(
    ["", "Value", "As a date"],
    [
      ["first and last `t`", `${n(mean.first_t)} to ${n(mean.last_t)}`, `${day(mean.first_t)} to ${day(mean.last_t)}`],
      ["the exact sum", n(mean.exact_sum), ""],
      ["2^64", n((2n ** 64n).toString()), ""],
      ["the sum in 64 bits", n(mean.sum_in_64_bits), ""],
      ["the exact mean", exact, day(sum / rows)],
      ["`avgOrNull(t)`, as `mean` is lowered today", seen("mean_as_lowered").join(", "), day(Number(mean.mean_as_lowered))],
      [`\`avgOrNull(toUInt128(t))\`, ${data.mean.runs.length} runs`, seen("mean_over_wide_sum").join(", "), day(Number(mean.mean_over_wide_sum))],
      [`\`avgOrNull(toFloat64(t))\`, ${data.mean.runs.length} runs`, seen("mean_through_float").join(", "), day(Number(mean.mean_through_float))],
    ],
    ["l", "r", "l"],
  ),
);
say("What each form costs where nothing is read from disk: 100 million generated integers, in milliseconds by the server's own clock. The services are shared, so the fastest run is the figure and every run is shown.");
say(table(["Form", ...ids.flatMap((id) => [`${where[id]}: fastest`, "every run"])], Object.entries(data.meanCost).map(([name, by]) => [name, ...ids.flatMap((id) => [by[id].fastest, by[id].runs.join(", ")])]), ["l", "r", "l", "r", "l"]));

say("## The two formulas of `pctChange` on real prices (#114)", `One hour of \`stockhouse.trades\`, ${data.pctChangeWindow.from} to ${data.pctChangeWindow.to}, in the order ${data.pctChangeWindow.order}. A pair is a trade and the one before it. The two formulas are \`p / prev - 1\` and \`(p - prev) / prev\`.`);
say(
  table(
    ["Symbol", "Pairs", "Price moved", "The two formulas give different floats", "Within a factor of two", "Largest relative difference", "Median", "Largest change"],
    data.pctChange.map((row) => [row.sym, n(row.pairs), n(row.price_moved), n(row.formulas_differ), n(row.within_a_factor_of_two), Number(row.largest_relative_difference).toExponential(1), Number(row.median_relative_difference).toExponential(1), `${(Number(row.largest_change) * 100).toFixed(2)} %`]),
    ["l", "r", "r", "r", "r", "r", "r", "r"],
  ),
);

// ---- floats --------------------------------------------------------------------------------------------------

say("## A float sent as text, under each server's `precise_float_parsing` (L8, decision 0023)", `Asked ${floats.ranAt}: ${n(floats.servers.play.sent)} \`Float64\` values from a fixed generator, bound as \`{l:Array(Float64)}\` in their shortest decimal text, compared by the bits the server says it received.`);
say(table(["", ...ids.map((id) => where[id])], [["`precise_float_parsing`", ...ids.map((id) => floats.servers[id].precise_float_parsing)], ["arrived as another value", ...ids.map((id) => `${floats.servers[id].arrivedAsAnotherValue} of ${n(floats.servers[id].sent)}`)]]));

// ---- the catalog ---------------------------------------------------------------------------------------------

say("## chdf's pull against the two catalogs (#120)", `Asked ${catalog.ranAt}: the three statements of \`src/pull.ts\` over every database but the system ones, then \`snapshotOf()\` and \`catalog()\`. The limit of \`catalog()\` is ${n(catalog.maxEntries)} counted entries.`);
const list = (counts) => Object.entries(counts).map(([name, count]) => `${cell(name)} ${count}`).join(", ") || "none";
const per = (of) => ids.map((id) => of(catalog.servers[id], catalog.servers[id].census));
say(
  table(
    ["", ...ids.map((id) => where[id])],
    [
      ["the tables statement", ...per((s) => (s.statements.tables.rows ? `${s.statements.tables.rows} rows, ${n(s.statements.tables.bytes)} bytes, ${s.statements.tables.ms} ms` : `error ${s.statements.tables.code}`))],
      ["the columns statement", ...per((s) => (s.statements.columns.rows ? `${n(s.statements.columns.rows)} rows, ${n(s.statements.columns.bytes)} bytes, ${s.statements.columns.ms} ms` : `error ${s.statements.columns.code}`))],
      ["the dictionaries statement", ...per((s) => (s.statements.dictionaries.code ? `**error ${s.statements.dictionaries.code}**: needs \`SELECT ON system.dictionaries\`` : `${s.statements.dictionaries.rows} rows`))],
      ["dictionaries the same identity sees in `system.tables`, with a definition it can read, and their columns in `system.columns`", ...per((s) => `${s.dictionariesInSystemTables.listed}, ${s.dictionariesInSystemTables.with_a_readable_definition}, ${s.dictionariesInSystemTables.columns}`)],
      ["`snapshotOf()` read", ...per((s) => s.snapshotOf)],
      ["`catalog()` on the snapshot as pulled", ...per((s) => cell(s.catalogAsPulled))],
      ["tables with no column", ...per((_, c) => c.tablesWithNoColumn.join(", ") || "none")],
      ["`catalog()` without them", ...per((s) => s.catalogWithoutTablesOfNoColumn)],
      ["the snapshot as JSON", ...per((_, c) => `${n(c.jsonBytes)} bytes`)],
      ["copies of it that load before `E-CATALOG-SIZE`", ...per((s, c) => `${s.copiesUnderTheLimit}, which is ${n(s.copiesUnderTheLimit * c.columns)} columns`)],
      ["tables, columns", ...per((_, c) => `${c.tables}, ${n(c.columns)}`)],
      ["engines", ...per((_, c) => list(c.engines))],
      ["opaque columns, by the head of the type", ...per((_, c) => `${Object.values(c.opaqueColumns).reduce((a, b) => a + b, 0)}: ${list(c.opaqueColumns)}`)],
      ["`LowCardinality` columns", ...per((_, c) => c.lowCardinalityColumns)],
      ["nullable columns", ...per((_, c) => c.nullableColumns)],
      ["float columns", ...per((_, c) => c.floatColumns)],
      ["integer columns, and unsigned among them", ...per((_, c) => `${n(c.integerColumns)}, ${n(c.unsignedIntegerColumns)}`)],
      ["Enum columns, by how they are numbered", ...per((_, c) => `${c.enumColumns}: ${list(c.enumNumbering)}`)],
      ["an Enum not numbered 1..n", ...per((_, c) => code(c.enumExamples[0] ?? "none"))],
      ["columns with a closed list; inferred dimensions", ...per((_, c) => `${c.closedLists}; ${c.inferredDimensions}`)],
      ["constraints, recognised, and their shapes", ...per((_, c) => `${c.constraints}, ${c.constraintsRecognised}: ${list(c.constraintShapes)}`)],
      ["sorting-key entries that are expressions", ...per((_, c) => `${c.sortingKeyEntriesThatAreExpressions}${c.sortingKeyExpressionExamples.length ? `, such as ${c.sortingKeyExpressionExamples.slice(0, 3).map(code).join(", ")}` : ""}`)],
      ["columns named with a dot", ...per((_, c) => c.columnsNamedWithADot)],
      ["tables whose name begins with a dot", ...per((_, c) => c.tablesNamedWithALeadingDot.map(code).join(", ") || "none")],
      ["rows of the largest table", ...per((_, c) => n(c.largestTableRows))],
    ],
  ),
);

const dog = catalog.servers.cloud?.dogfood;
if (dog) {
  say("### chdf, used on the catalog it pulled", "One chain on the Cloud catalog's own table, compiled by chdf from the snapshot and run on the service:");
  say("```ts", dog.chain, "```");
  say("```sql", dog.sql, "```");
  say(`Parameters: ${dog.params.map((param) => `${param.name} = ${code(param.value)} as ${code(param.type)}`).join(", ")}. Plan hash ${code(dog.planHash)}.`);
  say(dog.answer.error ? `**error ${dog.answer.code}**: ${cell(dog.answer.error)}` : `Answer: ${Object.entries(dog.answer).map(([name, value]) => `${name} ${code(value)}`).join(", ")}. As dates: first ${day(dog.answer.first_t)}, last ${day(dog.answer.last_t)}, mean ${day(Number(dog.answer.mean_t))}.`);
}

// ---- compatibility -------------------------------------------------------------------------------------------

say("## What `compatibility` holds back on the Cloud service", `Asked ${compatibility.ranAt}. The service has \`compatibility = '${compatibility.cloudCompatibility}'\`. The embedded engine (${compatibility.embeddedVersion}) lists ${compatibility.defaultsChangedSince} session settings whose default changed after that version; ${compatibility.presentOnCloud} of them exist on the service, and **${compatibility.heldAtAnotherValue} have another value there than the embedded engine's default**. The whole list is in \`compatibility.json\`. Those that touch a type, a parse or a result:`);
say(`The answer of the probes that differs for it is the type of a month bucket. On the embedded engine, by \`compatibility\`: ${Object.entries(compatibility.monthBucketOnEmbeddedUnderCompatibility).map(([version, type]) => `${version === "not set" ? "not set" : code(version)} gives ${code(type)}`).join(", ")}. The setting behind it is ${code(compatibility.settingBehindIt.name)}, whose default went from ${compatibility.settingBehindIt.before} to ${compatibility.settingBehindIt.after} in ${compatibility.settingBehindIt.version}: so the 26.8 baseline answers as the Cloud service does.`);
const touching = /null|enum|date|time|cast|decimal|float|tuple|array_count|variant|json_quote|http_write|count_matches|group_by_all/;
say(table(["Setting", "Cloud service", "Embedded default", "Changed in", "Why it changed"], compatibility.held.filter((row) => touching.test(row.name) && !/timeout|parquet|iceberg|delta|csv|pretty|runtime_filter|s3_|azure|cache|lightweight|insert/.test(row.name)).map((row) => [code(row.name), code(row.cloud), code(row.embedded), row.changedIn, cell(row.why.slice(0, 110))])));

writeFileSync(new URL("./results/tables.md", import.meta.url), lines.join("\n").replace(/\n{3,}/g, "\n\n"));
console.log(`results/tables.md: ${lines.length} lines; ${disagreements} probes differ between servers; ${broken.length} flag forms off`);
