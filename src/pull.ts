// What `chdf pull` does with what the server says (spec §3.2, §4.1, §4.2, §4.6):
// metadata rows in, a `CatalogSnapshot` and its static types out.
//
// This is not statically imported by `index.ts` or `connect.ts`: a page that
// loads a snapshot does not carry what wrote it. `connect.ts` loads it lazily
// via dynamic `import("./pull.ts")` only inside `introspectSnapshot()` during
// snapshot-less live DDL introspection, while `chdf pull` (`src/cli.ts`,
// `tools/pull.ts`) and `src/sources.ts` import it directly. Nothing here
// performs I/O (L10): the caller sends the statements below and hands over the
// rows, the server's version and the time.
//
// Constraints are read out of the table definition (`create_table_query`), on
// every server and for every identity: the system table of constraints is
// behind a grant of its own and is not used (spec §4.1, decision 0030, which
// closed O-21). A dictionary is read the same way, out of its own definition in
// `system.tables`, and for the same reason (decision 0033). `recognise` takes a constraint's expression as the server
// stores it and compares shapes, never expression text (spec §4.2). A
// constraint that names a column the pulling identity cannot read is dropped,
// and so is the domain it would declare: `shownConstraints`.

import type { Catalog, CatalogSnapshot, CatalogTypes, ChDtype, ColumnInfo, ConstraintInfo, DictionaryInfo, Domain, DomainSource, Field, Observations, ProjectionInfo, RoleOverlay, Roles, SemanticTable, SkipIndexInfo, TableInfo, TableSemanticsOverlay } from "../spec/contracts.ts";
import { catalog, specOf, versionOf } from "./catalog.ts";
import { typeText } from "./classify.ts";
import { parseDtype } from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import { inferRoles } from "./infer.ts";
import { ANY_ROLES, FIXED, MAX_DEPTH, MAX_NODES, TABLES, among, flag, name, readOverlays, readRoles, shape, text, walk, type Type } from "./load.ts";
import { createModel } from "./model.ts";
import type { RType } from "./types.ts";
import { canonical, compareCanonical } from "./value.ts";
import { OPEN, after, closing, collectRmvTargets, isPunct, isViewEngine, isWord, parseViewMeta, parts, tokens, viewKindOf, type Token } from "./viewmeta.ts";

// ---- the statements ------------------------------------------------------------
//
// All metadata: none scans data (spec §4.1). Each is sent with `{databases:Array(String)}`
// and answers in text, so a count past 2^53 and a NULL total arrive as they are.

export const STATEMENTS = {
  tables:
    "SELECT database, name, engine, comment, sorting_key, primary_key, partition_key, sampling_key, toString(total_rows) AS rows, toString(total_bytes) AS bytes, create_table_query AS definition " +
    // A dictionary is a row here, engine `Dictionary`, and is read from its definition. The storage a materialized view makes
    // for itself, and the table a refreshable one fills while it refreshes, are not tables anyone named.
    "FROM system.tables WHERE database IN {databases:Array(String)} AND NOT is_temporary AND NOT startsWith(name, '.inner') AND NOT startsWith(name, '.tmp.inner') ORDER BY database, name",
  columns:
    "SELECT database, table, name, toString(position) AS ordinal, type, comment, default_kind, toString(is_in_sorting_key) AS sorting, toString(is_in_primary_key) AS `primary`, " +
    "toString(is_in_partition_key) AS `partition`, toString(is_in_sampling_key) AS sampling, toString(data_compressed_bytes) AS compressed " +
    "FROM system.columns WHERE database IN {databases:Array(String)} ORDER BY database, table, position",
  // What `fn` and `aggFn` are checked against (§5.5). These do not read the databases: a function is the server's.
  functions: "SELECT name, toString(is_aggregate) AS aggregate FROM system.functions ORDER BY name",
  combinators: "SELECT name FROM system.aggregate_function_combinators ORDER BY name",
} as const;

/** ClickHouse 26.11+ `system.functions` query including `signature` (fall back to `STATEMENTS.functions` on older servers). */
export const FUNCTIONS_WITH_SIGNATURE_SQL =
  "SELECT name, toString(is_aggregate) AS aggregate, signature FROM system.functions ORDER BY name";

export interface TablePattern {
  readonly database?: string;
  readonly table: string;
}

export interface TableFilter {
  readonly include: readonly TablePattern[];
  readonly exclude: readonly TablePattern[];
}

export interface PullParam {
  readonly name: string;
  readonly type: string;
  readonly value: unknown;
}

export interface PullQuerySpec {
  readonly sql: string;
  readonly params: readonly PullParam[];
}

const globToRegExp = (pat: string): RegExp =>
  new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

/** Convert `*` wildcard globs to ClickHouse `LIKE` patterns, escaping literal `\`, `%`, and `_` (L8). */
export const globToLikePattern = (pat: string): string =>
  pat.replace(/([%_\\])/g, "\\$1").replace(/\*/g, "%");

/** Parse comma-separated `--table` / `--exclude` patterns (`foo`, `db.foo`, or `*` globs). */
export function parseTablePatterns(raw: string, flagName = "--table"): TablePattern[] {
  const rawParts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!rawParts.length) fail("E-TYPE", `chdf pull ${flagName} requires at least one table pattern.`);
  return rawParts.map((pat) => {
    const dot = pat.indexOf(".");
    if (dot < 0) return { table: pat };
    const database = pat.slice(0, dot).trim();
    const table = pat.slice(dot + 1).trim();
    if (!database || !table) {
      fail("E-TYPE", `Invalid ${flagName} pattern ${JSON.stringify(pat)}; expected <table> or <db>.<table>.`);
    }
    return { database, table };
  });
}

/** Compile include/exclude patterns into a pure `(database, table) => boolean` predicate (L10). */
export function compileTableFilter(filter: TableFilter): (database: string, table: string) => boolean {
  const compile = (pats: readonly TablePattern[]) =>
    pats.map((p) => ({
      dbRe: p.database !== undefined ? globToRegExp(p.database) : undefined,
      tableRe: globToRegExp(p.table),
    }));
  const inc = compile(filter.include);
  const exc = compile(filter.exclude);
  return (database: string, table: string): boolean => {
    if (inc.length > 0 && !inc.some((p) => (p.dbRe === undefined || p.dbRe.test(database)) && p.tableRe.test(table))) {
      return false;
    }
    if (exc.some((p) => (p.dbRe === undefined || p.dbRe.test(database)) && p.tableRe.test(table))) {
      return false;
    }
    return true;
  };
}

function buildFilterWhere(
  filter: TableFilter,
  tableCol: "name" | "table",
): { readonly sql: string; readonly params: readonly PullParam[] } {
  const params: PullParam[] = [];
  const clauses: string[] = [];

  if (filter.include.length > 0) {
    if (filter.include.every((p) => p.database === undefined && !p.table.includes("*"))) {
      params.push({ name: "includeTables", type: "Array(String)", value: filter.include.map((p) => p.table) });
      clauses.push(`${tableCol} IN {includeTables:Array(String)}`);
    } else {
      const orParts: string[] = [];
      let matchesAll = false;
      for (let i = 0; i < filter.include.length; i++) {
        const p = filter.include[i]!;
        const andParts: string[] = [];
        if (p.database !== undefined && p.database !== "*") {
          const pname = `incD${i}`;
          if (p.database.includes("*")) {
            params.push({ name: pname, type: "String", value: globToLikePattern(p.database) });
            andParts.push(`database LIKE {${pname}:String}`);
          } else {
            params.push({ name: pname, type: "String", value: p.database });
            andParts.push(`database = {${pname}:String}`);
          }
        }
        if (p.table !== "*") {
          const pname = `incT${i}`;
          if (p.table.includes("*")) {
            params.push({ name: pname, type: "String", value: globToLikePattern(p.table) });
            andParts.push(`${tableCol} LIKE {${pname}:String}`);
          } else {
            params.push({ name: pname, type: "String", value: p.table });
            andParts.push(`${tableCol} = {${pname}:String}`);
          }
        }
        if (!andParts.length) {
          matchesAll = true;
          break;
        }
        orParts.push(andParts.length === 1 ? andParts[0]! : `(${andParts.join(" AND ")})`);
      }
      if (!matchesAll && orParts.length > 0) {
        clauses.push(orParts.length === 1 ? orParts[0]! : `(${orParts.join(" OR ")})`);
      }
    }
  }

  if (filter.exclude.length > 0) {
    if (filter.exclude.every((p) => p.database === undefined && !p.table.includes("*"))) {
      params.push({ name: "excludeTables", type: "Array(String)", value: filter.exclude.map((p) => p.table) });
      clauses.push(`NOT (${tableCol} IN {excludeTables:Array(String)})`);
    } else {
      for (let i = 0; i < filter.exclude.length; i++) {
        const p = filter.exclude[i]!;
        const andParts: string[] = [];
        if (p.database !== undefined && p.database !== "*") {
          const pname = `excD${i}`;
          if (p.database.includes("*")) {
            params.push({ name: pname, type: "String", value: globToLikePattern(p.database) });
            andParts.push(`database LIKE {${pname}:String}`);
          } else {
            params.push({ name: pname, type: "String", value: p.database });
            andParts.push(`database = {${pname}:String}`);
          }
        }
        if (p.table !== "*") {
          const pname = `excT${i}`;
          if (p.table.includes("*")) {
            params.push({ name: pname, type: "String", value: globToLikePattern(p.table) });
            andParts.push(`${tableCol} LIKE {${pname}:String}`);
          } else {
            params.push({ name: pname, type: "String", value: p.table });
            andParts.push(`${tableCol} = {${pname}:String}`);
          }
        }
        if (!andParts.length) {
          clauses.push("0 = 1");
        } else {
          clauses.push(`NOT (${andParts.join(" AND ")})`);
        }
      }
    }
  }

  return { sql: clauses.join(" AND "), params };
}

/** Build parameterized `system.tables` and `system.columns` queries with optional `--table` / `--exclude` pushdown (L8). */
export function buildPullQueries(
  databases: readonly string[],
  filter?: TableFilter,
): { readonly tables: PullQuerySpec; readonly columns: PullQuerySpec } {
  const baseDb: PullParam = { name: "databases", type: "Array(String)", value: [...databases] };
  const tblWhere = filter ? buildFilterWhere(filter, "name") : { sql: "", params: [] };
  const colWhere = filter ? buildFilterWhere(filter, "table") : { sql: "", params: [] };
  const tablesSql =
    "SELECT database, name, engine, comment, sorting_key, primary_key, partition_key, sampling_key, toString(total_rows) AS rows, toString(total_bytes) AS bytes, create_table_query AS definition " +
    "FROM system.tables WHERE database IN {databases:Array(String)} AND NOT is_temporary AND NOT startsWith(name, '.inner') AND NOT startsWith(name, '.tmp.inner')" +
    (tblWhere.sql ? ` AND (engine = 'MaterializedView' OR (${tblWhere.sql}))` : "") +
    " ORDER BY database, name";
  const columnsSql =
    "SELECT database, table, name, toString(position) AS ordinal, type, comment, default_kind, toString(is_in_sorting_key) AS sorting, toString(is_in_primary_key) AS `primary`, " +
    "toString(is_in_partition_key) AS `partition`, toString(is_in_sampling_key) AS sampling, toString(data_compressed_bytes) AS compressed " +
    "FROM system.columns WHERE database IN {databases:Array(String)}" +
    (colWhere.sql ? ` AND (${colWhere.sql})` : "") +
    " ORDER BY database, table, position";
  return {
    tables: { sql: tablesSql, params: [baseDb, ...tblWhere.params] },
    columns: { sql: columnsSql, params: [baseDb, ...colWhere.params] },
  };
}

export type Row = Readonly<Record<string, string | null>>;

export interface Pulled {
  readonly serverVersion: string;
  /** An instant in UTC, such as `2026-11-26T12:00:00Z`. Given, never read from a clock here (L10). */
  readonly pulledAt: string;
  /** The rows of each of `STATEMENTS`. */
  readonly tables: readonly Row[];
  readonly columns: readonly Row[];
  /** Left out, the snapshot lists no function, and a frame of it compiles no call. */
  readonly functions?: readonly Row[];
  readonly combinators?: readonly Row[];
  /**
   * What a person declares that no schema says (spec §4.3). They are written into the snapshot as
   * `roles.annotated`, and the declared values of a dimension become that column's declared list.
   */
  readonly annotations?: readonly RoleOverlay[];
  /** Optional declarative model overlays (named measures, derived dimensions, declared m:1 relations, decision 0082). */
  readonly semantics?: readonly TableSemanticsOverlay[];
  /** False leaves out what changes as data arrives: row and byte totals, compressed sizes. */
  readonly stats?: boolean;
}

// ---- SQL as tokens (from experiments/E6/parse.mjs) -----------------------------------

export { parseViewMeta as viewMetaOf, tokens };

// ---- constraints out of a table definition ----------------------------------------

export interface Constraint {
  readonly name: string;
  readonly kind: "check" | "assume";
  /** The server's own text for the expression. */
  readonly expression: string;
}

interface ParsedProjection extends ProjectionInfo {
  readonly tokens: readonly Token[];
}

interface ParsedSkipIndex extends SkipIndexInfo {
  readonly tokens: readonly Token[];
}

/** What the column list of a `CREATE TABLE` statement holds, as far as a pull reads it. */
interface Declaration {
  /** The name of every column the statement declares, whether the identity reads it or not. */
  readonly columns: readonly string[];
  readonly constraints: readonly (Constraint & { readonly tokens: readonly Token[] })[];
  readonly projections: readonly ParsedProjection[];
  readonly skipIndexes: readonly ParsedSkipIndex[];
}

function declarationOf(definition: string): Declaration {
  const list = tokens(definition);
  if (!(isWord(list[0], "CREATE") || isWord(list[0], "ATTACH"))) throw new Error("not a CREATE statement");
  // Every bracket in the statement must close, whatever follows the column list.
  for (let i = 0; i < list.length; i++) if (list[i]!.kind === "punct" && OPEN[list[i]!.text]) i = closing(list, i);
  // The column list is the first bracket, and it comes before the first AS, ENGINE or SELECT:
  // `CREATE VIEW v AS (SELECT …)` and `CREATE TABLE t AS other` have none.
  let open = -1;
  for (let i = 1; i < list.length; i++) {
    if (isPunct(list[i], "(")) {
      open = i;
      break;
    }
    if (isWord(list[i], "AS") || isWord(list[i], "ENGINE") || isWord(list[i], "SELECT")) break;
  }
  const columns: string[] = [];
  const constraints: (Constraint & { readonly tokens: readonly Token[] })[] = [];
  const projections: ParsedProjection[] = [];
  const skipIndexes: ParsedSkipIndex[] = [];
  if (open < 0) return { columns, constraints, projections, skipIndexes };
  for (const element of parts(list, open + 1, closing(list, open))) {
    if (isWord(element[0], "CONSTRAINT")) {
      const [, name, type] = element;
      if (!name || (name.kind !== "word" && name.kind !== "quoted")) throw new Error(`CONSTRAINT with no name at ${element[0]!.from}`);
      if (!(isWord(type, "CHECK") || isWord(type, "ASSUME"))) throw new Error(`CONSTRAINT ${name.text} is neither CHECK nor ASSUME`);
      if (element.length < 4) throw new Error(`CONSTRAINT ${name.text} has no expression`);
      constraints.push({ name: name.value, kind: isWord(type, "CHECK") ? "check" : "assume", expression: definition.slice(element[3]!.from, element.at(-1)!.to), tokens: element.slice(3) });
      continue;
    }
    if (isWord(element[0], "INDEX")) {
      const idxName = element[1];
      if (!idxName || (idxName.kind !== "word" && idxName.kind !== "quoted")) throw new Error(`INDEX with no name at ${element[0]!.from}`);
      let end = element.length;
      let granularity: number | undefined;
      if (end >= 7 && isWord(element[end - 2], "GRANULARITY")) {
        const granTok = element[end - 1]!;
        if (granTok.kind !== "number" || !/^\d+$/.test(granTok.text) || Number(granTok.text) < 1) {
          throw new Error(`INDEX ${idxName.text} has invalid GRANULARITY at ${granTok.from}`);
        }
        granularity = Number(granTok.text);
        end -= 2;
      }
      let typeAt = -1;
      let typeEnd = -1;
      for (let i = 2; i < end; i = after(element, i)) {
        if (!isWord(element[i], "TYPE")) continue;
        const tName = element[i + 1];
        if (!tName || tName.kind !== "word") continue;
        const tStop = isPunct(element[i + 2], "(") ? closing(element, i + 2) + 1 : i + 2;
        if (tStop === end && i > 2) {
          typeAt = i;
          typeEnd = tStop;
          break;
        }
      }
      if (typeAt < 0) throw new Error(`INDEX ${idxName.text} has no expression or TYPE at ${element[0]!.from}`);
      const exprTokens = element.slice(2, typeAt);
      skipIndexes.push({
        name: idxName.value,
        expression: definition.slice(exprTokens[0]!.from, exprTokens.at(-1)!.to),
        type: definition.slice(element[typeAt + 1]!.from, element[typeEnd - 1]!.to),
        ...(granularity !== undefined ? { granularity } : {}),
        tokens: exprTokens,
      });
      continue;
    }
    if (isWord(element[0], "PROJECTION")) {
      const projName = element[1];
      if (!projName || (projName.kind !== "word" && projName.kind !== "quoted")) throw new Error(`PROJECTION with no name at ${element[0]!.from}`);
      if (element.length < 4 || !isPunct(element[2], "(") || closing(element, 2) !== element.length - 1) {
        throw new Error(`PROJECTION ${projName.text} must have a parenthesized query at ${element[0]!.from}`);
      }
      const body = element.slice(3, element.length - 1);
      let selectAt = -1;
      for (let i = 0; i < body.length; i = after(body, i)) {
        if (isWord(body[i], "SELECT")) {
          selectAt = i;
          break;
        }
      }
      if (selectAt < 0) throw new Error(`PROJECTION ${projName.text} is missing SELECT at ${element[0]!.from}`);
      const projTokens: Token[] = [];
      for (let i = isWord(body[0], "WITH") ? 1 : 0; i < selectAt; i++) projTokens.push(body[i]!);
      const clauseSlice = (from: number): Token[] => {
        let stop = from;
        while (stop < body.length) {
          if ((isWord(body[stop], "ORDER") || isWord(body[stop], "GROUP")) && isWord(body[stop + 1], "BY")) break;
          stop = after(body, stop);
        }
        return body.slice(from, stop);
      };
      const clauseExprs = (slice: readonly Token[], kind: string): string[] => {
        if (!slice.length) throw new Error(`PROJECTION ${projName.text} has empty ${kind} clause at ${element[0]!.from}`);
        const inner = slice.length >= 2 && isPunct(slice[0], "(") && closing(slice, 0) === slice.length - 1
          ? slice.slice(1, slice.length - 1)
          : slice;
        const items = parts(inner);
        if (!items.length || items.some((p) => p.length === 0)) {
          throw new Error(`PROJECTION ${projName.text} has invalid ${kind} clause at ${element[0]!.from}`);
        }
        return items.map((p) => definition.slice(p[0]!.from, p.at(-1)!.to));
      };
      let groupBy: string[] | undefined;
      let orderBy: string[] = [];
      for (let i = selectAt + 1; i < body.length; ) {
        if (isWord(body[i], "WHERE")) {
          i++;
          continue;
        }
        if (isWord(body[i], "GROUP") && isWord(body[i + 1], "BY")) {
          const slice = clauseSlice(i + 2);
          groupBy = clauseExprs(slice, "GROUP BY");
          projTokens.push(...slice);
          i += 2 + slice.length;
          continue;
        }
        if (isWord(body[i], "ORDER") && isWord(body[i + 1], "BY")) {
          const slice = clauseSlice(i + 2);
          orderBy = clauseExprs(slice, "ORDER BY");
          projTokens.push(...slice);
          i += 2 + slice.length;
          continue;
        }
        const next = after(body, i);
        projTokens.push(...body.slice(i, next));
        i = next;
      }
      projections.push({
        name: projName.value,
        orderBy,
        ...(groupBy !== undefined ? { groupBy } : {}),
        tokens: projTokens,
      });
      continue;
    }
    // Anything else in the list is taken for a column by its first token: a name that is not a column hides nothing,
    // and a column missed could be shown.
    const first = element[0];
    if (first && (first.kind === "word" || first.kind === "quoted")) columns.push(first.value);
  }
  return { columns, constraints, projections, skipIndexes };
}

const plain = ({ name, kind, expression }: Constraint): Constraint => ({ name, kind, expression });
const plainProjection = ({ name, orderBy, groupBy }: ProjectionInfo): ProjectionInfo => ({
  name,
  orderBy,
  ...(groupBy !== undefined ? { groupBy } : {}),
});
const plainSkipIndex = ({ name, expression, type, granularity }: SkipIndexInfo): SkipIndexInfo => ({
  name,
  expression,
  type,
  ...(granularity !== undefined ? { granularity } : {}),
});

/**
 * The constraints of a `CREATE TABLE` statement as `system.tables.create_table_query` or `SHOW CREATE TABLE`
 * prints it. A statement with no column list, or a list with no CONSTRAINT clause, has none. Anything that
 * is not a CREATE or ATTACH statement it can read to the end, or a CONSTRAINT clause that is not
 * `CONSTRAINT name CHECK|ASSUME expression`, throws: it never guesses.
 */
export function constraintsOf(definition: string): Constraint[] {
  return declarationOf(definition).constraints.map(plain);
}

/** The `PROJECTION` clauses of a `CREATE TABLE` statement. */
export function projectionsOf(definition: string): ProjectionInfo[] {
  return declarationOf(definition).projections.map(plainProjection);
}

/** The `INDEX` data-skipping clauses of a `CREATE TABLE` statement. */
export function skipIndexesOf(definition: string): SkipIndexInfo[] {
  return declarationOf(definition).skipIndexes.map(plainSkipIndex);
}

/**
 * The constraints of a table that an identity which reads only the columns `readable` is shown (spec §4.2,
 * decision 0030): those that name no column of the table outside `readable`. `definition` is what
 * `create_table_query` holds for that identity, and `readable` the names `system.columns` lists for it.
 *
 * Measured on a table with a grant on some of its columns: 26.8 gives the identity the whole definition,
 * constraints on the columns it cannot read included, and 26.11 gives it an empty one. Both list only the
 * granted columns in `system.columns`. So an empty definition has no constraints, and of a whole one a
 * constraint is kept only when every column it names is one the pull read.
 *
 * A name counts wherever it stands in the expression, as a word or quoted, alone or as the head of a dotted
 * path (`point.x`, `nested.field`): a constraint dropped in error hides a fact the identity could have had,
 * and one kept in error shows a fact it may not have.
 */
/** Words in a ClickHouse key expression that are syntax rather than column identifiers (fallback when definition is withheld). */
const KEY_SYNTAX = new Set([
  "ASC", "DESC", "NULLS", "FIRST", "LAST", "AND", "OR", "NOT", "IN", "IS", "NULL", "TRUE", "FALSE",
  "CASE", "WHEN", "THEN", "ELSE", "END", "CAST", "AS", "TUPLE", "COLLATE", "INTERVAL",
  "NANOSECOND", "MICROSECOND", "MILLISECOND", "SECOND", "MINUTE", "HOUR", "DAY", "WEEK", "MONTH", "QUARTER", "YEAR",
  "NAN", "INF", "MOD", "DIV", "LIKE", "ILIKE", "BETWEEN", "GLOBAL",
  "FROM", "FOR", "BOTH", "LEADING", "TRAILING",
]);

function scanKeyColumnTokens(
  list: readonly Token[],
  onCol: (index: number, tok: Token) => boolean | void,
  knownCols?: ReadonlySet<string>,
): boolean {
  const parenStack: { readonly openIdx: number; readonly closeIdx: number; readonly callFn?: string }[] = [];
  const lambdaScopes: { readonly params: ReadonlySet<string>; readonly depth: number }[] = [];

  for (let i = 0; i < list.length; i++) {
    const tok = list[i]!;
    if (isPunct(tok, "::") && list[i + 1]?.kind === "word") {
      i = isPunct(list[i + 2], "(") ? closing(list, i + 2) : i + 1;
      continue;
    }
    if (tok.kind === "punct") {
      if (tok.text === "(") {
        const closeIdx = closing(list, i);
        if (isPunct(list[closeIdx + 1], "->")) {
          const items = closeIdx === i + 1 ? [] : parts(list, i + 1, closeIdx);
          if (items.every((p) => p.length === 1 && (p[0]!.kind === "word" || p[0]!.kind === "quoted"))) {
            lambdaScopes.push({ params: new Set(items.map((p) => p[0]!.value)), depth: parenStack.length });
            i = closeIdx + 1;
            continue;
          }
        }
        const prev = list[i - 1];
        const callFn = prev?.kind === "word" ? prev.text.toUpperCase() : undefined;
        parenStack.push({ openIdx: i, closeIdx, ...(callFn ? { callFn } : {}) });
        continue;
      }
      if (tok.text === "[" || tok.text === "{") {
        parenStack.push({ openIdx: i, closeIdx: closing(list, i) });
        continue;
      }
      if (tok.text === ")" || tok.text === "]" || tok.text === "}") {
        parenStack.pop();
        while (lambdaScopes.length > 0 && lambdaScopes[lambdaScopes.length - 1]!.depth > parenStack.length) {
          lambdaScopes.pop();
        }
        continue;
      }
      if (tok.text === ",") {
        while (lambdaScopes.length > 0 && lambdaScopes[lambdaScopes.length - 1]!.depth >= parenStack.length) {
          lambdaScopes.pop();
        }
        continue;
      }
      continue;
    }
    if (tok.kind !== "word" && tok.kind !== "quoted") continue;
    if (isPunct(list[i + 1], "->")) {
      lambdaScopes.push({ params: new Set([tok.value]), depth: parenStack.length });
      i += 1;
      continue;
    }
    if (tok.kind === "word" && isPunct(list[i + 1], "(")) continue;
    if (i > 0 && isPunct(list[i - 1], ".")) continue;

    const top = parenStack[parenStack.length - 1];
    if (tok.kind === "word") {
      const upper = tok.text.toUpperCase();
      if (upper === "AS" && top) {
        i = top.closeIdx - 1;
        continue;
      }
      if (top?.callFn === "EXTRACT" && i === top.openIdx + 1 && isWord(list[i + 1], "FROM")) {
        i += 1;
        continue;
      }
      if (
        top?.callFn === "TRIM" &&
        (upper === "FROM" || ((upper === "BOTH" || upper === "LEADING" || upper === "TRAILING") && i === top.openIdx + 1))
      ) {
        continue;
      }
      if (
        (top?.callFn === "SUBSTRING" || top?.callFn === "SUBSTR" || top?.callFn === "OVERLAY") &&
        (upper === "FROM" || upper === "FOR" || upper === "PLACING")
      ) {
        continue;
      }
    }
    if (lambdaScopes.some((s) => s.params.has(tok.value))) continue;
    if (tok.kind === "word" && !knownCols?.has(tok.value) && KEY_SYNTAX.has(tok.text.toUpperCase())) continue;
    if (onCol(i, tok) === true) return true;
  }
  return false;
}

/**
 * Returns a predicate that reports whether a token list names any column outside `readable`.
 * When `definition` is available (26.8), it matches against the exact set of declared non-readable columns.
 * When `definition` is withheld (26.11), it falls back to verifying every column identifier token against `readable`.
 */
function hiddenChecker(definition: string | null | undefined, readable: ReadonlySet<string>): (list: readonly Token[]) => boolean {
  if (definition) {
    const { columns } = declarationOf(definition);
    const allDeclared = new Set(columns);
    const hidden = new Set(columns.filter((column) => !readable.has(column)));
    if (hidden.size === 0) return () => false;
    return (list: readonly Token[]): boolean =>
      scanKeyColumnTokens(
        list,
        (i, token) => {
          // `a.b.c` names a, a.b and a.b.c: a column, a Nested field as the server lists one, or an element of either.
          let path = token.value;
          if (hidden.has(path)) return true;
          for (let j = i + 1; isPunct(list[j], ".") && (list[j + 1]?.kind === "word" || list[j + 1]?.kind === "quoted"); j += 2) {
            path += `.${list[j + 1]!.value}`;
            if (hidden.has(path)) return true;
          }
          return false;
        },
        allDeclared,
      );
  }
  return (list: readonly Token[]): boolean =>
    scanKeyColumnTokens(
      list,
      (i, token) => {
        let path = token.value;
        let ok = readable.has(path);
        for (let j = i + 1; isPunct(list[j], ".") && (list[j + 1]?.kind === "word" || list[j + 1]?.kind === "quoted"); j += 2) {
          path += `.${list[j + 1]!.value}`;
          if (readable.has(path)) ok = true;
        }
        return !ok;
      },
      readable,
    );
}

/** Leading key expressions of `sorting_key`/`primary_key` that name no hidden column (truncated at the first hidden entry, #123). */
function shownKeys(text: string | null | undefined, namesHidden: (list: readonly Token[]) => boolean): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const part of parts(tokens(text))) {
    if (!part.length) continue;
    if (namesHidden(part)) break;
    out.push(text.slice(part[0]!.from, part.at(-1)!.to));
  }
  return out;
}

/** A single key expression (`partition_key`/`sampling_key`), withheld if it names any hidden column (#123). */
function shownKeyExpr(text: string | null | undefined, namesHidden: (list: readonly Token[]) => boolean): string | undefined {
  if (!text) return undefined;
  return namesHidden(tokens(text)) ? undefined : text;
}

export function shownConstraints(definition: string | null | undefined, readable: ReadonlySet<string>): Constraint[] {
  if (!definition) return [];
  const { constraints } = declarationOf(definition);
  const namesHidden = hiddenChecker(definition, readable);
  return constraints.filter((constraint) => !namesHidden(constraint.tokens)).map(plain);
}

export function shownProjections(definition: string | null | undefined, readable: ReadonlySet<string>): ProjectionInfo[] {
  if (!definition) return [];
  const { projections } = declarationOf(definition);
  const namesHidden = hiddenChecker(definition, readable);
  return projections.filter((projection) => !namesHidden(projection.tokens)).map(plainProjection);
}

export function shownSkipIndexes(definition: string | null | undefined, readable: ReadonlySet<string>): SkipIndexInfo[] {
  if (!definition) return [];
  const { skipIndexes } = declarationOf(definition);
  const namesHidden = hiddenChecker(definition, readable);
  return skipIndexes.filter((index) => !namesHidden(index.tokens)).map(plainSkipIndex);
}

// ---- a dictionary out of its definition ----------------------------------------------

/** What may follow a column's type in the column list of a `CREATE DICTIONARY` statement: two that take an expression, and flags. */
const VALUED = new Set(["DEFAULT", "EXPRESSION"]);
const FLAGS = new Set(["HIERARCHICAL", "BIDIRECTIONAL", "INJECTIVE", "IS_OBJECT_ID"]);
/** What may follow the `PRIMARY KEY` clause. */
const CLAUSE_WORDS = new Set(["SOURCE", "LAYOUT", "LIFETIME", "RANGE", "SETTINGS", "COMMENT"]);
const isName = (token: Token | undefined): token is Token => token?.kind === "word" || token?.kind === "quoted";
const isWordOf = (token: Token | undefined, words: ReadonlySet<string>): boolean => token?.kind === "word" && words.has(token.text.toUpperCase());

/**
 * The keys and attributes of a dictionary, from its definition as `system.tables.create_table_query` prints it
 * (decision 0033): the column list gives every name its declared type, `PRIMARY KEY` names the keys, in its order,
 * and the rest are attributes, in theirs, apart from the two columns a `RANGE(MIN a MAX b)` clause names, which the
 * server gives neither as keys nor as attributes. `system.columns` and `system.dictionaries` give the key of a flat
 * dictionary as `UInt64` whatever was declared, and only the definition says what was (experiment E12).
 *
 * Null for a definition that is not a `CREATE DICTIONARY` statement: a table whose engine is `Dictionary` reads
 * from one and is neither a dictionary nor, here, a table. Anything else it cannot read to the end, as the server
 * prints it, throws, as a table definition does, and so does a type the type grammar refuses: it never guesses.
 */
export function dictionaryOf(
  definition: string,
): { keys: [string, string][]; attributes: [string, string][]; layout?: string; range?: [string, string] } | null {
  const list = tokens(definition);
  if (!(isWord(list[0], "CREATE") || isWord(list[0], "ATTACH"))) throw new Error("not a CREATE statement");
  for (let i = 0; i < list.length; i++) if (list[i]!.kind === "punct" && OPEN[list[i]!.text]) i = closing(list, i);
  if (!isWord(list[1], "DICTIONARY")) return null;
  const open = list.findIndex((token) => isPunct(token, "("));
  if (open < 0) throw new Error("a dictionary with no column list");
  const close = closing(list, open);
  const declared = new Map<string, string>();
  for (const element of parts(list, open + 1, close)) {
    const [name, type] = element;
    if (!isName(name)) throw new Error(`a dictionary column with no name at ${element[0]?.from ?? open}`);
    // A type is a word, and at most one bracket group after it.
    if (type?.kind !== "word" || isWordOf(type, VALUED) || isWordOf(type, FLAGS)) throw new Error(`the dictionary column ${name.text} has no type`);
    const end = isPunct(element[2], "(") ? closing(element, 2) + 1 : 2;
    // Then only options: DEFAULT or EXPRESSION with an expression, which runs to the next option, and flags.
    for (let at = end; at < element.length; ) {
      if (isWordOf(element[at], FLAGS)) at++;
      else if (isWordOf(element[at], VALUED)) {
        const from = ++at;
        while (at < element.length && !isWordOf(element[at], FLAGS) && !isWordOf(element[at], VALUED)) at = after(element, at);
        if (at === from) throw new Error(`the dictionary column ${name.text} has ${element[from - 1]!.text} with no expression`);
      } else throw new Error(`the dictionary column ${name.text} has ${JSON.stringify(element[at]!.text)} after its type`);
    }
    if (declared.has(name.value)) throw new Error(`the dictionary column ${name.text} twice`);
    declared.set(name.value, typeText(definition.slice(type.from, element[end - 1]!.to)));
  }
  const column = (token: Token | undefined, what: string): string => {
    if (!isName(token) || !declared.has(token.value)) throw new Error(`a dictionary ${what} that is not one of its columns at ${token?.from ?? definition.length}`);
    return token.value;
  };
  // The server prints `PRIMARY KEY a, b` right after the column list: a name, then a comma and a name, and so on.
  // A key may be called `source` or `layout`, so the list is read by its commas and never ended by a word.
  if (!(isWord(list[close + 1], "PRIMARY") && isWord(list[close + 2], "KEY"))) throw new Error("a dictionary with no PRIMARY KEY after its columns");
  let at = close + 3;
  const bracketed = isPunct(list[at], "(");
  if (bracketed) at++;
  const keys: string[] = [column(list[at++], "key")];
  while (isPunct(list[at], ",")) keys.push(column(list[++at], "key")), at++;
  if (bracketed && !isPunct(list[at++], ")")) throw new Error(`an unclosed PRIMARY KEY at ${list[close + 1]!.from}`);
  if (new Set(keys).size !== keys.length) throw new Error("a dictionary key named twice");
  if (at < list.length && !isWordOf(list[at], CLAUSE_WORDS)) throw new Error(`${JSON.stringify(list[at]!.text)} after PRIMARY KEY`);
  // `RANGE(MIN a MAX b)` and `LAYOUT(<NAME>(...))`: extract range bounds and normalized layout name (decision 0258).
  const ranged = new Set<string>();
  let layout: string | undefined;
  let range: [string, string] | undefined;
  for (; at < list.length; at = after(list, at)) {
    if (isWord(list[at], "LAYOUT")) {
      if (isPunct(list[at + 1], "(") && list[at + 2]?.kind === "word") {
        layout = list[at + 2]!.text.toUpperCase();
      }
      continue;
    }
    if (!isWord(list[at], "RANGE")) continue;
    const [o, min, a, max, b, c] = list.slice(at + 1, at + 7);
    if (!(isPunct(o, "(") && isWord(min, "MIN") && isWord(max, "MAX") && isPunct(c, ")"))) throw new Error(`a RANGE clause that is not RANGE(MIN a MAX b) at ${list[at]!.from}`);
    const minCol = column(a, "range bound");
    const maxCol = column(b, "range bound");
    ranged.add(minCol).add(maxCol);
    range = [minCol, maxCol];
  }
  const keyed = (name: string): [string, string] => [name, declared.get(name)!];
  return {
    keys: keys.map(keyed),
    attributes: [...declared.keys()].filter((name) => !keys.includes(name) && !ranged.has(name)).map(keyed),
    ...(layout ? { layout } : {}),
    ...(range ? { range } : {}),
  };
}

// ---- the four shapes of spec §4.2 -------------------------------------------------

/** A literal of a constraint. A number keeps its text: 18446744073709551615 and 99.9999 are not JavaScript numbers. */
export type Literal = { readonly type: "number"; readonly text: string } | { readonly type: "string"; readonly value: string };
export type Comparison = "=" | "!=" | "<" | "<=" | ">" | ">=";

/**
 * Recognised CHECK constraint shapes of spec §4.2: `col IN (literals)`, comparisons of a column with a literal,
 * `col BETWEEN a AND b`, `match(col, '...')`, `startsWith(col, '...')`, `length(col) <op> n` / `BETWEEN`,
 * `notEmpty(col)`, and conjunctions (`AND`) of those.
 */
export type Shape =
  | { readonly shape: "in"; readonly column: string; readonly values: readonly Literal[] }
  | { readonly shape: "compare"; readonly column: string; readonly op: Comparison; readonly value: Literal }
  | { readonly shape: "between"; readonly column: string; readonly low: Literal; readonly high: Literal }
  | { readonly shape: "match"; readonly column: string; readonly pattern: string }
  | { readonly shape: "startsWith"; readonly column: string; readonly prefix: string }
  | { readonly shape: "length"; readonly column: string; readonly op: Comparison; readonly value: number }
  | { readonly shape: "lengthBetween"; readonly column: string; readonly low: number; readonly high: number }
  | { readonly shape: "notEmpty"; readonly column: string }
  | { readonly shape: "and"; readonly parts: readonly Exclude<Shape, { shape: "and" }>[] };

const KEYWORDS = new Set(["AND", "OR", "NOT", "IN", "BETWEEN", "IS", "NULL", "LIKE", "ILIKE", "GLOBAL", "AS", "CASE", "WHEN", "THEN", "ELSE", "END", "TRUE", "FALSE", "DIV", "MOD", "INTERVAL", "SELECT"]);
const COMPARE: Readonly<Record<string, Comparison>> = { "=": "=", "==": "=", "!=": "!=", "<>": "!=", "<": "<", "<=": "<=", ">": ">", ">=": ">=" };
const FLIP: Readonly<Record<Comparison, Comparison>> = { "=": "=", "!=": "!=", "<": ">", "<=": ">=", ">": "<", ">=": "<=" };
const LENGTH_FNS = new Set(["length", "lengthutf8", "char_length", "character_length"]);

/** A constraint's expression as one of the recognised shapes, or null: anything else is kept as text. Never throws. */
export function recognise(expression: string): Shape | null {
  let list: Token[];
  try {
    list = tokens(expression);
  } catch {
    return null;
  }
  let at = 0;
  const peek = (): Token | undefined => list[at];
  const column = (): string | null => {
    const token = peek();
    if (!token) return null;
    if (token.kind === "quoted" || (token.kind === "word" && !KEYWORDS.has(token.text.toUpperCase()))) {
      // a.b is a qualified or nested name, and f(…) is a call: neither is a plain column.
      if (isPunct(list[at + 1], ".") || isPunct(list[at + 1], "(")) return null;
      at++;
      return token.value;
    }
    return null;
  };
  const literal = (): Literal | null => {
    const token = peek();
    if (!token) return null;
    if (token.kind === "string") {
      at++;
      return { type: "string", value: token.value };
    }
    if (token.kind === "number") {
      at++;
      return { type: "number", text: token.text };
    }
    const next = list[at + 1];
    if (isPunct(token, "-") && next?.kind === "number" && next.from === token.to) {
      at += 2;
      return { type: "number", text: `-${next.text}` };
    }
    return null;
  };
  const nonNegInt = (): number | null => {
    const mark = at;
    const tok = peek();
    if (tok?.kind === "number" && /^\d+$/.test(tok.text)) {
      const n = Number(tok.text);
      if (Number.isSafeInteger(n)) {
        at++;
        return n;
      }
    }
    at = mark;
    return null;
  };
  const lengthCall = (): string | null => {
    const mark = at;
    const tok = peek();
    if (tok?.kind === "word" && LENGTH_FNS.has(tok.text.toLowerCase()) && isPunct(list[at + 1], "(")) {
      at += 2;
      const name = column();
      if (name !== null && isPunct(peek(), ")")) {
        at++;
        return name;
      }
    }
    at = mark;
    return null;
  };
  const comparison = (): Comparison | undefined => (peek()?.kind === "punct" ? COMPARE[peek()!.text] : undefined);
  const atom = (): Exclude<Shape, { shape: "and" }> | null => {
    const mark = at;
    const fnTok = peek();
    if (fnTok?.kind === "word" && isPunct(list[at + 1], "(")) {
      if (fnTok.text === "match" || fnTok.text === "startsWith" || fnTok.text === "startsWithUTF8") {
        at += 2;
        const name = column();
        if (name !== null && isPunct(peek(), ",")) {
          at++;
          const pat = peek();
          if (pat?.kind === "string") {
            at++;
            if (isPunct(peek(), ")")) {
              at++;
              return fnTok.text === "match"
                ? { shape: "match", column: name, pattern: pat.value }
                : { shape: "startsWith", column: name, prefix: pat.value };
            }
          }
        }
        at = mark;
        return null;
      }
      if (fnTok.text === "notEmpty") {
        at += 2;
        const name = column();
        if (name !== null && isPunct(peek(), ")")) {
          at++;
          return { shape: "notEmpty", column: name };
        }
        at = mark;
        return null;
      }
      const lenCol = lengthCall();
      if (lenCol !== null) {
        if (isWord(peek(), "BETWEEN")) {
          at++;
          const low = nonNegInt();
          if (low !== null && isWord(peek(), "AND")) {
            at++;
            const high = nonNegInt();
            if (high !== null) return { shape: "lengthBetween", column: lenCol, low, high };
          }
          at = mark;
          return null;
        }
        const op = comparison();
        if (op) {
          at++;
          const val = nonNegInt();
          if (val !== null) return { shape: "length", column: lenCol, op, value: val };
        }
        at = mark;
        return null;
      }
    }
    const left = literal();
    if (left) {
      const op = comparison();
      if (op) {
        at++;
        const lenCol = lengthCall();
        if (lenCol !== null && left.type === "number" && /^\d+$/.test(left.text)) {
          const val = Number(left.text);
          if (Number.isSafeInteger(val)) return { shape: "length", column: lenCol, op: FLIP[op], value: val };
        }
        const name = column();
        if (name !== null) return { shape: "compare", column: name, op: FLIP[op], value: left };
      }
      at = mark;
      return null;
    }
    const name = column();
    if (name === null) return null;
    if (isWord(peek(), "IN")) {
      at++;
      if (!isPunct(peek(), "(")) return null;
      at++;
      const values: Literal[] = [];
      for (;;) {
        const value = literal();
        if (!value) return null;
        values.push(value);
        if (isPunct(peek(), ",")) at++;
        else break;
      }
      if (!isPunct(peek(), ")")) return null;
      at++;
      return { shape: "in", column: name, values };
    }
    if (isWord(peek(), "BETWEEN")) {
      at++;
      const low = literal();
      if (!low || !isWord(peek(), "AND")) return null;
      at++;
      const high = literal();
      return high ? { shape: "between", column: name, low, high } : null;
    }
    const op = comparison();
    if (!op) return null;
    at++;
    const value = literal();
    return value ? { shape: "compare", column: name, op, value } : null;
  };
  const operand = (): Shape | null => {
    if (isPunct(peek(), "(")) {
      const mark = at;
      at++;
      const inner = conjunction();
      if (inner && isPunct(peek(), ")")) {
        at++;
        return inner;
      }
      at = mark;
      return null;
    }
    return atom();
  };
  const conjunction = (): Shape | null => {
    const first = operand();
    if (!first) return null;
    const found = [first];
    while (isWord(peek(), "AND")) {
      at++;
      const next = operand();
      if (!next) return null;
      found.push(next);
    }
    return found.length === 1 ? first : { shape: "and", parts: found.flatMap((part) => (part.shape === "and" ? part.parts : [part])) };
  };
  try {
    const shape = conjunction();
    return shape && at === list.length ? shape : null;
  } catch {
    // Brackets nested deeper than the stack: not one of the four shapes anyone wrote.
    return null;
  }
}

// ---- types ----------------------------------------------------------------------------

const INT = /^(U?)Int(8|16|32|64|128|256)$/;
const BARE: Readonly<Record<string, ChDtype>> = {
  Bool: { kind: "bool" },
  String: { kind: "string" },
  Float32: { kind: "float", bits: 32 },
  Float64: { kind: "float", bits: 64 },
  Date: { kind: "date", wide: false },
  Date32: { kind: "date", wide: true },
  DateTime: { kind: "datetime" },
  JSON: { kind: "json" },
  UUID: { kind: "uuid" },
  IPv4: { kind: "ipv4" },
  IPv6: { kind: "ipv6" },
  Point: { kind: "geo", geo: "Point" },
  Ring: { kind: "geo", geo: "Ring" },
  LineString: { kind: "geo", geo: "LineString" },
  MultiPoint: { kind: "geo", geo: "MultiPoint" },
  MultiLineString: { kind: "geo", geo: "MultiLineString" },
  Polygon: { kind: "geo", geo: "Polygon" },
  MultiPolygon: { kind: "geo", geo: "MultiPolygon" },
  Geometry: { kind: "geo", geo: "Geometry" },
};

/** One type from the tokens `list`, or null where it is not a type this file models. */
function typeFrom(list: readonly Token[]): ChDtype | null {
  const [head, open] = list;
  if (head?.kind !== "word") return null;
  const name = head.text;
  if (list.length === 1) {
    const int = INT.exec(name);
    return int ? { kind: "int", bits: Number(int[2]) as 8, signed: int[1] === "" } : (BARE[name] ?? null);
  }
  if (!isPunct(open, "(") || closing(list, 1) !== list.length - 1) return null;
  const args = parts(list, 2, list.length - 1);
  const number = (part: readonly Token[] | undefined): number | null => (part?.length === 1 && part[0]!.kind === "number" && /^\d+$/.test(part[0]!.text) ? Number(part[0]!.text) : null);
  const string = (part: readonly Token[] | undefined): string | null => (part?.length === 1 && part[0]!.kind === "string" ? part[0]!.value : null);
  const types = args.map(typeFrom);
  const [a, b] = types;
  switch (name) {
    case "Nullable": return a && args.length === 1 ? { kind: "nullable", inner: a } : null;
    case "LowCardinality": return a && args.length === 1 ? { kind: "lowCardinality", inner: a } : null;
    case "SimpleAggregateFunction": {
      if (args.length !== 2) return null;
      const fnPart = args[0]!;
      const fn = fnPart.length === 1 && fnPart[0]!.kind === "word" ? fnPart[0]!.text : null;
      return fn && b ? { kind: "simpleAggregateFunction", fn, inner: b } : null;
    }
    case "Array": return a && args.length === 1 ? { kind: "array", item: a } : null;
    case "Map": return a && b && args.length === 2 ? { kind: "map", key: a, value: b } : null;
    case "FixedString": {
      const fixed = number(args[0]);
      return fixed !== null && args.length === 1 ? { kind: "string", fixed } : null;
    }
    case "Decimal": {
      const [precision, scale] = [number(args[0]), number(args[1])];
      return precision !== null && scale !== null && args.length === 2 ? { kind: "decimal", precision, scale } : null;
    }
    case "Decimal32": case "Decimal64": case "Decimal128": case "Decimal256": {
      const scale = number(args[0]);
      if (scale === null || args.length !== 1) return null;
      const precision = name === "Decimal32" ? 9 : name === "Decimal64" ? 18 : name === "Decimal128" ? 38 : 76;
      return { kind: "decimal", precision, scale };
    }
    case "DateTime": {
      const timezone = string(args[0]);
      return timezone !== null && args.length === 1 ? { kind: "datetime", timezone } : null;
    }
    case "DateTime64": {
      const precision = number(args[0]);
      const timezone = string(args[1]);
      if (precision === null || precision > 9 || args.length > 2 || (args.length === 2 && timezone === null)) return null;
      return { kind: "datetime64", precision: precision as 3, ...(timezone === null ? {} : { timezone }) };
    }
    case "Enum8":
    case "Enum16": {
      const members: [string, number][] = [];
      for (const part of args) {
        // 'label' = 1, or 'label' = -1.
        const [label, equals, ...value] = part;
        const text = value.map((token) => token.text).join("");
        if (label?.kind !== "string" || !isPunct(equals, "=") || !/^-?\d+$/.test(text)) return null;
        members.push([label.value, Number(text)]);
      }
      return { kind: "enum", bits: name === "Enum8" ? 8 : 16, members };
    }
    case "Tuple": {
      const elements: { name?: string; dtype: ChDtype }[] = [];
      for (const part of args) {
        const whole = typeFrom(part);
        // `a UInt8`: a name, then a type. A type alone is tried first, since a type is also a word.
        const named = whole || part.length < 2 || (part[0]!.kind !== "word" && part[0]!.kind !== "quoted") ? null : typeFrom(part.slice(1));
        if (whole) elements.push({ dtype: whole });
        else if (named) elements.push({ name: part[0]!.value, dtype: named });
        else return null;
      }
      return elements.length ? { kind: "tuple", elements } : null;
    }
    default: return null;
  }
}

const quoteName = (name: string): string => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replace(/[\\`]/g, "\\$&")}\``);

/** A `dtype` as the server writes its type. */
function printed(d: ChDtype): string {
  const wrap: Readonly<Record<string, string>> = { nullable: "Nullable", lowCardinality: "LowCardinality", array: "Array" };
  switch (d.kind) {
    case "nullable": case "lowCardinality": return `${wrap[d.kind]}(${printed(d.inner)})`;
    case "simpleAggregateFunction": return `SimpleAggregateFunction(${d.fn}, ${printed(d.inner)})`;
    case "array": return `Array(${printed(d.item)})`;
    case "map": return `Map(${printed(d.key)}, ${printed(d.value)})`;
    case "tuple": return `Tuple(${d.elements.map((element) => `${element.name === undefined ? "" : `${quoteName(element.name)} `}${printed(element.dtype)}`).join(", ")})`;
    case "json":
      if (d.text) return d.text;
      if (d.shared?.length) return `JSON(SHARED ${d.shared.map((s) => `${quoteName(s.path)} ${printed(s.dtype)}`).join(", ")})`;
      return "JSON";
    case "opaque": return d.text;
    default: return specOf(d)!.text;
  }
}

const expandDecimalAliases = (typeText: string): string =>
  typeText.replace(/\bDecimal(32|64|128|256)\((0|[1-9]\d*)\)/g, (_, bits: string, scale: string) => {
    const p = bits === "32" ? 9 : bits === "64" ? 18 : bits === "128" ? 38 : 76;
    return `Decimal(${p}, ${scale})`;
  });

const matchesCanonicalTypeText = (read: ChDtype, typeText: string): boolean => {
  const canon = printed(read);
  return canon === typeText || expandDecimalAliases(typeText) === canon;
};

const hasOpaque = (d: ChDtype): boolean => {
  switch (d.kind) {
    case "opaque": return true;
    case "nullable": case "lowCardinality": case "simpleAggregateFunction": return hasOpaque(d.inner);
    case "array": return hasOpaque(d.item);
    case "map": return hasOpaque(d.key) || hasOpaque(d.value);
    case "tuple": return d.elements.some((el) => hasOpaque(el.dtype));
    case "json": return d.shared?.some((s) => hasOpaque(s.dtype)) ?? false;
    default: return false;
  }
};

/**
 * The client's model of a server type (contracts: `ChDtype`), from its text. A type is modelled only
 * when it prints back as the canonical type text (including `Decimal32/64/128/256` shorthand); anything
 * else is `opaque`, by its text.
 */
export function dtypeOf(typeText: string): ChDtype {
  try {
    const read = typeFrom(tokens(typeText));
    // `specOf` refuses what `t` refuses, such as a Nullable of a Nullable: the server has no such type.
    if (read && matchesCanonicalTypeText(read, typeText) && (specOf(read), true)) return read;
    if (typeText.includes("JSON(")) {
      const parsed = parseDtype(typeText);
      if (!hasOpaque(parsed) && matchesCanonicalTypeText(parsed, typeText) && (specOf(parsed), true)) return parsed;
    }
  } catch {
    // Not a type as this file reads one.
  }
  return { kind: "opaque", text: typeText };
}

/** The type under `Nullable`, `LowCardinality`, and `SimpleAggregateFunction`: what the values are. */
function bare(d: ChDtype): ChDtype {
  return d.kind === "nullable" || d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction" ? bare(d.inner) : d;
}

// ---- domains (spec §4.2) -----------------------------------------------------------------

/** What an atom of a recognised CHECK says of its column, in canonical text: a list, bounds, regex pattern, or length bounds. */
interface Declared {
  list?: string[];
  min?: string;
  max?: string;
  minExclusive?: boolean;
  maxExclusive?: boolean;
  pattern?: string;
  lengthMin?: number;
  lengthMax?: number;
  readonly sources: Set<DomainSource>;
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A canonical value as something that has an order, where its type has one this file knows. */
function ordered(text: string, rt: RType): bigint | number | null {
  if (rt.kind === "int" || rt.kind === "date" || rt.kind === "time") return BigInt(text);
  if (rt.kind === "decimal") return BigInt(text.replace(".", ""));
  return rt.kind === "float" ? Number(text) : null;
}

/** A constraint's literal as the canonical text of a value of the column's type, or null where it is not one. */
function canonicalLiteral(literal: Literal, rt: RType): string | null {
  try {
    if (literal.type === "string") return /^(string|date|uuid|ip)$/.test(rt.kind) ? (canonical(literal.value, rt) as string) : null;
    if (rt.kind === "int") return /^-?\d+$/.test(literal.text) ? (canonical(BigInt(literal.text), rt) as string) : null;
    // The server writes 1000000. for a float: the same number, and no spelling of a decimal.
    if (rt.kind === "decimal") return canonical(literal.text.replace(/\.$/, ""), rt) as string;
    return rt.kind === "float" ? (canonical(Number(literal.text), rt) as string) : null;
  } catch {
    return null;
  }
}

/** One step past a canonical value, for a strict bound: only where the type has a next value. */
function beside(text: string, rt: RType, step: 1 | -1): string | null {
  if (rt.kind !== "int" && rt.kind !== "date") return null;
  try {
    const next = BigInt(text) + BigInt(step);
    return canonical(rt.kind === "int" ? next : new Date(Number(next) * 86_400_000).toISOString().slice(0, 10), rt) as string;
  } catch {
    return null;
  }
}

function narrow(into: Declared, atom: Exclude<Shape, { shape: "and" }>, rt: RType): void {
  const tighten = (side: "min" | "max", bound: string | null, exclusive = false): void => {
    if (bound === null || ordered(bound, rt) === null) return;
    const now = into[side];
    const nowEx = side === "min" ? Boolean(into.minExclusive) : Boolean(into.maxExclusive);
    const cmp = now === undefined ? 0 : compareCanonical(bound, now, rt);
    if (now !== undefined && cmp === null) return;
    const tighter =
      now === undefined ||
      (side === "min" ? cmp! > 0 || (cmp === 0 && exclusive && !nowEx) : cmp! < 0 || (cmp === 0 && exclusive && !nowEx));
    if (tighter) {
      into[side] = bound;
      if (side === "min") into.minExclusive = exclusive;
      else into.maxExclusive = exclusive;
    }
    into.sources.add("constraint");
  };
  const tightenLength = (side: "min" | "max", bound: number): void => {
    if (rt.kind !== "string" || !Number.isSafeInteger(bound) || bound < 0) return;
    if (side === "min") {
      if (into.lengthMin === undefined || bound > into.lengthMin) into.lengthMin = bound;
    } else {
      if (into.lengthMax === undefined || bound < into.lengthMax) into.lengthMax = bound;
    }
    into.sources.add("constraint");
  };
  const listed = (values: readonly Literal[]): void => {
    const texts = values.map((value) => canonicalLiteral(value, rt));
    if (texts.includes(null)) return;
    const unique = [...new Set(texts as string[])];
    // Every constraint holds, so two lists leave what is in both.
    into.list = into.list ? into.list.filter((value) => unique.includes(value)) : unique;
    into.sources.add("constraint");
  };
  if (atom.shape === "match") {
    if (rt.kind === "string" && atom.pattern.length > 0 && into.pattern === undefined) {
      into.pattern = atom.pattern;
      into.sources.add("constraint");
    }
    return;
  }
  if (atom.shape === "startsWith") {
    if (rt.kind === "string" && atom.prefix.length > 0 && into.pattern === undefined) {
      into.pattern = `^${escapeRegex(atom.prefix)}`;
      into.sources.add("constraint");
    }
    return;
  }
  if (atom.shape === "notEmpty") {
    tightenLength("min", 1);
    return;
  }
  if (atom.shape === "lengthBetween") {
    tightenLength("min", atom.low);
    tightenLength("max", atom.high);
    return;
  }
  if (atom.shape === "length") {
    if (atom.op === "=") {
      tightenLength("min", atom.value);
      tightenLength("max", atom.value);
    } else if (atom.op === ">=") {
      tightenLength("min", atom.value);
    } else if (atom.op === ">") {
      tightenLength("min", atom.value + 1);
    } else if (atom.op === "<=") {
      tightenLength("max", atom.value);
    } else if (atom.op === "<") {
      if (atom.value > 0) tightenLength("max", atom.value - 1);
    } else if (atom.op === "!=" && atom.value === 0) {
      tightenLength("min", 1);
    }
    return;
  }
  if (atom.shape === "in") return listed(atom.values);
  if (atom.shape === "between") {
    tighten("min", canonicalLiteral(atom.low, rt));
    return tighten("max", canonicalLiteral(atom.high, rt));
  }
  if (atom.op === "!=" && atom.value.type === "string" && atom.value.value === "") {
    tightenLength("min", 1);
    return;
  }
  const value = canonicalLiteral(atom.value, rt);
  if (atom.op === "=") return listed([atom.value]);
  if (value === null || atom.op === "!=") return;
  if (atom.op === ">=") tighten("min", value);
  else if (atom.op === "<=") tighten("max", value);
  else {
    const stepped = beside(value, rt, atom.op === ">" ? 1 : -1);
    if (stepped !== null) tighten(atom.op === ">" ? "min" : "max", stepped);
    else tighten(atom.op === ">" ? "min" : "max", value, true);
  }
}

/** The domain of a column: closed by its type, or declared by the recognised CHECKs on it and by annotation. */
export function domainOf(name: string, dtype: ChDtype, shapes: readonly Shape[] = [], annotated?: readonly string[]): Domain {
  const type = bare(dtype);
  if (type.kind === "enum") return { list: { standing: "closed", sources: ["type"], values: type.members.map(([label]) => ({ value: label })) } };
  if (type.kind === "bool") return { list: { standing: "closed", sources: ["type"], values: [{ value: "true" }, { value: "false" }] } };
  const rt = specOf(type)?.rt;
  const found: Declared = { sources: new Set() };
  if (rt) for (const shape of shapes) for (const atom of shape.shape === "and" ? shape.parts : [shape]) if (atom.column === name) narrow(found, atom, rt);
  if (annotated) {
    if (type.kind === "string") {
      found.list = found.list ? found.list.filter((value) => annotated.includes(value)) : [...annotated];
      found.sources.add("annotation");
    } else if (type.kind === "int" && rt) {
      const valid: string[] = [];
      const seen = new Set<string>();
      for (const raw of annotated) {
        const trimmed = raw.trim();
        if (!/^-?\d+$/.test(trimmed)) continue;
        try {
          const canon = canonical(BigInt(trimmed), rt);
          if (typeof canon === "string" && !seen.has(canon)) {
            seen.add(canon);
            valid.push(canon);
          }
        } catch {
          // Ignore integer values out of range for this column's bit width/signedness.
        }
      }
      if (valid.length) {
        found.list = found.list ? found.list.filter((value) => seen.has(value)) : valid;
        found.sources.add("annotation");
      }
    }
  }
  const sources = (["constraint", "annotation"] as const).filter((source) => found.sources.has(source));
  const range = found.min !== undefined || found.max !== undefined
    ? {
        standing: "declared" as const,
        ...(found.min === undefined ? {} : { min: found.min }),
        ...(found.max === undefined ? {} : { max: found.max }),
        ...(found.min !== undefined && found.minExclusive ? { minExclusive: true } : {}),
        ...(found.max !== undefined && found.maxExclusive ? { maxExclusive: true } : {}),
      }
    : undefined;
  const length = found.lengthMin !== undefined || found.lengthMax !== undefined
    ? {
        standing: "declared" as const,
        ...(found.lengthMin === undefined ? {} : { min: found.lengthMin }),
        ...(found.lengthMax === undefined ? {} : { max: found.lengthMax }),
        sources,
      }
    : undefined;
  return {
    ...(found.list ? { list: { standing: "declared", sources, values: found.list.map((value) => ({ value })) } } : {}),
    ...(range ? { range } : {}),
    ...(found.pattern !== undefined ? { pattern: { standing: "declared", regex: found.pattern, sources } } : {}),
    ...(length ? { length } : {}),
  };
}

// ---- the snapshot ---------------------------------------------------------------------------

const need = (row: Row, column: string): string => row[column] ?? "";

/** Semantic overlay list schema matching `CatalogSnapshot` table semantics (§4.6). */
const SEMANTICS_OVERLAY: Type = {
  l: shape(
    { database: name, table: name },
    {
      measures: { l: shape({ name, expr: 1 }, { kind: among("base", "derived"), deps: { l: name, c: true }, description: text, unit: text, role: 2 }), c: true },
      dimensions: { l: shape({ name, expr: 1 }, { description: text }), c: true },
      relations: {
        l: shape(
          { name, to: shape({ table: name }, { database: name }) },
          {
            kind: among("equi", "asof"),
            on: { l: { p: [name, name] }, c: true },
            expect: among("1:1", "m:1"),
            cardinality: among("1:1", "m:1", "1:m", "m:n"),
            how: among("left", "inner"),
            time: { p: [name, name] },
            direction: among("backward", "forward"),
            tolerance: FIXED,
            allowExact: flag,
            tieBreak: { q: "unique", t: { l: name, c: true } },
            recordedAt: shape({ right: name }, { left: name, cutoff: text, allowExact: flag }),
          },
        ),
        c: true,
      },
      unique: { l: { l: name, c: true }, c: true },
      roles: ANY_ROLES,
    },
  ),
  c: true,
};

function hasRawExpr(root: unknown): boolean {
  const todo: unknown[] = [root];
  while (todo.length) {
    const v = todo.pop();
    if (v === null || typeof v !== "object") continue;
    const k = (v as { kind?: unknown }).kind;
    if (k === "raw" || k === "rawQuery") return true;
    for (const part of Object.values(v)) todo.push(part);
  }
  return false;
}

function parseSemanticsList(rawSemantics: unknown): readonly TableSemanticsOverlay[] {
  let semantics: readonly TableSemanticsOverlay[];
  try {
    semantics = walk<readonly TableSemanticsOverlay[]>(rawSemantics, SEMANTICS_OVERLAY, MAX_NODES, MAX_DEPTH, TABLES);
  } catch (error) {
    fail("E-TYPE", `Overlay semantics are invalid: ${error instanceof ChdfError ? error.message : String(error)}.`);
  }
  for (const table of semantics) {
    for (const m of table.measures ?? []) {
      if (hasRawExpr(m.expr)) fail("E-IR", `Overlay measure ${JSON.stringify(m.name)} contains a raw SQL fragment.`);
    }
    for (const d of table.dimensions ?? []) {
      if (hasRawExpr(d.expr)) fail("E-IR", `Overlay dimension ${JSON.stringify(d.name)} contains a raw SQL fragment.`);
    }
  }
  return semantics;
}

/**
 * Parse a `chdf pull --overlay <path>` document (§4.6): supports a `core-chdf-overlay/v1` envelope
 * (`{ schema_version: "core-chdf-overlay/v1", annotations?, semantics?, ... }`), plain
 * `{ annotations?, semantics? }` JSON, or a raw `TableSemanticsOverlay[]` array from `semanticOverlay()`.
 */
export function parseOverlay(raw: unknown): { readonly annotations?: readonly RoleOverlay[]; readonly semantics?: readonly TableSemanticsOverlay[] } {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      fail("E-TYPE", `Overlay file is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }
  if (Array.isArray(parsed)) {
    return { semantics: parseSemanticsList(parsed) };
  }
  if (parsed === null || typeof parsed !== "object") {
    fail("E-TYPE", "Overlay document must be a JSON object or TableSemanticsOverlay array.");
  }
  const obj = parsed as Record<string, unknown>;
  if ("schema_version" in obj) {
    if (obj["schema_version"] !== "core-chdf-overlay/v1") {
      fail("E-TYPE", `Unsupported overlay schema_version ${JSON.stringify(obj["schema_version"])}; expected "core-chdf-overlay/v1".`);
    }
  } else {
    for (const key of Object.keys(obj)) {
      if (key !== "annotations" && key !== "semantics") {
        fail("E-TYPE", `Unexpected overlay property ${JSON.stringify(key)}; expected annotations, semantics, or schema_version "core-chdf-overlay/v1".`);
      }
    }
  }
  const annotations = obj["annotations"] !== undefined ? readOverlays(obj["annotations"]) : undefined;
  const semantics = obj["semantics"] !== undefined ? parseSemanticsList(obj["semantics"]) : undefined;
  return {
    ...(annotations !== undefined ? { annotations } : {}),
    ...(semantics !== undefined ? { semantics } : {}),
  };
}

/**
 * A `CatalogSnapshot` from the rows of `STATEMENTS`. Tables are in the order of (database, name) and
 * columns in their own, which is the order `catalogVersion` hashes. Throws when a definition cannot be
 * read to the end: a snapshot that silently lacked a constraint or a key would be a wrong model.
 * A table whose definition the server withholds (an empty text) has no constraints, and a constraint
 * that names a column of the table absent from `columns` is left out (`shownConstraints`).
 *
 * A row whose engine is `Dictionary` is a dictionary, read from its definition (`dictionaryOf`), and
 * is left out when the server withholds that definition. A table for which `columns` has no row, such
 * as a view whose definition takes a parameter, is left out: a frame could select nothing from it
 * (decision 0033).
 */
export function snapshotOf(pulled: Pulled): CatalogSnapshot {
  const stats = pulled.stats !== false;
  const optional = (name: string, value: string | null | undefined): Record<string, string> => (value ? { [name]: value } : {});
  const annotations = new Map((pulled.annotations ?? []).map((overlay) => [`${JSON.stringify(overlay.database)}.${JSON.stringify(overlay.table)}`, readRoles(overlay.roles)]));
  const semantics = new Map((pulled.semantics ?? []).map((overlay) => [`${JSON.stringify(overlay.database)}.${JSON.stringify(overlay.table)}`, overlay]));
  const used = new Set<string>();
  const dictionaries: DictionaryInfo[] = [];
  const { viewMetaByKey, rmvByTarget } = collectRmvTargets(
    pulled.tables.map((row) => ({
      database: need(row, "database"),
      table: need(row, "name"),
      engine: row["engine"] ?? "",
      definition: row["definition"],
    })),
  );
  const columnsByTable = new Map<string, Row[]>();
  for (const column of pulled.columns) {
    const tableKey = `${column["database"] ?? ""}\0${column["table"] ?? ""}`;
    let list = columnsByTable.get(tableKey);
    if (!list) columnsByTable.set(tableKey, (list = []));
    list.push(column);
  }
  const tables = pulled.tables.flatMap((row): TableInfo[] => {
    const [database, table] = [need(row, "database"), need(row, "name")];
    if (row["engine"] === "Dictionary") {
      const read = row["definition"] ? dictionaryOf(row["definition"]) : null;
      if (read) dictionaries.push({ database, name: table, ...read, ...optional("comment", row["comment"]) });
      return [];
    }
    const own = columnsByTable.get(`${database}\0${table}`) ?? [];
    if (!own.length) return [];
    const key = `${JSON.stringify(database)}.${JSON.stringify(table)}`;
    const sem = semantics.get(key);
    const baseAnnotated = annotations.get(key);
    const semRoles = sem?.roles && Object.keys(sem.roles).length ? readRoles(sem.roles) : undefined;
    const annotated: Roles = baseAnnotated && semRoles ? { ...baseAnnotated, ...semRoles } : (semRoles ?? baseAnnotated ?? {});
    used.add(key);
    const names = new Set(own.map((column) => need(column, "name")));
    const hints = new Map((annotated.dimensions ?? []).map(([column, dimension]) => [column, dimension.values]));
    for (const column of hints.keys()) if (!names.has(column)) throw new Error(`${key}: the annotation names a column ${JSON.stringify(column)} the table does not have`);
    // Only what names no column this identity cannot read (spec §4.2, #123): a server may hand over the whole definition or keys.
    const namesHidden = hiddenChecker(row["definition"], names);
    const written = shownConstraints(row["definition"], names);
    const projections = shownProjections(row["definition"], names);
    const skipIndexes = shownSkipIndexes(row["definition"], names);
    const shapes = written.map((constraint) => (constraint.kind === "check" ? recognise(constraint.expression) : null));
    // What a constraint declares is relied on only when it is a CHECK of one of the four shapes; an ASSUME is shown (spec §4.2).
    const constraints = written.map((constraint, i): ConstraintInfo => ({ ...constraint, recognised: shapes[i] !== null }));
    const declaring = shapes.filter((shape) => shape !== null);
    const columns = own.map((column): ColumnInfo => {
      const name = need(column, "name");
      const typeText = need(column, "type");
      const dtype = dtypeOf(typeText);
      const kind = need(column, "default_kind");
      return {
        name,
        position: Number(need(column, "ordinal")),
        typeText,
        dtype,
        ...optional("comment", column["comment"]),
        keys: { sorting: column["sorting"] === "1", primary: column["primary"] === "1", partition: column["partition"] === "1", sampling: column["sampling"] === "1" },
        ...(kind === "DEFAULT" || kind === "MATERIALIZED" || kind === "ALIAS" ? { defaultKind: kind } : {}),
        ...(stats ? optional("compressedBytes", column["compressed"]) : {}),
        domain: domainOf(name, dtype, declaring, hints.get(name)),
      };
    });
    const engine = need(row, "engine");
    const sortingKey = shownKeys(row["sorting_key"] ?? null, namesHidden);
    const primaryKey = shownKeys(row["primary_key"] ?? null, namesHidden);
    const partitionKey = shownKeyExpr(row["partition_key"], namesHidden);
    const samplingKey = shownKeyExpr(row["sampling_key"], namesHidden);
    const inferred = inferRoles(engine, sortingKey, partitionKey, columns, row["definition"]);
    const rawKey = `${database}\0${table}`;
    const isView = isViewEngine(engine);
    const viewMeta = isView ? viewMetaByKey.get(rawKey) : undefined;
    const viewKind = isView ? viewKindOf(engine, Boolean(viewMeta?.refresh)) : undefined;
    const rmvSourceView = rmvByTarget.get(rawKey);
    return [{
      database,
      table,
      engine,
      ...optional("comment", row["comment"]),
      sortingKey,
      primaryKey,
      ...(partitionKey ? { partitionKey } : {}),
      ...(samplingKey ? { samplingKey } : {}),
      ...(stats ? { ...optional("rows", row["rows"]), ...optional("bytes", row["bytes"]) } : {}),
      columns,
      constraints,
      roles: { inferred, annotated },
      ...(projections.length ? { projections } : {}),
      ...(skipIndexes.length ? { skipIndexes } : {}),
      ...(isView ? { isView: true } : {}),
      ...(viewKind ? { viewKind } : {}),
      ...(viewMeta ? { viewMeta } : {}),
      ...(rmvSourceView ? { rmvSourceView } : {}),
      ...(sem?.measures?.length ? { measures: sem.measures } : {}),
      ...(sem?.dimensions?.length ? { dimensions: sem.dimensions } : {}),
      ...(sem?.relations?.length ? { relations: sem.relations } : {}),
      ...(sem?.unique?.length ? { unique: sem.unique } : {}),
    }];
  });
  for (const key of annotations.keys()) if (!used.has(key)) throw new Error(`the annotation of ${key} is of a table the server did not list with a column`);
  for (const key of semantics.keys()) if (!used.has(key)) throw new Error(`the semantic overlay of ${key} is of a table the server did not list with a column`);
  const listed = (aggregate: string): string[] => (pulled.functions ?? []).filter((row) => row["aggregate"] === aggregate).map((row) => need(row, "name"));
  let signatures: Record<string, string> | undefined;
  if (pulled.functions) {
    for (const row of pulled.functions) {
      const sig = row["signature"];
      if (typeof sig === "string" && sig.length > 0) {
        (signatures ??= {})[need(row, "name")] = sig;
      }
    }
  }
  const functions = pulled.functions && {
    scalar: listed("0"),
    aggregate: listed("1"),
    combinators: (pulled.combinators ?? []).map((row) => need(row, "name")),
    ...(signatures ? { signatures } : {}),
  };
  return { snapshotVersion: "0.5", serverVersion: pulled.serverVersion, pulledAt: pulled.pulledAt, catalogVersion: versionOf(tables), tables, dictionaries, ...(functions ? { functions: functions as never } : {}) };
}

// ---- the types `chdf pull` writes beside a snapshot (spec §4.6) ------------------------------

/** The most values a suggestion union is given (spec §4.6, a hypothesis for M1). A longer list still advises; it does not complete. */
export const MAX_SUGGESTIONS = 200;

const union = (values: readonly string[]): string => values.map((value) => JSON.stringify(value)).join(" | ");

/** The static type of a column (contracts: `ColType`), with the names of the contracts' types it uses added to `used`. */
function parseIntHints(values: readonly string[], bits: number, signed: boolean): number[] {
  if (bits > 32) return [];
  const min = signed ? -(2 ** (bits - 1)) : 0;
  const max = signed ? 2 ** (bits - 1) - 1 : 2 ** bits - 1;
  const seen = new Set<number>();
  const out: number[] = [];
  for (const raw of values) {
    if (!/^-?\d+$/.test(raw)) continue;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function staticType(
  dtype: ChDtype,
  domain: Domain | undefined,
  used: Set<string>,
  observedValues?: readonly string[],
  idBrand?: string,
): string {
  const hintStrings = (): readonly string[] => {
    const declared = domain?.list?.standing === "declared"
      ? domain.list.values.flatMap((one) => (one.value === null ? [] : [one.value]))
      : [];
    if (declared.length) return declared;
    return observedValues ?? [];
  };
  const of = (d: ChDtype): string => {
    const name = (text: string): string => (used.add(/^\w+/.exec(text)![0]), text);
    switch (d.kind) {
      case "bool": return name("TBool");
      case "int": {
        if (d === bare(dtype) && d.bits === 64 && !d.signed && idBrand === "h3") {
          return name("TH3Index");
        }
        if (d === bare(dtype) && d.bits <= 32) {
          const hints = parseIntHints(hintStrings(), d.bits, d.signed);
          if (hints.length && hints.length <= MAX_SUGGESTIONS) {
            return name(`TInt<${d.bits}, ${d.signed}, ${hints.join(" | ")}>`);
          }
        }
        return name(`TInt<${d.bits}, ${d.signed}>`);
      }
      case "float": return name("TFloat");
      case "decimal": return name("TDecimal");
      case "string": {
        const values = d === bare(dtype) ? hintStrings() : [];
        const brand = d === bare(dtype) ? idBrand : undefined;
        const hintType = values.length && values.length <= MAX_SUGGESTIONS ? union(values) : undefined;
        if (brand !== undefined) return name(`TStr<${hintType ?? "string"}, ${JSON.stringify(brand)}>`);
        return name(hintType ? `TStr<${hintType}>` : "TStr");
      }
      case "date": return name("TDate");
      case "datetime": case "datetime64": return name("TTime");
      case "enum": return name(`TEnum<${union(d.members.map(([label]) => label))}>`);
      case "uuid": return name("TUuid");
      case "ipv4": case "ipv6": return name("TIp");
      case "geo": return name(`TGeo<${JSON.stringify(d.geo)}>`);
      case "lowCardinality": case "simpleAggregateFunction": return of(d.inner);
      // The server has no Nullable inside a type's own Nullable, so what is under one is a type.
      case "nullable": return of(d.inner);
      case "array": return name(`TArray<${of(d.item)}, ${isNullable(d.item)}>`);
      case "map": return name(isNullable(d.value) ? `TMap<${of(d.key)}, ${of(d.value)}, true>` : `TMap<${of(d.key)}, ${of(d.value)}>`);
      case "json": return name("TJson");
      case "tuple": {
        if (d.elements.length === 0) return name("TOpaque");
        const items = d.elements.map((el) => `${name("ColType")}<${of(el.dtype)}, ${isNullable(el.dtype)}>`);
        const namedFields = d.elements
          .map((el, i) => (el.name !== undefined ? `readonly ${property(el.name)}: ${items[i]}` : undefined))
          .filter((entry): entry is string => entry !== undefined);
        return namedFields.length > 0
          ? name(`TTuple<readonly [${items.join(", ")}], { ${namedFields.join("; ")} }>`)
          : name(`TTuple<readonly [${items.join(", ")}]>`);
      }
      case "opaque": return d.text === "JSON" || /^JSON\(/.test(d.text) ? name("TJson") : name("TOpaque");
      default: return name("TOpaque");
    }
  };
  const isNullable = (d: ChDtype): boolean =>
    d.kind === "nullable" || ((d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") && isNullable(d.inner));
  used.add("ColType");
  return `ColType<${of(dtype)}, ${isNullable(dtype)}>`;
}

const property = (name: string): string => (name !== "__proto__" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name));

const MAX_DOC_VALUES = 8;

const escapeJsDoc = (text: string): string => text.replace(/\*\//g, "*\\/");
const escapeJsDocInline = (text: string): string => escapeJsDoc(text).replace(/[\r\n\u2028\u2029]+/g, " ");

function formatRowCount(raw: string | undefined): string | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const n = BigInt(raw);
  if (n <= 0n) return undefined;
  if (n === 1n) return "1 row";
  if (n < 1000n) return `${n} rows`;
  const units = [
    { scale: 1_000n, suffix: "K" },
    { scale: 1_000_000n, suffix: "M" },
    { scale: 1_000_000_000n, suffix: "B" },
    { scale: 1_000_000_000_000n, suffix: "T" },
  ] as const;
  for (let i = 0; i < units.length; i++) {
    const { scale, suffix } = units[i]!;
    const tenths = (n * 10n + scale / 2n) / scale;
    if (tenths < 10000n || i === units.length - 1) {
      const whole = tenths / 10n;
      const frac = tenths % 10n;
      return `${frac === 0n ? whole : `${whole}.${frac}`}${suffix} rows`;
    }
  }
  return `${n} rows`;
}

function formatJsDocBlock(lines: readonly string[], indent: string): string {
  if (lines.length === 1) return `${indent}/** ${lines[0]} */`;
  return `${indent}/**\n${lines.map((line) => (line ? `${indent} * ${line}` : `${indent} *`)).join("\n")}\n${indent} */`;
}

function splitCommentLines(comment: string | undefined): string[] {
  if (!comment || !comment.trim()) return [];
  return comment.trim().split(/\r\n|\r|\n|\u2028|\u2029/).map((line) => escapeJsDoc(line.trimEnd()));
}

function tableJsDoc(table: TableInfo): string {
  const header = [`\`${escapeJsDocInline(`${table.database}.${table.table}`)}\``];
  if (table.engine) header.push(escapeJsDocInline(table.engine));
  const rows = formatRowCount(table.rows);
  if (rows) header.push(rows);
  const lines = [header.join(" · ")];
  if (table.isView) {
    const meta = table.viewMeta;
    const refresh = meta?.refresh;
    const targetText = meta?.target ? `${meta.target.database}.${meta.target.table}` : "";
    if (table.viewKind === "refreshable") {
      const cadence = refresh
        ? `${refresh.mode.toUpperCase()} ${refresh.interval}${refresh.offset ? ` OFFSET ${refresh.offset}` : ""}`
        : "";
      const head = [cadence, refresh?.empty ? "EMPTY" : "", refresh?.append ? "APPEND" : ""].filter(Boolean).join(", ");
      const detail = [head, targetText ? `-> ${targetText}` : ""].filter(Boolean).join(" ");
      lines.push(escapeJsDocInline(detail ? `Refreshable Materialized View (${detail})` : "Refreshable Materialized View"));
    } else if (table.viewKind === "materialized") {
      const detail = [meta?.populate ? "POPULATE" : "", targetText ? `-> ${targetText}` : ""].filter(Boolean).join(" ");
      lines.push(escapeJsDocInline(detail ? `Materialized View (${detail})` : "Materialized View"));
    } else if (table.viewKind === "live") {
      lines.push("Live View");
    } else if (table.viewKind === "window") {
      lines.push(escapeJsDocInline(targetText ? `Window View (-> ${targetText})` : "Window View"));
    } else {
      lines.push("View");
    }
    if (meta?.parameters?.length) {
      lines.push(`Parameters: ${meta.parameters.map(([pName, pType]) => escapeJsDocInline(`${pName}: ${pType}`)).join(", ")}`);
    }
    if (meta?.sources?.length) {
      lines.push(`Sources: ${meta.sources.map((s) => escapeJsDocInline(`${s.database}.${s.table}`)).join(", ")}`);
    }
    if (refresh?.dependsOn?.length) {
      lines.push(`Depends on: ${refresh.dependsOn.map((d) => escapeJsDocInline(`${d.database}.${d.table}`)).join(", ")}`);
    }
  }
  if (table.rmvSourceView) {
    const rmv = table.rmvSourceView;
    const detail = [rmv.cadence, rmv.append ? "APPEND" : ""].filter(Boolean).join(", ");
    lines.push(`Populated by RMV ${escapeJsDocInline(`${rmv.database}.${rmv.view}`)}${detail ? ` (${escapeJsDocInline(detail)})` : ""}`);
    if (rmv.sources?.length) {
      lines.push(`RMV sources: ${rmv.sources.map((s) => escapeJsDocInline(`${s.database}.${s.table}`)).join(", ")}`);
    }
  }
  if (table.sortingKey.length) lines.push(`Sorting key: (${table.sortingKey.map(escapeJsDocInline).join(", ")})`);
  if (table.partitionKey) lines.push(`Partition key: ${escapeJsDocInline(table.partitionKey)}`);
  if (table.projections?.length) {
    const desc = table.projections.map((p) => {
      const clauses = [p.groupBy?.length ? `GROUP BY ${p.groupBy.join(", ")}` : "", p.orderBy.length ? `ORDER BY ${p.orderBy.join(", ")}` : ""].filter(Boolean).join(" ");
      return escapeJsDocInline(clauses ? `${p.name} (${clauses})` : p.name);
    });
    lines.push(`Projections: ${desc.join(", ")}`);
  }
  if (table.skipIndexes?.length) {
    lines.push(`Skip indexes: ${table.skipIndexes.map((idx) => escapeJsDocInline(`${idx.name} (${idx.expression}: ${idx.type})`)).join(", ")}`);
  }
  lines.push(...splitCommentLines(table.comment));
  return formatJsDocBlock(lines, "    ");
}

function domainPreview(column: ColumnInfo, observedValues?: readonly string[]): string | undefined {
  const base = bare(column.dtype);
  if (base.kind === "bool") return undefined;
  const parts: string[] = [];
  const list = column.domain.list;
  let label: "closed" | "suggested" | "observed" | undefined;
  let rawValues: readonly (string | null)[] | undefined;
  if (list?.values.length && (list.standing === "closed" || list.standing === "declared")) {
    label = list.standing === "closed" ? "closed" : "suggested";
    rawValues = list.values.map((v) => v.value);
  } else if (base.kind === "enum" && base.members.length) {
    label = "closed";
    rawValues = base.members.map(([member]) => member);
  } else if (observedValues?.length) {
    label = "observed";
    rawValues = observedValues;
  }
  if (label && rawValues?.length) {
    const shown = rawValues
      .slice(0, MAX_DOC_VALUES)
      .map((v) => (v === null ? "NULL" : `'${escapeJsDocInline(v).replace(/'/g, "\\'")}'`))
      .join(" | ");
    const extra = rawValues.length - MAX_DOC_VALUES;
    parts.push(extra > 0 ? `${label}: ${shown} | ... (+${extra} more)` : `${label}: ${shown}`);
  }
  if (column.domain.range) {
    const r = column.domain.range;
    const rText = r.minExclusive || r.maxExclusive
      ? `${r.minExclusive ? "(" : "["}${r.min ?? ""}..${r.max ?? ""}${r.maxExclusive ? ")" : "]"}`
      : `${r.min ?? ""}..${r.max ?? ""}`;
    parts.push(`range: ${rText}`);
  }
  if (column.domain.pattern) {
    parts.push(`pattern: /${escapeJsDocInline(column.domain.pattern.regex)}/`);
  }
  if (column.domain.length) {
    const l = column.domain.length;
    parts.push(`length: ${l.min ?? ""}..${l.max ?? ""}`);
  }
  return parts.length ? parts.join(" · ") : undefined;
}

function columnJsDoc(column: ColumnInfo, observedValues?: readonly string[], idBrand?: string): string {
  const parts = [`\`${escapeJsDocInline(column.typeText)}\``];
  if (idBrand && idBrand !== "*") parts.push(`scheme: ${escapeJsDocInline(idBrand)}`);
  else if (idBrand === "*") parts.push("concordance bridge");
  const keyTags: string[] = [];
  if (column.keys.sorting) keyTags.push("sorting key");
  if (column.keys.primary) keyTags.push("primary key");
  if (column.keys.partition) keyTags.push("partition key");
  if (column.keys.sampling) keyTags.push("sampling key");
  if (keyTags.length) parts.push(keyTags.join(", "));
  if (column.defaultKind) parts.push(column.defaultKind);
  const preview = domainPreview(column, observedValues);
  if (preview) parts.push(preview);
  const lines = [parts.join(" · "), ...splitCommentLines(column.comment)];
  return formatJsDocBlock(lines, "      ");
}

function effectiveIdBrands(table: TableInfo): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const roleSource of [table.roles.inferred, table.roles.annotated]) {
    for (const [col, id] of roleSource.identifiers ?? []) {
      if ("scheme" in id) out.set(col, id.scheme);
      else out.delete(col);
    }
  }
  return out;
}

function staticFieldType(field: Field | undefined, used: Set<string>): string {
  if (!field) {
    used.add("ColType");
    used.add("TAny");
    return "ColType<TAny, boolean>";
  }
  const rawDtype = field.dtype ?? (field.typeText ? dtypeOf(field.typeText) : undefined);
  if (!rawDtype) {
    used.add("ColType");
    used.add("TAny");
    return `ColType<TAny, ${field.nullable ?? true}>`;
  }
  const effectiveDtype: ChDtype =
    field.nullable === true && rawDtype.kind !== "nullable" && rawDtype.kind !== "lowCardinality"
      ? { kind: "nullable", inner: rawDtype }
      : rawDtype;
  return staticType(effectiveDtype, field.domain, used, undefined, field.identifierScheme);
}

interface TableSemanticFields {
  readonly measures: ReadonlyMap<string, Field>;
  readonly dimensions: ReadonlyMap<string, Field>;
}

/**
 * Derive offline `Field` types for each snapshot-declared measure and derived dimension so
 * `typesOf()` and `typesDirOf()` can emit static `measureTypes` and `dimensionTypes` (ADR 0192).
 */
function semanticFieldMap(snapshot: CatalogSnapshot): ReadonlyMap<string, TableSemanticFields> {
  const out = new Map<string, TableSemanticFields>();
  if (!snapshot.tables.some((t) => t.measures?.length || t.dimensions?.length)) return out;
  let modelDb: Readonly<Record<string, Readonly<Record<string, SemanticTable>>>>;
  try {
    modelDb = createModel(catalog(snapshot) as Catalog<CatalogTypes>).db as unknown as Readonly<Record<string, Readonly<Record<string, SemanticTable>>>>;
  } catch {
    return out;
  }
  for (const table of snapshot.tables) {
    if (!table.measures?.length && !table.dimensions?.length) continue;
    const st = modelDb[table.database]?.[table.table];
    if (!st) continue;
    const measures = new Map<string, Field>();
    if (table.measures?.length) {
      const names = table.measures.map((m) => m.name);
      try {
        for (const f of st.summarize({ measures: names as never }).info().fields) measures.set(f.name, f);
      } catch {
        for (const name of names) {
          try {
            const f = st.summarize({ measures: [name] as never }).info().fields.find((one) => one.name === name);
            if (f) measures.set(name, f);
          } catch {
            // Companion-roled or incomplete synthetic measure: falls back to ColType<TAny, boolean>.
          }
        }
      }
    }
    const dimensions = new Map<string, Field>();
    if (table.dimensions?.length) {
      const names = table.dimensions.map((d) => d.name);
      try {
        for (const f of st.select(names[0] as never, ...(names.slice(1) as never[])).info().fields) dimensions.set(f.name, f);
      } catch {
        for (const name of names) {
          try {
            const f = st.select(name as never).info().fields.find((one) => one.name === name);
            if (f) dimensions.set(name, f);
          } catch {
            // Unresolvable synthetic dimension: falls back to ColType<TAny, boolean>.
          }
        }
      }
    }
    out.set(`${table.database}\0${table.table}`, { measures, dimensions });
  }
  return out;
}

const TS_TYPE_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_TS_TYPE_NAMES = new Set([
  "__proto__", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function",
  "if", "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this",
  "throw", "true", "try", "typeof", "var", "void", "while", "with", "as", "implements",
  "interface", "let", "package", "private", "protected", "public", "static", "yield", "any",
  "bigint", "boolean", "constructor", "declare", "get", "intrinsic", "module", "require", "number",
  "set", "string", "symbol", "type", "from", "of", "undefined", "unknown", "never", "object",
]);

/** True iff `name` is a valid, non-reserved TypeScript type alias identifier (`--type-name`, `typesOf()`). */
export function isValidTsTypeName(name: string): boolean {
  return typeof name === "string" && TS_TYPE_NAME_RE.test(name) && !RESERVED_TS_TYPE_NAMES.has(name);
}

export interface PullTypesOptions {
  readonly docs?: boolean;
  readonly functions?: boolean;
  readonly observed?: boolean;
}

export interface EmitTypesOptions extends PullTypesOptions {
  readonly typeName?: string;
  readonly contracts?: string;
}

export interface ModuleOfOptions extends EmitTypesOptions {}

function dictionaryJsDoc(dict: DictionaryInfo, indent: string): string {
  const header = [`\`${escapeJsDocInline(`${dict.database}.${dict.name}`)}\``, dict.layout ? `Dictionary (${escapeJsDocInline(dict.layout)})` : "Dictionary"];
  if (dict.keys.length) {
    header.push(`keys: ${dict.keys.map(([k, ty]) => escapeJsDocInline(`${k} (${ty})`)).join(", ")}`);
  }
  if (dict.range) {
    header.push(`range: ${escapeJsDocInline(dict.range[0])}..${escapeJsDocInline(dict.range[1])}`);
  }
  const lines = [header.join(" · "), ...splitCommentLines(dict.comment)];
  return formatJsDocBlock(lines, indent);
}

function resolveTypesArgs(
  nameOrOptions?: string | EmitTypesOptions,
  contracts?: string,
  options?: PullTypesOptions,
): {
  readonly name: string;
  readonly contractsSpec: string;
  readonly docs: boolean;
  readonly functions: boolean;
  readonly observed: boolean;
} {
  if (typeof nameOrOptions === "string") {
    return {
      name: nameOrOptions,
      contractsSpec: contracts ?? "@chdf/chdf",
      docs: options?.docs === true,
      functions: options?.functions === true,
      observed: options?.observed === true,
    };
  }
  const opts = nameOrOptions ?? {};
  return {
    name: opts.typeName ?? "Chdf",
    contractsSpec: opts.contracts ?? "@chdf/chdf",
    docs: opts.docs ?? true,
    functions: opts.functions === true,
    observed: opts.observed === true,
  };
}

function renderDictionaryBlock(
  dict: DictionaryInfo,
  used: Set<string>,
  docs: boolean,
  indent: string,
): string {
  const fieldIndent = `${indent}  `;
  const leafIndent = `${fieldIndent}  `;
  const keys = dict.keys.map(([k, ty]) => `${leafIndent}readonly ${property(k)}: ${staticType(dtypeOf(ty), undefined, used)};`);
  const attrs = dict.attributes.map(([k, ty]) => `${leafIndent}readonly ${property(k)}: ${staticType(dtypeOf(ty), undefined, used)};`);
  const lines = [
    `${indent}${property(dict.name)}: {`,
    keys.length ? `${fieldIndent}readonly keys: {\n${keys.join("\n")}\n${fieldIndent}};` : `${fieldIndent}readonly keys: {};`,
    attrs.length ? `${fieldIndent}readonly attributes: {\n${attrs.join("\n")}\n${fieldIndent}};` : `${fieldIndent}readonly attributes: {};`,
    `${indent}};`,
  ];
  const block = lines.join("\n");
  return docs ? `${dictionaryJsDoc(dict, indent)}\n${block}` : block;
}

function renderTypesDeclarations(
  snapshot: CatalogSnapshot,
  name: string,
  opts: { readonly docs: boolean; readonly functions: boolean; readonly observed: boolean },
): {
  readonly used: Set<string>;
  readonly declarations: string[];
  readonly hasSemantics: boolean;
  readonly hasDictionaries: boolean;
  readonly hasFunctions: boolean;
} {
  const { docs } = opts;
  const used = new Set<string>();
  const databases = new Map<string, string[]>();
  const semDatabases = new Map<string, string[]>();
  const dictDatabases = new Map<string, string[]>();
  const obsByCol = new Map<string, readonly string[]>();
  if (opts.observed) {
    for (const obs of snapshot.observations ?? []) {
      const vals = (obs.values ?? []).flatMap((v) => (v.value === null ? [] : [v.value]));
      if (vals.length) obsByCol.set(`${obs.database}\0${obs.table}\0${obs.column}`, vals);
    }
  }
  const semFieldTypes = semanticFieldMap(snapshot);
  let hasSemantics = false;
  for (const table of snapshot.tables) {
    const idBrands = effectiveIdBrands(table);
    const isConcordance = table.roles.annotated.concordance === true;
    const columns = table.columns.map((column) => {
      const observed = obsByCol.get(`${table.database}\0${table.table}\0${column.name}`);
      const brand = idBrands.get(column.name) ?? (isConcordance ? "*" : undefined);
      const line = `      readonly ${property(column.name)}: ${staticType(column.dtype, column.domain, used, observed, brand)};`;
      return docs ? `${columnJsDoc(column, observed, brand)}\n${line}` : line;
    });
    const lines = databases.get(table.database) ?? [];
    databases.set(table.database, lines);
    const tableBlock = `    ${property(table.table)}: {\n${columns.join("\n")}\n    };`;
    lines.push(docs ? `${tableJsDoc(table)}\n${tableBlock}` : tableBlock);
    const annotatedEntityKeys = table.roles.annotated.entityKeys;
    if (table.measures?.length || table.dimensions?.length || table.relations?.length || annotatedEntityKeys?.length) {
      hasSemantics = true;
      const semFields = semFieldTypes.get(`${table.database}\0${table.table}`);
      const entries: string[] = [];
      if (annotatedEntityKeys?.length) {
        entries.push(`      readonly entityKeys: ${union(annotatedEntityKeys)};`);
      }
      if (table.measures?.length) {
        entries.push(`      readonly measures: ${union(table.measures.map((m) => m.name))};`);
        const mTypes = table.measures.map((m) => `readonly ${property(m.name)}: ${staticFieldType(semFields?.measures.get(m.name), used)}`);
        entries.push(`      readonly measureTypes: { ${mTypes.join("; ")} };`);
      }
      if (table.dimensions?.length) {
        entries.push(`      readonly dimensions: ${union(table.dimensions.map((d) => d.name))};`);
        const dTypes = table.dimensions.map((d) => `readonly ${property(d.name)}: ${staticFieldType(semFields?.dimensions.get(d.name), used)}`);
        entries.push(`      readonly dimensionTypes: { ${dTypes.join("; ")} };`);
      }
      if (table.relations?.length) {
        const rels = table.relations.map((r) => `readonly ${property(r.name)}: ${JSON.stringify(`${r.to.database ?? table.database}.${r.to.table}`)}`);
        entries.push(`      readonly relations: { ${rels.join("; ")} };`);
      }
      const semLines = semDatabases.get(table.database) ?? [];
      semDatabases.set(table.database, semLines);
      semLines.push(`    ${property(table.table)}: {\n${entries.join("\n")}\n    };`);
    }
  }
  const hasDictionaries = snapshot.dictionaries.length > 0;
  for (const dict of snapshot.dictionaries) {
    const dLines = dictDatabases.get(dict.database) ?? [];
    dictDatabases.set(dict.database, dLines);
    dLines.push(renderDictionaryBlock(dict, used, docs, "    "));
  }
  const body = [...databases].map(([database, lines]) => `  ${property(database)}: {\n${lines.join("\n")}\n  };`);
  const declarations = [
    `export type ${name} = {`,
    ...body,
    "};",
  ];
  if (hasSemantics) {
    const semBody = [...semDatabases].map(([database, lines]) => `  ${property(database)}: {\n${lines.join("\n")}\n  };`);
    declarations.push("", `export type ${name}Semantics = {`, ...semBody, "};");
  }
  if (hasDictionaries) {
    const dictBody = [...dictDatabases].map(([database, lines]) => `  ${property(database)}: {\n${lines.join("\n")}\n  };`);
    declarations.push("", `export type ${name}Dictionaries = {`, ...dictBody, "};");
  }
  const hasFunctions = opts.functions && snapshot.functions !== undefined;
  if (hasFunctions) {
    const scalar = snapshot.functions!.scalar.length ? union(snapshot.functions!.scalar) : "never";
    const aggregate = snapshot.functions!.aggregate.length ? union(snapshot.functions!.aggregate) : "never";
    const sigEntries = snapshot.functions!.signatures
      ? Object.entries(snapshot.functions!.signatures).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      : [];
    declarations.push(
      "",
      `export type ${name}Functions = {`,
      `  readonly scalar: ${scalar};`,
      `  readonly aggregate: ${aggregate};`,
      ...(sigEntries.length > 0
        ? [
            "  readonly signatures: {",
            ...sigEntries.map(([fn, sig]) => `    readonly ${property(fn)}: ${JSON.stringify(sig)};`),
            "  };",
          ]
        : []),
      "};",
    );
  }
  return { used, declarations, hasSemantics, hasDictionaries, hasFunctions };
}

/**
 * The static types of a snapshot (contracts: `CatalogTypes`), as the text of a module that exports
 * the type `name` (default `"Chdf"` when called as `typesOf(snapshot, options?)`): what
 * `catalog<name>(snapshot)` is given. A closed domain is a union the compiler enforces; a declared
 * or observed list is a union that suggests (spec §4.4, decision 0119). When any table carries
 * named measures, derived dimensions, or declared relations, also emits `<name>Semantics` for
 * `createModel<name, nameSemantics>` (decisions 0082, 0192). When dictionaries are present, emits
 * `<name>Dictionaries` (decision 0232). Pass `{ functions: true }` to also emit `<name>Functions`.
 */
export function typesOf(snapshot: CatalogSnapshot, options?: EmitTypesOptions): string;
export function typesOf(snapshot: CatalogSnapshot, name: string, contracts: string, options?: PullTypesOptions): string;
export function typesOf(
  snapshot: CatalogSnapshot,
  nameOrOptions?: string | EmitTypesOptions,
  contracts?: string,
  options?: PullTypesOptions,
): string {
  const { name, contractsSpec, docs, functions, observed } = resolveTypesArgs(nameOrOptions, contracts, options);
  if (!isValidTsTypeName(name)) {
    fail("E-TYPE", `typesOf() typeName must be a valid non-reserved TypeScript identifier, got ${JSON.stringify(name)}.`);
  }
  const rendered = renderTypesDeclarations(snapshot, name, { docs, functions, observed });
  const out = [
    `// Written by chdf pull: the static types of a catalog snapshot (catalogVersion ${snapshot.catalogVersion}). Do not edit: pull again.`,
    "",
    ...(rendered.used.size ? [`import type { ${[...rendered.used].sort().join(", ")} } from ${JSON.stringify(contractsSpec)};`, ""] : []),
    ...rendered.declarations,
    "",
  ];
  return out.join("\n");
}

function safeDbStem(database: string, usedStems: Set<string>): string {
  let base = database.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "db";
  if (base.toLowerCase() === "index") base = "db_index";
  let stem = base;
  let n = 2;
  while (usedStems.has(stem.toLowerCase())) {
    stem = `${base}_${n++}`;
  }
  usedStems.add(stem.toLowerCase());
  return stem;
}

function safeDbTypeIdent(prefix: string, stem: string, usedIdents: Set<string>): string {
  const cleaned = stem.replace(/[^A-Za-z0-9_]+/g, "_");
  const base = `${prefix}_${/^[A-Za-z_]/.test(cleaned) ? cleaned : `db_${cleaned}`}`;
  let out = base;
  let n = 2;
  while (usedIdents.has(out)) out = `${base}_${n++}`;
  usedIdents.add(out);
  return out;
}

/**
 * Emit per-database `.d.ts` modules plus an `index.d.ts` barrel re-exporting `<name>`
 * (and optional `<name>Semantics` / `<name>Dictionaries` / `<name>Functions`) for large
 * multi-database catalogs (500+ tables; decisions 0176, 0232). Pure and deterministic (L10).
 */
export function typesDirOf(snapshot: CatalogSnapshot, options?: EmitTypesOptions): Readonly<Record<string, string>>;
export function typesDirOf(
  snapshot: CatalogSnapshot,
  name: string,
  contracts: string,
  options?: PullTypesOptions,
): Readonly<Record<string, string>>;
export function typesDirOf(
  snapshot: CatalogSnapshot,
  nameOrOptions?: string | EmitTypesOptions,
  contracts?: string,
  options?: PullTypesOptions,
): Readonly<Record<string, string>> {
  const { name, contractsSpec, docs, functions, observed } = resolveTypesArgs(nameOrOptions, contracts, options);
  if (!isValidTsTypeName(name)) {
    fail("E-TYPE", `typesDirOf() typeName must be a valid non-reserved TypeScript identifier, got ${JSON.stringify(name)}.`);
  }
  const obsByCol = new Map<string, readonly string[]>();
  if (observed) {
    for (const obs of snapshot.observations ?? []) {
      const vals = (obs.values ?? []).flatMap((v) => (v.value === null ? [] : [v.value]));
      if (vals.length) obsByCol.set(`${obs.database}\0${obs.table}\0${obs.column}`, vals);
    }
  }
  const semFieldTypes = semanticFieldMap(snapshot);

  const tablesByDb = new Map<string, TableInfo[]>();
  const dictsByDb = new Map<string, DictionaryInfo[]>();
  const allDbs = new Set<string>();
  for (const table of snapshot.tables) {
    allDbs.add(table.database);
    let list = tablesByDb.get(table.database);
    if (!list) tablesByDb.set(table.database, (list = []));
    list.push(table);
  }
  for (const dict of snapshot.dictionaries) {
    allDbs.add(dict.database);
    let list = dictsByDb.get(dict.database);
    if (!list) dictsByDb.set(dict.database, (list = []));
    list.push(dict);
  }

  const files: Record<string, string> = {};
  const usedStems = new Set<string>();
  const usedIdents = new Set<string>([name, `${name}Semantics`, `${name}Dictionaries`, `${name}Functions`]);
  const dbEntries: {
    readonly database: string;
    readonly stem: string;
    readonly typeIdent: string;
    readonly hasSemantics: boolean;
    readonly hasDictionaries: boolean;
  }[] = [];

  for (const database of allDbs) {
    const dbTables = tablesByDb.get(database) ?? [];
    const dbDicts = dictsByDb.get(database) ?? [];
    const stem = safeDbStem(database, usedStems);
    const typeIdent = safeDbTypeIdent(name, stem, usedIdents);
    const used = new Set<string>();
    const tableBlocks: string[] = [];
    const semBlocks: string[] = [];
    const dictBlocks: string[] = [];

    for (const table of dbTables) {
      const idBrands = effectiveIdBrands(table);
      const isConcordance = table.roles.annotated.concordance === true;
      const columns = table.columns.map((column) => {
        const obsVals = obsByCol.get(`${table.database}\0${table.table}\0${column.name}`);
        const brand = idBrands.get(column.name) ?? (isConcordance ? "*" : undefined);
        const line = `    readonly ${property(column.name)}: ${staticType(column.dtype, column.domain, used, obsVals, brand)};`;
        return docs ? `${columnJsDoc(column, obsVals, brand).replace(/^ {2}/gm, "")}\n${line}` : line;
      });
      const tableBlock = `  ${property(table.table)}: {\n${columns.join("\n")}\n  };`;
      tableBlocks.push(docs ? `${tableJsDoc(table).replace(/^ {2}/gm, "")}\n${tableBlock}` : tableBlock);

      const annotatedEntityKeys = table.roles.annotated.entityKeys;
      if (table.measures?.length || table.dimensions?.length || table.relations?.length || annotatedEntityKeys?.length) {
        const semFields = semFieldTypes.get(`${table.database}\0${table.table}`);
        const entries: string[] = [];
        if (annotatedEntityKeys?.length) {
          entries.push(`    readonly entityKeys: ${union(annotatedEntityKeys)};`);
        }
        if (table.measures?.length) {
          entries.push(`    readonly measures: ${union(table.measures.map((m) => m.name))};`);
          const mTypes = table.measures.map((m) => `readonly ${property(m.name)}: ${staticFieldType(semFields?.measures.get(m.name), used)}`);
          entries.push(`    readonly measureTypes: { ${mTypes.join("; ")} };`);
        }
        if (table.dimensions?.length) {
          entries.push(`    readonly dimensions: ${union(table.dimensions.map((d) => d.name))};`);
          const dTypes = table.dimensions.map((d) => `readonly ${property(d.name)}: ${staticFieldType(semFields?.dimensions.get(d.name), used)}`);
          entries.push(`    readonly dimensionTypes: { ${dTypes.join("; ")} };`);
        }
        if (table.relations?.length) {
          const rels = table.relations.map((r) => `readonly ${property(r.name)}: ${JSON.stringify(`${r.to.database ?? table.database}.${r.to.table}`)}`);
          entries.push(`    readonly relations: { ${rels.join("; ")} };`);
        }
        semBlocks.push(`  ${property(table.table)}: {\n${entries.join("\n")}\n  };`);
      }
    }

    for (const dict of dbDicts) {
      dictBlocks.push(renderDictionaryBlock(dict, used, docs, "  "));
    }

    const dbOut = [
      `// Written by chdf pull --types-dir: database ${JSON.stringify(database)} (catalogVersion ${snapshot.catalogVersion}). Do not edit: pull again.`,
      "",
      ...(used.size ? [`import type { ${[...used].sort().join(", ")} } from ${JSON.stringify(contractsSpec)};`, ""] : []),
      `export type ${typeIdent} = {`,
      ...tableBlocks,
      "};",
    ];
    if (semBlocks.length) {
      dbOut.push("", `export type ${typeIdent}Semantics = {`, ...semBlocks, "};");
    }
    if (dictBlocks.length) {
      dbOut.push("", `export type ${typeIdent}Dictionaries = {`, ...dictBlocks, "};");
    }
    dbOut.push("");
    files[`${stem}.d.ts`] = dbOut.join("\n");
    dbEntries.push({
      database,
      stem,
      typeIdent,
      hasSemantics: semBlocks.length > 0,
      hasDictionaries: dictBlocks.length > 0,
    });
  }

  const indexOut: string[] = [
    `// Written by chdf pull --types-dir: barrel index (catalogVersion ${snapshot.catalogVersion}). Do not edit: pull again.`,
    "",
  ];
  const entryNames = (entry: (typeof dbEntries)[number]): string =>
    [
      entry.typeIdent,
      ...(entry.hasSemantics ? [`${entry.typeIdent}Semantics`] : []),
      ...(entry.hasDictionaries ? [`${entry.typeIdent}Dictionaries`] : []),
    ].join(", ");
  for (const entry of dbEntries) {
    indexOut.push(`import type { ${entryNames(entry)} } from ${JSON.stringify(`./${entry.stem}.js`)};`);
  }
  if (dbEntries.length) {
    indexOut.push("");
    for (const entry of dbEntries) {
      indexOut.push(`export type { ${entryNames(entry)} } from ${JSON.stringify(`./${entry.stem}.js`)};`);
    }
  }
  indexOut.push("", `export type ${name} = {`);
  for (const entry of dbEntries) {
    indexOut.push(`  ${property(entry.database)}: ${entry.typeIdent};`);
  }
  indexOut.push("};");

  const semEntries = dbEntries.filter((e) => e.hasSemantics);
  if (semEntries.length) {
    indexOut.push("", `export type ${name}Semantics = {`);
    for (const entry of semEntries) {
      indexOut.push(`  ${property(entry.database)}: ${entry.typeIdent}Semantics;`);
    }
    indexOut.push("};");
  }
  const dictEntries = dbEntries.filter((e) => e.hasDictionaries);
  if (dictEntries.length) {
    indexOut.push("", `export type ${name}Dictionaries = {`);
    for (const entry of dictEntries) {
      indexOut.push(`  ${property(entry.database)}: ${entry.typeIdent}Dictionaries;`);
    }
    indexOut.push("};");
  }
  if (functions && snapshot.functions) {
    const scalar = snapshot.functions.scalar.length ? union(snapshot.functions.scalar) : "never";
    const aggregate = snapshot.functions.aggregate.length ? union(snapshot.functions.aggregate) : "never";
    const sigEntries = snapshot.functions.signatures
      ? Object.entries(snapshot.functions.signatures).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      : [];
    indexOut.push(
      "",
      `export type ${name}Functions = {`,
      `  readonly scalar: ${scalar};`,
      `  readonly aggregate: ${aggregate};`,
      ...(sigEntries.length > 0
        ? [
            "  readonly signatures: {",
            ...sigEntries.map(([fn, sig]) => `    readonly ${property(fn)}: ${JSON.stringify(sig)};`),
            "  };",
          ]
        : []),
      "};",
    );
  }
  indexOut.push("");
  files["index.d.ts"] = indexOut.join("\n");
  return Object.freeze(files);
}

/**
 * Emit a single self-contained TypeScript catalog module (`catalog.ts`) exporting the static
 * catalog types (`<Name>`, plus `<Name>Semantics`, `<Name>Dictionaries`, `<Name>Functions` when present),
 * `snapshot`, `db`, and `connectCatalog()` (decision 0232). Pure and deterministic (L10).
 */
export function moduleOf(snapshot: CatalogSnapshot, options?: ModuleOfOptions): string {
  const { name, contractsSpec, docs, functions, observed } = resolveTypesArgs(options);
  if (!isValidTsTypeName(name)) {
    fail("E-TYPE", `moduleOf() typeName must be a valid non-reserved TypeScript identifier, got ${JSON.stringify(name)}.`);
  }
  const rendered = renderTypesDeclarations(snapshot, name, { docs, functions, observed });
  const typeImports = new Set<string>(rendered.used);
  typeImports.add("Catalog");
  typeImports.add("CatalogSnapshot");
  typeImports.add("ConnectOptions");
  typeImports.add("Connection");
  const jsonLiteral = JSON.stringify(snapshot, null, 2)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return [
    `// Written by chdf pull --module: self-contained catalog module (catalogVersion ${snapshot.catalogVersion}). Do not edit: pull again.`,
    "",
    `import { catalog, connect } from ${JSON.stringify(contractsSpec)};`,
    `import type { ${[...typeImports].sort().join(", ")} } from ${JSON.stringify(contractsSpec)};`,
    "",
    ...rendered.declarations,
    "",
    `export const snapshot: CatalogSnapshot = ${jsonLiteral} as unknown as CatalogSnapshot;`,
    "",
    `export const db: Catalog<${name}>["db"] = catalog<${name}>(snapshot).db;`,
    "",
    `export function connectCatalog(options: Omit<ConnectOptions, "snapshot">): Promise<Connection<${name}>> {`,
    `  return connect<${name}>({ ...options, snapshot });`,
    `}`,
    "",
  ].join("\n");
}

// ---- Catalog snapshot diffing (CI schema-drift detection, decision 0176) --------------------

export interface ColumnDiff {
  readonly name: string;
  readonly fromType: string;
  readonly toType: string;
  readonly typeChanged: boolean;
  readonly domainChanged: boolean;
  readonly breakingReason?: string;
}

export interface TableDiff {
  readonly table: string;
  readonly engineChanged?: { readonly from: string; readonly to: string };
  readonly sortingKeyChanged?: { readonly from: readonly string[]; readonly to: readonly string[] };
  readonly primaryKeyChanged?: { readonly from: readonly string[]; readonly to: readonly string[] };
  readonly partitionKeyChanged?: { readonly from?: string; readonly to?: string };
  readonly samplingKeyChanged?: { readonly from?: string; readonly to?: string };
  readonly addedColumns: readonly { readonly name: string; readonly typeText: string }[];
  readonly removedColumns: readonly { readonly name: string; readonly typeText: string }[];
  readonly changedColumns: readonly ColumnDiff[];
  readonly projectionsChanged?: { readonly from: readonly ProjectionInfo[]; readonly to: readonly ProjectionInfo[] };
  readonly skipIndexesChanged?: { readonly from: readonly SkipIndexInfo[]; readonly to: readonly SkipIndexInfo[] };
  readonly constraintsChanged?: { readonly from: readonly ConstraintInfo[]; readonly to: readonly ConstraintInfo[] };
  readonly rolesChanged?: { readonly from: TableInfo["roles"]; readonly to: TableInfo["roles"] };
  readonly overlaysChanged?: {
    readonly measures?: true;
    readonly dimensions?: true;
    readonly relations?: true;
    readonly unique?: true;
  };
  readonly viewChanged?: {
    readonly fromViewKind?: string;
    readonly toViewKind?: string;
    readonly fromRmv?: unknown;
    readonly toRmv?: unknown;
  };
}

export interface CatalogDiff {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly catalogVersionChanged: boolean;
  readonly addedTables: readonly string[];
  readonly removedTables: readonly string[];
  readonly changedTables: readonly TableDiff[];
  readonly addedDictionaries: readonly string[];
  readonly removedDictionaries: readonly string[];
  readonly changedDictionaries: readonly string[];
  readonly breaking: readonly string[];
  readonly hasDiff: boolean;
  readonly hasBreaking: boolean;
}

function stableJson(v: unknown): string {
  if (v === undefined || v === null) return "null";
  if (typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableJson(val)}`).join(",")}}`;
}

function hasEnumDtype(d: ChDtype): boolean {
  switch (d.kind) {
    case "enum":
      return true;
    case "nullable":
    case "lowCardinality":
    case "simpleAggregateFunction":
      return hasEnumDtype(d.inner);
    case "array":
      return hasEnumDtype(d.item);
    case "map":
      return hasEnumDtype(d.key) || hasEnumDtype(d.value);
    case "tuple":
      return d.elements.some((el) => hasEnumDtype(el.dtype));
    default:
      return false;
  }
}

/** True when `a` and `b` contain an `Enum8`/`Enum16` and differ solely by additive label additions (same width, all existing `(label, code)` pairs preserved; decision 0227). */
function isAdditiveEnumTypeChange(a: ChDtype, b: ChDtype): boolean {
  if (!hasEnumDtype(a)) return false;
  const check = (x: ChDtype, y: ChDtype): boolean => {
    if (x.kind !== y.kind) return false;
    switch (x.kind) {
      case "enum": {
        const ye = y as Extract<ChDtype, { readonly kind: "enum" }>;
        if (x.bits !== ye.bits || ye.members.length < x.members.length) return false;
        const toByLabel = new Map<string, number>();
        const toByCode = new Map<number, string>();
        for (const [label, code] of ye.members) {
          if (toByLabel.has(label) || toByCode.has(code)) return false;
          toByLabel.set(label, code);
          toByCode.set(code, label);
        }
        for (const [label, code] of x.members) {
          if (toByLabel.get(label) !== code || toByCode.get(code) !== label) return false;
        }
        return true;
      }
      case "nullable":
      case "lowCardinality":
        return check(x.inner, (y as typeof x).inner);
      case "simpleAggregateFunction": {
        const ys = y as Extract<ChDtype, { readonly kind: "simpleAggregateFunction" }>;
        return x.fn === ys.fn && check(x.inner, ys.inner);
      }
      case "array":
        return check(x.item, (y as typeof x).item);
      case "map": {
        const ym = y as Extract<ChDtype, { readonly kind: "map" }>;
        return check(x.key, ym.key) && check(x.value, ym.value);
      }
      case "tuple": {
        const yt = y as Extract<ChDtype, { readonly kind: "tuple" }>;
        if (x.elements.length !== yt.elements.length) return false;
        return x.elements.every((el, i) => el.name === yt.elements[i]!.name && check(el.dtype, yt.elements[i]!.dtype));
      }
      default:
        return stableJson(x) === stableJson(y);
    }
  };
  return check(a, b);
}

/** Pure structural, domain, role, overlay, and RMV diff between two `CatalogSnapshot` values (L10, decision 0176). */
export function diffCatalogs(a: CatalogSnapshot, b: CatalogSnapshot): CatalogDiff {
  const tablesA = new Map(a.tables.map((t) => [`${t.database}.${t.table}`, t]));
  const tablesB = new Map(b.tables.map((t) => [`${t.database}.${t.table}`, t]));

  const addedTables: string[] = [];
  const removedTables: string[] = [];
  const changedTables: TableDiff[] = [];
  const breaking: string[] = [];

  for (const key of [...tablesB.keys()].sort()) {
    if (!tablesA.has(key)) addedTables.push(key);
  }
  for (const key of [...tablesA.keys()].sort()) {
    if (!tablesB.has(key)) {
      removedTables.push(key);
      breaking.push(`Removed table ${key}`);
    }
  }

  for (const key of [...tablesA.keys()].sort()) {
    const ta = tablesA.get(key)!;
    const tb = tablesB.get(key);
    if (!tb) continue;

    const engineChanged = ta.engine !== tb.engine ? { from: ta.engine, to: tb.engine } : undefined;
    const sortingKeyChanged =
      stableJson(ta.sortingKey) !== stableJson(tb.sortingKey)
        ? { from: ta.sortingKey, to: tb.sortingKey }
        : undefined;
    const primaryKeyChanged =
      stableJson(ta.primaryKey ?? []) !== stableJson(tb.primaryKey ?? [])
        ? { from: ta.primaryKey, to: tb.primaryKey }
        : undefined;
    const fromPart = ta.partitionKey || undefined;
    const toPart = tb.partitionKey || undefined;
    const partitionKeyChanged =
      fromPart !== toPart
        ? { ...(fromPart !== undefined ? { from: fromPart } : {}), ...(toPart !== undefined ? { to: toPart } : {}) }
        : undefined;
    const fromSamp = ta.samplingKey || undefined;
    const toSamp = tb.samplingKey || undefined;
    const samplingKeyChanged =
      fromSamp !== toSamp
        ? { ...(fromSamp !== undefined ? { from: fromSamp } : {}), ...(toSamp !== undefined ? { to: toSamp } : {}) }
        : undefined;

    const colsA = new Map(ta.columns.map((c) => [c.name, c]));
    const colsB = new Map(tb.columns.map((c) => [c.name, c]));
    const addedColumns: { readonly name: string; readonly typeText: string }[] = [];
    const removedColumns: { readonly name: string; readonly typeText: string }[] = [];
    const changedColumns: ColumnDiff[] = [];

    for (const c of tb.columns) {
      if (!colsA.has(c.name)) addedColumns.push({ name: c.name, typeText: c.typeText });
    }
    for (const c of ta.columns) {
      if (!colsB.has(c.name)) {
        removedColumns.push({ name: c.name, typeText: c.typeText });
        breaking.push(`Removed column ${key}.${c.name} (${c.typeText})`);
      }
    }
    for (const ca of ta.columns) {
      const cb = colsB.get(ca.name);
      if (!cb) continue;
      const typeChanged = ca.typeText !== cb.typeText;
      const domainChanged = stableJson(ca.domain) !== stableJson(cb.domain);
      let breakingReason: string | undefined;
      if (typeChanged && !isAdditiveEnumTypeChange(ca.dtype, cb.dtype)) {
        breakingReason = `Type changed on ${key}.${ca.name}: ${ca.typeText} -> ${cb.typeText}`;
      }
      if (!breakingReason && domainChanged && ca.domain?.list?.standing === "closed") {
        const afterVals = new Set((cb.domain?.list?.values ?? []).map((v) => v.value));
        const dropped = ca.domain.list.values.filter((v) => !afterVals.has(v.value)).map((v) => v.value ?? "NULL");
        if (dropped.length) {
          breakingReason = `Closed domain values removed on ${key}.${ca.name}: ${dropped.join(", ")}`;
        }
      }
      if (typeChanged || domainChanged) {
        changedColumns.push({
          name: ca.name,
          fromType: ca.typeText,
          toType: cb.typeText,
          typeChanged,
          domainChanged,
          ...(breakingReason ? { breakingReason } : {}),
        });
        if (breakingReason) breaking.push(breakingReason);
      }
    }

    const projectionsChanged =
      stableJson(ta.projections ?? []) !== stableJson(tb.projections ?? [])
        ? { from: ta.projections ?? [], to: tb.projections ?? [] }
        : undefined;
    const skipIndexesChanged =
      stableJson(ta.skipIndexes ?? []) !== stableJson(tb.skipIndexes ?? [])
        ? { from: ta.skipIndexes ?? [], to: tb.skipIndexes ?? [] }
        : undefined;
    const constraintsChanged =
      stableJson(ta.constraints ?? []) !== stableJson(tb.constraints ?? [])
        ? { from: ta.constraints ?? [], to: tb.constraints ?? [] }
        : undefined;
    const rolesChanged =
      stableJson(ta.roles) !== stableJson(tb.roles)
        ? { from: ta.roles, to: tb.roles }
        : undefined;

    const measuresChanged = stableJson(ta.measures ?? []) !== stableJson(tb.measures ?? []);
    const dimensionsChanged = stableJson(ta.dimensions ?? []) !== stableJson(tb.dimensions ?? []);
    const relationsChanged = stableJson(ta.relations ?? []) !== stableJson(tb.relations ?? []);
    const uniqueChanged = stableJson(ta.unique ?? []) !== stableJson(tb.unique ?? []);
    const overlaysChanged =
      measuresChanged || dimensionsChanged || relationsChanged || uniqueChanged
        ? {
            ...(measuresChanged ? { measures: true as const } : {}),
            ...(dimensionsChanged ? { dimensions: true as const } : {}),
            ...(relationsChanged ? { relations: true as const } : {}),
            ...(uniqueChanged ? { unique: true as const } : {}),
          }
        : undefined;

    const viewDrift =
      ta.isView !== tb.isView ||
      ta.viewKind !== tb.viewKind ||
      stableJson(ta.viewMeta) !== stableJson(tb.viewMeta) ||
      stableJson(ta.rmvSourceView) !== stableJson(tb.rmvSourceView);
    const viewChanged = viewDrift
      ? {
          ...(ta.viewKind !== undefined ? { fromViewKind: ta.viewKind } : {}),
          ...(tb.viewKind !== undefined ? { toViewKind: tb.viewKind } : {}),
          ...(ta.rmvSourceView !== undefined ? { fromRmv: ta.rmvSourceView } : {}),
          ...(tb.rmvSourceView !== undefined ? { toRmv: tb.rmvSourceView } : {}),
        }
      : undefined;

    if (
      engineChanged ||
      sortingKeyChanged ||
      primaryKeyChanged ||
      partitionKeyChanged ||
      samplingKeyChanged ||
      addedColumns.length ||
      removedColumns.length ||
      changedColumns.length ||
      projectionsChanged ||
      skipIndexesChanged ||
      constraintsChanged ||
      rolesChanged ||
      overlaysChanged ||
      viewChanged
    ) {
      changedTables.push({
        table: key,
        ...(engineChanged ? { engineChanged } : {}),
        ...(sortingKeyChanged ? { sortingKeyChanged } : {}),
        ...(primaryKeyChanged ? { primaryKeyChanged } : {}),
        ...(partitionKeyChanged ? { partitionKeyChanged } : {}),
        ...(samplingKeyChanged ? { samplingKeyChanged } : {}),
        addedColumns,
        removedColumns,
        changedColumns,
        ...(projectionsChanged ? { projectionsChanged } : {}),
        ...(skipIndexesChanged ? { skipIndexesChanged } : {}),
        ...(constraintsChanged ? { constraintsChanged } : {}),
        ...(rolesChanged ? { rolesChanged } : {}),
        ...(overlaysChanged ? { overlaysChanged } : {}),
        ...(viewChanged ? { viewChanged } : {}),
      });
    }
  }

  const dictsA = new Map((a.dictionaries ?? []).map((d) => [`${d.database}.${d.name}`, d]));
  const dictsB = new Map((b.dictionaries ?? []).map((d) => [`${d.database}.${d.name}`, d]));
  const addedDictionaries: string[] = [];
  const removedDictionaries: string[] = [];
  const changedDictionaries: string[] = [];
  for (const key of [...dictsB.keys()].sort()) {
    if (!dictsA.has(key)) addedDictionaries.push(key);
  }
  for (const key of [...dictsA.keys()].sort()) {
    const da = dictsA.get(key)!;
    const db = dictsB.get(key);
    if (!db) {
      removedDictionaries.push(key);
      breaking.push(`Removed dictionary ${key}`);
    } else if (stableJson(da.keys) !== stableJson(db.keys) || stableJson(da.attributes) !== stableJson(db.attributes)) {
      changedDictionaries.push(key);
      breaking.push(`Changed dictionary ${key}`);
    }
  }

  const catalogVersionChanged = a.catalogVersion !== b.catalogVersion;
  const hasDiff =
    catalogVersionChanged ||
    addedTables.length > 0 ||
    removedTables.length > 0 ||
    changedTables.length > 0 ||
    addedDictionaries.length > 0 ||
    removedDictionaries.length > 0 ||
    changedDictionaries.length > 0;

  return Object.freeze({
    fromVersion: a.catalogVersion,
    toVersion: b.catalogVersion,
    catalogVersionChanged,
    addedTables: Object.freeze(addedTables),
    removedTables: Object.freeze(removedTables),
    changedTables: Object.freeze(changedTables),
    addedDictionaries: Object.freeze(addedDictionaries),
    removedDictionaries: Object.freeze(removedDictionaries),
    changedDictionaries: Object.freeze(changedDictionaries),
    breaking: Object.freeze(breaking),
    hasDiff,
    hasBreaking: breaking.length > 0,
  });
}

/** Human-readable summary of a `CatalogDiff` for `chdf diff` and `chdf pull --check`. */
export function formatCatalogDiff(diff: CatalogDiff): string {
  if (!diff.hasDiff) {
    return `No catalog drift (catalogVersion ${diff.fromVersion}).`;
  }
  const lines: string[] = [
    `Catalog diff: ${diff.fromVersion} -> ${diff.toVersion}${diff.hasBreaking ? ` (${diff.breaking.length} breaking)` : " (non-breaking)"}`,
  ];
  for (const t of diff.addedTables) lines.push(`  + table ${t}`);
  for (const t of diff.removedTables) lines.push(`  - table ${t} [BREAKING]`);
  for (const td of diff.changedTables) {
    lines.push(`  ~ table ${td.table}:`);
    if (td.engineChanged) lines.push(`      engine: ${td.engineChanged.from} -> ${td.engineChanged.to}`);
    if (td.sortingKeyChanged) lines.push(`      sortingKey: (${td.sortingKeyChanged.from.join(", ")}) -> (${td.sortingKeyChanged.to.join(", ")})`);
    if (td.primaryKeyChanged) lines.push(`      primaryKey: (${td.primaryKeyChanged.from.join(", ")}) -> (${td.primaryKeyChanged.to.join(", ")})`);
    if (td.partitionKeyChanged) lines.push(`      partitionKey: ${td.partitionKeyChanged.from ?? "(none)"} -> ${td.partitionKeyChanged.to ?? "(none)"}`);
    if (td.samplingKeyChanged) lines.push(`      samplingKey: ${td.samplingKeyChanged.from ?? "(none)"} -> ${td.samplingKeyChanged.to ?? "(none)"}`);
    for (const c of td.addedColumns) lines.push(`      + col ${c.name}: ${c.typeText}`);
    for (const c of td.removedColumns) lines.push(`      - col ${c.name}: ${c.typeText} [BREAKING]`);
    for (const c of td.changedColumns) {
      const tags: string[] = [];
      if (c.typeChanged) tags.push(`${c.fromType} -> ${c.toType}`);
      if (c.domainChanged) tags.push("domain changed");
      if (c.breakingReason) tags.push("[BREAKING]");
      lines.push(`      ~ col ${c.name}: ${tags.join(" ")}`);
    }
    if (td.projectionsChanged) lines.push(`      ~ projections changed (${td.projectionsChanged.from.length} -> ${td.projectionsChanged.to.length})`);
    if (td.skipIndexesChanged) lines.push(`      ~ skipIndexes changed (${td.skipIndexesChanged.from.length} -> ${td.skipIndexesChanged.to.length})`);
    if (td.constraintsChanged) lines.push(`      ~ constraints changed (${td.constraintsChanged.from.length} -> ${td.constraintsChanged.to.length})`);
    if (td.rolesChanged) lines.push(`      ~ roles changed`);
    if (td.overlaysChanged) {
      const parts = [
        td.overlaysChanged.measures ? "measures" : "",
        td.overlaysChanged.dimensions ? "dimensions" : "",
        td.overlaysChanged.relations ? "relations" : "",
        td.overlaysChanged.unique ? "unique" : "",
      ].filter(Boolean);
      lines.push(`      ~ overlays changed (${parts.join(", ")})`);
    }
    if (td.viewChanged) lines.push(`      ~ view/RMV metadata changed`);
  }
  for (const d of diff.addedDictionaries) lines.push(`  + dictionary ${d}`);
  for (const d of diff.removedDictionaries) lines.push(`  - dictionary ${d} [BREAKING]`);
  for (const d of diff.changedDictionaries) lines.push(`  ~ dictionary ${d} [BREAKING]`);
  return lines.join("\n");
}

// ---- Snapshot comparison, merging & offline DDL parsing (decision 0232) --------------------

/** True when two snapshots have identical canonical content ignoring `pulledAt` (L10). */
export function sameSnapshotContent(a: CatalogSnapshot, b: CatalogSnapshot): boolean {
  return stableJson({ ...a, pulledAt: "" }) === stableJson({ ...b, pulledAt: "" });
}

/**
 * Merge newly pulled tables, dictionaries, and observations into an existing `CatalogSnapshot`
 * without discarding unrelated databases/tables (decision 0232). Pure and deterministic (L10).
 */
export function mergeSnapshots(existing: CatalogSnapshot, incoming: CatalogSnapshot): CatalogSnapshot {
  const byTable = new Map<string, TableInfo>();
  for (const tb of existing.tables) byTable.set(`${tb.database}\0${tb.table}`, tb);
  for (const tb of incoming.tables) byTable.set(`${tb.database}\0${tb.table}`, tb);
  const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const tables = [...byTable.values()].sort((a, b) => cmpStr(a.database, b.database) || cmpStr(a.table, b.table));

  const byDict = new Map<string, DictionaryInfo>();
  for (const d of existing.dictionaries) byDict.set(`${d.database}\0${d.name}`, d);
  for (const d of incoming.dictionaries) byDict.set(`${d.database}\0${d.name}`, d);
  const dictionaries = [...byDict.values()].sort((a, b) => cmpStr(a.database, b.database) || cmpStr(a.name, b.name));

  const incomingObsKeys = new Set((incoming.observations ?? []).map((o) => `${o.database}\0${o.table}`));
  const mergedObs: Observations[] = [];
  for (const o of existing.observations ?? []) {
    if (!incomingObsKeys.has(`${o.database}\0${o.table}`)) mergedObs.push(o);
  }
  for (const o of incoming.observations ?? []) mergedObs.push(o);
  mergedObs.sort(
    (a, b) => cmpStr(a.database, b.database) || cmpStr(a.table, b.table) || cmpStr(a.column, b.column),
  );

  const functions = incoming.functions ?? existing.functions;
  return {
    snapshotVersion: "0.5",
    serverVersion: incoming.serverVersion,
    pulledAt: incoming.pulledAt,
    catalogVersion: versionOf(tables),
    tables,
    dictionaries,
    ...(functions ? { functions } : {}),
    ...(mergedObs.length ? { observations: mergedObs } : {}),
  };
}

export interface FromDdlOptions {
  /** Default database for unqualified table, view, and dictionary names (default `"default"`). */
  readonly database?: string;
  /** UTC ISO-8601 timestamp for `pulledAt` (default `"1970-01-01T00:00:00Z"`, pure L10). */
  readonly pulledAt?: string;
  /** Server version recorded in the snapshot (default `"offline-ddl"`). */
  readonly serverVersion?: string;
  /** Optional role annotations overlaid onto parsed tables. */
  readonly annotations?: readonly RoleOverlay[];
  /** Optional semantic overlays applied to parsed tables. */
  readonly semantics?: readonly TableSemanticsOverlay[];
}

const DDL_DEFAULT_PULLED_AT = "1970-01-01T00:00:00Z";
const DDL_TABLE_CLAUSES = new Set(["ENGINE", "PARTITION", "PRIMARY", "ORDER", "SAMPLE", "TTL", "SETTINGS", "COMMENT", "AS"]);
const DDL_COL_OPTIONS = new Set(["DEFAULT", "MATERIALIZED", "ALIAS", "EPHEMERAL", "COMMENT", "CODEC", "TTL", "AUTO_INCREMENT", "COMPRESSION"]);

function renderTokensSql(list: readonly Token[]): string {
  let out = "";
  for (let i = 0; i < list.length; i++) {
    const prev = list[i - 1];
    const tok = list[i]!;
    if (prev) {
      const noSpaceAfter = prev.kind === "punct" && (prev.text === "(" || prev.text === "[" || prev.text === "{" || prev.text === "." || prev.text === "::" || prev.text === "->" || prev.text === ":");
      const noSpaceBefore = tok.kind === "punct" && (tok.text === ")" || tok.text === "]" || tok.text === "}" || tok.text === "," || tok.text === ";" || tok.text === "." || tok.text === "::" || tok.text === ":");
      const callOpen = isPunct(tok, "(") && (prev.kind === "word" || prev.kind === "quoted") &&
        !["CHECK", "ASSUME", "CONSTRAINT", "INDEX", "PROJECTION", "KEY", "BY", "IN", "AND", "OR", "NOT", "AS", "ENGINE", "WHERE", "ON", "FROM", "JOIN", "VALUES", "SELECT", "USING", "OVER", "TABLE", "VIEW", "DICTIONARY", "CREATE", "ATTACH"].includes(prev.text.toUpperCase());
      const bracketOpen = isPunct(tok, "[") && (prev.kind === "word" || prev.kind === "quoted" || isPunct(prev, ")"));
      if (!noSpaceAfter && !noSpaceBefore && !callOpen && !bracketOpen) out += " ";
    }
    out += tok.text;
  }
  return out;
}

function normalizeDdlType(list: readonly Token[], source: string): string {
  if (!list.length) return "";
  let out = "";
  for (let i = 0; i < list.length; i++) {
    const prev = list[i - 1];
    const tok = list[i]!;
    if (prev) {
      if (isPunct(prev, "(") || isPunct(prev, "[") || isPunct(prev, ".") || (isPunct(prev, "-") && tok.kind === "number")) {
        // no space
      } else if (isPunct(tok, "(") || isPunct(tok, ")") || isPunct(tok, "[") || isPunct(tok, "]") || isPunct(tok, ",") || isPunct(tok, ".")) {
        // no space
      } else {
        out += " ";
      }
    }
    out += source.slice(tok.from, tok.to);
  }
  const sortEnums = (d: ChDtype): ChDtype => {
    switch (d.kind) {
      case "enum":
        return { ...d, members: [...d.members].sort((a, b) => a[1] - b[1]) };
      case "nullable":
      case "lowCardinality":
        return { ...d, inner: sortEnums(d.inner) };
      case "simpleAggregateFunction":
        return { ...d, inner: sortEnums(d.inner) };
      case "array":
        return { ...d, item: sortEnums(d.item) };
      case "map":
        return { ...d, key: sortEnums(d.key), value: sortEnums(d.value) };
      case "tuple":
        return { ...d, elements: d.elements.map((el) => ({ ...el, dtype: sortEnums(el.dtype) })) };
      default:
        return d;
    }
  };
  try {
    const parsed = typeFrom(tokens(out));
    if (parsed) {
      const canon = printed(sortEnums(parsed));
      try {
        return typeText(canon);
      } catch {
        return canon;
      }
    }
  } catch {
    // Fall back to formatted raw type text for types outside the core model (e.g. JSON(...), AggregateFunction(...)).
  }
  try {
    return typeText(out);
  } catch {
    return out;
  }
}

function stripOuterParens(list: readonly Token[]): readonly Token[] {
  let cur = list;
  while (cur.length >= 2 && isPunct(cur[0], "(") && closing(cur, 0) === cur.length - 1) {
    cur = cur.slice(1, cur.length - 1);
  }
  return cur;
}

function unwrapKeyTupleTokens(exprTokens: readonly Token[] | undefined): readonly Token[] {
  if (!exprTokens?.length) return [];
  let cur = stripOuterParens(exprTokens);
  while (
    cur.length >= 3 &&
    isWord(cur[0], "TUPLE") &&
    isPunct(cur[1], "(") &&
    closing(cur, 1) === cur.length - 1
  ) {
    cur = stripOuterParens(cur.slice(2, cur.length - 1));
  }
  return cur;
}

function collectKeyIdents(exprTokens: readonly Token[] | undefined, knownCols?: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  if (!exprTokens?.length) return out;
  scanKeyColumnTokens(
    exprTokens,
    (i, tok) => {
      let path = tok.value;
      out.add(path);
      for (
        let j = i + 1;
        isPunct(exprTokens[j], ".") && (exprTokens[j + 1]?.kind === "word" || exprTokens[j + 1]?.kind === "quoted");
        j += 2
      ) {
        path += `.${exprTokens[j + 1]!.value}`;
        out.add(path);
      }
    },
    knownCols,
  );
  return out;
}

function splitDdlStatements(list: readonly Token[]): Token[][] {
  const stmts: Token[][] = [];
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const tok = list[i]!;
    if (tok.kind === "punct" && OPEN[tok.text]) {
      i = closing(list, i);
      continue;
    }
    if (isPunct(tok, ";")) {
      if (i > start) stmts.push(list.slice(start, i));
      start = i + 1;
    }
  }
  if (start < list.length) stmts.push(list.slice(start));
  return stmts;
}

function readQualifiedName(list: readonly Token[], at: number, defaultDb: string): { readonly database: string; readonly name: string; readonly next: number } {
  const first = list[at];
  const offset = first?.from ?? 0;
  if (!isName(first)) fail("E-TYPE", `fromDdl() expected identifier at offset ${offset}.`);
  if (isPunct(list[at + 1], ".") && isName(list[at + 2])) {
    return { database: first.value, name: list[at + 2]!.value, next: at + 3 };
  }
  return { database: defaultDb, name: first.value, next: at + 1 };
}

/**
 * Parse ClickHouse DDL (`CREATE TABLE`, `CREATE [MATERIALIZED|LIVE|WINDOW] VIEW`, `CREATE DICTIONARY`,
 * `USE <db>`) into a validated `CatalogSnapshot` offline with zero network or clock I/O (L10, decision 0232).
 *
 * Defaults `pulledAt` to `"1970-01-01T00:00:00Z"` so repeated calls on the same DDL are deterministic.
 * `EPHEMERAL` columns are parsed without error and omitted from readable `TableInfo.columns`.
 * Views without an explicit column list are scanned for RMV cross-linking and otherwise omitted
 * from `snapshot.tables` (matching ClickHouse `system.columns` and decision 0033).
 */
export function fromDdl(ddlSql: string, options: FromDdlOptions = {}): CatalogSnapshot {
  if (typeof ddlSql !== "string") {
    fail("E-TYPE", "fromDdl() requires a DDL SQL string.");
  }
  let allTokens: Token[];
  try {
    allTokens = tokens(ddlSql, true);
  } catch (err) {
    fail("E-TYPE", `fromDdl() failed to tokenize DDL: ${err instanceof Error ? err.message : String(err)}.`);
  }
  let activeDb = options.database ?? "default";
  const tableRows: Row[] = [];
  const columnRows: Row[] = [];

  for (const stmt of splitDdlStatements(allTokens)) {
    if (!stmt.length) continue;
    try {
      for (let i = 0; i < stmt.length; i++) {
        if (stmt[i]!.kind === "punct" && OPEN[stmt[i]!.text]) i = closing(stmt, i);
      }
    } catch (err) {
      fail("E-TYPE", `fromDdl() unbalanced brackets in DDL: ${err instanceof Error ? err.message : String(err)}.`);
    }

    if (isWord(stmt[0], "USE")) {
      const target = stmt[1];
      if (!isName(target)) fail("E-TYPE", "fromDdl() USE requires a database name.");
      activeDb = target.value;
      continue;
    }
    if (isWord(stmt[0], "SET")) continue;
    if (!(isWord(stmt[0], "CREATE") || isWord(stmt[0], "ATTACH"))) continue;

    let cur = 1;
    if (isWord(stmt[cur], "OR") && isWord(stmt[cur + 1], "REPLACE")) cur += 2;
    if (isWord(stmt[cur], "TEMPORARY")) cur++;

    if (isWord(stmt[cur], "DATABASE")) continue;

    if (isWord(stmt[cur], "DICTIONARY")) {
      cur++;
      if (isWord(stmt[cur], "IF") && isWord(stmt[cur + 1], "NOT") && isWord(stmt[cur + 2], "EXISTS")) cur += 3;
      const ident = readQualifiedName(stmt, cur, activeDb);
      cur = ident.next;
      if (isWord(stmt[cur], "UUID") && stmt[cur + 1]?.kind === "string") cur += 2;
      if (isWord(stmt[cur], "ON") && isWord(stmt[cur + 1], "CLUSTER")) {
        cur += 2;
        if (stmt[cur] && (isName(stmt[cur]) || stmt[cur]!.kind === "string")) cur++;
      }
      let comment = "";
      for (let k = cur; k < stmt.length; k = after(stmt, k)) {
        if (isWord(stmt[k], "COMMENT") && stmt[k + 1]?.kind === "string") {
          comment = stmt[k + 1]!.value;
        }
      }
      const normDef = `CREATE DICTIONARY ${quoteName(ident.database)}.${quoteName(ident.name)} ${renderTokensSql(stmt.slice(cur))}`;
      tableRows.push({
        database: ident.database,
        name: ident.name,
        engine: "Dictionary",
        comment,
        sorting_key: "",
        primary_key: "",
        partition_key: "",
        sampling_key: "",
        definition: normDef,
      });
      continue;
    }

    let isMatView = false;
    let isLiveView = false;
    let isWindowView = false;
    let isPlainView = false;
    if (isWord(stmt[cur], "MATERIALIZED") && isWord(stmt[cur + 1], "VIEW")) {
      isMatView = true;
      cur += 2;
    } else if (isWord(stmt[cur], "LIVE") && isWord(stmt[cur + 1], "VIEW")) {
      isLiveView = true;
      cur += 2;
    } else if (isWord(stmt[cur], "WINDOW") && isWord(stmt[cur + 1], "VIEW")) {
      isWindowView = true;
      cur += 2;
    } else if (isWord(stmt[cur], "VIEW")) {
      isPlainView = true;
      cur++;
    } else if (isWord(stmt[cur], "TABLE")) {
      cur++;
    } else {
      continue;
    }

    const isView = isMatView || isLiveView || isWindowView || isPlainView;
    if (isWord(stmt[cur], "IF") && isWord(stmt[cur + 1], "NOT") && isWord(stmt[cur + 2], "EXISTS")) cur += 3;
    const ident = readQualifiedName(stmt, cur, activeDb);
    cur = ident.next;
    if (isWord(stmt[cur], "UUID") && stmt[cur + 1]?.kind === "string") cur += 2;
    if (isWord(stmt[cur], "ON") && isWord(stmt[cur + 1], "CLUSTER")) {
      cur += 2;
      if (stmt[cur] && (isName(stmt[cur]) || stmt[cur]!.kind === "string")) cur++;
    }

    const bodyStart = cur;
    let open = -1;
    let close = -1;
    if (isPunct(stmt[cur], "(")) {
      open = cur;
      close = closing(stmt, open);
      cur = close + 1;
    }

    // Parse table-level clauses after column list.
    let engine = isMatView ? "MaterializedView" : isLiveView ? "LiveView" : isWindowView ? "WindowView" : isPlainView ? "View" : "";
    let partitionExprTokens: Token[] | undefined;
    let primaryExprTokens: Token[] | undefined;
    let orderExprTokens: Token[] | undefined;
    let sampleExprTokens: Token[] | undefined;
    let tableComment = "";

    const readClauseExpr = (from: number): { readonly expr: Token[]; readonly next: number } => {
      let end = from;
      while (end < stmt.length) {
        const t = stmt[end]!;
        if (t.kind === "word" && DDL_TABLE_CLAUSES.has(t.text.toUpperCase())) break;
        end = after(stmt, end);
      }
      return { expr: stmt.slice(from, end), next: end };
    };

    for (let k = cur; k < stmt.length; ) {
      const tok = stmt[k]!;
      if (isWord(tok, "ENGINE")) {
        k++;
        if (isPunct(stmt[k], "=")) k++;
        const engTok = stmt[k];
        if (engTok?.kind === "word") {
          engine = engTok.text;
          k++;
          if (isPunct(stmt[k], "(")) k = closing(stmt, k) + 1;
        }
        continue;
      }
      if (isWord(tok, "PARTITION") && isWord(stmt[k + 1], "BY")) {
        const res = readClauseExpr(k + 2);
        partitionExprTokens = res.expr;
        k = res.next;
        continue;
      }
      if (isWord(tok, "PRIMARY") && isWord(stmt[k + 1], "KEY")) {
        const res = readClauseExpr(k + 2);
        primaryExprTokens = res.expr;
        k = res.next;
        continue;
      }
      if (isWord(tok, "ORDER") && isWord(stmt[k + 1], "BY")) {
        const res = readClauseExpr(k + 2);
        orderExprTokens = res.expr;
        k = res.next;
        continue;
      }
      if (isWord(tok, "SAMPLE") && isWord(stmt[k + 1], "BY")) {
        const res = readClauseExpr(k + 2);
        sampleExprTokens = res.expr;
        k = res.next;
        continue;
      }
      if (isWord(tok, "COMMENT") && stmt[k + 1]?.kind === "string") {
        tableComment = stmt[k + 1]!.value;
        k += 2;
        continue;
      }
      if (isWord(tok, "AS") && isView) {
        break;
      }
      k = after(stmt, k);
    }

    const headerKind = isMatView ? "MATERIALIZED VIEW" : isLiveView ? "LIVE VIEW" : isWindowView ? "WINDOW VIEW" : isPlainView ? "VIEW" : "TABLE";
    const normDef = `CREATE ${headerKind} ${quoteName(ident.database)}.${quoteName(ident.name)} ${renderTokensSql(stmt.slice(bodyStart))}`;
    if (isPlainView) {
      const vm = parseViewMeta(ident.database, normDef, "View");
      if (vm?.parameters?.length) engine = "ParameterizedView";
    }
    if (!engine) engine = "MergeTree";

    const cleanKeyText = (exprTokens: readonly Token[] | undefined): string => {
      const inner = unwrapKeyTupleTokens(exprTokens);
      return inner.length ? renderTokensSql(inner) : "";
    };

    const parsedCols: { readonly name: string; readonly ordinal: number; readonly type: string; readonly comment: string; readonly defaultKind: string }[] = [];
    if (open >= 0) {
      let ordinal = 1;
      for (const element of parts(stmt, open + 1, close)) {
        if (!element.length) continue;
        if (isWord(element[0], "CONSTRAINT") || isWord(element[0], "INDEX") || isWord(element[0], "PROJECTION")) {
          continue;
        }
        if (isWord(element[0], "PRIMARY") && isWord(element[1], "KEY")) {
          if (!primaryExprTokens) primaryExprTokens = element.slice(2);
          continue;
        }
        const colNameTok = element[0];
        const typeHead = element[1];
        if (!isName(colNameTok)) {
          fail("E-TYPE", `fromDdl() expected column name in ${ident.database}.${ident.name}.`);
        }
        if (!typeHead || typeHead.kind !== "word") {
          fail("E-TYPE", `fromDdl() column ${JSON.stringify(colNameTok.value)} in ${ident.database}.${ident.name} is missing a type.`);
        }
        const typeEnd = isPunct(element[2], "(") ? closing(element, 2) + 1 : 2;
        const typeStr = normalizeDdlType(element.slice(1, typeEnd), ddlSql);

        let defaultKind = "";
        let colComment = "";
        let isEphemeral = false;
        for (let m = typeEnd; m < element.length; ) {
          const opt = element[m]!;
          if (isWord(opt, "DEFAULT")) {
            defaultKind = "DEFAULT";
            m++;
            while (m < element.length && !(element[m]!.kind === "word" && DDL_COL_OPTIONS.has(element[m]!.text.toUpperCase()))) {
              m = after(element, m);
            }
          } else if (isWord(opt, "MATERIALIZED")) {
            defaultKind = "MATERIALIZED";
            m++;
            while (m < element.length && !(element[m]!.kind === "word" && DDL_COL_OPTIONS.has(element[m]!.text.toUpperCase()))) {
              m = after(element, m);
            }
          } else if (isWord(opt, "ALIAS")) {
            defaultKind = "ALIAS";
            m++;
            while (m < element.length && !(element[m]!.kind === "word" && DDL_COL_OPTIONS.has(element[m]!.text.toUpperCase()))) {
              m = after(element, m);
            }
          } else if (isWord(opt, "EPHEMERAL")) {
            isEphemeral = true;
            m++;
            while (m < element.length && !(element[m]!.kind === "word" && DDL_COL_OPTIONS.has(element[m]!.text.toUpperCase()))) {
              m = after(element, m);
            }
          } else if (isWord(opt, "COMMENT") && element[m + 1]?.kind === "string") {
            colComment = element[m + 1]!.value;
            m += 2;
          } else {
            m = after(element, m);
          }
        }
        if (isEphemeral) continue;
        parsedCols.push({ name: colNameTok.value, ordinal: ordinal++, type: typeStr, comment: colComment, defaultKind });
      }
    }

    const knownColSet = new Set(parsedCols.map((c) => c.name));
    const sortingKeyText = cleanKeyText(orderExprTokens);
    const primaryKeyText = primaryExprTokens ? cleanKeyText(primaryExprTokens) : sortingKeyText;
    const partitionKeyText = partitionExprTokens ? renderTokensSql(partitionExprTokens) : "";
    const samplingKeyText = sampleExprTokens ? renderTokensSql(sampleExprTokens) : "";

    const sortingSet = collectKeyIdents(unwrapKeyTupleTokens(orderExprTokens), knownColSet);
    const primarySet = primaryExprTokens ? collectKeyIdents(unwrapKeyTupleTokens(primaryExprTokens), knownColSet) : sortingSet;
    const partitionSet = collectKeyIdents(partitionExprTokens, knownColSet);
    const samplingSet = collectKeyIdents(sampleExprTokens, knownColSet);

    for (const col of parsedCols) {
      columnRows.push({
        database: ident.database,
        table: ident.name,
        name: col.name,
        ordinal: String(col.ordinal),
        type: col.type,
        comment: col.comment,
        default_kind: col.defaultKind,
        sorting: sortingSet.has(col.name) ? "1" : "0",
        primary: primarySet.has(col.name) ? "1" : "0",
        partition: partitionSet.has(col.name) ? "1" : "0",
        sampling: samplingSet.has(col.name) ? "1" : "0",
      });
    }

    tableRows.push({
      database: ident.database,
      name: ident.name,
      engine,
      comment: tableComment,
      sorting_key: sortingKeyText,
      primary_key: primaryKeyText,
      partition_key: partitionKeyText,
      sampling_key: samplingKeyText,
      definition: normDef,
    });
  }

  return snapshotOf({
    serverVersion: options.serverVersion ?? "offline-ddl",
    pulledAt: options.pulledAt ?? DDL_DEFAULT_PULLED_AT,
    tables: tableRows,
    columns: columnRows,
    ...(options.annotations ? { annotations: options.annotations } : {}),
    ...(options.semantics ? { semantics: options.semantics } : {}),
    stats: false,
  });
}
