// The discovery fixture (spec §14, §4): a database with an Enum, a
// LowCardinality column, a recognised and an unrecognised CHECK, an ASSUME, a
// dictionary and a row policy, for declared domains, value lists, two
// identities and a stale snapshot (L14, S25).
//
// The value lists the build can already write as plans are computed. What
// `values()` and `connect()` would answer is stated: neither is built, and an
// answer of theirs is not a table, so each is flattened to rows as its case
// says. `catalog()` and `info()` are built: what they answer of a stale snapshot
// and of the domains is an error and a description, not a table, so the build
// answers those cases alone and the test holds them to the stated rows. README.md lists what the `Fixture` type has
// no place for.
//
// `discovery.snapshot.json` is the catalog snapshot of this database, pulled
// from the engine the declaration below creates (`node tools/pull.ts`).
// test/catalog.test.ts holds it to a fresh pull.

import type { CatalogSnapshot, FixtureRow, FrameInfo } from "../spec/contracts.ts";
import { versionOf } from "../src/catalog.ts";
import { catalog, connect, t, tableRef, type SchemaSpec } from "../src/index.ts";
import { domainOf, dtypeOf } from "../src/pull.ts";
import pulled from "./discovery.snapshot.json" with { type: "json" };
import { rows, type DatabaseFixture } from "./shape.ts";

export const spec = {
  orders: {
    id: t.UInt32,
    /** A closed domain: the type lists every value (spec §4.2). `cancelled` is held by no row. */
    status: t.Enum("new", "filled", "cancelled"),
    /** A declared domain, by the CHECK `tier_known`. `bronze` is held by no row. */
    tier: t.String,
    /** A dimension by its type (spec §4.3), and what the row policy reads. */
    region: t.LowCardinality(t.String),
    /** A code. Its labels are in the dictionary `venue_names`; 9 has none. */
    venue_id: t.UInt8,
    qty: t.Int32,
    note: t.String,
  },
  venues: {
    id: t.UInt8,
    name: t.String,
  },
} satisfies Record<string, SchemaSpec>;

export const DATABASE = "discovery";
/** The identity the row policy restricts. It has no password: it exists on a test server only. */
export const EU = "chdf_fixture_eu";

export const orders = tableRef(DATABASE, "orders", spec.orders);
export const venues = tableRef(DATABASE, "venues", spec.venues);

// prettier-ignore
const orderRows = rows(["id", "status", "tier", "region", "venue_id", "qty", "note"], [
  ["1", "new",    "gold",   "EU",   "1", "10", ""],
  ["2", "filled", "gold",   "EU",   "1", "5",  "rush"],
  ["3", "filled", "silver", "US",   "2", "0",  ""],
  ["4", "new",    "silver", "US",   "2", "7",  ""],
  ["5", "filled", "gold",   "US",   "1", "3",  "gift"],
  ["6", "new",    "gold",   "APAC", "3", "1",  ""],
  ["7", "new",    "silver", "EU",   "9", "2",  ""],
  ["8", "new",    "gold",   "US",   "1", "4",  ""],
]);

// prettier-ignore
const venueRows = rows(["id", "name"], [
  ["1", "NYSE"],
  ["2", "ARCA"],
  ["3", "IEX"],
]);

/** What a snapshot pulled before `cancelled` became a label knows of `status` (spec §4.5). */
const staleSnapshot = { pulledAt: "2026-09-01T00:00:00Z", table: "orders", column: "status", typeText: "Enum8('new' = 1, 'filled' = 2)" } as const;

/** The snapshot of this database as it is pulled now. */
export const snapshot = pulled as unknown as CatalogSnapshot;

/**
 * The snapshot as it would have been pulled when `stale` says: the same database, on that day,
 * with that column of the type it had then. Its `catalogVersion` is the one of that model.
 */
export function snapshotAsOf(stale: typeof staleSnapshot): CatalogSnapshot {
  const tables = snapshot.tables.map((table) =>
    table.table !== stale.table ? table : { ...table, columns: table.columns.map((c) => (c.name !== stale.column ? c : { ...c, typeText: stale.typeText, dtype: dtypeOf(stale.typeText), domain: domainOf(c.name, dtypeOf(stale.typeText)) })) },
  );
  return { ...snapshot, pulledAt: stale.pulledAt, tables, catalogVersion: versionOf(tables) };
}

/** What `info()` says of the columns, flattened: one row per value of each column's domain list, with its standing and its sources. */
function domains(build: () => unknown): readonly FixtureRow[] {
  const { fields } = build() as FrameInfo;
  return rows(["column", "standing", "source", "value"], fields.flatMap(({ name, domain: { list } }) => (list?.values ?? []).map((one) => [name, list!.standing, list!.sources.join(", "), one.value])));
}

/** The constraints of `orders` as pulled into the catalog snapshot, flattened to rows. */
function constraints(): readonly FixtureRow[] {
  const table = snapshot.tables.find((t) => t.table === "orders")!;
  // Verify the catalog keeps the unrecognised constraints on info() and turns the recognised one into a declared domain.
  const info = catalog(snapshot).db.discovery!.orders!.info();
  const tierDomain = info.fields.find((f) => f.name === "tier")?.domain.list;
  if (!tierDomain || tierDomain.standing !== "declared") throw new Error("tier_known constraint did not become a declared domain");
  return rows(["name", "kind", "expression", "recognised"], table.constraints.map((c) => [c.name, c.kind, c.expression, String(c.recognised)]));
}

/** A refusal, flattened: its code, and the day its message names. No rows when nothing was refused. */
function refusal(build: () => unknown): readonly FixtureRow[] {
  try {
    build();
  } catch (error) {
    const { code, message } = error as { readonly code?: unknown; readonly message?: unknown };
    return rows(["code", "names"], [[String(code), /\d{4}-\d{2}-\d{2}/.exec(String(message))?.[0] ?? null]]);
  }
  return [];
}

export const discovery: DatabaseFixture = {
  name: "discovery",
  inputs: {
    database: DATABASE,
    tables: {
      orders: {
        columns: spec.orders,
        constraints: [
          { name: "tier_known", kind: "check", expression: "tier IN ('gold', 'silver', 'bronze')" },
          { name: "note_short", kind: "check", expression: "length(note) <= 16" },
          { name: "qty_positive", kind: "assume", expression: "qty > 0" },
        ],
        rows: orderRows,
        key: "id",
        why: {
          "3": "Its quantity is 0, against the ASSUME `qty > 0`. An ASSUME is never enforced: the row is stored, and a query must find it.",
          "6": "The only APAC row: the least frequent region.",
          "7": "Its venue code, 9, has no entry in the dictionary. One of the three EU rows the restricted identity may see.",
        },
      },
      venues: { columns: spec.venues, rows: venueRows },
    },
    dictionaries: { venue_names: { source: "venues", key: ["id", "UInt8"], attributes: [["name", "String"]] } },
    policies: [{ name: "eu_only", table: "orders", identity: EU, using: "region = 'EU'" }],
    facts: { staleSnapshot },
  },
  cases: [
    // ---- computed by the build as it is -------------------------------------
    {
      name: "status, counted",
      params: {
        rules: ["L14", "S25"],
        asks: "Each status with its number of orders, most frequent first.",
        build: () => orders.valueCounts("status"),
        waits: null,
        why: "What is observed is two of the three labels: `cancelled` is in the type and in no row. An observed list is not the domain (L14).",
      },
      expected: rows(["value", "count"], [
        ["new", "5"],
        ["filled", "3"],
      ]),
    },
    {
      name: "status, listed",
      params: {
        rules: ["L14"],
        asks: "Each status once, in order of value, with no counts.",
        build: () => orders.distinctValues("status"),
        waits: null,
        why: "`distinctValues` computes and discloses no count (spec §4.4). The order is the Enum's own, `new` before `filled`, and not the alphabet's.",
        chose: ["An Enum sorts in the order its type declares, which is what the server does. The spec says `distinctValues` is ordered by value and does not say what the order of an Enum is; S19 speaks of strings."],
      },
      expected: rows(["value"], [["new"], ["filled"]]),
    },
    {
      name: "tier, listed",
      params: {
        rules: ["L14"],
        asks: "Each tier once, in order of value.",
        build: () => orders.distinctValues("tier"),
        waits: null,
        why: "Ordered by value: `gold` before `silver`. `bronze` is declared by the CHECK and observed nowhere.",
      },
      expected: rows(["value"], [["gold"], ["silver"]]),
    },
    {
      name: "tier, counted",
      params: {
        rules: ["L14"],
        asks: "Each tier with its number of orders, most frequent first.",
        build: () => orders.valueCounts("tier"),
        waits: null,
        why: "The same values as the list, with what the list withholds.",
      },
      expected: rows(["value", "count"], [
        ["gold", "5"],
        ["silver", "3"],
      ]),
    },
    {
      name: "region, counted",
      params: {
        rules: ["L14"],
        asks: "Each region with its number of orders, most frequent first.",
        build: () => orders.valueCounts("region"),
        waits: null,
        why: "The LowCardinality column, as the default identity sees it: all eight rows.",
      },
      expected: rows(["value", "count"], [
        ["US", "4"],
        ["EU", "3"],
        ["APAC", "1"],
      ]),
    },
    {
      name: "region, counted by the restricted identity",
      params: {
        rules: ["L14"],
        asks: "The same question, asked by the identity whose row policy shows it the EU rows only.",
        build: () => orders.valueCounts("region"),
        waits: null,
        as: EU,
        why: "A value list is true of what one identity can see: the same plan gives three regions to one identity and one to the other (L14, spec §4.5).",
      },
      expected: rows(["value", "count"], [["EU", "3"]]),
    },
    {
      name: "venue codes, counted",
      params: {
        rules: ["L14"],
        asks: "Each venue code with its number of orders, most frequent first.",
        build: () => orders.valueCounts("venue_id"),
        waits: null,
        why: "Codes 3 and 9 each have one order: the tie is broken by value. Code 9 has no label in the dictionary and is listed all the same.",
      },
      expected: rows(["value", "count"], [
        ["1", "4"],
        ["2", "2"],
        ["3", "1"],
        ["9", "1"],
      ]),
    },
    {
      name: "the regions that remain",
      params: {
        rules: ["L14"],
        asks: "The regions of the filled orders.",
        build: () => orders.filter((r) => r.status.is.filled).distinctValues("region"),
        waits: null,
        why: "On a filtered frame a value list holds the values that remain, which is what a dependent control needs (spec §4.4). No filled order is in APAC.",
      },
      expected: rows(["value"], [["EU"], ["US"]]),
    },
    {
      name: "an ASSUME is not relied on",
      params: {
        rules: ["L14"],
        asks: "The orders whose quantity is not above zero.",
        build: () => orders.filter((r) => r.qty.le(0)).select("id", "qty").sortBy("id"),
        waits: null,
        under: [{}, { optimize_using_constraints: 0 }, { optimize_using_constraints: 1 }],
        why: "The table assumes `qty > 0` and order 3 has 0. The row is found, also where the server is told to optimise by its constraints: an ASSUME is shown and never relied on (spec §4.2).",
      },
      expected: rows(["id", "qty"], [["3", "0"]]),
    },

    // ---- stated by the spec, and waiting for a member -------------------------
    {
      name: "values(): a complete list",
      params: {
        rules: ["L14", "L6"],
        asks: "The tiers for a control: each value, its count, and whether the list is complete.",
        build: () => orders.values("tier"),
        waits: { member: "values()" },
        why: "Every value the frame holds is listed, so the list is complete. Flattened: one row per item of `values`, and the list's `complete` repeated on each.",
      },
      expected: rows(["value", "count", "complete"], [
        ["gold", "5", "true"],
        ["silver", "3", "true"],
      ]),
    },
    {
      name: "values(): a list cut by its limit",
      params: {
        rules: ["L14", "L6"],
        asks: "The same with room for one value.",
        build: () => orders.values("tier", { limit: 1 }),
        waits: { member: "values()" },
        why: "The most frequent value, and `complete: false`: a cut list says so (L6, L14).",
      },
      expected: rows(["value", "count", "complete"], [["gold", "5", "false"]]),
    },
    {
      name: "values(): no counts",
      params: {
        rules: ["L14"],
        asks: "The tiers for a public page: the values, and no counts.",
        build: () => orders.values("tier", { counts: false }),
        waits: { member: "values()" },
        why: "`counts: false` discloses no volumes, and the order is by value (spec §4.4). An item has no `count`, so the row has no such column.",
      },
      expected: rows(["value", "complete"], [
        ["gold", "true"],
        ["silver", "true"],
      ]),
    },
    {
      name: "info(): the domains",
      params: {
        rules: ["L14", "S25"],
        asks: "What is known of the values each column can hold, before any row is read.",
        build: () => catalog(snapshot).db.discovery!.orders!.info(),
        waits: null,
        flatten: domains,
        why: "`status` is closed by its type and lists `cancelled`, which no row holds. `tier` is declared by the recognised CHECK and lists `bronze`. No other column has a list: `note_short` declares a `length.max` bound rather than a value list (#539), and the ASSUME on `qty` declares nothing that is relied on. Flattened: one row per value of each column's `domain.list`.",
        chose: ["That an ASSUME gives no declared range. Spec §4.2 says chdf shows an ASSUME and never relies on it, and does not say whether it shows it as a domain."],
      },
      expected: rows(["column", "standing", "source", "value"], [
        ["status", "closed", "type", "new"],
        ["status", "closed", "type", "filled"],
        ["status", "closed", "type", "cancelled"],
        ["tier", "declared", "constraint", "gold"],
        ["tier", "declared", "constraint", "silver"],
        ["tier", "declared", "constraint", "bronze"],
      ]),
    },
    {
      name: "the constraints, as the catalog shows them",
      params: {
        rules: ["L14"],
        asks: "Each constraint of orders: its kind, its text, and whether it becomes a declared domain.",
        build: () => connect({ url: "http://localhost:8123" }),
        waits: null,
        flatten: constraints,
        why: "Both CHECK constraints have recognised shapes (`col IN (literals)` and `length(col) <= N`, #539); the ASSUME is shown as unrecognised (spec §4.2). The rows are `ConstraintInfo` values of the contracts. The engine test reads the three expressions back from the server, so the text is the server's.",
      },
      expected: rows(["name", "kind", "expression", "recognised"], [
        ["tier_known", "check", "tier IN ('gold', 'silver', 'bronze')", "true"],
        ["note_short", "check", "length(note) <= 16", "true"],
        ["qty_positive", "assume", "qty > 0", "false"],
      ]),
    },
    {
      name: "a stale snapshot",
      params: {
        rules: ["L14", "S25"],
        asks: "With a snapshot pulled before `cancelled` was a label: the orders that are cancelled.",
        build: () => catalog(snapshotAsOf(staleSnapshot)).db.discovery!.orders!.filter((r) => r.status!.eq("cancelled")),
        waits: null,
        flatten: refusal,
        why: "The snapshot's type has no such label, so the comparison is `E-VALUE`, and the error names the day the snapshot was pulled (spec §4.5). Flattened: the error's code and the date it names.",
        chose: ["The stale snapshot is the one pulled from this database (`discovery.snapshot.json`) with the facts of `inputs.facts.staleSnapshot` in place of what it holds: the day it was pulled, and the type `status` had then. The spec gives no stale snapshot of its own."],
      },
      expected: rows(["code", "names"], [["E-VALUE", "2026-09-01"]]),
    },
  ],
};
