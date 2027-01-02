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

import type { CatalogSnapshot, ChDtype, ColumnInfo, Observations, Roles, TableRoles } from "../spec/contracts.ts";
import {
  catalogDictionaries,
  catalogServerVersion,
  fnName,
  parseClickHouseVersion,
  serverFunctions,
  type Functions,
  type ResolvedDictionary,
} from "./classify.ts";
import { formatDtype } from "./dtype.ts";
import { fail, nearest } from "./errors.ts";
import { INSPECT } from "./format.ts";
import { bind } from "./bind.ts";
import { Fr, Table, declareRoles } from "./frame.ts";
import { ANY_ROLES, FIXED, MAX_DEPTH, TABLES, among, flag, integer, known, name, natural, nodes, orNull, positive, readOverlays, reason, shape, text, typeOf, walk, type Type } from "./load.ts";
import { catalogInfo, catalogSources, described, observed } from "./info.ts";
import { hashOf, type Plan } from "./plan.ts";
import { registerCatalogSemantics } from "./semantics.ts";
import { sourceKey, type Col } from "./sql.ts";
import { takes } from "./takes.ts";
import { enumOf, nullable, t, type RType, type TypeSpecImpl } from "./types.ts";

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

const isBalancedJsonParamText = (value: unknown): unknown => {
  const s = text(value) as string;
  if (!/^JSON\(.*\)$/s.test(s)) return refuse("JSON dtype text must have form JSON(...)");
  let depth = 0;
  let quoted = false;
  for (let i = 5; i < s.length - 1; i++) {
    const c = s[i]!;
    if (c === "\\") i++;
    else if (c === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth < 0) return refuse("JSON dtype text has unbalanced parentheses");
    }
  }
  return !quoted && depth === 0 ? s : refuse("JSON dtype text has unbalanced parentheses");
};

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
  json: shape({}, { text: isBalancedJsonParamText, shared: many(shape({ path: text, dtype: 5 })) }),
  uuid: shape({}),
  ipv4: shape({}),
  ipv6: shape({}),
  geo: shape({ geo: among("Point", "Ring", "LineString", "MultiPoint", "MultiLineString", "Polygon", "MultiPolygon", "Geometry") }),
  nullable: shape({ inner: 5 }),
  lowCardinality: shape({ inner: 5 }),
  simpleAggregateFunction: shape({ fn: fnName, inner: 5 }),
  array: shape({ item: 5 }),
  map: shape({ key: 5, value: 5 }),
  tuple: shape({ elements: many(shape({ dtype: 5 }, { name: text })) }),
  opaque: shape({ text }),
});

const VALUE = shape({ value: orNull(text) }, { label: text, count: text });
const BOUNDS = { min: text, max: text, minExclusive: flag, maxExclusive: flag };
const PAIRS = many({ p: [text, text] });
/** The closed and the declared part. What was observed is not a column's domain, and has no place here (L14). */
const DOMAIN = shape(
  {},
  {
    list: shape({ standing: among("closed", "declared"), sources: many(among("type", "constraint", "annotation", "dictionary")), values: many(VALUE) }),
    range: shape({ standing: among("declared") }, BOUNDS),
    pattern: shape({ standing: among("declared"), regex: text, sources: many(among("type", "constraint", "annotation", "dictionary")) }),
    length: shape({ standing: among("declared"), sources: many(among("type", "constraint", "annotation", "dictionary")) }, { min: natural, max: natural }),
    labels: shape({ dictionary: text, attribute: text }),
  },
);
const COLUMN = shape(
  { name, position: natural, typeText: text, dtype: 5, keys: shape({ sorting: flag, primary: flag, partition: flag, sampling: flag }), domain: DOMAIN },
  { comment: text, defaultKind: among("DEFAULT", "MATERIALIZED", "ALIAS"), compressedBytes: text, statistics: many(text) },
);
const NAMED_MEASURE = shape({ name, expr: 1 }, { kind: among("base", "derived"), deps: many(name), description: text, unit: text, role: 2 });
const NAMED_DIMENSION = shape({ name, expr: 1 }, { description: text });
const RELATION_RECORDED_AT = shape(
  { right: name },
  { left: name, cutoff: text, allowExact: flag },
  (made: Record<string, unknown>) => {
    if (made["left"] !== undefined && made["cutoff"] !== undefined) {
      refuse("asof relation recordedAt cannot specify both left and cutoff");
    }
  },
);
const RELATION = shape(
  { name, to: shape({ table: name }, { database: name }) },
  {
    kind: among("equi", "asof"),
    on: many({ p: [name, name] }),
    expect: among("1:1", "m:1"),
    cardinality: among("1:1", "m:1", "1:m", "m:n"),
    how: among("left", "inner"),
    time: { p: [name, name] },
    direction: among("backward", "forward"),
    tolerance: FIXED,
    allowExact: flag,
    tieBreak: { q: "unique", t: many(name) },
    recordedAt: RELATION_RECORDED_AT,
  },
  (made: Record<string, unknown>) => {
    if (made["kind"] === "asof") {
      if (!made["time"]) refuse("asof relation requires time: [left, right]");
      if (made["expect"] !== undefined) refuse("asof relation does not accept expect");
    } else {
      if (!made["on"] || (!made["expect"] && !made["cardinality"])) refuse("relation requires on and expect");
      if (made["time"] !== undefined || made["direction"] !== undefined || made["tolerance"] !== undefined || made["allowExact"] !== undefined || made["tieBreak"] !== undefined || made["recordedAt"] !== undefined) {
        refuse("equi relation does not accept asof fields");
      }
    }
  },
);
const PROJECTION = shape({ name: text, orderBy: many(text) }, { groupBy: many(text) });
const SKIP_INDEX = shape({ name: text, expression: text, type: text }, { granularity: positive });
const nonEmpty = (what: string) => (value: unknown): unknown => {
  const s = text(value) as string;
  return s.trim().length > 0 ? s : refuse(`${what} must not be empty`);
};
const TABLE_NAME = shape({ database: name, table: name });
const VIEW_KIND = among("view", "materialized", "refreshable", "live", "window");
const REFRESH_META = shape(
  { mode: among("every", "after"), interval: nonEmpty("refresh interval") },
  {
    offset: nonEmpty("refresh offset"),
    empty: flag,
    append: flag,
    randomize: nonEmpty("randomize interval"),
    dependsOn: many(TABLE_NAME),
  },
);
const VIEW_META = shape({}, { target: TABLE_NAME, sources: many(TABLE_NAME), refresh: REFRESH_META, populate: flag, parameters: PAIRS });
const RMV_SOURCE = shape(
  { database: name, view: name },
  { cadence: nonEmpty("RMV cadence"), append: flag, sources: many(TABLE_NAME) },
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
  {
    comment: text,
    partitionKey: text,
    samplingKey: text,
    rows: text,
    bytes: text,
    projections: many(PROJECTION),
    skipIndexes: many(SKIP_INDEX),
    isView: flag,
    viewKind: VIEW_KIND,
    viewMeta: VIEW_META,
    rmvSourceView: RMV_SOURCE,
    measures: many(NAMED_MEASURE),
    dimensions: many(NAMED_DIMENSION),
    relations: many(RELATION),
    unique: many(many(name)),
  },
  (made: Record<string, unknown>) => {
    const isView = made["isView"];
    const viewKind = made["viewKind"] as string | undefined;
    const viewMeta = made["viewMeta"] as { readonly refresh?: unknown } | undefined;
    if (isView === false) refuse("isView when present must be true");
    if ((viewKind !== undefined || viewMeta !== undefined) && isView !== true) {
      refuse("viewKind and viewMeta require isView: true");
    }
    if (viewMeta?.refresh !== undefined && viewKind !== "refreshable") {
      refuse("viewMeta.refresh requires viewKind: 'refreshable'");
    }
  },
);
const STAMP = shape({ at: text, identity: text, complete: among(true, false, "unknown") });
const SNAPSHOT = shape(
  {
    snapshotVersion: among("0.5"),
    serverVersion: text,
    // An instant, in UTC: `E-VALUE` names its day (spec §4.5).
    pulledAt: (value) => (typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(value) ? value : refuse("pulledAt must be a UTC ISO-8601 timestamp ending in Z")),
    catalogVersion: text,
    tables: many(TABLE),
    dictionaries: many(
      shape(
        { database: text, name: text, keys: PAIRS, attributes: PAIRS },
        { layout: text, range: { p: [text, text] }, elements: text, comment: text },
      ),
    ),
  },
  {
    // What `fn` and `aggFn` are checked against: each name a function name by its grammar (§3.1 rule 8).
    functions: shape(
      { scalar: many(fnName), aggregate: many(fnName), combinators: many(fnName) },
      {
        signatures: (value) => {
          if (value === null || typeof value !== "object" || Array.isArray(value)) return refuse("functions.signatures must be a plain object");
          const proto = Object.getPrototypeOf(value);
          if (proto !== Object.prototype && proto !== null) return refuse("functions.signatures must be a plain object");
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            if (typeof v !== "string") return refuse(`functions.signatures[${JSON.stringify(k)}] must be a string`);
            out[k] = v;
          }
          return out;
        },
      },
    ),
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
    case "nullable": {
      const inner = specOf(d.inner);
      if (!inner) return undefined;
      if (!inner.rt.nullable && (inner.rt.kind === "tuple" || inner.rt.kind === "json")) {
        return Object.freeze({ text: `Nullable(${inner.text})`, rt: nullable(inner.rt, true) });
      }
      return t.Nullable(inner as never);
    }
    case "lowCardinality": return of("LowCardinality", d.inner);
    case "simpleAggregateFunction": {
      const inner = specOf(d.inner);
      return inner ? Object.freeze({ ...inner, text: `SimpleAggregateFunction(${d.fn}, ${inner.text})` }) : undefined;
    }
    case "array": return of("Array", d.item);
    case "map": return of("Map", d.key, d.value);
    case "tuple": {
      if (d.elements.length === 0 || d.elements.some((el) => el.name !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(el.name))) return undefined;
      const inner = d.elements.map((el) => specOf(el.dtype));
      if (inner.includes(undefined)) return undefined;
      const base = t.Tuple(...(inner as TypeSpecImpl[]));
      if (d.elements.every((el) => el.name === undefined)) return base;
      const text = `Tuple(${d.elements.map((el, i) => (el.name !== undefined ? `${el.name} ${inner[i]!.text}` : inner[i]!.text)).join(", ")})`;
      const elementNames = Object.freeze(d.elements.map((el) => el.name));
      return Object.freeze({ text, rt: Object.freeze({ ...base.rt, text, elementNames }) });
    }
    case "json": {
      const jsonText = d.text ?? formatDtype(d);
      return jsonText === "JSON" ? t.JSON : Object.freeze({ ...t.JSON, text: jsonText, rt: Object.freeze({ ...t.JSON.rt, text: jsonText }) });
    }
    case "geo":
      return make[d.geo];
    case "opaque":
      return d.text === "JSON" ? t.JSON : undefined;
    default: return make[PLAIN[d.kind]];
  }
}

/** `catalogVersion`: the hash of the (database, table, column, type) tuples, in the order the snapshot has them (spec §4.6). */
export const versionOf = (tables: CatalogSnapshot["tables"]): string => hashOf(tables.flatMap((table) => table.columns.map((c) => [table.database, table.table, c.name, c.typeText])));

const expandDecimalAliasText = (typeText: string): string =>
  typeText.replace(/\bDecimal(32|64|128|256)\((0|[1-9]\d*)\)/g, (_, bits: string, scale: string) => {
    const p = bits === "32" ? 9 : bits === "64" ? 18 : bits === "128" ? 38 : 76;
    return `Decimal(${p}, ${scale})`;
  });

/** A column of a frame, from the column of a snapshot pulled on the day `pulled`. */
function column(c: ColumnInfo, pulled: string): Col {
  const spec = specOf(c.dtype);
  const said = spec ? spec.text : c.dtype.kind === "opaque" ? c.dtype.text : c.dtype.kind === "json" ? (c.dtype.text ?? "JSON") : c.typeText;
  if (said !== c.typeText && said !== expandDecimalAliasText(c.typeText)) {
    refuse(`column ${JSON.stringify(c.name)} typeText ${JSON.stringify(c.typeText)} does not match its dtype ${JSON.stringify(said)}`);
  }
  // Preserve positional element types and field names for named Tuple columns (when all elements are modeled) and native JSON(...) columns from pulled catalogs.
  const rt: RType = spec
    ? spec.rt
    : c.dtype.kind === "tuple" && c.dtype.elements.length > 0 && c.dtype.elements.every((el) => specOf(el.dtype) !== undefined)
      ? Object.freeze({
          kind: "tuple" as const,
          nullable: false,
          text: c.typeText,
          elements: Object.freeze(c.dtype.elements.map((el) => specOf(el.dtype)!.rt)),
          ...(c.dtype.elements.some((el) => el.name !== undefined)
            ? { elementNames: Object.freeze(c.dtype.elements.map((el) => el.name)) }
            : {}),
        })
      : c.dtype.kind === "opaque" && /^JSON(?:\(|$)/.test(c.typeText)
        ? Object.freeze({ kind: "json" as const, nullable: false, text: c.typeText })
        : Object.freeze({ kind: "opaque" as const, nullable: false, text: c.typeText });
  const list = c.domain.list;
  const values = list?.values.map((one) => one.value) ?? [];
  // Only a type closes a domain (spec §4.2): an Enum or a Bool has its labels as a closed list, and nothing else has one.
  const closed = rt.kind === "enum" || rt.kind === "bool";
  if (closed !== (list?.standing === "closed") || closed !== (list?.sources.includes("type") ?? false) || (closed && !(values.length === rt.labels!.length && values.every((value, i) => value === rt.labels![i])))) {
    refuse(`column ${JSON.stringify(c.name)} closed domain list does not match the labels of its type`);
  }
  if (closed) return { name: c.name, rt: rt.kind === "enum" ? Object.freeze({ ...rt, pulled }) : rt };
  // A declared list suggests and advises, and never restricts (S25).
  return { name: c.name, rt: list ? Object.freeze({ ...rt, hint: Object.freeze(values.filter((value) => value !== null)) }) : rt };
}

const shown = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value) : `a value of type ${typeof value}`);

/** A table as the snapshot gives it: its columns as a frame has them, and its roles. */
interface Described {
  readonly database: string;
  readonly table: string;
  readonly cols: readonly Col[];
  readonly names: ReadonlySet<string>;
  readonly roles: TableRoles;
  /** The table as the snapshot says it, for `info()`. */
  readonly read: CatalogSnapshot["tables"][number];
}

/** Roles declared beside a snapshot (contracts: `RoleOverlay`), read as `withRoles` reads them and held to a table the snapshot has. */
function overlaid(overlays: unknown, tables: readonly Described[]): ReadonlyMap<Described, readonly Roles[]> {
  const by = new Map<Described, Roles[]>();
  for (const overlay of readOverlays(overlays)) {
    const table = tables.find((one) => one.database === overlay.database && one.table === overlay.table);
    if (!table) return fail("E-NAME", `Cannot apply role overlay: table ${shown(overlay.table)} not found in database ${shown(overlay.database)}.`, { suggestion: "Target a table present in the catalog snapshot, or re-run chdf pull." });
    by.set(table, [...(by.get(table) ?? []), overlay.roles]);
  }
  return by;
}

/** The data model of a snapshot (contracts: `catalog`). Throws `E-IR` for what is not a snapshot this version reads, and `E-CATALOG-SIZE` for one past `MAX_ENTRIES`. */
export function catalog(snapshot: unknown, options?: { readonly roles?: unknown }): unknown {
  const tables: Described[] = [];
  let catalogVersion: string;
  let serverVersion: string | undefined;
  let dictionaries: CatalogSnapshot["dictionaries"];
  let functions: Functions | undefined;
  const obsByTable = new Map<string, Map<string, Observations>>();
  const obsAtByTable = new Map<string, string>();
  try {
    const read = walk<CatalogSnapshot>(snapshot, SNAPSHOT, MAX_ENTRIES, MAX_DEPTH, READ);
    serverVersion = read.serverVersion;
    const pulled = read.pulledAt.slice(0, 10);
    const seen = new Set<string>();
    const byKey = new Map<string, Described>();
    for (const table of read.tables) {
      const key = sourceKey(table.database, table.table);
      if (seen.has(key)) refuse(`duplicate table ${JSON.stringify(table.table)} in database ${JSON.stringify(table.database)}`);
      seen.add(key);
      if (!table.columns.length) refuse(`table ${JSON.stringify(table.table)} has no columns`);
      const cols = Object.freeze(table.columns.map((c) => Object.freeze(column(c, pulled))));
      const names = new Set<string>();
      for (const col of cols) {
        if (names.has(col.name)) refuse(`table ${JSON.stringify(table.table)} has duplicate column ${JSON.stringify(col.name)}`);
        names.add(col.name);
      }
      // Its roles are read here too: one that names a column the table does not have describes another table, and one
      // that only a person can say was not inferred (spec §8.5).
      const badMeasure = table.roles.inferred.measures?.find(([, measure]) => measure.kind !== "additive")?.[1];
      const badId = table.roles.inferred.identifiers?.find(([, id]) => !("scheme" in id));
      const hasVersionEngine = /(?:^|Replicated|Shared)(?:Replacing|VersionedCollapsing)MergeTree$/.test(table.engine);
      const allowInferredKey = (key: string): boolean =>
        /^(eventTime|entityKeys|measures|dimensions|identifiers)$/.test(key) ||
        (hasVersionEngine && (key === "recordedAt" || key === "tieBreakSeq"));
      const said = Object.keys(table.roles.inferred).find((key) => !allowInferredKey(key)) ?? (badMeasure ? (badMeasure.kind === "nonAdditive" ? "non-additive measure" : badMeasure.kind === "none" ? "cleared measure" : "ratio or snapshot measure") : badId ? "retracted identifier" : undefined);
      if (said) refuse(`table ${JSON.stringify(table.table)} has inferred role ${said}, which cannot be inferred`);
      const why = declareRoles(cols, names, table.roles);
      if (why) refuse(`table ${JSON.stringify(table.table)}: ${why}`);
      for (const [kind, entries] of [["measure", table.measures], ["dimension", table.dimensions]] as const) {
        if (!entries) continue;
        const used = new Set<string>();
        for (const entry of entries) {
          if (used.has(entry.name)) refuse(`table ${JSON.stringify(table.table)} has duplicate ${kind} ${JSON.stringify(entry.name)}`);
          used.add(entry.name);
          if (hasRaw(entry.expr)) refuse(`table ${JSON.stringify(table.table)} has a raw SQL fragment in ${kind} ${JSON.stringify(entry.name)}`);
        }
      }
      if (table.relations) {
        const used = new Set<string>();
        for (const rel of table.relations) {
          if (used.has(rel.name)) refuse(`table ${JSON.stringify(table.table)} has duplicate relation ${JSON.stringify(rel.name)}`);
          used.add(rel.name);
          if (rel.kind === "asof") {
            if (!names.has(rel.time[0])) refuse(`table ${JSON.stringify(table.table)} relation ${JSON.stringify(rel.name)} references unknown time column ${JSON.stringify(rel.time[0])}`);
            if (rel.recordedAt && "left" in rel.recordedAt && !names.has(rel.recordedAt.left)) {
              refuse(`table ${JSON.stringify(table.table)} relation ${JSON.stringify(rel.name)} references unknown recordedAt column ${JSON.stringify(rel.recordedAt.left)}`);
            }
            for (const [leftKey] of rel.on ?? []) if (!names.has(leftKey)) refuse(`table ${JSON.stringify(table.table)} relation ${JSON.stringify(rel.name)} references unknown column ${JSON.stringify(leftKey)}`);
          } else {
            if (!rel.on.length) refuse(`table ${JSON.stringify(table.table)} relation ${JSON.stringify(rel.name)} has no join keys`);
            for (const [leftKey] of rel.on) if (!names.has(leftKey)) refuse(`table ${JSON.stringify(table.table)} relation ${JSON.stringify(rel.name)} references unknown column ${JSON.stringify(leftKey)}`);
          }
        }
      }
      if (table.unique) {
        for (const cols of table.unique) {
          if (!cols.length) refuse(`table ${JSON.stringify(table.table)} has an empty unique key`);
          for (const col of cols) if (!names.has(col)) refuse(`table ${JSON.stringify(table.table)} unique key references unknown column ${JSON.stringify(col)}`);
        }
      }
      const desc: Described = { database: table.database, table: table.table, cols, names, roles: table.roles, read: table };
      tables.push(desc);
      byKey.set(key, desc);
    }
    for (const table of tables) {
      for (const rel of table.read.relations ?? []) {
        const targetDb = rel.to.database ?? table.database;
        const target = byKey.get(sourceKey(targetDb, rel.to.table));
        if (!target) return refuse(`table ${JSON.stringify(table.table)} relation ${JSON.stringify(rel.name)} targets unknown table ${JSON.stringify(`${targetDb}.${rel.to.table}`)}`);
        for (const [, rightKey] of rel.on ?? []) if (!target.names.has(rightKey)) refuse(`table ${JSON.stringify(table.table)} relation ${JSON.stringify(rel.name)} references unknown target column ${JSON.stringify(rightKey)}`);
        if (rel.kind === "asof") {
          if (!target.names.has(rel.time[1])) refuse(`table ${JSON.stringify(table.table)} relation ${JSON.stringify(rel.name)} references unknown target time column ${JSON.stringify(rel.time[1])}`);
          if (rel.recordedAt && !target.names.has(rel.recordedAt.right)) {
            refuse(`table ${JSON.stringify(table.table)} relation ${JSON.stringify(rel.name)} references unknown target recordedAt column ${JSON.stringify(rel.recordedAt.right)}`);
          }
          if (Array.isArray(rel.tieBreak)) {
            for (const tb of rel.tieBreak) if (!target.names.has(tb)) refuse(`table ${JSON.stringify(table.table)} relation ${JSON.stringify(rel.name)} references unknown tieBreak column ${JSON.stringify(tb)}`);
          }
        }
      }
    }
    for (const obs of read.observations ?? []) {
      const key = sourceKey(obs.database, obs.table);
      let perCol = obsByTable.get(key);
      if (!perCol) obsByTable.set(key, (perCol = new Map()));
      perCol.set(obs.column, obs);
      const prevAt = obsAtByTable.get(key);
      if (!prevAt || obs.observed.at > prevAt) obsAtByTable.set(key, obs.observed.at);
    }
    catalogVersion = read.catalogVersion;
    dictionaries = read.dictionaries;
    const listed = read.functions;
    functions = listed && Object.freeze({ scalar: new Set<string>(listed.scalar), aggregate: new Set<string>(listed.aggregate), combinators: Object.freeze([...listed.combinators]) });
    if (catalogVersion !== versionOf(read.tables)) refuse("catalogVersion does not match the computed hash of its tables");
  } catch (error) {
    const why = reason(error);
    const size = why.startsWith("more than");
    return fail(size ? "E-CATALOG-SIZE" : "E-IR", `Invalid catalog snapshot: ${why}.`, { suggestion: size ? "Pull fewer databases into the snapshot." : "Regenerate the snapshot with this version of chdf pull." });
  }
  return model(tables, catalogVersion, serverVersion, dictionaries, functions, obsByTable, obsAtByTable, new Map(), options?.roles);
}

/** Explicit-stack check rejecting raw SQL fragment nodes inside snapshot-stored expressions (L8, L11, L13). */
function hasRaw(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    if (obj["kind"] === "raw" || obj["kind"] === "rawQuery") return true;
    for (const value of Object.values(obj)) if (value !== null && typeof value === "object") stack.push(value);
  }
  return false;
}

function resolveDictType(text: string): RType {
  try {
    return typeOf(text);
  } catch {
    return Object.freeze({ kind: "opaque", nullable: false, text });
  }
}

export function buildResolvedDictionaries(dictionaries: CatalogSnapshot["dictionaries"]): readonly ResolvedDictionary[] {
  return Object.freeze(
    dictionaries.map((d) => {
      const attrs = new Map<string, { readonly name: string; readonly typeText: string; readonly rt: RType }>();
      for (const [name, typeText] of d.attributes) {
        attrs.set(name, Object.freeze({ name, typeText, rt: resolveDictType(typeText) }));
      }
      return Object.freeze({
        database: d.database,
        name: d.name,
        fullName: `${d.database}.${d.name}`,
        keys: Object.freeze(d.keys.map(([name, typeText]) => Object.freeze({ name, typeText, rt: resolveDictType(typeText) }))),
        attributes: attrs,
        ...(d.layout ? { layout: d.layout.toUpperCase() } : {}),
        ...(d.range ? { range: Object.freeze([d.range[0], d.range[1]] as const) } : {}),
      });
    }),
  );
}

/**
 * The model of the tables, with `more` roles declared over the ones `declared` before (contracts: `Catalog`). A table
 * with roles of its own declared here is made again, so that the catalog it was taken from keeps the roles it had.
 */
function model(
  tables: readonly Described[],
  catalogVersion: string,
  serverVersion: string | undefined,
  dictionaries: CatalogSnapshot["dictionaries"],
  functions: Functions | undefined,
  obsByTable: ReadonlyMap<string, ReadonlyMap<string, Observations>>,
  obsAtByTable: ReadonlyMap<string, string>,
  declared: ReadonlyMap<Described, readonly Roles[]>,
  more: unknown,
): unknown {
  const overlays = new Map(declared);
  if (more !== undefined) for (const [table, roles] of overlaid(more, tables)) overlays.set(table, [...(overlays.get(table) ?? []), ...roles]);
  const resolvedDicts = dictionaries.length ? buildResolvedDictionaries(dictionaries) : undefined;
function applyH3SchemeBrand(cols: readonly Col[], tableRoles: TableRoles, overlays?: readonly Roles[]): readonly Col[] {
  const schemes = new Map<string, string | null>();
  const record = (roles?: Roles): void => {
    if (!roles?.identifiers) return;
    for (const [col, spec] of roles.identifiers) {
      if (spec === null || ("enabled" in spec && spec.enabled === false)) {
        schemes.set(col, null);
      } else if ("scheme" in spec && typeof spec.scheme === "string") {
        schemes.set(col, spec.scheme);
      }
    }
  };
  record(tableRoles.inferred);
  record(tableRoles.annotated);
  if (overlays) for (const o of overlays) record(o);
  let changed = false;
  const out = cols.map((c) => {
    if (c.rt.kind === "int" && c.rt.bits === 64 && !c.rt.signed && schemes.get(c.name) === "h3") {
      changed = true;
      return Object.freeze({ name: c.name, rt: Object.freeze({ ...c.rt, kind: "h3" as const, brand: "h3" }) });
    }
    return c;
  });
  return changed ? Object.freeze(out) : cols;
}

  const parsedVersion = parseClickHouseVersion(serverVersion);
  const db = Object.create(null) as Record<string, Record<string, Table>>;
  const sources = new Map<string, readonly Col[]>();
  for (const table of tables) {
    const over = overlays.get(table);
    // The columns are the key the roles are kept by, so a table with an overlay or h3 scheme upgrade gets an array of its own.
    const brandedCols = applyH3SchemeBrand(table.cols, table.roles, over);
    const cols = over && brandedCols === table.cols ? Object.freeze([...table.cols]) : brandedCols;
    if (over || brandedCols !== table.cols) {
      const why = declareRoles(cols, table.names, table.roles, over);
      if (why) {
        const missingMatch = /^role references missing column ("(?:[^"\\]|\\.)*")$/.exec(why);
        if (missingMatch) {
          const missing = JSON.parse(missingMatch[1]!) as string;
          const near = nearest(missing, [...table.names]);
          fail("E-NAME", `Invalid roles for ${table.database}.${table.table}: ${why}.`, {
            suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : "Reference a column that exists in the table.",
          });
        }
        fail("E-TYPE", `Invalid roles for ${table.database}.${table.table}: ${why}.`, {
          suggestion: why.startsWith("uniqueKeys")
            ? "Declare an entityKeys role alongside uniqueKeys: true."
            : "Declare an eventTime role alongside it.",
        });
      }
    }
    const key = sourceKey(table.database, table.table);
    sources.set(key, cols);
    described.set(cols, table.read);
    catalogSources.set(cols, sources);
    const tableObs = obsByTable.get(key);
    if (tableObs) observed.set(cols, tableObs);
    if (functions) serverFunctions.set(cols, functions);
    if (resolvedDicts) catalogDictionaries.set(cols, resolvedDicts);
    if (parsedVersion) catalogServerVersion.set(cols, parsedVersion);
    (db[table.database] ??= Object.create(null) as Record<string, Table>)[table.table] = new Table(table.database, table.table, cols);
  }
  // Namespaces are frozen objects with no prototype, of own data properties (L2).
  for (const database in db) Object.freeze(db[database]);
  const builtObj = {
    db: Object.freeze(db),
    catalogVersion,
    table: takes("table", 2, (...args: unknown[]): Table => {
      let database: unknown;
      let table: unknown;
      if (args.length === 1 && typeof args[0] === "string") {
        const dot = args[0].indexOf(".");
        if (dot <= 0 || dot === args[0].length - 1 || args[0].indexOf(".", dot + 1) >= 0) {
          return fail("E-NAME", `Table name ${shown(args[0])} must have "database.table" form (or pass database and table as two arguments).`, {
            suggestion: 'Pass catalog.table("database.table") or catalog.table("database", "table").',
          });
        }
        database = args[0].slice(0, dot);
        table = args[0].slice(dot + 1);
      } else {
        [database, table] = args;
      }
      const tables = typeof database === "string" && database in db ? db[database]! : undefined;
      if (tables && typeof table === "string" && table in tables) return tables[table]!;
      const near = typeof (tables ? table : database) === "string" ? nearest((tables ? table : database) as string, Object.keys(tables ?? db)) : undefined;
      return fail("E-NAME", `${tables ? `Table ${shown(table)} not found in database ${shown(database)}` : `Database ${shown(database)} not found in catalog`}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : { suggestion: "Use a table present in the catalog snapshot, or re-run chdf pull." });
    }),
    /** A frame over a plan: pass 1 binds every table it names to this catalog, and types it (spec §10, §12.3). Nothing runs (L11). */
    frame: takes("frame", 1, (plan: Plan): Fr => {
      const { root, quantize } = known(plan, true);
      const bound = bind(root, sources, new Map());
      // A plan's grid is part of the plan, and stays with the frame made of it (spec §11.3). Its roles are what this catalog's tables give it.
      return new Fr(root, bound.cols, sources, new Map(), undefined, quantize ? { quantize } : undefined, bound.facts, bound.proof);
    }),
    /** This catalog with more roles declared: a new one, and this one as it was (spec §8). */
    annotate: takes("annotate", 1, (more: unknown): unknown => model(tables, catalogVersion, serverVersion, dictionaries, functions, obsByTable, obsAtByTable, overlays, more ?? null)),
    /** Every table and dictionary the snapshot describes (spec §4.4). No request. */
    info: takes("info", 0, () => catalogInfo(tables.map((table) => table.read), dictionaries, obsAtByTable, serverVersion)),
  };
  Object.defineProperty(builtObj, INSPECT, {
    value: () =>
      `Catalog(${tables.length} table${tables.length === 1 ? "" : "s"}${dictionaries.length ? ` · ${dictionaries.length} dict${dictionaries.length === 1 ? "" : "s"}` : ""} · ${catalogVersion.slice(0, 8)})`,
  });
  const built = Object.freeze(builtObj);
  registerCatalogSemantics(built, Object.freeze(tables.map((table) => table.read)));
  return built;
}
