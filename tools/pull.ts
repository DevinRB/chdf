// `chdf pull`, as far as it is built: a catalog snapshot of an engine's
// databases, and the static types beside it (spec §4.6). The reading is
// src/pull.ts; this file is the I/O around it, and it is a tool, not part of
// the package.
//
//   node tools/pull.ts     pulls again what the repository commits:
//                            dogfood/catalog.json and dogfood/catalog.d.ts, from the tables of dogfood/tables.ts
//                            fixtures/discovery.snapshot.json, from the discovery fixture's declaration
//
// A committed snapshot leaves out what changes as rows arrive (`stats: false`)
// and keeps the instant it was first pulled at, so it is a function of the
// declaration and of the server, and test/catalog.test.ts can hold it to a
// fresh pull. The instant moves only when the model does.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { CatalogSnapshot, RoleOverlay, TableSemanticsOverlay } from "../spec/contracts.ts";
import { FUNCTIONS_WITH_SIGNATURE_SQL, STATEMENTS, snapshotOf, typesOf, type Row } from "../src/pull.ts";

/** Anything that answers a statement with rows of text: `Engine` of dogfood/engine.ts is one. */
export interface Queryable {
  query(sql: string, params?: Record<string, unknown>): Row[];
  version(): string;
}

export interface PullOptions {
  readonly pulledAt: string;
  readonly annotations?: readonly RoleOverlay[];
  readonly semantics?: readonly TableSemanticsOverlay[];
  readonly stats?: boolean;
}

/** A snapshot of `databases` on `engine`, with the server's functions: four metadata statements, and no row of data read (spec §4.1). */
export function pull(engine: Queryable, databases: readonly string[], options: PullOptions): CatalogSnapshot {
  const rows = (statement: string): Row[] => engine.query(statement, { databases });
  const optionalRows = (statement: string): Row[] | undefined => {
    try {
      return rows(statement);
    } catch (err) {
      if (err instanceof Error && /\b497\b|ACCESS_DENIED|Not enough privileges/i.test(err.message)) return undefined;
      throw err;
    }
  };
  let functions: Row[] | undefined;
  try {
    functions = rows(FUNCTIONS_WITH_SIGNATURE_SQL);
  } catch (err) {
    if (err instanceof Error && /\b497\b|ACCESS_DENIED|Not enough privileges/i.test(err.message)) functions = undefined;
    else if (err instanceof Error && /\b47\b|UNKNOWN_IDENTIFIER|Unknown expression identifier.*signature/i.test(err.message)) functions = optionalRows(STATEMENTS.functions);
    else throw err;
  }
  const combinators = functions ? optionalRows(STATEMENTS.combinators) : undefined;
  return snapshotOf({
    serverVersion: engine.version(),
    tables: rows(STATEMENTS.tables),
    columns: rows(STATEMENTS.columns),
    ...(functions ? { functions, ...(combinators ? { combinators } : {}) } : {}),
    ...options,
  });
}

const root = new URL("../", import.meta.url);
export const COMMITTED = {
  dogfood: new URL("dogfood/catalog.json", root),
  dogfoodTypes: new URL("dogfood/catalog.d.ts", root),
  discovery: new URL("fixtures/discovery.snapshot.json", root),
};

export const committed = (at: URL): CatalogSnapshot => JSON.parse(readFileSync(at, "utf8")) as CatalogSnapshot;
/** JSON for a person to read in a diff: a value that fits on a line is on one. */
function layout(value: unknown, indent: string): string {
  const flat = JSON.stringify(value);
  if (value === null || typeof value !== "object" || flat.length + indent.length <= 160) return flat;
  const inner = `${indent}  `;
  const entries = Array.isArray(value) ? value.map((item) => layout(item, inner)) : Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${layout(item, inner)}`);
  return `${Array.isArray(value) ? "[" : "{"}\n${entries.map((entry) => inner + entry).join(",\n")}\n${indent}${Array.isArray(value) ? "]" : "}"}`;
}

export const written = (snapshot: CatalogSnapshot): string => `${layout(snapshot, "")}\n`;

/** The types of the dogfood catalog, as `catalog.d.ts` holds them (with JSDoc metadata, decision 0119). */
export const dogfoodTypes = (snapshot: CatalogSnapshot): string => typesOf(snapshot, "Chdf", "../src/index.ts", { docs: true });

/** A snapshot with the two things a fresh pull of the same model may differ in set aside: the server's version and the instant. */
export const model = (snapshot: CatalogSnapshot): CatalogSnapshot => ({ ...snapshot, serverVersion: "", pulledAt: "" });

/**
 * A fresh pull as the committed snapshot would hold it: of the server the committed one was pulled from, the same; of another, with
 * the committed list of functions, which is the server's and not the model's (§5.5).
 */
export const asCommitted = (fresh: CatalogSnapshot, committed: CatalogSnapshot): CatalogSnapshot => {
  const { functions: _functions, ...rest } = fresh;
  return { ...(fresh.serverVersion === committed.serverVersion ? fresh : { ...rest, ...(committed.functions ? { functions: committed.functions } : {}) }), serverVersion: committed.serverVersion };
};

if (import.meta.main) {
  const { Engine } = await import("../dogfood/engine.ts");
  const dogfood = await import("../dogfood/tables.ts");
  const { discovery } = await import("../fixtures/index.ts");
  const { load } = await import("../test/fixtures.ts");
  const engine = new Engine();
  if (engine.target.url) throw new Error("The committed snapshots are pulled from the embedded engine: unset CHDF_ENGINE_URL.");
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  /** The snapshot as it is now. It keeps the instant of the committed one while the model is the same. */
  const again = (at: URL, databases: readonly string[], annotations?: readonly RoleOverlay[], semantics?: readonly TableSemanticsOverlay[]): CatalogSnapshot => {
    const before = existsSync(at) ? committed(at) : undefined;
    const fresh = pull(engine, databases, { pulledAt: now, stats: false, ...(annotations ? { annotations } : {}), ...(semantics ? { semantics } : {}) });
    const same = before !== undefined && JSON.stringify(model(before)) === JSON.stringify(model(fresh));
    const snapshot = same ? { ...fresh, pulledAt: before.pulledAt } : fresh;
    writeFileSync(at, written(snapshot));
    console.log(`${at.pathname.slice(root.pathname.length)}: ${same ? "the same model" : "pulled"}, catalogVersion ${snapshot.catalogVersion}, ClickHouse ${snapshot.serverVersion}`);
    return snapshot;
  };
  dogfood.create(engine);
  writeFileSync(COMMITTED.dogfoodTypes, dogfoodTypes(again(COMMITTED.dogfood, [dogfood.DATABASE], dogfood.annotations, dogfood.semantics)));
  load(engine, discovery.inputs);
  again(COMMITTED.discovery, [discovery.inputs.database]);
}
