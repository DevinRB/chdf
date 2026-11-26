// The compiler after pass 1, as far as it goes: lower, stage, print (spec §10).
//
// What it is handed is a plan that pass 1 (bind.ts) has bound and typed, so nothing
// here finds a plan error: a name that does not resolve or a parameter with no type
// was refused before any SQL was written. Three rules it never breaks, each verified
// against ClickHouse in test/engine.test.ts:
//   - Every reference to an input column is qualified by its stage's alias, so
//     no output alias can capture it (spec §10, O-3).
//   - Every value is a bound parameter and every identifier is quoted (L8).
//   - Lowerings do not depend on session settings (L9): `sum` is 0 and the other
//     kernels are NULL over no rows whatever `aggregate_functions_null_for_empty`
//     says (S4), and `/` is true division whatever
//     `sql_compatible_division_for_integers` says (S14).

import { ident, paramName, typeText } from "./classify.ts";
import { fail } from "./errors.ts";
import { absoluteType, arithmeticType, negatedType, nodeType, powerType, quotientType, sumType, type Node } from "./expr.ts";
import { IR_VERSION, planHash, type PlanNode, type SortKey } from "./plan.ts";
import { ANY, BOOL, FLOAT, UINT64, nullable, t, type RType } from "./types.ts";
import type { Canonical } from "./value.ts";

export interface Col {
  readonly name: string;
  readonly rt: RType;
}

export interface BoundParam { readonly name: string; readonly type: string; readonly value: Canonical }
export interface ParamInfo { readonly name: string; readonly type: string; readonly required: boolean; readonly many: boolean }

/** A parameter a user named: the type it takes, from its own text or from the column beside it (S25). */
export interface UserParam { readonly type: string; readonly rt: RType; readonly many: boolean; readonly optional: boolean }

/** What pass 1 makes of a plan, its tables and its bindings (spec §10): everything the passes after it need, and no SQL. */
export interface Bound {
  readonly root: PlanNode;
  readonly sources: ReadonlyMap<string, readonly Col[]>;
  /** The schema of the result. */
  readonly cols: readonly Col[];
  readonly user: ReadonlyMap<string, UserParam>;
  /** Every predicate that restricts: those of the filters, and the `where` of each reduction. */
  readonly predicates: readonly Node[];
  /** Optional parameters bound to `undefined`: every criterion that mentions one is removed (S26). */
  readonly omitted: ReadonlySet<string>;
  /** Optional parameters still unbound: every criterion that mentions one goes behind its presence flag (S26). */
  readonly flagged: ReadonlySet<string>;
  /** The bound values, in canonical text. */
  readonly params: readonly BoundParam[];
  readonly unbound: readonly ParamInfo[];
}

export interface Compiled {
  readonly planHash: string;
  readonly irVersion: string;
  readonly compilerVersion: string;
  readonly sql: string;
  readonly wireSql: string;
  readonly codec: "json_compact";
  readonly params: readonly BoundParam[];
  readonly unbound: readonly ParamInfo[];
  readonly settings: readonly (readonly [string, string])[];
  readonly opaque: readonly never[];
  readonly map: readonly never[];
  readonly relative: readonly never[];
  readonly checks: readonly never[];
  readonly ledger: { readonly laws: readonly never[]; readonly entries: readonly never[] };
}

export const COMPILER_VERSION = "0.0.0";
const RESERVED = "_chdf_";

/** An identifier, always quoted (L8). */
export function quote(name: string): string {
  return "`" + ident(name).replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";
}

/** The key of a table in a map of schemas: its quoted name, which no other table has. */
export const sourceKey = (database: string, table: string): string => `${quote(database)}.${quote(table)}`;

/** Where a bound value goes. Its name and its type are the only text beside it, and both are classified (L8). */
const slot = (name: string, type: string): string => `{${paramName(name)}:${typeText(type)}}`;

/** A name a user writes: an alias, a renamed column, a key. */
export function userName(name: unknown, what: string): string {
  if (typeof name !== "string" || name.length === 0) return fail("E-NAME", `${what} needs a name.`);
  if (name.startsWith(RESERVED)) fail("E-NAME", `Names that begin with ${RESERVED} are reserved (§10): ${name}.`);
  return name;
}

/**
 * An integer of 128 bits or more, as the `Float64` it is beside a float and under `pow`: the server has no such
 * arithmetic and no such `pow` (error 43). A conversion function, so Nullable is kept whatever the session says (decisions/0026).
 */
const asFloat = (x: { sql: string; rt: RType }): string => (x.rt.kind === "int" && (x.rt.bits ?? 0) >= 128 ? `toFloat64(${x.sql})` : x.sql);

interface Stage {
  source: string;
  alias: string;
  input: readonly Col[];
  where: string[];
  out: { name: string; sql: string; rt: RType }[] | null;
  aggregated: boolean;
  groupBy: string[];
  distinct: boolean;
  orderBy: string[];
  limit: { n: number; offset: number } | null;
}

/** The parameters among `among` that an expression mentions anywhere inside it, in the order they are met. */
export function mentions(node: Node, among: ReadonlySet<string>, found = new Set<string>()): Set<string> {
  switch (node.kind) {
    case "param": if (among.has(node.name)) found.add(node.name); break;
    case "unary": case "cast": mentions(node.arg, among, found); break;
    case "bin": mentions(node.lhs, among, found); mentions(node.rhs, among, found); break;
    case "in": for (const part of [node.arg, ...node.values]) mentions(part, among, found); break;
    case "agg": for (const part of node.where ? [...node.args, node.where] : node.args) mentions(part, among, found); break;
    default: break;
  }
  return found;
}

/** The predicate with every criterion that mentions a parameter of `omitted` removed; null when nothing is left (S26). */
export function keep(node: Node, omitted: ReadonlySet<string>): Node | null {
  if (omitted.size === 0) return node;
  if (node.kind === "bin" && (node.op === "AND" || node.op === "OR")) {
    const lhs = keep(node.lhs, omitted);
    const rhs = keep(node.rhs, omitted);
    if (lhs && rhs) return lhs === node.lhs && rhs === node.rhs ? node : { ...node, lhs, rhs };
    return lhs ?? rhs;
  }
  if (node.kind === "unary" && node.op === "NOT") {
    const arg = keep(node.arg, omitted);
    return arg === null ? null : arg === node.arg ? node : { ...node, arg };
  }
  return mentions(node, omitted).size ? null : node;
}

class Printer {
  readonly params: BoundParam[] = [];
  #stages = 0;
  #literals = 0;
  readonly bound: Bound;

  constructor(bound: Bound) {
    this.bound = bound;
  }

  // ---- stages ----------------------------------------------------------------
  #stage(source: string, input: readonly Col[]): Stage {
    return { source, alias: `${RESERVED}${this.#stages++}`, input, where: [], out: null, aggregated: false, groupBy: [], distinct: false, orderBy: [], limit: null };
  }

  outputs(stage: Stage): readonly Col[] {
    return stage.out ? stage.out.map(({ name, rt }) => ({ name, rt })) : stage.input;
  }

  print(stage: Stage): string {
    const out = stage.out ?? stage.input.map((c) => ({ name: c.name, sql: `${stage.alias}.${quote(c.name)}`, rt: c.rt }));
    const parts = [`SELECT ${stage.distinct ? "DISTINCT " : ""}${out.map((c) => `${c.sql} AS ${quote(c.name)}`).join(", ")}`, `FROM ${stage.source} AS ${stage.alias}`];
    if (stage.where.length) parts.push(`WHERE ${stage.where.join(" AND ")}`);
    if (stage.groupBy.length) parts.push(`GROUP BY ${stage.groupBy.join(", ")}`);
    if (stage.orderBy.length) parts.push(`ORDER BY ${stage.orderBy.join(", ")}`);
    if (stage.limit) parts.push(`LIMIT ${stage.limit.n}${stage.limit.offset ? ` OFFSET ${stage.limit.offset}` : ""}`);
    // Concatenated, not joined: a join copies the text of every stage inside this one, once for each stage around it.
    return parts.reduce((sql, part) => `${sql} ${part}`);
  }

  #wrap(stage: Stage): Stage {
    return this.#stage(`(${this.print(stage)})`, this.outputs(stage));
  }

  /** A stage that has only been scanned and filtered: its outputs are still its inputs. */
  #plain(stage: Stage): boolean {
    return stage.out === null && !stage.aggregated && !stage.distinct;
  }

  build(node: PlanNode): Stage {
    switch (node.kind) {
      case "scan": {
        const name = sourceKey(node.database, node.table);
        return this.#stage(name, this.bound.sources.get(name)!);
      }
      case "filter": {
        let stage = this.build(node.source);
        if (!this.#plain(stage) || stage.limit) stage = this.#wrap(stage);
        for (const predicate of node.predicates) {
          const kept = this.#where(predicate, stage);
          if (kept) stage.where.push(kept);
        }
        return stage;
      }
      case "project": {
        let stage = this.build(node.source);
        if (!this.#plain(stage)) stage = this.#wrap(stage);
        const made = node.exprs.map(([name, expr]) => ({ name, ...this.expr(expr, stage) }));
        if (node.mode === "select") stage.out = made;
        else {
          const replaced = new Map(made.map((c) => [c.name, c]));
          const kept = stage.input.map((c) => replaced.get(c.name) ?? { name: c.name, sql: `${stage.alias}.${quote(c.name)}`, rt: c.rt });
          stage.out = [...kept, ...made.filter((c) => !stage.input.some((i) => i.name === c.name))];
        }
        return stage;
      }
      case "drop":
      case "rename": {
        let stage = this.build(node.source);
        if (!this.#plain(stage)) stage = this.#wrap(stage);
        const renamed = new Map(node.kind === "rename" ? node.pairs : []);
        const dropped = new Set(node.kind === "drop" ? node.names : []);
        stage.out = stage.input
          .filter((c) => !dropped.has(c.name))
          .map((c) => ({ name: renamed.get(c.name) ?? c.name, sql: `${stage.alias}.${quote(c.name)}`, rt: c.rt }));
        return stage;
      }
      case "aggregate": {
        let stage = this.build(node.source);
        if (!this.#plain(stage) || stage.orderBy.length || stage.limit) stage = this.#wrap(stage);
        const keys = node.keys.map(([name, expr]) => ({ name, ...this.expr(expr, stage) }));
        if (node.dropNullKeys) for (const key of keys) if (key.rt.nullable) stage.where.push(`(${key.sql} IS NOT NULL)`);
        const measures = node.measures.map(([name, expr]) => ({ name, ...this.expr(expr, stage) }));
        stage.aggregated = true;
        stage.groupBy = keys.map((k) => k.sql);
        stage.out = [...keys, ...measures];
        return stage;
      }
      case "distinct": {
        let stage = this.build(node.source);
        if (stage.aggregated || stage.distinct || stage.orderBy.length || stage.limit) stage = this.#wrap(stage);
        stage.distinct = true;
        return stage;
      }
      case "sort": {
        let stage = this.build(node.source);
        if (!this.#plain(stage) || stage.limit) stage = this.#wrap(stage);
        stage.orderBy = node.keys.map((key) => this.#sortKey(key, stage));
        return stage;
      }
      case "limit": {
        let stage = this.build(node.source);
        if (stage.limit) stage = this.#wrap(stage);
        stage.limit = { n: node.n, offset: node.offset };
        return stage;
      }
      default:
        return defect(node.kind);
    }
  }

  #sortKey(key: SortKey, stage: Stage): string {
    return `${this.expr(key.expr, stage).sql} ${key.dir === "desc" ? "DESC" : "ASC"} NULLS ${key.nulls === "first" ? "FIRST" : "LAST"}`;
  }

  // ---- optional parameters (S26) ---------------------------------------------
  /** A predicate where it restricts, a filter or the `where` of a reduction, without what is omitted: undefined when nothing is left. */
  #where(node: Node, stage: Stage): string | undefined {
    const kept = keep(node, this.bound.omitted);
    return kept ? (this.bound.flagged.size ? this.#flag(kept, stage)[0] : this.expr(kept, stage).sql) : undefined;
  }

  /**
   * Presence flags (spec §10, pass 3): the server makes the removal `keep` makes, for the optional parameters
   * still unbound. A criterion that mentions one is `(flag = 0 OR criterion)` beside an `and`, true when
   * omitted, and `(flag = 1 AND criterion)` beside an `or`, false when omitted: the two forms measured to fold
   * before the key is read, and no other is written (decisions 0018 and 0030). One that mentions two is behind
   * both, the form inside itself. A `not` takes the other form of its operand, so that it goes when its operand
   * does. Pass 1 has refused the one predicate the two forms cannot say.
   *
   * What comes back is the predicate beside an `and`, and beside an `or`.
   */
  #flag(node: Node, stage: Stage): readonly [and: string, or: string] {
    if (node.kind === "bin" && (node.op === "AND" || node.op === "OR")) {
      const l = this.#flag(node.lhs, stage);
      const r = this.#flag(node.rhs, stage);
      const sql = node.op === "AND" ? `(${l[0]} AND ${r[0]})` : `(${l[1]} OR ${r[1]})`;
      return [sql, sql];
    }
    if (node.kind === "unary" && node.op === "NOT") {
      const arg = this.#flag(node.arg, stage);
      return [`(NOT ${arg[1]})`, `(NOT ${arg[0]})`];
    }
    const { sql } = this.expr(node, stage);
    const flags = [...mentions(node, this.bound.flagged)].reverse().map((name) => slot(`${RESERVED}set_${name}`, "UInt8"));
    return [flags.reduce((inner, flag) => `(${flag} = 0 OR ${inner})`, sql), flags.reduce((inner, flag) => `(${flag} = 1 AND ${inner})`, sql)];
  }

  // ---- expressions -----------------------------------------------------------
  expr(node: Node, stage: Stage): { sql: string; rt: RType } {
    switch (node.kind) {
      case "col":
        return { sql: `${stage.alias}.${quote(node.name)}`, rt: stage.input.find((c) => c.name === node.name)?.rt ?? defect(node.name) };
      case "lit": {
        const name = `${RESERVED}p${this.#literals++}`;
        this.params.push({ name, type: node.type, value: node.value });
        return { sql: slot(name, node.type), rt: nodeType.get(node) ?? ANY };
      }
      case "param": {
        const { type, rt } = this.bound.user.get(node.name) ?? defect(node.name);
        return { sql: slot(node.name, type), rt };
      }
      case "unary": {
        const arg = this.expr(node.arg, stage);
        switch (node.op) {
          case "NOT": return { sql: `(NOT ${arg.sql})`, rt: arg.rt };
          case "IS_NULL": return { sql: `(${arg.sql} IS NULL)`, rt: BOOL };
          case "NEG": {
            // The server negates a UInt64 and a UInt128 in a signed type of the same width, which wraps. One size up does not.
            const rt = negatedType(arg.rt);
            return { sql: /^UInt(64|128)$/.test(arg.rt.text) ? `negate(to${rt.text}(${arg.sql}))` : `negate(${arg.sql})`, rt };
          }
          case "ABS": return { sql: `abs(${arg.sql})`, rt: absoluteType(arg.rt) };
          default: return defect(node.op);
        }
      }
      case "cast": {
        // A conversion function keeps Nullable whatever `cast_keep_nullable` says, which CAST does not.
        // What is pinned on the engine is what `widen()` writes: the next size up, and pass 1 lets no other cast through.
        const arg = this.expr(node.arg, stage);
        return { sql: `to${node.to}(${arg.sql})`, rt: nullable((t as unknown as Record<string, { readonly rt: RType }>)[node.to]!.rt, arg.rt.nullable) };
      }
      case "bin":
        return this.#bin(node, stage);
      case "in": {
        const arg = this.expr(node.arg, stage);
        const first = node.values[0];
        if (first?.kind === "param" && first.many) return { sql: `(${arg.sql} IN ${this.expr(first, stage).sql})`, rt: nullable(BOOL, arg.rt.nullable) };
        if (node.values.length === 0) return { sql: "false", rt: BOOL };
        return { sql: `(${arg.sql} IN (${node.values.map((v) => this.expr(v, stage).sql).join(", ")}))`, rt: nullable(BOOL, arg.rt.nullable) };
      }
      case "agg":
        return this.#agg(node, stage);
      default:
        return defect(node.kind);
    }
  }

  #bin(node: Extract<Node, { kind: "bin" }>, stage: Stage): { sql: string; rt: RType } {
    const left = this.expr(node.lhs, stage);
    const rhs = this.expr(node.rhs, stage);
    const symbol = { ADD: "+", SUB: "-", MUL: "*", EQ: "=", NEQ: "!=", LT: "<", LTE: "<=", GT: ">", GTE: ">=", AND: "AND", OR: "OR", DIV: "", POW: "", INT_DIV_OR_NULL: "" } as const;
    if (node.op === "DIV") return { sql: `(toFloat64(${left.sql}) / toFloat64(${rhs.sql}))`, rt: quotientType(left.rt, rhs.rt) };
    if (node.op === "POW") return { sql: `pow(${asFloat(left)}, ${asFloat(rhs)})`, rt: powerType(left.rt, rhs.rt) };
    if (node.op === "ADD" || node.op === "SUB" || node.op === "MUL") {
      const float = left.rt.kind === "float" || rhs.rt.kind === "float";
      return { sql: `(${float ? asFloat(left) : left.sql} ${symbol[node.op]} ${float ? asFloat(rhs) : rhs.sql})`, rt: arithmeticType(node.op, left.rt, rhs.rt) };
    }
    return { sql: `(${left.sql} ${symbol[node.op]} ${rhs.sql})`, rt: nullable(BOOL, left.rt.nullable || rhs.rt.nullable) };
  }

  #agg(node: Extract<Node, { kind: "agg" }>, stage: Stage): { sql: string; rt: RType } {
    // An omitted parameter removes its criterion here as in a filter, and a where left with nothing restricts nothing (S26).
    const condition = node.where && this.#where(node.where, stage);
    const first = node.args[0];
    if (node.kernel === "count" && !first) return { sql: condition ? `countIf(${condition})` : "count()", rt: UINT64 };
    if (!first) return defect(node.kernel);
    const input = this.expr(first, stage);
    const arg = condition ? `if(${condition}, ${input.sql}, NULL)` : input.sql;
    switch (node.kernel) {
      case "count": return { sql: `count(${arg})`, rt: UINT64 };
      case "nunique": return { sql: `uniqExact(${arg})`, rt: UINT64 };
      case "sum": return { sql: `ifNull(sum(${arg}), 0)`, rt: sumType(input.rt) };
      case "mean": return { sql: `avgOrNull(${arg})`, rt: nullable(FLOAT) };
      case "min": return { sql: `minOrNull(${arg})`, rt: nullable(input.rt) };
      case "max": return { sql: `maxOrNull(${arg})`, rt: nullable(input.rt) };
      case "quantile": {
        const name = `${RESERVED}p${this.#literals++}`;
        this.params.push({ name, type: "Float64", value: node.options.p ?? "0.5" });
        return { sql: `quantileExactInclusiveOrNull(${slot(name, "Float64")})(${arg})`, rt: nullable(FLOAT) };
      }
      default:
        return defect(node.kernel);
    }
  }
}

/** Pass 1 lets nothing through that has no lowering here, so this is a defect of the compiler and never of a plan (spec §10). */
const defect = (what: string): never => fail("E-INTERNAL", `Pass 1 let ${what} through to the printer.`);

/** Passes 3 to 5, as far as they go: the SQL of a plan that pass 1 has bound. Nothing here refuses a plan. */
export function print(bound: Bound): Compiled {
  const printer = new Printer(bound);
  const sql = printer.print(printer.build(bound.root));
  return Object.freeze({
    planHash: planHash({ irVersion: IR_VERSION, root: bound.root }),
    irVersion: IR_VERSION,
    compilerVersion: COMPILER_VERSION,
    sql,
    wireSql: sql,
    codec: "json_compact" as const,
    params: Object.freeze([...printer.params, ...bound.params]),
    unbound: Object.freeze(bound.unbound),
    settings: Object.freeze([]),
    opaque: Object.freeze([]),
    map: Object.freeze([]),
    relative: Object.freeze([]),
    checks: Object.freeze([]),
    ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
  });
}
