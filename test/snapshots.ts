// Snapshots for the catalog's tests: small ones made here, a generator of them
// for the L14 property, and the hostile ones `catalog()` must refuse.
//
// A snapshot is data from outside the program (spec §4.1), so the corpus is
// what test/permalinks.ts is for plans: prototype pollution, wrong types, extra
// and missing fields, SQL in every string, sizes, getters and proxies. Each is
// refused whole, by `E-IR` or by `E-CATALOG-SIZE`, and nothing in it runs.

import type { CatalogSnapshot, ColumnInfo, Domain, TableInfo } from "../spec/contracts.ts";
import { versionOf } from "../src/catalog.ts";
import { domainOf, dtypeOf } from "../src/pull.ts";

export const KEYS = { sorting: false, primary: false, partition: false, sampling: false } as const;

/** A column as `chdf pull` writes one: its type's own domain, or the declared list given. */
export function column(name: string, typeText: string, position: number, declared?: readonly string[]): ColumnInfo {
  const dtype = dtypeOf(typeText);
  const own = domainOf(name, dtype);
  const domain: Domain = declared && !own.list ? { list: { standing: "declared", sources: ["constraint"], values: declared.map((value) => ({ value })) } } : own;
  return { name, position, typeText, dtype, keys: KEYS, domain };
}

export type Columns = readonly (readonly [name: string, typeText: string, declared?: readonly string[]])[];

export function table(database: string, name: string, columns: Columns): TableInfo {
  return { database, table: name, engine: "Memory", sortingKey: [], primaryKey: [], columns: columns.map(([column_, type, declared], i) => column(column_, type, i + 1, declared)), constraints: [], roles: { inferred: {}, annotated: {} } };
}

/** A snapshot of `tables`, with the version of exactly those tables. */
export function snapshotOf(tables: readonly TableInfo[], pulledAt = "2026-11-26T12:00:00Z"): CatalogSnapshot {
  return { snapshotVersion: "0.5", serverVersion: "26.8.1.1", pulledAt, catalogVersion: versionOf(tables), tables, dictionaries: [] };
}

/** One table, `shop.orders`, with one column of each standing. */
export const ORDERS: Columns = [
  ["id", "UInt32"],
  ["status", "Enum8('new' = 1, 'filled' = 2)"],
  ["tier", "String", ["gold", "silver"]],
  ["size", "UInt8", ["1", "2", "3"]],
  ["note", "Nullable(String)"],
  ["ok", "Bool"],
];
export const shop = (): CatalogSnapshot => snapshotOf([table("shop", "orders", ORDERS)]);

// ---- hostile snapshots ---------------------------------------------------------------------

export interface Hostile {
  readonly what: string;
  /** The snapshot, made anew each time: some of them count what was run. */
  readonly make: () => unknown;
  readonly code: "E-IR" | "E-CATALOG-SIZE";
  /** What the refusal must say, where the case is there for one rule and could be refused by another. */
  readonly why?: RegExp;
}

/** What ran while a hostile snapshot was read. It must stay at zero. */
export const ran = { count: 0 };
const boom = (): never => {
  ran.count++;
  throw new Error("this must not run");
};

type Json = Record<string, unknown>;
/** A deep copy that can be changed: the snapshot of the shop, as JSON gives it. */
const fresh = (): Json => JSON.parse(JSON.stringify(shop())) as Json;
const at = (root: unknown, path: readonly (string | number)[]): Json => path.reduce<unknown>((value, key) => (value as Record<string | number, unknown>)[key], root) as Json;
/** The snapshot with one change made to it. */
const changed = (what: string, change: (snapshot: Json) => unknown, code: Hostile["code"] = "E-IR"): Hostile => ({
  what,
  code,
  make: () => {
    const snapshot = fresh();
    return change(snapshot) ?? snapshot;
  },
});
const TABLE = ["tables", 0] as const;
const col = (i: number): readonly (string | number)[] => [...TABLE, "columns", i];
/** The same change, with the version made right again: what is refused is then the change, not the hash. */
const reversioned = (snapshot: Json): void => void (snapshot["catalogVersion"] = versionOf(snapshot["tables"] as TableInfo[]));
const retyped = (what: string, i: number, typeText: string, dtype: unknown, code: Hostile["code"] = "E-IR"): Hostile =>
  changed(what, (s) => {
    Object.assign(at(s, col(i)), { typeText, dtype });
    reversioned(s);
  }, code);

/**
 * The Enum column of the shop spelt `typeText`, with the dtype and the closed list that agree with it, and the version
 * recomputed: if it is refused, only its spelling can be why (decision 0033).
 */
const respelt = (what: string, typeText: string, bits: 8 | 16, members: readonly (readonly [string, number])[], why: RegExp): Hostile => ({
  ...changed(what, (s) => {
    Object.assign(at(s, col(1)), { typeText, dtype: { kind: "enum", bits, members }, domain: { list: { standing: "closed", sources: ["type"], values: members.map(([value]) => ({ value })) } } });
    reversioned(s);
  }),
  why,
});

const nested = (depth: number): unknown => {
  let dtype: unknown = { kind: "string" };
  for (let i = 0; i < depth; i++) dtype = { kind: "array", item: dtype };
  return dtype;
};

/** Type text that is no type: what a snapshot may say an opaque column is. test/catalog.test.ts holds each to arriving nowhere. */
export const NO_TYPE = ["'; DROP TABLE shop.orders --", "`", "x` AS y, (SELECT 1) AS `z", "{p:String}", "\0", "/* */", "a\nb", "String); DROP TABLE shop.orders --", "Tuple(a UInt8); DROP", ""];

export const hostile: readonly Hostile[] = [
  // ---- not a snapshot at all
  ...[null, undefined, 1, "a snapshot", true, [], () => shop(), Symbol("s"), 1n].map((value): Hostile => ({ what: `not an object: ${typeof value === "object" ? JSON.stringify(value) : typeof value}`, make: () => value, code: "E-IR" })),
  { what: "JSON text, which loadPlan reads and catalog does not", make: () => JSON.stringify(shop()), code: "E-IR" },
  changed("a snapshot of another version", (s) => void (s["snapshotVersion"] = "0.6")),
  changed("a snapshot of an older version", (s) => void (s["snapshotVersion"] = "0.4")),
  changed("no version", (s) => void delete s["snapshotVersion"]),
  changed("a version that is a number", (s) => void (s["snapshotVersion"] = 0.5)),

  // ---- fields: one too many, one too few, the wrong kind
  changed("a field the contracts do not name", (s) => void (s["sealed"] = true)),
  changed("a table with a field the contracts do not name", (s) => void (at(s, TABLE)["sql"] = "SELECT 1")),
  changed("a column with a field the contracts do not name", (s) => void (at(s, col(0))["rt"] = { kind: "any" })),
  changed("a domain with a field the contracts do not name", (s) => void (at(s, [...col(0), "domain"])["observed"] = {})),
  changed("no tables", (s) => void delete s["tables"]),
  changed("no dictionaries", (s) => void delete s["dictionaries"]),
  changed("tables that are an object", (s) => void (s["tables"] = { 0: at(s, TABLE), length: 1 })),
  changed("a table that is a list", (s) => void ((s["tables"] as unknown[])[0] = [])),
  changed("a column with no type", (s) => void delete at(s, col(0))["typeText"]),
  changed("a column with no dtype", (s) => void delete at(s, col(0))["dtype"]),
  changed("a column with no domain", (s) => void delete at(s, col(0))["domain"]),
  changed("a column with no keys", (s) => void delete at(s, col(0))["keys"]),
  changed("a position that is text", (s) => void (at(s, col(0))["position"] = "1")),
  changed("a position that is negative", (s) => void (at(s, col(0))["position"] = -1)),
  changed("a key flag that is 1", (s) => void (at(s, [...col(0), "keys"])["sorting"] = 1)),
  changed("a default kind the contracts do not name", (s) => void (at(s, col(0))["defaultKind"] = "EPHEMERAL")),
  changed("a constraint of another kind", (s) => void (at(s, TABLE)["constraints"] = [{ name: "c", kind: "unique", expression: "id", recognised: false }])),
  changed("roles that are missing", (s) => void delete at(s, TABLE)["roles"]),
  changed("roles with a role the contracts do not name", (s) => void (at(s, [...TABLE, "roles"])["inferred"] = { sortKey: ["id"] })),
  changed("pulledAt that is not an instant", (s) => void (s["pulledAt"] = "yesterday")),
  changed("pulledAt with no zone", (s) => void (s["pulledAt"] = "2026-11-26T12:00:00")),
  changed("pulledAt that carries SQL", (s) => void (s["pulledAt"] = "2026-11-26T12:00:00Z'; DROP TABLE x --")),
  changed("pulledAt that is a Date", (s) => void (s["pulledAt"] = new Date(0))),

  // ---- names: every one reaches SQL quoted, and has to be a name first
  changed("a table with no name", (s) => {
    at(s, TABLE)["table"] = "";
    reversioned(s);
  }),
  changed("a database whose name holds a NUL", (s) => {
    at(s, TABLE)["database"] = "sh\0op";
    reversioned(s);
  }),
  changed("a table whose name has no UTF-8 encoding", (s) => {
    at(s, TABLE)["table"] = "\ud800";
    reversioned(s);
  }),
  changed("a table with the reserved prefix", (s) => {
    at(s, TABLE)["table"] = "_chdf_0";
    reversioned(s);
  }),
  changed("a column whose name is a number", (s) => void (at(s, col(0))["name"] = 2024)),
  changed("a column named twice", (s) => {
    at(s, col(1))["name"] = "id";
    reversioned(s);
  }),
  changed("a table listed twice", (s) => {
    (s["tables"] as unknown[]).push(at(s, TABLE));
    reversioned(s);
  }),
  changed("a table with no column", (s) => {
    at(s, TABLE)["columns"] = [];
    reversioned(s);
  }),

  // ---- types: the text is what reaches SQL, and it is the text this build writes for the dtype
  retyped("an opaque type whose text has no UTF-8 encoding", 0, "\ud800", { kind: "opaque", text: "\ud800" }),
  retyped("a type whose text and dtype disagree", 0, "String", { kind: "int", bits: 32, signed: false }),
  retyped("a type whose text is spelt another way than the server spells it", 0, "decimal(18,4)", { kind: "decimal", precision: 18, scale: 4 }),
  retyped("an opaque dtype whose text is another type", 0, "String", { kind: "opaque", text: "UInt8" }),
  retyped("a dtype of a kind the contracts do not name", 0, "Variant(String, UInt8)", { kind: "variant" }),
  retyped("a dtype with a field the contracts do not name", 0, "String", { kind: "string", hint: ["a"] }),
  retyped("an integer of 12 bits", 0, "UInt12", { kind: "int", bits: 12, signed: false }),
  retyped("a decimal wider than the server has", 0, "Decimal(100, 4)", { kind: "decimal", precision: 100, scale: 4 }),
  retyped("a time of precision 12", 0, "DateTime64(12)", { kind: "datetime64", precision: 12 }),
  retyped("a time zone that ends the type", 0, "DateTime('UTC') --')", { kind: "datetime", timezone: "UTC') --" }),
  retyped("an Enum with no label", 0, "Enum8()", { kind: "enum", bits: 8, members: [] }),
  retyped("an Enum with a label twice", 0, "Enum8('a' = 1, 'a' = 2)", { kind: "enum", bits: 8, members: [["a", 1], ["a", 2]] }),
  retyped("an Enum whose value is not a whole number", 0, "Enum8('a' = 1.5)", { kind: "enum", bits: 8, members: [["a", 1.5]] }),
  retyped("an Enum8 with a value its eight bits cannot hold", 0, "Enum8('a' = 300)", { kind: "enum", bits: 8, members: [["a", 300]] }),
  retyped("an Enum whose value is text", 0, "Enum8('a' = 1)", { kind: "enum", bits: 8, members: [["a", "1"]] }),
  retyped("an Enum whose label is a number", 0, "Enum8('1' = 1)", { kind: "enum", bits: 8, members: [[1, 1]] }),
  // An Enum is held to the spelling the server writes (decision 0033): labels in the order of their numbers, each number once.
  respelt("an Enum whose labels are out of the order of their numbers", "Enum8('filled' = 2, 'new' = 1)", 8, [["filled", 2], ["new", 1]], /in the order of their numbers/),
  respelt("an Enum with a number twice", "Enum8('new' = 1, 'filled' = 1)", 8, [["new", 1], ["filled", 1]], /in the order of their numbers, each number once/),
  respelt("an Enum16 with a value its sixteen bits cannot hold", "Enum16('new' = -32769, 'filled' = 2)", 16, [["new", -32769], ["filled", 2]], /from -32768 to 32767/),
  retyped("a Nullable of a Nullable", 0, "Nullable(Nullable(String))", { kind: "nullable", inner: { kind: "nullable", inner: { kind: "string" } } }),
  retyped("a Nullable of an Array", 0, "Nullable(Array(String))", { kind: "nullable", inner: { kind: "array", item: { kind: "string" } } }),
  retyped("a type nested deeper than any type is", 0, "String", nested(100_000), "E-CATALOG-SIZE"),

  // ---- domains: only a type closes one, and nothing observed is a column's domain (L14)
  changed("a closed list on a String", (s) => void (at(s, col(0))["domain"] = { list: { standing: "closed", sources: ["type"], values: [{ value: "1" }] } })),
  changed("a String with a declared list that says it is the type's", (s) => void (at(s, col(2))["domain"] = { list: { standing: "declared", sources: ["type"], values: [{ value: "gold" }] } })),
  changed("an Enum with no list", (s) => void (at(s, col(1))["domain"] = {})),
  changed("an Enum with a declared list", (s) => void (at(s, col(1))["domain"] = { list: { standing: "declared", sources: ["constraint"], values: [{ value: "new" }, { value: "filled" }] } })),
  changed("an Enum whose closed list has a label more", (s) => void (at(s, col(1))["domain"] = { list: { standing: "closed", sources: ["type"], values: [{ value: "new" }, { value: "filled" }, { value: "cancelled" }] } })),
  changed("an Enum whose closed list has a label fewer", (s) => void (at(s, col(1))["domain"] = { list: { standing: "closed", sources: ["type"], values: [{ value: "new" }] } })),
  changed("an Enum whose closed list is in another order", (s) => void (at(s, col(1))["domain"] = { list: { standing: "closed", sources: ["type"], values: [{ value: "filled" }, { value: "new" }] } })),
  changed("a Bool whose closed list is yes and no", (s) => void (at(s, col(5))["domain"] = { list: { standing: "closed", sources: ["type"], values: [{ value: "yes" }, { value: "no" }] } })),
  changed("an observed list as a column's domain", (s) => void (at(s, col(2))["domain"] = { list: { standing: "observed", sources: ["observation"], values: [{ value: "gold" }], observed: { at: "2026-11-26T12:00:00Z", identity: "default", complete: true } } })),
  changed("a declared list whose source is an observation", (s) => void (at(s, col(2))["domain"] = { list: { standing: "declared", sources: ["observation"], values: [{ value: "gold" }] } })),
  changed("an observed range as a column's domain", (s) => void (at(s, col(0))["domain"] = { range: { standing: "observed", min: "1" } })),
  changed("a listed value that is a number", (s) => void (at(s, col(2))["domain"] = { list: { standing: "declared", sources: ["constraint"], values: [{ value: 1 }] } })),
  changed("a listed value with no UTF-8 encoding", (s) => void (at(s, col(2))["domain"] = { list: { standing: "declared", sources: ["constraint"], values: [{ value: "\ud800" }] } })),

  // ---- the version is the hash of the tables, and nothing else is
  changed("a version that is not the hash of its tables", (s) => void (s["catalogVersion"] = "0".repeat(32))),
  changed("a version left as it was when a type changed", (s) => void Object.assign(at(s, col(0)), { typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false } })),
  changed("a version left as it was when a column was renamed", (s) => void (at(s, col(0))["name"] = "number")),

  // ---- prototypes: only plain data is read
  changed("a snapshot that is an instance of a class", (s) => Object.assign(new (class Snapshot {})(), s)),
  changed("a snapshot whose fields are inherited", (s) => Object.create(s)),
  changed("a table whose fields are inherited", (s) => void ((s["tables"] as unknown[])[0] = Object.create(at(s, TABLE)))),
  changed("a column that is an instance of a class", (s) => void ((at(s, TABLE)["columns"] as unknown[])[0] = Object.assign(new (class Column {})(), at(s, col(0))))),
  changed("a snapshot with an own __proto__ field, as JSON.parse makes one", (s) => JSON.parse(JSON.stringify(s).replace('"snapshotVersion"', '"__proto__":{"polluted":true},"snapshotVersion"'))),
  changed("a dtype with an own __proto__ field", (s) => void ((at(s, TABLE)["columns"] as Json[])[0]!["dtype"] = JSON.parse('{"kind":"int","bits":32,"signed":false,"__proto__":{"kind":"opaque"}}'))),
  changed("columns that are a list with a prototype of its own", (s) => void (at(s, TABLE)["columns"] = Object.setPrototypeOf({ 0: at(s, col(0)), length: 1 }, Array.prototype))),

  // ---- code: nothing in a snapshot runs
  changed("a getter for the tables", (s) => Object.defineProperty(s, "tables", { get: boom, enumerable: true })),
  changed("a getter for a column's type", (s) => void Object.defineProperty(at(s, col(0)), "typeText", { get: boom, enumerable: true })),
  changed("a getter in a dtype", (s) => void Object.defineProperty(at(s, [...col(1), "dtype"]), "members", { get: boom, enumerable: true })),
  changed("a getter for the length of a list", (s) => void Object.defineProperty(at(s, TABLE)["columns"] as object, "0", { get: boom, enumerable: true })),
  changed("a name that is an object with toString", (s) => void (at(s, TABLE)["table"] = { toString: boom, valueOf: boom, toJSON: boom })),
  changed("a type that is an object with toString", (s) => void (at(s, col(0))["typeText"] = { toString: boom, valueOf: boom, [Symbol.toPrimitive]: boom })),
  changed("a version that is an object with toJSON", (s) => void (s["catalogVersion"] = { toJSON: boom, toString: boom })),
  changed("a proxy whose every trap throws", (s) => new Proxy(s, { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, getPrototypeOf: boom })),
  changed("a table that is a proxy whose every trap throws", (s) => void ((s["tables"] as unknown[])[0] = new Proxy(at(s, TABLE), { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, getPrototypeOf: boom }))),
  changed("a proxy that throws something that is not an error", (s) => new Proxy(s, { ownKeys: () => { throw { toString: boom, message: { toString: boom } }; } })),
  changed("a revoked proxy", (s) => {
    const { proxy, revoke } = Proxy.revocable(s, {});
    revoke();
    return proxy;
  }),

  // ---- size: the limit stops the reading before the work
  changed("more tables than a snapshot may hold", (s) => void (s["tables"] = new Array(2_000_000).fill(at(s, TABLE))), "E-CATALOG-SIZE"),
  changed("a list with a length and nothing in it", (s) => void (s["tables"] = new Array(4_000_000_000)), "E-CATALOG-SIZE"),
  changed("more columns than a snapshot may hold", (s) => void (at(s, TABLE)["columns"] = new Array(1_000_001).fill(at(s, col(0)))), "E-CATALOG-SIZE"),
  changed("an Enum with more labels than a snapshot may hold", (s) => void (at(s, [...col(1), "dtype"])["members"] = new Array(1_000_001).fill(["a", 1])), "E-CATALOG-SIZE"),
  changed("many tables that each hold many constraints", (s) => {
    const constraints = new Array(1_000).fill({ name: "c", kind: "check", expression: "1", recognised: false });
    s["tables"] = Array.from({ length: 2_000 }, (_, i) => ({ ...at(s, TABLE), table: `t${i}`, constraints }));
    reversioned(s);
  }, "E-CATALOG-SIZE"),
  changed("a list of a few entries that is sparse", (s) => void (at(s, TABLE)["columns"] = [at(s, col(0)), , at(s, col(1))])),
];

// ---- the generator of the L14 property -----------------------------------------------------

/** How a value is put beside a column. */
export type Way = "eq" | "ne" | "isIn" | "bind" | "bindMany";

/** A generated case: a table of columns with domains, and a value beside one of them. */
export interface DomainCase {
  /** `list` is the labels of an Enum, the values of a declared list, or absent for an open column. */
  readonly columns: readonly { readonly standing: "closed" | "declared" | "open"; readonly numeric: boolean; readonly list: readonly string[] }[];
  /** Which column the value stands beside, the value (canonical text), and how it gets there. */
  readonly beside: number;
  readonly value: string;
  readonly way: Way;
}

const LETTERS = ["a", "b", "ab", "A", "é", "it's", "a b", "", "NULL", "1", "`", "\\", "'; --", "x".repeat(40)];
const NUMBERS = ["0", "1", "2", "7", "42", "255"];

export function generateDomainCase(random: () => number): DomainCase {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
  const some = (from: readonly string[], least: number): string[] => {
    const out = [...new Set(Array.from({ length: least + Math.floor(random() * 4) }, () => pick(from)))];
    return out.length ? out : [from[0]!];
  };
  const columns = Array.from({ length: 1 + Math.floor(random() * 3) }, () => {
    const standing = pick(["closed", "declared", "declared", "open"] as const);
    // An Enum is a list of labels, so only a declared or an open column is numeric.
    const numeric = standing !== "closed" && random() < 0.4;
    const list = standing === "open" ? [] : some(numeric ? NUMBERS : LETTERS.filter((label) => standing !== "closed" || label !== ""), 1);
    return { standing, numeric, list };
  });
  const beside = Math.floor(random() * columns.length);
  const column_ = columns[beside]!;
  // Half the values are in the list, where there is one.
  const value = column_.list.length && random() < 0.5 ? pick(column_.list) : pick(column_.numeric ? NUMBERS : LETTERS);
  return { columns, beside, value, way: pick(["eq", "ne", "isIn", "bind", "bindMany"] as const) };
}

/** Every case one step smaller: a column fewer, a listed value fewer, a shorter value, a plainer way. */
export function* smallerDomainCase(c: DomainCase): Generator<DomainCase> {
  for (let i = 0; i < c.columns.length; i++) if (i !== c.beside) yield { ...c, columns: c.columns.filter((_, j) => j !== i), beside: c.beside > i ? c.beside - 1 : c.beside };
  const column_ = c.columns[c.beside]!;
  for (let i = 0; i < column_.list.length; i++) {
    if (column_.list.length > 1) yield { ...c, columns: c.columns.map((one, j) => (j === c.beside ? { ...one, list: one.list.filter((_, k) => k !== i) } : one)) };
  }
  if (c.value.length > 1 && !column_.numeric) yield { ...c, value: c.value.slice(0, -1) };
  if (c.way !== "eq") yield { ...c, way: "eq" };
}

export function shrinkDomainCase(start: DomainCase, fails: (c: DomainCase) => boolean): DomainCase {
  let least = start;
  search: for (;;) {
    for (const candidate of smallerDomainCase(least)) {
      if (fails(candidate)) {
        least = candidate;
        continue search;
      }
    }
    return least;
  }
}
