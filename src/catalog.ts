// The offline catalog (spec §4.1 to §4.3; L2, L10, L14): a `chdf pull` snapshot
// as the data model, with no connection and no request.
//
// A snapshot is data from outside the program, so it is read as a plan is
// (load.ts): own data property by own data property, against the closed shape
// of the contracts' `CatalogSnapshot`, into a new frozen copy. What is not that
// shape is refused whole. Three things in it are not believed even then:
//   - a column's type is built from its `dtype` by `t`, and must print as its
//     `typeText`, so the text that reaches SQL is text this build wrote (L8).
//     A type the client does not model is opaque by its text, which is kept as
//     data and is classified, like any type text, where it would reach SQL;
//   - only a type closes a domain: a closed list is the labels of the type,
//     neither more nor fewer, and nothing observed is a column's domain (L14);
//   - `catalogVersion` is the hash of the tables, computed here.
//
// What recognises a CHECK constraint and writes a snapshot is `chdf pull`
// (pull.ts), which the core does not carry. Here a declared list arrives as the
// column's `domain`, and becomes the suggestions of its type.

import type { CatalogSnapshot, ChDtype, ColumnInfo } from "../spec/contracts.ts";
import { fail, nearest, notYet } from "./errors.ts";
import { bind } from "./bind.ts";
import { Fr, Table } from "./frame.ts";
import { ANY_ROLES, MAX_DEPTH, TABLES, among, flag, integer, known, name, natural, nodes, orNull, reason, shape, text, walk, type Type } from "./load.ts";
import { hashOf, type Plan } from "./plan.ts";
import { sourceKey, type Col } from "./sql.ts";
import { takes } from "./takes.ts";
import { enumOf, t, type RType, type TypeSpecImpl } from "./types.ts";

/**
 * How much a snapshot may hold: its tables, columns, types and parts of types, Enum members, listed
 * values and every other entry of a list, counted together. The spec says the eager scope has a size
 * budget and gives no number (§4.1, decision 0013), so this one is this build's: at two entries a
 * column it is past the 300 000 columns experiment E1 measured.
 */
export const MAX_ENTRIES = 1_000_000;

const refuse = (why: string): never => {
  throw why;
};
const many = (l: Type): Type => ({ l, c: true });

/** A server type as the contracts model one (`ChDtype`). */
const DTYPES = nodes({
  bool: shape({}),
  int: shape({ bits: among(8, 16, 32, 64, 128, 256), signed: flag }),
  float: shape({ bits: among(32, 64) }),
  decimal: shape({ precision: natural, scale: natural }),
  string: shape({}, { fixed: natural }),
  date: shape({ wide: flag }),
  datetime: shape({}, { timezone: text }),
  datetime64: shape({ precision: natural }, { timezone: text }),
  enum: shape({ bits: among(8, 16), members: many({ p: [text, integer] }) }),
  uuid: shape({}),
  ipv4: shape({}),
  ipv6: shape({}),
  nullable: shape({ inner: 5 }),
  lowCardinality: shape({ inner: 5 }),
  array: shape({ item: 5 }),
  map: shape({ key: 5, value: 5 }),
  tuple: shape({ elements: many(shape({ dtype: 5 }, { name: text })) }),
  opaque: shape({ text }),
});

const VALUE = shape({ value: orNull(text) }, { label: text, count: text });
const BOUNDS = { min: text, max: text };
const PAIRS = many({ p: [text, text] });
/** The closed and the declared part. What was observed is not a column's domain, and has no place here (L14). */
const DOMAIN = shape(
  {},
  {
    list: shape({ standing: among("closed", "declared"), sources: many(among("type", "constraint", "annotation", "dictionary")), values: many(VALUE) }),
    range: shape({ standing: among("declared") }, BOUNDS),
    labels: shape({ dictionary: text, attribute: text }),
  },
);
const COLUMN = shape(
  { name, position: natural, typeText: text, dtype: 5, keys: shape({ sorting: flag, primary: flag, partition: flag, sampling: flag }), domain: DOMAIN },
  { comment: text, defaultKind: among("DEFAULT", "MATERIALIZED", "ALIAS"), compressedBytes: text, statistics: many(text) },
);
const TABLE = shape(
  {
    database: name,
    table: name,
    engine: text,
    sortingKey: many(text),
    primaryKey: many(text),
    columns: many(COLUMN),
    constraints: many(shape({ name: text, kind: among("check", "assume"), expression: text, recognised: flag })),
    roles: shape({ inferred: ANY_ROLES, annotated: ANY_ROLES }),
  },
  { comment: text, partitionKey: text, samplingKey: text, rows: text, bytes: text },
);
const STAMP = shape({ at: text, identity: text, complete: among(true, false, "unknown") });
const SNAPSHOT = shape(
  {
    snapshotVersion: among("0.5"),
    serverVersion: text,
    // An instant, in UTC: `E-VALUE` names its day (spec §4.5).
    pulledAt: (value) => (typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(value) ? value : refuse("pulledAt is not an instant in UTC")),
    catalogVersion: text,
    tables: many(TABLE),
    dictionaries: many(shape({ database: text, name: text, keys: PAIRS, attributes: PAIRS }, { elements: text, comment: text })),
  },
  {
    // Read, and kept beside the model: they are data, and no type is made from them (L14).
    observations: many(
      shape({ database: text, table: text, column: text, observed: STAMP }, { values: many(VALUE), range: shape({}, BOUNDS), distinct: shape({ count: text, exact: flag }), nulls: text, mapKeys: many(text), jsonPaths: PAIRS }),
    ),
  },
);
const READ = [...TABLES, DTYPES];

type Make = TypeSpecImpl & ((...args: unknown[]) => TypeSpecImpl);
const PLAIN = { bool: "Bool", uuid: "UUID", ipv4: "IPv4", ipv6: "IPv6" } as const;

/**
 * The type `t` builds for a `dtype`: the same run-time type a hand-written schema gives, so a
 * frame from a catalog and one from `tableRef` compile alike. Undefined where it, or a part of it,
 * is a tuple or opaque, which the client does not model: the column is then opaque, by its text.
 */
export function specOf(d: ChDtype): TypeSpecImpl | undefined {
  const make = t as unknown as Record<string, Make>;
  const of = (wrapper: string, ...parts: readonly ChDtype[]): TypeSpecImpl | undefined => {
    const inner = parts.map(specOf);
    return inner.includes(undefined) ? undefined : make[wrapper]!(...inner);
  };
  switch (d.kind) {
    case "int": return make[`${d.signed ? "" : "U"}Int${d.bits}`];
    case "float": return make[`Float${d.bits}`];
    case "decimal": return t.Decimal(d.precision, d.scale);
    case "string": return d.fixed === undefined ? t.String : t.FixedString(d.fixed);
    case "date": return d.wide ? t.Date32 : t.Date;
    case "datetime": return t.DateTime(d.timezone);
    case "datetime64": return t.DateTime64(d.precision, d.timezone);
    case "enum": return enumOf(d.members, d.bits);
    case "nullable": return of("Nullable", d.inner);
    case "lowCardinality": return of("LowCardinality", d.inner);
    case "array": return of("Array", d.item);
    case "map": return of("Map", d.key, d.value);
    case "tuple": case "opaque": return undefined;
    default: return make[PLAIN[d.kind]];
  }
}

/** `catalogVersion`: the hash of the (database, table, column, type) tuples, in the order the snapshot has them (spec §4.6). */
export const versionOf = (tables: CatalogSnapshot["tables"]): string => hashOf(tables.flatMap((table) => table.columns.map((c) => [table.database, table.table, c.name, c.typeText])));

/** A column of a frame, from the column of a snapshot pulled on the day `pulled`. */
function column(c: ColumnInfo, pulled: string): Col {
  const spec = specOf(c.dtype);
  const said = spec ? spec.text : c.dtype.kind === "opaque" ? c.dtype.text : c.typeText;
  if (said !== c.typeText) refuse(`the column ${JSON.stringify(c.name)} is ${JSON.stringify(c.typeText)} by its text and ${JSON.stringify(said)} by its dtype`);
  // A server prints types the type grammar does not know, such as a tuple with a quoted name. Such a column is
  // selectable and has no operator. Its text is data here: what reaches SQL goes through the grammar there (L8).
  const rt: RType = spec ? spec.rt : Object.freeze({ kind: "opaque", nullable: false, text: c.typeText });
  const list = c.domain.list;
  const values = list?.values.map((one) => one.value) ?? [];
  // Only a type closes a domain (spec §4.2): an Enum or a Bool has its labels as a closed list, and nothing else has one.
  const closed = rt.kind === "enum" || rt.kind === "bool";
  if (closed !== (list?.standing === "closed") || closed !== (list?.sources.includes("type") ?? false) || (closed && !(values.length === rt.labels!.length && values.every((value, i) => value === rt.labels![i])))) {
    refuse(`the column ${JSON.stringify(c.name)} has a closed list that is not the labels of its type`);
  }
  if (closed) return { name: c.name, rt: rt.kind === "enum" ? Object.freeze({ ...rt, pulled }) : rt };
  // A declared list suggests and advises, and never restricts (S25).
  return { name: c.name, rt: list ? Object.freeze({ ...rt, hint: Object.freeze(values.filter((value) => value !== null)) }) : rt };
}

const later = (what: string, meanwhile?: string) => (): never => notYet(`catalog.${what}()`, meanwhile);
const shown = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value) : `a value of type ${typeof value}`);

/** The data model of a snapshot (contracts: `catalog`). Throws `E-IR` for what is not a snapshot this version reads, and `E-CATALOG-SIZE` for one past `MAX_ENTRIES`. */
export function catalog(snapshot: unknown, options?: { readonly roles?: unknown }): unknown {
  // Roles declared beside a snapshot are annotations, and wait for roles (spec §8).
  if (options?.roles !== undefined) notYet("catalog({ roles })");
  const db = Object.create(null) as Record<string, Record<string, Table>>;
  const sources = new Map<string, readonly Col[]>();
  let catalogVersion: string;
  try {
    const read = walk<CatalogSnapshot>(snapshot, SNAPSHOT, MAX_ENTRIES, MAX_DEPTH, READ);
    const pulled = read.pulledAt.slice(0, 10);
    for (const table of read.tables) {
      const tables = (db[table.database] ??= Object.create(null) as Record<string, Table>);
      if (table.table in tables) refuse(`the table ${JSON.stringify(table.table)} twice in one database`);
      if (!table.columns.length) refuse(`the table ${JSON.stringify(table.table)} with no column`);
      const cols = Object.freeze(table.columns.map((c) => Object.freeze(column(c, pulled))));
      sources.set(sourceKey(table.database, table.table), cols);
      tables[table.table] = new Table(table.database, table.table, cols);
    }
    catalogVersion = read.catalogVersion;
    if (catalogVersion !== versionOf(read.tables)) refuse("a catalogVersion that is not the hash of its tables");
  } catch (error) {
    const why = reason(error);
    const size = why.startsWith("more than");
    return fail(size ? "E-CATALOG-SIZE" : "E-IR", `The snapshot was refused: ${why}.`, { suggestion: size ? "Pull fewer databases into the snapshot." : "Write the snapshot again with this version's chdf pull." });
  }
  // Namespaces are frozen objects with no prototype, of own data properties (L2).
  for (const database in db) Object.freeze(db[database]);
  return Object.freeze({
    db: Object.freeze(db),
    catalogVersion,
    table: takes("table", 2, (database: unknown, table: unknown): Table => {
      const tables = typeof database === "string" && database in db ? db[database]! : undefined;
      if (tables && typeof table === "string" && table in tables) return tables[table]!;
      const near = typeof (tables ? table : database) === "string" ? nearest((tables ? table : database) as string, Object.keys(tables ?? db)) : undefined;
      return fail("E-NAME", `The catalog has no ${tables ? `table ${shown(table)} in ${shown(database)}` : `database ${shown(database)}`}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : { suggestion: "Use a table the snapshot describes, or pull again." });
    }),
    /** A frame over a plan: pass 1 binds every table it names to this catalog, and types it (spec §10, §12.3). Nothing runs (L11). */
    frame: takes("frame", 1, (plan: Plan): Fr => {
      const { root, quantize } = known(plan, true);
      // A plan's grid is part of the plan, and stays with the frame made of it (spec §11.3).
      return new Fr(root, bind(root, sources, new Map()).cols, sources, new Map(), undefined, quantize ? { quantize } : undefined);
    }),
    annotate: later("annotate"),
    info: later("info"),
    guide: later("guide", "Import guide from chdf/guide (decision 0022)."),
  });
}
