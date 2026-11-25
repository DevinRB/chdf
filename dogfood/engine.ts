// An embedded ClickHouse, for tests and for the dogfood report. It is the real
// engine in-process (the `chdb` package), so "does this SQL mean what we say"
// is answered on every commit with no server to start.
//
// This is a development dependency. chdf itself depends on nothing.

import { Session } from "chdb";
import { wireParams } from "../src/index.ts";

/** One result row: canonical text per column, NULL as null. No float stands between the engine and a check. */
export type Row = Record<string, string | null>;

export interface Runnable {
  sql(): { readonly sql: string; readonly params: readonly unknown[]; readonly unbound: readonly { readonly name: string }[] };
}

const unescape = (cell: string): string | null =>
  cell === "\\N" ? null : cell.replace(/\\([\\tnr0'])/g, (_, c: string) => ({ "\\": "\\", t: "\t", n: "\n", r: "\r", "0": "\0", "'": "'" })[c] ?? c);

export class Engine {
  readonly #session = new Session();

  /** DDL and inserts: statements with no result. */
  exec(statement: string): void {
    this.#session.query(statement, "Null");
  }

  /** Loads rows as JSON objects, one per row. */
  load(table: string, rows: readonly object[]): void {
    if (rows.length === 0) return;
    this.#session.query(`INSERT INTO ${table} FORMAT JSONEachRow\n${rows.map((row) => JSON.stringify(row)).join("\n")}`, "Null");
  }

  /** Runs raw SQL with parameters already in wire form. */
  query(sql: string, params: Record<string, unknown> = {}): Row[] {
    const text = this.#session.queryBind(sql, params, "TSVWithNames");
    const [header, ...lines] = text.replace(/\n$/, "").split("\n");
    if (header === undefined || header === "") return [];
    const names = header.split("\t").map((name) => unescape(name) ?? "");
    return lines.map((line) => {
      const cells = line.split("\t");
      return Object.fromEntries(names.map((name, i) => [name, unescape(cells[i] ?? "")]));
    });
  }

  /** Compiles a frame and runs it. `settings` is appended, for the settings matrix (L9). */
  run(frame: Runnable, settings: Record<string, string | number> = {}): Row[] {
    const compiled = frame.sql();
    if (compiled.unbound.length) throw new Error(`unbound: ${compiled.unbound.map((p) => p.name).join(", ")}`);
    const tail = Object.entries(settings).map(([name, value]) => `${name} = ${value}`).join(", ");
    return this.query(tail ? `${compiled.sql} SETTINGS ${tail}` : compiled.sql, wireParams(compiled as never));
  }

  version(): string {
    return this.query("SELECT version() AS v")[0]?.["v"] ?? "unknown";
  }
}
