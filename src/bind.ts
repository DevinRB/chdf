// Pass 1 of the compiler: bind and type (spec §10). From a plan, the schemas of
// its tables and the bindings, to a plan that is bound and typed, or to the
// error the spec names. No SQL is written here, and none is written after an
// error: `print` (sql.ts) takes only what this returns.
//
// A plan is typed by the builders themselves. Each node is given again to the
// verb or the operator that makes it, on the frame its source came to, so a
// plan that arrived as data (`loadPlan`) meets every check a chain of verbs
// met when it was written, with the same code, and there is one set of rules
// and not two. What the builders cannot know is settled here: which column a
// name is, in a frame the expression was not written on; the type an untyped
// parameter takes (S25); where an optional one may stand, and what the
// bindings make of each (S26).

import type { Advisory } from "../spec/contracts.ts";
import { fail, fixFor, nearest, notYet } from "./errors.ts";
import { Ex, Placeholder, count, nodeType, widenedType, type Grain, type Node } from "./expr.ts";
import { Fr, listed } from "./frame.ts";
import type { Named, PlanNode } from "./plan.ts";
import { keep, mentions, print, sourceKey, type Bound, type BoundParam, type Col, type Compiled, type ParamInfo, type UserParam } from "./sql.ts";
import { ANY, nullable, type RType } from "./types.ts";
import { canonical, type Canonical } from "./value.ts";

// ---- what is built and not compiled yet ------------------------------------------
//
// The builders make more than the compiler lowers (issue #26: the whole builder
// surface; the lowerings arrive with the packages that verify each on the engine).
// Before anything else the plan is read once for a node, an operator, a kernel or
// an option that has no lowering, and the first one found refuses by name. So
// `sql()` on such a plan is E-CAPABILITY, never SQL that means something else,
// and never half of it.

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

// ---- the plan, given again to the builders ------------------------------------------

/** The method of an expression that makes each operator. */
const METHOD: Readonly<Record<string, string>> = { NOT: "not", IS_NULL: "isNull", NEG: "neg", ABS: "abs", ADD: "add", SUB: "sub", MUL: "mul", DIV: "div", POW: "pow", EQ: "eq", NEQ: "ne", LT: "lt", LTE: "le", GT: "gt", GTE: "ge", AND: "and", OR: "or" };
/** A comparison with its sides exchanged, where that is another operator. */
const TURNED: Readonly<Record<string, string>> = { LT: "GT", LTE: "GTE", GT: "LT", GTE: "LTE" };
type Call = Record<string, (...args: unknown[]) => Ex>;
type Param = Extract<Node, { kind: "param" }>;
const untyped = (node: Node): node is Param => node.kind === "param" && node.type === undefined;
const NONE: ReadonlyMap<string, unknown> = new Map();

/**
 * Whether the two presence-flag forms of spec §10 can say a predicate beside an `and` and beside an `or`, and
 * whether all of it may go. They cannot say an `or` whose every operand may go, beside an `and`: it is false
 * there once the operands have gone, and S26 says it is gone, which is true. Nor such an `and` beside an `or`.
 */
function flags(node: Node, flagged: ReadonlySet<string>): readonly [and: boolean, or: boolean, goes: boolean] {
  if (node.kind === "bin" && (node.op === "AND" || node.op === "OR")) {
    const l = flags(node.lhs, flagged);
    const r = flags(node.rhs, flagged);
    const and = node.op === "AND";
    const said = and ? l[0] && r[0] : l[1] && r[1];
    const goes = l[2] && r[2];
    return [said && (and || !goes), said && !(and && goes), goes];
  }
  if (node.kind === "unary" && node.op === "NOT") {
    const [and, or, goes] = flags(node.arg, flagged);
    return [or, and, goes];
  }
  return [true, true, mentions(node, flagged).size > 0];
}

class Binder {
  readonly user = new Map<string, UserParam>();
  /** Every predicate that restricts: those of the filters, and the `where` of each reduction. */
  readonly predicates: Node[] = [];
  readonly #sources: ReadonlyMap<string, readonly Col[]>;
  readonly #advice: Advisory[] | undefined;

  constructor(sources: ReadonlyMap<string, readonly Col[]>, advice: Advisory[] | undefined) {
    this.#sources = sources;
    this.#advice = advice;
  }

  /**
   * A value beside a column with a declared list (spec §4.2). Outside the list it still compiles, and
   * `advise()` says so: only a type closes a domain (S25, L14).
   */
  declared(rt: RType | undefined, value: Canonical): void {
    const list = rt?.hint;
    if (!list || !this.#advice) return;
    for (const one of typeof value === "string" ? [value] : (value ?? [])) {
      if (typeof one !== "string" || list.includes(one)) continue;
      const near = nearest(one, list);
      this.#advice.push(Object.freeze({ code: "A-VALUE-OUTSIDE", message: `${JSON.stringify(one)} is outside the declared list of the column it stands beside (S25).`, suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : fixFor("A-VALUE-OUTSIDE") }));
    }
  }

  /**
   * One use of a parameter: its type, from its own text or from `peer`, the column beside it (S25), and
   * whether this is a place for it. `criterion` is whether a predicate holds it, which is where an optional
   * one may stand; `list` is whether it stands alone in `isIn`, which is where a list may (S26).
   */
  #use(node: Param, peer: RType | undefined, criterion: boolean, list = false): Placeholder {
    const what = `The parameter ${JSON.stringify(node.name)}`;
    const rt = nodeType.get(node) ?? peer;
    if (!rt || rt.kind === "any" || rt.text === "") return fail("E-PARAM", `${what} has no type here.`, { suggestion: "Compare it with a typed column, or write param(name, type)." });
    if (node.optional && !criterion) fail("E-PARAM", `${what} is optional, and it stands where there is no criterion to remove (S26).`);
    const many = node.many === true;
    if (many !== list) fail("E-PARAM", `${what} is ${many ? "a list, and a list stands alone in isIn" : "one value, and isIn takes a list"} (S26).`);
    const base = nullable(rt, false);
    const next: UserParam = { type: many ? `Array(${base.text})` : base.text, rt: base, many, optional: node.optional === true };
    const seen = this.user.get(node.name);
    if (!seen) this.user.set(node.name, next);
    else if (seen.many !== many) fail("E-PARAM", `${what} is both a value and a list (S26).`);
    else if (seen.optional !== next.optional) fail("E-PARAM", `${what} is both required and optional (S26).`);
    else if (seen.type !== next.type) fail("E-TYPE", `${what} stands beside both ${seen.type} and ${next.type} (S25).`);
    return new Placeholder(node.name, !node.optional);
  }

  /**
   * An expression on the frame whose columns are `c`. `peer` is the type beside a literal, for what a declared
   * list says of it; `grain` is the grain of the expression a literal stands beside, which a literal takes.
   */
  ex(node: Node, c: Fr["c"], criterion: boolean, peer?: RType, grain: Grain = "row"): Ex {
    const ex = (part: Node, beside?: Ex): Ex => this.ex(part, c, criterion, beside?.rt, beside?.grain);
    switch (node.kind) {
      case "col": {
        const col = node.name in c ? c[node.name] : undefined;
        if (col) return col;
        const near = nearest(node.name, Object.keys(c));
        return fail("E-NAME", `There is no column ${JSON.stringify(node.name)} here.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
      }
      case "lit": {
        const rt = nodeType.get(node) ?? ANY;
        this.declared(rt.hint ? rt : peer, node.value);
        return new Ex(node, grain, rt, false);
      }
      case "param":
        this.#use(node, undefined, criterion);
        return new Ex(node, "row", nodeType.get(node)!, false);
      case "unary":
        return (ex(node.arg) as unknown as Call)[METHOD[node.op]!]!();
      case "cast": {
        // What is pinned on the engine is what `widen()` writes: the next size up. Any other cast waits for its own lowering.
        const arg = ex(node.arg);
        if (!/^(U?Int\d+|Float64)$/.test(node.to) || !/int|float/.test(arg.rt.kind) || widenedType(arg.rt).text !== node.to) return notYet(`Compiling a cast to ${node.to} from ${arg.rt.text || "an unknown type"}`);
        return arg.widen();
      }
      case "bin": {
        // An untyped parameter takes the type of what it is compared with (S25). Only a plan that arrived as data has one on the left.
        const compared = /^(EQ|NEQ|[LG]TE?)$/.test(node.op);
        if (compared && untyped(node.lhs)) {
          const rhs = ex(node.rhs);
          return (rhs as unknown as Call)[METHOD[TURNED[node.op] ?? node.op]!]!(this.#use(node.lhs, rhs.rt, criterion));
        }
        const lhs = ex(node.lhs);
        return (lhs as unknown as Call)[METHOD[node.op]!]!(compared && untyped(node.rhs) ? this.#use(node.rhs, lhs.rt, criterion) : ex(node.rhs, lhs));
      }
      case "in": {
        const arg = ex(node.arg);
        const [first] = node.values;
        if (first && untyped(first) && first.many && node.values.length === 1) return arg.isIn(this.#use(first, arg.rt, criterion, true));
        // Each value is compared with the argument, so it meets what a comparison meets.
        for (const value of node.values) if (untyped(value)) this.#use(value, arg.rt, criterion); else arg.eq(ex(value, arg));
        return arg.isIn([]);
      }
      case "agg": {
        // The condition first: it is written first.
        const where = node.where && this.ex(node.where, c, true);
        if (node.where) this.predicates.push(node.where);
        const [arg] = node.args.map((part) => ex(part));
        const made = !arg ? count() : node.kernel === "quantile" ? arg.quantile(Number(node.options.p)) : (arg as unknown as Call)[node.kernel]!();
        return where ? made.where(where) : made;
      }
      default:
        return notYet(`Compiling ${node.kind}`);
    }
  }

  /** The frame a plan comes to. A loop down to the table and back up, so a long chain costs no stack (L13). */
  frame(root: PlanNode): Fr {
    const chain: PlanNode[] = [];
    let node = root;
    for (; "source" in node; node = node.source) chain.push(node);
    if (node.kind !== "scan") return notYet(`Compiling ${node.kind}()`);
    const cols = this.#sources.get(sourceKey(node.database, node.table));
    if (!cols) return fail("E-NAME", `No schema is known for ${node.database}.${node.table}.`);
    let frame = new Fr(node, cols, this.#sources, NONE);
    for (let next = chain.pop(); next; next = chain.pop()) frame = this.#step(frame, next);
    return frame;
  }

  #step(frame: Fr, node: PlanNode): Fr {
    const ex = (part: Node, criterion = false): Ex => this.ex(part, frame.c, criterion);
    const record = (named: readonly Named[]) => () => listed(named.map(([name, part]) => [name, ex(part)]));
    switch (node.kind) {
      case "filter":
        for (const predicate of node.predicates) this.predicates.push(predicate);
        return frame.filter(...node.predicates.map((predicate) => ex(predicate, true)));
      case "project": return node.mode === "select" ? frame.select(record(node.exprs)) : frame.assign(record(node.exprs));
      case "drop": return frame.drop(...node.names);
      case "rename": return frame.rename(listed(node.pairs) as never);
      case "aggregate": {
        // The keys are row expressions and the measures reductions, each named once among them all.
        const keys = node.keys.length ? frame.select(record(node.keys)).cols : [];
        const measures = node.measures.length || !keys.length ? frame.agg(record(node.measures)).cols : [];
        return new Fr(node, [...keys, ...measures], this.#sources, NONE);
      }
      case "distinct": return frame.distinct();
      case "sort": return frame.sortBy(...node.keys.map((key) => ({ by: ex(key.expr), dir: key.dir, nulls: key.nulls })));
      case "limit": return frame.limit(node.n, { offset: node.offset });
      default: return notYet(`Compiling ${node.kind}()`);
    }
  }
}

/**
 * Pass 1 (spec §10): the plan bound to the schemas of its tables and to its bindings, and typed. Every error a
 * plan can have is found here, with the code spec §13 names for it, and what has no lowering yet refuses here
 * by name. `advice`, when given, is filled with what `advise()` reports. It changes nothing that is bound.
 */
export function bind(root: PlanNode, sources: ReadonlyMap<string, readonly Col[]>, bindings: ReadonlyMap<string, unknown>, advice?: Advisory[]): Bound {
  compiles(root);
  const binder = new Binder(sources, advice);
  const { cols } = binder.frame(root);
  const { user } = binder;
  for (const name of bindings.keys()) {
    if (!user.has(name)) {
      const near = nearest(name, [...user.keys()]);
      fail("E-PARAM", `The plan has no parameter ${JSON.stringify(name)}, so binding it would do nothing (S26).`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
  }
  const omitted = new Set<string>();
  const flagged = new Set<string>();
  const params: BoundParam[] = [];
  const unbound: ParamInfo[] = [];
  for (const [name, info] of user) {
    const value = bindings.get(name);
    const what = `The parameter ${JSON.stringify(name)}`;
    if (value === null) fail("E-TYPE", `null is SQL NULL, not a value for the parameter ${JSON.stringify(name)}; test NULL with isNull() (S26).`);
    if (value === undefined) {
      // Bound to `undefined`, an optional parameter is omitted here. Left unbound, it is omitted or not by whoever runs the query.
      if (info.optional && bindings.has(name)) omitted.add(name);
      else {
        if (info.optional) flagged.add(name);
        unbound.push({ name, type: info.type, required: !info.optional, many: info.many });
      }
    } else if (info.many) {
      if (!Array.isArray(value)) fail("E-TYPE", `${what} is a list.`);
      params.push({ name, type: info.type, value: (value as unknown[]).map((item) => canonical(item, info.rt, what)) });
    } else params.push({ name, type: info.type, value: canonical(value, info.rt, what) });
    if (value !== undefined) binder.declared(info.rt, params.at(-1)!.value);
  }
  return { root, sources, cols, user, predicates: binder.predicates, omitted, flagged, params, unbound };
}

/**
 * The whole compiler: pass 1, then the SQL of what it bound. Between the two, the one thing pass 3 cannot lower
 * in a plan that is bound refuses by name: the two forms of a presence flag are all that is written (decision
 * 0030), and there is a predicate they cannot say. A frame and its advice do not need it said, so `bind` does not ask.
 */
export function compile(root: PlanNode, sources: ReadonlyMap<string, readonly Col[]>, bindings: ReadonlyMap<string, unknown>): Compiled {
  const bound = bind(root, sources, bindings);
  const { flagged } = bound;
  if (flagged.size) {
    for (const predicate of bound.predicates) {
      const kept = keep(predicate, bound.omitted);
      if (kept && !flags(kept, flagged)[0]) {
        notYet(
          `sql() with ${[...flagged].map((name) => JSON.stringify(name)).join(", ")} unbound where every operand of an or, or of an and beside an or, may be omitted (S26: the two presence-flag forms of spec §10 cannot say that it goes)`,
          "Until then, bind one of its parameters, or omit them with bind({ name: undefined }).",
        );
      }
    }
  }
  return print(bound);
}
