// The offline catalog (issue #27; spec §4.1 to §4.3; L2, L14, S25): a snapshot is
// the data model, with no connection.
//
//   - `catalog(snapshot)` gives the frames `tableRef` gives for the same tables,
//     and the discovery fixture's model: its closed domain, its declared one,
//     its constraints as the fixture states them.
//   - A value outside a closed domain is E-VALUE; outside a declared list it
//     compiles, to the same SQL, and `advise()` says so.
//   - The four CHECK shapes of §4.2 are recognised from the text the server
//     stores, and nothing else is: the corpus of experiment E6, on the engine.
//   - A snapshot is data from outside: what is not one is refused whole.
//
// The engine here is the embedded one. The committed snapshots are held to a
// fresh pull in test/dogfood.test.ts and test/fixtures.test.ts, which the
// nightly matrix also runs on the servers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { model as probeModel, snapshot as probeSnapshot } from "../dogfood/uses.ts";
import { discovery, orders, snapshot as discoverySnapshot, spec as discoverySpec, venues } from "../fixtures/discovery.ts";
import { MAX_ENTRIES, specOf, versionOf } from "../src/catalog.ts";
import { ChdfError, canonicalize, catalog, loadPlan, param, planHash, t, tableRef, type AnyFrame, type CatalogSnapshot, type ChDtype } from "../src/index.ts";
import { MAX_SUGGESTIONS, constraintsOf, dtypeOf, recognise, snapshotOf as pulledSnapshot, typesOf } from "../src/pull.ts";
import { seal } from "../src/seal.ts";
import { pull } from "../tools/pull.ts";
import { DB, MALFORMED, QUIRK, SHAPES, TABLES, TEXT_COMPARISONS, storedName } from "./constraints.ts";
import { rng } from "./generate.ts";
import { KEYS, NO_TYPE, ORDERS, generateDomainCase, hostile, ran, shop, shrinkDomainCase, snapshotOf, table, type Columns, type DomainCase } from "./snapshots.ts";

/** A frame as the implementation makes one. */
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
    assert.ok(error instanceof ChdfError, `threw something that is not a ChdfError: ${String(error)}`);
    return { code: error.code, message: error.message };
  }
  return undefined;
}

const typeOf = (rt: Readonly<Record<string, unknown>>): string => (rt["nullable"] ? `Nullable(${String(rt["text"])})` : String(rt["text"]));

// ---- the model of a snapshot ----------------------------------------------------------------

test("catalog(snapshot) gives the frames tableRef gives for the same tables: the same schema, the same plans, the same SQL", () => {
  const model = load(discoverySnapshot);
  for (const [name, declared] of [["orders", orders], ["venues", venues]] as const) {
    const pulled = model.db["discovery"]![name]!;
    const written = built(declared);
    // The schema: every column, in order, of the run-time type `t` gives for it.
    assert.deepEqual(pulled.cols.map((col) => col.name), written.cols.map((col) => col.name), name);
    for (const [i, col] of pulled.cols.entries()) {
      const other = written.cols[i]!.rt;
      const { pulled: day, hint, ...rt } = col.rt;
      // What a snapshot adds to a type is the day it was pulled, on an Enum, and a declared list, as suggestions.
      assert.deepEqual(rt, other, `${name}.${col.name}`);
      assert.equal(day, other["kind"] === "enum" ? discoverySnapshot.pulledAt.slice(0, 10) : undefined, `${name}.${col.name}`);
      assert.deepEqual(hint, name === "orders" && col.name === "tier" ? ["gold", "silver", "bronze"] : undefined, `${name}.${col.name}`);
    }
    // The frame: it is the scan of that table, and compiles to the same bytes.
    assert.equal(canonicalize(pulled.toIR()), canonicalize(written.toIR()), name);
    assert.deepEqual(pulled.sql(), written.sql(), name);
  }
  // And through a chain: a plan is a function of the verbs, and its SQL of the plan and the schema.
  const chain = (frame: Built): Built => built((frame as unknown as typeof orders).filter((r) => [r.status.is.filled, r.tier.eq("gold"), r.qty.gt(param("least"))]).bind({ least: 2 }).valueCounts("region"));
  assert.deepEqual(chain(model.db["discovery"]!["orders"]!).sql(), chain(built(orders)).sql());
});

test("the discovery fixture's model, offline: the closed domain, the declared one, the constraints and the dictionary are what the fixture states", () => {
  const model = load(discoverySnapshot);
  const pulledOrders = discoverySnapshot.tables.find((one) => one.table === "orders")!;
  const stated = (name: string): readonly Record<string, string | null>[] => discovery.cases.find((one) => one.name === name)!.expected;
  // "the constraints, as the catalog shows them": stated in the fixture, which still waits for connect(). The snapshot holds them.
  assert.deepEqual(
    pulledOrders.constraints.map((c) => ({ name: c.name, kind: c.kind, expression: c.expression, recognised: String(c.recognised) })),
    stated("the constraints, as the catalog shows them"),
  );
  // "info(): the domains": stated in the fixture, which still waits for info(). The snapshot's columns hold them.
  assert.deepEqual(
    pulledOrders.columns.flatMap((c) => (c.domain.list?.values ?? []).map((one) => ({ column: c.name, standing: c.domain.list!.standing, source: c.domain.list!.sources.join(), value: one.value }))),
    stated("info(): the domains"),
  );
  // An ASSUME declares nothing that is relied on: `qty > 0` has a recognised shape and gives `qty` no range.
  assert.deepEqual(pulledOrders.columns.filter((c) => c.domain.range).map((c) => c.name), []);
  assert.equal(recognise("qty > 0")?.shape, "compare");
  // The frames say the same: a closed domain and a declared list both complete, and only the first restricts.
  const frame = model.db["discovery"]!["orders"]!;
  assert.deepEqual(Object.keys(frame.c["status"]!.is!), ["new", "filled", "cancelled"]);
  assert.deepEqual(Object.keys(frame.c["tier"]!.is!), ["gold", "silver", "bronze"]);
  assert.equal(frame.c["region"]!.is, undefined);
  assert.equal(refusal(() => frame.c["status"]!.eq("shipped"))?.code, "E-VALUE");
  assert.equal(refusal(() => frame.c["tier"]!.eq("platinum")), undefined);
  // The column types are the declaration's, and so is the dictionary.
  assert.deepEqual(pulledOrders.columns.map((c) => [c.name, c.typeText]), Object.entries(discoverySpec.orders).map(([name, type]) => [name, type.text]));
  assert.deepEqual(discoverySnapshot.dictionaries.map((d) => [d.database, d.name, d.attributes]), [["discovery", "venue_names", [["name", "String"]]]]);
  // A dimension by its type: the Enum and the LowCardinality column (spec §4.3).
  assert.deepEqual(pulledOrders.roles.inferred, { dimensions: [["status", {}], ["region", {}]] });
});

test("L2 [fixture]: the namespaces of a catalog are frozen objects with no prototype, of own data properties, whatever the tables are called", () => {
  const names = ["__proto__", "constructor", "then", "2024", "toString", "hasOwnProperty", "http.route", "sel`ect", "it's", "x'; DROP TABLE y --"];
  const snapshot = snapshotOf(names.flatMap((database) => names.slice(0, 3).map((name) => table(database, name, [[name, "UInt8"], [name === "__proto__" ? "valueOf" : "__proto__", "String"]]))));
  const model = load(snapshot);
  const plain = (namespace: object, expected: readonly string[], what: string): void => {
    assert.equal(Object.getPrototypeOf(namespace), null, what);
    assert.ok(Object.isFrozen(namespace), what);
    assert.deepEqual(Reflect.ownKeys(namespace).map(String).sort(), [...expected].sort(), what);
    for (const key of Reflect.ownKeys(namespace)) {
      const property = Object.getOwnPropertyDescriptor(namespace, key)!;
      assert.ok("value" in property && property.enumerable && !property.writable && !property.configurable, `${what}.${String(key)} is an own data property`);
    }
  };
  plain(model.db, names, "db");
  for (const database of names) {
    plain(model.db[database]!, names.slice(0, 3), `db[${database}]`);
    for (const name of names.slice(0, 3)) {
      const frame = model.db[database]![name]!;
      plain(frame.c, [name, name === "__proto__" ? "valueOf" : "__proto__"], `db[${database}][${name}].c`);
      // A frame is a table handle, always open, and never thenable (L1).
      assert.deepEqual([frame.database, frame.table, frame.opened, "then" in frame], [database, name, true, false]);
      assert.ok(Object.isFrozen(frame));
      assert.equal(model.table(database, name), frame, "table() is the same frame");
      // Every name reaches SQL quoted (L8).
      assert.match(frame.sql().sql, /^SELECT .* FROM `/);
    }
  }
  // The catalog itself is frozen, is not thenable, and builds no frame twice.
  assert.ok(Object.isFrozen(model));
  assert.equal("then" in model, false);
  // A verb on a table of a catalog gives a plain frame, which is not a handle.
  const made = model.db["2024"]!["then"]!.select("then") as unknown as Record<string, unknown>;
  assert.deepEqual(["database", "table", "opened"].map((key) => key in made), [false, false, false]);
});

test("a table of a snapshot is always open, and open() is the frame itself, with no request", async () => {
  const model = load(shop());
  const orders_ = model.db["shop"]!["orders"]!;
  assert.equal(orders_.opened, true);
  assert.equal(await orders_.open(), orders_);
  assert.equal(await (model.table("shop", "orders") as typeof orders_).open(), orders_);
  // A terminal on it is E-OFFLINE (spec §4.1).
  assert.equal(refusal(() => (orders_ as unknown as { collect(): unknown }).collect())?.code, "E-OFFLINE");
});

test("table() finds a table by name, and a name the catalog lacks is E-NAME with the nearest one", () => {
  const model = load(shop());
  assert.match(refusal(() => model.table("shop", "order"))!.message, /^E-NAME: The catalog has no table "order" in "shop"\. Did you mean "orders"\?$/);
  assert.match(refusal(() => model.table("shpo", "orders"))!.message, /^E-NAME: The catalog has no database "shpo"\. Did you mean "shop"\?$/);
  for (const [database, name] of [["shop", "toString"], ["__proto__", "orders"], ["shop", "__proto__"], [undefined, undefined], [{ toString: () => "shop" }, "orders"], ["shop", 1]]) {
    assert.equal(refusal(() => model.table(database, name))?.code, "E-NAME", JSON.stringify([database, name]));
  }
});

test("a catalog's members are the contracts', and it has no guide", () => {
  const model = load(shop()) as unknown as Record<string, () => unknown>;
  // info() is built (decision 0054): test/info.test.ts holds what it says.
  assert.equal((model["info"]!() as { tables: readonly unknown[] }).tables.length, 1);
  // A catalog has no guide: the guide is the export of `chdf/guide`, which the core does not carry (decisions 0022, 0048).
  assert.deepEqual(Object.keys(model).sort(), ["annotate", "catalogVersion", "db", "frame", "info", "table"]);
});

test("catalogVersion is the hash of the (database, table, column, type) tuples: a type or a name moves it, and nothing else does", () => {
  const base = shop();
  assert.equal(load(base).catalogVersion, base.catalogVersion);
  assert.match(base.catalogVersion, /^[0-9a-f]{32}$/);
  const version = (columns: Columns, database = "shop", name = "orders"): string => snapshotOf([table(database, name, columns)]).catalogVersion;
  const same = version(ORDERS);
  assert.equal(same, base.catalogVersion);
  // A label is part of a type (spec §4.6).
  assert.notEqual(version(ORDERS.map(([name, type]) => [name, name === "status" ? "Enum8('new' = 1, 'filled' = 2, 'cancelled' = 3)" : type])), same);
  assert.notEqual(version(ORDERS.map(([name, type]) => [name === "id" ? "number" : name, type])), same);
  assert.notEqual(version(ORDERS, "store"), same);
  assert.notEqual(version(ORDERS, "shop", "order"), same);
  // A declared list, a comment, the day and the server are not: none is a (database, table, column, type).
  assert.equal(version(ORDERS.map(([name, type]) => [name, type])), same);
  const other: CatalogSnapshot = { ...base, serverVersion: "27.1.1.1", pulledAt: "2027-01-01T00:00:00Z", tables: base.tables.map((one) => ({ ...one, comment: "orders", engine: "MergeTree" })) };
  assert.equal(load(other).catalogVersion, same);
  // The tuples do not run together: ("a", "bc") is not ("ab", "c").
  assert.notEqual(versionOf([table("a", "bc", [["x", "UInt8"]])]), versionOf([table("ab", "c", [["x", "UInt8"]])]));
});

// ---- domains ---------------------------------------------------------------------------------

test("L14 [fixture]: a stale snapshot: a label the snapshot lacks is E-VALUE, and the error names the day the snapshot was pulled", () => {
  // The discovery fixture's case, which the build answers alone (fixtures/discovery.ts).
  const stale = discovery.cases.find((one) => one.name === "a stale snapshot")!;
  assert.deepEqual(stale.params.flatten!(stale.params.build), [{ code: "E-VALUE", names: "2026-09-01" }]);
  assert.deepEqual(stale.expected, [{ code: "E-VALUE", names: "2026-09-01" }]);
  // The same snapshot as it is pulled now has the label.
  assert.equal(refusal(() => load(discoverySnapshot).db["discovery"]!["orders"]!.c["status"]!.eq("cancelled")), undefined);
  // The day is the snapshot's, whatever way the value comes: a literal, a list, a bound parameter.
  const frame = load(snapshotOf([table("shop", "orders", ORDERS)], "2026-03-04T23:59:59Z")).db["shop"]!["orders"]!;
  const status = frame.c["status"]!;
  for (const run of [() => status.eq("cancelled"), () => status.ne("cancelled"), () => status.isIn(["new", "cancelled"]), () => frame.filter(status.eq(param("s"))).bind({ s: "cancelled" }).sql(), () => frame.filter(status.isIn(param("s"))).bind({ s: ["cancelled"] }).sql()]) {
    const refused = refusal(run)!;
    assert.equal(refused.code, "E-VALUE");
    assert.match(refused.message, /"cancelled" is not a label of .*: new, filled \(S25\)\. The catalog snapshot was pulled on 2026-03-04: pull again if the label is newer\./);
  }
  // The nearest label is still suggested.
  assert.match(refusal(() => status.eq("filed"))!.message, /Did you mean "filled"\?$/);
  // A hand-written schema has no day to name.
  assert.doesNotMatch(refusal(() => tableRef("shop", "orders", { status: t.Enum("new", "filled") }).c.status.eq("cancelled" as never))!.message, /pulled/);
});

test("L14, S25 [fixture]: beside a closed domain a value outside does not compile; beside a declared list it compiles to the same SQL, and advise() says so", () => {
  const frame = load(shop()).db["shop"]!["orders"]!;
  const { status, tier, size, note, ok } = frame.c as Record<string, Operand>;
  // Closed, by the type: an Enum, and a Bool.
  assert.equal(refusal(() => status!.eq("new")), undefined);
  assert.equal(refusal(() => status!.eq("NEW"))?.code, "E-VALUE");
  assert.equal(refusal(() => ok!.eq("yes"))?.code, "E-TYPE");
  // Declared: every value compiles, and the SQL does not know the list.
  const open = built(tableRef("shop", "orders", { id: t.UInt32, status: t.Enum("new", "filled"), tier: t.String, size: t.UInt8, note: t.Nullable(t.String), ok: t.Bool }));
  for (const value of ["gold", "platinum", "", "'; DROP TABLE orders --"]) {
    const declared = frame.filter(tier!.eq(value));
    assert.deepEqual(declared.sql(), open.filter(open.c["tier"]!.eq(value)).sql(), value);
    const advice = declared.advise();
    assert.deepEqual(advice.map((one) => one.code), value === "gold" ? [] : ["A-VALUE-OUTSIDE"], value);
    assert.ok(Object.isFrozen(advice));
  }
  const [one] = frame.filter(tier!.eq("glod")).advise();
  assert.deepEqual(one, { code: "A-VALUE-OUTSIDE", message: '"glod" is outside the declared list of the column it stands beside (S25).', suggestion: 'Did you mean "gold"?' });
  assert.ok(Object.isFrozen(one));
  // With nothing near, the fix of the code in errors.json.
  assert.equal(frame.filter(tier!.eq("xxxxxxxxxxxx")).advise()[0]!.suggestion, "Check the value against the column's list, or refresh the list if the data has changed.");
  // A declared list of numbers advises too, by canonical text.
  assert.deepEqual(frame.filter(size!.eq(2)).advise(), []);
  assert.deepEqual(frame.filter(size!.eq(9)).advise().map((a) => a.message), ['"9" is outside the declared list of the column it stands beside (S25).']);
  // Each value of a list, and a bound value, alone or in a list.
  assert.equal(frame.filter(tier!.isIn(["gold", "tin", "silver", "lead"])).advise().length, 2);
  assert.equal(frame.filter(tier!.eq(param("t"))).bind({ t: "tin" }).advise().length, 1);
  assert.equal(frame.filter(tier!.eq(param("t"))).bind({ t: "gold" }).advise().length, 0);
  assert.equal(frame.filter(tier!.isIn(param("t"))).bind({ t: ["gold", "tin", "lead"] }).advise().length, 2);
  // An unbound parameter is not a value yet, and a column with no list has nothing to be outside of.
  assert.deepEqual(frame.filter(tier!.eq(param("t"))).advise(), []);
  assert.deepEqual(frame.filter(note!.eq("anything")).advise(), []);
  // `.is` completes a declared list and advises nothing.
  assert.deepEqual(frame.filter(tier!.is!["silver"]).advise(), []);
  // A list declared by hand is a declared list: `t.Hint`, and the values of a dimension (spec §4.2, §4.3).
  const hinted = built(tableRef("shop", "orders", { tier: t.Hint("gold", "silver") }));
  assert.deepEqual(hinted.filter(hinted.c["tier"]!.eq("tin")).advise().map((a) => a.code), ["A-VALUE-OUTSIDE"]);
  // Advice is not part of what is compiled: asking for it changes no SQL, and it refuses what sql() refuses.
  const asked = frame.filter(tier!.eq("tin"));
  const before = asked.sql();
  asked.advise();
  assert.deepEqual(asked.sql(), before);
  assert.equal(refusal(() => built((frame as unknown as typeof orders).select((r) => ({ x: r.tier.cast(t.Date) }))).advise())?.code, "E-CAPABILITY");
  assert.equal(built((frame.filter(tier!.eq("tin")) as unknown as typeof orders).union(frame.filter(tier!.eq("lead")) as unknown as typeof orders)).advise().length, 2);
});

/** The frame of a generated case from a snapshot, and its twin from `tableRef` with no domain but the types'. */
function framesOf(c: DomainCase): { declared: Built; open: Built } {
  const type = (column: DomainCase["columns"][number]): string => (column.standing === "closed" ? `Enum8(${column.list.map((label, i) => `'${label.replace(/[\\']/g, "\\$&")}' = ${i + 1}`).join(", ")})` : column.numeric ? "UInt8" : "String");
  const columns: Columns = c.columns.map((column, i) => [`c${i}`, type(column), column.standing === "declared" ? column.list : undefined]);
  const spec = Object.fromEntries(c.columns.map((column, i) => [`c${i}`, column.standing === "closed" ? t.Enum(...column.list) : column.numeric ? t.UInt8 : t.String]));
  return { declared: load(snapshotOf([table("gen", "t", columns)])).db["gen"]!["t"]!, open: built(tableRef("gen", "t", spec)) };
}

/** The value beside its column, the way the case says. */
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

/** What L14 says of a case, checked: undefined when it holds, or what went wrong. */
function violates(c: DomainCase): string | undefined {
  const column = c.columns[c.beside]!;
  const inside = column.list.includes(c.value);
  let frames: ReturnType<typeof framesOf>;
  try {
    frames = framesOf(c);
  } catch (error) {
    return `the snapshot was refused: ${String(error)}`;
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
  if (column.standing === "closed" && !inside) return refused === "E-VALUE" ? undefined : `outside a closed domain, and ${refused ?? "it compiled"}`;
  if (refused) return `inside a closed domain, or beside a list that does not close, and it was refused: ${refused}`;
  // Whatever the standing, what compiles is what compiles with no domain at all: a list never reaches the plan or the SQL.
  const twin = beside(frames.open, c);
  if (JSON.stringify(compiled) !== JSON.stringify(twin.sql())) return "the SQL, the parameters or the plan hash differ from those of the same chain over a column with no list";
  if (canonicalize(beside(frames.declared, c).toIR()) !== canonicalize(twin.toIR())) return "the plan differs";
  const expected = column.standing === "declared" && !inside ? 1 : 0;
  if (advice.length !== expected || advice.some((one) => one.code !== "A-VALUE-OUTSIDE")) return `${advice.length} advisories where ${expected} belong`;
  return undefined;
}

test("L14 [property]: over generated domains and values, closed rejects with E-VALUE, declared advises and compiles to the SQL of no domain, and open is silent", () => {
  const seen = { closedInside: 0, closedOutside: 0, declaredInside: 0, declaredOutside: 0, open: 0 };
  for (let seed = 1; seed <= 600; seed++) {
    const c = generateDomainCase(rng(seed));
    const column = c.columns[c.beside]!;
    const inside = column.list.includes(c.value);
    seen[column.standing === "open" ? "open" : (`${column.standing}${inside ? "Inside" : "Outside"}` as "closedInside")]++;
    const wrong = violates(c);
    if (wrong === undefined) continue;
    const least = shrinkDomainCase(c, (candidate) => violates(candidate) !== undefined);
    assert.fail(`seed ${seed}: ${violates(least)}\n  the least case that fails: ${JSON.stringify(least)}`);
  }
  // Every outcome was drawn, many times.
  for (const [outcome, n] of Object.entries(seen)) assert.ok(n >= 40, `${outcome}: ${n} of 600`);
  // The shrinker finds the part that matters: a property that fails on any value with a quote shrinks to a lone quote beside one column.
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

test("L14/observed [property]: over generated observed domains with complete true/false/unknown, only complete lists advise A-VALUE-OUTSIDE, SQL/plan/manifest/rt/catalogVersion never change, and every list is stamped", () => {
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

    // Every observed column in info() carries its standing, completeness, read time and identity.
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

test("L11 [fixture]: an Enum the server numbers its own way is closed like any other, and a plan with a literal of it loads back as the same plan (decision 0033)", () => {
  // `t.Enum` numbers its labels from 1. A server's Enum need not be, and a catalog has it as it is.
  const columns: Columns = [
    ["side", "Enum8('BUY' = -1, 'SELL' = 1)"], ["wide", "Enum16('a' = 1, 'b' = 300)"], ["radio", "Enum8('' = 0, 'CDMA' = 1, 'GSM' = 2, 'LTE' = 3)"], ["pair", "Enum16('x' = 1, 'y' = 2)"],
  ];
  const model = load(snapshotOf([table("shop", "fills", columns)]));
  const frame = model.db["shop"]!["fills"]!;
  assert.deepEqual(frame.cols.map((col) => typeOf(col.rt)), columns.map(([, type]) => type));
  const asked = frame.filter(frame.c["side"]!.eq("BUY"), frame.c["wide"]!.isIn(["b"]), frame.c["radio"]!.ne(""), frame.c["pair"]!.eq("y"));
  assert.deepEqual(asked.sql().params.map((p) => [p.type, p.value]), [...columns.slice(0, 2).map(([, type], i) => [type, ["BUY", "b"][i]]), [columns[2]![1], ""], [columns[3]![1], "y"]]);
  assert.equal(refusal(() => frame.c["side"]!.eq("HOLD"))?.code, "E-VALUE");
  // The gap decision 0028 pinned, closed: `loadPlan` reads an Enum as the server writes one, so the plan loads back as itself, with the same hash.
  const loaded = loadPlan(canonicalize(asked.toIR()), { mode: "safe" });
  assert.equal(canonicalize(loaded), canonicalize(asked.toIR()));
  assert.equal(planHash(loaded as never), asked.sql().planHash);
  assert.deepEqual((model as unknown as { frame(plan: unknown): Built }).frame(loaded).sql(), asked.sql());
  const plain = frame.select("side");
  assert.equal(canonicalize(loadPlan(canonicalize(plain.toIR()), { mode: "safe" })), canonicalize(plain.toIR()));
  // An Enum numbered as `t` numbers it is a permalink, as dogfood/uses.ts holds for the catalog's own use.
  const ordinary = load(shop()).db["shop"]!["orders"]!;
  const plan = ordinary.filter(ordinary.c["status"]!.eq("new")).toIR();
  assert.equal(canonicalize(loadPlan(canonicalize(plan), { mode: "safe" })), canonicalize(plan));
});

// ---- a snapshot is data from outside -----------------------------------------------------------

test("every hostile snapshot is refused whole, by E-IR or E-CATALOG-SIZE: nothing else is thrown, nothing in it runs, nothing hangs", () => {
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
      wrong.push(`${what}: loaded`);
      continue;
    } catch (error) {
      refused = error;
    }
    // To look at a proxy at all is to run its traps. Nothing else in a snapshot runs: no getter, no toString, no toJSON.
    if (ran.count && !what.includes("proxy")) wrong.push(`${what}: code inside the snapshot ran`);
    if (!(refused instanceof ChdfError)) wrong.push(`${what}: threw something that is not a ChdfError`);
    else if (refused.code !== code) wrong.push(`${what}: ${refused.message}, where ${code} belongs`);
    else if (!refused.message.startsWith(`${code}: The snapshot was refused: `)) wrong.push(`${what}: ${refused.message}`);
    else if (refused.message.length > 420) wrong.push(`${what}: a message of ${refused.message.length} characters`);
    else if (why && !why.test(refused.message)) wrong.push(`${what}: ${refused.message}, which does not say ${why}`);
    if (performance.now() - started > limitMs) wrong.push(`${what}: took ${Math.round(performance.now() - started)} ms (limit ${Math.round(limitMs)} ms)`);
  }
  assert.deepEqual(wrong, []);
  assert.ok(hostile.length > 100, `${hostile.length} hostile snapshots`);
  // The limit is a number of entries, and a snapshot just inside it loads: the corpus is refused for what it is, not for being big.
  assert.equal(MAX_ENTRIES, 1_000_000);
});

test("every leaf of a snapshot, replaced by each of a dozen hostile values: the catalog loads, or refuses by E-IR, and what loads is a model whose every name is quoted", () => {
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
      // What loaded is a model like any other: frozen, and compiling with every identifier quoted and every type classified.
      for (const database of Object.keys(model.db)) for (const frame of Object.values(model.db[database]!)) assert.match(frame.sql().sql, /^SELECT (_chdf_0\.`[^`]+` AS `[^`]+`(, )?)+ FROM `[^`]+`\.`[^`]+` AS _chdf_0$/);
    }
  }
  // Most changes are refused; the ones that load are those that leave a snapshot: a comment-like text, a position, a flag.
  assert.ok(refused > 1_000 && loaded > 20 && loaded < refused / 5, `${loaded} loaded, ${refused} refused`);
});

test("what catalog() returns owes nothing to the object it was given: it is a copy, and changing the snapshot afterwards changes no frame", () => {
  const snapshot = JSON.parse(JSON.stringify(shop())) as { tables: { table: string; columns: { name: string; typeText: string }[] }[] };
  const model = load(snapshot);
  const before = model.db["shop"]!["orders"]!.sql();
  snapshot.tables[0]!.table = "x`; DROP";
  snapshot.tables[0]!.columns[0]!.name = "gone";
  snapshot.tables[0]!.columns[0]!.typeText = "String); --";
  assert.deepEqual(model.db["shop"]!["orders"]!.sql(), before);
  // A frozen snapshot loads as well, and a snapshot is not changed by loading it.
  const frozen = shop();
  const text = JSON.stringify(frozen);
  load(Object.freeze(frozen));
  assert.equal(JSON.stringify(frozen), text);
});

test("SQL in every string of a snapshot arrives nowhere but inside quotes, in a bound value, or not at all", () => {
  const attack = "x`; DROP TABLE shop.orders; --'\"\\";
  const columns: Columns = [[attack, `Enum8('${attack.replace(/[\\']/g, "\\$&")}' = 1)`], ["tier", "String", [attack]]];
  const snapshot = snapshotOf([{ ...table(attack, attack, columns), comment: attack, engine: attack, sortingKey: [attack], constraints: [{ name: attack, kind: "check", expression: attack, recognised: false }] }]);
  const frame = load({ ...snapshot, serverVersion: attack, dictionaries: [{ database: attack, name: attack, keys: [[attack, attack]], attributes: [[attack, attack]], comment: attack }] }).db[attack]![attack]!;
  const { sql, params } = frame.filter(frame.c[attack]!.eq(attack), frame.c["tier"]!.eq(attack)).sql();
  const name = "`x\\`; DROP TABLE shop.orders; --'\"\\\\`";
  // The column's name is not one an expression could not have, so the table is read in a stage that only moves its columns (decision 0039, point 10).
  assert.equal(sql, `SELECT _chdf_1.\`_chdf_a0\` AS ${name}, _chdf_1.\`_chdf_a1\` AS \`tier\` FROM (SELECT _chdf_0.${name} AS \`_chdf_a0\`, _chdf_0.\`tier\` AS \`_chdf_a1\` FROM ${name}.${name} AS _chdf_0) AS _chdf_1 WHERE (_chdf_1.\`_chdf_a0\` = {_chdf_p0:Enum8('x\`; DROP TABLE shop.orders; --\\'"\\\\' = 1)}) AND (_chdf_1.\`_chdf_a1\` = {_chdf_p1:String})`);
  assert.deepEqual(params.map((p) => p.value), [attack, attack]);
});

test("a type the client does not model is an opaque column, by its text: selectable, with no literal beside it, and its text reaches SQL only through the type grammar", () => {
  for (const text of NO_TYPE) {
    // Said to be opaque, and said to be a tuple: either way the text is all the catalog has.
    for (const dtype of [{ kind: "opaque", text }, { kind: "tuple", elements: [{ dtype: { kind: "string" } }] }] as const) {
      const base = table("shop", "odd", [["n", "UInt8"]]);
      const frame = load(snapshotOf([{ ...base, columns: [...base.columns, { name: "x", position: 2, typeText: text, dtype, keys: KEYS, domain: {} }] }])).db["shop"]!["odd"]!;
      assert.deepEqual(frame.cols[1]!.rt, { kind: "opaque", nullable: false, text });
      // Selected, the column is a quoted name and nothing of its type.
      assert.equal(frame.select("x").sql().sql, "SELECT _chdf_0.`x` AS `x` FROM `shop`.`odd` AS _chdf_0");
      // No literal can stand beside it, and a parameter that would take its type is refused by the grammar of types (L8).
      assert.equal(refusal(() => frame.c["x"]!.eq("1"))?.code, "E-TYPE", text);
      assert.equal(refusal(() => frame.filter(frame.c["x"]!.eq(param("p"))).sql())?.code, text === "" ? "E-PARAM" : "E-TYPE", text);
      assert.equal(refusal(() => frame.filter(frame.c["x"]!.isIn(param("p"))).bind({ p: ["1"] }).sql())?.code, text === "" ? "E-PARAM" : "E-TYPE", text);
    }
  }
  // A dtype that is opaque inside is opaque whole: what it says of the rest is not used, so it cannot make a column more than its text.
  const inside = table("shop", "odd", [["n", "UInt8"]]);
  const half = load(snapshotOf([{ ...inside, columns: [{ ...inside.columns[0]!, typeText: "Array(String)", dtype: { kind: "array", item: { kind: "opaque", text: "UInt8" } } }] }])).db["shop"]!["odd"]!;
  assert.deepEqual(half.cols[0]!.rt, { kind: "opaque", nullable: false, text: "Array(String)" });
  // A type the grammar knows and the client does not model takes a parameter of its own type, as an opaque `t` type does.
  const json = load(snapshotOf([table("shop", "docs", [["doc", "JSON"]])])).db["shop"]!["docs"]!;
  assert.match(json.filter(json.c["doc"]!.eq(param("p"))).sql().sql, /\{p:JSON\}/);
});

// ---- types ----------------------------------------------------------------------------------------

test("dtypeOf models a type exactly when it prints back as the text it was read from, and specOf gives it the run-time type t gives", () => {
  const modelled: readonly [text: string, spec: { readonly text: string; readonly rt: unknown }][] = [
    ["Bool", t.Bool], ["UInt8", t.UInt8], ["Int256", t.Int256], ["Float32", t.Float32], ["String", t.String], ["Date", t.Date], ["Date32", t.Date32], ["UUID", t.UUID], ["IPv4", t.IPv4], ["IPv6", t.IPv6],
    ["Decimal(18, 4)", t.Decimal(18, 4)], ["FixedString(3)", t.FixedString(3)], ["DateTime", t.DateTime()], ["DateTime('UTC')", t.DateTime("UTC")], ["DateTime64(3)", t.DateTime64(3)], ["DateTime64(9, 'Europe/Paris')", t.DateTime64(9, "Europe/Paris")],
    ["Enum8('a' = 1, 'b' = 2)", t.Enum("a", "b")], ["Nullable(UInt32)", t.Nullable(t.UInt32)], ["LowCardinality(String)", t.LowCardinality(t.String)], ["LowCardinality(Nullable(String))", t.LowCardinality(t.Nullable(t.String))],
    ["Array(Nullable(Int64))", t.Array(t.Nullable(t.Int64))], ["Map(String, Array(UInt8))", t.Map(t.String, t.Array(t.UInt8))], ["Array(Enum8('it\\'s' = 1))", t.Array(t.Enum("it's"))],
  ] as never;
  for (const [text, spec] of modelled) {
    const dtype = dtypeOf(text);
    assert.notEqual(dtype.kind, "opaque", text);
    assert.deepEqual(specOf(dtype), spec, text);
  }
  // Everything else is opaque, by its text: a type the client does not model, and a spelling the server does not print.
  for (const text of ["JSON", "Variant(String, UInt8)", "Time", "Nothing", "AggregateFunction(sum, UInt8)", "Decimal(18,4)", "decimal(18, 4)", "DateTime64(12)", "Enum8('a' = 1, 'a' = 2)", "Enum8('a')", "UInt8 ", "Nullable(Nullable(String))", "FixedString(0)", "Array(String", "String) --", "", "DateTime( 'UTC')", "Enum8('a' = 1 )", "`String`"]) {
    assert.deepEqual(dtypeOf(text), { kind: "opaque", text }, text);
  }
  // A tuple is modelled as data and is opaque as a column: the client has no operator on one.
  const tuple = dtypeOf("Tuple(a UInt8, `b c` Array(String))");
  assert.deepEqual(tuple, { kind: "tuple", elements: [{ name: "a", dtype: { kind: "int", bits: 8, signed: false } }, { name: "b c", dtype: { kind: "array", item: { kind: "string" } } }] });
  assert.equal(specOf(tuple), undefined);
  assert.equal(specOf({ kind: "array", item: tuple }), undefined);
  const frame = load(snapshotOf([table("shop", "pairs", [["pair", "Tuple(a UInt8, `b c` Array(String))"], ["n", "UInt8"]])])).db["shop"]!["pairs"]!;
  assert.deepEqual(frame.cols.map((col) => [col.rt["kind"], col.rt["text"]]), [["opaque", "Tuple(a UInt8, `b c` Array(String))"], ["int", "UInt8"]]);
});

test("typesOf writes the static types of a snapshot: a closed union for a closed domain, a union that suggests for a declared list, and the base type otherwise", () => {
  const long = Array.from({ length: MAX_SUGGESTIONS + 1 }, (_, i) => `v${i}`);
  const columns: Columns = [
    ["id", "UInt32"], ["status", "Enum8('new' = 1, 'it\\'s' = 2)"], ["tier", "LowCardinality(String)", ["gold", 'sil"ver']], ["many", "String", long], ["size", "UInt8", ["1", "2"]],
    ["note", "Nullable(String)"], ["at", "Nullable(DateTime64(3, 'UTC'))"], ["tags", "Array(Nullable(String))"], ["attrs", "Map(String, UInt64)"], ["pair", "Tuple(UInt8, String)"], ["doc", "JSON"], ["http.route", "LowCardinality(Nullable(String))"], ["price", "Decimal(18, 4)"], ["day", "Date"], ["ip", "IPv4"], ["key", "UUID"], ["x", "Float64"], ["ok", "Bool"],
  ];
  const text = typesOf(snapshotOf([table("shop", "orders", columns), table("shop", "2024", [["n", "Int64"]]), table("ref-data", "venues", [["id", "UInt8"]])]), "Shop", "chdf");
  assert.equal(
    text.split("\n").slice(2).join("\n"),
    `import type { ColType, TArray, TBool, TDate, TDecimal, TEnum, TFloat, TInt, TIp, TMap, TOpaque, TStr, TTime, TUuid } from "chdf";

export type Shop = {
  shop: {
    orders: {
      readonly id: ColType<TInt<32, false>, false>;
      readonly status: ColType<TEnum<"new" | "it's">, false>;
      readonly tier: ColType<TStr<"gold" | "sil\\"ver">, false>;
      readonly many: ColType<TStr, false>;
      readonly size: ColType<TInt<8, false>, false>;
      readonly note: ColType<TStr, true>;
      readonly at: ColType<TTime, true>;
      readonly tags: ColType<TArray<TStr, true>, false>;
      readonly attrs: ColType<TMap<TStr, TInt<64, false>>, false>;
      readonly pair: ColType<TOpaque, false>;
      readonly doc: ColType<TOpaque, false>;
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
  // The types of the probe's snapshot, as dogfood/uses.ts writes them by hand, are these.
  assert.match(typesOf(probeSnapshot, "Listed", "chdf"), /readonly e: ColType<TEnum<"up" \| "down">, false>;\n\s+readonly s: ColType<TStr<"a" \| "b">, false>;\n\s+readonly n: ColType<TInt<8, false>, false>;/);
  assert.equal(probeModel.catalogVersion, probeSnapshot.catalogVersion);
});

// ---- constraints: the four shapes of §4.2, and nothing else ------------------------------------------

const shapeOf = (expression: string): string | null => recognise(expression)?.shape ?? null;

test("recognise: the four CHECK shapes of §4.2 are recognised from the text as it is written, and nothing else is", () => {
  // As written, before a server has stored it: BETWEEN is still BETWEEN.
  for (const [name, , expression, expected] of [...SHAPES, ...TEXT_COMPARISONS]) {
    const between = /\bBETWEEN\b/.test(expression) && !/\bAND\b.*\bAND\b/.test(expression);
    assert.equal(shapeOf(expression), expected === null ? null : between ? "between" : expected, `${name}: ${expression}`);
  }
  // The shapes, in full.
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
  // Nothing else: text that is near a shape and is not one, and text that is not SQL it can read.
  for (const expression of [
    "", "1", "a", "a = b", "a = 1 OR b = 2", "a IN ()", "a IN (1,)", "a IN (b)", "a IN 1", "a NOT IN (1)", "a BETWEEN 1", "a BETWEEN b AND 2", "a.b = 1", "f(a) = 1", "a = f(1)", "a = 1 +", "a = - 1", "a = 1 AND", "AND a = 1",
    "(a = 1", "a = 1)", "a = NULL", "a IS NULL", "NOT a = 1", "a = 1 -- comment", "a = 'unterminated", "a = 1; DROP TABLE t", "a = [1]", "a = (1, 2)", "a LIKE 'x%'", "a = 1::UInt8", "a = toUInt8(1)", "a = true", "a <=> 1", "in = 1", "a = \u0000",
  ]) {
    assert.equal(recognise(expression), null, JSON.stringify(expression));
  }
  // It never throws, whatever it is handed: a bracket nest deeper than the stack is not a shape.
  assert.equal(recognise(`${"(".repeat(200_000)}a = 1${")".repeat(200_000)}`), null);
  assert.deepEqual(recognise(`${"(".repeat(50)}a = 1${")".repeat(50)}`), { shape: "compare", column: "a", op: "=", value: { type: "number", text: "1" } });
});

test("constraintsOf refuses a definition it cannot read to the end, and never guesses", () => {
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

test("the corpus of experiment E6, on the engine: the constraints read from each table definition are the rows of system.constraints, and each is the shape expected of what the server stores", () => {
  const order = (rows: readonly { readonly name: string | null; readonly kind: string | null; readonly expression: string | null }[]): string[] => rows.map((row) => JSON.stringify([row.name, row.kind, row.expression])).sort();
  let recognised = 0;
  let kept = 0;
  assert.deepEqual(corpus.tables.map((one) => one.table).sort(), TABLES.map((one) => one.name).sort(), "every table of the corpus, and not the storage a materialized view makes for itself");
  for (const expected of TABLES) {
    const pulled = corpus.tables.find((one) => one.table === expected.name)!;
    // The server's own list is the oracle: the definition says the same, word for word (decision 0017).
    const oracle = engine.query("SELECT name, lower(toString(type)) AS kind, expression FROM system.constraints WHERE database = {database:String} AND table = {table:String}", { database: DB, table: expected.name });
    assert.deepEqual(order(pulled.constraints), order(oracle as never), expected.name);
    // In the order they were declared, each with the shape the corpus expects: CHECK or ASSUME, the expression has it or has not.
    assert.deepEqual(pulled.constraints.map((c) => [c.name, c.kind.toUpperCase(), shapeOf(c.expression)]), expected.expect.map(([name, type, , shape]) => [storedName(name), type, shape]), expected.name);
    for (const [i, c] of pulled.constraints.entries()) {
      // What is relied on is a CHECK of one of the four shapes. An ASSUME is shown and never recognised (spec §4.2).
      assert.equal(c.recognised, c.kind === "check" && expected.expect[i]![3] !== null, `${expected.name}.${c.name}`);
      if (c.recognised) recognised++;
      else kept++;
    }
  }
  // The server stores BETWEEN as two comparisons, so the four shapes are three as stored (decision 0017).
  assert.equal(corpus.tables.flatMap((one) => one.constraints).some((c) => /BETWEEN/i.test(c.expression)), false);
  assert.deepEqual([recognised, kept], [35, 20]);
  // No engine will hold these two shapes on one table, so the text comparisons have a table of their own.
  assert.throws(() => engine.exec(QUIRK));
});

test("a recognised CHECK becomes a declared domain, in canonical text: lists meet, bounds tighten, and what a domain cannot say is left unsaid", () => {
  const domains = (name: string): Record<string, unknown> => Object.fromEntries(corpus.tables.find((one) => one.table === name)!.columns.filter((c) => Object.keys(c.domain).length).map((c) => [c.name, c.domain]));
  const list = (...values: string[]): unknown => ({ standing: "declared", sources: ["constraint"], values: values.map((value) => ({ value })) });
  assert.deepEqual(domains("shapes"), {
    // IN ('NYSE', 'ARCA') and IN ('NYSE'): every CHECK holds, so what is in both.
    venue: { list: list("NYSE") },
    // <= 1000, >= 1, > 0, < 5 and the rest: the tightest of each, and a strict bound on an integer is the next value.
    qty: { range: { standing: "declared", min: "1", max: "4" } },
    // A strict bound on a float has no inclusive form, so `price > 0` and `price < 1500.` say nothing here.
    price: { range: { standing: "declared", min: "1", max: "2" } },
    "odd col": { list: list("a)b", "CHECK x", "it's", "CONSTRAINT z CHECK (1", "back\\slash", "`tick`", '"dq"', "comma, here", "", "tab\there", "ASSUME") },
    // `code != 0` and `code != 7` are recognised, and a domain has no way to say them.
    code: { list: list("1", "2", "-3"), range: { standing: "declared", min: "-5" } },
    px: { range: { standing: "declared", max: "99.9999" } },
    big: { range: { standing: "declared", max: "18446744073709551615" } },
    CHECK: { list: list("0", "1") },
  });
  // A date bound is the day's canonical text; a comparison of a string is a list of one; `!=` on a string says nothing.
  assert.deepEqual(domains("text_comparisons"), { venue: { list: list("NYSE") }, d: { range: { standing: "declared", min: "18262" } } });
  // An ASSUME gives nothing: `second ASSUME qty < 10` is not what bounds qty. `third CHECK qty BETWEEN 1 AND 9` is.
  assert.deepEqual(domains("mixed"), { venue: { list: list("a", "b") }, qty: { range: { standing: "declared", min: "1", max: "9" } } });
  assert.deepEqual(domains("in_memory"), { a: { range: { standing: "declared", max: "9" } } });
  // A constraint that looks like one inside a default, a comment or an Enum label declares nothing. The Enum is closed by its type.
  assert.deepEqual(domains("decoys"), { CHECK: { list: { standing: "closed", sources: ["type"], values: [{ value: "CONSTRAINT e CHECK 1" }, { value: "a,b)" }] } } });
  // And the whole pull is a snapshot the catalog loads: a declared list suggests, on the frame.
  const model = load(corpus);
  assert.deepEqual(Object.keys(model.db[DB]!["mixed"]!.c["venue"]!.is!), ["a", "b"]);
  assert.equal(model.catalogVersion, corpus.catalogVersion);
});

test("a pull reads metadata only, in the server's own words: keys, comments, engines, default kinds and every type as the server prints it", () => {
  engine.exec(
    `CREATE TABLE ${DB}.typed (a Nullable(DateTime64(3, 'UTC')) COMMENT 'when, it''s said', b LowCardinality(Nullable(String)), c Array(Nullable(Int64)), d Map(String, Array(UInt8)), e Enum16('x' = -5, 'it''s' = 300), f FixedString(3), ` +
      "g Decimal(38, 10), h DateTime, i Date32, j IPv6, k UUID, l Tuple(UInt8, String), m Tuple(a UInt8, `b c` String), n JSON, o Float32 DEFAULT 1, p Int256 MATERIALIZED 2, q Bool ALIAS o > 0, s DateTime('Europe/Paris'), z UInt32) " +
      "ENGINE = MergeTree PARTITION BY toYYYYMM(s) ORDER BY (k, toDate(s), z) SAMPLE BY z COMMENT 'every type'",
  );
  const pulled = pull(engine, [DB], { pulledAt: "2026-11-26T12:00:00Z", stats: false });
  const typed = pulled.tables.find((one) => one.table === "typed")!;
  assert.deepEqual({ engine: typed.engine, comment: typed.comment, sortingKey: typed.sortingKey, primaryKey: typed.primaryKey, partitionKey: typed.partitionKey, samplingKey: typed.samplingKey }, { engine: "MergeTree", comment: "every type", sortingKey: ["k", "toDate(s)", "z"], primaryKey: ["k", "toDate(s)", "z"], partitionKey: "toYYYYMM(s)", samplingKey: "z" });
  // Every type the client models is modelled, and prints back as the server printed it.
  const opaque = typed.columns.filter((c) => c.dtype.kind === "opaque").map((c) => c.typeText);
  assert.deepEqual(opaque, ["JSON"]);
  for (const c of typed.columns) if (c.dtype.kind !== "opaque" && !JSON.stringify(c.dtype).includes('"tuple"')) assert.equal(specOf(c.dtype as ChDtype)!.text, c.typeText, c.name);
  const by = Object.fromEntries(typed.columns.map((c) => [c.name, c]));
  assert.deepEqual(by["e"]!.dtype, { kind: "enum", bits: 16, members: [["x", -5], ["it's", 300]] });
  assert.equal(by["a"]!.comment, "when, it's said");
  assert.deepEqual([by["o"]!.defaultKind, by["p"]!.defaultKind, by["q"]!.defaultKind, by["a"]!.defaultKind], ["DEFAULT", "MATERIALIZED", "ALIAS", undefined]);
  assert.deepEqual(typed.columns.filter((c) => c.keys.sorting).map((c) => c.name).sort(), ["k", "s", "z"]);
  assert.deepEqual(typed.columns.filter((c) => c.keys.partition).map((c) => c.name), ["s"]);
  assert.deepEqual(typed.columns.filter((c) => c.keys.sampling).map((c) => c.name), ["z"]);
  assert.deepEqual(typed.columns.map((c) => c.position), typed.columns.map((_, i) => i + 1));
  // Model inference (§8.5, decisions/0092): eventTime from sortingKey `toDate(s)`, entityKeys prefix `k`, and dimensions by type.
  assert.deepEqual(typed.roles.inferred, { entityKeys: ["k"], eventTime: "s", dimensions: [["b", {}], ["e", {}], ["q", {}]] });
  // It loads, and the frame's types are the server's.
  const frame = load(pulled).db[DB]!["typed"]!;
  assert.deepEqual(frame.cols.map((col) => typeOf(col.rt)), ["Nullable(DateTime64(3, 'UTC'))", "Nullable(String)", "Array(Nullable(Int64))", "Map(String, Array(UInt8))", "Enum16('x' = -5, 'it\\'s' = 300)", "FixedString(3)", "Decimal(38, 10)", "DateTime", "Date32", "IPv6", "UUID", "Tuple(UInt8, String)", "Tuple(a UInt8, `b c` String)", "JSON", "Float32", "Int256", "Bool", "DateTime('Europe/Paris')", "UInt32"]);
  // With statistics the totals are there, as text; without, the snapshot is a function of the declaration.
  const counted = pull(engine, [DB], { pulledAt: "2026-11-26T12:00:00Z" }).tables.find((one) => one.table === "typed")!;
  assert.deepEqual([counted.rows, typed.rows, typed.bytes], ["0", undefined, undefined]);
  // A pull of a database that is not there is an empty model, which loads.
  const none = pull(engine, ["no_such_database"], { pulledAt: "2026-11-26T12:00:00Z" });
  assert.deepEqual([none.tables, none.dictionaries], [[], []]);
  assert.deepEqual(Object.keys(load(none).db), []);
});

test("what a pull leaves out, on the engine: the storage of a materialized view, the table a refreshable one fills, a view that takes a parameter; and a dictionary is read from its definition", () => {
  const db = "pull_left_out";
  for (const statement of [
    `CREATE DATABASE ${db}`,
    `CREATE TABLE ${db}.venues (id UInt8, name String) ENGINE = MergeTree ORDER BY id`,
    `CREATE TABLE ${db}.\`.inner_id.00000000-0000-0000-0000-000000000001\` (id UInt8) ENGINE = MergeTree ORDER BY id`,
    // The name a refreshable materialized view gives the table it fills while it refreshes (issue #128).
    `CREATE TABLE ${db}.\`.tmp.inner_id.00000000-0000-0000-0000-000000000002\` (id UInt8) ENGINE = MergeTree ORDER BY id`,
    `CREATE VIEW ${db}.search AS SELECT id, name FROM ${db}.venues WHERE name = {text:String}`,
    `CREATE DICTIONARY ${db}.venue_names (id UInt8, name String) PRIMARY KEY id SOURCE(CLICKHOUSE(DATABASE '${db}' TABLE 'venues')) LIFETIME(0) LAYOUT(FLAT()) COMMENT 'Names of venues'`,
    `CREATE TABLE ${db}.over (id UInt64, name String) ENGINE = Dictionary('${db}.venue_names')`,
  ]) engine.exec(statement);
  // The server lists all six; the view has no column there, and the flat dictionary's key is UInt64 there.
  assert.deepEqual(engine.query(`SELECT name FROM system.tables WHERE database = '${db}' ORDER BY name`).map((row) => row["name"]), [".inner_id.00000000-0000-0000-0000-000000000001", ".tmp.inner_id.00000000-0000-0000-0000-000000000002", "over", "search", "venue_names", "venues"]);
  assert.deepEqual(engine.query(`SELECT table, name, type FROM system.columns WHERE database = '${db}' AND table IN ('search', 'venue_names') ORDER BY table, position`), [{ table: "venue_names", name: "id", type: "UInt64" }, { table: "venue_names", name: "name", type: "String" }]);
  const pulled = pull(engine, [db], { pulledAt: "2026-11-27T12:00:00Z", stats: false });
  assert.deepEqual(pulled.tables.map((one) => one.table), ["venues"]);
  assert.deepEqual(pulled.dictionaries, [{ database: db, name: "venue_names", keys: [["id", "UInt8"]], attributes: [["name", "String"]], comment: "Names of venues" }]);
  assert.deepEqual(Object.keys(load(pulled).db[db]!), ["venues"]);
});

test("a dictionary as the pull reads it from its definition is what system.dictionaries says, key names, attribute names and attribute types, on a spread of dictionaries; and the declared key type is the definition's", () => {
  const db = "dictionary_spread";
  const from = `SOURCE(CLICKHOUSE(DATABASE '${db}' TABLE 'src')) LIFETIME(0)`;
  // Name, the column list and what follows it, and the key types the definition declares where system.dictionaries says another.
  const spread: readonly (readonly [string, string, Readonly<Record<string, string>>?])[] = [
    // A key named as a clause is: the server prints it unquoted (issue #135's review).
    ...["source", "comment", "range", "layout", "lifetime", "settings"].map((key) => [`key_${key}`, `(${key} UInt64, name String) PRIMARY KEY ${key} ${from} LAYOUT(HASHED())`] as const),
    ["two_ending_in_a_clause_word", `(a String, layout UInt64, name String) PRIMARY KEY a, layout ${from} LAYOUT(COMPLEX_KEY_HASHED())`],
    ["two_strings", `(base String, quote String, rate Float64) PRIMARY KEY (base, quote) ${from} LAYOUT(COMPLEX_KEY_HASHED())`],
    // A RANGE dictionary: the two bounds are neither keys nor attributes to the server (decision 0033).
    ["ranged", `(id UInt64, \`from\` Date, \`to day\` Date, a String) PRIMARY KEY id ${from} LAYOUT(RANGE_HASHED()) RANGE(MIN \`from\` MAX \`to day\`)`],
    ["odd_names", "(`a key` UInt64, `a.b` String, `c,d` String, `e(f` String, `g\\`h` String, `i'j` String) PRIMARY KEY `a key` " + `${from} LAYOUT(HASHED())`],
    ["typed", `(id UInt64, d Decimal(18, 4), n Nullable(String), arr Array(String), t DateTime64(3, 'UTC')) PRIMARY KEY id ${from} LAYOUT(HASHED())`],
    ["options", `(id UInt64, parent UInt64 DEFAULT 0 HIERARCHICAL, label String DEFAULT 'a, (b) INJECTIVE', x String EXPRESSION concat('a', '(', 'b'), inj String DEFAULT 'q' INJECTIVE, obj UInt64 IS_OBJECT_ID) PRIMARY KEY id ${from} LAYOUT(HASHED())`],
    ["bidirectional", `(id UInt64, parent UInt64 HIERARCHICAL BIDIRECTIONAL) PRIMARY KEY id ${from} LAYOUT(HASHED())`],
    ["commented", `(id UInt64, v String) PRIMARY KEY id ${from} LAYOUT(FLAT()) SETTINGS(format_csv_allow_single_quotes = 0) COMMENT 'PRIMARY KEY (x) SOURCE('`],
    // A flat dictionary declared UInt8: system.dictionaries and system.columns say UInt64, which is why the definition is the source.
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

test("an annotation is written into the snapshot: a declared list beside what the constraints declare, and never on a type that closes itself", () => {
  const rows = { serverVersion: "26.8.1.1", pulledAt: "2026-11-26T12:00:00Z" } as const;
  const tables = [{ database: "shop", name: "orders", engine: "Memory", definition: "CREATE TABLE shop.orders (`tier` String, `status` Enum8('new' = 1), `n` UInt8, CONSTRAINT known CHECK tier IN ('gold', 'silver', 'tin')) ENGINE = Memory" }];
  const columns = [["tier", "String"], ["status", "Enum8('new' = 1)"], ["n", "UInt8"]].map(([name, type], i) => ({ database: "shop", table: "orders", name: name!, ordinal: String(i + 1), type: type!, default_kind: "" }));
  const annotated = pulledSnapshot({ ...rows, tables, columns, annotations: [{ database: "shop", table: "orders", roles: { dimensions: [["tier", { values: ["gold", "silver", "lead"] }], ["status", { values: ["new", "old"] }], ["n", { values: ["1"] }]] } }] });
  const [tier, status, n] = annotated.tables[0]!.columns;
  // Both hold, so what is in both; and both are named as its sources.
  assert.deepEqual(tier!.domain, { list: { standing: "declared", sources: ["constraint", "annotation"], values: [{ value: "gold" }, { value: "silver" }] } });
  // Only a type closes a domain, and a person's list does not reopen one. A list of strings says nothing of a number.
  assert.deepEqual(status!.domain, { list: { standing: "closed", sources: ["type"], values: [{ value: "new" }] } });
  assert.deepEqual(n!.domain, {});
  assert.deepEqual(annotated.tables[0]!.roles.annotated, { dimensions: [["tier", { values: ["gold", "silver", "lead"] }], ["status", { values: ["new", "old"] }], ["n", { values: ["1"] }]] });
  load(annotated);
  // An annotation of a column or a table that is not there is a mistake, and is refused where it is made.
  assert.throws(() => pulledSnapshot({ ...rows, tables, columns, annotations: [{ database: "shop", table: "orders", roles: { dimensions: [["tire", { values: ["gold"] }]] } }] }), /a column "tire"/);
  assert.throws(() => pulledSnapshot({ ...rows, tables, columns, annotations: [{ database: "shop", table: "order", roles: { dimensions: [["tier", { values: ["gold"] }]] } }] }), /a table the server did not list/);
  // A definition that cannot be read to the end fails the pull: a snapshot that silently lacked a constraint would be a wrong model.
  assert.throws(() => pulledSnapshot({ ...rows, tables: [{ ...tables[0]!, definition: "CREATE TABLE shop.orders (`tier` String, CONSTRAINT known CHECK tier IN ('gold'" }], columns }), /unclosed/);
});

test("the frames of a catalog are what a caller of the contracts gets: typed by what the pull wrote, with no cast", () => {
  // dogfood/uses.ts: `catalog<Listed>(snapshot)`, as dogfood/model.ts does for the project's own tables.
  const listed = probeModel.db.probe.listed;
  const asked: AnyFrame = listed.filter((r) => [r.e.is.up, r.s.is.a, r.n.gt(1)]).select("e", "n");
  assert.match(built(asked).sql().sql, /^SELECT _chdf_0.`e` AS `e`, _chdf_0.`n` AS `n` FROM `probe`.`listed` AS _chdf_0 WHERE /);
  // A declared list suggests and accepts any string; a closed one accepts its labels only, and the checker says so first.
  assert.equal(built(listed.filter((r) => r.s.eq("anything at all"))).advise().length, 1);
  // @ts-expect-error "sideways" is not a label of e.
  assert.equal(refusal(() => listed.filter((r) => r.e.eq("sideways")))?.code, "E-VALUE");
  assert.deepEqual([listed.database, listed.table, listed.opened], ["probe", "listed", true]);
  assert.equal(probeModel.table("probe", "listed").table, "listed");
});
