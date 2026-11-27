// E13: the pull of decision 0033 (two statements, and a dictionary read from its definition) on the two hosted
// catalogs E12 measured.
//
//   NODE_USE_ENV_PROXY=1 node experiments/E13/run.ts        3 statements to each service
//
// Each service is asked for its databases and its version, and then the two statements of src/pull.ts. The rows go
// through snapshotOf() and catalog(). Nothing is created on either service, and the snapshots are not kept: the
// census in results/pull.json is.
//
// Both services refuse `system.dictionaries` (E12), so the reading of a dictionary cannot be held to that table
// here, as test/catalog.test.ts holds it on the embedded engine. It is held to `system.columns`, which the second
// statement already reads and which lists a dictionary's columns: every name the definition declares must be one
// `system.columns` lists and the other way round, with the same type, apart from a flat dictionary's key, which
// that table gives as `UInt64` whatever was declared (E12).

import { mkdirSync, writeFileSync } from "node:fs";
import { httpRequest, parseRows } from "../../dogfood/engine.ts";
import { catalog } from "../../src/catalog.ts";
import { STATEMENTS, dictionaryOf, snapshotOf, type Row } from "../../src/pull.ts";

const SERVERS = [
  { id: "play", base: "https://explorer@play.clickhouse.com/", hourly: 3000 },
  { id: "cloud", base: "https://demo@sql-clickhouse.clickhouse.com/", hourly: 60 },
] as const;

const first = (error: unknown): string => String((error as Error)?.message ?? error).split("\n")[0]!.replace(/\s*\(version [^)]*\)\s*$/, "").slice(0, 300);
const tally = <T>(items: readonly T[], of: (item: T) => string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const item of items) out[of(item)] = (out[of(item)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
};

async function ask(base: string, sql: string, params: Record<string, unknown> = {}): Promise<{ rows: Row[]; bytes: number; ms: number }> {
  const request = httpRequest(base, sql, params);
  const started = performance.now();
  const send = (): Promise<Response> => fetch(request.url, { method: "POST", headers: request.headers, body: request.body });
  // A request whose pooled connection was closed under it is sent once more: every statement here only reads.
  const response = await send().catch(send);
  const text = await response.text();
  const code = response.headers.get("x-clickhouse-exception-code");
  if (response.status !== 200 || code) throw new Error(`${code ?? response.status}: ${first(text)}`);
  return { rows: parseRows(text), bytes: text.length, ms: Math.round(performance.now() - started) };
}

const out: Record<string, unknown> = { asked: new Date().toISOString().replace(/\.\d+Z$/, "Z"), statementsToEachService: 3 };
for (const server of SERVERS) {
  const named = await ask(server.base, "SELECT name, version() AS version FROM system.databases WHERE name NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema') ORDER BY name");
  const databases = named.rows.map((row) => row["name"]!);
  const version = named.rows[0]!["version"]!;
  const tables = await ask(server.base, STATEMENTS.tables, { databases });
  const columns = await ask(server.base, STATEMENTS.columns, { databases });
  const whole = { serverVersion: version, pulledAt: out["asked"] as string, tables: tables.rows, columns: columns.rows };

  // Each dictionary on its own first, so that one that cannot be read is named and does not hide the others.
  const listed = tables.rows.filter((row) => row["engine"] === "Dictionary");
  const read = listed.map((row) => {
    const name = `${row["database"]}.${row["name"]}`;
    const definition = row["definition"] ?? "";
    const layout = /\bLAYOUT\((\w+)/.exec(definition)?.[1] ?? "(none)";
    if (!definition) return { name, layout, outcome: "left out: the definition is withheld" };
    try {
      const made = dictionaryOf(definition);
      if (!made) return { name, layout, outcome: "left out: a table over a dictionary" };
      // Held to system.columns, which lists a dictionary's columns too.
      const listedColumns = new Map(columns.rows.filter((column) => column["database"] === row["database"] && column["table"] === row["name"]).map((column) => [column["name"]!, column["type"]!]));
      const bounds = /\bRANGE\(MIN (\S+) MAX (\S+)\)/.exec(definition);
      const declared = new Map([...made.keys, ...made.attributes]);
      const missing = [...listedColumns.keys()].filter((column) => !declared.has(column) && !(bounds && [bounds[1], bounds[2]].some((bound) => bound!.replace(/^`|`$/g, "") === column)));
      const extra = [...declared.keys()].filter((column) => !listedColumns.has(column));
      const otherType = [...declared].filter(([column, type]) => listedColumns.has(column) && listedColumns.get(column) !== type).map(([column, type]) => `${column}: declared ${type}, system.columns ${listedColumns.get(column)}`);
      return {
        name, layout, outcome: "read",
        keys: made.keys.map(([column, type]) => `${column} ${type}`),
        attributes: made.attributes.length,
        attributeTypes: tally(made.attributes, ([, type]) => type.replace(/'[^']*'/g, "'…'")),
        range: bounds ? `${bounds[1]} to ${bounds[2]}` : undefined,
        columnsOfSystemColumnsTheReadingLacks: missing,
        columnsOfTheReadingSystemColumnsLacks: extra,
        typesThatDiffer: otherType,
      };
    } catch (error) {
      return { name, layout, outcome: `REFUSED: ${first(error)}`, definition: definition.slice(0, 600) };
    }
  });

  let snapshotOutcome: string;
  let loaded = "(no snapshot)";
  let counts: Record<string, unknown> = {};
  try {
    const snapshot = snapshotOf(whole);
    snapshotOutcome = "every table and every dictionary";
    const inSnapshot = new Set(snapshot.tables.map((table) => `${table.database}.${table.table}`));
    const leftOut = tables.rows.filter((row) => row["engine"] !== "Dictionary" && !inSnapshot.has(`${row["database"]}.${row["name"]}`)).map((row) => `${row["database"]}.${row["name"]} (${row["engine"]})`);
    counts = { tables: snapshot.tables.length, columns: snapshot.tables.reduce((n, table) => n + table.columns.length, 0), dictionariesInSnapshot: snapshot.dictionaries.length, tablesLeftOutForHavingNoColumn: leftOut, jsonBytes: JSON.stringify(snapshot).length };
    const started = performance.now();
    try {
      catalog(snapshot);
      loaded = `loaded whole in ${Math.round(performance.now() - started)} ms`;
    } catch (error) {
      loaded = `REFUSED: ${first(error)}`;
    }
  } catch (error) {
    snapshotOutcome = `REFUSED: ${first(error)}`;
  }
  out[server.id] = {
    version,
    databases: databases.length,
    statements: { databases: { rows: named.rows.length, ms: named.ms }, tables: { rows: tables.rows.length, bytes: tables.bytes, ms: tables.ms }, columns: { rows: columns.rows.length, bytes: columns.bytes, ms: columns.ms } },
    snapshotOf: snapshotOutcome,
    ...counts,
    catalog: loaded,
    dictionariesListed: listed.length,
    dictionariesByOutcome: tally(read, (one) => one.outcome.replace(/:.*/, "")),
    dictionariesByLayout: tally(read, (one) => one.layout),
    dictionaries: read,
  };
}
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(new URL("./results/pull.json", import.meta.url), `${JSON.stringify(out, null, 1)}\n`);
console.log(JSON.stringify(out, null, 1).slice(0, 6000));
