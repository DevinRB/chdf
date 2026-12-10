// What `info()` reports (spec §4.4): of a frame, one entry per column, from the plan and the catalog; of a catalog, its tables
// and dictionaries. Nothing is requested (L10): an observation the connection has loaded is the connection's to add (§4.5).
//
// A column's origin is traced down the plan as written, by name, verb by verb (§8.1): a column that passes through unchanged
// keeps the catalog column it came from, and with it that column's comment, key flags and domain. A computed column has none,
// and the domain of its type.

import type { CatalogInfo, CatalogSnapshot, ColumnOrigin, Domain, Field, FieldRole, FrameInfo, Observations, Roles } from "../spec/contracts.ts";
import { INSPECT } from "./format.ts";
import { describeInferred } from "./infer.ts";
import type { PlanNode } from "./plan.ts";
import type { Facts } from "./roles.ts";
import { sourceKey, type Col } from "./sql.ts";
import type { RType } from "./types.ts";

type Described = CatalogSnapshot["tables"][number];

/** What a catalog's snapshot says of a table, kept by the columns a frame's sources hold for it. */
export const described = new WeakMap<readonly Col[], Described>();

/** Loaded column observations kept beside a catalog table's columns, never entering types, plans, schemas or manifests (L14). */
export const observed = new WeakMap<readonly Col[], ReadonlyMap<string, Observations>>();

/** One-step origin transition along a plan node (spec §8.1), reusable in O(1) per verb by Binder (L13). */
export function stepOrigins(
  next: PlanNode,
  was: ReadonlyMap<string, ColumnOrigin | undefined>,
  originsOf: (sub: PlanNode) => ReadonlyMap<string, ColumnOrigin | undefined>,
): Map<string, ColumnOrigin | undefined> {
  const of = (named: readonly (readonly [string, { readonly kind: string; readonly name?: string; readonly side?: string }])[], into = new Map<string, ColumnOrigin | undefined>()) => {
    for (const [name, expr] of named) into.set(name, expr.kind === "col" && !expr.side ? was.get(expr.name!) : undefined);
    return into;
  };
  switch (next.kind) {
    case "project": return of(next.exprs, next.mode === "assign" ? new Map(was) : undefined);
    case "aggregate": {
      const at = of(next.keys);
      for (const [name] of next.measures) at.set(name, undefined);
      return at;
    }
    case "drop": {
      const at = new Map(was);
      for (const name of next.names) at.delete(name);
      return at;
    }
    case "rename": {
      const to = new Map(next.pairs);
      return new Map([...was].map(([name, from]) => [to.get(name) ?? name, from]));
    }
    case "join": {
      // The right side's columns under the names the join gives them (S9), its keys the left side's (or shared for full); none past a semi or an anti join.
      if (next.how === "semi" || next.how === "anti") return new Map(was);
      const at = new Map(was);
      const rOrigins = originsOf(next.right);
      if (next.how === "full") {
        for (const key of next.on) {
          const lo = was.get(key);
          const ro = rOrigins.get(key);
          if (!lo || !ro || lo.database !== ro.database || lo.table !== ro.table || lo.column !== ro.column) at.set(key, undefined);
        }
      }
      for (const [name, from] of rOrigins) if (!next.on.includes(name)) at.set(was.has(name) ? name + next.rightSuffix : name, from);
      return at;
    }
    case "union": {
      // A column keeps its catalog origin (and declared/observed domain) only when every input shares that origin (§8.1).
      const rest = next.inputs.slice(1).map(originsOf);
      return new Map([...was].map(([name, from]) => {
        const same = from !== undefined && rest.every((other) => {
          const o = other.get(name);
          return o !== undefined && o.database === from.database && o.table === from.table && o.column === from.column;
        });
        return [name, same ? from : undefined];
      }));
    }
    case "asofJoin": {
      const right = originsOf(next.right);
      const keys = new Set(next.on);
      const merged = new Map(was);
      for (const [name, origin] of right) {
        if (keys.has(name)) continue;
        merged.set(was.has(name) ? name + next.rightSuffix : name, origin);
      }
      if (next.validate) merged.set(next.validate.statusAs, undefined);
      return merged;
    }
    case "explode": {
      const nextMap = new Map(was);
      nextMap.set(next.as, undefined);
      return nextMap;
    }
    case "filter": case "sort": case "limit": case "limitBy": case "distinct": case "latestBy": case "annotate": case "expect":
      return new Map(was);
    default:
      return new Map([...was.keys()].map((name) => [name, undefined]));
  }
}

/** Initial column origins at a leaf plan node. */
export function scanOrigins(node: PlanNode, sources: ReadonlyMap<string, readonly Col[]>): Map<string, ColumnOrigin | undefined> {
  const at = new Map<string, ColumnOrigin | undefined>();
  if (node.kind === "scan") for (const col of sources.get(sourceKey(node.database, node.table)) ?? []) at.set(col.name, { database: node.database, table: node.table, column: col.name });
  return at;
}

/** The catalog column each column of a plan's result passes through from unchanged, by name; undefined where it is computed. */
function origins(root: PlanNode, sources: ReadonlyMap<string, readonly Col[]>): Map<string, ColumnOrigin | undefined> {
  const chain: PlanNode[] = [];
  let node = root;
  for (; "source" in node || node.kind === "join" || node.kind === "asofJoin" || node.kind === "union"; node = "source" in node ? node.source : node.kind === "join" || node.kind === "asofJoin" ? node.left : node.inputs[0]!) chain.push(node);
  let at = scanOrigins(node, sources);
  // A loop down the chain and back up, so a long chain costs no stack (L13).
  for (let next = chain.pop(); next; next = chain.pop()) at = stepOrigins(next, at, (sub) => origins(sub, sources));
  return at;
}

/** The domain of a type (§4.2): an Enum's labels and a Bool's two values are closed, and a declared list suggests. */
function domainOf(rt: RType): Domain {
  if (rt.kind === "enum" || rt.kind === "bool") return { list: { standing: "closed", sources: ["type"], values: (rt.labels ?? ["true", "false"]).map((value) => ({ value })) } };
  return rt.hint ? { list: { standing: "declared", sources: ["annotation"], values: rt.hint.map((value) => ({ value })) } } : {};
}

/** Combine closed/declared metadata domain with loaded observations without ever overriding higher standing (§4.2, §4.4, L14). */
function mergeObservedDomain(base: Domain, obs: Observations | undefined): Domain {
  if (!obs) return base;
  const list = base.list ?? (obs.values !== undefined
    ? Object.freeze({ standing: "observed" as const, sources: Object.freeze(["observation" as const]), values: obs.values, observed: obs.observed })
    : undefined);
  const range = base.range ?? (obs.range !== undefined
    ? Object.freeze({
        standing: "observed" as const,
        ...(obs.range.min !== undefined ? { min: obs.range.min } : {}),
        ...(obs.range.max !== undefined ? { max: obs.range.max } : {}),
        observed: obs.observed,
      })
    : undefined);
  if (list === base.list && range === base.range) return base;
  return Object.freeze({
    ...(list ? { list } : {}),
    ...(range ? { range } : {}),
    ...(base.labels ? { labels: base.labels } : {}),
  });
}

/** The roles that name a column, in the order of `FieldRole`. */
function rolesOf(roles: Roles, name: string, observedDim = false): FieldRole[] {
  const has: [FieldRole, boolean][] = [
    ["entityKey", roles.entityKeys?.includes(name) === true],
    ["eventTime", roles.eventTime === name],
    ["tieBreakSeq", roles.tieBreakSeq === name],
    ["knownAt", roles.knownAt?.column === name],
    ["dimension", roles.dimensions?.some(([column]) => column === name) === true || observedDim],
    ["measure", roles.measures?.some(([column]) => column === name) === true],
  ];
  return has.filter(([, yes]) => yes).map(([role]) => role);
}

/** A domain in a few words: its standing, and its values or its bounds. */
export function said(domain: Domain): string {
  const list = domain.list ? `${domain.list.standing}: ${domain.list.values.map((one) => one.value ?? "NULL").join(", ")}` : "";
  const range = domain.range ? `${domain.range.standing}: ${domain.range.min ?? ""}..${domain.range.max ?? ""}` : "";
  return [list, range].filter(Boolean).join("; ");
}

/** Rows as a table of columns padded to their widest cell, for a console. */
export function tabled(head: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = head.map((cell, i) => Math.max(cell.length, ...rows.map((row) => row[i]!.length)));
  return [head, ...rows].map((row) => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}

/** `frame.info()` (spec §4.4, §8.5). */
export function frameInfo(root: PlanNode, cols: readonly Col[], sources: ReadonlyMap<string, readonly Col[]>, facts: Facts): FrameInfo {
  const roles = facts.roles;
  const from = origins(root, sources);
  const tables = new Set<Described>();
  const originTableByCol = new Map<string, Described>();
  const originColByCol = new Map<string, Described["columns"][number]>();
  const fields = cols.map((col): Field => {
    const origin = from.get(col.name);
    const source = origin && sources.get(sourceKey(origin.database, origin.table));
    const table = source && described.get(source);
    const column = table?.columns.find((one) => one.name === origin!.column);
    const obs = source && origin ? observed.get(source)?.get(origin.column) : undefined;
    if (table) {
      tables.add(table);
      originTableByCol.set(col.name, table);
      if (column) originColByCol.set(col.name, column);
    }
    // The catalog's type text and dtype, where the column still has the catalog column's type.
    const same = column && source!.find((one) => one.name === column.name)?.rt === col.rt;
    const text = col.rt.nullable && col.rt.kind !== "opaque" ? `Nullable(${col.rt.text})` : col.rt.text;
    const obsDim = Boolean(obs?.distinct && /^\d+$/.test(obs.distinct.count) && BigInt(obs.distinct.count) <= 1000n);
    const dimLabels = roles.dimensions?.find(([c]) => c === col.name)?.[1]?.labels;
    const baseDomain = column?.domain ?? domainOf(col.rt);
    const domainWithLabels = dimLabels && !baseDomain.labels ? Object.freeze({ ...baseDomain, labels: dimLabels }) : baseDomain;
    return Object.freeze({
      name: col.name,
      // What only the server can type has no text offline (§6.2): a call, or a fragment, until `.as(type)` states one.
      ...(same ? { typeText: column.typeText } : col.rt.text ? { typeText: text } : {}),
      ...(same ? { dtype: column.dtype } : {}),
      nullable: col.rt.nullable,
      roles: Object.freeze(rolesOf(roles, col.name, obsDim)),
      domain: mergeObservedDomain(domainWithLabels, obs),
      ...(column?.comment ? { comment: column.comment } : {}),
      ...(origin ? { origin: Object.freeze(origin) } : {}),
      ...(column ? { keys: column.keys } : {}),
    });
  });
  const constraints = [...tables].flatMap((table) => table.constraints.filter((one) => !one.recognised));
  const inferred = describeInferred(roles, facts.inferred, (c) => originTableByCol.get(c), (c) => originColByCol.get(c));
  const tableText = tabled(
    ["column", "type", "roles", "domain", "from", "comment"],
    fields.map((field) => [field.name, field.typeText ?? "", field.roles.join(", "), said(field.domain), field.origin ? `${field.origin.table}.${field.origin.column}` : "", field.comment ?? ""]),
  );
  const text = inferred.length
    ? `${tableText}\ninferred:\n${inferred.map((f) => `  ${f.fact} (${f.columns.join(", ")}): ${f.source}`).join("\n")}`
    : tableText;
  const info: FrameInfo = { fields: Object.freeze(fields), constraints: Object.freeze(constraints), inferred, text };
  Object.defineProperty(info, INSPECT, { value: () => info.text });
  return Object.freeze(info);
}

/** `chdf.info()` (spec §4.4): every table of the snapshot with its engine, keys, totals and comment, and every dictionary. */
export function catalogInfo(
  tables: readonly Described[],
  dictionaries: CatalogSnapshot["dictionaries"],
  observedAtByTable?: ReadonlyMap<string, string>,
): CatalogInfo {
  const summaries = tables.map((table) => {
    const obsAt = observedAtByTable?.get(sourceKey(table.database, table.table));
    return Object.freeze({
      database: table.database,
      table: table.table,
      engine: table.engine,
      ...(table.comment ? { comment: table.comment } : {}),
      sortingKey: table.sortingKey,
      ...(table.partitionKey ? { partitionKey: table.partitionKey } : {}),
      ...(table.rows === undefined ? {} : { rows: table.rows }),
      ...(table.bytes === undefined ? {} : { bytes: table.bytes }),
      opened: true,
      ...(obsAt ? { observedAt: obsAt } : {}),
      columns: table.columns.length,
    });
  });
  const text = tabled(
    ["table", "engine", "sorting key", "rows", "columns", "comment"],
    summaries.map((one) => [`${one.database}.${one.table}`, one.engine, one.sortingKey.join(", "), one.rows ?? "", String(one.columns), one.comment ?? ""]),
  );
  const info: CatalogInfo = { tables: Object.freeze(summaries), dictionaries: Object.freeze([...dictionaries]), text };
  Object.defineProperty(info, INSPECT, { value: () => info.text });
  return Object.freeze(info);
}
