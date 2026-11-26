// What a pull shows an identity that reads some of a table's columns (spec §4.1,
// §4.2; decision 0030, rulings 8a to 8c): a constraint is kept only when every
// column it names is one the pull read for that table, and a table whose
// definition the server withholds has no constraints.
//
// The embedded engine cannot create an identity (`CREATE USER` is refused there),
// so what runs on every commit is the reading itself, on the rows two servers
// gave such an identity. They were recorded on 2026-11-26 from 26.8.47.5 and
// 26.11.2.4, by sending `STATEMENTS` as `r8_cols` after:
//
//   CREATE TABLE r8.accounts (id UInt64, region LowCardinality(String), tier String, balance Decimal(18, 2), `risk score` UInt8,
//     CONSTRAINT region_known CHECK region IN ('EU', 'US', 'APAC'), CONSTRAINT balance_floor CHECK balance >= 0,
//     CONSTRAINT tier_by_balance CHECK (tier != 'gold') OR (balance >= 1000), CONSTRAINT risk_range CHECK `risk score` BETWEEN 0 AND 100,
//     CONSTRAINT region_len ASSUME length(region) <= 4, CONSTRAINT id_positive CHECK id > 0) ENGINE = MergeTree ORDER BY (region, id)
//   CREATE USER r8_cols IDENTIFIED WITH no_password
//   GRANT SELECT(id, region, tier) ON r8.accounts TO r8_cols
//   GRANT SELECT ON system.dictionaries TO r8_cols
//
// That a pull which reads every column drops nothing is held on the engine by
// test/catalog.test.ts (the constraints of E6's corpus are the rows of the
// system table) and by the committed snapshots.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { STATEMENTS, constraintsOf, shownConstraints, snapshotOf, type Pulled, type Row } from "../src/pull.ts";

const column = (name: string, ordinal: number, type: string, key: boolean): Row => ({
  database: "r8", table: "accounts", name, ordinal: String(ordinal), type, comment: "", default_kind: "", sorting: key ? "1" : "0", primary: key ? "1" : "0", partition: "0", sampling: "0", compressed: "0",
});

/** `create_table_query` of r8.accounts, as 26.8.47.5 gave it to `r8_cols` and as both servers give it to an identity that reads the table. */
const DEFINITION =
  "CREATE TABLE r8.accounts (`id` UInt64, `region` LowCardinality(String), `tier` String, `balance` Decimal(18, 2), `risk score` UInt8, " +
  "CONSTRAINT region_known CHECK region IN ('EU', 'US', 'APAC'), CONSTRAINT balance_floor CHECK balance >= 0, CONSTRAINT tier_by_balance CHECK (tier != 'gold') OR (balance >= 1000), " +
  "CONSTRAINT risk_range CHECK (`risk score` >= 0) AND (`risk score` <= 100), CONSTRAINT region_len ASSUME length(region) <= 4, CONSTRAINT id_positive CHECK id > 0) " +
  "ENGINE = MergeTree ORDER BY (region, id) SETTINGS index_granularity = 8192";

/** What `system.columns` listed for `r8_cols`, on both servers: the three columns of the grant. */
const GRANTED = [column("id", 1, "UInt64", true), column("region", 2, "LowCardinality(String)", true), column("tier", 3, "String", false)];
const ALL = [...GRANTED, column("balance", 4, "Decimal(18, 2)", false), column("risk score", 5, "UInt8", false)];
const tableRow = (keys: string, definition: string): Row => ({
  database: "r8", name: "accounts", engine: "MergeTree", comment: "", sorting_key: keys, primary_key: keys, partition_key: "", sampling_key: "", rows: "0", bytes: "0", definition,
});
const pulled = (serverVersion: string, table: Row, columns: readonly Row[]): Pulled => ({ serverVersion, pulledAt: "2026-11-26T12:00:00Z", tables: [table], columns, dictionaries: [], stats: false });

/** 26.8.47.5 to a column-grant identity: the whole definition and the keys, and only the granted columns. */
const ON_26_8 = pulled("26.8.47.5", tableRow("region, id", DEFINITION), GRANTED);
/** 26.11.2.4 to the same identity: an empty definition and empty keys, and only the granted columns. */
const ON_26_11 = pulled("26.11.2.4", tableRow("", ""), GRANTED);
/** Either server to an identity that reads the table. */
const WHOLE = pulled("26.8.47.5", tableRow("region, id", DEFINITION), ALL);

const names = (list: readonly { readonly name: string }[]): string[] => list.map((one) => one.name);
const declared = (snapshot: ReturnType<typeof snapshotOf>): Record<string, unknown> => Object.fromEntries(snapshot.tables[0]!.columns.filter((c) => Object.keys(c.domain).length).map((c) => [c.name, c.domain]));

test("what 26.8 gives an identity granted three of five columns: the whole definition arrives, and the snapshot holds no constraint and no domain that names a column it cannot read", () => {
  const snapshot = snapshotOf(ON_26_8);
  const table = snapshot.tables[0]!;
  assert.deepEqual(names(table.columns), ["id", "region", "tier"]);
  // balance_floor and risk_range are on hidden columns. tier_by_balance is on a readable one and a hidden one, and says something of both.
  assert.deepEqual(table.constraints, [
    { name: "region_known", kind: "check", expression: "region IN ('EU', 'US', 'APAC')", recognised: true },
    { name: "region_len", kind: "assume", expression: "length(region) <= 4", recognised: false },
    { name: "id_positive", kind: "check", expression: "id > 0", recognised: true },
  ]);
  assert.deepEqual(declared(snapshot), {
    id: { range: { standing: "declared", min: "1" } },
    region: { list: { standing: "declared", sources: ["constraint"], values: [{ value: "EU" }, { value: "US" }, { value: "APAC" }] } },
  });
  // Nothing of the two hidden columns is anywhere in what is written: not a name, not a bound.
  const text = JSON.stringify(snapshot);
  for (const hidden of ["balance", "risk", "gold", "1000", "100"]) assert.equal(text.includes(hidden), false, hidden);
});

test("what 26.11 gives the same identity: an empty definition, which is no constraints and no failure", () => {
  const snapshot = snapshotOf(ON_26_11);
  const table = snapshot.tables[0]!;
  assert.deepEqual(names(table.columns), ["id", "region", "tier"]);
  assert.deepEqual(table.constraints, []);
  assert.deepEqual(declared(snapshot), {});
  assert.deepEqual([table.sortingKey, table.primaryKey], [[], []]);
  // The model is the same three columns on both servers, so one catalogVersion.
  assert.equal(snapshot.catalogVersion, snapshotOf(ON_26_8).catalogVersion);
});

test("an identity that reads every column is shown every constraint, in the order declared, and every domain", () => {
  const snapshot = snapshotOf(WHOLE);
  assert.deepEqual(names(snapshot.tables[0]!.constraints), ["region_known", "balance_floor", "tier_by_balance", "risk_range", "region_len", "id_positive"]);
  assert.deepEqual(Object.keys(declared(snapshot)), ["id", "region", "balance", "risk score"]);
  assert.deepEqual(shownConstraints(DEFINITION, new Set(names(ALL as never))), constraintsOf(DEFINITION));
});

test("hiding each column in turn drops exactly the constraints that name it", () => {
  const mentions: Readonly<Record<string, readonly string[]>> = {
    id: ["id_positive"],
    region: ["region_known", "region_len"],
    tier: ["tier_by_balance"],
    balance: ["balance_floor", "tier_by_balance"],
    "risk score": ["risk_range"],
  };
  const every = names(constraintsOf(DEFINITION));
  for (const [hidden, dropped] of Object.entries(mentions)) {
    const readable = new Set(Object.keys(mentions).filter((name) => name !== hidden));
    assert.deepEqual(names(shownConstraints(DEFINITION, readable)), every.filter((name) => !dropped.includes(name)), hidden);
  }
  // No column readable: every constraint names one, so none is shown.
  assert.deepEqual(shownConstraints(DEFINITION, new Set()), []);
});

test("a name counts wherever it stands in the expression, and only where it is a name", () => {
  const shown = (columns: string, constraints: string, readable: readonly string[]): string[] =>
    names(shownConstraints(`CREATE TABLE d.t (${columns}, ${constraints}) ENGINE = MergeTree ORDER BY tuple()`, new Set(readable)));
  const columns = "`a` UInt8, `b` String, `odd name` String, `point` Tuple(x Float64, y Float64), `n.f` Array(UInt8), `B` String";
  // Inside a call, quoted, in a lambda, as the head of a path, and as a Nested field the server lists by its dotted name.
  assert.deepEqual(shown(columns, "CONSTRAINT c1 CHECK length(b) < 9, CONSTRAINT c2 CHECK a > 0", ["a"]), ["c2"]);
  assert.deepEqual(shown(columns, "CONSTRAINT c1 CHECK `odd name` != '', CONSTRAINT c2 CHECK a > 0", ["a", "b"]), ["c2"]);
  assert.deepEqual(shown(columns, "CONSTRAINT c1 CHECK point.x >= 0, CONSTRAINT c2 CHECK a > 0", ["a"]), ["c2"]);
  assert.deepEqual(shown(columns, "CONSTRAINT c1 CHECK arrayAll(v -> v < 5, n.f), CONSTRAINT c2 CHECK arrayAll(v -> v < 5, `n.f`), CONSTRAINT c3 CHECK a > 0", ["a"]), ["c3"]);
  assert.deepEqual(shown(columns, "CONSTRAINT c1 CHECK (a > 0) AND ((a < 9) OR (b = 'x'))", ["a"]), []);
  // A string that spells a hidden column's name is a value, a longer name is another name, and names differ by case.
  assert.deepEqual(shown(columns, "CONSTRAINT c1 CHECK a != 'b', CONSTRAINT c2 CHECK B != 'b', CONSTRAINT c3 CHECK bb(a) = 1", ["a", "B"]), ["c1", "c2", "c3"]);
  // A function, a lambda's own name and a type are no column of the table, so they hide nothing.
  assert.deepEqual(shown(columns, "CONSTRAINT c1 CHECK CAST(a, 'UInt16') < toUInt16(300), CONSTRAINT c2 ASSUME arrayExists(q -> q = a, [1, 2])", ["a"]), ["c1", "c2"]);
  // An index and a projection are named in the column list and are not columns: neither is taken for a hidden one.
  assert.deepEqual(shown("`a` UInt8, INDEX b a TYPE minmax GRANULARITY 1, PROJECTION p (SELECT a ORDER BY a)", "CONSTRAINT c1 CHECK a > 0, CONSTRAINT c2 CHECK b > 0", ["a"]), ["c1", "c2"]);
});

test("a definition the server withholds is no constraints, and one that cannot be read to the end is still refused", () => {
  assert.deepEqual(shownConstraints("", new Set(["a"])), []);
  assert.deepEqual(shownConstraints(null, new Set(["a"])), []);
  assert.deepEqual(shownConstraints(undefined, new Set(["a"])), []);
  assert.throws(() => shownConstraints("CREATE TABLE d.t (`a` UInt8, CONSTRAINT c CHECK (a > 0", new Set(["a"])));
  assert.throws(() => shownConstraints("SELECT 1", new Set(["a"])));
});

test("constraints are read from the table definition and from nowhere else: no statement of the pull, and no code in src/ or in tools/pull.ts, names the system table of constraints", () => {
  for (const statement of Object.values(STATEMENTS)) assert.equal(/system\.constraints/i.test(statement), false);
  assert.match(STATEMENTS.tables, /create_table_query AS definition/);
  const src = readdirSync(new URL("../src/", import.meta.url)).filter((name) => name.endsWith(".ts")).map((name) => `../src/${name}`);
  assert.ok(src.includes("../src/pull.ts"));
  for (const file of [...src, "../tools/pull.ts"]) {
    const code = readFileSync(new URL(file, import.meta.url), "utf8").split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
    assert.equal(/system\.constraints/i.test(code), false, file);
  }
});
