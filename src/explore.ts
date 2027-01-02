// Node-only local HTTP server for `chdf explore` and `chdf studio` (Wave F7, ADR 0249).
// Wraps the pure Web-Fetch `createExploreHandler()` from `@chdf/chdf/mosaic` with optional
// embedded `connectLocal()`, remote ClickHouse `--url`, local `--file`, or zero-server `--bundle`.

import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, resolve } from "node:path";
import type { Auth, CatalogSnapshot, Connection } from "../spec/contracts.ts";
import { connectLocal } from "./chdb.ts";
import { connectImpl as connect } from "./connect.ts";
import { executeDdlStatements } from "./ddl.ts";
import { fail } from "./errors.ts";
import { createExploreHandler, createHybridPreaggConnector, type ExploreOpsInfo, type ExploreTab, type ExploreTableDataset } from "./mosaic.ts";
import { createStaticSealedClient, verifyManifestSignatureAsync } from "./sealed.ts";
import { fileExpr, openSource } from "./sources.ts";
import { validateBaseUrl } from "./wire.ts";

export interface ExploreServerOptions {
  /** Bind port (`0` selects an ephemeral free port; CLI defaults to `8125`). */
  readonly port?: number;
  /** Bind host (default `"127.0.0.1"`). */
  readonly host?: string;
  /** Mode selects default initial tab: `"explore"` -> `"explorer"`, `"studio"` -> `"ops"`. */
  readonly mode?: "explore" | "studio";
  /** Explicit initial tab overriding `mode`. */
  readonly initialTab?: ExploreTab;
  /** Custom page title. */
  readonly title?: string;
  /** Remote ClickHouse HTTP URL. */
  readonly url?: string;
  /** Auth credentials when connecting to remote ClickHouse `--url`. */
  readonly auth?: Auth;
  /** Boot embedded `connectLocal()` (optional `--path`). */
  readonly local?: boolean;
  /** Optional embedded `chdb` database path (default `":memory:"`). */
  readonly path?: string;
  /** Optional local file source (Parquet/CSV/TSV/JSON/NDJSON). */
  readonly file?: string;
  /** Optional path to a `static-bundle.json` emitted by `chdf seal --target static`. */
  readonly bundle?: string;
  /** Optional HMAC-SHA256 verification key for signed static `--bundle` files. */
  readonly verifyKey?: string | Uint8Array;
  /** Optional Ed25519 public key (CryptoKey, SPKI PEM, hex/base64, or bytes) for signed static `--bundle` files. */
  readonly publicKey?: CryptoKey | string | Uint8Array;
  /** Optional expected signing `keyId` for signed static `--bundle` files. */
  readonly keyId?: string;
  /** Optional catalog snapshot JSON file or object for Ops/Migrations metadata. */
  readonly snapshot?: string | CatalogSnapshot;
  /** Optional DDL SQL file executed on embedded `connectLocal()` and surfaced in the Migrations tab. */
  readonly ddl?: string;
  /** Target table name (`"db.table"` or `"table"`). */
  readonly table?: string;
  /** Optional maximum rows fetched into the explorer cube (default `500`). */
  readonly maxRows?: number;
  /** Optional abort signal triggering clean shutdown. */
  readonly signal?: AbortSignal;
  /** Optional startup log sink. */
  readonly log?: (message: string) => void;
}

export interface ExploreServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly mode: "explore" | "studio";
  readonly initialTab: ExploreTab;
  close(): Promise<void>;
}

function deriveSafeFileTableName(filePath: string): string {
  const base = basename(filePath);
  const stem = base.replace(/(?:\.(?:gz|zst|bz2|xz))?$/i, "").replace(/\.[^.]+$/, "");
  const cleaned = stem.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) return "_chdf_file";
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `f_${cleaned}`;
}

function splitSqlStatementsSimple(sql: string): string[] {
  return sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^(?:--[^\n]*\n?|\s)*$/.test(s));
}

function nodeToWebRequest(req: IncomingMessage, origin: string): Request {
  const path = req.url ?? "/";
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    else headers.set(k, v);
  }
  return new Request(`${origin}${path}`, { method: req.method ?? "GET", headers });
}

async function writeWebResponse(res: ServerResponse, webResp: Response): Promise<void> {
  res.statusCode = webResp.status;
  webResp.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (!webResp.body) {
    res.end();
    return;
  }
  const reader = webResp.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) res.write(value);
    }
  } finally {
    reader.releaseLock();
    res.end();
  }
}

function loadSnapshot(snap: string | CatalogSnapshot | undefined): CatalogSnapshot | undefined {
  if (!snap) return undefined;
  if (typeof snap !== "string") return snap;
  const abs = resolve(snap);
  if (!existsSync(abs)) fail("E-TYPE", `Snapshot file not found: ${abs}`);
  return JSON.parse(readFileSync(abs, "utf8")) as CatalogSnapshot;
}

/**
 * Start the local Tufte-slate Explore / Studio HTTP server (`chdf explore`, `chdf studio`, ADR 0249).
 */
export async function startExploreServer(options: ExploreServerOptions = {}): Promise<ExploreServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  if (!Number.isSafeInteger(requestedPort) || requestedPort < 0 || requestedPort > 65_535) {
    fail("E-TYPE", `chdf explore port must be an integer in 0..65535, got ${String(requestedPort)}.`);
  }
  const mode: "explore" | "studio" = options.mode ?? "explore";
  const initialTab: ExploreTab = options.initialTab ?? (mode === "studio" ? "ops" : "explorer");
  const title = options.title ?? (mode === "studio" ? "chdf studio" : "chdf explore");
  const maxRows = options.maxRows ?? 500;
  const log = options.log ?? (() => {});

  const snapshot = loadSnapshot(options.snapshot);
  const ddlStatements = options.ddl
    ? (() => {
        const abs = resolve(options.ddl);
        if (!existsSync(abs)) fail("E-TYPE", `DDL file not found: ${abs}`);
        return splitSqlStatementsSimple(readFileSync(abs, "utf8"));
      })()
    : [];

  const opsInfo: ExploreOpsInfo = {
    ...(snapshot
      ? {
          tables: snapshot.tables.map((t) => ({
            database: t.database,
            table: t.table,
            engine: t.engine,
            columns: t.columns.length,
            sortingKey: t.columns.filter((c) => c.keys?.sorting).map((c) => c.name),
          })),
        }
      : {}),
    ...(ddlStatements.length > 0 ? { migrations: { statements: ddlStatements, summary: `Loaded ${ddlStatements.length} statement(s) from ${options.ddl}` } } : {}),
  };

  let conn: Connection<any> | undefined;
  let handler: (req: Request) => Promise<Response>;

  try {
    if (options.bundle) {
      const absBundle = resolve(options.bundle);
      if (!existsSync(absBundle)) fail("E-TYPE", `Static bundle file not found: ${absBundle}`);
      const bundleText = readFileSync(absBundle, "utf8");
      const staticClientOpts = {
        ...(options.verifyKey !== undefined ? { verifyKey: options.verifyKey } : {}),
        ...(options.publicKey !== undefined ? { publicKey: options.publicKey } : {}),
        ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
      };
      const sealedClient = createStaticSealedClient(bundleText, staticClientOpts);
      if (options.publicKey !== undefined) {
        const parsedBundle = JSON.parse(bundleText) as { manifest?: unknown; signature?: unknown };
        if (parsedBundle.signature === undefined || parsedBundle.signature === null) {
          fail("E-MANIFEST", "Static seal bundle is missing a detached signature for Ed25519 verification.");
        }
        const valid = await verifyManifestSignatureAsync(parsedBundle.manifest as never, parsedBundle.signature as never, {
          publicKey: options.publicKey,
          ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
        });
        if (!valid) {
          fail("E-MANIFEST", "Static seal bundle Ed25519 signature verification failed (invalid signature or wrong public key).");
        }
      }
      handler = createExploreHandler(
        { sealedClient, ...(snapshot ? { catalog: snapshot } : {}), ops: opsInfo },
        {
          title,
          initialTab,
          maxRows,
          ...(options.table ? { table: options.table } : {}),
        },
      );
    } else if (options.file) {
      conn = await connectLocal({ path: options.path ?? ":memory:" });
      if (ddlStatements.length > 0) await executeDdlStatements(conn, ddlStatements);
      const absFile = resolve(options.file);
      const frame = await openSource(conn, fileExpr(absFile));
      const tbl = await frame.limit(maxRows).collect();
      const rows = tbl.toSerializableRows({ bigintAsString: "unsafe" }) as readonly Readonly<Record<string, unknown>>[];
      const tableName = options.table ?? deriveSafeFileTableName(absFile);
      const tables: readonly ExploreTableDataset[] = [
        {
          name: tableName,
          rows,
          columns: tbl.columns.map((c) => ({ name: c.name, type: c.typeText })),
          sql: `-- Local file source: ${basename(absFile)} (${rows.length} row(s) loaded)`,
        },
      ];
      handler = createExploreHandler(
        { tables, ...(snapshot ? { catalog: snapshot } : {}), ops: opsInfo },
        { title, initialTab, maxRows },
      );
    } else if (options.url) {
      const remoteUrl = validateBaseUrl(options.url).href;
      conn = await connect({ url: remoteUrl, ...(options.auth ? { auth: options.auth } : {}) });
      const targetTable = options.table ?? (snapshot?.tables[0] ? `${snapshot.tables[0].database}.${snapshot.tables[0].table}` : undefined);
      if (targetTable) {
        const connector = createHybridPreaggConnector(conn, { table: targetTable, maxCubeRows: maxRows });
        handler = createExploreHandler(
          { connector, ...(snapshot ? { catalog: snapshot } : {}), ops: opsInfo },
          { title, initialTab, table: targetTable, maxRows },
        );
      } else {
        handler = createExploreHandler(
          { tables: [], ...(snapshot ? { catalog: snapshot } : {}), ops: opsInfo },
          { title, initialTab, maxRows },
        );
      }
    } else if (options.local || ddlStatements.length > 0) {
      conn = await connectLocal({ path: options.path ?? ":memory:" });
      if (ddlStatements.length > 0) await executeDdlStatements(conn, ddlStatements);
      const targetTable = options.table ?? (snapshot?.tables[0] ? `${snapshot.tables[0].database}.${snapshot.tables[0].table}` : undefined);
      if (targetTable) {
        const connector = createHybridPreaggConnector(conn, { table: targetTable, maxCubeRows: maxRows });
        handler = createExploreHandler(
          { connector, ...(snapshot ? { catalog: snapshot } : {}), ops: opsInfo },
          { title, initialTab, table: targetTable, maxRows },
        );
      } else {
        handler = createExploreHandler(
          { tables: [], ...(snapshot ? { catalog: snapshot } : {}), ops: opsInfo },
          { title, initialTab, maxRows },
        );
      }
    } else {
      handler = createExploreHandler(
        { tables: [], ...(snapshot ? { catalog: snapshot } : {}), ops: opsInfo },
        { title, initialTab, maxRows },
      );
    }
  } catch (err) {
    if (conn) await conn.disconnect().catch(() => {});
    throw err;
  }

  let boundPort = requestedPort;
  const server = createServer(async (req, res) => {
    try {
      const origin = `http://${host.includes(":") ? `[${host}]` : host}:${boundPort}`;
      const webReq = nodeToWebRequest(req, origin);
      const webResp = await handler(webReq);
      await writeWebResponse(res, webResp);
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", rejectListen);
      const addr = server.address();
      if (addr && typeof addr === "object") boundPort = addr.port;
      resolveListen();
    });
  });

  const url = `http://${host.includes(":") ? `[${host}]` : host}:${boundPort}`;
  log(`chdf ${mode} listening at ${url} (tab=${initialTab})`);

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      await new Promise<void>((resClose) => {
        server.close(() => resClose());
      });
      if (conn) await conn.disconnect().catch(() => {});
    })();
    return closePromise;
  };

  if (options.signal) {
    if (options.signal.aborted) {
      await close();
    } else {
      options.signal.addEventListener("abort", () => {
        void close();
      }, { once: true });
    }
  }

  return Object.freeze({ url, host, port: boundPort, mode, initialTab, close });
}
