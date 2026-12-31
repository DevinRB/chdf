// Pull curated catalog snapshot, JSDoc-annotated static types, and live offline samples
// from https://play.clickhouse.com for the interactive chdf playground SPA.
//
// Usage:
//   node demo/pull-playground.ts

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Auth, CompiledQuery, DynamicSchema, FrameFn, RoleOverlay, Table, Transport } from "../spec/contracts.ts";
import "../src/arrow.ts";
import { connect, count, desc } from "../src/index.ts";
import { ts } from "../src/packs/ts.ts";
import { STATEMENTS, snapshotOf, typesOf, type Row } from "../src/pull.ts";
import { decodeRowBinaryRaw } from "../src/rowbinary.ts";
import { concatBytes, createDirectTransport } from "../src/transport.ts";

const PLAY_URL = "https://play.clickhouse.com";
const PLAY_AUTH: Auth = { basic: { user: "play", password: "" } };
const DATABASE = "default";
const CURATED_TABLES = new Set([
  "uk_price_paid",
  "github_events",
  "stock",
  "hackernews",
  "hackernews_history",
]);

const ROLE_OVERLAYS: readonly RoleOverlay[] = [
  { database: DATABASE, table: "uk_price_paid", roles: { eventTime: "date" } },
  { database: DATABASE, table: "stock", roles: { eventTime: "date", entityKeys: ["symbol"] } },
  { database: DATABASE, table: "github_events", roles: { eventTime: "created_at" } },
  { database: DATABASE, table: "hackernews", roles: { eventTime: "time", entityKeys: ["id"] } },
  { database: DATABASE, table: "hackernews_history", roles: { eventTime: "update_time", entityKeys: ["id"] } },
];

const OUT_DIR = resolve(import.meta.dirname, "catalog");

type JsonCell = string | number | null;

interface SampleRecord {
  readonly columns: readonly { readonly name: string; readonly typeText: string }[];
  readonly rows: readonly Record<string, JsonCell>[];
  readonly stats: {
    readonly elapsedMs: number;
    readonly rowsRead: number;
    readonly bytesRead: number;
  };
  readonly tableRows: number | null;
  readonly sql: string;
}

async function queryTextRows(
  transport: Transport,
  sql: string,
  params: readonly { readonly name: string; readonly type: string; readonly value: unknown }[] = [],
): Promise<Row[]> {
  const query: CompiledQuery = {
    planHash: "demo-pull",
    irVersion: "0.5.0",
    compilerVersion: "0.0.0",
    sql,
    wireSql: `${sql} FORMAT RowBinaryWithNamesAndTypes`,
    format: () => sql,
    toString: () => sql,
    codec: "row_binary",
    params: params as CompiledQuery["params"],
    unbound: [],
    settings: [],
    opaque: [],
    map: [],
    relative: [],
    checks: [],
    ledger: { laws: [], entries: [] },
  };
  const res = await transport.execute({ queryId: `chdf-demo-pull-${randomUUID()}`, query, small: true });
  const chunks: Uint8Array[] = [];
  for await (const c of res.batches) chunks.push(c);
  const decoded = decodeRowBinaryRaw(concatBytes(chunks));
  const out: Row[] = [];
  for (let r = 0; r < decoded.rows; r++) {
    const row: Record<string, string | null> = {};
    for (let c = 0; c < decoded.columns.length; c++) {
      const col = decoded.columns[c]!;
      const isNull = col.validity && ((col.validity[r >> 3]! >> (r & 7)) & 1) === 0;
      row[col.info.name] = isNull ? null : String(col.readValue(r));
    }
    out.push(row);
  }
  return out;
}

function serializeCell(value: unknown): JsonCell {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj["toISOString"] === "function") return (obj["toISOString"] as () => string)();
    if ("unscaled" in obj && "scale" in obj && typeof obj["toString"] === "function") {
      return (obj["toString"] as () => string)();
    }
    return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  }
  return String(value);
}

function serializeStats(
  metaStats: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint } | undefined,
  fallbackElapsedMs: number,
): SampleRecord["stats"] {
  const elapsedMs = metaStats?.elapsedMs !== undefined ? Math.round(metaStats.elapsedMs * 10) / 10 : Math.round(fallbackElapsedMs * 10) / 10;
  const rowsRead = metaStats?.rowsRead !== undefined ? Number(metaStats.rowsRead) : 0;
  const bytesRead = metaStats?.bytesRead !== undefined ? Number(metaStats.bytesRead) : 0;
  return { elapsedMs, rowsRead, bytesRead };
}

function serializeTable(table: Table, sql: string, tableRows: number | null, fallbackElapsedMs: number): SampleRecord {
  const columns = table.columns.map((c) => ({ name: c.name, typeText: c.typeText }));
  const rows: Record<string, JsonCell>[] = [];
  for (const rawRow of table.rows()) {
    const row: Record<string, JsonCell> = {};
    for (const col of columns) {
      row[col.name] = serializeCell((rawRow as Record<string, unknown>)[col.name]);
    }
    rows.push(row);
  }
  return {
    columns,
    rows,
    stats: serializeStats(table.meta.stats, fallbackElapsedMs),
    tableRows,
    sql,
  };
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });

  console.log(`Connecting to ${PLAY_URL} ...`);
  const transport = createDirectTransport({ url: PLAY_URL, auth: PLAY_AUTH, idleTimeout: "60s" });
  const { capabilities } = await transport.probe();
  console.log(`Server: ClickHouse ${capabilities.serverVersion} (tz=${capabilities.serverTimeZone}, codec=${capabilities.codec})`);

  const dbsParam = [{ name: "databases", type: "Array(String)", value: [DATABASE] }];
  const [allTables, allColumns, functions, combinators] = await Promise.all([
    queryTextRows(transport, STATEMENTS.tables, dbsParam),
    queryTextRows(transport, STATEMENTS.columns, dbsParam),
    queryTextRows(transport, STATEMENTS.functions),
    queryTextRows(transport, STATEMENTS.combinators),
  ]);

  const tables = allTables.filter((r) => r["database"] === DATABASE && CURATED_TABLES.has(r["name"] ?? ""));
  const columns = allColumns.filter((r) => r["database"] === DATABASE && CURATED_TABLES.has(r["table"] ?? ""));

  if (tables.length !== CURATED_TABLES.size) {
    const found = new Set(tables.map((r) => r["name"]));
    const missing = [...CURATED_TABLES].filter((name) => !found.has(name));
    throw new Error(`Expected ${CURATED_TABLES.size} curated tables, missing: ${missing.join(", ")}`);
  }

  const pulledAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const snapshot = snapshotOf({
    serverVersion: capabilities.serverVersion,
    pulledAt,
    tables,
    columns,
    functions,
    combinators,
    annotations: ROLE_OVERLAYS,
    stats: true,
  });

  const catalogPath = resolve(OUT_DIR, "playground.catalog.json");
  const typesPath = resolve(OUT_DIR, "playground.catalog.d.ts");
  const samplesPath = resolve(OUT_DIR, "samples.json");

  writeFileSync(catalogPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  const dts = typesOf(snapshot, "Playground", "chdf", { docs: true });
  writeFileSync(typesPath, dts, "utf8");
  console.log(`Wrote ${catalogPath} (${snapshot.tables.length} tables, catalogVersion=${snapshot.catalogVersion})`);
  console.log(`Wrote ${typesPath} (${dts.length} bytes)`);

  const rowsByTable = new Map<string, number | null>(
    snapshot.tables.map((t) => [t.table, t.rows ? Number(t.rows) : null]),
  );

  // Execute 5 fast live sample queries via connect() + chdf/arrow for Offline Snapshot Mode.
  const conn = await connect({
    url: PLAY_URL,
    auth: PLAY_AUTH,
    snapshot,
    idleTimeout: "60s",
  });

  try {
    const db = conn.db["default"]!;
    const samples: Record<string, SampleRecord> = {};

    // 1. uk_price_paid_by_type
    {
      const q = db["uk_price_paid"]!
        .filter((r) => r["date"]!.ge("2024-01-01"))
        .groupBy("type")
        .agg((r) => ({
          n: count(),
          meanPrice: r["price"]!.mean(),
          p50: r["price"]!.quantile(0.5),
        }))
        .sortBy(desc("n"));
      const t0 = performance.now();
      const tbl = await q.collect();
      const ms = performance.now() - t0;
      samples["uk_price_paid_by_type"] = serializeTable(tbl, q.sql().sql, rowsByTable.get("uk_price_paid") ?? null, ms);
      console.log(`Sample uk_price_paid_by_type: ${tbl.numRows} rows in ${samples["uk_price_paid_by_type"].stats.elapsedMs}ms`);
    }

    // 2. uk_price_paid_towns
    {
      const t0 = performance.now();
      const list = await db["uk_price_paid"]!.values("town", { limit: 10 });
      const ms = performance.now() - t0;
      const townCol = snapshot.tables.find((t) => t.table === "uk_price_paid")?.columns.find((c) => c.name === "town");
      const sql = db["uk_price_paid"]!.valueCounts("town", { order: "count" }).limit(10).sql().sql;
      samples["uk_price_paid_towns"] = {
        columns: [
          { name: "value", typeText: townCol?.typeText ?? "LowCardinality(String)" },
          { name: "count", typeText: "UInt64" },
        ],
        rows: list.values.map((item) => ({
          value: serializeCell(item.value),
          count: serializeCell(item.count ?? null),
        })),
        stats: serializeStats(list.meta.stats, ms),
        tableRows: rowsByTable.get("uk_price_paid") ?? null,
        sql,
      };
      console.log(`Sample uk_price_paid_towns: ${list.values.length} rows in ${samples["uk_price_paid_towns"].stats.elapsedMs}ms`);
    }

    // 3. github_clickhouse_stars
    {
      const q = db["github_events"]!
        .filter((r) => r["event_type"]!.eq("WatchEvent").and(r["repo_name"]!.eq("ClickHouse/ClickHouse")))
        .resample("1y", { on: "created_at", tz: "UTC" })
        .agg(() => ({ stars: count() }))
        .sortBy(desc("created_at"))
        .limit(6);
      const t0 = performance.now();
      const tbl = await q.collect();
      const ms = performance.now() - t0;
      samples["github_clickhouse_stars"] = serializeTable(tbl, q.sql().sql, rowsByTable.get("github_events") ?? null, ms);
      console.log(`Sample github_clickhouse_stars: ${tbl.numRows} rows in ${samples["github_clickhouse_stars"].stats.elapsedMs}ms`);
    }

    // 4. stock_aapl_rolling
    {
      const rolling = (
        ts.rollingStats as unknown as (opts: Record<string, unknown>) => FrameFn<DynamicSchema, DynamicSchema>
      )({ on: "date", by: "symbol", value: "price", window: "30d" });
      const q = db["stock"]!
        .filter((r) => r["symbol"]!.eq("AAPL").and(r["date"]!.ge("2006-01-01")))
        .pipe(rolling)
        .select("symbol", "date", "price", "price_mean", "price_std", "price_min", "price_max")
        .sortBy(desc("date"))
        .limit(8);
      const t0 = performance.now();
      const tbl = await q.collect();
      const ms = performance.now() - t0;
      samples["stock_aapl_rolling"] = serializeTable(tbl, q.sql().sql, rowsByTable.get("stock") ?? null, ms);
      console.log(`Sample stock_aapl_rolling: ${tbl.numRows} rows in ${samples["stock_aapl_rolling"].stats.elapsedMs}ms`);
    }

    // 5. hackernews_stories
    {
      const q = db["hackernews"]!
        .filter((r) => r["type"]!.eq("story").and(r["score"]!.ge(1000)))
        .select("id", "by", "time", "score", "descendants", "title")
        .sortBy(desc("score"), desc("id"))
        .limit(8);
      const t0 = performance.now();
      const tbl = await q.collect();
      const ms = performance.now() - t0;
      samples["hackernews_stories"] = serializeTable(tbl, q.sql().sql, rowsByTable.get("hackernews") ?? null, ms);
      console.log(`Sample hackernews_stories: ${tbl.numRows} rows in ${samples["hackernews_stories"].stats.elapsedMs}ms`);
    }

    const samplesJson = `${JSON.stringify(samples, null, 2)}\n`;
    writeFileSync(samplesPath, samplesJson, "utf8");
    console.log(`Wrote ${samplesPath} (${samplesJson.length} bytes)`);
  } finally {
    await conn.disconnect();
  }
}

await main();
