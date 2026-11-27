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

import type { FixedDuration } from "../spec/contracts.ts";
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

/**
 * The type of the slot a value of `type` is sent in. An instant has no zone: it is sent as text in UTC, in a slot
 * typed in UTC at the precision of its type, whatever zone its column has, or none (S15, decision 0032). Text in a
 * slot of the column's own type would be read in that zone, or in the session's. Every instant in the type is
 * retyped, inside a list or another composite too. A label in quotes is not looked into, the name of a tuple's
 * field is not a type, and a spelling this does not read to the end is left as it stands. Any other type is its own slot.
 */
export const slotType = (type: string): string =>
  type.replace(/'(?:[^'\\]|\\.)*'|\bDateTime(?:(64)\((\d)(?:, '[^']*')?\)|\('[^']*'\))?(?![\w(])(?! \w)/g, (whole, fine: string | undefined, precision: string | undefined) =>
    whole.startsWith("'") ? whole : fine ? `DateTime64(${precision}, 'UTC')` : "DateTime('UTC')");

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
        // A float key is grouped by what it means, not by its bits (S5).
        const grouped = keys.map((key) => ({ ...key, sql: identity(key.sql, key.rt) }));
        stage.aggregated = true;
        stage.groupBy = grouped.map((k) => k.sql);
        stage.out = [...grouped, ...measures];
        return stage;
      }
      case "distinct": {
        let stage = this.build(node.source);
        if (stage.aggregated || stage.distinct || stage.orderBy.length || stage.limit) stage = this.#wrap(stage);
        // Rows are one row when their values are one value: every NaN is one, and -0 is 0 (S5).
        if (this.outputs(stage).some((c) => c.rt.kind === "float")) {
          const out = stage.out ?? stage.input.map((c) => ({ name: c.name, sql: `${stage.alias}.${quote(c.name)}`, rt: c.rt }));
          stage.out = out.map((c) => ({ ...c, sql: identity(c.sql, c.rt) }));
        }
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
   * still unbound. A predicate stands beside an `and`, where what has gone reads true, or beside an `or`, where
   * it reads false. Four spellings, and no other is written (decisions 0018, 0030 and 0032), each measured to
   * fold before the key is read:
   *   - a criterion is `(flag = 0 OR criterion)` beside an `and` and `(flag = 1 AND criterion)` beside an `or`;
   *     one that mentions two parameters is behind both, the form inside itself;
   *   - an `or` whose every operand may go, beside an `and`, is `(<all gone> OR (the or))`;
   *   - an `and` whose every operand may go, beside an `or`, is `(<some left> AND (the and))`.
   * The guard is a condition on the flags alone. An `or` beside an `or`, an `and` beside an `and`, and an
   * operator with an operand that cannot go already read as they should, and take none.
   *
   * No flag is written under a `not`: the server does not read the key through `NOT (1 AND criterion)`, which is
   * what a flag under one folds to (measured, decision 0032). So a `not` over anything that mentions a flagged
   * parameter is written on the criteria themselves, `negated`: under it an `and` is the `or` of its negated
   * operands and an `or` the `and` of them, which says the same of every row, NULL included.
   *
   * What comes back is the predicate beside an `and`, and beside an `or`.
   */
  #flag(node: Node, stage: Stage, negated = false): readonly [and: string, or: string] {
    const flags = [...mentions(node, this.bound.flagged)].reverse().map(flagOf);
    if (flags.length && node.kind === "unary" && node.op === "NOT") return this.#flag(node.arg, stage, !negated);
    if (flags.length && node.kind === "bin" && (node.op === "AND" || node.op === "OR")) {
      const l = this.#flag(node.lhs, stage, negated);
      const r = this.#flag(node.rhs, stage, negated);
      const goes = this.#goes(node);
      if ((node.op === "AND") !== negated) {
        const body = `(${l[0]} AND ${r[0]})`;
        return [body, goes ? `(${guard(goes, 1, " OR ")} AND ${body})` : body];
      }
      const body = `(${l[1]} OR ${r[1]})`;
      return [goes ? `(${guard(goes, 0, " AND ")} OR ${body})` : body, body];
    }
    // A criterion, or a predicate no flag is in: written as it is, behind the flags of the parameters it mentions.
    const { sql } = this.expr(node, stage);
    const criterion = negated ? `(NOT ${sql})` : sql;
    return [flags.reduce((inner, flag) => `(${flag} = 0 OR ${inner})`, criterion), flags.reduce((inner, flag) => `(${flag} = 1 AND ${inner})`, criterion)];
  }

  /**
   * The criteria of a predicate that may all go, each as the flags it is behind, and each set of flags once;
   * undefined when something in it cannot go. All of it has gone when every criterion has, and a criterion
   * behind two flags has gone when either is 0.
   */
  #goes(node: Node): readonly (readonly string[])[] | undefined {
    if (node.kind === "unary" && node.op === "NOT") return this.#goes(node.arg);
    if (node.kind !== "bin" || (node.op !== "AND" && node.op !== "OR")) {
      const flags = [...mentions(node, this.bound.flagged)].map(flagOf);
      return flags.length ? [flags] : undefined;
    }
    const l = this.#goes(node.lhs);
    const r = l && this.#goes(node.rhs);
    return r && [...l, ...r.filter((flags) => !l.some((seen) => seen.join() === flags.join()))];
  }

  // ---- expressions -----------------------------------------------------------
  /** `compared` is whether the expression is an operand of a comparison, where the zone of an instant's type says nothing. */
  expr(node: Node, stage: Stage, compared = false): { sql: string; rt: RType } {
    switch (node.kind) {
      case "col":
        return { sql: `${stage.alias}.${quote(node.name)}`, rt: stage.input.find((c) => c.name === node.name)?.rt ?? defect(node.name) };
      case "lit": {
        const name = `${RESERVED}p${this.#literals++}`;
        const type = slotType(node.type);
        this.params.push({ name, type, value: node.value });
        return { sql: stated(slot(name, type), node.type, type, compared), rt: nodeType.get(node) ?? ANY };
      }
      case "param": {
        const { type, rt } = this.bound.user.get(node.name) ?? defect(node.name);
        return { sql: stated(slot(node.name, type), rt.text, type, compared), rt };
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
        // The `or` of `eq` over the list (S27). The empty list holds nothing, NULL included: the server's `IN` of an empty
        // bound list is NULL for a NULL value, so beside a value that can be NULL the list is asked whether it is empty first.
        const arg = this.expr(node.arg, stage, true);
        const first = node.values[0];
        if (first?.kind === "param" && first.many) {
          const list = this.expr(first, stage, true).sql;
          return { sql: arg.rt.nullable ? `(notEmpty(${list}) AND (${arg.sql} IN ${list}))` : `(${arg.sql} IN ${list})`, rt: nullable(BOOL, arg.rt.nullable) };
        }
        if (node.values.length === 0) return { sql: "false", rt: BOOL };
        const float = arg.rt.kind === "float";
        // A zero is both zeros, where the server's `IN` tells them apart: beside a float a written zero is followed by the other one.
        const zeros = new Set(node.values.flatMap((v) => (v.kind === "lit" && /^-?0$/.test(String(v.value)) ? [String(v.value)] : [])));
        const values = node.values.flatMap((v): Node[] => {
          if (float && v.kind !== "lit") return [];
          const twin = float && v.kind === "lit" && /^-?0$/.test(String(v.value)) ? (v.value === "0" ? "-0" : "0") : undefined;
          if (!twin || zeros.has(twin)) return [v];
          zeros.add(twin);
          return [v, { kind: "lit", type: arg.rt.text, value: twin }];
        });
        const terms = values.length ? [`(${arg.sql} IN (${values.map((v) => this.expr(v, stage, true).sql).join(", ")}))`] : [];
        // Beside a float, an entry that is not a literal, which only a plan that arrived as data holds (a parameter, bound
        // or left for later, or any expression), may be either zero: it is an equality with the argument, joined to the rest
        // by `or`, each `or` of two operands in parentheses. A flat chain of three the server rewrites to `IN` (#130).
        if (float) for (const v of node.values) if (v.kind !== "lit") terms.push(`(${arg.sql} = ${this.expr(v, stage, true).sql})`);
        return { sql: terms.reduce((joined, term) => `(${joined} OR ${term})`), rt: nullable(BOOL, arg.rt.nullable) };
      }
      case "agg":
        return this.#agg(node, stage);
      default:
        return defect(node.kind);
    }
  }

  #bin(node: Extract<Node, { kind: "bin" }>, stage: Stage): { sql: string; rt: RType } {
    const compared = /^(EQ|NEQ|[LG]TE?)$/.test(node.op);
    const left = this.expr(node.lhs, stage, compared);
    const rhs = this.expr(node.rhs, stage, compared);
    const symbol = { ADD: "+", SUB: "-", MUL: "*", EQ: "=", NEQ: "!=", LT: "<", LTE: "<=", GT: ">", GTE: ">=", AND: "AND", OR: "OR", DIV: "", POW: "", INT_DIV_OR_NULL: "", MOD_OR_NULL: "" } as const;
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
      case "nunique": return { sql: `uniqExact(${identity(arg, input.rt)})`, rt: UINT64 };
      case "sum": return { sql: `ifNull(${exactSum(arg, input.rt)}, 0)`, rt: sumType(input.rt) };
      case "mean": return { sql: `avgOrNull(${exactMean(arg, input.rt)})`, rt: nullable(FLOAT) };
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

/**
 * An instant where its type is read and not only its value: selected, assigned, passed on. Its slot is typed in UTC
 * (`slotType`), so it is brought back to the type it was given, and no instant moves (pinned in test/engine.test.ts).
 * The only text written is type text and the names of two functions (L8):
 *   - a type that names a zone is a `CAST` to that type;
 *   - a type that names none cannot be cast to from a zoned value, because the server keeps the zone the value has.
 *     It is reached through a number, which has no zone: epoch seconds for a `DateTime`, and a decimal of seconds at
 *     the type's precision for a `DateTime64`.
 * Beside a comparison nothing is converted: the key is compared with the slot itself. A composite that holds
 * instants is left as it is sent, typed in UTC: nothing reads the zone of an element, and no value of one can be bound.
 */
function stated(sql: string, type: string, sent: string, compared: boolean): string {
  // Only an instant is sent as another type than its own. A list of them stands in `isIn` alone, which compares.
  if (compared || type === sent || !type.startsWith("DateTime")) return sql;
  if (type.endsWith("')")) return `CAST(${sql} AS ${typeText(type)})`;
  const precision = /^DateTime64\((\d)\)$/.exec(type)?.[1];
  return precision === undefined ? `CAST(toUnixTimestamp(${sql}) AS ${typeText(type)})` : `CAST(CAST(${sql} AS ${typeText(`Decimal(38, ${precision})`)}) AS ${typeText(type)})`;
}

/**
 * A float as a key, under `distinct` and in `nunique`: every NaN one value and -0 the value 0 (S5). The server keeps a
 * float by its bits, and the bits of NaN depend on the machine and the function. `Nullable` and the type are kept.
 */
function identity(sql: string, rt: RType): string {
  if (rt.kind !== "float") return sql;
  const key = `if(isNaN(${sql}), nan, ${sql} + 0)`;
  return rt.bits === 32 ? `toFloat32(${key})` : key;
}

/**
 * The mean of integers is the exact sum over the count (S14): the sum of 32 and 64 bits is taken in 128, and of 128
 * in 256, so it does not wrap. Of 8 and 16 bits the server's own 64-bit sum cannot wrap below 2^48 rows. Of 256 bits
 * there is nothing wider, and the mean is taken over the values as `Float64`: it cannot wrap, and it is not exact (§17).
 */
function exactMean(sql: string, rt: RType): string {
  const bits = rt.kind === "int" ? (rt.bits ?? 64) : 0;
  if (bits < 32) return sql;
  return bits === 256 ? `toFloat64(${sql})` : `to${rt.signed === false ? "U" : ""}Int${bits === 128 ? 256 : 128}(${sql})`;
}

/**
 * The sum of a decimal of 19 to 38 digits is taken in 76 and brought back to 38, so it is exact or the query fails
 * with the server's overflow error (S13); the server's own sum of one would wrap. Of up to 18 digits the server sums
 * in 38, which no table fills. Of more than 38 there is nothing wider, and the sum can wrap (§17).
 */
function exactSum(sql: string, rt: RType): string {
  const digits = rt.kind === "decimal" ? (rt.bits ?? 38) : 0;
  return digits > 18 && digits <= 38 ? `toDecimal128(sum(toDecimal256(${sql}, ${rt.scale ?? 0})), ${rt.scale ?? 0})` : `sum(${sql})`;
}

/** The presence flag of an optional parameter: named by it, a `UInt8` the caller sends as 0 or 1 (spec §10). */
const flagOf = (name: string): string => slot(`${RESERVED}set_${name}`, "UInt8");

/**
 * A guard on the flags alone, from the criteria `#goes` lists. "Every one has gone" is `flag = 0` for each,
 * joined by `AND`; "some one is left" is its negation written out, `flag = 1` for each, joined by `OR`. A
 * criterion behind two flags has gone when either is 0, and is left when both are 1.
 */
function guard(criteria: readonly (readonly string[])[], is: 0 | 1, joined: " AND " | " OR "): string {
  const within = joined === " AND " ? " OR " : " AND ";
  const terms = criteria.map((flags) => (flags.length === 1 ? `${flags[0]} = ${is}` : `(${flags.map((flag) => `${flag} = ${is}`).join(within)})`));
  return terms.length === 1 ? terms[0]! : `(${terms.join(joined)})`;
}

/** Pass 1 lets nothing through that has no lowering here, so this is a defect of the compiler and never of a plan (spec §10). */
const defect = (what: string): never => fail("E-INTERNAL", `Pass 1 let ${what} through to the printer.`);

/** Passes 3 to 5, as far as they go: the SQL of a plan that pass 1 has bound. Nothing here refuses a plan. */
export function print(bound: Bound, quantize?: FixedDuration): Compiled {
  const printer = new Printer(bound);
  const sql = printer.print(printer.build(bound.root));
  return Object.freeze({
    // The hash of the plan as `toIR()` finishes it: a cached frame's grid is in it (spec §11.3).
    planHash: planHash(quantize ? { irVersion: IR_VERSION, root: bound.root, quantize } : { irVersion: IR_VERSION, root: bound.root }),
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
