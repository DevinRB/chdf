// Live connection, catalog loading, dynamic/view/inline/query sources, and execution (spec §4.1, §5.5, §9).

import type {
  Capabilities,
  Catalog,
  CatalogSnapshot,
  Codec,
  CompiledQuery,
  ConnectOptions,
  Connection,
  DoctorReport,
  ExecOptions,
  OverflowMode,
  ResultColumn,
  ResultMeta,
  RoleOverlay,
  Table as ResultTable,
  Transport,
} from "../spec/contracts.ts";
import { catalog as buildCatalog, specOf, versionOf } from "./catalog.ts";
import { paramName } from "./classify.ts";
import { getArrowCodec } from "./codec.ts";
import { fail, notYet } from "./errors.ts";
import { Ex, lit, row } from "./expr.ts";
import { Fr, Table, UnopenedTable, attachFrame, sourceFrame, type FrameExecutor } from "./frame.ts";
import { buildDoctorReport, defaultCapabilities } from "./probe.ts";
import { WITH_META, type TableImpl } from "./result.ts";
import { decodeRowBinary, decodeRowBinaryRaw, parseDtype } from "./rowbinary.ts";
import { userName, type Col } from "./sql.ts";
import { takes } from "./takes.ts";
import { Scheduler, concatBytes, createDirectTransport, responseMeta } from "./transport.ts";
import { t, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical } from "./value.ts";
import { instantWire, civilDate } from "./wire.ts";

let nextQuerySeq = 1;
const makeQueryId = (): string => `chdf-${Date.now().toString(36)}-${(nextQuerySeq++).toString(36)}`;

/** Escape a single ClickHouse SQL string literal inside a Tuple parameter value. */
const tupleString = (s: string): string =>
  `'${s.replace(/[\\\t\n\r\0\b\f']/g, (c) => ({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r", "\0": "\\0", "\b": "\\b", "\f": "\\f", "'": "\\'" })[c]!)}'`;

/** Format one cell of an `inline` table row inside `Array(Tuple(...))` using strict canonical validation (L8, S23). */
function formatInlineCell(value: unknown, rt: RType, colName: string): string {
  if (value === null || value === undefined) {
    if (!rt.nullable) fail("E-TYPE", `Inline column ${JSON.stringify(colName)} (${rt.text}) is not Nullable.`);
    return "NULL";
  }
  const canon = canonical(value, rt, `inline column ${JSON.stringify(colName)}`);
  if (canon === null) return "NULL";
  if (Array.isArray(canon)) {
    const itemRt = rt.item ?? t.String.rt;
    return `[${canon.map((el) => formatInlineCell(el, itemRt, colName)).join(",")}]`;
  }
  if (rt.kind === "int" || rt.kind === "float" || rt.kind === "decimal" || rt.kind === "bool") {
    return String(canon);
  }
  if (rt.kind === "time") {
    return tupleString(instantWire(BigInt(canon), rt.precision ?? 0));
  }
  if (rt.kind === "date") {
    return tupleString(civilDate(BigInt(canon)).text);
  }
  return tupleString(String(canon));
}

/** Infer a literal Node for one argument of `connection.view(name, args)`. */
function viewArgNode(key: string, value: unknown): ReturnType<typeof lit> {
  if (value instanceof Ex) return row(value, `view argument ${JSON.stringify(key)}`).node;
  if (typeof value === "boolean") return lit(value, t.Bool.rt);
  if (typeof value === "bigint") return lit(value, t.Int64.rt);
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? lit(value, t.Int64.rt) : lit(value, t.Float64.rt);
  }
  if (typeof value === "string") return lit(value, t.String.rt);
  if (value instanceof Date) return lit(value, t.DateTime64(3, "UTC").rt);
  if (value === null) fail("E-TYPE", `view argument ${JSON.stringify(key)} cannot be null without a typed expression.`);
  return fail("E-TYPE", `Unsupported value for view argument ${JSON.stringify(key)}.`);
}

/** Run one internal metadata SQL query through a Transport and decode RowBinaryWithNamesAndTypes. */
async function runMetadataQuery(transport: Transport, sql: string, params: readonly { name: string; type: string; value: string | readonly (string | null)[] }[] = [], signal?: AbortSignal) {
  const query: CompiledQuery = {
    planHash: "meta",
    irVersion: "0.5.0",
    compilerVersion: "0.0.0",
    sql,
    wireSql: `${sql} FORMAT RowBinaryWithNamesAndTypes`,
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
  const res = await transport.execute({ queryId: makeQueryId(), query, small: true, ...(signal ? { signal } : {}) });
  const chunks: Uint8Array[] = [];
  for await (const chunk of res.batches) chunks.push(chunk);
  return decodeRowBinaryRaw(concatBytes(chunks));
}

/** Pull a lightweight CatalogSnapshot from ClickHouse system.tables + system.columns for the given databases. */
async function introspectSnapshot(transport: Transport, capabilities: Capabilities, databases?: readonly string[], signal?: AbortSignal): Promise<CatalogSnapshot> {
  let targetDbs = databases && databases.length ? [...databases] : [];
  if (!targetDbs.length) {
    const dbRes = await runMetadataQuery(transport, "SELECT currentDatabase() AS db", [], signal);
    const cur = dbRes.rows > 0 ? String(dbRes.columns[0]!.readValue(0)) : "default";
    targetDbs = [cur];
  }

  const tablesRes = await runMetadataQuery(
    transport,
    "SELECT database, name, engine, comment, sorting_key, primary_key, partition_key, sampling_key, toString(ifNull(total_rows, 0)) AS rows, toString(ifNull(total_bytes, 0)) AS bytes " +
      "FROM system.tables WHERE database IN {dbs:Array(String)} AND NOT is_temporary AND NOT startsWith(name, '.inner') AND NOT startsWith(name, '.tmp.inner') ORDER BY database, name",
    [{ name: "dbs", type: "Array(String)", value: targetDbs }],
    signal,
  );
  const colsRes = await runMetadataQuery(
    transport,
    "SELECT database, table, name, toUInt32(position) AS position, type, comment, default_kind, is_in_sorting_key, is_in_primary_key, is_in_partition_key, is_in_sampling_key " +
      "FROM system.columns WHERE database IN {dbs:Array(String)} ORDER BY database, table, position",
    [{ name: "dbs", type: "Array(String)", value: targetDbs }],
    signal,
  );

  const colsByTable = new Map<string, CatalogSnapshot["tables"][number]["columns"][number][]>();
  for (let r = 0; r < colsRes.rows; r++) {
    const db = String(colsRes.columns[0]!.readValue(r));
    const tbl = String(colsRes.columns[1]!.readValue(r));
    const colName = String(colsRes.columns[2]!.readValue(r));
    const pos = Number(colsRes.columns[3]!.readValue(r));
    const typeStr = String(colsRes.columns[4]!.readValue(r));
    const comment = String(colsRes.columns[5]!.readValue(r));
    const defaultKind = String(colsRes.columns[6]!.readValue(r));
    const parsed = parseDtype(typeStr);
    let spec: ReturnType<typeof specOf> | undefined;
    try {
      spec = specOf(parsed);
    } catch {
      spec = undefined;
    }
    const dtype = spec ? parsed : ({ kind: "opaque", text: typeStr } as const);
    const canonTypeText = spec ? spec.text : typeStr;
    const closedList =
      spec && (spec.rt.kind === "enum" || spec.rt.kind === "bool") && spec.rt.labels
        ? { standing: "closed" as const, sources: ["type" as const], values: spec.rt.labels.map((v) => ({ value: v })) }
        : undefined;
    const key = `${db}\0${tbl}`;
    let list = colsByTable.get(key);
    if (!list) colsByTable.set(key, (list = []));
    list.push({
      name: colName,
      position: pos,
      typeText: canonTypeText,
      dtype,
      ...(comment ? { comment } : {}),
      ...(defaultKind === "DEFAULT" || defaultKind === "MATERIALIZED" || defaultKind === "ALIAS" ? { defaultKind } : {}),
      keys: {
        sorting: Number(colsRes.columns[7]!.readValue(r)) !== 0,
        primary: Number(colsRes.columns[8]!.readValue(r)) !== 0,
        partition: Number(colsRes.columns[9]!.readValue(r)) !== 0,
        sampling: Number(colsRes.columns[10]!.readValue(r)) !== 0,
      },
      domain: closedList ? { list: closedList } : {},
    });
  }

  const tables: CatalogSnapshot["tables"][number][] = [];
  for (let r = 0; r < tablesRes.rows; r++) {
    const db = String(tablesRes.columns[0]!.readValue(r));
    const tbl = String(tablesRes.columns[1]!.readValue(r));
    const engine = String(tablesRes.columns[2]!.readValue(r));
    const comment = String(tablesRes.columns[3]!.readValue(r));
    const sortingKey = String(tablesRes.columns[4]!.readValue(r)).split(",").map((s) => s.trim()).filter(Boolean);
    const primaryKey = String(tablesRes.columns[5]!.readValue(r)).split(",").map((s) => s.trim()).filter(Boolean);
    const partitionKey = String(tablesRes.columns[6]!.readValue(r));
    const samplingKey = String(tablesRes.columns[7]!.readValue(r));
    const rows = String(tablesRes.columns[8]!.readValue(r));
    const bytes = String(tablesRes.columns[9]!.readValue(r));
    const columns = colsByTable.get(`${db}\0${tbl}`) ?? [];
    if (!columns.length) continue;
    tables.push({
      database: db,
      table: tbl,
      engine,
      ...(comment ? { comment } : {}),
      sortingKey,
      primaryKey,
      ...(partitionKey ? { partitionKey } : {}),
      ...(samplingKey ? { samplingKey } : {}),
      rows,
      bytes,
      columns,
      constraints: [],
      roles: { inferred: {}, annotated: {} },
    });
  }

  return {
    snapshotVersion: "0.5",
    serverVersion: capabilities.serverVersion,
    pulledAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    catalogVersion: versionOf(tables),
    tables,
    dictionaries: [],
  };
}

/** Build a frozen `Connection` over a catalog snapshot, capabilities, and transport. */
export function buildConnection(
  snapshot: CatalogSnapshot,
  capabilities: Capabilities,
  transport: Transport,
  options: { readonly roles?: readonly RoleOverlay[]; readonly concurrency?: number; readonly databases?: readonly string[] } = {},
): Connection {
  const scheduler = new Scheduler(options.concurrency ?? 4);
  let disconnected = false;
  let inlineSeq = 0;

  const checkConnected = (): void => {
    if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
  };

  const truncatingModes = (): readonly OverflowMode[] =>
    capabilities.overflow.filter((o) => o.canTruncate).map((o) => o.mode);

  const exec: FrameExecutor = {
    async collect(frame: Fr, execOptions?: ExecOptions): Promise<ResultTable> {
      checkConnected();
      const arrow = getArrowCodec();
      const codec: Codec = arrow && capabilities.codec !== "row_binary" ? capabilities.codec : "row_binary";
      const nowIso = new Date().toISOString();
      const compiled = frame.sql({ codec, now: nowIso });
      const missingReq = compiled.unbound.filter((p) => p.required);
      if (missingReq.length) {
        fail("E-UNBOUND", `Required parameter${missingReq.length > 1 ? "s" : ""} not bound: ${missingReq.map((p) => p.name).join(", ")} (S26).`);
      }

      const queryId = makeQueryId();
      const dedupKey = `${compiled.planHash}:${codec}:${JSON.stringify(compiled.params)}`;

      const { value: decoded, deduped } = await scheduler.run(
        async (signal) => {
          const response = await transport.execute({
            queryId,
            query: compiled as unknown as CompiledQuery,
            small: codec === "row_binary",
            signal,
          });
          const chunks: Uint8Array[] = [];
          for await (const chunk of response.batches) chunks.push(chunk);
          const bytes = concatBytes(chunks);
          const wireInfo = responseMeta.get(response);

          const badModes = truncatingModes();
          const complete: ResultMeta["complete"] = badModes.length ? "unknown" : true;
          const meta: ResultMeta = {
            queryId,
            planHash: compiled.planHash,
            complete,
            ...(badModes.length ? { incomplete: { reason: "overflow" as const, modes: Object.freeze(badModes) } } : {}),
            order: frame.node.kind === "sort" ? "total" : "arbitrary",
            approximate: Object.freeze([]),
            ...(compiled.asOf ? { asOf: compiled.asOf } : {}),
            cache: "none",
            advice: frame.advise(),
            ...(wireInfo?.summary ? { stats: { source: "server" as const, ...wireInfo.summary } } : {}),
            ledger: compiled.ledger,
          };

          const expectedList = frame.cols
            .filter((c) => c.rt.kind !== "any" && c.rt.kind !== "opaque")
            .map((c) => {
              const typeText = c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text;
              return { name: c.name, typeText, dtype: parseDtype(typeText) };
            });
          const expectedCols: readonly ResultColumn[] | undefined = expectedList.length ? expectedList : undefined;

          const table =
            response.codec !== "row_binary" && response.codec !== "json_compact" && arrow
              ? arrow.decode(bytes, meta, expectedCols)
              : decodeRowBinary(bytes, meta, expectedCols);

          // §9.4 Rule 7: compare buffered row count against X-ClickHouse-Summary when readable.
          if (wireInfo?.expectedRows !== null && wireInfo?.expectedRows !== undefined && table.numRows !== wireInfo.expectedRows) {
            fail("E-STREAM-TRUNCATED", `Row count mismatch: received ${table.numRows} rows, server summary reported ${wireInfo.expectedRows} (§9.4 rule 7).`);
          }
          return table;
        },
        { key: dedupKey, slot: execOptions?.slot, signal: execOptions?.signal },
      );

      if (deduped && decoded.meta.cache !== "inflight" && WITH_META in (decoded as unknown as Record<symbol, unknown>)) {
        return (decoded as unknown as TableImpl)[WITH_META]({ cache: "inflight" }) as unknown as ResultTable;
      }
      return decoded;
    },

    terminal(name: string, frame: Fr, args: readonly unknown[]): unknown {
      if (name === "toArrow") {
        checkConnected();
        const arrow = getArrowCodec();
        if (!arrow) notYet("Frame.toArrow()", 'Import "chdf/arrow" to enable ArrowStream encoding and decoding.');
        const execOptions = args[0] as ExecOptions | undefined;
        const codec: Codec = capabilities.codec !== "row_binary" ? capabilities.codec : "row_binary";
        const nowIso = new Date().toISOString();
        const compiled = frame.sql({ codec, now: nowIso });
        const missingReq = compiled.unbound.filter((p) => p.required);
        if (missingReq.length) {
          fail("E-UNBOUND", `Required parameter${missingReq.length > 1 ? "s" : ""} not bound: ${missingReq.map((p) => p.name).join(", ")} (S26).`);
        }
        const queryId = makeQueryId();
        return scheduler
          .run(
            async (signal) => {
              const response = await transport.execute({
                queryId,
                query: compiled as unknown as CompiledQuery,
                small: codec === "row_binary",
                signal,
              });
              const chunks: Uint8Array[] = [];
              for await (const chunk of response.batches) chunks.push(chunk);
              const bytes = concatBytes(chunks);
              if (response.codec !== "row_binary" && response.codec !== "json_compact") {
                const bad = arrow.checkFraming(bytes);
                if (bad) fail("E-STREAM-TRUNCATED", bad);
                return bytes;
              }
              const meta: ResultMeta = {
                queryId,
                planHash: compiled.planHash,
                complete: truncatingModes().length ? "unknown" : true,
                order: frame.node.kind === "sort" ? "total" : "arbitrary",
                approximate: Object.freeze([]),
                ...(compiled.asOf ? { asOf: compiled.asOf } : {}),
                cache: "none",
                advice: frame.advise(),
                ledger: compiled.ledger,
              };
              return arrow.encode(decodeRowBinary(bytes, meta));
            },
            { slot: execOptions?.slot, signal: execOptions?.signal },
          )
          .then((r) => r.value);
      }
      return notYet(`Frame.${name}()`);
    },
  };

  // Build underlying offline Catalog and attach our executor to every table and derived frame.
  const wrapCatalog = (baseCat: Catalog, roles?: readonly RoleOverlay[]): Connection => {
    const db = Object.create(null) as Record<string, Record<string, Table | UnopenedTable>>;
    const baseDb = baseCat.db as unknown as Record<string, Record<string, Table>>;
    for (const dbName of Object.keys(baseDb)) {
      const tblMap = Object.create(null) as Record<string, Table | UnopenedTable>;
      const srcTbls = baseDb[dbName]!;
      for (const tblName of Object.keys(srcTbls)) {
        const tFrame = srcTbls[tblName]!;
        tblMap[tblName] = new Table(tFrame.database, tFrame.table, tFrame.cols, exec);
      }
      db[dbName] = Object.freeze(tblMap);
    }
    const frozenDb = Object.freeze(db);

    const conn: Record<string, unknown> = {
      db: frozenDb,
      catalogVersion: baseCat.catalogVersion,
      capabilities,

      table: takes("table", 2, (database: unknown, tableName: unknown) => {
        const dbStr = userName(database, "A database");
        const tblStr = userName(tableName, "A table");
        const existing = dbStr in frozenDb ? frozenDb[dbStr]![tblStr] : undefined;
        if (existing) return existing;
        // Return a lazy UnopenedTable handle outside eager scope (§4.1).
        return new UnopenedTable(dbStr, tblStr, async () => {
          checkConnected();
          const pulled = await introspectSnapshot(transport, capabilities, [dbStr]);
          const found = pulled.tables.find((tb) => tb.database === dbStr && tb.table === tblStr);
          if (!found) fail("E-NAME", `Table ${dbStr}.${tblStr} was not found on the server.`);
          const subCat = buildCatalog(pulled) as Catalog;
          const opened = (subCat.db as unknown as Record<string, Record<string, Table>>)[dbStr]![tblStr]!;
          return new Table(opened.database, opened.table, opened.cols, exec);
        });
      }),

      frame: takes("frame", 1, (plan: unknown) => attachFrame((baseCat.frame as unknown as (p: unknown) => Fr)(plan), exec)),

      annotate: takes("annotate", 1, (overlays: unknown) => {
        const nextCat = (baseCat.annotate as (o: unknown) => Catalog)(overlays);
        return wrapCatalog(nextCat, [...(roles ?? []), ...((overlays as readonly RoleOverlay[]) ?? [])]);
      }),

      info: takes("info", 0, () => baseCat.info()),

      attach: takes("attach", 1, (frame: unknown) => {
        if (!(frame instanceof Fr)) fail("E-TYPE", "attach() takes a Frame.");
        return attachFrame(frame, exec);
      }),

      view: takes("view", 2, (rawName: unknown, rawArgs: unknown) => {
        if (typeof rawName !== "string" || !rawName) fail("E-TYPE", "view() takes a view name string.");
        if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) fail("E-TYPE", "view() takes a record of arguments.");
        const dot = rawName.indexOf(".");
        const defaultDb = options.databases?.[0] ?? Object.keys(frozenDb)[0] ?? "default";
        const database = userName(dot >= 0 ? rawName.slice(0, dot) : defaultDb, "A database");
        const name = userName(dot >= 0 ? rawName.slice(dot + 1) : rawName, "A view");
        const entries = Object.keys(rawArgs as Record<string, unknown>)
          .sort()
          .map((k) => {
            const pName = paramName(k);
            return Object.freeze([pName, viewArgNode(pName, (rawArgs as Record<string, unknown>)[k])] as const);
          });
        return sourceFrame({ kind: "view", database, name, args: Object.freeze(entries) }, [], new Map(), exec);
      }),

      query: takes("query", 1, (statement: unknown) => {
        if (!(statement instanceof Ex) || statement.node.kind !== "raw") {
          fail("E-TYPE", "query() takes a sql`...` fragment.", { suggestion: "Pass sql`SELECT ...`." });
        }
        return sourceFrame({ kind: "rawQuery", parts: statement.node.parts }, [], new Map(), exec);
      }),

      inline: takes("inline", 2, (rows: unknown, columns: unknown) => {
        if (!Array.isArray(rows)) fail("E-TYPE", "inline() takes an array of row objects.");
        if (columns === null || typeof columns !== "object" || Array.isArray(columns)) fail("E-TYPE", "inline() takes a column spec record.");
        const colEntries = Object.entries(columns as Record<string, TypeSpecImpl>);
        if (!colEntries.length) fail("E-TYPE", "inline() requires at least one column.");
        const cols: Col[] = [];
        const colPairs: (readonly [string, string])[] = [];
        for (const [colName, spec] of colEntries) {
          if (!spec || typeof spec !== "object" || !("rt" in spec)) fail("E-TYPE", `Inline column ${JSON.stringify(colName)} needs a type from t.`);
          const clean = userName(colName, "A column");
          cols.push(Object.freeze({ name: clean, rt: spec.rt }));
          colPairs.push(Object.freeze([clean, spec.text] as const));
        }
        const formattedRows = rows.map((r, idx) => {
          if (r === null || typeof r !== "object" || Array.isArray(r)) fail("E-TYPE", `Inline row ${idx} must be an object.`);
          const obj = r as Record<string, unknown>;
          return `(${cols.map((c) => formatInlineCell(obj[c.name], c.rt, c.name)).join(",")})`;
        });
        const pName = `inline_${inlineSeq++}`;
        const tupleArrayLiteral = `[${formattedRows.join(",")}]`;
        return sourceFrame(
          { kind: "inline", param: pName, columns: Object.freeze(colPairs) },
          cols,
          new Map([[pName, tupleArrayLiteral]]),
          exec,
        );
      }),

      observe: () => notYet("Connection.observe()"),

      doctor: takes("doctor", 0, (): DoctorReport => buildDoctorReport(capabilities)),

      disconnect: takes("disconnect", 0, async (): Promise<void> => {
        disconnected = true;
        scheduler.abortAll();
      }),
    };

    return Object.freeze(conn) as unknown as Connection;
  };

  const baseCat = buildCatalog(snapshot, options.roles ? { roles: options.roles } : undefined) as Catalog;
  return wrapCatalog(baseCat, options.roles);
}

/** Connect to a ClickHouse server, probe its capabilities, and return a `Connection` (§4.1, §9.1). */
export function connectImpl(options: unknown): Promise<Connection> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail("E-TYPE", "connect() takes an options record with { url }.");
  }
  const opts = options as ConnectOptions;
  const transport =
    opts.transport ??
    createDirectTransport({
      url: opts.url,
      ...(opts.auth ? { auth: opts.auth } : {}),
      ...(opts.idleTimeout ? { idleTimeout: opts.idleTimeout } : {}),
    });

  return (async () => {
    const probed = await transport.probe();
    const snapshot =
      opts.snapshot ??
      probed.catalog ??
      (await introspectSnapshot(transport, probed.capabilities, opts.databases));
    return buildConnection(snapshot, probed.capabilities, transport, {
      ...(opts.roles ? { roles: opts.roles } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...(opts.databases ? { databases: opts.databases } : {}),
    });
  })();
}

/** @internal Synchronous mock connection factory for coverage/builder probes (zero I/O, L10). */
export function syncMockConnection(snapshot: CatalogSnapshot): Connection {
  const transport: Transport = Object.freeze({
    kind: "mock" as const,
    probe: async () => ({ capabilities: defaultCapabilities(), catalog: snapshot }),
    execute: async () => fail("E-OFFLINE", "syncMockConnection does not execute queries."),
  });
  return buildConnection(snapshot, defaultCapabilities(), transport);
}
