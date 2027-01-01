// Offline catalog (issue #27; spec §4.1–§4.3; L2, L14, S25): a snapshot defines
// the data model without a live server connection.
//
//   - catalog(snapshot) produces frames identical to tableRef for the same tables
//     and matches the discovery fixture model (closed/declared domains, constraints).
//   - Values outside closed domains fail with E-VALUE; values outside declared
//     lists compile identically and trigger A-VALUE-OUTSIDE in advise().
//   - The four §4.2 CHECK constraint shapes are recognized from ClickHouse DDL
//     and everything else is ignored (verified against the E6 corpus).
//   - Snapshots are untrusted input: malformed or hostile snapshots are rejected.
//
// Tests here run against the embedded ClickHouse engine. Committed snapshots are
// compared against fresh pulls in test/dogfood.test.ts and test/fixtures.test.ts.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import ts from "ts-floor";
import { Engine } from "../dogfood/engine.ts";
import { model as probeModel, snapshot as probeSnapshot } from "../dogfood/uses.ts";
import { discovery, orders, snapshot as discoverySnapshot, spec as discoverySpec, venues } from "../fixtures/discovery.ts";
import { MAX_ENTRIES, specOf, versionOf } from "../src/catalog.ts";
import { ChdfError, canonicalize, catalog, law, loadPlan, param, planHash, t, tableRef, type AnyFrame, type CatalogSnapshot, type ChDtype } from "../src/index.ts";
import { buildConnection, syncMockConnection } from "../src/connect.ts";
import { defaultCapabilities } from "../src/probe.ts";
import { createMockTransport } from "../src/transport.ts";
import { MAX_SUGGESTIONS, constraintsOf, dtypeOf, recognise, snapshotOf as pulledSnapshot, typesOf } from "../src/pull.ts";
import { seal } from "../src/seal.ts";
import { pull } from "../tools/pull.ts";
import { DB, MALFORMED, QUIRK, SHAPES, TABLES, TEXT_COMPARISONS, storedName } from "./constraints.ts";
import { rng } from "./generate.ts";
import { KEYS, NO_TYPE, ORDERS, generateDomainCase, hostile, ran, shop, shrinkDomainCase, snapshotOf, table, type Columns, type DomainCase } from "./snapshots.ts";

/** Internal runtime shape of a built frame. */
interface Built {
  readonly c: Readonly<Record<string, Operand>>;
  readonly cols: readonly { readonly name: string; readonly rt: Readonly<Record<string, unknown>> }[];
  filter(...predicates: unknown[]): Built;
  select(...names: string[]): Built;
  rename(map: Record<string, string>): Built;
  union(...others: Built[]): Built;
  bind(values: Record<string, unknown>): Built;
  sql(): { readonly sql: string; readonly params: readonly { readonly name: string; readonly type: string; readonly value: unknown }[]; readonly planHash: string };
  advise(): readonly { readonly code: string; readonly message: string; readonly suggestion?: string }[];
  info(): { readonly fields: readonly { readonly name: string; readonly roles: readonly string[]; readonly domain: Readonly<Record<string, any>> }[] };
  toIR(): Parameters<typeof canonicalize>[0];
}
interface Operand {
  eq(value: unknown): unknown;
  ne(value: unknown): unknown;
  isIn(values: unknown): unknown;
  readonly is?: Readonly<Record<string, unknown>>;
}
interface Model {
  readonly db: Readonly<Record<string, Readonly<Record<string, Built & { readonly database: string; readonly table: string; readonly opened: boolean; open(): Promise<unknown> }>>>>;
  readonly catalogVersion: string;
  table(database: unknown, table: unknown): Built;
  info(): { readonly tables: readonly { readonly database: string; readonly table: string; readonly observedAt?: string }[] };
}
const load = (snapshot: unknown, options?: unknown): Model => (catalog as unknown as (snapshot: unknown, options?: unknown) => Model)(snapshot, options);
const built = (frame: unknown): Built => frame as Built;

function refusal(run: () => unknown): { code: string; message: string } | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ChdfError, `expected ChdfError, got: ${String(error)}`);
    return { code: error.code, message: error.message };
  }
  return undefined;
}

const typeOf = (rt: Readonly<Record<string, unknown>>): string => (rt["nullable"] ? `Nullable(${String(rt["text"])})` : String(rt["text"]));

// ---- snapshot data model --------------------------------------------------------------------

test("catalog(snapshot) produces the same schema, IR, and SQL as tableRef for matching tables", () => {
  const model = load(discoverySnapshot);
  for (const [name, declared] of [["orders", orders], ["venues", venues]] as const) {
    const pulled = model.db["discovery"]![name]!;
    const written = built(declared);
    // Schema: identical column order and runtime types.
    assert.deepEqual(pulled.cols.map((col) => col.name), written.cols.map((col) => col.name), name);
    for (const [i, col] of pulled.cols.entries()) {
      const other = written.cols[i]!.rt;
      const { pulled: day, hint, ...rt } = col.rt;
      // Snapshots additionally attach pull date on Enums and suggestion hints on declared lists.
      assert.deepEqual(rt, other, `${name}.${col.name}`);
      assert.equal(day, other["kind"] === "enum" ? discoverySnapshot.pulledAt.slice(0, 10) : undefined, `${name}.${col.name}`);
      assert.deepEqual(hint, name === "orders" && col.name === "tier" ? ["gold", "silver", "bronze"] : undefined, `${name}.${col.name}`);
    }
    // Identical base scan IR and compiled SQL.
    assert.equal(canonicalize(pulled.toIR()), canonicalize(written.toIR()), name);
    assert.deepEqual(pulled.sql(), written.sql(), name);
  }
  // Equivalent query chains produce identical SQL.
  const chain = (frame: Built): Built => built((frame as unknown as typeof orders).filter((r) => [r.status.is.filled, r.tier.eq("gold"), r.qty.gt(param("least"))]).bind({ least: 2 }).valueCounts("region"));
  assert.deepEqual(chain(model.db["discovery"]!["orders"]!).sql(), chain(built(orders)).sql());
});

test("discovery fixture offline model matches expected closed domains, declared lists, constraints, and dictionaries", () => {
  const model = load(discoverySnapshot);
  const pulledOrders = discoverySnapshot.tables.find((one) => one.table === "orders")!;
  const stated = (name: string): readonly Record<string, string | null>[] => discovery.cases.find((one) => one.name === name)!.expected;
  // Constraints match the discovery fixture expectation.
  assert.deepEqual(
    pulledOrders.constraints.map((c) => ({ name: c.name, kind: c.kind, expression: c.expression, recognised: String(c.recognised) })),
    stated("the constraints, as the catalog shows them"),
  );
  // Column domains match the discovery fixture expectation.
  assert.deepEqual(
    pulledOrders.columns.flatMap((c) => (c.domain.list?.values ?? []).map((one) => ({ column: c.name, standing: c.domain.list!.standing, source: c.domain.list!.sources.join(), value: one.value }))),
    stated("info(): the domains"),
  );
  // ASSUME constraints are not treated as declared ranges even when their expression shape is recognized.
  assert.deepEqual(pulledOrders.columns.filter((c) => c.domain.range).map((c) => c.name), []);
  assert.equal(recognise("qty > 0")?.shape, "compare");
  // Both closed domains and declared lists populate .is, but only closed domains reject unlisted values.
  const frame = model.db["discovery"]!["orders"]!;
  assert.deepEqual(Object.keys(frame.c["status"]!.is!), ["new", "filled", "cancelled"]);
  assert.deepEqual(Object.keys(frame.c["tier"]!.is!), ["gold", "silver", "bronze"]);
  assert.equal(frame.c["region"]!.is, undefined);
  assert.equal(refusal(() => frame.c["status"]!.eq("shipped"))?.code, "E-VALUE");
  assert.equal(refusal(() => frame.c["tier"]!.eq("platinum")), undefined);
  // Column types and dictionaries match the fixture specification.
  assert.deepEqual(pulledOrders.columns.map((c) => [c.name, c.typeText]), Object.entries(discoverySpec.orders).map(([name, type]) => [name, type.text]));
  assert.deepEqual(discoverySnapshot.dictionaries.map((d) => [d.database, d.name, d.attributes]), [["discovery", "venue_names", [["name", "String"]]]]);
  // Inferred dimension roles include Enum and LowCardinality columns (spec §4.3).
  assert.deepEqual(pulledOrders.roles.inferred, { dimensions: [["status", {}], ["region", {}]] });
});

test("L2 [fixture]: catalog namespaces are frozen null-prototype objects with own data properties for arbitrary table names", () => {
  const names = ["__proto__", "constructor", "then", "2024", "toString", "hasOwnProperty", "http.route", "sel`ect", "it's", "x'; DROP TABLE y --"];
  const snapshot = snapshotOf(names.flatMap((database) => names.slice(0, 3).map((name) => table(database, name, [[name, "UInt8"], [name === "__proto__" ? "valueOf" : "__proto__", "String"]]))));
  const model = load(snapshot);
  const plain = (namespace: object, expected: readonly string[], what: string): void => {
    assert.equal(Object.getPrototypeOf(namespace), null, what);
    assert.ok(Object.isFrozen(namespace), what);
    assert.deepEqual(Reflect.ownKeys(namespace).map(String).sort(), [...expected].sort(), what);
    for (const key of Reflect.ownKeys(namespace)) {
      const property = Object.getOwnPropertyDescriptor(namespace, key)!;
      assert.ok("value" in property && property.enumerable && !property.writable && !property.configurable, `${what}.${String(key)} must be an own data property`);
    }
  };
  plain(model.db, names, "db");
  for (const database of names) {
    plain(model.db[database]!, names.slice(0, 3), `db[${database}]`);
    for (const name of names.slice(0, 3)) {
      const frame = model.db[database]![name]!;
      plain(frame.c, [name, name === "__proto__" ? "valueOf" : "__proto__"], `db[${database}][${name}].c`);
      // Each table handle is already open, frozen, and non-thenable (L1).
      assert.deepEqual([frame.database, frame.table, frame.opened, "then" in frame], [database, name, true, false]);
      assert.ok(Object.isFrozen(frame));
      assert.equal(model.table(database, name), frame, "table() returns the same frame instance");
      // Every identifier is backtick-quoted in SQL (L8).
      assert.match(frame.sql().sql, /^SELECT .* FROM `/);
    }
  }
  // The catalog itself is frozen and non-thenable.
  assert.ok(Object.isFrozen(model));
  assert.equal("then" in model, false);
  // Applying a verb returns a plain frame without table-handle metadata properties.
  const made = model.db["2024"]!["then"]!.select("then") as unknown as Record<string, unknown>;
  assert.deepEqual(["database", "table", "opened"].map((key) => key in made), [false, false, false]);
});

test("snapshot tables start open, open() resolves to the same frame, and terminals throw E-OFFLINE", async () => {
  const model = load(shop());
  const orders_ = model.db["shop"]!["orders"]!;
  assert.equal(orders_.opened, true);
  assert.equal(await orders_.open(), orders_);
  assert.equal(await (model.table("shop", "orders") as typeof orders_).open(), orders_);
  // Execution terminals throw E-OFFLINE on catalog frames (spec §4.1).
  assert.equal(refusal(() => (orders_ as unknown as { collect(): unknown }).collect())?.code, "E-OFFLINE");
});

test("table() resolves tables by name and throws E-NAME with nearest suggestion on missing names", () => {
  const model = load(shop());
  assert.match(refusal(() => model.table("shop", "order"))!.message, /^E-NAME: Table "order" not found in database "shop"\. Did you mean "orders"\?$/);
  assert.match(refusal(() => model.table("shpo", "orders"))!.message, /^E-NAME: Database "shpo" not found in catalog\. Did you mean "shop"\?$/);
  for (const [database, name] of [["shop", "toString"], ["__proto__", "orders"], ["shop", "__proto__"], [undefined, undefined], [{ toString: () => "shop" }, "orders"], ["shop", 1]]) {
    assert.equal(refusal(() => model.table(database, name))?.code, "E-NAME", JSON.stringify([database, name]));
  }
});

test("catalog exposes only its contract members and omits guide()", () => {
  const model = load(shop()) as unknown as Record<string, () => unknown>;
  // info() is covered in detail by test/info.test.ts (decision 0054).
  assert.equal((model["info"]!() as { tables: readonly unknown[] }).tables.length, 1);
  // guide() lives in the separate chdf/guide entry point, not on Catalog (decisions 0022, 0048).
  assert.deepEqual(Object.keys(model).sort(), ["annotate", "catalogVersion", "db", "frame", "info", "table"]);
});

test("catalogVersion hashes (database, table, column, type) tuples and ignores metadata changes", () => {
  const base = shop();
  assert.equal(load(base).catalogVersion, base.catalogVersion);
  assert.match(base.catalogVersion, /^[0-9a-f]{32}$/);
  const version = (columns: Columns, database = "shop", name = "orders"): string => snapshotOf([table(database, name, columns)]).catalogVersion;
  const same = version(ORDERS);
  assert.equal(same, base.catalogVersion);
  // Enum label changes are type changes and update catalogVersion (spec §4.6).
  assert.notEqual(version(ORDERS.map(([name, type]) => [name, name === "status" ? "Enum8('new' = 1, 'filled' = 2, 'cancelled' = 3)" : type])), same);
  assert.notEqual(version(ORDERS.map(([name, type]) => [name === "id" ? "number" : name, type])), same);
  assert.notEqual(version(ORDERS, "store"), same);
  assert.notEqual(version(ORDERS, "shop", "order"), same);
  // Non-schema metadata (serverVersion, pulledAt, comments, engines) does not affect catalogVersion.
  assert.equal(version(ORDERS.map(([name, type]) => [name, type])), same);
  const other: CatalogSnapshot = { ...base, serverVersion: "27.1.1.1", pulledAt: "2027-01-01T00:00:00Z", tables: base.tables.map((one) => ({ ...one, comment: "orders", engine: "MergeTree" })) };
  assert.equal(load(other).catalogVersion, same);
  // Tuple boundaries are delimited so ("a", "bc") and ("ab", "c") hash differently.
  assert.notEqual(versionOf([table("a", "bc", [["x", "UInt8"]])]), versionOf([table("ab", "c", [["x", "UInt8"]])]));
});

// ---- domains ---------------------------------------------------------------------------------

test("L14 [fixture]: stale snapshots reject missing Enum labels with E-VALUE naming the snapshot pull date", () => {
  // Verify the discovery fixture's stale-snapshot case (fixtures/discovery.ts).
  const stale = discovery.cases.find((one) => one.name === "a stale snapshot")!;
  assert.deepEqual(stale.params.flatten!(stale.params.build), [{ code: "E-VALUE", names: "2026-09-01" }]);
  assert.deepEqual(stale.expected, [{ code: "E-VALUE", names: "2026-09-01" }]);
  // The current discovery snapshot includes the "cancelled" label.
  assert.equal(refusal(() => load(discoverySnapshot).db["discovery"]!["orders"]!.c["status"]!.eq("cancelled")), undefined);
  // The snapshot pull date appears in E-VALUE errors for literals, lists, and bound parameters.
  const frame = load(snapshotOf([table("shop", "orders", ORDERS)], "2026-03-04T23:59:59Z")).db["shop"]!["orders"]!;
  const status = frame.c["status"]!;
  for (const run of [() => status.eq("cancelled"), () => status.ne("cancelled"), () => status.isIn(["new", "cancelled"]), () => frame.filter(status.eq(param("s"))).bind({ s: "cancelled" }).sql(), () => frame.filter(status.isIn(param("s"))).bind({ s: ["cancelled"] }).sql()]) {
    const refused = refusal(run)!;
    assert.equal(refused.code, "E-VALUE");
    assert.match(refused.message, /"cancelled" is not a label of .*: new, filled \(S25\)\. The catalog snapshot was pulled on 2026-03-04: pull again if the label is newer\./);
  }
  // Closest valid label is still suggested.
  assert.match(refusal(() => status.eq("filed"))!.message, /Did you mean "filled"\?$/);
  // Hand-written tableRef schemas have no snapshot pull date to report.
  assert.doesNotMatch(refusal(() => tableRef("shop", "orders", { status: t.Enum("new", "filled") }).c.status.eq("cancelled" as never))!.message, /pulled/);
});

test("L14, S25 [fixture]: values outside closed domains fail compilation, while values outside declared lists compile identically and emit A-VALUE-OUTSIDE", () => {
  const frame = load(shop()).db["shop"]!["orders"]!;
  const { status, tier, size, note, ok } = frame.c as Record<string, Operand>;
  // Closed domains: Enum and Bool.
  assert.equal(refusal(() => status!.eq("new")), undefined);
  assert.equal(refusal(() => status!.eq("NEW"))?.code, "E-VALUE");
  assert.equal(refusal(() => ok!.eq("yes"))?.code, "E-TYPE");
  // Declared lists: all values compile to the exact same SQL as an unconstrained tableRef.
  const open = built(tableRef("shop", "orders", { id: t.UInt32, status: t.Enum("new", "filled"), tier: t.String, size: t.UInt8, note: t.Nullable(t.String), ok: t.Bool }));
  for (const value of ["gold", "platinum", "", "'; DROP TABLE orders --"]) {
    const declared = frame.filter(tier!.eq(value));
    assert.deepEqual(declared.sql(), open.filter(open.c["tier"]!.eq(value)).sql(), value);
    const advice = declared.advise();
    assert.deepEqual(advice.map((one) => one.code), value === "gold" ? [] : ["A-VALUE-OUTSIDE"], value);
    assert.ok(Object.isFrozen(advice));
  }
  const [one] = frame.filter(tier!.eq("glod")).advise();
  assert.deepEqual(one, { code: "A-VALUE-OUTSIDE", message: '"glod" is not in the column\'s declared value list (S25).', suggestion: 'Did you mean "gold"?' });
  assert.ok(Object.isFrozen(one));
  // Without a close match, advise() falls back to the generic A-VALUE-OUTSIDE suggestion.
  assert.equal(frame.filter(tier!.eq("xxxxxxxxxxxx")).advise()[0]!.suggestion, "Check the value against the column's known values, or refresh the list if the data has changed.");
  // Numeric declared lists also advise using canonical text comparison.
  assert.deepEqual(frame.filter(size!.eq(2)).advise(), []);
  assert.deepEqual(frame.filter(size!.eq(9)).advise().map((a) => a.message), ['"9" is not in the column\'s declared value list (S25).']);
  // Advisories cover literal lists and bound scalar/array parameters.
  assert.equal(frame.filter(tier!.isIn(["gold", "tin", "silver", "lead"])).advise().length, 2);
  assert.equal(frame.filter(tier!.eq(param("t"))).bind({ t: "tin" }).advise().length, 1);
  assert.equal(frame.filter(tier!.eq(param("t"))).bind({ t: "gold" }).advise().length, 0);
  assert.equal(frame.filter(tier!.isIn(param("t"))).bind({ t: ["gold", "tin", "lead"] }).advise().length, 2);
  // Unbound parameters and open columns produce no advisories.
  assert.deepEqual(frame.filter(tier!.eq(param("t"))).advise(), []);
  assert.deepEqual(frame.filter(note!.eq("anything")).advise(), []);
  // .is helpers on declared lists produce no advisories.
  assert.deepEqual(frame.filter(tier!.is!["silver"]).advise(), []);
  // Hand-declared t.Hint columns behave as declared lists (spec §4.2, §4.3).
  const hinted = built(tableRef("shop", "orders", { tier: t.Hint("gold", "silver") }));
  assert.deepEqual(hinted.filter(hinted.c["tier"]!.eq("tin")).advise().map((a) => a.code), ["A-VALUE-OUTSIDE"]);
  // Calling advise() does not alter compiled SQL and propagates pass-1 compilation errors.
  const asked = frame.filter(tier!.eq("tin"));
  const before = asked.sql();
  asked.advise();
  assert.deepEqual(asked.sql(), before);
  assert.equal(refusal(() => built((frame as unknown as typeof orders).select((r) => ({ x: r.tier.cast(t.Date) }))).advise())?.code, "E-CAPABILITY");
  assert.equal(built((frame.filter(tier!.eq("tin")) as unknown as typeof orders).union(frame.filter(tier!.eq("lead")) as unknown as typeof orders)).advise().length, 2);
});

/** Builds a snapshot-backed frame alongside an unconstrained tableRef twin for a generated case. */
function framesOf(c: DomainCase): { declared: Built; open: Built } {
  const type = (column: DomainCase["columns"][number]): string => (column.standing === "closed" ? `Enum8(${column.list.map((label, i) => `'${label.replace(/[\\']/g, "\\$&")}' = ${i + 1}`).join(", ")})` : column.numeric ? "UInt8" : "String");
  const columns: Columns = c.columns.map((column, i) => [`c${i}`, type(column), column.standing === "declared" ? column.list : undefined]);
  const spec = Object.fromEntries(c.columns.map((column, i) => [`c${i}`, column.standing === "closed" ? t.Enum(...column.list) : column.numeric ? t.UInt8 : t.String]));
  return { declared: load(snapshotOf([table("gen", "t", columns)])).db["gen"]!["t"]!, open: built(tableRef("gen", "t", spec)) };
}

/** Applies the case's comparison operator against the target column. */
function beside(frame: Built, c: DomainCase): Built {
  const column = frame.c[`c${c.beside}`]!;
  const value = c.columns[c.beside]!.numeric ? Number(c.value) : c.value;
  switch (c.way) {
    case "eq": return frame.filter(column.eq(value));
    case "ne": return frame.filter(column.ne(value));
    case "isIn": return frame.filter(column.isIn([value]));
    case "bind": return frame.filter(column.eq(param("p"))).bind({ p: value });
    default: return frame.filter(column.isIn(param("p"))).bind({ p: [value] });
  }
}

/** Checks L14 for a generated case, returning an error description if violated. */
function violates(c: DomainCase): string | undefined {
  const column = c.columns[c.beside]!;
  const inside = column.list.includes(c.value);
  let frames: ReturnType<typeof framesOf>;
  try {
    frames = framesOf(c);
  } catch (error) {
    return `snapshot rejected: ${String(error)}`;
  }
  let compiled: ReturnType<Built["sql"]> | undefined;
  let advice: ReturnType<Built["advise"]> = [];
  let refused: string | undefined;
  try {
    const frame = beside(frames.declared, c);
    compiled = frame.sql();
    advice = frame.advise();
  } catch (error) {
    refused = error instanceof ChdfError ? error.code : `threw ${String(error)}`;
  }
  if (column.standing === "closed" && !inside) return refused === "E-VALUE" ? undefined : `expected E-VALUE outside closed domain, got ${refused ?? "successful compile"}`;
  if (refused) return `unexpected rejection for valid or open/declared domain: ${refused}`;
  // Declared lists never affect compiled IR, SQL, parameters, or planHash.
  const twin = beside(frames.open, c);
  if (JSON.stringify(compiled) !== JSON.stringify(twin.sql())) return "SQL, params, or planHash differed from unconstrained column";
  if (canonicalize(beside(frames.declared, c).toIR()) !== canonicalize(twin.toIR())) return "plan IR differed from unconstrained column";
  const expected = column.standing === "declared" && !inside ? 1 : 0;
  if (advice.length !== expected || advice.some((one) => one.code !== "A-VALUE-OUTSIDE")) return `got ${advice.length} advisories, expected ${expected}`;
  return undefined;
}

test("L14 [property]: across generated domains, closed rejects with E-VALUE, declared emits A-VALUE-OUTSIDE without altering SQL or IR, and open stays silent", () => {
  const seen = { closedInside: 0, closedOutside: 0, declaredInside: 0, declaredOutside: 0, open: 0 };
  for (let seed = 1; seed <= 600; seed++) {
    const c = generateDomainCase(rng(seed));
    const column = c.columns[c.beside]!;
    const inside = column.list.includes(c.value);
    seen[column.standing === "open" ? "open" : (`${column.standing}${inside ? "Inside" : "Outside"}` as "closedInside")]++;
    const wrong = violates(c);
    if (wrong === undefined) continue;
    const least = shrinkDomainCase(c, (candidate) => violates(candidate) !== undefined);
    assert.fail(`seed ${seed}: ${violates(least)}\n  shrunk case: ${JSON.stringify(least)}`);
  }
  // Confirm every outcome bucket was thoroughly exercised.
  for (const [outcome, n] of Object.entries(seen)) assert.ok(n >= 40, `${outcome}: ${n} of 600`);
  // Verify the shrinker reduces a multi-column failing case to minimal shape.
  const quoted = Array.from({ length: 600 }, (_, i) => generateDomainCase(rng(i + 1))).find((c) => c.value.includes("'") && c.columns.length > 1 && c.way !== "eq")!;
  const least = shrinkDomainCase(quoted, (c) => c.value.includes("'"));
  assert.deepEqual([least.columns.length, least.value, least.way, least.columns[0]!.list.length <= 1], [1, "'", "eq", true]);
});

test("L14/observed [fixture]: complete observed lists advise A-VALUE-OUTSIDE without entering types, plans, versions or manifests; incomplete/unknown stay silent", () => {
  const base = shop();
  const baseModel = load(base);
  const baseFrame = baseModel.db["shop"]!["orders"]!;
  const stampComplete = { at: "2026-11-26T12:00:00Z", identity: "analyst@corp", complete: true } as const;
  const stampPartial = { at: "2026-11-26T12:05:00Z", identity: "analyst@corp", complete: false } as const;
  const stampUnknown = { at: "2026-11-26T12:06:00Z", identity: "analyst@corp", complete: "unknown" } as const;

  const profiled: CatalogSnapshot = {
    ...base,
    observations: [
      { database: "shop", table: "orders", column: "note", observed: stampComplete, values: [{ value: "rush", count: "3" }, { value: "wrap", count: "1" }, { value: null, count: "5" }], range: { min: "rush", max: "wrap" }, distinct: { count: "2", exact: false }, nulls: "5" },
      // Observation on a column that already has a declared list: declared standing is never downgraded.
      { database: "shop", table: "orders", column: "tier", observed: stampComplete, values: [{ value: "gold", count: "10" }], distinct: { count: "1", exact: false }, nulls: "0" },
    ],
  };
  const profModel = load(profiled);
  const frame = profModel.db["shop"]!["orders"]!;

  // Observations never enter rt, .is, catalogVersion, Plan, SQL, or SealManifest (L14).
  assert.equal(frame.c["note"]!.is, undefined);
  assert.deepEqual(frame.cols.map((col) => col.rt), baseFrame.cols.map((col) => col.rt));
  assert.equal(profModel.catalogVersion, base.catalogVersion);

  const outsideLit = frame.filter(frame.c["note"]!.eq("gift"));
  const baseOutsideLit = baseFrame.filter(baseFrame.c["note"]!.eq("gift"));
  assert.deepEqual(outsideLit.sql(), baseOutsideLit.sql());
  assert.equal(canonicalize(outsideLit.toIR()), canonicalize(baseOutsideLit.toIR()));
  const manifestObs = seal({ q: outsideLit as unknown as AnyFrame }, { target: "handlers" });
  const manifestBase = seal({ q: baseOutsideLit as unknown as AnyFrame }, { target: "handlers" });
  assert.deepEqual(manifestObs, manifestBase);
  assert.ok(!JSON.stringify(manifestObs).includes("rush") && !JSON.stringify(manifestObs).includes("wrap"));

  // Complete observed list advises A-VALUE-OUTSIDE on literals, isIn, bound params, and across rename/select/same-origin union.
  assert.deepEqual(outsideLit.advise().map((a) => a.code), ["A-VALUE-OUTSIDE"]);
  assert.deepEqual(frame.filter(frame.c["note"]!.eq("rush")).advise(), []);
  assert.deepEqual(frame.filter(frame.c["note"]!.isIn(["rush", "gift"])).advise().map((a) => a.code), ["A-VALUE-OUTSIDE"]);
  assert.deepEqual(frame.filter(frame.c["note"]!.eq(param("p"))).bind({ p: "gift" }).advise().map((a) => a.code), ["A-VALUE-OUTSIDE"]);
  assert.deepEqual(frame.filter(frame.c["note"]!.eq(param("p"))).bind({ p: "wrap" }).advise(), []);
  assert.deepEqual(frame.filter(frame.c["note"]!.isIn(param("p"))).bind({ p: ["rush", "gift"] }).advise().map((a) => a.code), ["A-VALUE-OUTSIDE"]);
  const renamed = frame.rename({ note: "memo" });
  assert.deepEqual(renamed.filter(renamed.c["memo"]!.eq("gift")).advise().map((a) => a.code), ["A-VALUE-OUTSIDE"]);

  // Declared list takes precedence over observed list: "silver" is in tier's declared list so no advisory even though only "gold" was observed.
  assert.deepEqual(frame.filter(frame.c["tier"]!.eq("silver")).advise(), []);
  assert.deepEqual(frame.filter(frame.c["tier"]!.eq("tin")).advise().map((a) => a.code), ["A-VALUE-OUTSIDE"]);

  // info() surfaces stamped observed domain, inferred dimension role (<= 1000 distinct), and TableSummary.observedAt.
  assert.equal(profModel.info().tables[0]!.observedAt, "2026-11-26T12:00:00Z");
  assert.equal(baseModel.info().tables[0]!.observedAt, undefined);
  const noteField = frame.info().fields.find((f) => f.name === "note")!;
  assert.equal(noteField.domain["list"].standing, "observed");
  assert.deepEqual(noteField.domain["list"].sources, ["observation"]);
  assert.deepEqual(noteField.domain["list"].observed, stampComplete);
  assert.equal(noteField.domain["range"].standing, "observed");
  assert.deepEqual(noteField.domain["range"].observed, stampComplete);
  assert.ok(noteField.roles.includes("dimension"));
  const tierField = frame.info().fields.find((f) => f.name === "tier")!;
  assert.equal(tierField.domain["list"].standing, "declared");

  // Incomplete (false) and "unknown" observed lists still stamp info() but NEVER advise A-VALUE-OUTSIDE.
  for (const stamp of [stampPartial, stampUnknown]) {
    const partialSnap: CatalogSnapshot = {
      ...base,
      observations: [{ database: "shop", table: "orders", column: "note", observed: stamp, values: [{ value: "rush", count: "3" }], distinct: { count: "1", exact: false }, nulls: "0" }],
    };
    const pFrame = load(partialSnap).db["shop"]!["orders"]!;
    assert.deepEqual(pFrame.filter(pFrame.c["note"]!.eq("gift")).advise(), []);
    assert.deepEqual(pFrame.filter(pFrame.c["note"]!.eq(param("p"))).bind({ p: "gift" }).advise(), []);
    const pField = pFrame.info().fields.find((f) => f.name === "note")!;
    assert.equal(pField.domain["list"].standing, "observed");
    assert.equal(pField.domain["list"].observed.complete, stamp.complete);
    assert.equal(pField.domain["list"].observed.identity, stamp.identity);
    assert.equal(pField.domain["list"].observed.at, stamp.at);
  }
});

test("L14/observed [property]: across generated observed domains, only complete lists emit A-VALUE-OUTSIDE, SQL/plan/manifest/rt/catalogVersion stay unchanged, and every list is stamped", () => {
  type Comp = true | false | "unknown";
  interface ObsCase {
    readonly base: DomainCase;
    readonly complete: Comp;
    readonly identity: string;
    readonly at: string;
  }
  const comps: readonly Comp[] = [true, false, "unknown"];
  const ids = ["analyst", "svc:bi", "anonymous"];
  const checkObs = (oc: ObsCase): string | undefined => {
    const c = oc.base;
    const col = c.columns[c.beside]!;
    const inside = col.list.includes(c.value);
    const colType = (entry: DomainCase["columns"][number]): string =>
      entry.standing === "closed"
        ? `Enum8(${entry.list.map((label, i) => `'${label.replace(/[\\']/g, "\\$&")}' = ${i + 1}`).join(", ")})`
        : entry.numeric
          ? "UInt8"
          : "String";
    // Treat generated "declared" columns as observed-only columns (open metadata + snapshot observation) to exercise L14/observed across all values/ways.
    const metaCols: Columns = c.columns.map((entry, i) => [`c${i}`, colType(entry), undefined]);
    const baseSnap = snapshotOf([table("gen", "t", metaCols)]);
    const stamp = { at: oc.at, identity: oc.identity, complete: oc.complete } as const;
    const obsList = c.columns
      .map((entry, i) => (entry.standing === "declared"
        ? { database: "gen", table: "t", column: `c${i}`, observed: stamp, values: entry.list.map((v) => ({ value: v })), distinct: { count: String(entry.list.length), exact: false }, nulls: "0" }
        : undefined))
      .filter((x): x is NonNullable<typeof x> => x !== undefined);
    const obsSnap: CatalogSnapshot = { ...baseSnap, observations: obsList };

    const openModel = load(baseSnap);
    const obsModel = load(obsSnap);
    if (obsModel.catalogVersion !== openModel.catalogVersion) return "catalogVersion changed with observations";
    const openFrame = openModel.db["gen"]!["t"]!;
    const obsFrame = obsModel.db["gen"]!["t"]!;
    if (JSON.stringify(obsFrame.cols.map((x) => x.rt)) !== JSON.stringify(openFrame.cols.map((x) => x.rt))) return "rt changed with observations";

    // Every observed column in info() carries its standing, completeness, read time, and identity.
    for (let i = 0; i < c.columns.length; i++) {
      if (c.columns[i]!.standing !== "declared") continue;
      const field = obsFrame.info().fields.find((f) => f.name === `c${i}`)!;
      const list = field.domain["list"];
      if (!list || list.standing !== "observed" || list.observed?.complete !== oc.complete || list.observed?.at !== oc.at || list.observed?.identity !== oc.identity) {
        return `info() lost observed stamp on c${i}`;
      }
    }

    let compiled: ReturnType<Built["sql"]> | undefined;
    let advice: ReturnType<Built["advise"]> = [];
    let refused: string | undefined;
    let obsQuery: Built | undefined;
    try {
      obsQuery = beside(obsFrame, c);
      compiled = obsQuery.sql();
      advice = obsQuery.advise();
    } catch (error) {
      refused = error instanceof ChdfError ? error.code : `threw ${String(error)}`;
    }
    if (col.standing === "closed" && !inside) return refused === "E-VALUE" ? undefined : `closed outside gave ${refused ?? "compile"}`;
    if (refused) return `unexpected refusal ${refused}`;

    const twin = beside(openFrame, c);
    if (JSON.stringify(compiled) !== JSON.stringify(twin.sql())) return "SQL/params/planHash differed from unobserved";
    if (canonicalize(obsQuery!.toIR()) !== canonicalize(twin.toIR())) return "plan IR differed from unobserved";
    if (JSON.stringify(seal({ q: obsQuery as unknown as AnyFrame }, { target: "handlers" })) !== JSON.stringify(seal({ q: twin as unknown as AnyFrame }, { target: "handlers" }))) {
      return "SealManifest differed from unobserved";
    }
    const expectAdvise = col.standing === "declared" && oc.complete === true && !inside ? 1 : 0;
    if (advice.length !== expectAdvise || advice.some((a) => a.code !== "A-VALUE-OUTSIDE")) {
      return `got ${advice.length} advisories, expected ${expectAdvise} (complete=${String(oc.complete)}, inside=${String(inside)})`;
    }
    return undefined;
  };

  const seen = { completeOutside: 0, completeInside: 0, partialOutside: 0, unknownOutside: 0 };
  for (let seed = 1; seed <= 400; seed++) {
    const r = rng(seed + 10_000);
    const base = generateDomainCase(r);
    const oc: ObsCase = {
      base,
      complete: comps[seed % 3]!,
      identity: ids[seed % 3]!,
      at: `2026-11-${String(10 + (seed % 18)).padStart(2, "0")}T12:00:00Z`,
    };
    const col = base.columns[base.beside]!;
    const inside = col.list.includes(base.value);
    if (col.standing === "declared") {
      if (oc.complete === true && !inside) seen.completeOutside++;
      else if (oc.complete === true && inside) seen.completeInside++;
      else if (oc.complete === false && !inside) seen.partialOutside++;
      else if (oc.complete === "unknown" && !inside) seen.unknownOutside++;
    }
    const err = checkObs(oc);
    if (err !== undefined) {
      const least = shrinkDomainCase(base, (cand) => checkObs({ ...oc, base: cand }) !== undefined);
      assert.fail(`seed ${seed}: ${checkObs({ ...oc, base: least })}\n  shrunk: ${JSON.stringify(least)}`);
    }
  }
  assert.ok(seen.completeOutside >= 15 && seen.completeInside >= 15 && seen.partialOutside >= 15 && seen.unknownOutside >= 15, JSON.stringify(seen));
});

test("L11 [fixture]: server-numbered Enums remain closed domains and round-trip through loadPlan identically (decision 0033)", () => {
  // Unlike t.Enum (which numbers from 1), server Enums may use arbitrary integer codes including negatives and zero.
  const columns: Columns = [
    ["side", "Enum8('BUY' = -1, 'SELL' = 1)"], ["wide", "Enum16('a' = 1, 'b' = 300)"], ["radio", "Enum8('' = 0, 'CDMA' = 1, 'GSM' = 2, 'LTE' = 3)"], ["pair", "Enum16('x' = 1, 'y' = 2)"],
  ];
  const model = load(snapshotOf([table("shop", "fills", columns)]));
  const frame = model.db["shop"]!["fills"]!;
  assert.deepEqual(frame.cols.map((col) => typeOf(col.rt)), columns.map(([, type]) => type));
  const asked = frame.filter(frame.c["side"]!.eq("BUY"), frame.c["wide"]!.isIn(["b"]), frame.c["radio"]!.ne(""), frame.c["pair"]!.eq("y"));
  assert.deepEqual(asked.sql().params.map((p) => [p.type, p.value]), [["String", "BUY"], ["String", "b"], ["String", ""], ["String", "y"]]);
  // User parameters beside server-numbered Enums still retain the exact server Enum type (S25).
  assert.deepEqual((frame.filter(frame.c["side"]!.eq(param("s"))).sql() as unknown as { unbound: readonly { name: string; type: string }[] }).unbound.map((p) => [p.name, p.type]), [["s", columns[0]![1]]]);
  assert.equal(refusal(() => frame.c["side"]!.eq("HOLD"))?.code, "E-VALUE");
  // loadPlan parses server-numbered Enum types so plans round-trip with identical IR and planHash (decision 0028).
  const loaded = loadPlan(canonicalize(asked.toIR()), { mode: "safe" });
  assert.equal(canonicalize(loaded), canonicalize(asked.toIR()));
  assert.equal(planHash(loaded as never), asked.sql().planHash);
  assert.deepEqual((model as unknown as { frame(plan: unknown): Built }).frame(loaded).sql(), asked.sql());
  const plain = frame.select("side");
  assert.equal(canonicalize(loadPlan(canonicalize(plain.toIR()), { mode: "safe" })), canonicalize(plain.toIR()));
  // Standard 1-based Enums round-trip identically as well.
  const ordinary = load(shop()).db["shop"]!["orders"]!;
  const plan = ordinary.filter(ordinary.c["status"]!.eq("new")).toIR();
  assert.equal(canonicalize(loadPlan(canonicalize(plan), { mode: "safe" })), canonicalize(plan));
});

// ---- untrusted snapshot validation -------------------------------------------------------------

test("hostile snapshots are rejected completely with E-IR or E-CATALOG-SIZE without executing embedded code or hanging", () => {
  // Calibrate against an in-process valid load so a saturated CI runner does not flake (#175).
  const t0 = performance.now();
  load(shop());
  const limitMs = Math.max(5_000, (performance.now() - t0) * 500);
  const wrong: string[] = [];
  for (const { what, make, code, why } of hostile) {
    ran.count = 0;
    const made = make();
    const started = performance.now();
    let refused: unknown;
    try {
      load(made);
      wrong.push(`${what}: unexpectedly loaded`);
      continue;
    } catch (error) {
      refused = error;
    }
    // Proxy inspection invokes its traps; no other getter, toString, or toJSON inside the snapshot may run.
    if (ran.count && !what.includes("proxy")) wrong.push(`${what}: code inside snapshot executed`);
    if (!(refused instanceof ChdfError)) wrong.push(`${what}: expected ChdfError`);
    else if (refused.code !== code) wrong.push(`${what}: got ${refused.message}, expected ${code}`);
    else if (!refused.message.startsWith(`${code}: Invalid catalog snapshot: `)) wrong.push(`${what}: ${refused.message}`);
    else if (refused.message.length > 420) wrong.push(`${what}: message too long (${refused.message.length} chars)`);
    else if (why && !why.test(refused.message)) wrong.push(`${what}: ${refused.message} did not match ${why}`);
    if (performance.now() - started > limitMs) wrong.push(`${what}: took ${Math.round(performance.now() - started)} ms (limit ${Math.round(limitMs)} ms)`);
  }
  assert.deepEqual(wrong, []);
  assert.ok(hostile.length > 100, `${hostile.length} hostile snapshots`);
  assert.equal(MAX_ENTRIES, 1_000_000);
});

test("replacing any snapshot leaf with hostile values either fails with E-IR or produces a valid quoted-identifier model", () => {
  const values: readonly unknown[] = [null, undefined, 0, -1, 1.5, "", "x", "'; DROP TABLE t --", "\ud800", true, [], {}, [[]], { kind: "opaque", text: "x" }, Number.NaN, 2 ** 60];
  const base = JSON.stringify(shop());
  const paths: (string | number)[][] = [];
  const visit = (value: unknown, path: (string | number)[]): void => {
    paths.push(path);
    if (value !== null && typeof value === "object") for (const [key, inner] of Object.entries(value)) visit(inner, [...path, Array.isArray(value) ? Number(key) : key]);
  };
  visit(JSON.parse(base), []);
  let loaded = 0;
  let refused = 0;
  for (const path of paths.slice(1)) {
    for (const value of values) {
      const snapshot = JSON.parse(base) as Record<string, unknown>;
      const parent = path.slice(0, -1).reduce<unknown>((at, key) => (at as Record<string | number, unknown>)[key], snapshot) as Record<string | number, unknown>;
      parent[path.at(-1)!] = value;
      let model: Model;
      try {
        model = load(snapshot);
      } catch (error) {
        assert.ok(error instanceof ChdfError && error.code === "E-IR", `${path.join(".")} = ${JSON.stringify(value)}: ${String(error)}`);
        refused++;
        continue;
      }
      loaded++;
      // Any mutation that still yields a valid snapshot produces a normal model with fully quoted SQL identifiers.
      for (const database of Object.keys(model.db)) for (const frame of Object.values(model.db[database]!)) assert.match(frame.sql().sql, /^SELECT (_chdf_0\.`[^`]+` AS `[^`]+`(, )?)+ FROM `[^`]+`\.`[^`]+` AS _chdf_0$/);
    }
  }
  // Most leaf mutations fail; the few that succeed are valid replacements for free-form strings, positions, or flags.
  assert.ok(refused > 1_000 && loaded > 20 && loaded < refused / 5, `${loaded} loaded, ${refused} refused`);
});

test("catalog() defensively copies its input snapshot so later mutations do not affect frames", () => {
  const snapshot = JSON.parse(JSON.stringify(shop())) as { tables: { table: string; columns: { name: string; typeText: string }[] }[] };
  const model = load(snapshot);
  const before = model.db["shop"]!["orders"]!.sql();
  snapshot.tables[0]!.table = "x`; DROP";
  snapshot.tables[0]!.columns[0]!.name = "gone";
  snapshot.tables[0]!.columns[0]!.typeText = "String); --";
  assert.deepEqual(model.db["shop"]!["orders"]!.sql(), before);
  // Frozen snapshots also load cleanly and are never mutated.
  const frozen = shop();
  const text = JSON.stringify(frozen);
  load(Object.freeze(frozen));
  assert.equal(JSON.stringify(frozen), text);
});

test("SQL payloads in snapshot strings only appear quoted, as bound parameters, or omitted", () => {
  const attack = "x`; DROP TABLE shop.orders; --'\"\\";
  const columns: Columns = [[attack, `Enum8('${attack.replace(/[\\']/g, "\\$&")}' = 1)`], ["tier", "String", [attack]]];
  const snapshot = snapshotOf([{ ...table(attack, attack, columns), comment: attack, engine: attack, sortingKey: [attack], constraints: [{ name: attack, kind: "check", expression: attack, recognised: false }] }]);
  const frame = load({ ...snapshot, serverVersion: attack, dictionaries: [{ database: attack, name: attack, keys: [[attack, attack]], attributes: [[attack, attack]], comment: attack }] }).db[attack]![attack]!;
  const { sql, params } = frame.filter(frame.c[attack]!.eq(attack), frame.c["tier"]!.eq(attack)).sql();
  const name = "`x\\`; DROP TABLE shop.orders; --'\"\\\\`";
  // Identifiers with hostile characters are isolated in an alias projection stage (decision 0039, point 10);
  // equal String comparison literals share one parameter slot (decision 0110).
  assert.equal(sql, `SELECT _chdf_1.\`_chdf_a0\` AS ${name}, _chdf_1.\`_chdf_a1\` AS \`tier\` FROM (SELECT _chdf_0.${name} AS \`_chdf_a0\`, _chdf_0.\`tier\` AS \`_chdf_a1\` FROM ${name}.${name} AS _chdf_0) AS _chdf_1 WHERE (_chdf_1.\`_chdf_a0\` = {_chdf_p0:String}) AND (_chdf_1.\`_chdf_a1\` = {_chdf_p0:String})`);
  assert.deepEqual(params.map((p) => p.value), [attack]);
  // Hostile Enum type text is still properly escaped when emitted in a typed Enum user parameter slot (L8).
  assert.match(frame.filter(frame.c[attack]!.eq(param("p"))).sql().sql, /\{p:Enum8\('x`; DROP TABLE shop\.orders; --\\'"\\\\' = 1\)\}/);
});

test("unmodeled server types become opaque columns that can be selected and type-checked safely", () => {
  for (const text of NO_TYPE) {
    // Explicit opaque dtypes and Tuple dtypes containing an opaque inner element degrade to opaque columns keeping typeText.
    for (const dtype of [{ kind: "opaque", text }, { kind: "tuple", elements: [{ dtype: { kind: "opaque", text } }] }] as const) {
      const base = table("shop", "odd", [["n", "UInt8"]]);
      const frame = load(snapshotOf([{ ...base, columns: [...base.columns, { name: "x", position: 2, typeText: text, dtype, keys: KEYS, domain: {} }] }])).db["shop"]!["odd"]!;
      assert.deepEqual(frame.cols[1]!.rt, { kind: "opaque", nullable: false, text });
      // Selecting an opaque column emits only the quoted column name.
      assert.equal(frame.select("x").sql().sql, "SELECT _chdf_0.`x` AS `x` FROM `shop`.`odd` AS _chdf_0");
      // Opaque columns reject literals and reject parameters whose typeText fails the type grammar (L8).
      assert.equal(refusal(() => frame.c["x"]!.eq("1"))?.code, "E-TYPE", text);
      assert.equal(refusal(() => frame.filter(frame.c["x"]!.eq(param("p"))).sql())?.code, text === "" ? "E-PARAM" : "E-TYPE", text);
      assert.equal(refusal(() => frame.filter(frame.c["x"]!.isIn(param("p"))).bind({ p: ["1"] }).sql())?.code, text === "" ? "E-PARAM" : "E-TYPE", text);
    }
  }
  // A container dtype with an opaque inner element degrades the whole column to opaque.
  const inside = table("shop", "odd", [["n", "UInt8"]]);
  const half = load(snapshotOf([{ ...inside, columns: [{ ...inside.columns[0]!, typeText: "Array(String)", dtype: { kind: "array", item: { kind: "opaque", text: "UInt8" } } }] }])).db["shop"]!["odd"]!;
  assert.deepEqual(half.cols[0]!.rt, { kind: "opaque", nullable: false, text: "Array(String)" });
  // A valid grammar type like Variant(String, UInt8) still accepts a parameter typed as Variant(String, UInt8), and modeled JSON accepts JSON.
  const json = load(snapshotOf([table("shop", "docs", [["doc", "JSON"]])])).db["shop"]!["docs"]!;
  assert.match(json.filter(json.c["doc"]!.eq(param("p"))).sql().sql, /\{p:JSON\}/);
});

// ---- type parsing and TypeScript generation ----------------------------------------------------

test("dtypeOf parses supported server type strings round-trip and marks all others opaque", () => {
  const modelled: readonly [text: string, spec: { readonly text: string; readonly rt: unknown }][] = [
    ["Bool", t.Bool], ["UInt8", t.UInt8], ["Int256", t.Int256], ["Float32", t.Float32], ["String", t.String], ["Date", t.Date], ["Date32", t.Date32], ["UUID", t.UUID], ["IPv4", t.IPv4], ["IPv6", t.IPv6],
    ["Decimal(18, 4)", t.Decimal(18, 4)], ["FixedString(3)", t.FixedString(3)], ["DateTime", t.DateTime()], ["DateTime('UTC')", t.DateTime("UTC")], ["DateTime64(3)", t.DateTime64(3)], ["DateTime64(9, 'Europe/Paris')", t.DateTime64(9, "Europe/Paris")],
    ["Enum8('a' = 1, 'b' = 2)", t.Enum("a", "b")], ["Nullable(UInt32)", t.Nullable(t.UInt32)], ["LowCardinality(String)", t.LowCardinality(t.String)], ["LowCardinality(Nullable(String))", t.LowCardinality(t.Nullable(t.String))],
    ["Array(Nullable(Int64))", t.Array(t.Nullable(t.Int64))], ["Map(String, Array(UInt8))", t.Map(t.String, t.Array(t.UInt8))], ["Array(Enum8('it\\'s' = 1))", t.Array(t.Enum("it's"))],
    ["Tuple(UInt8, Array(String))", t.Tuple(t.UInt8, t.Array(t.String))],
  ] as never;
  for (const [text, spec] of modelled) {
    const dtype = dtypeOf(text);
    assert.notEqual(dtype.kind, "opaque", text);
    assert.deepEqual(specOf(dtype), spec, text);
  }
  // JSON and parameterized JSON(...) are modeled as ChDtype kind "json" and map to t.JSON.
  assert.deepEqual(dtypeOf("JSON"), { kind: "json" });
  assert.deepEqual(specOf(dtypeOf("JSON")), t.JSON);
  // Unmodeled types and non-canonical spellings are returned as opaque.
  for (const text of ["Variant(String, UInt8)", "Time", "Nothing", "AggregateFunction(sum, UInt8)", "Decimal(18,4)", "decimal(18, 4)", "DateTime64(12)", "Enum8('a' = 1, 'a' = 2)", "Enum8('a')", "UInt8 ", "Nullable(Nullable(String))", "FixedString(0)", "Array(String", "String) --", "", "DateTime( 'UTC')", "Enum8('a' = 1 )", "`String`"]) {
    assert.deepEqual(dtypeOf(text), { kind: "opaque", text }, text);
  }
  // Named tuples are parsed structurally and exposed as modeled tuple columns on frames while preserving original typeText (decision 0139).
  const tuple = dtypeOf("Tuple(a UInt8, `b c` Array(String))");
  assert.deepEqual(tuple, { kind: "tuple", elements: [{ name: "a", dtype: { kind: "int", bits: 8, signed: false } }, { name: "b c", dtype: { kind: "array", item: { kind: "string" } } }] });
  assert.equal(specOf(tuple), undefined);
  assert.equal(specOf({ kind: "array", item: tuple }), undefined);
  const frame = load(snapshotOf([table("shop", "pairs", [["pair", "Tuple(a UInt8, `b c` Array(String))"], ["n", "UInt8"]])])).db["shop"]!["pairs"]!;
  assert.deepEqual(frame.cols.map((col) => [col.rt["kind"], col.rt["text"]]), [["tuple", "Tuple(a UInt8, `b c` Array(String))"], ["int", "UInt8"]]);
});

test("typesOf generates closed unions for Enums, suggestion unions for declared lists, and base types otherwise", () => {
  const long = Array.from({ length: MAX_SUGGESTIONS + 1 }, (_, i) => `v${i}`);
  const columns: Columns = [
    ["id", "UInt32"], ["status", "Enum8('new' = 1, 'it\\'s' = 2)"], ["tier", "LowCardinality(String)", ["gold", 'sil"ver']], ["many", "String", long], ["size", "UInt8", ["1", "2"]],
    ["note", "Nullable(String)"], ["at", "Nullable(DateTime64(3, 'UTC'))"], ["tags", "Array(Nullable(String))"], ["attrs", "Map(String, UInt64)"], ["pair", "Tuple(UInt8, String)"], ["doc", "JSON"], ["http.route", "LowCardinality(Nullable(String))"], ["price", "Decimal(18, 4)"], ["day", "Date"], ["ip", "IPv4"], ["key", "UUID"], ["x", "Float64"], ["ok", "Bool"],
  ];
  const text = typesOf(snapshotOf([table("shop", "orders", columns), table("shop", "2024", [["n", "Int64"]]), table("ref-data", "venues", [["id", "UInt8"]])]), "Shop", "chdf");
  assert.equal(
    text.split("\n").slice(2).join("\n"),
    `import type { ColType, TArray, TBool, TDate, TDecimal, TEnum, TFloat, TInt, TIp, TJson, TMap, TStr, TTime, TTuple, TUuid } from "chdf";

export type Shop = {
  shop: {
    orders: {
      readonly id: ColType<TInt<32, false>, false>;
      readonly status: ColType<TEnum<"new" | "it's">, false>;
      readonly tier: ColType<TStr<"gold" | "sil\\"ver">, false>;
      readonly many: ColType<TStr, false>;
      readonly size: ColType<TInt<8, false, 1 | 2>, false>;
      readonly note: ColType<TStr, true>;
      readonly at: ColType<TTime, true>;
      readonly tags: ColType<TArray<TStr, true>, false>;
      readonly attrs: ColType<TMap<TStr, TInt<64, false>>, false>;
      readonly pair: ColType<TTuple<readonly [ColType<TInt<8, false>, false>, ColType<TStr, false>]>, false>;
      readonly doc: ColType<TJson, false>;
      readonly "http.route": ColType<TStr, true>;
      readonly price: ColType<TDecimal, false>;
      readonly day: ColType<TDate, false>;
      readonly ip: ColType<TIp, false>;
      readonly key: ColType<TUuid, false>;
      readonly x: ColType<TFloat, false>;
      readonly ok: ColType<TBool, false>;
    };
    "2024": {
      readonly n: ColType<TInt<64, true>, false>;
    };
  };
  "ref-data": {
    venues: {
      readonly id: ColType<TInt<8, false>, false>;
    };
  };
};
`,
  );
  // Generated types match the hand-written Listed type in dogfood/uses.ts.
  assert.match(typesOf(probeSnapshot, "Listed", "chdf"), /readonly e: ColType<TEnum<"up" \| "down">, false>;\n\s+readonly s: ColType<TStr<"a" \| "b">, false>;\n\s+readonly n: ColType<TInt<8, false>, false>;/);
  assert.equal(probeModel.catalogVersion, probeSnapshot.catalogVersion);

  // Decision 0119 (#358): observed string & integer domains emit soft hints and JSDoc previews, and functions: true emits server function unions.
  const observedSnap: CatalogSnapshot = {
    ...snapshotOf([table("web", "http", [["status", "UInt16"], ["method", "String"]])]),
    functions: { scalar: ["cityHash64", "lowerUTF8"] as never, aggregate: ["argMax", "uniqExact"] as never, combinators: [] },
    observations: [
      {
        database: "web",
        table: "http",
        column: "status",
        observed: { at: "2026-01-01T00:00:00Z", identity: "test", complete: true },
        values: [{ value: "200", count: "90" }, { value: "404", count: "8" }, { value: "500", count: "2" }],
        distinct: { count: "3", exact: true },
        nulls: "0",
      },
      {
        database: "web",
        table: "http",
        column: "method",
        observed: { at: "2026-01-01T00:00:00Z", identity: "test", complete: true },
        values: [{ value: "GET", count: "80" }, { value: "POST", count: "20" }],
        distinct: { count: "2", exact: true },
        nulls: "0",
      },
    ],
  };
  // Default preserves L14/observed (observations do not alter .d.ts unless explicitly requested).
  const defaultEnriched = typesOf(observedSnap, "Web", "chdf", { docs: true });
  assert.match(defaultEnriched, /readonly status: ColType<TInt<16, false>, false>;/);
  assert.match(defaultEnriched, /readonly method: ColType<TStr, false>;/);
  // Opt-in { observed: true, functions: true } emits observed value hints, JSDoc previews, and server function unions.
  const enriched = typesOf(observedSnap, "Web", "chdf", { docs: true, functions: true, observed: true });
  assert.match(enriched, /readonly status: ColType<TInt<16, false, 200 \| 404 \| 500>, false>;/);
  assert.match(enriched, /readonly method: ColType<TStr<"GET" \| "POST">, false>;/);
  assert.match(enriched, /observed: '200' \| '404' \| '500'/);
  assert.match(enriched, /export type WebFunctions = \{/);
  assert.match(enriched, /readonly scalar: "cityHash64" \| "lowerUTF8";/);
  assert.match(enriched, /readonly aggregate: "argMax" \| "uniqExact";/);
});

// ---- constraint parsing (§4.2) -----------------------------------------------------------------

const shapeOf = (expression: string): string | null => recognise(expression)?.shape ?? null;

test("recognise() matches the four §4.2 CHECK constraint shapes and returns null for all other expressions", () => {
  // Before ClickHouse rewrites BETWEEN into two comparisons, recognise() matches it as "between".
  for (const [name, , expression, expected] of [...SHAPES, ...TEXT_COMPARISONS]) {
    const between = /\bBETWEEN\b/.test(expression) && !/\bAND\b.*\bAND\b/.test(expression);
    assert.equal(shapeOf(expression), expected === null ? null : between ? "between" : expected, `${name}: ${expression}`);
  }
  // Full parsed structures for each of the four shapes.
  assert.deepEqual(recognise("venue IN ('NYSE', 'ARCA')"), { shape: "in", column: "venue", values: [{ type: "string", value: "NYSE" }, { type: "string", value: "ARCA" }] });
  assert.deepEqual(recognise("0 < `odd col`"), { shape: "compare", column: "odd col", op: ">", value: { type: "number", text: "0" } });
  assert.deepEqual(recognise("big <= 18446744073709551615"), { shape: "compare", column: "big", op: "<=", value: { type: "number", text: "18446744073709551615" } });
  assert.deepEqual(recognise("price BETWEEN -1.5 AND 1e6"), { shape: "between", column: "price", low: { type: "number", text: "-1.5" }, high: { type: "number", text: "1e6" } });
  assert.deepEqual(recognise("((a >= 1) AND ((b = 'x') AND (c != 7)))"), {
    shape: "and",
    parts: [
      { shape: "compare", column: "a", op: ">=", value: { type: "number", text: "1" } },
      { shape: "compare", column: "b", op: "=", value: { type: "string", value: "x" } },
      { shape: "compare", column: "c", op: "!=", value: { type: "number", text: "7" } },
    ],
  });
  // Unsupported and malformed expressions return null.
  for (const expression of [
    "", "1", "a", "a = b", "a = 1 OR b = 2", "a IN ()", "a IN (1,)", "a IN (b)", "a IN 1", "a NOT IN (1)", "a BETWEEN 1", "a BETWEEN b AND 2", "a.b = 1", "f(a) = 1", "a = f(1)", "a = 1 +", "a = - 1", "a = 1 AND", "AND a = 1",
    "(a = 1", "a = 1)", "a = NULL", "a IS NULL", "NOT a = 1", "a = 1 -- comment", "a = 'unterminated", "a = 1; DROP TABLE t", "a = [1]", "a = (1, 2)", "a LIKE 'x%'", "a = 1::UInt8", "a = toUInt8(1)", "a = true", "a <=> 1", "in = 1", "a = \u0000",
  ]) {
    assert.equal(recognise(expression), null, JSON.stringify(expression));
  }
  // Excessive parenthesis nesting returns null instead of throwing a stack overflow.
  assert.equal(recognise(`${"(".repeat(200_000)}a = 1${")".repeat(200_000)}`), null);
  assert.deepEqual(recognise(`${"(".repeat(50)}a = 1${")".repeat(50)}`), { shape: "compare", column: "a", op: "=", value: { type: "number", text: "1" } });
});

test("constraintsOf() throws on malformed DDL definitions and extracts valid CHECK and ASSUME clauses", () => {
  for (const [why, statement] of MALFORMED) assert.throws(() => constraintsOf(statement), Error, why);
  assert.deepEqual(constraintsOf("CREATE TABLE t (a UInt8) ENGINE = Memory"), []);
  assert.deepEqual(constraintsOf("CREATE VIEW v AS (SELECT a, 'CONSTRAINT v CHECK a' AS s FROM t)"), []);
  assert.deepEqual(constraintsOf("CREATE TABLE t (`a` UInt8, CONSTRAINT `c d` CHECK a IN (1, 2), CONSTRAINT e ASSUME (a > 0) AND (a < 9)) ENGINE = Memory"), [
    { name: "c d", kind: "check", expression: "a IN (1, 2)" },
    { name: "e", kind: "assume", expression: "(a > 0) AND (a < 9)" },
  ]);
});

const engine = new Engine();
engine.create(DB);
for (const one of TABLES) {
  engine.exec(one.sql);
  for (const statement of one.after ?? []) engine.exec(statement);
}
const corpus = pull(engine, [DB], { pulledAt: "2026-11-26T12:00:00Z", stats: false });

test("E6 constraint corpus matches system.constraints on the embedded engine and classifies each stored shape", () => {
  const order = (rows: readonly { readonly name: string | null; readonly kind: string | null; readonly expression: string | null }[]): string[] => rows.map((row) => JSON.stringify([row.name, row.kind, row.expression])).sort();
  let recognised = 0;
  let kept = 0;
  assert.deepEqual(corpus.tables.map((one) => one.table).sort(), TABLES.map((one) => one.name).sort(), "includes every corpus table and excludes internal materialized view storage");
  for (const expected of TABLES) {
    const pulled = corpus.tables.find((one) => one.table === expected.name)!;
    // Compare parsed DDL constraints against system.constraints (decision 0017).
    const oracle = engine.query("SELECT name, lower(toString(type)) AS kind, expression FROM system.constraints WHERE database = {database:String} AND table = {table:String}", { database: DB, table: expected.name });
    assert.deepEqual(order(pulled.constraints), order(oracle as never), expected.name);
    // Declaration order and recognized shape match the E6 expectations.
    assert.deepEqual(pulled.constraints.map((c) => [c.name, c.kind.toUpperCase(), shapeOf(c.expression)]), expected.expect.map(([name, type, , shape]) => [storedName(name), type, shape]), expected.name);
    for (const [i, c] of pulled.constraints.entries()) {
      // Only CHECK constraints matching one of the four shapes set recognised: true; ASSUME is never recognized (spec §4.2).
      assert.equal(c.recognised, c.kind === "check" && expected.expect[i]![3] !== null, `${expected.name}.${c.name}`);
      if (c.recognised) recognised++;
      else kept++;
    }
  }
  // ClickHouse rewrites BETWEEN into two comparisons when storing constraints (decision 0017).
  assert.equal(corpus.tables.flatMap((one) => one.constraints).some((c) => /BETWEEN/i.test(c.expression)), false);
  assert.deepEqual([recognised, kept], [38, 17]);
  // Confirm the ClickHouse quirk that requires text comparisons in a separate table.
  assert.throws(() => engine.exec(QUIRK));
});

test("recognized CHECK constraints intersect into canonical declared domains while ignoring ASSUME and decoys", () => {
  const domains = (name: string): Record<string, unknown> => Object.fromEntries(corpus.tables.find((one) => one.table === name)!.columns.filter((c) => Object.keys(c.domain).length).map((c) => [c.name, c.domain]));
  const list = (...values: string[]): unknown => ({ standing: "declared", sources: ["constraint"], values: values.map((value) => ({ value })) });
  assert.deepEqual(domains("shapes"), {
    // Multiple IN constraints intersect: ('NYSE', 'ARCA') ∩ ('NYSE') = ('NYSE'); length(venue) < 10 yields length.max = 9.
    venue: { list: list("NYSE"), length: { standing: "declared", max: 9, sources: ["constraint"] } },
    // Integer strict inequalities tighten to inclusive integer bounds.
    qty: { range: { standing: "declared", min: "1", max: "4" } },
    // Strict float bounds have no exact inclusive form, so only inclusive bounds apply.
    price: { range: { standing: "declared", min: "1", max: "2" } },
    "odd col": { list: list("a)b", "CHECK x", "it's", "CONSTRAINT z CHECK (1", "back\\slash", "`tick`", '"dq"', "comma, here", "", "tab\there", "ASSUME") },
    // Inequality exclusions (code != 0, code != 7) are recognized but cannot be represented as a range or list.
    code: { list: list("1", "2", "-3"), range: { standing: "declared", min: "-5" } },
    px: { range: { standing: "declared", max: "99.9999" } },
    big: { range: { standing: "declared", max: "18446744073709551615" } },
    CHECK: { list: list("0", "1") },
  });
  // Date bounds normalize to epoch days; string equality yields a singleton list; string != yields nothing.
  assert.deepEqual(domains("text_comparisons"), { venue: { list: list("NYSE") }, d: { range: { standing: "declared", min: "18262" } } });
  // ASSUME constraints contribute no domain bounds; CHECK BETWEEN and length(venue) > 0 do.
  assert.deepEqual(domains("mixed"), {
    venue: { list: list("a", "b"), length: { standing: "declared", min: 1, sources: ["constraint"] } },
    qty: { range: { standing: "declared", min: "1", max: "9" } },
  });
  assert.deepEqual(domains("in_memory"), { a: { range: { standing: "declared", max: "9" } } });
  // Constraint-like text inside defaults, comments, or Enum labels is ignored; Enum stays closed.
  assert.deepEqual(domains("decoys"), { CHECK: { list: { standing: "closed", sources: ["type"], values: [{ value: "CONSTRAINT e CHECK 1" }, { value: "a,b)" }] } } });
  // The pulled snapshot loads directly into catalog() with working .is suggestions.
  const model = load(corpus);
  assert.deepEqual(Object.keys(model.db[DB]!["mixed"]!.c["venue"]!.is!), ["a", "b"]);
  assert.equal(model.catalogVersion, corpus.catalogVersion);
});

test("pull() reads table metadata, keys, comments, defaults, and column types accurately from the engine", () => {
  engine.exec(
    `CREATE TABLE ${DB}.typed (a Nullable(DateTime64(3, 'UTC')) COMMENT 'when, it''s said', b LowCardinality(Nullable(String)), c Array(Nullable(Int64)), d Map(String, Array(UInt8)), e Enum16('x' = -5, 'it''s' = 300), f FixedString(3), ` +
      "g Decimal(38, 10), h DateTime, i Date32, j IPv6, k UUID, l Tuple(UInt8, String), m Tuple(a UInt8, `b c` String), n JSON, o Float32 DEFAULT 1, p Int256 MATERIALIZED 2, q Bool ALIAS o > 0, s DateTime('Europe/Paris'), z UInt32) " +
      "ENGINE = MergeTree PARTITION BY toYYYYMM(s) ORDER BY (k, toDate(s), z) SAMPLE BY z COMMENT 'every type'",
  );
  const pulled = pull(engine, [DB], { pulledAt: "2026-11-26T12:00:00Z", stats: false });
  const typed = pulled.tables.find((one) => one.table === "typed")!;
  assert.deepEqual({ engine: typed.engine, comment: typed.comment, sortingKey: typed.sortingKey, primaryKey: typed.primaryKey, partitionKey: typed.partitionKey, samplingKey: typed.samplingKey }, { engine: "MergeTree", comment: "every type", sortingKey: ["k", "toDate(s)", "z"], primaryKey: ["k", "toDate(s)", "z"], partitionKey: "toYYYYMM(s)", samplingKey: "z" });
  // Every modeled ClickHouse type round-trips to the exact server typeText, including JSON and Tuple.
  const opaque = typed.columns.filter((c) => c.dtype.kind === "opaque").map((c) => c.typeText);
  assert.deepEqual(opaque, []);
  for (const c of typed.columns) if (c.dtype.kind !== "opaque" && !JSON.stringify(c.dtype).includes('"tuple"')) assert.equal(specOf(c.dtype as ChDtype)!.text, c.typeText, c.name);
  const by = Object.fromEntries(typed.columns.map((c) => [c.name, c]));
  assert.deepEqual(by["n"]!.dtype, { kind: "json" });
  assert.deepEqual(by["e"]!.dtype, { kind: "enum", bits: 16, members: [["x", -5], ["it's", 300]] });
  assert.equal(by["a"]!.comment, "when, it's said");
  assert.deepEqual([by["o"]!.defaultKind, by["p"]!.defaultKind, by["q"]!.defaultKind, by["a"]!.defaultKind], ["DEFAULT", "MATERIALIZED", "ALIAS", undefined]);
  assert.deepEqual(typed.columns.filter((c) => c.keys.sorting).map((c) => c.name).sort(), ["k", "s", "z"]);
  assert.deepEqual(typed.columns.filter((c) => c.keys.partition).map((c) => c.name), ["s"]);
  assert.deepEqual(typed.columns.filter((c) => c.keys.sampling).map((c) => c.name), ["z"]);
  assert.deepEqual(typed.columns.map((c) => c.position), typed.columns.map((_, i) => i + 1));
  // Role inference (§8.5, decisions/0092): eventTime from sortingKey toDate(s), entityKeys prefix k, and dimensions by type.
  assert.deepEqual(typed.roles.inferred, { entityKeys: ["k"], eventTime: "s", dimensions: [["b", {}], ["e", {}], ["q", {}]] });
  // Loaded frame preserves all runtime column types.
  const frame = load(pulled).db[DB]!["typed"]!;
  assert.deepEqual(frame.cols.map((col) => typeOf(col.rt)), ["Nullable(DateTime64(3, 'UTC'))", "Nullable(String)", "Array(Nullable(Int64))", "Map(String, Array(UInt8))", "Enum16('x' = -5, 'it\\'s' = 300)", "FixedString(3)", "Decimal(38, 10)", "DateTime", "Date32", "IPv6", "UUID", "Tuple(UInt8, String)", "Tuple(a UInt8, `b c` String)", "JSON", "Float32", "Int256", "Bool", "DateTime('Europe/Paris')", "UInt32"]);
  // stats: false omits row/byte counts; default pull includes them as strings.
  const counted = pull(engine, [DB], { pulledAt: "2026-11-26T12:00:00Z" }).tables.find((one) => one.table === "typed")!;
  assert.deepEqual([counted.rows, typed.rows, typed.bytes], ["0", undefined, undefined]);
  // Pulling a nonexistent database returns an empty loadable snapshot.
  const none = pull(engine, ["no_such_database"], { pulledAt: "2026-11-26T12:00:00Z" });
  assert.deepEqual([none.tables, none.dictionaries], [[], []]);
  assert.deepEqual(Object.keys(load(none).db), []);
});

test("pull() excludes internal materialized view storage and parameterized views, and reads dictionaries from DDL", () => {
  const db = "pull_left_out";
  for (const statement of [
    `CREATE DATABASE ${db}`,
    `CREATE TABLE ${db}.venues (id UInt8, name String) ENGINE = MergeTree ORDER BY id`,
    `CREATE TABLE ${db}.\`.inner_id.00000000-0000-0000-0000-000000000001\` (id UInt8) ENGINE = MergeTree ORDER BY id`,
    // Temporary staging table created by a refreshable materialized view (issue #128).
    `CREATE TABLE ${db}.\`.tmp.inner_id.00000000-0000-0000-0000-000000000002\` (id UInt8) ENGINE = MergeTree ORDER BY id`,
    `CREATE VIEW ${db}.search AS SELECT id, name FROM ${db}.venues WHERE name = {text:String}`,
    `CREATE DICTIONARY ${db}.venue_names (id UInt8, name String) PRIMARY KEY id SOURCE(CLICKHOUSE(DATABASE '${db}' TABLE 'venues')) LIFETIME(0) LAYOUT(FLAT()) COMMENT 'Names of venues'`,
    `CREATE TABLE ${db}.over (id UInt64, name String) ENGINE = Dictionary('${db}.venue_names')`,
  ]) engine.exec(statement);
  // ClickHouse exposes all six entries in system.tables; parameterized views have no system.columns rows and FLAT dictionaries report UInt64 keys there.
  assert.deepEqual(engine.query(`SELECT name FROM system.tables WHERE database = '${db}' ORDER BY name`).map((row) => row["name"]), [".inner_id.00000000-0000-0000-0000-000000000001", ".tmp.inner_id.00000000-0000-0000-0000-000000000002", "over", "search", "venue_names", "venues"]);
  assert.deepEqual(engine.query(`SELECT table, name, type FROM system.columns WHERE database = '${db}' AND table IN ('search', 'venue_names') ORDER BY table, position`), [{ table: "venue_names", name: "id", type: "UInt64" }, { table: "venue_names", name: "name", type: "String" }]);
  const pulled = pull(engine, [db], { pulledAt: "2026-11-27T12:00:00Z", stats: false });
  assert.deepEqual(pulled.tables.map((one) => one.table), ["venues"]);
  assert.deepEqual(pulled.dictionaries, [{ database: db, name: "venue_names", keys: [["id", "UInt8"]], attributes: [["name", "String"]], layout: "FLAT", comment: "Names of venues" }]);
  assert.deepEqual(Object.keys(load(pulled).db[db]!), ["venues"]);
});

test("pull() parses dictionary keys and attributes from DDL matching system.dictionaries while keeping declared key types", () => {
  const db = "dictionary_spread";
  const from = `SOURCE(CLICKHOUSE(DATABASE '${db}' TABLE 'src')) LIFETIME(0)`;
  // [name, DDL clause body, optional overrides where DDL key type differs from system.dictionaries]
  const spread: readonly (readonly [string, string, Readonly<Record<string, string>>?])[] = [
    // Key columns named after dictionary clauses are printed unquoted by ClickHouse (#135).
    ...["source", "comment", "range", "layout", "lifetime", "settings"].map((key) => [`key_${key}`, `(${key} UInt64, name String) PRIMARY KEY ${key} ${from} LAYOUT(HASHED())`] as const),
    ["two_ending_in_a_clause_word", `(a String, layout UInt64, name String) PRIMARY KEY a, layout ${from} LAYOUT(COMPLEX_KEY_HASHED())`],
    ["two_strings", `(base String, quote String, rate Float64) PRIMARY KEY (base, quote) ${from} LAYOUT(COMPLEX_KEY_HASHED())`],
    // RANGE_HASHED bounds are neither keys nor attributes in system.dictionaries (decision 0033).
    ["ranged", `(id UInt64, \`from\` Date, \`to day\` Date, a String) PRIMARY KEY id ${from} LAYOUT(RANGE_HASHED()) RANGE(MIN \`from\` MAX \`to day\`)`],
    ["odd_names", "(`a key` UInt64, `a.b` String, `c,d` String, `e(f` String, `g\\`h` String, `i'j` String) PRIMARY KEY `a key` " + `${from} LAYOUT(HASHED())`],
    ["typed", `(id UInt64, d Decimal(18, 4), n Nullable(String), arr Array(String), t DateTime64(3, 'UTC')) PRIMARY KEY id ${from} LAYOUT(HASHED())`],
    ["options", `(id UInt64, parent UInt64 DEFAULT 0 HIERARCHICAL, label String DEFAULT 'a, (b) INJECTIVE', x String EXPRESSION concat('a', '(', 'b'), inj String DEFAULT 'q' INJECTIVE, obj UInt64 IS_OBJECT_ID) PRIMARY KEY id ${from} LAYOUT(HASHED())`],
    ["bidirectional", `(id UInt64, parent UInt64 HIERARCHICAL BIDIRECTIONAL) PRIMARY KEY id ${from} LAYOUT(HASHED())`],
    ["commented", `(id UInt64, v String) PRIMARY KEY id ${from} LAYOUT(FLAT()) SETTINGS(format_csv_allow_single_quotes = 0) COMMENT 'PRIMARY KEY (x) SOURCE('`],
    // FLAT dictionaries report UInt64 in system.dictionaries even when declared UInt8 in DDL.
    ["flat", `(id UInt8, name String) PRIMARY KEY id ${from} LAYOUT(FLAT())`, { id: "UInt8" }],
  ];
  engine.exec(`CREATE DATABASE ${db}`);
  engine.exec(`CREATE TABLE ${db}.src (id UInt64) ENGINE = Memory`);
  for (const [name, rest] of spread) engine.exec(`CREATE DICTIONARY ${db}.${name} ${rest}`);
  const told = new Map(
    engine
      .query(`SELECT name, toJSONString(\`key.names\`) AS k, toJSONString(\`key.types\`) AS kt, toJSONString(\`attribute.names\`) AS a, toJSONString(\`attribute.types\`) AS at FROM system.dictionaries WHERE database = '${db}'`)
      .map((row) => [row["name"]!, { keys: JSON.parse(row["k"]!) as string[], keyTypes: JSON.parse(row["kt"]!) as string[], attributes: JSON.parse(row["a"]!) as string[], attributeTypes: JSON.parse(row["at"]!) as string[] }]),
  );
  const pulled = pull(engine, [db], { pulledAt: "2026-11-27T12:00:00Z", stats: false });
  assert.deepEqual(pulled.tables.map((one) => one.table), ["src"]);
  assert.deepEqual(pulled.dictionaries.map((one) => one.name), spread.map(([name]) => name).sort());
  for (const [name, , declared = {}] of spread) {
    const read = pulled.dictionaries.find((one) => one.name === name)!;
    const server = told.get(name)!;
    assert.deepEqual(read.keys.map(([key]) => key), server.keys, name);
    assert.deepEqual(read.attributes, server.attributes.map((attribute, i) => [attribute, server.attributeTypes[i]]), name);
    assert.deepEqual(read.keys.map(([key, type]) => [key, type]), server.keys.map((key, i) => [key, declared[key] ?? server.keyTypes[i]]), name);
  }
  assert.deepEqual(told.get("flat")!.keyTypes, ["UInt64"]);
  assert.deepEqual(pulled.dictionaries.find((one) => one.name === "commented")!.comment, "PRIMARY KEY (x) SOURCE(");
  load(pulled);
});

test("annotations merge into snapshot declared domains without overriding closed types and reject unknown targets", () => {
  const rows = { serverVersion: "26.8.1.1", pulledAt: "2026-11-26T12:00:00Z" } as const;
  const tables = [{ database: "shop", name: "orders", engine: "Memory", definition: "CREATE TABLE shop.orders (`tier` String, `status` Enum8('new' = 1), `n` UInt8, CONSTRAINT known CHECK tier IN ('gold', 'silver', 'tin')) ENGINE = Memory" }];
  const columns = [["tier", "String"], ["status", "Enum8('new' = 1)"], ["n", "UInt8"]].map(([name, type], i) => ({ database: "shop", table: "orders", name: name!, ordinal: String(i + 1), type: type!, default_kind: "" }));
  const annotated = pulledSnapshot({ ...rows, tables, columns, annotations: [{ database: "shop", table: "orders", roles: { dimensions: [["tier", { values: ["gold", "silver", "lead"] }], ["status", { values: ["new", "old"] }], ["n", { values: ["1"] }]] } }] });
  const [tier, status, n] = annotated.tables[0]!.columns;
  // Constraint and annotation lists intersect and record both sources.
  assert.deepEqual(tier!.domain, { list: { standing: "declared", sources: ["constraint", "annotation"], values: [{ value: "gold" }, { value: "silver" }] } });
  // Annotations never weaken a closed Enum domain; integer annotations populate declared domains cleanly.
  assert.deepEqual(status!.domain, { list: { standing: "closed", sources: ["type"], values: [{ value: "new" }] } });
  assert.deepEqual(n!.domain, { list: { standing: "declared", sources: ["annotation"], values: [{ value: "1" }] } });
  assert.deepEqual(annotated.tables[0]!.roles.annotated, { dimensions: [["tier", { values: ["gold", "silver", "lead"] }], ["status", { values: ["new", "old"] }], ["n", { values: ["1"] }]] });
  load(annotated);
  // Unknown annotated columns or tables fail snapshot construction immediately.
  assert.throws(() => pulledSnapshot({ ...rows, tables, columns, annotations: [{ database: "shop", table: "orders", roles: { dimensions: [["tire", { values: ["gold"] }]] } }] }), /a column "tire"/);
  assert.throws(() => pulledSnapshot({ ...rows, tables, columns, annotations: [{ database: "shop", table: "order", roles: { dimensions: [["tier", { values: ["gold"] }]] } }] }), /a table the server did not list/);
  // Truncated or unparseable CREATE TABLE DDL fails the pull rather than silently dropping constraints.
  assert.throws(() => pulledSnapshot({ ...rows, tables: [{ ...tables[0]!, definition: "CREATE TABLE shop.orders (`tier` String, CONSTRAINT known CHECK tier IN ('gold'" }], columns }), /unclosed/);
});

test("typed catalog() frames match contract types without casts", () => {
  // dogfood/uses.ts exercises catalog<Listed>(snapshot) just like dogfood/model.ts.
  const listed = probeModel.db.probe.listed;
  const asked: AnyFrame = listed.filter((r) => [r.e.is.up, r.s.is.a, r.n.gt(1)]).select("e", "n");
  assert.match(built(asked).sql().sql, /^SELECT _chdf_0.`e` AS `e`, _chdf_0.`n` AS `n` FROM `probe`.`listed` AS _chdf_0 WHERE /);
  // Declared lists allow arbitrary strings (with an advisory); closed Enums reject invalid labels at compile and runtime.
  assert.equal(built(listed.filter((r) => r.s.eq("anything at all"))).advise().length, 1);
  // @ts-expect-error "sideways" is not a label of e.
  assert.equal(refusal(() => listed.filter((r) => r.e.eq("sideways")))?.code, "E-VALUE");
  assert.deepEqual([listed.database, listed.table, listed.opened], ["probe", "listed", true]);
  assert.equal(probeModel.table("probe", "listed").table, "listed");
});

test("§4.1, §5.1, L8 [fixture]: H2 P2 UnopenedTable.explode() throws E-UNOPENED and named Tuple(a Int64, b String) parses in catalog & loadPlan for tupleAt() on ClickHouse (#437)", async () => {
  // 1. UnopenedTable.explode() throws E-UNOPENED just like other frame verbs.
  const { UnopenedTable } = await import("../src/frame.ts");
  const unopened = new UnopenedTable("shop", "orders", async () => {
    throw new Error("should not open");
  }) as unknown as { opened: boolean; explode(col: string): unknown };
  assert.equal(unopened.opened, false);
  assert.equal(refusal(() => unopened.explode("id"))?.code, "E-UNOPENED");

  // 2. Named ClickHouse Tuple(a Int64, b String) and Array(Tuple(a Int64, b String)) parse as modeled tuples in specOf & loadPlan.
  const namedTupDtype = dtypeOf("Tuple(a Int64, b String)");
  const namedTupSpec = specOf(namedTupDtype);
  assert.ok(namedTupSpec, "specOf should model plain-identifier named Tuple");
  assert.equal(namedTupSpec.text, "Tuple(a Int64, b String)");
  assert.equal(namedTupSpec.rt.kind, "tuple");
  assert.equal(namedTupSpec.rt.elements?.length, 2);

  const arrNamedSpec = specOf(dtypeOf("Array(Tuple(a Int64, b String))"));
  assert.ok(arrNamedSpec, "specOf should model Array of plain-identifier named Tuple");
  assert.equal(arrNamedSpec.text, "Array(Tuple(a Int64, b String))");
  assert.equal(arrNamedSpec.rt.kind, "array");
  assert.equal(arrNamedSpec.rt.item?.kind, "tuple");

  // Pull a real ClickHouse table with Tuple(a Int64, b String) and Array(Tuple(a Int64, b String)) and execute tupleAt()!
  const dbName = "h2_named_tuple_db";
  engine.exec(`CREATE DATABASE ${dbName}`);
  engine.exec(`CREATE TABLE ${dbName}.pairs (id UInt8, kv Tuple(a Int64, b String), items Array(Tuple(a Int64, b String))) ENGINE = Memory`);
  engine.exec(`INSERT INTO ${dbName}.pairs VALUES (1, (10, 'ten'), [(1, 'one'), (2, 'two')]), (2, (20, 'twenty'), [(3, 'three')])`);
  const pulled = pull(engine, [dbName], { pulledAt: "2026-12-01T00:00:00Z", stats: false });
  const cat = load(pulled);
  const f = cat.db[dbName]!["pairs"]! as unknown as AnyFrame;
  const q1 = (f as any)
    .select((r: any) => ({ id: r.id, a: r.kv.tupleAt(1), b: r.kv.tupleAt(2) }))
    .sortBy("id");
  assert.deepEqual(engine.run(q1), [
    { id: "1", a: "10", b: "ten" },
    { id: "2", a: "20", b: "twenty" },
  ]);
  // loadPlan round-trip of a plan using tupleAt() on a named Tuple column also succeeds cleanly!
  const reloaded = loadPlan(canonicalize(q1.toIR()), { mode: "safe" });
  assert.equal(planHash(reloaded), planHash(q1.toIR()));
  // Exploding Array(Tuple(a Int64, b String)) preserves tuple elements so tupleAt() works after explode()!
  const q2 = (f as any)
    .explode("items", { as: "item" })
    .select((r: any) => ({ id: r.id, k: r.item.tupleAt(1), v: r.item.tupleAt(2) }))
    .sortBy("id", "k");
  assert.deepEqual(engine.run(q2), [
    { id: "1", k: "1", v: "one" },
    { id: "1", k: "2", v: "two" },
    { id: "2", k: "3", v: "three" },
  ]);
});

test("L8 [fixture]: catalog() preserves view/RMV metadata and rejects malformed viewMeta or rmvSourceView with E-IR (§4.1)", () => {
  const baseTable = table("analytics", "src", [["id", "UInt64"]]);
  const makeSnap = (tables: CatalogSnapshot["tables"]): CatalogSnapshot => ({
    ...snapshotOf(tables),
    catalogVersion: versionOf(tables),
  });

  const validSnap = makeSnap([
    baseTable,
    {
      ...table("analytics", "v_src", [["id", "UInt64"]]),
      engine: "View",
      isView: true,
      viewKind: "view",
      viewMeta: { sources: [{ database: "analytics", table: "src" }] },
    },
    {
      ...table("analytics", "v_withheld", [["id", "UInt64"]]),
      engine: "View",
      isView: true,
      viewKind: "view",
    },
    {
      ...table("analytics", "rmv_dst", [["id", "UInt64"]]),
      rmvSourceView: {
        database: "analytics",
        view: "rmv_job",
        cadence: "EVERY 1 HOUR",
        append: true,
        sources: [{ database: "analytics", table: "v_src" }],
      },
    },
    {
      ...table("analytics", "rmv_job", [["id", "UInt64"]]),
      engine: "MaterializedView",
      isView: true,
      viewKind: "refreshable",
      viewMeta: {
        target: { database: "analytics", table: "rmv_dst" },
        sources: [{ database: "analytics", table: "v_src" }],
        refresh: { mode: "every", interval: "1 HOUR", append: true, randomize: "5 MINUTE", dependsOn: [{ database: "analytics", table: "v_src" }] },
      },
    },
  ]);

  const loaded = load(validSnap) as unknown as { info(): { tables: readonly any[] } };
  assert.equal(loaded.info().tables.length, 5);

  const reject = (mutatedTable: Record<string, unknown>, label: string): void => {
    const tables = [mutatedTable as unknown as CatalogSnapshot["tables"][number]];
    const err = refusal(() => load({ ...snapshotOf([baseTable]), tables, catalogVersion: versionOf(tables) }));
    assert.equal(err?.code, "E-IR", label);
  };

  reject({ ...baseTable, isView: false }, "isView false");
  reject({ ...baseTable, viewKind: "view" }, "viewKind without isView");
  reject({ ...baseTable, viewMeta: {} }, "viewMeta without isView");
  reject(
    { ...baseTable, isView: true, viewKind: "materialized", viewMeta: { refresh: { mode: "every", interval: "1 HOUR" } } },
    "refresh on non-refreshable viewKind",
  );
  reject(
    { ...baseTable, isView: true, viewKind: "refreshable", viewMeta: { refresh: { mode: "every", interval: "   " } } },
    "empty refresh interval",
  );
  reject(
    { ...baseTable, isView: true, viewKind: "refreshable", viewMeta: { refresh: { mode: "cron", interval: "1 HOUR" } } },
    "invalid refresh mode",
  );
  reject(
    { ...baseTable, isView: true, viewKind: "view", viewMeta: { target: { database: "", table: "t" } } },
    "empty target database name",
  );
  reject(
    { ...baseTable, isView: true, viewKind: "view", viewMeta: { extraField: true } },
    "extra unknown field in viewMeta",
  );
  reject(
    { ...baseTable, rmvSourceView: { database: "analytics", view: "rmv_job", cadence: "  " } },
    "empty rmvSourceView cadence",
  );
  reject(
    { ...baseTable, rmvSourceView: { database: "analytics", view: "rmv_job", extra: 1 } },
    "extra field in rmvSourceView",
  );
  reject(
    { ...baseTable, isView: true, viewKind: "refreshable", viewMeta: { refresh: { mode: "every", interval: "1 HOUR", offset: "  " } } },
    "empty refresh offset",
  );
  reject(
    { ...baseTable, isView: true, viewKind: "refreshable", viewMeta: { refresh: { mode: "every", interval: "1 HOUR", empty: "yes" } } },
    "non-boolean refresh empty",
  );
  reject(
    { ...baseTable, isView: true, viewKind: "materialized", viewMeta: { populate: "yes" } },
    "non-boolean viewMeta populate",
  );
});

test("§4.1, §4.6, §6.1, L8 [fixture]: dtypeOf models Decimal32/64/128/256 and JSON/JSON(...) while catalog() preserves offset/empty/populate", () => {
  assert.deepEqual(dtypeOf("Decimal32(2)"), { kind: "decimal", precision: 9, scale: 2 });
  assert.deepEqual(dtypeOf("Decimal64(4)"), { kind: "decimal", precision: 18, scale: 4 });
  assert.deepEqual(dtypeOf("Decimal128(10)"), { kind: "decimal", precision: 38, scale: 10 });
  assert.deepEqual(dtypeOf("Decimal256(20)"), { kind: "decimal", precision: 76, scale: 20 });
  assert.deepEqual(dtypeOf("Nullable(Decimal64(4))"), { kind: "nullable", inner: { kind: "decimal", precision: 18, scale: 4 } });
  assert.deepEqual(dtypeOf("Decimal64( 4)"), { kind: "opaque", text: "Decimal64( 4)" });
  assert.deepEqual(dtypeOf("Decimal64(04)"), { kind: "opaque", text: "Decimal64(04)" });
  assert.deepEqual(dtypeOf("Decimal32(10)"), { kind: "opaque", text: "Decimal32(10)" });

  const jsonParam = dtypeOf("JSON(max_dynamic_paths=10, a Int64)");
  assert.deepEqual(jsonParam, { kind: "json", text: "JSON(max_dynamic_paths=10, a Int64)" });
  assert.equal(specOf(jsonParam)?.text, "JSON(max_dynamic_paths=10, a Int64)");
  assert.deepEqual(dtypeOf("JSON(a"), { kind: "opaque", text: "JSON(a" });

  const baseSnap = snapshotOf([
    table("shop", "dec_json", [["d", "Decimal64(4)"], ["j", "JSON(max_dynamic_paths=10, a Int64)"]]),
  ]);
  const loaded = load(baseSnap) as unknown as { db: Record<string, Record<string, { cols: readonly { readonly name: string; readonly rt: { readonly kind: string; readonly text: string } }[] }>> };
  const cols = loaded.db["shop"]!["dec_json"]!.cols;
  assert.equal(cols.find((c) => c.name === "d")!.rt.text, "Decimal(18, 4)");
  assert.equal(cols.find((c) => c.name === "j")!.rt.kind, "json");
  assert.equal(cols.find((c) => c.name === "j")!.rt.text, "JSON(max_dynamic_paths=10, a Int64)");

  // Tampered json dtype text is rejected cleanly with E-IR.
  const badTables: CatalogSnapshot["tables"] = [{
    ...baseSnap.tables[0]!,
    columns: [{ ...baseSnap.tables[0]!.columns[1]!, dtype: { kind: "json", text: "String" } as ChDtype }],
  }];
  const err = refusal(() => load({ ...baseSnap, tables: badTables, catalogVersion: versionOf(badTables) }));
  assert.equal(err?.code, "E-IR");

  // RefreshMeta offset/empty and ViewMeta populate round-trip cleanly through catalog().
  const viewTable: CatalogSnapshot["tables"][number] = {
    ...baseSnap.tables[0]!,
    table: "rmv_tbl",
    engine: "MaterializedView",
    isView: true,
    viewKind: "refreshable",
    viewMeta: {
      target: { database: "shop", table: "dec_json" },
      refresh: { mode: "every", interval: "1 HOUR", offset: "15 MINUTE", empty: true },
    },
  };
  const popTable: CatalogSnapshot["tables"][number] = {
    ...baseSnap.tables[0]!,
    table: "pop_tbl",
    engine: "MaterializedView",
    isView: true,
    viewKind: "materialized",
    viewMeta: { populate: true },
  };
  const withViews: CatalogSnapshot = {
    ...baseSnap,
    tables: [baseSnap.tables[0]!, viewTable, popTable],
    catalogVersion: versionOf([baseSnap.tables[0]!, viewTable, popTable]),
  };
  const viewInfo = (load(withViews) as unknown as { info(): { readonly tables: readonly unknown[]; readonly text: string } }).info();
  assert.equal(viewInfo.tables.length, 3);
  assert.match(viewInfo.text, /EVERY 1 HOUR OFFSET 15 MINUTE, EMPTY -> shop\.dec_json/);
  assert.match(viewInfo.text, /materialized view \(POPULATE\)/);
});

test("§4.6, §6.1 [fixture]: pulled .d.ts types Tuple(...), JSON, Decimal64(4), and annotated integer hints cleanly under tsc", () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-dts-"));
  try {
    const snap = pulledSnapshot({
      serverVersion: "26.8.1.1",
      pulledAt: "2026-12-17T00:00:00Z",
      tables: [{
        database: "shop",
        name: "events",
        engine: "MergeTree",
        comment: "",
        sorting_key: "status_code",
        primary_key: "status_code",
        partition_key: "",
        sampling_key: "",
        rows: "0",
        bytes: "0",
        definition: "CREATE TABLE shop.events (status_code UInt16, tup Tuple(String, Int64), named_tup Tuple(a Int64, b String), doc JSON, doc_param JSON(max_dynamic_paths=10, a Int64), dec Decimal64(4)) ENGINE = MergeTree ORDER BY status_code",
      }],
      columns: [
        { database: "shop", table: "events", name: "status_code", ordinal: "1", type: "UInt16", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "0" },
        { database: "shop", table: "events", name: "tup", ordinal: "2", type: "Tuple(String, Int64)", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: "shop", table: "events", name: "named_tup", ordinal: "3", type: "Tuple(a Int64, b String)", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: "shop", table: "events", name: "doc", ordinal: "4", type: "JSON", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: "shop", table: "events", name: "doc_param", ordinal: "5", type: "JSON(max_dynamic_paths=10, a Int64)", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
        { database: "shop", table: "events", name: "dec", ordinal: "6", type: "Decimal64(4)", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      ],
      annotations: [{
        database: "shop",
        table: "events",
        roles: { dimensions: [["status_code", { values: ["200", "404"] }]] },
      }],
    });
    const dts = typesOf(snap, "PullTypes", "@chdf/chdf", { docs: true });
    assert.match(dts, /readonly tup: ColType<TTuple<readonly \[ColType<TStr, false>, ColType<TInt<64, true>, false>\]>, false>;/);
    assert.match(dts, /readonly named_tup: ColType<TTuple<readonly \[ColType<TInt<64, true>, false>, ColType<TStr, false>\], \{ readonly a: ColType<TInt<64, true>, false>; readonly b: ColType<TStr, false> \}>, false>;/);
    assert.match(dts, /readonly doc: ColType<TJson, false>;/);
    assert.match(dts, /readonly doc_param: ColType<TJson, false>;/);
    assert.match(dts, /readonly dec: ColType<TDecimal, false>;/);
    assert.match(dts, /readonly status_code: ColType<TInt<16, false, 200 \| 404>, false>;/);

    const root = resolve(import.meta.dirname, "..");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }), "utf8");
    writeFileSync(join(dir, "catalog.d.ts"), dts, "utf8");
    const usageFile = join(dir, "check.ts");
    writeFileSync(
      usageFile,
      [
        `import { catalog, t, type CatalogSnapshot, type ColType, type Expr, type TInt, type TStr } from "@chdf/chdf";`,
        `import type { PullTypes } from "./catalog.d.ts";`,
        `declare const snap: CatalogSnapshot;`,
        `const tbl = catalog<PullTypes>(snap).db.shop.events;`,
        `const q = tbl.select((r) => ({`,
        `  first: r.tup.tupleAt(1),`,
        `  second: r.tup.tupleAt(2),`,
        `  namedFirst: r.named_tup.tupleAt(1),`,
        `  namedSecond: r.named_tup.tupleAt(2),`,
        `  j: r.doc.jsonPath("$.x", t.String),`,
        `  jp: r.doc_param.jsonPath("$.a", t.Int64),`,
        `  d: r.dec.add("1.0000"),`,
        `  code: r.status_code,`,
        `})).filter((r) => r.code.isIn([200, 404]));`,
        `const _checkFirst: Expr<TStr, false> = q.c.first;`,
        `const _checkSecond: Expr<TInt<64, true>, false> = q.c.second;`,
        `const _checkNamedFirst: Expr<TInt<64, true>, false> = q.c.namedFirst;`,
        `const _checkJson: Expr<TStr, true> = q.c.j;`,
        `const _checkHintCol: PullTypes["shop"]["events"]["status_code"] = null as unknown as ColType<TInt<16, false, 200 | 404>, false>;`,
        `const _filteredHint = tbl.filter((r) => r.status_code.eq(200));`,
        `// @ts-expect-error tupleAt(3) must fail compile-time bounds checking on 2-element Tuple`,
        `tbl.c.tup.tupleAt(3);`,
        `void [_checkFirst, _checkSecond, _checkNamedFirst, _checkJson, _checkHintCol, _filteredHint, q];`,
      ].join("\n"),
      "utf8",
    );
    const program = ts.createProgram([usageFile, join(dir, "catalog.d.ts")], {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      baseUrl: dir,
      paths: { "@chdf/chdf": [resolve(root, "src/index.ts")] },
      typeRoots: [resolve(root, "node_modules/@types")],
      types: ["node"],
    });
    const diags = ts.getPreEmitDiagnostics(program, program.getSourceFile(usageFile));
    assert.deepEqual(
      diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision 0191 (#577) [fixture]: Catalog.table(\"db.table\") and Connection.table(\"db.table\") resolve tables with identical handles and clear E-NAME diagnostics", async () => {
  const snap = shop();
  const model = load(snap);
  const direct = model.db["shop"]!["orders"]!;

  // 1-arg "db.table" matches 2-arg (db, table) and db[database][table] by reference.
  assert.equal((model.table as any)("shop.orders"), direct);
  assert.equal(model.table("shop", "orders"), direct);

  // Connection.table("db.table") resolves identically.
  const conn = syncMockConnection(snap);
  assert.equal((conn.table as any)("shop.orders"), conn.table("shop", "orders"));
  assert.equal((conn.table as any)("shop.orders"), (conn.db as any).shop.orders);

  // Missing table / missing database produce the same nearest suggestions as 2-arg form.
  assert.match(refusal(() => (model.table as any)("shop.order"))!.message, /^E-NAME: Table "order" not found in database "shop"\. Did you mean "orders"\?$/);
  assert.match(refusal(() => (model.table as any)("shpo.orders"))!.message, /^E-NAME: Database "shpo" not found in catalog\. Did you mean "shop"\?$/);

  // Malformed qualified strings fail cleanly with E-NAME.
  for (const bad of ["orders", ".orders", "shop.", "a.b.c", ""]) {
    assert.equal(refusal(() => (model.table as any)(bad))?.code, "E-NAME", `Catalog.table(${JSON.stringify(bad)})`);
    assert.equal(refusal(() => (conn.table as any)(bad))?.code, "E-NAME", `Connection.table(${JSON.stringify(bad)})`);
  }
  assert.equal(refusal(() => (model.table as any)("shop.orders", "extra", "more"))?.code, "E-TYPE");

  // UnopenedTable traps multi-law expect() and ergonomic withRoles() with E-UNOPENED.
  const { UnopenedTable } = await import("../src/frame.ts");
  const unopened = new UnopenedTable("shop", "orders", async () => {
    throw new Error("should not open");
  }) as unknown as { expect(...args: unknown[]): unknown; withRoles(r: unknown): unknown };
  assert.equal(refusal(() => unopened.expect(law.unique("id"), law.notNull("id")))?.code, "E-UNOPENED");
  assert.equal(refusal(() => unopened.expect([law.unique("id")]))?.code, "E-UNOPENED");
  assert.equal(refusal(() => unopened.withRoles({ eventTime: "ts", assumedLag: "5m" }))?.code, "E-UNOPENED");
});

test("L2 [fixture]: (decision 0225, #673) Connection.database exposes configured default database and unlocks unqualified conn.table(\"orders\")", () => {
  const snap = shop();
  const tr = createMockTransport({ execute: () => new Uint8Array(0) });
  const connWithDb = buildConnection(snap, defaultCapabilities(), tr, { database: "shop" });

  // Own property `database` is exposed both when configured and when undefined.
  assert.equal(Object.hasOwn(connWithDb, "database"), true);
  assert.equal(connWithDb.database, "shop");
  assert.equal(connWithDb.table("orders"), connWithDb.table("shop.orders"));
  assert.equal(connWithDb.table("orders"), connWithDb.table("shop", "orders"));
  assert.equal(connWithDb.table("orders"), (connWithDb.db as any).shop.orders);

  // annotate() preserves default database and unqualified lookup.
  const annotated = connWithDb.annotate([]);
  assert.equal(annotated.database, "shop");
  assert.equal(annotated.table("orders"), annotated.table("shop.orders"));

  // Unknown table in the configured default database returns an UnopenedTable scoped to that database (matching 2-arg conn.table("shop", "other_tbl")).
  const unopenedHandle = connWithDb.table("other_tbl");
  assert.equal(unopenedHandle.opened, false);
  assert.equal(refusal(() => (unopenedHandle as any).select("id"))?.code, "E-UNOPENED");
  assert.match(refusal(() => (unopenedHandle as any).select("id"))!.message, /shop\.other_tbl/);

  // Malformed dotted names still fail with E-NAME even when default database is configured.
  for (const bad of [".orders", "shop.", "a.b.c", ""]) {
    assert.equal(refusal(() => connWithDb.table(bad))?.code, "E-NAME", `connWithDb.table(${JSON.stringify(bad)})`);
  }

  // Without configured database, conn.database is undefined and unqualified table() throws E-NAME with connect({ database }) suggestion.
  const connNoDb = buildConnection(snap, defaultCapabilities(), tr);
  assert.equal(Object.hasOwn(connNoDb, "database"), true);
  assert.equal(connNoDb.database, undefined);
  const noDbErr = refusal(() => connNoDb.table("orders"));
  assert.equal(noDbErr?.code, "E-NAME");
  assert.match(noDbErr!.message, /no default database/);
  assert.match(noDbErr!.message, /connect\(\{ database \}\)/);

  // Offline Catalog never resolves unqualified names.
  const cat = load(snap);
  assert.equal(refusal(() => (cat.table as any)("orders"))?.code, "E-NAME");
});

test("§4.1, L2, L8 [fixture]: specOf() and catalog load() preserve Nullable(Tuple(...)) and Nullable(JSON) without degrading to TOpaque (#702, decision 0229)", () => {
  const nPosTup = specOf(dtypeOf("Nullable(Tuple(Int32, String))"));
  assert.ok(nPosTup);
  assert.equal(nPosTup.text, "Nullable(Tuple(Int32, String))");
  assert.equal(nPosTup.rt.kind, "tuple");
  assert.equal(nPosTup.rt.nullable, true);
  assert.equal(nPosTup.rt.text, "Tuple(Int32, String)");
  assert.equal(nPosTup.rt.elements?.length, 2);

  const nNamedTup = specOf(dtypeOf("Nullable(Tuple(a Int64, b String))"));
  assert.ok(nNamedTup);
  assert.equal(nNamedTup.text, "Nullable(Tuple(a Int64, b String))");
  assert.equal(nNamedTup.rt.kind, "tuple");
  assert.equal(nNamedTup.rt.nullable, true);
  assert.equal(nNamedTup.rt.text, "Tuple(a Int64, b String)");
  assert.deepEqual(nNamedTup.rt.elementNames, ["a", "b"]);

  const nJson = specOf(dtypeOf("Nullable(JSON)"));
  assert.ok(nJson);
  assert.equal(nJson.text, "Nullable(JSON)");
  assert.equal(nJson.rt.kind, "json");
  assert.equal(nJson.rt.nullable, true);
  assert.equal(nJson.rt.text, "JSON");

  const nJsonParam = specOf(dtypeOf("Nullable(JSON(max_dynamic_paths=8))"));
  assert.ok(nJsonParam);
  assert.equal(nJsonParam.text, "Nullable(JSON(max_dynamic_paths=8))");
  assert.equal(nJsonParam.rt.kind, "json");
  assert.equal(nJsonParam.rt.nullable, true);
  assert.equal(nJsonParam.rt.text, "JSON(max_dynamic_paths=8)");

  // Snapshot round-trip through catalog() keeps modeled Nullable(Tuple) and Nullable(JSON) columns (not opaque).
  const snap = snapshotOf([
    table("m", "composites", [
      ["id", "Int32"],
      ["ntup", "Nullable(Tuple(a Int64, b String))"],
      ["njson", "Nullable(JSON)"],
    ]),
  ]);
  const cat = load(snap);
  const tbl = cat.db["m"]!["composites"]! as unknown as Built;
  const ntupCol = tbl.cols.find((c) => c.name === "ntup")!;
  const njsonCol = tbl.cols.find((c) => c.name === "njson")!;
  assert.equal(ntupCol.rt["kind"], "tuple");
  assert.equal(ntupCol.rt["nullable"], true);
  assert.equal(ntupCol.rt["text"], "Tuple(a Int64, b String)");
  assert.equal(njsonCol.rt["kind"], "json");
  assert.equal(njsonCol.rt["nullable"], true);
  assert.equal(njsonCol.rt["text"], "JSON");
  const q = (tbl as any).select((r: any) => ({ id: r.id, a: r.ntup.tupleField("a") }));
  assert.match(q.sql().sql, /tupleElement\(_chdf_0\.`ntup`, 'a'\)/);
});





