// Kysely-style Connection plugins (`conn.withPlugin(plugin)`), built-in `camelCasePlugin()` and `tenantRlsPlugin()` (ADR 0250, 0262).
// Pure for sync hooks (L10), L8-parameterized RLS injection, zero runtime dependencies, tree-shakeable.

import type {
  AnyFrame,
  AnyTable,
  CamelCasePluginOptions,
  CatalogSnapshot,
  ConnectionPlugin,
  InsertOptions,
  PluginContext,
  TenantRlsPluginOptions,
} from "../spec/contracts.ts";
import { fail } from "./errors.ts";
import type { ColumnDomainProof, Proof } from "./evidence.ts";
import type { Node, Scope, SortKey } from "./expr.ts";
import { getExternalTableNode, sourceKey } from "./sql.ts";
import type { Named, PlanNode } from "./plan.ts";
import { RENAME_COLUMNS, TableImpl, type ColumnInit } from "./result.ts";
import { step, type Facts } from "./roles.ts";
import { registerTableSemantics, tableSemantics } from "./semantics.ts";

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RLS_PARAM_PREFIX = "_chdf_rls_";

/** @internal Metadata attached to `tenantRlsPlugin()` instances for `connect.ts` insert ordering and `exec()`/`loadTable()` guards. */
export interface TenantRlsPluginConfig {
  readonly column: string;
  readonly value: unknown;
  readonly allowRawQuery: boolean;
  readonly isExempt: (database: string, table: string) => boolean;
}

const RLS_PLUGIN_CONFIGS = /* @__PURE__ */ new WeakMap<object, TenantRlsPluginConfig>();

/** @internal Read `tenantRlsPlugin` metadata if `plugin` was created by `tenantRlsPlugin()`. */
export function getTenantRlsPluginConfig(plugin: ConnectionPlugin): TenantRlsPluginConfig | undefined {
  return RLS_PLUGIN_CONFIGS.get(plugin);
}

function assertNever(x: never, what: string): never {
  return fail("E-INTERNAL", `Unhandled ${what} variant: ${JSON.stringify(x)}.`);
}

/** Convert a `snake_case` SQL identifier to `camelCase`, preserving leading/trailing underscores. */
export function snakeToCamel(name: string): string {
  const lead = /^_+/.exec(name)?.[0] ?? "";
  const trail = name.length > lead.length ? /_+$/.exec(name.slice(lead.length))?.[0] ?? "" : "";
  const core = name.slice(lead.length, name.length - trail.length);
  if (!core.includes("_")) return name;
  return `${lead}${core.replace(/_+([A-Za-z0-9])/g, (_, ch: string) => ch.toUpperCase())}${trail}`;
}

/** Convert a `camelCase` TypeScript identifier to `snake_case`, preserving leading/trailing underscores. */
export function camelToSnake(name: string): string {
  const lead = /^_+/.exec(name)?.[0] ?? "";
  const trail = name.length > lead.length ? /_+$/.exec(name.slice(lead.length))?.[0] ?? "" : "";
  const core = name.slice(lead.length, name.length - trail.length);
  if (!/[A-Z]/.test(core)) return name;
  const snaked = core
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
  return `${lead}${snaked}${trail}`;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const p: unknown = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

const DUMMY_SCAN: PlanNode = /* @__PURE__ */ Object.freeze({ kind: "scan" as const, database: "", table: "", final: false });

function remapRenamedTableSemantics(
  srcTable: object,
  dstTable: object,
  pairs: readonly (readonly [string, string])[],
): void {
  const sem = tableSemantics(srcTable) as { readonly facts: Facts; readonly proof: Proof } | undefined;
  if (!sem) return;
  const renameNode: PlanNode = Object.freeze({ kind: "rename" as const, source: DUMMY_SCAN, pairs: Object.freeze(pairs) });
  const nextFacts = step(renameNode, [sem.facts]);
  const to = new Map(pairs);
  const mapCol = (c: string): string => to.get(c) ?? c;
  const nextUnique = Object.freeze(
    sem.proof.unique.map((u) => Object.freeze({ ...u, keys: Object.freeze(u.keys.map(mapCol)) })),
  );
  const nextOrderCols = sem.proof.orderCols ? Object.freeze(sem.proof.orderCols.map(mapCol)) : undefined;
  let nextDomainProofs: ReadonlyMap<string, ColumnDomainProof> | undefined;
  if (sem.proof.domainProofs?.size) {
    const m = new Map<string, ColumnDomainProof>();
    for (const [col, dp] of sem.proof.domainProofs) m.set(mapCol(col), dp);
    nextDomainProofs = m;
  }
  const nextProof: Proof = Object.freeze({
    ...sem.proof,
    unique: nextUnique,
    ...(nextOrderCols !== undefined ? { orderCols: nextOrderCols } : {}),
    ...(nextDomainProofs !== undefined ? { domainProofs: nextDomainProofs } : {}),
  });
  registerTableSemantics(dstTable, { facts: nextFacts, proof: nextProof });
}

/**
 * Built-in Kysely-style `camelCasePlugin()` translating `snake_case` SQL column names to
 * `camelCase` result keys (zero-copy `TableImpl` rename wrapper preserving bytes, roles, and cursor keys)
 * and `camelCase` insert inputs back to `snake_case` column names before validation (ADR 0250, 0262).
 */
export function camelCasePlugin(options?: CamelCasePluginOptions): ConnectionPlugin {
  if (options !== undefined && !isPlainObj(options)) {
    fail("E-TYPE", "camelCasePlugin() options must be a plain object.");
  }
  const toResult = options?.toResult ?? snakeToCamel;
  const toInput = options?.toInput ?? camelToSnake;
  if (typeof toResult !== "function" || typeof toInput !== "function") {
    fail("E-TYPE", "camelCasePlugin({ toResult, toInput }) must be functions.");
  }

  return Object.freeze({
    name: "camelCase",
    transformResult(table: AnyTable): AnyTable {
      const cols = table.columns;
      let changed = false;
      const seen = new Set<string>();
      const pairs: (readonly [string, string])[] = [];
      const mappedNames = cols.map((c) => {
        const next = toResult(c.name);
        if (next !== c.name) {
          changed = true;
          pairs.push(Object.freeze([c.name, next] as const));
        }
        if (seen.has(next)) {
          fail("E-DUPCOL", `camelCasePlugin() maps multiple columns to ${JSON.stringify(next)}.`);
        }
        seen.add(next);
        return next;
      });
      if (!changed) return table;
      let renamed: AnyTable;
      if (RENAME_COLUMNS in (table as unknown as Record<symbol, unknown>)) {
        renamed = (table as unknown as TableImpl)[RENAME_COLUMNS](mappedNames) as unknown as AnyTable;
      } else {
        const inits: ColumnInit[] = cols.map((c, i) => {
          const handle = table.col(c.name as never);
          return {
            info: Object.freeze({ name: mappedNames[i]!, typeText: c.typeText, dtype: c.dtype }),
            length: handle.length,
            nullCount: handle.nullCount,
            storage: handle.storage,
            ...(handle.validity ? { validity: handle.validity } : {}),
            readValue: (r: number) => handle.get(r),
          };
        });
        renamed = new TableImpl(table.numRows, inits, table.meta) as unknown as AnyTable;
      }
      remapRenamedTableSemantics(table as unknown as object, renamed as unknown as object, pairs);
      return renamed;
    },
    transformInsert(_target: string, rows: readonly Record<string, unknown>[], opts: InsertOptions) {
      const aliasMap: Record<string, string> = Object.create(null);
      if (opts.aliases) {
        for (const [k, v] of Object.entries(opts.aliases)) aliasMap[k] = v;
      }
      const nextRows = rows.map((row) => {
        if (!isPlainObj(row)) return row;
        const out: Record<string, unknown> = Object.create(null);
        for (const [k, v] of Object.entries(row)) {
          const mapped = Object.hasOwn(aliasMap, k) ? aliasMap[k]! : toInput(k);
          if (Object.hasOwn(out, mapped)) {
            fail("E-DUPCOL", `camelCasePlugin() maps multiple input keys to column ${JSON.stringify(mapped)} (collision at ${JSON.stringify(k)}).`);
          }
          out[mapped] = v;
        }
        return out;
      });
      let nextCols: string[] | undefined;
      if (opts.columns) {
        const seenCols = new Set<string>();
        nextCols = opts.columns.map((c) => {
          const mapped = Object.hasOwn(aliasMap, c) ? aliasMap[c]! : toInput(c);
          if (seenCols.has(mapped)) {
            fail("E-DUPCOL", `camelCasePlugin() maps multiple insert({ columns }) entries to ${JSON.stringify(mapped)} (collision at ${JSON.stringify(c)}).`);
          }
          seenCols.add(mapped);
          return mapped;
        });
      }
      // Consumed aliases have already been applied to every row key and explicit column; strip them to avoid double-application.
      const { aliases: _consumedAliases, ...restOpts } = opts;
      return {
        rows: nextRows,
        options: {
          ...restOpts,
          ...(nextCols ? { columns: nextCols } : {}),
        },
      };
    },
  });
}

export function isSameTenantValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((typeof a === "bigint" || typeof a === "number") && (typeof b === "bigint" || typeof b === "number")) {
    try {
      return BigInt(a) === BigInt(b);
    } catch {
      return false;
    }
  }
  return false;
}

function findTableCols(
  snapshot: CatalogSnapshot,
  sources: ReadonlyMap<string, readonly { readonly name: string }[]> | undefined,
  database: string,
  table: string,
): readonly string[] | undefined {
  const srcCols = sources?.get(sourceKey(database, table)) ?? sources?.get(`${database}\0${table}`);
  if (srcCols && srcCols.length > 0) return srcCols.map((c) => c.name);
  const tb = snapshot.tables.find((t) => t.database === database && t.table === table);
  return tb ? tb.columns.map((c) => c.name) : undefined;
}

function isRlsFilterNode(node: PlanNode, column: string, paramName: string): boolean {
  if (node.kind !== "filter" || node.predicates.length !== 1) return false;
  const p = node.predicates[0]!;
  return (
    p.kind === "bin" &&
    p.op === "EQ" &&
    p.lhs.kind === "col" &&
    p.lhs.name === column &&
    p.rhs.kind === "param" &&
    p.rhs.name === paramName
  );
}

function mapNodes(
  list: readonly Node[],
  fn: (n: Node) => Node,
): readonly Node[] {
  let changed = false;
  const out = list.map((n) => {
    const next = fn(n);
    if (next !== n) changed = true;
    return next;
  });
  return changed ? Object.freeze(out) : list;
}

function mapSortKeys(
  keys: readonly SortKey[],
  fn: (n: Node) => Node,
): readonly SortKey[] {
  let changed = false;
  const out = keys.map((k) => {
    const expr = fn(k.expr);
    if (expr === k.expr) return k;
    changed = true;
    return Object.freeze({ ...k, expr });
  });
  return changed ? Object.freeze(out) : keys;
}

function mapNamed(
  items: readonly Named[],
  fn: (n: Node) => Node,
): readonly Named[] {
  let changed = false;
  const out = items.map((entry) => {
    const next = fn(entry[1]);
    if (next === entry[1]) return entry;
    changed = true;
    return Object.freeze([entry[0], next] as const);
  });
  return changed ? Object.freeze(out) : items;
}

function mapRawParts(
  parts: readonly (string | Node)[],
  fn: (n: Node) => Node,
): readonly (string | Node)[] {
  let changed = false;
  const out = parts.map((p) => {
    if (typeof p === "string") return p;
    const next = fn(p);
    if (next !== p) changed = true;
    return next;
  });
  return changed ? Object.freeze(out) : parts;
}

function mapWindowScope(scope: Scope, fn: (n: Node) => Node): Scope {
  const by = mapNodes(scope.by, fn);
  switch (scope.kind) {
    case "over":
      return by === scope.by ? scope : Object.freeze({ ...scope, by });
    case "cum": {
      const orderBy = mapSortKeys(scope.orderBy, fn);
      return by === scope.by && orderBy === scope.orderBy ? scope : Object.freeze({ ...scope, by, orderBy });
    }
    case "roll": {
      const frame =
        scope.frame.kind === "time"
          ? (() => {
              const on = fn(scope.frame.on);
              return on === scope.frame.on ? scope.frame : Object.freeze({ ...scope.frame, on });
            })()
          : (() => {
              const orderBy = mapSortKeys(scope.frame.orderBy, fn);
              return orderBy === scope.frame.orderBy ? scope.frame : Object.freeze({ ...scope.frame, orderBy });
            })();
      return by === scope.by && frame === scope.frame ? scope : Object.freeze({ ...scope, by, frame });
    }
    default:
      return assertNever(scope, "window Scope");
  }
}

function rewriteExprSubqueries(
  node: Node,
  rewritePlan: (p: PlanNode) => PlanNode,
  allowRawQuery: boolean,
): Node {
  const rec = (n: Node): Node => rewriteExprSubqueries(n, rewritePlan, allowRawQuery);
  switch (node.kind) {
    case "col":
    case "param":
    case "lit":
    case "relativeTime":
    case "var":
      return node;
    case "subquery": {
      const next = rewritePlan(node.plan);
      return next === node.plan ? node : Object.freeze({ ...node, plan: next });
    }
    case "inSubquery": {
      const arg = rec(node.arg);
      const next = rewritePlan(node.plan);
      return arg === node.arg && next === node.plan ? node : Object.freeze({ ...node, arg, plan: next });
    }
    case "unary":
    case "cast":
    case "as": {
      const arg = rec(node.arg);
      return arg === node.arg ? node : Object.freeze({ ...node, arg });
    }
    case "bin": {
      const lhs = rec(node.lhs);
      const rhs = rec(node.rhs);
      return lhs === node.lhs && rhs === node.rhs ? node : Object.freeze({ ...node, lhs, rhs });
    }
    case "decimalDiv": {
      const num = rec(node.num);
      const den = rec(node.den);
      return num === node.num && den === node.den ? node : Object.freeze({ ...node, num, den });
    }
    case "case": {
      let changed = false;
      const branches = node.branches.map(([w, th]) => {
        const nw = rec(w);
        const nt = rec(th);
        if (nw !== w || nt !== th) changed = true;
        return Object.freeze([nw, nt] as const);
      });
      const otherwise = node.otherwise ? rec(node.otherwise) : null;
      if (otherwise !== node.otherwise) changed = true;
      return changed ? Object.freeze({ ...node, branches: Object.freeze(branches), otherwise }) : node;
    }
    case "in": {
      const arg = rec(node.arg);
      const values = mapNodes(node.values, rec);
      return arg === node.arg && values === node.values ? node : Object.freeze({ ...node, arg, values });
    }
    case "at": {
      const base = rec(node.base);
      const key = rec(node.key);
      return base === node.base && key === node.key ? node : Object.freeze({ ...node, base, key });
    }
    case "builtin":
    case "geo": {
      const args = mapNodes(node.args, rec);
      return args === node.args ? node : Object.freeze({ ...node, args });
    }
    case "dictGet": {
      const keys = mapNodes(node.keys, rec);
      const def = node.default ? rec(node.default) : undefined;
      return keys === node.keys && def === node.default
        ? node
        : Object.freeze({ ...node, keys, ...(def !== undefined ? { default: def } : {}) });
    }
    case "call":
    case "aggCall": {
      const params = mapNodes(node.params, rec);
      const args = mapNodes(node.args, rec);
      return params === node.params && args === node.args ? node : Object.freeze({ ...node, params, args });
    }
    case "agg": {
      const args = mapNodes(node.args, rec);
      const where = node.where ? rec(node.where) : null;
      const orderBy = node.options.orderBy ? mapSortKeys(node.options.orderBy, rec) : undefined;
      const options = orderBy === node.options.orderBy ? node.options : Object.freeze({ ...node.options, orderBy });
      return args === node.args && where === node.where && options === node.options
        ? node
        : Object.freeze({ ...node, args, where, options });
    }
    case "window": {
      const body = rec(node.body);
      const scope = mapWindowScope(node.scope, rec);
      return body === node.body && scope === node.scope ? node : Object.freeze({ ...node, body, scope });
    }
    case "shift": {
      const arg = rec(node.arg);
      const by = mapNodes(node.by, rec);
      const orderBy = mapSortKeys(node.orderBy, rec);
      return arg === node.arg && by === node.by && orderBy === node.orderBy
        ? node
        : Object.freeze({ ...node, arg, by, orderBy });
    }
    case "lambda": {
      const body = rec(node.body);
      return body === node.body ? node : Object.freeze({ ...node, body });
    }
    case "raw": {
      if (!allowRawQuery) {
        return fail("E-ROLE", "tenantRlsPlugin refuses unanalyzable raw SQL expressions under mandatory tenant isolation.", {
          suggestion: "Use typed expression builders instead of sql`...`, or pass { allowRawQuery: true } only for trusted queries.",
        });
      }
      const parts = mapRawParts(node.parts, rec);
      return parts === node.parts ? node : Object.freeze({ ...node, parts });
    }
    default:
      return assertNever(node, "ExprNode");
  }
}

/**
 * Built-in Kysely-style `tenantRlsPlugin({ column, value, exemptTables?, allowRawQuery? })` enforcing
 * an L8-parameterized tenant predicate on every leaf `scan` and `view` node (including inside joins,
 * unions, subqueries, window scopes, and pre-`.select()` pipelines). Refuses tables/views lacking `column`
 * unless exempted (exempting verified client `externalTable()`/`joinLocal()` inputs), refuses raw SQL
 * queries/expressions unless `allowRawQuery: true`, and refuses bypass/override attempts (ADR 0250, 0262).
 */
export function tenantRlsPlugin(options: TenantRlsPluginOptions): ConnectionPlugin {
  if (!isPlainObj(options)) fail("E-TYPE", "tenantRlsPlugin() requires an options object { column, value }.");
  const column = options.column;
  if (typeof column !== "string" || !IDENT_RE.test(column)) {
    fail("E-NAME", `tenantRlsPlugin({ column }) must be a valid column identifier, got ${JSON.stringify(column)}.`);
  }
  if (!Object.hasOwn(options, "value") || options.value === undefined || options.value === null) {
    fail("E-TYPE", "tenantRlsPlugin({ value }) requires a non-null tenant value.");
  }
  const tenantValue = options.value;
  const rlsParam = `${RLS_PARAM_PREFIX}${column}`;
  const exempt = new Set<string>(options.exemptTables ?? []);
  const allowRawQuery = options.allowRawQuery === true;

  const isExempt = (database: string, table: string): boolean =>
    exempt.has(`${database}.${table}`) || exempt.has(table);

  const plugin: ConnectionPlugin = Object.freeze({
    name: `tenantRls:${column}`,
    transformFrame(frame: AnyFrame, ctx: PluginContext): AnyFrame {
      const f = frame as unknown as {
        readonly node: PlanNode;
        bind(params: Readonly<Record<string, unknown>>): AnyFrame;
      };
      const internals = ctx as PluginContext & {
        readonly sources?: ReadonlyMap<string, readonly { readonly name: string }[]>;
        readonly bindings?: ReadonlyMap<string, unknown>;
        readonly rebuildWithPlan?: (plan: PlanNode, extraBindings: Readonly<Record<string, unknown>>) => AnyFrame;
      };

      // Refuse any user attempt to override or shadow the reserved RLS parameter.
      if (internals.bindings) {
        for (const [k, v] of internals.bindings) {
          if (k === rlsParam && !isSameTenantValue(v, tenantValue)) {
            fail("E-PARAM", `Cannot override mandatory tenant RLS parameter ${JSON.stringify(rlsParam)} (potential bypass).`);
          }
        }
      }

      const rlsPredicate: Node = Object.freeze({
        kind: "bin",
        op: "EQ",
        lhs: Object.freeze({ kind: "col", name: column }),
        rhs: Object.freeze({ kind: "param", name: rlsParam }),
      });

      let applied = false;
      const rewriteExpr = (n: Node): Node => rewriteExprSubqueries(n, rewritePlan, allowRawQuery);

      const rewritePlan = (node: PlanNode): PlanNode => {
        if (
          node.kind === "filter" &&
          isRlsFilterNode(node, column, rlsParam) &&
          (node.source.kind === "scan" || node.source.kind === "view")
        ) {
          applied = true;
          if (node.source.kind === "view") {
            const args = mapNamed(node.source.args, rewriteExpr);
            if (args !== node.source.args) {
              return Object.freeze({ ...node, source: Object.freeze({ ...node.source, args }) });
            }
          }
          return node;
        }
        switch (node.kind) {
          case "scan": {
            // Verified client-supplied externalTable() / joinLocal() scans are in-memory caller data, not server tables.
            if (getExternalTableNode(node) !== undefined) return node;
            if (isExempt(node.database, node.table)) return node;
            const cols = findTableCols(ctx.snapshot, internals.sources, node.database, node.table);
            if (!cols || !cols.includes(column)) {
              fail("E-ROLE", `tenantRlsPlugin: table ${node.database}.${node.table} lacks tenant column ${JSON.stringify(column)}.`, {
                suggestion: `Add column ${JSON.stringify(column)} or explicitly list ${JSON.stringify(`${node.database}.${node.table}`)} in exemptTables.`,
              });
            }
            applied = true;
            return Object.freeze({
              kind: "filter",
              predicates: Object.freeze([rlsPredicate]),
              source: node,
            }) as PlanNode;
          }
          case "view": {
            const args = mapNamed(node.args, rewriteExpr);
            const nextView = args === node.args ? node : Object.freeze({ ...node, args });
            if (isExempt(node.database, node.name)) return nextView;
            const cols = findTableCols(ctx.snapshot, internals.sources, node.database, node.name);
            if (!cols || !cols.includes(column)) {
              fail("E-ROLE", `tenantRlsPlugin: view ${node.database}.${node.name} lacks tenant column ${JSON.stringify(column)}.`, {
                suggestion: `Expose column ${JSON.stringify(column)} from the view or explicitly list ${JSON.stringify(`${node.database}.${node.name}`)} in exemptTables.`,
              });
            }
            applied = true;
            return Object.freeze({
              kind: "filter",
              predicates: Object.freeze([rlsPredicate]),
              source: nextView,
            }) as PlanNode;
          }
          case "inline":
            return node;
          case "rawQuery": {
            if (!allowRawQuery) {
              return fail("E-ROLE", "tenantRlsPlugin refuses unanalyzable rawQuery SQL under mandatory tenant isolation.", {
                suggestion: "Use typed table builders instead of conn.query(sql`...`), or pass { allowRawQuery: true } only for trusted queries.",
              });
            }
            const parts = mapRawParts(node.parts, rewriteExpr);
            return parts === node.parts ? node : Object.freeze({ ...node, parts });
          }
          case "filter": {
            const source = rewritePlan(node.source);
            const predicates = mapNodes(node.predicates, rewriteExpr);
            return source === node.source && predicates === node.predicates
              ? node
              : Object.freeze({ ...node, source, predicates });
          }
          case "project": {
            const source = rewritePlan(node.source);
            const exprs = mapNamed(node.exprs, rewriteExpr);
            return source === node.source && exprs === node.exprs
              ? node
              : Object.freeze({ ...node, source, exprs });
          }
          case "aggregate": {
            const source = rewritePlan(node.source);
            const keys = mapNamed(node.keys, rewriteExpr);
            const measures = mapNamed(node.measures, rewriteExpr);
            const bucket = node.bucket
              ? (() => {
                  const on = rewriteExpr(node.bucket.on);
                  return on === node.bucket.on ? node.bucket : Object.freeze({ ...node.bucket, on });
                })()
              : null;
            return source === node.source && keys === node.keys && measures === node.measures && bucket === node.bucket
              ? node
              : Object.freeze({ ...node, source, keys, measures, bucket });
          }
          case "sort": {
            const source = rewritePlan(node.source);
            const keys = mapSortKeys(node.keys, rewriteExpr);
            return source === node.source && keys === node.keys
              ? node
              : Object.freeze({ ...node, source, keys });
          }
          case "join": {
            const left = rewritePlan(node.left);
            const right = rewritePlan(node.right);
            const where = mapNodes(node.where, rewriteExpr);
            return left === node.left && right === node.right && where === node.where
              ? node
              : Object.freeze({ ...node, left, right, where });
          }
          case "asofJoin": {
            const left = rewritePlan(node.left);
            const right = rewritePlan(node.right);
            const tieBreak = node.tieBreak === "unique" ? node.tieBreak : mapSortKeys(node.tieBreak, rewriteExpr);
            const validate = node.validate
              ? (() => {
                  const valid = rewriteExpr(node.validate.valid);
                  return valid === node.validate.valid ? node.validate : Object.freeze({ ...node.validate, valid });
                })()
              : null;
            const recordedAt =
              node.recordedAt && "cutoff" in node.recordedAt
                ? (() => {
                    const cutoff = rewriteExpr(node.recordedAt.cutoff);
                    return cutoff === node.recordedAt.cutoff ? node.recordedAt : Object.freeze({ ...node.recordedAt, cutoff });
                  })()
                : node.recordedAt;
            return left === node.left &&
              right === node.right &&
              tieBreak === node.tieBreak &&
              validate === node.validate &&
              recordedAt === node.recordedAt
              ? node
              : Object.freeze({
                  ...node,
                  left,
                  right,
                  tieBreak,
                  validate,
                  ...(recordedAt !== undefined ? { recordedAt } : {}),
                });
          }
          case "union": {
            let changed = false;
            const inputs = node.inputs.map((inp) => {
              const ni = rewritePlan(inp);
              if (ni !== inp) changed = true;
              return ni;
            });
            return changed ? Object.freeze({ ...node, inputs: Object.freeze(inputs) }) : node;
          }
          case "latestBy": {
            const source = rewritePlan(node.source);
            const key = mapNodes(node.key, rewriteExpr);
            const orderBy = mapSortKeys(node.orderBy, rewriteExpr);
            return source === node.source && key === node.key && orderBy === node.orderBy
              ? node
              : Object.freeze({ ...node, source, key, orderBy });
          }
          case "drop":
          case "rename":
          case "distinct":
          case "limit":
          case "limitBy":
          case "explode":
          case "unpivot":
          case "annotate":
          case "expect": {
            const source = rewritePlan(node.source);
            return source === node.source ? node : Object.freeze({ ...node, source });
          }
          default:
            return assertNever(node, "PlanNode");
        }
      };

      const rewritten = rewritePlan(f.node);
      if (rewritten === f.node && !applied) return frame;
      if (internals.rebuildWithPlan) {
        return internals.rebuildWithPlan(rewritten, applied ? { [rlsParam]: tenantValue } : {});
      }
      return frame;
    },
    transformInsert(target: string, rows: readonly Record<string, unknown>[], opts: InsertOptions, ctx: PluginContext) {
      const dot = target.indexOf(".");
      const db = dot >= 0 ? target.slice(0, dot) : (ctx.snapshot.tables.find((t) => t.table === target)?.database ?? ctx.database ?? "");
      const tbl = dot >= 0 ? target.slice(dot + 1) : target;
      if (isExempt(db, tbl)) return { rows, options: opts };
      const internals = ctx as PluginContext & {
        readonly sources?: ReadonlyMap<string, readonly { readonly name: string }[]>;
      };
      const cols = findTableCols(ctx.snapshot, internals.sources, db, tbl);
      if (!cols) {
        fail("E-ROLE", `tenantRlsPlugin: cannot insert into unknown table ${JSON.stringify(target)} (not present in catalog snapshot).`, {
          suggestion: `Refresh the catalog or explicitly list ${JSON.stringify(target)} in exemptTables.`,
        });
      }
      if (!cols.includes(column)) {
        fail("E-ROLE", `tenantRlsPlugin: cannot insert into ${target} because it lacks tenant column ${JSON.stringify(column)}.`);
      }

      const aliasKeysForTenant: string[] = [];
      if (opts.aliases) {
        for (const [aliasKey, mappedCol] of Object.entries(opts.aliases)) {
          if (mappedCol === column && aliasKey !== column) aliasKeysForTenant.push(aliasKey);
        }
      }

      let injected = false;
      const nextRows = rows.map((row, idx) => {
        if (!isPlainObj(row)) return row;
        let foundKey: string | undefined;
        let foundVal: unknown;
        const checkKey = (k: string): void => {
          if (!Object.hasOwn(row, k) || row[k] === undefined) return;
          if (!isSameTenantValue(row[k], tenantValue)) {
            fail("E-ROLE", `tenantRlsPlugin: insert row ${idx} has ${k}=${JSON.stringify(row[k])}, expected ${JSON.stringify(tenantValue)}.`);
          }
          foundKey = k;
          foundVal = row[k];
        };
        checkKey(column);
        for (const ak of aliasKeysForTenant) checkKey(ak);
        if (foundKey !== undefined && foundVal !== undefined) return row;
        injected = true;
        return { ...row, [column]: tenantValue };
      });

      const nextCols =
        opts.columns !== undefined && !opts.columns.includes(column) && (injected || rows.length > 0)
          ? [...opts.columns, column]
          : opts.columns;
      return {
        rows: nextRows,
        options: nextCols === opts.columns ? opts : { ...opts, columns: nextCols },
      };
    },
  });

  RLS_PLUGIN_CONFIGS.set(plugin, Object.freeze({ column, value: tenantValue, allowRawQuery, isExempt }));
  return plugin;
}
