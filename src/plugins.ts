// Kysely-style Connection plugins (`conn.withPlugin(plugin)`), built-in `camelCasePlugin()` and `tenantRlsPlugin()` (ADR 0250).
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
import type { Node } from "./expr.ts";
import type { PlanNode } from "./plan.ts";
import { TableImpl, type ColumnInit } from "./result.ts";

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RLS_PARAM_PREFIX = "_chdf_rls_";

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

/**
 * Built-in Kysely-style `camelCasePlugin()` translating `snake_case` SQL column names to
 * `camelCase` result keys (zero-copy `TableImpl` rename wrapper) and `camelCase` insert inputs
 * back to `snake_case` column names/aliases before validation (ADR 0250).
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
      const mappedNames = cols.map((c) => {
        const next = toResult(c.name);
        if (next !== c.name) changed = true;
        if (seen.has(next)) {
          fail("E-DUPCOL", `camelCasePlugin() maps multiple columns to ${JSON.stringify(next)}.`);
        }
        seen.add(next);
        return next;
      });
      if (!changed) return table;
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
      return new TableImpl(table.numRows, inits, table.meta) as unknown as AnyTable;
    },
    transformInsert(_target: string, rows: readonly Record<string, unknown>[], opts: InsertOptions) {
      const nextAliases: Record<string, string> = Object.create(null);
      if (opts.aliases) {
        for (const [k, v] of Object.entries(opts.aliases)) nextAliases[k] = v;
      }
      const nextRows = rows.map((row) => {
        if (!isPlainObj(row)) return row;
        const out: Record<string, unknown> = Object.create(null);
        for (const [k, v] of Object.entries(row)) {
          const mapped = Object.hasOwn(nextAliases, k) ? nextAliases[k]! : toInput(k);
          if (Object.hasOwn(out, mapped)) {
            fail("E-DUPCOL", `camelCasePlugin() maps multiple input keys to column ${JSON.stringify(mapped)} (collision at ${JSON.stringify(k)}).`);
          }
          out[mapped] = v;
        }
        return out;
      });
      const nextCols = opts.columns?.map((c) => (Object.hasOwn(nextAliases, c) ? nextAliases[c]! : toInput(c)));
      return {
        rows: nextRows,
        options: {
          ...opts,
          ...(nextCols ? { columns: nextCols } : {}),
          ...(opts.aliases ? { aliases: nextAliases } : {}),
        },
      };
    },
  });
}

function isSameTenantValue(a: unknown, b: unknown): boolean {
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
  const key = `${database}\0${table}`;
  const srcCols = sources?.get(key);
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

function rewriteExprSubqueries(node: Node, rewritePlan: (p: PlanNode) => PlanNode): Node {
  switch (node.kind) {
    case "subquery": {
      const next = rewritePlan(node.plan);
      return next === node.plan ? node : Object.freeze({ ...node, plan: next });
    }
    case "inSubquery": {
      const arg = rewriteExprSubqueries(node.arg, rewritePlan);
      const next = rewritePlan(node.plan);
      return arg === node.arg && next === node.plan ? node : Object.freeze({ ...node, arg, plan: next });
    }
    case "unary":
    case "cast":
    case "as": {
      const arg = rewriteExprSubqueries(node.arg, rewritePlan);
      return arg === node.arg ? node : Object.freeze({ ...node, arg });
    }
    case "bin": {
      const lhs = rewriteExprSubqueries(node.lhs, rewritePlan);
      const rhs = rewriteExprSubqueries(node.rhs, rewritePlan);
      return lhs === node.lhs && rhs === node.rhs ? node : Object.freeze({ ...node, lhs, rhs });
    }
    case "decimalDiv": {
      const num = rewriteExprSubqueries(node.num, rewritePlan);
      const den = rewriteExprSubqueries(node.den, rewritePlan);
      return num === node.num && den === node.den ? node : Object.freeze({ ...node, num, den });
    }
    case "case": {
      let changed = false;
      const branches = node.branches.map(([w, th]) => {
        const nw = rewriteExprSubqueries(w, rewritePlan);
        const nt = rewriteExprSubqueries(th, rewritePlan);
        if (nw !== w || nt !== th) changed = true;
        return Object.freeze([nw, nt] as const);
      });
      const otherwise = node.otherwise ? rewriteExprSubqueries(node.otherwise, rewritePlan) : null;
      if (otherwise !== node.otherwise) changed = true;
      return changed ? Object.freeze({ ...node, branches: Object.freeze(branches), otherwise }) : node;
    }
    case "in": {
      const arg = rewriteExprSubqueries(node.arg, rewritePlan);
      let changed = arg !== node.arg;
      const values = node.values.map((v) => {
        const nv = rewriteExprSubqueries(v, rewritePlan);
        if (nv !== v) changed = true;
        return nv;
      });
      return changed ? Object.freeze({ ...node, arg, values: Object.freeze(values) }) : node;
    }
    case "builtin":
    case "call":
    case "aggCall": {
      let changed = false;
      const args = node.args.map((a) => {
        const na = rewriteExprSubqueries(a, rewritePlan);
        if (na !== a) changed = true;
        return na;
      });
      return changed ? Object.freeze({ ...node, args: Object.freeze(args) }) : node;
    }
    case "agg": {
      let changed = false;
      const args = node.args.map((a) => {
        const na = rewriteExprSubqueries(a, rewritePlan);
        if (na !== a) changed = true;
        return na;
      });
      const where = node.where ? rewriteExprSubqueries(node.where, rewritePlan) : null;
      if (where !== node.where) changed = true;
      return changed ? Object.freeze({ ...node, args: Object.freeze(args), where }) : node;
    }
    case "lambda": {
      const body = rewriteExprSubqueries(node.body, rewritePlan);
      return body === node.body ? node : Object.freeze({ ...node, body });
    }
    case "at": {
      const base = rewriteExprSubqueries(node.base, rewritePlan);
      const key = rewriteExprSubqueries(node.key, rewritePlan);
      return base === node.base && key === node.key ? node : Object.freeze({ ...node, base, key });
    }
    default:
      return node;
  }
}

/**
 * Built-in Kysely-style `tenantRlsPlugin({ column, value, exemptTables?, allowRawQuery? })` enforcing
 * an L8-parameterized tenant predicate on every leaf `scan` node (including inside joins, unions,
 * subqueries, and pre-`.select()` pipelines). Refuses tables lacking `column` unless exempted,
 * refuses raw SQL queries unless `allowRawQuery: true`, and refuses bypass/override attempts (ADR 0250).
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

  return Object.freeze({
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
      const rewritePlan = (node: PlanNode): PlanNode => {
        if (node.kind === "filter" && isRlsFilterNode(node, column, rlsParam) && node.source.kind === "scan") {
          applied = true;
          return node;
        }
        switch (node.kind) {
          case "scan": {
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
          case "rawQuery":
            if (!allowRawQuery) {
              return fail("E-ROLE", "tenantRlsPlugin refuses unanalyzable rawQuery SQL under mandatory tenant isolation.", {
                suggestion: "Use typed table builders instead of conn.query(sql`...`), or pass { allowRawQuery: true } only for trusted queries.",
              });
            }
            return node;
          case "view":
          case "inline":
            return node;
          case "join":
          case "asofJoin": {
            const left = rewritePlan(node.left);
            const right = rewritePlan(node.right);
            return left === node.left && right === node.right ? node : Object.freeze({ ...node, left, right }) as PlanNode;
          }
          case "union": {
            let changed = false;
            const inputs = node.inputs.map((inp) => {
              const ni = rewritePlan(inp);
              if (ni !== inp) changed = true;
              return ni;
            });
            return changed ? Object.freeze({ ...node, inputs: Object.freeze(inputs) }) as PlanNode : node;
          }
          default: {
            const nextSrc = "source" in node && node.source ? rewritePlan(node.source) : undefined;
            const rec = node as unknown as Record<string, unknown>;
            const next: Record<string, unknown> = { ...rec };
            let changed = nextSrc !== undefined && nextSrc !== (rec["source"] as PlanNode | undefined);
            if (nextSrc !== undefined) next["source"] = nextSrc;

            if (Array.isArray(rec["predicates"])) {
              let pChanged = false;
              const preds = (rec["predicates"] as Node[]).map((p) => {
                const np = rewriteExprSubqueries(p, rewritePlan);
                if (np !== p) pChanged = true;
                return np;
              });
              if (pChanged) { next["predicates"] = Object.freeze(preds); changed = true; }
            }
            if (Array.isArray(rec["exprs"])) {
              let eChanged = false;
              const exprs = (rec["exprs"] as readonly (readonly [string, Node])[]).map(([n, e]) => {
                const ne = rewriteExprSubqueries(e, rewritePlan);
                if (ne !== e) eChanged = true;
                return ne === e ? [n, e] as const : Object.freeze([n, ne] as const);
              });
              if (eChanged) { next["exprs"] = Object.freeze(exprs); changed = true; }
            }
            if (Array.isArray(rec["measures"])) {
              let mChanged = false;
              const ms = (rec["measures"] as readonly (readonly [string, Node])[]).map(([n, e]) => {
                const ne = rewriteExprSubqueries(e, rewritePlan);
                if (ne !== e) mChanged = true;
                return ne === e ? [n, e] as const : Object.freeze([n, ne] as const);
              });
              if (mChanged) { next["measures"] = Object.freeze(ms); changed = true; }
            }
            return changed ? Object.freeze(next) as unknown as PlanNode : node;
          }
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
      const db = dot >= 0 ? target.slice(0, dot) : (ctx.snapshot.tables.find((t) => t.table === target)?.database ?? "");
      const tbl = dot >= 0 ? target.slice(dot + 1) : target;
      if (isExempt(db, tbl)) return { rows, options: opts };
      const tbInfo = ctx.snapshot.tables.find((t) => t.database === db && t.table === tbl);
      if (tbInfo && !tbInfo.columns.some((c) => c.name === column)) {
        fail("E-ROLE", `tenantRlsPlugin: cannot insert into ${target} because it lacks tenant column ${JSON.stringify(column)}.`);
      }
      const nextRows = rows.map((row, idx) => {
        if (!isPlainObj(row)) return row;
        if (Object.hasOwn(row, column) && row[column] !== undefined) {
          if (!isSameTenantValue(row[column], tenantValue)) {
            fail("E-ROLE", `tenantRlsPlugin: insert row ${idx} has ${column}=${JSON.stringify(row[column])}, expected ${JSON.stringify(tenantValue)}.`);
          }
          return row;
        }
        return { ...row, [column]: tenantValue };
      });
      return { rows: nextRows, options: opts };
    },
  });
}
