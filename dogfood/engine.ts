// A real ClickHouse, for tests and for the dogfood report, behind one type.
//
//   embedded   the engine in-process (the `chdb` package). The default: "does
//              this SQL mean what we say" is answered on every commit with no
//              server to start.
//   http       a server, over its HTTP interface, when CHDF_ENGINE_URL names
//              one. The nightly matrix runs the same tests this way against the
//              baseline LTS and the newest release (spec §14).
//
//   CHDF_ENGINE_URL       http://localhost:8123, or with user:password@. Unset: embedded.
//   CHDF_ENGINE_PROFILE   a settings profile of §14, as name=value pairs separated
//                         by commas. It is the session's settings for the whole
//                         run. A query's own SETTINGS clause still wins, so a
//                         test that pins a setting keeps its pin.
//   CHDF_ENGINE_RESET     1 lets `create` drop a database that already exists on
//                         the server. Without it a used server is refused.
//
// This is a development dependency. chdf itself depends on nothing.

import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { Session } from "chdb";
import type { Codec, Transport, TransportRequest, TransportResponse } from "../spec/contracts.ts";
import { ChdfError, wireParams } from "../src/index.ts";
import { PROBE_SQL, buildCapabilities } from "../src/probe.ts";
import { createDirectTransport, parseServerException, responseMeta } from "../src/transport.ts";
import { paramText as wireParamText } from "../src/wire.ts";

/** One result row: canonical text per column, NULL as null. No float stands between the engine and a check. */
export type Row = Record<string, string | null>;

export interface Runnable {
  sql(options?: { readonly now?: string }): { readonly sql: string; readonly params: readonly unknown[]; readonly unbound: readonly { readonly name: string; readonly required: boolean }[] };
}

/**
 * What whoever runs a query sends to set optional parameters the query left unbound (spec §10): for each, its
 * presence flag as 1 and its value, in the text `bind` gives that value. One that is not named stays omitted,
 * which is what `wireParams` sends.
 */
export function setParams(frame: { bind(values: Record<string, never>): Runnable }, values: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const keys = Object.keys(values);
  if (keys.length === 0) return {};
  const bound = wireParams(frame.bind(values as Record<string, never>).sql() as never);
  return Object.fromEntries(keys.flatMap((name) => [[name, bound[name]], [`_chdf_set_${name}`, "1"]]));
}

/** Session settings applied to every statement of a run. */
export type Profile = Readonly<Record<string, string>>;

/** Which engine, under which settings. */
export interface Target {
  /** The server's HTTP interface. Undefined is the embedded engine. */
  readonly url?: string;
  readonly profile: Profile;
  /** Whether `create` may drop a database that is already on the server. */
  readonly reset: boolean;
}

// ---- the pieces a test can check without a server ----------------------------

/** `a=1,b=break` as settings. Empty and `default` are no settings. Anything that is not a plain name and a plain value is refused. */
export function parseProfile(text: string | undefined): Profile {
  const profile: Record<string, string> = {};
  if (!text || text === "default") return profile;
  for (const pair of text.split(",")) {
    const m = /^([a-z][a-z0-9_]*)=([A-Za-z0-9_.-]+)$/.exec(pair.trim());
    if (!m) throw new Error(`CHDF_ENGINE_PROFILE: "${pair}" is not name=value`);
    profile[m[1]!] = m[2]!;
  }
  return profile;
}

/** The name a cell is known by: `default`, or the settings as written. */
export const profileName = (profile: Profile): string => Object.entries(profile).map(([name, value]) => `${name}=${value}`).join(",") || "default";

export function targetOf(env: Readonly<Record<string, string | undefined>> = process.env): Target {
  const url = env["CHDF_ENGINE_URL"];
  return { ...(url ? { url } : {}), profile: parseProfile(env["CHDF_ENGINE_PROFILE"]), reset: env["CHDF_ENGINE_RESET"] === "1" };
}

const ESCAPES: Readonly<Record<string, string>> = { "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r", "\0": "\\0", "\b": "\\b", "\f": "\\f" };
const escaped = (text: string, quote: boolean): string => text.replace(quote ? /[\\\t\n\r\0\b\f']/g : /[\\\t\n\r\0\b\f]/g, (c) => (c === "'" ? "\\'" : ESCAPES[c]!));
const nested = (value: unknown): string => (value === null || value === undefined ? "NULL" : Array.isArray(value) ? `[${value.map(nested).join(",")}]` : `'${escaped(String(value), true)}'`);

/**
 * One parameter in wire form (`wireParams`) as the text the server parses for `param_<name>`.
 * The server reads a parameter as an escaped (tab-separated) field: NULL is `\N`, a string is
 * escaped and not quoted, and a string inside a list is a quoted literal.
 */
export function paramText(value: unknown): string {
  if (value === null || value === undefined) return "\\N";
  if (Array.isArray(value)) return nested(value);
  return escaped(String(value), false);
}

export interface HttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/**
 * One statement as a POST to the HTTP interface: the SQL is the body, each parameter is a
 * `param_<name>` of the URL, and the profile's settings are URL settings. Credentials in the
 * base URL travel as a header, never in the request line.
 */
export function httpRequest(base: string, sql: string, params: Readonly<Record<string, unknown>> = {}, profile: Profile = {}): HttpRequest {
  const at = new URL(base);
  const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
  if (at.username) headers["authorization"] = `Basic ${Buffer.from(`${decodeURIComponent(at.username)}:${decodeURIComponent(at.password)}`).toString("base64")}`;
  // Results come back in the form the embedded engine is asked for, and an error is a status, not half a result.
  const query: [string, string][] = [["default_format", "TabSeparatedWithNames"], ["wait_end_of_query", "1"]];
  for (const [name, value] of Object.entries(profile)) query.push([name, value]);
  for (const [name, value] of Object.entries(params)) query.push([`param_${name}`, paramText(value)]);
  const path = at.pathname.endsWith("/") ? at.pathname : `${at.pathname}/`;
  return { url: `${at.protocol}//${at.host}${path}?${query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`, headers, body: sql };
}

const unescape = (cell: string): string | null =>
  cell === "\\N" ? null : cell.replace(/\\([\\tnr0'bf])/g, (_, c: string) => ({ "\\": "\\", t: "\t", n: "\n", r: "\r", "0": "\0", "'": "'", b: "\b", f: "\f" })[c] ?? c);

/** A `TabSeparatedWithNames` result as rows. Both engines answer in it. */
export function parseRows(text: string): Row[] {
  const [header, ...lines] = text.replace(/\n$/, "").split("\n");
  if (header === undefined || header === "") return [];
  const names = header.split("\t").map((name) => unescape(name) ?? "");
  return lines.map((line) => {
    const cells = line.split("\t");
    return Object.fromEntries(names.map((name, i) => [name, unescape(cells[i] ?? "")]));
  });
}

/** A setting's value as SQL: an integer bare, any other value (including dotted versions like `25.5`) quoted. */
export const settingValue = (value: string): string => (/^-?\d+$/.test(value) ? value : `'${value}'`);

/**
 * Settings a test gives: a plain name and a plain value, which may be a zone such as `America/New_York`.
 * Anything else is refused where it is given, as `parseProfile` refuses it.
 */
function sessionOf(settings: Profile): Profile {
  for (const [name, value] of Object.entries(settings)) {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || !/^[A-Za-z0-9_.\/+-]+$/.test(value)) throw new Error(`a setting: "${name}=${value}" is not name=value`);
  }
  return settings;
}

// ---- the two engines ---------------------------------------------------------

interface BytesReply {
  readonly bytes: Uint8Array;
  readonly elapsed: number;
  readonly rowsRead: number;
  readonly bytesRead: number;
}

interface Backend {
  /** A statement with no result. */
  command(statement: string): void;
  /**
   * A query, answered as `TabSeparatedWithNames` text. `session` is settings of the request itself, which hold
   * while its parameters are read: a `SETTINGS` clause of the statement does not on every engine (over HTTP a
   * parameter is read before the clause applies).
   */
  select(sql: string, params: Record<string, unknown>, session: Profile): string;
  /** A query answered as raw binary format bytes (`RowBinaryWithNamesAndTypes` or `ArrowStream`) for chdf's Transport. */
  selectBytes(sql: string, params: Record<string, unknown>, format: "RowBinaryWithNamesAndTypes" | "ArrowStream", session: Profile, signal?: AbortSignal): Promise<BytesReply>;
}

/** HTTP-only settings that do not apply to the embedded chdb session. */
const HTTP_ONLY_SETTINGS = new Set([
  "wait_end_of_query",
  "enable_http_compression",
  "framing_output_format",
  "cancel_http_readonly_queries_on_client_close",
  "log_comment",
]);

function embedded(profile: Profile): Backend {
  const session = new Session();
  const set = (name: string, value: string | undefined): void => void session.query(`SET ${name} = ${value === undefined ? "DEFAULT" : settingValue(value)}`, "Null");
  for (const [name, value] of Object.entries(profile)) set(name, value);
  // Serialize async session calls so concurrent queries (e.g., runtime checks) never interleave SET/restore.
  let chain: Promise<unknown> = Promise.resolve();
  return {
    command: (statement) => void session.query(statement, "Null"),
    select: (sql, params, asked) => {
      const names = Object.keys(asked);
      for (const name of names) set(name, asked[name]);
      try {
        return Object.keys(params).length ? session.queryBind(sql, params, "TSVWithNames") : session.query(sql, "TSVWithNames");
      } finally {
        // Back to what the run holds: the profile's value, or the server's own.
        for (const name of names) set(name, profile[name]);
      }
    },
    selectBytes: (sql, params, format, asked, signal) => {
      const run = async (): Promise<BytesReply> => {
        if (signal?.aborted) throw signal.reason ?? new DOMException("Query was aborted.", "AbortError");
        const names = Object.keys(asked);
        for (const name of names) set(name, asked[name]);
        try {
          const opts = signal ? { format, signal } : { format };
          const res = Object.keys(params).length
            ? await session.queryBindAsync(sql, params, opts)
            : await session.queryAsync(sql, opts);
          return { bytes: res.bytes(), elapsed: res.elapsed, rowsRead: res.rowsRead, bytesRead: res.bytesRead };
        } finally {
          for (const name of names) set(name, profile[name]);
        }
      };
      const next = chain.then(run, run);
      chain = next.catch(() => {});
      return next;
    },
  };
}

// The tests are synchronous, as the embedded engine is, and `fetch` is not. So the request is made
// on a worker thread, and this thread sleeps on a shared cell until the answer is in.
const WORKER = `
const { parentPort } = require("node:worker_threads");
parentPort.on("message", async ({ request, signal, port }) => {
  let reply;
  try {
    const response = await fetch(request.url, { method: "POST", headers: request.headers, body: request.body });
    reply = { status: response.status, text: await response.text(), code: response.headers.get("x-clickhouse-exception-code") };
  } catch (error) {
    reply = { status: 0, text: String((error && error.cause) || error), code: null };
  }
  port.postMessage(reply);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
`;

interface Reply {
  readonly status: number;
  readonly text: string;
  readonly code: string | null;
}

/** How long one statement may take before the run gives up on the server, in milliseconds. */
const TIMEOUT = 120_000;

function http(url: string, profile: Profile): Backend {
  const worker = new Worker(WORKER, { eval: true });
  worker.unref();
  const where = new URL(url).host;
  const post = (sql: string, params: Record<string, unknown>, session: Profile = {}): string => {
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const { port1, port2 } = new MessageChannel();
    worker.postMessage({ request: httpRequest(url, sql, params, { ...profile, ...session }), signal, port: port2 }, [port2]);
    const waited = Atomics.wait(signal, 0, 0, TIMEOUT);
    const reply = receiveMessageOnPort(port1)?.message as Reply | undefined;
    port1.close();
    if (waited === "timed-out" || !reply) throw new Error(`ClickHouse at ${where} [${profileName(profile)}]: no answer in ${TIMEOUT / 1000}s`);
    if (reply.status !== 200 || reply.code) throw new Error(`ClickHouse at ${where} [${profileName(profile)}]: ${reply.status ? `HTTP ${reply.status}: ` : ""}${reply.text.trim()}`);
    return reply.text;
  };
  const selectBytes = async (sql: string, params: Record<string, unknown>, format: "RowBinaryWithNamesAndTypes" | "ArrowStream", session: Profile = {}, signal?: AbortSignal): Promise<BytesReply> => {
    const req = httpRequest(url, `${sql} FORMAT ${format}`, params, { ...profile, ...session });
    const res = await fetch(req.url, { method: "POST", headers: req.headers, body: req.body, ...(signal ? { signal } : {}) });
    if (!res.ok) throw new Error(`ClickHouse at ${where}: HTTP ${res.status}: ${(await res.text()).trim()}`);
    return { bytes: new Uint8Array(await res.arrayBuffer()), elapsed: 0, rowsRead: 0, bytesRead: 0 };
  };
  return { command: (statement) => void post(statement, {}), select: post, selectBytes };
}

export class Engine {
  readonly target: Target;
  readonly #backend: Backend;
  #known: ReadonlySet<string | null> | undefined;

  constructor(target: Target = targetOf()) {
    this.target = target;
    this.#backend = target.url ? http(target.url, target.profile) : embedded(target.profile);
  }

  /** DDL and inserts: statements with no result. */
  exec(statement: string): void {
    this.#backend.command(statement);
  }

  /**
   * The database a run loads its tables into. On a server it must not be there already: the tests
   * create their tables without IF NOT EXISTS, and a compiled query names its database, so a run
   * cannot be moved to a database of its own. One run, one fresh server. CHDF_ENGINE_RESET=1
   * drops what is there instead, for a server that is only ever a test server.
   */
  create(database: string, options: { readonly memory?: boolean } = {}): void {
    const name = "`" + database.replace(/[\\`]/g, "\\$&") + "`";
    const engineClause = options.memory ? " ENGINE = Memory" : "";
    if (!this.target.url) return this.exec(`CREATE DATABASE IF NOT EXISTS ${name}${engineClause}`);
    if (this.target.reset) this.exec(`DROP DATABASE IF EXISTS ${name} SYNC`);
    else if (this.query("SELECT count() AS n FROM system.databases WHERE name = {name:String}", { name: database })[0]?.["n"] !== "0") {
      throw new Error(`ClickHouse at ${new URL(this.target.url).host} already has a database ${database}. A run needs a fresh server; CHDF_ENGINE_RESET=1 drops it.`);
    }
    this.exec(`CREATE DATABASE ${name}${engineClause}`);
  }

  /** Loads rows as JSON objects, one per row. */
  load(table: string, rows: readonly object[]): void {
    if (rows.length === 0) return;
    this.#backend.command(`INSERT INTO ${table} FORMAT JSONEachRow\n${rows.map((row) => JSON.stringify(row)).join("\n")}`);
  }

  /**
   * Runs raw SQL with parameters already in wire form. `session` is settings of the request, as a client sets
   * them (a zone, a date format): they hold while the parameters are read, on both engines.
   */
  query(sql: string, params: Record<string, unknown> = {}, session: Profile = {}): Row[] {
    return parseRows(this.#backend.select(sql, params, sessionOf(session)));
  }

  /**
   * Runs raw SQL as `query` does, and gives each column's type as the server describes the result, read from the answer itself
   * (`TabSeparatedWithNamesAndTypes`): no query is wrapped around the statement to ask for them.
   */
  typed(sql: string, params: Record<string, unknown> = {}, session: Profile = {}): { rows: Row[]; types: Record<string, string> } {
    const text = this.#backend.select(`${sql} FORMAT TabSeparatedWithNamesAndTypes`, params, sessionOf(session));
    const [header = "", types = "", ...lines] = text.replace(/\n$/, "").split("\n");
    const names = header.split("\t").map((name) => unescape(name) ?? "");
    return { rows: parseRows([header, ...lines].join("\n")), types: Object.fromEntries(types.split("\t").map((type, i) => [names[i]!, unescape(type) ?? ""])) };
  }

  /**
   * The settings among `pins` that this server has. A profile applies where its settings exist (§14):
   * a server refuses a statement that names a setting it lacks, and what the pin protects against
   * cannot happen there. The embedded engine is the newest ClickHouse, so a name it lacks is a
   * mistake in the test and is refused: a mistyped pin would otherwise pin nothing, everywhere.
   */
  existing<S extends Readonly<Record<string, string | number>>>(pins: S): Partial<S> {
    this.#known ??= new Set(this.query("SELECT name FROM system.settings").map((row) => row["name"] ?? null));
    const missing = Object.keys(pins).filter((name) => !this.#known!.has(name));
    if (missing.length && !this.target.url) throw new Error(`ClickHouse ${this.version()} (embedded) has no setting ${missing.join(", ")}`);
    return Object.fromEntries(Object.entries(pins).filter(([name]) => !missing.includes(name))) as Partial<S>;
  }

  /**
   * Compiles a frame and runs it, as of `now` where it is given. `settings` is appended where the server has them, for the settings matrix (L9).
   * An optional parameter the frame leaves unbound is omitted, unless `sent` sets it (`setParams`). `session` is
   * settings of the request (`query`).
   */
  run(frame: Runnable, settings: Record<string, string | number> = {}, sent: Readonly<Record<string, unknown>> = {}, session: Profile = {}, now?: string): Row[] {
    // The relative times are resolved to `now` where it is given, and left for `sent` to bind where it is not (§11.3).
    const compiled = frame.sql(now === undefined ? undefined : { now });
    const required = compiled.unbound.filter((p) => p.required);
    if (required.length) throw new Error(`unbound: ${required.map((p) => p.name).join(", ")}`);
    // A number is written bare and a word quoted, and what is neither is refused, as a profile's are.
    const pins = sessionOf(Object.fromEntries(Object.entries(this.existing(settings)).map(([name, value]) => [name, String(value)])));
    const tail = Object.entries(pins).map(([name, value]) => `${name} = ${settingValue(value)}`).join(", ");
    return this.query(tail ? `${compiled.sql} SETTINGS ${tail}` : compiled.sql, { ...wireParams(compiled as never), ...sent }, session);
  }

  /**
   * Expose this engine as a chdf `Transport` (D1): over HTTP it delegates to chdf's direct HTTP transport
   * (applying any profile settings), and on the embedded engine it runs `PROBE_SQL` and compiled queries
   * natively in `RowBinaryWithNamesAndTypes` or `ArrowStream` bytes.
   */
  transport(): Transport {
    if (this.target.url) {
      const parsed = new URL(this.target.url);
      const auth = parsed.username || parsed.password
        ? { basic: { user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) } }
        : undefined;
      parsed.username = "";
      parsed.password = "";
      const direct = createDirectTransport({ url: parsed.toString(), ...(auth ? { auth } : {}) });
      const profileEntries = Object.entries(this.target.profile);
      if (profileEntries.length === 0) return direct;
      return Object.freeze({
        kind: direct.kind,
        probe: (signal?: AbortSignal) => direct.probe(signal),
        execute: (request: TransportRequest) => {
          if (!("sql" in request.query)) return direct.execute(request);
          const own = new Set(request.query.settings.map(([k]) => k));
          const merged = [
            ...profileEntries.filter(([k]) => !own.has(k)).map(([k, v]) => [k, v] as const),
            ...request.query.settings,
          ];
          return direct.execute({ ...request, query: { ...request.query, settings: merged } });
        },
      });
    }

    const probeSql = PROBE_SQL.replace(/\s+FORMAT\s+\S+\s*$/i, "");
    const backend = this.#backend;
    return Object.freeze({
      kind: "direct" as const,
      probe: async (signal?: AbortSignal) => {
        const reply = await backend.selectBytes(probeSql, {}, "RowBinaryWithNamesAndTypes", {}, signal);
        return {
          capabilities: buildCapabilities(reply.bytes, {
            headersReadable: true,
            exceptionTag: true,
            summaryReadable: true,
          }),
        };
      },
      execute: async (request: TransportRequest): Promise<TransportResponse> => {
        if (!("sql" in request.query)) {
          throw new ChdfError("E-CAPABILITY", "Sealed queries require an endpoint transport.");
        }
        const query = request.query;
        const execSql = (query.wireSql || query.sql).replace(/(?:\s+FORMAT\s+\S+)?\s*;?\s*$/i, "");
        const codec: Codec = query.codec;
        const format: "RowBinaryWithNamesAndTypes" | "ArrowStream" = codec === "row_binary" ? "RowBinaryWithNamesAndTypes" : "ArrowStream";
        const sessionSettings: Record<string, string> = {};
        if (format === "ArrowStream") sessionSettings["output_format_arrow_compression_method"] = "none";
        for (const [k, v] of query.settings) {
          if (!HTTP_ONLY_SETTINGS.has(k)) sessionSettings[k] = v;
        }
        const rawParams = wireParams(query as never);
        const params: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawParams)) {
          params[k] = typeof v === "object" && v !== null && !Array.isArray(v) ? wireParamText(v) : v;
        }
        let reply: BytesReply;
        try {
          reply = await backend.selectBytes(execSql, params, format, sessionOf(sessionSettings), request.signal);
        } catch (error) {
          if (error instanceof ChdfError) throw error;
          if (request.signal?.aborted) throw request.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
          const exc = parseServerException(error instanceof Error ? error.message : String(error));
          throw new ChdfError("E-SERVER", exc.message, {
            server: { code: exc.code, message: exc.message, queryId: request.queryId },
          });
        }
        async function* oneBatch(): AsyncIterable<Uint8Array> {
          yield reply.bytes;
        }
        const out: TransportResponse = Object.freeze({ codec, batches: oneBatch() });
        responseMeta.set(out, {
          expectedRows: null,
          summary: Object.freeze({
            elapsedMs: reply.elapsed * 1000,
            rowsRead: BigInt(reply.rowsRead),
            bytesRead: BigInt(reply.bytesRead),
          }),
        });
        return out;
      },
    });
  }

  version(): string {
    return this.query("SELECT version() AS v")[0]?.["v"] ?? "unknown";
  }
}
