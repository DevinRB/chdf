// Pure DDL parser for View, Materialized View, and Refreshable Materialized View metadata (§4.1, L10, L13).
// Extracts view classification, RMV refresh cadence/dependencies, target tables, and FROM/JOIN sources
// strictly from `system.tables.create_table_query` without extra server queries.

import type { RefreshMeta, RmvSourceInfo, TableName, ViewKind, ViewMeta } from "../spec/contracts.ts";

export interface Token {
  readonly kind: "word" | "quoted" | "string" | "number" | "punct";
  /** The source slice. */
  readonly text: string;
  /** The decoded name or string. */
  readonly value: string;
  readonly from: number;
  readonly to: number;
}

const OPERATORS = ["<=>", "<=", ">=", "!=", "<>", "==", "::", "||", "->"];
const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", "0": "\0", b: "\b", f: "\f", a: "\x07", v: "\v", e: "\x1b" };

/** SQL text as tokens. Throws on an unterminated quote, a comment (unless `allowComments`), or an unknown char. */
export function tokens(sql: string, allowComments = false): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const from = i;
    if (c === "'" || c === "`" || c === '"') {
      let value = "";
      i++;
      for (;;) {
        if (i >= sql.length) throw new Error(`unterminated ${c} at ${from}`);
        const d = sql[i]!;
        if (d === "\\") {
          const e = sql[i + 1];
          if (e === undefined) throw new Error(`unterminated ${c} at ${from}`);
          if (e === "x") {
            const hex = sql.slice(i + 2, i + 4);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error(`bad \\x escape at ${i}`);
            value += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else {
            value += ESCAPES[e] ?? e;
            i += 2;
          }
        } else if (d === c) {
          if (sql[i + 1] === c) {
            value += c;
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          value += d;
          i++;
        }
      }
      out.push({ kind: c === "'" ? "string" : "quoted", text: sql.slice(from, i), value, from, to: i });
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      if (!allowComments) throw new Error(`comment at ${from}`);
      const nl = sql.indexOf("\n", i + 2);
      i = nl < 0 ? sql.length : nl + 1;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      if (!allowComments) throw new Error(`comment at ${from}`);
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) throw new Error(`unterminated comment at ${from}`);
      continue;
    }
    const number = /^(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(sql.slice(i));
    if (number && !/[A-Za-z_]/.test(sql[i + number[0].length] ?? "")) {
      i += number[0].length;
      out.push({ kind: "number", text: number[0], value: number[0], from, to: i });
      continue;
    }
    const word = /^[\p{L}_$][\p{L}\p{N}_$]*/u.exec(sql.slice(i));
    if (word) {
      i += word[0].length;
      out.push({ kind: "word", text: word[0], value: word[0], from, to: i });
      continue;
    }
    if (number) throw new Error(`number runs into a name at ${from}`);
    const op = OPERATORS.find((o) => sql.startsWith(o, i));
    if (op) i += op.length;
    else if ("()[]{},.;=<>+-*/%?:!@^|&~".includes(c)) i++;
    else throw new Error(`unexpected character ${JSON.stringify(c)} at ${from}`);
    out.push({ kind: "punct", text: sql.slice(from, i), value: sql.slice(from, i), from, to: i });
  }
  return out;
}

export const isWord = (token: Token | undefined, word: string): boolean => token?.kind === "word" && token.text.toUpperCase() === word;
export const isPunct = (token: Token | undefined, text: string): boolean => token?.kind === "punct" && token.text === text;
export const isIdent = (token: Token | undefined): token is Token => token?.kind === "word" || token?.kind === "quoted";
export const OPEN: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

/** The index of the bracket that closes the one at `at`. Throws when there is none. */
export function closing(list: readonly Token[], at: number): number {
  const stack: string[] = [];
  for (let i = at; i < list.length; i++) {
    const token = list[i]!;
    if (token.kind !== "punct") continue;
    if (OPEN[token.text]) stack.push(OPEN[token.text]!);
    else if (token.text === ")" || token.text === "]" || token.text === "}") {
      if (stack.pop() !== token.text) throw new Error(`unbalanced ${token.text} at ${token.from}`);
      if (stack.length === 0) return i;
    }
  }
  throw new Error(`unclosed ${list[at]!.text} at ${list[at]!.from}`);
}

/** The index after the token at `at`, or after the bracket it opens. */
export const after = (list: readonly Token[], at: number): number => (list[at]!.kind === "punct" && OPEN[list[at]!.text] ? closing(list, at) + 1 : at + 1);

/** The parts of a list between its commas, each as the tokens it holds: brackets are not looked into. */
export function parts(list: readonly Token[], from = 0, to = list.length): Token[][] {
  const out: Token[][] = [];
  let start = from;
  for (let i = from; i <= to; i++) {
    const token = list[i];
    if (i < to && token!.kind === "punct" && OPEN[token!.text]) {
      i = closing(list, i);
      continue;
    }
    if (i === to || isPunct(token, ",")) {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  return out;
}

const VIEW_ENGINES = new Set(["View", "ParameterizedView", "MaterializedView", "LiveView", "WindowView"]);

/** True when a ClickHouse `system.tables.engine` is a view / MV / RMV / live / window view engine. */
export const isViewEngine = (engine: string): boolean => VIEW_ENGINES.has(engine);

/** Maps ClickHouse engine + parsed refresh flag to the contract `ViewKind`. */
export function viewKindOf(engine: string, hasRefresh = false): ViewKind | undefined {
  switch (engine) {
    case "View":
    case "ParameterizedView":
      return "view";
    case "MaterializedView":
      return hasRefresh ? "refreshable" : "materialized";
    case "LiveView":
      return "live";
    case "WindowView":
      return "window";
    default:
      return undefined;
  }
}

const INTERVAL_UNITS = new Map<string, string>([
  ["NANOSECOND", "NANOSECOND"],
  ["NANOSECONDS", "NANOSECOND"],
  ["MICROSECOND", "MICROSECOND"],
  ["MICROSECONDS", "MICROSECOND"],
  ["MILLISECOND", "MILLISECOND"],
  ["MILLISECONDS", "MILLISECOND"],
  ["SECOND", "SECOND"],
  ["SECONDS", "SECOND"],
  ["MINUTE", "MINUTE"],
  ["MINUTES", "MINUTE"],
  ["HOUR", "HOUR"],
  ["HOURS", "HOUR"],
  ["DAY", "DAY"],
  ["DAYS", "DAY"],
  ["WEEK", "WEEK"],
  ["WEEKS", "WEEK"],
  ["MONTH", "MONTH"],
  ["MONTHS", "MONTH"],
  ["QUARTER", "QUARTER"],
  ["QUARTERS", "QUARTER"],
  ["YEAR", "YEAR"],
  ["YEARS", "YEAR"],
]);

const HEADER_STOP_WORDS = new Set([
  "REFRESH", "OFFSET", "RANDOMIZE", "DEPENDS", "SETTINGS", "APPEND", "TO",
  "ENGINE", "EMPTY", "DEFINER", "SQL", "COMMENT", "AS", "POPULATE",
]);

const CLAUSE_KEYWORDS = new Set([
  "WHERE", "PREWHERE", "GROUP", "HAVING", "WINDOW", "QUALIFY", "ORDER", "LIMIT",
  "OFFSET", "SETTINGS", "FORMAT", "UNION", "INTERSECT", "EXCEPT", "INTO",
  "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "GLOBAL",
  "LOCAL", "ANY", "ALL", "ASOF", "SEMI", "ANTI", "PASTE", "ARRAY",
  "NATURAL", "USING", "ON", "WITH", "SELECT", "FROM", "FINAL", "SAMPLE",
]);

function readTableRef(list: readonly Token[], at: number, defaultDb: string): { name: TableName; next: number } | null {
  const first = list[at];
  if (!isIdent(first)) return null;
  if (first.kind === "word" && CLAUSE_KEYWORDS.has(first.text.toUpperCase())) return null;
  if (isPunct(list[at + 1], ".") && isIdent(list[at + 2])) {
    return { name: { database: first.value, table: list[at + 2]!.value }, next: at + 3 };
  }
  return { name: { database: defaultDb, table: first.value }, next: at + 1 };
}

function readInterval(list: readonly Token[], at: number): { text: string; next: number } | null {
  const chunks: string[] = [];
  let p = at;
  while (p + 1 < list.length) {
    const num = list[p]!;
    const unitTok = list[p + 1]!;
    if (num.kind !== "number" || unitTok.kind !== "word") break;
    const unit = INTERVAL_UNITS.get(unitTok.text.toUpperCase());
    if (!unit) break;
    chunks.push(`${num.text} ${unit}`);
    p += 2;
  }
  return chunks.length ? { text: chunks.join(" "), next: p } : null;
}

function dedupeTables(tables: readonly TableName[]): TableName[] {
  const seen = new Set<string>();
  const out: TableName[] = [];
  for (const t of tables) {
    const key = `${t.database}\0${t.table}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ database: t.database, table: t.table });
  }
  return out;
}

function hasTopLevelQueryKeyword(list: readonly Token[], from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    const tok = list[i]!;
    if (tok.kind === "punct" && OPEN[tok.text]) {
      i = closing(list, i);
      continue;
    }
    if (isWord(tok, "SELECT")) return true;
  }
  return false;
}

function skipTableModifiers(list: readonly Token[], at: number, to: number): number {
  let i = at;
  while (i < to) {
    if (isWord(list[i], "FINAL")) {
      i++;
      continue;
    }
    if (isWord(list[i], "SAMPLE")) {
      i++;
      if (i < to && list[i]!.kind === "number") i++;
      if (i + 1 < to && isWord(list[i], "OFFSET") && list[i + 1]!.kind === "number") i += 2;
      continue;
    }
    if (isWord(list[i], "AS") && i + 1 < to && isIdent(list[i + 1])) {
      i += 2;
      continue;
    }
    const tok = list[i]!;
    if (isIdent(tok) && (tok.kind === "quoted" || !CLAUSE_KEYWORDS.has(tok.text.toUpperCase()))) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

interface QueryFrame {
  readonly from: number;
  readonly to: number;
  readonly ctes: Set<string>;
}

interface PositionedTable {
  readonly pos: number;
  readonly name: TableName;
}

/** Extracts deduplicated `FROM`/`JOIN` source table references using an explicit work stack (L13). */
function extractQuerySources(list: readonly Token[], start: number, defaultDb: string): TableName[] {
  const found: PositionedTable[] = [];
  const stack: QueryFrame[] = [{ from: start, to: list.length, ctes: new Set() }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    let { from, to } = frame;
    const ctes = frame.ctes;
    while (from + 1 < to && isPunct(list[from], "(") && closing(list, from) === to - 1) {
      from++;
      to--;
    }
    if (from >= to) continue;

    const isQuery = hasTopLevelQueryKeyword(list, from, to);
    if (!isQuery) {
      // Expression/bracket container: descend into any inner parenthesized sub-expressions cleanly.
      for (let i = from; i < to; i++) {
        if (list[i]!.kind === "punct" && OPEN[list[i]!.text]) {
          const end = closing(list, i);
          if (isPunct(list[i], "(") && end < to) stack.push({ from: i + 1, to: end, ctes: new Set(ctes) });
          i = end;
        }
      }
      continue;
    }

    let expectHead = true;
    for (let i = from; i < to; i++) {
      const tok = list[i]!;
      if (tok.kind === "punct" && OPEN[tok.text]) {
        const end = closing(list, i);
        if (isPunct(tok, "(") && end < to) stack.push({ from: i + 1, to: end, ctes: new Set(ctes) });
        i = end;
        continue;
      }

      if (expectHead && isWord(tok, "WITH")) {
        // Scan CTE list up to top-level SELECT.
        let sel = -1;
        for (let k = i + 1; k < to; k = after(list, k)) {
          if (isWord(list[k], "SELECT")) {
            sel = k;
            break;
          }
        }
        if (sel > i) {
          for (const part of parts(list, i + 1, sel)) {
            if (!part.length) continue;
            // CTE form: `name [(cols)] AS (subquery)`
            let p = 0;
            const head = part[p];
            if (isIdent(head)) {
              p++;
              if (p < part.length && isPunct(part[p], "(")) p = closing(part, p) + 1;
              if (p + 1 < part.length && isWord(part[p], "AS") && isPunct(part[p + 1], "(")) {
                ctes.add(head.value);
              }
            }
            // Scan any `(subquery)` tokens inside this CTE or ClickHouse `WITH expr AS alias` item.
            for (let k = 0; k < part.length; k++) {
              if (isPunct(part[k], "(")) {
                const pClose = closing(part, k);
                // Rebase token index relative to `list` via token identity search in `[i+1, sel)`:
                const openTok = part[k]!;
                for (let idx = i + 1; idx < sel; idx++) {
                  if (list[idx] === openTok) {
                    const listClose = closing(list, idx);
                    stack.push({ from: idx + 1, to: listClose, ctes: new Set(ctes) });
                    break;
                  }
                }
                k = pClose;
              }
            }
          }
          i = sel - 1;
          expectHead = false;
          continue;
        }
      }

      if (isWord(tok, "SELECT")) {
        expectHead = false;
        continue;
      }
      if (isWord(tok, "UNION") || isWord(tok, "INTERSECT") || isWord(tok, "EXCEPT")) {
        expectHead = true;
        continue;
      }

      // `ARRAY JOIN` / `LEFT ARRAY JOIN` expands an array column, never a source table.
      if (isWord(tok, "ARRAY") && isWord(list[i + 1], "JOIN")) {
        i += 1;
        continue;
      }
      if (isWord(tok, "LEFT") && isWord(list[i + 1], "ARRAY") && isWord(list[i + 2], "JOIN")) {
        i += 2;
        continue;
      }

      const isFrom = isWord(tok, "FROM") && !isWord(list[i - 1], "DISTINCT");
      const isJoin = isWord(tok, "JOIN");
      if (!isFrom && !isJoin) continue;

      let p = i + 1;
      for (;;) {
        if (p >= to) break;
        if (isPunct(list[p], "(")) {
          const end = closing(list, p);
          if (end < to) stack.push({ from: p + 1, to: end, ctes: new Set(ctes) });
          p = skipTableModifiers(list, end + 1, to);
        } else if (isIdent(list[p]) && isPunct(list[p + 1], "(")) {
          // Table function like `numbers(10)` or `view(SELECT ...)`.
          const end = closing(list, p + 1);
          if (end < to) stack.push({ from: p + 2, to: end, ctes: new Set(ctes) });
          p = skipTableModifiers(list, end + 1, to);
        } else {
          const ref = readTableRef(list, p, defaultDb);
          if (!ref) break;
          const isQualified = isPunct(list[p + 1], ".") && isIdent(list[p + 2]);
          if (isQualified || !ctes.has(ref.name.table)) found.push({ pos: p, name: ref.name });
          p = skipTableModifiers(list, ref.next, to);
        }
        if (isFrom && p < to && isPunct(list[p], ",")) {
          p++;
          continue;
        }
        break;
      }
      i = p - 1;
    }
  }

  found.sort((a, b) => a.pos - b.pos);
  return dedupeTables(found.map((entry) => entry.name));
}

function extractViewParameters(definition: string, list: readonly Token[], start: number): [string, string][] {
  const seen = new Set<string>();
  const out: [string, string][] = [];
  for (let i = start; i < list.length; i++) {
    if (!isPunct(list[i], "{")) continue;
    const end = closing(list, i);
    const nameTok = list[i + 1];
    const colonTok = list[i + 2];
    const typeFirst = list[i + 3];
    if (isIdent(nameTok) && isPunct(colonTok, ":") && typeFirst?.kind === "word" && end > i + 3) {
      const paramName = nameTok.value;
      const typeEndTok = list[end - 1]!;
      const paramType = definition.slice(typeFirst.from, typeEndTok.to).trim();
      if (paramType && !seen.has(paramName)) {
        seen.add(paramName);
        out.push([paramName, paramType]);
      }
      i = end;
    }
  }
  return out;
}

/**
 * Parses View / Materialized View / Refreshable Materialized View metadata purely from a server's
 * `create_table_query` DDL string. Returns `undefined` for empty/withheld definitions or non-view DDL.
 */
export function parseViewMeta(defaultDb: string, definition: string | null | undefined, engine?: string): ViewMeta | undefined {
  if (!definition) return undefined;
  if (engine && !isViewEngine(engine)) return undefined;

  let list: Token[];
  try {
    list = tokens(definition, true);
  } catch {
    return undefined;
  }
  if (!list.length || !(isWord(list[0], "CREATE") || isWord(list[0], "ATTACH"))) return undefined;

  // Verify every bracket balances before reading clauses.
  try {
    for (let i = 0; i < list.length; i++) {
      if (list[i]!.kind === "punct" && OPEN[list[i]!.text]) i = closing(list, i);
    }
  } catch {
    return undefined;
  }

  let viewAt = -1;
  for (let i = 1; i < list.length; i++) {
    if (isPunct(list[i], "(") || isWord(list[i], "AS")) break;
    if (isWord(list[i], "VIEW")) {
      viewAt = i;
      break;
    }
  }
  if (viewAt < 0) return undefined;

  let cur = viewAt + 1;
  if (isWord(list[cur], "IF") && isWord(list[cur + 1], "NOT") && isWord(list[cur + 2], "EXISTS")) cur += 3;
  // Skip the view's own name (`[db.]name`).
  if (!isIdent(list[cur])) return undefined;
  cur += isPunct(list[cur + 1], ".") && isIdent(list[cur + 2]) ? 3 : 1;

  if (isWord(list[cur], "UUID") && list[cur + 1]?.kind === "string") cur += 2;
  if (isWord(list[cur], "ON") && isWord(list[cur + 1], "CLUSTER")) {
    cur += 2;
    if (list[cur] && (isIdent(list[cur]) || list[cur]!.kind === "string")) cur++;
  }

  let refreshMode: "every" | "after" | undefined;
  let refreshInterval: string | undefined;
  let refreshOffset: string | undefined;
  let refreshEmpty = false;
  let refreshAppend = false;
  let refreshRandomize: string | undefined;
  let refreshDependsOn: TableName[] | undefined;
  let populate = false;
  let target: TableName | undefined;
  let sawEngine = false;
  let selectAt = -1;

  while (cur < list.length) {
    const tok = list[cur]!;
    if (tok.kind === "punct" && OPEN[tok.text]) {
      cur = closing(list, cur) + 1;
      continue;
    }
    if (isWord(tok, "AS")) {
      selectAt = cur + 1;
      break;
    }
    if (isWord(tok, "ENGINE")) {
      sawEngine = true;
      cur++;
      continue;
    }
    if (isWord(tok, "REFRESH") && (isWord(list[cur + 1], "EVERY") || isWord(list[cur + 1], "AFTER"))) {
      const mode = isWord(list[cur + 1], "EVERY") ? "every" : "after";
      const iv = readInterval(list, cur + 2);
      if (iv) {
        refreshMode = mode;
        refreshInterval = iv.text;
        cur = iv.next;
        continue;
      }
    }
    if (isWord(tok, "OFFSET")) {
      const iv = readInterval(list, cur + 1);
      if (iv) {
        refreshOffset = iv.text;
        cur = iv.next;
        continue;
      }
    }
    if (isWord(tok, "EMPTY")) {
      refreshEmpty = true;
      cur++;
      continue;
    }
    if (isWord(tok, "POPULATE")) {
      populate = true;
      cur++;
      continue;
    }
    if (isWord(tok, "RANDOMIZE") && isWord(list[cur + 1], "FOR")) {
      const iv = readInterval(list, cur + 2);
      if (iv) {
        refreshRandomize = iv.text;
        cur = iv.next;
        continue;
      }
    }
    if (isWord(tok, "DEPENDS") && isWord(list[cur + 1], "ON")) {
      const deps: TableName[] = [];
      let p = cur + 2;
      while (p < list.length) {
        const ref = readTableRef(list, p, defaultDb);
        if (!ref) break;
        deps.push(ref.name);
        p = ref.next;
        if (isPunct(list[p], ",")) p++;
        else break;
      }
      if (deps.length) refreshDependsOn = dedupeTables(deps);
      cur = p;
      continue;
    }
    if (isWord(tok, "SETTINGS")) {
      cur++;
      while (cur < list.length) {
        const t = list[cur]!;
        if (isPunct(t, "(")) break;
        if (t.kind === "word" && HEADER_STOP_WORDS.has(t.text.toUpperCase()) && !isPunct(list[cur + 1], "=")) break;
        cur++;
      }
      continue;
    }
    if (isWord(tok, "APPEND")) {
      refreshAppend = true;
      cur++;
      continue;
    }
    if (!sawEngine && isWord(tok, "TO")) {
      const isToInner = isWord(list[cur + 1], "INNER") && !isPunct(list[cur + 2], ".");
      if (!isToInner) {
        const ref = readTableRef(list, cur + 1, defaultDb);
        if (ref) {
          target = ref.name;
          cur = ref.next;
          if (isWord(list[cur], "UUID") && list[cur + 1]?.kind === "string") cur += 2;
          continue;
        }
      }
    }
    if (isWord(tok, "DEFINER")) {
      cur++;
      if (isPunct(list[cur], "=")) cur++;
      if (cur < list.length) cur++;
      continue;
    }
    if (isWord(tok, "SQL") && isWord(list[cur + 1], "SECURITY")) {
      cur += 2;
      if (cur < list.length) cur++;
      continue;
    }
    if (isWord(tok, "COMMENT") && list[cur + 1]?.kind === "string") {
      cur += 2;
      continue;
    }
    cur++;
  }

  const sources = selectAt > 0 && selectAt < list.length ? extractQuerySources(list, selectAt, defaultDb) : [];
  const parameters =
    selectAt > 0 && selectAt < list.length && (!engine || engine === "ParameterizedView" || engine === "View")
      ? extractViewParameters(definition, list, selectAt)
      : [];
  const refresh: RefreshMeta | undefined = refreshMode && refreshInterval
    ? {
        mode: refreshMode,
        interval: refreshInterval,
        ...(refreshOffset ? { offset: refreshOffset } : {}),
        ...(refreshEmpty ? { empty: true } : {}),
        ...(refreshAppend ? { append: true } : {}),
        ...(refreshRandomize ? { randomize: refreshRandomize } : {}),
        ...(refreshDependsOn?.length ? { dependsOn: refreshDependsOn } : {}),
      }
    : undefined;

  return {
    ...(target ? { target } : {}),
    ...(sources.length ? { sources } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(refresh ? { refresh } : {}),
    ...(populate ? { populate: true } : {}),
  };
}

/** Converts parsed RMV `ViewMeta` into a target storage table's `RmvSourceInfo`. */
export function toRmvSourceInfo(database: string, view: string, meta: ViewMeta): RmvSourceInfo {
  const cadence = meta.refresh
    ? `${meta.refresh.mode.toUpperCase()} ${meta.refresh.interval}${meta.refresh.offset ? ` OFFSET ${meta.refresh.offset}` : ""}`
    : undefined;
  return {
    database,
    view,
    ...(cadence ? { cadence } : {}),
    ...(meta.refresh?.append ? { append: true } : {}),
    ...(meta.sources?.length ? { sources: meta.sources } : {}),
  };
}

export interface RawViewRow {
  readonly database: string;
  readonly table: string;
  readonly engine: string;
  readonly definition?: string | null | undefined;
}

/**
 * Scans all raw server table rows (including columnless MVs) in deterministic `(database, table)`
 * order and indexes each target table `(database\0table)` to the first RMV that populates it.
 */
export function collectRmvTargets(rows: readonly RawViewRow[]): {
  readonly viewMetaByKey: Map<string, ViewMeta>;
  readonly rmvByTarget: Map<string, RmvSourceInfo>;
} {
  const viewMetaByKey = new Map<string, ViewMeta>();
  const rmvByTarget = new Map<string, RmvSourceInfo>();
  const sorted = [...rows].sort((a, b) => (a.database < b.database ? -1 : a.database > b.database ? 1 : a.table < b.table ? -1 : a.table > b.table ? 1 : 0));
  for (const row of sorted) {
    if (!isViewEngine(row.engine) || !row.definition) continue;
    const meta = parseViewMeta(row.database, row.definition, row.engine);
    if (!meta) continue;
    viewMetaByKey.set(`${row.database}\0${row.table}`, meta);
    if (meta.refresh && meta.target) {
      const targetKey = `${meta.target.database}\0${meta.target.table}`;
      if (!rmvByTarget.has(targetKey)) {
        rmvByTarget.set(targetKey, toRmvSourceInfo(row.database, row.table, meta));
      }
    }
  }
  return { viewMetaByKey, rmvByTarget };
}
