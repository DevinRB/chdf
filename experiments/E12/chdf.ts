// E12: the sections that need chdf's own code.
//
//   NODE_USE_ENV_PROXY=1 node experiments/E12/chdf.ts [embedded] [catalog] [compatibility]      6 statements to the Cloud service
//
//   embedded        the probes of probes.mjs on the embedded engine, the one every commit is tested on
//   catalog         chdf's pull (the statements of src/pull.ts) against both hosted catalogs, into
//                   snapshotOf() and catalog(), with a census of what real catalogs hold; and one chain
//                   built on the Cloud catalog, compiled by chdf and run there. The committed results
//                   were recorded at commit 339aa66, when the pull was three statements; it follows
//                   STATEMENTS, so run again it sends the two of decision 0033
//   compatibility   which defaults the hosted Cloud service holds at an older value than the embedded engine
//
// The snapshots themselves are not kept: the census is.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine, httpRequest, parseRows } from "../../dogfood/engine.ts";
import { MAX_ENTRIES, catalog, versionOf } from "../../src/catalog.ts";
import { count, wireParams } from "../../src/index.ts";
import { STATEMENTS, snapshotOf, type Row } from "../../src/pull.ts";
import type { CatalogSnapshot, ChDtype, TableInfo } from "../../spec/contracts.ts";
// @ts-expect-error a module of plain JavaScript, shared with run.mjs
import { PROBES } from "./probes.mjs";

const ALL = [
  { id: "play", base: "https://explorer@play.clickhouse.com/" },
  { id: "cloud", base: "https://demo@sql-clickhouse.clickhouse.com/" },
] as const;
/** `E12_ONLY=play` asks one of them (hosted.mjs). */
const HOSTED = ALL.filter((server) => !process.env["E12_ONLY"] || server.id === process.env["E12_ONLY"]);
/** Statements sent so far, by server: what a run costs of each quota (hosted.mjs). */
const sent: Record<string, number> = { play: 0, cloud: 0 };

const stamp = (): string => new Date().toISOString().replace(/\.\d+Z$/, "Z");
function save(name: string, value: unknown): void {
  mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
  writeFileSync(new URL(`./results/${name}.json`, import.meta.url), `${JSON.stringify(value, null, 1)}\n`);
}
const first = (error: unknown): string =>
  String((error as Error)?.message ?? error)
    .split("\n")[0]!
    .replace(/\s*\(version [^)]*\)\s*$/, "")
    .slice(0, 300);

async function ask(base: string, sql: string, params: Record<string, unknown> = {}) {
  sent[ALL.find((server) => server.base === base)!.id]!++;
  const request = httpRequest(base, sql, params);
  const started = performance.now();
  const send = (): Promise<Response> => fetch(request.url, { method: "POST", headers: request.headers, body: request.body });
  // A request whose pooled connection was closed under it is sent once more: every statement here only reads.
  const response = await send().catch(send);
  const text = await response.text();
  const code = response.headers.get("x-clickhouse-exception-code");
  return { ok: response.status === 200 && !code, code: code ? Number(code) : null, text, ms: Math.round(performance.now() - started) };
}
const rows = async (base: string, sql: string, params: Record<string, unknown> = {}): Promise<Row[]> => {
  const got = await ask(base, sql, params);
  if (!got.ok) throw new Error(first(got.text));
  return parseRows(got.text);
};

// ---- the probes, on the embedded engine --------------------------------------------------------------------

/** One embedded engine a process: it holds one data directory at a time. */
let engine: Engine | undefined;
const local = (): Engine => (engine ??= new Engine({ profile: {}, reset: false }));

function embedded(): void {
  const db = local();
  const probes = (PROBES as { id: string; sql: string; params?: Record<string, string> }[]).map((probe) => {
    try {
      return { id: probe.id, answer: { rows: db.query(probe.sql, probe.params ?? {}) } };
    } catch (error) {
      const why = first(error).replace(/^.*?(Code: \d+)/, "$1");
      return { id: probe.id, answer: { code: Number(/Code: (\d+)/.exec(why)?.[1] ?? 0), error: why.replace(/^Code: \d+\. DB::Exception: /, "") } };
    }
  });
  save("embedded", { ranAt: stamp(), version: db.version(), probes });
}

// ---- the pull, against real catalogs ------------------------------------------------------------------------

const bare = (dtype: ChDtype): ChDtype => (dtype.kind === "nullable" || dtype.kind === "lowCardinality" ? bare(dtype.inner) : dtype);
const tally = <T>(items: readonly T[], key: (item: T) => string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
};

function census(snapshot: CatalogSnapshot) {
  const tables = snapshot.tables;
  const columns = tables.flatMap((table) => table.columns.map((column) => ({ ...column, of: table })));
  const enums = columns.filter((column) => bare(column.dtype).kind === "enum");
  const numbering = (dtype: ChDtype): string => {
    const numbers = dtype.kind === "enum" ? dtype.members.map((member) => member[1]) : [];
    if (numbers.every((n, i) => n === i + 1)) return "1..n";
    if (numbers.every((n, i) => n === i)) return "0..n-1";
    return "another numbering";
  };
  const integers = columns.filter((column) => bare(column.dtype).kind === "int");
  const constraints = tables.flatMap((table) => table.constraints);
  const expressions = tables.flatMap((table) => table.sortingKey.filter((key) => !table.columns.some((column) => column.name === key)));
  return {
    tables: tables.length,
    columns: columns.length,
    engines: tally(tables, (table) => table.engine),
    tablesWithNoColumn: tables.filter((table) => table.columns.length === 0).map((table) => `${table.database}.${table.table} (${table.engine})`),
    tablesNamedWithALeadingDot: tables.filter((table) => table.table.startsWith(".")).map((table) => table.table.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<uuid>")),
    opaqueColumns: tally(columns.filter((column) => column.dtype.kind === "opaque"), (column) => column.typeText.replace(/\(.*$/s, "(…)")),
    lowCardinalityColumns: columns.filter((column) => column.dtype.kind === "lowCardinality").length,
    nullableColumns: columns.filter((column) => column.dtype.kind === "nullable" || (column.dtype.kind === "lowCardinality" && column.dtype.inner.kind === "nullable")).length,
    floatColumns: columns.filter((column) => bare(column.dtype).kind === "float").length,
    integerColumns: integers.length,
    unsignedIntegerColumns: integers.filter((column) => { const dtype = bare(column.dtype); return dtype.kind === "int" && !dtype.signed; }).length,
    enumColumns: enums.length,
    enumNumbering: tally(enums, (column) => numbering(bare(column.dtype))),
    enumExamples: enums.filter((column) => numbering(bare(column.dtype)) !== "1..n").slice(0, 3).map((column) => `${column.of.database}.${column.of.table}.${column.name}: ${column.typeText.slice(0, 96)}`),
    columnsNamedWithADot: columns.filter((column) => column.name.includes(".")).length,
    constraints: constraints.length,
    constraintsRecognised: constraints.filter((constraint) => constraint.recognised).length,
    constraintShapes: tally(constraints, (constraint) => `${constraint.kind.toUpperCase()} ${constraint.expression}`),
    sortingKeyEntriesThatAreExpressions: expressions.length,
    sortingKeyExpressionExamples: [...new Set(expressions)].slice(0, 6),
    closedLists: columns.filter((column) => column.domain.list?.standing === "closed").length,
    inferredDimensions: tables.reduce((n, table) => n + (table.roles.inferred.dimensions?.length ?? 0), 0),
    largestTableRows: tables.reduce((most, table) => (BigInt(table.rows ?? "0") > most ? BigInt(table.rows ?? "0") : most), 0n).toString(),
    jsonBytes: JSON.stringify(snapshot).length,
  };
}

/** How many copies of a snapshot's tables `catalog()` loads before it refuses the size: what the limit is worth in tables like these. */
function copiesThatFit(snapshot: CatalogSnapshot, tables: readonly TableInfo[]): number {
  let fits = 0;
  for (let copies = 1; copies <= 2_000; copies = copies < 8 ? copies + 1 : Math.ceil(copies * 1.1)) {
    const many = Array.from({ length: copies }, (_, i) => tables.map((table) => ({ ...table, database: `${table.database}_${i}` }))).flat();
    try {
      catalog({ ...snapshot, tables: many, catalogVersion: versionOf(many) });
      fits = copies;
    } catch {
      break;
    }
  }
  return fits;
}

async function pulled(): Promise<void> {
  const servers: Record<string, unknown> = {};
  for (const server of HOSTED) {
    const named = await rows(server.base, "SELECT name, version() AS version FROM system.databases WHERE name NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema') ORDER BY name");
    const version = named[0]!["version"]!;
    const databases = named.map((row) => row["name"]!);
    const answers: Record<string, Row[]> = {};
    const statements: Record<string, unknown> = {};
    for (const [name, sql] of Object.entries(STATEMENTS)) {
      const got = await ask(server.base, sql, { databases });
      answers[name] = got.ok ? parseRows(got.text) : [];
      statements[name] = got.ok ? { rows: answers[name]!.length, bytes: got.text.length, ms: got.ms } : { code: got.code, error: first(got.text) };
    }
    const whole = { serverVersion: version, pulledAt: stamp(), tables: answers["tables"]!, columns: answers["columns"]! };
    let snapshot: CatalogSnapshot;
    let read: string;
    try {
      snapshot = snapshotOf(whole);
      read = "every table";
    } catch (error) {
      read = `refused whole: ${first(error)}`;
      const good = whole.tables.filter((table) => {
        try {
          snapshotOf({ ...whole, tables: [table], columns: whole.columns.filter((column) => column["database"] === table["database"] && column["table"] === table["name"]) });
          return true;
        } catch {
          return false;
        }
      });
      snapshot = snapshotOf({ ...whole, tables: good, columns: whole.columns.filter((column) => good.some((table) => column["database"] === table["database"] && column["table"] === table["name"])) });
    }
    const load = (value: CatalogSnapshot): string => {
      const started = performance.now();
      try {
        catalog(value);
        return `loaded in ${Math.round(performance.now() - started)} ms`;
      } catch (error) {
        return first(error);
      }
    };
    const kept = snapshot.tables.filter((table) => table.columns.length > 0);
    // What an identity refused `system.dictionaries` can still read of a dictionary: its row in system.tables, with its definition.
    const dictionaries = await rows(
      server.base,
      "SELECT count() AS listed, countIf(create_table_query LIKE 'CREATE DICTIONARY%PRIMARY KEY%') AS with_a_readable_definition, (SELECT count() FROM system.columns WHERE (database, table) IN (SELECT database, name FROM system.tables WHERE engine = 'Dictionary') AND database IN {databases:Array(String)}) AS columns FROM system.tables WHERE engine = 'Dictionary' AND database IN {databases:Array(String)}",
      { databases },
    );
    // chdf used on what it pulled: the mean of the trade time, as a chain on the catalog's own table, compiled and run.
    let dogfood: unknown;
    if (server.id === "cloud") {
      const chain = `catalog.db.stockhouse.trades.filter((r) => r.sym.isIn(["NVDA", "TSLA", "AAPL"])).agg((r) => ({ trades: count(), first_t: r.t.min(), last_t: r.t.max(), mean_t: r.t.mean() }))`;
      type Column = { isIn(values: readonly string[]): unknown; min(): unknown; max(): unknown; mean(): unknown };
      type Frame = { filter(by: (r: Record<string, Column>) => unknown): Frame; agg(of: (r: Record<string, Column>) => Record<string, unknown>): Frame; sql(): { sql: string; params: readonly { name: string; type: string; value: unknown }[]; planHash: string } };
      const model = catalog({ ...snapshot, tables: kept, catalogVersion: versionOf(kept) }) as { db: Record<string, Record<string, Frame>> };
      const compiled = model.db["stockhouse"]!["trades"]!
        .filter((r) => r["sym"]!.isIn(["NVDA", "TSLA", "AAPL"]))
        .agg((r) => ({ trades: count(), first_t: r["t"]!.min(), last_t: r["t"]!.max(), mean_t: r["t"]!.mean() }))
        .sql();
      const got = await ask(server.base, compiled.sql, wireParams(compiled as never));
      dogfood = { chain, sql: compiled.sql, params: compiled.params, planHash: compiled.planHash, answer: got.ok ? parseRows(got.text)[0] : { code: got.code, error: first(got.text) } };
    }
    servers[server.id] = {
      version,
      databases: databases.length,
      ...(dogfood ? { dogfood } : {}),
      statements,
      snapshotOf: read,
      catalogAsPulled: load(snapshot),
      catalogWithoutTablesOfNoColumn: load({ ...snapshot, tables: kept, catalogVersion: versionOf(kept) }),
      copiesUnderTheLimit: copiesThatFit(snapshot, kept),
      dictionariesInSystemTables: dictionaries[0],
      census: census(snapshot),
    };
  }
  save("catalog", { ranAt: stamp(), maxEntries: MAX_ENTRIES, servers });
}

// ---- what `compatibility` holds back on the hosted Cloud service --------------------------------------------

async function compatibility(): Promise<void> {
  const db = local();
  const cloud = ALL[1].base;
  // One statement: every setting of the service with its value, and what `compatibility` is. The embedded engine
  // lists every change of a default by version; the Cloud identity may not read that table.
  const service = await rows(cloud, "SELECT name, value, getSetting('compatibility') AS compatibility FROM system.settings");
  const pinned = service[0]!["compatibility"]!;
  const [major, minor] = pinned.split(".").map(Number);
  const changes = db.query(
    `SELECT version, c.1 AS name, c.2 AS before, c.3 AS after, c.4 AS why FROM system.settings_changes ARRAY JOIN changes AS c WHERE type = 'Session' AND toUInt32(splitByChar('.', version)[1]) * 100 + toUInt32(splitByChar('.', version)[2]) > ${major! * 100 + minor!} ORDER BY toUInt32(splitByChar('.', version)[1]), toUInt32(splitByChar('.', version)[2]), name`,
  );
  const names = [...new Set(changes.map((change) => change["name"]!))];
  const mine = new Map(db.query("SELECT name, value FROM system.settings").map((row) => [row["name"]!, row["value"]!]));
  const theirs = new Map(service.map((row) => [row["name"]!, row["value"]!]));
  const held = names
    .filter((name) => theirs.has(name) && theirs.get(name) !== mine.get(name))
    .map((name) => {
      const last = changes.filter((change) => change["name"] === name).at(-1)!;
      return { name, cloud: theirs.get(name), embedded: mine.get(name), changedIn: last["version"], why: String(last["why"]).slice(0, 160) };
    });
  // The one answer of the probes that differs for it, asked of the embedded engine under each compatibility: the type
  // of a month bucket. The setting behind it changed its default in 26.11, so the 26.8 baseline answers as 25.5 does.
  const month = "toTypeName(toStartOfInterval(toDateTime('2026-12-31 20:10:05', 'UTC'), INTERVAL 1 MONTH, 'UTC')) AS type";
  const monthBucket = Object.fromEntries(["", pinned, "26.8"].map((version) => [version || "not set", db.query(`SELECT ${month}${version ? ` SETTINGS compatibility = '${version}'` : ""}`)[0]!["type"]]));
  const behind = db.query("SELECT version, c.1 AS name, c.2 AS before, c.3 AS after FROM system.settings_changes ARRAY JOIN changes AS c WHERE c.1 = 'to_start_of_interval_preserves_argument_type'")[0] ?? null;
  save("compatibility", { ranAt: stamp(), cloudCompatibility: pinned, embeddedVersion: db.version(), defaultsChangedSince: names.length, presentOnCloud: names.filter((name) => theirs.has(name)).length, heldAtAnotherValue: held.length, monthBucketOnEmbeddedUnderCompatibility: monthBucket, settingBehindIt: behind, held });
}

const SECTIONS: Record<string, () => void | Promise<void>> = { embedded, catalog: pulled, compatibility };
const asked = process.argv.slice(2);
for (const name of asked.length ? asked : Object.keys(SECTIONS)) {
  if (!SECTIONS[name]) throw new Error(`no section ${name}: ${Object.keys(SECTIONS).join(", ")}`);
  const before = { ...sent };
  await SECTIONS[name]!();
  console.log(`${name}: ${ALL.map((server) => `${sent[server.id]! - before[server.id]!} statements to ${server.id}`).join(", ")}`);
}
