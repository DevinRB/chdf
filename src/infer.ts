// Model inference (spec §8.5, decisions/0092): the closed table of rules that
// populates `TableRoles.inferred` from catalog metadata, shared by `src/pull.ts`
// and live `connect()` introspection (`src/connect.ts`), plus source provenance
// reporting for `frame.info()` (`src/info.ts`). Pure (L10).

import type { ChDtype, ColumnInfo, InferredFact, Roles, TableInfo } from "../spec/contracts.ts";

function bareDtype(d: ChDtype): ChDtype {
  let at = d;
  while (at.kind === "nullable" || at.kind === "lowCardinality" || at.kind === "simpleAggregateFunction") at = at.inner;
  return at;
}

const isTemporal = (c: ColumnInfo): boolean => {
  const k = bareDtype(c.dtype).kind;
  return k === "date" || k === "datetime" || k === "datetime64";
};

const isNumeric = (c: ColumnInfo): boolean => {
  const k = bareDtype(c.dtype).kind;
  return k === "int" || k === "float" || k === "decimal";
};

/** Extract column identifiers referenced by a ClickHouse key expression (excluding function calls). */
export function extractRefs(expr: string, known: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const re = /`((?:[^`\\]|\\.|``)+)`|"((?:[^"\\]|\\.|"")+)"|'[^'\\]*(?:\\.[^'\\]*)*'|([A-Za-z_][A-Za-z0-9_]*)\s*(\(?)/g;
  for (let m = re.exec(expr); m; m = re.exec(expr)) {
    let name: string | undefined;
    if (m[1] !== undefined) name = m[1].replace(/``/g, "`").replace(/\\(.)/g, "$1");
    else if (m[2] !== undefined) name = m[2].replace(/""/g, '"').replace(/\\(.)/g, "$1");
    else if (m[3] !== undefined && !m[4]) name = m[3];
    if (name !== undefined && known.has(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Bare column identifier if a sorting-key item is a single column name (possibly backtick/double-quoted), else null. */
export function bareKeyCol(entry: string, known: ReadonlySet<string>): string | null {
  const trimmed = entry.trim();
  if (known.has(trimmed)) return trimmed;
  if (trimmed.length >= 2 && ((trimmed.startsWith("`") && trimmed.endsWith("`")) || (trimmed.startsWith('"') && trimmed.endsWith('"')))) {
    const q = trimmed[0]!;
    const inner = trimmed.slice(1, -1).replaceAll(q + q, q).replace(/\\(.)/g, "$1");
    if (known.has(inner)) return inner;
  }
  return null;
}

/** Split top-level comma-separated arguments inside a ClickHouse engine parameter list `Engine(...)`. */
function engineArgs(definition: string | null | undefined, engineRe: RegExp): string[] | null {
  if (!definition) return null;
  const m = engineRe.exec(definition);
  if (!m) return null;
  const inner = m[1]!.trim();
  if (!inner) return [];
  const args: string[] = [];
  let start = 0;
  let depth = 0;
  let inStr: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === inStr) inStr = null;
    } else if (ch === "'" || ch === "`" || ch === '"') inStr = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && ch === ",") {
      args.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

/** Non-string-literal trailing arguments of a MergeTree engine (skips Replicated/Shared ZooKeeper path & replica literals). */
function engineNonStringArgs(definition: string | null | undefined, engineRe: RegExp): string[] {
  const args = engineArgs(definition, engineRe);
  if (!args) return [];
  let idx = 0;
  while (idx < args.length && args[idx]!.startsWith("'")) idx++;
  return args.slice(idx);
}

/** Explicit SummingMergeTree column list from a CREATE TABLE definition, or "all" when omitted, or null for other engines. */
function summingSpec(engine: string, definition: string | null | undefined, known: ReadonlySet<string>): string[] | "all" | null {
  if (!/(?:^|Replicated|Shared)SummingMergeTree$/.test(engine)) return null;
  const args = engineArgs(definition, /SummingMergeTree\s*\(([\s\S]*?)\)\s*(?:PARTITION|PRIMARY|ORDER|SAMPLE|TTL|SETTINGS|$)/i);
  if (!args || !args.length) return "all";
  const lastArg = args[args.length - 1]!;
  if (!lastArg || lastArg.startsWith("'")) return "all";
  const cols = extractRefs(lastArg, known);
  return cols.length ? cols : "all";
}

/**
 * Infer `TableRoles.inferred` from catalog metadata according to the settled rules of §8.5 (decisions/0092, 0176).
 * Inferred facts set defaults only and are never evidence.
 */
export function inferRoles(
  engine: string,
  sortingKey: readonly string[],
  partitionKey: string | undefined,
  columns: readonly ColumnInfo[],
  definition?: string | null,
): Roles {
  const byName = new Map(columns.map((c) => [c.name, c]));
  const known = new Set(byName.keys());

  // 1. Dimensions by type: Enum, Bool, LowCardinality (§4.3, §8.5).
  const isLowCard = (d: ChDtype): boolean => d.kind === "lowCardinality" || (d.kind === "simpleAggregateFunction" && isLowCard(d.inner));
  const dimensions = columns
    .filter((c) => isLowCard(c.dtype) || /^(enum|bool)$/.test(bareDtype(c.dtype).kind))
    .map((c) => [c.name, {}] as const);

  // 2. eventTime: unique temporal column referenced in sortingKey, else unique one in partitionKey.
  const sortTemporal: { col: string; idx: number }[] = [];
  for (let i = 0; i < sortingKey.length; i++) {
    for (const ref of extractRefs(sortingKey[i]!, known)) {
      if (isTemporal(byName.get(ref)!) && !sortTemporal.some((s) => s.col === ref)) {
        sortTemporal.push({ col: ref, idx: i });
      }
    }
  }
  let eventTime: string | undefined;
  let eventTimeIdx = -1;
  if (sortTemporal.length === 1) {
    eventTime = sortTemporal[0]!.col;
    eventTimeIdx = sortTemporal[0]!.idx;
  } else if (sortTemporal.length === 0 && partitionKey) {
    const partTemporal = extractRefs(partitionKey, known).filter((c) => isTemporal(byName.get(c)!));
    if (partTemporal.length === 1) eventTime = partTemporal[0]!;
  }

  // 3. entityKeys: bare sorting-key columns strictly preceding eventTime when every preceding entry is bare.
  let entityKeys: readonly string[] | undefined;
  if (eventTime !== undefined && eventTimeIdx > 0) {
    const prefix = sortingKey.slice(0, eventTimeIdx).map((e) => bareKeyCol(e, known));
    if (prefix.every((c): c is string => c !== null)) entityKeys = prefix;
  }

  // 4. measure: additive from SummingMergeTree, SimpleAggregateFunction(sum, T),
  //    or CollapsingMergeTree / VersionedCollapsingMergeTree sign column (decision 0176).
  const measures: (readonly [string, { readonly kind: "additive" }])[] = [];
  const seenMeasure = new Set<string>();
  const sum = summingSpec(engine, definition, known);
  if (sum === "all") {
    for (const c of columns) {
      if (!c.keys.primary && !c.keys.sorting && isNumeric(c)) {
        seenMeasure.add(c.name);
        measures.push([c.name, { kind: "additive" }]);
      }
    }
  } else if (Array.isArray(sum)) {
    for (const col of sum) {
      if (!seenMeasure.has(col)) {
        seenMeasure.add(col);
        measures.push([col, { kind: "additive" }]);
      }
    }
  }
  for (const c of columns) {
    if (/^SimpleAggregateFunction\(\s*sum\s*,/i.test(c.typeText) && !seenMeasure.has(c.name)) {
      seenMeasure.add(c.name);
      measures.push([c.name, { kind: "additive" }]);
    }
  }

  // 5. ReplacingMergeTree(ver) / CollapsingMergeTree(sign) / VersionedCollapsingMergeTree(sign, ver) (decision 0176).
  let recordedAt: { readonly column: string } | undefined;
  let tieBreakSeq: string | undefined;
  const applyVersionCol = (rawArg: string | undefined): void => {
    if (!rawArg) return;
    const col = bareKeyCol(rawArg, known);
    if (!col) return;
    const info = byName.get(col)!;
    if (isTemporal(info)) {
      recordedAt = { column: col };
    } else if (isNumeric(info) && eventTime !== undefined && col !== eventTime) {
      tieBreakSeq = col;
    }
  };
  if (/(?:^|Replicated|Shared)ReplacingMergeTree$/.test(engine)) {
    const args = engineNonStringArgs(definition, /ReplacingMergeTree\s*\(([\s\S]*?)\)\s*(?:PARTITION|PRIMARY|ORDER|SAMPLE|TTL|SETTINGS|$)/i);
    applyVersionCol(args[0]);
  } else if (/(?:^|Replicated|Shared)VersionedCollapsingMergeTree$/.test(engine)) {
    const args = engineNonStringArgs(definition, /VersionedCollapsingMergeTree\s*\(([\s\S]*?)\)\s*(?:PARTITION|PRIMARY|ORDER|SAMPLE|TTL|SETTINGS|$)/i);
    const signCol = args[0] ? bareKeyCol(args[0], known) : null;
    if (signCol && !seenMeasure.has(signCol)) {
      seenMeasure.add(signCol);
      measures.push([signCol, { kind: "additive" }]);
    }
    applyVersionCol(args[1]);
  } else if (/(?:^|Replicated|Shared)CollapsingMergeTree$/.test(engine)) {
    const args = engineNonStringArgs(definition, /CollapsingMergeTree\s*\(([\s\S]*?)\)\s*(?:PARTITION|PRIMARY|ORDER|SAMPLE|TTL|SETTINGS|$)/i);
    const signCol = args[0] ? bareKeyCol(args[0], known) : null;
    if (signCol && !seenMeasure.has(signCol)) {
      seenMeasure.add(signCol);
      measures.push([signCol, { kind: "additive" }]);
    }
  }

  const identifiers: [string, { readonly scheme: string }][] = [];
  for (const c of columns) {
    if (bareDtype(c.dtype).kind !== "string") continue;
    const regex = c.domain?.pattern?.regex;
    const m = regex ? /^\^([A-Za-z][A-Za-z0-9_-]*):/.exec(regex) : null;
    if (m) identifiers.push([c.name, { scheme: m[1]! }]);
  }

  return {
    ...(entityKeys?.length ? { entityKeys } : {}),
    ...(eventTime !== undefined ? { eventTime } : {}),
    ...(tieBreakSeq !== undefined ? { tieBreakSeq } : {}),
    ...(recordedAt !== undefined ? { recordedAt } : {}),
    ...(measures.length ? { measures } : {}),
    ...(dimensions.length ? { dimensions } : {}),
    ...(identifiers.length ? { identifiers } : {}),
  };
}

/** Describe the catalog rule that produced an inferred role on `frame.info()` (§8.5, decisions/0092, 0176). */
export function describeInferred(
  roles: Roles,
  inferred: ReadonlySet<string>,
  originTable: (col: string) => TableInfo | undefined,
  originColumn: (col: string) => ColumnInfo | undefined,
): readonly InferredFact[] {
  const out: InferredFact[] = [];
  if (roles.eventTime !== undefined && inferred.has("eventTime")) {
    const col = roles.eventTime;
    const tbl = originTable(col);
    const orig = originColumn(col);
    const known = new Set(tbl?.columns.map((c) => c.name) ?? []);
    const origName = orig?.name ?? col;
    const inSort = tbl?.sortingKey.some((entry) => extractRefs(entry, known).includes(origName));
    const source = inSort ? "sortingKey" : tbl?.partitionKey && extractRefs(tbl.partitionKey, known).includes(origName) ? "partitionKey" : "inferred";
    out.push(Object.freeze({ fact: "eventTime", columns: Object.freeze([col]), source }));
  }
  if (roles.entityKeys?.length && inferred.has("entityKeys")) {
    const tbl = originTable(roles.entityKeys[0]!);
    const source = tbl?.sortingKey.length ? "sortingKey prefix before eventTime" : "inferred";
    out.push(Object.freeze({ fact: "entityKeys", columns: Object.freeze([...roles.entityKeys]), source }));
  }
  if (roles.tieBreakSeq !== undefined && inferred.has("tieBreakSeq")) {
    const col = roles.tieBreakSeq;
    const tbl = originTable(col);
    const source = tbl && /(?:^|Replicated|Shared)(?:Replacing|VersionedCollapsing)MergeTree$/.test(tbl.engine) ? `${tbl.engine}(ver)` : "inferred";
    out.push(Object.freeze({ fact: "tieBreakSeq", columns: Object.freeze([col]), source }));
  }
  if (roles.recordedAt !== undefined && inferred.has("recordedAt")) {
    const col = roles.recordedAt.column;
    const tbl = originTable(col);
    const source = tbl && /(?:^|Replicated|Shared)(?:Replacing|VersionedCollapsing)MergeTree$/.test(tbl.engine) ? `${tbl.engine}(ver)` : "inferred";
    out.push(Object.freeze({ fact: "recordedAt", columns: Object.freeze([col]), source }));
  }
  for (const [col] of roles.measures ?? []) {
    if (!inferred.has(`measures\0${col}`)) continue;
    const tbl = originTable(col);
    const orig = originColumn(col);
    const source = orig && /^SimpleAggregateFunction\(\s*sum\s*,/i.test(orig.typeText)
      ? "SimpleAggregateFunction(sum)"
      : tbl && /(?:^|Replicated|Shared)(?:Versioned)?CollapsingMergeTree$/.test(tbl.engine)
        ? `${tbl.engine}(sign)`
        : tbl && /(?:^|Replicated|Shared)SummingMergeTree$/.test(tbl.engine)
          ? tbl.engine
          : "inferred";
    out.push(Object.freeze({ fact: "measure", columns: Object.freeze([col]), source }));
  }
  for (const [col] of roles.dimensions ?? []) {
    if (!inferred.has(`dimensions\0${col}`)) continue;
    const orig = originColumn(col);
    let source = "inferred";
    if (orig) {
      if (orig.dtype.kind === "lowCardinality") source = "type: LowCardinality";
      else if (bareDtype(orig.dtype).kind === "enum") source = "type: Enum";
      else if (bareDtype(orig.dtype).kind === "bool") source = "type: Bool";
      else source = "observation";
    }
    out.push(Object.freeze({ fact: "dimension", columns: Object.freeze([col]), source }));
  }
  for (const [col] of roles.identifiers ?? []) {
    if (!inferred.has(`identifiers\0${col}`)) continue;
    out.push(Object.freeze({ fact: "identifier", columns: Object.freeze([col]), source: "CHECK match constraint" }));
  }
  return Object.freeze(out);
}
