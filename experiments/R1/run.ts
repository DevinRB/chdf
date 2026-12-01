// Experiment R1 (issue #235, spec §8.5 †):
// Evaluate the three M2 hypothesis inference rules (`eventTime`, `entityKeys`, `measure: additive`)
// against ClickHouse `system` tables, canonical ClickHouse example dataset schemas, and this
// repository's own tables (`dogfood` and `fixtures/discovery`).
//
// Usage: CHDF_ENGINE_URL=http://127.0.0.1:28123 node experiments/R1/run.ts

import { writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";
import * as dogfood from "../../dogfood/tables.ts";
import { pull } from "../../tools/pull.ts";
import { tokens } from "../../src/pull.ts";
import type { CatalogSnapshot, ChDtype, ColumnInfo, TableInfo } from "../../spec/contracts.ts";

const EXAMPLE_DB = "r1_examples";

const EXAMPLES: readonly { readonly name: string; readonly ddl: string; readonly expected: { readonly eventTime: string | null; readonly entityKeys: readonly string[] | null; readonly additive: readonly string[] } }[] = [
  {
    name: "uk_price_paid",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.uk_price_paid (price UInt32, date Date, postcode1 LowCardinality(String), postcode2 LowCardinality(String), type Enum8('terraced' = 1, 'semi-detached' = 2, 'detached' = 3, 'flat' = 4, 'other' = 0), is_new UInt8, addr1 String, addr2 String) ENGINE = MergeTree ORDER BY (postcode1, postcode2, addr1, addr2)`,
    expected: { eventTime: null, entityKeys: null, additive: [] },
  },
  {
    name: "ontime",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.ontime (Year UInt16, Quarter UInt8, Month UInt8, DayofMonth UInt8, FlightDate Date, Reporting_Airline LowCardinality(String), DepDelay Int32) ENGINE = MergeTree ORDER BY (Year, Quarter, Month, DayofMonth, FlightDate, Reporting_Airline)`,
    expected: { eventTime: "FlightDate", entityKeys: ["Year", "Quarter", "Month", "DayofMonth"], additive: [] },
  },
  {
    name: "nyc_taxi",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.nyc_taxi (trip_id UInt32, pickup_datetime DateTime('UTC'), dropoff_datetime DateTime('UTC'), passenger_count UInt8, trip_distance Float32, fare_amount Float32) ENGINE = MergeTree ORDER BY (pickup_datetime, dropoff_datetime)`,
    expected: { eventTime: null, entityKeys: null, additive: [] },
  },
  {
    name: "github_events",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.github_events (event_type Enum8('PushEvent' = 1, 'WatchEvent' = 2), repo_name LowCardinality(String), created_at DateTime('UTC'), actor_login LowCardinality(String), add_lines UInt32) ENGINE = MergeTree ORDER BY (event_type, repo_name, created_at)`,
    expected: { eventTime: "created_at", entityKeys: ["event_type", "repo_name"], additive: [] },
  },
  {
    name: "clickbench_hits",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.clickbench_hits (WatchID Int64, EventTime DateTime('UTC'), EventDate Date, CounterID Int32, UserID Int64, URL String) ENGINE = MergeTree PARTITION BY toYYYYMM(EventDate) ORDER BY (CounterID, EventDate, intHash32(UserID), EventTime)`,
    expected: { eventTime: null, entityKeys: null, additive: [] },
  },
  {
    name: "hackernews",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.hackernews (id UInt32, type Enum8('story' = 1, 'comment' = 2), by LowCardinality(String), time DateTime('UTC'), score Int32) ENGINE = MergeTree ORDER BY (type, time)`,
    expected: { eventTime: "time", entityKeys: ["type"], additive: [] },
  },
  {
    name: "wikistat",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.wikistat (time DateTime('UTC'), project LowCardinality(String), path String, hits UInt64) ENGINE = MergeTree ORDER BY (path, time)`,
    expected: { eventTime: "time", entityKeys: ["path"], additive: [] },
  },
  {
    name: "noaa",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.noaa (station_id LowCardinality(String), date Date, tempAvg Int32, precipitation Int32) ENGINE = MergeTree ORDER BY (station_id, date)`,
    expected: { eventTime: "date", entityKeys: ["station_id"], additive: [] },
  },
  {
    name: "otel_traces",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.otel_traces (Timestamp DateTime64(9, 'UTC'), TraceId String, SpanId String, ServiceName LowCardinality(String), SpanName LowCardinality(String), Duration Int64) ENGINE = MergeTree PARTITION BY toDate(Timestamp) ORDER BY (ServiceName, SpanName, toUnixTimestamp(Timestamp), TraceId)`,
    expected: { eventTime: "Timestamp", entityKeys: ["ServiceName", "SpanName"], additive: [] },
  },
  {
    name: "otel_logs",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.otel_logs (Timestamp DateTime64(9, 'UTC'), TimestampTime DateTime('UTC'), ServiceName LowCardinality(String), SeverityText LowCardinality(String), Body String) ENGINE = MergeTree PARTITION BY toDate(TimestampTime) ORDER BY (ServiceName, SeverityText, toUnixTimestamp(TimestampTime), TimestampTime)`,
    expected: { eventTime: "TimestampTime", entityKeys: ["ServiceName", "SeverityText"], additive: [] },
  },
  {
    name: "cell_towers",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.cell_towers (radio Enum8('GSM' = 1, 'LTE' = 2), mcc UInt16, net UInt16, created DateTime('UTC'), samples UInt32) ENGINE = MergeTree ORDER BY (radio, mcc, net, created)`,
    expected: { eventTime: "created", entityKeys: ["radio", "mcc", "net"], additive: [] },
  },
  {
    name: "partition_only_time",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.partition_only_time (id UInt64, ts DateTime('UTC'), amount Decimal(18, 4)) ENGINE = MergeTree PARTITION BY toYYYYMM(ts) ORDER BY (id)`,
    expected: { eventTime: "ts", entityKeys: null, additive: [] },
  },
  {
    name: "rollup_summing_explicit",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.rollup_summing_explicit (service LowCardinality(String), bucket DateTime('UTC'), bytes UInt64, requests UInt64, latency_ms Float64, note String) ENGINE = SummingMergeTree((bytes, requests)) ORDER BY (service, bucket)`,
    expected: { eventTime: "bucket", entityKeys: ["service"], additive: ["bytes", "requests"] },
  },
  {
    name: "rollup_summing_implicit",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.rollup_summing_implicit (service LowCardinality(String), bucket DateTime('UTC'), bytes UInt64, cost Decimal(18, 4), ratio Float64, ok Bool, status Enum8('ok' = 1, 'err' = 2), note String) ENGINE = SummingMergeTree ORDER BY (service, bucket)`,
    expected: { eventTime: "bucket", entityKeys: ["service"], additive: ["bytes", "cost", "ratio"] },
  },
  {
    name: "rollup_simple_agg",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.rollup_simple_agg (service LowCardinality(String), bucket DateTime('UTC'), total_bytes SimpleAggregateFunction(sum, UInt64), max_ms SimpleAggregateFunction(max, Float64), uniq_users AggregateFunction(uniq, UInt64)) ENGINE = AggregatingMergeTree ORDER BY (service, bucket)`,
    expected: { eventTime: "bucket", entityKeys: ["service"], additive: ["total_bytes"] },
  },
  {
    name: "time_first_key",
    ddl: `CREATE TABLE ${EXAMPLE_DB}.time_first_key (ts DateTime64(3, 'UTC'), sym LowCardinality(String), px Float64) ENGINE = MergeTree ORDER BY (ts, sym)`,
    expected: { eventTime: "ts", entityKeys: null, additive: [] },
  },
];

function bare(d: ChDtype): ChDtype {
  let at = d;
  while (at.kind === "nullable" || at.kind === "lowCardinality") at = at.inner;
  return at;
}

const isTemporal = (c: ColumnInfo): boolean => {
  const k = bare(c.dtype).kind;
  return k === "date" || k === "datetime" || k === "datetime64";
};

const isNumeric = (c: ColumnInfo): boolean => {
  const k = bare(c.dtype).kind;
  return k === "int" || k === "float" || k === "decimal";
};

/** Column names referenced by an expression string (excluding function names). */
function referencedColumns(expr: string, known: ReadonlySet<string>): string[] {
  const out: string[] = [];
  let list;
  try {
    list = tokens(expr);
  } catch {
    return out;
  }
  for (let i = 0; i < list.length; i++) {
    const t = list[i]!;
    if (t.kind !== "word" && t.kind !== "quoted") continue;
    if (t.kind === "word" && list[i + 1]?.kind === "punct" && list[i + 1]!.text === "(") continue;
    if (known.has(t.value) && !out.includes(t.value)) out.push(t.value);
  }
  return out;
}

/** Plain column name if a sortingKey entry is a bare identifier (possibly quoted), else null. */
function bareColumn(entry: string, known: ReadonlySet<string>): string | null {
  try {
    const list = tokens(entry);
    if (list.length === 1 && (list[0]!.kind === "word" || list[0]!.kind === "quoted") && known.has(list[0]!.value)) return list[0]!.value;
  } catch {
    // ignore
  }
  return null;
}

/** Extract explicit SummingMergeTree column list from CREATE TABLE definition if present. */
function summingColumns(engine: string, definition: string, known: ReadonlySet<string>): string[] | "all-numeric-non-key" | null {
  if (!/(?:^|Replicated|Shared)SummingMergeTree$/.test(engine)) return null;
  const m = /SummingMergeTree\s*\(([\s\S]*?)\)\s*(?:PARTITION|PRIMARY|ORDER|SAMPLE|TTL|SETTINGS|$)/i.exec(definition);
  if (!m) return "all-numeric-non-key";
  const inner = m[1]!.trim();
  if (!inner) return "all-numeric-non-key";
  // ReplicatedSummingMergeTree('/path', 'replica', (c1, c2)) or SummingMergeTree((c1, c2)) or SummingMergeTree(c1)
  const list = tokens(inner);
  // Last top-level argument if Replicated, else the whole arg list
  let start = 0;
  let depth = 0;
  for (let i = 0; i < list.length; i++) {
    const t = list[i]!;
    if (t.kind === "punct" && t.text === "(") depth++;
    else if (t.kind === "punct" && t.text === ")") depth--;
    else if (depth === 0 && t.kind === "punct" && t.text === ",") start = i + 1;
  }
  const arg = list.slice(start);
  // If ReplicatedSummingMergeTree('/path', 'r') has 2 string args and no column list, arg is a string literal.
  if (arg.length === 1 && arg[0]!.kind === "string") return "all-numeric-non-key";
  const cols = arg.filter((t) => (t.kind === "word" || t.kind === "quoted") && known.has(t.value)).map((t) => t.value);
  return cols.length ? cols : "all-numeric-non-key";
}

interface InferredTrial {
  readonly eventTime: string | null;
  readonly eventTimeSource: string | null;
  readonly entityKeys: readonly string[] | null;
  readonly additive: readonly { readonly column: string; readonly source: string }[];
  readonly notes: readonly string[];
}

function runRules(table: TableInfo, definition: string, variant: "strict" | "expr-aware"): InferredTrial {
  const byName = new Map(table.columns.map((c) => [c.name, c]));
  const known = new Set(byName.keys());
  const notes: string[] = [];

  // 1. eventTime
  // Strict (§8.5 literal): plain temporal columns in sortingKey (or partitionKey if sortingKey has none).
  // Expr-aware: also considers temporal columns referenced by expressions in sortingKey (e.g. toUnixTimestamp(Timestamp))
  // and deduplicates when a column appears both in an expression and bare (e.g. toUnixTimestamp(t), t).
  const sortTemporal: { col: string; idx: number; bare: boolean }[] = [];
  for (let i = 0; i < table.sortingKey.length; i++) {
    const entry = table.sortingKey[i]!;
    const plain = bareColumn(entry, known);
    if (plain) {
      if (isTemporal(byName.get(plain)!)) sortTemporal.push({ col: plain, idx: i, bare: true });
    } else if (variant === "expr-aware") {
      for (const ref of referencedColumns(entry, known)) {
        if (isTemporal(byName.get(ref)!) && !sortTemporal.some((s) => s.col === ref)) sortTemporal.push({ col: ref, idx: i, bare: false });
      }
    }
  }
  const uniqueSortTemporal = [...new Set(sortTemporal.map((s) => s.col))];
  let eventTime: string | null = null;
  let eventTimeSource: string | null = null;
  let eventTimeIdx = -1;

  if (uniqueSortTemporal.length === 1) {
    eventTime = uniqueSortTemporal[0]!;
    const first = sortTemporal.find((s) => s.col === eventTime)!;
    eventTimeIdx = first.idx;
    eventTimeSource = first.bare ? "sortingKey" : "sortingKey expression";
  } else if (uniqueSortTemporal.length > 1) {
    notes.push(`ambiguous sortingKey temporal columns: ${uniqueSortTemporal.join(", ")}`);
  } else if (table.partitionKey) {
    const partTemporal = referencedColumns(table.partitionKey, known).filter((c) => isTemporal(byName.get(c)!));
    if (partTemporal.length === 1) {
      eventTime = partTemporal[0]!;
      eventTimeSource = "partitionKey";
    } else if (partTemporal.length > 1) {
      notes.push(`ambiguous partitionKey temporal columns: ${partTemporal.join(", ")}`);
    }
  }

  // 2. entityKeys: bare sorting-key columns strictly before eventTime in sortingKey.
  let entityKeys: string[] | null = null;
  if (eventTime !== null && eventTimeIdx > 0) {
    const prefix = table.sortingKey.slice(0, eventTimeIdx);
    const barePrefix = prefix.map((e) => bareColumn(e, known));
    if (barePrefix.every((c) => c !== null)) {
      entityKeys = barePrefix as string[];
    } else {
      notes.push(`non-bare expression precedes eventTime in sortingKey: ${prefix.join(", ")}`);
    }
  }

  // 3. measure: additive
  const additive: { column: string; source: string }[] = [];
  const seenAdd = new Set<string>();
  const sumSpec = summingColumns(table.engine, definition, known);
  if (sumSpec === "all-numeric-non-key") {
    const keyCols = new Set(table.columns.filter((c) => c.keys.primary || c.keys.sorting).map((c) => c.name));
    for (const c of table.columns) {
      if (!keyCols.has(c.name) && isNumeric(c)) {
        seenAdd.add(c.name);
        additive.push({ column: c.name, source: `${table.engine} non-key numeric` });
      }
    }
  } else if (Array.isArray(sumSpec)) {
    for (const col of sumSpec) {
      if (!seenAdd.has(col)) {
        seenAdd.add(col);
        additive.push({ column: col, source: `${table.engine} column list` });
      }
    }
  }
  for (const c of table.columns) {
    if (/^SimpleAggregateFunction\(\s*sum\s*,/i.test(c.typeText) && !seenAdd.has(c.name)) {
      seenAdd.add(c.name);
      additive.push({ column: c.name, source: "SimpleAggregateFunction(sum, ...)" });
    }
  }

  return { eventTime, eventTimeSource, entityKeys, additive, notes };
}

const engine = new Engine();
const server = engine.version();
console.log(`Running R1 experiment on ClickHouse ${server}`);

// Setup example DB
engine.exec(`DROP DATABASE IF EXISTS ${EXAMPLE_DB}`);
engine.exec(`CREATE DATABASE ${EXAMPLE_DB}`);
for (const ex of EXAMPLES) engine.exec(ex.ddl);

// Setup dogfood DB (using Memory as committed)
dogfood.create(engine);

// Pull catalogs + definitions
const pullWithDefs = (dbs: readonly string[]): { snapshot: CatalogSnapshot; defs: Map<string, string> } => {
  const snapshot = pull(engine, dbs, { pulledAt: "2026-12-01T00:00:00Z", stats: false });
  const rows = engine.query("SELECT database, name, create_table_query FROM system.tables WHERE database IN {dbs:Array(String)}", { dbs });
  const defs = new Map(rows.map((r) => [`${r["database"]}.${r["name"]}`, r["create_table_query"] ?? ""]));
  return { snapshot, defs };
};

const { snapshot: sysSnap, defs: sysDefs } = pullWithDefs(["system"]);
const { snapshot: exSnap, defs: exDefs } = pullWithDefs([EXAMPLE_DB]);
const { snapshot: dfSnap, defs: dfDefs } = pullWithDefs([dogfood.DATABASE]);

const results: Record<string, unknown> = {
  server,
  systemTablesTotal: sysSnap.tables.length,
  systemTablesWithKeys: [] as unknown[],
  examples: [] as unknown[],
  dogfood: [] as unknown[],
  discovery: [] as unknown[],
};

for (const table of sysSnap.tables) {
  if (!table.sortingKey.length && !table.partitionKey && !table.columns.some((c) => /^SimpleAggregateFunction/i.test(c.typeText))) continue;
  const def = sysDefs.get(`${table.database}.${table.table}`) ?? "";
  (results.systemTablesWithKeys as unknown[]).push({
    table: table.table,
    engine: table.engine,
    sortingKey: table.sortingKey,
    partitionKey: table.partitionKey ?? null,
    strict: runRules(table, def, "strict"),
    exprAware: runRules(table, def, "expr-aware"),
  });
}

for (const ex of EXAMPLES) {
  const table = exSnap.tables.find((t) => t.table === ex.name)!;
  const def = exDefs.get(`${EXAMPLE_DB}.${ex.name}`) ?? "";
  (results.examples as unknown[]).push({
    table: ex.name,
    engine: table.engine,
    sortingKey: table.sortingKey,
    partitionKey: table.partitionKey ?? null,
    expected: ex.expected,
    strict: runRules(table, def, "strict"),
    exprAware: runRules(table, def, "expr-aware"),
  });
}

for (const table of dfSnap.tables) {
  const def = dfDefs.get(`${dogfood.DATABASE}.${table.table}`) ?? "";
  (results.dogfood as unknown[]).push({
    table: table.table,
    engine: table.engine,
    sortingKey: table.sortingKey,
    strict: runRules(table, def, "strict"),
    exprAware: runRules(table, def, "expr-aware"),
  });
}

// Cleanup throwaway DB
engine.exec(`DROP DATABASE IF EXISTS ${EXAMPLE_DB}`);

writeFileSync(new URL("./results.json", import.meta.url), `${JSON.stringify(results, null, 2)}\n`);
console.log(`System tables inspected: ${sysSnap.tables.length} (${(results.systemTablesWithKeys as unknown[]).length} with keys)`);
console.log("\n=== System tables with keys ===");
for (const r of results.systemTablesWithKeys as { table: string; sortingKey: string[]; strict: InferredTrial; exprAware: InferredTrial }[]) {
  console.log(`  ${r.table.padEnd(32)} key=[${r.sortingKey.join(", ")}] -> strict=(et:${r.strict.eventTime}, ek:${JSON.stringify(r.strict.entityKeys)}) exprAware=(et:${r.exprAware.eventTime}, ek:${JSON.stringify(r.exprAware.entityKeys)})`);
}
console.log("\n=== ClickHouse example schemas ===");
for (const r of results.examples as { table: string; expected: { eventTime: string | null; entityKeys: string[] | null; additive: string[] }; strict: InferredTrial; exprAware: InferredTrial }[]) {
  const sOk = r.strict.eventTime === r.expected.eventTime && JSON.stringify(r.strict.entityKeys) === JSON.stringify(r.expected.entityKeys) && JSON.stringify(r.strict.additive.map((a) => a.column)) === JSON.stringify(r.expected.additive);
  const eOk = r.exprAware.eventTime === r.expected.eventTime && JSON.stringify(r.exprAware.entityKeys) === JSON.stringify(r.expected.entityKeys) && JSON.stringify(r.exprAware.additive.map((a) => a.column)) === JSON.stringify(r.expected.additive);
  console.log(`  ${r.table.padEnd(26)} strict=${sOk ? "OK " : "DIF"} exprAware=${eOk ? "OK " : "DIF"} | strict=(et:${r.strict.eventTime}, ek:${JSON.stringify(r.strict.entityKeys)}, add:${JSON.stringify(r.strict.additive.map((a) => a.column))}) | exprAware=(et:${r.exprAware.eventTime}, ek:${JSON.stringify(r.exprAware.entityKeys)}, add:${JSON.stringify(r.exprAware.additive.map((a) => a.column))})`);
}
