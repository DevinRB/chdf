// Catalog pull visibility and DDL parsing tests (spec §4.1, §4.2; decision 0030, rulings 8a-8c):
// constraints are kept only when all referenced columns are readable by the pulling user,
// and withheld table definitions produce no constraints.
//
// Embedded chdb does not support CREATE USER, so these tests replay rows captured on 2026-11-26
// from ClickHouse 26.8.47.5 and 26.11.2.4 for a column-grant user `r8_cols` after:
//
//   CREATE TABLE r8.accounts (id UInt64, region LowCardinality(String), tier String, balance Decimal(18, 2), `risk score` UInt8,
//     CONSTRAINT region_known CHECK region IN ('EU', 'US', 'APAC'), CONSTRAINT balance_floor CHECK balance >= 0,
//     CONSTRAINT tier_by_balance CHECK (tier != 'gold') OR (balance >= 1000), CONSTRAINT risk_range CHECK `risk score` BETWEEN 0 AND 100,
//     CONSTRAINT region_len ASSUME length(region) <= 4, CONSTRAINT id_positive CHECK id > 0) ENGINE = MergeTree ORDER BY (region, id)
//   CREATE USER r8_cols IDENTIFIED WITH no_password
//   GRANT SELECT(id, region, tier) ON r8.accounts TO r8_cols
//
// Dictionaries are now parsed directly from CREATE DICTIONARY DDL (decision 0033), so no grant on
// system.dictionaries is required. Full-access constraint extraction is verified live in test/catalog.test.ts.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { ChdfError, catalog } from "../src/index.ts";
import { FUNCTIONS_WITH_SIGNATURE_SQL, STATEMENTS, constraintsOf, dictionaryOf, diffCatalogs, domainOf, formatCatalogDiff, fromDdl, mergeSnapshots, moduleOf, projectionsOf, recognise, sameSnapshotContent, shownConstraints, shownProjections, shownSkipIndexes, skipIndexesOf, snapshotOf, typesDirOf, typesOf, viewMetaOf, type Pulled, type Row } from "../src/pull.ts";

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
const pulled = (serverVersion: string, table: Row, columns: readonly Row[]): Pulled => ({ serverVersion, pulledAt: "2026-11-26T12:00:00Z", tables: [table], columns, stats: false });

/** 26.8.47.5 to a column-grant identity: the whole definition and the keys, and only the granted columns. */
const ON_26_8 = pulled("26.8.47.5", tableRow("region, id", DEFINITION), GRANTED);
/** 26.11.2.4 to the same identity: an empty definition and empty keys, and only the granted columns. */
const ON_26_11 = pulled("26.11.2.4", tableRow("", ""), GRANTED);
/** Either server to an identity that reads the table. */
const WHOLE = pulled("26.8.47.5", tableRow("region, id", DEFINITION), ALL);

const names = (list: readonly { readonly name: string }[]): string[] => list.map((one) => one.name);
const declared = (snapshot: ReturnType<typeof snapshotOf>): Record<string, unknown> => Object.fromEntries(snapshot.tables[0]!.columns.filter((c) => Object.keys(c.domain).length).map((c) => [c.name, c.domain]));

test("ClickHouse 26.8 partial column grant: snapshot omits constraints and domains referencing unreadable columns", () => {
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

test("ClickHouse 26.11 partial column grant: withheld table definition yields empty constraints without error", () => {
  const snapshot = snapshotOf(ON_26_11);
  const table = snapshot.tables[0]!;
  assert.deepEqual(names(table.columns), ["id", "region", "tier"]);
  assert.deepEqual(table.constraints, []);
  assert.deepEqual(declared(snapshot), {});
  assert.deepEqual([table.sortingKey, table.primaryKey], [[], []]);
  // The model is the same three columns on both servers, so one catalogVersion.
  assert.equal(snapshot.catalogVersion, snapshotOf(ON_26_8).catalogVersion);
});

test("full table grant preserves all declared constraints in order and all column domains", () => {
  const snapshot = snapshotOf(WHOLE);
  assert.deepEqual(names(snapshot.tables[0]!.constraints), ["region_known", "balance_floor", "tier_by_balance", "risk_range", "region_len", "id_positive"]);
  assert.deepEqual(Object.keys(declared(snapshot)), ["id", "region", "balance", "risk score"]);
  assert.deepEqual(shownConstraints(DEFINITION, new Set(names(ALL as never))), constraintsOf(DEFINITION));
});

test("hiding any column drops exactly the constraints that reference it", () => {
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

test("constraint column filtering tracks identifier references while ignoring literals, functions, and lambda parameters", () => {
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

test("empty or missing definitions return no constraints while malformed DDL throws", () => {
  assert.deepEqual(shownConstraints("", new Set(["a"])), []);
  assert.deepEqual(shownConstraints(null, new Set(["a"])), []);
  assert.deepEqual(shownConstraints(undefined, new Set(["a"])), []);
  assert.throws(() => shownConstraints("CREATE TABLE d.t (`a` UInt8, CONSTRAINT c CHECK (a > 0", new Set(["a"])));
  assert.throws(() => shownConstraints("SELECT 1", new Set(["a"])));
});

test("pull parses constraints strictly from CREATE TABLE DDL and never queries system.constraints", () => {
  for (const statement of Object.values(STATEMENTS)) assert.equal(/system\.constraints/i.test(statement), false);
  assert.match(STATEMENTS.tables, /create_table_query AS definition/);
  const src = readdirSync(new URL("../src/", import.meta.url)).filter((name) => name.endsWith(".ts")).map((name) => `../src/${name}`);
  assert.ok(src.includes("../src/pull.ts"));
  for (const file of [...src, "../tools/pull.ts"]) {
    const code = readFileSync(new URL(file, import.meta.url), "utf8").split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
    assert.equal(/system\.constraints/i.test(code), false, file);
  }
});

// ---- dictionaries, and tables with no column (decision 0033) ---------------------------------------

/** A row of the first statement, as the embedded engine gives one for a dictionary. */
const dictionaryRow = (name: string, definition: string, comment = ""): Row => ({
  database: "d", name, engine: "Dictionary", comment, sorting_key: "", primary_key: "", partition_key: "", sampling_key: "", rows: null, bytes: null, definition,
});
/**
 * What `create_table_query` holds on 26.11 (the embedded engine) for the two dictionaries of experiment E12, and what
 * `system.columns` lists for them: the flat one's key is `UInt64` there, and `UInt8` in its definition.
 */
const FLAT = "CREATE DICTIONARY d.venue_names (`id` UInt8, `name` String) PRIMARY KEY id SOURCE(CLICKHOUSE(DATABASE 'd' TABLE 'venues')) LIFETIME(MIN 0 MAX 0) LAYOUT(FLAT()) COMMENT 'Names of venues'";
const COMPLEX = "CREATE DICTIONARY d.rates (`base` String, `quote` String, `rate` Float64) PRIMARY KEY base, quote SOURCE(CLICKHOUSE(DATABASE 'd' TABLE 'pairs')) LIFETIME(MIN 0 MAX 0) LAYOUT(COMPLEX_KEY_HASHED())";
const listed = (table: string, list: readonly (readonly [string, string])[]): Row[] =>
  list.map(([name, type], i) => ({ database: "d", table, name, ordinal: String(i + 1), type, comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" }));
const VENUES = { database: "d", name: "venues", engine: "MergeTree", comment: "", sorting_key: "id", primary_key: "id", partition_key: "", sampling_key: "", rows: "0", bytes: "0", definition: "CREATE TABLE d.venues (`id` UInt8, `name` String) ENGINE = MergeTree ORDER BY id" };

test("dictionaries are parsed from CREATE DICTIONARY DDL using declared column types, PRIMARY KEY, and comments", () => {
  const snapshot = snapshotOf({
    serverVersion: "26.11.1.1",
    pulledAt: "2026-11-27T12:00:00Z",
    tables: [dictionaryRow("rates", COMPLEX), VENUES, dictionaryRow("venue_names", FLAT, "Names of venues")],
    columns: [...listed("rates", [["base", "String"], ["quote", "String"], ["rate", "Float64"]]), ...listed("venue_names", [["id", "UInt64"], ["name", "String"]]), ...listed("venues", [["id", "UInt8"], ["name", "String"]])],
  });
  // A dictionary is not a table, although the server lists it as one and gives it columns.
  assert.deepEqual(snapshot.tables.map((table) => table.table), ["venues"]);
  assert.deepEqual(snapshot.dictionaries, [
    { database: "d", name: "rates", keys: [["base", "String"], ["quote", "String"]], attributes: [["rate", "Float64"]], layout: "COMPLEX_KEY_HASHED" },
    // UInt8, as declared, where system.columns and system.dictionaries say UInt64. No element count: it is a statistic, and not read.
    { database: "d", name: "venue_names", keys: [["id", "UInt8"]], attributes: [["name", "String"]], layout: "FLAT", comment: "Names of venues" },
  ]);
  catalog(snapshot);
});

test("dictionary DDL parser handles defaults, attribute flags, parameterized types, parenthesized keys, and quoted identifiers", () => {
  assert.deepEqual(
    dictionaryOf(
      "CREATE DICTIONARY `my db`.`odd, name` (`id` UInt64, `parent` UInt64 DEFAULT 0 HIERARCHICAL, `when` DateTime64(3, 'UTC') EXPRESSION now64(3), `price` Decimal(18, 2) DEFAULT 1.5, `odd name` Nullable(String) INJECTIVE) " +
        "PRIMARY KEY (`id`) SOURCE(CLICKHOUSE(QUERY 'SELECT 1 PRIMARY KEY')) LIFETIME(MIN 0 MAX 0) LAYOUT(HASHED()) SETTINGS(format_csv_allow_single_quotes = 0) COMMENT 'it''s (here)'",
    ),
    { keys: [["id", "UInt64"]], attributes: [["parent", "UInt64"], ["when", "DateTime64(3, 'UTC')"], ["price", "Decimal(18, 2)"], ["odd name", "Nullable(String)"]], layout: "HASHED" },
  );
  // The keys in the order PRIMARY KEY gives them, wherever they stand in the column list.
  assert.deepEqual(dictionaryOf("CREATE DICTIONARY d.r (`v` Float64, `b` String, `a` String) PRIMARY KEY a, b SOURCE(NULL()) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(0)"), {
    keys: [["a", "String"], ["b", "String"]],
    attributes: [["v", "Float64"]],
    layout: "COMPLEX_KEY_HASHED",
  });
});

test("withheld dictionary definitions and ENGINE=Dictionary tables are skipped while malformed dictionary DDL throws", () => {
  const rows = (definition: string, engine = "Dictionary"): Pulled => ({ serverVersion: "26.11.1.1", pulledAt: "2026-11-27T12:00:00Z", tables: [{ ...dictionaryRow("x", definition), engine }], columns: listed("x", [["id", "UInt64"], ["name", "String"]]) });
  // An empty definition (decision 0030: 26.11 gives one to an identity with a grant on some columns) says nothing.
  assert.deepEqual([snapshotOf(rows("")).tables, snapshotOf(rows("")).dictionaries], [[], []]);
  // `ENGINE = Dictionary(...)` is a table that reads a dictionary. It was left out with the dictionaries before, and still is.
  const over = snapshotOf(rows("CREATE TABLE d.x (`id` UInt64, `name` String) ENGINE = Dictionary('d.venue_names')"));
  assert.deepEqual([over.tables, over.dictionaries], [[], []]);
  for (const broken of [
    "CREATE DICTIONARY d.x (`id` UInt64, `name` String) PRIMARY KEY id SOURCE(NULL()",
    "CREATE DICTIONARY d.x (`id` UInt64, `name` String) SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
    "CREATE DICTIONARY d.x (`id` UInt64, `name` String) PRIMARY KEY other SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
    "CREATE DICTIONARY d.x (`id` UInt64, `name`) PRIMARY KEY id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
    "CREATE DICTIONARY d.x (`id` UInt64, `id` String) PRIMARY KEY id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
    "CREATE DICTIONARY d.x PRIMARY KEY id SOURCE(NULL())",
    "SELECT 1",
    // As the server prints it, or not at all: PRIMARY KEY right after the columns, a list of names, then a clause.
    "CREATE DICTIONARY d.x (`id` UInt64, `name` String) LAYOUT(FLAT()) PRIMARY KEY id SOURCE(NULL()) LIFETIME(0)",
    "CREATE DICTIONARY d.x (`id` UInt64, `name` String) PRIMARY KEY id, SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
    "CREATE DICTIONARY d.x (`id` UInt64, `name` String) PRIMARY KEY (id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
    "CREATE DICTIONARY d.x (`id` UInt64, `name` String) PRIMARY KEY id FOO SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
    "CREATE DICTIONARY d.x (`id` UInt64, `name` String) PRIMARY KEY id, id SOURCE(NULL()) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(0)",
    "CREATE DICTIONARY d.x (`id` UInt64, `s` Date, `name` String) PRIMARY KEY id SOURCE(NULL()) LAYOUT(RANGE_HASHED()) LIFETIME(0) RANGE(MIN s MAX other)",
    "CREATE DICTIONARY d.x (`id` UInt64, `s` Date, `name` String) PRIMARY KEY id SOURCE(NULL()) LAYOUT(RANGE_HASHED()) LIFETIME(0) RANGE(s)",
    "CREATE DICTIONARY d.x (`id` UInt64, `name` DEFAULT 'a') PRIMARY KEY id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
    "CREATE DICTIONARY d.x (`id` UInt64, `name` String DEFAULT) PRIMARY KEY id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
  ]) {
    assert.throws(() => snapshotOf(rows(broken)), Error, broken);
  }
});

test("pull parses dictionaries strictly from DDL and never queries system.dictionaries", () => {
  assert.deepEqual(Object.keys(STATEMENTS), ["tables", "columns", "functions", "combinators"]);
  for (const statement of Object.values(STATEMENTS)) assert.equal(/system\.dictionaries/i.test(statement), false);
  // The first statement no longer leaves dictionaries out.
  assert.doesNotMatch(STATEMENTS.tables, /Dictionary/);
  const src = readdirSync(new URL("../src/", import.meta.url)).filter((name) => name.endsWith(".ts")).map((name) => `../src/${name}`);
  for (const file of [...src, "../tools/pull.ts"]) {
    const code = readFileSync(new URL(file, import.meta.url), "utf8").split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
    assert.equal(/system\.dictionaries/i.test(code), false, file);
  }
});

test("pull skips columnless tables (e.g. parameterized views) while catalog() rejects snapshots containing them", () => {
  // The Cloud catalog of experiment E12: `stackoverflow.search_stackoverflow`, a view whose definition takes a parameter,
  // listed by system.tables and given no row by system.columns (results/named.json). It stopped 324 tables from loading.
  const view = { ...VENUES, name: "search", engine: "View", sorting_key: "", primary_key: "", rows: null, bytes: null, definition: "CREATE VIEW d.search AS SELECT id, name FROM d.venues WHERE name = {text:String}" };
  const snapshot = snapshotOf({ serverVersion: "26.11.1.1102", pulledAt: "2026-11-27T12:00:00Z", tables: [view, VENUES], columns: listed("venues", [["id", "UInt8"], ["name", "String"]]) });
  assert.deepEqual(snapshot.tables.map((table) => table.table), ["venues"]);
  assert.equal(snapshot.catalogVersion, snapshotOf({ serverVersion: "", pulledAt: "2026-11-27T12:00:00Z", tables: [VENUES], columns: listed("venues", [["id", "UInt8"], ["name", "String"]]) }).catalogVersion);
  catalog(snapshot);
  const handed = { ...snapshot, tables: [...snapshot.tables, { ...snapshot.tables[0]!, table: "search", engine: "View", columns: [] }] };
  assert.throws(() => catalog(handed), /E-IR: Invalid catalog snapshot: table "search" has no columns/);
});

test("L8 [fixture]: dictionary DDL validates every column type against the type grammar and rejects unclassified trailing tokens", () => {
  const read = (columns: string): unknown => dictionaryOf(`CREATE DICTIONARY d.x (\`id\` UInt64, ${columns}) PRIMARY KEY id SOURCE(NULL()) LAYOUT(HASHED()) LIFETIME(0)`);
  // A type with brackets, quotes and commas inside, and an expression with them after it, as the server prints both.
  assert.deepEqual(read("`e` Enum8('a,b' = 1, ')' = 2) DEFAULT 'a,b' INJECTIVE, `t` DateTime64(3, 'UTC') EXPRESSION toDateTime64(concat('2026', '-01-01'), 3)"), {
    keys: [["id", "UInt64"]],
    attributes: [["e", "Enum8('a,b' = 1, ')' = 2)"], ["t", "DateTime64(3, 'UTC')"]],
    layout: "HASHED",
  });
  for (const columns of [
    // A word after the type that is no option: it was folded into the type before review.
    "`v` String FOO bar",
    "`v` String COMMENT 'c'",
    "`v` Array(String) (UInt8)",
    // Text the type grammar refuses never reaches a snapshot.
    "`v` Tuple(`a` UInt8)",
    "`v` String;",
    "`v` Map(String, {x:String})",
  ]) {
    assert.throws(() => read(columns), Error, columns);
  }
});

test("issue #123: sorting, primary, partition, and sampling keys never leak unreadable columns", () => {
  const def =
    "CREATE TABLE d.trades (`region` LowCardinality(String), `t` UInt64, `id` UInt64, `secret` String, `secret_ts` DateTime('UTC')) " +
    "ENGINE = MergeTree PARTITION BY toYYYYMM(secret_ts) ORDER BY (secret, id) PRIMARY KEY (secret, id) SAMPLE BY intHash32(secret)";
  const row = (overrides: Record<string, string | null> = {}): Record<string, string | null> => ({
    database: "d",
    name: "trades",
    engine: "MergeTree",
    comment: "",
    sorting_key: "secret, id",
    primary_key: "secret, id",
    partition_key: "toYYYYMM(secret_ts)",
    sampling_key: "intHash32(secret)",
    rows: "10",
    bytes: "100",
    definition: def,
    ...overrides,
  });
  const cols = listed("trades", [["region", "LowCardinality(String)"], ["t", "UInt64"], ["id", "UInt64"]]);

  // 1) Leading hidden column truncates sorting/primary keys completely; hidden partition/sampling keys are withheld.
  const s1 = snapshotOf({ serverVersion: "26.8.51.4", pulledAt: "2026-12-01T00:00:00Z", tables: [row()], columns: cols });
  assert.deepEqual(s1.tables[0]!.sortingKey, []);
  assert.deepEqual(s1.tables[0]!.primaryKey, []);
  assert.equal(s1.tables[0]!.partitionKey, undefined);
  assert.equal(s1.tables[0]!.samplingKey, undefined);

  // 2) Readable leading key + hidden expression key (toDate(secret_ts)) keeps only the readable prefix.
  const s2 = snapshotOf({
    serverVersion: "26.8.51.4",
    pulledAt: "2026-12-01T00:00:00Z",
    tables: [row({ sorting_key: "region, toDate(secret_ts), id", primary_key: "region, toDate(secret_ts)", partition_key: "region", sampling_key: "intHash32(id)" })],
    columns: cols,
  });
  assert.deepEqual(s2.tables[0]!.sortingKey, ["region"]);
  assert.deepEqual(s2.tables[0]!.primaryKey, ["region"]);
  assert.equal(s2.tables[0]!.partitionKey, "region");
  assert.equal(s2.tables[0]!.samplingKey, "intHash32(id)");

  // 3) Complex arithmetic key expressions like `t - (t % 60000)` keep readable prefix and drop hidden trailing entry.
  const s3 = snapshotOf({
    serverVersion: "26.8.51.4",
    pulledAt: "2026-12-01T00:00:00Z",
    tables: [row({ sorting_key: "t - (t % 60000), secret", primary_key: "t - (t % 60000)" })],
    columns: cols,
  });
  assert.deepEqual(s3.tables[0]!.sortingKey, ["t - (t % 60000)"]);
  assert.deepEqual(s3.tables[0]!.primaryKey, ["t - (t % 60000)"]);

  // 4) Defense-in-depth when definition is withheld (e.g. 26.11): keys still filter against readable columns.
  const s4 = snapshotOf({
    serverVersion: "26.11.6.4",
    pulledAt: "2026-12-01T00:00:00Z",
    tables: [row({ definition: "", sorting_key: "region, toDate(secret_ts)", primary_key: "secret, id", partition_key: "toYYYYMM(secret_ts)", sampling_key: "intHash32(id)" })],
    columns: cols,
  });
  assert.deepEqual(s4.tables[0]!.sortingKey, ["region"]);
  assert.deepEqual(s4.tables[0]!.primaryKey, []);
  assert.equal(s4.tables[0]!.partitionKey, undefined);
  assert.equal(s4.tables[0]!.samplingKey, "intHash32(id)");
});

test("R1, §8.5 [fixture]: model inference derives eventTime, entityKeys and additive measures from sortingKey, partitionKey and engines, and infers nothing when ambiguous (decisions/0092)", () => {
  const mk = (
    name: string,
    engine: string,
    sortingKey: string,
    partitionKey: string,
    cols: readonly (readonly [string, string, boolean?])[],
    definition = "",
  ) => {
    const colRows: Row[] = cols.map(([c, type, inKey], i) => ({
      database: "r1",
      table: name,
      name: c,
      ordinal: String(i + 1),
      type,
      comment: "",
      default_kind: "",
      sorting: inKey ? "1" : "0",
      primary: inKey ? "1" : "0",
      partition: "0",
      sampling: "0",
      compressed: "0",
    }));
    const tbl: Row = { database: "r1", name, engine, comment: "", sorting_key: sortingKey, primary_key: sortingKey, partition_key: partitionKey, sampling_key: "", rows: "0", bytes: "0", definition };
    return snapshotOf({ serverVersion: "26.11.6.4", pulledAt: "2026-12-01T00:00:00Z", tables: [tbl], columns: colRows, stats: false }).tables[0]!;
  };

  // 1) Bare sortingKey: (sym, ts) -> eventTime=ts, entityKeys=[sym], dimension=[sym].
  const t1 = mk("quotes", "MergeTree", "sym, ts", "", [["sym", "LowCardinality(String)", true], ["ts", "DateTime64(3, 'UTC')", true], ["px", "Float64"]]);
  assert.deepEqual(t1.roles.inferred, { entityKeys: ["sym"], eventTime: "ts", dimensions: [["sym", {}]] });

  // 2) Expression sortingKey (OTel pattern): (service, toUnixTimestamp(ts), ts, trace_id) -> deduplicated eventTime=ts, entityKeys=[service].
  const t2 = mk("spans", "MergeTree", "service, toUnixTimestamp(ts), ts, trace_id", "toDate(ts)", [
    ["service", "LowCardinality(String)", true],
    ["ts", "DateTime64(9, 'UTC')", true],
    ["trace_id", "String", true],
  ]);
  assert.deepEqual(t2.roles.inferred, { entityKeys: ["service"], eventTime: "ts", dimensions: [["service", {}]] });

  // 3) Ambiguous sortingKey (system.*_log pattern: event_date + event_time) -> infers neither eventTime nor entityKeys.
  const t3 = mk("query_log", "MergeTree", "metric, event_date, event_time", "toYYYYMM(event_date)", [
    ["metric", "LowCardinality(String)", true],
    ["event_date", "Date", true],
    ["event_time", "DateTime('UTC')", true],
  ]);
  assert.deepEqual(t3.roles.inferred, { dimensions: [["metric", {}]] });

  // 4) Partition-key fallback when sortingKey has no temporal column -> eventTime only, no entityKeys.
  const t4 = mk("events", "MergeTree", "id", "toYYYYMM(created_at)", [["id", "UInt64", true], ["created_at", "DateTime('UTC')"]]);
  assert.deepEqual(t4.roles.inferred, { eventTime: "created_at" });

  // 5) Non-bare expression preceding eventTime -> eventTime inferred, entityKeys NOT inferred.
  const t5 = mk("hashed", "MergeTree", "intHash32(uid), ts", "", [["uid", "UInt64", true], ["ts", "DateTime('UTC')", true]]);
  assert.deepEqual(t5.roles.inferred, { eventTime: "ts" });

  // 6) eventTime first in sortingKey -> no empty entityKeys.
  const t6 = mk("time_first", "MergeTree", "ts, sym", "", [["ts", "DateTime('UTC')", true], ["sym", "String", true]]);
  assert.deepEqual(t6.roles.inferred, { eventTime: "ts" });

  // 7) SummingMergeTree with explicit column list -> only listed columns are additive measures.
  const t7 = mk(
    "roll_explicit",
    "SummingMergeTree",
    "service, bucket",
    "",
    [["service", "LowCardinality(String)", true], ["bucket", "DateTime('UTC')", true], ["bytes", "UInt64"], ["reqs", "UInt64"], ["lat_ms", "Float64"]],
    "CREATE TABLE r1.roll_explicit (service LowCardinality(String), bucket DateTime('UTC'), bytes UInt64, reqs UInt64, lat_ms Float64) ENGINE = SummingMergeTree((bytes, reqs)) ORDER BY (service, bucket)",
  );
  assert.deepEqual(t7.roles.inferred, {
    entityKeys: ["service"],
    eventTime: "bucket",
    measures: [["bytes", { kind: "additive" }], ["reqs", { kind: "additive" }]],
    dimensions: [["service", {}]],
  });

  // 8) SummingMergeTree with no column list -> all non-key numeric columns (excluding Bool, Enum, String, Date/DateTime).
  const t8 = mk(
    "roll_implicit",
    "ReplicatedSummingMergeTree",
    "service, bucket",
    "",
    [
      ["service", "LowCardinality(String)", true],
      ["bucket", "DateTime('UTC')", true],
      ["bytes", "UInt64"],
      ["cost", "Decimal(18, 4)"],
      ["ok", "Bool"],
      ["status", "Enum8('ok' = 1, 'err' = 2)"],
      ["note", "String"],
    ],
    "CREATE TABLE r1.roll_implicit (service LowCardinality(String), bucket DateTime('UTC'), bytes UInt64, cost Decimal(18, 4), ok Bool, status Enum8('ok' = 1, 'err' = 2), note String) ENGINE = ReplicatedSummingMergeTree('/ch/t', 'r1') ORDER BY (service, bucket)",
  );
  assert.deepEqual(t8.roles.inferred, {
    entityKeys: ["service"],
    eventTime: "bucket",
    measures: [["bytes", { kind: "additive" }], ["cost", { kind: "additive" }]],
    dimensions: [["service", {}], ["ok", {}], ["status", {}]],
  });

  // 9) SimpleAggregateFunction(sum, T) on AggregatingMergeTree -> additive measure; max and AggregateFunction(uniq) ignored.
  const t9 = mk("agg_rollup", "AggregatingMergeTree", "service, bucket", "", [
    ["service", "LowCardinality(String)", true],
    ["bucket", "DateTime('UTC')", true],
    ["total_bytes", "SimpleAggregateFunction(sum, UInt64)"],
    ["max_ms", "SimpleAggregateFunction(max, Float64)"],
    ["last_note", "SimpleAggregateFunction(anyLast, Nullable(String))"],
    ["last_tag", "SimpleAggregateFunction(anyLast, LowCardinality(String))"],
    ["u", "AggregateFunction(uniq, UInt64)"],
  ]);
  assert.deepEqual(t9.roles.inferred, {
    entityKeys: ["service"],
    eventTime: "bucket",
    measures: [["total_bytes", { kind: "additive" }]],
    dimensions: [["service", {}], ["last_tag", {}]],
  });
  // #131 (decision 0110): SimpleAggregateFunction(f, T) models as simpleAggregateFunction wrapper preserving typeText; AggregateFunction stays opaque.
  assert.deepEqual(t9.columns.find((c) => c.name === "total_bytes")!.dtype, { kind: "simpleAggregateFunction", fn: "sum", inner: { kind: "int", bits: 64, signed: false } });
  assert.equal(t9.columns.find((c) => c.name === "total_bytes")!.typeText, "SimpleAggregateFunction(sum, UInt64)");
  assert.deepEqual(t9.columns.find((c) => c.name === "last_note")!.dtype, { kind: "simpleAggregateFunction", fn: "anyLast", inner: { kind: "nullable", inner: { kind: "string" } } });
  assert.deepEqual(t9.columns.find((c) => c.name === "u")!.dtype, { kind: "opaque", text: "AggregateFunction(uniq, UInt64)" });
  const snap9 = snapshotOf({
    serverVersion: "26.11.0",
    pulledAt: "2026-12-04T00:00:00Z",
    tables: [{ database: "m", name: "agg_rollup", engine: "AggregatingMergeTree", sorting_key: "service, bucket", primary_key: "service, bucket", partition_key: "", sampling_key: "", total_rows: "0", total_bytes: "0", comment: "", create_table_query: "" }],
    columns: [
      { database: "m", table: "agg_rollup", name: "service", position: "1", type: "LowCardinality(String)", comment: "", default_kind: "", is_in_sorting_key: "1", is_in_primary_key: "1", is_in_partition_key: "0", is_in_sampling_key: "0", data_compressed_bytes: "0" },
      { database: "m", table: "agg_rollup", name: "bucket", position: "2", type: "DateTime('UTC')", comment: "", default_kind: "", is_in_sorting_key: "1", is_in_primary_key: "1", is_in_partition_key: "0", is_in_sampling_key: "0", data_compressed_bytes: "0" },
      { database: "m", table: "agg_rollup", name: "total_bytes", position: "3", type: "SimpleAggregateFunction(sum, UInt64)", comment: "", default_kind: "", is_in_sorting_key: "0", is_in_primary_key: "0", is_in_partition_key: "0", is_in_sampling_key: "0", data_compressed_bytes: "0" },
      { database: "m", table: "agg_rollup", name: "max_ms", position: "4", type: "SimpleAggregateFunction(max, Float64)", comment: "", default_kind: "", is_in_sorting_key: "0", is_in_primary_key: "0", is_in_partition_key: "0", is_in_sampling_key: "0", data_compressed_bytes: "0" },
      { database: "m", table: "agg_rollup", name: "last_note", position: "5", type: "SimpleAggregateFunction(anyLast, Nullable(String))", comment: "", default_kind: "", is_in_sorting_key: "0", is_in_primary_key: "0", is_in_partition_key: "0", is_in_sampling_key: "0", data_compressed_bytes: "0" },
      { database: "m", table: "agg_rollup", name: "u", position: "6", type: "AggregateFunction(uniq, UInt64)", comment: "", default_kind: "", is_in_sorting_key: "0", is_in_primary_key: "0", is_in_partition_key: "0", is_in_sampling_key: "0", data_compressed_bytes: "0" },
    ],
  });
  const dts9 = typesOf(snap9, "M", "../src/index.ts");
  assert.match(dts9, /readonly total_bytes: ColType<TInt<64, false>, false>;/);
  assert.match(dts9, /readonly max_ms: ColType<TFloat, false>;/);
  assert.match(dts9, /readonly last_note: ColType<TStr, true>;/);
  assert.match(dts9, /readonly u: ColType<TOpaque, false>;/);
  const cat9 = catalog(snap9) as unknown as { db: { m: { agg_rollup: any } } };
  const f9 = cat9.db.m.agg_rollup;
  // Full T operators (sum, arithmetic, ordering, str.contains) work while info() keeps SimpleAggregateFunction(...) text.
  const q9 = f9.filter((r: any) => [r.total_bytes.gt(10), r.last_note.str.contains("ok")]).groupBy("service").agg((r: any) => ({ bytes: r.total_bytes.sum(), peak: r.max_ms.max(), scaled: r.total_bytes.add(1).sum() })).sql();
  assert.match(q9.sql, /ifNull\(sum\(_chdf_0\.`total_bytes`\), 0\) AS `bytes`/);
  assert.equal(f9.info().fields.find((f: any) => f.name === "total_bytes")!.typeText, "SimpleAggregateFunction(sum, UInt64)");
});

test("§4.1 [fixture]: projectionsOf() and skipIndexesOf() parse PROJECTION (ORDER BY, GROUP BY, WITH, WHERE) and INDEX clauses from DDL", () => {
  const ddl =
    "CREATE TABLE shop.orders (" +
    "`order_id` UInt64, `account_no` String, `region` LowCardinality(String), `placed_at` DateTime('UTC'), `amount` Float64, `type` String, `granularity` UInt32, " +
    "INDEX idx_amount amount TYPE minmax GRANULARITY 4, " +
    "INDEX idx_no_gran placed_at TYPE minmax, " +
    "INDEX idx_bloom account_no TYPE bloom_filter(0.01) GRANULARITY 1, " +
    "INDEX idx_type type TYPE set(100) GRANULARITY 2, " +
    "INDEX idx_gran granularity TYPE minmax GRANULARITY 1, " +
    "INDEX `idx ngram` lower(account_no) TYPE ngrambf_v1(3, 256, 2, 0) GRANULARITY 1, " +
    "PROJECTION by_account (SELECT * ORDER BY account_no), " +
    "PROJECTION by_region_paren (SELECT region, placed_at, amount ORDER BY (region, placed_at)), " +
    "PROJECTION by_region_bare (SELECT region, placed_at, amount WHERE amount > 0 ORDER BY toDate(placed_at), region), " +
    "PROJECTION agg_region (WITH toDate(placed_at) AS d SELECT region, d, sum(amount) GROUP BY region, d), " +
    "PROJECTION agg_only (SELECT count())" +
    ") ENGINE = MergeTree ORDER BY order_id";

  assert.deepEqual(projectionsOf(ddl), [
    { name: "by_account", orderBy: ["account_no"] },
    { name: "by_region_paren", orderBy: ["region", "placed_at"] },
    { name: "by_region_bare", orderBy: ["toDate(placed_at)", "region"] },
    { name: "agg_region", orderBy: [], groupBy: ["region", "d"] },
    { name: "agg_only", orderBy: [] },
  ]);

  assert.deepEqual(skipIndexesOf(ddl), [
    { name: "idx_amount", expression: "amount", type: "minmax", granularity: 4 },
    { name: "idx_no_gran", expression: "placed_at", type: "minmax" },
    { name: "idx_bloom", expression: "account_no", type: "bloom_filter(0.01)", granularity: 1 },
    { name: "idx_type", expression: "type", type: "set(100)", granularity: 2 },
    { name: "idx_gran", expression: "granularity", type: "minmax", granularity: 1 },
    { name: "idx ngram", expression: "lower(account_no)", type: "ngrambf_v1(3, 256, 2, 0)", granularity: 1 },
  ]);

  // Malformed PROJECTION or INDEX clauses throw rather than guessing.
  for (const broken of [
    "CREATE TABLE d.t (`a` UInt8, INDEX bad a) ENGINE = MergeTree ORDER BY a",
    "CREATE TABLE d.t (`a` UInt8, INDEX bad a TYPE minmax GRANULARITY 0) ENGINE = MergeTree ORDER BY a",
    "CREATE TABLE d.t (`a` UInt8, INDEX bad TYPE minmax) ENGINE = MergeTree ORDER BY a",
    "CREATE TABLE d.t (`a` UInt8, PROJECTION bad) ENGINE = MergeTree ORDER BY a",
    "CREATE TABLE d.t (`a` UInt8, PROJECTION bad (ORDER BY a)) ENGINE = MergeTree ORDER BY a",
    "CREATE TABLE d.t (`a` UInt8, PROJECTION bad (SELECT * ORDER BY)) ENGINE = MergeTree ORDER BY a",
    "CREATE TABLE d.t (`a` UInt8, PROJECTION bad (SELECT a GROUP BY)) ENGINE = MergeTree ORDER BY a",
  ]) {
    assert.throws(() => projectionsOf(broken), Error, broken);
  }
});

test("L14 [fixture]: hiddenChecker drops projections and skip indexes referencing unreadable columns and omits empty metadata (§4.1, §4.2)", () => {
  const ddl =
    "CREATE TABLE r8.orders (`order_id` UInt64, `account_no` String, `secret` String, `SELECT` UInt8, " +
    "INDEX idx_acc account_no TYPE bloom_filter(0.01) GRANULARITY 1, " +
    "INDEX idx_sec secret TYPE minmax GRANULARITY 1, " +
    "PROJECTION p_acc (SELECT * ORDER BY account_no), " +
    "PROJECTION p_where (SELECT order_id, account_no WHERE secret != '' ORDER BY account_no), " +
    "PROJECTION p_order_sec (SELECT * ORDER BY secret), " +
    "PROJECTION p_agg_sec (SELECT account_no, sum(length(secret)) GROUP BY account_no), " +
    "PROJECTION p_kw_col (SELECT order_id, `SELECT` ORDER BY order_id)" +
    ") ENGINE = MergeTree ORDER BY order_id";

  const readable = new Set(["order_id", "account_no"]);
  assert.deepEqual(shownProjections(ddl, readable), [{ name: "p_acc", orderBy: ["account_no"] }]);
  assert.deepEqual(shownSkipIndexes(ddl, readable), [{ name: "idx_acc", expression: "account_no", type: "bloom_filter(0.01)", granularity: 1 }]);
  assert.deepEqual(shownProjections("", readable), []);
  assert.deepEqual(shownSkipIndexes("", readable), []);

  const colRow = (name: string, ordinal: number, type: string, key = false, table = "orders"): Row => ({
    database: "r8", table, name, ordinal: String(ordinal), type, comment: "", default_kind: "",
    sorting: key ? "1" : "0", primary: key ? "1" : "0", partition: "0", sampling: "0", compressed: "0",
  });
  const snap = snapshotOf({
    serverVersion: "26.8.51.4",
    pulledAt: "2026-12-01T00:00:00Z",
    tables: [{ database: "r8", name: "orders", engine: "MergeTree", comment: "", sorting_key: "order_id", primary_key: "order_id", partition_key: "", sampling_key: "", rows: "50000", bytes: "100000", definition: ddl }],
    columns: [colRow("order_id", 1, "UInt64", true), colRow("account_no", 2, "String")],
    stats: true,
  });
  const tbl = snap.tables[0]!;
  assert.deepEqual(tbl.projections, [{ name: "p_acc", orderBy: ["account_no"] }]);
  assert.deepEqual(tbl.skipIndexes, [{ name: "idx_acc", expression: "account_no", type: "bloom_filter(0.01)", granularity: 1 }]);
  assert.equal(JSON.stringify(snap).includes("secret"), false);
  assert.equal(JSON.stringify(snap).includes("SELECT"), false);

  // Tables without projections/skipIndexes omit both optional fields so snapshot shape stays byte-identical.
  const plain = snapshotOf({
    serverVersion: "26.8.51.4",
    pulledAt: "2026-12-01T00:00:00Z",
    tables: [{ database: "r8", name: "plain", engine: "MergeTree", comment: "", sorting_key: "order_id", primary_key: "order_id", partition_key: "", sampling_key: "", rows: "0", bytes: "0", definition: "CREATE TABLE r8.plain (`order_id` UInt64) ENGINE = MergeTree ORDER BY order_id" }],
    columns: [colRow("order_id", 1, "UInt64", true, "plain")],
    stats: false,
  });
  assert.equal(plain.tables.length, 1);
  assert.equal("projections" in plain.tables[0]!, false);
  assert.equal("skipIndexes" in plain.tables[0]!, false);

  // typesOf({ docs: true }) surfaces projections and skip indexes in table JSDoc.
  const docs = typesOf(snap, "R8", "../src/index.ts", { docs: true });
  assert.match(docs, /Projections: p_acc \(ORDER BY account_no\)/);
  assert.match(docs, /Skip indexes: idx_acc \(account_no: bloom_filter\(0\.01\)\)/);

  // catalog() loads valid projection/skipIndex metadata and rejects malformed hostile entries with E-IR.
  catalog(snap);
  const badGran = JSON.parse(JSON.stringify(snap));
  badGran.tables[0].skipIndexes[0].granularity = 0;
  assert.throws(() => catalog(badGran), (e) => e instanceof ChdfError && e.code === "E-IR");
  const badProj = JSON.parse(JSON.stringify(snap));
  badProj.tables[0].projections[0].extra = true;
  assert.throws(() => catalog(badProj), (e) => e instanceof ChdfError && e.code === "E-IR");
});

let liveEngine: Engine | undefined;
const getEngine = (): Engine => (liveEngine ??= new Engine());

test("§4.1, §13 [fixture]: live ClickHouse pull extracts PROJECTION and INDEX metadata and suppresses A-KEY-FILTER when filtered", () => {
  const engine = getEngine();
  const dbName = "pull_proj_idx_test";
  engine.create(dbName);
  engine.exec(
    `CREATE TABLE ${dbName}.orders (` +
      `order_id UInt64, account_no String, region LowCardinality(String), amount Float64, notes String, ` +
      `PROJECTION by_account (SELECT * ORDER BY account_no), ` +
      `PROJECTION agg_region (SELECT region, count(), sum(amount) GROUP BY region), ` +
      `INDEX idx_amount amount TYPE minmax GRANULARITY 4, ` +
      `INDEX idx_notes_ngram notes TYPE ngrambf_v1(3, 256, 2, 0) GRANULARITY 1` +
      `) ENGINE = MergeTree ORDER BY order_id`,
  );
  engine.exec(`INSERT INTO ${dbName}.orders SELECT number, concat('acc_', toString(number % 50)), if(number % 2 = 0, 'US', 'EU'), toFloat64(number), concat('note_', toString(number)) FROM numbers(10000)`);

  const tables = engine.query(STATEMENTS.tables, { databases: [dbName] });
  const columns = engine.query(STATEMENTS.columns, { databases: [dbName] });
  const snap = snapshotOf({
    serverVersion: engine.version(),
    pulledAt: "2026-12-15T00:00:00Z",
    tables,
    columns,
    stats: true,
  });

  const tbl = snap.tables.find((t) => t.table === "orders")!;
  assert.deepEqual(tbl.projections, [
    { name: "by_account", orderBy: ["account_no"] },
    { name: "agg_region", orderBy: [], groupBy: ["region"] },
  ]);
  assert.deepEqual(tbl.skipIndexes, [
    { name: "idx_amount", expression: "amount", type: "minmax", granularity: 4 },
    { name: "idx_notes_ngram", expression: "notes", type: "ngrambf_v1(3, 256, 2, 0)", granularity: 1 },
  ]);

  const cat = catalog(snap) as unknown as { db: Record<string, Record<string, any>> };
  const orders = cat.db[dbName]!["orders"]!;
  const codes = (f: any): string[] => (f.advise() as { code: string }[]).map((a) => a.code);

  // Unfiltered scan emits A-KEY-FILTER and A-WIDE-STRING.
  assert.ok(codes(orders).includes("A-KEY-FILTER"));
  assert.ok(codes(orders).includes("A-WIDE-STRING"));

  // Projection leading ORDER BY column suppresses both A-KEY-FILTER and A-WIDE-STRING.
  assert.deepEqual(codes(orders.filter((r: any) => r.account_no.eq("acc_1"))).filter((c) => c === "A-KEY-FILTER" || c === "A-WIDE-STRING"), []);

  // Aggregate projection (GROUP BY region) does NOT suppress A-KEY-FILTER on non-aggregate scan.
  assert.ok(codes(orders.filter((r: any) => r.region.eq("US"))).includes("A-KEY-FILTER"));

  // Skip indexes (minmax on amount, ngrambf_v1 on notes) suppress A-KEY-FILTER for eligible predicates.
  assert.equal(codes(orders.filter((r: any) => r.amount.gt(5000))).includes("A-KEY-FILTER"), false);
  assert.equal(codes(orders.filter((r: any) => r.notes.str.contains("note_99"))).includes("A-KEY-FILTER"), false);

  // Unindexed non-key filter still emits A-KEY-FILTER.
  assert.ok(codes(orders.filter((r: any) => r.region.ne("EU"))).includes("A-KEY-FILTER"));
});

test("§4.1, §4.2, L10, L13 [fixture]: viewMetaOf parses View, MaterializedView, and RMV clauses while ignoring CTEs, ARRAY JOIN, EXTRACT, and withheld DDLs", () => {
  assert.equal(viewMetaOf("analytics", "", "View"), undefined);
  assert.equal(viewMetaOf("analytics", null, "MaterializedView"), undefined);
  assert.equal(viewMetaOf("analytics", "CREATE TABLE analytics.raw (id UInt64) ENGINE = MergeTree ORDER BY id", "MergeTree"), undefined);

  // Regular view resolving unqualified table against view's database + ignoring SQL SECURITY / COMMENT.
  const regular = viewMetaOf(
    "analytics",
    "CREATE VIEW analytics.v_orders (`id` UInt64, `venue_id` UInt32) SQL SECURITY INVOKER COMMENT 'active orders' AS SELECT o.id, o.venue_id FROM raw_orders AS o LEFT JOIN shared.venues v ON o.venue_id = v.id",
    "View",
  );
  assert.deepEqual(regular, {
    sources: [
      { database: "analytics", table: "raw_orders" },
      { database: "shared", table: "venues" },
    ],
  });

  // CTEs, scalar subquery, IN subquery, ARRAY JOIN / LEFT ARRAY JOIN, EXTRACT/TRIM FROM, UNION ALL, table function numbers(10).
  const complex = viewMetaOf(
    "dw",
    "CREATE VIEW dw.v_complex AS WITH base AS (SELECT id, tags, ts, note FROM raw.items), enriched AS (SELECT id FROM base) SELECT e.id, tag, EXTRACT(YEAR FROM ts) AS yr, TRIM(BOTH ' ' FROM note) AS clean, (SELECT max(wm) FROM meta.watermark) AS wm FROM enriched e LEFT ARRAY JOIN tags AS tag WHERE e.id IN (SELECT id FROM sec.blocked) UNION ALL SELECT number, '', 2026, '', 0 FROM numbers(10) UNION ALL SELECT id, '', 2026, '', 0 FROM raw.archive",
    "View",
  );
  assert.deepEqual(complex, {
    sources: [
      { database: "raw", table: "items" },
      { database: "meta", table: "watermark" },
      { database: "sec", table: "blocked" },
      { database: "raw", table: "archive" },
    ],
  });

  // Incremental MV with TO vs inner storage MV having TTL ... TO DISK after ENGINE (not a target!).
  assert.deepEqual(
    viewMetaOf("dw", "CREATE MATERIALIZED VIEW dw.mv_to TO dw.dst (`id` UInt64) AS SELECT id FROM dw.src", "MaterializedView"),
    { target: { database: "dw", table: "dst" }, sources: [{ database: "dw", table: "src" }] },
  );
  assert.deepEqual(
    viewMetaOf(
      "dw",
      "CREATE MATERIALIZED VIEW dw.mv_inner (`id` UInt64, `ts` Date) ENGINE = MergeTree ORDER BY id TTL ts + INTERVAL 30 DAY TO DISK 'cold' AS SELECT id, ts FROM dw.src",
      "MaterializedView",
    ),
    { sources: [{ database: "dw", table: "src" }] },
  );

  // Full RMV with EVERY, OFFSET, RANDOMIZE FOR, DEPENDS ON, SETTINGS, APPEND, TO, DEFINER, SQL SECURITY.
  assert.deepEqual(
    viewMetaOf(
      "dw",
      "CREATE MATERIALIZED VIEW dw.rmv_full REFRESH EVERY 1 HOUR OFFSET 15 MINUTE RANDOMIZE FOR 5 MINUTE DEPENDS ON dw.v1, ext.v2 SETTINGS refresh_retries = 3 APPEND TO dw.target_tbl (`id` UInt64) DEFINER = default SQL SECURITY DEFINER COMMENT 'rmv' AS SELECT * FROM dw.v1 -- inline comment",
      "MaterializedView",
    ),
    {
      target: { database: "dw", table: "target_tbl" },
      sources: [{ database: "dw", table: "v1" }],
      refresh: {
        mode: "every",
        interval: "1 HOUR",
        offset: "15 MINUTE",
        append: true,
        randomize: "5 MINUTE",
        dependsOn: [
          { database: "dw", table: "v1" },
          { database: "ext", table: "v2" },
        ],
      },
    },
  );

  // RMV with AFTER multi-unit canonical interval + lowercase plural input + EMPTY inner storage (no TO).
  assert.deepEqual(
    viewMetaOf("dw", "CREATE MATERIALIZED VIEW dw.rmv_after REFRESH AFTER 1 MINUTE 30 SECOND EMPTY ENGINE = MergeTree ORDER BY id AS SELECT id FROM raw.src", "MaterializedView"),
    {
      sources: [{ database: "raw", table: "src" }],
      refresh: { mode: "after", interval: "1 MINUTE 30 SECOND", empty: true },
    },
  );
  assert.deepEqual(
    viewMetaOf("dw", "CREATE MATERIALIZED VIEW dw.rmv_plural REFRESH AFTER 30 minutes TO dst AS SELECT id FROM src", "MaterializedView"),
    {
      target: { database: "dw", table: "dst" },
      sources: [{ database: "dw", table: "src" }],
      refresh: { mode: "after", interval: "30 MINUTE" },
    },
  );
});

test("§4.1, §4.2, L14 [fixture]: snapshotOf classifies View/MV/RMV/Live/Window, cross-links columnless RMVs, omits viewMeta when DDL withheld, and emits JSDoc", () => {
  const row = (name: string, engine: string, definition: string): Row => ({
    database: "dw",
    name,
    engine,
    comment: "",
    sorting_key: engine === "MergeTree" ? "id" : "",
    primary_key: engine === "MergeTree" ? "id" : "",
    partition_key: "",
    sampling_key: "",
    rows: "0",
    bytes: "0",
    definition,
  });
  const col = (table: string): Row => ({
    database: "dw",
    table,
    name: "id",
    ordinal: "1",
    type: "UInt64",
    comment: "",
    default_kind: "",
    sorting: "1",
    primary: "1",
    partition: "0",
    sampling: "0",
    compressed: "0",
  });

  const snap = snapshotOf({
    serverVersion: "26.11.6.4",
    pulledAt: "2026-12-16T00:00:00Z",
    tables: [
      row("plain_tbl", "MergeTree", "CREATE TABLE dw.plain_tbl (`id` UInt64) ENGINE = MergeTree ORDER BY id"),
      row("v_open", "View", "CREATE VIEW dw.v_open (`id` UInt64) AS SELECT id FROM dw.plain_tbl"),
      row("v_hidden", "View", ""),
      row("mv_inc", "MaterializedView", "CREATE MATERIALIZED VIEW dw.mv_inc TO dw.plain_tbl (`id` UInt64) AS SELECT id FROM dw.plain_tbl"),
      row("rmv_with_cols", "MaterializedView", "CREATE MATERIALIZED VIEW dw.rmv_with_cols REFRESH EVERY 1 HOUR APPEND TO dw.rmv_dst (`id` UInt64) AS SELECT id FROM dw.v_open"),
      row("rmv_colless", "MaterializedView", "CREATE MATERIALIZED VIEW dw.rmv_colless REFRESH AFTER 15 MINUTE TO dw.rmv_colless_dst AS SELECT id FROM dw.plain_tbl"),
      row("rmv_dst", "MergeTree", "CREATE TABLE dw.rmv_dst (`id` UInt64) ENGINE = MergeTree ORDER BY id"),
      row("rmv_colless_dst", "MergeTree", "CREATE TABLE dw.rmv_colless_dst (`id` UInt64) ENGINE = MergeTree ORDER BY id"),
      row("lv", "LiveView", "CREATE LIVE VIEW dw.lv (`id` UInt64) AS SELECT id FROM dw.plain_tbl"),
      row("wv", "WindowView", "CREATE WINDOW VIEW dw.wv (`id` UInt64) TO dw.plain_tbl AS SELECT id FROM dw.plain_tbl"),
    ],
    columns: [
      col("plain_tbl"),
      col("v_open"),
      col("v_hidden"),
      col("mv_inc"),
      col("rmv_with_cols"),
      // Note: rmv_colless intentionally has NO rows in system.columns!
      col("rmv_dst"),
      col("rmv_colless_dst"),
      col("lv"),
      col("wv"),
    ],
    stats: false,
  });

  const byName = new Map(snap.tables.map((t) => [t.table, t]));
  // Plain table omits all view/RMV fields.
  const plain = byName.get("plain_tbl")!;
  assert.equal("isView" in plain, false);
  assert.equal("viewKind" in plain, false);
  assert.equal("viewMeta" in plain, false);
  assert.equal("rmvSourceView" in plain, false);

  // Regular view + withheld DDL view.
  assert.equal(byName.get("v_open")!.isView, true);
  assert.equal(byName.get("v_open")!.viewKind, "view");
  assert.deepEqual(byName.get("v_open")!.viewMeta, { sources: [{ database: "dw", table: "plain_tbl" }] });

  const hidden = byName.get("v_hidden")!;
  assert.equal(hidden.isView, true);
  assert.equal(hidden.viewKind, "view");
  assert.equal("viewMeta" in hidden, false);

  // Incremental MV, LiveView, WindowView.
  assert.equal(byName.get("mv_inc")!.viewKind, "materialized");
  assert.equal(byName.get("lv")!.viewKind, "live");
  assert.equal(byName.get("wv")!.viewKind, "window");

  // RMV + target storage cross-links (including columnless RMV!).
  assert.equal(byName.get("rmv_with_cols")!.viewKind, "refreshable");
  assert.deepEqual(byName.get("rmv_dst")!.rmvSourceView, {
    database: "dw",
    view: "rmv_with_cols",
    cadence: "EVERY 1 HOUR",
    append: true,
    sources: [{ database: "dw", table: "v_open" }],
  });
  assert.equal(byName.has("rmv_colless"), false);
  assert.deepEqual(byName.get("rmv_colless_dst")!.rmvSourceView, {
    database: "dw",
    view: "rmv_colless",
    cadence: "AFTER 15 MINUTE",
    sources: [{ database: "dw", table: "plain_tbl" }],
  });

  // typesOf({ docs: true }) emits concise view & RMV JSDoc annotations.
  const dts = typesOf(snap, "V1", "../src/index.ts", { docs: true });
  assert.match(dts, /Refreshable Materialized View \(EVERY 1 HOUR, APPEND -> dw\.rmv_dst\)/);
  assert.match(dts, /Populated by RMV dw\.rmv_with_cols \(EVERY 1 HOUR, APPEND\)/);
  assert.match(dts, /Populated by RMV dw\.rmv_colless \(AFTER 15 MINUTE\)/);
  assert.match(dts, /\* View/);
  assert.match(dts, /Sources: dw\.plain_tbl/);

  // Catalog loads cleanly.
  const cat = catalog(snap) as unknown as { info(): { tables: readonly any[] } };
  const dstSummary = cat.info().tables.find((t) => t.table === "rmv_dst")!;
  assert.equal(dstSummary.rmvSourceView.view, "rmv_with_cols");
});

test("§4.1, §4.4, §13 [fixture]: live ClickHouse pull extracts real View, incremental MV, and RMV DDL and links rmvSourceView", () => {
  const engine = getEngine();
  const dbName = "pull_view_rmv_live";
  if (!engine.target.url) engine.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  engine.create(dbName);
  engine.exec(`CREATE TABLE ${dbName}.raw_events (id UInt64, grp String, val Decimal(18, 2)) ENGINE = MergeTree ORDER BY id`);
  engine.exec(`INSERT INTO ${dbName}.raw_events VALUES (1, 'a', 10.50), (2, 'b', 20.25)`);
  engine.exec(`CREATE VIEW ${dbName}.v_events AS SELECT id, grp, val FROM ${dbName}.raw_events`);
  engine.exec(`CREATE TABLE ${dbName}.inc_dst (grp String, val Decimal(18, 2)) ENGINE = MergeTree ORDER BY grp`);
  engine.exec(`CREATE MATERIALIZED VIEW ${dbName}.mv_inc TO ${dbName}.inc_dst AS SELECT grp, val FROM ${dbName}.raw_events`);
  engine.exec(`CREATE TABLE ${dbName}.rmv_dst (grp String, cnt UInt64) ENGINE = MergeTree ORDER BY grp`);
  engine.exec(`CREATE MATERIALIZED VIEW ${dbName}.rmv_hourly REFRESH EVERY 1 HOUR APPEND TO ${dbName}.rmv_dst AS SELECT grp, count() AS cnt FROM ${dbName}.v_events GROUP BY grp`);

  const tables = engine.query(STATEMENTS.tables, { databases: [dbName] });
  const columns = engine.query(STATEMENTS.columns, { databases: [dbName] });
  const snap = snapshotOf({
    serverVersion: engine.version(),
    pulledAt: "2026-12-16T00:00:00Z",
    tables,
    columns,
    stats: true,
  });

  const byName = new Map(snap.tables.map((t) => [t.table, t]));
  assert.equal(byName.get("raw_events")!.isView, undefined);
  assert.equal(byName.get("v_events")!.isView, true);
  assert.equal(byName.get("v_events")!.viewKind, "view");
  assert.deepEqual(byName.get("v_events")!.viewMeta, { sources: [{ database: dbName, table: "raw_events" }] });

  assert.equal(byName.get("mv_inc")!.isView, true);
  assert.equal(byName.get("mv_inc")!.viewKind, "materialized");
  assert.deepEqual(byName.get("mv_inc")!.viewMeta, {
    target: { database: dbName, table: "inc_dst" },
    sources: [{ database: dbName, table: "raw_events" }],
  });
  assert.equal(byName.get("inc_dst")!.rmvSourceView, undefined);

  assert.equal(byName.get("rmv_hourly")!.isView, true);
  assert.equal(byName.get("rmv_hourly")!.viewKind, "refreshable");
  assert.deepEqual(byName.get("rmv_hourly")!.viewMeta, {
    target: { database: dbName, table: "rmv_dst" },
    sources: [{ database: dbName, table: "v_events" }],
    refresh: { mode: "every", interval: "1 HOUR", append: true },
  });
  assert.deepEqual(byName.get("rmv_dst")!.rmvSourceView, {
    database: dbName,
    view: "rmv_hourly",
    cadence: "EVERY 1 HOUR",
    append: true,
    sources: [{ database: dbName, table: "v_events" }],
  });

  const cat = catalog(snap) as unknown as { db: Record<string, Record<string, any>>; info(): { tables: readonly any[]; text: string } };
  const fInfo = cat.db[dbName]!["rmv_dst"]!.info();
  assert.deepEqual(fInfo.sources, [
    {
      database: dbName,
      table: "rmv_dst",
      engine: "MergeTree",
      rmvSourceView: {
        database: dbName,
        view: "rmv_hourly",
        cadence: "EVERY 1 HOUR",
        append: true,
        sources: [{ database: dbName, table: "v_events" }],
      },
    },
  ]);
  assert.match(cat.info().text, /views & rmvs:/);

  const dts = typesOf(snap, "PullLive", "../src/index.ts", { docs: true });
  assert.match(dts, /Refreshable Materialized View \(EVERY 1 HOUR, APPEND -> pull_view_rmv_live\.rmv_dst\)/);
  assert.match(dts, /Populated by RMV pull_view_rmv_live\.rmv_hourly \(EVERY 1 HOUR, APPEND\)/);
});

test("§4.2, §4.6, §8.5 [fixture]: pull extracts CHECK match() patterns, strict Float/Decimal bounds, inferred prefix identifiers, and nominal TStr/concordance types (#513)", () => {
  const mkCol = (name: string, ordinal: number, type: string): Row => ({
    database: "fin",
    table: "loans",
    name,
    ordinal: String(ordinal),
    type,
    comment: "",
    default_kind: "",
    sorting: ordinal === 1 ? "1" : "0",
    primary: ordinal === 1 ? "1" : "0",
    partition: "0",
    sampling: "0",
    compressed: "0",
  });
  const ddl =
    "CREATE TABLE fin.loans (fund_pretium_id String, raw_code String, rate_f Float64, rate_d Decimal(10, 4), CONSTRAINT fund_pat CHECK match(fund_pretium_id, '^fund:[a-z0-9_.-]+$'), CONSTRAINT rate_f_rng CHECK (rate_f > 0) AND (rate_f <= 0.25), CONSTRAINT rate_d_rng CHECK (rate_d > 0) AND (rate_d < 1)) ENGINE = MergeTree ORDER BY fund_pretium_id";
  const parsed = [
    recognise("match(fund_pretium_id, '^fund:[a-z0-9_.-]+$')"),
    recognise("(rate_f > 0) AND (rate_f <= 0.25)"),
    recognise("(rate_d > 0) AND (rate_d < 1)"),
  ];
  assert.ok(parsed.every((c) => c !== null), "every CHECK shape should be recognised");
  assert.deepEqual(domainOf("fund_pretium_id", { kind: "string" }, [parsed[0]!]), {
    pattern: { standing: "declared", regex: "^fund:[a-z0-9_.-]+$", sources: ["constraint"] },
  });
  assert.deepEqual(domainOf("rate_f", { kind: "float", bits: 64 }, [parsed[1]!]), {
    range: { standing: "declared", min: "0", max: "0.25", minExclusive: true },
  });
  assert.deepEqual(domainOf("rate_d", { kind: "decimal", precision: 10, scale: 4 }, [parsed[2]!]), {
    range: { standing: "declared", min: "0.0000", max: "1.0000", minExclusive: true, maxExclusive: true },
  });

  const snap = snapshotOf({
    serverVersion: "26.8.47.5",
    pulledAt: "2026-12-16T00:00:00Z",
    tables: [
      { database: "fin", name: "loans", engine: "MergeTree", sorting_key: "fund_pretium_id", primary_key: "fund_pretium_id", partition_key: "", sampling_key: "", comment: "", rows: "0", bytes: "0", definition: ddl },
      {
        database: "fin",
        name: "identity_concordance",
        engine: "MergeTree",
        sorting_key: "canonical_id",
        primary_key: "canonical_id",
        partition_key: "",
        sampling_key: "",
        comment: "",
        rows: "0",
        bytes: "0",
        definition: "CREATE TABLE fin.identity_concordance (canonical_id String, fund_pretium_id String) ENGINE = MergeTree ORDER BY canonical_id",
      },
    ],
    columns: [
      mkCol("fund_pretium_id", 1, "String"),
      mkCol("raw_code", 2, "String"),
      mkCol("rate_f", 3, "Float64"),
      mkCol("rate_d", 4, "Decimal(10, 4)"),
      { ...mkCol("canonical_id", 1, "String"), table: "identity_concordance" },
      { ...mkCol("fund_pretium_id", 2, "String"), table: "identity_concordance", sorting: "0", primary: "0" },
    ],
    annotations: [
      { database: "fin", table: "identity_concordance", roles: { concordance: true, identifiers: [["fund_pretium_id", { scheme: "fund" }]] } },
    ],
  });

  const loansTbl = snap.tables.find((t) => t.table === "loans")!;
  // Prefix regex ^fund:... infers identifier scheme "fund" cleanly into roles.inferred.identifiers:
  assert.deepEqual(loansTbl.roles.inferred.identifiers, [["fund_pretium_id", { scheme: "fund" }]]);
  const pulledCat = catalog(snap) as unknown as { db: Record<string, Record<string, { info(): { inferred: readonly { fact: string; columns: readonly string[] }[] } }>> };
  assert.ok(pulledCat.db["fin"]!["loans"]!.info().inferred.some((f) => f.fact === "identifier" && f.columns[0] === "fund_pretium_id"));
  assert.deepEqual(loansTbl.columns.find((c) => c.name === "rate_f")!.domain.range, { standing: "declared", min: "0", max: "0.25", minExclusive: true });
  assert.deepEqual(loansTbl.columns.find((c) => c.name === "fund_pretium_id")!.domain.pattern, { standing: "declared", regex: "^fund:[a-z0-9_.-]+$", sources: ["constraint"] });

  const dts = typesOf(snap, "FinCatalog", "../src/index.ts", { docs: true });
  assert.match(dts, /readonly fund_pretium_id: ColType<TStr<string, "fund">, false>;/);
  assert.match(dts, /readonly raw_code: ColType<TStr, false>;/);
  assert.match(dts, /readonly canonical_id: ColType<TStr<string, "\*">, false>;/);
  assert.match(dts, /\(0\.\.0\.25\]/);
  assert.match(dts, /pattern: \/\^fund:/);

  // Column-grant restriction still hides CHECK match() when the referenced column is unreadable (ruling 8a):
  const hiddenSnap = snapshotOf({
    serverVersion: "26.8.47.5",
    pulledAt: "2026-12-16T00:00:00Z",
    tables: [{ database: "fin", name: "loans", engine: "MergeTree", sorting_key: "raw_code", primary_key: "raw_code", partition_key: "", sampling_key: "", comment: "", rows: "0", bytes: "0", definition: ddl }],
    columns: [mkCol("raw_code", 1, "String")],
  });
  assert.equal(hiddenSnap.tables[0]!.constraints.length, 0);
  assert.equal(hiddenSnap.tables[0]!.roles.inferred.identifiers, undefined);
});

test("§4.2, §4.3, §4.6, L14 [fixture]: domainOf accepts integer annotations via canonical() and intersects CHECK lists while typesOf emits TInt hints", () => {
  const shapes = constraintsOf("CREATE TABLE db.t (code UInt8, CONSTRAINT c CHECK code IN (2, 3, 4)) ENGINE = Memory");
  const recognised = shapes.map((s) => recognise(s.expression)!).filter(Boolean);

  // Annotation-only integer domain: trims/canonicalizes valid ints, deduplicates, and ignores non-integer/out-of-range values.
  assert.deepEqual(domainOf("code", { kind: "int", bits: 8, signed: false }, [], ["01", "2", "02", "bad", "256", "-1"]), {
    list: { standing: "declared", sources: ["annotation"], values: [{ value: "1" }, { value: "2" }] },
  });
  // Intersection with CHECK narrows cleanly and records both sources.
  assert.deepEqual(domainOf("code", { kind: "int", bits: 8, signed: false }, recognised, ["01", "2", "4", "999"]), {
    list: { standing: "declared", sources: ["constraint", "annotation"], values: [{ value: "2" }, { value: "4" }] },
  });
  // Purely invalid integer hints do not emit a bogus declared list.
  assert.deepEqual(domainOf("code", { kind: "int", bits: 8, signed: false }, [], ["bad", "256"]), {});

  const snap = snapshotOf({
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
      definition: "CREATE TABLE shop.events (status_code UInt16) ENGINE = MergeTree ORDER BY status_code",
    }],
    columns: [{
      database: "shop",
      table: "events",
      name: "status_code",
      ordinal: "1",
      type: "UInt16",
      comment: "",
      default_kind: "",
      sorting: "1",
      primary: "1",
      partition: "0",
      sampling: "0",
      compressed: "0",
    }],
    annotations: [{
      database: "shop",
      table: "events",
      roles: { dimensions: [["status_code", { values: ["200", "404", "bad", "70000"] }]] },
    }],
  });
  assert.deepEqual(snap.tables[0]!.columns[0]!.domain, {
    list: { standing: "declared", sources: ["annotation"], values: [{ value: "200" }, { value: "404" }] },
  });
  const dts = typesOf(snap, "ShopCatalog", "@chdf/chdf");
  assert.match(dts, /readonly status_code: ColType<TInt<16, false, 200 \| 404>, false>;/);
});

test("§4.1, §4.6 [fixture]: viewMetaOf, toRmvSourceInfo, tableJsDoc, info(), and live chdb preserve OFFSET, EMPTY, and POPULATE", () => {
  assert.deepEqual(
    viewMetaOf(
      "dw",
      "CREATE MATERIALIZED VIEW dw.mv_pop (`id` UInt64) ENGINE = MergeTree ORDER BY id POPULATE AS SELECT id FROM dw.src",
      "MaterializedView",
    ),
    { sources: [{ database: "dw", table: "src" }], populate: true },
  );

  const row = (name: string, engine: string, definition: string): Row => ({
    database: "dw",
    name,
    engine,
    comment: "",
    sorting_key: engine === "MergeTree" ? "id" : "",
    primary_key: engine === "MergeTree" ? "id" : "",
    partition_key: "",
    sampling_key: "",
    rows: "0",
    bytes: "0",
    definition,
  });
  const col = (table: string, name: string, type = "UInt64"): Row => ({
    database: "dw",
    table,
    name,
    ordinal: "1",
    type,
    comment: "",
    default_kind: "",
    sorting: "1",
    primary: "1",
    partition: "0",
    sampling: "0",
    compressed: "0",
  });

  const snap = snapshotOf({
    serverVersion: "26.8.1.1",
    pulledAt: "2026-12-17T00:00:00Z",
    tables: [
      row("src", "MergeTree", "CREATE TABLE dw.src (`id` UInt64) ENGINE = MergeTree ORDER BY id"),
      row("dst", "MergeTree", "CREATE TABLE dw.dst (`id` UInt64) ENGINE = MergeTree ORDER BY id"),
      row("rmv_job", "MaterializedView", "CREATE MATERIALIZED VIEW dw.rmv_job REFRESH EVERY 1 HOUR OFFSET 10 MINUTE EMPTY TO dw.dst AS SELECT id FROM dw.src"),
      row("mv_pop", "MaterializedView", "CREATE MATERIALIZED VIEW dw.mv_pop ENGINE = MergeTree ORDER BY id POPULATE AS SELECT id FROM dw.src"),
    ],
    columns: [col("src", "id"), col("dst", "id"), col("rmv_job", "id"), col("mv_pop", "id")],
  });

  const dst = snap.tables.find((t) => t.table === "dst")!;
  const rmvJob = snap.tables.find((t) => t.table === "rmv_job")!;
  const mvPop = snap.tables.find((t) => t.table === "mv_pop")!;
  assert.deepEqual(rmvJob.viewMeta?.refresh, { mode: "every", interval: "1 HOUR", offset: "10 MINUTE", empty: true });
  assert.equal(mvPop.viewMeta?.populate, true);
  assert.deepEqual(dst.rmvSourceView, {
    database: "dw",
    view: "rmv_job",
    cadence: "EVERY 1 HOUR OFFSET 10 MINUTE",
    sources: [{ database: "dw", table: "src" }],
  });

  const dts = typesOf(snap, "DwCatalog", "@chdf/chdf", { docs: true });
  assert.match(dts, /Refreshable Materialized View \(EVERY 1 HOUR OFFSET 10 MINUTE, EMPTY -> dw\.dst\)/);
  assert.match(dts, /Materialized View \(POPULATE\)/);
  assert.match(dts, /Populated by RMV dw\.rmv_job \(EVERY 1 HOUR OFFSET 10 MINUTE\)/);

  const infoText = (catalog(snap) as unknown as { info(): { readonly text: string } }).info().text;
  assert.match(infoText, /EVERY 1 HOUR OFFSET 10 MINUTE, EMPTY -> dw\.dst/);
  assert.match(infoText, /materialized view \(POPULATE\)/);

  // Live embedded chdb round-trip of RMV OFFSET + EMPTY + Decimal64 + Tuple + JSON.
  const engine = getEngine();
  if (!engine.target.url) engine.exec("DROP DATABASE IF EXISTS rmv_e2e");
  engine.create("rmv_e2e");
  engine.exec("CREATE TABLE rmv_e2e.src (id UInt64, dec Decimal64(4), tup Tuple(UInt8, String), doc JSON) ENGINE = MergeTree ORDER BY id");
  engine.exec("CREATE TABLE rmv_e2e.dst (id UInt64) ENGINE = MergeTree ORDER BY id");
  engine.exec("CREATE MATERIALIZED VIEW rmv_e2e.job REFRESH EVERY 1 HOUR OFFSET 10 MINUTE TO rmv_e2e.dst EMPTY AS SELECT id FROM rmv_e2e.src");
  const liveSnap = snapshotOf({
    serverVersion: engine.version(),
    pulledAt: "2026-12-17T00:00:00Z",
    tables: engine.query(STATEMENTS.tables, { databases: ["rmv_e2e"] }),
    columns: engine.query(STATEMENTS.columns, { databases: ["rmv_e2e"] }),
  });
  const liveDst = liveSnap.tables.find((t) => t.table === "dst")!;
  assert.equal(liveDst.rmvSourceView?.cadence, "EVERY 1 HOUR OFFSET 10 MINUTE");
  const liveJob = liveSnap.tables.find((t) => t.table === "job")!;
  assert.deepEqual(liveJob.viewMeta?.refresh, { mode: "every", interval: "1 HOUR", offset: "10 MINUTE" });
  const liveSrc = liveSnap.tables.find((t) => t.table === "src")!;
  assert.deepEqual(liveSrc.columns.find((c) => c.name === "dec")?.dtype, { kind: "decimal", precision: 18, scale: 4 });
  assert.deepEqual(liveSrc.columns.find((c) => c.name === "doc")?.dtype, { kind: "json" });
});

test("§4.6 [fixture]: snapshotOf scales linearly across 500 tables (5,000 columns) via O(T + C) column indexing", () => {
  const numTables = 500;
  const colsPerTable = 10;
  const tables: Row[] = [];
  const columns: Row[] = [];
  for (let i = 0; i < numTables; i++) {
    const tblName = `tbl_${String(i).padStart(4, "0")}`;
    tables.push({
      database: "scale",
      name: tblName,
      engine: "MergeTree",
      comment: "",
      sorting_key: "c0",
      primary_key: "c0",
      partition_key: "",
      sampling_key: "",
      rows: "100",
      bytes: "1024",
      definition: `CREATE TABLE scale.${tblName} (\`c0\` UInt64) ENGINE = MergeTree ORDER BY c0`,
    });
    for (let c = 0; c < colsPerTable; c++) {
      columns.push({
        database: "scale",
        table: tblName,
        name: `c${c}`,
        ordinal: String(c + 1),
        type: c === 0 ? "UInt64" : "String",
        comment: "",
        default_kind: "",
        sorting: c === 0 ? "1" : "0",
        primary: c === 0 ? "1" : "0",
        partition: "0",
        sampling: "0",
        compressed: "100",
      });
    }
  }
  const t0 = performance.now();
  const snap = snapshotOf({
    serverVersion: "26.8.1.1",
    pulledAt: "2026-12-17T00:00:00Z",
    tables,
    columns,
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(snap.tables.length, numTables);
  assert.equal(snap.tables[499]!.columns.length, colsPerTable);
  assert.ok(elapsedMs < 5000, `500-table snapshotOf took ${elapsedMs.toFixed(1)}ms`);
});

test("L10 [fixture]: (§4.6, §8.5) inferRoles recognizes ReplacingMergeTree, SharedReplacingMergeTree, CollapsingMergeTree, and VersionedCollapsingMergeTree, plus typesDirOf and diffCatalogs (#538)", () => {
  const mkCol = (db: string, tbl: string, name: string, ordinal: number, type: string, sorting = false): Row => ({
    database: db,
    table: tbl,
    name,
    ordinal: String(ordinal),
    type,
    comment: "",
    default_kind: "",
    sorting: sorting ? "1" : "0",
    primary: sorting ? "1" : "0",
    partition: "0",
    sampling: "0",
    compressed: "0",
  });
  const mkTbl = (db: string, name: string, engine: string, sortingKey: string, def: string): Row => ({
    database: db,
    name,
    engine,
    comment: "",
    sorting_key: sortingKey,
    primary_key: sortingKey,
    partition_key: "",
    sampling_key: "",
    rows: "10",
    bytes: "100",
    definition: def,
  });

  const snapA = snapshotOf({
    serverVersion: "26.8.1.1",
    pulledAt: "2026-12-19T00:00:00Z",
    tables: [
      mkTbl("core", "r_ts", "ReplacingMergeTree", "id, ts", "CREATE TABLE core.r_ts (id UInt64, ts DateTime('UTC'), updated_at DateTime('UTC'), val Float64) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (id, ts)"),
      mkTbl("core", "r_ver", "SharedReplacingMergeTree", "id, ts", "CREATE TABLE core.r_ver (id UInt64, ts DateTime('UTC'), ver UInt64, val Float64) ENGINE = SharedReplacingMergeTree(ver) ORDER BY (id, ts)"),
      mkTbl("core", "c_sign", "CollapsingMergeTree", "id", "CREATE TABLE core.c_sign (id UInt64, sign Int8, val Float64) ENGINE = CollapsingMergeTree(sign) ORDER BY id"),
      mkTbl("extra", "vc_both", "VersionedCollapsingMergeTree", "id, ts", "CREATE TABLE extra.vc_both (id UInt64, ts DateTime('UTC'), sign Int8, ver UInt64) ENGINE = VersionedCollapsingMergeTree(sign, ver) ORDER BY (id, ts)"),
    ],
    columns: [
      mkCol("core", "r_ts", "id", 1, "UInt64", true),
      mkCol("core", "r_ts", "ts", 2, "DateTime('UTC')", true),
      mkCol("core", "r_ts", "updated_at", 3, "DateTime('UTC')"),
      mkCol("core", "r_ts", "val", 4, "Float64"),
      mkCol("core", "r_ver", "id", 1, "UInt64", true),
      mkCol("core", "r_ver", "ts", 2, "DateTime('UTC')", true),
      mkCol("core", "r_ver", "ver", 3, "UInt64"),
      mkCol("core", "r_ver", "val", 4, "Float64"),
      mkCol("core", "c_sign", "id", 1, "UInt64", true),
      mkCol("core", "c_sign", "sign", 2, "Int8"),
      mkCol("core", "c_sign", "val", 3, "Float64"),
      mkCol("extra", "vc_both", "id", 1, "UInt64", true),
      mkCol("extra", "vc_both", "ts", 2, "DateTime('UTC')", true),
      mkCol("extra", "vc_both", "sign", 3, "Int8"),
      mkCol("extra", "vc_both", "ver", 4, "UInt64"),
    ],
  });

  const byTbl = new Map(snapA.tables.map((tb) => [tb.table, tb]));
  assert.deepEqual(byTbl.get("r_ts")!.roles.inferred.recordedAt, { column: "updated_at" });
  assert.equal(byTbl.get("r_ver")!.roles.inferred.tieBreakSeq, "ver");
  assert.deepEqual(byTbl.get("c_sign")!.roles.inferred.measures, [["sign", { kind: "additive" }]]);
  assert.deepEqual(byTbl.get("vc_both")!.roles.inferred.measures, [["sign", { kind: "additive" }]]);
  assert.equal(byTbl.get("vc_both")!.roles.inferred.tieBreakSeq, "ver");

  // catalog() loads all inferred roles cleanly and frame.info().inferred reports sources
  const cat = catalog(snapA) as any;
  assert.ok(cat.db.core.r_ts.info().inferred.some((f: any) => f.fact === "recordedAt" && f.source === "ReplacingMergeTree(ver)"));
  assert.ok(cat.db.core.r_ver.info().inferred.some((f: any) => f.fact === "tieBreakSeq" && f.source === "SharedReplacingMergeTree(ver)"));
  assert.ok(cat.db.core.c_sign.info().inferred.some((f: any) => f.fact === "measure" && f.source === "CollapsingMergeTree(sign)"));
  assert.ok(cat.db.extra.vc_both.info().inferred.some((f: any) => f.fact === "tieBreakSeq" && f.source === "VersionedCollapsingMergeTree(ver)"));

  // typesDirOf() emits per-database modules + clean index.d.ts barrel
  const files = typesDirOf(snapA, "MyCatalog", "@chdf/chdf", { docs: true });
  assert.deepEqual(Object.keys(files).sort(), ["core.d.ts", "extra.d.ts", "index.d.ts"]);
  assert.match(files["core.d.ts"]!, /export type MyCatalog_core =/);
  assert.match(files["extra.d.ts"]!, /export type MyCatalog_extra =/);
  assert.match(files["index.d.ts"]!, /from "\.\/core\.js"/);
  assert.match(files["index.d.ts"]!, /from "\.\/extra\.js"/);
  assert.match(files["index.d.ts"]!, /export type MyCatalog =/);

  // diffCatalogs(): identical -> no diff; additive -> non-breaking; removed table/changed type -> breaking
  const same = diffCatalogs(snapA, snapA);
  assert.equal(same.hasDiff, false);
  assert.equal(same.hasBreaking, false);
  assert.match(formatCatalogDiff(same), /No catalog drift/);

  const snapB = snapshotOf({
    serverVersion: "26.8.1.1",
    pulledAt: "2026-12-20T00:00:00Z",
    tables: [
      mkTbl("core", "r_ts", "ReplacingMergeTree", "id, ts", "CREATE TABLE core.r_ts (id UInt64, ts DateTime('UTC'), updated_at DateTime('UTC'), val Decimal(18, 2), note String) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (id, ts)"),
      mkTbl("core", "r_ver", "SharedReplacingMergeTree", "id, ts", "CREATE TABLE core.r_ver (id UInt64, ts DateTime('UTC'), ver UInt64, val Float64) ENGINE = SharedReplacingMergeTree(ver) ORDER BY (id, ts)"),
      mkTbl("core", "new_tbl", "MergeTree", "k", "CREATE TABLE core.new_tbl (k UInt64) ENGINE = MergeTree ORDER BY k"),
    ],
    columns: [
      mkCol("core", "r_ts", "id", 1, "UInt64", true),
      mkCol("core", "r_ts", "ts", 2, "DateTime('UTC')", true),
      mkCol("core", "r_ts", "updated_at", 3, "DateTime('UTC')"),
      mkCol("core", "r_ts", "val", 4, "Decimal(18, 2)"),
      mkCol("core", "r_ts", "note", 5, "String"),
      mkCol("core", "r_ver", "id", 1, "UInt64", true),
      mkCol("core", "r_ver", "ts", 2, "DateTime('UTC')", true),
      mkCol("core", "r_ver", "ver", 3, "UInt64"),
      mkCol("core", "r_ver", "val", 4, "Float64"),
      mkCol("core", "new_tbl", "k", 1, "UInt64", true),
    ],
  });
  const d = diffCatalogs(snapA, snapB);
  assert.equal(d.hasDiff, true);
  assert.equal(d.hasBreaking, true);
  assert.deepEqual(d.addedTables, ["core.new_tbl"]);
  assert.deepEqual(d.removedTables, ["core.c_sign", "extra.vc_both"]);
  const rTsDiff = d.changedTables.find((c) => c.table === "core.r_ts")!;
  assert.deepEqual(rTsDiff.addedColumns, [{ name: "note", typeText: "String" }]);
  assert.deepEqual(rTsDiff.changedColumns.map((c) => [c.name, c.fromType, c.toType, c.typeChanged, Boolean(c.breakingReason)]), [
    ["val", "Float64", "Decimal(18, 2)", true, true],
  ]);
  const text = formatCatalogDiff(d);
  assert.match(text, /\+ table core\.new_tbl/);
  assert.match(text, /- table core\.c_sign/);
  assert.match(text, /~ col val: Float64 -> Decimal\(18, 2\)/);
});

test("L14, S25 [fixture]: recognise() extracts startsWith, length, notEmpty, and col != '' CHECK constraints into Domain.pattern and Domain.length (#539)", async () => {
  // 1. recognise() shapes
  assert.deepEqual(recognise("startsWith(code, 'US-')"), { shape: "startsWith", column: "code", prefix: "US-" });
  assert.deepEqual(recognise("startsWithUTF8(code, 'a.b[0]')"), { shape: "startsWith", column: "code", prefix: "a.b[0]" });
  assert.deepEqual(recognise("length(code) >= 3"), { shape: "length", column: "code", op: ">=", value: 3 });
  assert.deepEqual(recognise("lengthUTF8(code) < 10"), { shape: "length", column: "code", op: "<", value: 10 });
  assert.deepEqual(recognise("char_length(code) = 5"), { shape: "length", column: "code", op: "=", value: 5 });
  assert.deepEqual(recognise("10 >= length(code)"), { shape: "length", column: "code", op: "<=", value: 10 });
  assert.deepEqual(recognise("length(code) BETWEEN 2 AND 8"), { shape: "lengthBetween", column: "code", low: 2, high: 8 });
  assert.deepEqual(recognise("notEmpty(code)"), { shape: "notEmpty", column: "code" });
  assert.deepEqual(recognise("code != ''"), { shape: "compare", column: "code", op: "!=", value: { type: "string", value: "" } });
  assert.deepEqual(recognise("'' <> code"), { shape: "compare", column: "code", op: "!=", value: { type: "string", value: "" } });

  // 2. snapshotOf populates Domain.pattern (RE2-escaped) and Domain.length, intersects bounds, and surfaces in toJsonSchema / advise
  const ddl =
    "CREATE TABLE d.items (" +
    "  code String, tag String, note String, exact String, " +
    "  CONSTRAINT c_pre CHECK startsWith(code, 'US.1+'), " +
    "  CONSTRAINT c_len1 CHECK length(code) >= 5 AND length(code) < 12, " +
    "  CONSTRAINT c_ne CHECK notEmpty(tag), " +
    "  CONSTRAINT c_ne2 CHECK note != '', " +
    "  CONSTRAINT c_ex CHECK length(exact) = 4, " +
    "  CONSTRAINT c_ass ASSUME length(tag) <= 2" +
    ") ENGINE = MergeTree ORDER BY code";
  const snap = snapshotOf({
    serverVersion: "26.8.1.1",
    pulledAt: "2026-12-20T00:00:00Z",
    tables: [{ database: "d", name: "items", engine: "MergeTree", comment: "", sorting_key: "code", primary_key: "code", partition_key: "", sampling_key: "", rows: "0", bytes: "0", definition: ddl }],
    columns: [
      { database: "d", table: "items", name: "code", ordinal: "1", type: "String", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "0" },
      { database: "d", table: "items", name: "tag", ordinal: "2", type: "String", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: "d", table: "items", name: "note", ordinal: "3", type: "String", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      { database: "d", table: "items", name: "exact", ordinal: "4", type: "String", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
    ],
  });
  const cols = Object.fromEntries(snap.tables[0]!.columns.map((c) => [c.name, c.domain]));
  assert.deepEqual(cols["code"], {
    pattern: { standing: "declared", regex: "^US\\.1\\+", sources: ["constraint"] },
    length: { standing: "declared", min: 5, max: 11, sources: ["constraint"] },
  });
  assert.deepEqual(cols["tag"], { length: { standing: "declared", min: 1, sources: ["constraint"] } });
  assert.deepEqual(cols["note"], { length: { standing: "declared", min: 1, sources: ["constraint"] } });
  assert.deepEqual(cols["exact"], { length: { standing: "declared", min: 4, max: 4, sources: ["constraint"] } });

  // 3. Advisories (A-VALUE-OUTSIDE) and JSON Schema minLength/maxLength + typesOf docs preview
  const cat = catalog(snap) as any;
  const tbl = cat.db.d.items;
  assert.equal(tbl.filter((r: any) => r.code.eq("US.1+ok")).advise().some((a: any) => a.code === "A-VALUE-OUTSIDE"), false);
  assert.equal(tbl.filter((r: any) => r.code.eq("US.1+")).advise().some((a: any) => a.code === "A-VALUE-OUTSIDE"), false);
  assert.equal(tbl.filter((r: any) => r.code.eq("hi")).advise().some((a: any) => a.code === "A-VALUE-OUTSIDE"), true);
  assert.equal(tbl.filter((r: any) => r.code.eq("US.1+waytoolonghere")).advise().some((a: any) => a.code === "A-VALUE-OUTSIDE"), true);
  assert.equal(tbl.filter((r: any) => r.tag.eq("")).advise().some((a: any) => a.code === "A-VALUE-OUTSIDE"), true);
  assert.equal(tbl.filter((r: any) => r.note.eq("")).advise().some((a: any) => a.code === "A-VALUE-OUTSIDE"), true);

  const dts = typesOf(snap, "Pull539", "@chdf/chdf", { docs: true });
  assert.match(dts, /length: 5\.\.11/);
  assert.match(dts, /length: 1\.\./);

  const { toJsonSchema } = await import("../src/io.ts");
  const js = toJsonSchema(tbl) as { row?: { properties: Record<string, { minLength?: number; maxLength?: number; pattern?: string }> } };
  const props = js.row!.properties;
  assert.equal(props["code"]?.minLength, 5);
  assert.equal(props["code"]?.maxLength, 11);
  assert.equal(props["code"]?.pattern, "^US\\.1\\+");
  assert.equal(props["tag"]?.minLength, 1);
  assert.equal(props["exact"]?.minLength, 4);
  assert.equal(props["exact"]?.maxLength, 4);
});

test("L10, L11 [fixture]: (#667 M-26, L-08, M-25) diffCatalogs() detects partitionKey, projections, skipIndexes, constraints, roles, and overlay drift; typesOf() omits empty import on 0-table snapshots and rejects reserved keywords", async () => {
  const { semanticOverlay, t, tableRef } = await import("../src/index.ts");

  // 1. L-08: 0-table snapshot omits empty `import type {  } from ...;`
  const emptySnap = snapshotOf({
    serverVersion: "26.8.1",
    pulledAt: "2026-12-20T00:00:00Z",
    tables: [],
    columns: [],
    stats: false,
  });
  const emptyDts = typesOf(emptySnap, "EmptyCatalog", "@chdf/chdf");
  assert.ok(!emptyDts.includes("import type"), `expected no empty import line on 0-table snapshot, got:\n${emptyDts}`);
  assert.match(emptyDts, /export type EmptyCatalog = \{\n\};/);

  // 2. M-25: typesOf() and typesDirOf() reject reserved TS keywords and invalid identifiers with E-TYPE
  for (const bad of ["class", "default", "type", "interface", "enum", "function", "return", "import", "export", "bigint", "undefined", "123Bad", "bad-name"]) {
    assert.throws(
      () => typesOf(emptySnap, bad, "@chdf/chdf"),
      (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
      `typesOf should reject ${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => typesDirOf(emptySnap, bad, "@chdf/chdf"),
      (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
      `typesDirOf should reject ${JSON.stringify(bad)}`,
    );
  }

  // 3. M-26: diffCatalogs() detects partitionKey, primaryKey, samplingKey, projections, skipIndexes, constraints, roles, and semantic overlays
  const baseCols: Row[] = [
    { database: "app", table: "events", name: "id", ordinal: "1", type: "UInt64", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "0" },
    { database: "app", table: "events", name: "ts", ordinal: "2", type: "DateTime('UTC')", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "1", sampling: "0", compressed: "0" },
    { database: "app", table: "events", name: "acct", ordinal: "3", type: "String", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
    { database: "app", table: "events", name: "amount", ordinal: "4", type: "Float64", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
  ];
  const mkSnap = (opts: {
    partitionKey?: string;
    primaryKey?: string;
    samplingKey?: string;
    ddlExtra?: string;
    annotations?: Pulled["annotations"];
    semantics?: Pulled["semantics"];
  }) =>
    snapshotOf({
      serverVersion: "26.8.1",
      pulledAt: "2026-12-20T00:00:00Z",
      tables: [
        {
          database: "app",
          name: "events",
          engine: "MergeTree",
          comment: "",
          sorting_key: "id, ts",
          primary_key: opts.primaryKey ?? "id, ts",
          partition_key: opts.partitionKey ?? "",
          sampling_key: opts.samplingKey ?? "",
          rows: "0",
          bytes: "0",
          definition: `CREATE TABLE app.events (id UInt64, ts DateTime('UTC'), acct String, amount Float64${opts.ddlExtra ?? ""}) ENGINE = MergeTree ORDER BY (id, ts)`,
        },
      ],
      columns: baseCols,
      ...(opts.annotations ? { annotations: opts.annotations } : {}),
      ...(opts.semantics ? { semantics: opts.semantics } : {}),
      stats: false,
    });

  const base = mkSnap({});
  assert.equal(diffCatalogs(base, base).hasDiff, false);

  // partitionKey drift
  const withPart = mkSnap({ partitionKey: "toYYYYMM(ts)" });
  const dPart = diffCatalogs(base, withPart);
  assert.equal(dPart.hasDiff, true);
  assert.equal(dPart.hasBreaking, false);
  assert.deepEqual(dPart.changedTables[0]?.partitionKeyChanged, { to: "toYYYYMM(ts)" });
  assert.match(formatCatalogDiff(dPart), /partitionKey: \(none\) -> toYYYYMM\(ts\)/);

  // primaryKey and samplingKey drift
  const withKeys = mkSnap({ primaryKey: "id", samplingKey: "id" });
  const dKeys = diffCatalogs(base, withKeys);
  assert.equal(dKeys.hasDiff, true);
  assert.deepEqual(dKeys.changedTables[0]?.primaryKeyChanged, { from: ["id", "ts"], to: ["id"] });
  assert.deepEqual(dKeys.changedTables[0]?.samplingKeyChanged, { to: "id" });
  assert.match(formatCatalogDiff(dKeys), /primaryKey:/);
  assert.match(formatCatalogDiff(dKeys), /samplingKey:/);

  // projections drift
  const withProj = mkSnap({ ddlExtra: ", PROJECTION p_acct (SELECT * ORDER BY acct, ts)" });
  const dProj = diffCatalogs(base, withProj);
  assert.equal(dProj.hasDiff, true);
  assert.equal(dProj.changedTables[0]?.projectionsChanged?.from.length, 0);
  assert.equal(dProj.changedTables[0]?.projectionsChanged?.to.length, 1);
  assert.match(formatCatalogDiff(dProj), /projections changed \(0 -> 1\)/);

  // skipIndexes drift
  const withIdx = mkSnap({ ddlExtra: ", INDEX idx_acct acct TYPE bloom_filter GRANULARITY 4" });
  const dIdx = diffCatalogs(base, withIdx);
  assert.equal(dIdx.hasDiff, true);
  assert.equal(dIdx.changedTables[0]?.skipIndexesChanged?.from.length, 0);
  assert.equal(dIdx.changedTables[0]?.skipIndexesChanged?.to.length, 1);
  assert.match(formatCatalogDiff(dIdx), /skipIndexes changed \(0 -> 1\)/);

  // constraints drift (ASSUME / unrecognized CHECK does not alter column domain, still detected!)
  const withConstr = mkSnap({ ddlExtra: ", CONSTRAINT c_ass ASSUME amount >= 0" });
  const dConstr = diffCatalogs(base, withConstr);
  assert.equal(dConstr.hasDiff, true);
  assert.equal(dConstr.changedTables[0]?.constraintsChanged?.from.length, 0);
  assert.equal(dConstr.changedTables[0]?.constraintsChanged?.to.length, 1);
  assert.match(formatCatalogDiff(dConstr), /constraints changed \(0 -> 1\)/);

  // roles drift (annotated roles)
  const withRoles = mkSnap({ annotations: [{ database: "app", table: "events", roles: { eventTime: "ts", entityKeys: ["id"] } }] });
  const dRoles = diffCatalogs(base, withRoles);
  assert.equal(dRoles.hasDiff, true);
  assert.ok(dRoles.changedTables[0]?.rolesChanged);
  assert.match(formatCatalogDiff(dRoles), /roles changed/);

  // overlays drift (measures, dimensions, relations, unique)
  const evRef = tableRef("app", "events", { id: t.UInt64, ts: t.DateTime("UTC"), acct: t.String, amount: t.Float64 });
  const semOverlay = semanticOverlay(
    { app: { events: evRef } },
    {
      app: {
        events: {
          measures: { total_amt: (r) => r.amount.sum() },
          dimensions: { is_positive: (r) => r.amount.gt(0) },
          unique: [["id"]],
        },
      },
    },
  );
  const withOverlays = mkSnap({ semantics: semOverlay });
  const dOverlays = diffCatalogs(base, withOverlays);
  assert.equal(dOverlays.hasDiff, true);
  assert.deepEqual(dOverlays.changedTables[0]?.overlaysChanged, { measures: true, dimensions: true, unique: true });
  assert.match(formatCatalogDiff(dOverlays), /overlays changed \(measures, dimensions, unique\)/);

  // relations overlay drift
  const withRelation = {
    ...withOverlays,
    tables: withOverlays.tables.map((tb) => ({
      ...tb,
      relations: [{ name: "self_rel", to: { database: "app", table: "events" }, on: [["id", "id"] as const], expect: "1:1" as const }],
    })),
  };
  const dRel = diffCatalogs(withOverlays, withRelation);
  assert.equal(dRel.hasDiff, true);
  assert.deepEqual(dRel.changedTables[0]?.overlaysChanged, { relations: true });
  assert.match(formatCatalogDiff(dRel), /overlays changed \(relations\)/);

  // Key-order invariance: re-ordered JSON keys produce zero false drift
  const reordered = JSON.parse(
    JSON.stringify({
      ...withRoles,
      tables: withRoles.tables.map((tb) => ({
        ...tb,
        roles: { annotated: { entityKeys: tb.roles.annotated.entityKeys, eventTime: tb.roles.annotated.eventTime }, inferred: tb.roles.inferred },
      })),
    }),
  );
  assert.equal(diffCatalogs(withRoles, reordered).hasDiff, false);
});

test("L10, L11 [fixture]: #675 (decision 0227) diffCatalogs() classifies additive Enum8/Enum16 label additions as non-breaking while keeping removals, renames, renumberings, and width/nullability changes breaking", () => {
  const mkEnumSnap = (colType: string, ddlExtra = "") =>
    snapshotOf({
      serverVersion: "26.8.1",
      pulledAt: "2026-12-20T00:00:00Z",
      tables: [
        {
          database: "app",
          name: "orders",
          engine: "MergeTree",
          comment: "",
          sorting_key: "id",
          primary_key: "id",
          partition_key: "",
          sampling_key: "",
          rows: "0",
          bytes: "0",
          definition: `CREATE TABLE app.orders (id UInt64, status ${colType}${ddlExtra}) ENGINE = MergeTree ORDER BY id`,
        },
      ],
      columns: [
        { database: "app", table: "orders", name: "id", ordinal: "1", type: "UInt64", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0", compressed: "0" },
        { database: "app", table: "orders", name: "status", ordinal: "2", type: colType, comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0", compressed: "0" },
      ],
      stats: false,
    });

  // 1. Additive Enum8 / Enum16 label additions (appended, prepended/interleaved codes, and wrapped) -> hasDiff: true, hasBreaking: false!
  const additivePairs: readonly [string, string, string][] = [
    ["Enum8 direct", "Enum8('open' = 1, 'closed' = 2)", "Enum8('open' = 1, 'closed' = 2, 'pending' = 3)"],
    ["Enum8 prepended + appended codes", "Enum8('open' = 1, 'closed' = 2)", "Enum8('draft' = 0, 'open' = 1, 'closed' = 2, 'pending' = 3)"],
    ["Enum16 direct", "Enum16('a' = 1, 'b' = 2)", "Enum16('a' = 1, 'b' = 2, 'c' = 500)"],
    ["Nullable(Enum8)", "Nullable(Enum8('open' = 1, 'closed' = 2))", "Nullable(Enum8('open' = 1, 'closed' = 2, 'pending' = 3))"],
    ["LowCardinality(Enum8)", "LowCardinality(Enum8('open' = 1, 'closed' = 2))", "LowCardinality(Enum8('open' = 1, 'closed' = 2, 'pending' = 3))"],
    ["Array(Enum8)", "Array(Enum8('open' = 1, 'closed' = 2))", "Array(Enum8('open' = 1, 'closed' = 2, 'pending' = 3))"],
    ["Map(String, Enum8)", "Map(String, Enum8('open' = 1, 'closed' = 2))", "Map(String, Enum8('open' = 1, 'closed' = 2, 'pending' = 3))"],
    ["Tuple(Int32, Enum8)", "Tuple(Int32, Enum8('open' = 1, 'closed' = 2))", "Tuple(Int32, Enum8('open' = 1, 'closed' = 2, 'pending' = 3))"],
  ];
  for (const [label, before, after] of additivePairs) {
    const diff = diffCatalogs(mkEnumSnap(before), mkEnumSnap(after));
    assert.equal(diff.hasDiff, true, `${label}: expected hasDiff=true`);
    assert.equal(diff.hasBreaking, false, `${label}: expected hasBreaking=false`);
    assert.equal(diff.changedTables[0]?.changedColumns[0]?.breakingReason, undefined, `${label}: expected no breakingReason`);
    assert.doesNotMatch(formatCatalogDiff(diff), /\[BREAKING\]/, `${label}: formatted diff must not include [BREAKING]`);
  }

  // 2. Breaking Enum changes -> hasBreaking: true!
  const breakingPairs: readonly [string, string, string][] = [
    ["removed label", "Enum8('open' = 1, 'closed' = 2)", "Enum8('open' = 1)"],
    ["renamed label", "Enum8('open' = 1, 'closed' = 2)", "Enum8('open' = 1, 'done' = 2)"],
    ["renumbered code", "Enum8('open' = 1, 'closed' = 2)", "Enum8('open' = 1, 'closed' = 3)"],
    ["Enum8 -> Enum16 width change", "Enum8('open' = 1, 'closed' = 2)", "Enum16('open' = 1, 'closed' = 2, 'pending' = 3)"],
    ["Enum16 -> Enum8 width change", "Enum16('open' = 1, 'closed' = 2)", "Enum8('open' = 1, 'closed' = 2)"],
    ["non-null -> Nullable", "Enum8('open' = 1, 'closed' = 2)", "Nullable(Enum8('open' = 1, 'closed' = 2, 'pending' = 3))"],
    ["Nullable -> non-null", "Nullable(Enum8('open' = 1, 'closed' = 2))", "Enum8('open' = 1, 'closed' = 2, 'pending' = 3)"],
    ["Enum -> String", "Enum8('open' = 1, 'closed' = 2)", "String"],
    ["Array(Enum8) removed label", "Array(Enum8('open' = 1, 'closed' = 2))", "Array(Enum8('open' = 1))"],
  ];
  for (const [label, before, after] of breakingPairs) {
    const diff = diffCatalogs(mkEnumSnap(before), mkEnumSnap(after));
    assert.equal(diff.hasDiff, true, `${label}: expected hasDiff=true`);
    assert.equal(diff.hasBreaking, true, `${label}: expected hasBreaking=true`);
    assert.ok(diff.changedTables[0]?.changedColumns[0]?.breakingReason, `${label}: expected breakingReason`);
    assert.match(formatCatalogDiff(diff), /\[BREAKING\]/, `${label}: formatted diff must include [BREAKING]`);
  }

  // 3. Additive Enum combined with closed-domain value removal remains breaking
  const snapA = mkEnumSnap("Enum8('open' = 1, 'closed' = 2)");
  const snapBAdd = mkEnumSnap("Enum8('open' = 1, 'closed' = 2, 'pending' = 3)");
  const snapBNarrowedClosed: typeof snapBAdd = {
    ...snapBAdd,
    tables: snapBAdd.tables.map((tb) => ({
      ...tb,
      columns: tb.columns.map((c) =>
        c.name === "status"
          ? { ...c, domain: { list: { standing: "closed" as const, sources: ["type" as const], values: [{ value: "open" }] } } }
          : c,
      ),
    })),
  };
  const narrowDiff = diffCatalogs(snapA, snapBNarrowedClosed);
  assert.equal(narrowDiff.hasBreaking, true, "removing closed domain values must remain breaking even on additive Enum type");
});

test("§4.1, §4.6, L10 [fixture]: Wave B2 parses ParameterizedView parameters, emits dictionary types, moduleOf, fromDdl, sameSnapshotContent, and mergeSnapshots", () => {
  // 1. ParameterizedView parameter extraction (ignores JSON literals, deduplicates, handles nested types)
  const pvDef =
    "CREATE VIEW analytics.user_events AS " +
    "SELECT id, user_id, {'k': 'v'} AS meta FROM analytics.events " +
    "WHERE user_id = {user_id:UInt64} AND ts >= {since:DateTime64(3, 'UTC')} " +
    "AND hasAny(tags, {tags:Array(String)}) AND user_id != {user_id:UInt64}";
  const pvMeta = viewMetaOf("analytics", pvDef, "ParameterizedView");
  assert.deepEqual(pvMeta?.parameters, [
    ["user_id", "UInt64"],
    ["since", "DateTime64(3, 'UTC')"],
    ["tags", "Array(String)"],
  ]);
  assert.deepEqual(pvMeta?.sources, [{ database: "analytics", table: "events" }]);

  // 2. fromDdl() offline parsing: complex types, DEFAULT/MATERIALIZED/ALIAS/EPHEMERAL, comments, keys, dict, parameterized view
  const ddl = `
    -- Initial setup
    SET allow_experimental_object_type = 1;
    CREATE DATABASE IF NOT EXISTS analytics;
    USE analytics;
    CREATE OR REPLACE TABLE events (
      id UInt64 COMMENT 'Primary event id',
      ts DateTime64(3,'UTC') DEFAULT now64(3),
      day Date MATERIALIZED toDate(ts),
      label String ALIAS concat('ev:', toString(id)),
      secret_in String EPHEMERAL,
      amount Decimal(18,2),
      kind Enum8('click'=1,'refund'=-1),
      region LowCardinality(Nullable(String)),
      tags Array(String),
      props Map(String,Int64),
      coord Tuple(x Float64, y Float64),
      payload JSON(max_dynamic_paths = 64),
      INDEX idx_region region TYPE bloom_filter GRANULARITY 2,
      CONSTRAINT amount_pos CHECK amount >= 0
    ) ENGINE = MergeTree()
    PARTITION BY toYYYYMM(ts)
    PRIMARY KEY (id)
    ORDER BY (id, ts)
    COMMENT 'Core events table';

    /* Dictionary with flat key */
    CREATE OR REPLACE DICTIONARY IF NOT EXISTS ref.country_dict (
      code UInt8,
      name String DEFAULT 'unknown'
    ) PRIMARY KEY code
    SOURCE(NULL())
    LAYOUT(FLAT())
    LIFETIME(0)
    COMMENT 'ISO country lookup';

    CREATE VIEW events_by_kind (id UInt64, kind Enum8('click'=1,'refund'=-1)) AS
    SELECT id, kind FROM analytics.events WHERE kind = {target_kind:String};
  `;
  const snap1 = fromDdl(ddl);
  const snap2 = fromDdl(ddl);
  assert.equal(snap1.pulledAt, "1970-01-01T00:00:00Z", "fromDdl() default pulledAt must be deterministic (L10)");
  assert.equal(snap1.catalogVersion, snap2.catalogVersion);
  assert.equal(sameSnapshotContent(snap1, { ...snap2, pulledAt: "2026-12-31T08:00:00Z" }), true);

  const events = snap1.tables.find((tb) => tb.database === "analytics" && tb.table === "events")!;
  assert.ok(events);
  assert.equal(events.engine, "MergeTree");
  assert.equal(events.comment, "Core events table");
  assert.equal(events.partitionKey, "toYYYYMM(ts)");
  assert.deepEqual(events.primaryKey, ["id"]);
  assert.deepEqual(events.sortingKey, ["id", "ts"]);
  assert.equal(events.columns.some((c) => c.name === "secret_in"), false, "EPHEMERAL column must be omitted from readable columns");
  assert.equal(events.columns.find((c) => c.name === "ts")?.defaultKind, "DEFAULT");
  assert.equal(events.columns.find((c) => c.name === "day")?.defaultKind, "MATERIALIZED");
  assert.equal(events.columns.find((c) => c.name === "label")?.defaultKind, "ALIAS");
  assert.equal(events.columns.find((c) => c.name === "amount")?.dtype.kind, "decimal");
  assert.equal(events.columns.find((c) => c.name === "kind")?.dtype.kind, "enum");
  assert.equal(events.columns.find((c) => c.name === "ts")?.dtype.kind, "datetime64");
  assert.equal(events.columns.find((c) => c.name === "region")?.dtype.kind, "lowCardinality");
  assert.equal(events.columns.find((c) => c.name === "tags")?.dtype.kind, "array");
  assert.equal(events.columns.find((c) => c.name === "props")?.dtype.kind, "map");
  assert.equal(events.columns.find((c) => c.name === "coord")?.dtype.kind, "tuple");
  assert.equal(events.columns.find((c) => c.name === "payload")?.dtype.kind, "json");
  assert.equal(events.skipIndexes?.length, 1);
  assert.equal(events.constraints.length, 1);

  const pv = snap1.tables.find((tb) => tb.database === "analytics" && tb.table === "events_by_kind")!;
  assert.equal(pv.engine, "ParameterizedView");
  assert.equal(pv.isView, true);
  assert.deepEqual(pv.viewMeta?.parameters, [["target_kind", "String"]]);
  assert.equal(snap1.dictionaries.length, 1);
  assert.equal(snap1.dictionaries[0]!.database, "ref");
  assert.equal(snap1.dictionaries[0]!.name, "country_dict");
  assert.deepEqual(snap1.dictionaries[0]!.keys, [["code", "UInt8"]]);
  // Validated by catalog() runtime loader (verifies ViewMeta.parameters + catalogVersion)
  catalog(snap1);

  // 3. Dictionary declarations + ParameterizedView parameters in typesOf(), typesDirOf(), and moduleOf()
  const dts = typesOf(snap1, { typeName: "AppDb", contracts: "@chdf/chdf" });
  assert.match(dts, /export type AppDbDictionaries =/);
  assert.match(dts, /country_dict:/);
  assert.match(dts, /readonly code: ColType<TInt<8, false>, false>;/);
  assert.match(dts, /readonly name: ColType<TStr, false>;/);
  assert.match(dts, /Parameters: target_kind: String/);
  assert.match(dts, /`ref\.country_dict` · Dictionary \(FLAT\) · keys: code \(UInt8\)/);

  const dirFiles = typesDirOf(snap1, { typeName: "AppDb", contracts: "@chdf/chdf" });
  assert.ok(dirFiles["ref.d.ts"], "dictionary-only database must emit its own .d.ts module");
  assert.match(dirFiles["ref.d.ts"]!, /export type AppDb_refDictionaries =/);
  assert.match(dirFiles["index.d.ts"]!, /export type AppDbDictionaries =/);
  assert.match(dirFiles["index.d.ts"]!, /ref: AppDb_refDictionaries;/);

  const modText = moduleOf(snap1, { typeName: "AppDb", contracts: "@chdf/chdf" });
  assert.match(modText, /import \{ catalog, connect \} from "@chdf\/chdf";/);
  assert.match(modText, /export type AppDb =/);
  assert.match(modText, /export type AppDbDictionaries =/);
  assert.match(modText, /export const snapshot: CatalogSnapshot =/);
  assert.match(modText, /export const db: Catalog<AppDb>\["db"\] = catalog<AppDb>\(snapshot\)\.db;/);
  assert.match(modText, /export function connectCatalog\(options: Omit<ConnectOptions, "snapshot">\): Promise<Connection<AppDb>>/);

  // 4. Inline PRIMARY KEY inside CREATE TABLE column list
  const inlinePk = fromDdl("CREATE TABLE default.kv (k String, v Int32, PRIMARY KEY (k)) ENGINE = MergeTree ORDER BY k;");
  assert.deepEqual(inlinePk.tables[0]!.primaryKey, ["k"]);
  assert.equal(inlinePk.tables[0]!.columns.find((c) => c.name === "k")?.keys.primary, true);

  // 5. mergeSnapshots() preserves unrelated databases and updates matching tables
  const extra = fromDdl("CREATE TABLE billing.invoices (inv_id UInt64, total Float64) ENGINE = MergeTree ORDER BY inv_id;");
  const merged = mergeSnapshots(snap1, extra);
  assert.deepEqual(
    merged.tables.map((tb) => `${tb.database}.${tb.table}`),
    ["analytics.events", "analytics.events_by_kind", "billing.invoices"],
  );
  assert.equal(merged.dictionaries.length, 1);
  assert.equal(sameSnapshotContent(snap1, merged), false);
  catalog(merged);
});

test("§4.1, §4.6, L10 [fixture]: snapshotOf(), catalog(), typesOf(), and typesDirOf() support optional ClickHouse 26.11 system.functions.signature (ADR 0245)", () => {
  assert.match(FUNCTIONS_WITH_SIGNATURE_SQL, /\bsignature\b/);
  assert.doesNotMatch(STATEMENTS.functions, /\bsignature\b/);

  const baseTables: Row[] = [
    {
      database: "app",
      name: "events",
      engine: "MergeTree",
      comment: "",
      sorting_key: "id",
      primary_key: "id",
      partition_key: "",
      sampling_key: "",
      rows: "0",
      bytes: "0",
      definition: "CREATE TABLE app.events (id UInt64) ENGINE = MergeTree ORDER BY id",
    },
  ];
  const baseCols: Row[] = [
    {
      database: "app",
      table: "events",
      name: "id",
      ordinal: "1",
      type: "UInt64",
      comment: "",
      default_kind: "",
      sorting: "1",
      primary: "1",
      partition: "0",
      sampling: "0",
      compressed: "0",
    },
  ];

  // Without signature column (ClickHouse 26.8 LTS): signatures property omitted entirely
  const snap268 = snapshotOf({
    serverVersion: "26.8.51.4",
    pulledAt: "2027-01-01T00:00:00Z",
    tables: baseTables,
    columns: baseCols,
    functions: [
      { name: "abs", aggregate: "0" },
      { name: "sum", aggregate: "1" },
    ],
    combinators: [{ name: "If" }],
  });
  assert.equal("signatures" in snap268.functions!, false);
  const dts268 = typesOf(snap268, { typeName: "Db268", contracts: "@chdf/chdf", functions: true });
  assert.doesNotMatch(dts268, /readonly signatures:/);
  catalog(snap268);

  // With signature column (ClickHouse 26.11+ / 26.12): non-empty signatures attached & emitted
  const snap2612 = snapshotOf({
    serverVersion: "26.12.3.7",
    pulledAt: "2027-01-01T00:00:00Z",
    tables: baseTables,
    columns: baseCols,
    functions: [
      { name: "abs", aggregate: "0", signature: "(Number) -> Number" },
      { name: "noSig", aggregate: "0", signature: "" },
      { name: "sum", aggregate: "1", signature: "(Number) -> Number" },
    ],
    combinators: [{ name: "If" }],
  });
  assert.deepEqual(snap2612.functions?.signatures, {
    abs: "(Number) -> Number",
    sum: "(Number) -> Number",
  });
  catalog(snap2612);

  const dts2612 = typesOf(snap2612, { typeName: "Db2612", contracts: "@chdf/chdf", functions: true });
  assert.match(dts2612, /readonly signatures: \{/);
  assert.match(dts2612, /readonly abs: "\(Number\) -> Number";/);
  assert.match(dts2612, /readonly sum: "\(Number\) -> Number";/);

  const dir2612 = typesDirOf(snap2612, { typeName: "Db2612", contracts: "@chdf/chdf", functions: true });
  assert.match(dir2612["index.d.ts"]!, /readonly signatures: \{/);
  assert.match(dir2612["index.d.ts"]!, /readonly abs: "\(Number\) -> Number";/);

  // Malformed signatures entry rejected loudly by catalog()
  assert.throws(
    () =>
      catalog({
        ...snap2612,
        functions: { ...snap2612.functions!, signatures: { bad: 123 as unknown as string } },
      }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-IR",
  );
});







