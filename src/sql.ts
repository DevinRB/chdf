// The compiler, as far as it goes: bind and type, lower, stage, print.
//
// Three rules it never breaks, each verified against ClickHouse 26.11 in
// test/engine.test.ts:
//   - Every reference to an input column is qualified by its stage's alias, so
//     no output alias can capture it (spec §10, O-3).
//   - Every value is a bound parameter and every identifier is quoted (L8).
//   - Lowerings do not depend on session settings (L9): `sum` is 0 and the other
//     kernels are NULL over no rows whatever `aggregate_functions_null_for_empty`
//     says (S4), and `/` is true division whatever
//     `sql_compatible_division_for_integers` says (S14).

import { ident, paramName, typeText } from "./classify.ts";
import type { Advisory } from "../spec/contracts.ts";
import { fail, fixFor, nearest, notYet } from "./errors.ts";
import { absoluteType, arithmeticType, negatedType, nodeType, powerType, quotientType, sumType, widenedType, type Node } from "./expr.ts";
import { IR_VERSION, planHash, type PlanNode, type SortKey } from "./plan.ts";
import { ANY, BOOL, FLOAT, UINT64, nullable, t, type RType } from "./types.ts";
import { canonical, type Canonical } from "./value.ts";

export interface Col {
  readonly name: string;
  readonly rt: RType;
}

export interface BoundParam { readonly name: string; readonly type: string; readonly value: Canonical }
export interface ParamInfo { readonly name: string; readonly type: string; readonly required: boolean; readonly many: boolean }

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

/** Where a bound value goes. Its name and its type are the only text beside it, and both are classified (L8). */
const slot = (name: string, type: string): string => `{${paramName(name)}:${typeText(type)}}`;

/** A name a user writes: an alias, a renamed column, a key. */
export function userName(name: unknown, what: string): string {
  if (typeof name !== "string" || name.length === 0) return fail("E-NAME", `${what} needs a name.`);
  if (name.startsWith(RESERVED)) fail("E-NAME", `Names that begin with ${RESERVED} are reserved (§10): ${name}.`);
  return name;
}

// ---- what is built and not compiled yet ------------------------------------------
//
// The builders make more than this file lowers (issue #26: the whole builder
// surface; the lowerings arrive with the packages that verify each on the engine).
// Before anything is printed the plan is read once for a node, an operator, a
// kernel or an option that has no lowering here, and the first one found refuses
// by name. So `sql()` on such a plan is E-CAPABILITY, never SQL that means
// something else.

/**
 * An integer of 128 bits or more, as the `Float64` it is beside a float and under `pow`: the server has no such
 * arithmetic and no such `pow` (error 43). A conversion function, so Nullable is kept whatever the session says (decisions/0026).
 */
const asFloat = (x: { sql: string; rt: RType }): string => (x.rt.kind === "int" && (x.rt.bits ?? 0) >= 128 ? `toFloat64(${x.sql})` : x.sql);

/** The node kinds with a lowering. */
const LOWERED = /^(scan|filter|project|drop|rename|aggregate|distinct|sort|limit|col|param|lit|unary|bin|cast|in|agg)$/;
const KERNELS = /^(count|sum|mean|min|max|nunique|quantile)$/;
/** The verb or operator a user wrote, where the node does not carry its name. */
const WRITTEN: Readonly<Record<string, string>> = { annotate: "withRoles", relativeTime: "ago", case: "when() and fillNull", IS_NAN: "isNaN", NAN_TO_NULL: "nanToNull", INT_DIV_OR_NULL: "floordiv" };
const written = (name: string): string => `${Object.hasOwn(WRITTEN, name) ? WRITTEN[name] : name}()`;

/** A loop over an explicit stack, so a deep plan costs no stack (L13). */
function compiles(root: PlanNode): void {
  const todo: unknown[] = [root];
  while (todo.length) {
    const value = todo.pop();
    if (value === null || typeof value !== "object") continue;
    const node = value as { kind?: string; op?: string; kernel?: string; side?: string; bucket?: unknown; scope?: { kind: string }; options?: object; distinct?: boolean };
    const option = node.kind === "agg" ? Object.keys(node.options!).find((name) => name !== "p") : undefined;
    const waits =
      node.kind === undefined || Array.isArray(value) ? undefined
      : !LOWERED.test(node.kind) ? written(node.scope?.kind ?? node.kind)
      : node.side ? "a reference to one side of a join"
      : node.bucket ? "resample()"
      : node.op && Object.hasOwn(WRITTEN, node.op) ? written(node.op)
      : node.kind !== "agg" ? undefined
      : !KERNELS.test(node.kernel!) ? `${node.kernel}()`
      : node.distinct ? "distinct() on a reduction"
      : option && `${node.kernel}({ ${option} })`;
    if (waits) notYet(`Compiling ${waits}`);
    // Pushed one by one: a list may be longer than a call takes arguments.
    for (const part of Object.values(value)) todo.push(part);
  }
}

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

interface UserParam { type: string; rt: RType; many: boolean; optional: boolean }

class Compiler {
  readonly params: BoundParam[] = [];
  readonly user = new Map<string, UserParam>();
  #stages = 0;
  #literals = 0;
  readonly sources: ReadonlyMap<string, readonly Col[]>;
  readonly omitted: ReadonlySet<string>;
  readonly advice: Advisory[] | undefined;

  constructor(sources: ReadonlyMap<string, readonly Col[]>, omitted: ReadonlySet<string>, advice?: Advisory[]) {
    this.sources = sources;
    this.omitted = omitted;
    this.advice = advice;
  }

  /**
   * A value beside a column with a declared list (spec §4.2). Outside the list it still compiles, and
   * `advise()` says so: only a type closes a domain (S25, L14).
   */
  declared(rt: RType | undefined, value: Canonical): void {
    const list = rt?.hint;
    if (!list || !this.advice) return;
    for (const one of typeof value === "string" ? [value] : (value ?? [])) {
      if (typeof one !== "string" || list.includes(one)) continue;
      const near = nearest(one, list);
      this.advice.push(Object.freeze({ code: "A-VALUE-OUTSIDE", message: `${JSON.stringify(one)} is outside the declared list of the column it stands beside (S25).`, suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : fixFor("A-VALUE-OUTSIDE") }));
    }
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
    if (out.length === 0) fail("E-TYPE", "A frame needs at least one column.");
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
        const cols = this.sources.get(`${node.database}.${node.table}`);
        if (!cols) return fail("E-NAME", `No schema is known for ${node.database}.${node.table}.`);
        return this.#stage(`${quote(node.database)}.${quote(node.table)}`, cols);
      }
      case "filter": {
        let stage = this.build(node.source);
        if (!this.#plain(stage) || stage.limit) stage = this.#wrap(stage);
        for (const predicate of node.predicates) {
          const kept = this.#keep(predicate);
          if (kept) stage.where.push(this.expr(kept, stage, BOOL).sql);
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
        return notYet(`Compiling ${node.kind}()`);
    }
  }

  #sortKey(key: SortKey, stage: Stage): string {
    return `${this.expr(key.expr, stage).sql} ${key.dir === "desc" ? "DESC" : "ASC"} NULLS ${key.nulls === "first" ? "FIRST" : "LAST"}`;
  }

  // ---- optional parameters (S26) ---------------------------------------------
  /** The predicate with every criterion that mentions an omitted parameter removed; null when nothing is left. */
  #keep(node: Node): Node | null {
    if (this.omitted.size === 0) return node;
    if (node.kind === "bin" && (node.op === "AND" || node.op === "OR")) {
      const lhs = this.#keep(node.lhs);
      const rhs = this.#keep(node.rhs);
      if (lhs && rhs) return lhs === node.lhs && rhs === node.rhs ? node : { ...node, lhs, rhs };
      return lhs ?? rhs;
    }
    if (node.kind === "unary" && node.op === "NOT") {
      const arg = this.#keep(node.arg);
      return arg === null ? null : arg === node.arg ? node : { ...node, arg };
    }
    return this.#mentionsOmitted(node) ? null : node;
  }

  #mentionsOmitted(node: Node): boolean {
    switch (node.kind) {
      case "param": return this.omitted.has(node.name);
      case "unary": case "cast": return this.#mentionsOmitted(node.arg);
      case "bin": return this.#mentionsOmitted(node.lhs) || this.#mentionsOmitted(node.rhs);
      case "in": return this.#mentionsOmitted(node.arg) || node.values.some((v) => this.#mentionsOmitted(v));
      case "agg": return node.args.some((a) => this.#mentionsOmitted(a)) || (node.where !== null && this.#mentionsOmitted(node.where));
      default: return false;
    }
  }

  // ---- expressions -----------------------------------------------------------
  /** `peer` is the type beside an untyped parameter or a literal, when there is one (S25). */
  expr(node: Node, stage: Stage, peer?: RType): { sql: string; rt: RType } {
    switch (node.kind) {
      case "col": {
        const col = stage.input.find((c) => c.name === node.name);
        if (!col) {
          const near = nearest(node.name, stage.input.map((c) => c.name));
          return fail("E-NAME", `There is no column ${JSON.stringify(node.name)} here.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
        }
        return { sql: `${stage.alias}.${quote(col.name)}`, rt: col.rt };
      }
      case "lit": {
        const rt = nodeType.get(node) ?? peer ?? ANY;
        this.declared(rt.hint ? rt : peer, node.value);
        const name = `${RESERVED}p${this.#literals++}`;
        this.params.push({ name, type: node.type, value: node.value });
        return { sql: slot(name, node.type), rt };
      }
      case "param":
        return this.#param(node, peer);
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
          default: return notYet(`Compiling ${node.op}`);
        }
      }
      case "cast": {
        // A conversion function keeps Nullable whatever `cast_keep_nullable` says, which CAST does not.
        // What is pinned on the engine is what `widen()` writes: the next size up. Any other cast waits for its own lowering.
        const to = (t as unknown as Record<string, { readonly rt: RType } | undefined>)[node.to];
        const arg = this.expr(node.arg, stage);
        if (!to || !/^(U?Int\d+|Float64)$/.test(node.to) || !/int|float/.test(arg.rt.kind) || widenedType(arg.rt).text !== node.to) return notYet(`Compiling a cast to ${node.to} from ${arg.rt.text || "an unknown type"}`);
        return { sql: `to${node.to}(${arg.sql})`, rt: nullable(to.rt, arg.rt.nullable) };
      }
      case "bin":
        return this.#bin(node, stage);
      case "in": {
        const arg = this.expr(node.arg, stage);
        const first = node.values[0];
        if (first?.kind === "param" && first.many) return { sql: `(${arg.sql} IN ${this.#param(first, arg.rt).sql})`, rt: nullable(BOOL, arg.rt.nullable) };
        if (node.values.length === 0) return { sql: "false", rt: BOOL };
        return { sql: `(${arg.sql} IN (${node.values.map((v) => this.expr(v, stage, arg.rt).sql).join(", ")}))`, rt: nullable(BOOL, arg.rt.nullable) };
      }
      case "agg":
        return this.#agg(node, stage);
      default:
        return notYet(`Compiling ${node.kind}`);
    }
  }

  #bin(node: Extract<Node, { kind: "bin" }>, stage: Stage): { sql: string; rt: RType } {
    const untyped = (n: Node) => n.kind === "param" && n.type === undefined;
    const lhs = untyped(node.lhs) ? null : this.expr(node.lhs, stage);
    const rhs = this.expr(node.rhs, stage, lhs?.rt);
    const left = lhs ?? this.expr(node.lhs, stage, rhs.rt);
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
    const kept = node.where && this.#keep(node.where);
    const condition = kept ? this.expr(kept, stage).sql : null;
    const first = node.args[0];
    if (node.kernel === "count" && !first) return { sql: condition ? `countIf(${condition})` : "count()", rt: UINT64 };
    if (!first) return fail("E-INTERNAL", `${node.kernel} without an argument.`);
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
        return notYet(`Compiling ${node.kernel}()`);
    }
  }

  #param(node: Extract<Node, { kind: "param" }>, peer: RType | undefined): { sql: string; rt: RType } {
    const rt = nodeType.get(node) ?? peer;
    if (!rt || rt.kind === "any" || rt.text === "") {
      return fail("E-PARAM", `The parameter ${JSON.stringify(node.name)} has no type here.`, { suggestion: "Compare it with a typed column, or write param(name, type)." });
    }
    const base = nullable(rt, false);
    const type = node.many ? `Array(${base.text})` : base.text;
    const seen = this.user.get(node.name);
    const next: UserParam = { type, rt: base, many: node.many === true, optional: node.optional === true };
    if (seen && seen.type !== type) fail("E-TYPE", `The parameter ${JSON.stringify(node.name)} stands beside both ${seen.type} and ${type} (S25).`);
    if (seen && seen.optional !== next.optional) fail("E-PARAM", `The parameter ${JSON.stringify(node.name)} is both required and optional (S26).`);
    this.user.set(node.name, next);
    return { sql: slot(node.name, type), rt: base };
  }
}

/** Every user parameter a plan names, with whether it is optional. */
function parameters(root: PlanNode): Map<string, boolean> {
  const found = new Map<string, boolean>();
  const expr = (node: Node): void => {
    switch (node.kind) {
      case "param": found.set(node.name, node.optional === true); break;
      case "unary": case "cast": expr(node.arg); break;
      case "bin": expr(node.lhs); expr(node.rhs); break;
      case "in": expr(node.arg); node.values.forEach(expr); break;
      case "agg": node.args.forEach(expr); if (node.where) expr(node.where); break;
      default: break;
    }
  };
  const plan = (node: PlanNode): void => {
    switch (node.kind) {
      case "scan": return;
      case "filter": node.predicates.forEach(expr); break;
      case "project": node.exprs.forEach(([, e]) => expr(e)); break;
      case "aggregate": node.keys.forEach(([, e]) => expr(e)); node.measures.forEach(([, e]) => expr(e)); break;
      case "sort": node.keys.forEach((k) => expr(k.expr)); break;
      default: break;
    }
    if ("source" in node) plan(node.source);
  };
  plan(root);
  return found;
}

/** Where a parameter may be omitted: only inside a predicate that can lose a criterion (S26). */
function checkOptionalPlacement(root: PlanNode): void {
  const optional = (node: Node): string | null => {
    switch (node.kind) {
      case "param": return node.optional ? node.name : null;
      case "unary": case "cast": return optional(node.arg);
      case "bin": return optional(node.lhs) ?? optional(node.rhs);
      case "in": return optional(node.arg) ?? node.values.map(optional).find((n) => n !== null) ?? null;
      case "agg": return node.args.map(optional).find((n) => n !== null) ?? null;
      default: return null;
    }
  };
  const refuse = (node: Node, where: string): void => {
    const name = optional(node);
    if (name) fail("E-PARAM", `The optional parameter ${JSON.stringify(name)} is in ${where}, where there is no criterion to remove (S26).`);
  };
  const plan = (node: PlanNode): void => {
    switch (node.kind) {
      case "scan": return;
      case "project": node.exprs.forEach(([, e]) => refuse(e, "an assigned or selected expression")); break;
      case "aggregate": node.keys.forEach(([, e]) => refuse(e, "a group key")); node.measures.forEach(([, e]) => refuse(e, "a measure")); break;
      case "sort": node.keys.forEach((k) => refuse(k.expr, "a sort key")); break;
      default: break;
    }
    if ("source" in node) plan(node.source);
  };
  plan(root);
}

/** `advice`, when given, is filled with what `advise()` reports. It changes nothing that is compiled. */
export function compile(root: PlanNode, sources: ReadonlyMap<string, readonly Col[]>, bindings: ReadonlyMap<string, unknown>, advice?: Advisory[]): Compiled {
  compiles(root);
  const named = parameters(root);
  for (const name of bindings.keys()) {
    if (!named.has(name)) {
      const near = nearest(name, [...named.keys()]);
      fail("E-PARAM", `The plan has no parameter ${JSON.stringify(name)}, so binding it would do nothing (S26).`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
  }
  checkOptionalPlacement(root);
  const omitted = new Set([...named].filter(([name, optional]) => optional && bindings.has(name) && bindings.get(name) === undefined).map(([name]) => name));

  const compiler = new Compiler(sources, omitted, advice);
  const sql = compiler.print(compiler.build(root));

  const params = [...compiler.params];
  const unbound: ParamInfo[] = [];
  for (const [name, info] of compiler.user) {
    const value = bindings.get(name);
    if (value === undefined || value === null) {
      if (value === null) fail("E-TYPE", `null is SQL NULL, not a value for the parameter ${JSON.stringify(name)}; test NULL with isNull() (S26).`);
      if (info.optional) notYet(`sql() with the optional parameter ${JSON.stringify(name)} unbound (its presence flag, S26)`, `Until then, bind it, or omit it with bind({ ${name}: undefined }).`);
      unbound.push({ name, type: info.type, required: true, many: info.many });
      continue;
    }
    const what = `The parameter ${JSON.stringify(name)}`;
    if (info.many) {
      if (!Array.isArray(value)) fail("E-TYPE", `${what} is a list.`);
      params.push({ name, type: info.type, value: (value as unknown[]).map((item) => canonical(item, info.rt, what)) });
    } else {
      params.push({ name, type: info.type, value: canonical(value, info.rt, what) });
    }
    compiler.declared(info.rt, params.at(-1)!.value);
  }

  return Object.freeze({
    planHash: planHash({ irVersion: IR_VERSION, root }),
    irVersion: IR_VERSION,
    compilerVersion: COMPILER_VERSION,
    sql,
    wireSql: sql,
    codec: "json_compact" as const,
    params: Object.freeze(params),
    unbound: Object.freeze(unbound),
    settings: Object.freeze([]),
    opaque: Object.freeze([]),
    map: Object.freeze([]),
    relative: Object.freeze([]),
    checks: Object.freeze([]),
    ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
  });
}
